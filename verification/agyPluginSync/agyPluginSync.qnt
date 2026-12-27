



module agyPluginSync {
  pure val quiet = 300000
  pure val inspectionInterval = 240000
  type Sync = {
    platform: str, directory: str, listed: bool, pluginEnabled: bool, managed: bool,
    cli: bool, envMatches: bool, busy: str, runtime: bool, host: bool,
    pendingSetup: bool, disabled: bool, build: int, broker: int, version: int, installed: bool, attempted: bool,
    since: int, cache: int, stage: str, ticket: int, now: int, due: int, delay: int,
    writes: int, removals: int, viewer: str, hasAgy: bool, failures: int, repair: bool
  }
  pure def initial(platform: str): Sync = {
    platform: platform, directory: "owned", listed: true, pluginEnabled: true, managed: true,
    cli: true, envMatches: true, busy: "", runtime: true, host: true,
    pendingSetup: false, disabled: false, build: 0, broker: 1, version: 0, installed: true, attempted: false,
    since: -1, cache: 0, stage: "", ticket: 0, now: 0, due: 0, delay: 15000,
    writes: 0, removals: 0, viewer: "room", hasAgy: true, failures: 0, repair: false
  }
  pure val win = initial("win32")
  pure val fresh = { ...win, managed: false, directory: "empty", listed: false, installed: false }
  pure val platforms = Set("win32","drvfs","linux","darwin")
  pure val views = Set("room","global","pair","unpaired")
  pure val locks = Set("rootSharing","childSharing","accessDenied","drvfsBusy","unknownError")
  pure val unsafe = Set("foreign","symlink","extraFiles","otherMarker","listedElsewhere")
  pure def owned(s: Sync): bool =
    s.envMatches and (Set("owned","current","incomplete").contains(s.directory) or
    not(s.listed) and Set("absent","empty").contains(s.directory))
  pure def current(s: Sync): bool =
    s.build == s.broker and s.managed and s.host and not(s.disabled) and s.since >= 0
  pure def visible(s: Sync): bool =
    current(s) and s.hasAgy and s.now-s.since >= quiet
  pure def applies(s: Sync): bool =
    current(s) and s.runtime and s.version == s.ticket and not(s.pendingSetup)


  pure def removed(s: Sync): bool = s.installed and not(s.listed)
  pure def needsReceipt(s: Sync): bool = s.attempted and not(s.installed) and s.stage != "marked"
  pure def ambiguous(s: Sync): bool = needsReceipt(s) and not(s.listed)
  pure def userStep(s: Sync): str =
    if (not(current(s) and s.hasAgy)) ""
    else if (ambiguous(s)) "checkPlugin"
    else if (s.failures >= 3 and owned(s)) "manual" else ""
  pure def reset(s: Sync): Sync = { ...s, stage: "", ticket: 0, due: s.now, delay: 15000 }

  pure def unwritten(s: Sync): Sync =
    if (s.stage == "marked" and s.version == s.ticket) { ...s, attempted: false } else s
  pure def backoff(s: Sync): Sync =
    { ...unwritten(s), stage: "", ticket: 0, due: s.now+s.delay, delay: if (s.delay < 150000) s.delay*2 else quiet }
  pure def complete(s: Sync): Sync =

    reset({ ...s, build: 0, since: -1, cache: 0, installed: s.managed, attempted: false, failures: 0, repair: false })
  pure def defer(s: Sync, build: int): Sync =
    if (s.disabled or not(s.host and owned(s))) s
    else if (not(s.cli) or s.busy == "accessDenied")
      (if (s.since < 0) s else { ...s, version: s.version+1, build: build })
    else {
      val legacy = s.managed and s.since < 0 and not(s.installed)
      val unlisted = not(s.listed) and Set("owned","current","incomplete").contains(s.directory)
      { ...s, version: s.version+1, build: build, since: if (s.since < 0) s.now else s.since,
        directory: if (s.directory == "current" and build != s.build) "owned" else s.directory,
        managed: true, failures: 0, installed: s.installed or s.listed,
        attempted: (s.attempted or legacy) and not(s.listed),
        repair: unlisted and not(s.installed or s.attempted) and (not(s.managed) or s.repair) }
    }

