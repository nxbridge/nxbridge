




module takeoverPermission {
  type Work = {phase:str,error:str,actor:str,runtime:str,filtered:bool,window:str,opened:bool,writes:int,spent:bool}
  pure val initial = {phase:"pending",error:"",actor:"same",runtime:"idle",filtered:false,window:"",opened:false,writes:0,spent:false}
  pure val queued = Set("queued","checking")

  pure val receipts = Set("enqueued","rejected")
  pure val submitted = Set("submitted","unknown").union(receipts)
  pure val controls = Set("runtimeRestart","hookRefresh","identityMigration","duplicateRetirement","profileChange")
  pure val subjectExit = Set("promote","subjectLeaves","subjectRejoins")
  pure val requesterExit = Set("requesterLeaves","requesterRejoins")
  pure val interrupts = Set("restart","handoff","lost")
  pure val mayOpen = Set("opened","claimUncertain","untracked")
  pure val closes = Set("closed","closedSame")
  pure val beforeErrors = Set("policy_not_representable","policy_unverified","permission_order_unsupported")
  pure val retry = Set("policy_unverified","restore_not_applied")
  pure val failures = beforeErrors.union(Set("policy_changed","native_error","restore_not_applied",
    "restore_mismatch","restore_verification_mismatch","restore_attribution_unconfirmed","restore_unconfirmed"))
  pure def holds(s:Work):bool = s.phase=="armed" or submitted.contains(s.phase)
  pure def detached(s:Work):bool = s.actor=="detached"
  pure def originalRecipient(s:Work):bool = s.actor=="same" or s.actor=="rotated"
  pure def active(s:Work):bool = not(Set("retired","gone").contains(s.phase))
  pure def discharged(s:Work):bool = s.phase=="discharged"
  pure def foreground(s:Work):bool = s.window!=""
  pure def choice(s:Work):str =
    if (detached(s) or discharged(s) or not(active(s))) ""
    else if (queued.contains(s.phase)) "restore_pending"
    else if (holds(s)) "restoring"
    else s.phase




  type Grant = {broker:int,session:int,subject:int,requester:int,authorization:int,route:int}
  pure val currentGrant = {broker:1,session:1,subject:1,requester:1,authorization:1,route:1}
  pure val oldGrant = { ...currentGrant,authorization:0 }
  pure val callbacks = Map("writeAhead"->currentGrant,"policyChanged"->currentGrant,"alreadyOriginal"->currentGrant,
    "policy_not_representable"->currentGrant,"policy_unverified"->currentGrant,"permission_order_unsupported"->currentGrant,
    "staleWriteAhead"->oldGrant,"oldOriginal"->oldGrant,"oldFailure"->oldGrant,"oldPolicyChanged"->oldGrant,
    "oldBroker"->{ ...currentGrant,broker:0 },"oldRoute"->{ ...currentGrant,route:0 },"oldRequester"->{ ...currentGrant,requester:0 })
  pure def completion(e:str):str =
    if (e=="oldOriginal") "alreadyOriginal" else if (e=="oldFailure") "policy_unverified"
    else if (e=="oldPolicyChanged") "policyChanged" else if (callbacks.get(e)!=currentGrant) "writeAhead" else e






  pure val disabled = "-32600:turn settings updates require the step_model_switching feature"
  type Barrier = {key:str,transport:str,reply:str}
  pure val drain = {key:"current",transport:"writer",reply:"targetUnavailable"}
  pure val barriers = Map("queueBarrier"->drain,"featureDisabled"->{ ...drain,reply:disabled },
    "soleBarrier"->{ ...drain,transport:"sole" },"probeGenerationOnly"->{ ...drain,transport:"probe" },
    "staleBarrier"->{ ...drain,key:"priorAttempt" },"unsupported"->{ ...drain,reply:"-32601" })



  pure def barrier(s:Work,b:Barrier):Work = {
    val ordered = (b.transport=="writer" and (s.phase=="submitted" or receipts.contains(s.phase))) or b.transport=="sole"
    if (submitted.contains(s.phase) and not(foreground(s)) and s.runtime=="idle" and b.key=="current"
      and ordered and Set("targetUnavailable",disabled).contains(b.reply)) { ...s,runtime:"afterOrder" } else s
  }
  pure def fencedRead(s:Work):bool = s.runtime=="afterOrder"



