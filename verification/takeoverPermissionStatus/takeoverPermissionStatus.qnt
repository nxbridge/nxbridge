

module takeoverPermissionStatus {
  type Fact = {now:int,id:int,phase:str,available:bool,first:int,at:int,detached:bool,retry:str}
  pure val start = 420000000
  pure val hour = 3600000
  pure val gate = 300000
  pure val initial = {now:start,id:1,phase:"pending",available:true,first:start,at:start,detached:false,retry:""}
  pure val phases = Set("pending","restore_pending","restoring","failed","kept","restored","superseded")
  pure val oldFlight = Set("checking","submitOffset","flightFailed")
  pure def flight(s:Fact):bool = s.phase=="restoring"
  pure def clear(s:Fact):Fact = { ...s,id:0,phase:"",available:false,first:0,at:0,detached:false,retry:"" }
  pure val retryable = Set("policy_unverified","restore_not_applied")
  pure def retrying(s:Fact):bool = retryable.contains(s.retry) and Set("restore_pending","restoring").contains(s.phase)


  pure def migrate(s:Fact,written:int,submitAt:int):Fact = {
    val seed = if (written>0) written else s.now
    val intent = oldFlight.contains(s.phase) or flight(s)
    val at = if (intent and submitAt>0) submitAt else if (s.at>0) s.at else seed
    if (s.id==0) s
    else { ...s,phase:if (intent) "restoring" else s.phase,first:if (s.first>0) s.first else seed,at:at }
  }
  pure val legacy = Map(
    "oldPending" -> migrate({ ...initial,first:0,at:0 },start-hour,0),
    "oldQueue" -> migrate({ ...initial,phase:"restore_pending",first:0,at:0 },start-gate,0),
    "oldSubmit" -> migrate({ ...initial,phase:"submitOffset",first:0,at:0 },start-10000,0),
    "oldChecking" -> migrate({ ...initial,phase:"checking",first:0,at:0,detached:true },0,start-gate),
    "oldFailure" -> migrate({ ...initial,phase:"failed",first:0,at:0 },start-hour,0),
    "earlyReport" -> migrate({ ...initial,phase:"flightFailed",first:0,at:0 },start,start-10000))
  pure val reads = Set("restart","handoff","poll","exhausted","unreachable","queuedAck")
  pure val durations = Map("millisecond"->1,"tenSeconds"->10000,"beforeFive"->299999,"fiveMinutes"->300000,
    "beforeHour"->3599999,"hour"->3600000)
  pure val events = reads.union(durations.keys()).union(Set("newChange","unavailable","restore","submit","revoke",
    "detach","failure","verified","keep","supersede","release","policy_unverified","restore_not_applied",
    "replacementNotApplied","alreadyOriginal","sameDifference","writerExited","confirmClosed","wrongWriter"))
  pure def change(s:Fact,phase:str):Fact = { ...s,phase:phase,at:s.now,retry:"" }
  pure def nextChoice(s:Fact,available:bool):Fact =
    { ...initial,now:s.now,id:s.id+1,available:available,first:s.now,at:s.now }
  pure def advance(s:Fact,e:str):Fact =
    if (durations.keys().contains(e)) { ...s,now:s.now+durations.get(e) }
    else if (e=="restart" or e=="handoff") migrate(s,s.now,0)

    else if (e=="release") { if (flight(s)) s else clear(s) }
    else if (s.id==0) s
    else if (e=="detach") { if (flight(s)) { ...s,detached:true,retry:"" } else clear(s) }
    else if (flight(s)) {

      if (e=="writerExited") clear(s)
      else if (e=="replacementNotApplied") { if (s.detached) clear(s) else change(s,"pending") }
      else if (e=="restore_not_applied" and s.available) {
        if (s.detached) clear(s) else { ...change(s,"failed"),retry:e }
      }
      else if (e=="failure" or e=="verified") {
        if (s.detached) clear(s) else change(s,if (e=="failure") "failed" else "restored")
      } else s
    }
    else if (e=="newChange" or e=="unavailable") nextChoice(s,e!="unavailable")
    else if (e=="supersede" and Set("pending","restore_pending").contains(s.phase)) change(s,"superseded")
    else if (e=="keep" and Set("pending","restore_pending","failed").contains(s.phase)) change(s,"kept")
    else if (s.phase=="pending" and e=="restore" and s.available) change(s,"restore_pending")
    else if (s.phase=="failed" and e=="restore" and s.available and retryable.contains(s.retry))
      { ...s,phase:"restore_pending",at:s.now }
    else if (s.phase=="restore_pending" and e=="submit") { ...s,phase:"restoring",at:s.now }


