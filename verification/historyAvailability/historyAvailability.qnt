module historyAvailability {


  type Evidence = { epoch: int, failure: bool, probe: int, result: str, checkingMs: int, work: Set[str], wakes: int }
  type View = { missing: bool, held: bool, row: str, retained: bool, waiting: bool, wakes: int }
  pure val start = { epoch: 1, failure: true, probe: 0, result: "checking", checkingMs: 0, work: Set(), wakes: 0 }
  pure def held(s: Evidence): bool = Set("checking","absent").contains(s.result)
  pure val workKinds = Set("send","unknownDelivery","owed","question","child","activity")
  pure val reset = Set("registration","newRoute","rejoin","newSession","released","authority")
  pure val inconclusive = Set("unreadable","ambiguous","directoryGone","busy","wrongHome")
  pure def finish(s: Evidence,token: int,result: str): Evidence =
    if (s.probe == 0 or s.probe != token or s.epoch != token) s
    else { ...s, probe: 0, result: if (inconclusive.contains(result)) "unknown" else result }
  pure def step(s: Evidence,e: str): Evidence =
    if (reset.contains(e)) { ...s, work: if (e == "rejoin") Set() else s.work, epoch: s.epoch+1, failure: false, result: "", checkingMs: 0 }
    else if (e == "restart" or e == "failure")
      { ...s, epoch: s.epoch+1, failure: e == "failure" or s.failure, checkingMs: 0,
        result: if (e == "failure" or s.failure) "checking" else "" }
    else if (s.result == "checking" and Set("almost","tick").contains(e))
      { ...s, checkingMs: s.checkingMs + (if (e == "almost") 299999 else 1) }
    else if (e == "begin" and s.failure) { ...s, epoch: s.epoch+1, probe: s.epoch+1 }
    else if (inconclusive.contains(e) or e == "absent" or e == "found") finish(s,s.probe,e)
    else if (workKinds.contains(e)) { ...s, work: s.work.union(Set(e)) }
    else if (e == "wake" and s.work.contains("send") and s.result == "found") { ...s, wakes: s.wakes+1 }
    else if (e == "settled") { ...s, work: s.work.exclude(Set("send")) }
    else s
  pure def view(s: Evidence): View = {
    val missing = s.result == "absent"
    {
      missing: missing, held: held(s), wakes: s.wakes,
      row: if (missing and s.work.size() > 0) "recover"
        else if (s.result == "unknown" or (s.result == "checking" and s.checkingMs >= 300000)) "check" else "",
      retained: s.work.contains("send"), waiting: s.work.contains("owed")
    }
  }
  pure val reading = step(start,"begin")
  pure val lost = step(reading,"absent")
  var entry: Evidence
  var event: str
  var state: View
  action init = all { entry' = start, event' = "init", state' = view(start) }
  action take(e: str): bool = {
    val advanced = step(entry,e)
    all { entry' = advanced, event' = e, state' = view(advanced) }
  }
  run evidenceTest = init.expect(all {
    inconclusive.forall(e => not(view(step(reading,e)).missing)),
    reset.union(Set("restart","failure")).forall(e => {
      val moved = step(reading,e)
      step(moved,"absent") == moved and not(view(step(lost,e)).missing)
    }),
    Set("restart","failure","begin").forall(e => {
      val again = step(step(reading,e),"begin")
      finish(again,reading.probe,"absent") == again and finish(again,reading.probe,"found") == again
    }),
    not(view(step(start,"absent")).missing),
    view(step(step(lost,"begin"),"found")).held == false
  })
  run workTest = init.expect(workKinds.forall(e => {
    val busy = step(lost,e)
    val restarted = step(busy,"restart")
    val restored = step(step(restarted,"begin"),"absent")
    all {
      view(busy).row == "recover", view(busy).held, view(busy).waiting == (e == "owed"),
      view(restarted).held, view(busy) == view(restored), view(step(busy,"settled")).row == (if (e == "send") "" else "recover"),
      view(step(restored,"wake")) == view(busy), step(restarted,"wake").wakes == 0,
      step(step(step(busy,"begin"),"found"),"wake").wakes == (if (e == "send") 1 else 0)
    }
  }))
  run concurrentWorkTest = init.expect({
    val pending = step(step(lost,"send"),"owed")
    val after = step(step(step(pending,"restart"),"begin"),"absent")
    all {
      view(after).retained, view(after).waiting, step(after,"wake").wakes == 0,
      not(view(step(after,"settled")).retained), view(step(after,"settled")).waiting,
      view(step(after,"rejoin")).row == "", not(view(step(after,"rejoin")).retained),
      view(step(after,"registration")).retained
    }
  })

  run checkingReplayTest = init.then(take("almost")).then(take("begin")).then(take("tick"))
    .expect(state.held and state.row == "check").then(take("absent")).then(take("restart"))
    .then(take("begin")).then(take("almost")).expect(state.held and state.row == "")
    .then(take("tick")).then(take("found")).expect(not(state.held) and state.row == "")
  run arrivalReplayTest = init.then(take("begin")).then(take("absent")).then(take("restart"))
    .then(take("begin")).then(take("absent")).then(take("send")).then(take("wake"))
    .then(take("restart")).then(take("begin")).then(take("absent")).then(take("settled"))
    .then(take("begin")).then(take("found")).expect(not(state.held) and state.wakes == 0 and not(state.retained))
  run uncertainReplayTest = init.then(take("begin")).then(take("directoryGone"))
    .then(take("begin")).then(take("absent")).then(take("begin")).then(take("newRoute")).then(take("absent")).expect(not(state.missing) and not(state.held))
}
