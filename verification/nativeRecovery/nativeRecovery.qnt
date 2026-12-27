


module nativeRecovery {
  pure val platforms = Set("linux","win32","darwin")
  pure val memberships = Set("pair","room")
  pure val liveStates = Set("alive","dead","unknown")
  pure val flags = Set(true,false)
  pure val revoked = Set("handoff","takeover","memberChanged","successor")



  type WorkerId = {launchId:int,recordId:int,pid:int,startedAt:int,bootId:int}
  type WorkerRead = {id:WorkerId,owner:str,worker:str,group:str,clock:str,seconds:int}
  type Child = {phase:str,launch:int,boot:int,parent:str,id:WorkerId,probe:str,absent:bool,
    signal:str,terms:int,kills:int,existing:bool}
  pure val noWorker = {launchId:0,recordId:0,pid:0,startedAt:0,bootId:0}
  pure def spawned(s:Child):WorkerId =
    {launchId:s.launch,recordId:10+s.launch,pid:71,startedAt:100+s.launch,bootId:s.boot}
  pure val prepared = {phase:"reserved",launch:1,boot:1,parent:"issuing",id:noWorker,probe:"",absent:false,
    signal:"",terms:0,kills:0,existing:true}
  pure val legacy = { ...prepared,phase:"legacy",parent:"gone" }
  pure val revocable = Set("preBind","bound")
  pure val beforeHost = revocable.union(Set("revoking"))
  pure val possibleHost = Set("hostPossible","wrapperExit")
  pure val noHost = Set("failed","stopped")
  pure val staleOps = Map("oldRelease"->"release","oldBind"->"bind","oldFailure"->"fail","oldClaim"->"claim",
    "oldArm"->"armHost","oldTerm"->"stopWorker","oldKill"->"forceWorker","oldPending"->"process_stop_pending",
    "oldRemember"->"remember","oldActive"->"active","oldOverdue"->"overdue","oldGrace"->"grace5")
  pure val raced = Map("recordAtFail"->"fail","transferAtTerm"->"stopWorker","groupAtKill"->"forceWorker")
  pure val authorityLost = revoked.union(Set("transferred","nativeAttached"))
  pure val changedOwner = Set("tupleOnly","noRecord","ambiguous","transferred","foreign","nativeAttached")
  pure val changedId = Set("oldLaunch","oldRecord","wrongPid","reusedPid","wrongBoot")
  pure val childDoubt = changedId.union(changedOwner).union(Set("socketTimeout","workerUnknown","groupUnknown",
    "groupAlive","proofChanged"))
  pure val signalOps = Set("commitTerm","stopWorker","process_stop_pending","commitKill","forceWorker")
  pure val ageChecks = Set("age59","overdue","ageUnknown")
  pure val graceChecks = Set("grace4","grace5","graceUnknown")
  pure val childEvents = Set("spawn","remember","release","bind","armHost","armNewHost","wrapperExit","active",
    "restart","cancel","workerExit","exactDeath","legacyDeath","adopt","fail","bootChanged","absent","claim",
    "workerAlive","lostResult").union(ageChecks).union(graceChecks).union(signalOps)
    .union(staleOps.keys()).union(raced.keys()).union(childDoubt).union(revoked)


  pure def readWorker(s:Child,e:str):WorkerRead = {
    val id = spawned(s)
    val value = if (e=="oldLaunch") id.with("launchId",s.launch-1)
      else if (e=="oldRecord") id.with("recordId",id.recordId-1)
      else if (e=="wrongPid") id.with("pid",id.pid-1)
      else if (e=="reusedPid") id.with("startedAt",id.startedAt+1)
      else if (e=="wrongBoot") id.with("bootId",if (s.boot==1) 2 else 1) else id
    val dead = e=="exactDeath" or e=="legacyDeath" or e=="groupAlive"
    val owner = if (changedOwner.contains(e) or e=="proofChanged" or e=="socketTimeout") e
      else if (e=="legacyDeath") "exactLaunch" else "owned"

    val unknown = e=="ageUnknown" or e=="graceUnknown"
    val seconds = if (unknown) 300 else if (e=="age59") 59 else if (e=="overdue") 60
      else if (e=="grace4") 4 else if (e=="grace5") 5 else -1
    {id:value,owner:owner,clock:if (unknown) "unknown" else "sameBoot",seconds:seconds,
      worker:if (e=="workerUnknown") "unknown" else if (dead) "dead" else "alive",
      group:if (e=="groupUnknown") "unknown" else if (dead and e!="groupAlive") "dead" else "alive"}
  }
  pure def lastRead(s:Child,op:str,e:str):WorkerRead = {
    val sample = readWorker(s,e)

    if (op=="fail" and changedId.contains(e))
      readWorker(s,if (s.phase=="legacy") "legacyDeath" else "exactDeath").with("id",sample.id)
    else sample.with("seconds",60)
  }
  pure def sameWorker(s:Child,r:WorkerRead):bool =
    s.id.launchId==s.launch and s.id.bootId==s.boot and s.id==r.id and r.owner=="owned"
  pure def liveWorker(r:WorkerRead):bool = r.worker=="alive" and r.group=="alive"
  pure def deadProof(s:Child,r:WorkerRead):bool =
    r.worker=="dead" and r.group=="dead" and
    ((beforeHost.contains(s.phase) and sameWorker(s,r)) or
      (s.phase=="legacy" and r.owner=="exactLaunch" and r.id.launchId==s.launch and r.id.bootId==s.boot))

  pure def canSignal(s:Child,r:WorkerRead):bool =
    s.phase=="revoking" and s.parent=="gone" and s.probe=="live" and sameWorker(s,r) and liveWorker(r)


  pure def elapsed(r:WorkerRead,limit:int):bool = r.clock=="sameBoot" and r.seconds>=limit
  pure def interrupted(stage:str):str =
    if (stage=="termCommitted" or stage=="termSent") "termUnknown"
    else if (stage=="killCommitted" or stage=="killSent") "killUnknown" else stage


