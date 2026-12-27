


module takeoverPermissionChain {
  type Chain = {phase:str,native:str,opened:str,origin:str,offered:str,intent:str,effect:str,detached:bool,scopeChanged:bool,
    previous:Set[str],latest:str,path:Set[str]}
  pure val initial = {phase:"idle",native:"A",opened:"",origin:"",offered:"",intent:"",effect:"",detached:false,scopeChanged:false,
    previous:Set(),latest:"",path:Set()}
  pure val changes = Map("closeA"->"A","closeB"->"B","closeC"->"C")
  pure val exits = Set("promote","leave","sameSessionRejoin")
  pure val ignored = Set("unreadable","olderOffset","wrongFile","staleRead","staleIntentProof","adopted","neverStarted",
    "queuedAck","wrongWriter","confirmClosed")
  pure val openings = Set("open","claimUncertain")
  pure val interrupts = Set("restart","handoff")
  pure val events = changes.keys().union(exits).union(ignored).union(Set("open","newScope","external","read",
    "keep","release","readopt","sessionChange","claimUncertain","untracked",
    "writeAhead","send","nativeApplied","verifiedRestore","notApplied","oldIntentProof","freshRead","writerExited")).union(interrupts)
  pure def pending(s:Chain):bool = s.phase=="idle" and s.offered!=""
  pure def retired(s:Chain):bool = Set("retired","retiredOpen").contains(s.phase)
  pure def foreground(s:Chain):bool = Set("open","blind","overlap","retiredOpen").contains(s.phase)
  pure def fresh(policy:str):Chain = { ...initial,native:policy }



  pure def held(s:Chain):bool = s.intent!=""
  pure def busy(s:Chain):bool = Set("open","closing","overlap","unresolved").contains(s.phase) or (retired(s) and held(s))
  pure def original(s:Chain):bool = held(s) and s.intent!="crossed" and not(retired(s))
  pure def clearIntent(s:Chain):Chain = { ...s,intent:"",effect:"" }
  pure def crossed(s:Chain):str = if (held(s)) "crossed" else ""
  pure def resetHistory(s:Chain,policy:str):Chain = { ...fresh(policy),intent:crossed(s),effect:s.effect }
  pure def accept(s:Chain):Chain = {
    val prefix = if (s.latest==s.opened) s.previous else Set()
    val earlier = if (s.opened==s.native) prefix else prefix.union(Set(s.opened))
    if (s.scopeChanged) { ...s,previous:Set(),latest:"" }
    else { ...s,previous:earlier,latest:if (earlier.size()>0) s.native else "" }
  }


  pure def begin(s:Chain):Chain = {
    val t = if (s.phase=="closing") accept(s) else s
    val origin = if (s.origin=="" or s.scopeChanged) s.native else s.origin
    { ...t,phase:"open",opened:s.native,origin:origin,detached:false,scopeChanged:false,intent:crossed(s),
      effect:if (held(s)) "spent" else "",
      offered:if (s.scopeChanged) "" else s.offered }
  }
  pure def observe(s:Chain):Chain = {
    val t = accept(s)
    val offer = not(s.detached) and s.origin!=s.native
    { ...t,phase:"idle",opened:"",detached:false,origin:if (offer) s.origin else "",offered:if (offer) s.native else "" }
  }


  pure def checked(s:Chain):Chain = {
    if (s.phase=="unresolved") {
      if (s.native!=s.latest) resetHistory(s,s.native) else { ...s,phase:"idle",detached:false }
    } else if (s.native!=s.intent) s
    else {
      val t = accept({ ...s,opened:s.latest })
      { ...t,opened:"",path:s.path.union(Set(s.latest)) }
    }
  }
  pure def interrupted(s:Chain):Chain =
    if (s.effect=="armed" or s.effect=="ordered") s.with("effect","spent") else s

  pure def isolate(s:Chain):Chain = {
    val keep = held(s) and s.effect!="armed"
    { ...initial,phase:if (keep and foreground(s)) "retiredOpen" else "retired",native:"",
      detached:keep,intent:if (keep) "isolated" else "",effect:if (keep) "spent" else "" }
  }

  pure def discharge(s:Chain):Chain =
    if (retired(s)) clearIntent(s).with("detached",false)
    else if (original(s)) fresh(s.native).with("phase",if (foreground(s)) "blind" else "idle")
    else clearIntent(s)

