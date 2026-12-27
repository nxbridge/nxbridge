

module membershipQuestion {
  type Question = {origin:bool,target:bool,paused:bool,off:bool,windowOff:bool,past:bool,status:str,result:str,opinion:str,toast:bool}
  pure val initial = {origin:true,target:true,paused:false,off:false,windowOff:false,past:false,status:"pending",result:"none",opinion:"none",toast:false}
  pure val events = Set("fallback","present","memberAnswer","userAnswer","wrongLease","deadline","dispatch",
    "pause","resume","disable","enable","disableWindow","enableWindow","loseOrigin","loseTarget","archive","continue","release","restart","freshUser","rollback","rejoin")
  pure val waiting = Set("pending","needsUser","form","interrupted")
  pure def current(q:Question):bool = q.origin and q.target
  pure def active(q:Question):bool = not(q.paused or q.off or q.windowOff)
  pure def leased(q:Question):bool = q.status=="form" or q.status=="interrupted"
  pure def close(q:Question,status:str):Question =
    q.with("status",status).with("result",if (q.origin) "queued" else "withdrawn")
     .with("toast",q.toast or (leased(q) and Set("cancelled","expired").contains(status)))
  pure def detach(q:Question):Question = {
    if (not(q.origin) and q.opinion=="queued") q.with("opinion","withdrawn").with("result",if(q.result=="queued") "withdrawn" else q.result)
    else if (waiting.contains(q.status)) close(q,"cancelled")
    else if (q.result=="queued" and not(q.origin)) q.with("result","withdrawn")
    else q
  }

