

module recycleWorkload {
  pure val start = 1000000
  pure val quietMs = 300000
  pure val censusLimit = 1800000
  pure val ttl = 300000
  pure val times = Map("before" -> 299999, "ms" -> 1, "delay" -> 300000, "rewind" -> -600000)
  pure val scopes = Set("pair", "room")





  type Generation = { pid: int, birth: int }
  type Group = { leader: Generation, session: int }
  type Member = { id: Generation, group: Group }
  pure val mcpGroup = { leader: { pid: 10, birth: 1 }, session: 1 }

  type Node = { id: Generation, role: str, root: str, image: str, exact: bool, declaration: str, path: str,
    tree: str, lineage: bool, current: bool, groupOK: bool, group: Group }
  pure val direct = { id: { pid: 8, birth: 1 }, role: "node", root: "configured", image: "executable", exact: true,
    declaration: "enabled", path: "absolute", tree: "root", lineage: true, current: true, groupOK: true, group: mcpGroup }
  pure val helper = { ...direct, id: { pid: 9, birth: 1 }, root: "helper", role: "codex-code-mode-host", image: "samePackage" }
  pure val bridge = { ...direct, root: "bridge", declaration: "owned" }
  pure val plugin = { ...direct, id: { pid: 10, birth: 1 }, root: "plugin", declaration: "installed", path: "native", tree: "child" }
  pure val separate = { ...plugin, tree: "group" }
  pure val groupChild = { ...separate, id: { pid: 12, birth: 1 } }
  pure val tool = { ...direct, id: { pid: 11, birth: 1 }, root: "tool" }
  pure val middleTool = { ...plugin, id: { pid: 12, birth: 1 }, declaration: "disabled" }
  pure val laterTool = { ...tool, id: { pid: 13, birth: 1 } }
  pure val reused = { ...tool, id: { pid: 11, birth: 2 } }
  pure val console = { ...direct, root: "console", image: "system", tree: "jobConsole" }




  pure def rootProof(p: Node): bool = {
    val configured = (p.root == "configured" and p.declaration == "enabled") or
      (p.root == "plugin" and p.declaration == "installed")
    if (p.root == "helper") Set("samePackage", "deletedPair").contains(p.image) and p.exact
    else if (p.root == "bridge") p.declaration == "owned" and p.exact
    else configured and p.exact and Set("absolute", "native", "saved", "literal").contains(p.path)
  }
  pure def infrastructure(p: Node): bool = {
    val pathOK = p.tree == "root" or p.tree == "child" or (p.tree == "group" and p.groupOK)
    p.current and p.lineage and
      (if (p.tree == "jobConsole") p.root == "console" and p.image == "system"
       else pathOK and rootProof(p))
  }



  type Threads = { root: str, child: str, queue: str, family: int, turn: int, progress: str }
  pure val idle = { root: "idle", child: "idle", queue: "idle", family: 1, turn: 1, progress: "idle" }
  pure val active = { ...idle, root: "active" }
  pure val childBusy = { ...idle, child: "active" }
  pure val missing = { ...idle, queue: "unknown" }
  pure def values(t: Threads): Set[str] = Set(t.root,t.child,t.queue)
  type Sample = { nodes: List[Node], before: Threads, after: Threads, complete: bool, generation: int, profile: int }
  type Work = { kind: str, unattested: int, unresolved: bool }
  pure def unverified(a: Sample): List[Node] = {
    val quiet = a.before == a.after and values(a.before) == Set("idle")
    a.nodes.select(p => not(infrastructure(p) and (quiet or p.tree == "jobConsole")))
  }
  pure def identities(a: Sample): Set[Generation] =
    unverified(a).foldl(Set(), (acc,p) => acc.union(Set(p.id)))
  pure def inspect(a: Sample): Work = {
    val count = identities(a).size()
    val states = values(a.before).union(values(a.after))
    val unresolved = not(a.complete) or states.contains("unknown") or a.before != a.after
    val busy = if (states.contains("active")) "active_turn" else "unknown_work"
    { kind: if (states == Set("idle") and count == 0 and not(unresolved)) "idle" else busy,
      unattested: count, unresolved: unresolved }
  }
  pure def snapshot(ps: List[Node]): Sample =
    { nodes: ps, before: idle, after: idle, complete: true, generation: 1, profile: 1 }
  pure val clean = snapshot([helper, plugin])
  pure val mixed = snapshot([helper, tool, plugin])
  pure val preflight = snapshot([helper,middleTool,plugin])
  pure val lastScan = snapshot([helper,laterTool,plugin])
  pure val partial = { ...clean, complete: false }
  pure val nativeGap = { ...clean, before: missing, after: missing }
  pure val samples = Map(
    "helper" -> snapshot([helper]), "helperAlias" -> snapshot([{ ...helper, image: "otherDir" }]),
    "helperArgs" -> snapshot([{ ...helper, exact: false }]),
    "configuredChild" -> snapshot([direct, { ...direct, id: { pid: 12, birth: 1 }, tree: "child", path: "saved" }]),
    "pluginChild" -> clean, "pluginDisabled" -> snapshot([{ ...plugin, declaration: "disabled" }]),
    "brokerPath" -> snapshot([{ ...plugin, path: "broker" }]),
    "foreignChild" -> snapshot([plugin, { ...plugin, id: { pid: 12, birth: 1 }, tree: "escaped" }]),
    "reusedPid" -> snapshot([{ ...plugin, current: false }]),
    "mixed" -> mixed, "active" -> { ...clean, before: active, after: active },
    "childStarts" -> { ...clean, after: childBusy }, "childStops" -> { ...clean, before: childBusy },
    "noHistory" -> nativeGap, "noCensus" -> partial
  )



  type Holders = { pinned: Set[Generation], inside: Set[Generation], verified: Set[Member], groups: Set[Group] }
  pure val noHolders: Holders = { pinned: Set(), inside: Set(), verified: Set(), groups: Set() }
  pure def observed(a: Sample): Set[Node] = a.nodes.foldl(Set(), (acc,p) => acc.union(Set(p)))


  pure def independent(before: Threads, p: Node): bool =
    p.tree == "group" and infrastructure(p) and
      (values(before) == Set("idle") or Set("configured","plugin").contains(p.root))
  pure def members(a: Sample): Set[Member] =
    observed(a).filter(p => independent(a.before,p)).map(p => { id: p.id, group: p.group })
  pure def pin(scans: Set[Sample]): Holders = {
    val rows = scans.map(a => observed(a)).flatten()
    val captured = scans.map(a => members(a)).flatten()
    val unattested = scans.map(a => identities(a)).flatten()
    val pinned = unattested.union(captured.map(m => m.id))

    val inside = pinned.filter(id => rows.forall(p =>
      p.id != id or (p.current and Set("root","child").contains(p.tree))))

    val consistent = captured.filter(m => scans.forall(a => members(a).contains(m) and
      observed(a).forall(p => p.id != m.id or (independent(a.before,p) and p.group == m.group))))

    val verified = consistent.filter(m => not(unattested.contains(m.id)) or
      consistent.contains({ id: m.group.leader, group: m.group }))
    { pinned: pinned, inside: inside, verified: verified, groups: captured.map(m => m.group) }
  }

  pure def rechecked(last: Sample, finalRead: Sample): bool = {
    val saved = members(last)

    val watched = observed(finalRead).filter(p => saved.exists(m => m.id == p.id or
      (p.tree == "group" and p.group.leader.pid == m.group.leader.pid)))
    saved == Set() or (finalRead.complete and
      watched.forall(p => independent(last.before,p) and saved.contains({ id: p.id, group: p.group })) and
      saved.forall(m => watched.exists(p => p.id == m.group.leader and p.group == m.group)))
  }



  pure val sources = Set(helper, { ...helper, image: "deletedPair" }, bridge, direct, plugin)
  pure val validPaths = Set("root", "child", "group")
  pure def parity(p: Node): bool = {
    val single = inspect(snapshot([p]))
    val bad = Set({ ...p, exact: false }, { ...p, lineage: false }, { ...p, current: false },
      { ...p, tree: "escaped" }, { ...p, tree: "outsideJob" })
    and {
      single == { kind: "idle", unattested: 0, unresolved: false },
      inspect(snapshot([p,tool])) == inspect(snapshot([tool,p])),
      inspect(snapshot([p,tool])).unattested == 1,
      inspect(snapshot([p,tool])).kind == "unknown_work",
      bad.forall(b => inspect(snapshot([b])).unattested == 1),
      Set(active,childBusy,missing,{ ...idle, family: 2 },{ ...idle, turn: 2 }).forall(n =>
        Set({ ...snapshot([p]), before: n },{ ...snapshot([p]), after: n }).forall(a =>
          inspect(a).kind != "idle" and identities(a) == Set(p.id))),
      inspect({ ...snapshot([p]), complete: false }).kind == "unknown_work",
      (p.tree == "group") implies not(infrastructure({ ...p, groupOK: false })),
    }
  }





  type Facts = { generation: int, profile: int, native: Threads, roles: Set[str] }
  pure def facts(a: Sample): Facts = {
    generation: a.generation, profile: a.profile, native: a.before,
    roles: unverified(a).foldl(Set(), (acc,p) => acc.union(Set(p.role))) }

