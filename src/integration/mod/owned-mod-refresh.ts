import type {CooperationMembership} from '../../shared/room-model.js';
import type {Endpoint,ModelProfile,Peer} from '../../types.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {approvalDuration,claudePermissionClass} from '../../hosts/claude/claude-inbound.js';
import {CLAUDE_RESUME_FLAG_HOLD,claudeResumeFlagCopy} from '../../hosts/claude/claude-resume.js';
import {CLAUDE_OLD_MOD_STEP} from './mod-reload.js';

type SourceGeneration=Pick<Endpoint,'epoch'|'bindingEpoch'>&{pid:number;procStart:string};
export type ModStopActuator=
  |{kind:'native';launchId:string;handle:string}
  |{kind:'child';launchId:string;worker:{pid:number;startedAt:string}};
interface RefreshPermissions {
  mode?:string;
  permission:Exclude<Peer['permission'],'unknown'>;
  bash?:NonNullable<Endpoint['nativeDecision']>['bash'];
  rule?:string;
  inbound:Exclude<NonNullable<Endpoint['nativeInbound']>['policy'],'unknown'>;
  approvalMs?:number|null;
}
export interface OwnedModRefresh {
  targetRevision:string;
  sessionId:string;
  roomId:string;
  membershipId:CooperationMembership['membershipId'];
  scope:string;
  source:SourceGeneration;
  affinity?:{configHome:string;executable?:string;profileId?:string;modelProfile?:ModelProfile};
  nativeLaunchId?:string;
  workerLaunchId?:string;
  launchPendingSince?:number;
  launchOutcomeUnknown?:true;
  replacement?:SourceGeneration;
  servingPriorMod?:SourceGeneration;
  permissions?:RefreshPermissions;
  phase:'waiting'|'stopping'|'stopped'|'launching'|'verifying'|'ready'|'failed';
  committed?:true;
  recoveryId?:string;
  stopAttempts?:number;
  stopHandle?:string;
  stopActuator?:ModStopActuator;
  retryAt?:number;
  retries?:number;
  at:number;
  startedAt?:number;
  code?:string;
  failureSource?:'not_stopped'|'running'|'exit_unverified'|'exited';
  failureCause?:string;

  reason?:string;
}
interface SettingStore {setting<T>(key:string):T|undefined;setSetting(key:string,value:unknown):void}
const key=(id:string)=>'modReloadRestart:'+id;

export function ownedModRefresh(store:SettingStore,peer:Peer,membership:CooperationMembership|undefined):OwnedModRefresh|undefined{
  if(peer.host!=='claude'||peer.owner!=='nxbridge'||!membership)return;
  const value=store.setting<OwnedModRefresh>(key(peer.id));
  if(value&&(value.targetRevision===MOD_REVISION||value.committed&&value.phase!=='ready')&&
    value.sessionId===peer.sessionId&&value.roomId===membership.id&&value.membershipId===membership.membershipId)return value;
}

export function writeOwnedModRefresh(store:SettingStore,id:string,value:OwnedModRefresh|null):void{store.setSetting(key(id),value);}
export function pendingOwnedModStop(store:SettingStore,id:string):OwnedModRefresh|undefined{
  const value=store.setting<OwnedModRefresh>(key(id));
  if(value?.committed&&modStopUnsettled(value))return value;
}
export function modLaunchUnsettled(value:OwnedModRefresh|undefined):boolean{
  return !!value?.committed&&(value.launchPendingSince!==undefined||value.launchOutcomeUnknown===true||
    value.nativeLaunchId!==undefined||value.workerLaunchId!==undefined||value.phase==='launching');
}
export function pendingOwnedModLaunch(store:SettingStore,id:string):OwnedModRefresh|undefined{
  const value=store.setting<OwnedModRefresh>(key(id));
  return modLaunchUnsettled(value)?value:undefined;
}
export function matchesModSource(source:SourceGeneration,endpoint:Endpoint|undefined):boolean{
  return !!endpoint&&endpoint.epoch===source.epoch&&endpoint.bindingEpoch===source.bindingEpoch&&endpoint.pid===source.pid&&endpoint.procStart===source.procStart;
}