  pure def workerStep(s:Child,e:str,launch:int,r:WorkerRead):Child = {

    val clear = { ...s,id:if (s.phase=="legacy") noWorker else s.id,probe:"",absent:false }
    val live = sameWorker(s,r) and liveWorker(r)
    if (launch!=s.launch or s.parent=="retired") s
    else if (authorityLost.contains(e) or authorityLost.contains(r.owner))
      { ...clear,parent:"retired",signal:interrupted(s.signal) }
    else if (e=="restart") { ...clear,parent:"gone",signal:interrupted(s.signal) }

    else if (e=="bootChanged")
      { ...clear,boot:s.launch+1,parent:"gone",signal:"",
        phase:if (noHost.contains(s.phase)) s.phase else if (s.existing) "stopped" else "newHold" }
    else if (e=="spawn" and s.phase=="reserved" and s.parent=="issuing") s.with("parent","spawned")
    else if (e=="remember" and s.phase=="reserved" and s.parent=="spawned" and s.id==noWorker)
      if (r.id==spawned(s) and r.owner=="owned" and liveWorker(r)) { ...s,id:r.id,probe:"live" } else clear
    else if (e=="release" and s.phase=="reserved" and s.parent=="spawned" and s.probe=="live")
      if (live) { ...clear,phase:"preBind",parent:"gone" } else clear

    else if (e=="cancel" and s.phase=="reserved" and s.parent=="gone") clear.with("phase","failed")
    else if (e=="workerExit" and s.phase=="reserved" and s.parent=="spawned")
      { ...clear,phase:"failed",parent:"gone" }
    else if (e=="bind" and s.phase=="preBind")
      if (live) clear.with("phase","bound") else clear
    else if (ageChecks.contains(e) and revocable.contains(s.phase) and s.probe=="live")
      if (not(live)) clear else if (elapsed(r,60)) clear.with("phase","revoking") else s
    else if (s.phase=="revoking" and e=="lostResult") clear.with("signal",interrupted(s.signal))
    else if (s.phase=="revoking" and s.signal=="termPending" and graceChecks.contains(e))
      if (not(live)) clear else if (elapsed(r,5)) clear.with("signal","graceExpired") else s
    else if (signalOps.contains(e) and s.phase=="revoking" and s.probe=="live") {
      if (not(canSignal(s,r))) clear
      else if (e=="commitTerm" and s.signal=="") clear.with("signal","termCommitted")
      else if (e=="stopWorker" and s.signal=="termCommitted") { ...clear,signal:"termSent",terms:s.terms+1 }

      else if (e=="process_stop_pending" and s.signal=="termSent") clear.with("signal","termPending")
      else if (e=="commitKill" and s.signal=="graceExpired") clear.with("signal","killCommitted")
      else if (e=="forceWorker" and s.signal=="killCommitted") { ...clear,signal:"killSent",kills:s.kills+1 }
      else s
    }
    else if ((e=="armHost" or e=="armNewHost") and s.phase=="bound")
      if (live) { ...clear,phase:"hostPossible",existing:e=="armHost" } else clear

    else if (e=="wrapperExit" and s.phase=="hostPossible") clear.with("phase","wrapperExit")
    else if (e=="active" and s.phase=="hostPossible")
      if (live) { ...clear,phase:"active",existing:true } else clear
    else if (e=="adopt" and s.phase=="legacy")
      if (r.id==spawned(s) and r.owner=="owned" and liveWorker(r)) { ...clear,phase:"active",existing:true } else clear
    else if (e=="exactDeath" or e=="legacyDeath")
      if (deadProof(s,r)) { ...clear,id:r.id,probe:"dead" } else clear
    else if (e=="workerAlive" or childDoubt.contains(e)) {
      val probing = (s.phase=="reserved" and s.parent=="spawned") or beforeHost.contains(s.phase)
      if (probing and live) clear.with("probe","live") else clear
    }
    else if (e=="fail" and s.probe=="dead")
      if (s.id==r.id and deadProof(s,r)) { ...clear,phase:"failed",signal:"" } else clear

    else if (e=="absent" and noHost.contains(s.phase)) s.with("absent",true)
    else if (e=="claim" and s.absent and s.launch==1) { ...prepared,launch:2,boot:s.boot }
    else s
  }
  pure def child(s:Child,e:str):Child = {
    val stale = staleOps.keys().contains(e)
    val op = if (stale) staleOps.get(e) else if (raced.keys().contains(e)) raced.get(e) else e
    val read = if (op=="fail") (if (s.phase=="legacy") "legacyDeath" else "exactDeath") else op
    val sample = if (e=="recordAtFail") lastRead(s,op,"oldRecord")
      else if (e=="transferAtTerm") lastRead(s,op,"transferred")
      else if (e=="groupAtKill") lastRead(s,op,"groupUnknown") else readWorker(s,read)
    workerStep(s,op,if (stale) s.launch-1 else s.launch,sample)
  }

  pure def childNotice(s:Child,seconds:int):bool =
    seconds>=300 and s.parent!="retired" and s.phase!="none" and s.phase!="active" and not(noHost.contains(s.phase))
  pure def signalLaw(s:Child,e:str,t:Child):bool = {
    val changed = t.signal!=s.signal
    val current = s.parent=="gone" and s.phase=="revoking" and s.probe=="live" and s.id==spawned(s)
    all {
      t.terms<=1 and t.kills<=t.terms,
      t.launch==s.launch implies (t.terms>=s.terms and t.kills>=s.kills),
      (t.terms>s.terms) == (current and e=="stopWorker" and s.signal=="termCommitted"),
      (t.kills>s.kills) == (current and e=="forceWorker" and s.signal=="killCommitted"),
      (t.terms>s.terms or t.kills>s.kills) implies (changed and t.probe=="" and not(t.absent)),
      t.signal!="" implies t.phase=="revoking",
      (changed and t.signal=="termCommitted") implies (current and e=="commitTerm" and s.signal==""),
      (changed and t.signal=="termSent") implies (t.terms>s.terms),
      (changed and t.signal=="termPending") implies
        (current and e=="process_stop_pending" and s.signal=="termSent" and s.terms==1),
      (changed and t.signal=="graceExpired") implies (s.signal=="termPending" and e=="grace5"),
      (changed and t.signal=="killCommitted") implies (current and e=="commitKill" and s.signal=="graceExpired"),
      (changed and t.signal=="killSent") implies (t.kills>s.kills),
      (s.phase=="revoking" and t.phase=="revoking" and s.signal!="") implies t.signal!="",
      (s.signal=="termUnknown" or s.signal=="killUnknown") implies
        (t.phase!="revoking" or (t.signal==s.signal and t.terms==s.terms and t.kills==s.kills)),
      (e=="restart" or e=="lostResult") implies
        (t.terms==s.terms and t.kills==s.kills and t.signal==interrupted(s.signal)),
      (e=="age59" or e=="ageUnknown" or e=="grace4" or e=="graceUnknown") implies t==s,
      signalOps.contains(e) implies (t.phase==s.phase and t.launch==s.launch and (not(current) implies t==s)),
    }
  }
  pure def childLaw(s:Child,e:str):bool = {
    val t = child(s,e)
    all {
      signalLaw(s,e,t),
      t.launch>=s.launch and t.launch<=2,
      (s.parent=="retired" or staleOps.keys().contains(e)) implies t==s,
      (authorityLost.contains(e) or e=="transferAtTerm") implies
        (t.parent=="retired" and t.launch==s.launch and t.phase==s.phase and t.probe==""),
      (t.launch>s.launch) implies (e=="claim" and s.absent and noHost.contains(s.phase) and
        s.parent!="retired" and t=={ ...prepared,launch:2,boot:s.boot }),
      (e=="bootChanged" and s.parent!="retired") implies
        (not(t.absent) and t.probe=="" and t.boot>s.launch and t.launch==s.launch and
          (noHost.contains(s.phase) implies t.phase==s.phase)),
      (e!="bootChanged") implies t.boot==s.boot,
      (beforeHost.contains(t.phase) or possibleHost.contains(t.phase)) implies t.id==spawned(t),
      (s.id!=t.id and t.launch==s.launch) implies
        ((s.phase=="reserved" and s.parent=="spawned" and e=="remember" and s.id==noWorker) or s.phase=="legacy"),
      (t.phase=="legacy") implies ((t.id==noWorker)==(t.probe!="dead")),
      t.probe=="dead" implies (t.id.launchId==t.launch and t.id.bootId==t.boot),
      (s.phase!="preBind" and t.phase=="preBind") implies (e=="release" and s.phase=="reserved" and
        s.parent=="spawned" and s.id==spawned(s) and s.probe=="live"),
      (s.phase!="bound" and t.phase=="bound") implies (s.phase=="preBind" and e=="bind"),
      (s.phase!="revoking" and t.phase=="revoking") implies
        (e=="overdue" and revocable.contains(s.phase) and s.probe=="live" and t.probe==""),
      (s.phase=="revoking") implies Set("revoking","failed","stopped").contains(t.phase),
      (s.phase!="hostPossible" and t.phase=="hostPossible") implies
        (s.phase=="bound" and (e=="armHost" or e=="armNewHost")),
      (t.phase=="failed" and s.phase!="failed") implies
        ((e=="cancel" and s.phase=="reserved" and s.parent=="gone") or
          (e=="workerExit" and s.phase=="reserved" and s.parent=="spawned") or (e=="fail" and s.probe=="dead")),
      t.probe=="dead" implies (beforeHost.contains(t.phase) or t.phase=="legacy"),
      (s.probe!="dead" and t.probe=="dead") implies
        ((e=="exactDeath" and beforeHost.contains(s.phase)) or (e=="legacyDeath" and s.phase=="legacy")),
      (childDoubt.contains(e) or e=="restart") implies (t.phase==s.phase and not(t.absent) and t.probe==""),
      t.absent implies noHost.contains(t.phase),
      (not(s.absent) and t.absent) implies (e=="absent" and noHost.contains(s.phase)),
      possibleHost.contains(s.phase) implies
        (possibleHost.contains(t.phase) or t.phase=="active" or (e=="bootChanged" and
          t.phase==(if (s.existing) "stopped" else "newHold"))),
      (s.phase=="newHold") implies (t.phase=="newHold" and not(t.absent)),
      (s.phase=="legacy" and t.phase=="active") implies e=="adopt",
    }
  }