  pure def duringIntent(s:Chain,e:str):Chain =
    if (e=="send" and s.effect=="armed") s.with("effect","pending")
    else if (e=="nativeApplied" and s.effect=="pending") { ...s,native:s.intent,effect:"spent" }
    else if (s.phase=="overlap") {
      if (changes.keys().contains(e)) { ...s,phase:"unresolved",native:changes.get(e) }
      else if (e=="newScope") { ...s,previous:Set(),latest:"",path:Set() }
      else s
    }
    else if (openings.contains(e) and s.effect=="ordered") begin(checked(s))
    else if (openings.contains(e)) interrupted(s).with("phase","overlap")
    else if (Set("untracked","external","newScope").contains(e))
      { ...interrupted(s),phase:"overlap",previous:Set(),latest:"",path:Set() }
    else if (s.effect!="ordered") s
    else if (s.phase=="unresolved") { if (e=="freshRead") clearIntent(checked(s)) else s }
    else if ((e=="verifiedRestore" and s.native==s.intent) or (e=="notApplied" and s.native!=s.intent))
      clearIntent(checked(s))
    else s
  pure def advance(s:Chain,e:str):Chain =
    if (s.phase=="released") { if (e=="readopt") fresh(s.native) else s }
    else if (interrupts.contains(e)) interrupted(s)
    else if (e=="oldIntentProof" and not(foreground(s)) and Set("pending","spent").contains(s.effect))
      s.with("effect","ordered")
    else if (e=="writerExited" and held(s) and s.effect!="armed") discharge(s)
    else if (retired(s)) {
      if (foreground(s) and changes.keys().contains(e)) s.with("phase","retired")
      else if (e=="freshRead" and s.effect=="ordered") discharge(s)
      else s
    }
    else if (e=="release" and held(s) and s.effect!="armed") s
    else if (e=="release") { ...fresh(s.native),phase:"released" }
    else if (e=="sessionChange") isolate(s)
    else if (s.phase=="blind") { if (changes.keys().contains(e)) resetHistory(s,changes.get(e)) else s }
    else if (exits.contains(e)) { ...s,origin:"",offered:"",detached:busy(s),
      effect:if (s.effect=="armed") "spent" else s.effect }
    else if (original(s)) duringIntent(s,e)
    else if (e=="keep" and pending(s)) { ...s,origin:"",offered:"" }

    else if (e=="writeAhead" and pending(s) and not(s.scopeChanged or held(s)))
      { ...s,intent:s.origin,effect:"armed",origin:"",offered:"" }
    else if (s.intent=="crossed" and s.effect=="ordered" and not(foreground(s)) and e=="freshRead") clearIntent(s)
    else if (openings.contains(e) and s.phase!="open") begin(s)

    else if (e=="untracked" and s.phase!="open") { ...resetHistory(interrupted(s),s.native),phase:"blind" }


    else if (e=="newScope" and s.phase=="open")
      { ...s,scopeChanged:true,origin:if (s.detached) "" else s.opened,offered:"",previous:Set(),latest:"",path:Set() }
    else if (e=="newScope" and s.phase!="open") begin(resetHistory(s,s.native))
    else if (e=="external" and s.phase=="idle") begin(resetHistory(s,if (s.native=="A") "B" else "A"))
    else if (changes.keys().contains(e) and s.phase=="open") {
      val policy = changes.get(e)
      val path = if (policy==s.native or s.scopeChanged) s.path else s.path.union(Set(s.native))
      { ...s,phase:"closing",native:policy,path:path }
    }
    else if (e=="read" and s.phase=="closing") observe(s)
    else s


