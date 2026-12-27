



module agyCustodyPrompt {
  type Ticket = { room: int, member: int, epoch: int, sid: int, command: int, origin: int, notice: int }
  pure val empty = { room: 0, member: 0, epoch: 0, sid: 0, command: 0, origin: 0, notice: 0 }
  pure val message = { room: 1, member: 1, epoch: 1, sid: 1, command: 1, origin: 1, notice: 0 }
  pure val notice = { ...message, origin: 0, notice: 1 }
  pure val mixed = { ...message, notice: 1 }
  type Row = {
    expected: Ticket, command: Ticket, saved: Ticket, local: Ticket, lease: bool,
    stage: str, prefix: bool, wire: str, expired: bool, outcome: str, kept: bool,
    noticeKnown: bool, attempt: int, noticeResult: str,
    writes: int, effects: int, returned: int, commits: int
  }
  pure def initial(kind: Ticket): Row = {
    expected: kind, command: empty, saved: empty, local: empty, lease: true,
    stage: "ready", prefix: false, wire: "absent", expired: false, outcome: "", kept: true,
    noticeKnown: true, attempt: kind.notice, noticeResult: "",
    writes: 0, effects: 0, returned: 0, commits: 0
  }
  pure def pending(s: Row): bool = s.command != empty and s.commits == 0
  pure def consistent(s: Row): bool = not(pending(s)) or s.saved == s.command
  pure def valid(s: Row): bool =
    s.command == s.expected and (s.saved == s.command or s.saved == empty)
  pure def reserve(s: Row): Row =
    if (not(s.lease) or s.stage != "ready") s
    else { ...s, command: s.expected, saved: s.expected, stage: "reserved", outcome: "sending" }


  pure def save(s: Row, ticket: Ticket): Row =
    if (not(s.lease) or ticket != empty and ticket != s.expected) s
    else if (pending(s)) (if (valid(s)) { ...s, saved: s.command, prefix: true } else s)
    else { ...s, saved: if (s.commits > 0) empty else ticket, prefix: true }
  pure def cut(s: Row): Row =
    { ...s, local: empty, lease: false, stage: "detached" }

  pure def noticeMatches(s: Row): bool =
    s.attempt > 0 and (if (s.noticeKnown) s.attempt == s.command.notice else s.attempt == 1)


  pure def recover(s: Row): Row =
    if (s.lease or not(pending(s)) or not(valid(s))) s

    else if (s.saved == empty and s.command.origin == 0 and not(noticeMatches(s))) s
    else { ...s, saved: s.command, outcome: if (s.kept) s.outcome else "unknown" }
  pure def attach(s: Row): Row =
    if (s.stage != "detached" or s.lease) s
    else if (not(pending(s)))
      { ...s, stage: if (s.commits == 0) "ready" else "committed", lease: true, saved: empty }

    else if (not(valid(s) and consistent(s))) s
    else { ...s, stage: "rechecking", saved: s.command, local: s.command, lease: true }
  pure def restore(s: Row): Row = attach(recover(s))
  pure def commit(s: Row, result: str): Row = {
    val scoped = s.command.notice == 0 or noticeMatches(s)
    val refund = result == "absent" and not(s.expired) and s.kept and scoped
    val observed = result == "terminal" and (s.command.origin != 0 or scoped)
    val outcome = if (refund) "accepted" else if (observed) "contextObserved" else "unknown"
    val notify = if (not(noticeMatches(s))) "" else if (observed) "submitted" else if (refund) "pending" else "unknown"
    if (not(s.lease and pending(s) and consistent(s) and valid(s))) s
    else { ...s, stage: "committed", commits: s.commits+1, outcome: outcome, noticeResult: notify, local: empty,
      effects: if (observed and not(s.expired)) s.effects+1 else s.effects,
      returned: if (refund) s.returned+1 else s.returned }
  }
  pure val cuts = Set("crash","handoff","upgrade","saveFailed")
  pure val ignored = Set("oldWrite","oldCommit","oldSave","wrongProof","unverified","status","pendingQuery","rollback")

