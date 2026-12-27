

module holderStream {

  type Stream = { lease:int, access:str, left:bool, closed:bool, closeState:str, request:str, approval:str, evidence:str, issued:int, applied:int, ack:int }
  pure val initial = {lease:1,access:"control",left:false,closed:false,closeState:"open",request:"unseen",approval:"none",evidence:"none",issued:0,applied:0,ack:0}
  pure val events = Set("query","send","written","progress","output","approve","answer","answered","uncertain",
    "finish","refusal","invalid","image","failure","exit","detach","attach","takeover","replay","ack","rollback",
    "skip","duplicate","oldAck","oldSend","oldAnswer","oldDetach","observe","depart","withdraw","oldWithdraw","reserve","absent",
    "close","retire","exitTimeout","oldTimeout","replayFailed","providerIdle","wrongAck","oldClose","oldRetire")
  pure val open = Set("pending","reserved")
  pure val terminal = Set("ended","unknown","providerUnknown","notProcessed")
  pure def active(s:Stream):bool = Set("writing","sent").contains(s.request)
  pure def current(s:Stream,lease:int):bool = lease>0 and s.lease==lease
  pure def accepting(s:Stream,lease:int):bool = current(s,lease) and not(s.closed) and s.ack==s.issued
  pure def paused(s:Stream):bool = s.issued-s.ack>=2
  pure def publish(s:Stream):Stream = s.with("issued",s.issued+1)
  pure def release(s:Stream,lease:int):Stream =
    if (current(s,lease)) s.with("lease",-lease).with("closeState","open").with("request",if (s.request=="checked") "unseen" else s.request)
    else s

  pure def acquire(s:Stream,access:str):Stream = {
    val prior = if (s.lease>0) s.lease else -s.lease
    if (s.left and access=="control") s
    else release(s,s.lease).with("lease",if (prior<3) prior+1 else 3).with("access",access)
      .with("left",s.left or access=="departed")
  }
  pure def begin(s:Stream,lease:int,command:int):Stream =
    if (not(accepting(s,lease)) or s.access!=(if (command==3) "departed" else "control")) s
    else if (command==1 and s.request=="checked") s.with("request","writing")
    else if (command!=1 and s.approval=="pending") s.with("approval","writing")
    else s
  pure def confirm(s:Stream,lease:int,seq:int):Stream =
    if (current(s,lease) and seq==s.ack+1 and seq<=s.applied) s.with("ack",seq) else s

