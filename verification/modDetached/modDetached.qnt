

module modDetached {

  type Book = { launch: bool, member: str, enabled: bool, lease: str, foreign: Set[str], waitAt: int,
    phase: str, age: int, quiet: int, last: int, busy: bool, proofAt: int, stops: int, retryAt: int,
    receiptAt: int, reviewAt: int, checks: int, paused: bool, handle: bool }
  pure val initial = { launch: false, member: "user", enabled: true, lease: "", foreign: Set(), waitAt: -1,
    phase: "waiting", age: 0, quiet: -1, last: -1, busy: false, proofAt: -1, stops: 0, retryAt: 0,
    receiptAt: -1, reviewAt: -1, checks: 0, paused: false, handle: false }
  pure val grants = Set("offered","observing")
  pure val identity = Set("session","binding","leave","rejoin","managed")
  pure val scopeChanges = identity.union(Set("disable","enable","adopt","takeover","windowConfirm","verified","returned","pause","resume"))
  pure val resets = Set("restart","gap","unreadable","rollback","staleSample")
  pure val delays = Map("ms299999" -> 299999,"ms5000" -> 5000,"ms1" -> 1,"ms14999" -> 14999,"ms30000" -> 30000,
    "ms119999" -> 119999)
  pure val samples = Map("poll" -> 30000,"almost" -> 29999,"tick" -> 1)
  pure val exits = Set("dead","reboot","sourceDead")
  pure val arrivals = Set("A","B")
  pure val departures = Map("exitA" -> "A","exitB" -> "B","foreignExit" -> "writer")
  pure val confirmations = Set("confirm","aiConfirm")
  pure val inert = Set("read","wrongToken","oldToken","missingToken","wrongMember","wrongSession",
    "wrongBoot","unrelatedExit","clockJump","stopUser","transfer","reload","launchAgain","unverifiedReturn")
  pure val events = scopeChanges.union(resets).union(delays.keys()).union(samples.keys()).union(exits).union(inert)
    .union(arrivals).union(departures.keys()).union(confirmations).union(Set("offer","turn","idle","idleWrite","writer",
      "lateLaunch","ownedAlive","ownedStop","otherAlive","noLive","progress","actuatorChanged","receipt","denied",
      "unverifiedReceipt","noHandle"))

  pure def pending(s: Book): bool = not(Set("done","released").contains(s.phase))
  pure def windowHeld(s: Book): bool = s.foreign != Set() or Set("waiting","asserted","revoked").contains(s.lease)
  pure def held(s: Book): bool = pending(s) or windowHeld(s)
  pure def current(s: Book): bool = s.member != "" and s.enabled and not(s.paused)


  pure def canOffer(s: Book): bool =
    current(s) and not(windowHeld(s) or s.busy) and s.phase == "waiting" and s.age >= 300000
  pure def reset(s: Book): Book = { ...s, quiet: -1, last: -1 }
  pure def revoke(s: Book): Book =
    { ...reset(s), phase: if (grants.contains(s.phase)) "waiting" else if (Set("owned","manual").contains(s.phase)) "live" else s.phase,
      proofAt: -1, handle: false }


  pure def scope(s: Book, e: str): Book = {
    val t = if (identity.contains(e)) {
      val member = if (e == "leave") "" else if (e == "rejoin") "user" else if (e == "managed") "managed" else s.member
      { ...s, member: member, lease: if (s.lease == "") "" else "revoked", busy: false }
    }
      else if (e == "adopt" and current(s) and s.lease == "") { ...s, member: "user", lease: "adopted" }
      else if (e == "takeover" and current(s) and Set("","adopted").contains(s.lease)) s.with("lease","waiting")
      else if (e == "windowConfirm" and current(s) and s.lease == "waiting" and s.foreign == Set()) s.with("lease","asserted")
      else if (e == "verified" and s.lease == "waiting" and s.member == "user") s.with("lease","adopted")
      else if (e == "returned" and s.lease != "")
        { ...s, lease: "", member: if (s.lease == "revoked") s.member else "managed", busy: false }
      else if (e == "enable" or e == "disable") s.with("enabled",e == "enable")
      else if (e == "pause" or e == "resume") s.with("paused",e == "pause")
      else s
    if (t == s and not(identity.contains(e))) s else revoke(t)
  }
  pure def advanceTime(s: Book, delta: int): Book = {
    val t = s.with("age",s.age + delta)
    if (t.phase == "owned" and t.age - t.proofAt > 5000) revoke(t)
    else if (t.last >= 0 and t.age - t.last > 45000) reset(t)
    else t
  }


