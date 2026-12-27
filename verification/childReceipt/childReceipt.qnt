module childReceipt {


  type Receipt = {writing:bool,preparing:bool,accepted:bool,linked:bool,closed:bool}
  pure val issued:Receipt = {writing:true,preparing:false,accepted:false,linked:false,closed:false}
  pure def settle(s:Receipt,e:str):Receipt =
    if (e=="returned" or e=="restart" or e=="lostSave") s.with("writing",false)
    else if (e=="prepareNext") s.with("preparing",true)
    else if (e=="cancelNext") s.with("preparing",false)
    else if (s.closed) s
    else if (e=="started") { ...s,accepted:true,linked:true }
    else if (e=="missingTurn") s.with("accepted",true)
    else if ((e=="discarded" and not(s.accepted)) or (e=="ended" and s.linked)) s.with("closed",true)
    else s
  type Frame = {busy:bool,publicPending:bool,pending:bool}
  pure def receiptFrame(s:Receipt):Frame =
    {busy:s.writing or s.preparing,publicPending:s.preparing or not(s.closed),pending:s.writing or not(s.closed)}
  var event:str
  var receipt:Receipt
  var state:Frame
  action queued = all {receipt'=issued,state'=receiptFrame(issued),event'="queued"}
  action notice(e:str):bool = {
    val t=settle(receipt,e)
    all {receipt'=t,state'=receiptFrame(t),event'=e}
  }
  run receiptTest = queued.expect(Set(issued,settle(issued,"returned")).forall(s=>{
    val active=settle(s,"started")
    val closed=settle(active,"ended")
    and {
      settle(s,"ended")==s,settle(active,"discarded")==active,
      settle(s,"discarded").closed,closed.closed,
      not(receiptFrame(settle(closed,"returned")).pending),
      Set(s,active,closed,settle(s,"discarded"),settle(s,"missingTurn")).forall(r=>
        settle(r,"restart")==settle(r,"returned")),
      settle(settle(s,"missingTurn"),"discarded")==settle(s,"missingTurn"),
      Set("foreign","receive").forall(e=>settle(s,e)==s and settle(active,e)==active),
    }
  }))
  run earlyReplayTest = queued.then(notice("receive")).then(notice("foreign")).then(notice("started"))
    .then(notice("discarded")).then(notice("otherStop")).then(notice("ended")).then(notice("returned"))
    .expect(not(state.pending))
  run lateReplayTest = queued.then(notice("returned")).then(notice("receive")).then(notice("ended"))
    .then(notice("started")).then(notice("discarded")).then(notice("otherStop")).then(notice("ended"))
    .expect(not(state.pending))
  run discardReplayTest = queued.then(notice("foreign")).then(notice("discarded")).then(notice("returned"))
    .expect(not(state.pending))
  run lateDiscardReplayTest = queued.then(notice("returned")).then(notice("discarded")).expect(not(state.pending))
  run missingReplayTest = queued.then(notice("returned")).then(notice("missingTurn")).then(notice("discarded")).then(notice("receive"))
    .then(notice("ended")).expect(state.pending)

  run restartDiscardReplayTest = queued.then(notice("discarded")).then(notice("restart"))
    .expect(not(state.pending))
  run restartClosedReplayTest = queued.then(notice("started")).then(notice("ended")).then(notice("restart"))
    .expect(not(state.pending))
  run restartStartedReplayTest = queued.then(notice("started")).then(notice("restart")).then(notice("discarded"))
    .then(notice("otherStop")).then(notice("ended")).expect(not(state.pending))
  run restartMissingReplayTest = queued.then(notice("missingTurn")).then(notice("restart")).then(notice("discarded"))
    .then(notice("ended")).expect(state.pending)
  run restartUnknownReplayTest = queued.then(notice("restart")).then(notice("foreign")).then(notice("receive"))
    .then(notice("ended")).expect(state.pending).then(notice("started")).then(notice("ended")).expect(not(state.pending))
  run restartLateDiscardReplayTest = queued.then(notice("restart")).then(notice("discarded")).expect(not(state.pending))

  run restoreDiscardReplayTest = queued.then(notice("returned")).then(notice("prepareNext"))
    .then(notice("discarded")).then(notice("cancelNext")).expect(not(state.publicPending))
  run restoreClosedReplayTest = queued.then(notice("returned")).then(notice("prepareNext"))
    .then(notice("started")).then(notice("ended")).then(notice("cancelNext")).expect(not(state.publicPending))
  run restoreStartedReplayTest = queued.then(notice("returned")).then(notice("prepareNext"))
    .then(notice("started")).then(notice("otherStop")).then(notice("cancelNext"))
    .expect(state.publicPending).then(notice("ended")).expect(not(state.publicPending))
  run restoreUnknownReplayTest = queued.then(notice("returned")).then(notice("prepareNext"))
    .then(notice("foreign")).then(notice("cancelNext")).expect(state.publicPending)

  run lostSaveReplayTest = queued.then(notice("started")).then(notice("ended")).then(notice("lostSave"))
    .expect(not(state.pending))
}
