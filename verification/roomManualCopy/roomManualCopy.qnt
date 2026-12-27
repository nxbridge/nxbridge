module roomManualCopy {


  type Slot = {source:str,seat:str,delivery:str,paused:bool,subjectOn:bool,recipientOn:bool}
  pure val first = {source:"new",seat:"member",delivery:"none",paused:false,subjectOn:true,recipientOn:true}
  pure val second = { ...first,seat:"absent" }


  pure val subjectLost = Set("subjectRejoin","subjectSession")
  pure val recipientLost = Set("rejoin","session","endpoint")
  pure val finish = Set("sent","unknown","restart")
  pure val inert = Set("subjectEndpoint","wake","claimSelf")
  pure val copies = Set("copy","copyUnchecked")
  pure val shared = subjectLost.union(copies).union(Set("legacyReady","pairReady","promote","pause","resume",
    "disableSubject","enableSubject","sweep","modeDefault","modeOther","subjectEndpoint","restart","claimSelf"))
  pure val forA = Map("claimA"->"claim","wakeA"->"wake","disableA"->"disable","enableA"->"enable",
    "sentA"->"sent","unsentA"->"unsent","unknownA"->"unknown","rejoinA"->"rejoin","sessionA"->"session","endpointA"->"endpoint")
  pure val forB = Map("claimB"->"claim","joinB"->"join","reserveB"->"reserve","bindB"->"bind",
    "sentB"->"sent","unknownB"->"unknown","rejoinB"->"rejoin","sessionB"->"session","endpointB"->"endpoint")
  pure val events = shared.union(forA.keys()).union(forB.keys())
  pure def opA(e:str):str = if (forA.keys().contains(e)) forA.get(e) else e
  pure def opB(e:str):str = if (forB.keys().contains(e)) forB.get(e) else e
  pure def live(s:Slot):bool = s.source=="ready" or s.source=="unchecked"
  pure def eligible(s:Slot):bool =
    live(s) and s.seat=="member" and not(s.paused) and s.subjectOn and s.recipientOn
  pure def pending(s:Slot):bool = s.delivery=="pending" and eligible(s)
  pure def current(s:Slot):bool = s.delivery=="claimed" and eligible(s)



  pure def move(s:Slot,e:str):Slot =
    if (copies.contains(e) and s.source=="new" and s.subjectOn and not(s.paused))
      { ...s,source:if (e=="copy") "ready" else "unchecked",delivery:if (s.seat=="member") "pending" else "none" }
    else if (s.source=="unchecked" and e=="modeDefault") { ...s,source:"ready" }
    else if (s.source=="unchecked" and e=="modeOther") { ...s,source:"mismatch" }
    else if (s.source=="mismatch" and e=="sweep") { ...s,source:"invalid" }
    else if (e=="legacyReady" and s.source=="new" or e=="promote" and s.source=="pair") { ...s,source:"legacy" }
    else if (e=="pairReady" and s.source=="new") { ...s,source:"pair" }
    else if (subjectLost.contains(e) and live(s)) { ...s,source:"invalid" }
    else if (recipientLost.contains(e) and live(s) and s.seat=="member") { ...s,seat:"changed" }
    else if (e=="join" and s.seat=="absent" or e=="bind" and s.seat=="reserved") { ...s,seat:"member" }
    else if (e=="reserve" and s.seat=="absent") { ...s,seat:"reserved" }
    else if (e=="pause" or e=="resume") { ...s,paused:e=="pause" }
    else if (e=="disableSubject" or e=="enableSubject") { ...s,subjectOn:e=="enableSubject" }
    else if (e=="disable" or e=="enable") { ...s,recipientOn:e=="enable" }

    else if (e=="claim" and pending(s)) { ...s,delivery:"claimed" }
    else if (s.delivery=="claimed" and e=="unsent") { ...s,delivery:"pending" }
    else if (s.delivery=="claimed" and finish.contains(e)) { ...s,delivery:"spent" }
    else s
  pure def added(s:Slot,t:Slot):bool = s.delivery=="none" and t.delivery!="none"
  pure def received(s:Slot,t:Slot):bool = s.delivery!="claimed" and t.delivery=="claimed"
  pure val installed = Set("unchecked","ready","mismatch","invalid")
  pure def valid(s:Slot):bool = and {
    s.delivery=="none" or installed.contains(s.source) and Set("member","changed").contains(s.seat),
    s.seat=="changed" implies installed.contains(s.source),
  }
  pure val cases = tuples(installed.union(Set("new","pair","legacy")),Set("absent","reserved","self","member","changed"),
    Set("none","pending","claimed","spent"),Set(false,true),Set(false,true),Set(false,true))
    .map(((o,m,d,p,x,y))=>{source:o,seat:m,delivery:d,paused:p,subjectOn:x,recipientOn:y}).filter(s=>valid(s))
  pure def safe(s:Slot,e:str):bool = {
    val t=move(s,e)
    val confirm=copies.contains(e) and s.source=="new" and s.subjectOn and not(s.paused)
    and {
      valid(t),
      (s.source!="new") implies t.source!="new",
      (not(live(s)) and live(t))==confirm,
      confirm implies t.source==(if (e=="copy") "ready" else "unchecked"),
      added(s,t)==(confirm and s.seat=="member"),
      s.delivery!="none" implies t.delivery!="none",
      (inert.contains(e) or e=="sweep" and s.source!="mismatch") implies t==s,
      (s.source=="unchecked" and e=="modeOther") implies (t.source=="mismatch" and not(pending(t) or current(t))),
      (s.source=="unchecked" and e=="modeDefault") implies t.source=="ready",
      (s.source=="ready" and (e=="modeDefault" or e=="modeOther")) implies t==s,
      s.source=="mismatch" implies t.source==(if (e=="sweep") "invalid" else "mismatch"),
      (s.source=="invalid" or live(s) and subjectLost.contains(e)) implies t.source=="invalid",
      (s.seat=="changed" or s.seat=="member" and live(s) and recipientLost.contains(e)) implies t.seat=="changed",
      (pending(t) or current(t)) implies (live(t) and t.seat=="member" and t.subjectOn and t.recipientOn and not(t.paused)),
      received(s,t)==(e=="claim" and pending(s)),
      (s.delivery=="claimed" and t.delivery=="pending") implies e=="unsent",
      (s.delivery=="claimed" and finish.contains(e) or s.delivery=="spent") implies t.delivery=="spent",
      (s.delivery=="pending" and e!="claim" or s.delivery=="claimed" and not(finish.contains(e)) and e!="unsent")
        implies t.delivery==s.delivery,
    }
  }

  var a:Slot
  var b:Slot
  var event:str
  var state:{addedA:bool,addedB:bool,pendingA:bool,pendingB:bool,currentA:bool,currentB:bool,claimed:str}
  action record(x:Slot,y:Slot,u:Slot,v:Slot,e:str):bool = all {
    a'=u,b'=v,event'=e,
    state'={addedA:added(x,u),addedB:added(y,v),pendingA:pending(u),pendingB:pending(v),
      currentA:current(u),currentB:current(v),claimed:if (received(x,u)) "A" else if (received(y,v)) "B" else ""}
  }
  action init = record(first,second,first,second,"init")
  action take(e:str):bool = record(a,b,move(a,opA(e)),move(b,opB(e)),e)
  action step = { nondet e=events.oneOf() take(e) }
  pure val operations = shared.union(forA.keys().map(e=>forA.get(e))).union(forB.keys().map(e=>forB.get(e)))
  run safetyTest = init.expect(cases.forall(s=>operations.forall(e=>safe(s,e))))
  run independentTest = init.expect(cases.forall(s=>and {
    forA.keys().forall(e=>move(s,opB(e))==s),
    forB.keys().forall(e=>move(s,opA(e))==s),
  }))
  run progressTest = init.expect(cases.forall(s=>{
    val open=move(move(move(s,"resume"),"enableSubject"),"enable")
    val claimed=move(open,"claim")
    val retry=move(move(claimed,"unsent"),"claim")
    (live(s) and s.seat=="member" and Set("pending","claimed").contains(s.delivery))
      implies (current(claimed) and current(retry))
  }))
  run audienceReplayTest = init.then(take("joinB")).then(take("copy")).expect(state.addedA and state.addedB)
    .then(take("modeOther")).then(take("sweep")).then(take("restart")).then(take("claimSelf")).then(take("wakeA")).expect(state.pendingA)
    .then(take("claimA")).expect(state.claimed=="A" and state.pendingB).then(take("claimA")).expect(state.claimed=="")
    .then(take("sentA")).then(take("sweep")).then(take("claimA")).expect(state.claimed=="")
    .then(take("claimB")).expect(state.claimed=="B").then(take("unknownB")).then(take("restart"))
    .then(take("claimB")).expect(state.claimed=="")
  run blockedReplayTest = init.then(take("disableA")).then(take("copy")).expect(state.addedA and not(state.pendingA))
    .then(take("claimA")).then(take("enableA")).then(take("pause")).then(take("claimA")).then(take("resume"))
    .then(take("disableSubject")).then(take("claimA")).then(take("enableSubject")).then(take("claimA"))
    .expect(state.currentA).then(take("pause")).expect(not(state.currentA)).then(take("unsentA"))
    .then(take("resume")).then(take("claimA")).expect(state.claimed=="A")
  run mismatchReplayTest = init.then(take("joinB")).then(take("copyUnchecked")).then(take("claimA")).expect(state.currentA)
    .then(take("modeOther")).expect(not(state.currentA or state.pendingB)).then(take("claimB")).expect(state.claimed=="")
    .then(take("sweep")).then(take("modeDefault")).then(take("sweep")).then(take("unsentA"))
    .then(take("claimA")).then(take("claimB")).expect(not(state.currentA or state.currentB))
  run beforeSweepReplayTest = init.then(take("copyUnchecked")).then(take("modeOther")).then(take("modeDefault"))
    .then(take("claimA")).expect(state.claimed=="").then(take("sweep")).then(take("claimA")).expect(state.claimed=="")
  run verifiedReplayTest = init.then(take("joinB")).then(take("copyUnchecked")).then(take("modeDefault"))
    .then(take("claimA")).then(take("modeOther")).then(take("sweep")).expect(state.currentA and state.pendingB)
    .then(take("claimB")).expect(state.claimed=="B")
  run endpointsReplayTest = init.then(take("joinB")).then(take("copy")).then(take("claimA"))
    .then(take("subjectEndpoint")).expect(state.currentA and state.pendingB).then(take("endpointA"))
    .expect(not(state.currentA) and state.pendingB).then(take("endpointB")).then(take("claimB")).expect(state.claimed=="")
  run recipientsReplayTest = init.then(take("joinB")).then(take("copy")).then(take("claimA")).then(take("rejoinA"))
    .expect(not(state.currentA) and state.pendingB).then(take("claimB")).expect(state.currentB)
    .then(take("sessionB")).expect(not(state.currentB))
  run lateReplayTest = init.then(take("copy")).then(take("joinB")).then(take("sweep")).then(take("claimB"))
    .expect(state.claimed=="").then(take("claimA")).then(take("subjectSession")).expect(not(state.currentA))
  run unboundReplayTest = init.then(take("reserveB")).then(take("copy")).then(take("bindB")).then(take("claimB"))
    .expect(state.claimed=="").then(take("subjectRejoin")).then(take("claimA")).expect(state.claimed=="")
  run legacyReplayTest = init.then(take("legacyReady")).then(take("restart")).then(take("sweep"))
    .then(take("claimA")).expect(state.claimed=="")
  run pairHistoryReplayTest = init.then(take("pairReady")).then(take("promote")).then(take("joinB"))
    .then(take("sweep")).then(take("claimA")).then(take("claimB")).expect(not(state.currentA or state.currentB))
}
