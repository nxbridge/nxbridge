

module roomRecoveryQuestions {
  type Scope = { peer: str, membership: int, session: int, epoch: int }
  pure def original(id: str): Scope = { peer: id, membership: 1, session: 1, epoch: 1 }
  pure val noWindow = original("")

  pure val ids = [
    "q-12345678-0000-4000-8000-00000000000e", "q-12345678-0000-4000-8000-00000000000d",
    "q-12345678-0000-4000-8000-00000000000c", "q-12345678-0000-4000-8000-00000000000b",
    "q-12345678-0000-4000-8000-00000000000a", "q-12345678-0000-4000-8000-000000000009",
    "q-12345678-0000-4000-8000-000000000008", "q-12345678-0000-4000-8000-000000000007",
    "q-12345678-0000-4000-8000-000000000006", "q-12345678-0000-4000-8000-000000000005",
    "q-12345678-0000-4000-8000-000000000004", "q-12345678-0000-4000-8000-000000000003",
    "q-12345678-0000-4000-8000-000000000002", "q-12345678-0000-4000-8000-000000000001"
  ]
  type Request = {
    id: str, here: bool, author: Scope, target: Scope, window: Scope, audienceUser: bool,
    userRouting: bool, status: str, expires: int, questions: int, payload: int
  }

  type Book = {
    viewer: str, a: Scope, b: Scope, c: Scope, windows: Set[str], now: int, rows: List[Request],
    owed: bool, pairPending: int, wake: bool
  }
  pure val start: Book = {
    viewer: "A", a: original("A"), b: original("B"), c: original("C"), windows: Set("A","B","C"),
    now: 0, rows: [], owed: false, pairPending: 1, wake: false
  }
  pure def current(s: Book, p: Scope): bool =
    p == s.a or p == s.b or p == s.c


  pure def visible(s: Book, q: Request): bool = all {
    q.here, q.author.peer == s.viewer or q.target.peer == s.viewer,
    Set("pending","needs_user","awaiting_user").contains(q.status), q.expires > s.now,
    current(s,q.author), current(s,q.target),
    q.window == noWindow or (current(s,q.window) and s.windows.contains(q.window.peer))
  }


  type Item = { request_id: str, status: str, user: bool }
  type Group = { role: str, total: int, items: List[Item], more: int }
  type View = { viewer: str, groups: List[Group], owed: bool, pairPending: int }
  pure def summaryItem(q: Request): Item = {
    request_id: q.id, status: q.status, user: q.audienceUser or q.userRouting or q.status != "pending"
  }

  pure def group(role: str, rows: List[Request]): List[Group] = {
    val shown = rows.foldl([], (xs,q) => if (xs.length() < 5) xs.append(summaryItem(q)) else xs)
    if (rows.length() == 0) []
    else [{ role: role, total: rows.length(), items: shown, more: rows.length()-shown.length() }]
  }
  pure def view(s: Book): View = {
    val rows = s.rows.select(q => visible(s,q))

    val asked = group("asked",rows.select(q => q.author.peer == s.viewer))
    val respondent = group("respondent",rows.select(q => q.author.peer != s.viewer))
    if (s.viewer == "pair") { viewer: s.viewer, groups: [], owed: false, pairPending: s.pairPending }
    else { viewer: s.viewer, groups: asked.concat(respondent), owed: s.viewer == "A" and s.owed, pairPending: -1 }
  }


  pure val adds = Set("askAB","multiAB","askCA","askBC","forwardAB","selfA","holdA")
  pure def issue(s: Book, e: str): Book = {
    val selfAsk = e == "selfA" or e == "holdA"
    val q = {
      id: ids[s.rows.length()], here: true,
      author: if (e == "askCA") s.c else if (e == "askBC") s.b else s.a,
      target: if (e == "askCA" or selfAsk) s.a else if (e == "askBC") s.c else s.b,
      window: if (e == "selfA") s.a else if (e == "forwardAB") s.b else noWindow,
      audienceUser: selfAsk or e == "forwardAB", userRouting: e == "holdA",
      status: if (e == "selfA") "awaiting_user" else if (e == "holdA") "needs_user" else "pending",
      expires: s.now+60, questions: if (e == "multiAB") 3 else 1, payload: 1
    }
    { ...s, rows: s.rows.append(q) }
  }


  pure val edits = Map("answer" -> "answered","cancel" -> "cancelled","fallback" -> "needs_user",
    "routeC" -> "awaiting_user","holdC" -> "needs_user")
  pure def edit(s: Book, e: str): Book = {
    val q = s.rows.head()
    val window = if (e == "routeC" or e == "holdC") s.c else if (e == "fallback") noWindow else q.window
    if (q.status != "pending" and q.status != "awaiting_user") s
    else { ...s, rows: [{ ...q, status: edits.get(e), window: window,
      userRouting: e == "routeC" or e == "holdC" or (q.userRouting and e != "fallback") }].concat(s.rows.tail()) }
  }


