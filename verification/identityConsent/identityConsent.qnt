





module identityConsent {

  type Hold = {phase:str, risk:Set[str], blocked:bool, origins:Set[str], retired:Set[str], notified:Set[str]}
  pure val risks = Set("wake","wakeB","continuation","notice")
  pure val initial = {phase:"waiting",risk:risks,blocked:false,origins:Set("A","B"),retired:Set(),notified:Set()}
  pure def sender(r:str):str = if(r=="wakeB" or r=="notice") "B" else "A"
  pure val blockers = Set("work","window","queued","child","sending","held","untrusted","question","openSubmission")
  pure val stale = Set("hookToken","staleToken","wrongProof","wrongSession","sameProcess","oldSubmit","expiredRequest","partner","automatic","poll","originRejoined")
  pure val replaced = Set("leave","promote","retire","replaceEndpoint","session")
  pure val uncertain = Set("handoff","restart","lost")
  pure val events = risks.union(blockers).union(stale).union(replaced).union(uncertain)
    .union(Set("idle","observed","present","terminal","commit","signal","successor","verified","restored","newAttempt","handback","intact","beforeStop","abort","originLeft"))
  pure def submitted(s:Hold):bool = Set("submitted","replacing").contains(s.phase)

  pure def finalPhase(s:Hold):bool = Set("cleared","superseded","accepted","automatic").contains(s.phase)
  pure def inFlight(s:Hold):bool = Set("committing","interrupted").contains(s.phase)
  pure def revoke(s:Hold):Hold = s.with("phase",if(inFlight(s)) "interrupted" else "waiting")
  pure def advance(s:Hold,e:str):Hold =
    if(finalPhase(s) or stale.contains(e)) s
    else if(replaced.contains(e)) s.with("phase","superseded")
    else if(e=="originLeft") s.with("origins",s.origins.exclude(Set("B")))
    else if(submitted(s)) {

      if(e=="successor") s.with("phase","replacing")
      else if(e=="verified" and s.phase=="replacing") s.with("phase","accepted").with("retired",s.risk)
        .with("notified",s.risk.map(sender).intersect(s.origins))
      else if(risks.contains(e)) s.with("risk",s.risk.exclude(Set(e)))
      else if(e=="newAttempt") s.with("phase","superseded")
      else s
    }
    else if(e=="restored" and not(inFlight(s))) s.with("phase","cleared")
    else if(e=="newAttempt") s.with("phase","superseded")
    else if(e=="verified") s.with("phase","superseded")
    else if(s.risk.contains(e)) {
      val remaining = revoke(s).with("risk",s.risk.exclude(Set(e)))
      if(remaining.risk==Set() and not(inFlight(remaining)) and not(remaining.blocked)) remaining.with("phase","automatic") else remaining
    }
    else if(blockers.contains(e)) revoke(s).with("blocked",true)
    else if(e=="idle" and not(inFlight(s))) s.with("blocked",false).with("phase",if(s.risk==Set()) "automatic" else s.phase)
    else if(uncertain.contains(e) or e=="handback" or e=="restored") revoke(s)
    else if(inFlight(s)) {
      if(e=="intact" or e=="beforeStop") s.with("phase",if(s.risk==Set() and not(s.blocked)) "automatic" else "waiting")
      else if(s.phase=="committing" and e=="signal") s.with("phase","submitted")
      else s
    }
    else if(e=="observed" and s.phase=="waiting" and not(s.blocked) and s.risk!=Set()) s.with("phase","checked")
    else if(e=="present" and s.phase=="checked") s.with("phase","shown")
    else if(e=="terminal" and s.phase=="shown") s.with("phase","reserved")
    else if(e=="abort" and s.phase=="reserved") revoke(s)
    else if(e=="commit" and s.phase=="reserved") s.with("phase","committing")
    else s
  pure def legal(s:Hold,e:str):bool = {
    val t = advance(s,e)
    all {
      (stale.contains(e) or finalPhase(s)) implies t==s,
      (t.phase=="submitted" and s.phase!="submitted") implies (s.phase=="committing" and e=="signal" and not(s.blocked)),
      (t.phase=="committing" and s.phase!="committing") implies (s.phase=="reserved" and e=="commit"),
      (t.phase=="reserved" and s.phase!="reserved") implies (s.phase=="shown" and e=="terminal"),
      (t.phase=="shown" and s.phase!="shown") implies (s.phase=="checked" and e=="present"),
      (Set("checked","shown","reserved","committing").contains(t.phase)) implies (not(t.blocked) and t.risk!=Set()),
      (t.risk!=s.risk) implies (s.risk.contains(e) and t.risk==s.risk.exclude(Set(e)) and not(Set("shown","reserved","committing").contains(t.phase))),
      (not(finalPhase(s)) and not(submitted(s)) and not(inFlight(s)) and e=="restored") implies t.phase=="cleared",
      (t.phase=="checked" and s.phase!="checked") implies (e=="observed" and s.phase=="waiting" and not(s.blocked)),
      (not(finalPhase(s)) and not(submitted(s)) and blockers.contains(e)) implies (t.blocked and t.phase==if(inFlight(s)) "interrupted" else "waiting"),
      (s.blocked and e!="idle") implies t.blocked,
      (not(finalPhase(s)) and not(submitted(s)) and (e=="handback" or uncertain.contains(e))) implies t==revoke(s),
      (submitted(s) and uncertain.contains(e)) implies t==s,
      (t.phase=="replacing" and s.phase!="replacing") implies (s.phase=="submitted" and e=="successor"),
      (s.phase=="committing" and uncertain.contains(e)) implies t.phase=="interrupted",
      (s.phase=="interrupted" and not(replaced.contains(e)) and not(Set("intact","beforeStop","newAttempt","verified").contains(e))) implies t.phase=="interrupted",
      (t.phase=="automatic") implies (t.risk==Set() and not(t.blocked)),
      (s.phase!="accepted" and t.phase=="accepted") implies (s.phase=="replacing" and e=="verified" and t.retired==s.risk),
      (t.phase!="accepted") implies (t.retired==Set() and t.notified==Set()),
      (t.phase=="accepted") implies t.notified==t.origins.filter(o=>t.retired.exists(r=>sender(r)==o)),
      (s.phase=="shown") implies advance(advance(advance(advance(advance(s,"terminal"),"commit"),"signal"),"successor"),"verified").retired==s.risk,
    }
  }
  pure def extend(xs:Set[Hold]):Set[Hold] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(12).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Hold
  var event:str
  action init = all { state'=initial,event'="init" }
  action take(e:str):bool = all { state'=advance(state,e),event'=e }
  action step = { nondet e=events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))) and
    risks.forall(k=>reachable.exists(s=>s.retired==Set(k))))
  run partialReplayTest = init.then(take("observed")).then(take("present")).then(take("notice")).then(take("wakeB"))
    .then(take("observed")).then(take("present")).then(take("staleToken")).then(take("hookToken")).then(take("terminal")).then(take("commit"))
    .then(take("oldSubmit")).then(take("signal")).then(take("restart")).then(take("wrongSession")).then(take("sameProcess"))
    .then(take("successor")).then(take("verified")).then(take("verified")).expect(state.retired==Set("wake","continuation") and state.notified==Set("A"))
  run automaticReplayTest = init.then(take("observed")).then(take("present")).then(take("wrongProof")).then(take("wake"))
    .then(take("continuation")).then(take("notice")).then(take("wakeB")).expect(state.phase=="automatic")
  run handbackReplayTest = init.then(take("observed")).then(take("present")).then(take("window")).then(take("handback"))
    .then(take("idle")).then(take("staleToken")).then(take("restored")).expect(state.phase=="cleared")
  run lateReplayTest = init.then(take("observed")).then(take("present")).then(take("handback")).then(take("terminal"))
    .then(take("commit")).then(take("signal")).expect(state.phase=="waiting")
  run lostReplayTest = init.then(take("observed")).then(take("present")).then(take("terminal")).then(take("commit"))
    .then(take("lost")).then(take("abort")).then(take("restored")).then(take("signal")).expect(state.phase=="interrupted")
    .then(take("beforeStop")).expect(state.phase=="waiting")
  run interruptedReplayTest = init.then(take("observed")).then(take("present")).then(take("terminal")).then(take("commit"))
    .then(take("lost")).then(take("restart")).then(take("queued")).then(take("signal")).then(take("intact")).expect(state.blocked)
  run replacedReplayTest = init.then(take("observed")).then(take("present")).then(take("terminal")).then(take("commit"))
    .then(take("signal")).then(take("replaceEndpoint")).then(take("verified")).expect(state.phase=="superseded")
  run noticeReplayTest = init.then(take("wake")).then(take("wakeB")).then(take("continuation")).then(take("observed")).then(take("present"))
    .then(take("poll")).then(take("terminal")).then(take("commit")).then(take("signal")).then(take("originLeft"))
    .then(take("originRejoined")).then(take("successor")).then(take("verified")).expect(state.retired==Set("notice") and state.notified==Set())
}
