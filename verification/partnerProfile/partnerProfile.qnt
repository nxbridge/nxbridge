




module partnerProfile {
  pure val changing = Set("codex","claudeChild","agy")
  pure val hosts = changing.union(Set("claudeNative"))
  type Profile = { model: str, effort: str }
  pure val empty = { model: "", effort: "" }
  pure val prior = { model: "a", effort: "low" }
  pure val desired = { model: "b", effort: "high" }
  pure val alias = { model: "Model B", effort: "High" }
  pure val later = { model: "c", effort: "medium" }
  pure val modelOnly = { ...empty, model: later.model }
  pure val edited = { model: "d", effort: "high" }
  pure val partial = { model: "b", effort: "low" }

  pure def withFields(base: Profile,updates: Profile): Profile = {
    model: if (updates.model == "") base.model else updates.model,
    effort: if (updates.effort == "") base.effort else updates.effort
  }
  pure def matchesFields(actual: Profile,wanted: Profile): bool =
    wanted != empty and withFields(actual,wanted) == actual


  pure val replacement = { ...desired, model: "b2" }
  pure val catalogs = Set("unique","remapped","missing","ambiguous","unread")
  pure def resolve(p: Profile, catalog: str): Profile =
    if (p != alias) p else if (catalog == "unique") desired else if (catalog == "remapped") replacement else empty
  type Auth = { room: int, member: int, issuer: int, sid: int }
  pure val auth = { room: 1, member: 1, issuer: 1, sid: 1 }
  type Context = { auth: Auth, endpoint: int }
  pure val context = { auth: auth, endpoint: 1 }

  type Transfer = { room: int, member: int, sid: int, holder: int, root: int, lease: int }
  pure val noTransfer = { room: 0, member: 0, sid: 0, holder: 0, root: 0, lease: 0 }
  type Choice = { id: int, at: int, auth: Auth, wanted: Profile }
  pure val none = { id: 0, at: -1, auth: auth, wanted: empty }
  pure val original = { id: 1, at: 0, auth: auth, wanted: prior }

  type Ticket = { scope: Context, revision: int, choice: Choice, actual: Profile }
  pure val blank = { scope: context, revision: 0, choice: none, actual: empty }
  type Remote = { phase: str, id: int, endpoint: int, worker: int, sid: int, value: Profile }
  pure val free = { phase: "", id: 0, endpoint: 0, worker: 0, sid: 0, value: empty }
  type State = {
    host: str, owner: bool, member: bool, issuer: bool, enabled: bool, paused: bool, busy: bool,
    blocker: str, scope: Context, revision: int, serial: int, now: int, catalog: str,
    intent: Choice, last: Choice, queued: Choice, resolved: Profile, status: str, code: str, submitting: bool, warning: bool,
    unknownAt: int, failedAt: int, due: int, attempts: int, evidence: Choice, verified: Context, dirty: bool,
    foreground: bool, returned: bool, change: Choice, actual: Profile, reported: Profile, lastResolved: Profile,
    root: int, lease: int, transfer: Transfer,
    stage: str, ticket: Ticket, requestId: int, retiredId: int, worker: int,
    wire: Remote, writes: int, issued: Set[int], checks: int,
    preparing: bool, sends: int
  }
  pure def initial(host: str): State = {
    host: host, owner: true, member: true, issuer: true, enabled: true, paused: false, busy: false,
    blocker: "", scope: context, revision: 1, serial: 1, now: 0, catalog: "unique",
    intent: original, last: original, queued: none, resolved: prior, status: "applied", code: "", submitting: false, warning: false,
    unknownAt: -1, failedAt: -1, due: 0, attempts: 0, evidence: none, verified: context, dirty: false,
    foreground: false, returned: false, change: none, actual: prior, reported: prior, lastResolved: prior,
    root: 1, lease: 0, transfer: noTransfer,
    stage: "", ticket: blank, requestId: 0, retiredId: 0, worker: 1,
    wire: free, writes: 0, issued: Set(), checks: 0,
    preparing: false, sends: 0
  }
  pure val agy = initial("agy")
  pure def managed(s: State): bool = s.owner and s.member
  pure def ready(s: State): bool =
    managed(s) and s.enabled and not(s.paused or s.busy or s.foreground) and s.blocker == "" and s.transfer == noTransfer

  pure def localAuth(a: Auth): Auth = { ...a, issuer: 0 }
  pure def local(c: Choice): bool = c.auth.issuer == 0
  pure def authorized(s: State,c: Choice): bool =
    managed(s) and c != none and (if (local(c)) c.auth == localAuth(s.scope.auth) else s.issuer and c.auth == s.scope.auth)
  pure def sameContext(s: State,previous: Context): bool =
    previous == s.scope or local(s.intent) and previous.endpoint == s.scope.endpoint and
      localAuth(previous.auth) == localAuth(s.scope.auth)
  pure def writable(s: State): bool = ready(s) and authorized(s,s.intent) and changing.contains(s.host)
  pure def unavailable(s: State): bool = s.wire != free or s.stage != ""


  pure def awaitingCatalog(s: State): bool = s.code == "catalog_miss"
  pure def needsRead(s: State): bool =
    s.submitting or s.evidence != none or s.returned or
      (not(awaitingCatalog(s)) and (s.status == "unknown" or s.dirty or
        (s.status == "applied" and not(sameContext(s,s.verified)))))
  pure def snapshot(s: State): Ticket =
    { scope: s.scope, revision: s.revision, choice: s.intent, actual: s.actual }
  pure def active(s: State): bool =
    ready(s) and sameContext(s,s.ticket.scope) and s.ticket.revision == s.revision and s.ticket.choice == s.intent

  pure def release(s: State): State =
    { ...s, stage: "", ticket: blank, wire: if (s.wire.phase == "running") s.wire else free,
      retiredId: if (s.stage == "prepared") s.ticket.revision else s.retiredId }
  pure def revise(s: State): State = { ...s, revision: s.revision+1 }
  pure def clearIssue(s: State): State =
    { ...s, code: "", warning: false, failedAt: -1, unknownAt: -1, submitting: false, due: 0, attempts: 0,
      requestId: if (s.evidence == none) 0 else s.requestId }
  pure def expected(s: State): Profile =
    if (s.resolved != empty) s.resolved else resolve(s.intent.wanted,s.catalog)

  pure def currentChoice(s: State): Choice =
    if (s.queued != none) s.queued else if (authorized(s,s.intent)) s.intent else none
  pure def choose(s: State,c: Choice): State = {
    val reset = c.wanted == empty

    revise({ ...clearIssue(s), intent: if (reset) none else c, status: if (reset) "" else "pending",
      change: if (s.change.id < c.id) none else s.change,
      last: if (reset) none else s.last, queued: none, resolved: empty, lastResolved: if (reset) empty else s.lastResolved })
  }
  pure def command(s: State,p: Profile,authority: Auth): State = {
    val wanted = if (p == empty) empty else withFields(currentChoice(s).wanted,p)
    val c = { id: s.serial+1, at: s.now, auth: authority, wanted: wanted }
    val t = { ...s, serial: c.id }
    if (not(authorized(s,c)) or (p != empty and not(changing.contains(s.host))) or
      (p == alias and s.host != "agy")) s

    else if (s.intent == none and s.evidence != none and not(s.returned or s.foreground)) choose(t,c)
    else if (unavailable(s) or needsRead(s) or s.queued != none) { ...t, queued: c, attempts: 0, due: 0 }
    else choose(t,c)
  }
  pure def failed(s: State,code: str): State =
    { ...clearIssue(s), code: code, status: "failed", failedAt: s.now }
  pure def unknown(s: State): State =
    { ...clearIssue(s), status: "unknown", code: if (s.host == "agy") "agy_profile_unverified" else "timeout",
      submitting: s.host != "agy" and s.submitting, requestId: s.requestId,
      unknownAt: if (s.unknownAt >= 0) s.unknownAt else s.now, due: if (s.host == "agy" and s.queued == none) s.now+5000 else 0 }
  pure def applied(s: State,choice: Choice,mismatch: bool): State =
    { ...clearIssue(s), status: "applied", warning: mismatch, intent: choice, last: choice,
      verified: s.scope, reported: s.actual, dirty: false,
      resolved: if (choice == s.intent) expected(s) else choice.wanted,
      lastResolved: if (choice == s.intent) expected(s) else choice.wanted }
  pure def verify(s: State): State = {
    val t = { ...s, dirty: false, returned: false, change: none, evidence: none, requestId: 0, verified: s.scope, reported: s.actual }
    val wanted = expected(s)
    val matches = matchesFields(s.actual,wanted)

    val newer = s.returned and s.change.id == s.serial and s.change.id > s.intent.id and s.change.id > s.queued.id

    if (newer and s.host == "agy" and s.catalog == "unread") { ...s, reported: s.actual }
    else if (newer and matchesFields(s.actual,s.change.wanted)) {


      val choice = currentChoice(s)
      val merged = withFields(choice.wanted,s.change.wanted)
      val mismatch = not(matchesFields(s.actual,merged))
      val waiting = mismatch and authorized(s,choice) and (s.queued != none or s.status == "pending" and not(s.submitting))
      if (waiting) choose(t,{ ...s.change, auth: choice.auth, wanted: merged })
      else applied({ ...t, queued: none },{ ...s.change, auth: localAuth(s.scope.auth), wanted: merged },mismatch)
    }
    else if (s.evidence != none or not(authorized(s,s.intent)) or awaitingCatalog(s)) t

    else if (wanted == empty and (s.submitting or s.status == "unknown" or s.status == "applied")) {

      if (s.queued.id > s.intent.id and authorized(s,s.queued)) choose(t,s.queued)
      else if (s.catalog == "unread") { ...t, dirty: s.status == "applied" }
      else failed(t,"agy_profile_unsupported")
    }

    else if (matches) applied(t,s.intent,false)
    else if (s.submitting or s.status == "unknown")
      failed(t,if (s.host == "agy" and s.actual.model == wanted.model) "agy_profile_unapplied" else "not_applied")
    else if (s.status == "applied") applied(t,s.intent,true)
    else t
  }
  pure def finishRead(s: State): State = {
    val t = release(s)
    if (not(active(s)) or s.ticket.actual != s.actual) t
    else {
      val checked = verify(t)

      if (needsRead(checked)) checked
      else { ...checked, attempts: 0,
        due: if (checked.intent.id == s.intent.id and s.evidence == none and s.queued == none) s.now+5000 else 0 }
    }
  }

  pure def delay(attempt: int): int =
    [5000,5000,5000,10000,20000,40000,80000,160000,300000].nth(if (attempt > 8) 8 else attempt)
  pure def synchronize(s: State): State =
    if (not(ready(s)) or unavailable(s)) s
    else if (needsRead(s)) {
      if (s.now < s.due) s
      else { ...s, stage: "read", ticket: snapshot(s), checks: s.checks+1,
        attempts: s.attempts+1, due: s.now+delay(s.attempts+1) }
    }
    else if (s.queued != none) {
      if (authorized(s,s.queued)) choose(s,s.queued) else { ...s, queued: none }
    }
    else if (writable(s) and (s.status == "pending" or awaitingCatalog(s))) {
      val resolved = resolve(s.intent.wanted,s.catalog)
      if (s.host == "agy" and s.catalog == "unread")
        (if (awaitingCatalog(s)) s else { ...unknown(s), code: "catalog_miss", due: 0 })
      else if (resolved == empty) (if (s.status == "failed") s else failed(s,"catalog_miss"))
      else {


        val nextCall = revise(clearIssue(s))
        { ...nextCall, status: "pending", stage: "prepared", submitting: true, ticket: snapshot(nextCall),
          requestId: nextCall.revision, resolved: resolved }
      }
    }
    else s

  pure def ownsAttempt(s: State,id: int): bool =
    s.stage == "prepared" and s.wire == free and id == s.ticket.revision and id == s.requestId
  pure def unsentFor(s: State,id: int): State =
    if (not(ownsAttempt(s,id))) s
    else if (s.evidence != none and s.ticket.choice == s.evidence)
      release({ ...s, evidence: none, requestId: 0 })
    else if (s.evidence == none and s.ticket.choice == s.intent and authorized(s,s.intent))
      release({ ...s, submitting: false, resolved: empty, requestId: 0 })
    else release(s)
  pure def unsent(s: State): State = unsentFor(s,s.ticket.revision)
  pure def remote(s: State,value: Profile): Remote = {
    phase: "running", id: s.intent.id, endpoint: s.scope.endpoint, worker: s.worker, sid: s.scope.auth.sid, value: value
  }
  pure def issueChoice(s: State,request: Remote): State =
    { ...s, wire: request, stage: "rpc", writes: s.writes+1, issued: s.issued.union(Set(request.id)) }
  pure def invokeFor(s: State,id: int): State =
    if (not(ownsAttempt(s,id))) s
    else if (not(active(s) and writable(s))) unsentFor(s,id)
    else issueChoice(s,remote(s,expected(s)))
  pure def invoke(s: State): State = invokeFor(s,s.ticket.revision)

