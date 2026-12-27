module roomBusy {



  type Wait = { duty:str, running:bool, age:int, period:int, delivery:str }
  pure val initial = {duty:"unread",running:true,age:-1,period:1,delivery:"free"}

  pure val settle = Set("withdraw","answered","byPeer","rejoin","closeReopen","rebind")
  pure val endSegment = Set("addressed","all","ready")
  pure val ignored = Set("oldReceipt","contextOnly","toOther","fromOther","overhear","compact","gap","progress")
  pure val events = settle.union(endSegment).union(ignored).union(Set("read","silence","pause","disable","resume",
    "restart","work15","longer","shorter","claim","unsent","unknown","sent"))
  pure def due(s:Wait): bool = s.duty == "read" and s.running and s.age >= s.period
  pure def pending(s:Wait): bool = due(s) and s.delivery == "free"
  pure def current(s:Wait): bool = due(s) and s.delivery == "claimed"
  pure def advance(s:Wait,e:str): Wait = {

    val resolved = settle.contains(e)
    val ended = resolved or endSegment.contains(e)
    val age = if (ended) -1
      else if (e == "silence" and s.running and s.duty == "read" and s.age == -1) 0
      else if (e == "work15" and s.running and s.age >= 0 and s.age < 2) s.age+1 else s.age


    val outstanding = Set("claimed","stale").contains(s.delivery)
    val delivery = if (e == "claim" and pending(s)) "claimed"
      else if (outstanding and e == "unsent") "free"
      else if (outstanding and Set("sent","unknown","restart").contains(e)) "spent"
      else if (outstanding and ended) "stale"
      else s.delivery
    { duty:if (resolved) "ended" else if (e == "read" and s.duty == "unread") "read" else s.duty,
      running:if (Set("pause","disable","restart","ready").contains(e)) false else s.running or e == "resume",
      age:age, period:if (e == "longer") 2 else if (e == "shorter") 1 else s.period, delivery:delivery }
  }
  pure def valid(s:Wait): bool = and {
    s.age >= 0 implies s.duty == "read",
    s.delivery == "claimed" implies s.age >= 1,
  }
  pure def legal(s:Wait,e:str): bool = {
    val t = advance(s,e)
    and {
      valid(t),
      ignored.contains(e) implies s == t,
      (s.duty == "ended" or settle.contains(e)) implies t.duty == "ended" and not(due(t)),
      (s.age < 0 and t.age >= 0) implies (e == "silence" and s.duty == "read" and s.running and t.age == 0),
      (e == "silence" and s.age >= 0) implies s == t,
      (t.age > s.age and s.age >= 0) implies (e == "work15" and s.running),
      Set("restart","pause","disable").contains(e) implies (t.age == s.age and not(pending(t)) and not(current(t))),
      endSegment.contains(e) implies (t.age == -1 and not(current(t))),
      (e == "claim") implies (current(t) == (current(s) or pending(s))),
      (s.delivery == "claimed" and e == "restart") implies t.delivery == "spent",
      s.delivery == "spent" implies t.delivery == "spent",
      (s.delivery == "claimed" and pending(t)) implies e == "unsent",
      (pending(t) or current(t)) implies (t.duty == "read" and t.running and t.age >= t.period),
    }
  }
  pure val waits = tuples(Set("unread","read","ended"),Set(false,true),(-1).to(2),Set(1,2),Set("free","claimed","spent","stale"))
    .map(((d,r,a,p,n)) => {duty:d,running:r,age:a,period:p,delivery:n}).filter(valid)


  var wait:Wait
  var event:str
  var state:{pending:bool,current:bool}
  action record(s:Wait,e:str): bool = all {
    wait' = s, event' = e, state' = {pending:pending(s),current:current(s)}
  }
  action init = record(initial,"init")
  action take(e:str): bool = record(advance(wait,e),e)
  action step = { nondet e = events.oneOf() take(e) }
  run safetyTest = init.expect(waits.forall(s => events.forall(e => legal(s,e))))
  run progressTest = init.expect(waits.forall(s => {
    val active = advance(s,"resume")
    val t = advance(advance(advance(active,"silence"),"work15"),"work15")
    (s.duty == "read" and s.delivery == "free") implies pending(t)
  }))

  type Request = { id:str, author:str, waiting:Wait }
  pure def change(tasks:Set[Request],recipients:Set[str],removed:Set[str]): Set[Request] =
    tasks.map(r => { ...r,waiting:advance(r.waiting,if (removed.contains(r.id)) "withdraw"
      else if (recipients.contains(r.author)) "addressed" else "overhear") })
  pure def offered(tasks:Set[Request],recipient:str): Set[str] =
    tasks.filter(r => r.author == recipient and pending(r.waiting)).map(r => r.id)
  pure def canWrite(tasks:Set[Request],recipient:str,ids:Set[str]): bool =
    ids.size() > 0 and ids.subseteq(tasks.filter(r => r.author == recipient and current(r.waiting)).map(r => r.id))
  run isolationTest = init.expect({
    val live = { ...initial,duty:"read",age:1 }
    val tasks = Set({id:"a1",author:"A",waiting:live},{id:"a2",author:"A",waiting:live},
      {id:"a3",author:"A",waiting:{ ...live,age:-1 }},{id:"c1",author:"C",waiting:live})
    val onlyA = change(tasks,Set("C"),Set())
    val allGone = change(tasks,Set("A","C"),Set())
    val claimed = tasks.map(r => { ...r,waiting:advance(r.waiting,"claim") })
    val partial = change(claimed,Set(),Set("a1"))
    and {
      change(tasks,Set(),Set()) == tasks,
      offered(onlyA,"A") == Set("a1","a2") and offered(onlyA,"C") == Set(),
      offered(allGone,"A") == Set() and offered(allGone,"C") == Set(),
      canWrite(claimed,"A",Set("a1","a2")) and not(canWrite(claimed,"A",Set("c1"))),
      not(canWrite(partial,"A",Set("a1","a2"))) and canWrite(partial,"C",Set("c1")),
      offered(partial.map(r => { ...r,waiting:advance(r.waiting,"unsent") }),"A") == Set("a2"),
    }
  })
  run lateReplayTest = init.then(take("work15")).then(take("silence")).then(take("read")).then(take("work15"))
    .expect(not(state.pending)).then(take("silence")).then(take("work15")).expect(state.pending)
  run contactReplayTest = init.then(take("read")).then(take("work15")).then(take("silence")).then(take("toOther"))
    .then(take("compact")).then(take("work15")).expect(state.pending).then(take("addressed"))
    .then(take("work15")).expect(not(state.pending))
  run clockReplayTest = init.then(take("read")).then(take("work15")).then(take("silence")).then(take("longer"))
    .then(take("work15")).then(take("restart")).then(take("work15")).then(take("resume"))
    .then(take("pause")).then(take("work15")).then(take("resume")).expect(not(state.pending))
    .then(take("shorter")).expect(state.pending).then(take("ready")).then(take("resume"))
    .then(take("work15")).expect(not(state.pending))
  run repeatReplayTest = init.then(take("read")).then(take("work15")).then(take("silence")).then(take("work15"))
    .then(take("silence")).expect(state.pending).then(take("claim")).expect(state.current)
    .then(take("unsent")).then(take("work15")).then(take("claim")).expect(state.current)
    .then(take("oldReceipt")).expect(state.current).then(take("unknown")).then(take("ready")).then(take("resume"))
    .then(take("work15")).then(take("silence")).then(take("work15")).then(take("claim")).expect(not(state.current or state.pending))
  run staleReplayTest = init.then(take("read")).then(take("work15")).then(take("silence")).then(take("work15"))
    .then(take("claim")).expect(state.current).then(take("closeReopen")).expect(not(state.current))
    .then(take("unsent")).then(take("work15")).expect(not(state.pending))
  run revokeReplayTest = init.then(take("read")).then(take("work15")).then(take("silence")).then(take("work15"))
    .then(take("claim")).expect(state.current).then(take("withdraw")).expect(not(state.current))
  run heldReplayTest = init.then(take("read")).then(take("work15")).then(take("silence"))
    .then(take("work15")).then(take("claim")).then(take("disable")).expect(not(state.current))
    .then(take("resume")).expect(state.current).then(take("longer")).expect(not(state.current))
    .then(take("work15")).expect(state.current).then(take("addressed")).expect(not(state.current))
    .then(take("work15")).then(take("work15")).then(take("silence")).then(take("work15")).then(take("work15"))
    .expect(not(state.current or state.pending))
  run observedTest = init.then(take("read")).then(take("contextOnly")).then(take("work15"))
    .then(take("gap")).then(take("work15")).expect(not(state.pending))
  run interruptedTest = init.then(take("read")).then(take("work15")).then(take("silence")).then(take("work15"))
    .then(take("claim")).then(take("restart")).then(take("resume")).then(take("unsent"))
    .then(take("work15")).expect(not(state.pending or state.current))
}