  pure def retireReady(s:Stream):bool =
    s.issued==s.ack and (s.closed or (not(active(s)) and s.request!="unknown" and
      not(open.contains(s.approval)) and s.approval!="writing"))
  pure def finishStream(s:Stream):Stream = publish(s.with("closed",true)
    .with("request",if (active(s)) "unknown" else if (s.request=="checked") "unseen" else s.request)
    .with("approval",if (s.approval=="writing") "unknown" else if (open.contains(s.approval)) "ended" else s.approval))
  pure def stop(s:Stream,lease:int,ack:int,force:bool):Stream =
    if (not(current(s,lease))) s
    else if (not(force)) {
      if (ack==s.ack and retireReady(s)) s.with("closeState","stopping") else s
    } else if (s.access!="control") s
    else if (s.closed and s.ack==s.issued) s.with("closeState","stopping")
    else (if (s.closed) s else finishStream(s)).with("closeState","waiting")
  pure def advance(s:Stream,e:str):Stream = {
    val lease = s.lease
    val old = lease-1
    if (s.closeState=="stopping") s
    else if (e=="close" or e=="oldClose") stop(s,if (e=="close") lease else old,s.ack,true)
    else if (e=="oldTimeout" and s.closeState=="waiting") release(s,old)
    else if (e=="exitTimeout" and s.closeState=="waiting" or e=="replayFailed" and s.ack<s.issued) release(s,lease)
    else if (Set("retire","oldRetire","wrongAck").contains(e))
      stop(s,if (e=="oldRetire") old else lease,if (e=="wrongAck") s.ack-1 else s.ack,false)
    else if (e=="detach") release(s,lease)
    else if (e=="oldDetach") release(s,old)
    else if (e=="depart") acquire(s,"departed")
    else if (e=="observe") acquire(s,"evidence")
    else if ((e=="attach" and lease<0) or (e=="takeover" and lease>0)) acquire(s,"control")
    else if (e=="replay" and lease>0 and s.applied==s.ack and s.ack<s.issued) s.with("applied",s.applied+1)
    else if (e=="ack") {

      val confirmed = confirm(s,lease,s.ack+1)
      if (s.closeState=="waiting" and confirmed.ack==confirmed.issued) stop(confirmed,lease,confirmed.ack,true) else confirmed
    }
    else if (e=="oldAck") confirm(s,old,s.ack+1)
    else if (e=="skip") confirm(s,lease,s.ack+2)
    else if (e=="duplicate") confirm(s,lease,s.ack)
    else if (s.closed) s

    else if (e=="query" and s.request=="unseen" and accepting(s,lease)) s.with("request","checked")
    else if (e=="send") begin(s,lease,1)
    else if (e=="oldSend") begin(s,old,1)

    else if (e=="reserve" and lease>0 and s.access=="control" and s.approval=="pending") s.with("approval","reserved")
    else if (e=="absent" and s.approval=="reserved" and accepting(s,lease)) s.with("approval","pending")
    else if (e=="answer") begin(s,lease,2)
    else if (e=="oldAnswer") begin(s,old,2)
    else if (e=="withdraw") begin(s,lease,3)
    else if (e=="oldWithdraw") begin(s,old,3)
    else if (e=="written" and s.request=="writing") publish(s.with("request","sent"))
    else if (e=="answered" and s.approval=="writing") publish(s.with("approval","answered"))
    else if (e=="uncertain" and s.approval=="writing") publish(s.with("approval","unknown"))

    else if (e=="exit") finishStream(s)
    else if (not(active(s))) s

    else if (e=="providerIdle" and not(open.contains(s.approval)) and s.approval!="writing") publish(s.with("request","providerUnknown"))
    else if (e=="output") s.with("evidence","output")
    else if (e=="progress" and s.evidence=="none") s.with("evidence","activity")
    else if (e=="approve" and s.approval=="none")
      publish(s.with("approval","pending").with("evidence",if (s.evidence=="none") "activity" else s.evidence))
    else if (Set("finish","refusal").contains(e)) publish(s.with("request","ended")
      .with("approval",if (open.contains(s.approval)) "ended" else s.approval))

    else if (Set("failure","invalid","image").contains(e)) publish(s.with("request",
      if (e=="invalid" and s.evidence=="none") "notProcessed" else "unknown"))
    else s
  }
  pure def legal(s:Stream,e:str):bool = {
    val t = advance(s,e)
    if (s.closeState=="stopping") s==t
    else all {
      (t.closeState=="waiting") implies (t.lease>0 and t.access=="control" and t.closed and t.ack<t.issued),
      (s.closeState=="waiting" and e=="exitTimeout") implies (t.lease<0 and t.ack==s.ack and t.applied==s.applied),
      (e=="close" and s.lease>0 and s.access=="control") implies
        (t.closeState==(if (s.closed and s.issued==s.ack) "stopping" else "waiting")),
      (e=="close" and (s.lease<0 or s.access!="control")) implies s==t,
      (e=="retire") implies ((t.closeState=="stopping")== (s.lease>0 and retireReady(s))),
      (t.ack<t.issued) implies t.closeState!="stopping",
      (e=="replayFailed" and s.ack<s.issued) implies (t.lease<0 and t.ack==s.ack and t.issued==s.issued and t.applied==s.applied),
      (s.closeState=="waiting" and e=="ack" and t.ack==s.issued) implies t.closeState=="stopping",
      (t.closeState=="stopping") implies (not(active(t)) and t.approval!="writing" and not(open.contains(t.approval))),
      (s.request=="checked" and e=="exit") implies t.request=="unseen",
      t.ack<=t.applied and t.applied<=t.issued and t.issued<=5 and t.applied<=t.ack+1,
      t.ack>=s.ack and t.applied>=s.applied and t.issued>=s.issued,
      (t.ack>s.ack) implies (s.lease>0 and e=="ack" and s.ack+1==s.applied),
      (t.applied>s.applied) implies (s.lease>0 and e=="replay" and s.applied==s.ack and s.applied<s.issued),
      (t.issued>s.issued) implies (t.issued==s.issued+1 and t.ack==s.ack),
      (s.ack<s.issued and s.lease>0) implies advance(advance(s,"replay"),"ack").ack==s.ack+1,
      (paused(s) and t.ack==s.ack) implies paused(t),
      (s.lease<0) implies (t.ack==s.ack and t.applied==s.applied),
      (s.closed) implies (t.closed and not(active(t)) and t.issued==s.issued),
      (s.request!="writing" and t.request=="writing") implies
        (s.access=="control" and s.request=="checked" and e=="send" and accepting(s,s.lease)),
      (s.approval!="writing" and t.approval=="writing") implies
        (s.approval=="pending" and accepting(s,s.lease) and
          ((e=="answer" and s.access=="control") or (e=="withdraw" and s.access=="departed"))),
      s.left implies (t.left and t.access!="control"),
      (e=="depart") implies (t.left and t.access=="departed"),
      (e=="observe") implies t.access=="evidence",
      (e=="withdraw" and (s.access!="departed" or s.approval!="pending" or not(accepting(s,s.lease)))) implies s==t,
      (s.approval=="reserved" and t.approval=="pending") implies (e=="absent" and accepting(s,s.lease)),
      Set("unknown","answered","ended").contains(s.approval) implies t.approval==s.approval,
      (s.approval=="pending" and s.access=="departed" and s.lease>0 and s.ack==s.issued) implies
        advance(s,"withdraw").approval=="writing",
      Set("depart","observe","withdraw").contains(e) implies (t.request==s.request or s.request=="checked"),
      (active(s)) implies (active(t) or terminal.contains(t.request)),
      terminal.contains(s.request) implies t.request==s.request,
      (t.request=="ended") implies not(open.contains(t.approval)),
      (t.request=="notProcessed") implies t.evidence=="none",
      (s.evidence=="output") implies t.evidence=="output",
      (s.evidence=="activity") implies t.evidence!="none",
      (s.approval=="pending" and t.approval!="pending") implies Set("reserve","answer","withdraw","close","exit","finish","refusal").contains(e),
      (s.approval=="writing" and t.approval!="writing") implies Set("answered","uncertain","exit","close").contains(e),
      Set("oldAck","oldSend","oldAnswer","oldWithdraw","oldDetach","oldClose","oldRetire","oldTimeout","wrongAck","skip","duplicate","rollback").contains(e) implies s==t,
    }
  }


