


module takeoverCustody {
  type Custody = {mode:str,seat:str,enabled:bool,paused:bool,phase:str,file:str,owner:str,marker:str,
    target:str,native:bool,asserted:bool,releasePending:bool,history:bool,offline:bool,follow:str,writer:str}
  pure val modes = Set("remote","adopted","claudeAdopted","child","agy")
  pure val adopted = Set("adopted","claudeAdopted")
  pure val seats = Set("pair","room","promoted","left","archived","unpaired","rejoined")
  pure val controls = Set("enabled","disabled","paused","resumed")
  pure val settings = tuples(Set(true,false),Set(true,false))
  pure val drift = Set("newBinding","newEndpoint","upgradeMoved","ownerChanged","successor","markerReplaced","markerMissing")
  pure val changes = Set("promote","unpair","restore","leave","archive","join","upgradeRejoined",
    "switch","secondWindow","backgroundRegister","release","nativeBound","wrapperOnly")
  pure val writes = Set("ordered","freshRead","writerExited","wrongWriter","oldRead","newConnection","enqueued","staleRelease","reconnect")
  pure val events = changes.union(drift).union(controls).union(writes)
    .union(Set("verified","staleProof","writeStopped","crash","patrol","commit","followUp","asserted","wrongLease"))
  pure def start(mode:str,seat:str):Custody = {
    mode:mode,seat:seat,enabled:true,paused:false,phase:"active",file:if (mode=="child") "user" else "none",
    owner:if (adopted.contains(mode)) "temporary" else "managed",
    marker:if (adopted.contains(mode)) "own" else "none",target:"original",
    native:true,asserted:false,releasePending:false,history:false,offline:false,follow:"none",writer:"clear"
  }
  pure def original(s:Custody):bool = Set("pair","room","promoted").contains(s.seat)
  pure def detached(s:Custody):bool = Set("left","archived","unpaired").contains(s.seat)
  pure def active(s:Custody):bool = not(Set("done","transferred").contains(s.phase))
  pure def exact(s:Custody):bool = s.target=="original" and s.owner!="other" and s.marker!="foreign"

