



module conditionClock {
  pure val minute = 60000
  pure val hour = 60 * minute
  pure val day = 24 * hour
  pure val base = 9 * day
  pure val quiet = 5 * minute
  pure val slots = Set("wait","hold","retry","network","tool","silent","integration","sender","profile",
    "upgrade","plugin","offline","launch","hosting","replacement","incident","guard","startup","mode")
  pure val broker = Set("upgrade","plugin")
  pure val nativeTurns = Set("retry","network","tool","silent","guard","wait")
  pure val legacy = Set("wait","hold")
  pure def threshold(k: str): int = if (k == "silent") 600000 else quiet



  type Scope = { home: int, kind: str, group: int, member: int, peer: int,
    session: int, owner: str, binding: int, endpoint: int, runtime: int }
  pure val root = { home: 1, kind: "global", group: 0, member: 0, peer: 0,
    session: 0, owner: "", binding: 0, endpoint: 0, runtime: 0 }
  pure val pair = { ...root, kind: "pair", group: 1, member: 1, peer: 1,
    session: 1, owner: "user", binding: 1, endpoint: 1, runtime: 1 }
  pure val neighbor = { ...pair, peer: 2, member: 2 }
  type Slot = { scope: Scope, kind: str, subject: int }
  type Tag = { slot: Slot, cause: str, turn: int }
  type Mark = { tag: Tag, since: int }
  pure def tag(a: Scope, k: str, subject: int, cause: str, turn: int): Tag =
    { slot: { scope: a, kind: k, subject: subject }, cause: cause, turn: turn }
  pure val none = { tag: tag(root,"",0,"",0), since: -1 }
  pure def at(t: Tag, since: int): Mark = { tag: t, since: since }
  type Ledger = Set[Mark]
  pure def lookup(rows: Ledger, slot: Slot): Mark =
    rows.fold(none,(found,m) => if (m.tag.slot == slot) m else found)
  pure def replaceMark(rows: Ledger, slot: Slot, m: Mark): Ledger = {
    val rest = rows.filter(r => r.tag.slot != slot)
    if (m == none) rest else rest.union(Set(m))
  }
  pure def unique(rows: Ledger): bool =
    rows.forall(m => m.since >= 0 and m == lookup(rows,m.tag.slot) and m.tag.slot.scope.kind != "")



  type Fact = { key: Tag, active: bool, uncertain: bool, native: Mark, progress: int, linked: bool }
  pure def fact(t: Tag): Fact = { key: t, active: true, uncertain: false, native: none, progress: -1, linked: false }
  pure def eligible(f: Fact): bool = f.active and f.key.slot.scope.kind != "" and slots.contains(f.key.slot.kind)
  pure def current(m: Mark, f: Fact, now: int): bool = {
    val t = f.key

    val enriched = f.linked and t.slot.kind == "wait" and m.tag.turn == 0 and t.turn > 0
    and {
      m.tag.slot == t.slot, m.tag.cause == t.cause, m.tag.turn == t.turn or enriched,
      m.since >= 0, m.since <= now, m.since >= f.progress
    }
  }
  pure def onset(f: Fact, m: Mark, now: int): int =
    if (not(eligible(f)) or f.uncertain) -1
    else if (current(m,f,now)) m.since
    else if (current(f.native,f,now)) f.native.since
    else -1
  pure def commit(rows: Ledger, f: Fact, now: int): Ledger = {
    val slot = f.key.slot
    val old = lookup(rows,slot)
    val since = onset(f,old,now)
    val candidate =
      if (not(eligible(f))) none
      else if (f.uncertain) {
        if (current(old,f,now)) old else none
      }
      else at(f.key,if (since >= 0) since else now)
    replaceMark(rows,slot,candidate)
  }


  type Time = { minutes: int, unit: str, amount: int }
  pure val hidden = { minutes: -1, unit: "", amount: 0 }
  pure def timing(k: str, since: int, now: int): Time = {
    val elapsed = now - since
    if (since < 0 or elapsed < threshold(k)) hidden
    else { minutes: elapsed / minute,
      unit: if (elapsed < hour) "minute" else if (elapsed < 2*day) "hour" else "day",
      amount: if (elapsed < hour) elapsed / minute else if (elapsed < 2*day) elapsed / hour else elapsed / day }
  }


