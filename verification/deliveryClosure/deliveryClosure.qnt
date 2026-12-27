

module deliveryClosure {
  type Route = { active: bool, file: str, successor: str, marked: bool, sending: bool, age: int }
  pure val initial = { active: true, file: "open", successor: "none", marked: false, sending: true, age: 0 }
  pure val events = Set("inactive","close","wrongProcess","wrongLease","fileClosed","recover","replace",
    "newRoute","laterProof","earlierProof","wrongMembership","unknown","restart","tick","patrol","status",
    "invalidate","pendingContext","rollback")
  pure def commit(s: Route): Route =
    s.with("active",false).with("marked",true)
  pure val replay = Set("recover","restart","patrol")
  pure def advance(s: Route, e: str): Route = {
    val base = if (e == "inactive") s.with("active",false)
      else if (e == "fileClosed" and s.file == "open") s.with("file","closed")
      else if (e == "close" or (replay.contains(e) and s.file == "closed")) commit(s)
      else if (e == "replace" and s.file == "closed") commit(s).with("file","replaced").with("successor","open")
      else if (e == "newRoute" and Set("none","invalid","changing").contains(s.successor)) s.with("successor","open")
      else if (e == "invalidate" and s.successor != "none") s.with("successor","invalid")
      else if (e == "pendingContext" and s.successor != "none") s.with("successor","changing")
      else if (e == "laterProof" and s.successor == "open") s.with("successor","proved")
      else if (e == "tick" and s.marked and s.sending and s.age < 2) s.with("age",s.age + 1)
      else s
    val checked = if (not(base.active) and base.successor == "proved" and
      (replay.contains(e) or e == "laterProof" or (e == "unknown" and s.sending))) base.with("marked",true) else base
    if (e == "unknown" or e == "restart" or (e == "patrol" and checked.age == 2)) checked.with("sending",false) else checked
  }
  pure def legal(s: Route, e: str): bool = {
    val t = advance(s,e)
    all {
      s.marked implies (not(s.active) and t.marked),
      (e == "close") implies (not(t.active) and t.marked),
      (s.active and t.marked) implies (e == "close" or (s.file == "closed" and (replay.contains(e) or e == "replace"))),
      (s.file == "closed" and (replay.contains(e) or e == "replace")) implies (t.marked and not(t.active)),
      (t.file == "replaced") implies t.marked,
      (e == "inactive") implies t.marked == s.marked,
      (Set("invalid","changing").contains(s.successor) and s.file != "closed" and e != "close") implies t.marked == s.marked,
      (not(s.active) and s.successor == "proved" and replay.contains(e)) implies t.marked,
      (not(s.active) and s.successor == "open" and e == "laterProof") implies t.marked,
      (not(s.sending) and e == "unknown") implies t == s,
      t.age == (if (e == "tick" and s.sending and s.marked and s.age < 2) s.age + 1 else s.age),
      (not(s.marked) and t.marked) implies (e == "close" or
        (s.file == "closed" and (replay.contains(e) or e == "replace")) or
        (not(s.active) and t.successor == "proved")),
      (not(s.sending)) implies not(t.sending),
      (s.sending and not(t.sending)) implies (e == "restart" or e == "unknown" or (e == "patrol" and s.age == 2 and s.marked)),
      (s.marked and s.sending) implies not(advance(advance(advance(s,"tick"),"tick"),"patrol").sending),
      (s.marked and e == "close") implies t == s,
      Set("status","wrongProcess","wrongLease","earlierProof","wrongMembership","rollback").contains(e) implies t == s,
    }
  }
  pure def extend(xs: Set[Route]): Set[Route] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(10).fold(Set(initial),(xs,_) => extend(xs))
  var state: Route
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and reachable.forall(s => events.forall(e => legal(s,e))) and
    reachable.exists(s => s.file == "replaced" and s.marked and s.sending) and
    reachable.exists(s => s.active and s.successor == "proved" and not(s.marked)))
  run stoppedReplayTest = init.then(take("wrongProcess")).then(take("wrongLease")).then(take("inactive"))
    .then(take("close")).then(take("tick")).then(take("close")).then(take("patrol")).then(take("tick")).then(take("patrol"))
  run interruptedReplayTest = init.then(take("fileClosed")).then(take("restart")).then(take("replace")).then(take("status"))
  run replacedReplayTest = init.then(take("fileClosed")).then(take("replace")).then(take("unknown")).then(take("recover"))
  run activeReplayTest = init.then(take("newRoute")).then(take("laterProof")).then(take("unknown")).then(take("inactive"))
    .then(take("recover")).then(take("restart"))
  run orderReplayTest = init.then(take("newRoute")).then(take("inactive")).then(take("earlierProof"))
    .then(take("wrongMembership")).then(take("laterProof")).then(take("unknown"))
  run unconfirmedReplayTest = init.then(take("inactive")).then(take("restart")).then(take("recover")).then(take("close"))
  run invalidatedReplayTest = init.then(take("newRoute")).then(take("laterProof")).then(take("invalidate"))
    .then(take("inactive")).then(take("recover")).then(take("restart")).then(take("status"))
  run changingReplayTest = init.then(take("newRoute")).then(take("laterProof")).then(take("pendingContext"))
    .then(take("inactive")).then(take("unknown")).then(take("restart"))
  run rollbackReplayTest = init.then(take("rollback")).then(take("close")).then(take("tick"))
    .then(take("status")).then(take("tick")).then(take("patrol")).then(take("restart"))
  run filePatrolReplayTest = init.then(take("fileClosed")).then(take("patrol")).then(take("tick"))
    .then(take("recover")).then(take("patrol")).then(take("tick")).then(take("patrol"))
  run successorPatrolReplayTest = init.then(take("newRoute")).then(take("laterProof")).then(take("inactive"))
    .then(take("patrol")).then(take("tick")).then(take("recover")).then(take("tick")).then(take("patrol"))
  run restoredReplayTest = init.then(take("unknown")).then(take("newRoute")).then(take("laterProof"))
    .then(take("invalidate")).then(take("inactive")).then(take("patrol")).then(take("newRoute")).then(take("laterProof"))
}