  pure val reasons=Set("unknown","reset","switch","fork")
  pure def ending(previous:str,reason:str):str =
    if (previous=="unknown") reason else previous
  pure def allowed(s:Custody):bool = original(s) and exact(s) and s.enabled and not(s.paused)
  pure def handBack(s:Custody):bool = s.owner=="temporary" and s.marker=="own" and exact(s) and s.seat!="rejoined"
  pure def transferable(s:Custody):bool =
    s.phase=="active" and not(s.asserted) and s.writer=="clear" and allowed(s) and Set("remote","adopted","agy").contains(s.mode) and
      (s.owner=="managed" or handBack(s))
  pure def release(s:Custody):Custody = { ...s,owner:"released",marker:"none",releasePending:false,
    phase:if (s.mode=="agy") "transferred" else s.phase }
  pure def settle(s:Custody):Custody = {
    val managed=s.owner=="managed" or handBack(s)

    { ...s,phase:"done",asserted:false,history:true,releasePending:false,
      marker:if (handBack(s)) "none" else s.marker,owner:if (handBack(s)) "managed" else s.owner,
      offline:original(s) and exact(s) and managed and not(s.paused) and s.mode!="remote",
      follow:if (managed and allowed(s) and s.seat!="promoted" and s.writer=="clear") "queued" else "none" }
  }
  pure def move(s:Custody,e:str):Custody = {
    val seat=s.seat
    if (s.phase=="transferred" or s.follow=="applied") s
    else if (e=="enabled" or e=="disabled") s.with("enabled",e=="enabled")
    else if (e=="paused" or e=="resumed") s.with("paused",e=="paused")
    else if (e=="unpair" and seat=="pair") s.with("seat","unpaired")
    else if (e=="restore" and seat=="unpaired" and not(active(s))) s.with("seat","pair")
    else if (e=="promote" and seat=="pair") s.with("seat","promoted")
    else if (Set("room","promoted").contains(seat) and Set("leave","archive").contains(e))
      s.with("seat",if (e=="archive") "archived" else "left")

    else if (detached(s) and (e=="upgradeRejoined" or (e=="join" and not(active(s))))) s.with("seat","rejoined")
    else if (e=="markerReplaced") s.with("marker","foreign")
    else if (e=="markerMissing") s.with("marker","none")
    else if (e=="ownerChanged") s.with("owner","other")
    else if (e=="successor") { ...s,target:"successor",file:if (s.mode=="child") "different" else s.file }
    else if (Set("newEndpoint","newBinding","upgradeMoved").contains(e) or
      (e=="switch" and (s.owner=="released" or not(active(s))))) s.with("target",e)
    else if (s.phase=="done") {
      if (e=="followUp" and s.follow=="queued") s.with("follow","applied")
      else if (e=="reconnect" and s.writer!="clear" and allowed(s) and s.owner=="managed") s.with("offline",false)
      else s
    }
    else if (e=="wrapperOnly" and s.phase=="active") s.with("native",false)

    else if (e=="asserted" and s.phase=="active" and exact(s) and not(s.native or s.releasePending) and s.writer=="clear")
      s.with("asserted",true)
    else if (e=="writerExited" and s.writer!="clear") s.with("native",false)
    else if (e=="release" and transferable(s)) {
      if (s.native) release(s) else if (s.mode=="agy") s.with("releasePending",true) else s
    }
    else if (e=="nativeBound" and s.phase=="active" and allowed(s)) {
      val bound=s.with("native",true)
      if (s.releasePending and transferable(bound)) release(bound) else bound
    }

    else if (e=="verified") { ...s,phase:"proven",native:false }
    else if (e=="crash") s.with("phase","active").with("native",false)
    else if (e=="writeStopped" and s.phase=="proven" and s.file=="user") s.with("file","stopped")
    else if (e=="commit" and s.phase=="proven" and s.file!="user") settle(s)
    else s
  }


