module cooperationTips {




  type Clock = { running:bool, gap:int, count:int, seen:int, pending:bool, baseline:bool, measured:bool }
  pure val initial = {running:true,gap:0,count:0,seen:0,pending:false,baseline:false,measured:true}
  pure val efforts = Set("low","medium","high","xhigh","max")
  pure val bands = Set("usageBelow","usage400","usage600","usage850")
  pure val ignored = Set("retry","stale","sleep","watcher","duplicateCompact")
  pure val events = efforts.union(bands).union(ignored).union(Set(
    "work5","pause","restart","ready","received","sent","compact","membership","session"))
  pure def interval(e:str): int =
    if (e == "low") 15 else if (e == "medium") 20 else if (e == "high") 25 else 30
  pure def threshold(e:str): int =
    if (e == "usageBelow") 0 else if (e == "usage400") 400 else if (e == "usage600") 600 else 850
  pure def advance(s:Clock, e:str): Clock = {
    if (e == "session") initial

    else if (e == "membership") { ...s, gap:0, count:0, measured:s.seen == 0 and not(s.baseline) }
    else if (e == "pause" or e == "restart") { ...s, running:false }
    else if (e == "ready") { ...s, running:true }
    else if (e == "work5" and s.running and s.gap < 30) { ...s, gap:s.gap+5 }
    else if (e == "received") { ...s, gap:0 }
    else if (e == "sent") { ...s, gap:0, count:0, pending:false }
    else if (e == "compact") { ...s, pending:false, seen:0, baseline:true, measured:false }
    else if (bands.contains(e)) {
      val n = threshold(e)
      if (n < s.seen) { ...s, measured:false }
      else { ...s, seen:n, baseline:false, measured:true, pending:s.pending or (n > s.seen and not(s.baseline)) }
    }
    else if (efforts.contains(e) and s.running and s.gap >= 15) {
      val silence = s.count < 3 and s.gap >= interval(e)
      if (silence or (s.pending and s.measured))
        { ...s, gap:0, count:if (silence) s.count+1 else s.count, pending:s.pending and not(s.measured) }
      else s
    }
    else s
  }
  pure def legal(s:Clock, e:str): bool = {
    val t = advance(s,e)
    and {
      ignored.contains(e) implies t == s,
      e == "restart" implies (t == { ...s,running:false }),
      (not(s.running) and (efforts.contains(e) or e == "work5")) implies t == s,
      e == "received" implies (t.count == s.count and t.gap == 0),
      e == "sent" implies (t.count == 0 and t.gap == 0 and not(t.pending)),
      e == "compact" implies (t.count == s.count and t.gap == s.gap and t.baseline),
      (e != "session" and e != "compact") implies t.seen >= s.seen,
      (s.baseline and bands.contains(e)) implies (not(t.pending) and not(t.baseline)),
      (not(s.pending) and t.pending) implies (bands.contains(e) and t.seen > s.seen and not(s.baseline)),
      (bands.contains(e) and threshold(e) < s.seen) implies (not(t.measured) and t.pending == s.pending),
      (efforts.contains(e) and not(s.measured)) implies t.pending == s.pending,
      t.count <= 3,
      t.count < s.count implies Set("membership","session","sent").contains(e),
      (e == "membership") implies (s.pending == t.pending and s.seen == t.seen and
        t.measured == (s.seen == 0 and not(s.baseline))),
      (efforts.contains(e) and t != s) implies (
        s.running and s.gap >= 15 and t.gap == 0 and
        ((s.pending and s.measured) or (s.gap >= interval(e) and s.count < 3))),
      (t.count > s.count) implies (efforts.contains(e) and s.gap >= interval(e) and t.count == s.count+1),
      (efforts.contains(e) and s.running and s.gap >= 15 and s.pending and s.measured) implies not(t.pending),
      (efforts.contains(e) and s.running and s.gap >= interval(e) and s.count < 3) implies t.count > s.count,
    }
  }

  pure def progress(s:Clock): bool = {
    val after = 1.to(6).fold(advance(s,"ready"),(x,_) => advance(x,"work5"))
    efforts.forall(e =>
      (s.count < 3 implies advance(after,e).count == s.count+1) and
      ((s.pending and s.measured) implies not(advance(after,e).pending)))
  }
  pure def extend(xs:Set[Clock]): Set[Clock] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure def search(xs:Set[Clock], fringe:Set[Clock]): (Set[Clock],Set[Clock]) = {
    val fresh = extend(fringe).exclude(xs)
    (xs.union(fresh),fresh)
  }
  pure val reachable = 1.to(36).fold((Set(initial),Set(initial)),(x,_) => search(x._1,x._2))._1
  var state:Clock
  var event:str
  action init = all { state' = initial, event' = "init" }
  action take(e:str): bool = all { events.contains(e), state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => progress(s) and events.forall(e => legal(s,e))) and
    events.exclude(ignored).forall(e => reachable.exists(s => advance(s,e) != s)))
  run silenceReplayTest = init.then(take("work5")).then(take("pause")).then(take("work5"))
    .then(take("ready")).then(take("work5")).then(take("work5")).then(take("medium")).then(take("low"))
    .then(take("restart")).then(take("work5")).then(take("ready"))
    .then(take("work5")).then(take("received")).then(take("work5")).then(take("retry"))
    .then(take("work5")).then(take("work5")).then(take("work5")).then(take("medium")).then(take("sent"))
  run newMemberReplayTest = init.then(take("work5")).then(take("membership")).expect(state.measured and state.gap == 0)
    .then(take("work5")).then(take("sleep")).then(take("work5")).then(take("work5"))
    .then(take("xhigh")).expect(state.count == 0 and state.gap == 15)
    .then(take("compact")).then(take("membership")).expect(state.baseline and not(state.measured))
    .then(take("usage400")).expect(state.measured and not(state.pending))
  run usageReplayTest = init.then(take("usage400")).then(take("usage600")).then(take("work5"))
    .then(take("work5")).then(take("max")).then(take("work5")).then(take("max"))
    .then(take("usage850")).then(take("membership")).then(take("work5")).then(take("work5"))
    .then(take("work5")).then(take("high")).then(take("usage850")).then(take("high"))
    .then(take("compact")).then(take("usage400")).then(take("duplicateCompact")).then(take("usage600"))
    .then(take("sent")).then(take("session"))
  run shorterReplayTest = init.then(take("usage600")).then(take("usage400"))
    .then(take("work5")).then(take("work5")).then(take("work5")).then(take("max"))
    .then(take("membership")).then(take("work5")).then(take("work5")).then(take("work5")).then(take("low"))
    .then(take("usage600")).then(take("work5")).then(take("work5")).then(take("work5")).then(take("max"))
    .then(take("compact")).then(take("usageBelow")).then(take("usage400"))
    .then(take("work5")).then(take("work5")).then(take("work5")).then(take("max"))
}