  pure def satisfied(s: State): State =
    if (s.host != "agy" or not(ownsAttempt(s,s.ticket.revision)) or
      not(matchesFields(s.actual,resolve(s.ticket.choice.wanted,s.catalog)))) s
    else if (active(s)) applied(release(s),s.intent,false)
    else unsent(s)
  pure val results = Set("mutate","partial","reject","unchanged")
  pure def writing(s: State): bool = s.stage == "rpc" or s.stage == "oldRpc"

  pure def replaced(s: State): State =
    revise({ ...s, stage: if (writing(s)) "oldRpc" else s.stage })
  pure def oldResult(s: State): State = { ...unknown(release(s)), due: 0 }
  pure def execute(s: State,e: str): State = {
    val same = s.wire.endpoint == s.scope.endpoint and s.wire.worker == s.worker and s.wire.sid == s.scope.auth.sid
    val result = if (e == "partial") { ...s.actual, model: s.wire.value.model } else withFields(s.actual,s.wire.value)
    if (s.wire.phase != "running" or e == "partial" and s.host != "agy") s

    else { ...s, wire: if (writing(s)) { ...s.wire, phase: e } else free,
      actual: if (same and (e == "mutate" or e == "partial")) result else s.actual }
  }
  pure def reply(s: State): State = {
    val t = release(s)
    if (s.wire == free or s.wire.phase == "running") s
    else if (s.stage == "oldRpc") oldResult(s)
    else if (s.stage != "rpc" or not(active(s)) or s.wire.id != s.intent.id) t
    else if (s.wire.phase == "reject") failed(t,"rejected")

    else if (s.wire.phase == "partial") { ...failed(t,"agy_profile_unapplied"), reported: s.actual, requestId: s.requestId }
    else applied(t,s.intent,not(matchesFields(s.actual,s.wire.value)))
  }
  pure def lost(s: State): State =
    if (s.stage == "oldRpc") oldResult(s)
    else if (s.stage != "rpc") s
    else if (active(s)) unknown(release(s))
    else release(s)


  pure val departures = Set("leave","issuerLeave","archive")
  pure val revocations = departures.union(Set("ownerUser","switch"))
  pure def retainEvidence(s: State): bool =
    s.submitting or s.status == "unknown" and not(awaitingCatalog(s)) or
    s.code == "agy_profile_unapplied" and s.requestId != 0
  pure def revoke(s: State,e: str): State = {
    val a = s.scope.auth
    val nextAuth = if (e == "switch") { ...a, sid: a.sid+1 }
      else if (e == "archive") { ...a, room: a.room+1 }
      else if (e == "issuerLeave") { ...a, issuer: a.issuer+1 }
      else { ...a, member: a.member+1 }


    val sameSession = departures.contains(e)
    val saved = if (not(sameSession)) none else if (local(s.last))
      { ...s.last, auth: { ...s.last.auth, issuer: -1 } } else s.last
    val evidence = if (not(sameSession)) none else if (retainEvidence(s)) s.intent else s.evidence
    val queued = if (e == "issuerLeave" and local(s.queued)) s.queued else none
    val returned = e == "issuerLeave" and s.returned
    val t = revise(clearIssue(if (sameSession and s.stage == "prepared") s else release(s)))

    if (e == "issuerLeave" and local(s.intent))
      { ...s, issuer: false, scope: { ...s.scope, auth: nextAuth }, queued: queued }
    else { ...t, owner: s.owner and e != "ownerUser", member: s.member and not(Set("leave","archive").contains(e)),
      issuer: s.issuer and e != "issuerLeave", scope: { ...s.scope, auth: nextAuth },
      intent: saved, queued: queued, last: saved, resolved: if (saved == none) empty else s.lastResolved,
      lastResolved: if (saved == none) empty else s.lastResolved, status: if (saved == none) "" else "applied",
      evidence: evidence, requestId: if (evidence != none) s.requestId else 0, dirty: saved != none or returned,
      foreground: e == "issuerLeave" and s.foreground, returned: returned,
      transfer: if (e == "issuerLeave") s.transfer else noTransfer,
      change: if (e == "issuerLeave") s.change else none, preparing: false }
  }
  pure def transfer(s: State): Transfer =
    { room: s.scope.auth.room, member: s.scope.auth.member, sid: s.scope.auth.sid,
      holder: s.scope.endpoint, root: s.root, lease: s.lease }
  pure val invalidRoutes = Set("oldLease","wrongHolder","foreignRoot","foreignSid","foreignSeat","foreignRoom")
  pure def claim(s: State,e: str): Transfer = {
    val a = transfer(s)
    if (e == "oldLease") { ...a, lease: a.lease-1 }
    else if (e == "wrongHolder") { ...a, holder: a.holder+1 }
    else if (e == "foreignRoot") { ...a, root: a.root+1 }
    else if (e == "foreignSid") { ...a, sid: a.sid+1 }
    else if (e == "foreignSeat") { ...a, member: a.member+1 }
    else if (e == "foreignRoom") { ...a, room: a.room+1 }
    else a
  }


  pure def register(s: State,e: str): State =
    if (s.host != "agy" or not(s.returned and managed(s)) or s.transfer == noTransfer or
      claim(s,e) != s.transfer) s

    else replaced({ ...s, transfer: noTransfer, scope: { ...s.scope, endpoint: s.scope.endpoint+1 },
      dirty: true, preparing: false, due: 0, attempts: 0, actual: if (e == "resumeDefaults") prior else s.actual })
  pure val cuts = Set("restart","handoff","upgrade")
  pure val barriers = Set("disable","pause","busy","preparing","retiring","restarting","permissionHeld")
  pure val commands = Map("set" -> desired,"setAlias" -> alias,"setLater" -> later,"setLocal" -> later,"setModel" -> modelOnly,"reset" -> empty)
  pure val reads = Set("status","get","doctor","oldResult","otherSession","staleLease","wrongMember","oldObservation")
  pure val times = Map("ms" -> 1,"early" -> 4999,"tick" -> 5000,"quiet" -> 300000)
  pure val events = cuts.union(revocations).union(barriers).union(commands.keys()).union(results).union(reads).union(invalidRoutes)
    .union(times.keys()).union(catalogs).union(Set("sync","invoke","lateInvoke","reply","lost","read","readFailed","incomplete","cached","preSendBusy","preflightMiss",
      "satisfied","seal","workerMatch",
      "enable","resume","idle","clear","rejoin","issuerJoin","ownerManaged","endpoint","reconnect","worker",
      "takeover","userChange","userEffort","return","resumeAcp","resumeDefaults","observed","hostMatch","prepare","dispatch","turnDone"))

  pure def deliverable(s: State): bool = ready(s) and not(unavailable(s))

  pure def reconnect(s: State): State =
    replaced({ ...s, preparing: false, attempts: 0, due: if (s.attempts == 0 and s.status != "unknown") s.due else 0 })

  pure def recover(s: State): State = {
    val t = release(if (s.submitting and s.status == "pending") unknown(s) else s)
    revise({ ...t, preparing: false, attempts: 0, blocker: if (s.blocker == "seal") "" else s.blocker,
      due: if (t.status == "unknown" and t.host == "agy" and not(t.returned or awaitingCatalog(t)) and
        t.queued == none and t.evidence == none) t.unknownAt+5000 else 0 })
  }
  pure def advance(s: State,e: str): State =
    if (times.keys().contains(e)) { ...s, now: s.now+times.get(e) }
    else if (cuts.contains(e)) recover(s)
    else if (revocations.contains(e)) revoke(s,e)
    else if (e == "seal") revise({ ...release(s), blocker: "seal", preparing: false })
    else if (s.blocker == "seal") (if (results.contains(e)) execute(s,e) else s)
    else if (e == "rejoin" and not(s.member)) revise({ ...s, member: true })
    else if (e == "issuerJoin" and not(s.issuer)) { ...s, issuer: true }
    else if (e == "ownerManaged" and not(s.owner)) revise({ ...s, owner: true })
    else if (e == "endpoint") reconnect({ ...s, scope: { ...s.scope, endpoint: s.scope.endpoint+1 },
      dirty: s.returned or not(awaitingCatalog(s)) and Set("applied","failed").contains(s.status),
      change: none, transfer: noTransfer })
    else if (e == "reconnect") reconnect(s)
    else if (Set("worker","workerMatch").contains(e) and s.host == "claudeChild")
      reconnect({ ...s, worker: s.worker+1, actual: if (e == "workerMatch") desired else prior })
    else if (e == "resumeAcp" or e == "resumeDefaults" or invalidRoutes.contains(e)) register(s,e)
    else if (e == "disable" or e == "enable") revise({ ...s, enabled: e == "enable", preparing: s.preparing and e == "enable" })
    else if (e == "pause" or e == "resume") revise({ ...s, paused: e == "pause", preparing: s.preparing and e == "resume" })
    else if (e == "busy" or e == "idle" or e == "turnDone") revise({ ...s, busy: e == "busy", preparing: s.preparing and e != "busy" })
    else if (barriers.contains(e) or e == "clear") revise({ ...s, blocker: if (e == "clear") "" else e,
      preparing: s.preparing and e == "clear" })
    else if (catalogs.contains(e) and s.host == "agy" and s.catalog != e)
      revise({ ...s, catalog: e })
    else if (commands.keys().contains(e)) command(s,commands.get(e),if (e == "setLocal") localAuth(s.scope.auth) else s.scope.auth)
    else if (e == "sync") synchronize(s)
    else if (e == "invoke") invoke(s)
    else if (e == "lateInvoke") invokeFor(s,s.retiredId)
    else if (e == "satisfied") satisfied(s)
    else if (e == "preSendBusy") unsent(s)
    else if (e == "preflightMiss" and s.host == "agy" and ownsAttempt(s,s.ticket.revision))
      (if (active(s)) revise({ ...unknown(unsent(s)), code: "catalog_miss", catalog: "unread", due: 0 }) else unsent(s))
    else if (results.contains(e)) execute(s,e)
    else if (e == "lost") lost(s)
    else if (e == "reply") reply(s)
    else if (e == "read" and s.stage == "read") finishRead(s)

    else if (Set("readFailed","incomplete","cached").contains(e) and s.stage == "read") release(s)

    else if (e == "takeover" and managed(s) and not(s.foreground) and s.transfer == noTransfer) {
      val opened = revise({ ...s, foreground: true, returned: false, preparing: false, lease: s.lease+1 })
      { ...opened, transfer: if (s.host == "agy") transfer(opened) else noTransfer }
    }
    else if (e == "userChange" and managed(s) and s.foreground and (s.host != "agy" or s.transfer != noTransfer))
      revise({ ...s, actual: edited, change: { id: s.serial+1, at: s.now, auth: s.scope.auth, wanted: edited },
        serial: s.serial+1 })
    else if (e == "userEffort" and managed(s) and s.foreground and Set("codex","claudeChild").contains(s.host) and
      s.actual.effort != edited.effort and (s.queued != none or s.intent != none))
      revise({ ...s, actual: { ...s.actual, effort: edited.effort }, serial: s.serial+1,
        change: { id: s.serial+1, at: s.now, auth: s.scope.auth, wanted: { ...empty, effort: edited.effort } } })
    else if (e == "return" and s.foreground)
      revise({ ...s, foreground: false, returned: true, dirty: true, due: 0, attempts: 0 })
    else if (e == "hostMatch" and managed(s) and not(unavailable(s)) and s.intent != none and
      expected(s) != empty) revise({ ...s, actual: withFields(s.actual,expected(s)) })

    else if (e == "observed" and ready(s) and not(unavailable(s) or s.submitting or s.returned or s.dirty) and
      authorized(s,s.intent) and Set("applied","unknown","failed").contains(s.status) and
      matchesFields(s.actual,expected(s)))
      applied(s,s.intent,false)
    else if (e == "prepare" and ready(s)) { ...s, preparing: true }
    else if (e == "dispatch" and s.preparing and deliverable(s))
      { ...s, preparing: false, sends: s.sends+1, busy: true }
    else s
  pure def path(s: State,es: List[str]): State = es.foldl(s,(a,e) => advance(a,e))
  pure def code(s: State): str =
    if (not(managed(s)) or s.foreground) ""

