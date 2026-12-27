

module roomAgyProvider {


  type Proof = { work: bool, text: bool }
  pure val empty: Proof = { work: false, text: false }
  pure val workOnly: Proof = { work: true, text: false }
  pure val answer: Proof = { work: true, text: true }
  pure def merge(a: Proof, b: Proof): Proof = { work: a.work or b.work, text: a.text or b.text }
  pure val updates = Set("text","tool","space","media","thought","empty","lateTool","foreign","usage")
  pure def chunk(e: str): Proof =
    if (e == "text") answer
    else if (Set("tool","space","media").contains(e)) workOnly
    else empty



  type Wire = {
    mode: str, turn: int, phase: str, attached: bool, kept: Proof, seen: Proof
  }
  pure def open(mode: str): Wire = {
    mode: mode, turn: 0, phase: "idle", attached: true, kept: empty, seen: empty
  }
  pure val direct = open("direct")
  pure val holder = open("holder")
  pure val wireEvents = updates.union(Set("prompt","detach","attach","progress","oldProgress","end","drain"))


  pure def receive(s: Wire, id: int, p: Proof): Wire =
    if (s.attached and s.turn == id and Set("active","sealed").contains(s.phase))
      { ...s, seen: merge(s.seen,p) }
    else s
  pure def advance(s: Wire, e: str): Wire = {
    val held = s.mode == "holder"
    val active = s.phase == "active"
    if (e == "prompt" and s.attached and s.turn < 2 and Set("idle","done").contains(s.phase))
      { ...s, phase: "active", turn: s.turn+1, kept: empty, seen: empty }
    else if (active and updates.contains(e)) {
      val combined = merge(s.kept,chunk(e))
      { ...s, kept: combined, seen: if (held) s.seen else combined }
    }
    else if (active and e == "end") { ...s, phase: if (held) "sealed" else "done" }
    else if (not(held) or s.phase == "done") s
    else if (e == "detach") { ...s, attached: false, seen: empty }
    else if (e == "attach" and not(s.attached))
      { ...s, attached: true, seen: if (active) s.kept else empty }
    else if (e == "oldProgress") receive(s,s.turn-1,answer)
    else if (e == "progress" and active) receive(s,s.turn,s.kept)
    else if (e == "drain" and s.attached and s.phase == "sealed")
      { ...receive(s,s.turn,s.kept), phase: "done" }
    else s
  }
  pure def feed(s: Wire, es: List[str]): Wire = es.foldl(s,(a,e) => advance(a,e))



  type Scope = { member: int, sid: int, generation: int, boundary: int, provider: int }
  pure val original: Scope = { member: 1, sid: 1, generation: 1, boundary: 1, provider: 1 }
  pure val changes = Set("replace","newSid","reopen","disableEnable","provider")
  pure def changed(s: Scope, e: str): Scope =
    if (e == "replace") { ...s, member: s.member+1 }
    else if (e == "newSid") { ...s, sid: s.sid+1 }
    else if (e == "reopen") { ...s, generation: s.generation+1 }
    else if (e == "disableEnable") { ...s, boundary: s.boundary+1 }
    else if (e == "provider") { ...s, provider: s.provider+1 }
    else s


  pure def sameReview(a: Scope, b: Scope): bool =
    a.member == b.member and a.sid == b.sid and a.boundary == b.boundary



  type View = { kind: str, turn: int }
  pure val silent: View = { kind: "", turn: 0 }
  type Room = {
    current: Scope, issued: Scope, turn: int, prompt: str, review: int,
    stale: bool, signal: View, pending: Wire
  }
  pure val ready: Room = {
    current: original, issued: original, turn: 0, prompt: "", review: 0, stale: false, signal: silent, pending: holder
  }
  pure val starts = Set("work","review","notice","compact")
  pure val excluded = Set("expired","evidence","offline","paused","revoked")
  pure val providerErrors = Set("rpc503","partial503","verified503","log503")
  pure val ordinary = Set("reply","toolOnly","noOutput","legacy","log503")
  pure val otherStops = Set("cancelled","refusal","maxTokens","maxRequests","unknown","notSent","notProcessed")
  pure val results = providerErrors.union(otherStops).union(ordinary)
  pure val handoff = Set("detach","text","tool","end","attach","drain")
  pure val roomEvents = changes.union(excluded).union(starts).union(results).union(handoff).union(Set("oldReceipt","submitted","restart"))



