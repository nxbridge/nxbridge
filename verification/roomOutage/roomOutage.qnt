module roomOutage {




  type Ticket = {epoch:int,owner:str,scope:int,attempt:int}
  type Ledger = {link:str,epoch:int,phase:str,ticket:Ticket,previous:Ticket,scope:int,blocked:bool,startup:bool,
    cooling:bool,backoff:bool,expired:bool,passive:str}
  type Frame = {phase:str,owner:str,attempt:int,effect:str}
  pure val empty = {epoch:0,owner:"none",scope:0,attempt:0}
  pure val initial = {link:"down",epoch:1,phase:"free",ticket:empty,previous:empty,scope:1,blocked:false,startup:false,
    cooling:false,backoff:false,expired:false,passive:"none"}
  pure val entries = Set("pair","codex","claude")
  pure val operations = Set("enqueue","prepare","denied")
  pure val late = Set("oldEnqueue","oldPrepare","oldDenied")

  pure val uncertain = Set("rpcUnknown","markerUnknown","bodyUnknown","restart","ledgerBusy","staleFailure","sameHeartbeat")
  pure val events = entries.union(operations).union(late).union(uncertain).union(Set("wrongHook","managed",
    "block","allow","rebind","rejoin","startup","startupEnd","expire","timeout","backoffLastMs","backoffEnd",
    "passivePrepare","reachable","down","stable","cooled"))
  pure def pending(s:Ledger):bool = s.phase=="reserved" or s.phase=="enqueued"

  pure def offline(root:bool,start:bool,failure:str,submitted:bool):bool =
    root and not(submitted) and (failure=="connect" or start and failure=="startupBlocked")

  pure def mayAttach(policy:str,permission:str):bool =
    policy=="accept" or (policy=="default" and Set("prompting","bypass").contains(permission))
  pure def owner(s:Ledger):str = if (s.phase=="free") "none" else s.ticket.owner
  pure def allowed(s:Ledger,who:str):bool =
    s.link=="down" and not(s.startup or s.cooling) and (who!="claude" or not(s.blocked or s.backoff))
  pure def passiveAllowed(s:Ledger):bool =
    s.link=="down" and not(s.startup or s.blocked) and owner(s)!="claude" and s.passive!="consumed"



  pure def offer(s:Ledger,who:str,verified:bool):Ledger =
    if (not(verified)) s
    else if ((s.phase=="free" or s.expired) and allowed(s,who)) {
      val ticket = {epoch:s.epoch,owner:who,scope:s.scope,attempt:if (s.ticket.epoch==s.epoch) s.ticket.attempt+1 else 1}
      { ...s,previous:s.ticket,ticket:ticket,phase:if (who=="claude") "reserved" else "admitted",
        cooling:who!="claude",expired:false }
    }
    else if (who=="claude" and passiveAllowed(s)) { ...s,passive:"held" }
    else s


  pure def use(s:Ledger,k:Ticket,op:str):Ledger =
    if (s.link=="closed" or not(pending(s)) or s.expired or k!=s.ticket or k.scope!=s.scope) s

    else if (op=="denied") { ...s,phase:"free",backoff:true }
    else if (not(allowed(s,k.owner))) s
    else if (op=="enqueue" and s.phase=="reserved") { ...s,phase:"enqueued" }
    else if (op=="prepare" and s.phase=="enqueued") { ...s,phase:"admitted",cooling:true }
    else s
  pure def advance(s:Ledger,e:str):Ledger =
    if (entries.contains(e)) offer(s,e,true)
    else if (e=="wrongHook" or e=="rpcUnknown") offer(s,"codex",false)
    else if (e=="managed") offer(s,"claude",false)
    else if (operations.contains(e)) use(s,s.ticket,e)
    else if (late.contains(e)) use(s,s.previous,if (e=="oldEnqueue") "enqueue" else if (e=="oldPrepare") "prepare" else "denied")
    else if (e=="passivePrepare" and s.passive=="held" and passiveAllowed(s)) { ...s,passive:"consumed" }
    else if (e=="block" or e=="allow") { ...s,blocked:e=="block" }
    else if (e=="rebind" or e=="rejoin") { ...s,scope:s.scope+1 }
    else if (e=="startup" or e=="startupEnd") { ...s,startup:e=="startup" }

    else if (e=="timeout" and pending(s)) { ...s,expired:true }
    else if (e=="expire" and pending(s) and s.link=="down" and not(s.startup)) { ...s,phase:"free",expired:false }

    else if (e=="backoffEnd") { ...s,backoff:false }
    else if (e=="reachable" and s.link=="down") { ...s,link:"checking" }
    else if (e=="stable" and s.link=="checking") { ...s,link:"closed",phase:"free",expired:false }
    else if (e=="down" and s.link=="closed") { ...s,link:"down",epoch:s.epoch+1,backoff:false,passive:"none" }
    else if (e=="down") { ...s,link:"down" }
    else if (e=="cooled") { ...s,cooling:false }
    else s



  pure def frame(s:Ledger,e:str,t:Ledger):Frame = {
    val effect = if (t.phase=="admitted" and s.phase!="admitted") "body"
      else if (t.phase=="enqueued" and s.phase=="reserved") "marker"
      else if (e=="claude" and t.phase=="reserved" and t.ticket.scope==t.scope and allowed(t,"claude")) "signal"
      else if (e=="claude" and t.passive=="held" and passiveAllowed(t)) "passiveSignal"
      else if (s.passive=="held" and t.passive=="consumed") "passiveBody"
      else "none"
    {phase:if (t.link=="closed") "closed" else t.phase,owner:owner(t),
      attempt:if (owner(t)=="claude") t.ticket.attempt else 0,effect:effect}
  }
  var saved:Ledger
  var event:str
  var state:Frame
  action init = all {saved'=initial,event'="init",state'=frame(initial,"init",initial)}
  action take(e:str):bool = {
    val t = advance(saved,e)
    all {saved'=t,event'=e,state'=frame(saved,e,t)}
  }
  action step = { nondet e=events.oneOf() take(e) }


  pure val renewed = advance(advance(advance(initial,"claude"),"expire"),"claude")
  pure val queued = advance(renewed,"enqueue")
  pure val slots = Set(initial,renewed,queued,advance(queued,"prepare"),advance(initial,"codex"),advance(initial,"pair"),
    advance(renewed,"timeout"),advance(queued,"timeout"),advance(queued,"denied"))
  pure val flags = Set(false,true)
  pure val cases = tuples(slots,Set("down","checking","closed"),Set(1,2),flags,flags,flags)
    .map(((s,l,g,b,r,c))=>{ ...s,link:l,scope:g,blocked:b,startup:r,cooling:c })
    .filter(s=>(s.link!="closed" or s.phase=="free") and (not(pending(s)) or not(s.cooling)))
  run safetyTest = init.expect(cases.forall(s=>events.forall(e=>{
    val t = advance(s,e)
    val f = frame(s,e,t)
    val fresh = (s.phase=="free" or s.expired) and entries.contains(e) and s.link=="down" and
      not(s.startup or s.cooling or (e=="claude" and (s.blocked or s.backoff)))
    and {
      (late.contains(e) or uncertain.contains(e) or e=="wrongHook" or e=="managed") implies (t==s and f.effect=="none"),
      (t.ticket!=s.ticket)==fresh,
      fresh implies (t.ticket.owner==e and t.ticket.epoch==s.epoch and t.ticket.scope==s.scope and not(t.expired)),
      (not(fresh) and entries.contains(e)) implies (t==s or f.effect=="passiveSignal"),
      (s.phase=="admitted" and t.link!="closed") implies (t.phase=="admitted" and t.ticket==s.ticket),
      (pending(s) and t.phase=="free") implies Set("expire","denied","stable").contains(e),
      (s.link!="down" or s.startup) implies f.effect=="none",
      s.cooling implies Set("none","passiveSignal","passiveBody").contains(f.effect),
      (s.blocked or s.backoff or pending(s) and not(s.expired) and s.ticket.scope!=s.scope)
        implies (f.owner!="claude" or f.effect=="none"),
      ((s.link=="closed" or (s.link=="checking" and e!="denied") or s.expired or s.ticket.scope!=s.scope)
        and operations.contains(e)) implies t==s,
      (s.link=="checking" and e=="denied") implies (t.link==s.link and
        ((t!=s)==(pending(s) and not(s.expired) and s.ticket.scope==s.scope))),
      f.effect=="signal" implies (e=="claude" and t.phase=="reserved" and f.owner=="claude" and f.attempt>0),
      f.effect=="marker" implies (e=="enqueue" and s.phase=="reserved" and f.attempt==s.ticket.attempt),
      f.effect=="body" implies (t.cooling and ((e=="prepare" and s.phase=="enqueued") or
        (fresh and (e=="pair" or e=="codex") and f.owner==e))),
      (t.link=="closed" and s.link!="closed") implies (e=="stable" and s.link=="checking"),
      (s.epoch!=t.epoch) implies (s.link=="closed" and e=="down" and s.cooling==t.cooling),
      (s.cooling and not(t.cooling)) implies e=="cooled",
      (t.backoff and not(s.backoff)) implies (e=="denied" and t.phase=="free"),
      (s.backoff and not(t.backoff)) implies (e=="backoffEnd" or s.epoch!=t.epoch),
    }
  })))

  pure def handover(s:Ledger,observed:Ticket,later:str):Ledger =
    if (later!="poll" or not(pending(s)) or s.ticket!=observed or not(allowed(s,"codex"))) s
    else offer({ ...s,phase:"free",backoff:true },"codex",true)

  pure def latestHeartbeat(before:int,observed:int):int = if (observed>before) observed else before

  pure def mayRecover(interrupted:int,observed:int):bool = observed>interrupted
  run heartbeatOrderTest = init.expect(tuples(0.to(3),0.to(3),1.to(3)).forall(((a,b,started))=>{
    val current = latestHeartbeat(latestHeartbeat(0,a),b)
    val later = if (current>=started) "heartbeat" else "poll"
    val t = handover(queued,queued.ticket,later)
    and {
      current==latestHeartbeat(b,a),
      (t==queued)==(a>=started or b>=started),
      latestHeartbeat(current,0)==current,
      mayRecover(current,started)==(started>a and started>b),
    }
  }))
  run concurrentTest = init.expect(tuples(slots,Set("poll","heartbeat","newEpoch")).forall(((s,l))=>{
    val t = handover(s,renewed.ticket,l)
    val eligible = l=="poll" and (s==queued or s==renewed or s.expired)
    and {
      (t!=s)==eligible,
      eligible implies (t.phase=="admitted" and owner(t)=="codex"),
      handover(s,renewed.previous,l)==s,
      handover(s,empty,l)==s,
    }
  }))
  run ingressTest = init.expect(and {
    tuples(flags,flags,Set("connect","startupBlocked","upgrading","uncertain","internal"),flags)
      .forall(((root,start,f,written))=>offline(root,start,f,written)==
        (root and not(written) and (if (start) Set("connect","startupBlocked").contains(f) else f=="connect"))),
    tuples(Set("accept","default","unknown","refuse","hold"),Set("unknown","absent","prompting","bypass"))
      .forall(((p,m))=>mayAttach(p,m)==(p=="accept" or p=="default" and not(Set("unknown","absent").contains(m)))),
  })
  action concurrentProbe = {
    val t = handover(saved,saved.ticket,"poll")
    all {saved'=t,event'="concurrentProbe",state'=frame(saved,"codex",t)}
  }
  run concurrentReplayTest = init.then(take("claude")).then(take("enqueue")).then(concurrentProbe)
    .expect(state.owner=="codex" and state.effect=="body").then(take("prepare")).expect(state.effect=="none")

  run passiveTest = init.expect(cases.forall(c=>Set("none","held","consumed").forall(p=>{
    val s = { ...c,passive:p }
    val read = advance(s,"claude")
    val picked = advance(s,"passivePrepare")
    val ready = s.link=="down" and not(s.startup or s.blocked) and owner(s)!="claude"
    val signal = ready and p!="consumed" and (s.phase!="free" or s.cooling or s.backoff)
    val body = ready and p=="held"
    and {
      (frame(s,"claude",read).effect=="passiveSignal")==signal,
      signal implies read=={ ...s,passive:"held" },
      (frame(s,"passivePrepare",picked).effect=="passiveBody")==body,
      picked==(if (body) { ...s,passive:"consumed" } else s),
      advance(picked,"passivePrepare")==picked,
    }
  })))

  run ticketTest = init.expect(tuples(Set(1,2),entries,Set(1,2),Set(0,1,2)).forall(((d,w,g,n))=>{
    val k = {epoch:d,owner:w,scope:g,attempt:n}
    val exact = d==1 and w=="claude" and g==1 and n==2
    and {
      (use(renewed,k,"enqueue").phase=="enqueued")==exact,
      (use(queued,k,"prepare").phase=="admitted")==exact,
      (use(renewed,k,"denied").phase=="free")==exact,
      (use(queued,k,"denied").phase=="free")==exact,
      use(renewed,k,"prepare")==renewed, use(queued,k,"enqueue")==queued,
    }
  }))
  run progressTest = init.expect(cases.forall(s=>{
    val closed = advance(advance(s,"reachable"),"stable")
    val fresh = advance(advance(advance(advance(closed,"down"),"cooled"),"startupEnd"),"allow")
    val reserved = advance(fresh,"claude")
    val marker = advance(reserved,"enqueue")
    and {
      closed.link=="closed", fresh.epoch>s.epoch,
      reserved.phase=="reserved", marker.phase=="enqueued",
      advance(marker,"prepare").phase=="admitted",
      Set("pair","codex").forall(w=>Set(reserved,marker).forall(p=>Set("expire","denied").forall(e=>{
        val t = advance(advance(p,e),w)
        t.phase=="admitted" and t.ticket.owner==w
      }))),
    }
  }))

  run sharedReplayTest = init.then(take("claude")).expect(state.effect=="signal" and state.attempt==1)
    .then(take("claude")).expect(state.effect=="signal" and state.attempt==1).then(take("pair")).then(take("codex"))
    .then(take("enqueue")).expect(state.effect=="marker").then(take("markerUnknown")).then(take("enqueue"))
    .expect(state.effect=="none").then(take("prepare")).expect(state.effect=="body").then(take("bodyUnknown"))
    .then(take("denied")).then(take("expire")).then(take("restart")).then(take("prepare")).then(take("codex"))
    .expect(state.phase=="admitted" and state.owner=="claude" and state.effect=="none")
  run retryReplayTest = init.then(take("claude")).then(take("enqueue")).then(take("expire")).then(take("claude"))
    .then(take("oldEnqueue")).then(take("oldDenied")).expect(state.phase=="reserved" and state.attempt==2)
    .then(take("enqueue")).then(take("oldPrepare")).then(take("oldDenied")).expect(state.phase=="enqueued")
    .then(take("prepare")).expect(state.effect=="body")
  run timeoutReplayTest = init.then(take("claude")).then(take("timeout")).then(take("enqueue"))
    .expect(state.effect=="none" and state.phase=="reserved").then(take("denied")).then(take("claude"))
    .expect(state.effect=="signal" and state.attempt==2).then(take("enqueue")).then(take("timeout")).then(take("prepare"))
    .expect(state.effect=="none" and state.phase=="enqueued").then(take("claude"))
    .expect(state.effect=="signal" and state.attempt==3).then(take("enqueue")).then(take("oldPrepare"))
    .then(take("prepare")).expect(state.effect=="body" and state.attempt==3)
  run backoffReplayTest = init.then(take("claude")).then(take("denied")).then(take("claude"))
    .expect(state.effect=="passiveSignal" and state.phase=="free").then(take("rebind")).then(take("backoffLastMs"))
    .then(take("claude")).expect(state.effect=="passiveSignal").then(take("backoffEnd")).then(take("claude"))
    .expect(state.effect=="signal" and state.attempt==2).then(take("enqueue")).then(take("passivePrepare"))
    .expect(state.effect=="none" and state.phase=="enqueued").then(take("prepare")).expect(state.effect=="body")
  run scopeReplayTest = init.then(take("claude")).then(take("rebind")).then(take("enqueue")).expect(state.effect=="none")
    .then(take("expire")).then(take("claude")).then(take("enqueue")).then(take("rejoin")).then(take("prepare"))
    .expect(state.effect=="none").then(take("expire")).then(take("claude")).then(take("enqueue"))
    .then(take("oldDenied")).then(take("oldPrepare")).then(take("prepare")).expect(state.effect=="body")
  run gateReplayTest = init.then(take("startup")).then(take("pair")).then(take("claude")).then(take("codex"))
    .then(take("startupEnd")).then(take("block")).then(take("claude")).expect(state.phase=="free")
    .then(take("allow")).then(take("claude")).then(take("enqueue")).then(take("block")).then(take("prepare"))
    .expect(state.effect=="none").then(take("denied")).then(take("pair")).expect(state.effect=="body")
    .then(take("allow")).then(take("claude")).expect(state.effect=="passiveSignal").then(take("passivePrepare"))
    .expect(state.effect=="passiveBody" and state.owner=="pair").then(take("claude")).expect(state.effect=="none")
    .then(take("codex")).expect(state.owner=="pair")
  run hookReplayTest = init.then(take("managed")).then(take("wrongHook")).then(take("rpcUnknown"))
    .then(take("ledgerBusy")).expect(state.phase=="free").then(take("codex")).expect(state.effect=="body")
    .then(take("bodyUnknown")).then(take("restart")).then(take("pair")).then(take("claude")).then(take("codex"))
    .expect(state.owner=="codex" and state.effect=="none")
  run recoveryReplayTest = init.then(take("claude")).then(take("enqueue")).then(take("prepare")).then(take("reachable"))
    .then(take("down")).then(take("stable")).then(take("codex")).expect(state.phase=="admitted")
    .then(take("reachable")).then(take("stable")).expect(state.phase=="closed").then(take("down"))
    .then(take("pair")).then(take("codex")).then(take("claude")).expect(state.phase=="free" and state.effect=="passiveSignal")
    .then(take("cooled")).then(take("passivePrepare")).expect(state.phase=="free" and state.effect=="passiveBody")
    .then(take("passivePrepare")).expect(state.effect=="none").then(take("claude")).expect(state.effect=="signal")
    .then(take("oldDenied")).then(take("enqueue"))
    .then(take("oldPrepare")).expect(state.phase=="enqueued").then(take("prepare")).expect(state.effect=="body")
  run lateReplayTest = init.then(take("claude")).then(take("denied")).then(take("claude")).then(take("backoffEnd"))
    .then(take("claude")).then(take("enqueue")).then(take("reachable")).then(take("oldPrepare")).then(take("oldDenied"))
    .then(take("passivePrepare")).then(take("prepare")).then(take("staleFailure")).expect(state.phase=="enqueued")
    .then(take("denied")).expect(state.phase=="free")
    .then(take("stable")).expect(state.phase=="closed").then(take("enqueue")).then(take("prepare"))
    .then(take("denied")).then(take("passivePrepare")).then(take("staleFailure"))
    .expect(state.phase=="closed" and state.effect=="none")
  run interruptedReplayTest = init.then(take("claude")).then(take("enqueue")).then(take("reachable"))
    .then(take("down")).then(take("sameHeartbeat")).then(take("prepare")).expect(state.effect=="body")
    .then(take("reachable")).then(take("stable")).expect(state.phase=="closed")
  run briefReplayTest = init.then(take("claude")).then(take("enqueue")).then(take("reachable"))
    .then(take("markerUnknown")).then(take("staleFailure")).expect(state.phase=="enqueued")
    .then(take("denied")).expect(state.phase=="free").then(take("down"))
    .then(take("codex")).expect(state.phase=="admitted" and state.owner=="codex")
    .then(take("bodyUnknown")).then(take("denied")).expect(state.phase=="admitted")
}
