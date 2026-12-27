

module detachedWindow {
  type Window = {phase:str,age:int,quiet:int,request:str,pending:bool,failedNotice:bool}
  pure val initial = {phase:"waiting",age:0,quiet:-1,request:"none",pending:false,failedNotice:false}
  pure val issued = Set("short","long")

  pure val changes = Set("writer","registered","changedSet","ownerChanged","fileChanged")
  pure val acquired = Set("joined","conflict","switched","oldConflict","relinquished")
  pure val watches = Set("checking","checkingShort")
  pure val resets = Set("restart","gap","unreadable","staleSample","rollback")
  pure val samples = Set("poll","almost","tick")
  pure val offers = Set("refuseFast","refuseSlow","cliFast","cliSlow")

  pure val confirmations = Set("confirm","aiConfirm")
  pure val inert = Set("priorAssertion","wrongToken","wrongSession","wrongActor","wrongOperation","wrongLease","oldToken","missingToken",
    "clockJump","unknownExit","stop","autoJoin","transfer","resumePermit","claimHandoff","restoreBaseline","closeHistory")

  pure val events = changes.union(resets).union(samples).union(offers).union(inert).union(confirmations)
    .union(Set("five","hour","stricter","pending","settled","identityRestored","moved","relinquish","foreignExit","restorePair","retirementQueued","candidate","rollbackMember","rollbackGone","rollbackDetached","notify","acquire","switch","exit"))
  pure val member = { ...initial,phase:"member" }
  pure def checking(s:Window):bool = watches.contains(s.phase)
  pure def ready(s:Window):bool = s.phase=="clear"
  pure def held(s:Window):bool = s.phase!="exited"

  pure def registrationFence(s:Window):bool = held(s) and s.phase!="relinquished"
  pure def conflict(s:Window):bool = Set("conflict","oldConflict").contains(s.phase)
  pure def canOffer(s:Window,e:str):bool =
    s.phase=="waiting" and not(s.pending) and offers.contains(e) and
    s.age>=(if (Set("refuseFast","cliFast").contains(e)) 300000 else 3600000)
  pure def notify(s:Window):bool = s.request=="retry"
  pure def elapsed(q:int,e:str):int =
    if (q<0) 0 else if (e=="poll") q+30000
    else if (q==90000 and e=="almost") 119999 else if (q==119999 and e=="tick") 120000 else q

  pure def outcome(s:Window,result:str):str =
    if (Set("watch","retry").contains(s.request)) result else s.request
  pure def move(s:Window,e:str):Window = {
    if (e=="moved" or (e=="notify" and notify(s))) s.with("request","none")
    else if (not(held(s))) s
    else if (s.phase=="member")
      if (e=="candidate") s.with("phase","provisional")
      else if (e=="rollbackDetached") initial
      else s
    else if (s.phase=="provisional")
      if (e=="rollbackMember" or e=="rollbackGone") member
      else if (e=="rollbackDetached") initial
      else s
    else if (e=="exit") { ...initial,phase:"exited",request:outcome(s,"retry") }

    else if (not(registrationFence(s))) s
    else if (acquired.contains(s.phase))
      if (e=="relinquish") s.with("phase","relinquished")
      else if (e=="switch" and s.phase=="joined") s.with("phase","switched")
      else if (e=="foreignExit" and conflict(s)) s.with("phase",if (s.phase=="conflict") "joined" else "switched")
      else if (e=="registered" or e=="writer")
        s.with("phase",if (Set("switched","oldConflict").contains(s.phase)) "oldConflict" else "conflict")
      else s

    else if (e=="pending") { ...s,phase:if (s.phase=="identityLost") "identityLost" else "waiting",
      quiet:-1,pending:true,request:outcome(s,"failed") }
    else if (e=="settled") s.with("pending",false)
    else if (s.phase=="identityLost")
      if (e=="identityRestored") s.with("phase","waiting") else s
    else if (changes.contains(e))
      { ...initial,phase:if (e=="ownerChanged") "identityLost" else "waiting",pending:s.pending,request:outcome(s,"failed") }
    else if (ready(s) and Set("acquire","switch","restorePair").contains(e))
      { ...initial,phase:if (e=="switch") "switched" else "joined" }
    else if (canOffer(s,e))
      { ...s,phase:if (s.age==3600000) "long" else "short",
        request:if (Set("cliFast","cliSlow").contains(e)) "none" else "watch" }
    else if (e=="stricter" and (Set("short","checkingShort").contains(s.phase) or (ready(s) and s.age<3600000)))
      { ...initial,age:s.age,request:outcome(s,"failed") }
    else if (issued.contains(s.phase) and confirmations.contains(e))
      s.with("phase",if (s.phase=="short") "checkingShort" else "checking")
    else if (s.phase=="waiting" and e=="five" and s.age==0) s.with("age",300000)
    else if (s.phase=="waiting" and e=="hour") s.with("age",3600000)

    else if (ready(s) and resets.contains(e))
      { ...s,phase:if (s.age<3600000) "checkingShort" else "checking",request:if (s.request=="retry") "watch" else "none" }
    else if (not(checking(s))) s
    else if (resets.contains(e)) s.with("quiet",-1)
    else if (not(samples.contains(e))) s
    else if (elapsed(s.quiet,e)<120000) s.with("quiet",elapsed(s.quiet,e))
    else { ...initial,phase:"clear",age:s.age,request:outcome(s,"retry") }
  }