  pure def tick(s: Sync): Sync =
    if (s.stage != "" or s.now < s.due) s
    else if (not(current(s))) { ...s, cache: 0, due: s.now+15000 }

    else if (s.failures >= 3 or needsReceipt(s)) {
      val verified = s.runtime and s.cli and owned(s) and not(s.pendingSetup)
      if (verified and (removed(s) or s.listed and (s.directory == "current" or not(s.pluginEnabled)))) complete(s)
      else if (verified and s.listed and s.failures < 3) { ...s, installed: true, attempted: false, due: s.now+15000 }
      else { ...s, cache: 0, due: s.now+inspectionInterval }
    }
    else if (s.pendingSetup or not(s.runtime)) backoff({ ...s, cache: s.version })
    else { ...s, cache: s.version, stage: "inspect", ticket: s.version }
  pure def pulse(s: Sync): Sync =
    if (s.stage == "") tick(s)
    else if (not(applies(s))) reset({ ...unwritten(s), cache: 0 })
    else if (s.busy == "unknownError" and owned(s) and Set("inspect","install","marked").contains(s.stage))
      backoff({ ...s, failures: s.failures+1 })
    else if (s.stage == "inspect")
      (if (s.busy != "") backoff(s) else { ...s, stage: "lock" })
    else if (s.stage == "lock") { ...s, stage: "preflight" }
    else if (not(s.cli and owned(s)) or s.busy != "") backoff(s)
    else if (removed(s)) complete(s)

    else if (s.stage == "marked" and s.listed) backoff({ ...s, installed: true })
    else if (not(s.listed or s.repair) and Set("owned","current","incomplete").contains(s.directory))
      (if (s.stage == "marked") backoff(s) else backoff({ ...s, attempted: true }))
    else if (s.repair and s.listed and (not(s.pluginEnabled) or s.directory != "incomplete")) complete(s)
    else if (ambiguous(s)) backoff(s)
    else if (s.stage == "preflight")
      { ...s, stage: if (s.listed and s.directory == "current") "verify" else "install",
        installed: s.listed or s.installed, attempted: false }
    else if (s.stage == "install" and not(s.installed))
      { ...s, stage: "marked", attempted: true }
    else if (s.stage == "install" or s.stage == "marked")
      { ...s, stage: "verify", installed: true, attempted: false, listed: true, directory: "current", writes: s.writes+1 }
    else if (s.stage == "verify" and s.listed and s.directory == "current") complete(s)
    else backoff(s)
  pure def uninstall(s: Sync): Sync =
    if (not(s.managed and owned(s)) or s.busy != "" or s.pendingSetup) s
    else complete({ ...s, version: s.version+1, directory: "absent", managed: false, listed: false,
      removals: s.removals + (if (s.directory == "absent") 0 else 1) })
  pure val times = Map("ms" -> 1,"before" -> 299999,"quiet" -> quiet,"clockBack" -> 0)
  pure val cuts = Set("handoff","restart","reboot")
  pure val events = cuts.union(locks).union(views).union(unsafe).union(times.keys()).union(Set(
    "defer","newBuild","newBroker","pulse","poll","due","setup","finishSetup","disable","disableHost","enable",
    "userUninstall","userEmpty","unlist","disablePlugin","free","cliGone","cliBack","wrongEnv","correctEnv",
    "runtimeGone","runtimeBack","uninstall","withoutAgy","withAgy","status","moveBusy","validateFailed","lostAck","listedAgain",
    "incomplete","repair","cleanFailure"))
  pure def advance(s: Sync, e: str): Sync =
    if (times.keys().contains(e)) { ...s, now: s.now+times.get(e) }
    else if (e == "due" and s.due > s.now) { ...s, now: s.due }
    else if (e == "defer") defer(s,1)
    else if (e == "incomplete" and s.listed and owned(s)) { ...s, directory: "incomplete" }

