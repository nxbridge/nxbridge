



module agyRuntime {
  pure val quiet = 300000
  pure val login = "agy_login_required"
  pure val refused = "agy_refusal"
  pure val unavailable = "agy_unavailable"
  pure val unresolved = "agy_previous_unresolved"
  pure val empty = "agy_empty_retry_used"
  pure val userFaults = Set(unavailable,unresolved,"agy_recovery_close_unverified",
    "agy_plugin_disabled","agy_protocol_version","agy_resume_unsupported")
  type Pause = { kind: str, at: int, due: int, attempts: int, released: bool, authSince: int, needsLogin: bool }
  pure val clear = { kind: "", at: -1, due: -1, attempts: 0, released: false, authSince: -1, needsLogin: false }
  type Runtime = {
    host: str, enabled: bool, current: bool, paused: bool, guard: str, sid: bool, live: bool,
    now: int, epoch: int, probe: int, checks: int, auth: bool, binary: bool,
    pause: Pause, code: str, since: int, retryAt: int, failure: str, phase: str, failedAt: int,
    first: str, second: str, notice: str, senderCurrent: bool, secondNotice: str, secondCurrent: bool,
    prompts: int, preflight: str, spent: bool, opening: int, revoked: bool
  }
  pure def initial(host: str, ready: bool): Runtime = {
    host: host, enabled: true, current: true, paused: false, guard: "", sid: ready, live: ready,
    now: 0, epoch: 1, probe: -1, checks: 0, auth: true, binary: true, pause: clear,
    code: "", since: -1, retryAt: -1, failure: "", phase: "", failedAt: -1,
    first: "", second: "", notice: "", senderCurrent: true, secondNotice: "", secondCurrent: true,
    prompts: 0, preflight: "", spent: false, opening: 0, revoked: false
  }
  pure val ready = initial("codex",true)
  pure val cold = initial("claude",false)
  pure def waiting(s: Runtime): bool =
    s.pause.kind != "" and not(s.pause.released) and (s.pause.due < 0 or s.pause.due > s.now)
  pure def authPending(s: Runtime): bool = s.pause.kind == "auth_required" and not(s.pause.released)
  pure def work(s: Runtime): bool = s.first == "accepted" or s.second == "accepted"
  pure def sending(s: Runtime): bool = s.first == "sending" or s.second == "sending"
  pure def active(s: Runtime): bool = s.current and s.enabled and not(s.paused)
  pure def idle(s: Runtime): bool = active(s) and not(sending(s)) and s.opening == 0 and s.guard == ""
  pure def eligible(s: Runtime): bool = idle(s) and s.probe == -1


  pure def incident(s: Runtime): bool =
    eligible(s) and s.spent and not(s.live or s.sid or waiting(s) or authPending(s)) and
      s.code == empty and s.prompts == 0
  pure def status(s: Runtime): str =
    if (not(s.current)) "" else if (not(s.enabled)) "disabled"
    else if (s.guard == "native") "waiting_user" else if (sending(s) or s.opening != 0) "busy"
    else if (waiting(s) or authPending(s) or s.spent or Set(unresolved,"agy_recovery_close_unverified").contains(s.code)) "held"
    else if (s.live) "ready" else "offline"
  pure def revise(s: Runtime): Runtime = { ...s, epoch: s.epoch+1, probe: -1 }
  pure def condition(s: Runtime, code: str, due: int): Runtime =
    { ...s, code: code, since: if (code == "") -1 else if (s.code == code) s.since else s.now, retryAt: due }


  pure def resumeSpent(s: Runtime): Runtime =
    if (s.spent and s.opening == 0 and s.pause.kind != "" and
        not(waiting(s) or authPending(s) or userFaults.contains(s.code))) condition(s,empty,-1)
    else s
  pure def healthy(s: Runtime): Runtime =
    condition(revise({ ...s, failure: "", phase: "", failedAt: -1, pause: clear, preflight: "" }),
      if (s.spent) empty else "",-1)
  pure def delay(n: int, explicit: bool): int =
    if (explicit) (if (n == 1) 60000 else if (n == 2) 300000 else 900000)
    else if (n == 1) 30000 else if (n == 2) 60000 else if (n == 3) 120000 else 300000
  pure def failed(s: Runtime, code: str, phase: str, explicit: bool): Runtime = {
    val kind = if (code == login) "auth_required" else if (code == "agy_quota") "quota"
      else if (code == "agy_spend_cap") "spend_cap" else if (code == "agy_model_not_found") "model_unavailable"
      else if (Set(unavailable,"agy_permission_denied","agy_provider_error").contains(code)) "provider_error" else ""
    val repeat = s.pause.kind == kind and not(s.pause.released)
    val n = if (repeat) s.pause.attempts+1 else 1
    val due = if (code == login) s.now + delay(n,explicit)
      else if (code == "agy_quota") s.now + 120000
      else if (kind == "provider_error" and code != "agy_permission_denied")
        s.now + (if (n == 1) 60000 else if (n == 2) 300000 else 900000)
      else -1
    val onset = if (code != login) -1 else if (repeat) s.pause.authSince else s.now
    val pause = if (kind == "") clear
      else { kind: kind, at: s.now, due: due, attempts: n, released: false, authSince: onset, needsLogin: explicit }

    val pending = if (code != login and authPending(s))
      { ...s.pause, at: s.now, attempts: s.pause.attempts+1, due: s.now+delay(s.pause.attempts+1,s.pause.needsLogin) }
      else pause
    condition(revise({ ...s, pause: pending, failure: code, failedAt: s.now, phase: phase, preflight: "",
      auth: if (code == login) false else s.auth, binary: if (code == unavailable) false else s.binary }),code,-1)
  }
  pure val openFailures = userFaults.union(Set("loginOpen","providerOpen","configuredMissing"))
  pure def openFailure(s: Runtime, e: str): Runtime = {
    val code = if (e == "loginOpen") login else if (e == "providerOpen") "agy_provider_error"
      else if (e == "configuredMissing") unavailable else e
    failed(s,code,"open",code == login)
  }