  pure def settled(s:Chain,t:Chain):bool = s.detached and
    ((s.phase=="closing" and t.phase!="closing") or
      (Set("overlap","unresolved").contains(s.phase) and not(Set("overlap","unresolved").contains(t.phase) or retired(t))) or
      (retired(s) and not(held(t))))
  pure def reused(s:Chain,t:Chain):bool =
    s.phase=="closing" and pending(t) and s.offered==t.offered and s.origin==t.origin
  pure def legal(s:Chain,e:str):bool = {
    val t = advance(s,e)
    all {
      ignored.contains(e) implies t==s,
      (not(held(s)) and held(t)) implies
        (e=="writeAhead" and pending(s) and not(s.scopeChanged) and t.intent==s.origin and t.previous==s.previous),
      held(t)==(t.effect!=""),
      original(t) implies (Set("idle","overlap","unresolved").contains(t.phase) and t.origin=="" and t.offered==""),
      (original(t) and t.phase=="idle") implies (t.intent!=t.latest and t.previous.contains(t.intent)),
      (t.effect=="armed" or t.effect=="pending") implies original(t),
      (t.effect=="pending" and s.effect!="pending") implies (e=="send" and s.effect=="armed"),
      (e=="nativeApplied") implies
        (if (s.effect=="pending") t.native==s.intent and t.effect=="spent" and t.latest==s.latest else t==s),
      (e=="writeAhead" and held(s)) implies t==s,
      (held(s) and not(held(t))) implies
        ((s.effect=="armed" and Set("sessionChange","release").contains(e)) or e=="writerExited" or
         (s.effect=="ordered" and not(foreground(s)) and Set("verifiedRestore","notApplied","freshRead").contains(e))),
      (held(s) and s.effect!="armed" and e=="writerExited") implies
        (not(held(t)) and foreground(t)==foreground(s) and (if (original(s)) t.latest=="" and not(pending(t)) else t.native==s.native)),
      retired(s) implies (retired(t) and t.native=="" and t.latest=="" and not(pending(t))),
      (retired(s) and held(s) and not(held(t))) implies settled(s,t),
      (foreground(s) and Set("oldIntentProof","freshRead").contains(e)) implies t==s,
      (held(s) and s.effect!="armed" and e=="release") implies t==s,
      (original(s) and t.intent=="crossed") implies (openings.contains(e) and s.effect=="ordered" and
        t.phase=="open" and t.opened==s.native and t.origin==s.native and t.offered==""),
      (original(s) and openings.contains(e) and s.effect!="ordered") implies (t.phase=="overlap" and original(t)),
      Set("overlap","unresolved").contains(s.phase) implies (not(pending(t)) and t.offered==""),
      (s.intent=="crossed" and Set("verifiedRestore","notApplied").contains(e)) implies t==s,
      (s.intent=="crossed" and e=="freshRead") implies (t==s or t==clearIntent(s)),
      (e=="oldIntentProof") implies (t==s or t==s.with("effect","ordered")),
      (t.phase!="closing") implies (t.previous==t.path and (original(t) or t.path==Set() or t.latest==t.native)),
      (t.latest=="")== (t.previous==Set()),
      t.detached implies (busy(t) and t.origin=="" and t.offered==""),
      pending(t) implies (t.origin!="" and t.origin!=t.native and t.offered==t.native and
        (t.scopeChanged or t.previous.contains(t.origin))),
      t.scopeChanged implies (t.previous==Set() and t.latest==""),
      (s.phase=="open" and e=="newScope") implies (t.scopeChanged and t.offered=="" and t.detached==s.detached),
      (s.phase=="closing" and s.scopeChanged and e=="read") implies
        (pending(t)==(not(s.detached) and s.opened!=s.native) and t.scopeChanged and t.previous==Set()),
      (s.phase=="blind") implies (not(pending(t)) and t.previous==Set() and t.origin==""),
      (e=="untracked" and s.phase!="open" and s.phase!="released" and not(retired(s))) implies
        (t.phase==(if (original(s)) "overlap" else "blind") and not(pending(t))),
      exits.contains(e) implies (not(pending(t)) and t.origin=="" and t.offered==""),
      (s.phase=="closing" and e=="read") implies (t.phase=="idle" and t.previous==s.path),
      (s.phase=="closing" and e=="open") implies (t.phase=="open" and t.previous==s.path and t.opened==s.native),
      (s.phase=="closing" and s.detached and Set("read","open","newScope","untracked","claimUncertain").contains(e)) implies
        (settled(s,t) and not(pending(t)) and t.offered=="" and (t.phase!="open" or t.origin==s.native)),
      (s.phase=="closing" and not(s.detached) and e=="read") implies
        (pending(t)==(s.origin!=s.native) and (pending(t) implies t.origin==s.origin)),
      (s.phase=="closing" and s.offered!="" and s.offered==s.native and e=="read") implies reused(s,t),
      reused(s,t) implies (e=="read" and not(s.detached)),
      (t.phase=="released" or e=="sessionChange") implies
        (t.previous==Set() and t.latest=="" and t.origin=="" and t.offered=="" and (held(t) or not(busy(t)))),
      (e=="newScope" and not(original(s)) and Set("idle","closing").contains(s.phase)) implies
        (t.previous==Set() and t.origin==s.native and t.offered==""),
      (e=="keep" and pending(s)) implies (not(pending(t)) and t.previous==s.previous and t.latest==s.latest),
    }
  }

