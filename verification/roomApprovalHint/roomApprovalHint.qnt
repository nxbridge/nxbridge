module roomApprovalHint {


  type Copy = { id:str, host:str, role:str, release:str, phase:str, gate:str, policy:str, receiver:str }
  pure val direct = {id:"A",host:"claude",role:"named",release:"ready",phase:"accepted",
    gate:"current",policy:"default",receiver:"prompting"}
  pure val second = { ...direct,id:"B" }
  pure val other = { ...direct,id:"G",host:"agy" }
  pure val classes = Set("prompting","bypass","unknown")
  pure val policies = Set("default","accept","hold","refuse","unknown")
  pure val phases = Set("accepted","sending","runtimeQueued","held","unknown","contextObserved","responded","refused","expired")

  pure val gates = Set("current","oldRecipient","offline","transition","stale","disabled","paused","history","launch","missingPath")

  pure def approval(sender:str,c:Copy):bool = c.policy=="default" and
    Set("prompting","bypass").contains(sender) and Set("prompting","bypass").contains(c.receiver) and sender!=c.receiver
  pure def hints(sender:str,currentAuthor:bool,copies:Set[Copy]):Set[str] = if (not(currentAuthor)) Set() else copies.filter(c =>
    c.host=="claude" and c.gate=="current" and c.release=="ready" and c.phase=="accepted" and
    Set("named","all","implicitBroadcast","operator").contains(c.role) and approval(sender,c)).map(c => c.id)


  var event:str
  var state:{lines:int,a:bool,b:bool}
  action receipt(e:str,sender:str,copies:Set[Copy]):bool = {
    val ids = hints(sender,true,copies)
    all {event'=e, state'={lines:if (ids.size()>0) 1 else 0,a:ids.contains("A"),b:ids.contains("B")}}
  }
  action init = receipt("init","unknown",Set())
  action send(e:str,c:Copy):bool = receipt(e,"bypass",Set(c))

  run evidenceTest = init.expect(tuples(classes,classes,policies).forall(((s,r,p))=>{
    val mismatch = (s=="prompting" and r=="bypass") or (s=="bypass" and r=="prompting")
    hints(s,true,Set({ ...direct,receiver:r,policy:p })).contains("A") == (p=="default" and mismatch)
  }))
  run copyTest = init.expect(tuples(gates,phases,Set("ready","deferred","cancelled"),
    Set("named","all","implicitBroadcast","operator","passive","passiveClose")).forall(((g,p,r,k))=>{
    val a = { ...direct,gate:g,phase:p,release:r,role:k }
    val expected = g=="current" and p=="accepted" and r=="ready" and k!="passive" and k!="passiveClose"
    val selected = hints("bypass",true,Set(a,other))
    val both = Set(a,second)
    and {
      selected == (if (expected) Set("A") else Set()),
      hints("bypass",true,both) == selected.union(Set("B")),
      hints("bypass",false,both) == Set()
    }
  }))
  run policyReplayTest = init.then(send("named",direct)).expect(state.a)
    .then(send("accept",{ ...direct,policy:"accept" })).then(send("hold",{ ...direct,policy:"hold" }))
    .then(send("refuse",{ ...direct,policy:"refuse" })).then(send("unknownPolicy",{ ...direct,policy:"unknown" }))
    .then(receipt("same","prompting",Set(direct))).then(receipt("unknownSender","unknown",Set(direct)))
    .then(send("unknownReceiver",{ ...direct,receiver:"unknown" })).expect(state.lines==0)
    .then(receipt("reverseClasses","prompting",Set({ ...direct,receiver:"bypass" }))).expect(state.a)
  run directionReplayTest = init.then(send("fromClaude",{ ...direct,host:"codex" }))
    .then(receipt("toOther","bypass",Set(other,{ ...direct,role:"passive" })))
    .then(receipt("topicHeld","bypass",Set(other,{ ...direct,role:"passive",release:"deferred" }))).expect(state.lines==0)
    .then(receipt("all","bypass",Set(other,{ ...direct,role:"all" }))).expect(state.a)

    .then(send("implicitBroadcast",{ ...direct,role:"implicitBroadcast" })).expect(state.a)
    .then(send("passiveClose",{ ...direct,role:"passiveClose" })).expect(state.lines==0)
    .then(send("operator",{ ...direct,role:"operator" })).expect(state.a)
  run gateReplayTest = init.then(send("disabled",{ ...direct,gate:"disabled" }))
    .then(send("offline",{ ...direct,gate:"offline" })).then(send("transition",{ ...direct,gate:"transition" }))
    .then(send("history",{ ...direct,gate:"history" })).expect(state.lines==0)
    .then(send("restored",direct)).expect(state.a)

  run receiptReplayTest = init.then(send("named",direct)).expect(state.a)
    .then(send("sending",{ ...direct,phase:"sending" })).then(send("queued",{ ...direct,phase:"runtimeQueued" }))
    .then(send("read",{ ...direct,phase:"contextObserved" })).expect(state.lines==0)
  run multipleReplayTest = init.then(receipt("both","bypass",Set(direct,second)))
    .expect(state.lines==1 and state.a and state.b)
    .then(receipt("readA","bypass",Set({ ...direct,phase:"contextObserved" },second)))
    .expect(state.lines==1 and not(state.a) and state.b)
    .then(receipt("readBoth","bypass",Set({ ...direct,phase:"contextObserved" },{ ...second,phase:"contextObserved" })))
    .expect(state.lines==0)
}