    else if (s.phase=="restore_pending" and e=="alreadyOriginal") change(s,"restored")
    else if (s.phase=="restore_pending" and (e=="revoke" or e=="sameDifference")) {
      if (retrying(s)) { ...s,phase:"failed",at:s.now } else change(s,"pending")
    }
    else if (s.phase=="restore_pending" and e=="policy_unverified" and s.available) { ...change(s,"failed"),retry:e }
    else if (s.phase=="restore_pending" and e=="failure") change(s,"failed")
    else if (s.phase=="failed" and e=="verified") change(s,"restored")
    else s




  type View = {id:int,choice:str,firstSeenAt:int,available:bool,held:bool,owner:str,priority:int,
    quiet:bool,since:int,hint:str,rows:int,bar:str,doctorError:bool}
  pure def project(s:Fact,mail:bool):View = {
    val info = s.phase=="pending"
    val unresolved = flight(s) and s.now-s.at>=gate

    val failure = s.phase=="failed" or unresolved or retrying(s)
    val auto = s.phase=="restore_pending" or (flight(s) and not(unresolved))
    val owner = if (failure) "user" else if (info or auto) "auto" else ""
    val quiet = if (info) s.now-s.first>=hour else not(failure) and auto and s.now-s.at<gate
    val hint = if (unresolved) "order" else if (retrying(s)) "retrying" else if (failure) "failed" else if (auto) s.phase
      else if (info) (if (s.available) "info" else "manual") else ""

    val holdRow = mail and flight(s) and owner==""
    val rows = (if (owner!="" and not(quiet)) 1 else 0)+(if (holdRow) 1 else 0)
    {id:if (s.detached) 0 else s.id,choice:if (s.detached) "" else s.phase,
      firstSeenAt:if (s.detached) 0 else s.first,available:s.available and not(s.detached),held:flight(s),
      owner:owner,priority:if (failure) 50 else if (info) 175 else if (auto) 165 else 0,
      quiet:quiet,since:if (auto or unresolved) s.at else 0,hint:hint,rows:rows,
      bar:if (rows==0) "" else if (owner=="user") "user" else "info",doctorError:rows>0 and owner=="user"}
  }
  pure def projectionLaw(s:Fact):bool = {
    val v = project(s,true)
    val waiting = s.phase=="restore_pending" or flight(s)
    val late = s.now-s.at>=300000
    val expired = s.now-s.first>=3600000
    all {
      project(s,false)==v and v.rows<=1,
      (v.bar=="")== (v.rows==0) and (v.bar=="user")==v.doctorError,
      v.doctorError==(s.phase=="failed" or retrying(s) or (flight(s) and late)),
      v.held==flight(s),
      s.detached implies (v.id==0 and v.choice=="" and v.firstSeenAt==0 and not(v.available)),
      not(s.detached) implies (v.id==s.id and v.firstSeenAt==s.first and v.available==s.available),
      (s.phase=="pending") implies (v.choice=="pending" and v.owner=="auto" and v.priority==175 and
        v.quiet==expired and v.rows==(if (expired) 0 else 1) and v.since==0 and v.hint==(if (s.available) "info" else "manual")),
      waiting implies (v.since==s.at and v.since>0 and v.quiet==not(late or retrying(s)) and
        v.rows==(if (late or retrying(s)) 1 else 0)),
      (waiting and not(retrying(s) or (flight(s) and late))) implies (v.owner=="auto" and v.priority==165),
      retrying(s) implies (v.owner=="user" and v.priority==50 and not(v.quiet)),
      (flight(s) and late) implies (v.owner=="user" and v.priority==50 and v.hint=="order" and v.held),
      (flight(s) and not(s.detached)) implies v.choice=="restoring",
      (s.phase=="failed") implies (v.owner=="user" and v.priority==50 and v.rows==1 and not(v.quiet) and not(v.held)),
      Set("","restored","kept","superseded").contains(s.phase) implies (v.rows==0 and v.owner==""),
    }
  }

  pure def progress(s:Fact):bool = {
    val later = advance(advance(s,"hour"),"handoff")
    val v = project(later,true)
    all {
      (s.phase=="pending") implies (v.rows==0 and v.id==s.id and v.choice=="pending" and
        advance(later,"keep").phase=="kept" and (advance(later,"restore").phase=="restore_pending")==s.available),
      flight(s) implies (v.rows==1 and v.hint=="order" and advance(later,"keep")==later),
      (s.phase=="failed") implies (v.rows==1 and project(advance(later,"keep"),true).rows==0),
    }
  }


