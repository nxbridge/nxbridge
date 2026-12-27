module claudeLaunchPolicy {


  type Launch = { phase: str, proof: str, age: int, rearmed: bool, gate: str }
  pure val initial = { phase: "waiting", proof: "mod", age: 0, rearmed: false, gate: "open" }
  pure val missing = Set("mod","identity","permission","inbound")
  pure val denial = Set("denied","restricted")
  pure val facts = missing.union(denial).union(Set("grant"))
  pure val obsolete = Set("oldSession","oldLease","oldPid","oldReservation","oldGrant")
  pure val blocked = Set("paused","off","takeover","otherHold")
  pure val rotate = Set("newGeneration","newReservation")
  pure val probes = Set("safe","uncertain","busy","unknown")
  pure val events = obsolete.union(blocked).union(rotate).union(facts).union(probes)
    .union(Set("five","thirty","restart","poll","deadline","leave","resume","persistGrant","delayedFailure"))
  pure def pending(s: Launch): bool = Set("waiting","due").contains(s.phase)
  pure def authorized(s: Launch): bool = pending(s) and s.gate == "open"
  pure def canArm(s: Launch): bool = authorized(s) and s.phase == "waiting" and s.proof == "grant" and not(s.rearmed)
  pure def arm(s: Launch): Launch = if (canArm(s)) { ...s, phase: "due", rearmed: true } else s

  pure def advance(s: Launch, e: str): Launch = {
    if (s.phase == "gone") s
    else if (e == "leave") { ...s, phase: "gone" }
    else if (rotate.contains(e)) { ...initial, gate: s.gate }
    else if (blocked.contains(e)) { ...s, gate: e }
    else if (e == "resume") { ...s, gate: "open" }
    else if (s.phase == "ready") s
    else if (e == "five" and s.age == 0) { ...s, age: 5 }
    else if (e == "thirty") { ...s, age: 30 }
    else if (e == "persistGrant") { ...s, proof: "grant" }
    else if (facts.contains(e)) arm({ ...s, proof: e })
    else if (e == "deadline") { ...s, phase: "due" }
    else if (e == "poll" and authorized(s) and arm(s).phase == "due")
      { ...arm(s), phase: if (s.proof == "grant") "ready" else "waiting" }
    else s
  }

  pure def visibility(s: Launch): str =
    if (not(authorized(s))) "clear"
    else if (denial.contains(s.proof)) "user"
    else if (s.age < 5) "quiet" else "auto"
  pure def recovery(s: Launch, observation: str): str =
    if (visibility(s) != "auto" or s.age < 30 or s.proof == "grant") ""
    else if (observation == "uncertain") "unsettled"
    else if (s.proof == "identity") "unverified"
    else if (observation == "safe") "eligible"
    else if (observation == "busy") "held"
    else "unverified"
  pure def legal(s: Launch, e: str): bool = {
    val t = advance(s,e)
    and {
      (s.phase == "gone" or obsolete.contains(e) or probes.contains(e) or Set("restart","delayedFailure").contains(e)) implies t == s,
      (s.phase == "ready") implies s.proof == "grant",
      (s.phase != "gone" and blocked.contains(e)) implies t.gate == e,
      (pending(s) and s.gate != "open" and e != "resume") implies (t.gate != "open" and t.phase != "ready" and not(recovery(t,"safe") == "eligible")),
      (pending(s) and t.phase == "ready") implies
        (authorized(s) and s.proof == "grant" and e == "poll" and (s.phase == "due" or canArm(s))),
      (pending(s) and facts.contains(e)) implies (t.proof == e and t.phase != "ready"),
      (s.rearmed and not(rotate.contains(e))) implies t.rearmed,
      (not(s.rearmed) and t.rearmed) implies (authorized(s) and s.phase == "waiting" and t.proof == "grant" and Set("grant","poll").contains(e)),
      (s.phase == "waiting" and t.phase == "due") implies (e == "deadline" or (not(s.rearmed) and authorized(s) and e == "grant")),
      (s.phase != "gone" and rotate.contains(e)) implies t == { ...initial, gate: s.gate },
      not(rotate.contains(e)) implies t.age >= s.age,
      (pending(s) and e == "five" and s.age == 0) implies t.age == 5,
      (pending(s) and e == "thirty") implies t.age == 30,
      (pending(s) and not(Set("five","thirty").union(rotate).contains(e))) implies t.age == s.age,
      (authorized(s) and denial.contains(s.proof)) implies visibility(s) == "user",
      (authorized(s) and missing.contains(s.proof)) implies visibility(s) == (if (s.age < 5) "quiet" else "auto"),
      (recovery(s,e) == "eligible") == (authorized(s) and missing.contains(s.proof) and s.proof != "identity" and s.age == 30 and e == "safe"),
    }
  }

  pure def converges(s: Launch): bool = {
    val grant = advance(s,"grant")
    val persisted = advance(advance(s,"persistGrant"),"restart")
    authorized(s) implies
      (advance(advance(grant,"deadline"),"poll").phase == "ready" and advance(grant,"grant") == grant and
       (not(s.rearmed) implies (advance(persisted,"poll").phase == "ready" and advance(grant,"poll").phase == "ready")) and
       advance(advance(grant,"denied"),"poll").phase != "ready")
  }
  pure def extend(xs: Set[Launch]): Set[Launch] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(9).fold(Set(initial),(xs,_) => extend(xs))
  var state: Launch
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => converges(s) and events.forall(e => legal(s,e))) and
    facts.forall(e => reachable.exists(s => s.proof == e and s.phase == "waiting")) and
    reachable.exists(s => s.phase == "ready") and reachable.exists(s => recovery(s,"safe") == "eligible"))
  run lateReplayTest = init.then(take("poll")).then(take("five")).then(take("permission")).then(take("inbound"))
    .then(take("restart")).then(take("grant")).then(take("grant")).then(take("delayedFailure")).then(take("restart")).then(take("poll"))
  run refusalReplayTest = init.then(take("denied")).then(take("oldGrant")).then(take("five")).then(take("restricted"))
    .then(take("thirty")).then(take("safe")).then(take("grant")).then(take("poll"))
  run onceReplayTest = init.then(take("grant")).then(take("denied")).then(take("poll"))
    .then(take("restart")).then(take("grant")).then(take("poll")).then(take("deadline")).then(take("poll"))
  run authorityReplayTest = init.then(take("paused")).then(take("off")).then(take("otherHold"))
    .then(take("takeover")).then(take("oldLease")).then(take("oldPid")).then(take("oldSession"))
    .then(take("oldReservation")).then(take("grant")).then(take("poll")).then(take("leave")).then(take("poll"))
  run pauseReplayTest = init.then(take("grant")).then(take("paused")).then(take("poll")).then(take("resume")).then(take("poll"))
  run disabledReplayTest = init.then(take("grant")).then(take("poll")).then(take("off")).then(take("newGeneration"))
    .then(take("grant")).then(take("poll")).then(take("resume")).then(take("poll"))
  run crashReplayTest = init.then(take("persistGrant")).then(take("restart")).then(take("poll"))
  run ageReplayTest = init.then(take("five")).then(take("identity")).then(take("restart"))
    .then(take("thirty")).then(take("unknown")).then(take("busy")).then(take("uncertain")).then(take("safe"))
    .then(take("takeover")).then(take("safe")).then(take("resume")).then(take("grant")).then(take("poll"))
  run offerReplayTest = init.then(take("permission")).then(take("five")).then(take("thirty"))
    .then(take("unknown")).then(take("busy")).then(take("uncertain")).then(take("safe")).then(take("takeover")).then(take("safe"))
  run generationReplayTest = init.then(take("grant")).then(take("thirty")).then(take("newGeneration"))
    .then(take("oldLease")).then(take("grant")).then(take("newReservation")).then(take("oldReservation"))
    .then(take("grant")).then(take("poll"))
}
