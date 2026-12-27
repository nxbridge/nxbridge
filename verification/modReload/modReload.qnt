module modReload {



  type Ticket = { phase: str, at: int, used: int, unknowns: int, force: bool, retry: str, blocked: int, turns: int }
  type Lease = { id: int, key: int, native: int, invoked: bool, at: int, boundary: int, trigger: str, oldCount: int }
  type Result = { id: int, kind: str }
  type Refresh = { phase: str, key: int, native: int, member: int, since: int, launchSince: int, at: int, proof: int,
    continuity: int, synced: bool, stops: int, launches: int }
  type Book = {
    now: int, beat: int, since: int, key: int, native: int, current: bool, broker: str, managed: bool, enabled: bool, member: int,
    continuity: int, proof: int, work: Set[str], boundary: int, clean: bool,
    route: str, inbox: str, writers: Set[str], markerUntil: int, queued: bool,
    offered: int, firstClean: int, eligible: int, paused: bool, legacyOnly: bool,
    localCompact: bool, compact: bool, probe: str, serial: int, ledger: Ticket, lease: Lease,
    localUsed: int, token: int, command: int, held: int, legacyCommand: bool, commandAt: int, checking: int, runs: int,
    receipt: Result, prior: Result, bg: Refresh
  }
  pure val emptyTicket = { phase: "", at: -1, used: 0, unknowns: 0, force: false, retry: "", blocked: 0, turns: 0 }
  pure val emptyLease = { id: 0, key: 0, native: 0, invoked: false, at: -1, boundary: 0, trigger: "", oldCount: 0 }
  pure val emptyResult = { id: 0, kind: "" }
  pure val emptyRefresh = { phase: "", key: 0, native: 0, member: 0, since: -1, launchSince: -1, at: -1, proof: 0,
    continuity: 0, synced: false, stops: 0, launches: 0 }
  pure val initial = {
    now: 0, beat: 0, since: 0, key: 1, native: 1, current: false, broker: "live", managed: false, enabled: true, member: 1,
    continuity: 1, proof: 1, work: Set(), boundary: 0, clean: false,
    route: "", inbox: "", writers: Set(), markerUntil: -1, queued: false,
    offered: -1, firstClean: -1, eligible: 0, paused: false, legacyOnly: false,
    localCompact: false, compact: false, probe: "", serial: 0, ledger: emptyTicket, lease: emptyLease,
    localUsed: 0, token: 0, command: 0, held: 0, legacyCommand: false, commandAt: -1, checking: 0, runs: 0,
    receipt: emptyResult, prior: emptyResult, bg: emptyRefresh
  }
  pure val delays = Map("ms1"->1,"ms19999"->19999,"ms20000"->20000,"ms60000"->60000,
    "ms119999"->119999,"ms120000"->120000,"ms299999"->299999)
  pure val priorReservations = Map("oldReserved1"->1,"oldReserved2"->2,"oldReserved3"->3)
  pure val routes = Set("pair","room","notice")
  pure val localBlockers = Set("turn","tool","form","agent","workflow")
  pure val workloads = localBlockers.union(Set("scheduled","question","watching","unverified"))
  pure val probes = Set("probeTurn","probeStatus","probeError","probeBusy","oldProbe")
  pure val writers = Set("write","samePid")
  pure val releases = Map("endWrite"->"write","endOther"->"samePid")
  pure val outcomes = Set("unknown","executed","unavailable","deferred","force_required","auto_refused","manual_required")
  pure val terminal = Set("executed","unavailable","unconfirmed_limit","legacy")
  pure val refreshEvents = Set("arm","resync","syncBusy","synced","locked","syncUnavailable","preflight","stop","retryStop",
    "originalGone","launch","launched","verifyNew","verifyOld","mismatch","settleDetached")
  pure val events = delays.keys().union(priorReservations.keys()).union(routes).union(workloads).union(probes).union(outcomes).union(refreshEvents).union(
    writers.union(releases.keys())).union(
    Set("waiting","offer","olderMod","repeatEnd","pause","unpause","oldReserve","marker","queue","dequeue","beat","newVersion","upgrade","rebind","managed","adopt","rejoin","disable","enable","idle","cleanTurn",
      "compact","compactGrant","compactEnd","submit","deliveryUnknown","observed","reserve","accepted","invoke","cancel",
      "checkCommand","commandEnded","sourceExited",
      "report","lateReport","crash","hostReturned","legacy","drain","seal","acquire","resume","read"))

  pure def live(s: Book): bool = s.broker == "live"
  pure def fresh(s: Book): bool = s.now - s.beat < 120000
  pure def stale(s: Book): bool = not(s.current) and fresh(s) and s.now - s.since >= 20000
  pure def owns(s: Book): bool = s.managed and s.bg.member == s.member and s.bg.native == s.native
  pure def committed(s: Book): bool = Set("stopping","stopped","launching","verifying","mismatch").contains(s.bg.phase)


  pure def physical(s: Book): bool =
    s.bg.phase == "stopping" or (s.bg.launches > 0 and committed(s))
  pure def reserved(s: Book): bool = s.lease.id > 0 and s.lease.key == s.key
  pure def phase(s: Book): str = if (reserved(s)) "reserved" else s.ledger.phase





  pure def writing(s: Book): bool = routes.contains(s.inbox) or s.writers != Set() or s.now < s.markerUntil
  pure def noWriter(s: Book): bool =
    live(s) and s.enabled and not(writing(s)) and not(s.compact) and
      s.held == 0 and (s.lease.id == 0 or s.lease.invoked)
  pure def reloadReady(s: Book): bool = noWriter(s) and not(s.paused or s.queued or s.localCompact) and s.lease.id == 0

  pure def userWindow(s: Book): bool =
    not(s.managed or s.current) and reloadReady(s) and s.work == Set() and s.bg.phase == "" and
      s.ledger.blocked <= s.ledger.used
  pure def openWindow(s: Book): bool =
    userWindow(s) and not(s.legacyOnly or terminal.contains(phase(s)))

  pure def openTime(s: Book, delta: int): int = {
    val unmarked = if (s.markerUntil > s.now) s.markerUntil else s.now
    val start = if (s.lease.id > 0 and s.lease.at + 120000 > unmarked) s.lease.at + 120000 else unmarked
    val end = if (s.now + delta < s.beat + 120000) s.now + delta else s.beat + 120000
    if (s.firstClean >= 0 and start < end and openWindow(expire({ ...s, now: start }))) end - start else 0
  }
  pure def brokerFree(s: Book): bool = noWriter(s) and s.inbox == "" and not(s.localCompact)
  pure def mayCompact(s: Book): bool = noWriter(s) and not(committed(s))
  pure def vacant(s: Book): bool = brokerFree(s) and s.lease.id == 0
  pure def deliverable(s: Book): bool = brokerFree(s) and not(committed(s))
  pure def freeLocal(s: Book): bool = s.clean and not(s.localCompact) and s.work.intersect(localBlockers) == Set()
  pure def opportunity(s: Book): bool =
    reloadReady(s) and not(s.legacyOnly or committed(s)) and stale(s) and s.bg.phase == "" and not(terminal.contains(phase(s))) and freeLocal(s) and
      s.boundary > s.ledger.used and s.boundary > s.localUsed
  pure def changed(s: Book): Book = { ...s, probe: "", proof: s.proof + 1 }


  pure def probeAt(s: Book, e: str): Book = {
    val trigger = if (e == "probeTurn") "turn" else "status"
    val t = s.ledger
    if (not(opportunity(s)) or (t.retry != "" and t.retry != trigger)) { ...s, probe: "" }
    else if (e == "probeError" or e == "probeBusy") {
      val extra = if (t.blocked == s.boundary) 0 else 1
      { ...s, probe: "", ledger: { ...t, blocked: s.boundary, turns: t.turns + extra } }
    }
    else { ...s, probe: trigger }
  }
  pure def reserve(s: Book): Book = {
    val lease = { id: s.serial + 1, key: s.key, native: s.native, invoked: false, at: s.now, boundary: s.boundary, trigger: s.probe, oldCount: 0 }
    val t = s.ledger
    if (s.probe == "" or not(opportunity(s))) s
    else { ...s, serial: lease.id, lease: lease, ledger: { ...t, used: s.boundary }, probe: "", token: 0 - lease.id }
  }

  pure def resolve(s: Book, kind: str): Book = {
    val t = s.ledger
    val n = if (kind == "unknown") t.unknowns + 1 else 0
    val denied = kind == "auto_refused"
    val p = if (n >= 3) "unconfirmed_limit"
      else if (kind == "manual_required" or (denied and t.retry != "")) "unavailable" else kind
    val retry = if (denied and t.retry == "") (if (s.lease.trigger == "turn") "status" else "turn") else t.retry
    val result = { ...t, phase: p, at: s.now, unknowns: n, retry: retry, force: t.force or kind == "force_required" }
    { ...s, lease: emptyLease, token: 0, ledger: if (reserved(s)) result else t }
  }

  pure def expire(s: Book): Book =
    if (live(s) and s.lease.id > 0 and s.now - s.lease.at >= 120000) resolve(s,"unknown") else s
  pure def resultOf(s: Book, r: Result): Book = {
    val returned = if (s.held == r.id) { ...s, held: 0 } else s
    if (r.id == 0 or not(live(s))) s
    else if (r.id == s.lease.id and s.lease.native == s.native) resolve(returned,r.kind)
    else returned
  }
  pure def invoke(s: Book): Book =
    if (live(s) and s.enabled and not(s.paused or s.legacyOnly) and reserved(s) and s.token == s.lease.id and s.held == 0 and
        s.boundary == s.lease.boundary and freeLocal(s) and stale(s) and not(writing(s)) and not(s.queued) and not(s.compact))
      { ...s, command: s.token, held: s.token, legacyCommand: false, lease: { ...s.lease, invoked: true }, commandAt: s.now, token: 0, runs: s.runs + 1 }
    else s



  pure def predecessor(s: Book, n: int): Book = {
    val t = { ...emptyTicket, used: n, unknowns: n }
    val l = { id: n, key: s.key, native: s.native, invoked: true, at: s.now, boundary: n, trigger: "turn", oldCount: n }
    { ...s, broker: "sealed", serial: n, boundary: n, ledger: t, lease: l, command: n, held: n, legacyCommand: true, commandAt: s.now, runs: n }
  }

  pure def recoverSync(b: Refresh): Refresh = if (b.phase == "syncing") { ...b, phase: "waiting" } else b
  pure def activate(s: Book): Book = {
    val t = s.ledger
    val l = s.lease
    val migrated = if (l.oldCount > 0) { ...t, unknowns: l.oldCount - 1 } else t
    expire({ ...s, broker: "live", lease: { ...l, oldCount: 0 }, ledger: migrated,
      compact: s.compact and s.localCompact, bg: recoverSync(s.bg) })
  }



  pure def needsRecovery(s: Book): bool = {
    val t = s.ledger
    val at = if (t.at >= 0) t.at else s.since
    val noBoundary = not(s.clean) or s.boundary <= t.used
    Set("unavailable","unconfirmed_limit").contains(t.phase) or
      (s.now - at >= 120000 and (t.phase == "executed" or t.phase == "legacy" or noBoundary))
  }
  pure def refresh(s: Book, e: str): Book = {
    val b = s.bg
    val p = b.phase
    val authorized = owns(s) and s.enabled and not(s.paused)
    val idle = authorized and vacant(s) and stale(s) and s.work == Set() and b.key == s.key
    val old = s.now - b.at >= 120000
    if (e == "arm" and p == "" and s.managed and not(s.paused) and vacant(s) and stale(s) and needsRecovery(s))
      { ...s, probe: "", bg: { ...emptyRefresh, phase: "waiting", member: s.member, native: s.native, key: s.key, since: s.now, at: s.now } }

    else if (e == "resync" and idle and p == "waiting") { ...s, bg: { ...b, phase: "syncing" } }
    else if ((e == "syncBusy" or e == "locked") and p == "syncing") { ...s, bg: { ...b, phase: "waiting" } }

    else if (e == "syncUnavailable" and p == "syncing" and authorized)
      { ...s, bg: { ...b, phase: "update", at: s.now } }
    else if (e == "synced" and p == "syncing" and authorized)
      { ...s, bg: { ...b, phase: "prepared", synced: true } }

    else if (e == "preflight" and idle and (p == "prepared" or (p == "stopping" and old)))
      { ...s, bg: { ...b, proof: s.proof } }
    else if (e == "stop" and p == "prepared" and idle and b.synced and b.proof == s.proof)
      { ...s, bg: { ...b, phase: "stopping", at: s.now, continuity: s.continuity, stops: 1, proof: 0 } }
    else if (e == "retryStop" and p == "stopping" and idle and old and b.stops == 1 and
        b.proof == s.proof and b.continuity == s.continuity)
      { ...s, bg: { ...b, at: s.now, stops: 2, proof: 0 } }

    else if (e == "originalGone" and p == "stopping")
      { ...s, bg: if (owns(s)) { ...b, phase: if (s.current) "verifying" else "stopped", at: s.now } else emptyRefresh }

    else if (e == "preflight" and p == "stopped" and authorized and vacant(s) and not(s.current) and s.work == Set())
      { ...s, bg: { ...b, key: s.key, synced: b.synced and b.key == s.key } }
    else if (e == "launch" and p == "stopped" and authorized and vacant(s) and not(s.current) and
        s.work == Set() and b.key == s.key)
      { ...s, bg: { ...b, phase: "launching", at: s.now, launchSince: s.now, launches: 1 } }
    else if (e == "launched" and p == "launching")
      { ...s, bg: { ...b, phase: "verifying", at: s.now } }
    else if (e == "mismatch" and p == "verifying" and authorized and b.key == s.key)
      { ...s, bg: { ...b, phase: "mismatch" } }
    else if (e == "settleDetached" and committed(s) and
        (not(owns(s)) or (p == "verifying" and b.key != s.key and not(s.current)))) { ...s, bg: emptyRefresh }
    else if (e == "verifyNew" and Set("verifying","mismatch").contains(p) and authorized and (s.current or b.key == s.key))
      { ...s, bg: emptyRefresh, current: true, beat: s.now, legacyOnly: false }
    else if (e == "verifyOld" and p == "verifying" and old and authorized and s.key == b.key and not(s.current)) {
      val nextBg = if (b.synced) { ...b, phase: "update" } else emptyRefresh
      { ...s, bg: nextBg, beat: s.now }
    }
    else s
  }



  pure def advance(s: Book, e: str): Book = {
    if (delays.keys().contains(e)) {
      val delta = delays.get(e)
      expire({ ...s, now: s.now + delta, eligible: s.eligible + openTime(s,delta) })
    }
    else if ((e == "drain" and live(s)) or e == "seal" or e == "acquire") {
      val mode = if (e == "drain") "draining" else if (e == "seal") "sealed" else "acquiring"
      changed({ ...s, broker: mode, route: "", token: 0 })
    }
    else if (e == "resume" and not(live(s))) activate(s)
    else if (e == "crash") { ...s, probe: "", localUsed: 0, token: 0, receipt: emptyResult, clean: false }
    else if (e == "hostReturned" and live(s) and (not(s.legacyCommand) or s.current)) { ...s, command: 0, held: 0 }
    else if (outcomes.contains(e) and s.command > 0)
      { ...s, receipt: { id: s.command, kind: e }, command: 0 }


    else if (e == "compact" and not(s.localCompact) and not(s.compact))
      changed({ ...s, localCompact: true, compact: mayCompact(s) })
    else if (e == "compactEnd" and s.localCompact)
      changed({ ...s, localCompact: false, compact: s.compact and not(live(s)) })
    else if (workloads.contains(e))
      changed({ ...s, work: s.work.union(Set(e)), clean: s.clean and e != "turn" and e != "workflow" })
    else if (e == "idle") changed({ ...s, work: Set() })
    else if (e == "cleanTurn") {
      val t = changed({ ...s, work: s.work.exclude(Set("turn","workflow")), boundary: s.boundary + 1, clean: true })
      if (t.offered >= 0 and t.now > t.offered and t.firstClean < 0 and openWindow(t) and stale(t))
        { ...t, firstClean: t.now } else t
    }

    else if (e == "repeatEnd") s
    else if (not(live(s))) s
    else if (priorReservations.keys().contains(e) and s.serial == 0 and opportunity(s))
      predecessor(s,priorReservations.get(e))
    else if (e == "checkCommand" and s.held > 0) { ...s, checking: s.held }
    else if (((e == "commandEnded" and (not(s.legacyCommand) or s.current)) or e == "sourceExited") and s.checking > 0 and s.checking == s.held)
      { ...s, checking: 0, command: 0, held: 0 }
    else if (e == "beat") {
      val t = if (fresh(s)) s else changed({ ...s, continuity: s.continuity + 1 })
      { ...t, beat: s.now }
    }
    else if (e == "upgrade" or e == "rebind" or e == "newVersion") {
      val t = changed(s)
      val b = s.bg
      val nextBg = if (not(committed(s)) or (e == "rebind" and not(physical(s)))) emptyRefresh
        else if (b.phase == "stopped" and e == "newVersion") { ...b, phase: "verifying", at: s.now } else b
      { ...t, current: e == "newVersion", key: s.key + 1, since: s.now, beat: s.now, route: "",
        native: if (e == "rebind") s.native + 1 else s.native,
        legacyOnly: e == "upgrade" and s.legacyOnly,
        clean: s.clean and e != "rebind", continuity: if (e == "rebind") s.continuity + 1 else s.continuity,
        ledger: emptyTicket, offered: -1, firstClean: -1, eligible: 0, localUsed: 0, bg: nextBg }
    }
    else if (e == "managed" or e == "adopt" or e == "rejoin") {
      val t = changed(s)
      { ...t, managed: e != "adopt", member: s.member + 1, continuity: s.continuity + 1, route: "",
        offered: -1, firstClean: -1, eligible: 0,
        bg: if (physical(s)) s.bg else emptyRefresh }
    }
    else if (e == "enable" or e == "disable")
      changed({ ...s, enabled: e == "enable", bg: if (e == "enable" and not(s.enabled)) recoverSync(s.bg) else s.bg })
    else if (routes.contains(e) and deliverable(s)) { ...s, route: e }
    else if (e == "submit" and s.route != "" and deliverable(s))
      changed({ ...s, inbox: s.route, route: "" })
    else if (e == "deliveryUnknown" and routes.contains(s.inbox)) { ...s, inbox: "unknown" }
    else if (e == "observed") changed({ ...s, inbox: "" })
    else if (writers.contains(e) and s.held == 0) changed({ ...s, writers: s.writers.union(Set(e)) })
    else if (releases.keys().contains(e)) { ...s, writers: s.writers.exclude(Set(releases.get(e))) }
    else if (e == "marker" and s.held == 0) changed({ ...s, markerUntil: s.now + 20000 })

    else if (e == "queue" or e == "dequeue") { ...s, queued: e == "queue" }
    else if (e == "pause" or e == "unpause")
      changed({ ...s, paused: e == "pause", bg: if (e == "unpause" and s.paused) recoverSync(s.bg) else s.bg })
    else if (e == "olderMod" and not(s.current)) { ...s, legacyOnly: true }
    else if ((e == "offer" or e == "waiting") and s.offered < 0 and not(s.legacyOnly) and stale(s) and reloadReady(s))
      { ...s, offered: s.now }
    else if (e == "compactGrant" and s.localCompact and mayCompact(s))
      changed({ ...s, compact: true })
    else if (probes.contains(e)) probeAt(s,e)

    else if (e == "oldReserve" and s.lease.id == 0) {
      val t = reserve(s)
      if (t.lease.id == 0) t else
        { ...t, token: 0, lease: { ...t.lease, invoked: true }, held: t.lease.id, command: t.lease.id,
          legacyCommand: true, commandAt: t.now, localUsed: t.boundary, runs: t.runs + 1 }
    }
    else if (e == "reserve") reserve(s)
    else if (e == "accepted" and s.lease.id > 0 and s.token == 0 - s.lease.id)
      { ...s, token: s.lease.id, localUsed: if (reserved(s)) s.lease.boundary else s.localUsed }
    else if (e == "invoke") invoke(s)
    else if (e == "cancel" and s.token > 0 and s.token == s.lease.id and not(s.lease.invoked)) resolve(s,"deferred")
    else if (e == "report" and s.receipt.id > 0) {
      val t = resultOf(s,s.receipt)
      { ...t, prior: s.receipt, receipt: emptyResult }
    }
    else if (e == "lateReport") resultOf(s,s.prior)

    else if (e == "legacy" and s.enabled and not(s.paused) and s.ledger == emptyTicket and stale(s))
      { ...s, ledger: { ...emptyTicket, phase: "legacy", at: s.now } }
    else if (refreshEvents.contains(e)) refresh(s,e)
    else s
  }



  type Row = { code: str, since: int, visible: bool, timed: bool }
  pure def row(s: Book): Row = {
    val b = s.bg
    val p = phase(s)
    val pending = b.phase != ""


    val detached = pending and not(owns(s))
    val start = if (b.launchSince >= 0) b.launchSince else if (b.since >= 0) b.since else b.at
    val explain = detached and physical(s) and s.now - start >= 300000
    val timeout = Set("stopping","launching","verifying").contains(b.phase) and s.now - b.at >= 120000
    val code = if (not(s.enabled)) ""
      else if (detached) (if (explain) "claude_mod_restart" else "")
      else if (s.held > 0 and s.lease.id == 0) "commandPending"
      else if (s.current and fresh(s) and not(pending)) ""
      else if (b.phase == "update") "nxbridge update"
      else if (b.phase == "mismatch") "restartFact"
      else if (pending) "claude_mod_restart"
      else if (not(fresh(s))) "mod_missing"
      else if (userWindow(s) and (if (terminal.contains(p)) p != "executed" or s.now - s.ledger.at >= 120000
          else s.legacyOnly or s.firstClean >= 0 and s.eligible >= 300000)) "userStep"
      else "mod_stale"
    val since = if (code == "") -1 else if (explain) start else if (code == "commandPending") s.commandAt
      else if (pending) b.since else if (code == "mod_missing") s.beat + 120000 else s.since
    val automatic = Set("mod_stale","mod_missing","claude_mod_restart","commandPending").contains(code)
    val visible = code != "" and code != "mod_stale" and (not(automatic) or s.now - since >= 300000)
    { code: code, since: since, visible: visible, timed: visible and automatic and not(timeout or explain) }
  }
  type Frame = { phase: str, used: int, localUsed: int, unknowns: int, blocked: int, force: bool, retry: str,
    leased: bool, active: bool, runs: int, inbox: str, localCompact: bool, compact: bool, deliverable: bool, refresh: str,
    stops: int, launches: int, tracked: bool, current: bool, row: Row }
  pure def view(s: Book): Frame =
    { phase: phase(s), used: s.ledger.used, localUsed: s.localUsed, unknowns: s.ledger.unknowns,
      blocked: s.ledger.turns, force: s.ledger.force, retry: s.ledger.retry,
      leased: s.lease.id > 0, active: s.command > 0, runs: s.runs, inbox: s.inbox, localCompact: s.localCompact, compact: s.compact,
      deliverable: deliverable(s), refresh: if (owns(s)) s.bg.phase else "",
      stops: s.bg.stops, launches: s.bg.launches, tracked: committed(s), current: s.current, row: row(s) }
  var book: Book
  var state: Frame
  var event: str
  action init = all { book' = initial, state' = view(initial), event' = "init" }
  action take(e: str): bool = all { book' = advance(book,e), state' = view(advance(book,e)), event' = e }
  action step = { nondet e = events.oneOf() take(e) }

  run physicalReturnTest = init.expect({
    val local = advance(executing,"executed")
    val early = via(local,["checkCommand","commandEnded"])
    val rebound = advance(reservedOnce,"rebind")
    and {
      not(deliverable(local)), not(advance(local,"compact").compact),
      phase(advance(early,"report")) == "executed",
      phase(via(early,["ms120000","report"])) == "unknown",
      via(rebound,["invoke","cancel"]).runs == 0, deliverable(advance(rebound,"cancel")),
      advance(rebound,"cancel").ledger == emptyTicket,
      not(deliverable(advance(executing,"cancel"))),
      Set("hostReturned","commandEnded","sourceExited").forall(e => {
        val free = via(executing,["checkCommand",e])
        deliverable(free) and advance(free,"compact").compact and not(vacant(free)) and
          claim(advance(free,"cleanTurn")).lease == executing.lease and
          phase(via(free,["compact","ms120000"])) == "unknown"
      }),
    }
  })

  pure def via(s: Book, path: List[str]): Book = path.foldl(s,(b,e) => advance(b,e))
  pure val stable = advance(initial,"ms20000")
  pure val ready = advance(stable,"cleanTurn")
  pure def claim(s: Book): Book = via(s,["probeStatus","reserve","accepted"])
  pure def attempt(s: Book, kind: str): Book =
    via(s,["cleanTurn","probeTurn","reserve","accepted","invoke",kind,"report"])
  pure def unknown(s: Book, n: int): Book = 1.to(n).fold(s,(b,_) => attempt(b,"unknown"))
  pure val reservedOnce = claim(ready)
  pure val executing = advance(reservedOnce,"invoke")
  pure val unavailable = attempt(stable,"unavailable")
  pure val armed = via(unavailable,["managed","arm"])
  pure val checked = via(armed,["resync","synced","preflight"])
  pure val stopping = advance(checked,"stop")
  pure val launching = via(stopping,["originalGone","launch"])


  run exclusionTest = init.expect(routes.forall(route => {
    val prepared = advance(ready,route)
    val written = advance(prepared,"submit")
    val locked = claim(prepared)
    and {
      written.inbox == route, locked.lease.id != 0,
      not(advance(written,"compact").compact),
      via(written,["compact","deliveryUnknown","compactGrant"]).compact,
      via(written,["deliveryUnknown","compact","compactEnd"]).inbox == "unknown",
      advance(locked,"submit").inbox == "", advance(advance(locked,"invoke"),"submit").inbox == "",
      Set(written,advance(prepared,"compact")).forall(s =>
        claim(s).lease.id == 0 and advance(s,"submit").inbox == s.inbox),
      claim(advance(written,"observed")).lease.id > 0,
      advance(advance(ready,"probeTurn"),route).probe == "turn",
      via(ready,["probeTurn",route,"submit","observed","reserve"]).lease.id == 0,
    }
  }) and localBlockers.forall(e =>
    advance(advance(reservedOnce,e),"invoke").runs == 0 and
    via(ready,["probeStatus",e,"reserve"]).lease.id == 0) and
    via(reservedOnce,["compact","invoke"]).runs == 0 and
    advance(claim(advance(ready,"scheduled")),"invoke").runs == 1)

  run reloadAfterWriteTest = init.expect(routes.forall(route => {
    val busy = via(ready,[route,"submit"])
    val pending = advance(busy,"deliveryUnknown")
    val restored = via(pending,["seal","acquire","resume"])
    val result = via(claim(restored),["invoke","executed","report"])
    val restart = via(unavailable,["managed",route,"submit","deliveryUnknown","arm","resync","synced","preflight","stop"])
    and {
      not(reloadReady(busy)), not(vacant(pending)), reloadReady(restored),
      result.runs == 1, result.inbox == "unknown", result.held == 0,
      claim(result).lease.id == 0, advance(result,"submit").inbox == "unknown",
      advance(result,"observed").inbox == "", restart.bg.stops == 0, restart.inbox == "unknown",
      Set("seal","disable","compact","agent","turn").forall(e =>
        advance(claim(advance(restored,e)),"invoke").runs == 0),
    }
  }))
  run earlyDeliveryTest = init.expect(routes.forall(route => Set("observed","deliveryUnknown").forall(receipt => {
    val submitted = via(ready,[route,"submit","write","samePid",receipt])
    val remaining = advance(submitted,"endWrite")
    val marked = via(remaining,["marker","endOther","seal","resume","ms19999"])
    val released = advance(marked,"ms1")
    and {
      Set(submitted,remaining,marked).forall(s => not(reloadReady(s)) and claim(s).lease.id == 0),
      via(released,["oldProbe","oldReserve"]).runs == 1,
      advance(claim(released),"invoke").runs == 1,
    }
  })) and Set("write","samePid","marker","queue").forall(e =>
    via(ready,["probeTurn",e,"reserve"]).lease.id == 0 and
    via(ready,["oldProbe",e,"oldReserve"]).runs == 0 and
    advance(advance(reservedOnce,e),"invoke").runs == 0))
  run waitingStepTest = init.expect({
    val idle = via(stable,["waiting","ms299999","beat","ms1","waiting","repeatEnd"])
    val before = via(idle,["cleanTurn","ms60000","beat","ms60000","beat","ms60000","beat","ms119999","beat"])
    val due = advance(before,"ms1")
    not(row(idle).visible) and not(row(before).visible) and row(due).code == "userStep" and row(due).since == 0 and
      Set("managed","turn","write","marker","queue","compact","pause","disable").forall(e => row(advance(due,e)).code != "userStep") and
      via(due,["cleanTurn","oldProbe","oldReserve"]).runs == 1
  })
  run windowAuthorityTest = init.expect({
    val manual = attempt(stable,"manual_required")
    val old = advance(stable,"olderMod")
    val eligible = via(stable,["offer","ms1","cleanTurn"])
    val lost = via(eligible,["ms299999","beat","ms1"])
    val pending = via(claim(eligible),["ms60000","beat"])
    and {
      lost.eligible == 100000, not(row(lost).visible),
      via(eligible,["marker","ms60000"]).eligible == 40000,
      advance(pending,"ms120000").eligible == 60000,
      via(pending,["ms60000","ms60000"]).eligible == advance(pending,"ms120000").eligible,
      via(pending,["invoke","ms120000"]).eligible == 0,
      Set(manual,unavailable,old).forall(s => row(s).code == "userStep" and
        Set("pause","turn","write","tool","disable","compact","queue").forall(e => row(advance(s,e)).code != "userStep")),
      via(old,["cleanTurn","probeStatus","reserve","accepted","invoke"]).runs == 0,
      not(advance(old,"rebind").legacyOnly), not(via(old,["newVersion","upgrade"]).legacyOnly),
      advance(old,"upgrade").legacyOnly,
      via(reservedOnce,["pause","invoke"]).runs == 0,
      via(checked,["pause","stop"]).bg.stops == 0, via(checked,["pause","unpause","stop"]).bg.stops == 0,
      via(checked,["pause","unpause","preflight","stop"]).bg.stops == 1,
      via(stopping,["pause","originalGone","launch"]).bg.launches == 0,
    }
  })
  run endEligibilityTest = init.expect({
    val offered = advance(stable,"offer")
    val eligible = via(offered,["ms1","cleanTurn"])
    val stops = Map("pause"->"unpause","disable"->"enable","write"->"endWrite","queue"->"dequeue",
      "turn"->"idle","tool"->"idle","compact"->"compactEnd")
    and {
      via(offered,["cleanTurn","ms1","repeatEnd"]).firstClean == -1,
      via(stable,["cleanTurn","offer","ms1","repeatEnd"]).firstClean == -1,
      via(eligible,["upgrade","ms20000","offer","ms1","repeatEnd"]).firstClean == -1,
      row(advance(stable,"olderMod")).code == "userStep",
      stops.keys().forall(k => {
        val resumed = via(eligible,["ms19999",k,"ms299999",stops.get(k),"beat","repeatEnd"])
        val missed = via(offered,["ms1",k,"cleanTurn",stops.get(k),"repeatEnd"])
        resumed.eligible == 19999 and not(row(resumed).visible) and
          (k == "turn" or missed.firstClean == -1)
      })
    }
  })
  run compactBoundaryTest = init.expect({
    val early = via(ready,["probeStatus","reserve","compact","accepted"])
    val late = advance(reservedOnce,"compact")
    val active = advance(ready,"compact")
    and {
      Set(early,late).forall(s =>
        s.localCompact and not(s.compact) and advance(s,"invoke").runs == 0 and
          via(s,["cancel","compactGrant"]).compact),
      via(active,["drain","resume"]).compact,
      Set("drain","seal","acquire").forall(e => {
        val returned = via(active,[e,"compactEnd"])
        val back = advance(returned,"resume")
        returned.compact and not(returned.localCompact) and not(back.compact) and deliverable(back)
      }),
    }
  })
  run probeTest = init.expect({
    val early = via(initial,["cleanTurn","ms19999"])
    val denied = via(ready,["probeBusy","reserve","probeError","reserve"])
    val retried = claim(denied)
    and {
      claim(early).lease.id == 0, claim(advance(early,"ms1")).lease.id != 0,
      denied.ledger.used == 0, denied.localUsed == 0, denied.ledger.turns == 1,
      denied.ledger.unknowns == 0, retried.ledger.used == 1, retried.localUsed == 1,
      advance(retried,"invoke").runs == 1,
      claim(via(ready,["workflow","idle"])).lease.id == 0,
      claim(via(ready,["agent","idle"])).lease.id != 0,
      via(executing,["executed","accepted","invoke"]).runs == 1,
      via(reservedOnce,["turn","cancel","idle","probeStatus","reserve"]).lease.id == 0,
    }
  })

  run expiryTest = init.expect(0.to(2).forall(n => {
    val prior = unknown(stable,n)
    val ticket = claim(advance(prior,"cleanTurn"))
    val active = advance(ticket,"invoke")
    val limit = if (n == 2) "unconfirmed_limit" else "unknown"
    and {
      phase(ticket) == "reserved", ticket.ledger.unknowns == n,
      Set(ticket,active,advance(active,"crash"),advance(active,"executed")).forall(s => {
        val early = advance(s,"ms119999")
        val due = advance(early,"ms1")
        val restored = via(s,["drain","seal","ms120000","acquire","resume"])
        phase(early) == "reserved" and phase(due) == limit and due.ledger.unknowns == n + 1 and
          due.lease == emptyLease and restored.ledger == due.ledger and restored.lease == emptyLease and
          advance(due,"report").ledger == due.ledger and (s.command > 0 implies not(deliverable(due)))
      }),
      phase(attempt(prior,"unknown")) == limit,
      outcomes.exclude(Set("unknown")).forall(e => attempt(prior,e).ledger.unknowns == 0),
      advance(via(active,["ms120000","hostReturned"]),"pair").route == "pair",
    }
  }) and attempt(unknown(stable,3),"executed").runs == 3)


  run migrationTest = init.expect(priorReservations.keys().forall(e => {
    val n = priorReservations.get(e)
    val raw = advance(ready,e)
    val active = via(raw,["ms119999","acquire","resume"])
    val definite = via(active,["executed","report"])
    val unknownResult = via(active,["unknown","report"])
    val due = advance(active,"ms1")
    val late = via(raw,["ms120000","acquire","resume"])
    and {
      advance(active,"hostReturned") == active,
        deliverable(via(active,["newVersion","hostReturned"])),
        raw.lease.oldCount == n, phase(active) == "reserved", active.ledger.unknowns == n - 1,
      active.lease.at == ready.now, active.ledger.used == n, active.lease.id == raw.lease.id,
      via(active,["seal","resume"]).ledger == active.ledger,
      phase(definite) == "executed", definite.ledger.unknowns == 0,
      phase(due) == (if (n == 3) "unconfirmed_limit" else "unknown"),
      due.ledger.unknowns == n, late.ledger == due.ledger, unknownResult.ledger.unknowns == n,
      phase(unknownResult) == phase(due), advance(due,"report").ledger == due.ledger,
    }
  }))
  run commandProofTest = init.expect({
    val lost = via(executing,["crash","newVersion","ms120000","beat","pair","submit"])
    val oldCheck = via(executing,["checkCommand","hostReturned","ms120000","beat","cleanTurn"])
    val nextCommand = advance(claim(oldCheck),"invoke")
    and {
      lost.lease.id == 0, lost.command != 0, lost.inbox == "", row(lost).code == "commandPending",
      not(row(lost).visible), not(deliverable(lost)), not(deliverable(advance(lost,"ms299999"))),
      row(via(lost,["checkCommand","ms299999","commandEnded"])).code == "mod_missing",
      Set("commandEnded","sourceExited").forall(e =>
        advance(lost,e) == lost and via(lost,["checkCommand",e,"pair","submit"]).inbox == "pair" and
          advance(nextCommand,e).command == nextCommand.command),
      nextCommand.command > 0, nextCommand.command != nextCommand.checking,
    }
  })


  run identityTest = init.expect({
    val first = attempt(stable,"auto_refused")
    val second = via(first,["cleanTurn","probeTurn","reserve"])
    val forced = attempt(stable,"force_required")
    val nextAttempt = claim(advance(unknown(stable,1),"cleanTurn"))
    val replaced = advance(executing,"upgrade")
    and {
      first.ledger.retry == "status", second.lease.id == 0,
      phase(via(claim(second),["invoke","auto_refused","report"])) == "unavailable",
      forced.ledger.force, not(advance(forced,"upgrade").ledger.force),
      advance(nextAttempt,"lateReport") == nextAttempt,
      not(deliverable(replaced)), phase(replaced) == "", replaced.ledger == emptyTicket,
      via(replaced,["executed","report"]).ledger == emptyTicket,
      Set(unavailable,attempt(stable,"executed"),unknown(stable,3),advance(stable,"legacy")).forall(s => {
        val back = via(s,["ms120000","beat","seal","resume","cleanTurn"])
        claim(back).ledger == s.ledger and claim(back).lease == emptyLease and
          claim(via(s,["upgrade","ms20000","cleanTurn"])).lease.id > 0 and
          advance(s,"rebind").ledger == emptyTicket
      }),
    }
  })
  run handoffTest = init.expect(Set("drain","seal","acquire").forall(e => {
    val before = advance(advance(ready,"probeTurn"),e)
    val after = advance(via(ready,["probeTurn","reserve"]),e)
    val pending = via(executing,[e,"executed","report"])
    and {
      before.localUsed == 0, before.ledger == emptyTicket, advance(before,"reserve") == before,
      after.localUsed == 0, after.ledger.used == 1, via(after,["accepted","invoke"]).runs == 0,
      phase(pending) == "reserved", phase(via(pending,["resume","report"])) == "executed",
      Set(before,after,pending,advance(checked,e),advance(stopping,e),advance(launching,e)).forall(s =>
        refreshEvents.union(Set("submit","reserve","accepted","invoke","report","cancel","legacy","read")).forall(m =>
          advance(s,m) == s)),
    }
  }))


  run convergenceTest = init.expect({
    val zero = advance(initial,"managed")
    val early = via(zero,["ms119999","beat","arm"])
    val executed = advance(attempt(stable,"executed"),"managed")
    val legacy = via(stable,["managed","legacy"])
    and {
      early.bg == emptyRefresh, advance(advance(early,"ms1"),"arm").bg.phase == "waiting",
      via(executed,["ms119999","beat","arm"]).bg == emptyRefresh,
      advance(unavailable,"arm").bg == emptyRefresh,
      via(legacy,["ms119999","beat","arm"]).bg == emptyRefresh,
      claim(advance(legacy,"cleanTurn")).lease == emptyLease,
      legacy.command == 0, legacy.held == 0, legacy.runs == 0, deliverable(legacy),
      Set(zero,executed,legacy,advance(legacy,"cleanTurn"),advance(unavailable,"managed"),advance(unknown(stable,3),"managed"),
          advance(unknown(stable,1),"managed")).forall(s => {
        val start = via(s,["ms120000","beat","arm"])
        val waiting = via(start,["resync","syncBusy"])
        val disabledCache = via(waiting,["resync","syncUnavailable"])
        val prep = via(waiting,["resync","synced","preflight"])
        val active = via(prep,["stop","originalGone","launch","launched"])
        val old = via(active,["ms120000","verifyOld"])
        val ok = advance(active,"verifyNew")
        and {
          start.bg.phase == "waiting", waiting.bg == start.bg, row(waiting).code == "claude_mod_restart",
          row(disabledCache).code == "nxbridge update", disabledCache.bg.stops == 0,
          active.bg.phase == "verifying", active.bg.stops == 1, active.bg.launches == 1, active.bg.synced,
          advance(active,"verifyOld") == active, ok.current, row(ok).code == "", deliverable(ok),
          row(old).code == "nxbridge update", row(old).visible, not(row(old).timed), deliverable(old),
          via(old,["arm","resync","stop","launch"]).bg == old.bg,
          row(advance(old,"newVersion")).code == "", old.runs == s.runs, old.boundary == s.boundary,
        }
      }),
    }
  })
  run recoveryHandoffTest = init.expect({
    val syncing = advance(armed,"resync")
    val paused = via(syncing,["disable","synced","enable"])
    val changedBroker = via(syncing,["drain","synced","seal","acquire","resume"])
    and {
      Set(paused,changedBroker,advance(syncing,"locked")).forall(s =>
        s.bg == armed.bg and via(s,["resync","synced","preflight","stop"]).bg.stops == 1),
      Set(stopping,launching).forall(s =>
        via(s,["drain","seal","acquire","resume","stop","launch"]).bg == s.bg and
          via(s,["disable","enable","stop","launch"]).bg == s.bg),
    }
  })
  run replacementTest = init.expect({
    val stopped = advance(stopping,"originalGone")
    val checking = advance(launching,"launched")
    val newer = via(checking,["ms120000","newVersion"])
    val updated = advance(stopped,"upgrade")
    and {
      Set("rebind","adopt","rejoin","newVersion").forall(e =>
        via(stopping,[e,"originalGone","launch"]).bg.launches == 0 and
          via(stopped,[e,"launch"]).bg.launches == 0),
      Set("rebind","adopt","rejoin").forall(e => {
        val other = advance(checking,e)
        via(other,["ms120000","verifyOld","verifyNew"]).bg == checking.bg and
          not(advance(other,"verifyNew").current) and advance(other,"settleDetached").bg == emptyRefresh
      }),
      advance(newer,"verifyOld") == newer, newer.current,
      advance(newer,"verifyNew").bg == emptyRefresh,
      advance(updated,"launch").bg.launches == 0,
      via(updated,["preflight","launch"]).bg.launches == 1,
    }
  })
  run restartGuardTest = init.expect({
    val gap = via(stopping,["ms120000","beat","preflight","retryStop"])
    val continuous = via(stopping,["ms60000","beat","ms60000","beat","preflight","retryStop"])
    val detached = advance(launching,"rejoin")
    and {
      workloads.union(Set("compact","disable","rebind","upgrade","adopt","rejoin","newVersion")).forall(e =>
        via(checked,[e,"stop"]).bg.stops == 0),
      via(checked,["write","endWrite","stop"]).bg.stops == 0,
      via(checked,["marker","ms20000","stop"]).bg.stops == 0,
      routes.forall(e => {
        val delivered = via(checked,[e,"submit","deliveryUnknown"])
        val freeAgain = advance(delivered,"observed")
        advance(delivered,"stop").bg.stops == 0 and advance(freeAgain,"stop").bg.stops == 0 and
          via(freeAgain,["preflight","stop"]).bg.stops == 1 and via(stopping,[e,"submit"]).inbox == ""
      }),
      gap.bg.stops == 1, continuous.bg.stops == 2,
      via(continuous,["ms120000","beat","preflight","retryStop"]).bg.stops == 2,
      via(gap,["newVersion","launch"]).bg.phase == "stopping",
      via(launching,["ms120000","launch"]).bg.launches == 1,
      via(launching,["launched","mismatch","ms120000","verifyOld"]).bg.phase == "mismatch",
      row(detached).code == "", committed(detached), not(deliverable(detached)),
      advance(detached,"settleDetached").bg == emptyRefresh,
    }
  })
  run detachedHoldTest = init.expect({
    val delayed = via(stopping,["ms60000","originalGone","launch"])
    val mismatched = via(delayed,["launched","mismatch"])
    val legacy = delayed.with("bg", { ...delayed.bg, launchSince: -1, since: -1 })
    val retried = via(stopping,["ms60000","beat","ms60000","beat","preflight","retryStop"])
    and {
      mismatched.bg.phase == "mismatch", mismatched.bg.launchSince == delayed.now, physical(mismatched),
      Set(stopping,delayed,mismatched).forall(original => Set("adopt","rejoin","rebind").forall(e => {
        val before = via(original,[e,"ms299999","beat"])
        val due = advance(before,"ms1")
        val shown = view(due)
        val clear = advance(due,"settleDetached")
        and {
          not(row(before).visible), shown.row == { code: "claude_mod_restart", since: original.now, visible: true, timed: false },
          shown.refresh == "", physical(due), shown.tracked, not(shown.deliverable),
          not(row(advance(due,"disable")).visible), view(via(due,["seal","resume","read"])) == shown,
          via(due,["retryStop","launch","cleanTurn","probeTurn","reserve"]).bg == original.bg,
          deliverable(clear), row(clear).code != "claude_mod_restart",
        }
      })),
      row(via(retried,["adopt","ms120000","ms60000"])).since == stopping.bg.since,
      row(via(delayed,["ms60000","launched","adopt","ms120000","ms120000"])).since == delayed.now,
      row(via(legacy,["adopt","ms299999","ms1"])).since == legacy.bg.at,
      row(via(stopping,["adopt","ms299999","beat","ms1","originalGone"])).code == "userStep",
    }
  })
  run reusedConnectionTest = init.expect(Set(via(stopping,["newVersion","originalGone"]),
    via(stopping,["originalGone","newVersion"])).forall(s => {
    s.bg.phase == "verifying" and s.bg.launches == 0 and not(physical(s)) and Set("adopt","rejoin","rebind").forall(e => {
      val changed = advance(s,e)
      val later = via(changed,["ms299999","ms1","beat"])
      Set(changed,later).forall(t => t.bg == emptyRefresh and not(view(t).tracked) and
        deliverable(t) and row(t).code != "claude_mod_restart" and advance(t,"launch") == t)
    })
  }))
  run visibilityTest = init.expect(not(row(via(initial,["ms299999","beat","ms1"])).visible) and
    Set(armed,checked,via(armed,["resync","locked"])).forall(s => {
    val before = via(s,["ms299999","beat"])
    val after = advance(before,"ms1")
    row(before).since == s.now and not(row(before).visible) and row(after).since == s.now and
      row(after).visible and row(after).timed
  }) and Set(stopping,launching,advance(launching,"launched")).forall(s => {
    val before = advance(s,"ms299999")
    val after = advance(before,"ms1")
    not(row(advance(s,"ms120000")).visible) and not(row(before).visible) and
      row(after).visible and not(row(after).timed) and row(after).since == s.bg.since
  }) and Set(unavailable,advance(stable,"legacy"),via(armed,["resync","syncUnavailable"]),via(launching,["launched","mismatch"])).forall(s =>
    row(s).visible and not(row(s).timed)))


  run probeReplayTest = init.then(take("cleanTurn")).then(take("ms19999")).then(take("probeStatus"))
    .then(take("reserve")).then(take("ms1")).then(take("probeBusy")).then(take("reserve")).then(take("probeError"))
    .then(take("reserve")).then(take("agent")).then(take("idle")).then(take("probeStatus")).then(take("reserve"))
    .then(take("accepted")).then(take("invoke")).then(take("executed")).then(take("report"))
  run deliveryReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("pair"))
    .then(take("probeTurn")).then(take("reserve")).then(take("submit")).then(take("accepted")).then(take("invoke"))
    .then(take("notice")).then(take("submit")).then(take("deferred")).then(take("report")).then(take("room"))
    .then(take("submit")).then(take("cleanTurn")).then(take("probeStatus")).then(take("reserve"))
    .then(take("deliveryUnknown")).then(take("probeStatus"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("unavailable"))
    .then(take("report")).then(take("observed"))
  run receiptDebtReplayTest = init.then(take("ms20000")).then(take("pair")).then(take("submit"))
    .then(take("deliveryUnknown")).then(take("seal")).then(take("acquire")).then(take("resume"))
    .then(take("cleanTurn")).then(take("probeStatus")).then(take("reserve")).then(take("accepted"))
    .then(take("invoke")).then(take("executed")).then(take("report")).then(take("newVersion"))
    .expect(state.inbox == "unknown" and state.current and state.runs == 1)
  run noticeDebtReplayTest = init.then(take("ms20000")).then(take("notice")).then(take("submit"))
    .then(take("cleanTurn")).then(take("probeTurn")).then(take("reserve")).then(take("write")).then(take("deliveryUnknown"))
    .then(take("probeStatus")).then(take("endWrite"))
    .then(take("probeStatus")).then(take("reserve")).then(take("accepted")).then(take("invoke"))
    .then(take("observed")).then(take("executed")).then(take("report")).expect(state.runs == 1)
  run oldReceiptReplayTest = init.then(take("ms20000")).then(take("waiting")).then(take("room"))
    .then(take("submit")).then(take("write")).then(take("samePid")).then(take("deliveryUnknown"))
    .then(take("cleanTurn")).then(take("oldProbe")).then(take("endWrite")).then(take("oldProbe"))
    .then(take("endOther")).then(take("oldProbe")).then(take("oldReserve")).then(take("deferred"))
    .then(take("report")).then(take("oldProbe")).then(take("oldReserve")).then(take("cleanTurn"))
    .then(take("oldProbe")).then(take("oldReserve")).then(take("newVersion")).then(take("hostReturned"))
    .expect(state.runs == 2 and state.inbox == "unknown" and not(state.active))
  run earlyDeliveryReplayTest = init.then(take("ms20000")).then(take("pair")).then(take("submit"))
    .then(take("write")).then(take("observed")).then(take("cleanTurn")).then(take("probeStatus"))
    .then(take("marker")).then(take("endWrite")).then(take("seal")).then(take("resume"))
    .then(take("ms19999")).then(take("probeStatus")).then(take("ms1")).then(take("probeStatus"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("executed")).then(take("report"))
  run queuedReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeStatus"))
    .then(take("queue")).then(take("reserve")).then(take("probeStatus")).then(take("dequeue"))
    .then(take("probeStatus")).then(take("reserve")).then(take("accepted")).then(take("queue"))
    .then(take("invoke")).then(take("cancel")).then(take("dequeue"))
  run waitingStepReplayTest = init.then(take("ms20000")).then(take("waiting")).then(take("ms60000"))
    .then(take("beat")).then(take("ms60000")).then(take("beat")).then(take("ms60000")).then(take("beat"))
    .then(take("ms60000")).then(take("beat")).then(take("ms20000")).then(take("ms19999")).then(take("ms1"))
    .then(take("read")).expect(not(state.row.visible)).then(take("write")).then(take("cleanTurn"))
    .then(take("endWrite")).then(take("repeatEnd")).then(take("ms1")).then(take("cleanTurn"))
    .then(take("ms60000")).then(take("beat")).then(take("pause")).then(take("ms60000")).then(take("beat"))
    .then(take("unpause")).then(take("ms60000")).then(take("beat")).then(take("ms60000")).then(take("beat"))
    .then(take("ms60000")).then(take("beat")).then(take("ms60000")).expect(state.row.code == "userStep")
    .then(take("oldProbe")).then(take("oldReserve"))
    .then(take("executed")).then(take("report")).expect(not(state.row.visible)).then(take("newVersion"))
  run gapEligibilityReplayTest = init.then(take("ms20000")).then(take("waiting")).then(take("ms1"))
    .then(take("cleanTurn")).then(take("ms299999")).then(take("beat")).then(take("ms1"))
    .expect(not(state.row.visible)).then(take("marker")).then(take("ms60000")).then(take("beat"))
    .then(take("ms60000")).then(take("beat")).then(take("ms60000")).then(take("beat"))
    .then(take("ms20000")).then(take("ms19999")).expect(not(state.row.visible))
    .then(take("ms1")).expect(state.row.code == "userStep")
  run pausedInvocationReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("pause")).then(take("invoke")).expect(state.runs == 0)
    .then(take("cancel")).then(take("unpause")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("manual_required")).then(take("report"))
    .then(take("pause")).expect(not(state.row.visible)).then(take("unpause")).expect(state.row.code == "userStep")
  run compactReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("notice"))
    .then(take("compact")).then(take("submit")).then(take("probeStatus")).then(take("reserve"))
    .then(take("compactEnd")).then(take("submit")).then(take("observed")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("turn")).then(take("invoke")).then(take("cancel"))
    .then(take("idle")).then(take("cleanTurn")).then(take("tool")).then(take("probeStatus")).then(take("idle"))
    .then(take("probeStatus")).then(take("reserve")).then(take("accepted")).then(take("form")).then(take("invoke"))
    .then(take("cancel"))
  run handoffReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("drain")).then(take("reserve")).then(take("seal")).then(take("acquire")).then(take("resume"))
    .then(take("probeStatus")).then(take("reserve")).then(take("seal")).then(take("accepted")).then(take("invoke"))
    .then(take("ms119999")).then(take("acquire")).then(take("ms1")).then(take("resume")).then(take("beat"))
    .then(take("read"))
  run hostReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("crash")).then(take("ms119999"))
    .then(take("ms1")).then(take("pair")).then(take("submit")).then(take("hostReturned")).then(take("pair"))
    .then(take("submit")).then(take("observed")).then(take("beat"))
  run earlyReturnReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeStatus"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("checkCommand"))
    .then(take("commandEnded")).then(take("notice")).then(take("submit")).then(take("observed"))
    .then(take("compact")).then(take("ms119999")).then(take("ms1")).then(take("compactEnd")).then(take("beat"))
  run earlyExitReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeStatus"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("checkCommand"))
    .then(take("sourceExited")).then(take("pair")).then(take("submit")).then(take("observed"))
    .then(take("seal")).then(take("acquire")).then(take("resume")).then(take("ms120000")).then(take("beat"))
  run earlyReceiptReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("executed"))
    .then(take("checkCommand")).then(take("commandEnded")).then(take("compact")).then(take("ms119999"))
    .then(take("report")).then(take("compactEnd")).then(take("beat"))
  run cancelRebindReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeStatus"))
    .then(take("reserve")).then(take("accepted")).then(take("rebind")).then(take("invoke")).then(take("cancel"))
    .then(take("pair")).then(take("submit")).then(take("observed")).then(take("ms120000")).then(take("beat"))
  run thirdReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("unknown")).then(take("report"))
    .then(take("cleanTurn")).then(take("probeStatus")).then(take("reserve")).then(take("accepted"))
    .then(take("lateReport")).then(take("invoke")).then(take("unknown")).then(take("report"))
    .then(take("cleanTurn")).then(take("probeTurn")).then(take("reserve")).then(take("accepted"))
    .then(take("invoke")).then(take("crash")).then(take("hostReturned")).then(take("ms120000")).then(take("beat"))
    .then(take("probeStatus")).then(take("reserve"))
  run lateReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("drain")).then(take("executed"))
    .then(take("report")).then(take("seal")).then(take("acquire")).then(take("resume")).then(take("report"))
    .then(take("ms120000")).then(take("beat")).then(take("probeStatus")).then(take("reserve"))
  run forceReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("force_required"))
    .then(take("report")).then(take("probeStatus")).then(take("reserve")).then(take("cleanTurn"))
    .then(take("probeStatus")).then(take("reserve")).then(take("accepted")).then(take("invoke"))
    .then(take("executed")).then(take("report")).then(take("upgrade")).then(take("probeStatus"))
    .then(take("reserve")).then(take("ms20000")).then(take("probeStatus")).then(take("reserve"))
    .then(take("accepted")).then(take("invoke")).then(take("manual_required")).then(take("report"))
  run triggerReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("auto_refused"))
    .then(take("report")).then(take("cleanTurn")).then(take("probeTurn")).then(take("reserve"))
    .then(take("probeStatus")).then(take("reserve")).then(take("accepted")).then(take("invoke"))
    .then(take("auto_refused")).then(take("report"))
  run targetReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("upgrade")).then(take("ms20000"))
    .then(take("notice")).then(take("submit")).then(take("executed")).then(take("report")).then(take("probeStatus"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("unknown")).then(take("report"))
    .then(take("rebind")).then(take("probeStatus")).then(take("reserve"))
  run waitingReplayTest = init.then(take("managed")).then(take("ms119999")).then(take("beat")).then(take("arm"))
    .then(take("ms1")).then(take("arm")).then(take("resync")).then(take("syncBusy")).then(take("resync"))
    .then(take("synced")).then(take("preflight")).then(take("stop")).then(take("originalGone")).then(take("launch"))
    .then(take("launched")).then(take("verifyNew"))
  run legacyReplayTest = init.then(take("managed")).then(take("ms20000")).then(take("legacy"))
    .expect(state.row.code == "mod_stale" and not(state.row.visible))
    .expect({
      val before = via(book,["ms120000","ms119999","ms20000","ms20000","beat"])
      val after = advance(before,"ms1")
      not(row(before).visible) and not(row(after).visible) and row(after).since == 0 and
        row(advance(after,"arm")).code == "claude_mod_restart"
    })
    .then(take("cleanTurn")).then(take("probeStatus")).then(take("reserve")).then(take("ms119999"))
    .then(take("beat")).then(take("arm")).then(take("ms1")).then(take("arm")).then(take("resync"))
    .then(take("synced")).then(take("preflight")).then(take("stop")).then(take("originalGone")).then(take("launch"))
    .then(take("launched")).then(take("verifyNew"))
  run resyncReplayTest = init.then(take("managed")).then(take("ms20000")).then(take("cleanTurn"))
    .then(take("probeTurn")).then(take("reserve")).then(take("accepted")).then(take("invoke"))
    .then(take("executed")).then(take("report")).then(take("ms119999")).then(take("beat")).then(take("arm"))
    .then(take("ms1")).then(take("arm")).then(take("resync")).then(take("locked")).then(take("read"))
    .then(take("resync")).then(take("syncUnavailable")).then(take("notice")).then(take("submit"))
    .then(take("observed")).then(take("newVersion"))
  run quietReplayTest = init.then(take("ms299999")).then(take("beat")).then(take("read")).then(take("ms1"))
    .then(take("managed")).then(take("arm")).then(take("ms299999")).then(take("beat")).then(take("ms1"))
    .then(take("read")).then(take("turn")).then(take("resync")).then(take("idle")).then(take("resync"))
    .then(take("synced")).then(take("preflight")).then(take("stop"))
  run oldCacheReplayTest = init.then(take("managed")).then(take("ms120000")).then(take("beat")).then(take("arm"))
    .then(take("resync")).then(take("synced")).then(take("preflight")).then(take("room")).then(take("submit"))
    .then(take("stop")).then(take("observed")).then(take("stop")).then(take("preflight")).then(take("stop"))
    .then(take("originalGone")).then(take("launch")).then(take("launched")).then(take("ms119999"))
    .then(take("verifyOld")).then(take("ms1")).then(take("verifyOld")).then(take("room")).then(take("submit"))
    .then(take("observed")).then(take("arm")).then(take("newVersion"))
  run authorityReplayTest = init.then(take("managed")).then(take("ms120000")).then(take("beat")).then(take("arm"))
    .then(take("resync")).then(take("synced")).then(take("preflight")).then(take("watching")).then(take("stop"))
    .then(take("idle")).then(take("scheduled")).then(take("stop")).then(take("idle")).then(take("question"))
    .then(take("stop")).then(take("idle")).then(take("unverified")).then(take("stop")).then(take("idle"))
    .then(take("workflow")).then(take("stop")).then(take("idle")).then(take("disable")).then(take("enable"))
    .then(take("stop")).then(take("preflight")).then(take("stop"))
  run gapReplayTest = init.then(take("managed")).then(take("ms120000")).then(take("beat")).then(take("arm"))
    .then(take("resync")).then(take("synced")).then(take("preflight")).then(take("stop")).then(take("ms120000"))
    .then(take("beat")).then(take("preflight")).then(take("retryStop")).then(take("newVersion"))
    .then(take("launch")).then(take("originalGone")).then(take("launch")).then(take("launch"))
    .then(take("launched")).then(take("mismatch")).then(take("verifyNew"))
  run retryReplayTest = init.then(take("managed")).then(take("ms120000")).then(take("beat")).then(take("arm"))
    .then(take("resync")).then(take("synced")).then(take("preflight")).then(take("stop")).then(take("ms60000"))
    .then(take("beat")).then(take("ms60000")).then(take("beat")).then(take("preflight")).then(take("retryStop"))
    .then(take("drain")).then(take("originalGone")).then(take("seal")).then(take("resume"))
    .then(take("originalGone")).then(take("launch")).then(take("rejoin")).then(take("launch"))
    .then(take("settleDetached"))
  run adoptReplayTest = init.then(take("managed")).then(take("ms120000")).then(take("beat")).then(take("arm"))
    .then(take("resync")).then(take("synced")).then(take("preflight")).then(take("stop")).then(take("adopt"))
    .then(take("ms299999")).then(take("beat")).expect(not(state.row.visible))
    .then(take("ms1")).then(take("read")).expect(state.row.visible and state.refresh == "" and not(state.deliverable))
    .then(take("room")).then(take("submit")).then(take("originalGone")).then(take("room")).then(take("submit"))
  run compactDuringReserveReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeStatus"))
    .then(take("reserve")).then(take("accepted")).then(take("compact")).then(take("invoke")).then(take("cancel"))
    .then(take("compactGrant")).then(take("drain")).then(take("compactEnd")).then(take("seal"))
    .then(take("acquire")).then(take("resume")).then(take("pair")).then(take("submit"))
  run rebindReplayTest = init.then(take("managed")).then(take("ms120000")).then(take("beat")).then(take("arm"))
    .then(take("resync")).then(take("synced")).then(take("preflight")).then(take("stop")).then(take("rebind"))
    .then(take("originalGone")).then(take("launch")).then(take("pair")).then(take("submit"))
  run replacementReplayTest = init.then(take("managed")).then(take("ms120000")).then(take("beat")).then(take("arm"))
    .then(take("resync")).then(take("synced")).then(take("preflight")).then(take("stop")).then(take("originalGone"))
    .then(take("launch")).then(take("launched")).then(take("ms120000")).then(take("newVersion"))
    .then(take("verifyOld")).then(take("verifyNew"))
  run syncHandoffReplayTest = init.then(take("managed")).then(take("ms120000")).then(take("beat")).then(take("arm"))
    .then(take("resync")).then(take("drain")).then(take("synced")).then(take("seal")).then(take("acquire"))
    .then(take("resume")).then(take("resync")).then(take("disable")).then(take("synced")).then(take("enable"))
    .then(take("resync")).then(take("synced")).then(take("preflight")).then(take("stop"))
  run recoverCommandReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeStatus"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("crash")).then(take("newVersion"))
    .then(take("ms120000")).then(take("beat")).then(take("pair")).then(take("submit")).then(take("checkCommand"))
    .then(take("ms299999")).then(take("read")).then(take("commandEnded")).then(take("pair")).then(take("submit"))
  run migrateOneReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("oldReserved1"))
    .then(take("ms60000")).then(take("acquire")).then(take("resume")).then(take("ms60000")).then(take("beat"))
    .then(take("checkCommand")).then(take("sourceExited"))
  run migrateTwoReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("oldReserved2"))
    .then(take("ms119999")).then(take("acquire")).then(take("resume")).then(take("seal")).then(take("resume"))
    .then(take("ms1")).then(take("beat")).then(take("newVersion")).then(take("hostReturned"))
  run migrateHotReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("oldReserved1"))
    .then(take("resume")).then(take("crash")).then(take("newVersion")).then(take("hostReturned"))
    .then(take("pair")).then(take("submit")).then(take("observed")).then(take("ms120000"))
  run expiredResultReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("probeStatus"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("ms120000")).then(take("beat"))
    .then(take("unavailable")).then(take("report")).then(take("cleanTurn")).then(take("probeTurn"))
    .then(take("reserve")).then(take("accepted")).then(take("invoke")).then(take("executed")).then(take("report"))
  run migrateThreeReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("oldReserved3"))
    .then(take("ms119999")).then(take("acquire")).then(take("resume")).then(take("executed")).then(take("report"))
  run migrateDueReplayTest = init.then(take("ms20000")).then(take("cleanTurn")).then(take("oldReserved3"))
    .then(take("crash")).then(take("ms120000")).then(take("acquire")).then(take("resume")).then(take("beat"))
    .then(take("checkCommand")).then(take("sourceExited")).then(take("probeStatus")).then(take("reserve"))
  run timeoutQuietReplayTest = init.then(take("managed")).then(take("ms120000")).then(take("beat"))
    .then(take("arm")).then(take("resync")).then(take("synced")).then(take("preflight")).then(take("stop"))
    .then(take("ms299999")).then(take("read")).then(take("ms1")).then(take("originalGone")).then(take("launch"))
    .then(take("ms120000")).then(take("read")).then(take("launched")).then(take("verifyNew"))
}
