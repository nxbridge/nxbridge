


module takeoverExit {
  pure val bit = Set(false,true)
  pure val platforms = Set("windows","linux","wsl2","darwin")
  pure val processStates = Set("none","alive","dead","unknown")
  pure val proven = Set("not_started","exited","reboot")



  pure def format(os:str):str =
    if (os=="windows") "win-filetime" else if (os=="darwin") "darwin-lstart" else "linux-starttime"
  pure def probe(os:str,tag:str,saved:int,sample:str):str = {
    if (sample=="missing") "dead"
    else if (sample!="present" or saved==0) "unknown"
    else if (saved==1) "alive"
    else if (tag==format(os)) "dead"
    else if (os=="windows" and Set(2,3).contains(saved)) "alive"
    else "unknown"
  }



  type Boot = {captured:bool,scope:str}

  pure val unavailable = Set("machineGone","distroGone")
  pure val away = Set("otherMachine","otherDomain","otherDistro","bootUnknown").union(unavailable)
  pure val scopes = away.union(Set("sameDomain"))

  pure def localDomain(b:Boot):bool = b.scope=="sameDomain"
  pure def priorBoot(os:str,b:Boot,e:str):bool =
    b.captured and localDomain(b) and ((os=="windows" and e=="uptimeDropped") or
      (Set("linux","wsl2","darwin").contains(os) and e=="bootIdChanged"))
  type Endpoint = {wrapper:str,native:str}
  pure def backendDead(ep:Endpoint):bool =
    (if (ep.native=="none") ep.wrapper else ep.native)=="dead"



  type Gate = {protocol:str,stage:str,saved:bool,controller:str}


  pure val builds = Set("old","agyGate","current")
  pure def hasGate(host:str,build:str):bool = build=="current" or (host=="agy" and build=="agyGate")
  pure def negotiate(host:str,client:str,broker:str):str = {
    val request = hasGate(host,client)
    if (not(hasGate(host,broker))) (if (request) "refused" else "legacy")
    else if (not(request)) "denied"
    else if (broker=="agyGate") "oldGated"
    else if (client=="agyGate") "compatible"
    else "gated"
  }
  pure def ready(version:str):Gate =
    {protocol:if (Set("oldGated","compatible").contains(version)) "gated" else version,
      stage:"ready",saved:false,controller:"alive"}

  pure val expected = {lease:1,controller:1,beforeSpawn:true}
  pure val reports = Map("noSpawn"->expected,"otherController"->expected.with("controller",0),
    "otherLease"->expected.with("lease",0),"notStartedReport"->expected.with("beforeSpawn",false))
  pure def exactNoSpawn(g:Gate,e:str):bool =
    if (reports.keys().contains(e))
      g.stage=="ready" and not(g.saved) and g.controller=="alive" and reports.get(e)==expected
    else false
  pure val launchEvents = Set("spawn","noSpawn","claim","ack","sendGo","exec","claimFailed",
    "ended","controllerDenied","controllerExit","restart","lateClaim","entryExit").union(reports.keys())
  pure def launch(g:Gate,e:str):Gate = {
    val closed = g.controller=="dead"
    val wait = g.stage=="waiting"
    val old = g.protocol=="legacy"
    if (e=="controllerExit" and g.controller!="none")
      g.with("controller","dead").with("stage",if (wait or g.stage=="ack") "aborted" else g.stage)
    else if (e=="entryExit" and Set("waiting","ack","go").contains(g.stage)) g.with("stage","aborted")
    else if (e=="exec" and g.stage=="go") g.with("stage","running")
    else if (closed) g
    else if (e=="controllerDenied" and g.controller!="none") g.with("controller","unknown")
    else if (exactNoSpawn(g,e)) g.with("stage","never")
    else if (e=="spawn" and g.stage=="ready" and g.protocol!="refused")
      g.with("stage",if (old) "running" else "waiting")
    else if (e=="claim" and g.controller=="alive" and not(g.saved) and (wait or (old and g.stage=="running"))) g.with("saved",true)
    else if (e=="ack" and wait and g.saved) g.with("stage","ack")
    else if (e=="sendGo" and g.stage=="ack") g.with("stage","go")
    else if (e=="claimFailed" and wait) g.with("stage","aborted")
    else g
  }

  pure def origin(g:Gate):str =
    if (g.saved) "claimed"
    else if (g.protocol=="adopted") "adopted"
    else if (g.stage=="never" or (g.protocol=="gated" and g.controller=="dead")) "absent"
    else "unknown"




  type Holders = {entry:str,native:str,second:str,other:str}
  pure val gone = Set("none","dead")
  pure val empty = {entry:"none",native:"none",second:"none",other:"none"}

  pure val groups = Set("sync","opaque")

  type Box = {kind:str,inspection:str,holder:str,receipt:str,continuous:bool,authority:str,waited:bool}
  pure def container(kind:str):Box = {
    kind:kind,inspection:"unverified",holder:"none",receipt:"none",continuous:false,authority:"none",waited:false
  }


  pure def complete(b:Box):bool =
    b.kind=="job" and b.authority=="recorded" and b.inspection!="busy" and
      (b.receipt=="exact" or (b.inspection=="empty" and b.holder=="alive"))


  pure val groupProofs = Set("registered","remote")
  pure def drained(b:Box,h:Holders):bool =
    (b.kind=="direct" and h.second=="none") or complete(b) or
      (b.kind=="sync" and b.inspection=="empty" and h.second=="none" and
        (h.native=="dead" or (h.native=="none" and b.waited))) or
      (b.kind=="opaque" and groupProofs.contains(b.authority) and b.continuous and Set("empty","controllerOnly").contains(b.inspection) and
        h.entry=="dead" and h.native=="dead" and h.second=="none")

  pure def registrar(b:Box,link:str,live:bool,fresh:bool):bool =
    live and fresh and (link=="ancestor" or
      (b.kind=="job" and b.authority=="recorded" and link=="jobMember" and b.holder=="alive" and b.inspection=="busy") or
      (groups.contains(b.kind) and link=="groupMember" and b.continuous and b.inspection=="busy"))

  pure def register(h:Holders):Holders =
    if (h.native=="none") h.with("native","alive") else h.with("second","alive")


  pure def hasLiveWindow(h:Holders,previous:bool):bool =
    h.other=="alive" or (not(previous) and Set(h.entry,h.native,h.second).contains("alive"))
  pure def verdict(source:str,h:Holders,clear:bool,previous:bool):str = {
    val local = Set(h.entry,h.native,h.second)
    if (hasLiveWindow(h,previous)) "active"
    else if (h.other=="unknown") "unknown"
    else if (previous) "reboot"
    else if (local.contains("unknown")) "unknown"
    else if (source=="absent" and h==empty.with("other",h.other)) "not_started"
    else if (clear and ((source=="claimed" and h.entry=="dead") or (source=="adopted" and h.native=="dead"))) "exited"
    else "unknown"
  }
  type Facts = {current:bool,host:str,os:str,gate:Gate,entryFormat:str,windows:Holders,box:Box,endpoint:Endpoint,
    boot:Boot,previous:bool,bound:str,blockers:Set[str]}
  type Decision = {verdict:str,backendDead:bool,verifiedNativeForCurrentSession:bool}


  pure def verified(f:Facts):bool =
    f.current and localDomain(f.boot) and not(f.previous) and (f.gate.saved or f.gate.protocol=="adopted") and
      ((f.bound=="native" and f.windows.native=="alive") or
        (f.bound=="second" and f.windows.second=="alive") or
        (f.bound=="entry" and f.windows.entry=="alive" and f.gate.stage=="running"))
  pure val unverified = {verdict:"unknown",backendDead:false,verifiedNativeForCurrentSession:false}
  pure def decide(f:Facts):Decision =
    if (not(f.current and localDomain(f.boot))) unverified
    else {verdict:verdict(origin(f.gate),f.windows,drained(f.box,f.windows),f.previous),
      backendDead:backendDead(f.endpoint),verifiedNativeForCurrentSession:verified(f)}




  pure def artifact(b:Box,e:str,released:bool):Box = {
    if (b.kind!="job") b
    else if (e=="transferPath") b.with("authority","transferred")
    else if (e=="writeDone" and b.holder=="alive")
      b.with("receipt",if (b.authority=="recorded") "exact" else "pathOnly").with("inspection","empty")
    else if (e=="oldDone" and b.receipt=="none") b.with("receipt","foreign")
    else if (e=="purge" and released and ((b.authority=="recorded" and b.receipt=="exact") or
        (b.authority=="reserved" and b.receipt=="pathOnly"))) b.with("receipt","none")
    else b
  }
  pure def inspect(b:Box,e:str):Box = {
    if (b.kind=="direct") b
    else if (e=="busy" and b.kind=="job" and b.holder=="none") b.with("holder","alive").with("inspection","busy")
    else if (e=="holderLost" and b.kind=="job") b.with("holder","dead").with("inspection","missing")

    else if (Set("observedEscape","knownEscaped").contains(e) and groups.contains(b.kind)) b.with("kind","opaque").with("continuous",false)
    else if (b.kind=="opaque" and b.inspection=="empty" and e=="busy")
      b.with("inspection","busy").with("continuous",false)
    else if (groups.contains(b.kind) and Set("denied","reused","empty","missing").contains(e))
      b.with("inspection",e).with("continuous",false)
    else if (Set("busy","denied","reused","empty","missing").contains(e)) b.with("inspection",e)
    else artifact(b,e,false)
  }
  pure val nativeLinks = Set("ancestor","jobMember","groupMember","pidOnly","staleMember")


  pure val children = Map("nativeJobChild"->"jobMember","nativeGroupChild"->"groupMember")


  pure val remoteHosts = Set("codexRemote","claudeAttach")
  pure val exact = {official:true,target:true,session:true,generation:true,member:true}