  type Proof = {source:str, key:str, history:str, policy:str}
  pure val observed = {source:"history",key:"current",history:"advanced",policy:"original"}
  pure val exact = { ...observed,source:"receipt" }
  pure val fenced = { ...observed,source:"fenced" }
  pure val evidence = Map(
    "applied" -> observed,
    "unchanged" -> { ...observed, policy:"before" },
    "different" -> { ...observed, policy:"other" },
    "noAppend" -> { ...observed, history:"unchanged" },
    "moved" -> { ...observed, history:"moved" },
    "oldReceipt" -> { ...exact, key:"priorAttempt" },
    "wrongSession" -> { ...exact, key:"priorSession" },
    "staleRead" -> { ...fenced,key:"priorRoute" },
    "earlyRead" -> { ...fenced,key:"priorOrder" },
    "terminal" -> exact,
    "differentScope" -> { ...fenced,policy:"otherScope" },
    "otherAfterFence" -> { ...fenced,policy:"other" },
    "beforeAfterFence" -> { ...fenced,policy:"before" },
    "unchangedOffset" -> { ...fenced,history:"unchanged",policy:"before" },
    "appliedAfterFence" -> fenced,
    "openSnapshot" -> { ...observed, source:"snapshot" })
  pure def snapshot(s:Work):bool = submitted.contains(s.phase) and s.runtime=="idle" and
    not(foreground(s) or s.opened) and originalRecipient(s)
  pure def result(s:Work,p:Proof):str = {
    val allowed = p.source=="fenced" and fencedRead(s) and p.history!="unchanged"
    if (foreground(s) or not(submitted.contains(s.phase) and p.key=="current" and allowed)) ""
    else if (s.opened) "restore_attribution_unconfirmed"
    else if (s.phase=="rejected") "native_error"
    else if (p.policy=="otherScope" or p.history=="moved") "restore_verification_mismatch"
    else if (p.policy=="original") "restored"
    else if (p.policy=="before") "restore_not_applied"
    else "restore_mismatch"
  }
  pure def finish(s:Work,code:str):Work = {

    val phase = if (detached(s)) "gone" else if (code=="restored") "restored"
      else if (code=="restore_not_applied" and s.actor=="nextPair") "pending" else "failed"
    { ...s, phase:phase, error:if (phase=="failed") code else "", actor:"same",opened:false,
      runtime:if (fencedRead(s)) "idle" else s.runtime }
  }
  pure def reconcile(s:Work,p:Proof):Work = {
    val code = result(s,p)

    if (p.source=="receipt" and p.key=="current" and s.spent and submitted.contains(s.phase)
      and s.runtime=="idle" and not(foreground(s)))
      s.with("runtime","afterOrder")
    else if (code=="") s else finish(s,code)
  }

  pure def preflight(s:Work,g:Grant,e:str):Work =
    if (foreground(s) or s.phase!="checking" or s.runtime!="idle" or g!=currentGrant) s
    else if (beforeErrors.contains(e)) finish(s,e)
    else if (e=="policyChanged") { ...s,phase:"superseded",error:"" }
    else if (e=="alreadyOriginal") finish(s,"restored")
    else { ...s,phase:"armed" }

  pure def enter(s:Work,e:str):Work = {
    val phase = if (holds(s)) (if (receipts.contains(s.phase)) s.phase else "unknown") else if (queued.contains(s.phase) or s.phase=="pending")
      (if (s.error!="") "failed" else "superseded") else s.phase
    { ...s,window:if (e=="untracked" and phase=="superseded") "blind" else "tracked",opened:holds(s),phase:phase,
      runtime:if (fencedRead(s)) "idle" else s.runtime }
  }
  pure def leave(s:Work,e:str):Work = {
    val reusable = e=="closedSame" and s.phase=="superseded" and s.window=="tracked"
    { ...s,window:"",phase:if (reusable) "pending" else s.phase }
  }
  pure val events = controls.union(subjectExit).union(requesterExit).union(interrupts).union(mayOpen).union(closes)
    .union(evidence.keys()).union(callbacks.keys()).union(barriers.keys())
    .union(Set("restore","keep","check","send","otherLeaves","requesterClear","pairClear","pairReplacement",
      "release","readopt","sessionChange","block","idle","routeChange","neverStarted","confirmClosed","wrongWriter",
      "newChange","verified","writerExited","queuedAck","rejected","staleChoice","elapsed","poll","exhausted"))

  pure def invalidate(s:Work,e:str):Work = {
    val lostSubject = subjectExit.contains(e)
    val lostActor = requesterExit.contains(e)
    if (holds(s)) {
      val actor = if (lostSubject or lostActor or detached(s)) "detached"
        else if (e=="pairReplacement" or s.actor=="nextPair") "nextPair" else "rotated"

      val changed = lostSubject or e=="pairReplacement" or (lostActor and not(detached(s)))
      { ...s, actor:actor, phase:if (s.phase=="armed") "unknown" else s.phase,
        runtime:if (changed and fencedRead(s)) "idle" else s.runtime }
    }
    else if (lostSubject) { ...s, phase:"gone",error:"",window:"" }
    else if (queued.contains(s.phase)) { ...s, phase:if (s.error=="") "pending" else "failed" }
    else s
  }
  pure def advance(s:Work,e:str):Work =
    if (e=="readopt" and s.phase=="retired") { ...s, phase:"gone" }
    else if (not(active(s))) s


