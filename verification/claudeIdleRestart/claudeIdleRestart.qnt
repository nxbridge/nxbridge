


module claudeIdleRestart {
  type Restart = { phase: str, overdue: bool, policy: str, proof: str, submitted: bool, ticket: str }
  pure val initial = { phase: "open", overdue: false, policy: "missing", proof: "none", submitted: false, ticket: "none" }
  pure val events = Set("age","empty","snapshot","work","busy","grant","deny","change","preview","retry","commit",
    "stopped","resume","ready","stale","crash","lost","refresh","beforeExpiry","expire")
  pure val revoke = Set("work","busy","deny","grant","change","crash","lost","refresh")
  pure def allowed(s: Restart): bool =
    s.phase == "open" and s.overdue and s.policy == "missing" and
      (s.proof == "snapshot" or (s.proof == "empty" and not(s.submitted)))
  pure def invalidate(s: Restart): Restart = s.with("ticket","none")
  pure def durable(s: Restart, p: str): Restart = invalidate(s).with("phase",p)
  pure def advance(s: Restart, e: str): Restart = {
    if (s.phase == "open") {
      if (e == "age") s.with("overdue",true)
      else if (e == "grant" or e == "deny") invalidate(s).with("policy",e)

      else if (e == "change") durable(s,"retired")

      else if (e == "refresh" or e == "expire") invalidate(s)
      else if (e == "work") invalidate(s).with("proof","none").with("submitted",true)
      else if (e == "busy" or e == "lost") invalidate(s).with("proof","none")
      else if (e == "empty" or e == "snapshot") {
        if (s.proof == e) s else invalidate(s).with("proof",e)
      }
      else if (e == "preview" and s.ticket != "checking") s.with("ticket",if (allowed(s)) "offered" else "none")
      else if (e == "retry" and s.ticket == "offered" and allowed(s)) s.with("ticket","checking")
      else if (e == "commit" and s.ticket == "checking" and allowed(s)) durable(s,"claimed")
      else if (e == "crash") invalidate(s).with("proof","none")
      else s
    }
    else if (Set("unknown","ready","retired").contains(s.phase)) s

    else if (revoke.contains(e)) durable(s,"unknown")
    else if (e == "stopped" and s.phase == "claimed") durable(s,"stopped")
    else if (e == "resume" and s.phase == "stopped") durable(s,"resuming")
    else if (e == "ready" and s.phase == "resuming") durable(s,"ready")
    else s
  }
  pure def legal(s: Restart, e: str): bool = {
    val t = advance(s,e)
    all {
      s.submitted implies t.submitted,
      (s.ticket != "none") implies allowed(s),
      (e == "preview") implies invalidate(s) == invalidate(t),
      (e == "preview" and s.ticket == "checking") implies t == s,
      (s.ticket != "checking" and t.ticket == "checking") implies (s.ticket == "offered" and e == "retry"),
      (s.ticket != "offered" and t.ticket == "offered") implies e == "preview",
      (e == "stale" or e == "beforeExpiry") implies t == s,
      (e == "expire") implies (t == invalidate(s)),
      (s.phase == "open" and e != "change" and t.phase != "open") implies
        (e == "commit" and s.ticket == "checking" and s.overdue and s.policy == "missing" and
          (s.proof == "snapshot" or (s.proof == "empty" and not(s.submitted))) and t.phase == "claimed"),
      (s.phase != "open") implies (t.phase != "open" and t.ticket == "none"),
      (s.phase != "claimed" and t.phase == "claimed") implies s.phase == "open",
      (s.phase != "stopped" and t.phase == "stopped") implies (e == "stopped" and s.phase == "claimed"),
      (s.phase != "resuming" and t.phase == "resuming") implies (e == "resume" and s.phase == "stopped"),
      (s.phase != "ready" and t.phase == "ready") implies (e == "ready" and s.phase == "resuming"),
      (Set("claimed","stopped","resuming").contains(s.phase) and revoke.contains(e)) implies
        t.phase == "unknown",
      Set("retired","ready","unknown").contains(s.phase) implies t == s,
      revoke.contains(e) implies t.ticket == "none",
      (e == "change" and s.phase == "open") implies t.phase == "retired",
      (s.policy != "missing") implies t.policy != "missing",
      allowed(s) implies advance(advance(advance(s,"preview"),"retry"),"commit").phase == "claimed",
    }
  }
  pure def extend(xs: Set[Restart]): Set[Restart] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(12).fold(Set(initial),(xs,_) => extend(xs))
  var state: Restart
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => events.forall(e => legal(s,e))) and
    Set("empty","snapshot").forall(p => reachable.exists(s => s.phase == "ready" and s.proof == p)) and
    reachable.exists(s => s.phase == "unknown" and s.submitted))
  run freshReplayTest = init.then(take("empty")).then(take("preview")).then(take("age"))
    .then(take("preview")).then(take("retry")).then(take("commit")).then(take("stopped")).then(take("resume")).then(take("ready")).then(take("retry"))
  run workReplayTest = init.then(take("age")).then(take("empty")).then(take("preview")).then(take("retry"))
    .then(take("work")).then(take("commit")).then(take("empty")).then(take("preview")).then(take("snapshot"))
    .then(take("preview")).then(take("retry")).then(take("commit")).then(take("crash")).then(take("retry"))
  run evidenceReplayTest = init.then(take("age")).then(take("preview")).then(take("snapshot")).then(take("preview"))
    .then(take("stale")).then(take("retry")).then(take("grant")).then(take("commit")).then(take("preview"))
  run denyReplayTest = init.then(take("age")).then(take("snapshot")).then(take("preview")).then(take("deny"))
    .then(take("retry")).then(take("commit")).then(take("preview"))
  run changedReplayTest = init.then(take("age")).then(take("empty")).then(take("preview")).then(take("change"))
    .then(take("empty")).then(take("retry")).then(take("commit")).then(take("preview"))
  run refreshReplayTest = init.then(take("age")).then(take("snapshot")).then(take("preview")).then(take("refresh"))
    .then(take("stale")).then(take("preview")).then(take("retry")).then(take("preview")).then(take("busy")).then(take("commit"))
  run revokeReplayTest = init.then(take("age")).then(take("empty")).then(take("preview")).then(take("retry"))
    .then(take("commit")).then(take("work")).then(take("stopped")).then(take("resume")).then(take("ready"))
  run expiredReplayTest = init.then(take("age")).then(take("empty")).then(take("preview")).then(take("retry"))
    .then(take("lost")).then(take("commit")).then(take("empty")).then(take("stale")).then(take("commit"))
    .then(take("preview")).then(take("retry")).then(take("commit")).then(take("stopped")).then(take("change")).then(take("resume"))
  run lostReplayTest = init.then(take("age")).then(take("snapshot")).then(take("preview")).then(take("retry"))
    .then(take("commit")).then(take("stopped")).then(take("resume")).then(take("lost")).then(take("retry"))
  run ticketExpiryReplayTest = init.then(take("age")).then(take("snapshot")).then(take("preview"))
    .then(take("beforeExpiry")).then(take("expire")).then(take("retry")).expect(state.ticket == "none")
    .then(take("preview")).then(take("beforeExpiry")).then(take("retry")).then(take("expire"))
    .then(take("commit")).expect(state.phase == "open")
    .then(take("preview")).then(take("retry")).then(take("commit")).then(take("expire"))
    .then(take("stopped")).then(take("resume")).then(take("ready")).expect(state.phase == "ready")
}
