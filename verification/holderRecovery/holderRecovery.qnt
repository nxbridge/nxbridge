


module holderRecovery {
  type Replay = { prefix:bool, more:bool, missing:bool, attached:bool, recovered:bool, expired:bool, reports:int }
  pure val initial = {prefix:true,more:false,missing:true,attached:true,recovered:false,expired:false,reports:0}
  pure val events = Set("event","confirm","query","deadline","detach","reattach","closed","lost","stale")
  pure def notify(s:Replay):Replay =
    if (s.attached and not(s.recovered or s.prefix or s.missing)) s.with("recovered",true).with("reports",s.reports+1) else s
  pure def advance(s:Replay,e:str):Replay = {
    val updated = if (e=="deadline" and not(s.recovered)) s.with("expired",true)
      else if (not(s.attached)) { if (e=="reattach" and not(s.recovered)) s.with("attached",true) else s }
      else if (e=="event") s.with("more",true)
      else if (e=="confirm" and s.prefix) s.with("prefix",false)
      else if (e=="confirm" and s.more) s.with("more",false)
      else if (e=="query" and not(s.prefix or s.more)) s.with("missing",false)

      else if (e=="closed" and not(s.prefix or s.more)) s.with("missing",false)
      else if (e=="detach") s.with("attached",false)
      else s
    notify(updated)
  }
  pure def legal(s:Replay,e:str):bool = {
    val t = advance(s,e)
    all {
      t.recovered implies (not(t.prefix or t.missing) and t.reports==1),
      (s.recovered or s.expired) implies t.expired==s.expired,
      (not(s.attached) and not(Set("deadline","reattach").contains(e)) or e=="stale" or e=="lost") implies t==s,
      (t.attached and not(t.prefix or t.missing)) implies t.recovered,
      (s.attached and not(s.expired)) implies not(advance(advance(advance(advance(s,"confirm"),"confirm"),"query"),"deadline").expired)
    }
  }



  pure val observers = Set("departed","evidence")
  pure def canRetire(access:str,ended:bool,sameSession:bool,returned:bool,pending:bool,approval:bool,unacked:bool):bool =
    observers.contains(access) and ended and sameSession and returned and not(pending or approval or unacked)
  pure def actionFor(reason:str,access:str,pending:bool,unacked:bool,closed:bool,ended:bool,sameSession:bool,returned:bool,approval:bool):str =
    if (reason=="uninstalled") "archiveStop"
    else if (reason=="interrupt" and access=="control" and not(closed)) "stopNative"
    else if (reason=="retire" and canRetire(access,ended,sameSession,returned,pending,approval,unacked)) "stop"
    else if (reason=="interrupt" and access=="control" and closed and not(unacked)) "stop"
    else "keep"
  pure def safeStop(r:str,a:str,p:bool,u:bool,c:bool,ended:bool,sameSession:bool,returned:bool,approval:bool):bool = {
    val k = actionFor(r,a,p,u,c,ended,sameSession,returned,approval)
    all {
      (r=="uninstalled") == (k=="archiveStop"),
      (r!="uninstalled" and (a=="stale" or a=="away")) implies k=="keep",
      (r=="interrupt" and a=="control" and not(c)) implies k=="stopNative",
      (k=="stop") implies (not(u) and (c or not(p))),
      (r=="retire") implies ((k=="stop")==(observers.contains(a) and ended and returned and sameSession and not(p or u or approval))),
      (r=="interrupt" and a!="control") implies k=="keep",
      Set("detached","disabled","paused","unreadable").contains(r) implies k=="keep"
    }
  }

  pure def shutdown(s:str,e:str):str =
    if (s=="live" and e=="uninstalled") "closing"
    else if (s=="closing" and e=="archived") "archived"
    else if (s=="archived" and e=="failed") "retry"
    else if (s=="retry" and e=="timer") "archived"
    else if (s=="archived" and e=="closed") "done"
    else s
  pure def extend(xs:Set[Replay]):Set[Replay] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(8).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Replay
  var event:str
  action init = all {state'=initial,event'="init"}
  action take(e:str):bool = all {events.contains(e),state'=advance(state,e),event'=e}
  action step = {nondet e = events.oneOf() take(e)}
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))))
  run stoppingTest = init.expect(Set("retire","interrupt","uninstalled","detached","disabled","paused","unreadable").forall(r=>
    Set("control","stale","away","evidence","departed").forall(a=>Set(true,false).forall(p=>
    Set(true,false).forall(u=>Set(true,false).forall(c=>Set(true,false).forall(ended=>
    Set(true,false).forall(returned=>Set(true,false).forall(same=>Set(true,false).forall(approval=>
    safeStop(r,a,p,u,c,ended,same,returned,approval)))))))))))
  run archiveOrderTest = init.expect(Set("live","closing","archived","retry","done").forall(s=>
    Set("uninstalled","event","failed","timer","archived","closed","unreadable").forall(e=>{
      val t = shutdown(s,e)
      all {
        (s=="live" and e!="uninstalled") implies t=="live",
        (s=="closing" and e!="archived") implies t=="closing",
        (s=="retry" and e!="timer") implies t=="retry",
        (s=="archived" and e=="failed") implies t=="retry",
        (t=="done") implies (s=="done" or (s=="archived" and e=="closed")),
        (s=="retry") implies shutdown(shutdown(s,"timer"),"closed")=="done"
      }
    })))
  run interleavedReplayTest = init.then(take("event")).then(take("confirm")).then(take("query")).then(take("confirm"))
    .then(take("query")).then(take("deadline")).then(take("event")).then(take("confirm"))
  run revokedReplayTest = init.then(take("confirm")).then(take("detach")).then(take("query")).then(take("stale"))

  run prefixReplayTest = init.then(take("confirm")).then(take("detach")).then(take("reattach"))
    .then(take("stale")).expect(state.missing and not(state.prefix) and state.reports==0)
    .then(take("query")).expect(state.recovered and state.reports==1)
  run disconnectedReplayTest = init.then(take("detach")).then(take("deadline")).then(take("reattach"))
    .then(take("confirm")).then(take("query")).then(take("deadline"))
  run lateReplayTest = init.then(take("deadline")).then(take("confirm")).then(take("query")).then(take("deadline"))
  run closedReplayTest = init.then(take("closed")).then(take("confirm")).then(take("closed")).then(take("deadline"))
}
