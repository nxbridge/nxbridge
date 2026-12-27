



module statusClearance {
  pure val quiet = 300000
  pure val longWait = 600000
  pure val base = 86400000
  pure val jumps = Map("ms" -> 1,"tick" -> 15000,"before" -> 299999,"five" -> quiet,
    "almostTen" -> 599999,"ten" -> longWait,"day" -> base)
  pure val cuts = Set("restart","handoff","reboot")
  pure val reads = Set("status","doctor","modRead","room","global","cli","mcp","ping","model")
  pure val changes = Set("leave","rejoin","switch","takeover","binding","endpoint","provider","promote","continuation")

  pure val windowChanges = Set("leave","rejoin","switch","takeover","binding","promote","context","continuation")
  pure val windowHolds = Set("offline","pause","disableWindow","pauseRoom")
  pure val disabled = Set("disableWindow","disableSender")
  pure val windowResumes = Map("resume" -> Set("offline","pause"),"enableWindow" -> Set("disableWindow"),
    "enableSender" -> Set("disableSender"),"resumeRoom" -> Set("pauseRoom"),
    "start" -> Set("offline"),"switch" -> Set("offline","pause"))
  type Scope = { host: str, mode: str, fork: bool, owner: str, foreground: bool, kind: str, member: int,
    session: int, binding: int, endpoint: int, runtime: int, provider: int, home: int }
  pure val daemon = { host: "codex", mode: "daemon", fork: false, owner: "user", foreground: true,
    kind: "pair", member: 1, session: 1, binding: 1, endpoint: 1, runtime: 1, provider: 1, home: 1 }
  pure val server = { ...daemon, mode: "app-server", owner: "nxbridge", foreground: false }
  pure val inbox = { ...daemon, host: "claude", mode: "claude-inbox", kind: "room" }
  pure val child = { ...inbox, mode: "child", owner: "nxbridge", foreground: false }
  pure val native = { ...child, mode: "native" }
  pure val routes = Set(daemon,{ ...daemon, mode: "embedded" },server,{ ...server, fork: true },inbox,child,native)
  pure def rotate(a: Scope, e: str): Scope =
    if (e == "leave") { ...a, kind: "", member: a.member+1 }
    else if (e == "promote" or e == "rejoin") { ...a, kind: "room", member: a.member+1 }
    else if (e == "switch") { ...a, session: a.session+1 }
    else if (e == "continuation") { ...a, session: a.session+1, binding: a.binding+1,
      endpoint: a.endpoint+1, runtime: a.runtime+1 }
    else if (e == "takeover") { ...a, foreground: true, binding: a.binding+1 }
    else if (e == "binding") { ...a, binding: a.binding+1 }
    else if (e == "endpoint") { ...a, endpoint: a.endpoint+1, runtime: a.runtime+1 }
    else if (e == "provider") { ...a, provider: a.provider+1 }
    else a
  type Stamp = { at: Scope, turn: int, revision: int, epoch: int }
  pure val none = { at: daemon, turn: -1, revision: -1, epoch: 0 }
  type Env = { now: int, at: Scope, turn: int, epoch: int, holds: Set[str], subjectDisabled: bool }
  pure def stamp(u: Env, rev: int): Stamp =
    { at: u.at, turn: u.turn, revision: rev, epoch: u.epoch }




  type Evidence = { at: Scope, turn: int, code: str, source: str, seen: int, blocking: bool, failed: bool }
  pure val noProof = { at: daemon, turn: -1, code: "", source: "", seen: -1, blocking: false, failed: false }
  type Budget = { at: Scope, requests: int, streams: int }
  pure val emptyBudget = { at: daemon, requests: 0, streams: 0 }
  type Health = { phase: str, native: str, progress: int, known: bool, revision: int, probe: Stamp,
    error: Evidence, retry: int, persisted: Budget, memory: Budget }
  pure val idle = { phase: "idle", native: "idle", progress: -1, known: true, revision: 1, probe: none,
    error: noProof, retry: -1, persisted: emptyBudget, memory: emptyBudget }
  pure def suspended(u: Env): bool = u.holds.contains("pause") or u.holds.contains("offline")
  pure def healthTicket(u: Env, h: Health): Stamp = stamp(u,h.revision)
  pure def current(u: Env, h: Health): bool = {
    val f = h.error
    and {
      f.source == "provider", f.at == u.at, f.turn == u.turn, f.seen >= h.progress, f.seen <= u.now,
      if (f.failed) h.phase == "failed" else f.blocking and h.phase == "retry",
    }
  }
  pure def login(u: Env, h: Health): str =
    if (u.at.kind == "" or suspended(u) or not(current(u,h))) ""
    else if (h.error.code == "403") "account"
    else if (Set("401","authentication_failed").contains(h.error.code)) "login"
    else ""
  pure def highBudget(u: Env, h: Health): bool = {
    val v = if (h.memory == emptyBudget) h.persisted else h.memory

    u.at.host == "codex" and u.at.kind != "" and v.at.home == u.at.home and v.at.endpoint == u.at.endpoint and
      v.at.provider == u.at.provider and (v.requests >= 20 or v.streams >= 20)
  }
  pure def healthRow(u: Env, h: Health): str = {
    val auth = login(u,h)
    if (suspended(u) or u.at.kind == "") ""
    else if (auth != "") auth
    else if (h.phase == "failed") "failed"
    else if (h.phase == "retry") {
      if (h.retry >= 0 and u.now-h.retry >= quiet) "retry" else ""
    }
    else if (h.phase == "running" and h.progress >= 0 and u.now-h.progress >= longWait) {
      if (h.known) "silent" else "progressUnobserved"
    }
    else ""
  }
  pure def cleared(h: Health): Health =
    { ...idle, revision: h.revision+1, persisted: h.persisted, memory: h.memory }
  pure def refresh(u: Env, h: Health, e: str): Health = {
    val same = h.probe == healthTicket(u,h) and not(suspended(u)) and u.at.kind != ""
    val retire = { ...h, probe: none }

    if (not(same)) retire
    else if (e == "idleProof" and h.native == "idle") cleared(h)
    else if (e == "progressProof" and h.native == "running")
      { ...retire, revision: h.revision+1, known: true, progress: u.now, retry: -1, error: noProof, phase: "running" }
    else if (e == "unreadable") { ...retire, known: false }
    else retire
  }
  pure val errors = Set("401","403","authentication_failed","503","tool401","noise403","old401",
    "late403","requestSucceeded","terminal401","terminal403","failed","foreign401")
  pure def rejected(u: Env, h: Health, e: str): Health = {
    val failed = Set("terminal401","terminal403","failed").contains(e)
    val source = if (e == "tool401") "tool" else if (e == "noise403") "console" else "provider"
    val status = if (Set("terminal403","late403","noise403").contains(e)) "403"
      else if (Set("old401","foreign401","terminal401","tool401","requestSucceeded").contains(e)) "401" else e
    val f = { at: if (e == "foreign401") rotate(u.at,"endpoint") else u.at,
      turn: if (e == "old401") u.turn-1 else u.turn, code: status, source: source,
      seen: if (e == "late403") h.progress-1 else u.now, blocking: e != "requestSucceeded", failed: failed }

    if (source != "provider" or f.turn != u.turn or f.at != u.at or f.seen < h.progress) h
    else if (not(f.blocking)) { ...h, error: f, phase: "running", progress: u.now, retry: -1, revision: h.revision+1 }

    else { ...h, error: f, phase: if (failed) "failed" else "retry", revision: h.revision+1,
      retry: if (failed) -1 else if (h.retry >= 0) h.retry else u.now }
  }
  pure val probes = Set("idleProof","progressProof","unreadable","heartbeat","wrongProof")
  pure val healthEvents = errors.union(probes).union(Set("start","end","lostStop","observe","progress",
    "highRequests","highStreams","defaults","pause","resume","offline","legacyBudget"))
  pure def updateHealth(u: Env, h: Health, e: str): Health =
    if (changes.contains(e)) cleared(h)
    else if (cuts.contains(e)) { ...h, memory: emptyBudget }
    else if (Set("pause","offline","resume").contains(e)) { ...h, revision: h.revision+1 }
    else if (Set("highRequests","highStreams","defaults","legacyBudget").contains(e)) {
      val v = { at: u.at, requests: if (e == "highRequests" or e == "legacyBudget") 20 else 4,
        streams: if (e == "highStreams") 20 else 5 }
      { ...h, persisted: v, memory: if (e == "legacyBudget") emptyBudget else v }
    }
    else if (e == "start" or e == "progress")
      { ...cleared(h), phase: "running", native: "running", progress: u.now }
    else if (e == "end") cleared(h)
    else if (e == "lostStop") { ...h, native: "idle" }
    else if (e == "observe" and not(suspended(u)) and u.at.kind != "" and Set("running","retry").contains(h.phase))
      { ...h, probe: healthTicket(u,h) }
    else if (probes.contains(e)) refresh(u,h,e)
    else if (errors.contains(e) and Set("running","retry").contains(h.phase)) rejected(u,h,e)
    else h



  type Guard = { role: bool, fact: str, observed: bool, scoped: bool, budget: str, since: int,
    gated: bool, started: int, revision: int, scheduled: Stamp }
  pure val emptyGuard = { role: true, fact: "", observed: false, scoped: true, budget: "can",
    since: -1, gated: false, started: -1, revision: 1, scheduled: none }
  pure def owes(g: Guard): bool = g.fact == "complete" and not(g.observed)
  pure def background(u: Env): bool =
    u.at.kind == "pair" and u.at.owner == "nxbridge" and not(u.at.foreground)
  pure def applicable(u: Env, g: Guard): bool =
    g.role and background(u) and owes(g)


  pure def needsCheck(u: Env, g: Guard): bool = u.at.host == "codex" and background(u) and owes(g)

  pure def checking(u: Env, g: Guard): bool = needsCheck(u,g) and g.gated
  pure def startup(u: Env, g: Guard): bool = g.role and checking(u,g)

  pure def canScan(u: Env, g: Guard): bool = g.role and needsCheck(u,g) and (g.gated or not(g.scoped))
  pure def guardCause(u: Env, g: Guard): str =
    if (not(applicable(u,g))) ""
    else if (not(g.scoped)) "scope"
    else if (g.budget == "unknown") "budget"
    else if (g.budget == "exhausted") "limited" else "pending"
  pure def completion(u: Env, g: Guard): str = {
    val cause = guardCause(u,g)
    if (cause == "") ""

    else if (cause == "limited") "limited"
    else if (startup(u,g)) {
      if (g.started >= 0 and u.now-g.started >= quiet) "completion_pending" else ""
    }
    else if (g.since < 0 or u.now-g.since < quiet) ""
    else if (cause == "pending") "pending" else "unavailable"
  }
  pure val budgets = Map("limited" -> "exhausted","budgetUnknown" -> "unknown","budgetRestored" -> "can")
  pure val guardEvents = budgets.keys().union(Set("complete","reported","observed","mismatch","noRole","role",
    "patrol","scan","verified","scanFailed","oldCheck"))
  pure def guardFact(u: Env, g: Guard, e: str): Guard =
    if (g.role and (e == "complete" and g.fact == "" or e == "reported")) { ...g, fact: e }
    else if (e == "observed" and owes(g)) { ...g, observed: true }
    else if (e == "mismatch") { ...g, scoped: false }
    else if (e == "noRole" or e == "role") { ...g, role: e == "role" }
    else if (budgets.keys().contains(e)) { ...g, budget: budgets.get(e) }
    else if (e == "verified" and g.scheduled == stamp(u,g.revision) and canScan(u,g))
      { ...g, scoped: true, gated: false, started: -1 }
    else g

