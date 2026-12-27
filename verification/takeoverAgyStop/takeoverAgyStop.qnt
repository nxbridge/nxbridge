

module takeoverAgyStop {
  type Stop = {phase:str,owner:bool,record:str,displaced:bool,numbered:bool,sent:bool,fenced:bool,occupied:bool,
    draining:bool,history:bool,fileClosed:bool}
  pure val initial = {phase:"reserved",owner:true,record:"same",displaced:false,numbered:false,sent:false,fenced:false,occupied:false,
    draining:false,history:false,fileClosed:false}
  pure def held(s:Stop):bool = s.phase!="done"
  pure def pending(s:Stop):bool = s.phase=="stopping"
  pure val records = Set("missing","successor","inconsistent","same")


  pure val denied = Set("alive","unknown","closed","stale","unverified","released","wrongHolder",
    "wrongNumber","priorLease","wrongProcess","oldCallback","foreign","patrol","lateSend","otherSession","refused","timeout")
  pure val events = denied.union(records).union(Set("cancel","guardFailed","submit","direct","send","accepted",
    "restart","error","fence","notReceived","dead","changedDuringProbe","commitFailed","transferAck"))
  pure def finish(s:Stop,dead:bool):Stop =
    { ...s,phase:"done",owner:false,history:dead,fileClosed:s.fileClosed or (dead and s.record=="same" and not(s.displaced)) }
  pure def advance(s:Stop,e:str):Stop = {
    if (not(held(s))) s
    else if (e=="restart" or e=="error" or e=="guardFailed") {
      if (e=="restart" or pending(s)) s.with("owner",false) else finish(s,false)
    }

    else if (e=="successor") { ...s,owner:false,record:"successor",displaced:true }
    else if (records.contains(e)) s.with("record",e)

    else if (e=="accepted" and s.sent and not(s.fenced)) s.with("occupied",true)
    else if (e=="fence" and not(s.owner) and s.numbered) s.with("fenced",true)

    else if (e=="transferAck" and s.occupied and s.numbered) s.with("draining",true)
    else if (s.owner) {
      if (s.phase=="reserved" and s.record=="same" and (e=="submit" or e=="direct"))
        { ...s,phase:"stopping",numbered:e=="submit" }
      else if (pending(s) and e=="send" and s.record=="same") s.with("sent",true)
      else s
    }
    else if (s.phase=="reserved") { if (e=="patrol") finish(s,false) else s }

    else if (e=="dead") finish(s,true)
    else if (e=="notReceived" and s.fenced and s.record=="same" and not(s.occupied or s.fileClosed)) finish(s,false)
    else if (e=="commitFailed" and s.record=="same" and not(s.displaced)) s.with("fileClosed",true)
    else s
  }
  pure def law(s:Stop,e:str):bool = {
    val t = advance(s,e)
    all {
      (not(held(s))) implies t==s,
      (not(s.owner)) implies (not(t.owner) and t.sent==s.sent),
      (s.displaced or (held(s) and e=="successor")) implies (t.displaced and not(t.owner) and t.fileClosed==s.fileClosed),
      (pending(s) and Set("successor","patrol").contains(e)) implies pending(t),
      (s.owner and not(Set("guardFailed","error").contains(e))) implies held(t),
      (not(s.sent) and t.sent) implies (e=="send" and pending(s) and s.owner and s.record=="same"),
      (s.sent or s.occupied) implies t.sent,
      s.occupied implies t.occupied,
      s.fenced implies (t.fenced and not(t.owner) and t.occupied==s.occupied),
      (not(s.fenced) and t.fenced) implies (e=="fence" and pending(s) and not(s.owner) and s.numbered),
      (not(s.occupied) and t.occupied) implies (e=="accepted" and pending(s) and s.sent and not(s.fenced)),
      (pending(s) and s.sent and not(s.fenced) and e=="accepted") implies t.occupied,
      (t.draining and not(s.draining)) implies (e=="transferAck" and s.occupied and s.numbered and held(t) and not(t.history)),
      (pending(s) and not(held(t))) implies (not(s.owner) and
        (e=="dead" or (e=="notReceived" and s.numbered and s.fenced and s.record=="same" and not(s.occupied or s.fileClosed)))),
      (t.history and not(s.history)) implies (e=="dead" and pending(s) and not(s.owner)),
      (t.fileClosed and not(s.fileClosed)) implies
        (s.record=="same" and pending(s) and not(s.owner or s.displaced) and (e=="dead" or e=="commitFailed")),
      (pending(s) and s.occupied and e!="dead") implies held(t),
      (pending(s) and not(s.owner) and e=="dead") implies (t.history and not(held(t))),
      (denied.exclude(Set("patrol")).contains(e) or e=="cancel" or e=="changedDuringProbe") implies t==s,
    }
  }
  pure def progress(s:Stop):bool = {
    val recovered = advance(s,"restart")
    val absent = advance(advance(recovered,"fence"),"notReceived")
    all {
      (s.phase=="reserved") implies not(held(advance(recovered,"patrol"))),
      pending(s) implies not(held(advance(recovered,"dead"))),
      (pending(s) and s.numbered and not(s.occupied or s.fileClosed) and s.record=="same") implies
        (not(held(absent) or absent.history)),
    }
  }
  pure def extend(xs:Set[Stop]):Set[Stop] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(10).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Stop
  var event:str
  action init = all {state'=initial,event'="init"}
  action take(e:str):bool = all {state'=advance(state,e),event'=e}
  action step = { nondet e=events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>
    progress(s) and events.forall(e=>law(s,e))) and
    reachable.exists(s=>s.occupied and s.history) and reachable.exists(s=>s.numbered and not(s.sent or held(s))))
  run cancelReplayTest = init.then(take("cancel")).then(take("guardFailed")).then(take("lateSend"))
    .expect(not(held(state) or state.history))
  run beforeCloseReplayTest = init.then(take("cancel")).then(take("restart")).then(take("patrol"))
    .expect(not(held(state) or state.history))
  run absentReplayTest = init.then(take("submit")).then(take("restart")).then(take("alive"))
    .then(take("wrongNumber")).then(take("wrongHolder")).then(take("priorLease")).then(take("unknown"))
    .then(take("lateSend")).then(take("fence")).then(take("notReceived")).expect(not(held(state) or state.history or state.sent))
  run interruptedReplayTest = init.then(take("submit")).then(take("send")).then(take("accepted"))
    .then(take("error")).then(take("restart")).then(take("released")).then(take("unverified"))
    .then(take("alive")).then(take("unknown")).then(take("changedDuringProbe")).expect(held(state))
    .then(take("commitFailed")).then(take("restart")).then(take("dead")).expect(state.history and state.fileClosed)
  run receiptReplayTest = init.then(take("submit")).then(take("send")).then(take("restart"))
    .then(take("notReceived")).expect(held(state)).then(take("accepted")).then(take("fence"))
    .then(take("notReceived")).expect(state.occupied and held(state))
    .then(take("otherSession")).then(take("transferAck")).then(take("alive")).expect(state.draining and held(state))
    .then(take("dead")).expect(state.history)
  run fencedReplayTest = init.then(take("submit")).then(take("send")).then(take("restart"))
    .then(take("fence")).then(take("accepted")).then(take("notReceived")).then(take("accepted")).then(take("transferAck"))
    .expect(not(held(state) or state.occupied or state.draining or state.history))
  run missingReplayTest = init.then(take("direct")).then(take("send")).then(take("restart"))
    .then(take("missing")).then(take("unknown")).then(take("alive")).then(take("dead"))
    .expect(state.history and not(state.fileClosed))
  run successorReplayTest = init.then(take("submit")).then(take("send")).then(take("restart"))
    .then(take("inconsistent")).then(take("patrol")).expect(held(state)).then(take("successor")).then(take("patrol"))
    .then(take("alive")).then(take("unknown")).expect(held(state) and state.displaced)
    .then(take("dead")).expect(state.history and not(state.fileClosed))
  run restoredReplayTest = init.then(take("submit")).then(take("send")).then(take("restart"))
    .then(take("successor")).then(take("patrol")).then(take("restart")).then(take("same"))
    .then(take("lateSend")).then(take("alive")).expect(held(state) and state.displaced)
    .then(take("dead")).expect(state.history and not(state.fileClosed))
  run displacedReplayTest = init.then(take("successor")).then(take("same"))
    .then(take("submit")).then(take("send")).expect(not(state.sent or pending(state) or state.owner))
    .then(take("patrol")).expect(not(held(state) or state.history))
  run oldDeathReplayTest = init.then(take("direct")).then(take("send")).then(take("restart"))
    .then(take("successor")).then(take("dead")).expect(state.history and not(state.fileClosed))
}
