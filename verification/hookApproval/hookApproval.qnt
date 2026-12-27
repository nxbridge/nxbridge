module hookApproval {


  type Ledger = {required:bool,pending:Set[int],marked:Set[int],dead:Set[int]}
  type Frame = {required:bool,pending:int,marked:int}
  pure val empty:Ledger = {required:false,pending:Set(),marked:Set(),dead:Set()}
  pure val original = Set(1,2)
  pure val allWindows = Set(1,2,3)
  pure def mask(ids:Set[int]):int = ids.fold(0,(n,k)=>n+(if (k==3) 4 else k))
  pure def frame(s:Ledger):Frame =
    {required:s.required,pending:mask(s.pending),marked:mask(s.marked)}

  pure def refresh(s:Ledger,gone:Set[int]):Ledger =
    {...s,dead:gone,pending:s.pending.exclude(gone),marked:s.marked.exclude(gone)}
  pure def observe(s:Ledger,candidates:Set[int],trust:str):Ledger = {
    val possible=s.pending.union(candidates).exclude(s.dead)
    if (trust=="required") {...s,required:true,pending:possible}
    else if (trust=="trusted" and s.required)
      {...s,required:false,pending:Set(),marked:s.marked.union(possible)}
    else s
  }
  pure def advance(s:Ledger,e:str):Ledger =
    if (e=="exit") refresh(s,Set(1))
    else if (e=="processUnknown" or e=="alive") refresh(s,Set())
    else if (e=="restart" or e=="failure" or e=="cancel") s.with("dead",Set())

    else if (e=="lateCancel" or e=="lateFailure") refresh(s,Set(1)).with("dead",Set())

    else if (e=="concurrent") {...s,required:true,pending:s.pending.union(original)}
    else if (e=="onlyExited") observe(s,Set(1),"required")
    else if (e=="approveAll") observe(s,allWindows,"trusted")
    else if (e=="reuse") observe(s,allWindows,"required")
    else if (e=="withoutCandidates") observe(s,Set(),"trusted")
    else observe(s,original,e)


  pure val sets = allWindows.powerset()
  pure val stable = sets.forall(p=>sets.forall(gone=>sets.forall(c=>{
    val before=refresh({...empty,required:true,pending:p},gone)
    val recorded=observe(before,c,"required")
    val approved=observe(recorded,c,"trusted")
    and {
      recorded.required,recorded.pending==p.union(c).exclude(gone),
      observe(refresh(recorded,gone),c,"required")==recorded,
      observe(recorded,c,"unknown")==recorded,
      approved.marked==p.union(c).exclude(gone),
      not(approved.required),approved.pending==Set(),
      observe(approved,c,"trusted")==approved
    }
  })))


  pure val reread = sets.forall(p=>sets.forall(gone=>sets.forall(m=>{
    val latest={...empty,required:true,pending:p,dead:gone,marked:m}
    val recorded=observe(latest,Set(),"required")
    val approved=observe(latest,Set(),"trusted")
    and {
      recorded.pending==p.exclude(gone),recorded.marked==m,
      approved.marked==m.union(p.exclude(gone)),not(approved.required)
    }
  })))

  var ledger:Ledger
  var event:str
  var state:Frame
  action save(e:str,s:Ledger):bool = all {ledger'=s,event'=e,state'=frame(s)}
  action init = save("init",empty)
  action stepEvent(e:str):bool = save(e,advance(ledger,e))
  run stableTest = init.expect(stable)
  run rereadTest = init.expect(reread)
  run newAtApprovalReplayTest = init.then(stepEvent("exit")).then(stepEvent("onlyExited"))
    .expect(state.required and state.pending==0).then(stepEvent("approveAll")).expect(state.marked==6)
  run concurrentReplayTest = init.then(stepEvent("exit")).then(stepEvent("concurrent"))
    .then(stepEvent("required")).then(stepEvent("concurrent"))
    .then(stepEvent("withoutCandidates")).expect(state.marked==2)
  run lateCancelReplayTest = init.then(stepEvent("required")).then(stepEvent("lateCancel"))
    .then(stepEvent("trusted")).expect(state.marked==3)
  run lateFailureReplayTest = init.then(stepEvent("required")).then(stepEvent("lateFailure"))
    .then(stepEvent("trusted")).expect(state.marked==3)
  run repeatedReplayTest = init.then(stepEvent("alive")).then(stepEvent("required")).then(stepEvent("exit"))
    .then(stepEvent("required")).then(stepEvent("required")).then(stepEvent("exit"))
    .then(stepEvent("trusted")).expect(state.marked==2)
  run reuseReplayTest = init.then(stepEvent("exit")).then(stepEvent("required")).then(stepEvent("reuse"))
    .then(stepEvent("withoutCandidates")).expect(state.marked==6)
  run uncertainReplayTest = init.then(stepEvent("exit")).then(stepEvent("processUnknown"))
    .then(stepEvent("required")).then(stepEvent("restart")).then(stepEvent("withoutCandidates")).expect(state.marked==3)
  run failureReplayTest = init.then(stepEvent("exit")).then(stepEvent("failure"))
    .then(stepEvent("required")).then(stepEvent("trusted")).expect(state.marked==3)
  run cancelReplayTest = init.then(stepEvent("exit")).then(stepEvent("cancel"))
    .then(stepEvent("required")).then(stepEvent("trusted")).expect(state.marked==3)
  run restartReplayTest = init.then(stepEvent("exit")).then(stepEvent("restart"))
    .then(stepEvent("required")).then(stepEvent("trusted")).expect(state.marked==3)
}
