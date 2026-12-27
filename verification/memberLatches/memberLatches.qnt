




module memberLatches {
  type Scope = {
    host: str, mode: str, owner: str, home: int, kind: str, group: int, member: int, peer: int,
    session: int, key: int, binding: int, endpoint: int, bound: int, line: int, cycle: int, address: int,
    runtime: int, pid: int, procStart: int, format: int, boot: int,
    os: str, launch: int, foreground: bool
  }
  pure val origin = {
    host: "claude", mode: "window", owner: "user", home: 1, kind: "pair", group: 1, member: 1, peer: 1,
    session: 1, key: 1, binding: 1, endpoint: 1, bound: 1, line: 1, cycle: 1, address: 1,
    runtime: 1, pid: 1, procStart: 1, format: 1, boot: 1,
    os: "linux", launch: 1, foreground: false
  }
  pure val owned = Set("native","child","app-server","acp")
  pure def route(host: str, mode: str, kind: str): Scope =
    { ...origin, host: host, mode: mode, kind: kind, owner: if (owned.contains(mode)) "nxbridge" else "user" }
  pure val claude = origin
  pure val codex = route("codex","embedded","pair")
  pure val agy = route("agy","agy-foreground","room")
  pure val server = route("codex","app-server","room")
  pure val native = route("claude","native","room")
  pure val routes = Set(claude, native, route("claude","child","room"), codex, server,
    route("codex","daemon","room"), agy, route("agy","acp","room"))


  type Ticket = { scope: Scope, turn: int, seq: int, floor: int, rev: int }
  pure val none = { scope: origin, turn: -1, seq: 0, floor: 0, rev: -1 }
  type Stop = { phase: str, submitted: bool, target: Ticket }
  pure val noStop = { phase: "", submitted: false, target: none }

  type Probe = { serial: int, target: Ticket }
  pure val idleProbe = { serial: 0, target: none }
  type Book = {
    at: Scope, online: bool, enabled: bool, ended: bool, groupPaused: bool, peer: str, reason: str,

    arrived: int, turn: int, seq: int, floor: int, rev: int,

    phase: str, known: str, waits: Set[int], background: bool,

    capability: str, cached: Scope, pendingRead: Ticket, inputAt: Ticket, queued: Ticket,
    prompt: Ticket, priorPrompt: Ticket, image: Ticket, priorImage: Ticket, reset: Ticket,
    stop: Stop, stopHook: Ticket, serial: int, probe: Probe,

    now: int, watch: str, since: int, hold: str, holdSince: int, requested: int, claim: Ticket
  }
  pure def initial(a: Scope): Book = {
    at: a, online: true, enabled: true, ended: false, groupPaused: false, peer: "ready", reason: "",
    arrived: 0, turn: 0, seq: 0, floor: 0, rev: 0, phase: "idle", known: "", waits: Set(), background: false,
    capability: "retry", cached: a, pendingRead: none, inputAt: none, queued: none,
    prompt: none, priorPrompt: none, image: none, priorImage: none, reset: none,
    stop: noStop, stopHook: none, serial: 0, probe: idleProbe,
    now: 0, watch: "", since: -1, hold: "", holdSince: -1, requested: 0, claim: none
  }
  pure def ticket(s: Book): Ticket =
    { scope: s.at, turn: s.turn, seq: s.seq, floor: s.floor, rev: s.rev }
  pure def attached(s: Book): bool = s.at.group > 0 and s.at.kind != ""
  pure def active(s: Book): bool =
    s.enabled and s.online and not(s.ended) and s.at.bound == s.at.binding and s.at.session > 0
  pure def sameTurn(s: Book, t: Ticket): bool =
    active(s) and s.at == t.scope and s.turn == t.turn and s.seq == t.seq and
    t.floor == s.floor and (t.seq == 0 or t.seq > s.floor)
  pure def fresh(s: Book, t: Ticket): bool = sameTurn(s,t) and s.rev == t.rev
  pure def managed(s: Book): bool =
    s.at.owner == "nxbridge" and owned.contains(s.at.mode) and not(s.at.foreground) and attached(s)
  pure def paused(s: Book): bool =
    s.peer == "paused" or s.reason == "interrupted" or (s.peer == "offline" and s.watch == "prompt")
  pure def running(s: Book): bool = s.phase == "running"
  pure def human(s: Book): bool = s.waits != Set()
  pure def terminal(s: Book): bool = Set("completed","failed","interrupted").contains(s.phase)
  pure def watch(s: Book, cause: str): Book =
    if (s.watch == cause) s
    else { ...s, watch: cause, since: if (cause == "") -1 else s.now }
  pure def settled(s: Book, peer: str): Book =
    watch({ ...s, peer: peer, reason: if (peer == "paused") "interrupted" else "", reset: none }, "")
  pure def unknown(s: Book): Book =
    if (s.watch != "") s
    else if (s.peer == "needsHuman") watch(s,"human")
    else if (s.peer == "busy") watch(s,"turn")
    else if (s.peer == "paused") watch(s,if (s.reason == "restart_incomplete") "restart" else "prompt")
    else s



  pure def rebind(s: Book, a: Scope): Book = {
    val base = { ...initial(a), now: s.now, serial: s.serial, capability: s.capability, enabled: s.enabled, groupPaused: s.groupPaused }
    val release = s.at.owner == "nxbridge" and a.owner == "user"
    val changed = a != s.at or not(s.online)
    if (a.session != s.at.session) base
    else if (not(changed)) s

    else if (s.reason == "" and s.at.owner == "user" and (a.pid != s.at.pid or a.procStart != s.at.procStart)) base
    else if (paused(s) and s.reason != "restart_incomplete") {
      val interrupted = { ...base, peer: "paused", reason: s.reason }
      if (s.reason != "") interrupted
      else { ...interrupted, watch: "prompt", since: if (s.watch == "prompt") s.since else s.now }
    }
    else if (s.reason == "restart_incomplete" and not(release))
      watch({ ...base, peer: "paused", reason: s.reason },"restart")
    else base
  }
  pure def newRoute(s: Book, session: int): Scope = {
    val a = s.at
    { ...a, session: session, binding: a.binding+1, bound: a.binding+1, line: a.line+1 }
  }

  pure def retirePrompt(s: Book): Book =
    if (s.prompt == none) s else { ...s, priorPrompt: s.prompt, prompt: none }

  pure def relinquish(s: Book): Book = {
    val a = { ...s.at, owner: "user" }
    val t = { ...retirePrompt(s), at: a, probe: idleProbe, image: none, reset: none, queued: none,
      hold: "", holdSince: -1, requested: 0, claim: none, stop: noStop }
    if (s.reason == "restart_incomplete") settled(t,if (s.online) "ready" else "offline")
    else if (s.at == a) s
    else { ...t, since: if (t.watch == "") -1 else t.now }
  }

  pure def rotate(s: Book, a: Scope): Book = {

    val t = { ...retirePrompt(s), at: a, cached: if (a.binding == s.at.binding) s.cached else a,
      arrived: if (a.binding == s.at.binding) s.arrived else s.turn,
      image: none, reset: none, probe: idleProbe, stop: noStop, known: "",
      since: if (s.watch == "") -1 else s.now, hold: "", holdSince: -1, requested: 0, claim: none }
    if (s.hold == "requested" and a.owner == "nxbridge") { ...t, hold: s.hold, holdSince: s.now, requested: s.requested, claim: s.claim }
    else t
  }
  pure def verifyRestart(s: Book, t: Ticket): Book =
    if (fresh(s,t) and managed(s) and s.at.host == "codex" and s.reason == "restart_incomplete")
      settled(s,"ready")
    else s



  pure def nextFloor(s: Book): int = if (s.seq > s.floor) s.seq else s.floor+1
  pure def endContext(s: Book): Book =
    { ...retirePrompt(s), ended: true, floor: nextFloor(s), probe: idleProbe, rev: s.rev+1,
      known: "", pendingRead: none, arrived: s.turn, inputAt: none, queued: none, reset: none }
  pure def openTurn(s: Book, t: Ticket): Book = {
    val ordered = t.seq > s.seq and t.seq > s.floor and t.floor == s.floor
    val legacy = t.seq == 0 and t.floor == nextFloor(s)
    val opened = { ...retirePrompt(s), phase: "running", known: "busy", turn: t.turn, seq: t.seq, floor: t.floor, rev: s.rev+1,
      waits: Set(), reset: none, image: none, probe: idleProbe, arrived: t.turn }
    if (not(active(s)) or s.at != t.scope or t.turn <= s.turn or t.turn < s.arrived or not(ordered or legacy) or
        s.reason == "restart_incomplete") s
    else if (paused(s)) unknown(watch(opened,"")) else settled(opened,"busy")
  }
  pure def startAt(s: Book, turn: int, legacy: bool): Book =
    openTurn(s,{ ...ticket(s), turn: turn, seq: if (legacy) 0 else if (s.seq > s.floor) s.seq+1 else s.floor+1,
      floor: if (legacy) nextFloor(s) else s.floor })
  pure def start(s: Book, legacy: bool): Book = startAt(s,s.arrived+1,legacy)


  pure def observed(s: Book): str =
    if (human(s)) "needsHuman" else if (running(s)) "busy"
    else if (s.phase == "interrupted") "paused" else "ready"
  pure def stateReceipt(s: Book, t: Ticket): Book = {
    val k = observed(s)
    val seen = { ...s, known: k }
    if (not(fresh(s,t)) or (not(terminal(s)) and not(running(s)))) s
    else if (k == "paused" and s.reason != "restart_incomplete") settled(seen,"paused")
    else if (paused(s) or s.hold != "") seen
    else settled(seen,k)
  }
  pure def resumeInput(s: Book): Book =
    settled(s,if (s.known == "") "busy" else s.known)
  pure def promptReceipt(s: Book, t: Ticket, ack: bool): Book = {

    val clear = s.prompt == t and (ack or s.capability != "retry")
    if (t == none or not(sameTurn(s,t)) or s.reason == "restart_incomplete" or s.hold != "") s
    else { ...resumeInput(s), prompt: if (clear) none else s.prompt }
  }