  pure def progress(s:Chain):bool = {
    val closed = if (foreground(s)) advance(s,"closeA") else s
    val ordered = advance(advance(closed,"restart"),"oldIntentProof")
    val read = if (not(original(ordered)) or ordered.phase=="unresolved") "freshRead"
      else if (ordered.native==ordered.intent) "verifiedRestore" else "notApplied"
    not(held(s)) or (held(ordered) and not(held(advance(ordered,read))))
  }
  pure def successors(xs:Set[Chain]):Set[Chain] = xs.map(s=>events.map(e=>advance(s,e))).flatten()
  pure def search(xs:Set[Chain],fringe:Set[Chain]):(Set[Chain],Set[Chain]) = {
    val freshStates = successors(fringe).exclude(xs)
    (xs.union(freshStates),freshStates)
  }
  pure val reachable = 1.to(24).fold((Set(initial),Set(initial)),(x,_)=>search(x._1,x._2))._1
  type View = {closing:bool,detached:bool,held:bool,before:str,after:str,available:bool,reused:bool,settled:bool,
    latest:str,previousA:bool,previousB:bool,previousC:bool}
  pure def view(s:Chain,t:Chain):View = {closing:Set("closing","unresolved").contains(t.phase),
    detached:(Set("closing","unresolved").contains(t.phase) or retired(t)) and t.detached,
    held:held(t),before:if (pending(t)) t.origin else "",after:if (pending(t)) t.offered else "",
    available:pending(t) and not(t.scopeChanged),reused:reused(s,t),settled:settled(s,t),latest:t.latest,previousA:t.previous.contains("A"),
    previousB:t.previous.contains("B"),previousC:t.previous.contains("C")}
  var chain:Chain
  var state:View
  var event:str
  action init = all {chain'=initial,state'=view(initial,initial),event'="init"}
  action take(e:str):bool = all {chain'=advance(chain,e),state'=view(chain,advance(chain,e)),event'=e}
  action step = { nondet e=events.oneOf() take(e) }
  run closureTest = init.expect(successors(reachable).subseteq(reachable) and
    reachable.forall(s=>progress(s) and events.forall(e=>legal(s,e))) and
    reachable.exists(s=>s.phase=="unresolved" and s.effect=="pending" and s.intent=="A" and s.native=="C") and
    reachable.exists(s=>held(s) and pending(s) and s.origin=="B" and s.native=="A") and
    reachable.exists(s=>pending(s) and s.previous==Set("A","B","C")) and
    reachable.exists(s=>s.phase=="closing" and s.detached and s.previous!=s.path))
  run unreadReplayTest = init.then(take("open")).then(take("closeB")).then(take("unreadable")).then(take("restart"))
    .then(take("open")).then(take("closeC")).then(take("handoff")).then(take("staleRead")).then(take("read"))
    .expect(state.previousA and state.previousB and state.before=="A" and state.after=="C")
  run sameReplayTest = init.then(take("open")).then(take("closeB")).then(take("unreadable"))
    .then(take("open")).then(take("closeB")).then(take("read")).expect(state.previousA and state.before=="A")
    .then(take("open")).then(take("closeB")).then(take("restart")).then(take("read")).expect(state.reused)
  run consecutiveReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("open")).then(take("closeC")).then(take("olderOffset")).then(take("open"))
    .then(take("closeA")).then(take("wrongFile")).then(take("read"))
    .expect(state.before=="" and state.previousA and state.previousB and state.previousC)
  run detachedReplayTest = init.then(take("open")).then(take("closeB")).then(take("leave"))
    .then(take("sameSessionRejoin")).then(take("restart")).then(take("open")).expect(state.settled)
    .then(take("closeC")).then(take("read")).expect(state.before=="B" and state.after=="C" and state.previousA)
  run promoteReplayTest = init.then(take("open")).then(take("promote")).then(take("closeC")).then(take("read"))
    .expect(state.settled and state.before=="" and state.previousA)
  run releaseReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("release")).then(take("readopt")).then(take("restart")).then(take("staleRead"))
    .expect(state.before=="" and state.latest=="")
  run gapReplayTest = init.then(take("open")).then(take("closeB")).then(take("read")).then(take("keep"))
    .then(take("newScope")).then(take("closeC")).then(take("read"))
    .expect(state.previousB and not(state.previousA) and state.before=="B")
  run scopeReplayTest = init.then(take("open")).then(take("newScope")).then(take("closeB"))
    .then(take("wrongFile")).then(take("olderOffset")).expect(state.closing).then(take("read"))
    .expect(not(state.available) and state.before=="A" and state.after=="B" and state.latest=="")
  run scopeSettlementReplayTest = init.then(take("open")).then(take("closeB")).then(take("leave"))
    .then(take("sameSessionRejoin")).then(take("newScope")).expect(state.settled)
    .then(take("closeC")).then(take("read")).then(take("oldIntentProof"))
    .expect(state.before=="B" and state.previousB and not(state.previousA))
  run blindReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("untracked")).then(take("restart")).then(take("closeB")).then(take("read"))
    .expect(state.before=="" and not(state.available) and state.latest=="")
  run recoveryReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("writeAhead")).expect(state.held and state.before=="" and state.latest=="B")
    .then(take("restart")).then(take("oldIntentProof")).then(take("open")).then(take("oldIntentProof")).then(take("closeA"))
    .then(take("read")).expect(state.held and state.before=="B" and state.after=="A" and not(state.reused))
    .then(take("verifiedRestore")).then(take("writeAhead")).then(take("oldIntentProof"))
    .then(take("writeAhead")).expect(state.held and state.before=="B").then(take("freshRead"))
    .expect(not(state.held) and state.before=="B" and state.after=="A" and state.previousA and state.previousB)
  run interruptedWindowReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("writeAhead")).then(take("claimUncertain")).then(take("closeA")).then(take("unreadable"))
    .then(take("handoff")).then(take("oldIntentProof")).then(take("read"))
    .expect(state.held and state.before=="").then(take("freshRead"))
    .expect(not(state.held or state.available) and state.after=="" and state.latest=="")
  run verifiedRestoreReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("writeAhead")).then(take("send")).then(take("neverStarted")).then(take("nativeApplied"))
    .then(take("oldIntentProof")).then(take("verifiedRestore"))
    .expect(not(state.held) and state.before=="" and state.latest=="A" and state.previousA and state.previousB)
  run beforeWindowReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("writeAhead")).then(take("send")).then(take("nativeApplied")).then(take("oldIntentProof"))
    .then(take("open")).then(take("closeC")).then(take("read")).then(take("oldIntentProof"))
    .expect(state.held and state.before=="A" and state.after=="C").then(take("freshRead"))
    .expect(not(state.held) and state.latest=="C" and state.previousB and state.available)
  run duringWindowReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("writeAhead")).then(take("send")).then(take("queuedAck")).then(take("open"))
    .then(take("nativeApplied")).then(take("closeA")).then(take("read")).then(take("oldIntentProof"))
    .then(take("release")).expect(state.held and state.before=="").then(take("freshRead")).then(take("writeAhead"))
    .expect(not(state.held or state.available) and state.before=="" and state.after=="")
  run afterWindowReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("writeAhead")).then(take("send")).then(take("queuedAck")).then(take("open"))
    .then(take("closeC")).then(take("read")).then(take("release")).expect(state.held and state.latest=="B")
    .then(take("nativeApplied")).then(take("oldIntentProof")).then(take("handoff")).then(take("freshRead"))
    .expect(state.held).then(take("oldIntentProof")).then(take("freshRead")).expect(not(state.held) and state.latest=="")
    .then(take("open")).then(take("closeB")).then(take("read")).expect(state.before=="A" and state.after=="B")
  run sessionChangeReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("writeAhead")).then(take("send")).then(take("sessionChange")).then(take("open")).then(take("closeC"))
    .then(take("nativeApplied")).then(take("oldIntentProof")).then(take("freshRead")).expect(state.settled)
    .then(take("open")).then(take("closeC")).then(take("read")).expect(not(state.held or state.available) and state.latest=="")
  run deathInWindowReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("writeAhead")).then(take("send")).then(take("open")).then(take("confirmClosed")).then(take("wrongWriter"))
    .expect(state.held).then(take("writerExited")).expect(not(state.held) and state.latest=="")
    .then(take("closeA")).then(take("read")).expect(not(state.available) and state.latest=="")
  run deathAfterOrderReplayTest = init.then(take("open")).then(take("closeB")).then(take("read"))
    .then(take("writeAhead")).then(take("send")).then(take("oldIntentProof")).then(take("open"))
    .then(take("closeC")).then(take("read")).then(take("writerExited"))
    .expect(not(state.held) and state.before=="B" and state.after=="C" and state.previousB)
}
