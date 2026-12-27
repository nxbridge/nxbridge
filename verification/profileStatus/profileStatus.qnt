


module profileStatus {
  pure val quiet = 300000
  pure val hosts = Set("codex","claudeChild","claudeNative","agy")
  pure val surfaces = Set("roomCopy","cli","mcp","doctor","mod","oldMod","legacy")
  pure val compact = Set("mod","oldMod")
  pure val barStates = Set("barReady","barMissing","barBlocked")

  pure val local = Set("self","peer","section")
  pure val viewers = local.union(Set("foreign","unpaired","global","former"))
  pure val tiers = Map("fast" -> "fast","priority" -> "fast","standard" -> "standard","default" -> "standard","flex" -> "flex")
  pure def canonical(tier: str): str =
    if (tiers.keys().contains(tier)) tiers.get(tier) else tier
  type Tier = { wanted: str, saved: str, since: int, done: bool }
  pure val empty = { wanted: "", saved: "", since: -1, done: false }
  pure def mismatch(t: Tier): bool =
    if (t.saved != "" and not(tiers.keys().contains(t.saved))) true
    else t.wanted != "" and canonical(t.wanted) != canonical(t.saved)
  pure def tierResult(t: Tier,saved: str,now: int): Tier = {
    val changed = { ...t, saved: saved }

    if (saved == "") t
    else if (t.done) changed
    else if (not(mismatch(changed))) { ...changed, since: -1, done: true }
    else if (t.since >= 0) changed
    else { ...changed, since: now, done: false }
  }


  type Auth = { room: int, member: int, issuer: int, sid: int }
  pure val auth = { room: 1, member: 1, issuer: 1, sid: 1 }
  type Fact = {
    host: str, auth: Auth, owner: bool, joined: bool, retained: bool, queued: bool, queuedAt: int, state: str, warning: bool,
    requested: int, unknownAt: int, updated: int, failed: int, tier: Tier
  }
  pure def initialFact(host: str): Fact = {
    host: host, auth: auth, owner: true, joined: true, retained: true, queued: false, queuedAt: -1, state: "applied", warning: false,
    requested: 0, unknownAt: -1, updated: 0, failed: -1, tier: empty
  }
  pure val foreign = { ...initialFact("codex"), auth: { ...auth, room: 0 }, warning: true }

  type Route = { broker: int, delivery: int, lease: int }
  pure val noRoute = { broker: 0, delivery: 0, lease: 0 }
  type Read = { id: int, route: Route, revision: int }
  pure val idle = { id: 0, route: noRoute, revision: 0 }

  type Checkpoint = { sid: int, fileId: int, inode: int, offset: int }
  type Report = { source: Checkpoint, thread: int, recordEnd: int, sameProfile: bool, value: str }
  pure def freshTier(c: Checkpoint,r: Report): str =
    if (r.source.sid == c.sid and r.thread == c.sid and r.source.fileId == c.fileId and
        r.source.inode == c.inode and c.offset < r.recordEnd and r.recordEnd <= r.source.offset and r.sameProfile)
      r.value else ""
  pure def publication(c: Checkpoint,value: str): Report =
    { source: { ...c, offset: c.offset+1 }, thread: c.sid, recordEnd: c.offset+1, sameProfile: true, value: value }
  type Status = {
    now: int, fact: Fact, other: Fact, viewer: str, relation: str, surface: str, scope: Auth,
    foreground: bool, pause: str, fault: str, config: bool, frozen: bool,
    route: Route, checked: Route, checkpoint: Checkpoint, poll: Read, previous: Read, revision: int,
    viewerGeneration: int, observer: int, bar: str, partner: bool
  }
  pure def initial(host: str): Status = {
    now: 1000, fact: initialFact(host), other: foreign, viewer: "peer", relation: "room", surface: "roomCopy",
    scope: auth, foreground: false, pause: "", fault: "", config: false, frozen: false,
    route: { broker: 1, delivery: 1, lease: 1 }, checked: noRoute,
    checkpoint: { sid: 1, fileId: 1, inode: 1, offset: 0 }, poll: idle, previous: idle, revision: 1,
    viewerGeneration: 1, observer: 1, bar: "barReady", partner: false
  }
  pure val codex = initial("codex")
  pure val agy = initial("agy")
  pure def visibleTo(s: Status,f: Fact): bool =
    f.owner and f.joined and s.scope == f.auth and s.viewerGeneration == s.observer and
      Set("pair","room").contains(s.relation) and local.contains(s.viewer)

  pure def shown(s: Status,f: Fact): bool = visibleTo(s,f) and not(s.foreground)
  pure def onset(f: Fact,now: int): int =
    if (f.state != "unknown") -1
    else if (f.unknownAt >= f.requested and f.unknownAt <= now) f.unknownAt
    else if (f.updated >= f.requested and f.updated <= now) f.updated else f.requested
  pure def unknown(f: Fact,now: int): Fact =
    if (f.state == "unknown") f
    else { ...f, state: "unknown", updated: now, unknownAt: now, warning: false, failed: -1 }
  pure def migrate(f: Fact,now: int): Fact =
    if (not(f.owner and f.joined)) { ...f, state: "", warning: false, tier: empty, unknownAt: -1 }
    else if (f.state == "unknown") { ...f, unknownAt: onset(f,now), warning: false }
    else if (f.state == "legacyVerified" or f.state == "legacyMismatch")
      { ...f, state: "applied", warning: f.state == "legacyMismatch" }
    else f
  pure def tierVisible(s: Status): bool = {
    val f = s.fact
    val t = f.tier
    f.host == "codex" and f.state == "applied" and shown(s,f) and mismatch(t) and
      not(t.done) and t.since >= 0 and t.since <= s.now and s.now-t.since < quiet
  }