  pure val sightings = Map("remoteChild"->exact,"remoteEntry"->exact,"remoteKnown"->exact,
    "namesake"->exact.with("official",false),"npmLauncher"->exact.with("official",false),
    "wrongEndpoint"->exact.with("target",false),"wrongSession"->exact.with("session",false),
    "oldPid"->exact.with("generation",false),"wrongGroup"->exact.with("member",false))
  pure def remoteProof(f:Facts,e:str):bool =
    if (not(sightings.keys().contains(e))) false
    else sightings.get(e)==exact and remoteHosts.contains(f.host) and f.current and localDomain(f.boot) and
      not(f.previous) and f.gate.protocol=="gated" and f.gate.saved and f.gate.stage=="running" and
      f.entryFormat==format(f.os) and f.gate.controller=="alive" and f.box.kind=="opaque" and
      registrar(f.box,"groupMember",true,true) and
      (e!="remoteEntry" or f.windows.entry=="alive") and (e!="remoteKnown" or f.windows.native=="alive")
  pure def newHolder(f:Facts,e:str):bool = {
    val alive = if (f.windows.entry=="none") f.gate.controller=="alive" else f.windows.entry=="alive"
    if (not(f.current and localDomain(f.boot)) or f.previous or f.gate.stage!="running") false

    else if (sightings.keys().contains(e)) e!="remoteKnown" and remoteProof(f,e)
    else if (e=="registeredEntry") f.gate.saved and f.windows.entry=="alive" and
      Set("agy","claudeChild").contains(f.host) and registrar(f.box,"groupMember",true,true)
    else if (children.keys().contains(e)) f.gate.saved and registrar(f.box,children.get(e),true,true)
    else Set("agy","claudeChild").contains(f.host) and nativeLinks.contains(e) and
      registrar(f.box,e,e!="ancestor" or alive,e!="staleMember")
  }
  pure def windowStep(f:Facts,g:Gate,e:str):Holders = {
    val h = f.windows
    if (e=="otherWindow") h.with("other","alive")
    else if (e=="otherUnknown") h.with("other","unknown")
    else if (e=="otherExit" and h.other!="none") h.with("other","dead")
    else if (f.previous) h
    else if (not(f.gate.saved) and g.saved) h.with("entry","alive")
    else if (newHolder(f,e)) register(h)
    else if (e=="entryExit" and h.entry!="none") h.with("entry","dead")
    else if (e=="entryDenied" and h.entry=="alive") h.with("entry","unknown")
    else if (e=="nativeDenied" and h.native=="alive") h.with("native","unknown")
    else if (e=="secondDenied" and h.second=="alive") h.with("second","unknown")
    else if (e=="nativeExit" and h.native!="none") h.with("native","dead")
    else if (e=="secondExit" and h.second!="none") h.with("second","dead")
    else if (Set("reuse","ticks").contains(e) and Set("alive","unknown").contains(h.entry))
      h.with("entry",probe(f.os,f.entryFormat,if (e=="ticks") 2 else 4,"present"))
    else h
  }


  pure def start(host:str,os:str,version:str,kind:str,captured:bool):Facts = {
    val adopted = Set("codexAdopted","claudeAdopted").contains(host)
    val remote = adopted or host=="codexRemote" or host=="claudeAttach"
    val old = Set("legacy","oldGated","oldAdopted","refused").contains(version)
    val gate = ready(version)

    val erased = version=="oldGated" and kind=="erased"
    val route =
      if (adopted) ready("adopted").with("stage","running").with("controller","none")
      else if (erased) gate.with("stage","running").with("saved",true)
      else gate
    val containment = if (old and not(adopted or (version=="oldGated" and kind=="job"))) "opaque"
      else if (adopted and kind=="missing") "opaque" else kind
    {current:true,host:host,os:os,gate:route,bound:"none",blockers:Set(),
      entryFormat:if (old or version=="compatible") "legacy" else format(os),
      windows:if (erased or (adopted and kind!="missing")) empty.with("native","alive") else empty,
      box:container(containment).with("authority",if (not(old) and containment=="job") "reserved" else "none"),
      boot:{captured:captured and not(old) and platforms.contains(os),scope:"sameDomain"},previous:false,
      endpoint:{wrapper:if (remote) "alive" else "none",native:if (remote) "alive" else "none"}}
  }

  pure def canClaim(f:Facts):bool =
    f.current and localDomain(f.boot) and (f.gate.protocol=="legacy" or
    (if (f.os=="windows") (f.box.kind=="job" and f.box.authority!="transferred" and
      f.box.holder=="alive" and f.box.inspection=="busy")
      else (f.box.kind=="direct" or (groups.contains(f.box.kind) and f.box.continuous and f.box.inspection=="busy"))))
  pure val invalidate = Set("restart","bindingChanged","leaseChanged","otherRebound","brokerHandoff")
  pure def binding(f:Facts,h:Holders,e:str):str = {
    if (invalidate.contains(e) or f.previous) "none"

    else if (newHolder(f,e)) {
      if (not(children.keys().contains(e))) "none"
      else if (f.windows.native=="none") "native" else "second"
    }

    else if (((e=="bindEntry" and f.box.kind=="direct") or e=="nativeEntry") and
      f.gate.saved and f.gate.stage=="running" and h.entry=="alive") "entry"
    else if (e=="bindNative" and h.native=="alive" and f.box.authority!="remote") "native"
    else if (e=="bindSecond" and h.second=="alive" and f.box.authority!="remote") "second"
    else if ((f.bound=="entry" and h.entry!="alive") or (f.bound=="native" and h.native!="alive") or
      (f.bound=="second" and h.second!="alive")) "none"
    else f.bound
  }
  pure def localChange(f:Facts,e:str):Facts = {
    val grant = if (f.previous or (e=="claim" and not(canClaim(f)))) f.gate
      else launch(f.gate,if (e=="terminalClosed") "controllerExit" else e)
    val h = windowStep(f,grant,e)
    val g = if (e!="entryExit" and h.entry=="dead" and f.windows.entry!="dead") launch(grant,"entryExit") else grant
    val b = if (f.box.kind=="job" and not(f.gate.saved) and g.saved) f.box.with("authority","recorded")

    else if (f.os!="windows" and f.box.kind=="direct" and newHolder(f,e))
      f.box.with("kind","opaque").with("continuous",false)

      else if (remoteProof(f,e) and h.second=="none") f.box.with("authority","remote")

    else if (f.box.kind=="opaque" and g.protocol=="gated" and g.saved and f.entryFormat!="legacy" and f.box.continuous and
      f.box.inspection=="busy" and h.native=="alive" and h.second=="none" and
      ((Set("groupMember","registeredEntry").contains(e) and newHolder(f,e)) or
        (e=="registeredInGroup" and Set("agy","claudeChild").contains(f.host))))
      f.box.with("authority","registered")


    else if (f.box.kind=="opaque" and f.box.continuous and groupProofs.contains(f.box.authority) and
      h.entry=="dead" and h.native=="dead" and h.second=="none" and
      ((Set("empty","controllerOnly").contains(e) and g.controller=="alive") or
        (e=="empty" and f.box.inspection=="empty" and g.controller=="dead") or
        (e=="terminalClosed" and f.gate.controller=="alive" and g.controller=="dead")))
      f.box.with("inspection",if (e=="controllerOnly") e else "empty")

    else if (e=="terminalClosed" and f.box.kind=="opaque") inspect(f.box,"empty")

    else if (e=="entryLeaderGone" and groups.contains(f.box.kind)) f.box.with("inspection","busy").with("continuous",false)

    else if (e=="waitedEntry" and f.box.kind=="sync" and g.saved and g.controller=="alive" and h.entry=="dead")
      f.box.with("waited",true)

    else if (groups.contains(f.box.kind) and (g.controller=="unknown" or (g.controller=="dead" and f.box.inspection!="empty")))
      inspect(f.box,e).with("continuous",false)
    else if (e=="anchor" and g.stage=="waiting" and not(g.saved) and g.controller=="alive" and
      groups.contains(f.box.kind) and f.box.inspection=="unverified")
      f.box.with("continuous",true).with("inspection","busy") else inspect(f.box,e)
    val ep = f.endpoint
    val endpoint =
      if (e=="wrapperExit" and ep.wrapper!="none") ep.with("wrapper","dead")
      else if (e=="serverExit" and ep.native!="none") ep.with("native","dead")
      else if (e=="serverDenied" and ep.native=="alive") ep.with("native","unknown")
      else if (e=="nativeOnly") ep.with("wrapper","none")
      else ep

    if (not(f.previous) and priorBoot(f.os,f.boot,e))
      { ...f,previous:true,bound:"none",gate:launch(g,"controllerExit"),box:inspect(b,"holderLost").with("continuous",false) }
    else { ...f,gate:g,windows:h,box:b,endpoint:endpoint,bound:binding(f,h,e) }
  }

  pure val blockers = Set("successor","settingsPending","effectPending")
  pure val discharges = Map("settingsSettled"->"settingsPending","effectSettled"->"effectPending")


  pure def change(f:Facts,e:str):Facts = {

    if (e=="leaseChanged") { ...f,current:false,previous:false,bound:"none" }
    else if (not(f.current)) f

    else if (e=="otherRegistered" and not(Set("alive","unknown").contains(f.windows.other)))
      f.with("windows",f.windows.with("other","unknown"))
    else if (blockers.contains(e)) f.with("blockers",f.blockers.union(Set(e)))
    else if (discharges.keys().contains(e)) f.with("blockers",f.blockers.exclude(Set(discharges.get(e))))
    else if (scopes.contains(e)) {
      if (e==f.boot.scope) f
      else { ...f,boot:f.boot.with("scope",e),bound:"none",box:f.box.with("continuous",false) }
    }
    else if (localDomain(f.boot)) localChange(f,e)
    else f
  }