  pure def expire(q:Question):Question =
    if (q.past and not(q.off or q.windowOff) and waiting.contains(q.status)) close(q,"expired") else q
  pure def advance(q:Question,e:str):Question = {
    if (e=="loseOrigin") detach(q.with("origin",false))
    else if (e=="loseTarget") detach(q.with("target",false))
    else if (e=="archive") detach(q.with("origin",false).with("target",false))
    else if (e=="pause") q.with("paused",true)
    else if (e=="resume") q.with("paused",false)
    else if (e=="disable") q.with("off",true)
    else if (e=="enable") expire(q.with("off",false))
    else if (e=="disableWindow") q.with("windowOff",true)
    else if (e=="enableWindow") expire(q.with("windowOff",false))

    else if (Set("continue","release").contains(e) and leased(q)) q.with("status","needsUser")
    else if (e=="freshUser" and active(q) and q.status=="interrupted") q.with("status","form")
    else if (e=="restart" and q.status=="form") q.with("status","interrupted")
    else if (e=="deadline") expire(q.with("past",true))
    else if (e=="dispatch" and q.origin and not(q.paused or q.off))
      q.with("result",if(q.result=="queued") "sent" else q.result).with("opinion",if(q.opinion=="queued") "sent" else q.opinion)
    else if (not(current(q))) q
    else if (e=="fallback" and active(q) and q.status=="pending") q.with("status","needsUser")
    else if (e=="present" and active(q) and Set("pending","needsUser").contains(q.status)) q.with("status","form")
    else if (e=="memberAnswer" and not(q.paused or q.windowOff or q.past) and q.status=="pending") close(q,"answered")
    else if (e=="userAnswer" and leased(q) and not(q.past or q.windowOff)) close(q,"answered")
    else if (e=="userAnswer" and not(q.windowOff) and q.opinion=="none" and q.past and (leased(q) or (q.status=="expired" and q.toast)))
      (if (q.status=="expired") q else close(q,"expired")).with("toast",true).with("opinion","queued")
    else q
  }
  pure def legal(q:Question,e:str):bool = {
    val t = advance(q,e)
    all {
      waiting.contains(t.status) implies (current(t) and (not(t.past) or t.off or t.windowOff) and t.result=="none"),
      (not(current(q))) implies not(current(t)),
      (t.status=="answered" and q.status!="answered") implies
        (current(q) and not(q.past or q.windowOff) and ((e=="userAnswer" and leased(q)) or (e=="memberAnswer" and not(q.paused)))),
      (e=="userAnswer" and leased(q) and not(q.past or q.windowOff)) implies (t.status=="answered" and t.result=="queued"),
      (t.result=="sent" and q.result!="sent") implies
        (e=="dispatch" and q.result=="queued" and not(q.paused or q.off) and q.origin),
      (e=="loseTarget" and q.result=="queued" and q.origin) implies t.result=="queued",
      (e=="userAnswer" and q.windowOff) implies t==q,
      (e=="restart" and q.status=="form" and not(q.off or q.windowOff)) implies t.status=="interrupted",
      (q.result=="queued" and not(q.off or q.paused) and e=="dispatch") implies t.result=="sent",
      (q.result=="sent") implies t.result=="sent",
      (q.opinion=="sent") implies t.opinion=="sent",
      (t.opinion!="none") implies t.status=="expired",
      (q.status=="answered" or q.status=="expired" or q.status=="cancelled") implies
        (t.status==q.status and (q.result!="sent" or t.result=="sent")),
      (q.toast implies t.toast),
      (e=="deadline" and not(q.off or q.windowOff) and waiting.contains(q.status)) implies t.status=="expired",
      (e=="loseTarget" and waiting.contains(q.status)) implies (t.status=="cancelled" and t.result=="queued"),
      (Set("continue","release").contains(e) and leased(q)) implies t.status=="needsUser",
      Set("wrongLease","rollback","rejoin").contains(e) implies t==q,
    }
  }
  pure def extend(xs:Set[Question]):Set[Question] = xs.union(xs.map(q=>events.map(e=>advance(q,e))).flatten())
  pure val reachable = 1.to(12).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Question
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(q=>events.forall(e=>legal(q,e))) and
    reachable.exists(q=>q.status=="answered" and q.paused and q.past and q.result=="queued") and
    reachable.exists(q=>q.status=="cancelled" and q.toast and q.result=="sent"))
  run evidenceReplayTest = init.then(take("present")).then(take("deadline")).then(take("dispatch"))
    .then(take("userAnswer")).then(take("disableWindow")).then(take("dispatch")).then(take("userAnswer"))
  run freshReplayTest = init.then(take("present")).then(take("restart")).then(take("freshUser"))
    .then(take("wrongLease")).then(take("userAnswer")).then(take("dispatch"))
  run leaseReplayTest = init.then(take("present")).then(take("continue")).then(take("userAnswer")).then(take("present"))
    .then(take("release")).then(take("present")).then(take("wrongLease")).then(take("userAnswer")).then(take("dispatch"))
  run submittedReplayTest = init.then(take("present")).then(take("pause")).then(take("userAnswer"))
    .then(take("loseTarget")).then(take("restart")).then(take("resume")).then(take("dispatch")).then(take("dispatch"))
  run interruptedReplayTest = init.then(take("present")).then(take("restart")).then(take("wrongLease"))
    .then(take("disableWindow")).then(take("userAnswer")).then(take("enableWindow")).then(take("disable"))
    .then(take("userAnswer")).then(take("enable")).then(take("dispatch"))
  run savedReplayTest = init.then(take("present")).then(take("pause")).then(take("wrongLease")).then(take("userAnswer"))
    .then(take("deadline")).then(take("restart")).then(take("dispatch")).then(take("resume"))
    .then(take("dispatch")).then(take("userAnswer")).then(take("dispatch"))
  run lateReplayTest = init.then(take("present")).then(take("pause")).then(take("deadline")).then(take("userAnswer"))
    .then(take("restart")).then(take("userAnswer")).then(take("resume")).then(take("dispatch"))
  run fallbackReplayTest = init.then(take("fallback")).then(take("disable")).then(take("deadline"))
    .then(take("loseTarget")).then(take("rejoin")).then(take("enable")).then(take("dispatch")).then(take("dispatch"))
  run lostReplayTest = init.then(take("present")).then(take("continue")).then(take("rollback")).then(take("loseTarget"))
    .then(take("userAnswer")).then(take("dispatch")).then(take("archive")).then(take("rejoin")).then(take("dispatch"))
  run originReplayTest = init.then(take("present")).then(take("pause")).then(take("userAnswer")).then(take("loseOrigin"))
    .then(take("resume")).then(take("rejoin")).then(take("dispatch"))
  run frozenReplayTest = init.then(take("fallback")).then(take("pause")).then(take("present")).then(take("resume"))
    .then(take("present")).then(take("disable")).then(take("deadline")).then(take("enable")).then(take("dispatch"))
  run answeredReplayTest = init.then(take("pause")).then(take("memberAnswer")).then(take("resume")).then(take("memberAnswer"))
    .then(take("dispatch")).then(take("loseTarget")).then(take("dispatch"))
}