  type InputMatch = { scope: Scope, turn: int, floor: int, mode: str }
  pure val noMatch = { scope: origin, turn: -1, floor: 0, mode: "" }
  pure def matchInput(s: Book, mode: str): InputMatch = {
    val q = s.queued
    val matched = q != none and ((mode == "fold" and running(s) and q.turn == s.turn)
      or (mode == "consume" and q.turn < s.turn))
    if (matched) { scope: q.scope, turn: s.turn, floor: q.floor, mode: mode } else noMatch
  }

  pure def allocateInput(s: Book, m: InputMatch): Book = {
    val bound = { scope: m.scope, turn: m.turn, floor: m.floor, seq: s.seq, rev: s.rev }

    val sends = m.mode != "fold" or s.capability == "retry"
    if (not(sameTurn(s,bound))) s
    else { ...s, prompt: if (sends) bound else none }
  }
  pure def bindInput(s: Book, mode: str): Book = {
    val m = matchInput(s,mode)
    if (m == noMatch) s else allocateInput(s.with("queued",none),m)
  }

  pure def accepted(s: Book, t: Ticket): Book =
    if (not(active(s)) or t.scope != s.at or s.floor != t.floor or t.turn < 0 or
        s.arrived < t.turn or s.arrived > t.turn+1) s
    else {
      val queued = { ...s, queued: t, inputAt: none }
      if (s.turn <= t.turn) queued else bindInput(queued,"consume")
    }

  pure def sameWindow(s: Book, t: Ticket): bool = {
    val a = t.scope
    active(s) and t != none and s.floor == t.floor and
      s.at.host == a.host and s.at.home == a.home and s.at.peer == a.peer and s.at.session == a.session and
      s.at.key == a.key and s.at.binding == a.binding and a.bound == a.binding and s.at.cycle == a.cycle
  }

  type InputSnapshot = { window: Ticket, cached: Scope }
  pure def inputSnapshot(s: Book): InputSnapshot =
    { window: if (active(s) and s.at.host == "claude") ticket(s) else none, cached: s.cached }



  pure def admitInput(s: Book, entry: InputSnapshot, reply: Ticket, source: str, immediate: bool): Book = {
    val local = Set("queue","desktop").contains(source)
    val verified = local and s.at.owner == "user" and s.capability == "retry" and sameWindow(s,reply)
    val frozen = { ...ticket(s), turn: s.arrived, scope: if (verified) reply.scope else entry.cached }
    val ready = { ...s, cached: if (verified) reply.scope else s.cached, inputAt: if (immediate) none else frozen }
    if (not(sameWindow(s,entry.window)) or frozen.scope.cycle != s.at.cycle or not(local or source == "bridge")) s
    else if (immediate) accepted(ready,frozen) else ready
  }
  pure def queueInput(s: Book, t: Ticket, source: str): Book =
    if (fresh(s,t)) admitInput(s,inputSnapshot(s),t,source,true) else s
  pure def finish(s: Book, outcome: str, received: bool): Book = {
    val t = { ...s, phase: outcome, waits: Set(), rev: s.rev+1, reset: none }
    if (not(running(s))) s
    else if (received) stateReceipt(t,ticket(t))
    else t
  }
  pure def waitFor(s: Book, id: int): Book = {
    val t = { ...s, waits: s.waits.union(Set(id)), rev: s.rev+1, reset: none }
    if (not(running(s)) or s.waits.contains(id)) s else stateReceipt(t,ticket(t))
  }


  pure def closeWait(s: Book, id: int, received: bool): Book = {
    val t = { ...s, waits: s.waits.exclude(Set(id)), rev: s.rev+1 }
    if (not(s.waits.contains(id))) s
    else if (human(t)) t
    else if (received) stateReceipt(t,ticket(t))
    else { ...t, known: "", reset: if (s.capability == "retry") ticket(t) else none }
  }



  pure def submitCodex(s: Book, t: Ticket, source: str): Book = {
    val humanInput = Set("text","image").contains(source)
    if (s.at.host != "codex" or not(fresh(s,t)) or s.reason == "restart_incomplete") s
    else if (humanInput) settled(start(s,false),"busy")
    else if (source == "checkingImage" and paused(s)) {
      val opened = start(s,false)
      { ...opened, priorImage: s.image, image: ticket(opened), watch: "image",
        since: if (s.watch == "image") s.since else s.now }
    }
    else s
  }
  pure def imageReceipt(s: Book, t: Ticket, present: bool): Book =
    if (s.watch != "image" or s.image != t or not(sameTurn(s,t))) s
    else if (present) resumeInput({ ...s, image: none })
    else watch({ ...s, image: none },"")




  pure def interruptFrame(s: Book, sender: Ticket, address: int, source: str): Book = {
    val a = s.stop
    val signalled = Set("stop_requested","held","stopped").contains(a.phase) and a.submitted
    val resolved = if (address == 0 and source == "verifiedHook") s.at.address else address
    val same = a.target.scope == s.at and a.target.turn == sender.turn and
      a.target.seq == sender.seq and a.target.floor == sender.floor and a.target.scope.address == resolved
    if (s.at.host != "codex" or not(sameTurn(s,sender)) or (address != 0 and address != s.at.address)) s
    else if (s.reason == "restart_incomplete") s
    else if (resolved == 0 and (source != "legacy" or signalled)) watch(s,"interrupt")
    else if (signalled and same) (if (s.watch == "interrupt") watch(s,"") else s)
    else settled({ ...s, phase: "interrupted", known: "paused", rev: s.rev+1, waits: Set(), image: none },"paused")
  }
  pure def interrupted(s: Book, t: Ticket, source: str): Book =
    interruptFrame(s,t,if (source == "adapter") t.scope.address else 0,source)



  pure def beginProbe(s: Book): Book =
    { ...s, serial: s.serial+1, probe: { serial: s.serial+1, target: ticket(s) } }
  pure def currentProbe(s: Book, p: Probe): bool =
    p.serial > 0 and p == s.probe and p.target == ticket(s) and not(s.ended) and s.enabled
  pure def reconcile(s: Book, p: Probe, proof: str): Book = {
    val clean = proof == "terminal" and terminal(s)
    val activeWork = proof == "working" and running(s) and not(human(s))
    val live = proof == "liveWait" and human(s)
    val done = { ...s, probe: idleProbe }
    if (not(currentProbe(s,p) and active(s))) s
    else if (clean or activeWork or live) stateReceipt(done,p.target)

    else if (proof == "noWait" and running(s) and s.waits == Set(0))
      stateReceipt({ ...done, waits: Set() },p.target)
    else if (Set("unknown","probeTimeout","probeFailed","drop").contains(proof))
      unknown(if (s.known == "needsHuman") done.with("known","") else done)
    else s
  }

  pure def stopReceipt(s: Book, t: Ticket): Book =
    if (s.at.mode == "agy-foreground" and fresh(s,t)) finish(s,"completed",true) else s




  pure def hold(s: Book): Book =
    if (s.at.host != "claude" or not(managed(s)) or s.hold != "") s
    else { ...s, hold: "checking", holdSince: s.now, probe: idleProbe }
  pure def natural(s: Book, t: Ticket): Book =
    if (fresh(s,t) and managed(s) and s.hold != "" and s.requested == 0)
      { ...s, hold: "", holdSince: -1, probe: idleProbe } else s
  pure def holder(s: Book, p: Probe): bool =
    currentProbe(s,p) and managed(s) and s.at.bound == s.at.binding and s.at.session > 0 and
    s.at.pid > 0 and s.at.procStart > 0 and s.at.format > 0 and s.at.launch > 0 and
    (s.at.os != "linux" or s.at.boot > 0)
  pure def restore(s: Book, p: Probe, proof: str): Book = {
    val safe = not(human(s) or s.background) and
      (proof == "ownDead" or (proof == "ownIdle" and s.online and not(running(s))))
    if (holder(s,p) and not(s.groupPaused or paused(s)) and
        Set("checking","blocked").contains(s.hold) and s.requested == 0 and safe)

    { ...s, requested: s.at.session, claim: p.target, hold: "requested", probe: idleProbe,
      online: s.online and proof != "ownDead", peer: if (proof == "ownDead") "offline" else s.peer }
    else s
  }


  pure def confirm(s: Book, p: Probe, session: int): Book =
    if (holder(s,p) and s.claim.scope == s.at and s.hold == "requested" and
        not(s.background or human(s)) and (not(running(s)) or s.claim.rev == s.rev) and
        s.requested == session and session == s.at.session)
      rebind(s,newRoute(s,session))
    else s



  pure def discharged(s: Book, p: Probe, receipt: Ticket): Book =
    if (holder(s,p) and s.hold == "requested" and receipt == s.claim and
        receipt.scope.peer == s.at.peer and receipt.scope.home == s.at.home and
        receipt.scope.session == s.at.session and s.requested == s.at.session)
      { ...s, hold: "", holdSince: -1, requested: 0, claim: none, probe: idleProbe }
    else s






  pure val limit = 300000
  pure def stepFor(s: Book): str =
    if (not(attached(s) and s.enabled)) ""
    else if (s.known == "needsHuman") "answerHere"
    else if (s.hold == "blocked" or (s.hold != "" and s.now-s.holdSince >= limit)) "checkOriginal"
    else if (s.watch != "" and s.now-s.since >= limit)
      (if (s.watch == "restart") "verifyRestart"
       else if (Set("prompt","image").contains(s.watch)) "resumeHere" else "checkWindow")
    else ""
  type View = {
    host: str, owner: str, kind: str, member: int, session: int, peer: str, reason: str,
    turn: int, floor: int, retry: bool, fenced: bool, requested: int, step: str
  }
  pure def project(s: Book): View = {
    host: s.at.host, owner: s.at.owner, kind: s.at.kind, member: s.at.member, session: s.at.session,
    peer: s.peer, reason: s.reason, turn: s.turn, floor: s.floor,
    retry: s.capability == "retry" and (s.prompt != none or s.reset != none), fenced: s.watch != "" or s.hold != "",
    requested: s.requested, step: stepFor(s)
  }

