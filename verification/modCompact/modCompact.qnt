module modCompact {


  type Owner = { session: int, epoch: int, load: int }
  type Work = { id: int, origin: Owner, kind: str, stage: str, facts: bool, turn: int }

  type History = { installed: int, acked: int, applied: int, resets: int, facts: int, rules: int, autoTurn: int,
    seen: int, pending: bool, baseline: bool, usageAfter: int, band: int }
  type Book = {
    host: int, owner: Owner, bound: bool, closing: bool, endSource: Owner, ending: List[Owner], ended: Owner, reason: str, startReason: str,
    slots: Set[str], turn: int, done: bool, nextId: int, calls: Set[int], agents: Set[int],
    callback: Owner, callbackCall: int, callbackAgent: int,
    serial: int, work: Work, auxiliary: str, fence: int, retired: int, returned: int,
    broker: str, holder: str, claimant: Owner, claimTurn: int, probe: str, history: History
  }
  pure val none = { session: 0, epoch: 0, load: 0 }
  pure val firstOwner = { session: 1, epoch: 1, load: 1 }
  pure val idleWork = { id: 0, origin: none, kind: "", stage: "", facts: false, turn: 0 }
  pure val emptyHistory = { installed: 0, acked: 0, applied: 0, resets: 0, facts: 0, rules: 0, autoTurn: 0,
    seen: 0, pending: false, baseline: false, usageAfter: -1, band: 0 }
  pure val initial = {
    host: 1, owner: firstOwner, bound: false, closing: false,
    endSource: firstOwner, ending: [], ended: none, reason: "", startReason: "",
    slots: Set(), turn: 0, done: false, nextId: 0, calls: Set(), agents: Set(),
    callback: none, callbackCall: 0, callbackAgent: 0,
    serial: 0, work: idleWork, auxiliary: "", fence: 0, retired: 0, returned: 0,
    broker: "live", holder: "", claimant: none, claimTurn: 0, probe: "", history: emptyHistory
  }


  pure val rootSlots = Set("root","turnContexts","humanTurns","completion","rootProgress","permissionWaits","snapshots")
  pure val agentSlots = Set("child","agentContexts","agentProgress")
  pure val callSlots = Set("activeCalls","sendInvocations","questionInvocations","questionSources","syncContext")
  pure val noticeSlots = Set("queued","held","delivered")
  pure val diagnostics = Set("receiptState","diagnostics","readDiagnostics")
  pure val blockers = Set("root","child","activeCalls","nativeForm","submitting")
  pure val allSlots = rootSlots.union(agentSlots).union(callSlots).union(noticeSlots).union(diagnostics).union(blockers)
  pure val endings = Set("clearA","resumeA","clearImplicit","resumeImplicit")
  pure val failures = Set("skip","abort","invalid","throw")
  pure val auxiliaries = Set("childCompact","precompute")
  pure val activity = Set("turn","agent","call","form","notice","failure","complete","toolReturn","agentReturn","closeForm")
  pure val events = endings.union(failures).union(auxiliaries).union(activity).union(Set(
    "nativeB","nativeA","capture","endEntry","endReturn","bind","registerFailed","rebind","reload",
    "pauseCallback","callbackExit","agentExit","callbackWrite","manual","auto","enter","messages","facts","noFacts","install",
    "auxReturn","retiredReturn","drain","seal","restart","deliver","background","probeStart","probeClear","probeBusy","probeError","reserve",
    "invoke","settle","sync","ackLost","repeatFirst","usage400","usage600","staleUsage","status"))

  pure def current(s: Book): bool = not(s.closing) and s.host == s.owner.session
  pure def quiet(s: Book): bool =
    current(s) and s.work.id == 0 and s.auxiliary == "" and s.slots.intersect(blockers) == Set()
  pure def free(s: Book): bool =
    s.broker == "live" and current(s) and s.bound and s.fence == 0 and s.holder == ""
  pure def reloadable(s: Book): bool = free(s) and quiet(s) and s.done
  pure def reserved(s: Book): bool =
    s.holder == "reserved" and s.claimant == s.owner and s.claimTurn == s.turn and s.broker == "live" and
      s.bound and s.fence == 0 and quiet(s)
  pure def canProbe(s: Book): bool = reloadable(s) or reserved(s)



  pure def retire(s: Book): Book =
    { ...s, slots: Set(), done: false, turn: 0, nextId: 0, calls: Set(), agents: Set(), auxiliary: "", work: idleWork,
      retired: if (s.work.id != 0) s.work.id else s.retired }
  pure def replace(s: Book, e: str): Book = {
    val switched = e == "capture"
    val o = s.owner
    val owner = { session: if (switched) s.host else o.session,
      epoch: if (e == "reload") o.epoch else o.epoch + 1, load: if (e == "reload") o.load + 1 else o.load }
    val clean = retire(s)
    { ...clean, owner: owner, closing: false, bound: e == "rebind",
      startReason: if (switched and s.closing) s.reason else "", reason: "",
      history: if (switched) emptyHistory else s.history }
  }


  pure def oldest(ids: Set[int]): int = ids.fold(0,(n,id) => if (n == 0 or id < n) id else n)
  pure def newest(ids: Set[int]): int = ids.fold(0,(n,id) => if (id > n) id else n)
  pure def releaseCall(s: Book, id: int): Book = {
    val rest = s.calls.exclude(Set(id))
    { ...s, calls: rest, slots: if (rest == Set()) s.slots.exclude(callSlots) else s.slots }
  }
  pure def releaseAgent(s: Book, id: int): Book = {
    val rest = s.agents.exclude(Set(id))
    { ...s, agents: rest, slots: if (rest == Set()) s.slots.exclude(agentSlots) else s.slots }
  }
  pure def local(s: Book, e: str): Book = {
    if (e == "turn") { ...s, slots: s.slots.union(rootSlots), turn: s.turn + 1, done: false }
    else if (e == "agent") { ...s, slots: s.slots.union(agentSlots), nextId: s.nextId + 1, agents: s.agents.union(Set(s.nextId + 1)) }
    else if (e == "call") { ...s, slots: s.slots.union(callSlots), nextId: s.nextId + 1, calls: s.calls.union(Set(s.nextId + 1)) }
    else if (e == "form") { ...s, slots: s.slots.union(Set("nativeForm","submitting")) }
    else if (e == "notice") { ...s, slots: s.slots.union(noticeSlots) }
    else if (e == "failure") { ...s, slots: s.slots.union(diagnostics) }
    else if (e == "complete" and s.slots.contains("root"))
      { ...s, slots: s.slots.exclude(rootSlots), done: true }
    else if (e == "toolReturn") releaseCall(s,oldest(s.calls))
    else if (e == "agentReturn") releaseAgent(s,oldest(s.agents))
    else if (e == "closeForm") { ...s, slots: s.slots.exclude(Set("nativeForm","submitting")) }
    else s
  }




  pure def commit(s: Book): History = {
    val h = s.history
    val sameTurn = s.work.turn == s.turn and s.slots.contains("root")
    { ...h, installed: h.installed + 1, facts: if (s.work.facts) 1 else 0, rules: h.rules + 1,
      autoTurn: if (s.work.kind == "auto" and sameTurn) s.turn else 0 }
  }
  pure def sample(h: History, after: int, band: int): History =
    if (after < h.applied or after < h.usageAfter) h
    else { ...h, usageAfter: after, band: band, baseline: false,
      seen: if (band > h.seen) band else h.seen, pending: h.pending or (not(h.baseline) and band > h.seen) }
  pure def applyMarker(h: History, id: int): History = {
    val newerUsage = h.usageAfter >= id
    if (id <= h.applied) h
    else { ...h, applied: id, resets: h.resets + 1, seen: if (newerUsage) h.band else 0,
      pending: false, baseline: not(newerUsage) }
  }
  pure def pump(h: History, ack: bool): History = {
    val id = h.acked + 1
    val t = applyMarker(h,id)
    if (id > h.installed) h else if (ack) { ...t, acked: id } else t
  }



  pure def release(s: Book, id: int): Book =
    if (id == 0 or s.fence != id) s
    else { ...s, returned: id, fence: if (s.broker == "live") 0 else s.fence }
  pure def finish(s: Book, installed: bool): Book = {
    val id = s.work.id
    release({ ...s, work: idleWork, retired: id, history: if (installed) commit(s) else s.history },id)
  }
  pure def compact(s: Book, e: str): Book = {
    val w = s.work
    if ((e == "manual" or e == "auto") and current(s) and w.id == 0 and s.fence == 0)
      { ...s, serial: s.serial + 1, work: { id: s.serial + 1, origin: s.owner, kind: e,
          stage: "entry", facts: false, turn: if (s.slots.contains("root")) s.turn else 0 } }
    else if (w.id == 0) s
    else if (failures.contains(e)) finish(s,false)
    else if (not(current(s)) or w.origin != s.owner) {
      if (Set("enter","messages","facts","noFacts","install").contains(e)) finish(s,false) else s
    }
    else if (e == "enter" and w.stage == "entry" and s.broker == "live" and s.holder == "")
      { ...s, fence: w.id, work: { ...w, stage: "running" } }
    else if (s.fence != w.id) s
    else if (e == "messages" and w.stage == "running") { ...s, work: { ...w, stage: "facts" } }
    else if ((e == "facts" or e == "noFacts") and w.stage == "facts")
      { ...s, work: { ...w, stage: "rules", facts: e == "facts" } }
    else if (e == "install" and w.stage == "rules") finish(s,true)
    else s
  }
  pure def effect(s: Book, e: str): Book = {
    if (e == "nativeB" or e == "nativeA") { ...s, host: if (e == "nativeB") 2 else 1 }


    else if (e == "endEntry" and not(s.closing)) { ...s, endSource: s.owner }
    else if (endings.contains(e) and not(s.closing) and s.endSource == s.owner and
        (s.owner.session == 1 or e == "clearImplicit" or e == "resumeImplicit")) {
      val t = retire(s)
      { ...t, closing: true, endSource: none, ending: s.ending.append(s.endSource), reason: if (e == "clearA" or e == "clearImplicit") "reset" else "switch" }
    }

    else if (e == "endReturn" and s.ending.length() > 0) { ...s, ended: s.ending.head(), ending: s.ending.tail() }
    else if (e == "capture" and s.owner.session != s.host) replace(s,e)
    else if ((e == "rebind" or e == "reload") and current(s)) replace(s,e)
    else if (e == "bind" and current(s) and s.broker == "live") { ...s, bound: true }
    else if (e == "pauseCallback" and current(s)) { ...s, callback: s.owner, callbackCall: newest(s.calls), callbackAgent: newest(s.agents) }
    else if (e == "callbackExit" and s.callback == s.owner and current(s)) releaseCall(s,s.callbackCall)
    else if (e == "agentExit" and s.callback == s.owner and current(s)) releaseAgent(s,s.callbackAgent)
    else if (e == "callbackWrite" and s.callback == s.owner and current(s)) local(local(s,"notice"),"failure")
    else if (activity.contains(e) and current(s)) local(s,e)
    else if (auxiliaries.contains(e) and current(s) and s.auxiliary == "") { ...s, auxiliary: e }
    else if (e == "auxReturn") { ...s, auxiliary: "" }
    else if (e == "retiredReturn") release(s,s.retired)
    else if (e == "drain" and s.broker == "live") { ...s, broker: "draining" }
    else if (e == "seal") { ...s, broker: "sealed" }
    else if (e == "restart") { ...s, broker: "live", fence: if (s.returned == s.fence) 0 else s.fence }
    else if (e == "deliver" and free(s)) { ...s, holder: "inbox" }
    else if (e == "background" and free(s) and quiet(s)) { ...s, holder: "background" }
    else if (e == "reserve" and reloadable(s) and s.probe == "clear")
      { ...s, holder: "reserved", claimant: s.owner, claimTurn: s.turn, done: false }
    else if (e == "invoke" and reserved(s) and s.probe == "clear") { ...s, holder: "command" }
    else if (e == "settle" and s.broker == "live") { ...s, holder: "", claimant: none, claimTurn: 0 }
    else if ((e == "sync" or e == "ackLost") and s.broker == "live" and current(s))
      { ...s, history: pump(s.history,e == "sync") }
    else if (e == "repeatFirst" and s.broker == "live" and s.history.applied > 0)
      { ...s, history: applyMarker(s.history,1) }
    else if (Set("usage400","usage600","staleUsage").contains(e) and current(s) and s.broker == "live") {
      val at = if (e == "staleUsage") s.history.installed - 1 else s.history.installed
      { ...s, history: sample(s.history,at,if (e == "usage400") 400 else 600) }
    }
    else compact(s,e)
  }



  pure def advance(s: Book, e: str): Book = {
    if (e == "probeStart" and canProbe(s) and not(Set("checking","stale").contains(s.probe))) { ...s, probe: "checking" }
    else if (e == "probeBusy" or e == "probeError") { ...s, probe: "" }
    else if (e == "probeClear" and Set("checking","stale").contains(s.probe))
      { ...s, probe: if (s.probe == "checking" and canProbe(s)) "clear" else "" }
    else {
      val t = effect(s,e)
      val fresh = canProbe(t) and s.owner == t.owner and s.turn == t.turn and s.holder == t.holder and e != "restart"
      if (fresh or s.probe == "" or s.probe == "stale") t
      else { ...t, probe: if (s.probe == "checking") "stale" else "" }
    }
  }

  type Frame = { session: int, bound: bool, clean: bool, closing: bool, endSession: int, startReason: str,
    calls: int, agents: int, probe: str, quiet: bool, ready: bool, holder: str, stage: str, fenced: bool, installed: int, facts: int, rules: int,
    autoTurn: int, queued: int, applied: int, seen: int, baseline: bool, pending: bool }
  pure def view(s: Book): Frame = {
    val h = s.history
    { session: s.owner.session, bound: s.bound, clean: s.slots == Set(), closing: s.closing,
      endSession: s.ended.session, startReason: s.startReason, calls: s.calls.size(), agents: s.agents.size(), probe: s.probe,
      quiet: quiet(s), ready: reloadable(s),
      holder: s.holder, stage: s.work.stage, fenced: s.fence != 0, installed: h.installed,
      facts: h.facts, rules: h.rules, autoTurn: h.autoTurn, queued: h.installed - h.acked,
      applied: h.applied, seen: h.seen, baseline: h.baseline, pending: h.pending }
  }
  var book: Book
  var state: Frame
  var event: str
  action init = all { book' = initial, state' = view(initial), event' = "init" }
  action take(e: str): bool = all { book' = advance(book,e), state' = view(advance(book,e)), event' = e }
  action step = { nondet e = events.oneOf() take(e) }

  pure def via(s: Book, path: List[str]): Book = path.foldl(s,(b,e) => advance(b,e))
  pure val clutter = via(initial,["bind","turn","agent","call","form","notice","failure","pauseCallback"])
  pure val ready = via(initial,["bind","turn","complete"])
  pure def checked(s: Book): Book = via(s,["probeStart","probeClear"])
  pure val claimed = advance(checked(ready),"reserve")
  pure val running = via(ready,["manual","enter"])
  pure val reading = advance(running,"messages")
  pure val applying = advance(reading,"facts")
  pure val installed = advance(applying,"install")


  run sessionTest = init.expect(clutter.slots == allSlots and endings.forall(e =>
    Set("before","during","after").forall(timing => {
      val first = if (timing == "before") advance(clutter,"nativeB") else clutter
      val closing = advance(first,e)
      val sent = if (timing == "after") advance(closing,"endReturn") else closing
      val b = via(sent,["nativeB","capture","registerFailed"])
      val active = via(b,["bind","turn","call"])
      val t = advance(active,"endReturn")
      val reason = if (e == "clearA" or e == "clearImplicit") "reset" else "switch"
      and {
        closing.closing, closing.slots == Set(), not(quiet(closing)), not(closing.done),
        b.owner.session == 2, b.slots == Set(), quiet(b), not(reloadable(b)), b.startReason == reason,
        t.ended == clutter.owner, t.startReason == reason, not(t.closing), t.slots == active.slots,
        via(t,["callbackExit","callbackWrite","clearA","resumeA"]) == t,
        reloadable(via(t,["toolReturn","complete"])),
        via(t,["nativeA","capture"]).startReason == "",
      }
    })))
  run callbackTest = init.expect({
    val b = via(clutter,["nativeB","capture"])
    val again = via(b,["nativeA","capture"])
    val overlap = via(clutter,["clearA","nativeB","capture","turn","endEntry","resumeImplicit","endReturn"])
    val back = via(overlap,["nativeA","capture","turn","endReturn"])
    and {
      advance(b,"clearA") == b, b.ended == none, b.startReason == "",
      overlap.ended == clutter.owner, overlap.closing, overlap.slots == Set(), overlap.reason == "switch",
      back.ended == overlap.owner, back.startReason == "switch", back.slots == rootSlots, not(back.closing),
      Set(b,again,advance(clutter,"reload"),advance(clutter,"rebind")).forall(s => {
        val live = advance(s,"call")
        s.slots == Set() and advance(s,"callbackWrite") == s and advance(live,"callbackExit") == live and
          advance(live,"callbackWrite") == live
      }),
      not(advance(clutter,"callbackExit").slots.contains("activeCalls")),
      advance(advance(ready,"pauseCallback"),"callbackWrite").slots == noticeSlots.union(diagnostics),
    }
  })


  run endAuthorityTest = init.expect({
    val b = via(clutter,["nativeB","capture","bind","turn","agent","call"])
    val back = via(b,["nativeA","capture","bind","turn","agent","call"])
    val closingB = via(b,["endEntry","resumeImplicit"])
    val closingA = via(back,["endEntry","clearA"])
    and {
      b.endSource == clutter.owner, back.endSource.session == back.owner.session, back.endSource != back.owner,
      Set(b,back,advance(clutter,"reload"),advance(clutter,"rebind")).forall(t =>
        endings.forall(e => via(t,[e,"endReturn"]) == t)),
      closingB.closing, closingB.slots == Set(), advance(closingB,"endReturn").ended == b.owner,
      closingA.closing, closingA.calls == Set(), closingA.agents == Set(), advance(closingA,"endReturn").ended == back.owner,
      advance(advance(b,"endEntry"),"clearA") == advance(b,"endEntry"),
      via(back,["callbackExit","agentExit","callbackWrite"]) == back,
    }
  })


  run concurrencyTest = init.expect(Set(ready,claimed).forall(s => Set("call","agent").forall(kind => {
    val returning = if (kind == "call") "toolReturn" else "agentReturn"
    val callback = if (kind == "call") "callbackExit" else "agentExit"
    val two = via(s,[kind,kind,"pauseCallback"])
    val first = advance(two,returning)
    val second = advance(two,callback)
    val done = advance(first,callback)
    and {
      two.calls.size() + two.agents.size() == 2,
      first != second, advance(second,callback) == second,
      Set(first,second).forall(t => not(quiet(t)) and t.calls.size() + t.agents.size() == 1 and
        via(t,["probeStart","probeClear","reserve","invoke","background"]) == t),
      done == advance(second,returning), quiet(done), canProbe(done),
      via(done,["callbackExit","agentExit"]) == done,
      advance(checked(done),if (s == ready) "reserve" else "invoke").holder != s.holder,
    }
  })))


  run probeTest = init.expect(and {
    via(ready,["probeBusy","probeError","reserve","invoke"]) == ready,
    advance(ready,"probeClear") == ready, claimed.holder == "reserved", not(claimed.done),
    advance(claimed,"invoke") == claimed, advance(checked(claimed),"invoke").holder == "command",
    not(reloadable(advance(claimed,"settle"))),
    Set(ready,claimed).forall(s => {
      val op = if (s == ready) "reserve" else "invoke"
      val start = advance(s,"probeStart")
      and {
        start.probe == "checking", checked(s).probe == "clear",
        Set("probeBusy","probeError").forall(e =>
          via(start,[e,op]) == s and via(checked(s),["probeStart",e,op]) == s),
        Set("call","agent","form","childCompact","nativeB").forall(e => {
          val finishEvent = if (e == "call") "toolReturn" else if (e == "agent") "agentReturn"
            else if (e == "form") "closeForm" else if (e == "nativeB") "nativeA" else "auxReturn"
          val stale = via(start,[e,finishEvent])
          val retry = advance(stale,"probeClear")
          and {
            stale.probe == "stale", retry.probe == "", canProbe(retry), advance(retry,op) == retry,
            via(checked(s),[e,finishEvent,op]).holder == s.holder,
            advance(checked(retry),op).holder != s.holder,
          }
        }),
        Set("rebind","reload","restart","drain","seal").forall(e =>
          via(start,[e,"probeClear",op]).holder == s.holder and advance(checked(s),e).probe == ""),
      }
    }),
    via(claimed,["turn","complete","probeStart","probeClear","invoke"]).holder == "reserved",
  })


  run exclusionTest = init.expect(and {
    reloadable(ready), advance(checked(claimed),"invoke").holder == "command",
    Set("deliver","reserve","background").forall(e => {
      val busy = advance(checked(ready),e)
      val blocked = via(busy,["manual","enter"])
      busy.holder != "" and blocked.work.stage == "entry" and blocked.fence == 0 and
        advance(blocked,"invoke") == blocked and via(blocked,["settle","enter"]).work.stage == "running"
    }),
    Set(running,reading,applying).forall(s =>
      s.fence == s.work.id and s.fence > 0 and not(quiet(s)) and
      Set("deliver","reserve","invoke","background","status").forall(e => advance(s,e) == s)),
    Set("turn","agent","call","form","manual","childCompact","precompute","rebind","reload").forall(e => {
      val t = advance(checked(claimed),e)
      advance(checked(t),"invoke").holder == "reserved"
    }),
    installed.done, reloadable(installed),
    auxiliaries.forall(e => {
      val busy = advance(ready,e)
      val nested = advance(running,e)
      not(quiet(busy)) and advance(busy,"auxReturn") == ready and
        not(quiet(advance(nested,"abort"))) and advance(nested,"auxReturn") == running
    }),
  })


  pure def bindAt(s: Book, at: str, stage: str): Book = if (at == stage) advance(s,"bind") else s
  run bindingTest = init.expect(Set("manual","auto").forall(kind =>
    Set("before","entry","running","facts","rules","after").forall(at => {
      val first = bindAt(advance(initial,"turn"),at,"before")
      val start = bindAt(advance(first,kind),at,"entry")
      val active = bindAt(advance(start,"enter"),at,"running")
      val result = bindAt(advance(active,"messages"),at,"facts")
      val read = bindAt(advance(result,"facts"),at,"rules")
      val t = bindAt(advance(read,"install"),at,"after")
      val sync = advance(t,"sync")
      and {
        t.owner == first.owner, t.bound, t.fence == 0, t.work == idleWork, not(t.done),
        t.history.installed == 1, t.history.facts == 1, t.history.rules == 1,
        t.history.autoTurn == (if (kind == "auto") 1 else 0),
        sync.history.applied == 1, sync.history.acked == 1, sync.history.baseline,
        advance(t,"install") == t,
      }
    })))
  run invalidationTest = init.expect(and {
    Set(running,reading,applying).forall(s =>
      failures.forall(e => {
        val t = advance(s,e)
        t.history == emptyHistory and t.work == idleWork and t.fence == 0 and reloadable(t)
      }) and
      Set("rebind","reload","nativeB","clearImplicit").forall(e => {
        val t = advance(s,e)
        val stale = via(t,["messages","facts","install","retiredReturn"])
        stale.history == emptyHistory and stale.fence == 0 and stale.work == idleWork
      })),
    via(reading,["noFacts","install","sync"]).history ==
      { ...emptyHistory, installed: 1, acked: 1, applied: 1, resets: 1, rules: 1, baseline: true },
    via(initial,["turn","auto","enter","messages","facts","turn","install"]).history.autoTurn == 0,
    via(ready,["manual","enter","abort","manual","enter","retiredReturn"]).fence == 2,
  })



  run handoffTest = init.expect(Set("drain","seal").forall(e => {
    val active = advance(applying,e)
    val done = advance(active,"install")
    val restored = via(done,["reload","restart","sync"])
    and {
      advance(active,"restart").fence == applying.fence,
      done.fence == applying.fence, done.history.applied == 0, done.history.installed == 1,
      via(done,["sync","reserve","deliver","background"]) == done,
      restored.fence == 0, restored.history.applied == 1, restored.history.resets == 1,
      advance(advance(ready,e),"reserve").holder == "",
      via(done,["nativeB","capture","restart","sync"]).history == emptyHistory,
    }
  }))
  run syncTest = init.expect({
    val two = via(installed,["manual","enter","messages","facts","install"])
    val lost = advance(two,"ackLost")
    val late = via(installed,["usage400","sync"])
    val baseline = via(installed,["sync","usage400"])
    val raised = advance(baseline,"usage600")
    and {
      lost.history.applied == 1, lost.history.acked == 0,
      lost.history.installed == 2, lost.history.rules == 2, lost.history.facts == 1,
      late.history == baseline.history, not(baseline.history.pending), baseline.history.seen == 400,
      raised.history.pending, via(raised,["repeatFirst","staleUsage","sync"]) == raised,
      Set(installed,two,lost,advance(lost,"sync")).forall(s =>
        Set("reload","restart","rebind","status").forall(e => {
          val changed = advance(s,e)
          val count = s.history.installed - s.history.acked
          val t = 1.to(count).fold(changed,(b,_) => advance(b,"sync"))
          t.history.applied == s.history.installed and t.history.resets == t.history.applied and
            t.history.acked == t.history.applied and advance(t,"repeatFirst") == t
        })),
    }
  })


  run earlySwitchReplayTest = init.then(take("bind")).then(take("turn")).then(take("agent")).then(take("call"))
    .then(take("form")).then(take("notice")).then(take("failure")).then(take("pauseCallback")).then(take("nativeB"))
    .then(take("clearA")).then(take("endReturn")).then(take("capture")).then(take("bind"))
    .then(take("callbackWrite")).then(take("turn")).then(take("complete"))
    .then(take("probeStart")).then(take("probeClear")).then(take("reserve"))
    .then(take("probeStart")).then(take("probeClear")).then(take("invoke"))
  run unnamedReplayTest = init.then(take("bind")).then(take("turn")).then(take("call")).then(take("pauseCallback"))
    .then(take("nativeB")).then(take("resumeImplicit")).then(take("capture")).then(take("registerFailed"))
    .then(take("bind")).then(take("turn")).then(take("call")).then(take("endReturn")).then(take("callbackExit"))
    .then(take("complete")).then(take("reserve")).then(take("toolReturn"))
    .then(take("probeStart")).then(take("probeClear")).then(take("reserve"))
  run delayedReplayTest = init.then(take("turn")).then(take("resumeA")).then(take("endReturn"))
    .then(take("nativeB")).then(take("capture")).then(take("bind")).then(take("clearA"))
    .then(take("agent")).then(take("form")).then(take("agentReturn")).then(take("closeForm"))
    .then(take("nativeA")).then(take("capture"))
  run returningReplayTest = init.then(take("bind")).then(take("call")).then(take("pauseCallback"))
    .then(take("nativeB")).then(take("capture")).then(take("nativeA")).then(take("capture"))
    .then(take("bind")).then(take("call")).then(take("callbackExit")).then(take("callbackWrite")).then(take("toolReturn"))
  run lateImplicitReplayTest = init.then(take("nativeB")).then(take("capture")).then(take("bind")).then(take("turn"))
    .then(take("clearImplicit")).then(take("endReturn")).then(take("call")).then(take("resumeImplicit"))
    .then(take("endEntry")).then(take("resumeImplicit")).then(take("endReturn"))
  run lateNamedReplayTest = init.then(take("endEntry")).then(take("nativeB")).then(take("capture"))
    .then(take("nativeA")).then(take("capture")).then(take("bind")).then(take("turn"))
    .then(take("clearA")).then(take("endReturn")).then(take("agent")).then(take("resumeA"))
    .then(take("endEntry")).then(take("clearA")).then(take("endReturn"))
  run overlapReplayTest = init.then(take("bind")).then(take("turn")).then(take("clearA")).then(take("nativeB"))
    .then(take("capture")).then(take("bind")).then(take("turn")).then(take("endEntry")).then(take("resumeImplicit")).then(take("endReturn"))
    .then(take("nativeA")).then(take("capture")).then(take("turn")).then(take("endReturn"))
  run populateReplayTest = init.then(take("turn")).then(take("auto")).then(take("enter")).then(take("bind"))
    .then(take("messages")).then(take("facts")).then(take("install")).then(take("sync")).then(take("complete"))
  run lateBindReplayTest = init.then(take("manual")).then(take("enter")).then(take("messages"))
    .then(take("bind")).then(take("facts")).then(take("install")).then(take("sync")).then(take("reserve"))
  run rebindReplayTest = init.then(take("bind")).then(take("manual")).then(take("enter")).then(take("messages"))
    .then(take("rebind")).then(take("retiredReturn")).then(take("auto")).then(take("enter"))
    .then(take("retiredReturn")).then(take("messages")).then(take("noFacts")).then(take("install")).then(take("sync"))
  run endCompactReplayTest = init.then(take("turn")).then(take("auto")).then(take("enter")).then(take("messages"))
    .then(take("facts")).then(take("clearImplicit")).then(take("nativeB")).then(take("capture")).then(take("bind"))
    .then(take("endReturn")).then(take("retiredReturn")).then(take("sync"))
  run exclusionReplayTest = init.then(take("bind")).then(take("turn")).then(take("complete"))
    .then(take("deliver")).then(take("manual")).then(take("enter")).then(take("settle")).then(take("enter"))
    .then(take("deliver")).then(take("background")).then(take("reserve")).then(take("messages")).then(take("facts"))
    .then(take("install")).then(take("probeBusy")).then(take("probeError")).then(take("reserve")).then(take("invoke"))
    .then(take("probeStart")).then(take("probeClear")).then(take("reserve"))
    .then(take("probeStart")).then(take("probeClear")).then(take("invoke"))
  run reservedReplayTest = init.then(take("bind")).then(take("turn")).then(take("complete"))
    .then(take("probeStart")).then(take("probeClear")).then(take("reserve"))
    .then(take("manual")).then(take("invoke")).then(take("enter")).then(take("settle")).then(take("enter"))
    .then(take("abort")).then(take("background"))
  run concurrentCallsReplayTest = init.then(take("bind")).then(take("turn")).then(take("complete"))
    .then(take("call")).then(take("call")).then(take("toolReturn")).then(take("reserve")).then(take("invoke"))
    .then(take("probeStart")).then(take("probeClear")).then(take("reserve")).then(take("toolReturn"))
    .then(take("probeStart")).then(take("probeClear")).then(take("reserve"))
    .then(take("agent")).then(take("agent")).then(take("pauseCallback")).then(take("agentExit")).then(take("agentExit"))
    .then(take("probeStart")).then(take("probeClear")).then(take("invoke")).then(take("agentReturn"))
    .then(take("probeStart")).then(take("probeClear")).then(take("invoke"))
  run concurrentAgentsReplayTest = init.then(take("bind")).then(take("turn")).then(take("complete"))
    .then(take("agent")).then(take("agent")).then(take("agentReturn")).then(take("reserve")).then(take("invoke"))
    .then(take("agentReturn")).then(take("probeStart")).then(take("probeClear")).then(take("reserve"))
    .then(take("call")).then(take("call")).then(take("pauseCallback")).then(take("callbackExit")).then(take("callbackExit"))
    .then(take("probeStart")).then(take("probeClear")).then(take("invoke")).then(take("toolReturn"))
    .then(take("probeStart")).then(take("probeClear")).then(take("invoke"))
  run probeReplayTest = init.then(take("bind")).then(take("turn")).then(take("complete"))
    .then(take("probeStart")).then(take("probeBusy")).then(take("reserve"))
    .then(take("probeStart")).then(take("probeError")).then(take("reserve"))
    .then(take("probeStart")).then(take("agent")).then(take("agentReturn")).then(take("probeClear")).then(take("reserve"))
    .then(take("probeStart")).then(take("probeClear")).then(take("reserve")).then(take("invoke"))
    .then(take("probeStart")).then(take("call")).then(take("toolReturn")).then(take("probeClear")).then(take("invoke"))
    .then(take("probeStart")).then(take("probeError")).then(take("invoke"))
    .then(take("probeStart")).then(take("probeClear")).then(take("invoke"))
  run abortReplayTest = init.then(take("bind")).then(take("childCompact")).then(take("auxReturn"))
    .then(take("manual")).then(take("enter")).then(take("precompute")).then(take("throw")).then(take("auxReturn"))
    .then(take("manual")).then(take("enter")).then(take("skip")).then(take("auto")).then(take("enter")).then(take("invalid"))
  run handoffReplayTest = init.then(take("bind")).then(take("manual")).then(take("enter"))
    .then(take("drain")).then(take("messages")).then(take("seal")).then(take("facts")).then(take("install"))
    .then(take("reload")).then(take("sync")).then(take("restart")).then(take("sync")).then(take("bind"))
  run restartReplayTest = init.then(take("bind")).then(take("manual")).then(take("enter"))
    .then(take("restart")).then(take("deliver")).then(take("reload")).then(take("bind"))
    .then(take("background")).then(take("retiredReturn")).then(take("deliver"))
  run receiptsReplayTest = init.then(take("bind")).then(take("usage600")).then(take("manual")).then(take("enter"))
    .then(take("messages")).then(take("facts")).then(take("install")).then(take("ackLost")).then(take("reload"))
    .then(take("bind")).then(take("auto")).then(take("enter")).then(take("messages")).then(take("facts"))
    .then(take("install")).then(take("status")).then(take("sync")).then(take("usage400")).then(take("sync"))
    .then(take("staleUsage")).then(take("usage600")).then(take("repeatFirst")).then(take("rebind"))
}
