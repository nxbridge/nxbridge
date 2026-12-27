


module childRead {

  type Proof = {phase:str,open:bool,sameTurn:bool,continued:bool,unchecked:bool,hint:str}
  pure val initial = {phase:"waiting",open:true,sameTurn:false,continued:false,unchecked:false,hint:"none"}
  pure val events = Set("append","completed","wrongIdentity","beforeFloor","conflict","final","foreignFinal",
    "tool","older","sample","lateSample","end","abort","begin","compact","duplicate","gap","rollback","offered")
  pure def read(s:Proof):bool = s.phase=="read"
  pure def durable(s:Proof):bool = Set("read","pending","compacted").contains(s.phase)


  pure val notices = Set("due","offered","exhausted","settled")
  pure val holds = Set("none","hook","submitting","queued","unknown")
  pure def mayRefresh(s:Proof,notice:str,hold:str,fresh:bool):bool =
    durable(s) and fresh and notice!="due" and hold=="none"
  pure def advance(s:Proof,e:str):Proof = {
    val lost = { ...s,phase:"invalid",sameTurn:false,continued:false }
    val end = e=="end" or e=="abort"
    val activity = Set("sample","older","lateSample","tool").contains(e)
    val turn = if (e=="lateSample") "other" else "current"
    if (e=="rollback" or e=="gap") { ...lost,open:false,unchecked:e=="gap",hint:if (e=="gap") "possible" else "none" }
    else if (end and s.hint=="other") s
    else if (end or e=="begin") { ...s,open:not(end),sameTurn:false,continued:false,hint:"none" }
    else if (activity and s.hint=="possible") { ...s,open:true,hint:turn }
    else if (activity and s.hint!="none" and s.hint!=turn) { ...s,open:false,hint:"none" }
    else if (e=="compact") { ...s,sameTurn:false,phase:if (s.phase=="pending") "compacted" else s.phase }
    else if (e=="completed" and s.phase=="waiting") s.with("phase","linked")
    else if (Set("wrongIdentity","conflict","beforeFloor").contains(e) and s.phase=="waiting") lost
    else if (e=="completed") lost
    else if (e=="foreignFinal" and s.phase=="linked") lost
    else if (e=="final" and s.phase=="linked") {
      if (s.open) { ...s,phase:"pending",sameTurn:true } else lost
    }
    else if (Set("final","duplicate","foreignFinal").contains(e) and durable(s)) lost
    else if (e=="sample" and s.open and s.phase=="pending") s.with("phase","read")
    else if (e=="tool" and s.sameTurn) s.with("continued",true)
    else s
  }
  pure def legal(s:Proof,e:str):bool = {
    val t=advance(s,e)
    all {
      (read(t) and not(read(s))) implies (s.phase=="pending" and s.open and e=="sample"),
      (t.continued and not(s.continued)) implies (s.open and s.sameTurn and e=="tool"),
      (not(t.open)) implies not(t.continued or t.sameTurn),
      Set("offered","append").contains(e) implies t==s,
      (Set("lateSample","older").contains(e) and s.hint=="none") implies t==s,
      (t.unchecked or t.hint!="none") implies (not(durable(t)) and not(t.continued)),
      (e=="compact") implies (read(t)==read(s) and t.phase!="pending"),
      (e=="compact") implies (durable(t)==durable(s)),
      (e=="duplicate" or e=="rollback" or e=="gap") implies (not(durable(t)) and not(t.continued)),
      (s.phase=="compacted") implies not(read(t)),
      (e=="rollback" or e=="gap" or s.phase=="invalid") implies not(read(t)),
      (e=="completed" and s.phase!="waiting") implies not(read(t)),
      (s.phase=="pending" and Set("end","abort","begin").contains(e)) implies t.phase=="pending",
      (s.phase=="pending" and s.open and e=="sample") implies read(t),
    }
  }
  pure def extend(xs:Set[Proof]):Set[Proof] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(6).fold(Set(initial),(xs,_)=>extend(xs))
  var state:Proof
  var event:str
  action init = all { state'=initial,event'="init" }
  action take(e:str):bool = all { state'=advance(state,e),event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>events.forall(e=>legal(s,e))))
  run maintenanceTest = init.expect(reachable.forall(s=>notices.forall(n=>holds.forall(h=>
    not(mayRefresh(s,n,h,false)) and (mayRefresh(s,n,h,true)==
      (durable(s) and Set("offered","exhausted","settled").contains(n) and h=="none"))))))
  run compactDuplicateReplayTest = init.then(take("completed")).then(take("final")).then(take("tool"))
    .then(take("compact")).expect(mayRefresh(state,"offered","none",true) and not(read(state)))
    .then(take("duplicate")).expect(not(state.continued or mayRefresh(state,"offered","none",true)))
  run delayedReplayTest = init.then(take("append")).then(take("completed")).then(take("append")).then(take("final"))
    .then(take("tool")).then(take("older")).then(take("sample")).then(take("compact")).expect(read(state))
  run retryReplayTest = init.then(take("completed")).then(take("end")).then(take("begin")).then(take("final"))
    .then(take("offered")).then(take("end")).then(take("lateSample")).then(take("begin")).then(take("abort"))
    .then(take("begin")).then(take("tool")).then(take("older")).then(take("sample")).expect(read(state) and not(state.continued))
  run compactReplayTest = init.then(take("completed")).then(take("final")).then(take("abort")).then(take("compact"))
    .then(take("begin")).then(take("sample")).expect(not(read(state)))
  run duplicateReplayTest = init.then(take("completed")).then(take("final")).then(take("end")).then(take("begin"))
    .then(take("sample")).then(take("duplicate")).then(take("sample")).expect(not(read(state)))
  run foreignReplayTest = init.then(take("completed")).then(take("foreignFinal")).then(take("end")).then(take("begin"))
    .then(take("sample")).expect(not(read(state)))
  run rollbackReplayTest = init.then(take("completed")).then(take("final")).then(take("end")).then(take("rollback"))
    .then(take("begin")).then(take("sample")).expect(not(read(state)))
  run conflictReplayTest = init.then(take("append")).then(take("conflict")).then(take("final")).then(take("sample")).expect(not(read(state)))
  run repeatedReplayTest = init.then(take("completed")).then(take("final")).then(take("sample"))
    .then(take("completed")).then(take("final")).then(take("sample")).expect(not(read(state)))
  run staleFloorReplayTest = init.then(take("rollback")).then(take("begin")).then(take("completed"))
    .then(take("final")).then(take("sample")).expect(not(read(state)))
  run damagedReplayTest = init.then(take("append")).then(take("completed")).then(take("final")).then(take("gap"))
    .then(take("begin")).then(take("sample")).expect(not(read(state)))
  run inferredReplayTest = init.then(take("completed")).then(take("final")).then(take("gap"))
    .then(take("sample")).then(take("tool")).expect(state.open and state.unchecked and not(state.continued or read(state)))
    .then(take("rollback")).then(take("sample")).expect(not(state.open or state.unchecked))
  run conflictingHintsReplayTest = init.then(take("end")).then(take("begin")).then(take("gap"))
    .then(take("lateSample")).then(take("tool")).expect(not(state.open or state.continued))
  run identityReplayTest = init.then(take("wrongIdentity")).then(take("final")).then(take("tool"))
    .then(take("sample")).expect(not(state.continued or durable(state)))
  run floorReplayTest = init.then(take("beforeFloor")).then(take("final")).then(take("tool"))
    .then(take("sample")).expect(not(state.continued or durable(state)))
  run compactToolReplayTest = init.then(take("completed")).then(take("final")).then(take("compact"))
    .then(take("tool")).expect(not(state.continued) and durable(state))
}
