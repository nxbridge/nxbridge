module claudeTerminal {


  type Snapshot = { peer: str, seq: int, proof: str, seen: bool, known: bool, pending: bool, blocked: bool, closed: bool }
  pure val initial = { peer: "ready", seq: 0, proof: "", seen: false, known: false, pending: false, blocked: false, closed: false }
  pure val stale = Set("lateReady","latePaused","lateClosed","oldEpoch","oldSession","wrongProof")
  pure val unseen = Set("lostStart","reading")
  pure val inputs = Set("legacyPrompt","legacyBusy","legacyWait")
  pure val starts = Set("start","human").union(unseen)
  pure val finishes = Set("fail","abort","complete","registered","registeredAbort")
  pure val events = Set("stepError","retry","heartbeat","reload","end","reopen","switch")
    .union(stale).union(finishes).union(starts).union(inputs)
  pure def target(s: Snapshot): str =
    if (s.peer == "paused" or s.proof == "interrupted") "paused" else "ready"

  pure def deliver(s: Snapshot, seq: int, sameSession: bool, sameEpoch: bool, proof: str): Snapshot = {
    if (not(s.closed) and sameSession and sameEpoch and s.seq == seq and seq > 0 and
        not(s.blocked) and proof != "" and s.proof == proof)
      { ...s, peer: target(s), seen: true, known: true }
    else s
  }
  pure def advance(s: Snapshot, e: str): Snapshot = {
    if (e == "lateReady") deliver(s,s.seq - 1,true,true,"failed")
    else if (e == "latePaused") deliver(s,s.seq - 1,true,true,"interrupted")
    else if (e == "lateClosed") deliver(s,s.seq,true,true,"")
    else if (e == "oldEpoch") deliver(s,s.seq,true,false,s.proof)
    else if (e == "oldSession") deliver(s,s.seq,false,true,s.proof)
    else if (e == "wrongProof") deliver(s,s.seq,true,true,if (s.proof == "interrupted") "failed" else "interrupted")

    else if (e == "switch" and not(s.closed)) initial

    else if (e == "reopen" and s.closed) { ...s, closed:false }
    else if (s.closed) s
    else if (e == "end") { ...s, closed: true, pending: false, proof: "", known: false, blocked: s.seq > 0 }

    else if (starts.contains(e) and s.seq < 2)
      { ...initial, seq: s.seq + 1, seen:not(unseen.contains(e)),
        peer: if (unseen.contains(e) or (s.peer == "paused" and e == "start")) s.peer else "busy" }

    else if (inputs.contains(e) and s.seq > 0) { ...s, blocked:true,
      peer:if (s.peer == "paused" and e != "legacyPrompt") "paused" else if (e == "legacyWait") "needsHuman" else "busy" }

    else if (e == "stepError") s

    else if (finishes.contains(e) and s.seq > 0 and s.proof == "")
      { ...s, proof: if (e == "abort" or e == "registeredAbort") "interrupted" else if (e == "complete") "completed" else "failed",
        seen: s.seen or (Set("registered","registeredAbort").contains(e) and not(s.blocked)),
        known: Set("registered","registeredAbort").contains(e) and not(s.blocked), pending: true }
    else if (e == "reload") { ...s, pending: false }
    else if (e == "retry" and s.pending)
      { ...deliver(s,s.seq,true,true,s.proof), pending: false }
    else if (e == "heartbeat") deliver(s,s.seq,true,true,s.proof)
    else s
  }
  pure def legal(s: Snapshot, e: str): bool = {
    val t = advance(s,e)
    val open = not(s.closed)
    val start = open and s.seq < 2 and starts.contains(e)
    val finish = open and s.seq > 0 and s.proof == "" and finishes.contains(e)
    and {
      (open and e == "switch") implies (t == initial),
      e != "switch" implies t.seq >= s.seq,
      ((s.closed and e != "reopen") or stale.contains(e) or e == "stepError") implies t == s,
      start implies (t.seq == s.seq + 1 and t.peer == (if (unseen.contains(e)) s.peer else if (e == "human" or s.peer != "paused") "busy" else "paused")
        and not(t.blocked) and not(t.known) and t.seen == not(unseen.contains(e))),
      t.known implies t.seen,
      finish implies (t.pending and t.peer == s.peer and t.known == ((e == "registered" or e == "registeredAbort") and not(s.blocked)) and
        t.proof == (if (Set("abort","registeredAbort").contains(e)) "interrupted" else if (e == "complete") "completed" else "failed")),
      (not(finish) and not(start) and not(Set("switch","end").contains(e))) implies t.proof == s.proof,
      e == "reload" implies (not(t.pending) and t.known == s.known and t.peer == s.peer),
      e == "end" implies (t.closed and (s.seq > 0 implies t.blocked)),
      (e == "reopen" and s.closed) implies (not(t.closed) and t.blocked == s.blocked),
      (t.closed or t.seq > s.seq) implies (not(t.pending) and t.proof == ""),
      (open and inputs.contains(e) and s.seq > 0) implies (t.blocked and
        t.peer == (if (e != "legacyPrompt" and s.peer == "paused") "paused" else if (e == "legacyWait") "needsHuman" else "busy")),
      (s.peer == "paused" and not(Set("human","legacyPrompt","switch").contains(e))) implies t.peer == "paused",
      (s.blocked and t.seq == s.seq and not(inputs.contains(e))) implies (t.peer == s.peer and t.seen == s.seen),
      (t.peer != s.peer and e != "switch" and Set("ready","paused").contains(t.peer)) implies
        (t.known and s.proof != "" and Set("retry","heartbeat").contains(e)),
    }
  }

  pure def converges(s: Snapshot): bool = {
    val expected = if (s.proof == "interrupted" or s.peer == "paused") "paused" else "ready"
    val heartbeat = advance(s,"heartbeat")
    val retry = advance(s,"retry")
    val recovered = advance(advance(s,"reload"),"heartbeat")
    (not(s.closed) and not(s.blocked) and s.proof != "") implies
      (recovered.known and recovered.peer == expected and heartbeat.known and heartbeat.peer == expected and
        (s.pending implies (retry.known and not(retry.pending) and retry.peer == expected)) and
        advance(recovered,"heartbeat") == recovered)
  }
  pure def extend(xs: Set[Snapshot]): Set[Snapshot] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(9).fold(Set(initial),(xs,_) => extend(xs))
  var state: Snapshot
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => converges(s) and events.forall(e => legal(s,e))))
  run lostFailureReplayTest = init.then(take("start")).then(take("stepError")).then(take("heartbeat"))
    .then(take("fail")).then(take("retry")).then(take("retry"))
  run recoveryReplayTest = init.then(take("start")).then(take("registered")).then(take("reload"))
    .then(take("oldEpoch")).then(take("oldSession")).then(take("heartbeat")).then(take("heartbeat"))
  run reloadBeforeRegisterReplayTest = init.then(take("start")).then(take("fail")).then(take("reload")).then(take("heartbeat"))
  run reloadAbortReplayTest = init.then(take("start")).then(take("abort")).then(take("reload")).then(take("heartbeat"))
  run registeredAbortReplayTest = init.then(take("start")).then(take("registeredAbort")).then(take("wrongProof"))
    .then(take("reload")).then(take("heartbeat"))
  run overlappingFailuresReplayTest = init.then(take("start")).then(take("fail")).then(take("start"))
    .then(take("fail")).then(take("lateReady")).then(take("heartbeat"))
  run lateReadyReplayTest = init.then(take("start")).then(take("fail")).then(take("start"))
    .then(take("abort")).then(take("retry")).then(take("lateReady"))
  run heartbeatReplayTest = init.then(take("start")).then(take("abort")).then(take("heartbeat")).then(take("human"))
    .then(take("latePaused")).then(take("complete")).then(take("heartbeat"))
  run switchReplayTest = init.then(take("start")).then(take("abort")).then(take("switch"))
    .then(take("reload")).then(take("start")).then(take("retry")).then(take("heartbeat"))
  run switchPausedReplayTest = init.then(take("start")).then(take("abort")).then(take("retry"))
    .then(take("switch")).then(take("oldSession")).then(take("heartbeat"))
  run switchWaitReplayTest = init.then(take("start")).then(take("legacyWait"))
    .then(take("switch")).then(take("oldEpoch")).then(take("heartbeat"))
  run pauseReplayTest = init.then(take("start")).then(take("abort")).then(take("retry"))
    .then(take("start")).then(take("latePaused")).then(take("complete")).then(take("retry")).then(take("heartbeat"))
  run resumeReplayTest = init.then(take("start")).then(take("abort")).then(take("human"))
    .then(take("latePaused")).then(take("retry")).then(take("heartbeat"))
  run unsequencedReplayTest = init.then(take("start")).then(take("abort")).then(take("legacyPrompt"))
    .then(take("retry")).then(take("heartbeat"))
  run unseenPromptReplayTest = init.then(take("lostStart")).then(take("abort")).then(take("legacyPrompt"))
    .then(take("reload")).then(take("heartbeat")).then(take("human")).then(take("abort")).then(take("retry"))
  run unseenBusyReplayTest = init.then(take("lostStart")).then(take("abort")).then(take("lostStart"))
    .then(take("fail")).then(take("legacyBusy")).then(take("latePaused")).then(take("retry")).then(take("heartbeat"))
  run unseenWaitReplayTest = init.then(take("start")).then(take("fail")).then(take("lostStart"))
    .then(take("abort")).then(take("legacyWait")).then(take("retry")).then(take("heartbeat"))
  run unseenEndReplayTest = init.then(take("lostStart")).then(take("abort")).then(take("end"))
    .then(take("reopen")).then(take("lateClosed")).then(take("heartbeat")).then(take("start"))
    .then(take("complete")).then(take("heartbeat"))
  run delayedAllocationReplayTest = init.then(take("reading")).then(take("abort")).then(take("retry")).then(take("heartbeat"))
  run delayedFailureReplayTest = init.then(take("reading")).then(take("fail")).then(take("reload")).then(take("heartbeat"))
  run supersededReplayTest = init.then(take("start")).then(take("fail")).then(take("start"))
    .then(take("lateReady")).then(take("retry")).then(take("heartbeat")).then(take("abort"))
    .then(take("end")).then(take("retry")).then(take("heartbeat"))
}
