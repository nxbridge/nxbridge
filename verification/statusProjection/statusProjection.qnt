



module statusProjection {
  pure val base = 172800000
  pure val quiet = 300000
  type Actor = { id: int, host: str, mode: str, owner: str, foreground: bool,
    enabled: bool, generation: int, live: str, work: Set[str], window: bool, control: bool,
    session: bool, exact: bool, interactive: bool, reload: bool, revision: str, addressClaimed: bool }
  pure def actor(id: int, host: str, mode: str, managed: bool): Actor =
    { id: id, host: host, mode: mode, owner: if (managed) "nxbridge" else "user", foreground: false,
      enabled: true, generation: 1, live: "unknown", work: Set(), window: not(managed), control: managed,
      session: true, exact: true, interactive: not(managed), reload: not(managed) and host == "claude",
      revision: if (host == "claude") "auto" else "unknown", addressClaimed: false }
  pure val codex = actor(1,"codex","daemon",false)
  pure val server = actor(1,"codex","app-server",true)
  pure val claude = actor(2,"claude","window",false)
  pure val native = actor(2,"claude","native",true)
  pure val agy = actor(3,"agy","acp",true)
  pure val background = Set("app-server","child","native","acp")
  pure def owned(a: Actor): bool =
    a.owner == "nxbridge" and background.contains(a.mode) and not(a.foreground)
  pure val works = Set("wake","accepted","held","unknown","sending","runtimeQueued","reply","question","approval","claim")
  type Signal = { id: int, generation: int, kind: str, phase: str, since: int, message: str, retrying: bool }


  type Form = { generation: int, question: bool, id: int, kind: str, expires: int, member: int,
    toolOnly: bool, routed: bool, sameWindow: bool, localState: str }


  type Plugin = { clock: int, offer: int, seen: Set[int], boundary: int, blocked: int, closed: bool,
    busy: bool, needsUser: bool }
  pure val freshPlugin = { clock: base, offer: -1, seen: Set(), boundary: -1, blocked: -1, closed: false,
    busy: false, needsUser: false }

  pure def resetPlugin(m: Plugin): Plugin = { ...freshPlugin, seen: m.seen, closed: m.closed, busy: m.busy }
  type Facts = { now: int, relation: str, generation: int, promoted: bool, probe: int, plugin: Plugin, completionScoped: bool,
    a: Actor, b: Actor, c: Actor, signals: Set[Signal], forms: Set[Form] }
  pure val initial = { now: base, relation: "pair", generation: 1, promoted: false, probe: 0,
    a: codex, b: claude, c: agy, plugin: freshPlugin, completionScoped: true, signals: Set(), forms: Set() }
  pure def paired(s: Facts): bool = s.relation == "pair" or s.relation == "room" and s.promoted
  pure def subject(s: Facts, id: int): Actor =
    if (id == 2) s.b else if (id == 3) s.c else s.a

  pure def generation(s: Facts, id: int): int =
    if (id > 0) subject(s,id).generation else if (id == 0) s.generation else 0


  pure val routeInputs = Set("startup","startupRoutes")
  pure val completionInputs = Set("completion_pending","completionRoute")
  pure def signal(s: Facts, id: int, k: str, since: int): Signal =
    { id: id, generation: generation(s,id), kind: k,
      phase: if (routeInputs.contains(k)) "pending" else if (completionInputs.contains(k)) "completion_pending" else "",
      since: since, message: "Untranslated diagnostic, member 94821", retrying: false }
  pure val expiredSignals = Set("expired","expired_question_notices")
  pure val tierInputs = Set("tier_notice","tierNotice")
  pure val profileIssues = Set("profile_failed","profile_warning")
  pure val profileWaits = Set("profile_pending","profile_unknown","AGY_PROFILE_UNKNOWN")
  pure val profileFacts = profileIssues.union(profileWaits).union(Set("tier_notice"))
  pure def currentExpiry(s: Facts, f: Signal): bool =
    f.since >= 0 and f.since <= s.now and s.now-f.since < 600000
  pure def emit(s: Facts, id: int, k: str, since: int): Facts = {
    val f = signal(s,id,k,since)


    if (s.signals.exists(g => g.id == id and g.generation == f.generation and
      (if (expiredSignals.contains(k)) expiredSignals.contains(g.kind) and currentExpiry(s,g)
       else if (tierInputs.contains(k)) tierInputs.contains(g.kind)
       else g.kind == k))) s
    else { ...s, signals: s.signals.union(Set(f)) }
  }
  pure def omit(s: Facts, k: str): Facts =
    { ...s, signals: s.signals.filter(f => f.kind != k) }

  pure val requests = Set("nativeRequest","nativePermission","nativeTool")
  pure val questions = Set("toolRouted","toolHere","toolWaiting","toolOther")
  pure val handled = Set("nativeDelegated","nativeSuppressed","nativeSubmitting","nativeSubmitted")
  pure val formEvents = requests.union(questions).union(handled).union(Set("nativeClear"))
  pure def form(s: Facts, e: str): Form =
    { generation: s.b.generation, question: questions.contains(e), id: 1,
      kind: if (e == "nativePermission") "permission" else "form", expires: s.now+600000,
      member: if (e == "toolOther") 1 else 2, toolOnly: questions.contains(e) or e == "nativeTool",
      routed: e == "toolRouted" or e == "toolOther", sameWindow: e == "toolHere", localState: "" }
  pure def observeForms(s: Facts, e: str): Facts = {
    if (e == "nativeClear") { ...s, forms: Set() }
    else if (handled.contains(e)) { ...s, forms: s.forms.map(f =>
      if (f.question) f else { ...f, localState: e }) }
    else {
      val fresh = form(s,e)
      { ...s, forms: s.forms.filter(f => f.question != fresh.question).union(Set(fresh)) }
    }
  }


  pure def awaitingUser(s: Facts, f: Form): bool =
    s.relation != "" and s.b.owner == "user" and s.b.enabled and f.generation == s.b.generation and
      f.expires > s.now and (if (f.question) f.member == 2 and f.toolOnly and (f.routed or f.sameWindow)
      else f.id != 0 and Set("permission","form").contains(f.kind) and not(handled.contains(f.localState)))


  pure val aliases = Map(
    "managedConflict" -> "session_conflict", "hostingConflict" -> "session_conflict",
    "legacyRecovery" -> "legacy_takeover_unverified", "legacyHosting" -> "legacy_takeover_unverified",
    "conflictRecovery" -> "managed_recovery", "conflictIncident" -> "runtime_incident",
    "conflictLaunch" -> "launch_failure", "conflictRuntime" -> "runtime_blocked",
    "hookNotices" -> "hooks_refresh_pending", "identityIssues" -> "codex_identity_conflict",
    "autoModeText" -> "claude_auto_mode", "ownReloadText" -> "mod_stale", "reload" -> "mod_stale",
    "tierNotice" -> "tier_notice", "pauseProfile" -> "profile_pending",
    "lostPairs" -> "pair_lost", "startupRoutes" -> "startup",
    "completionRoute" -> "completion_pending",
    "partnerApproval" -> "needs_human", "activeApproval" -> "inbound_held",
    "permissionAdvisory" -> "class_mismatch", "permissionChangeText" -> "permission_change",
    "expired_question_notices" -> "expired", "integratedContext" -> "claude_context_hold")
  pure def canonical(k: str): str = if (aliases.keys().contains(k)) aliases.get(k) else k



  type Template = { rank: int, policy: str, step: str, zh: str, en: str }
  pure def entry(n: int, p: str, step: str, zh: str, en: str): Template =
    { rank: n, policy: p, step: step, zh: zh, en: en }
  pure def human(n: int, step: str, zh: str, en: str): Template = entry(n,"user",step,zh,en)
  pure def automatic(n: int, zh: str, en: str): Template = entry(n,"timed","",zh,en)
  pure def standing(n: int, zh: str, en: str): Template = entry(n,"fact","",zh,en)
  pure val catalog = Map(
    "needs_human" -> human(1,"approval","有审批或问题等你处理。","Handle a pending approval or question."),
    "inbound_held" -> human(2,"inbound","来信在等待审核。","Review held messages in Claude."),
    "login" -> human(3,"login","登录验证失败。","Sign in using the same account settings."),
    "denied" -> human(4,"account","模型服务拒绝了当前账号的请求。","Check account permissions for this model."),
    "pair_paused" -> human(5,"resumePair","配对已暂停，消息已保留。","Resume the paused pair."),
    "room_paused" -> human(6,"resumeRoom","房间已暂停，消息已保留。","Resume the paused room."),
    "waiting_native_input" -> human(7,"input","消息在等待原窗口取件。","Pick up messages in the original window."),
    "native_context_changed" -> human(8,"original","会话已切换，原消息已保留。","Check the original conversation."),
    "daemon_offline" -> human(9,"session","原窗口暂时无法取件。","Resume the original session."),
    "waiting_context" -> human(10,"firstPrompt","新对话还没有开始。","Send a first message in the selected window."),
    "session_conflict" -> human(11,"verifyWindow","同一会话有多个使用方，消息已保留。","Check which window owns the session."),
    "legacy_takeover_unverified" -> human(12,"session","旧窗口的会话归属尚未核实。","Check the original conversation."),
    "restart_profile_unverified" -> human(13,"profile","无法核实原来的启动设置，消息已保留。","Check the original launch profile."),
    "restart_incomplete" -> human(14,"verifyWindow","尚未确认会话已恢复。","Check recovery in the original window."),
    "codex_identity_conflict" -> human(15,"verifyWindow","窗口身份未确认，消息已保留。","Check the affected window."),
    "hooks_trust_required" -> human(16,"trust","集成脚本需要信任。","Review script trust in the affected environment."),
    "hooks_restart_required" -> human(17,"restartWindow","当前窗口仍在使用旧的集成脚本。","Reopen the affected window."),
    "mod_action" -> human(18,"reload","此窗口的插件需要更新。","Update this window's plugin."),
    "claude_context_hold" -> human(19,"original","无法核实切换后的会话，原消息状态已保留。","Check the original conversation."),
    "class_mismatch" -> human(20,"inbound","双方的审批方式不同，来信可能需要审核。","Review held messages in Claude."),
    "inbound_refused" -> human(21,"inboundPolicy","原窗口拒收跨会话消息。","Review inbound policy in Claude."),
    "permission_change" -> human(22,"permission","接管窗口的权限设置已更改。","Review the changed permission settings."),
    "blocked_terminal_wake" -> human(23,"prompt","没能通知原窗口继续处理。","Send a message in the original window."),
    "continuation" -> human(24,"original","尚未确认接续哪个会话。","Check the original conversation."),
    "pair_lost" -> human(25,"onSend","原配对意外解除，未读消息已保留。","Select a partner on the next send."),
    "window_closed" -> human(26,"session","消息在等待原窗口重新连接。","Check the original session."),
    "disabled" -> human(27,"enable","此成员已停用，原来的消息保留。","Enable this member to resume."),
    "mode_blocked" -> human(28,"original","仍未确认手动模式的副本。","Check the original conversation."),
    "completion_limited" -> human(29,"prompt","自动互相唤醒已暂停。","Send a message to reset automatic wakes."),
    "config_error" -> human(30,"config","暂时无法读取配置。","Check the configuration."),
    "runtime_duplicates" -> human(31,"verifyWindow","发现多个会话持有者。","Check which window owns the session."),
    "launch_failure" -> human(32,"launch","会话没有启动成功。","Check the failed launch."),
    "replacement_blocked" -> human(33,"original","新会话尚未核实，原会话已保留。","Check the original conversation."),
    "runtime_blocked" -> human(34,"verifyWindow","连接无法自动恢复。","Check the original window."),
    "upgrade_blocked" -> human(35,"service","服务升级需要人工处理。","Review the blocked service update."),
    "detached_permission_hold" -> human(36,"permission","原成员的权限改动尚未确认。","Review the earlier permission change."),
    "takeover_wait" -> human(37,"original","原接管窗口还在核对。","Checking the original takeover window."),
    "turn_failed" -> standing(40,"这一轮执行失败。","The turn failed."),
    "mod_failed" -> standing(41,"插件更新失败。","The plugin update failed."),
    "history_recovery" -> standing(45,"上次恢复记录已保留。","Recovery history is available."),
    "retirements" -> standing(46,"尚未核实原进程退出，记录已保留。","Retirement still needs verification."),
    "expired" -> entry(48,"expired","","问题已过期，需要时会再问你。","The unanswered question expired."),
    "ai_recovery" -> entry(49,"ai","","协作成员可核对恢复结果。","The member can check recovery."),
    "network_retrying" -> automatic(51,"连接中断，正在自动重连。","Reconnecting."),
    "provider_retry" -> automatic(52,"模型服务暂时不可用，正在重试。","The model service is retrying."),
    "waiting_tool" -> automatic(53,"正在等待工具完成。","Waiting for a tool."),
    "silent" -> entry(54,"silence","","暂时没有新进展。","No recent progress."),
    "progress_unobserved" -> entry(55,"silence","","读不到最新进度，无法判断是否停滞。","Progress cannot be observed."),
    "hooks_refresh_pending" -> automatic(56,"正在更新集成脚本。","Updating integration scripts."),
    "mod_stale" -> automatic(57,"正在等待新版插件加载。","Waiting for the plugin update."),
    "mcp_cleanup" -> automatic(58,"正在核对上次的连接。","Checking the previous connection."),
    "sender_unknown" -> automatic(59,"正在核对发送方的权限。","Verifying the sender's permission mode."),
    "claude_auto_mode" -> automatic(60,"空闲时会切换为手动模式。","Switching to manual mode at idle."),
    "managed_recovery" -> automatic(61,"正在恢复会话。","Recovering the session."),
    "hosting" -> automatic(62,"正在交接会话，消息已保留。","Session handoff is pending."),
    "held_unsent" -> automatic(63,"消息暂缓投递。","Delivery is on hold."),
    "context_changing" -> automatic(64,"正在核对切换后的会话。","Verifying the conversation change."),
    "waiting_native_interaction" -> automatic(65,"正在等待原窗口下一次取件。","Waiting for native pickup."),
    "runtime_incident" -> automatic(66,"正在核对连接。","Checking the connection."),
    "member_offline" -> automatic(67,"成员暂时离线。","The member is offline."),
    "tier_notice" -> standing(68,"服务档位已变化。","The service tier changed."),
    "profile_warning" -> standing(69,"实际设置与请求不同，消息照常收发。","The active profile differs from the request."),
    "profile_failed" -> standing(69,"模型设置未完全生效，消息照常收发。","The requested profile is not fully active. Delivery continues."),
    "profile_warnings" -> standing(70,"默认设置与可用设置不同。","The default profile differs from the available settings."),
    "profile_pending" -> automatic(71,"模型设置将在空闲时更新。","Profile update pending idle."),
    "profile_unknown" -> automatic(72,"还没确认是否已换成所选设置。","The requested settings are unconfirmed."),
    "AGY_PROFILE_UNKNOWN" -> automatic(73,"还没确认 Gemini 的设置。","The Gemini settings are unconfirmed."),
    "replacement" -> automatic(74,"正在核对新会话。","Checking the replacement session."),
    "startup" -> automatic(75,"正在核对会话记录，消息先排队。","Checking the session history. Messages are queued."),
    "completion_pending" -> automatic(76,"正在核对上轮记录，暂缓发送完成提醒。","Checking the last turn before sending a completion notice."),
    "child_completion" -> automatic(77,"正在核对子任务的完成情况。","Verifying subtask completion."),
    "broker_upgrade_pending" -> automatic(78,"服务空闲时会自动升级。","Service update pending idle."),
    "agy_plugin_sync_pending" -> automatic(79,"正在等待插件更新。","Plugin update pending."),
    "formation" -> automatic(80,"正在等待组队。","Formation pending."),
    "launch_pending" -> automatic(81,"正在核对启动结果。","Verifying launch."),
    "agy_enrollment" -> automatic(82,"正在等待成员加入。","Waiting for the member to join."))



