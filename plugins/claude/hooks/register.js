import { questionSubmit, questionCall, questionStart, questionAppend, questionTurn, questionComplete, questionReset, questionFailure, beginQuestionInvocation, retireQuestionInvocations, turnSource, receiptIds, messageReceipt, appendedText, isRoomWire } from './questions.js';
import { modelMessage, userMessage, referenceDeny, debugLog } from './errors.js';
import {invocation,committedMessageId,sendFailure,settledToolIds} from './mod-outcome.js';
import { configurationStart, configurationCall, configurationCommand } from './configuration.js';
import { call, read, OFF_TEXT, captureContext, recoverContextRegistration, observeImageReceiver, publishImageReceiver, markContextEnd, setModVersion, observePermission, noteReceiptFailure, noteReadFailure, observeInbound, observeProfile, beginEffortCommand, observeEffortAppend, scheduleProfileRead, ownedProfileContext, userOwnedContext, predictedHold, isOff, markContextStarted, publishFacts, observeDecision, observeInteractive, observeUserSurface, modelTime, refreshMemberRulesModel } from './mod-control.js';
import { observeAutoDecision, autoModeText } from './auto-mode.js';
import { switchStart, switchCall, switchCommand, SWITCH_COMMAND } from './switch.js';
import { pairingStart, pairingCall, partnerProfileCall, choosePartner, lostReasonText, lostPartnerName, setPairingInteractive, pickInChat, pairingModelResult, noPairOptionsText, selectionModelJson } from './pairing.js';
import { nativeFormCall, nativeFormFailure, isNativeForm, nativeFormOpen } from './native-form.js';
import { formationSend, formationCommand, formationOpenCall, observeFormation, formationSupport, formationClientOptions } from './formation.js';
import { recoveryStart, recoveryCall, recoveryCompact, compactions } from './recovery.js';
import { MOD_REVISION } from './integration-revision.js';
import { deliverNotice, noticePrompt, noticeFailure, isMonitorRecipient, preSubmitBusy, retryable, hasHeld, takeHeld, settleHeld, noticePickup, upgradeHeld } from './notices.js';
import { reloadStart, reloadCall, serviceReload } from './reload.js';
import { startProgress, progress, streamProgress, observeRateLimits } from './progress.js';
import { hostingText, hostingModel, hostingHoldText, permissionChangeText, permissionRecheckText, LAUNCH_REASON } from './hosting.js';
import { HumanTurns } from './human-turns.js';
import { providerText, failedText } from './provider.js';
import { humanOrigin, humanPrompt, inputSource, attestedHuman } from './human-origin.js';
import { permissionText, pairPermission, admissionText } from './admission.js';
import { TurnCompletion, checkTurnStop, closeTurnStop, turnCompletionFacts, modReloadBoundary, publishStopConfirmation } from './turn-completion.js';
import { createNativeUser, observeNativeRequests, nativeRequestsText, nextNativeRequest, popNativeRequest } from './native-user.js';
import { createRoom, observeCapabilities, roomEnabled, roomPending, imagesEnabled, parseAddress, parseMarkers, bridgeAddress, roomSendFields, roomSendText, rosterSize, rosterLines, canonicalRoom, currentRoster, tickRoster, captureImages, uploadImages, holdUploads, dropUploads, awaitUploads, failedUploads, failedUploadText, pendingUploads, pendingUploadText } from './room.js';
import { prepareFirstMemberRules, prepareInputMemberRules, prepareToolMemberRules, rejectMemberRuleCarrier, settleMemberRuleInput, recordMemberRulesRow, confirmMemberRulesStep, finishMemberRulesTurn, compactMemberRules, pruneMemberRules, observeComposedMemberModel } from './member-rule-adoption.js';

const ADDRESS = 'nxbridge:codex';

const INTEGRATION_TEXT = {

  claude_mod_restart: null,
  mod_stale: null,
  mod_missing: 'nxbridge 插件未登记或无响应（执行 /reload-plugins，或运行 nxbridge doctor 检查）',



  hooks_trust_required: issue => (issue?.config_home
    ? `Codex 的 nxbridge hooks 需要重新信任（在使用配置目录 ${issue.config_home} 的 Codex 窗口里打开 /hooks，信任 nxbridge）`
    : 'Codex 的 nxbridge hooks 需要重新信任（在 Codex 的 /hooks 里信任 nxbridge）')
    + (Array.isArray(issue?.user_windows) && issue.user_windows.length ? `；信任后你开的 ${issue.user_windows.length} 个 Codex 窗口要逐个退出再恢复原会话（命令见 /nxbridge）` : ''),

  hooks_restart_required: {
    nxbridge: 'Codex 已信任新版 hooks，但这个后台 Codex 会话还在用旧版：nxbridge 会在它空闲时自动按原会话重启，不用你操作',
    user: issue => `Codex 已信任新版 hooks，但你开的这个 Codex 窗口${issueName(issue)}还在用旧版：等它空闲后退出，再${resumeStep(issue)}`,
    unknown: 'Codex 已信任新版 hooks，但该会话还在用旧版：nxbridge 后台的 Codex 会在空闲时自动按原会话重启；你自己开的 Codex 窗口请退出后恢复原会话',
  },


  hooks_refresh_pending: issue => {
    if (issue?.error_code === 'hooks_refresh_retry_limit') return typeof issue.human_message === 'string' && issue.human_message
      ? issue.human_message : '后台 Codex 自动刷新几次都没成功，已停止自动重试；原来的版本仍在运行（详情见 /nxbridge）';
    const command = typeof issue?.retry_command === 'string' && issue.retry_command ? issue.retry_command : undefined;
    if (issue?.state === 'restarting') return '正在按原会话重启后台 Codex，加载更新后的插件';

    if ((issue?.state === 'blocked' || issue?.state === 'waiting_idle') && /^(root|child)_terminal$/.test(issue?.work_blocker?.kind ?? '')) return `后台 Codex 要等${issue.work_blocker.kind === 'child_terminal' ? '子代理的' : '它的'}后台终端任务结束才能自动重启（Codex 记录它还没结束），nxbridge 不会去结束它（详情见 /nxbridge）`;
    if (issue?.state === 'held' && typeof issue?.exit_command === 'string' && issue.exit_command.startsWith('nxbridge unpair')) return `后台 Codex 暂时还不能按原来的设置恢复，已暂停投递；原因修好后会自动恢复，不想等可运行 ${issue.exit_command} 解除配对（会作废还没发出的消息，详情见 /nxbridge）`;
    if (issue?.state === 'held') return command
      ? `后台 Codex 的自动重启没能确认完成，已暂停给它投递：等它空闲后在 Codex 之外的终端运行 ${command}`
      : '后台 Codex 的自动重启没能确认完成，已暂停给它投递（运行 /nxbridge 查看）';
    if (issue?.state === 'blocked') return Number.isSafeInteger(issue?.blocker?.pid)
      ? `后台 Codex 要等进程 ${issue.blocker.pid} 退出才能自动重启，退出后会自己重试` + (command ? `；一直不退出、可以停掉的话，等它空闲后在 Codex 之外的终端运行 ${command}（这个进程可能会被一并结束）` : '（详情见 /nxbridge）')
      : '没法确认后台 Codex 能安全重启，暂时没有自动重启，状态变化后会再试' + (command ? `；也可以等它空闲后在 Codex 之外的终端运行 ${command}` : '（详情见 /nxbridge）');
    if (issue?.state === 'service_outdated') return 'nxbridge 后台服务还是旧版本，暂时没法自动重启后台 Codex' + (command ? `：在 Codex 之外的普通终端运行一次 ${command} 让新版接手` : '（运行 /nxbridge 查看要执行的命令）');
    if (issue?.state === 'bootstrap_required') return `后台 Codex 要重启才能用上新插件，但 nxbridge 的独立后台还没启动：在普通 PowerShell 运行一次 ${command ?? 'nxbridge bootstrap'}`;
    return 'Codex 插件已更新：后台 Codex 空闲后，nxbridge 会自动按原会话重启它，不用操作';
  },

  hooks_refresh_unavailable: issue => issue?.reason === 'attempts_invalid'
    ? '后台 Codex 的自动重启记录损坏，已暂停给相关后台投递，消息保留（运行 /nxbridge 查看每个后台要执行的命令）'
    : 'Codex 插件刷新记录读不了，后台 Codex 的自动重启已停用，投递不受影响（运行 /nxbridge 查看）',
  hooks_blocked: 'Codex 的 nxbridge hook 执行失败（Claude 会先自动诊断；也可在 Codex 的 /hooks 和 nxbridge doctor 里检查）',
  hooks_timeout: 'Codex 的 nxbridge hook 多次超时（可能机器负载高），消息可能延迟',

  hooks_missing: 'Codex 的 nxbridge hooks 似乎没有生效（在 Codex 的 /hooks 里确认 nxbridge 已启用并信任，或运行 nxbridge doctor 查看）',
  inbound_refuse: 'Claude 设置为拒收其他会话的消息，Codex 的消息送不进来（在 /config 或设置里调整 crossSessionInbound）',
  inbound_hold: 'Codex 的消息会被拦下等你逐条审核：两边权限模式不同（把两边切成同类模式，或在 /config 允许接收其他会话的消息）',
  wake_queue_unverified: 'Codex 的唤醒队列无法核验，消息可能延迟（Claude 会先自动诊断；也可运行 nxbridge doctor 查看）',

  contract_inactive: {
    daemon: issue => `Codex 还没加载新版规则，暂时检测不到“停下未回复”：在你开的那个 Codex 窗口${issueName(issue)}里继续对话即可生效，不用重开或恢复`,
    nxbridge: 'Codex 还没加载新版规则，暂时检测不到“停下未回复”（这个后台 Codex 会由 Claude 择机自动重启，之后生效）',
    user: issue => `Codex 还没加载新版规则，暂时检测不到“停下未回复”（你开的这个 Codex 窗口${issueName(issue)}空闲后退出，再${resumeStep(issue)}即可生效）`,
    unknown: 'Codex 还没加载新版规则，暂时检测不到“停下未回复”（重启该 Codex 会话后生效；nxbridge 后台的 Codex 会由 Claude 择机自动重启）',
  },
  launch_failed: '后台搭档启动失败，消息已保留（运行 /nxbridge 查看原因和重试命令）',

  subagent_completion_held: {
    nxbridge: 'Codex 的子代理已做完，尚未确认后台 Codex 接着处理（运行 /nxbridge 查看原因）',
    user: issue => `Codex 的子代理已做完，尚未确认你开的 Codex 窗口${issueName(issue)}接着处理：到那个窗口看一眼，没动就说一句继续，不用重跑子代理`,
    unknown: 'Codex 的子代理已做完，尚未确认主线程接着处理（运行 /nxbridge 查看原因；你开的窗口没动就到原窗口说一句继续）',
  },

  stale_user_windows: issue => {
    const windows = Array.isArray(issue?.user_windows) ? issue.user_windows : [];
    const possible = windows.filter(window => window?.certainty === 'possible').length;
    const state = windows.length && possible === windows.length ? '可能还在用旧版 hooks（没报 plugin contents changed 就不用管）'
      : `还在用旧版 hooks，会一直报 plugin contents changed${possible ? `（其中 ${possible} 个只是可能）` : ''}`;
    if (windows.length === 1 && windows[0]?.recovery === 'resume_window') return `你开的 Codex 窗口${issueName(windows[0])}${state}：等它空闲后退出，再${resumeStep(windows[0])}`;
    return `你开的 ${windows.length || '部分'}${windows.length ? ' 个' : ''} Codex 窗口${state}：要逐个退出再恢复（各自的办法见 /nxbridge）`;
  },

  stale_user_records_invalid: '记录你自己旧 Codex 窗口的文件有部分读不了，旧窗口清单可能不全（不影响后台和投递；一直报 plugin contents changed 的窗口要空闲后退出再恢复原会话，在共用后台里运行的可能还要重启后台，见 /nxbridge）',
  stale_user_records_quarantined: '有一条读不了的旧窗口记录已另存，旧窗口清单可能漏掉个别窗口（不影响后台和投递；文件位置见 /nxbridge，确认不需要后删掉即可）',
  stale_user_records_busy: '记录你自己旧 Codex 窗口的文件被占用较久，旧窗口清单暂时没法更新（不影响后台和投递；占用解除后自动恢复，见 /nxbridge）',

  mcp_cleanup_incomplete: issue => Array.isArray(issue?.processes) && issue.processes.length
    ? `后台 Codex 重启后，旧的 MCP 服务进程 ${issue.processes.map(item => item?.pid).filter(Number.isSafeInteger).join('、')} 退出尚未确认（可能还在运行；不影响投递，不需要的话可以自己结束）`
    : '后台 Codex 重启后，有旧的 MCP 服务进程退出尚未确认（可能还在运行；不影响投递；进程号见 /nxbridge）',
};