  type Watch = {pending:Decision,applied:Decision,age:int,declared:bool}
  pure val none = {verdict:"none",backendDead:false,verifiedNativeForCurrentSession:false}
  pure val idle = {pending:none,applied:none,age:-1,declared:false}
  pure def retired(w:Watch):bool = proven.contains(w.applied.verdict)
  pure def visible(w:Watch):bool = w.age>=300000 and not(retired(w))
  pure def needsEvidence(d:Decision):bool =
    d.verdict=="unknown" or (d.verdict=="active" and not(d.verifiedNativeForCurrentSession))
  pure def waitingSince(w:Watch):int = if (w.age<0) 0 else w.age
  pure def accept(w:Watch,d:Decision):Watch =
    { ...w,pending:none,applied:d,age:if (needsEvidence(d) or (w.declared and not(proven.contains(d.verdict)))) waitingSince(w) else -1 }
  pure def observe(w:Watch,d:Decision,e:str,changed:bool):Watch = {
    if (retired(w)) w
    else if (changed) w.with("pending",none).with("applied",none)
    else if (e=="defer" or e=="settleFailed") w.with("pending",none).with("age",waitingSince(w))
    else if (e=="capture") w.with("pending",d).with("age",waitingSince(w))
    else if (e=="commit" and w.pending!=none) accept(w,w.pending)
    else if (e=="patrol") accept(w,d)
    else if (e=="almost" and w.age>=0 and w.age<300000) w.with("age",if (w.age==0) 299999 else 300000)
    else if (e=="almostHour" and w.age>=0 and w.age<3600000) w.with("age",3599999)
    else if (e=="tick" and w.age>=0 and w.age<3600000) w.with("age",w.age+1)
    else w
  }


  pure def impossible(f:Facts):bool =
    unavailable.contains(f.boot.scope) or
    (f.gate.protocol=="legacy" and not(f.gate.saved) and f.gate.controller=="none") or
    (f.box.kind=="opaque" and (f.gate.saved or f.gate.protocol=="adopted")) or
    (localDomain(f.boot) and (
      (f.gate.protocol=="legacy" and not(f.gate.saved) and f.gate.controller=="dead") or
      (f.box.kind=="job" and f.box.holder=="dead" and not(complete(f.box))) or
      (f.box.kind=="sync" and f.gate.controller=="dead" and not(f.box.waited) and f.windows.native=="none")))

  pure def hintDelay(f:Facts,d:Decision):int = {
    val positive=localDomain(f.boot) and (f.gate.controller=="alive" or f.box.inspection=="busy" or f.box.holder=="alive")
    if (not(f.current) or d.verdict!="unknown" or positive or Set("alive","unknown").contains(f.windows.other)) -1

    else if (localDomain(f.boot) and not(f.previous) and f.gate.protocol=="gated" and f.gate.saved and
      f.entryFormat!="legacy" and f.gate.controller=="dead" and f.box.kind=="opaque" and
      f.box.inspection=="empty" and f.windows.entry=="dead" and gone.contains(f.windows.native) and
      gone.contains(f.windows.second) and not(drained(f.box,f.windows))) 0
    else if (impossible(f)) 300000 else 3600000
  }
  type Frame = {facts:Facts,decision:Decision,watch:Watch,visible:bool,hintAfterMs:int}
  pure def frame(f:Facts,w:Watch):Frame =
    {
      val d=decide(f)
      val delay=hintDelay(f,d)
      val actionable=delay==0 and w.applied.verdict=="unknown" and not(w.declared) and f.blockers==Set()
      {facts:f,decision:d,watch:w,visible:visible(w) or actionable,hintAfterMs:delay}
    }


  type Assertion = {database:int,lease:int,token:int,fresh:bool}
  pure val user = {database:1,lease:1,token:1,fresh:true}
  pure val assertions = Map("assertExit"->user,"agentAssert"->user,
    "foreignDatabase"->user.with("database",0),"missingToken"->user.with("token",-1),
    "oldLeaseAssert"->user.with("lease",0),"wrongToken"->user.with("token",0),"oldProbe"->user.with("fresh",false))
  pure def canAssert(s:Frame,a:Assertion):bool = {
    val f=s.facts

    a==user and f.current and not(retired(s.watch) or s.watch.declared) and f.blockers==Set() and
      not(Set("waiting","ack","go").contains(f.gate.stage)) and s.hintAfterMs>=0 and s.watch.age>=s.hintAfterMs and
      (s.hintAfterMs!=0 or s.watch.applied.verdict=="unknown")
  }


  pure val gateActions = Set("claim","ack","sendGo")

  pure def sampled(s:Frame,e:str,source:str):Frame = {
    val f = s.facts
    val w = s.watch
    if (source!=f.boot.scope or not(f.current)) s
    else if (e=="leaseChanged") frame(change(f,e),idle)
    else if (w.declared and gateActions.contains(e)) s
    else if (assertions.keys().contains(e)) {

      if (canAssert(s,assertions.get(e))) frame(f,w.with("declared",true).with("pending",none)) else s
    }
    else if (retired(w) and not(scopes.contains(e))) {
      if (localDomain(f.boot)) frame(f.with("box",artifact(f.box,e,true)),w) else s
    }
    else {
      val t = change(f,e)
      frame(t,observe(w,s.decision,e,t!=f or invalidate.contains(e) or newHolder(f,e)))
    }
  }
  pure def advance(s:Frame,e:str):Frame = sampled(s,e,s.facts.boot.scope)
  pure val events = launchEvents.union(nativeLinks).union(children.keys()).union(invalidate).union(scopes).union(assertions.keys())
    .union(blockers).union(discharges.keys()).union(sightings.keys())
    .union(Set("capture","commit","staleCommit","defer","patrol","almost","almostHour","tick",
    "anchor","busy","denied","reused","empty","missing","observedEscape","holderLost","writeDone","oldDone","purge","stalePurge",
    "registeredInGroup","registeredEntry","controllerOnly","terminalClosed","entryLeaderGone","knownEscaped",
    "bindEntry","nativeEntry","wrapperOnly","bindNative","bindSecond","settleFailed","transferPath","waitedEntry",
    "entryDenied","nativeDenied","secondDenied","nativeExit","secondExit","otherWindow","otherRegistered","otherExit","otherUnknown","reuse","ticks","sameRegistration",
    "wrapperExit","serverExit","serverDenied","nativeOnly","wallClock","uptimeDropped","bootIdChanged"))


  pure val hosts = Set("agy","codexRemote","claudeChild","claudeAttach")
  pure val combinations = tuples(hosts,builds,builds)
  pure val initialGates = combinations.map(((h,c,b))=>negotiate(h,c,b)).filter(p=>p!="denied").map(p=>ready(p))
    .union(Set(ready("legacy").with("controller","none")))
  pure def extend(xs:Set[Gate]):Set[Gate] =
    xs.union(xs.map(g=>launchEvents.map(e=>launch(g,e))).flatten())
  pure val gates = 1.to(7).fold(initialGates,(xs,_)=>extend(xs))
  pure def lawful(g:Gate,e:str):bool = {
    val t = launch(g,e)
    all {
      t.protocol==g.protocol,
      g.saved implies t.saved,
      (not(g.saved) and t.saved) implies (e=="claim" and g.controller=="alive"),
      (t.protocol=="gated" and Set("ack","go","running").contains(t.stage)) implies t.saved,
      (g.stage!="running" and t.stage=="running" and t.protocol=="gated") implies
        (g.stage=="go" and e=="exec" and g.saved),
      t.protocol=="refused" implies (not(t.saved) and Set("ready","never").contains(t.stage)),
      (t.protocol=="legacy" and t.stage=="running" and not(t.saved)) implies origin(t)=="unknown",
      (t.protocol=="gated" and t.controller=="dead" and not(t.saved)) implies origin(t)=="absent",
      origin(g)=="absent" implies (origin(t)=="absent" and Set("ready","aborted","never").contains(t.stage)),
      (g.saved and e=="controllerExit") implies origin(t)=="claimed",
      (e=="claimFailed" and g.stage=="waiting") implies (t.stage=="aborted" and t.saved==g.saved),
      (e=="entryExit" and Set("waiting","ack","go").contains(g.stage)) implies t.stage=="aborted",
      (t.stage=="never" and g.stage!="never") implies
        (e=="noSpawn" and g.controller=="alive" and g.stage=="ready" and not(g.saved)),
      (t.protocol=="legacy" and origin(t)=="absent") implies t.stage=="never",
      Set("otherController","otherLease","notStartedReport","ended","restart","lateClaim").contains(e) implies t==g,
    }
  }


