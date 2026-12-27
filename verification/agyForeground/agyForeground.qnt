


module agyForeground {



  type Packet = {
    kind: str, source: str, done: bool, layout: str, received: bool,
    batch: int, atStep: int, anchor: int, ids: List[int], notices: List[int], body: bool
  }
  pure val tools = Set("MCP_TOOL","CALL_MCP_TOOL","GENERIC")
  pure val layouts = Set("singleLine","pretty","textBlocks","timestamped")
  pure val message = {
    kind: "MCP_TOOL", source: "MODEL", done: true, layout: "singleLine", received: true,
    batch: 1, atStep: 4, anchor: 1, ids: [1,2], notices: [], body: true
  }
  pure val notice = { ...message, ids: [], notices: [3,4], anchor: 3 }
  pure val single = { ...notice, notices: [3] }
  pure val mixed = { ...message, notices: [3,4] }
  pure val prompt = { ...message, kind: "USER_INPUT", source: "USER_EXPLICIT" }
  pure val pickup = Set(message,notice,mixed)


  pure def shortIds(p: Packet): List[int] = if (p.ids == []) p.notices else p.ids
  pure def ordered(req: Packet, ids: List[int]): bool =
    if (req.ids != []) ids == req.ids else req.notices != [] and ids == req.notices

  pure def matches(req: Packet, p: Packet): bool =
    p.batch == req.batch and p.anchor == req.anchor and p.ids == req.ids and
      p.notices == req.notices and p.body and
      (if (req.kind == "USER_INPUT") p.atStep >= req.atStep and p.source == "USER_EXPLICIT" and p.kind == "USER_INPUT"
       else p.atStep == req.atStep and tools.contains(p.kind) and p.source == "MODEL" and p.done and layouts.contains(p.layout) and p.received)
  pure val badRows = Set("foreignSource","unfinished","wrongKind","toolInput","history","nested","truncated",
    "savedFile","viewFile","malformed","wrongBatch","wrongStep","wrongAnchor","wrongOrder","extraNotice","missingText","wrongStatus")
  pure def change(p: Packet,e: str): Packet =
    if (tools.contains(e)) { ...p, kind: e }
    else if (e == "foreignSource") { ...p, source: "USER_EXPLICIT" }
    else if (e == "unfinished") { ...p, done: false }
    else if (e == "wrongKind") { ...p, kind: "PLANNER_RESPONSE" }
    else if (e == "wrongBatch") { ...p, batch: 2 }
    else if (e == "wrongStep") { ...p, atStep: 3 }
    else if (e == "laterStep") { ...p, atStep: 5 }
    else if (e == "wrongAnchor") { ...p, anchor: 2 }
    else if (e == "wrongOrder")
      (if (p.ids == []) { ...p, notices: [4,3] } else { ...p, ids: [2,1] })
    else if (e == "extraNotice") { ...p, notices: p.notices.append(5) }
    else if (e == "missingText") { ...p, body: false }
    else if (e == "wrongStatus") { ...p, received: false }
    else { ...p, layout: e }



