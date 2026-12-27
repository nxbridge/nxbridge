

module runtimeIncidents {



  type Stamp = { kind: str, group: int, member: int, peer: int, session: int, key: int, binding: int,
    endpoint: int, endpointBinding: int, runtime: int, pid: int, procStart: int, line: int }
  pure val original = { kind: "pair", group: 1, member: 1, peer: 1, session: 1, key: 1, binding: 1,
    endpoint: 1, endpointBinding: 1, runtime: 1, pid: 1, procStart: 1, line: 1 }
  pure val absent = { ...original, kind: "", group: 0, member: 0, endpoint: 0 }
  type Incident = { id: int, scope: Stamp, phase: str, code: str, since: int, lastFailureAt: int,
    attempts: int, successAt: int, retryAt: int }
  pure val empty = { id: 0, scope: absent, phase: "closed", code: "", since: -1, lastFailureAt: -1,
    attempts: 0, successAt: -1, retryAt: -1 }
  type Probe = { serial: int, scope: Stamp, id: int, attempts: int }
  pure val noProbe = { serial: 0, scope: absent, id: 0, attempts: 0 }
  type Claim = { scope: Stamp, sender: int, open: bool, queued: bool }
  pure val noClaim = { scope: absent, sender: 0, open: false, queued: false }
  type Book = { now: int, target: Stamp, active: bool, moving: bool, sender: int, senderReady: bool,
    pending: bool, other: bool, claim: Claim, contact: int, issued: int, probe: Probe, previous: Probe,
    allocated: int, row: Incident, roomRetry: str, nextAt: int }
  pure val start = 10000000
  pure def initial(kind: str): Book = {
    now: start, target: { ...original, kind: kind }, active: true, moving: false, sender: 1, senderReady: true,
    pending: false, other: false, claim: noClaim, contact: -1, issued: 0, probe: noProbe, previous: noProbe,
    allocated: 0, row: empty, roomRetry: "", nextAt: -1
  }
  pure val kinds = Set("pair","room")
  pure val paths = Set("claude_inbox_missing","codex_socket_target_missing")
  pure val failures = paths.union(Set("timeout","reply_socket_conflict","authentication_failed","invalid_response"))
  pure val delays = [1000,2000,4000,8000,15000,30000,60000]
  pure val stability = 30000
  pure def attached(s: Book): bool = s.active and s.target.group > 0 and s.target.endpoint > 0
  pure def writable(s: Book): bool = attached(s) and not(s.moving)
  pure def stable(i: Incident, now: int): bool =
    i.phase == "recovering" and i.successAt >= 0 and now - i.successAt >= stability


  pure def current(s: Book): Incident =
    if (not(attached(s)) or s.row.scope != s.target or s.row.phase == "closed" or stable(s.row,s.now)) empty
    else s.row
  pure def repair(s: Book): Book = {
    val i = current(s)

    val row = if (i.successAt > s.now) { ...i, successAt: s.now } else i
    { ...s, row: row }
  }


  pure def canProbe(s: Book): bool = {
    val i = current(s)
    writable(s) and i.phase != "recovering" and
      (paths.contains(i.code) or (i.code == "timeout" and not(s.pending or s.other)))
  }

  pure def retryDue(s: Book): bool = {
    val i = current(s)
    if (s.target.kind == "room") s.nextAt <= s.now or s.nextAt - s.now > 10000
    else i.id == 0 or paths.contains(i.code) or i.phase == "recovering" or s.now < i.lastFailureAt or s.now >= i.retryAt
  }
  pure def failure(s: Book, code: str, delivery: bool): Book = {
    val i = current(s)
    val same = i.id > 0
    val repeated = paths.contains(code) and i.phase == "blocked" and (code == i.code or not(paths.contains(i.code)))
    val attempts = i.attempts + 1
    val transient = code == "timeout"
    val room = delivery and s.target.kind == "room"
    val index = if (attempts < 7) attempts-1 else 6
    val delay = if (room) 10000 else if (not(transient)) 900000 else delays[index]
    val id = if (same) i.id else s.allocated + 1
    val failed = { id: id, scope: s.target, code: code, phase: if (transient) "observing" else "blocked",
      since: if (same and i.code == code) i.since else s.now, lastFailureAt: s.now,
      attempts: attempts, retryAt: s.now + delay, successAt: -1 }
    if (not(writable(s))) s

    else { ...s, allocated: id, row: if (repeated) i else failed,
      probe: if (repeated) noProbe else s.probe, roomRetry: if (room) code else s.roomRetry,
      nextAt: if (room) s.now+10000 else s.nextAt }
  }
  pure def recover(s: Book): Book = {
    val i = current(s)


    if (attached(s) and s.row.scope == s.target and stable(s.row,s.now)) { ...s, row: empty }
    else if (i.id == 0 or (i.phase == "recovering" and i.successAt <= s.now)) s
    else { ...s, row: { ...i, phase: "recovering", successAt: s.now, retryAt: -1 } }
  }



