

module daemonQueue {
  type Owner = { rpc: int, thread: int }

  type Request = { owner: Owner, number: int, write: bool, registration: bool, verifier: bool }
  type View = { gate: str, reads: int, uncertain: bool, writes: int }
  type Queue = {
    owner: Owner, dedicated: bool, flight: Set[Request], waits: Set[Request], stage: str, view: View
  }
  pure val root = { rpc: 1, thread: 1 }
  pure val initial: Queue = {
    owner: root, dedicated: false, flight: Set(), waits: Set(), stage: "clear",
    view: { gate: "idle", reads: 0, uncertain: false, writes: 0 }
  }
  pure val registration = Set("hook","mcp")
  pure val attempts = registration.union(Set("read","write"))
  pure val deadlines = Set("timeout","readTimeout","writeTimeout")
  pure val replies = Set("lateFirst","lateSecond","lateWrite")
  pure val events = attempts.union(deadlines).union(replies).union(Set("dedicated","active","elapse","success","mismatch"))
  pure def report(s: Queue, outcome: str): Queue = s.with("view",s.view.with("gate",outcome))
  pure def held(s: Queue): bool = s.waits != Set() or s.stage == "checking"
  pure def noWrite(s: Queue): bool = not(s.waits.exists(r => r.write))



  pure def send(s: Queue, e: str): Queue = {
    val write = e == "write"
    val trusted = registration.contains(e)
    val verify = held(s) and not(s.dedicated) and noWrite(s) and not(write) and
      (s.stage == "open" or (s.stage == "stale" and trusted))
    if (held(s) and not(verify))
      report(s,if (s.dedicated) "wedged" else if (trusted) "unverified" else "held")
    else {
      val n = if (write) s.view.writes+1 else s.view.reads+1
      val call = { owner: s.owner, number: n, write: write, registration: trusted, verifier: verify }
      val view = if (write) s.view.with("writes",n) else s.view.with("reads",n)
      { ...s, flight: s.flight.union(Set(call)), stage: if (verify) "checking" else s.stage,
        view: view.with("gate","sent") }
    }
  }
  pure def expire(s: Queue, e: str): Queue = {
    val expired = s.flight.filter(r => e == "timeout" or r.write == (e == "writeTimeout"))
    if (expired == Set()) s
    else {
      val stage = if (expired.exists(r => r.verifier)) "cool" else if (s.stage == "clear") "stale" else s.stage
      val view = s.view.with("uncertain",s.view.uncertain or expired.exists(r => r.write))
      { ...s, flight: s.flight.filter(r => not(expired.contains(r))), waits: s.waits.union(expired), stage: stage,
        view: view.with("gate",if (expired.exists(r => r.registration)) "unverified" else "idle") }
    }
  }

  pure def progress(s: Queue, source: Owner): Queue =
    if (source == s.owner and not(s.dedicated) and noWrite(s) and s.stage == "stale") s.with("stage","open")
    else s

  pure def late(s: Queue, source: Owner, number: int, write: bool): Queue = {
    val remaining = s.waits.filter(r => r.owner != source or r.number != number or r.write != write)
    { ...s, waits: remaining, stage: if (remaining == Set() and s.stage != "checking") "clear" else s.stage }
  }

  pure def finish(s: Queue, source: Owner, number: int, matches: bool): Queue = {
    val answered = s.flight.filter(r => r.owner == source and r.number == number and not(r.write))
    if (answered == Set()) s
    else {
      val verifying = answered.exists(r => r.verifier)
      val remaining = if (matches and verifying) s.waits.filter(r => r.write or r.number >= number) else s.waits
      val stage = if (not(verifying)) s.stage else if (remaining == Set()) "clear" else "cool"
      { ...s, flight: s.flight.filter(r => not(answered.contains(r))), waits: remaining, stage: stage,
        view: s.view.with("gate",if (matches and remaining == Set()) "verified" else "unverified") }
    }
  }
  pure def advance(before: Queue, e: str): Queue = {
    val s = report(before,"idle")
    if (e == "dedicated" and s == initial) s.with("dedicated",true)
    else if (attempts.contains(e)) send(s,e)
    else if (deadlines.contains(e)) expire(s,e)
    else if (e == "active") progress(s,s.owner)
    else if (e == "elapse" and Set("stale","cool").contains(s.stage)) s.with("stage","open")
    else if (replies.contains(e)) late(s,s.owner,if (e == "lateSecond") 2 else 1,e == "lateWrite")
    else if (e == "success" or e == "mismatch") finish(s,s.owner,s.view.reads,e == "success")
    else s
  }
  pure def path(s: Queue, log: List[str]): Queue = log.foldl(s,(q,e) => advance(q,e))
  pure def safe(s: Queue, e: str): bool = {
    val t = advance(s,e)
    all {
      t.view.gate == "wedged" implies t.dedicated,
      s.view.uncertain implies t.view.uncertain,
      t.flight.filter(r => r.verifier).size() <= 1,
      (t.stage == "checking") == t.flight.exists(r => r.verifier),
      t.view.writes > s.view.writes implies (e == "write" and not(held(s))),
      (t.view.reads > s.view.reads and held(s)) implies
        (not(s.dedicated) and noWrite(s) and s.stage != "checking" and s.stage != "cool" and t.stage == "checking"),
      (e != "lateWrite") implies s.waits.filter(r => r.write).forall(r => t.waits.contains(r)),
      (registration.contains(e) and not(s.dedicated) and t.view.gate != "sent") implies t.view.gate == "unverified",
      (e == "active" or e == "elapse" or registration.contains(e)) implies t.waits == s.waits,
    }
  }