  pure def advance(s:Window,e:str):Window = {
    val t=move(s,e)
    val failure=t.request=="failed"
    { ...t,request:if (failure) "none" else t.request,
      failedNotice:failure or (s.failedNotice and not(Set("moved","notify").contains(e))) }
  }
  pure def safe(s:Window,e:str):bool = {
    val t=advance(s,e)
    if (Set("member","provisional").contains(s.phase)) all {
      not(ready(t) or issued.contains(t.phase) or checking(t)),
      t.request=="none" and t.quiet<0,
      (t.phase=="waiting") == (e=="rollbackDetached"),
      (s.phase=="provisional" and Set("rollbackMember","rollbackGone").contains(e)) implies t==member,
    } else all {
      (held(s) and not(held(t))) == (held(s) and e=="exit"),
      (issued.contains(t.phase) and not(issued.contains(s.phase))) == canOffer(s,e),
      (t.phase=="short") implies t.age>=300000,
      (t.phase=="long") implies t.age>=3600000,
      (checking(t) and not(checking(s))) ==
        ((issued.contains(s.phase) and confirmations.contains(e)) or (ready(s) and resets.contains(e))),
      (t.quiet>=0) implies (checking(t) and t.quiet<120000),
      (ready(t) and not(ready(s))) ==
        (checking(s) and samples.contains(e) and elapsed(s.quiet,e)>=120000),
      (acquired.contains(t.phase) and not(acquired.contains(s.phase))) ==
        (ready(s) and Set("acquire","restorePair","switch").contains(e)),
      (ready(s) and resets.contains(e)) implies (checking(t) and not(notify(t))),
      (ready(s) and s.age<3600000 and e=="stricter") implies t.phase=="waiting",
      (not(registrationFence(t)) and held(t)) implies (t.phase=="relinquished" and acquired.contains(s.phase)),
      (e=="foreignExit" and conflict(s)) implies (not(conflict(t)) and registrationFence(t)),
      (changes.contains(e) and held(s) and not(acquired.contains(s.phase))) implies
        (not(ready(t) or issued.contains(t.phase) or checking(t)) and t.quiet<0 and t.age==0),
      (e=="pending" and held(s) and not(acquired.contains(s.phase))) implies t.pending,
      (s.pending and not(Set("settled","exit").contains(e))) implies t.pending,
      t.pending implies Set("waiting","identityLost").contains(t.phase),
      (e=="retirementQueued") implies t==s,
      (s.phase=="identityLost" and not(Set("identityRestored","exit").contains(e))) implies t.phase=="identityLost",
      (e=="stricter" and Set("short","checkingShort").contains(s.phase)) implies t.phase=="waiting",
      (s.phase=="joined" and Set("writer","registered").contains(e)) implies t.phase=="conflict",
      (s.phase=="switched" and Set("writer","registered").contains(e)) implies t.phase=="oldConflict",
      (acquired.contains(s.phase) and e!="exit") implies acquired.contains(t.phase),
      resets.contains(e) implies t.quiet<0,
      (e=="moved" or e=="notify" and notify(s)) implies t.request=="none",
      (t.request=="retry") implies (Set("watch","retry").contains(s.request) and (ready(t) or not(held(t)))),
      (s.request=="none" and not(canOffer(s,e))) implies t.request=="none",
      (s.failedNotice and not(Set("moved","notify").contains(e))) implies t.failedNotice,
      (e=="moved" or e=="notify") implies not(t.failedNotice),
      (s.request=="watch" and (e=="pending" or changes.contains(e))) implies t.failedNotice,
      inert.contains(e) implies t==s,
    }
  }

