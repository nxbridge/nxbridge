

module codexTurnRecovery {
  type Book = {
    phase: str, valid: bool, blocked: bool, tool: bool, retry: bool, repeated: bool,
    quiet: int, stops: int, starts: int, manual: bool
  }
  pure val initial: Book = {
    phase: "busy", valid: true, blocked: false, tool: false, retry: false, repeated: false,
    quiet: 0, stops: 0, starts: 0, manual: false
  }
  pure val lost = Set("newTurn","newSession","newOwner","newParent","newRuntime","takeover","off","leave","done")
  pure val waits = Set("approval","userInput","pause","unverified","auth","quota")

  pure val events = lost.union(waits).union(Set("tool","staleAck","staleFailure","progress","retry","read","early","minute","auto","explicit",
    "ack","idleInterrupted","start","accepted","notSent","uncertain","restart","failed503","cooldown","release"))
  pure def eligible(s: Book): bool = s.valid and not(s.blocked)
  pure def stalled(s: Book): bool =
    not(s.tool) and s.retry and s.repeated and s.quiet >= 300 and s.stops == 0
  pure def advance(s: Book, e: str): Book =
    if (lost.contains(e)) { ...s, valid: false, phase: "stopped" }
    else if (not(s.valid)) s
    else if (waits.contains(e)) { ...s, blocked: true, retry: false, repeated: false, quiet: 0 }
    else if (e == "tool") { ...s, tool: true, retry: false, repeated: false, quiet: 0 }
    else if (e == "release") { ...s, blocked: false, tool: false }
    else if (e == "restart" or e == "uncertain")
      if (Set("interrupting","starting").contains(s.phase)) { ...s, phase: "uncertain" }
      else if (s.phase == "busy") { ...s, retry: false, repeated: false, quiet: 0 }
      else s
    else if (e == "ack" and s.phase == "interrupting") { ...s, phase: "confirming" }
    else if (e == "accepted" and s.phase == "starting")
      { ...s, phase: "busy", quiet: 0, retry: false, repeated: false }

    else if (e == "idleInterrupted" and s.phase == "confirming") { ...s, phase: "pending" }
    else if (e == "notSent" and s.phase == "starting") { ...s, phase: "backoff" }
    else if (e == "failed503" and s.phase == "busy")
      { ...s, phase: if (s.starts > 0) "backoff" else "stopped", retry: false, repeated: false }