    else if (s.queued != none and (s.warning or s.status == "failed")) ""
    else if (s.warning) "verification"
    else if (s.status == "failed") s.code
    else if (s.status == "unknown" and s.now-s.unknownAt >= 300000)
      (if (s.host == "agy") "AGY_PROFILE_UNKNOWN" else "profile_unknown")
    else if (s.status == "pending" and s.now-s.intent.at >= 300000) "profile_pending" else ""
  type View = {
    status: str, requested: Profile, effective: Profile, queued: bool, submitting: bool, evidence: bool, code: str,
    unknownAt: int, failedAt: int, changing: bool, verifying: bool, deliveryHeld: bool,
    writes: int, reads: int, sends: int, waitingForHost: bool, awaitingAcp: bool, generation: int
  }
  pure def project(s: State): View = {
    status: if (managed(s)) s.status else "", requested: if (managed(s)) s.intent.wanted else empty,
    effective: s.reported, queued: s.queued != none, submitting: s.submitting, evidence: s.evidence != none, code: code(s),
    unknownAt: s.unknownAt, failedAt: s.failedAt, changing: s.wire != free, verifying: s.stage == "read",
    deliveryHeld: ready(s) and not(advance(s,"prepare").preparing), writes: s.writes, reads: s.checks, sends: s.sends,
    waitingForHost: s.preparing and unavailable(s), awaitingAcp: s.returned and s.transfer != noTransfer,
    generation: s.scope.endpoint
  }
  pure def legal(s: State,e: str): bool = {
    val t = advance(s,e)
    val v = project(t)
    val independent = e == "issuerLeave" and local(s.intent)
    and {
      not(v.deliveryHeld), t.writes == t.issued.size(),
      (e == "lateInvoke") implies t == s,
      awaitingCatalog(t) implies (t.host == "agy" and not(t.submitting or t.issued.contains(t.intent.id))),
      (t.writes > s.writes) implies (e == "invoke" and ownsAttempt(s,s.ticket.revision) and s.submitting and
        writable(s) and active(s) and not(s.issued.contains(s.intent.id))),
      (results.contains(e) and s.wire.worker != s.worker) implies t.actual == s.actual,
      writing(s) implies (s.wire != free and s.submitting and s.wire.id == s.intent.id),
      (t.wire != free and t.wire.phase != "running") implies writing(t),
      invalidRoutes.contains(e) implies t == s,
      (s.transfer != noTransfer and e == "sync") implies t == s,
      (t.scope.endpoint != s.scope.endpoint and t.change != none) implies
        (s.returned and s.transfer == transfer(s) and Set("resumeAcp","resumeDefaults").contains(e)),
      (s.stage == "prepared" and e == "invoke" and t.writes == s.writes) implies
        (not(t.submitting) and t.status == s.status and t.intent == s.intent),
      (s.submitting and commands.keys().contains(e)) implies (t.intent == s.intent and t.submitting),
      (cuts.contains(e) and s.submitting and s.status == "pending") implies
        (t.status == "unknown" and t.unknownAt == s.now and needsRead(t) and t.writes == s.writes),
      (t.status == "unknown") implies (t.unknownAt >= t.intent.at and (t.host != "agy" or not(t.submitting))),
      (t.status == "failed") implies (t.failedAt >= t.intent.at and not(t.warning or t.submitting)),
      (t.status == "failed" and t.queued == none and managed(t) and not(t.foreground)) implies v.code == t.code,
      t.foreground implies v.code == "",
      (s.status == "failed" and t.status == "failed" and s.intent == t.intent) implies t.failedAt == s.failedAt,
      (t.warning) implies (t.status == "applied" and managed(t)),
      (e == "reply" and not(active(s)) and s.stage != "oldRpc") implies
        (s.intent == t.intent and s.status == t.status and s.submitting == t.submitting),
      (s.stage == "oldRpc" and (e == "lost" or e == "reply" and s.wire.phase != "running")) implies
        (t.intent == s.intent and t.queued == s.queued and t.reported == s.reported and t.status == "unknown" and
          needsRead(t) and t.unknownAt == s.now and not(awaitingCatalog(t))),
      (not(managed(t))) implies (v.code == "" and v.status == "" and t.queued == none),
      revocations.contains(e) implies t.queued == (if (e == "issuerLeave" and local(s.queued)) s.queued else none),
      independent implies (t.intent == s.intent and t.status == s.status and t.submitting == s.submitting and
        t.evidence == s.evidence and t.requestId == s.requestId),
      (revocations.contains(e) and not(independent)) implies (not(t.warning or t.submitting) and
        needsRead(t) == (t.intent != none or t.evidence != none or t.returned) and
        (departures.contains(e) or t.evidence == none)),
      (departures.contains(e) and not(independent)) implies
        (if (retainEvidence(s)) t.evidence == s.intent and t.requestId == s.requestId else t.evidence == s.evidence),
      (s.evidence != none and t.evidence == none and not(Set("switch","ownerUser","read").contains(e))) implies
        (ownsAttempt(s,s.ticket.revision) and s.ticket.choice == s.evidence and not(s.issued.contains(s.evidence.id))),
      (t.sends > s.sends) implies (e == "dispatch" and s.preparing and deliverable(s)),
      (s.preparing and e == "dispatch" and ready(s) and s.wire == free and s.stage == "") implies t.sends == s.sends+1,
      (s.stage == "read" and Set("cached","incomplete","readFailed").contains(e)) implies
        (t.status == s.status and t.reported == s.reported and t.submitting == s.submitting and t.evidence == s.evidence),
      (reads.contains(e)) implies t == s,
    }
  }


  pure def rank(s: State): int =
    if (s.wire.phase == "running") 5 else if (s.wire != free) 4
    else if (s.stage == "read") 1 else if (not(needsRead(s))) 0
    else if (s.now < s.due) 3 else 2
  pure def progress(s: State): bool = {
    val fair = if (s.wire.phase == "running") Set("mutate","unchanged")
      else if (s.wire != free) Set("reply")
      else if (s.stage == "read") Set("read")
      else if (s.now < s.due) Set("quiet") else Set("sync")
    val moves = fair.map(e => advance(s,e)).exclude(Set(s))
    rank(s) == 0 or moves.size() > 0 and moves.forall(t => t.writes == s.writes and rank(t) < rank(s))
  }
  pure val pending = advance(agy,"setAlias")
  pure val prepared = synchronize(pending)
  pure val flight = invoke(prepared)
  pure val mutated = execute(flight,"mutate")
  pure val lostResult = path(mutated,["lost","reply"])
  pure val failedPart = path(flight,["partial","reply"])
  pure val mismatch = path(flight,["unchanged","reply"])

