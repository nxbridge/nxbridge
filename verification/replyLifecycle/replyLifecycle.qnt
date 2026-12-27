module replyLifecycle {



  type Slot = { policy: str, topic: str, a: str, b: str, held: bool, aLeft:bool }
  pure val initial = {policy:"empty",topic:"active",a:"none",b:"none",held:false,aLeft:false}
  pure val collected = {policy:"gc",topic:"gone",a:"none",b:"none",held:false,aLeft:false}

  pure val policies = Set("any","named","namedA","legacy","legacyTopic")
  pure val legacy = Set("legacy","legacyTopic")

  pure val reject = Set("watch","automatic","wrongTarget","invalidBatch","stale","retry")
  pure val events = policies.union(reject).union(Set("linkA","resolveB","bookA","withdraw",
    "leaveA","refuseB","authorLeft","archive","close","reopen","misdirect","transportDone","trim","age"))

  pure def active(s: Slot): bool = policies.contains(s.policy) and s.topic == "active"
  pure def due(s: Slot): bool = active(s) and (s.a == "open" or s.b == "open")
  pure def answered(s: Slot, first: bool, status: str): Slot = {
    val peer = if (first) s.b else s.a
    val other = if (s.policy == "any" and peer == "open") "peer" else peer
    if (first) { ...s, a:status, b:other } else { ...s, b:status, a:other }
  }
  pure def settle(v: str, result: str): str = if (v == "open") result else v
  pure def advance(s: Slot, e: str): Slot = {
    if (s.policy == "empty" and policies.contains(e))
      {policy:e,topic:"active",a:"open",b:if (legacy.contains(e) or e == "namedA") "none" else "open",held:true,aLeft:false}
    else if (not(policies.contains(s.policy))) s
    else if (e == "transportDone") { ...s, held:false }

    else if (not(s.held) and (e == "age" or (e == "trim" and not(due(s))))) collected
    else if (s.topic == "gone") s
    else if (e == "authorLeft" or e == "archive") { ...s, topic:"gone" }
    else if (e == "leaveA") { ...s, a:settle(s.a,"left"), aLeft:true }
    else if (e == "refuseB") { ...s, b:settle(s.b,"refused") }
    else if (e == "close" and s.policy != "legacy") { ...s, topic:"closed" }
    else if (e == "reopen" or (e == "misdirect" and not(s.aLeft))) { ...s, topic:"active" }

    else if (e == "linkA" and not(s.aLeft))
      (if (s.a == "open") answered({ ...s, topic:"active" },true,"answered") else { ...s, topic:"active" })

    else if (e == "withdraw") { ...s, a:settle(s.a,"withdrawn"), b:settle(s.b,"withdrawn") }
    else if (not(active(s))) s
    else if (e == "resolveB" and s.b == "open") answered(s,false,"answered")
    else if (e == "bookA" and legacy.contains(s.policy) and s.a == "open") answered(s,true,"booked")
    else s
  }

  pure def legal(s: Slot, e: str): bool = {
    val t = advance(s,e)
    and {
      reject.contains(e) implies t == s,
      s.policy == "gc" implies t == s,
      (not(policies.contains(s.policy)) or t == collected) or and {
        t.policy == s.policy,
        (e != "transportDone") implies t.held == s.held,
        s.a != "open" implies t.a == s.a,
        s.b != "open" implies t.b == s.b,
        s.aLeft implies (t.aLeft and t.a != "open"),
        (s.aLeft and Set("bookA","linkA","misdirect").contains(e)) implies t == s,
        s.topic == "gone" implies not(due(t)),
        (e == "close" and s.policy != "legacy") implies not(due(t)),
        (e == "withdraw" and s.topic != "gone") implies (t.a != "open" and t.b != "open"),
        (s.a != "answered" and t.a == "answered") implies
          (e == "linkA" and s.topic != "gone" and s.a == "open"),
        (s.b != "answered" and t.b == "answered") implies
          (e == "resolveB" and active(s) and s.b == "open"),
        (s.a != "booked" and t.a == "booked") implies (legacy.contains(s.policy) and e == "bookA"),
        (legacy.contains(s.policy) or s.policy == "namedA") implies t.b == "none",
        (s.policy == "namedA" and e == "bookA") implies t == s,
        (s.policy == "named" and e == "linkA") implies t.b == s.b,
        (s.policy == "named" and e == "resolveB") implies t.a == s.a,
        s.policy == "any" implies
          (not(t.a == "answered" and t.b == "answered") and
           ((t.a == "answered" or t.b == "answered") implies not(due(t)))),
      },
      (s.held or (e == "trim" and due(s))) implies t != collected,
      (t == collected and s != collected) implies (e == "age" or e == "trim"),
    }
  }

  pure def progress(s: Slot): bool =
    (s == initial or advance(advance(s,"transportDone"),"age") == collected) and
    (due(s) implies (not(due(advance(advance(s,"linkA"),"resolveB"))) and
      not(due(advance(s,"withdraw"))) and
      (legacy.contains(s.policy) implies not(due(advance(s,"bookA"))))))
  pure def extend(xs: Set[Slot]): Set[Slot] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(8).fold(Set(initial),(xs,_) => extend(xs))
  var state: Slot
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => progress(s) and events.forall(e => legal(s,e))) and
    events.exclude(reject).forall(e => reachable.exists(s => advance(s,e) != s)))
  run anyReplayTest = init.then(take("any")).then(take("wrongTarget")).then(take("misdirect")).then(take("watch"))
    .then(take("invalidBatch")).then(take("resolveB")).then(take("linkA")).then(take("retry"))
    .then(take("age")).then(take("transportDone")).then(take("age"))
  run namedReplayTest = init.then(take("named")).then(take("transportDone")).then(take("trim"))
    .then(take("bookA")).then(take("automatic")).then(take("close")).then(take("linkA"))
    .then(take("withdraw")).then(take("reopen")).then(take("resolveB")).then(take("age"))
  run retiredReplayTest = init.then(take("named")).then(take("leaveA")).then(take("stale"))
    .then(take("resolveB")).then(take("authorLeft")).then(take("transportDone")).then(take("age"))
  run legacyReplayTest = init.then(take("legacy")).then(take("watch")).then(take("transportDone"))
    .then(take("trim")).then(take("bookA")).then(take("archive")).then(take("age"))
  run singleReplayTest = init.then(take("namedA")).then(take("bookA")).then(take("resolveB"))
    .then(take("linkA")).then(take("transportDone")).then(take("age"))
  run continuedReplayTest = init.then(take("legacyTopic")).then(take("close")).then(take("watch"))
    .then(take("reopen")).then(take("bookA")).then(take("transportDone")).then(take("age"))
  run closedWithdrawalReplayTest = init.then(take("named")).then(take("close")).then(take("withdraw"))
    .then(take("reopen")).then(take("linkA")).then(take("transportDone")).then(take("age"))
  run followupReplayTest = init.then(take("named")).then(take("linkA")).then(take("close")).then(take("linkA"))
    .then(take("resolveB")).then(take("transportDone")).then(take("age"))
  run lateMemberReplayTest = init.then(take("named")).then(take("linkA")).then(take("leaveA")).then(take("close"))
    .then(take("linkA")).then(take("misdirect")).then(take("transportDone")).then(take("age"))
}