  pure val times = Map("ms" -> 1, "before" -> 299999, "fiveMinutes" -> 300000, "clockBack" -> 0)
  pure val spins = Set("brokerRestart","handoff","modReload")
  pure val changes = Set("line","binding","endpoint","newProcess","temporary","promote","leave","rejoin")
  pure val observations = Set("terminal","working","liveWait","postInvocation","heartbeat","unknown","probeFailed","probeTimeout","noWait")
  pure val sources = Set("text","image","checkingImage","synthetic","plugin","subagent","blank","missing")
  pure val inputs = Set("queue","bridge","desktop","script","peer","plugin","subagent","synthetic","dropped")
  pure val evidence = Set("ownIdle","ownDead","unverified","foreignIdle","foreignDead","alive","wake")
  pure val signals = Set("adapter","verifiedHook","ambiguousHook","legacy")
  pure val events = times.keys().union(spins).union(changes).union(observations).union(sources)
    .union(inputs).union(evidence).union(signals).union(Set(
      "sessionEnd","sameEpoch","freshMod","expectedResume","oldMod","send","submitBegin","submitAccepted",
      "statusPending","statusReply","startPending","startResolved",
      "permissionB","allowB","legacyWait","handback","claimVerified","retryImage","imageAbsent","lateImage",
      "captureStop","deliverStop","clear","resume","same","readySnapshot","takeover","release","offline","reopen","replaceWindow","restartIncomplete","sessionVerified",
      "roomPause","roomResume","disabled","enabled","begin","legacyBegin","legacyPrompt","legacyPaused",
      "consume","fold","mismatchedFold","retry","ackLost","drop","interrupted","completed","failed","lostStop",
      "allow","config","otherConfig","form","permission","abortForm","resetLost","retryReset",
      "check","imageFound","activeAgain","preInvocation","continuation","requestStop","signal","holdStop","stopped",
      "mismatch","work","drain","blocked","original","otherSession","status","lateReady","latePrompt","lateStop"))
  pure def advance(s: Book, e: str): Book = {
    val a = s.at
    val c = a.host == "claude"
    val x = a.host == "codex"
    val g = a.mode == "agy-foreground"
    if (times.keys().contains(e)) { ...s, now: s.now+times.get(e) }
    else if (s.hold != "" and Set("clear","resume","reopen","replaceWindow","same").contains(e)) s
    else if (e == "clear") rebind(s,newRoute(s,a.session+1))
    else if (e == "resume") rebind(s,newRoute(s,1))
    else if (e == "same" and s.online) rebind(s,a)

    else if (e == "readySnapshot" and s.online and paused(s)) rebind(s,a)
    else if (e == "takeover" and a.owner == "nxbridge") {

      val t = rebind(s,{ ...newRoute(s,a.session), owner: "user", mode: if (x) "embedded" else "window" })
      if (a.foreground and s.reason != "restart_incomplete")
        { ...relinquish(s), at: t.at }
      else t
    }
    else if (e == "release") relinquish(s)
    else if (e == "offline") {
      val keep = paused(s) and a.owner == "nxbridge"
      val t = if (paused(s) and s.reason == "") watch(s,"prompt") else s
      { ...retirePrompt(t), online: false, known: "", peer: if (keep) "paused" else "offline", probe: idleProbe,
        pendingRead: none, arrived: s.turn, queued: none, inputAt: none, image: none, reset: none }
    }
    else if (e == "reopen" and not(s.online)) rebind(s,newRoute(s,a.session))
    else if (e == "replaceWindow" and a.owner == "user")
      rebind(s,{ ...newRoute(s,a.session), pid: a.pid+1, procStart: a.procStart+1 })
    else if (e == "leave") rotate(s,{ ...a, kind: "", group: 0, member: 0, line: a.line+1 })
    else if (e == "rejoin") rotate(s,{ ...a, kind: "room", group: 1, member: a.line+1, line: a.line+1 })
    else if (e == "promote" and a.kind == "pair") rotate(s,{ ...a, kind: "room" })
    else if (e == "line") rotate(s,{ ...a, line: a.line+1 })
    else if (e == "binding") rotate(s,newRoute(s,a.session))
    else if (e == "endpoint") rotate(s,{ ...a, endpoint: a.endpoint+1 })
    else if (e == "newProcess") rotate(s,{ ...a, procStart: a.procStart+1 })
    else if (e == "temporary") rotate(s,{ ...a, foreground: true, line: a.line+1 })
    else if (e == "handback" and a.foreground) rotate(s,{ ...a, foreground: false, line: a.line+1 })
    else if (e == "roomPause" or e == "roomResume") { ...s, groupPaused: e == "roomPause", probe: idleProbe }
    else if (e == "disabled" and s.enabled)
      { ...retirePrompt(s), enabled: false, at: a.with("cycle",a.cycle+1), known: "", probe: idleProbe,
        pendingRead: none, arrived: s.turn, queued: none, inputAt: none, image: none, reset: none }
    else if (e == "enabled" and not(s.enabled)) unknown(s.with("enabled",true))
    else if (spins.contains(e)) {
      val t = { ...s, probe: idleProbe, queued: if (e == "modReload") none else s.queued,
        pendingRead: if (e == "modReload") none else s.pendingRead, arrived: if (e == "modReload") s.turn else s.arrived,
        inputAt: if (e == "modReload") none else s.inputAt }
      if (t.reason == "restart_incomplete" and a.owner == "user") relinquish(t)
      else if (t.peer == "needsHuman") unknown(t) else t
    }
    else if (c and e == "sameEpoch" and s.ended) { ...s, ended: false }
    else if (e == "check" and (active(s) or (s.hold != "" and managed(s)))) beginProbe(s)
    else if (e == "claimVerified") discharged(s,s.probe,s.claim)
    else if (evidence.contains(e)) restore(s,s.probe,e)
    else if (e == "original" or e == "otherSession")
      confirm(s,s.probe,if (e == "original") a.session else a.session+1)

    else if (not(s.enabled) and Set("interrupted","completed","lostStop").contains(e))
      finish(s,if (e == "interrupted") "interrupted" else "completed",false)
    else if (not(active(s))) s
    else if (e == "drop" and s.probe != idleProbe) reconcile(s,s.probe,"drop")
    else if (c and e == "sessionEnd") endContext(s)
    else if (c and Set("freshMod","expectedResume").contains(e)) natural(s,ticket(s))
    else if (e == "restartIncomplete" and x and managed(s) and s.reason != "interrupted")
      watch({ ...s, peer: "paused", reason: "restart_incomplete", rev: s.rev+1 },"restart")
    else if (e == "sessionVerified") verifyRestart(s,ticket(s))
    else if (observations.contains(e)) reconcile(s,s.probe,e)
    else if (e == "mismatch") hold(s)
    else if (e == "work" or e == "drain") { ...s, background: e == "work", rev: s.rev+1 }
    else if (e == "blocked" and s.hold == "checking") { ...s, hold: "blocked" }
    else if (c and e == "startPending") { ...s, arrived: s.arrived+1 }
    else if (c and e == "startResolved") startAt(s,s.arrived,false)
    else if (e == "begin" or (c and e == "legacyBegin") or (g and e == "preInvocation")) start(s,e == "legacyBegin")
    else if (g and e == "captureStop") { ...s, stopHook: ticket(s) }
    else if (g and e == "deliverStop") stopReceipt(s,s.stopHook)
    else if (g and e == "continuation" and running(s)) { ...s, rev: s.rev+1 }
    else if (e == "activeAgain" and running(s)) {
      val t = { ...s, rev: s.rev+1 }
      if (s.known == "needsHuman") unknown(t.with("known","")) else t
    }
    else if (e == "lostStop") finish(s,"completed",false)
    else if (x and e == "interrupted") interrupted(s,ticket(s),"adapter")
    else if (Set("completed","failed","interrupted").contains(e)) finish(s,e,true)
    else if (x and sources.contains(e)) submitCodex(s,ticket(s),e)

    else if (e == "imageFound" or e == "imageAbsent") imageReceipt(s,s.image,e == "imageFound")
    else if (e == "lateImage") imageReceipt(s,s.priorImage,true)
    else if (x and e == "requestStop" and managed(s) and running(s) and s.stop.phase == "")
      { ...s, stop: { phase: "stop_requested", submitted: false, target: ticket(s) } }
    else if (e == "signal" and s.stop.phase == "stop_requested" and fresh(s,s.stop.target))
      { ...s, stop: { ...s.stop, submitted: true } }
    else if ((e == "holdStop" or e == "stopped") and s.stop.phase == "stop_requested")
      { ...s, stop: { ...s.stop, phase: if (e == "holdStop") "held" else "stopped" } }
    else if (signals.contains(e)) interrupted(s,ticket(s),e)
    else if (e == "lateStop") interrupted(s,s.stop.target,"verifiedHook")
    else if (not(c)) s
    else if (e == "legacyPaused" and s.peer == "ready" and not(running(s))) watch({ ...s, peer: "paused", reason: "" },"prompt")
    else if (e == "legacyPrompt" and s.hold == "") settled(start(s,true),"busy")
    else if (e == "oldMod") { ...s, capability: "sequenced" }

    else if (e == "statusPending") { ...s, pendingRead: ticket(s) }
    else if (e == "statusReply")
      { ...s, pendingRead: none, cached: if (sameWindow(s,s.pendingRead)) s.pendingRead.scope else s.cached }
    else if (e == "submitBegin") admitInput(s,inputSnapshot(s),ticket(s),"queue",false)
    else if (e == "submitAccepted") accepted(s.with("inputAt",none),s.inputAt)
    else if (inputs.contains(e)) queueInput(s,ticket(s),e)
    else if (Set("consume","fold","mismatchedFold").contains(e)) bindInput(s,e)
    else if (e == "drop" and s.capability != "retry") { ...s, prompt: none }
    else if (e == "send" or e == "ackLost" or (e == "retry" and s.capability == "retry"))
      promptReceipt(s,s.prompt,e != "ackLost")

    else if (e == "legacyWait") waitFor(s,0)
    else if (e == "permissionB") waitFor(s,3)
    else if (e == "allowB") closeWait(s,3,true)
    else if (e == "permission" or e == "form") waitFor(s,if (e == "permission") 1 else 2)
    else if (e == "allow" or e == "config" or e == "resetLost") closeWait(s,1,e != "resetLost")
    else if (e == "otherConfig") closeWait(s,4,true)
    else if (e == "abortForm") closeWait(s,2,false)
    else if (e == "retryReset") stateReceipt(s,s.reset)
    else if (e == "lateReady") stateReceipt(s,{ ...ticket(s), seq: s.floor })
    else if (e == "latePrompt") promptReceipt(s,s.priorPrompt,true)
    else s
  }
  pure def path(s: Book, log: List[str]): Book = log.foldl(s,(b,e) => advance(b,e))