  pure def sample(s: Book, delta: int): Book = {
    val t = advanceTime(s,if (s.quiet < 0 and s.phase == "observing") 0 else delta)
    val elapsed = if (t.quiet < 0) 0 else t.quiet + t.age - t.last
    if (t.phase != "observing" or t.busy) t
    else if (elapsed < 120000) { ...t, quiet: elapsed, last: t.age }
    else reset(t).with("phase","released")
  }
  pure def move(s: Book, e: str): Book = {
    if (scopeChanges.contains(e)) scope(s,e)
    else if (inert.contains(e)) s
    else if (arrivals.contains(e)) revoke(s).with("foreign",s.foreign.union(Set(e)))
    else if (departures.keys().contains(e)) s.with("foreign",s.foreign.exclude(Set(departures.get(e))))
    else if (s.phase == "done") s
    else if (e == "turn" or e == "idle") {
      val busy = e == "turn"
      if (busy == s.busy) s
      else (if (Set("owned","manual").contains(s.phase) or s.handle) revoke(s) else reset(s)).with("busy",busy)
    }


    else if (s.phase == "released") {
      if (e == "writer" or e == "otherAlive" or (e == "idleWrite" and not(s.busy)))
        s.with("foreign",s.foreign.union(Set("writer")))
      else if (e == "ownedAlive" or e == "receipt" or (e == "lateLaunch" and s.launch))
        s.with("foreign",s.foreign.union(Set("original")))
      else if (e == "dead" or e == "reboot" or (e == "sourceDead" and not(s.launch)))
        s.with("foreign",s.foreign.exclude(Set("original")))
      else s
    }


    else if (e == "dead" or e == "reboot" or (e == "sourceDead" and not(s.launch)))
      reset(s).with("phase","done")
    else if (delays.keys().contains(e)) advanceTime(s,delays.get(e))
    else if (e == "offer" and canOffer(s)) s.with("phase","offered")
    else if (confirmations.contains(e) and s.phase == "offered") s.with("phase","observing")

    else if (Set("writer","progress","actuatorChanged").contains(e) or (e == "idleWrite" and not(s.busy))) revoke(s)

    else if ((e == "noLive" or resets.contains(e)) and (Set("stopping","live","owned","manual").contains(s.phase) or s.handle))
      { ...s, phase: "waiting", proofAt: -1, handle: e == "restart" and s.handle }
    else if (resets.contains(e)) reset(s)
    else if (samples.keys().contains(e)) sample(s,samples.get(e))


    else if (e == "unverifiedReceipt")
      { ...revoke(s), phase: "live", receiptAt: if (s.receiptAt == -1) -2 else s.receiptAt }
    else if (e == "denied") revoke(s).with("phase","live")
    else if (e == "lateLaunch" and s.launch or e == "ownedAlive" or e == "receipt" or e == "noHandle") {


      val receiptAt = if (Set("receipt","noHandle").contains(e) and s.receiptAt < 0) s.age else s.receiptAt
      val eligible = current(s) and not(windowHeld(s) or s.busy)

      val review = eligible and (if (receiptAt >= 0) e != "lateLaunch" and s.age - receiptAt >= 120000
        else receiptAt == -1 and e == "ownedAlive" and s.stops >= 3 and s.age >= s.retryAt)
      val check = review and s.age >= s.reviewAt


      val ready = eligible and receiptAt == -1 and s.stops < 3 and s.age >= s.retryAt and
        (s.stops == 0 or e == "ownedAlive")
      { ...reset(s), phase: if (ready) "owned" else if (review) "manual" else "live", proofAt: if (ready or review) s.age else -1,
        handle: if (e == "noHandle") false else if (check) true else s.handle,
        receiptAt: receiptAt, reviewAt: if (check) s.age + 300000 else s.reviewAt,
        checks: if (check) s.checks + 1 else s.checks }
    }
    else if (e == "ownedStop" and s.phase == "owned")
      { ...s, phase: "stopping", stops: s.stops + 1, retryAt: s.age + 15000 * (s.stops + 1), proofAt: -1 }
    else if (e == "otherAlive") revoke(s).with("phase","live")
    else s
  }
  pure def advance(s: Book, e: str): Book = {
    val t = move(s,e)
    t.with("waitAt",if (not(windowHeld(t))) -1 else if (windowHeld(s)) s.waitAt else t.age)
  }


