module claudeModStart {


  type Registration = { gen: int, lease: int, life: str, started: bool, published: bool, facts: str,
                        task: str, fromGen: int, fromLease: int }
  pure val initial = { gen: 1, lease: 0, life: "open", started: false, published: false, facts: "full",
                       task: "", fromGen: 0, fromLease: 0 }
  pure val events = Set("tick","status","foreign","readOnly","read","partial","ack","loss","switch",
                        "rebind","end","off","on","start","monitor")
  pure def idle(s: Registration): Registration = { ...s, task: "", fromGen: 0, fromLease: 0 }
  pure def waitFor(s: Registration, task: str): Registration =
    { ...s, task: task, fromGen: s.gen, fromLease: s.lease }
  pure def current(s: Registration): bool =
    s.life == "open" and s.gen == s.fromGen and s.lease == s.fromLease
  pure def advance(s: Registration, e: str): Registration = {
    if (e == "switch" and s.gen == 1)
      { ...s, gen: 2, lease: 0, life: if (s.life == "off") "off" else "open", started: false, published: false, facts: "none" }
    else if (e == "end") idle({ ...s, life: "ended" })
    else if (s.life == "ended") s
    else if (e == "off") idle({ ...s, life: "off" })
    else if (e == "on") { ...s, life: "open" }
    else if (s.life == "off") s
    else if (e == "rebind" and s.lease == 1)
      { ...s, lease: 2, started: false, published: false, facts: "none" }
    else if (e == "loss") idle(s)
    else if (e == "tick" and s.task == "") waitFor(s,"status")

    else if (e == "start" and s.task == "" and s.lease == 0)
      waitFor({ ...s, lease: 1, started: true, facts: "none" },"read")
    else if (s.task == "status" and Set("status","foreign","readOnly").contains(e)) {
      val lease = if (e == "foreign") 3 - s.fromLease else if (e == "readOnly") s.lease
        else if (s.fromLease == 0) 1 else s.fromLease
      if (not(current(s)) or lease == 0 or lease > 2 or (s.lease != 0 and lease != s.lease) or s.published) idle(s)
      else waitFor({ ...s, lease: lease },"read")
    }
    else if (s.task == "read" and Set("read","partial").contains(e)) {
      val observed = { ...s, facts: if (e == "partial") "partial" else "full" }
      if (not(current(s))) idle(s)
      else if (s.started and e == "partial") idle(observed)
      else waitFor(observed,"write")
    }
    else if (s.task == "write" and Set("ack","foreign").contains(e)) {
      val lease = if (e == "ack") s.fromLease else 3 - s.fromLease
      if (current(s) and lease == s.lease)
        idle({ ...s, started: true, published: s.facts == "full" })
      else idle(s)
    }
    else s
  }
  pure def legal(s: Registration, e: str): bool = {
    val t = advance(s,e)
    val write = s.task != "write" and t.task == "write"
    and {
      s.started implies s.lease != 0,
      s.published implies (s.started and s.facts == "full"),
      (s.task != "" and not(current(s)) and Set("status","readOnly","read","partial","ack","foreign").contains(e))
        implies (idle(s) == idle(t)),
      (e == "foreign" or e == "loss" or e == "monitor") implies idle(s) == idle(t),
      (e == "end" or (e == "off" and s.life != "ended")) implies t.task == "",
      (s.life == "off" and e == "switch") implies t.life == "off",
      (s.life != "open" and not(Set("switch","on","end").contains(e))) implies t == s,
      (s.gen != t.gen or (s.lease != 0 and t.lease != s.lease)) implies (not(t.started) and not(t.published)),
      write implies (s.task == "read" and current(s) and s.lease != 0 and not(s.published)),
      (not(s.published) and t.published) implies (e == "ack" and current(s) and s.task == "write"),
      (not(s.started) and t.started) implies (e == "start" or (e == "ack" and current(s))),
      (s.published and s.task == "status") implies t.task != "write",
    }
  }

  pure def converges(s: Registration): bool = {
    val read = advance(advance(s,"tick"),"status")
    val sent = advance(read,"read")
    val result = advance(sent,"ack")
    (s.life == "open" and s.task == "") implies
      (result.published and result.task == "" and (s.published implies read == s) and
       (not(s.published) implies sent.task == "write"))
  }
  pure def extend(xs: Set[Registration]): Set[Registration] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(16).fold(Set(initial),(xs,_) => extend(xs))
  var state: Registration
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => converges(s) and events.forall(e => legal(s,e))) and
    events.exclude(Set("monitor")).forall(e => reachable.exists(s => s != advance(s,e))) and
    reachable.exists(s => s.task == "write" and s.started) and
    reachable.exists(s => s.task == "write" and not(current(s))))
  run heartbeatReplayTest = init.then(take("monitor")).then(take("tick")).then(take("loss"))
    .then(take("tick")).then(take("readOnly")).then(take("tick")).then(take("status"))
    .then(take("read")).then(take("ack")).then(take("tick")).then(take("status"))
  run receiptReplayTest = init.then(take("tick")).then(take("status")).then(take("read")).then(take("loss"))
    .then(take("tick")).then(take("status")).then(take("partial")).then(take("ack"))
    .then(take("tick")).then(take("status")).then(take("read")).then(take("ack"))
  run leaseReplayTest = init.then(take("tick")).then(take("status")).then(take("rebind")).then(take("read"))
    .then(take("tick")).then(take("foreign")).then(take("tick")).then(take("status"))
    .then(take("read")).then(take("foreign")).then(take("tick")).then(take("status")).then(take("read")).then(take("ack"))
  run changeReplayTest = init.then(take("tick")).then(take("status")).then(take("switch"))
    .then(take("read")).then(take("tick")).then(take("status")).then(take("read")).then(take("ack"))
  run delayedReplayTest = init.then(take("tick")).then(take("status")).then(take("partial")).then(take("ack"))
    .then(take("tick")).then(take("status")).then(take("read")).then(take("switch")).then(take("ack"))
  run normalReplayTest = init.then(take("switch")).then(take("start")).then(take("read")).then(take("loss"))
    .then(take("tick")).then(take("status")).then(take("read")).then(take("ack"))
  run closingReplayTest = init.then(take("off")).then(take("tick")).then(take("on")).then(take("tick"))
    .then(take("status")).then(take("read")).then(take("ack")).then(take("end")).then(take("tick"))
}
