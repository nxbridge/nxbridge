





module refreshDelivery {
  type Gate = { recordKind:str, other:str, proof:str, aged:bool, stopped:bool }


  pure val items = Set("none","unsent","attempted","partial","parkedPartial","sending","hiddenSending","held","archivedHeld","unknown","retired","prior","unattributed",
    "direct","continuation","wake","retryWake","uncertainWake","childCopy","priorWake","orphanWake")
  pure val others = Set("idle","active","queue","submitting","child","handoff","replaced")
  pure val evidence = Set("history","terminal","priorAbsent","priorExit")

  pure val events = items.union(others).union(evidence).union(Set("quiet","receipt","continued","stop","park","changed","reopen","hidden","timeout","oldResult","probe","recheck"))

  pure def retireOnly(kind:str,complete:bool,idle:bool,same:bool):bool =
    Set("unknown","partial","parkedPartial").contains(kind) and complete and idle and same
  pure val initial = {recordKind:"none",other:"idle",proof:"none",aged:false,stopped:false}
  pure def need(recordKind:str):str =
    if (Set("none","unsent","archivedHeld","retired").contains(recordKind)) "none"
    else if (recordKind=="prior") "priorAbsent"
    else if (recordKind=="priorWake") "priorExit"
    else if (recordKind=="unknown" or recordKind=="direct") "history"
    else if (recordKind=="wake" or recordKind=="retryWake") "terminal"
    else "blocked"
  pure def reason(s:Gate):str =
    if (s.stopped) "none"
    else if (s.other!="idle") s.other
    else if (need(s.recordKind)==s.proof) "none"
    else s.recordKind
  pure def row(s:Gate):str = if (s.aged) reason(s) else "none"
  pure def keepParked(s:Gate,e:str):bool = s.proof=="parked" and e!="changed" and e!="replaced"
    and (not(items.contains(e)) or e=="orphanWake")
  pure def advance(s:Gate,e:str):Gate =
    if (s.stopped) s
    else if (keepParked(s,e)) s.with("other",if (others.contains(e)) e else s.other).with("aged",s.aged or e=="quiet")
    else if (s.recordKind=="partial" and e=="park") s.with("recordKind","parkedPartial")
    else if (Set("partial","parkedPartial").contains(s.recordKind) and e=="unknown") s
    else if (items.contains(e)) s.with("recordKind",e).with("proof","none")
    else if (others.contains(e) and e!=s.other) s.with("other",e).with("proof","none")
    else if (e=="changed") s.with("proof","none").with("recordKind",if (s.recordKind=="retired") "unknown" else if (s.recordKind=="unsent") "attempted" else s.recordKind)
    else if (e=="reopen") s.with("proof","none").with("recordKind",if (s.recordKind=="archivedHeld") "held" else s.recordKind)
    else if (e=="receipt" and s.recordKind=="direct") s.with("proof","none").with("recordKind","continuation")
    else if (e=="continued" and s.recordKind=="continuation") s.with("recordKind","none")
    else if (e=="hidden" and s.recordKind=="sending") s.with("recordKind","hiddenSending")
    else if (e=="quiet") s.with("aged",true)
    else if (e=="probe" and s.other=="idle" and s.proof=="none" and s.recordKind=="priorWake") s.with("proof","retry")
    else if (e=="probe" and s.other=="idle" and s.proof=="none" and s.recordKind=="orphanWake") s.with("proof","parked")
    else if (e=="recheck" and s.proof=="retry") s.with("proof","none")
    else if (e=="stop" and reason(s)=="none") s.with("stopped",true)
    else if (evidence.contains(e) and s.other=="idle" and need(s.recordKind)==e) s.with("proof",e)
    else s
  pure def legal(s:Gate,e:str):bool = {
    val t = advance(s,e)
    val eligible = s.other=="idle" and any {
      Set("none","unsent","retired","archivedHeld").contains(s.recordKind),
      Set("direct","unknown").contains(s.recordKind) and s.proof=="history",
      Set("wake","retryWake").contains(s.recordKind) and s.proof=="terminal",
      s.recordKind=="prior" and s.proof=="priorAbsent",
      s.recordKind=="priorWake" and s.proof=="priorExit"
    }
    all {
      (e=="stop" and not(s.stopped)) implies (t.stopped==eligible and t.recordKind==s.recordKind),
      (Set("partial","parkedPartial").contains(s.recordKind) and Set("park","unknown","history").contains(e)) implies not(advance(t,"stop").stopped),
      (s.recordKind=="unsent" and s.other=="idle") implies advance(s,"stop").stopped,
      (e=="oldResult" or e=="timeout") implies t==s,
      (s.proof=="parked" and e!="changed" and e!="replaced" and t.recordKind=="orphanWake") implies t.proof=="parked",
      (s.proof=="retry" and e=="recheck") implies t.proof=="none",
      (s.other=="idle" and e=="probe" and s.recordKind=="orphanWake") implies t.proof=="parked",
      (s.other=="idle" and e=="probe" and s.recordKind=="priorWake" and s.proof=="none") implies t.proof=="retry",
      (s.proof!="none" and e=="probe") implies t==s,
      (s.recordKind=="orphanWake" or s.recordKind=="priorWake" and s.proof!="priorExit") implies not(advance(s,"stop").stopped),
      (e=="reopen" or e=="changed" or (others.contains(e) and e!=s.other) or items.contains(e)) implies (t.proof=="none" or keepParked(s,e) or s.stopped),
      (s.other!="idle" and evidence.contains(e)) implies t==s,
      (not(eligible) and not(s.stopped)) implies row(advance(s,"quiet"))!="none",
      (t.aged and reason(t)!="none") implies row(t)==reason(t),
      (e=="receipt" and s.recordKind=="direct" and not(s.stopped)) implies (not(advance(t,"stop").stopped) and t.recordKind=="continuation"),
      (e=="changed" and Set("retired","unsent").contains(s.recordKind) and not(s.stopped)) implies not(advance(t,"stop").stopped),
      (e=="reopen" and s.recordKind=="archivedHeld" and not(s.stopped)) implies not(advance(t,"stop").stopped),
      (e=="hidden") implies (advance(s,"stop").stopped==advance(t,"stop").stopped),
      (e=="none" and s.other=="idle") implies advance(t,"stop").stopped,
      (s.stopped or (e!="stop" and not(s.stopped))) implies t.stopped==s.stopped,
    }
  }

