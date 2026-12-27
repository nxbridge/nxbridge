module memberReplacement {




  type Scope = { kind: str, peer: int, member: int, session: int, route: int, revision: int }
  type Keys = { op: int, stage: int, retire: int, receipt: int }


  type Custody = {
    id: int, task: str, phase: str, source: Scope, target: Scope, since: int, endpoint: str, receipt: bool
  }
  type State = {
    now: int, pass: int, scope: Scope, source: Scope, installed: Scope, owned: bool, enabled: bool, paused: bool,
    holder: str, history: str, work: str, readWork: bool, stage: str, unchecked: bool,
    task: str, id: int, phase: str, since: int, ready: int, keys: Keys, endpoint: str, custody: List[Custody],
    stops: int, launches: int, attempt: int, wakes: int, copied: List[int], notices: List[str]
  }
  pure val room = { kind: "room", peer: 1, member: 1, session: 1, route: 1, revision: 1 }
  pure val empty = { op: 0, stage: 0, retire: 0, receipt: 0 }
  pure val initial = {
    now: 3600, pass: 1, scope: room, source: room, installed: room, owned: true, enabled: true, paused: false,
    holder: "idle", history: "present", work: "", readWork: true, stage: "", unchecked: false,
    task: "", id: 0, phase: "", since: 0, ready: 0, keys: empty, endpoint: "", custody: [],
    stops: 0, launches: 0, attempt: 0, wakes: 0, copied: [], notices: []
  }
  pure val delays = Map("early"->299, "second"->1, "limit"->1800, "hour"->3600)
  pure val commits = Set("submitted","launching","unknown","checking","waiting","binding")
  pure val retirement = Set("retiring","discarding")
  pure val tasks = Set("replace","deleted","manual","context")
  pure val changes = Set("leave","archive","rejoin","promote","route","session","revision","takeover")
  pure val holders = Set("idle","dead","busy","unverified","staleBackground","scheduled","child","busyChild","controlPending")
  pure val workKinds = Set("accepted","writing","sending","unknownDelivery","reply","question","childTask")
  pure def active(s: State): bool = s.scope.kind != "" and s.enabled and not(s.paused)
  pure def current(s: State): bool =
    s.scope.kind != "" and s.scope == (if (s.phase == "retiring") s.installed else s.source)
  pure def authorized(s: State): bool = active(s) and current(s) and s.owned
  pure def missing(s: State): bool = Set("missing","deleted").contains(s.history)

  pure def settled(s: State): bool =
    s.readWork and (s.work == "" or (s.work == "accepted" and Set("context","manual").contains(s.task)))
  pure def copied(s: State): bool = s.copied.foldl(false,(seen,id) => seen or id == s.scope.session)

  pure def candidate(s: State): Scope = {
    val b = s.source
    val freshPeer = Set("deleted","replace").contains(s.task)
    { ...b, peer: if (freshPeer) b.peer+s.id else b.peer,
      member: if (freshPeer) 0 else b.member, route: b.route+s.id,
      session: if (s.task == "context") b.session else b.session+s.id }
  }
  pure def targetSession(s: State): int = candidate(s).session
  pure def retireTarget(s: State): Scope =
    if (Set("retiring","stopping").contains(s.phase)) s.source else candidate(s)
  pure def sameSession(a: Scope,b: Scope): bool = a.peer == b.peer and a.session == b.session
  pure def sameWriter(s: State,d: Custody): bool = s.owned and
    (sameSession(d.target,s.scope) or
      (Set("manual","context").contains(d.task) and sameSession(d.source,s.scope)))
  pure def fenced(s: State): bool = s.custody.foldl(false,(blocked,d) => blocked or sameWriter(s,d))
  pure def holds(s: State): bool =
    fenced(s) or (s.task != "" and s.task != "replace" and not(Set("blocked","preStop").contains(s.phase)))
  pure def reserved(s: State,k: str): bool =
    s.custody.foldl(false,(blocked,d) => blocked or
      (d.task == k and d.phase != "releaseOld" and sameSession(d.source,s.scope)))


  pure def sameRead(s: State,before: State): bool =
    s.pass == before.pass and s.id == before.id and s.scope == before.scope and s.source == before.source and
    s.phase == before.phase and s.owned == before.owned and s.enabled == before.enabled and s.paused == before.paused
  pure def forget(s: State): State =
    { ...s, pass: s.pass+1, holder: "unverified", history: "unverified", readWork: false,
      stage: if (Set("","invalid").contains(s.stage)) s.stage else "bound", endpoint: "",
      custody: s.custody.foldl([], (xs,d) => xs.append({ ...d, endpoint: "" })) }
  pure def clearKey(k: int,id: int): int = if (k == id) 0 else k
  pure def cleanup(k: Keys,id: int): Keys =
    { op: clearKey(k.op,id), stage: clearKey(k.stage,id), retire: clearKey(k.retire,id), receipt: clearKey(k.receipt,id) }
  pure def finish(s: State,note: str): State =
    { ...s, task: "", phase: "", keys: cleanup(s.keys,s.id), stage: "", since: 0, ready: 0, endpoint: "",
      notices: if (note == "") s.notices else s.notices.append(note) }
  pure def begin(s: State,k: str): State = {
    val profile = k == "replace"
    val deletion = k == "deleted"
    if (s.task != "" or not(active(s)) or fenced(s) or reserved(s,k) or
        (not(deletion) and (not(s.owned) or missing(s))) or
        (profile and (s.scope.kind != "room" or not(Set("busy","idle").contains(s.holder)))) or
        (deletion and (s.scope.kind != "room" or not(missing(s) or s.history == "investigating"))) or
        (k == "manual" and (copied(s) or s.unchecked))) s
    else { ...s, task: k, phase: if (profile) "confirm" else "pending",
      since: s.now, source: s.scope, id: s.id+1, attempt: 0,
      keys: if (profile) { ...empty, op: s.id+1 } else empty }
  }
  pure def answer(s: State,id: int,yes: bool): State =
    if (s.phase != "confirm" or id != s.id or s.keys.op != id) s
    else if (not(yes and authorized(s))) finish(s,"cancelled")
    else { ...s, phase: "approved", since: s.now, keys: { ...s.keys, stage: id } }



  pure def detachedPhase(s: State): str =
    if (s.phase == "retiring") "releaseOld"
    else if (s.phase == "discarding" or s.stage != "") "releaseStage"
    else if (s.phase == "stopping") "checkExit"
    else if (commits.contains(s.phase)) "checkLaunch"
    else ""
  pure def transfer(s: State): Custody =
    { id: s.id, task: s.task, phase: detachedPhase(s), source: s.source, target: retireTarget(s), since: s.since,
      endpoint: s.endpoint, receipt: s.keys.retire == s.id and s.keys.receipt == s.id }
  pure def cancel(s: State): State = {
    val ledger = transfer(s)
    if (s.task == "") s
    else if (ledger.phase == "") finish(s,if (s.task == "replace") "cancelled" else "")
    else finish({ ...s, custody: s.custody.append(ledger) },"")
  }
  pure def change(s: State,e: str): State = {
    val b = s.scope
    val scope =
      if (e == "route") { ...b, route: b.route+1 }

      else if (e == "session") { ...b, session: b.session+s.id+1, route: b.route+1 }
      else if (e == "promote") { ...b, kind: "room" }
      else if (e == "rejoin") { ...b, kind: "room", member: b.member+1 }
      else if (e == "revision") { ...b, revision: b.revision+1 }
      else if (e == "takeover") b
      else { ...b, kind: "" }
    val t = cancel(s)
    if (scope == b and e != "takeover") s
    else forget({ ...t, scope: scope, owned: s.owned and e != "takeover",
      unchecked: s.unchecked and sameSession(scope,b) and e != "takeover",
      work: if (scope.member == b.member and scope.session == b.session) s.work else "" })
  }




  pure def exitStep(s: State): str = if (s.scope.kind == "room") "leave" else "unpair"


  pure def openStep(s: State): str = if (s.holder == "busyChild") "openInterrupt" else "open"
  pure def row(s: State): str =
    if (not(active(s) and current(s)) or s.task == "") ""
    else if (s.phase == "confirm") "confirm"
    else if (Set("blocked","modeMismatch").contains(s.phase)) openStep(s)
    else if (s.phase == "transferred") exitStep(s)
    else if (s.task == "deleted" and missing(s) and (not(s.owned) or (s.readWork and not(settled(s))) or Set("failed","transferred").contains(s.phase))) "leave"
    else if (s.now-(if (s.phase == "waiting") s.ready else s.since) < 300) ""

    else if (s.task == "manual" and s.phase == "preStop") (if (s.work == "") "" else openStep(s))

    else if (s.task == "deleted" and not(missing(s))) "checkHistory"
    else if (s.task == "replace") {
      if (s.phase == "retiring") "retireOld"
      else if (s.phase == "waiting" and (s.holder == "busy" or not(settled(s)) or s.stage == "busy")) "waiting"
      else if (s.phase == "approved") "waiting"
      else "retireStage"
    }
    else if (s.phase == "pending" and Set("context","manual").contains(s.task) and
              s.history == "present" and not(Set("controlPending","unverified").contains(s.holder))) openStep(s)
    else exitStep(s)
  pure def recoveryStep(s: State,d: Custody): str =
    if (s.now-d.since < 300) ""
    else if (sameWriter(s,d) and active(s)) exitStep(s)
    else if (d.phase == "releaseOld") "retireOld"
    else if (Set("replace","deleted").contains(d.task)) "retireStage"
    else ""
  pure def retirementRow(s: State): str =
    s.custody.foldl("",(step,d) => if (step == "") recoveryStep(s,d) else step)


  pure def start(s: State): State = {
    val manual = s.task == "manual"
    { ...s, phase: if (s.task == "replace") "submitted" else "launching",
      attempt: s.attempt+1, launches: s.launches+1,
      copied: if (manual) s.copied.append(s.scope.session) else s.copied }
  }
  pure def prepare(s: State): State =
    if (not(authorized(s))) s
    else if (s.task == "replace") {
      if (s.keys.op != s.id or s.keys.stage != s.id) cancel(s)
      else if (Set("idle","busy").contains(s.holder)) start(s) else s
    }
    else if (not(settled(s))) s
    else if (s.task == "deleted") {
      if (missing(s) and s.holder == "dead") start(s) else s
    }
    else if (s.history != "present") s
    else if (s.phase == "stopping") {
      if (s.holder == "dead") start(s) else s
    }

    else if (s.task == "manual" and s.holder == "controlPending") { ...s, phase: "preStop" }
    else if (s.task == "manual" and s.holder == "dead") finish(s,"")
    else if (s.task == "manual" and Set("scheduled","child","busyChild").contains(s.holder))
      { ...s, phase: "blocked" }
    else if (s.task == "context" and s.holder == "dead") start(s)
    else if (s.holder == "idle") { ...s, phase: "stopping", stops: s.stops+1 }
    else s
  pure def waitingLaunch(s: State): bool = Set("submitted","launching","unknown").contains(s.phase)

  pure def registration(s: State,id: int,session: int): State =
    if (id != s.id or not(waitingLaunch(s)) or session != targetSession(s)) s
    else { ...s, phase: if (s.task == "replace") "checking" else "binding", stage: "bound" }

  pure def absent(s: State,id: int): State =
    if (id != s.id or not(waitingLaunch(s))) s
    else if (s.task == "replace") finish(s,"failed")
    else if (s.task == "manual") { ...s, phase: "blocked" }
    else if (s.attempt < 2) { ...s, phase: "pending", id: s.id+1 }
    else { ...s, phase: "failed" }


  pure def install(s: State): State = {
    val replacePeer = Set("replace","deleted").contains(s.task)

    val fresh = if (replacePeer)
      { ...candidate(s), member: s.scope.member+1, revision: s.scope.revision+2 }
      else candidate(s)
    val t = { ...s, scope: fresh, installed: fresh, holder: "idle", history: "present",
      copied: if (s.task == "manual") s.copied.append(fresh.session) else s.copied,
      unchecked: s.stage == "defaultFlag" }
    if (s.task == "replace") { ...t, since: s.now, phase: "retiring", stage: "",
      keys: { ...s.keys, stage: 0, retire: s.id } }
    else finish(t,if (s.task == "deleted") "reset" else if (s.task == "manual") "manual" else "")
  }
  pure def discard(s: State): State =
    { ...s, phase: "discarding", since: s.now, keys: { ...s.keys, retire: s.id } }


  pure def commit(s: State): State =
    if (not(authorized(s) and settled(s)) or
        not(s.stage == "verified" or (s.task == "manual" and s.stage == "defaultFlag"))) s
    else if (s.task == "replace") {
      if (s.holder == "idle" and s.keys.op == s.id and s.keys.stage == s.id and s.now-s.ready < 1800)
        install(s) else s
    }
    else if (s.holder != "dead") s
    else if (s.task == "deleted" and missing(s)) install(s)
    else if (Set("manual","context").contains(s.task) and s.history == "present") install(s)
    else s

  pure def detachedResult(d: Custody,e: str): Custody =
    if (e == "targetTransferred") { ...d, phase: "" }
    else if (d.phase == "checkLaunch") {
      if (e == "absent") { ...d, phase: "" }
      else if (e == "registration") { ...d, phase: "releaseStage" } else d
    }
    else if (e == "released") { ...d, receipt: true }
    else if (Set("activeEndpoint","offline").contains(e)) { ...d, endpoint: e }
    else d
  pure def deferred(s: State,id: int,target: Scope,e: str): State =
    { ...s, custody: s.custody.foldl([], (xs,d) => {
      val t = if (id == d.id and target == d.target) detachedResult(d,e) else d
      if (t.phase == "") xs else xs.append(t)
    }) }
  pure def evidence(s: State,id: int,target: Scope,e: str): State =
    if (id != s.id or target != retireTarget(s) or s.task == "" or s.phase == "failed")
      deferred(s,id,target,e)
    else if (e == "targetTransferred" and (retirement.contains(s.phase) or commits.contains(s.phase))) {

      if (s.task == "replace") finish(s,"") else { ...s, phase: "transferred", stage: "" }
    }
    else if (e == "registration") registration(s,id,target.session)
    else if (e == "absent") absent(s,id)
    else if (not(retirement.contains(s.phase)) or s.keys.retire != id) s
    else if (e == "released") { ...s, keys: { ...s.keys, receipt: id } }
    else if (Set("activeEndpoint","offline").contains(e)) { ...s, endpoint: e }
    else s
  pure def settle(s: State): State =
    if (s.keys.receipt == s.id and s.keys.retire == s.id and s.endpoint == "offline")
      finish(s,if (not(current(s))) "" else if (s.phase == "retiring") "replaced" else "failed")
    else if (s.now-s.since >= 1800) cancel(s) else s
  pure def invalidBinding(s: State): State = {
    val t = cancel(s)
    if (s.task == "deleted") { ...t, task: s.task, phase: "failed", since: s.since } else t
  }



  pure def inspect(s: State,fault: bool): State =
    if (s.task == "") begin(s,"deleted")
    else if (not(current(s))) cancel(s)

    else if (s.history == "recoveredHistory") {
      if (not(fault) and active(s) and s.holder == "dead") cancel({ ...s, history: "present" })
      else { ...s, history: "unverified" }
    }
    else if (missing(s) and s.holder == "dead" and s.task != "deleted") begin(cancel(s),"deleted")
    else if (retirement.contains(s.phase)) settle(s)
    else if (s.phase == "confirm") s
    else if (s.phase == "approved" and s.now-s.since >= 300) cancel(s)
    else if (s.task == "replace" and s.phase != "waiting" and s.now-s.since >= 1800)
      { if (s.phase == "checking") discard(s) else cancel(s) }
    else if (s.phase == "waiting" and s.now-s.ready >= 1800) discard(s)
    else if (s.phase == "launching" and s.now-s.since >= 300) { ...s, phase: "unknown" }
    else if (fault or not(authorized(s))) s
    else if (Set("pending","approved","stopping").contains(s.phase) or
             (Set("preStop","blocked").contains(s.phase) and s.attempt == 0 and Set("idle","dead").contains(s.holder))) prepare(s)
    else if (Set("checking","waiting").contains(s.phase) and s.stage == "invalid") discard(s)
    else if (s.phase == "checking" and s.stage == "verified") { ...s, phase: "waiting", ready: s.now }
    else if (s.phase == "binding" and s.stage == "invalid") invalidBinding(s)
    else if (Set("waiting","binding").contains(s.phase)) commit(s)
    else s
  pure def checked(s: State,before: State,fault: bool): State = {
    val snapshot = sameRead(s,before) and s.holder == before.holder and s.work == before.work and
      s.readWork == before.readWork and s.history == before.history and s.stage == before.stage and
      s.keys == before.keys and s.endpoint == before.endpoint and s.custody == before.custody
    if (not(snapshot)) s
    else {
      val retained = s.custody.foldl([], (xs,d) =>
        if (d.receipt and d.endpoint == "offline" and not(fault)) xs else xs.append(d))
      inspect({ ...s, pass: s.pass+1, custody: retained },fault)
    }
  }
  pure def patrol(s: State,fault: bool): State = checked(s,s,fault)


  pure def restart(s: State,at: int,updated: int): State = {
    val restored = if (s.task != "" and s.since == 0) { ...s, since: if (at > 0) at else updated } else s
    val reload = forget(restored)
    if (s.phase == "confirm") finish(reload,"cancelled")
    else if (s.phase == "launching") { ...reload, phase: "unknown" }
    else reload
  }
  pure def wake(s: State): State =
    if (active(s) and s.owned and s.holder == "dead" and s.history == "present" and
        not(holds(s)) and (s.work == "" or settled(s))) { ...s, holder: "unverified", wakes: s.wakes+1 } else s



  pure def observeHistory(s: State,before: State,result: str): State = {
    val observed = { ...s, history: result }
    if (not(sameRead(s,before)) or s.scope.kind == "") s
    else if (result == "present") { if (s.task == "deleted") cancel(observed) else observed }
    else if (s.scope.kind != "room") s
    else if (s.task == "deleted") observed
    else if (missing(observed) and s.holder == "dead") begin(cancel(observed),"deleted")
    else begin(observed,"deleted")
  }


  pure def orphan(k: Keys,id: int): { keys: Keys, custody: str } = {
    val custody = if (k.op == id) ""
      else if (k.retire == id) { if (k.stage == id) "releaseStage" else "releaseOld" }
      else if (k.stage == id) "checkLaunch" else ""
    { keys: if (k.op == id) k else cleanup(k,id), custody: custody }
  }


  pure def legacy(s: State,proved: bool): State =
    if (proved and current(s)) restart(s,0,s.now) else cancel(s)
  pure def mode(s: State,correct: bool): State =
    if (s.unchecked and s.task == "" and active(s) and s.owned) {
      if (correct) { ...s, unchecked: false }
      else { ...s, task: "manual", phase: "modeMismatch", source: s.scope,
        since: s.now, id: s.id+1, unchecked: false }
    }
    else if (correct and s.task == "manual" and Set("pending","preStop","blocked","modeMismatch").contains(s.phase))
      finish(s,"")
    else s


  pure val unavailableHistory = Set("historyWithdrawn","historyUnknown","historyDeferred")
  pure val observations = holders.union(workKinds).union(unavailableHistory).union(Set(
    "settled","deleted","missing","present","investigating","recoveredHistory",
    "verified","invalid","stageBusy","defaultFlag","modeChanged","modeMismatch","stageDead",
    "inspectIdle","inspectDead","inspectLoss","connected","manual","context"))
  pure def observe(s: State,before: State,e: str): State =
    if (not(sameRead(s,before))) s
    else if (holders.contains(e)) { ...s, holder: e }
    else if (workKinds.contains(e)) { ...s, work: e, readWork: true }
    else if (e == "settled") { ...s, work: "", readWork: true }
    else if (Set("inspectIdle","inspectDead","inspectLoss").contains(e)) {
      val t = { ...s, holder: if (e == "inspectIdle") "idle" else "dead", readWork: true }
      observeHistory(t,t,if (e == "inspectLoss") "missing" else "present")
    }
    else if (Set("deleted","missing","investigating","present").contains(e)) observeHistory(s,before,e)

    else if (e == "recoveredHistory" and s.task == "deleted" and s.phase == "pending" and s.stage == "" and
             Set("investigating","unverified").contains(s.history)) { ...s, history: e }

    else if (unavailableHistory.contains(e) and Set("recoveredHistory","present","missing").contains(s.history))
      { ...s, history: "unverified" }
    else if (e == "manual" or e == "context") begin(s,e)
    else if (e == "modeChanged" or e == "modeMismatch") mode(s,e == "modeChanged")
    else if (e == "connected" and s.task == "context" and s.phase == "pending") finish(s,"")
    else if (s.stage == "invalid") s
    else if (e == "defaultFlag" and s.phase == "binding" and s.task == "manual") { ...s, stage: e }
    else if (Set("verified","invalid","stageBusy","stageDead").contains(e) and Set("checking","waiting","binding").contains(s.phase))
      { ...s, stage: if (e == "stageBusy") "busy" else if (e == "stageDead") "invalid" else e }
    else s
  pure def applyEvent(s: State,e: str): State = {
    val target = s.custody.foldl(retireTarget(s),(t,d) => if (d.id == s.id) d.target else t)
    if (delays.keys().contains(e)) { ...s, now: s.now+delays.get(e) }
    else if (e == "tick" or e == "fault") patrol(s,e == "fault")
    else if (e == "restart" or e == "reboot") restart(s,0,s.now)
    else if (e == "upgrade") restart({ ...s, since: 0 },0,s.since)
    else if (e == "unscopedUpgrade") legacy(s,false)
    else if (e == "pair" and s == initial) { ...s, scope: { ...room, kind: "pair" } }
    else if (changes.contains(e)) change(s,e)
    else if (e == "pause") { ...s, paused: true }
    else if (e == "resume") { ...s, paused: false }
    else if (e == "disable") { ...s, enabled: false }
    else if (e == "enable") { ...s, enabled: true }
    else if (observations.contains(e)) observe(s,s,e)
    else if (e == "pairProof") observeHistory(s,{ ...s, scope: { ...room, kind: "pair" } },"deleted")
    else if (e == "replace") begin(s,e)
    else if (e == "wake") wake(s)
    else if (e == "yes" or e == "no") answer(s,s.id,e == "yes")
    else if (e == "lateYes") answer(s,s.id-1,true)
    else if (e == "wrongSession") registration(s,s.id,if (s.task == "context") target.session+1 else s.source.session)
    else if (e == "lateRegistration") registration(s,s.id-1,target.session)
    else if (e == "lateAbsent") absent(s,s.id-1)
    else if (e == "lateRelease") evidence(s,s.id-1,target,"released")
    else if (e == "oldAbsent" and s.custody.length() > 0)
      evidence(s,s.custody.nth(0).id,s.custody.nth(0).target,"absent")
    else if (Set("registration","absent","released","offline","activeEndpoint","targetTransferred").contains(e))
      evidence(s,s.id,target,e)
    else s
  }
  pure def advance(s: State,e: str): State = {
    val t = applyEvent(s,e)
    if (s == t or s.pass != t.pass) t else { ...t, pass: t.pass+1 }
  }
  pure def via(s: State,es: List[str]): State = es.foldl(s,(t,e) => advance(t,e))


  pure def sweep(xs: List[State],faults: Set[int]): List[State] =
    xs.foldl([],(acc,s) => acc.append(patrol(s,faults.contains(s.id))))
  type Frame = {
    now: int, task: str, phase: str, peer: int, member: int, session: int, route: int, keys: Keys,
    stops: int, launches: int, wakes: int, held: bool, work: str, notices: List[str],
    row: str, retirement: str, other: str, revision: int, retiredPeer: int, retained: int
  }
  pure def view(s: State,other: State): Frame =
    { now: s.now, task: s.task, phase: s.phase, peer: s.scope.peer, member: s.scope.member, session: s.scope.session,
      route: s.scope.route, keys: s.keys, stops: s.stops, launches: s.launches, wakes: s.wakes,
      held: holds(s), work: s.work, notices: s.notices, row: row(s), retirement: retirementRow(s), other: other.phase,
      revision: s.scope.revision, retained: s.custody.length(),
      retiredPeer: if (retirement.contains(s.phase)) retireTarget(s).peer
        else if (s.custody.length() > 0) s.custody.nth(0).target.peer else 0 }
  pure val approved = via(initial,["replace","yes"])
  pure val submitted = advance(approved,"tick")
  pure val checking = advance(submitted,"registration")
  pure val waiting = via(checking,["verified","tick"])
  pure val retiring = advance(waiting,"tick")
  pure val discarding = via(checking,["invalid","tick"])
  pure val pending = begin(initial,"manual")
  pure val stopping = advance(pending,"tick")
  pure val launching = via(stopping,["dead","tick"])
  pure val binding = advance(launching,"registration")
  pure val deletion = via(initial,["dead","deleted"])
  pure val creating = advance(deletion,"tick")
  pure val context = begin(initial,"context")
  pure val resuming = via(context,["dead","tick"])
  pure val otherRoom = { ...approved, id: 9, keys: { ...empty, op: 9, stage: 9 } }
  var state: Frame
  var subject: State
  var neighbor: State
  var event: str
  action init = all { subject' = initial, neighbor' = initial, state' = view(initial,initial), event' = "init" }
  action take(e: str): bool = {
    val batch = if (e == "tick" or e == "fault") sweep([subject,neighbor],if (e == "fault") Set(subject.id) else Set())
      else [advance(subject,e),if (e == "neighbor") otherRoom else neighbor]
    all { subject' = batch.nth(0), neighbor' = batch.nth(1), state' = view(batch.nth(0),batch.nth(1)), event' = e }
  }

  pure val protected = Set(stopping,launching,binding,creating,resuming,submitted)
  pure val recovering = Set(pending,stopping,launching,binding,deletion,creating,context,resuming,
    advance(launching,"restart"),advance(creating,"registration"),advance(resuming,"registration"))
  pure val staging = Set(approved,submitted,checking,waiting,retiring,discarding)
  pure val losing = changes.exclude(Set("promote"))
  pure val probes = Set("tick","fault","wake","restart","lateRegistration","lateRelease","lateAbsent","wrongSession")
  pure def fresh(s: State): bool =
    s.scope.peer != s.source.peer and s.scope.member != s.source.member and
    s.scope.session != s.source.session and s.scope.route != s.source.route
  pure def pendingRelease(s: State): str =
    if (s.custody.length() == 0) "" else s.custody.nth(0).phase
  pure def sameResult(a: State,b: State): bool = view(a,initial) == view(b,initial)
  run confirmationTest = init.expect({
    val asked = begin(initial,"replace")
    val closed = restart(asked,0,0)
    val again = via(closed,["inspectIdle","replace"])
    and {
      row(asked) == "confirm" and closed.notices == ["cancelled"] and closed.keys == empty,
      again.id != asked.id and again.phase == "confirm" and answer(again,asked.id,true) == again and answer(approved,approved.id,true) == approved,
      via(asked,["no","yes","tick"]).launches == 0,
      losing.forall(e => via(asked,[e,"yes","tick"]).launches == 0),
      staging.forall(s => tasks.exclude(Set("deleted")).forall(e => begin(s,e) == s)),
      sameResult(via(approved,["restart","inspectIdle","tick"]),submitted),
      restart({ ...submitted, since: 0 },submitted.since,submitted.now+90).since == submitted.since,
      restart({ ...submitted, since: 0 },0,submitted.since).since == submitted.since,
    }
  })
  run deadlineTest = init.expect({
    val timeout = via(submitted,["limit","fault"])
    val deadline = via(waiting,["limit","tick"])
    and {
      row(advance(submitted,"early")) == "" and row(via(submitted,["early","second"])) == "retireStage",
      sameResult(via(submitted,["hour","upgrade","tick"]),{ ...timeout, now: submitted.now+3600 }),
      timeout.keys == empty and pendingRelease(timeout) == "checkLaunch" and timeout.task == "" and retirementRow(timeout) == "retireStage",
      pendingRelease(via(timeout,["restart","tick","registration","verified","tick"])) == "releaseStage",
      via(timeout,["registration","released","offline","tick"]).custody == [] and via(timeout,["absent"]).custody == [],
      deadline.phase == "discarding" and deadline.scope == room,
      Set(retiring,discarding).forall(s => {
        val ack = via(s,["activeEndpoint","released","restart","tick"])
        val cancelled = advance(ack,"targetTransferred")
        and {
          ack.phase == s.phase and ack.notices == [],
          via(ack,["offline","tick"]).keys == empty,
          via(ack,["limit","tick"]).keys == empty,
          cancelled.keys == empty and cancelled.notices == [],
          advance(s,"lateRelease") == s,
        }
      }),
      via(retiring,["released","offline","tick","restart","released","tick"]).notices == ["replaced"],
      via(discarding,["released","offline","tick"]).notices == ["failed"],
    }
  })
  run isolationTest = init.expect(staging.union(recovering).forall(s => {
    val both = sweep([s,otherRoom],Set(s.id))
    val reverse = sweep([otherRoom,s],Set(s.id))
    both.nth(0) == patrol(s,true) and both.nth(1).phase == "submitted" and both.nth(1).launches == 1 and
      reverse.nth(0) == both.nth(1) and reverse.nth(1) == both.nth(0)
  }))
  run cleanupTest = init.expect({
    val newer = { op: 3, stage: 1, retire: 3, receipt: 1 }
    val fragment = { ...empty, stage: 7 }
    val repair = orphan(fragment,7)
    val lost = { ...initial, id: 7, keys: repair.keys,
      custody: [{ ...transfer(submitted), id: 7, phase: repair.custody }] }
    and {
      cleanup(newer,1) == { ...newer, stage: 0, receipt: 0 },
      lost.keys == empty and pendingRelease(lost) == "checkLaunch",
      orphan(newer,1).keys == cleanup(newer,1) and orphan(newer,3).keys == newer,
      orphan(lost.keys,7).custody == "" and via(lost,["registration","released","offline","tick"]).custody == [],
      orphan({ ...empty, retire: 7 },7).custody == "releaseOld",
      orphan({ ...empty, receipt: 7 },7).keys == empty,
      staging.forall(s => losing.forall(e => {
        val changed = advance(s,e)
        val late = via(changed,["registration","verified","restart","tick","released","tick"])
        and {
          changed.keys == empty and row(changed) == "" and late.keys == empty,
          late.scope == changed.scope and late.launches == s.launches,
          s.phase == "submitted" implies pendingRelease(changed) == "checkLaunch",
          s.phase == "retiring" implies (pendingRelease(changed) == "releaseOld" and late.notices == []),
          row({ ...s, scope: { ...s.scope, member: s.scope.member+1 }, now: s.now+3600 }) == "",
        }
      })),
    }
  })
  run swapTest = init.expect(
    waiting.phase == "waiting" and retiring.phase == "retiring" and retiring.scope.member != waiting.scope.member and
    retiring.scope.peer != waiting.scope.peer and retiring.keys.stage == 0 and retiring.keys.retire == retiring.id and
    via(waiting,["invalid","tick"]).phase == "discarding" and
    workKinds.union(Set("busy","unverified","stageBusy","pause","disable")).forall(e => {
      val held = via(waiting,[e,"restart","tick"])
      held.scope == room and held.phase == "waiting" and held.keys.retire == 0 and
        sameResult(via(held,["inspectIdle","settled","verified","enable","resume","tick"]),retiring)
    }))

  run uncertaintyTest = init.expect(protected.forall(s => {
    val stalled = via(s,["early","restart","second","fault"])
    val aged = via(stalled,["hour","fault","restart","hour","fault"])
    and {
      row(advance(s,"early")) == "" and row(stalled) != "",
      (row(aged) == "") != (retirementRow(aged) == ""),
      aged.scope == s.scope and aged.launches == s.launches and aged.stops == s.stops,
      probes.union(Set(s.task)).forall(e => {
        val t = advance(aged,e)
        t.launches == s.launches and t.stops == s.stops and t.scope == s.scope and t.phase == aged.phase
      }),
    }
  }))
  run custodyTest = init.expect(
    wake({ ...initial, holder: "dead" }).wakes == 1 and
    recovering.forall(s => {
      val old = { ...s, holder: "dead", history: "present" }
      val stalled = via(s,["early","restart","second","fault"])
      and {
        holds(s) and wake(old) == old,
        row(advance(s,"early")) == "" and row(stalled) != "",
        Set("context","manual","replace").forall(k => begin(s,k) == s),
        losing.forall(e => {
          val changed = advance(s,e)
          val t = via(changed,["tick","registration","verified","tick","modeChanged"])
          row(changed) == "" and t.scope == changed.scope and t.launches == s.launches and t.stops == s.stops
        }),
      }
    }))
  run deletionTest = init.expect({
    val bound = via(creating,["registration","verified"])
    val done = advance(bound,"tick")
    val pair = advance(initial,"pair")
    val promoted = advance(pair,"promote")
    and {
      advance(pair,"deleted") == pair and observeHistory(promoted,pair,"deleted") == promoted,
      observeHistory(advance(initial,"rejoin"),initial,"missing").task == "",
      via(initial,["dead","investigating","hour","tick"]).launches == 0,
      via(initial,["dead","missing","tick"]).phase == "launching",
      via(initial,["takeover","dead","deleted","tick"]).launches == 0,
      row(via(initial,["takeover","dead","deleted","tick"])) == "leave",
      fresh(done) and done.notices == ["reset"] and done.task == "" and done.launches == 1,
      sameResult(via(done,["restart","registration","tick","released"]),done),
      pendingRelease(via(bound,["present","tick"])) == "releaseStage",
      via(bound,["invalid","tick"]).scope == room,
      sameResult(via(bound,["pause","tick","resume","tick"]),done),
      holders.exclude(Set("dead")).forall(h =>
        via(deletion,[h,"tick"]).launches == 0 and via(bound,[h,"tick"]).scope == room),
      workKinds.forall(e => {
        val held = via(bound,[e,"tick"])
        row(held) == "leave" and held.work == e and held.scope == room and
          via(deletion,[e,"tick"]).launches == 0 and sameResult(via(held,["settled","tick"]),done)
      }),
      via(creating,["absent","tick","lateAbsent","lateRegistration","tick"]).phase == "launching",
      via(creating,["absent","tick","absent","tick"]).phase == "failed",
    }
  })
  run unrecordedHistoryTest = init.expect({
    val search = via(initial,["dead","investigating"])
    val found = advance(search,"recoveredHistory")
    val restored = advance(found,"tick")
    val failed = via(found,["fault","tick","wake"])
    and {
      unavailableHistory.forall(e => {
        val uncertain = advance(found,e)
        val held = via(uncertain,["hour","tick","wake"])
        checked(uncertain,found,false) == uncertain and holds(held) and row(held) == "checkHistory" and
          held.launches == 0 and held.wakes == 0 and via(restored,[e,"wake"]).wakes == 0 and
          via(search,["missing",e,"tick"]).launches == 0
      }),
      Set(found,advance(restored,"present")).forall(old =>
        Set("deleted","missing","inspectLoss").forall(e => {
          val held = via(old,[e,"restart","dead","tick","wake"])
          holds(held) and held.wakes == 0 and held.launches == 0
        })),
      holds(failed) and failed.wakes == 0 and via(failed,["recoveredHistory","tick","wake"]).wakes == 1,
      holds(via(found,["restart","dead","tick"])) and holds(via(restored,["investigating","tick"])),
      Set("unverified","busy","disable","pause").forall(e => holds(via(found,[e,"tick"]))),
      Set("session","route","rejoin","takeover").forall(e => {
        val changed = via(found,[e,"dead","investigating"])
        observe(changed,search,"recoveredHistory") == changed and holds(advance(changed,"tick"))
      }),
      workKinds.union(Set("settled")).forall(e => {
        val old = advance(found,e)
        val ready = advance(old,"tick")
        not(holds(ready)) and ready.scope == room and ready.work == old.work and
          ready.history == "present" and ready.launches == 0 and ready.notices == []
      }),
      via(found,["deleted","tick"]).phase == "launching",
      via(creating,["restart","dead","recoveredHistory","tick"]).phase == "unknown",
    }
  })
  run manualTest = init.expect({
    val pre = via(pending,["controlPending","tick"])
    val launched = via(pre,["restart","inspectIdle","tick","dead","tick"])
    val ready = via(binding,["defaultFlag","tick"])
    val mismatch = advance(ready,"modeMismatch")
    val blocked = via(pending,["scheduled","tick"])
    and {
      not(holds(pre)) and pre.phase == "preStop" and pre.stops == 0 and sameResult(launched,launching),
      row(advance(pre,"hour")) == "" and row(via(pre,["accepted","hour"])) == "open",
      via(stopping,["controlPending","tick","restart","idle","tick"]).stops == 1,
      via(launching,["controlPending","tick","idle","tick","restart","dead","tick"]).launches == 1,
      via(launching,["absent","manual","tick"]).launches == 1,
      blocked.phase == "blocked" and not(holds(blocked)) and advance(blocked,"modeChanged").task == "",
      via(pending,["modeChanged","tick"]).stops == 0,
      via(pending,["staleBackground","hour","tick"]).stops == 0,
      ready.scope.peer == 1 and ready.scope.member == 1 and ready.scope.session == 2 and ready.notices == ["manual"],
      mismatch.phase == "modeMismatch" and holds(mismatch) and via(mismatch,["restart","modeChanged"]).task == "",
      via(ready,["modeChanged","modeMismatch"]).task == "",
      begin(via(launching,["rejoin","absent","present"]),"manual").task == "",
      via(pending,["accepted","tick","dead","tick","registration","verified","tick"]).work == "accepted",
      workKinds.exclude(Set("accepted")).forall(e =>
        via(pending,[e,"tick"]).stops == 0 and via(binding,[e,"verified","tick"]).scope == room),
    }
  })
  run contextTest = init.expect(Set("room","pair").forall(k => {
    val source = { ...initial, scope: { ...room, kind: k } }
    val s = begin(source,"context")
    val held = via(s,["busy","early","second","tick"])
    val after = via(s,["tick","dead","tick","restart","inspectDead","registration","verified","tick"])
    val lost = via(s,["dead","tick","restart","hour","tick"])
    and {
      held.stops == 0 and held.launches == 0 and row(held) == "open",
      row(lost) == (if (k == "room") "leave" else "unpair"),
      via(lost,["wrongSession","tick"]).scope == source.scope,
      via(lost,["registration","inspectDead","verified","tick"]).scope == after.scope,
      after.stops == 1 and after.launches == 1 and after.scope.session == source.scope.session and
        after.scope.route != source.scope.route and after.notices == [] and after.task == "",
      via(s,["connected","tick"]).stops == 0,
      via(s,["unknownDelivery","tick","restart","dead","tick"]).launches == 0,
    }
  }))

  run upgradeTest = init.expect({
    val lost = legacy(retiring,false)
    val uncertain = legacy(launching,false)
    and {
      pendingRelease(lost) == "releaseOld" and lost.keys == empty and row(lost) == "",
      via(lost,["released","tick"]).notices == [],
      sameResult(legacy(retiring,true),retiring) and legacy(launching,true).phase == "unknown",
      pendingRelease(uncertain) == "checkLaunch" and via(uncertain,["absent","manual","tick"]).launches == 1,
      via(approved,["unverified","tick","early","second","tick"]).notices == ["cancelled"],
      via(context,["deleted","dead","tick","tick"]).task == "deleted",
      via(context,["deleted","dead","tick","tick"]).launches == 1,
    }
  })
  run sameWriterTest = init.expect(Set(launching,resuming).forall(s => {
    val detachedLaunch = via(s,["leave","rejoin","inspectDead"])
    val late = advance(detachedLaunch,"registration")
    val unrelated = via(s,["session","inspectDead"])
    and {
      registration(s,s.id,s.source.session+2) == s,
      wake(detachedLaunch) == detachedLaunch and wake(late) == late and row(late) == "",
      pendingRelease(late) == "releaseStage" and via(late,["verified","tick"]).scope == detachedLaunch.scope,
      via(late,["released","offline","tick","wake"]).wakes == 1 and wake(unrelated).wakes == 1,
      s.task == "manual" implies holds({ ...unrelated, scope: { ...unrelated.scope, session: targetSession(s) } }),
    }
  }))
  run scopeTest = init.expect({
    val gone = advance(initial,"dead")
    val proof = via(creating,["registration","verified"])
    and {
      Set("session","route","rejoin").forall(e => {
        val changed = advance(gone,e)
        val lost = via(changed,["deleted","tick"])
        and {
          lost.launches == 0 and lost.holder == "unverified" and not(lost.readWork),
          via(lost,["dead","tick"]).launches == 0 and via(lost,["inspectLoss","tick"]).launches == 1,
          Set("dead","present","deleted","settled","verified","manual").forall(p => observe(changed,gone,p) == changed),
        }
      }),
      via(initial,["pair","route","present","dead","wake"]).wakes == 1,
      via(initial,["pair","route","dead","wake"]).wakes == 0,
      Set("restart","reboot","upgrade").forall(e =>
        Set(proof,waiting,advance(binding,"verified"),via(resuming,["registration","verified"])).forall(s => {
          val t = advance(s,e)
          val old = via(t,["tick","verified","tick"])
          val poll = if (s.task == "deleted") "inspectLoss" else if (s.task == "replace") "inspectIdle" else "inspectDead"
          and {
            checked(t,s,false) == t and observe(t,s,"verified") == t,
            old.scope == s.scope and old.notices == [],
            via(t,[poll,"tick"]).scope == s.scope,
            via(t,[poll,"verified","tick"]).scope.route != s.scope.route,
          }
        })),
      Set("fault","stageBusy","reply","disable","takeover").forall(e => {
        val t = advance(proof,e)
        checked(t,proof,false) == t and observe(t,proof,"verified") == t
      }),
      workKinds.forall(w => row(via(gone,[w,"investigating","hour","tick"])) == "checkHistory"),
    }
  })
  run candidateTest = init.expect(Set(creating,launching,resuming).forall(s => {
    val bound = via(s,["registration","verified"])
    val lost = via(bound,["targetTransferred","tick","restart","tick"])
    and {
      lost.scope == s.scope and lost.phase == "transferred" and lost.custody == [] and lost.notices == [],
      observe(lost,bound,"verified") == lost and row(lost) != "",
      via(lost,["registration","verified","released","offline","tick"]).launches == 1,
      Set("invalid","stageDead").forall(e => {
        val revoked = advance(bound,e)
        val bad = via(revoked,["verified","tick"])
        val cleaned = via(bad,["released","offline","tick"])
        and {
          checked(revoked,bound,false) == revoked and bad.scope == s.scope and pendingRelease(bad) == "releaseStage",
          cleaned.custody == [] and cleaned.scope == s.scope and cleaned.launches == 1,
          s.task == "deleted" implies (bad.phase == "failed" and row(bad) == "leave"),
          s.task != "deleted" implies (holds(bad) and not(holds(cleaned)) and wake(cleaned).wakes == 1),
        }
      }),
    }
  }))
  run independentTest = init.expect({
    val old = via(resuming,["session","dead","deleted","hour","tick"])
    val freshAttempt = via(old,["settled","tick"])
    val installed = via(freshAttempt,["registration","verified","tick"])
    val releasedOld = advance(installed,"oldAbsent")
    val profile = via(retiring,["activeEndpoint","limit","tick"])
    and {
      old.task == "deleted" and pendingRelease(old) == "checkLaunch" and not(fenced(old)),
      freshAttempt.launches == 2 and freshAttempt.phase == "launching",
      installed.notices == ["reset"] and installed.custody.length() == 1 and installed.task == "",
      releasedOld.scope == installed.scope and releasedOld.custody == [] and releasedOld.notices == ["reset"],
      pendingRelease(profile) == "releaseOld" and not(holds(profile)) and advance(profile,"replace").phase == "confirm",
    }
  })
  run retirementTest = init.expect({
    val first = via(retiring,["activeEndpoint","released","limit","tick"])
    val last = via(retiring,["activeEndpoint","limit","tick","released"])
    val late = via(first,["released","tick"])
    and {
      retiring.source == room and fresh(retiring) and retiring.scope == retiring.installed and
        retiring.scope.revision == room.revision+2 and retiring.installed.member != room.member,
      evidence(retiring,retiring.id,retiring.installed,"released") == retiring,
      first.custody == last.custody and first.custody == late.custody and first.keys == empty,
      first.custody.nth(0).target == room and first.custody.nth(0).receipt and first.custody.nth(0).endpoint == "activeEndpoint",
      via(late,["offline","tick","released","tick"]).custody == [],
      via(last,["targetTransferred","released","tick"]).notices == [],
      via(retiring,["released","offline","reboot","tick"]).phase == "retiring",
      via(retiring,["released","offline","reboot","offline","tick"]).notices == ["replaced"],
    }
  })
  run modeEligibilityTest = init.expect({
    val copy = via(binding,["defaultFlag","tick"])
    val reentered = via(copy,["revision","present"])
    val stale = via(reentered,["modeMismatch","manual","tick","dead","tick"])
    val ready = via(pending,["scheduled","tick"])
    and {
      copy.copied == [1,2] and observe(reentered,copy,"modeChanged") == reentered,
      stale.phase == "modeMismatch" and row(stale) == "open" and stale.launches == 1,
      via(stale,["modeChanged","inspectIdle","manual","tick","dead","tick"]).launches == 1,
      row(ready) == "open" and via(ready,["idle","hour","tick"]).phase == "stopping",
      via(pending,["controlPending","tick","dead","hour","tick","wake"]).wakes == 1,
      row(via(pending,["busyChild","tick"])) == "openInterrupt",
      row(via(context,["busyChild","hour","tick"])) == "openInterrupt",
    }
  })



  run confirmationReplayTest = init.then(take("replace")).then(take("restart")).then(take("inspectIdle")).then(take("replace"))
    .then(take("lateYes")).then(take("no")).then(take("yes")).then(take("tick"))
  run isolationReplayTest = init.then(take("replace")).then(take("yes")).then(take("neighbor")).then(take("fault"))
    .then(take("tick")).then(take("early")).then(take("upgrade")).then(take("second"))
    .then(take("fault")).then(take("registration")).then(take("inspectIdle")).then(take("verified"))
    .then(take("tick")).then(take("stageBusy")).then(take("tick")).then(take("verified"))
    .then(take("unknownDelivery")).then(take("tick")).then(take("settled")).then(take("tick"))
    .then(take("lateRelease")).then(take("released")).then(take("restart")).then(take("tick"))
    .then(take("offline")).then(take("tick"))
  run expiryReplayTest = init.then(take("replace")).then(take("yes")).then(take("tick")).then(take("limit"))
    .then(take("upgrade")).then(take("fault")).then(take("restart")).then(take("inspectIdle"))
    .then(take("replace")).then(take("lateRegistration")).then(take("registration")).then(take("tick"))
    .then(take("released")).then(take("offline")).then(take("tick"))
  run reentryReplayTest = init.then(take("replace")).then(take("yes")).then(take("tick")).then(take("leave"))
    .then(take("rejoin")).then(take("restart")).then(take("hour")).then(take("tick"))
    .then(take("registration")).then(take("released")).then(take("offline")).then(take("tick"))
    .then(take("inspectIdle")).then(take("replace")).then(take("yes")).then(take("tick"))
    .then(take("lateRegistration")).then(take("absent"))
  run discardReplayTest = init.then(take("replace")).then(take("yes")).then(take("tick")).then(take("registration"))
    .then(take("invalid")).then(take("tick")).then(take("released")).then(take("activeEndpoint"))
    .then(take("tick")).then(take("targetTransferred")).then(take("tick"))
  run retireReplayTest = init.then(take("replace")).then(take("yes")).then(take("tick")).then(take("registration"))
    .then(take("verified")).then(take("tick")).then(take("tick")).then(take("rejoin"))
    .then(take("hour")).then(take("released")).then(take("offline")).then(take("tick"))
  run retireEndpointReplayTest = init.then(take("replace")).then(take("yes")).then(take("tick")).then(take("registration"))
    .then(take("verified")).then(take("tick")).then(take("tick")).then(take("activeEndpoint"))
    .then(take("released")).then(take("limit")).then(take("tick")).then(take("released"))
    .then(take("tick")).then(take("offline")).then(take("tick"))
  run upgradeReplayTest = init.then(take("replace")).then(take("yes")).then(take("tick")).then(take("registration"))
    .then(take("verified")).then(take("tick")).then(take("tick")).then(take("unscopedUpgrade"))
    .then(take("released")).then(take("offline")).then(take("tick"))
  run deletionReplayTest = init.then(take("pair")).then(take("promote")).then(take("pairProof")).then(take("dead"))
    .then(take("investigating")).then(take("tick")).then(take("missing")).then(take("settled"))
    .then(take("tick")).then(take("restart")).then(take("early")).then(take("wake"))
    .then(take("second")).then(take("tick")).then(take("registration")).then(take("inspectLoss"))
    .then(take("verified")).then(take("reply")).then(take("tick")).then(take("settled"))
    .then(take("tick")).then(take("restart")).then(take("tick"))
  run restoredReplayTest = init.then(take("unverified")).then(take("deleted")).then(take("tick")).then(take("dead"))
    .then(take("tick")).then(take("present")).then(take("restart")).then(take("registration"))
    .then(take("released")).then(take("offline")).then(take("tick"))
  run recoveredHistoryReplayTest = init.then(take("dead")).then(take("reply")).then(take("investigating"))
    .then(take("tick")).then(take("restart")).then(take("dead")).then(take("recoveredHistory")).expect(state.held)
    .then(take("tick")).then(take("tick")).expect(not(state.held) and state.work == "reply" and state.launches == 0)
  run consentReplayTest = init.then(take("takeover")).then(take("dead")).then(take("deleted")).then(take("restart"))
    .then(take("tick")).then(take("hour")).then(take("tick")).then(take("leave"))
  run manualReplayTest = init.then(take("manual")).then(take("staleBackground")).then(take("tick")).then(take("early"))
    .then(take("restart")).then(take("second")).then(take("tick")).then(take("inspectIdle"))
    .then(take("tick")).then(take("dead")).then(take("wake")).then(take("tick"))
    .then(take("restart")).then(take("wake")).then(take("manual")).then(take("context"))
    .then(take("wrongSession")).then(take("registration")).then(take("inspectDead")).then(take("verified"))
    .then(take("tick"))
  run controlReplayTest = init.then(take("pair")).then(take("manual")).then(take("controlPending")).then(take("tick"))
    .then(take("hour")).expect(state.row == "")
    .then(take("restart")).then(take("inspectIdle")).then(take("tick")).then(take("accepted"))
    .then(take("dead")).then(take("tick")).then(take("registration")).then(take("defaultFlag"))
    .then(take("tick")).then(take("revision")).then(take("present")).then(take("modeMismatch"))
    .then(take("manual")).then(take("tick")).then(take("dead")).then(take("tick"))
    .then(take("wake")).then(take("modeChanged")).then(take("tick"))
  run custodyReplayTest = init.then(take("pair")).then(take("manual")).then(take("tick")).then(take("dead"))
    .then(take("tick")).then(take("promote")).then(take("restart")).then(take("inspectDead"))
    .then(take("wake")).then(take("manual")).then(take("absent")).then(take("manual"))
    .then(take("wake"))
  run sameWriterReplayTest = init.then(take("context")).then(take("dead")).then(take("tick")).then(take("leave"))
    .then(take("rejoin")).then(take("inspectDead")).then(take("registration")).then(take("wake"))
    .then(take("released")).then(take("offline")).then(take("tick")).then(take("wake"))
  run contextReplayTest = init.then(take("context")).then(take("manual")).then(take("busy")).then(take("early"))
    .then(take("restart")).then(take("second")).then(take("tick")).then(take("inspectIdle"))
    .then(take("tick")).then(take("dead")).then(take("tick")).then(take("restart"))
    .then(take("wake")).then(take("wrongSession")).then(take("registration")).then(take("inspectDead"))
    .then(take("verified")).then(take("tick"))
  run conflictReplayTest = init.then(take("context")).then(take("dead")).then(take("tick")).then(take("deleted"))
    .then(take("restart")).then(take("tick")).then(take("absent")).then(take("inspectLoss"))
    .then(take("tick")).then(take("lateRegistration")).then(take("registration")).then(take("verified"))
    .then(take("tick"))
  run scopeReplayTest = init.then(take("dead")).then(take("route")).then(take("deleted")).then(take("tick"))
    .then(take("dead")).then(take("tick")).then(take("settled")).then(take("tick"))
    .then(take("registration")).then(take("verified")).then(take("reboot")).then(take("tick"))
    .then(take("inspectLoss")).then(take("tick")).then(take("verified")).then(take("tick"))
  run transferredReplayTest = init.then(take("dead")).then(take("deleted")).then(take("tick")).then(take("registration"))
    .then(take("verified")).then(take("targetTransferred")).then(take("tick")).then(take("restart"))
    .then(take("inspectLoss")).then(take("verified")).then(take("tick"))
  run independentReplayTest = init.then(take("context")).then(take("dead")).then(take("tick")).then(take("session"))
    .then(take("dead")).then(take("deleted")).then(take("hour")).then(take("tick"))
    .then(take("settled")).then(take("tick")).then(take("registration")).then(take("verified"))
    .then(take("tick")).then(take("oldAbsent"))
  run invalidReplayTest = init.then(take("dead")).then(take("missing")).then(take("tick")).then(take("registration"))
    .then(take("invalid")).then(take("tick")).then(take("released")).then(take("offline"))
    .then(take("tick"))
  run pairHistoryReplayTest = init.then(take("pair")).then(take("route")).then(take("present")).then(take("dead"))
    .then(take("wake"))
}