  pure def foreign(a: Scope): Set[Scope] = Set(
    a.with("host","other"), a.with("mode","other"), a.with("owner","other"), a.with("home",2),
    a.with("kind","other"), a.with("group",2), a.with("member",2), a.with("peer",2),
    a.with("session",2), a.with("key",2), a.with("binding",2), a.with("endpoint",2),
    a.with("bound",2), a.with("line",2), a.with("cycle",2), a.with("address",2), a.with("runtime",2),
    a.with("pid",2), a.with("procStart",2), a.with("format",2), a.with("boot",2),
    a.with("os","other"), a.with("launch",2), a.with("foreground",true))
  pure def stale(t: Ticket): Set[Ticket] =
    foreign(t.scope).map(a => t.with("scope",a)).union(Set(t.with("turn",t.turn+1),
      t.with("seq",t.seq+1), t.with("floor",t.floor+1), t.with("seq",t.floor-1)))
  pure def stages(a: Scope): Set[Book] = {
    val r = initial(a)
    val b = start(r,false)
    val p = finish(b,"interrupted",true)
    Set(r,b,p,advance(p,"offline"),waitFor(b,1),p.with("reason",""),
      advance(r,"restartIncomplete"),advance(b,"lostStop"))
  }
  pure def registration(s: Book): bool = {
    val changed = advance(s,"clear")
    val back = advance(changed,"resume")
    val user = advance(s,"takeover")
    val release = advance(s,"release")
    and {
      changed.at.session != s.at.session and back.at.session == s.at.session and back.at.binding != s.at.binding,
      Set(changed,back).forall(t => t.peer == "ready" and t.reason == "" and t.turn == 0 and
        t.waits == Set() and t.watch == "" and t.prompt == none and t.reset == none and
        t.groupPaused == s.groupPaused and t.enabled == s.enabled and stateReceipt(t,ticket(s)) == t),
      advance(s,"same") == s,
      s.reason == "interrupted" implies (user.reason == "interrupted" and release.reason == "interrupted" and
        path(s,["offline","reopen"]).peer == "paused"),
      (s.at.owner == "nxbridge" and s.reason == "restart_incomplete") implies
        (user.peer == "ready" and user.reason == "" and release.reason == "" and
          advance(s,"sessionVerified").peer == "ready"),
      (s.at.owner == "nxbridge" and s.reason == "" and s.peer != "paused") implies
        (user.peer == "ready" and user.at.owner == "user"),
      release.at.owner == "user" and release.reason != "restart_incomplete",
    }
  }
  pure val pausedClaude = path(initial(claude),["begin","interrupted"])
  pure val pausedCodex = path(initial(codex),["begin","verifiedHook"])
  pure val restarting = advance(initial(server),"restartIncomplete")
  pure val pendingStop = path(initial(server),["begin","requestStop"])
  pure val submitted = advance(pendingStop,"signal")
  pure val pendingHold = advance(initial(native),"mismatch")
  pure val waiting = path(initial(claude),["begin","permission","form"])
  pure val lostReset = path(waiting,["config","abortForm"])
  pure val missed = path(initial(agy),["preInvocation","lostStop"])
  pure val pendingPrompt = path(pausedClaude,["queue","begin","consume"])
  pure val folded = path(pausedClaude,["begin","queue","fold"])


  pure def receiptLaw(s: Book): bool =
    stale(ticket(s)).forall(t =>
      stateReceipt(s,t) == s and reconcile(s,s.probe.with("target",t),"terminal") == s and
      verifyRestart(s,t) == s and interrupted(s,t,"verifiedHook") == s and
      submitCodex(s,t,"image") == s and restore(s,s.probe.with("target",t),"ownDead") == s and
      confirm(s,s.probe.with("target",t),s.at.session) == s and {
        val late = { ...s, prompt: t }
        promptReceipt(late,t,true) == late
      })
  pure def floorLaw(s: Book): bool = {
    val legacy = advance(s,"legacyBegin")
    val newer = advance(legacy,"begin")
    val old = ticket(s)
    val wrongFloor = { ...ticket(newer), floor: old.floor }
    and {
      legacy.floor >= s.seq and legacy.floor > s.floor and newer.floor == legacy.floor and newer.seq > newer.floor,
      stateReceipt(legacy,old) == legacy and stateReceipt(newer,old) == newer,
      stateReceipt(newer,wrongFloor) == newer,
      not(sameTurn(newer,wrongFloor)) and not(sameTurn(newer,ticket(legacy))),
      Set("lateReady","latePrompt","status").forall(e => advance(newer,e) == newer),
    }
  }


  pure def retryLaw(s: Book, result: str, cut: str): bool = {
    val t = path(s,["drop",result,cut])
    val once = advance(t,"retry")
    val twice = path(t,["ackLost","retry"])
    val target = if (result == "interrupted") "paused"
      else if (result == "permission") "needsHuman"
      else if (result == "status") "busy" else "ready"
    and {
      s.prompt != none and s.queued == none and t.peer == "paused",
      once.peer == target and once.prompt == none and once == twice and
        (once.reason == "interrupted") == (target == "paused"),
      advance(once,"retry") == once,
      path(s,["ackLost","interrupted","retry"]).reason == "interrupted",
    }
  }
  pure def rotationLaw(s: Book): bool = {
    val removed = retirePrompt(s)
    and {

      removed.prompt == none and advance(removed,"latePrompt").peer == "busy",
      changes.forall(e => {
        val u = advance(s,e)
        val newer = path(u,["queue","fold"])
        u.prompt == none and u.priorPrompt == s.prompt and u.at != s.prompt.scope and
          u.turn == s.prompt.turn and u.seq == s.prompt.seq and u.floor == s.prompt.floor and
          advance(u,"latePrompt") == u and u.reason == "interrupted" and
          newer.prompt == ticket(newer) and advance(newer,"latePrompt") == newer
      }),
    }
  }
  pure def inputLaw(source: str): bool = {
    val s = advance(pausedClaude,"begin")
    val submittedInput = advance(s,source)
    val ordinary = path(submittedInput,["begin","consume","retry"])
    val merged = path(submittedInput,["fold","retry"])
    val valid = Set("queue","desktop","bridge").contains(source)
    and {
      submittedInput.peer == "paused" and submittedInput.prompt == none,
      (ordinary.peer == "busy") == valid and (merged.peer == "busy") == valid,
      ordinary.turn == s.turn+1 and merged.turn == s.turn,
      path(submittedInput,["mismatchedFold","retry"]).reason == "interrupted",
      path(submittedInput,["begin","fold","retry"]).reason == "interrupted",
      path(submittedInput,["consume","retry"]).reason == "interrupted",
      queueInput(s,ticket(pausedClaude),source) == s,
    }
  }


  pure def admissionLaw(before: Book, s: Book, source: str): bool = {
    val entry = inputSnapshot(s)
    val reply = ticket(s)
    val sent = admitInput(s,entry,reply,source,false)
    val queued = advance(sent,"submitAccepted")
    val delayed = advance(queued,"statusReply")
    val bound = path(delayed,["begin","consume"])
    val earlier = advance(s,"begin")
    val after = admitInput(earlier,entry,reply,source,true)
    val opening = admitInput(advance(s,"startPending"),entry,reply,source,false)
    val off = advance(s,"disabled")
    val on = advance(off,"enabled")
    val missedRead = admitInput(on,inputSnapshot(on),none,source,true)
    val refreshed = path(s,["statusPending","statusReply"])
    and {
      entry.cached != s.at and sent.inputAt == reply and queued.queued == reply,
      admitInput(s,inputSnapshot(before),reply,source,true) == queued,
      sent.peer == "paused" and queued.prompt == none and delayed.queued == queued.queued,
      bound.prompt == ticket(bound) and advance(bound,"send").peer == "busy",
      path(queued,["begin","consume","drop","statusReply","retry"]).peer == "busy",
      path(delayed,["fold","send"]).peer == "busy",
      path(sent,["statusReply","begin","completed","submitAccepted","send"]).peer == "ready",
      after.prompt == none and after.queued.turn == earlier.turn and advance(after,"consume") == after,

      Set(["submitAccepted","startResolved","consume"],["startResolved","submitAccepted","consume"]).forall(log => {
        val old = path(opening,log)
        val own = path(advance(sent,"startPending"),log)
        old.turn == s.turn+1 and old.queued.turn == old.turn and old.prompt == none and
          path(old,["begin","consume","send"]).peer == "busy" and
          own.prompt == ticket(own) and advance(own,"send").peer == "busy"
      }),

      Set(on,path(s,["sessionEnd","sameEpoch"]),advance(s,"legacyBegin")).forall(t =>
        admitInput(t,entry,ticket(t),source,true) == t),
      admitInput(on,inputSnapshot(off),ticket(on),source,true) == on,
      Set(on,path(on,["statusPending","statusReply"])).forall(t => Set(none,reply).forall(bad =>
        admitInput(t,inputSnapshot(on),bad,source,false) == t)),
      path(missedRead,["leave","rejoin","statusPending","statusReply","begin","consume","send"]).reason == "interrupted",
      path(admitInput(on,inputSnapshot(on),ticket(on),source,true),["begin","consume","send"]).peer == "busy",
      path(admitInput(refreshed,inputSnapshot(refreshed),none,source,true),["begin","consume","send"]).peer == "busy",
      refreshed.cached == s.at and Set(none,s.pendingRead,reply.with("floor",s.floor+1),
        reply.with("scope",s.at.with("key",s.at.key+1)),reply.with("scope",s.at.with("session",s.at.session+1)))
        .forall(bad => {
          val failed = admitInput(refreshed,entry,bad,source,false)
          failed.inputAt.scope == entry.cached and
            path(failed,["submitAccepted","begin","consume","retry"]).reason == "interrupted"
        }),
      changes.forall(e => {
        val moved = advance(queued,e)
        moved.at == s.at or and {
          path(sent,[e,"submitAccepted","begin","consume","retry"]).reason == "interrupted",
          path(sent,["begin",e,"submitAccepted","retry"]).reason == "interrupted",
          path(moved,["statusPending","statusReply","begin","consume","retry"]).reason == "interrupted",
          path(moved,["fold","retry"]).reason == "interrupted",
          path(bound,["drop",e,"retry"]).reason == "interrupted",
        }
      }),
    }
  }