  pure def walkChild(s:Child,es:List[str]):Child = es.foldl(s,(v,e)=>child(v,e))

  pure def childProgress(s:Child):bool = {
    val resumed = child(s,"restart")
    val proof = if (s.phase=="legacy") "legacyDeath" else "exactDeath"
    val failed = if (s.phase=="reserved") child(resumed,"cancel") else child(child(resumed,proof),"fail")
    val settled = child(failed,"absent")
    all {
      (s.parent!="retired" and (s.phase=="reserved" or s.phase=="legacy" or beforeHost.contains(s.phase))) implies
        (failed.phase=="failed" and settled.absent and settled.launch==s.launch and
          (s.launch==1 implies child(settled,"claim").launch==2)),
      (s.phase=="reserved" and s.parent=="spawned") implies child(child(s,"noRecord"),"workerExit").phase=="failed",
      (s.parent!="retired" and revocable.contains(s.phase)) implies {
        val fenced = walkChild(resumed,List("workerAlive","overdue","restart"))
        val term = walkChild(fenced,List("workerAlive","commitTerm","workerAlive","stopWorker"))
        val pending = walkChild(term,List("workerAlive","process_stop_pending","restart"))
        val kill = walkChild(pending,List("grace5","restart","workerAlive","commitKill","workerAlive","forceWorker"))
        fenced.phase=="revoking" and child(fenced,"armHost")==fenced and term.terms==1 and
          pending.signal=="termPending" and kill.kills==1 and kill.signal=="killSent" and
          walkChild(kill,List("restart","exactDeath","fail","absent")).absent
      },
      (s.parent!="retired" and possibleHost.contains(s.phase)) implies {
        val stuck = walkChild(resumed,List("workerAlive","overdue","commitTerm","stopWorker","exactDeath","fail","absent","claim"))
        val reboot = walkChild(stuck,List("bootChanged","restart","absent","claim"))
        stuck==resumed and (if (not(s.existing)) reboot.phase=="newHold"
          else if (s.launch==1) reboot.launch==2 else reboot.phase=="stopped" and reboot.absent)
      },
    }
  }
  pure def nextChildren(xs:Set[Child]):Set[Child] = xs.map(s=>childEvents.map(e=>child(s,e))).flatten()
  pure val childSeeds = Set(prepared,legacy,legacy.with("existing",false))
  pure val children = 1.to(40).fold({seen:childSeeds,front:childSeeds},(xs,_)=>{
    val fresh = nextChildren(xs.front).exclude(xs.seen)
    {seen:xs.seen.union(fresh),front:fresh}
  }).seen






  type Wait = {phase:str,key:str,revision:int,mature:bool,fresh:bool,original:int,approval:int}
  pure val waiting = {phase:"watch",key:"",revision:0,mature:false,fresh:false,original:0,approval:0}
  pure val observations = Set("working","blocked")
  pure val changes = Set("controllerChanged","statusChanged")

  pure val withdraw = revoked.union(Set("expired","declined","bootChanged","supervisorChanged","differentTarget","protected"))
  pure val incomplete = Set("unreadable","unknownProcess","currentUnknown","ambiguous","newRecord")
  pure val stallEnded = Set("progress","liveProcess","empty","stopped","done","noSupervisor")
  pure val waitEvents = observations.union(changes).union(withdraw).union(incomplete).union(stallEnded)
    .union(Set("volatile","minute","restart","preview","ask","approve","oldApproval","check","arm"))
  pure def watching(s:Wait):bool = s.phase!="armed" and s.phase!="withdrawn"
  pure def eligible(s:Wait):bool = s.key!="" and s.fresh and s.mature
  pure def offer(s:Wait):bool =
    s.phase=="watch" and eligible(s) and (s.original==0 or s.original==s.revision)


