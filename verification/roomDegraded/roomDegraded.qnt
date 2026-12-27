module roomDegraded {


  type S = {one:int,two:int,a:str,b:str,paused:bool,coolA:bool,coolB:bool,globalA:bool,late:bool}
  type Frame = {a:bool,b:bool,current:bool,claimed:bool}
  pure val blank = {one:0,two:0,a:"new",b:"new",paused:false,coolA:false,coolB:false,globalA:false,late:false}
  pure val slots = Set("new","pending","spent","held")
  pure val faults = Set("fail1","fail2","ok1","ok2","expiry","restart","keep2")
  pure val events = faults.union(Set("tick","pause","resume","refresh","peek","takeA","takeB","boundary",
    "other","minute","claim","return","commit","lateReturn","oldB"))
  pure def active(s:S):bool = s.one==3 or s.two==3
  pure def visible(s:S,slot:str):bool = active(s) and not(s.paused) and slot=="pending"
  pure def canA(s:S):bool = visible(s,s.a) and not(s.coolA or s.globalA)
  pure def canB(s:S):bool = visible(s,s.b) and not(s.coolB)
  pure def count(n:int):int = if(n<3) n+1 else 3
  pure def move(s:S,e:str):S = {
    val updated = if(e=="fail1") { ...s,one:count(s.one) }
      else if(e=="fail2") { ...s,two:count(s.two) }
      else if(e=="ok1" or e=="keep2") { ...s,one:0 }
      else if(e=="ok2") { ...s,two:0 }
      else if(e=="expiry" or e=="restart") { ...s,one:0,two:0 }
      else if(e=="pause" or e=="resume") { ...s,paused:e=="pause" }
      else if(e=="tick") { ...s,coolA:false,coolB:false,globalA:false,late:false }
      else if(e=="other") { ...s,globalA:true }
      else if(e=="minute") { ...s,globalA:false }
      else if(e=="refresh" and active(s) and not(s.paused))
        { ...s,a:if(s.a=="new") "pending" else s.a,b:if(s.b=="new") "pending" else s.b }
      else if(e=="claim" and canA(s)) { ...s,a:"held",coolA:true }
      else if(e=="return" and s.a=="held") { ...s,a:"pending",coolA:false }
      else if(e=="lateReturn" and s.late) { ...s,late:false,coolA:false }
      else if(e=="commit" and s.a=="held") { ...s,a:"spent" }
      else if(e=="takeA" and canA(s)) { ...s,a:"spent",coolA:true }
      else if(e=="takeB" and canB(s)) { ...s,b:"spent",coolB:true }
      else s
    if(active(updated)) updated else { ...updated,a:"new",b:"new",late:updated.late or (s.a=="held" and s.coolA) }
  }
  pure def view(s:S,e:str,t:S):Frame = {
    a:canA(t),b:canB(t),current:t.a=="held" and not(t.paused),
    claimed:(Set("claim","takeA").contains(e) and canA(s)) or (e=="takeB" and canB(s))
  }
  var saved:S
  var event:str
  var state:Frame
  action init = all {saved'=blank,event'="init",state'=view(blank,"init",blank)}
  action take(e:str):bool = {
    val t=move(saved,e)
    all {saved'=t,event'=e,state'=view(saved,e,t)}
  }
  action step = { nondet e=events.oneOf() take(e) }
  pure val levels = Set(0,1,2,3)
  pure val cases = tuples(levels,levels,slots,Set("new","pending","spent"),Set(false,true))
    .map(((x,y,a,b,p))=>{ ...blank,one:x,two:y,a:a,b:b,paused:p })
    .filter(s=>active(s) or (s.a=="new" and s.b=="new"))
  run safetyTest = init.expect(cases.forall(s=>events.forall(e=>{
    val t=move(s,e)
    val frame=view(s,e,t)
    and {
      not(active(t)) implies (t.a=="new" and t.b=="new"),
      (t.paused or not(active(t))) implies (not(frame.a) and not(frame.b) and not(frame.current)),
      (active(t) and s.a=="spent") implies t.a=="spent",
      (active(t) and s.b=="spent") implies t.b=="spent",
      frame.claimed implies ((canA(s) and e!="takeB") or (canB(s) and e=="takeB")),
      e=="takeA" implies t.b==s.b,
      e=="takeB" implies t.a==s.a,
      (e=="peek" or e=="oldB") implies t==s,
    }
  })))
  run cooldownTest = init.expect(cases.forall(s=>{
    val a={ ...s,coolA:true }
    val b={ ...s,coolB:true }
    and {
      not(canA(a)), not(canB(b)), not(canA(move(s,"other"))),
      move(a,"takeA")==a, move(b,"takeB")==b,
      not(move({ ...a,late:true },"lateReturn").late), not(move({ ...a,late:true },"tick").late),
      canB(a)==canB(s), canA(b)==canA(s),
      canA(move(a,"tick"))==canA(s), canB(move(b,"tick"))==canB(s),
    }
  }))
  run progressTest = init.expect(cases.forall(s=>{
    val fresh=move(move(move(move(move(move(s,"ok1"),"ok2"),"resume"),"fail1"),"fail1"),"fail1")
    val offered=move(fresh,"refresh")
    canA(offered) and canB(offered) and canB(move(offered,"takeA")) and canA(move(move(offered,"claim"),"return"))
  }))
  action three = take("fail1").then(take("fail1")).then(take("fail1"))
  action second = take("fail2").then(take("fail2")).then(take("fail2"))
  action both = three.then(take("refresh"))
  run thresholdReplayTest = init.then(take("fail1")).then(take("fail1")).then(take("refresh"))
    .then(take("fail1")).then(take("refresh")).then(take("peek")).then(take("takeA"))
    .then(take("tick")).then(take("other")).then(take("minute")).then(take("refresh")).then(take("takeB"))
  run overlapReplayTest = init.then(both).then(take("takeA")).then(second).then(take("ok1")).then(take("refresh"))
    .then(take("ok2")).then(take("takeB")).then(both).then(take("takeA")).then(take("takeB")).then(take("tick")).then(take("takeA"))
  run deadlineReplayTest = init.then(both).then(take("claim")).then(take("boundary")).then(take("expiry")).then(take("takeB"))
    .then(both).then(take("restart")).then(take("takeB")).then(both)
  run pauseReplayTest = init.then(both).then(take("pause")).then(take("takeA")).then(take("resume"))
    .then(take("takeA")).then(take("pause")).then(take("ok1")).then(take("resume")).then(take("takeB"))
  run reofferReplayTest = init.then(take("other")).then(both).then(take("claim")).then(take("minute")).then(take("claim"))
    .then(take("return")).then(take("claim")).then(take("commit")).then(take("refresh")).then(take("takeA"))
  run partialReplayTest = init.then(both).then(take("claim")).then(second).then(take("keep2")).then(take("refresh"))
    .then(take("ok2")).then(three).then(take("takeB")).then(take("refresh")).then(take("oldB")).then(take("takeB"))

  run lateReplayTest = init.then(both).then(take("claim")).then(take("ok1")).then(both)
    .then(take("oldB")).then(take("lateReturn")).then(take("takeA")).then(take("takeB"))
  run restartReplayTest = init.then(both).then(take("claim")).then(take("restart")).then(three).then(take("takeB")).then(take("refresh"))
}