    else if (e == "repair" and s.build == 0 and s.managed and s.listed and s.pluginEnabled and
      s.directory == "incomplete" and s.cli and s.runtime and s.host and s.envMatches and not(s.disabled or s.pendingSetup))
      { ...defer(s,s.broker), repair: true }
    else if (e == "newBuild") defer(s,2)
    else if (e == "newBroker" or cuts.contains(e)) reset({ ...s, broker: if (e == "newBroker") 2 else s.broker, cache: 0 })
    else if (e == "pulse") pulse(s)
    else if (e == "poll") tick(s)
    else if (e == "uninstall") uninstall(s)
    else if (e == "setup" or e == "finishSetup") { ...s, pendingSetup: e == "setup" }
    else if (e == "disable") { ...s, disabled: true }
    else if (e == "disableHost") { ...s, host: false }
    else if (e == "enable") { ...s, host: true, disabled: false }
    else if (e == "userUninstall" or e == "userEmpty")
      { ...s, directory: if (e == "userEmpty") "empty" else "absent", listed: false }
    else if (e == "unlist") { ...s, listed: false }
    else if (e == "listedAgain" and owned(s) and (s.attempted or s.repair or s.failures >= 3))
      { ...s, listed: true, directory: "current" }

    else if (e == "lostAck" and s.stage == "marked" and applies(s) and s.cli and owned(s) and s.busy == "")
      reset({ ...s, listed: true, directory: "current", writes: s.writes+1 })
    else if (e == "disablePlugin") { ...s, pluginEnabled: false }
    else if (e == "free" or locks.contains(e)) { ...s, busy: if (e == "free") "" else e }
    else if (unsafe.contains(e)) { ...s, directory: e }
    else if (e == "cliGone" or e == "cliBack") { ...s, cli: e == "cliBack" }
    else if (e == "correctEnv" or e == "wrongEnv") { ...s, envMatches: e == "correctEnv" }
    else if (e == "runtimeGone" or e == "runtimeBack") { ...s, runtime: e == "runtimeBack" }
    else if (e == "withoutAgy" or e == "withAgy") { ...s, hasAgy: e == "withAgy" }
    else if (views.contains(e)) { ...s, viewer: e }

    else if (e == "moveBusy" and applies(s) and (s.stage == "install" or s.stage == "marked"))
      backoff({ ...s, busy: "childSharing" })
    else if (e == "cleanFailure" and applies(s) and owned(s) and s.cli and s.busy == "" and
      (s.stage == "marked" and not(s.listed) and (Set("absent","empty").contains(s.directory) or
        s.repair and Set("owned","incomplete").contains(s.directory)) or
       s.stage == "install" and s.installed and s.listed))
      backoff({ ...s, failures: s.failures+1 })
    else if (e == "validateFailed" and s.stage == "preflight") backoff(s)
    else s
  pure def path(s: Sync, es: List[str]): Sync = es.foldl(s,(a,e) => advance(a,e))
  pure def flush(s: Sync): Sync = 1.to(7).fold(advance(s,"due"),(a,_) => pulse(a))
  pure def rank(s: Sync): int =
    if (s.build == 0) 0 else if (s.stage == "verify") 1 else if (s.stage == "marked") 2
    else if (s.stage == "install") 3 else if (s.stage == "preflight") 4 else if (s.stage == "lock") 5
    else if (s.stage == "inspect") 6 else if (s.due > s.now) 8 else 7
  pure def progress(s: Sync): bool = {
    val successors = Set("pulse","poll","due").map(e => advance(s,e)).exclude(Set(s))
    s.build == 0 or (successors.size() > 0 and successors.forall(t => rank(t) < rank(s)))
  }
  pure def legal(s: Sync,e: str): bool = {
    val t = advance(s,e)
    and {
      (s.since >= 0 and t.since >= 0) implies t.since == s.since,
      (t.writes > s.writes) implies ((s.stage == "install" and s.installed or s.stage == "marked" and s.attempted)
        and Set("pulse","lostAck").contains(e) and s.busy == "" and
        s.cli and owned(s) and applies(s) and not(removed(s))),
      (ambiguous(s) and e != "uninstall") implies (t.writes == s.writes and t.since == s.since),
      (t.removals > s.removals) implies (e == "uninstall" and s.managed and owned(s) and s.busy == ""),
      (s.since >= 0 and t.since < 0 and e != "uninstall") implies
        (applies(s) and (removed(s) or s.stage == "verify" and s.directory == "current" and s.listed
          or s.repair and s.listed and (not(s.pluginEnabled) or s.directory != "incomplete"))
          or (s.failures >= 3 or needsReceipt(s)) and current(s) and s.cli and s.runtime and owned(s) and not(s.pendingSetup)
            and (removed(s) or s.listed and (s.directory == "current" or not(s.pluginEnabled)))),
      (not(s.pluginEnabled)) implies not(t.pluginEnabled),
      (not(owned(s)) or s.busy != "") implies (t.writes == s.writes and t.removals == s.removals),
      (s.stage != "" and e == "poll" or e == "status") implies s == t,
      visible(t) implies (t.now-t.since >= quiet and t.hasAgy and t.host),
    }
  }