  pure def ordered(s:Custody):bool = Set("ordered","durableOrder").contains(s.writer)
  pure def durable(s:Custody):bool = Set("enqueued","durableOrder").contains(s.writer)
  pure def writerStep(s:Custody,e:str):str = {
    if (s.writer=="clear" or e=="writerExited") "clear"
    else if (e=="crash" or e=="newConnection" or drift.contains(e)) (if (durable(s)) "enqueued" else "unknown")
    else if (e=="enqueued") (if (ordered(s)) "durableOrder" else "enqueued")
    else if (active(s) or s.offline) s.writer
    else if (e=="ordered" and s.writer=="submitted") "ordered"
    else if (e=="ordered" and s.writer=="enqueued") "durableOrder"
    else if (e=="freshRead" and ordered(s)) "clear"
    else s.writer
  }
  pure def advance(s:Custody,e:str):Custody = {
    val n=move(s,e)

    val t=if (s.phase=="proven" and drift.contains(e) and n!=s) n.with("phase","active") else n
    { ...t,writer:writerStep(s,e),releasePending:t.releasePending and transferable(t) and t.seat==s.seat,
      follow:if (t.follow=="queued" and (not(allowed(t)) or t.seat=="promoted")) "none" else t.follow }
  }
  pure def legal(s:Custody,e:str):bool = {
    val t=advance(s,e)
    val matching=s.seat!="rejoined" and s.target=="original" and s.marker=="own" and s.owner=="temporary"
    all {
      Set("staleProof","secondWindow","backgroundRegister","wrongLease","wrongWriter","oldRead","staleRelease","patrol").contains(e) implies t==s,
      (e=="asserted" and t!=s) implies (s.phase=="active" and exact(s) and not(s.native or s.releasePending) and
        s.writer=="clear" and t==s.with("asserted",true)),
      (t.asserted and not(s.asserted)) implies e=="asserted",
      t.asserted implies (active(t) and not(t.history or t.offline or t.releasePending or transferable(t)) and t.follow=="none"),
      s.asserted implies (t.asserted==active(t)),
      (s.asserted and Set("release","asserted","followUp").contains(e)) implies t==s,
      (s.asserted and s.phase=="active" and Set("writeStopped","commit").contains(e)) implies t==s,
      (s.asserted and e=="nativeBound" and s.phase=="active" and allowed(s)) implies (t.native and t.owner==s.owner),
      (active(s) and (e=="join" or e=="restore" or (e=="switch" and s.owner!="released"))) implies t==s,
      (e=="promote" and s.seat=="pair" and active(s)) implies (t.seat=="promoted" and t.owner==s.owner and t.phase==s.phase),
      (s.file=="different") implies t.file=="different",
      (s.file!=t.file and t.file=="stopped") implies (s.phase=="proven" and e=="writeStopped" and s.file=="user"),
      (e=="crash") implies (s.file==t.file and s.owner==t.owner and s.marker==t.marker and s.history==t.history),
      (e!="enabled" and e!="disabled") implies s.enabled==t.enabled,
      (e!="paused" and e!="resumed") implies s.paused==t.paused,
      (not(t.enabled) or t.paused or not(original(t))) implies
        (not(transferable(t) or t.releasePending) and t.follow!="queued"),
      (s.seat!=t.seat) implies not(t.releasePending),
      (not(s.releasePending) and e!="release") implies not(t.releasePending),
      (t.owner=="managed" and s.owner!="managed") implies (matching and e=="commit"),
      (s.writer!="clear") implies (not(t.releasePending) and t.owner!="released" and t.follow=="none"),
      ((active(s) or s.offline) and Set("ordered","freshRead").contains(e)) implies t==s,
      (s.writer!="clear" and t.writer=="clear") implies (e=="writerExited" or (not(active(s)) and ordered(s) and e=="freshRead")),
      (s.writer!="clear" and e=="writerExited") implies (t.writer=="clear" and not(t.native) and t.owner==s.owner),
      (s.writer!="clear" and Set("crash","newConnection").contains(e)) implies
        (t.writer==(if (durable(s)) "enqueued" else "unknown")),
      (s.owner!="released" and t.owner=="released") implies (allowed(s) and s.phase=="active" and not(s.asserted) and s.writer=="clear" and
        ((e=="release" and s.native) or (e=="nativeBound" and s.releasePending and s.mode=="agy"))),
      (t.phase=="transferred") implies (t.owner=="released" and not(t.history or t.offline) and t.mode=="agy"),
      (active(s) and not(active(t)) and t.phase!="transferred") implies
        (e=="commit" and s.phase=="proven" and t.history and t.file!="user" and
          t.seat==s.seat and t.file==s.file and t.target==s.target and
          t.marker==(if (matching) "none" else s.marker) and
          t.owner==(if (matching) "managed" else s.owner) and
          t.offline==(original(s) and s.target=="original" and s.marker!="foreign" and
            not(s.paused) and t.owner=="managed" and s.mode!="remote")),
      (t.history and not(s.history)) implies (s.phase=="proven" and t.phase=="done"),
      s.history implies (t.history and not(active(t))),
      (s.history and s.follow=="none") implies t.follow=="none",
      (t.follow=="applied" and s.follow!="applied") implies (s.history and e=="followUp" and allowed(s) and s.owner=="managed" and s.seat!="promoted"),
      (s.phase=="proven" and s.file!="user" and e=="commit") implies t.history,
    }
  }
  pure def drain(s:Custody):Custody = advance(advance(advance(s,"verified"),"writeStopped"),"commit")

  pure def originalEnd(s:Custody):bool =
    if (adopted.contains(s.mode)) handBack(s)
    else s.mode=="child" and s.owner=="managed" and s.marker=="none" and s.seat!="rejoined" and exact(s)
  pure def ended(s:Custody,reason:str,sameGeneration:bool):Custody =
    if (reason=="unknown" and sameGeneration and originalEnd(s))
      (if (s.phase=="proven") s else s.with("target","endedOriginal"))
    else s.with("target","transitioning")