  type Frame = { pending: bool, held: bool, code: str, token: bool, observing: bool, stops: int,
    since: int, user_step: str, readiness: str }
  pure def view(s: Book): Frame = {
    val command = s.phase == "manual" and s.age - s.proofAt < 30000 and s.age < s.reviewAt and s.handle
    val code = if (not(current(s))) ""
      else if (windowHeld(s)) "takeover_wait"
      else if (pending(s) and (s.age >= 300000 or s.phase == "manual")) "claude_mod_restart" else ""
    val token = s.phase == "offered"
    val windowToken = code == "takeover_wait" and s.lease == "waiting" and s.foreign == Set()
    val observing = s.phase == "observing"
    val readiness = if (observing and s.busy) "active"
      else if (observing or (code == "takeover_wait" and s.lease == "asserted" and s.foreign == Set())) "observing" else ""
    { pending: pending(s), held: held(s), code: code,
      token: token, observing: observing, stops: s.stops, readiness: readiness,
      since: if (code == "") -1 else if (code == "takeover_wait") s.waitAt else 0,
      user_step: if (token or windowToken) "confirm-closed" else if (command) "manual" else "" }
  }
  var book: Book
  var state: Frame
  var event: str
  action start(launch: bool): bool = all {
    book' = initial.with("launch",launch), state' = view(initial), event' = if (launch) "launch" else "stop"
  }
  action init = start(false)
  action take(e: str): bool = all { book' = advance(book,e), state' = view(advance(book,e)), event' = e }
  action step = { nondet e = events.oneOf() take(e) }
  pure def via(s: Book, path: List[str]): Book = path.foldl(s,(b,e) => advance(b,e))
  pure val before = advance(initial,"ms299999")
  pure val due = advance(before,"ms1")
  pure val offered = advance(due,"offer")
  pure val watching = advance(offered,"confirm")
  pure val near = via(watching,["poll","poll","poll","poll","almost"])
  pure val free = advance(near,"tick")
  pure val adopted = via(due,["adopt","offer"])
  pure val window = advance(adopted,"takeover")
  pure val once = via(initial,["ownedAlive","ownedStop","restart"])
  pure val again = via(once,["ms14999","ms1","ownedAlive"])
  pure val twice = advance(again,"ownedStop")
  pure val lastTry = via(twice,["ms30000","ownedAlive"])
  pure val receipt = advance(once,"receipt")
  pure val manual = via(receipt,["ms119999","ms1","receipt"])
  pure val points = Set(initial,before,due,offered,watching,near,free,adopted,window,
    once,again,twice,lastTry,advance(lastTry,"ownedStop"),receipt,manual,
    advance(window,"windowConfirm"),advance(free,"writer"),via(free,["A","B"]),
    advance(near,"otherAlive"),advance(near,"ownedAlive"),via(near,["ownedAlive","ownedStop"]))

  run proofTest = init.expect(points.forall(p => Set(false,true).forall(launch => {
    val s = p.with("launch",launch)
    val t = advance(s,"ownedStop")
    and {
      inert.forall(e => advance(s,e) == s),
      advance(s,"aiConfirm") == advance(s,"confirm"),
      pending(s) implies (held(advance(s,"dead")) == windowHeld(s) and held(advance(s,"reboot")) == windowHeld(s) and
        pending(advance(s,"sourceDead")) == launch),
      (t.stops != s.stops) == (s.phase == "owned"),
      advance(t,"ownedStop") == t,
      events.forall(e => {
        val after = advance(s,e)
        and {
          (s.stops != after.stops) implies (s.phase == "owned" and e == "ownedStop" and held(after) and
            s.receiptAt == -1 and current(s) and not(s.busy or windowHeld(s)) and s.proofAt >= s.retryAt and s.age - s.proofAt <= 5000 and
            after.stops == s.stops + 1 and after.stops <= 3),
          (s.receiptAt >= 0) implies (after.receiptAt == s.receiptAt and s.stops == after.stops),
          (s.receiptAt != -1) implies (after.receiptAt != -1 and s.stops == after.stops),
          (after.phase == "manual") implies (held(after) and current(after) and not(after.busy or windowHeld(after)) and
            (if (after.receiptAt >= 0) after.age - after.receiptAt >= 120000 else after.stops == 3)),
          (pending(s) and not(pending(after))) implies (exits.contains(e) or
            (samples.keys().contains(e) and s.phase == "observing" and not(s.busy) and
              s.quiet >= 0 and s.quiet + s.age - s.last + samples.get(e) >= 120000)),
          not(pending(s)) implies not(pending(after)),
          (view(after).token and not(view(s).token)) == (e == "offer" and canOffer(s)),
          (view(after).observing and not(view(s).observing)) == (confirmations.contains(e) and view(s).token),
          windowHeld(after) implies (held(after) and not(view(after).token or view(after).observing)),
          arrivals.forall(id => (s.foreign.contains(id) and e != (if (id == "A") "exitA" else "exitB"))
            implies after.foreign.contains(id)),
        }
      }),
    }
  })))
  run scopeTest = init.expect({
    val returned = via(window,["windowConfirm","returned"])
    val cleared = via(adopted,["confirm","poll","poll","poll","poll","poll"])
    and {
      view(before).code == "", advance(before,"offer") == before,
      view(offered).token, view(offered).code == "claude_mod_restart", view(offered).since == 0,
      view(adopted) == view(offered), cleared.lease == "adopted", cleared.member == "user", not(held(cleared)),
      advance(adopted,"dead").lease == "adopted", not(held(advance(adopted,"dead"))),
      view(offered).user_step == "confirm-closed", view(watching).user_step == "", view(watching).readiness == "observing",
      not(view(watching).token), advance(watching,"confirm") == watching,
      identity.union(Set("disable","takeover","A")).forall(e => {
        val changed = advance(near,e)
        val retry = via(changed,["confirm","tick","offer"])
        held(retry) and not(view(retry).observing) and not(view(advance(offered,e)).token) and
          view(retry).token == canOffer(changed) and advance(retry,"oldToken") == retry
      }),
      view(advance(offered,"leave")).code == "", view(advance(offered,"disable")).code == "",
      view(window).code == "takeover_wait", not(view(window).token), view(window).user_step == "confirm-closed",
      advance(window,"confirm") == window, advance(adopted,"windowConfirm") == adopted,
      view(advance(window,"windowConfirm")).readiness == "observing", pending(advance(window,"windowConfirm")),
      held(advance(window,"dead")), not(held(via(window,["dead","returned"]))),
      returned.member == "managed", pending(returned), not(view(returned).token), view(advance(returned,"offer")).token,
      via(window,["binding","returned"]).member == "user",
      via(window,["verified","offer"]) == adopted,
    }
  })
  run stopProofTest = init.expect({
    val ready = advance(initial,"ownedAlive")
    val stopped = advance(ready,"ownedStop")
    val opaque = via(stopped,["restart","ms299999","ms1","offer"])
    and {
      via(ready,["ms5000","ownedStop"]).stops == 1, via(ready,["ms5000","ms1","ownedStop"]).stops == 0,
      via(ready,["turn","idle","ownedStop"]).stops == 0, via(ready,["ms299999","ownedStop"]).stops == 0,
      identity.union(resets).union(Set("progress","actuatorChanged","writer","takeover","disable","otherAlive","A")).forall(e =>
        via(ready,[e,"ownedStop"]).stops == 0),
      Set(ready,stopped,advance(initial,"otherAlive")).forall(s =>
        Set("gap","noLive","restart").forall(e => {
          val waiting = via(s,[e,"ms299999","ms1","offer"])
          view(waiting).token and held(waiting) and waiting.stops == s.stops
        })),
      opaque.stops == 1, not(held(via(opaque,["confirm","poll","poll","poll","poll","poll"]))),
      via(opaque,["ownedAlive","ownedStop"]).stops == 2, not(view(advance(opaque,"ownedAlive")).token),
      via(stopped,["restart","ms14999","ownedAlive","ms1","ownedStop"]).stops == 1,
      via(stopped,["ms30000","ownedAlive","actuatorChanged","ownedStop"]).stops == 1,
      via(stopped.with("launch",true),["ms30000","actuatorChanged","lateLaunch","ownedStop"]).stops == 1,
      via(twice,["ms14999","ms14999","ms1","ownedAlive","ms1","ownedStop"]).stops == 2,
      advance(lastTry,"ownedStop").stops == 3,
      via(lastTry,["ownedStop","restart","ms299999","ownedAlive","ownedStop"]).stops == 3,
    }
  })
  run manualTest = init.expect({
    val checked = via(manual,["ms299999","restart","receipt"])
    val quietAgain = via(manual,["ms299999","noLive","offer","confirm","poll","noLive","turn","idle"])
    and {
      view(quietAgain).observing,
      not(held(via(quietAgain,["poll","poll","poll","poll","poll"]))),
      view(via(receipt,["ms119999","receipt"])).user_step == "",
      view(manual).user_step == "manual", manual.checks == 1,
      view(checked).user_step == "manual", checked.checks == 1,
      via(checked,["ms1","receipt"]).checks == 2,
      via(manual,["restart","ownedAlive","ownedStop"]).stops == once.stops,
      identity.union(Set("turn","takeover","writer","otherAlive","actuatorChanged","denied","disable","A","dead")).forall(e =>
        view(advance(manual,e)).user_step != "manual"),

      via(manual,["turn","idle","receipt"]).checks == 1,
      view(via(manual,["turn","idle","receipt"])).user_step == "",
      via(manual,["restart","turn","idle","receipt","ms299999","ms1","receipt"]).checks == 2,
      via(manual,["ownedAlive","receipt"]).checks == 1,
      view(advance(manual,"ms30000")).user_step == "",
      view(advance(checked,"ms1")).user_step == "",
      view(via(receipt,["ms119999","ms1","noHandle"])).user_step == "",
      view(via(manual,["pause","resume"])).user_step == "",
      via(once,["unverifiedReceipt","ms299999","ownedAlive","ownedStop"]).stops == 1,
      via(initial,["receipt","ms119999","ms1","receipt"]).phase == "manual",
      Set("staleSample","unreadable","rollback","gap","noLive","actuatorChanged","unverifiedReceipt","turn").forall(e => {
        val cooled = via(manual,["restart",e,"idle","receipt"])
        cooled.checks == 1 and view(cooled).user_step == ""
      }),
      via(manual,["restart","denied","ownedAlive","ownedStop"]).stops == once.stops,
    }
  })
  run continuityTest = init.expect({
    val busy = advance(near,"turn")
    val conflict = via(free,["writer","A","B","A"])
    and {
      near.quiet == 119999, held(near), not(held(free)),
      via(near,["ms299999","tick"]).quiet == 0,
      resets.forall(e => {
        val t = via(near,[e,"tick"])
        t.quiet == 0 and held(t) and view(t).observing and not(held(via(t,["poll","poll","poll","poll"])))
      }),
      held(via(busy,["poll","poll","poll","poll","poll"])),
      via(busy,["idle","tick"]).quiet == 0, view(busy).observing, view(busy).readiness == "active",
      Set("idleWrite","writer","otherAlive").forall(e => {
        val revoked = via(near,[e,"tick","confirm"])
        held(revoked) and not(view(revoked).observing or view(revoked).token)
      }),
      not(view(advance(busy,"writer")).observing),
      held(conflict), not(pending(conflict)), via(conflict,["ownedAlive","ownedStop"]).stops == 0,
      held(via(free.with("launch",true),["lateLaunch","ownedStop"])),
      held(via(conflict,["exitA","foreignExit"])), held(via(conflict,["exitB","exitA"])),
      via(conflict,["exitA","restart","foreignExit","exitB"]) == free,
    }
  })
  action offer = take("ms299999").then(take("ms1")).then(take("offer"))
  action observe = take("poll").then(take("poll")).then(take("poll")).then(take("poll")).then(take("almost"))
  run stopReplayTest = init.then(take("adopt")).then(offer).then(take("wrongToken")).then(take("confirm"))
    .then(observe).then(take("restart")).then(observe).expect(state.held and state.observing)
    .then(take("tick")).expect(not(state.held) and book.lease == "adopted")
    .then(take("writer")).then(take("foreignExit")).then(take("A")).then(take("B")).then(take("exitA"))
    .expect(state.held and not(state.pending)).then(take("exitB")).expect(not(state.held))
  run launchReplayTest = start(true).then(take("sourceDead")).then(offer).then(take("confirm"))
    .then(observe).then(take("lateLaunch")).then(take("tick")).expect(state.held and not(state.observing))
    .then(take("ownedStop")).then(take("ownedStop")).then(take("dead"))
  run activityReplayTest = start(true).then(offer).then(take("confirm")).then(take("poll")).then(take("turn"))
    .then(take("poll")).then(take("idle")).then(take("poll")).then(take("idleWrite")).then(take("oldToken"))
    .then(take("offer")).then(take("confirm")).then(take("writer")).then(take("reboot"))
  run scopeReplayTest = init.then(take("adopt")).then(offer).then(take("takeover")).then(take("confirm"))
    .then(take("windowConfirm")).then(take("returned")).then(take("offer")).then(take("oldToken"))
    .then(take("binding")).then(take("offer")).then(take("confirm")).then(take("session")).then(take("disable"))
    .then(take("enable")).then(take("leave")).then(take("rejoin")).then(take("offer")).then(take("oldToken"))
    .then(take("dead"))
  run lostReceiptReplayTest = init.then(take("ownedAlive")).then(take("turn")).then(take("idle")).then(take("ownedStop"))
    .then(take("ownedAlive")).then(take("ms5000")).then(take("ms1")).then(take("ownedStop")).expect(state.stops == 0)
    .then(take("ownedAlive")).then(take("ownedStop")).then(take("restart")).then(take("noLive")).then(offer)
    .then(take("confirm")).then(observe).then(take("tick")).expect(state.stops == 1 and not(state.held))
  action retry = take("ownedAlive").then(take("ownedStop"))
  run retryReplayTest = start(true).then(retry).then(take("restart")).then(take("ms14999"))
    .then(take("ownedAlive")).then(take("ms1")).then(retry).expect(state.stops == 2)
    .then(take("restart")).then(take("ms30000")).then(retry).then(take("restart"))
    .then(take("ms299999")).then(take("ownedAlive")).expect(state.stops == 3 and state.held and state.user_step == "manual")
    .then(take("dead")).expect(not(state.held))
  run receiptReplayTest = init.then(retry).then(take("receipt")).then(take("restart")).then(take("rollback"))
    .then(take("ms119999")).then(take("receipt")).expect(state.user_step == "")
    .then(take("ms1")).then(take("receipt")).expect(state.user_step == "manual" and state.stops == 1)
    .then(take("ms30000")).then(take("receipt")).then(take("turn")).then(take("idle")).then(take("receipt"))
    .then(take("otherAlive")).then(take("receipt")).expect(state.stops == 1 and state.held)
    .then(take("dead")).expect(not(state.held))
  run invalidReceiptReplayTest = init.then(take("unverifiedReceipt")).then(take("ms299999")).then(take("ownedAlive"))
    .then(take("ownedStop")).expect(state.stops == 0).then(take("receipt")).then(take("ms119999"))
    .then(take("receipt")).then(take("ms1")).then(take("noHandle")).expect(state.user_step == "" and state.held)
    .then(take("dead"))
}
