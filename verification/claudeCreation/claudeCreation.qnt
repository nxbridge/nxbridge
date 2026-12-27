module claudeCreation {






  type Snapshot = { attempt: int, phase: str, handle: str, possible: int, authority: bool, retained: bool, scan: bool, late: bool, worker: bool, inbox: bool, unknown: bool }
  pure val initial = { attempt: 1, phase: "prepared", handle: "", possible: 0, authority: true, retained: true, scan: false, late: false, worker: true, inbox: false, unknown: false }
  pure val stale = Set("oldSubmit","oldReceipt","oldFailure","oldScan")
  pure val uncertain = Set("launcherExit","nonzero","timeout","emptyList","ambiguousReceipt","nameOnly")
  pure val lost = Set("takeover","detach","replaced")
  pure val receipts = Set("receipt","timeoutReceipt","otherReceipt")
  pure val events = Set("submit","noInbox","neverSpawned","preflightError","retry","restart","deadline","scan","confirm","changed","bind","unknownDelivery")
    .union(stale).union(uncertain).union(lost).union(receipts)
  pure def before(s: Snapshot): bool = Set("prepared","absent").contains(s.phase)
  pure def hold(s: Snapshot): str =
    if (s.phase == "submitted" and s.late) "unknown"
    else if (before(s) and s.attempt == 2 and not(s.worker)) "exhausted"
    else ""
  pure def callback(s: Snapshot, e: str, launch: int): Snapshot = {
    if (not(s.retained) or launch != s.attempt) s
    else if (lost.contains(e)) { ...s, authority: false, retained: e == "detach", scan: false, worker: false }
    else if (s.phase == "submitted" and receipts.contains(e))
      { ...s, phase: "receipt", handle: if (e == "otherReceipt") "B" else "A", scan: false, worker: false }
    else if (not(s.authority)) s
    else if (e == "unknownDelivery") { ...s, unknown: true }
    else if (e == "restart") { ...s, scan: false, worker: false }

    else if (e == "retry" and before(s) and not(s.worker) and s.attempt < 2) { ...initial, attempt: s.attempt + 1, possible: s.possible, unknown: s.unknown }
    else if (e == "preflightError" and s.phase == "prepared" and s.worker) { ...s, phase: "absent", worker: false }
    else if (Set("submit","noInbox").contains(e) and s.phase == "prepared" and s.worker)
      { ...s, phase: "submitted", possible: s.possible + 1, inbox: e == "submit" }
    else if (e == "bind" and s.phase == "receipt") { ...s, phase: "bound" }
    else if (s.phase != "submitted") s

    else if (e == "neverSpawned" and s.worker) { ...s, phase: "absent", possible: s.possible - 1, worker: false, inbox: false }
    else if (uncertain.contains(e) or e == "changed") { ...s, scan: false, worker: false }
    else if (e == "deadline") { ...s, late: true, worker: false }


    else if (e == "scan" and s.inbox) { ...s, scan: true, worker: false }
    else if (e == "confirm" and s.scan) { ...s, phase: "bound", handle: "A", scan: false }
    else s
  }
  pure def advance(s: Snapshot, e: str): Snapshot = {
    val event = if (e == "oldSubmit") "submit" else if (e == "oldReceipt") "receipt"
      else if (e == "oldFailure") "neverSpawned" else if (e == "oldScan") "confirm" else e
    callback(s,event,if (stale.contains(e)) s.attempt - 1 else s.attempt)
  }
  pure def legal(s: Snapshot, e: str): bool = {
    val t = advance(s,e)
    and {
      t.possible >= 0 and t.possible <= 1,
      (t.possible == 0) == before(t),
      t.attempt >= s.attempt and t.attempt <= 2,
      (t.attempt != s.attempt) implies (e == "retry" and s.possible == 0 and s.authority and not(s.worker) and t.phase == "prepared"),
      (s.possible == 1 and (e != "neverSpawned" or not(s.worker))) implies (s.attempt == t.attempt and t.possible == 1),
      (t.possible > s.possible) implies (s.authority and s.phase == "prepared" and s.worker and Set("submit","noInbox").contains(e)),
      s.unknown implies t.unknown,
      t.scan implies t.inbox,
      (s.authority and e == "unknownDelivery") implies (t.unknown and t.phase == s.phase and t.possible == s.possible),
      (not(s.retained) or stale.contains(e)) implies t == s,
      t.authority implies t.retained,
      not(s.authority) implies (not(t.authority) and t.attempt == s.attempt and t.possible == s.possible and
        (t.phase == s.phase or (s.retained and s.phase == "submitted" and receipts.contains(e) and t.phase == "receipt"))),
      uncertain.contains(e) implies (t.handle == s.handle and t.phase == s.phase and not(t.scan)),
      (hold(s) == "exhausted") implies (hold(t) == "exhausted" and t.possible == 0),
      (hold(s) == "unknown" and t.handle == "") implies hold(t) == "unknown",
      lost.contains(e) implies (not(t.authority) and not(t.scan)),
      (s.handle != "") implies (t.handle == s.handle and Set("receipt","bound").contains(t.phase)),
      (s.handle == "" and t.handle != "") implies (s.retained and s.phase == "submitted" and
        (receipts.contains(e) or (s.authority and s.scan and e == "confirm"))),
      (s.phase != "bound" and t.phase == "bound") implies (s.authority and
        ((e == "bind" and s.handle != "") or (e == "confirm" and s.scan))),
      Set("changed","restart").contains(e) implies not(t.scan),
      (e == "deadline" and s.phase == "submitted" and s.authority) implies (t.late and t.phase == s.phase),
      (e == "restart") implies (t.late == s.late and t.attempt == s.attempt and t.phase == s.phase),
    }
  }
  pure def recovery(s: Snapshot): bool = {
    val late = advance(advance(s,"restart"),"deadline")
    val exact = advance(advance(late,"timeoutReceipt"),"bind")
    val corroborated = advance(advance(late,"scan"),"confirm")
    and {
      (s.authority and s.phase == "submitted") implies (late.late and exact.phase == "bound" and
        exact.handle == "A" and (if (s.inbox) corroborated.phase == "bound" and corroborated.handle == "A" else corroborated == late)),
      (s.authority and before(s) and s.attempt == 1) implies
        (advance(advance(advance(advance(advance(s,"restart"),"retry"),"submit"),"receipt"),"bind").phase == "bound"),
      (s.authority and s.phase == "receipt") implies advance(advance(s,"restart"),"bind").phase == "bound",
      (s.retained and not(s.authority) and s.phase == "submitted") implies
        (exact.phase == "receipt" and exact.handle == "A" and corroborated == s),
      (s.authority and s.phase == "submitted") implies
        (hold(late) == "unknown" and hold(exact) == "" and hold(corroborated) == (if (s.inbox) "" else "unknown")),
    }
  }
  pure def extend(xs: Set[Snapshot]): Set[Snapshot] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(10).fold(Set(initial),(xs,_) => extend(xs))
  var state: Snapshot
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => recovery(s) and events.forall(e => legal(s,e))))
  run beforeSpawnReplayTest = init.then(take("retry")).then(take("restart")).then(take("retry")).then(take("oldSubmit"))
    .then(take("oldReceipt")).then(take("oldFailure")).then(take("submit")).then(take("oldScan")).then(take("receipt"))
  run exhaustedReplayTest = init.then(take("preflightError")).then(take("retry")).then(take("submit"))
    .then(take("neverSpawned")).then(take("restart")).then(take("retry")).then(take("submit"))
  run unknownReplayTest = init.then(take("submit")).then(take("nonzero")).then(take("launcherExit")).then(take("timeout"))
    .then(take("emptyList")).then(take("deadline")).then(take("restart")).then(take("retry")).then(take("unknownDelivery"))
    .then(take("ambiguousReceipt")).then(take("nameOnly")).then(take("neverSpawned")).then(take("submit"))
  run noInboxReplayTest = init.then(take("unknownDelivery")).then(take("preflightError")).then(take("retry"))
    .then(take("noInbox")).then(take("timeout")).then(take("scan")).then(take("confirm")).then(take("deadline"))
    .then(take("restart")).then(take("retry")).then(take("receipt")).then(take("bind"))
  run lateReplayTest = init.then(take("submit")).then(take("deadline")).then(take("restart"))
    .then(take("timeoutReceipt")).then(take("otherReceipt")).then(take("nonzero")).then(take("restart")).then(take("bind"))
    .then(take("otherReceipt")).then(take("neverSpawned"))
  run scanReplayTest = init.then(take("submit")).then(take("scan")).then(take("changed")).then(take("confirm"))
    .then(take("scan")).then(take("emptyList")).then(take("confirm")).then(take("scan")).then(take("nameOnly")).then(take("confirm"))
    .then(take("scan")).then(take("restart")).then(take("confirm")).then(take("deadline")).then(take("scan"))
    .then(take("confirm")).then(take("otherReceipt")).then(take("retry"))
  run takeoverReplayTest = init.then(take("submit")).then(take("scan")).then(take("takeover")).then(take("confirm"))
    .then(take("receipt")).then(take("retry"))
  run detachReplayTest = init.then(take("submit")).then(take("scan")).then(take("detach")).then(take("confirm"))
    .then(take("timeoutReceipt")).then(take("bind"))
  run replacedReplayTest = init.then(take("submit")).then(take("scan")).then(take("replaced")).then(take("confirm"))
    .then(take("receipt")).then(take("retry"))
}