  pure def rotate(s:Wait):int =
    if (s.revision!=1 and s.original!=1) 1 else if (s.revision!=2 and s.original!=2) 2 else 3
  pure def observe(s:Wait,e:str):Wait = {
    val retry = if (s.approval==0) "watch" else "approved"
    if (not(watching(s))) s
    else if (withdraw.contains(e)) { ...s,phase:"withdrawn",fresh:false,approval:0 }
    else if (e=="restart") { ...s,phase:"watch",fresh:false,approval:0 }
    else if (incomplete.contains(e)) { ...s,phase:retry,fresh:false }
    else if (stallEnded.contains(e)) { ...s,phase:retry,key:"",fresh:false,mature:false }
    else if (observations.contains(e) and e==s.key) s.with("fresh",true)
    else if (observations.contains(e) or (s.key!="" and changes.contains(e))) {
      val key = if (observations.contains(e)) e else s.key
      { ...s,phase:retry,key:key,revision:rotate(s),mature:false,fresh:true }
    }
    else if (e=="minute" and s.key!="") s.with("mature",true)
    else if (e=="ask" and offer(s)) s.with("original",s.revision)
    else if (e=="approve" and offer(s)) { ...s,phase:"approved",original:s.revision,approval:s.revision }


    else if (e=="check" and s.phase=="approved" and s.approval==s.revision and eligible(s)) s.with("phase","first")
    else if (e=="arm" and s.phase=="first" and s.approval==s.revision and eligible(s))
      { ...waiting,phase:"armed" }
    else s
  }
  pure def waitLaw(s:Wait,e:str):bool = {
    val t = observe(s,e)
    all {
      not(watching(s)) implies t==s,
      Set("preview","volatile","oldApproval").contains(e) implies t==s,
      (e=="restart" and watching(s)) implies (t.approval==0 and not(t.fresh) and not(offer(t)) and
        t.key==s.key and t.mature==s.mature and t.revision==s.revision),
      (withdraw.contains(e) and watching(s)) implies (t.phase=="withdrawn" and not(offer(t))),
      (incomplete.contains(e) and watching(s)) implies (not(t.fresh) and t.phase!="first" and not(offer(t))),
      (stallEnded.contains(e) and watching(s)) implies (not(t.mature) and t.key=="" and not(offer(t))),
      (watching(s) and observations.contains(e) and e==s.key) implies
        (t.revision==s.revision and t.mature==s.mature and t.fresh),
      (watching(s) and ((observations.contains(e) and e!=s.key) or (changes.contains(e) and s.key!=""))) implies
        (t.revision!=s.revision and t.revision!=s.original and not(t.mature) and not(offer(t))),
      (s.original==0 and t.original!=0) implies ((e=="ask" or e=="approve") and offer(s) and t.original==s.revision),
      (s.original!=0 and t.phase!="armed") implies t.original==s.original,
      (s.original!=0 and s.original!=s.revision) implies
        (t.revision!=s.original and not(offer(t)) and t.phase!="armed"),
      (t.approval!=0) implies t.approval==t.original,
      (t.approval!=0 and s.approval==0) implies (e=="approve" and offer(s) and t.approval==s.revision),
      (t.phase=="first") implies (t.approval!=0 and t.approval==t.revision and eligible(t)),
      (t.phase=="armed" and s.phase!="armed") implies (e=="arm" and s.phase=="first" and
        s.approval==s.revision and s.mature and s.fresh and s.key!=""),
    }
  }
  pure def waitProgress(s:Wait):bool = {
    val refreshed = observe(observe(s,"restart"),s.key)
    val ready = observe(refreshed,"minute")
    val stale = observe(observe(observe(ready,"oldApproval"),"check"),"arm")
    val same = s.original==0 or s.original==s.revision
    val approved = observe(observe(observe(ready,"approve"),"check"),"arm")
    (watching(s) and s.key!="") implies (offer(refreshed)==(same and s.mature) and offer(ready)==same and
      stale==ready and (if (same) approved.phase=="armed" else approved==ready))
  }
  pure def nextWaits(xs:Set[Wait]):Set[Wait] = xs.map(s=>waitEvents.map(e=>observe(s,e))).flatten()
  pure val waits = 1.to(20).fold({seen:Set(waiting),front:Set(waiting)},(xs,_)=>{
    val fresh = nextWaits(xs.front).exclude(xs.seen)
    {seen:xs.seen.union(fresh),front:fresh}
  }).seen




  type Stop = {phase:str,proof:str,epoch:str,records:bool,sends:int,source:str}
  pure val armed = {phase:"armed",proof:"recovery",epoch:"same",records:true,sends:0,source:"binding"}
  pure val recovered = armed.with("phase","pending")
  pure val proofs = Set("recovery","confirmed","ordinary","legacy","conflict")
  pure val restored = proofs.map(p=>recovered.with("proof",p))
  pure val epochs = Set("same","replaced","reboot")
  pure val recoveryTargets = Set("recovery","confirmed")
  pure val rows = Set("done","empty","stopped","noSupervisor")
  pure val uncertain = Set("unreadable","ambiguous","running","hasPid","hasStatus","foreignHandle",
    "protected","unknownProcess","liveProcess","newRecord","differentTarget","cleanupError","missingAffinity","oldExpected")
  pure val stopEvents = rows.union(uncertain).union(revoked).union(Set("project","projectionFailed","send","ack","lostAck","restart",
    "supervisorChanged","bootChanged","allDead","partialCleanup","cleanup","freshAbsence","claim","claimChild","arm","oldApproval"))




  pure def terminal(proof:str,epoch:str,row:str):bool =
    proof!="conflict" and (row=="empty" or row=="stopped" or
      (row=="noSupervisor" and recoveryTargets.contains(proof)) or
      (row=="done" and (recoveryTargets.contains(proof) or (proof=="ordinary" and epoch=="same"))))

  pure def exited(platform:str,epoch:str,original:str,current:str):bool =
    current=="dead" and (original=="dead" or (platform=="linux" and epoch=="reboot"))
  pure def finished(s:Stop):bool = Set("retired","clear","claimed").contains(s.phase)
  pure def reconcile(s:Stop,e:str):Stop = {
    val pending = s.with("phase","pending")
    if (s.phase=="detached" or s.phase=="claimed") s
    else if (revoked.contains(e)) s.with("phase","detached")
    else if (finished(s)) {


      if (e=="freshAbsence" and s.source=="saved" and s.proof=="none") s.with("phase","clear")
      else if ((e=="claim" or e=="claimChild") and s.phase=="clear") s.with("phase","claimed")
      else if (e=="restart" or e=="supervisorChanged" or e=="bootChanged" or uncertain.contains(e))
        s.with("phase","retired")
      else s
    }

    else if (e=="project" and s.phase=="armed") s.with("phase","submitted")
    else if (e=="send" and s.phase=="submitted") { ...s,phase:"inFlight",sends:s.sends+1 }
    else if (e=="ack" and s.phase=="inFlight") pending.with("proof","confirmed")
    else if (e=="restart" or e=="lostAck" or e=="projectionFailed" or uncertain.contains(e)) pending
    else if (e=="bootChanged") pending.with("epoch","reboot")
    else if (e=="supervisorChanged") pending.with("epoch",if (s.epoch=="reboot") "reboot" else "replaced")
    else if (s.phase=="armed" or s.phase=="submitted" or s.phase=="inFlight") s

    else if (rows.contains(e)) {
      if (not(terminal(s.proof,s.epoch,e))) pending
      else if (e=="noSupervisor") s.with("phase",if (s.phase=="missingDead") "verified" else "missingFirst")
      else s.with("phase",if (s.phase=="dead") "verified" else "first")
    }
    else if (e=="allDead" and s.phase=="first") s.with("phase","dead")
    else if (e=="allDead" and s.phase=="missingFirst") s.with("phase","missingDead")

    else if (e=="partialCleanup" and s.phase=="verified") pending.with("records",false)
    else if (e=="cleanup" and s.phase=="verified") { ...s,phase:"retired",records:false,proof:"none",source:"saved" }
    else s
  }
  pure def stopLaw(s:Stop,e:str):bool = {
    val t = reconcile(s,e)
    val entered = t.phase!=s.phase
    all {
      t.sends>=s.sends and t.sends<=1,
      (entered and t.phase=="submitted") implies (s.phase=="armed" and e=="project"),
      (t.sends>s.sends) == (s.phase=="submitted" and s.proof=="recovery" and e=="send"),
      (t.proof=="confirmed" and s.proof!="confirmed") implies (e=="ack" and s.phase=="inFlight"),
      (e=="ack" and s.phase!="inFlight") implies t==s,
      (s.phase!="armed") implies t.phase!="armed",
      (s.phase=="claimed" or s.phase=="detached") implies t==s,
      (s.proof!="none" and t.proof=="none") implies (s.phase=="verified" and e=="cleanup" and not(t.records)),
      (s.records and not(t.records)) implies (s.phase=="verified" and Set("cleanup","partialCleanup").contains(e)),
      not(s.records) implies not(t.records),
      (entered and t.phase=="first") implies (e!="noSupervisor" and terminal(s.proof,s.epoch,e)),
      (entered and t.phase=="missingFirst") implies (e=="noSupervisor" and recoveryTargets.contains(s.proof)),
      (entered and t.phase=="dead") implies (s.phase=="first" and e=="allDead"),
      (entered and t.phase=="missingDead") implies (s.phase=="missingFirst" and e=="allDead"),
      (entered and t.phase=="verified") implies
        ((s.phase=="missingDead" and e=="noSupervisor" and recoveryTargets.contains(s.proof)) or
          (s.phase=="dead" and Set("empty","stopped","done").contains(e) and
          (e!="done" or recoveryTargets.contains(s.proof) or (s.proof=="ordinary" and s.epoch=="same")))),
      (entered and t.phase=="clear") implies (s.phase=="retired" and e=="freshAbsence"),
      (entered and t.phase=="claimed") implies (s.phase=="clear" and Set("claim","claimChild").contains(e)),
      finished(t) implies (t.proof=="none" and not(t.records) and t.source=="saved"),
      (s.source=="saved") implies t.source=="saved",
      (s.phase!="detached" and not(finished(s)) and (uncertain.contains(e) or
        Set("restart","supervisorChanged","bootChanged").contains(e))) implies
        (t.phase=="pending" and t.proof==s.proof and t.records==s.records and t.sends==s.sends),
      (s.phase!="detached" and not(finished(s)) and e=="done" and
        (s.proof=="legacy" or (s.proof=="ordinary" and s.epoch!="same"))) implies
        not(Set("first","verified").contains(t.phase)),
      (s.proof=="conflict") implies (t.proof=="conflict" and t.records and t.sends==0),
    }
  }


