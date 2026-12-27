




module agyHeld {
  pure val ttl = 600000
  type Tool = { phase: str, at: int }
  pure val absent = { phase: "", at: -1 }
  pure def pending(t: Tool): bool = t.phase == "pending" or t.phase == "running"
  type Hold = {
    mode: str, stage: str, enabled: bool, authorized: bool, guard: str,
    generation: int, revision: int, checked: int, now: int, a: Tool, b: Tool,
    pendingClose: str, budget: int, rearm: bool, pause: str, capable: bool,
    unresolved: bool, idleSince: int, turn: str, commands: int, stops: int, opens: int
  }
  pure def initial(mode: str): Hold = {
    mode: mode, stage: "live", enabled: true, authorized: true, guard: "",
    generation: 1, revision: 1, checked: -1, now: 0, a: absent, b: absent, pendingClose: "", budget: 0,
    rearm: false, pause: "", capable: true, unresolved: false, idleSince: -1, turn: "", commands: 0, stops: 0, opens: 0
  }
  pure val holder = initial("holder")
  pure val direct = initial("direct")
  pure def count(s: Hold): int = (if (pending(s.a)) 1 else 0) + (if (pending(s.b)) 1 else 0)
  pure def expired(s: Hold): bool =
    count(s) > 0 and Set(s.a,s.b).forall(t => not(pending(t)) or s.now - t.at >= ttl)
  pure def control(s: Hold): bool = s.enabled and s.authorized
  pure def quiet(s: Hold): bool = control(s) and s.guard == "" and s.turn == "" and s.stage == "live"
  pure def waiting(s: Hold): bool = s.pause == "waiting"
  pure def held(s: Hold): bool = count(s) > 0 or s.pendingClose != "" or s.unresolved
  pure def idleUnknown(s: Hold): bool = s.unresolved and s.pendingClose == "" and count(s) == 0
  pure def idleDue(s: Hold): bool = expired(s) or idleUnknown(s) and s.now-s.idleSince >= ttl
  pure def incident(s: Hold): bool = quiet(s) and count(s) == 0 and s.pendingClose == "terminal" and
    s.capable and s.budget == 1 and not(waiting(s) or s.rearm)
  pure def canRecover(s: Hold): bool = quiet(s) and count(s) == 0 and s.capable and
    Set("terminal","compact").contains(s.pendingClose) and not(s.rearm or waiting(s)) and s.budget == 0
  pure def code(s: Hold): str =
    if (not(s.enabled)) "member_disabled"
    else if (s.stage == "closing") "agy_recovery_resetting"
    else if (s.pendingClose == "closeUnverified") "agy_recovery_close_unverified"
    else if (s.stage == "verifying") "agy_previous_unresolved"
    else if (s.stage != "live" or s.turn != "" or s.guard != "") ""
    else if (s.pendingClose == "config") "agy_recovery_config_unverified"
    else if (count(s) > 0) "agy_recovery_active_tools"
    else if (s.pendingClose == "") (if (s.unresolved) "agy_idle_unverified" else "")
    else if (not(s.capable)) "agy_recovery_close_unsupported"
    else if (s.budget > 0) "agy_recovery_already_used"
    else "agy_stop_unverified"

  pure def invalidate(s: Hold): Hold = { ...s, revision: s.revision+1 }
  pure def update(s: Hold, t: Tool, phase: str): Tool =
    if (t.phase == "done" or (t.phase == "running" and phase == "pending")) t
    else { phase: phase, at: s.now }
  pure def tools(s: Hold, second: bool, phase: str): Hold =
    if (s.stage != "live" or not(s.authorized)) s
    else invalidate(if (second) { ...s, b: update(s,s.b,phase) } else { ...s, a: update(s,s.a,phase) })

  pure def begin(s: Hold, kind: str): Hold =
    if (not(quiet(s)) or held(s) or waiting(s) or s.rearm) s
    else invalidate({ ...s, turn: kind, a: absent, b: absent })
  pure def finish(s: Hold, result: str): Hold =
    if (s.turn == "" or s.stage != "live") s
    else if (result == "end") invalidate({ ...s, turn: "", a: absent, b: absent,
      budget: 0, pendingClose: "", unresolved: false, idleSince: -1 })
    else invalidate({ ...s, turn: "", unresolved: true, idleSince: s.now, pendingClose:
      if (s.turn == "compact") "compact" else if (result == "noStop") "terminal" else "" })