export function modStopUnsettled(value:OwnedModRefresh|undefined):boolean{
  return value?.phase==='stopping'||value?.phase==='failed'&&value.code==='claude_mod_stop_unconfirmed';
}

export function modOpenStopUnconfirmed(value:OwnedModRefresh):Copy{
  const step=failedStopStep(value)??{zh:'请稍后再运行同样的命令。',en:'Tell the user: run the same command again shortly.'};
  return{
    zh:'后台 Claude 正在为更新插件停止，还没确认它是否已退出，现在打开原会话不安全，这次没有打开。'+step.zh,
    en:'Background Claude is stopping for a plugin update and its exit is unconfirmed; opening the original session now is unsafe, so it was not opened. '+step.en,
  };
}

export function modRefreshPermissions(endpoint:Endpoint):RefreshPermissions|undefined{
  const mode=endpoint.nativePermission?.mode,kind=claudePermissionClass(mode),decision=endpoint.nativeDecision,inbound=endpoint.nativeInbound;
  if(!inbound||inbound.policy==='unknown')return;

  const permission=kind!=='unknown'?kind:decision?.bash==='allow'&&decision.rule===undefined?'bypass':undefined;
  if(!permission)return;
  const duration=inbound.policy==='default'?approvalDuration(inbound.dialogExpiry,inbound.dialogTimeoutMs):undefined;
  if(duration&&!duration.verified)return;
  return{...(kind!=='unknown'?{mode}:{}),permission,inbound:inbound.policy,
    ...(decision?{bash:decision.bash,rule:decision.rule}:{}),...(duration?{approvalMs:duration.ms??null}:{})};
}

export function matchModRefreshPermissions(expected:RefreshPermissions|undefined,current:RefreshPermissions|undefined):'same'|'changed'|'pending'{
  if(!expected?.permission||!expected.inbound||!current)return'pending';
  if(expected.inbound!==current.inbound||expected.permission!==current.permission||expected.approvalMs!==current.approvalMs)return'changed';
  if(expected.mode&&current.mode&&expected.mode!==current.mode)return'changed';

  if(expected.mode&&!current.mode&&expected.mode!=='bypassPermissions'&&expected.mode!=='bypass')return'pending';
  if(!expected.mode&&current.mode&&current.mode!=='bypassPermissions'&&current.mode!=='bypass')return'changed';
  if(expected.bash&&!current.bash)return'pending';
  if(expected.bash&&(expected.bash!==current.bash||expected.rule!==current.rule))return'changed';
  return'same';
}

