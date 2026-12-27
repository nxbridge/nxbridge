

module deliveryBatch {
  pure val channels = Set("codex","hook","claude","legacy","agy")
  pure val routes = Set("active","rebound","rotated","rejoined")
  pure val wrong = Set("wrongMember","wrongSession","wrongHost","wrongToken","wrongAnchor","wrongKind")
  pure val malformed = Set("partial","reverse","duplicate","ambiguous","tooShort")
  pure val receipts = wrong.union(malformed).union(Set("full","short","tail","wrongEpoch","wrongBinding"))
  type Frame = { member: str, session: str, host: str, kind: str, token: str, anchor: str,
    epoch: str, binding: str, item: str, ids: List[str] }
  pure def host(c: str): str = if (c == "hook") "codex" else if (c == "legacy") "claude" else c
  pure def frame(c: str, e: str): Frame = {
    member: if (e == "wrongMember") "M2" else "M",
    session: if (e == "wrongSession") "S2" else "S",
    host: if (e == "wrongHost") "foreign" else host(c),
    kind: if (e == "wrongKind") "other" else c,
    token: if (e == "wrongToken") "T" else "T1",
    anchor: if (e == "wrongAnchor") "B" else "A",
    epoch: if (e == "wrongEpoch") "E2" else "E",
    binding: if (e == "wrongBinding") "L2" else "L",
    item: if (e == "tail") "B" else "A",
    ids: if (e == "partial") ["A"] else if (e == "reverse") ["B","A"]
      else if (e == "duplicate") ["common","common"] else if (e == "ambiguous") ["common","B"]
      else if (e == "tooShort") ["tiny","B"] else if (e == "short") ["a","b"] else ["A","B"]
  }

  pure def matches(id: str): Set[str] =
    if (id == "common") Set("A","B") else if (id == "tiny") Set()
    else if (id == "a") Set("A") else if (id == "b") Set("B") else Set(id)
  pure def ordered(ids: List[str]): bool = ids.length() == 2 and
    matches(ids[0]) == Set("A") and matches(ids[1]) == Set("B")
  pure def scope(c: str, route: str, durable: bool, f: Frame): str = {
    val current = route == "active" and f.epoch == "E" and f.binding == "L"

    if (f.member != "M" or route == "rejoined" or f.session != "S" or f.host != host(c)
        or f.kind != c or f.token != "T1" or f.anchor != "A") "none"
    else if ((not(durable) or f.host == "claude") and not(current)) "none"
    else if (c == "codex") f.item
    else if (f.item != f.anchor) "none"
    else if (c == "hook") (if (f.ids == ["A","B"]) "both" else "none")
    else if (ordered(f.ids)) "both"
    else if (c == "legacy") "A" else "none"
  }
  pure def policy(c: str, route: str, durable: bool, e: str): bool = {
    val hit = scope(c,route,durable,frame(c,e))
    val history = durable and Set("codex","hook","agy").contains(c)
    val stale = if (history) route == "rejoined"
      else route != "active" or Set("wrongEpoch","wrongBinding").contains(e)
    if (wrong.contains(e) or stale) hit == "none"
    else if (c == "codex") hit == (if (e == "tail") "B" else "A")
    else if (e == "tail") hit == "none"
    else if (malformed.contains(e)) hit == (if (c == "legacy") "A" else "none")
    else if (c == "hook" and e == "short") hit == "none"
    else hit == "both"
  }



