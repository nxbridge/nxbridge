module roomClaudeReceipt {


  type Copy = { phase:str, current:bool, author:bool, alert:bool }
  type Envelope = { a:Copy, b:Copy, source:str, route:bool, notice:str }
  pure val first = {phase:"sending",current:true,author:true,alert:false}
  pure val initial = {a:first,b:first,source:"envelope",route:true,notice:"open"}
  pure val receipts = Set("held","delivered","refused","expired")
  pure val rejected = Set("refused","expired")
  pure val openPhases = Set("sending","unknown","held","runtimeQueued")
  pure val irrelevant = Set("short","otherFrom","otherToken","invalid")
  pure val events = receipts.union(irrelevant).union(Set("written","timeout","readA","readB","append","leave","reroute"))
  pure def accept(c:Copy,e:str): Copy =
    if (not(c.current and openPhases.contains(c.phase))) c
    else if (rejected.contains(e)) { ...c,phase:"refused",alert:c.author }
    else if (e == "delivered") { ...c,phase:"runtimeQueued" }
    else if (e == "held" and c.phase != "runtimeQueued") { ...c,phase:"held" }
    else c
  pure def closeWrite(c:Copy): Copy =
    if (c.current and c.phase == "sending") { ...c,phase:"unknown" } else c
  pure def observe(c:Copy): Copy =
    if (c.current and (openPhases.contains(c.phase) or c.phase == "refused"))
      { ...c,phase:"contextObserved",alert:false } else c
  pure def move(s:Envelope,e:str): Envelope =
    if (s.source == "envelope" and s.route and receipts.contains(e)) { ...s,a:accept(s.a,e),b:accept(s.b,e) }
    else if (Set("written","timeout").contains(e) and s.notice == "open")
      { ...s,a:closeWrite(s.a),b:closeWrite(s.b),notice:"unknown" }
    else if (e == "readA") { ...s,a:observe(s.a) }
    else if (e == "readB") { ...s,b:observe(s.b) }
    else if (e == "append" and s.route) { ...s,a:observe(s.a),b:observe(s.b),notice:"submitted" }
    else if (e == "reroute") { ...s,route:false }

    else if (e == "leave") { ...s,a:{ ...s.a,author:false,alert:false },b:{ ...s.b,author:false,alert:false } }
    else s
  pure val samples = tuples(openPhases.union(Set("refused","contextObserved","responded","expired","accepted","cancelled")),
    Set(true,false),Set(true,false)).map(((p,k,a)) => {phase:p,current:k,author:a,alert:p=="refused" and a})
  pure def safety(c:Copy,e:str): bool = {
    val t = accept(c,e)
    and {
      (not(c.current) or not(openPhases.contains(c.phase))) implies t == c,
      (e == "held" and c.phase == "runtimeQueued") implies t == c,
      (c.current and openPhases.contains(c.phase) and e == "delivered") implies t.phase == "runtimeQueued",
      (c.current and openPhases.contains(c.phase) and rejected.contains(e)) implies
        (t.phase == "refused" and t.alert == c.author),
      (t.alert and not(c.alert)) implies (c.author and c.current and rejected.contains(e)),
      t.phase == "contextObserved" implies c.phase == "contextObserved",
      accept(t,e) == t,
      closeWrite(t) == accept(closeWrite(c),e),
      observe(t) == observe(c),
    }
  }
  var batch:Envelope
  var event:str
  var state:{a:str,b:str,notifyA:bool,notifyB:bool,notice:str}
  action record(s:Envelope,e:str): bool = all {
    batch'=s,event'=e,state'={a:s.a.phase,b:s.b.phase,notifyA:s.a.alert,notifyB:s.b.alert,notice:s.notice}
  }
  action init = record(initial,"init")
  action take(e:str): bool = record(move(batch,e),e)
  action step = { nondet e = events.oneOf() take(e) }
  run safetyTest = init.expect(samples.forall(c => receipts.forall(e => safety(c,e))))
  run originTest = init.expect(irrelevant.forall(e => move(initial,e) == initial) and
    receipts.forall(e => move(move(initial,"reroute"),e) == move(initial,"reroute")) and
    Set("oldHeader","pickup","noticeOnly").forall(origin => {
      val issued = { ...initial,source:origin }
      receipts.forall(e => move(issued,e) == issued)
    }))
  run mixedTest = init.expect(samples.forall(c => receipts.forall(e => {
    val s = { ...initial,a:c }
    val t = move(s,e)
    and {
      t.a == accept(c,e), t.b == accept(first,e), t.notice == "open",
      not(c.current and c.author) implies (t.a.alert == c.alert),
      move(t,"timeout").notice == "unknown", move(t,"written") == move(t,"timeout"),
      move(move(t,"append"),"timeout").notice == "submitted",
    }
  })))
  run earlyReplayTest = init.then(take("held")).then(take("delivered")).then(take("held")).then(take("timeout"))
    .expect(state.a == "runtimeQueued" and state.notice == "unknown")
    .then(take("refused")).then(take("expired")).then(take("delivered")).then(take("append")).then(take("refused"))
    .expect(state.a == "contextObserved" and not(state.notifyA))
  run lateReplayTest = init.then(take("written")).then(take("short")).then(take("otherFrom"))
    .then(take("otherToken")).then(take("invalid")).then(take("held")).then(take("readA"))
    .then(take("expired")).then(take("expired")).then(take("refused"))
    .expect(not(state.notifyA) and state.notifyB).then(take("append")).expect(not(state.notifyB))
  run readReplayTest = init.then(take("readA")).then(take("readB")).then(take("timeout"))
    .expect(state.notice == "unknown").then(take("refused")).then(take("append"))
    .expect(not(state.notifyA or state.notifyB) and state.notice == "submitted")
  run observedReplayTest = init.then(take("expired")).then(take("readA")).then(take("append"))
    .then(take("timeout")).then(take("held")).expect(state.notice == "submitted" and not(state.notifyB))
  run authorReplayTest = init.then(take("written")).then(take("leave")).then(take("refused"))
    .expect(not(state.notifyA or state.notifyB) and state.a == "refused" and state.b == "refused")
  run staleReplayTest = init.then(take("written")).then(take("reroute")).then(take("held"))
    .then(take("expired")).then(take("delivered")).expect(state.a == "unknown" and state.b == "unknown")
}
