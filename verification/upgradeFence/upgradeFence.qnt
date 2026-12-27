


module upgradeFence {
  type Fence = { phase: str, left: int, a: bool, b: bool, other: bool, sealing: bool }
  pure val initial = { phase: "fresh", left: 0, a: false, b: false, other: false, sealing: false }
  pure val events = Set("seal","abort","tick","poll","work","settle","workB","settleB","receipt","rpc","reply","cancel","replace","commit","defer","unreadable")
  pure def held(s: Fence): bool = s.left > 0
  pure def busy(s: Fence): bool = s.a or s.b or s.other

  pure def probe(s:Fence,expired:bool):(Fence,bool) = (s,held(s) and not(expired))
  pure def canPrepare(s:Fence):bool = s.phase=="fresh" or held(s) or not(busy(s))
  pure def finished(s: Fence): Fence = s.with("phase","sealed").with("left",0).with("sealing",false)
  pure def order(p: str): int =
    if (p == "fresh") 0 else if (p == "first") 1 else if (p == "released") 2
    else if (p == "waiting") 3 else if (p == "last") 4 else if (p == "done") 5 else 6
  pure def advance(s: Fence, e: str): Fence = {
    if (s.phase == "sealed") s
    else if (e == "replace") initial.with("a",s.a).with("b",s.b).with("other",s.other)
    else if (e == "cancel") s.with("phase","ended").with("left",0).with("sealing",false)

    else if (e == "unreadable") s.with("sealing",false)
    else if (e == "defer" and held(s)) s.with("phase",if (s.phase=="last") "done" else "released").with("left",0).with("sealing",false)
    else if (e == "work" and not(held(s)) and not(s.sealing)) s.with("a",true)
    else if (e == "workB" and not(held(s)) and not(s.sealing)) s.with("b",true)

    else if (e == "receipt") s.with("b",true)
    else if (e == "rpc") s.with("other",true)
    else if (e == "reply") s.with("other",false)
    else if (e == "settle") s.with("a",false)
    else if (e == "settleB") s.with("b",false)
    else if (e == "abort" and s.phase == "last") s.with("phase","done").with("left",0).with("sealing",false)
    else if (e == "abort") s.with("sealing",false)
    else if (e == "tick" and s.left > 1) s.with("left",s.left-1)
    else if (e == "tick" and s.left == 1)
      s.with("phase",if (s.phase == "last") "done" else if (busy(s)) "waiting" else "released")
        .with("left",0).with("sealing",false)
    else if (e == "commit" and s.sealing and not(busy(s))) finished(s)
    else if (e == "seal" and s.phase == "fresh")
      s.with("phase","first").with("left",2).with("sealing",true)
    else if (Set("seal","poll").contains(e) and s.phase == "waiting" and not(busy(s)))
      s.with("phase","last").with("left",2).with("sealing",e == "seal")
    else if (e=="poll" and s.phase == "released" and busy(s))
      s.with("phase","waiting")
    else if (e == "seal" and held(s)) s.with("sealing",true)

    else if (e == "seal" and s.phase!="ended" and not(busy(s))) finished(s)
    else s
  }
  pure def legal(s: Fence, e: str): bool = {
    val t = advance(s,e)
    all {
      held(s) == Set("first","last").contains(s.phase),
      probe(s,true)==(s,false) and probe(s,false)==(s,held(s)),
      (not(canPrepare(s))) implies advance(s,"seal")==s,
      s.sealing implies held(s),
      s.left >= 0 and s.left <= 2,
      (e != "replace") implies order(t.phase) >= order(s.phase),
      (e == "abort" and s.phase != "last") implies t == s.with("sealing",false),
      (e == "abort" and s.phase == "last") implies (t.phase == "done" and not(held(t)) and not(t.sealing)),
      (s.phase == "sealed") implies (not(busy(s)) and not(s.sealing) and t == s),
      (s.phase != "sealed" and t.phase == "sealed") implies
        (not(busy(s)) and ((s.sealing and e == "commit") or (not(held(s)) and e == "seal"))),
      (s.a and e != "settle") implies t.a,
      (s.b and e != "settleB") implies t.b,
      (s.other and e != "reply") implies t.other,
      (e == "rpc" and s.phase != "sealed") implies t.other,
      (e == "reply") implies not(t.other),
      (Set("work","workB").contains(e) and held(s)) implies t == s,
      (e == "work" and not(held(s)) and s.phase != "sealed") implies t.a,
      (e == "workB" and not(held(s)) and s.phase != "sealed") implies t.b,
      (e == "receipt" and s.phase != "sealed") implies t.b,
      (e == "cancel" or e == "replace") implies (not(held(t)) and not(t.sealing)),
      (e == "unreadable") implies t == s.with("sealing",false),
      (held(s) and e == "tick") implies t.left == s.left-1,
      held(s) implies t.left <= s.left,
      (s.left == 1 and e == "tick") implies (not(held(t)) and not(t.sealing)),
      (s.phase != "first" and t.phase == "first") implies (s.phase == "fresh" and e == "seal"),
      (s.phase != "last" and t.phase == "last") implies (s.phase == "waiting" and not(busy(s))),
      (s.phase=="ended" and e=="seal") implies t==s,
      (Set("done","ended").contains(s.phase) and e != "replace") implies not(held(t)),
      (not(held(s)) and busy(s) and s.phase != "fresh") implies not(held(t)),
    }
  }
  pure def extend(xs: Set[Fence]): Set[Fence] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(18).fold(Set(initial),(xs,_) => extend(xs))
  var state: Fence
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => events.forall(e => legal(s,e))) and
    events.forall(e => reachable.exists(s => advance(s,e) != s)) and
    Set("waiting","released","last","done","sealed").forall(p => reachable.exists(s => s.phase == p)))
  run preflightReplayTest = init.then(take("seal")).then(take("defer")).then(take("work")).then(take("seal"))
    .then(take("settle")).then(take("poll")).then(take("workB")).then(take("poll")).then(take("settleB")).then(take("poll"))
  run deferredReplayTest = init.then(take("seal")).then(take("defer")).then(take("work")).then(take("poll"))
    .then(take("settle")).then(take("poll")).then(take("defer")).then(take("work")).then(take("poll"))
    .then(take("settle")).then(take("poll")).then(take("seal"))
  run readErrorReplayTest = init.then(take("work")).then(take("seal")).then(take("unreadable"))
    .then(take("tick")).then(take("seal")).then(take("tick")).then(take("seal"))
    .then(take("settle")).then(take("poll")).then(take("seal")).then(take("unreadable"))
    .then(take("seal")).then(take("tick")).then(take("tick")).then(take("work")).then(take("seal"))
    .then(take("settle")).then(take("seal"))
  run longTurnReplayTest = init.then(take("work")).then(take("seal")).then(take("tick"))
    .then(take("abort")).then(take("work")).then(take("seal")).then(take("tick"))
    .then(take("workB")).then(take("settleB")).then(take("seal")).then(take("commit")).then(take("settle")).then(take("poll"))
    .then(take("seal")).then(take("tick")).then(take("abort")).then(take("tick"))
    .then(take("work")).then(take("seal")).then(take("settle")).then(take("poll"))
    .then(take("seal"))
  run cancelReplayTest = init.then(take("seal")).then(take("abort")).then(take("cancel")).then(take("seal"))
    .then(take("work")).then(take("seal")).then(take("replace")).then(take("seal"))
    .then(take("commit")).then(take("settle")).then(take("commit"))
  run idleExpiryReplayTest = init.then(take("seal")).then(take("tick")).then(take("tick"))
    .then(take("poll")).then(take("work")).then(take("poll")).then(take("settle"))
    .then(take("poll")).then(take("receipt")).then(take("seal")).then(take("commit"))
    .then(take("settleB")).then(take("commit"))
  run outstandingRpcReplayTest = init.then(take("seal")).then(take("rpc")).then(take("tick")).then(take("tick"))
    .then(take("poll")).then(take("seal")).then(take("workB")).then(take("reply")).then(take("poll"))
    .then(take("settleB")).then(take("seal")).then(take("abort")).then(take("work")).then(take("settle"))
    .then(take("poll")).then(take("rpc")).then(take("seal")).then(take("reply")).then(take("seal"))
}