  type Authority = { incident: int, member: int, requester: int, session: int, seat: int }
  pure val owner = { incident: 1, member: 1, requester: 1, session: 1, seat: 1 }
  type Op = { now: int, scope: str, liveKind: str, detached: bool, phase: str, since: int,
    current: Authority, origin: Authority, faults: int, faultAt: int,
    offer: Facts, revision: int, holders: Holders, stops: int, launches: int, resumes: int,
    ack: bool, replacementDead: bool, admitted: int, results: int }
  pure def original(scope: str): Op = {
    now: start, scope: scope, liveKind: scope, detached: false, phase: "observing",
    current: owner, origin: owner, faults: 0, faultAt: -1,
    since: -1, offer: facts(clean), revision: 0, holders: noHolders, stops: 0, launches: 0, resumes: 0,
    ack: false, replacementDead: false, admitted: 0, results: 0 }
  pure def authorized(s: Op): bool = not(s.detached) and s.liveKind == s.scope
  pure val censusHeld = Set("checkingCensus","sampledCensus")
  pure val consentHeld = censusHeld.union(Set("checkingGap","sampledGap"))
  pure def exhausted(s: Op): bool = s.faults >= 6 or
    (s.faultAt >= 0 and (s.now < s.faultAt or s.now - s.faultAt >= quietMs))
  pure def expiredConsent(s: Op): bool = consentHeld.contains(s.phase) and
    (exhausted(s) or (censusHeld.contains(s.phase) and (s.now < s.since or s.now - s.since >= censusLimit)))
  pure val uncertain = Set("census","stop_requested","stopped","launch_requested","verifying","ready").union(consentHeld)
  pure def stage(s: Op, phase: str): Op = {
    val same = s.phase == phase or (censusHeld.contains(s.phase) and censusHeld.contains(phase))
    val since = if (same and s.since >= 0 and s.since <= s.now) s.since else s.now
    { ...s, phase: phase, since: if (uncertain.contains(phase) and s.results == 0) since else -1,
      origin: if (consentHeld.contains(phase) and consentHeld.contains(s.phase)) s.origin else s.current,
      faults: if (consentHeld.contains(phase)) s.faults else 0,
      faultAt: if (consentHeld.contains(phase)) s.faultAt else -1 }
  }

  pure def failedObservation(s: Op, accept: bool): Op = {
    val failed = { ...s, faults: s.faults+1, faultAt: if (s.faultAt < 0) s.now else s.faultAt }
    if (s.stops != 0 or Set("lapsed","natural").contains(s.phase)) s
    else if (exhausted(failed)) stage(failed,"lapsed")
    else if (censusHeld.contains(s.phase)) stage(failed,"checkingCensus")
    else if (consentHeld.contains(s.phase) or (accept and s.phase == "awaiting_partner")) stage(failed,"checkingGap")
    else failed
  }
  pure def advanceTime(s: Op, dt: int): Op = {
    val later = { ...s, now: s.now + dt }

    if (authorized(s) and (consentHeld.contains(s.phase) or s.faults > 0) and
        (dt < 0 or exhausted(later) or expiredConsent(later)))
      stage(later,"lapsed") else later
  }
  pure def changeAuthority(s: Op, current: Authority): Op = {
    val changed = { ...s, current: current }
    if (s.stops != 0 or s.phase == "natural" or s.current == current) s
    else if (consentHeld.contains(s.phase) or s.phase == "awaiting_partner")
      stage({ ...changed, revision: s.revision+1 },"observing")
    else { ...changed, origin: current }
  }
  pure def conflicts(a: Sample, basis: Facts): bool = {
    val seen = facts(a)
    a.after != a.before or seen.native != basis.native or seen.profile != basis.profile or
      seen.generation != basis.generation or not(seen.roles.subseteq(basis.roles)) or
      (a.complete and seen.roles != basis.roles)
  }



  pure def requestChecked(s: Op, first: Sample, middle: Sample, last: Sample, approval: int, eligible: bool,
      elapsed: int, finalOwner: Authority, finalRead: Sample): Op = {
    val basis = facts(first)
    val held = consentHeld.contains(s.phase)
    val same = (s.phase == "awaiting_partner" or held) and basis == s.offer
    val approved = held or (s.phase == "awaiting_partner" and approval == s.revision and approval > 0)
    val rev = if (same) s.revision else s.revision+1
    val scans = Set(first,middle,last)

    val finalState = changeAuthority(advanceTime(s,elapsed),finalOwner)
    if (not(authorized(s) and eligible) or s.stops != 0 or s.results > 0 or s.phase == "natural") s
    else if (expiredConsent(s)) stage(s,"lapsed")
    else if (s.phase == "lapsed" and not(first.complete)) s
    else if (held and approval != 0 and approval != s.revision) s
    else if (approved and conflicts(first,s.offer)) stage({ ...s, revision: s.revision+1 },"observing")
    else if (not(first.complete) and s.phase == "awaiting_partner" and not(approved) and not(conflicts(first,s.offer))) s
    else if (not(first.complete)) stage(s,if (approved) "checkingCensus" else "census")
    else if (first.before != first.after) stage(s,"observing")
    else if (approval != 0 and not(same and approval == s.revision)) s
    else if (s.phase == "checkingCensus") stage(s,"sampledCensus")
    else if (s.phase == "checkingGap") stage(s,"sampledGap")
    else if (inspect(first).kind != "idle" and not(approved))
      stage({ ...s, offer: basis, revision: rev },"awaiting_partner")
    else if (approved and (conflicts(middle,basis) or (middle.complete and conflicts(last,basis))))
      stage({ ...s, revision: s.revision+1 },"observing")
    else if (scans.exists(a => not(a.complete))) stage(s,if (approved) "checkingCensus" else "census")
    else if (scans.exists(a => a.before != a.after or basis != facts(a))) stage(s,"observing")
    else if (finalOwner != s.current or (held and finalOwner != s.origin) or (finalState.phase == "lapsed" and s.phase != "lapsed"))
      finalState
    else if (not(rechecked(last,finalRead))) stage(finalState,"observing")
    else stage({ ...finalState, stops: s.stops+1, holders: pin(scans) },"stop_requested")
  }
  pure def requestAt(s: Op, first: Sample, middle: Sample, last: Sample, approval: int, eligible: bool,
      elapsed: int, finalOwner: Authority): Op =
    requestChecked(s,first,middle,last,approval,eligible,elapsed,finalOwner,last)
  pure def request(s: Op, first: Sample, middle: Sample, last: Sample, approval: int, eligible: bool): Op =
    requestAt(s,first,middle,last,approval,eligible,0,s.current)
  pure def auto(s: Op,a: Sample): Op = request(s,a,a,a,0,true)


  pure def canUse(phase: str, receipt: str, use: str): bool =
    receipt == "original" and (Set("closed","observing","awaiting_partner").contains(phase) or
      (Set("preflight","unsubmitted").contains(phase) and use == "queueRead"))


  pure def currentObserver(observer: Op, s: Op): bool =
    authorized(s) and observer.scope == s.liveKind and observer.current == s.current
  pure def canReadQueue(observer: Op, s: Op, phase: str, receipt: str): bool =
    currentObserver(observer,s) and canUse(phase,receipt,"queueRead")
  pure def probe(a: Sample, phase: str, receipt: str): Sample =
    if (canUse(phase,receipt,"queueRead")) a
    else { ...a, after: { ...a.after, queue: "changed" } }
  pure def scanLease(observer: Op, s: Op, a: Sample, firstPhase: str, middle: str, last: str): Op =
    if (not(currentObserver(observer,s))) s
    else request(s,probe(a,firstPhase,"original"),probe(a,"preflight",middle),probe(a,"unsubmitted",last),
      if (s.phase == "awaiting_partner") s.revision else 0,true)
  pure def scanOriginal(s: Op, a: Sample, middle: str, last: str): Op =
    scanLease(s,s,a,s.phase,middle,last)
  pure def nextObserver(s: Op): Op = {
    val renewed = { ...s.current, incident: s.current.incident+1 }
    { ...original(s.liveKind), now: s.now, current: renewed, origin: renewed }
  }

  pure val drainMs = 5000
  pure def remaining(left: int, elapsed: int, wallLeft: int): int =
    if (left-elapsed < wallLeft) left-elapsed else wallLeft


  type DrainProbe = { supervisor: str, gone: Set[Generation], live: Set[Generation],
    readable: bool, survivors: Set[Member] }
  pure val emptyProbe: DrainProbe = { supervisor: "dead", gone: Set(), live: Set(), readable: true, survivors: Set() }
  pure def drain(h: Holders, d: DrainProbe, left: int): str = {
    val pending = h.pinned.exclude(d.gone)
    val groups = h.groups.filter(g => d.gone.contains(g.leader))
    val known = h.verified.filter(m => groups.contains(m.group) and d.live.contains(m.id))
    val inside = if (d.supervisor == "alive") h.inside else Set()
    val allowed = inside.union(h.verified.map(m => m.id))
    if (d.live.intersect(d.gone) != Set() or not(pending.subseteq(d.live)) or
        (groups != Set() and not(d.readable)) or not(d.survivors.subseteq(known))) "held"
    else if (pending == Set() and d.supervisor == "dead") "clear"
    else if (left > 0 and pending.subseteq(allowed) and Set("alive","unknown","dead").contains(d.supervisor)) "wait"
    else "held"
  }