  pure val imports = Set("legacyGap","legacyNotice","foreignCommand","foreignPrompt")
  pure val events = cuts.union(ignored).union(imports).union(Set("claim","inbound","resumeTask","send","terminal","uncertain",
    "commit","recover","restore","confirmPrefix","notReceived","expire","ack","reboot","blocked","lostClaim","newNotice"))
  pure def advance(s: Row, e: str): Row =
    if (cuts.contains(e)) cut(s)
    else if (e == "reboot") cut({ ...s, wire: if (s.wire == "terminal") "terminal" else "unknown" })
    else if (e == "legacyGap" and s.stage == "reserved") cut({ ...s, saved: empty })
    else if (e == "legacyNotice" and pending(s) and s.command.notice > 0)
      cut({ ...s, noticeKnown: false, saved: empty })
    else if (e == "lostClaim" and not(s.lease) and pending(s) and s.command.origin != 0)
      { ...s, kept: false, outcome: "unknown" }
    else if (e == "newNotice" and not(s.lease) and pending(s) and s.attempt > 0)
      { ...s, attempt: s.attempt+1 }
    else if (e == "recover") recover(s)
    else if (e == "foreignCommand" and s.stage == "reserved") cut({ ...s, command: { ...s.command, epoch: 2 } })
    else if (e == "foreignPrompt" and s.stage == "reserved") cut({ ...s, saved: { ...s.saved, sid: 2 } })
    else if (e == "restore") restore(s)
    else if (e == "terminal" and s.wire == "flight") { ...s, wire: "terminal" }
    else if (e == "uncertain" and s.wire == "flight") { ...s, wire: "unknown" }
    else if (e == "expire" and pending(s) and not(s.lease)) { ...s, expired: true, outcome: "unknown" }
    else if (not(s.lease)) s
    else if (e == "claim" and s.wire == "absent") reserve(s)
    else if (e == "inbound") save(s,s.local)
    else if (e == "confirmPrefix") { ...s, prefix: false }
    else if (e == "resumeTask" and s.stage == "reserved" and valid(s))
      { ...s, stage: "prepared", local: s.command, saved: s.command }
    else if (e == "send" and s.stage == "prepared" and s.local == s.command and valid(s))
      { ...s, stage: "submitted", wire: "flight", writes: s.writes+1 }
    else if (e == "blocked" and s.stage == "prepared") commit(s,"absent")
    else if (e == "notReceived" and s.stage == "rechecking" and not(s.prefix) and s.wire == "absent")
      commit(s,"absent")
    else if (e == "commit" and Set("terminal","unknown").contains(s.wire)) commit(s,s.wire)
    else if (e == "ack" and s.stage == "committed" and not(s.prefix)) { ...s, stage: "done", saved: empty }
    else s
  pure def path(s: Row, es: List[str]): Row = es.foldl(s,(a,e) => advance(a,e))
  pure val boundaries = ["claim","resumeTask","send","terminal","commit","ack"]
  pure def prefix(kind: Ticket, n: int): Row =
    [0,1,2,3,4,5].select(i => i < n).foldl(initial(kind),(a,i) => advance(a,boundaries.nth(i)))
  pure def legal(s: Row,e: str): bool = {
    val t = advance(s,e)
    and {
      (consistent(s) and not(imports.contains(e))) implies consistent(t), t.commits <= 1, t.effects+t.returned <= 1, t.writes <= 1,
      (pending(t) and t.lease) implies t.command == t.expected,
      (t.writes > s.writes) implies (s.lease and e == "send" and s.stage == "prepared" and
        s.local == s.command and s.command == s.saved and s.command == s.expected),
      (t.noticeResult != s.noticeResult) implies noticeMatches(s),
      (t.returned > s.returned) implies (s.wire == "absent" and s.writes == 0 and not(s.expired) and s.kept and
        (s.command.notice == 0 or noticeMatches(s)) and
        (e == "blocked" or e == "notReceived" and not(s.prefix) and s.stage == "rechecking")),
      (t.effects > s.effects) implies (s.wire == "terminal" and s.writes == 1 and not(s.expired)),
      (s.commits > 0) implies (t.outcome == s.outcome and t.commits == s.commits),
      ignored.contains(e) implies t == s,
    }
  }


  pure def rank(s: Row): int =
    if (s.stage == "done") 0 else (if (s.lease) 0 else 5) + (if (s.prefix) 1 else 0)
      + (if (s.commits > 0) 1 else if (s.wire == "flight") 3 else 2)
  pure def progress(s: Row): bool = {
    val successors = Set("restore","confirmPrefix","terminal","commit","notReceived","ack")
      .map(e => advance(s,e)).exclude(Set(s))
    s.stage == "done" or (successors.size() > 0 and successors.forall(t => rank(t) < rank(s)))
  }