  pure val deferred = advance(win,"defer")
  pure val stages = 0.to(5).map(n => 1.to(n).fold(deferred,(s,_) => pulse(s)))
  type View = {
    build: int, since: int, visible: bool, directory: str, managed: bool, enabled: bool,
    stage: str, writes: int, removals: int, userStep: str
  }
  pure def project(s: Sync): View = {
    build: s.build, since: s.since, visible: visible(s), directory: s.directory, managed: s.managed,
    enabled: s.pluginEnabled, stage: s.stage, writes: s.writes, removals: s.removals, userStep: userStep(s)
  }
  var book: Sync
  var state: View
  var event: str
  action init(s: Sync, label: str): bool = all { book' = s, state' = project(s), event' = label }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }
  run boundaryTest = init(win,"win32").expect(stages.forall(s => events.forall(e => legal(s,e))) and
    stages.forall(s => unsafe.union(locks).union(Set("wrongEnv","setup","newBuild","runtimeGone","disableHost","disable"))
      .forall(e => {
        val interrupted = advance(s,e)
        val t = flush(interrupted)
        t.writes == s.writes and t.since == s.since and legal(interrupted,"pulse")
      })))
  run convergenceTest = init(win,"win32").expect(stages.forall(s => progress(s) and flush(s).build == 0) and
    platforms.forall(os => locks.forall(lock => cuts.union(Set("status")).forall(c => {
      val wait = path(initial(os),["defer","poll",lock,"pulse","setup","due","poll","finishSetup",c,"disablePlugin"])
      val t = flush(advance(wait,"free"))
      wait.writes == 0 and wait.since == 0 and t.build == 0 and t.writes == 1 and not(t.pluginEnabled)
    }))))
  run userUninstallTest = init(win,"win32").expect(stages.forall(s =>
    Set("userUninstall","userEmpty","unlist").forall(e => {
      val t = flush(advance(s,e))
      val upgrade = flush(path(t,["newBuild","newBroker"]))
      val afterSuccess = flush(path(flush(s),[e,"newBuild","newBroker"]))
      t.writes == s.writes and t.build == 0 and not(t.listed) and
        upgrade.writes == s.writes and upgrade.build == 0 and not(upgrade.listed) and
        afterSuccess.writes == 1 and afterSuccess.build == 0 and not(afterSuccess.listed)
    })))
  pure val prepared = path(fresh,["defer","poll","pulse","pulse","pulse"])
  pure val marked = pulse(prepared)
  pure def failedAttempt(s: Sync): Sync =
    path(s,["due","poll","pulse","pulse","pulse","pulse","cleanFailure"])
  run observationTest = init(fresh,"fresh").expect({
    val unknown = path(marked,["restart","poll"])
    val residue = { ...fresh, directory: "owned" }
    val legacy = flush(defer({ ...fresh, managed: true },1))
    val residualFailure = failedAttempt(defer(residue,1))
    val lateResidue = flush({ ...marked, directory: "owned" })
    val blocked = 1.to(3).fold(advance(residue,"defer"),(s,_) =>
      path(s,["due","poll","unknownError","pulse","restart"]))
    and {
      unknown.stage == "", unknown.due == unknown.now+inspectionInterval, tick(unknown) == unknown,
      legacy.writes == 0, userStep(legacy) == "checkPlugin",
      residualFailure.failures == 1, not(residualFailure.attempted), flush(residualFailure).writes == 1,
      lateResidue.writes == 0, flush(lateResidue).writes == 0,
      unsafe.union(Set("wrongEnv")).forall(e => path(deferred,[e,"unknownError","poll","pulse"]).failures == 0),
      flush(advance(residue,"defer")).writes == 1,
      blocked.failures == 3, userStep(blocked) == "manual", flush(advance(blocked,"free")).writes == 0,
      flush(path(blocked,["cliGone","newBuild","newBroker","cliBack","free"])).writes == 0,
      Set(prepared,marked).forall(s => {
        val third = path({ ...s, failures: 2 },["unknownError","pulse","free","restart"])
        third.failures == 3 and not(third.attempted) and flush(third).writes == 0
      }),
      flush(path(blocked,["free","defer"])).writes == 1,
      flush(path(unknown,["listedAgain","incomplete"])).installed,
    }
  })
  run retryLimitTest = init(fresh,"fresh").expect({
    val first = failedAttempt(defer(fresh,1))
    val second = failedAttempt(advance(first,"restart"))
    val third = failedAttempt(advance(second,"handoff"))
    val stopped = flush(advance(third,"reboot"))
    val incomplete = advance(win,"incomplete")
    val repair = advance(incomplete,"repair")
    val damaged = 1.to(3).fold(repair,(s,_) => path(s,["due","poll","pulse","pulse","pulse","cleanFailure"]))
    and {
      first.failures == 1, not(first.attempted), second.failures == 2, flush(second).writes == 1,
      stopped.writes == 0, stopped.since == 0, userStep(stopped) == "manual",
      flush(advance(stopped,"defer")).writes == 1,
      flush(repair).writes == 1, flush(damaged).writes == 0, userStep(damaged) == "manual",
      advance(win,"repair") == win, advance(advance(marked,"cliGone"),"cleanFailure").failures == 0,
      flush(advance(repair,"listedAgain")).writes == 0, flush(advance(repair,"disablePlugin")).writes == 0,
      flush(path(damaged,["listedAgain","restart"])).build == 0,
      flush(path(damaged,["userUninstall","restart"])).build == 0,
      flush(path(damaged,["disablePlugin","restart"])).build == 0,
      path(marked,["lostAck","userUninstall","cleanFailure"]).attempted,
      Set("userUninstall","unlist","disablePlugin","foreign","setup").forall(e =>
        flush(path(incomplete,[e,"repair"])).writes == 0),
      advance(advance(marked,"handoff"),"cleanFailure").attempted,
    }
  })
  run firstInstallTest = init(fresh,"fresh").expect({
    val blocked = advance(marked,"moveBusy")
    val installedByUser = path(marked,["listedAgain","pulse"])
    val removedByUser = flush(path(installedByUser,["userUninstall","restart"]))
    and {
      installedByUser.installed, not(installedByUser.attempted), installedByUser.writes == 0,
      removedByUser.build == 0, removedByUser.writes == 0,
      prepared.stage == "install", not(prepared.installed), marked.stage == "marked",
      marked.attempted, not(marked.installed or marked.listed), marked.writes == 0, progress(marked),
      not(blocked.attempted), flush(advance(blocked,"free")).writes == 1,
      locks.union(Set("cliGone","setup","runtimeGone","disable","disableHost","wrongEnv")).forall(e => {
        val refused = pulse(advance(marked,e))
        val retry = path(refused,["free","cliBack","finishSetup","runtimeBack","enable","correctEnv"])
        not(refused.attempted) and refused.writes == 0 and flush(retry).writes == 1
      }),
      pulse(advance(marked,"newBuild")).attempted,
      cuts.forall(c => {
        val uncertain = flush(advance(marked,c))
        uncertain.writes == 0 and uncertain.build == 1 and userStep(uncertain) == "checkPlugin" and
          flush(advance(prepared,c)).writes == 1 and flush(advance(pulse(marked),c)).writes == 1
      }),
      events.forall(e => legal(marked,e) and legal(blocked,e)),
    }
  })
  run uncertainTest = init(fresh,"fresh").expect(cuts.forall(c => {
    val absent = flush(advance(marked,c))
    val unknown = flush(path(marked,["lostAck","userUninstall",c]))
    val confirmed = flush(path(marked,["pulse","userUninstall",c]))
    and {
      absent.writes == 0, unknown.writes == 1, confirmed.writes == 1, confirmed.build == 0, userStep(confirmed) == "",
      Set(absent,unknown).forall(s => {
        val still = flush(path(s,["quiet","defer",c]))
        val restored = flush(advance(still,"listedAgain"))
        val removed = advance(still,"uninstall")
        and {
          events.forall(e => legal(s,e)), still.since == marked.since, visible(still), userStep(still) == "checkPlugin",
          still.writes == s.writes, restored.build == 0, restored.writes == s.writes, userStep(restored) == "",
          removed.build == 0, not(removed.managed), userStep(removed) == "",
        }
      }),
    }
  }))
  run freshUninstallTest = init(fresh,"fresh").expect(cuts.forall(c =>
    Set("userUninstall","userEmpty","unlist").forall(e => {
      val applied = pulse(marked)
      val early = flush(path(applied,[e,c]))
      val late = flush(path(applied,[c,e]))
      applied.stage == "verify" and applied.writes == 1 and
        Set(early,late).forall(s => s.build == 0 and not(s.listed) and s.writes == 1)
    })))
  run cleanupTest = init(win,"win32").expect(platforms.forall(os => {
    val empty = path(initial(os),["userEmpty","cliGone","childSharing","uninstall"])
    val t = path(empty,["free","uninstall"])
    empty.managed and empty.directory == "empty" and t.directory == "absent" and not(t.managed) and
      unsafe.union(Set("wrongEnv")).forall(e => path(empty,[e,"free","uninstall"]).removals == 0)
  }))
  run visibilityTest = init(win,"win32").expect(views.forall(v => {
    val held = path(deferred,[v,"before","newBuild","newBroker"])
    val t = advance(held,"ms")
    not(visible(held)) and visible(t) and not(visible(advance(t,"withoutAgy"))) and
      not(visible(advance(t,"disableHost"))) and not(visible(advance(t,"disable")))
  }))
  run sameBuildTest = init(win,"win32").expect(stages.forall(s => {
    val changed = advance(s,"defer")
    val t = if (s.stage == "") changed else pulse(changed)
    t.version != s.version and t.since == s.since and t.writes == s.writes and flush(t).writes == 1
  }))

  run counterexampleTest = init(win,"win32").expect({
    val lost = { ...path(deferred,["setup","finishSetup"]), cache: 0 }
    val empty = path(win,["userEmpty","cliGone"])
    lost.cache == 0 and lost.build == 1 and flush(lost).writes == 1 and
      not(empty.cli) and not(empty.listed) and uninstall(empty).removals == 1
  })
  run userInstallReplayTest = init(fresh,"fresh").then(take("defer")).then(take("poll"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("pulse"))
    .expect(state.stage == "marked").then(take("listedAgain")).then(take("pulse"))
    .expect(state.stage == "" and state.writes == 0 and state.directory == "current")
  run sameBuildReplayTest = init(win,"win32").then(take("poll")).then(take("defer")).then(take("due"))
    .then(take("poll")).then(take("pulse")).then(take("setup")).then(take("pulse"))
    .then(take("finishSetup")).then(take("due")).then(take("poll")).then(take("pulse")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).expect(state.build == 0 and state.writes == 1)
  run busyReplayTest = init(win,"win32").then(take("childSharing")).then(take("defer")).then(take("poll"))
    .then(take("pulse")).then(take("before")).then(take("defer")).then(take("unpaired"))
    .expect(not(state.visible)).then(take("ms")).expect(state.visible).then(take("global")).then(take("withoutAgy"))
    .expect(not(state.visible)).then(take("withAgy")).then(take("free")).then(take("restart"))
    .then(take("poll")).then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("pulse"))
    .then(take("pulse")).expect(state.writes == 1 and state.since == -1)
  run drvfsReplayTest = init(initial("drvfs"),"drvfs").then(take("defer")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("moveBusy")).then(take("disablePlugin")).then(take("free"))
    .then(take("due")).then(take("poll")).then(take("pulse")).then(take("pulse")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).expect(state.writes == 1 and not(state.enabled) and state.build == 0)
  run foreignReplayTest = init(win,"win32").then(take("defer")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("foreign")).then(take("pulse")).then(take("uninstall"))
    .expect(state.writes == 0 and state.removals == 0 and state.build == 1)
  run removalReplayTest = init(win,"win32").then(take("defer")).then(take("poll")).then(take("userUninstall"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).expect(state.build == 0 and state.writes == 0)
  run missingReplayTest = init(win,"win32").then(take("userEmpty")).then(take("cliGone")).then(take("wrongEnv"))
    .then(take("uninstall")).then(take("correctEnv")).then(take("rootSharing")).then(take("uninstall"))
    .expect(state.managed).then(take("free")).then(take("uninstall")).expect(not(state.managed) and state.directory == "absent")
  run freshReplayTest = init(fresh,"fresh").then(take("defer")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("pulse"))
    .expect(state.writes == 1 and state.build == 0)
  run cleanFailureReplayTest = init(fresh,"fresh").then(take("defer")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("cleanFailure"))
    .expect(state.userStep == "" and state.writes == 0).then(take("restart"))
    .then(take("poll")).then(take("pulse")).then(take("pulse")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).expect(state.writes == 1 and state.build == 0)
  run retryLimitReplayTest = init(fresh,"fresh").then(take("defer")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("cleanFailure")).then(take("restart"))
    .then(take("poll")).then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("pulse"))
    .then(take("cleanFailure")).then(take("handoff")).then(take("poll")).then(take("pulse")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("cleanFailure")).then(take("restart")).then(take("poll"))
    .expect(state.userStep == "manual" and state.writes == 0)
  run firstCutReplayTest = init(fresh,"fresh").then(take("defer")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).expect(state.stage == "marked" and state.writes == 0)
    .then(take("handoff")).then(take("poll")).then(take("poll"))
    .then(take("quiet")).expect(state.build == 1 and state.writes == 0 and state.visible and state.userStep == "checkPlugin")
    .then(take("listedAgain")).then(take("poll")).expect(state.build == 0 and state.userStep == "" and state.writes == 0)
  run lostAckReplayTest = init(fresh,"fresh").then(take("defer")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("lostAck")).then(take("userUninstall"))
    .then(take("restart")).then(take("quiet")).then(take("poll"))
    .expect(state.writes == 1 and state.since == 0 and state.userStep == "checkPlugin")
    .then(take("uninstall")).expect(state.userStep == "" and state.build == 0)
  run firstBusyReplayTest = init(fresh,"fresh").then(take("defer")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).expect(state.stage == "marked")
    .then(take("childSharing")).then(take("pulse")).then(take("free")).then(take("due")).then(take("poll"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("pulse"))
    .then(take("pulse")).expect(state.build == 0 and state.writes == 1)
  run freshRemovalReplayTest = init(fresh,"fresh").then(take("defer")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("pulse")).expect(state.stage == "verify")
    .then(take("userUninstall")).then(take("restart")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).expect(state.writes == 1 and state.build == 0 and state.directory == "absent")
  run raceReplayTest = init(win,"win32").then(take("defer")).then(take("poll")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).then(take("newBuild")).then(take("pulse"))
    .expect(state.build == 2).then(take("newBroker")).then(take("poll")).then(take("pulse")).then(take("pulse"))
    .then(take("pulse")).then(take("pulse")).then(take("pulse")).expect(state.build == 0 and state.writes == 2)
}
