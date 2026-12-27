module managedRecovery {





  type Credential = { origin: int, scope: int, revision: int }
  pure val none = { origin: 0, scope: 0, revision: 0 }
  type State = {
    now: int, member: bool, generation: int, incident: int, opened: int,
    phase: str, retained: bool, parked: bool, mod: bool, notice: bool, authorized: bool,
    recycle: str, manual: bool, attempt: str, automatic: int, slowUntil: int, extra: bool, history: List[int], due: int,
    stable: int, last: int, route: int, tracked: int,
    stop: str, expires: int, form: int, live: bool, stall: bool, retry: bool, repeated: bool,
    original: Credential, candidate: Credential, deadline: int, availability: str,
    used: bool, approval: int, reserved: bool, native: bool, stops: int
  }
  pure val initial = {
    now: 4000, member: true, generation: 1, incident: 1, opened: 4000,
    phase: "pending", retained: false, parked: false, mod: false, notice: false, authorized: false,
    recycle: "", manual: false, attempt: "", automatic: 0, slowUntil: 0, extra: false, history: [], due: 0,
    stable: -1, last: -1, route: 1, tracked: 0,
    stop: "", expires: 0, form: 0, live: false, stall: false, retry: false, repeated: false,
    original: none, candidate: { origin: 1, scope: 1, revision: 1 }, deadline: 0, availability: "ready",
    used: false, approval: 0, reserved: false, native: false, stops: 0
  }
  pure val claims = Set("auto","extra","user")
  pure val rotations = Set("rejoin","legacyPair","promotion")
  pure val paths = Set("pair","roomWin","roomUnix","roomMod","roomPriorMod","roomChild")
  pure val times = Map("tick"->10,"gap"->11,"fast"->30,"delay"->120,"slow"->600,"hour"->3600)
  pure def unsettled(s: State): bool =
    s.attempt != "" or s.phase == "unknown" or s.manual or s.recycle == "fenced" or s.native or s.stop == "submitted"


  pure def clearStop(s: State): State =
    { ...s, stop: "", expires: 0, live: false, retry: false, repeated: false, original: none,
      deadline: 0, approval: 0, reserved: false, native: false }
  pure def detach(s: State): State = {
    val keep = unsettled(s)
    val retired = if (s.native) { ...s, stop: "submitted", expires: 0 } else clearStop(s)
    { ...retired, member: false, stable: -1, retained: s.retained or s.phase != "closed",
      phase: if (keep) s.phase else "closed" }
  }
  pure def rotate(s: State): State =
    if (s.recycle == "fenced" or s.native) { ...s, member: true, generation: s.generation+1, retained: true }
    else if (s.phase == "closed" and not(s.retained))
      { ...initial, now: s.now, opened: s.now, generation: s.generation+1, incident: s.incident+1, history: s.history }
    else {
      val lost = s.attempt != "" or s.phase == "unknown"
      { ...initial, now: s.now, generation: s.generation+1, incident: s.incident+1,
        opened: s.now, history: s.history, automatic: s.automatic, extra: s.extra, slowUntil: s.slowUntil, attempt: if (lost) "unknown" else "",
        due: if (s.parked) 0 else s.due, route: s.route, manual: s.manual,
        phase: if (lost) "unknown" else if (s.manual) "blocked" else if (s.automatic >= 3) "exhausted" else "pending" }
    }
  pure def recent(s: State): List[int] =
    s.history.foldl([], (acc,t) => if (t > s.now-3600) acc.append(t) else acc)
  pure def canRetryIdle(s: State): bool =
    s.member and recent(s).length() < 6 and (s.phase == "closed" or
      (s.stop == "" and not(s.parked or unsettled(s)) and s.phase != "recovering" and
        (if (s.automatic >= 3) not(s.extra) else s.due <= s.now)))
  pure def claim(s: State, e: str): State = {
    val user = e == "user"
    val extra = e == "extra"
    val records = recent(s)
    val deadline = if (s.due > s.slowUntil) s.due else s.slowUntil
    if (not(s.member) or s.phase == "closed" or unsettled(s) or s.parked or s.recycle != "" or
        (extra and (s.extra or s.automatic < 3))) s

    else if (e == "auto" and s.automatic >= 3 and s.now < deadline) { ...s, phase: "exhausted", due: deadline }
    else if (e == "auto" and s.now < s.due) s
    else if (not(user) and records.length() >= 6) { ...s, phase: "exhausted", due: records.nth(0)+3600 }
    else { ...s, phase: "recovering", stable: -1, attempt: "claimed", stall: false,
      candidate: s.candidate.with("scope",s.candidate.scope+1),
      slowUntil: if (e == "auto" and s.automatic >= 2) s.now+600 else s.slowUntil, history: records.append(s.now),
      automatic: if (user or extra or s.automatic == 3) s.automatic else s.automatic+1,
      extra: s.extra or extra, authorized: user or s.authorized, due: if (user) 0 else s.due }
  }
  pure def ready(s: State): State =
    { ...clearStop(s), phase: "ready", attempt: "", stall: false, due: 0, parked: false }
  pure def healthy(s: State): State = {
    val begin = if (s.stable < 0 or s.route != s.tracked or s.now-s.last > 10) s.now else s.stable
    if (s.phase != "ready" or not(s.member) or unsettled(s)) s
    else if (s.now-begin >= 60) { ...s, phase: "closed", stable: -1 }
    else { ...s, stable: begin, last: s.now, tracked: s.route }
  }

  pure def report(s: State, before: State, ok: bool): State =
    if (s.incident != before.incident or s.generation != before.generation or s.route != before.route or
        s.history != before.history or s.phase != before.phase or not(s.member)) s
    else if (ok) healthy(s) else { ...s, stable: -1 }
  pure def released(s: State): State = {

    val prior = if (s.native) clearStop(s) else s
    val cleared = { ...prior, phase: if (s.member) "pending" else "closed", recycle: "", attempt: "", stall: false }
    if (s.retained and s.member) rotate(cleared) else cleared
  }


  pure def stalled(s: State): bool =
    s.member and s.phase == "blocked" and s.stall and not(s.parked or unsettled(s))
  pure def pending(s: State): bool = s.stop == "asked" or s.retry

  pure def legacyEntry(s: State): bool =
    s.used and s.stop == "" and s.original == none and s.deadline > 0 and not(s.repeated)
  pure def timedOut(s: State): bool = s.now >= s.deadline or (s.expires > 0 and s.now >= s.expires)

  pure def atTime(s: State, instant: int): State =
    { ...s, now: instant, live: s.live and instant < s.expires }
  pure def present(s: State): State = {
    val reissue = s.retry or legacyEntry(s)
    val end = if (reissue and s.deadline < s.now+300) s.deadline else s.now+300
    { ...s, stop: "asked", form: s.form+1, live: true, expires: end, retry: false, repeated: reissue, used: true,
      original: if (s.retry) s.original else s.candidate, deadline: if (reissue) s.deadline else end }
  }
  pure def finish(s: State, reason: str): State =
    { ...s, stop: reason, live: false, approval: 0, reserved: false, retry: false }
  pure def restart(s: State): State = {
    val base = { ...s, attempt: if (s.attempt == "claimed") "unknown" else s.attempt, stable: -1,
      phase: if (s.attempt == "claimed") "unknown" else s.phase,
      live: false, approval: 0, reserved: false, availability: "missing" }

    if (s.native) finish(base,"submitted")
    else if (not(pending(s) or legacyEntry(s))) base
    else if (s.repeated or timedOut(s)) finish(base,"expired")
    else if (not(stalled(s))) finish(base,"changed")
    else if (s.original == none) { ...base, stop: "", expires: 0 }
    else { ...base, stop: "", expires: 0, retry: true }
  }

  pure def replaceCandidate(s: State, e: str): State = {
    val original = if (s.original == none) initial.candidate else s.original
    val replacement = if (e == "originChanged") s.candidate.with("origin",original.origin+1)
      else if (e == "evidenceChanged") s.candidate.with("revision",original.revision+1)
      else s.candidate.with("scope",original.scope+1)
    s.with("candidate",replacement)
  }

  pure def confirmedReboot(s: State): State = {
    val boot = restart(replaceCandidate(s,"evidenceChanged"))
    if (boot.retry or legacyEntry(boot)) finish(boot,"changed") else boot
  }

  pure def review(s: State): str =
    if (timedOut(s)) "expired"
    else if (s.availability == "wake" or s.availability == "shutdown") "wait"
    else if (not(stalled(s)) or s.original.scope != s.candidate.scope or s.original.origin != s.candidate.origin) "changed"
    else if (s.availability == "missing") "wait"
    else if (s.original.revision != s.candidate.revision) "changed"
    else "match"
  pure def patrol(s: State, e: str): State = {
    val result = review(s)


    if (legacyEntry(s) and timedOut(s)) finish(s,"expired")
    else if (not(pending(s)) or s.native or (s.reserved and e == "patrol")) s
    else if (result == "changed" or result == "expired") finish(s,result)
    else if (s.retry and e == "verifiedPatrol" and result == "match") present(s)
    else s
  }

  pure def guard(s: State, id: int, token: int, interrupted: bool): State = {
    val result = review(s)
    if (s.stop != "asked" or s.native or s.approval == 0 or s.approval != token or
        s.form != token or s.incident != id) s
    else if (result == "wait") s.with("reserved",false)
    else if (result != "match") finish(s,result)
    else if (interrupted) { ...s, native: true, approval: 0, reserved: false }
    else { ...finish(s,"submitted"), native: true, stops: s.stops+1 }
  }
  pure def answer(s: State, id: int, token: int, decision: str): State = {
    if (s.stop != "asked" or s.native or s.approval != 0 or id != s.incident or token != s.form) s
    else if (timedOut(s)) finish(s,"expired")
    else if (not(s.live)) s
    else if (decision == "expired") finish(s,"expired")
    else if (decision == "no") finish(s,"declined")
    else if (decision == "changed") finish(s,"changed")
    else if (s.availability == "shutdown") s.with("live",false)
    else if (review(s) == "changed") finish(s,"changed")
    else {
      val accepted = { ...s, live: false, approval: token, reserved: s.availability == "ready" }
      if (decision == "yesPending") accepted else guard(accepted,id,token,false)
    }
  }
  pure val replacements = Set("originChanged","scopeChanged","evidenceChanged")
  pure val answers = Set("yes","yesPending","no","changed","expired")
  pure val checks = Set("patrol","verifiedPatrol","formUnavailable","offerUnavailable","recoveredOffer",
    "wakeStart","wakeEnd","shutdown","oldYes","oldNo","guard","oldGuard","nativeSaved","restoreOriginal","ask")
  pure def confirm(s: State, e: str): State = {
    val old = if (s.retry) s.form else s.form-1
    if (replacements.contains(e)) replaceCandidate(s,e)
    else if (e == "restoreOriginal" and s.original != none) s.with("candidate",s.original)
    else if (answers.contains(e)) answer(s,s.incident,s.form,e)
    else if (e == "oldYes" or e == "oldNo") answer(s,s.incident,old,if (e == "oldYes") "yes" else "no")
    else if (e == "oldGuard") guard(s,s.incident,old,false)
    else if (e == "guard" or e == "nativeSaved") guard(s,s.incident,s.form,e == "nativeSaved")
    else if (e == "shutdown") { ...s, availability: "shutdown", approval: 0, reserved: false }
    else if (s.availability == "shutdown") s
    else if (e == "wakeStart" and not(s.reserved)) s.with("availability","wake")
    else if (e == "wakeEnd" and s.availability == "wake") s.with("availability","ready")
    else if (e == "patrol") patrol(s,e)
    else if (s.availability == "wake") s
    else if (e == "offerUnavailable") patrol(s.with("availability","missing"),e)
    else if (e == "recoveredOffer") s.with("availability","ready")
    else if (e == "verifiedPatrol" or e == "formUnavailable")
      patrol(s.with("availability","ready"),e)
    else if (e == "ask" and legacyEntry(s) and timedOut(s)) finish(s,"expired")
    else if (e == "ask" and stalled(s) and s.stop == "" and s.availability == "ready" and
      (not(s.used) or legacyEntry(s))) present(s)
    else s
  }

  pure def retire(s: State, sameLaunch: bool, sameScope: bool, reboot: bool): State =
    if (s.manual and sameLaunch and sameScope and reboot) { ...s, manual: false, attempt: "", phase: "pending", due: 0 } else s
  pure def advance(s: State,e: str): State =
    if (times.keys().contains(e)) atTime(s,s.now+times.get(e))
    else if (e == "deadline" and s.now < s.deadline) atTime(s,s.deadline)
    else if (e == "restart") restart(s)
    else if (e == "reboot") confirmedReboot(s)
    else if (e == "leave") detach(s)
    else if (rotations.contains(e)) rotate(s)
    else if (e == "route") { ...replaceCandidate(s,"scopeChanged"), route: s.route+1 }
    else if (e == "outage" and s.phase == "closed" and s.member)
      { ...initial, now: s.now, generation: s.generation, incident: s.incident+1, opened: s.now,
        route: s.route, history: s.history }
    else if (e == "retired" and (s.recycle == "fenced" or s.stop == "submitted")) released(s)

    else if (e == "absent" and (s.phase == "unknown" or s.attempt == "unknown") and
      not(s.manual or s.native or s.stop == "submitted" or s.recycle != "")) released(s)
    else if (e == "priorBoot" and not(s.member) and s.manual) detach(retire(s,true,true,true))
    else if (not(s.member) or s.phase == "closed") s
    else if (claims.contains(e)) claim(s,e)
    else if (e == "fail" and s.attempt == "claimed")
      { ...s, attempt: "", phase: if (s.automatic == 3) "exhausted" else "pending",
        due: s.now+(if (s.automatic == 3) 600 else if (s.automatic == 2) 120 else 30) }

    else if (e == "lost" and s.attempt == "claimed")
      { ...s, phase: "unknown", attempt: "unknown", due: s.now+(if (s.automatic >= 2) 120 else 30) }
    else if (e == "intent") { ...s, phase: if (s.attempt != "") "unknown" else "blocked",
      attempt: if (s.attempt != "") "unknown" else "", manual: true, stall: false }
    else if (Set("priorBoot","sameBoot","lateBoot","otherMachine","otherDomain","noEvidence").contains(e))
      retire(s,e != "lateBoot",not(Set("otherMachine","otherDomain","noEvidence").contains(e)),e != "sameBoot")
    else if (e == "attached" and not(s.manual) and s.recycle == "" and not(s.native)) ready(s)
    else if (paths.contains(e)) report(s,s,true)
    else if (e == "oldMiss") report(s,{ ...s, route: s.route-1 },false)
    else if (e == "miss") { ...s, stable: -1 }
    else if (e == "exit" and s.phase == "ready") { ...s, phase: "pending", stable: -1 }
    else if (replacements.contains(e) or checks.contains(e) or answers.contains(e)) confirm(s,e)
    else if (unsettled(s)) s
    else if (e == "park") { ...s, stall: false, phase: "blocked", parked: true, notice: true, mod: true, stable: -1 }
    else if (e == "observeRecycle") { ...s, recycle: "observing", phase: "recovering" }
    else if (e == "submitRecycle") { ...s, recycle: "fenced" }
    else if (e == "stall") { ...s, stall: true, phase: "blocked", stable: -1 }
    else if (Set("legacyAsk","legacyNoExpiry","legacyRepeated").contains(e) and stalled(s) and not(s.used)) {
      val end = if (e == "legacyNoExpiry") 0 else s.now+300
      { ...s, stop: "asked", expires: end, deadline: end, used: true,
        form: if (e == "legacyRepeated") 2 else 1, repeated: e == "legacyRepeated" }
    }
    else s
  pure def via(s: State, events: List[str]): State = events.foldl(s,(a,e) => advance(a,e))
  pure val failed = via(initial,["auto","fail","fast","auto","fail","delay","auto","fail"])
  pure val uncertain = via(initial,["auto","lost"])
  pure val waiting = via(initial,["stall","ask"])
  pure val warmed = via(failed,["extra","attached","pair","tick","pair","tick","pair","tick","pair","tick","pair","tick","pair"])



  pure val formEvents = replacements.union(answers).union(checks)
    .union(Set("restart","reboot","deadline","attached","exit","retired","stall"))
  pure def formLaw(s: State, e: str): bool = {
    val t = advance(s,e)
    val firstWrite = not(s.native) and t.native
    val accepted = (e == "yes" and s.live) or (Set("guard","nativeSaved").contains(e) and s.approval == s.form)
    val release = (e == "attached" and not(s.native)) or (e == "retired" and s.stop == "submitted")
    val observed = (e == "verifiedPatrol" and Set("ready","missing").contains(s.availability)) or
      (e == "patrol" and not(s.reserved) and s.availability == "ready")
    and {
      t.incident == s.incident and t.used,
      not(release) implies (t.original == s.original and t.deadline == s.deadline),
      release implies (t.stop == "" and t.expires == 0 and t.original == none and not(t.native or t.retry or t.live)),
      t.stops >= s.stops and t.stops <= 1 and ((s.native and not(release)) implies t.native),
      firstWrite implies (accepted and s.stop == "asked" and s.original == s.candidate and
        s.now < s.expires and s.availability == "ready" and stalled(s)),
      (t.stops > s.stops) == (firstWrite and e != "nativeSaved"),
      (t.stop == "submitted") implies t.native,
      t.reserved implies (t.approval != 0 and not(Set("wake","shutdown").contains(t.availability))),
      (t.approval != 0) implies (t.approval == t.form and t.stop == "asked" and not(t.live or t.native)),
      (t.approval != 0 and s.approval == 0) implies (s.live and Set("yes","yesPending").contains(e)),
      (t.live and not(s.live)) implies (e == "verifiedPatrol" and s.retry and s.original == s.candidate and
        s.now < s.deadline and t.repeated and t.form == s.form+1 and t.expires <= s.deadline),
      (t.live or t.retry) implies (not(t.native) and t.approval == 0),
      t.live implies (t.stop == "asked" and t.now < t.expires),
      (t.retry implies (t.stop == "" and not(t.live or t.repeated) and t.expires == 0)),
      t.form >= s.form and t.form <= 2 and (pending(t) implies (t.repeated == (t.form == 2))),
      Set("oldGuard","oldYes","oldNo").contains(e) implies t == s,
      Set("restart","reboot").contains(e) implies (not(t.live) and t.approval == 0 and t.stop != "asked"),
      (e == "reboot" and pending(s)) implies
        (if (s.native) t.stop == "submitted" else Set("changed","expired").contains(t.stop)),
      not(pending(s)) implies ((release or t.stop == s.stop) and t.form == s.form and not(t.live or t.retry)),
      (pending(s) and not(s.native) and observed and s.original != s.candidate) implies
        (t.approval == 0 and t.stop == (if (s.now >= s.deadline) "expired" else "changed")),
      (s.live and s.availability == "ready" and s.original != s.candidate and e == "yesPending") implies
        (t.approval == 0 and t.stop == "changed"),
      (pending(s) and not(s.native) and t.stop == "changed") implies
        (s.now < s.deadline and (e == "changed" or e == "reboot" or s.original != s.candidate)),
      (pending(s) and s.now < s.deadline and Set("wake","shutdown").contains(s.availability) and
        Set("yes","guard","patrol","verifiedPatrol").contains(e)) implies (t.stop == s.stop and t.retry == s.retry),
    }
  }


  pure def formProgress(s: State): bool = {
    val checked = via(s,["restart","verifiedPatrol"])
    val passed = via(s,["deadline","restart","offerUnavailable"])
    val commit = via(s,["wakeEnd","recoveredOffer","guard"])
    and {
      (pending(s) and s.native) implies (checked.stop == "submitted" and checked.stops == s.stops),
      (pending(s) and not(s.native)) implies (passed.stop == "expired" and
        (if (s.repeated or s.now >= s.deadline) checked.stop == "expired"
         else if (s.original != s.candidate) checked.stop == "changed"
         else checked.live and checked.repeated and checked.form == s.form+1 and checked.stops == 0)),
      (pending(s) and not(s.native) and s.approval == 0 and s.availability != "shutdown") implies
        via(s,["deadline","patrol"]).stop == "expired",
      (s.approval != 0) implies
        (if (s.now >= s.deadline) commit.stop == "expired"
         else if (s.original != s.candidate) commit.stop == "changed"
         else commit.stop == "submitted" and commit.stops == 1),
    }
  }
  var state: State
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  run custodyTest = init.expect(
    Set(uncertain,advance(initial,"auto"),via(initial,["auto","intent"]),advance(initial,"submitRecycle"),
        advance(waiting,"yes"),via(waiting,["yesPending","nativeSaved"])).forall(s =>
      Set(s,advance(s,"restart"),advance(s,"leave"),advance(s,"rejoin"),advance(s,"hour")).forall(t =>
        unsettled(t) and claims.forall(e => claim(t,e) == t) and healthy(t) == t and
        Set("stall","park","observeRecycle","ask","submitRecycle").forall(e => advance(t,e) == t))) and
    Set("sameBoot","otherMachine","otherDomain","noEvidence","lateBoot").forall(e =>
      advance(advance(initial,"intent"),e).manual) and not(via(initial,["intent","priorBoot"]).manual))
  run budgetTest = init.expect(
    0.to(3).forall(n => 0.to(6).forall(count => Set(false,true).forall(used => {
      val s = { ...initial, history: 1.to(count).fold([], (xs,_) => xs.append(4000)), automatic: n, extra: used }
      val a = claim(s,"auto")
      val b = claim(s,"extra")
      and {
        (a.attempt == "claimed") == (count < 6),
        (b.attempt == "claimed") == (count < 6 and n == 3 and not(used)),
        a.automatic <= 3 and b.automatic == n,
        (a.attempt == "claimed") implies (recent(a).length() == count+1),
        (b.attempt == "claimed") implies (b.extra and recent(b).length() == count+1),
        claim(advance(s,"hour"),"auto") != advance(s,"hour"),
        advance(a,"absent") == a,
        (a.attempt == "claimed") implies via(a,["lost","absent"]).due == s.now+(if (n == 0) 30 else 120),
        via(s,["user","fail"]).due == s.now+(if (n == 3) 600 else if (n == 2) 120 else 30),
      }
    }))) and claim(failed,"auto") == failed and claim(advance(failed,"slow"),"auto").phase == "recovering")
  run fastLaunchTest = init.expect({
    val start = via(initial,["auto","attached","exit","auto","attached","exit","auto"])
    Set(["attached","exit"],["lost","fast","absent"],["restart","absent"],["fail","park","rejoin"]).forall(es => {
      val s = via(start,es)
      val delayed = claim(s,"auto")
      delayed == { ...s, phase: "exhausted", due: start.slowUntil } and
        claim(advance(delayed,"slow"),"auto").attempt == "claimed"
    })
  })
  run membershipTest = init.expect(
    Set(advance(initial,"park"),via(initial,["user","fail","park"]),waiting,restart(waiting),
      advance(waiting,"yesPending"),advance(failed,"observeRecycle"),
      uncertain,advance(failed,"extra"),advance(uncertain,"leave")).forall(s => rotations.forall(e => {
      val t = advance(advance(s,"tick"),e)
      and {
        s.incident != t.incident and t.opened == t.now and t.opened != s.opened,
        t.stop == "" and t.expires == 0 and t.deadline == 0 and t.original == none and t.approval == 0 and
          not(t.used or t.reserved or t.live or t.mod or t.notice or t.parked or t.authorized or t.retry),
        t.recycle == "" and t.history == s.history and t.automatic == s.automatic and t.extra == s.extra,
        not(unsettled(s)) implies detach(s).phase == "closed",
        not(detach(s).member),
      }
    })))
  run retireTest = init.expect(
    Set(advance(initial,"submitRecycle"),advance(waiting,"yes")).forall(s =>
      via(s,["leave","retired"]).phase == "closed" and
      via(s,["leave","rejoin","attached"]).phase != "ready" and
      via(s,["leave","rejoin","retired","auto"]).phase == "recovering") and
    via(uncertain,["leave","absent"]).phase == "closed" and
    via(waiting,["leave"]).stop == "" and
    via(warmed,["tick","pair","leave","rejoin"]).automatic == 0)
  run stabilityTest = init.expect(paths.forall(p => {
    val routeStart = via(failed,["extra","attached",p,"tick",p,"tick",p,"tick",p,"tick",p,"tick",p])
    val s = via(routeStart,["tick",p])
    val t = advance(s,"outage")
    and {
      routeStart.phase == "ready" and s.phase == "closed",
      Set("route","rejoin","exit","leave","user").forall(e => {
        val changed = advance(warmed,e)
        report(changed,warmed,true) == changed and report(changed,warmed,false) == changed
      }),
      t.incident != s.incident and t.opened == t.now and t.automatic == 0 and not(t.extra) and t.history == s.history,
      Set("route","restart","miss","gap").forall(e => via(warmed,[e,"tick",p]).stable == advance(advance(warmed,e),"tick").now),
      via(warmed,["exit",p]).phase == "pending",
    }
  }))
  run confirmationClosureTest = init.expect({
    val closure = 1.to(16).fold({seen:Set(waiting),front:Set(waiting)},(xs,_) => {
      val fresh = xs.front.map(s => formEvents.map(e => advance(s,e))).flatten().exclude(xs.seen)
      {seen:xs.seen.union(fresh),front:fresh}
    })
    closure.front == Set() and closure.seen.forall(s => formProgress(s) and formEvents.forall(e => formLaw(s,e)))
  })
  run confirmationTest = init.expect({
    val orphan = restart(waiting)
    val fresh = advance(orphan,"verifiedPatrol")
    and {
      advance(waiting,"verifiedPatrol") == waiting,
      Set("route","originChanged","evidenceChanged","park","rejoin","user").forall(e =>
        via(waiting,[e,"yes"]).stop != "submitted" and via(orphan,[e,"verifiedPatrol"]).stop != "asked"),
      orphan.retry and not(orphan.live) and orphan.stop == "" and orphan.expires == 0,
      fresh.form != waiting.form and fresh.live and fresh.repeated,
      via(orphan,["delay","restart","verifiedPatrol"]).expires == waiting.deadline,
      via(orphan.with("now",orphan.now-100),["verifiedPatrol","yesPending","delay","delay","fast","fast","guard"]).stop == "expired",
      via(waiting,["slow","restart","verifiedPatrol"]).stop == "expired",
      via(waiting,["deadline","evidenceChanged","no"]).stop == "expired",
      answer(fresh,fresh.incident-1,fresh.form,"yes") == fresh,
      guard(advance(fresh,"yesPending"),fresh.incident-1,fresh.form,false).stops == 0,
      answer(fresh,fresh.incident,fresh.form,"yes").stop == "submitted",
      advance(fresh,"oldYes") == fresh and advance(fresh,"oldNo") == fresh,
      via(fresh,["restart","verifiedPatrol"]).stop == "expired",
      via(orphan,["attached","verifiedPatrol"]).stop == "",
      Set("route","originChanged","evidenceChanged").forall(e =>
        via(waiting,[e,"recoveredOffer","yes"]).stop == "changed" and
        via(orphan,[e,"recoveredOffer","verifiedPatrol","restart","restoreOriginal","ask"]).stop == "changed" and
        via(waiting,["yesPending",e,"patrol","guard","restoreOriginal","restart","verifiedPatrol"]).stop == "changed"),
      via(waiting,["yesPending","evidenceChanged","verifiedPatrol","restoreOriginal","guard"]).stop == "changed",
      via(waiting,["reboot","restoreOriginal","verifiedPatrol","ask"]).stop == "changed",
      via(waiting,["yesPending","nativeSaved","deadline","reboot"]).stop == "submitted",
    }
  })
  run legacyConfirmationTest = init.expect({
    val legacy = via(initial,["stall","legacyAsk"])
    val manual = via(legacy,["restart","tick","restart","verifiedPatrol"])
    val fresh = advance(manual,"ask")
    and {
      legacyEntry(manual) and not(manual.live or manual.retry),
      fresh.live and fresh.repeated and fresh.form == 2 and fresh.expires == legacy.expires,
      via(fresh,["oldYes","restart","verifiedPatrol","ask"]).stop == "expired",
      via(fresh,["oldNo","yes"]).stops == 1,
      via(legacy,["deadline","restart","verifiedPatrol","ask"]).stop == "expired",
      via(manual,["deadline","ask"]).stop == "expired",
      via(manual,["reboot","restoreOriginal","verifiedPatrol","ask"]).stop == "changed",
      Set("legacyNoExpiry","legacyRepeated").forall(e =>
        via(initial,["stall",e,"restart","verifiedPatrol","ask"]).stop == "expired"),
    }
  })
  run incidentDecisionTest = init.expect({
    val back = via(waiting,["no","attached"])
    val brief = via(back,["exit","stall","ask"])
    val again = via(back,["pair","tick","pair","tick","pair","tick","pair","tick","pair","tick","pair","tick","pair",
      "outage","stall","ask"])
    val retired = via(waiting,["yes","retired","stall","ask","yes"])
    and {
      canRetryIdle(back) and back.stop == "" and back.expires == 0 and back.used,
      brief.incident == waiting.incident and brief.form == 1 and not(brief.live),
      again.incident != waiting.incident and again.form == 1 and again.live,
      retired.used and retired.stops == 1 and retired.form == 1 and not(retired.live or retired.native),
      Set("no","changed","expired").forall(choice => claims.forall(kind => {
        val start = if (kind == "extra") via(failed,["stall","ask"]) else waiting
        val decided = advance(start,choice)
        val claimed = advance(decided,kind)
        val lost = via(claimed,["lost","absent","stall","ask"])
        val restored = via(lost,["attached","exit","restart","stall","recoveredOffer","ask","yes"])
        claimed.attempt == "claimed" and lost.phase == "blocked" and lost.stop == decided.stop and
          Set(decided,claimed,lost,restored).forall(t => t.incident == start.incident and t.used and
            t.form == start.form and t.stops == 0 and not(t.live or t.retry))
      })),
    }
  })
  run delayReplayTest = init.then(take("auto")).then(take("fail")).then(take("user")).then(take("fail"))
    .then(take("auto")).then(take("fast")).then(take("auto")).then(take("fail")).then(take("delay"))
    .then(take("auto")).then(take("fail")).then(take("extra")).then(take("fail")).then(take("slow"))
    .then(take("auto")).then(take("fail")).then(take("slow")).then(take("auto")).then(take("hour")).then(take("auto"))
  run fastLaunchReplayTest = init.then(take("auto")).then(take("attached")).then(take("exit"))
    .then(take("auto")).then(take("attached")).then(take("exit")).then(take("auto")).then(take("attached"))
    .then(take("exit")).then(take("auto")).then(take("slow")).then(take("auto"))
  run uncertainDelayReplayTest = init.then(take("auto")).then(take("absent")).expect(state.attempt == "claimed")
    .then(take("fail")).then(take("fast")).then(take("auto")).then(take("lost"))
    .then(take("fast")).then(take("absent")).then(take("auto")).expect(state.phase == "pending")
    .then(take("delay")).then(take("auto")).then(take("lost")).then(take("delay"))
    .then(take("absent")).then(take("auto")).expect(state.phase == "exhausted")
    .then(take("slow")).then(take("auto")).then(take("attached")).expect(state.phase == "ready")
  run rotationReplayTest = init.then(take("user")).then(take("fail")).then(take("park")).then(take("tick"))
    .then(take("legacyPair")).then(take("observeRecycle")).then(take("rejoin")).then(take("leave"))
    .then(take("rejoin")).then(take("auto")).then(take("restart")).then(take("promotion")).then(take("auto"))
    .then(take("absent")).then(take("auto")).then(take("attached"))
  run bootReplayTest = init.then(take("auto")).then(take("intent")).then(take("sameBoot")).then(take("otherMachine")).then(take("otherDomain"))
    .then(take("noEvidence")).then(take("lateBoot")).then(take("priorBoot"))
  action askStop = init.then(take("stall")).then(take("ask"))
  run consentReplayTest = askStop.then(take("restart")).then(take("verifiedPatrol"))
    .then(take("oldYes")).then(take("oldNo")).then(take("verifiedPatrol")).then(take("yes")).then(take("restart"))
    .expect(state.stop == "submitted" and state.stops == 1)
  run refusalReplayTest = askStop.then(take("no")).then(take("restart"))
    .then(take("verifiedPatrol")).then(take("ask")).then(take("attached"))
  run abandonedReplayTest = askStop.then(take("restart")).then(take("verifiedPatrol"))
    .then(take("restart")).then(take("verifiedPatrol")).then(take("attached"))
  run changedOfferReplayTest = askStop.then(take("restart")).then(take("evidenceChanged"))
    .then(take("verifiedPatrol")).then(take("restart")).then(take("recoveredOffer")).then(take("ask")).then(take("attached"))
  run liveRevisionReplayTest = askStop.then(take("evidenceChanged")).then(take("recoveredOffer")).then(take("yes"))
    .then(take("restoreOriginal")).then(take("restart")).then(take("ask"))
    .expect(state.stop == "changed" and state.stops == 0)
  run restoredOriginReplayTest = askStop.then(take("restart")).then(take("originChanged")).then(take("recoveredOffer"))
    .then(take("verifiedPatrol")).then(take("restoreOriginal")).then(take("restart")).then(take("verifiedPatrol")).then(take("ask"))
    .expect(state.stop == "changed" and state.form == 1)
  run staleGuardReplayTest = askStop.then(take("yesPending")).then(take("evidenceChanged")).then(take("patrol"))
    .expect(state.approval == state.form and state.stop == "asked")
    .then(take("guard")).then(take("restoreOriginal")).then(take("restart")).then(take("ask"))
    .expect(state.stop == "changed" and state.stops == 0)
  run expiredFormReplayTest = askStop.then(take("slow")).then(take("restart")).then(take("verifiedPatrol")).then(take("ask"))
    .expect(state.stop == "expired" and state.form == 1)
  run expiredRetryReplayTest = askStop.then(take("restart")).then(take("offerUnavailable")).then(take("deadline"))
    .then(take("evidenceChanged")).then(take("verifiedPatrol")).then(take("restart")).then(take("ask"))
    .expect(state.stop == "expired" and state.form == 1)

  run busyWakeReplayTest = askStop.then(take("wakeStart")).then(take("patrol")).then(take("yes")).then(take("guard"))
    .expect(state.stop == "asked" and state.stops == 0)
    .then(take("wakeEnd")).then(take("guard")).then(take("restart"))
    .expect(state.stop == "submitted" and state.stops == 1)
  run handoffGuardReplayTest = askStop.then(take("yesPending")).then(take("shutdown")).then(take("patrol")).then(take("guard"))
    .then(take("restart")).then(take("verifiedPatrol")).then(take("yesPending")).then(take("oldGuard"))
    .expect(state.stops == 0 and state.approval == 2)
    .then(take("guard")).expect(state.stop == "submitted" and state.stops == 1)
  run lostReplyReplayTest = askStop.then(take("shutdown")).then(take("yes")).then(take("restart")).then(take("verifiedPatrol"))
    .then(take("oldYes")).then(take("oldNo")).then(take("no")).expect(state.stop == "declined" and state.stops == 0)
  run retryFormReplayTest = askStop.then(take("restart")).then(take("tick")).then(take("offerUnavailable"))
    .then(take("formUnavailable")).then(take("restart")).then(take("verifiedPatrol"))
    .expect(state.live and state.form == 2 and state.expires == waiting.expires)
    .then(take("oldYes")).then(take("oldNo")).then(take("yes")).expect(state.stops == 1)
  run nativeCommitReplayTest = askStop.then(take("yesPending")).then(take("nativeSaved")).then(take("reboot"))
    .then(take("verifiedPatrol")).then(take("ask")).expect(state.stop == "submitted" and state.stops == 0)
  run shortRecoveryReplayTest = askStop.then(take("no")).then(take("attached"))
    .expect(canRetryIdle(state) and state.used)
    .then(take("exit")).then(take("stall")).then(take("ask")).expect(state.form == 1 and not(state.live))
  run lostLaunchReplayTest = askStop.then(take("no")).then(take("fast")).then(take("auto")).then(take("lost"))
    .then(take("absent")).then(take("stall")).then(take("ask")).expect(state.stop == "declined" and state.form == 1)
  run retiredStopReplayTest = askStop.then(take("yes")).then(take("retired")).then(take("stall")).then(take("ask"))
    .expect(state.used and state.form == 1 and state.stops == 1 and not(state.native or state.live))
  run observedGuardReplayTest = askStop.then(take("yesPending")).then(take("evidenceChanged")).then(take("verifiedPatrol"))
    .expect(state.stop == "changed" and state.approval == 0)
    .then(take("restoreOriginal")).then(take("guard")).expect(state.stops == 0)
  run waitingGuardReplayTest = askStop.then(take("wakeStart")).then(take("yes")).then(take("wakeEnd"))
    .expect(state.approval == state.form and not(state.reserved))
    .then(take("evidenceChanged")).then(take("patrol")).then(take("restoreOriginal")).then(take("guard"))
    .expect(state.stop == "changed" and state.stops == 0)
  run rebootedReplayTest = askStop.then(take("restart")).then(take("reboot")).then(take("restoreOriginal"))
    .then(take("verifiedPatrol")).then(take("ask")).expect(state.stop == "changed" and state.form == 1)
  run legacyManualReplayTest = init.then(take("stall")).then(take("legacyAsk")).then(take("restart"))
    .then(take("tick")).then(take("verifiedPatrol")).expect(legacyEntry(state) and not(state.live))
    .then(take("ask")).expect(state.live and state.repeated and state.expires == waiting.expires)
    .then(take("restart")).then(take("verifiedPatrol")).then(take("ask")).expect(state.stop == "expired")
  run legacyNoExpiryReplayTest = init.then(take("stall")).then(take("legacyNoExpiry")).then(take("restart"))
    .then(take("verifiedPatrol")).then(take("ask")).expect(state.stop == "expired" and not(state.live))

  run stabilityReplayTest = init.then(take("auto")).then(take("attached")).then(take("pair"))
    .then(take("tick")).then(take("pair")).then(take("tick")).then(take("pair")).then(take("tick")).then(take("pair"))
    .then(take("tick")).then(take("pair")).then(take("tick")).then(take("pair"))
    .then(take("route")).then(take("tick")).then(take("pair")).then(take("gap")).then(take("pair")).then(take("oldMiss"))
    .then(take("tick")).then(take("pair")).then(take("tick")).then(take("pair")).then(take("tick")).then(take("pair"))
    .then(take("tick")).then(take("pair")).then(take("tick")).then(take("pair")).then(take("tick")).then(take("pair")).then(take("outage"))
  run roomReplayTest = init.then(take("auto")).then(take("attached")).then(take("roomWin")).then(take("tick"))
    .then(take("roomWin")).then(take("tick")).then(take("roomWin")).then(take("tick")).then(take("roomWin"))
    .then(take("tick")).then(take("roomWin")).then(take("tick")).then(take("roomWin")).then(take("tick")).then(take("roomWin"))
    .then(take("outage"))
}