  pure def finishOpen(s: Runtime, job: int, e: str): Runtime = {
    val done = { ...s, opening: 0 }
    if (job == 0 or job != s.opening) s
    else if (not(s.current)) done
    else if (not(s.enabled) or not(openFailures.contains(e))) condition(revise(done),unresolved,-1)
    else openFailure(done,e)
  }

  pure val preflights = Map("selectLaunch" -> unavailable, "prepareProfile" -> "agy_profile_unapplied",
    "render" -> "agy_render_unavailable", "retryHeld" -> "agy_disconnected")
  pure def preflight(s: Runtime, e: str): Runtime =
    if (not(eligible(s) and s.live and work(s)) or waiting(s) or authPending(s)) s
    else condition(revise({ ...s, preflight: e }),preflights.get(e),s.now+5000)
  pure def send(s: Runtime): Runtime =
    if (not(eligible(s) and s.live and work(s) and s.binary and s.auth) or authPending(s) or waiting(s) or s.retryAt > s.now) s
    else revise({ ...condition(s,"",-1), preflight: "", revoked: false, first: if (s.first == "accepted") "sending" else s.first,
      second: if (s.first != "accepted" and s.second == "accepted") "sending" else s.second, prompts: s.prompts+1 })
  pure val answers = Map("loginTurn" -> login, "temporaryAuth" -> login, "quota" -> "agy_quota",
    "refuse" -> refused, "proofRefusal" -> refused, "spend" -> "agy_spend_cap",
    "permission" -> "agy_permission_denied", "modelMissing" -> "agy_model_not_found",
    "provider" -> "agy_provider_error", "success" -> "", "noOutput" -> "", "cancel" -> "agy_cancelled")
  pure def settle(s: Runtime, e: str): Runtime = {
    val code = answers.get(e)
    val result = if (Set("proofRefusal","success").contains(e)) "contextObserved"
      else if (code == refused) "refused" else "unknown"
    val first = s.first == "sending"

    val owner = s.current and s.enabled and not(s.revoked)
    val notice = owner and code != ""
    val t = { ...s, first: if (first) result else s.first, second: if (first) s.second else result,
      notice: if (notice and first and s.senderCurrent) "pending" else s.notice,
      secondNotice: if (notice and not(first) and s.secondCurrent) "pending" else s.secondNotice }
    if (not(sending(s))) s

    else if (not(owner) or e == "cancel") t
    else if (code == "") healthy(t)
    else failed(t,code,"turn",e == "loginTurn")
  }


  pure def poll(s: Runtime): Runtime =
    if (not(eligible(s))) s
    else if (authPending(s) and s.pause.due < 0)
      { ...s, pause: { ...s.pause, due: s.pause.at + delay(s.pause.attempts,s.pause.needsLogin) } }
    else if (waiting(s)) s
    else if (authPending(s) or s.failure == unavailable and s.phase == "open")
      { ...s, probe: s.epoch, checks: s.checks+1 }

    else if (s.spent) resumeSpent(s)

    else if (s.retryAt >= 0 and s.retryAt <= s.now and work(s) and s.preflight != "")
      { ...s, retryAt: -1 }
    else if (s.retryAt >= 0 and (s.retryAt <= s.now or not(work(s) or s.sid)))
      condition({ ...s, preflight: "" },"",-1)
    else s
  pure def checked(s: Runtime, epoch: int): Runtime =
    if (s.probe == -1 or s.probe != epoch or s.epoch != epoch or not(idle(s))) s
    else if (not(s.binary)) failed(s,unavailable,"open",false)

    else if (s.spent and not(authPending(s))) healthy(s)
    else if (not(s.auth)) failed(s,login,s.phase,s.pause.needsLogin)
    else healthy({ ...s, live: s.sid })
  pure def reopen(s: Runtime): Runtime =
    if (not(eligible(s) and s.sid and s.binary and s.auth) or waiting(s) or s.live) s
    else {
      val connected = revise({ ...s, live: true })
      if (authPending(s) or s.phase == "open") healthy(connected) else condition(connected,"",-1)
    }