  pure def legacy(aliasSubmitted: bool,actual: Profile): State =
    { ...lostResult, status: if (aliasSubmitted) "pending" else "unknown", submitting: aliasSubmitted,
      code: if (aliasSubmitted) "" else lostResult.code, unknownAt: if (aliasSubmitted) -1 else lostResult.unknownAt,
      actual: actual, catalog: "missing", resolved: empty }
  pure val states = Set(agy,pending,prepared,flight,mutated,lostResult,failedPart,mismatch,
    legacy(true,prior),legacy(false,desired),advance(prepared,"busy"),advance(flight,"lost"),
    advance(prepared,"issuerLeave"),advance(mutated,"reconnect"),
    path(prepared,["preSendBusy","sync"]),advance(flight,"setLocal"),path(agy,["setLocal","sync"]),
    path(agy,["unread","setAlias","sync"]),path(flight,["lost","takeover","userChange","return"]),
    path(pending,["takeover","userChange","return","resumeAcp","takeover"]),path(agy,["takeover","userChange","reset"]),
    advance(flight,"disable"),advance(mutated,"setLater"),advance(mutated,"restart"),advance(flight,"leave"),
    advance(flight,"issuerLeave"),advance(mutated,"ownerUser"),advance(agy,"takeover"),
    path(flight,["lost","partial","reply","tick","sync"]),path(flight,["mutate","disable","reply","enable","sync"]),
    path(flight,["lost","reply","restart"]),path(pending,["missing","sync"]),path(agy,["takeover","userChange","return"]))
  var book: State
  var state: View
  var event: str
  action init(host: str): bool = all { book' = initial(host), state' = project(initial(host)), event' = host }
  action oldAlias = all { book' = legacy(false,desired), state' = project(legacy(false,desired)), event' = "legacyAlias" }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }

  run boundariesTest = init("agy").expect(states.forall(s => events.forall(e => legal(s,e))) and
    hosts.forall(host => {
      val s = advance(initial(host),"set")
      val t = path(s,["sync","invoke","mutate","reply"])
      if (host == "claudeNative") s == initial(host) and t.writes == 0
      else t.writes == 1 and t.reported == desired and t.status == "applied"
    }))
  run serializationTest = init("agy").expect(changing.forall(h => {
    val s = path(initial(h),["set","sync","invoke","setLater","sync","invoke"])
    val updated = path(s,["mutate","reply","sync","sync","invoke","mutate","reply"])
    val reset = path(s,["reset","mutate","reply","sync","sync","invoke"])
    and {
      s.writes == 1, s.intent.wanted == desired, s.queued.wanted == later, s.submitting,
      updated.writes == 2, updated.reported == later, updated.issued.size() == 2, updated.queued == none,
      reset.writes == 1, reset.reported == desired, reset.intent == none,
    }
  }))
  run interruptionTest = init("agy").expect(changing.forall(h => cuts.forall(c => {
    val selected = path(initial(h),["set","sync"])
    val before = advance(selected,c)
    val sent = path(selected,["invoke",c])
    val applied = path(sent,["mutate","reply"])
    val unchanged = path(sent,["unchanged","reply"])
    and {
      progress(sent), progress(execute(sent,"mutate")), progress(applied), progress(synchronize(applied)),
      Set(before,unchanged,applied).forall(s => {
        val t = path(s,["tick","sync","read","sync","invoke"])
        t.writes == s.writes and not(t.submitting) and t.status == (if (s.actual == desired) "applied" else "failed")
      }),
    }
  })))
  run lifecycleTest = init("agy").expect(barriers.union(Set("takeover","endpoint")).forall(e => {
    val blocked = advance(prepared,e)
    val ack = path(mutated,[e,"reply"])
    val back = path(ack,["enable","resume","idle","clear","return","resumeAcp","tick","sync","read","sync","invoke"])
    and {
      invoke(blocked).writes == 0, ack.writes == 1, ack.failedAt == -1,
      if (e == "endpoint") ack.status == "unknown" and not(ack.submitting) else ack.submitting,
      back.writes == 1, back.status == "applied", not(back.submitting), back.reported == desired,
    }
  }))
  run unsentTest = init("agy").expect(changing.forall(h => barriers.forall(e => {
    val selected = path(initial(h),["set","sync",e])
    val canceled = advance(selected,"invoke")
    val resumed = path(canceled,["idle","clear","resume","enable","sync","invoke","mutate","reply"])
    val interrupted = path(selected,["restart","idle","clear","resume","enable","tick","sync","read"])
    and {
      canceled.status == "pending", not(canceled.submitting), canceled.writes == 0,
      resumed.writes == 1, resumed.status == "applied", resumed.reported == desired,
      interrupted.writes == 0, interrupted.status == "failed", not(interrupted.submitting),
    }
  })))
  run revokedUnsentTest = init("agy").expect(changing.forall(h => departures.forall(e => {
    val call = path(initial(h),["reset","set","sync"])
    val revoked = advance(call,e)
    val successor = path(revoked,["rejoin","issuerJoin","setModel","endpoint"])
    val foreign = { ...revoked, evidence: { ...call.intent, auth: revoked.scope.auth } }
    val cut = path(revoked,["handoff","preSendBusy","rejoin","issuerJoin","sync","incomplete"])
    val sent = path(call,["invoke",e,"preSendBusy","unchanged","rejoin","issuerJoin","sync","incomplete"])
    val proofs = if (h == "agy") Set("invoke","preSendBusy","preflightMiss") else Set("invoke","preSendBusy")
    and {
      revoked.evidence == call.intent, revoked.intent == none, revoked.writes == 0,
      not(needsRead(path(revoked,["endpoint","invoke"]))),
      unsent(foreign).evidence == foreign.evidence,
      proofs.forall(proof => {
        val released = advance(successor,proof)
        val applied = path(released,["sync","invoke","mutate","reply"])
        and {
          released.evidence == none, released.intent == successor.intent, released.intent.wanted == modelOnly,
          not(needsRead(released)), applied.writes == 1, applied.checks == 0, applied.status == "applied",
          applied.reported == withFields(prior,modelOnly), not(applied.issued.contains(call.intent.id)),
        }
      }),
      cut.writes == 0, sent.writes == 1,
      Set(cut,sent).forall(t => t.evidence == call.intent and needsRead(t) and t.checks == 1 and
        path(t,["sync","invoke"]).writes == t.writes),
    }
  })))
  run attemptIdentityTest = init("codex").expect(changing.forall(h => {
    val first = path(initial(h),["reset","set","sync"])
    val retry = path(first,["preSendBusy","sync"])
    val revoked = advance(retry,"issuerLeave")
    val foreign = { ...revoked, requestId: first.requestId }
    val sealed = path(revoked,["seal","clear"])
    val restored = advance(sealed,"handoff")
    and {
      first.intent == retry.intent, first.requestId != retry.requestId,
      invokeFor(retry,first.requestId) == retry, invoke(retry).writes == 1,
      unsentFor(revoked,first.requestId) == revoked, unsent(foreign) == foreign, unsent(revoked).evidence == none,
      sealed.blocker == "seal", unsentFor(sealed,retry.requestId) == sealed, sealed.evidence == retry.intent,
      unsentFor(restored,retry.requestId) == restored, needsRead(restored),
      path(restored,["issuerJoin","sync","read"]).evidence == none,
    }
  }))


  type Holder = {
    profile: State, ticket: Ticket, lease: int, generation: int, phase: str, offer: Remote,
    tries: int, fields: List[str], sample: Profile
  }
  pure def enqueue(s: State): Holder = {
    profile: s, ticket: s.ticket, lease: s.lease, generation: s.revision, phase: "queued", offer: free,
    tries: 0, fields: [], sample: empty
  }

  pure def declineField(h: Holder): Holder = {
    val s = h.profile
    val t = if (h.fields == []) unsentFor(s,h.ticket.revision)
      else if (s.requestId == h.ticket.revision) lost(s) else s
    { ...h, profile: t, phase: "done", offer: free }
  }
  pure def pumpField(h: Holder): Holder = {
    val s = h.profile
    val first = h.fields == []
    val owned = if (first) ownsAttempt(s,h.ticket.revision) else s.stage == "rpc" and s.wire.phase == "partial"
    if (h.phase != "queued") h
    else if (not(owned and s.submitting and s.ticket == h.ticket and s.requestId == h.ticket.revision and
      s.lease == h.lease and active(s) and writable(s))) declineField(h)
    else {
      val value = if (first) { ...empty, model: s.resolved.model } else { ...empty, effort: s.resolved.effort }
      { ...h, phase: "offered", offer: remote(s,value), tries: h.tries+1 }
    }
  }

  pure def allocated(h: Holder): Holder = {
    val s = h.profile
    val first = h.fields == []

    val call = if (first) issueChoice(s,h.offer) else { ...s, wire: h.offer }
    val started = if (h.generation != h.ticket.revision) { ...call, stage: "oldRpc" } else call
    { ...h, profile: if (s.submitting and s.ticket == h.ticket) started else release(started),
      phase: "running", offer: free, fields: h.fields.append(if (first) "model" else "effort") }
  }
  pure def holderStep(h: Holder,e: str): Holder = {
    val s = h.profile
    if (e == "pump") pumpField(h)

    else if (e == "prefix" and h.phase == "offered") { ...h, phase: "prefix", offer: free }
    else if (e == "confirm" and h.phase == "prefix") { ...h, phase: "queued" }
    else if (e == "accept" and h.phase == "offered") allocated(h)
    else if (e == "fieldOk" and h.phase == "running") {
      val first = h.fields == ["model"]
      val result = execute(s,if (first) "partial" else "mutate")
      if (first and result.stage == "rpc") { ...h, profile: result, phase: "queued", sample: empty }
      else { ...h, profile: reply(result), phase: "done", sample: empty }
    }


    else if (e == "preSendBusy" or e == "exitUnallocated" or e == "lost" and Set("queued","prefix").contains(h.phase))
      (if (Set("queued","prefix","offered").contains(h.phase)) declineField(h) else h)
    else if (e == "seal" or cuts.contains(e) or e == "lost" and Set("offered","running").contains(h.phase)) {
      val pendingCall = if (h.phase == "offered") allocated(h) else h
      { ...pendingCall, profile: advance(pendingCall.profile,e), phase: "done", sample: empty }
    }

    else if (e == "options") { ...h, sample: s.actual }
    else if (e == "read") { ...h, profile: advance(s,if (h.sample != empty and h.sample == s.actual) "read" else "cached") }
    else if (h.phase == "done" and s.wire.phase == "running" and Set("mutate","unchanged").contains(e))
      { ...h, profile: execute(s,e), sample: empty }
    else if (catalogs.contains(e) or revocations.contains(e) or barriers.contains(e) or
      Set("tick","sync","takeover","return","resumeAcp","rejoin","issuerJoin","reconnect","endpoint","renewLease","idle").contains(e)) {
      val t = if (e == "renewLease") reconnect({ ...s, lease: s.lease+1 }) else advance(s,e)

      if (e == "renewLease" or e == "reconnect" or s.scope.endpoint != t.scope.endpoint)
        { ...h, profile: t, generation: t.revision, sample: empty }
      else { ...h, profile: t }
    }
    else h
  }
  pure def holderPath(h: Holder,es: List[str]): Holder = es.foldl(h,(q,e) => holderStep(q,e))
  pure val modelQueue = enqueue(prepared)
  pure val modelPrefix = holderPath(modelQueue,["pump","prefix"])
  pure val effortQueue = holderPath(modelPrefix,["confirm","pump","accept","fieldOk"])
  pure val effortPrefix = holderPath(effortQueue,["pump","prefix"])
  pure val holderWaits = Set(modelQueue,modelPrefix,effortQueue,effortPrefix)

  run holderAdmissionTest = init("agy").expect({
    val wait = holderPath(modelQueue,["tick","sync"])
    val retry = holderPath(modelPrefix,["confirm","pump"])
    val declined = holderStep(modelPrefix,"preSendBusy").profile
    val fresh = path(declined,["sync","lateInvoke"])
    val stale = holderPath(modelPrefix,["remapped","confirm","pump"])
    val freshOffer = pumpField(enqueue(synchronize(stale.profile)))
    and {
      wait.tries == 0, wait.profile.ticket == prepared.ticket, wait.profile.writes == 0,
      modelPrefix.phase == "prefix", modelPrefix.tries == 1, pumpField(modelPrefix) == modelPrefix,
      modelPrefix.profile == prepared, modelPrefix.fields == [],
      retry.phase == "offered", retry.tries == 2, retry.offer.value.model == desired.model,
      retry.profile.requestId == prepared.requestId, retry.profile.ticket == prepared.ticket,
      declined.status == "pending", declined.requestId == 0, declined.resolved == empty, not(needsRead(declined)),
      fresh.intent == prepared.intent, fresh.requestId != prepared.requestId, fresh.writes == 0,
      Set("missing","ambiguous","unread","takeover","leave","issuerLeave","archive").forall(e =>
        path(declined,[e,"sync","invoke"]).writes == 0),
      stale.phase == "done", stale.profile.writes == 0, stale.profile.resolved == empty,
      freshOffer.profile.intent == prepared.intent, freshOffer.profile.requestId != prepared.requestId,
      freshOffer.offer.value.model == replacement.model, freshOffer.offer.value.model != retry.offer.value.model,
    }
  })
  run holderAuthorityTest = init("agy").expect({
    val changes = Set(["missing"],["ambiguous"],["unread"],["remapped"],["remapped","unique"],["renewLease"],
      ["takeover"],["takeover","return","resumeAcp"],["leave","rejoin"],["issuerLeave","issuerJoin"],["archive","rejoin"],
      ["reconnect"],["busy","idle"],["seal","handoff"],["handoff"])
    holderWaits.forall(h => changes.forall(schedule => {
      val blocked = holderPath(holderPath(h,schedule),["confirm","pump","accept","fieldOk"])
      val s = blocked.profile
      val checked = path(s,["return","resumeAcp","tick","sync","read","sync","invoke"])
      and {
        blocked.phase == "done", blocked.tries == h.tries, blocked.fields == h.fields,
        s.writes == h.profile.writes, s.actual == h.profile.actual,
        (h.fields == ["model"]) implies (s.requestId == prepared.requestId and needsRead(s) and
          checked.checks == 1 and checked.reported == partial and checked.writes == 1 and checked.evidence == none),
      }
    }))
  })
  run holderEvidenceTest = init("agy").expect({
    val second = holderPath(effortPrefix,["confirm","pump"])
    val appliedBoth = holderPath(second,["accept","fieldOk"])
    val refused = holderStep(effortPrefix,"preSendBusy").profile
    val checked = path(refused,["tick","sync","read","sync","invoke"])
    and {
      effortQueue.phase == "queued", effortQueue.profile.actual == partial, effortQueue.profile.reported == prior,
      effortPrefix.phase == "prefix", effortPrefix.fields == ["model"], pumpField(effortPrefix) == effortPrefix,
      second.tries == 4, second.offer.value == { ...empty, effort: desired.effort },
      second.profile.ticket == prepared.ticket, second.profile.requestId == prepared.requestId,
      appliedBoth.fields == ["model","effort"], appliedBoth.profile.writes == 1,
      appliedBoth.profile.status == "applied", appliedBoth.profile.reported == desired,
      refused.requestId == prepared.requestId, needsRead(refused), checked.writes == 1,
      checked.reported == partial, checked.code == "agy_profile_unapplied",
      departures.forall(e => {
        val unissued = holderPath(modelQueue,["pump",e,"prefix","confirm","pump"])
        val withdrawn = holderPath(effortQueue,["pump",e,"prefix","confirm","pump"])
        val revoked = path(withdrawn.profile,["rejoin","issuerJoin","sync","incomplete"])
        val settled = path(revoked,["tick","sync","read","sync","invoke"])
        and {
          unissued.fields == [], unissued.profile.evidence == none, unissued.profile.writes == 0,
          withdrawn.fields == ["model"], withdrawn.tries == 3, revoked.evidence == prepared.intent,
          revoked.requestId == prepared.requestId, settled.evidence == none, settled.reported == partial, settled.writes == 1,
        }
      }),
    }
  })
  run holderDisconnectTest = init("agy").expect(holderWaits.forall(h => {
    val offered = holderPath(h,["confirm","pump"])
    val accepted = holderPath(offered,["accept","tick","lost"])
    val successor = holderStep(h,"handoff")
    and {
      Set(holderStep(h,"lost"),holderStep(offered,"exitUnallocated")).forall(stop => {
        val s = stop.profile
        val resumed = path(s,["tick","sync","read","sync","invoke"])
        and {
          stop.phase == "done", stop.fields == h.fields, s.writes == h.profile.writes,
          holderPath(stop,["prefix","confirm","pump","accept","fieldOk"]) == stop,
          if (h.fields == []) s.status == "pending" and s.requestId == 0 and not(needsRead(s)) and
            resumed.requestId != prepared.requestId and resumed.writes == 1 and resumed.checks == 0
          else s.requestId == prepared.requestId and needsRead(s) and
            resumed.reported == partial and resumed.writes == 1 and resumed.checks == 1,
        }
      }),
      successor.fields == h.fields, successor.profile.status == "unknown", needsRead(successor.profile),
      accepted.fields.length() == h.fields.length()+1, accepted.profile.wire.phase == "running",
      accepted.profile.status == "unknown", accepted.profile.unknownAt == 5000, needsRead(accepted.profile),
    }
  }))
  run holderUnconfirmedTest = init("agy").expect(holderWaits.forall(h => {
    val offered = holderPath(h,["confirm","pump"])
    Set(["lost"],["handoff"],["seal","handoff"]).forall(schedule => {
      val cut = holderPath(offered,schedule)
      val late = holderPath(cut,["prefix","confirm","preSendBusy","exitUnallocated","pump","accept"])
      and {
        offered.phase == "offered", late == cut, cut.fields.length() == h.fields.length()+1,
        cut.profile.requestId == prepared.requestId, cut.profile.status == "unknown", needsRead(cut.profile),
        Set("mutate","unchanged").forall(outcome => {
          val t = path(cut.profile,[outcome,"tick","sync","read","sync","invoke"])
          val actual = if (outcome == "unchanged") h.profile.actual else if (h.fields == []) partial else desired
          t.writes == 1 and t.issued == Set(prepared.intent.id) and t.checks == 1 and
            t.reported == actual and t.status == (if (actual == desired) "applied" else "failed")
        }),
      }
    })
  }))
  run holderGenerationTest = init("agy").expect(Set(modelQueue,effortQueue).forall(h =>
    Set("reconnect","renewLease","endpoint").forall(e => {
      val offered = pumpField(h)
      val changed = holderStep(offered,e)
      val early = holderStep(changed,"accept")
      val late = holderPath(offered,["accept",e])
      and {
        changed.generation != offered.generation,
        (e != "endpoint") implies changed.profile.scope == offered.profile.scope,
        (e == "renewLease") implies changed.profile.lease != offered.profile.lease,
        Set(holderPath(changed,["tick","lost"]),holderPath(early,["tick","fieldOk","pump"]),
          holderPath(late,["tick","lost"]),holderPath(late,["tick","fieldOk","pump"])).forall(result => {
          val s = result.profile
          val checked = holderPath(result,["mutate","options","sync","read"]).profile
          and {
            result.phase == "done", result.fields.length() == h.fields.length()+1, result.tries == offered.tries,
            s.status == "unknown", s.unknownAt == 5000, s.reported == prior, not(s.submitting),
            s.requestId == prepared.requestId, needsRead(s), s.due == 0,
            checked.checks == 1, checked.writes == 1, checked.reported == checked.actual, checked.requestId == 0,
          }
        }),
      }
    })))

  run holderTakeoverTest = init("agy").expect(Set(modelQueue,effortQueue).forall(h => {
    val accepted = holderPath(h,["pump","accept"])
    Set(["handoff"],["renewLease","lost"],["takeover","return","resumeAcp","lost"]).forall(schedule => {
      val before = holderPath(holderPath(accepted,schedule),["options","tick","sync","read"])
      and {
        before.sample == h.profile.actual, before.profile.wire.phase == "running", before.profile.checks == 0,
        before.profile.requestId == prepared.requestId, before.profile.status == "unknown",
        Set("mutate","unchanged").forall(outcome => {
          val terminal = holderPath(before,[outcome,"sync","read"])
          val cached = terminal.profile
          val after = holderPath(terminal,["options","tick","sync","read"])
          val settled = path(after.profile,["sync","invoke"])
          and {
            cached.wire == free, cached.checks == 1, cached.requestId == prepared.requestId, needsRead(cached),
            cached.status == "unknown", cached.unknownAt == before.profile.unknownAt, cached.reported == prior,
            settled.checks == 2, settled.writes == 1, settled.requestId == 0, settled.reported == settled.actual,
            settled.status == (if (settled.actual == desired) "applied" else "failed"),
          }
        }),
      }
    })
  }))
  run evidenceFinalityTest = init("agy").expect({
    val fresh = path(failedPart,["endpoint","sync","read"])
    val checked = path(flight,["partial","reconnect","reply","sync","read"])
    val unchanged = path(agy,["reset","set","hostMatch","sync"])
    val withdrawn = path(unchanged,["issuerLeave","endpoint","satisfied"])
    and {
      advance(failedPart,"issuerLeave").evidence == flight.intent,
      Set(fresh,checked).forall(s => s.code == failedPart.code and s.reported == partial and
        advance(s,"issuerLeave").evidence == none),
      satisfied(unchanged).status == "applied", satisfied(unchanged).writes == 0,
      withdrawn.evidence == none, withdrawn.intent == none, withdrawn.writes == 0, not(needsRead(withdrawn)),
    }
  })
  run recoveredWriteTest = init("agy").expect(changing.forall(h => cuts.forall(c => {
    val call = path(initial(h),["set","sync","invoke","quiet"])
    Set(call,advance(call,"reconnect")).forall(s => {
      val acquired = advance(s,c)
      val again = path(acquired,["mutate","early","restart","sync"])
      val done = path(again,["ms","sync","read","sync","invoke"])
      and {
        acquired.status == "unknown", acquired.unknownAt == s.now, code(acquired) == "",
        again.unknownAt == acquired.unknownAt, again.checks == (if (h == "agy") 0 else 1),
        done.checks == 1, done.writes == 1, done.status == "applied", done.reported == desired,
      }
    })
  })))
  run writeGenerationTest = init("codex").expect(changing.forall(h => {
    val call = path(initial(h),["set","sync"])
    val generations = if (h == "claudeChild") Set("reconnect","worker","workerMatch","endpoint") else Set("reconnect","endpoint")
    val outcomes = if (h == "agy") results else results.exclude(Set("partial"))
    generations.forall(g => {
      val before = path(call,[g,"invoke"])
      val late = path(call,["invoke","quiet",g])
      val waiting = path(late,["lost","mutate","sync","incomplete"])
      val almost = { ...waiting, now: waiting.now+299999 }
      and {
        before.writes == 0, not(before.submitting), before.status == "pending",
        (g != "endpoint") implies (late.scope == call.scope and late.revision != call.revision),
        waiting.writes == 1, waiting.status == "unknown", waiting.unknownAt == waiting.now, code(waiting) == "",
        waiting.checks == 1, code(almost) == "",
        code(advance(almost,"ms")) == (if (h == "agy") "AGY_PROFILE_UNKNOWN" else "profile_unknown"),
        outcomes.forall(e => Set([e,g],[g,e]).forall(order => {
          val stale = advance(path(invoke(call),order),"reply")
          val checked = path(stale,["sync","read","sync","invoke"])
          and {
            stale.status == "unknown", stale.reported == prior, stale.intent == call.intent, stale.failedAt == -1,
            stale.submitting == (h != "agy"), needsRead(stale), not(awaitingCatalog(stale)),
            (g == "worker") implies checked.reported == prior,
            (g == "workerMatch") implies checked.reported == desired,
            checked.status == (if (stale.actual == desired) "applied" else "failed"),
            checked.checks == 1, checked.writes == 1, checked.reported == stale.actual,
          }
        })),
      }
    })
  }))
  run missingReplyTest = init("agy").expect(changing.forall(h => cuts.forall(c => {
    val call = path(initial(h),["set","sync","invoke"])
    val outcomes = if (h == "agy") results else results.exclude(Set("partial"))
    outcomes.forall(e => Set([e,"lost",c],["lost",e,c],["lost",c,e],[e,c],[c,e]).forall(schedule => {
      val arrived = path(call,schedule)
      val requested = path(arrived,["prepare","tick","sync"])
      val delivered = path(requested,["read","dispatch"])
      and {
        arrived.wire == free, arrived.writes == 1, needsRead(arrived), progress(arrived),
        requested.stage == "read", project(requested).waitingForHost,
        delivered.sends == 1, delivered.writes == 1, delivered.checks == 1,
        not(delivered.submitting or project(delivered).waitingForHost),
        delivered.status == (if (e == "mutate") "applied" else "failed"),
      }
    }))
  })))
  run revokeTest = init("codex").expect(changing.forall(h => revocations.forall(e => {
    val activeCall = path(initial(h),["set","sync","invoke"])
    val revoked = path(activeCall,["setLater",e,"mutate","reply"])
    val rejoined = path(revoked,["rejoin","issuerJoin","ownerManaged","sync","read","sync","invoke"])
    and {
      revoked.queued == none, not(revoked.warning or revoked.submitting),
      if (departures.contains(e))
        revoked.evidence == activeCall.intent and rejoined.checks == 1 and rejoined.verified == rejoined.scope and rejoined.reported == desired
      else revoked.evidence == none and rejoined.checks == 0 and rejoined.intent == none and rejoined.reported == prior,
      rejoined.writes == 1, rejoined.evidence == none, rejoined.status != "pending",
      not(authorized(rejoined,activeCall.intent)),
    }
  })))
  run independentAuthorityTest = init("codex").expect(changing.forall(h => {
    val adopted = path(initial(h),["takeover","userChange","return","resumeAcp","sync","read"])
    val kept = path(adopted,["issuerLeave","sync","read"])
    val first = path(initial(h),["setLocal","sync","invoke","setModel","issuerLeave"])
    val queued = path(initial(h),["set","sync","invoke","setLocal","issuerLeave"])
    val applied = path(queued,["mutate","sync","read","sync","sync","invoke","mutate","reply"])
    and {
      local(adopted.intent), kept.intent == adopted.intent, kept.checks == adopted.checks, not(needsRead(kept)),
      path(kept,["issuerJoin","setModel"]).intent.wanted == withFields(edited,modelOnly),
      first.queued == none, first.submitting, path(first,["mutate","reply"]).reported == later,
      local(queued.queued), queued.evidence != none, applied.writes == 2, applied.reported == later,
    }
  }))
  run takeoverTest = init("agy").expect(hosts.forall(h => {
    val fresh = initial(h)
    val selected = advance(fresh,"set")
    Set(fresh,selected,path(selected,["sync","invoke","reject","reply"])).forall(s => {
      val foreground = path(s,["takeover","userChange"])
      val returned = path(foreground,["return","resumeAcp","sync","read"])
      val newer = path(foreground,["setLater","return","resumeAcp","sync","read"])
      and {
        returned.status == "applied", returned.reported == edited, returned.intent.wanted == edited,
        not(returned.warning), returned.writes == s.writes,
        (h != "claudeNative") implies (newer.status == "pending" and newer.intent.wanted == later),
      }
    })
  }) and path(lostResult,["takeover","userChange","return","resumeAcp","sync","read"]).intent.wanted == edited)
  run consecutiveReturnsTest = init("agy").expect(hosts.forall(h => cuts.forall(c => {
    val touched = path(initial(h),["setLater","takeover","userChange"])
    val reset = path(touched,["reset",c,"return","resumeAcp","sync","read","sync","invoke"])
    val repeated = path(touched,["return",c,"resumeAcp","takeover","return","resumeAcp","sync","read","sync","invoke"])
    val newer = path(touched,["reset","userChange","return","resumeAcp","sync","read"])
    and {
      reset.intent == none, reset.status == "", reset.last == none, reset.reported == edited, reset.writes == 0,
      repeated.intent.wanted == edited, repeated.reported == edited, repeated.writes == 0, not(repeated.warning),
      newer.intent.wanted == edited, newer.intent.id > touched.change.id,
    }
  })))
  run successorTest = init("agy").expect(Set(pending,lostResult,agy,legacy(true,desired)).forall(s => cuts.forall(c => {
    val closed = path(s,["takeover","userChange","return",c])
    val adopted = path(closed,["resumeAcp","sync","read","sync","invoke"])
    val selected = path(closed,["setLater","resumeAcp","sync","read","sync","sync","invoke","mutate","reply"])
    val unrelated = path(closed,["endpoint","resumeAcp","sync","read"])
    and {
      project(closed).awaitingAcp, synchronize(closed) == closed,
      invalidRoutes.forall(e => advance(closed,e) == closed),
      adopted.intent.wanted == edited, adopted.reported == edited, adopted.writes == s.writes,
      adopted.scope.endpoint == s.scope.endpoint+1, not(adopted.warning or adopted.submitting),
      selected.status == "applied", selected.writes == s.writes+1, selected.reported == later,
      unrelated.intent.wanted != edited, path(closed,["resumeDefaults","sync","read"]).intent.wanted != edited,
      Set("leave","archive","switch","ownerUser").forall(e => {
        val changed = path(closed,[e,"rejoin","ownerManaged","resumeAcp","sync","read"])
        changed.transfer == noTransfer and changed.intent.wanted != edited
      }),
    }
  })))
  run supersedeTest = init("agy").expect(Set(true,false).forall(marked => Set(prior,desired).forall(actual =>
    Set("missing","ambiguous").forall(catalog => Set("setLater","reset").forall(cmd => {
      val old = legacy(marked,actual)
      val check = path(old,["upgrade",catalog,cmd,"tick","sync"])
      val incomplete = path(check,["cached","tick","sync","incomplete"])
      val selected = path(incomplete,["tick","sync","read"])
      val settled = path(selected,["sync","invoke","mutate","reply"])
      and {
        incomplete.intent == old.intent, incomplete.status == "unknown", not(incomplete.submitting), incomplete.writes == old.writes,
        selected.reported == actual, selected.queued == none, not(selected.submitting or selected.warning),
        selected.writes == old.writes, selected.intent.wanted == commands.get(cmd),
        if (cmd == "reset") settled.writes == old.writes and settled.reported == actual and settled.intent == none
        else settled.writes == old.writes+1 and settled.reported == later,
        revocations.forall(e => path(check,[e,"read","rejoin","issuerJoin","ownerManaged","tick","sync","read","sync","invoke"]).writes == old.writes),
      }
    })))))
  run oldAliasesTest = init("agy").expect(Set(true,false).forall(marked => Set(prior,desired).forall(actual => {
    val old = legacy(marked,actual)
    val unread = path(old,["upgrade","unread","tick","sync","read"])
    val missing = path(unread,["missing","tick","sync","read","prepare","dispatch","turnDone"])
    val ambiguous = path(missing,["ambiguous","tick","sync","read"])
    val verified = path(ambiguous,["unique","observed","sync","invoke"])
    and {
      unread.status == "unknown", not(unread.submitting), unread.writes == old.writes,
      missing.sends == 1, Set(missing,ambiguous).forall(s =>
        s.status == "failed" and s.code == "agy_profile_unsupported" and not(s.submitting or s.warning) and
        s.failedAt == missing.failedAt and s.writes == old.writes),
      verified.writes == old.writes, verified.reported == actual, not(verified.warning or verified.submitting),
      verified.status == (if (actual == desired) "applied" else "failed"),
    }
  })))
  run aliasTest = init("agy").expect({
    val absent = path(agy,["missing","setAlias","sync"])
    val restored = path(absent,["ambiguous","sync","unique","sync","invoke","mutate","reply"])
    val mismatched = path(mismatch,["hostMatch","observed"])
    and {
      absent.code == "catalog_miss", absent.writes == 0, restored.writes == 1, restored.reported == desired,
      mismatch.warning, not(mismatched.warning), advance(lostResult,"observed").status == "applied",
      path(absent,["unique","hostMatch","observed"]).status == "applied",
      path(failedPart,["hostMatch","observed","endpoint","sync","read"]).status == "applied",
      not(path(mismatched,["setLater","issuerLeave","issuerJoin","missing","sync","read","endpoint","sync","read"]).warning),
      path(lostResult,["missing","tick","sync","read"]).status == "applied",
      Set("sync","observed","get","status").forall(e => {
        val failedAgain = path(failedPart,["tick",e])
        failedAgain.status == "failed" and failedAgain.code == "agy_profile_unapplied" and
          failedAgain.reported == partial and failedAgain.failedAt == failedPart.failedAt
      }),
      not(path(mismatch,["setLater","issuerLeave"]).warning),
    }
  })
  run catalogPreflightTest = init("agy").expect(cuts.forall(c => {
    val unknown = path(agy,["unread","setAlias","sync","invoke","quiet",c,"sync"])
    val missing = path(unknown,["missing","sync","ambiguous","sync"])
    val sent = path(missing,["unique","sync","invoke","unchanged","lost","unread"])
    val returned = path(unknown,["takeover","userChange","return","resumeDefaults","unique","sync","read"])
    and {
      unknown.status == "unknown", awaitingCatalog(unknown), not(unknown.submitting), unknown.unknownAt == 0,
      unknown.writes == 0, unknown.checks == 0, code(unknown) == "AGY_PROFILE_UNKNOWN",
      missing.status == "failed", awaitingCatalog(missing), missing.writes == 0, missing.checks == 0,
      sent.status == "unknown", not(awaitingCatalog(sent)), sent.writes == 1,
      path(sent,["tick","sync","read","unique","sync","invoke"]).writes == 1,
      awaitingCatalog(returned), path(returned,["sync","invoke"]).writes == 1,
      path(unknown,["reset","unique","sync","invoke"]).intent == none,
      path(unknown,["setLater","unique","sync","invoke"]).wire.value == later,
      revocations.forall(e => {
        val revoked = advance(unknown,e)
        revoked.evidence == none and path(revoked,["rejoin","issuerJoin","ownerManaged","unique","sync","read","sync","invoke"]).writes == 0
      }),
    }
  }))
  run firstChoiceRevokedTest = init("agy").expect({
    val first = path(agy,["reset","setAlias"])
    val withdrawn = path(first,["unread","sync","issuerLeave"])
    val accepted = path(withdrawn,["issuerJoin","missing","setModel","sync","invoke","mutate","reply"])
    val sent = path(first,["sync","invoke","lost","issuerLeave","unchanged","issuerJoin","sync","incomplete"])
    and {
      withdrawn.evidence == none, not(needsRead(withdrawn)), accepted.checks == 0, accepted.writes == 1,
      accepted.intent.wanted == modelOnly, accepted.reported == withFields(prior,modelOnly), not(accepted.warning),
      sent.evidence == first.intent, sent.checks == 1, sent.writes == 1, needsRead(sent),
    }
  })
  run lateAcpTest = init("agy").expect(cuts.forall(c => {
    val held = path(flight,["lost","takeover","userChange","return",c])
    val joined = advance(held,"resumeAcp")
    val checked = path(joined,["mutate","reply","sync","read","sync","invoke"])
    val waiting = path(pending,["takeover","userChange","return",c,"resumeAcp","unread","sync","read","sync","invoke"])
    val confirmed = path(waiting,["unique","tick","sync","read","sync","invoke"])
    and {
      invalidRoutes.forall(e => advance(held,e) == held),
      joined.transfer == noTransfer, joined.wire.phase == "running", synchronize(joined) == joined,
      checked.intent.wanted == edited, checked.checks == 1, checked.writes == 1, checked.reported == edited,
      waiting.returned, waiting.change != none, waiting.intent == pending.intent, waiting.writes == 0,
      confirmed.intent.wanted == edited, confirmed.writes == 0, not(confirmed.returned),
    }
  }))
  run effortReturnTest = init("codex").expect(Set("codex","claudeChild").forall(h => {
    val selected = advance(initial(h),"setLater")
    val submitted = path(selected,["sync","invoke","unchanged","lost"])
    val back = ["takeover","userEffort","return","sync","read"]
    val merged = { ...later, effort: edited.effort }
    val waiting = path(selected,back)
    val acknowledged = path(submitted,back)
    val revoked = path(selected,["takeover","userEffort","issuerLeave","return","sync","read"])
    and {
      waiting.intent.wanted == merged, waiting.status == "pending", waiting.writes == 0,
      path(waiting,["sync","invoke","mutate","reply"]).reported == merged,
      acknowledged.intent.wanted == merged, acknowledged.warning, acknowledged.status == "applied",
      path(acknowledged,["sync","invoke"]).writes == 1,
      revoked.intent.wanted == { ...empty, effort: edited.effort }, revoked.intent.auth != selected.intent.auth,
      not(revoked.warning), path(revoked,["issuerJoin","sync","invoke"]).writes == 0,
    }
  }))
  run standingIssueTest = init("agy").expect(Set(failedPart,mismatch,path(flight,["reject","reply"]),
    path(flight,["unchanged","lost","tick","sync","read"])).forall(issue => cuts.forall(c => {
    val waiting = path(issue,["quiet",c,"endpoint","sync","cached","tick","sync","incomplete","tick","sync","read"])
    val matched = path(waiting,["hostMatch","observed"])
    val readBack = path(waiting,["hostMatch","endpoint","tick","sync","read"])
    and {
      code(issue) != "", code(waiting) == code(issue), waiting.failedAt == issue.failedAt,
      waiting.status == issue.status, waiting.writes == 1,
      Set(matched,readBack).forall(t => code(t) == "" and t.status == "applied" and t.failedAt == -1 and
        t.intent == issue.intent and t.reported == desired and t.writes == 1),
      Set("setLater","reset").forall(e => {
        val queued = path(waiting,["endpoint","tick","sync",e])
        queued.queued != none and code(queued) == "" and code(advance(queued,"read")) == ""
      }),
      revocations.forall(e => code(path(waiting,[e,"rejoin","issuerJoin","ownerManaged"])) == ""),
    }
  })))

  run orderedAfterLossTest = init("agy").expect(cuts.forall(c => {
    val entered = path(lostResult,["early","sync",c,"takeover"])
    val editedLast = path(entered,["setLater","userChange","return","resumeAcp","sync","read"])
    val selectedLast = path(entered,["userChange","setLater","return","resumeAcp","sync","read","sync"])
    and {
      entered.checks == 0, entered.unknownAt == lostResult.unknownAt,
      editedLast.intent.at == selectedLast.intent.at, editedLast.intent.wanted == edited,
      editedLast.queued == none, editedLast.status == "applied",
      selectedLast.intent.wanted == later, selectedLast.status == "pending",
      editedLast.writes == 1, selectedLast.writes == 1,
    }
  }))
  run readbackTest = init("agy").expect(Set("mutate","unchanged","partial").forall(e => {
    val unknown = path(agy,["setAlias","quiet","sync","invoke",e,"lost","reply"])
    val waiting = path(unknown,["early","sync"])
    val first = path(waiting,["ms","sync","incomplete","sync"])
    val second = path(first,["tick","sync","readFailed","sync"])
    val finalState = path(second,["tick","sync","read"])
    and {
      code(unknown) == "", unknown.unknownAt == 300000, progress(waiting), progress(first),
      waiting.checks == 0, first.checks == 1, second.checks == 2, second.unknownAt == unknown.unknownAt,
      finalState.status == (if (e == "mutate") "applied" else "failed"),
      not(finalState.warning or finalState.submitting), finalState.writes == 1, finalState.checks == 3,
    }
  }))
  run retryTest = init("codex").expect(changing.forall(h => {
    val u = path(initial(h),["set","sync","invoke","mutate","lost","tick"])
    val third = path(u,["sync","readFailed","tick","sync","incomplete","tick","sync","cached"])
    val backed = 1.to(9).fold(third,(s,_) => path(s,["quiet","sync","readFailed"]))
    and {
      u.status == "unknown", u.submitting == (h != "agy"), u.unknownAt == 0, code(u) == "",
      third.checks == 3, path(third,["tick","sync"]).stage == "", third.due == third.now+10000,
      backed.due == backed.now+300000, backed.unknownAt == u.unknownAt, backed.writes == 1, progress(backed),
      code(backed) == (if (h == "agy") "AGY_PROFILE_UNKNOWN" else "profile_unknown"),
      Set("endpoint","setLater","restart").forall(e => path(backed,[e,"sync"]).stage == "read"),
      path(backed,["takeover","return","resumeAcp","sync"]).stage == "read",
      path(backed,["quiet","sync","read"]).status == "applied",
    }
  }))
  run readCutTest = init("codex").expect(changing.forall(h => cuts.forall(c => {
    val opened = path(initial(h),["set","sync","invoke","mutate","lost","tick","sync"])
    val cut = path(opened,[c,"read","sync","tick","read"])
    val renewed = path(cut,["endpoint","early","sync"])
    and {
      opened.stage == "read", cut.checks == 2, cut.status == "applied", cut.writes == 1,
      renewed.checks == 2, path(renewed,["ms","sync","read"]).checks == 3,
      path(cut,["takeover","userChange","return",c,"resumeAcp","sync"]).stage == "read",
    }
  })))
  run issuerCustodyTest = init("agy").expect(changing.forall(h => {
    val changed = path(initial(h),["set","takeover","userChange"])
    val revoked = path(changed,["setLater","issuerLeave","return","resumeAcp","sync","read"])
    val withdrawn = path(changed,["return","setLater","issuerLeave","resumeAcp","sync","read"])
    and {
      revoked.intent.wanted != edited, revoked.writes == 0,
      withdrawn.intent.wanted != edited, withdrawn.writes == 0,
      Set(["return","issuerLeave"],["issuerLeave","return"]).forall(order => {
        val restored = path(path(changed,order),["resumeAcp","sync","read"])
        restored.intent.wanted == edited and restored.writes == 0
      }),
    }
  }))
  run deliveryTest = init("agy").expect({
    val joined = path(flight,["prepare","sync","dispatch"])
    val done = path(joined,["mutate","reply","dispatch"])
    and {
      joined.sends == 0, joined.preparing, joined.writes == 1, done.sends == 1,
      barriers.union(cuts).union(revocations).union(Set("takeover","endpoint")).forall(e => {
        val revoked = path(joined,[e,"mutate","reply","enable","resume","clear","idle","return","dispatch"])
        revoked.sends == 0 and not(revoked.preparing)
      }),
      Set(pending,lostResult,failedPart,mismatch).forall(s => path(s,["prepare","dispatch"]).sends == 1),
    }
  })
  run observationTest = init("agy").expect(cuts.forall(c => {
    val waiting = path(lostResult,[c,"tick","sync","cached"])
    val response = path(waiting,["tick","sync","read"])
    val changed = path(flight,["takeover","userChange","return","mutate","reply","resumeAcp","sync","read"])
    val stale = path(agy,["takeover","userChange","return","endpoint","sync","read"])
    val guarded = path(agy,["takeover","userChange","issuerLeave","issuerJoin","setLater","sync","invoke"])
    and {
      waiting.status == "unknown", waiting.reported == prior, waiting.actual == desired, waiting.writes == 1,
      response.status == "applied", response.reported == desired, response.writes == 1,
      changed.intent.wanted == alias, changed.reported == desired, not(changed.warning or changed.submitting),
      stale.intent.wanted == prior, stale.warning,
      guarded.foreground, guarded.writes == 0, guarded.queued.wanted == later,
    }
  }))
  run counterexampleTest = init("agy").expect({
    val stale = { ...flight, submitting: false, intent: { ...flight.intent, id: 99, wanted: later } }
    val oldContext = path(flight,["leave","mutate","reply","rejoin"])
    and {
      stale.intent.id != stale.wire.id, advance(flight,"setLater").intent == flight.intent,
      oldContext.scope.endpoint == oldContext.verified.endpoint, oldContext.verified != oldContext.scope, needsRead(oldContext),
      lostResult.intent.wanted != lostResult.actual, resolve(lostResult.intent.wanted,lostResult.catalog) == lostResult.actual,
    }
  })

  run serializedReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("setLater")).then(take("sync")).then(take("invoke")).then(take("prepare")).then(take("dispatch"))
    .expect(state.writes == 1 and state.sends == 0 and state.queued and state.submitting)
    .then(take("mutate")).then(take("reply")).then(take("dispatch")).then(take("turnDone"))
    .then(take("sync")).then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.writes == 2 and state.sends == 1 and state.effective == later)
  run writeCutReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("handoff"))
    .expect(state.status == "unknown" and state.unknownAt == 0 and state.submitting)
    .then(take("sync")).then(take("read")).then(take("sync")).then(take("invoke"))
    .expect(state.writes == 0 and state.status == "failed" and not(state.deliveryHeld))
  run cutWriteReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("quiet")).then(take("reconnect")).then(take("handoff"))
    .expect(state.status == "unknown" and state.unknownAt == 300000 and state.code == "")
    .then(take("mutate")).then(take("early")).then(take("restart")).then(take("sync"))
    .expect(state.unknownAt == 300000 and state.reads == 0).then(take("ms")).then(take("sync")).then(take("read"))
    .expect(state.status == "applied" and state.writes == 1 and state.reads == 1)
  run attemptIdentityReplayTest = init("codex").then(take("reset")).then(take("set")).then(take("sync"))
    .then(take("preSendBusy")).then(take("sync")).then(take("lateInvoke"))
    .expect(state.submitting and state.writes == 0)
    .then(take("issuerLeave")).then(take("lateInvoke")).expect(state.evidence and state.writes == 0)
    .then(take("invoke")).expect(not(state.evidence) and state.writes == 0)
  run sealedAttemptReplayTest = init("agy").then(take("reset")).then(take("set")).then(take("sync"))
    .then(take("issuerLeave")).then(take("seal")).then(take("lateInvoke")).expect(state.evidence)
    .then(take("handoff")).then(take("lateInvoke")).expect(state.evidence and state.writes == 0)
    .then(take("issuerJoin")).then(take("sync")).then(take("read")).expect(not(state.evidence) and state.reads == 1)
  run unsentReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("busy"))
    .then(take("invoke")).expect(not(state.submitting) and state.status == "pending" and state.writes == 0)
    .then(take("idle")).then(take("sync")).then(take("read")).then(take("invoke"))
    .then(take("mutate")).then(take("reply")).expect(state.writes == 1 and state.status == "applied")
  run revokedUnsentReplayTest = init("codex").then(take("reset")).then(take("set")).then(take("sync"))
    .then(take("issuerLeave")).expect(state.evidence and state.writes == 0)
    .then(take("issuerJoin")).then(take("setModel")).then(take("endpoint")).then(take("invoke"))
    .expect(not(state.evidence) and state.requested == modelOnly and state.writes == 0)
    .then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.writes == 1 and state.reads == 0 and state.effective == withFields(prior,modelOnly))
  run revokedSatisfiedReplayTest = init("agy").then(take("reset")).then(take("set")).then(take("hostMatch"))
    .then(take("sync")).then(take("issuerLeave")).then(take("endpoint")).expect(state.evidence)
    .then(take("satisfied")).then(take("issuerJoin")).then(take("sync"))
    .expect(not(state.evidence) and state.status == "" and state.reads == 0 and state.writes == 0 and state.effective == prior)
  run revokedPreflightReplayTest = init("agy").then(take("reset")).then(take("setAlias")).then(take("sync"))
    .then(take("issuerLeave")).expect(state.evidence).then(take("preflightMiss"))
    .expect(not(state.evidence) and state.status == "" and state.writes == 0)
    .then(take("handoff")).then(take("issuerJoin")).then(take("missing")).then(take("setModel"))
    .then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.writes == 1 and state.reads == 0 and state.requested == modelOnly and state.status == "applied")
  run revokedSubmittedReplayTest = init("agy").then(take("reset")).then(take("setAlias")).then(take("sync"))
    .then(take("invoke")).then(take("issuerLeave")).then(take("mutate")).then(take("issuerJoin"))
    .then(take("setModel")).then(take("sync")).then(take("incomplete")).then(take("sync"))
    .expect(state.evidence and state.writes == 1 and state.requested == modelOnly)
    .then(take("tick")).then(take("sync")).then(take("read")).expect(not(state.evidence) and state.effective == desired)
    .then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.writes == 2 and state.reads == 2 and state.effective == withFields(desired,modelOnly))
  run sameEpochWriteReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("reconnect"))
    .then(take("invoke")).expect(state.writes == 0 and not(state.submitting) and state.status == "pending")
    .then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reconnect")).then(take("quiet")).then(take("reply"))
    .expect(state.generation == 1 and state.status == "unknown" and state.effective == prior and state.unknownAt == 300000)
    .then(take("sync")).then(take("incomplete")).expect(state.reads == 1 and state.submitting and state.code == "")
    .then(take("quiet")).expect(state.code == "profile_unknown").then(take("sync")).then(take("read"))
    .expect(state.status == "applied" and state.writes == 1 and state.effective == desired)
  run replacedWorkerReplayTest = init("claudeChild").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("reject")).then(take("worker")).then(take("setLater")).then(take("reply"))
    .expect(state.status == "unknown" and state.submitting and state.queued and state.failedAt == -1)
    .then(take("sync")).then(take("read")).expect(state.status == "failed" and state.queued and state.writes == 1)
    .then(take("sync")).then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.status == "applied" and state.writes == 2 and state.effective == later)
  run workerSuccessReplayTest = init("claudeChild").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("worker")).then(take("mutate")).then(take("reply")).expect(state.status == "unknown")
    .then(take("sync")).then(take("read")).expect(state.status == "failed" and state.effective == prior and state.writes == 1)
  run workerRejectReplayTest = init("claudeChild").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("reject")).then(take("workerMatch")).then(take("reply")).expect(state.status == "unknown" and state.effective == prior)
    .then(take("sync")).then(take("read")).expect(state.status == "applied" and state.effective == desired and state.writes == 1)
  run stalePartialReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("reconnect")).then(take("partial")).then(take("reply"))
    .expect(state.status == "unknown" and state.effective == prior and not(state.submitting))
    .then(take("sync")).then(take("read")).then(take("sync")).then(take("invoke"))
    .expect(state.reads == 1 and state.writes == 1 and state.effective == partial and state.code == "agy_profile_unapplied")
    .then(take("issuerLeave")).expect(not(state.evidence))
  run partialDepartureReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("partial")).then(take("reply")).expect(state.code == "agy_profile_unapplied" and state.reads == 0)
    .then(take("issuerLeave")).expect(state.evidence).then(take("issuerJoin")).then(take("sync")).then(take("read"))
    .expect(not(state.evidence) and state.reads == 1 and state.writes == 1 and state.effective == partial)
  run missingReplyReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("lost")).then(take("restart")).then(take("prepare"))
    .then(take("tick")).then(take("sync")).expect(state.waitingForHost)
    .then(take("read")).then(take("dispatch")).expect(state.writes == 1 and state.sends == 1 and state.effective == desired)
  run delayedCompletionReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("lost")).then(take("handoff")).then(take("prepare")).then(take("dispatch"))
    .expect(state.waitingForHost and state.sends == 0).then(take("mutate")).then(take("sync"))
    .then(take("read")).then(take("dispatch")).expect(state.writes == 1 and state.sends == 1)
  run acknowledgementReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("disable")).then(take("reply")).expect(state.submitting)
    .then(take("restart")).then(take("enable")).then(take("tick")).then(take("sync")).then(take("read"))
    .expect(state.writes == 1 and state.status == "applied" and state.code == "")
  run pendingReplayTest = init("claudeChild").then(take("busy")).then(take("set")).then(take("sync"))
    .then(take("quiet")).expect(state.code == "profile_pending" and not(state.deliveryHeld))
    .then(take("idle")).then(take("sync")).then(take("preSendBusy")).then(take("sync")).then(take("invoke"))
    .then(take("restart")).then(take("mutate")).then(take("reply")).then(take("sync")).then(take("read"))
    .expect(state.writes == 1 and state.effective == desired)
  run aliasReplayTest = init("agy").then(take("setAlias")).then(take("quiet")).then(take("sync"))
    .then(take("invoke")).then(take("mutate")).then(take("lost")).then(take("reply")).then(take("upgrade"))
    .expect(state.status == "unknown" and state.unknownAt == 300000 and state.code == "")
    .then(take("early")).then(take("sync")).expect(state.reads == 0).then(take("ms"))
    .then(take("sync")).then(take("readFailed")).then(take("sync")).then(take("quiet"))
    .expect(state.reads == 1 and state.code == "AGY_PROFILE_UNKNOWN")
    .then(take("sync")).then(take("read")).expect(state.code == "" and state.effective == desired and state.writes == 1)
  run cachedReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("lost")).then(take("reply")).then(take("tick")).then(take("sync"))
    .then(take("cached")).expect(state.status == "unknown" and state.effective == prior)
    .then(take("tick")).then(take("sync")).then(take("read")).expect(state.status == "applied" and state.effective == desired)
  run oldAliasReplayTest = oldAlias.then(take("upgrade")).then(take("unread")).then(take("tick")).then(take("sync")).then(take("read"))
    .expect(state.status == "unknown").then(take("missing")).then(take("tick")).then(take("sync")).then(take("read"))
    .then(take("ambiguous")).then(take("tick")).then(take("sync")).expect(state.status == "failed")
    .then(take("unique")).then(take("observed"))
    .expect(state.writes == 1 and state.status == "applied" and state.effective == desired)
  run overwrittenReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("takeover")).then(take("userChange")).then(take("return")).then(take("mutate")).then(take("reply"))
    .then(take("resumeAcp")).then(take("sync")).then(take("read")).expect(state.effective == desired and state.requested == alias)
  run supersedeReplayTest = oldAlias.then(take("upgrade")).then(take("setLater")).then(take("tick"))
    .then(take("sync")).then(take("cached")).expect(state.status == "unknown" and state.queued)
    .then(take("tick")).then(take("sync")).then(take("read")).expect(state.requested == later and state.writes == 1)
    .then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.effective == later and state.writes == 2)
  run resetLegacyReplayTest = oldAlias.then(take("upgrade")).then(take("ambiguous")).then(take("reset"))
    .then(take("tick")).then(take("sync")).then(take("read")).expect(state.requested == empty and state.effective == desired)
  run priorReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("lost")).then(take("unchanged")).then(take("reply")).then(take("tick"))
    .then(take("sync")).then(take("read")).expect(state.status == "failed" and state.effective == prior)
    .then(take("prepare")).then(take("dispatch")).expect(state.sends == 1 and state.writes == 1)
  run partialReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("partial")).then(take("reply")).then(take("tick")).then(take("sync")).then(take("observed"))
    .expect(state.code == "agy_profile_unapplied" and state.effective == partial)
    .then(take("quiet")).then(take("restart")).expect(state.status == "failed" and state.code == "agy_profile_unapplied")
    .then(take("endpoint")).then(take("sync")).then(take("read"))
    .expect(state.status == "failed" and state.code == "agy_profile_unapplied" and state.failedAt == 0)
    .then(take("hostMatch")).then(take("observed")).expect(state.code == "" and state.status == "applied" and state.writes == 1)
  run standingReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("reject")).then(take("reply")).then(take("quiet")).then(take("handoff"))
    .then(take("hostMatch")).then(take("endpoint")).then(take("sync")).then(take("cached"))
    .expect(state.code == "rejected" and state.status == "failed" and state.effective == prior)
    .then(take("tick")).then(take("sync")).then(take("read"))
    .expect(state.code == "" and state.status == "applied" and state.effective == desired and state.writes == 1)
  run catalogReplayTest = init("agy").then(take("missing")).then(take("setAlias")).then(take("sync"))
    .then(take("ambiguous")).then(take("sync")).expect(state.writes == 0 and state.status == "failed")
    .then(take("unique")).then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.writes == 1 and state.effective == desired and state.code == "")
  run catalogPreflightReplayTest = init("agy").then(take("unread")).then(take("setAlias")).then(take("sync"))
    .expect(state.status == "unknown" and not(state.submitting) and state.unknownAt == 0)
    .then(take("handoff")).then(take("quiet")).then(take("sync"))
    .expect(state.code == "AGY_PROFILE_UNKNOWN" and state.writes == 0 and state.reads == 0)
    .then(take("missing")).then(take("sync")).expect(state.code == "catalog_miss" and state.writes == 0)
    .then(take("unique")).then(take("sync")).then(take("invoke")).then(take("unchanged")).then(take("lost"))
    .then(take("unread")).then(take("tick")).then(take("sync")).then(take("read"))
    .then(take("unique")).then(take("sync")).then(take("invoke"))
    .expect(state.status == "failed" and state.writes == 1 and state.reads == 1)
  run catalogReturnReplayTest = init("agy").then(take("unread")).then(take("setAlias")).then(take("sync"))
    .then(take("takeover")).then(take("userChange")).then(take("return")).then(take("resumeDefaults"))
    .then(take("unique")).then(take("sync")).then(take("read"))
    .expect(state.status == "unknown" and state.requested == alias and state.writes == 0)
    .then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.status == "applied" and state.writes == 1 and state.effective == desired)
  run catalogRevocationReplayTest = init("agy").then(take("reset")).then(take("unread")).then(take("setAlias"))
    .then(take("sync")).expect(state.status == "unknown" and state.writes == 0)
    .then(take("issuerLeave")).then(take("issuerJoin")).then(take("missing")).then(take("setModel")).then(take("sync"))
    .expect(state.requested == modelOnly and state.reads == 0 and state.submitting)
    .then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.writes == 1 and state.effective == withFields(prior,modelOnly) and state.code == "")
  run foregroundAliasReplayTest = init("agy").then(take("setLater")).then(take("takeover")).then(take("userChange"))
    .then(take("return")).then(take("handoff")).then(take("resumeAcp")).then(take("unread"))
    .then(take("sync")).then(take("read")).then(take("sync")).then(take("invoke"))
    .expect(state.status == "pending" and state.requested == later and state.writes == 0 and state.reads == 1)
    .then(take("unique")).then(take("tick")).then(take("sync")).then(take("read")).then(take("sync")).then(take("invoke"))
    .expect(state.requested == edited and state.effective == edited and state.writes == 0 and state.reads == 2)
  run lateAcpReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("invoke")).then(take("lost"))
    .then(take("takeover")).then(take("userChange")).then(take("return")).then(take("handoff"))
    .then(take("oldLease")).then(take("resumeAcp")).expect(state.changing and not(state.awaitingAcp))
    .then(take("mutate")).then(take("sync")).then(take("read"))
    .expect(state.reads == 1 and state.writes == 1 and state.requested == edited and state.effective == edited)
  run delayedReadReturnReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("lost")).then(take("tick")).then(take("sync")).then(take("readFailed"))
    .then(take("tick")).then(take("sync")).then(take("incomplete"))
    .then(take("tick")).then(take("sync")).then(take("cached")).then(take("tick")).then(take("sync"))
    .expect(state.reads == 3 and not(state.verifying)).then(take("tick")).then(take("sync"))
    .then(take("takeover")).then(take("userChange")).then(take("return")).then(take("read"))
    .expect(state.reads == 4 and state.effective == prior and state.awaitingAcp)
    .then(take("handoff")).then(take("foreignRoot")).then(take("sync")).expect(state.awaitingAcp and state.reads == 4)
    .then(take("resumeAcp")).then(take("sync")).expect(state.verifying and state.reads == 5)
    .then(take("read")).expect(state.requested == edited and state.effective == edited and state.writes == 1)
  run readCutReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("lost")).then(take("sync")).expect(state.verifying)
    .then(take("handoff")).expect(not(state.verifying) and state.status == "unknown" and state.effective == prior)
    .then(take("sync")).then(take("tick")).then(take("read")).then(take("endpoint")).then(take("early"))
    .then(take("sync")).expect(state.reads == 2 and not(state.verifying))
    .then(take("ms")).then(take("sync")).then(take("read")).expect(state.reads == 3 and state.writes == 1)
  run effortReturnReplayTest = init("codex").then(take("setLater")).then(take("takeover")).then(take("userEffort"))
    .then(take("return")).then(take("sync")).then(take("read"))
    .expect(state.requested == { ...later, effort: edited.effort } and state.status == "pending" and state.writes == 0)
    .then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.effective == state.requested and state.writes == 1 and state.status == "applied")
  run withdrawnEffortReplayTest = init("codex").then(take("setLater")).then(take("takeover")).then(take("userEffort"))
    .then(take("issuerLeave")).then(take("return")).then(take("sync")).then(take("read"))
    .expect(state.requested == { ...empty, effort: edited.effort } and state.status == "applied")
    .then(take("issuerJoin")).then(take("sync")).then(take("invoke"))
    .expect(state.writes == 0 and state.effective == { ...prior, effort: edited.effort } and state.code == "")
  run targetReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("leave")).then(take("mutate")).then(take("rejoin")).then(take("reply"))
    .expect(state.requested == prior and state.effective == prior).then(take("sync")).then(take("read"))
    .expect(state.writes == 1 and state.requested == prior and state.effective == desired and state.code == "")
  run issuerReplayTest = init("agy").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("setLater")).then(take("issuerLeave")).then(take("issuerJoin")).then(take("mutate"))
    .then(take("reply")).then(take("sync")).then(take("read")).then(take("sync")).then(take("invoke"))
    .expect(state.writes == 1 and not(state.queued) and state.effective == desired)
  run issuerWindowReplayTest = init("agy").then(take("set")).then(take("takeover")).then(take("userChange"))
    .then(take("issuerLeave")).then(take("return")).then(take("resumeAcp")).then(take("sync")).then(take("read"))
    .expect(state.requested == edited and state.writes == 0)
  run issuerReturnReplayTest = init("agy").then(take("takeover")).then(take("userChange")).then(take("return"))
    .then(take("issuerLeave")).then(take("resumeAcp")).then(take("sync")).then(take("read"))
    .expect(state.requested == edited and state.writes == 0)
  run issuerNativeReplayTest = init("codex").then(take("set")).then(take("takeover")).then(take("userChange"))
    .then(take("issuerLeave")).then(take("return")).then(take("sync")).then(take("read"))
    .expect(state.requested == edited and state.writes == 0)
  run localAuthorityReplayTest = init("codex").then(take("takeover")).then(take("userChange")).then(take("return"))
    .then(take("sync")).then(take("read")).then(take("issuerLeave")).then(take("sync"))
    .expect(state.requested == edited and state.reads == 1 and not(state.verifying))
    .then(take("issuerJoin")).then(take("setModel")).expect(state.requested == withFields(edited,modelOnly))
  run queuedAuthorityReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("setLocal")).then(take("issuerLeave")).expect(state.queued and state.evidence)
    .then(take("mutate")).then(take("sync")).then(take("read")).expect(state.queued and not(state.evidence))
    .then(take("sync")).then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.status == "applied" and state.writes == 2 and state.effective == later)
  run withdrawnReplayTest = init("agy").then(take("set")).then(take("takeover")).then(take("userChange"))
    .then(take("return")).then(take("setLater")).then(take("issuerLeave")).then(take("resumeAcp"))
    .then(take("sync")).then(take("read")).expect(state.requested == prior and state.writes == 0)
  run codexTimeoutReplayTest = init("codex").then(take("set")).then(take("quiet")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("lost")).expect(state.submitting and state.code == "" and state.unknownAt == 300000)
    .then(take("sync")).then(take("readFailed")).then(take("tick")).then(take("sync")).then(take("readFailed"))
    .then(take("tick")).then(take("sync")).then(take("cached")).then(take("tick")).then(take("sync"))
    .expect(state.reads == 3).then(take("quiet")).expect(state.code == "profile_unknown")
    .then(take("sync")).then(take("read")).expect(state.status == "applied" and state.writes == 1)
  run claudeTimeoutReplayTest = init("claudeChild").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("lost")).then(take("quiet")).expect(state.code == "profile_unknown")
    .then(take("restart")).then(take("sync")).then(take("read")).expect(state.status == "applied" and state.writes == 1)
  run ownershipReplayTest = init("claudeChild").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("ownerUser")).then(take("setLater")).then(take("mutate")).then(take("reply"))
    .then(take("restart")).then(take("sync")).expect(state.status == "" and state.code == "" and state.writes == 1)
  run staleReadReplayTest = init("codex").then(take("set")).then(take("sync")).then(take("invoke"))
    .then(take("mutate")).then(take("restart")).then(take("reply")).then(take("sync")).then(take("endpoint"))
    .then(take("read")).expect(state.submitting).then(take("tick")).then(take("sync")).then(take("read"))
    .expect(state.writes == 1 and state.reads == 2 and state.status == "applied")
  run nativeReturnReplayTest = init("claudeNative").then(take("set")).expect(state.requested == prior)
    .then(take("takeover")).then(take("userChange")).then(take("return")).then(take("sync")).then(take("read"))
    .expect(state.effective == edited and state.requested == edited and state.writes == 0)
  run resetReplayTest = init("agy").then(take("takeover")).then(take("userChange")).then(take("reset"))
    .then(take("return")).then(take("resumeAcp")).then(take("sync")).then(take("read"))
    .expect(state.effective == edited and state.requested == empty and state.status == "")
  run consecutiveReturnsReplayTest = init("codex").then(take("setLater")).then(take("takeover")).then(take("userChange"))
    .then(take("return")).then(take("takeover")).then(take("return")).then(take("sync")).then(take("read"))
    .then(take("sync")).then(take("invoke")).expect(state.writes == 0 and state.requested == edited and state.effective == edited)
  run agyReturnReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("lost")).then(take("mutate")).then(take("reply")).then(take("takeover")).then(take("userChange"))
    .then(take("return")).then(take("handoff")).then(take("foreignRoot")).then(take("oldLease"))
    .then(take("sync")).expect(state.awaitingAcp and state.reads == 0)
    .then(take("resumeAcp")).then(take("sync")).then(take("read"))
    .expect(state.generation == 2 and state.requested == edited and state.code == "")
  run agyChoiceReplayTest = init("agy").then(take("set")).then(take("takeover")).then(take("userChange"))
    .then(take("return")).then(take("setLater")).then(take("resumeAcp")).then(take("sync")).then(take("read"))
    .then(take("sync")).then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply"))
    .expect(state.requested == later and state.writes == 1)
  run laterSelectionReplayTest = init("codex").then(take("takeover")).then(take("userChange")).then(take("setLater"))
    .then(take("return")).then(take("sync")).then(take("read")).expect(state.requested == later and state.status == "pending")
    .then(take("sync")).then(take("invoke")).then(take("mutate")).then(take("reply")).expect(state.effective == later)
  run warningReplayTest = init("agy").then(take("setAlias")).then(take("sync")).then(take("invoke"))
    .then(take("unchanged")).then(take("reply")).expect(state.code == "verification")
    .then(take("hostMatch")).then(take("observed")).expect(state.code == "")
    .then(take("setLater")).then(take("archive")).then(take("rejoin")).then(take("sync")).then(take("read"))
    .expect(state.code == "" and state.requested == alias)
}