  pure def claim(s: Book): Book =
    if (not(writable(s) and s.senderReady)) s
    else { ...s, pending: true, claim: { scope: s.target, sender: s.sender, open: true, queued: false } }
  pure def receipt(s: Book, queued: bool): Book = {
    val c = s.claim
    val settled = { ...s, claim: { ...c, open: false, queued: queued } }

    if (not(c.open)) (if (c.queued and not(queued) and c.scope == s.target) { ...settled, pending: false } else s)
    else if (not(writable(s)) or c.scope != s.target) settled
    else recover({ ...settled, pending: queued, probe: noProbe,
      contact: if (s.senderReady and c.sender == s.sender) s.now else s.contact })
  }



  pure def beginProbe(s: Book): Book = {
    val p = { serial: s.issued + 1, scope: s.target, id: s.row.id, attempts: s.row.attempts }
    if (not(writable(s))) s else { ...s, issued: p.serial, previous: s.probe, probe: p }
  }
  pure def finishProbe(s: Book, p: Probe, outcome: str): Book = {
    val fresh = writable(s) and p.scope == s.target and p.id == s.row.id and p.attempts == s.row.attempts
    val done = { ...s, probe: noProbe }
    if (p.serial == 0 or p.serial != s.probe.serial) s
    else if (not(fresh)) done
    else if (paths.contains(outcome)) failure(done,outcome,false)
    else if (outcome == "reachable" and canProbe(done)) recover(done)
    else done
  }
  pure def patrol(s: Book): Book = {
    val t = repair(s)
    if (canProbe(t) and t.probe.serial == 0) beginProbe(t) else t
  }
  pure def restart(s: Book): Book = repair({ ...s, probe: noProbe, previous: noProbe })
  pure def elapsed(s: Book, ms: int): Book = { ...s, now: s.now + ms }




  type View = { now: int, stored: bool, id: int, phase: str, code: str, since: int,
    lastFailureAt: int, attempts: int, retryAt: int, group: str, contact: int }
  pure def project(s: Book): View = {
    val i = current(s)
    { now: s.now, stored: s.row.id > 0, id: i.id, phase: i.phase, code: i.code,
      since: if (i.phase == "recovering") i.successAt else i.since, lastFailureAt: i.lastFailureAt,
      attempts: i.attempts, retryAt: i.retryAt, group: if (s.target.kind == "room") i.code else "", contact: s.contact }
  }