const issueName = issue => typeof issue?.name === 'string' && issue.name ? `「${issue.name}」` : '';

const resumeStep = issue => typeof issue?.resume_command === 'string' && issue.resume_command ? `在项目目录的终端运行 ${issue.resume_command} 恢复`
  : typeof issue?.session_id === 'string' && issue.session_id ? `用这个窗口原来的 Codex 配置目录按会话 ID ${issue.session_id} 恢复` : '按原会话 ID 恢复';

const launchFailedText = issue => typeof issue?.message === 'string' && issue.message && issue.message.length <= 200 ? issue.message
  : typeof issue?.retry_command === 'string' && issue.retry_command ? `后台搭档启动失败，消息已保留：修复原因后运行 ${issue.retry_command} 重试（原因见 /nxbridge）`
  : INTEGRATION_TEXT.launch_failed;


const statusBar = status => status?.status_bar;
const roomProjection = status => status?.room?.kind === 'room' && status.problems !== undefined && Array.isArray(status.lines) ? status : undefined;
const barText = value => typeof value === 'string' && value ? value : undefined;
const brokerIntegrationText = issue => typeof issue?.human_message==='string'&&issue.human_message.trim()?issue.human_message:undefined;
function ownReloadText(status){
  const self=status?.self?.id;
  if(!self)return;
  const issues=status.integrationIssues??[];
  const own=code=>issues.find(issue=>issue?.code===code&&issue.peerId===self);
  const restart=own('claude_mod_restart');
  if(restart)return restart.state==='failed'?brokerIntegrationText(restart):undefined;
  const stale=own('mod_stale');
  const outcome=status.integrationReloadOutcome;
  return stale&&['executed','unavailable','unconfirmed_limit'].includes(outcome?.kind)
    ?brokerIntegrationText(outcome)??brokerIntegrationText(stale):undefined;
}
const integrationText = (status,reload=false) => {

  const self = status?.self?.id;
  const issues = (status?.integrationIssues ?? []).filter(issue => !(issue?.code === 'contract_inactive' && self && issue.peerId === self));

  const codeOf = issue => issue?.scope === 'config' && issue?.code === 'hooks_restart_required' && Array.isArray(issue?.user_windows) ? 'stale_user_windows'
    : issue?.code === 'hooks_refresh_unavailable' && /^user_records_(invalid|quarantined|busy)$/.test(issue?.reason ?? '') ? `stale_${issue.reason}` : issue?.code ?? issue;
  for(const [code,text] of Object.entries(INTEGRATION_TEXT)){
    if((code==='claude_mod_restart'||code==='mod_stale')!==reload)continue;
    const matching=issues.filter(issue=>codeOf(issue)===code);
    if(!matching.length)continue;
    if(text===null){
      const own=matching.find(issue=>issue?.peerId===self&&brokerIntegrationText(issue));
      const copy=brokerIntegrationText(own)??matching.map(brokerIntegrationText).find(Boolean)??
        (code==='mod_stale'&&matching.some(issue=>self&&issue?.peerId===self)?brokerIntegrationText(status.integrationReloadOutcome):undefined);
      if(copy)return copy;
      continue;
    }
    const single=matching.length===1?matching[0]:undefined;
    let variant=text;

    if(typeof text==='object'){
      const owners=new Set(matching.map(issue=>issue?.owner));
      const owner=owners.size===1?[...owners][0]:undefined;
      const daemon=text.daemon&&/^daemon-/.test(status?.partner?.delivery_mode??'');
      variant=daemon?text.daemon:text[owner==='nxbridge'||owner==='user'?owner:'unknown'];
    }
    const copy=typeof variant==='function'?variant(single):variant;
    if(typeof copy==='string'&&copy.trim())return copy;
  }
};

const waitName = wait => wait?.name ? `「${wait.name}」` : "";

const resumeHint = wait => typeof wait?.resume_command === "string" && wait.resume_command ? `（窗口已关的话，先在项目目录的终端运行 ${wait.resume_command} 重新打开）` : "";
const waitText = wait => !wait?.pending ? undefined
  : wait.state === "waiting_native_input" ? `有 ${wait.pending} 条消息还没送到 Codex 窗口${waitName(wait)}：这个会话现在不能自动唤醒，到那个窗口输入 nxbridge pickup 即可取件${resumeHint(wait)}`
  : wait.state === "waiting_native_interaction" ? `有 ${wait.pending} 条消息在等 Codex 窗口${waitName(wait)}下一次原生交互时取件（这个会话现在不能自动唤醒；空闲时到那个窗口输入 nxbridge pickup 即可取件）${resumeHint(wait)}`

  : wait.state === "context_changing" && wait.reason === "native_context_changed" ? `有 ${wait.pending} 条消息还没送到 Codex 会话${waitName(wait)}：这个项目里开了新的 Codex 对话，原会话暂不唤醒；在要用的对话里输入 nxbridge pair 重新配对，或回原会话输入一次`

  : wait.state === "context_changing" ? `有 ${wait.pending} 条消息在等 Codex 会话${waitName(wait)}完成上下文核验后取件`
  : undefined;

const firstPromptText = wait => wait?.reason === "awaiting_first_prompt" ? `Codex 窗口${waitName(wait)}还没开始对话${wait.pending ? '，有 ' + wait.pending + ' 条消息在等' : ''}：先在那个窗口输入一句，消息随后送达` : undefined;



const profileWanted = view => [view?.requested?.model !== undefined ? '模型 ' + view.requested.model : '', view?.requested?.effort !== undefined ? '推理强度 ' + view.requested.effort : '', view?.requested?.serviceTier !== undefined ? '服务档位 ' + view.requested.serviceTier : ''].filter(Boolean).join('，');
const profileHeldText = view => !view?.delivery_held || !profileWanted(view) ? undefined
  : view.status === 'pending' ? `后台 Codex 正在换成${profileWanted(view)}，换好后再收新消息（一直停在这里时运行 nxbridge partner-profile codex --reset）`
  : view.status === 'applied' ? `后台 Codex 正在重新核对${profileWanted(view)}是否仍然生效，核对完再收新消息（一直停在这里时运行 nxbridge partner-profile codex --reset）`
  : `后台 Codex 换成${profileWanted(view)}的结果不明，新消息先不发给它（运行 nxbridge partner-profile codex --reset 放弃这次修改）`;

const restartPauseText = detail => detail?.code === 'service_tier_mismatch' ? '后台 Codex 重启后服务档位和原来对不上' + (detail.saved !== undefined || detail.live !== undefined ? '（原来 ' + (detail.saved ?? '未指定') + '，现在 ' + (detail.live ?? '未指定') + '）' : '') + '，为免改用别的档位已暂停投递，消息已保留（运行 nxbridge status 查看）'
  : detail?.code === 'service_tier_unverified' ? '后台 Codex 重启后没能确认服务档位和原来一致，为免改用别的档位已暂停投递，消息已保留（运行 nxbridge status 查看）'
  : '后台 Codex 的重启没有完整完成，已暂停投递，消息已保留（运行 nxbridge status 查看）';
const pausedText = partner => partner?.pause_reason === 'restart_incomplete' ? restartPauseText(partner.pause_detail)
  : partner?.pause_reason === 'interrupted' && partner.owner === 'nxbridge' ? '后台 Codex 这一轮被中断了，消息在等待（运行 nxbridge status 查看）'
  : partner?.pause_reason === 'interrupted' || partner?.owner === undefined ? 'Codex 窗口被你中断了，消息在等待（在该窗口继续后送达）'
  : partner.owner === 'nxbridge' ? '后台 Codex 已暂停，消息已保留（运行 nxbridge status 查看原因）'
  : 'Codex 窗口暂停了，消息在等待（在该窗口继续后送达）';

const humanAsk = wait => wait?.reason === 'native_input' ? '回答问题' : wait?.reason === 'native_approval' ? '批准操作' : undefined;
const humanAskModel = wait => wait?.reason === 'native_input' ? 'user answer to its question' : 'user approval';

const humanWaitText = wait => wait?.open_command
  ? `Codex${waitName(wait)}在等你${humanAsk(wait) ?? "处理"}：在这个项目目录的终端运行 ${wait.open_command} 打开原会话处理（不会自动批准）`
  : wait?.name ? `Codex 窗口「${wait.name}」在等你${humanAsk(wait) ? humanAsk(wait) + "（" : "处理（如需批准操作；"}窗口已关的话${wait.resume_command ? '在项目目录的终端运行 ' + wait.resume_command + ' ' : ''}重新打开那个会话，不会自动批准）` : undefined;

const PRECONDITION_TEXT = {
  ...LAUNCH_REASON,
  workspace_untrusted: '项目目录还没被信任', trust_required: 'Codex 里的 nxbridge hooks 需要重新信任',
  launch_proxy_unavailable: '本机代理暂时不可用', bootstrap_required: '需要运行一次 nxbridge bootstrap',
  launch_profile_missing: '找不到原来的启动配置', launch_command_missing: '原来的启动命令不可用', launch_command_invalid: '原来的启动命令不可用',
  claude_background_unavailable: '这台机器上 Claude 不能后台运行', invalid_config: '配置文件读取失败',
  resume_not_found: LAUNCH_REASON.session_not_found, rollout_not_found: LAUNCH_REASON.session_not_found,
  dedicated_mode_unsupported: '无法确认这个版本的 Codex 由 nxbridge 单独运行',
  legacy_takeover_unverified: '旧版本接手过这个会话，无法确认已经交还',
  launch_provenance_missing: '找不到原来的启动记录', original_home_changed: '原来的配置目录已经变了',
  owned_cold_resume_unconfirmed: '上次重新接回原会话没能确认成功',
  claude_child_unverified: '托管 Claude 的运行记录核对不了',
};

const AUTO_WAIT_TEXT = {
  owned_subscription_waiting_idle: who => `后台 ${who} 和 nxbridge 的连接还没接上：它正忙着原来的工作，空闲后会自动接上`,
  owned_subscription_waiting: who => `后台 ${who} 和 nxbridge 的连接还没接上，会自动重新接上`,
  takeover_unverified: who => `后台 ${who} 的会话正开在一个没法确认是 nxbridge 打开的窗口里，那个窗口关掉后会自动接回`,

  session_busy: who => `后台 ${who} 正忙着原来的工作，空闲后会自动恢复`,
  runtime_workload_active: who => `后台 ${who} 还有工作在跑，做完后会自动恢复`,

  restart_profile_pending_tail: who => `后台 ${who} 的会话记录正在写入，写完后会自动再核对`,
  history_read_unverified: who => `后台 ${who} 的会话记录暂时读不全，稍后会自动再核对`,
  claude_session_unverified: who => `后台 ${who} 的会话登记暂时核对不了，稍后会自动再核对`,
};
const recoveryText = (r, who) => {
  if (!r?.state) return undefined;
  if(r.recycle)return r.recycle.status_text;
  const held = r.held ? `，${r.held} 条消息在等` : '';
  const uncertain = r.uncertain ? `；${r.uncertain} 条消息结果不明，不会自动重发` : '';
  const step = r.user_step ? `（${r.user_step}）` : '';
  if (r.state === 'ready') return r.adopted
    ? `已把你打开的 ${who} 窗口接回原配对，同一会话继续；关掉这个窗口后自动交还后台（可用 /nxbridge pair 换绑或解除）${uncertain}`
    : `后台 ${who} 已按原会话自动恢复，不用手动 resume${r.held ? `，${r.held} 条待送消息会继续投递` : ''}${uncertain}`;
  if (r.state === 'recovering') return `后台 ${who} 掉线了，正在按原会话自动恢复${r.attempts_used ? `（第 ${r.attempts_used}/${r.attempts_max} 次）` : ''}${held}${uncertain}`;
  if (r.state === 'blocked' && AUTO_WAIT_TEXT[r.precondition]) return `${AUTO_WAIT_TEXT[r.precondition](who)}，消息已保留${uncertain}`;
  if (r.state === 'blocked') return `后台 ${who} 掉线了，暂时无法自动恢复：${PRECONDITION_TEXT[r.precondition] ?? '启动条件不满足'}${step}；条件满足后会自动接着恢复，消息已保留${uncertain}`;
  if (r.state === 'exhausted') return `后台 ${who} 自动恢复${r.attempts_used ? ' ' + r.attempts_used + ' 次' : ''}都没成功，消息已保留：${r.user_step ? r.user_step : '运行 nxbridge doctor 查看详情'}${r.extra_used ? '' : '（Claude 也可能写明理由再试一次）'}${uncertain}`;
  if (r.state === 'unknown') return `后台 ${who} 掉线了，上一次恢复结果不明，正在核对；核对清楚前不会再启动，避免同一会话同时运行两份（运行 nxbridge status 查看）${uncertain}`;
  return undefined;
};

