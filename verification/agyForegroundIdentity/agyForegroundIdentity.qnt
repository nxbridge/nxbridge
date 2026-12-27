



module agyForegroundIdentity {
  type Parse = { result: str, need: str, literal: bool, matched: bool, target: str, headless: bool }
  pure def start(target: str): Parse =
    { result: "", need: "", literal: false, matched: false, target: target, headless: false }
  pure val valueOptions = Set("--model","-m","--project","--add-dir","--effort","--settings","--prompt-interactive","-i",
    "--agent","--input-format","--json-schema","--log-file","--mode","--output-format","--print-timeout")
  pure val inlineOutput = Set("-phello","--prompt=hello")
  pure val outputOptions = Set("-p","--print","--prompt").union(inlineOutput)
  pure val selectors = Set("--conversation","-c","--resume","-r")
  pure val compactSelectors = Set("-cT","-rT")
  pure val controls = Set("--remote-agent","-remote-agent","--remote-agent=cloud","--status=json","--login")
  pure val switches = valueOptions.union(outputOptions).union(selectors).union(controls).union(compactSelectors)
    .union(Set("--","--future","--resume=S","--resume=T","--model=acp","--json","--dangerously-skip-permissions"))
  pure def session(p: Parse, token: str): Parse =
    if (p.target != "" and (p.matched or token != "S")) { ...p, result: "unsupported" }
    else { ...p, need: "", matched: true }
  pure def consume(p: Parse, token: str): Parse =
    if (p.result != "" or p.literal) p
    else if (p.need == "value") { ...p, need: "" }
    else if (controls.contains(token) or Set("plugin","help","version").contains(token))
      { ...p, result: "unsupported" }
    else if (token == "acp") { ...p, result: "acp" }
    else if (p.need == "session" and switches.contains(token) or
      p.need == "optional" and p.target != "" and switches.contains(token)) { ...p, result: "unsupported" }
    else if (p.need == "session" or p.need == "optional" and not(switches.contains(token)))
      session(p,token)
    else if (token == "--") { ...p, literal: true, need: "" }
    else if (compactSelectors.contains(token) and p.target != "") { ...p, result: "unsupported" }
    else if (selectors.contains(token))
      { ...p, need: if (token == "--resume" or token == "-r") "optional" else "session" }
    else if (token == "--resume=S" or token == "--resume=T") session(p,if (token == "--resume=S") "S" else "T")
    else if (outputOptions.contains(token)) { ...p, headless: true, need: if (inlineOutput.contains(token)) "" else "value" }
    else { ...p, need: if (valueOptions.contains(token)) "value"
      else if (token == "--future" or compactSelectors.contains(token)) "unknown" else "" }


  pure def branches(p: Parse, token: str): Set[Parse] = {
    val t = consume(p,token)
    if (t.need == "unknown") Set({ ...t, need: "" },{ ...t, need: "value" }) else Set(t)
  }
  pure def modeOf(p: Parse): str = {
    if (p.result != "") p.result
    else if (p.need == "session" or (p.need == "optional" and p.target != "") or
      p.target == "unbound" and not(p.matched)) "unsupported"
    else if (p.headless) "headless" else "interactive"
  }
  pure def classify(args: List[str], target: str): str = {
    val states = args.foldl(Set(start(target)),(ps,arg) => ps.map(p => branches(p,arg)).flatten())
    val modes = states.map(p => modeOf(p))
    if (modes.contains("acp")) "acp"
    else if (modes.contains("unsupported") or target != "" and states.map(p => p.matched).size() > 1) "unsupported"
    else if (modes.contains("headless")) "headless" else "interactive"
  }


  type Route = {
    entry: str, os: str, argv: List[str], target: str, chain: List[str],
    image: bool, budget: bool, inline: bool, global: bool
  }
  pure def initial(entry: str, os: str): Route = {
    entry: entry, os: os, argv: [], target: "", chain: ["child"], image: true, budget: true,
    inline: false, global: true
  }
  pure def hop(s: Route, phase: str, node: str): str =