  pure def identitySafe(os:str,tag:str,id:int,sample:str):bool = {
    val s = probe(os,tag,id,sample)
    all {
      (s=="dead" and sample!="missing") implies (sample=="present" and tag==format(os) and id>1),
      sample=="missing" implies s=="dead",
      (sample=="present" and tag==format(os) and id>1) implies s=="dead",
      (sample=="present" and id==1) implies s=="alive",
      (sample=="present" and tag=="legacy" and os=="windows" and Set(2,3).contains(id)) implies s=="alive",
      (sample=="present" and tag!=format(os) and id==4) implies s=="unknown",
      (sample=="denied" or sample=="timeout" or (sample=="present" and id==0)) implies s=="unknown",
    }
  }
  pure val holders = tuples(processStates,processStates,processStates,processStates)
    .map(((a,n,s,o))=>{entry:a,native:n,second:s,other:o})
  pure def safe(source:str,h:Holders,clear:bool,previous:bool):bool = {
    val d = verdict(source,h,clear,previous)
    val known = gone.contains(h.entry) and gone.contains(h.native) and gone.contains(h.second)
    val sibling = gone.contains(h.other)
    val observed = (source=="claimed" and h.entry=="dead") or (source=="adopted" and h.native=="dead")
    val noSpawn = source=="absent" and h.entry=="none" and h.native=="none" and h.second=="none"
    all {
      proven.contains(d) implies (sibling and (previous or (known and (noSpawn or (clear and observed))))),
      (sibling and previous) implies d=="reboot",
      (not(previous) and sibling and known and clear and observed) implies d=="exited",
      (not(previous) and sibling and noSpawn) implies d=="not_started",
      (h.other=="alive" or (not(previous) and Set(h.entry,h.native,h.second).contains("alive"))) implies d=="active",
      (not(previous) and sibling and known and source=="unknown") implies d=="unknown",
      (not(previous) and not(clear) and known and sibling and observed) implies d=="unknown",
    }
  }
  pure val kinds = Set("direct","job","sync","opaque")
  pure val boxes = tuples(kinds,Set("empty","busy","denied","reused","missing","unverified"),
    processStates,Set("none","exact","foreign"),bit)
    .map(((k,i,h,r,a))=>{kind:k,inspection:i,holder:h,receipt:r,continuous:a,authority:"recorded",waited:false})
  pure def boxSafe(b:Box):bool = {
    val confirmed = empty.with("entry","dead").with("native","dead")
    val record = artifact(b,"purge",true)
    all {
      b.kind=="opaque" implies not(drained(b,confirmed)),
      b.kind=="opaque" implies {
        val registered=b.with("authority","registered")
        all {
          drained(registered,confirmed)==(b.continuous and b.inspection=="empty"),
          not(drained(registered,confirmed.with("second","dead"))),
          not(drained(registered,confirmed.with("entry","alive"))),
          Set("none","alive","unknown").forall(s=>not(drained(registered,confirmed.with("native",s)))),
          not(drained(inspect(registered,"observedEscape"),confirmed)),
        }
      },
      b.kind=="opaque" implies not(drained(b.with("waited",true),empty)),
      b.kind=="sync" implies all {
        drained(b,confirmed)==(b.inspection=="empty"),
        not(drained(b,confirmed.with("native","none"))),
        drained(b.with("waited",true),confirmed.with("native","none"))==(b.inspection=="empty"),
        not(drained(b,confirmed.with("second","dead"))),
        not(drained(inspect(inspect(b,"observedEscape"),"empty"),confirmed)),
      },
      b.kind=="direct" implies (drained(b,empty.with("entry","dead")) and not(drained(b,confirmed.with("second","dead")))),
      b.kind=="job" implies all {
        (b.receipt!="exact" and (b.holder!="alive" or b.inspection!="empty")) implies not(drained(b,confirmed)),
        (b.receipt=="exact" and b.inspection!="busy") implies drained(b,confirmed),
        (b.holder=="alive" and b.inspection=="empty") implies drained(b,confirmed),
        b.inspection=="busy" implies not(drained(b,confirmed)),
        record.receipt==(if (b.receipt=="exact") "none" else b.receipt),
      },
      artifact(b,"purge",false)==b,
      artifact(b,"stalePurge",true)==b,
      artifact(record,"purge",true)==record,
      registrar(b,"jobMember",true,true)==(b.kind=="job" and b.holder=="alive" and b.inspection=="busy"),
      registrar(b,"groupMember",true,true)==(groups.contains(b.kind) and b.continuous and b.inspection=="busy"),
      not(registrar(inspect(inspect(b,"reused"),"busy"),"groupMember",true,true)),
      nativeLinks.forall(l=>not(registrar(b,l,true,false)) and not(registrar(b,l,false,true))),
    }
  }
  pure def monotone(h:Holders):bool = {
    val t = register(h)
    all {
      t.entry==h.entry and t.other==h.other,
      h.native!="none" implies (t.native==h.native and t.second=="alive"),
      h.native=="none" implies (t.native=="alive" and t.second==h.second),
      verdict("claimed",t,true,false)=="active",
    }
  }

  pure def progress(d:Decision,age:int):bool = {
    val w = idle.with("age",age)
    val started = w.with("age",if (age<0) 0 else age)
    val pending = observe(w,d,"capture",false)
    val fresh = observe(pending,d,"commit",false)
    val stale = observe(pending,d,"otherWindow",true)
    val retried = observe(stale,d,"patrol",false)
    all {
      not(retired(pending)),
      observe(stale,d,"commit",false)==started,
      observe(pending,d,"staleCommit",false)==pending,
      observe(pending,d,"defer",false)==started,
      observe(pending,d,"settleFailed",false)==started,
      fresh==retried and fresh.applied==d,
      retired(fresh)==proven.contains(d.verdict),
      (d.verdict=="unknown" or (d.verdict=="active" and not(d.verifiedNativeForCurrentSession))) implies
        (fresh.age==started.age and visible(fresh)==(age>=300000)),
      (retired(fresh) or d.verifiedNativeForCurrentSession) implies (not(visible(fresh)) and fresh.age<0),
    }
  }
  pure def deadline(backend:bool):bool = {
    val u = {verdict:"unknown",backendDead:backend,verifiedNativeForCurrentSession:false}
    val first = observe(idle,u,"patrol",false)
    val early = observe(first,u,"almost",false)
    val restarted = observe(early,u,"restart",true)
    val later = observe(restarted,u.with("backendDead",not(backend)),"patrol",false)
    val due = observe(later,u,"tick",false)
    all {
      first.age==0 and later.age==299999 and not(visible(later)),
      visible(due) and due.age==300000 and not(retired(due)),
      visible(observe(due,u,"patrol",false)),
      visible(observe(due,u.with("verdict","active"),"patrol",false)),
      not(visible(observe(due,u.with("verdict","active").with("verifiedNativeForCurrentSession",true),"patrol",false))),
    }
  }


  pure def isolation(f:Facts,scope:str):bool = {
    val outside=advance(advance(frame(f,idle),"capture"),scope)
    val late=advance(outside,"commit")
    val due=advance(advance(advance(late,"patrol"),"almost"),"tick")
    val home=advance(advance(due,"capture"),"sameDomain")
    val retried=advance(home,"commit")
    all {
      outside.decision==unverified and not(verified(outside.facts) or canClaim(outside.facts)),
      late.watch.pending==none and late.watch.applied==none and due.visible and due.watch.applied==unverified,
      events.exclude(scopes.union(blockers).union(discharges.keys()).union(Set("leaseChanged","otherRegistered")))
        .forall(e=>change(outside.facts,e)==outside.facts),
      events.forall(e=>sampled(home,e,scope)==home),
      retried.watch.pending==none and retried.watch.applied==none and retried.visible,
      retried.facts==f.with("bound","none").with("box",f.box.with("continuous",false)),
      retried.decision.verdict==decide(f).verdict and not(retried.decision.verifiedNativeForCurrentSession),
    }
  }
  pure def replacement(f:Facts):bool = {
    val pending=advance(frame(f,idle),"capture")
    val gone=advance(pending,"leaseChanged")
    all {
      proven.contains(pending.watch.pending.verdict),
      not(gone.facts.current or gone.facts.previous or verified(gone.facts) or canClaim(gone.facts)),
      gone.decision==unverified and gone.watch==idle,
      events.forall(e=>advance(gone,e)==gone),
    }
  }

  pure def passive(s:Frame):bool = {
    val plain=frame(s.facts,s.watch.with("declared",false))
    all {
      s.watch.declared and not(retired(s.watch) or canAssert(s,user) or s.decision.verifiedNativeForCurrentSession),
      s.watch.pending==none and s.decision.verdict=="unknown",
      assertions.keys().union(gateActions).forall(e=>advance(s,e)==s),
      events.exclude(assertions.keys().union(gateActions)).forall(e=>{
        val after=advance(s,e)
        val before=advance(plain,e)
        after==frame(before.facts,before.watch.with("declared",e!="leaseChanged"))
      }),
    }
  }

  pure def sealedGate(version:str):bool = {
    val readyFrame=frame(start("codexRemote","linux",version,"direct",true),idle.with("age",3600000))
    val declared=advance(advance(readyFrame,"otherMachine"),"assertExit")
    val spawned=advance(advance(advance(declared,"restart"),"sameDomain"),"spawn")
    val denied=advance(advance(advance(spawned,"claim"),"ack"),"sendGo")
    val closed=advance(advance(denied,"controllerExit"),"patrol")
    all {
      passive(declared) and passive(spawned),
      spawned.facts.gate.stage==(if (version=="legacy") "running" else "waiting"),
      denied==spawned and not(denied.facts.gate.saved) and advance(denied,"exec")==denied,
      closed.watch.declared and retired(closed.watch)==(version=="gated"),
    }
  }
  pure def assertionCase(f:Facts,expectedDelay:int,permanent:bool):bool = {
    val started=advance(frame(f,idle),"patrol")
    val early=advance(started,"almost")
    val five=advance(early,"tick")
    val restart=advance(five,"restart")
    val before=advance(advance(restart,"patrol"),"almostHour")
    val hour=advance(before,"tick")
    val accepted=advance(advance(hour,"capture"),"assertExit")
    val pending=advance(advance(hour,"settingsPending"),"effectPending")
    all {
      started.hintAfterMs==expectedDelay, canAssert(early,user)==(expectedDelay==0),
      (expectedDelay==0) implies not(canAssert(restart,user)),
      canAssert(five,user)==(expectedDelay<=300000), canAssert(before,user)==(expectedDelay<=300000), canAssert(hour,user),
      assertions.keys().exclude(Set("assertExit","agentAssert")).forall(e=>advance(hour,e)==hour),
      Set(early,five,restart,before,hour,pending,accepted).forall(s=>advance(s,"agentAssert")==advance(s,"assertExit")),
      blockers.union(Set("otherWindow","otherUnknown","otherRegistered","leaseChanged"))
        .forall(e=>not(canAssert(advance(hour,e),user))),
      away.forall(q=>{
        val outside=advance(hour,q)
        all {
          canAssert(advance(five,q),user)==(permanent or unavailable.contains(q)),
          canAssert(outside,user) and advance(outside,"foreignDatabase")==outside,
          not(canAssert(advance(advance(hour,"otherWindow"),q),user)),
          not(canAssert(advance(outside,"otherRegistered"),user)),
          blockers.forall(e=>{
            val blocked=advance(outside,e)
            not(canAssert(blocked,user) or canAssert(advance(blocked,"sameDomain"),user))
          }),
        }
      }),
      not(canAssert(advance(pending,"effectSettled"),user) or canAssert(advance(pending,"settingsSettled"),user)),
      canAssert(advance(advance(pending,"settingsSettled"),"effectSettled"),user)==(expectedDelay!=0),
      canAssert(advance(advance(advance(pending,"settingsSettled"),"effectSettled"),"patrol"),user),
      accepted==frame(hour.facts,hour.watch.with("declared",true)) and passive(accepted),
      advance(accepted,"commit")==accepted and passive(advance(advance(accepted,"restart"),"patrol")),
    }
  }
  pure def staleLiveCase(f:Facts):bool = {
    val home=frame(f,idle.with("age",3600000))
    all {
      not(canAssert(home,user)),
      away.forall(q=>{
        val foreign=advance(home,q)
        val declared=advance(foreign,"assertExit")
        val resumed=advance(advance(advance(declared,"restart"),"sameDomain"),"patrol")
        all {
          foreign.hintAfterMs==(if (unavailable.contains(q)) 300000 else 3600000),
          canAssert(foreign,user) and declared.watch.declared and not(retired(declared.watch)),
          declared.facts==foreign.facts and declared.decision==unverified,
          resumed.watch.declared and resumed.watch.applied.verdict=="active" and not(retired(resumed.watch)),
          not(canAssert(resumed,user)),
          blockers.union(Set("otherRegistered")).forall(e=>not(canAssert(advance(foreign,e),user))),
        }
      }),
    }
  }