  pure val detached = Set("pair_lost","detached_permission_hold","retirements","continuation","codex_identity_conflict",
    "hooks_trust_required","hooks_restart_required","mod_action","mod_stale","hooks_refresh_pending")
  pure val custody = Set("session_conflict","legacy_takeover_unverified","window_closed","daemon_offline","member_offline")

  pure def custodyCause(codes: Set[str]): str =
    if (codes.contains("session_conflict")) "session_conflict"
    else if (codes.contains("legacy_takeover_unverified")) "legacy_takeover_unverified"
    else if (codes.contains("daemon_offline")) "daemon_offline"
    else if (codes.contains("window_closed")) "window_closed"
    else if (codes.contains("member_offline")) "member_offline" else ""
  pure val completionChecks = Set("completion_pending","completion_limited")
  pure val backgroundChecks = completionChecks.union(Set("startup"))

  pure val related = Set("conflictRecovery","conflictIncident","conflictLaunch","conflictRuntime")
  pure def bound(s: Facts, f: Signal): bool =
    f.generation == generation(s,f.id) and (f.id != 3 or s.relation == "room")
  pure def hasAgy(s: Facts): bool =
    s.c.enabled and (s.relation == "room" or s.relation == "" and s.c.mode == "foreground")
  pure def causes(s: Facts, a: Actor): Set[str] =
    s.signals.filter(f => f.id == a.id and bound(s,f)).map(f => canonical(f.kind))
  pure def paused(s: Facts): bool =
    s.relation != "" and s.signals.exists(f => f.id == 0 and bound(s,f) and
      f.kind == (if (s.relation == "room") "room_paused" else "pair_paused"))
  pure def pluginReachable(s: Facts, a: Actor): bool =
    a.host == "claude" and a.enabled and a.live != "dead" and a.session and a.exact and
      (owned(a) or a.window) and not(s.plugin.closed or paused(s))
  pure def pluginOpen(s: Facts, a: Actor): bool = pluginReachable(s,a) and not(s.plugin.busy)
  pure def pluginManual(s: Facts, a: Actor): bool =
    not(owned(a)) and (a.revision == "legacy" or s.plugin.needsUser or a.revision == "auto" and s.plugin.boundary >= 0 and
      s.plugin.clock-s.plugin.boundary >= quiet)

  pure def routeScope(s: Facts, a: Actor, phase: str): bool =
    owned(a) and (if (a.host == "codex") Set("room","pair").contains(s.relation) and
      Set("claiming","pending","degraded").contains(phase)
    else a.host == "agy" and s.relation == "room" and phase == "claiming")

  pure def completionRole(s: Facts, a: Actor): bool =
    s.relation == "pair" and Set("codex","claude").contains(a.host) and owned(a) and a.session and a.exact and a.live != "dead" and
      s.b.owner == "user" and s.b.window and s.b.session and s.b.live != "dead"
  pure def eligible(s: Facts, f: Signal, k: str, a: Actor): bool = {
    val codes = causes(s,a)
    val conflict = custodyCause(codes)
    val work = a.work != Set()
    and {
      catalog.keys().contains(k), bound(s,f),
      f.id != 0 or s.relation != "",
      f.id <= 0 or s.relation != "" or detached.contains(k),
      f.id <= 0 or a.enabled or Set("disabled","detached_permission_hold","takeover_wait").contains(k),
      k != "disabled" or not(a.enabled),
      k != "mod_stale" or pluginOpen(s,a) and (owned(a) or not(codes.contains("mod_action"))) and
        (s.plugin.blocked >= 0 or s.plugin.boundary >= 0 or a.revision == "legacy" and not(owned(a))),
      k != "mod_action" or pluginOpen(s,a) and not(owned(a)),

      not(profileFacts.contains(k)) or owned(a),
      k != "profile_unknown" or a.host != "agy",
      k != "AGY_PROFILE_UNKNOWN" or a.host == "agy",
      f.kind != "pauseProfile" or not(paused(s)),
      not(profileIssues.contains(k)) or not(codes.contains("queueProfile")),
      k != "profile_warning" or not(codes.contains("profile_failed")),
      k != "pair_paused" or s.relation == "pair",
      k != "room_paused" or s.relation == "room",
      k != "pair_lost" or s.relation == "",
      k != "startup" or routeScope(s,a,f.phase) and (a.host != "agy" or not(paused(s))),
      not(completionChecks.contains(k)) or completionRole(s,a),
      k != "completion_limited" or s.completionScoped,
      k != "completion_pending" or a.host == "codex" and not(s.completionScoped and codes.contains("completion_limited")),
      k != "member_offline" or and {
        s.relation != "", a.host != "agy", a.live != "alive",
        s.relation != "room" or a.host != "claude" or not(owned(a)) or a.work.contains("wake"),
      },
      not((custody.contains(k) or related.contains(f.kind)) and a.live == "dead" and not(work)),
      conflict == "" or not(custody.contains(k) or related.contains(f.kind)) or k == conflict,
      k != "agy_plugin_sync_pending" or hasAgy(s),
      k != "tier_notice" or (a.host == "codex" and f.since >= 0 and f.since <= s.now and s.now-f.since < quiet and
        not(codes.contains("profile_failed") or codes.intersect(profileWaits) != Set() or codes.contains("tierSettled"))),
      k != "expired" or currentExpiry(s,f),
    }
  }



  type Action = { instruction: str, command: str, target: int }
  pure val nothing = { instruction: "", command: "", target: 0 }
  pure def advice(step: str): Action = { instruction: step, command: "", target: 0 }
  pure def command(step: str, cmd: str, target: int): Action =
    { instruction: step, command: cmd, target: target }


  pure def nativeTargetBlocked(s: Facts, a: Actor): bool =
    a.host == "codex" and (a.mode == "app-server" and a.addressClaimed or
      s.signals.exists(f => f.id == a.id and bound(s,f) and routeInputs.contains(f.kind) and
        Set("claiming","pending").contains(f.phase)))
  pure def choose(s: Facts, a: Actor, step: str): Action = {
    val canType = a.interactive and a.window and a.live != "dead"

    val first = step == "launch" and a.host == "codex" and not(a.session) and s.relation == "pair" and
      s.signals.exists(f => f.id == a.id and bound(s,f) and f.kind == "creationAbsent")
    val canOpen = owned(a) and a.control and (a.exact and a.session or first) and a.enabled and s.relation != "" and
      not(nativeTargetBlocked(s,a))
      and causes(s,a).intersect(custody.union(Set("restart_profile_unverified","restart_incomplete","claude_context_hold"))) == Set()
      and not(paused(s))
    if (step == "") nothing
    else if (step == "resumePair") command(step,"nxbridge resume --member",s.a.id)
    else if (step == "resumeRoom") command(step,"nxbridge room resume --room",s.generation)
    else if (step == "enable") command(step,
      if (a.host == "codex") "nxbridge on codex --member" else if (a.host == "claude") "nxbridge on claude --member"
      else "nxbridge on agy --member",a.id)
    else if (step == "input" and canType and a.mode == "daemon" and a.session and a.exact)
      command("pickup","nxbridge pickup",a.id)
    else if (Set("session","approval").contains(step) and a.live == "dead" and a.session and a.exact and not(owned(a)) and
      Set("claude","codex").contains(a.host))
      command("resumeSession",if (a.host == "codex") "codex resume" else "claude --resume",a.id)
    else if (((step == "launch" and s.relation == "pair") or step == "approval") and canOpen and a.host != "agy")
      command("open",if (a.host == "claude") "nxbridge open claude --member" else "nxbridge open codex --member",a.id)
    else if (step == "reload" and canType and a.reload and a.host == "claude")
      command(step,"/reload-plugins",a.id)
    else if (step == "login" and a.exact and a.host == "codex") command(step,"codex login",a.id)
    else if (step == "login" and a.exact and a.host == "agy") command(step,"agy acp --login",a.id)
    else if (step == "login" and canType and a.exact and a.host == "claude") command(step,"/login",a.id)
    else if (step == "login") advice("checkAccount")
    else if (step == "reload") advice("checkPlugin")
    else if (Set("input","session","launch").contains(step)) advice("original")
    else if (Set("approval","firstPrompt","inbound","prompt","restartWindow").contains(step) and not(canType)) advice("original")
    else advice(step)
  }

  type Row = { id: int, code: str, also: Set[str], phase: str, owner: str, quiet: bool, rank: int, identity: str,
    zh: str, en: str, step: Action }
  pure val absent = { id: -99, code: "", also: Set(), phase: "", owner: "", quiet: true, rank: 1000, identity: "", zh: "", en: "", step: nothing }
  pure def classify(s: Facts, f: Signal): Row = {
    val k = canonical(f.kind)
    val a = subject(s,f.id)
    if (not(eligible(s,f,k,a))) absent
    else {
      val t = if (f.phase == "degraded") automatic(catalog.get(k).rank,
        "会话记录仍在核对，新消息照常投递。","Still checking native history. New messages can proceed.")
        else if (f.phase == "claiming") automatic(catalog.get(k).rank,
          "正在恢复连接，此成员的消息先排队。","Reconnecting. Messages queue for this member only.")

        else if (k == "codex_identity_conflict" and f.retrying) automatic(catalog.get(k).rank,
          "正在重新核对原会话，消息已保留。","Checking the original session. Messages are kept.")

        else if (k == "mod_stale" and pluginManual(s,a)) catalog.get("mod_action")
        else if (k == "mod_stale" and owned(a))
          automatic(catalog.get(k).rank,"后台插件仍是旧版。","The background plugin is out of date.")
        else catalog.get(k)
      val gate = if (t.policy == "timed" or t.policy == "expired") quiet else if (t.policy == "silence") 600000 else 0
      val owner = if (t.policy == "user") "user" else if (t.policy == "ai") "ai" else "auto"
      val label = if (f.id <= 0) "" else if (owned(a)) "backend" else "window"
      { id: f.id, code: k, also: Set(), phase: f.phase, owner: owner, rank: t.rank, identity: label,
        quiet: gate > 0 and (if (k == "mod_stale") not(owned(a)) or s.plugin.blocked < 0 or s.plugin.clock-s.plugin.blocked < gate
          else f.since < 0 or s.now-f.since < gate),
        zh: t.zh, en: t.en, step: choose(s,a,t.step) }
    }
  }


  pure def preferred(s: Facts, f: Signal): bool = {
    val k = canonical(f.kind)

    if (k == "expired") s.signals.forall(g => g.id != f.id or g.generation != f.generation or
      not(expiredSignals.contains(g.kind)) or not(currentExpiry(s,g)) or g.since >= f.since)
    else s.signals.forall(g => g.id != f.id or g.generation != f.generation or canonical(g.kind) != k or
      (g.kind != k and f.kind == k) or ((g.kind != k or f.kind == k) and g.since <= f.since))
  }
  pure def better(x: Row, y: Row): bool =
    if (x.quiet != y.quiet) not(x.quiet)
    else if (x.owner == "user" and y.owner != "user") true
    else if (y.owner == "user" and x.owner != "user") false
    else if (x.rank == y.rank) x.id < y.id else x.rank < y.rank
  pure def first(rows: Set[Row]): Row = rows.fold(absent,(r,x) => if (better(x,r)) x else r)

  pure val carrierCodes = custody.union(profileFacts).union(Set("needs_human","inbound_held","waiting_native_input"))
  pure def linkedCause(signals: Set[Signal], id: int, k: str): bool =
    signals.exists(f => f.id == id and related.contains(f.kind) and canonical(f.kind) == k)
  pure def groupCarrier(s: Facts, rows: Set[Row], sources: Set[Signal]): Set[Row] = {

    val linked = rows.filter(r => not(r.quiet) and (linkedCause(sources,r.id,r.code) or
      carrierCodes.contains(r.code) and subject(s,r.id).live == "dead" and subject(s,r.id).work != Set()))
    rows.exclude(linked).union(linked.map(r => {
      val group = linked.filter(q => q.id == r.id)
      val lead = first(group)
      { ...lead, also: group.exclude(Set(lead)).map(q => q.code) }
    }))
  }
  type Projection = { problems: Set[Row], shown: Set[Row], user: Row, info: Row }
  pure def project(s: Facts): Projection = {
    val sources = s.signals.filter(f => bound(s,f) and preferred(s,f))
    val allRows = groupCarrier(s,sources.map(f => classify(s,f)).exclude(Set(absent)),sources)

    val shown = allRows.filter(p => not(p.quiet))
    { problems: allRows, shown: shown, user: first(shown.filter(p => p.owner == "user")),
      info: first(shown.filter(p => p.owner != "user")) }
  }
  pure def top(p: Projection): Row = if (p.user != absent) p.user else p.info

  pure def barRows(p: Projection): Set[Row] =
    p.shown.filter(r => r.code != "takeover_wait" or not(p.shown.exists(d => d.id == r.id and d.code == "disabled")))
  pure def more(p: Projection): int = if (p.shown == Set()) 0 else barRows(p).size()-1




  pure val surfaces = Set("cli","room","global","doctor","mcp","model","healthIssues","modRead","statusBar","oldMod")
  pure val compressed = Set("modRead","statusBar","oldMod")
  type Wire = { projected: bool, value: Projection, legacy: Set[Row], fields: Set[Row], paired: bool,
    partnerApproval: bool, held: int, nativeForm: Row, compatible: Set[str] }
  pure val required = Set("self","partner","native_requests","integrationAction","integrationReloadOutcome","integrationIssues")
  pure def packet(s: Facts, p: Projection, fallback: Set[Row]): Wire = {



    val held = if (s.relation != "pair") -1 else if (
      s.signals.exists(f => f.id == 2 and f.kind == "activeApproval" and bound(s,f))) 1 else 0


    val partner = paired(s) and s.a.enabled and s.signals.exists(f => f.id == 1 and bound(s,f) and
      (f.kind == "partnerApproval" or s.a.host == "codex" and f.kind == "needs_human"))
    val local = if (s.forms.exists(f => awaitingUser(s,f))) classify(s,signal(s,2,"needs_human",s.now)) else absent
    val legacyFields = p.shown.filter(r =>
      (r.code == "needs_human" and r.id == 1 and partner) or
      (r.code == "inbound_held" and held > 0) or (paired(s) and Set("permission_change","tier_notice").contains(r.code)) or
      Set("claude_context_hold","mod_action","mod_failed","claude_auto_mode","class_mismatch","mod_stale").contains(r.code))
    { projected: true, value: p, legacy: fallback, fields: legacyFields, paired: paired(s),
      partnerApproval: partner, held: held, nativeForm: local, compatible: required }
  }


  pure def oldPriority(w: Wire, r: Row): int =
    if (w.partnerApproval and r.id == 1 and r.code == "needs_human") 1
    else if (w.held > 0 and r.code == "inbound_held") 2
    else if (r == w.nativeForm) 3
    else if (r == w.value.user) 4
    else if (r.code == "claude_context_hold" and r.id == 2) 5
    else if (Set("mod_action","mod_failed").contains(r.code)) 6
    else if (r.code == "claude_context_hold") 7
    else if (r.code == "claude_auto_mode") 8
    else if (r == w.value.info) 9
    else if (r.code == "class_mismatch") 10
    else if (r.code == "permission_change") 11
    else if (r.code == "tier_notice") 12 else 13
  pure def oldMod(w: Wire): Row = {
    val rows = w.fields.union(Set(w.nativeForm,w.value.user,w.value.info)).exclude(Set(absent))
    first(rows.filter(r => rows.forall(q => oldPriority(w,q) >= oldPriority(w,r))))
  }
  pure def render(w: Wire, surface: str): Set[Row] = {
    val p = w.value
    if (not(w.projected)) w.legacy.filter(r => not(r.quiet))
    else if (surface == "oldMod") Set(oldMod(w)).exclude(Set(absent))
    else if (compressed.contains(surface)) Set(top(p)).exclude(Set(absent))
    else p.shown
  }
  pure def per(p: Projection, id: int): str = first(p.shown.filter(r => r.id == id)).code