  type Ledger = { first: str, second: str, other: str, token: str, attempt: int }
  pure val initial = { first: "sending", second: "sending", other: "accepted", token: "T1", attempt: 1 }
  pure val effects = Set("none","A","B","both","claimOther","readOther","readFirst","lost",
    "cancel","unsent","expire","retrySame","retryTail","fresh","queueSecond")
  pure def lost(phase: str): str = if (phase == "sending") "unknown" else phase
  pure def rollback(phase: str): str = if (phase == "sending") "accepted" else phase
  pure def settle(s: Ledger, e: str): Ledger = {
    if (e == "claimOther" and s.other == "accepted") s.with("other","sending")
    else if (e == "readOther") s.with("other","contextObserved")
    else if (e == "readFirst") s.with("first","contextObserved")
    else if (e == "lost") { ...s, first: lost(s.first), second: lost(s.second) }
    else if (e == "queueSecond" and s.token == "T1" and s.second == "sending") s.with("second","runtimeQueued")

    else if (Set("cancel","unsent").contains(e) and s.token == "T1" and s.second == "runtimeQueued")
      s.with("first",lost(s.first))

    else if (Set("cancel","unsent").contains(e) and s.token == "T1" and s.first != "unknown" and s.second != "unknown")
      { ...s, first: rollback(s.first), second: rollback(s.second), token: "none",
        attempt: if (e == "cancel" and s.second == "sending") 0 else 1 }
    else if (e == "expire" and s.second == "accepted") s.with("second","expired")
    else if (e == "retrySame" and s.first == "accepted" and s.second == "accepted")
      { ...s, first: "sending", second: "sending", token: "T2A", attempt: s.attempt + 1 }
    else if (e == "retryTail" and s.first == "contextObserved" and s.second == "accepted")
      { ...s, second: "sending", token: "T2B", attempt: s.attempt + 1 }
    else if (e == "fresh" and Set("T2A","T2B").contains(s.token))
      { ...s, first: "contextObserved", second: "contextObserved" }
    else if (s.token == "T1") { ...s,
      first: if (e == "A" or e == "both") "contextObserved" else s.first,
      second: if ((e == "B" or e == "both") and s.attempt == 1) "contextObserved" else s.second }
    else s
  }
  pure def legal(s: Ledger, e: str): bool = {
    val t = settle(s,e)
    all {
      (e == "none") implies t == s,
      (s.token != "T1" and Set("A","B","both","unsent","cancel").contains(e)) implies t == s,
      (s.token == "T1" and Set("A","both").contains(e)) implies t.first == "contextObserved",
      (s.token == "T1" and Set("B","both").contains(e)) implies t.second == "contextObserved",
      (e == "A") implies t.second == s.second,
      (e == "B") implies t.first == s.first,
      (s.first == "contextObserved") implies t.first == s.first,
      Set("contextObserved","expired").contains(s.second) implies t.second == s.second,
      (s.first == "unknown") implies Set("unknown","contextObserved").contains(t.first),
      (s.second == "unknown") implies Set("unknown","contextObserved").contains(t.second),
      (s.first == "accepted" or s.second == "accepted") implies s.token == "none",
      (s.token == "T1" and t.token != "T1") implies (t.token == "none" and Set("cancel","unsent").contains(e)
        and s.first != "unknown" and not(Set("unknown","runtimeQueued").contains(s.second))),
      (s.second == "runtimeQueued") implies (t.token == "T1" and Set("runtimeQueued","contextObserved").contains(t.second)),
      (s.token == "T2B") implies s.first == "contextObserved",
      (s.token == "T2A" or s.token == "T2B") implies
        (s.token == t.token and settle(s,"fresh").second == "contextObserved"),
      (t.other != s.other) implies Set("claimOther","readOther").contains(e),
      (s.other == "accepted") implies settle(s,"claimOther").other == "sending",
      settle(s,"readOther").other == "contextObserved",
    }
  }
  pure def extend(xs: Set[Ledger]): Set[Ledger] = xs.union(xs.map(s => effects.map(e => settle(s,e))).flatten())
  pure val reachable = 1.to(8).fold(Set(initial),(xs,_) => extend(xs))
  type Batch = { channel: str, route: str, ledger: Ledger }
  pure def advance(s: Batch, e: str): Batch = {
    if (s.route == "rejoined" and not(Set("claimOther","readOther").contains(e))) s
    else if (e == "rotate") s.with("route","rotated")
    else if (e == "rebind") s.with("route","rebound")
    else if (e == "rejoin") { ...s, route: "rejoined", ledger: settle(s.ledger,"lost") }
    else {
      val history = Set("history","historyTail").contains(e) or s.channel == "agy"
      val input = if (e == "historyTail") "tail" else if (e == "history") "full" else e
      val effect = if (receipts.contains(input)) scope(s.channel,s.route,history,frame(s.channel,input)) else input
      s.with("ledger",settle(s.ledger,effect))
    }
  }
  var state: Batch
  var event: str
  action init(c: str): bool = all {
    state' = { channel: c, route: "active", ledger: if (c == "hook") settle(initial,"lost") else initial },
    event' = "init"
  }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  run policyTest = init("codex").expect(channels.forall(c => routes.forall(r =>
    Set(true,false).forall(h => receipts.forall(e => policy(c,r,h,e))))))
  run closureTest = init("codex").expect(extend(reachable) == reachable and
    reachable.forall(s => effects.forall(e => legal(s,e))) and
    reachable.exists(s => s.token == "T2B" and s.attempt == 1 and s.second == "unknown") and
    reachable.exists(s => s.token == "none" and s.attempt == 1 and s.second == "expired") and
    reachable.exists(s => s.first == "unknown" and s.other == "contextObserved" and s.second == "contextObserved"))
  run singleReplayTest = init("codex").then(take("wrongHost")).then(take("wrongMember")).then(take("wrongSession"))
    .then(take("wrongToken")).then(take("wrongAnchor")).then(take("wrongEpoch")).then(take("wrongBinding"))
    .then(take("claimOther")).then(take("tail")).then(take("lost")).then(take("readOther"))
    .then(take("rotate")).then(take("full")).then(take("history"))
  run hookReplayTest = init("hook").then(take("wrongKind")).then(take("short")).then(take("reverse"))
    .then(take("rebind")).then(take("full")).then(take("history"))
  run orderedReplayTest = init("claude").then(take("partial")).then(take("reverse")).then(take("duplicate"))
    .then(take("ambiguous")).then(take("tooShort")).then(take("short"))
  run legacyReplayTest = init("legacy").then(take("partial")).then(take("reverse")).then(take("full"))
  run claudeBindingReplayTest = init("claude").then(take("rebind")).then(take("full")).then(take("history"))
  run agyReplayTest = init("agy").then(take("lost")).then(take("rotate")).then(take("wrongKind"))
    .then(take("duplicate")).then(take("ambiguous")).then(take("short"))
  run rejoinReplayTest = init("codex").then(take("rejoin")).then(take("full")).then(take("historyTail"))
  run cancelReplayTest = init("codex").then(take("claimOther")).then(take("cancel")).then(take("readFirst"))
    .then(take("retryTail")).then(take("tail")).then(take("lost")).then(take("historyTail")).then(take("fresh"))
  run partialReadReplayTest = init("codex").then(take("readFirst")).then(take("cancel")).then(take("retryTail"))
    .then(take("historyTail")).then(take("fresh"))
  run pendingReplayTest = init("claude").then(take("queueSecond")).then(take("unsent")).then(take("full"))
  run retryReplayTest = init("claude").then(take("unsent")).then(take("retrySame")).then(take("unsent"))
    .then(take("full")).then(take("fresh"))
  run expiredReplayTest = init("claude").then(take("unsent")).then(take("expire")).then(take("full"))
}