    if (phase == "host") phase
    else if (phase == "" and node == "child") "entry"
    else if (phase == "entry" and node == "launcher") "forward"
    else if (Set("entry","forward").contains(phase) and node == "shim") phase
    else if (s.entry == "hook" and Set("entry","forward").contains(phase) and node == "shell") "shell"
    else if (Set("entry","forward","shell").contains(phase) and node == "host" and
      (s.entry != "hook" or s.os != "win32" or phase == "shell")) "host"
    else "denied"
  pure def trusted(s: Route): bool =
    s.image and s.budget and s.chain.foldl("",(p,n) => hop(s,p,n)) == "host"
  type View = { mode: str, verified: bool, interactive: bool, takeover: bool, enabled: bool }
  pure def project(s: Route): View = {
    val mode = classify(s.argv,"")
    val accepted = trusted(s) and Set("headless","interactive").contains(mode)
    val interactive = accepted and mode == "interactive"
    { mode: mode, verified: accepted, interactive: interactive,
      takeover: interactive and s.target != "" and classify(s.argv,s.target) == "interactive",
      enabled: accepted and s.global and not(s.inline) }
  }
  pure val invalid = Set("foreign","script","wrongArgv","stalePid","nested","extraShell","unknown")
  pure val hops = invalid.union(Set("launcher","shell","host","shim"))
  pure val args = switches.union(Set("acp","hello",".","S","T","plugin","list","value"))
  pure val events = hops.union(args).union(Set("imageMismatch","timeout","inline","disabled","bound","unbound"))
  pure def advance(s: Route,e: str): Route =
    if (hops.contains(e)) { ...s, chain: s.chain.append(e) }
    else if (args.contains(e)) { ...s, argv: s.argv.append(e) }
    else if (e == "imageMismatch") { ...s, image: false }
    else if (e == "timeout") { ...s, budget: false }
    else if (e == "inline") { ...s, inline: true }
    else if (e == "disabled") { ...s, global: false }
    else { ...s, target: e }
  pure def path(s: Route, es: List[str]): Route = es.foldl(s,(a,e) => advance(a,e))
  pure val hook = initial("hook","win32")
  pure val mcp = initial("mcp","linux")
  pure val prefixes = Set([],["--future","value"],["-m","value"],["--resume","--model","value"],["--json"],["--model=acp"])
  pure val modes = Set("win32","linux","darwin")
  var book: Route
  var state: View
  var event: str
  action init(s: Route, label: str): bool = all { book' = s, state' = project(s), event' = label }
  action take(e: str): bool = {
    val t = advance(book,e)
    all { events.contains(e), book' = t, state' = project(t), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }

  run classificationTest = init(hook,"hook").expect(prefixes.forall(p => {
    val s = { ...mcp, argv: p, chain: ["child","host"] }
    project(s).interactive and Set(".","hello","--").forall(v => project(advance(s,v)).interactive) and
      outputOptions.forall(v => project(advance(s,v)).mode == "headless" and not(project(advance(s,v)).interactive)) and
      Set("acp","--remote-agent","--remote-agent=cloud","plugin").forall(v => not(project(advance(s,v)).verified))
  }))
  run targetTest = init(mcp,"mcp").expect(selectors.forall(v => {
    val s = path(mcp,["host","unbound",v])
    not(project(s).takeover) and project(advance(s,"S")).takeover and not(project(advance(s,"T")).takeover) and
      not(project(path(s,["S","--resume=S"])).takeover) and not(project(path(s,["S","--print"])).takeover)
  }))
  run provenanceTest = init(hook,"hook").expect(modes.forall(os => Set("hook","mcp").forall(entry => {
    val r = path(initial(entry,os),["launcher","shim","shim","shim"])
    val good = if (entry == "hook") advance(r,"shell") else r
    val complete = advance(good,"host")
    project(complete).verified and not(project(advance(complete,"timeout")).verified) and
    (entry == "hook" implies not(project(path(good,["shim","host"])).verified)) and
    hops.forall(n => project(advance(complete,n)) == project(complete)) and
      invalid.forall(n => not(project(path(good,[n,"host"])).verified)) and
      Set("imageMismatch","disabled","inline").forall(e => not(project(advance(complete,e)).enabled))
  })))
  run literalTest = init(mcp,"mcp").expect(Set("acp","--remote-agent","plugin").forall(v =>
    classify(["--",v],"") == "interactive" and classify(["--print",v],"") == "headless" and
    classify(["--project",v],"") == "interactive" and classify(["--future",v],"") != "interactive" and
    selectors.forall(flag => classify([flag,v],"") != "interactive")))
  run ambiguousTargetTest = init(mcp,"mcp").expect(Set("bound","unbound").forall(target =>
    classify(["--resume","--model","value"],target) == "unsupported" and
    classify(["--resume=S","--resume"],target) == "unsupported"))
  run ambiguousValueTest = init(mcp,"mcp").expect(valueOptions.union(Set("--")).forall(mask => {
    val prefix = ["--future",mask]
    val hidden = path(mcp,["host","bound"].concat(prefix).append("--resume=T"))
    and {
      not(project(hidden).takeover),
      Set("acp","--remote-agent","--remote-agent=cloud","plugin").forall(control => {
        val suffix = prefix.append(control).append("--resume=S")
        val ordinary = path(mcp,["host","unbound"].concat(suffix))
        not(project(ordinary).verified or project(ordinary).takeover) and
          not(project(path(mcp,["host","bound","--future","--future"].concat(suffix))).takeover)
      }),
      classify(prefix.append("--print"),"") == "headless",
      classify(["--future","value","--","--remote-agent"],"") == "interactive",
    }
  }))
  run valueOptionsTest = init(mcp,"mcp").expect(valueOptions.forall(flag =>
    classify([flag,"acp"],"") == "interactive" and classify([flag,"--resume=S"],"unbound") != "interactive") and
    selectors.forall(flag => classify(["--future",flag,"S"],"unbound") != "interactive") and
    classify(["--future","--resume=S"],"unbound") != "interactive" and
    classify(["--future","--resume=S"],"") == "interactive")
  run counterexampleTest = init(hook,"hook").expect({
    val chain = path(hook,["launcher","shim","shim","shell","host","-m","value"])
    chain.chain.length() > 4 and project(chain).verified and project(chain).interactive
  })
  run wrapperReplayTest = init(hook,"hook").then(take("launcher")).then(take("shim")).then(take("shim"))
    .then(take("shell")).then(take("host")).then(take("-m")).then(take("value")).then(take("--future"))
    .then(take("value")).then(take(".")).expect(state.interactive and state.enabled)
  run bindingReplayTest = init(mcp,"mcp").then(take("host")).then(take("unbound")).then(take("-c"))
    .then(take("S")).expect(state.takeover).then(take("--resume=T")).expect(not(state.takeover))
  run optionalReplayTest = init(mcp,"mcp").then(take("host")).then(take("--resume")).then(take("--model"))
    .then(take("value")).then(take("--print")).then(take("--remote-agent"))
    .expect(state.mode == "headless" and state.verified and not(state.interactive))
  run nestedReplayTest = init(hook,"hook").then(take("launcher")).then(take("nested")).then(take("shell"))
    .then(take("host")).expect(not(state.verified))
  run controlReplayTest = init(mcp,"mcp").then(take("launcher")).then(take("host")).then(take("--future"))
    .then(take("acp")).expect(not(state.enabled) and state.mode == "acp")
  run hiddenControlReplayTest = init(mcp,"mcp").then(take("host")).then(take("unbound"))
    .then(take("--future")).then(take("--model")).then(take("acp")).then(take("--resume=S"))
    .expect(not(state.verified or state.takeover))
  run ambiguousLiteralReplayTest = init(mcp,"mcp").then(take("host")).then(take("bound"))
    .then(take("--future")).then(take("--")).then(take("--remote-agent")).expect(not(state.verified))
  run hiddenSelectorReplayTest = init(mcp,"mcp").then(take("host")).then(take("bound"))
    .then(take("--future")).then(take("--model")).then(take("--resume=T"))
    .expect(state.verified and not(state.takeover))
  run optionalControlReplayTest = init(mcp,"mcp").then(take("host")).then(take("--resume"))
    .then(take("acp")).expect(not(state.verified) and not(state.takeover))
  run valueReplayTest = init(mcp,"mcp").then(take("host")).then(take("unbound")).then(take("--log-file"))
    .then(take("--resume=S")).expect(state.interactive and not(state.takeover)).then(take("--future"))
    .then(take("--resume=S")).expect(state.enabled and not(state.takeover))
  run literalReplayTest = init(hook,"hook").then(take("shell")).then(take("host")).then(take("--"))
    .then(take("acp")).expect(state.interactive).then(take("inline")).expect(not(state.enabled))
  run shellParentReplayTest = init(hook,"hook").then(take("shell")).then(take("shim")).then(take("host"))
    .expect(not(state.verified or state.enabled))
  run outerReplayTest = init(mcp,"mcp").then(take("host")).then(take("nested"))
    .then(take("bound")).then(take("-cT")).expect(state.interactive and not(state.takeover))
  run compactOutputReplayTest = init(mcp,"mcp").then(take("host")).then(take("-phello"))
    .expect(state.mode == "headless").then(take("--status=json")).expect(not(state.verified))
}
