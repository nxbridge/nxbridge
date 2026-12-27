




module agyOpening {
  type Record = { generation: int, phase: str, process: bool, sid: str, used: bool, recreated: bool,
    foreground: bool, sameRoot: bool }
  pure val absent = { generation: 0, phase: "", process: false, sid: "", used: false, recreated: false,
    foreground: false, sameRoot: true }
  pure val previous = { ...absent, generation: 1, phase: "opening", process: true }
  pure val original = { ...previous, generation: 2, phase: "held", sid: "original" }
  pure val window = { ...original, foreground: true, phase: "closed" }
  pure val exhausted = { ...previous, phase: "held", used: true }
  pure def closed(r: Record): bool = r.phase == "" or r.phase == "closed"






  type Launch = { saved: str, current: str, plain: str, options: bool, candidate: str,
    resolved: str, image: str, priorImage: str, entry: str, plugin: bool }
  pure val direct = { saved: "old", current: "old", plain: "old", options: false, candidate: "",
    resolved: "", image: "native", priorImage: "", entry: "binary", plugin: false }
  pure val wrapper = { ...direct, current: "old+image", entry: "custom" }
  pure val inlineAcp = { ...direct, image: "", entry: "custom" }
  pure val needsPlugin = { ...inlineAcp, plugin: true }
  pure val changed = { ...direct, current: "new", plain: "new" }
  pure val changedImage = { ...wrapper, saved: "old+image0" }
  pure val configured = { ...wrapper, current: "old+image+options", options: true }
  pure val linked = { ...direct, entry: "path", saved: "link", candidate: "link", resolved: "native" }
  pure val changedWrapper = { ...linked, entry: "custom", current: "newWrapper+image", plain: "newWrapper" }
  pure val changedBinary = { ...linked, entry: "binary" }
  pure val newTarget = { ...linked, current: "new", plain: "new", priorImage: "native", image: "new", resolved: "new" }
  pure val changedPrefix = { ...linked, candidate: "link+prefix", current: "old+prefix", plain: "old+prefix" }
  pure val newOptions = { ...linked, current: "old+options", options: true }
  pure val foreignLink = { ...linked, resolved: "other" }
  pure val unverified = { ...linked, image: "" }
  pure def launchable(k: Launch): bool = k.image != "" or (k.entry == "custom" and not(k.plugin))


  pure def sameLaunch(k: Launch): bool =
    (k.priorImage == "" or k.priorImage == k.image) and
      (k.saved == k.current or k.image != "" and not(k.options) and (k.saved == k.plain or
         k.entry == "path" and k.candidate != "" and k.saved == k.candidate and k.resolved == k.image))

  type Slot = {
    disk: Record, history: Record, priorLocal: Record, localDead: int, sourceDead: int, fence: int,
    serial: int, op: str, gate: str, startSid: str, code: str, news: int, resumes: int,
    launch: Launch, quota: bool, oldKey: bool, retryDue: bool, permit: bool
  }
  pure def fixture(r: Record, source: Record): Slot = {
    disk: r, history: source, priorLocal: absent, localDead: 0, sourceDead: 0, fence: 0, serial: 2,
    op: "", gate: "", startSid: "", code: "", news: 0, resumes: 0,
    launch: direct, quota: false, oldKey: false, retryDue: false, permit: false
  }
  pure val fresh = fixture(absent,absent)
  pure val restore = fixture(previous,original)
  pure val retry = fixture(previous,absent)
  pure val spent = fixture(exhausted,absent)
  pure val recreate = fixture({ ...previous, phase: "retrying", recreated: true },absent)


  pure def legacy(s: Slot): Slot =
    { ...s, disk: if (s.disk == absent) absent else { ...s.disk, phase: "closed", process: false, generation: 3 },
      fence: 3, serial: 3, code: "agy_previous_unresolved",
      retryDue: s.disk.sid == "" and not(s.disk.used) and Set("opening","retrying","held").contains(s.disk.phase) }
  pure def upgrade(k: Launch): Slot =
    { ...fixture(original,absent), launch: k, quota: true, oldKey: true }
  pure def target(s: Slot): str =
    if (s.disk.sid != "") s.disk.sid else s.history.sid

