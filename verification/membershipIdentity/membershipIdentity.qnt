

module membershipIdentity {
  type Route = {target:str,owner:str,held:bool,conflict:bool,aged:bool,probe:str,safe:bool}
  pure val initial = {target:"current",owner:"managed",held:false,conflict:false,aged:false,probe:"none",safe:false}
  pure val events = Set("begin","verified","conflict","unverified","otherError","daemon","user","unsafe","idle","authorize",
    "leave","replaceEndpoint","binding","session","rejoin","promote","retire","restart","oldResult","tick","migrate")
  pure def current(s:Route):bool = s.target=="current"
  pure def allowed(s:Route):bool = current(s) and not(s.held)
  pure def visible(s:Route):bool = current(s) and s.held and s.aged
  pure def canMigrate(s:Route):bool = current(s) and s.conflict and s.owner=="managed" and s.probe=="none" and s.safe
  pure def detach(s:Route):Route = s.with("target","gone").with("conflict",false).with("held",false).with("aged",false).with("safe",false).with("probe","none")
  pure def advance(s:Route,e:str):Route = {
    if (not(current(s))) s
    else if (Set("leave","replaceEndpoint","binding","session","retire").contains(e)) detach(s)
    else if (e=="begin" and s.probe=="none") s.with("probe","pending").with("safe",false)
    else if (s.probe=="pending" and e=="verified") s.with("held",false).with("conflict",false).with("aged",false).with("probe","none")
    else if (s.probe=="pending" and Set("conflict","unverified").contains(e)) s.with("held",true).with("conflict",e=="conflict").with("probe","none")
    else if (e=="otherError" or e=="restart") s.with("probe","none").with("safe",false)

    else if ((e=="daemon" or e=="user") and s.owner!=e) initial.with("owner",e)
    else if (e=="tick" and s.held) s.with("aged",true)

    else if (e=="authorize" and s.conflict and s.owner=="managed" and s.probe=="none") s.with("safe",true)

    else if (e=="promote") s.with("safe",false).with("probe","none")
    else if (e=="unsafe") s.with("safe",false)
    else if (e=="migrate" and canMigrate(s)) detach(s)
    else s
  }
  pure def legal(s:Route,e:str):bool = {
    val t = advance(s,e)
    all {
      (not(current(s))) implies (s==t and not(visible(t)) and not(allowed(t))),
      (current(t) and s.held and not(t.held)) implies (s.owner!=t.owner or (e=="verified" and s.probe=="pending")),
      (s.owner!=t.owner) implies (not(t.held or t.conflict or t.safe or t.aged) and t.probe=="none"),
      (e=="promote") implies (s.held==t.held and t.probe=="none"),
      (current(s) and e=="verified" and s.probe=="pending") implies allowed(t),
      (t.held and not(s.held)) implies (s.probe=="pending" and Set("conflict","unverified").contains(e) and current(s)),
      (s.held and e=="tick") implies visible(t),
      (t.held or not(current(t))) implies not(allowed(t)),
      (e=="migrate" and t!=s) implies (s.owner=="managed" and s.safe and s.held and not(current(t))),
      (e=="migrate" and canMigrate(s)) implies not(current(t)),
      Set("oldResult","rejoin","idle").contains(e) implies t==s,
    }
  }
  pure def extend(xs:Set[Route]):Set[Route] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(9).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Route
  var event:str
  action init = all { state'=initial,event'="init" }
  action take(e:str):bool = all { state'=advance(state,e),event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))) and
    reachable.exists(s=>canMigrate(s)) and reachable.exists(s=>s.owner=="daemon" and visible(s)))
  run daemonReplayTest = init.then(take("daemon")).then(take("begin")).then(take("conflict")).then(take("idle")).then(take("migrate"))
    .then(take("promote")).then(take("restart")).then(take("tick")).then(take("begin")).then(take("verified"))
  run windowReplayTest = init.then(take("user")).then(take("begin")).then(take("conflict")).then(take("begin"))
    .then(take("otherError")).then(take("oldResult")).then(take("tick")).then(take("idle")).then(take("migrate")).then(take("binding"))
  run rejoinReplayTest = init.then(take("begin")).then(take("leave")).then(take("rejoin")).then(take("conflict"))
  run transferReplayTest = init.then(take("begin")).then(take("conflict")).then(take("tick")).then(take("begin"))
    .then(take("user")).then(take("conflict")).then(take("begin")).then(take("unverified"))
  run daemonChangeReplayTest = init.then(take("begin")).then(take("unverified")).then(take("begin"))
    .then(take("daemon")).then(take("conflict")).then(take("begin")).then(take("verified"))
  run promoteReplayTest = init.then(take("begin")).then(take("conflict")).then(take("begin"))
    .then(take("promote")).then(take("verified")).then(take("begin")).then(take("verified"))
  run sessionReplayTest = init.then(take("begin")).then(take("conflict")).then(take("begin"))
    .then(take("session")).then(take("unverified"))
  run retireReplayTest = init.then(take("begin")).then(take("conflict")).then(take("begin"))
    .then(take("retire")).then(take("conflict"))
  run successorReplayTest = init.then(take("begin")).then(take("conflict")).then(take("begin")).then(take("replaceEndpoint"))
    .then(take("verified")).then(take("migrate"))
  run unverifiedReplayTest = init.then(take("begin")).then(take("unverified")).then(take("idle")).then(take("authorize"))
    .then(take("migrate")).then(take("begin")).then(take("verified"))
  run probeReplayTest = init.then(take("begin")).then(take("conflict")).then(take("authorize")).then(take("begin"))
    .then(take("migrate")).then(take("verified")).then(take("oldResult"))
  run managedReplayTest = init.then(take("begin")).then(take("conflict")).then(take("authorize")).then(take("unsafe"))
    .then(take("migrate")).then(take("authorize")).then(take("migrate")).then(take("oldResult"))
}