  pure val times = Map("ms" -> 1, "fiveSec" -> 5000, "short" -> 30000, "minute" -> 60000,
    "before" -> 299999, "quiet" -> 300000, "slow" -> 900000, "clockBack" -> 0)
  pure val cuts = Set("restart","handoff","upgrade","reboot")
  pure val blockers = Set("takeover","leave","newSession","newMembership","ownerUser")
  pure val gates = Set("native","compact","configuring","restartUnsettled","closing")
  pure val reads = Set("mod","mcp","room","global","doctor","otherHostSuccess","heartbeat","oldEmpty")
  pure val events = times.keys().union(cuts).union(blockers).union(gates).union(reads).union(preflights.keys())
    .union(answers.keys()).union(openFailures).union(Set("first","second","send","poll","checked","lateCheck","reopen",
      "disconnect","oldFailure","signedIn","installed","disabled","enabled","pause","resume",
      "clearGuard","on","due","submitRetry","emptyUsed",empty,"released","retry","senderLeft","senderAck","oldSender","newModel",
      "legacyOffline","legacyAuth","legacyRetry","secondLeft","secondAck"))
  pure def advance(s: Runtime,e: str): Runtime =
    if (times.keys().contains(e)) resumeSpent({ ...s, now: s.now+times.get(e) })
    else if (e == "legacyOffline" and not(s.live or s.spent) and s.pause.kind == "") condition(s,"",-1)
    else if (e == "legacyAuth" and authPending(s)) revise({ ...s, pause: { ...s.pause, due: -1 } })
    else if (e == "legacyRetry" and not(s.live or s.sid or work(s)) and s.code == "")
      condition(s,"agy_disconnected",s.now+5000)
    else if (e == "due" and s.pause.due > s.now) resumeSpent({ ...s, now: s.pause.due })
    else if (e == "oldFailure") finishOpen(s,s.opening-1,"loginOpen")
    else if (s.opening != 0 and (openFailures.contains(e) or cuts.contains(e) or e == "disconnect"))
      finishOpen(s,s.opening,e)
    else if (cuts.contains(e)) revise({ ...s, live: s.live and e != "reboot" })
    else if (blockers.contains(e)) revise({ ...s, current: false, notice: "", secondNotice: "" })
    else if (e == "disabled" or e == "enabled") revise({ ...s, enabled: e == "enabled",
      revoked: s.revoked or (e == "disabled" and sending(s)) })
    else if (e == "pause" or e == "resume") revise({ ...s, paused: e == "pause" })
    else if (e == "clearGuard") revise({ ...s, guard: "" })
    else if (gates.contains(e)) revise({ ...s, guard: e })
    else if (e == "senderLeft") { ...s, senderCurrent: false, notice: "" }
    else if (e == "senderAck" and s.notice == "pending" and s.senderCurrent) { ...s, notice: "submitted" }
    else if (e == "secondLeft") { ...s, secondCurrent: false, secondNotice: "" }
    else if (e == "secondAck" and s.secondNotice == "pending" and s.secondCurrent) { ...s, secondNotice: "submitted" }
    else if (e == "first" and s.first == "" and s.current) { ...s, first: "accepted" }
    else if (e == "second" and s.first != "" and s.second == "" and s.current) { ...s, second: "accepted" }
    else if (e == "send") send(s)
    else if (answers.keys().contains(e)) settle(s,e)
    else if (e == "poll") poll(s)
    else if (e == "checked" or e == "lateCheck") checked(s,if (e == "checked") s.epoch else s.epoch-1)
    else if (e == "reopen") reopen(s)
    else if (e == "disconnect") revise({ ...s, live: false })
    else if (e == "signedIn") { ...s, auth: true }
    else if (e == "installed") { ...s, binary: true }
    else if (e == "released" and not(authPending(s))) resumeSpent(revise({ ...s, pause: { ...s.pause, released: true } }))
    else if (not(active(s))) s

    else if (Set("retry","on").contains(e) and incident(s))
      healthy({ ...s, spent: false })
    else if ((e == "newModel" or e == "on" and s.sid) and s.pause.kind != "" and s.code == s.failure and
      s.failure != unavailable and not(authPending(s))) healthy(s)

    else if (e == "submitRetry" and eligible(s) and s.binary and s.auth and
        not(s.live or s.sid or s.spent or waiting(s) or authPending(s)) and s.code == "")
      revise({ ...s, opening: s.epoch+1, spent: true })

    else if (e == "emptyUsed" and not(s.live or s.sid))
      resumeSpent({ ...s, spent: true })
    else if (preflights.keys().contains(e)) preflight(s,e)

    else if (not(s.live) and (eligible(s) or s.probe >= 0)) {
      if (openFailures.contains(e) and (s.binary or e == unavailable or e == "configuredMissing")) openFailure(s,e)


      else if (e == empty and eligible(s) and not(s.sid or waiting(s) or authPending(s)) and s.binary)
        healthy({ ...s, spent: true })
      else s
    }
    else s

