module roomCompletion {




  type Budget = { used:int, cap:int, config:int, lease:str, current:bool }
  pure val initial = {used:0,cap:4,config:4,lease:"none",current:false}
  pure val bypass = Set("passiveWake","a12","append","oldHuman","timer","staleReceipt","repeat","rejoin")
  pure val results = Set("submit","uncertain","knownUnsent","inert","worked","restart")
  pure val events = bypass.union(results).union(Set("other","human","lateHuman","lateRaised","zero","lower","raise","reserve"))
  pure def submitAllowed(b:Budget): bool =
    b.lease == "held" and b.current and b.cap > 0 and b.used <= b.cap
  pure def canReserve(b:Budget): bool = b.lease == "none" and b.used < b.cap
  pure def clear(b:Budget, refund:bool): Budget =
    { ...b, lease:"none", current:false, used:if (b.current and refund) b.used-1 else b.used }
  pure def budget(b:Budget,e:str): Budget = {
    if (e == "zero") { ...b, cap:0, config:0 }
    else if (e == "lower") { ...b, cap:if (b.cap < 2) b.cap else 2, config:2 }
    else if (e == "raise") { ...b, config:4 }
    else if (e == "human") { ...b, cap:b.config, used:0, current:false }
    else if (e == "lateRaised") { ...b, cap:b.config }
    else if (e == "other" and b.used < b.cap) { ...b, used:b.used+1 }
    else if (e == "reserve" and canReserve(b)) { ...b, used:b.used+1, lease:"held", current:true }
    else if (e == "knownUnsent" and (b.lease == "held" or b.lease == "unproven")) clear(b,true)
    else if (e == "submit" and submitAllowed(b)) { ...b, lease:"started" }

    else if ((e == "uncertain" and submitAllowed(b)) or (e == "restart" and b.lease == "held")) { ...b, lease:"unproven" }
    else if ((b.lease == "started" or b.lease == "unproven") and (e == "worked" or e == "inert")) clear(b,e == "inert")
    else b
  }
  pure def legal(b:Budget,e:str): bool = {
    val t = budget(b,e)
    and {
      bypass.contains(e) implies t == b,
      t.used >= 0 and t.used <= 4 and t.cap <= t.config,
      t.current implies (t.lease != "none" and t.used > 0),
      t.cap > b.cap implies (e == "human" or e == "lateRaised"),
      e == "lateHuman" implies (t.used == b.used and t.cap == b.cap),
      e == "lateRaised" implies t.used == b.used,
      (t.used < b.used and e != "human") implies (b.current and t.used == b.used-1 and
        ((e == "knownUnsent" and b.lease == "held") or (e == "inert" and b.lease == "started") or
         (Set("knownUnsent","inert").contains(e) and b.lease == "unproven"))),
      t.used > b.used implies (t.used == b.used+1 and t.used <= t.cap and (e == "reserve" or e == "other")),
      (e == "reserve" and b.used >= b.cap) implies t == b,
      (e == "reserve" and canReserve(b)) implies (t.lease == "held" and submitAllowed(t)),
      (e == "submit" and t != b) implies (b.current and b.lease == "held" and b.used <= b.cap and b.cap > 0),
      e == "restart" implies (t.used == b.used and t.lease != "held"),
    }
  }
  pure def extendB(xs:Set[Budget]): Set[Budget] = xs.union(xs.map(b => events.map(e => budget(b,e))).flatten())
  pure val budgets = 1.to(12).fold(Set(initial),(xs,_) => extendB(xs))





  type Slot = { phase:str, b:Budget }
  pure val first = {phase:"waiting",b:initial}
  pure val endings = Set("endIdle","endBusy","lateIdle","lateBusy")
  pure val closeEvents = Set("settled","left","append","closed")
  pure val passive = Set("passiveWake","a12","noticeEnd","replay","wrongTurn","activeAgain","oneOfManySettled")
  pure val allEvents = events.union(endings).union(closeEvents).union(passive).union(Set("observed","busy","newAdmission"))
  pure def advance(s:Slot,e:str): Slot = {
    val p = s.phase
    val b = s.b
    if (p == "waiting" and endings.contains(e))
      { ...s, phase:if (e == "endIdle") "due" else if (e == "lateIdle") "late" else "appendOnly" }
    else if (p == "late" and e == "observed") { ...s, phase:"due" }
    else if (p == "retry" and e == "newAdmission") { ...s, phase:"due" }
    else if (e == "reserve")
      (if (p == "due" and canReserve(b)) {phase:"held",b:budget(b,e)} else s)
    else if (p == "held" and (e == "human" or e == "busy" or closeEvents.contains(e)))
      {phase:"appendOnly",b:budget(budget(b,"knownUnsent"),e)}
    else if (p == "held" and (e == "knownUnsent" or e == "restart"))
      {phase:if (e == "restart") "spent" else "retry",b:budget(b,e)}
    else if (p == "held" and (e == "submit" or e == "uncertain"))
      (if (submitAllowed(b)) {phase:"spent",b:budget(b,e)} else {phase:"appendOnly",b:budget(b,"knownUnsent")})
    else if (p != "spent" and (closeEvents.contains(e) or (p != "waiting" and (e == "busy" or e == "human"))))
      {phase:"appendOnly",b:budget(b,e)}
    else { ...s, b:budget(b,e) }
  }
  pure def jointLegal(s:Slot,e:str): bool = {
    val t = advance(s,e)
    and {
      passive.contains(e) implies t == s,
      (s.phase == "appendOnly" or s.phase == "spent") implies t.phase == s.phase,
      (t.phase == "held") == (t.b.lease == "held"),
      (s.phase != "held" and t.phase == "held") implies
        (e == "reserve" and s.phase == "due" and s.b.used < s.b.cap and t.b.used == s.b.used+1),
      (s.phase != "spent" and t.phase == "spent") implies (s.phase == "held" and
        (e == "restart" or (submitAllowed(s.b) and (e == "submit" or e == "uncertain")))),
      (s.phase != "spent" and t.b.lease == "started") implies t.phase == "spent",
      (s.phase == "late" and e == "observed") implies t.phase == "due",
      (Set("due","late","held","retry").contains(s.phase) and e == "busy") implies t.phase == "appendOnly",
      (s.phase == "retry" and e == "reserve") implies t == s,
      (s.phase == "held" and e == "knownUnsent") implies t.phase == "retry",
      (s.phase == "held" and e == "append") implies (t.phase == "appendOnly" and t.b.used == s.b.used-1),
    }
  }
  pure def progress(s:Slot): bool = {
    val ready = advance(s,"newAdmission")
    (Set("due","retry").contains(s.phase) and canReserve(s.b)) implies
      advance(advance(ready,"reserve"),"submit").phase == "spent"
  }