  type Identity = { room: int, member: int, sid: int, binding: int, epoch: int, attempt: int, noticeAttempt: int }
  pure val current = { room: 1, member: 1, sid: 1, binding: 1, epoch: 1, attempt: 1, noticeAttempt: 1 }
  type Scan = { identity: Identity, version: int, source: str, proof: bool }
  pure val idle = { identity: current, version: -1, source: "", proof: false }
  type Book = {
    identity: Identity, version: int, endpoint: str, record: str, enabled: bool, paused: bool, joined: bool,
    issued: Identity, requested: Packet, row: Packet, evidence: Identity, copy: str, notice: str, active: bool,
    read: Scan, cached: Scan, fault: bool, pass: bool, proven: int,
    viewer: str, wake: bool, interactive: bool, busy: bool, invocation: int, stop: int,
    stepKnown: bool, anchor: bool, end: bool, sample: bool, stable: bool, waiting: bool, overdue: bool, anchorOnly: bool
  }
  pure def initial(req: Packet): Book = {
    identity: current, version: 1, endpoint: "foreground", record: "absent", enabled: true, paused: false, joined: true,
    issued: current, requested: req, row: req, evidence: current,
    copy: if (req.ids == []) "" else if (req == prompt) "sending" else "unknown",
    notice: if (req.notices == []) "" else "unknown", active: req == prompt,
    read: idle, cached: idle, fault: true, pass: false, proven: 0,
    viewer: "self", wake: false, interactive: true, busy: false, invocation: 0, stop: -1,
    stepKnown: false, anchor: false, end: false, sample: false, stable: false, waiting: false, overdue: false, anchorOnly: false
  }
  pure val base = initial(message)
  pure val records = Set("live","disk","absent","badRecord","recordRootChanged","recordSidChanged")
  pure val invalid = Set("missing","pendingContext","wrongPid","wrongBinding","wrongSession","ambiguous",
    "wrongHome","symlink","escapedPath","foreignRoot","acp","stale","unbound")
  pure val endpoints = invalid.union(Set("foreground"))
  pure val viewers = Set("self","roomPeer","outside","former")
  pure val changes = Set("move","rejoin","switch","rebind","generation","retry","newNotice")
  pure def rotate(i: Identity,e: str): Identity =
    if (e == "move") { ...i, room: i.room+1 }
    else if (e == "rejoin") { ...i, member: i.member+1 }
    else if (e == "switch") { ...i, sid: i.sid+1 }
    else if (e == "rebind") { ...i, binding: i.binding+1 }
    else if (e == "generation") { ...i, epoch: i.epoch+1 }
    else if (e == "retry") { ...i, attempt: i.attempt+1 }
    else { ...i, noticeAttempt: i.noticeAttempt+1 }
  pure def allowed(s: Book): bool = s.joined and s.enabled


  pure def scope(i: Identity, j: Identity): bool =
    i.room == j.room and i.member == j.member and i.sid == j.sid
  pure def issuedTo(i: Identity, j: Identity): bool =
    scope(i,j) and i.attempt == j.attempt and i.noticeAttempt == j.noticeAttempt
  pure def receipt(s: Book): bool =
    issuedTo(s.issued,s.identity) and issuedTo(s.issued,s.evidence) and matches(s.requested,s.row) and
      ordered(s.requested,if (s.anchorOnly) [s.row.anchor] else shortIds(s.row))
  pure def source(s: Book): str =
    if (not(allowed(s))) ""
    else if (Set("live","disk").contains(s.record)) s.record
    else if (s.record == "absent" and s.endpoint == "foreground") "endpoint"
    else ""
  pure def needs(s: Book): bool =
    s.copy == "unknown" or s.notice == "unknown" or s.copy == "sending" and not(s.active)
  pure def valid(s: Book,scan: Scan): bool =
    scan != idle and scan.identity == s.identity and scan.version == s.version and scan.source == source(s)
  pure def failed(s: Book): Book = { ...s, fault: true, pass: false, read: idle }
  pure def checked(s: Book): Book = { ...s, fault: false, pass: true, read: idle }
  pure def start(s: Book): Book = {
    val ticket = { identity: s.identity, version: s.version, source: source(s), proof: false }
    if (s.read != idle) s
    else if (not(allowed(s))) { ...s, pass: false }
    else if (not(needs(s))) checked(s)
    else if (source(s) == "") failed({ ...s, cached: ticket })
    else if (valid(s,s.cached) and not(s.cached.proof)) checked(s)
    else { ...s, pass: false, read: { ...ticket, proof: receipt(s) } }
  }
  pure def finish(s: Book): Book =
    if (s.read == idle) s
    else if (not(valid(s,s.read)) or not(needs(s))) failed(s)
    else if (not(s.read.proof)) checked({ ...s, cached: s.read })
    else checked({ ...s, cached: idle, proven: s.proven+1,
      copy: if (s.copy == "") "" else "contextObserved",
      notice: if (s.notice == "") "" else "observed" })

