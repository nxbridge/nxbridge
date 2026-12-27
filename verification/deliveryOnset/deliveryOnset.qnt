module deliveryOnset {



  type Mark = { scope: int, cause: str, at: int }
  pure val empty = { scope: 0, cause: "", at: -1 }
  pure val limit = 300000
  pure val start = 420000000
  pure val timed = Set("a","b")
  pure def matches(m: Mark, scope: int, cause: str): bool =
    timed.contains(cause) and m.scope == scope and m.cause == cause and m.at >= 0
  pure def observe(m: Mark, scope: int, cause: str, now: int): Mark =
    if (not(timed.contains(cause))) empty
    else if (matches(m,scope,cause)) m
    else { scope: scope, cause: cause, at: now }
  pure def visible(m: Mark, scope: int, cause: str, now: int): bool =
    cause == "user" or (matches(m,scope,cause) and now - m.at >= limit)



  pure val scopes = Set(1,2)
  pure val causes = timed.union(Set("","user"))
  pure val ages = Set(0,limit-1,limit,limit+1,start)
  pure val records = scopes.map(i => timed.map(c => ages.map(a =>
    { scope: i, cause: c, at: start-a })).flatten()).flatten().union(Set(empty))
  pure def legal(m: Mark, i: int, c: str): bool = {
    val t = observe(m,i,c,start)
    val same = m.scope == i and m.cause == c and m != empty
    val automatic = c == "a" or c == "b"
    and {
      records.contains(t),
      visible(m,i,c,start) == (c == "user" or (same and start-m.at >= 300000)),
      not(automatic) implies t == empty,
      automatic implies (t.scope == i and t.cause == c and t.at == (if (same) m.at else start)),
      observe(t,i,c,start+limit-1) == t,
      observe(t,i,c,start+limit+1) == t,
      (automatic and not(same)) implies not(visible(t,i,c,start+299999)),
      automatic implies visible(t,i,c,start+300000),
      automatic implies observe(observe(t,i,"",start),i,c,start+1).at == start+1,
    }
  }

  type State = { now: int, scope: int, wait: str, hold: str, w: Mark, h: Mark, row: str, startup: bool }
  pure val initial = { now: start, scope: 1, wait: "", hold: "", w: empty, h: empty, row: "", startup: false }
  pure val reads = Set("status","restart","handoff","lateCallback")
  pure val elapsed = Set("before","millisecond","fiveMinutes")
  pure val events = reads.union(elapsed).union(Set("legacy","newScope","peekCause","patrol","more","both","busy",
    "switch","input","approval","waitDone","hold","holdChange","holdDone","drain","leave","disable","startupGate","caughtUp"))
  pure def facts(s: State, e: str): State =
    if (e == "before") { ...s, now: s.now+299999 }
    else if (e == "millisecond") { ...s, now: s.now+1 }
    else if (e == "fiveMinutes") { ...s, now: s.now+300000 }

    else if (e == "legacy") { ...s, wait: "a", hold: "a", w: empty, h: empty }
    else if (e == "newScope") { ...s, scope: s.scope+1 }

    else if (e == "peekCause") { ...s, wait: "b" }
    else if (e == "startupGate") { ...s, startup: true }
    else if (e == "caughtUp") { ...s, startup: false }
    else if (e == "both") { ...s, wait: "a", hold: "a" }
    else if (e == "busy") { ...s, wait: "a" }
    else if (e == "switch") { ...s, wait: "b" }
    else if (e == "input" or e == "approval") { ...s, wait: "user" }
    else if (e == "waitDone") { ...s, wait: "" }
    else if (e == "hold") { ...s, hold: "a" }
    else if (e == "holdChange") { ...s, hold: "b" }
    else if (e == "holdDone") { ...s, hold: "" }
    else if (Set("drain","leave","disable").contains(e)) { ...s, wait: "", hold: "" }
    else s

  pure def project(s: State): State = {
    val row = if (s.wait != "")
      (if (visible(s.w,s.scope,s.wait,s.now)) (if (s.wait == "user") "user" else "wait") else "")
      else if (not(s.startup) and visible(s.h,s.scope,s.hold,s.now)) "hold" else ""
    { ...s, row: row }
  }
  pure def advance(s: State, e: str): State = {
    val f = facts(s,e)

    val provisional = f.startup and Set("startupGate","patrol","more").contains(e)
    if (reads.contains(e) or elapsed.contains(e) or Set("legacy","newScope","peekCause").contains(e) or provisional) project(f)
    else project({ ...f, w: observe(f.w,f.scope,f.wait,f.now), h: observe(f.h,f.scope,f.hold,f.now) })
  }
  pure def law(s: State, e: str): bool = {
    val t = advance(s,e)
    and {
      reads.contains(e) implies t == s,
      elapsed.contains(e) implies (t.w == s.w and t.h == s.h),
      Set("drain","leave","disable").contains(e) implies (t.w == empty and t.h == empty and t.row == ""),
      Set("newScope","legacy").contains(e) implies (t.wait == "user" or t.row == ""),
      (e == "peekCause" and s.w.cause != "b") implies (t.w == s.w and t.h == s.h and t.row == ""),
      (t.startup and Set("startupGate","patrol","more").contains(e)) implies (t.w == s.w and t.h == s.h and t.row != "hold"),
      (e == "caughtUp" and matches(s.h,s.scope,s.hold)) implies t.h == s.h,
      (t.row == "hold") implies (t.wait == "" and t.h.scope == t.scope and t.h.cause == t.hold and t.now-t.h.at >= limit),
      (t.row == "wait") implies (t.w.scope == t.scope and t.w.cause == t.wait and t.now-t.w.at >= limit),
      (t.wait == "user") == (t.row == "user"),
      (e == "patrol" or e == "more") implies advance(t,e) == t,
      (e == "holdChange" and matches(s.w,s.scope,s.wait)) implies (t.w == s.w and t.row == s.row),
      (e == "switch" and matches(s.h,s.scope,s.hold)) implies t.h == s.h,
      (s.wait == "a" and matches(s.w,s.scope,s.wait) and e == "switch") implies
        (t.w.at == s.now and advance(t,"busy").w.at == s.now and advance(t,"busy").row == ""),
    }
  }

  pure val samples = causes.map(w => timed.union(Set("")).map(h => {
    val s = advance({ ...initial, wait: w, hold: h },"patrol")
    val due = advance(s,"fiveMinutes")
    Set(s,advance(s,"before"),due,advance(s,"legacy"),advance(s,"newScope"),advance(due,"startupGate"))
  }).flatten()).flatten()
  var state: State
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(
    records.forall(m => scopes.forall(i => causes.forall(c => legal(m,i,c)))) and
    samples.forall(s => events.forall(e => law(s,e))) and
    events.exclude(reads).forall(e => samples.exists(s => advance(s,e) != s)) and
    Set("wait","hold","user","").forall(r => samples.exists(s => s.row == r)))
  run upgradeReplayTest = init.then(take("legacy")).then(take("status")).then(take("patrol")).then(take("more"))
    .then(take("before")).then(take("restart")).then(take("patrol")).then(take("millisecond")).then(take("handoff"))
    .then(take("switch")).then(take("status")).then(take("fiveMinutes")).then(take("waitDone"))
  run staggeredReplayTest = init.then(take("both")).then(take("before")).then(take("holdChange"))
    .then(take("millisecond")).then(take("waitDone")).then(take("patrol")).then(take("before")).then(take("holdDone"))
  run membershipReplayTest = init.then(take("busy")).then(take("fiveMinutes")).then(take("newScope"))
    .then(take("status")).then(take("patrol")).then(take("lateCallback")).then(take("fiveMinutes")).then(take("leave"))
  run handoffReplayTest = init.then(take("both")).then(take("fiveMinutes")).then(take("handoff"))
    .then(take("status")).then(take("patrol")).then(take("peekCause")).then(take("status"))
    .then(take("patrol")).then(take("restart")).then(take("fiveMinutes")).then(take("waitDone"))
  run temporaryGateReplayTest = init.then(take("hold")).then(take("before")).then(take("handoff"))
    .then(take("startupGate")).then(take("patrol")).then(take("millisecond")).then(take("patrol")).then(take("caughtUp"))
    .then(take("startupGate")).then(take("drain")).then(take("caughtUp")).then(take("hold"))
  run recurrenceReplayTest = init.then(take("busy")).then(take("fiveMinutes")).then(take("switch"))
    .then(take("busy")).then(take("patrol")).then(take("fiveMinutes")).then(take("leave")).then(take("busy"))
  run queueReplayTest = init.then(take("hold")).then(take("fiveMinutes")).then(take("drain"))
    .then(take("hold")).then(take("status")).then(take("before")).then(take("more")).then(take("millisecond"))
    .then(take("disable")).then(take("hold"))
  run humanReplayTest = init.then(take("both")).then(take("fiveMinutes")).then(take("input")).then(take("status"))
    .then(take("busy")).then(take("approval")).then(take("waitDone")).then(take("holdDone"))
}
