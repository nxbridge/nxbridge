



module codexObservation {
  type Probe = { turn: int, phase: str, idle: bool, ordered: bool, fresh: bool }
  type Window = {
    turn: int, phase: str, previous: str, attached: bool, pidKnown: bool,
    known: int, anchored: bool, lastPrompt: int, missing: int, observed: str, idle: bool, paused: bool, resumed: int,
    probe: Probe, candidate: int, queued: bool, claims: int
  }
  type View = { paused: bool, claims: int }
  pure val none = { turn: 0, phase: "", idle: false, ordered: false, fresh: false }
  pure def ready(inputId: int, healthId: int): Window = {
    turn: 1, phase: "completed", previous: "", attached: true, pidKnown: false,
    known: 1, anchored: inputId != 0 or healthId != 0, lastPrompt: inputId, missing: 0,
    observed: "completed", idle: true, paused: false, resumed: 0,
    probe: none, candidate: 0, queued: false, claims: 0
  }
  pure val initial = ready(1,0)
  pure val endings = Map("interrupt" -> "interrupted", "complete" -> "completed", "fail" -> "failed")
  pure val reads = Set("read","lag","oldest","split","unproven")
  pure val events = endings.keys().union(reads).union(Set("release","busy","queue","attach",
    "result","idle","started","next","learnPid","lateInterrupt","restart","replace","resume","deliver",
    "reconnect","prompt","oldPrompt","lostInterrupt","healthOnly","noBoundary","neverAttached","unsubscribed","promote"))


  pure def invalidate(s: Window): Window = s.with("probe",s.probe.with("fresh",false))

  pure def detach(s: Window): Window = { ...invalidate(s), attached: false, candidate: 0 }
  pure def accept(s: Window, turn: int, phase: str): Window =
    { ...s, known: turn, candidate: 0, anchored: true, missing: 0, observed: phase,
      paused: s.paused or (phase == "interrupted" and turn != s.resumed) }
  pure def receipt(s: Window, turn: int, phase: str): Window =
    if (not(s.attached) or (turn != s.candidate and (turn != s.known or s.observed != "running"))) s
    else accept(invalidate(s),turn,phase)
  pure def advance(s: Window, e: str): Window = {

    if (e == "healthOnly" and s == initial) ready(0,1)
    else if (e == "noBoundary" and s == initial) ready(0,0)
    else if (e == "neverAttached" and s == initial) detach(ready(0,0))


    else if (e == "unsubscribed" or (e == "release" and s.idle and not(s.queued))) detach(s)


    else if (e == "busy" and s.turn < 3 and s.phase != "running" and not(s.attached) and not(s.paused))
      { ...invalidate(s), turn: s.turn+1, previous: s.phase, phase: "running",
        missing: s.missing+1, observed: "gap", idle: false }
    else if (e == "attach" and not(s.attached)) invalidate(s).with("attached",true)

    else if (e == "learnPid" and not(s.pidKnown)) invalidate(s).with("pidKnown",true).with("candidate",0)

    else if (e == "promote") invalidate(s).with("candidate",0)

    else if ((e == "prompt" or e == "oldPrompt") and s.turn > 1)
      s.with("lastPrompt",if (e == "prompt") s.turn else s.turn-1)
    else if (e == "queue" and s.claims == 0) s.with("queued",true)

    else if (e == "lostInterrupt" and s.phase == "running") s.with("phase","interrupted")
    else if (endings.keys().contains(e) and s.phase == "running") {
      val outcome = endings.get(e)
      val ended = s.with("phase",outcome)

      if (s.attached and s.observed == "gap" and s.candidate != s.turn) invalidate(ended)
      else receipt(ended,s.turn,outcome)
    }

    else if (e == "idle") invalidate(s).with("idle",true)

    else if (e == "started" and s.attached and s.phase == "running" and s.observed == "gap")
      accept(invalidate(s),s.turn,"running").with("idle",false)
    else if (((e == "started" and s.turn == 1 and s.attached) or (e == "next" and s.turn == 2))
      and s.phase != "running" and not(s.paused))
      { ...invalidate(s), turn: s.turn+1, known: s.turn+1, candidate: 0, anchored: true, missing: 0, previous: s.phase,
        phase: "running", observed: "running", attached: true, idle: false }
    else if (e == "lateInterrupt" and (s.turn == 3 or s.phase == "interrupted")) receipt(s,2,"interrupted")

    else if (reads.contains(e) and s.probe == none) {
      val listed = if (e == "oldest") 1 else if (e == "lag" and s.turn > 1) s.turn - 1 else s.turn
      val outcome = if (listed == s.turn) s.phase else if (listed == 1) "completed" else s.previous
      val phase = if (e != "split") outcome else if (s.phase == "running") "completed" else "running"
      s.with("probe",{ turn: listed, phase: phase, idle: s.phase != "running",
        ordered: e != "unproven", fresh: true })
    }
    else if (e == "result") {
      val p = s.probe
      val cleared = s.with("probe",none)


      if (not(p.fresh and p.ordered) or p.idle != (p.phase != "running")) cleared
      else if (not(s.anchored)) {

        if (s.attached and s.missing > 0 and not(s.idle) and p.phase == "running")
          cleared.with("candidate",p.turn)
        else cleared
      }
      else if (p.turn < s.known+s.missing) cleared
      else accept(cleared,p.turn,p.phase).with("idle",p.idle)
    }

    else if (e == "restart") { ...detach(s), probe: none, idle: false }

    else if (e == "replace" or e == "reconnect") detach(s).with("idle",false)
    else if (e == "resume" and s.paused)
      { ...invalidate(s), paused: false, resumed: s.known }
    else if (e == "deliver" and s.queued and s.idle and not(s.paused) and
      Set("completed","failed","interrupted").contains(s.observed))
      { ...s, claims: s.claims+1, queued: false }
    else s
  }

