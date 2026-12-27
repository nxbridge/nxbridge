module modRevision {



  type Version = { pkg: int, rev: int }
  type Key = { native: int, source: Version, target: Version, since: int }
  type Ticket = { key: Key, phase: str, at: int }
  type Refresh = { key: Key, phase: str, at: int, member: int, session: int, ownerEpoch: int, continuity: int }
  type Book = {
    now: int, broker: str, online: bool, busy: bool, continuity: int, born: int,
    endpoint: Version, loaded: Version, verified: int, heartbeat: int, mcp: int, confirmed: bool, key: Key,
    ledger: Ticket, cache: Ticket, refresh: Refresh,
    session: int, member: int, pair: bool, managed: bool, ownerEpoch: int, issue: int, effect: int
  }
  pure val absent = { pkg: -1, rev: -1 }
  pure val old = { pkg: 0, rev: 0 }
  pure val target = { pkg: 1, rev: 1 }
  pure val emptyKey = { native: 0, source: absent, target: absent, since: -1 }
  pure val emptyTicket = { key: emptyKey, phase: "", at: -1 }
  pure val emptyRefresh = { key: emptyKey, phase: "", at: -1, member: 0, session: 0, ownerEpoch: 0, continuity: 0 }
  pure val initial = {
    now: 0, broker: "live", online: true, busy: false, continuity: 1, born: 0,
    endpoint: absent, loaded: absent, verified: -1, heartbeat: -1, mcp: -1, confirmed: false,
    key: { ...emptyKey, native: 1, target: target },
    ledger: emptyTicket, cache: emptyTicket, refresh: emptyRefresh,
    session: 1, member: 1, pair: true, managed: false, ownerEpoch: 1, issue: 0, effect: 1
  }
  pure val terminal = Set("executed","unavailable","unconfirmed_limit","legacy")
  pure val reports = Set("waiting","unknown","blocked","forced","retry").union(terminal)
  pure val restarts = Set("waitingBg","stopping","launching","retrying","failed","userStep")
  pure val replacements = Set("rebind","pidReuse","session")
  pure val samples = Set("registerCurrent","registerOld","fastCurrent","monitorOld","oldPackage",
    "revisionOnly","versionOnly","oldVersionOnly","oldRevisionOnly","partial")


  pure def conflict(v: Version, t: Version): bool =
    (v.pkg >= 0 and v.pkg != t.pkg) or (v.rev >= 0 and v.rev != t.rev)
  pure def current(v: Version, t: Version): bool = v.rev == t.rev and not(conflict(v,t))
  pure def mergeFields(v: Version, input: Version, t: Version): Version =
    if (input == absent) v

    else if (v.pkg < 0 and current(v,t) and input.pkg == t.pkg and input.rev < 0) t
    else if (input.pkg < 0 and input.rev == v.rev) v
    else if (input.rev < 0 and input.pkg == v.pkg) v
    else input
  pure def incoming(t: Version, e: str): Version =
    if (e == "partial") absent
    else if (e == "revisionOnly") { pkg: -1, rev: t.rev }
    else if (e == "versionOnly") { pkg: t.pkg, rev: -1 }
    else if (e == "oldVersionOnly") { pkg: 0, rev: -1 }
    else if (e == "oldRevisionOnly") { pkg: -1, rev: 0 }
    else if (e == "oldPackage") { pkg: 0, rev: t.rev }
    else if (e == "registerCurrent") t
    else old
  pure def fresh(s: Book): bool = s.heartbeat >= 0 and s.now - s.heartbeat < 120000

  pure def evidenceKey(s: Book, loaded: Version, t: Version): Key = {
    val k = s.key
    val source = if (loaded.rev >= 0 and loaded.rev != t.rev) { ...loaded, pkg: -1 } else loaded
    val since = if (current(loaded,t)) -1
      else if (source == k.source and t == k.target and k.since >= 0) k.since
      else if (conflict(loaded,t) or s.now >= s.born + 120000) s.now else s.born + 120000
    { ...k, source: source, target: t, since: since }
  }
  pure def observe(s: Book, input: Version, registration: bool): Book = {
    val t = s.key.target
    val protect = current(s.loaded,t) and s.verified >= 0 and s.now - s.verified <= 120000
    val accepted = if (protect and conflict(input,t)) absent else input
    val loaded = mergeFields(s.loaded,accepted,t)
    { ...s, endpoint: if (registration) mergeFields(s.endpoint,accepted,t) else s.endpoint, loaded: loaded, heartbeat: s.now,
      continuity: if (s.heartbeat >= 0 and not(fresh(s))) s.continuity + 1 else s.continuity,
      verified: if (accepted.rev == t.rev and current(loaded,t)) s.now else s.verified,
      confirmed: s.confirmed or current(loaded,t), key: evidenceKey(s,loaded,t) }
  }

  pure def fast(s: Book): bool = s.broker == "live" and s.online and s.endpoint.rev == s.key.target.rev
  pure def stale(s: Book): bool = s.online and fresh(s) and s.key.since >= 0 and s.now >= s.key.since
  pure def phase(s: Book): str = if (s.ledger.key == s.key) s.ledger.phase else ""
  pure def eligible(s: Book): bool =
    s.broker == "live" and stale(s) and s.now - s.key.since >= 20000 and not(terminal.contains(phase(s)))



  pure def pairedIssue(s: Book): bool = s.pair and s.member > 0 and s.issue == s.effect
  pure def unsettled(s: Book): bool = Set("stopping","launching").contains(s.refresh.phase)
  pure def attached(s: Book): bool =
    s.managed and s.member > 0 and s.refresh.member == s.member and s.refresh.session == s.session and
    s.refresh.ownerEpoch == s.ownerEpoch
  pure def showRefresh(s: Book): bool = attached(s) and (unsettled(s) or s.refresh.key == s.key)
  pure def continuousSource(s: Book): bool = attached(s) and stale(s) and s.refresh.key == s.key and
    s.refresh.continuity == s.continuity
  pure def repair(s: Book): Book =
    { ...s, issue: if (pairedIssue(s)) s.issue else 0,
      ledger: if (s.ledger.key == s.key) s.ledger else emptyTicket,
      refresh: if (unsettled(s) or showRefresh(s)) s.refresh else emptyRefresh }

  pure val delays = Map("ms1"->1, "ms19999"->19999, "ms20000"->20000, "ms29999"->29999,
    "ms59999"->59999, "ms90000"->90000, "ms119999"->119999, "ms120000"->120000, "ms299999"->299999)
  pure val events = samples.union(replacements).union(reports).union(restarts).union(delays.keys()).union(
    Set("read","lateForeign","lateReport","mcp","offline","online","busy","idle","upgrade","packageUpgrade",
      "offer","wrongLegacy","pairIssue","unscopedIssue","managed","adopt","promote","leave","rejoin",
      "repair","syncFailed","restartedOld","settleOriginal","drain","seal","restart"))




  pure def advance(s: Book, e: str): Book = {
    if (delays.keys().contains(e)) { ...s, now: s.now + delays.get(e) }

    else if (e == "upgrade" or e == "packageUpgrade") {
      val t = s.key.target
      val nextTarget = if (e == "upgrade") { ...t, rev: t.rev + 1 } else { ...t, pkg: t.pkg + 1 }
      { ...s, key: evidenceKey(s,s.loaded,nextTarget), verified: -1 }
    }
    else if (e == "restart") repair({ ...s, broker: "live" })
    else if (e == "seal") { ...s, broker: "sealed" }
    else if (s.broker != "live") s
    else if (e == "drain") { ...s, broker: "draining" }
    else if (e == "repair") repair(s)
    else if (e == "offline") { ...s, online: false, continuity: s.continuity + 1 }
    else if (e == "online") { ...s, online: true }
    else if (e == "busy" or e == "idle") { ...s, busy: e == "busy" }
    else if (e == "mcp" and s.mcp < 0) { ...s, mcp: s.now }
    else if (replacements.contains(e))
      { ...s, key: { ...emptyKey, native: s.key.native + 1, target: s.key.target }, born: s.now,
        session: if (e == "session") s.session + 1 else s.session, effect: s.effect + 1,
        endpoint: absent, loaded: absent, heartbeat: -1, verified: -1, mcp: -1, confirmed: false, continuity: s.continuity + 1 }
    else if (e == "fastCurrent") {
      val receipt = { pkg: s.endpoint.pkg, rev: s.key.target.rev }
      if (fast(s)) observe(s,receipt,false) else s
    }
    else if (s.online and samples.contains(e)) observe(s,incoming(s.key.target,e),e != "monitorOld")
    else if (e == "offer" and eligible(s) and phase(s) == "")
      { ...s, ledger: { key: s.key, phase: "offered", at: s.now }, cache: emptyTicket }
    else if (reports.contains(e) and phase(s) == "offered" and stale(s)) {
      val ticket = { key: s.key, phase: e, at: s.now }
      { ...s, ledger: ticket, cache: if (e == "legacy") emptyTicket else ticket }
    }
    else if (e == "wrongLegacy" and s.ledger == emptyTicket)
      { ...s, ledger: { key: { ...s.key, native: 0 }, phase: "legacy", at: s.now } }
    else if (e == "pairIssue" and s.pair) { ...s, issue: s.effect }
    else if (e == "unscopedIssue") { ...s, issue: -1 }

    else if ((e == "managed" and not(s.managed)) or (e == "adopt" and s.managed))
      { ...s, managed: e == "managed", ownerEpoch: s.ownerEpoch + 1, continuity: s.continuity + 1 }
    else if (e == "promote") { ...s, pair: false, effect: s.effect + 1 }
    else if (e == "leave") { ...s, pair: false, member: 0, effect: s.effect + 1 }
    else if (e == "rejoin") { ...s, pair: true, member: s.effect + 1, effect: s.effect + 1 }
    else if (restarts.contains(e) and s.managed and s.member > 0 and stale(s) and s.refresh == emptyRefresh and
        (Set("unavailable","unconfirmed_limit").contains(phase(s)) or
          (Set("executed","legacy").contains(phase(s)) and not(s.busy) and s.now - s.ledger.at >= 120000)))
      { ...s, refresh: { key: s.key, phase: e, at: s.now, member: s.member, session: s.session,
        ownerEpoch: s.ownerEpoch, continuity: s.continuity } }

    else if (showRefresh(s) and s.refresh.key == s.key and (
        (e == "syncFailed" and Set("waitingBg","retrying").contains(s.refresh.phase)) or
        (e == "restartedOld" and s.refresh.phase == "launching" and s.now - s.refresh.at >= 120000 and stale(s))))
      { ...s, refresh: { ...s.refresh, phase: "update" } }
    else if (e == "settleOriginal" and unsettled(s)) { ...s, refresh: emptyRefresh }
    else s
  }



  pure def candidate(s: Book): int = {
    val p = phase(s)
    val age = s.now - s.ledger.at
    if (s.member == 0 or not(stale(s)) or s.busy) 0
    else if (p == "unavailable" or p == "unconfirmed_limit") 3
    else if ((p == "executed" or p == "legacy") and age >= 120000) 3
    else 0
  }


  type Row = { code: str, kind: str, userStep: str, since: int, visible: bool, timed: bool }
  pure def projection(s: Book): Row = {
    val bg = showRefresh(s)


    val detached = s.member > 0 and unsettled(s) and not(bg) and s.now - s.refresh.at >= 300000
    val last = if (s.heartbeat >= 0) s.heartbeat else s.born
    val missingAt = if (s.heartbeat < 0 and s.mcp >= 0 and s.mcp < last + 120000) s.mcp else last + 120000
    val missing = s.online and s.now >= missingAt and not(fresh(s))
    val code = if (bg or detached) "claude_mod_restart" else if (missing) "mod_missing" else if (stale(s)) "mod_stale" else ""
    val since = if (bg or detached) s.refresh.at else if (missing) missingAt else if (stale(s)) s.key.since else -1
    val standing = bg and s.refresh.phase == "failed"
    val manual = if (bg) Set("userStep","update").contains(s.refresh.phase)

      else code == "mod_stale" and not(s.managed or s.busy or unsettled(s)) and terminal.contains(phase(s)) and
        (phase(s) != "executed" or s.now - s.ledger.at >= 120000)
    val kind = if (code == "") "" else if (manual) "user" else if (standing) "standing" else "auto"
    val userStep = if (not(manual)) "" else if (not(bg)) "windowStep"
      else if (s.refresh.phase == "update") "nxbridge update" else "userStep"
    val visible = code != "" and (kind != "auto" or code != "mod_stale" and s.now - since >= 300000)
    { code: code, kind: kind, userStep: userStep, since: since, visible: visible, timed: visible and kind == "auto" and not(detached) }
  }

  pure def notice(s: Book): int = {
    val row = projection(s)
    if (not(row.visible) or row.code != "mod_stale") 0
    else candidate(s)
  }

  type Copy = { zh: str, en: str }
  pure def statusText(row: Row): Copy =
    if (not(row.visible)) { zh: "", en: "" }
    else if (row.userStep == "nxbridge update") { zh: "运行 nxbridge update", en: "Run nxbridge update" }
    else if (row.kind == "user") { zh: "需用户处理", en: "User action required" }
    else if (row.kind == "standing") { zh: "仍使用旧版插件", en: "Still using the previous plugin" }
    else if (row.code == "mod_missing") { zh: "还未核实插件连接", en: "Plugin connection unverified" }
    else if (row.code == "claude_mod_restart" and not(row.timed))
      { zh: "插件重启结果还未核实，新消息暂缓投递", en: "Plugin restart unverified. New deliveries are on hold." }
    else if (row.code == "claude_mod_restart") { zh: "正在更新后台插件", en: "Updating the background plugin" }
    else { zh: "正在等待加载新版插件", en: "Waiting for the updated plugin" }
  type Frame = { endpoint: Version, loaded: Version, target: Version, verified: int, composer: bool, fast: bool,
    since: int, eligible: bool, phase: str, tool: str, candidate: int, tier: int, pairIssue: bool,
    pairNotice: str, roomNotice: str, modReadView: Copy, statusSnapshot: Copy, pluginFallback: str,
    refresh: str, tracked: bool, continuous: bool, row: Row }
  pure def view(s: Book): Frame = {
    val cached = s.cache.key == s.key and terminal.contains(s.cache.phase)
    val tool = if (not(stale(s))) "noEvidence" else if (terminal.contains(phase(s)) or cached) "terminal" else "pending"
    val row = projection(s)
    val text = statusText(row)
    val tier = notice(s)
    val hint = if (tier == 0) "" else "status_text"
    { endpoint: s.endpoint, loaded: s.loaded, target: s.key.target, verified: s.verified,
      composer: s.confirmed or s.endpoint.rev < 0 or s.endpoint.rev == s.key.target.rev,
      fast: fast(s), since: s.key.since, eligible: eligible(s),
      phase: phase(s), tool: tool, candidate: candidate(s), tier: tier, pairIssue: pairedIssue(s),
      pairNotice: if (s.pair) hint else "", roomNotice: if (s.pair) "" else hint,
      modReadView: text, statusSnapshot: text, pluginFallback: text.zh,
      refresh: if (showRefresh(s)) s.refresh.phase else "", tracked: unsettled(s),
      continuous: continuousSource(s), row: row }
  }
  var book: Book
  var state: Frame
  var event: str
  action init = all { book' = initial, state' = view(initial), event' = "init" }
  action take(e: str): bool = all { book' = advance(book,e), state' = view(advance(book,e)), event' = e }
  action step = { nondet e = events.oneOf() take(e) }

  pure val outdated = advance(initial,"registerOld")
  pure val offered = advance(advance(outdated,"ms20000"),"offer")
  pure val phases = reports.union(Set("offered"))
  pure def via(s: Book, path: List[str]): Book = path.foldl(s,(b,e) => advance(b,e))
  pure def reported(p: str): Book = if (p == "offered") offered else advance(offered,p)
  pure def background(p: str): Book = advance(advance(reported("unavailable"),"managed"),p)


  run revisionTest = init.expect(Set("registerCurrent","revisionOnly").forall(first =>
    Set(0,90000,119999,120000,120001,300000).forall(age => samples.forall(e => {
      val s = advance(initial,first).with("now",age)
      val t = advance(s,e)
      val older = Set("registerOld","monitorOld","oldPackage","oldVersionOnly","oldRevisionOnly").contains(e)
      val confirmation = Set("registerCurrent","revisionOnly","fastCurrent").contains(e)
      and {
        t.heartbeat == age, view(t).composer,
        t.endpoint == (if (e == "monitorOld") s.endpoint else t.loaded),
        t.verified == (if (confirmation) age else 0),
        (older and age <= 120000) implies (t.endpoint == s.endpoint and t.key.since == -1 and view(t).fast),
        (older and age > 120000) implies (t.key.since == age and not(current(t.loaded,target))),
        not(older) implies (t.key.since == -1 and view(t).fast),
        advance(t,"registerCurrent").key.source == target,
        (older and age <= 120000) implies (advance(t,"fastCurrent").verified == age),
        advance(t,"lateForeign") == t,
      }
    }))))
  run partialTest = init.expect({
    val v = advance(outdated,"versionOnly")
    val r = advance(outdated,"revisionOnly")
    val p = advance(initial,"oldPackage")
    and {
      v.endpoint == { pkg: 1, rev: -1 }, v.key.since == 120000,
      r.endpoint == { pkg: -1, rev: 1 }, r.key.since == -1,
      p.key.since == 0, p.verified == -1, view(p).fast, view(p).composer,
      advance(p,"fastCurrent").key == p.key,
      advance(p,"revisionOnly").key == p.key,
      advance(p,"partial").endpoint == p.endpoint,
      replacements.forall(e => {
        val reset = advance(advance(initial,"registerCurrent"),e)
        val oldAgain = advance(reset,"registerOld")
        reset.endpoint == absent and reset.key.source == absent and reset.verified == -1 and
          not(reset.confirmed) and not(view(oldAgain).composer) and oldAgain.endpoint == old and oldAgain.key.since == 0
      }),
    }
  })


  run persistenceTest = init.expect(phases.forall(p => {
    val s = reported(p)
    val drained = advance(s,"drain")
    val sealed = advance(drained,"seal")
    val slept = advance(advance(sealed,"ms120000"),"restart")
    val back = advance(slept,"monitorOld")
    val again = advance(advance(advance(back,"offline"),"online"),"registerOld")
    and {
      phase(s) == p, s.ledger.at == 20000,
      Set(drained,sealed).forall(b => reports.union(Set("offer","repair","registerCurrent","session")).forall(e => advance(b,e) == b)),
      not(eligible(slept)), projection(slept).code == "mod_missing",
      Set(slept,back,again).forall(b => b.key == s.key and b.ledger == s.ledger and b.cache == s.cache),
      eligible(again) == not(terminal.contains(p)), advance(again,"offer").ledger == s.ledger,
      replacements.union(Set("upgrade","packageUpgrade","oldPackage")).forall(e => {
        val changed = advance(s,e)
        val t = if (replacements.contains(e)) advance(changed,"registerOld") else changed
        val nextOffer = advance(advance(t,"ms20000"),"offer")
        t.key != s.key and t.key.since == 20000 and not(eligible(t)) and phase(t) == "" and
          view(t).tool == "pending" and notice(t) == 0 and advance(t,"lateReport") == t and
          nextOffer.ledger.key == t.key and nextOffer.ledger.phase == "offered" and nextOffer.cache == emptyTicket
      }),
    }
  }))
  run metadataTest = init.expect(phases.forall(p => {
    val ticket = via(initial,["oldRevisionOnly","ms20000","offer"])
    val first = if (p == "offered") ticket else advance(ticket,p)
    val back = via(first,["ms120000","registerOld"])
    val repeated = via(back,["ms20000","offer"])
    and {
      first.loaded.pkg == -1, back.loaded == old, back.endpoint == old,
      repeated.key == first.key, repeated.ledger == first.ledger, repeated.cache == first.cache,
      phase(repeated) == p, repeated.key.since == 0, eligible(repeated) == not(terminal.contains(p)),
      terminal.contains(p) implies (view(repeated).tool == "terminal"),
      via(first,["offline","drain","seal","ms120000","restart","online","monitorOld","repair"]).key == first.key,
    }
  }))
  run offlineTargetTest = init.expect(terminal.forall(p =>
    Set("upgrade","packageUpgrade").forall(e => Set("offline","drain","seal").forall(mode => {
      val before = advance(reported(p),mode)
      val bumped = advance(before,e)
      val back = via(bumped,["restart","online","registerOld","ms19999","offer"])
      val nextOffer = via(back,["ms1","offer"])
      and {
        bumped.key.target != before.key.target, bumped.heartbeat == before.heartbeat, bumped.key.since == before.now,
        bumped.ledger == before.ledger, bumped.cache == before.cache, bumped.refresh == before.refresh,
        phase(bumped) == "", view(bumped).tool != "terminal",
        phase(back) == "", view(back).tool == "pending", not(eligible(back)),
        phase(nextOffer) == "offered", nextOffer.ledger.key == nextOffer.key, nextOffer.cache == emptyTicket,
      }
    }))))
  run thresholdsTest = init.expect({
    val before = advance(outdated,"ms19999")
    val waiting = advance(offered,"ms29999")
    val longWait = advance(advance(advance(outdated,"ms120000"),"registerOld"),"ms59999")
    and {
      not(eligible(before)), eligible(advance(before,"ms1")),
      candidate(waiting) == 0, candidate(advance(waiting,"ms1")) == 0, notice(advance(waiting,"ms1")) == 0,
      candidate(longWait) == 0, candidate(advance(longWait,"ms1")) == 0, notice(advance(longWait,"ms1")) == 0,
      reports.forall(p => {
        val early = advance(advance(reported(p),"ms119999"),"registerOld")
        val exact = advance(early,"ms1")
        val immediate = Set("unavailable","unconfirmed_limit").contains(p)
        notice(early) == (if (immediate) 3 else 0) and
          notice(exact) == (if (terminal.contains(p)) 3 else 0) and
          notice(advance(exact,"busy")) == 0 and not(projection(advance(exact,"busy")).visible) and
          notice(advance(exact,"promote")) == notice(exact)
      }),
    }
  })


  pure def presented(s: Book, visible: bool): bool = {
    val frame = view(s)
    val copy = frame.modReadView
    and {
      frame.row.visible == visible, frame.statusSnapshot == copy, frame.pluginFallback == copy.zh,
      (copy.zh != "") == visible, (copy.en != "") == visible, visible implies (copy.zh != copy.en),
      not(visible) implies (frame.row.userStep == "" and frame.tier == 0 and frame.pairNotice == "" and frame.roomNotice == ""),
      s.managed implies (frame.row.userStep != "windowStep" and frame.tier != 4 and
        Set("","status_text").contains(frame.pairNotice) and Set("","status_text").contains(frame.roomNotice)),
    }
  }
  run quietTest = init.expect(restarts.union(Set("mod_stale","mod_missing")).forall(p => {
    val s = if (p == "mod_missing") advance(initial,"mcp") else if (p == "mod_stale") outdated else background(p)
    val late = advance(s,"ms299999")
    val b = if (p == "mod_missing") late else advance(late,"registerOld")
    val after = advance(b,"ms1")
    val a = projection(b)
    val z = projection(after)
    val code = if (restarts.contains(p)) "claude_mod_restart" else p
    val immediate = Set("userStep","failed").contains(p)
    a.code == code and z.code == code and a.since == s.now and z.since == s.now and
      presented(s,immediate) and presented(b,immediate) and presented(after,p != "mod_stale") and
      not(a.timed) and z.timed == (p != "mod_stale" and not(immediate)) and (p != "failed" or z.kind == "standing")
  }))
  run noticeRoutesTest = init.expect(phases.union(Set("")).forall(p => Set(false,true).forall(owned => {
    val first = if (p == "") outdated else reported(p)
    val member = if (owned) advance(first,"managed") else first
    val early = advance(member.with("now",299999),"registerOld")
    val exact = advance(early,"ms1")
    val room = advance(exact,"promote")
    val immediate = not(owned) and terminal.contains(p)
    val tier = if (immediate) 3 else 0
    val hint = if (tier == 3) "status_text" else ""
    and {
      presented(early,immediate), presented(advance(early,"promote"),immediate),
      presented(exact,immediate), presented(room,immediate),
      notice(exact) == tier, notice(room) == tier, notice(advance(room,"leave")) == 0,
      view(exact).pairNotice == hint, view(exact).roomNotice == "",
      view(room).roomNotice == hint, view(room).pairNotice == "",
      not(projection(room).timed),
    }
  })))
  run managedUpdateTest = init.expect({
    val done = advance(reported("executed"),"managed")
    val old = advance(reported("legacy"),"managed")
    val waiting = via(done,["ms120000","registerOld","waitingBg"])
    val retrying = background("retrying")
    val launched = background("launching")
    and {
      not(showRefresh(advance(done,"waitingBg"))), advance(done,"syncFailed") == done,
      not(showRefresh(via(old,["ms119999","registerOld","waitingBg"]))),
      showRefresh(via(old,["ms120000","registerOld","waitingBg"])),
      presented(waiting,false), presented(retrying,false), advance(launched,"restartedOld") == launched,
      Set(advance(waiting,"syncFailed"),advance(retrying,"syncFailed"),
        via(launched,["ms120000","registerOld","restartedOld"])).forall(failure =>
        Set(failure,advance(failure,"promote"),via(failure,["ms299999","registerOld","repair"])).forall(s => {
          val v = view(s)
          presented(s,true) and v.row.code == "claude_mod_restart" and v.row.userStep == "nxbridge update" and
            not(v.row.timed) and v.pairNotice == "" and v.roomNotice == "" and v.tier == 0
        })),
    }
  })


  run upgradeRepairTest = init.expect({
    val wrong = advance(outdated,"wrongLegacy")
    val ready = advance(wrong,"ms20000")
    val unscoped = advance(initial,"unscopedIssue")
    val issue = advance(initial,"pairIssue")
    and {
      eligible(ready), advance(ready,"offer").ledger.phase == "offered", advance(wrong,"repair").ledger == emptyTicket,
      not(pairedIssue(unscoped)), advance(unscoped,"restart").issue == 0,
      pairedIssue(advance(issue,"repair")),
      replacements.union(Set("promote","leave","rejoin")).forall(e => {
        val t = advance(issue,e)
        not(pairedIssue(t)) and advance(t,"read") == t and advance(t,"repair").issue == 0
      }),
      restarts.forall(p => {
        val s = background(p)
        val pending = Set("stopping","launching").contains(p)
        val back = advance(advance(s,"ms120000"),"registerOld")
        val restored = via(s,["adopt","managed","repair"])
        showRefresh(s) and continuousSource(s) and not(continuousSource(back)) and
          not(continuousSource(restored)) and not(showRefresh(restored)) and
          (restored.refresh == s.refresh) == pending and advance(restored,"settleOriginal").refresh == emptyRefresh and
          advance(back,"repair").refresh == s.refresh and showRefresh(advance(s,"promote")) and
          Set("session","adopt","leave","rejoin","upgrade").forall(e => {
            val t = advance(s,e)
            val fixed = advance(t,"restart")
            not(continuousSource(t)) and showRefresh(t) == (pending and e == "upgrade") and
              advance(t,"read") == t and (fixed.refresh == s.refresh) == pending and
              view(fixed).tracked == pending and advance(fixed,"settleOriginal").refresh == emptyRefresh
          })
      }),
    }
  })
  run detachedProjectionTest = init.expect(Set("stopping","launching").forall(p =>
    Set("adopt","session","rejoin").forall(e => {
      val original = background(p)
      val before = via(original,[e,"repair","ms299999"])
      val due = advance(before,"ms1")
      and {
        not(projection(before).visible), projection(advance(due,"leave")).code != "claude_mod_restart",
        Set(due,advance(due,"promote"),advance(due,"registerOld"),advance(due,"registerCurrent")).forall(s => {
          val f = view(s)
          presented(s,true) and f.row.code == "claude_mod_restart" and f.row.since == original.now and
            not(f.row.timed) and f.refresh == "" and f.tracked and f.row.userStep == "" and f.tier == 0 and
            f.roomNotice == "" and f.pairNotice == "" and advance(s,"read") == s and view(advance(s,"restart")) == f and
            projection(advance(s,"settleOriginal")).code != "claude_mod_restart"
        }),
      }
    })))


  run preferenceReplayTest = init.then(take("registerCurrent")).then(take("ms90000")).then(take("registerOld"))
    .then(take("fastCurrent")).then(take("ms119999")).then(take("monitorOld")).then(take("ms1"))
    .then(take("oldPackage")).then(take("ms1")).then(take("registerOld")).then(take("fastCurrent"))
    .then(take("registerCurrent")).then(take("fastCurrent"))
  run fieldsReplayTest = init.then(take("oldPackage")).then(take("partial")).then(take("versionOnly"))
    .then(take("ms119999")).then(take("partial")).then(take("ms1")).then(take("revisionOnly"))
    .then(take("rebind")).then(take("registerOld")).then(take("lateForeign")).then(take("pidReuse"))
    .then(take("revisionOnly")).then(take("ms90000")).then(take("versionOnly"))
    .then(take("oldVersionOnly")).then(take("oldRevisionOnly"))
  run handoffReplayTest = init.then(take("registerOld")).then(take("ms19999")).then(take("offer"))
    .then(take("ms1")).then(take("read")).then(take("offer")).then(take("executed")).then(take("drain"))
    .then(take("registerCurrent")).then(take("seal")).then(take("ms120000")).then(take("restart"))
    .then(take("registerOld")).then(take("busy")).then(take("idle")).then(take("offer"))
  run metadataReplayTest = init.then(take("oldRevisionOnly")).then(take("ms20000")).then(take("offer"))
    .then(take("executed")).then(take("ms120000")).then(take("registerOld")).then(take("ms20000"))
    .then(take("offer")).expect(state.since == 0 and state.loaded == old and state.phase == "executed" and not(state.eligible))
  run offlineTargetReplayTest = init.then(take("registerOld")).then(take("ms20000")).then(take("offer"))
    .then(take("unavailable")).then(take("offline")).then(take("upgrade")).expect(state.phase == "")
    .then(take("restart")).then(take("online")).then(take("registerOld")).expect(state.tool == "pending")
    .then(take("ms19999")).then(take("offer")).expect(state.phase == "")
    .then(take("ms1")).then(take("offer")).expect(state.phase == "offered")
  run targetReplayTest = init.then(take("registerOld")).then(take("ms20000")).then(take("offer"))
    .then(take("unavailable")).then(take("upgrade")).then(take("lateReport")).then(take("ms19999"))
    .then(take("read")).then(take("ms1")).then(take("offer")).then(take("retry")).then(take("packageUpgrade"))
  run legacyReplayTest = init.then(take("registerOld")).then(take("ms20000")).then(take("offer"))
    .then(take("legacy")).then(take("ms120000")).then(take("registerOld")).then(take("session"))
    .then(take("registerOld")).then(take("ms20000")).then(take("offer")).then(take("unknown"))
    .then(take("ms120000")).then(take("registerOld")).then(take("offer"))
  run managedLegacyReplayTest = init.then(take("managed")).then(take("registerOld")).then(take("ms20000"))
    .then(take("offer")).then(take("legacy")).expect(not(state.row.visible) and state.row.kind == "auto")
    .then(take("adopt")).expect(state.row.userStep == "windowStep" and not(state.row.timed))
    .then(take("managed")).expect(not(state.row.visible))
    .then(take("ms120000")).then(take("registerOld")).then(take("promote")).expect(state.tier == 0)
    .then(take("ms120000")).then(take("ms20000")).then(take("ms19999")).then(take("registerOld"))
    .expect(state.tier == 0 and not(state.row.visible))
    .then(take("ms1")).expect(state.tier == 0 and not(state.row.visible))
  run noticeReplayTest = init.then(take("registerOld")).then(take("wrongLegacy")).then(take("ms120000"))
    .then(take("registerOld")).then(take("ms59999")).then(take("ms1")).then(take("offer"))
    .then(take("ms29999")).then(take("ms1")).then(take("blocked")).then(take("offline"))
    .then(take("ms120000")).then(take("online")).then(take("registerOld")).then(take("offer"))
  run quietReplayTest = init.then(take("registerOld")).then(take("ms299999")).then(take("registerOld"))
    .then(take("read")).expect(state.candidate == 0 and state.tier == 0 and state.pluginFallback == "")
    .then(take("ms1")).then(take("read")).expect(state.pairNotice == "" and not(state.row.visible))
    .then(take("promote")).expect(state.roomNotice == "" and not(state.row.visible))
    .then(take("registerCurrent")).expect(state.roomNotice == "" and state.tier == 0)
  run missingReplayTest = init.then(take("mcp")).then(take("ms299999")).then(take("ms1"))
    .then(take("registerOld")).then(take("ms119999")).then(take("ms1")).then(take("ms299999"))
    .then(take("ms1")).then(take("registerOld"))
  run promotedReplayTest = init.then(take("unscopedIssue")).then(take("read")).then(take("repair"))
    .then(take("pairIssue")).then(take("promote")).then(take("read")).then(take("restart"))
    .then(take("rejoin")).then(take("pairIssue")).then(take("rebind")).then(take("repair"))
  run failedReplayTest = init.then(take("managed")).then(take("registerOld")).then(take("ms20000"))
    .then(take("offer")).then(take("unconfirmed_limit")).then(take("failed")).then(take("ms299999"))
    .then(take("registerOld")).then(take("ms1")).then(take("ms120000")).then(take("adopt")).then(take("repair"))
  run managedRoomReplayTest = init.then(take("managed")).then(take("registerOld")).then(take("ms20000"))
    .then(take("offer")).then(take("executed")).then(take("ms120000")).then(take("registerOld"))
    .then(take("promote")).expect(state.candidate == 3 and state.tier == 0 and state.roomNotice == "")
    .then(take("ms120000")).then(take("registerOld")).then(take("ms20000")).then(take("ms19999"))
    .expect(not(state.row.visible)).then(take("ms1")).expect(state.roomNotice == "" and state.row.userStep == "")
    .then(take("launching")).then(take("ms120000")).then(take("registerOld")).then(take("restartedOld"))
    .expect(state.row.userStep == "nxbridge update" and state.roomNotice == "" and not(state.row.timed))
  run retryingReplayTest = init.then(take("managed")).then(take("registerOld")).then(take("ms20000"))
    .then(take("offer")).then(take("unavailable")).then(take("retrying")).then(take("promote"))
    .then(take("ms299999")).then(take("registerOld")).expect(state.pluginFallback == "" and state.tier == 0)
    .then(take("ms1")).expect(state.row.kind == "auto" and state.row.visible and state.row.userStep == "")
    .then(take("syncFailed")).expect(state.row.userStep == "nxbridge update" and state.tier == 0)
  run ownerReplayTest = init.then(take("registerOld")).then(take("ms20000")).then(take("offer"))
    .then(take("unavailable")).then(take("managed")).then(take("waitingBg"))
    .then(take("adopt")).then(take("managed")).expect(state.refresh == "")
    .then(take("repair")).expect(book.refresh == emptyRefresh).then(take("ms1")).then(take("waitingBg"))
    .expect(state.continuous and state.row.since == 20001)
  run stopReplayTest = init.then(take("managed")).then(take("registerOld")).then(take("ms20000"))
    .then(take("offer")).then(take("unavailable")).then(take("stopping")).then(take("ms120000"))
    .then(take("registerOld")).then(take("upgrade")).then(take("leave")).then(take("restart"))
    .then(take("rejoin")).then(take("repair")).then(take("settleOriginal"))
  run launchReplayTest = init.then(take("managed")).then(take("registerOld")).then(take("ms20000"))
    .then(take("offer")).then(take("unavailable")).then(take("launching")).then(take("adopt"))
    .expect(not(state.row.visible) and state.tier == 0)
    .then(take("ms299999")).then(take("ms1")).then(take("registerCurrent"))
    .expect(state.row.code == "claude_mod_restart" and state.row.visible and state.refresh == "")
    .then(take("repair")).then(take("managed")).then(take("session")).then(take("restart"))
    .then(take("settleOriginal"))
  run detachedStopReplayTest = init.then(take("managed")).then(take("registerOld")).then(take("ms20000"))
    .then(take("offer")).then(take("unavailable")).then(take("stopping")).then(take("adopt"))
    .then(take("ms299999")).then(take("registerOld")).expect(not(state.row.visible) and state.tier == 0)
    .then(take("ms1")).then(take("read")).expect(state.row.visible and state.row.userStep == "" and state.tier == 0)
    .then(take("settleOriginal")).expect(state.row.since == 0 and state.row.userStep == "windowStep" and state.tier == 3)
  run stalledReplayTest = init.then(take("registerOld")).then(take("ms20000")).then(take("offer"))
    .then(take("waiting")).then(take("ms120000")).then(take("registerOld")).then(take("ms120000"))
    .then(take("registerOld")).then(take("ms20000")).then(take("ms19999")).expect(not(state.row.visible))
    .then(take("ms1")).expect(not(state.row.visible) and state.tier == 0)
    .then(take("promote")).then(take("read")).then(take("busy")).expect(state.row.userStep == "")
    .then(take("idle")).expect(state.row.since == 0 and not(state.row.visible))
    .then(take("registerCurrent")).expect(not(state.row.visible))
  run waitingReplayTest = init.then(take("registerOld")).then(take("ms20000")).then(take("offer"))
    .then(take("waiting")).then(take("ms120000")).then(take("registerOld")).then(take("upgrade"))
    .then(take("ms20000")).then(take("offer")).then(take("forced")).then(take("upgrade"))
  run userStepReplayTest = init.then(take("managed")).then(take("registerOld")).then(take("ms20000"))
    .then(take("offer")).then(take("unavailable")).then(take("waitingBg")).then(take("ms120000"))
    .then(take("registerOld")).then(take("leave")).then(take("repair")).then(take("rejoin")).then(take("userStep"))
}
