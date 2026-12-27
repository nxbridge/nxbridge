

module takeoverResume {
  type Resume = {phase:str,age:int,foreign:Set[str],successor:bool,pending:bool,mail:str}

  pure val initial = {phase:"open",age:-1,foreign:Set(),successor:false,pending:false,mail:"empty"}
  pure val reset = Set("restart","readError","changed","replaced","gap","live","otherWindow","staleRead","rollback")
  pure val proof = Set("exit","notStarted","reboot")
  pure val arrivals = Set("A","B")
  pure val departures = Set("exitA","exitB")
  pure val samples = Set("poll","repeat","almost","tick")
  pure val events = reset.union(proof).union(arrivals).union(departures).union(samples)
    .union(Set("declare","reusedToken","pending","cleared","successor","own","wrongSession","clockJump","staleExit","queue","send","reopen"))
  pure def inCustody(s:Resume):bool = Set("open","asserted").contains(s.phase)
  pure def eligible(s:Resume):bool = not(s.successor or s.pending) and s.foreign==Set()
  pure def canSend(s:Resume):bool = s.phase=="resumed" and eligible(s)
  pure def rows(s:Resume):int = if (s.foreign!=Set() or s.phase=="asserted") 1 else 0

  pure def elapsed(age:int,e:str):int =
    if (age<0) 0 else if (e=="poll") age+15000
    else if (e=="almost" and age==105000) 119999 else if (e=="tick" and age==119999) 120000 else age
  pure def advance(s:Resume,e:str):Resume = {
    if (s.phase=="settled") s
    else if (e=="declare" and s.phase=="open" and eligible(s)) s.with("phase","asserted")
    else if (e=="successor") { ...s,successor:true,age:-1 }
    else if (e=="pending") { ...s,pending:true,age:-1 }
    else if (e=="cleared") s.with("pending",false)

    else if (proof.contains(e) and inCustody(s) and s.foreign==Set()) { ...s,phase:"settled",age:-1 }

    else if (arrivals.contains(e)) { ...s,age:-1,foreign:s.foreign.union(Set(e)) }
    else if (departures.contains(e)) s.with("foreign",s.foreign.exclude(Set(if (e=="exitA") "A" else "B")))
    else if (e=="queue" and s.mail=="empty") s.with("mail","queued")
    else if (e=="send" and s.mail=="queued" and canSend(s)) s.with("mail","submitted")
    else if (s.phase!="asserted" or not(eligible(s))) s
    else if (reset.contains(e)) s.with("age",-1)
    else if (not(samples.contains(e))) s
    else if (elapsed(s.age,e)<120000) s.with("age",elapsed(s.age,e))
    else { ...s,phase:"resumed",age:-1 }
  }
  pure def safe(s:Resume,e:str):bool = {
    val t=advance(s,e)
    all {
      (t.phase=="resumed" and s.phase!="resumed") ==
        (s.phase=="asserted" and eligible(s) and samples.contains(e) and elapsed(s.age,e)>=120000),
      (t.phase=="settled" and s.phase!="settled") ==
        (inCustody(s) and s.foreign==Set() and proof.contains(e)),
      (t.age>=0) implies (t.phase=="asserted" and eligible(t) and t.age<120000),
      (t.age>0 and t.age!=s.age) implies (samples.contains(e) and t.age==elapsed(s.age,e)),
      s.successor implies t.successor,
      (s.pending and e!="cleared") implies t.pending,
      (reset.contains(e) or arrivals.contains(e)) implies t.age<0,
      (e=="restart") implies t==s.with("age",-1),
      (s.phase=="resumed") implies t.phase=="resumed",
      (arrivals.contains(e) and s.phase!="settled") implies (not(canSend(t)) and t.foreign.contains(e)),
      (s.foreign.contains("A") and e!="exitA") implies t.foreign.contains("A"),
      (s.foreign.contains("B") and e!="exitB") implies t.foreign.contains("B"),
      (t.foreign!=Set()) implies (rows(t)==1 and not(canSend(t))),
      (t.mail=="submitted" and s.mail!="submitted") == (s.mail=="queued" and e=="send" and canSend(s)),
      (s.mail=="submitted") implies t.mail=="submitted",
      Set("reusedToken","own","wrongSession","clockJump","staleExit","reopen").contains(e) implies s==t,
      (s.phase!="open" and e=="declare") implies t==s,
    }
  }
  pure def extend(xs:Set[Resume]):Set[Resume] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(17).fold(Set(initial),(xs,_)=>extend(xs))
  var event:str
  var state:Resume
  action init = all { state'=initial,event'="init" }
  action take(e:str):bool = all { event'=e,state'=advance(state,e) }
  action step = { nondet e=events.oneOf() take(e) }
  run closureTest = init.expect(extend(reachable)==reachable and
    reachable.forall(s=>events.forall(e=>safe(s,e))) and
    reachable.forall(s=>(s.phase=="asserted" and eligible(s)) implies
      1.to(9).fold(s,(x,_)=>advance(x,"poll")).phase=="resumed"))
  run quietReplayTest = init.then(take("poll")).then(take("declare")).then(take("reusedToken")).then(take("reopen")).then(take("poll")).then(take("clockJump"))
    .then(take("queue")).then(take("send")).then(take("poll")).then(take("poll")).then(take("repeat")).then(take("poll"))
    .then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll")).then(take("almost")).then(take("send"))
    .then(take("tick")).then(take("restart")).then(take("send")).then(take("send")).then(take("exit")).then(take("reboot"))
    .expect(state.mail=="submitted" and rows(state)==0)
  run fileReplayTest = init.then(take("declare")).then(take("poll")).then(take("poll")).then(take("changed")).then(take("poll")).then(take("replaced"))
    .then(take("poll")).then(take("readError")).then(take("poll")).then(take("gap")).then(take("poll")).then(take("restart"))
    .then(take("poll")).then(take("live")).then(take("poll")).then(take("otherWindow")).then(take("poll")).then(take("reboot"))
    .expect(state.phase=="settled")
  run identityReplayTest = init.then(take("declare")).then(take("poll")).then(take("poll")).then(take("pending")).then(take("poll")).then(take("restart"))
    .then(take("poll")).then(take("cleared")).then(take("poll")).then(take("staleRead")).then(take("poll")).then(take("declare"))
    .then(take("exit"))
    .expect(state.phase=="settled")
  run successorReplayTest = init.then(take("declare")).then(take("A")).then(take("successor")).then(take("exitA")).then(take("restart")).then(take("poll"))
    .then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll"))
    .then(take("poll")).then(take("poll")).then(take("queue")).then(take("send"))
    .expect(state.phase=="asserted" and not(canSend(state)))
  run conflictReplayTest = init.then(take("declare")).then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll"))
    .then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll")).then(take("own")).then(take("wrongSession"))
    .then(take("queue")).then(take("A")).then(take("send")).then(take("A")).then(take("B")).then(take("restart"))
    .then(take("staleExit")).then(take("exitA")).then(take("send")).then(take("exitB")).then(take("send")).then(take("send"))
    .expect(state.mail=="submitted" and rows(state)==0)
  run lateReplayTest = init.then(take("declare")).then(take("poll")).then(take("A")).then(take("restart")).then(take("poll")).then(take("staleExit"))
    .then(take("exitA")).then(take("poll")).then(take("notStarted"))
    .expect(state.phase=="settled")
  run failReplayTest = init.then(take("declare")).then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll"))
    .then(take("poll")).then(take("poll")).then(take("poll")).then(take("rollback")).then(take("restart")).then(take("poll"))
    .expect(state.phase=="asserted" and state.age==0)
  run earlyReplayTest = init.then(take("A")).then(take("declare")).then(take("exitA")).then(take("declare")).then(take("poll")).then(take("pending"))
    .then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll"))
    .then(take("poll")).then(take("poll")).then(take("poll")).then(take("cleared")).then(take("poll"))
    .expect(state.phase=="asserted" and state.age==0)
}