  pure def visible(s: Book): bool =
    Set("self","roomPeer").contains(s.viewer) and allowed(s) and not(s.paused) and
      s.endpoint == "foreground" and s.interactive and not(s.busy) and s.wake
  pure def bound(s: Book): bool = allowed(s) and s.endpoint == "foreground"
  pure def checkWindow(s: Book): bool = bound(s) and s.busy and s.waiting and s.overdue
  pure def turn(s: Book,e: str): Book =
    if (e == "wake") { ...s, wake: true }
    else if (viewers.contains(e)) { ...s, viewer: e }
    else if (e == "headless") { ...s, interactive: false }

    else if (e == "rotateTranscript")
      invalidate({ ...s, stepKnown: s.busy and s.stepKnown, anchor: false, end: false, sample: false, stable: false })
    else if (not(bound(s))) s
    else if (e == "sameStep" and s.stepKnown) s
    else if (e == "pre" or e == "sameStep" or e == "legacyBusy")
      { ...s, invocation: s.invocation+1, busy: true, stepKnown: e != "legacyBusy", anchor: e != "legacyBusy",
        end: false, sample: false, stable: false,
        waiting: false, overdue: false }
    else if (not(s.busy)) s
    else if (e == "captureStop") { ...s, stop: s.invocation }
    else if (e == "stop" and s.stop == s.invocation) { ...s, busy: false, stepKnown: s.anchor }
    else if (e == "nativeEnd" or e == "tailMoved")
      { ...s, end: e == "nativeEnd", sample: false, stable: false }
    else if (e == "budget" and s.sample) { ...s, stable: true }
    else if (e == "fiveMinutes" and s.waiting) { ...s, overdue: true }
    else if (e == "patrol")
      (if (s.end and s.anchor and s.stable and s.sample) { ...s, busy: false }
       else { ...s, waiting: true, sample: s.anchor and s.end })
    else s
  pure val rows = tools.union(layouts).union(badRows).union(Set("complete","laterStep"))
  pure val events = records.union(endpoints).union(rows).union(viewers).union(changes).union(Set(
    "start","apply","readError","batchError","restart","active","release","leave","pause","resume","disable","enable",
    "wake","headless","pre","legacyBusy","captureStop","stop","nativeEnd","tailMoved","budget","patrol","status",
    "sessionStart","post","silence","wrongEnd","clockBack","limited","reissue","oldToken",
    "fiveMinutes","anchorOnly","wholeIds","sameStep","rotateTranscript"))

  pure def invalidate(s: Book): Book = { ...s, version: s.version+1, pass: false }

  pure def discardTickets(s: Book): Book =
    invalidate({ ...s, stop: -1, end: false, sample: false, stable: false })
  pure def unbind(s: Book): Book =
    discardTickets({ ...s, stepKnown: false, anchor: false, waiting: false, overdue: false })
  pure def issue(s: Book, i: Identity): Book =
    invalidate({ ...s, identity: i, issued: i, requested: { ...s.requested, batch: s.requested.batch+1 } })
  pure def renew(s: Book,e: str): Book =
    if (e == "retry" or e == "newNotice") {
      val pending = if (e == "retry") s.copy == "unknown" else s.notice == "unknown"
      if (not(pending and allowed(s) and scope(s.issued,s.identity))) s
      else issue(s,rotate(s.identity,e))
    }
    else unbind({ ...s, identity: rotate(s.identity,e), joined: e == "rejoin" or s.joined,
      wake: s.wake and not(Set("move","rejoin").contains(e)) })
  pure def advance(s: Book,e: str): Book =
    if (e == "start") start(s)
    else if (e == "apply") finish(s)
    else if (e == "restart") { ...s, cached: idle, read: idle, pass: false, stop: -1, sample: false, stable: false }
    else if (e == "readError" or e == "batchError" or e == "limited") failed(s)
    else if (e == "release" and s.active) invalidate({ ...s, active: false, copy: "unknown" })
    else if (e == "active" and s.requested.kind == "USER_INPUT" and s.copy == "unknown")
      invalidate({ ...s, active: true, copy: "sending" })
    else if (e == "leave") unbind({ ...s, joined: false, wake: false })
    else if (e == "pause" or e == "resume") { ...s, paused: e == "pause" }
    else if (e == "disable" or e == "enable")
      (if (s.enabled == (e == "enable")) s else discardTickets({ ...s, enabled: e == "enable" }))
    else if (records.contains(e)) invalidate({ ...s, record: e })
    else if (endpoints.contains(e)) (if (s.endpoint == e) s else unbind({ ...s, endpoint: e }))
    else if (e == "wholeIds" or e == "anchorOnly") invalidate({ ...s, anchorOnly: e == "anchorOnly" })

