

module codexWedge {
  type Owner = { runtime: int, pid: int, procStart: int, session: int,
    peer: int, group: int, kind: str, membership: int }

  type Ticket = { owner: Owner, rpc: int, batch: int }
  type Job = { saved: Ticket, rpc: int }
  type Book = {
    owner: Owner, authorized: bool, queue: Ticket, flight: Set[str], calls: Set[str], unknown: bool,
    saved: Ticket, trigger: str, phase: str, history: str, decision: Ticket, stops: int
  }
  type View = { pending: bool, stops: int }
  pure val home = { runtime: 1, pid: 1, procStart: 1, session: 1, peer: 1, group: 1, kind: "room", membership: 1 }
  pure val empty = { owner: home, rpc: 1, batch: 0 }
  pure val initial: Book = { owner: home, authorized: true, queue: empty, flight: Set(), calls: Set(), unknown: false,
    saved: empty, trigger: "", phase: "", history: "", decision: empty, stops: 0 }
  pure val revocable = Set("candidate","observing","awaiting_partner","held","preflight","unsubmitted")
  pure def current(s: Book, t: Ticket): bool = s.authorized and s.owner == t.owner and s.queue == t
  pure def matches(s: Book, t: Ticket): bool = s.saved == t and s.trigger == "native_thread_wedged"

  pure def reconnect(s: Book): Book =
    { ...s, queue: s.queue.with("rpc",s.queue.rpc+1), flight: Set(), calls: Set() }


  pure def send(s: Book, mixed: bool): Book =
    if (s.phase != "" or s.calls != Set() or s.flight != Set() or not(s.authorized)) s
    else s.with("flight",if (mixed) Set("read","write") else Set("read"))
  pure def timeout(s: Book, call: str): Book = {
    val batch = if (s.calls == Set()) s.queue.batch+1 else s.queue.batch
    if (not(s.flight.contains(call))) s
    else { ...s, queue: { owner: s.owner, rpc: s.queue.rpc, batch: batch }, flight: s.flight.exclude(Set(call)),
      calls: s.calls.union(Set(call)), unknown: s.unknown or call == "write" }
  }
  pure def register(s: Book, t: Ticket): Book =
    if (current(s,t) and s.calls != Set() and s.phase == "")
      { ...s, saved: t, trigger: "native_thread_wedged", phase: "candidate" }
    else s

  pure def reply(s: Book, t: Ticket, call: str): Book = {
    val remaining = s.calls.exclude(Set(call))
    if (not(current(s,t)) or not(s.calls.contains(call))) s
    else if (remaining == Set() and matches(s,t) and revocable.contains(s.phase) and s.history == "")
      { ...s, calls: remaining, phase: "", trigger: "", decision: empty }
    else s.with("calls",remaining)
  }


  pure def publish(s: Book): Book =
    { ...s, phase: "awaiting_partner", decision: if (s.decision == empty) s.saved else s.decision }
  pure def approve(s: Book, version: Ticket): Book =
    if (s.phase == "awaiting_partner" and s.decision == version) s.with("phase","preflight") else s


  pure def schedule(s: Book): Job = { saved: s.saved, rpc: s.queue.rpc }
  pure val route = Map("candidate" -> "observing","observing" -> "preflight","preflight" -> "unsubmitted",
    "unsubmitted" -> "submitted")
  pure def resume(s: Book, job: Job, phase: str): Book =
    if (s.phase != phase or not(s.authorized) or s.owner != job.saved.owner or
        job.rpc != s.queue.rpc or not(matches(s,job.saved))) s
    else if (phase == "submitted") reconnect({ ...s, phase: "", trigger: "", history: "", decision: empty })
    else { ...s, phase: route.get(phase), stops: if (phase == "unsubmitted") s.stops+1 else s.stops }
  pure def idle(s: Book, cut: str): Book =
    ["candidate","observing","preflight","unsubmitted","submitted"].foldl(s,(a,p) => {
      val b = if (p == cut and a.phase == p) reply(a,s.saved,"read") else a
      resume(b,schedule(s),p)
    })
  pure val cuts = Map("idle" -> "","observeReply" -> "observing","preflightReply" -> "preflight",
    "beforeSignal" -> "unsubmitted","afterSignal" -> "submitted")
  pure val events = cuts.keys().union(Set("wedge","mixed","lateRead","lateWrite","active"))
  pure def advance(s: Book, e: str): Book =
    if (e == "wedge" or e == "mixed") {
      val first = timeout(send(s,e == "mixed"),"read")
      val q = if (e == "mixed") timeout(first,"write") else first
      register(q,q.queue)
    } else if (e == "lateRead" or e == "lateWrite") reply(s,s.queue,if (e == "lateRead") "read" else "write")
    else if (cuts.keys().contains(e)) idle(s,cuts.get(e))
    else s
  pure def project(s: Book): View = { pending: s.phase != "", stops: s.stops }