  pure def settlementView(s:Custody):Custody = {
    val prior=s.with("target","original")
    if (s.target=="endedOriginal" and originalEnd(prior)) prior else s
  }
  pure def declareEnded(s:Custody):Custody =
    if (advance(settlementView(s),"asserted").asserted) s.with("asserted",true) else s

  pure def mayResume(s:Custody):bool =
    s.asserted and s.phase=="active" and not(s.native) and s.writer=="clear" and
      allowed(settlementView(s)) and originalEnd(settlementView(s))
  pure def withWriter(m:str,k:str):Custody = start(m,k).with("writer","submitted")
  pure def writerCase(m:str,k:str):bool = {
    val s=withWriter(m,k)
    val ack=advance(s,"enqueued")
    val lost=advance(s,"newConnection")
    val exited=advance(lost,"writerExited")
    val bound=advance(exited,"nativeBound")
    all {
      Set(s,ack,lost).forall(t=>{
        val crashed=advance(t,"crash")
        events.forall(e=>legal(t,e) and legal(drain(t),e)) and advance(t,"release")==t and
          drain(t).follow=="none" and active(crashed) and advance(crashed,"asserted")==crashed
      }),
      Set("crash","newConnection").forall(e=>Set(s,ack).forall(t=>{
        val proof=advance(advance(drain(t),"reconnect"),"ordered")
        val reset=advance(proof,e)
        val renewed=advance(reset,"ordered")
        ordered(proof) and events.forall(a=>legal(proof,a) and legal(reset,a)) and
          advance(proof,"freshRead").writer=="clear" and advance(reset,"freshRead")==reset and
          (advance(renewed,"freshRead").writer=="clear")==durable(t)
      })),
      exited.writer=="clear" and not(exited.native or exited.releasePending) and advance(exited,"release")==exited,
      advance(bound,"staleRelease")==bound and advance(bound,"release").owner=="released",
    }
  }