  pure def requestClose(s: Hold, extra: bool): Hold =
    if (if (extra) incident(s) else canRecover(s))
      invalidate({ ...s, stage: "closing", pendingClose: "closeUnverified",
        commands: s.commands+1, budget: s.budget+1 })
    else s
  pure def recover(s: Hold): Hold =
    if (not(quiet(s))) s
    else if (s.rearm and (count(s) == 0 or expired(s)))
      invalidate({ ...s, stage: "verifying", stops: s.stops+1 })

    else if (s.mode == "holder" and idleDue(s) and not(waiting(s)) and
      not(Set("closeUnverified","config").contains(s.pendingClose)))
      { ...s, checked: s.revision }
    else requestClose(s,false)
  pure def idleProof(s: Hold): Hold =
    if (not(quiet(s)) or s.checked != s.revision) s
    else invalidate({ ...s, a: absent, b: absent, unresolved: false, idleSince: -1,
      pendingClose: if (Set("closeUnverified","config").contains(s.pendingClose)) s.pendingClose else "" })
  pure def detach(s: Hold): Hold =
    if (Set("closed","verifying").contains(s.stage)) invalidate(s)
    else if (s.mode == "holder") invalidate({ ...s, stage: "detached" })
    else invalidate({ ...s, stage: "verifying" })
  pure def died(s: Hold): Hold =
    if (s.stage != "verifying" or not(control(s))) s
    else invalidate({ ...s, stage: "closed", pendingClose: "", a: absent, b: absent,
      budget: if (s.rearm) 0 else s.budget, rearm: false, unresolved: false, idleSince: -1, turn: "", guard: "" })
  pure val gates = Set("native","configuring","settlingAbsent","submitting","approval","restartUnsettled","question")
  pure val cuts = Set("handoff","restart","upgrade")
  pure val changes = Set("takeover","leave","otherGeneration","otherSession","promote","ownerUser")
  pure val times = Map("ms" -> 1,"before" -> 599999,"ttl" -> 600000)

  pure def rewind(t: Tool): Tool = if (pending(t)) { ...t, at: 0 } else t
  pure val events = gates.union(cuts).union(changes).union(times.keys()).union(Set(
    "prompt","compact","end","noStop","timeout","newTool","running","toolB","completed","failed","cancelled",
    "cancelB","historicalLoad","historicalResume","lateTool","status","clear","configLost","on","off",
    "poll","nativeIdle","unverified","retry","closeOk","closeLost","disconnect","alive","dead","reopen","attach",
    "reboot","noCapability","waiting","expired","released","oldRetry","oldProof","oldClose","clockBack"))
  pure def advance(s: Hold, e: str): Hold =
    if (times.keys().contains(e)) { ...s, now: s.now+times.get(e) }
    else if (e == "clockBack") { ...s, now: 0, a: rewind(s.a), b: rewind(s.b) }
    else if (changes.contains(e)) invalidate({ ...s, authorized: false, rearm: false })
    else if (cuts.contains(e)) detach(s)
    else if (e == "off") detach({ ...s, enabled: false, rearm: false })
    else if (e == "on" and s.authorized)
      { ...s, enabled: true, rearm: s.stage != "closed", pause: "", budget: if (s.stage == "closed") 0 else s.budget }
    else if (e == "disconnect" or e == "reboot")
      (if (s.stage == "closed") s else invalidate({ ...s, stage: "verifying" }))
    else if (e == "attach" and s.stage == "detached" and control(s)) invalidate({ ...s, stage: "live" })
    else if (e == "dead") died(s)
    else if (e == "reopen" and s.stage == "closed" and control(s) and not(waiting(s)))
      invalidate({ ...s, stage: "live", generation: s.generation+1, opens: s.opens+1 })
    else if (not(control(s))) s
    else if (Set("waiting","expired","released").contains(e)) { ...s, pause: e }
    else if (e == "noCapability") { ...s, capable: false }
    else if (e == "poll") recover(s)
    else if (e == "retry") requestClose(s,true)
    else if (s.stage == "closing")
      (if (e == "closeOk") { ...s, stage: "verifying", pendingClose: "" }
       else if (e == "closeLost") { ...s, stage: "live" } else s)
    else if (s.stage != "live") s
    else if (e == "nativeIdle") idleProof(s)
    else if (Set("prompt","compact").contains(e)) begin(s,e)
    else if (Set("end","noStop","timeout").contains(e)) finish(s,e)
    else if (gates.contains(e) and s.guard == "") invalidate({ ...s, guard: e })
    else if (e == "clear") invalidate({ ...s, guard: "" })
    else if (e == "configLost" and s.guard == "configuring")
      invalidate({ ...s, guard: "", pendingClose: if (s.pendingClose == "closeUnverified") s.pendingClose else "config" })
    else if (e == "newTool") tools(s,false,"pending")
    else if (e == "running") tools(s,false,"running")
    else if (Set("completed","cancelled","failed").contains(e)) tools(s,false,"done")
    else if (e == "toolB") tools(s,true,"running")
    else if (e == "cancelB") tools(s,true,"done")
    else s

