

module pairDelivery {
  type Copy = { phase: str, attempt: int, scope: str, waiting: bool, past: bool, due: bool, senderOff: bool, recipientOff: bool }
  pure val initial = { phase: "accepted", attempt: 0, scope: "active", waiting: false, past: false, due: false,
    senderOff: false, recipientOff: false }
  pure val ignored = Set("wrongAttempt","wrongEpoch","otherRecipient","incomplete","wrongTurn")
  pure val events = ignored.union(Set("claim","unsent","ambiguous","inTurn","timeout","absent","manual",
    "disable","enable","archive","restore","promote","restart","held","queued","retireQueue","refused","proof","read","reply",
    "closed","deadline","lateUnsent","retain","disableSender","enableSender","retirementProof"))
  pure val transmitting = Set("sending","unknown")
  pure val pending = transmitting.union(Set("held","runtimeQueued"))
  pure def frozen(s: Copy): bool = s.senderOff or s.recipientOff
  pure def archived(s: Copy): bool = s.scope == "archived"
  pure def activePair(s: Copy): bool = s.scope == "active" and not(frozen(s))
  pure val switches = Set("enable","disable","enableSender","disableSender")
  pure val expiry = Set("deadline","lateUnsent")
  pure def settle(s: Copy, p: str): Copy = s.with("phase",p).with("waiting",s.waiting and transmitting.contains(p))
    .with("past",s.past and transmitting.contains(p)).with("due",false)
  pure def advance(s: Copy, e: str): Copy = {
    val active = activePair(s)
    val sending = s.phase == "sending"
    val interrupted = if (sending) settle(s,"unknown") else s

    if (s.scope == "promoted") {
      if (e == "proof") settle(s,"contextObserved") else s
    }
    else if (switches.contains(e)) {
      val changed = if (Set("enable","disable").contains(e)) s.with("recipientOff",e == "disable")
        else s.with("senderOff",e == "disableSender")
      if (frozen(s) and not(frozen(changed)) and sending) settle(changed,"unknown") else changed
    }
    else if (e == "closed" and transmitting.contains(s.phase)) s.with("past",true)
    else if (sending and s.past and expiry.contains(e)) {
      if (frozen(s)) s.with("due",true) else interrupted
    }
    else if (e == "unsent" and sending and not(s.waiting) and not(s.due)) settle(s,"accepted")

    else if (e == "archive" and not(archived(s))) (if (frozen(s)) s else interrupted).with("scope","archived")
    else if (e == "restore" and archived(s)) s.with("scope","active")

    else if (e == "read" and not(s.recipientOff) and s.phase != "responded") settle(s,"contextObserved")
    else if (frozen(s)) s
    else if (e == "restart") interrupted

    else if (e == "promote" and active and s.phase == "unknown") s.with("scope","promoted")
    else if (e == "claim" and active and s.phase == "accepted")
      settle(s,"sending").with("attempt",if (s.attempt == 0) 1 else 2)
    else if (e == "ambiguous" and sending and not(s.waiting)) interrupted
    else if (e == "inTurn" and active and sending) s.with("waiting",true)
    else if (e == "timeout" and s.waiting) interrupted

    else if (e == "absent" and active and s.waiting) settle(s,"accepted")
    else if (e == "manual" and active and s.phase == "unknown") settle(s,"accepted")
    else if (s.phase == "responded") s
    else if (e == "proof" and s.attempt > 0 and s.phase != "accepted") settle(s,"contextObserved")
    else if (e == "retireQueue" and s.phase == "runtimeQueued") settle(s,"unknown")
    else if (e == "retirementProof" and active and s.phase == "unknown") s.with("past",true)
    else if (e == "reply" and active and Set("runtimeQueued","contextObserved").contains(s.phase)) settle(s,"responded")
    else if (active and pending.contains(s.phase) and Set("queued","held","refused").contains(e))
      settle(s,if (e == "queued") "runtimeQueued" else e)
    else s
  }
  pure def legal(s: Copy, e: str): bool = {
    val t = advance(s,e)
    val active = activePair(s)
    all {
      ignored.contains(e) implies t == s,
      (e == "claim") implies (if (active and s.phase == "accepted") t.phase == "sending" else t == s),
      (e != "claim") implies t.attempt == s.attempt,
      (s.phase == "sending" and active and Set("restart","archive").contains(e)) implies t.phase == "unknown",
      (frozen(s) and frozen(t) and e != "unsent" and (e != "read" or s.recipientOff)) implies t.phase == s.phase,
      (frozen(s) and not(frozen(t)) and s.phase == "sending") implies (t.phase == "unknown" and archived(t) == archived(s)),
      s.due implies (s.past and frozen(s) and s.phase == "sending" and t.phase != "accepted"),
      (s.due and t.phase == "sending") implies t.due,
      (archived(s) and e != "restore") implies archived(t),
      (e == "retain" and archived(s) and pending.contains(s.phase)) implies t == s,
      s.past implies (transmitting.contains(s.phase) and (transmitting.contains(t.phase) implies t.past)),
      (s.past and s.phase == "sending" and Set("deadline","lateUnsent").contains(e)) implies
        (t.past and t.due == frozen(s) and t.phase == (if (frozen(s)) "sending" else "unknown")),
      (s.phase == "runtimeQueued" and not(frozen(s)) and e == "retireQueue") implies (t.phase == "unknown" and not(t.past)),
      (e == "restore") implies (t.phase == s.phase and t.waiting == s.waiting),
      s.waiting implies transmitting.contains(s.phase),
      (not(s.waiting) and t.waiting) implies (active and s.phase == "sending" and e == "inTurn"),
      (s.phase == "unknown" and not(s.waiting) and e != "manual") implies not(Set("accepted","sending").contains(t.phase)),
      (e == "read" and archived(s) and not(s.recipientOff) and s.phase != "responded") implies t.phase == "contextObserved",
      (t.phase == "accepted" and s.phase != "accepted") implies (
        (e == "unsent" and s.phase == "sending" and not(s.waiting)) or
        (e == "absent" and s.waiting and active) or (e == "manual" and active and s.phase == "unknown")),
      (s.phase == "unknown" and e == "proof" and not(frozen(s))) implies t.phase == "contextObserved",
      (s.phase == "unknown" and active and e == "manual") implies t.phase == "accepted",
      (s.waiting and active and e == "absent") implies t.phase == "accepted",
      (s.scope == "promoted" and e != "proof") implies t == s,
      (s.phase == "contextObserved") implies Set("contextObserved","responded").contains(t.phase),
      (s.phase == "responded") implies t.phase == "responded",
      Set("held","runtimeQueued","refused").contains(s.phase) implies not(Set("sending","accepted").contains(t.phase)),
      (Set("held","runtimeQueued","refused").contains(s.phase) and t.phase == "unknown") implies
        (e == "retireQueue" and s.phase == "runtimeQueued"),
    }
  }
  pure def extend(xs: Set[Copy]): Set[Copy] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(12).fold(Set(initial),(xs,_) => extend(xs))
  var state: Copy
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and reachable.forall(s => events.forall(e => legal(s,e))) and
    reachable.exists(s => s.senderOff and s.recipientOff and archived(s) and s.due) and
    reachable.exists(s => s.scope == "promoted" and s.phase == "contextObserved") and
    reachable.exists(s => s.waiting and s.phase == "unknown" and s.attempt == 2))
  run disabledReplayTest = init.then(take("claim")).then(take("disable")).then(take("restart")).then(take("manual")).then(take("enable"))
    .then(take("unsent")).then(take("claim")).then(take("wrongEpoch")).then(take("proof"))
  run archiveReplayTest = init.then(take("claim")).then(take("archive")).then(take("manual")).then(take("restore"))
    .then(take("claim")).then(take("manual")).then(take("proof")).then(take("claim")).then(take("wrongAttempt"))
    .then(take("queued")).then(take("unsent")).then(take("reply")).then(take("ambiguous"))
  run promotedReplayTest = init.then(take("claim")).then(take("ambiguous")).then(take("promote"))
    .then(take("manual")).then(take("otherRecipient")).then(take("proof"))
  run rejectedReplayTest = init.then(take("claim")).then(take("unsent")).then(take("claim")).then(take("held"))
    .then(take("unsent")).then(take("refused")).then(take("ambiguous")).then(take("proof"))
  run archivedReadReplayTest = init.then(take("claim")).then(take("archive")).then(take("read"))
    .then(take("restore")).then(take("absent")).then(take("claim"))
  run ambiguousReplayTest = init.then(take("claim")).then(take("ambiguous")).then(take("inTurn")).then(take("restart")).then(take("absent")).then(take("claim"))
    .then(take("read")).then(take("unsent"))
  run retireQueueReplayTest = init.then(take("claim")).then(take("queued")).then(take("retireQueue")).then(take("claim")).then(take("proof"))
  run frozenRetirementReplayTest = init.then(take("claim")).then(take("ambiguous"))
    .then(take("disableSender")).then(take("retirementProof")).then(take("disable")).then(take("enableSender"))
    .then(take("retirementProof")).then(take("enable")).then(take("retirementProof")).then(take("proof"))
  run frozenArchiveReplayTest = init.then(take("claim")).then(take("closed")).then(take("disable"))
    .then(take("archive")).then(take("deadline")).then(take("unsent")).then(take("restart")).then(take("retain"))
    .then(take("disableSender")).then(take("enable")).then(take("lateUnsent")).then(take("enableSender"))
    .then(take("retain")).then(take("restore")).then(take("claim")).then(take("proof"))
  run frozenRestoreReplayTest = init.then(take("claim")).then(take("disable")).then(take("archive"))
    .then(take("restart")).then(take("retain")).then(take("restore")).then(take("enable")).then(take("proof"))
  run retiredCloseReplayTest = init.then(take("claim")).then(take("closed")).then(take("deadline"))
    .then(take("queued")).then(take("archive")).then(take("retain")).then(take("restore"))
    .then(take("retireQueue")).then(take("claim")).then(take("retirementProof")).then(take("proof"))
  run senderReadReplayTest = init.then(take("claim")).then(take("disableSender")).then(take("archive"))
    .then(take("read")).then(take("enableSender")).then(take("restore")).then(take("claim"))
  run archivedQueueReplayTest = init.then(take("claim")).then(take("queued")).then(take("disableSender"))
    .then(take("archive")).then(take("retireQueue")).then(take("enableSender")).then(take("retireQueue"))
    .then(take("retain")).then(take("restore")).then(take("proof"))
  run droppedReplayTest = init.then(take("claim")).then(take("inTurn")).then(take("timeout")).then(take("incomplete"))
    .then(take("wrongTurn")).then(take("absent")).then(take("claim")).then(take("proof"))
}