  pure def controlsCase(s:Custody):bool = {
    val both=advance(advance(s,"disabled"),"paused")
    val off=advance(both,"resumed")
    val paused=advance(both,"enabled")
    val resumed=advance(paused,"resumed")
    all {
      both==advance(advance(s,"paused"),"disabled") and both.paused and not(both.enabled),
      paused.enabled and paused.paused and not(off.enabled or off.paused),
      resumed==advance(off,"enabled") and resumed.enabled and not(resumed.paused),
      Set(both,off,paused,resumed).forall(t=>
        not(t.releasePending) and t.follow=="none" and advance(t,"followUp")==t and
        advance(t,"nativeBound").owner==s.owner and controls.forall(e=>legal(t,e))),
    }
  }
  pure def boundary(s:Custody):bool = {
    val proven=advance(s,"verified")
    val saved=advance(proven,"writeStopped")
    val closed=drain(s)
    all {
      closed.history, not(active(closed)), drain(advance(saved,"crash"))==closed, drain(closed)==closed,
      events.forall(e=>legal(s,e) and legal(proven,e) and legal(saved,e) and legal(closed,e)),
      drift.forall(e=>{
        val changed=advance(saved,e)
        val result=drain(changed)
        result.history and (changed.marker!="foreign" or result.marker=="foreign") and
          ((changed.target=="original" and changed.owner!="other") or
            (result.owner==changed.owner and result.marker==changed.marker and not(result.offline) and result.follow=="none"))
      }),
    }
  }
  var state:Custody
  var event:str
  action startAt(mode:str,seat:str):bool = all { state'=start(mode,seat), event'="init" }
  action existingWrite = all { state'=withWriter("adopted","room"), event'="init" }
  action init = startAt("child","pair")
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run boundaryTest = init.expect(tuples(modes,seats,settings).forall(((m,k,c))=>
    boundary(start(m,k).with("enabled",c._1).with("paused",c._2))))
  run permanentTest = init.expect(tuples(seats,settings).forall(((k,c))=>
    boundary(advance(start("remote","room"),"release").with("seat",k).with("enabled",c._1).with("paused",c._2))))
  run writerTest = init.expect(tuples(Set("remote","adopted"),Set("room","pair")).forall(((m,k))=>writerCase(m,k)))
  run sessionEndTest = init.expect(tuples(modes,reasons,reasons).forall(((m,first,last))=>{
    val s=start(m,"room")
    val t=advance(s,"verified")
    val reason=ending(first,last)
    val terminal=ended(t,reason,true)
    val lost=advance(s,"crash")
    val reported=ended(lost,reason,true)
    val declared=declareEnded(reported)
    val accept=Set("child","adopted","claudeAdopted").contains(m) and first=="unknown" and last=="unknown"
    all {
      not(allowed(ended(s,reason,true)) or transferable(ended(s,reason,true))),
      declared.asserted==accept and not(declared.history or transferable(declared)) and declared.follow=="none",
      not(declareEnded(ended(s,reason,true)).asserted or declareEnded(ended(lost,reason,false)).asserted),
      mayResume(declared)==accept and drain(settlementView(declared))==drain(terminal),
      Set("reset","switch","fork").forall(r=>not(mayResume(ended(declared,r,true)))),
      not(mayResume(ended(declared,reason,false))),
      Set("successor","newBinding","newEndpoint","ownerChanged","markerReplaced").forall(e=>
        not(declareEnded(advance(reported,e)).asserted or mayResume(advance(declared,e)))),
      not(declareEnded(advance(advance(reported,"leave"),"upgradeRejoined")).asserted),
      adopted.contains(m) implies not(declareEnded(advance(reported,"markerMissing")).asserted or
        declareEnded(ended(advance(release(s),"crash"),reason,true)).asserted),
      drain(ended(t,reason,false)).follow=="none",
      (drain(terminal).follow=="queued")==accept,
      adopted.contains(m) implies ((drain(terminal).owner=="managed")==accept),
      Set("disabled","paused","leave","successor","newBinding","newEndpoint").forall(e=>drain(advance(terminal,e)).follow=="none"),
    }
  }))
  run assertionTest = init.expect(modes.forall(m=>{
    val s=start(m,"room")
    val lost=advance(s,"crash")
    val t=advance(lost,"asserted")
    val rebound=advance(t,"nativeBound")
    val proven=advance(t,"verified")
    val saved=advance(proven,"writeStopped")
    all {
      advance(s,"asserted")==s and advance(lost,"wrongLease")==lost,
      not(advance(advance(lost,"successor"),"asserted").asserted),
      legal(lost,"asserted") and t==lost.with("asserted",true) and advance(t,"crash")==t,
      rebound.native and rebound.asserted and advance(rebound,"release")==rebound,
      Set(t,rebound,proven,saved).forall(a=>events.forall(e=>legal(a,e))),
      drain(t)==drain(lost) and drain(advance(saved,"crash"))==drain(lost),
      drift.forall(e=>drain(advance(t,e))==drain(advance(lost,e))),
    }
  }))
  run queuedWriterReplayTest = existingWrite.then(take("enqueued")).then(take("release")).then(take("freshRead"))
    .then(take("ordered")).then(take("freshRead")).then(take("release")).expect(state.writer=="enqueued" and state.owner=="temporary")
    .then(take("verified")).then(take("commit")).then(take("reconnect")).then(take("ordered")).then(take("newConnection"))
    .then(take("freshRead")).expect(state.writer=="enqueued").then(take("ordered")).then(take("oldRead"))
    .then(take("freshRead")).then(take("staleRelease")).expect(state.writer=="clear" and state.owner=="managed" and state.follow=="none")
  run lostWriterReplayTest = existingWrite.then(take("ordered")).then(take("crash")).then(take("asserted")).then(take("nativeBound"))
    .then(take("ordered")).then(take("freshRead")).then(take("release")).then(take("wrongWriter"))
    .then(take("writerExited")).then(take("release")).expect(state.owner=="temporary" and not(state.native))
    .then(take("nativeBound")).then(take("release")).expect(state.owner=="released")
  run assertedReplayTest = startAt("adopted","pair").then(take("crash")).then(take("wrongLease")).then(take("asserted"))
    .then(take("crash")).then(take("patrol")).then(take("nativeBound")).then(take("release"))
    .expect(state.asserted and active(state) and state.owner=="temporary" and not(state.history or state.offline) and state.follow=="none")
    .then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(not(state.asserted) and state.history and state.offline and state.owner=="managed" and state.follow=="applied")
  run controlsTest = init.expect(Set("pair","room").forall(k=>{
    val pending=advance(advance(start("agy",k),"wrapperOnly"),"release")
    pending.releasePending and controlsCase(pending) and events.forall(e=>legal(pending,e)) and
      modes.forall(m=>{
        val queued=drain(start(m,k))
        queued.follow=="queued" and controlsCase(queued)
      })
  }))
  run promotedReplayTest = init.then(take("promote")).then(take("switch")).then(take("secondWindow"))
    .then(take("verified")).then(take("writeStopped")).then(take("crash")).then(take("commit"))
    .then(take("verified")).then(take("writeStopped")).then(take("commit")).then(take("followUp"))
    .expect(state.history and state.offline and state.follow=="none")
  run departureReplayTest = startAt("adopted","room").then(take("leave")).then(take("join")).then(take("disabled"))
    .then(take("crash")).then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(state.owner=="managed" and not(state.offline) and state.follow=="none")
  run restoreReplayTest = startAt("claudeAdopted","pair").then(take("unpair")).then(take("verified")).then(take("commit"))
    .then(take("restore")).then(take("followUp")).expect(state.history and state.owner=="managed" and state.follow=="none")
  run rejoinReplayTest = startAt("adopted","pair").then(take("unpair")).then(take("restore")).then(take("upgradeRejoined"))
    .then(take("staleProof")).then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(state.history and state.owner=="temporary" and state.follow=="none")
  run pauseReplayTest = startAt("agy","room").then(take("paused")).then(take("release"))
    .then(take("verified")).then(take("commit")).then(take("enabled")).then(take("followUp"))
    .expect(state.paused and not(state.offline) and state.follow=="none")
  run disabledPauseReplayTest = startAt("agy","room").then(take("wrapperOnly")).then(take("release"))
    .then(take("paused")).then(take("disabled")).then(take("enabled")).then(take("nativeBound"))
    .then(take("verified")).then(take("commit")).then(take("resumed")).then(take("followUp"))
    .expect(state.owner=="managed" and state.history and not(state.offline) and state.follow=="none")
  run pausedDisableReplayTest = init.then(take("disabled")).then(take("paused")).then(take("resumed"))
    .then(take("verified")).then(take("writeStopped")).then(take("commit")).then(take("followUp"))
    .expect(not(state.enabled) and state.offline and state.follow=="none")
  run detachedSuccessorReplayTest = startAt("adopted","room").then(take("archive")).then(take("verified"))
    .then(take("successor")).then(take("commit")).then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(state.history and state.owner=="temporary" and state.marker=="own" and state.follow=="none")
  run successorReplayTest = startAt("child","room").then(take("verified")).then(take("successor")).then(take("writeStopped"))
    .then(take("crash")).then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(state.history and state.file=="different" and not(state.offline))
  run foreignReplayTest = startAt("claudeAdopted","room").then(take("backgroundRegister")).then(take("verified"))
    .then(take("newBinding")).then(take("markerReplaced")).then(take("commit")).then(take("verified")).then(take("commit"))
    .expect(state.history and state.owner=="temporary" and state.marker=="foreign" and not(state.offline))
  run changedReplayTest = startAt("child","room").then(take("archive")).then(take("upgradeMoved")).then(take("verified"))
    .then(take("writeStopped")).then(take("commit")).expect(state.history and state.file=="stopped" and not(state.offline))
  run releaseReplayTest = startAt("remote","pair").then(take("wrapperOnly")).then(take("release")).then(take("nativeBound"))
    .then(take("release")).then(take("switch")).then(take("verified")).then(take("commit")).then(take("followUp"))
    .expect(state.owner=="released" and state.history and state.follow=="none")
  run transferReplayTest = startAt("agy","room").then(take("wrapperOnly")).then(take("release")).then(take("nativeBound"))
    .then(take("verified")).then(take("commit")).expect(state.phase=="transferred" and not(state.history))
  run blockedTransferReplayTest = startAt("agy","room").then(take("wrapperOnly")).then(take("release")).then(take("paused"))
    .then(take("resumed")).then(take("nativeBound")).expect(state.owner=="managed" and not(state.releasePending))
  run detachedTransferReplayTest = startAt("agy","pair").then(take("wrapperOnly")).then(take("release"))
    .then(take("unpair")).then(take("upgradeRejoined")).then(take("nativeBound")).then(take("verified")).then(take("commit"))
    .expect(state.history and state.owner=="managed" and not(state.releasePending) and state.follow=="none")
  run returnReplayTest = startAt("adopted","room").then(take("switch")).then(take("verified")).then(take("commit"))
    .then(take("followUp")).expect(state.owner=="managed" and state.offline and state.follow=="applied")
  run raceReplayTest = startAt("remote","room").then(take("verified")).then(take("commit")).then(take("successor"))
    .then(take("followUp")).expect(state.follow=="none")



