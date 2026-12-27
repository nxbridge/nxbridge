

module upgradeRetry {
  type Retry = {owner:str, attempts:int, delay:int, legacy:int, fault:str, count:int, active:bool}
  pure def fresh(owner:str):Retry = {owner:owner,attempts:0,delay:0,legacy:0,fault:"",count:0,active:false}
  pure val initial = fresh("old")
  pure val failures = Set("repair","bootstrap","census","refused","uncoded")

  pure val busy = Set("legacyBusy","busy","held")
  pure val outcomes = failures.union(busy).union(Set("timeout","changed","legacy","prepare"))
  pure val events = outcomes.union(Set("activity","auto","elapsed","crash","update","exit","replace","unreadable"))
  pure def capped(s:Retry):bool = s.legacy>=3 or s.count==3

  pure def notice(s:Retry,serving:str,published:bool):bool = published and serving!="none" and s.owner==serving and capped(s)
  pure def min3(n:int):int = if(n>3) 3 else n
  pure def slow(n:int):int = if(n<=3) 30 else if(n==4) 60 else if(n==5) 120 else if(n==6) 240 else if(n==7) 480 else 900
  pure def wait(s:Retry):int = if(s.count==3) 3600 else if(s.legacy>=3) slow(s.legacy)
    else if(s.attempts<=1) 2 else if(s.attempts==2) 4 else if(s.attempts==3) 8 else if(s.attempts==4) 16 else 30
  pure def claim(s:Retry):Retry = {
    val t = s.with("attempts",if(s.attempts<8) s.attempts+1 else 8).with("active",true)
    t.with("delay",wait(t))
  }
  pure def settle(s:Retry,e:str):Retry = {
    val failed = failures.contains(e)
    val t = {owner:s.owner, attempts:if(e=="held") 0 else s.attempts, delay:0,
      legacy:if(e=="legacy") (if(s.legacy<8) s.legacy+1 else 8) else if(busy.contains(e)) 0 else s.legacy,
      fault:if(failed) e else "",count:if(not(failed)) 0 else if(e==s.fault) min3(s.count+1) else 1, active:false}
    t.with("delay",wait(t))
  }
  pure def advance(s:Retry,e:str):Retry =

    if(e=="exit" and s.owner!="none") fresh("none")
    else if(e=="replace") fresh(if(s.owner=="new") "old" else "new")
    else if(e=="crash") s.with("active",false)
    else if(s.active) { if(outcomes.contains(e)) settle(s,e) else s }
    else if(e=="update") fresh(s.owner)
    else if(e=="elapsed") s.with("delay",0)
    else if(s.delay==0 and (e=="activity" or (e=="auto" and not(capped(s))))) claim(s)
    else s
  pure def legal(s:Retry,e:str):bool = {
    val t = advance(s,e)
    all {
      (e=="unreadable") implies t==s,
      (e=="exit" and s.owner!="none") implies
        (t==fresh("none") and advance(t,"activity").active),
      (e=="exit" and s.owner=="none") implies t==s,
      (e=="replace") implies (t.owner!=s.owner and advance(t,"activity").active),
      (capped(s) and s.owner!="none") implies (notice(s,s.owner,true) and not(notice(s,s.owner,false))),
      not(notice(s,"none",true)) and not(notice(s,"other",true)),
      (s.active and busy.contains(e)) implies (not(capped(t)) and t.delay<=30 and
        advance(advance(t,"elapsed"),"auto").active and t.legacy==0),
      (s.active and Set("legacyBusy","busy").contains(e)) implies (t.attempts==s.attempts and t.delay==wait(t)),
      (s.active and e=="held") implies (t.attempts==0 and t.delay==2),
      (s.active and e=="legacy" and s.legacy>=2) implies (t.delay==slow(s.legacy+1) and capped(t)),
      (s.active and Set("timeout","changed","prepare").contains(e)) implies (t.count==0 and t.legacy==s.legacy),
      (s.active and failures.contains(e) and s.fault!=e) implies t.count==1,
      (not(s.active) and outcomes.contains(e)) implies t==s,
      (not(s.active) and s.delay>0 and Set("activity","auto").contains(e)) implies t==s,
      (capped(s) and e=="auto") implies t==s,
      (not(s.active) and s.delay==0 and e=="activity") implies t.active,
      (s.active and e=="crash") implies t==s.with("active",false),
      t.count<=3 and t.legacy<=8 and t.attempts<=8 and t.delay<=3600
    }
  }
  var state:Retry
  var event:str
  action init = all {state'=initial,event'="init"}
  action take(e:str):bool = all {state'=advance(state,e),event'=e}
  action step = {nondet e = events.oneOf() take(e)}