  pure def containerBinding(host:str,os:str):bool = {
    val win=os=="windows"
    val waiting=change(start(host,os,"gated",if (win) "job" else "sync",true),"spawn")
    val saved=change(change(waiting,if (win) "busy" else "anchor"),"claim")
    val wrapper=change(change(change(saved,"ack"),"sendGo"),"exec")
    val child=if (win) "nativeJobChild" else "nativeGroupChild"
    val nested=change(wrapper,child)
    val lost=change(wrapper,if (win) "holderLost" else "reused")
    val direct=change(wrapper,"nativeEntry")
    val later=change(nested,"entryExit")
    all {
      not(verified(change(saved,"nativeEntry")) or verified(change(wrapper,"bindEntry")) or verified(change(wrapper,"wrapperOnly"))),
      not(verified(change(change(lost,"busy"),child))),
      verified(direct) and not(verified(change(direct,"entryExit"))),
      verified(nested) and verified(later) and later.windows.native=="alive",
      not(verified(change(later,"nativeExit"))),
      not(visible(observe(idle.with("age",300000),decide(nested),"patrol",false))),
    }
  }

  pure def cycle(host:str,os:str):bool = {
    val kind = if (os=="windows") "job" else "direct"
    val waiting = change(start(host,os,negotiate(host,"current","current"),kind,true),"spawn")
    val saved = change(change(waiting,"busy"),"claim")
    val running = change(change(change(saved,"ack"),"sendGo"),"exec")
    val native = change(change(running,"ancestor"),"bindNative")
    val drainedChild = change(change(change(change(native,"entryExit"),"nativeExit"),"controllerExit"),"empty")
    val closed = change(change(running,"entryExit"),"empty")
    val pending = advance(frame(closed,idle),"capture")
    val late = advance(advance(pending,"otherWindow"),"commit")
    val legacy = change(start(host,os,negotiate(host,"old","old"),"opaque",true),"spawn")
    all {
      decide(change(waiting,"controllerExit")).verdict=="not_started",
      (os=="windows") implies (not(change(waiting,"claim").gate.saved) and
        not(change(change(change(waiting,"busy"),"holderLost"),"claim").gate.saved)),
      saved.gate.saved and running.gate.stage=="running",
      not(verified(saved) or verified(running) or verified(late.facts)),
      verified(native)==Set("agy","claudeChild").contains(host),
      (os!="windows" and verified(native)) implies
        (drainedChild.box.kind=="opaque" and decide(drainedChild).verdict=="unknown"),
      (os=="windows") implies (drainedChild.box.kind=="job" and decide(drainedChild).verdict=="exited"),
      containerBinding(host,os),
      replacement(closed) and replacement(change(running,if (os=="windows") "uptimeDropped" else "bootIdChanged")),
      away.forall(scope=>isolation(native,scope) and isolation(closed,scope)),
      not(proven.contains(decide(change(saved,"controllerExit")).verdict)),
      decide(change(running,"serverExit")).verdict=="active",
      pending.watch.pending.verdict=="exited" and not(retired(late.watch)),
      advance(late,"patrol").watch.applied.verdict=="active",
      retired(advance(advance(late,"otherExit"),"patrol").watch),
      decide(change(change(legacy,"ended"),"controllerExit")).verdict=="unknown",
      invalidate.forall(e=>not(retired(advance(advance(pending,e),"commit").watch))),
    }
  }

  pure def syncCycle(host:str,os:str,kind:str):bool = {
    val waiting = change(start(host,os,"gated",kind,true),"spawn")
    val saved = change(change(waiting,"anchor"),"claim")
    val running = change(change(change(saved,"ack"),"sendGo"),"exec")
    val exited = change(running,"entryExit")
    val unconfirmed = change(change(change(exited,"ended"),"controllerExit"),"empty")
    val confirmed = change(change(change(exited,"waitedEntry"),"controllerExit"),"empty")
    val escaped = change(confirmed,"observedEscape")
    all {
      running.gate.stage=="running" and not(verified(running)),
      decide(unconfirmed).verdict=="unknown" and decide(escaped).verdict=="unknown",
      (decide(confirmed).verdict=="exited")==(kind=="sync"),
      not(change(unconfirmed,"waitedEntry").box.waited),
      not(verified(change(running,"bindEntry"))),
    }
  }

  pure def handshake(host:str,c:str,b:str):bool = {
    val p = negotiate(host,c,b)
    all {
      (b=="current" and c=="old") implies p=="denied",
      (host=="agy" and b=="agyGate" and c=="old") implies p=="denied",
      (host=="agy" and b=="current" and c=="agyGate") implies p=="compatible",
      (host!="agy" and b=="current" and c=="agyGate") implies p=="denied",
      (host=="agy" and b=="agyGate" and c!="old") implies p=="oldGated",
      (b=="current" and c=="current") implies p=="gated",
      (b=="old" and c=="current") implies p=="refused",
      p=="legacy" implies (b!="current" and c!="current" and (host!="agy" or (b=="old" and c=="old"))),
    }
  }
  pure def bootCase(os:str,version:str,captured:bool,scope:str):bool = {
    val f = start("agy",os,version,"opaque",captured)
    val before = change(f,scope)
    val id = change(before,"bootIdChanged")
    val rollback = change(before,"uptimeDropped")
    val eligible = captured and scope=="sameDomain" and Set("gated","compatible").contains(version)
    all {
      f.boot.captured==before.boot.captured and before.boot.captured==id.boot.captured,
      (decide(id).verdict=="reboot")==(eligible and Set("linux","wsl2","darwin").contains(os)),
      (decide(rollback).verdict=="reboot")==(eligible and os=="windows"),
      not(change(before,"wallClock").previous),
      not(eligible) implies (decide(id).verdict=="unknown" and decide(rollback).verdict=="unknown"),
    }
  }
  pure def receiptCase(owner:str):bool = {
    val b = container("job").with("authority",owner).with("holder","alive")
    val receipt = artifact(b,"writeDone",true)
    val transferred = artifact(receipt,"transferPath",true)
    all {
      complete(receipt)==(owner=="recorded"),
      artifact(receipt,"purge",false)==receipt,
      (artifact(receipt,"purge",true).receipt=="none")==Set("reserved","recorded").contains(owner),
      artifact(transferred,"purge",true)==transferred and not(complete(transferred)),
    }
  }
  var state:Frame
  var event:str
  action openWindow(host:str,os:str,protocol:str,kind:str):bool = all {
    state'=frame(start(host,os,protocol,kind,true),idle),event'="init"
  }
  action unmeasured = all {state'=frame(start("agy","linux","gated","opaque",false),idle),event'="init"}
  action init = openWindow("codexRemote","linux","gated","direct")
  action take(e:str):bool = all {state'=advance(state,e),event'=e}
  action delayed(e:str,source:str):bool = all {state'=sampled(state,e,source),event'=e}
  action step = {
    nondet e = events.oneOf()
    any { take(e), { nondet source = away.oneOf() delayed(e,source) } }
  }