    else if (e=="release" and submitted.contains(s.phase)) s
    else if (e=="sessionChange" and submitted.contains(s.phase))
      { ...s,actor:"detached",runtime:if (fencedRead(s)) "idle" else s.runtime }
    else if (e=="release" or e=="sessionChange")
      { ...initial, phase:"retired",writes:s.writes,spent:s.spent }
    else if (subjectExit.contains(e) or requesterExit.contains(e) or e=="requesterClear" or e=="pairReplacement") invalidate(s,e)

    else if (e=="pairClear" and holds(s)) invalidate(s,e)
    else if (e=="idle") { ...s, runtime:"idle" }
    else if (e=="block" or e=="routeChange" or e=="restart" or e=="handoff") {
      val phase = if (s.phase=="checking") "queued" else if (holds(s) and not(receipts.contains(s.phase))) "unknown" else s.phase
      { ...s, phase:phase,runtime:if (e=="block" or s.runtime=="blocked") "blocked" else "idle" }
    }

    else if (Set("queuedAck","rejected").contains(e) and s.spent and submitted.contains(s.phase))
      { ...s,phase:if (e=="rejected" or s.phase=="rejected") "rejected" else "enqueued" }

    else if (e=="writerExited" and submitted.contains(s.phase))
      { ...s,phase:"discharged",actor:"same",opened:false,error:"",runtime:if (fencedRead(s)) "idle" else s.runtime }
    else if (foreground(s)) { if (closes.contains(e)) leave(s,e) else s }
    else if (barriers.keys().contains(e)) barrier(s,barriers.get(e))
    else if (mayOpen.contains(e) and s.runtime!="control" and
      (holds(s) or queued.contains(s.phase) or s.phase=="pending" or s.phase=="failed")) enter(s,e)
    else if (controls.contains(e) and s.runtime=="idle" and not(holds(s)) and s.phase!="checking") { ...s, runtime:"control" }
    else if (e=="keep" and (s.phase=="pending" or queued.contains(s.phase) or s.phase=="failed"))
      { ...s, phase:"kept",error:"" }
    else if (e=="restore" and s.writes<2 and (s.phase=="pending" or (s.phase=="failed" and retry.contains(s.error))))
      { ...s, phase:"queued",spent:false }
    else if (e=="check" and s.phase=="queued" and s.runtime=="idle") { ...s, phase:"checking" }

    else if (e=="otherLeaves" and s.phase=="checking") { ...s, filtered:true }
    else if (callbacks.keys().contains(e)) preflight(s,callbacks.get(e),completion(e))
    else if (s.phase=="armed" and e=="send") { ...s, phase:"submitted",writes:s.writes+1,spent:true }
    else if (s.phase=="submitted" and interrupts.contains(e)) { ...s, phase:"unknown" }
    else if (evidence.keys().contains(e)) reconcile(s,evidence.get(e))
    else if (e=="verified" and s.phase=="failed") finish(s,"restored")
    else if (e=="newChange" and not(holds(s) or discharged(s))) { ...s, phase:"superseded",error:"" }
    else s