  pure def stopProgress(s:Stop,row:str):bool = {
    val start = if (s.phase=="inFlight") reconcile(s,"lostAck")
      else if (s.phase=="pending") s else reconcile(s,"restart")
    val first = reconcile(start,row)
    val finalRead = reconcile(reconcile(first,"allDead"),row)
    val clean = reconcile(finalRead,"cleanup")
    (s.phase!="detached" and recoveryTargets.contains(s.proof)) implies
      (Set("first","missingFirst").contains(first.phase) and finalRead.phase=="verified" and clean.phase=="retired" and
        clean.proof=="none" and not(clean.records) and clean.sends==s.sends and
        Set("claim","claimChild").forall(e=>reconcile(reconcile(clean,"freshAbsence"),e).phase=="claimed"))
  }
  pure def nextStops(xs:Set[Stop]):Set[Stop] = xs.map(s=>stopEvents.map(e=>reconcile(s,e))).flatten()
  pure val seeds = restored.union(Set(armed))
  pure val stops = 1.to(20).fold({seen:seeds,front:seeds},(xs,_)=>{
    val fresh = nextStops(xs.front).exclude(xs.seen)
    {seen:xs.seen.union(fresh),front:fresh}
  }).seen



  pure def maySwitch(mode:str,native:str,worker:str,absent:bool):bool =
    if (not(absent)) false
    else if (mode=="native") worker=="none" and native=="none"
    else (native=="none" or native=="handback") and (worker=="none" or worker=="failed")


  type Model = {platform:str,membership:str,worker:Child,wait:Wait,stop:Stop}
  pure def open(platform:str,membership:str,owned:bool,path:str):Model = {
    val empty = {platform:platform,membership:membership,
      worker:{ ...prepared,phase:"none",parent:"gone",launch:0 },wait:waiting.with("phase","none"),
      stop:{ ...recovered,phase:"none",proof:"none",records:false,source:"none" }}
    if (not(owned and memberships.contains(membership))) empty
    else if (platform=="linux" and path=="child") empty.with("worker",prepared)
    else if (platform=="linux" and path=="legacyChild") empty.with("worker",legacy)
    else if (platform=="linux" and path=="legacyCreation") empty.with("worker",legacy.with("existing",false))
    else if (path=="watch") empty.with("wait",waiting)
    else if (proofs.contains(path)) empty.with("stop",recovered.with("proof",path))
    else empty
  }
  pure val events = childEvents.union(waitEvents).union(stopEvents).union(Set("oldBootProof","currentUnknown"))
  pure def advance(s:Model,e:str):Model = {
    if (s.worker.phase!="none") s.with("worker",child(s.worker,e))
    else if (s.wait.phase!="none") {
      val w = observe(s.wait,e)
      if (w.phase=="armed") { ...s,wait:waiting.with("phase","none"),stop:armed }
      else s.with("wait",w)
    }
    else if (s.stop.phase=="none" or (e=="claimChild" and s.platform!="linux")) s
    else {
      val op = if (e=="bootChanged" and s.platform!="linux") "supervisorChanged"
        else if (e=="oldBootProof" or e=="currentUnknown") {
          val current = if (e=="oldBootProof") "dead" else "unknown"
          if (exited(s.platform,s.stop.epoch,"unknown",current)) "allDead" else "unknownProcess"
        } else e
      s.with("stop",reconcile(s.stop,op))
    }
  }
  var state:Model
  var event:str
  action start(p:str,m:str,path:str):bool = all { state'=open(p,m,true,path),event'="init" }
  action init = start("linux","pair","child")
  action take(e:str):bool = all { state'=advance(state,e),event'=e }
  action step = { nondet e = events.oneOf() take(e) }


  run childClosureTest = init.expect(nextChildren(children).subseteq(children) and
    children.forall(s=>childProgress(s) and childEvents.forall(e=>childLaw(s,e))) and
    Set("reserved","preBind","bound","revoking","hostPossible","wrapperExit","newHold","active","failed","stopped")
      .forall(p=>children.exists(s=>s.phase==p and s.launch==2)) and
    Set("termCommitted","termSent","termPending","termUnknown","graceExpired","killCommitted","killSent","killUnknown")
      .forall(p=>children.exists(s=>s.signal==p and s.launch==2)))
  run workerProofTest = init.expect({
    val phases = Set("reserved","preBind","bound","revoking","hostPossible","wrapperExit","legacy","active")
    val reads = childDoubt.union(Set("workerAlive","legacyDeath"))
    phases.forall(p=>reads.forall(e=>liveStates.forall(w=>liveStates.forall(g=>{
      val s = { ...prepared,phase:p,id:spawned(prepared),parent:"gone",probe:"live" }
      val r = { ...readWorker(s,e),worker:w,group:g }
      val matched = not(changedId.contains(e) or changedOwner.contains(e) or e=="proofChanged" or e=="socketTimeout")
      val regular = matched and e!="legacyDeath"
      all {
        canSignal(s,r)==(p=="revoking" and regular and w=="alive" and g=="alive"),
        deadProof(s,r)==(w=="dead" and g=="dead" and ((p=="legacy" and e=="legacyDeath") or
          (Set("preBind","bound","revoking").contains(p) and regular))),
      }
    }))))
  })