  pure val reads = Set("current","status","withObservation","doctor")
  pure val noEvidence = Set("held","refused","unknown","skipped","historyOnly","wrongAttempt","handshake","rollback")
  pure val senders = Set("pauseSender","detachSender","rotateSender","rejoinSender","unrelated")
  pure val outcomes = Set("reachable","blocked","starting","unverified","threadOnly")
  pure val changes = Set("promote","leave","rejoin","session","binding","endpoint","inactive","transition","reactivate","address")
  pure val times = Map("ms"->1,"before"->29999,"stable"->30000,"clockBack" -> -600000)
  pure val events = reads.union(noEvidence).union(senders).union(outcomes).union(changes)
    .union(times.keys()).union(failures).union(Set("claim","observed","queued","enqueue","drain","resumeSender",
      "probe","oldReachable","oldMissing","inboxGone","socketGone","patrol","repair","restart","handoff",
      "legacy","legacyClosed","ready","autoClaim"))
  pure def changeTarget(s: Book, e: str): Book = {
    val t = s.target
    if (e == "promote") repair({ ...s, target: { ...t, kind: "room" } })
    else if (e == "leave") repair({ ...s, target: { ...t, group: 0 }, roomRetry: "", nextAt: -1, other: false, pending: false })
    else if (e == "rejoin") repair({ ...s, target: { ...t, group: 1, member: t.member+1 }, roomRetry: "", nextAt: -1, other: false, pending: false })
    else if (e == "reactivate" or e == "address") { ...s, active: true, target: { ...t, line: t.line+1 }, nextAt: -1 }
    else if (e == "session") { ...s, target: { ...t, session: t.session+1 } }
    else if (e == "binding") { ...s, target: { ...t, binding: t.binding+1, endpointBinding: t.binding+1 } }
    else if (e == "endpoint") { ...s, active: true, target: { ...t, endpoint: t.endpoint+1 } }
    else if (e == "inactive") { ...s, active: false }
    else { ...s, moving: true }
  }
  pure def advance(s: Book, e: str): Book = {
    if (times.keys().contains(e)) elapsed(s,times.get(e))
    else if (changes.contains(e)) changeTarget(s,e)
    else if (e == "ready") { ...s, moving: false }
    else if (e == "restart" or e == "handoff") restart(s)
    else if (e == "repair") repair(s)
    else if (e == "legacy" or e == "legacyClosed") {
      val i = failure(initial(s.target.kind),"timeout",true).row
      { ...s, allocated: i.id, row: if (e == "legacy") { ...i, scope: absent } else { ...i, phase: "closed" } }
    }
    else if (e == "enqueue" or e == "drain") { ...s, other: e == "enqueue" }
    else if (e == "pauseSender" or e == "resumeSender") { ...s, senderReady: e == "resumeSender" }
    else if (e == "detachSender" or e == "rotateSender" or e == "rejoinSender")
      { ...s, sender: s.sender+1, senderReady: e != "detachSender" }
    else if (e == "claim" or (e == "autoClaim" and retryDue(s))) claim(s)
    else if (e == "observed" or e == "queued") receipt(s,e == "queued")
    else if (e == "patrol") patrol(s)
    else if (e == "probe") beginProbe(s)
    else if (e == "oldReachable" or e == "oldMissing")
      finishProbe(s,s.previous,if (e == "oldReachable") "reachable" else "claude_inbox_missing")
    else if (e == "inboxGone" or e == "socketGone")
      finishProbe(s,s.probe,if (e == "inboxGone") "claude_inbox_missing" else "codex_socket_target_missing")
    else if (outcomes.contains(e)) finishProbe(s,s.probe,e)
    else if (failures.contains(e)) failure(s,e,true)
    else s
  }



  pure def mismatches(t: Stamp): Set[Stamp] = Set(
    { ...t, kind: if (t.kind == "pair") "room" else "pair" }, { ...t, group: 2 }, { ...t, member: 2 },
    { ...t, peer: 2 }, { ...t, session: 2 }, { ...t, key: 2 }, { ...t, binding: 2 },
    { ...t, endpoint: 2 }, { ...t, endpointBinding: 2 }, { ...t, runtime: 2 }, { ...t, pid: 2 },
    { ...t, procStart: 2 }, { ...t, line: 2 })
  pure def isolated(s: Book): bool = {
    val observed = receipt(s,false)
    val newer = failure(s,"timeout",true)
    and {
      project(s).id == 0 and project(s).group == "" and project(s).stored,
      repair(s).row == empty and restart(s).row == empty,
      observed.row == s.row and observed.contact == -1,
      finishProbe(s,s.probe,"reachable").row == s.row,
      finishProbe(s,s.probe,"claude_inbox_missing").row == s.row,
      if (s.active and s.target.group > 0)
        newer.row.id != s.row.id and newer.row.attempts == 1 and receipt(newer,false).row == newer.row
      else newer == s,
    }
  }
  pure def scopeLaw(kind: str, member: int): bool = {
    val base = initial(kind)
    val t = { ...base.target, member: member }
    val s = beginProbe(claim(failure({ ...base, target: t },"timeout",true)))
    val moving = changeTarget(s,"transition")
    val departed = changeTarget(s,"leave")
    val rejoined = changeTarget(departed,"rejoin")
    and {
      current(s) == s.row and s.row.id == 1 and s.row.scope == t,
      mismatches(t).size() == 13 and mismatches(t).forall(x => isolated({ ...s, target: x })),
      isolated(changeTarget(s,"inactive")),
      isolated({ ...s, target: { ...t, group: 0 } }),
      receipt(moving,false).row == s.row and finishProbe(moving,s.probe,"reachable").row == s.row,
      departed.row == empty and rejoined.row == empty and rejoined.target.member != t.member,
      (kind == "pair") implies changeTarget(s,"promote").row == empty,
      advance(s,"unrelated") == s,
    }
  }


