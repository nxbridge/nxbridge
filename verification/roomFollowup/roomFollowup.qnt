module roomFollowup {



  type Case = { answer: str, laterGroup: bool, worked: bool, phase: str, grant: str }
  type View = { answered: bool, notice: bool, wake: bool }
  pure val start: Case = { answer: "open", laterGroup: false, worked: false, phase: "running", grant: "free" }
  pure val exclusions = Set("ambiguous","unread","watched","gap","via","overflow","noSteps")
  pure val invalidators = Set("close","withdraw","newRequest","rotate","human","leave","prune")
  pure val reports = Set("report","everyone")
  pure val harmless = Set("observer","third","timer","bridge","duplicate","reopen","lateTool","oldTurn")
  pure def eligible(p: Case): bool = p.answer == "B" and p.laterGroup and p.worked
  pure def view(p: Case): View = {
    val active = p.phase == "pending"
    { answered: p.answer == "B", notice: active, wake: active and p.grant == "free" }
  }
  pure def step(p: Case, e: str): Case = {

    if (p.phase == "retired") {
      if (p.answer == "open" and e == "answer") { ...p, answer: "B" }
      else if (p.answer == "open" and Set("fyi","otherWinner").contains(e)) { ...p, answer: "none" }
      else p
    }
    else if (e == "workerBusy") { if (p.answer == "B") { ...p, phase: "retired" } else p }
    else if (invalidators.contains(e) or exclusions.contains(e) or e == "failed") { ...p, phase: "retired" }
    else if (p.phase == "pending") {
      if (reports.contains(e) or e == "pickup") { ...p, phase: "retired" }
      else if (e == "authorBusy") { ...p, grant: "passive" }
      else if (e == "reserve" and view(p).wake) { ...p, grant: "held" }
      else if (p.grant == "held" and e == "unsent") { ...p, grant: "retry" }
      else if (p.grant == "retry" and e == "newAdmission") { ...p, grant: "free" }
      else if (p.grant == "held" and Set("unknown","restart","sent").contains(e)) { ...p, grant: "spent" }
      else p
    }

    else if (e == "otherDuty" or (e == "authorBusy" and p.phase == "stopped")) { ...p, grant: "passive" }
    else if (e == "authorBusy" and p.grant == "free") { ...p, grant: "busy" }
    else if (e == "authorIdle" and p.grant == "busy") { ...p, grant: "free" }
    else if (e == "success") { ...p, phase: if (eligible(p)) "pending" else "retired",
      grant: if (p.grant == "busy") "passive" else p.grant }

    else if (p.phase == "stopped") {
      if (reports.contains(e) or e == "restart") { ...p, phase: "retired" } else p
    }
    else if (e == "stop") { ...p, phase: if (eligible(p)) "stopped" else "retired",
      grant: if (p.grant == "busy") "passive" else p.grant }
    else if (p.answer == "open" and Set("fyi","otherWinner").contains(e)) { ...p, answer: "none" }
    else if (p.answer == "open" and e == "answer") { ...p, answer: "B" }
    else if (reports.contains(e) and p.answer == "B") { ...p, laterGroup: false, worked: false }
    else if (e == "nextModel" and p.answer == "B") { ...p, laterGroup: true }
    else if (e == "work" and p.laterGroup) { ...p, worked: true }
    else p
  }

  pure val answered = step(start,"answer")
  pure val worked = step(step(answered,"nextModel"),"work")
  pure val done = step(worked,"success")
  pure val reserved = step(done,"reserve")
  var subject: Case
  var event: str
  var state: View
  action init = all { subject' = start, event' = "init", state' = view(start) }
  action take(e: str): bool = {
    val advanced = step(subject,e)
    all { subject' = advanced, event' = e, state' = view(advanced) }
  }

  pure val events = invalidators.union(exclusions).union(reports).union(harmless).union(Set(
    "answer","otherWinner","fyi","success","failed","stop","workerBusy","authorBusy","authorIdle","otherDuty","nextModel",
    "work","reserve","unknown","restart","sent","unsent","newAdmission","pickup"))
  pure def expand(xs: Set[Case]): Set[Case] = xs.union(xs.map(p => events.map(e => step(p,e))).flatten())
  pure val cases = 1.to(9).fold(Set(start),(xs,_) => expand(xs))
  run invariantTest = init.expect(all {
    expand(cases) == cases,
    cases.forall(p => events.forall(e => {
      val t = step(p,e)
      all {
        (p.answer != "open") implies t.answer == p.answer,
        view(t).wake implies (view(t).notice and eligible(t) and t.grant == "free"),
        (not(view(p).notice) and view(t).notice) implies (e == "success" and eligible(p)),
        (p.phase == "retired") implies t.phase == "retired",
        (e == "workerBusy") implies (if (p.answer == "B") t.phase == "retired" else t == p),
        Set("spent","passive").contains(p.grant) implies not(view(t).wake),
        reports.contains(e) implies not(view(step(step(t,"work"),"success")).notice),
        harmless.contains(e) implies t == p
      }
    }))
  })
  run precisionTest = init.expect(all {
    view(done).notice, view(done).wake,
    Set("fyi","otherWinner").forall(e => not(view(step(step(step(step(step(start,e),"answer"),"nextModel"),"work"),"success")).notice)),
    not(view(step(step(answered,"work"),"success")).notice),
    not(view(step(step(worked,"failed"),"success")).notice),
    not(view(step(step(step(answered,"stop"),"work"),"success")).notice),
    not(view(step(step(step(worked,"stop"),"restart"),"success")).notice),
    not(view(step(step(step(step(worked,"stop"),"authorBusy"),"authorIdle"),"success")).wake)
  })
  run irreversibleTest = init.expect({
    val sources = Set(start,answered,worked,step(worked,"stop"),done,reserved)
    sources.forall(p => invalidators.union(exclusions).forall(e => {
      val cancelled = step(p,e)
      all {
        view(cancelled).answered == view(p).answered, not(view(cancelled).notice),
        events.forall(after => step(cancelled,after).phase == "retired"),
        view(step(cancelled,"answer")).answered
      }
    }))
  })

  run singleUseTest = init.expect(all {
    view(step(step(reserved,"unsent"),"newAdmission")).wake,
    Set("unknown","restart","sent","authorBusy").forall(e => {
      val spent = step(reserved,e)
      all {
        not(view(spent).wake),
        harmless.union(Set("reserve","success","restart","unsent","newAdmission")).forall(later => step(spent,later) == spent)
      }
    }),
    reports.union(Set("pickup")).forall(e => not(view(step(step(done,e),"success")).notice))
  })
  run orderedReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work")).then(take("third"))
    .then(take("stop")).then(take("success")).then(take("success")).then(take("reserve"))
    .then(take("unsent")).then(take("newAdmission")).then(take("reserve")).then(take("unknown")).then(take("restart"))
    .then(take("success")).expect(state.answered and not(state.wake))
  run parallelReplayTest = init.then(take("answer")).then(take("work")).then(take("success"))
    .expect(state.answered and not(state.notice))
  run laterReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work")).then(take("report"))
    .then(take("nextModel")).then(take("work")).then(take("everyone")).then(take("work"))
    .then(take("success")).expect(state.answered and not(state.notice))
  run reworkReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work")).then(take("report"))
    .then(take("nextModel")).then(take("work")).then(take("lateTool")).then(take("success")).expect(state.wake)
    .then(take("report")).then(take("success")).expect(state.answered and not(state.notice))
  run cancellationReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work")).then(take("success"))
    .then(take("newRequest")).then(take("success")).expect(state.answered and not(state.notice))
  run closureReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work")).then(take("success"))
    .then(take("close")).then(take("reopen")).then(take("success")).expect(state.answered and not(state.notice))
  run mixedReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work")).then(take("ambiguous"))
    .then(take("success")).expect(state.answered and not(state.notice))
  run idleReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work")).then(take("stop"))
    .then(take("authorBusy")).then(take("authorIdle")).then(take("success")).expect(state.notice and not(state.wake))
  run busyReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work")).then(take("success"))
    .then(take("workerBusy")).then(take("success")).expect(state.answered and not(state.notice))
  run earlierContactReplayTest = init.then(take("newRequest")).then(take("answer")).then(take("nextModel"))
    .then(take("work")).then(take("success")).expect(state.answered and not(state.notice))
  run earlyCloseReplayTest = init.then(take("close")).then(take("reopen")).then(take("answer"))
    .then(take("nextModel")).then(take("work")).then(take("success")).expect(state.answered and not(state.notice))
  run inputReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work"))
    .then(take("human")).then(take("stop")).then(take("success")).expect(state.answered and not(state.notice))
  run availableReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work"))
    .then(take("authorBusy")).then(take("authorIdle")).then(take("success")).expect(state.wake)
  run occupiedReplayTest = init.then(take("answer")).then(take("nextModel")).then(take("work"))
    .then(take("authorBusy")).then(take("success")).then(take("authorIdle")).expect(state.notice and not(state.wake))
  run rotationReplayTest = init.then(take("rotate")).then(take("answer")).then(take("nextModel"))
    .then(take("work")).then(take("success")).expect(state.answered and not(state.notice))
  run initialWorkReplayTest = init.then(take("workerBusy")).then(take("answer")).then(take("nextModel"))
    .then(take("work")).then(take("success")).expect(state.answered and state.wake)
}