  run workerCommitTest = init.expect({
    val commits = signalOps.union(Set("remember","release","bind","armHost","armNewHost","overdue","active","adopt","fail","grace5"))
    val probes = signalOps.union(Set("release","overdue","fail"))
    children.forall(s=>commits.forall(op=>{
      val ok = child(s,op)

      (ok.phase!=s.phase or ok.id!=s.id or ok.signal!=s.signal) implies childDoubt.forall(e=>{
        val t = workerStep(s,op,s.launch,lastRead(s,op,e))
        all {
          t.phase==s.phase and t.launch==s.launch and t.probe=="" and not(t.absent),
          t.terms==s.terms and t.kills==s.kills,
          if (authorityLost.contains(e)) t.parent=="retired" and child(t,op)==t
          else t.parent==s.parent and t.signal==s.signal and (probes.contains(op) implies child(t,op)==t),
        }
      })
    }))
  })
  run legacyIdentityTest = init.expect({

    val ids = changedId.union(Set("legacyDeath")).map(e=>readWorker(legacy,e).id)
    val dead = readWorker(legacy,"legacyDeath")
    ids.forall(first=>ids.forall(last=>{
      val checked = workerStep(legacy,"legacyDeath",1,dead.with("id",first))
      val result = workerStep(checked,"fail",1,dead.with("id",last))
      val current = first.launchId==legacy.launch and first.bootId==legacy.boot
      all {
        (checked.probe=="dead")==current,
        current implies checked.id==first,
        (result.phase=="failed")== (current and first==last),
        result.probe=="" and result.id==noWorker,
        child(result,"fail")==result,
      }
    }))
  })
  run workerClockTest = init.expect({
    val bound = walkChild(prepared,List("spawn","remember","release","bind","workerAlive"))
    val pending = walkChild(bound,List("overdue","workerAlive","commitTerm","workerAlive","stopWorker",
      "workerAlive","process_stop_pending","restart"))
    Set("sameBoot","oldBoot","wall","unknown").forall(clock=>Set(-1,4,5,59,60,300).forall(seconds=>{
      val r = { ...readWorker(bound,"workerAlive"),clock:clock,seconds:seconds }
      val revokedNow = workerStep(bound,"overdue",1,r)
      val forceDue = workerStep(pending,"grace5",1,r)
      all {
        (revokedNow.phase=="revoking")== (clock=="sameBoot" and seconds>=60),
        (forceDue.signal=="graceExpired")== (clock=="sameBoot" and seconds>=5),
      }
    }))
  })
  run workerNoticeTest = init.expect(children.forall(s=>
    not(childNotice(s,-1) or childNotice(s,299)) and
    childNotice(s,300)==(s.parent!="retired" and
      Set("reserved","legacy","preBind","bound","revoking","hostPossible","wrapperExit","newHold").contains(s.phase))))
  run waitClosureTest = init.expect(nextWaits(waits).subseteq(waits) and
    waits.forall(s=>waitProgress(s) and waitEvents.forall(e=>waitLaw(s,e))) and
    waits.exists(s=>s.phase=="armed") and waits.exists(s=>s.approval!=0 and s.revision!=s.approval and s.mature))
  run revisionABATest = init.expect(Set("ask","approve").forall(issue=>{
    val original = List("working","minute",issue).foldl(waiting,(s,e)=>observe(s,e))
    val changed = List("restart","blocked","working","minute").foldl(original,(s,e)=>observe(s,e))
    val retry = List("ask","approve","check","arm").foldl(changed,(s,e)=>observe(s,e))
    original.original!=0 and changed.original==original.revision and changed.revision!=changed.original and
      eligible(changed) and not(offer(changed)) and retry==changed
  }))
  run stopClosureTest = init.expect(nextStops(stops).subseteq(stops) and
    stops.forall(s=>stopEvents.forall(e=>stopLaw(s,e)) and rows.forall(row=>stopProgress(s,row))) and
    stops.filter(s=>s.phase=="inFlight").forall(s=>Set("ack","lostAck").forall(outcome=>
      rows.forall(row=>stopProgress(reconcile(s,outcome),row)))) and
    epochs.forall(epoch=>stops.exists(s=>s.epoch==epoch and s.phase=="claimed" and s.sends==1)) and
    stops.exists(s=>s.phase=="pending" and s.proof=="recovery" and not(s.records)))
  run bootProofTest = init.expect(platforms.forall(p=>epochs.forall(epoch=>liveStates.forall(old=>
    liveStates.forall(now=>exited(p,epoch,old,now)==
      (now=="dead" and (if (p=="linux" and epoch=="reboot") true else old=="dead")))))))
  run terminalTest = init.expect(proofs.forall(p=>epochs.forall(epoch=>rows.union(uncertain).forall(row=>
    terminal(p,epoch,row)==(p!="conflict" and (row=="stopped" or row=="empty" or
      ((p=="recovery" or p=="confirmed") and (row=="done" or row=="noSupervisor")) or
      (row=="done" and p=="ordinary" and epoch=="same")))))))
  run modeTest = init.expect(Set("none","intent","bound","recoveryStop","unproven","handback","foreign").forall(n=>
    Set("none","reserved","preBind","bound","revoking","hostPossible","wrapperExit","newHold","active","failed","legacy").forall(c=>flags.forall(a=>all {
      (n!="none" and n!="handback") implies not(maySwitch("child",n,c,a)),
      (c!="none") implies not(maySwitch("native",n,c,a)),
      (c!="none" and c!="failed") implies not(maySwitch("child",n,c,a)),
      (n=="handback" and c=="none") implies maySwitch("child",n,c,a)==a,
      (n=="none" and c=="none") implies (maySwitch("child",n,c,a)==a and maySwitch("native",n,c,a)==a),
      not(a) implies (not(maySwitch("child",n,c,a)) and not(maySwitch("native",n,c,a))),
    }))))
  run scopeTest = init.expect(platforms.forall(p=>Set("pair","room","departed").forall(m=>flags.forall(owned=>{
    val valid = owned and m!="departed"
    val c = open(p,m,owned,"child")
    val w = open(p,m,owned,"watch")
    val committed = List("working","minute","approve","check","arm","project","send").foldl(w,(s,e)=>advance(s,e))
    val after = List("restart","bootChanged","done","allDead","done","cleanup","freshAbsence","claim")
      .foldl(committed,(s,e)=>advance(s,e))
    all {
      (c.worker.phase=="reserved")==(valid and p=="linux"),
      (committed.stop.sends==1)==valid,
      (after.stop.phase=="claimed")==valid,
      not(valid) implies (committed==w and after==w),
    }
  }))))

