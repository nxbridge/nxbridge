


module recipientDelivery {
  type Copy = { phase: str, attempt: int, member: str, past: bool }
  pure val initial = { phase: "accepted", attempt: 0, member: "active", past: false }
  pure val events = Set("claim","unsent","ambiguous","queued","held","refused","read","proof","wrongOrder",
    "wrongAttempt","wrongSession","wrongToken","wrongMember","other","pause","resume","leave","archive",
    "closed","parallel","deadline","restart","expire","collect","trim","referenced","cancelClosed","lateUnsent","lateCancel",
    "detachedHistory","detachedHook","pinnedCodex","orderedClaude")
  pure val unsettled = Set("sending","unknown","held","runtimeQueued")
  pure val retiring = Set("sending","unknown")
  pure val detached = Set("left","archived")
  pure def eligible(s: Copy): bool = s.member == "active" and s.phase == "accepted"

  pure def blocking(s: Copy): bool = unsettled.contains(s.phase) or s.phase == "accepted"
  pure def pending(s: Copy): bool = not(detached.contains(s.member)) and not(s.past) and blocking(s)
  pure def keep(s: Copy): bool = Set("held","runtimeQueued").contains(s.phase) or
    (blocking(s) and not(detached.contains(s.member)))
  pure def settle(s: Copy, phase: str): Copy =
    s.with("phase",phase).with("past",s.past and retiring.contains(phase))
  pure def advance(s: Copy, e: str): Copy = {
    val sending = s.phase == "sending"
    if (s.phase == "removed") s
    else if (e == "archive" or (e == "leave" and not(detached.contains(s.member)))) {
      val lost = if (sending) settle(s,"unknown")

        else if (s.phase == "accepted") settle(s,"cancelled") else s
      lost.with("member",if (e == "archive") "archived" else "left")
    }

    else if (e == "collect" and not(keep(s))) settle(s,"removed")
    else if (e == "pause" and s.member == "active") s.with("member","paused")
    else if (e == "resume" and s.member == "paused") s.with("member","active")
    else if (e == "claim" and eligible(s)) settle(s,"sending").with("attempt",if (s.attempt == 0) 1 else 2)
    else if (e == "closed" and retiring.contains(s.phase)) s.with("past",true)

    else if (sending and s.past and Set("lateUnsent","lateCancel").contains(e)) settle(s,"unknown")

    else if (sending and (e == "unsent" or (e == "cancelClosed" and s.past))) settle(s,"accepted")
    else if (sending and (e == "ambiguous" or e == "restart" or (e == "deadline" and s.past))) settle(s,"unknown")
    else if (e == "expire" and s.phase == "accepted" and not(detached.contains(s.member))) settle(s,"expired")
    else if (e == "read" and not(detached.contains(s.member)) and s.phase != "cancelled") settle(s,"contextObserved")

    else if (e == "detachedHistory" and detached.contains(s.member) and Set("held","runtimeQueued").contains(s.phase))
      settle(s,"contextObserved")
    else if (e == "proof" and s.attempt > 0 and unsettled.union(Set("refused")).contains(s.phase)) settle(s,"contextObserved")
    else if (detached.contains(s.member) and s.attempt > 0 and Set("pinnedCodex","orderedClaude").contains(e) and
      (Set("unknown","held","runtimeQueued").contains(s.phase) or e=="orderedClaude" and s.phase=="refused"))
      settle(s,"contextObserved")

    else if (unsettled.contains(s.phase)) {
      if (e == "queued") settle(s,"runtimeQueued")
      else if (e == "held" or e == "refused") settle(s,e)
      else s
    } else s
  }
  pure def legal(s: Copy, e: str): bool = {
    val t = advance(s,e)
    all {
      (e == "claim") implies (if (eligible(s)) t.phase == "sending" else t == s),
      Set("leave","archive").contains(e) implies all {
        t.attempt == s.attempt and t.past == s.past,
        if (s.phase == "accepted") t.phase == "cancelled" and not(blocking(t))
        else if (s.phase == "sending") t.phase == "unknown" else t.phase == s.phase,
      },
      (s.phase == "cancelled" and e != "collect") implies t.phase == "cancelled",
      s.past implies (not(pending(s)) and retiring.contains(s.phase) and not(eligible(s)) and blocking(s)),
      (s.phase != "accepted" and t.phase == "accepted") implies (s.phase == "sending" and Set("unsent","cancelClosed").contains(e)),
      t.attempt >= s.attempt,
      (e == "closed" and retiring.contains(s.phase)) implies t.past,
      (s.past and retiring.contains(t.phase)) implies t.past,
      (s.past and e == "queued") implies (t.phase == "runtimeQueued" and keep(t) and not(t.past)),
      (s.past and e == "held") implies (t.phase == "held" and keep(t) and not(t.past)),
      (not(detached.contains(s.member)) and Set("held","runtimeQueued").contains(s.phase)) implies pending(s),
      (not(s.past) and e == "cancelClosed") implies t == s,
      (t.phase == "contextObserved" and s.phase != "contextObserved") implies
        Set("read","proof","detachedHistory","pinnedCodex","orderedClaude").contains(e),
      (e == "detachedHistory" and not(Set("held","runtimeQueued").contains(s.phase))) implies t == s,
      (e == "detachedHook") implies t == s,
      (s.phase == "contextObserved") implies Set("contextObserved","removed").contains(t.phase),
      (s.phase == "unknown") implies not(Set("accepted","sending").contains(t.phase)),
      (e == "closed") implies (t.phase == s.phase and t.attempt == s.attempt),
      (s.phase == "sending" and s.past and Set("deadline","lateUnsent","lateCancel").contains(e)) implies
        (t.phase == "unknown" and t.past),
      (s.phase == "sending" and e == "restart") implies t.phase == "unknown",
      (s.phase == "sending" and e == "unsent") implies (t.phase == "accepted" and not(t.past)),
      Set("wrongOrder","wrongSession","wrongToken","wrongAttempt","wrongMember","parallel","other").contains(e) implies t == s,
      (s.phase == "unknown" and (e=="proof" or detached.contains(s.member) and Set("pinnedCodex","orderedClaude").contains(e))) implies t.phase == "contextObserved",
      (not(detached.contains(s.member)) and Set("pinnedCodex","orderedClaude").contains(e)) implies t==s,
      (s.phase=="refused" and e=="pinnedCodex") implies t==s,
      detached.contains(s.member) implies (detached.contains(t.member) and not(pending(t)) and not(eligible(t))),
      (s.phase == "removed" or e == "referenced" or e == "trim") implies t == s,
      (e == "collect") implies (if (keep(s)) t == s else t.phase == "removed"),
      Set("held","runtimeQueued").contains(s.phase) implies not(Set("removed","accepted","unknown","sending").contains(t.phase)),
    }
  }
  pure def extend(xs: Set[Copy]): Set[Copy] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(10).fold(Set(initial),(xs,_) => extend(xs))
  var state: Copy
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and reachable.forall(s => events.forall(e => legal(s,e))) and
    reachable.exists(s => s.attempt == 2 and s.phase == "unknown" and s.past) and
    reachable.exists(s => s.phase == "removed") and reachable.exists(s => s.phase == "held"))
  run retryReplayTest = init.then(take("claim")).then(take("closed")).then(take("claim")).then(take("unsent"))
    .then(take("claim")).then(take("wrongAttempt")).then(take("ambiguous")).then(take("claim")).then(take("proof"))
  run lostReplayTest = init.then(take("claim")).then(take("closed")).then(take("deadline")).then(take("unsent"))
    .then(take("claim")).then(take("wrongSession")).then(take("wrongOrder")).then(take("wrongToken")).then(take("proof"))
  run interruptedReplayTest = init.then(take("claim")).then(take("restart")).then(take("parallel")).then(take("other"))
    .then(take("closed")).then(take("restart")).then(take("collect")).then(take("proof")).then(take("ambiguous"))
  run pausedReplayTest = init.then(take("pause")).then(take("claim")).then(take("resume")).then(take("claim"))
    .then(take("pause")).then(take("queued")).then(take("closed")).then(take("restart")).then(take("proof"))
  run leftReplayTest = init.then(take("claim")).then(take("leave")).then(take("wrongMember")).then(take("claim"))
    .then(take("other")).then(take("proof")).then(take("collect"))
  run codexPinnedReplayTest = init.then(take("claim")).then(take("leave")).then(take("detachedHistory"))
    .then(take("detachedHook")).then(take("wrongToken")).then(take("pinnedCodex"))
  run codexPinnedRefusedReplayTest = init.then(take("claim")).then(take("refused")).then(take("leave")).then(take("pinnedCodex"))
  run claudeAppendReplayTest = init.then(take("claim")).then(take("leave")).then(take("wrongOrder"))
    .then(take("wrongToken")).then(take("orderedClaude"))
  run codexQueuedReplayTest = init.then(take("claim")).then(take("queued")).then(take("archive"))
    .then(take("detachedHook")).then(take("detachedHistory"))
  run archiveReplayTest = init.then(take("claim")).then(take("ambiguous")).then(take("archive")).then(take("collect"))
  run guardReplayTest = init.then(take("claim")).then(take("held")).then(take("ambiguous")).then(take("closed"))
    .then(take("restart")).then(take("archive")).then(take("collect"))
  run observedReplayTest = init.then(take("claim")).then(take("refused")).then(take("unsent")).then(take("proof"))
    .then(take("closed")).then(take("claim"))
  run readReplayTest = init.then(take("read")).then(take("claim")).then(take("restart"))
  run expiredReplayTest = init.then(take("expire")).then(take("claim")).then(take("read"))
  run revokedReplayTest = init.then(take("claim")).then(take("closed")).then(take("cancelClosed"))
    .then(take("claim")).then(take("wrongAttempt")).then(take("deadline")).then(take("proof"))
  run queuedReplayTest = init.then(take("claim")).then(take("closed")).then(take("queued"))
    .then(take("deadline")).then(take("leave")).then(take("collect")).then(take("proof")).then(take("collect"))
  run retentionReplayTest = init.then(take("claim")).then(take("closed")).then(take("restart")).then(take("collect"))
    .then(take("leave")).then(take("trim")).then(take("referenced")).then(take("collect"))
  run abandonedReplayTest = init.then(take("claim")).then(take("unsent")).then(take("proof"))
    .then(take("claim")).then(take("unsent")).then(take("leave")).then(take("claim")).then(take("collect"))
  run returnedArchiveReplayTest = init.then(take("claim")).then(take("unsent")).then(take("claim"))
    .then(take("unsent")).then(take("archive")).then(take("proof")).then(take("claim")).then(take("collect"))
  run cancelledReplayTest = init.then(take("archive")).then(take("read")).then(take("claim")).then(take("collect"))
  run approvalReplayTest = init.then(take("claim")).then(take("closed")).then(take("held"))
    .then(take("deadline")).then(take("proof"))
  run lateUnsentReplayTest = init.then(take("claim")).then(take("closed")).then(take("lateUnsent")).then(take("proof"))
  run lateCancelReplayTest = init.then(take("claim")).then(take("closed")).then(take("lateCancel")).then(take("proof"))
}