  type Book = {
    now: int, wall: int, mono: int, epoch: int, queued: int, latest: int, revision: int,
    active: Fact, rows: Ledger, boot: Mark, ticket: int, writer: int, saved: Fact
  }
  pure def sample(k: str): Fact = fact(tag(if (broker.contains(k)) root else pair,k,1,"a",
    if (nativeTurns.contains(k)) 1 else 0))
  pure def initial(k: str): Book = {
    now: base, wall: base, mono: 0, epoch: 1, queued: 1, latest: 2, revision: 1,
    active: { ...sample(k), active: false }, rows: Set(), boot: none, ticket: 0, writer: 0, saved: sample(k)
  }
  pure val other = fact(tag(neighbor,"retry",1,"a",1))
  pure val upgrade = sample("upgrade")
  pure val plugin = sample("plugin")
  pure def saved(s: Book): Mark =
    if (s.active.key.slot.kind == "startup") s.boot else lookup(s.rows,s.active.key.slot)
  pure def inspect(s: Book): int = onset(s.active,saved(s),s.now)
  pure def write(s: Book, f: Fact): Book = {
    val updated = { ...s, active: f }
    if (f.key.slot.kind == "startup")
      { ...updated, boot: lookup(commit(Set(s.boot),f,s.now),f.key.slot) }
    else { ...updated, rows: commit(s.rows,f,s.now) }
  }
  pure def change(s: Book, f: Fact): Book = write({ ...s, revision: s.revision+1 },f)
  pure def sampleTime(s: Book, wall: int, mono: int): Book = {
    val floor = s.now + (if (mono > s.mono) mono-s.mono else 0)
    { ...s, wall: wall, mono: mono, now: if (wall > floor) wall else floor }
  }
  pure def observed(f: Fact): Fact = { ...fact(f.key), progress: f.progress }
  pure def boundary(t: Tag, now: int): Fact = { ...fact(t), progress: now }