  run budgetTest = init.expect(Set("old","new","none").forall(owner=>Set(0,1,2,3,4,7,8).forall(k=>0.to(3).forall(n=>
    0.to(8).forall(i=>{
      val s = {owner:owner,attempts:i,delay:0,legacy:k,fault:if(n==0) "" else "repair",count:n,active:false}
      val a = claim(s)
      val r = settle(a,"repair")
      all {
        events.forall(e=>legal(s,e) and legal(a,e) and legal(r,e)),
        (r.count==3)==(n>=2),
        (r.count==3) implies (r.delay==3600 and not(advance(advance(r,"elapsed"),"auto").active)),
        (advance(s,"auto").active)==not(capped(s)),
        (settle(a,"legacy").legacy>=3)==(k>=2),
        advance(advance(r,"elapsed"),"activity").active
      }
    })))))
  run legacyBusyReplayTest = init.then(take("auto")).then(take("legacy")).then(take("elapsed")).then(take("auto")).then(take("legacy"))
    .then(take("elapsed")).then(take("auto")).then(take("legacy")).then(take("elapsed")).then(take("activity")).then(take("legacy"))
    .then(take("elapsed")).then(take("activity")).then(take("legacyBusy")).then(take("elapsed")).then(take("auto")).then(take("legacyBusy"))
    .then(take("elapsed")).then(take("auto")).then(take("prepare")).then(take("elapsed")).then(take("auto")).then(take("legacyBusy"))
    .then(take("elapsed")).then(take("auto")).then(take("held"))
  run coldReplayTest = init.then(take("exit")).then(take("activity")).then(take("census")).then(take("elapsed"))
    .then(take("auto")).then(take("refused")).then(take("elapsed")).then(take("auto")).then(take("refused")).then(take("elapsed"))
    .then(take("auto")).then(take("refused")).then(take("elapsed")).then(take("auto")).then(take("activity")).then(take("uncoded"))
    .then(take("elapsed")).then(take("auto")).then(take("uncoded")).then(take("elapsed")).then(take("auto")).then(take("uncoded"))
  run deathReplayTest = init.then(take("auto")).then(take("repair")).then(take("elapsed")).then(take("auto")).then(take("repair"))
    .then(take("elapsed")).then(take("auto")).then(take("repair")).then(take("activity")).then(take("unreadable"))
    .then(take("exit")).then(take("activity")).then(take("bootstrap")).then(take("exit")).then(take("elapsed"))
    .then(take("auto")).then(take("bootstrap")).then(take("elapsed")).then(take("auto")).then(take("bootstrap"))
    .then(take("exit")).then(take("activity")).then(take("replace")).then(take("activity"))
  run transientReplayTest = init.then(take("auto")).then(take("repair")).then(take("elapsed")).then(take("auto")).then(take("bootstrap"))
    .then(take("elapsed")).then(take("auto")).then(take("changed")).then(take("elapsed")).then(take("auto")).then(take("timeout"))
    .then(take("elapsed")).then(take("auto")).then(take("crash")).then(take("activity")).then(take("update"))
  run raceReplayTest = init.then(take("auto")).then(take("repair")).then(take("elapsed")).then(take("auto")).then(take("repair"))
    .then(take("elapsed")).then(take("auto")).then(take("exit")).then(take("repair")).then(take("activity"))
    .then(take("replace")).then(take("timeout")).then(take("activity")).then(take("replace")).then(take("legacy"))
    .then(take("activity")).then(take("busy"))
  run busyReplayTest = init.then(take("auto")).then(take("busy")).then(take("elapsed")).then(take("auto")).then(take("busy"))
    .then(take("elapsed")).then(take("auto")).then(take("busy")).then(take("elapsed")).then(take("auto")).then(take("busy"))
    .then(take("elapsed")).then(take("auto")).then(take("busy")).then(take("elapsed")).then(take("auto")).then(take("held"))
  run legacyReplayTest = init.then(take("activity")).then(take("legacy")).then(take("elapsed")).then(take("auto")).then(take("legacy"))
    .then(take("elapsed")).then(take("auto")).then(take("legacy")).then(take("elapsed")).then(take("auto"))
    .then(take("activity")).then(take("legacy")).then(take("activity")).then(take("elapsed")).then(take("activity"))
    .then(take("legacy")).then(take("elapsed")).then(take("activity")).then(take("timeout")).then(take("auto"))
}
