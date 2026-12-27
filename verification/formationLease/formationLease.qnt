module formationLease {


  type Lease = { id: int, surface: str, bridge: int, epoch: int, version: int }
  type Plan = {
    status: str, version: int, draft: str, elapsed: bool, bridge: int, epoch: int, ui: bool,
    issued: int, lease: Lease, stale: Lease, admitted: Lease, receipt: Lease, inbox: List[str]
  }
  type View = { status: str, version: int, terminal: bool, deliveries: int }
  pure val empty = { id: 0, surface: "", bridge: 0, epoch: 0, version: 0 }
  pure val start: Plan = {
    status: "none", version: 0, draft: "", elapsed: false, bridge: 1, epoch: 1, ui: true,
    issued: 0, lease: empty, stale: empty, admitted: empty, receipt: empty, inbox: []
  }
  pure val surfaces = Set("terminal","mcp")
  pure def usable(p: Plan, l: Lease): bool =
    l.id > 0 and (l.surface == "terminal" or (l.surface == "mcp" and p.ui and l.bridge == p.bridge and l.epoch == p.epoch))
  pure def waiting(p: Plan): bool = p.status == "pending" and not(p.elapsed)
  pure def view(p: Plan): View = {
    status: if (p.status == "pending" and p.elapsed) "expired" else p.status, version: p.version,
    terminal: waiting(p) and not(usable(p,p.lease)), deliveries: p.inbox.length()
  }

  pure def connect(p: Plan, bridge: int, ui: bool): Plan =
    if (p.bridge == bridge and p.ui == ui) p
    else { ...p, bridge: bridge, ui: ui, epoch: p.epoch + 1,
      stale: if (p.lease.surface == "mcp" and usable(p,p.lease)) p.lease else p.stale }
  pure def current(p: Plan, proof: Lease): bool =
    p.status == "pending" and usable(p,proof) and proof == p.lease and proof.version == p.version

  pure def begin(p: Plan, proof: Lease): Plan =
    if (waiting(p) and current(p,proof)) { ...p, admitted: proof } else p
  pure def finish(p: Plan): Plan =
    if (not(current(p,p.admitted))) p
    else { ...p, status: "committed", receipt: p.admitted, lease: empty, admitted: empty, inbox: p.inbox.append(p.draft) }
  pure def commit(p: Plan, proof: Lease): Plan =
    if (waiting(p) and current(p,proof)) finish(begin(p,proof)) else p
  pure def release(p: Plan, proof: Lease): Plan =
    if (usable(p,proof) and proof == p.lease) { ...p, lease: empty } else p

  pure def replay(p: Plan, proof: Lease, selection: str): str =
    if (p.receipt == empty) "none"
    else if (proof.id == p.receipt.id and proof.version == p.receipt.version and selection == "attach") "receipt" else "conflict"
  pure def send(p: Plan, body: str, sameCall: bool): str =
    if (sameCall and body != p.draft) "conflict"
    else if (sameCall) (if (p.receipt != empty) "receipt" else "plan")
    else if (waiting(p)) (if (usable(p,p.lease)) "formation_pending" else "pending_draft")
    else "new"
  pure def step(p: Plan, e: str): Plan =
    if (e == "send" and p.status == "none") { ...p, status: "pending", version: 1, draft: "A" }
    else if (e == "disconnect") connect(p,p.bridge+1,false)
    else if (e == "reconnect") connect(p,p.bridge,true)
    else if (e == "back") connect(p,p.stale.bridge,true)
    else if (e == "expire") { ...p, elapsed: true }
    else if (e == "second" and send(p,"B",false) == "new" and p.status == "committed") { ...p, inbox: p.inbox.append("B") }
    else if (e == "stale") commit(p,p.stale)
    else if (e == "rewrap") commit(p,{ ...p.stale, bridge: p.bridge, epoch: p.epoch })
    else if (e == "release") release(p,p.lease)
    else if (e == "commit") commit(p,p.lease)
    else if (not(waiting(p))) p
    else if (surfaces.contains(e) and (e == "terminal" or p.ui)) {
      val lease = { id: p.issued + 1, surface: e, bridge: p.bridge, epoch: p.epoch, version: p.version }
      { ...p, issued: lease.id, lease: lease }
    }
    else if (e == "edit" or (e == "refresh" and not(usable(p,p.lease)))) { ...p, version: p.version + 1 }
    else p

  pure val pending = step(start,"send")
  var plan: Plan
  var event: str
  var state: View
  action init = all { plan' = start, event' = "init", state' = view(start) }
  action take(e: str): bool = {
    val advanced = step(plan,e)
    all { plan' = advanced, event' = e, state' = view(advanced) }
  }

  run bindingTest = init.expect(surfaces.forall(host => {
    val held = step(pending,host)
    val later = step(held,"disconnect")
    val edited = step(held,"edit")
    all {
      not(view(held).terminal), step(held,"refresh") == held,
      view(step(held,"release")).terminal,
      view(later).terminal == (host == "mcp"),
      commit(later,held.lease).inbox.length() == (if (host == "mcp") 0 else 1),
      commit(edited,held.lease) == edited, view(release(edited,held.lease)).terminal,
      surfaces.forall(other => {
        val advanced = step(held,other)
        val renewed = step(step(step(held,"release"),"refresh"),other)
        all {
          commit(advanced,held.lease) == advanced, release(advanced,held.lease) == advanced,
          commit(renewed,held.lease) == renewed,
          commit(advanced,advanced.lease).inbox == ["A"]
        }
      })
    }
  }))
  run admissionTest = init.expect(surfaces.forall(host => {
    val held = step(pending,host)
    val checking = begin(held,held.lease)
    val expired = step(held,"expire")
    all {
      finish(step(checking,"expire")).inbox == ["A"],
      finish(begin(expired,held.lease)).inbox == [],
      finish(step(checking,"disconnect")).inbox.length() == (if (host == "mcp") 0 else 1),
      Set("terminal","mcp","edit","release").forall(e => finish(step(checking,e)).inbox == [])
    }
  }))
  run receiptTest = init.expect({
    val held = step(pending,"mcp")
    val claimed = step(held,"terminal")
    val done = step(claimed,"commit")
    all {
      send(held,"A",true) == "plan", send(held,"B",false) == "formation_pending", send(held,"B",true) == "conflict",
      send(step(held,"disconnect"),"B",false) == "pending_draft", send(step(held,"expire"),"A",true) == "plan",
      send(done,"A",true) == "receipt", send(done,"B",true) == "conflict",
      replay(done,claimed.lease,"attach") == "receipt", replay(done,claimed.lease,"create") == "conflict",
      replay(done,held.lease,"attach") == "conflict", replay(done,{ ...claimed.lease, version: 2 },"attach") == "conflict",
      step(done,"commit") == done, step(done,"second").inbox == ["A","B"]
    }
  })
  run spanTest = init.expect({
    val held = step(pending,"mcp")
    val lost = connect(held,held.bridge,false)
    val restored = step(lost,"reconnect")
    val returned = step(step(begin(held,held.lease),"disconnect"),"back")
    all {
      connect(held,held.bridge,true) == held,
      view(restored).terminal, step(restored,"stale") == restored, release(restored,held.lease) == restored,
      view(returned).terminal, finish(returned).inbox == [], step(returned,"rewrap") == returned,
      step(step(returned,"mcp"),"commit").inbox == ["A"]
    }
  })
  run handoffReplayTest = init.then(take("send")).then(take("terminal")).then(take("refresh"))
    .then(take("retry")).then(take("second")).then(take("release")).expect(state.terminal)
    .then(take("mcp")).then(take("commit")).then(take("retry")).then(take("commit"))
    .expect(state.deliveries == 1 and state.version == 1 and plan.inbox == ["A"])
  run reconnectReplayTest = init.then(take("send")).then(take("mcp")).then(take("refresh"))
    .then(take("disconnect")).then(take("stale")).expect(state.terminal and state.deliveries == 0)
    .then(take("terminal")).then(take("stale")).then(take("commit")).then(take("retry")).expect(plan.inbox == ["A"])
  run reclaimReplayTest = init.then(take("send")).then(take("mcp")).then(take("disconnect"))
    .then(take("reconnect")).then(take("rewrap")).expect(state.terminal and state.deliveries == 0)
    .then(take("mcp")).then(take("stale")).then(take("commit")).expect(plan.inbox == ["A"])
  run abaReplayTest = init.then(take("send")).then(take("mcp")).then(take("disconnect")).then(take("back"))
    .then(take("stale")).expect(state.terminal and state.deliveries == 0)
    .then(take("second")).then(take("refresh")).expect(state.version == 2 and state.terminal)
    .then(take("terminal")).then(take("commit")).expect(plan.inbox == ["A"] and state.version == 2)
  run expiryReplayTest = init.then(take("send")).then(take("terminal")).then(take("expire"))
    .then(take("retry")).then(take("commit")).expect(state.status == "expired" and state.deliveries == 0 and not(state.terminal))
}