  type StopLease = {id:int,epoch:int,image:str,backend:bool,retirementChecked:bool}
  type Retirement = {lease:StopLease,custody:Custody,checking:Set[int],stopping:Set[int],calls:int}
  pure def adoption(k:str):Retirement = {
    lease:{id:1,epoch:1,image:"issued",backend:true,retirementChecked:false},custody:start("adopted",k),
    checking:Set(),stopping:Set(),calls:0
  }
  pure def busy(s:Retirement,id:int):bool = s.checking.contains(id) or s.stopping.contains(id)
  pure def authorized(s:Retirement):bool = {
    val c=s.custody
    c.phase=="active" and c.mode=="adopted" and s.lease.backend and not(c.asserted) and
      c.writer=="clear" and allowed(c) and handBack(c)
  }

  pure val observations=Set("enriched","unknown","exited")
  pure def observe(s:Retirement,e:str):Retirement = {
    val c=if (e=="exited") drain(s.custody)
      else advance(s.custody,if (e=="enriched") "nativeBound" else "wrapperOnly")
    { ...s,lease:s.lease.with("image",e),custody:c }
  }
  pure def returnWindow(s:Retirement,id:int,e:str):Retirement =
    if (id!=s.lease.id or s.custody.phase!="active" or busy(s,id)) s
    else if (not(s.lease.retirementChecked) and authorized(s))
      { ...s,lease:s.lease.with("retirementChecked",true),checking:s.checking.union(Set(id)),calls:s.calls+1 }
    else observe(s,e)