  pure val ages = Set(0,10000,299999,300000,3599999,3600000,3600001)
  pure def age(n:int):int =
    if (n<=0) 0 else if (n<=10000) 10000 else if (n<300000) 299999
    else if (n==300000) 300000 else if (n<3600000) 3599999 else if (n==3600000) 3600000 else 3600001
  pure def representative(s:Fact):Fact =
    if (s.id==0) clear(initial)
    else { ...s,now:start,id:1,first:start-age(s.now-s.first),at:start-age(s.now-s.at) }
  pure val shapes = phases.map(p=>Set({ ...initial,phase:p },{ ...initial,phase:p,available:false })).flatten()
    .union(Set({ ...initial,phase:"restoring",detached:true },{ ...initial,phase:"restoring",detached:true,available:false }))
    .union(retryable.map(code=>Set("restore_pending","restoring","failed").map(p=>{ ...initial,phase:p,retry:code })).flatten())
  pure val states = shapes.map(f=>ages.map(x=>ages.map(y=>{ ...f,first:start-x,at:start-y })).flatten()).flatten()
    .union(Set(clear(initial)))
  pure def legal(s:Fact,e:str):bool = {
    val t = advance(s,e)
    all {
      states.contains(representative(t)),
      reads.contains(e) implies t==s,
      durations.keys().contains(e) implies t=={ ...s,now:s.now+durations.get(e) },
      (t.id>0) implies (t.first>0 and t.at>0),
      (s.id==t.id) implies s.first==t.first,
      (t.id>0 and t.id!=s.id) implies (t.first==s.now and t.at==s.now),
      (s.id==t.id and s.phase==t.phase) implies s.at==t.at,
      (s.phase!=t.phase and t.id>0) implies t.at==s.now,
      (s.phase=="pending" and t.phase=="kept") implies e=="keep",
      (s.phase=="pending") implies t.phase!="restored",
      (s.phase=="restore_pending" and e=="alreadyOriginal") implies
        (t.id==s.id and t.phase=="restored" and t.retry=="" and not(flight(t))),
      (s.phase=="restore_pending" and Set("sameDifference","revoke").contains(e)) implies
        (t.id==s.id and t.phase==(if (retrying(s)) "failed" else "pending") and t.retry==s.retry),
      (s.phase!="restore_pending" and Set("sameDifference","alreadyOriginal").contains(e)) implies t==s,
      Set("wrongWriter","confirmClosed").contains(e) implies t==s,
      (flight(s) and e=="release") implies t==s,
      (flight(s) and e=="writerExited") implies t==clear(s),
      (flight(s) and not(flight(t))) implies Set("failure","verified","replacementNotApplied","restore_not_applied","writerExited").contains(e),
      (s.phase=="failed" and e=="restore") implies
        ((t.phase=="restore_pending")==retryable.contains(s.retry) and t.retry==s.retry),
      (s.phase=="failed" and t.phase!="failed") implies
        (Set("keep","verified","newChange","unavailable","release","detach").contains(e) or (e=="restore" and retryable.contains(s.retry))),
    }
  }


