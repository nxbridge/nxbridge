
module brokerRemount {
  type State = { boot: str, locks: str, socket: str, op: str, stage: str }
  pure val initial = { boot: "previous", locks: "free", socket: "remount", op: "", stage: "idle" }
  pure val operations = Set("start","restart","repair","update")
  pure val hazards = Set("bound","alias","changed","unverified","writer","lockLost","startupLost")
  pure def maintenance(op: str): bool = op == "repair" or op == "update"
  pure def admitted(s: State, op: str): bool =
    s.boot == "previous" or (s.boot == "lost" and maintenance(op))
  pure def transition(s: State, e: str): State = {
    val held = s.locks == "both"
    if (e == "oldFailure") { ...s, boot: "lost" }
    else if (e == "oldUpdate") { ...s, stage: "pending" }
    else if (e == "preview") s
    else if (e == "interrupted") { ...s, locks: "free", stage: "idle", op: "" }
    else if (Set("writer","lockLost","startupLost").contains(e)) { ...s, locks: e }
    else if (hazards.contains(e)) { ...s, socket: e }
    else if (e == "released") { ...s, socket: "remount" }
    else if (operations.contains(e)) {
      if (s.locks == "free" and s.socket == "remount" and admitted(s,e))
        { ...s, locks: "both", stage: "checked", op: e }
      else { ...s, stage: "kept" }
    }
    else if (e == "commit" and s.stage == "checked" and held and s.socket == "remount") {
      if (maintenance(s.op)) { ...s, stage: "removed", socket: "none" }
      else { ...s, stage: "restored", boot: "current", socket: "new", locks: "writer" }
    }
    else if (e == "reobserve" and s.stage == "removed" and held and s.socket == "none")
      { ...s, stage: "restored", boot: "current", socket: "new", locks: "writer" }
    else { ...s, stage: "kept" }
  }
  pure def kept(s: State, e: str): bool = {
    val r = transition(s,e)
    r.socket == s.socket and r.boot == s.boot and r.locks == s.locks and r.stage == "kept"
  }
  pure def safe(s: State, op: str): bool = {
    val checked = transition(s,op)
    val done = transition(checked,"commit")
    val explicit = maintenance(op)
    all {
      transition(s,"preview") == s,
      (s.locks != "free" or s.socket != "remount" or s.boot == "current" or
        (s.boot == "lost" and not(explicit))) implies kept(s,op),
      (s.locks == "free" and s.socket == "remount" and
        (s.boot == "previous" or (explicit and s.boot == "lost"))) implies all {
        checked.locks == "both",
        transition(checked,"interrupted").boot == s.boot,
        hazards.forall(h => kept(transition(checked,h),"commit")),
        (if (explicit) transition(done,"reobserve") else done).stage == "restored",
        explicit implies hazards.forall(h => kept(transition(done,h),"reobserve")),
      }
    }
  }
  var state: State
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = transition(state,e), event' = e }
  run combinationsTest = init.expect(Set("previous","lost","current").forall(b =>
    Set("writer","free","unknown").forall(w =>
      Set("remount","bound","alias","changed","unverified").forall(a =>
        operations.forall(op => safe({ ...initial, boot: b, locks: w, socket: a },op))))))
  run startupReplayTest = init.then(take("start")).then(take("interrupted")).then(take("start")).then(take("commit"))
    .expect(state.stage == "restored")
  run repairReplayTest = init.then(take("oldFailure")).then(take("start")).then(take("preview"))
    .then(take("repair")).then(take("commit")).then(take("reobserve")).expect(state.stage == "restored")
  run updateReplayTest = init.then(take("oldFailure")).then(take("oldUpdate")).then(take("update"))
    .then(take("commit")).then(take("reobserve")).expect(state.stage == "restored")
  run aliasReplayTest = init.then(take("repair")).then(take("alias")).then(take("commit"))
    .expect(state.stage == "kept")
  run replacementReplayTest = init.then(take("update")).then(take("commit")).then(take("changed"))
    .then(take("reobserve")).expect(state.stage == "kept")
}