  pure def retireAfter(s: Op, native: str, d: DrainProbe, left: int): Op =
    if (not(authorized(s)) or not(Set("stop_requested","stopped").contains(s.phase)) or native != "dead") s
    else if (drain(s.holders,d,left) != "clear") stage(s,"stopped")
    else stage({ ...s, launches: s.launches+1 },"launch_requested")
  pure def retire(s: Op, native: str, owners: str, gone: Set[Generation]): Op =
    retireAfter(s,native,{ ...emptyProbe, supervisor: owners, gone: gone },0)
  pure def duringTurn(rows: List[Node]): Sample = { ...snapshot(rows), before: active, after: active }
  pure val activeGroup = duringTurn([separate,groupChild])
  pure val outside = snapshot([{ ...tool, tree: "escaped" }])
  pure def approvedStop(a: Sample): Op = {
    val offered = auto(original("pair"),a)
    request(offered,a,a,a,offered.revision,true)
  }



  type Proof = { intent: int, generation: int, session: int, profile: int,
    native: str, container: str, launchSettled: bool }
  pure val replacement = { intent: 1, generation: 2, session: 1, profile: 1,
    native: "alive", container: "alive", launchSettled: true }
  pure val dead = { ...replacement, native: "dead", container: "dead", launchSettled: false }
  pure val ordinary = { ...replacement, intent: 2, generation: 3 }
  pure def verify(s: Op, result: str, p: Proof): Op = {
    val exact = p.intent == replacement.intent and p.generation == replacement.generation
    val offline = p.native == "dead" and p.container == "dead"
    val handback = s.phase == "handback"
    if (not(authorized(s)) or p.session != replacement.session) s
    else if (Set("launch_requested","verifying","handback").contains(s.phase)
        and result == "absent" and exact and offline)
      stage({ ...s, ack: false, replacementDead: true },"handback")
    else if (p.native != "alive" or p.container != "alive" or p.profile != replacement.profile) s
    else if (handback and result == "subscribed" and
        (if (s.replacementDead) p.intent == ordinary.intent and p.generation == ordinary.generation else exact))
      stage({ ...s, admitted: p.generation },"ready")
    else if (not(exact)) s

    else if (s.phase == "launch_requested" and result == "matched")
      stage({ ...s, resumes: s.resumes+1, ack: true },"verifying")
    else if (s.phase == "verifying" and result == "ack" and s.ack)
      stage({ ...s, admitted: p.generation, ack: false },"ready")

    else if (s.phase == "verifying" and result == "missingAck" and not(s.ack)) stage(s,"handback")
    else s
  }

  pure def finish(s: Op, commit: bool): Op =
    if (not(authorized(s)) or s.phase != "ready" or s.results > 0 or not(commit)) s
    else stage({ ...s, results: s.results+1 },"ready")


  pure def transfer(s: Op, kind: str, replaced: bool): Op = {
    val lost = s.detached or replaced or kind != s.scope
    { ...s, liveKind: kind, detached: lost, ack: s.ack and not(lost) }
  }
  pure def advanceOp(s: Op, e: str): Op =
    if (times.keys().contains(e)) advanceTime(s,times.get(e))
    else if (e == "replace") transfer(s,s.liveKind,true)
    else if (e == "promote" or e == "promoteDuringRead") transfer(s,"room",false)
    else if (e == "restore") transfer(s,"pair",true)

    else if (s.phase == "observing" and s.stops == 0 and
        ((e == "afterClose" and authorized(s)) or (e == "freshObserver" and s.detached))) {
      val fresh = nextObserver(s)
      scanLease(fresh,fresh,clean,"closed","original","original")
    }
    else if (not(authorized(s))) s
    else if (e == "natural" and s.stops == 0) stage(s,"natural")
    else if (e == "ordinaryGap" or e == "approveOrdinaryGap") failedObservation(s,e == "approveOrdinaryGap")
    else if (e == "changedRequester") changeAuthority(s,{ ...owner, requester: 2 })
    else if (expiredConsent(s)) stage(s,"lapsed")
    else if (e == "restart" or e == "patrol") {
      val restored = stage(s,s.phase)
      { ...restored, ack: s.ack and e != "restart", faults: s.faults, faultAt: s.faultAt }
    }
    else if (e == "auto") auto(s,clean)
    else if (e == "stableLease") scanOriginal(s,clean,"original","original")
    else if (e == "midRevoke") scanOriginal(s,clean,"revoked","revoked")
    else if (e == "lastRevoke") scanOriginal(s,clean,"original","revoked")
    else if (e == "lateTool") request(s,clean,clean,mixed,0,true)
    else if (e == "lateGroupChange")
      request(s,snapshot([separate]),snapshot([separate]),snapshot([{ ...separate, groupOK: false }]),0,true)
    else if (e == "midProfile") request(s,clean,{ ...clean, profile: 2 },clean,0,true)
    else if (e == "midWork") request(s,clean,mixed,clean,0,true)
    else if (e == "missingCensus") auto(s,partial)
    else if (e == "approveCensus") request(s,partial,partial,partial,s.revision,true)
    else if (e == "expireAtSignal") requestAt(s,mixed,mixed,mixed,0,true,1,s.current)
    else if (e == "almostExpired") advanceTime(s,censusLimit-1)
    else if (e == "midCensus") request(s,mixed,partial,mixed,s.revision,true)
    else if (e == "lastCensus") request(s,mixed,mixed,partial,s.revision,true)
    else if (e == "changedJob") auto(s,{ ...mixed, profile: 2 })
    else if (e == "partialChange") auto(s,{ ...partial, profile: 2 })
    else if (e == "partialRole") auto(s,{ ...partial, nodes: [{ ...tool, role: "git" }] })
    else if (e == "partialThread") auto(s,{ ...partial, after: childBusy })
    else if (e == "changeBeforeGap") request(s,mixed,{ ...mixed, profile: 2 },partial,s.revision,true)
    else if (e == "endWait") advanceTime(s,censusLimit)
    else if (e == "observeTool") auto(s,mixed)
    else if (e == "staleConsent") request(s,mixed,mixed,mixed,s.revision+1,true)
    else if (e == "consentRotated") request(s,mixed,preflight,lastScan,s.revision,true)
    else if (e == "unknownOld") retire(s,"unknown","dead",s.holders.pinned)
    else if (e == "unknownOwner") retire(s,"dead","unknown",s.holders.pinned)
    else if (e == "firstGone") retire(s,"dead","dead",Set(tool.id))
    else if (e == "middleAlive") retire(s,"dead","dead",Set(tool.id,laterTool.id))
    else if (e == "cleared") retire(s,"dead","dead",s.holders.pinned)
    else if (e == "absent") verify(s,"absent",dead)
    else if (e == "unknownLaunch") verify(s,"absent",{ ...replacement, native: "unknown" })
    else if (e == "wrongGeneration") verify(s,"matched",{ ...replacement, generation: 1 })
    else if (e == "wrongAck") verify(s,"ack",{ ...replacement, session: 2 })
    else if (e == "thirdGeneration") verify(s,"subscribed",ordinary)
    else if (e == "finish" or e == "finishCrash") finish(s,e == "finish")
    else verify(s,if (e == "exactAck") "ack" else e,replacement)
  pure def viaOp(s: Op, events: List[str]): Op = events.foldl(s,(v,e) => advanceOp(v,e))




  pure def actionFor(s: Op): str =
    if (not(authorized(s))) ""
    else if (s.phase == "lapsed" or expiredConsent(s)) "open"
    else if (censusHeld.contains(s.phase)) (if (s.now - s.since >= quietMs) "rechecking" else "")
    else if (uncertain.contains(s.phase) and s.since >= 0 and s.now - s.since >= quietMs)
      (if (s.scope == "room") "nxbridge room leave --room R --member X" else "nxbridge unpair --member X")
    else ""
  pure def pendingOps(k: str): Set[Op] = {
    val old = advanceOp(original(k),"auto")
    val holders = advanceOp(old,"unknownOwner")
    val launched = advanceOp(holders,"cleared")
    val resumed = advanceOp(launched,"matched")
    Set(old,holders,launched,resumed,advanceOp(resumed,"exactAck"))
  }
  pure val positive = ["auto","cleared","matched","exactAck","missingAck","subscribed","thirdGeneration","finish"]


  pure def progress(s: Op): bool = {
    val before = viaOp(s,["before","restart","patrol"])
    val due = viaOp(before,["ms","restart","patrol"])
    val later = viaOp(due,["delay","patrol","restart"])
    val rewind = viaOp(before,["rewind","patrol"])
    val legacy = advanceOp({ ...before, since: -1 },"restart")
    val detached = advanceOp(due,"replace")
    val done = viaOp(later,positive)
    and {
      before.since == s.since and actionFor(before) == "",
      due == { ...s, ack: false, now: s.now+300000 } and later == { ...due, now: due.now+300000 },
      actionFor(due) == (if (s.scope == "room") "nxbridge room leave --room R --member X" else "nxbridge unpair --member X"),
      actionFor(later) == actionFor(due),
      rewind.since == rewind.now and actionFor(advanceOp(rewind,"delay")) != "",
      legacy.since == legacy.now and actionFor(advanceOp(legacy,"delay")) != "",
      actionFor(detached) == "" and viaOp(detached,positive) == detached,
      Set("restart","unknownOld","unknownLaunch","wrongGeneration","wrongAck","auto","consentRotated","finishCrash")
        .forall(e => advanceOp(later,e) == later),
      Set({ ...replacement, intent: 2 }, { ...replacement, session: 2 }, { ...replacement, generation: 1 },
        { ...replacement, profile: 2 }).forall(x =>
        Set("matched","missingAck","ack").forall(e => verify(later,e,x) == later)),
      done.phase == "ready" and done.results == 1 and actionFor(done) == "",
      done.stops == 1 and done.launches == 1 and done.resumes == 1 and viaOp(done,positive) == done,
    }
  }