    else if (e == "reissue" and allowed(s) and not(s.paused) and needs(s) and not(scope(s.issued,s.identity)))
      issue(s,s.identity)
    else if (e == "complete") invalidate({ ...s, row: s.requested, evidence: s.identity })
    else if (e == "oldToken") invalidate({ ...s, row: { ...s.requested, batch: s.requested.batch-1 }, evidence: s.identity })
    else if (rows.contains(e)) invalidate({ ...s, row: change(s.row,e) })
    else if (changes.contains(e)) renew(s,e)
    else turn(s,e)
  pure def path(s: Book,es: List[str]): Book = es.foldl(s,(a,e) => advance(a,e))

  pure def rank(s: Book): int =
    if (not(needs(s))) 0 else if (s.read == idle) 2 else if (valid(s,s.read)) 1 else 3

  pure def progress(s: Book): bool = {
    val successors = Set("start","apply","status").map(e => advance(s,e)).exclude(Set(s))
    rank(s) == 0 or (successors.size() > 0 and successors.forall(t => rank(t) < rank(s)))
  }
  pure def legal(s: Book,e: str): bool = {
    val t = advance(s,e)
    and {
      t.proven <= 1,
      (t.proven > s.proven) implies (e == "apply" and valid(s,s.read) and s.read.proof and
        source(s) != "" and issuedTo(s.identity,s.issued) and issuedTo(s.identity,s.evidence) and
        needs(s) and matches(s.requested,s.row)),
      (t.issued != s.issued) implies (allowed(s) and t.requested.batch > s.requested.batch and
        (if (e == "reissue") not(scope(s.identity,s.issued)) else scope(s.identity,s.issued))),
      (needs(t) and source(t) == "") implies not(t.pass),
      (s.active and e != "release") implies t.copy == "sending",
      (s.copy == "contextObserved") implies t.copy == "contextObserved",
      (s.notice == "observed") implies t.notice == "observed",
      (s.busy and not(t.busy)) implies (bound(s) and
        (e == "stop" and s.stop == s.invocation or e == "patrol" and s.end and s.sample and s.stable and s.anchor)),
      (checkWindow(t)) implies (t.busy and not(visible(t))),
      (s.anchor and Set("disable","enable").contains(e)) implies t.anchor,
      (s.stepKnown and e == "sameStep") implies t == s,
      visible(t) implies (allowed(t) and t.interactive and not(t.busy or t.paused) and t.wake),
      (e == "status") implies t == s,
    }
  }
  type View = {
    source: str, reading: bool, pass: bool, fault: bool, copy: str, notice: str,
    proven: int, busy: bool, wakeVisible: bool, batch: int, authorized: bool, checkWindow: bool
  }
  pure def project(s: Book): View = {
    source: source(s), reading: s.read != idle, pass: s.pass, fault: s.fault, copy: s.copy,
    notice: s.notice, proven: s.proven, busy: s.busy, wakeVisible: visible(s),
    batch: s.requested.batch, authorized: allowed(s) and issuedTo(s.issued,s.identity), checkWindow: checkWindow(s)
  }
  var book: Book
  var state: View
  var event: str
  action init(req: Packet,label: str): bool = all {
    book' = initial(req), state' = project(initial(req)), event' = label
  }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }

  run shapeTest = init(message,"message").expect(pickup.forall(req => tools.forall(tool => layouts.forall(layout => {
    val s = path(initial(req),[tool,layout])
    val done = finish(start(s))
    and {
      done.proven == 1, done.pass, not(needs(done)), progress(s), progress(start(s)),
      badRows.forall(e => not(matches(req,change(s.row,e)))),
    }
  }))))
  run sourceTest = init(notice,"notice").expect(pickup.forall(req =>
    invalid.union(Set("badRecord","recordRootChanged","recordSidChanged")).forall(e => {
      val s = advance(initial(req),e)
      val cached = path(s,["start","apply","start","batchError","start","status"])
      and {
        source(s) == "", not(cached.pass), cached.fault, cached.proven == 0,
        Set("live","disk","endpoint").forall(location => {
          val t = if (location == "endpoint") path(cached,["foreground","absent"]) else advance(cached,location)
          source(t) == location and progress(t) and finish(start(t)).proven == 1
        }),
      }
    })))
  run raceTest = init(mixed,"mixed").expect(pickup.forall(req => {
    val s = start(initial(req))
    val relevant = changes.filter(e => renew(s,e) != s)
    val conflicts = relevant.union(invalid).union(Set("leave","disable","badRecord","restart","truncated"))
    conflicts.forall(e => finish(advance(s,e)).proven == 0) and
      relevant.forall(e => path(s,[e,"apply","start","apply"]).proven ==
        (if (e == "rebind" or e == "generation") 1 else 0)) and
      changes.exclude(relevant).forall(e => finish(advance(s,e)).proven == 1) and
      events.forall(e => legal(s,e) and legal(finish(s),e))
  }))
  pure val transfers = Set("move","rejoin","switch")
  run renewalTest = init(mixed,"mixed").expect(pickup.forall(req => changes.exclude(transfers).forall(e => {
    val stale = path(initial(req),["start",e,"complete"])
    val settled = path(stale,["apply","start","apply"])
    settled.proven == 1 and not(needs(settled)) and progress(stale)
  })) and Set("retry","newNotice").forall(e => {
    val s = path(initial(mixed),["pre","nativeEnd","patrol",e,"budget","patrol"])
    not(s.busy) and s.proven == 0
  }))
  run transferTest = init(mixed,"mixed").expect(pickup.union(Set(prompt)).forall(req => transfers.forall(e => {
    val stale = path(initial(req),["release","start",e,"complete","apply","start","apply"])
    val echo = path(stale,["retry","newNotice","rebind","generation","restart","complete","start","apply"])
    val renewed = path(echo,["reissue","oldToken","start","apply"])
    val nextRow = advance(renewed,"complete")
    and {
      stale.proven == 0, needs(stale), echo.proven == 0, echo.issued == current,
      legal(echo,"reissue"), renewed.proven == 0, renewed.requested.batch != req.batch,
      progress(nextRow), finish(start(nextRow)).proven == 1,
      events.forall(k => legal(stale,k) and legal(renewed,k)),
    }
  })))
  run cacheTest = init(message,"message").expect(pickup.forall(req => badRows.forall(e => {
    val miss = path(initial(req),[e,"start","apply","start","apply"])
    val disappeared = path(miss,["missing","start"])
    val ready = path(disappeared,["foreground","start","complete"])
    and {
      miss.proven == 0, needs(miss), disappeared.fault, not(disappeared.pass),
      progress(ready), progress(finish(ready)), path(ready,["apply","start","apply"]).proven == 1,
    }
  })))
  run activeTest = init(prompt,"prompt").expect({
    val s = path(initial(prompt),["live","start","apply"])
    val flight = path(s,["release","start","active"])
    and {
      events.forall(e => legal(s,e)), s.copy == "sending", finish(flight).copy == "sending",
      not(matches(prompt,change(prompt,"wrongStep"))), matches(prompt,change(prompt,"laterStep")),
      pickup.forall(req => not(matches(req,change(req,"laterStep")))),
      path(flight,["apply","release","start","apply"]).copy == "contextObserved",
    }
  })
  run noticeOrderTest = init(notice,"notice").expect({
    val cropped = path(initial(notice),["anchorOnly","start","apply"])
    and {
      not(ordered(notice,[3])), not(ordered(notice,[4,3])), ordered(notice,[3,4]),
      ordered(single,[3]), ordered(mixed,[1,2]), not(ordered(mixed,[1,2,3,4])),
      cropped.proven == 0, path(cropped,["wholeIds","start","apply"]).notice == "observed",
    }
  })
  run sameWindowTest = init(message,"message").expect({
    val activeTurn = path(base,["wake","pre","captureStop","nativeEnd","patrol"])
    val old = path(activeTurn,["disable","enable","budget","stop","patrol"])
    and {
      old.busy, old.anchor, not(old.stable), old.stop == -1,
      Set(["disable","enable"],["enable"],["foreground"],["restart"],["disable","restart","enable"]).forall(sequence => {
        val same = path(activeTurn,sequence)
        same.anchor and visible(path(same,["nativeEnd","patrol","budget","patrol"]))
      }),
      Set("rebind","generation","legacyBusy","switch","rejoin","move").forall(e => {
        val stale = path(activeTurn,[e,"nativeEnd","patrol","budget","patrol","fiveMinutes","silence","patrol"])
        not(stale.anchor) and stale.busy and checkWindow(stale) and
          not(path(stale,["captureStop","stop"]).busy)
      }),
    }
  })
  run repeatedStepTest = init(message,"message").expect({
    val activeTurn = path(base,["wake","pre","captureStop","nativeEnd","patrol","budget"])
    Set("stop","patrol").forall(e => {
      val ready = advance(activeTurn,e)
      val restored = path(ready,["restart","sameStep"])
      val rotated = advance(activeTurn,"rotateTranscript")
      and {
        advance(activeTurn,"sameStep") == activeTurn, visible(ready), visible(restored),
        visible(path(ready,["disable","enable","sameStep"])),
        path(ready,["disable","rotateTranscript","enable","sameStep"]).busy,
        visible(path(rotated,["sameStep","stop"])), path(rotated,["sameStep","stop","sameStep"]).busy,
        path(rotated,["pre","stop"]).busy,
        restored.invocation == ready.invocation, advance(restored,"pre").busy,
        Set("rotateTranscript","rebind","generation","rejoin").forall(change => {
          val fresh = path(restored,[change,"sameStep"])
          fresh.busy and fresh.invocation > restored.invocation
        }),
      }
    })
  })
  run wakeTest = init(message,"message").expect({
    val busy = path(base,["wake","pre","captureStop","pre","stop","sessionStart","post","silence","budget","patrol"])
    val sampled = path(busy,["nativeEnd","patrol"])
    val ready = path(sampled,["budget","patrol"])
    and {
      busy.busy, not(visible(busy)), advance(sampled,"patrol").busy,
      path(sampled,["tailMoved","budget","patrol"]).busy,
      path(sampled,["pre","budget","patrol"]).busy,
      path(busy,["legacyBusy","nativeEnd","patrol","budget","patrol"]).busy,
      visible(ready), visible(advance(ready,"roomPeer")), not(advance(ready,"roomPeer").pass),
      not(visible(path(ready,["leave","rejoin"]))), visible(path(ready,["leave","rejoin","wake"])),
      Set("outside","former","leave","pause","disable","headless","pre","acp").forall(e => not(visible(advance(ready,e)))),
      events.forall(e => legal(sampled,e) and legal(ready,e)),
    }
  })
  run counterexampleTest = init(mixed,"mixed").expect({
    val diskOnly = if (base.record == "absent") "" else base.record
    val stale = path(base,["missing","start","start"])
    diskOnly == "" and source(base) == "endpoint" and needs(stale) and stale.fault and not(stale.pass) and
      finish(start(advance(base,"pretty"))).proven == 1 and finish(start(advance(base,"textBlocks"))).proven == 1
  })

  run fallbackReplayTest = init(mixed,"mixed").then(take("missing")).then(take("start")).then(take("start"))
    .then(take("batchError")).then(take("start")).expect(state.fault and not(state.pass))
    .then(take("foreground")).then(take("pretty")).then(take("start")).then(take("apply"))
    .expect(state.copy == "contextObserved" and state.notice == "observed" and state.pass)
  run blocksReplayTest = init(notice,"notice").then(take("CALL_MCP_TOOL")).then(take("textBlocks"))
    .then(take("start")).then(take("limited")).then(take("start")).then(take("apply"))
    .then(take("restart")).then(take("start")).expect(state.notice == "observed" and state.proven == 1)
  run timestampedReplayTest = init(mixed,"mixed").then(take("GENERIC"))
    .then(take("savedFile")).then(take("start")).then(take("apply")).expect(state.copy == "unknown")
    .then(take("viewFile")).then(take("start")).then(take("apply")).expect(state.notice == "unknown")
    .then(take("timestamped")).then(take("start")).then(take("apply"))
    .expect(state.copy == "contextObserved" and state.notice == "observed" and state.proven == 1)
  run noticeOrderReplayTest = init(notice,"notice").then(take("anchorOnly")).then(take("start")).then(take("apply"))
    .expect(state.notice == "unknown").then(take("wholeIds")).then(take("start")).then(take("apply"))
    .expect(state.notice == "observed")
  run sameWindowReplayTest = init(message,"message").then(take("wake")).then(take("pre")).then(take("captureStop"))
    .then(take("disable")).then(take("enable")).then(take("stop")).expect(state.busy).then(take("foreground"))
    .then(take("nativeEnd")).then(take("patrol")).then(take("budget")).then(take("patrol")).expect(state.wakeVisible)
  run changedWindowReplayTest = init(message,"message").then(take("wake")).then(take("pre")).then(take("generation"))
    .then(take("nativeEnd")).then(take("patrol")).then(take("budget")).then(take("patrol")).then(take("fiveMinutes"))
    .expect(state.busy and state.checkWindow).then(take("captureStop")).then(take("stop")).expect(state.wakeVisible)
  run sourceReplayTest = init(message,"message").then(take("badRecord")).then(take("start"))
    .then(take("absent")).then(take("symlink")).then(take("start")).expect(not(state.pass))
    .then(take("disk")).then(take("start")).then(take("apply")).expect(state.proven == 1)
  run malformedReplayTest = init(mixed,"mixed").then(take("GENERIC")).then(take("nested"))
    .then(take("start")).then(take("apply")).then(take("start")).then(take("truncated"))
    .then(take("start")).then(take("apply")).then(take("complete")).then(take("wrongOrder"))
    .then(take("start")).then(take("apply")).expect(state.proven == 0).then(take("complete"))
    .then(take("start")).then(take("apply")).expect(state.proven == 1)
  run epochReplayTest = init(message,"message").then(take("start")).then(take("rebind")).then(take("apply"))
    .expect(state.copy == "unknown").then(take("generation")).then(take("start")).then(take("apply"))
    .expect(state.copy == "contextObserved" and state.proven == 1)
  run noticeAttemptReplayTest = init(notice,"notice").then(take("start")).then(take("newNotice"))
    .then(take("apply")).expect(state.notice == "unknown")
    .then(take("complete")).then(take("start")).then(take("apply")).expect(state.notice == "observed")
  run attemptReplayTest = init(message,"message").then(take("start")).then(take("retry"))
    .then(take("apply")).expect(state.copy == "unknown")
    .then(take("complete")).then(take("start")).then(take("newNotice")).then(take("apply"))
    .expect(state.copy == "contextObserved")
  run membershipReplayTest = init(mixed,"mixed").then(take("start")).then(take("leave"))
    .then(take("rejoin")).then(take("apply")).then(take("complete")).then(take("start")).then(take("apply"))
    .expect(state.proven == 0 and not(state.authorized)).then(take("retry")).then(take("newNotice"))
    .then(take("reissue")).then(take("oldToken")).then(take("start")).then(take("apply"))
    .expect(state.proven == 0 and state.batch == 2).then(take("complete")).then(take("start")).then(take("apply"))
    .expect(state.copy == "contextObserved" and state.notice == "observed")
  run switchReplayTest = init(message,"message").then(take("switch")).then(take("complete")).then(take("restart"))
    .then(take("start")).then(take("apply")).expect(state.proven == 0 and state.copy == "unknown")
    .then(take("move")).then(take("complete")).then(take("start")).then(take("apply"))
    .expect(state.proven == 0 and not(state.authorized))
  run promptStepReplayTest = init(prompt,"prompt").then(take("live")).then(take("release"))
    .then(take("laterStep")).then(take("start")).then(take("apply")).expect(state.copy == "contextObserved")
  run pickupStepReplayTest = init(message,"message").then(take("laterStep")).then(take("start"))
    .then(take("apply")).expect(state.copy == "unknown" and state.proven == 0)
  run activeReplayTest = init(prompt,"prompt").then(take("live")).then(take("start")).then(take("release"))
    .then(take("start")).then(take("active")).then(take("apply")).expect(state.copy == "sending")
    .then(take("release")).then(take("start")).then(take("apply")).expect(state.copy == "contextObserved")
  run stopReplayTest = init(message,"message").then(take("wake")).then(take("roomPeer"))
    .then(take("pre")).then(take("captureStop")).then(take("pre")).then(take("stop")).expect(state.busy)
    .then(take("captureStop")).then(take("stop")).expect(state.wakeVisible)
    .then(take("outside")).expect(not(state.wakeVisible))
  run repeatedStepReplayTest = init(message,"message").then(take("wake")).then(take("pre")).then(take("captureStop"))
    .then(take("sameStep")).then(take("stop")).then(take("sameStep")).expect(state.wakeVisible)
    .then(take("restart")).then(take("sameStep")).expect(not(state.busy))
    .then(take("rotateTranscript")).then(take("sameStep")).expect(state.busy)
    .then(take("nativeEnd")).then(take("patrol")).then(take("budget")).then(take("patrol"))
    .then(take("sameStep")).expect(state.wakeVisible).then(take("pre")).expect(state.busy)
    .then(take("captureStop")).then(take("rotateTranscript")).then(take("sameStep")).then(take("stop"))
    .expect(state.wakeVisible).then(take("sameStep")).expect(state.busy)
    .then(take("captureStop")).then(take("rotateTranscript")).then(take("pre")).then(take("stop")).expect(state.busy)
  run missingStopReplayTest = init(message,"message").then(take("wake")).then(take("pre")).then(take("post"))
    .then(take("silence")).then(take("patrol")).then(take("budget")).then(take("patrol")).expect(state.busy)
    .then(take("nativeEnd")).then(take("patrol")).then(take("budget")).then(take("patrol")).then(take("roomPeer"))
    .expect(state.wakeVisible and state.copy == "unknown").then(take("pause")).expect(not(state.wakeVisible))
  run independentReplayTest = init(mixed,"mixed").then(take("pre")).then(take("wake")).then(take("retry"))
    .then(take("nativeEnd")).then(take("patrol")).then(take("newNotice")).then(take("budget")).then(take("patrol"))
    .expect(state.wakeVisible).then(take("leave")).then(take("rejoin")).expect(not(state.wakeVisible))
    .then(take("wake")).expect(state.wakeVisible)
}
