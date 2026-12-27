




module pairCreation {
  type State = {ticket:str, mail:str, phase:str}
  pure val initial = {ticket:"none",mail:"none",phase:"idle"}
  pure val starts = Set("failed","crashed","registeredId","unknownDelivery","bound","unproved","missing","unsubmitted")
  pure val invalidations = Set("pause","disable","replace","attach","unpair")
  pure val events = starts.union(invalidations).union(Set("patrol","hold","exit","elapsed","submit","withdraw","tighten"))
  pure def submitted(s:State):bool = Set("failed","crashed","registeredId","unknownDelivery","bound").contains(s.ticket)
  pure def advance(s:State,e:str):State = {
    if (s.phase=="idle" and starts.contains(e))
      {ticket:e,mail:if (e=="unknownDelivery") "unknown" else "accepted",phase:"ready"}
    else if (Set("ready","waiting","checking","confirmed").contains(s.phase) and invalidations.contains(e))
      s.with("phase",if (s.phase=="confirmed") "cancelled" else "revoked")
    else if (Set("ready","waiting","checking").contains(s.phase) and e=="withdraw") s.with("mail","unknown")
    else if (s.phase=="ready" and e=="patrol" and s.ticket=="unproved") s.with("phase","waiting")
    else if (s.phase=="ready" and e=="patrol" and submitted(s)) s.with("phase","checking")
    else if (s.phase=="checking") {
      if (e=="hold") s.with("phase","waiting")
      else if (e=="exit") s.with("phase",if (s.mail=="accepted") "confirmed" else "cleared")
      else s
    }
    else if (s.phase=="waiting" and e=="elapsed") s.with("phase","ready")
    else if (s.phase=="confirmed" and e=="submit") s.with("phase","launched")

    else if (s.phase=="confirmed" and e=="withdraw") s.with("mail","unknown").with("phase","cancelled")
    else if (s.phase=="confirmed" and e=="tighten") s.with("phase","cancelled")
    else s
  }
  pure def safe(s:State,e:str):bool = {
    val t = advance(s,e)
    all {
      (s.phase!="idle") implies t.ticket==s.ticket,
      (s.phase=="ready" and e=="patrol") implies ((t.phase=="checking")==not(Set("unsubmitted","missing","unproved").contains(s.ticket))),
      (s.phase=="ready" and s.ticket=="unproved" and e=="patrol") implies t.phase=="waiting",
      (s.ticket=="unproved") implies not(Set("confirmed","cleared","launched").contains(t.phase)),
      (Set("ready","waiting","checking","confirmed").contains(s.phase) and e=="withdraw") implies t.mail=="unknown",
      (Set("ready","checking","waiting").contains(s.phase) and invalidations.contains(e)) implies t.phase=="revoked",
      (s.phase=="checking" and e=="hold") implies t.phase=="waiting",
      (s.phase=="waiting" and e!="elapsed") implies t.phase!="checking",
      (s.phase=="waiting" and e=="elapsed") implies advance(t,"patrol").phase==(if (s.ticket=="unproved") "waiting" else "checking"),
      (t!=s and Set("cleared","confirmed").contains(t.phase)) implies
        (s.phase=="checking" and e=="exit" and submitted(s)),
      (s.phase=="checking" and e=="exit") implies
        (if (s.mail=="accepted") t.phase=="confirmed" else t.phase=="cleared"),
      (s.phase=="confirmed" and invalidations.contains(e)) implies t.phase=="cancelled",
      (s.phase=="confirmed" and e=="submit") implies t.phase=="launched",
      (t.phase=="launched" and t!=s) implies (s.phase=="confirmed" and e=="submit" and s.mail=="accepted"),
      (s.mail=="unknown") implies (t.mail=="unknown" and t.phase!="launched"),
      Set("revoked","cancelled","launched","cleared").contains(s.phase) implies t==s,
    }
  }
  pure def extend(xs:Set[State]):Set[State] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(5).fold(Set(initial),(xs,_)=>extend(xs))
  var state:State
  var event:str
  action init = all {state'=initial,event'="init"}
  action take(e:str):bool = all {state'=advance(state,e),event'=e}
  action step = {nondet e=events.oneOf() take(e)}
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>safe(s,e))) and
    Set("failed","crashed","registeredId","bound").forall(e=>reachable.exists(s=>s.ticket==e and s.phase=="launched")))
  run receiptReplayTest = init.then(take("bound")).then(take("patrol")).then(take("hold"))
    .then(take("patrol")).then(take("elapsed")).then(take("patrol")).then(take("exit")).then(take("submit"))
  run evidenceReplayTest = init.then(take("unproved")).then(take("patrol")).then(take("patrol"))
    .then(take("elapsed")).then(take("patrol")).expect(state.phase=="waiting")
  run withdrawalReplayTest = init.then(take("failed")).then(take("patrol")).then(take("hold"))
    .then(take("withdraw")).then(take("elapsed")).then(take("patrol")).then(take("exit")).expect(state.phase=="cleared")
  run delayReplayTest = init.then(take("failed")).then(take("patrol")).then(take("hold"))
    .then(take("patrol")).then(take("elapsed")).then(take("patrol")).then(take("exit")).then(take("submit")).then(take("patrol"))
  run crashReplayTest = init.then(take("crashed")).then(take("patrol")).then(take("hold"))
    .then(take("elapsed")).then(take("patrol")).then(take("exit")).then(take("submit"))
  run idReplayTest = init.then(take("registeredId")).then(take("patrol")).then(take("exit")).then(take("submit"))
  run deliveryReplayTest = init.then(take("unknownDelivery")).then(take("patrol")).then(take("exit")).then(take("patrol"))
  run unsubmittedReplayTest = init.then(take("unsubmitted")).then(take("patrol"))
  run missingReplayTest = init.then(take("missing")).then(take("patrol"))
  run pauseReplayTest = init.then(take("failed")).then(take("patrol")).then(take("pause")).then(take("exit"))
  run disabledReplayTest = init.then(take("failed")).then(take("patrol")).then(take("disable")).then(take("exit"))
  run replacementReplayTest = init.then(take("failed")).then(take("patrol")).then(take("replace")).then(take("exit"))
  run routeReplayTest = init.then(take("failed")).then(take("patrol")).then(take("attach")).then(take("exit"))
  run unpairReplayTest = init.then(take("failed")).then(take("patrol")).then(take("unpair")).then(take("exit"))
  run staleHoldReplayTest = init.then(take("failed")).then(take("patrol")).then(take("disable")).then(take("hold"))
  run pausedReplayTest = init.then(take("failed")).then(take("pause")).then(take("patrol"))
  run waitingReplayTest = init.then(take("failed")).then(take("patrol")).then(take("hold"))
    .then(take("disable")).then(take("elapsed")).then(take("patrol"))
  run withdrawnReplayTest = init.then(take("failed")).then(take("patrol")).then(take("withdraw")).then(take("exit"))
  run lateWithdrawalReplayTest = init.then(take("failed")).then(take("patrol")).then(take("exit")).then(take("withdraw")).then(take("submit"))
  run permissionReplayTest = init.then(take("failed")).then(take("patrol")).then(take("exit")).then(take("tighten")).then(take("submit"))
  run cancelledReplayTest = init.then(take("failed")).then(take("patrol")).then(take("exit")).then(take("pause")).then(take("submit"))
}