  pure def allocationLaw(s: Book, mode: str, source: str): bool = {
    val queued = advance(s,source)
    val target = if (mode == "consume") advance(queued,"begin") else queued
    val m = matchInput(target,mode)
    val pending = target.with("queued",none)
    val later = advance(pending.with("seq",pending.seq+1),"statusReply")
    val bound = allocateInput(later,m)
    val offline = advance(pending,"offline")
    val moved = changes.map(e => advance(pending,e)).exclude(Set(pending)).union(Set(
      path(pending,["leave","rejoin"]),path(pending,["disabled","enabled"]),
      path(pending,["sessionEnd","sameEpoch"]),advance(pending,"begin")))
    and {
      m.scope == s.at and m.turn == target.turn and m.floor == s.floor and m.mode == mode,
      later.cached == s.pendingRead.scope and bound.prompt == ticket(later) and
        advance(bound,"send").peer == "busy",
      advance(allocateInput(advance(later,"completed"),m),"send").peer == "ready",
      allocateInput(offline,m) == offline,

      moved.forall(u => {
        val refreshed = path(u.with("seq",u.seq+1),["statusPending","statusReply",source])
        val newer = advance(refreshed,"fold")
        refreshed.cached == u.at and refreshed.queued != none and newer.prompt == ticket(newer) and
          allocateInput(refreshed,m) == refreshed and allocateInput(newer,m) == newer
      }),
    }
  }
  pure def imageLaw(a: Scope): bool = {
    val s = path(initial(a),["begin","verifiedHook"])
    val pending = advance(s,"checkingImage")
    val progressed = advance(pending,"activeAgain")
    val newer = advance(pending,"begin")
    and {
      s.reason == "interrupted" and pending.peer == "paused",
      Set("blank","missing","synthetic","plugin","subagent").forall(e => advance(s,e) == s),
      Set("image","text").forall(e => {
        val t = advance(s,e)
        t.peer == "busy" and t.reason == "" and t.turn > s.turn and submitCodex(t,ticket(s),e) == t
      }),
      advance(pending,"imageFound").peer == "busy",
      advance(progressed,"imageFound").peer == "busy" and advance(newer,"imageFound") == newer,
      path(pending,["completed","imageFound"]).peer == "ready",
      path(pending,["verifiedHook","imageFound"]).reason == "interrupted",
      path(pending,["before","checkingImage","ms"]).watch == "image",
      changes.forall(e => {
        val t = advance(pending,e)
        t.at == s.at or (advance(t,"imageFound") == t and submitCodex(t,ticket(s),"image") == t)
      }),
    }
  }

  pure def stopLaw(s: Book, source: str): bool = {
    val current = advance(s,source)
    val later = advance(s,"begin")
    val ordinary = advance(later,source)
    val ambiguous = advance(s,"ambiguousHook")
    and {
      current == s and path(s,["brokerRestart",source]) == s,
      advance(later,"lateStop") == later and ordinary.reason == "interrupted",
      ambiguous.peer == s.peer and ambiguous.watch == "interrupt" and advance(ambiguous,source) == s,
      advance(pendingStop,source).reason == "interrupted",
      interruptFrame(pendingStop,ticket(pendingStop),2,source) == pendingStop,
      interruptFrame(s,ticket(s),0,"adapter").watch == "interrupt",
      advance(s,"legacy").watch == "interrupt",
      foreign(s.at).forall(a => {
        val old = { ...s.stop.target, scope: a }
        val other = { ...s, stop: { ...s.stop, target: old } }
        interrupted(s,old,source) == s and advance(other,source).reason == "interrupted"
      }),
    }
  }
  pure def humanLaw(first: str, cut: str): bool = {
    val one = path(waiting,[first,first,cut,"check","working"])
    val last = if (first == "abortForm") "resetLost" else "abortForm"
    val lost = advance(one,last)
    val second = advance(lost,"form")
    val cleared = advance(lost,"retryReset")
    and {
      waiting.waits.size() == 2 and one.waits.size() == 1 and one.peer == "needsHuman",
      advance(one,"otherConfig") == one and stateReceipt(one,ticket(waiting)) == one,
      lost.waits == Set() and lost.peer == "needsHuman" and lost.reset != none,
      cleared.peer == "busy" and cleared.reset == none,
      path(lost,[cut,"check","working"]).peer == "busy",
      path(lost,["lostStop",cut,"check","terminal"]).peer == "ready",
      second.peer == "needsHuman" and stateReceipt(second,lost.reset) == second,
      path(second,["check","unknown","fiveMinutes"]).peer == "needsHuman",
    }
  }
  pure def agyLaw(a: Scope, cut: str): bool = {
    val activeTurn = path(initial(a),["preInvocation","check"])
    val drop = path(activeTurn,["continuation","lostStop",cut])
    val seen = advance(drop,"check")
    val newer = advance(seen,"preInvocation")
    and {
      path(activeTurn,["postInvocation","terminal"]).peer == "busy",
      drop.peer == "busy" and advance(drop,"terminal").peer == "busy",
      path(seen,["heartbeat","postInvocation","terminal"]).peer == "ready",
      advance(newer,"terminal") == newer and stateReceipt(newer,ticket(seen)) == newer,
      changes.forall(e => {
        val t = advance(seen,e)
        t.at == seen.at or (t.peer == "busy" and reconcile(t,seen.probe,"terminal") == t)
      }),
    }
  }
  pure def holdLaw(a: Scope, proof: str): bool = {
    val s = path(initial(a),["mismatch","check"])
    val requested = advance(s,proof)
    val restarted = path(requested,["brokerRestart","check"])
    val recovered = advance(restarted,"original")
    val blocked = Set("work","roomPause","disabled","handoff").union(changes)
    and {
      requested.hold == "requested" and requested.requested == a.session and requested.at == a,
      (proof == "ownDead") implies (not(requested.online) and requested.peer == "offline"),
      advance(restarted,"otherSession") == restarted and advance(restarted,"wake") == restarted,
      evidence.forall(e => advance(restarted,e) == restarted),
      recovered.hold == "" and recovered.requested == 0 and recovered.at.session == a.session and
        recovered.at.binding != a.binding and stepFor(recovered) == "",
      blocked.forall(e => {
        val t = advance(s,e)
        t == s or (advance(t,proof).requested == 0 and confirm(t,s.probe,a.session) == t)
      }),
      path(s,["begin","permission","check",proof]).requested == 0,
      path(s,["begin","check","ownIdle"]).requested == 0,
      path(s,["work","check",proof]).requested == 0,
      path(s,["takeover","check",proof]).requested == 0,
      path(s,["offline","check","ownIdle"]).requested == 0,
      path(s,["offline","check","ownDead"]).requested == a.session,
      changes.forall(e => {
        val changed = advance(requested,e)
        changed == requested or path(changed,["check","original"]).hold == "requested"
      }),
      evidence.exclude(Set("ownIdle","ownDead")).forall(e => advance(s,e) == s),
      path(initial(claude),["mismatch","check",proof]).hold == "",
    }
  }
  pure def platformLaw(os: str, mode: str): bool = {
    val a = { ...native, mode: mode, os: os, boot: if (os == "linux") 1 else 0 }
    val s = path(initial(a),["mismatch","check"])
    val noBoot = path(initial(a.with("boot",0)),["mismatch","check"])
    val userWindow = path(s,["temporary","check"])
    and {
      advance(s,"ownIdle").requested == a.session and advance(s,"ownDead").requested == a.session,
      (advance(noBoot,"ownDead").requested > 0) == (os != "linux"),
      Set("ownDead","ownIdle").forall(proof =>
        advance(userWindow,proof).requested == 0 and
        path(s,["brokerRestart",proof]).requested == 0 and
        Set(a.with("launch",0),a.with("procStart",0),a.with("pid",0),a.with("format",0)).forall(incomplete =>
          path(initial(incomplete),["mismatch","check",proof]).requested == 0)),
    }
  }