  pure def sameTurnScope(a: Scope, b: Scope): bool =
    a.session == b.session and a.endpoint == b.endpoint and a.binding == b.binding and a.runtime == b.runtime
  pure def updateGuard(previous: Env, u: Env, g: Guard, e: str): Guard = {

    if (e == "start") { ...emptyGuard, role: g.role, budget: g.budget, revision: g.revision+1 }
    else if (Set("leave","rejoin","switch","takeover","promote","continuation").contains(e))
      { ...emptyGuard, revision: g.revision+1 }
    else if (cuts.contains(e)) { ...g, scheduled: none, gated: needsCheck(u,g),
      started: if (needsCheck(u,g) and g.role) u.now else -1 }
    else if (e == "oldCheck" and not(owes(g)) and u.at.host == "codex") { ...g, started: u.now }
    else if (e == "patrol" and not(needsCheck(u,g))) { ...g, gated: false, started: -1, scheduled: none }
    else if (e == "scan" and canScan(u,g)) { ...g, scheduled: stamp(u,g.revision) }
    else if (e == "scanFailed") { ...g, scheduled: none }
    else {
      val moved = not(sameTurnScope(previous.at,u.at))
      val t = guardFact(u,g,if (owes(g) and moved) "mismatch" else e)
      val cause = guardCause(u,t)

      if (t == g and not(moved or changes.contains(e))) g else { ...t, revision: g.revision+1, scheduled: none,
        gated: checking(u,t),
        started: if (not(checking(u,t)) or moved and not(t.role)) -1
          else if (t.role and (moved or t.started < 0)) u.now else t.started,
        since: if (cause == "") -1 else if (moved or cause != guardCause(previous,g)) u.now else g.since }
    }
  }





  type Question = { id: int, at: Scope, sender: int, target: int, phase: str, replaces: bool,
    replacementId: int, expires: int, returned: bool, late: bool, lease: bool }
  type Queue = { sender: int, target: int, serial: int, items: Set[Question], presentable: bool }
  pure val noQueue = { sender: 1, target: 1, serial: 0, items: Set(), presentable: true }
  pure def sameWindow(a: Scope, b: Scope): bool =
    a.kind == b.kind and a.member == b.member and a.session == b.session and a.binding == b.binding
  pure def outstanding(u: Env, f: Question): bool =
    f.phase == "expired" and not(f.late) and f.replacementId == 0 and f.expires >= 0 and f.expires <= u.now


  pure def sameSender(u: Env, q: Queue, f: Question): bool =
    f.sender == q.sender and u.at.kind != "" and f.at.kind == u.at.kind and
      f.at.member == u.at.member
  pure def sameRecipient(u: Env, q: Queue, f: Question): bool =
    f.target == q.target and sameWindow(f.at,u.at)
  pure def author(u: Env, q: Queue, f: Question): bool =
    sameSender(u,q,f) and not(u.holds.contains("pauseRoom") or u.holds.contains("disableSender")) and
      (u.at.kind == "pair" or sameRecipient(u,q,f))
  pure def canWithdraw(u: Env, q: Queue, f: Question): bool = outstanding(u,f) and author(u,q,f)

  pure def answerWindow(u: Env, q: Queue, f: Question): bool =
    sameSender(u,q,f) and sameRecipient(u,q,f) and
      f.at.endpoint == u.at.endpoint and u.at.owner == "user"
  pure def currentQuestion(u: Env, q: Queue, f: Question): bool =
    outstanding(u,f) and answerWindow(u,q,f) and u.holds == Set()
  pure def canSettle(u: Env, q: Queue, f: Question): bool = {

    val holds = u.holds.exclude(Set("disableSender"))
    f.lease and answerWindow(u,q,f) and (holds == Set() or u.at.kind == "room" and holds == Set("pauseRoom"))
  }
  pure def recent(u: Env, q: Queue, f: Question): bool =
    currentQuestion(u,q,f) and f.replaces and u.now-f.expires >= quiet and u.now-f.expires < longWait
  pure def visibleQuestions(u: Env, q: Queue): Set[int] =
    q.items.filter(f => recent(u,q,f)).map(f => f.id)
  pure val answers = Set("lateAnswer","priorAnswer","firstAnswer")
  pure val sweepEvents = Set("timeout","lateScan","returned","askAgain","withdraw","priorWithdraw",
    "original","replacement","pauseRoom","resumeRoom")
  pure val questionEvents = answers.union(sweepEvents).union(Set("answerInTime",
    "releaseForm","otherSender","otherWindow","oldExpired","destinationHeld","destinationReady"))

  pure def canReplace(u: Env, q: Queue): bool =
    q.presentable and q.items.exists(f => f.id == q.serial and currentQuestion(u,q,f) and f.returned and not(f.replaces))


  pure def recordLate(u: Env, q: Queue, id: int): Queue = {
    val accepted = q.items.filter(f => f.id == id and not(f.late) and canSettle(u,q,f) and
      f.expires <= u.now and Set("active","expired","withdrawn").contains(f.phase))
    val linked = accepted.map(f => f.replacementId)
    { ...q, items: q.items.map(f =>
      if (accepted.contains(f)) { ...f, late: true, phase: if (f.phase == "active") "expired" else f.phase }
      else if (not(linked.contains(f.id)) or f.late) f
      else if (f.phase == "active") { ...f, phase: "cancelled", lease: false }
      else if (f.phase == "expired") { ...f, phase: "withdrawn" }
      else f) }
  }
  pure def withdraw(u: Env, q: Queue, id: int): Queue = {

    val targets = q.items.filter(f => f.id == id and author(u,q,f) and f.phase == "expired" and not(f.late))
      .map(f => if (f.replacementId != 0) f.replacementId else f.id)
    { ...q, items: q.items.map(f =>
      if (targets.contains(f.id) and outstanding(u,f)) { ...f, phase: "withdrawn" } else f) }
  }
  pure def sweep(u: Env, q: Queue, f: Question): Question = {


    val lost = f.at.kind == "room" and (not(sameSender(u,q,f)) or not(sameRecipient(u,q,f)) or u.at.owner != "user")
    val invalidPair = f.at.kind == "pair" and
      (u.holds.contains("pauseRoom") or f.at.kind != u.at.kind or f.at.member != u.at.member)
    if (f.phase != "active") f
    else if (lost) { ...f, phase: "cancelled", lease: false }
    else if (u.holds.intersect(disabled) != Set()) f
    else if (invalidPair) { ...f, phase: "cancelled", lease: false }
    else if (u.now >= f.expires) { ...f, phase: "expired" }
    else f
  }
  pure def updateQuestions(previous: Env, u: Env, queue: Queue, e: str): Queue = {


    val at = if (e == "resumeRoom") previous else u
    val q = if (sweepEvents.contains(e)) { ...queue, items: queue.items.map(f => sweep(at,queue,f)) } else queue
    if (e == "otherSender") { ...q, sender: q.sender+1 }
    else if (e == "otherWindow" or e == "context") { ...q, target: q.target+1 }
    else if (e == "destinationHeld" or e == "destinationReady") { ...q, presentable: e == "destinationReady" }
    else if (answers.contains(e)) recordLate(u,q,if (e == "firstAnswer") 1 else if (e == "priorAnswer") q.serial-1 else q.serial)
    else if (e == "withdraw" or e == "priorWithdraw") withdraw(u,q,if (e == "priorWithdraw") q.serial-1 else q.serial)
    else if (e == "releaseForm") { ...q, items: q.items.map(f =>
      if (f.id == q.serial and f.phase == "active" and u.now < f.expires) { ...f, lease: false } else f) }
    else if (e == "answerInTime") { ...q, items: q.items.map(f =>
      if (f.id == q.serial and f.phase == "active" and u.now < f.expires and canSettle(u,q,f))
        { ...f, phase: "answered", lease: false } else f) }

    else if (e == "returned") { ...q, items: q.items.map(f =>
      if (not(f.replaces) and currentQuestion(u,q,f)) { ...f, returned: true } else f) }


    else if (e == "continuation") { ...q, items: q.items.map(f =>
      if (u.at.kind != "" and f.sender == q.sender and f.target == q.target and sameWindow(f.at,previous.at) and
          (f.phase == "active" or outstanding(u,f))) { ...f, at: u.at, lease: false } else f) }
    else if (e == "oldExpired" or Set("original","replacement").contains(e) and
        u.at.kind != "" and u.at.owner == "user" and u.holds == Set() or e == "askAgain" and canReplace(u,q)) {
      val old = e == "oldExpired"
      val question = { id: q.serial+1, at: u.at, sender: q.sender, target: q.target, replaces: e != "original",
        phase: if (old) "expired" else "active", expires: if (old) u.now-base else u.now+longWait,
        replacementId: 0, returned: false, late: false, lease: not(old) }
      val prior = q.items.map(f => if (e == "askAgain" and f.id == q.serial) { ...f, replacementId: question.id } else f)
      { ...q, serial: question.id, items: prior.union(Set(question)) }
    }
    else q
  }



  type Fault = { context: int, revision: int, plugin: int, broker: int, id: int }
  pure val emptyFault = { context: -1, revision: 0, plugin: 0, broker: 0, id: 0 }
  type Receipt = { id: int, kind: str, queuedAt: int }
  type Mod = { plugin: int, legacy: bool, context: int, strikes: int, receipt: str, pending: Set[Receipt],
    retry: Fault, lastRetry: Fault, revision: int, faultRev: int, request: Fault, notice: int, denied: bool, serial: int, monitor: Fault, submit: Fault,
    form: bool, local: str, bar: str }
  pure val freshMod = { plugin: 1, legacy: false, context: 1, strikes: 0, receipt: "", pending: Set(),
    retry: emptyFault, lastRetry: emptyFault, revision: 1, faultRev: 0, request: emptyFault, notice: 0, denied: false, serial: 1,
    monitor: emptyFault, submit: emptyFault,
    form: false, local: "", bar: "" }
  pure def requestKey(u: Env, m: Mod): Fault =
    { context: m.context, revision: m.revision, plugin: m.plugin, broker: u.epoch, id: 0 }
  pure def monitorKey(u: Env, m: Mod): Fault =
    { context: m.context, revision: m.serial, plugin: m.plugin, broker: u.epoch, id: m.notice }
  pure val pendingKinds = Set("terminal","completion","confirmation","observeQueue","prompt","permission","noticeReceipt","inFlight")
  pure val modEvents = pendingKinds.union(Set("legacyMod","reload","context","lostReceipt","hostUpdate",
    "retryFirst","retryLast","retryOk","retryFailed","retryLastOk","retryLastFailed","receiptExpired","checkStatus","statusOk","statusDown",
    "denyA","denyB","unconfirmed","monitor","resolved","stillPending","sendingNotice","submitA","submitB",
    "monitorDown","incomplete","nativeForm","dismiss",
    "user","info","barClear","off","contextFault","localClear"))
  pure def reconcile(m: Mod, e: str): Mod = {
    val clear = e == "statusOk" and m.receipt == "transport" and m.pending == Set() and not(m.legacy)
    { ...m, strikes: if (e == "statusOk") 0 else m.strikes+1,
      receipt: if (clear) "" else m.receipt, request: emptyFault }
  }