  pure def extend(xs:Set[Window]):Set[Window] = xs.union(xs.map(s=>events.map(e=>advance(s,e))).flatten())
  pure val reachable = 1.to(14).fold(Set(initial,member),(xs,_)=>extend(xs))
  var event:str
  var state:Window
  action init = all { state'=initial,event'="init" }
  action take(e:str):bool = all { event'=e,state'=advance(state,e) }
  action step = { nondet e=events.oneOf() take(e) }
  action quietWindow = take("poll").then(take("poll")).then(take("poll")).then(take("poll")).then(take("poll"))
  run closureTest = init.expect(extend(reachable)==reachable and reachable.forall(s=>
    events.forall(e=>safe(s,e)) and advance(s,"aiConfirm")==advance(s,"confirm") and
    ((checking(s)) implies ready(1.to(5).fold(s,(x,_)=>advance(x,"poll"))))))
  action inRoom = all { state'=member,event'="inRoom" }
  run refusalReplayTest = inRoom.then(take("priorAssertion")).then(take("candidate")).then(take("refuseFast"))
    .then(take("rollbackMember")).then(take("hour")).then(take("refuseSlow")).then(take("oldToken"))
    .then(take("candidate")).then(take("rollbackDetached")).then(take("oldToken")).then(take("hour"))
    .then(take("refuseSlow")).then(take("restart")).then(take("confirm")).then(take("confirm"))
    .then(quietWindow).then(take("restorePair")).then(take("resumePermit")).then(take("claimHandoff"))
    .then(take("restoreBaseline")).then(take("stop")).then(take("exit"))
  run oldLeaseReplayTest = init.then(take("priorAssertion")).then(take("refuseFast")).then(take("five"))
    .then(take("refuseSlow")).then(take("hour")).then(take("refuseSlow")).then(take("wrongToken")).then(take("confirm"))
    .then(take("confirm")).then(take("poll")).then(take("poll")).then(take("restart")).then(take("poll"))
    .then(take("poll")).then(take("poll")).then(take("poll")).then(take("almost")).then(take("acquire"))
    .then(take("tick")).then(take("notify")).then(take("notify")).then(take("autoJoin")).then(take("acquire"))
    .then(take("registered")).then(take("stop")).then(take("exit"))
  run exactSetReplayTest = init.then(take("five")).then(take("refuseFast")).then(take("changedSet"))
    .then(take("confirm")).then(take("five")).then(take("refuseFast")).then(take("stricter")).then(take("confirm"))
    .then(take("hour")).then(take("refuseSlow")).then(take("confirm")).then(take("poll")).then(take("writer"))
    .then(take("notify")).then(take("acquire")).then(take("unknownExit"))
  run cliReplayTest = init.then(take("five")).then(take("cliFast")).then(take("confirm")).then(quietWindow)
    .then(take("notify")).then(take("switch")).then(take("restart")).then(take("stop")).then(take("exit"))
  run gapReplayTest = init.then(take("five")).then(take("refuseFast")).then(take("confirm")).then(take("poll"))
    .then(take("gap")).then(take("poll")).then(take("unreadable")).then(take("poll")).then(take("rollback"))
    .then(take("moved")).then(quietWindow).then(take("notify")).then(take("registered")).then(take("acquire"))
  run pendingReplayTest = init.then(take("hour")).then(take("cliSlow")).then(take("confirm")).then(take("poll"))
    .then(take("pending")).then(take("refuseSlow")).then(take("wrongSession")).then(quietWindow)
    .then(take("settled")).then(take("cliSlow")).then(take("ownerChanged")).then(take("confirm"))
    .then(take("hour")).then(take("cliSlow")).then(take("identityRestored")).then(take("stop")).then(take("exit"))
  run permissionsReplayTest = init.then(take("hour")).then(take("refuseSlow")).then(take("missingToken"))
    .then(take("wrongLease")).then(take("wrongSession")).then(take("priorAssertion")).then(take("aiConfirm"))
    .then(quietWindow).then(take("wrongActor")).then(take("wrongOperation")).then(take("moved"))
    .then(take("notify")).then(take("switch")).then(take("claimHandoff")).then(take("restoreBaseline"))
    .then(take("resumePermit")).then(take("transfer")).then(take("closeHistory")).then(take("registered"))
    .then(take("restart")).then(take("stop")).then(take("exit"))
  run overlapReplayTest = init.then(take("pending")).then(take("ownerChanged")).then(take("identityRestored"))
    .then(take("hour")).then(take("refuseSlow")).then(take("confirm")).then(quietWindow).then(take("acquire"))
    .then(take("ownerChanged")).then(take("pending")).then(take("identityRestored")).then(take("hour"))
    .then(take("cliSlow")).then(take("settled")).then(take("retirementQueued")).then(take("cliSlow"))
    .then(take("confirm")).then(quietWindow).then(take("restorePair")).then(take("switch")).then(take("registered"))
    .then(take("foreignExit")).then(take("relinquish")).then(take("stop")).then(take("exit"))
  run staleReleaseReplayTest = init.then(take("five")).then(take("refuseFast")).then(take("confirm"))
    .then(quietWindow).then(take("restart")).then(take("notify")).then(take("acquire")).then(quietWindow)
    .then(take("staleSample")).then(take("switch")).then(quietWindow).then(take("stricter")).then(take("acquire"))
    .then(take("hour")).then(take("refuseSlow")).then(take("confirm")).then(quietWindow).then(take("acquire"))
    .then(take("registered")).then(take("foreignExit")).then(take("exit"))
  run durableResultReplayTest = init.then(take("hour")).then(take("refuseSlow")).then(take("confirm"))
    .then(take("pending")).then(take("settled")).then(take("cliSlow")).then(take("restart"))
    .then(take("notify")).then(take("notify")).then(take("confirm")).then(quietWindow)
    .then(take("autoJoin")).then(take("restorePair")).then(take("exit"))
  run secondOfferReplayTest = init.then(take("five")).then(take("cliFast")).then(take("confirm"))
    .then(take("stricter")).then(take("hour")).then(take("cliSlow")).then(take("oldToken"))
    .then(take("confirm")).then(take("fileChanged")).then(quietWindow).then(take("acquire")).then(take("exit"))
}
