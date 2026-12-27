

module nativeSubmission {

  type Form = {phase:str,choice:str,alert:str,cut:str}
  pure val initial = {phase:"open",choice:"none",alert:"none",cut:"live"}
  pure val events = Set("accept","decline","dismiss","abort","pingFailed","registerBlocked","send","reattaching",
    "disconnected","timeout","rejected","saved","accepted","leaseEnd","requestEnd","suspended","resume","reserve","withdraw","changed","invalid")
  pure val terminal = Set("released","accepted","unknown","ended")
  pure val beforeWrite = Set("pingFailed","registerBlocked")
  pure val ambiguous = Set("disconnected","timeout")
  pure val cancelled = Set("requestEnd","changed","withdraw","invalid")
  pure def end(s:Form):Form = s.with("phase","ended").with("alert","notApplied")
  pure def advance(s:Form,e:str):Form = {
    if (terminal.contains(s.phase)) s
    else if (s.phase=="open") {
      if (Set("accept","decline").contains(e)) s.with("phase","ready").with("choice",e)
      else if (Set("dismiss","abort","leaseEnd","requestEnd","changed","withdraw").contains(e)) s.with("phase","released")
      else s
    }
    else if (s.phase=="ready") {
      if (e=="send") s.with("phase","pending")
      else if (Set("leaseEnd","requestEnd","changed","withdraw").contains(e)) s.with("phase","ended").with("alert","notApplied")
      else s
    }

    else if (s.phase=="pending") {
      if (cancelled.contains(e)) s.with("cut","revoked")
      else if (e=="leaseEnd" and s.cut=="live") s.with("cut","elapsed")
      else if (e=="reattaching") { if (s.cut=="live") s.with("phase","ready") else end(s) }
      else if (ambiguous.contains(e)) s.with("phase","unknown").with("alert","unknown")
      else if (e=="rejected") s.with("phase","ended").with("alert","notApplied")
      else if (e=="saved") { if (s.cut=="revoked") end(s) else s.with("phase","saved") }
      else if (e=="accepted") s.with("phase","accepted")
      else s
    }

    else if (cancelled.contains(e)) end(s)
    else if (e=="resume") s.with("phase","resuming")
    else if (e=="suspended") s.with("phase","saved")
    else if (s.phase=="resuming" and e=="reserve") s.with("phase","accepted")
    else s
  }
  pure def legal(s:Form,e:str):bool = {
    val t = advance(s,e)
    all {
      terminal.contains(s.phase) implies t==s,
      (s.choice!="none") implies (t.choice==s.choice and t.phase!="released" and t.phase!="open"),
      (s.phase=="ready" and beforeWrite.contains(e)) implies t==s,
      (t.phase=="ready" and s.phase!="open" and s.phase!="ready") implies (s.phase=="pending" and e=="reattaching"),
      (s.phase=="pending" and ambiguous.contains(e)) implies (t.phase=="unknown" and t.alert=="unknown"),
      (t.phase=="accepted" and t.phase!=s.phase) implies
        ((s.phase=="pending" and e=="accepted") or (s.phase=="resuming" and e=="reserve" and s.cut!="revoked")),
      (s.phase=="pending" and s.cut!="live") implies t.phase!="ready",
      (Set("saved","resuming").contains(s.phase) and cancelled.contains(e)) implies t.phase=="ended",
      (s.phase=="saved" and Set("leaseEnd","suspended","abort","send","reattaching").contains(e)) implies t==s,
      (t.phase=="ended") == (t.alert=="notApplied"),
      (e=="abort" and s.phase!="open") implies t==s,
    }
  }
  pure def extend(xs:Set[Form]):Set[Form] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(7).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Form
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))) and
    Set("accept","decline").forall(c=>Set("ready","pending","unknown","saved","accepted","ended").forall(p=>
      reachable.exists(s=>s.phase==p and s.choice==c))))
  run reconnectReplayTest = init.then(take("accept")).then(take("pingFailed")).then(take("registerBlocked"))
    .then(take("send")).then(take("reattaching")).then(take("abort")).then(take("send")).then(take("accepted"))
  run ambiguousReplayTest = init.then(take("decline")).then(take("send")).then(take("disconnected"))
    .then(take("send")).then(take("abort"))
  run timeoutReplayTest = init.then(take("accept")).then(take("send")).then(take("leaseEnd"))
    .then(take("timeout")).then(take("send"))
  run rejectionReplayTest = init.then(take("accept")).then(take("send")).then(take("rejected")).then(take("send"))
  run expiryReplayTest = init.then(take("accept")).then(take("send")).then(take("reattaching"))
    .then(take("leaseEnd")).then(take("send"))
  run dismissReplayTest = init.then(take("dismiss")).then(take("send"))
  run abortReplayTest = init.then(take("abort")).then(take("accept")).then(take("send"))
  run heldReplayTest = init.then(take("decline")).then(take("send")).then(take("saved")).then(take("leaseEnd"))
    .then(take("resume")).then(take("suspended")).then(take("resume")).then(take("reserve")).then(take("send"))
  run inFlightReplayTest = init.then(take("decline")).then(take("send")).then(take("leaseEnd")).then(take("reattaching")).then(take("send"))
  run raceReplayTest = init.then(take("accept")).then(take("send")).then(take("requestEnd")).then(take("saved")).then(take("resume"))
  run invalidReplayTest = init.then(take("accept")).then(take("send")).then(take("saved")).then(take("resume")).then(take("invalid"))
  run revokedReplayTest = init.then(take("accept")).then(take("send")).then(take("saved"))
    .then(take("withdraw")).then(take("resume"))
  run staleReplayTest = init.then(take("accept")).then(take("send")).then(take("saved"))
    .then(take("resume")).then(take("changed")).then(take("reserve"))
  run deadlineReplayTest = init.then(take("accept")).then(take("send")).then(take("saved"))
    .then(take("requestEnd")).then(take("resume"))
}