  pure def currentReceipt(u: Env, m: Mod, t: Fault): bool =
    t.context == m.context and t.plugin == m.plugin and t.broker == u.epoch and m.pending.exists(f => f.id == t.id)
  pure def retrySlot(m: Mod, first: bool, t: Fault): Mod =
    if (first) { ...m, retry: t } else { ...m, lastRetry: t }
  pure def retryReceipt(u: Env, m: Mod, first: bool): Mod = {
    val id = m.pending.fold(0,(n,f) => if (n == 0 or (if (first) f.id < n else f.id > n)) f.id else n)
    if (id == 0 or currentReceipt(u,m,if (first) m.retry else m.lastRetry)) m
    else retrySlot(m,first,{ ...requestKey(u,m), revision: m.faultRev, id: id })
  }
  pure def settledReceipt(u: Env, m: Mod, first: bool): Mod = {
    val t = if (first) m.retry else m.lastRetry
    val remaining = m.pending.filter(f => f.id != t.id)

    val clear = m.receipt == "transport" and remaining == Set() and t.revision == m.faultRev
    if (not(currentReceipt(u,m,t))) m
    else retrySlot({ ...m, revision: m.revision+1, pending: remaining,
      receipt: if (clear) "" else m.receipt },first,emptyFault)
  }



  pure def rebind(m: Mod, e: str): Mod = {
    val sameBinding = not(Set("binding","takeover").contains(e))
    val pending = m.pending.filter(f => sameBinding and Set("terminal","inFlight").contains(f.kind))

    val sticky = m.legacy and m.denied
    { ...m, pending: pending, revision: m.revision+1, request: emptyFault, retry: emptyFault, lastRetry: emptyFault,
      serial: m.serial+1, monitor: emptyFault, submit: emptyFault, notice: if (sticky) m.notice else 0, denied: sticky, bar: "" }
  }
  pure def updateMod(u: Env, m: Mod, e: str): Mod = {
    if (e == "switch" or e == "context" or e == "continuation")
      { ...freshMod, plugin: m.plugin, legacy: m.legacy, context: m.context+1 }
    else if (changes.contains(e) and e != "provider") rebind(m,e)
    else if (e == "reload" or e == "legacyMod")
      { ...m, plugin: m.plugin+1, legacy: e == "legacyMod", request: emptyFault,
        monitor: emptyFault, notice: 0, denied: false, strikes: 0 }
    else if (e == "lostReceipt" or e == "hostUpdate")
      { ...m, revision: m.revision+1, faultRev: m.faultRev+1,
        receipt: if (e == "hostUpdate" or m.receipt == "host_update") "host_update" else "transport" }
    else if (pendingKinds.contains(e))
      { ...m, pending: m.pending.union(Set({ id: m.revision+1, kind: e, queuedAt: u.now })), revision: m.revision+1 }
    else if (e == "retryFirst" or e == "retryLast") retryReceipt(u,m,e == "retryFirst")
    else if (e == "retryOk" or e == "retryLastOk") settledReceipt(u,m,e == "retryOk")
    else if (e == "retryFailed" or e == "retryLastFailed") retrySlot(m,e == "retryFailed",emptyFault)
    else if (e == "receiptExpired") {
      val rest = m.pending.filter(f => f.kind != "observeQueue" or u.now-f.queuedAt <= longWait)
      if (rest == m.pending) m else { ...m, revision: m.revision+1, pending: rest }
    }
    else if (e == "checkStatus") { ...m, request: requestKey(u,m) }
    else if (Set("statusOk","statusDown").contains(e) and m.request == requestKey(u,m)) reconcile(m,e)
    else if (Set("denyA","denyB","unconfirmed").contains(e))
      { ...m, serial: m.serial+1, notice: if (e == "denyB") 2 else 1, denied: e != "unconfirmed" }
    else if (e == "monitor") { ...m, monitor: monitorKey(u,m) }
    else if (e == "sendingNotice") { ...m, submit: monitorKey(u,m) }
    else if ((e == "resolved" and m.monitor == monitorKey(u,m)) or
      (m.submit == monitorKey(u,m) and ((e == "submitA" and m.notice == 1) or (e == "submitB" and m.notice == 2)))) {
      if (m.legacy and m.denied) m
      else { ...m, serial: m.serial+1, monitor: emptyFault, notice: 0, denied: false }
    }
    else if (Set("monitorDown","incomplete","stillPending").contains(e)) { ...m, monitor: emptyFault }
    else if (e == "nativeForm" or e == "dismiss") { ...m, form: e == "nativeForm" }
    else if (Set("user","info","barClear").contains(e)) { ...m, bar: if (e == "barClear") "" else e }
    else if (Set("off","contextFault","localClear").contains(e)) { ...m, local: if (e == "localClear") "" else e }
    else m
  }



  type Toast = { id: int, at: Scope, context: int, start: int, eligible: bool, used: bool, delivered: int,
    offer: int, epoch: int, plugin: int, pending: bool, legacy: bool }
  pure val noToast = { id: 0, at: inbox, context: 0, start: -1, eligible: false, used: false, delivered: 0,
    offer: 0, epoch: 0, plugin: 0, pending: false, legacy: false }
  pure val toastEvents = Set("actionable","uncertainty","informational","offer","claim","lostReply","display","revoke",
    "repeat","disableSubject","enableSubject")
  pure def validFeedback(u: Env, m: Mod, t: Toast): bool =
    t.eligible and t.context == m.context and sameWindow(t.at,u.at) and u.at.kind != "" and
    u.at.mode == "claude-inbox" and u.at.owner == "user" and m.local == "" and
    u.holds.intersect(Set("offline","disableWindow","pauseRoom")) == Set() and
    (if (u.at.kind == "pair") not(u.holds.contains("disableSender")) else not(u.subjectDisabled)) and
    t.start >= 0 and t.start <= u.now and u.now-t.start < quiet
  pure def updateToast(u: Env, m: Mod, t: Toast, e: str): Toast =
    if (Set("actionable","uncertainty","informational").contains(e))
      { ...noToast, id: t.id+1, at: u.at, context: m.context, start: u.now, eligible: e != "informational" }
    else if (e == "revoke") { ...t, eligible: false }

    else if ((e == "offer" or e == "repeat") and validFeedback(u,m,t) and not(t.used))
      { ...t, offer: t.id, plugin: m.plugin, epoch: u.epoch }

    else if (e == "claim" and validFeedback(u,m,t) and not(t.used) and t.offer == t.id and
      t.epoch == u.epoch and t.plugin == m.plugin) { ...t, used: true, pending: true, legacy: m.legacy }
    else if (Set("lostReply","reload","legacyMod").contains(e)) { ...t, pending: false }
    else if (e == "display" and t.pending)
      { ...t, pending: false, delivered: t.delivered + (if (t.legacy or validFeedback(u,m,t)) 1 else 0) }
    else t

  type Book = { env: Env, h: Health, g: Guard, q: Queue, m: Mod, t: Toast }
  pure def initial(a: Scope): Book = {
    env: { now: base, at: a, turn: 0, epoch: 1, holds: Set(), subjectDisabled: false },
    h: idle, g: emptyGuard, q: noQueue, m: freshMod, t: noToast
  }
  pure val events = jumps.keys().union(cuts).union(reads).union(changes).union(healthEvents).union(guardEvents)
    .union(questionEvents).union(modEvents).union(toastEvents).union(windowHolds).union(disabled).union(windowResumes.keys())
  pure def advance(s: Book, input: str): Book = {
    val u = s.env

    val e = if (u.at.kind != "pair") input else if (input == "disableSubject") "disableSender"
      else if (input == "enableSubject") "enableSender" else input
    val stepEnv = if (jumps.keys().contains(e)) { ...u, now: u.now+jumps.get(e) }
      else if (cuts.contains(e)) { ...u, epoch: u.epoch+1 }
      else if (changes.contains(e)) { ...u, at: rotate(u.at,e),
        subjectDisabled: u.subjectDisabled and not(Set("leave","rejoin","promote").contains(e)) }
      else if (e == "disableSubject" or e == "enableSubject") { ...u, subjectDisabled: e == "disableSubject" }
      else if (e == "start") { ...u, turn: u.turn+1 }
      else u
    val changed = if (windowHolds.contains(e) or disabled.contains(e)) { ...stepEnv, holds: u.holds.union(Set(e)) }
      else if (windowResumes.keys().contains(e)) { ...stepEnv, holds: u.holds.exclude(windowResumes.get(e)) }

      else if (changes.contains(e) and e != "provider") { ...stepEnv, holds: u.holds.exclude(Set("offline")) }
      else stepEnv
    { env: changed, h: updateHealth(changed,s.h,e), g: updateGuard(u,changed,s.g,e),
      q: updateQuestions(u,changed,s.q,e), m: updateMod(changed,s.m,e), t: updateToast(changed,s.m,s.t,e) }
  }
  pure def via(s: Book, path: List[str]): Book = path.foldl(s,(b,e) => advance(b,e))