  pure def purityLaw(kind: str): bool = {
    val base = initial(kind)
    val failed = failure(base,"timeout",true)
    val success = recover(failed)
    val legacy = advance(base,"legacy")
    val closed = advance(base,"legacyClosed")
    val expired = elapsed(success,30000)
    val hidden = Set(legacy,closed,expired,changeTarget(failed,"inactive"),changeTarget(failed,"endpoint"))
    and {
      hidden.forall(s => s.row.id > 0 and current(s) == empty and not(project(repair(s)).stored)),
      hidden.union(Set(base,failed,success,elapsed(success,29999))).forall(s => reads.forall(e => {
        val once = advance(s,e)
        once == s and advance(once,e) == s and project(once) == project(s)
      })),
      restart(failed).row == failed.row and restart(success).row == success.row,
      restart(legacy).row == empty and restart(closed).row == empty,
    }
  }


  pure def progress(s: Book): bool = {
    val before = elapsed(s,29999)
    val due = elapsed(s,30000)
    val settled = patrol(due)
    val relapse = failure(before,s.row.code,true)
    val fresh = failure(due,s.row.code,true)
    val rewind = elapsed(before,-600000)
    val adjusted = patrol(rewind)
    and {
      s.row.phase == "recovering" and s.row.successAt == s.now and s.row.retryAt == -1,
      project(before).phase == "recovering" and project(before).since == s.now,
      recover(before).row == s.row and restart(before).row == s.row,
      project(due).id == 0 and project(due).stored and current(elapsed(due,1)) == empty,
      settled.row == empty and recover(due).row == empty and current(elapsed(settled,-600000)) == empty,
      relapse.row.id == s.row.id and relapse.row.attempts == s.row.attempts+1,
      relapse.row.since == s.row.since and relapse.row.lastFailureAt == before.now,
      relapse.row.successAt == -1 and current(elapsed(relapse,1)) == relapse.row,
      fresh.row.id != s.row.id and fresh.row.attempts == 1 and fresh.row.since == due.now,
      current(rewind).phase == "recovering" and adjusted.row.successAt == rewind.now and recover(rewind).row == adjusted.row,
      current(elapsed(adjusted,29999)).phase == "recovering" and patrol(elapsed(adjusted,30000)).row == empty,
    }
  }
  pure def deliveryLaw(kind: str, code: str, e: str, queued: bool, offset: int): bool = {

    val pending = failure(claim(initial(kind)),code,true)
    val s = elapsed(advance(pending,e),offset)
    val t = receipt(s,queued)
    val later = failure(elapsed(t,1),code,true)
    and {
      s.row.id > 0 and s.row.successAt == -1,
      t.row.id == s.row.id and t.row.attempts == s.row.attempts and t.row.lastFailureAt == start,
      t.row.phase == "recovering" and t.row.successAt == start+offset,
      t.contact == (if (e == "unrelated") t.now else -1),
      t.pending == queued and not(t.claim.open),
      receipt(later,queued) == later and later.row.successAt == -1,
      patrol(elapsed(t,30000)).row == empty,
    }
  }
  pure def retryLaw(kind: str): bool = {
    val base = initial(kind)
    val first = failure(base,"timeout",true)
    val again = failure(elapsed(first,1),"timeout",true)
    val many = 1.to(8).fold(again,(s,_) => failure(s,"timeout",true))
    val blocked = failure(elapsed(many,1),"authentication_failed",true)
    and {
      first.row.phase == "observing" and first.row.retryAt == start + (if (kind == "room") 10000 else 1000),
      again.row.retryAt == start+1 + (if (kind == "room") 10000 else 2000),
      many.row.attempts == 10 and many.row.since == start,
      many.row.retryAt == start+1 + (if (kind == "room") 10000 else 60000),
      blocked.row.phase == "blocked" and blocked.row.since == start+2,
      blocked.row.retryAt == start+2 + (if (kind == "room") 10000 else 900000),
      noEvidence.forall(e => advance(claim(blocked),e) == claim(blocked)),
      paths.forall(code => {
        val missing = failure(base,code,false)
        val repeated = failure(elapsed(missing,1),code,false)
        repeated.row == missing.row and repeated.row.attempts == 1 and repeated.row.phase == "blocked"
      }),
    }
  }