const selfRecoveryText = r => r?.state === 'ready' && r.adopted ? '本窗口已接回原配对，同一会话继续（可用 /nxbridge pair 换绑或解除）' : undefined;


const noteLines = response => (Array.isArray(response?.notes) ? response.notes : []).map(note => typeof note?.text === 'string' ? note.text.trim() : '').filter(Boolean).slice(0, 3);
const extraFacts = response => [
  response?.resolutions?.length ? 'Request resolutions '+JSON.stringify(response.resolutions) : '',
  response?.resolutions?.some(item=>item.status==='requester_not_addressed') ?
    'Reply duty remains open. Address the requester when sending the answer.' : '',
  response?.permission_guidance ? 'permission: ' + response.permission_guidance.state + (response.permission_guidance.message ? ' - ' + response.permission_guidance.message : '') : '',
  response?.native_issue && response.native_issue.kind !== 'tool_failed' ? `codex native issue: ${response.native_issue.kind}${response.native_issue.tool ? ' tool=' + response.native_issue.tool : ''}${response.native_issue.message ? ' - ' + response.native_issue.message : ''}` : '',
  ...noteLines(response),
].filter(Boolean).join('\n');

const incidentText = status => {
  const list = (Array.isArray(status?.incidents) ? status.incidents : []).filter(item => typeof item?.userText === 'string' && item.userText.trim());
  const item = list.find(value => value.action?.owner === 'user') ?? list[0];
  if (!item) return undefined;

  const step = item.action?.owner === 'user' && typeof item.action.text === 'string' && item.action.text.trim() && !item.userText.includes(item.action.text.trim()) ? `；你需要：${item.action.text.trim()}` : '';
  return (step ? item.userText.trim().replace(/[。.]$/, '') : item.userText.trim()) + step + (item.state !== 'blocked' && item.attempts > 1 ? `（已重试 ${item.attempts} 次）` : '');
};


const completionGuardStatus = status => [status?.completion_guard, status?.self?.completion_guard, status?.partner?.completion_guard].find(view => view?.state === 'limited' && typeof view.user_text === 'string' && view.user_text.trim())?.user_text.trim();

const REPLY_MARK = /^\s*\[reply\]\s*/i;