  pure def path(s: Window, log: List[str]): Window = log.foldl(s,(w,e) => advance(w,e))
  pure def project(s: Window): View = { paused: s.paused, claims: s.claims }
  pure val gap = path(initial,["release","busy","queue"])
  pure val attached = advance(gap,"attach")
  pure val restored = path(attached,["read","result"])
  pure def safe(s: Window, e: str): bool = {
    val t = advance(s,e)
    all {
      t.known >= s.known and t.known+t.missing == t.turn,
      t.claims >= s.claims and t.claims <= 1,
      (t.claims > s.claims) implies (e == "deliver" and s.queued and not(s.paused) and
        s.known == s.turn and s.phase != "running" and (s.phase != "interrupted" or s.resumed == s.turn)),
      (s.paused and e != "resume") implies t.paused,
      (e == "result" and not(s.probe.fresh and s.probe.ordered)) implies t == s.with("probe",none),
      (e == "result" and not(s.anchored)) implies t.with("candidate",s.candidate) == s.with("probe",none),
      (t.candidate != 0) implies (t.attached and not(t.anchored) and t.missing > 0),
      (e == "prompt" or e == "oldPrompt") implies t.with("lastPrompt",s.lastPrompt) == s,
      (e == "reconnect") implies (not(t.attached) and not(t.probe.fresh) and t.resumed == s.resumed and
        t.observed == s.observed and t.known == s.known and t.missing == s.missing and t.anchored == s.anchored),
      (e == "idle") implies (t.known == s.known and t.observed == s.observed and project(t) == project(s)),
    }
  }
  pure def settlement(s: Window, end: str): bool = {
    val ended = advance(s,end)
    val idle = advance(ended,"idle")
    val reading = advance(idle,"read")
    val verified = advance(reading,"result")
    val restarted = path(idle,["restart","read","result"])
    val resumed = advance(verified,"resume")
    all {
      Set(s,ended,idle,reading,verified,restarted,resumed,advance(resumed,"deliver"))
        .forall(w => events.forall(e => safe(w,e))),
      path(s,["idle","deliver"]).claims == 0,
      (end == "interrupt") implies (advance(idle,"deliver").claims == 0 and
        path(s,["read",end,"idle","result","deliver"]).claims == 0),
      Set(verified,restarted).forall(w => w.known == s.turn and w.paused == (end == "interrupt") and
        advance(w,"deliver").claims == (if (end == "interrupt") 0 else 1)),
      path(resumed,["restart","read","result","deliver","deliver"]).claims == 1,
      path(resumed,["reconnect","read","result","deliver"]).claims == 1,
      path(resumed,["attach","lateInterrupt","read","result","deliver"]).claims == 1,
      Set("restart","replace","reconnect","attach","learnPid","promote").forall(cut => {
        val changed = advance(reading,cut)
        (changed != reading) implies advance(changed,"result") == changed.with("probe",none)
      }),
    }
  }

