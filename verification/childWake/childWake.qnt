module childWake {



  type Batch = {seen:Set[str],unoffered:Set[str],ready:Set[str],locked:Set[str],spent:Set[str],
    hidden:Set[str],covered:Set[str],phase:str,delay:bool,used:int,calls:int}
  type Frame = {due:int,inflight:int,attempts:int,awaiting:int,held:bool,blocked:bool}
  pure val children = Set("A","B","C")
  pure val initial:Batch = {seen:Set(),unoffered:Set(),ready:Set(),locked:Set(),spent:Set(),
    hidden:Set(),covered:Set(),phase:"idle",delay:false,used:0,calls:0}
  pure val events = children.union(Set("prepare","authorize","reject","unknown","sent","tick",
    "pickup","readA","restart","mail","returnMail","receive","gap","restore"))
  pure def busy(s:Batch):bool = s.phase=="writing" or s.phase=="preparing"
  pure def held(s:Batch):bool = s.spent!=Set() and s.ready==Set()
  pure def bits(ids:Set[str]):int =
    (if (ids.contains("A")) 1 else 0)+(if (ids.contains("B")) 2 else 0)+(if (ids.contains("C")) 4 else 0)
  pure def frame(s:Batch):Frame = {
    val writing = s.phase=="writing"
    val pending = s.ready.exclude(s.covered).exclude(s.hidden)
    {due:bits(pending),inflight:bits(s.covered),attempts:s.calls,
      awaiting:s.unoffered.size(),held:held(s),blocked:writing or s.phase=="lease"}
  }
  pure def roll(s:Batch):Batch = { ...s,locked:Set(),delay:false,used:0 }
  pure def finish(s:Batch):Batch =
    {

      val left = s.locked.intersect(s.ready).exclude(s.covered)
      val t = { ...s,ready:s.ready.exclude(s.covered),locked:left,covered:Set(),phase:"lease" }
      if (left==Set()) roll(t) else t
    }
  pure def prepare(s:Batch):Batch =
    if (s.phase!="idle" or s.delay or s.ready.exclude(s.hidden)==Set() or
        (s.locked!=Set() and s.locked.exclude(s.hidden)==Set())) s
    else if (s.used==3) roll({ ...s,spent:s.spent.union(s.locked),ready:s.ready.exclude(s.locked) })
    else { ...s,phase:"preparing",locked:if (s.locked==Set()) s.ready.exclude(s.hidden) else s.locked,used:s.used+1,calls:s.calls+1 }
  pure def advance(s:Batch,e:str):Batch =
    if (children.contains(e) and not(s.seen.contains(e)))
      { ...s,seen:s.seen.union(Set(e)),ready:s.ready.union(Set(e)),unoffered:s.unoffered.union(Set(e)) }
    else if (e=="prepare") prepare(s)
    else if (e=="gap") s.with("hidden",Set("A"))
    else if (e=="restore") s.with("hidden",Set())
    else if (e=="authorize" and s.phase=="preparing") {
      val eligible = s.locked.exclude(s.hidden)
      if (s.locked==Set()) roll(s.with("phase","idle"))
      else if (eligible==Set()) { ...s,phase:"idle",used:s.used-1 }
      else { ...s,covered:eligible,phase:"writing" }
    }
    else if (e=="reject" and busy(s)) {
      val left = s.locked.intersect(s.ready)
      if (left==Set()) roll({ ...s,covered:Set(),phase:"idle" }) else { ...s,locked:left,covered:Set(),phase:"idle",delay:true }
    }
    else if (Set("sent","unknown").contains(e) and s.phase=="writing") finish(s)
    else if (e=="tick" and not(busy(s))) { ...s,phase:"idle",delay:false }

    else if (e=="pickup") {
      val t = { ...s,ready:Set(),unoffered:Set(),spent:Set() }
      if (s.phase=="writing") t else roll(t)
    }
    else if (e=="readA") {
      val t = { ...s,unoffered:s.unoffered.exclude(Set("A")),ready:s.ready.exclude(Set("A")),
        locked:s.locked.exclude(Set("A")),spent:s.spent.exclude(Set("A")) }
      if (s.phase=="writing") t.with("locked",s.locked) else if (t.locked==Set()) roll(t) else t
    }

    else if (e=="restart" and s.phase=="writing") finish(s)
    else if (e=="restart" and s.phase=="preparing") { ...s,phase:"idle",delay:s.locked!=Set() }

    else s

  var saved:Batch
  var event:str
  var state:Frame
  action init = all {saved'=initial,event'="init",state'=frame(initial)}
  action take(e:str):bool = {
    val t = advance(saved,e)
    all {saved'=t,event'=e,state'=frame(t)}
  }
  action step = { nondet e = events.oneOf() take(e) }
  pure def rejected(s:Batch):Batch = advance(advance(advance(s,"prepare"),"reject"),"tick")
  pure def exhausted(s:Batch):Batch = prepare(rejected(rejected(rejected(s))))
  pure val one = advance(initial,"A")
  pure val two = advance(one,"B")


  type Split = {a:Batch,b:Batch,gap:bool}
  pure def selectA(p:Split):bool = not(p.gap) and p.a.ready!=Set()
  pure def route(p:Split,e:str):Split = {
    val first = busy(p.a) or (not(busy(p.b)) and selectA(p))
    val joint = Set("tick","restart","pickup","mail","returnMail").contains(e)
    if (e=="gap") p.with("gap",true)
    else if (e=="restore") p.with("gap",false)
    else if (e=="A" or e=="readA") { ...p,a:advance(p.a,e) }
    else if (e=="B") { ...p,b:advance(p.b,e) }
    else if (joint) { ...p,a:advance(p.a,e),b:advance(p.b,e) }
    else if (e=="prepare" and (frame(p.a).blocked or frame(p.b).blocked or busy(p.a) or busy(p.b))) p

    else if (e=="authorize" and p.a.phase=="preparing" and p.gap) {
      val a = p.a.with("phase","idle")
      { ...p,a:if (a.used<=1) roll(a) else a.with("used",a.used-1) }
    }
    else if (first) { ...p,a:advance(p.a,e) }
    else { ...p,b:advance(p.b,e) }
  }
  pure def merged(p:Split):Frame = {
    val a = frame(p.a)
    val b = frame(p.b)
    {due:(if (p.gap) 0 else a.due)+b.due,inflight:a.inflight+b.inflight,
      attempts:a.attempts+b.attempts,awaiting:a.awaiting+b.awaiting,blocked:a.blocked or b.blocked,
      held:(a.held or b.held) and p.a.ready==Set() and p.b.ready==Set()}
  }
  var split:Split
  action both = {
    val p = {a:initial,b:initial,gap:false}
    all {split'=p,event'="init",state'=merged(p)}
  }
  action pairStep(e:str):bool = {
    val p = route(split,e)
    all {split'=p,event'=e,state'=merged(p)}
  }
  run orderTest = both.expect(1.to(3).forall(n=>{
    val prior = 1.to(n).fold(one,(s,_)=>rejected(s))
    val late = {a:prior,b:advance(initial,"B"),gap:true}
    val chosen = route(late,"prepare")
    val valid = late.with("gap",false)
    val waiting = valid.with("a",prior.with("delay",true))
    val restored = route(chosen,"restore")
    val read = route(route(chosen,"readA"),"restore")
    val paused = route(chosen,"reject")
    and {
      chosen.a==prior,chosen.b.used==1,
      route(valid,"prepare").b==late.b,
      route(waiting,"prepare")==waiting,
      route(route(paused,"gap"),"prepare")==paused,
      route(restored,"prepare")==restored,merged(route(restored,"authorize")).inflight==2,
      read.b==chosen.b,read.a.ready==Set(),merged(read).awaiting==1,
      n==3 or merged(route(route(route(valid,"prepare"),"gap"),"authorize")).inflight==0,
      not(busy(chosen.a) and busy(chosen.b)),
    }
  }))
  run gapReplayTest = both.then(pairStep("A")).then(pairStep("prepare")).then(pairStep("reject"))
    .then(pairStep("tick")).then(pairStep("prepare")).then(pairStep("reject"))
    .then(pairStep("tick")).then(pairStep("gap")).then(pairStep("B")).then(pairStep("prepare")).then(pairStep("authorize"))
    .expect(state.inflight==2).then(pairStep("reject")).then(pairStep("mail")).then(pairStep("returnMail"))
    .then(pairStep("prepare")).expect(state.attempts==3).then(pairStep("restore")).then(pairStep("prepare"))
    .then(pairStep("authorize")).expect(state.inflight==1).then(pairStep("reject")).then(pairStep("tick"))
    .then(pairStep("prepare")).expect(state.due==2).then(pairStep("prepare")).then(pairStep("authorize"))
    .expect(state.inflight==2 and state.attempts==5).then(pairStep("reject")).then(pairStep("tick"))
    .then(pairStep("prepare")).then(pairStep("authorize")).then(pairStep("reject")).then(pairStep("tick"))
    .then(pairStep("prepare")).then(pairStep("prepare")).expect(state.attempts==6 and state.held and state.due==0)
    .then(pairStep("pickup"))
  run gapGuardReplayTest = both.then(pairStep("A")).then(pairStep("prepare")).then(pairStep("reject"))
    .then(pairStep("tick")).then(pairStep("prepare")).then(pairStep("gap")).then(pairStep("B"))
    .then(pairStep("authorize")).expect(state.inflight==0 and state.due==2)
    .then(pairStep("prepare")).then(pairStep("restore")).then(pairStep("authorize"))
    .expect(state.inflight==2).then(pairStep("sent")).then(pairStep("tick"))
    .then(pairStep("prepare")).then(pairStep("authorize")).expect(state.inflight==1).then(pairStep("sent"))

  run receiveReplayTest = init.then(take("A")).then(take("prepare")).then(take("receive")).then(take("reject"))
    .then(take("prepare")).expect(state.attempts==1).then(take("tick")).then(take("prepare"))
    .then(take("authorize")).then(take("B")).then(take("receive")).then(take("reject"))
    .then(take("tick")).then(take("prepare")).then(take("authorize")).then(take("receive")).then(take("reject"))
    .then(take("tick")).then(take("prepare")).expect(state.attempts==3 and state.due==2)
    .then(take("prepare")).then(take("authorize")).expect(state.inflight==2).then(take("sent"))
  run partialReplayTest = init.then(take("A")).then(take("B")).then(take("prepare")).then(take("reject"))
    .then(take("tick")).then(take("gap")).then(take("prepare")).then(take("authorize"))
    .expect(state.inflight==2 and state.due==0).then(take("sent")).then(take("restore"))
    .then(take("tick")).then(take("mail")).then(take("returnMail")).then(take("prepare"))
    .then(take("authorize")).expect(state.inflight==1).then(take("reject")).then(take("tick"))
    .then(take("prepare")).then(take("prepare")).expect(state.held and state.attempts==3 and state.due==0)
    .then(take("pickup"))
  run partialTest = init.expect(Set("sent","unknown","restart").forall(e=>{
    val bothDue=prepare(advance(rejected(two),"gap"))
    val writing=advance(bothDue,"authorize")
    val done=advance(advance(advance(writing,e),"restore"),"tick")
    and {
      writing.covered==Set("B"),done.ready==Set("A"),done.used==2,
      prepare(done).locked==Set("A"),prepare(rejected(done)).spent==Set("A"),
      advance(writing,"receive")==writing,advance(bothDue,"receive")==bothDue,
    }
  }))
  run quotaTest = init.expect(children.powerset().forall(ids=>{
    val s = ids.fold(initial,(b,c)=>advance(b,c))
    val end = exhausted(s)
    and {
      end.ready==Set(),end.spent==ids,end.unoffered==ids,
      end.calls==(if (ids==Set()) 0 else 3),prepare(end)==end,
      ids.forall(id=>advance(end,id)==end),
      children.exclude(ids).forall(id=>{
        val fresh=prepare(advance(end,id))
        fresh.locked==Set(id) and fresh.used==1 and fresh.spent==ids
      }),
    }
  }))
  run interleavingTest = init.expect(1.to(3).forall(n=>{
    val before=1.to(n-1).fold(one,(b,_)=>rejected(b))
    val prepared=prepare(before)
    val writing=advance(prepared,"authorize")
    val failed=advance(writing,"reject")
    val late=advance(failed,"B")
    and {
      advance(advance(writing,"B"),"reject")==late,
      advance(advance(prepared,"B"),"reject")==late,
      prepare(late)==late,late.used==n,late.locked==Set("A"),
      prepare(advance(late,"tick")).locked==(if (n<3) Set("A") else Set()),
      prepare(advance(late,"readA")).locked==Set("B"),
      Set("unknown","sent").forall(e=>{
        val done=advance(advance(writing,"B"),e)
        prepare(done)==done and done.ready==Set("B") and done.unoffered==Set("A","B") and
          prepare(advance(done,"tick")).locked==Set("B")
      }),
    }
  }))
  run identityTest = init.expect(Set(one,two,exhausted(one),advance(exhausted(one),"B"),
    advance(advance(prepare(one),"authorize"),"unknown")).forall(s=>{
    val t=advance(s,"pickup")
    and {
      t.ready==Set(),t.unoffered==Set(),s.seen.forall(c=>advance(t,c)==t),
      events.forall(e=>{
        val u=advance(s,e)
        u.ready.subseteq(u.unoffered) and u.ready.intersect(u.spent)==Set() and u.locked.subseteq(u.ready)
      }),
    }
  }))
  run earlyTest = init.expect(Set("pickup","readA").forall(e=>{
    val prepareA=prepare(one)
    val w=advance(prepareA,"authorize")
    val late=advance(advance(w,e),"B")
    and {
      advance(advance(advance(prepareA,e),"B"),"authorize").phase=="idle",
      Set("reject","sent","unknown","restart").forall(outcome=>{
        val done=advance(late,outcome)
        done.ready==Set("B") and prepare(advance(done,"tick")).locked==Set("B")
      }),
    }
  }))
  run earlyReplayTest = init.then(take("A")).then(take("prepare")).then(take("authorize")).then(take("pickup"))
    .then(take("B")).then(take("reject")).then(take("prepare")).then(take("authorize"))
    .expect(state.inflight==2 and state.awaiting==1).then(take("sent"))
  run staleReplayTest = init.then(take("A")).then(take("prepare")).then(take("B")).then(take("readA"))
    .then(take("authorize")).expect(state.inflight==0 and state.due==2).then(take("prepare"))
    .then(take("authorize")).expect(state.inflight==2).then(take("sent"))
  run restartReplayTest = init.then(take("A")).then(take("prepare")).then(take("restart")).then(take("B"))
    .then(take("prepare")).then(take("tick")).then(take("prepare")).then(take("authorize"))
    .expect(state.inflight==1 and state.attempts==2).then(take("restart")).then(take("tick"))
    .then(take("prepare")).then(take("authorize")).expect(state.inflight==2).then(take("sent"))
  run exhaustedReplayTest = init.then(take("A")).then(take("prepare")).then(take("reject")).then(take("tick"))
    .then(take("prepare")).then(take("reject")).then(take("tick")).then(take("prepare")).then(take("reject"))
    .then(take("tick")).then(take("prepare")).then(take("A")).then(take("restart")).then(take("prepare"))
    .then(take("B")).then(take("prepare")).then(take("authorize")).then(take("sent")).then(take("pickup"))
    .then(take("tick")).then(take("A")).then(take("B")).then(take("prepare")).expect(state.attempts==4 and state.awaiting==0)
  run lateRollbackReplayTest = init.then(take("A")).then(take("prepare")).then(take("authorize")).then(take("reject"))
    .then(take("tick")).then(take("prepare")).then(take("authorize")).then(take("B")).then(take("reject"))
    .then(take("prepare")).then(take("restart")).then(take("tick")).then(take("prepare")).then(take("authorize"))
    .then(take("C")).then(take("reject")).then(take("tick")).then(take("prepare")).then(take("prepare"))
    .then(take("authorize")).expect(state.inflight==6 and state.attempts==4).then(take("unknown")).then(take("tick"))
    .then(take("restart")).then(take("prepare")).expect(state.due==0 and state.awaiting==3)
  run latePrepareReplayTest = init.then(take("A")).then(take("prepare")).then(take("B")).then(take("reject"))
    .then(take("mail")).then(take("returnMail")).then(take("prepare")).then(take("tick"))
    .then(take("prepare")).then(take("authorize")).expect(state.inflight==1).then(take("unknown"))
    .then(take("restart")).then(take("prepare")).then(take("tick")).then(take("prepare")).then(take("authorize"))
    .expect(state.inflight==2 and state.attempts==3).then(take("sent"))
  run readReplayTest = init.then(take("A")).then(take("prepare")).then(take("reject")).then(take("B"))
    .then(take("readA")).then(take("prepare")).then(take("authorize")).expect(state.inflight==2 and state.awaiting==1)
    .then(take("reject")).then(take("restart")).then(take("prepare")).then(take("pickup")).then(take("A"))
    .then(take("B")).then(take("tick")).then(take("prepare")).expect(state.attempts==2)
  run combinedReplayTest = init.then(take("A")).then(take("B")).then(take("prepare")).then(take("C"))
    .then(take("authorize")).expect(state.inflight==3).then(take("sent")).then(take("prepare")).then(take("pickup"))
    .then(take("tick")).then(take("restart")).then(take("prepare")).expect(state.attempts==1 and state.awaiting==0)
}
