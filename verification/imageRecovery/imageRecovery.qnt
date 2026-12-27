module imageRecovery {



  type Receipt = { route: str, pixels: str, continuation: str, turn: str, paused: bool, claimed: bool, notices: int, logs: str }
  pure val initial = { route: "current", pixels: "none", continuation: "none", turn: "observing", paused: false, claimed: false, notices: 0, logs: "fresh" }
  pure val imageErrors = Set("badRequest","unsupported")
  pure val exposure = Set("injected","mcp")

  pure val reads = Set("readFailure","readRefusal")
  pure val receipts = reads.union(Set("injected"))
  pure val lateLogs = Set("pausedLog","archivedLog")
  pure def watching(s: Receipt): bool =
    s.route == "current" and s.turn == "failed" and exposure.contains(s.pixels) and s.logs != "expired"

  pure val ignored = Set("retrying","wrongTurn","foreignScope","references","disconnected","preSubmit")


  pure val admitted = Set("admit","uncertain")
  pure val events = imageErrors.union(exposure).union(ignored).union(admitted).union(reads).union(lateLogs)
    .union(Set("generic","mixedScope","next","restart","reconnect","newSession","submit","cancel","silence"))
  pure def observe(s: Receipt, e: str): Receipt = {
    if (s.route == "other") s
    else if (e == "newSession") { ...s, route: "other", turn: "retired", paused: false }
    else if (e == "next") { ...s, turn: "retired" }
    else if (s.turn == "retired") s
    else if (e == "reconnect") { ...s, route: "rebound", turn: "observing" }

    else if (e == "restart") { ...s, turn: "observing" }


    else if (receipts.contains(e)) {
      val confirmed = s.route == "current" and (e == "injected" or s.continuation != "none")
      val pixels = if (confirmed and s.pixels == "none") "injected" else s.pixels
      val turn = if (e == "injected") s.turn else if (e == "readRefusal" or s.paused or s.turn == "refused") "refused" else "failed"
      { ...s, pixels: pixels, continuation: if (confirmed) "none" else s.continuation, turn: turn,
        paused: s.paused or (s.route == "current" and turn == "refused" and exposure.contains(pixels)) }
    }
    else if (e == "submit" and s.route == "current" and s.pixels == "none" and s.continuation == "none" and s.turn == "observing")
      { ...s, continuation: "submitted" }
    else if (e == "cancel" and s.continuation == "submitted") { ...s, continuation: "cancelled" }

    else if (e == "silence" and s.logs == "pending") { ...s, logs: "expired" }
    else if (lateLogs.contains(e) and watching(s)) { ...s, paused: true, turn: "refused" }

    else if (e == "mixedScope" and s.route == "current" and not(s.paused) and exposure.contains(s.pixels)) { ...s, pixels: "ambiguous" }
    else if (e == "mcp" and s.route == "current" and s.pixels == "none")
      { ...s, pixels: e, paused: s.turn == "refused" }

    else if (imageErrors.contains(e) and s.turn != "refused")
      { ...s, turn: "refused", paused: s.paused or (s.route == "current" and exposure.contains(s.pixels)) }
    else if (e == "generic" and s.turn == "observing") { ...s, turn: if (s.paused) "refused" else "failed" }
    else if (admitted.contains(e) and s.turn != "observing" and not(s.claimed))
      { ...s, claimed: true, notices: if (s.paused) s.notices + 1 else s.notices }
    else s
  }
  pure def advance(s: Receipt, e: str): Receipt = {
    val t = observe(s,e)
    if (t.logs == "fresh" and watching(t)) { ...t, logs: "pending" } else t
  }




  pure val cuts = Set("throughPaginated","throughLegacy","before")
  pure def retained(p: str, cut: str): { text: bool, pixels: bool } = {
    val text = p != "mcpFirst" and cut != "throughPaginated"
    { text: text, pixels: text and p == "injected" }
  }


  pure val tails = Set("none","user","native")
  pure def preservesWork(p: str, cut: str, extra: str): bool = {
    val kept = retained(p,cut)
    kept.text and not(kept.pixels) and extra == "none"
  }
  run missingProofTest = init.expect(and {
    preservesWork("mcp","before","none"),
    not(preservesWork("mcp","throughPaginated","none")),
    cuts.forall(cut => not(preservesWork("injected",cut,"none"))),
    cuts.forall(cut => not(preservesWork("mcpFirst",cut,"none"))),
    exposure.forall(p => cuts.forall(cut => not(tails.forall(extra => preservesWork(p,cut,extra))))),
  })


  pure def blocked(s: Receipt, sameModel: bool, sameProvider: bool): bool =
    s.paused and s.route != "other" and sameModel and sameProvider
  pure def legal(s: Receipt, e: str): bool = {
    val t = advance(s,e)
    val active = s.route != "other" and s.turn != "retired"
    val live = s.route == "current" and active
    val reconciled = live and receipts.contains(e) and s.continuation != "none"
    val matched = live and ((exposure.contains(e) and s.turn == "refused" and s.pixels == "none") or
      (imageErrors.contains(e) and exposure.contains(s.pixels)) or
      (e == "readRefusal" and exposure.contains(s.pixels)) or
      (reconciled and s.pixels == "none" and (e == "readRefusal" or s.turn == "refused")) or
      (lateLogs.contains(e) and watching(s)))
    val claim = active and Set("failed","refused").contains(s.turn) and admitted.contains(e) and not(s.claimed)
    and {
      (ignored.contains(e) or s.route == "other") implies t == s,
      (not(s.paused) and t.paused) == (not(s.paused) and matched),
      (s.paused and e != "newSession") implies t.paused,
      t.paused implies (t.route != "other" and exposure.contains(t.pixels) and t.turn != "failed"),
      (not(live) and e != "cancel") implies t.pixels == s.pixels,
      reconciled implies (t.continuation == "none" and t.pixels != "none"),
      (s.continuation == "cancelled" and not(reconciled)) implies t.continuation == "cancelled",
      (active and e == "silence" and s.logs == "pending") implies t.logs == "expired",
      (s.logs == "expired") implies (t.logs == "expired" and (lateLogs.contains(e) implies t == s)),
      (active and (s.paused or s.turn == "refused") and reads.contains(e)) implies t.turn == "refused",
      blocked(t,true,true) == t.paused,
      not(blocked(t,false,true) or blocked(t,true,false)),
      t.claimed == (s.claimed or claim),
      (t.notices > s.notices) == (claim and s.paused and s.turn == "refused"),
      t.notices >= s.notices and t.notices <= 1,
    }
  }
  pure def extend(xs: Set[Receipt]): Set[Receipt] = xs.union(xs.map(s => events.map(e => advance(s,e))).flatten())
  pure val reachable = 1.to(12).fold(Set(initial),(xs,_) => extend(xs))
  var state: Receipt
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable) == reachable and
    reachable.forall(s => events.forall(e => legal(s,e))) and
    events.exclude(ignored).forall(e => reachable.exists(s => advance(s,e) != s)) and
    exposure.forall(p => reachable.exists(s => s.pixels == p and s.paused and s.notices == 1)))
  run isolatedReplayTest = init.then(take("mcp")).then(take("retrying")).then(take("badRequest"))
    .then(take("admit")).then(take("restart")).then(take("generic")).then(take("admit")).then(take("reconnect"))
    .then(take("readFailure")).then(take("admit")).then(take("newSession"))
  run reboundReplayTest = init.then(take("mcp")).then(take("badRequest")).then(take("reconnect"))
    .then(take("readRefusal")).then(take("uncertain")).then(take("restart")).then(take("readFailure")).then(take("admit"))
  run cancelledReplayTest = init.then(take("submit")).then(take("cancel")).then(take("restart"))
    .then(take("readRefusal")).then(take("admit")).then(take("reconnect")).then(take("readRefusal")).then(take("admit"))
  run startupReplayTest = init.then(take("submit")).then(take("restart")).then(take("readFailure"))
    .then(take("badRequest")).then(take("admit"))
  run pausedReplayTest = init.then(take("mcp")).then(take("generic")).then(take("pausedLog"))
  run archivedReplayTest = init.then(take("mcp")).then(take("generic")).then(take("archivedLog"))
  run boundedReplayTest = init.then(take("mcp")).then(take("generic")).then(take("readFailure")).then(take("restart"))
    .then(take("readFailure")).then(take("silence")).then(take("pausedLog")).then(take("readRefusal"))
  run receiptAfterErrorReplayTest = init.then(take("submit")).then(take("cancel")).then(take("badRequest"))
    .then(take("readFailure")).then(take("readRefusal")).then(take("admit"))
  run receiptAfterFailureReplayTest = init.then(take("submit")).then(take("cancel")).then(take("generic"))
    .then(take("injected")).then(take("readRefusal")).then(take("admit"))
  run cancelledRefusalReplayTest = init.then(take("submit")).then(take("cancel")).then(take("badRequest"))
    .then(take("readRefusal")).then(take("admit"))
  run mixedReceiptReplayTest = init.then(take("submit")).then(take("mcp")).then(take("mixedScope"))
    .then(take("readRefusal")).then(take("admit"))
  run laterReadReplayTest = init.then(take("mcp")).then(take("generic")).then(take("readRefusal")).then(take("admit"))
  run genericCreditReplayTest = init.then(take("mcp")).then(take("generic")).then(take("uncertain"))
    .then(take("reconnect")).then(take("readFailure")).then(take("admit"))
  run lateReceiptReplayTest = init.then(take("unsupported")).then(take("generic")).then(take("injected")).then(take("unsupported"))
    .then(take("preSubmit")).then(take("uncertain")).then(take("admit")).then(take("next"))
  run generationReplayTest = init.then(take("injected")).then(take("wrongTurn")).then(take("reconnect"))
    .then(take("readRefusal")).then(take("admit"))
  run unrelatedReplayTest = init.then(take("foreignScope")).then(take("references")).then(take("disconnected")).then(take("badRequest"))
    .then(take("admit")).then(take("next")).then(take("admit"))
  run lateCauseReplayTest = init.then(take("mcp")).then(take("generic")).then(take("unsupported"))
    .then(take("admit")).then(take("generic")).then(take("restart")).then(take("admit"))
  run alreadyClaimedReplayTest = init.then(take("injected")).then(take("generic")).then(take("uncertain"))
    .then(take("badRequest")).then(take("restart")).then(take("generic")).then(take("admit"))
  run earlyNoticeReplayTest = init.then(take("badRequest")).then(take("admit")).then(take("mcp"))
    .then(take("admit")).then(take("reconnect"))
  run unverifiedReplayTest = init.then(take("badRequest")).then(take("restart")).then(take("injected"))
    .then(take("admit")).then(take("unsupported")).then(take("admit"))
  run ambiguousReplayTest = init.then(take("injected")).then(take("mixedScope")).then(take("badRequest"))
    .then(take("mcp")).then(take("admit"))
  run retiredReplayTest = init.then(take("mcp")).then(take("next")).then(take("badRequest")).then(take("admit"))
  run unknownReplayTest = init.then(take("mcp")).then(take("silence")).then(take("generic")).then(take("admit"))
}