  pure def serviceFact(s: Book, f: Fact, present: bool): Book =
    if (s.active.key.slot == f.key.slot) {

      if (present) {
        if (s.active.active and not(s.active.uncertain) and current(saved(s),s.active,s.now)) s
        else change(s,{ ...s.active, active: true, uncertain: false })
      }
      else if (not(s.active.active) and saved(s) == none) s
      else change(s,{ ...boundary(s.active.key,s.now), active: false })
    }
    else { ...s, rows: commit(s.rows,{ ...f, active: present },s.now) }
  pure def rotate(s: Book, a: Scope): Book = {
    val old = s.active.key.slot.scope
    val key = { ...s.active.key, slot: { ...s.active.key.slot, scope: a } }
    val f = { ...boundary(key,s.now), active: s.active.active and a.kind != "" }
    { ...s, active: f, rows: s.rows.filter(m => m.tag.slot.scope != old), boot: none, revision: s.revision+1 }
  }
  pure val boundaries = Map("ms" -> 1, "minute" -> minute, "before" -> 299999, "five" -> quiet,
    "ten" -> 600000, "hour" -> hour, "day" -> day, "almostHour" -> hour-1, "almostDay" -> day-1,
    "almostTwoDays" -> 2*day-1)
  pure val reads = Set("status","room","global","doctor","mcp","modRead","model","ping")
  pure val cuts = Set("restart","handoff","reboot")
  pure val resets = Set("leave","session","rejoin","promote","binding","endpoint","takeover")
  pure val edits = Set("begin","peek","patrol","clear","disable","drain","cause","again","nextTurn","progress",
    "gap","fresh","legacy","legacyUnknown","fillTurn","native","capture","callback","rollback","catchUp","monoOnly","wallOnly","message",
    "peer","service","sync","startup","dropPeer","endSync","endUpgrade")
  pure val events = reads.union(cuts).union(resets).union(edits).union(boundaries.keys())
  pure def advance(s: Book, e: str): Book = {
    val f = s.active
    val t = f.key
    val a = t.slot.scope
    if (reads.contains(e)) s
    else if (boundaries.keys().contains(e)) {
      val d = boundaries.get(e)
      sampleTime(s,s.wall+d,s.mono+d)
    }
    else if (e == "rollback") sampleTime(s,s.wall-day,s.mono)
    else if (e == "catchUp") sampleTime(s,s.now,s.mono)
    else if (e == "monoOnly") sampleTime(s,s.wall,s.mono+minute)
    else if (e == "wallOnly") sampleTime(s,s.wall+minute,s.mono)
    else if (cuts.contains(e)) { ...s, epoch: s.epoch+1, boot: none, mono: 0,
      active: if (t.slot.kind == "startup") { ...f, native: none, progress: s.now } else f }
    else if (e == "message") { ...s, queued: s.now, latest: s.now }
    else if (e == "capture") { ...s, ticket: s.revision, writer: s.epoch, saved: f }

    else if (e == "callback") {
      if (s.ticket == s.revision and s.writer == s.epoch) write(s,s.saved) else s
    }

    else if (resets.contains(e) and a.kind == "global") { ...s, boot: none }
    else if (e == "leave") rotate(s,{ ...a, kind: "", group: 0, member: 0 })
    else if (e == "session") rotate(s,{ ...a, session: a.session+1 })
    else if (e == "rejoin") rotate(s,{ ...a, kind: "room", group: 1, member: s.revision+1 })
    else if (e == "promote") rotate(s,{ ...a, kind: "room", member: s.revision+1 })
    else if (e == "binding") rotate(s,{ ...a, binding: a.binding+1 })
    else if (e == "endpoint") rotate(s,{ ...a, endpoint: a.endpoint+1 })
    else if (e == "takeover") rotate(s,{ ...a, owner: "nxbridge", binding: a.binding+1 })
    else if (e == "peer" or e == "dropPeer")
      { ...s, rows: commit(s.rows,{ ...other, active: e == "peer" },s.now) }
    else if (e == "service" or e == "endUpgrade") serviceFact(s,upgrade,e == "service")
    else if (e == "sync" or e == "endSync") serviceFact(s,plugin,e == "sync")
    else if (e == "startup") {
      if (t.slot.kind == "startup") change(s,observed(f))
      else if (s.boot == none and a.kind != "") { ...s, boot: at(sample("startup").key,s.now) } else s
    }
    else if (e == "peek") { ...s, active: observed(f), revision: s.revision+1 }

    else if (e == "native") { ...s, active: { ...observed(f),
      native: if (s.wall == s.now) at(t,s.wall-minute) else none }, revision: s.revision+1 }
    else if ((e == "legacy" or e == "legacyUnknown") and legacy.contains(t.slot.kind) and a.kind != "" and
      f.progress < 0 and saved(s) == none and s.wall == s.now) {
      val old = if (e == "legacyUnknown") { ...t, turn: 0 } else t
      { ...s, active: fact(old), rows: replaceMark(s.rows,t.slot,at(old,s.now-minute)), revision: s.revision+1 }
    }
    else if (Set("progress","nextTurn","fillTurn").contains(e) and not(nativeTurns.contains(t.slot.kind))) s
    else if (e == "fillTurn" and t.slot.kind == "wait" and t.turn == 0)
      change(s,{ ...f, key: { ...t, turn: 1 }, linked: true })
    else if (e == "patrol") write(s,f)
    else if (e == "gap") change(s,{ ...f, uncertain: true })
    else if (e == "fresh") change(s,{ ...f, uncertain: false })
    else if (e == "progress") change(s,{ ...f, progress: s.now })
    else if (e == "cause" or e == "again") {
      val cause = if (e == "cause") "b" else "a"
      if (cause == t.cause) change(s,observed(f)) else change(s,boundary({ ...t, cause: cause },s.now))
    }
    else if (e == "nextTurn") change(s,boundary({ ...t, turn: t.turn+1 },s.now))
    else if (Set("clear","drain","disable").contains(e)) change(s,{ ...boundary(t,s.now), active: false })
    else if (e == "begin") change(s,observed(f))
    else s
  }
  pure def via(s: Book, path: List[str]): Book = path.foldl(s,(b,e) => advance(b,e))