  type Book = {current:Fact,prior:Fact,accepted:int,ordered:bool,ambiguous:bool}
  pure def single(s:Fact):Book = {current:s,prior:clear(s),accepted:s.id,ordered:false,ambiguous:false}
  pure val oldProof = Set("oldVerified","oldFailed")
  pure val overlapEvents = Set("windowChanged","currentOrder","freshRead","oldVerified","oldFailed","oldKeep","oldQueuedAck",
    "oldFreshRead","oldWriterExited")
  pure val interrupted = Set("handoff","restart")
  pure val resolved = Set("verified","failure","restore_not_applied","replacementNotApplied")
  pure def update(s:Book,e:str):Book = {
    val now = s.current
    val held = flight(now) or flight(s.prior)
    if (e=="release") { if (held) s else single(clear(now)) }

    else if ((oldProof.contains(e) and flight(s.prior)) or (e=="currentOrder" and flight(now))) s.with("ordered",true)
    else if (e=="windowChanged" and flight(now)) {
      if (not(s.ordered)) s.with("ambiguous",true)
      else {
        val fresh = { ...nextChoice(now,true),id:s.accepted+1 }
        { ...single(fresh),prior:advance(now,"detach") }
      }
    }
    else if (not(flight(s.prior))) {

      val ambiguousResult = s.ambiguous and (resolved.contains(e) or (e=="freshRead" and s.ordered))
      val t = if (ambiguousResult) advance(now,"failure").with("available",false) else advance(now,e)
      { ...single(t),accepted:if (t.id>s.accepted) t.id else s.accepted,
        ordered:flight(t) and s.ordered and not(interrupted.contains(e)),ambiguous:flight(t) and s.ambiguous }
    }
    else if ((e=="oldFreshRead" and s.ordered) or e=="oldWriterExited") { ...s,prior:clear(s.prior),ordered:false }
    else if (e=="detach") { ...single(s.prior),accepted:s.accepted,ordered:s.ordered }

    else if (e=="submit" or e=="alreadyOriginal" or e=="policy_unverified" or e=="failure") s
    else {
      val fresh = if (e=="windowChanged") nextChoice(now,true) else advance(now,e)
      val prior = if (durations.keys().contains(e) or reads.contains(e)) advance(s.prior,e) else s.prior
      { ...s,current:fresh,prior:prior,accepted:if (fresh.id==now.id) s.accepted else fresh.id,
        ordered:s.ordered and fresh.id==now.id and not(interrupted.contains(e)) }
    }
  }
  pure def display(s:Book,mail:bool):View = {
    val current = project(s.current,mail)
    val hold = project(s.prior,mail)
    if (s.ambiguous) { ...current,available:false,hint:if (current.hint=="order") "overlap" else current.hint }
    else if (not(hold.held)) current
    else if (hold.quiet) { ...current,held:true }
    else { ...hold,id:current.id,choice:current.choice,firstSeenAt:current.firstSeenAt,available:current.available }
  }
  pure def crossingLaw(s:Fact):bool = {
    val waiting = update(single(s),"windowChanged")
    val early = update(update(single(s),"currentOrder"),"windowChanged")
    val late = update(waiting,"currentOrder")
    val settled = update(late,"freshRead")
    all {
      waiting.current==s and waiting.ambiguous and waiting.accepted==s.id,
      display(update(waiting,"fiveMinutes"),true).hint=="overlap" and not(display(waiting,true).available),
      update(waiting,"writerExited").current==clear(s) and update(waiting,"oldWriterExited")==waiting,
      early.current.id!=s.id and early.current.phase=="pending" and early.prior.detached and flight(early.prior),
      late.current==s and late.ordered and late.ambiguous and display(late,true).held,
      update(late,"release")==late and update(late,"restore")==late and update(waiting,"freshRead")==waiting,
      oldProof.forall(e=>update(single(s),e)==single(s) and update(waiting,e)==waiting),
      update(late,"oldFreshRead")==late and update(update(late,"handoff"),"freshRead")==waiting,
      resolved.forall(e=>update(waiting,e)==settled),
      settled.accepted==s.id and not(display(settled,true).held or settled.current.available),
      settled.current.phase==(if (s.detached) "" else "failed"),
      update(settled,"restore")==settled,
    }
  }
  pure def overlapLaw(s:Book):bool = {
    val v = display(s,true)
    val due = s.prior.now-s.prior.at>=gate
    val later = update(update(s,"hour"),"handoff")
    all {
      s.current.id!=s.prior.id and s.prior.detached and v.held,
      v.id==s.current.id and v.firstSeenAt==s.current.first and v.choice==s.current.phase,
      display(s,false)==v and v.rows<=1,
      due implies (v.owner=="user" and v.rows==1 and v.hint=="order" and v.since==s.prior.at),
      display(later,true).hint=="order" and display(later,true).rows==1,
      update(s,"oldWriterExited")=={ ...s,prior:clear(s.prior),ordered:false },
      oldProof.forall(e=>{
        val t = update(s,e)
        val fresh = update(t,"oldFreshRead")
        t==s.with("ordered",true) and display(t,true).held and
          fresh.current==s.current and fresh.accepted==s.accepted and not(display(fresh,true).held)
      }),
      Set("oldKeep","oldQueuedAck","submit","alreadyOriginal","poll","release","currentOrder","freshRead",
        "writerExited","wrongWriter","confirmClosed").forall(e=>update(s,e)==s),
      interrupted.forall(e=>update(s,e)==s.with("ordered",false)),
      events.union(overlapEvents).forall(e=>{
        val t = update(s,e)
        val row = display(t,true)
        all {
          not(row.held) implies ((e=="oldFreshRead" and s.ordered) or e=="oldWriterExited"),
          (due and row.held) implies (row.rows==1 and row.hint=="order"),
          row.id!=s.prior.id and not(flight(t.current) and flight(t.prior)),
          (t.current.id==s.current.id) implies t.current.first==s.current.first,
        }
      }),
    }
  }
  var book:Book
  var state:View
  var event:str
  action init = all {book'=single(initial),state'=project(initial,true),event'="init"}
  action load(e:str):bool = all {book'=single(legacy.get(e)),state'=project(legacy.get(e),true),event'=e}
  action take(e:str):bool = all {book'=update(book,e),state'=display(update(book,e),true),event'=e}
  action step = { nondet e=events.union(overlapEvents).oneOf() take(e) }
  run closureTest = init.expect(states.contains(initial) and states.forall(s=>
    projectionLaw(s) and progress(s) and events.forall(e=>legal(s,e))))
  run crossingTest = init.expect(states.filter(s=>flight(s)).forall(s=>crossingLaw(s)))
  run overlapTest = init.expect(ages.forall(a=>ages.forall(b=>Set("pending","restore_pending","kept","superseded").forall(p=>
    Set(false,true).forall(o=>overlapLaw({current:{ ...initial,id:2,phase:p,first:start-b,at:start-b },
      prior:{ ...initial,phase:"restoring",detached:true,first:start-a,at:start-a },accepted:2,ordered:o,ambiguous:false}))))))
  run upgradeTest = init.expect(phases.union(oldFlight).forall(p=>Set(0,start-hour,start-1).forall(w=>
    Set(0,start-gate).forall(submit=>Set(0,start-hour-1).forall(first=>{
      val s = { ...initial,phase:p,first:first,at:0 }
      val t = migrate(s,w,submit)
      val seed = if (w>0) w else start
      val v = project(t,true)
      all {
        t.first==(if (first>0) first else seed),
        t.at==(if (flight(t) and submit>0) submit else seed),
        (p=="pending" and (w==start-hour or first>0)) implies (v.quiet and v.choice=="pending"),
        oldFlight.contains(p) implies (v.held and v.since>0),
        (p=="failed") implies (not(v.held) and v.rows==1),
        migrate(t,start+hour,0)==t and projectionLaw(t),
      }
    })))))
  run expiryReplayTest = init.then(take("beforeHour")).then(take("poll")).then(take("sameDifference"))
    .then(take("millisecond")).then(take("restart")).then(take("handoff")).then(take("sameDifference"))
    .expect(state.choice=="pending" and state.rows==0).then(take("restore")).then(take("beforeFive"))
    .then(take("millisecond")).then(take("revoke")).expect(state.choice=="pending" and state.rows==0)
  run manualReplayTest = init.then(take("hour")).then(take("unavailable")).then(take("restore"))
    .then(take("beforeHour")).then(take("millisecond")).then(take("keep")).expect(state.choice=="kept")
  run clocksReplayTest = init.then(take("restore")).then(take("beforeFive")).then(take("restart"))
    .then(take("millisecond")).then(take("submit")).then(take("tenSeconds")).then(take("exhausted"))
    .then(take("handoff")).expect(state.quiet and state.held).then(take("fiveMinutes"))
    .then(take("keep")).then(take("verified")).expect(not(state.held) and state.choice=="restored")
  run detachedReplayTest = init.then(take("restore")).then(take("submit")).then(take("detach"))
    .then(take("unreachable")).then(take("beforeFive")).then(take("restart")).then(take("millisecond"))
    .then(take("hour")).expect(state.id==0 and state.hint=="order" and state.rows==1).then(take("verified"))
  run failedReplayTest = init.then(take("restore")).then(take("submit")).then(take("failure"))
    .then(take("hour")).then(take("handoff")).then(take("keep")).expect(state.rows==0)
  run oldPendingReplayTest = load("oldPending").then(take("poll")).then(take("restart")).then(take("sameDifference"))
    .then(take("handoff")).expect(state.rows==0 and state.choice=="pending")
  run oldQueueReplayTest = load("oldQueue").then(take("restart")).then(take("submit")).then(take("beforeFive"))
    .then(take("millisecond")).expect(state.rows==1 and state.held)
  run oldSubmitReplayTest = load("oldSubmit").then(take("restart")).then(take("fiveMinutes")).then(take("verified"))
  run oldCheckingReplayTest = load("oldChecking").then(take("handoff")).then(take("hour")).then(take("verified"))
  run oldFailureReplayTest = load("oldFailure").then(take("restart")).then(take("keep")).expect(state.choice=="kept")
  run earlyReportReplayTest = load("earlyReport").then(take("restart")).expect(state.quiet and state.held)
    .then(take("fiveMinutes")).expect(state.rows==1 and state.hint=="order")
  run retryReplayTest = init.then(take("restore")).then(take("policy_unverified")).then(take("hour"))
    .then(take("restore")).expect(state.choice=="restore_pending" and state.doctorError)
    .then(take("submit")).then(take("restore_not_applied")).then(take("handoff"))
    .then(take("restore")).then(take("submit")).then(take("fiveMinutes"))
    .expect(state.choice=="restoring" and state.hint=="order").then(take("verified")).expect(state.rows==0)
  run preflightReplayTest = init.then(take("restore")).then(take("fiveMinutes")).then(take("alreadyOriginal"))
    .then(take("submit")).expect(state.id==1 and state.choice=="restored" and not(state.held) and state.rows==0)
  run retryWindowReplayTest = init.then(take("restore")).then(take("policy_unverified")).then(take("hour"))
    .then(take("restore")).then(take("sameDifference")).then(take("restart")).then(take("submit"))
    .expect(state.choice=="failed" and state.id==1 and state.firstSeenAt==start and state.doctorError and not(state.held))
    .then(take("restore")).then(take("alreadyOriginal")).expect(state.choice=="restored" and state.rows==0)
  run replacementReplayTest = init.then(take("hour")).then(take("restore")).then(take("submit"))
    .then(take("replacementNotApplied")).expect(state.id==1 and state.choice=="pending" and state.rows==0)
  run overlapReplayTest = init.then(take("restore")).then(take("submit")).then(take("detach"))
    .then(take("beforeFive")).then(take("currentOrder")).then(take("windowChanged")).then(take("millisecond"))
    .expect(state.id==2 and state.choice=="pending" and state.hint=="order").then(take("hour"))
    .then(take("restart")).then(take("oldKeep")).then(take("oldQueuedAck"))
    .expect(state.rows==1 and state.held and state.since==start).then(take("oldVerified")).expect(state.held)
    .then(take("oldFreshRead"))
    .expect(state.id==2 and state.rows==0 and state.choice=="pending" and not(state.held))
  run twoRequestsReplayTest = init.then(take("restore")).then(take("submit")).then(take("currentOrder")).then(take("windowChanged"))
    .then(take("restore")).then(take("submit")).then(take("fiveMinutes")).then(take("oldFailed"))
    .then(take("release")).then(take("submit")).expect(state.id==2 and state.held and state.hint=="order")
    .then(take("oldFreshRead"))
    .expect(not(state.held) and state.id==2 and state.choice=="restore_pending").then(take("submit"))
    .expect(state.held and state.choice=="restoring" and state.quiet)
    .then(take("oldVerified")).then(take("windowChanged")).then(take("oldFreshRead"))
    .expect(state.id==2 and state.held and state.choice=="restoring")
  run lateEffectReplayTest = init.then(take("restore")).then(take("submit")).then(take("queuedAck"))
    .then(take("windowChanged")).then(take("currentOrder")).then(take("release")).then(take("handoff"))
    .then(take("freshRead")).then(take("fiveMinutes")).expect(state.id==1 and state.held and state.hint=="overlap" and not(state.available))
    .then(take("currentOrder")).then(take("freshRead")).then(take("restore"))
    .expect(state.choice=="failed" and not(state.available or state.held)).then(take("keep")).expect(state.rows==0)
  run cancelBeforeSendReplayTest = init.then(take("restore")).then(take("release")).then(take("submit"))
    .expect(state.id==0 and not(state.held))
  run writerDeathReplayTest = init.then(take("restore")).then(take("submit")).then(take("fiveMinutes"))
    .then(take("windowChanged")).then(take("confirmClosed")).then(take("wrongWriter")).expect(state.held and state.hint=="overlap")
    .then(take("writerExited")).then(take("verified")).expect(not(state.held) and state.choice=="" and state.rows==0)
  run earlierDeathReplayTest = init.then(take("restore")).then(take("submit")).then(take("currentOrder")).then(take("windowChanged"))
    .then(take("writerExited")).expect(state.held).then(take("oldWriterExited"))
    .expect(not(state.held) and state.id==2 and state.choice=="pending")
}