  type Result = { id: int, replacementId: int, phase: str, late: bool }
  pure def results(q: Queue): List[Result] = q.items.fold([],(out,f) => {
    val line = { id: f.id, replacementId: f.replacementId, phase: f.phase, late: f.late }
    out.select(r => r.id < f.id).append(line).concat(out.select(r => r.id > f.id))
  })
  type View = { health: str, warning: bool, diagnostic: bool, guard: str, checking: bool, route: bool,
    expired: bool, retained: bool, withdrawable: bool, replaceable: bool, lastRequest: int, notices: int, results: List[Result],
    receipt: str, outstanding: int,
    notice: int, bar: str, feedback: bool, claimed: bool, shown: int }
  pure def view(s: Book): View = {
    val u = s.env
    val m = s.m
    val health = healthRow(u,s.h)
    val high = highBudget(u,s.h)
    val guard = completion(u,s.g)
    val notices = visibleQuestions(u,s.q)
    val expired = notices != Set()
    val interactive = login(u,s.h) != "" or guard == "limited" or m.bar == "user"
    val info = health != "" or guard != "" or expired or m.bar == "info"
    val bar = if (m.local == "off") "off" else if (m.form) "native" else if (interactive) "user"
      else if (m.local != "") m.local else if (m.receipt != "") "receipt"
      else if (m.notice != 0 and not(m.denied)) "notice" else if (m.strikes >= 2) "unreachable"
      else if (info) "info" else if (m.notice != 0) "notice" else ""
    { health: health, warning: high and health == "retry", diagnostic: high, guard: guard,
      checking: checking(u,s.g), route: startup(u,s.g) and guard != "limited", expired: expired,
      retained: s.q.items.exists(f => f.id == s.q.serial and outstanding(u,f)),
      withdrawable: s.q.items.exists(f => f.id == s.q.serial and canWithdraw(u,s.q,f)), replaceable: canReplace(u,s.q),
      lastRequest: s.q.serial, notices: notices.size(), results: results(s.q),
      receipt: m.receipt, outstanding: m.pending.size(), notice: m.notice,
      bar: bar, feedback: validFeedback(u,m,s.t) and not(s.t.used), claimed: s.t.used, shown: s.t.delivered }
  }
  var book: Book
  var state: View
  var event: str
  action init(a: Scope): bool = all {
    book' = initial(a), state' = view(initial(a)),
    event' = if (a.fork) "fork" else if (a.mode == "claude-inbox" and a.kind == "pair") "claude-pair"
      else if (a.mode == "child" and a.kind == "pair") "child-pair" else a.mode
  }
  action take(e: str): bool = {
    val b = advance(book,e)
    all { events.contains(e), book' = b, state' = view(b), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }



  pure val timedOut = via(initial(inbox),["replacement","ten","timeout"])
  pure val original = via(initial(inbox),["original","ten","timeout"])
  pure val returned = advance(original,"returned")
  pure val reissued = advance(returned,"askAgain")
  pure val noticeReady = advance(timedOut,"five")
  pure val silent = via(initial(child),["start","lostStop","ten"])
  pure val active = via(initial(server),["start","highRequests","503","five"])
  pure val boot = via(initial(server),["complete","mismatch","restart","scan"])
  pure val broken = via(initial(inbox),["lostReceipt","denyA","monitor","checkStatus"])
  pure val offered = via(initial(inbox),["actionable","offer"])
  pure val mix = via(active,["end","complete","handoff","lostReceipt","denyB","user","uncertainty","offer"])
  pure val samples = Set(timedOut,returned,reissued,noticeReady,silent,active,boot,broken,offered,mix,advance(active,"401"),
    advance(active,"endpoint"),advance(broken,"hostUpdate"),advance(boot,"noRole"),advance(timedOut,"ten"))
  pure def safe(s: Book): bool = {
    val v = view(s)
    val h = s.h
    val f = h.error
    and {
      Set("login","account").contains(v.health) implies and {
        f.at == s.env.at, f.turn == s.env.turn, f.source == "provider", f.seen >= h.progress,
        f.failed or f.blocking, if (v.health == "login") f.code == "401" or f.code == "authentication_failed" else f.code == "403",
      },
      v.warning implies (v.diagnostic and v.health == "retry" and h.phase == "retry"),
      Set("silent","progressUnobserved").contains(v.health) implies
        (h.phase == "running" and s.env.now-h.progress >= 600000),
      (v.route or v.guard != "") implies
        (s.g.role and s.g.fact == "complete" and not(s.g.observed) and s.env.at.kind == "pair"),
      v.checking implies (s.env.at.host == "codex" and s.env.at.owner == "nxbridge" and
        s.env.at.kind == "pair" and not(s.env.at.foreground) and s.g.fact == "complete" and not(s.g.observed)),
      (v.route or v.guard == "completion_pending") implies (v.checking and s.g.role and s.g.started >= 0),
      s.g.scheduled != none implies (canScan(s.env,s.g) and s.g.scheduled == stamp(s.env,s.g.revision)),
      v.expired implies s.q.items.exists(q =>
        sameWindow(q.at,s.env.at) and q.at.endpoint == s.env.at.endpoint and s.env.holds == Set() and
        q.sender == s.q.sender and q.target == s.q.target and q.phase == "expired"
        and q.replaces and not(q.returned) and not(q.late) and q.expires >= 0
        and s.env.now >= q.expires+300000 and s.env.now < q.expires+600000),
      v.replaceable implies (v.withdrawable and s.env.holds == Set() and s.q.presentable and
        s.q.items.exists(q => q.id == s.q.serial and q.returned and not(q.replaces) and
          sameWindow(q.at,s.env.at) and q.at.endpoint == s.env.at.endpoint)),
      v.withdrawable implies v.retained,
      s.q.items.forall(q => and {
        not(q.replaces and q.returned),
        q.late implies (q.expires <= s.env.now and Set("expired","withdrawn").contains(q.phase)),
        q.replacementId != 0 implies (q.returned and not(q.replaces) and s.q.items.exists(childQuestion =>
          childQuestion.id == q.replacementId and childQuestion.replaces and childQuestion.id > q.id and
          (q.late implies (childQuestion.phase != "active" and not(outstanding(s.env,childQuestion)))))),
      }),
      v.shown <= 1, v.shown == 1 implies (s.t.used and not(s.t.pending) and s.t.start >= 0),
      v.claimed implies not(v.feedback), s.t.pending implies v.claimed,
      (s.m.bar == "user" and not(s.m.form) and s.m.local != "off") implies v.bar == "user",
      s.m.denied implies s.m.notice > 0,
    }
  }
  pure def authLaw(a: Scope): bool = {
    val start = via(initial(a),["start","highStreams"])
    val retry = via(start,["503","before"])
    and {
      Set("401","terminal401","authentication_failed","403","terminal403").forall(e => {
        val problem = advance(retry,e)
        val v = view(problem)
        val expired = view(via(problem,["start","day"]))
        and {
          v.health == (if (e == "403" or e == "terminal403") "account" else "login"),
          v.bar == "user", not(v.warning),
          not(Set("account","login").contains(expired.health)),
          changes.forall(c => view(advance(problem,c)).health == ""),
        }
      }),
      Set("tool401","noise403","old401","late403","foreign401","requestSucceeded").forall(e =>
        view(advance(start,e)).health == ""),
      view(via(retry,["401","503","ms"])).health == "retry",
      view(via(retry,["401","requestSucceeded"])).health == "",
      view(via(retry,["401","progress","503"])).health == "",
    }
  }
  pure def silentLaw(a: Scope, cut: str): bool = {
    val live = via(initial(a),["start","almostTen"])
    val stuck = via(live,["ms","observe","unreadable","lostStop",cut])
    val clear = via(stuck,["observe","idleProof"])
    val resumed = via(stuck,["observe","start","idleProof"])
    and {
      view(live).health == "", view(advance(live,"ms")).health == "silent",
      view(stuck).health == "progressUnobserved", clear.h.phase == "idle", view(clear).health == "",
      view(via(stuck,["observe","heartbeat","day"])).health == "progressUnobserved",
      via(live,["observe","idleProof"]).h.phase == "running",
      resumed.h.phase == "running", resumed.env.turn == live.env.turn+1,
      via(stuck,["observe","progress","idleProof"]).h.phase == "running",
      via(stuck,["observe",cut,"idleProof"]).h.phase == "running",
      via(stuck,["observe","wrongProof"]).h.phase == "running",
      via(stuck,["observe","pause","idleProof"]).h.phase == "running",
    }
  }
  pure def guardLaw(cut: str): bool = {
    val fresh = initial(server)
    val activeGuard = via(fresh,["complete","mismatch",cut,"before"])
    val nextBoot = advance(activeGuard,"ms")
    and {
      Set(fresh,advance(fresh,"reported"),via(fresh,["complete","observed"])).forall(s => {
        val idleRestart = via(s,["mismatch","budgetUnknown",cut,"oldCheck","day","patrol"])
        view(idleRestart).guard == "" and not(view(idleRestart).route) and not(view(idleRestart).checking) and
          idleRestart.g.started == -1
      }),
      view(activeGuard).guard == "", view(nextBoot).guard == "completion_pending",
      view(via(nextBoot,["scan","verified"])).guard == "",
      view(via(nextBoot,["scan","verified","five"])).guard == "pending",
      view(via(fresh,["complete","before",cut,"scan","verified","ms"])).guard == "pending",
      view(via(nextBoot,["scan","scanFailed"])).route,
      view(via(nextBoot,["scan",cut,"verified"])).route,
      view(via(nextBoot,["scan","observed","verified"])).guard == "",
      Set("leave","promote","takeover","switch","start").forall(e => {
        val lost = via(nextBoot,["scan",e,"verified","patrol"])
        not(view(lost).route) and not(view(lost).checking) and view(lost).guard == ""
      }),
      view(via(fresh,["complete","limited"])).bar == "user",
      view(via(fresh,["complete","mismatch","five"])).guard == "unavailable",
    }
  }
  pure def receiptLaw(pending: str, cut: str): bool = {
    val a = via(broken,[pending,cut,"statusOk","checkStatus","statusOk"])
    val b = via(a,["retryFirst","retryOk","checkStatus","statusOk"])
    val newer = via(a,["retryFirst",pending,"retryOk"])
    val lost = via(a,["retryFirst","lostReceipt","retryOk"])
    and {
      a.m.receipt == "transport", a.m.pending.exists(f => f.kind == pending), b.m.receipt == "",
      view(via(a,["hostUpdate","retryFirst","retryOk","checkStatus","statusOk"])).receipt == "host_update",
      view(via(a,["retryFirst",cut,"retryOk"])).outstanding == 1,
      via(a,["retryFirst","reload","retryOk"]).m.pending == a.m.pending,
      via(a,["retryFirst","retryFailed","retryOk"]).m.pending == a.m.pending,
      advance(a,"retryOk") == a, newer.m.pending.size() == 1, newer.m.pending != a.m.pending,
      view(newer).receipt == "transport", view(via(newer,["checkStatus","statusOk"])).receipt == "transport",
      lost.m.pending == Set(), view(lost).receipt == "transport",
      view(via(lost,["checkStatus","lostReceipt","statusOk"])).receipt == "transport",
      view(via(lost,["checkStatus","statusDown"])).receipt == "transport",
      view(via(lost,["checkStatus",cut,"statusOk"])).receipt == "transport",
      view(via(lost,["checkStatus","statusOk"])).receipt == "",
    }
  }
  pure def noticeLaw(e: str): bool = {
    val denied = via(initial(inbox),[e,"monitor","sendingNotice"])
    val id = if (e == "denyB") 2 else 1
    val other = if (id == 2) "denyA" else "denyB"
    and {
      view(denied).notice == id, view(advance(denied,"resolved")).notice == 0,
      view(via(denied,[other,"resolved"])).notice == 3-id,
      view(via(denied,[e,"resolved"])).notice == id,
      view(via(denied,[e,if (id == 1) "submitA" else "submitB"])).notice == id,
      view(advance(denied,if (id == 1) "submitA" else "submitB")).notice == 0,
      view(advance(denied,if (id == 1) "submitB" else "submitA")).notice == id,
      Set("monitorDown","incomplete","stillPending").union(cuts).forall(k => view(via(denied,[k,"resolved"])).notice == id),
      windowChanges.union(Set("endpoint","reload")).forall(k => view(advance(denied,k)).notice == 0),
      view(advance(denied,"provider")).notice == id,
    }
  }
  run scopeTest = init(server).expect(samples.forall(s => events.forall(e => safe(advance(s,e)))))
  run pureTest = init(child).expect(samples.forall(s => reads.forall(e => {
    val t = advance(s,e)
    t == s and view(t) == view(s)
  })))
  run authTest = init(server).expect(routes.forall(a => Set("pair","room").forall(k =>
    Set(true,false).forall(f => authLaw({ ...a, kind: k, fork: f })))))
  run suspensionTest = init(child).expect(routes.forall(a => {
    val offline = via(initial(a),["start","observe","offline"])
    val paused = via(offline,["pause","provider","start","terminal401"])
    and {
      view(paused).health == "", view(advance(paused,"resume")).health == "login",
      view(via(paused,["binding","start","terminal401"])).health == "",
      Set("switch","endpoint","binding","takeover","rejoin","promote").forall(e => {
        val resumed = via(offline,[e,"start","idleProof","terminal401"])
        view(resumed).health == "login" and view(resumed).bar == "user"
      }),
    }
  }))
  run providerTest = init(daemon).expect(cuts.forall(c => Set("highRequests","highStreams","legacyBudget").forall(k => {
    val configured = via(initial(daemon),[k,c])
    val busy = via(configured,["start","503","before"])
    val due = via(busy,[c,"ms"])
    and {
      view(configured).diagnostic, not(view(configured).warning), view(configured).bar == "",
      not(view(busy).warning), view(due).warning,
      not(view(advance(due,"defaults")).diagnostic), not(view(advance(due,"end")).warning),
      changes.forall(e => {
        val changed = view(advance(due,e))
        not(changed.warning) and changed.diagnostic == Set("switch","rejoin","promote","takeover","binding").contains(e)
      }),
    }
  })))
  run silentTest = init(inbox).expect(routes.forall(a => cuts.forall(c => silentLaw(a,c))))
  run guardTest = init(server).expect(cuts.forall(c => guardLaw(c)))
  run roleRecoveryTest = init(server).expect(cuts.forall(c => Set("complete","mismatch").forall(e => {
    val fact = via(initial(server),["complete",e])
    val reading = via(fact,[c,"scan"])
    val missing = via(reading,["noRole","verified","patrol","scan","verified","before"])
    val back = via(missing,["role","verified","ms"])
    val checked = via(back,["scan","verified"])
    val offlineBoot = via(fact,["noRole",c,"patrol","scan","five"])
    val resumed = via(offlineBoot,["role","verified"])
    and {
      reading.g.scheduled != none, missing.g.scheduled == none, missing.g.scoped == fact.g.scoped,
      Set(missing,offlineBoot).forall(s => view(s).checking and not(view(s).route) and view(s).guard == ""),
      Set(back,resumed).forall(s => view(s).route and s.g.scoped == fact.g.scoped),
      view(back).guard == "completion_pending", view(via(resumed,["before"])).guard == "",
      view(advance(resumed,"five")).guard == "completion_pending",
      not(view(checked).checking), checked.g.scoped, view(advance(checked,"five")).guard == "pending",
      view(via(resumed,["scan","verified","five"])).guard == "pending",
      Set("observed","leave","takeover","switch","start").forall(x =>
        not(view(via(missing,[x,"role","scan","verified","five"])).checking)),
    }
  })))
  run newTurnTest = init(server).expect(cuts.forall(c => {
    val old = via(initial(server),["complete",c,"scan","noRole","start"])
    val hidden = via(initial(server),["complete","noRole",c,"start"])
    Set(old,hidden).forall(s => {
      val restored = via(s,["role","scan","verified","five"])
      and {
        s.env.turn == 1, s.h.phase == "running", not(s.g.role or s.g.gated or owes(s.g)),
        not(view(restored).checking or view(restored).route), view(restored).guard == "",
        view(via(restored,["complete","five"])).guard == "pending",
      }
    })
  }))
  run liveScanTest = init(server).expect(Set("binding","endpoint").forall(e => {
    val due = via(initial(server),["complete",e,"five"])
    val scan = advance(due,"scan")
    val checked = advance(scan,"verified")
    and {
      view(due).guard == "unavailable", not(view(scan).checking or view(scan).route), scan.g.scheduled != none,
      checked.g.scoped, view(checked).guard == "", view(advance(checked,"five")).guard == "pending",
      Set("binding","endpoint","noRole","scanFailed").forall(k => {
        val stale = via(scan,[k,"verified","role"])
        not(stale.g.scoped) and via(stale,["scan","verified"]).g.scoped
      }),
      Set("observed","start","switch").forall(k => view(via(scan,[k,"verified","five"])).guard == ""),
      Set(due,scan,checked).forall(s => safe(s)),
    }
  }))
  run guardScopeTest = init(server).expect(Set("binding","endpoint").forall(first =>
    Set("binding","endpoint").forall(second => {
      val changed = via(initial(server),["complete",first])
      val live = via(changed,["five","scan"])
      val booted = via(changed,["restart","five","scan"])
      val hidden = via(booted,["noRole",second,"day","role"])
      and {
        view(live).guard == "unavailable", view(booted).guard == "completion_pending",
        Set(live,booted).forall(s => {
          val moved = via(s,[second,"verified","before"])
          val due = advance(moved,"ms")
          and {
            moved.g.since == s.env.now, moved.g.scheduled == none, not(moved.g.scoped),
            moved.g.gated == s.g.gated, view(moved).guard == "", view(due).guard == view(s).guard,
            view(via(s,["mismatch","provider"])).guard == view(s).guard,
            view(via(moved,["scan","verified","five"])).guard == "pending",
          }
        }),
        view(hidden).checking, view(advance(hidden,"before")).guard == "",
        view(advance(hidden,"five")).guard == "completion_pending",
        view(via(booted,["noRole","role"])).guard == "completion_pending",
      }
    })))
  run startupHostTest = init(server).expect(Set(child,native).forall(a => cuts.forall(c => {
    val bg = initial({ ...a, kind: "pair" })
    val pending = via(bg,["complete",c,"scan","five"])
    val mismatch = via(bg,["complete","mismatch",c,"scan","verified","five"])
    and {
      view(pending).guard == "pending", view(mismatch).guard == "unavailable",
      Set(pending,mismatch).forall(s => s.g.started == -1 and s.g.scheduled == none and not(view(s).route or view(s).checking)),
    }
  })))
  run limitedTest = init(server).expect(cuts.forall(c => {
    val known = via(initial(server),["complete","limited",c])
    val lost = via(known,["scan","scanFailed","five"])
    val checked = via(lost,["scan","verified"])
    and {
      Set(known,lost,checked,advance(lost,"provider")).forall(s =>
        view(s).guard == "limited" and view(s).bar == "user" and not(view(s).route)),
      Set("binding","endpoint").forall(e =>
        view(via(checked,[e,"five"])).guard == "unavailable" and view(via(checked,["observed",e,"five"])).guard == ""),
      view(advance(lost,"budgetRestored")).guard == "completion_pending",
      view(advance(checked,"budgetRestored")).guard == "",
      Set("observed","noRole","leave","start").forall(e => view(advance(lost,e)).guard == ""),
    }
  }))
  run continuousGuardTest = init(server).expect(Set("complete","mismatch","budgetUnknown").forall(e => {
    val s = via(initial(server),["complete",e])
    val due = 1.to(20).fold(s,(a,_) => via(a,["tick",e]))
    val stale = via(due,["observed","complete","day"])
    val changed = via(due,["budgetRestored","mismatch"])
    and {
      due.g.since == base, view(due).guard == (if (e == "complete") "pending" else "unavailable"),
      view(stale).guard == "", not(view(stale).checking),
      view(via(due,["noRole","role","before"])).guard == "",
      changed.g.since == (if (e == "mismatch") base else due.env.now),
    }
  }))
  run questionTest = init(inbox).expect(cuts.forall(c => {
    val recentQuestion = via(timedOut,["almostTen",c])
    val expired = advance(recentQuestion,"ms")
    and {
      view(recentQuestion).expired, view(recentQuestion).bar == "info",
      view(advance(recentQuestion,"user")).bar == "user",
      not(view(expired).expired), view(expired).retained,
      advance(expired,"lateAnswer").q.items.exists(f => f.late),
      advance(recentQuestion,"askAgain") == recentQuestion,
      not(view(advance(timedOut,"before")).expired), view(noticeReady).expired,
      Set("otherWindow","otherSender","withdraw","lateAnswer","endpoint").union(windowChanges.exclude(Set("continuation")))
        .forall(e => not(view(advance(recentQuestion,e)).expired)),
      view(via(recentQuestion,["provider","returned","continuation"])).expired,
      not(view(advance(original,"five")).expired),
      not(view(via(initial(inbox),["replacement","day","lateScan"])).expired),
    }
  }))
  run questionIdTest = init(inbox).expect(cuts.forall(c => {
    val once = via(returned,["askAgain","ten","timeout","five"])
    val both = via(once,["replacement",c,"ten","timeout","five"])
    val simultaneous = via(initial(inbox),["replacement","replacement",c,"ten","timeout","five"])
    and {
      advance(original,"askAgain") == original, view(once).lastRequest == 2, view(once).expired,
      via(once,["returned","askAgain"]).q.serial == 2,
      visibleQuestions(both.env,both.q) == Set(3),
      visibleQuestions(simultaneous.env,simultaneous.q) == Set(1,2),
      Set("priorAnswer","priorWithdraw").forall(e => {
        val one = advance(simultaneous,e)
        visibleQuestions(one.env,one.q) == Set(2) and advance(one,e) == one and not(view(advance(one,"withdraw")).expired)
      }),
    }
  }))
  run lateBeforeSweepTest = init(inbox).expect(Set("original","replacement").forall(kind => {
    val before = via(initial(inbox),[kind,"almostTen"])
    val due = advance(before,"ms")
    val accepted = advance(due,"lateAnswer")
    val later = via(accepted,["lateAnswer","timeout","returned","askAgain","five"])
    val withdrawn = advance(due,"withdraw")
    and {
      advance(before,"lateAnswer") == before, accepted.q.items.exists(f => f.phase == "expired" and f.late),
      later.q == accepted.q, view(later).lastRequest == 1, not(view(later).expired or view(later).replaceable),
      withdrawn.q.items.exists(f => f.phase == "withdrawn" and not(f.late)),
      Set("releaseForm","endpoint","switch","binding","continuation").forall(e => {
        val invalid = via(before,[e,"ms"])
        advance(invalid,"lateAnswer") == invalid
      }),
    }
  }))
  run linkedAnswerTest = init(inbox).expect(cuts.forall(c => {
    val closing = via(reissued,[c,"ten"])
    val notified = via(closing,["timeout","five"])
    val finished = advance(reissued,"answerInTime")
    val late = advance(notified,"lateAnswer")
    and {
      view(notified).expired, reissued.q.items.exists(f => f.id == 1 and f.replacementId == 2 and f.lease),
      Set(reissued,closing,notified).forall(source => {
        val settled = advance(source,"priorAnswer")
        val result = if (source == notified) "withdrawn" else "cancelled"
        val later = via(settled,["priorAnswer","ten","timeout","five","returned","askAgain"])
        and {
          settled.q.items.exists(f => f.id == 1 and f.late and f.phase == "expired"),
          settled.q.items.exists(f => f.id == 2 and f.phase == result and not(f.late)),
          not(view(settled).expired), later.q == settled.q, not(view(later).expired), safe(later),
          Set("endpoint","binding","switch","rejoin","otherSender","otherWindow","continuation","offline","pause").forall(e => {
            val stale = advance(source,e)
            advance(stale,"priorAnswer") == stale
          }),
        }
      }),
      Set(finished,late).forall(source => {
        val accepted = advance(source,"priorAnswer")
        accepted.q.items.exists(f => f.id == 1 and f.late) and
          accepted.q.items.filter(f => f.id == 2) == source.q.items.filter(f => f.id == 2) and safe(accepted)
      }),
      advance(reissued,"priorWithdraw") == reissued,
      advance(closing,"priorWithdraw").q.items.exists(f => f.id == 2 and f.phase == "withdrawn"),
    }
  }))
  run unrelatedAnswerTest = init(inbox).expect({
    val three = via(reissued,["replacement","ten","timeout","five"])
    val cleared = advance(three,"firstAnswer")
    val separate = via(initial(inbox),["original","ten","returned","replacement","ten","timeout","five"])
    val noLink = advance(separate,"priorAnswer")
    val released = via(initial(inbox),["original","releaseForm","ten","returned","askAgain","ten","timeout","five"])
    and {
      visibleQuestions(three.env,three.q) == Set(2,3), visibleQuestions(cleared.env,cleared.q) == Set(3),
      cleared.q.items.filter(f => f.id == 3) == three.q.items.filter(f => f.id == 3),
      advance(cleared,"firstAnswer") == cleared,
      view(noLink).expired, noLink.q.items.exists(f => f.id == 1 and f.late and f.replacementId == 0),
      view(released).expired, advance(released,"priorAnswer") == released,
    }
  })
  run endpointTest = init(inbox).expect(Set("room","pair").forall(rel => {
    val window = initial({ ...inbox, kind: rel })
    val recentQuestion = via(window,["replacement","ten","timeout","five","actionable","offer"])
    val changed = advance(recentQuestion,"endpoint")
    val question = via(window,["original","ten","timeout"])
    val unverified = via(question,["endpoint","returned"])
    val stale = via(question,["returned","endpoint","askAgain"])
    and {
      view(advance(recentQuestion,"provider")).expired,
      not(view(changed).expired), view(changed).retained, view(changed).withdrawable,
      via(changed,["lateAnswer","returned","askAgain"]).q == changed.q,
      not(view(advance(changed,"withdraw")).retained),
      view(via(changed,["claim","display"])).shown == 1,
      unverified.q.items.forall(f => not(f.returned)), not(view(unverified).replaceable),
      view(stale).lastRequest == 1, not(view(stale).replaceable), view(stale).withdrawable,
      not(view(advance(stale,"withdraw")).retained),
      view(via(stale,["otherSender","withdraw"])).retained,
      view(via(stale,["binding","withdraw"])).retained == (rel == "room"),
    }
  }))
  run heldQuestionTest = init(inbox).expect(windowHolds.forall(e => {
    val release = if (e == "pauseRoom") "resumeRoom" else if (e == "disableWindow") "enableWindow" else "resume"
    val held = advance(noticeReady,e)
    val ready = via(held,["before",release])
    val saved = via(original,[e,"returned",release])
    val pending = via(returned,[e,"askAgain"])
    and {
      not(view(held).expired), view(held).retained, view(ready).expired, not(view(advance(ready,"ms")).expired),
      not(view(saved).replaceable), view(pending).lastRequest == 1, not(view(pending).replaceable),
      view(advance(pending,release)).replaceable,
      view(advance(held,"withdraw")).retained == (e == "pauseRoom"),
      view(advance(held,"lateAnswer")).retained == (e != "pauseRoom"),
      view(via(held,["pauseRoom","pause","lateAnswer"])).retained,
    }
  }))
  run pairPauseTest = init(inbox).expect(Set("original","replacement").forall(kind => {
    val created = advance(initial({ ...inbox, kind: "pair" }),kind)
    val cancelled = advance(created,"pauseRoom")
    val atDeadline = via(created,["ten","pauseRoom"])
    val resumed = via(cancelled,["resumeRoom","ten","timeout","returned","askAgain","five"])
    val settled = via(created,["ten","timeout","pauseRoom"])
    val retained = via(settled,["resumeRoom","five"])
    val room = via(initial(inbox),[kind,"pauseRoom","ten","timeout","five"])
    and {
      Set(cancelled,atDeadline,resumed).forall(s => s.q.items.exists(f => f.phase == "cancelled" and not(f.lease)) and
        view(s).lastRequest == 1 and not(view(s).expired or view(s).replaceable or view(s).retained)),
      advance(cancelled,"answerInTime") == cancelled, advance(cancelled,"original") == cancelled,
      view(settled).retained, not(view(settled).expired), advance(settled,"lateAnswer") == settled,
      view(retained).expired == (kind == "replacement"),
      view(advance(retained,"returned")).replaceable == (kind == "original"),
      view(room).retained, not(view(room).expired), not(view(advance(room,"lateAnswer")).retained),
      view(advance(room,"resumeRoom")).expired == (kind == "replacement"),
      via(initial(inbox),[kind,"pauseRoom","answerInTime"]).q.items.exists(f => f.phase == "answered"),
    }
  }))
  run disabledSweepTest = init(inbox).expect(Set("pair","room").forall(rel => disabled.forall(e => {
    val created = advance(initial({ ...inbox, kind: rel }),"replacement")
    val waiting = via(created,[e,"ten","timeout","returned","withdraw","lateScan","five"])
    val ready = advance(waiting,if (e == "disableSender") "enableSender" else "enableWindow")
    val resumed = advance(ready,"timeout")
    val paused = via(waiting,["pauseRoom","timeout"])
    val swept = via(paused,["enableWindow","enableSender","timeout"])
    and {
      waiting.q == created.q, paused.q == created.q, not(view(waiting).expired or view(waiting).retained),
      advance(waiting,"lateAnswer").q.items.exists(f => f.late) == (e == "disableSender"),
      advance(ready,"lateAnswer").q.items.exists(f => f.phase == "expired" and f.late),
      view(resumed).expired, not(view(advance(resumed,"five")).expired),
      swept.q.items.exists(f => f.phase == (if (rel == "pair") "cancelled" else "expired")),
      view(via(paused,["resumeRoom","enableWindow","enableSender","timeout"])).expired,
    }
  })))
  run continuationTest = init(inbox).expect({
    val continued = via(returned,["continuation","lateAnswer"])
    val blocked = via(continued,["destinationHeld","askAgain"])
    val expired = via(blocked,["destinationReady","askAgain","ten","timeout","almostTen","continuation"])
    and {
      via(initial(inbox),["original","ten","returned"]).q == returned.q,
      view(continued).replaceable, continued.q.items.forall(f => f.expires == base+longWait and not(f.lease)),
      not(view(blocked).replaceable), view(blocked).lastRequest == 1, view(blocked).withdrawable,
      view(expired).lastRequest == 2, view(expired).expired,
      via(expired,["lateAnswer","returned","askAgain"]).q == expired.q,
      not(view(advance(expired,"ms")).expired),
      Set("binding","switch","otherSender","otherWindow","rejoin").forall(e =>
        not(view(via(returned,[e,"continuation"])).replaceable) and
        not(view(via(noticeReady,[e,"continuation"])).expired)),
      view(via(initial({ ...inbox, kind: "pair" }),["original","ten","timeout","pauseRoom","lateAnswer"])).retained,
    }
  })
  run receiptTest = init(inbox).expect(pendingKinds.forall(k => cuts.forall(c => receiptLaw(k,c))))
  run receiptScopeTest = init(inbox).expect(pendingKinds.forall(k => {
    val pending = via(initial(inbox),["lostReceipt",k,"retryFirst","checkStatus"])
    val ref = advance(pending,"provider")
    val fault = advance(pending,"hostUpdate")
    and {
      ref.m == pending.m, view(advance(ref,"statusOk")).outstanding == 1,
      view(advance(ref,"retryOk")).receipt == "",
      changes.exclude(Set("switch","continuation")).forall(e =>
        view(via(fault,[e,"retryOk","checkStatus","statusOk"])).receipt == "host_update"),
      Set("switch","context","continuation").forall(e => view(advance(fault,e)).receipt == ""),
      Set("promote","leave","rejoin","endpoint","takeover","binding").forall(e => {
        val rebound = via(pending,[e,"retryOk","statusOk"])
        val retained = Set("terminal","inFlight").contains(k) and not(Set("takeover","binding").contains(e))
        view(rebound).receipt == "transport" and view(rebound).outstanding == (if (retained) 1 else 0) and
          view(via(rebound,["retryFirst","retryOk","checkStatus","statusOk"])).receipt == ""
      }),
    }
  }))
  run concurrentReceiptTest = init(inbox).expect(pendingKinds.forall(k => {
    val one = advance(broken,k)
    val both = via(one,[k,"retryFirst","retryLast"])
    val first = advance(both,"retryOk")
    val last = advance(both,"retryLastOk")
    and {
      first.m.pending == both.m.pending.exclude(one.m.pending), last.m.pending == one.m.pending,
      advance(first,"retryOk") == first, advance(last,"retryLastOk") == last,
      via(both,["retryLastFailed","retryOk","retryLastOk"]).m.pending == first.m.pending,
      advance(first,"retryLastOk").m.receipt == "", advance(last,"retryOk").m.receipt == "",
      via(last,["lostReceipt","retryFirst","retryOk"]).m.receipt == "transport",
      cuts.forall(c => via(both,[c,"retryOk","retryLastOk"]).m.pending == both.m.pending),
    }
  }))
  run noticeTest = init(inbox).expect(Set("denyA","denyB","unconfirmed").forall(e => noticeLaw(e)))
  run legacyDeniedTest = init(inbox).expect(Set("denyA","denyB").forall(k => {
    val denied = via(initial(inbox),["legacyMod",k,"monitor"])
    val unconfirmed = via(denied,["unconfirmed","info"])
    and {
      changes.exclude(Set("switch","continuation")).forall(e => {
        val rebound = via(denied,[e,"resolved","monitor","resolved"])
        rebound.m.denied and view(rebound).notice == denied.m.notice and view(rebound).bar == "notice"
      }),
      Set("switch","continuation","context","reload").forall(e => view(advance(denied,e)).notice == 0),
      view(advance(denied,"info")).bar == "info", view(unconfirmed).bar == "notice",
      view(advance(unconfirmed,"user")).bar == "user",
    }
  }))
  run toastTest = init(inbox).expect(Set("actionable","uncertainty").forall(k => {
    val eligible = via(initial(inbox),[k,"offer","before"])
    val granted = advance(eligible,"claim")
    val shown = advance(granted,"display")
    and {
      view(eligible).feedback, not(view(eligible).claimed), view(granted).claimed, view(shown).shown == 1,
      Set("reload","revoke","ms","off","contextFault").union(windowChanges).union(cuts)
        .forall(e => not(view(via(eligible,[e,"claim"])).claimed)),
      Set("reload","revoke","ms","off","contextFault","lostReply").union(windowChanges)
        .forall(e => view(via(granted,[e,"display","offer","claim","display"])).shown == 0),
      Set("provider","endpoint","nativeForm").union(cuts).forall(e => view(via(granted,[e,"display"])).shown == 1),
      events.exclude(Set("actionable","uncertainty","informational")).forall(e =>
        view(via(shown,[e,"offer","claim","display"])).shown == 1),
      view(via(initial(inbox),["informational","offer","claim","display"])).shown == 0,
      routes.exclude(Set(inbox)).forall(a => not(view(via(initial(a),[k,"offer","claim"])).claimed)),
    }
  }))
  run feedbackSubjectTest = init(inbox).expect(Set("pair","room").forall(rel => {
    val offered = via(initial({ ...inbox, kind: rel }),["uncertainty","offer"])
    val blocked = advance(offered,"disableSubject")
    val other = via(offered,["disableSender","claim","display"])
    val restored = via(blocked,["before","enableSubject","claim","display"])
    and {
      not(view(blocked).feedback), not(view(advance(blocked,"claim")).claimed),
      view(other).shown == (if (rel == "pair") 0 else 1),
      view(restored).shown == 1, view(via(blocked,["five","enableSubject","claim","display"])).shown == 0,
      view(via(offered,["claim","disableSubject","display"])).shown == 0,
      Set("reload","legacyMod").forall(k =>
        not(view(via(offered,[k,"offer","disableSubject","claim"])).claimed)),
    }
  }))
  run oldFeedbackTest = init(inbox).expect(Set("pair","room").forall(rel => {
    val candidate = via(initial({ ...inbox, kind: rel }),["legacyMod","uncertainty","offer","before"])
    val granted = advance(candidate,"claim")
    and {
      view(candidate).feedback, view(granted).claimed, view(advance(granted,"display")).shown == 1,
      Set("ms","revoke","binding","context").forall(e => {
        val denied = via(candidate,[e,"claim","display"])
        not(view(denied).claimed) and view(denied).shown == 0 and view(via(granted,[e,"display"])).shown == 1
      }),
      view(via(granted,["lostReply","reload","offer","claim","display"])).shown == 0,
    }
  }))

  run providerReplayTest = init(daemon).then(take("legacyBudget")).then(take("restart"))
    .then(take("doctor")).expect(state.diagnostic and not(state.warning) and state.bar == "")
    .then(take("start")).then(take("503")).then(take("before")).then(take("modRead"))
    .then(take("401")).expect(state.health == "login" and state.bar == "user" and not(state.warning))
    .then(take("503")).then(take("handoff")).then(take("ms")).then(take("room"))
    .expect(state.health == "retry" and state.warning).then(take("end"))
    .expect(not(state.warning) and state.diagnostic and state.bar == "")
    .then(take("provider")).expect(not(state.diagnostic))
  run forkReplayTest = init({ ...server, fork: true }).then(take("start")).then(take("tool401"))
    .then(take("noise403")).then(take("foreign401")).then(take("late403"))
    .expect(state.health == "").then(take("403")).expect(state.health == "account")
    .then(take("progress")).then(take("terminal401")).expect(state.health == "login")
    .then(take("start")).then(take("old401")).expect(state.health == "")
    .then(take("terminal403")).expect(state.health == "account").then(take("takeover"))
    .expect(state.health == "")
  run userWindowReplayTest = init(inbox).then(take("start")).then(take("authentication_failed"))
    .expect(state.health == "login").then(take("requestSucceeded")).expect(state.health == "")
    .then(take("terminal403")).expect(state.health == "account")
    .then(take("switch")).expect(state.health == "")
  run foregroundReplayTest = init(inbox).then(take("start")).then(take("lostStop"))
    .then(take("almostTen")).expect(state.health == "").then(take("ms"))
    .expect(state.health == "silent").then(take("observe")).then(take("unreadable"))
    .then(take("day")).expect(state.health == "progressUnobserved")
    .then(take("observe")).then(take("handoff")).then(take("idleProof"))
    .expect(state.health == "progressUnobserved").then(take("observe")).then(take("idleProof"))
    .expect(state.health == "" and state.bar == "")
  run childReplayTest = init(child).then(take("start")).then(take("ten")).then(take("observe"))
    .then(take("idleProof")).expect(state.health == "silent")
    .then(take("observe")).then(take("progressProof")).expect(state.health == "")
    .then(take("lostStop")).then(take("ten")).then(take("observe")).then(take("start"))
    .then(take("idleProof")).then(take("ten")).expect(state.health == "silent")
    .then(take("lostStop")).then(take("observe")).then(take("wrongProof"))
    .then(take("observe")).then(take("idleProof")).expect(state.health == "")
  run offlineReplayTest = init(child).then(take("start")).then(take("lostStop")).then(take("observe"))
    .then(take("offline")).then(take("idleProof")).then(take("day")).expect(state.health == "")
    .then(take("resume")).expect(state.health == "silent").then(take("observe"))
    .then(take("binding")).then(take("idleProof")).expect(state.health == "")
  run newSessionReplayTest = init(child).then(take("offline")).then(take("switch"))
    .then(take("start")).then(take("terminal401")).expect(state.health == "login" and state.bar == "user")
    .then(take("provider")).then(take("pause")).then(take("start")).then(take("terminal403"))
    .expect(state.health == "").then(take("resume")).expect(state.health == "account")
  run alreadyReportedReplayTest = init(server).then(take("budgetUnknown")).then(take("status"))
    .then(take("reported")).then(take("mismatch")).then(take("restart")).then(take("day"))
    .expect(state.guard == "" and not(state.route)).then(take("start")).then(take("complete")).then(take("observed"))
    .then(take("mismatch")).then(take("handoff")).then(take("oldCheck")).then(take("patrol"))
    .then(take("ping")).expect(state.guard == "" and not(state.checking))
  run startupReplayTest = init(server).then(take("complete")).then(take("mismatch"))
    .then(take("restart")).then(take("scan")).then(take("scanFailed"))
    .then(take("before")).expect(state.guard == "" and state.route)
    .then(take("ms")).expect(state.guard == "completion_pending")
    .then(take("scan")).then(take("noRole")).then(take("verified")).then(take("patrol"))
    .expect(not(state.route) and state.checking and state.guard == "")
    .then(take("role")).then(take("verified")).expect(state.route and state.guard == "completion_pending")
    .then(take("scan")).then(take("verified")).expect(not(state.checking or state.route))
    .then(take("five")).expect(state.guard == "pending")
  run roleRecoveryReplayTest = init(server).then(take("complete")).then(take("mismatch")).then(take("restart"))
    .then(take("scan")).then(take("noRole")).then(take("verified")).then(take("patrol"))
    .expect(state.checking and not(state.route) and state.bar == "")
    .then(take("role")).then(take("scan")).then(take("verified")).then(take("five"))
    .expect(not(state.checking) and state.guard == "pending")
  run missingRoleReplayTest = init(server).then(take("complete")).then(take("noRole")).then(take("restart"))
    .then(take("scan")).then(take("five")).expect(state.checking and not(state.route))
    .then(take("role")).then(take("verified")).then(take("before")).expect(state.guard == "" and state.route)
    .then(take("ms")).expect(state.guard == "completion_pending")
    .then(take("scan")).then(take("verified")).expect(not(state.checking))
    .then(take("start")).expect(state.guard == "" and not(state.route))
  run supersededReplayTest = init(server).then(take("complete")).then(take("noRole")).then(take("restart"))
    .then(take("start")).expect(not(state.checking)).then(take("role")).then(take("scan"))
    .then(take("verified")).then(take("five")).expect(state.guard == "" and not(state.route))
    .then(take("complete")).then(take("five")).expect(state.guard == "pending")
  run liveScanReplayTest = init(server).then(take("complete")).then(take("binding")).then(take("five"))
    .expect(state.guard == "unavailable" and not(state.checking)).then(take("scan")).then(take("endpoint"))
    .then(take("verified")).expect(state.guard == "").then(take("before")).expect(state.guard == "")
    .then(take("ms")).expect(state.guard == "unavailable").then(take("scan")).then(take("verified"))
    .expect(state.guard == "" and not(state.route)).then(take("five")).expect(state.guard == "pending")
  run bootScopeReplayTest = init(server).then(take("complete")).then(take("restart")).then(take("five"))
    .then(take("scan")).then(take("endpoint")).then(take("verified")).expect(state.route and state.guard == "")
    .then(take("before")).then(take("binding")).then(take("ms")).expect(state.route and state.guard == "")
    .then(take("before")).expect(state.guard == "completion_pending").then(take("noRole"))
    .then(take("endpoint")).then(take("day")).then(take("role")).expect(state.route and state.guard == "")
    .then(take("five")).expect(state.guard == "completion_pending")
  run claudeGuardReplayTest = init({ ...child, kind: "pair" }).then(take("complete")).then(take("restart"))
    .then(take("scan")).then(take("five")).expect(not(state.checking or state.route) and state.guard == "pending")
  run guardClockReplayTest = init(server).then(take("complete")).then(take("budgetUnknown"))
    .then(take("before")).then(take("budgetUnknown")).then(take("ms")).expect(state.guard == "unavailable")
    .then(take("mismatch")).expect(state.guard == "").then(take("before")).then(take("mismatch"))
    .then(take("ms")).expect(state.guard == "unavailable").then(take("handoff")).then(take("scan"))
    .then(take("mismatch")).then(take("verified")).expect(state.guard == "" and not(state.route))
    .then(take("budgetRestored")).then(take("five")).expect(state.guard == "pending")
    .then(take("observed")).then(take("complete")).then(take("day")).expect(state.guard == "")
  run pendingReplayTest = init(server).then(take("complete")).then(take("restart"))
    .then(take("scan")).then(take("handoff")).then(take("verified"))
    .expect(state.route).then(take("scan")).then(take("verified")).expect(not(state.route))
    .then(take("limited")).expect(state.guard == "limited" and state.bar == "user")
    .then(take("observed")).expect(state.guard == "")
  run limitedReplayTest = init(server).then(take("complete")).then(take("limited")).then(take("restart"))
    .expect(state.guard == "limited" and state.bar == "user").then(take("scan")).then(take("scanFailed"))
    .then(take("five")).expect(state.guard == "limited" and not(state.route)).then(take("scan"))
    .then(take("verified")).expect(state.guard == "limited" and not(state.checking))
    .then(take("budgetRestored")).expect(state.guard == "").then(take("five")).expect(state.guard == "pending")
  run expiredReplayTest = init(inbox).then(take("replacement")).then(take("ten")).then(take("timeout"))
    .then(take("legacyMod")).then(take("before")).expect(not(state.expired) and state.bar == "" and state.retained)
    .then(take("ms")).expect(state.expired and state.bar == "info")
    .then(take("user")).expect(state.bar == "user").then(take("nativeForm"))
    .expect(state.bar == "native").then(take("dismiss")).then(take("reload")).then(take("barClear"))
    .then(take("before")).then(take("restart")).expect(state.expired)
    .then(take("ms")).expect(not(state.expired) and state.retained and state.bar == "")
    .then(take("lateAnswer")).expect(not(state.retained))
  run lateSweepReplayTest = init(inbox).then(take("replacement")).then(take("day")).then(take("lateScan"))
    .expect(not(state.expired) and state.retained).then(take("oldExpired")).then(take("replacement"))
    .then(take("ten")).then(take("timeout")).then(take("five")).expect(state.expired)
    .then(take("withdraw")).expect(not(state.expired))
    .then(take("original")).then(take("ten")).then(take("timeout")).expect(not(state.expired) and state.retained)
  run questionIdsReplayTest = init(inbox).then(take("original")).then(take("ten")).then(take("timeout"))
    .then(take("askAgain")).expect(state.lastRequest == 1).then(take("returned")).then(take("askAgain"))
    .then(take("replacement")).then(take("handoff")).then(take("ten")).then(take("timeout"))
    .then(take("askAgain")).then(take("five")).expect(state.lastRequest == 3 and state.notices == 2)
    .then(take("priorAnswer")).then(take("priorWithdraw")).expect(state.notices == 1 and state.retained)
    .then(take("withdraw")).expect(not(state.expired))
  run lateBeforeSweepReplayTest = init(inbox).then(take("original")).then(take("ten"))
    .then(take("lateAnswer")).then(take("returned")).then(take("askAgain"))
    .expect(state.lastRequest == 1 and not(state.replaceable) and state.results[0].late)
    .then(take("replacement")).then(take("ten")).then(take("lateAnswer"))
    .then(take("timeout")).then(take("five")).expect(not(state.expired) and state.results[1].late)
    .then(take("replacement")).then(take("ten")).then(take("withdraw")).expect(state.results[2].phase == "withdrawn")
  run cancelReplacementReplayTest = init(inbox).then(take("original")).then(take("ten")).then(take("returned"))
    .then(take("askAgain")).expect(state.results[0].replacementId == 2)
    .then(take("priorAnswer")).expect(state.results[0].late and state.results[1].phase == "cancelled" and not(state.results[1].late))
    .then(take("ten")).then(take("timeout")).then(take("five")).then(take("priorAnswer"))
    .expect(not(state.expired) and state.lastRequest == 2)
  run withdrawReplacementReplayTest = init(inbox).then(take("original")).then(take("ten")).then(take("timeout"))
    .then(take("returned")).then(take("askAgain")).then(take("ten")).then(take("timeout"))
    .then(take("five")).expect(state.expired).then(take("priorAnswer"))
    .expect(not(state.expired) and state.results[0].late and state.results[1].phase == "withdrawn")
    .then(take("priorAnswer")).then(take("status")).expect(not(state.expired) and not(state.results[1].late))
  run separateQuestionReplayTest = init(inbox).then(take("original")).then(take("ten")).then(take("returned"))
    .then(take("askAgain")).then(take("replacement")).then(take("handoff"))
    .then(take("ten")).then(take("timeout")).then(take("five")).expect(state.notices == 2)
    .then(take("firstAnswer")).expect(state.notices == 1 and state.results[2].phase == "expired")
    .then(take("endpoint")).then(take("lateAnswer")).expect(not(state.results[2].late) and state.retained)
  run staleAnswerReplayTest = init(inbox).then(take("original")).then(take("ten")).then(take("returned"))
    .then(take("askAgain")).then(take("endpoint")).then(take("priorAnswer"))
    .expect(not(state.results[0].late) and state.results[1].phase == "active")
    .then(take("switch")).then(take("ten")).then(take("timeout")).then(take("priorAnswer"))
    .expect(not(state.results[0].late) and state.results[1].phase == "cancelled" and not(state.expired))
  run pairPauseReplayTest = init({ ...inbox, kind: "pair" }).then(take("original")).then(take("pauseRoom"))
    .expect(state.results[0].phase == "cancelled").then(take("resumeRoom")).then(take("ten"))
    .then(take("returned")).then(take("askAgain")).expect(state.lastRequest == 1 and not(state.replaceable))
    .then(take("replacement")).then(take("pauseRoom")).then(take("resumeRoom"))
    .then(take("ten")).then(take("timeout")).then(take("five"))
    .expect(not(state.expired) and state.results[1].phase == "cancelled")
  run beforePauseReplayTest = init({ ...inbox, kind: "pair" }).then(take("replacement")).then(take("ten"))
    .then(take("timeout")).then(take("pauseRoom")).then(take("five")).expect(state.retained and not(state.expired))
    .then(take("resumeRoom")).expect(state.expired).then(take("lateAnswer")).expect(not(state.retained))
  run disabledSweepReplayTest = init(inbox).then(take("replacement")).then(take("disableSender"))
    .then(take("disableWindow")).then(take("ten")).then(take("timeout")).then(take("status"))
    .expect(state.results[0].phase == "active" and not(state.retained))
    .then(take("enableWindow")).then(take("lateAnswer")).expect(state.results[0].late and state.results[0].phase == "expired")
    .then(take("enableSender")).then(take("replacement")).then(take("disableWindow")).then(take("ten"))
    .then(take("timeout")).then(take("five")).then(take("enableWindow")).expect(state.results[1].phase == "active")
    .then(take("lateScan")).expect(state.expired).then(take("five")).expect(state.retained and not(state.expired))
  run contextReplayTest = init(inbox).then(take("replacement")).then(take("ten")).then(take("timeout"))
    .then(take("five")).then(take("returned")).expect(state.expired and not(state.replaceable))
    .then(take("otherSender")).expect(not(state.expired) and not(state.withdrawable))
    .then(take("replacement")).then(take("ten")).then(take("timeout")).then(take("five"))
    .then(take("otherWindow")).expect(not(state.expired) and not(state.withdrawable))
  run endpointReplayTest = init(inbox).then(take("replacement")).then(take("ten")).then(take("timeout"))
    .then(take("five")).then(take("provider")).expect(state.expired).then(take("actionable")).then(take("offer"))
    .then(take("endpoint")).expect(not(state.expired) and state.feedback and state.withdrawable)
    .then(take("claim")).then(take("display")).then(take("lateAnswer")).expect(state.shown == 1 and state.retained)
    .then(take("withdraw")).expect(not(state.retained)).then(take("original")).then(take("ten"))
    .then(take("timeout")).then(take("returned")).expect(state.replaceable)
    .then(take("endpoint")).then(take("askAgain")).expect(not(state.replaceable) and state.lastRequest == 2)
    .then(take("withdraw")).expect(not(state.retained))
  run heldQuestionReplayTest = init(inbox).then(take("replacement")).then(take("ten")).then(take("timeout"))
    .then(take("five")).then(take("offline")).expect(not(state.expired) and state.withdrawable)
    .then(take("pause")).then(take("disableWindow")).then(take("resume")).expect(not(state.expired))
    .then(take("enableWindow")).expect(state.expired).then(take("pauseRoom")).expect(not(state.withdrawable))
    .then(take("lateAnswer")).expect(not(state.retained))
  run continuationReplayTest = init(inbox).then(take("original")).then(take("ten")).then(take("returned"))
    .then(take("continuation")).then(take("lateAnswer")).expect(state.replaceable)
    .then(take("destinationHeld")).then(take("askAgain")).expect(state.lastRequest == 1 and not(state.replaceable))
    .then(take("destinationReady")).then(take("askAgain")).then(take("ten")).then(take("timeout"))
    .then(take("almostTen")).then(take("continuation")).expect(state.lastRequest == 2 and state.expired)
    .then(take("ms")).expect(not(state.expired) and state.withdrawable)
  run receiptReplayTest = init(inbox).then(take("lostReceipt")).then(take("checkStatus")).then(take("statusDown"))
    .then(take("tick")).then(take("checkStatus")).then(take("statusOk"))
    .expect(state.receipt == "" and state.bar == "")
    .then(take("lostReceipt")).then(take("inFlight")).then(take("terminal")).then(take("checkStatus"))
    .then(take("statusOk")).expect(state.receipt == "transport")
    .then(take("retryLast")).then(take("retryLastOk")).then(take("checkStatus")).then(take("statusOk"))
    .expect(state.outstanding == 1 and state.receipt == "transport")
    .then(take("retryFirst")).then(take("lostReceipt")).then(take("retryOk")).expect(state.outstanding == 0)
    .then(take("checkStatus")).then(take("lostReceipt")).then(take("statusOk"))
    .expect(state.receipt == "transport").then(take("checkStatus")).then(take("statusOk"))
    .expect(state.receipt == "")
  run retryReplayTest = init(inbox).then(take("hostUpdate")).then(take("terminal")).then(take("terminal"))
    .then(take("retryFirst")).then(take("reload")).then(take("retryOk")).expect(state.outstanding == 2)
    .then(take("retryFirst")).then(take("retryLast")).then(take("retryLastOk")).then(take("retryLastOk"))
    .expect(state.outstanding == 1).then(take("retryOk")).then(take("checkStatus")).then(take("statusOk"))
    .expect(state.outstanding == 0 and state.receipt == "host_update")
  run queuedReplayTest = init(inbox).then(take("lostReceipt")).then(take("observeQueue")).then(take("ten"))
    .then(take("receiptExpired")).then(take("checkStatus")).then(take("statusOk"))
    .expect(state.receipt == "transport").then(take("ms")).then(take("receiptExpired"))
    .then(take("checkStatus")).then(take("statusOk")).expect(state.receipt == "")
    .then(take("hostUpdate")).then(take("checkStatus")).then(take("statusOk"))
    .expect(state.receipt == "host_update").then(take("context")).expect(state.receipt == "")
  run receiptScopeReplayTest = init({ ...inbox, kind: "pair" }).then(take("lostReceipt")).then(take("terminal"))
    .then(take("provider")).then(take("checkStatus")).then(take("statusOk"))
    .expect(state.outstanding == 1 and state.receipt == "transport")
    .then(take("prompt")).then(take("permission")).then(take("retryFirst")).then(take("promote"))
    .then(take("retryOk")).expect(state.outstanding == 1 and state.receipt == "transport")
    .then(take("retryFirst")).then(take("retryOk")).expect(state.outstanding == 0 and state.receipt == "")
    .then(take("hostUpdate")).then(take("provider")).then(take("terminal")).then(take("binding"))
    .then(take("checkStatus")).then(take("statusOk")).expect(state.receipt == "host_update" and state.outstanding == 0)
    .then(take("switch")).expect(state.receipt == "")
  run deniedReplayTest = init(inbox).then(take("denyA")).then(take("monitor")).then(take("incomplete"))
    .then(take("monitor")).then(take("monitorDown")).expect(state.notice == 1)
    .then(take("monitor")).then(take("denyB")).then(take("resolved")).then(take("submitA"))
    .expect(state.notice == 2).then(take("monitor")).then(take("stillPending")).expect(state.notice == 2)
    .then(take("monitor")).then(take("resolved")).expect(state.notice == 0 and state.bar == "")
    .then(take("denyA")).then(take("sendingNotice")).then(take("denyA")).then(take("submitA")).expect(state.notice == 1)
    .then(take("sendingNotice")).then(take("submitA")).expect(state.notice == 0)
    .then(take("denyB")).then(take("context")).expect(state.notice == 0)
  run legacyReplayTest = init(inbox).then(take("legacyMod")).then(take("denyA")).then(take("lostReceipt"))
    .then(take("monitor")).then(take("resolved")).then(take("checkStatus")).then(take("statusOk"))
    .expect(state.notice == 1 and state.receipt == "transport")
    .then(take("reload")).then(take("checkStatus")).then(take("statusOk"))
    .expect(state.notice == 0 and state.receipt == "").then(take("denyB")).then(take("monitor"))
    .then(take("resolved")).expect(state.notice == 0)
  run legacyDeniedReplayTest = init(inbox).then(take("legacyMod")).then(take("denyB"))
    .then(take("leave")).then(take("rejoin")).then(take("endpoint")).then(take("monitor")).then(take("resolved"))
    .expect(state.notice == 2 and state.bar == "notice")
    .then(take("info")).expect(state.bar == "info" and state.notice == 2)
    .then(take("switch")).expect(state.notice == 0 and state.bar == "")
    .then(take("reload")).then(take("denyB")).then(take("endpoint")).expect(state.notice == 0)
  run outageReplayTest = init(inbox).then(take("checkStatus")).then(take("tick")).then(take("statusDown"))
    .expect(state.bar == "").then(take("checkStatus")).then(take("tick")).then(take("statusDown"))
    .expect(state.bar == "unreachable").then(take("checkStatus")).then(take("statusOk"))
    .then(take("contextFault")).then(take("info")).expect(state.bar == "contextFault")
    .then(take("user")).expect(state.bar == "user").then(take("off")).expect(state.bar == "off")
  run toastReplayTest = init(inbox).then(take("actionable")).then(take("status")).then(take("modRead"))
    .expect(state.shown == 0 and state.feedback).then(take("offer")).then(take("handoff")).then(take("claim"))
    .expect(not(state.claimed)).then(take("offer")).then(take("before")).then(take("claim")).then(take("display"))
    .then(take("reload")).then(take("repeat")).then(take("offer")).then(take("claim")).then(take("display"))
    .expect(state.shown == 1).then(take("uncertainty")).then(take("offer")).then(take("five"))
    .then(take("claim")).then(take("display")).expect(state.shown == 0 and not(state.claimed))
    .then(take("actionable")).then(take("offer")).then(take("claim")).then(take("context")).then(take("display"))
    .expect(state.shown == 0 and state.claimed)
  run feedbackSubjectReplayTest = init({ ...inbox, kind: "pair" }).then(take("uncertainty"))
    .then(take("offer")).then(take("disableSender")).then(take("claim")).then(take("display"))
    .expect(not(state.claimed or state.feedback) and state.shown == 0)
    .then(take("enableSender")).then(take("claim")).then(take("display")).expect(state.shown == 1)
    .then(take("promote")).then(take("uncertainty")).then(take("offer")).then(take("disableSender"))
    .then(take("disableSubject")).then(take("claim")).expect(not(state.claimed))
    .then(take("enableSubject")).then(take("claim")).then(take("display")).expect(state.shown == 1)
  run feedbackReplayTest = init(inbox).then(take("legacyMod")).then(take("uncertainty"))
    .then(take("offer")).then(take("claim")).expect(state.claimed and not(state.feedback))
    .then(take("five")).then(take("display")).expect(state.shown == 1)
    .then(take("reload")).then(take("uncertainty")).then(take("offer")).then(take("claim"))
    .then(take("five")).then(take("display")).expect(state.shown == 0 and state.claimed)
    .then(take("actionable")).then(take("offer")).then(take("claim")).then(take("lostReply"))
    .then(take("restart")).then(take("offer")).then(take("claim")).then(take("display"))
    .expect(state.shown == 0 and state.claimed and not(state.feedback))
}