  pure def begin(s: Room, e: str): Room =
    if (s.prompt != "" or (e == "review" and s.review == 0)) s
    else { ...s, prompt: if (e == "work" and s.review > 0) "mixed" else e, issued: s.current,
      turn: s.turn+1, stale: false, pending: advance(holder,"prompt") }


  pure def receipt(e: str): Proof =
    if (Set("reply","partial503","log503","cancelled","refusal","maxTokens","maxRequests","unknown").contains(e)) answer
    else if (Set("toolOnly","legacy").contains(e)) workOnly
    else empty
  pure def settle(s: Room, id: int, e: str, proof: Proof): Room = {
    val eligible = s.current == s.issued and not(s.stale) and Set("work","mixed","review").contains(s.prompt)
    val hasReview = s.prompt == "mixed" or s.prompt == "review"
    val done = { ...s, prompt: "", review: if (hasReview) 0 else s.review }
    if (s.prompt == "" or id != s.turn) s
    else if (not(eligible)) done
    else if (providerErrors.contains(e)) { ...done, signal: { kind: "failure", turn: id },
      review: if (hasReview or proof.work or e == "verified503") id else 0 }
    else if (e == "notSent" or e == "notProcessed") { ...done, review: s.review }
    else if (ordinary.contains(e) and proof.text) { ...done, signal: { kind: "output", turn: id } }
    else done
  }
  pure def applyRoom(prior: Room, e: str): Room = {
    val s = { ...prior, signal: silent }
    if (changes.contains(e)) {
      val scope = changed(s.current,e)
      { ...s, current: scope, review: if (sameReview(s.current,scope)) s.review else 0 }
    }
    else if (excluded.contains(e) and s.prompt != "") { ...s, stale: true }
    else if (starts.contains(e)) begin(s,e)


    else if (s.prompt != "" and handoff.contains(e)) {
      val w = advance(s.pending,e)
      val t = { ...s, pending: w }
      if (e == "drain" and w.phase == "done") settle(t,s.turn,"reply",w.seen)
      else t
    }
    else if (results.contains(e) and s.pending.attached and s.pending.phase == "active") settle(s,s.turn,e,receipt(e))
    else if (e == "oldReceipt") settle(s,s.turn-1,"reply",answer)
    else s
  }
  pure def path(s: Room, es: List[str]): Room = es.foldl(s,(a,e) => applyRoom(a,e))




  pure def project(w: Wire, r: Room): View = {
    val p = if (w.phase == "done") w.seen else w.kept
    if (w.mode == "room") r.signal
    else { kind: if (p.text) "text" else if (p.work) "work" else "", turn: w.turn }
  }
  var wire: Wire
  var room: Room
  var state: View
  var event: str
  action init(mode: str): bool = all {
    wire' = open(mode), room' = ready, state' = silent, event' = mode
  }
  action take(e: str): bool = {
    val business = wire.mode == "room"
    val w = if (business) wire else advance(wire,e)
    val r = if (business) applyRoom(room,e) else room
    all {
      (if (business) roomEvents.contains(e) else wireEvents.contains(e)),
      wire' = w, room' = r, state' = project(w,r), event' = e
    }
  }
  action step = {
    nondet e = (if (wire.mode == "room") roomEvents else wireEvents).oneOf()
    take(e)
  }


