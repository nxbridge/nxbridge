

module embeddedWindow {
  type Lease = { peer: int, session: int, epoch: int, pid: int, started: int }
  type Route = { lease: Lease, epoch: int, revision: int, format: int }
  type Native = { pid: int, started: int, format: int }
  type Status = { active: bool, bound: bool, state: str, interrupted: bool }
  type Window = {
    route: Route, binding: Lease, native: Native, status: Status, host: str, kind: str, mode: str, processKind: str,
    user: bool, enabled: bool, joined: bool, takeover: bool, changing: bool, pending: bool, daemon: bool, unique: bool
  }
  type Batch = { older: Set[Route], newer: Set[Route] }
  type Book = { older: Window, newer: Window, sample: Batch, probed: int, stopped: bool }
  type View = { older: Status, newer: Status, probed: int }
  pure val busy = { active: true, bound: true, state: "busy", interrupted: false }
  pure val offline = { active: false, bound: false, state: "offline", interrupted: false }

  pure val noNative = { pid: 0, started: 0, format: 0 }
  pure def window(id: int): Window = {
    val lease = { peer: id, session: 1, epoch: id, pid: 10+id, started: 20+id }
    { route: { lease: lease, epoch: id, revision: 0, format: if (id == 2) 1 else 0 }, binding: lease, native: noNative, status: busy,
      host: "codex", kind: if (id == 1) "fork" else "root", mode: "embedded", processKind: if (id == 1) "" else "foreground",
      user: true, enabled: true, joined: false, takeover: false, changing: false, pending: false, daemon: false, unique: true }
  }
  pure val emptyBatch: Batch = { older: Set(), newer: Set() }
  pure val initial = { older: window(1), newer: window(2), sample: emptyBatch, probed: 0, stopped: false }
  pure val results = Set("alive","unknown","dead")
  pure val events = results.union(Set("days","probe","bothDead","reconnect","rebind","mismatch","join","transition","stop",
    "interrupt","pausedExit","adopt"))

  pure def consistent(w: Window): bool =
    w.native == noNative or (w.native.pid == w.route.lease.pid and w.native.started == w.route.lease.started and
      (w.native.format == 0 or w.route.format == 0 or w.native.format == w.route.format))

  pure def request(w: Window): Route =
    if (w.native == noNative) w.route else w.route.with("format",w.native.format)
  pure def eligible(w: Window): bool =
    w.host == "codex" and w.user and w.enabled and Set("root","fork").contains(w.kind) and
    w.mode == "embedded" and w.processKind != "app-server" and not(w.daemon or w.pending) and
    not(w.joined or w.takeover or w.changing) and w.unique and w.status.active and w.status.bound and
    w.binding == w.route.lease and w.binding.epoch != 0 and w.binding.session != 0 and
    w.binding.pid != 0 and w.binding.started != 0 and consistent(w)



  pure def candidate(w: Window): Set[Route] = if (eligible(w)) Set(request(w)) else Set()
  pure def capture(s: Book): Book = {
    val rows = { older: candidate(s.older), newer: candidate(s.newer) }
    if (s.stopped or s.sample != emptyBatch) s
    else { ...s, sample: rows, probed: s.probed+rows.older.size()+rows.newer.size() }
  }
  pure def settle(w: Window, sample: Set[Route], verdict: str): Window =
    if (verdict == "dead" and eligible(w) and sample.contains(request(w)))
      w.with("status",offline.with("interrupted",w.status.interrupted))
    else w
  pure def finish(s: Book, a: str, b: str): Book =
    if (s.stopped) s.with("sample",emptyBatch)
    else { ...s, older: settle(s.older,s.sample.older,a), newer: settle(s.newer,s.sample.newer,b), sample: emptyBatch }

  pure def pausedExit(s: Book): Book = {
    val w = s.older
    val rows = candidate(w)
    if (s.stopped or w.status.state != "paused") s
    else { ...s, older: settle(w,rows,"dead"), probed: s.probed+rows.size() }
  }
  pure def rebound(w: Window, lease: Lease): Window =
    { ...w, route: w.route.with("lease",lease), binding: lease }
  pure def change(w: Window, e: str): Window = {
    val lease = w.binding
    val renewed = w.with("route",w.route.with("revision",w.route.revision+1))
    if (e == "join") w.with("joined",true)
    else if (e == "transition") w.with("changing",true)
    else if (e == "interrupt") w.with("status",{ ...w.status, state: "paused", interrupted: true })

    else if (e == "adopt") rebound(w,lease.with("peer",3))

    else if (e == "reconnect") renewed
    else if (e == "rebind") rebound(renewed,lease.with("epoch",lease.epoch+1))
    else if (e == "mismatch") w.with("route",w.route.with("lease",lease.with("started",lease.started+1)))
    else w
  }
  pure def advance(s: Book, e: str): Book = {
    if (e == "probe") capture(s)
    else if (results.contains(e)) finish(s,e,"alive")
    else if (e == "bothDead") finish(s,"dead","dead")
    else if (e == "stop") s.with("stopped",true)
    else if (e == "pausedExit") pausedExit(s)
    else if (e == "days" or not(s.older.status.active)) s
    else s.with("older",change(s.older,e))
  }
  pure def project(s: Book): View = { older: s.older.status, newer: s.newer.status, probed: s.probed }