  type Address = { kind: str, group: int, recipient: int, session: int, subject: int, source: int, epoch: int }
  pure def address(k: str): Address =
    { kind: k, group: 1, recipient: 1, session: 1, subject: 1, source: 1, epoch: 1 }
  type Line = { id: int, to: Address, at: int, alert: bool }
  type Grant = { row: Line, deadline: int, oldMod: bool }
  type Mail = { now: int, elapsed: int, here: Address, finished: Set[int], rows: List[Line],
    issued: List[int], flight: List[Grant], shown: List[int], required: Set[int] }
  pure def window(k: str): Mail = { now: start, elapsed: 0, here: address(k), finished: Set(),
    rows: [], issued: [], flight: [], shown: [], required: Set() }
  pure def inScope(s: Mail,a: Address): bool = a == s.here and a.group > 0 and scopes.contains(a.kind)
  pure def live(s: Mail, r: Line): bool =
    inScope(s,r.to) and (not(r.alert) or s.required.contains(r.id)) and r.at <= s.now and s.now-r.at < ttl
  pure def visible(s: Mail): List[Line] = s.rows.select(r => live(s,r))
  pure def repair(s: Mail): Mail = { ...s, rows: visible(s) }
  pure def ids(rows: List[Line]): List[int] = rows.foldl([], (acc,r) => acc.append(r.id))




  pure def publish(s: Mail, id: int, target: Address, by: str, needs: Set[int], foreground: bool): Mail = {
    val alert = needs.contains(target.recipient)
    val row = { id: id, to: target, at: s.now, alert: alert }
    val notify = foreground and (by == "user" or alert)
    if (s.finished.contains(id) or not(inScope(s,target))) s
    else { ...s, finished: s.finished.union(Set(id)), rows: if (notify) s.rows.append(row) else s.rows,
      required: if (alert) s.required.union(Set(id)) else s.required }
  }



  pure def admit(s: Mail, caller: Address, allowed: bool, wanted: int, oldMod: bool): Mail = {
    val hits = visible(s).select(r => r.id == wanted)
    if (not(allowed) or caller != s.here or hits.length() != 1) s
    else {
      val r = hits.head()
      val grant = { row: r, oldMod: oldMod, deadline: s.elapsed + (r.at+ttl-s.now) }
      { ...s, rows: s.rows.select(line => line.id != wanted),
        flight: s.flight.append(grant), issued: s.issued.append(r.id) }
    }
  }



  pure def render(s: Mail): Mail =
    if (s.flight.length() == 0) s
    else {
      val g = s.flight.head()
      val show = g.oldMod or (s.elapsed < g.deadline and live(s,g.row))
      { ...s, flight: s.flight.tail(), shown: if (show) s.shown.append(g.row.id) else s.shown }
    }
  pure val changes = Set("leave","rejoin","rePair","session","replace","source","promote","restore")
  pure def rotate(a: Address,e: str): Address =
    if (e == "leave") { ...a, group: 0 }
    else if (e == "rePair") { ...a, group: a.group+1 }
    else if (e == "rejoin") { ...a, group: 1, recipient: a.recipient+1 }
    else if (e == "replace") { ...a, subject: a.subject+1 }
    else if (e == "source") { ...a, source: a.source+1 }
    else if (e == "session") { ...a, session: a.session+1 }
    else { ...a, kind: if (e == "promote") "room" else "pair", epoch: a.epoch+1 }

  pure val reads = Set("status","doctor","modRead","monitor","oldModRead")
  pure val denied = Set("disabled","background","wrongWindow","staleBinding","mcp")
  pure def advanceMail(s: Mail,e: str): Mail =
    if (times.keys().contains(e)) {
      val dt = times.get(e)
      { ...s, now: s.now + dt, elapsed: if (dt > 0) s.elapsed+dt else s.elapsed }
    }
    else if (e == "restart" or e == "patrol") repair(s)
    else if (e == "reload" or e == "lostReply") { ...s, flight: [] }
    else if (changes.contains(e)) repair({ ...s, here: rotate(s.here,e), required: Set() })
    else if (Set("user","partner","auto","noWindow").contains(e)) publish(s,1,s.here,
      if (e == "noWindow") "user" else e, Set(), e != "noWindow")
    else if (e == "attention") publish(s,1,s.here,"auto",Set(s.here.recipient),true)
    else if (e == "otherRecipient") publish(s,1,s.here,"auto",Set(s.here.recipient+1),true)
    else if (e == "secondAttention") publish(s,2,s.here,"partner",Set(s.here.recipient),true)
    else if (e == "second") publish(s,2,s.here,"user",Set(),true)
    else if (e == "resolved" or e == "resolvedSecond")
      repair({ ...s, required: s.required.exclude(Set(if (e == "resolved") 1 else 2)) })
    else if (e == "admit" and visible(s).length() > 0) admit(s,s.here,true,visible(s).head().id,false)
    else if (e == "claimFirst" or e == "oldClaim" or denied.contains(e))
      admit(s,s.here,not(denied.contains(e)),1,e == "oldClaim")
    else if (e == "claimSecond") admit(s,s.here,true,2,false)
    else if (e == "staleRecipient") admit(s,rotate(s.here,"rejoin"),true,1,false)
    else if (e == "toast") render(s)


    else if (e == "ancient" or e == "legacy") { ...s, finished: Set(1),
      rows: [{ id: 1, to: address(""), at: if (e == "ancient") s.now-ttl else s.now, alert: false }] }
    else s
  pure def viaMail(s: Mail, es: List[str]): Mail = es.foldl(s,(t,e) => advanceMail(t,e))
  pure val deliver = ["admit","toast"]
  pure def oneShot(k: str, by: str): bool = {
    val fresh = advanceMail(window(k),by)
    val pending = viaMail(fresh,["restart","reload","unrelated","rollback",by])
    val granted = advanceMail(pending,"admit")
    val displayed = viaMail(granted,["admit","toast","toast"])
    val again = viaMail(displayed,["reload","restart",by,"admit","toast"])
    val missed = viaMail(granted,["lostReply","reload","restart",by,"admit","toast"])
    and {
      fresh == pending and pending.rows.length() == 1 and pending.shown == [],
      reads.union(denied).union(Set("staleRecipient")).forall(e => advanceMail(pending,e) == pending),
      granted.issued == [1] and granted.rows == [] and granted.shown == [],
      displayed.shown == [1] and displayed.issued == [1] and again == displayed,
      missed.issued == [1] and missed.shown == [] and missed.rows == [],
      Set(again,missed,advanceMail(missed,"delay")).forall(t => t.required.contains(1) == (by == "attention")),
      advanceMail(missed,"resolved").required == Set(),
      viaMail(pending,["second","claimFirst","claimFirst"]).issued == [1],
      viaMail(pending,["second","admit","admit","restart","toast","toast"]).shown == [1,2],
      viaMail(displayed,["second","restart","admit","toast",by,"admit","toast"]).issued == [1,2],
    }
  }
  pure def exactScope(k: str,e: str): bool = {
    val old = advanceMail(window(k),"user")
    val changed = advanceMail(old,e)
    val late = viaMail(old,["admit",e,"toast"])
    val fresh = advanceMail(changed,"second")
    and {
      changed.rows == [] and viaMail(changed,deliver).issued == [],
      late.issued == [1] and late.shown == [],
      publish(changed,2,old.here,"user",Set(),true) == changed,
      admit(fresh,old.here,true,2,false) == fresh,
      viaMail(fresh,deliver).shown == (if (e == "leave") [] else [2]),
    }
  }
  pure def bounded(k: str): bool = {
    val recent = viaMail(window(k),["attention","before","restart","reload"])
    val expired = advanceMail(recent,"ms")
    val dropped = advanceMail(expired,"patrol")
    and {
      viaMail(recent,deliver).shown == [1],
      viaMail(recent,["resolved","admit","toast"]).issued == [],
      viaMail(recent,["admit","resolved","toast"]).shown == [],
      viaMail(recent,["admit","ms","toast"]).shown == [],
      viaMail(expired,deliver).issued == [] and dropped.rows == [] and dropped.required == Set(1),
      viaMail(dropped,["rewind","restart","admit"]).issued == [],
      viaMail(recent,["rewind","restart","delay","admit"]).issued == [],
      Set("legacy","ancient").forall(e => {
        val raw = advanceMail(window(k),e)
        visible(raw) == [] and advanceMail(raw,"restart").rows == [] and viaMail(raw,deliver).issued == []
      }),
      Set("auto","partner","noWindow","otherRecipient").forall(e => viaMail(window(k),[e,"admit","toast"]).issued == []),
    }
  }