  var book: Book
  var state: View
  var event: str
  action init = all { book' = initial, state' = project(initial), event' = "init" }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }

  pure val stalled = advance(initial,"wedge")
  pure val ticket = stalled.queue
  pure val scheduled = schedule(stalled)
  run queueTest = init.expect({
    val both = advance(initial,"mixed")
    val done = advance(stalled,"lateRead")
    val newer = advance(done,"wedge")
    all {
      advance(stalled,"active") == stalled and reply(stalled,ticket,"other") == stalled,
      Set("read","write").forall(first => {
        val partial = reply(both,both.queue,first)
        val settled = reply(partial,both.queue,if (first == "read") "write" else "read")
        partial.phase == "candidate" and reply(partial,both.queue,first) == partial and
          settled.phase == "" and settled.unknown and idle(settled,"").stops == 0
      }),
      register(done,ticket) == done and newer.saved != ticket and newer.phase == "candidate",
      reply(newer,ticket,"read") == newer and idle(newer,"").stops == 1,
      register(newer,ticket) == newer,
    }
  })
  run growingWaitTest = init.expect({
    val read = timeout(send(initial,true),"read")
    val recorded = register(read,read.queue)
    val grown = timeout(recorded,"write")
    val partial = reply(grown,recorded.saved,"read")
    val done = reply(partial,recorded.saved,"write")
    val later = timeout(reply(recorded,recorded.saved,"read"),"write")
    all {
      grown.queue == recorded.saved and partial.calls == Set("write") and partial.phase == "candidate",
      done.phase == "" and done.unknown and idle(done,"").stops == 0,
      later.queue != recorded.saved and register(later,later.queue).phase == "candidate",
    }
  })
  run scheduledTest = init.expect({
    val unregistered = timeout(send(initial,false),"read")
    val early = reply(unregistered,unregistered.queue,"read")
    val done = reply(stalled,ticket,"read")

    val newer = advance(done,"wedge")
    all {
      register(early,unregistered.queue) == early,
      resume(stalled,scheduled,"candidate").phase == "observing",
      resume(done,scheduled,"candidate") == done and resume(newer,scheduled,"candidate") == newer,
    }
  })
  run decisionTest = init.expect({
    val old = publish(stalled)
    val done = reply(old,ticket,"read")
    val newer = publish(advance(done,"wedge"))
    all {
      publish(old).decision == old.decision and done.decision == empty,
      newer.decision != old.decision and approve(newer,old.decision) == newer,
      approve(newer,newer.decision).phase == "preflight",
    }
  })
  run submissionTest = init.expect({
    val submitted = resume(stalled.with("phase","unsubmitted"),scheduled,"unsubmitted")
    val answered = reply(submitted,ticket,"read")
    val completed = idle(submitted,"")
    all {
      revocable.forall(p => reply(stalled.with("phase",p),ticket,"read").phase == ""),
      Set("candidate","observing","preflight","unsubmitted").forall(p => project(idle(stalled,p)) == project(initial)),
      submitted.stops == 1 and answered.phase == "submitted" and idle(answered,"").stops == 1,
      completed.stops == 1 and register(completed,ticket) == completed,

      Set("stop_deadline","stop_cancelled","held.paused").map(reason =>
        submitted.with("phase","held").with("history",reason)).union(
        Set("preflight","unsubmitted").map(p => submitted.with("phase",p).with("history","stopRetry"))
      ).forall(s => reply(s,ticket,"read") == s.with("calls",Set())),
      Set("cold_exhausted","loaded_unleased","loaded_unleased_expired").forall(reason =>
        reply(stalled.with("trigger",reason),ticket,"read").phase == "candidate"),
    }
  })
  run authorityTest = init.expect({
    val changed = Set(home.with("runtime",2),home.with("pid",2),home.with("procStart",2),home.with("session",2),
      home.with("peer",2),home.with("group",2),home.with("kind","pair"),home.with("membership",2))

    val lost = stalled.with("authorized",false)
    val restarted = reconnect(stalled)
    all {
      restarted.phase == "candidate" and idle(restarted,"").stops == 1,
      idle(reconnect(reply(stalled,ticket,"read")),"").stops == 0,
      changed.forall(owner => reply(stalled,ticket.with("owner",owner),"read") == stalled),
      changed.map(owner => stalled.with("owner",owner)).union(Set(lost,restarted)).forall(s => {
        val waiting = s.with("phase","unsubmitted")
        reply(waiting,ticket,"read") == waiting and resume(waiting,scheduled,"unsubmitted") == waiting
      }),
      reply(stalled.with("saved",ticket.with("batch",2)),ticket,"read").phase == "candidate",
    }
  })

  run mixedReplayTest = init.then(take("mixed")).then(take("active")).then(take("lateRead"))
    .then(take("lateWrite")).then(take("idle"))
  run observeReplayTest = init.then(take("wedge")).then(take("observeReply")).then(take("idle"))
  run preflightReplayTest = init.then(take("wedge")).then(take("preflightReply")).then(take("idle"))
    .expect(not(state.pending) and state.stops == 0)
  run beforeReplayTest = init.then(take("wedge")).then(take("beforeSignal")).then(take("idle"))
  run afterReplayTest = init.then(take("wedge")).then(take("afterSignal"))
}