  pure def released(r: Record, dead: int): bool =
    r.sameRoot and (closed(r) and not(r.foreground) or r.process and dead == r.generation)
  pure def localFree(s: Slot): bool =
    released(s.disk,s.localDead) or s.permit and s.disk.foreground and s.disk.sameRoot and
      s.disk.sid != "" and s.disk.phase == "active"
  pure def sourceFree(s: Slot): bool =
    s.disk.sid != "" or released(s.history,s.sourceDead)
  pure def eligible(s: Slot): bool =
    s.gate == "" and s.op == "" and s.fence == 0 and localFree(s) and sourceFree(s)
  pure def stop(s: Slot, code: str): Slot =
    { ...s, op: "", code: code, localDead: 0, sourceDead: 0, startSid: "", permit: false }
  pure def launchProcess(s: Slot): Slot =
    if (s.op != "" or s.gate != "" or s.quota) s
    else if (not(eligible(s))) { ...s, code: "agy_previous_unresolved" }
    else if (not(launchable(s.launch)))
      { ...s, code: if (s.launch.entry == "custom") "agy_plugin_unverified" else "agy_unavailable" }
    else if (target(s) == "" and s.disk.used)
      { ...s, code: if (s.disk.recreated) "agy_recreation_used" else "agy_empty_retry_used" }
    else {

      val local = if (s.disk.sid != "" and not(s.permit)) { ...s.disk, phase: "closed" } else s.disk
      val source = if (s.disk.sid == "" and s.history.sid != "") { ...s.history, phase: "closed" } else s.history
      { ...s, disk: local, priorLocal: local, history: source, op: "spawn",
        startSid: target(s), serial: s.serial+1, fence: s.serial+1, code: "" }
    }
  pure def identify(s: Slot): Slot = {
    val r = s.disk
    val again = s.startSid == "" and (s.retryDue or Set("opening","retrying","held").contains(r.phase))
    val candidate = { ...previous, generation: s.serial, sid: s.startSid,
      phase: if (again) "retrying" else "starting", recreated: r.recreated and again }
    if (s.op != "spawn" or s.gate != "" or s.fence != s.serial) s
    else { ...s, op: "identified", fence: 0, disk: candidate, localDead: 0, retryDue: false, permit: false }
  }
  pure def submit(s: Slot): Slot = {
    val create = s.disk.sid == ""
    if (s.op != "identified" or s.gate != "" or s.disk.generation != s.serial) s
    else { ...s, op: if (create) "new" else "resume",
      disk: { ...s.disk, phase: "opening", used: s.disk.phase == "retrying" },
      news: s.news + (if (create) 1 else 0), resumes: s.resumes + (if (create) 0 else 1) }
  }
  pure val cuts = Set("restart","handoff","reboot")
  pure val invalid = Set("leave","sessionChanged","takeover","sourceChanged","sourceRoot","wrongMember","rotate","receipt","claimed")
  pure val events = cuts.union(invalid).union(Set("dead","oldDead","unknown","alive","historyDead","historyAlive",
    "spawn","identity","identityError","closedChild","unverifiedClose","bootProof","submit","reply","register",
    "rejected","invalidParams","disconnect","rearm","quotaDue","upgrade","pidOnly","status","foregroundResume"))
  pure def advance(s: Slot, e: str): Slot = {
    val r = s.disk
    if (e == "upgrade" and s.oldKey) { ...s, quota: s.quota and sameLaunch(s.launch), oldKey: false }
    else if (e == "quotaDue") { ...s, quota: false }
    else if (cuts.contains(e)) stop(s,if (s.fence != 0) "agy_previous_unresolved" else s.code)
    else if (invalid.contains(e)) { ...s, gate: if (s.gate == "rotate") "rotate" else e, permit: false }
    else if (e == "spawn") launchProcess(s)
    else if (e == "identity") identify(s)
    else if (e == "identityError" and s.op == "spawn") { ...s, op: "closing" }
    else if (e == "unverifiedClose" and s.op == "closing") stop(s,"agy_previous_unresolved")
    else if (e == "closedChild" and s.fence != 0)
      stop({ ...s, fence: 0 },"")
    else if (e == "bootProof" and s.op == "" and s.fence != 0)
      { ...s, fence: 0, code: "" }
    else if (e == "submit") submit(s)

    else if (e == "reply" and Set("resume","new").contains(s.op) and s.gate != "rotate")
      { ...s, op: "receipt", disk: { ...r, phase: if (s.gate == "") "ready" else r.phase,
        sid: if (r.sid == "") "newSid" else r.sid, used: false, recreated: false } }
    else if (e == "register" and s.op == "receipt" and s.gate == "")
      { ...s, op: "ready", code: "" }
    else if (e == "invalidParams" and s.op == "resume" and s.gate == "")
      stop({ ...s, disk: s.priorLocal },if (sameLaunch(s.launch)) "agy_open_unverified" else "agy_session_not_found_after_reconfig")

    else if (e == "rejected" and s.op == "new" and s.gate != "rotate")
      stop({ ...s, disk: { ...r, phase: if (r.used) "held" else "closed" } },"agy_login_required")
    else if (e == "disconnect" and s.op != "")
      stop(if (s.gate != "rotate" and Set("new","resume","receipt","ready").contains(s.op))
        { ...s, disk: { ...r, phase: "held" } } else s,"agy_disconnected")
    else if (s.op != "" or s.gate != "") s
    else if (e == "foregroundResume" and r.foreground and r.sameRoot and r.sid != "" and r.phase == "active")
      { ...s, permit: true }
    else if (e == "dead" and r.process and (not(closed(r)) or r.foreground)) { ...s, localDead: r.generation }
    else if (Set("unknown","alive").contains(e)) { ...s, localDead: 0 }
    else if (e == "historyDead" and s.history.process and r.sid == "" and (not(closed(s.history)) or s.history.foreground))
      { ...s, sourceDead: s.history.generation }
    else if (e == "historyAlive") { ...s, sourceDead: 0 }
    else if (e == "rearm" and eligible(s) and target(s) == "" and r.used and not(r.recreated))
      { ...s, disk: { ...r, phase: "closed", used: false }, code: "" }
    else s
  }
  pure def path(s: Slot, es: List[str]): Slot = es.foldl(s,(a,e) => advance(a,e))
  pure def safeDisk(r: Record): bool = closed(r) or r.process
  pure def legal(s: Slot, e: str): bool = {
    val t = advance(s,e)
    val started = t.serial > s.serial
    val submitted = t.news > s.news or t.resumes > s.resumes
    and {
      safeDisk(t.disk),
      (s.disk.sid != "") implies (target(t) == s.disk.sid),
      (t.disk.sid != s.disk.sid) implies ((e == "identity" and s.startSid == s.history.sid and s.startSid != "")
        or (e == "reply" and s.op == "new" and t.disk.sid == "newSid")
        or (e == "invalidParams" and s.op == "resume" and t.disk == s.priorLocal and t.history.sid == s.disk.sid)),
      started implies (e == "spawn" and s.op == "" and s.gate == "" and s.fence == 0 and
        localFree(s) and sourceFree(s) and not(s.quota) and launchable(s.launch)),
      (s.gate == "rotate") implies (t.disk == s.disk and t.gate == "rotate"),
      (s.fence != 0 and t.fence == 0) implies Set("identity","closedChild","bootProof").contains(e),
      (s.gate != "") implies (not(started or submitted) and t.disk.generation == s.disk.generation),
      submitted implies (s.gate == "" and e == "submit" and s.op == "identified" and
        s.disk.process and s.disk.generation == s.serial and s.fence == 0),
      (t.news > s.news) implies (target(s) == "" and not(s.disk.used) and
        (t.disk.used == (s.disk.phase == "retrying"))),
      (t.resumes > s.resumes) implies (s.disk.sid != "" and s.disk.sid == s.startSid),
      (s.disk.used and target(s) == "" and not(t.disk.used)) implies
        (t.disk.sid != "" or (e == "rearm" and not(s.disk.recreated) and eligible(s))),
      (s.disk.recreated and target(s) == "" and t.disk.sid == "") implies t.disk.recreated,
      cuts.contains(e) implies (t.disk == s.disk and t.fence == s.fence and t.localDead == 0 and t.sourceDead == 0),
      Set("pidOnly","oldDead","status").contains(e) implies s == t,
    }
  }



