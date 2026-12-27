




module nativeHandoff {
  type Native = { phase:str, work:str, other:bool, aged:bool, probe:str, blocked:bool, effect:str }
  pure val initial = {phase:"live",work:"none",other:false,aged:false,probe:"none",blocked:false,effect:"none"}
  pure val effects = Set("commit","settings","generation","readiness")
  pure val events = effects.union(Set("check","claim","release","other","otherDone","late","timeout","retry","resume","finish",
    "prepare","fenced","direct","ready","preflight","missed","abort","tick","seal"))
  pure val paused = Set("draining","sealed")
  pure val preparing = Set("prepare","fenced","direct")
  pure val waiting = Set("deferred","visible")
  pure def eligible(s:Native):bool = not(paused.contains(s.phase)) and not(s.blocked)
  pure def idle(s:Native):bool = s.work=="none" and not(s.other)
  pure def revoke(s:Native):Native = s.with("probe",if (s.probe=="fresh") "old" else s.probe)
  pure def drain(s:Native):Native =
    revoke(s).with("phase","draining")
  pure def advance(input:Native,e:str):Native = {
    val s = input.with("effect","none")
    if (s.phase=="sealed") s
    else if (e=="prepare" and s.phase=="live" and idle(s)) s.with("phase","prepare")
    else if (Set("fenced","direct").contains(e) and s.phase=="prepare") s.with("phase",e)
    else if (e=="abort" and preparing.contains(s.phase))
      s.with("phase",if (s.phase=="fenced") "deferred" else "live")
    else if ((e=="preflight" and not(paused.contains(s.phase) or preparing.contains(s.phase))) or
             (e=="ready" and preparing.contains(s.phase))) {
      if (idle(s)) drain(s)
      else if (s.phase=="direct") s.with("phase","live")
      else if (waiting.contains(s.phase)) s
      else s.with("phase",if (s.aged) "visible" else "deferred")
    }
    else if (s.phase=="draining") {
      if (e=="abort") s.with("phase",if (s.aged) "visible" else "deferred")
      else if (e=="seal") s.with("phase","sealed")
      else s
    }
    else if (e=="claim") revoke(s).with("blocked",true)
    else if (e=="other") s.with("other",true)
    else if (e=="otherDone") s.with("other",false)
    else if (e=="release") s.with("blocked",false)
    else if (e=="check" and eligible(s) and s.work=="none") s.with("probe","fresh")
    else if (e=="retry") s.with("probe","none")
    else if (effects.contains(e) and eligible(s) and s.probe=="fresh" and s.work=="none") {
      val hard = e=="commit" or e=="settings"
      s.with("effect",e).with("probe","none").with("work",if (hard) "committed" else "none")
    }
    else if (e=="resume" and s.work=="committed") s.with("work","restoring")
    else if (e=="tick" and s.phase=="deferred") s.with("phase","visible").with("aged",true)
    else if (e=="finish") s.with("work","none")
    else s
  }
  pure def legal(s:Native,e:str):bool = {
    val t = advance(s,e)
    val afterSettlement = advance(advance(advance(advance(s,"finish"),"otherDone"),"preflight"),"seal")
    all {
      paused.contains(t.phase) implies (idle(t) and t.probe!="fresh" and t.effect=="none"),
      (e=="preflight" and not(preparing.contains(s.phase)) and not(idle(s))) implies
        (waiting.contains(t.phase) and t.work==s.work and t.other==s.other and t.probe==s.probe and t.blocked==s.blocked),
      (e=="preflight" and idle(s) and not(paused.contains(s.phase) or preparing.contains(s.phase))) implies t.phase=="draining",
      (e=="ready" and preparing.contains(s.phase)) implies ((t.phase=="draining")==idle(s)),
      (preparing.contains(s.phase) and Set("abort","direct","fenced","tick","timeout").contains(e)) implies
        (t.probe==s.probe and t.work==s.work and t.other==s.other and not(paused.contains(t.phase))),
      (e=="tick") implies (t.work==s.work and t.other==s.other),
      (e=="resume" and s.work=="committed") implies t.work=="restoring",
      (t.effect!="none") implies (eligible(s) and s.work=="none" and s.probe=="fresh" and t.effect==e),
      (e=="retry" or s.probe=="old" or s.phase=="sealed") implies t.effect=="none",
      (e=="other" or e=="otherDone") implies (eligible(t)==eligible(s) and t.work==s.work and t.probe==s.probe),
      (e=="other" and not(paused.contains(s.phase))) implies t.other,
      (e=="timeout" or e=="missed" or e=="late") implies t==s.with("effect","none"),
      (e=="claim" or t.work!="none") implies t.probe!="fresh",
      (s.aged and waiting.contains(t.phase)) implies (t.phase=="visible" and t.aged),
      (e=="finish") implies t.other==s.other,
      (e=="abort" and s.phase=="draining") implies (waiting.contains(t.phase) and t.probe!="fresh"),
      (e=="tick" and s.phase=="deferred") implies Set("visible","draining").contains(t.phase),
      (e=="preflight" and s.phase=="visible" and not(idle(s))) implies t.phase=="visible",
      waiting.contains(s.phase) implies afterSettlement.phase=="sealed",
    }
  }
  pure def extend(xs:Set[Native]):Set[Native] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(12).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Native
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))) and
    effects.forall(effect=>reachable.exists(s=>s.effect==effect)) and reachable.exists(s=>s.phase=="visible" and s.work=="restoring"))
  run restartReplayTest = init.then(take("check")).then(take("commit")).then(take("preflight")).then(take("resume"))
    .then(take("tick")).then(take("preflight")).then(take("finish")).then(take("missed")).then(take("preflight")).then(take("seal"))
  run settingsReplayTest = init.then(take("check")).then(take("settings")).then(take("preflight"))
    .then(take("tick")).then(take("timeout")).then(take("tick")).then(take("finish")).then(take("preflight")).then(take("seal"))
  run fencedReplayTest = init.then(take("check")).then(take("prepare")).then(take("fenced")).then(take("abort"))
    .then(take("commit")).then(take("finish")).then(take("preflight")).then(take("seal"))
  run directReplayTest = init.then(take("prepare")).then(take("direct")).then(take("check"))
    .then(take("commit")).then(take("ready")).then(take("resume")).then(take("finish"))
  run prepareReplayTest = init.then(take("check")).then(take("prepare")).then(take("other"))
    .then(take("ready")).then(take("commit")).then(take("finish")).then(take("otherDone")).then(take("preflight")).then(take("seal"))
  run epochReplayTest = init.then(take("check")).then(take("preflight")).then(take("commit"))
    .then(take("abort")).then(take("readiness")).then(take("generation")).then(take("commit"))
    .then(take("check")).then(take("late")).then(take("commit")).then(take("finish"))
  run targetReplayTest = init.then(take("claim")).then(take("check")).then(take("release"))
    .then(take("check")).then(take("claim")).then(take("commit")).then(take("release"))
    .then(take("commit")).then(take("generation")).then(take("check")).then(take("other")).then(take("readiness"))
  run ageReplayTest = init.then(take("other")).then(take("preflight")).then(take("tick"))
    .then(take("otherDone")).then(take("preflight")).then(take("abort")).then(take("other")).then(take("preflight"))
  run parallelReplayTest = init.then(take("check")).then(take("commit")).then(take("preflight")).then(take("other"))
    .then(take("resume")).then(take("finish")).then(take("preflight")).then(take("otherDone"))
    .then(take("missed")).then(take("preflight")).then(take("seal"))
  run retryReplayTest = init.then(take("check")).then(take("retry")).then(take("readiness"))
    .then(take("check")).then(take("generation")).then(take("check")).then(take("preflight"))
    .then(take("seal")).then(take("generation")).then(take("readiness"))
}