  run closureTest = init.expect(extend(gates)==gates and gates.forall(g=>launchEvents.forall(e=>lawful(g,e))) and
    combinations.forall(((h,c,b))=>handshake(h,c,b)) and
    gates.exists(g=>g.protocol=="gated" and g.saved and g.controller=="dead" and g.stage=="running") and
    gates.exists(g=>g.stage=="aborted" and g.saved) and gates.exists(g=>g.protocol=="legacy" and g.stage=="running" and not(g.saved)) and
    platforms.forall(os=>cycle("agy",os) and cycle("codexRemote",os) and
      cycle(if (Set("linux","wsl2").contains(os)) "claudeChild" else "claudeAttach",os)))
  run identityTest = init.expect(
    tuples(platforms,Set("legacy","linux-starttime","darwin-lstart","win-filetime"),0.to(4),Set("missing","present","timeout","denied"))
      .forall(((os,tag,id,s))=>identitySafe(os,tag,id,s)) and
    processStates.forall(w=>processStates.forall(n=>
      backendDead({wrapper:w,native:n})==(n=="dead" or (n=="none" and w=="dead")))))
  run bootTest = init.expect(tuples(platforms.union(Set("wsl1")),Set("gated","legacy","oldGated","compatible"),bit,scopes)
    .forall(((o,v,c,s))=>bootCase(o,v,c,s)))
  run assertionTest = init.expect({
    val old=change(change(start("agy","linux","legacy","opaque",false),"spawn"),"controllerExit")
    val saved=change(change(start("codexRemote","linux","gated","direct",true),"spawn"),"claim")
    val running=change(change(change(saved,"ack"),"sendGo"),"exec")
    val closed=change(running,"controllerExit")
    val waiting=change(start("agy","linux","legacy","opaque",false),"controllerDenied")
    val forgotten=old.with("gate",old.gate.with("controller","none"))
    val job=change(change(change(start("agy","windows","gated","job",true),"spawn"),"busy"),"claim")
    val activeJob=change(change(change(job,"ack"),"sendGo"),"exec")
    val deadHolder=change(change(change(activeJob,"holderLost"),"entryExit"),"controllerExit")
    val sync=change(change(change(start("claudeAttach","darwin","gated","sync",true),"spawn"),"anchor"),"claim")
    val activeSync=change(change(change(sync,"ack"),"sendGo"),"exec")
    val missedWait=change(change(change(activeSync,"entryExit"),"controllerExit"),"empty")
    sealedGate("legacy") and sealedGate("gated") and
      assertionCase(old,300000,false) and assertionCase(forgotten,300000,true) and assertionCase(waiting,3600000,false) and
      assertionCase(change(closed,"entryDenied"),3600000,false) and assertionCase(deadHolder,300000,false) and
      assertionCase(missedWait,300000,false) and assertionCase(change(missedWait,"observedEscape"),0,true) and
      assertionCase(start("codexAdopted","windows","oldAdopted","missing",false),300000,true) and
      staleLiveCase(closed) and staleLiveCase(running) and staleLiveCase(activeJob) and staleLiveCase(activeSync) and
      scopes.forall(q=>Set(job,saved,change(saved,"ack"),change(change(saved,"ack"),"sendGo"))
        .forall(f=>not(canAssert(frame(change(f,q),idle.with("age",3600000)),user))))
  })
  run remoteProofTest = init.expect(hosts.forall(host=>{
    val waiting=change(change(start(host,"linux","gated","opaque",true),"spawn"),"anchor")
    val claimed=change(waiting,"claim")
    val running=change(change(change(claimed,"ack"),"sendGo"),"exec")
    sightings.keys().forall(e=>{
      val seen=change(running,e)
      val allowed=remoteHosts.contains(host) and Set("remoteChild","remoteEntry").contains(e)
      val ended=change(change(change(seen,"entryExit"),"nativeExit"),"empty")
      all {
        (seen.box.authority=="remote")==allowed,
        (decide(ended).verdict=="exited")==allowed,
        not(verified(seen) or verified(change(seen,"bindNative")) or verified(ended)),
        not(decide(change(ended,"controllerDenied")).verdict=="exited"),
        Set(claimed,change(running,"leaseChanged"),change(running,"knownEscaped"),
          change(running,"reused"),change(running,"otherMachine"),change(running,"controllerExit"),
          running.with("entryFormat","legacy")).forall(s=>not(remoteProof(s,e))),
      }
    })
  }))
  run containersTest = init.expect(boxes.forall(b=>boxSafe(b)) and holders.forall(h=>monotone(h)) and
    Set("recorded","reserved","none","transferred").forall(o=>receiptCase(o)) and
    tuples(hosts,Set("linux","wsl2","darwin"),groups).forall(((h,o,k))=>syncCycle(h,o,k)))
  run verdictTest = init.expect(holders.forall(h=>Set("claimed","adopted","absent","unknown").forall(s=>
    bit.forall(c=>bit.forall(p=>safe(s,h,c,p))))))
  run observationTest = init.expect(bit.forall(b=>deadline(b) and
    proven.union(Set("active","unknown")).forall(d=>Set(-1,0,299999,300000).forall(a=>
      progress({verdict:d,backendDead:b,verifiedNativeForCurrentSession:false},a) and
      (d=="active" implies progress({verdict:d,backendDead:b,verifiedNativeForCurrentSession:true},a))))))