const lostTime = at => { const d = new Date(at); return Number.isNaN(d.getTime()) ? '' : String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
const lostNext = lost => lost.reason === 'session_deleted'
  ? (lost.restore_state === 'resumable' ? '原会话记录已找回，下次发信时可选择恢复' : lost.replacement?.state === 'uncertain' ? '原会话记录不在了' : '原会话记录不在了，下次发信可新建搭档')
  : lost.restore_state === 'gone' ? '原会话已不存在，下次发信可新建搭档' : '下次发信时可选择恢复原搭档';
const lostProgress = lost => lost.replacement?.state === 'uncertain' ? '；自动新建的搭档结果不明，正在等它登记确认，不会再建第二个'
  : lost.replacement?.state === 'failed' && lost.replacement.terminal ? '；自动新建多次没成功，已停止'
  : lost.replacement?.state === 'failed' ? '；自动新建没成功' + (lostTime(lost.replacement.next_at) ? '，' + lostTime(lost.replacement.next_at) + ' 再试' : '')
  : lost.replacement_suppressed ? '；已按你的选择不自动新建' : '';
const lostHeld = lost => Array.isArray(lost.held_message_ids) && lost.held_message_ids.length ? '；原搭档留下的 ' + lost.held_message_ids.length + ' 条未读消息已保留' : '';
const lostStatusText = lost => `与 Codex 的配对被意外解除（${lostReasonText(lost)}），` + lostNext(lost) + lostProgress(lost) + lostHeld(lost);

const lostModelLine = lost => `codex peer: none; former pair ${lost.pair_id ?? 'unknown'} (${lostPartnerName(lost)}) ended involuntarily: ${lost.reason ?? 'unknown'}${lost.actor ? ' by ' + lost.actor : ''}${lost.at ? ' at ' + modelTime(lost.at) : ''}; restore ${lost.restore_state ?? 'unverified'}${lost.restore_command ? ' via `' + lost.restore_command + '`' : ''}; next SendMessage to ${ADDRESS} asks user restore/new/cancel (never silently new). tell user`;

const KNOWN_MODES = new Set(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);
const profiles = new Map();
const profileText = peer => [peer?.model, peer?.effort !== undefined ? `effort=${peer.effort}` : undefined].filter(v => v !== undefined).join(' ');

function withListing(original,listing){const {ref,...metadata}=original;return{...metadata,result:{...original.result,listing}};}

async function permissionObserved($,e,next){try{const context=await captureContext($),before=context.nativePermission?.mode;await observePermission($,e);const after=context.nativePermission?.mode;if(after!==before&&after!=='unknown')await observeDecision($);await publishFacts($,context);}catch{}return next(e);}
function currentProgress(value,turns){return value&&turns.get('root')?.context===value.context&&turns.get('root')?.turnId===value.turnId&&value.context.nativeHealth?.turnId===value.turnId&&(!value.toolId||value.context.nativeHealth.tools.includes(value.toolId));}
async function healthFor($,e,turns,agentProgress){
  const context=await captureContext($);
  if(!e.agentId)return{context,turnId:e.turnId??turns.get('root')?.turnId};
  const value=agentProgress.get(e.agentId);
  return value?.context===context&&currentProgress(value,turns)?value:undefined;
}


const HOST_UPDATE_TEXT='Claude 程序在本窗口运行期间已更新，nxbridge 无法核验本窗口身份，消息和回执都会失败：请关闭并重新打开本窗口（/resume 可回到原会话）；重新加载插件无效';
function receiptCause(state){return state.code==='host_update_unverified'?'host_update':state.failures>=3?'receipts':undefined;}
async function receipt($,operation,payload,state){
  try{await call($,operation,payload);state.failures=0;state.code=undefined;state.text=undefined;state.told=undefined;state.lastError=undefined;return true;}
  catch(error){
    state.lastError=error;state.failures++;state.code=typeof error?.code==='string'?error.code:undefined;
    const cause=receiptCause(state);
    if(cause){state.text=error?.user_text??(cause==='host_update'?HOST_UPDATE_TEXT:'消息回执连续失败，搭档可能以为你没看到它的消息；消息保留原状态。');$.ui.status(state.text);}
    noteReceiptFailure(operation,error,state.failures);
    return false;
  }
}



function keepSnapshot(room,snapshots,entry,value){
  snapshots.delete(entry);snapshots.set(entry,value);
  while(snapshots.size>4){const [oldest,snapshot]=snapshots.entries().next().value;snapshots.delete(oldest);dropUploads(room,snapshot.images,true);}
}




function foldedText(e,result){
  const message=result?.message??e.message;
  if(e.agentId||!['composer','sdk'].includes(e.origin?.kind)||!['delivery','attachment'].includes(e.door)||message?.type!=='attachment'||message?.name!=='queued_command')return undefined;
  const content=Array.isArray(message?.content)?message.content:[];
  const text=content.filter(block=>block?.type==='text'&&typeof block.text==='string').map(block=>block.text).join('\n');
  const quoted=/while you were working:\r?\n([\s\S]*?)\r?\n\r?\nThis is how Claude Code surfaces/.exec(text);
  return quoted?{exact:quoted[1]}:{text};
}

function bindImages($,room,snapshots,bound){
  for(const {entry,turnId} of bound){
    const snapshot=snapshots.get(entry);if(!snapshot)continue;
    snapshots.delete(entry);
    uploadImages($,room,snapshot.context,snapshot.images.map(image=>({...image,turnId})));
  }
}


function imageRejection(text){
  if(typeof text!=='string')return undefined;
  const match=/^API Error: (400|415|422)\b[: ]/.exec(text);
  if(!match||!/\b(?:input[_ -]?image|images?|image_url|vision)\b/i.test(text)||!/\b(?:unsupported|not supported|does not support|invalid|malformed|cannot|unrecognized|must be)\b/i.test(text))return undefined;
  return{status:Number(match[1])};
}
async function observeIds($,room,state,ids,fields){
  if(ids.length>1&&(roomEnabled(room)||fields?.item_id||fields?.receipt_token||fields?.room_receipt)){
    const payload={message_id:ids.at(-1),message_ids:ids,...fields};
    if(await receipt($,'observe',payload,state))return true;
    queueObserveRetry(state,[payload]);return false;
  }
  for(const [index,id] of ids.entries())if(!await receipt($,'observe',{message_id:id,...fields},state)){queueObserveRetry(state,ids.slice(index).map(rest=>({message_id:rest,...fields})));return false;}
  return true;
}


const OBSERVE_RETRY_LIMIT=32,OBSERVE_RETRY_MS=10*60_000;
const transient=error=>!!error&&(error.uncertain===true||['helper_start_failed','helper_generation_changed'].includes(error.code)||typeof error.code!=='string');
function queueObserveRetry(state,payloads){
  if(!transient(state.lastError))return;
  state.observeRetries??=[];
  for(const payload of payloads)state.observeRetries.push({payload,at:Date.now()});
  if(state.observeRetries.length>OBSERVE_RETRY_LIMIT)state.observeRetries.splice(0,state.observeRetries.length-OBSERVE_RETRY_LIMIT);
}
async function retryObserves($,state){
  const queued=state.observeRetries;if(!queued?.length)return;
  state.observeRetries=[];
  const now=Date.now();
  for(const {payload,at} of queued){
    if(now-at>OBSERVE_RETRY_MS)continue;
    try{await call($,'observe',payload);state.failures=0;state.code=undefined;state.text=undefined;state.told=undefined;state.lastError=undefined;}catch{}
  }
}
async function resumePrompt($,context,state,{turnId,...human}){
  if(await captureContext($)!==context||!await receipt($,'prompt',{context,...human},state))return;


  const health=context.nativeHealth;
  if(health&&health.turnId===turnId&&['ready','failed','needsHuman'].includes(health.state))await receipt($,'state',{state:health.completion==='interrupted'?'paused':health.state==='needsHuman'?'needsHuman':'ready',context},state);
}

async function publishTurnCompletion($,context,tracker,turn,state){
  const pending=turn.pendingCompletion;
  if(!pending||pending.ready===undefined||pending.inFlight)return;
  const current=()=>tracker.current(context)===turn;
  pending.inFlight=true;
  try{
    if(await captureContext($)!==context||!current())return;
    if(!pending.ready){
      pending.ready=await receipt($,'state',{state:'ready',context},state);
      if(!pending.ready||await captureContext($)!==context||!current())return;
    }
    let rejected=false;
    const response=await call($,'turn-completed',{context,...pending.facts}).catch(error=>{rejected=error?.uncertain===false;});
    pending.rejected=rejected||response?.recorded===false;
    if(response?.recorded===true||response?.stale===true){
      turn.completionSettled=true;
      turn.pendingCompletion=undefined;
      turn.pendingConfirmation=undefined;
      turn.finishedReceipts=true;
    }
  }catch{}finally{pending.inFlight=false;}
}

async function finishRoot($,context,tracker,turn,state){
  const current=()=>tracker.current(context)===turn;
  const active=await captureContext($)===context;
  if((!active&&!turn.aborted)||!current()||turn.completed===undefined)return;
  const failed=turn.failed||context.nativeHealth?.state==='failed';
  if(!turn.aborted&&!failed&&turn.stopPending)return;
  const stopped=failed||turn.aborted?undefined:turn.stop;
  if(turn.published&&(!stopped||turn.backgroundPublished===stopped))return;
  if(stopped){
    context.nativeBackground={...stopped.background,observedAt:stopped.observedAt};
    turn.backgroundPublished=stopped;
  }
  const first=!turn.published;
  turn.published=true;
  if(first&&(!failed||turn.aborted))progress(context,turn.id,turn.aborted?'paused':'ready');
  const facts=active&&!failed&&!turn.completionSettled&&!turn.pendingCompletion&&turnCompletionFacts(turn);
  const pending=facts?{facts}:undefined;
  if(pending){turn.pendingCompletion=pending;turn.finishedReceipts=false;}
  const ready=await receipt($,'state',{state:turn.aborted?'paused':'ready',context},state);
  if(!active||await captureContext($)!==context||!current())return;
  if(pending){
    pending.ready=ready;
    if(ready)await publishTurnCompletion($,context,tracker,turn,state);
  }
  if(!turn.pendingCompletion)turn.finishedReceipts=true;
}
function cleanupTurn(context,turnId,agentId,turns,turnContexts,agentProgress){
  if(turns.get(agentId??'root')?.turnId===turnId)turns.delete(agentId??'root');
  if(turnId)turnContexts.delete(turnId);

  if(agentId&&!turns.has(agentId))agentProgress.delete(agentId);
  if(!agentId)for(const [id,value] of agentProgress)if(value.context===context&&value.turnId===turnId)agentProgress.delete(id);
}
async function finishStoppedRoot($,context,tracker,turn,state,turns,turnContexts,agentProgress){
  await finishRoot($,context,tracker,turn,state);
  if(turn.published&&!turn.cleanupComplete){
    cleanupTurn(context,turn.id,undefined,turns,turnContexts,agentProgress);
    turn.cleanupComplete=true;
  }
}






const silentReminderLanguage = language => language ? `Use user lang as their prompt ask; default ${language}.` : 'Use user lang as their prompt ask.';


export function register(on) {

  const sendInvocations=new Map();
  const turns=new Map();
  let nativeBoundaries=0;
  const humanTurns=new HumanTurns();
  const completion=new TurnCompletion();
  const turnContexts=new Map();
  const agentContexts=new Map();

  const room=createRoom();

  const snapshots=new Map();

  const nativeUser=createNativeUser();
  const agentProgress=new Map(),activeCalls=new Map();
  const nativeIdleEvidence=context=>{
    const turn=completion.current(context),boundary=modReloadBoundary(turn);
    const current=()=>!isOff()&&completion.current(context)===turn&&turn?.cleanupComplete&&!turn.stopPending&&
      nativeBoundaries===0&&turns.size===0&&activeCalls.size===0&&!nativeFormOpen();
    if(boundary&&current())return{...boundary,current};
  };

  const permissionWaits=new WeakMap();
  let interactive=false;
  let syncContext,syncCheckedAt=0;
  const withTip=(message,response)=>[message,extraFacts(response),response.tip].filter(Boolean).join('\n');

  const receiptState={failures:0,code:undefined,text:undefined,told:undefined};
  const reloadCause=()=>receiptCause(receiptState);
  function reloadIdleEvidence(context){
    const turn=completion.current(context),idle=nativeIdleEvidence(context);
    const current=()=>{
      if(!idle?.current())return false;
      const pending=turn.pendingCompletion,confirmation=turn.pendingConfirmation;

      return !pending?.inFlight&&!confirmation?.inFlight&&((turn.finishedReceipts&&!confirmation)||pending?.rejected===true);
    };
    if(current())return{...idle,current};
  }


  const RECEIPT_NOTE="nxbridge: this window's message receipts failed 3+ times in a row; the partner may not know you saw its messages. Do not resend the messages.";

  const HOST_UPDATE_NOTE="nxbridge: Claude app was updated while this window ran; window identity unverifiable -> partner msgs + receipts fail; reload can't fix, don't call reload_plugins; tell user to reopen this window (/resume keeps session)";

  const receiptNote=e=>{const cause=receiptCause(receiptState);if(e.agentId||!cause||receiptState.told===cause)return;receiptState.told=cause;return cause==='host_update'?HOST_UPDATE_NOTE:RECEIPT_NOTE;};


  const RESTORED_NOTE='nxbridge: connection restored; calls refused in the previous turn did not run — resend them if still needed.';
  const restoredNotes=new WeakMap();


  let replyLinks={context:undefined,observed:[],linked:0};

  const linksFor=context=>{if(replyLinks.context!==context)replyLinks={context,observed:[],linked:0};return replyLinks;};
  on('classic.SessionStart',permissionObserved);
  on('classic.UserPromptSubmit',permissionObserved);
  on('classic.PreToolUse',permissionObserved);
  on('classic.Stop',async($,e,next)=>{
    let context,attempt;
    try{context=await captureContext($);attempt=completion.stop(context,e);await observePermission($,e);}catch{}
    let result;
    try{result=await next(e);}
    catch(error){
      if(attempt){
        closeTurnStop(attempt);
        try{await finishStoppedRoot($,context,completion,attempt.turn,receiptState,turns,turnContexts,agentProgress);}catch{}
      }
      throw error;
    }
    if(!attempt)return result;
    let checked;
    try{
      checked=await checkTurnStop($,completion,context,attempt,e,result,next.signal);
    }catch{
      closeTurnStop(attempt);
      if(result?.block&&!result?.preventContinuation)attempt.turn.completed=undefined;
      checked=result;
    }
    if(!checked?.block||checked?.preventContinuation)try{
      await finishStoppedRoot($,context,completion,attempt.turn,receiptState,turns,turnContexts,agentProgress);
    }catch{}
    return checked;
  });

  on('classic.StopFailure',async($,e,next)=>{
    let context,turn;
    try{
      context=await captureContext($);
      if(!e.agent_id&&!e.agent_transcript_path&&e.session_id===context.sessionId)turn=completion.current(context);
    }catch{}
    try{return await next(e);}
    finally{if(turn)try{
      if(await captureContext($)===context&&completion.current(context)===turn&&!turn.published){
        turn.failed=true;
        turn.completed=Date.now();
        turn.stopPending=turn.stop=undefined;
        progress(context,turn.id,'failed');
        const detail=e.error_details??e.error;
        if(typeof detail==='string'&&context.nativeHealth?.turnId===turn.id)context.nativeHealth.error=detail.slice(0,1200);

        if((e.error==='rate_limit'||e.error==='billing_error')&&context.nativeHealth?.turnId===turn.id)context.nativeHealth.providerFailureKind=e.error;

        const rejection=imageRejection(e.last_assistant_message);
        if(rejection&&context.nativeHealth?.turnId===turn.id)context.nativeHealth.imageRejection=rejection;
        await finishStoppedRoot($,context,completion,turn,receiptState,turns,turnContexts,agentProgress);
      }
    }catch{}}
  });

  on('session.measure',async($,e,next)=>{
    if(Array.isArray(e?.changed)&&e.changed.includes('rateLimits')){
      const at=Date.now();let context;
      try{context=await captureContext($);}catch{}
      observeRateLimits(context,e.rateLimits,at);
    }
    return next(e);
  });

  on('classic.PermissionRequest',async($,e,next)=>{
    const value=await healthFor($,{agentId:e.agent_id},turns,agentProgress);
    if(value&&e.session_id===value.context.sessionId){
      progress(value.context,value.turnId,'human',undefined,false);
      if(value.context.nativeHealth?.state==='needsHuman'&&value.context.nativeHealth.turnId===value.turnId){permissionWaits.set(value.context,(permissionWaits.get(value.context)??0)+1);try{await receipt($,'state',{state:'needsHuman',context:value.context},receiptState);}catch{}}
    }
    return next(e);
  });

  on('telemetry.log',{to:'collector',event:'tool_decision'},async($,e,next)=>{
    const value=activeCalls.get(e.attributes?.tool_use_id);
    if(currentProgress(value,turns)&&value.context===await captureContext($)&&['accept','reject'].includes(e.attributes?.decision)){
      progress(value.context,value.turnId,'progress');

      const waits=permissionWaits.get(value.context)??0;
      if(waits>0&&e.attributes?.source!=='config'){permissionWaits.set(value.context,waits-1);if(waits===1&&value.context.nativeHealth?.state==='running')try{await receipt($,'state',{state:'busy',context:value.context},receiptState);}catch{}}
    }

    try{const denied=await observeAutoDecision($,e.attributes);if(denied)await receipt($,'state',{state:'busy',context:denied},receiptState);}catch{}
    return next(e);
  });
  on('prompt.submit', async ($, e, next) => {
    nativeBoundaries++;
    try{


    const context=e.agentId?undefined:await captureContext($);
    const input=context?completion.prompt(context):undefined;
    const humanInput=context?humanTurns.begin(context):undefined;
    const source=await inputSource($,e),human=await humanPrompt($,e,source);

    const surface=humanOrigin(e,source);
    if(surface){
      observeUserSurface(surface);try{await publishFacts($,context);}catch{}
      if(context&&userOwnedContext(context)&&!isOff())try{
        const {forwarded_forms:forms}=await call($,'native-user-status',{context});
        if(await captureContext($)===context&&Array.isArray(forms)&&forms.length){
          const notes=forms.map(id=>`[nxbridge] A saved question needs the user in this window. Open the full form now with answer_question(request_id: ${id}, action: needs_user, rationale: "需要你决定已保存的问题"). Use the existing request.`);
          e={...e,context:[...(e.context??[]),...notes]};
        }
      }catch{}
    }
    if (human) {
      const note=receiptNote(e);if(note)e={...e,context:[...(e.context??[]),note]};
    }


    let images;
    if(human&&context&&humanInput&&!isOff()){({e,images}=await captureImages($,room,e));if(images){holdUploads(room,images);keepSnapshot(room,snapshots,humanInput,{context,images});}}



    let heldContext,entries=[];
    const attachHeld=async changed=>{
      if(changed.agentId||!hasHeld())return changed;
      try{heldContext=await captureContext($);entries=await takeHeld($,heldContext);}catch{return changed;}
      return entries.length?{...changed,context:[...(changed.context??[]),...entries.map(entry=>entry.text)]}:changed;
    };
    const wake=!!noticePickup(e);
    if(!wake)e=await attachHeld(e);
    const before=human?humanInput?.before:undefined;
    let result,ruleDelivery,restoredNote;
    try{result=await noticePrompt($,e,async changed=>{
      if(wake)changed=await attachHeld(changed);

      if(context&&!changed.turnId&&!isOff()&&await captureContext($)===context){
        try{ruleDelivery=await prepareInputMemberRules($,context);}catch{}
        if(ruleDelivery){
          if(context===await captureContext($)&&!isOff())changed={...changed,context:[...(changed.context??[]),ruleDelivery.text]};
          else{await rejectMemberRuleCarrier($,context,ruleDelivery);ruleDelivery=undefined;}
        }
      }
      if(context&&!changed.agentId&&restoredNotes.has(context)&&await captureContext($)===context&&!isOff()&&!next.signal?.aborted){
        const note=restoredNotes.get(context);
        if(note&&!note.carrying){
          note.carrying=true;restoredNote=note;
          changed={...changed,context:[...(changed.context??[]),RESTORED_NOTE]};
        }
      }
      return questionSubmit($,changed,next);
    },completion,input);}
    catch(error){if(restoredNote)restoredNote.carrying=false;if(images){snapshots.delete(humanInput);dropUploads(room,images,false);}if(ruleDelivery)await settleMemberRuleInput($,context,ruleDelivery);if(context)completion.dropped(context,input);if(humanInput&&!human)humanTurns.yieldTo(context,humanInput,e.text);if(entries.length)await settleHeld($,entries,heldContext,'unknown',userMessage(error));throw error;}
    if(restoredNote){
      if(result?.drop===undefined&&!next.signal?.aborted&&result?.context?.includes(RESTORED_NOTE))restoredNotes.delete(context);
      else restoredNote.carrying=false;
    }
    if(humanInput&&!human)humanTurns.yieldTo(context,humanInput,typeof result?.text==='string'?result.text:e.text);
    if(context&&result?.drop!==undefined)completion.dropped(context,input);
    if(ruleDelivery){
      if(result?.drop!==undefined)await rejectMemberRuleCarrier($,context,ruleDelivery);
      else await settleMemberRuleInput($,context,ruleDelivery);
    }
    if(entries.length){

      const entered=!result?.drop&&entries.every(entry=>result?.context?.includes(entry.text));
      await settleHeld($,entries,heldContext,result?.drop?'requeue':entered?'submitted':'unknown',result?.drop||entered?undefined:'通知正文未出现在宿主上下文回执中');
    }
    const accepted=human&&await captureContext($)===context&&humanTurns.submit(context,e,result,before,humanInput,humanOrigin(e,source));

    if(images&&(result?.drop!==undefined||typeof result?.text!=='string'||await captureContext($)!==context)){snapshots.delete(humanInput);dropUploads(room,images,false);}
    try{bindImages($,room,snapshots,humanTurns.takeBound());}catch{}
    if(accepted)await resumePrompt($,context,receiptState,accepted);
    return result;
    }finally{nativeBoundaries--;}
  }).catch(noticeFailure);
  on('tool.call', {tool:'AskUserQuestion'}, async ($,e,next)=>{

    return nativeFormCall($,e,next);
  }).catch(nativeFormFailure);
  on('tool.call',async($,e,next)=>{
    const questionOutcome=beginQuestionInvocation(e);


    if(e.agentId&&typeof e.tool==='string'&&e.tool.startsWith('mcp__plugin_nxbridge_codex__'))return{deny:'nxbridge fallback tools: root session only; subagent -> native SendMessage to nxbridge:<name> (subagent policy applies)'};
    const health=await healthFor($,e,turns,agentProgress),turnId=health?.turnId,work=!/receive_messages$/.test(e.tool??'');


    const own=isNativeForm(e),context=own&&!turnId?undefined:health?.context;
    const value=context&&(e.agentId?health:{context,turnId,toolId:e.tool_use_id});
    const bridgeSend=e.tool==='SendMessage'&&bridgeAddress(room,e.to);
    if(context&&turnId)completion.action(completion.current(context,turnId),e.tool,e.tool_use_id,bridgeSend);
    if(value&&e.tool_use_id)activeCalls.set(e.tool_use_id,{...value,delegation:['Agent','Task'].includes(e.tool)});
    if(context)progress(context,turnId,e.agentId?'progress':'tool_start',e.agentId?undefined:e.tool_use_id,work);
    if(context&&e.tool==='AskUserQuestion')progress(context,turnId,'human',undefined,false);
    if(context&&syncContext!==context){syncContext=context;syncCheckedAt=Date.now();}
    let result;
    try{result=await questionCall($,e,next,{outcome:questionOutcome,off:isOff,verifiedUserTurn:(context,turnId)=>userOwnedContext(context)&&humanTurns.attested(context,turnId)});}finally{if(e.tool_use_id)activeCalls.delete(e.tool_use_id);if(context&&turnId&&!e.agentId)completion.finished(completion.current(context,turnId),e.tool,bridgeSend);if(context&&(!e.agentId||currentProgress(health,turns)))progress(context,turnId,e.agentId?'progress':'tool_end',e.agentId?undefined:e.tool_use_id,work);}
    if(own)return result;
    if(!result?.deny){const note=receiptNote(e);if(note)result={...result,context:[...(result?.context??[]),note]};}

    if(!e.agentId&&!result?.deny&&hasHeld()){
      const heldContext=await captureContext($),entries=await takeHeld($,heldContext);
      if(entries.length){result={...result,context:[...(result?.context??[]),...entries.map(entry=>entry.text)]};await settleHeld($,entries,heldContext,'submitted');}
    }
    if(e.agentId||!context||result?.deny)return result;
    const now=Date.now();

    if(syncContext===context&&now-syncCheckedAt>=60000){
      syncCheckedAt=now;

      let usage;try{const tokens=(await $.session.usage())?.context?.tokens;if(Number.isFinite(tokens)&&tokens>0)usage={tokens,observedAt:Date.now()};}catch{}
      const compaction=compactions.get(context);
      try{const response=await call($,'tip-sync',{context,...(usage?{usage}:{}),...(compaction?{compaction}:{})});if(response.tip)result={...result,context:[...(result?.context??[]),response.tip]};}catch{}
    }

    if(turnId&&!next.signal?.aborted&&!isOff()){
      let delivery;
      try{
        delivery=await prepareToolMemberRules($,context,turnId);
        if(delivery){
          if(context===await captureContext($)&&!next.signal?.aborted&&!isOff())result={...result,context:[...(result?.context??[]),delivery.text]};
          else await rejectMemberRuleCarrier($,context,delivery);
        }
      }catch{if(delivery)await rejectMemberRuleCarrier($,context,delivery);}
    }
    if(restoredNotes.has(context)&&await captureContext($)===context&&!isOff()&&!next.signal?.aborted){
      const note=restoredNotes.get(context);
      if(note&&!note.carrying){
        restoredNotes.delete(context);
        result={...result,context:[...(result?.context??[]),RESTORED_NOTE]};
      }
    }
    return result;
  }).catch(questionFailure);
  on('tool.call', {tool:'mcp__nxbridge__select_partner'}, async ($, e, next) => pairingCall($, e, next));

  on('tool.call', {tool:'mcp__nxbridge__choose_partner'}, ($, e, next) => formationOpenCall($, e, next, interactive));
  on('tool.call', {tool:'mcp__nxbridge__partner_profile'}, partnerProfileCall);
  on('tool.call', {tool:'mcp__nxbridge__config'}, async ($, e, next) => configurationCall($, e, next));
  on('tool.call', {tool:'mcp__nxbridge__checkpoint'}, recoveryCall);
  on('tool.call', {tool:'mcp__nxbridge__read_messages'}, recoveryCall);
  on('tool.call', {tool:'mcp__nxbridge__recover_partner'}, recoveryCall);
  on('tool.call', {tool:'mcp__nxbridge__set_enabled'}, switchCall);
  on('tool.call', {tool:'mcp__nxbridge__reload_plugins'}, async ($, e, next) => reloadCall($, e, next, reloadCause));

  on('session.compact', async ($, e, next) => {
    const context=e.agentId?undefined:await captureContext($),before=context&&compactions.get(context);
    const result=await recoveryCompact($,e,next);
    if(context&&compactions.get(context)!==before)try{
      const activeTurn=turns.get('root');
      if(await compactMemberRules($,context,e.trigger==='auto'&&activeTurn?.context===context?activeTurn.turnId:undefined)&&
        context===await captureContext($)&&!isOff())await call($,'register',{context});
    }catch{}
    return result;
  });
  on('session.start', async ($, e, next) => {
    interactive=e.isInteractive===true;setPairingInteractive(interactive);

    try{await observeInteractive($,e.isInteractive===true?true:undefined);}catch{}
    turns.clear();
    turnContexts.clear();
    agentContexts.clear();
    agentProgress.clear();
    activeCalls.clear();

    try { setModVersion(JSON.parse(await $.fs.read($.plugin.root + '/.claude-plugin/plugin.json')).version,MOD_REVISION); } catch { setModVersion(undefined,MOD_REVISION); }
    let priorityStatus;
    try {
      profiles.clear();
      await questionStart($);
      await configurationStart($);
      await pairingStart($);
      await recoveryStart($);
      await reloadStart($);
      await switchStart($);
      await observeImageReceiver($);
      await $.command.register({ name: 'nxbridge', description: '查看成员状态或修改配置', argumentHint: '[pair|on|off [self|claude|codex|agy]|config list|get|set|unset|confirm]' });
      { const started=await call($, 'context-start');observeCapabilities(room,started,true);observeFormation(started,true); }
      const startedContext=await captureContext($);
      markContextStarted(startedContext);pruneMemberRules($,startedContext);

      $.clock.after(0,async()=>{try{if(!isOff())await tickRoster($,room);}catch{}});
      try { await observeInbound($);await observeProfile($); await observeDecision($); await publishFacts($,await captureContext($)); } catch {}
    } catch (error) { priorityStatus=error?.user_text;$.ui.status(userMessage(error)); }

      let strikes = 0;
      let monitoring = false;
      let checkingStatus = false;
      let inboundTicks = 0;
      let noticeFailureText,noticeDenied=false,shownStuckSession;
      const provided=new Map(),outageClaims=new Map();


      const awaitingMode=new Map();


      const retries=new Map();let failedNotice;
      const showFailure=(id,text)=>{noticeFailureText=text;noticeDenied=false;failedNotice=id;$.ui.status(priorityStatus??text);};
      const reportNotice=(id,state,error)=>{

        if(state==='cancelled'){provided.delete(id);retries.delete(id);return;}
        if(state==='retry'){
          const attempts=(retries.get(id)?.attempts??0)+1,wait=attempts<4?0:Math.min(60_000*2**(attempts-4),600_000);
          retries.delete(id);retries.set(id,{attempts,nextAt:Date.now()+wait});if(retries.size>32)retries.delete(retries.keys().next().value);
          provided.delete(id);

          if(attempts===4)showFailure(id,`运行时通知暂未送达：${error}（会自动重试）`);
          return;
        }
        if(state==='submitted'){retries.delete(id);if(failedNotice===id){failedNotice=undefined;noticeFailureText=undefined;}}
        provided.set(id,{state,error});if(provided.size>32)provided.delete(provided.keys().next().value);
        if(state==='submitted')return;

        noticeFailureText=`运行时通知${state==='denied'?'被宿主策略拒绝':'未确认'}${error?'：'+error:''}`;
        failedNotice=state!=='denied'?id:undefined;noticeDenied=state==='denied';
        $.ui.status(priorityStatus??noticeFailureText);
      };
      $.clock.every(15_000, async () => {
        if(monitoring)return;monitoring=true;
        try{

          const health=await read($,'monitor');
          const noticeContext=await captureContext($);
          const turn=completion.current(noticeContext);
          if(turn?.pendingConfirmation){
            await publishStopConfirmation($,completion,noticeContext,turn);
          }
          if(turn?.pendingCompletion){
            await publishTurnCompletion($,noticeContext,completion,turn,receiptState);
          }

          const pendingIds=new Set((health.notices??[]).map(notice=>notice.id));
          if(failedNotice&&!pendingIds.has(failedNotice)){failedNotice=undefined;noticeFailureText=undefined;}
          for(const id of retries.keys())if(!pendingIds.has(id))retries.delete(id);
          for(const notice of health.notices??[]){

            if(notice.id?.startsWith('broker-outage:')&&notice.claimedBy?.at!==undefined&&outageClaims.get(notice.id)!==notice.claimedBy.at){outageClaims.set(notice.id,notice.claimedBy.at);if(outageClaims.size>32)outageClaims.delete(outageClaims.keys().next().value);provided.delete(notice.id);}

            if(typeof notice.tier==='number'&&notice.tier<3)continue;

            if(provided.has(notice.id)&&!(notice.wake===true&&upgradeHeld(notice.id)))continue;
            if((retries.get(notice.id)?.nextAt??0)>Date.now())continue;
            if(awaitingMode.has(notice.id)){const seen=awaitingMode.get(notice.id),observed=noticeContext.nativePermission;if(!observed||observed.observedAt<=seen||!KNOWN_MODES.has(observed.mode))continue;awaitingMode.delete(notice.id);}

            provided.set(notice.id,{state:'queued'});if(provided.size>32)provided.delete(provided.keys().next().value);
            try{
              const result=await deliverNotice($,notice,noticeContext,(state,error)=>reportNotice(notice.id,state,error));

              if(result?.drop==='condition resolved before delivery'||result?.deferred===true)provided.delete(notice.id);
              if(result?.drop&&result.drop!=='condition resolved before delivery')reportNotice(notice.id,'denied',String(result.drop));
            }catch(cause){

              if(cause?.code==='permission_unknown'){provided.delete(notice.id);awaitingMode.set(notice.id,noticeContext.nativePermission?.observedAt??0);continue;}
              if(retryable(cause)){reportNotice(notice.id,'retry',preSubmitBusy(cause)?'数据库繁忙':userMessage(cause));continue;}
              reportNotice(notice.id,'unknown',userMessage(cause));
            }
          }
        }catch(error){debugLog($,'monitor loop',error);}finally{monitoring=false;}
      });
      $.clock.every(15_000, async () => {
        if(checkingStatus)return;checkingStatus=true;
        try{

        if(++inboundTicks>=8){inboundTicks=0;try{await observeInbound($);await observeProfile($);await observeDecision($);await publishFacts($,await captureContext($));}catch(error){debugLog($,'settings refresh',error);}}
        let status,context,contextFault;
        try {
          context=await captureContext($);
          status=await read($, 'status');
          if(await captureContext($)===context)completion.status(context,status);
          observeCapabilities(room,status);observeNativeRequests(nativeUser,status);
        } catch(error){
          if(error?.code==='stale_context')contextFault=error.user_text;
          if(error?.code==='stale_context'&&error.recoverable===true&&context?.contextStart===true&&!isOff()){
            const idle=nativeIdleEvidence(context);
            if(idle)try{
              const restored=await recoverContextRegistration($,context,idle.completedAt,()=>context.contextStart===true&&idle.current(),idle.blocker);
              if(restored?.human_message)contextFault=restored.human_message;
              if(restored?.context){
                markContextStarted(restored.context);pruneMemberRules($,restored.context);
                if(restored.refusedCalls)restoredNotes.set(restored.context,{carrying:false});
                observeCapabilities(room,restored.value,true);observeFormation(restored.value,true);room.nextRefreshAt=0;

                Object.assign(receiptState,{failures:0,code:undefined,text:undefined,told:undefined,lastError:undefined,observeRetries:[]});
                priorityStatus=undefined;$.ui.status(undefined);
                $.clock.after(0,async()=>{try{
                  if(await captureContext($)!==restored.context)return;
                  await observeInbound($);await observeProfile($);await observeDecision($);await publishFacts($,restored.context);
                  if(await captureContext($)===restored.context)await tickRoster($,room);
                }catch{}});
                return;
              }
            }catch{}
          }
        }
        const state = status?.paired ? status.partner?.state : undefined;
        strikes = !status || state === 'offline' ? strikes + 1 : 0;

        if(status?.disabled===true){priorityStatus=OFF_TEXT;$.ui.status(OFF_TEXT);return;}
        const stuck=status?.stuck_session_result;
        if(stuck?.id&&stuck.id!==shownStuckSession&&typeof stuck.line==='string'&&stuck.line){
          $.ui.toast(stuck.line);shownStuckSession=stuck.id;
        }
        const integration=integrationText(status);
        const reload=integrationText(status,true);
        if(context&&await captureContext($)===context)await serviceReload($,context,reloadIdleEvidence(context),reloadCause,status,'status');
        const managedContextHold=status?.partner?.claude_context_hold?.zh??status?.members?.find(member=>member.claude_context_hold?.zh)?.claude_context_hold.zh;
        const permission=status?.permission_guidance??status?.partner?.permission_guidance;
        const permissionAdvisory=permission?.state==='class_mismatch'?permissionText(permission):undefined;
        const launchIssue=status?.integrationIssues?.find(issue=>(issue?.code??issue)==='launch_failed');
        const recovery=recoveryText(status?.partner?.recovery,'Codex')??selfRecoveryText(status?.self?.recovery);

        const bar=statusBar(status);
        const legacyAdmission=admissionText(status?.delivery_admission,permission);
        const activeApproval=Number.isInteger(status?.delivery_admission?.inbound?.held)&&status.delivery_admission.inbound.held>0?legacyAdmission:undefined;
        const partnerApproval=state==='needsHuman'&&status.partner?.delivery_wait?.state==='needs_human'?humanWaitText(status.partner.delivery_wait):undefined;
        const userAction=partnerApproval??activeApproval??nativeRequestsText(nativeUser)??barText(bar?.user)??(!status ? undefined
          : !status.paired && status.pair_lost ? lostStatusText(status.pair_lost)
          : status.partner?.enabled === false ? 'Codex 的 nxbridge 已关闭，不会向它投递或拉起它（输入 /nxbridge on codex 打开）'
          : status.paused ? '配对已暂停（运行 nxbridge resume' + (status.self?.id ? ' --member ' + status.self.id : '') + ' 恢复）'
          : status.self?.state === 'paused' ? '本窗口已暂停（中断后，发消息即恢复）'
          : state === 'paused' ? pausedText(status.partner)
          : launchIssue&&!recovery ? launchFailedText(launchIssue)
          : state === 'needsHuman' ? 'Codex 等待人工处理（到 Codex 窗口查看）'
          : legacyAdmission??(permissionAdvisory?undefined:permissionText(permission)));
        const ownFault=contextFault??status?.self?.claude_context_hold?.zh??receiptState.text??ownReloadText(status);
        const actionable=managedContextHold??(!status ? (strikes >= 2 ? '获取不到 nxbridge 状态，后台服务可能停了：持续 2 分钟会自动请一个 AI 处理（也可自己运行 nxbridge bootstrap）' : undefined)

          : autoModeText(status.self?.claude_auto_mode) ? autoModeText(status.self.claude_auto_mode)


          : status.partner?.hosting?.delivery_hold?.code !== 'profile_pending_takeover' && profileHeldText(status.partner?.partner_profile) ? profileHeldText(status.partner.partner_profile)
          : hostingText(status.partner?.hosting) ? hostingText(status.partner.hosting)

          : recovery ? recovery
          : firstPromptText(status.partner?.delivery_wait) ? firstPromptText(status.partner.delivery_wait)
          : status.waiting_context ? 'Codex 新对话还没开始，消息在等待（在该 Codex 窗口发一条消息后送达）'

          : incidentText(status) ? incidentText(status)

          : providerText(status.partner?.health) ? providerText(status.partner.health)
          : completionGuardStatus(status) ? completionGuardStatus(status)
          : waitText(status.partner?.delivery_wait) ? waitText(status.partner.delivery_wait)
          : integration ? integration
          : status.partner?.health?.state === 'networkRetrying' ? `Codex 网络重连中${status.partner.health.retry?.attempt !== undefined ? '，第 ' + status.partner.health.retry.attempt + '/' + status.partner.health.retry.max + ' 次' : ''}（运行 nxbridge status 查看）`

          : status.partner?.health?.state === 'silent' ? (status.partner.health.progressEvidence === false ? 'Codex 的进度暂时无法观测，不代表卡住（运行 nxbridge status 查看）' : 'Codex 长时间没有进展，原因未知（运行 nxbridge status 查看）')
          : status.partner?.health?.state === 'failed' ? failedText(status.partner.health)

          : permissionRecheckText(status.partner) ? permissionRecheckText(status.partner)

          : hostingHoldText(status.partner?.hosting) ? hostingHoldText(status.partner.hosting)
          : strikes >= 8 ? 'Codex 离线超过 2 分钟（运行 nxbridge status 查看）'

          : undefined)??barText(bar?.info);
        const informational=status?permissionChangeText(status.partner)||status.partner?.partner_profile?.tier_notice?.message:undefined;

        priorityStatus=userAction??ownFault;
        $.ui.status(priorityStatus??(noticeFailureText&&!(noticeDenied&&actionable)?noticeFailureText:actionable??permissionAdvisory??informational??reload));

        if(status&&status.disabled!==true&&interactive&&!turns.has('root')&&nextNativeRequest(nativeUser))$.clock.after(0,async()=>{try{await popNativeRequest($,nativeUser,await captureContext($),()=>!turns.has('root')&&!isOff());}catch{}});

        if(status&&status.disabled!==true)$.clock.after(0,async()=>{try{await retryObserves($,receiptState);}catch{}try{await publishImageReceiver($,!turns.has('root'));}catch{}try{await tickRoster($,room);}catch{}});
        }finally{checkingStatus=false;}
      });
    return next(e);
  });

  on('prompt.compose', async ($, e, next) => {
    if(!isOff()&&Array.isArray(e.traits)&&!e.traits.some(trait=>trait==='analysis'||trait==='teammate'))try{
      await observeComposedMemberModel($,await captureContext($),e.model);
    }catch{}
    return next(e);
  });

  on('prompt.context', async ($, e, next) => {
    const result=await next(e);
    if(isOff())return result;
    try{
      const context=await captureContext($),block=await prepareFirstMemberRules($,context);
      if(block&&!isOff()&&context===await captureContext($))return{...result,blocks:[...result.blocks,block]};
    }catch{}
    return result;
  });



  on('prompt.attachment', { type: 'silent_turn_reminder' }, async ($, e, next) => {
    if(isOff()||e.agentId)return next(e);
    const result = await next(e);
    if(typeof result?.text!=='string'||!result.text.trim())return result;
    let language;
    try{const value=await $.settings.read({key:'language'});if(typeof value==='string'&&value.trim())language=value.trim();}
    catch{                   }
    return { ...result, text: `${result.text} ${silentReminderLanguage(language)}` };
  });

  on('command.run', { command: 'nxbridge' }, async ($,e) => {
    try { if(SWITCH_COMMAND.test(e.args?.trim()??''))return await switchCommand($,e);
      return /^pair(?:\s|$)/.test(e.args?.trim()??'')?await formationCommand($,e):await configurationCommand($,e); }
    catch (error) { return { text: userMessage(error) }; }
  });

  on('command.run',{command:'effort'},async($,e,next)=>{
    await beginEffortCommand($,e.args??'');
    const result=await next(e);
    scheduleProfileRead($);
    return result;
  });
  on('command.run',{command:'model'},async($,e,next)=>{const result=await next(e);await refreshMemberRulesModel($);scheduleProfileRead($);return result;});

  on('tool.call', { tool: 'ListAgents' }, async ($, e, next) => {
    const result = await next(e);
    if(isOff())return result;
    try {

      const context=await captureContext($);
      const [state,rosterState] = await Promise.allSettled([call($, 'status', {context, model_view: true }),roomEnabled(room)?currentRoster($,room):undefined]);
      const roster=rosterState.status==='fulfilled'?rosterState.value:undefined;
      if(state.status==='rejected'){

        noteReadFailure('status',state.reason,context);debugLog($,'ListAgents status',state.reason);
        try{$.ui.toast('成员状态暂时读不到');}catch{}
        if(result?.result&&typeof result.result.listing==='string')return withListing(result,result.result.listing+[...(roster?.lines??[]),'member status unavailable'].map(note=>'\n'+note).join(''));
        return result;
      }
      const status=state.value;
      observeCapabilities(room,status);




      const projection=roomProjection(status);
      const inRoom = !status.paired && (!!projection || canonicalRoom(roster));
      const line = status.paired
        ? `codex peer: ${ADDRESS}, state ${status.partner.state}${status.partner.context_state?', '+status.partner.context_state:''}${status.partner.health ? ', native=' + status.partner.health.state : ''}${profileText(status.partner) ? ', ' + profileText(status.partner) : ''}${status.partner.delivery_mode==='daemon-direct' ? ', delivery daemon-direct (wakes while that Codex window is open; receipt still required)' : ''}${status.partner.delivery_mode==='daemon-pull' ? ', delivery daemon-pull (no wake; idle needs user input in that Codex window'+(status.partner.delivery_wait?.pending ? ', '+status.partner.delivery_wait.pending+' waiting' : '')+')' : ''}${status.paused ? ', pair paused' : ''}${status.partner.delivery_wait?.open_command ? ', needs ' + humanAskModel(status.partner.delivery_wait) + ': user runs "' + status.partner.delivery_wait.open_command + '" in project terminal' : ''}${status.partner.delivery_wait?.reason === 'awaiting_first_prompt' ? ', codex window has no conversation yet: user types once there' : ''}${(status.permission_guidance ?? status.partner.permission_guidance) ? ', permission ' + (status.permission_guidance ?? status.partner.permission_guidance).state : ''}${status.partner.native_issue ? ', last native issue ' + status.partner.native_issue.kind + ' (tool fact, not task outcome)' : ''}${status.partner.recovery?.state ? `, managed recovery ${status.partner.recovery.state}${status.partner.recovery.attempts_used !== undefined ? ' ' + status.partner.recovery.attempts_used + '/' + status.partner.recovery.attempts_max + (status.partner.recovery.extra_used ? '+1' : '') : ''}${status.partner.recovery.precondition ? ' (' + status.partner.recovery.precondition + ')' : ''}${status.partner.recovery.user_step ? ', user step `' + status.partner.recovery.user_step + '`' : ''} incident ${status.partner.recovery.incident_id}` : ''}. send via SendMessage; member ${status.self?.member_id}, conversation ${status.self?.session_id}, pair ${status.pair_id}`
        : inRoom ? undefined
        : status.window_recovery&&typeof status.notice==='string' ? status.notice
        : status.pair_lost ? lostModelLine(status.pair_lost)
        : formationSupport()===true ? "no room for this window yet (other windows' rooms not shown); first SendMessage to nxbridge:all forms a room w/ every enabled member host (user picks sessions in a native form)"
        : `codex peer: none for this window (pairs of other windows not shown); first SendMessage to ${ADDRESS} pairs on demand`;

      const members=projection?projection.lines.filter(item=>typeof item==='string'&&item):rosterLines(roster);

      const enrollment=projection?undefined:status.agy_enrollment?.status_text?.en,formation=projection?undefined:status.formation_plan?.message,outbound=status.outbound?.status_text?.en;
      const continuation=projection?[]:(status.problems??[]).filter(problem=>problem?.code==='continuation_pair_conflict'&&typeof problem.en==='string').map(problem=>problem.en);
      if (result && result.result && typeof result.result.listing === 'string') {

        return withListing(result,result.result.listing + (line === undefined ? '' : '\n' + line + (status.paired && hostingModel(status.partner?.hosting) ? '; ' + hostingModel(status.partner.hosting) : '')) + [...members,...continuation,...[enrollment,formation,outbound].filter(value=>typeof value==='string'&&value),...noteLines(status)].map(note => '\n' + note).join(''));
      }
      return result;
    } catch { return result; }
  });

  on('tool.call', { tool: 'SendMessage' }, async ($, e, next) => {
    if(isMonitorRecipient(e.to))return{result:{success:false,message:'runtime monitor is not a recipient; act on facts or tell user',display:'运行时监测不是收件人'}};


    const to=typeof e.to==='string'?e.to.trim():e.to;


    const address=roomEnabled(room)?parseAddress(to):undefined;

    if(address?.invalid)return{result:{success:false,message:`not sent: no recipient in '${to}'; member addresses -> ListAgents`,display:'地址有误，未发送'}};
    if(address||typeof to==='string'&&to.toLowerCase()===ADDRESS)e={...e,to:ADDRESS};
    else if(typeof to==='string'&&/^nxbridge\s*:/i.test(to))return{result:{success:false,message:`not sent: no recipient '${to}'; partner address is ${ADDRESS}, resend to it`,display:`地址有误，未发送（搭档地址是 ${ADDRESS}）`}};
    if (e.to !== ADDRESS) return next(e);

    if(isOff())return{result:{success:false,message:'not sent: user turned nxbridge off in this window; if needed ask user to type /nxbridge on',display:'本窗口的 nxbridge 已关闭，未发送'}};
    const outcome=sendInvocations.get(e.tool_use_id)??invocation('send',e.tool_use_id);if(e.tool_use_id)sendInvocations.set(e.tool_use_id,outcome);


    const markers=roomEnabled(room)?parseMarkers(e.message,{room:true,images:imagesEnabled(room)}):undefined;
    if(markers?.emptyMarker)return{result:{success:false,
      message:markers.emptyMarker==='reply'?'[reply:<members>] needs at least one member. Use [reply] if any addressee may answer.':'[resolves:<id>] needs at least one request ID.',
      display:markers.emptyMarker==='reply'?'未发送：指定答复时请填写成员。':'未发送：处理请求时请填写请求编号。'}};
    const replyExpected=markers?markers.reply:typeof e.message==='string'&&REPLY_MARK.test(e.message);
    if(markers)e={...e,message:markers.message};
    else if(replyExpected)e={...e,message:e.message.replace(REPLY_MARK,'')};
    const roomFields=markers?roomSendFields(address,markers):{};


    if(markers?.images.length){
      try{await awaitUploads($,room,markers.images,next.budget?.remainingMs);}catch{}
      const failed=failedUploads(room,markers.images),pending=pendingUploads(room,markers.images);
      if(failed.length)return{result:{success:false,message:failedUploadText(failed),display:'图片上传失败，未发送（请重新粘贴图片）'}};
      if(pending.length)return{result:{success:false,message:pendingUploadText(pending),display:'图片还在上传，未发送'}};
    }
    if (!e.message&&!roomFields.resolves&&!roomFields.image_refs?.length) return { result: { success: false, message: 'nxbridge: msg body required (idle notify unsupported); partner state -> ListAgents', display: '未发送' } };
    let acceptedMessageId;

    const receiptId=committedMessageId;
    try {
      const context=await captureContext($),turnId=turns.get(e.agentId??'root')?.turnId;
      const agents = e.agentId ? await $.agent.list() : undefined;
      const links=e.agentId?undefined:linksFor(context),observed=links?.observed.length;
      const evidence=links?(observed>links.linked?links.observed[observed-1]:turnSource(undefined,context)):undefined;

      const original = await call($, 'send', { context,invocation:outcome, message: e.message, via: e.agentId, agents, callId: e.tool_use_id,turnId,...(evidence?{auto_reply_to:evidence.id,auto_reply_text:evidence.text}:{}),...(replyExpected?{reply_expected:true}:{}),...roomFields,...formationClientOptions() });
      acceptedMessageId=receiptId(original);
      const resolved=original?.status==='resolved'&&Array.isArray(original.resolved_request_ids)&&original.resolved_request_ids.length>0;
      if(links&&acceptedMessageId)links.linked=Math.max(links.linked,observed);

      if((await captureContext($))!==context)return{result:resolved?{success:true,message:original.model_text,display:'原对话已记录请求处理结果'}:{success:!!acceptedMessageId,message:`send result belongs to the previous conversation; check it there before retrying${acceptedMessageId?'; message_id='+acceptedMessageId:''}`,display:acceptedMessageId?'原对话的消息已保存':'对话已切换，请回原对话查看发送结果'}};
      if(original?.disabled===true)return{result:{success:false,message:original.message??'nxbridge is off in this window; message not sent',display:'本窗口的 nxbridge 已关闭，消息未发送'}};
      if(resolved)return{result:{success:true,message:withTip(original.model_text,original),display:original.user_text}};

      if(original?.status==='formation_required')return{result:await formationSend($,original,{interactive:interactive&&!e.agentId,agentId:e.agentId,requestId:e.tool_use_id,invocation:outcome})};

      if(original?.status==='sent'&&original.persisted===true&&acceptedMessageId)
        return{result:{success:true,message:withTip(roomSendText(original)??`saved for delivery; message_id=${acceptedMessageId}; do not resend`,original),display:'消息已保存，等待成员接收'}};
      const selected = original&&await choosePartner($,original,interactive&&!e.agentId,true,true,outcome);
      acceptedMessageId??=receiptId(selected);

      const pairWarning = selected?.status==='paired' ? pairPermission(selected.permission_guidance) : undefined;
      if(pairWarning)try{$.ui.toast(pairWarning.user);}catch{}
      const response={...selected,...(selected?.status==='paired'?{status:'queued'}:{}),...(acceptedMessageId?{message_id:acceptedMessageId}:{})};

      if(response.status==='pick_in_chat')return{result:{success:false,message:'not sent yet (held until pairing); '+pickInChat(response)+'; original message sends after commit, do not resend',display:'等你告诉 Claude 要配哪个 Codex 窗口'}};
      if(response.status==='no_pair_options')return{result:{success:false,message:'not sent: '+pairingModelResult(response)+(response.pairing_code?'; original message sends after pairing by code, do not resend':''),display:noPairOptionsText(response)}};
      if(!acceptedMessageId){
        if(['selection_required','bootstrap_required','launch_precondition','lineage_held'].includes(response.status)&&response.selection_id)
          return{result:{success:false,message:response.status==='selection_required'?selectionModelJson({...response,persisted:false}):`${response.message??'draft pending'}; selection_id=${response.selection_id}; no message receipt yet; do not resend the draft`,display:response.user_text??(response.reason==='pair_lost'?'原配对已断开，等待选择恢复或新建':'原消息暂留草稿，等待配对或后台就绪')}};
        if(response.status==='selection_declined'||response.status==='unpaired')
          return{result:{success:false,message:response.message??'No message was sent.',display:'配对未完成，消息未发送'}};
        return{result:{success:false,message:`send outcome unknown; no committed message receipt; check status and do not resend while the original may still commit${e.tool_use_id?'; request_id='+e.tool_use_id:''}`,display:'发送结果未确认：消息可能已经送出，不会自动重发。'}};
      }


      if(response.status==='selection_required'&&response.reason==='hosting')return{result:{success:true,message:withTip(`saved, NOT delivered: partner Codex window closed (pair kept); ask user: continue original session in bg / wait for window / new partner / unpair; commit user's answer via select_partner selection_id=${response.selection_id} action=adopt|wait|create|unpair; never choose yourself; do not resend; message_id=${response.message_id}${hostingModel(response.hosting)?'; '+hostingModel(response.hosting):''}`,response),display:'消息已保存：搭档的 Codex 窗口已关闭，等你选择怎么处理'}};

      if((response.hosting?.verifying===true||response.hosting?.phase&&['window_closed','awaiting_window','adopting','verifying','releasing','blocked'].includes(response.hosting.phase))&&!['selection_required','selection_declined','bootstrap_required'].includes(response.status))return{result:{success:true,message:withTip(`saved, NOT delivered: ${hostingModel(response.hosting)}; delivers after hosting resolves; do not resend; message_id=${response.message_id??original.message_id}`,response),display:'消息已保存：'+(hostingText(response.hosting)??'等 Codex 会话接上后送达')}};
      if(['selection_required','selection_declined','bootstrap_required'].includes(response.status))return{result:{success:false,message:response.status==='selection_required'?selectionModelJson(response):response.message,display:response.status==='selection_required'?(response.reason==='pair_lost'?'原配对已断开，等待选择恢复或新建':'等待选择搭档'):response.status==='selection_declined'?'未配对，消息未发送':'请先在普通 PowerShell 运行 nxbridge bootstrap'}};      if(response.status==='starting')return{result:{success:true,message:withTip(`${response.message}; message_id=${response.message_id}`,response),display:'消息已保存，正在启动搭档'}};



      if(response.status==='queued'&&response.delivery_wait?.state==='context_changing'&&response.delivery_wait.reason==='native_context_changed'){
        const wait=response.delivery_wait;
        return{result:{success:true,message:withTip(`saved, NOT delivered: same-project Codex likely switched to a newer conversation; old session ${wait.name?'"'+wait.name+'" ':''}(${wait.session_id??'unknown'}) not woken; tell user: type nxbridge pair in the conversation they want, or type once in the old session; never auto-forwarded; do not resend; message_id=${response.message_id}`,response),display:`消息已保存但未送达：这个项目开了新的 Codex 对话，原会话${waitName(wait)}暂不唤醒`}};
      }


      if(response.delivery_wait?.reason==='awaiting_first_prompt'){
        const wait=response.delivery_wait;
        return{result:{success:true,message:withTip(`saved, NOT delivered: Codex window ${wait.name?'"'+wait.name+'" ':''}has no conversation yet (official API needs a thread); tell user to type once in that Codex window, then it delivers automatically; not a permission issue; do not resend; message_id=${response.message_id}`,response),display:`消息已保存：Codex 窗口${waitName(wait)}还没开始对话，先在那个窗口输入一句后送达`}};
      }
      if(['waiting_native_input','waiting_native_interaction'].includes(response.status)){
        const wait=response.delivery_wait??{},idle=response.status==='waiting_native_input';
        return{result:{success:true,message:withTip(`${response.message??'saved'}; NOT delivered/observed: shared-daemon Codex ${wait.name?'"'+wait.name+'" ':''}(session ${wait.session_id??'unknown'}) cannot be woken; ${idle?'picks up only after user types in that Codex window':'picks up at its next native interaction'}; tell user: type "nxbridge pickup" in that Codex window to collect (marked as pickup only, not an answer or approval)${wait.resume_command?'; if that window is closed, user first runs "'+wait.resume_command+'" in a terminal in the project dir to reopen the same session':''}; do not resend; message_id=${response.message_id}`,response),display:idle?`消息已保存但未送达：到 Codex 窗口${waitName(wait)}输入 nxbridge pickup 即可取件${resumeHint(wait)}`:`消息已保存，等 Codex 窗口${waitName(wait)}下一次交互时取件`}};
      }
      if(response.status&&response.status!=='queued'&&response.status!=='observed'&&response.status!=='starting'){


        if(response.delivery_wait?.state==='needs_human'&&response.delivery_wait.open_command){
          const wait=response.delivery_wait;
          return{result:{success:false,message:withTip(`${response.message}; Codex waits for ${humanAskModel(wait)}; tell user: run "${wait.open_command}" in a terminal in this project dir to answer it in the original session; never auto-approved; persisted=true, do not resend; message_id=${response.message_id}`,response),display:`消息已保存：Codex${waitName(wait)}在等你${humanAsk(wait) ?? "处理"}，在项目目录终端运行 ${wait.open_command} 处理`}};
        }
        const displays={blocked:'消息已保存，投递受阻；恢复后自动通知',unverified:'消息已保存，运行时可达性未确认',unknown:'消息已保存，提交结果不明；不会自动重发',paused:'消息已保存，正在暂停或等待人工处理',held:'消息已保存，宿主暂扣',refused:'消息已保存，宿主拒收',expired:'消息已过期'};
        return{result:{success:false,message:withTip(`${response.message}; persisted=true, delivery_state=${response.delivery_state}; do not resend; message_id=${response.message_id}`,response),display:displays[response.status]??'消息已保存，未确认已读'}};
      }

      const roomText=markers&&(address&&!address.legacy||(rosterSize(room)??0)>=3)?roomSendText(response):undefined;
      if(roomText)return{result:{success:true,message:withTip(roomText+(pairWarning?'; '+pairWarning.model:''),response),display:(response.status==='observed'?'已确认原生上下文或回信':'消息已保存并排队，未确认已读')+(pairWarning?'。'+pairWarning.user:'')}};

      return { result: { success: true, message: withTip(`${response.message??'saved; queued for delivery; read not confirmed'}; message_id=${response.message_id}${pairWarning?'; '+pairWarning.model:''}`,response), display: (response.status==='observed'?'已确认原生上下文或回信':'消息已保存并排队，未确认已读')+(pairWarning?'。'+pairWarning.user:'') } };
    } catch (error) {
      return{result:sendFailure(outcome,error)};
    }
  }).catch(($, e, next) => {



    if (isMonitorRecipient(e.to) || typeof e.to === 'string' && /^nxbridge\s*:/i.test(e.to.trim())) return{result:sendFailure(sendInvocations.get(e.tool_use_id)??invocation('send',e.tool_use_id),next.error,true)};
    if (!next.called) return next(e);
    throw next.error;
  });

  on('session.receive', async ($, e, next) => {

    const roomReceipt = messageReceipt(e.text);
    const inRoom = roomEnabled(room) || (roomPending(room) && (!!roomReceipt || isRoomWire(e.text)));

    const ids = ['peer', 'peer-send-message'].includes(e.origin?.kind) ? receiptIds(e.text, inRoom && !roomReceipt) : [];
    if (ids.length) {

      const fromMode = /from-mode="([^"]*)"/.exec(e.text)?.[1];
      const hold = predictedHold(await captureContext($), fromMode);

      if (!inRoom || roomReceipt || hold) {
        await observeIds($, room, receiptState, ids, { state: 'observed', ...(hold ? { admission: 'approval_required' } : {}), ...(roomReceipt ? { room_receipt: roomReceipt } : {}), ...(inRoom && !roomReceipt && hold ? { room_credential: true } : {}) });
      }
    }

    return next(e);
  });

  on('session.append', async ($, e, next) => {
    const context=await captureContext($);
    const result = await next(e);
    const settled=settledToolIds(result);for(const id of settled)sendInvocations.delete(id);retireQuestionInvocations(settled);
    if(!isOff())try{await recordMemberRulesRow($,context,e,result);}catch{}

    try{
      const folded=foldedText(e,result),rootTurn=turns.get('root');
      if(folded&&attestedHuman(e,await inputSource($,e))&&rootTurn?.turnId&&rootTurn.context===context&&humanTurns.fold(context,folded,rootTurn.turnId))bindImages($,room,snapshots,humanTurns.takeBound());
    }catch{}
    observeEffortAppend($,e,result,context);
    const evidence=await questionAppend($, e, result,context);
    if (evidence) {
      const turn=completion.current(context);
      if(turn&&turnSource(undefined,context)?.id===evidence.id)turn.partnerMessageId=evidence.id;
      linksFor(context).observed.push(evidence);
    }

    const text = appendedText(e, result), roomReceipt = messageReceipt(text), inRoom = roomEnabled(room) || (roomPending(room) && (!!roomReceipt || isRoomWire(text))), ids = receiptIds(text, inRoom && !roomReceipt);

    const queuedRoomAttachment = inRoom && (result?.message?.type === 'attachment' || e.message?.type === 'attachment');
    if (ids.length && !queuedRoomAttachment) {

      const rootTurn = turns.get('root');
      const rowUuid = typeof e.uuid === 'string' && e.uuid ? e.uuid : undefined;
      const receiptToken = typeof result?.origin?.msg_id === 'string' && result.origin.msg_id ? result.origin.msg_id : typeof e.origin?.msg_id === 'string' && e.origin.msg_id ? e.origin.msg_id : undefined;
      const rows = inRoom ? { ...(rowUuid ? { item_id: rowUuid } : {}), ...(receiptToken ? { receipt_token: receiptToken } : {}), ...(rootTurn?.turnId && rootTurn.context === context ? { turn_id: rootTurn.turnId } : {}) } : {};
      await observeIds($, room, receiptState, ids, { state: 'contextObserved',context,...(roomReceipt ? { room_receipt: roomReceipt } : {}),...rows });
    }
    return result;
  });

  on('agent.spawn', async ($, e, next) => {
    const context=await captureContext($);
    const expanded=e.prompt.includes('nxref:')?await call($,'ref-expand',{text:e.prompt,context}):undefined;
    const changed=expanded&&expanded.text!==e.prompt;


    if(changed&&e.resume!==undefined)return{deny:'nxref is not expanded when continuing an existing subagent; resend with the needed text inline'};
    const result=await next(changed?{...e,prompt:expanded.text}:e);

    if(result?.agentId){
      agentContexts.delete(result.agentId);agentContexts.set(result.agentId,context);
      if(agentContexts.size>256)agentContexts.delete(agentContexts.keys().next().value);
      const value=activeCalls.get(e.tool_use_id);
      if(value?.delegation&&currentProgress(value,turns))agentProgress.set(result.agentId,value);else agentProgress.delete(result.agentId);
    }
    return result;
  }).catch(($, e, next) => next.called ? next(e) : { deny: next.error?.code==='stale_context'?modelMessage(next.error):referenceDeny(modelMessage(next.error)) });

  on('tool.call', {tool:'Agent'}, async ($,e,next)=>{
    let tip;
    if(typeof e.prompt==='string')try{

      const response=await call($,'tip-agent',{text:e.prompt,callId:e.tool_use_id,turnId:turns.get(e.agentId??'root')?.turnId,via:e.agentId,agents:e.agentId?await $.agent.list():undefined});tip=response.tip;
    }catch{}
    const result=await next(e);
    return tip&&!result?.deny?{...result,context:[...(result.context??[]),tip]}:result;
  });

  on('turn.step', async function* ($, e, next) {
    const health=await healthFor($,e,turns,agentProgress),context=health?.context,turnId=health?.turnId;
    const turn=context&&turnId?completion.current(context,turnId):undefined;
    const inputChunks=new Map();
    if(context&&!context.nativeHealth)startProgress(context,turnId,false);
    if (!e.agentId) {
      if(!isOff()){
        const ruleContext=context??await captureContext($);
        try{if(await confirmMemberRulesStep($,ruleContext,e)&&!isOff()&&ruleContext===await captureContext($))await call($,'register',{context:ruleContext});}catch{}
      }
      const session = await $.session.id(), profile = { model: e.model, effort: e.effort ?? null };
      if(ownedProfileContext(context)&&e.effort!==undefined&&(context.nativeProfile?.effortUnverified||context.nativeProfile?.runtimeEffort!==null)){context.nativeProfile={...context.nativeProfile,model:e.model,runtimeEffort:e.effort,effortUnverified:false,observedAt:Date.now()};}
      if (JSON.stringify(profiles.get(session)) !== JSON.stringify(profile)) {
        if (await receipt($, 'state', { state: 'busy', ...profile },receiptState)) profiles.set(session, profile);
      }
    }
    try{for await(const chunk of next(e)){if(context&&(!e.agentId||currentProgress(health,turns))){streamProgress(context,turnId,chunk);completion.step(turn,chunk,inputChunks);}yield chunk;}}
    catch(error){if(context&&!e.agentId){progress(context,turnId,'failed');if(context.nativeHealth?.turnId===turnId)context.nativeHealth.error=String(error).slice(0,1200);}throw error;}
    finally{if(turn&&[...inputChunks.values()].includes(false))turn.covered=false;}
  });

  on('turn.start', async ($, e, next) => {
    const startedAt=Date.now();

    nativeBoundaries++;
    let context;
    try{context=await captureContext($);}finally{nativeBoundaries--;}
    const previous=!e.agentId?completion.current(context):undefined;
    if(previous?.completed!==undefined&&!previous.cleanupComplete&&previous.id!==e.turnId)cleanupTurn(context,previous.id,undefined,turns,turnContexts,agentProgress);
    if(e.turnId){turns.set(e.agentId??'root',{turnId:e.turnId,context});turnContexts.set(e.turnId,context);}
    questionTurn(e);
    if (!e.agentId){
      completion.start(context,e,startedAt);
      const turn=completion.current(context,e.turnId),partner=turnSource(undefined,context);
      if(turn&&partner)turn.partnerMessageId=partner.id;
      const human=humanTurns.start(context,e,startedAt);
      try{bindImages($,room,snapshots,humanTurns.takeBound());}catch{}
      permissionWaits.delete(context);startProgress(context,e.turnId);
      if(human)await receipt($,'prompt',{context,...human},receiptState);
      await receipt($, 'state', { state: 'busy',context },receiptState);
    }
    return next(e);
  });
  on('turn.complete', async ($, e, next) => {
    const context=e.turnId?turnContexts.get(e.turnId)??(e.agentId?agentContexts.get(e.agentId):undefined):await captureContext($);
    const result = await next(e);
    if(!context)return result;
    if(!e.agentId)try{
      if(await finishMemberRulesTurn($,context,e.turnId)&&context===await captureContext($)&&!isOff())await call($,'register',{context});
    }catch{}
    const turn=!e.agentId&&e.turnId?completion.current(context,e.turnId):undefined;
    await questionComplete($, e,context);
    if (e.agentId && !e.isAborted) try {
      const rows = await $.session.messages({ agentId: e.agentId });
      const final = Array.isArray(rows) && rows.findLast(m => m.role === 'assistant');
      const text = e.answer ?? final?.text;
      if (text?.trim() && (e.answer !== undefined || !final.toolUses?.length)) await call($, 'ref-capture', { agent_id: e.agentId, text, agents: await $.agent.list(),context });
    } catch {}
    if(turn){
      turn.completed=Date.now();turn.aborted=e.isAborted===true;
      await finishRoot($,context,completion,turn,receiptState);
    }else if (!e.agentId&&humanTurns.current(context,e.turnId)&&await captureContext($)===context){progress(context,e.turnId,e.isAborted?'paused':'ready');await receipt($, 'state', { state: e.isAborted ? 'paused' : 'ready',context },receiptState);}

    if(!turn||turn.published){
      cleanupTurn(context,e.turnId,e.agentId,turns,turnContexts,agentProgress);
      if(turn){
        turn.cleanupComplete=true;
        if(await captureContext($)===context)await serviceReload($,context,reloadIdleEvidence(context),reloadCause);
      }
    }
    return result;
  });
  on('session.end', async ($, e, next) => {
    nativeBoundaries++;
    try{
      const context=await captureContext($);
      const ending=(!e.sessionId||e.sessionId===context.sessionId)&&markContextEnd(context,e.reason);
      if(ending){humanTurns.clear(context);completion.clear(context);questionReset();try { await call($, 'context-end',{context,reason:ending}); } catch {}}
      const result=await next(e);
      if(ending&&await $.session.id()!==context.sessionId)try{const started=await call($,'context-start');observeCapabilities(room,started,true);observeFormation(started,true);room.nextRefreshAt=0;const fresh=await captureContext($);markContextStarted(fresh);await observeInbound($);await observeProfile($);await observeDecision($);await publishFacts($,fresh);}catch{}
      return result;
    }finally{nativeBoundaries--;}
  });
}