  var window: Window
  var state: View
  var event: str
  action init = all { window' = initial, state' = project(initial), event' = "init" }
  action take(e: str): bool = {
    val w = advance(window,e)
    all { events.contains(e), window' = w, state' = project(w), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }


  type Workers = { scope: int, pending: Set[int], refresh: Set[int], observed: int }
  pure val emptyWorkers: Workers = { scope: 1, pending: Set(), refresh: Set(), observed: 0 }
  pure def request(w: Workers, activity: bool): Workers =
    if (not(w.pending.contains(w.scope))) w.with("pending",w.pending.union(Set(w.scope)))
    else if (activity) w.with("refresh",w.refresh.union(Set(w.scope)))
    else w
  pure def finish(w: Workers, owner: int): Workers = {
    val current = owner == w.scope
    val reread = current and w.refresh.contains(owner)
    if (not(w.pending.contains(owner))) w
    else { ...w, pending: if (reread) w.pending else w.pending.exclude(Set(owner)),
      refresh: w.refresh.exclude(Set(owner)), observed: if (current and not(reread)) owner else w.observed }
  }
  run scopeChangeTest = init.expect({
    val first = request(emptyWorkers,true)
    val paired = first.with("scope",2)
    val second = request(paired,true)
    val refreshed = request(second,true)
    all {
      request(first,false) == first and request(second,false) == second,
      second.pending == Set(1,2) and second.refresh == Set(),
      finish(second,1) == request(finish(paired,1),true),
      finish(finish(second,1),2) == finish(finish(second,2),1),
      finish(finish(second,1),2).observed == 2,
      request(refreshed,true) == refreshed and finish(refreshed,2) == second,
      finish(refreshed,1).refresh == Set(2) and finish(finish(refreshed,1),2).pending == Set(2),
      finish(finish(finish(refreshed,1),2),2).pending == Set(),
    }
  })
  run unanchoredTest = init.expect(Set("noBoundary","neverAttached").forall(entry => {
    val initialIdle = advance(initial,entry)
    val busy = path(initialIdle,["unsubscribed","busy","queue"])
    val active = advance(busy,"attach")
    val reading = advance(active,"read")
    val live = advance(reading,"result")
    val lost = path(live,["lostInterrupt","idle"])
    all {
      not(busy.attached) and busy.missing == 1 and not(busy.anchored),
      path(initialIdle,["queue","unsubscribed","busy","deliver"]) == busy,
      path(initialIdle,["read","result"]) == initialIdle,
      live.candidate == 2 and safe(reading,"result") and live.observed == "gap",
      path(busy,["read","result"]) == busy,
      path(lost,["read","result","deliver"]).claims == 0,
      advance(lost,"lateInterrupt").paused,
      not(path(lost,["reconnect","attach","lateInterrupt"]).paused),
      not(path(lost,["next","lateInterrupt"]).paused),
      path(lost,["next","complete","idle","deliver"]).claims == 1,
      Set("replace","reconnect","restart","learnPid","promote").forall(cut => {
        val fresh = path(live,[cut,"attach","complete","idle","read","result","deliver"])
        fresh.claims == 0 and fresh.candidate == 0 and not(fresh.anchored) and
          path(reading,[cut,"result"]).candidate == 0
      }),
      endings.keys().forall(end => {
        val ended = path(live,[end,"idle","deliver"])
        val missed = path(busy,[end,"idle","busy","attach","interrupt","idle"])
        all {
          ended.known == 2 and ended.anchored and ended.paused == (end == "interrupt"),
          ended.claims == (if (end == "interrupt") 0 else 1),
          missed.missing == 2 and not(missed.anchored),
          Set("lag","read").forall(read => path(missed,[read,"result","deliver"]).claims == 0),
        }
      }),
    }
  }))
  run settlementTest = init.expect(Set(gap,attached,restored).forall(s =>
    endings.keys().forall(end => settlement(s,end))))
  run promotionTest = init.expect({
    val running = path(initial,["started","queue"])
    val unknown = path(initial,["neverAttached","busy","queue","attach","read","result"])
    all {
      Set(gap,attached,restored,running).forall(s => {
        val idle = path(s,["lostInterrupt","idle"])
        val pending = path(idle,["read","promote","result"])
        all {
          pending == idle and advance(pending,"deliver").claims == 0,
          path(pending,["read","result","deliver"]).paused,
          path(s,["promote","complete","idle","read","result","deliver","deliver"]).claims == 1,
          path(s,["promote","lostInterrupt","idle","read","result","deliver"]).paused,
        }
      }),
      path(unknown,["promote","complete","idle","deliver"]).claims == 0,
      path(unknown,["promote","read","result","complete","idle","deliver"]).claims == 1,
    }
  })

  run missingTerminalTest = init.expect({
    val direct = advance(initial,"started")
    val renewed = path(initial,["learnPid","reconnect","idle","busy"])
    all {
      direct.attached and direct.known == 2 and direct.observed == "running",
      not(renewed.attached) and renewed.known == 1 and renewed.missing == 1 and renewed.observed == "gap",
      Set(direct,advance(direct,"learnPid"),renewed).forall(opened => {
        val s = advance(opened,"queue")
        val end = if (s.attached) "lostInterrupt" else "interrupt"
        val idle = path(s,[end,"idle"])
        val checked = path(idle,["read","result"])
        all {
          idle.phase == "interrupted" and idle.observed == s.observed and not(idle.paused),
          advance(idle,"deliver") == idle,
          path(idle,["lag","result","deliver"]) == idle,
          path(s,["read",end,"idle","result","deliver"]) == idle,
          checked.known == 2 and checked.paused and advance(checked,"deliver").claims == 0,
          path(checked,["resume","deliver","deliver"]).claims == 1,
          Set("complete","fail").forall(e => path(s,[e,"idle","read","result","deliver"]).claims == 1),
        }
      }),
    }
  })
  run learnedPidTest = init.expect({
    val started = advance(initial,"started")
    val pending = path(started,["read","learnPid"])
    val current = advance(pending,"result")
    val successor = path(current,["complete","idle","next","queue"])
    all {
      pending.attached and pending.pidKnown and not(pending.probe.fresh),
      current == started.with("pidKnown",true),
      path(current,["read","learnPid"]).probe.fresh,
      path(current,["complete","idle","queue","deliver"]).claims == 1,
      successor.known == 3 and successor.observed == "running" and advance(successor,"interrupt").paused,
      endings.keys().forall(end => settlement(successor,end)),
    }
  })
  run promptTest = init.expect(Set(gap,restored).forall(s => {
    val prompted = advance(s,"prompt")
    val pending = path(prompted,["lostInterrupt","idle","deliver"])
    val settled = path(pending,["read","result","deliver"])
    all {
      prompted.lastPrompt == 2 and safe(s,"prompt"),
      pending.claims == 0 and not(pending.paused),
      settled.claims == 0 and settled.paused,
      path(settled,["resume","reconnect","read","result","deliver"]).claims == 1,
    }
  }))
  run boundaryTest = init.expect({
    val health = path(initial,["healthOnly","release","busy","queue"])
    val unknown = path(initial,["noBoundary","release","busy","queue"])
    val opened = path(unknown,["attach","started"])
    all {
      health.lastPrompt == 0 and health.anchored and not(unknown.anchored),
      opened.anchored and opened.known == 2 and opened.missing == 0,
      advance(opened,"interrupt").paused and path(opened,["complete","idle","deliver"]).claims == 1,
      endings.keys().forall(end => {
        val idle = path(health,[end,"idle"])
        val verified = path(idle,["read","result","deliver"])
        all {
          path(idle,["lag","result","deliver"]) == idle,
          verified.paused == (end == "interrupt") and verified.claims == (if (end == "interrupt") 0 else 1),
          Set(unknown,advance(unknown,"prompt")).forall(s => {
            val held = path(s,[end,"idle"])
            all {
              path(s,["read","result"]) == s,
              Set("lag","read").forall(read => path(held,[read,"result","deliver"]) == held),
              path(held,["next","interrupt"]).paused,
            }
          }),
        }
      }),
    }
  })
  run orderTest = init.expect(Set(gap,attached).forall(s => endings.keys().forall(end => {
    val idle = path(s,[end,"idle"])
    val successor = path(idle,["read","next","result","lateInterrupt","idle","deliver"])
    all {
      Set("lag","unproven").forall(read => path(idle,[read,"result","deliver"]) == idle.with("probe",none)),
      successor.known == 3 and successor.observed == "running" and not(successor.paused) and successor.claims == 0,
      path(successor,["complete","idle","deliver"]).claims == 1,
      path(successor,["interrupt","idle","deliver"]).claims == 0,
    }
  })))
  run secondGapTest = init.expect(endings.keys().forall(first => {
    val idle = path(gap,[first,"idle"])
    val pending = path(idle,["read","busy"])
    val raced = advance(pending,"result")
    val checked = path(idle,["read","result","resume","restart","busy"])
    all {
      advance(gap,"busy") == gap,
      pending.turn == 3 and not(pending.probe.fresh) and pending.probe.turn == 2,
      advance(pending,"read") == pending and advance(pending,"restart").probe == none,
      raced == pending.with("probe",none) and raced.known == 1 and raced.missing == 2,
      checked.known == 2 and checked.missing == 1,
      Set(raced,checked).forall(s => {
        val ended = path(s,["interrupt","idle"])
        val hinted = advance(s,"oldPrompt")
        all {
          s.turn == 3 and s.observed == "gap" and not(s.paused) and advance(s,"deliver").claims == 0,
          hinted.lastPrompt == 2 and safe(s,"oldPrompt"),
          path(hinted,["interrupt","idle","lag","result","deliver"]).claims == 0,
          Set(s,ended).forall(w => Set("oldest","lag","split","unproven").forall(read =>
            path(w,[read,"result","deliver"]) == w)),
          endings.keys().forall(end => settlement(s,end)),
        }
      }),
    }
  }))



  run incompleteReplayTest = init.then(take("release")).then(take("busy")).then(take("complete"))
    .then(take("idle")).then(take("busy")).then(take("queue")).then(take("fail")).then(take("idle"))
    .then(take("oldest")).then(take("result")).then(take("deliver"))
    .then(take("unproven")).then(take("result")).then(take("deliver"))
    .then(take("split")).then(take("result")).then(take("deliver")).expect(state.claims == 0)
    .then(take("read")).then(take("result")).then(take("deliver")).expect(state.claims == 1)
  run promotionGapReplayTest = init.then(take("release")).then(take("busy")).then(take("queue"))
    .then(take("complete")).then(take("idle")).then(take("read")).then(take("promote"))
    .then(take("result")).then(take("deliver")).then(take("read")).then(take("result")).then(take("deliver"))
  run promotionStartedReplayTest = init.then(take("started")).then(take("queue")).then(take("promote"))
    .then(take("lostInterrupt")).then(take("idle")).then(take("deliver")).then(take("read"))
    .then(take("result")).then(take("deliver"))
  run liveEndReplayTest = init.then(take("noBoundary")).then(take("queue")).then(take("unsubscribed"))
    .then(take("busy")).then(take("attach")).then(take("read")).then(take("result"))
    .then(take("interrupt")).then(take("idle")).then(take("deliver")).then(take("resume")).then(take("deliver"))
  run neverAttachedReplayTest = init.then(take("neverAttached")).then(take("busy")).then(take("queue"))
    .then(take("complete")).then(take("idle")).then(take("read")).then(take("result")).then(take("deliver"))
    .then(take("busy")).then(take("attach")).then(take("read")).then(take("result"))
    .then(take("complete")).then(take("idle")).then(take("deliver"))
  run lostCandidateReplayTest = init.then(take("neverAttached")).then(take("busy")).then(take("queue"))
    .then(take("attach")).then(take("read")).then(take("result")).then(take("lostInterrupt"))
    .then(take("idle")).then(take("read")).then(take("result")).then(take("deliver"))
    .then(take("next")).then(take("complete")).then(take("idle")).then(take("deliver"))
  run lateCandidateReplayTest = init.then(take("neverAttached")).then(take("busy")).then(take("queue"))
    .then(take("attach")).then(take("read")).then(take("result")).then(take("lostInterrupt"))
    .then(take("idle")).then(take("deliver")).then(take("lateInterrupt")).then(take("deliver"))
    .then(take("resume")).then(take("deliver"))
  run startedWithoutEndReplayTest = init.then(take("started")).then(take("learnPid")).then(take("queue"))
    .then(take("lostInterrupt")).then(take("idle")).then(take("deliver")).then(take("lag"))
    .then(take("result")).then(take("deliver")).then(take("read")).then(take("result"))
    .then(take("deliver")).then(take("resume")).then(take("lateInterrupt")).then(take("deliver"))
  run activeAfterReconnectReplayTest = init.then(take("learnPid")).then(take("reconnect")).then(take("idle"))
    .then(take("busy")).then(take("queue")).then(take("interrupt")).then(take("idle"))
    .then(take("deliver")).then(take("lag")).then(take("result")).then(take("deliver"))
    .then(take("read")).then(take("result")).then(take("deliver")).then(take("resume")).then(take("deliver"))
  run subscribedReplayTest = init.then(take("started")).then(take("learnPid")).then(take("complete"))
    .then(take("idle")).then(take("next")).then(take("queue")).then(take("interrupt"))
    .then(take("idle")).then(take("deliver")).then(take("resume")).then(take("deliver"))
  run reconnectedReplayTest = init.then(take("learnPid")).then(take("release")).then(take("busy"))
    .then(take("queue")).then(take("interrupt")).then(take("idle")).then(take("read"))
    .then(take("reconnect")).then(take("result")).then(take("idle")).then(take("deliver"))
    .then(take("read")).then(take("result")).then(take("deliver")).then(take("resume"))
    .then(take("reconnect")).then(take("read")).then(take("result")).then(take("deliver"))
  run pidReadReplayTest = init.then(take("release")).then(take("busy")).then(take("queue"))
    .then(take("interrupt")).then(take("idle")).then(take("read")).then(take("learnPid"))
    .then(take("result")).then(take("deliver")).then(take("read")).then(take("result"))
    .then(take("deliver")).then(take("resume")).then(take("deliver"))
  run pendingPromptReplayTest = init.then(take("learnPid")).then(take("release")).then(take("busy"))
    .then(take("queue")).then(take("prompt")).then(take("interrupt")).then(take("idle"))
    .then(take("deliver")).then(take("read")).then(take("result")).then(take("deliver"))
    .then(take("resume")).then(take("deliver"))
  run readPromptReplayTest = init.then(take("learnPid")).then(take("release")).then(take("busy"))
    .then(take("queue")).then(take("attach")).then(take("read")).then(take("result"))
    .then(take("prompt")).then(take("lostInterrupt")).then(take("idle")).then(take("deliver"))
    .then(take("read")).then(take("result")).then(take("deliver")).then(take("resume"))
    .then(take("deliver"))
  run stalePromptReplayTest = init.then(take("learnPid")).then(take("release")).then(take("busy"))
    .then(take("complete")).then(take("idle")).then(take("busy")).then(take("queue"))
    .then(take("oldPrompt")).then(take("interrupt")).then(take("idle")).then(take("lag"))
    .then(take("result")).then(take("deliver")).then(take("read")).then(take("result"))
    .then(take("deliver")).then(take("resume")).then(take("deliver"))
  run healthAnchorReplayTest = init.then(take("healthOnly")).then(take("release")).then(take("busy"))
    .then(take("queue")).then(take("complete")).then(take("idle")).then(take("lag"))
    .then(take("result")).then(take("deliver")).then(take("read")).then(take("result"))
    .then(take("deliver"))
  run noAnchorReplayTest = init.then(take("noBoundary")).then(take("release")).then(take("busy"))
    .then(take("queue")).then(take("complete")).then(take("idle")).then(take("lag"))
    .then(take("result")).then(take("deliver")).then(take("read")).then(take("result"))
    .then(take("deliver")).then(take("next")).then(take("interrupt")).then(take("idle"))
    .then(take("deliver")).then(take("resume")).then(take("deliver"))
  run reattachReplayTest = init.then(take("release")).then(take("busy")).then(take("queue"))
    .then(take("attach")).then(take("read")).then(take("result")).then(take("interrupt"))
    .then(take("idle")).then(take("deliver")).then(take("restart")).then(take("read"))
    .then(take("result")).then(take("deliver")).then(take("resume")).then(take("deliver"))
  run earlyReplayTest = init.then(take("release")).then(take("busy")).then(take("queue"))
    .then(take("interrupt")).then(take("idle")).then(take("deliver")).then(take("restart"))
    .then(take("deliver")).then(take("read")).then(take("result")).then(take("deliver"))
    .then(take("resume")).then(take("attach")).then(take("lateInterrupt"))
    .then(take("read")).then(take("result")).then(take("deliver"))
  run secondGapReplayTest = init.then(take("release")).then(take("busy")).then(take("complete"))
    .then(take("idle")).then(take("read")).then(take("result")).then(take("restart"))
    .then(take("busy")).then(take("queue")).then(take("interrupt")).then(take("idle"))
    .then(take("deliver")).then(take("read")).then(take("result")).then(take("deliver"))
    .then(take("resume")).then(take("deliver"))
  run successorReplayTest = init.then(take("release")).then(take("busy")).then(take("queue"))
    .then(take("interrupt")).then(take("idle")).then(take("read")).then(take("next"))
    .then(take("result")).then(take("lateInterrupt")).then(take("deliver")).then(take("complete"))
    .then(take("idle")).then(take("deliver"))
}