  pure def legal(s: Wire, e: str): bool = {
    val t = advance(s,e)
    and {
      t.kept.text implies t.kept.work,
      merge(t.kept,t.seen) == t.kept,
      (t.phase == "done") implies t.seen == t.kept,
      (s.turn < t.turn) implies (e == "prompt" and t.kept == empty and t.seen == empty),
      (s.turn == t.turn) implies merge(t.kept,s.kept) == t.kept,
      (t.kept.text and not(s.kept.text)) implies (s.phase == "active" and e == "text"),
      (s.phase == "active" and e == "text") implies t.kept == answer,
      (s.phase != "active" and updates.contains(e)) implies t == s,
      Set("oldProgress","foreign","lateTool","empty","thought","usage").contains(e) implies t == s,
      (s.phase == "active" and not(s.attached) and e == "attach") implies t.seen == s.kept,
      (s.phase == "sealed" and e == "attach" and not(s.attached)) implies t.seen == empty,
    }
  }
  pure val closure = 1.to(14).fold({seen:Set(direct,holder),fresh:Set(direct,holder)},(xs,_) => {
    val reached = xs.fresh.map(s => wireEvents.map(e => advance(s,e))).flatten().exclude(xs.seen)
    {seen:xs.seen.union(reached),fresh:reached}
  })
  run wireSafetyTest = init("holder").expect(closure.fresh.size() == 0 and
    closure.seen.forall(s => wireEvents.forall(e => legal(s,e))))
  run handoffTest = init("holder").expect(closure.seen.forall(s => {
    val t = feed(s,["detach","attach","end","detach","attach","drain"])
    (s.phase != "idle") implies (t.phase == "done" and t.turn == s.turn and t.seen == s.kept)
  }))

  pure val sent = applyRoom(ready,"work")
  pure val interrupted = applyRoom(sent,"partial503")
  pure val checking = applyRoom(interrupted,"review")
  pure val mixed = applyRoom(interrupted,"work")
  pure val activePrompts = Set(sent,checking,mixed)

  run joinedTest = init("direct").expect(closure.seen.forall(s =>
    (s.phase == "done") implies activePrompts.forall(p => {
      val result = settle(p,p.turn,"reply",s.seen)
      val expected = if (s.kept.text) { kind: "output", turn: p.turn } else silent
      result.signal == expected
    })))
  run settlementTest = init("room").expect(activePrompts.forall(p => results.forall(e => {
    val r = applyRoom(p,e)
    and {
      r.prompt == "",
      (r.signal.kind == "failure") == providerErrors.contains(e),
      (r.signal.kind == "output") == (e == "reply"),
      (r.signal != silent) implies (r.signal.turn == p.turn and r.signal.turn > p.review),
      results.forall(late => applyRoom(r,late).signal == silent),
      path(p,["submitted","oldReceipt","restart",e]) == r,
    }
  })))
  run scopeTest = init("room").expect(changes.union(excluded).forall(change => activePrompts.forall(p =>
    results.forall(e => path(p,[change,"restart",e]).signal == silent))))
  run nonWorkTest = init("room").expect(Set("compact","notice").forall(kind =>
    results.forall(e => path(ready,[kind,e]).signal == silent)))
  run reviewTest = init("room").expect(and {
    applyRoom(applyRoom(sent,"rpc503"),"review").prompt == "",
    applyRoom(applyRoom(sent,"verified503"),"review").prompt == "review",
    checking.prompt == "review" and mixed.prompt == "mixed",
    path(checking,["notSent","review","reply"]).signal == {kind:"output",turn:3},
    path(mixed,["rpc503","review","reply"]).signal == {kind:"output",turn:3},
    path(checking,["reply","review"]).prompt == "",
    Set("replace","newSid","disableEnable").forall(e => path(interrupted,[e,"review"]).prompt == ""),
    Set("reopen","provider").forall(e => {
      val again = path(interrupted,[e,"review","reply"])
      again.signal == {kind:"output",turn:2} and again.issued == again.current and again.issued != interrupted.issued
    }),
  })
  run reattachTest = init("room").expect(activePrompts.forall(p => {
    val resumed = path(p,["detach","text","end","attach"])
    and {
      resumed.signal == silent and resumed.pending.phase == "sealed" and resumed.pending.seen == empty,
      applyRoom(resumed,"drain").signal == {kind:"output",turn:p.turn},
      path(resumed,["drain","drain"]).signal == silent,
      path(p,["detach","tool","end","attach","drain"]).signal == silent,
      changes.union(excluded).forall(e => path(resumed,[e,"drain"]).signal == silent),
    }
  }))


