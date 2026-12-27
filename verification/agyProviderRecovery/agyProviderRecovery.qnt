


module agyProviderRecovery {
  type Recovery = {
    gate: str, same: bool, now: int, phase: str, expired: bool,
    first: str, second: str, check: bool, attached: bool, prompts: int, hints: int,
    kind: str, attempts: int, observed: int, due: int, backoff: bool
  }
  pure val initial: Recovery = {
    gate: "", same: true, now: 0, phase: "submitted", expired: false,
    first: "sending", second: "", check: false, attached: false, prompts: 1, hints: 0,
    kind: "", attempts: 0, observed: 0, due: 0, backoff: false
  }
  pure val transient = Set("partial","partial503","verified503","retry503","timeout")
  pure val evidence = Set("partial","partial503","verified503")
  pure val manual = Set("permission","missingModel","partial404","partialQuota","spend","invalid")
  pure val results = transient.union(manual).union(Set("success","auth","unknown","cancel","refuse","notSent"))
  pure val blocks = Set("off","hostOff","paused","takeover","drain","tools","request","config","detached")
  pure val events = results.union(blocks).union(Set("enqueue","before","tick","due","poll","prepare","ready",
    "newSid","replace","expire","late","legacy","restart","read","preparationDue"))
  pure def delay(n: int): int = if (n == 1) 60000 else if (n == 2) 300000 else 900000

  pure def owns(s: Recovery): bool = s.same and not(Set("off","hostOff","takeover").contains(s.gate))
  pure def authorized(s: Recovery): bool = owns(s) and s.gate == ""
  pure def allowed(s: Recovery): bool = authorized(s) and s.phase != "submitted" and not(s.backoff) and
    (s.kind == "" or s.kind == "temporary" and s.due <= s.now)
  pure def todo(s: Recovery): bool = s.check or s.first == "accepted" or s.second == "accepted"
  pure def clear(s: Recovery): Recovery =
    { ...s, kind: "", attempts: 0, observed: 0, due: 0, check: false }

  pure def migrate(s: Recovery): Recovery =
    if (authorized(s) and s.kind == "legacy" and s.phase == "")
      { ...s, kind: "temporary", due: s.observed+delay(s.attempts), check: true }
    else s

  pure def submit(s: Recovery): Recovery =
    if (not(allowed(s) and todo(s))) s
    else { ...s, phase: "submitted", attached: s.check, check: false, expired: false,
      first: if (s.first == "accepted") "sending" else s.first,
      second: if (s.second == "accepted") "sending" else s.second,
      prompts: s.prompts+1, hints: if (s.check) s.hints+1 else s.hints }
  pure def terminal(s: Recovery, e: str): Recovery = {
    val saved = if (e == "success" or e == "verified503") "contextObserved" else if (e == "refuse") "refused"
      else if (e == "notSent" and not(s.expired)) "accepted" else "unknown"
    val t = { ...s, phase: "", attached: false, expired: false,
      first: if (s.first == "sending") saved else s.first,
      second: if (s.second == "sending") saved else s.second }
    val n = if (s.kind == "temporary") s.attempts+1 else 1
    if (s.phase != "submitted") s

    else if (not(owns(s)) or s.expired) t

    else if (e == "notSent") { ...t, check: s.attached, backoff: true }
    else if (transient.contains(e)) { ...t, kind: "temporary", attempts: n,
      observed: s.now, due: s.now+delay(n), check: s.attached or evidence.contains(e) }
    else if (manual.contains(e) or e == "auth") { ...t, kind: e, attempts: 1,
      observed: s.now, due: if (e == "auth") s.now+30000 else -1 }
    else clear(t)
  }
  pure def advance(s: Recovery, e: str): Recovery =
    if (results.contains(e)) terminal(s,e)
    else if (e == "enqueue" and s.second == "") { ...s, second: "accepted" }
    else if (e == "before" and s.due > s.now) { ...s, now: s.due-1 }
    else if (e == "due" and s.due > s.now) { ...s, now: s.due }
    else if (e == "tick") { ...s, now: s.now+1 }
    else if (e == "preparationDue") { ...s, backoff: false }
    else if (e == "prepare" and s.phase == "" and allowed(s) and todo(s)) { ...s, phase: "preparing" }
    else if (e == "poll") submit(migrate(s))
    else if (e == "legacy" and s.kind == "temporary" and s.check) { ...s, kind: "legacy", check: false, due: -1 }
    else if (e == "expire" and s.phase == "submitted") { ...s, expired: true }
    else if (e == "off" or e == "hostOff") { ...clear(s), gate: e, same: false }
    else if (e == "takeover") { ...s, gate: e, same: false, check: false }
    else if (blocks.contains(e) and s.gate == "") { ...s, gate: e }
    else if (e == "ready" and owns(s)) { ...s, gate: "" }
    else if (e == "newSid" or e == "replace") { ...s, same: false, check: false }

