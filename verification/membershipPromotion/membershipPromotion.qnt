

module membershipPromotion {
  type Plan = {proof:str, choice:str, aged:bool, joined:bool, room:bool}
  pure val initial = {proof:"sending",choice:"none",aged:false,joined:false,room:false}
  pure val events = Set("choose","auto","advance","queue","hold","unknown","unattributed",
    "receipt","retire","restart","clock","deadline","replace","cancel","rollback","wrongReceipt","lateReply")
  pure def automatic(p:Plan):bool = Set("observed","retired").contains(p.proof)
  pure def eligible(p:Plan):bool = automatic(p) or p.proof=="unknown"
  pure def joined(p:Plan):Plan = p.with("room",true).with("joined",true).with("choice","done")

  pure def visible(p:Plan):bool = p.choice=="waiting" and not(p.room)
  pure def advance(p:Plan,e:str):Plan = {
    val waiting=p.choice=="waiting"
    if (e=="choose" and p.choice=="none" and not(p.room))
      (if (eligible(p)) joined(p) else p.with("choice","waiting"))
    else if (e=="clock" and waiting) p.with("aged",true)
    else if (e=="deadline" and (waiting or p.choice=="none")) p.with("choice","expired")
    else if (Set("replace","cancel").contains(e) and waiting) p.with("choice","cancelled")
    else if (e=="auto" and automatic(p)) p.with("room",true)
    else if (e=="advance" and waiting and eligible(p)) joined(p)
    else if (e=="receipt") p.with("proof","observed")

    else if (e=="retire" and Set("unknown","queued").contains(p.proof)) p.with("proof","retired")
    else if (not(p.room) and Set("sending","unknown","unattributed","retired").contains(p.proof) and (e=="queue" or e=="hold"))
      p.with("proof",if (e=="queue") "queued" else "held")
    else if (p.proof!="sending") p
    else if (e=="unattributed") p.with("proof","unattributed")
    else if (e=="restart" or e=="unknown") p.with("proof","unknown")
    else p
  }
  pure def legal(p:Plan,e:str):bool = {
    val t = advance(p,e)
    all {
      t.joined == (t.choice=="done"),
      t.joined implies t.room,
      (not(p.room) and t.room) implies (t.proof==p.proof and
        (if (e=="auto") automatic(p) else eligible(p) and t.joined)),
      (p.choice=="waiting" and e=="advance" and eligible(p)) implies t.joined,
      (p.choice=="waiting" and not(Set("deadline","replace","cancel").contains(e)) and not(t.joined)) implies t.choice=="waiting",
      (p.choice=="waiting" and e=="clock") implies (t.aged and visible(t)==visible(p)),
      (p.proof=="held" and e=="retire") implies t==p,
      (Set("none","waiting").contains(p.choice) and e=="deadline") implies (t.choice=="expired" and not(visible(t))),
      (p.choice=="expired" or p.choice=="cancelled" or p.joined) implies t.choice==p.choice,
      (p.proof=="unattributed" and e!="receipt") implies (not(t.room) and Set("unattributed","queued","held").contains(t.proof)),
      (e=="auto") implies (t.joined==p.joined and t.choice==p.choice),
      Set("rollback","wrongReceipt","lateReply").contains(e) implies t==p,
    }
  }
  pure def extend(xs:Set[Plan]):Set[Plan] = xs.union(xs.map(p=>events.map(e=>advance(p,e))).flatten())
  pure val reachable = 1.to(9).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Plan
  var event:str
  action init = all { state'=initial,event'="init" }
  action take(e:str):bool = all { state'=advance(state,e),event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(p=>events.forall(e=>legal(p,e))) and
    reachable.exists(p=>p.joined and p.proof=="unknown") and reachable.exists(p=>visible(p) and p.proof=="unattributed"))
  run retiredReplayTest = init.then(take("unknown")).then(take("retire")).then(take("hold")).then(take("choose"))
    .then(take("advance")).then(take("receipt")).then(take("advance"))
  run lateQueueReplayTest = init.then(take("choose")).then(take("restart")).then(take("queue")).then(take("advance"))
    .then(take("receipt")).then(take("advance"))
  run elapsedReplayTest = init.then(take("deadline")).then(take("receipt")).then(take("choose")).then(take("advance"))
  run waitingReplayTest = init.then(take("choose")).then(take("queue")).then(take("clock")).then(take("restart"))
    .then(take("wrongReceipt")).then(take("advance")).then(take("receipt")).then(take("auto")).then(take("advance")).then(take("advance"))
  run deadlineReplayTest = init.then(take("hold")).then(take("choose")).then(take("retire")).then(take("advance"))
    .then(take("clock")).then(take("deadline"))
    .then(take("receipt")).then(take("restart")).then(take("advance"))
  run missingReplayTest = init.then(take("unattributed")).then(take("choose")).then(take("advance"))
    .then(take("restart")).then(take("receipt")).then(take("advance"))
  run contextReplayTest = init.then(take("queue")).then(take("choose")).then(take("replace")).then(take("retire")).then(take("advance"))
  run pickedReplayTest = init.then(take("choose")).then(take("restart")).then(take("auto")).then(take("advance")).then(take("receipt"))
}
