

module membershipEffects {
  type Effect = {subject:str,recipient:str,paused:bool,disabled:bool,notice:str,attempted:bool}
  pure val initial = {subject:"same",recipient:"same",paused:false,disabled:false,notice:"ready",attempted:false}
  pure val events = Set("replaceSubject","replaceRecipient","leaveSubject","leaveRecipient","archive",
    "pause","resume","disable","enable","queue","commit","unsent","receipt","restart","lost","rollback","unrelated","staleReceipt","staleUnsent")
  pure def matched(s:Effect):bool = s.subject=="same" and s.recipient=="same"
  pure def canSend(s:Effect):bool = matched(s) and not(s.paused or s.disabled)
  pure val queued = Set("ready","prepared")
  pure def revoke(s:Effect):Effect =
    s.with("notice",if (queued.contains(s.notice)) "cancelled" else s.notice)
  pure def advance(s:Effect,e:str):Effect = {
    if (e=="pause") s.with("paused",true)
    else if (e=="resume") s.with("paused",false)
    else if (e=="disable") s.with("disabled",true)
    else if (e=="enable") s.with("disabled",false)
    else if (e=="leaveSubject" or e=="archive") revoke(s.with("subject","left")
      .with("recipient",if (e=="archive") "left" else s.recipient))
    else if (e=="leaveRecipient") revoke(s.with("recipient","left"))
    else if (e=="replaceSubject") revoke(s.with("subject","changed"))
    else if (e=="replaceRecipient") revoke(s.with("recipient","changed"))
    else if (e=="queue" and canSend(s) and s.notice=="ready") s.with("notice","prepared")

    else if (e=="commit" and canSend(s) and queued.contains(s.notice)) s.with("notice","sent").with("attempted",true)

    else if (e=="restart" and s.notice=="prepared") s.with("notice","ready")
    else if (Set("lost","restart").contains(e) and s.notice=="sent") s.with("notice","unknown")
    else if (e=="receipt" and Set("sent","unknown").contains(s.notice)) s.with("notice","observed")
    else if (e=="unsent" and s.notice=="sent") s.with("notice",if (matched(s)) "ready" else "cancelled")
    else s
  }
  pure def legal(s:Effect,e:str):bool = {
    val t = advance(s,e)
    all {
      not(matched(t)) implies not(queued.contains(t.notice)),
      not(matched(s)) implies not(matched(t)),
      (t.notice=="sent" and t.notice!=s.notice) implies (e=="commit" and queued.contains(s.notice) and canSend(s)),
      (s.notice=="sent" and e=="receipt") implies (t.notice=="observed" and matched(t)==matched(s)),
      (s.notice=="sent" and Set("restart","lost").contains(e)) implies t.notice=="unknown",
      (s.notice=="sent" and not(Set("receipt","unsent","lost","restart").contains(e))) implies t.notice=="sent",
      (s.notice=="unknown") implies t.notice==(if (e=="receipt") "observed" else "unknown"),
      (e=="queue" and s.notice=="ready" and canSend(s)) implies t.notice=="prepared",
      (e=="commit" and queued.contains(s.notice) and canSend(s)) implies t.notice=="sent",
      (s.attempted or t.notice=="sent") implies t.attempted,
      Set("observed","cancelled").contains(s.notice) implies t.notice==s.notice,
      Set("pause","disable","resume","enable").contains(e) implies t.notice==s.notice,
      Set("rollback","unrelated","staleReceipt","staleUnsent").contains(e) implies t==s,
    }
  }
  pure def extend(xs:Set[Effect]):Set[Effect] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(11).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Effect
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and
    reachable.forall(s=>events.forall(e=>legal(s,e))) and
    reachable.exists(s=>s.notice=="observed" and not(matched(s))) and
    reachable.exists(s=>s.notice=="prepared" and s.attempted and s.disabled and s.paused))
  run directReplayTest = init.then(take("pause")).then(take("commit")).then(take("resume")).then(take("commit"))
    .then(take("unsent")).then(take("commit")).then(take("staleReceipt")).then(take("receipt"))
  run interruptionReplayTest = init.then(take("queue")).then(take("restart")).then(take("queue")).then(take("commit"))
    .then(take("restart")).then(take("queue")).then(take("replaceRecipient")).then(take("staleReceipt")).then(take("receipt"))
  run unknownReplayTest = init.then(take("queue")).then(take("commit")).then(take("lost")).then(take("leaveSubject"))
    .then(take("unsent")).then(take("restart")).then(take("queue")).then(take("receipt"))
  run departedReplayTest = init.then(take("queue")).then(take("disable"))
    .then(take("leaveSubject")).then(take("replaceSubject")).then(take("enable")).then(take("commit")).then(take("restart"))
  run recipientReplayTest = init.then(take("queue")).then(take("replaceRecipient")).then(take("commit"))
  run pauseReplayTest = init.then(take("pause")).then(take("queue")).then(take("resume")).then(take("queue"))
    .then(take("disable")).then(take("commit")).then(take("enable")).then(take("unrelated")).then(take("commit"))
  run lateReplayTest = init.then(take("queue")).then(take("rollback")).then(take("commit"))
    .then(take("archive")).then(take("receipt")).then(take("commit"))
  run retryReplayTest = init.then(take("queue")).then(take("commit")).then(take("unsent"))
    .then(take("queue")).then(take("leaveRecipient")).then(take("replaceRecipient")).then(take("commit"))
  run staleReplayTest = init.then(take("queue")).then(take("commit")).then(take("unsent")).then(take("queue"))
    .then(take("commit")).then(take("staleReceipt")).then(take("staleUnsent")).then(take("replaceSubject")).then(take("unsent"))
}
