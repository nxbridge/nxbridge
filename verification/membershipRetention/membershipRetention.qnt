

module membershipRetention {
  type History = { phase:str, holds:Set[str], aged:bool, late:bool }
  pure val anchors = Set("delivery","question","takeover","restore","receipt","launch","ordinary")
  pure val finish = Map("settle"->"delivery","answer"->"question","exit"->"takeover",
    "reconcile"->"receipt","launchEnd"->"launch")
  pure val events = anchors.union(finish.keys()).union(Set("depart","age","collect","restart","wrongIdentity",
    "missingFile","rollback","lateProof","newMembership","restorePair","lateQueue","free"))
  pure val initial = {phase:"live",holds:Set(),aged:false,late:false}
  pure def departed(s:History):bool = Set("left","occupied").contains(s.phase)
  pure def eligible(s:History):bool = departed(s) and s.holds.subseteq(Set("restore","ordinary")) and s.aged

  pure def restorable(s:History):bool = s.phase=="left" and s.holds.contains("restore")
  pure def advance(s:History,e:str):History = {
    if (s.phase=="removed") s
    else if (s.phase=="live" and anchors.contains(e)) s.with("holds",s.holds.union(Set(e)))
    else if (e=="depart" and s.phase=="live") s.with("phase","left")

    else if (e=="lateQueue" and s.holds.contains("ordinary"))
      s.with("holds",s.holds.exclude(Set("ordinary")).union(Set("delivery"))).with("aged",false)
    else if (e=="newMembership" and restorable(s)) s.with("phase","occupied")
    else if (e=="free" and s.phase=="occupied") s.with("phase","left")
    else if (e=="restorePair" and restorable(s))
      s.with("phase","live").with("holds",s.holds.exclude(Set("restore"))).with("aged",false)
    else if (finish.keys().contains(e) and s.holds.contains(finish.get(e)))
      s.with("holds",s.holds.exclude(Set(finish.get(e)))).with("aged",false)

    else if (e=="lateProof" and departed(s) and not(s.late) and s.holds.contains("delivery"))
      s.with("holds",s.holds.exclude(Set("delivery"))).with("aged",false).with("late",true)
    else if (e=="age" and departed(s)) s.with("aged",true)
    else if (e=="collect" and eligible(s)) s.with("phase","removed").with("holds",Set())
    else s
  }
  pure def rank(s:History):int =
    if (s.phase=="removed") 0 else s.holds.exclude(Set("restore","ordinary")).size()*2+(if (s.aged) 1 else 2)
  pure def progress(s:History):bool = {
    val hard = s.holds.exclude(Set("restore","ordinary"))
    val ends = finish.keys().filter(e=>hard.contains(finish.get(e)))
    val steps = if (hard.size()>0) ends else if (s.aged) Set("collect") else Set("age")
    all {

      hard.forall(h=>ends.exists(e=>advance(s,e).holds==s.holds.exclude(Set(h)))),
      departed(s) implies (steps.size()>0 and steps.forall(e=>rank(advance(s,e))<rank(s))),
    }
  }
  pure def legal(s:History,e:str):bool = {
    val t = advance(s,e)
    all {
      (s.phase=="removed") implies t==s,
      (s.phase=="left" and e!="lateQueue") implies t.holds.subseteq(s.holds),
      (s.holds.contains("ordinary") and e=="lateQueue") implies (t.holds.contains("delivery") and not(t.aged)),
      (s.phase=="left" and t.phase=="live") == (s.phase=="left" and e=="restorePair" and s.holds.contains("restore")),
      (s.phase=="left" and t.phase=="live") implies (t.holds==s.holds.exclude(Set("restore")) and t.late==s.late),
      (s.phase!="removed" and t.phase=="removed") == (e=="collect" and eligible(s)),
      (s.holds.exclude(Set("restore","ordinary")).size()>0 or s.phase=="live") implies t.phase!="removed",
      Set("wrongIdentity","missingFile","rollback","restart").contains(e) implies t==s,
      (e=="age" or (e=="collect" and not(eligible(s)))) implies s.holds==t.holds,
      (s.phase=="left" and t.phase=="left" and e!="lateQueue" and t.holds!=s.holds) implies (not(t.aged) and rank(t)<rank(s)),
    }
  }

  pure val states = anchors.powerset().map(h=>Set(initial.with("holds",h),initial.with("holds",h).with("late",true),
    {phase:"occupied",holds:h,aged:false,late:false},{phase:"occupied",holds:h,aged:true,late:false},
    {phase:"occupied",holds:h,aged:false,late:true},{phase:"occupied",holds:h,aged:true,late:true},
    {phase:"left",holds:h,aged:false,late:false},{phase:"left",holds:h,aged:true,late:false},
    {phase:"left",holds:h,aged:false,late:true},{phase:"left",holds:h,aged:true,late:true})).flatten()
    .union(Set({phase:"removed",holds:Set(),aged:true,late:false},{phase:"removed",holds:Set(),aged:true,late:true}))
  type View = {phase:str,aged:bool,late:bool,delivery:bool,question:bool,takeover:bool,restore:bool,receipt:bool,launch:bool,ordinary:bool}
  pure def view(s:History):View = {phase:s.phase,aged:s.aged,late:s.late,delivery:s.holds.contains("delivery"),
    question:s.holds.contains("question"),takeover:s.holds.contains("takeover"),restore:s.holds.contains("restore"),
    receipt:s.holds.contains("receipt"),launch:s.holds.contains("launch"),ordinary:s.holds.contains("ordinary")}
  var history:History
  var state:View
  var event:str
  action init = all { history'=initial, state'=view(initial), event'="init" }
  action take(e:str):bool = all { history'=advance(history,e), state'=view(advance(history,e)), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(states.contains(initial) and states.forall(s=>progress(s) and
    events.forall(e=>states.contains(advance(s,e)) and legal(s,e))))
  run ordinaryReplayTest = init.then(take("ordinary")).then(take("depart")).then(take("age")).then(take("collect"))
  run lateQueueReplayTest = init.then(take("ordinary")).then(take("depart")).then(take("age")).then(take("lateQueue"))
    .then(take("age")).then(take("collect")).then(take("settle")).then(take("age")).then(take("collect"))
  run restoreReplayTest = init.then(take("restore")).then(take("takeover")).then(take("depart"))
    .then(take("age")).then(take("collect")).then(take("newMembership")).then(take("restorePair")).then(take("free")).then(take("restorePair")).then(take("exit")).then(take("depart"))
    .then(take("restorePair")).then(take("age")).then(take("collect"))
  run queuedReplayTest = init.then(take("delivery")).then(take("question")).then(take("depart"))
    .then(take("answer")).then(take("age")).then(take("collect")).then(take("newMembership"))
    .then(take("wrongIdentity")).then(take("lateProof")).then(take("collect")).then(take("age")).then(take("collect"))
  run holderReplayTest = init.then(take("takeover")).then(take("restore")).then(take("depart"))
    .then(take("missingFile")).then(take("age")).then(take("collect")).then(take("exit"))
    .then(take("restart")).then(take("age")).then(take("collect")).then(take("collect"))
  run activationReplayTest = init.then(take("launch")).then(take("receipt")).then(take("depart"))
    .then(take("age")).then(take("rollback")).then(take("launchEnd")).then(take("age")).then(take("collect"))
    .then(take("reconcile")).then(take("age")).then(take("collect"))
  run liveReplayTest = init.then(take("delivery")).then(take("settle")).then(take("age")).then(take("collect"))
    .then(take("depart")).then(take("age")).then(take("collect")).then(take("lateProof"))
}