  pure def epochLaw(s: Book): bool = {
    val late = { ...ticket(s), turn: s.turn+1, seq: s.seq+1000 }
    val closed = advance(s,"sessionEnd")
    val reopened = advance(closed,"sameEpoch")
    val resumed = advance(reopened,"begin")
    and {
      reopened.at == s.at and closed.floor > s.floor and closed.floor >= s.seq,
      (s.prompt != none) implies reopened.priorPrompt == s.prompt,
      openTurn(closed,late) == closed and openTurn(reopened,late) == reopened,
      resumed.floor == closed.floor and resumed.seq > closed.floor,
      Set(closed,reopened,resumed).forall(b =>
        stateReceipt(b,ticket(s)) == b and promptReceipt(b,late,true) == b and
        accepted(b,s.inputAt) == b and promptReceipt(b,s.prompt,true) == b),
    }
  }
  pure def versionLaw(version: str, outcome: str): bool = {
    val ready = version == "retry"
    val base = advance(pausedClaude,if (ready) "status" else "oldMod")
    val sent = path(base,["queue","begin","consume"])
    val dropped = path(sent,["drop","brokerRestart","retry","fiveMinutes"])
    val merged = path(base,["begin","queue","fold","retry","fiveMinutes"])
    val completed = path(base,["submitBegin","begin",outcome,"submitAccepted"])
    val target = if (outcome == "interrupted") "paused" else "ready"
    val received = advance(completed,"send")
    and {
      sent.seq > sent.floor and sent.prompt != none and project(sent).retry == ready,
      (dropped.peer == "busy") == ready and (merged.peer == "busy") == ready,
      not(ready) implies (stepFor(dropped) == "resumeHere" and stepFor(merged) == "resumeHere"),
      completed.peer == "paused" and completed.prompt != none and received.peer == target,
      advance(received,"retry") == received,
      path(base,["submitBegin","begin","begin","submitAccepted"]).prompt == none,
      path(sent,["lostStop","send"]).peer == "busy",
      path(sent,["lostStop","send","check","terminal"]).peer == "ready",
      path(sent,["drop","disabled","interrupted","enabled","retry"]).reason == "interrupted",
    }
  }
  pure def overlapLaw(s: Book): bool = {
    val two = path(s,["permission","permissionB","check","liveWait","fiveMinutes"])
    val one = path(two,["allow","allow","config","otherConfig"])
    val old = path(s,["legacyWait","config","check","working"])
    val settledOld = path(old,["check","noWait"])
    and {
      two.waits == Set(1,3) and one.waits == Set(3),
      stepFor(two) == "answerHere" and stepFor(one) == "answerHere",
      stepFor(advance(one,"allowB")) != "answerHere",
      stepFor(advance(one,"activeAgain")) != "answerHere",
      stepFor(path(one,["activeAgain","check","liveWait"])) == "answerHere",
      old.waits == Set(0) and stepFor(old) == "answerHere",
      not(human(settledOld)) and stepFor(settledOld) != "answerHere",
      path(one,["check","noWait"]).waits == one.waits,
    }
  }
  pure def successionLaw(a: Scope): bool = {
    val first = path(initial(a),["begin","verifiedHook","checkingImage"])
    val waitingImage = path(first,["before","retryImage","completed","checkingImage","ms"])
    val found = advance(waitingImage,"imageFound")
    val absent = advance(waitingImage,"imageAbsent")
    and {
      waitingImage.turn == first.turn+1 and waitingImage.image != first.image and
        waitingImage.priorImage == first.image and stepFor(waitingImage) == "resumeHere",
      advance(first,"retryImage") == first and advance(waitingImage,"lateImage") == waitingImage,
      imageReceipt(waitingImage,first.image,false) == waitingImage,
      found.peer == "busy" and found.reason == "" and found.turn == waitingImage.turn,
      absent.reason == "interrupted" and absent.watch == "" and advance(absent,"imageFound") == absent,
      path(first,["lostStop","imageFound"]).peer == "busy",
      path(first,["lostStop","imageFound","check","terminal"]).peer == "ready",
    }
  }
  pure def probeLaw(cut: str): bool = {
    val checking = advance(pendingHold,"check")
    val again = path(checking,[cut,"enabled","check"])
    val requested = advance(again,"ownIdle")
    val result = advance(requested,"check")
    val newer = path(result,[cut,"enabled","check"])
    val agyCheck = advance(missed,"check")
    val after = path(agyCheck,[cut,"enabled","check"])
    and {
      checking.probe.serial != again.probe.serial and result.probe.serial != newer.probe.serial,
      restore(again,checking.probe,"ownIdle") == again and requested.requested == 1,
      confirm(newer,result.probe,1) == newer and discharged(newer,result.probe,newer.claim) == newer,
      (advance(newer,"original").hold == "") == (newer.at == result.at),
      advance(newer,"claimVerified").hold == "",
      reconcile(after,agyCheck.probe,"terminal") == after and advance(after,"terminal").peer == "ready",
    }
  }
  pure def custodyLaw(a: Scope): bool = {
    val pending = path(initial(a),["mismatch","check"])
    val requested = advance(pending,"ownIdle")
    val changed = path(requested,["leave","rejoin","check"])
    val interruptedTurn = path(initial(a),["begin","mismatch","interrupted","check","ownIdle","check","original"])
    and {
      interruptedTurn.requested == 0 and interruptedTurn.reason == "interrupted",
      path(requested,["work","check","original"]).hold == "requested",
      path(requested,["work","drain","check","original"]).hold == "",
      Set("same","heartbeat","wake").forall(e => advance(pending,e) == pending),
      Set("freshMod","expectedResume","binding","rejoin","endpoint","newProcess").forall(e => {
        val freshRoute = advance(pending,e)
        freshRoute.hold == "" and path(freshRoute,["check","ownIdle"]).requested == 0 and
          advance(requested,e).hold == "requested"
      }),
      natural(pending,none) == pending and advance(changed,"original") == changed,
      discharged(changed,changed.probe,ticket(changed)) == changed and
        advance(changed,"claimVerified").hold == "",
      path(pending,["temporary","handback","mismatch","check","ownDead"]).requested == 1,
      path(initial(a),["temporary","begin","permission","takeover"]).peer == "needsHuman",
      path(initial(a),["temporary","begin","interrupted","takeover"]).reason == "interrupted",
    }
  }

  pure def patrolLaw(result: str): bool = {
    val pending = path(missed,["check","heartbeat","postInvocation",result,"before"])
    val due = path(pending,["check","heartbeat","postInvocation",result,"ms"])
    val activeTurn = path(initial(agy),["preInvocation","captureStop"])
    val late = advance(activeTurn,"preInvocation")
    val renewed = advance(activeTurn,"continuation")
    and {
      pending.peer == "busy" and stepFor(pending) == "" and pending.probe == idleProbe,
      due.peer == "busy" and stepFor(due) == "checkWindow" and due.since == pending.since,
      path(due,["brokerRestart","check","terminal"]).peer == "ready",
      advance(activeTurn,"deliverStop").peer == "ready",
      advance(late,"deliverStop") == late and advance(renewed,"deliverStop") == renewed,
      stopReceipt(late,ticket(activeTurn)) == late,
      path(renewed,["check","postInvocation","terminal"]).peer == "busy",
    }
  }



  pure val uncertain = Set(restarting,pendingHold,advance(submitted,"ambiguousHook"),
    advance(pausedCodex,"checkingImage"),pendingPrompt,folded,
    path(lostReset,["check","unknown"]),path(missed,["check","unknown"]),
    path(pausedClaude,["legacyBegin","check","unknown"]),path(pendingHold,["check","ownDead"]))
  pure def visible(s: Book): bool = {
    val before = advance(s,"before")
    val due = advance(before,"ms")
    and {
      s.now == 0 and (s.watch != "" or s.hold != ""),
      stepFor(before) == "" and stepFor(due) != "",
      { ...due, now: 0 } == s and project(advance(due,"fiveMinutes")) == project(due),
      spins.union(Set("status","clockBack","heartbeat","wake","drop")).forall(e => {
        val b = advance(before,e)
        val d = advance(b,"ms")
        b.since == s.since and b.holdSince == s.holdSince and b.peer == s.peer and
          stepFor(b) == "" and stepFor(d) == stepFor(due) and d.requested == s.requested and
          advance(d,e) == d
      }),
      stepFor(advance(due,"leave")) == "" and stepFor(advance(due,"disabled")) == "",
      changes.forall(e => {
        val t = advance(due,e)
        t.at == due.at or (stepFor(t) == "" and t.probe == idleProbe and
          (t.watch != "" implies t.since == due.now) and (t.hold != "" implies t.holdSince == due.now))
      }),
    }
  }



  pure val samples = uncertain.union(Set(pausedClaude,pausedCodex,waiting,lostReset,missed,pendingStop,
    submitted,advance(submitted,"holdStop"),advance(pendingHold,"blocked"),
    advance(pendingHold,"offline"),advance(restarting,"takeover"),advance(folded,"ackLost"),
    path(pendingHold,["check","ownDead","leave","rejoin"]),path(initial(claude),["legacyPaused","offline"])))
  pure def transition(s: Book, e: str): bool = {
    val t = advance(s,e)
    val p = project(t)
    and {
      t.arrived >= t.turn,
      (t.at.session != s.at.session) implies
        (t.reason == "" and t.peer == "ready" and not(p.retry or p.fenced)),
      (s.reason == "interrupted" and t.reason != "interrupted" and t.at.session == s.at.session) implies
        Set("text","image","imageFound","send","retry","ackLost","legacyPrompt").contains(e),
      (s.reason == "restart_incomplete" and t.reason != s.reason) implies
        (t.at.owner == "user" or t.at.session != s.at.session or e == "sessionVerified"),
      (p.requested > 0) implies (t.claim.scope.session == p.session and t.hold == "requested"),
      (s.requested == 0 and p.requested > 0) implies
        (managed(s) and s.enabled and not(s.groupPaused) and Set("ownIdle","ownDead").contains(e)),
      (t.watch == "") == (t.since == -1),
      (t.hold == "") == (t.holdSince == -1),
      (times.keys().contains(e)) implies { ...t, now: s.now } == s,
      Set("status","heartbeat","postInvocation","synthetic","subagent","wake").contains(e) implies t == s,
      (not(attached(t) and t.enabled)) implies p.step == "",
      (p.fenced and attached(t) and t.enabled) implies stepFor(advance(t,"fiveMinutes")) != "",
    }
  }