  run beforeClaimReplayTest = init.then(take("spawn")).then(take("claimFailed")).then(take("ended")).then(take("patrol"))
    .then(take("controllerDenied")).then(take("patrol")).then(take("controllerExit")).then(take("lateClaim")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="not_started")
  run lostReplyReplayTest = openWindow("claudeChild","wsl2","gated","direct")
    .then(take("spawn")).then(take("claim")).then(take("claimFailed")).then(take("notStartedReport"))
    .then(take("controllerExit")).then(take("patrol")).then(take("entryExit")).then(take("patrol"))
    .expect(state.facts.gate.stage=="aborted" and state.watch.applied.verdict=="exited")
  run pipeReplayTest = openWindow("claudeAttach","darwin","gated","direct")
    .then(take("spawn")).then(take("claim")).then(take("ack")).then(take("sendGo"))
    .then(take("controllerExit")).then(take("exec")).then(take("serverExit")).then(take("patrol"))
    .then(take("reuse")).then(take("capture")).then(take("brokerHandoff")).then(take("commit")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="exited" and state.watch.applied.backendDead)
  run downgradeReplayTest = openWindow("codexRemote","windows","refused","job")
    .then(take("spawn")).then(take("claim")).then(take("noSpawn")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="not_started")
  run unclaimedReplayTest = openWindow("claudeChild","linux","legacy","opaque")
    .then(take("spawn")).then(take("claimFailed")).then(take("ended")).then(take("controllerExit"))
    .then(take("patrol")).then(take("almost")).then(take("restart")).then(take("patrol")).then(take("tick"))
    .then(take("wallClock")).then(take("bootUnknown")).then(take("patrol")).expect(state.visible)
  run legacyAgyReplayTest = openWindow("agy","wsl2","legacy","opaque")
    .then(take("spawn")).then(take("controllerExit")).then(take("ended")).then(take("empty")).then(take("patrol"))
    .then(take("almost")).then(take("tick")).then(take("patrol")).then(take("bootIdChanged")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="unknown" and state.visible and not(state.facts.boot.captured))
  run legacyNoSpawnReplayTest = openWindow("codexRemote","linux","legacy","opaque")
    .then(take("notStartedReport")).then(take("otherController")).then(take("otherLease")).then(take("patrol"))
    .then(take("noSpawn")).then(take("patrol")).expect(state.watch.applied.verdict=="not_started")
  run legacyTicksReplayTest = openWindow("codexRemote","windows","legacy","direct")
    .then(take("spawn")).then(take("claim")).then(take("restart")).then(take("ticks")).then(take("patrol"))
    .then(take("reuse")).then(take("patrol")).then(take("entryExit")).then(take("uptimeDropped")).then(take("patrol"))
    .then(take("almost")).then(take("tick")).expect(state.visible and state.facts.box.kind=="opaque")
  run erasedJobReplayTest = openWindow("agy","windows","oldGated","erased")
    .then(take("bindNative")).then(take("patrol")).then(take("nativeExit")).then(take("uptimeDropped"))
    .then(take("patrol")).then(take("almost")).then(take("tick")).expect(state.visible and not(retired(state.watch)))
  run missingBaselineReplayTest = unmeasured.then(take("spawn")).then(take("anchor")).then(take("claim"))
    .then(take("ack")).then(take("sendGo")).then(take("exec")).then(take("entryExit"))
    .then(take("bootIdChanged")).then(take("patrol")).then(take("almost")).then(take("tick"))
    .expect(state.visible and state.watch.applied.verdict=="unknown")
  run fastWrapperReplayTest = openWindow("agy","windows","gated","job")
    .then(take("spawn")).then(take("busy")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("entryExit")).then(take("pidOnly")).then(take("ancestor")).then(take("jobMember")).then(take("sameRegistration"))
    .then(take("bindNative")).then(take("nativeExit")).then(take("patrol")).then(take("jobMember"))
    .then(take("bindSecond")).then(take("patrol")).then(take("secondExit"))
    .then(take("empty")).then(take("writeDone")).then(take("holderLost")).then(take("purge"))
    .then(take("capture")).then(take("defer")).then(take("purge")).then(take("patrol")).then(take("purge"))
    .expect(state.facts.windows.second=="dead" and state.watch.applied.verdict=="exited" and state.facts.box.receipt=="none")
  run oldGateReplayTest = openWindow("agy","windows","oldGated","job")
    .then(take("spawn")).then(take("busy")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("restart")).then(take("ticks")).then(take("patrol")).then(take("reuse")).then(take("writeDone"))
    .then(take("patrol")).then(take("entryExit")).then(take("patrol")).then(take("purge"))
    .expect(state.watch.applied.verdict=="exited" and state.facts.entryFormat=="legacy")
  run preClaimReceiptReplayTest = openWindow("agy","windows","gated","job")
    .then(take("spawn")).then(take("busy")).then(take("claimFailed")).then(take("controllerExit"))
    .then(take("patrol")).then(take("writeDone")).then(take("purge"))
    .expect(state.watch.applied.verdict=="not_started" and state.facts.box.authority=="reserved" and state.facts.box.receipt=="none")
  run transferredReceiptReplayTest = openWindow("agy","windows","compatible","job")
    .then(take("spawn")).then(take("busy")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("jobMember")).then(take("bindNative")).then(take("transferPath")).then(take("nativeExit"))
    .then(take("entryExit")).then(take("writeDone")).then(take("uptimeDropped")).then(take("patrol")).then(take("purge"))
    .expect(state.facts.box.receipt=="pathOnly" and state.watch.applied.verdict=="reboot")
  run holderLossReplayTest = openWindow("claudeAttach","windows","gated","job")
    .then(take("spawn")).then(take("busy")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("holderLost")).then(take("entryExit")).then(take("oldDone")).then(take("patrol")).then(take("empty"))
    .then(take("almost")).then(take("patrol")).then(take("tick")).then(take("bootUnknown")).then(take("patrol"))
    .then(take("uptimeDropped")).then(take("patrol")).then(take("sameDomain")).then(take("uptimeDropped"))
    .then(take("patrol")).then(take("purge"))
    .expect(state.watch.applied.verdict=="reboot" and state.facts.box.receipt=="foreign")
  run lateReceiptReplayTest = openWindow("codexRemote","windows","gated","job")
    .then(take("spawn")).then(take("busy")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("entryExit")).then(take("empty")).then(take("patrol")).then(take("writeDone"))
    .then(take("stalePurge")).then(take("purge")).expect(retired(state.watch) and state.facts.box.receipt=="none")
  run synchronousReplayTest = openWindow("claudeChild","linux","gated","sync")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("ancestor")).then(take("entryExit")).then(take("ended")).then(take("patrol")).then(take("nativeExit"))
    .then(take("denied")).then(take("patrol")).then(take("reused")).then(take("patrol"))
    .then(take("controllerExit")).then(take("empty")).then(take("patrol")).expect(state.watch.applied.verdict=="exited")
  run remoteWrapperReplayTest = openWindow("codexRemote","wsl2","gated","sync")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("entryExit")).then(take("waitedEntry")).then(take("controllerExit")).then(take("empty")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="exited" and state.facts.windows.native=="none")
  run attachWrapperReplayTest = openWindow("claudeAttach","darwin","gated","sync")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("entryExit")).then(take("waitedEntry")).then(take("controllerExit")).then(take("empty")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="exited" and not(state.watch.applied.backendDead))
  run groupMemberReplayTest = openWindow("agy","darwin","gated","sync")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("entryExit")).then(take("capture")).then(take("staleMember")).then(take("groupMember"))
    .then(take("commit")).then(take("patrol")).then(take("nativeExit")).then(take("controllerExit"))
    .then(take("empty")).then(take("patrol")).expect(state.watch.applied.verdict=="exited")
  run reusedGroupReplayTest = openWindow("agy","linux","gated","sync")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("entryExit")).then(take("reused")).then(take("busy")).then(take("groupMember")).then(take("nativeExit"))
    .then(take("empty")).then(take("patrol")).expect(state.facts.windows.native=="none" and not(retired(state.watch)))
  run quickRemoteReplayTest = openWindow("codexRemote","wsl2","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("npmLauncher")).then(take("remoteChild")).then(take("remoteKnown")).expect(not(verified(state.facts)))
    .then(take("nativeExit")).then(take("entryExit")).then(take("controllerOnly")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="exited" and not(state.decision.backendDead))
  run quickAttachReplayTest = openWindow("claudeAttach","darwin","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("remoteEntry")).then(take("entryExit")).then(take("nativeExit")).then(take("terminalClosed")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="exited" and not(state.decision.backendDead))
  run missedRemoteReplayTest = openWindow("codexRemote","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("namesake")).then(take("wrongGroup")).then(take("wrongSession")).then(take("oldPid")).then(take("wrongEndpoint"))
    .then(take("nativeGroupChild")).then(take("entryExit")).then(take("nativeExit")).then(take("empty")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="unknown" and state.facts.box.authority=="none")
    .expect(not(state.visible) and state.hintAfterMs == -1)
    .then(take("controllerExit")).then(take("patrol"))
    .expect(state.visible and state.hintAfterMs==0 and state.watch.age==0 and canAssert(state,user))
    .then(take("effectPending")).then(take("assertExit")).expect(not(state.watch.declared))
    .then(take("effectSettled")).then(take("assertExit")).expect(not(state.visible or state.watch.declared))
      .expect({
        val five=advance(advance(state,"almost"),"tick")
        val stale=advance(advance(five,"effectPending"),"effectSettled")
        stale.visible and not(canAssert(stale,user)) and canAssert(advance(stale,"patrol"),user)
      })
    .then(take("patrol")).then(take("assertExit"))
    .expect(state.watch.declared and not(retired(state.watch) or state.visible))
  run incompleteWrapperReplayTest = openWindow("claudeChild","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("nativeGroupChild")).then(take("nativeGroupChild")).then(take("nativeDenied")).then(take("secondDenied"))
    .then(take("entryExit")).then(take("terminalClosed")).then(take("patrol"))
    .expect(state.hintAfterMs==300000 and not(state.visible or canAssert(state,user)))
    .then(take("nativeExit")).then(take("patrol")).expect(state.hintAfterMs==300000 and not(state.visible))
    .then(take("secondExit")).then(take("capture")).then(take("assertExit")).expect(not(state.watch.declared))
    .then(take("commit")).expect(state.visible and state.hintAfterMs==0 and canAssert(state,user))
  run remoteEscapeReplayTest = openWindow("codexRemote","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("remoteEntry")).then(take("bindNative")).then(take("patrol")).expect(not(verified(state.facts)))
    .then(take("knownEscaped")).then(take("nativeExit")).then(take("entryExit")).then(take("empty")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="unknown")

  run remoteRestartReplayTest = openWindow("claudeAttach","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("remoteEntry")).then(take("capture")).then(take("restart")).then(take("commit")).expect(state.watch.applied==none)
    .then(take("entryExit")).then(take("nativeExit")).then(take("empty")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="exited")
  run multipleRemoteReplayTest = openWindow("codexRemote","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("remoteChild")).then(take("remoteEntry")).then(take("entryExit")).then(take("nativeExit")).then(take("secondExit"))
    .then(take("empty")).then(take("patrol")).expect(state.watch.applied.verdict=="unknown")
  run registeredWrapperReplayTest = openWindow("claudeChild","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("nativeGroupChild")).then(take("registeredInGroup")).then(take("bindNative")).then(take("ended")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="active")
    .then(take("nativeExit")).then(take("entryExit")).then(take("patrol")).expect(not(retired(state.watch)))
    .then(take("controllerOnly")).then(take("patrol")).expect(state.watch.applied.verdict=="exited")
  run execWrapperReplayTest = openWindow("claudeChild","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("registeredEntry")).then(take("bindNative")).then(take("ended")).then(take("patrol"))
    .then(take("entryExit")).then(take("nativeExit")).then(take("empty")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="exited")
  run secondWrapperReplayTest = openWindow("claudeChild","wsl2","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("groupMember")).then(take("nativeExit")).then(take("groupMember")).then(take("secondExit"))
    .then(take("entryExit")).then(take("empty")).then(take("patrol")).expect(not(retired(state.watch)))
  run unregisteredWrapperReplayTest = openWindow("claudeChild","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("nativeGroupChild")).then(take("nativeExit")).then(take("entryExit")).then(take("empty"))
    .then(take("patrol")).expect(not(retired(state.watch)))
  run lostWrapperReplayTest = openWindow("agy","darwin","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("groupMember")).then(take("reused")).then(take("busy")).then(take("nativeExit")).then(take("entryExit"))
    .then(take("empty")).then(take("patrol")).expect(not(retired(state.watch)))
  run terminalWrapperReplayTest = openWindow("claudeChild","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("groupMember")).then(take("entryExit")).then(take("nativeExit")).then(take("terminalClosed"))
    .then(take("otherWindow")).then(take("patrol")).then(take("otherExit")).then(take("empty"))
    .then(take("patrol")).expect(state.watch.applied.verdict=="exited")
  run secondExecReplayTest = openWindow("claudeChild","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("groupMember")).then(take("nativeExit")).then(take("registeredEntry")).then(take("entryExit")).then(take("secondExit"))
    .then(take("empty")).then(take("patrol")).expect(not(retired(state.watch)))
  run entryAnchorReplayTest = openWindow("claudeChild","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("groupMember")).then(take("entryExit")).then(take("entryLeaderGone")).then(take("nativeExit"))
    .then(take("empty")).then(take("patrol")).expect(not(retired(state.watch)))
  run reusedWrapperReplayTest = openWindow("claudeChild","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("groupMember")).then(take("entryExit")).then(take("nativeExit")).then(take("empty"))
    .then(take("otherWindow")).then(take("patrol")).then(take("busy")).then(take("otherExit"))
    .then(take("empty")).then(take("patrol")).expect(not(retired(state.watch)))
  run oldWrapperReplayTest = openWindow("agy","darwin","compatible","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("groupMember")).then(take("nativeExit")).then(take("entryExit")).then(take("empty"))
    .then(take("patrol")).expect(not(retired(state.watch)))
  run ancestorWrapperReplayTest = openWindow("claudeChild","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("ancestor")).then(take("sameRegistration")).then(take("nativeExit")).then(take("entryExit"))
    .then(take("empty")).then(take("patrol")).expect(not(retired(state.watch)))
  run escapeReplayTest = openWindow("agy","linux","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("groupMember")).then(take("nativeExit")).then(take("entryExit")).then(take("controllerExit")).then(take("empty")).then(take("patrol"))
    .then(take("almost")).then(take("tick")).then(take("patrol")).expect(state.visible and not(retired(state.watch)))
  run overlapReplayTest = init.then(take("spawn")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("wrapperExit")).then(take("patrol")).then(take("serverDenied")).then(take("patrol"))
    .then(take("serverExit")).then(take("patrol")).then(take("reuse")).then(take("capture"))
    .then(take("otherWindow")).then(take("commit")).then(take("patrol")).then(take("otherUnknown"))
    .then(take("patrol")).then(take("otherExit")).then(take("patrol")).expect(state.watch.applied.verdict=="exited")
  run adoptedReplayTest = openWindow("codexAdopted","windows","adopted","direct")
    .then(take("nativeOnly")).then(take("serverExit")).then(take("patrol")).then(take("nativeExit"))
    .then(take("capture")).then(take("bindingChanged")).then(take("commit")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="exited" and state.watch.applied.backendDead)
  run rebootReplayTest = openWindow("claudeChild","wsl2","gated","sync")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("ancestor")).then(take("restart")).then(take("bootIdChanged")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="reboot")
  run newerWindowReplayTest = init.then(take("spawn")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("bootIdChanged")).then(take("capture"))
    .then(take("otherWindow")).then(take("commit")).then(take("patrol")).then(take("otherExit")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="reboot")
  run otherDomainReplayTest = init.then(take("spawn")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("entryDenied")).then(take("otherMachine")).then(take("bootIdChanged")).then(take("patrol"))
    .then(take("almost")).then(take("otherDomain")).then(take("bootIdChanged")).then(take("patrol")).then(take("tick"))
    .expect(state.visible and state.watch.applied.verdict=="unknown")
  run foreignPidReplayTest = init.then(take("spawn")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("bindEntry")).then(take("capture")).then(take("otherDomain")).then(take("commit"))
    .then(take("reuse")).then(take("serverExit")).then(take("bindEntry")).then(take("capture"))
    .then(take("sameDomain")).then(take("commit")).then(delayed("entryExit","otherDomain")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="active" and not(state.watch.applied.backendDead or state.watch.applied.verifiedNativeForCurrentSession))
  run foreignJobReplayTest = openWindow("agy","windows","gated","job")
    .then(take("spawn")).then(take("busy")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("entryExit")).then(take("otherMachine")).then(take("writeDone")).then(take("empty")).then(take("patrol"))
    .then(take("sameDomain")).then(delayed("writeDone","otherMachine")).then(take("holderLost")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="unknown" and state.facts.box.receipt=="none")
  run foreignGateReplayTest = openWindow("claudeChild","wsl2","gated","direct")
    .then(take("otherDistro")).then(take("noSpawn")).then(take("controllerExit")).then(take("bootIdChanged"))
    .then(take("capture")).then(take("sameDomain")).then(take("commit")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="unknown" and state.facts.gate.controller=="alive" and not(state.facts.previous))
  run foreignPurgeReplayTest = openWindow("agy","windows","gated","job")
    .then(take("spawn")).then(take("busy")).then(take("claim")).then(take("entryExit")).then(take("writeDone"))
    .then(take("patrol")).then(take("otherMachine")).then(take("purge")).then(take("sameDomain"))
    .then(delayed("purge","otherMachine")).expect(retired(state.watch) and state.facts.box.receipt=="exact")
  run gateHealthReplayTest = init.then(take("spawn")).then(take("claim")).then(take("bindEntry")).then(take("patrol"))
    .then(take("almost")).then(take("tick")).then(take("ack")).then(take("sendGo")).then(take("exec")).then(take("patrol"))
    .then(take("bindEntry")).then(take("patrol")).expect(state.watch.applied.verifiedNativeForCurrentSession and not(state.visible))
  run nativeJobReplayTest = openWindow("claudeAttach","windows","gated","job")
    .then(take("spawn")).then(take("busy")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("bindEntry")).then(take("patrol")).then(take("almost")).then(take("tick")).then(take("nativeEntry"))
    .then(take("patrol")).expect(state.watch.applied.verifiedNativeForCurrentSession and not(state.visible))
  run nativeGroupReplayTest = openWindow("codexRemote","wsl2","gated","sync")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("wrapperOnly")).then(take("nativeGroupChild")).then(take("entryExit")).then(take("patrol"))
    .expect(state.watch.applied.verifiedNativeForCurrentSession and state.facts.windows.native=="alive")
  run thirdGenerationReplayTest = openWindow("agy","windows","gated","job")
    .then(take("spawn")).then(take("busy")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("jobMember")).then(take("jobMember")).then(take("bindSecond")).then(take("capture"))
    .then(take("jobMember")).then(take("commit")).then(take("capture")).then(take("jobMember")).then(take("commit"))
    .expect(state.facts.bound=="none" and state.watch.pending==none and state.watch.applied==none)
  run replacedBootReplayTest = init.then(take("bootIdChanged")).then(take("capture")).then(take("leaseChanged"))
    .then(take("commit")).then(take("patrol")).expect(not(state.facts.current or retired(state.watch)) and state.watch==idle)
  run scopedAssertionReplayTest = openWindow("agy","wsl2","legacy","opaque")
    .then(take("spawn")).then(take("controllerExit")).then(take("patrol")).then(take("almost")).then(take("assertExit"))
    .then(take("tick")).then(take("wrongToken")).then(take("missingToken")).then(take("settingsPending")).then(take("assertExit"))
    .then(take("settingsSettled")).then(take("agentAssert")).then(take("assertExit"))
    .then(take("restart")).then(take("patrol"))
    .expect(state.watch.declared and state.watch.age==300000 and state.watch.applied.verdict=="unknown" and not(retired(state.watch)))
  run unresolvedAssertionReplayTest = init.then(take("spawn")).then(take("claim")).then(take("ack")).then(take("sendGo"))
    .then(take("exec")).then(take("controllerExit")).then(take("entryDenied")).then(take("patrol"))
    .then(take("almostHour")).then(take("assertExit")).then(take("tick")).then(take("oldProbe")).then(take("assertExit"))
    .expect(state.watch.declared and not(retired(state.watch) or state.watch.applied.backendDead))
  run missingDistroReplayTest = init.then(take("spawn")).then(take("claim")).then(take("ack")).then(take("sendGo"))
    .then(take("exec")).then(take("controllerExit")).then(take("entryDenied")).then(take("patrol"))
    .then(take("otherDistro")).then(take("almost")).then(take("tick")).then(take("assertExit"))
    .then(take("entryExit")).then(take("distroGone")).then(take("foreignDatabase")).then(take("assertExit"))
    .expect(state.watch.declared and not(retired(state.watch)) and state.facts.windows.entry=="unknown")
  run staleWindowReplayTest = init.then(take("spawn")).then(take("claim")).then(take("ack")).then(take("sendGo"))
    .then(take("exec")).then(take("bindEntry")).then(take("patrol")).then(take("otherMachine")).then(take("patrol"))
    .then(take("almostHour")).then(take("assertExit")).then(take("restart")).then(take("tick"))
    .then(take("effectPending")).then(take("assertExit")).then(take("effectSettled")).then(take("capture")).then(take("assertExit"))
    .then(take("commit")).then(take("restart")).then(take("patrol")).then(take("assertExit")).then(take("sameDomain"))
    .then(take("patrol")).then(take("entryExit")).then(take("capture")).then(take("brokerHandoff")).then(take("commit"))
    .then(take("patrol"))
    .expect(state.watch.declared and state.watch.applied.verdict=="exited")
  run declaredGateReplayTest = init.then(take("otherMachine")).then(take("patrol")).then(take("almostHour")).then(take("tick"))
    .then(take("assertExit")).then(take("sameDomain")).then(take("spawn")).then(take("claim")).then(take("ack"))
    .then(take("sendGo")).then(take("exec")).then(take("restart")).then(take("claim")).then(take("patrol"))
    .then(take("controllerExit")).then(take("patrol"))
    .expect(state.watch.declared and not(state.facts.gate.saved) and state.watch.applied.verdict=="not_started")
  run staleContainerReplayTest = openWindow("agy","windows","gated","job")
    .then(take("spawn")).then(take("busy")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("jobMember")).then(take("otherDomain")).then(take("patrol")).then(take("almostHour")).then(take("tick"))
    .then(take("otherRegistered")).then(take("assertExit")).then(take("sameDomain")).then(take("otherExit"))
    .then(take("assertExit")).then(take("otherDomain")).then(take("assertExit")).then(take("restart")).then(take("patrol"))
    .then(take("sameDomain")).then(take("entryExit")).then(take("patrol")).then(take("nativeExit"))
    .then(take("writeDone")).then(take("purge")).then(take("patrol"))
    .expect(state.watch.declared and state.watch.applied.verdict=="exited" and state.facts.box.receipt=="exact")
  run lostScopeReplayTest = openWindow("claudeAttach","darwin","gated","sync")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("bootUnknown")).then(take("patrol")).then(take("almost")).then(take("tick")).then(take("assertExit"))
    .then(take("machineGone")).then(take("assertExit")).then(take("restart")).then(take("patrol"))
    .then(take("sameDomain")).then(take("patrol")).then(take("bootIdChanged")).then(take("patrol"))
    .expect(state.watch.declared and state.watch.applied.verdict=="reboot")
  run oldMissingReplayTest = openWindow("codexAdopted","windows","oldAdopted","missing")
    .then(take("patrol")).then(take("almost")).then(take("assertExit")).then(take("tick")).then(take("assertExit"))
    .then(take("restart")).then(take("serverExit")).then(take("patrol"))
    .expect(state.watch.declared and state.watch.applied.backendDead and not(retired(state.watch)))
  run awaySuccessorReplayTest = openWindow("agy","linux","legacy","opaque")
    .then(take("spawn")).then(take("controllerExit")).then(take("patrol")).then(take("almostHour")).then(take("tick"))
    .then(take("otherMachine")).then(take("successor")).then(take("sameDomain")).then(take("assertExit"))
    .expect(state.visible and not(state.watch.declared or retired(state.watch)))
  run claudeAdoptedReplayTest = openWindow("claudeAdopted","darwin","adopted","direct")
    .then(take("patrol")).then(take("bindNative")).then(take("patrol")).then(take("nativeExit")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="exited")
  run adoptedMissingReplayTest = openWindow("codexAdopted","windows","oldAdopted","missing")
    .then(take("bindNative")).then(take("serverExit")).then(take("uptimeDropped")).then(take("patrol"))
    .then(take("almost")).then(take("tick")).expect(state.visible and not(state.watch.applied.verifiedNativeForCurrentSession))
  run settleFailureReplayTest = init.then(take("noSpawn")).then(take("capture")).then(take("defer"))
    .then(take("almost")).then(take("capture")).then(take("settleFailed")).then(take("restart"))
    .then(take("capture")).then(take("tick")).then(take("defer")).expect(state.visible and not(retired(state.watch)))
  run legacyRegistrationReplayTest = openWindow("agy","linux","legacy","opaque")
    .then(take("spawn")).then(take("ancestor")).then(take("controllerExit")).then(take("patrol"))
    .then(take("nativeExit")).then(take("patrol")).then(take("almost")).then(take("tick"))
    .expect(state.visible and state.watch.applied.verdict=="unknown" and not(state.facts.gate.saved))
  run macBootReplayTest = openWindow("claudeAttach","darwin","gated","opaque")
    .then(take("spawn")).then(take("anchor")).then(take("claim")).then(take("ack")).then(take("sendGo")).then(take("exec"))
    .then(take("entryExit")).then(take("empty")).then(take("patrol")).then(take("bootIdChanged")).then(take("patrol"))
    .expect(state.watch.applied.verdict=="reboot")
}