  pure val stable = Set("dead","historyDead","closedChild","rearm","identity","submit","reply","register","quotaDue")
  pure def rank(s: Slot): int =
    if (s.op == "ready") 0 else if (s.op == "receipt") 1
    else if (Set("new","resume").contains(s.op)) 2 else if (s.op == "identified") 3
    else if (s.op == "spawn") 4
    else 5 + (if (s.quota) 1 else 0) + (if (s.fence != 0) 3 else 0) +
      (if (localFree(s)) 0 else 1) + (if (sourceFree(s)) 0 else 1) +
      (if (s.disk.used and target(s) == "") 1 else 0)
  pure def progress(s: Slot): bool = {
    val fair = if (s.op == "spawn") stable.exclude(Set("closedChild"))
      else if (eligible(s) and (not(s.disk.used) or target(s) != "")) stable.union(Set("spawn")) else stable
    val successors = fair.map(e => advance(s,e)).exclude(Set(s))
    s.op == "ready" or (successors.size() > 0 and successors.forall(t => rank(t) < rank(s)))
  }
  pure val bases = Set(fresh,restore,spent,retry,recreate,legacy(fresh),legacy(retry),legacy(recreate),legacy(spent),legacy(fixture(original,absent)),
    fixture({ ...previous, phase: "starting" },original),fixture(exhausted,original),fixture(original,absent),
    fixture(window,absent),fixture(absent,window))
  pure def stages(s: Slot): Set[Slot] = {
    val free = path(s,["closedChild","dead","historyDead","rearm"])
    val launched = advance(free,"spawn")
    val identified = advance(launched,"identity")
    val submitted = advance(identified,"submit")
    val replied = advance(submitted,"reply")
    Set(s,free,launched,identified,submitted,replied,advance(replied,"register"),advance(launched,"identityError"))
  }
  pure val samples = bases.map(s => stages(s)).flatten()
  var slot: Slot
  type View = { phase: str, process: bool, sid: str, used: bool, recreated: bool, fence: bool, news: int, resumes: int,
    code: str, quota: bool, ready: bool }
  pure def project(s: Slot): View = {
    phase: s.disk.phase, process: s.disk.process, sid: s.disk.sid, used: s.disk.used, recreated: s.disk.recreated, fence: s.fence != 0,
    news: s.news, resumes: s.resumes, code: s.code, quota: s.quota, ready: s.op == "ready"
  }
  var state: View
  var event: str
  action init(s: Slot, name: str): bool = all { slot' = s, state' = project(s), event' = name }
  action take(e: str): bool = all {
    events.contains(e), slot' = advance(slot,e), state' = project(advance(slot,e)), event' = e
  }
  action step = { nondet e = events.oneOf() take(e) }

  run boundaryTest = init(fresh,"fresh").expect(samples.forall(s => events.forall(e => legal(s,e))))
  run rotationTest = init(fresh,"fresh").expect(invalid.forall(e => {
    val sent = path(fresh,["spawn","identity","submit","rotate",e])
    events.forall(x => legal(sent,x)) and advance(sent,"reply") == sent and advance(sent,"rejected") == sent
  }))
  run foregroundTest = init(fresh,"fresh").expect(Set("closed","active").forall(phase => {
    val r = { ...window, phase: phase }
    val foreign = { ...r, sameRoot: false }
    val local = fixture(r,absent)
    val history = fixture(absent,r)
    and {
      (path(local,["foregroundResume","spawn"]).op == "spawn") == (phase == "active"),
      path(history,["foregroundResume","spawn"]).op == "",
      Set(fixture(foreign,absent),fixture(absent,foreign)).forall(s =>
        path(s,["dead","historyDead","foregroundResume","spawn"]).op == ""),
      cuts.forall(c => {
        val restored = path(history,["historyDead",c,"historyAlive","spawn"])
        restored.op == "" and path(restored,["historyDead","spawn"]).op == "spawn" and
          path(local,["dead","foregroundResume",c,"unknown","spawn"]).op == ""
      }),
    }
  }))
  run legacyBudgetTest = init(fresh,"fresh").expect(cuts.forall(c => {
    val spentRecreation = legacy(fixture({ ...exhausted, recreated: true },absent))
    val first = path(legacy(recreate),[c,"bootProof","spawn","identity","submit","disconnect","dead"])
    val again = path(first,[c,"dead","rearm","spawn","identity","submit"])
    val exhaustedState = path(spentRecreation,[c,"closedChild","rearm","spawn","identity","submit"])
    and {
      first.news == 1, first.disk.recreated, first.disk.used,
      again.news == first.news, again.code == "agy_recreation_used",
      exhaustedState.news == 0, exhaustedState.code == "agy_recreation_used",
      events.forall(e => legal(spentRecreation,e) and legal(first,e) and legal(again,e)),
    }
  }))
  run rejectedRetryTest = init(retry,"retry").expect(cuts.forall(c => {
    val rejected = path(retry,["dead","spawn","identity","submit","rejected",c])
    val blocked = path(rejected,["dead","spawn","identity","submit"])
    and {
      rejected.code == "agy_login_required", rejected.disk.phase == "held", rejected.disk.used,
      blocked.disk.used, blocked.code == "agy_empty_retry_used", blocked.news == 1, blocked.op == "",
      path(blocked,["rearm","spawn","identity","submit"]).news == 2,
    }
  }))
  run progressTest = init(fresh,"fresh").expect(samples.forall(s => progress(s)) and
    Set(fresh,retry,restore,legacy(retry),spent).forall(s => progress(advance(s,"spawn"))))
  run staleTest = init(fresh,"fresh").expect(samples.forall(s => invalid.forall(g => {
    val fenced = advance(s,g)
    val after = path(fenced,["dead","historyDead","identity","submit","rearm","spawn","register"])
    after == fenced and events.forall(e => legal(fenced,e))
  })))
  run crashTest = init(fresh,"fresh").expect(samples.forall(s => cuts.forall(c => {
    val cut = advance(s,c)
    val done = path(cut,["closedChild","historyDead","dead","rearm","spawn","identity","submit","reply","register"])
    if (s.disk.recreated and s.disk.used) done.news == s.news and done.code == "agy_recreation_used"
    else done.op == "ready" and (target(s) == "" or done.disk.sid == target(s) and done.news == s.news)
  })))
  run upgradeTest = init(fresh,"fresh").expect(Set(direct,wrapper,inlineAcp,changed,changedImage,configured,
    linked,changedWrapper,changedBinary,newTarget,changedPrefix,newOptions,foreignLink,{ ...linked, candidate: "" }).forall(k => {
    val moved = advance(upgrade(k),"upgrade")
    val result = path(moved,["quotaDue","dead","spawn","identity","submit","invalidParams"])
    val sameOld = k == direct or k == wrapper or k == linked or k == inlineAcp
    and {
      moved.quota == sameOld, (result.code == "agy_session_not_found_after_reconfig") == not(sameOld),
      result.disk.sid == "original" and result.news == 0 and result.resumes == 1,
    }
  }))
  run nativeProofTest = init(fresh,"fresh").expect(Set(direct,linked,unverified,needsPlugin).forall(k => {
    val denied = path(upgrade({ ...k, image: "" }),["upgrade","quotaDue","dead","spawn","identity","submit"])
    denied.code == (if (k.entry == "custom") "agy_plugin_unverified" else "agy_unavailable") and
      denied.resumes == 0 and denied.news == 0 and denied.op == ""
  }))
  run inlineTest = init(fresh,"fresh").expect(cuts.forall(c => {
    val created = path({ ...fresh, launch: inlineAcp },[c,"spawn","identity","submit","reply","register"])
    val migrated = path(upgrade(inlineAcp),["upgrade",c,"dead","spawn"])
    val resumed = path(migrated,["quotaDue","spawn","identity","submit","reply","register"])
    and {
      migrated.quota, migrated.op == "", resumed.op == "ready", resumed.resumes == 1, resumed.news == 0,
      created.news == 1, created.op == "ready", created.disk.sid == "newSid",
      not(sameLaunch({ ...unverified, entry: "custom", resolved: "" })),
      not(sameLaunch({ ...inlineAcp, priorImage: "native" })),
      not(sameLaunch({ ...inlineAcp, saved: "old+image" })),
      sameLaunch(needsPlugin), not(launchable(needsPlugin)), launchable({ ...wrapper, plugin: true }),
    }
  }))

  run counterexampleTest = init(fresh,"fresh").expect({
    val failed = path(fresh,["spawn","identityError","unverifiedClose"])
    val old = { ...previous, process: false, phase: "starting", generation: failed.serial }
    val resolved = path(restore,["historyDead","dead"])
    val oldReject = not(closed(resolved.disk)) and resolved.disk.sid == "" and resolved.history.sid != ""
    not(safeDisk(old)) and safeDisk(failed.disk) and failed.fence > 0 and
      oldReject and advance(resolved,"spawn").startSid == "original" and
      wrapper.saved != wrapper.current and sameLaunch(wrapper)
  })

  run identityReplayTest = init(fresh,"fresh").then(take("spawn")).then(take("identityError"))
    .then(take("unverifiedClose")).then(take("handoff")).then(take("pidOnly")).then(take("spawn"))
    .expect(state.fence and state.news == 0).then(take("closedChild")).then(take("spawn")).then(take("identity"))
    .then(take("submit")).then(take("reply")).then(take("register")).expect(state.ready and state.news == 1)
  run rotatedReplayTest = init(fresh,"fresh").then(take("spawn")).then(take("identity")).then(take("submit"))
    .then(take("rotate")).then(take("leave")).then(take("reply")).then(take("rejected"))
    .expect(state.sid == "" and not(state.ready))
  run historicalWindowReplayTest = init(fixture(absent,window),"closedHistory").then(take("historyDead"))
    .then(take("handoff")).then(take("foregroundResume")).then(take("historyAlive")).then(take("spawn"))
    .expect(state.code == "agy_previous_unresolved").then(take("historyDead")).then(take("spawn"))
    .then(take("identity")).then(take("submit")).expect(state.resumes == 1 and state.news == 0)
  run localWindowReplayTest = init(fixture(window,absent),"closedWindow").then(take("alive"))
    .then(take("foregroundResume")).then(take("spawn")).expect(state.code == "agy_previous_unresolved")
    .then(take("dead")).then(take("spawn")).then(take("identity")).then(take("submit"))
    .expect(state.resumes == 1 and state.news == 0)
  run retryReplayTest = init(retry,"interrupted").then(take("dead")).then(take("spawn")).then(take("identityError"))
    .then(take("unverifiedClose")).then(take("restart")).then(take("bootProof")).then(take("dead"))
    .then(take("spawn")).then(take("identity")).then(take("submit")).then(take("disconnect")).then(take("dead"))
    .then(take("spawn")).expect(state.used and state.code == "agy_empty_retry_used" and state.news == 1)
    .then(take("rearm")).then(take("spawn")).then(take("identity")).then(take("submit")).then(take("reply"))
    .then(take("register")).expect(state.ready and state.news == 2)
  run legacyReplayTest = init(legacy(fixture(original,absent)),"pidlessResume").then(take("restart")).then(take("dead"))
    .then(take("spawn")).then(take("reboot")).then(take("spawn")).then(take("bootProof")).then(take("dead"))
    .then(take("spawn")).then(take("identity")).then(take("submit")).then(take("reply")).then(take("register"))
    .expect(state.ready and state.sid == "original" and state.news == 0)
  run legacyRetryReplayTest = init(legacy(retry),"pidlessRetry").then(take("reboot")).then(take("bootProof"))
    .then(take("spawn")).then(take("identity")).then(take("submit")).then(take("disconnect"))
    .then(take("dead")).then(take("spawn")).expect(state.news == 1 and state.code == "agy_empty_retry_used")
  run legacyRecreateReplayTest = init(legacy(recreate),"pidlessRecreate").then(take("bootProof"))
    .then(take("spawn")).then(take("identity")).then(take("submit")).expect(state.recreated and state.used)
    .then(take("disconnect")).then(take("dead")).then(take("rearm")).then(take("spawn"))
    .expect(state.news == 1 and state.code == "agy_recreation_used")
  run historyRejectedReplayTest = init(restore,"historical").then(take("historyDead")).then(take("dead"))
    .then(take("spawn")).then(take("identity")).then(take("submit")).then(take("invalidParams"))
    .expect(state.sid == "" and state.phase == "opening" and state.news == 0 and state.resumes == 1)
  run historicalReplayTest = init(restore,"historical").then(take("historyDead")).then(take("alive")).then(take("spawn"))
    .then(take("dead")).then(take("historyAlive")).then(take("spawn")).then(take("historyDead")).then(take("spawn"))
    .then(take("identity")).then(take("submit")).then(take("reply")).then(take("register"))
    .expect(state.ready and state.resumes == 1 and state.news == 0)
  run exhaustedHistoryReplayTest = init(fixture(exhausted,original),"exhaustedHistory").then(take("dead")).then(take("historyDead"))
    .then(take("spawn")).then(take("identity")).then(take("submit")).then(take("reply")).then(take("register"))
    .expect(state.sid == "original" and state.news == 0)
  run changedHistoryReplayTest = init(restore,"historical").then(take("dead")).then(take("historyDead")).then(take("spawn"))
    .then(take("sourceChanged")).then(take("identity")).then(take("closedChild")).then(take("submit"))
    .expect(state.resumes == 0 and state.sid == "" and state.news == 0)
  run recreationReplayTest = init(recreate,"recreating").then(take("dead")).then(take("spawn")).then(take("identity"))
    .then(take("submit")).then(take("rejected")).then(take("restart")).then(take("dead")).then(take("rearm"))
    .then(take("spawn")).expect(state.news == 1 and state.code == "agy_recreation_used")
  run loginRetryReplayTest = init(retry,"retry").then(take("dead")).then(take("spawn")).then(take("identity"))
    .then(take("submit")).then(take("rejected")).expect(state.used and state.code == "agy_login_required")
    .then(take("restart")).then(take("dead")).then(take("spawn"))
    .expect(state.code == "agy_empty_retry_used" and state.used and state.news == 1)
  run wrapperReplayTest = init(upgrade(wrapper),"legacyWrapper").then(take("upgrade")).expect(state.quota)
    .then(take("quotaDue")).then(take("dead")).then(take("spawn")).then(take("identity")).then(take("submit"))
    .then(take("invalidParams")).expect(state.code == "agy_open_unverified" and state.sid == "original")
  run inlineReplayTest = init(upgrade(inlineAcp),"inlineAcp").then(take("upgrade")).then(take("restart"))
    .then(take("dead")).then(take("spawn")).expect(state.quota and state.resumes == 0)
    .then(take("quotaDue")).then(take("spawn")).then(take("identity")).then(take("submit"))
    .then(take("reply")).then(take("register")).expect(state.ready and state.sid == "original" and state.news == 0)
  run pluginReplayTest = init(upgrade(needsPlugin),"wrapperWithPlugin").then(take("upgrade")).expect(state.quota)
    .then(take("quotaDue")).then(take("dead")).then(take("spawn")).then(take("identity")).then(take("submit"))
    .expect(state.code == "agy_plugin_unverified" and state.news == 0 and state.resumes == 0)
  run symlinkReplayTest = init(upgrade(linked),"legacyPathLink").then(take("upgrade")).expect(state.quota)
    .then(take("restart")).then(take("dead")).then(take("spawn")).expect(state.quota and state.resumes == 0)
    .then(take("quotaDue")).then(take("spawn")).then(take("identity")).then(take("submit")).then(take("invalidParams"))
    .expect(state.code == "agy_open_unverified" and state.sid == "original")
  run changedLinkReplayTest = init(upgrade(newTarget),"changedLinkTarget").then(take("upgrade")).expect(not(state.quota))
    .then(take("dead")).then(take("spawn")).then(take("identity")).then(take("submit")).then(take("invalidParams"))
    .expect(state.code == "agy_session_not_found_after_reconfig" and state.sid == "original")
  run changedWrapperReplayTest = init(upgrade(changedWrapper),"changedWrapper").then(take("upgrade")).expect(not(state.quota))
    .then(take("dead")).then(take("spawn")).then(take("identity")).then(take("submit")).then(take("invalidParams"))
    .expect(state.code == "agy_session_not_found_after_reconfig" and state.sid == "original")
  run unverifiedLinkReplayTest = init(upgrade(unverified),"unverifiedLink").then(take("upgrade")).then(take("quotaDue"))
    .then(take("dead")).then(take("spawn")).then(take("submit")).expect(state.code == "agy_unavailable" and state.resumes == 0)
  run configuredReplayTest = init(upgrade(configured),"newOptions").then(take("upgrade")).expect(not(state.quota))
    .then(take("dead")).then(take("spawn")).then(take("identity")).then(take("submit")).then(take("invalidParams"))
    .expect(state.code == "agy_session_not_found_after_reconfig")
}
