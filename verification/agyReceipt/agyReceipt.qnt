module agyReceipt {




  type Slot = { gate: str, vault: str, memory: bool, disk: str, process: str, permit: str, starts: int }
  pure val initial = { gate: "ok", vault: "new", memory: true, disk: "G",
    process: "unchecked", permit: "none", starts: 0 }
  pure val blockers = Set("detach","disabled","binding","peerSid","submitted","unknown","takeover","recovery")
  pure val refused = Set("obsolete","auto","on")
  pure val events = blockers.union(refused).union(Set("backup","legacy","restart","stale","live","dead","flush",
    "diskSid","clear","resume","retire","request","close","release","recreate","lost"))
  pure val finished = Set("resumed","retired","recreated","lost")
  pure def identified(s: Slot): bool = s.memory or s.vault == "A" or s.disk == "A" or s.gate == "peerSid"
  pure def eligible(s: Slot): bool =
    s.gate == "ok" and s.process == "dead" and s.vault == "marker" and not(identified(s))
  pure def advance(s: Slot, e: str): Slot = {
    if (s.disk == "recreated" and e == "lost") { ...s, disk: "lost", process: "unchecked" }
    else if (finished.contains(s.disk) or s.gate == "stale") s
    else if (e == "stale") { ...s, gate: "stale" }
    else if (s.gate == "ok" and blockers.contains(e)) { ...s, gate: e }
    else if (s.vault == "new")
      (if (e == "backup") { ...s, vault: "A" } else if (e == "legacy") { ...s, vault: "marker" } else s)

    else if (e == "restart") { ...s, memory: false, process: "unchecked" }
    else if (e == "live") { ...s, process: "live" }
    else if (e == "dead") { ...s, process: "dead" }

    else if (e == "flush" and s.disk == "G" and (s.memory or s.vault == "A")) { ...s, disk: "A", memory: false }
    else if (e == "diskSid" and Set("G","closed").contains(s.disk)) { ...s, disk: "A", memory: false }
    else if (e == "clear" and s.disk == "A") { ...s, vault: "clear", permit: "none" }
    else if (s.process != "dead") s
    else if (s.disk == "A" and s.vault == "clear" and s.permit == "none" and e == "resume" and s.gate == "ok") { ...s, disk: "resumed" }
    else if (s.disk == "A" and s.vault == "clear" and s.permit == "none" and e == "retire" and s.gate == "detach") { ...s, disk: "retired" }

    else if (e == "request" and eligible(s) and s.disk == "G" and s.permit == "none") { ...s, permit: "pending" }
    else if (e == "close" and eligible(s) and s.disk == "G" and s.permit == "pending") { ...s, disk: "closed" }
    else if (e == "release" and eligible(s) and s.disk == "closed" and s.permit == "pending")
      { ...s, vault: "clear", permit: "armed" }
    else if (e == "recreate" and s.gate == "ok" and s.disk == "closed" and s.vault == "clear" and s.permit == "armed")
      { ...s, disk: "recreated", permit: "spent", starts: s.starts + 1 }
    else s
  }
  pure def legal(s: Slot, e: str): bool = {
    val t = advance(s,e)
    and {
      (s.gate == "stale" or refused.contains(e)) implies t == s,
      (s.vault == "A" and t.vault != "A") implies (s.disk == "A" and e == "clear"),
      (s.disk == "A") implies Set("A","resumed","retired").contains(t.disk),
      (s.disk != "A" and t.disk == "A") implies (s.gate != "stale" and
        (e == "diskSid" or (e == "flush" and s.disk == "G" and (s.memory or s.vault == "A")))),
      (t.disk != s.disk and Set("resumed","retired").contains(t.disk)) implies
        (s.disk == "A" and s.vault == "clear" and s.process == "dead" and s.permit == "none" and
          ((e == "resume" and s.gate == "ok") or (e == "retire" and s.gate == "detach"))),
      (s.permit != "pending" and t.permit == "pending") implies
        (e == "request" and s.permit == "none" and s.gate == "ok" and s.process == "dead" and
          s.vault == "marker" and s.disk == "G" and not(s.memory)),
      (e == "request" and s.permit != "none") implies t == s,
      (s.disk != "closed" and t.disk == "closed") implies
        (e == "close" and s.gate == "ok" and s.process == "dead" and s.permit == "pending" and
          s.vault == "marker" and not(identified(s))),
      (s.vault == "marker" and t.vault == "clear") implies
        ((e == "clear" and s.disk == "A") or (e == "release" and s.disk == "closed" and s.process == "dead" and
          s.gate == "ok" and s.permit == "pending" and t.permit == "armed")),
      (s.permit != "armed" and t.permit == "armed") implies (e == "release" and s.permit == "pending"),
      (t.starts > s.starts) implies (e == "recreate" and s.gate == "ok" and s.process == "dead" and
        s.disk == "closed" and s.vault == "clear" and s.permit == "armed" and t.permit == "spent" and not(identified(s))),
      t.starts >= s.starts and t.starts <= 1,
      (s.gate == "unknown" or s.gate == "submitted") implies t.starts == 0,
      (e == "restart" and t != s) implies (not(t.memory) and t.process == "unchecked" and
        t.vault == s.vault and t.disk == s.disk and t.permit == s.permit),
    }
  }

  pure val stable = Set("backup","dead","flush","clear","resume","retire","close","release","recreate")
  pure def terminal(s: Slot): bool = or {
    finished.contains(s.disk), not(Set("ok","detach").contains(s.gate)),
    s.process == "dead" and not(identified(s)) and (s.gate == "detach" or (s.vault == "marker" and s.permit == "none")),
  }
  pure def rank(s: Slot): int =
    (if (s.process == "dead") 0 else 1) +
    (if (terminal(s)) 0 else if (s.vault == "new") 4
     else if (s.disk == "G") 3 else if (s.vault != "clear" or (s.disk == "A" and s.permit != "none")) 2 else 1)
  pure def progress(s: Slot): bool = {
    val successors = stable.map(e => advance(s,e)).exclude(Set(s))
    terminal(s) or (successors.size() > 0 and successors.forall(t => rank(t) < rank(s)))
  }
  pure def extend(xs: Set[Slot]): Set[Slot] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(12).fold(Set(initial),(xs,_) => extend(xs))
  var state: Slot
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => progress(s) and events.forall(e => legal(s,e))) and
    events.exclude(refused).forall(e => reachable.exists(s => advance(s,e) != s)) and
    finished.forall(d => reachable.exists(s => s.disk == d)))
  run backupReplayTest = init.then(take("backup")).then(take("restart")).then(take("dead")).then(take("request"))
    .then(take("flush")).then(take("restart")).then(take("dead")).then(take("clear")).then(take("resume"))
  run detachReplayTest = init.then(take("detach")).then(take("backup")).then(take("restart")).then(take("dead"))
    .then(take("retire")).then(take("flush")).then(take("clear")).then(take("retire"))
  run legacyReplayTest = init.then(take("legacy")).then(take("dead")).then(take("request")).then(take("restart"))
    .then(take("live")).then(take("request")).then(take("dead")).then(take("auto")).then(take("on"))
    .then(take("obsolete")).then(take("request")).then(take("request")).then(take("close")).then(take("restart"))
    .then(take("dead")).then(take("release")).then(take("restart")).then(take("dead"))
    .then(take("recreate")).then(take("lost")).then(take("restart")).then(take("auto")).then(take("on")).then(take("request"))
  run staleReplayTest = init.then(take("legacy")).then(take("restart")).then(take("dead")).then(take("request"))
    .then(take("stale")).then(take("close")).then(take("release")).then(take("recreate"))
  run unknownReplayTest = init.then(take("legacy")).then(take("restart")).then(take("dead")).then(take("request"))
    .then(take("unknown")).then(take("close")).then(take("release")).then(take("recreate"))
  run lateReplayTest = init.then(take("legacy")).then(take("restart")).then(take("dead")).then(take("request"))
    .then(take("close")).then(take("diskSid")).then(take("release")).then(take("clear")).then(take("resume"))
  run afterReleaseReplayTest = init.then(take("legacy")).then(take("restart")).then(take("dead")).then(take("request"))
    .then(take("close")).then(take("release")).then(take("restart")).then(take("dead"))
    .then(take("diskSid")).then(take("recreate")).then(take("clear")).then(take("resume"))
  run staleBackupReplayTest = init.then(take("backup")).then(take("restart")).then(take("stale"))
    .then(take("flush")).then(take("clear")).then(take("resume")).then(take("request"))
  run staleAfterReleaseReplayTest = init.then(take("legacy")).then(take("restart")).then(take("dead")).then(take("request"))
    .then(take("close")).then(take("release")).then(take("restart")).then(take("stale")).then(take("recreate"))
  run takeoverReplayTest = init.then(take("legacy")).then(take("restart")).then(take("dead")).then(take("request"))
    .then(take("takeover")).then(take("close")).then(take("release")).then(take("recreate"))
}