type Copy={zh:string;en:string};
const reasons=new Map<string,Copy>([
  ['session_busy',{zh:'后台 Claude 可能还在工作或等审批',en:'The original background may still have work or approvals pending'}],
  ['claude_inbox_idle_unverified',{zh:'还没确认后台 Claude 已空闲',en:'A verified native idle snapshot is still pending'}],
  ['claude_inbox_scheduled_work',{zh:'后台 Claude 还有后台任务或定时任务在运行，重启会中断它们，所以先等它们结束',en:'Background or scheduled work is still running'}],
  ['claude_inbox_delivery_unsettled',{zh:'后台 Claude 还有消息没处理完',en:'The original session has unsettled deliveries'}],
  ['question_pending',{zh:'后台 Claude 还有待答复的提问',en:'The original session has unfinished questions'}],
  ['runtime_workload_active',{zh:'后台 Claude 可能还在工作或等审批',en:'The original background may still have work or approvals pending'}],
  ['runtime_workload_unverified',{zh:'还没确认后台 Claude 的工作状态',en:'The native process workload is unverified'}],
  ['claude_inbox_owner_unverified',{zh:'还没确认 nxbridge 能安全管理这个后台 Claude 进程',en:'Native background ownership is unverified'}],
  ['claude_attachment_unverified',{zh:'还没核实是否有人正接入这个后台 Claude，暂不自动重启，期间继续用旧版插件工作',
    en:'Whether someone is attached to this background Claude is unconfirmed; automatic restart is held and the old plugin keeps working meanwhile'}],
  ['claude_pty_session_unverified',{zh:'还没核对后台 Claude 的控制进程和原会话历史，暂不自动重启',
    en:'The background Claude controller has not been matched to the original session history; automatic restart is held'}],
  ['claude_launch_unverified',{zh:'还没确认 nxbridge 能安全管理这个后台 Claude 进程',en:'Native background ownership is unverified'}],
  ['claude_session_unverified',{zh:'还没确认后台 Claude 的会话',en:'Native session registration is unverified'}],
  ['claude_idle_stop_unverified',{zh:'还没确认能否安全停止后台 Claude',en:'The original background cannot yet be verified safe to stop'}],
  ['claude_idle_stop_unsupported',{zh:'这个版本的 Claude 不支持在空闲时安全停止后台会话',en:'This Claude background does not support stopping at a verified idle point'}],
  ['claude_mod_stop_unconfirmed',{zh:'还没确认后台 Claude 已停止',en:'The native stop outcome is unverified'}],
  ['process_record_changed',{zh:'后台 Claude 的会话或进程在更新途中变了',en:'The native session connection or ownership changed'}],
  ['session_changed',{zh:'后台 Claude 的会话或进程在更新途中变了',en:'The native session connection or ownership changed'}],
  ['cli_missing',{zh:'找不到 Claude 程序（claude 命令）',en:'The native Claude launcher could not be found'}],
  ['session_not_found',{zh:'在原配置目录里找不到这个 Claude 会话',en:'This Claude session was not found in its original configuration directory'}],
  ['original_home_changed',{zh:'Claude 恢复时使用了不同的配置目录',en:'The Claude resume used a different configuration directory'}],
  ['resume_identity_mismatch',{zh:'还没确认重启后的 Claude 接续的是原会话',en:'It is unverified whether the resumed Claude is the original session'}],
  ['plugin_unavailable',{zh:'重启后的 Claude 还没连上 nxbridge',en:'The new inbox connection for the same session has yet to register'}],
  ['claude_mod_permission_changed',{zh:'重启后的 Claude 权限或跨会话消息接收设置和原来不一样',en:'Native permissions or inbound policy differ from the original session'}],
  ['claude_bypass_disabled',{zh:'重启后的 Claude 权限或跨会话消息接收设置和原来不一样',en:'Native permissions or inbound policy differ from the original session'}],
  ['claude_inbound_restricted',{zh:'重启后的 Claude 权限或跨会话消息接收设置和原来不一样',en:'Native permissions or inbound policy differ from the original session'}],
  ['claude_mod_relaunch_unconfirmed',{zh:'还没确认重启后的 Claude 已加载新版插件',en:'The updated plugin has yet to be verified on the new connection'}],
  ['claude_mod_launch_failed',{zh:'Claude 启动失败',en:'The native launch is confirmed to have failed'}],
  ['claude_mod_launch_identity_unverified',{zh:'还没确认这次启动的后台 Claude 会话',en:'The identity of this background Claude launch is unconfirmed'}],
  ['claude_mod_paused',{zh:'房间或成员已暂停',en:'The room or member is paused'}],
  ['claude_mod_takeover',{zh:'用户正在使用这个 Claude 会话',en:'A user is using this Claude session'}],
  ['claude_mod_needs_human',{zh:'后台 Claude 正等人工处理',en:'Background Claude is waiting for a user'}],
  ['claude_mod_connection_unverified',{zh:'还没确认当前 Claude 会话和插件状态',en:'The current Claude session and plugin status are unconfirmed'}],
  ['claude_mod_operation_pending',{zh:'后台 Claude 有一项操作还没完成',en:'An operation is still pending for this background Claude'}],
]);
const sourceFacts:Record<NonNullable<OwnedModRefresh['failureSource']>,Copy>={
  not_stopped:{zh:'本次没有停止后台 Claude',en:'This update did not submit a stop'},
  running:{zh:'后台 Claude 仍在运行',en:'The original background is still running'},
  exit_unverified:{zh:'还没确认后台 Claude 是否已退出',en:"The original background's exit is unconfirmed"},
  exited:{zh:'后台 Claude 已退出，消息已保留',en:'The original background exited and messages are retained'},
};
const permissionPending=new Set(['claude_mod_permission_unverified','claude_policy_unverified']);
const unknownReason={zh:'Claude 的操作结果未确认',en:"The native operation's outcome is unconfirmed"};
const later={zh:'后台 Claude 的插件新版本会在之后自动加载。',en:'The plugin update for background Claude will load automatically later.'};
const doctorStep={zh:'运行 nxbridge doctor 查看详情。',en:'Tell the user: run nxbridge doctor for details.'};
function terminalStopCommand(handle:string|undefined):string|undefined{
  if(handle&&/^[a-f0-9-]{8,36}$/i.test(handle))return 'claude stop '+handle;
}
function terminalStopStep(handle:string|undefined):Copy|undefined{
  const command=terminalStopCommand(handle);if(!command)return;
  return {zh:`如果它不需要继续运行，可在终端运行 ${command}，nxbridge 会随后用新版插件按原会话重启。`,
    en:`Tell the user: if it does not need to keep running, run ${command} in a terminal; nxbridge will then restart the original session with the updated plugin.`};
}
function failedStopStep(value:OwnedModRefresh):Copy|undefined{
  if(value.phase!=='failed'||(value.stopAttempts??1)<2)return;
  return terminalStopStep(value.failureSource==='running'?value.stopHandle:undefined)??doctorStep;
}