  pure def attention(k: str): bool = {
    val first = advanceMail(window(k),"attention")
    val race = viaMail(first,["claimFirst","secondAttention","resolved","toast"])
    val queue = viaMail(first,["secondAttention","resolved","claimFirst"])
    val reversed = viaMail(first,["secondAttention","claimSecond","resolvedSecond","toast","claimFirst","toast"])
    val late = ["delay","patrol","rewind","delay","toast","reload","claimFirst"]
    val modern = viaMail(advanceMail(first,"claimFirst"),late)
    val legacy = viaMail(advanceMail(first,"oldClaim"),late)
    and {
      race.required == Set(2) and race.shown == [] and viaMail(race,deliver).shown == [2],
      queue.required == Set(2) and queue.issued == [] and ids(visible(queue)) == [2],
      reversed.required == Set(1) and reversed.shown == [1],
      modern.issued == [1] and modern.shown == [] and modern.required == Set(1),

      legacy.issued == [1] and legacy.shown == [1] and legacy.required == Set(1),
      Set("auto","partner","user").forall(by => Set(Set(1),Set(2),Set(1,2),Set()).forall(needs => {
        val m = publish(window(k),1,address(k),by,needs,true)
        m.required.contains(1) == needs.contains(1) and
          (ids(visible(m)) == [1]) == (by == "user" or needs.contains(1))
      })),
      viaMail(first,["claimFirst","promote","restore","toast"]).shown == [],
    }
  }



  pure val opEvents = Set("auto","observeTool","consentRotated","staleConsent","unknownOld","unknownOwner",
    "firstGone","middleAlive","cleared","unknownLaunch","absent","matched","wrongGeneration","wrongAck","exactAck",
    "subscribed","thirdGeneration","missingAck","restart","replace","promote","restore","finish","finishCrash",
    "missingCensus","approveCensus","midCensus","lastCensus","changedRequester","partialRole","partialThread","natural",
    "midRevoke","lastRevoke")
  pure val mailEvents = Set("user","attention","second","secondAttention","claimFirst","claimSecond",
    "oldClaim","toast","restart","reload","resolved","resolvedSecond")

  pure def opSuccessors(xs: Set[Op]): Set[Op] = xs.map(s => opEvents.map(e => {
    val result = advanceOp(s,e)
    if (result.revision == 0) result else { ...result, revision: 1 }
  })).flatten()
  pure def mailSuccessors(xs: Set[Mail]): Set[Mail] = xs.map(s => mailEvents.map(e => advanceMail(s,e))).flatten()
  pure val allOps = {
    val seed = scopes.map(k => original(k))
    1.to(12).fold({ seen: seed, fresh: seed },(xs,_) => {
      val more = opSuccessors(xs.fresh).exclude(xs.seen)
      { seen: xs.seen.union(more), fresh: more }
    })
  }
  pure val allMail = {
    val seed = scopes.map(k => window(k))
    1.to(10).fold({ seen: seed, fresh: seed },(xs,_) => {
      val more = mailSuccessors(xs.fresh).exclude(xs.seen)
      { seen: xs.seen.union(more), fresh: more }
    })
  }
  pure def custody(s: Op): bool = and {
    s.resumes <= s.launches and s.launches <= s.stops and s.stops <= 1,
    (s.admitted != 0) == (s.phase == "ready") and s.results <= 1,
    (s.results == 1) implies (s.admitted > 0 and s.launches == 1),
    (s.admitted == 3) implies s.replacementDead,
    s.ack implies (authorized(s) and s.phase == "verifying" and s.resumes == 1),
    (not(authorized(s)) or s.results == 1) implies
      opEvents.exclude(Set("replace","promote","restore")).forall(e => advanceOp(s,e) == s),
    authorized(s) and s.phase != "natural" implies viaOp(advanceOp(s,"auto"),positive).results == 1,
    s.phase == "natural" implies (s.stops == 0 and actionFor(s) == ""),
  }
  pure def uniqueDelivery(m: Mail): bool = {
    val delivered = viaMail(m,["admit","admit","toast","toast"])
    delivered.rows == [] and delivered.flight == [] and Set(1,2).forall(id => {
      val issued = m.issued.select(n => n == id).length()
      val shown = m.shown.select(n => n == id).length()
      val pending = m.rows.select(r => r.id == id).length()
      val enRoute = m.flight.select(g => g.row.id == id).length()
      and {
        (issued + pending <= 1) and (shown + enRoute <= issued),
        (issued + pending > 0) implies m.finished.contains(id),
        (pending == 1) implies delivered.shown.select(n => n == id).length() == 1,
      }
    })
  }



  type Effect = { phase: str, since: int, pinned: int, stops: int, launches: int, resumes: int,
    detached: bool, admitted: int, results: int, step: str }
  type Display = { stored: List[int], feedback: List[int], issued: List[int], shown: List[int], required: List[int] }
  type View = { workload: List[Work], recovery: List[Effect], notice: List[Display], drain: List[str] }
  pure def effect(o: Op): Effect = { phase: o.phase, since: o.since, pinned: o.holders.pinned.size(),
    stops: o.stops, launches: o.launches, resumes: o.resumes, detached: o.detached,
    admitted: o.admitted, results: o.results, step: actionFor(o) }
  pure def display(m: Mail): Display = {
    stored: ids(m.rows), feedback: ids(visible(m)), issued: m.issued,
    shown: m.shown, required: [1,2].select(id => m.required.contains(id)) }
  var operation: Op
  var mail: Mail
  var state: View
  var event: str
  action write(o: Op,m: Mail,v: View,e: str): bool =
    all { operation' = o, mail' = m, state' = v, event' = e }
  action sample(e: str): bool = write(original("pair"),window("pair"),
    { workload: [inspect(samples.get(e))], recovery: [], notice: [], drain: [] },e)
  action startOp(k: str): bool = write(original(k),window(k),
    { workload: [], recovery: [effect(original(k))], notice: [], drain: [] }, if (k == "room") "initRoom" else "initPair")
  action op(e: str): bool = {
    val t = advanceOp(operation,e)
    write(t,mail,{ workload: [], recovery: [effect(t)], notice: [], drain: [] },e)
  }
  action startMail(k: str): bool = write(original(k),window(k),
    { workload: [], recovery: [], notice: [display(window(k))], drain: [] },if (k == "room") "roomWindow" else "pairWindow")
  action send(e: str): bool = {
    val t = advanceMail(mail,e)
    write(operation,t,{ workload: [], recovery: [], notice: [display(t)], drain: [] },e)
  }

