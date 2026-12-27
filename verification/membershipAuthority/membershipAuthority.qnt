

module membershipAuthority {
  type Roster = { kind:str, seat:str, frozen:bool, off:bool, proof:str, issue:str }
  pure val initial = {kind:"pair",seat:"original",frozen:false,off:false,proof:"none",issue:"none"}
  pure val events = Set("pairIssue","groupIssue","claim","lost","retire","receipt","wrongProof",
    "autoPromote","joinThird","unpair","restore","leave","pick","otherRoom","autoPick","archive",
    "pause","resume","disable","enable","sessionChange","staleRevision","rollback","restart","tick")
  pure val groups = Set("pair","room")
  pure val inFlight = Set("sending","unknown","retired")
  pure def live(s:Roster):bool = groups.contains(s.kind) and s.seat!="empty"
  pure def original(s:Roster):bool = live(s) and s.seat=="original"
  pure def visible(s:Roster):bool = live(s) and s.issue==s.kind
  pure def runnable(s:Roster):bool = live(s) and not(s.frozen or s.off)
  pure def promote(s:Roster):Roster = s.with("kind","room").with("issue","none")
  pure def detach(s:Roster):Roster =
    s.with("issue","none").with("proof",if (s.proof=="sending" and not(s.off)) "unknown" else s.proof)
  pure def advance(s:Roster,e:str):Roster = {
    val pair = s.kind=="pair"
    val room = s.kind=="room"
    val vacant = s.seat=="empty"
    if (e=="disable") s.with("off",true)
    else if (e=="enable" and s.off) s.with("off",false).with("proof",if (s.proof=="sending") "unknown" else s.proof)
    else if (e=="sessionChange") detach(s)
    else if (e=="restart" and s.proof=="sending" and not(s.off)) s.with("proof","unknown")
    else if (e=="pause" and groups.contains(s.kind)) s.with("frozen",true)
    else if (e=="resume" and groups.contains(s.kind)) s.with("frozen",false)
    else if (e=="pairIssue" and runnable(s) and pair) s.with("issue","pair")
    else if (e=="groupIssue" and runnable(s) and room) s.with("issue","room")
    else if (e=="claim" and pair and runnable(s) and s.proof=="none") s.with("proof","sending")
    else if (e=="lost" and not(s.off) and s.proof=="sending") s.with("proof","unknown")
    else if (e=="retire" and original(s) and not(s.off or (pair and s.frozen)) and s.proof=="unknown") s.with("proof","retired")
    else if (e=="receipt" and not(s.off) and inFlight.contains(s.proof)) s.with("proof","observed")

    else if (pair and runnable(s) and s.proof!="sending" and
      (e=="joinThird" or (e=="autoPromote" and s.proof!="unknown"))) promote(s)

    else if (pair and e=="unpair") detach(s).with("kind","restorable")
    else if (e=="restore" and s.kind=="restorable" and s.seat=="original") s.with("kind","pair")
    else if (room and not(vacant) and e=="leave") detach(s).with("seat","empty")
    else if (room and e=="archive") detach(s).with("kind","archived").with("seat","empty")
    else if (e=="pick" and vacant and room) s.with("seat","new")
    else if (e=="otherRoom" and not(live(s))) s.with("kind","room").with("seat","new").with("frozen",false)
    else s
  }
  pure def legal(s:Roster,e:str):bool = {
    val t = advance(s,e)
    all {
      (not(live(t))) implies (not(visible(t)) and not(runnable(t))),
      (t.kind=="pair") implies (t.seat=="original" and t.issue!="room"),
      (t.kind=="room") implies (t.issue!="pair"),
      (s.kind=="pair" and t.kind=="room") implies
        (t.seat==s.seat and t.proof==s.proof and t.issue=="none" and s.proof!="sending"),
      (s.kind=="room" and e=="leave") implies (not(live(t)) and t.issue=="none"),
      (not(original(s)) and original(t)) implies (s.kind=="restorable" and e=="restore"),
      (not(live(s)) and live(t)) implies Set("pick","otherRoom","restore").contains(e),
      (live(s) and e=="otherRoom" or Set("wrongProof","autoPick","staleRevision","rollback","tick").contains(e)) implies t==s,
      (e=="sessionChange") implies t.issue=="none",
      (e=="restart" and s.proof=="sending") implies t.proof==(if (s.off) "sending" else "unknown"),
      (s.off and t.off) implies t.proof==s.proof,
      (e=="receipt" and not(s.off) and inFlight.contains(s.proof)) implies (t.proof=="observed" and t.seat==s.seat and t.issue==s.issue),
      (t.proof=="retired" and s.proof!="retired") implies (original(s) and not(s.off or (s.kind=="pair" and s.frozen))),
      (s.proof=="observed") implies t.proof=="observed",
      (not(s.proof=="none")) implies t.proof!="none",
      (t.proof=="sending") implies ((original(t) and t.kind=="pair") or t.off),
      (e=="pause" or e=="resume") implies (t.seat==s.seat and t.proof==s.proof and t.kind==s.kind),
    }
  }
  pure def extend(xs:Set[Roster]):Set[Roster] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(11).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Roster
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and
    reachable.forall(s=>events.forall(e=>legal(s,e))) and
    reachable.exists(s=>s.kind=="restorable" and s.proof=="unknown") and
    reachable.exists(s=>s.seat=="new" and s.proof=="observed" and visible(s)))
  run offReplayTest = init.then(take("claim")).then(take("disable")).then(take("restart")).then(take("unpair"))
    .then(take("restart")).then(take("restore")).then(take("enable")).then(take("receipt"))
  run recoverReplayTest = init.then(take("pairIssue")).then(take("claim")).then(take("restart"))
    .then(take("sessionChange")).then(take("receipt")).then(take("autoPromote")).then(take("groupIssue")).then(take("sessionChange"))
  run upgradeReplayTest = init.then(take("pairIssue")).then(take("claim")).then(take("autoPromote"))
    .then(take("joinThird")).then(take("lost")).then(take("autoPromote")).then(take("retire"))
    .then(take("autoPromote")).then(take("groupIssue")).then(take("receipt")).then(take("restart"))
  run departureReplayTest = init.then(take("claim")).then(take("lost")).then(take("joinThird"))
    .then(take("groupIssue")).then(take("staleRevision")).then(take("rollback")).then(take("leave"))
    .then(take("autoPick")).then(take("pick")).then(take("retire")).then(take("wrongProof")).then(take("receipt"))
    .then(take("groupIssue")).then(take("restart")).then(take("leave")).then(take("pick"))
  run restoreReplayTest = init.then(take("pairIssue")).then(take("unpair")).then(take("restart"))
    .then(take("restore")).then(take("pairIssue")).then(take("unpair")).then(take("otherRoom")).then(take("restore"))
  run archiveReplayTest = init.then(take("pairIssue")).then(take("joinThird")).then(take("groupIssue"))
    .then(take("pause")).then(take("tick")).then(take("resume")).then(take("archive")).then(take("restore"))
    .then(take("pick")).then(take("otherRoom")).then(take("groupIssue")).then(take("otherRoom"))
}