  pure def probeLaw(kind: str, code: str, pending: bool, outcome: str): bool = {
    val base = initial(kind)
    val failed = failure({ ...base, pending: pending },code,not(paths.contains(code)))
    val s = elapsed(failed,-600000)
    val idle = patrol(s)
    val eligible = code == "claude_inbox_missing" or code == "codex_socket_target_missing" or
      (code == "timeout" and not(pending))
    val forced = beginProbe(s)
    val result = finishProbe(forced,forced.probe,outcome)
    val resumed = finishProbe(idle,idle.probe,outcome)
    and {
      (idle.probe.serial > 0) == eligible,
      result.contact == -1 and result.pending == pending and result.claim == noClaim,
      result.row == resumed.row,
      if (eligible and outcome == "reachable")
        resumed.row.successAt == s.now and resumed.row.phase == "recovering" and patrol(elapsed(resumed,30000)).row == empty
      else resumed.row == failed.row,
    }
  }
  pure def raceLaw(kind: str): bool = {
    val base = initial(kind)
    val startProbe = beginProbe(base)
    val first = failure(startProbe,"timeout",true)
    val busy = beginProbe(first)
    val second = failure(busy,"timeout",true)
    val retired = failure(elapsed(recover(first),30000),"timeout",true)
    val replacement = { ...retired, probe: busy.probe, issued: busy.issued }
    val overlap = beginProbe(busy)
    val proved = receipt(claim(busy),false)
    val emptyProof = receipt(claim(startProbe),false)
    val repeated = failure(beginProbe(failure(base,"claude_inbox_missing",false)),"claude_inbox_missing",true)
    val queued = advance(busy,"enqueue")
    and {
      first.row.id > 0 and finishProbe(first,startProbe.probe,"reachable").row == first.row,
      second.row.id == first.row.id and second.row.attempts == 2 and second.row.lastFailureAt == first.row.lastFailureAt,
      replacement.row.id != first.row.id and replacement.row.attempts == first.row.attempts,
      Set(second,replacement,overlap).forall(s =>
        finishProbe(s,busy.probe,"reachable").row == s.row and finishProbe(s,busy.probe,"claude_inbox_missing").row == s.row),
      finishProbe(overlap,overlap.probe,"reachable").row.phase == "recovering",
      finishProbe(queued,busy.probe,"reachable").row == busy.row,
      finishProbe(proved,busy.probe,"claude_inbox_missing") == proved,
      finishProbe(emptyProof,startProbe.probe,"claude_inbox_missing") == emptyProof,
      repeated.row.attempts == 1 and repeated.probe == noProbe,
      finishProbe(restart(busy),busy.probe,"reachable") == restart(busy),
      finishProbe(restart(busy),busy.probe,"codex_socket_target_missing") == restart(busy),
    }
  }
  pure def roomLaw(code: str): bool = {
    val conflict = failure(initial("room"),"reply_socket_conflict",true)
    val probing = beginProbe(conflict)
    val weak = finishProbe(probing,probing.probe,code)
    val timed = beginProbe(failure(initial("room"),"timeout",true))
    val missing = finishProbe(timed,timed.probe,code)
    val restored = advance(patrol(missing),"reachable")
    val silent = elapsed(restored,30000)
    and {
      project(conflict).group == "reply_socket_conflict" and project(conflict).retryAt == start+10000,
      finishProbe(probing,probing.probe,"reachable").row == conflict.row,
      project(weak).group == "reply_socket_conflict" and weak.row == conflict.row,
      missing.roomRetry == "timeout" and project(missing).code == code and project(missing).group == code,
      project(restored).phase == "recovering" and project(restored).group == code,
      project(silent).group == "" and project(restart(silent)).group == "",
      changeTarget(conflict,"leave").roomRetry == "" and project(changeTarget(conflict,"endpoint")).group == "",
    }
  }