  action drainFrame(e: str): bool = {
    val a = if (e == "outside") outside
      else if (Set("inside","insideOrphan").contains(e)) samples.get("active") else activeGroup
    val sent = approvedStop(a)
    val pending = if (e == "cleared") Set() else Set(if (e == "outside") tool.id else separate.id)
    val d = { ...emptyProbe, gone: sent.holders.pinned.exclude(pending), live: if (e == "unknown") Set() else pending,
      supervisor: if (Set("insideOrphan","orphanGroup","cleared").contains(e)) "dead" else "alive" }
    val left = if (e == "expired") 0 else drainMs
    write(retireAfter(sent,"dead",d,left),window("pair"),
      { workload: [], recovery: [], notice: [], drain: [drain(sent.holders,d,left)] },e)
  }
  run recoveryClosureTest = startOp("room").expect(allOps.fresh == Set() and allOps.seen.forall(s => custody(s)))
  run deliveryClosureTest = startMail("pair").expect(allMail.fresh == Set() and allMail.seen.forall(m => uniqueDelivery(m)))
  run restartParityTest = startOp("pair").expect(
    sources.forall(p => validPaths.forall(t => parity({ ...p, tree: t }))) and
    Set(direct,plugin).forall(p => Set("absolute","native","saved","literal","broker","unknown").forall(path =>
      infrastructure({ ...p, path: path }) == not(Set("broker","unknown").contains(path)))) and
    Set("disabled","missing","escape","wrongVersion").forall(d => not(infrastructure({ ...plugin, declaration: d }))) and
    Set("otherDir","oneDeleted","alias").forall(i => not(infrastructure({ ...helper, image: i }))) and
    infrastructure(console) and not(infrastructure({ ...console, tree: "root" })) and
    not(infrastructure({ ...console, image: "other" })) and not(infrastructure({ ...console, lineage: false })))
  run originalLeaseTest = startOp("pair").expect(scopes.forall(k => {
    val s = original(k)
    val pending = auto(s,mixed)
    val gap = auto(s,nativeGap)
    and {
      Set("preflight","unsubmitted").forall(p =>
        canUse(p,"original","queueRead") and not(canUse(p,"original","delivery"))),
      not(canUse("submitted","original","queueRead")),
      canUse("closed","original","queueRead"), not(canUse("closed","replaced","queueRead")),
      scanOriginal(s,clean,"original","original").stops == 1,
      scanOriginal(pending,mixed,"original","original").stops == 1,
      scanOriginal(gap,nativeGap,"original","original").stops == 1,
      Set("revoked","replaced","ineligible").forall(r =>
        scanOriginal(s,clean,r,"original").stops == 0 and scanOriginal(s,clean,"original",r).stops == 0 and
        scanOriginal(gap,nativeGap,r,"original").stops == 0 and scanOriginal(gap,nativeGap,"original",r).stops == 0 and
        scanOriginal(pending,mixed,r,"original").stops == 0 and scanOriginal(pending,mixed,"original",r).stops == 0),
    }
  }))
  run observerScopeTest = startOp("pair").expect({
    val old = original("pair")
    val restored = advanceOp(old,"restore")
    val fresh = nextObserver(restored)
    val pending = auto(fresh,mixed)
    and {
      Set("closed","observing","preflight","unsubmitted").forall(p =>
        canReadQueue(fresh,fresh,p,"original") and
        not(canReadQueue(old,original("room"),p,"original")) and
        not(canReadQueue(old,restored,p,"original")) and
        not(canReadQueue(old,fresh,p,"original"))),
      scanLease(old,fresh,clean,"closed","original","original") == fresh,
      pending.phase == "awaiting_partner" and scanLease(old,pending,mixed,"awaiting_partner","original","original") == pending,
      scanLease(fresh,fresh,clean,"closed","original","original").stops == 1,
    }
  })
  run stopTest = startOp("room").expect({
    val s = original("room")
    val pending = advanceOp(s,"observeTool")
    val sent = advanceOp(pending,"consentRotated")
    val pinned = Set(tool.id,middleTool.id,laterTool.id)
    val prior = request(pending,mixed,snapshot([reused]),mixed,pending.revision,true)
    val gap = auto(s,nativeGap)
    val checked = request(gap,nativeGap,nativeGap,nativeGap,gap.revision,true)
    and {
      samples.keys().forall(e => {
        val a = samples.get(e)
        val p = auto(s,a)
        val good = Set("helper","configuredChild","pluginChild").contains(e)
        (p.stops == 1) == good and request(s,a,a,a,0,false).stops == 0
      }),
      gap.phase == "awaiting_partner" and checked.stops == 1 and checked.holders.pinned == Set(helper.id,plugin.id),
      Set("lateTool","lateGroupChange","midProfile","midWork").forall(e => advanceOp(s,e).stops == 0),
      advanceOp(pending,"staleConsent").stops == 0 and request(pending,mixed,mixed,mixed,pending.revision,false).stops == 0,
      Set({ ...mixed, generation: 2 }, { ...mixed, profile: 2 }, { ...mixed, before: active, after: active },
        { ...mixed, before: missing }, { ...mixed, after: childBusy }, { ...mixed, complete: false },
        snapshot([{ ...tool, role: "git" }])).forall(a =>
        request(pending,mixed,a,mixed,pending.revision,true).stops == 0 and
        request(pending,mixed,mixed,a,pending.revision,true).stops == 0 and
        request(pending,a,mixed,mixed,pending.revision,true).stops == 0),
      advanceOp(pending,"auto").stops == 1,
      prior.holders.pinned == Set(tool.id,reused.id) and retire(prior,"dead","dead",Set(reused.id)).launches == 0,
      sent.stops == 1 and sent.holders.pinned == pinned,
      Set("dead","alive","unknown").forall(native => Set("dead","alive","unknown").forall(owners =>
        pinned.union(Set(reused.id)).powerset().forall(gone => (retire(sent,native,owners,gone).launches == 1) ==
          (native == "dead" and owners == "dead" and gone.contains(tool.id) and
            gone.contains(middleTool.id) and gone.contains(laterTool.id))))),
    }
  })
  run groupProofTest = startOp("pair").expect({
    val s = original("pair")
    val offered = auto(s,activeGroup)
    val sent = approvedStop(activeGroup)
    val idleGroup = snapshot([separate,groupChild])
    val asleep = auto(s,idleGroup)
    val root = duringTurn([separate])
    val newer = { ...mcpGroup, leader: { ...separate.id, birth: 2 } }
    val moved = { ...mcpGroup, session: 2 }
    val drift = Set({ ...groupChild, group: newer },{ ...groupChild, group: moved },
      { ...groupChild, exact: false },{ ...groupChild, lineage: false },{ ...groupChild, groupOK: false },
      { ...groupChild, tree: "escaped" },{ ...groupChild, tree: "child" })
    and {
      inspect(activeGroup) == { kind: "active_turn", unattested: 2, unresolved: false },
      facts(activeGroup).roles == Set("node") and offered.phase == "awaiting_partner" and offered.stops == 0,
      inspect(idleGroup).kind == "idle" and facts(idleGroup).roles == Set(),
      asleep.stops == 1 and asleep.holders == sent.holders,
      sent.stops == 1 and sent.holders.pinned == Set(separate.id,groupChild.id),
      sent.holders.verified == members(activeGroup) and sent.holders.inside == Set(),

      drift.map(p => duringTurn([separate,p])).union(Set(root)).forall(a => {
        val h = pin(Set(activeGroup,a))
        h.pinned == sent.holders.pinned and h.inside == Set() and h.verified == members(root)
      }),
      Set(duringTurn([separate,groupChild,{ ...groupChild, id: laterTool.id }]),
        duringTurn([separate,{ ...groupChild, tree: "escaped" }]),
        duringTurn([{ ...separate, group: moved },groupChild]),{ ...activeGroup, complete: false },
        duringTurn([{ ...separate, groupOK: false }])).forall(a =>
          requestChecked(offered,activeGroup,activeGroup,activeGroup,offered.revision,true,0,owner,a).stops == 0),
      requestChecked(offered,activeGroup,activeGroup,activeGroup,offered.revision,true,0,owner,root).stops == 1,
    }
  })
  run groupRootsTest = startOp("pair").expect({
    val plain = { ...noHolders, pinned: Set(separate.id) }
    val certified = { ...plain, verified: Set({ id: separate.id, group: mcpGroup }), groups: Set(mcpGroup) }
    val running = { ...emptyProbe, supervisor: "alive", live: plain.pinned }
    val gone = { ...emptyProbe, gone: plain.pinned }
    val registered = { ...bridge, tree: "group", group: { ...mcpGroup, leader: bridge.id } }
    val both = approvedStop(duringTurn([separate,registered]))
    val changed = { ...bridge, tree: "group", id: separate.id }
    and {

      sources.forall(p => {
        val a = snapshot([{ ...p, tree: "group", id: separate.id }])
        val asleep = auto(original("pair"),a)
        val configured = Set(direct,plugin).contains(p)
        asleep.stops == 1 and asleep.holders == certified and
        Set(active,childBusy,missing).forall(t => {
          val busy = { ...a, before: t, after: t }
          val sent = approvedStop(busy)
          and {
            facts(busy).roles == Set(p.role) and sent.stops == 1,
            sent.holders == (if (configured) certified else plain),
            drain(sent.holders,running,drainMs) == (if (configured) "wait" else "held"),
            retireAfter(sent,"dead",running,drainMs).launches == 0 and retireAfter(sent,"dead",gone,0).launches == 1,
          }
        })
      }),

      both.stops == 1 and both.holders == { ...certified, pinned: Set(separate.id,bridge.id) },
      drain(both.holders,{ ...running, live: Set(separate.id,bridge.id) },drainMs) == "held",
      drain(both.holders,{ ...running, gone: Set(bridge.id) },drainMs) == "wait",
      Set(Set(duringTurn([separate]),duringTurn([changed])),Set(duringTurn([separate,changed]))).forall(scans =>
        drain(pin(scans),running,drainMs) == "held"),
    }
  })
  run mixedDrainTest = startOp("room").expect({
    val a = duringTurn([separate,tool])
    val h = approvedStop(a).holders
    val both = { ...emptyProbe, supervisor: "alive", live: h.pinned }
    val one = { ...emptyProbe, gone: Set(tool.id), live: Set(separate.id) }
    val escaped = { ...tool, tree: "escaped" }
    and {
      drain(h,both,1) == "wait" and drain(h,one,1) == "wait",
      Set("dead","foreign","unknown").forall(x => drain(h,{ ...both, supervisor: x },drainMs) == "held"),
      drain(h,{ ...one, supervisor: "unknown" },1) == "wait",
      drain(h,{ ...both, live: Set(tool.id) },drainMs) == "held",
      drain(h,{ ...both, live: Set(separate.id) },drainMs) == "held",

      Set(Set(a,duringTurn([separate,escaped])),Set(duringTurn([separate,tool,escaped]))).forall(scans => {
        val changed = pin(scans)
        drain(changed,both,drainMs) == "held" and drain(changed,one,drainMs) == "wait"
      }),
      pin(Set(duringTurn([escaped]),duringTurn([reused]))).inside == Set(reused.id),
    }
  })
  run groupExitTest = startOp("pair").expect({
    val sent = approvedStop(activeGroup)
    val child = { id: groupChild.id, group: mcpGroup }
    val orphan = { ...emptyProbe, gone: Set(separate.id), live: Set(groupChild.id), survivors: Set(child) }

    val leaderGap = duringTurn([{ ...separate, exact: false },groupChild])
    val offered = auto(original("pair"),activeGroup)
    val unstable = request(offered,activeGroup,leaderGap,activeGroup,offered.revision,true)
    val gone = { ...emptyProbe, gone: sent.holders.pinned }
    val first = remaining(drainMs,0,300)
    val last = remaining(first,250,drainMs)
    val expired = remaining(last,50,drainMs)
    val waiting = retireAfter(sent,"dead",orphan,last)
    val restarted = advanceOp(waiting,"restart")
    val expiredWait = retireAfter(restarted,"dead",orphan,expired)
    val cleared = retireAfter(expiredWait,"dead",gone,expired)
    and {
      first == 300 and last == 50 and expired == 0 and remaining(expired,0,drainMs) == 0,
      remaining(drainMs,0,15000) == drainMs and remaining(last,1,5) == 5,
      drain(sent.holders,orphan,last) == "wait" and drain(sent.holders,orphan,expired) == "held",
      unstable.stops == 1 and unstable.holders.pinned == sent.holders.pinned and
        drain(unstable.holders,orphan,last) == "held",
      Set({ ...orphan, readable: false },{ ...gone, readable: false },
        { ...orphan, survivors: Set(child,{ ...child, id: laterTool.id }) },
        { ...orphan, survivors: Set({ ...child, id: { ...groupChild.id, birth: 2 } }) },
        { ...orphan, live: Set() }).forall(d =>
          drain(sent.holders,d,last) == "held" and retireAfter(sent,"dead",d,last).launches == 0),
      Set(waiting,restarted,expiredWait).forall(p =>
        p.stops == 1 and p.launches == 0 and p.holders == sent.holders and auto(p,clean) == p),
      cleared.launches == 1 and cleared.stops == 1 and retireAfter(cleared,"dead",gone,0) == cleared,
      retireAfter(advanceOp(waiting,"replace"),"dead",gone,last).launches == 0,
    }
  })
  run progressTest = startOp("pair").expect(scopes.forall(k => {
    val s = viaOp(original(k),["auto","before","unknownOwner"])
    val census = viaOp(original(k),["missingCensus","approveCensus","before","restart","missingCensus","ms"])
    and {
      pendingOps(k).forall(p => progress(p)),
      s.since == s.now and actionFor(advanceOp(s,"ms")) == "",
      census.phase == "census" and census.stops == 0 and actionFor(census) != "",
      viaOp(census,positive).results == 1,
    }
  }))

