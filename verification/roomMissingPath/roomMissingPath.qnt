module roomMissingPath {



  type Facts = { missing:bool, route:str, gate:str, a:bool, b:bool, c:bool, report:str, other:bool,
    sentA:bool, sentC:bool, sentB:bool, batchA:bool, batchC:bool }
  pure val initial = {missing:false,route:"direct",gate:"open",a:false,b:false,c:false,report:"none",other:false,
    sentA:false,sentC:false,sentB:false,batchA:false,batchC:false}
  pure val routes = Set("direct","live","daemon")
  pure val gates = Set("open","paused","active","settings","busy")
  pure val reports = Set("none","status","otherIncident","queued","reported","denied")
  pure def eligiblePath(s:Facts):bool = s.missing and s.route=="direct" and Set("open","busy").contains(s.gate)
  pure def offer(s:Facts):bool = eligiblePath(s) and not(Set("queued","reported").contains(s.report))
    and ((s.a and not(s.sentA or s.batchA)) or (s.c and not(s.sentC or s.batchC)))
  pure def view(s:Facts):{a:bool,b:bool,c:bool} = {a:offer(s) and s.a,
    b:eligiblePath(s) and s.b and not(s.other or s.sentB),c:offer(s) and s.c}
  pure def after(s:Facts,e:str):Facts =
    if (routes.contains(e)) { ...s,route:e }
    else if (gates.contains(e)) { ...s,gate:e }
    else if (e=="missing") { ...s,missing:true }
    else if (e=="recovering" or e=="clear") { ...s,missing:false }

    else if (e=="changed") { ...initial,a:s.a,b:s.b,c:s.c,gate:if (s.gate=="paused") "paused" else "open" }
    else if (e=="newRecovery") { ...s,report:"none",other:false }
    else if (reports.contains(e) and s.report!="reported") { ...s,report:e }
    else if (e=="queuedB") { ...s,other:true }
    else if (e=="addA") { ...s,a:true }
    else if (e=="addB") { ...s,b:true }
    else if (e=="addC") { ...s,c:true }
    else if (Set("readA","queueA","unknownA").contains(e)) { ...s,a:false }
    else if (e=="leaveA") { ...s,a:false,c:false,report:"none",sentA:false,sentC:false,batchA:false,batchC:false }
    else if (e=="readB") { ...s,b:false }
    else if (e=="submitB" and view(s).b) { ...s,sentB:true }
    else if (e=="claimA" and offer(s) and not(s.batchA or s.batchC)) { ...s,batchA:s.a,batchC:s.c }
    else if (e=="unsentA") { ...s,batchA:false,batchC:false }
    else if (Set("submittedA","uncertainA").contains(e) and (s.batchA or s.batchC))
      { ...s,sentA:s.batchA,sentC:s.batchC,batchA:false,batchC:false }
    else s
  pure val events = routes.union(gates).union(reports).union(Set("missing","recovering","clear","changed","newRecovery",
    "queuedB","addA","addB","addC","readA","queueA","unknownA","readB","leaveA","claimA","submittedA","uncertainA",
    "unsentA","submitB","unknownCopy","queuedCopy","owing","refresh"))
  var facts:Facts
  var event:str
  var state:{a:bool,b:bool,c:bool}
  action record(s:Facts,e:str):bool = all {facts'=s,event'=e,state'=view(s)}
  action init = record(initial,"init")
  action take(e:str):bool = record(after(facts,e),e)
  action step = { nondet e=events.oneOf() take(e) }
  run isolationTest = init.expect(tuples(routes,gates,reports,Set(false,true),Set(false,true)).forall(((p,g,r,a,b))=>{
    val s = { ...initial,missing:true,route:p,gate:g,report:r,a:a,b:b }
    val v = view(s)
    and {
      (v.a or v.b or v.c) implies (p=="direct" and (g=="open" or g=="busy")),
      v.a implies (a and r!="queued" and r!="reported"),
      v.b implies b, not(v.c),
      eligiblePath(s) and b implies v.b,
      eligiblePath(s) and a and Set("none","status","otherIncident","denied").contains(r) implies v.a,
      view(after(s,"leaveA")).b==v.b, view(after(s,"queuedB")).a==v.a,
      not(view(after(s,"changed")).b), not(view(after(s,"queueA")).a)
    }
  }))
  run creditTest = init.expect(tuples(Set(false,true),Set(false,true),Set(false,true),Set(false,true)).forall(((a,c,x,y))=>{
    val s = { ...initial,missing:true,a:a,c:c,sentA:x,sentC:y }
    val t = after(s,"claimA")
    and {
      not(offer(after(t,"submittedA"))),not(offer(after(t,"uncertainA"))),
      after(t,"unsentA")==s,
      (a and not(x) or c and not(y)) implies offer(s),
      view(s).a implies a, view(s).c implies c
    }
  }))
  run authorsReplayTest = init.then(take("missing")).then(take("unknownCopy")).then(take("queuedCopy")).then(take("owing"))
    .then(take("addA")).then(take("addB")).then(take("addC")).then(take("readA")).then(take("readB"))
    .then(take("leaveA")).expect(not(state.a or state.b or state.c))
  run routeReplayTest = init.then(take("addB")).then(take("missing")).then(take("live")).then(take("missing"))
    .then(take("direct")).then(take("recovering")).then(take("missing")).then(take("changed")).expect(not(state.b))
  run daemonReplayTest = init.then(take("addA")).then(take("daemon")).then(take("missing")).expect(not(state.a))
  run managedReplayTest = init.then(take("addA")).then(take("addB")).then(take("active")).then(take("missing"))
    .then(take("busy")).then(take("open")).then(take("status")).then(take("otherIncident"))
    .then(take("queued")).then(take("reported")).then(take("refresh")).expect(not(state.a) and state.b)
    .then(take("newRecovery")).then(take("queuedB")).expect(state.a and not(state.b))
  run blockersReplayTest = init.then(take("addA")).then(take("missing")).then(take("settings")).then(take("open"))
    .then(take("queued")).then(take("denied")).then(take("paused")).then(take("open")).expect(state.a)
  run creditReplayTest = init.then(take("missing")).then(take("addA")).then(take("claimA")).then(take("unsentA"))
    .then(take("claimA")).then(take("addC")).then(take("submittedA")).expect(state.c)
    .then(take("claimA")).then(take("uncertainA")).then(take("unsentA")).then(take("readA"))
    .then(take("clear")).then(take("missing")).expect(not(state.c))
  run receiptReplayTest = init.then(take("missing")).then(take("addA")).then(take("queueA")).then(take("addB"))
    .then(take("submitB")).then(take("addC")).expect(state.c and not(state.a or state.b))
  run originReplayTest = init.then(take("addA")).then(take("missing")).then(take("queued")).then(take("leaveA"))
    .then(take("addC")).expect(state.c).then(take("changed")).then(take("missing")).expect(state.c)
}
