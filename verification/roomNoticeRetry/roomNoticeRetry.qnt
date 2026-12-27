module roomNoticeRetry {



  type Retry = { phase:str, offers:int, latest:int, busy:bool }
  pure val initRetry = {phase:"pending",offers:0,latest:0,busy:false}
  pure val skip = Set("other","oldReceipt","ready","timer","approval","streamError","retained")
  pure val events = skip.union(Set("startA","startB","startC","startD","endA","endB","endC","endD",
    "claim","unsent","unknown","sent","invalidate","restart"))
  pure def turn(e:str): int =
    if (e == "startA" or e == "endA") 1 else if (e == "startB" or e == "endB") 2
    else if (e == "startC" or e == "endC") 3 else 4
  pure def begins(e:str): bool = Set("startA","startB","startC","startD").contains(e)
  pure def ends(e:str): bool = Set("endA","endB","endC","endD").contains(e)
  pure def held(s:Retry): bool = s.phase == "pending" and s.offers == 2
  pure def available(s:Retry): bool = s.phase == "pending" and not(held(s))

  pure def nextOf(s:Retry,e:str): Retry =
    if (begins(e) and turn(e) > s.latest) { ...s,latest:turn(e),busy:true }
    else if (ends(e) and s.busy and turn(e) == s.latest) { ...s,busy:false,offers:0 }
    else if (e == "invalidate") { ...s,busy:false }
    else if (e == "claim" and available(s)) { ...s,phase:"claimed",offers:s.offers+1 }
    else if (s.phase == "claimed" and e == "unsent") { ...s,phase:"pending" }
    else if (s.phase == "claimed" and Set("sent","unknown","restart").contains(e)) { ...s,phase:"spent" }
    else s
  pure val cases = tuples(Set("pending","claimed","spent"),0.to(2),0.to(4),Set(false,true))
    .map(((p,n,l,b)) => {phase:p,offers:n,latest:l,busy:b}).filter(s => not(s.busy) or s.latest > 0)
  pure def valid(s:Retry,e:str): bool = {
    val t = nextOf(s,e)
    val finish = ends(e) and s.busy and s.latest == turn(e)
    and {
      t.offers <= 2 and t.offers >= 0 and t.latest >= s.latest,
      (skip.contains(e) or ends(e) and not(finish) or begins(e) and turn(e) <= s.latest) implies t == s,
      held(s) and not(finish) implies held(t),
      (s.offers > t.offers) implies finish,
      (t.offers > s.offers) implies (available(s) and e == "claim" and t.phase == "claimed"),
      (s.phase == "claimed" and e != "unsent") implies not(available(t)),
      s.phase == "spent" implies t.phase == "spent",
      e == "restart" implies t == (if (s.phase == "claimed") { ...s,phase:"spent" } else s),
      e == "invalidate" implies t == { ...s,busy:false },
      finish implies t == { ...s,offers:0,busy:false },
    }
  }
  var retry:Retry
  var event:str
  var state:{held:bool,available:bool,claimed:bool}
  action record(s:Retry,e:str):bool = all {
    retry'=s, event'=e, state'={held:held(s),available:available(s),claimed:s.phase=="claimed"}
  }
  action init = record(initRetry,"init")
  action take(e:str):bool = record(nextOf(retry,e),e)
  action step = { nondet e = events.oneOf() take(e) }
  run safetyTest = init.expect(cases.forall(s => events.forall(e => valid(s,e))))
  run progressTest = init.expect(cases.forall(s => {
    val live = nextOf(nextOf(s,"startD"),"endD")
    (s.phase == "pending" and s.latest < 4) implies available(live) and nextOf(live,"claim").phase == "claimed"
  }))
  run ownershipReplayTest = init.then(take("claim")).then(take("unsent")).then(take("claim")).then(take("unsent"))
    .expect(state.held).then(take("timer")).then(take("other")).then(take("ready")).then(take("endA"))
    .then(take("startA")).then(take("startB")).then(take("endA")).then(take("claim")).expect(state.held)
    .then(take("endB")).expect(state.available).then(take("claim")).then(take("sent")).then(take("startC"))
    .then(take("endC")).then(take("claim")).expect(not(state.available or state.claimed))
  run duplicateReplayTest = init.then(take("startA")).then(take("endA")).then(take("claim")).then(take("unsent"))
    .then(take("restart")).then(take("endA")).then(take("claim")).then(take("unsent")).then(take("startA")).then(take("endA"))
    .then(take("restart")).expect(state.held).then(take("startB")).then(take("restart")).then(take("endB"))
    .expect(state.available).then(take("claim")).then(take("unknown")).then(take("startC")).then(take("endC"))
    .then(take("claim")).expect(not(state.available or state.claimed))
  run orderReplayTest = init.then(take("startA")).then(take("endA")).then(take("startB")).then(take("endB"))
    .then(take("claim")).then(take("unsent")).then(take("claim")).then(take("unsent"))
    .then(take("startA")).then(take("endA")).then(take("startC")).then(take("startB")).then(take("endB"))
    .then(take("approval")).then(take("streamError")).expect(state.held).then(take("endC")).expect(state.available)
  run inFlightReplayTest = init.then(take("startA")).then(take("claim")).then(take("unsent")).then(take("claim"))
    .then(take("oldReceipt")).then(take("endA")).then(take("claim")).then(take("oldReceipt")).expect(state.claimed)
    .then(take("retained")).then(take("unsent")).expect(state.available)
    .then(take("claim")).then(take("unsent")).expect(state.available).then(take("claim")).then(take("restart"))
    .then(take("unsent")).then(take("startB")).then(take("endB")).then(take("claim")).expect(not(state.available or state.claimed))
  run crashReplayTest = init.then(take("startA")).then(take("claim")).then(take("endA")).then(take("restart"))
    .then(take("unsent")).then(take("claim")).expect(not(state.available or state.claimed))

  run invalidationReplayTest = init.then(take("claim")).then(take("unsent")).then(take("claim")).then(take("unsent"))
    .then(take("startA")).then(take("invalidate")).then(take("endA")).expect(state.held)
    .then(take("startB")).expect(state.held).then(take("endB")).expect(state.available)
}
