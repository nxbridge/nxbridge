module opening {


  type Slot = { phase: str, member: str, sid: str, retried: bool, sends: int, unknown: bool }
  pure val empty = { phase: "empty", member: "active", sid: "", retried: false, sends: 0, unknown: false }
  pure val events = Set("create","prepare","reply","unsaved","register","send","reject","lost","probe","dead","live",
    "retry","resume","rearm","obsolete","detach","disable","stale","retire")
  pure val connected = Set("opening","preparing","resuming","returned","registered","sending","rejected")
  pure def advance(s: Slot, e: str): Slot = {
    val active = s.member == "active"
    if (Set("retired","stale").contains(s.phase)) s
    else if (s.phase == "empty") (if (e == "create") { ...s, phase: "opening" } else s)
    else if (e == "stale") { ...s, phase: "stale" }
    else if (e == "detach") { ...s, member: "detached" }
    else if (e == "disable" and active) { ...s, member: "disabled" }

    else if (e == "unsaved" and s.phase == "opening") { ...s, phase: "disconnected", sid: "?" }
    else if (e == "reply" and Set("opening","resuming").contains(s.phase))
      { ...s, phase: "returned", sid: (if (s.sid == "") "A" else s.sid), retried: false }

    else if (e == "reject" and s.phase == "opening" and s.retried) { ...s, phase: "rejected" }
    else if (e == "register" and active and s.phase == "returned") { ...s, phase: "registered" }
    else if (e == "send" and active and s.phase == "registered" and not(s.unknown))
      { ...s, phase: "sending", sends: s.sends + 1 }
    else if (e == "lost" and connected.contains(s.phase))
      { ...s, phase: "disconnected", unknown: s.unknown or s.phase == "sending" }
    else if (e == "probe" and s.phase == "disconnected") { ...s, phase: "probing" }
    else if (e == "live" and s.phase == "probing") { ...s, phase: "disconnected" }
    else if (e == "dead" and s.phase == "probing") { ...s, phase: "dead" }
    else if (s.sid == "?") s
    else if (e == "retire" and s.member == "detached" and s.phase == "dead") { ...s, phase: "retired" }
    else if (active and e == "retry" and s.phase == "preparing") { ...s, phase: "opening", retried: true }
    else if (not(active) or s.phase != "dead") s
    else if (e == "prepare" and s.sid == "" and not(s.retried)) { ...s, phase: "preparing" }
    else if (e == "retry" and s.sid == "" and not(s.retried)) { ...s, phase: "opening", retried: true }
    else if (e == "resume" and s.sid != "") { ...s, phase: "resuming" }
    else if (e == "rearm" and s.retried and s.sid == "") empty
    else s
  }
  pure def legal(s: Slot, e: str): bool = {
    val t = advance(s,e)
    and {
      (s.sid != "") implies t.sid == s.sid,
      (s.sid != t.sid) implies (Set("reply","unsaved").contains(e) and s.phase == "opening"),
      (s.sid == "?") implies not(Set("retired","opening","resuming","registered").contains(t.phase)),
      (t.phase == "preparing") implies (not(t.retried) and t.sid == ""),
      (s.phase == "opening" and e == "reply") implies (t.sid == "A" and t.phase == "returned"),
      (s.phase == "opening" and s.retried and e == "reject") implies (t.retried and t.phase == "rejected"),
      (s.phase == "registered" and s.member == "active" and e == "send" and not(s.unknown)) implies
        (t.phase == "sending" and t.sends == 1 and t.sid != ""),
      (s.phase == "sending" and e == "lost") implies t.unknown,
      t.sends <= 1 and t.sends >= s.sends,
      s.unknown implies (t.unknown and t.sid != "" and s.sends == t.sends),
      (t.sends > s.sends) implies (e == "send" and s.phase == "registered" and s.member == "active"),
      (s.retried and not(t.retried)) implies (t.sid != "" or
        (e == "rearm" and s.phase == "dead" and s.member == "active")),
      (s.phase != "opening" and t.phase == "opening") implies
        (s.member == "active" and s.sid == "" and s.sends == 0 and not(s.retried) and
        ((s.phase == "empty" and e == "create") or (Set("preparing","dead").contains(s.phase) and e == "retry" and t.retried))),
      (e == "resume" and t != s) implies (s.member == "active" and s.sid != "" and s.phase == "dead"),
      (s.phase != "dead" and t.phase == "dead") implies (e == "dead" and s.phase == "probing"),
      (e == "retire" and t != s) implies (s.member == "detached" and s.phase == "dead"),
      (e == "stale" and not(Set("empty","retired").contains(s.phase))) implies t.phase == "stale",
      (s.phase == "stale" or e == "obsolete") implies t == s,
      (s.member != "active" and Set("prepare","retry","resume","rearm","register","send").contains(e)) implies t == s,
    }
  }


  pure val stableEvents = Set("create","reply","register","probe","dead","retry","resume","retire")
  pure def terminal(s: Slot): bool = or {
    Set("stale","retired").contains(s.phase), s.member == "disabled",
    s.phase == "dead" and s.sid == "?",
    s.member == "active" and (s.phase == "registered" or (s.phase == "dead" and s.retried)),
  }
  pure def rank(s: Slot): int =
    if (terminal(s)) 0
    else if (s.phase == "disconnected") 6
    else if (s.phase == "probing") 5
    else if (Set("dead","empty").contains(s.phase)) 4
    else if (s.member == "detached" or Set("sending","rejected").contains(s.phase)) 7
    else if (s.phase == "preparing") 3
    else if (s.phase == "returned") 1
    else 2
  pure def progress(s: Slot): bool = {
    val steps = if (connected.contains(s.phase) and (s.member == "detached" or Set("sending","rejected").contains(s.phase)))
      Set("lost") else stableEvents
    val successors = steps.map(e => advance(s,e)).exclude(Set(s))
    terminal(s) or (successors.size() > 0 and successors.forall(t => rank(t) < rank(s)))
  }
  pure def extend(xs: Set[Slot]): Set[Slot] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(14).fold(Set(empty),(xs,_) => extend(xs))
  var state: Slot
  var event: str
  action init = all { state' = empty, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => progress(s) and events.forall(e => legal(s,e))) and
    events.exclude(Set("obsolete")).forall(e => reachable.exists(s => advance(s,e) != s)) and
    reachable.exists(s => s.phase == "registered" and s.unknown) and
    reachable.exists(s => s.phase == "dead" and s.retried and s.member == "active"))
  run emptyRetryReplayTest = init.then(take("create")).then(take("lost")).then(take("probe")).then(take("live"))
    .then(take("retry")).then(take("probe")).then(take("dead")).then(take("retry")).then(take("reply")).then(take("register"))
  run rejectReplayTest = init.then(take("create")).then(take("lost")).then(take("probe")).then(take("dead"))
    .then(take("retry")).then(take("reject")).then(take("retry")).then(take("lost")).then(take("probe")).then(take("dead"))
    .then(take("retry")).then(take("obsolete")).then(take("rearm")).then(take("create")).then(take("reply")).then(take("register"))
  run budgetReplayTest = init.then(take("create")).then(take("lost")).then(take("probe")).then(take("dead"))
    .then(take("retry")).then(take("lost")).then(take("probe")).then(take("dead")).then(take("retry")).then(take("rearm"))
  run preparingReplayTest = init.then(take("create")).then(take("lost")).then(take("probe")).then(take("dead"))
    .then(take("prepare")).then(take("lost")).then(take("probe")).then(take("dead"))
    .then(take("retry")).then(take("lost")).then(take("probe")).then(take("dead")).then(take("retry"))
  run preparingLeaveReplayTest = init.then(take("create")).then(take("lost")).then(take("probe")).then(take("dead"))
    .then(take("prepare")).then(take("lost")).then(take("detach")).then(take("probe")).then(take("dead")).then(take("retire"))
  run unsavedReplayTest = init.then(take("create")).then(take("detach")).then(take("unsaved"))
    .then(take("probe")).then(take("dead")).then(take("retire"))
  run resumeReplayTest = init.then(take("create")).then(take("reply")).then(take("lost")).then(take("probe"))
    .then(take("dead")).then(take("retry")).then(take("resume")).then(take("reply")).then(take("register"))
  run unknownReplayTest = init.then(take("create")).then(take("reply")).then(take("register")).then(take("send"))
    .then(take("lost")).then(take("probe")).then(take("dead")).then(take("resume")).then(take("reply"))
    .then(take("register")).then(take("send"))
  run lateReplayTest = init.then(take("create")).then(take("detach")).then(take("reply")).then(take("register"))
    .then(take("lost")).then(take("retire")).then(take("probe")).then(take("dead")).then(take("retire"))
  run leaveReplayTest = init.then(take("create")).then(take("lost")).then(take("probe")).then(take("detach"))
    .then(take("dead")).then(take("retry")).then(take("retire"))
  run disableReplayTest = init.then(take("create")).then(take("lost")).then(take("probe")).then(take("dead"))
    .then(take("disable")).then(take("retry"))
  run staleBeforeReplayTest = init.then(take("create")).then(take("lost")).then(take("stale"))
    .then(take("probe")).then(take("dead")).then(take("retry"))
  run staleDuringReplayTest = init.then(take("create")).then(take("lost")).then(take("probe")).then(take("stale"))
    .then(take("dead")).then(take("retry"))
  run staleAfterReplayTest = init.then(take("create")).then(take("lost")).then(take("probe")).then(take("dead"))
    .then(take("stale")).then(take("retry"))
  run staleReplyReplayTest = init.then(take("create")).then(take("stale")).then(take("reply")).then(take("register"))
  run staleRegisterReplayTest = init.then(take("create")).then(take("reply")).then(take("stale")).then(take("register"))
}