  pure def path(s: Runtime, es: List[str]): Runtime = es.foldl(s,(a,e) => advance(a,e))
  pure def retryLine(s: Runtime): bool =
    not(userFaults.contains(s.code) or authPending(s)) and (s.sid or work(s)) and
    (s.retryAt > s.now or waiting(s) and s.pause.due > s.now) and not(sending(s))
  pure def problem(s: Runtime): str =
    if (not(s.current and s.enabled) or sending(s) or s.opening != 0 or s.guard == "native") ""
    else if (userFaults.contains(s.code)) s.code
    else if (s.code == empty) empty
    else if (authPending(s)) login
    else if (s.preflight != "" and work(s)) s.code
    else if (s.failure == refused and s.now-s.failedAt < quiet and s.live and s.code == refused) refused
    else if (waiting(s) and s.pause.at == s.failedAt) s.failure
    else if (retryLine(s)) s.code else ""
  type View = {
    status: str, code: str, problem: str, owner: str, visible: bool, retry: bool, incident: bool,
    first: str, second: str, notice: str, secondNotice: str, prompts: int, checks: int, since: int, phase: str,
    spent: bool, probe: str
  }
  pure def project(s: Runtime): View = {
    val p = problem(s)
    val since = if (p == login) s.pause.authSince else if (p == refused) s.failedAt else s.since
    val user = userFaults.contains(p) or p == empty and not(incident(s)) or
      p == login and s.pause.needsLogin and s.now-since >= quiet or
      p != login and p != empty and waiting(s) and s.pause.due < 0
    val auto = p != "" and not(user)
    val visible = p != "" and (user or p == refused or s.now-since >= quiet or
      retryLine(s) and s.pause.due-s.now >= quiet)
    { status: status(s), code: s.code, problem: p, owner: if (user and p != "") "user" else if (auto) "auto" else "",
      visible: visible, retry: p != "" and retryLine(s) and p != empty, incident: incident(s), first: s.first,
      second: s.second, notice: s.notice, secondNotice: s.secondNotice, prompts: s.prompts, checks: s.checks,
      since: since, phase: s.phase, spent: s.spent,
      probe: if (s.probe < 0) "" else if (authPending(s)) "auth" else "entry" }
  }
  pure def legal(s: Runtime,e: str): bool = {
    val t = advance(s,e)
    val p = project(t)
    and {
      (t.live and active(t)) implies p.status != "offline",
      (s.code != t.code and t.code != "") implies t.since == t.now,
      (s.first == "refused" or s.first == "unknown" or s.first == "contextObserved") implies t.first == s.first,
      (t.prompts > s.prompts) implies (e == "send" and work(s) and eligible(s) and not(waiting(s) or authPending(s))),
      (t.checks > s.checks) implies (e == "poll" and eligible(s) and not(waiting(s)) and t.prompts == s.prompts),
      (p.retry) implies ((work(t) or t.sid) and (t.retryAt > t.now or t.pause.due > t.now)),
      (p.status == "offline" and p.code == "") implies p.problem == "",
      (p.problem == refused) implies (t.now-t.failedAt < quiet and not(waiting(t))),
      (t.code == unresolved and idle(t)) implies (p.visible and p.owner == "user"),
      (not(t.binary or t.live) and t.failure == unavailable and idle(t)) implies
        (p.problem == unavailable and p.owner == "user" and p.visible),
      (s.spent and not(t.spent)) implies
        (Set("retry","on").contains(e) and incident(s) and s.code == empty and s.failure != unavailable),
      t.spent implies (not(t.live or t.sid) and t.prompts == 0),
      (t.opening != 0) implies (t.spent and not(p.incident) and t.probe == -1),
      (s.opening != 0 and openFailures.contains(e)) implies (t.opening == 0 and t.spent),
      (authPending(s) and not(authPending(t))) implies (Set("checked","reopen").contains(e) and s.auth and s.binary),
      (authPending(t) and t.spent) implies not(p.incident),
      p.incident implies (p.problem == empty and t.auth and not(advance(t,"retry").spent)),
      (t.notice != "") implies (t.current and t.senderCurrent),
      (t.secondNotice != "") implies (t.current and t.secondCurrent),
      (s.second == "refused" or s.second == "unknown" or s.second == "contextObserved") implies t.second == s.second,
      (s.failure == unavailable and not(s.binary) and Set("newModel","on","retry").contains(e)) implies
        (t.failure == unavailable and t.prompts == s.prompts),
      (reads.contains(e) or e == "lateCheck" or e == "oldSender" or e == "oldFailure") implies t == s,
    }
  }
  pure val authTurn = path(ready,["first","send","loginTurn"])
  pure val authOpen = path(ready,["disconnect","loginOpen"])
  pure val refusal = path(ready,["first","send","refuse"])
  pure val missing = advance(cold,unavailable)
  pure val priorPause = advance(cold,"providerOpen")
  pure val stale = condition({ ...refusal, live: false },"",-1)
  pure val legacy = { ...authTurn, pause: { ...authTurn.pause, due: -1 } }
  pure val queued = advance(ready,"first")
  pure val submitted = path(cold,["first","submitRetry","emptyUsed"])
  pure val attempts = answers.keys().map(e => path(ready,["first","send",e]))
  pure val samples = attempts.union(preflights.keys().map(e => advance(queued,e))).union(Set(ready,cold,
    authOpen,legacy,missing,stale,queued,advance(queued,"send"),advance(authTurn,"due"),
    path(authTurn,["due","poll"]),path(authTurn,["due","poll","signedIn"]),path(authOpen,["due","poll","restart"]),
    path(missing,["due","emptyUsed"]),path(missing,["emptyUsed"]),path(cold,[unresolved]),
    path(priorPause,["emptyUsed","due"]),path(priorPause,["emptyUsed","released"]),
    advance(cold,"emptyUsed"),submitted,advance(submitted,"pause"),advance(submitted,"disabled"),
    path(cold,["first","loginOpen","emptyUsed","due",unresolved]),
    path(ready,["first","send","permission","second"]),advance(refusal,"quiet"),advance(authTurn,"disabled")))