export function legacyOwnedModReloadStatus(handle?:string):{target_revision:string;status_text:Copy;user_step?:string;state?:never;hold_code?:never;reason?:never}{
  const step=terminalStopStep(handle);
  return {target_revision:MOD_REVISION,status_text:{
    zh:'后台 Claude 的旧版插件不报告重载结果，nxbridge 无法安全地自动重启它；它会继续用旧版插件工作，下次启动时自动加载新版。'+(step?.zh??''),
    en:"Background Claude's old plugin does not report reload results, so nxbridge cannot safely restart it automatically; it keeps working with the old plugin and loads the new version on its next start."+(step?' '+step.en:''),
  },...(step?{user_step:step.zh}:{})};
}
const waitingText=new Map<string,Copy>([
  ['claude_pty_session_unverified',{
    zh:'还没核实这个后台 Claude 的终端控制进程属于这个会话，暂不自动重启；期间继续用旧版插件工作，下次启动时自动加载新版。',
    en:'Its terminal controller is not yet verified as belonging to this session, so automatic restart is held; the old plugin keeps working meanwhile and the new one loads on its next start.',
  }],
  ['claude_inbox_scheduled_work',{
    zh:'后台 Claude 的插件有新版本，但它还有后台任务或定时任务在运行，现在重启会中断这些任务。它先继续用旧版插件工作，等后台任务结束、定时任务取消后，nxbridge 会自动重启它并接续原会话。',
    en:'A plugin update is available for background Claude. It is still running background or scheduled tasks, and a restart would interrupt them. It will keep working with the old plugin. After its background tasks finish and its scheduled tasks are canceled, nxbridge will restart it and resume the original session.',
  }],
  ['claude_mod_paused',later],['claude_mod_needs_human',later],
  ['claude_mod_takeover',{zh:'这个会话正在前台窗口里使用，切回后台后会自动更新。',en:'This session is in use in a foreground window. The plugin will update automatically after it returns to the background.'}],
]);
const silentWaiting=new Set(['claude_inbox_idle_unverified','claude_mod_connection_unverified','claude_mod_operation_pending']);
function refreshReason(code:string|undefined,waiting=false):Copy|undefined{
  if(!code)return;
  if(!permissionPending.has(code))return reasons.get(code);
  return waiting?{zh:'正在等后台 Claude 报告权限和消息接收设置',en:'Waiting for verified native permissions and inbound policy from the original background'}:
    {zh:'还没确认重启后的 Claude 的权限和消息接收设置',en:'Native permissions and inbound policy on the new connection are unverified'};
}

export function modRefreshRecoveryReason(code?:string){
  const detail=refreshReason(code);
  return{code:detail?code:'claude_mod_restart_failed',reason:sourceFacts.exited.zh+'。'+(detail??unknownReason).zh};
}