  pure def path(s: Hold, es: List[str]): Hold = es.foldl(s,(a,e) => advance(a,e))
  type View = { stage: str, tools: int, code: str, step: str, budget: int, rearm: bool, incident: bool,
    commands: int, stops: int, opens: int }
  pure def project(s: Hold): View = {
    val step = if (not(control(s)) or s.rearm or s.stage != "live" or s.guard != "" or s.turn != "") ""
      else if (incident(s)) "retry"
    else if (idleDue(s) or
        Set("agy_recovery_close_unverified","agy_recovery_close_unsupported",
        "agy_recovery_config_unverified","agy_recovery_already_used").contains(code(s))) "on" else ""
    { stage: s.stage, tools: count(s), code: code(s), step: step, budget: s.budget, rearm: s.rearm,
      incident: incident(s), commands: s.commands, stops: s.stops, opens: s.opens }
  }
  pure def legal(s: Hold, e: str): bool = {
    val t = advance(s,e)
    and {
      t.budget >= 0 and t.budget <= 2,
      (t.commands > s.commands) implies (quiet(s) and count(s) == 0 and s.capable and not(waiting(s))
        and ((e == "poll" and s.budget == 0) or (e == "retry" and incident(s)))
        and t.pendingClose == "closeUnverified" and t.budget == s.budget+1),
      (t.budget < s.budget) implies (e == "end" or e == "dead" and s.rearm or e == "on" and s.stage == "closed"),
      (t.stops > s.stops) implies (e == "poll" and quiet(s) and s.rearm and (expired(s) or count(s) == 0)),
      (s.pendingClose == "closeUnverified" and t.pendingClose != s.pendingClose) implies
        (e == "closeOk" and s.stage == "closing" or e == "dead" and s.stage == "verifying"),
      (t.opens > s.opens) implies (s.stage == "closed" and e == "reopen" and control(s) and not(waiting(s))),
      (count(t) < count(s)) implies Set("end","completed","cancelled","failed","cancelB","dead","nativeIdle").contains(e),
      (not(s.authorized)) implies (s.commands == t.commands and s.stops == t.stops and s.opens == t.opens),
      (t.turn != s.turn and t.turn != "") implies (quiet(s) and not(held(s) or waiting(s) or s.rearm)),
      (e == "nativeIdle" and not(quiet(s) and s.revision == s.checked)) implies t == s,
      Set("status","alive","historicalLoad","historicalResume","oldProof","oldClose","oldRetry","lateTool","unverified")
        .contains(e) implies t == s,
    }
  }
  pure val blocked = path(holder,["prompt","newTool","running","timeout"])
  pure val uncertain = path(holder,["prompt","noStop"])
  pure val closing = advance(uncertain,"poll")
  pure val lost = advance(closing,"closeLost")
  pure val resumed = path(closing,["closeOk","dead","reopen"])
  pure val once = path(resumed,["prompt","noStop"])
  pure val twice = path(once,["retry","closeOk","dead","reopen","prompt","noStop"])
  pure val samples = Set(holder,direct,blocked,uncertain,closing,lost,resumed,once,twice,
    advance(once,"waiting"),advance(once,"released"),advance(once,"expired"),
    path(blocked,["on","ttl"]),path(blocked,["ttl","poll"]),path(blocked,["off","on"]),
    path(holder,["compact","newTool","noStop"]),path(holder,["configuring","configLost"]),
    path(uncertain,["noCapability"]),path(direct,["prompt","running","restart"]),path(lost,["on","poll"]),
    path(lost,["takeover"]),path(holder,["prompt","native"]),path(once,["question"]),path(closing,["closeOk","dead"]))