  pure def recipient(s:Work,t:Work):str =
    if (holds(s) and not(holds(t)) and active(t) and originalRecipient(s) and not(discharged(t))) "current" else ""
  pure def legal(s:Work,e:str,t:Work):bool = {
    val retiring = e=="release" or e=="sessionChange"
    val retired = retiring and t.phase=="retired"
    all {
      (e=="release" and submitted.contains(s.phase)) implies t==s,
      (retiring and active(s) and not(submitted.contains(s.phase))) implies (retired and not(holds(t))),
      (e=="sessionChange" and submitted.contains(s.phase)) implies
        (holds(t) and detached(t) and not(fencedRead(t)) and recipient(s,t)==""),
      t.writes>=s.writes and t.writes<=2,
      (s.spent and not(t.spent)) implies (e=="restore" and t.phase=="queued" and not(holds(s))),
      (t.writes!=s.writes) implies (e=="send" and s.phase=="armed" and s.runtime=="idle" and
        s.actor=="same" and not(s.spent) and t.spent and t.writes==s.writes+1),
      (not(holds(s)) and holds(t)) implies (s.phase=="checking" and s.runtime=="idle" and e=="writeAhead"),
      (s.filtered and not(retired)) implies t.filtered,
      (s.runtime=="blocked" and not(retired) and e!="idle") implies t.runtime=="blocked",
      (holds(t) or t.phase=="checking") implies t.runtime!="control",
      foreground(t) implies (not(queued.contains(t.phase) or snapshot(t)) and t.phase!="armed"),
      (foreground(s) and not(retired)) implies (s.writes==t.writes and (holds(s)==holds(t) or e=="writerExited")),
      (foreground(s) and not(foreground(t))) implies (retired or closes.contains(e) or subjectExit.contains(e)),
      (foreground(s) and (evidence.keys().contains(e) or callbacks.keys().contains(e))) implies t==s,
      (mayOpen.contains(e) and queued.contains(s.phase) and s.runtime!="control") implies
        (foreground(t) and not(queued.contains(t.phase) or holds(t))),
      (s.opened and holds(t)) implies (t.opened and not(snapshot(t))),
      (holds(s) and mayOpen.contains(e)) implies (t.opened and foreground(t)),
      (e=="closedSame" and foreground(s)) implies (not(queued.contains(t.phase)) and s.writes==t.writes),
      (holds(s) and (controls.contains(e) or e=="keep" or e=="restore")) implies t==s,
      (holds(s) and not(holds(t))) implies ((retired and s.phase=="armed") or
        Set("differentScope","otherAfterFence","beforeAfterFence","writerExited","appliedAfterFence").contains(e)),
      (e=="writerExited" and submitted.contains(s.phase)) implies
        (discharged(t) and not(holds(t)) and t.window==s.window and choice(t)=="" and recipient(s,t)==""),
      (s.runtime!="afterOrder" and t.runtime=="afterOrder") implies
        (s.runtime=="idle" and submitted.contains(s.phase) and not(foreground(s)) and
          ((e=="terminal" and s.spent) or e=="soleBarrier" or (s.phase!="unknown" and Set("queueBarrier","featureDisabled").contains(e)))),
      (e=="terminal") implies (t.phase==s.phase and holds(t)==holds(s) and t.writes==s.writes),
      barriers.keys().contains(e) implies (holds(s)==holds(t) and s.writes==t.writes and s.phase==t.phase),
      (fencedRead(s) and Set("block","routeChange","restart","handoff","opened").contains(e)) implies not(fencedRead(t)),
      (fencedRead(s) and (subjectExit.contains(e) or e=="pairReplacement" or
        (requesterExit.contains(e) and not(detached(s))))) implies (holds(t) and not(fencedRead(t))),
      (receipts.contains(s.phase) and holds(t) and e!="rejected") implies t.phase==s.phase,
      (submitted.contains(s.phase) and not(holds(t))) implies (e=="writerExited" or fencedRead(s)),
      (holds(s) and holds(t) and detached(s)) implies (detached(t) and choice(t)=="" and t.writes==s.writes),
      (detached(s) and not(holds(t))) implies (choice(t)=="" and recipient(s,t)==""),

      (s.actor=="nextPair") implies (recipient(s,t)=="" and not(snapshot(s))),
      (holds(s) and t.phase=="pending") implies (s.actor=="nextPair" and e=="beforeAfterFence" and recipient(s,t)==""),
      (originalRecipient(s) and holds(s) and not(holds(t)) and not(discharged(t)) and active(t)) implies recipient(s,t)=="current",
      (subjectExit.contains(e) or retired or e=="sessionChange" or not(active(s))) implies choice(t)=="",
      (requesterExit.contains(e) and holds(s)) implies (holds(t) and detached(t)),
      (queued.contains(s.phase) and (requesterExit.contains(e) or e=="requesterClear" or e=="pairReplacement")) implies
        t.phase==(if (s.error=="") "pending" else "failed"),
      (s.phase=="failed" and t.phase!="failed") implies
        (retired or subjectExit.contains(e) or Set("keep","verified","newChange").contains(e) or (e=="restore" and retry.contains(s.error))),
      (s.phase=="failed" and t.phase=="queued") implies t.error==s.error,
      (s.phase=="pending" and t.phase!=s.phase) implies
        (retired or subjectExit.contains(e) or mayOpen.contains(e) or Set("keep","restore","newChange").contains(e)),
      (submitted.contains(s.phase) and interrupts.contains(e)) implies
        (t.phase==(if (receipts.contains(s.phase)) s.phase else "unknown") and t.writes==s.writes),
      (holds(s) and s.opened) implies t.phase!="restored",
      Set("queuedAck","rejected").contains(e) implies (holds(t)==holds(s) and s.writes==t.writes and t.runtime==s.runtime and
        (if (s.spent and submitted.contains(s.phase)) t.phase==(if (e=="rejected" or s.phase=="rejected") "rejected" else "enqueued") else t==s)),
      (e=="alreadyOriginal" and s.phase=="checking") implies
        (t.phase=="restored" and t.writes==s.writes and not(holds(t))),
      (queued.contains(s.phase) and s.error!="" and mayOpen.contains(e) and s.runtime!="control") implies
        (t.phase=="failed" and t.error==s.error),
      (queued.contains(s.phase) and e=="pairClear") implies t==s,
      Set("staleChoice","staleWriteAhead","oldOriginal","oldFailure","oldPolicyChanged","oldBroker","oldRoute",
        "oldRequester","staleRead","earlyRead","unchangedOffset","confirmClosed","wrongWriter",
        "wrongSession","oldReceipt","noAppend","moved","elapsed","poll","exhausted",
        "applied","unchanged","different","openSnapshot","neverStarted","probeGenerationOnly",
        "staleBarrier","unsupported").contains(e) implies t==s,
    }
  }