  pure def waitingSince(s: Status): int = {
    val f = s.fact
    if (not(shown(s,f)) or s.fault == "same") -1
    else if (f.state == "pending" and s.pause != "blocking") f.requested
    else if (f.state == "unknown") onset(f,s.now)
    else -1
  }
  pure def unknownCode(f: Fact): str = if (f.host == "agy") "AGY_PROFILE_UNKNOWN" else "profile_unknown"
  pure def row(s: Status): str = {
    val f = s.fact
    val since = waitingSince(s)
    if (not(shown(s,f))) ""
    else if (since >= 0 and s.now-since >= quiet)
      (if (f.state == "unknown") unknownCode(f) else "profile_pending")

    else if (f.queued) ""
    else if (f.state == "failed") "profile_failed"
    else if (Set("applied","legacyMismatch").contains(f.state) and f.warning) "profile_warning"
    else ""
  }
  pure def warning(s: Status,f: Fact): bool = shown(s,f) and not(f.queued) and f.warning and
    Set("applied","legacyMismatch").contains(f.state)


  type Wire = { profile: str, tier: bool, barInfo: str, tierMessage: bool, inlineWarning: bool,
    partner: bool, saved: str, reported: str }
  pure def packet(s: Status): Wire = {
    val p = row(s)
    val tier = tierVisible(s)
    val chosen = if (tier) "tier_notice" else p

    val value = s.fact.tier.saved
    val mapped = tiers.keys().contains(value)
    { profile: p, tier: tier, barInfo: if (s.bar == "barReady") chosen else "",
      partner: s.partner and s.viewer == "peer" and visibleTo(s,s.fact),
      saved: if (tier and not(mapped)) value else "", reported: if (tier and mapped) canonical(value) else "",
      tierMessage: tier, inlineWarning: warning(s,s.fact) }
  }


  pure def modLine(s: Status,w: Wire): str =
    if (s.bar == "barBlocked") ""
    else if (w.barInfo != "") w.barInfo
    else if (s.surface == "oldMod" and w.partner and w.tierMessage and w.saved == "") "tier_notice"
    else ""
  type View = { row: str, since: int, quiet: bool, profileState: str, queued: bool,
    memberWarnings: int, otherWarnings: int, configWarnings: int, frozenWarnings: int,
    tierLines: int, tierMessage: bool, saved: str, diagnostic: bool, held: bool,
    partner: bool, noticeSaved: str, noticeReported: str }
  pure def project(s: Status): View = {
    val f = s.fact
    val w = packet(s)
    val short = compact.contains(s.surface)
    val p = if (short) modLine(s,w) else w.profile
    val since = if (p == unknownCode(f)) onset(f,s.now)
      else if (p == "profile_failed") f.failed else if (p == "profile_pending") f.requested else -1
    val legacy = s.surface == "legacy"
    val compatibility = if (legacy and w.inlineWarning) 1 else 0
    val warningLine = if (p == "profile_warning" and not(legacy)) 1 else 0
    val selected = if (not(legacy) and (if (short) p == "tier_notice" else w.tier)) 1 else 0
    val inline = if (legacy and w.tierMessage) 1 else 0
    val diagnostic = visibleTo(s,f) and f.host == "codex" and f.state == "applied" and mismatch(f.tier)


    val wait = waitingSince(s)
    { row: p, since: since, quiet: wait >= 0 and s.now-wait < quiet,
      profileState: if (not(visibleTo(s,f))) "" else if (Set("legacyVerified","legacyMismatch").contains(f.state)) "applied" else f.state,
      queued: visibleTo(s,f) and f.queued, memberWarnings: warningLine+compatibility, otherWarnings: if (warning(s,s.other)) 1 else 0,
      configWarnings: if (s.config) 1 else 0, frozenWarnings: if (s.frozen) 1 else 0,
      tierLines: selected+inline, tierMessage: w.tierMessage, saved: if (diagnostic) f.tier.saved else "",
      diagnostic: diagnostic, held: false, partner: w.partner, noticeSaved: w.saved, noticeReported: w.reported }
  }
  pure val times = Map("ms" -> 1,"before" -> 299999,"five" -> quiet,"day" -> 86400000)
  pure val cuts = Set("restart","handoff","upgrade")
  pure val reads = Set("read","status","get","oldReport","cached")
  pure val revoked = Set("ownerUser","leave","archive","issuerLeave","switch")
  pure val pauses = Map("pause" -> "other","pauseBlocks" -> "blocking","resume" -> "")
  pure val faults = Map("sameFault" -> "same","otherFault" -> "other","recovered" -> "")
  pure val choices = Map("setTier" -> "fast","setStandard" -> "standard","setFlex" -> "flex","setCustom" -> "future")
  pure val actions = Set("set","reset","queueSet","queueReset","verified","observed","adopt","warn","failed","unknown","retryCheck",
    "legacyUnknown","legacyVerified","legacyMismatch","missingUpdate","futureUpdate","ownerManaged","rejoin",
    "current","pair","room","promote","lostPartner","freeze","configWarning","foreground","background","initialTier","repeatTier",
    "exact","wrong","unmapped","noReport","turnEnd","startRead","startAuto","tierAbsent","published","priorPublished",
    "endpoint","reconnect","renewLease","viewerRejoin","refreshViewer")
  pure val events = times.keys().union(cuts).union(viewers).union(surfaces).union(barStates).union(reads).union(actions)
    .union(revoked).union(pauses.keys()).union(faults.keys()).union(choices.keys())
  pure def update(s: Status,f: Fact): Status = { ...s, fact: f, revision: s.revision+1 }
  pure def clear(f: Fact): Fact =
    { ...f, state: "", retained: false, queued: false, queuedAt: -1, warning: false, failed: -1, unknownAt: -1, tier: empty }


  pure def revoke(s: Status,e: str): Status = {
    val f = s.fact
    val a = f.auth
    val scope = if (e == "switch") { ...a, sid: a.sid+1 }
      else if (e == "issuerLeave") { ...a, issuer: a.issuer+1 }
      else if (e == "archive") { ...a, room: a.room+1 }
      else { ...a, member: a.member+1 }
    val joined = f.joined and not(Set("leave","archive").contains(e))
    val retained = f.retained and not(Set("switch","ownerUser").contains(e))
    update({ ...s, partner: s.partner and joined, fault: "", foreground: e == "issuerLeave" and s.foreground },
      { ...clear(f), auth: scope, owner: f.owner and e != "ownerUser", joined: joined,
        retained: retained, state: if (retained) "applied" else "" })
  }
  pure def exactTier(t: Tier): str =
    if (t.wanted == "fast") "priority" else if (t.wanted == "standard") "default" else t.wanted
  pure def waitingTier(s: Status): bool =
    s.fact.host == "codex" and s.fact.owner and s.fact.joined and s.fact.state == "applied" and
      not(s.fact.queued or s.foreground) and s.pause == "" and s.fact.tier.wanted != "" and s.fact.tier.saved == ""
  pure def liveRead(s: Status,r: Read): bool =
    waitingTier(s) and r.id > 0 and r.id == s.poll.id and r.revision == s.revision and r.route == s.route
  pure def finishRead(s: Status,r: Read,report: Report): Status = {

    val saved = freshTier(s.checkpoint,report)
    val complete = { ...s, checked: s.route, poll: { ...s.poll, revision: 0 } }
    if (not(liveRead(s,r))) s
    else if (saved == "") complete
    else update(complete,{ ...s.fact, tier: tierResult(s.fact.tier,saved,s.now) })
  }