  var book: Book
  var state: View
  var event: str
  action init(a: Scope): bool = all {
    book' = initial(a), state' = project(initial(a)), event' = a.mode
  }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }

  run registrationTest = init(claude).expect(routes.forall(a => Set("pair","room","").forall(k =>
    stages({ ...a, kind: k, group: if (k == "") 0 else 1 }).forall(s =>
      registration(s) and registration({ ...s, groupPaused: true })))))
  run exactTest = init(server).expect(Set(pendingPrompt,folded,submitted,missed,lostReset,restarting,
    pendingHold,path(pendingHold,["check","ownIdle"]),pausedCodex).forall(s => receiptLaw(s)))
  run floorTest = init(claude).expect(Set(pausedClaude,pendingPrompt,waiting,lostReset,
    path(initial(claude),["begin","begin","completed"])).forall(s => floorLaw(s)))
  run promptTest = init(claude).expect(Set(pendingPrompt,folded).forall(s =>
    rotationLaw(s) and Set("permission","status","completed","failed","interrupted").forall(result =>
      spins.forall(cut => retryLaw(s,result,cut)))))
  run provenanceTest = init(claude).expect(inputs.forall(source => inputLaw(source)))
  run admissionTest = init(claude).expect({
    val single = initial({ ...claude, kind: "", group: 0, member: 0 })
    val pairing = path(single,["begin","interrupted","begin","statusPending"])
    val paired = path(pausedClaude,["begin","statusPending"])
    val moved = Set({ before: pairing, after: rotate(pairing,claude) },
      { before: paired, after: advance(paired,"promote") }, { before: paired, after: path(paired,["leave","rejoin"]) })
    moved.forall(m => Set("queue","desktop").forall(source => admissionLaw(m.before,m.after,source)) and
      inputs.exclude(Set("queue","desktop")).forall(source =>
        path(m.after,[source,"begin","consume","retry"]).reason == "interrupted"))
  })
  run allocationTest = init(claude).expect({
    val paired = path(pausedClaude,["begin","statusPending"])
    Set(paired,advance(paired,"promote")).forall(s => Set("consume","fold").forall(mode =>
      Set("queue","desktop").forall(source => allocationLaw(s,mode,source))))
  })
  run transitionTest = init(claude).expect(samples.forall(s => events.forall(e => transition(s,e))))
  run imageTest = init(codex).expect(Set(codex,server,route("codex","daemon","room")).forall(a => imageLaw(a)))
  run recycleTest = init(server).expect(Set(submitted,advance(submitted,"holdStop"),advance(submitted,"stopped"))
    .forall(s => Set("verifiedHook","adapter","interrupted").forall(e => stopLaw(s,e))))
  run waitTest = init(claude).expect(Set("abortForm","config","allow").forall(first => spins.forall(cut =>
    humanLaw(first,cut) and agyLaw(agy,cut))))
  run restoreTest = init(native).expect(Set("native","child").forall(mode => Set("pair","room").forall(k =>
    Set("ownIdle","ownDead").forall(p => holdLaw(route("claude",mode,k),p)))))
  run platformTest = init(native).expect(Set("win32","linux","darwin").forall(os =>
    Set("native","child").forall(mode => platformLaw(os,mode))))
  run upgradeTest = init(server).expect(spins.forall(cut => {
    val old = { ...restarting, at: { ...server, owner: "user" } }
    val oldPause = advance(initial(claude),"legacyPaused")
    and {
      advance(old,cut).reason == "" and advance(old,cut).peer == "ready",
      path(oldPause,[cut,"offline","reopen"]).peer == "paused",
      path(oldPause,[cut,"replaceWindow"]).peer == "ready",
      path(pausedCodex,[cut,"offline","replaceWindow"]).reason == "interrupted",
      path(oldPause,[cut,"legacyPrompt"]).peer == "busy",
    }
  }))
  run visibilityTest = init(agy).expect(uncertain.forall(s => visible(s)))
  run epochTest = init(claude).expect(Set(pendingPrompt,folded,waiting,advance(pausedClaude,"submitBegin"))
    .forall(s => epochLaw(s)))
  run capabilityTest = init(claude).expect(Set("retry","sequenced").forall(v =>
    Set("completed","failed","interrupted").forall(e => versionLaw(v,e))))
  run overlapTest = init(claude).expect(Set(advance(pendingPrompt,"drop"),advance(pendingHold,"begin"),
    advance(initial(claude),"begin")).forall(s => overlapLaw(s)))
  run successionTest = init(codex).expect(Set(codex,server,route("codex","daemon","room"))
    .forall(a => successionLaw(a)))
  run probeGenerationTest = init(native).expect(spins.union(Set("disabled","check")).forall(e => probeLaw(e)))
  run custodyTest = init(native).expect(Set(native,route("claude","child","pair")).forall(a => custodyLaw(a)))
  run patrolTest = init(agy).expect(Set("drop","probeTimeout","probeFailed","unknown").forall(e => patrolLaw(e)))



  run switchReplayTest = init(claude).then(take("begin")).then(take("permission")).then(take("same"))
    .then(take("clear")).then(take("begin")).then(take("resume")).then(take("lateReady"))
    .expect(state.peer == "ready" and state.reason == "" and state.session == 1)
  run legacyPauseReplayTest = init(claude).then(take("legacyPaused")).then(take("same")).then(take("clear"))
    .then(take("begin")).then(take("interrupted")).then(take("resume")).expect(state.peer == "ready")
  run legacyReplacementReplayTest = init(claude).then(take("legacyPaused")).then(take("readySnapshot"))
    .then(take("replaceWindow")).expect(state.peer == "ready" and state.reason == "")
  run interruptedReplayTest = init(codex).then(take("begin")).then(take("verifiedHook"))
    .then(take("offline")).then(take("replaceWindow")).then(take("same")).then(take("synthetic"))
    .expect(state.reason == "interrupted").then(take("clear")).expect(state.peer == "ready" and state.reason == "")
  run takeoverReplayTest = init(server).then(take("restartIncomplete")).then(take("same"))
    .then(take("brokerRestart")).then(take("takeover")).then(take("sessionVerified"))
    .expect(state.owner == "user" and state.peer == "ready" and state.reason == "")
  run releaseReplayTest = init(server).then(take("restartIncomplete")).then(take("release"))
    .then(take("same")).expect(state.owner == "user" and state.reason == "")
  run takeoverPauseReplayTest = init(server).then(take("begin")).then(take("adapter"))
    .then(take("takeover")).then(take("sessionVerified")).expect(state.reason == "interrupted")
  run verifiedReplayTest = init(server).then(take("restartIncomplete")).then(take("before"))
    .then(take("handoff")).then(take("clockBack")).then(take("ms")).expect(state.step == "verifyRestart")
    .then(take("sessionVerified")).expect(state.reason == "" and state.step == "")
  run promptReplayTest = init(claude).then(take("begin")).then(take("queue")).then(take("interrupted"))
    .then(take("begin")).then(take("consume")).then(take("drop")).then(take("modReload"))
    .then(take("retry")).then(take("lateReady")).expect(state.peer == "busy" and not(state.retry))
    .then(take("completed")).expect(state.peer == "ready")
  run foldReplayTest = init(claude).then(take("begin")).then(take("interrupted")).then(take("begin"))
    .then(take("queue")).then(take("fold")).then(take("drop")).then(take("permission"))
    .then(take("brokerRestart")).then(take("retry")).expect(state.peer == "needsHuman")
    .then(take("allow")).then(take("completed")).expect(state.peer == "ready")
  run ackReplayTest = init(claude).then(take("begin")).then(take("interrupted")).then(take("queue"))
    .then(take("begin")).then(take("consume")).then(take("ackLost")).then(take("interrupted"))
    .then(take("retry")).expect(state.reason == "interrupted" and not(state.retry))
  run earlyTerminalReplayTest = init(claude).then(take("begin")).then(take("submitBegin")).then(take("interrupted"))
    .then(take("begin")).then(take("completed")).then(take("submitAccepted")).then(take("drop"))
    .then(take("retry")).expect(state.peer == "ready")
  run priorModReplayTest = init(claude).then(take("oldMod")).then(take("begin")).then(take("interrupted"))
    .then(take("queue")).then(take("begin")).then(take("consume")).then(take("drop"))
    .then(take("retry")).then(take("before")).then(take("queue")).then(take("fold"))
    .then(take("ms")).expect(state.step == "resumeHere" and not(state.retry))
    .then(take("submitBegin")).then(take("begin")).then(take("completed")).then(take("submitAccepted"))
    .then(take("send")).expect(state.peer == "ready" and state.reason == "")
  run epochReplayTest = init(claude).then(take("begin")).then(take("interrupted")).then(take("queue"))
    .then(take("begin")).then(take("consume")).then(take("sessionEnd")).then(take("sameEpoch"))
    .then(take("latePrompt")).then(take("lateReady")).then(take("retry"))
    .expect(state.floor > 0 and state.reason == "interrupted" and not(state.retry))
  run disabledReplayTest = init(claude).then(take("begin")).then(take("interrupted")).then(take("queue"))
    .then(take("begin")).then(take("consume")).then(take("drop")).then(take("disabled")).then(take("interrupted"))
    .then(take("enabled")).then(take("retry")).then(take("check")).then(take("terminal"))
    .expect(state.reason == "interrupted" and not(state.retry))
  run promptRotationReplayTest = init(claude).then(take("begin")).then(take("interrupted")).then(take("begin"))
    .then(take("queue")).then(take("fold")).then(take("drop")).then(take("promote"))
    .then(take("retry")).expect(book.prompt == none and book.priorPrompt == folded.prompt and
      book.priorPrompt.scope != book.at and book.priorPrompt.with("scope",book.at) == ticket(book))
    .then(take("latePrompt")).expect(state.reason == "interrupted" and not(state.retry))
  run promptAdmissionReplayTest = init(claude).then(take("begin")).then(take("interrupted"))
    .then(take("statusPending")).then(take("promote")).then(take("queue")).then(take("statusReply"))
    .then(take("begin")).then(take("consume")).expect(state.reason == "interrupted" and state.retry)
    .then(take("ackLost")).then(take("retry")).expect(state.peer == "busy" and not(state.retry))
  run promptAdmissionStaleReplayTest = init(claude).then(take("begin")).then(take("interrupted"))
    .then(take("queue")).then(take("promote")).then(take("begin")).then(take("consume")).then(take("retry"))
    .expect(state.reason == "interrupted" and not(state.retry))
  run legacyModReplayTest = init(claude).then(take("begin")).then(take("interrupted")).then(take("legacyBegin"))
    .then(take("check")).then(take("heartbeat")).then(take("unknown")).then(take("before"))
    .then(take("brokerRestart")).then(take("ms")).expect(state.peer == "paused" and state.step == "resumeHere")
    .then(take("legacyPrompt")).then(take("begin")).then(take("lateReady")).expect(state.peer == "busy")
  run imageReplayTest = init(codex).then(take("begin")).then(take("verifiedHook")).then(take("blank"))
    .then(take("synthetic")).then(take("subagent")).then(take("checkingImage")).then(take("imageFound"))
    .expect(state.peer == "busy" and state.reason == "").then(take("verifiedHook")).then(take("image"))
    .expect(state.peer == "busy" and state.turn == 3)
  run delayedImageReplayTest = init(codex).then(take("begin")).then(take("verifiedHook"))
    .then(take("checkingImage")).then(take("completed")).then(take("imageFound"))
    .expect(state.peer == "ready" and state.turn == 2).then(take("verifiedHook"))
    .then(take("checkingImage")).then(take("verifiedHook")).then(take("imageFound"))
    .expect(state.reason == "interrupted")
  run imageBoundaryReplayTest = init(route("codex","daemon","room")).then(take("begin"))
    .then(take("verifiedHook")).then(take("checkingImage")).then(take("endpoint")).then(take("imageFound"))
    .expect(state.reason == "interrupted").then(take("text")).expect(state.peer == "busy")
  run twoImagesReplayTest = init(codex).then(take("begin")).then(take("verifiedHook")).then(take("checkingImage"))
    .then(take("before")).then(take("retryImage")).then(take("completed")).then(take("checkingImage"))
    .then(take("lateImage")).then(take("ms")).expect(state.turn == 3 and state.step == "resumeHere")
    .then(take("lostStop")).then(take("imageFound")).expect(state.peer == "busy")
    .then(take("check")).then(take("terminal")).expect(state.peer == "ready")
    .then(take("verifiedHook")).then(take("checkingImage")).then(take("imageAbsent"))
    .expect(state.reason == "interrupted" and not(state.fenced))
  run recycleReplayTest = init(server).then(take("begin")).then(take("requestStop")).then(take("signal"))
    .then(take("verifiedHook")).then(take("holdStop")).then(take("brokerRestart")).then(take("adapter"))
    .expect(state.reason == "").then(take("begin")).then(take("lateStop")).expect(state.reason == "")
    .then(take("verifiedHook")).expect(state.reason == "interrupted")
  run recycleIdentityReplayTest = init(server).then(take("begin")).then(take("requestStop")).then(take("signal"))
    .then(take("ambiguousHook")).then(take("fiveMinutes")).expect(state.step == "checkWindow" and state.reason == "")
    .then(take("verifiedHook")).then(take("newProcess")).then(take("adapter")).expect(state.reason == "interrupted")
  run ordinaryInterruptReplayTest = init(server).then(take("begin")).then(take("requestStop"))
    .then(take("adapter")).then(take("signal")).expect(state.reason == "interrupted")
  run delayedInterruptReplayTest = init(server).then(take("begin")).then(take("requestStop")).then(take("signal"))
    .then(take("interrupted")).then(take("stopped")).then(take("brokerRestart")).then(take("verifiedHook"))
    .then(take("interrupted")).expect(state.reason == "").then(take("begin")).then(take("interrupted"))
    .expect(state.reason == "interrupted")
  run overlapReplayTest = init(claude).then(take("begin")).then(take("interrupted")).then(take("queue"))
    .then(take("begin")).then(take("consume")).then(take("drop")).then(take("permission")).then(take("check"))
    .then(take("liveWait")).then(take("fiveMinutes")).expect(state.step == "answerHere")
    .then(take("permissionB")).then(take("allow")).then(take("config")).expect(state.step == "answerHere")
    .then(take("allowB")).then(take("retry")).expect(state.peer == "busy")
  run waitsReplayTest = init(claude).then(take("begin")).then(take("permission")).then(take("form"))
    .then(take("otherConfig")).then(take("config")).then(take("config")).then(take("modReload"))
    .then(take("check")).then(take("liveWait")).expect(state.peer == "needsHuman")
    .then(take("abortForm")).then(take("retryReset")).expect(state.peer == "busy" and not(state.retry))
  run waitRaceReplayTest = init(claude).then(take("begin")).then(take("permission")).then(take("resetLost"))
    .then(take("form")).then(take("retryReset")).expect(state.peer == "needsHuman")
    .then(take("abortForm")).then(take("modReload")).then(take("check")).then(take("working"))
    .expect(state.peer == "busy" and not(state.retry))
  run lostWaitReplayTest = init(claude).then(take("begin")).then(take("permission")).then(take("lostStop"))
    .then(take("modReload")).then(take("check")).then(take("unknown")).then(take("before"))
    .then(take("handoff")).then(take("ms")).expect(state.step == "checkWindow")
    .then(take("check")).then(take("terminal")).expect(state.peer == "ready" and state.step == "")
  run agyReplayTest = init(agy).then(take("preInvocation")).then(take("postInvocation"))
    .then(take("continuation")).then(take("lostStop")).then(take("check")).then(take("unknown"))
    .then(take("before")).then(take("brokerRestart")).then(take("ms")).then(take("status"))
    .expect(state.peer == "busy" and state.step == "checkWindow").then(take("check")).then(take("terminal"))
    .expect(state.peer == "ready" and state.step == "")
  run agyRaceReplayTest = init(agy).then(take("preInvocation")).then(take("captureStop"))
    .then(take("continuation")).then(take("deliverStop")).then(take("captureStop")).then(take("preInvocation"))
    .then(take("deliverStop")).then(take("lostStop")).then(take("check")).then(take("heartbeat"))
    .then(take("postInvocation")).then(take("drop")).then(take("fiveMinutes"))
    .expect(state.peer == "busy" and state.step == "checkWindow")
    .then(take("check")).then(take("terminal")).expect(state.peer == "ready")
    .then(take("preInvocation")).then(take("clear")).expect(state.peer == "ready")
  run naturalReplayTest = init(native).then(take("mismatch")).then(take("check")).then(take("freshMod"))
    .then(take("ownIdle")).expect(not(state.fenced)).then(take("begin")).then(take("mismatch"))
    .then(take("interrupted")).then(take("check")).then(take("ownIdle")).then(take("check")).then(take("original"))
    .expect(state.reason == "interrupted" and state.requested == 0)
    .then(take("expectedResume")).expect(state.reason == "interrupted" and not(state.fenced))
  run contextReplayTest = init(native).then(take("mismatch")).then(take("check")).then(take("work"))
    .then(take("ownIdle")).then(take("before")).then(take("brokerRestart")).then(take("mismatch"))
    .then(take("ms")).expect(state.step == "checkOriginal" and state.requested == 0)
    .then(take("drain")).then(take("check")).then(take("ownIdle")).then(take("wake"))
    .then(take("handoff")).then(take("check")).then(take("otherSession")).expect(state.requested == 1)
    .then(take("work")).then(take("drain")).then(take("check")).then(take("original")).expect(not(state.fenced) and state.session == 1)
  run contextChildReplayTest = init(route("claude","child","room")).then(take("mismatch"))
    .then(take("check")).then(take("foreignDead")).then(take("newProcess")).then(take("ownDead"))
    .expect(state.requested == 0).then(take("mismatch")).then(take("check")).then(take("ownDead")).then(take("brokerRestart"))
    .then(take("wake")).then(take("fiveMinutes")).expect(state.requested == 1 and state.step == "checkOriginal")
    .then(take("check")).then(take("original")).expect(state.requested == 0 and state.step == "")
  run temporaryReplayTest = init(native).then(take("mismatch")).then(take("check")).then(take("temporary"))
    .then(take("ownIdle")).then(take("check")).then(take("ownDead")).then(take("fiveMinutes"))
    .expect(state.owner == "nxbridge" and state.requested == 0 and state.step == "")
    .then(take("handback")).then(take("mismatch")).then(take("check")).then(take("ownIdle"))
    .expect(state.requested == 1)
  run contextOfflineReplayTest = init(native).then(take("mismatch")).then(take("offline"))
    .then(take("check")).then(take("ownIdle")).expect(state.requested == 0)
    .then(take("ownDead")).then(take("brokerRestart")).then(take("check")).then(take("original"))
    .expect(state.peer == "ready" and not(state.fenced))
  run contextClaimReplayTest = init(native).then(take("mismatch")).then(take("check")).then(take("ownIdle"))
    .then(take("leave")).then(take("rejoin")).then(take("check")).then(take("original"))
    .then(take("ownDead")).then(take("fiveMinutes")).expect(state.requested == 1 and state.step == "checkOriginal")
    .then(take("claimVerified")).expect(state.requested == 0 and not(state.fenced))
  run scopeReplayTest = init(native).then(take("mismatch")).then(take("before")).then(take("leave"))
    .then(take("fiveMinutes")).then(take("rejoin")).then(take("status")).expect(state.step == "")
    .then(take("fiveMinutes")).expect(state.step == "").then(take("mismatch"))
    .then(take("before")).then(take("ms")).expect(state.step == "checkOriginal")
    .then(take("takeover")).then(take("check")).then(take("ownDead")).expect(state.requested == 0 and state.step == "")
}
