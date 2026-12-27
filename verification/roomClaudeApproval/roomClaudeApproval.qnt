module roomClaudeApproval {



  type Watch = {source:str,policy:str,now:int,first:bool,deadline:int,blocks:Set[str],
    closed:bool,notice:str,issued:int}


  type Frame = {tracking:bool,visible:bool,issued:int,covered:bool}
  pure val initial:Watch = {source:"",policy:"default",now:0,first:true,deadline:-1,blocks:Set(),
    closed:false,notice:"none",issued:0}
  pure val sources = Set("envelope","inline","pickup","notice","passive")
  pure val rejected = Set("oldToken","wrongSeat","wrongRoute","wrongCarrier","diagnostic")
  pure val policies = Set("default","override","seconds","immediate","never","unverified","hold","same","unknownSender",
    "unknownRecipient","stale","inconsistent","accept","refuse")
  pure val invalidate = Set("authorRejoin","recipientRejoin","senderSwitch","recipientSwitch","moveBack",
    "authorReenable","recipientReenable","newAttempt","newToken")
  pure val finalProof = Set("queued","context","reply","refused","expired")
  pure val finish = invalidate.union(finalProof)
  pure val suspend = Set("pause","topicClose","authorOff","claudeOff")
  pure val restore = Map("resume"->"pause","topicOpen"->"topicClose","authorOn"->"authorOff","claudeOn"->"claudeOff")
  pure val changes = suspend.union(restore.keys()).union(Set("restart","unwritten","held","admit","submit","uncertain",
    "prune","minute","lastMs","tick","fiveMinutes"))
  pure val events = changes.union(sources).union(policies).union(finish).union(rejected)
  pure def timeout(policy:str):int =
    if (policy=="immediate") 0 else if (policy=="override") 1 else if (policy=="seconds") 60000
    else if (policy=="default") 300000 else -1
  pure def live(s:Watch):bool = s.deadline>=0 and not(s.closed)
  pure def openNotice(s:Watch):bool = s.notice=="pending" or s.notice=="admitted"
  pure def frame(s:Watch):Frame = {tracking:live(s),visible:openNotice(s) and s.blocks==Set(),
    issued:s.issued,covered:s.deadline>=0}
  pure def receive(s:Watch):Watch = {
    val ms = timeout(s.policy)
    val eligible = Set("envelope","inline").contains(s.source) and ms>=0

    if (s.source=="" or s.closed or not(s.first)) s
    else { ...s,first:false,deadline:if (eligible) s.now+ms else -1 }
  }
  pure def sweep(s:Watch):Watch =
    if (live(s) and s.blocks==Set() and s.now>=s.deadline and s.issued==0)
      { ...s,notice:"pending",issued:s.issued+1 }
    else s
  pure def observe(s:Watch,e:str):Watch =
    if (sources.contains(e) and s.source=="" and not(s.closed)) { ...s,source:e }
    else if (policies.contains(e)) { ...s,policy:e }
    else if (e=="held") receive(s)
    else if (finish.contains(e)) { ...s,closed:true,notice:if (openNotice(s)) "revoked" else s.notice }
    else if (suspend.contains(e)) { ...s,blocks:s.blocks.union(Set(e)) }
    else if (restore.keys().contains(e)) { ...s,blocks:s.blocks.exclude(Set(restore.get(e))) }
    else if (e=="admit" and s.blocks==Set() and s.notice=="pending") { ...s,notice:"admitted" }

    else if (e=="unwritten" and s.notice=="admitted") { ...s,notice:"pending" }
    else if ((e=="restart" or e=="uncertain") and s.notice=="admitted") { ...s,notice:"uncertain" }
    else if (e=="submit" and (s.notice=="admitted" or s.notice=="uncertain")) { ...s,notice:"submit" }
    else if (e=="prune" and s.notice=="submit") { ...s,notice:"none" }
    else if (e=="minute") { ...s,now:s.now+60000 }
    else if (e=="lastMs") { ...s,now:s.now+299999 }
    else if (e=="tick") { ...s,now:s.now+1 }
    else if (e=="fiveMinutes") { ...s,now:s.now+300000 }
    else s
  pure def advance(s:Watch,e:str):Watch = sweep(observe(s,e))
  var saved:Watch
  var event:str
  var state:Frame
  action init = all {saved'=initial,event'="init",state'=frame(initial)}
  action take(e:str):bool = {
    val t = advance(saved,e)
    all {saved'=t,event'=e,state'=frame(t)}
  }
  action step = { nondet e = events.oneOf() take(e) }

  run evidenceTest = init.expect(tuples(sources,policies).forall(((source,policy))=>{
    val s = { ...initial,source:source,policy:policy }
    val held = advance(s,"held")
    val due = advance(held,"fiveMinutes")
    val expected = (source=="inline" or source=="envelope") and Set("default","override","seconds","immediate").contains(policy)
    and {
      live(held)==expected, held.issued==(if (expected and policy=="immediate") 1 else 0), frame(due).visible==expected,
      advance(advance(held,"default"),"held").deadline==held.deadline,
      rejected.union(sources).forall(e=>advance(advance(s,e),"held")==held),
    }
  }))
  run revokeTest = init.expect(finish.forall(e=>{
    val sent = advance(initial,"envelope")
    val h = receive(sent)
    val due = advance(h,"fiveMinutes")
    val a = advance(due,"admit")
    and {
      Set(sent,h,due,a).forall(s=>{
        val t = advance(advance(advance(s,e),"held"),"fiveMinutes")
        not(live(t)) and not(frame(t).visible) and t.issued==s.issued
      }),
      Set("submit","uncertain").forall(k=>advance(advance(a,k),e).notice==k),
    }
  }))
  run independentTest = init.expect(tuples(Set("envelope","inline"),Set("passive","pickup","inline")).forall(((left,right))=>{
    val first = receive({ ...initial,source:left })
    val second = receive({ ...initial,source:right,policy:"seconds" })
    val t = advance(first,"fiveMinutes")
    and {
      advance(first,"minute").issued==0, advance(second,"minute").issued==(if (right=="inline") 1 else 0),
      advance(advance(second,"queued"),"fiveMinutes").issued==0, t.issued==1,
      events.forall(e=>advance(t,e).issued==1),
    }
  }))
  run gatesTest = init.expect(restore.keys().forall(k=>{
    val held = receive({ ...initial,source:"envelope" })
    val pending = advance(held,"fiveMinutes")
    val off = restore.get(k)
    val hidden = advance(held,off)
    val due = advance(hidden,"fiveMinutes")
    and {
      due.issued==0, advance(due,k)==pending,
      Set(pending,advance(pending,"admit")).forall(s=>{
        val paused = advance(s,off)
        not(frame(paused).visible) and advance(paused,k)==s and
          finish.forall(e=>{
            val settled = advance(advance(paused,e),k)
            not(frame(settled).visible) and frame(settled).covered and not(live(settled))
          })
      }),
    }
  }))
  run gatesReplayTest = init.then(take("envelope")).then(take("held")).then(take("claudeOff"))
    .then(take("fiveMinutes")).then(take("topicClose")).then(take("claudeOn")).expect(state.issued==0)
    .then(take("topicOpen")).expect(state.visible).then(take("authorOff")).then(take("restart"))
    .then(take("authorOn")).then(take("admit")).then(take("topicClose")).expect(not(state.visible))
    .then(take("topicOpen")).then(take("claudeOff")).then(take("unwritten")).then(take("claudeOn"))
    .then(take("admit")).then(take("submit")).then(take("topicClose")).then(take("topicOpen"))
    .expect(not(state.visible) and state.issued==1)
  run settledReplayTest = init.then(take("inline")).then(take("held")).then(take("fiveMinutes"))
    .then(take("claudeOff")).then(take("reply")).then(take("restart")).then(take("claudeOn"))
    .then(take("fiveMinutes")).expect(state.covered and not(state.tracking or state.visible))
  run deadlineReplayTest = init.then(take("envelope")).then(take("diagnostic")).then(take("oldToken")).then(take("wrongRoute"))
    .then(take("minute")).then(take("held"))
    .then(take("lastMs")).then(take("held")).then(take("restart")).then(take("tick"))
    .then(take("held")).then(take("restart")).then(take("queued")).expect(not(state.visible) and state.issued==1)
  run inlineReplayTest = init.then(take("seconds")).then(take("inline")).then(take("held"))
    .then(take("default")).then(take("minute")).then(take("queued")).then(take("held"))
    .then(take("fiveMinutes")).expect(state.issued==1 and not(state.tracking))
  run lateReplayTest = init.then(take("inline")).then(take("queued")).then(take("held"))
    .then(take("fiveMinutes")).expect(state.issued==0)
  run approvalOnlyReplayTest = init.then(take("hold")).then(take("envelope")).then(take("held")).then(take("default"))
    .then(take("held")).then(take("fiveMinutes")).expect(state.issued==0)
  run suspendedReplayTest = init.then(take("override")).then(take("envelope")).then(take("held")).then(take("pause"))
    .then(take("tick")).then(take("restart")).then(take("resume")).then(take("pause"))
    .then(take("resume")).then(take("reply")).expect(state.issued==1 and not(state.visible))
  run admittedReplayTest = init.then(take("envelope")).then(take("held")).then(take("fiveMinutes")).then(take("admit"))
    .then(take("context")).then(take("unwritten")).then(take("restart")).expect(not(state.visible))
  run unknownReplayTest = init.then(take("immediate")).then(take("envelope")).then(take("held")).then(take("admit"))
    .then(take("restart")).then(take("unwritten")).then(take("held")).then(take("fiveMinutes"))
    .expect(state.issued==1 and not(state.visible))
  run unwrittenReplayTest = init.then(take("envelope")).then(take("held")).then(take("fiveMinutes")).then(take("admit"))
    .then(take("unwritten")).then(take("admit")).then(take("pause")).then(take("submit"))
    .then(take("resume")).expect(state.issued==1 and not(state.visible))
  run onceReplayTest = init.then(take("envelope")).then(take("held")).then(take("fiveMinutes")).then(take("admit"))
    .then(take("submit")).then(take("prune")).then(take("restart")).then(take("held"))
    .then(take("fiveMinutes")).expect(state.issued==1 and not(state.visible))
  run recipientReplayTest = init.then(take("envelope")).then(take("held")).then(take("moveBack")).then(take("fiveMinutes")).expect(state.issued==0)
  run senderReplayTest = init.then(take("envelope")).then(take("held")).then(take("fiveMinutes")).then(take("senderSwitch"))
    .expect(state.issued==1 and not(state.visible))
  run refusedReplayTest = init.then(take("envelope")).then(take("held")).then(take("fiveMinutes")).then(take("refused")).expect(not(state.visible))
  run expiryReplayTest = init.then(take("envelope")).then(take("held")).then(take("expired")).then(take("fiveMinutes")).expect(state.issued==0)
}