  run wireDirectReplayTest = init("direct").then(take("text")).then(take("prompt"))
    .then(take("foreign")).then(take("thought")).then(take("empty")).then(take("usage"))
    .then(take("lateTool")).then(take("space")).then(take("media")).then(take("tool"))
    .then(take("end")).then(take("text")).expect(state.kind == "work")
    .then(take("prompt")).then(take("text")).then(take("tool")).then(take("thought"))
    .then(take("end")).expect(state == {kind:"text",turn:2})
  run wireInFlightReplayTest = init("holder").then(take("prompt")).then(take("text"))
    .then(take("thought")).then(take("detach")).then(take("attach")).then(take("tool"))
    .then(take("end")).then(take("drain")).expect(state.kind == "text")
  run wireTerminalReplayTest = init("holder").then(take("prompt")).then(take("detach"))
    .then(take("text")).then(take("thought")).then(take("end"))
    .then(take("attach")).then(take("drain")).expect(state.kind == "text")
    .then(take("prompt")).then(take("tool")).then(take("end")).then(take("text"))
    .then(take("drain")).expect(state == {kind:"work",turn:2})

  run roomReviewReplayTest = init("room").then(take("work")).then(take("partial503"))
    .then(take("review")).then(take("rpc503")).then(take("review")).then(take("reply"))
    .expect(state == {kind:"output",turn:3})
  run roomMixedReplayTest = init("room").then(take("work")).then(take("log503"))
    .expect(state == {kind:"failure",turn:1}).then(take("work")).then(take("reply"))
    .expect(state == {kind:"output",turn:2})
  run roomWorkReplayTest = init("room").then(take("work")).then(take("rpc503"))
    .then(take("work")).then(take("toolOnly")).then(take("work")).then(take("legacy"))
    .then(take("work")).then(take("noOutput")).then(take("work")).then(take("reply"))
    .expect(state == {kind:"output",turn:5})
  run roomInterruptedReplayTest = init("room").then(take("work")).then(take("rpc503"))
    .then(take("work")).then(take("cancelled")).then(take("work")).then(take("maxTokens"))
    .then(take("work")).then(take("maxRequests")).then(take("work")).then(take("refusal"))
    .expect(state == silent)
  run roomBoundaryReplayTest = init("room").then(take("work")).then(take("rpc503"))
    .then(take("work")).then(take("disableEnable")).then(take("reply")).expect(state == silent)
  run roomSessionReplayTest = init("room").then(take("work")).then(take("partial503"))
    .then(take("review")).then(take("newSid")).then(take("reply")).expect(state == silent)
  run roomReopenReplayTest = init("room").then(take("work")).then(take("partial503"))
    .then(take("reopen")).then(take("review")).then(take("reply")).expect(state == {kind:"output",turn:2})
  run roomProviderReplayTest = init("room").then(take("work")).then(take("partial503"))
    .then(take("provider")).then(take("review")).then(take("reply")).expect(state == {kind:"output",turn:2})
  run roomReattachReplayTest = init("room").then(take("work")).then(take("detach"))
    .then(take("text")).then(take("end")).then(take("attach")).expect(state == silent)
    .then(take("drain")).expect(state == {kind:"output",turn:1})
}
