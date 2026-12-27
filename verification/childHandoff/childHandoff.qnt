module childHandoff {


  type Handoff = {due:Set[str],used:int,safe:bool,spent:bool,slot:str,receipt:str}
  type Frame = {due:int,used:int,safe:bool,spent:bool,publicPending:bool,open:bool,linked:bool,receiptHold:bool}
  pure val initial:Handoff = {due:Set("A","B"),used:0,safe:true,spent:false,slot:"free",receipt:"none"}
  pure def frame(s:Handoff):Frame =
    {due:s.due.size(),used:s.used,safe:s.safe,spent:s.spent,publicPending:s.slot!="free",
      open:s.receipt!="none",linked:s.receipt=="turn",receiptHold:s.slot!="free" or s.receipt!="none"}
  pure def closed(s:Handoff):Handoff =
    { ...s,receipt:"none",slot:if (s.slot=="B") "free" else s.slot }


  pure def stepOf(s:Handoff,e:str):Handoff =
    if (e=="start" and s.receipt=="queue") s.with("receipt","turn")
    else if (e=="stop" and s.receipt=="turn" or e=="discard" and s.receipt=="queue") closed(s)
    else if (s.due==Set()) s
    else if (e=="exhaust" and s.used==3) { ...s,due:Set(),spent:true }
    else if (s.used==3) s
    else if (e=="reject") { ...s,used:s.used+1,slot:if (s.safe) "free" else "uncertain" }
    else if (e=="prepareLoss") { ...s,used:s.used+1,safe:false,slot:"uncertain" }
    else if (Set("queue","lostSave","native","unknown").contains(e) and s.due.contains("B")) {
      val rest=s.due.exclude(Set("B"))
      { ...s,due:rest,used:if (rest==Set()) 0 else s.used+1,slot:"B",
        receipt:if (e=="native") "turn" else "queue" }
    }
    else s

  var current:Handoff
  var event:str
  var state:Frame

  action begin(e:str,items:Set[str]):bool = {
    val s=initial.with("due",items)
    all {current'=s,event'=e,state'=frame(s)}
  }
  action init = begin("init",initial.due)
  action applyEvent(e:str):bool = {
    val result=stepOf(current,e)
    all {current'=result,event'=e,state'=frame(result)}
  }
  run receiptTest = init.expect(0.to(2).forall(n=>{
    val before=1.to(n).fold(initial,(s,_)=>stepOf(s,"reject"))
    Set("queue","unknown","lostSave","native").forall(e=>{
      val b=stepOf(before,e)
      val linked=stepOf(b,"start")
      val result=stepOf(b,if (n==2) "exhaust" else "reject")
      and {
        b.safe,b.used==n+1,b.due==Set("A"),b.slot=="B",
        stepOf(linked,"discard")==linked,stepOf(linked,"stop").slot=="free",
        Set("later","foreign","restart","quiesce").forall(act=>stepOf(b,act)==b),
        frame(result).open,frame(result).receiptHold,frame(stepOf(result,"start")).linked,
        stepOf(stepOf(result,"start"),"stop").receipt=="none",
        n==2 or not(stepOf(b,"prepareLoss").safe),
      }
    })
  }))
  run legacyReplayTest = begin("upgrade",Set("A")).then(applyEvent("restart"))
    .then(applyEvent("reject")).expect(state.used==1 and state.due==1)
  run queuedReplayTest = begin("single",Set("B")).then(applyEvent("queue"))
    .then(applyEvent("quiesce")).then(applyEvent("later")).then(applyEvent("start"))
    .then(applyEvent("foreign")).then(applyEvent("stop")).expect(not(state.open or state.publicPending))
  run unknownReplayTest = begin("single",Set("B")).then(applyEvent("unknown"))
    .then(applyEvent("later")).then(applyEvent("restart")).then(applyEvent("discard"))
    .expect(not(state.open or state.publicPending))
  run exhaustReplayTest = init.then(applyEvent("reject")).then(applyEvent("reject"))
    .then(applyEvent("queue")).then(applyEvent("exhaust")).then(applyEvent("restart"))
    .expect(state.safe and state.spent and state.open and state.publicPending)
    .then(applyEvent("start")).then(applyEvent("stop")).expect(not(state.publicPending))
  run lostSaveReplayTest = init.then(applyEvent("reject")).then(applyEvent("reject"))
    .then(applyEvent("lostSave")).then(applyEvent("exhaust")).then(applyEvent("discard"))
    .expect(state.safe and state.spent and not(state.open or state.publicPending))
  run closedReplayTest = init.then(applyEvent("reject")).then(applyEvent("reject"))
    .then(applyEvent("queue")).then(applyEvent("start")).then(applyEvent("stop"))
    .then(applyEvent("exhaust")).expect(state.safe and state.spent and not(state.receiptHold))
  run priorLossReplayTest = init.then(applyEvent("prepareLoss")).then(applyEvent("reject"))
    .then(applyEvent("lostSave")).then(applyEvent("exhaust")).then(applyEvent("discard"))
    .expect(not(state.safe or state.receiptHold) and state.spent)
  run priorReplayTest = init.then(applyEvent("reject")).then(applyEvent("native"))
    .then(applyEvent("prepareLoss")).then(applyEvent("exhaust")).then(applyEvent("stop"))
    .expect(not(state.safe or state.open) and state.publicPending)
  run staleReplayTest = init.then(applyEvent("reject")).then(applyEvent("lostSave"))
    .then(applyEvent("restart")).then(applyEvent("prepareLoss")).then(applyEvent("exhaust"))
    .then(applyEvent("discard")).expect(not(state.safe or state.open) and state.publicPending)
  run displacedReplayTest = init.then(applyEvent("reject")).then(applyEvent("queue"))
    .then(applyEvent("reject")).then(applyEvent("restart")).then(applyEvent("exhaust"))
    .expect(not(state.publicPending) and state.open)
    .then(applyEvent("start")).then(applyEvent("foreign")).then(applyEvent("stop")).expect(not(state.open))
  run nativeReplayTest = init.then(applyEvent("reject")).then(applyEvent("native"))
    .then(applyEvent("reject")).then(applyEvent("exhaust")).then(applyEvent("foreign"))
    .expect(not(state.publicPending) and state.linked)
    .then(applyEvent("stop")).expect(not(state.open))
}