  var queue: Queue
  var state: View
  var event: str
  action init = all { queue' = initial, state' = initial.view, event' = "init" }
  action take(e: str): bool = {
    val q = advance(queue,e)
    all { events.contains(e), queue' = q, state' = q.view, event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }
  pure val stale = path(initial,["read","timeout"])
  pure val checking = advance(stale,"hook")
  pure val cooling = advance(checking,"timeout")
  run retryTest = init.expect({
    val raced = advance(checking,"lateFirst")
    val opened = advance(cooling,"elapse")
    val dedicated = path(initial,["dedicated","read","timeout"])
    all {
      Set(initial,stale,checking,raced,cooling,opened,dedicated).forall(s => events.forall(e => safe(s,e))),
      advance(stale,"read").view.gate == "held" and advance(stale,"write").view.gate == "held",
      registration.forall(e => advance(stale,e).stage == "checking"),
      Set(checking,raced,cooling,advance(cooling,"active")).forall(s =>
        attempts.forall(e => advance(s,e).view.gate != "sent")),
      Set("active","elapse").forall(e => {
        val granted = advance(stale,e)
        all {
          advance(granted,"write").view.gate == "held" and path(granted,["read","success","write"]).view.writes == 1,
          path(dedicated,[e,"read"]).view.gate == "wedged",
        }
      }),
      path(dedicated,["lateFirst","read"]).view.gate == "sent",
      path(opened,["read","success","write"]).view.writes == 1,
      path(checking,["mismatch","write"]).view.gate == "held",
    }
  })
  run ownershipTest = init.expect({
    val concurrent = path(initial,["read","read","timeout"])
    val oneLeft = advance(concurrent,"lateFirst")
    val newer = path(checking,["success","read","timeout"])
    all {
      Set({rpc:2,thread:1},{rpc:1,thread:2}).forall(other =>
        late(stale,other,1,false) == stale and progress(stale,other) == stale and finish(checking,other,2,true) == checking),
      oneLeft.waits.size() == 1 and advance(oneLeft,"lateFirst") == oneLeft,
      advance(oneLeft,"write").view.gate == "held" and path(oneLeft,["lateSecond","write"]).view.writes == 1,
      advance(newer,"lateFirst") == newer and finish(newer,root,2,true) == newer,
      advance(newer,"write").view.gate == "held",
    }
  })
  run mutationTest = init.expect({
    val both = path(initial,["read","write","timeout"])
    val writeOnly = advance(both,"lateFirst")

    val raced = path(initial,["read","write","readTimeout","hook","writeTimeout","success"])
    Set(both,writeOnly,raced).forall(s => {
      val resumed = path(s,["lateFirst","lateWrite","read"])
      all {
        s.view.uncertain and s.view.writes == 1 and not(noWrite(s)),
        events.forall(e => safe(s,e)),
        attempts.forall(e => path(s,["active","elapse",e]).view.gate != "sent"),
        resumed.view.gate == "sent" and advance(resumed,"success").view.uncertain,
      }
    })
  })


  run registrationReplayTest = init.then(take("read")).then(take("timeout")).then(take("read"))
    .then(take("write")).then(take("hook")).then(take("mcp")).then(take("write")).then(take("timeout"))
    .then(take("hook")).then(take("mcp")).then(take("active")).then(take("read")).then(take("elapse"))
    .then(take("mcp")).then(take("success")).then(take("write"))

  run mismatchReplayTest = init.then(take("read")).then(take("timeout")).then(take("hook"))
    .then(take("mismatch")).then(take("mcp")).then(take("write")).then(take("elapse"))
    .then(take("write")).then(take("read")).then(take("success")).then(take("write"))
  run progressReplayTest = init.then(take("read")).then(take("timeout")).then(take("active"))
    .then(take("write")).then(take("read")).then(take("hook")).then(take("success")).then(take("read"))
    .then(take("timeout")).then(take("lateFirst")).then(take("write")).then(take("elapse"))
    .then(take("read")).then(take("success")).then(take("write"))
  run pairedReplayTest = init.then(take("read")).then(take("read")).then(take("timeout"))
    .then(take("lateFirst")).then(take("write")).then(take("lateFirst")).then(take("write"))
    .then(take("lateSecond")).then(take("read")).then(take("success"))
  run mutationReplayTest = init.then(take("read")).then(take("write")).then(take("timeout"))
    .then(take("active")).then(take("hook")).then(take("elapse")).then(take("mcp"))
    .then(take("read")).then(take("write")).then(take("lateFirst")).then(take("hook"))
    .then(take("read")).then(take("lateWrite")).then(take("read")).then(take("success"))
  run dedicatedReplayTest = init.then(take("dedicated")).then(take("read")).then(take("timeout"))
    .then(take("active")).then(take("read")).then(take("elapse")).then(take("read"))
    .then(take("write")).then(take("lateFirst")).then(take("read")).then(take("success"))
}