  pure def rank(s: Runtime): int =
    if (not(authPending(s))) 0 else if (s.pause.due < 0) 4 else if (waiting(s)) 3
    else if (s.probe < 0) 2 else 1
  pure def progress(s: Runtime): bool = {
    val moves = Set("due","poll","checked","reopen").map(e => advance(s,e)).exclude(Set(s))
    rank(s) == 0 or (moves.size() > 0 and moves.forall(t => rank(t) < rank(s) and
      t.prompts == s.prompts and t.first == s.first))
  }
  var book: Runtime
  var event: str
  var state: View
  action init(host: str, live: bool): bool = all {
    book' = initial(host,live), state' = project(initial(host,live)),
    event' = if (live) (if (host == "claude") "claudeLive" else "codexLive")
      else if (host == "claude") "claudeCold" else "codexCold"
  }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }
  run safetyTest = init("codex",true).expect(samples.forall(s => events.forall(e => legal(s,e))))
  run loginTest = init("codex",true).expect(Set(authTurn,authOpen,legacy,advance(cold,"loginOpen")).forall(s =>
    cuts.forall(c => {
      val good = path(s,[c,"signedIn"])
      val due = path(good,["poll","due"])
      val wait = advance(due,"poll")
      val done = advance(wait,"checked")
      and {
        progress(good) and progress(due) and progress(wait),
        authPending(due) and status(due) == "held",
        not(authPending(done)) and done.failure == "" and done.first == s.first and done.prompts == s.prompts,
        status(done) == (if (s.sid) "ready" else "offline"),
      }
    })))
  run cadenceTest = init("codex",true).expect(Set(authTurn,path(ready,["first","send","temporaryAuth"])).forall(s => {
    val retries = 1.to(5).fold(s,(a,_) => path(a,["due","poll","checked"]))
    val needed = s.pause.needsLogin
    retries.pause.attempts == 6 and retries.pause.authSince == s.pause.authSince and
      retries.pause.due-retries.now == (if (needed) 900000 else 300000) and
      project(retries).owner == (if (needed) "user" else "auto") and retries.prompts == 1
  }))
  run staleProbeTest = init("codex",true).expect(gates.union(blockers).union(cuts).union(Set("pause","disabled")).forall(e => {
    val checkedLate = path(authTurn,["signedIn","due","poll",e,"checked","lateCheck"])
    authPending(checkedLate) and checkedLate.probe == -1 and checkedLate.checks == 1
  }))
  run refusalTest = init("claude",true).expect(Set("codex","claude").forall(h =>
    Set("refuse","proofRefusal").forall(e => cuts.forall(c => {
      val failed = path(initial(h,true),["first","send",e,"before"])
      val expired = path(failed,[c,"clockBack","ms"])
      val later = path(expired,["second","reopen","send","success"])
      project(failed).problem == refused and project(expired).problem == "" and failed.notice == "pending" and
        later.prompts == 2 and later.first == failed.first and later.second == "contextObserved"
    }))))
  run noticeTest = init("claude",true).expect(answers.keys().forall(e => {
    val sent = advance(queued,"send")
    val obsolete = path(sent,["senderLeft",e,"senderAck"])
    val late = path(sent,[e,"senderLeft","oldSender"])
    val revoked = path(sent,["disabled","enabled",e])
    obsolete.notice == "" and late.notice == "" and obsolete.first == late.first and
      revoked.first == late.first and revoked.notice == "" and revoked.pause == clear and revoked.failure == ""
  }))
  run onsetTest = init("claude",true).expect(preflights.keys().forall(a => preflights.keys().forall(b => {
    val pair = path(queued,[a,"quiet","poll",b])
    pair.live and pair.prompts == 0 and pair.since == (if (a == b) 0 else quiet)
      and project(advance(pair,"fiveSec")).retry == false
  })))
  run retryClockTest = init("claude",true).expect(preflights.keys().forall(a => {
    val s = 1.to(60).fold(advance(queued,a),(t,_) => path(t,["fiveSec","poll",a]))
    val due = path(s,["fiveSec","poll"])
    val delivered = path(due,["send","success"])
    and {
      s.since == 0, project(s).visible, project(due).visible, not(project(due).retry),
      delivered.first == "contextObserved", delivered.since == -1, project(delivered).problem == "",
    }
  }))
  run secondSenderTest = init("codex",true).expect(Set("success","refuse").forall(firstResult =>
    answers.keys().forall(e => {
      val s = path(queued,["send",firstResult,"second","send"])
      val t = advance(s,e)
      val acked = path(t,["senderLeft","secondAck"])
      val absent = path(s,["secondLeft",e,"secondAck"])
      and {
        t.notice == s.notice, t.secondNotice == (if (answers.get(e) != "") "pending" else ""),
        acked.notice == "", acked.secondNotice == (if (answers.get(e) != "") "submitted" else ""),
        absent.notice == s.notice, absent.secondNotice == "", absent.second == t.second,
        legal(s,e), legal(t,"secondLeft"), legal(t,"senderLeft"),
      }
    })))
  run evidenceTest = init("claude",false).expect(Set("on","newModel","released","retry").forall(e => {
    val loginStill = path(authTurn,[e,"second","due","send","poll","checked"])
    val missingStill = path(missing,[e,"due","poll","checked"])
    val incidentStill = path(missing,["emptyUsed","due","retry"])
    and {
      authPending(loginStill), loginStill.prompts == 1, loginStill.second == "accepted",
      project(missingStill).problem == unavailable, project(incidentStill).problem == unavailable,
      not(incident(incidentStill)), incidentStill.spent, not(authPending(path(loginStill,["signedIn","due","poll","checked"]))),
    }
  }))
  run incidentTest = init("claude",false).expect(Set(["providerOpen","emptyUsed"],["emptyUsed","providerOpen"],
      ["submitRetry","emptyUsed","providerOpen"]).forall(sequence => {
    val waitingForService = path(cold,["first"].concat(sequence).append("restart"))
    val activePause = project(waitingForService)
    and {
      activePause.problem == "agy_provider_error", activePause.owner == "auto", activePause.retry,
      not(activePause.visible or activePause.incident), not(incident(advance(waitingForService,"clockBack"))),
      Set("due","released","minute").forall(e => {
        val s = advance(waitingForService,e)
        incident(s) and project(s).problem == empty and gates.union(blockers).forall(g => not(incident(advance(s,g))))
      }),
    }
  }))
  run openingJobTest = init("claude",false).expect({
    val readOnly = path(cold,["first","emptyUsed","poll","retry","on"])
    val pending = path(submitted,["retry","on","poll",empty,"quiet","emptyUsed"])
    and {
      readOnly.spent, not(incident(readOnly)), incident(advance(readOnly,empty)),
      pending.opening != 0, pending.spent, status(pending) == "busy", problem(pending) == "",
      not(incident(pending)), pending.prompts == 0, pending.checks == 0, pending.first == "accepted",
      authPending(advance(pending,"loginOpen")), waiting(advance(pending,"providerOpen")),
      cuts.union(Set("disconnect")).forall(e => {
        val lost = path(pending,[e,"emptyUsed","oldEmpty","retry","on"])
        lost.opening == 0 and not(incident(lost)) and lost.spent and problem(lost) == unresolved and incident(advance(lost,empty))
      }),
    }
  })
  run openingAuthorityTest = init("claude",false).expect(openFailures.forall(e => {
    val completed = advance(submitted,e)
    val pauseFirst = path(submitted,["pause",e])
    val disabledFirst = path(submitted,["disabled",e])
    val resumed = advance(pauseFirst,"resume")
    val reenabled = advance(disabledFirst,"enabled")
    and {
      Set(pauseFirst,disabledFirst).forall(s => {
        val waitingForUser = path(s,["due","retry","on","poll","checked",empty,"submitRetry"])
        s.opening == 0 and waitingForUser.spent and waitingForUser.checks == 0 and
          waitingForUser.prompts == 0 and not(incident(waitingForUser)) and waitingForUser.first == "accepted"
      }),
      pauseFirst == advance(completed,"pause"),
      resumed == path(submitted,["pause","resume",e]),
      resumed == path(submitted,["disabled","enabled",e]),
      resumed == path(submitted,[e,"disabled","enabled"]),
      status(disabledFirst) == "disabled", disabledFirst.failure == "", problem(reenabled) == unresolved,
      not(incident(reenabled)), incident(advance(reenabled,empty)),
      blockers.forall(b => {
        val lost = advance(submitted,b)
        advance(lost,e) == { ...lost, opening: 0 }
      }),
    }
  }))
  run openingGenerationTest = init("claude",false).expect({
    val closed = path(submitted,["restart",empty,"retry"])
    val newer = path(closed,["submitRetry","pause","resume"])
    val settled = advance(newer,"providerOpen")
    and {
      newer.opening > submitted.opening, newer.opening < newer.epoch, advance(newer,"oldFailure") == newer,
      openFailures.union(cuts).union(Set("disconnect")).forall(e =>
        Set(closed,newer,settled).forall(s => finishOpen(s,submitted.opening,e) == s) and
        finishOpen(settled,newer.opening,e) == settled),
      finishOpen(newer,newer.opening,"providerOpen") == settled, settled.opening == 0, waiting(settled),
      incident(advance(settled,"due")),
    }
  })
  run missingWhileSpentTest = init("claude",false).expect(cuts.forall(c => {
    val original = path(missing,["emptyUsed","due"])
    val retry = path(original,["retry","on","poll","checked",c,"due","poll"])
    val installed = advance(retry,"installed")
    val verified = advance(installed,"checked")
    and {
      Set(original,retry,installed).forall(s => project(s).problem == unavailable and project(s).owner == "user"
        and project(s).visible and not(project(s).incident) and s.spent and s.prompts == 0),
      retry.checks == 2, project(retry).probe == "entry", verified.checks == retry.checks, verified.spent, verified.prompts == 0,
      project(verified).problem == empty, incident(verified), not(advance(verified,"retry").spent),
      events.forall(e => legal(original,e) and legal(installed,e) and legal(verified,e)),
    }
  }))
  run exhaustedAfterCheckTest = init("claude",false).expect(userFaults.exclude(Set(unavailable)).forall(f =>
    cuts.forall(c => {
      val blocked = path(cold,["first",f,"emptyUsed",c,"oldEmpty","poll","retry","on"])
      val observed = advance(blocked,empty)
      and {
        blocked.code == f, blocked.spent, not(incident(blocked)), blocked.first == "accepted",
        Set(observed,path(cold,["first",f,c,empty])).forall(s =>
          s.code == empty and s.spent and incident(s) and s.failure == "" and s.first == "accepted"
          and Set("retry","on").forall(e => not(advance(s,e).spent))),
        gates.union(blockers).forall(e => not(incident(path(blocked,[e,empty])))),
        events.forall(e => legal(blocked,e) and legal(observed,e)),
      }
    })))
  pure val loginFailures = Set(["loginOpen","emptyUsed"],["emptyUsed","loginOpen"],["submitRetry","emptyUsed","loginOpen"])
  run rejectedRetryTest = init("claude",false).expect(cuts.forall(c =>
    loginFailures.forall(sequence => {
      val denied = path(cold,["first"].concat(sequence).append(c))
      val still = path(denied,["due",empty,"on","retry","poll","checked"])
      val checking = path(still,["signedIn","due","poll","lateCheck"])
      val readyForRetry = advance(checking,"checked")
      val lostEntry = path(denied,["configuredMissing","installed","due","poll"])
      and {
        Set(denied,still,checking,lostEntry).forall(s => authPending(s) and s.spent and not(incident(s))),
        project(denied).problem == login, project(still).problem == login, project(checking).probe == "auth",
        authPending(advance(lostEntry,"checked")), project(lostEntry).problem == unavailable,
        incident(readyForRetry), readyForRetry.checks == 2, readyForRetry.spent, readyForRetry.prompts == 0,
        readyForRetry.first == "accepted", not(advance(readyForRetry,"retry").spent),
        events.forall(e => legal(denied,e) and legal(checking,e) and legal(readyForRetry,e)),
      }
    })))
  run authenticationBarrierTest = init("codex",false).expect(loginFailures.forall(sequence =>
    userFaults.union(Set("providerOpen")).forall(f => {
      val denied = path(cold,["first"].concat(sequence).append("due"))
      val blocked = advance(denied,f)
      val resumed = path(blocked,["restart","installed","due",empty,"retry","on","poll","lateCheck"])
      val rejected = advance(resumed,"checked")
      val verified = path(rejected,["signedIn","due","poll","checked"])
      and {
        userFaults.contains(f) implies (project(blocked).problem == f and project(blocked).owner == "user"),
        Set(blocked,resumed,rejected).forall(s => authPending(s) and s.pause.authSince == denied.pause.authSince and
          s.spent and not(incident(s)) and s.first == "accepted" and s.prompts == 0),
        resumed.checks == 1, project(resumed).probe == "auth", project(rejected).problem == login,
        verified.checks == 2, incident(verified), not(advance(verified,"retry").spent),
      }
    })))
  run pauseTest = init("codex",true).expect(Set("permission","spend","modelMissing","quota","provider").forall(e => {
    val stuck = path(ready,["first","send",e,"second","send","otherHostSuccess"])
    val open = path(stuck,["newModel","send","success"])
    waiting(stuck) and stuck.first == "unknown" and stuck.second == "accepted" and open.second == "contextObserved"
      and open.first == stuck.first and open.prompts == 2
  }))


  run counterexampleTest = init("codex",true).expect({
    val logged = path(authTurn,["signedIn","due","disconnect"])
    val absentCli = advance(missing,"due")
    val spent = path(priorPause,["due","emptyUsed"])
    val oldFault = path(queued,["render","quiet"])
    val changed = advance(oldFault,"prepareProfile")
    and {
      logged.phase != "open" and authPending(logged) and not(authPending(advance(logged,"reopen"))),
      absentCli.pause.kind != "" and not(waiting(absentCli)) and project(absentCli).visible,
      stale.failure != "" and project(stale).problem == "",
      oldFault.since != changed.since and not(project(changed).visible),
      spent.pause.kind != "" and incident(spent),
      advance(refusal,"quiet").failure == refused and project(advance(refusal,"quiet")).problem == "",
    }
  })
  run cancelledReplayTest = init("codex",true).then(take("first")).then(take("send")).then(take("cancel"))
    .expect(state.first == "unknown" and state.notice == "pending" and state.phase == "")
    .then(take("senderAck")).then(take("second")).then(take("send")).then(take("noOutput"))
    .expect(state.second == "unknown" and state.secondNotice == "" and state.problem == "")
  run turnLoginReplayTest = init("codex",true).then(take("first")).then(take("send")).then(take("loginTurn"))
    .then(take("minute")).then(take("poll")).then(take("checked")).then(take("quiet"))
    .expect(state.owner == "user").then(take("signedIn")).then(take("poll")).then(take("checked"))
    .expect(state.status == "ready" and state.prompts == 1 and state.first == "unknown" and state.problem == "")
  run openLoginReplayTest = init("claude",true).then(take("disconnect")).then(take("loginOpen")).then(take("upgrade"))
    .then(take("signedIn")).then(take("due")).then(take("poll")).then(take("checked"))
    .expect(state.status == "ready" and state.prompts == 0 and state.checks == 1)
  run temporaryReplayTest = init("codex",true).then(take("first")).then(take("send")).then(take("temporaryAuth"))
    .then(take("due")).then(take("poll")).then(take("checked")).then(take("slow"))
    .expect(state.owner == "auto").then(take("signedIn")).then(take("reboot")).then(take("reopen"))
    .expect(state.status == "ready" and state.prompts == 1)
  run lateReplayTest = init("claude",true).then(take("first")).then(take("send")).then(take("loginTurn"))
    .then(take("due")).then(take("poll")).then(take("signedIn")).then(take("native")).then(take("checked"))
    .then(take("clearGuard")).then(take("handoff")).then(take("poll")).then(take("lateCheck"))
    .expect(state.status == "held").then(take("checked")).expect(state.status == "ready" and state.first == "unknown")
  run refusalReplayTest = init("codex",true).then(take("first")).then(take("send")).then(take("refuse"))
    .then(take("before")).then(take("upgrade")).expect(state.visible).then(take("ms"))
    .expect(not(state.visible) and state.notice == "pending").then(take("senderAck")).then(take("second"))
    .then(take("send")).then(take("success")).expect(state.first == "refused" and state.second == "contextObserved")
  run proofReplayTest = init("claude",true).then(take("first")).then(take("send")).then(take("proofRefusal"))
    .then(take("senderLeft")).then(take("oldSender")).then(take("quiet"))
    .expect(state.first == "contextObserved" and state.notice == "" and state.problem == "")
  run missingReplayTest = init("claude",false).then(take("agy_unavailable")).then(take("minute")).then(take("poll"))
    .then(take("checked")).then(take("due")).then(take("global")).expect(state.owner == "user")
    .then(take("installed")).then(take("poll")).then(take("checked")).expect(state.problem == "" and state.prompts == 0)
  run configuredReplayTest = init("codex",false).then(take("configuredMissing")).then(take("due"))
    .expect(state.visible and not(state.retry)).then(take("installed")).then(take("poll")).then(take("checked"))
    .expect(state.problem == "" and state.status == "offline")
  run prepReplayTest = init("claude",true).then(take("first")).then(take("selectLaunch"))
    .then(take("fiveSec")).then(take("prepareProfile")).then(take("fiveSec")).then(take("render"))
    .then(take("quiet")).expect(state.status == "ready" and not(state.retry))
    .then(take("retryHeld")).then(take("fiveSec")).then(take("poll")).then(take("send")).then(take("success"))
    .expect(state.first == "contextObserved" and state.prompts == 1)
  run idleReplayTest = init("claude",true).then(take("first")).then(take("send")).then(take("refuse"))
    .then(take("disconnect")).then(take("legacyOffline")).then(take("upgrade")).then(take("quiet")).then(take("mod"))
    .expect(state.status == "offline" and state.problem == "" and not(state.retry))
  run legacyAuthReplayTest = init("claude",true).then(take("first")).then(take("send")).then(take("loginTurn"))
    .then(take("legacyAuth")).then(take("upgrade")).then(take("poll")).then(take("signedIn"))
    .then(take("due")).then(take("poll")).then(take("checked")).expect(state.status == "ready" and state.prompts == 1)
  run legacyRetryReplayTest = init("codex",false).then(take("legacyRetry")).then(take("upgrade"))
    .expect(not(state.retry)).then(take("fiveSec")).then(take("room")).then(take("poll"))
    .expect(state.problem == "" and state.code == "" and state.checks == 0)
  run historicalPauseReplayTest = init("codex",false).then(take("providerOpen")).then(take("emptyUsed"))
    .expect(not(state.incident) and state.owner == "auto" and state.problem == "agy_provider_error")
    .then(take("released")).expect(state.incident).then(take("retry"))
    .expect(not(state.incident or state.spent) and state.problem == "")
  run missingWhileSpentReplayTest = init("claude",false).then(take("agy_unavailable")).then(take("emptyUsed"))
    .then(take("due")).expect(state.problem == "agy_unavailable" and state.owner == "user" and state.visible)
    .then(take("retry")).expect(not(state.incident) and state.spent)
    .then(take("poll")).then(take("checked")).then(take("restart")).then(take("due")).then(take("poll"))
    .then(take("installed")).expect(state.problem == "agy_unavailable").then(take("checked"))
    .expect(state.problem == "agy_empty_retry_used" and state.incident and state.spent and state.prompts == 0)
    .then(take("on")).expect(not(state.spent or state.incident))
  run previousReplayTest = init("claude",false).then(take("agy_previous_unresolved")).then(take("quiet"))
    .then(take("room")).expect(state.visible and state.owner == "user" and not(state.retry))
  run previousGoneReplayTest = init("claude",false).then(take("first")).then(take("agy_previous_unresolved"))
    .then(take("emptyUsed")).then(take("restart")).then(take("oldEmpty")).expect(not(state.incident))
    .then(take(empty)).expect(state.spent and state.incident).then(take("on")).expect(not(state.spent))
  run pluginEnabledReplayTest = init("codex",false).then(take("first")).then(take("agy_plugin_disabled"))
    .then(take("emptyUsed")).then(take("on")).expect(state.problem == "agy_plugin_disabled")
    .then(take(empty)).expect(state.incident).then(take("retry")).expect(not(state.spent))
  run loginSpentReplayTest = init("claude",false).then(take("first")).then(take("loginOpen"))
    .then(take("emptyUsed")).then(take("handoff")).then(take("due")).then(take("poll"))
    .expect(state.spent and state.probe == "auth" and not(state.incident)).then(take("checked"))
    .then(take("signedIn")).then(take("due")).then(take("poll")).then(take("checked"))
    .expect(state.incident and state.spent and state.prompts == 0 and state.first == "accepted")
  run spentLoginReplayTest = init("codex",false).then(take("submitRetry")).then(take("emptyUsed"))
    .then(take("retry")).then(take("on")).expect(state.spent and not(state.incident) and state.status == "busy")
    .then(take("loginOpen"))
    .then(take("restart")).then(take("configuredMissing")).then(take("due")).then(take("on"))
    .expect(state.spent and state.problem == "agy_unavailable" and not(state.incident))
    .then(take("installed")).then(take("poll")).then(take("checked")).expect(state.problem == login)
    .then(take("signedIn")).then(take("due")).then(take("poll")).then(take("checked"))
    .expect(state.incident and state.prompts == 0 and state.spent)
  run loginBlockedReplayTest = init("claude",false).then(take("first")).then(take("loginOpen")).then(take("emptyUsed"))
    .then(take("due")).then(take(unresolved)).then(take("restart")).then(take("due")).then(take(empty))
    .then(take("retry")).expect(state.problem == unresolved and state.spent and not(state.incident))
    .then(take("poll")).then(take("checked")).expect(state.problem == login and state.checks == 1)
    .then(take("signedIn")).then(take("due")).then(take("poll")).then(take("checked"))
    .expect(state.incident and state.checks == 2 and state.prompts == 0)
  run providerSpentReplayTest = init("claude",false).then(take("first")).then(take("submitRetry"))
    .then(take("providerOpen")).then(take("emptyUsed")).then(take("restart"))
    .expect(state.owner == "auto" and state.retry and not(state.incident or state.visible))
    .then(take("minute")).expect(state.incident and state.problem == empty and not(state.retry))
  run pausedOpeningReplayTest = init("claude",false).then(take("first")).then(take("submitRetry"))
    .then(take("pause")).then(take("loginOpen")).then(take("due")).then(take("poll")).then(take("on"))
    .expect(state.status == "held" and state.problem == login and state.checks == 0 and not(state.incident))
    .then(take("resume")).then(take("poll")).then(take("checked")).expect(state.checks == 1 and not(state.incident))
    .then(take("signedIn")).then(take("due")).then(take("poll")).then(take("checked"))
    .expect(state.incident and state.checks == 2 and state.first == "accepted")
  run disabledOpeningReplayTest = init("codex",false).then(take("first")).then(take("submitRetry"))
    .then(take("disabled")).then(take("providerOpen")).then(take("retry")).then(take("poll"))
    .expect(state.status == "disabled" and state.spent and state.checks == 0)
    .then(take("enabled")).then(take("oldFailure")).expect(state.problem == unresolved and not(state.incident))
    .then(take(empty)).then(take("retry")).then(take("submitRetry")).then(take("oldFailure"))
    .expect(state.status == "busy" and state.spent and not(state.incident))
    .then(take("providerOpen")).then(take("due")).expect(state.incident and state.first == "accepted")
  run pauseReplayTest = init("codex",true).then(take("first")).then(take("send")).then(take("quota"))
    .then(take("second")).then(take("send")).then(take("otherHostSuccess")).then(take("due"))
    .then(take("send")).then(take("refuse")).expect(state.first == "unknown" and state.second == "refused" and not(state.retry))
  run terminalReplayTest = init("claude",true).then(take("first")).then(take("send")).then(take("permission"))
    .then(take("second")).then(take("send")).then(take("restart")).expect(state.second == "accepted")
    .then(take("newModel")).then(take("send")).then(take("success")).expect(state.first == "unknown" and state.prompts == 2)
  run continuousReplayTest = init("codex",true).then(take("first")).then(take("render"))
    .then(take("fiveSec")).then(take("poll")).then(take("render")).then(take("quiet")).then(take("poll"))
    .expect(state.visible and not(state.retry)).then(take("render")).expect(state.since == 0 and state.visible)
    .then(take("fiveSec")).then(take("poll")).then(take("send")).then(take("success")).expect(state.problem == "")
  run secondSenderReplayTest = init("codex",true).then(take("first")).then(take("send")).then(take("success"))
    .then(take("second")).then(take("send")).then(take("refuse")).then(take("senderLeft"))
    .expect(state.notice == "" and state.secondNotice == "pending").then(take("secondAck"))
    .expect(state.secondNotice == "submitted")
  run credentialReplayTest = init("claude",true).then(take("first")).then(take("send")).then(take("loginTurn"))
    .then(take("newModel")).then(take("on")).then(take("second")).then(take("due")).then(take("send"))
    .expect(state.prompts == 1 and state.second == "accepted").then(take("signedIn")).then(take("poll"))
    .then(take("checked")).then(take("send")).then(take("success")).expect(state.prompts == 2)
  run entryReplayTest = init("codex",false).then(take("configuredMissing")).then(take("newModel"))
    .then(take("on")).then(take("due")).then(take("poll")).then(take("checked"))
    .expect(state.problem == "agy_unavailable" and state.owner == "user")
}