  pure val states = items.map(recordKind=>others.map(other=>Set(true,false).map(aged=>{
    val base = {recordKind:recordKind,other:other,aged:aged,proof:"none",stopped:false}
    val checked = if (other=="idle" and evidence.contains(need(recordKind))) base.with("proof",need(recordKind)) else base
    val parked = if (recordKind=="orphanWake" and other!="replaced") base.with("proof","parked") else base
    Set(base,checked,advance(checked,"stop"),advance(base,"probe"),parked)
  }).flatten()).flatten()).flatten()
  var state:Gate
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(states.contains(initial) and states.forall(s=>events.forall(e=>
    states.contains(advance(s,e)) and legal(s,e))) and items.filter(k=>evidence.contains(need(k))).forall(k=>advance(advance(advance(initial,k),need(k)),"stop").stopped))
  run retirementTest = init.expect(items.forall(k=>Set(true,false).forall(complete=>Set(true,false).forall(idle=>Set(true,false).forall(same=>
      (retireOnly(k,complete,idle,same) implies (complete and idle and same)) and
      (Set("partial","parkedPartial").contains(k) implies (need(k)=="blocked" and retireOnly(k,true,true,true))))))))
  run backlogReplayTest = init.then(take("unsent")).then(take("submitting")).then(take("stop")).then(take("idle")).then(take("stop"))
  run partialReplayTest = init.then(take("partial")).then(take("park")).then(take("unknown")).then(take("history")).then(take("stop")).expect(not(state.stopped))
  run attemptedReplayTest = init.then(take("attempted")).then(take("stop")).expect(not(state.stopped))
  run closedReplayTest = init.then(take("sending")).then(take("hidden")).then(take("timeout")).then(take("stop"))
    .then(take("unknown")).then(take("history")).then(take("stop"))
  run archivedReplayTest = init.then(take("held")).then(take("stop")).then(take("archivedHeld")).then(take("stop"))
  run priorReplayTest = init.then(take("prior")).then(take("history")).then(take("stop")).then(take("priorAbsent")).then(take("stop"))
  run retiredReplayTest = init.then(take("unknown")).then(take("stop")).then(take("retired")).then(take("stop"))
  run claimReplayTest = init.then(take("unknown")).then(take("history")).then(take("changed")).then(take("oldResult"))
    .then(take("stop")).then(take("history")).then(take("stop"))
  run directReplayTest = init.then(take("direct")).then(take("stop")).then(take("history")).then(take("stop"))
  run uncertainReplayTest = init.then(take("continuation")).then(take("history")).then(take("quiet")).then(take("stop"))
  run retryReplayTest = init.then(take("retryWake")).then(take("submitting")).then(take("terminal")).then(take("stop"))
    .then(take("idle")).then(take("terminal")).then(take("stop"))
  run changedReplayTest = init.then(take("wake")).then(take("terminal")).then(take("changed")).then(take("oldResult")).then(take("stop"))
  run childReplayTest = init.then(take("childCopy")).then(take("quiet")).then(take("stop")).then(take("none")).then(take("stop"))
  run queueReplayTest = init.then(take("queue")).then(take("quiet")).then(take("stop")).then(take("active")).then(take("stop"))
    .then(take("idle")).then(take("stop"))
  run resumedReplayTest = init.then(take("direct")).then(take("receipt")).then(take("stop")).then(take("continued")).then(take("stop"))
  run reopenedTest = init.then(take("archivedHeld")).then(take("reopen")).then(take("stop")).expect(not(state.stopped))
  run revokedTest = init.then(take("retired")).then(take("changed")).then(take("stop")).expect(not(state.stopped))
  run lostReplayTest = init.then(take("uncertainWake")).then(take("timeout")).then(take("stop")).then(take("none")).then(take("stop"))
  run missingRouteReplayTest = init.then(take("orphanWake")).then(take("probe")).then(take("recheck")).then(take("terminal"))
    .then(take("active")).then(take("idle")).then(take("orphanWake")).then(take("reopen"))
    .then(take("stop")).expect(state.proof=="parked" and not(state.stopped))
    .then(take("priorWake")).then(take("probe")).then(take("recheck")).then(take("priorExit")).then(take("stop")).expect(state.stopped)
  run oldRouteReplayTest = init.then(take("priorWake")).then(take("probe")).then(take("recheck")).then(take("probe"))
    .then(take("stop")).expect(state.proof=="retry" and not(state.stopped)).then(take("priorExit"))
    .then(take("changed")).then(take("oldResult")).then(take("stop")).expect(not(state.stopped))
}