  pure def rank(s: Hold): int =
    if (s.stage == "detached") 8 else if (s.stage == "verifying") 2 else if (s.stage == "closed") 1
    else if (s.rearm) (if (count(s) > 0 and not(expired(s))) 4 else 3)
    else if (held(s) and s.mode == "holder" and not(idleDue(s))) 7
    else if (held(s)) (if (s.checked != s.revision) 6 else 5) else 0
  pure def progress(s: Hold): bool = {
    val moves = if (s.stage == "detached") Set("attach")
      else if (s.stage == "verifying") Set("dead")
      else if (s.stage == "closed") Set("reopen")
      else if (s.rearm and count(s) > 0 and not(expired(s))) Set("ttl")
      else if (s.rearm) Set("poll")
    else if (s.mode == "direct") Set("on")
    else if (not(idleDue(s))) Set("ttl")
    else Set("poll","nativeIdle")
    val successors = moves.map(e => advance(s,e)).exclude(Set(s))
    rank(s) == 0 or (successors.size() > 0 and successors.forall(t => rank(t) < rank(s)))
  }
  var book: Hold
  var event: str
  var state: View
  action init(mode: str): bool = all { book' = initial(mode), state' = project(initial(mode)), event' = mode }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }
  run transitionTest = init("holder").expect(samples.forall(s => events.forall(e => legal(s,e))))
  run drainedTest = init("holder").expect(Set(holder,direct).forall(initialState =>
    Set([],["newTool"],["newTool","toolB"]).forall(es => {
      val timed = path(advance(initialState,"prompt"),es.append("timeout"))
      val silent = path(timed,["cancelled","cancelB","before"])
      val due = advance(silent,"ms")
      val checked = advance(due,"poll")
      and {
        progress(silent), progress(checked), project(silent).step == "", project(due).step == "on",
        held(advance(due,"nativeIdle")), advance(silent,"poll") == silent,
        held(advance(checked,"nativeIdle")) == (initialState.mode == "direct"),
        path(checked,["unverified","on","poll","dead","reopen"]).opens == 1,
        Set(silent,due,checked).forall(s => events.forall(e => legal(s,e))),
      }
    })))
  run reenableTest = init("holder").expect(Set(uncertain,once).forall(s => {
    val closed = path(s,["poll","retry","closeOk","dead"])
    val off = advance(closed,"off")
    val reenabled = advance(off,"on")
    val opened = advance(reenabled,"reopen")
    closed.stage == "closed" and progress(reenabled) and not(opened.rearm) and opened.stage == "live" and
      opened.stops == closed.stops and opened.opens == closed.opens+1 and opened.budget == 0 and
      events.forall(e => legal(off,e) and legal(reenabled,e))
  }))
  run persistenceTest = init("holder").expect(cuts.forall(c => gates.forall(g => {
    val guarded = path(lost,[c,"attach",g])
    val cleared = path(guarded,["configLost","clear","poll","retry"])
    events.forall(e => legal(guarded,e) and legal(cleared,e)) and
      cleared.pendingClose == "closeUnverified" and project(cleared).step == "on" and cleared.commands == 1
  })))
  run progressTest = init("direct").expect(Set("direct","holder").forall(m =>
    Set("timeout","noStop").forall(end => cuts.forall(c => {
      val stuck = path(initial(m),["prompt","newTool","toolB",end,c,"on"])
      val pathStates = ["attach","ttl","poll","dead","reopen"].foldl([stuck],(xs,e) =>
        xs.append(advance(xs.nth(xs.length()-1),e)))
      pathStates.indices().forall(i => progress(pathStates.nth(i))) and
        pathStates.nth(5).stage == "live" and count(pathStates.nth(5)) == 0 and
        not(pathStates.nth(5).rearm) and pathStates.nth(5).opens == 1
    }))))
  run silenceTest = init("holder").expect(cuts.forall(c => {
    val before = path(blocked,["before",c,"attach"])
    val expiredTools = advance(before,"ms")
    val checked = advance(expiredTools,"poll")
    val known = advance(checked,"nativeIdle")
    val stale = path(checked,["toolB","nativeIdle"])
    project(before).step == "" and project(expiredTools).step == "on" and
      progress(expiredTools) and progress(checked) and count(known) == 0 and not(held(known)) and
      count(stale) == 2 and not(expired(stale)) and path(stale,["cancelB","cancelled"]).a.phase == "done"
  }))
  run noInterruptionTest = init("holder").expect(gates.union(Set("prompt","compact")).forall(g => {
    val s = path(holder,[g,"running","on","ttl","poll","nativeIdle","poll"])
    s.stops == 0 and s.commands == 0 and count(s) == 1 and s.rearm
  }))
  run incidentTest = init("holder").expect(Set("","expired","released","waiting").forall(p => {
    val candidate = { ...once, pause: p }
    incident(candidate) == (p != "waiting") and not(incident({ ...candidate, pendingClose: "compact" }))
      and not(incident({ ...candidate, budget: 2 })) and gates.forall(g => not(incident(advance(candidate,g))))
  }))
  run durabilityTest = init("holder").expect(Set(closing,lost).forall(s => cuts.forall(c => {
    val attached = path(s,[c,"attach","oldClose","poll","retry"])
    val open = path(attached,["on","poll","dead","reopen"])
    code(attached) == "agy_recovery_close_unverified" and project(attached).step == "on" and
      attached.commands == 1 and open.stops == 1 and open.opens == 1 and open.budget == 0 and code(open) == ""
  })))
  run scopeTest = init("holder").expect(changes.forall(e => samples.forall(s => {
    val t = path(s,[e,"attach","on","poll","retry","dead","reopen"])
    t.commands == s.commands and t.stops == s.stops and t.opens == s.opens
  })))
  run budgetTest = init("holder").expect(incident(once) and twice.budget == 2 and not(incident(twice))
    and advance(twice,"poll") == twice and path(twice,["on","poll","dead","reopen"]).budget == 0
    and path(resumed,["prompt","end"]).budget == 0)

  run counterexampleTest = init("holder").expect({
    val request = path(blocked,["off","on","attach","ttl"])
    val prior = { ...once, pause: "released" }
    val previousSnapshot = { ...lost, pendingClose: "" }
    count(request) != 0 and request.rearm and advance(request,"poll").stops == 1 and
      code(previousSnapshot) == "agy_idle_unverified" and code(lost) == "agy_recovery_close_unverified" and
      prior.pause != "" and incident(prior)
  })

  run toolsReplayTest = init("holder").then(take("prompt")).then(take("newTool")).then(take("running"))
    .then(take("toolB")).then(take("timeout")).then(take("before")).then(take("restart")).then(take("attach"))
    .then(take("cancelB")).then(take("ms")).then(take("poll")).expect(state.step == "on" and state.tools == 1)
    .then(take("nativeIdle")).expect(state.tools == 0 and state.commands == 0 and state.step == "")
  run drainedReplayTest = init("holder").then(take("prompt")).then(take("newTool")).then(take("timeout"))
    .then(take("cancelled")).then(take("ttl")).then(take("poll")).expect(state.step == "on")
    .then(take("nativeIdle")).expect(state.code == "" and state.commands == 0)
  run closedReplayTest = init("holder").then(take("prompt")).then(take("noStop")).then(take("poll"))
    .then(take("closeOk")).then(take("dead")).then(take("off")).then(take("on")).then(take("reopen"))
    .expect(state.opens == 1 and not(state.rearm) and state.code == "")
  run weakFaultReplayTest = init("holder").then(take("prompt")).then(take("noStop")).then(take("poll"))
    .then(take("closeLost")).then(take("configuring")).then(take("configLost"))
    .expect(state.code == "agy_recovery_close_unverified" and state.step == "on")
  run escapeReplayTest = init("holder").then(take("prompt")).then(take("newTool")).then(take("timeout"))
    .then(take("off")).then(take("on")).then(take("attach")).then(take("poll")).then(take("ttl"))
    .then(take("poll")).then(take("alive")).then(take("reopen")).expect(state.opens == 0)
    .then(take("dead")).then(take("reopen")).expect(state.opens == 1 and not(state.rearm) and state.tools == 0)
  run directReplayTest = init("direct").then(take("prompt")).then(take("timeout")).then(take("ttl"))
    .then(take("poll")).then(take("nativeIdle")).expect(state.code == "agy_idle_unverified")
    .then(take("on")).then(take("poll")).then(take("dead")).then(take("reopen")).expect(state.opens == 1)
  run clockReplayTest = init("holder").then(take("prompt")).then(take("ttl")).then(take("running"))
    .then(take("timeout")).then(take("clockBack")).then(take("before")).expect(state.step == "")
    .then(take("ms")).expect(state.step == "on" and state.tools == 1)
  run staleToolsReplayTest = init("holder").then(take("newTool")).then(take("ttl")).then(take("poll"))
    .then(take("toolB")).then(take("nativeIdle")).expect(state.tools == 2 and state.step == "")
    .then(take("cancelled")).then(take("newTool")).then(take("cancelB")).expect(state.tools == 0)
  run boundaryReplayTest = init("holder").then(take("historicalLoad")).then(take("historicalResume"))
    .then(take("prompt")).then(take("running")).then(take("end")).then(take("toolB"))
    .expect(state.tools == 1).then(take("cancelB")).expect(state.tools == 0)
  run guardedReplayTest = init("holder").then(take("prompt")).then(take("running")).then(take("native"))
    .then(take("on")).then(take("ttl")).then(take("poll")).then(take("clear")).then(take("poll"))
    .expect(state.stops == 0).then(take("end")).then(take("poll")).then(take("dead")).then(take("reopen"))
    .expect(state.opens == 1 and state.stops == 1)
  run closeLostReplayTest = init("holder").then(take("prompt")).then(take("noStop")).then(take("poll"))
    .then(take("closeLost")).then(take("handoff")).then(take("attach")).then(take("poll"))
    .expect(state.code == "agy_recovery_close_unverified" and state.step == "on")
    .then(take("on")).then(take("poll")).then(take("dead")).then(take("reopen")).expect(state.commands == 1)
  run closeCutReplayTest = init("holder").then(take("prompt")).then(take("noStop")).then(take("poll"))
    .then(take("upgrade")).then(take("attach")).then(take("oldClose")).then(take("poll"))
    .expect(state.code == "agy_recovery_close_unverified" and state.commands == 1)
  run budgetReplayTest = init("direct").then(take("prompt")).then(take("noStop")).then(take("poll"))
    .then(take("closeOk")).then(take("dead")).then(take("reopen")).then(take("prompt")).then(take("noStop"))
    .then(take("waiting")).expect(not(state.incident)).then(take("expired")).expect(state.incident)
    .then(take("retry")).then(take("closeOk")).then(take("dead")).then(take("reopen"))
    .then(take("prompt")).then(take("noStop")).then(take("retry")).expect(state.commands == 2 and state.budget == 2)
  run compactReplayTest = init("holder").then(take("compact")).then(take("running")).then(take("noStop"))
    .then(take("failed")).then(take("poll")).then(take("closeOk")).then(take("dead")).then(take("reopen"))
    .then(take("compact")).then(take("noStop")).expect(not(state.incident) and state.step == "on")
  run changedReplayTest = init("holder").then(take("prompt")).then(take("noStop")).then(take("on"))
    .then(take("takeover")).then(take("poll")).then(take("retry")).then(take("reopen"))
    .expect(state.commands == 0 and state.stops == 0 and state.opens == 0)
}
