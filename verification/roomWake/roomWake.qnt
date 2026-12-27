module roomWake {





  type Duty = { link:str, observed:bool, endProof:str, notice:str }
  pure val first = {link:"open", observed:false, endProof:"none", notice:"none"}
  pure val irrelevant = Set("watcher","directOnly","progress","wrongTurn","staleAttempt","foreground",
    "staleEnd","lateResult","noticeTurn","idle","rejoin")
  pure val dutyEvents = irrelevant.union(Set("observed","end","newEnd","append","pickup","unsent","submitted",
    "unknown","restart","close","reopen","answer","leave","replaceAttempt"))
  pure def eligible(d:Duty): bool = d.link == "open" and d.observed and d.endProof == "valid"
  pure def remind(d:Duty): Duty =
    if (eligible(d) and d.notice == "none") { ...d, notice:"pending" } else d
  pure def duty(d:Duty, e:str): Duty = {
    if (irrelevant.contains(e)) d
    else if (d.notice == "appending" and Set("unknown","submitted","restart").contains(e)) { ...d, notice:"sent" }
    else if (d.notice == "appending" and e == "unsent") remind({ ...d, notice:"none" })
    else if (d.link == "ended") d

    else if (e == "close" or e == "answer" or e == "leave")
      { ...d, link:if (e == "close") "closed" else "ended",
        endProof:if (d.endProof == "none") "none" else "stale",
        notice:"none" }
    else if (e == "reopen" and d.link == "closed") { ...d, link:"open" }
    else if (e == "replaceAttempt" and not(d.observed) and d.endProof == "valid") { ...d, endProof:"stale" }
    else if (e == "observed") remind({ ...d, observed:true })
    else if (e == "newEnd" or (e == "end" and d.endProof == "none"))
      remind({ ...d, endProof:if (d.link == "open") "valid" else "stale" })
    else if (Set("append","pickup").contains(e) and d.notice == "pending") { ...d, notice:"appending" }
    else d
  }
  pure def dutyLegal(d:Duty, e:str): bool = {
    val t = duty(d,e)
    and {
      irrelevant.contains(e) implies t == d,
      (d.notice == "sent" and t.link == "open") implies t.notice == "sent",
      t.link != "open" implies t.notice == "none",
      (d.notice != "appending" and t.notice == "appending") implies
        (Set("append","pickup").contains(e) and d.notice == "pending" and eligible(d)),
      (d.notice == "appending" and Set("append","pickup").contains(e)) implies t == d,
      (d.notice != "sent" and t.notice == "sent") implies
        (d.notice == "appending" and Set("submitted","unknown","restart").contains(e)),
      (d.notice == "appending" and e == "unsent" and eligible(d)) implies t.notice == "pending",
      (d.link != "open" and e == "end") implies t.endProof != "valid",
      (d.endProof != "none" and e == "end") implies t == d,
      e == "reopen" implies t.notice == d.notice,
      t.notice == "pending" implies eligible(t),
      eligible(t) implies t.notice != "none",
    }
  }

  pure def userAllowed(d:Duty, window:str, seconds:int): bool =
    eligible(d) and window == "here" and seconds >= 300
  pure def dutyProgress(d:Duty): bool =
    (eligible(d) implies duty(duty(d,"append"),"submitted").notice == "sent") and
    (d.link == "open" implies eligible(duty(duty(d,"observed"),"newEnd"))) and
    tuples(Set("here","unknown","background"),Set(0,299,300,301)).forall(((w,a)) =>
      (userAllowed(d,w,a) implies (w == "here" and a >= 300 and eligible(d))))
  pure def extendD(xs:Set[Duty]): Set[Duty] = xs.union(xs.map(d => dutyEvents.map(e => duty(d,e))).flatten())
  pure val duties = 1.to(9).fold(Set(first),(xs,_) => extendD(xs))







  type Inbox = { gate:str, n:int, batch:bool, held:bool, age:int, covered:int }
  pure val fresh = {gate:"ready",n:0,batch:false,held:false,age:0,covered:0}
  pure val ignored = Set("duplicateClaim","staleReceipt","legacyLimitZero","operatorNotice","restart")
  pure val inboxEvents = ignored.union(Set("one","six","hold","release","age29","age30","busy","ready","wake",
    "claim","knownUnsent","partial","firstOnly","readOne","drain","leave"))
  pure def canWake(i:Inbox): bool =
    i.gate == "ready" and i.n > 0 and (i.n >= 7 or i.age >= 30)
  pure def inbox(i:Inbox,e:str): Inbox = {
    if (e == "leave") fresh
    else if (e == "busy") { ...i, gate:"busy" }
    else if (e == "ready") { ...i, gate:"ready" }
    else if (e == "one" and i.n < 7) { ...i, n:i.n+1 }
    else if (e == "six" and i.n == 0) { ...i, n:6 }
    else if (e == "hold") { ...i, held:true }
    else if (e == "release" and i.held) { ...i, held:false, n:if (i.n == 7) 7 else i.n+1 }
    else if (e == "age29" and i.n > 0 and i.age < 29) { ...i, age:29 }
    else if (e == "age30" and i.n > 0) { ...i, age:30 }
    else if (e == "wake" and canWake(i)) { ...i, n:0, age:0, batch:false, covered:i.n }
    else if (e == "firstOnly" and canWake(i) and i.n == 7 and i.age == 0 and not(i.batch))
      { ...i, n:6, covered:1 }
    else if (e == "claim" and canWake(i)) { ...i, batch:true }
    else if (e == "knownUnsent" and canWake(i)) { ...i, gate:"blocked", batch:false }
    else if (e == "partial" and i.covered > 1 and i.n == 0) { ...i, n:1, covered:0 }
    else if (e == "readOne" and i.covered == 7 and i.n == 1) { ...i, n:7, covered:0 }
    else if (e == "drain") { ...i, n:0, batch:false, age:0, covered:0 }
    else i
  }
  pure def inboxLegal(i:Inbox,e:str): bool = {
    val t = inbox(i,e)
    and {
      ignored.contains(e) implies t == i,
      (e == "wake" and t != i) implies (i.gate == "ready" and i.n > 0 and (i.n >= 7 or i.age >= 30)),
      (e == "wake" and (i.gate != "ready" or (i.n < 7 and i.age < 30))) implies t == i,
      (e == "claim" or e == "knownUnsent") implies t.n == i.n,
      (e == "knownUnsent") implies not(canWake(t)),
      (e == "release") implies not(t.held),
      (e == "hold") implies t.n == i.n,
      (i.covered > 0 and i.n == 0 and t.n > 0) implies Set("one","six","partial","release").contains(e),
      (e == "partial" and t != i) implies (i.covered > 1 and t.covered == 0 and t.n == 1),
      (e == "firstOnly" and t != i) implies (canWake(i) and t.n == 6 and t.covered == 1 and not(canWake(t))),
      (e == "readOne" and i.covered == 7 and i.n == 1) implies (t.n == 7 and t.covered == 0),
      t.n >= 0 and t.n <= 7,
      t.batch implies t.n > 0,
    }
  }
  pure def inboxProgress(i:Inbox): bool =
    (canWake(i) implies (inbox(i,"wake").covered > 0 and not(canWake(inbox(i,"wake"))))) and
    (i.n > 0 implies canWake(inbox(inbox(i,"ready"),"age30"))) and
    (i.n == 0 implies canWake(inbox(inbox(inbox(i,"ready"),"six"),"one")))
  pure def extendI(xs:Set[Inbox]): Set[Inbox] = xs.union(xs.map(i => inboxEvents.map(e => inbox(i,e))).flatten())
  pure val inboxes = 1.to(16).fold(Set(fresh),(xs,_) => extendI(xs))





  type Coverage = {early:str, body:str, tail:str, firstToken:bool}
  pure val empty = {early:"absent",body:"absent",tail:"absent",firstToken:true}
  pure val outcomes = Set("unknownBody","refusedBody","expiredBody","observedBody")
  pure val rejected = Set("staleContinuation","continueEarly")
  pure val coverEvents = outcomes.union(rejected).union(Set("earlyArrives","notifyEarly","cancelEarly","injectEarly",
    "bodyArrives","injectBody","prefix","continueBody","cancelBody","cancelFirst","tailArrives","notifyTail","restart"))
  pure def reserved(x:Coverage): bool = Set("offered","continued").contains(x.body)
  pure def cancels(x:Coverage,e:str): bool = e == "cancelBody" or (e == "cancelFirst" and x.firstToken)
  pure def cover(x:Coverage,e:str): Coverage = {
    if (e == "restart") { ...x, early:if (x.early == "reserved") "covered" else x.early,
      body:if (reserved(x)) "settled" else x.body }
    else if (e == "earlyArrives" and x.early == "absent") { ...x, early:"ready" }
    else if (e == "notifyEarly" and x.early == "ready") { ...x, early:"reserved" }
    else if (e == "cancelEarly" and x.early == "reserved") { ...x, early:"ready" }
    else if (e == "injectEarly" and x.early == "covered") { ...x, early:"claimed" }
    else if (e == "bodyArrives" and x.body == "absent") { ...x, body:"ready" }
    else if (e == "injectBody" and x.body == "ready") { ...x, body:"injected" }
    else if (e == "prefix" and x.body == "ready") { ...x, body:"offered" }
    else if (e == "continueBody" and x.body == "injected") { ...x, body:"continued" }
    else if (cancels(x,e) and reserved(x))
      { ...x, body:if (x.body == "offered") "ready" else "injected", firstToken:false }
    else if (outcomes.contains(e) and reserved(x)) { ...x, body:"settled" }
    else if (e == "tailArrives" and x.tail == "absent") { ...x, tail:"ready" }
    else if (e == "notifyTail" and x.tail == "ready") { ...x, tail:"covered" }
    else x
  }
  pure def coverLegal(x:Coverage,e:str): bool = {
    val t = cover(x,e)
    and {
      not(Set("earlyArrives","notifyEarly","cancelEarly","injectEarly","restart").contains(e)) implies t.early == x.early,
      not(Set("tailArrives","notifyTail").contains(e)) implies t.tail == x.tail,
      rejected.contains(e) implies t == x,
      (e == "cancelFirst" and not(x.firstToken)) implies t == x,
      not(x.firstToken) implies not(t.firstToken),
      (e == "restart" and x.early == "reserved") implies t.early == "covered",
      (Set("covered","claimed").contains(x.early) and e != "injectEarly") implies t.early == x.early,
      ((outcomes.contains(e) or e == "restart") and reserved(x)) implies t.body == "settled",
      (reserved(x) and not(outcomes.contains(e) or e == "restart" or cancels(x,e))) implies t.body == x.body,
      x.body == "settled" implies t.body == "settled",
      (e == "continueBody" and x.body != "injected") implies t == x,
      (e == "prefix" and x.body != "ready") implies t == x,
      (x.body != "offered" and t.body == "offered") implies (e == "prefix" and x.body == "ready"),
      (x.body != "continued" and t.body == "continued") implies (e == "continueBody" and x.body == "injected"),
      (e == "cancelEarly" and x.early == "reserved") implies (t.early == "ready" and t.body == x.body),
      (cancels(x,e) and x.body == "offered") implies (t.body == "ready" and not(t.firstToken)),
      (cancels(x,e) and x.body == "continued") implies (t.body == "injected" and not(t.firstToken)),
      (x.tail == "ready" and e != "notifyTail") implies cover(t,"notifyTail").tail == "covered",
      (x.body == "ready") implies cover(x,"prefix").body == "offered",
      (x.body == "injected") implies cover(x,"continueBody").body == "continued",
    }
  }
  pure def extendC(xs:Set[Coverage]): Set[Coverage] = xs.union(xs.map(x => coverEvents.map(e => cover(x,e))).flatten())
  pure val covers = 1.to(12).fold(Set(empty),(xs,_) => extendC(xs))
  var state:{d:Duty,i:Inbox,c:Coverage}
  var event:str
  action init = all { state' = {d:first,i:fresh,c:empty}, event' = "init" }
  action take(e:str): bool = all { state' = {d:duty(state.d,e),i:inbox(state.i,e),c:cover(state.c,e)}, event' = e }
  action step = { nondet e = dutyEvents.union(inboxEvents).union(coverEvents).oneOf() take(e) }
  run closureTest = init.expect(extendD(duties) == duties and extendI(inboxes) == inboxes and
    extendC(covers) == covers and covers.forall(x => coverEvents.forall(e => coverLegal(x,e))) and
    coverEvents.exclude(rejected).forall(e => covers.exists(x => cover(x,e) != x)) and
    duties.forall(d => dutyProgress(d) and dutyEvents.union(inboxEvents).forall(e =>
      dutyLegal(d,e) and (not(dutyEvents.contains(e)) implies duty(d,e) == d))) and
    inboxes.forall(i => inboxProgress(i) and dutyEvents.union(inboxEvents).forall(e =>
      inboxLegal(i,e) and (not(inboxEvents.contains(e)) implies inbox(i,e) == i))) and
    inboxEvents.exclude(ignored).forall(e => inboxes.exists(i => inbox(i,e) != i)) and
    dutyEvents.exclude(irrelevant).forall(e => duties.exists(d => duty(d,e) != d)))
  run lateReplayTest = init.then(take("end")).then(take("wrongTurn")).then(take("observed"))
    .then(take("idle")).then(take("append")).then(take("pickup")).then(take("unsent")).then(take("pickup"))
    .then(take("submitted")).then(take("noticeTurn")).then(take("restart")).then(take("end")).then(take("answer"))
  run closedReplayTest = init.then(take("observed")).then(take("foreground")).then(take("close"))
    .then(take("end")).then(take("reopen")).then(take("end")).then(take("staleEnd")).then(take("newEnd"))
    .then(take("close")).then(take("reopen")).then(take("pickup")).then(take("newEnd")).then(take("leave")).then(take("rejoin"))
  run retryReplayTest = init.then(take("end")).then(take("replaceAttempt")).then(take("staleAttempt"))
    .then(take("observed")).then(take("end")).then(take("newEnd")).then(take("append")).then(take("restart"))
    .then(take("lateResult")).then(take("close")).then(take("reopen")).then(take("newEnd"))
    .then(take("lateResult")).expect(state.d.notice == "pending")
  run countReplayTest = init.then(take("six")).then(take("hold")).then(take("wake")).then(take("busy"))
    .then(take("release")).then(take("wake")).then(take("ready")).then(take("legacyLimitZero")).then(take("claim"))
    .then(take("duplicateClaim")).then(take("busy")).then(take("wake")).then(take("ready")).then(take("wake")).then(take("restart"))
    .then(take("wake")).then(take("six")).then(take("one")).then(take("hold")).then(take("release")).then(take("wake"))
    .then(take("wake")).then(take("partial")).then(take("age30")).then(take("wake")).then(take("drain"))
  run ageReplayTest = init.then(take("one")).then(take("age29")).then(take("wake")).then(take("age30"))
    .then(take("claim")).then(take("knownUnsent")).then(take("wake")).then(take("ready")).then(take("wake"))
    .then(take("busy")).then(take("ready")).then(take("wake")).then(take("one")).then(take("age30")).then(take("wake"))
    .then(take("partial")).then(take("age30")).then(take("wake")).then(take("drain")).then(take("six"))
    .then(take("one")).then(take("wake")).then(take("leave"))
  run firstOnlyReplayTest = init.then(take("six")).then(take("one")).then(take("firstOnly"))
    .then(take("restart")).then(take("wake")).then(take("one")).then(take("wake"))
  run readOneReplayTest = init.then(take("six")).then(take("one")).then(take("wake"))
    .then(take("one")).then(take("readOne")).then(take("wake"))
  run prefixReplayTest = init.then(take("earlyArrives")).then(take("notifyEarly")).then(take("bodyArrives"))
    .then(take("tailArrives")).then(take("prefix")).then(take("unknownBody")).then(take("restart"))
    .then(take("notifyEarly")).then(take("prefix")).then(take("notifyTail"))
  run refusalReplayTest = init.then(take("bodyArrives")).then(take("tailArrives")).then(take("prefix"))
    .then(take("refusedBody")).then(take("notifyTail"))
  run expiryReplayTest = init.then(take("bodyArrives")).then(take("tailArrives")).then(take("prefix"))
    .then(take("expiredBody")).then(take("notifyTail"))
  run continuationReplayTest = init.then(take("bodyArrives")).then(take("injectBody")).then(take("tailArrives"))
    .then(take("continueBody")).then(take("cancelBody")).then(take("continueBody")).then(take("cancelFirst"))
    .then(take("unknownBody")).then(take("cancelBody")).then(take("restart")).then(take("continueBody")).then(take("notifyTail"))
  run overlapReplayTest = init.then(take("earlyArrives")).then(take("notifyEarly")).then(take("bodyArrives"))
    .then(take("prefix")).then(take("cancelEarly")).then(take("notifyEarly")).then(take("cancelFirst"))
    .then(take("prefix")).then(take("cancelFirst")).then(take("observedBody")).then(take("notifyEarly"))
  run restartPrefixReplayTest = init.then(take("earlyArrives")).then(take("notifyEarly")).then(take("bodyArrives"))
    .then(take("prefix")).then(take("restart")).then(take("cancelEarly")).then(take("cancelBody"))
    .then(take("notifyEarly")).then(take("prefix")).then(take("tailArrives")).then(take("notifyTail"))
  run restartContinuationReplayTest = init.then(take("bodyArrives")).then(take("injectBody")).then(take("continueBody"))
    .then(take("restart")).then(take("cancelBody")).then(take("tailArrives")).then(take("continueBody")).then(take("notifyTail"))
  run missingSourceReplayTest = init.then(take("bodyArrives")).then(take("injectBody")).then(take("tailArrives"))
    .then(take("staleContinuation")).then(take("notifyTail")).then(take("continueBody"))
  run coveredSourceReplayTest = init.then(take("earlyArrives")).then(take("notifyEarly")).then(take("restart"))
    .then(take("tailArrives")).then(take("notifyEarly")).then(take("injectEarly")).then(take("continueEarly"))
    .then(take("notifyTail")).then(take("continueEarly"))
}