  pure def successors(xs:Set[Stream]):Set[Stream] = xs.map(s=>events.map(e=>advance(s,e))).flatten()
  pure val closure = 1.to(26).fold({seen:Set(initial),fresh:Set(initial)},(xs,_)=>{
    val fresh = successors(xs.fresh).exclude(xs.seen)
    {seen:xs.seen.union(fresh),fresh:fresh}
  })
  var state:Stream
  var event:str
  action init = all { state'=initial, event'="init" }
  action take(e:str):bool = all { state'=advance(state,e), event'=e }
  action step = { nondet e = events.oneOf() take(e) }
  run closureTest = init.expect(closure.fresh.size()==0 and closure.seen.forall(s=>events.forall(e=>legal(s,e))) and
    terminal.forall(r=>closure.seen.exists(s=>s.lease==3 and s.request==r and s.closed and s.ack==s.issued)) and
    closure.seen.exists(s=>s.issued==5 and s.ack==5 and s.approval=="answered"))


  type Commands = { last:int, live:Set[int], queue:List[int] }
  pure val emptyCommands = {last:0,live:Set(),queue:[]}
  pure val commands = 1.to(3)
  pure val steps = (-3).to(3)
  pure def accepted(s:Commands,id:int):str =
    if (s.live.contains(id)) "inFlight"
    else if (s.queue.indices().exists(i=>s.queue[i]==id)) "retained"
    else if (id<=s.last) "released"
    else if (id==s.last+1 and s.queue.length()==0) "notReceived" else "unverified"
  pure def update(s:Commands,n:int):Commands =
    if (n==0 and s.queue.length()>0) s.with("queue",s.queue.tail())
    else if (n<0 and s.live.contains(-n)) s.with("live",s.live.exclude(Set(-n))).with("queue",s.queue.append(-n))
    else if (n>0 and accepted(s,n)=="notReceived") s.with("last",n).with("live",s.live.union(Set(n)))
    else s
  pure def preserved(s:Commands,n:int):bool = {
    val t = update(s,n)
    all {
      t.last>=s.last and t.last<=s.last+1,
      (n>0 and n!=s.last+1) implies s==t,
      (n<0 and not(s.live.contains(-n))) implies s==t,
      (n<0 and s.live.contains(-n)) implies t.queue==s.queue.append(-n),
      commands.forall(id=>
        (accepted(s,id)=="released" implies accepted(t,id)=="released") and
        (accepted(s,id)=="retained" implies
          (accepted(t,id)==(if (n==0 and s.queue.head()==id) "released" else "retained")))),
    }
  }
  pure def extendCommands(xs:Set[Commands]):Set[Commands] = xs.union(xs.map(s=>steps.map(n=>update(s,n))).flatten())
  pure val reachableCommands = 1.to(9).fold(Set(emptyCommands),(xs,_)=>extendCommands(xs))
  run commandOrderTest = init.expect(extendCommands(reachableCommands)==reachableCommands and
    reachableCommands.forall(s=>steps.forall(n=>preserved(s,n))) and
    reachableCommands.exists(s=>s.queue==[3,1,2]) and
    reachableCommands.exists(s=>accepted(s,1)=="inFlight" and accepted(s,2)=="released" and accepted(s,3)=="notReceived"))

