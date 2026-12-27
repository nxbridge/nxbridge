module claudeMode {



  type Facts = { prefer: str, native: str, child: str }
  type Snapshot = { facts: Facts, plan: str, result: str, waiting: bool, elapsed: int, rows: Set[str] }
  pure val empty = { prefer: "native", native: "none", child: "none" }
  pure val initial = { facts: empty, plan: "", result: "", waiting: false, elapsed: 0, rows: Set() }
  pure val nativeStates = Set("none","intent","bound","live","handback","other")
  pure val childStates = Set("none","worker","starting","closing","gone","other")
  pure val modes = Set("native","child")
  pure val operations = Set("wake","create","copy","restart")
  pure def route(f: Facts, op: str): str = {
    val hasNative = f.native != "none" and f.native != "handback"
    val hasChild = f.child != "none"
    if (Set("other","closing").contains(f.child) or f.native == "other" or (hasNative and hasChild)) "hold"
    else if (op == "copy") {
      if (hasChild or f.native != "none" or f.prefer == "child") "hold" else "native"
    } else if (op == "restart") {
      if (f.child == "worker") "reuseWorker"
      else if (f.native == "live" and f.prefer == "native") "reuseNative"
      else "hold"
    } else if (hasChild) {
      if (op == "wake" and f.child == "gone" and f.prefer == "native" and f.native == "none") "native"
      else if (f.child == "gone") "child"
      else if (f.child == "starting") "hold" else "reuseWorker"
    } else if (f.native == "live") "reuseNative"
    else if (hasNative) "hold"
    else if (op == "create" and f.native == "handback" and f.prefer == "native") "hold"
    else f.prefer
  }
  pure def change(s: Snapshot, f: Facts): Snapshot = { ...s, facts: f, plan: "", result: "" }

  pure def visible(rows: Set[str], waiting: bool, elapsed: int): Set[str] =
    if (waiting and elapsed >= 300) rows.union(Set("self")) else rows.exclude(Set("self"))
  pure def advance(s: Snapshot,e: str): Snapshot = {
    val f = s.facts
    val op = if (e == "commit") "wake" else e
    val choice = if (e == "commit" and (s.plan == "" or route(f,op) != s.plan)) "hold" else route(f,op)
    if (modes.contains(e)) { ...s, facts: { ...f, prefer: e }, result: "" }
    else if (nativeStates.contains(e)) change(s,{ ...f, native: e })
    else if (e == "foreignWorker") change(s,{ ...f, child: "other" })
    else if (e == "clearWorker") change(s,{ ...f, child: "none" })
    else if (childStates.contains(e)) change(s,{ ...f, child: e })
    else if (e == "prepare") { ...s, plan: if (modes.contains(route(f,"wake"))) route(f,"wake") else "", result: "" }
    else if (Set("early","deadline").contains(e)) {
      val elapsed = if (not(s.waiting)) 0 else if (e == "deadline" or s.elapsed >= 300) 300 else 299
      { ...s, elapsed: elapsed, rows: visible(s.rows,s.waiting,elapsed), result: "" }
    }
    else if (operations.contains(op)) {
      val after = if (choice == "native") { ...f, child: "none", native: "intent" }
        else if (choice == "child") { ...f, native: "none", child: "starting" } else f
      val blocked = choice == "hold"
      { facts: after, plan: "", result: choice, waiting: blocked, elapsed: if (blocked) s.elapsed else 0, rows: visible(s.rows,blocked,s.elapsed) }
    } else s
  }
  pure def safe(f: Facts, op: str): bool = {
    val s = { ...initial, facts: f, rows: Set("other") }
    val t = advance(s,op)
    val late = advance(t,"deadline")
    val prepared = advance(s,"prepare")
    and {
      (t.result == "native") implies (f.prefer == "native" and Set("none","handback").contains(f.native)
        and (f.child == "none" or (op == "wake" and f.child == "gone" and f.native == "none"))),
      (t.result == "child") implies ((f.child == "gone" or (f.prefer == "child" and f.child == "none")) and Set("none","handback").contains(f.native) and t.facts.child == "starting"),
      (t.result == "reuseWorker") implies (Set("none","handback").contains(f.native) and f.child == "worker"),
      (f.native == "other" or Set("closing","other").contains(f.child)) implies t.result == "hold",
      (t.result == "hold") implies (t.facts == f and advance(t,"early").rows == s.rows and late.rows == Set("other","self") and advance(late,op).rows == late.rows),
      (t.result != "hold") implies late.rows == s.rows,
      (op == "wake" and f.native == "live" and f.child == "none") implies t.result == "reuseNative",
      (op == "wake" and f.child == "gone" and f.native == "none") implies advance(advance(s,"native"),op).result == "native",
      (op == "wake" and f.child == "none" and f.native == "handback") implies t.result == f.prefer,
      (op == "restart" and f.prefer == "child" and f.native == "live") implies t.result == "hold",
      (op == "copy" and (f.child != "none" or f.native != "none" or f.prefer != "native")) implies t.result == "hold",
      advance(advance(prepared,"starting"),"commit").result == "hold",
      advance(advance(advance(prepared,"foreignWorker"),"commit"),"deadline").rows == Set("self","other"),
      (f.child == "starting") implies t.result == "hold",
      advance(advance(prepared,"intent"),"commit").result == "hold",
      (prepared.plan == "native") implies advance(advance(prepared,"child"),"commit").result == "hold",
      (prepared.plan == "child" and f.child == "none") implies advance(advance(prepared,"native"),"commit").result == "hold",
      modes.contains(t.result) implies not(modes.contains(advance(t,"wake").result)),
    }
  }
  var state: Snapshot
  var event: str
  action init = all { state' = initial, event' = "init" }
  action take(e: str): bool = all { state' = advance(state,e), event' = e }
  run routesTest = init.expect(modes.forall(p => nativeStates.forall(n => childStates.forall(c =>
    operations.forall(op => safe({ prefer: p, native: n, child: c },op))))))
  run uncertainReplayTest = init.then(take("bound")).then(take("child")).then(take("wake"))
    .then(take("early")).then(take("deadline")).then(take("wake")).then(take("live")).then(take("wake"))
  run regainReplayTest = init.then(take("child")).then(take("worker")).then(take("native"))
    .then(take("create")).then(take("wake")).then(take("closing")).then(take("wake")).then(take("gone")).then(take("wake"))
  run holdReplayTest = init.then(take("intent")).then(take("child")).then(take("wake")).then(take("copy"))
    .then(take("live")).then(take("restart")).then(take("worker")).then(take("wake"))
  run competingReplayTest = init.then(take("prepare")).then(take("starting")).then(take("commit")).then(take("copy"))
  run capabilityReplayTest = init.then(take("prepare")).then(take("child")).then(take("commit")).then(take("deadline"))
  run workerRaceTest = init.then(take("child")).then(take("gone")).then(take("wake")).then(take("native")).then(take("wake"))
    .expect(state.result == "hold" and state.facts.child == "starting")
  run handbackReplayTest = init.then(take("handback")).then(take("child")).then(take("wake")).then(take("native")).then(take("wake"))
}