  pure def stages(kind: str): Set[Book] = {
    val base = initial(kind)
    val idle = beginProbe(failure(base,"timeout",true))
    val busy = claim(idle)
    val blocked = failure(busy,"invalid_response",true)
    val missing = beginProbe(failure(busy,"claude_inbox_missing",false))
    val restored = receipt(busy,false)
    Set(base,advance(base,"legacy"),idle,busy,blocked,missing,restored,elapsed(restored,29999),
      elapsed(restored,30000),advance(restored,"clockBack"),advance(busy,"inactive"),advance(busy,"endpoint"),
      advance(busy,"transition"),advance(busy,"leave"),advance(busy,"rotateSender"),restart(busy))
  }
  pure def sourceLaw(s: Book, e: str): bool = {
    val t = advance(s,e)
    val v = project(t)
    val r = s.row
    val p = s.probe
    val currentFailure = s.target == r.scope and s.active and s.target.group > 0 and not(s.moving)
      and Set("observing","blocked").contains(r.phase)
    val delivered = Set("queued","observed").contains(e) and s.claim.open and s.claim.scope == s.target
    val verified = e == "reachable" and p.serial > 0 and p.scope == s.target and p.id == r.id
      and p.attempts == r.attempts and (paths.contains(r.code) or (r.code == "timeout" and not(s.pending or s.other)))
    and {
      (v.id > 0) implies (t.active and t.target.group > 0 and t.row.scope == t.target),
      (r.phase != "recovering" and t.row.phase == "recovering") == (currentFailure and (delivered or verified)),
      (t.contact != s.contact) implies (delivered and s.senderReady and s.sender == s.claim.sender),
      (reads.contains(e) or noEvidence.contains(e)) implies (s == t),
      (v.phase == "recovering") implies (v.retryAt == -1 and v.now - v.since < 30000),
      v.group == (if (t.target.kind == "room") v.code else ""),
    }
  }

  pure def copiesLaw(kind: str): bool = {
    val first = claim(advance(initial(kind),"enqueue"))
    val queued = receipt(first,true)
    val newer = failure(elapsed(queued,1),"timeout",true)
    val observed = receipt(elapsed(newer,1),false)
    val watch = beginProbe(observed)
    val wait = if (kind == "room") 10000 else 1000
    and {
      queued.pending and queued.other and queued.contact == start,
      observed.other and not(observed.pending) and observed.row == newer.row and observed.contact == start,
      finishProbe(watch,watch.probe,"reachable").row == newer.row and not(canProbe(observed)),
      canProbe(advance(observed,"drain")),
      advance(elapsed(newer,wait-1),"autoClaim") == elapsed(newer,wait-1),
      advance(elapsed(newer,wait),"autoClaim").claim.open,
      advance(elapsed(newer,-600000),"autoClaim").claim.open,
      advance(newer,"claim").claim.open,
    }
  }
  pure def strongerLaw(kind: str, code: str, path: str): bool = {
    val s = beginProbe(failure(initial(kind),code,true))
    val t = beginProbe(finishProbe(s,s.probe,path))
    val result = finishProbe(t,t.probe,"reachable")
    result.row == s.row and patrol(elapsed(result,30000)).row == s.row
  }