  pure def afterLostAck(s: Status,report: Report): Status = {
    val first = { ...s.fact.tier, since: s.now }
    val tier = tierResult(first,freshTier(s.checkpoint,report),s.now)
    update(s,{ ...s.fact, state: "applied", unknownAt: -1, updated: s.now, tier: tier })
  }
  pure def advance(s: Status,e: str): Status = {
    val f = s.fact
    val t = f.tier
    if (times.keys().contains(e)) { ...s, now: s.now+times.get(e) }
    else if (surfaces.contains(e)) { ...s, surface: e }
    else if (barStates.contains(e)) { ...s, bar: e }
    else if (viewers.contains(e)) { ...s, viewer: e }
    else if (e == "room" or e == "pair") { ...s, relation: e, partner: e == "pair" }
    else if (e == "promote" and s.relation == "pair") { ...s, relation: "room" }
    else if (e == "lostPartner") { ...s, partner: false }
    else if (e == "freeze") { ...s, frozen: true }
    else if (e == "configWarning") { ...s, config: true }
    else if (e == "current") { ...s, scope: f.auth }
    else if (pauses.keys().contains(e)) { ...s, pause: pauses.get(e) }
    else if (faults.keys().contains(e)) { ...s, fault: faults.get(e) }
    else if (e == "foreground" or e == "background")
      { ...s, foreground: e == "foreground", revision: s.revision+1 }
    else if (e == "viewerRejoin") { ...s, viewerGeneration: s.viewerGeneration+1, partner: false }
    else if (e == "refreshViewer") { ...s, observer: s.viewerGeneration }
    else if (cuts.contains(e)) update({ ...s, route: { ...s.route, broker: s.route.broker+1 } },migrate(f,s.now))

    else if (e == "endpoint" or e == "reconnect") { ...s, route: { ...s.route, delivery: s.route.delivery+1 } }
    else if (e == "renewLease") { ...s, route: { ...s.route, lease: s.route.lease+1 } }
    else if (revoked.contains(e)) revoke(s,e)
    else if (e == "rejoin" and not(f.joined))
      update(s,{ ...f, joined: true, state: if (f.retained) "applied" else "" })
    else if (e == "ownerManaged" and not(f.owner)) update(s,{ ...f, owner: true })
    else if (not(f.joined and f.owner)) s


    else if (e == "queueSet" or e == "queueReset")
      update(s,{ ...f, queued: true, queuedAt: if (e == "queueSet") s.now else -1 })
    else if (e == "reset") update({ ...s, fault: "" },clear(f))
    else if (e == "set") update({ ...s, fault: "" },{ ...f, state: "pending", queued: false, queuedAt: -1,
      requested: if (f.queuedAt >= 0) f.queuedAt else s.now, updated: s.now,
      unknownAt: -1, failed: -1, warning: false, tier: empty })
    else if (e == "unknown") update(s,unknown(f,s.now))
    else if (e == "legacyUnknown") update(s,{ ...unknown(f,s.now), unknownAt: -1 })
    else if (e == "missingUpdate" or e == "futureUpdate") update(s,{ ...f, updated: if (e == "missingUpdate") -1 else s.now+1 })
    else if (e == "retryCheck" and f.state == "unknown")
      update(s,{ ...f, updated: s.now, unknownAt: onset(f,s.now) })
    else if (e == "failed" and f.state != "failed")
      update(s,{ ...f, state: "failed", failed: s.now, warning: false, unknownAt: -1 })

    else if (f.state == "failed" and e == "warn") s
    else if (e == "observed" and (s.foreground or
      not(Set("unknown","applied","failed","legacyMismatch","legacyVerified").contains(f.state)))) s

    else if (e == "adopt") update(s,{ ...clear(f), retained: true, state: "applied", requested: s.now, updated: s.now })
    else if (Set("observed","verified","warn","legacyVerified","legacyMismatch").contains(e))
      update(s,{ ...f, state: if (Set("legacyVerified","legacyMismatch").contains(e)) e else "applied",
        retained: true, warning: Set("warn","legacyVerified","legacyMismatch").contains(e), failed: -1, unknownAt: -1 })
    else if (f.host != "codex" or f.state != "applied" or s.foreground) s

    else if ((e == "initialTier" or e == "repeatTier") and t.wanted != "") s
    else if (e == "initialTier" or choices.keys().contains(e)) {
      val wanted = if (e == "initialTier") "fast" else choices.get(e)
      val boundary = { ...s.checkpoint, sid: f.auth.sid, offset: s.checkpoint.offset+1 }
      update({ ...s, checkpoint: boundary, checked: noRoute },
        { ...f, tier: { wanted: wanted, saved: "", since: s.now, done: false } })
    }
    else if (waitingTier(s) and (e == "startRead" or
      (e == "startAuto" and s.checked != s.route and not(liveRead(s,s.poll)))))
      { ...s, previous: s.poll, poll: { id: s.poll.id+1, route: s.route, revision: s.revision } }
    else if (Set("published","priorPublished","tierAbsent").contains(e)) {
      val result = if (e == "priorPublished") s.previous else s.poll
      val reported = if (e == "tierAbsent") "" else exactTier(t)
      finishRead(s,result,publication(s.checkpoint,reported))
    }
    else if (e == "turnEnd" and t.wanted != "" and t.saved == "" and not(t.done)) update(s,{ ...f, tier: { ...t, done: true } })
    else if (Set("exact","wrong","unmapped","noReport").contains(e)) {
      val different = if (t.wanted == "standard") "priority" else "default"
      val result = tierResult(t,if (e == "exact") exactTier(t) else if (e == "wrong") different
        else if (e == "unmapped") "future" else "",s.now)
      if (result == t) s else update(s,{ ...f, tier: result })
    }
    else s
  }
  pure def path(s: Status,es: List[str]): Status = es.foldl(s,(a,e) => advance(a,e))
  pure def legal(s: Status,e: str): bool = {
    val t = advance(s,e)
    val v = project(t)
    and {
      not(v.held), v.memberWarnings <= 1, v.otherWarnings == 0, v.tierLines <= 1,
      compact.contains(t.surface) implies v.memberWarnings+v.tierLines <= 1,
      (v.tierMessage or v.tierLines > 0) implies (visibleTo(t,t.fact) and t.fact.tier.since >= 0 and
        not(t.fact.tier.done) and t.now-t.fact.tier.since < quiet),
      (not(visibleTo(t,t.fact))) implies (v.memberWarnings == 0 and v.row == "" and v.profileState == "" and
        v.tierLines == 0 and not(v.diagnostic or v.quiet or v.tierMessage or v.partner or v.queued) and
        v.saved == "" and v.noticeSaved == "" and v.noticeReported == "" and v.since == -1),
      (v.tierLines > 0) implies (t.fact.host == "codex" and mismatch(t.fact.tier) and v.diagnostic),
      t.foreground implies (v.row == "" and not(v.quiet or v.tierMessage) and v.memberWarnings+v.tierLines == 0),
      Set("AGY_PROFILE_UNKNOWN","profile_unknown").contains(v.row) implies
        (v.row == unknownCode(t.fact) and v.since >= t.fact.requested and t.now-v.since >= quiet),
      (v.row == "profile_failed") implies (v.profileState == "failed" and v.since == t.fact.failed and
        t.fact.failed >= t.fact.requested and v.memberWarnings == 0),
      (v.row == "profile_pending") implies (v.since == t.fact.requested and t.now-v.since >= quiet),
      v.quiet implies (v.row == "" and Set("pending","unknown").contains(v.profileState)),
      v.queued implies (v.memberWarnings == 0 and v.row != "profile_failed"),
      (v.memberWarnings > 0) implies (v.profileState == "applied" and v.row == "profile_warning"),
      (reads.contains(e) or e == "priorPublished" or e == "noReport") implies (t == s and v == project(s)),
      (Set("published","tierAbsent").contains(e) and not(liveRead(s,s.poll))) implies t == s,
      (e == "startAuto" and (s.checked == s.route or liveRead(s,s.poll))) implies t == s,
    }
  }
  pure val pending = path(agy,["set","day"])
  pure val old = advance(pending,"legacyUnknown")
  pure val open = advance(pending,"unknown")
  pure val warningState = path(codex,["warn","freeze","initialTier"])
  pure val cases = Set(agy,codex,pending,old,open,warningState,advance(warningState,"leave"),
    path(codex,["setTier","startRead"]),path(warningState,["ownerUser","upgrade"]),
    path(codex,["setTier","startAuto","tierAbsent"]),path(codex,["setTier","startAuto","renewLease"]),
    path(codex,["setTier","startAuto","startRead"]),path(codex,["setTier","startRead","reconnect"]),
    path(agy,["set","failed","day"]),path(old,["upgrade","five"]),path(warningState,["unmapped","day"]),
    path(warningState,["switch","warn"]),path(open,["sameFault","five"]),path(pending,["pauseBlocks"]),
    path(warningState,["pair","promote","viewerRejoin"]),path(warningState,["reset","upgrade"]),
    advance(warningState,"queueSet"),path(open,["queueReset","failed"]))
  var book: Status
  var state: View
  var event: str
  action init(h: str): bool = all { book' = initial(h), state' = project(initial(h)), event' = h }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }

  run safetyTest = init("codex").expect(cases.forall(s => events.forall(e => legal(s,e))))
  run originTest = init("agy").expect(cuts.forall(c => {
    val s = path(old,[c,"before","retryCheck"])
    val t = path(s,["ms","retryCheck",c])
    and {
      row(pending) == "profile_pending", row(s) == "", row(t) == "AGY_PROFILE_UNKNOWN",
      project(t).since == pending.now, row(advance(t,"foreground")) == "",
      row(advance(t,"observed")) == "", row(advance(t,"failed")) == "profile_failed",
      Set("missingUpdate","futureUpdate").forall(e => path(old,[e,c]).fact.unknownAt == old.fact.requested),
    }
  }))
  run foregroundTest = init("codex").expect(hosts.forall(h => {
    val absent = path(initial(h),["set","day","unknown"])
    val confirmed = path(absent,["before","restart","ms"])
    val warning = path(initial(h),["warn","initialTier"])
    and {
      project(advance(absent,"before")).quiet, row(confirmed) == unknownCode(absent.fact),
      project(confirmed).since == absent.now, row(advance(confirmed,"observed")) == "",
      Set(absent,confirmed,warning,advance(initial(h),"failed"),advance(initial(h),"set")).forall(s => {
        val front = advance(s,"foreground")
        and {
          front.fact == s.fact, project(front).diagnostic == project(s).diagnostic,
          surfaces.forall(surface => legal(front,surface)),
          project(advance(front,"background")) == project(s),
        }
      }),
    }
  }))
  run audienceTest = init("codex").expect(hosts.forall(h => Set("room","pair").forall(relation =>
    viewers.forall(viewer => surfaces.forall(surface => {
      val s = path(initial(h),["warn","freeze","configWarning",relation,viewer,surface])
      val v = project(s)
      val expectWarning = Set("peer","self","section").contains(viewer)
      v.configWarnings == 1 and v.frozenWarnings == 1 and v.otherWarnings == 0 and v.memberWarnings == (if (expectWarning) 1 else 0) and
        revoked.union(Set("observed","adopt","verified","reset","set")).forall(e =>
          project(advance(s,e)).memberWarnings == 0)
    })))))
  run generationTest = init("agy").expect(hosts.forall(h => {
    val stale = path(initial(h),["warn","leave","rejoin","warn"])
    val fresh = advance(stale,"current")
    val oldViewer = advance(fresh,"viewerRejoin")
    project(stale).memberWarnings == 0 and project(fresh).memberWarnings == 1 and
      project(oldViewer).memberWarnings == 0 and project(advance(oldViewer,"refreshViewer")).memberWarnings == 1 and
      project(path(fresh,["ownerUser","upgrade","observed"])).memberWarnings == 0
  }))
  run tierTest = init("codex").expect(Set("initialTier","setTier").forall(start => cuts.forall(c =>
    Set("noReport","wrong","unmapped").forall(report => {
      val first = path(codex,[start,report,c,"before",report])
      val finalState = path(first,["ms",c,report])
      and {
        surfaces.forall(surface => project(advance(first,surface)).tierLines == 1 and
          project(advance(finalState,surface)).tierLines == 0),
        project(finalState).diagnostic, not(project(advance(first,"exact")).diagnostic),
        (report == "noReport") implies project(advance(first,"turnEnd")).tierLines == 0,
      }
    }))) and canonical("fast") == canonical("priority") and canonical("standard") == canonical("default") and
      canonical("flex") != canonical("default"))
  run staleTierTest = init("codex").expect(cuts.union(Set("endpoint","reconnect","renewLease","setTier","set")).forall(e => {
    val s = path(codex,["initialTier","startRead",e])
    val stale = advance(s,"published")
    stale.fact == s.fact and (e == "set" or
      not(project(path(stale,["startRead","published"])).diagnostic))
  }))
  run automaticTierTest = init("codex").expect({
    val waiting = path(codex,["setTier","startAuto"])
    val checked = advance(waiting,"tierAbsent")
    val explicit = advance(checked,"startRead")
    val overlapping = advance(waiting,"startRead")
    and {
      liveRead(waiting,waiting.poll), advance(waiting,"startAuto") == waiting,
      path(checked,["startAuto","published"]) == checked, explicit.checked == checked.route,
      not(project(advance(explicit,"published")).diagnostic),
      advance(overlapping,"priorPublished") == overlapping,
      not(project(advance(overlapping,"published")).diagnostic),
      not(project(path(checked,["setTier","startAuto","published"])).diagnostic),
      cuts.union(Set("endpoint","reconnect","renewLease")).forall(e => {
        val stale = advance(waiting,e)
        val resumed = path(stale,["tierAbsent","startAuto"])
        and {
          advance(stale,"published") == stale, advance(stale,"tierAbsent") == stale,
          liveRead(resumed,resumed.poll), resumed.checkpoint == waiting.checkpoint,
          not(project(advance(resumed,"published")).diagnostic),
          not(project(path(checked,[e,"startAuto","published"])).diagnostic),
        }
      }),
    }
  })
  run tierCheckpointTest = init("codex").expect({
    val lost = path(codex,["setTier","unknown"])
    val c = lost.checkpoint
    val proof = publication(c,"priority")

    val invalid = Set(
      { ...proof, recordEnd: c.offset, value: "default" },
      { ...proof, source: { ...proof.source, offset: c.offset-1 } },
      { ...proof, source: { ...proof.source, fileId: c.fileId+1 } },
      { ...proof, source: { ...proof.source, inode: c.inode+1 } },
      { ...proof, source: { ...proof.source, sid: c.sid+1 } },
      { ...proof, thread: c.sid+1 },{ ...proof, sameProfile: false })
    cuts.union(Set("reconnect","renewLease")).forall(e => {
      val resumed = advance(lost,e)
      and {
        resumed.checkpoint == c, resumed.fact.state == "unknown",
        not(project(afterLostAck(resumed,proof)).diagnostic),
        invalid.forall(r => {
          val readBack = afterLostAck(resumed,r)
          val again = advance(readBack,"startAuto")
          val skipped = finishRead(again,again.poll,r)
          readBack.fact.state == "applied" and readBack.fact.tier.saved == "" and project(readBack).tierMessage and
            skipped.fact == readBack.fact and not(project(path(skipped,["startRead","published"])).diagnostic)
        }),
      }
    })
  })
  run compactTest = init("codex").expect(Set("noReport","wrong","unmapped").forall(report => {
    val both = path(codex,["warn","initialTier",report])
    val old = path(both,["oldMod","pair","barMissing"])
    val expired = advance(old,"five")
    and {
      surfaces.exclude(compact).forall(surface => {
        val full = project(advance(both,surface))
        full.tierLines == 1 and full.memberWarnings == 1
      }),
      compact.forall(surface => {
        val short = advance(both,surface)
        val blocked = advance(short,"barBlocked")
        project(short).row == "tier_notice" and project(short).memberWarnings == 0 and
          project(blocked).row == "" and project(blocked).tierLines == 0 and
          project(path(blocked,["five","barReady"])).row == "profile_warning"
      }),
      project(old).tierLines == (if (report == "unmapped") 0 else 1),
      project(old).noticeReported == (if (report == "wrong") "standard" else ""),
      project(old).noticeSaved == (if (report == "unmapped") "future" else ""),
      project(advance(old,"promote")).tierLines == project(old).tierLines,
      project(path(old,["promote","lostPartner"])).tierLines == 0,
      project(path(old,["promote","viewerRejoin","refreshViewer"])).tierLines == 0,
      project(advance(old,"mod")).tierLines == 0, project(advance(old,"room")).tierLines == 0,
      project(expired).tierLines == 0, project(expired).diagnostic, not(project(expired).tierMessage),
      (report == "noReport") implies not(project(advance(old,"turnEnd")).tierMessage),
    }
  }))
  run delayedTierTest = init("codex").expect(Set("exact","wrong","unmapped").forall(report => {
    val first = path(codex,["initialTier",report,"before","restart"])
    val silent = path(first,["noReport","initialTier","ms","noReport"])
    val concurrent = path(codex,["initialTier","startRead","startRead","priorPublished"])
    and {
      first.fact.tier == silent.fact.tier, project(silent).tierLines == 0,
      project(concurrent).diagnostic, not(project(advance(concurrent,"published")).diagnostic),
      not(project(path(concurrent,["published","noReport","priorPublished"])).diagnostic),
    }
  }))

  run authorityTest = init("codex").expect(revoked.forall(e => {
    val captured = path(warningState,["pair","startRead"])
    val revokedState = path(captured,[e,"restart","published"])
    val stale = path(revokedState,["rejoin","ownerManaged","warn","setTier","published"])
    val fresh = advance(stale,"current")
    val stillOld = path(fresh,["viewerRejoin","status"])
    val current = advance(stillOld,"refreshViewer")
    and {
      revokedState.fact.auth != captured.fact.auth, not(revokedState.fact.warning), revokedState.fact.tier == empty,
      not(project(stale).tierMessage), project(stale).memberWarnings == 0,
      project(fresh).memberWarnings == 1, project(fresh).tierMessage, project(fresh).diagnostic,
      project(stillOld).profileState == "", not(project(stillOld).partner),
      project(current).tierMessage, project(current).memberWarnings == 1, not(project(current).partner),
    }
  }))
  run referenceTest = init("codex").expect(cuts.forall(c => {
    val intercepted = path(warningState,["startRead","foreground","published","observed","background","published"])
    and {
      project(intercepted).diagnostic, project(intercepted).memberWarnings == 1,
      not(project(path(intercepted,["startRead","published"])).diagnostic),
      row(path(codex,["legacyMismatch",c])) == "profile_warning",
      row(path(codex,["legacyMismatch","observed",c])) == "",
      Set("leave","archive","issuerLeave").forall(e => {
        val resumed = path(warningState,[e,c,"rejoin","current"])
        val clean = path(warningState,["reset",e,c,"rejoin","current"])
        project(resumed).profileState == "applied" and not(project(resumed).diagnostic) and
          project(resumed).memberWarnings == 0 and project(clean).profileState == ""
      }),
    }
  }))
  run partitionTest = init("codex").expect(Set("cli","doctor","mcp").forall(surface => {
    val allRooms = path(warningState,["configWarning","global",surface])
    val section = advance(allRooms,"section")
    val other = { ...section, scope: section.other.auth, fact: section.other, other: section.fact }
    and {
      project(allRooms).configWarnings == 1, project(allRooms).frozenWarnings == 1,
      project(allRooms).memberWarnings == 0, project(allRooms).otherWarnings == 0, not(project(allRooms).diagnostic),
      project(section).memberWarnings == 1, project(section).otherWarnings == 0, project(section).diagnostic,
      project(other).memberWarnings == 1, project(other).otherWarnings == 0, not(project(other).diagnostic),
    }
  }))
  run causeTest = init("agy").expect(cuts.forall(c => {
    val hidden = path(open,["sameFault","before",c,"retryCheck","ms"])
    val visible = advance(hidden,"otherFault")
    val outside = path(hidden,["foreground","recovered","day"])
    val fresh = path(pending,["pauseBlocks","day",c,"resume"])
    and {
      project(advance(open,"before")).quiet, row(hidden) == "", hidden.fact.unknownAt == open.now,
      project(visible).since == open.now, row(visible) == "AGY_PROFILE_UNKNOWN",
      row(outside) == "", project(advance(outside,"background")).since == open.now,
      row(advance(pending,"pause")) == "profile_pending", row(advance(pending,"pauseBlocks")) == "",
      project(fresh).since == pending.fact.requested, row(fresh) == "profile_pending",
      project(advance(fresh,"unknown")).quiet,
    }
  }))
  run standingTest = init("agy").expect(hosts.forall(h => Set("failed","warn").forall(issue => cuts.forall(c => {
    val first = path(initial(h),["set","day",issue])
    val later = path(first,["before","ms",c,"day","cached","oldReport",issue])
    val code = if (issue == "failed") "profile_failed" else "profile_warning"
    and {
      row(first) == code, row(later) == code, later.fact.failed == first.fact.failed,
      not(project(later).quiet or project(later).held),
      (issue == "failed") implies row(advance(later,"warn")) == "profile_failed",
      revoked.union(Set("set","reset","observed","adopt","verified")).forall(e => row(advance(later,e)) == ""),
      row(path(later,["reset","upgrade","observed"])) == "",
      row(path(later,["set","issuerLeave","current","oldReport"])) == "",
      row(path(later,["ownerUser","restart","ownerManaged","current"])) == "",
    }
  }))))
  run queueTest = init("agy").expect(cuts.forall(c => Set("queueSet","queueReset").forall(command => {
    val unresolved = path(open,[command,"five",c,"cached"])
    val active = advance(unresolved,if (command == "queueSet") "set" else "reset")
    val waiting = path(pending,[command,c])
    val adopted = advance(unresolved,"adopt")
    and {
      not(project(adopted).queued), adopted.fact.queuedAt == -1, row(advance(adopted,"warn")) == "profile_warning",
      Set("observed","verified").forall(e => project(advance(unresolved,e)).queued),
      project(unresolved).queued, project(unresolved).since == open.fact.unknownAt,
      project(waiting).queued, project(waiting).since == pending.fact.requested,
      not(project(active).queued),
      if (command == "queueSet") row(active) == "profile_pending" and project(active).since == open.now
      else project(active).profileState == "" and row(active) == "",
      Set("warn","failed").forall(issue => {
        val first = advance(agy,issue)
        val later = path(first,[command,"day",c,"oldReport",issue])
        later.fact.state == first.fact.state and later.fact.failed == first.fact.failed and
          surfaces.forall(surface => {
            val v = project(advance(later,surface))
            v.queued and v.row == "" and v.memberWarnings == 0 and not(v.held)
          }) and revoked.forall(e => not(advance(later,e).fact.queued))
      }),
    }
  })))
  run choiceTest = init("codex").expect(cuts.forall(c => {
    val closed = path(codex,["initialTier","noReport","turnEnd",c,"repeatTier","initialTier","noReport"])
    val expired = path(codex,["setTier","wrong","five",c,"repeatTier","initialTier","wrong","noReport"])
    val recent = path(codex,["setTier","wrong","turnEnd","noReport","before"])
    val custom = path(codex,["setCustom","exact",c])
    val renewed = advance(expired,"setTier")
    and {
      project(closed).diagnostic, not(project(closed).tierMessage),
      Set("turnEnd","exact").forall(end => {
        val late = path(codex,["setTier",end,c,"wrong"])
        project(late).diagnostic and project(late).saved == "default" and not(project(late).tierMessage)
      }),
      project(expired).diagnostic, not(project(expired).tierMessage), project(expired).saved == "default",
      project(recent).tierMessage, project(recent).noticeReported == "standard",
      project(renewed).tierMessage, renewed.fact.tier.since == renewed.now,
      project(custom).noticeSaved == "future", project(custom).noticeReported == "",
      Set("setTier","setStandard","setFlex").forall(choice => {
        val matched = path(codex,[choice,"exact",c,"noReport","repeatTier"])
        not(project(matched).diagnostic or project(matched).tierMessage)
      }),
    }
  }))
  run counterexampleTest = init("agy").expect({
    val t = advance(open,"before")
    val tier = path(warningState,["unmapped","day"])
    t.now-t.fact.requested > quiet and row(t) == "" and
      project(advance(warningState,"foreign")).memberWarnings == 0 and
      project(tier).tierLines == 0 and project(tier).diagnostic and
      not(path(agy,["legacyVerified","upgrade"]).fact.warning)
  })

  run migrationReplayTest = init("agy").then(take("set")).then(take("day")).then(take("legacyUnknown"))
    .then(take("upgrade")).then(take("before")).then(take("retryCheck")).expect(state.row == "")
    .then(take("ms")).then(take("handoff")).expect(state.row == "AGY_PROFILE_UNKNOWN" and state.since == 86401000)
    .then(take("observed")).expect(state.row == "")
  run ageReplayTest = init("agy").then(take("set")).then(take("five")).then(take("unknown"))
    .then(take("before")).then(take("status")).expect(state.row == "").then(take("ms"))
    .expect(state.since == 301000).then(take("failed")).expect(state.row == "profile_failed")
    .then(take("before")).then(take("restart")).then(take("ms")).expect(state.row == "profile_failed")
    .then(take("day")).then(take("warn")).expect(state.row == "profile_failed" and state.since == 601000)
    .then(take("observed")).expect(state.row == "" and state.profileState == "applied")
  run audienceReplayTest = init("claudeChild").then(take("warn")).then(take("freeze")).then(take("mcp"))
    .then(take("foreign")).expect(state.memberWarnings == 0 and state.frozenWarnings == 1)
    .then(take("peer")).then(take("roomCopy")).expect(state.memberWarnings == 1)
    .then(take("global")).then(take("unpaired")).expect(state.memberWarnings == 0)
    .then(take("self")).then(take("adopt")).expect(state.memberWarnings == 0)
  run rejoinReplayTest = init("codex").then(take("warn")).then(take("leave")).then(take("rejoin"))
    .then(take("warn")).expect(state.memberWarnings == 0).then(take("current")).expect(state.memberWarnings == 1)
    .then(take("issuerLeave")).expect(state.memberWarnings == 0)
  run matchReplayTest = init("claudeNative").then(take("warn")).then(take("observed"))
    .then(take("legacyVerified")).then(take("upgrade")).expect(state.memberWarnings == 0)
    .then(take("set")).then(take("five")).then(take("ownerUser")).expect(state.row == "")
  run absentTierReplayTest = init("codex").then(take("initialTier")).then(take("restart")).then(take("noReport"))
    .then(take("mod")).expect(state.tierLines == 1).then(take("turnEnd")).then(take("roomCopy"))
    .expect(state.tierLines == 0 and state.diagnostic).then(take("startRead")).then(take("published"))
    .expect(not(state.diagnostic))
  run unknownTierReplayTest = init("codex").then(take("setTier")).then(take("unmapped")).then(take("oldMod"))
    .then(take("before")).then(take("handoff")).then(take("unmapped")).expect(state.tierLines == 1)
    .then(take("ms")).then(take("doctor")).expect(state.tierLines == 0 and state.saved == "future")
    .then(take("exact")).expect(not(state.diagnostic))
  run compactReplayTest = init("codex").then(take("warn")).then(take("initialTier")).then(take("oldMod"))
    .expect(state.tierLines == 1 and state.memberWarnings == 0).then(take("mod")).expect(state.row == "tier_notice")
    .then(take("roomCopy")).expect(state.memberWarnings == 1 and state.tierLines == 1)
    .then(take("barBlocked")).then(take("oldMod")).expect(state.row == "")
    .then(take("five")).then(take("barReady")).expect(state.row == "profile_warning" and not(state.tierMessage))
  run compatibilityReplayTest = init("codex").then(take("pair")).then(take("initialTier"))
    .then(take("barMissing")).then(take("oldMod")).expect(state.tierLines == 1)
    .then(take("wrong")).expect(state.tierLines == 1 and state.noticeReported == "standard" and state.noticeSaved == "")
    .then(take("promote")).expect(state.partner and state.tierLines == 1)
    .then(take("unmapped")).expect(state.noticeSaved == "future" and state.tierLines == 0)
    .then(take("setTier")).then(take("turnEnd")).then(take("restart")).expect(not(state.tierMessage))
    .then(take("setTier")).then(take("five")).expect(state.tierLines == 0 and not(state.tierMessage))
  run partnerReplayTest = init("codex").then(take("pair")).then(take("setTier")).then(take("wrong"))
    .then(take("promote")).then(take("oldMod")).then(take("barMissing")).expect(state.tierLines == 1)
    .then(take("lostPartner")).expect(state.tierLines == 0 and state.diagnostic)
    .then(take("barReady")).expect(state.tierLines == 1)
  run staleTierReplayTest = init("codex").then(take("setTier")).then(take("startRead")).then(take("endpoint"))
    .then(take("published")).expect(state.diagnostic).then(take("startRead")).then(take("startRead"))
    .then(take("priorPublished")).expect(state.diagnostic).then(take("published")).then(take("noReport"))
    .expect(not(state.diagnostic))
  run reconnectTierReplayTest = init("codex").then(take("setTier")).then(take("startRead")).then(take("reconnect"))
    .then(take("published")).expect(state.diagnostic and state.tierMessage)
    .then(take("startRead")).then(take("published")).expect(not(state.diagnostic or state.tierMessage))
  run renewedTierReplayTest = init("codex").then(take("setTier")).then(take("startRead")).then(take("renewLease"))
    .then(take("published")).expect(state.diagnostic and state.tierMessage)
    .then(take("startAuto")).then(take("published")).expect(not(state.diagnostic or state.tierMessage))
  run autoTierReplayTest = init("codex").then(take("setTier")).then(take("startAuto")).then(take("tierAbsent"))
    .then(take("renewLease")).then(take("startAuto")).then(take("published")).expect(not(state.diagnostic))
  run explicitTierReplayTest = init("codex").then(take("setTier")).then(take("startAuto")).then(take("tierAbsent"))
    .then(take("startRead")).then(take("published")).expect(not(state.diagnostic))
  run viewerReplayTest = init("codex").then(take("setTier")).then(take("wrong")).then(take("warn"))
    .then(take("viewerRejoin")).expect(state.memberWarnings == 0 and state.tierLines == 0)
    .then(take("refreshViewer")).then(take("noReport")).expect(state.memberWarnings == 1 and state.saved == "default")
    .then(take("five")).then(take("initialTier")).expect(state.tierLines == 0 and state.diagnostic)
  run ownershipReplayTest = init("codex").then(take("warn")).then(take("initialTier")).then(take("ownerUser"))
    .then(take("restart")).then(take("oldMod")).expect(state.memberWarnings == 0 and state.tierLines == 0 and state.row == "")
    .then(take("ownerManaged")).then(take("current")).expect(state.profileState == "" and not(state.diagnostic))
  run standingReplayTest = init("claudeChild").then(take("warn")).then(take("day")).then(take("handoff"))
    .then(take("cached")).expect(state.row == "profile_warning").then(take("set")).expect(state.quiet)
    .then(take("failed")).then(take("day")).then(take("restart")).expect(state.row == "profile_failed")
    .then(take("reset")).then(take("oldReport")).expect(state.row == "" and state.profileState == "")
  run causeReplayTest = init("agy").then(take("set")).then(take("pause")).then(take("five"))
    .expect(state.row == "profile_pending").then(take("pauseBlocks")).expect(state.row == "")
    .then(take("resume")).then(take("unknown")).then(take("sameFault")).then(take("five"))
    .then(take("retryCheck")).expect(state.row == "").then(take("otherFault")).expect(state.since == 301000)
    .then(take("foreground")).then(take("recovered")).then(take("background")).expect(state.since == 301000)
  run queueReplayTest = init("agy").then(take("set")).then(take("unknown")).then(take("five"))
    .then(take("queueSet")).expect(state.queued and state.row == "AGY_PROFILE_UNKNOWN")
    .then(take("failed")).then(take("handoff")).expect(state.queued and state.row == "" and state.profileState == "failed")
    .then(take("set")).expect(not(state.queued) and state.quiet).then(take("warn")).then(take("queueReset"))
    .then(take("legacy")).expect(state.queued and state.memberWarnings == 0)
    .then(take("reset")).expect(not(state.queued) and state.profileState == "")
  run partitionReplayTest = init("codex").then(take("warn")).then(take("initialTier"))
    .then(take("freeze")).then(take("configWarning")).then(take("doctor")).then(take("global"))
    .expect(state.configWarnings == 1 and state.frozenWarnings == 1 and state.profileState == "")
    .then(take("section")).expect(state.memberWarnings == 1 and state.tierLines == 1)
    .then(take("former")).then(take("cli")).expect(not(state.tierMessage or state.diagnostic))
  run switchReplayTest = init("codex").then(take("setTier")).then(take("startRead"))
    .then(take("switch")).then(take("warn")).then(take("setTier")).then(take("published"))
    .expect(state.profileState == "").then(take("current")).expect(state.diagnostic and state.memberWarnings == 1)
    .then(take("archive")).then(take("restart")).then(take("rejoin")).then(take("current"))
    .expect(not(state.diagnostic) and state.profileState == "applied" and state.memberWarnings == 0)
  run selectionReplayTest = init("codex").then(take("setStandard")).then(take("exact"))
    .then(take("setFlex")).then(take("wrong")).then(take("turnEnd")).then(take("noReport"))
    .expect(state.noticeReported == "standard").then(take("five")).then(take("handoff"))
    .then(take("repeatTier")).expect(state.saved == "default" and not(state.tierMessage))
    .then(take("setCustom")).then(take("exact")).expect(state.noticeSaved == "future")
  run dismissedReplayTest = init("codex").then(take("initialTier")).then(take("turnEnd"))
    .then(take("restart")).then(take("initialTier")).then(take("repeatTier")).then(take("noReport"))
    .expect(state.diagnostic and state.tierLines == 0).then(take("setTier")).expect(state.tierLines == 1)
    .then(take("exact")).expect(not(state.diagnostic)).then(take("wrong")).then(take("restart"))
    .expect(state.diagnostic and state.saved == "default" and not(state.tierMessage))
  run takeoverReplayTest = init("codex").then(take("warn")).then(take("initialTier")).then(take("foreground"))
    .then(take("legacy")).then(take("mod")).then(take("mcp")).then(take("doctor")).then(take("before"))
    .expect(state.diagnostic and state.tierLines == 0 and state.memberWarnings == 0)
    .then(take("background")).expect(state.tierLines == 1 and state.memberWarnings == 1)
    .then(take("foreground")).then(take("ms")).then(take("background"))
    .expect(state.tierLines == 0 and state.memberWarnings == 1)
  run codexUnknownReplayTest = init("codex").then(take("set")).then(take("day")).then(take("unknown"))
    .then(take("before")).then(take("handoff")).then(take("retryCheck")).expect(state.quiet)
    .then(take("ms")).then(take("cli")).expect(state.row == "profile_unknown" and state.since == 86401000)
    .then(take("foreground")).expect(state.row == "").then(take("background")).then(take("observed")).expect(state.row == "")
  run claudeUnknownReplayTest = init("claudeChild").then(take("set")).then(take("unknown")).then(take("foreground"))
    .then(take("five")).then(take("background")).then(take("mcp")).then(take("doctor"))
    .expect(state.row == "profile_unknown" and state.since == 1000).then(take("verified")).expect(state.row == "")
}