  pure val phases = Set("waiting","late","due","held","spent","appendOnly","retry")
  pure def consistent(s:Slot): bool = and {
    (s.phase == "held") == (s.b.lease == "held"),
    s.phase == "held" implies s.b.current,
    (s.b.lease == "started" or s.b.lease == "unproven") implies s.phase == "spent",
  }
  pure val slots = tuples(budgets,phases).map(((b,p)) => {phase:p,b:b}).filter(consistent)
  var state:Slot
  var event:str
  var firstActive:bool
  action init = all { state' = first, event' = "init", firstActive' = true }
  action take(e:str): bool = all { state' = advance(state,e), event' = e, firstActive' = firstActive }
  action step = { nondet e = allEvents.oneOf() take(e) }
  run closureTest = init.expect(extendB(budgets) == budgets and slots.contains(first) and
    budgets.forall(b => events.forall(e => legal(b,e))) and
    slots.forall(s => progress(s) and allEvents.forall(e =>
      jointLegal(s,e) and consistent(advance(s,e)) and budgets.contains(advance(s,e).b))) and
    phases.forall(p => slots.exists(s => s.phase == p)))
  run idleReplayTest = init.then(take("endIdle")).then(take("reserve")).then(take("submit"))
    .then(take("inert")).then(take("inert")).then(take("replay")).then(take("reserve"))
  run busyReplayTest = init.then(take("lateBusy")).then(take("activeAgain")).then(take("observed"))
    .then(take("reserve")).then(take("append")).then(take("noticeEnd")).then(take("endIdle"))
  run changedReplayTest = init.then(take("lateIdle")).then(take("observed")).then(take("reserve"))
    .then(take("busy")).then(take("submit")).then(take("activeAgain")).then(take("reserve"))
  run appendReplayTest = init.then(take("endIdle")).then(take("reserve")).then(take("append"))
    .then(take("submit")).then(take("noticeEnd"))
  run exhaustedReplayTest = init.then(take("other")).then(take("other")).then(take("other"))
    .then(take("endIdle")).then(take("reserve")).then(take("other")).then(take("uncertain"))
    .then(take("passiveWake")).then(take("a12")).then(take("oldHuman")).then(take("restart"))
    .then(take("other")).then(take("lateHuman")).then(take("human")).then(take("other"))
  run staleReplayTest = init.then(take("endIdle")).then(take("reserve")).then(take("submit"))
    .then(take("human")).then(take("other")).then(take("inert")).then(take("staleReceipt"))
  run zeroReplayTest = init.then(take("endIdle")).then(take("reserve")).then(take("zero"))
    .then(take("raise")).then(take("lateHuman")).then(take("submit")).then(take("human")).then(take("lower")).then(take("raise"))
  run restartReplayTest = init.then(take("endIdle")).then(take("reserve")).then(take("restart"))
    .then(take("reserve")).then(take("knownUnsent")).then(take("other")).then(take("human")).then(take("other"))
  run retryReplayTest = init.then(take("endIdle")).then(take("reserve")).then(take("knownUnsent"))
    .then(take("reserve")).then(take("newAdmission")).then(take("oneOfManySettled")).then(take("reserve"))
    .then(take("submit")).then(take("restart")).then(take("inert")).then(take("inert"))



  action combine = all {state' = advance(first,"endIdle"), firstActive' = true, event' = "combined"}
  action merged(e:str): bool = all {
    firstActive' = (firstActive and e != "settleFirst"),
    event' = e,
    state' = if (e == "trySibling") {
      if (firstActive) state else advance(state,"reserve")
    } else advance(state,e)
  }
  run combinedReplayTest = combine.then(merged("reserve")).then(merged("knownUnsent"))
    .then(merged("newAdmission")).then(merged("reserve")).then(merged("uncertain")).then(merged("reserve"))
    .then(merged("settleFirst")).then(merged("restart")).then(merged("trySibling"))
    .expect(state.phase == "spent" and state.b.used == 1).then(take("other")).expect(state.b.used == 2)
  run substitutionTest = combine.then(merged("settleFirst")).then(merged("trySibling"))
    .expect(state.phase == "held" and state.b.used == 1)
}