  pure def stopOld(s:Retirement,saved:StopLease,referenced:bool,exclusive:bool):Retirement =
    if (s.checking.contains(saved.id) and saved==s.lease and authorized(s) and not(referenced) and exclusive)
      { ...s,checking:s.checking.exclude(Set(saved.id)),stopping:s.stopping.union(Set(saved.id)) }
    else s

  pure def finishStop(s:Retirement,id:int,e:str):Retirement = {
    val t={ ...s,checking:s.checking.exclude(Set(id)),stopping:s.stopping.exclude(Set(id)) }
    if (busy(s,id) and id==s.lease.id and e!="throw") observe(t,e) else t
  }
  pure def restartStop(s:Retirement):Retirement =
    { ...s,checking:Set(),stopping:Set(),custody:advance(s.custody,"crash") }

  run adoptedRetirementTest = init.expect(Set("pair","room").forall(k=>{
    val initial=adoption(k)
    val held=returnWindow(initial,1,"exited")
    val sent=stopOld(held,held.lease,false,true)
    all {
      held.lease==initial.lease.with("retirementChecked",true) and held.checking==Set(1) and held.calls==1,
      held.custody==initial.custody and sent.stopping==Set(1) and sent.checking==Set(),

      observations.forall(e=>{
        val early=observe(held,e)
        val done=finishStop(sent,1,e)
        all {
          early.lease!=held.lease and stopOld(early,held.lease,false,true)==early,
          (e=="exited") implies early.custody.owner=="managed",
          returnWindow(held,1,e)==held and returnWindow(sent,1,e)==sent,
          not(busy(done,1)) and done.calls==1 and done.lease.image==e,
          done.custody.history==(e=="exited") and done.custody.native==(e=="enriched"),
          returnWindow(done,1,"exited").calls==1,
        }
      }),

      Set(held,sent).forall(s=>Set(finishStop(s,1,"throw"),restartStop(s)).forall(t=>{
        val waiting=returnWindow(t,1,"unknown")
        val closed=returnWindow(waiting,1,"exited")
        all {
          not(busy(t,1) or t.custody.history) and t.lease==held.lease,
          stopOld(t,held.lease,false,true)==t and finishStop(t,1,"exited")==t,
          waiting.lease.image=="unknown" and not(waiting.custody.history),
          closed.calls==1 and closed.custody.history and closed.custody.owner=="managed",
        }
      })),
    }
  }))
  run adoptedStopGuardTest = init.expect({
    val initial=adoption("room")
    val held=returnWindow(initial,1,"unknown")
    val c=initial.custody
    val changed=drift.union(Set("leave","archive","paused","disabled")).map(e=>advance(c,e))
      .union(Set(c.with("seat","rejoined"),c.with("asserted",true),withWriter("adopted","room"),start("claudeAdopted","room")))

    val renewed=held.with("lease",held.lease.with("epoch",2))
    val retained=finishStop(renewed,1,"unknown")
    val other=held.with("lease",initial.lease.with("id",2))
    val both=returnWindow(other,2,"unknown")
    val successor=finishStop(both,1,"exited")
    all {
      not(returnWindow(initial.with("lease",initial.lease.with("backend",false)),1,"unknown").lease.retirementChecked),
      changed.forall(x=>{
        val moved=held.with("custody",x)
        returnWindow(initial.with("custody",x),1,"unknown").calls==0 and stopOld(moved,held.lease,false,true)==moved
      }),
      stopOld(renewed,held.lease,false,true)==renewed and not(busy(retained,1) or retained.custody.native),
      retained.lease==renewed.lease.with("image","unknown") and returnWindow(retained,1,"enriched").calls==1,
      stopOld(held,held.lease,true,true)==held and stopOld(held,held.lease,false,false)==held,

      both.checking==Set(1,2) and both.calls==2 and stopOld(both,held.lease,false,true)==both,
      successor==both.with("checking",Set(2)) and returnWindow(successor,2,"exited")==successor,
      stopOld(successor,successor.lease,false,true).stopping==Set(2),
    }
  })


  pure def registerChild(s:Custody,issued:Set[str],ready:bool,source:str):Set[str] =
    if (s.phase=="active" and s.native and ready and original(s) and exact(s) and source=="reload")
      issued.union(Set("new"))
    else issued
  run childRegistrationTest = init.expect(tuples(seats,Set(true,false)).forall(((k,ready))=>{
    val s=start("child",k)
    val issued=Set("first")
    val reload=registerChild(s,issued,ready,"reload")
    all {
      reload.contains("first") and reload.contains("new")==(ready and original(s)),
      registerChild(s,reload,ready,"reload")==reload,
      Set("backgroundRegister","secondWindow","newEndpoint").forall(e=>registerChild(s,issued,ready,e)==issued),
      Set("newBinding","newEndpoint","upgradeMoved","successor","verified","wrapperOnly").forall(e=>
        registerChild(advance(s,e),issued,ready,"reload")==issued),
    }
  }))
}