  action releaseWorker = take("spawn").then(take("remember")).then(take("release"))
  action approveStop = take("working").then(take("minute")).then(take("approve")).then(take("check"))
  action sendStop = take("arm").then(take("project")).then(take("send"))
  run shortWorkerReplayTest = init.then(take("spawn")).then(take("noRecord")).then(take("workerExit"))
    .then(take("release")).then(take("absent")).then(take("claim")).expect(state.worker.launch==2)
  run staleAbsenceReplayTest = init.then(releaseWorker).then(take("exactDeath")).then(take("fail"))
    .then(take("absent")).then(take("restart")).then(take("proofChanged")).then(take("workerUnknown"))
    .then(take("claim")).expect(state.worker.launch==1 and not(state.worker.absent))
    .then(take("absent")).then(take("claim")).expect(state.worker.launch==2)
  run beforeRegistrationReplayTest = init.then(take("spawn")).then(take("release")).then(take("bind"))
    .then(take("restart")).then(take("remember")).then(take("release")).then(take("cancel"))
    .then(take("claim")).then(take("absent")).then(take("claim")).then(take("oldRelease")).then(take("claim"))
    .expect(state.worker.launch==2 and state.worker.phase=="reserved")
  run lostParentReplayTest = init.then(take("spawn")).then(take("remember")).then(take("restart"))
    .then(take("release")).then(take("cancel")).then(take("bind")).then(take("absent")).then(take("claim"))
  run beforeBindReplayTest = init.then(releaseWorker).then(take("restart")).then(take("socketTimeout"))
    .then(take("exactDeath")).then(take("proofChanged")).then(take("fail")).then(take("claim"))
    .then(take("exactDeath")).then(take("fail")).then(take("absent")).then(take("claim"))
    .then(releaseWorker).then(take("oldBind")).then(take("oldFailure")).then(take("bind"))
    .expect(state.worker.launch==2 and state.worker.phase=="bound")
  action revokeWorker = take("workerAlive").then(take("overdue"))
  action commitWorkerTerm = take("workerAlive").then(take("commitTerm"))
  action sendWorkerTerm = commitWorkerTerm.then(take("workerAlive")).then(take("stopWorker"))
  action confirmWorkerTerm = sendWorkerTerm.then(take("workerAlive")).then(take("process_stop_pending"))
  action commitWorkerKill = take("workerAlive").then(take("commitKill"))
  action sendWorkerKill = commitWorkerKill.then(take("workerAlive")).then(take("forceWorker"))
  action settleWorker = take("exactDeath").then(take("fail")).then(take("absent")).then(take("claim"))
  run workerRebootReplayTest = init.then(releaseWorker).then(take("exactDeath")).then(take("fail"))
    .then(take("absent")).then(take("bootChanged")).then(take("claim"))
    .expect(state.worker.phase=="failed" and state.worker.launch==1 and not(state.worker.absent))
    .then(take("absent")).then(take("claim")).then(releaseWorker)
    .expect(state.worker.launch==2 and state.worker.id.bootId==2)
    .then(take("bootChanged")).then(take("absent")).then(take("bootChanged"))
    .expect(state.worker.phase=="stopped" and not(state.worker.absent))
  run transferAtCommitReplayTest = init.then(releaseWorker).then(revokeWorker).then(commitWorkerTerm)
    .then(take("workerAlive")).then(take("transferAtTerm")).then(sendWorkerTerm).then(settleWorker)
    .expect(state.worker.parent=="retired" and state.worker.terms==0 and state.worker.launch==1)
  run unknownAtCommitReplayTest = init.then(releaseWorker).then(revokeWorker).then(confirmWorkerTerm)
    .then(take("grace5")).then(commitWorkerKill).then(take("workerAlive")).then(take("groupAtKill"))
    .then(take("forceWorker")).expect(state.worker.probe=="" and state.worker.kills==0)
    .then(take("workerAlive")).then(take("forceWorker")).expect(state.worker.kills==1)
    .then(settleWorker).expect(state.worker.launch==2)
  run hungWorkerReplayTest = init.then(releaseWorker).then(take("workerAlive")).then(take("age59"))
    .then(take("ageUnknown")).expect(state.worker.phase=="preBind")
    .then(take("overdue")).then(take("bind")).then(take("restart")).then(sendWorkerTerm)
    .then(take("workerAlive")).then(take("stopWorker")).then(take("groupAlive")).then(take("fail"))
    .then(take("groupUnknown")).then(take("fail")).then(take("absent")).then(take("claim"))
    .expect(state.worker.phase=="revoking" and state.worker.terms==1 and state.worker.kills==0)
    .then(settleWorker).expect(state.worker.launch==2)
  run hungBoundReplayTest = start("linux","room","child").then(releaseWorker).then(take("bind"))
    .then(revokeWorker).then(take("armHost")).then(take("active")).then(take("restart")).then(confirmWorkerTerm)
    .then(take("restart")).then(take("grace4")).then(take("graceUnknown")).then(sendWorkerKill)
    .expect(state.worker.signal=="termPending" and state.worker.kills==0)
    .then(take("grace5")).then(take("restart")).then(sendWorkerKill).then(take("restart"))
    .then(sendWorkerTerm).then(sendWorkerKill).expect(state.worker.terms==1 and state.worker.kills==1)
    .then(settleWorker).expect(state.worker.launch==2)
  run lostTermCommitReplayTest = init.then(releaseWorker).then(revokeWorker).then(commitWorkerTerm)
    .then(take("restart")).then(confirmWorkerTerm).then(take("grace5")).then(sendWorkerKill)
    .expect(state.worker.signal=="termUnknown" and state.worker.terms==0 and state.worker.kills==0)
    .then(settleWorker).expect(state.worker.launch==2)
  run lostTermResultReplayTest = init.then(releaseWorker).then(revokeWorker).then(sendWorkerTerm)
    .then(take("restart")).then(take("workerAlive")).then(take("process_stop_pending")).then(take("grace5"))
    .then(sendWorkerKill).expect(state.worker.signal=="termUnknown" and state.worker.kills==0)
    .then(settleWorker).expect(state.worker.launch==2)
  run lostKillCommitReplayTest = init.then(releaseWorker).then(revokeWorker).then(confirmWorkerTerm)
    .then(take("grace5")).then(commitWorkerKill).then(take("restart")).then(sendWorkerKill)
    .expect(state.worker.signal=="killUnknown" and state.worker.kills==0).then(settleWorker)
    .expect(state.worker.launch==2)
  run workerIdentityReplayTest = init.then(releaseWorker).then(revokeWorker).then(commitWorkerTerm)
    .then(take("workerAlive")).then(take("oldRecord")).then(take("stopWorker"))
    .then(take("workerAlive")).then(take("reusedPid")).then(take("stopWorker"))
    .then(take("workerAlive")).then(take("oldTerm")).then(take("wrongBoot")).then(take("stopWorker"))
    .expect(state.worker.terms==0).then(take("workerAlive")).then(take("stopWorker"))
    .then(take("workerAlive")).then(take("process_stop_pending")).then(take("grace5")).then(commitWorkerKill)
    .then(take("workerAlive")).then(take("oldLaunch")).then(take("forceWorker"))
    .then(take("workerAlive")).then(take("groupUnknown")).then(take("forceWorker"))
    .then(take("workerAlive")).then(take("oldKill")).then(take("transferred")).then(take("forceWorker"))
    .then(sendWorkerKill).then(settleWorker)
    .expect(state.worker.terms==1 and state.worker.kills==0 and state.worker.launch==1)
  run possibleWrapperReplayTest = init.then(releaseWorker).then(take("bind")).then(take("workerAlive"))
    .then(take("armHost")).then(take("overdue")).then(take("restart")).then(sendWorkerTerm)
    .then(settleWorker).expect(state.worker.phase=="hostPossible" and not(state.worker.absent) and state.worker.terms==0)
  run failedWrapperReplayTest = init.then(releaseWorker).then(take("bind")).then(take("armHost"))
    .then(take("wrapperExit")).then(take("restart")).then(revokeWorker).then(settleWorker)
    .expect(state.worker.phase=="wrapperExit" and not(childNotice(state.worker,299)) and childNotice(state.worker,300))
    .then(take("wrongBoot")).then(take("absent")).then(take("claim")).expect(state.worker.launch==1)
    .then(take("bootChanged")).then(take("restart")).then(take("absent")).then(take("claim")).expect(state.worker.launch==2)
  run unresolvedCreationReplayTest = start("linux","room","child").then(releaseWorker).then(take("bind"))
    .then(take("armNewHost")).then(take("wrapperExit")).then(settleWorker).then(take("bootChanged"))
    .then(take("restart")).then(take("absent")).then(take("claim"))
    .expect(state.worker.phase=="newHold" and state.worker.launch==1 and childNotice(state.worker,300))
  run lateWorkerReplayTest = start("linux","room","child").then(releaseWorker).then(take("exactDeath"))
    .then(take("bind")).then(take("fail")).then(take("armHost")).then(take("active")).then(take("claim"))
  run handoffReplayTest = start("linux","room","child").then(releaseWorker).then(take("exactDeath"))
    .then(take("handoff")).then(take("fail")).then(take("absent")).then(take("claim"))
  run legacyReplayTest = start("linux","pair","legacyChild").then(take("tupleOnly")).then(take("fail"))
    .then(take("noRecord")).then(take("claim")).then(take("adopt")).expect(state.worker.phase=="active")
  run legacyCreationReplayTest = start("linux","room","legacyCreation").then(take("tupleOnly"))
    .then(take("bootChanged")).then(take("restart")).then(take("absent")).then(take("claim"))
    .expect(state.worker.phase=="newHold" and state.worker.launch==1)
  run legacyDeathReplayTest = start("linux","room","legacyChild").then(take("workerUnknown"))
    .then(take("legacyDeath")).then(take("recordAtFail")).then(take("fail"))
    .expect(state.worker.phase=="legacy" and state.worker.probe=="")
    .then(take("legacyDeath")).then(take("groupUnknown")).then(take("fail")).then(take("legacyDeath"))
    .then(take("fail")).then(take("absent")).then(take("claim")).expect(state.worker.launch==2)