  type View = { since: int, stored: int, minutes: int, unit: str, amount: int,
    peer: int, upgrade: int, sync: int, startup: int }
  pure def view(s: Book): View = {
    val onsetAt = inspect(s)
    val time = timing(s.active.key.slot.kind,onsetAt,s.now)
    { since: onsetAt, stored: saved(s).since, minutes: time.minutes, unit: time.unit, amount: time.amount,
      peer: lookup(s.rows,other.key.slot).since, upgrade: lookup(s.rows,upgrade.key.slot).since,
      sync: lookup(s.rows,plugin.key.slot).since, startup: s.boot.since }
  }
  var book: Book
  var state: View
  var event: str
  action init(k: str): bool = all { book' = initial(k), state' = view(initial(k)), event' = k }
  action take(e: str): bool = {
    val b = advance(book,e)
    all { events.contains(e), book' = b, state' = view(b), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }


  pure val foreign = Set({ ...pair, home: 2 },{ ...pair, kind: "room" },{ ...pair, member: 2 },
    { ...pair, peer: 2 },{ ...pair, group: 2 },{ ...pair, owner: "nxbridge" },{ ...pair, session: 2 },
    { ...pair, binding: 2 },{ ...pair, endpoint: 2 },{ ...pair, runtime: 2 })
  pure val retry = sample("retry")
  pure val staleTags = foreign.map(a => tag(a,"retry",1,"a",1)).union(Set(
    tag(pair,"retry",2,"a",1),tag(pair,"retry",1,"b",1),tag(pair,"retry",1,"a",2),
    tag(pair,"network",1,"a",1),tag(pair,"retry",1,"a",0)))
  pure val wrong = staleTags.map(t => at(t,base-day)).union(Set(none,at(retry.key,base+1),at(retry.key,-2)))
  pure def mismatch(m: Mark): bool = {
    val f = { ...retry, native: m }
    val rows = commit(Set(m),f,base)
    and {
      onset(f,m,base) == -1,
      lookup(rows,retry.key.slot) == at(retry.key,base),
      m.tag.slot != retry.key.slot implies rows.contains(m),
    }
  }
  pure def exact(k: str, age: int): bool = {
    val f = sample(k)
    val m = at(f.key,base-age)
    val rows = commit(Set(m),f,base)
    val progress = { ...f, progress: m.since+1 }
    val shown = timing(k,m.since,base)
    val minutes = age / 60000
    and {
      rows == Set(m),
      onset({ ...f, native: m },none,base) == base-age,
      onset({ ...f, uncertain: true },m,base) == -1,
      commit(rows,{ ...f, uncertain: true },base) == rows,
      commit(rows,{ ...f, active: false },base) == Set(),
      commit(rows,{ ...f, progress: m.since },base) == rows,
      (nativeTurns.contains(k) and age > 0) implies and {
        onset({ ...progress, native: m },m,base) == -1,
        commit(rows,progress,base) == Set(at(f.key,base)),
        commit(rows,{ ...progress, uncertain: true },base) == Set(),
      },
      if (age < (if (k == "silent") 600000 else 300000)) shown == hidden
      else and {
        shown.minutes == minutes,
        shown.unit == (if (minutes < 60) "minute" else if (minutes < 2880) "hour" else "day"),
        shown.amount == (if (minutes < 60) minutes else if (minutes < 2880) minutes / 60 else minutes / 1440),
      },
    }
  }
  pure val full = via(initial("retry"),["begin","peer","service","sync","startup","five"])
  pure val samples = Set(initial("retry"),full,advance(full,"gap"),advance(full,"clear"),
    advance(full,"leave"),advance(full,"rollback"),advance(full,"capture"),advance(full,"progress"),
    advance(full,"binding"),advance(initial("wait"),"legacyUnknown"),advance(initial("network"),"native"),
    advance(initial("integration"),"peek"),via(initial("upgrade"),["service","sync","startup","five"]),
    via(initial("plugin"),["begin","service","capture"]),advance(initial("startup"),"native"))
  pure def transition(s: Book, e: str): bool = {
    val b = advance(s,e)
    val mark = saved(b)
    val shown = inspect(b)
    and {
      unique(b.rows),
      reads.contains(e) implies (b == s and view(b) == view(s)),
      (cuts.contains(e) or boundaries.keys().contains(e) or Set("message","rollback","catchUp","monoOnly","wallOnly").contains(e)) implies
        (b.rows == s.rows and b.now >= s.now),
      cuts.contains(e) implies (b.boot == none and b.mono == 0),
      resets.contains(e) implies (if (s.active.key.slot.scope == root) b.rows == s.rows and b.active == s.active
        else mark == none and shown == -1 and b.rows.forall(m => m.tag.slot.scope != s.active.key.slot.scope)),
      Set("clear","disable","drain").contains(e) implies (mark == none and shown == -1),
      shown >= 0 implies (b.active.active and not(b.active.uncertain) and shown <= b.now and shown >= b.active.progress and
        (shown == mark.since or shown == b.active.native.since)),
      (e == "patrol") implies advance(b,"patrol") == b,
    }
  }


  pure def eventuallyVisible(k: str, cut: str): bool = {
    val a = via(initial(k),["peek","status","doctor","mcp","hour"])
    val b = via(a,["patrol","before",cut])
    val c = advance(b,"patrol")
    val start = if (k == "startup") b.now else a.now
    val due = { ...c, now: start+threshold(k) }
    and {
      view(a).minutes == -1, view(a).stored == -1,
      inspect(c) == start, view(c).minutes == -1,
      view({ ...due, now: due.now-1 }).minutes == -1,
      view(due).minutes == (if (k == "silent") 10 else 5),
      view(advance(due,"day")).unit == "hour", view(via(due,["day","day"])).unit == "day",
      inspect(via(due,["clear","hour","begin"])) == due.now+hour,
    }
  }
  pure def isolation(f: Fact, g: Fact): bool = {
    val rows = commit(commit(Set(),f,base),g,base+1)
    val changed = commit(rows,{ ...f, key: { ...f.key, cause: "b" } },base+2)
    val gone = commit(changed,{ ...g, active: false },base+3)
    and {
      rows.size() == 2, unique(rows), unique(changed),
      lookup(changed,g.key.slot).since == base+1,
      lookup(gone,f.key.slot).since == base+2,
      gone.size() == 1,
    }
  }
  run mismatchTest = init("retry").expect(wrong.forall(m => mismatch(m)))
  run intervalTest = init("retry").expect(slots.forall(k =>
    Set(0,1,299999,300000,599999,600000,hour-1,hour,day-1,day,2*day-1,2*day,base).forall(age => exact(k,age))))
  run purityTest = init("wait").expect(samples.forall(s => events.forall(e => transition(s,e))))
  run progressTest = init("retry").expect(slots.forall(k => cuts.forall(c => eventuallyVisible(k,c))))
  run independenceTest = init("retry").expect(
    Set(other,sample("network"),sample("wait"),sample("hold"),upgrade,plugin,
      fact(tag(pair,"retry",2,"a",1))).forall(g => isolation(retry,g)) and
    isolation(sample("wait"),sample("hold")) and isolation(upgrade,plugin))
  run serviceEvidenceTest = init("upgrade").expect(broker.forall(k => {
    val start = if (k == "upgrade") "service" else "sync"
    val end = if (k == "upgrade") "endUpgrade" else "endSync"
    val peek = via(initial(k),["peek","hour"])
    val confirmed = advance(peek,start)
    val missing = via(confirmed,["gap","before","capture"])
    val restored = via(missing,[start,"callback","ms"])
    val cleared = via(missing,[end,"callback"])
    and {
      saved(peek) == none, inspect(confirmed) == peek.now, advance(confirmed,start) == confirmed,
      inspect(missing) == -1, inspect(restored) == peek.now, view(restored).minutes == 5,
      saved(cleared) == none, advance(cleared,end) == cleared,
      inspect(via(cleared,["day",start])) == cleared.now+day,
    }
  }))
  run globalTest = init("plugin").expect(broker.forall(k => {
    val opened = via(initial(k),["service","sync","startup","before","capture"])
    val end = if (k == "upgrade") "endUpgrade" else "endSync"
    and {
      resets.union(cuts).union(Set("progress","nextTurn","service","sync","startup")).forall(e => {
        val due = via(opened,[e,"ms","callback","patrol"])
        view(due).minutes == 5 and view(due).sync == base and view(due).upgrade == base and
          (e == "startup" implies due.boot.since == base)
      }),
      inspect(via(opened,[end,"callback","patrol"])) == -1,
      cuts.forall(e => inspect(via(initial("startup"),["native","patrol",e])) == -1),
    }
  }))
  run resetTest = init("retry").expect(cuts.union(resets).union(Set("cause","nextTurn","progress","clear","gap","disable"))
    .forall(e => {
      val b = via(full,["capture",e])
      and {
        advance(b,"callback") == b,
        b.rows.contains(at(other.key,base)), b.rows.contains(at(upgrade.key,base)), b.rows.contains(at(plugin.key,base)),
        Set("cause","nextTurn","progress").contains(e) implies (inspect(b) == full.now and view(b).minutes == -1),
        e == "gap" implies (inspect(b) == -1 and inspect(advance(b,"fresh")) == base),
      }
    }))
  run migrationTest = init("wait").expect(legacy.forall(k => {
    val a = advance(initial(k),"legacy")
    val unknown = advance(initial("wait"),"legacyUnknown")
    val enriched = advance(unknown,"fillTurn")
    and {
      inspect(via(a,["restart","patrol","handoff"])) == base-minute,
      inspect(advance(unknown,"nextTurn")) == base,
      inspect(enriched) == base-minute, saved(enriched).tag.turn == 1,
      inspect(advance(enriched,"nextTurn")) == base,
      inspect(via(a,["gap","drain","fresh"])) == -1,
    }
  }))
  run evidenceTest = init("network").expect(cuts.forall(c =>
    resets.union(Set("progress","clear","drain","disable","cause","nextTurn")).forall(e => {
      val prev = via(initial("network"),["begin","five","capture","gap",e,c,"callback"])
      val current = if (e == "leave") advance(prev,"rejoin") else prev
      val stale = via(current,["peek","native"])
      val pending = via(stale,["patrol","before"])
      val actual = via(current,["minute","native","patrol"])
      and {
        inspect(stale) != current.now-minute, inspect(pending) == current.now,
        view(pending).minutes == -1, view(advance(pending,"ms")).minutes == 5,
        inspect(actual) == current.now,
        inspect(via(advance(initial("wait"),"clear"),[c,"legacyUnknown","native"])) == -1,
      }
    })))
  run rollbackTest = init("network").expect(cuts.forall(c => {
    val start = via(initial("network"),["begin","minute","rollback","wallOnly","monoOnly"])
    val back = via(start,[c,"monoOnly","catchUp","wallOnly"])
    val fresh = via(initial("tool"),["rollback",c,"native"])
    and {
      start.now == base+2*minute, start.wall == base+2*minute-day, inspect(start) == base,
      back.now == base+4*minute, back.mono == minute, view(back).minutes == -1,
      view(advance(back,"minute")).minutes == 5,
      inspect(fresh) == -1, inspect(advance(fresh,"patrol")) == base,
    }
  }))

  run onsetReplayTest = init("retry").then(take("peek")).then(take("day")).then(take("doctor"))
    .then(take("patrol")).then(take("before")).then(take("message")).then(take("handoff"))
    .then(take("modRead")).then(take("ms")).expect(state.minutes == 5)
    .then(take("gap")).then(take("restart")).then(take("fresh")).expect(state.minutes == 5)
    .then(take("progress")).expect(state.minutes == -1).then(take("five")).then(take("nextTurn"))
    .expect(state.minutes == -1)
  run globalReplayTest = init("plugin").then(take("service")).then(take("sync")).then(take("startup"))
    .then(take("before")).then(take("leave")).then(take("promote")).then(take("handoff"))
    .then(take("progress")).then(take("ms")).expect(state.minutes == 5 and state.upgrade == base)
    .then(take("capture")).then(take("endSync")).then(take("callback")).then(take("patrol"))
    .expect(state.sync == -1 and state.since == -1 and state.upgrade == base)
  run millisecondsReplayTest = init("tool").then(take("begin")).then(take("almostHour"))
    .expect(state.amount == 59 and state.unit == "minute").then(take("ms"))
    .expect(state.amount == 1 and state.unit == "hour").then(take("clear")).then(take("begin"))
    .then(take("almostDay")).expect(state.amount == 23 and state.unit == "hour")
    .then(take("ms")).expect(state.amount == 24 and state.unit == "hour" and state.minutes == 1440)
    .then(take("clear")).then(take("begin")).then(take("almostTwoDays"))
    .expect(state.amount == 47 and state.unit == "hour").then(take("ms")).expect(state.amount == 2 and state.unit == "day")
  run serviceEvidenceReplayTest = init("upgrade").then(take("peek")).then(take("minute"))
    .expect(state.stored == -1).then(take("service")).expect(state.stored == base+minute)
    .then(take("gap")).then(take("capture")).then(take("five")).expect(state.since == -1)
    .then(take("service")).then(take("callback")).expect(state.minutes == 5 and state.since == base+minute)
    .then(take("endUpgrade")).expect(state.stored == -1)
  run upgradeReplayTest = init("wait").then(take("legacyUnknown")).then(take("fillTurn"))
    .then(take("handoff")).then(take("gap")).then(take("patrol")).then(take("fresh"))
    .then(take("five")).expect(state.minutes == 6).then(take("cause")).then(take("again"))
    .expect(state.minutes == -1).then(take("drain"))
  run holdReplayTest = init("hold").then(take("legacy")).then(take("restart")).then(take("patrol"))
    .then(take("five")).expect(state.minutes == 6).then(take("gap")).then(take("drain"))
    .then(take("fresh")).expect(state.stored == -1)
  run isolationReplayTest = init("retry").then(take("begin")).then(take("minute")).then(take("peer"))
    .then(take("service")).then(take("minute")).then(take("sync")).then(take("startup"))
    .then(take("five")).then(take("capture")).then(take("handoff")).then(take("callback"))
    .then(take("promote")).then(take("patrol")).then(take("leave"))
    .expect(state.stored == -1 and state.peer == base+minute and state.sync == base+2*minute and state.startup == -1)
    .then(take("rejoin")).then(take("begin")).then(take("endUpgrade")).then(take("dropPeer"))
    .then(take("endSync")).then(take("reboot")).expect(state.minutes == -1 and state.stored == base+7*minute)
  run changeReplayTest = init("network").then(take("native")).then(take("patrol"))
    .then(take("five")).then(take("capture")).then(take("progress")).then(take("callback"))
    .expect(state.minutes == -1).then(take("capture")).then(take("session")).then(take("callback"))
    .then(take("patrol")).then(take("hour")).then(take("binding")).then(take("patrol"))
    .then(take("five")).then(take("endpoint")).then(take("takeover")).expect(state.stored == -1)
  run silenceReplayTest = init("silent").then(take("begin")).then(take("five")).then(take("rollback"))
    .then(take("before")).then(take("restart")).expect(state.minutes == -1)
    .then(take("ms")).expect(state.minutes == 10).then(take("gap")).then(take("progress"))
    .then(take("fresh")).expect(state.minutes == -1)
  run integrationReplayTest = init("integration").then(take("begin")).then(take("minute")).then(take("cause"))
    .then(take("before")).then(take("handoff")).expect(state.minutes == -1)
    .then(take("ms")).expect(state.minutes == 5).then(take("disable")).then(take("hour"))
    .then(take("begin")).expect(state.minutes == -1)
  run boundaryReplayTest = init("network").then(take("begin")).then(take("five")).then(take("gap"))
    .then(take("progress")).then(take("handoff")).then(take("native")).expect(state.since == -1)
    .then(take("patrol")).then(take("before")).expect(state.minutes == -1).then(take("ms"))
    .expect(state.minutes == 5).then(take("clear")).then(take("restart")).then(take("native"))
    .expect(state.since == -1).then(take("patrol")).then(take("disable")).then(take("minute"))
    .then(take("native")).expect(state.since == base+2*quiet and state.stored == -1)
  run rollbackReplayTest = init("tool").then(take("rollback")).then(take("native")).expect(state.since == -1)
    .then(take("patrol")).then(take("wallOnly")).then(take("monoOnly")).then(take("restart"))
    .then(take("monoOnly")).then(take("catchUp")).expect(state.minutes == -1)
    .then(take("wallOnly")).then(take("minute")).then(take("minute")).expect(state.minutes == 5)
}