  run queuedConsentTest = startOp("room").expect(scopes.forall(k =>
    Set("approveCensus","midCensus","lastCensus").forall(e => {
      val pending = viaOp(original(k),["observeTool",e,"before","restart","missingCensus"])
      val due = advanceOp(pending,"ms")
      val fresh = advanceOp(due,"observeTool")
      val changed = advanceOp(fresh,"changedJob")
      val expired = advanceOp(due,"endWait")
      and {
        actionFor(pending) == "" and actionFor(due) == "rechecking",
        fresh.stops == 0 and fresh.since == pending.since and advanceOp(fresh,"observeTool").stops == 1,
        viaOp(fresh,["missingCensus","observeTool"]).stops == 0,
        changed.revision != pending.revision and viaOp(changed,["observeTool","observeTool"]).stops == 0,
        viaOp(due,["replace","observeTool","observeTool"]).stops == 0,
        actionFor(expired) == "open" and advanceOp(expired,"observeTool").stops == 0,
        viaOp(pending,["rewind","restart"]).phase == "lapsed",
        viaOp(pending,["rewind","restart","observeTool","observeTool"]).stops == 0,
        viaOp(pending,["partialChange","observeTool","observeTool"]).stops == 0,
        viaOp(fresh,["changeBeforeGap","observeTool","observeTool"]).stops == 0,
        actionFor(advanceOp(expired,"missingCensus")) == "open",
      }
    })))
  run censusBoundaryTest = startOp("pair").expect(scopes.forall(k => {
    val offered = advanceOp(original(k),"observeTool")
    val held = advanceOp(offered,"approveCensus")
    val sampled = advanceOp(held,"observeTool")
    val repoll = ["restart","observeTool","observeTool"]
    val different = Set({ ...owner, incident: 2 },{ ...owner, member: 2 },{ ...owner, requester: 2 },
      { ...owner, session: 2 },{ ...owner, seat: 2 })
    val changed = Set("partialRole","partialThread","partialChange","changedJob","changedRequester","natural")
    val fault = advanceOp(sampled,"ordinaryGap")
    val five = viaOp(fault,["ordinaryGap","ordinaryGap","ordinaryGap","ordinaryGap"])
    and {
      viaOp(offered,["missingCensus","restart","observeTool"]) == offered,
      different.forall(actor => viaOp(changeAuthority(sampled,actor),repoll).stops == 0),
      changed.forall(e => viaOp(advanceOp(sampled,e),repoll).stops == 0),
      actionFor(advanceOp(sampled,"natural")) == "",
      viaOp(sampled,["endWait","rewind","observeTool"]).stops == 0,
      viaOp(held,["delay","delay","delay","rewind","restart","observeTool","observeTool"]).stops == 0,
      actionFor(advanceTime(held,censusLimit)) == "open",
      advanceOp(advanceTime(sampled,censusLimit-1),"observeTool").stops == 1,
      viaOp(five,repoll).stops == 1 and viaOp(advanceOp(five,"ordinaryGap"),repoll).stops == 0,
      viaOp(fault,["delay","observeTool","observeTool"]).stops == 0,
      Set({ ...partial, before: active, after: active },{ ...partial, generation: 2 },
        { ...partial, before: { ...idle, progress: "progressing" }, after: { ...idle, progress: "progressing" } },
        { ...partial, nodes: [{ ...tool, role: "git" }] }).forall(a =>
          viaOp(request(sampled,mixed,a,mixed,0,true),repoll).stops == 0 and
          viaOp(request(sampled,mixed,mixed,a,0,true),repoll).stops == 0),
    }
  }))
  run mixedGapTest = startOp("pair").expect(scopes.forall(k => {
    val offered = advanceOp(original(k),"observeTool")
    val earlier = viaOp(offered,["ordinaryGap","ordinaryGap","restart","ordinaryGap","ordinaryGap"])
    val five = advanceOp(earlier,"ordinaryGap")
    val retry = ["restart","observeTool","observeTool"]
    val accepted = advanceOp(earlier,"approveOrdinaryGap")
    val delayed = advanceOp(accepted,"before")
    and {
      viaOp(accepted,retry).stops == 1,
      viaOp(advanceOp(five,"approveOrdinaryGap"),retry).stops == 0,
      Set(viaOp(five,["before","approveCensus"]),advanceOp(delayed,"missingCensus"),
          viaOp(delayed,["observeTool","lastCensus"])).forall(p =>
        p.phase == "checkingCensus" and p.faults == 5 and p.faultAt == start and
        viaOp(p,retry).stops == 1 and viaOp(advanceOp(p,"ordinaryGap"),retry).stops == 0 and
        viaOp(advanceOp(p,"ms"),retry).stops == 0 and viaOp(p,["observeTool","expireAtSignal"]).stops == 0),
    }
  }))
  run signalGuardTest = startOp("room").expect(scopes.forall(k => {
    val sampled = viaOp(original(k),["observeTool","approveCensus","restart","observeTool","almostExpired"])
    val actors = Set({ ...owner, incident: 2 },{ ...owner, member: 2 },{ ...owner, requester: 2 },
      { ...owner, session: 2 },{ ...owner, seat: 2 })
    val retry = ["restart","observeTool","observeTool"]
    and {
      requestAt(sampled,mixed,mixed,mixed,0,true,0,owner).stops == 1,
      Set(-1,1,2).forall(dt => viaOp(requestAt(sampled,mixed,mixed,mixed,0,true,dt,owner),retry).stops == 0),
      actors.forall(actor => {
        val lost = requestAt(sampled,mixed,mixed,mixed,0,true,0,actor)
        val again = viaOp(lost,["observeTool","midCensus","restart"])
        lost.stops == 0 and again.origin == actor and viaOp(again,retry).stops == 1 and
          viaOp(changeAuthority(again,owner),retry).stops == 0
      }),
    }
  }))
  run handbackTest = startOp("room").expect(scopes.forall(k => {
    val launched = viaOp(original(k),["auto","cleared"])
    val resumed = advanceOp(launched,"matched")
    val freshBroker = advanceOp(resumed,"restart")
    val handback = advanceOp(freshBroker,"missingAck")
    val gone = advanceOp(handback,"absent")
    val admitted = advanceOp(handback,"subscribed")
    val ready = advanceOp(gone,"thirdGeneration")
    and {
      resumed.ack and not(freshBroker.ack) and advanceOp(freshBroker,"exactAck") == freshBroker,
      handback.phase == "handback" and handback.results == 0 and handback.resumes == 1,
      viaOp(handback,["restart","auto","matched","exactAck","thirdGeneration"]) == handback,
      admitted.admitted == 2 and admitted.results == 0,
      gone.replacementDead and advanceOp(gone,"subscribed") == gone,
      ready.admitted == 3 and ready.results == 0,
      Set(launched,resumed,freshBroker,handback).forall(p =>
        Set({ ...dead, intent: 2 },{ ...dead, generation: 1 },{ ...dead, session: 2 },
          { ...dead, container: "unknown" },{ ...dead, native: "unknown", launchSettled: true },
          { ...dead, native: "alive", launchSettled: true }).forall(x => verify(p,"absent",x) == p) and
        Set(true,false).forall(b => verify(p,"absent",{ ...dead, launchSettled: b }).replacementDead)),
      Set(ready,admitted,advanceOp(resumed,"exactAck")).forall(p => {
        val r = viaOp(p,["finishCrash","restart"])
        val done = advanceOp(r,"finish")
        p.phase == "ready" and r == p and done.results == 1 and viaOp(done,["finish","restart","finish"]) == done
      }),
    }
  }))
  run authorityTest = startOp("pair").expect({
    val s = original("pair")
    val phases = pendingOps("pair").union(Set(s,advanceOp(s,"observeTool"),viaOp(s,["auto","cleared","absent"])))
    phases.forall(p => {
      val room = advanceOp(p,"promote")
      val back = advanceOp(room,"restore")
      room.detached and room.liveKind == "room" and back.detached and back.liveKind == p.scope and
        Set(room,back,advanceOp(p,"restore"),advanceOp(p,"replace")).forall(q =>
          q.results == 0 and not(authorized(q)) and actionFor(advanceOp(q,"delay")) == "" and
          viaOp(q,positive) == q and finish(q,true) == q)
    })
  })
  run oneShotTest = startMail("room").expect(scopes.forall(k =>
    Set("user","attention").forall(by => oneShot(k,by)) and bounded(k) and attention(k) and
    changes.forall(e => exactScope(k,e))))