  run durableRevisionReplayTest = start("win32","room","watch").then(take("working")).then(take("minute"))
    .then(take("ask")).then(take("restart")).then(approveStop).then(take("volatile"))
    .then(take("restart")).then(take("preview")).then(take("working")).then(take("oldApproval"))
    .then(take("arm")).expect(offer(state.wait) and state.wait.revision==1)
    .then(take("approve")).then(take("check")).then(take("volatile")).then(sendStop)
    .expect(state.stop.sends==1)
  run progressReplayTest = start("darwin","pair","watch").then(approveStop).then(take("blocked"))
    .then(take("working")).then(take("minute")).then(take("check")).then(take("arm")).then(take("send"))
    .expect(state.wait.revision!=state.wait.approval and state.stop.sends==0)
  run changedOwnerReplayTest = start("win32","pair","watch").then(approveStop).then(take("memberChanged"))
    .then(sendStop).expect(state.stop.sends==0)
  run oldSupervisorReplayTest = start("darwin","room","watch").then(approveStop).then(take("supervisorChanged"))
    .then(approveStop).then(sendStop).expect(state.stop.sends==0 and not(offer(state.wait)))
  run projectionFailureReplayTest = start("win32","pair","watch").then(approveStop).then(take("arm"))
    .then(take("projectionFailed")).then(sendStop).then(take("empty")).then(take("allDead")).then(take("empty"))
    .then(take("cleanup")).expect(state.stop.phase=="retired" and state.stop.sends==0)
  run crashBeforeSendReplayTest = start("linux","pair","watch").then(approveStop).then(take("arm"))
    .then(take("restart")).then(take("send")).then(take("running")).then(take("oldApproval")).then(take("claim"))
    .expect(state.stop.phase=="pending" and state.stop.sends==0)
  run lostReceiptReplayTest = start("linux","room","watch").then(approveStop).then(sendStop)
    .then(take("lostAck")).then(take("send")).then(take("done")).then(take("bootChanged")).then(take("ack"))
    .then(take("done")).then(take("currentUnknown")).then(take("cleanup")).then(take("done"))
    .then(take("oldBootProof")).then(take("done")).then(take("cleanup")).then(take("freshAbsence")).then(take("oldExpected")).then(take("claim"))
    .then(take("restart")).then(take("freshAbsence")).then(take("claimChild")).expect(state.stop.phase=="claimed" and state.stop.sends==1)
  run restartedSupervisorReplayTest = start("darwin","room","watch").then(approveStop).then(sendStop)
    .then(take("ack")).then(take("done")).then(take("allDead")).then(take("supervisorChanged"))
    .then(take("done")).then(take("cleanup")).then(take("allDead")).then(take("done")).then(take("partialCleanup"))
    .then(take("restart")).then(take("done")).then(take("allDead")).then(take("done")).then(take("cleanup"))
    .then(take("restart")).then(take("freshAbsence")).then(take("claim")).then(take("claim")).expect(state.stop.phase=="claimed")
  run missingSupervisorReplayTest = start("win32","pair","recovery").then(take("unreadable"))
    .then(take("noSupervisor")).then(take("allDead")).then(take("done")).then(take("cleanup"))
    .then(take("noSupervisor")).then(take("allDead")).then(take("noSupervisor")).then(take("cleanup"))
    .expect(state.stop.phase=="retired")
  run ambiguousReplayTest = start("win32","room","confirmed").then(take("hasPid")).then(take("hasStatus"))
    .then(take("ambiguous")).then(take("empty")).then(take("liveProcess")).then(take("cleanup"))
    .then(take("empty")).then(take("allDead")).then(take("newRecord")).then(take("cleanup"))
    .then(take("stopped")).then(take("allDead")).then(take("empty")).then(take("cleanup"))
    .then(take("freshAbsence")).then(take("successor")).then(take("claim")).expect(state.stop.phase=="detached")
  run ordinaryReplayTest = start("darwin","pair","ordinary").then(take("supervisorChanged"))
    .then(take("done")).then(take("allDead")).then(take("done")).then(take("cleanup"))
    .expect(state.stop.phase=="pending" and state.stop.records)
}
