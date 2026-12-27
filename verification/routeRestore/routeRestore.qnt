


module routeRestore {
  type Route = {gen:str,phase:str,mail:str,wake:bool,paused:bool}
  pure val initial = {gen:"A",phase:"missing",mail:"none",wake:false,paused:false}


  pure val callbacks=Set("verified","conflict","failed","unloaded","migrate")
  pure val checking=Set("attaching","resuming","migrating")
  pure val events=Set("mail","restore","startup","register","verified","conflict","failed","verifiedB","conflictB","failedB",
                      "retry","replace","restart","pause","resume","pump","claimed","unknown","unloaded","unloadedB","migrate","migrateB")
  pure def result(s:Route,e:str):str =
    if(s.gen=="A") e
    else if(e=="verifiedB") "verified"
    else if(e=="failedB") "failed"
    else if(e=="conflictB") "conflict"
    else if(e=="unloadedB") "unloaded"
    else if(e=="migrateB") "migrate"
    else "other"
  pure def advance(s:Route,e:str):Route = {
    val done=result(s,e)
    if((e=="replace" or e=="restart") and s.gen=="A") s.with("gen","B").with("phase",if(e=="replace" and checking.contains(s.phase)) "draining" else "missing").with("wake",false)
    else if(s.phase=="draining" and callbacks.contains(e)) s.with("phase","missing")
    else if(e=="pause") s.with("paused",true).with("wake",false)
    else if(e=="resume" and s.paused) s.with("paused",false).with("wake",s.phase=="ready" and s.mail=="pending")
    else if(e=="mail" and s.mail=="none") s.with("mail","pending").with("wake",s.phase=="ready" and not(s.paused))
    else if(s.paused and checking.contains(s.phase) and callbacks.contains(done)) s.with("phase","missing")
    else if((e=="startup" or (e=="restore" and s.mail=="pending")) and s.phase=="missing" and not(s.paused)) s.with("phase","attaching")
    else if(Set("attaching","migrating").contains(s.phase) and done=="unloaded") s.with("phase",if(s.mail=="pending") "resuming" else "missing")
    else if(s.phase=="attaching" and done=="migrate" and not(s.paused)) s.with("phase",if(s.mail=="pending") "migrating" else "missing")
    else if(Set("attaching","resuming").contains(s.phase) and done=="verified") s.with("phase","ready").with("wake",s.mail=="pending")
    else if(checking.contains(s.phase) and done=="conflict") s.with("phase","held")
    else if(checking.contains(s.phase) and done=="failed") s.with("phase","delayed")
    else if(e=="retry" and Set("held","delayed").contains(s.phase)) s.with("phase","missing")
    else if(e=="claimed" and s.mail=="pending") s.with("mail","claimed").with("wake",false)
    else if(e=="unknown" and s.mail=="claimed") s.with("mail","unknown")
    else if(e=="pump" and s.wake and s.phase=="ready" and s.mail=="pending") s.with("wake",false).with("mail","sent")
    else s
  }
  pure def legal(s:Route,e:str):bool = {
    val t=advance(s,e)
    val verified=if(s.gen=="A") "verified" else "verifiedB"
    all {
      (s.mail!="sent" and t.mail=="sent") implies (s.wake and s.phase=="ready" and s.mail=="pending" and e=="pump"),
      Set("unknown","sent").contains(s.mail) implies t.mail==s.mail,
      (s.mail=="claimed") implies Set("claimed","unknown").contains(t.mail),
      (s.gen=="B" and callbacks.contains(e) and s.phase!="draining") implies t==s,
      (not(t.paused) and t.phase=="ready" and t.mail=="pending") implies t.wake,
      t.wake implies (t.phase=="ready" and t.mail=="pending" and advance(t,"pump").mail=="sent"),
      (Set("attaching","resuming").contains(s.phase) and e==verified) implies (t.wake==(s.mail=="pending" and not(s.paused))),
      (s.phase=="attaching" and e==verified and not(s.paused)) implies t.phase=="ready",
      (checking.contains(s.phase) and not(s.paused) and result(s,e)=="conflict") implies (t.phase=="held" and not(t.wake)),
      (t.phase=="resuming" and s.phase!="resuming") implies (Set("attaching","migrating").contains(s.phase) and result(s,e)=="unloaded" and s.mail=="pending" and not(s.paused)),
      (Set("attaching","migrating").contains(s.phase) and result(s,e)=="unloaded") implies (t.phase==(if(s.mail=="pending" and not(s.paused)) "resuming" else "missing")),
      (s.phase!="migrating" and t.phase=="migrating") implies (s.mail=="pending" and not(s.paused)),
      (s.phase=="migrating") implies t.phase!="ready",
      (s.gen=="A" and Set("restart","replace").contains(e)) implies Set("missing","draining").contains(t.phase),
      (s.paused and e!="resume") implies (not(t.wake) and (t.mail!="sent" or s.mail=="sent")),
      (s.paused and e=="resume") implies (t.gen==s.gen and not(t.paused)),
      (s.phase=="draining" and callbacks.contains(e)) implies (t.phase=="missing" and not(t.wake)),
      (s.phase=="missing" and not(s.paused) and e=="startup") implies t.phase=="attaching",
      (s.paused and Set("missing","attaching","ready").contains(s.phase) and s.mail=="pending") implies advance(advance(advance(advance(s,"resume"),"restore"),verified),"pump").mail=="sent",
      (checking.contains(s.phase) and Set("restore","pump","register").contains(e)) implies t==s,
      (s.phase=="missing" and s.mail!="pending" and e=="restore") implies t==s,
      (s.phase=="missing" and not(s.paused) and s.mail=="pending") implies advance(advance(advance(s,"restore"),verified),"pump").mail=="sent"
    }
  }
  pure def extend(xs:Set[Route]):Set[Route]=xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable=1.to(11).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Route
  var event:str
  action init=all {state'=initial,event'="init"}
  action take(e:str):bool=all {state'=advance(state,e),event'=e}
  action step={nondet e=events.oneOf() take(e)}
  run closureTest=init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))))
  run arrivalReplayTest=init.then(take("startup")).then(take("verified")).then(take("mail")).then(take("pump")).expect(state.mail=="sent")
  run idleStartupReplayTest=init.then(take("startup")).then(take("verified")).expect(state.phase=="ready" and not(state.wake))
  run idleConflictReplayTest=init.then(take("startup")).then(take("migrate")).expect(state.phase=="missing")
  run pausedConflictReplayTest=init.then(take("mail")).then(take("restore")).then(take("pause")).then(take("migrate"))
    .then(take("resume")).then(take("restore")).then(take("verified")).then(take("pump")).expect(state.mail=="sent")
  run migrationClaimReplayTest=init.then(take("mail")).then(take("restore")).then(take("migrate"))
    .then(take("claimed")).then(take("unknown")).then(take("unloaded")).expect(state.phase=="missing")
  run unloadedReplayTest=init.then(take("startup")).then(take("unloaded")).expect(state.phase=="missing")
    .then(take("restore")).then(take("mail")).then(take("restore")).then(take("unloaded")).then(take("verified")).then(take("pump")).expect(state.mail=="sent")
  run arrivedBeforeProbeReplayTest=init.then(take("startup")).then(take("mail")).then(take("unloaded"))
    .then(take("verified")).then(take("pump")).expect(state.mail=="sent")
  run noLongerPendingReplayTest=init.then(take("mail")).then(take("restore")).then(take("claimed")).then(take("unknown"))
    .then(take("unloaded")).expect(state.phase=="missing" and not(state.wake))
  run migrationReplayTest=init.then(take("mail")).then(take("restore")).then(take("migrate")).then(take("replace"))
    .then(take("conflict")).then(take("restore")).then(take("verifiedB")).then(take("pump")).expect(state.mail=="sent")
  run oldMigrationSuccessReplayTest=init.then(take("mail")).then(take("restore")).then(take("migrate")).then(take("replace"))
    .then(take("verified")).then(take("restore")).then(take("verifiedB")).then(take("pump")).expect(state.mail=="sent")
  run replacedDelayReplayTest=init.then(take("mail")).then(take("restore")).then(take("failed")).then(take("replace"))
    .then(take("restore")).then(take("verifiedB")).then(take("pump")).expect(state.mail=="sent")
  run duringStartupReplayTest=init.then(take("startup")).then(take("mail")).then(take("verified")).then(take("pump")).expect(state.mail=="sent")
  run pauseReplayTest=init.then(take("mail")).then(take("restore")).then(take("pause")).then(take("resume"))
    .then(take("verified")).then(take("pump")).expect(state.mail=="sent")
  run restartReplayTest=init.then(take("restart")).then(take("startup")).then(take("mail")).then(take("pause"))
    .then(take("failedB")).then(take("resume")).then(take("restore")).then(take("verifiedB")).then(take("pump")).expect(state.mail=="sent")
  run resumedReplayTest=init.then(take("restore")).then(take("mail")).then(take("restore")).then(take("restore"))
    .then(take("register")).then(take("pump")).then(take("verified")).then(take("pump")).then(take("pump")).expect(state.mail=="sent")
  run conflictReplayTest=init.then(take("mail")).then(take("restore")).then(take("conflict")).then(take("pump")).expect(state.phase=="held")
  run staleReplayTest=init.then(take("mail")).then(take("restore")).then(take("replace")).then(take("conflict")).then(take("pump")).expect(state.phase=="missing")
  run failedReplayTest=init.then(take("mail")).then(take("restore")).then(take("failed")).then(take("pump")).then(take("retry"))
    .then(take("restore")).then(take("verified")).then(take("pump")).expect(state.mail=="sent")
  run oldFailureReplayTest=init.then(take("mail")).then(take("restore")).then(take("replace")).then(take("failed")).expect(state.phase=="missing")
  run drainedReplayTest=init.then(take("mail")).then(take("restore")).then(take("replace")).then(take("restore"))
    .then(take("failed")).then(take("restore")).then(take("verifiedB")).then(take("pump")).expect(state.mail=="sent")
  run oldSuccessReplayTest=init.then(take("mail")).then(take("restore")).then(take("replace")).then(take("verified")).expect(not(state.wake))
  run claimedReplayTest=init.then(take("mail")).then(take("restore")).then(take("claimed")).then(take("unknown"))
    .then(take("verified")).then(take("pump")).expect(state.mail=="unknown")
}