  run reservedDepartureReplayTest = init.then(take("query")).then(take("send")).then(take("approve")).then(take("reserve"))
    .then(take("detach")).then(take("depart")).then(take("absent")).then(take("replay")).then(take("ack"))
    .then(take("withdraw")).then(take("absent")).then(take("observe")).then(take("withdraw")).then(take("takeover"))
    .then(take("depart")).then(take("oldWithdraw")).then(take("withdraw")).then(take("answered"))
    .expect(state.approval=="answered" and state.request=="writing" and state.left)
  run withdrawReplayTest = init.then(take("query")).then(take("send")).then(take("approve")).then(take("observe"))
    .then(take("replay")).then(take("ack")).then(take("withdraw")).then(take("answer")).then(take("depart"))
    .then(take("oldWithdraw")).then(take("answer")).then(take("withdraw")).then(take("withdraw"))
    .then(take("finish")).then(take("answered")).then(take("replay")).then(take("ack")).then(take("replay")).then(take("ack"))
  run departingWriteReplayTest = init.then(take("query")).then(take("send")).then(take("approve"))
    .then(take("replay")).then(take("ack")).then(take("answer")).then(take("depart")).then(take("withdraw"))
    .then(take("uncertain")).then(take("replay")).then(take("ack")).then(take("withdraw")).then(take("finish"))
  run crossedApprovalReplayTest = init.then(take("query")).then(take("send")).then(take("detach")).then(take("written"))
    .then(take("approve")).then(take("output")).then(take("progress")).then(take("oldAnswer")).then(take("attach"))
    .then(take("answer")).then(take("skip")).then(take("rollback")).then(take("replay")).then(take("ack"))
    .then(take("replay")).then(take("detach")).then(take("attach")).then(take("oldAck")).then(take("duplicate"))
    .then(take("replay")).then(take("ack")).then(take("oldAnswer")).then(take("answer")).then(take("answer"))
    .then(take("finish")).then(take("answered")).then(take("replay")).then(take("ack")).then(take("replay")).then(take("ack"))
  run reservationReplayTest = init.then(take("query")).then(take("detach")).then(take("attach")).then(take("send"))
    .then(take("query")).then(take("oldSend")).then(take("send")).then(take("takeover")).then(take("oldDetach"))
    .then(take("query")).then(take("send")).then(take("failure")).then(take("written")).then(take("finish")).then(take("send"))
  run refusalReplayTest = init.then(take("query")).then(take("send")).then(take("approve")).then(take("detach"))
    .then(take("refusal")).then(take("written")).then(take("attach")).then(take("replay")).then(take("ack"))
    .then(take("replay")).then(take("ack")).then(take("answer"))
  run closeReplayTest = init.then(take("query")).then(take("send")).then(take("written")).then(take("exit"))
    .then(take("close")).then(take("replay")).then(take("ack")).then(take("close")).then(take("replay"))
    .then(take("oldClose")).then(take("ack")).expect(state.closeState=="stopping")
  run exitTimeoutReplayTest = init.then(take("query")).then(take("exit")).then(take("close")).then(take("takeover")).then(take("close")).then(take("oldTimeout")).then(take("exitTimeout"))
    .then(take("observe")).then(take("close")).then(take("retire")).then(take("replay")).then(take("ack"))
    .then(take("wrongAck")).then(take("oldRetire")).then(take("retire")).expect(state.closeState=="stopping")
  run activeCloseReplayTest = init.then(take("query")).then(take("send")).then(take("retire")).then(take("oldClose"))
    .then(take("close")).then(take("replay")).then(take("ack"))
    .expect(state.closeState=="stopping" and state.request=="unknown")
  run prefixReplayTest = init.then(take("query")).then(take("send")).then(take("finish")).then(take("close"))
    .then(take("replayFailed")).then(take("attach")).then(take("replay")).then(take("ack")).then(take("close"))
    .then(take("replay")).then(take("ack")).expect(state.request=="ended" and state.closeState=="stopping")
  run providerReplayTest = init.then(take("query")).then(take("send")).then(take("providerIdle"))
    .then(take("replay")).then(take("ack")).then(take("retire")).expect(state.closeState=="stopping")
  run exitReplayTest = init.then(take("query")).then(take("exit")).then(take("send")).then(take("takeover")).then(take("query"))
  run lostReplyReplayTest = init.then(take("query")).then(take("send")).then(take("approve")).then(take("replay"))
    .then(take("ack")).then(take("answer")).then(take("detach")).then(take("exit")).then(take("answered"))
    .then(take("attach")).then(take("answer")).then(take("replay")).then(take("ack"))
  run invalidReplayTest = init.then(take("query")).then(take("send")).then(take("detach")).then(take("output"))
    .then(take("invalid")).then(take("attach")).then(take("query")).then(take("replay")).then(take("ack"))
  run rejectedReplayTest = init.then(take("query")).then(take("send")).then(take("invalid")).then(take("written"))
  run imageReplayTest = init.then(take("query")).then(take("send")).then(take("approve")).then(take("detach"))
    .then(take("image")).then(take("attach")).then(take("replay")).then(take("ack")).then(take("replay"))
    .then(take("ack")).then(take("answer")).then(take("uncertain")).then(take("answer"))
}