  var book: Book
  var state: View
  var event: str
  action init(kind: str): bool = all {
    book' = initial(kind), state' = project(initial(kind)), event' = if (kind == "room") "initRoom" else "initPair"
  }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }



  run scopeTest = init("pair").expect(scopeLaw("pair",0) and kinds.forall(k => scopeLaw(k,1) and purityLaw(k)))
  run deliveryTest = init("pair").expect(kinds.forall(k => failures.forall(c => senders.forall(e =>
    Set(true,false).forall(q => Set(-600000,0,1).forall(ms => deliveryLaw(k,c,e,q,ms)))))))
  run idleTest = init("room").expect(kinds.forall(k => failures.forall(c => Set(true,false).forall(p =>
    outcomes.forall(o => probeLaw(k,c,p,o))))))
  run sourceTest = init("pair").expect(kinds.forall(k => stages(k).forall(s => events.forall(e => sourceLaw(s,e)))))
  run multipleTest = init("pair").expect(kinds.forall(k => copiesLaw(k) and
    Set("authentication_failed","invalid_response","reply_socket_conflict").forall(c => paths.forall(p => strongerLaw(k,c,p)))))
  run closureTest = init("pair").expect(kinds.forall(k => retryLaw(k) and raceLaw(k) and
    failures.forall(c => Set(-600000,0,1).forall(ms => {
      val s = elapsed(failure(initial(k),c,true),ms)
      progress(receipt(claim(s),false)) and (canProbe(s) implies progress(advance(patrol(s),"reachable")))
    }))) and paths.forall(c => roomLaw(c)))


  run pairClockReplayTest = init("pair").then(take("claim")).then(take("timeout")).then(take("pauseSender"))
    .then(take("clockBack")).then(take("rollback")).then(take("queued"))
    .expect(state.phase == "recovering" and state.contact == -1 and state.since < state.lastFailureAt)
    .then(take("before")).then(take("restart")).then(take("ms")).then(take("status"))
    .expect(state.stored and state.id == 0).then(take("patrol")).expect(not(state.stored))
  run roomSenderReplayTest = init("room").then(take("claim")).then(take("timeout")).then(take("rejoinSender"))
    .then(take("observed")).expect(state.phase == "recovering" and state.contact == -1)
    .then(take("ms")).then(take("timeout")).then(take("observed"))
    .expect(state.phase == "observing" and state.attempts == 2)
    .then(take("claim")).then(take("unrelated")).then(take("observed")).expect(state.contact == state.now)
    .then(take("stable")).then(take("repair"))
  run pairRecipientReplayTest = init("pair").then(take("claim")).then(take("timeout")).then(take("endpoint"))
    .then(take("status")).then(take("timeout")).then(take("observed"))
    .expect(state.id == 2 and state.phase == "observing" and state.contact == -1)
    .then(take("claim")).then(take("rotateSender")).then(take("observed"))
    .expect(state.phase == "recovering" and state.contact == -1)
  run roomIdleReplayTest = init("room").then(take("probe")).then(take("inboxGone"))
    .then(take("patrol")).then(take("inboxGone")).expect(state.attempts == 1)
    .then(take("patrol")).then(take("unverified")).then(take("patrol")).then(take("reachable"))
    .then(take("before")).then(take("current")).then(take("ms")).then(take("withObservation"))
    .expect(state.stored and state.group == "" and state.contact == -1).then(take("patrol"))
  run codexPathReplayTest = init("pair").then(take("probe")).then(take("socketGone")).then(take("enqueue"))
    .then(take("probe")).then(take("threadOnly")).then(take("clockBack")).then(take("patrol"))
    .then(take("reachable")).then(take("before")).then(take("clockBack")).then(take("handoff"))
    .expect(state.phase == "recovering" and state.since == state.now)
    .then(take("before")).then(take("ms")).then(take("patrol"))
  run probeRaceReplayTest = init("room").then(take("timeout")).then(take("probe")).then(take("timeout"))
    .then(take("reachable")).expect(state.phase == "observing" and state.attempts == 2)
    .then(take("probe")).then(take("probe")).then(take("oldReachable")).expect(state.phase == "observing")
    .then(take("reachable")).then(take("oldMissing")).expect(state.phase == "recovering")
    .then(take("stable")).then(take("patrol"))
  run evidenceReplayTest = init("pair").then(take("timeout")).then(take("probe")).then(take("enqueue"))
    .then(take("reachable")).then(take("handshake")).expect(state.phase == "observing")
    .then(take("drain")).then(take("patrol")).then(take("restart")).then(take("reachable"))
    .expect(state.phase == "observing").then(take("patrol")).then(take("reachable"))
    .then(take("authentication_failed")).then(take("probe")).then(take("reachable"))
    .expect(state.phase == "blocked").then(take("claim")).then(take("observed"))
  run roomNoticeReplayTest = init("room").then(take("reply_socket_conflict")).then(take("probe"))
    .then(take("reachable")).expect(state.group == "reply_socket_conflict" and state.phase == "blocked")
    .then(take("ms")).then(take("probe")).then(take("inboxGone")).then(take("status"))
    .expect(state.group == "reply_socket_conflict").then(take("probe")).then(take("reachable"))
    .then(take("stable")).then(take("doctor")).then(take("patrol")).then(take("restart"))
    .expect(state.group == "reply_socket_conflict" and state.phase == "blocked")
  run twoCopiesReplayTest = init("room").then(take("enqueue")).then(take("claim")).then(take("queued"))
    .then(take("ms")).then(take("timeout")).then(take("ms")).then(take("observed"))
    .then(take("probe")).then(take("reachable")).expect(state.phase == "observing" and state.contact == start)
    .then(take("clockBack")).then(take("autoClaim")).then(take("observed")).expect(state.phase == "recovering")
  run queuedReplayTest = init("pair").then(take("claim")).then(take("queued")).then(take("ms"))
    .then(take("timeout")).then(take("restart")).then(take("observed")).expect(state.phase == "observing" and state.contact == start)
    .then(take("clockBack")).then(take("autoClaim")).then(take("observed")).expect(state.phase == "recovering")
  run reactivateReplayTest = init("pair").then(take("claim")).then(take("timeout")).then(take("probe"))
    .then(take("inactive")).then(take("reactivate")).then(take("timeout")).then(take("observed")).then(take("reachable"))
    .expect(state.phase == "observing" and state.id == 2 and state.contact == -1)
    .then(take("probe")).then(take("address")).then(take("inboxGone")).then(take("repair")).expect(not(state.stored))
  run membershipReplayTest = init("pair").then(take("timeout")).then(take("probe")).then(take("promote"))
    .then(take("reachable")).expect(not(state.stored)).then(take("timeout")).then(take("unrelated"))
    .then(take("probe")).then(take("leave")).then(take("rejoin")).then(take("timeout")).then(take("reachable"))
    .expect(state.id == 3 and state.phase == "observing").then(take("leave")).then(take("restart"))
  run inactiveReplayTest = init("room").then(take("timeout")).then(take("probe")).then(take("inactive"))
    .then(take("status")).then(take("reachable")).expect(state.id == 0 and state.group == "")
    .then(take("repair")).then(take("endpoint")).then(take("timeout"))
    .then(take("probe")).then(take("binding")).then(take("inboxGone")).then(take("restart"))
    .expect(not(state.stored))
  run upgradeReplayTest = init("room").then(take("legacy")).then(take("status")).then(take("withObservation"))
    .expect(state.id == 0 and state.stored).then(take("restart")).expect(not(state.stored))
    .then(take("legacyClosed")).then(take("current")).then(take("repair")).expect(not(state.stored))
  run repeatedSuccessReplayTest = init("pair").then(take("timeout")).then(take("claim")).then(take("observed"))
    .then(take("clockBack")).then(take("claim")).then(take("observed")).expect(state.since == state.now)
    .then(take("stable")).expect(state.stored and state.id == 0)
    .then(take("claim")).then(take("observed")).expect(not(state.stored))
  run stabilityReplayTest = init("pair").then(take("timeout")).then(take("claim")).then(take("observed"))
    .then(take("before")).then(take("timeout")).then(take("ms")).then(take("claim")).then(take("observed"))
    .then(take("before")).then(take("claim")).then(take("observed")).expect(state.since == start+30000)
    .then(take("ms")).then(take("timeout")).expect(state.id == 2 and state.attempts == 1)
}