  pure def progress(s:Work):bool = {
    val ready = advance(advance(advance(s,"restart"),"idle"),"closed")
    val exited = advance(ready,"writerExited")
    val drained = advance(ready,"queueBarrier")
    all {
      (s.phase=="failed") implies advance(ready,"keep").phase=="kept",
      (s.phase=="queued" and s.runtime=="idle") implies advance(advance(advance(s,"check"),"writeAhead"),"send").writes==s.writes+1,
      holds(s) implies (holds(advance(ready,"unchangedOffset")) and holds(advance(ready,"applied")) and
        not(holds(exited)) and choice(exited)=="" and advance(exited,"runtimeRestart").runtime=="control"),

      (s.phase=="submitted") implies not(holds(advance(advance(s,"queueBarrier"),"appliedAfterFence"))),
      receipts.contains(s.phase) implies (drained.runtime=="afterOrder" and
        not(holds(advance(drained,"appliedAfterFence"))) and not(holds(advance(drained,"beforeAfterFence")))),
      (holds(s) and not(receipts.contains(s.phase))) implies (drained==ready and holds(advance(drained,"appliedAfterFence"))),
      (holds(s) and detached(s)) implies not(snapshot(ready)),
    }
  }

  pure val explore = Set("restore","keep","check","send","otherLeaves","requesterClear","pairReplacement",
    "release","readopt","sessionChange","block","idle","routeChange","writerExited","newChange","runtimeRestart","verified",
    "subjectLeaves","requesterLeaves","lost","queuedAck","queueBarrier","soleBarrier","opened","untracked","closed","closedSame",
    "policy_unverified","policy_not_representable","permission_order_unsupported","policyChanged","alreadyOriginal","writeAhead",
    "terminal","rejected","beforeAfterFence","otherAfterFence","differentScope","appliedAfterFence")
  pure def successors(xs:Set[Work]):Set[Work] = xs.map(s=>explore.map(e=>advance(s,e))).flatten()
  pure def search(xs:Set[Work],fringe:Set[Work]):(Set[Work],Set[Work]) = {
    val fresh = successors(fringe).exclude(xs)
    (xs.union(fresh),fresh)
  }
  pure val reachable = 1.to(24).fold((Set(initial),Set(initial)),(x,_)=>search(x._1,x._2))._1