    else if (e == "restart" and s.phase == "preparing") { ...s, phase: "" }
    else s
  pure def path(s: Recovery, es: List[str]): Recovery = es.foldl(s,(a,e) => advance(a,e))

  type View = { attempts: int, delayMs: int, first: str, hints: int, prompts: int, second: str }
  pure def project(s: Recovery): View = {
    attempts: s.attempts, delayMs: if (s.due < 0) -1 else s.due-s.observed,
    first: s.first, hints: s.hints, prompts: s.prompts, second: s.second
  }
  pure val partial = advance(initial,"partial")
  pure val older = advance(partial,"legacy")
  pure val due = advance(partial,"due")
  pure val queued = advance(due,"enqueue")
  pure val checking = advance(due,"poll")
  pure val retry = advance(checking,"retry503")
  pure val preparing = advance(queued,"prepare")
  pure val samples = Set(initial,partial,older,due,queued,checking,retry,preparing,advance(queued,"poll"),
    advance(checking,"expire"),advance(due,"newSid"),advance(due,"off"),advance(preparing,"takeover"),
    advance(checking,"unknown"),advance(checking,"success")).union(results.map(e => advance(initial,e)))
  pure def legal(s: Recovery,e: str): bool = {
    val t = advance(s,e)
    and {
      Set("unknown","contextObserved","refused").contains(s.first) implies t.first == s.first,
      Set("unknown","contextObserved","refused").contains(s.second) implies t.second == s.second,
      (t.prompts > s.prompts) implies (e == "poll" and allowed(migrate(s)) and todo(migrate(s))),
      (t.hints > s.hints) implies (t.prompts == s.prompts+1 and migrate(s).check and not(t.check)),
      (t.first == "sending" and s.first != "sending") implies s.first == "accepted",
      (t.second == "sending" and s.second != "sending") implies s.second == "accepted",
      (s.phase == "submitted" and s.expired) implies not(t.check),
      (s.phase == "submitted" and s.expired and results.contains(e)) implies
        (t.kind == s.kind and t.attempts == s.attempts and t.observed == s.observed and t.due == s.due),
      s.backoff implies (t.prompts == s.prompts),
      (t.check and not(s.check)) implies (owns(s) and
        (s.kind == "legacy" or s.phase == "submitted" and (s.attached or evidence.contains(e)))),
      (s.gate == "off" or s.gate == "hostOff") implies (not(authorized(t)) and t.prompts == s.prompts),
      (e == "read" or e == "late") implies t == s,
    }
  }
  var book: Recovery
  var event: str
  var state: View
  action init = all { book' = initial, event' = "start", state' = project(initial) }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }
  run safetyTest = init.expect(samples.forall(s => events.forall(e => legal(s,e))))
  run gateTest = init.expect(blocks.union(Set("newSid","replace")).forall(e =>
    Set(due,queued,preparing).forall(s => path(s,[e,"poll","restart","poll"]).prompts == s.prompts)))
  run whileBlockedTest = init.expect(Set("paused","drain","tools","request","config","detached").forall(e => {
    val failed = path(initial,[e,"partial","due","poll"])
    val again = path(checking,[e,"retry503","due","poll"])
    val denied = path(initial,[e,"permission","ready","enqueue","poll"])
    failed.prompts == 1 and failed.check and path(failed,["ready","poll"]).hints == 1 and
      again.prompts == 2 and again.check and path(again,["ready","poll"]).hints == 2 and
      denied.kind == "permission" and denied.prompts == 1 and denied.second == "accepted"
  }))
  run lateResultTest = init.expect(Set("off","hostOff","newSid","replace","takeover","expire").forall(e =>
    Set(initial,checking).forall(s => {
      val late = path(s,[e,"partial","ready","due","poll"])
      late.prompts == s.prompts and not(late.check)
    })))
  run expiryTest = init.expect(results.forall(e => {
    val held = path(checking,["expire",e,"poll"])
    held.kind == checking.kind and held.due == checking.due and held.attempts == checking.attempts and
      held.prompts == 2 and not(held.check)
  }))
  run unsentTest = init.expect(path(initial,["notSent","poll"]).first == "accepted" and
    path(initial,["notSent","preparationDue","poll"]).first == "sending" and
    path(initial,["expire","notSent","poll"]).first == "unknown" and
    path(checking,["notSent","poll"]).hints == 1 and
    path(checking,["notSent","preparationDue","poll"]).hints == 2)
  run stopTest = init.expect(manual.union(Set("auth","unknown","cancel","refuse","success")).forall(e => {
    val t = path(checking,[e,"due","poll","late","restart","poll"])
    t.prompts == checking.prompts and not(t.check)
  }))

  run recoveryTest = init.expect(1.to(6).forall(n => {
    val waiting = 1.to(n).fold(partial,(s,_) => path(s,["due","poll","retry503"]))
    val done = path(waiting,["before","poll","tick","poll","success","poll"])
    and {
      waiting.due-waiting.now == delay(n+1),
      done.prompts == n+2 and done.hints == n+1,
      done.kind == "" and not(done.check) and done.first == "unknown",
    }
  }))
  run repeatedReplayTest = init.then(take("partial")).then(take("before")).then(take("poll"))
    .then(take("tick")).then(take("poll")).then(take("retry503")).then(take("due"))
    .then(take("poll")).then(take("timeout")).then(take("due")).then(take("poll"))
    .then(take("retry503")).then(take("due")).then(take("poll")).then(take("success"))
    .then(take("poll")).expect(state.prompts == 5 and state.hints == 4 and state.attempts == 0)
  run queuedReplayTest = init.then(take("partial503")).then(take("enqueue")).then(take("due"))
    .then(take("paused")).then(take("poll")).then(take("ready")).then(take("poll"))
    .then(take("success")).then(take("poll")).expect(state.second == "contextObserved" and state.hints == 1)
  run legacyReplayTest = init.then(take("partial")).then(take("legacy")).then(take("poll"))
    .then(take("due")).then(take("poll")).then(take("unknown")).then(take("poll"))
    .expect(state.first == "unknown" and state.prompts == 2)
  run hardReplayTest = init.then(take("partial")).then(take("due")).then(take("poll"))
    .then(take("permission")).then(take("enqueue")).then(take("poll"))
    .expect(state.prompts == 2 and state.delayMs == -1 and state.second == "accepted")
  run disabledReplayTest = init.then(take("partial")).then(take("off")).then(take("tick"))
    .then(take("poll")).then(take("poll")).expect(state.prompts == 1)
  run freshReplayTest = init.then(take("retry503")).then(take("due")).then(take("poll"))
    .then(take("enqueue")).then(take("poll")).then(take("success"))
    .expect(state.hints == 0 and state.first == "unknown" and state.second == "contextObserved")
  run provedReplayTest = init.then(take("verified503")).then(take("due")).then(take("poll"))
    .then(take("success")).expect(state.hints == 1 and state.first == "contextObserved")
  run blockedReplayTest = init.then(take("paused")).then(take("partial")).then(take("due"))
    .then(take("poll")).then(take("ready")).then(take("poll")).then(take("paused"))
    .then(take("retry503")).then(take("ready")).then(take("due")).then(take("poll"))
    .then(take("success")).expect(state.prompts == 3 and state.hints == 2)
  run deniedReplayTest = init.then(take("paused")).then(take("permission")).then(take("ready"))
    .then(take("enqueue")).then(take("poll")).expect(state.delayMs == -1 and state.second == "accepted")
  run preparationReplayTest = init.then(take("partial")).then(take("due")).then(take("poll"))
    .then(take("notSent")).then(take("poll")).expect(state.hints == 1)
    .then(take("preparationDue")).then(take("poll")).then(take("success"))
    .expect(state.hints == 2 and state.first == "unknown" and state.attempts == 0)
  run permanentReplayTest = init.then(take("partial404")).then(take("enqueue")).then(take("poll"))
    .expect(state.hints == 0 and state.delayMs == -1 and state.second == "accepted")
}