  pure def nativeOf(w: Window, format: int): Native =
    { pid: w.route.lease.pid, started: w.route.lease.started, format: format }
  pure def excluded(w: Window): Set[Window] = Set(
    w.with("host","claude"),w.with("kind","subagent"),w.with("user",false),w.with("enabled",false),
    w.with("joined",true),w.with("takeover",true),w.with("changing",true),w.with("unique",false),
    w.with("mode","app-server"),w.with("processKind","app-server"),w.with("daemon",true),w.with("pending",true),
    w.with("status",busy.with("active",false)),w.with("status",busy.with("bound",false)),
    rebound(w,w.binding.with("session",0)),rebound(w,w.binding.with("epoch",0)),
    rebound(w,w.binding.with("pid",0)),rebound(w,w.binding.with("started",0)),
    w.with("binding",w.binding.with("peer",0)),w.with("binding",w.binding.with("session",2)),
    w.with("binding",w.binding.with("epoch",3)),w.with("binding",w.binding.with("pid",1)),change(w,"mismatch"),
    w.with("native",nativeOf(w,0).with("pid",1)),w.with("native",nativeOf(w,0).with("started",1)),
    { ...w, route: w.route.with("format",1), native: nativeOf(w,2) })
  pure def replacements(w: Window): Set[Window] = Set(
    change(w,"adopt"),rebound(w,w.binding.with("session",2)),
    rebound(w,w.binding.with("epoch",3)),rebound(w,w.binding.with("pid",13)),rebound(w,w.binding.with("started",23)),
    w.with("route",w.route.with("format",2)),w.with("route",w.route.with("epoch",3)),change(w,"reconnect"))

  var book: Book
  var state: View
  var event: str
  action init = all { book' = initial, state' = project(initial), event' = "init" }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }
  run admissionTest = init.expect(Set(initial.older,initial.newer).forall(w => {
    val prior = Set(w.route)
    all {
      candidate(w) == prior and settle(w,prior,"dead").status == offline,
      excluded(w).forall(t => candidate(t) == Set() and settle(t,Set(request(t)),"dead") == t and settle(t,prior,"dead") == t),
      replacements(w).forall(t => eligible(t) and settle(t,prior,"dead") == t and settle(t,Set(t.route),"dead").status == offline),
      Set(0,1).forall(f => {
        val nested = w.with("native",nativeOf(w,f))
        val row = Set(w.route.with("format",f))
        all {
          candidate(nested) == row and settle(nested,row,"dead").status == offline,
          f == w.route.format or settle(nested,prior,"dead") == nested,
        }
      }),
    }
  }))
  run independentTest = init.expect({
    val started = capture(initial)
    val stopped = advance(started,"stop")
    val adopted = advance(started,"adopt")
    val afterAdoption = finish(adopted,"dead","dead")
    all {
      started.probed == 2 and advance(initial,"days") == initial,
      finish(initial,"dead","dead") == initial,
      finish(stopped,"dead","dead") == stopped.with("sample",emptyBatch),
      afterAdoption.older == adopted.older and afterAdoption.newer.status == offline,
      results.forall(a => results.forall(b => {
        val done = finish(started,a,b)
        val more = capture(done)
        val closed = finish(more,"dead","dead")
        all {
          done.older == (if (a == "dead") initial.older.with("status",offline) else initial.older),
          done.newer == (if (b == "dead") initial.newer.with("status",offline) else initial.newer),
          more.probed == 2+(if (a == "dead") 0 else 1)+(if (b == "dead") 0 else 1),
          closed.older.status == offline and closed.newer.status == offline,
        }
      })),
    }
  })
  run interruptedExitTest = init.expect({
    val waiting = advance(capture(initial),"interrupt")
    val first = pausedExit(waiting)
    val closed = offline.with("interrupted",true)
    all {
      first.older.status == closed and first.newer == initial.newer,
      finish(first,"dead","alive") == first.with("sample",emptyBatch),
      finish(waiting,"dead","alive").older.status == closed,
      finish(waiting,"unknown","alive").older == waiting.older,
    }
  })

  run latePausedProbeTest = init.expect({
    val waiting = capture(advance(initial,"interrupt"))
    all {
      waiting.sample.older == Set(initial.older.route),
      finish(waiting,"dead","alive").older.status == offline.with("interrupted",true),
      Set("rebind","transition","stop").forall(e => {
        val current = advance(waiting,e)
        finish(current,"dead","alive") == current.with("sample",emptyBatch)
      }),
    }
  })

  run adoptionReplayTest = init.then(take("probe")).then(take("adopt")).then(take("bothDead"))
  run interruptedReplayTest = init.then(take("probe")).then(take("interrupt")).then(take("dead"))
  run pausedReplayTest = init.then(take("probe")).then(take("interrupt")).then(take("pausedExit")).then(take("dead"))
  run siblingsReplayTest = init.then(take("days")).then(take("probe")).then(take("unknown"))
    .then(take("probe")).then(take("alive")).then(take("probe")).then(take("dead"))
    .then(take("probe")).then(take("alive"))
  run renewalReplayTest = init.then(take("probe")).then(take("reconnect")).then(take("dead"))
    .then(take("probe")).then(take("rebind")).then(take("dead")).then(take("probe")).then(take("dead"))
  run joinedReplayTest = init.then(take("probe")).then(take("join")).then(take("dead"))
    .then(take("probe")).then(take("bothDead"))
  run generationReplayTest = init.then(take("probe")).then(take("mismatch")).then(take("dead"))
    .then(take("probe")).then(take("bothDead"))
  run transitionReplayTest = init.then(take("probe")).then(take("transition")).then(take("bothDead"))
  run stoppedReplayTest = init.then(take("probe")).then(take("stop")).then(take("bothDead"))
}