  pure def ordered(rows: Set[Row]): List[Row] = rows.fold([],(out,r) =>
    out.select(q => better(q,r)).append(r).concat(out.select(q => not(better(q,r)))))
  type Item = { id: int, code: str }
  pure def rowItem(r: Row): Item = { id: r.id, code: r.code }
  type Detail = { id: int, code: str, phase: str, owner: str, quiet: bool, step: str, command: str, target: int }
  pure def details(rows: Set[Row]): List[Detail] = ordered(rows).foldl([],(items,r) =>
    items.append({ id: r.id, code: r.code, phase: r.phase, owner: r.owner, quiet: r.quiet, step: r.step.instruction,
      command: r.step.command, target: r.step.target }))
  type View = { a: str, b: str, c: str, group: str, service: str,
    user: str, info: str, owner: str, step: str, target: int, more: int, problems: int, quiet: int,
    identity: str, relation: str, paired: bool, held: int, nativePending: bool, rows: List[Detail], muted: List[Detail],
    modRead: Item, oldMod: Item, statusBar: Item }
  pure def view(s: Facts): View = {
    val p = project(s)
    val r = top(p)
    val w = packet(s,p,Set())
    { a: per(p,1), b: per(p,2), c: per(p,3), group: per(p,0), service: per(p,-1),
      user: p.user.code, info: p.info.code, owner: r.owner, step: r.step.instruction,
      target: r.step.target, more: more(p), problems: p.problems.size(),
      quiet: p.problems.filter(x => x.quiet).size(), identity: r.identity, relation: s.relation,
      paired: w.paired, held: w.held, nativePending: w.nativeForm != absent,
      rows: details(render(w,"cli")), muted: details(p.problems.exclude(p.shown)),
      modRead: rowItem(first(render(w,"modRead"))),
      oldMod: rowItem(first(render(w,"oldMod"))), statusBar: rowItem(first(render(w,"statusBar"))) }
  }

  pure val groupCodes = Set("pair_paused","room_paused","formation")
  pure val globalCodes = Set("config_error","broker_upgrade_pending","upgrade_blocked",
    "agy_plugin_sync_pending","profile_warnings","history_recovery","retirements","runtime_duplicates")
  pure val claudeCodes = Set("inbound_held","class_mismatch","inbound_refused","sender_unknown",
    "mod_stale","mod_action","mod_failed","claude_auto_mode","mode_blocked","claude_context_hold",
    "replacement","replacement_blocked","expired")
  pure def lane(k: str): int =
    if (groupCodes.contains(k)) 0 else if (globalCodes.contains(k)) -1
    else if (claudeCodes.contains(k)) 2 else if (Set("agy_enrollment","AGY_PROFILE_UNKNOWN").contains(k)) 3 else 1
  pure val changes = Set("promote","detach","rejoin","background","takeover","dead","alive","noProof","noSession",
    "work","drain","lazy","wake","sleep","disable","enable","noReload","noControl","replace","done",
    "twoUsers","alias","unsupported","stale","unknown","legacy","clearA","clearB","clearGlobal","resolve",
    "offClaude","geminiAuth","profileGemini","approvalClaude","profileClaude","loginClaude","peerLogin",
    "disableAgy","enableAgy","agyWindow","verifyHolder","verifyClaude","verifyAgy","probe","foundDead",
    "foundWork","foundHolder","released",
    "newHooks","newExpired","arbitraryText","sameText","identityRetry","identityAction","recover","ping","noRole","role","resumeRoom",
    "noClaudeSession","claimAddress","releaseAddress","budgetRestored","noSelfReload","selfReload","idleProfile","resumePair",
    "binding","endpoint","queueProfile","clearProfile","tierSettled","creationAbsent","creationSubmitted")
  pure val turns = Map("cleanTurn" -> 1,"secondTurn" -> 2,"thirdTurn" -> 3,"dirtyTurn" -> 1)
  pure val pluginEvents = turns.keys().union(Set("modOffer","pluginBlocked","idlePlugin","pluginLoaded",
    "managedRestart","mailQueued","closeGate","openGate","modReport","pluginBusy","verifiedIdle"))
  pure val jumps = Map("ms" -> 1,"before" -> quiet-1,"five" -> quiet,"ten" -> 600000,"day" -> 86400000,
    "routeCeiling" -> 120000,"beforeVisible" -> 179999)
  pure val inputs = catalog.keys().union(aliases.keys())
  pure val cuts = Set("cut","restart","handoff","reboot")
  pure val routeEvents = routeInputs.union(completionInputs).union(Set("reserveRoute","beginRoute","degradeRoute",
    "finishRoute","agyClaiming","agyRecovered","completionVerified"))
  pure val events = changes.union(jumps.keys()).union(surfaces).union(inputs).union(cuts).union(formEvents).union(routeEvents).union(pluginEvents)


  pure def successor(a: Actor): Actor =
    { ...a, generation: a.generation+1, live: "unknown", work: Set(), foreground: false,
      exact: false, session: false, control: false, window: false, interactive: false, reload: false,
      revision: "unknown", addressClaimed: false }

  pure def verified(a: Actor): Actor =
    { ...a, exact: true, session: true, control: owned(a), window: not(owned(a)), interactive: not(owned(a)) }

  pure val connection = Set("member_offline","window_closed","daemon_offline")
  pure val transient = connection.union(Set("login","denied","turn_failed","network_retrying","provider_retry",
    "waiting_tool","silent","progress_unobserved","hooks_refresh_pending","mod_stale","mcp_cleanup","sender_unknown",
    "managed_recovery","hosting","held_unsent","context_changing","waiting_native_interaction",
    "runtime_incident","launch_pending","child_completion",
    "waiting_context","waiting_native_input","native_context_changed"))
  pure def clearRoute(s: Facts, id: int, removed: Set[str]): Facts =
    { ...s, signals: s.signals.filter(f => f.id != id or not(removed.contains(canonical(f.kind)))) }
  pure def observePlugin(s: Facts, e: str): Facts = {
    val m = s.plugin
    val a = s.b
    val stale = causes(s,a).contains("mod_stale")

    val canReload = stale and pluginReachable(s,a) and not(owned(a)) and a.revision == "auto"
    if (e == "pluginLoaded") { ...clearRoute(s,2,Set("mod_stale","mod_action","mod_failed")),
      b: { ...a, revision: "auto" }, plugin: resetPlugin(m) }
    else if (e == "closeGate" or e == "openGate") { ...s, plugin: { ...m, closed: e == "closeGate" } }
    else if (e == "modOffer" and canReload and m.offer < 0) { ...s, plugin: { ...m, offer: s.now } }
    else if (turns.keys().contains(e)) {
      val id = turns.get(e)
      val fresh = not(m.seen.contains(id))
      val ended = { ...m, busy: m.busy and (not(fresh) or e == "dirtyTurn"), seen: m.seen.union(Set(id)) }
      val clean = stale and pluginOpen({ ...s, plugin: ended },a) and not(owned(a)) and a.revision == "auto" and
        e != "dirtyTurn" and fresh and m.offer >= 0 and s.now > m.offer
      { ...s, plugin: { ...ended,
        boundary: if (clean and m.boundary < 0) m.clock else m.boundary } }
    }

    else if (e == "pluginBusy") { ...s, plugin: { ...m, busy: true } }

    else if (e == "verifiedIdle" and m.busy) { ...s, plugin: { ...m, busy: false,
      needsUser: m.blocked >= 0 and not(owned(a)) } }
    else if (stale and m.blocked < 0 and (e == "pluginBlocked" or e == "managedRestart" and owned(a)))
      { ...s, plugin: { ...m, blocked: m.clock, needsUser: not(owned(a) or m.busy) } }
    else if (e == "idlePlugin") { ...s, plugin: { ...m, blocked: -1, needsUser: false } }
    else s
  }
  pure def enable(s: Facts, value: bool): Facts = {
    val changed = if (s.a.enabled == value) s else clearRoute(s,1,transient)
    val updated = { ...changed, a: { ...s.a, enabled: value }, probe: if (s.a.enabled == value) s.probe else 0 }
    if (value) clearRoute(updated,1,Set("disabled")) else emit(updated,1,"disabled",s.now)
  }
  pure def takeOver(s: Facts): Facts = {

    val a = s.a
    val window = { ...a, foreground: true, window: true, interactive: true, control: false, addressClaimed: false,
      generation: a.generation+1, live: "alive" }
    val keep = clearRoute(s,1,transient.union(custody).union(backgroundChecks).union(Set("restart_incomplete"))).signals
      .filter(f => f.id != 1 or not(related.contains(f.kind)))
    { ...s, a: window, probe: 0, signals: keep.map(f =>
      if (f.id == 1 and bound(s,f)) { ...f, generation: window.generation } else f) }
  }



  pure def observeRoute(s: Facts, e: str): Facts = {
    val id = if (e == "agyClaiming" or e == "agyRecovered") 3 else 1
    val a = subject(s,id)
    val code = if (completionInputs.contains(e) or e == "completionVerified") "completion_pending" else "startup"
    val current = s.signals.filter(f => f.id == id and bound(s,f) and canonical(f.kind) == code)
    if (e == "completionVerified" and (a.host != "codex" or not(completionRole(s,a)))) s
    else if (e == "completionVerified") clearRoute({ ...s, completionScoped: true },id,Set(code))
    else if (Set("finishRoute","agyRecovered").contains(e)) clearRoute(s,id,Set(code))
    else if (current != Set()) { ...s, signals: s.signals.map(f =>
      if (not(current.contains(f))) f
      else if (e == "beginRoute" and f.phase == "claiming") { ...f, phase: "pending" }
      else if (e == "degradeRoute" and f.phase == "pending") { ...f, phase: "degraded" }
      else f) }
    else if (completionInputs.contains(e)) emit(s,id,e,if (completionRole(s,a)) s.now else -1)
    else if (e == "degradeRoute") s
    else {
      val phase = if (e == "reserveRoute" or e == "agyClaiming") "claiming" else "pending"
      val f = signal(s,id,if (routeInputs.contains(e)) e else "startup",s.now)
      if (routeScope(s,a,phase)) { ...s, signals: s.signals.union(Set({ ...f, phase: phase })) } else s
    }
  }