  type View = {choice:str,error:str,held:bool,detached:bool,writes:int,control:bool,filtered:bool,
    window:bool,snapshot:bool,resultTo:str}
  pure def view(s:Work,t:Work,e:str):View = {choice:choice(t),error:if (detached(t)) "" else t.error,held:holds(t),
    detached:detached(t),writes:t.writes,control:t.runtime=="control",filtered:t.filtered,window:foreground(t),
    snapshot:e=="openSnapshot" and snapshot(s),resultTo:recipient(s,t)}
  var work:Work
  var state:View
  var event:str
  action init = all {work'=initial,state'=view(initial,initial,"init"),event'="init"}
  action take(e:str):bool = all {work'=advance(work,e),state'=view(work,advance(work,e),e),event'=e}
  action step = { nondet e=events.oneOf() take(e) }
  run closureTest = init.expect(explore.subseteq(events) and
    reachable.forall(s=>progress(s) and events.forall(e=>{
      val t = advance(s,e)
      reachable.contains(t) and legal(s,e,t)
    })) and
    reachable.exists(s=>s.phase=="restored" and s.writes==2) and
    reachable.exists(s=>s.phase=="unknown" and detached(s) and s.writes==0) and
    reachable.exists(s=>s.phase=="enqueued" and s.opened and s.runtime=="afterOrder") and
    reachable.exists(s=>s.phase=="armed" and s.filtered) and
    reachable.exists(s=>s.phase=="failed" and s.error=="restore_attribution_unconfirmed"))
  run grantTest = init.expect(Set(0,1).forall(b=>Set(0,1).forall(x=>Set(0,1).forall(m=>Set(0,1).forall(r=>
    Set(0,1).forall(a=>Set(0,1).forall(g=>{
      val s = { ...initial,phase:"checking",filtered:true }
      val grant = {broker:b,session:x,subject:m,requester:r,authorization:a,route:g}
      val t = preflight(s,grant,"writeAhead")
      (holds(t)==(b+x+m+r+a+g==6)) and t.filtered and t.writes==0 and
        (b+x+m+r+a+g<6 implies beforeErrors.union(Set("alreadyOriginal","policyChanged")).forall(e=>preflight(s,grant,e)==s))
    })))))))

  run failureTest = init.expect(failures.forall(code=>{
    val s = { ...initial, phase:"failed",error:code }
    val t = advance(advance(advance(s,"restart"),"elapsed"),"keep")
    t.phase=="kept" and t.writes==0 and t.error=="" and events.forall(e=>legal(s,e,advance(s,e)))
  }))
  run proofTest = init.expect(Set("current","priorAttempt","priorSession","priorRoute","priorOrder").forall(k=>
    Set("receipt","history","fenced","snapshot").forall(source=>Set("advanced","unchanged","moved").forall(h=>
      Set("same","rotated","nextPair","detached").forall(a=>Set("idle","blocked","afterOrder").forall(r=>Set("","tracked").forall(w=>{
        val s = { ...initial,phase:"unknown",actor:a,runtime:r,window:w,opened:w!="",spent:true,writes:1 }
        val p = { ...exact, key:k,source:source,history:h }
        val t = reconcile(s,p)
        val proven = w=="" and h!="unchanged" and source=="fenced" and r=="afterOrder"
        all {
          not(holds(t)) == (k=="current" and proven),
          t.writes==1,
          (a=="detached") implies (choice(t)=="" and recipient(s,t)==""),
          (a=="nextPair") implies recipient(s,t)=="",
          (t.phase=="restored") implies (k=="current" and h!="moved"),
        }
      })))))))
  run barrierTest = init.expect(Set("current","priorAttempt","priorSession","priorRoute").forall(k=>
    Set("writer","sole","probe").forall(origin=>Set("targetUnavailable",disabled,"-32600","applied","timeout").forall(reply=>
      Set("armed","submitted","enqueued","rejected","unknown").forall(p=>{
        val s = { ...initial,phase:p,spent:p!="armed",writes:if (p=="armed") 0 else 1 }
        val t = barrier(s,{key:k,transport:origin,reply:reply})
        val ordered = origin=="sole" or (origin=="writer" and Set("submitted","enqueued","rejected").contains(p))
        val exactResult = k=="current" and (reply=="targetUnavailable" or reply==disabled)
        holds(t) and t.writes==s.writes and
          (t.runtime=="afterOrder")== (p!="armed" and ordered and exactResult)
      })))))
  run preflightReplayTest = init.then(take("restore")).then(take("check")).then(take("policy_unverified"))
    .then(take("restore")).then(take("check")).then(take("opened")).then(take("closedSame"))
    .then(take("writeAhead")).then(take("send")).expect(state.choice=="failed" and state.error=="policy_unverified")
    .then(take("restore")).then(take("check")).then(take("alreadyOriginal"))
    .expect(state.choice=="restored" and not(state.held) and state.writes==0)
  run versionReplayTest = init.then(take("restore")).then(take("check")).then(take("permission_order_unsupported"))
    .then(take("restart")).then(take("restore")).then(take("check"))
    .expect(state.choice=="failed" and state.error=="permission_order_unsupported" and not(state.held) and state.writes==0)
    .then(take("keep")).expect(state.choice=="kept")
  run newPairReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("pairReplacement")).then(take("queueBarrier")).then(take("beforeAfterFence"))
    .expect(state.choice=="pending" and state.error=="" and state.resultTo=="" and state.writes==1)
    .then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("queueBarrier")).then(take("appliedAfterFence"))
    .expect(state.choice=="restored" and state.resultTo=="current" and state.writes==2)
  run newPairSuccessReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("queuedAck")).then(take("queueBarrier")).then(take("pairReplacement")).then(take("appliedAfterFence"))
    .expect(state.held and state.resultTo=="").then(take("restart")).then(take("openSnapshot")).expect(not(state.snapshot))
    .then(take("queueBarrier")).then(take("appliedAfterFence"))
    .expect(state.choice=="restored" and state.resultTo=="" and state.writes==1)
  run newPairMismatchReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("pairReplacement")).then(take("pairClear")).then(take("queueBarrier")).then(take("otherAfterFence"))
    .expect(state.choice=="failed" and state.error=="restore_mismatch" and state.resultTo=="" and state.writes==1)
  run newPairRejectedReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("rejected")).then(take("queueBarrier")).then(take("pairReplacement")).then(take("beforeAfterFence"))
    .expect(state.held).then(take("handoff")).then(take("queueBarrier")).then(take("beforeAfterFence"))
    .expect(state.choice=="failed" and state.error=="native_error" and state.resultTo=="" and state.writes==1)
  run rotatedPairReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("queueBarrier")).then(take("pairClear")).then(take("appliedAfterFence"))
    .expect(state.choice=="restored" and state.resultTo=="current" and state.writes==1)
  run rotatedNotAppliedReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("requesterClear")).then(take("queueBarrier")).then(take("beforeAfterFence"))
    .expect(state.choice=="failed" and state.error=="restore_not_applied" and state.resultTo=="current" and state.writes==1)
  run absentMemberReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("subjectLeaves")).then(take("openSnapshot")).expect(state.held and state.detached and not(state.snapshot))
    .then(take("queueBarrier")).then(take("appliedAfterFence"))
    .expect(not(state.held) and state.resultTo=="" and state.choice=="" and state.writes==1)
  run leaveAfterOrderReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("queueBarrier")).then(take("subjectLeaves")).then(take("appliedAfterFence"))
    .expect(state.held and state.detached).then(take("queueBarrier")).then(take("appliedAfterFence"))
    .expect(not(state.held) and state.resultTo=="" and state.writes==1)
  run requesterAfterOrderReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("queuedAck")).then(take("queueBarrier")).then(take("requesterLeaves")).then(take("otherAfterFence"))
    .expect(state.held and state.detached).then(take("restart")).then(take("queueBarrier")).then(take("otherAfterFence"))
    .expect(not(state.held) and state.resultTo=="" and state.writes==1)
  run queueReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("queuedAck")).then(take("applied")).then(take("openSnapshot")).expect(state.held and state.snapshot)
    .then(take("opened")).then(take("closed")).then(take("handoff")).then(take("queueBarrier"))
    .then(take("staleRead")).then(take("unchangedOffset")).then(take("earlyRead")).expect(state.held).then(take("appliedAfterFence"))
    .expect(not(state.held) and state.writes==1 and state.error=="restore_attribution_unconfirmed")
  run orderedReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("queuedAck")).then(take("restart")).then(take("unsupported")).then(take("appliedAfterFence"))
    .then(take("queueBarrier")).then(take("routeChange")).then(take("appliedAfterFence")).expect(state.held)
    .then(take("featureDisabled")).then(take("appliedAfterFence"))
    .expect(not(state.held) and state.writes==1 and state.choice=="restored")
  run soleWriterReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead"))
    .then(take("restart")).then(take("exhausted")).then(take("openSnapshot")).expect(state.snapshot)
    .then(take("probeGenerationOnly")).then(take("queueBarrier")).then(take("beforeAfterFence")).expect(state.held)
    .then(take("soleBarrier")).then(take("beforeAfterFence")).then(take("opened")).then(take("closedSame"))
    .expect(not(state.held) and state.writes==0 and state.error=="restore_not_applied")
  run orderedDetachReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("lost")).then(take("queuedAck")).then(take("requesterRejoins")).then(take("handoff"))
    .then(take("openSnapshot")).expect(not(state.snapshot) and state.held)
    .then(take("queueBarrier")).then(take("beforeAfterFence"))
    .expect(not(state.held) and state.writes==1 and state.choice=="" and state.resultTo=="")
  run interruptedReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead"))
    .then(take("restart")).then(take("send")).then(take("restore")).then(take("noAppend")).then(take("subjectRejoins"))
    .then(take("openSnapshot")).then(take("unchangedOffset")).expect(state.held and not(state.snapshot))
    .then(take("writerExited")).expect(not(state.held) and state.writes==0 and state.choice=="")
  run detachedReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("lost")).then(take("requesterLeaves")).then(take("restart")).then(take("requesterRejoins"))
    .then(take("moved")).then(take("staleRead")).then(take("block")).then(take("wrongWriter")).expect(state.held)
    .then(take("writerExited")).expect(not(state.held) and state.writes==1 and state.choice=="")
  run promotionReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("promote")).then(take("handoff")).then(take("restore")).then(take("wrongSession")).then(take("terminal"))
    .then(take("appliedAfterFence"))
    .expect(not(state.held) and state.choice=="" and state.resultTo=="")
  run retryReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("queuedAck")).then(take("handoff")).then(take("unchanged")).then(take("restore")).then(take("check"))
    .then(take("writeAhead")).then(take("send")).then(take("applied")).then(take("openSnapshot"))
    .expect(state.held and state.writes==1).then(take("queueBarrier")).then(take("beforeAfterFence"))
    .then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send")).then(take("oldReceipt"))
    .then(take("terminal")).then(take("appliedAfterFence")).expect(state.choice=="restored" and state.writes==2)
  run blockedReplayTest = init.then(take("hookRefresh")).then(take("restore")).then(take("check")).then(take("writeAhead"))
    .then(take("idle")).then(take("check")).then(take("writeAhead")).then(take("send")).then(take("lost"))
    .then(take("elapsed")).then(take("runtimeRestart")).then(take("hookRefresh")).then(take("identityMigration"))
    .then(take("duplicateRetirement")).then(take("profileChange")).then(take("keep")).then(take("different"))
    .then(take("writerExited")).then(take("otherAfterFence")).then(take("keep"))
    .then(take("runtimeRestart")).expect(state.control and state.choice=="")
  run revokedReplayTest = init.then(take("restore")).then(take("check")).then(take("requesterRejoins"))
    .then(take("restore")).then(take("check")).then(take("staleWriteAhead")).then(take("oldOriginal"))
    .then(take("oldFailure")).then(take("oldPolicyChanged")).then(take("otherLeaves"))
    .then(take("writeAhead")).then(take("send")).then(take("requesterClear")).then(take("terminal")).then(take("appliedAfterFence"))
    .expect(state.writes==1 and state.filtered and state.resultTo=="current")
  run routeReplayTest = init.then(take("restore")).then(take("check")).then(take("routeChange"))
    .then(take("pairClear")).then(take("handoff")).then(take("check")).then(take("oldBroker"))
    .then(take("oldRoute")).then(take("keep")).then(take("writeAhead")).then(take("send"))
    .expect(state.writes==0 and state.choice=="kept")
  run attributionReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("lost")).then(take("elapsed")).then(take("opened")).then(take("queuedAck")).then(take("openSnapshot"))
    .expect(not(state.snapshot) and state.window).then(take("applied")).then(take("restart")).then(take("terminal"))
    .expect(state.held and state.window).then(take("closed")).then(take("applied"))
    .then(take("queueBarrier")).then(take("appliedAfterFence"))
    .expect(state.error=="restore_attribution_unconfirmed").then(take("keep"))
  run untrackedReplayTest = init.then(take("restore")).then(take("check")).then(take("untracked"))
    .then(take("writeAhead")).then(take("handoff")).then(take("closed")).then(take("check")).then(take("send"))
    .expect(not(state.held) and state.writes==0)
  run uncertainReplayTest = init.then(take("restore")).then(take("claimUncertain")).then(take("check"))
    .then(take("closedSame")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .expect(state.choice=="pending" and state.writes==0).then(take("restore")).then(take("neverStarted"))
    .then(take("check")).then(take("writeAhead")).then(take("send")).then(take("terminal")).then(take("appliedAfterFence"))
    .expect(state.choice=="restored" and state.writes==1)
  run rejectionReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("rejected")).then(take("beforeAfterFence")).expect(state.held)
    .then(take("queueBarrier")).then(take("beforeAfterFence")).expect(state.error=="native_error")
    .then(take("restart")).then(take("elapsed")).then(take("keep")).expect(state.choice=="kept")
  run releaseReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("lost")).then(take("release")).then(take("readopt")).then(take("restart")).then(take("terminal"))
    .then(take("release")).then(take("runtimeRestart")).expect(state.held and not(state.control))
    .then(take("appliedAfterFence")).expect(state.choice=="restored").then(take("release")).then(take("readopt"))
    .then(take("restore")).expect(state.choice=="" and not(state.held) and state.writes==1)
  run unsentTransferReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead"))
    .then(take("release")).then(take("send")).then(take("readopt"))
    .expect(state.choice=="" and state.writes==0 and not(state.held))
  run queuedTransferReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("queuedAck")).then(take("opened")).then(take("release")).expect(state.window and state.held)
    .then(take("closed")).then(take("queueBarrier")).then(take("release")).then(take("hookRefresh"))
    .then(take("staleRead")).expect(state.held and not(state.control)).then(take("appliedAfterFence"))
    .expect(not(state.held) and state.error=="restore_attribution_unconfirmed").then(take("release"))
  run unknownTransferReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead"))
    .then(take("restart")).then(take("release")).then(take("sessionChange")).then(take("wrongSession"))
    .then(take("readopt")).then(take("confirmClosed")).then(take("release")).expect(state.held and state.detached)
    .then(take("writerExited")).expect(not(state.held) and state.choice=="" and state.resultTo=="")
  run writerExitReplayTest = init.then(take("restore")).then(take("check")).then(take("writeAhead")).then(take("send"))
    .then(take("queuedAck")).then(take("opened")).then(take("queueBarrier")).then(take("appliedAfterFence"))
    .then(take("confirmClosed")).expect(state.held and state.window).then(take("writerExited"))
    .then(take("runtimeRestart")).expect(not(state.held or state.control) and state.window and state.choice=="")
    .then(take("closed")).then(take("runtimeRestart")).expect(state.control and state.choice=="")
}