    else if (not(eligible(s)) or s.tool and e != "explicit") s
    else if (e == "progress" and s.phase == "busy") { ...s, quiet: 0, retry: false, repeated: false }
    else if (e == "retry" and s.phase == "busy") { ...s, retry: true, repeated: s.retry and s.quiet >= 300 }
    else if ((e == "minute" or e == "early") and s.phase == "busy" and s.retry)
      { ...s, quiet: s.quiet + (if (e == "early") 299 else 60), repeated: false }
    else if (s.phase == "busy" and (e == "explicit" or e == "auto" and stalled(s)))
      { ...s, phase: "interrupting", stops: s.stops+1, manual: e == "explicit" }
    else if (e == "start" and s.phase == "pending") { ...s, phase: "starting", starts: s.starts+1 }
    else if (e == "cooldown" and s.phase == "backoff") { ...s, phase: "pending" }
    else s
  pure def path(s: Book, es: List[str]): Book = es.foldl(s, (a,e) => advance(a,e))
  pure val active = path(initial,["retry","early","minute","retry"])
  pure val sent = advance(active,"auto")
  pure val pending = path(sent,["ack","idleInterrupted"])
  pure val continued = path(pending,["start","accepted"])
  pure val samples = Set(initial,active,sent,advance(sent,"ack"),pending,advance(pending,"start"),
    continued,advance(continued,"failed503"),advance(sent,"restart"),advance(active,"tool"))
  pure def safe(s: Book, e: str): bool = {
    val t = advance(s,e)
    and {
      (t.stops > s.stops) implies (eligible(s) and s.phase == "busy" and
        (e == "explicit" or (e == "auto" and stalled(s)))),
      (t.starts > s.starts) implies (eligible(s) and not(s.tool) and s.phase == "pending" and s.stops > 0 and e == "start"),
      (s.phase == "uncertain" or not(s.valid)) implies (t.stops == s.stops and t.starts == s.starts),
      Set("staleAck","staleFailure","read").contains(e) implies t == s,
    }
  }
  type View = {phase: str, stops: int, starts: int}
  pure def view(s: Book): View = {phase: s.phase, stops: s.stops, starts: s.starts}
  var book: Book
  var event: str
  var state: View
  action init = all { book' = initial, event' = "begin", state' = view(initial) }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, event' = e, state' = view(t) }
  }
  action step = { nondet e = events.oneOf() take(e) }
  run safetyTest = init.expect(samples.forall(s => events.forall(e => safe(s,e))))
  run toolTest = init.expect(
    path(active,["tool","auto"]).stops == 0 and
    path(active,["approval","tool","explicit"]).stops == 0 and
    path(active,["tool","explicit","ack","idleInterrupted","start"]).starts == 0 and
    path(active,["tool","explicit","ack","idleInterrupted","release","start"]).starts == 1)
  run freshTest = init.expect(
    path(initial,["retry","retry","early","minute","auto"]).stops == 0 and
    path(active,["minute","auto"]).stops == 0 and
    path(initial,["retry","failed503","explicit"]).stops == 0)
  run settleTest = init.expect(Set("pause","unverified","tool").forall(e =>
    path(continued,[e,"failed503","release","cooldown","start"]).starts == 2 and
    path(sent,["ack",e,"idleInterrupted","release","start","notSent","cooldown","start"]).starts == 2))
  run lostTest = init.expect(samples.forall(s => lost.union(waits).forall(e => {
    val t = path(s,[e,"ack","idleInterrupted","auto","explicit","start","restart","start"])
    t.starts == s.starts and t.stops == s.stops
  })))
  run automaticReplayTest = init.then(take("retry")).then(take("early")).then(take("auto"))
    .then(take("minute")).then(take("read")).then(take("auto")).then(take("retry")).then(take("auto"))
    .then(take("ack")).then(take("restart")).then(take("idleInterrupted")).then(take("start"))
    .then(take("accepted")).then(take("retry")).then(take("early")).then(take("minute"))
    .then(take("retry")).then(take("auto")).expect(state.stops == 1 and state.starts == 1)
  run explicitReplayTest = init.then(take("explicit")).then(take("ack")).then(take("idleInterrupted"))
    .then(take("start")).then(take("accepted")).then(take("failed503")).then(take("restart"))
    .then(take("start")).then(take("cooldown")).then(take("start")).then(take("accepted"))
    .then(take("done")).expect(state.stops == 1 and state.starts == 2)
  run changedReplayTest = init.then(take("retry")).then(take("early")).then(take("minute"))
    .then(take("retry")).then(take("progress")).then(take("auto")).then(take("approval")).then(take("explicit"))
    .then(take("release")).then(take("tool")).then(take("explicit")).then(take("ack")).then(take("newParent"))
    .then(take("idleInterrupted")).then(take("start")).expect(state.stops == 1 and state.starts == 0)
  run uncertainReplayTest = init.then(take("explicit")).then(take("uncertain")).then(take("restart"))
    .then(take("explicit")).then(take("idleInterrupted")).then(take("start")).expect(state.phase == "uncertain")
  run noReplayTest = init.then(take("explicit")).then(take("ack")).then(take("idleInterrupted"))
    .then(take("start")).then(take("restart")).then(take("start")).then(take("explicit"))
    .expect(state.phase == "uncertain" and state.starts == 1)
  run rejectedReplayTest = init.then(take("explicit")).then(take("ack")).then(take("idleInterrupted"))
    .then(take("start")).then(take("notSent")).then(take("start")).then(take("cooldown"))
    .then(take("start")).then(take("accepted")).then(take("done"))
    .expect(state.phase == "stopped" and state.stops == 1 and state.starts == 2)
}