  pure def restart(s: Facts): Facts =
    { ...s, probe: 0, a: { ...s.a, addressClaimed: false }, signals: s.signals.map(f =>
      if (not(bound(s,f)) or subject(s,f.id).host != "codex") f
      else if (routeInputs.contains(f.kind)) { ...f, phase: "claiming", since: s.now }
      else if (completionInputs.contains(f.kind)) { ...f, since: if (completionRole(s,s.a)) s.now else -1 } else f) }
  pure def change(s: Facts, e: str): Facts = {
    val a = s.a
    val b = s.b
    if (surfaces.contains(e) or e == "ping") s
    else if (jumps.keys().contains(e)) {
      val delta = jumps.get(e)
      { ...s, now: s.now+delta, plugin: if (pluginOpen(s,b)) { ...s.plugin, clock: s.plugin.clock+delta } else s.plugin }
    }
    else if (pluginEvents.contains(e)) observePlugin(s,e)
    else if (formEvents.contains(e)) observeForms(s,e)
    else if (routeEvents.contains(e)) observeRoute(s,e)


    else if (e == "binding" or e == "endpoint") { ...s, completionScoped: false, signals: s.signals.map(f =>
      if (bound(s,f) and completionInputs.contains(f.kind)) { ...f, since: if (completionRole(s,a)) s.now else -1 }
      else f) }
    else if (e == "completion_limited") emit({ ...s, completionScoped: true },1,e,s.now)
    else if (e == "budgetRestored") clearRoute(s,1,Set("completion_limited"))
    else if (e == "resumeRoom" or e == "resumePair") omit(s,if (e == "resumeRoom") "room_paused" else "pair_paused")


    else if (e == "queueProfile") emit(s,1,e,s.now)
    else if (e == "clearProfile") clearRoute(s,1,profileFacts.union(Set("queueProfile","tierSettled")))
    else if (e == "tierSettled") emit(s,1,e,s.now)
    else if (profileWaits.contains(canonical(e))) {
      val id = lane(canonical(e))
      emit(clearRoute(s,id,profileFacts.exclude(Set(canonical(e)))),id,e,s.now)
    }
    else if (profileIssues.contains(e)) emit(clearRoute(s,1,profileWaits),1,e,s.now)
    else if (Set("role","noRole").contains(e) and s.relation == "pair" and b.owner == "user")
      { ...s, b: { ...b, window: e == "role" } }
    else if (e == "activeApproval" and s.relation != "pair" or e == "partnerApproval" and not(paired(s))) s
    else if (e == "released") omit(s,"activeApproval")
    else if (e == "member_offline" and a.live == "alive") s
    else if (inputs.contains(e)) emit(s,lane(canonical(e)),e,s.now)
    else if (cuts.contains(e)) restart(s)
    else if (Set("promote","detach","rejoin").contains(e)) {
      { ...s, generation: s.generation+1, relation: if (e == "detach") "" else "room",
        promoted: e == "promote" and paired(s), a: successor(a), b: successor(b), c: successor(s.c) }
    }
    else if (e == "probe") { ...s, probe: a.generation }
    else if (Set("foundDead","foundWork","foundHolder").contains(e) and s.probe != a.generation) s
    else if (e == "verifyHolder" or e == "foundHolder") { ...s, a: verified(a) }
    else if (e == "verifyClaude") { ...s, b: verified(b) }
    else if (e == "verifyAgy") { ...s, c: verified(s.c) }
    else if (e == "background") { ...s, a: { ...server, generation: a.generation+1 } }
    else if (e == "takeover" and owned(a) and a.enabled and not(nativeTargetBlocked(s,a))) takeOver(s)
    else if (e == "noControl") { ...s, a: { ...a, control: false }, probe: 0 }
    else if (e == "noProof") { ...s, a: { ...a, exact: false }, probe: 0 }
    else if (e == "creationAbsent" or e == "creationSubmitted") {
      val cleared = clearRoute(s,1,Set("creationAbsent","launch_failure"))
      val failed = emit({ ...cleared, a: { ...a, session: false, exact: false } },1,"launch_failure",s.now)
      if (e == "creationAbsent") emit(failed,1,e,s.now) else failed
    }
    else if (e == "noSession") { ...s, a: { ...a, session: false }, probe: 0 }
    else if (e == "noClaudeSession") { ...s, b: { ...b, session: false } }
    else if (Set("claimAddress","releaseAddress").contains(e) and a.mode == "app-server" and owned(a))
      { ...s, a: { ...a, addressClaimed: e == "claimAddress" } }
    else if (e == "dead" or e == "foundDead") { ...s, a: { ...a, live: "dead" } }
    else if (e == "alive") clearRoute({ ...s, a: { ...a, live: "alive" }, probe: 0 },1,connection)
    else if (e == "work" or e == "foundWork") {
      val wake = a.work == Set() and a.live == "dead"
      { ...s, a: { ...a, work: a.work.union(Set("reply")) }, signals: s.signals.map(f =>
        if (wake and f.id == 1 and f.kind == "member_offline") { ...f, since: s.now } else f) }
    }
    else if (e == "drain") { ...s, a: { ...a, work: Set() }, probe: 0 }
    else if (e == "lazy") { ...s, b: { ...native, generation: b.generation+1 } }
    else if (e == "wake") {

      val dirty = owned(b) and s.relation == "room" and not(b.work.contains("wake"))
      { ...s, b: { ...b, work: b.work.union(Set("wake")) },
        signals: s.signals.map(f => if (dirty and f.kind == "member_offline" and f.id == 2) { ...f, since: s.now } else f) }
    }
    else if (e == "sleep") { ...s, b: { ...b, work: Set() } }
    else if (Set("noReload","noSelfReload","selfReload").contains(e)) {
      val revision = if (e == "selfReload") "auto" else "legacy"
      { ...s, b: { ...b, reload: e != "noReload" and not(owned(b)), revision: revision },
        plugin: if (revision == b.revision) s.plugin else resetPlugin(s.plugin) }
    }
    else if (e == "idleProfile") clearRoute(s,1,Set("profile_pending"))
    else if (e == "disable" or e == "enable") enable(s,e == "enable")
    else if (e == "replace") { ...s, a: successor(a), promoted: false }
    else if (e == "twoUsers") emit(emit(s,1,"needs_human",s.now),2,"needs_human",s.now)
    else if (e == "alias") emit(emit(emit(s,1,"managedConflict",s.now),1,"hostingConflict",s.now),1,"window_closed",s.now)
    else if (e == "legacy") emit(emit(emit(s,1,"legacyRecovery",s.now),1,"legacyHosting",s.now),1,"window_closed",s.now)
    else if (e == "unsupported") emit(s,1,"untypedIssue",s.now)
    else if (e == "arbitraryText") emit(s,1,"busy_unanswered",s.now)
    else if (e == "sameText") emit(emit(s,1,"codex_identity_conflict",s.now),1,"identityIssues",s.now)
    else if (e == "identityRetry" or e == "identityAction") {
      val marked = emit(s,1,"codex_identity_conflict",s.now)
      { ...marked, signals: marked.signals.map(f =>
        if (f.kind == "codex_identity_conflict" and f.id == 1 and bound(s,f)) { ...f, retrying: e == "identityRetry" } else f) }
    }
    else if (e == "stale") emit(s,1,"hookNotices",s.now-86400000)
    else if (e == "unknown") emit(s,1,"hooks_refresh_pending",-1)
    else if (e == "newHooks") emit(omit(s,"hooks_refresh_pending"),1,"hooks_refresh_pending",s.now)
    else if (e == "newExpired") { ...s, signals: s.signals.union(Set(signal(s,2,"expired",s.now))) }
    else if (e == "offClaude") emit(s,2,"member_offline",s.now)
    else if (e == "approvalClaude") emit(s,2,"needs_human",s.now)
    else if (e == "loginClaude") emit(s,2,"login",s.now)
    else if (e == "profileClaude") emit(s,2,"profile_pending",s.now)
    else if (e == "peerLogin") emit(s,1,"login",s.now)
    else if (e == "geminiAuth") emit(s,3,"login",s.now)
    else if (e == "profileGemini") emit(clearRoute(s,3,profileWaits),3,"profile_warning",s.now)
    else if (e == "disableAgy" or e == "enableAgy") {
      val value = e == "enableAgy"
      val changed = if (value == s.c.enabled) s else clearRoute(s,3,transient)
      { ...changed, c: { ...s.c, enabled: value } }
    }
    else if (e == "agyWindow" and s.relation == "") { ...s, c: actor(3,"agy","foreground",false) }
    else if (e == "done") { ...s, signals: Set(), forms: Set() }
    else if (e == "resolve") { ...s, signals: s.signals.filter(f =>
      not(custody.contains(canonical(f.kind)) or related.contains(f.kind))) }
    else if (e == "recover") { ...s, signals: s.signals.filter(f => not(Set("login","denied").contains(f.kind))) }
    else if (e == "clearA") { ...s, signals: s.signals.filter(f => f.id != 1) }
    else if (e == "clearB") { ...s, signals: s.signals.filter(f => f.id != 2), forms: Set() }
    else if (e == "clearGlobal") { ...s, signals: s.signals.filter(f => f.id >= 0) }
    else s
  }
  pure def advance(s: Facts, e: str): Facts = {
    val updated = change(s,e)
    val result = if (updated.a.generation != s.a.generation) { ...updated, completionScoped: true } else updated
    val changed = if (result.b.generation != s.b.generation) { ...result, plugin: freshPlugin }
      else if (e == "clearB" or e == "done") { ...result, plugin: resetPlugin(s.plugin) }
      else result
    if (not(completionRole(s,s.a)) and completionRole(changed,changed.a))
      { ...changed, signals: changed.signals.map(f =>
        if (bound(changed,f) and completionInputs.contains(f.kind) and f.since < 0) { ...f, since: s.now } else f) }
    else changed
  }
  pure def via(s: Facts, path: List[str]): Facts = path.foldl(s,(b,e) => advance(b,e))
  var facts: Facts
  var state: View
  var event: str
  action init = all { facts' = initial, state' = view(initial), event' = "init" }
  action take(e: str): bool = {
    val b = advance(facts,e)
    all { events.contains(e), facts' = b, state' = view(b), event' = e }
  }
  action step = { nondet e = events.oneOf() take(e) }



  pure val allowed = Set("","nxbridge pickup","nxbridge resume --member","nxbridge room resume --room",
    "nxbridge on codex --member","nxbridge on claude --member","nxbridge on agy --member",
    "codex resume","claude --resume","nxbridge open claude --member","nxbridge open codex --member",
    "codex login","agy acp --login","/login","/reload-plugins")
  pure def legal(s: Facts, r: Row): bool = {
    val a = subject(s,r.id)
    val cmd = r.step.command
    val user = r.owner == "user"
    and {
      (r.step.instruction != "") == user,
      user implies not(r.quiet),
      allowed.contains(cmd), cmd != "" implies user,
      r.zh != "" and r.en != "" and r.zh != r.en and r.zh != r.code,
      s.signals.forall(f => r.zh != f.message and r.en != f.message),
      (r.id > 0 and (a.foreground or a.owner == "user")) implies r.identity == "window",
      (r.id > 0 and cmd != "") implies r.step.target == r.id,
      cmd == "nxbridge pickup" implies (a.mode == "daemon" and a.interactive and a.window and
        a.live != "dead" and a.exact and a.session),
      Set("codex resume","claude --resume").contains(cmd) implies
        (a.live == "dead" and a.session and a.exact and (a.owner == "user" or a.foreground)),
      Set("nxbridge open claude --member","nxbridge open codex --member").contains(cmd) implies
        (a.owner == "nxbridge" and not(a.foreground) and a.control and
          (a.session and a.exact or not(a.session) and r.code == "launch_failure" and s.relation == "pair" and
            a.host == "codex" and s.signals.exists(f => f.kind == "creationAbsent" and f.id == r.id and bound(s,f))) and
          a.enabled and a.mode != "daemon" and s.relation != "" and not(paused(s))),
      cmd == "nxbridge open codex --member" implies (a.host == "codex" and not(a.addressClaimed) and
        s.signals.forall(f => f.id != r.step.target or f.generation != a.generation or
          canonical(f.kind) != "startup" or f.phase == "degraded")),
      cmd == "nxbridge open claude --member" implies a.host == "claude",
      cmd == "/reload-plugins" implies (a.host == "claude" and a.interactive and a.window and a.reload and a.live != "dead"),
      r.code == "mod_stale" implies and {
        pluginOpen(s,a),
        user implies (not(owned(a)) and Set("reload","checkPlugin").contains(r.step.instruction) and
          (a.revision == "legacy" or s.plugin.blocked >= 0 and s.plugin.needsUser or
            s.plugin.boundary >= 0 and s.plugin.clock-s.plugin.boundary >= 300000)),
        not(user or r.quiet) implies (s.plugin.blocked >= 0 and s.plugin.clock-s.plugin.blocked >= 300000),
      },
      r.code == "disabled" implies not(a.enabled),
      profileFacts.contains(r.code) implies (owned(a) and r.identity == "backend"),
      r.also != Set() implies (not(r.quiet) and not(r.also.contains(r.code)) and
        r.also.union(Set(r.code)).forall(k => carrierCodes.contains(k) and a.live == "dead" and a.work != Set()
          or linkedCause(s.signals.filter(f => bound(s,f) and preferred(s,f)),r.id,k))),
      cmd == "/login" implies (a.host == "claude" and a.exact and a.window and a.interactive and a.live != "dead"),
      cmd == "codex login" implies (a.host == "codex" and a.exact),
      cmd == "agy acp --login" implies (a.host == "agy" and a.exact),
      r.code == "denied" implies (r.step.instruction == "account" and cmd == ""),
      r.code == "completion_pending" implies
        (s.relation == "pair" and a.host == "codex" and a.session and a.exact and s.b.session and s.b.window and
          r.identity == "backend" and r.phase == "completion_pending"),
      r.code == "startup" implies (r.owner == "auto" and r.identity == "backend" and
        (if (a.host == "agy") s.relation == "room" and r.phase == "claiming"
         else a.host == "codex" and Set("claiming","pending","degraded").contains(r.phase))),
      r.code == "member_offline" implies and {
        s.relation != "", a.host != "agy", a.live != "alive",
        (s.relation == "room" and a.host == "claude" and a.owner == "nxbridge" and not(a.foreground))
          implies a.work.contains("wake")
      },
    }
  }
  pure val poison = { ...absent, quiet: false, code: "raw", owner: "user", zh: "untranslated" }
  pure def safety(s: Facts): bool = {
    val p = project(s)
    val visible = p.problems.filter(r => not(r.quiet))
    val w = packet(s,p,Set(poison))
    val selected = top(p)
    val users = visible.filter(r => r.owner == "user")
    and {
      p.problems.forall(r => legal(s,r) and p.problems.forall(q => q == r or q.id != r.id or q.code != r.code)),
      p.shown == visible, p.shown.size() == p.shown.map(r => rowItem(r)).size(),
      (selected == absent) == (visible == Set()),
      (p.user != absent) == (users != Set()),
      users != Set() implies (users.contains(selected) and selected == p.user),
      selected != absent implies (barRows(p).contains(selected) and more(p)+1 == barRows(p).size()),
      w.compatible == required, w.fields.forall(r => r.code != "expired" and not(r.quiet)),
      (w.nativeForm != absent) == s.forms.exists(f => awaitingUser(s,f)),
      w.nativeForm != absent implies (w.nativeForm.id == 2 and w.nativeForm.owner == "user" and
        w.nativeForm.code == "needs_human" and legal(s,w.nativeForm)),
      surfaces.forall(surface => {
        val rows = render(w,surface)

        val local = surface == "oldMod" and w.nativeForm != absent
        and {
          rows.forall(r => (visible.contains(r) or local and r == w.nativeForm) and not(r.quiet) and r != poison),
          if (surface == "oldMod") rows.size() == (if (visible == Set() and not(local)) 0 else 1) and
            ((users != Set() or local) implies rows.forall(r => r.owner == "user"))
          else if (compressed.contains(surface)) rows == (if (selected == absent) Set() else Set(selected))
          else rows == p.shown,
          advance(s,surface) == s,
        }
      }),
    }
  }
  val invariant = safety(facts)
  pure def example(k: str, age: int): Facts = {
    val c = canonical(k)
    val target = lane(c)
    val relation = if (c == "pair_lost") ""
      else if (Set("pair_paused","inbound_held","needs_human").contains(c) or completionChecks.contains(c)) "pair" else "room"
    val a = if (backgroundChecks.contains(c) or profileFacts.contains(c)) server
      else if (c == "disabled") { ...codex, enabled: false } else codex
    val examplePlugin = if (c == "mod_stale") { ...freshPlugin, offer: base-age-1, boundary: base-age } else freshPlugin
    emit({ ...initial, relation: relation, a: a, plugin: examplePlugin },target,k,base-age)
  }
  pure val manual = Set("pair_paused","room_paused","needs_human","waiting_native_input","waiting_context",
    "native_context_changed","daemon_offline","pair_lost","login","denied","session_conflict",
    "legacy_takeover_unverified","restart_incomplete","claude_context_hold","mode_blocked",
    "inbound_held","inbound_refused","class_mismatch","codex_identity_conflict","config_error",
    "mod_action","hooks_trust_required","hooks_restart_required","completion_limited","restart_profile_unverified",
    "window_closed","disabled","permission_change","blocked_terminal_wake","continuation","runtime_duplicates",
    "launch_failure","replacement_blocked","runtime_blocked","upgrade_blocked","detached_permission_hold","takeover_wait")
  pure val gated = Set("waiting_native_interaction","context_changing","held_unsent","provider_retry",
    "network_retrying","waiting_tool","hooks_refresh_pending","mod_stale","member_offline","profile_pending","profile_unknown","AGY_PROFILE_UNKNOWN",
    "managed_recovery","hosting","claude_auto_mode","sender_unknown","runtime_incident","startup",
    "completion_pending","broker_upgrade_pending","agy_plugin_sync_pending","replacement","mcp_cleanup",
    "child_completion","formation","launch_pending","agy_enrollment")
  pure def policy(k: str): bool = {
    val fresh = project(example(k,0))
    val r = first(fresh.problems)
    val delayed = project(example(k,299999))
    val due = project(example(k,300000))
    and {
      r.code == k,
      manual.contains(k) implies (fresh.user == r and not(r.quiet)),
      gated.contains(k) implies and {
        r.quiet, delayed.shown == Set(),
        if (k == "mod_stale") due.user.code == k and due.info == absent
        else due.info.code == k and due.user == absent,
        project(example(k,base+1)).shown == Set(),
      },
      Set("silent","progress_unobserved").contains(k) implies
        (due.shown == Set() and project(example(k,599999)).shown == Set() and project(example(k,600000)).info.code == k),
      Set("tier_notice","turn_failed","mod_failed","profile_warning","ai_recovery",
        "profile_warnings","history_recovery","retirements").contains(k) implies
        (fresh.info == r and not(r.quiet)),
      profileIssues.contains(k) implies (delayed.info.code == k and due.info.code == k and
        project(example(k,86400000)).info.code == k),
      k == "tier_notice" implies (delayed.info.code == k and due.problems == Set()),
      k == "expired" implies (fresh.user == absent and delayed.shown == Set() and due.info.code == k and
        project(example(k,599999)).info.code == k and project(example(k,600000)).problems == Set()),
    }
  }
  pure def conflictLaw(k: str, life: str, work: Set[str]): bool = {
    val a = { ...codex, live: life, work: work }
    val s = via({ ...initial, a: a },[k,"member_offline","conflictRecovery","conflictIncident","day"])
    val p = project(s)
    val observed = advance(s,"doctor")
    val name = if (k == "legacy") "legacy_takeover_unverified" else "session_conflict"
    val login = project(advance(s,"peerLogin"))
    and {
      observed.a.work == work, observed.relation == "pair", observed.a.generation == a.generation,
      login.user.code == "login",
      if (life == "dead" and work == Set()) p.problems == Set()
      else (p.problems.size() == 1 and p.user.code == name and p.user.identity == "window"),
    }
  }
  pure val actors = Set(codex,{ ...codex, session: false },{ ...codex, exact: false },{ ...codex, live: "dead" },
    server,{ ...server, control: false },{ ...server, foreground: true },actor(1,"codex","embedded",false),
    { ...claude, id: 1 },{ ...claude, id: 1, interactive: false },{ ...claude, id: 1, reload: false },
    { ...native, id: 1 },actor(1,"claude","child",true),{ ...agy, id: 1 },actor(1,"agy","foreground",false))
  pure val mixed = via(initial,["promote","background","lazy","dead","work","legacy","hooks_refresh_pending","tier_notice",
    "geminiAuth","profile_pending","profileClaude","broker_upgrade_pending","room_paused","five"])
  pure val local = via(initial,["background","twoUsers","autoModeText","ownReloadText","activeApproval","partnerApproval",
    "tierNotice","permissionAdvisory","expired_question_notices","arbitraryText","unsupported"])
  pure val samples = Set(initial,mixed,local,advance(mixed,"drain"),advance(mixed,"recover"),
    via(initial,["rejoin","needs_human","approvalClaude","nativeRequest"]),
    via(initial,["promote","toolHere","nativeTool","nativeSubmitted","partnerApproval"]),
    via(mixed,["rejoin","stale","newHooks"]),via(initial,["alias","legacy","dead","day"]),
    via(initial,["detach","pair_lost","lostPairs","member_offline","day"]),
    via(initial,["promote","lazy","offClaude","day","wake","five"]),
    via(initial,["profile_warnings","runtime_duplicates","retirements","history_recovery","disabled"]),
    via(initial,["permissionChangeText","class_mismatch","sender_unknown","mod_action","noReload"]),
    via(initial,["background","needs_human","takeover","noControl","legacy","turn_failed"]),
    via(initial,["hooks_refresh_pending","hookNotices","reload","autoModeText","startupRoutes","before"]))
  run dictionaryTest = init.expect(catalog.keys().forall(k => policy(k)) and
    catalog.get("profile_warning").rank == catalog.get("profile_failed").rank and
    catalog.keys().exclude(Set("profile_failed")).map(k => catalog.get(k).rank).size()+1 == catalog.keys().size())
  run authorityTest = init.expect(inputs.forall(k => safety(example(k,0)) and safety(example(k,quiet))) and
    samples.forall(s => safety(s)))
  run duplicateTest = init.expect(aliases.keys().forall(k => {
    val a = canonical(k)
    val s = example(a,0)
    val b = emit(s,lane(a),k,base-86400000)
    and {
      project(s) == project(b),
      project(example(k,0)) == project(s),
      project(example(k,300000)) == project(example(a,300000)),
    }
  }))
  run commandTest = init.expect(actors.forall(a => Set("login","denied","waiting_native_input","needs_human",
    "launch_failure","mod_action","legacy_takeover_unverified").forall(k =>
      Set("pair","room").forall(rel => {
        val s = emit({ ...initial, relation: rel, a: { ...a, work: Set("held") } },1,k,base)
        val r = project(s).user
        val held = emit(s,0,if (rel == "pair") "pair_paused" else "room_paused",base)
        val after = project(held).problems.fold(absent,(picked,q) => if (q.id == 1) q else picked)
        if (k == "mod_action") {
          val applicable = a.host == "claude" and a.owner == "user" and a.live != "dead" and a.window and a.session and a.exact
          after == absent and (if (applicable) r != absent and legal(s,r) else r == absent)
        }
        else r != absent and legal(s,r) and legal(held,after)
      }))))
  run authorityMixTest = init.expect(samples.forall(s => Set("recover","geminiAuth","class_mismatch","ai_recovery",
    "disable","sameText","newHooks","profileGemini","tier_notice","legacy","dead","work","drain","promote","detach",
    "replace","clearA","clearGlobal","five","day").forall(e => safety(advance(s,e)))))
  run custodyTest = init.expect(Set("alias","legacy").forall(k => Set("dead","alive","unknown").forall(life =>
    works.map(w => Set(w)).union(Set(Set())).forall(work => conflictLaw(k,life,work)))))
  run conflictOriginTest = init.expect(Set("alias","legacy").forall(k => {
    val linked = via(initial,[k,"conflictLaunch","conflictRuntime","conflictRecovery","conflictIncident","day"])
    val separate = via(linked,["launch_failure","runtime_blocked","managed_recovery","runtime_incident","five"])
    val independent = Set("launch_failure","runtime_blocked","managed_recovery","runtime_incident")
    and {
      project(linked).shown.size() == 1, project(advance(linked,"resolve")).shown == Set(),
      project(separate).shown.size() == 5,
      Set("resolve","dead").forall(e => project(advance(separate,e)).shown.map(r => r.code) == independent),
      safety(separate),
    }
  }))
  run newHolderTest = init.expect(Set("replace","rejoin","promote").forall(e => {
    val before = via(initial,["dead","work","probe"])
    val held = via(before,[e,"foundDead","foundHolder","foundWork","legacy"])
    val active = advance(held,"work")
    val proven = via(active,["probe","foundDead","foundHolder"])
    val backend = via(initial,["background","probe",e,"foundHolder","needs_human"])
    and {
      held.a.live == "unknown", held.a.work == Set(), not(held.a.session or held.a.exact or held.a.control),
      view(held).user == "legacy_takeover_unverified", view(active).step == "original",
      view(advance(active,"dead")).step == "original", view(proven).step == "resumeSession",
      view(advance(proven,"drain")).user == "", view(backend).step == "original",
      view(advance(backend,"verifyHolder")).step == "open", safety(proven), safety(backend),
    }
  }))
  run groupedCarrierTest = init.expect({
    val dead = via(initial,["background","takeover","dead","work","window_closed","member_offline","five"])
    val lost = via(dead,["daemon_offline","conflictIncident","day"])
    val pending = via(lost,["needs_human","profile_pending","before"])
    val due = advance(pending,"ms")
    and {
      view(dead).problems == 1, view(dead).user == "window_closed",
      view(lost).problems == 1, view(lost).user == "daemon_offline",
      project(pending).user.also == Set("daemon_offline"), view(pending).quiet == 0,
      project(due).user.also == Set("daemon_offline"), causes(due,due.a).contains("profile_pending"),
      view(due).more == 0, view(due).step == "resumeSession", view(advance(due,"noProof")).step == "original",
      view(advance(due,"login")).more == 1, view(advance(due,"approvalClaude")).more == 1,
      related.forall(k => view(via(initial,[k,"dead","day"])).problems == 0),
      Set(dead,lost,pending,due).forall(s => safety(s)),
    }
  })
  run relatedCarrierTest = init.expect(Set("alive","dead","ping").forall(e => {
    val pair = via(initial,[e,"work","conflictLaunch","conflictRuntime"])
    val due = via(pair,["conflictRecovery","conflictIncident","five"])
    val separate = via(due,["launch_failure","runtime_blocked"])
    and {
      view(pair).more == 0, project(pair).user.also == Set("runtime_blocked"),
      view(due).problems == 1, project(due).user.also == Set("runtime_blocked","managed_recovery","runtime_incident"),
      project(separate).shown.map(r => r.code) == Set("launch_failure","runtime_blocked","managed_recovery"),
      project(advance(separate,"resolve")).shown.map(r => r.code) == Set("launch_failure","runtime_blocked"),
      view(advance(due,"alias")).user == "session_conflict",
      Set(pair,due,separate).forall(s => safety(s)),
    }
  }))
  run pluginCapabilityTest = init.expect(Set("mod_stale","reload","ownReloadText").forall(k => {
    val old = via(initial,["noSelfReload",k])
    val disabled = via(initial,["noReload",k,"five"])
    val idle = via(initial,["background",k,"profile_pending","idleProfile","idlePlugin","day"])
    val blocked = via(idle,[k,"pluginBlocked","profile_pending","before"])
    val ownedMod = via(initial,["lazy",k,"managedRestart","five"])
    and {
      view(old).user == "mod_stale", view(old).rows[0].command == "/reload-plugins",
      view(disabled).step == "checkPlugin", view(disabled).rows[0].command == "",
      view(advance(old,"mod_action")).problems == 1, view(advance(old,"idlePlugin")).user == "mod_stale",
      view(ownedMod).owner == "auto", view(ownedMod).step == "",
      view(via(initial,[k,"managedRestart","mailQueued","day"])).problems == 0,
      view(via(initial,["lazy",k,"modOffer","ms","cleanTurn","day"])).problems == 0,
      view(via(initial,[k,"day","modReport","mailQueued"])).problems == 0,
      view(idle).problems == 0, view(blocked).quiet == 1, view(blocked).step == "reload",
      view(advance(blocked,"ms")).more == 1,
      view(via(blocked,["idlePlugin","five"])).b == "", view(via(old,["noRole","five"])).b == "",
      view(via(old,["modReport","verifyClaude"])).step == "reload",
      view(via(disabled,["verifyClaude","modReport"])).step == "checkPlugin",
      view(via(initial,["rejoin","verifyClaude",k,"day","modReport"])).problems == 0,
      Set(old,disabled,idle,blocked,ownedMod).forall(s => safety(s)),
    }
  }))
  run pluginWindowTest = init.expect({
    val busy = via(initial,["mod_stale","modOffer","ms","pluginBusy"])
    val legacy = advance(busy,"noSelfReload")
    val loaded = via(busy,["pluginLoaded","mod_stale","pluginBlocked"])
    val aborted = via(busy,["dirtyTurn","verifiedIdle","day"])
    and {
      Set(legacy,loaded,via(legacy,["clearB","mod_stale"]),via(legacy,["done","mod_stale"]),
        via(busy,["pluginBlocked","mod_action"])).forall(s =>
          s.plugin.busy and view(s).problems == 0 and view(advance(s,"dirtyTurn")).problems == 0 and
          view(via(s,["dirtyTurn","verifiedIdle"])).step == "reload"),
      view(aborted).problems == 0, aborted.plugin.boundary == -1,
      view(via(legacy,["pluginLoaded","verifiedIdle","mod_stale","day"])).problems == 0,
    }
  })
  run pauseScopeTest = init.expect(Set("pair","room").forall(rel => {
    val active = via({ ...initial, relation: rel },["background","needs_human"])
    val stale = advance(active,if (rel == "pair") "room_paused" else "pair_paused")
    val current = advance(stale,if (rel == "pair") "pair_paused" else "room_paused")
    val hidden = advance(active,"disable")
    and {
      view(stale) == view(active), view(stale).step == "open", view(current).step == "original",
      not(paused(via(current,["detach","pair_paused"]))), view(advance(active,"disabled")) == view(active),
      not(packet(hidden,project(hidden),Set()).partnerApproval), Set(stale,current,hidden).forall(s => safety(s)),
    }
  }))
  run pausedPluginTest = init.expect(Set("pair","room").forall(rel => {
    val stop = if (rel == "pair") "pair_paused" else "room_paused"
    val resume = if (rel == "pair") "resumePair" else "resumeRoom"
    val blocked = via({ ...initial, relation: rel, a: server },["mod_stale","modOffer","ms","cleanTurn","pauseProfile","before"])
    val held = via(blocked,[stop,"day","reload","status"])
    val restored = advance(held,resume)
    val manualOnly = advance(held,"noSelfReload")
    and {
      view(blocked).quiet == 2, view(held).problems == 1, view(held).oldMod.code == stop,
      view(held).info == "", view(restored).quiet == 1, view(restored).info == "profile_pending",
      view(advance(restored,"ms")).user == "mod_stale",
      view(advance(restored,"five")).more == 1, view(manualOnly).b == "",
      view(advance(manualOnly,resume)).rows[0].command == "/reload-plugins",
      Set(held,restored,manualOnly).forall(s => safety(s)),
    }
  }))
  run cleanBoundaryTest = init.expect({
    val stale = via(initial,["mod_stale","day","mailQueued"])
    val offered = advance(stale,"modOffer")
    val starts = Set(via(stale,["cleanTurn","modOffer"]),advance(offered,"cleanTurn"),
      via(offered,["ms","dirtyTurn"]),via(offered,["ms","closeGate","cleanTurn","openGate"]),
      via(offered,["ms","pair_paused","cleanTurn","resumePair"]))
    val armed = via(offered,["ms","cleanTurn","before"])
    val due = advance(armed,"ms")
    and {
      starts.forall(s => {
        val repeated = via(s,["day","cleanTurn","day"])
        view(repeated).problems == 0 and repeated.plugin.boundary == -1 and
          view(via(repeated,["secondTurn","five"])).step == "reload"
      }),
      view(armed).quiet == 1, view(due).rows[0].command == "/reload-plugins",
      Set("modOffer","cleanTurn","secondTurn","modReport","mailQueued","restart","handoff").forall(e =>
        view(via(armed,[e,"ms"])) == view(due)),
      view(via(armed,["closeGate","day","openGate"])) == view(armed),
      view(via(due,["closeGate","day"])).problems == 0,
      view(via(due,["pluginLoaded","mod_stale","modOffer","ms","cleanTurn","day"])).problems == 0,
      view(via(armed,["pluginLoaded","ms"])).problems == 0, Set(stale,offered,armed,due).forall(s => safety(s)),
    }
  })
  run routeTest = init.expect(Set("provider_retry","waiting_tool","network_retrying","silent","held_unsent",
    "waiting_native_interaction","context_changing").forall(k => {
    val waiting = via(initial,["background",k,"needs_human","broker_upgrade_pending","ten"])
    val transfer = advance(waiting,"takeover")
    val reopened = via(waiting,["disable",k,"enable"])
    and {
      project(waiting).shown.size() == 3,
      Set(transfer,reopened).forall(s => {
        val again = advance(s,k)
        val due = if (k == "silent") "ten" else "five"
        and {
          project(s).shown.map(r => r.code) == Set("needs_human","broker_upgrade_pending"),
          view(again).quiet == 1 and view(advance(again,due)).more == 2,
          safety(again),
        }
      }),
      view(via(waiting,["enable","cut"])).more == 2,
    }
  }))
  run routeSwitchTest = init.expect(Set("pair","room").forall(rel => {
    val needing = via({ ...initial, relation: rel },["background","needs_human"])
    val claim = advance(needing,"reserveRoute")
    val checking = advance(claim,"beginRoute")
    val address = via(checking,["claimAddress","disable","finishRoute","enable"])
    val late = via(claim,["before","disable","beginRoute","enable"])
    val degraded = via(checking,["disable","routeCeiling","degradeRoute","enable","beforeVisible","ms"])
    val cleared = via(checking,["disable","finishRoute","enable"])
    val fresh = via(address,["replace","verifyHolder","needs_human"])
    and {
      view(advance(checking,"disable")).problems == 1, view(late).quiet == 1,
      view(advance(late,"ms")).rows[1].phase == "pending", view(degraded).rows[1].phase == "degraded",
      view(via(degraded,["disable","enable"])) == view(degraded),
      Set(claim,checking,address,late).forall(s =>
        view(via(s,["disable","enable"])) == view(s) and advance(s,"takeover") == s and
        view(s).step == "original" and view(s).rows[0].command == "" and safety(s)),
      routeInputs.forall(k => view(via(needing,["disable",k,"enable"])) == view(checking)),
      Set(degraded,cleared,fresh,advance(address,"releaseAddress")).forall(s =>
        view(s).step == "open" and safety(s)),
      view(via(cleared,["reserveRoute","before"])).quiet == 1,
      project(via(degraded,["takeover","startupRoutes","completionRoute","five"])).shown.map(r => r.code) == Set("needs_human"),
    }
  }))
  run guardSwitchTest = init.expect(completionInputs.forall(k => {
    val waiting = via(initial,["background",k,"before","disable","enable"])
    val due = advance(waiting,"ms")
    val hidden = via(due,["noRole","disable","completionVerified","enable"])
    val noEligibleRole = via(due,["noRole","restart","five","role","before"])
    val limited = via(due,["completion_limited","disable","enable"])
    val both = via(due,["reserveRoute","claimAddress","disable","enable"])
    and {
      view(waiting).quiet == 1, view(due).info == "completion_pending",
      view(hidden).problems == 0, view(advance(hidden,"role")) == view(due),
      view(noEligibleRole).quiet == 1, view(advance(noEligibleRole,"ms")).info == "completion_pending",
      view(via(due,["disable","completionVerified","enable"])).problems == 0,
      view(limited).problems == 1, view(limited).user == "completion_limited",
      view(advance(limited,"budgetRestored")) == view(due),
      view(via(limited,["completionVerified","budgetRestored"])).problems == 0,
      view(advance(due,"needs_human")).step == "open",
      view(advance(both,"completionVerified")).quiet == 1, view(advance(both,"finishRoute")) == view(due),
      view(via(both,["replace","verifyHolder","needs_human"])) == view(via(initial,["background","needs_human"])),
      view(advance(limited,"takeover")).problems == 0, Set(due,hidden,limited,both).forall(s => safety(s)),
    }
  }))
  run completionScopeTest = init.expect(Set("binding","endpoint").forall(e => {
    val active = via(initial,["background","completionRoute","reserveRoute","five","completion_limited"])
    val changed = via(active,[e,"before"])
    val due = advance(changed,"ms")
    val hidden = via(due,["noRole",e,"completionVerified","day","role"])
    and {
      view(active).user == "completion_limited", view(changed).quiet == 1,
      view(changed).info == "startup", view(changed).user == "", view(due).more == 1,
      view(hidden).quiet == 1, view(advance(hidden,"five")).more == 1,
      view(advance(due,"completionVerified")).user == "completion_limited",
      view(via(due,["budgetRestored","completionVerified"])).info == "startup",
      view(advance(due,"needs_human")).step == "original",
    }
  }))
  run takeoverTest = init.expect(works.forall(work => {
    val source = { ...initial, a: { ...server, work: Set(work) } }
    val blocked = via(source,["restart_incomplete","disable","enable"])
    val pending = emit(advance(blocked,"needs_human"),2,"conflictIncident",base-quiet)
    val window = advance(pending,"takeover")
    val closed = via(window,["clearA","dead","legacy"])
    and {
      view(blocked).user == "restart_incomplete", view(pending).a == "needs_human",
      window.a.work == Set(work), window.a.foreground,
      project(window).shown.map(r => r.code) == Set("needs_human","runtime_incident"),
      view(window).identity == "window", view(window).step == "approval",
      view(closed).a == "legacy_takeover_unverified", view(advance(closed,"drain")).a == "",
      safety(window), safety(closed),
    }
  }))
  run restartTest = init.expect(cuts.forall(c => {
    val source = via(initial,["background","startup","startupRoutes","completion_pending","provider_retry",
      "profile_pending","five","probe"])
    val fresh = advance(source,c)
    val delayed = advance(fresh,"before")
    val due = advance(delayed,"ms")
    val unverified = via(initial,["replace","probe",c,"foundHolder","foundWork","foundDead","legacy"])
    val silent = via(initial,["dead","drain","legacy",c])
    and {
      view(source).quiet == 0, view(source).problems == 4,
      Set(fresh,delayed).forall(s => view(s).quiet == 2 and
        project(s).shown.map(r => r.code) == Set("provider_retry","profile_pending")),
      view(due).quiet == 0, view(due).problems == 4,
      Set("foundDead","foundHolder","foundWork").forall(e => advance(fresh,e) == fresh),
      view(unverified).user == "legacy_takeover_unverified", not(unverified.a.exact or unverified.a.session),
      unverified.a.live == "unknown", unverified.a.work == Set(), view(silent).problems == 0,
      view(via(unverified,["probe","foundDead"])).problems == 0,
      Set("startup","startupRoutes","completion_pending").forall(k => {
        val cut = via(initial,["background",k,"day",c,k,"before"])
        view(cut).quiet == 1 and view(advance(cut,"ms")).info == canonical(k)
      }),
    }
  }))
  run startupHostTest = init.expect(routeInputs.union(completionInputs).forall(k =>
    actors.forall(a => Set("pair","room","").forall(rel => {
      val s = via({ ...initial, relation: rel, a: a },[k,"restart","five"])
      val expected = a.host == "codex" and a.owner == "nxbridge" and not(a.foreground) and
        (rel == "pair" or rel == "room" and routeInputs.contains(k))
      (view(s).info == canonical(k)) == expected
    }))))
  run handoffRouteTest = init.expect(Set("pair","room").forall(rel => {
    val source = advance({ ...initial, relation: rel },"background")
    val reserved = advance(source,"reserveRoute")
    val checking = advance(reserved,"beginRoute")
    val before = via(checking,["routeCeiling","degradeRoute","beforeVisible"])
    val retry = via(before,["ms","startupRoutes","ping","startup"])
    val verified = advance(retry,"finishRoute")
    and {
      view(reserved).muted[0].phase == "claiming", advance(reserved,"degradeRoute") == reserved,
      view(checking).muted[0].phase == "pending", view(before).muted[0].phase == "degraded",
      view(retry).info == "startup", view(retry).rows[0].phase == "degraded", view(retry).problems == 1,
      view(verified).problems == 0, advance(verified,"degradeRoute") == verified,
      Set("replace","rejoin","takeover","detach","disable").forall(e => view(advance(retry,e)).info == ""),
      Set(reserved,checking,before,retry,verified).forall(s => safety(s) and advance(s,"ping") == s),
    }
  }))
  run independentChecksTest = init.expect({
    val check = via(initial,["background","completionRoute","before","completion_pending","ms"])
    val missing = via(check,["noRole","completionVerified"])
    val both = via(missing,["role","reserveRoute","five","beginRoute"])
    and {
      view(check).info == "completion_pending", view(check).problems == 1,
      view(missing).problems == 0, view(advance(missing,"role")).info == "completion_pending",
      view(both).rows.length() == 2, view(both).rows[0].phase == "pending", view(both).rows[1].phase == "completion_pending",
      view(advance(both,"completionVerified")).info == "startup",
      view(advance(both,"finishRoute")).info == "completion_pending",
      view(via(both,["completionVerified","finishRoute"])).problems == 0,
      Set(check,missing,both).forall(s => safety(s)),
    }
  })
  run completionSessionTest = init.expect(completionInputs.forall(k => {
    val started = via(initial,["background",k])
    val restore = Map("noSession" -> "verifyHolder","noProof" -> "verifyHolder","dead" -> "alive",
      "noRole" -> "role","noClaudeSession" -> "verifyClaude")
    restore.keys().forall(e => {
      val missing = via(started,[e,"five","ping"])
      val resumed = via(missing,["completionVerified",restore.get(e)])
      val replaced = via(missing,["replace",restore.get(e),"verifyHolder"])
      and {
        view(missing).problems == 0, advance(missing,"completionVerified") == missing,
        view(resumed).info == "completion_pending", view(advance(resumed,"completionVerified")).problems == 0,
        view(replaced).problems == 0, Set(missing,resumed,replaced).forall(s => safety(s)),
      }
    })
  }))

  run disabledLeaseTest = init.expect({
    val held = via(initial,["background","takeover_wait","disable","restart"])
    val active = advance(held,"enable")
    and {
      project(held).shown.map(r => r.code) == Set("disabled","takeover_wait"),
      view(held).statusBar.code == "disabled", view(active).user == "takeover_wait",
      view(advance(held,"detach")).problems == 0, safety(held), safety(active),
    }
  })
  run disabledLeaseReplayTest = init.then(take("background")).then(take("takeover_wait"))
    .then(take("disable")).then(take("restart"))
    .expect(state.problems == 2 and state.user == "disabled" and state.more == 0)
    .then(take("enable")).expect(state.user == "takeover_wait" and state.problems == 1)
    .then(take("detach")).expect(state.problems == 0)
  run firstLaunchReplayTest = init.then(take("background")).then(take("creationAbsent"))
    .expect(state.step == "open" and state.problems == 1)
    .then(take("pair_paused")).expect(state.rows[1].command == "")
    .then(take("resumePair")).then(take("restart")).expect(state.step == "open")
    .then(take("creationSubmitted")).expect(state.step == "original")
    .then(take("creationAbsent")).then(take("noControl")).expect(state.step == "original")
    .then(take("replace")).expect(state.problems == 0)
  run openRouteTest = init.expect(Set("pair","room").forall(rel => {
    val source = advance({ ...initial, relation: rel },"background")
    val cases = if (rel == "pair") Set("needs_human","launch_failure") else Set("needs_human")
    cases.forall(k => {
      val pending = advance(source,k)
      val reserved = advance(pending,"reserveRoute")
      val visible = advance(reserved,"five")
      val checking = advance(reserved,"beginRoute")
      val degraded = via(checking,["routeCeiling","degradeRoute"])
      val address = advance(checking,"claimAddress")
      val independent = advance(pending,"completion_pending")
      val cleared = advance(checking,"finishRoute")
      val replacement = via(address,["replace","verifyHolder",k])
      and {
        view(reserved).quiet == 1, view(visible).more == 1,
        Set(reserved,visible,checking,advance(visible,"beginRoute"),advance(address,"finishRoute"),
          advance(address,"degradeRoute"),advance(pending,"claimAddress"),advance(address,"releaseAddress")).forall(s =>
            view(s).user == k and view(s).owner == "user" and view(s).step == "original" and
              view(s).rows[0].command == "" and safety(s)),
        Set(pending,independent,degraded,advance(degraded,"five"),cleared,replacement,
          via(address,["finishRoute","releaseAddress"]),advance(pending,"agyClaiming")).forall(s =>
            view(s).step == "open" and view(s).rows[0].command == "nxbridge open codex --member" and
              view(s).target == 1 and safety(s)),
      }
    })
  }))
  run unrelatedOpenTest = init.expect({
    val room = via(initial,["promote","background","lazy","approvalClaude","reserveRoute","claimAddress"])
    val codexOnly = via(initial,["promote","background","needs_human","agyClaiming","five"])
    and {
      view(room).user == "needs_human", view(room).target == 2,
      view(room).rows[0].command == "nxbridge open claude --member",
      view(codexOnly).target == 1, view(codexOnly).step == "open", view(codexOnly).c == "startup",
      safety(room), safety(codexOnly),
    }
  })
  run agyClaimTest = init.expect(cuts.forall(c => {
    val both = via(initial,["promote","background","reserveRoute","agyClaiming","before"])
    val fresh = via(both,[c,"ms","ping"])
    val recovered = advance(fresh,"agyRecovered")
    and {
      view(both).quiet == 2, view(fresh).quiet == 1, view(fresh).c == "startup",
      view(fresh).rows[0].phase == "claiming", view(fresh).a == "", view(advance(fresh,"five")).more == 1,
      view(advance(fresh,"finishRoute")).c == "startup", view(recovered).c == "", view(recovered).quiet == 1,
      Set("disableAgy","room_paused","rejoin","detach").forall(e => view(advance(fresh,e)).c == ""),
      view(via(fresh,["room_paused","resumeRoom"])).c == "startup",
      view(via(both,["geminiAuth","disableAgy","ms","enableAgy"])).c == "startup",
      view(via(both,["disableAgy","agyRecovered","day","enableAgy"])).c == "",
      view(via(initial,["promote","room_paused","agyClaiming","five","resumeRoom"])).c == "startup",
      view(via(initial,["promote","disableAgy","agyClaiming","five","enableAgy"])).c == "startup",
      view(via(initial,["agyClaiming","five"])).problems == 0,
      Set(both,fresh,recovered).forall(s => safety(s)),
    }
  }))
  run recoveryClockTest = init.expect({
    val closed = via(initial,["member_offline","day","alive","member_offline","dead","work"])
    val fresh = via(closed,["member_offline","before","work"])
    and {
      view(closed).problems == 0, view(fresh).quiet == 1,
      view(advance(fresh,"ms")).info == "member_offline",
      view(via(fresh,["day","drain","work"])).quiet == 1,
      view(via(fresh,["day","alive"])).problems == 0,
    }
  })
  run connectivityTest = init.expect(actors.forall(a => Set("room","pair","").forall(rel =>
    Set("alive","dead","unknown").forall(life => Set(Set(),Set("wake"),Set("reply")).forall(work => {
      val s = { ...initial, a: { ...a, live: life, work: work }, relation: rel }
      val p = project(emit(s,1,"member_offline",base-quiet))
      val lazy = a.host == "claude" and a.owner == "nxbridge" and not(a.foreground) and rel == "room"
      val need = rel != "" and a.host != "agy" and life != "alive" and
        (life != "dead" or work != Set()) and (not(lazy) or work.contains("wake"))
      (p.info.code == "member_offline") == need
    })))))
  run dominanceTest = init.expect(manual.forall(k => {
    val s = example(k,0)
    val m = emit(emit(emit(s,1,"ai_recovery",base),1,"tier_notice",base),-1,"profile_warnings",base)
    val p = project(m)
    and { top(p).code == k, top(p).owner == "user", p.shown.contains(top(p)), safety(m) }
  }))
  run scopeTest = init.expect(Set("detach","promote","rejoin").forall(e => {
    val s = via(initial,["broker_upgrade_pending","agy_plugin_sync_pending","before",e,"broker_upgrade_pending","ms"])
    val agyWindow = advance(s,"agyWindow")
    and {
      view(s).service == "broker_upgrade_pending", view(s).quiet == 0,
      view(s).more == (if (e == "detach") 0 else 1),
      view(agyWindow).more == 1, view(advance(agyWindow,"disableAgy")).more == 0,
      view(via(agyWindow,["disableAgy","enableAgy"])).more == 1,
      Set(2,3).forall(target => project(emit(s,target,"tier_notice",base)) == project(s)),
    }
  }))
  run independentTest = init.expect({
    val many = via(initial,["config_error","runtime_duplicates","login","needs_human","partnerApproval"])
    val p = project(many)
    val w = packet(many,p,Set(poison))
    and {
      safety(many), more(p) == 3, p.shown.size() == 4,
      surfaces.exclude(compressed).forall(surface => render(w,surface).map(r => r.code) ==
        Set("config_error","runtime_duplicates","login","needs_human")),
      view(many).rows.length() == 4,
    }
  })
  run repeatedResultTest = init.expect(expiredSignals.forall(firstKind => expiredSignals.forall(nextKind => {
    val old = via(initial,[firstKind,"before",nextKind,"ms"])
    val overlap = via(old,["newExpired","before"])
    val after = advance(overlap,"ms")
    val fresh = via(old,["five",nextKind,"before"])
    val profile = via(initial,["background","profile_failed","before","profile_failed","ms"])
    and {
      view(old).info == "expired", view(overlap).info == "expired", view(overlap).problems == 1,
      view(after).info == "expired", view(advance(after,"five")).problems == 0,
      view(fresh).quiet == 1, view(advance(fresh,"ms")).info == "expired",
      view(profile).info == "profile_failed", advance(profile,"profile_failed") == profile,
      Set(old,overlap,after,fresh).forall(s => safety(s)),
    }
  })))


  run profileBridgeTest = init.expect(cuts.forall(c => profileIssues.forall(issue => {
    val active = via(initial,["background",issue,"day",c,issue])
    val queued = via(active,["queueProfile",c,issue])
    val chosen = via(queued,["clearProfile","profile_pending","five"])
    val global = via(active,["profile_warnings","detach"])
    val wait = via(chosen,["pair_paused","day"])
    val pausedWait = via(initial,["background","pauseProfile","pair_paused","day",c])
    and {
      view(advance(initial,issue)).problems == 0, view(active).info == issue, view(active).problems == 1,
      view(advance(active,"disable")).problems == 1,
      view(via(active,["disable","enable"])).info == issue,
      view(advance(active,"replace")).problems == 0,
      view(queued).problems == 0, view(chosen).info == "profile_pending",
      view(global).problems == 1, view(global).service == "profile_warnings",
      view(wait).user == "pair_paused", view(wait).info == "profile_pending",
      view(pausedWait).problems == 1, view(advance(pausedWait,"resumePair")).info == "profile_pending",
      Set(active,queued,chosen,global,wait,pausedWait).forall(s => safety(s)),
    }
  })))
  run profileTierTest = init.expect(tierInputs.forall(k => {
    val first = via(initial,["background","profile_warning",k,"before"])
    val expired = via(first,["ms","restart","tierNotice","tier_notice"])
    val ended = via(first,["tierSettled","restart","tierNotice","tier_notice"])
    and {
      view(first).info == "tier_notice", view(first).more == 1,
      Set(expired,ended).forall(s => view(s).info == "profile_warning" and view(s).problems == 1 and
        view(s).oldMod.code == "profile_warning" and safety(s)),
      view(via(expired,["clearProfile",k])).info == "tier_notice",
    }
  }))
  run profileOrderTest = init.expect(Set("provider_retry","runtime_incident","network_retrying","waiting_tool","member_offline").forall(k => {
    val active = via(initial,["background",k,"five","profile_warning","tier_notice","profile_warnings"])
    val window = via(initial,["background","profile_warning","tier_notice","takeover"])
    and {
      view(active).info == k, view(active).more == 3, view(active).oldMod.code == k,
      view(window).problems == 0, view(window).oldMod == rowItem(absent),
      causes(window,window.a).contains("tier_notice"), causes(window,window.a).contains("profile_warning"),
    }
  }))
  run legacyOrderTest = init.expect({
    val pair = via(initial,["partnerApproval","activeApproval","permissionAdvisory","permissionChangeText"])
    val promoted = via(initial,["promote","activeApproval","needs_human","expired_question_notices"])
    val room = via(initial,["rejoin","activeApproval","partnerApproval"])
    val policy = via(initial,["inbound_held","approvalClaude"])
    val actual = advance(policy,"activeApproval")
    val info = via(initial,["background","autoModeText","before","tierNotice","reload"])
    and {
      view(pair).oldMod.code == "needs_human", view(pair).held == 1,
      view(promoted).paired, view(promoted).held == -1, view(promoted).oldMod.code == "needs_human",
      view(promoted).statusBar.code == "needs_human", not(view(room).paired), view(room).held == -1,
      view(room).problems == 0, view(advance(room,"needs_human")).oldMod.code == "needs_human",
      view(policy).held == 0, view(policy).oldMod.code == "needs_human",
      view(actual).held == 1, view(actual).oldMod.code == "inbound_held",
      view(advance(actual,"released")).oldMod.code == "needs_human",
      view(info).oldMod.code == "tier_notice",
      view(advance(info,"ms")).oldMod.code == "claude_auto_mode",
      view(advance(info,"ms")).statusBar.code == "claude_auto_mode",
      view(advance(info,"five")).statusBar.code == "claude_auto_mode",
      Set(pair,promoted,room,policy,actual,info,advance(info,"ms")).forall(s => safety(s)),
    }
  })
  run nativePriorityTest = init.expect(Set(initial,advance(initial,"promote"),advance(initial,"rejoin")).forall(context => {
    val ordinary = via(context,["needs_human","approvalClaude"])
    val held = via(context,["nativeRequest","activeApproval"])
    val partner = advance(held,"partnerApproval")
    val localForm = advance(ordinary,"nativeRequest")
    and {
      view(ordinary).oldMod.id == 1, view(ordinary).rows.length() == 2, not(view(ordinary).nativePending),
      view(advance(context,"twoUsers")).oldMod.id == 1,
      view(localForm).nativePending, view(localForm).oldMod.id == (if (paired(context)) 1 else 2),
      view(localForm).statusBar.id == 1, view(localForm).rows == view(ordinary).rows,
      view(held).oldMod.code == (if (context.relation == "pair") "inbound_held" else "needs_human"),
      view(partner).oldMod.id == (if (paired(context)) 1 else 2),
      Set(ordinary,held,partner,localForm).forall(s => safety(s)),
      requests.union(Set("toolHere","toolRouted")).forall(e => {
        val standalone = advance(context,e)
        val due = via(standalone,["before","five"])
        val expired = advance(due,"ms")
        and {
          view(due).nativePending, view(due).oldMod.id == 2, view(due).problems == 0, view(due).statusBar.code == "",
          not(view(expired).nativePending), view(expired).oldMod.code == "", safety(due), safety(expired),
          Set("detach","rejoin","promote","lazy","nativeClear").forall(k => not(view(advance(standalone,k)).nativePending)),
        }
      }),
    }
  }))
  run nativeFilterTest = init.expect({
    val ordinary = via(initial,["rejoin","twoUsers"])
    val request = form(ordinary,"nativeRequest")
    val routed = form(ordinary,"toolRouted")
    val invalid = Set({ ...request, id: 0 },{ ...request, kind: "unsupported" },{ ...request, expires: -1 },
      { ...request, expires: ordinary.now },{ ...routed, toolOnly: false },form(ordinary,"toolWaiting"),form(ordinary,"toolOther"))
    val mixedForms = via(ordinary,["nativePermission","toolHere","nativeSubmitted"])
    and {
      invalid.forall(f => {
        val bad = { ...ordinary, forms: Set(f) }
        not(view(bad).nativePending) and view(bad).oldMod.id == 1 and safety(bad)
      }),
      handled.forall(e => requests.forall(k => {
        val finished = via(ordinary,[k,e])
        not(view(finished).nativePending) and view(finished).oldMod.id == 1 and safety(finished)
      })),
      Set("dismissed","claimed").forall(e => view({ ...ordinary, forms: Set({ ...request, localState: e }) }).nativePending),
      view(mixedForms).oldMod.id == 2, view(mixedForms).nativePending, safety(mixedForms),
      view(via(ordinary,["expired_question_notices","five"])).oldMod.id == 1,
    }
  })
  run fallbackTest = init.expect({
    val w = packet(initial,project(initial),Set(poison))
    and {
      render({ ...w, projected: false },"cli") == Set(poison),
      surfaces.forall(surface => render(w,surface) == Set()),
      view(via(initial,["arbitraryText","unsupported","day"])).problems == 0,
    }
  })

  run custodyReplayTest = init.then(take("alias")).then(take("legacy")).then(take("member_offline"))
    .then(take("conflictIncident")).then(take("day"))
    .expect(state.problems == 1 and state.user == "session_conflict" and state.identity == "window")
    .then(take("dead")).then(take("doctor")).expect(state.problems == 0 and state.relation == "pair")
    .then(take("work")).expect(state.problems == 1).then(take("drain")).then(take("cut"))
    .expect(state.problems == 0).then(take("resolve")).then(take("replace")).expect(state.problems == 0)
  run groupedCarrierReplayTest = init.then(take("background")).then(take("takeover"))
    .then(take("dead")).then(take("work")).then(take("daemon_offline"))
    .then(take("window_closed")).then(take("member_offline")).then(take("five"))
    .expect(state.problems == 1 and state.user == "daemon_offline").then(take("needs_human"))
    .then(take("profile_pending")).then(take("before")).expect(state.quiet == 0 and state.more == 0)
    .then(take("ms")).expect(state.user == "needs_human" and state.more == 0 and state.step == "resumeSession")
    .then(take("noSession")).expect(state.rows[0].command == "").then(take("login")).expect(state.more == 1)
  run relatedCarrierReplayTest = init.then(take("dead")).then(take("work"))
    .then(take("conflictLaunch")).then(take("conflictRuntime")).expect(state.problems == 1 and state.more == 0)
    .then(take("conflictRecovery")).then(take("conflictIncident")).then(take("five"))
    .expect(state.user == "launch_failure" and state.more == 0).then(take("runtime_blocked"))
    .expect(state.more == 1).then(take("resolve")).expect(state.user == "runtime_blocked" and state.more == 0)
  run priorWindowReplayTest = init.then(take("promote")).then(take("verifyHolder")).then(take("legacy")).then(take("dead"))
    .then(take("day")).expect(state.problems == 0 and state.relation == "room")
    .then(take("work")).expect(state.step == "resumeSession" and state.identity == "window")
    .then(take("noProof")).expect(state.step == "original").then(take("peerLogin"))
    .expect(state.user == "login" and state.step == "checkAccount" and state.more == 1)
    .then(take("drain")).expect(state.problems == 1).then(take("recover")).expect(state.problems == 0)
  run nativeWaitReplayTest = init.then(take("waiting_native_interaction")).then(take("before"))
    .expect(state.quiet == 1).then(take("ms")).expect(state.info == "waiting_native_interaction")
    .then(take("clearA")).then(take("context_changing")).expect(state.quiet == 1)
    .then(take("native_context_changed")).expect(state.step == "original" and state.owner == "user")
    .then(take("clearA")).then(take("waiting_native_input")).expect(state.step == "pickup")
    .then(take("noSession")).expect(state.step == "original").then(take("clearA"))
    .then(take("waiting_context")).expect(state.step == "firstPrompt")
  run resumeReplayTest = init.then(take("pair_paused")).expect(state.step == "resumePair")
    .then(take("promote")).then(take("room_paused")).expect(state.step == "resumeRoom")
    .then(take("done")).then(take("verifyHolder")).then(take("work")).then(take("dead")).then(take("daemon_offline"))
    .expect(state.step == "resumeSession").then(take("detach")).then(take("member_offline"))
    .then(take("day")).then(take("global")).expect(state.problems == 0)
    .then(take("pair_lost")).then(take("lostPairs")).expect(state.problems == 1 and state.step == "onSend")
    .then(take("rejoin")).expect(state.problems == 0)
  run approvalReplayTest = init.then(take("background")).then(take("needs_human"))
    .then(take("partnerApproval")).expect(state.step == "open" and state.target == 1 and state.problems == 1)
    .then(take("pair_paused")).expect(state.step == "original" and state.more == 1)
    .then(take("done")).then(take("needs_human")).then(take("takeover"))
    .expect(state.identity == "window" and state.step == "approval")
    .then(take("noControl")).then(take("clearA")).then(take("class_mismatch")).then(take("permissionAdvisory"))
    .expect(state.step == "inbound" and state.problems == 1).then(take("clearB"))
    .then(take("sender_unknown")).then(take("before")).expect(state.owner == "")
    .then(take("ms")).expect(state.info == "sender_unknown" and state.step == "")
  run lazyReplayTest = init.then(take("promote")).then(take("lazy")).then(take("offClaude"))
    .then(take("day")).then(take("doctor")).expect(state.problems == 0)
    .then(take("wake")).then(take("before")).expect(state.quiet == 1)
    .then(take("ms")).expect(state.info == "member_offline").then(take("sleep"))
    .then(take("global")).expect(state.problems == 0).then(take("wake")).expect(state.quiet == 1)
  run mixedReplayTest = init.then(take("promote")).then(take("background")).then(take("lazy"))
    .then(take("verifyHolder")).then(take("verifyAgy")).then(take("peerLogin"))
    .then(take("tier_notice")).then(take("profileClaude")).then(take("geminiAuth"))
    .then(take("profileGemini")).then(take("broker_upgrade_pending")).then(take("room_paused"))
    .then(take("room")).then(take("mcp")).then(take("doctor")).then(take("modRead"))
    .expect(state.a == "login" and state.b == "" and state.c == "login" and state.more == 4)
    .then(take("five")).then(take("global")).expect(state.more == 5 and state.quiet == 0 and state.b == "profile_pending")
    .then(take("recover")).expect(state.user == "room_paused" and state.c == "profile_warning")
    .then(take("approvalClaude")).expect(state.user == "needs_human")
  run authReplayTest = init.then(take("background")).then(take("denied")).expect(state.step == "account" and state.owner == "user")
    .then(take("recover")).then(take("provider_retry")).then(take("before")).then(take("peerLogin"))
    .expect(state.user == "login" and state.step == "login" and state.quiet == 1)
    .then(take("recover")).then(take("ms")).expect(state.info == "provider_retry")
    .then(take("loginClaude")).then(take("tier_notice")).expect(state.user == "login" and state.more == 2)
  run identityRetryReplayTest = init.then(take("identityRetry")).then(take("before")).then(take("identityRetry"))
    .then(take("mcp")).expect(state.quiet == 1 and state.owner == "")
    .then(take("ms")).then(take("global")).expect(state.info == "codex_identity_conflict" and state.owner == "auto")
    .then(take("clearA")).then(take("identityRetry")).expect(state.quiet == 1)
    .then(take("identityAction")).then(take("doctor"))
    .expect(state.problems == 1 and state.user == "codex_identity_conflict" and state.step == "verifyWindow")
    .then(take("clearA")).expect(state.problems == 0)
  run compatibilityReplayTest = init.then(take("unknown")).then(take("stale")).then(take("arbitraryText"))
    .then(take("day")).expect(state.quiet == 1 and state.owner == "")
    .then(take("newHooks")).then(take("mod_stale")).then(take("pluginBlocked")).then(take("reload")).then(take("autoModeText"))
    .then(take("before")).then(take("oldMod")).expect(state.quiet == 2 and state.step == "reload")
    .then(take("ms")).expect(state.more == 2).then(take("mod_action")).expect(state.step == "reload")
    .then(take("noReload")).expect(state.step == "checkPlugin")
    .then(take("sameText")).then(take("doctor")).expect(state.user == "codex_identity_conflict" and state.more == 3)
  run blockedPluginReplayTest = init.then(take("mod_stale")).then(take("pluginBusy")).then(take("modOffer"))
    .then(take("pluginBlocked")).then(take("day")).expect(state.problems == 0)
    .then(take("cleanTurn")).then(take("before")).expect(state.quiet == 1)
    .then(take("ms")).expect(state.step == "reload")
    .then(take("clearB")).then(take("mod_stale")).then(take("pluginBlocked")).expect(state.step == "reload")
  run busyCapabilityReplayTest = init.then(take("mod_stale")).then(take("pluginBusy")).then(take("noSelfReload"))
    .expect(state.problems == 0).then(take("pluginLoaded")).then(take("mod_stale")).then(take("pluginBlocked"))
    .then(take("dirtyTurn")).then(take("day")).expect(state.problems == 0)
    .then(take("verifiedIdle")).expect(state.step == "reload")
  run capabilityReplayTest = init.then(take("mod_stale")).then(take("idlePlugin")).then(take("day"))
    .expect(state.problems == 0).then(take("noSelfReload")).then(take("mod_stale"))
    .expect(state.owner == "user" and state.rows[0].command == "/reload-plugins")
    .then(take("noReload")).then(take("five")).expect(state.step == "checkPlugin" and state.rows[0].command == "")
    .then(take("clearB")).then(take("background")).then(take("needs_human")).then(take("room_paused"))
    .expect(state.step == "open").then(take("pair_paused")).expect(state.step == "original")
  run pausedPluginReplayTest = init.then(take("mod_stale")).then(take("modOffer")).then(take("ms"))
    .then(take("cleanTurn")).then(take("before")).then(take("pair_paused"))
    .then(take("day")).then(take("healthIssues")).then(take("statusBar")).then(take("oldMod"))
    .expect(state.problems == 1 and state.user == "pair_paused" and state.oldMod == state.statusBar)
    .then(take("resumePair")).expect(state.quiet == 1 and state.info == "")
    .then(take("ms")).expect(state.user == "mod_stale" and state.rows[0].command == "/reload-plugins")
    .then(take("pair_paused")).then(take("healthIssues")).then(take("doctor")).expect(state.b == "")
  run cleanBoundaryReplayTest = init.then(take("mod_stale")).then(take("mailQueued")).then(take("day"))
    .then(take("modOffer")).then(take("cleanTurn")).then(take("ms")).then(take("cleanTurn"))
    .then(take("closeGate")).then(take("secondTurn")).then(take("day")).then(take("openGate"))
    .then(take("secondTurn")).then(take("modReport")).then(take("five")).expect(state.problems == 0)
    .then(take("thirdTurn")).then(take("before")).expect(state.quiet == 1)
    .then(take("ms")).expect(state.rows[0].command == "/reload-plugins")
    .then(take("pluginLoaded")).expect(state.problems == 0)
  run managedPluginReplayTest = init.then(take("mod_stale")).then(take("managedRestart")).then(take("day"))
    .expect(state.problems == 0).then(take("lazy")).then(take("mod_stale")).then(take("managedRestart"))
    .then(take("five")).expect(state.owner == "auto" and state.step == "" and state.identity == "backend")
    .then(take("pluginLoaded")).expect(state.problems == 0)
  run oldModReplayTest = init.then(take("background")).then(take("autoModeText")).then(take("before")).then(take("tierNotice"))
    .then(take("oldMod")).expect(state.oldMod.code == "tier_notice")
    .then(take("ms")).expect(state.statusBar.code == "claude_auto_mode" and state.oldMod.code == "claude_auto_mode")
    .then(take("before")).expect(state.statusBar.code == "claude_auto_mode" and state.problems == 1)
    .then(take("promote")).then(take("activeApproval")).then(take("needs_human")).then(take("expired_question_notices"))
    .expect(state.paired and state.held == -1 and state.statusBar.code == "needs_human" and state.oldMod.code == "needs_human")
    .then(take("rejoin")).then(take("activeApproval")).then(take("partnerApproval"))
    .expect(not(state.paired) and state.held == -1 and state.problems == 0)
    .then(take("needs_human")).expect(state.oldMod.code == "needs_human")
  run admissionReplayTest = init.then(take("inbound_held")).then(take("approvalClaude"))
    .expect(state.held == 0 and state.oldMod.code == "needs_human").then(take("activeApproval"))
    .expect(state.held == 1 and state.oldMod.code == "inbound_held" and state.statusBar.code == "needs_human")
    .then(take("partnerApproval")).expect(state.oldMod.id == 1 and state.oldMod.code == "needs_human")
    .then(take("clearA")).then(take("released")).expect(state.held == 0 and state.oldMod.id == 2)
  run nativeRoomReplayTest = init.then(take("rejoin")).then(take("needs_human")).then(take("approvalClaude"))
    .expect(state.oldMod.id == 1 and state.statusBar.id == 1 and state.problems == 2)
    .then(take("nativeRequest")).expect(state.oldMod.id == 2 and state.statusBar.id == 1 and state.nativePending)
    .then(take("nativeDelegated")).expect(state.oldMod.id == 1 and not(state.nativePending))
    .then(take("nativePermission")).then(take("nativeSubmitting")).expect(state.oldMod.id == 1)
    .then(take("toolOther")).then(take("toolWaiting")).expect(not(state.nativePending))
    .then(take("toolHere")).then(take("before")).then(take("five")).expect(state.oldMod.id == 2)
    .then(take("ms")).expect(state.oldMod.id == 1 and not(state.nativePending))
    .then(take("toolRouted")).then(take("rejoin")).expect(state.oldMod.code == "" and not(state.nativePending))
  run nativePairReplayTest = init.then(take("nativeTool")).expect(state.oldMod.id == 2 and state.problems == 0)
    .then(take("activeApproval")).expect(state.oldMod.code == "inbound_held" and state.nativePending)
    .then(take("partnerApproval")).expect(state.oldMod.id == 1)
    .then(take("promote")).expect(state.paired and state.held == -1 and not(state.nativePending))
    .then(take("activeApproval")).then(take("toolRouted")).expect(state.oldMod.id == 2)
    .then(take("partnerApproval")).expect(state.oldMod.id == 1 and state.nativePending)
  run replacementReplayTest = init.then(take("dead")).then(take("probe")).then(take("replace"))
    .then(take("foundDead")).then(take("foundHolder")).then(take("legacy"))
    .expect(state.user == "legacy_takeover_unverified" and state.step == "original")
    .then(take("work")).then(take("dead")).expect(state.step == "original")
    .then(take("verifyHolder")).expect(state.step == "resumeSession")
    .then(take("rejoin")).then(take("work")).then(take("legacy")).expect(state.step == "original")
    .then(take("background")).then(take("replace")).then(take("needs_human")).expect(state.step == "original")
    .then(take("verifyHolder")).expect(state.step == "open")
  run originReplayTest = init.then(take("legacy")).then(take("conflictLaunch")).then(take("conflictRuntime"))
    .expect(state.problems == 1).then(take("launch_failure")).then(take("runtime_blocked"))
    .expect(state.problems == 3).then(take("dead")).then(take("doctor")).expect(state.problems == 2)
    .then(take("resolve")).expect(state.problems == 2)
  run routeReplayTest = init.then(take("background")).then(take("provider_retry")).then(take("five"))
    .then(take("needs_human")).then(take("takeover")).expect(state.info == "" and state.step == "approval")
    .then(take("waiting_tool")).then(take("five")).then(take("disable")).then(take("enable"))
    .expect(state.info == "" and state.user == "needs_human").then(take("waiting_tool")).then(take("before"))
    .expect(state.quiet == 1).then(take("ms")).expect(state.info == "waiting_tool")
  run takeoverReplayTest = init.then(take("background")).then(take("restart_incomplete"))
    .then(take("needs_human")).expect(state.problems == 2 and state.identity == "backend")
    .then(take("takeover")).expect(state.problems == 1 and state.identity == "window" and state.step == "approval")
    .then(take("clearA")).then(take("background")).then(take("work")).then(take("takeover"))
    .then(take("dead")).then(take("legacy")).expect(state.user == "legacy_takeover_unverified")
    .then(take("drain")).expect(state.problems == 0)
  run restartReplayTest = init.then(take("probe")).then(take("cut")).then(take("foundDead")).then(take("legacy"))
    .expect(state.user == "legacy_takeover_unverified").then(take("background")).then(take("completionRoute"))
    .then(take("completion_pending")).then(take("five")).expect(state.more == 0 and state.info == "completion_pending")
    .then(take("restart")).then(take("before")).expect(state.quiet == 1 and state.info == "")
    .then(take("ms")).expect(state.problems == 1 and state.info == "completion_pending")
  run roomHandoffReplayTest = init.then(take("rejoin")).then(take("background")).then(take("reserveRoute"))
    .expect(state.muted[0].phase == "claiming").then(take("beginRoute")).expect(state.muted[0].phase == "pending")
    .then(take("routeCeiling")).then(take("degradeRoute")).then(take("beforeVisible"))
    .then(take("completionRoute")).expect(state.quiet == 1 and state.muted[0].phase == "degraded")
    .then(take("ms")).then(take("ping")).then(take("startupRoutes")).then(take("room"))
    .expect(state.a == "startup" and state.rows[0].phase == "degraded" and state.problems == 1)
    .then(take("finishRoute")).expect(state.problems == 0)
  run agyClaimReplayTest = init.then(take("promote")).then(take("background"))
    .then(take("reserveRoute")).then(take("agyClaiming")).then(take("before")).expect(state.quiet == 2)
    .then(take("handoff")).then(take("ms")).then(take("ping")).expect(state.c == "startup" and state.a == "")
    .then(take("room_paused")).expect(state.c == "").then(take("resumeRoom"))
    .then(take("five")).expect(state.c == "startup" and state.a == "startup" and state.more == 1)
    .then(take("agyRecovered")).expect(state.c == "" and state.a == "startup")
    .then(take("finishRoute")).expect(state.problems == 0)
  run agySwitchReplayTest = init.then(take("promote")).then(take("geminiAuth")).then(take("agyClaiming"))
    .then(take("before")).then(take("disableAgy")).expect(state.problems == 0)
    .then(take("enableAgy")).expect(state.user == "" and state.quiet == 1)
    .then(take("ms")).expect(state.c == "startup" and state.rows[0].phase == "claiming")
    .then(take("room_paused")).then(take("agyRecovered")).then(take("resumeRoom")).expect(state.problems == 0)
  run twoChecksReplayTest = init.then(take("background")).then(take("completionRoute")).then(take("completion_pending"))
    .then(take("five")).expect(state.problems == 1).then(take("noRole")).then(take("completionVerified"))
    .expect(state.problems == 0).then(take("role")).expect(state.info == "completion_pending")
    .then(take("reserveRoute")).then(take("five")).then(take("beginRoute"))
    .expect(state.more == 1 and state.rows[0].phase == "pending" and state.rows[1].phase == "completion_pending")
    .then(take("finishRoute")).expect(state.problems == 1 and state.info == "completion_pending")
    .then(take("completionVerified")).expect(state.problems == 0)
  run completionSessionReplayTest = init.then(take("background")).then(take("completionRoute"))
    .then(take("noSession")).then(take("five")).then(take("ping")).expect(state.problems == 0)
    .then(take("completionVerified")).then(take("verifyHolder")).expect(state.info == "completion_pending")
    .then(take("noClaudeSession")).then(take("completionVerified")).expect(state.problems == 0)
    .then(take("verifyClaude")).expect(state.info == "completion_pending")
    .then(take("noRole")).then(take("completionVerified")).then(take("role")).expect(state.info == "completion_pending")
    .then(take("noSession")).then(take("replace")).then(take("verifyHolder")).expect(state.problems == 0)
  run openRouteReplayTest = init.then(take("background")).then(take("needs_human")).expect(state.step == "open")
    .then(take("reserveRoute")).expect(state.user == "needs_human" and state.quiet == 1 and state.rows[0].command == "")
    .then(take("beginRoute")).expect(state.step == "original").then(take("routeCeiling")).then(take("degradeRoute"))
    .expect(state.step == "open" and state.target == 1).then(take("completionRoute")).then(take("five"))
    .expect(state.user == "needs_human" and state.more == 2 and state.step == "open")
    .then(take("finishRoute")).expect(state.info == "completion_pending" and state.step == "open")
    .then(take("claimAddress")).expect(state.rows[0].command == "").then(take("releaseAddress"))
    .expect(state.step == "open" and state.rows[0].command == "nxbridge open codex --member")
  run routeSwitchReplayTest = init.then(take("background")).then(take("needs_human"))
    .then(take("reserveRoute")).then(take("beginRoute")).then(take("disable")).expect(state.user == "disabled")
    .then(take("enable")).expect(state.user == "needs_human" and state.step == "original" and
      state.rows[0].command == "" and state.quiet == 1 and state.muted[0].phase == "pending")
    .then(take("finishRoute")).expect(state.step == "open").then(take("reserveRoute")).then(take("before"))
    .then(take("disable")).then(take("enable")).expect(state.muted[0].phase == "claiming")
    .then(take("ms")).expect(state.rows[1].phase == "claiming").then(take("claimAddress"))
    .then(take("disable")).then(take("finishRoute")).then(take("enable")).expect(state.step == "original")
    .then(take("releaseAddress")).expect(state.step == "open")
  run guardSwitchReplayTest = init.then(take("background")).then(take("completionRoute")).then(take("before"))
    .then(take("disable")).then(take("enable")).expect(state.quiet == 1)
    .then(take("ms")).expect(state.info == "completion_pending").then(take("completion_limited"))
    .then(take("disable")).then(take("enable")).expect(state.user == "completion_limited" and state.problems == 1)
    .then(take("budgetRestored")).expect(state.info == "completion_pending")
    .then(take("reserveRoute")).then(take("disable")).then(take("completionVerified"))
    .then(take("enable")).expect(state.problems == 1 and state.muted[0].phase == "claiming")
    .then(take("replace")).then(take("verifyHolder")).then(take("needs_human")).expect(state.step == "open")
  run openScopeReplayTest = init.then(take("promote")).then(take("background")).then(take("needs_human"))
    .then(take("agyClaiming")).expect(state.step == "open").then(take("reserveRoute")).then(take("claimAddress"))
    .then(take("finishRoute")).expect(state.user == "needs_human" and state.rows[0].command == "")
    .then(take("releaseAddress")).expect(state.step == "open").then(take("clearA")).then(take("lazy"))
    .then(take("approvalClaude")).then(take("reserveRoute")).then(take("beginRoute"))
    .expect(state.target == 2 and state.rows[0].command == "nxbridge open claude --member")
  run offlineReplayTest = init.then(take("member_offline")).then(take("day")).then(take("alive"))
    .then(take("dead")).then(take("work")).expect(state.info == "")
    .then(take("member_offline")).then(take("before")).expect(state.quiet == 1)
    .then(take("ms")).expect(state.info == "member_offline")
  run independentReplayTest = init.then(take("config_error")).then(take("runtime_duplicates"))
    .then(take("login")).then(take("needs_human")).then(take("partnerApproval")).then(take("cli"))
    .then(take("doctor")).expect(state.more == 3 and state.rows.length() == 4 and state.modRead.code == "needs_human")
  run serviceReplayTest = init.then(take("broker_upgrade_pending")).then(take("agy_plugin_sync_pending"))
    .then(take("before")).then(take("promote")).then(take("broker_upgrade_pending")).then(take("ms"))
    .expect(state.more == 1 and state.service == "broker_upgrade_pending").then(take("detach"))
    .expect(state.more == 0 and state.service == "broker_upgrade_pending").then(take("agyWindow"))
    .expect(state.more == 1).then(take("disableAgy")).expect(state.more == 0)
  run globalReplayTest = init.then(take("background")).then(take("profile_warnings")).then(take("retirements"))
    .then(take("runtime_duplicates")).then(take("history_recovery")).then(take("reserveRoute"))
    .then(take("agy_plugin_sync_pending")).then(take("global"))
    .expect(state.problems == 5 and state.more == 3 and state.quiet == 1)
    .then(take("five")).then(take("beginRoute")).then(take("startupRoutes")).then(take("doctor")).expect(state.more == 4)
    .then(take("clearGlobal")).expect(state.info == "startup" and state.problems == 1)
  run profileReplayTest = init.then(take("background")).then(take("profile_pending")).then(take("before")).expect(state.owner == "")
    .then(take("ms")).then(take("cut")).expect(state.info == "profile_pending")
    .then(take("clearA")).then(take("profile_failed")).then(take("before")).expect(state.info == "profile_failed")
    .then(take("ms")).then(take("handoff")).expect(state.info == "profile_failed")
    .then(take("clearProfile")).then(take("tier_notice")).then(take("tierNotice"))
    .expect(state.problems == 1).then(take("disable")).expect(state.user == "disabled" and state.step == "enable")
    .then(take("enable")).then(take("replace")).expect(state.problems == 0)
  run profileQueueReplayTest = init.then(take("profile_failed")).expect(state.problems == 0)
    .then(take("background")).then(take("profile_failed")).then(take("day")).then(take("profile_warning"))
    .expect(state.info == "profile_failed" and state.problems == 1)
    .then(take("queueProfile")).then(take("restart")).then(take("profile_failed")).expect(state.problems == 0)
    .then(take("clearProfile")).then(take("profile_pending")).then(take("profile_warning"))
    .then(take("five")).expect(state.info == "profile_warning" and state.problems == 1)
    .then(take("tier_notice")).expect(state.info == "tier_notice" and state.more == 1)
    .then(take("five")).then(take("tierNotice")).expect(state.info == "profile_warning" and state.more == 0)
    .then(take("clearProfile")).expect(state.problems == 0)
  run profilePauseReplayTest = init.then(take("background")).then(take("profile_pending"))
    .then(take("pair_paused")).then(take("five")).expect(state.user == "pair_paused" and state.info == "profile_pending")
    .then(take("clearProfile")).then(take("pauseProfile")).then(take("five")).expect(state.problems == 1)
    .then(take("resumePair")).expect(state.info == "profile_pending")
    .then(take("clearProfile")).then(take("tierNotice")).then(take("tierSettled")).expect(state.problems == 0)
  run profileRuntimeReplayTest = init.then(take("background")).then(take("provider_retry")).then(take("five"))
    .then(take("profile_warning")).then(take("tierNotice")).then(take("oldMod"))
    .expect(state.more == 2 and state.info == "provider_retry" and state.oldMod.code == "provider_retry")
    .then(take("takeover")).expect(state.problems == 0 and state.oldMod.code == "")
  run profileUnknownReplayTest = init.then(take("promote")).then(take("background")).then(take("profile_unknown"))
    .then(take("AGY_PROFILE_UNKNOWN")).then(take("before")).expect(state.quiet == 2 and state.info == "")
    .then(take("ms")).expect(state.a == "profile_unknown" and state.c == "AGY_PROFILE_UNKNOWN")
    .then(take("takeover")).expect(state.a == "" and state.info == "AGY_PROFILE_UNKNOWN")
    .then(take("profileGemini")).expect(state.problems == 1 and state.c == "profile_warning")
  run urgencyReplayTest = init.then(take("ai_recovery")).then(take("expired_question_notices"))
    .then(take("before")).then(take("oldMod")).expect(state.user == "" and state.quiet == 1 and state.more == 0)
    .then(take("ms")).expect(state.user == "" and state.more == 1)
    .then(take("twoUsers")).then(take("statusBar")).expect(state.user == "needs_human" and state.more == 3)
    .then(take("clearA")).then(take("ten")).then(take("model")).expect(state.user == "needs_human" and state.problems == 1)
    .then(take("done")).then(take("claude_context_hold")).then(take("integratedContext"))
    .expect(state.step == "original" and state.problems == 1)
  run repeatedResultReplayTest = init.then(take("expired_question_notices")).then(take("ten"))
    .expect(state.problems == 0).then(take("expired_question_notices")).then(take("five"))
    .expect(state.info == "expired" and state.oldMod.id == 2 and not(state.nativePending))
    .then(take("newExpired")).then(take("before")).expect(state.info == "expired" and state.problems == 1)
    .then(take("ms")).expect(state.info == "expired").then(take("five")).expect(state.problems == 0)
    .then(take("background")).then(take("profile_failed")).then(take("five")).expect(state.info == "profile_failed")
    .then(take("profile_failed")).expect(state.info == "profile_failed" and state.problems == 1)
}