  run infrastructureReplayTest = sample("helper").then(sample("helperAlias")).then(sample("helperArgs"))
    .then(sample("configuredChild")).then(sample("pluginChild")).then(sample("pluginDisabled"))
    .then(sample("brokerPath")).then(sample("foreignChild")).then(sample("reusedPid"))
    .then(sample("mixed")).then(sample("active")).then(sample("childStarts")).then(sample("childStops"))
    .then(sample("noHistory")).then(sample("noCensus"))
  run holderDrainReplayTest = drainFrame("inside").then(drainFrame("insideOrphan"))
    .then(drainFrame("activeGroup")).then(drainFrame("orphanGroup")).then(drainFrame("outside"))
    .then(drainFrame("unknown")).then(drainFrame("expired")).then(drainFrame("cleared"))
    .expect(operation.stops == 1 and operation.launches == 1)
  run originalLeaseReplayTest = startOp("pair").then(op("midRevoke")).then(op("lastRevoke")).then(op("stableLease"))
    .expect(operation.stops == 1)
  run nextLeaseReplayTest = startOp("room").then(op("midRevoke")).then(op("afterClose"))
    .expect(operation.stops == 1)
  run staleObserverReplayTest = startOp("pair").then(op("promoteDuringRead"))
    .expect(operation.detached and operation.stops == 0 and
      not(canReadQueue(original("pair"),operation,"closed","original")))
    .then(op("freshObserver")).expect(operation.scope == "room" and not(operation.detached) and
      operation.stops == 1 and not(canReadQueue(original("pair"),operation,"unsubmitted","original")))
  run descendantsReplayTest = startOp("room").then(op("lateTool")).then(op("observeTool"))
    .then(op("staleConsent")).then(op("consentRotated")).then(op("firstGone")).then(op("before"))
    .then(op("restart")).then(op("middleAlive")).then(op("ms")).then(op("patrol")).then(op("cleared"))
    .then(op("matched")).then(op("exactAck")).then(op("finishCrash")).then(op("restart"))
    .then(op("finish")).then(op("restart")).then(op("finish"))
  run censusReplayTest = startOp("pair").then(op("midWork")).then(op("midProfile")).then(op("missingCensus"))
    .then(op("approveCensus")).then(op("delay")).then(op("restart")).then(op("missingCensus")).then(op("auto"))
  run queuedConsentReplayTest = startOp("room").then(op("observeTool")).then(op("midCensus"))
    .then(op("before")).then(op("restart")).then(op("missingCensus")).then(op("ms"))
    .then(op("observeTool")).then(op("missingCensus")).then(op("observeTool")).then(op("observeTool"))
  run lapsedConsentReplayTest = startOp("pair").then(op("observeTool")).then(op("lastCensus"))
    .then(op("restart")).then(op("endWait")).then(op("missingCensus"))
  run ordinaryFirstReplayTest = startOp("pair").then(op("observeTool")).then(op("ordinaryGap"))
    .then(op("approveOrdinaryGap")).then(op("before")).then(op("missingCensus")).then(op("restart"))
    .then(op("observeTool")).then(op("expireAtSignal"))
  run censusSignalReplayTest = startOp("room").then(op("observeTool")).then(op("approveCensus"))
    .then(op("restart")).then(op("observeTool")).then(op("almostExpired")).then(op("expireAtSignal"))
  run changedScopeReplayTest = startOp("pair").then(op("observeTool")).then(op("approveCensus"))
    .then(op("observeTool")).then(op("partialRole")).then(op("restart")).then(op("observeTool"))
  run revertedClockReplayTest = startOp("room").then(op("observeTool")).then(op("approveCensus"))
    .then(op("delay")).then(op("delay")).then(op("delay")).then(op("rewind")).then(op("missingCensus"))
  run changedConsentReplayTest = startOp("room").then(op("observeTool")).then(op("approveCensus"))
    .then(op("delay")).then(op("changedJob")).then(op("observeTool")).then(op("observeTool"))
  run uncertainReplayTest = startOp("pair").then(op("auto")).then(op("unknownOld")).then(op("before"))
    .then(op("restart")).then(op("ms")).then(op("unknownOld")).then(op("unknownOwner"))
    .then(op("cleared")).then(op("delay")).then(op("restart")).then(op("wrongGeneration"))
    .then(op("matched")).then(op("wrongAck")).then(op("delay")).then(op("restart")).then(op("exactAck"))
    .then(op("missingAck")).then(op("subscribed")).then(op("finish"))
  run handbackReplayTest = startOp("room").then(op("auto")).then(op("cleared")).then(op("restart"))
    .then(op("unknownLaunch")).then(op("absent")).then(op("patrol")).then(op("thirdGeneration")).then(op("finish"))
  run newGenerationReplayTest = startOp("room").then(op("auto")).then(op("cleared")).then(op("matched"))
    .then(op("restart")).then(op("missingAck")).then(op("thirdGeneration")).then(op("absent"))
    .then(op("subscribed")).then(op("thirdGeneration")).then(op("finish"))
  run detachedReplayTest = startOp("pair").then(op("auto")).then(op("cleared")).then(op("matched"))
    .then(op("exactAck")).then(op("finishCrash")).then(op("promote")).then(op("finish"))
    .then(op("restore")).then(op("restart")).then(op("finish"))
  run pairReplayTest = startMail("pair").then(send("user")).then(send("status")).then(send("modRead"))
    .then(send("restart")).then(send("reload")).then(send("admit")).then(send("admit")).then(send("toast"))
    .then(send("reload")).then(send("restart")).then(send("user")).then(send("admit")).then(send("toast"))
  run roomReplayTest = startMail("room").then(send("attention")).then(send("second")).then(send("unrelated"))
    .then(send("disabled")).then(send("staleRecipient")).then(send("oldModRead")).then(send("claimFirst")).then(send("claimFirst"))
    .then(send("toast")).then(send("restart")).then(send("reload")).then(send("admit")).then(send("toast"))
    .then(send("resolved"))
  run lostReplayTest = startMail("room").then(send("attention")).then(send("rollback"))
    .then(send("admit")).then(send("lostReply")).then(send("restart")).then(send("reload"))
    .then(send("admit")).then(send("toast")).then(send("delay")).then(send("resolved"))
  run attentionReplayTest = startMail("room").then(send("attention")).then(send("claimFirst"))
    .then(send("secondAttention")).then(send("resolved")).then(send("toast")).then(send("oldClaim"))
    .then(send("claimSecond")).then(send("toast")).then(send("resolvedSecond"))
  run legacyModReplayTest = startMail("pair").then(send("user")).then(send("oldModRead"))
    .then(send("mcp")).then(send("oldClaim")).then(send("claimFirst")).then(send("toast")).then(send("reload"))
    .then(send("oldClaim"))
  run delayedReplayTest = startMail("room").then(send("user")).then(send("admit")).then(send("delay"))
    .then(send("patrol")).then(send("rewind")).then(send("delay")).then(send("toast"))
  run expiryReplayTest = startMail("pair").then(send("legacy")).then(send("restart"))
    .then(send("second")).then(send("before")).then(send("patrol")).then(send("ms"))
    .then(send("status")).then(send("patrol")).then(send("rewind")).then(send("admit"))
  run promotionReplayTest = startMail("pair").then(send("user")).then(send("promote"))
    .then(send("admit")).then(send("second")).then(send("admit")).then(send("replace")).then(send("toast"))
  run rejoinReplayTest = startMail("room").then(send("user")).then(send("leave")).then(send("rejoin"))
    .then(send("admit")).then(send("second")).then(send("session")).then(send("reload")).then(send("admit"))
  run quietReplayTest = startMail("pair").then(send("auto")).then(send("admit")).then(send("toast"))
  run unrelatedReplayTest = startMail("room").then(send("otherRecipient")).then(send("claimFirst")).then(send("toast"))
}
