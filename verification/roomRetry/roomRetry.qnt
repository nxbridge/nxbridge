module roomRetry {

  type Copy = { transport:str, gate:str, pair:bool, paused:bool, disabled:bool, notice:str }
  pure val targets = Set("unknown","refused")
  pure val inaccessible = Set("rejoin","cancelled","missing","unbound","deferred")
  pure val invalid = inaccessible.union(Set("observer","closed","answered","revoked"))
  pure val gates = invalid.union(Set("ready"))
  pure val transports = targets.union(Set("accepted","sending","runtimeQueued","held","expired","contextObserved"))
  pure val phases = Set("none","pending","reserved","unknown","submitted","denied")
  pure val events = invalid.union(Set("manual","reserve","unsent","uncertain","submitted","restart",
    "promote","lateQueued","lateHeld","lateRefused","late","read","pause","resume","disable","enable"))
  pure def initial(d:str,p:bool): Copy =
    {transport:d,gate:"ready",pair:p,paused:false,disabled:false,notice:"none"}
  pure def readable(s:Copy): bool = not(s.disabled or inaccessible.contains(s.gate))
  pure def allowed(s:Copy): bool = s.gate == "ready" and targets.contains(s.transport) and
    not(s.pair or s.paused or s.disabled)
  pure def revoked(s:Copy): bool = s.gate != "ready" or not(targets.contains(s.transport))
  pure def update(s:Copy,e:str): Copy = {

    val settled = e == "late" or (e == "read" and readable(s))
    val after = { ...s, pair:s.pair and e != "promote",
      paused:e == "pause" or s.paused and e != "resume",
      disabled:e == "disable" or s.disabled and e != "enable",
      gate:if (s.gate == "ready" and s.notice != "none" and s.transport == "unknown" and
        Set("lateHeld","lateQueued").contains(e)) "revoked" else if (invalid.contains(e) and (s.gate == "ready" or inaccessible.contains(e))) e else s.gate,
      transport:if (settled) "contextObserved" else if (s.transport == "unknown" and e == "lateQueued") "runtimeQueued"
        else if (s.transport == "unknown" and e == "lateHeld") "held"
        else if (Set("unknown","runtimeQueued","held").contains(s.transport) and e == "lateRefused") "refused" else s.transport }


    val n =
      if (e == "manual" and s.notice == "none" and allowed(s)) "pending"
      else if (e == "reserve" and s.notice == "pending" and allowed(s)) "reserved"
      else if (s.notice == "reserved" and (e == "uncertain" or e == "restart")) "unknown"
      else if (s.notice == "reserved" and e == "unsent") "pending"
      else if (Set("reserved","unknown").contains(s.notice) and e == "submitted") "submitted"
      else s.notice
    { ...after, notice:if (revoked(after) and n == "pending") "denied" else n }
  }
  pure def safe(s:Copy,e:str): bool = {
    val t = update(s,e)
    and {
      transports.contains(t.transport) and gates.contains(t.gate) and phases.contains(t.notice),
      (not(Set("late","lateQueued","lateHeld","lateRefused").contains(e)) and (e != "read" or not(readable(s)))) implies t.transport == s.transport,
      (s.paused and e != "resume") implies t.paused,
      (s.disabled and e != "enable") implies t.disabled,
      s.gate != "ready" implies revoked(t),
      s.notice == "denied" implies t.notice == "denied",
      e == "manual" implies (if (s.notice == "none" and allowed(s)) t == { ...s,notice:"pending" } else t == s),
      (s.notice != "reserved" and t.notice == "reserved") implies
        (e == "reserve" and s.notice == "pending" and allowed(s)),
      (s.notice == "unknown" or s.notice == "submitted") implies Set("unknown","submitted").contains(t.notice),
      s.notice == "reserved" and e == "restart" implies t.notice == "unknown",
      (s.notice == "reserved" and t.notice == "pending") implies e == "unsent",
      e == "promote" implies t == { ...s,pair:false },
    }
  }
  pure def consistent(s:Copy): bool = and {
    (s.pair or not(targets.contains(s.transport)) and not(Set("contextObserved","runtimeQueued","held").contains(s.transport))) implies s.notice == "none",
    s.notice == "pending" implies not(revoked(s)),
  }
  pure val bits = Set(false,true)
  pure val copies = tuples(transports,gates,bits,bits,bits,phases)
    .map(((d,g,p,a,b,n)) => {transport:d,gate:g,pair:p,paused:a,disabled:b,notice:n}).filter(consistent)

  type Frame = { copy:Copy, wake:str }
  pure val signals = Set("pointer","continue","signalUnsent","signalSent","signalUnknown","restart","injected")
  pure def advance(f:Frame,e:str): Frame = {
    val s = f.copy
    val launch = allowed(s) and ((e == "pointer" and s.notice == "pending" and f.wake == "free")
      or (e == "continue" and s.notice == "submitted" and f.wake == "direct"))
    val w =
      if (launch) (if (e == "pointer") "signalling" else "continuing")
      else if (Set("signalling","continuing").contains(f.wake) and e == "signalUnsent") (if (f.wake == "continuing") "direct" else "free")
      else if (Set("signalling","continuing").contains(f.wake) and Set("signalSent","signalUnknown","restart").contains(e)) "spent"
      else if (e == "injected" and f.wake == "free" and Set("reserved","unknown").contains(s.notice)) "direct"
      else f.wake
    {copy:update(s,if (e == "injected") "submitted" else e),wake:w}
  }
  var state:Frame
  var event:str
  action start(d:str,p:bool): bool = all {state' = {copy:initial(d,p),wake:"free"}, event' = "init"}
  action init = start("unknown",false)
  action take(e:str): bool = all {state' = advance(state,e),event' = e}
  action step = { nondet e = events.union(signals).oneOf() take(e) }
  run closureTest = init.expect(copies.forall(s => events.forall(e => safe(s,e) and consistent(update(s,e)))))
  run progressTest = init.expect(copies.forall(s => (allowed(s) and Set("none","pending").contains(s.notice))
    implies update(update(s,"manual"),"reserve").notice == "reserved"))
  run wakeTest = init.expect(tuples(copies,Set("free","direct","signalling","continuing","spent")).forall(((s,w)) => events.union(signals).forall(e => {
    val t = advance({copy:s,wake:w},e)
    and {
      w == "spent" implies t.wake == "spent",
      (Set("signalling","continuing").contains(w) and t.wake != "spent" and t.wake != w) implies e == "signalUnsent",
      (w != t.wake and Set("signalling","continuing").contains(t.wake)) implies (allowed(s) and
        ((e == "pointer" and s.notice == "pending" and w == "free") or
         (e == "continue" and s.notice == "submitted" and w == "direct"))),
      (signals.contains(e) and e != "restart" and e != "injected") implies t.copy == s,
      (Set("signalling","continuing").contains(w) and Set("signalSent","signalUnknown","restart").contains(e)) implies t.wake == "spent",
    }
  })))
  run overlapReplayTest = init.then(take("pause")).then(take("disable")).then(take("resume")).then(take("manual"))
    .then(take("read")).expect(state.copy.transport == "unknown").then(take("enable")).then(take("manual"))
    .then(take("disable")).then(take("pause")).then(take("enable")).then(take("reserve"))
    .expect(state.copy.notice == "pending").then(take("read")).expect(state.copy.transport == "contextObserved")
  run missingTest = start("unknown",true).then(take("missing")).then(take("promote")).then(take("manual"))
    .then(take("read")).expect(state.copy.notice == "none" and state.copy.transport == "unknown")
  run pointerReplayTest = init.then(take("manual")).then(take("pointer")).expect(state.wake == "signalling")
    .then(take("signalUnsent")).then(take("pointer")).expect(state.wake == "signalling")
    .then(take("signalUnknown")).expect(state.wake == "spent").then(take("restart")).then(take("pointer"))
    .expect(state.wake == "spent" and state.copy.notice == "pending")
    .then(take("reserve")).then(take("submitted")).then(take("continue")).then(take("read"))
  run directReplayTest = init.then(take("manual")).then(take("reserve")).then(take("injected"))
    .then(take("continue")).expect(state.wake == "continuing").then(take("signalUnsent")).then(take("continue"))
    .expect(state.wake == "continuing").then(take("restart")).then(take("continue"))
    .then(take("manual")).expect(state.wake == "spent").then(take("read"))
  run unknownReplayTest = init.then(take("manual")).then(take("manual")).then(take("reserve"))
    .then(take("uncertain")).then(take("restart")).then(take("manual")).then(take("reserve")).then(take("read"))
  run promotedReplayTest = start("unknown",true).then(take("promote")).then(take("manual"))
    .then(take("restart")).then(take("manual")).then(take("late")).then(take("manual"))
  run refusedReplayTest = start("refused",false).then(take("pause")).then(take("manual")).then(take("resume"))
    .then(take("manual")).then(take("pause")).then(take("reserve")).then(take("resume"))
    .then(take("reserve")).then(take("submitted")).then(take("restart")).then(take("manual"))
    .then(take("continue")).expect(state.wake == "free")
  run queuedReplayTest = init.then(take("manual")).then(take("lateQueued")).then(take("manual")).then(take("reserve")).then(take("read"))
  run heldReplayTest = init.then(take("lateHeld")).then(take("lateRefused")).then(take("manual")).then(take("reserve"))
  run restoredReplayTest = init.then(take("manual")).then(take("lateHeld")).then(take("lateRefused"))
    .then(take("manual")).expect(state.copy.notice == "denied")
  run refusedAfterReplayTest = init.then(take("manual")).then(take("lateRefused")).then(take("manual"))
    .expect(state.copy.notice == "pending" and state.copy.transport == "refused")
  run heldInFlightReplayTest = init.then(take("manual")).then(take("reserve")).then(take("lateHeld"))
    .then(take("lateRefused")).then(take("unsent")).expect(state.copy.notice == "denied")
  run staleInjectionReplayTest = init.then(take("manual")).then(take("reserve")).then(take("lateQueued"))
    .then(take("lateRefused")).then(take("injected")).then(take("continue")).expect(state.wake == "direct")
  run staleReplayTest = init.then(take("manual")).then(take("reserve")).then(take("read"))
    .then(take("unsent")).then(take("manual"))
  run closeReplayTest = init.then(take("manual")).then(take("closed")).then(take("manual")).then(take("reserve"))
  run interruptedReplayTest = init.then(take("manual")).then(take("reserve")).then(take("restart"))
    .then(take("manual")).then(take("unsent")).then(take("submitted")).then(take("manual"))
}
