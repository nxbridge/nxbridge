module roomProvider {


  type Record = {phase:str,open:bool,retry:bool,fresh:bool,a:bool,b:bool}
  pure val blank = {phase:"idle",open:false,retry:false,fresh:false,a:false,b:false}
  pure val failure = {phase:"failed",open:false,retry:false,fresh:false,a:true,b:true}
  pure val clear = Set("rebind","disableEnable","provider","subjectRejoin")
  pure val inert = Set("restart","heartbeat","preview","shortened","noSpace","other","self","empty","tool","oldText",
    "wrongTurn","oldStart","duplicateStart","wrongTurnFailed","wrongSubscriptionFailed","probe","wrongSubscription")
  pure val events = inert.union(clear).union(Set("retry","failed","start","end","text","statusA","statusB","rejoinA"))
  pure def update(s:Record,e:str):Record =
    if(clear.contains(e)) blank
    else if(e=="retry" and s.open) { ...s,retry:true }
    else if(e=="failed" and s.open) (if(s.retry) failure else if(s.phase=="ready") blank else { ...s,open:false,fresh:false })
    else if(e=="start" or e=="end") { ...s,open:e=="start",retry:false,fresh:e=="start" and s.phase=="failed" }
    else if(e=="text" and s.fresh) { ...s,phase:"ready",fresh:false }
    else if(e=="rejoinA" or (s.phase=="ready" and e=="statusA")) { ...s,a:false }
    else if(s.phase=="ready" and e=="statusB") { ...s,b:false }
    else s
  pure def shown(s:Record,e:str):bool = s.phase=="ready" and ((e=="statusA" and s.a) or (e=="statusB" and s.b))
  var saved:Record
  var event:str
  var state:{shown:bool}
  action init = all {saved'=blank,event'="init",state'={shown:false}}
  action take(e:str):bool = all {saved'=update(saved,e),event'=e,state'={shown:shown(saved,e)}}
  action step = { nondet e=events.oneOf() take(e) }
  pure val cases = tuples(Set("idle","failed","ready"),Set(false,true),Set(false,true),Set(false,true),Set(false,true),Set(false,true))
    .map(((p,o,r,f,a,b))=>{phase:p,open:o,retry:r,fresh:f,a:a,b:b}).filter(s=>(not(s.fresh) or s.phase=="failed" and s.open) and (not(s.retry) or s.open))
  run proofTest = init.expect(cases.forall(s=>events.forall(e=>{
    val t=update(s,e)
    and {
      (t.phase=="ready" and s.phase!="ready") implies (e=="text" and s.phase=="failed" and s.fresh),
      (s.phase!="failed" and t.phase=="failed") implies (e=="failed" and s.retry),
      inert.contains(e) implies (s==t and not(shown(s,e))),
      clear.contains(e) implies t==blank,
      shown(s,e) implies (not(shown(t,e)) and e!="other" and e!="self" and s.phase=="ready"),
      (e=="statusA" or e=="rejoinA") implies s.b==t.b,
      e=="statusB" implies s.a==t.a,
    }
  })))
  run progressTest = init.expect(cases.forall(s=>{
    val ready=update(update(update(update(update(s,"start"),"retry"),"failed"),"start"),"text")
    shown(ready,"statusA") and shown(update(ready,"statusA"),"statusB")
  }))
  run readersReplayTest = init.then(take("start")).then(take("retry")).then(take("failed")).then(take("start"))
    .then(take("text")).then(take("end")).then(take("restart")).then(take("self")).then(take("other"))
    .then(take("preview")).then(take("heartbeat")).then(take("shortened")).then(take("noSpace"))
    .then(take("statusA")).expect(state.shown).then(take("restart")).then(take("statusA")).expect(not(state.shown))
    .then(take("statusB")).expect(state.shown).then(take("statusB")).expect(not(state.shown))
  run evidenceReplayTest = init.then(take("start")).then(take("retry")).then(take("failed")).then(take("oldText"))
    .then(take("oldStart")).then(take("text")).then(take("statusA")).expect(not(state.shown))
    .then(take("start")).then(take("probe")).then(take("empty")).then(take("tool")).then(take("oldText"))
    .then(take("wrongTurn")).then(take("wrongSubscription")).then(take("statusA")).expect(not(state.shown))
    .then(take("end")).then(take("text")).then(take("statusB")).expect(not(state.shown))
    .then(take("start")).then(take("text")).then(take("statusB")).expect(state.shown)
  run failureReplayTest = init.then(take("start")).then(take("retry")).then(take("end")).then(take("start")).then(take("failed"))
    .then(take("start")).then(take("text")).then(take("statusA")).expect(not(state.shown))
    .then(take("retry")).then(take("failed")).then(take("start")).then(take("text")).then(take("statusA")).expect(state.shown)
    .then(take("retry")).then(take("failed")).then(take("statusB")).expect(not(state.shown))
    .then(take("start")).then(take("text")).then(take("statusA")).expect(state.shown)
    .then(take("failed")).then(take("statusB")).expect(not(state.shown))
  run duplicateReplayTest = init.then(take("start")).then(take("end")).then(take("retry")).then(take("failed"))
    .then(take("start")).then(take("text")).then(take("statusA")).expect(not(state.shown))
    .then(take("retry")).then(take("duplicateStart")).then(take("wrongTurnFailed")).then(take("wrongSubscriptionFailed"))
    .then(take("failed")).then(take("start")).then(take("wrongSubscription")).then(take("text"))
    .then(take("statusA")).expect(state.shown).then(take("statusB")).expect(state.shown)
  run memberReplayTest = init.then(take("start")).then(take("retry")).then(take("failed")).then(take("rejoinA"))
    .then(take("start")).then(take("text")).then(take("statusA")).expect(not(state.shown))
    .then(take("statusB")).expect(state.shown).then(take("retry")).then(take("failed"))
    .then(take("start")).then(take("text")).then(take("statusA")).expect(state.shown)
  run routeReplayTest = init.then(take("start")).then(take("retry")).then(take("failed")).then(take("rebind"))
    .then(take("start")).then(take("text")).then(take("statusA")).expect(not(state.shown))
  run providerReplayTest = init.then(take("start")).then(take("retry")).then(take("failed")).then(take("provider"))
    .then(take("start")).then(take("text")).then(take("statusA")).expect(not(state.shown))
  run leaveReplayTest = init.then(take("start")).then(take("retry")).then(take("failed")).then(take("start"))
    .then(take("text")).then(take("subjectRejoin")).then(take("statusA")).expect(not(state.shown))
  run boundaryReplayTest = init.then(take("start")).then(take("retry")).then(take("failed")).then(take("start"))
    .then(take("text")).then(take("disableEnable")).then(take("statusB")).expect(not(state.shown))
}