export const MOD_RESUME_IDENTITY_HOLD='claude_mod_resume_identity_unverified';
export function modResumeIdentityText(configuredCommand:boolean,executableStamped:boolean):Copy{
  return{
    zh:'重启后台 Claude 时，启动命令返回了另一个会话，nxbridge 无法确认它是不是这次启动产生的，所以没有使用也没有结束它；原会话和消息都保留着，自动恢复暂停'+
      (!configuredCommand&&executableStamped?'，Claude 程序更新后会自动再试。':'。')+
      (configuredCommand?'请检查 nxbridge 配置的 Claude 启动命令（nxbridge config get hosts.claude.command 可查看），让它恢复时沿用原会话，改好后会自动继续。':''),
    en:'While restarting background Claude, the launch command returned a different session; nxbridge cannot confirm this launch created it, so it was neither used nor stopped. The original session and its messages are kept; automatic recovery is paused.'+
      (configuredCommand?" Tell the user: check nxbridge's configured Claude command (nxbridge config get hosts.claude.command) so it resumes the original session; nxbridge continues automatically once it changes.":
        executableStamped?' It retries automatically after the Claude program is updated.':''),
  };
}

export function modRefreshStatusView(value:OwnedModRefresh,memberName?:string,launchHandle?:string):{state:OwnedModRefresh['phase'];target_revision:string;since?:number;hold_code?:string;reason?:string;user_step?:string;status_text?:Copy}{
  const {phase,code,targetRevision,failureCause}=value;
  const progress={state:phase,target_revision:targetRevision,...(value.startedAt!==undefined?{since:value.startedAt}:{})};
  if(phase==='ready')return progress;
  if(code===CLAUDE_RESUME_FLAG_HOLD){
    const status_text=claudeResumeFlagCopy(value.reason??'',phase==='waiting'&&!value.committed);
    return{...progress,hold_code:code,reason:status_text.zh,status_text};
  }
  if(code==='claude_mod_update_not_loaded'&&value.servingPriorMod)return{...progress,hold_code:code,
    reason:'后台 Claude 重启后仍加载了旧版插件',user_step:CLAUDE_OLD_MOD_STEP.zh,status_text:{
      zh:'后台 Claude 已按原会话重启，但仍加载了旧版插件，可能是 Claude 的插件缓存没有更新；它会继续用旧版插件正常工作。'+CLAUDE_OLD_MOD_STEP.zh,
      en:'Background Claude restarted in the same session but still loaded the old plugin; the Claude plugin cache may be out of date. It keeps working with the old plugin. '+CLAUDE_OLD_MOD_STEP.en,
    }};
  if(modStopUnsettled(value)){
    const step=failedStopStep(value);
    if(step){
      return{...progress,hold_code:code,reason:'还没确认后台 Claude 已停止',user_step:step.zh,status_text:{
        zh:`后台 Claude 两次停止都没能确认结果，为免消息处理到一半被停掉，暂不给它投递；消息保留原状态。${step.zh}`,
        en:`Neither stop attempt for background Claude could be confirmed. Delivery is paused so a late stop cannot interrupt message handling. Messages keep their recorded state. ${step.en}`,
      }};
    }
    return{...progress,...(phase==='failed'?{hold_code:'claude_mod_stop_unconfirmed'}:{}),reason:'还没确认后台 Claude 已停止',status_text:{
      zh:'后台 Claude 正在为更新插件而停止，还没确认是否已停下；nxbridge 会继续确认，消息保留原状态。',
      en:'Background Claude is stopping for a plugin update. The stop is unconfirmed, and nxbridge will keep checking it. Messages keep their recorded state.',
    }};
  }
  const knownCode=refreshReason(code,phase==='waiting'),cause=failureCause??code;
  const hold_code=code?knownCode?code:phase==='failed'?'claude_mod_restart_failed':'claude_mod_restart_pending':undefined;
  const detail=(cause===code?knownCode:refreshReason(cause,phase==='waiting')??knownCode)??(code||phase==='failed'?unknownReason:undefined);
  if(phase!=='failed'){
    const base=modRefreshProgressText(phase);
    if(!detail)return{...progress,status_text:base};
    const status_text=phase==='waiting'&&code&&silentWaiting.has(code)?base:
      (phase==='waiting'&&code?waitingText.get(code):undefined)??{zh:`${base.zh}${detail.zh}。`,en:`${base.en} ${detail.en}.`};
    const step=phase==='verifying'?terminalStopStep(launchHandle):undefined;
    return{...progress,...(hold_code?{hold_code}:{}),reason:detail.zh,
      ...(step?{user_step:step.zh,status_text:{zh:status_text.zh+step.zh,en:status_text.en+' '+step.en}}:{status_text})};
  }

  const source=value.failureSource??(!value.committed?'not_stopped':code==='claude_mod_stop_unconfirmed'?'exit_unverified':
    code==='claude_mod_relaunch_unconfirmed'||code==='claude_mod_launch_failed'||code==='claude_mod_permission_changed'?'exited':undefined);
  const fact=source&&Object.hasOwn(sourceFacts,source)?sourceFacts[source]:undefined;
  const reason={zh:[fact?.zh,detail?.zh].filter(Boolean).join('。'),en:[fact?.en,detail?.en].filter(Boolean).join('. ')};
  if(source==='not_stopped'&&cause==='session_not_found')return{...progress,...(hold_code?{hold_code}:{}),reason:reason.zh,
    status_text:{zh:'后台 Claude 的插件有新版本，但找不到它的会话记录，重启后无法接续原会话，所以 nxbridge 不会为更新而重启它；它会继续用现在的插件工作。',
      en:'A plugin update is available for background Claude, but its session history is missing, so a restart could not resume the original session. nxbridge will not restart it for the update; it keeps working with its current plugin.'}};
  const unconfirmed=code==='claude_mod_stop_unconfirmed'||code==='claude_mod_relaunch_unconfirmed';
  const identified=(unconfirmed||code==='claude_mod_launch_identity_unverified')&&memberName;
  const step=source==='not_stopped'||unconfirmed?undefined:
    cause==='cli_missing'?{zh:'确认 Claude 已安装、claude 命令能在终端里运行。',en:'Tell the user: check that Claude is installed and that the claude command runs in your terminal.'}:
    cause&&['claude_mod_permission_changed','claude_bypass_disabled','claude_inbound_restricted'].includes(cause)?
      {zh:'在 Claude 的 /config 里检查权限模式和跨会话消息接收设置。',en:"Tell the user: check Claude's native permissions and inbound settings in /config."}:
      doctorStep;
  const remains=source==='not_stopped'?{zh:'它会继续用旧版插件工作，下次启动时自动加载新版。',en:'It will keep working with the old plugin and load the update automatically the next time it starts.'}:undefined;
  const reconcile=unconfirmed?{zh:'nxbridge 会继续确认它的状态，确认后自动处理。'+(source==='exited'?'':'消息保留原状态。'),
    en:'nxbridge will keep checking its state and act automatically once confirmed.'+(source==='exited'?'':' Messages keep their recorded state.')}:undefined;
  return{...progress,...(hold_code?{hold_code}:{}),reason:reason.zh,...(step?{user_step:step.zh}:{}),
    status_text:{zh:`后台 Claude${identified?`「${memberName}」（会话 ${value.sessionId}）`:''}的插件自动更新没有完成：${reason.zh}。${remains?.zh??reconcile?.zh??step?.zh??''}`,
      en:`background Claude${identified?` "${memberName}" (session ${value.sessionId})`:''}: automatic plugin update did not finish: ${reason.en}. ${remains?.en??reconcile?.en??step?.en??''}`}};
}

function modRefreshProgressText(phase:Exclude<OwnedModRefresh['phase'],'ready'|'failed'>):Copy{
  switch(phase){
    case'waiting':return{zh:'后台 Claude 的插件有新版本，等它空闲后会自动重启并接续原会话。',en:'background Claude: plugin update pending; nxbridge restarts it in the same session at a verified idle point. No action needed.'};
    case'stopping':case'stopped':case'launching':
      return{zh:'后台 Claude 正在重启以加载新版插件，重启后接续原会话。',en:'background Claude: restarting in the same session to load the updated plugin. No action needed.'};
    case'verifying':
      return{zh:'后台 Claude 已重启，正在确认新版插件已加载。',en:'background Claude: restarted; verifying the updated plugin loaded. No action needed.'};
  }
}