  pure val kinds = Set(message,notice,mixed)
  pure val settle = ["restore","confirmPrefix","notReceived","terminal","commit","ack"]
  pure def drained(s: Row): bool = {
    val finalState = path(s,settle)
    finalState.stage == "done" and finalState.commits == 1 and finalState.writes == s.writes and
      finalState.effects+finalState.returned <= 1
  }
  type View = {
    stage: str, command: int, prompt: int, local: int, prefix: bool,
    outcome: str, writes: int, effects: int, refunded: int, committed: bool, noticeResult: str
  }
  pure def project(s: Row): View = {
    stage: s.stage, command: s.command.command, prompt: s.saved.command, local: s.local.command,
    prefix: s.prefix, outcome: s.outcome, writes: s.writes, effects: s.effects,
    refunded: s.returned, committed: s.commits > 0, noticeResult: s.noticeResult
  }
  var book: Row
  var state: View
  var event: str
  action init(kind: Ticket,label: str): bool = all {
    book' = initial(kind), state' = project(initial(kind)), event' = label
  }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.exclude(imports).oneOf() take(e) }

  run atomicTest = init(message,"message").expect(kinds.forall(k => 0.to(6).forall(n => {
    val s = prefix(k,n)
    val t = advance(s,"inbound")
    and {
      consistent(t), (n > 0 and n < 5) implies t.saved == k,
      events.forall(e => legal(s,e) and legal(t,e)),
      (n == 0) implies (restore(cut(t)).stage == "ready" and not(pending(t))),
    }
  })))
  run interleavingTest = init(mixed,"mixed").expect(kinds.forall(k => 1.to(6).forall(n => cuts.forall(c => {
    val s = path(prefix(k,n),["inbound",c])
    val t = restore(s)
    val u = advance(t,"confirmPrefix")
    and {
      consistent(s), progress(s), progress(t), progress(u), drained(s), drained(u),
      ignored.forall(e => advance(t,e) == t),
      events.exclude(imports).forall(e => legal(t,e)),
      (n < 3) implies advance(t,"notReceived") == t,
      (n >= 5) implies (t.stage == "committed" and path(s,settle).effects == 1),
    }
  }))))
  run expiryTest = init(notice,"notice").expect(kinds.forall(k => 1.to(4).forall(n => {
    val s = path(prefix(k,n),["handoff","expire"])
    val settled = path(s,settle)
    val unknown = path(advance(s,"reboot"),settle)
    and {
      drained(s), settled.returned == 0, settled.effects == 0, unknown.returned == 0,
      (n < 4) implies unknown.outcome == "unknown",
      (n == 4) implies settled.outcome == "contextObserved",
    }
  })))
  run mismatchedTest = init(mixed,"mixed").expect(kinds.forall(k => {
    val s = prefix(k,1)
    val wrong = Set({ ...k, room: 2 },{ ...k, member: 2 },{ ...k, epoch: 2 },{ ...k, sid: 2 },
      { ...k, command: 2 },{ ...k, origin: 2 },{ ...k, notice: 2 })
    wrong.forall(bad => save(s,bad) == s and
      Set({ ...s, command: bad, saved: empty },{ ...s, saved: bad },{ ...s, command: bad, saved: bad })
        .forall(u => path(cut(u),settle) == cut(u)))
  }))
  run recoveryOrderTest = init(mixed,"mixed").expect(Set(message,mixed).forall(k => {
    val gap = path(initial(k),["claim","legacyGap"])
    val kept = recover(gap)
    val late = recover(advance(gap,"lostClaim"))
    and {
      attach(gap) == gap, kept.saved == k, kept.outcome == "sending", path(kept,settle).returned == 1,
      late.outcome == "unknown", path(late,settle).returned == 0, drained(late),
    }
  }))
  run missingAttemptTest = init(notice,"notice").expect(Set(notice,mixed).forall(k =>
    Set(1,3,4).forall(n => {
      val first = advance(prefix(k,n),"legacyNotice")
      val later = advance(first,"newNotice")
      val t = path(later,settle)
      and {
        path(first,settle).noticeResult == (if (n == 1) "pending" else "submitted"),
        (if (k == notice) t.stage == "detached" and t.commits == 0 and t.saved == empty else t.commits == 1),
        t.noticeResult == "", t.returned == 0, t.writes == first.writes,
        path(advance(prefix(k,n),"crash"),["newNotice","recover","restore","notReceived","terminal","commit"]).noticeResult == "",
      }
    })))
  run counterexampleTest = init(mixed,"mixed").expect(kinds.forall(k => {
    val s = prefix(k,1)
    val lost = { ...s, saved: s.local }
    val repaired = restore(cut(lost))
    and {
      not(consistent(lost)), consistent(save(s,s.local)), repaired.saved == k,
      drained(repaired), path(repaired,settle).returned == 1,
      path(s,["resumeTask","blocked","send","commit","ack"]).returned == 1,
    }
  }))
  run gapReplayTest = init(message,"message").then(take("claim")).then(take("inbound"))
    .expect(state.prompt == 1 and state.local == 0).then(take("crash")).then(take("restore"))
    .then(take("notReceived")).expect(not(state.committed)).then(take("confirmPrefix"))
    .then(take("notReceived")).then(take("ack")).expect(state.refunded == 1 and state.writes == 0)
  run lateTaskReplayTest = init(mixed,"mixed").then(take("claim")).then(take("inbound"))
    .then(take("resumeTask")).then(take("send")).then(take("handoff")).then(take("oldSave"))
    .then(take("restore")).then(take("oldWrite")).then(take("pendingQuery")).then(take("confirmPrefix"))
    .then(take("notReceived")).then(take("terminal")).then(take("commit")).then(take("ack"))
    .expect(state.writes == 1 and state.effects == 1 and state.refunded == 0)
  run committedReplayTest = init(notice,"notice").then(take("claim")).then(take("resumeTask"))
    .then(take("send")).then(take("terminal")).then(take("commit")).then(take("saveFailed"))
    .then(take("restore")).then(take("commit")).then(take("ack")).then(take("upgrade"))
    .then(take("restore")).then(take("ack")).expect(state.effects == 1 and state.stage == "done")
  run legacyReplayTest = init(notice,"notice").then(take("claim")).then(take("legacyGap"))
    .then(take("restore")).expect(state.prompt == 1).then(take("notReceived")).then(take("ack"))
    .expect(state.refunded == 1)
  run retainedReplayTest = init(mixed,"mixed").then(take("claim")).then(take("legacyNotice"))
    .then(take("recover")).expect(state.prompt == 1 and state.outcome == "sending")
    .then(take("restore")).then(take("notReceived")).then(take("ack"))
    .expect(state.refunded == 1 and state.noticeResult == "pending")
  run missingNoticeReplayTest = init(notice,"notice").then(take("claim")).then(take("legacyNotice"))
    .then(take("newNotice")).then(take("recover")).then(take("restore"))
    .expect(state.stage == "detached" and state.prompt == 0 and not(state.committed))
  run lostClaimReplayTest = init(message,"message").then(take("claim")).then(take("legacyGap"))
    .then(take("lostClaim")).then(take("recover")).then(take("restore")).then(take("notReceived"))
    .then(take("ack")).expect(state.refunded == 0 and state.outcome == "unknown")
  run laterNoticeReplayTest = init(mixed,"mixed").then(take("claim")).then(take("resumeTask")).then(take("send"))
    .then(take("legacyNotice")).then(take("newNotice")).then(take("recover")).then(take("restore"))
    .then(take("terminal")).then(take("commit")).then(take("ack"))
    .expect(state.outcome == "contextObserved" and state.noticeResult == "" and state.refunded == 0)
  run conflictReplayTest = init(mixed,"mixed").then(take("claim")).then(take("foreignPrompt"))
    .then(take("restore")).then(take("send")).then(take("notReceived")).expect(state.stage == "detached")
  run epochReplayTest = init(message,"message").then(take("claim")).then(take("foreignCommand"))
    .then(take("restore")).then(take("send")).then(take("commit")).expect(not(state.committed))
  run expiredReplayTest = init(mixed,"mixed").then(take("claim")).then(take("resumeTask"))
    .then(take("handoff")).then(take("expire")).then(take("restore")).then(take("notReceived"))
    .then(take("ack")).expect(state.refunded == 0 and state.outcome == "unknown")
  run rebootReplayTest = init(message,"message").then(take("claim")).then(take("resumeTask"))
    .then(take("send")).then(take("reboot")).then(take("restore")).then(take("notReceived"))
    .then(take("commit")).then(take("ack")).expect(state.writes == 1 and state.outcome == "unknown")
  run blockedReplayTest = init(message,"message").then(take("claim")).then(take("resumeTask"))
    .then(take("blocked")).then(take("ack")).expect(state.refunded == 1 and state.writes == 0)
}