  pure def continueB(s: Book): Book = {
    val q = s.rows.head()
    val b = { ...s.b, session: s.b.session+1, epoch: s.b.epoch+1 }
    if (q.author != s.a or q.target != s.b or q.window != s.c or not(q.userRouting)
        or q.status != "awaiting_user" or q.expires <= s.now or not(s.windows.contains("C"))) s
    else { ...s, b: b, rows: [{ ...q, target: b, status: "pending" }].concat(s.rows.tail()) }
  }
  pure val changes = Map("rejoinA" -> "A","rejoinB" -> "B","rejoinC" -> "C",
    "sessionA" -> "A","sessionB" -> "B","sessionC" -> "C","epochA" -> "A","epochB" -> "B","epochC" -> "C")
  pure def change(p: Scope, e: str): Scope =
    if (p.peer != changes.get(e)) p
    else if (Set("rejoinA","rejoinB","rejoinC").contains(e)) { ...p, membership: p.membership+1 }
    else if (Set("sessionA","sessionB","sessionC").contains(e)) { ...p, session: p.session+1 }
    else { ...p, epoch: p.epoch+1 }
  pure val viewers = Map("seeA" -> "A","seeB" -> "B","seeC" -> "C","seePair" -> "pair")
  pure val losses = Map("loseWindowA" -> "A","loseWindowB" -> "B","loseWindowC" -> "C")
  pure val reads = Set("compact","resume")
  pure def advance(s: Book, e: str): Book =
    if (adds.contains(e) and s.rows.length() < ids.length()) issue(s,e)
    else if (edits.keys().contains(e) and s.rows.length() > 0) edit(s,e)
    else if (e == "continueB" and s.rows.length() > 0) continueB(s)
    else if (changes.keys().contains(e)) { ...s, a: change(s.a,e), b: change(s.b,e), c: change(s.c,e) }
    else if (viewers.keys().contains(e)) { ...s, viewer: viewers.get(e) }
    else if (losses.keys().contains(e)) { ...s, windows: s.windows.exclude(Set(losses.get(e))) }
    else if (e == "before") { ...s, now: s.now+59 }
    else if (e == "tick") { ...s, now: s.now+1 }
    else if (e == "ordinaryA" or e == "settleA") { ...s, owed: e == "ordinaryA" }
    else s
  pure def path(s: Book, es: List[str]): Book = es.foldl(s,(b,e) => advance(b,e))
  var book: Book
  var event: str
  var state: View
  action init = all { book' = start, event' = "init", state' = view(start) }
  action take(e: str): bool = {
    val updated = advance(book,e)
    all { book' = updated, event' = e, state' = view(updated) }
  }


  pure val ordinary = issue(start,"askAB")
  pure val routed = advance(ordinary,"routeC")
  run visibilityTest = init.expect(adds.forall(e => {
    val s = issue(start,e)
    val q = s.rows.head()
    Set("A","B","C").forall(id => {
      val b = { ...s, viewer: id }
      val detail = { request_id: ids[0], status: q.status, user: Set("forwardAB","selfA","holdA").contains(e) }
      val role = if (q.author.peer == id) "asked" else if (q.target.peer == id) "respondent" else ""
      all {
        view(b).groups == (if (role == "") [] else [{ role: role, total: 1, items: [detail], more: 0 }]),
        view(b) == view({ ...b, rows: [{ ...q, questions: 2, payload: 99 }] }),
        view({ ...b, rows: [{ ...q, here: false }] }).groups == [],
        view({ ...b, now: 60 }).groups == [],
        Set("answered","timed_out","cancelled","expired").forall(t =>
          view({ ...b, rows: [{ ...q, status: t }] }).groups == [])
      }
    })
  }))
  run authorityTest = init.expect(Set("A","B").forall(id => {
    val plain = { ...ordinary, viewer: id }
    val form = { ...routed, viewer: id }
    changes.keys().union(Set("loseWindowC")).forall(e => all {
      view(advance(form,e)).groups == [],
      view(advance(plain,e)).groups ==
        (if (Set("rejoinC","sessionC","epochC","loseWindowC").contains(e)) view(plain).groups else [])
    })
  }))
  run windowTest = init.expect(losses.keys().forall(e => {
    val selfAsk = issue(start,"selfA")
    val forwarded = issue(start,"forwardAB")
    all {
      view(advance(ordinary,e)) == view(ordinary),
      (view(advance(selfAsk,e)).groups == []) == (e == "loseWindowA"),
      (view(advance(forwarded,e)).groups == []) == (e == "loseWindowB"),
      (view(advance(routed,e)).groups == []) == (e == "loseWindowC")
    }
  }))
  pure def exact(groups: List[Group], role: str, n: int, offset: int): bool = {
    val matches = groups.select(g => g.role == role)
    if (n == 0) matches == []
    else if (matches.length() != 1) false
    else {
      val g = matches.head()
      all {
        g.total == n, g.more == (if (n > 5) n-5 else 0), g.items.length()+g.more == n,
        g.items.indices().forall(i => g.items[i].request_id == ids[offset+i])
      }
    }
  }
  run boundsTest = init.expect(0.to(7).forall(a => 0.to(7).forall(b => {
    val authored = 1.to(a).fold(start,(s,_) => issue(s,"multiAB"))
    val both = 1.to(b).fold(authored,(s,_) => issue(s,"askCA"))
    val groups = view(both).groups
    exact(groups,"asked",a,0) and exact(groups,"respondent",b,a)
  })))

  run readOnlyTest = init.expect(Set(false,true).forall(w => Set(false,true).forall(o =>
    Set("A","B","C","pair").forall(id => reads.forall(e => {
      val s = { ...routed, viewer: id, owed: o, wake: w }
      all {
        advance(s,e) == s,
        view(s).owed == (id == "A" and o),
        view(s).pairPending == (if (id == "pair") 1 else -1),
        (id == "pair" or id == "C") implies view(s).groups == []
      }
    })))))

  run rolesReplayTest = init.then(take("multiAB")).then(take("seeB")).then(take("seeC"))
    .expect(state.groups == []).then(take("seeA")).then(take("askBC")).then(take("askCA"))
    .expect(state.groups.length() == 2).then(take("answer"))
    .expect(state.groups.length() == 1 and state.groups[0].role == "respondent")
  run userReplayTest = init.then(take("askAB")).then(take("routeC")).then(take("seeB"))
    .expect(state.groups[0].items[0].user).then(take("seeC")).expect(state.groups == [])
    .then(take("seeA")).then(take("holdC")).expect(state.groups[0].items[0].status == "needs_user")
    .then(take("loseWindowC")).expect(state.groups == [])
  run continuationReplayTest = init.then(take("askAB")).then(take("routeC")).then(take("seeB"))
    .then(take("continueB")).then(take("compact"))
    .expect(state.groups[0].items[0] == { request_id: ids[0], status: "pending", user: true })
    .then(take("seeA")).expect(state.groups[0].items[0].user)
    .then(take("epochC")).expect(state.groups == [])
  run forwardReplayTest = init.then(take("forwardAB")).then(take("seeB"))
    .expect(state.groups[0].items[0] == { request_id: ids[0], status: "pending", user: true })
    .then(take("seeA")).then(take("selfA")).then(take("holdA")).then(take("cancel"))
    .expect(state.groups.length() == 1 and state.groups[0].total == 2).then(take("seeB")).expect(state.groups == [])
  run deadlineReplayTest = init.then(take("askAB")).then(take("fallback")).then(take("before"))
    .expect(state.groups[0].items[0].user).then(take("askCA")).then(take("tick"))
    .expect(state.groups.length() == 1 and state.groups[0].role == "respondent")
    .then(take("seeB")).expect(state.groups == []).then(take("seeA")).then(take("before")).expect(state.groups == [])
  run rejoinReplayTest = init.then(take("askAB")).then(take("askCA")).then(take("rejoinB"))
    .then(take("askAB")).then(take("seeB")).expect(state.groups[0].items[0].request_id == ids[2])
    .then(take("rejoinA")).expect(state.groups == []).then(take("askAB")).then(take("seeA"))
    .expect(state.groups.length() == 1 and state.groups[0].total == 1)
  run bindingReplayTest = init.then(take("askAB")).then(take("epochB")).then(take("askAB"))
    .then(take("sessionA")).then(take("askAB")).then(take("seeB")).then(take("epochA"))
    .then(take("askAB")).then(take("sessionB")).expect(state.groups == [])
  run limitsReplayTest = init.then(take("multiAB")).then(take("askCA")).then(take("askAB")).then(take("askCA"))
    .then(take("askAB")).then(take("askCA")).then(take("askAB")).then(take("askCA"))
    .then(take("askAB")).then(take("askCA")).expect(state.groups[0].more == 0 and state.groups[1].more == 0)
    .then(take("askAB")).then(take("askCA")).then(take("askAB"))
    .expect(state.groups[0].more == 2 and state.groups[1].more == 1)
    .then(take("answer")).expect(state.groups[0].items[4].request_id == ids[10] and state.groups[0].more == 1)
  run independentReplayTest = init.then(take("ordinaryA")).then(take("askAB")).then(take("compact"))
    .then(take("resume")).expect(state.owed and state.groups.length() == 1)
    .then(take("seePair")).then(take("compact")).expect(state.groups == [] and state.pairPending == 1)
    .then(take("seeA")).then(take("answer")).expect(state.groups == [] and state.owed)
    .then(take("settleA")).expect(not(state.owed))
}
