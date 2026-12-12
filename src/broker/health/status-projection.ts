import type {Peer} from '../../types.js';
import {providerStatusCause} from '../../hosts/codex/codex-model-request.js';
import {hookTrustMessage} from '../../hosts/codex/codex-hook-trust.js';
import {configHookTrustMessage,hookRefreshIssueMessage,isStaleUserWindows,restartPauseStatus,staleUserWindowsMessage} from '../../hosts/codex/codex-hook-text.js';
import type {StaleUserWindow} from '../../hosts/codex/codex-hook-text.js';
import {formationStateText} from '../../integration/room-formation-view.js';
import {launchFailureText,memberOpenCommand,memberRecoveryHostingLines,recoveryAutoWait,recoveryOwnsLaunchStep,recoveryRecheckScheduled,roomMemberWindow,roomPauseStatusText,
  STATUS_EN,providerPauseStatusText,statusBarMore,stripStatusSelfPointer,type AgyEnrollmentView,type OpenCandidateMember,type StatusBarLines,type StatusProblem} from '../../integration/room-copy.js';
import type {AgyRoomStatus} from '../rooms/agy-runtime.js';
import type {DeliveryWait} from '../delivery/delivery-guidance.js';
import type {IncidentStatus} from './runtime-incidents.js';
import type {TurnHealth} from './turn-health.js';
import {applyStatusVisibility,statusProblemModelText,StatusQuietClock,visibleStatusProblems,type AutomaticStatusTiming} from '../../shared/status-visibility.js';

type Copy=Pick<StatusProblem,'zh'|'en'>;
export const STATUS_PROJECTION_TEXT={
  paused:(id:string):Copy=>({zh:roomPauseStatusText(id),en:`room paused; user runs nxbridge room resume --room ${id}`}),
  disabled:(host:Peer['host'],id:string):Copy=>({zh:`nxbridge 已关闭：不唤醒、不收新消息，已存着的消息保留（重新打开：在独立终端运行 nxbridge on ${host} --member ${id}）。`,en:"nxbridge off for this member: not woken, new msgs refused, queued kept; only the user can re-enable (AI can't)"}),
  delivery:(wait:DeliveryWait):Copy=>({zh:wait.message,en:`Codex delivery ${wait.state}${wait.reason?' ('+wait.reason+')':''}${wait.open_command?'; user can run '+wait.open_command:''}`}),
  claudeHuman:(open?:string):Copy=>open?
    {zh:`后台 Claude 在等你批准操作或回答问题：在独立终端运行 ${open} 转到前台处理。`,en:`background Claude awaits the user's approval/answer; user runs ${open}`}:
    {zh:'Claude 在等你批准操作或回答问题，请到它的窗口处理。',en:'Handle the pending approval or question in the native Claude window.'},
  profile:(status:string|undefined,message:string|undefined):Copy=>({zh:message??'模型设置还在核对，消息先存着，核对完会自动送出。',en:`member profile ${status??'unverified'}; delivery held`}),
  codexCause:(cause:Copy&{failed?:boolean}):Copy=>cause.failed?
    {zh:`这一轮失败：${cause.zh}`,en:STATUS_EN.failed(cause.en)}:
    {zh:`在等模型服务：${cause.zh}，正在自动重试。`,en:`Codex retrying: ${cause.en}`},
  failed:{zh:'这一轮失败了，原因不明。',en:STATUS_EN.failed('cause unknown')},
  reconnecting:{zh:'连接断了，正在自动重连。',en:'Network reconnecting.'},
  progressUnobserved:{zh:'暂时看不到最新进度（读不到最新一步，不代表卡住）。',en:'Latest progress could not be observed.'},
  silent:(minutes:number):Copy=>({zh:`已经 ${minutes} 分钟没有新进展，原因不明。`,en:'No recent progress observed; cause unknown.'}),
  completion:(zh:string,state:string|undefined,reason:string|undefined):Copy=>({zh,en:`completion guard: ${state??'unknown'}${reason?' ('+reason+')':''}`}),
  childCompletion:(zh:string):Copy=>({zh,en:'subagent completion unconfirmed'}),
  hosting:{zh:'原会话正在窗口和后台之间转交，消息先保留。',en:'The original session is being handed over between a window and the background. Messages are kept.'},
};
type Member=OpenCandidateMember&Parameters<typeof memberRecoveryHostingLines>[0]&{
  member_id:string;name:string;address:string;host:Peer['host'];owner?:Peer['owner'];state:Peer['state'];enabled:boolean;
  model?:string|null;effort?:string|number;
  health?:Pick<TurnHealth,'state'|'modelRequest'|'error'|'progressEvidence'|'retry'|'lastProgressAt'>&{turnId?:string};
  provider_pause?:Parameters<typeof providerPauseStatusText>[0];
  delivery_wait?:DeliveryWait;
  claude_context_hold?:Copy;
  mod_reload_restart?:{state?:string;hold_code?:string;user_step?:string;status_text?:Copy;since?:number};
  partner_profile?:{status?:string;delivery_held?:boolean;error?:{message?:string};at?:number};
  completion_guard?:{state?:string;reason?:string;user_text?:string;hold?:string;completed_at?:number};
  childCompletions?:{hold?:{reason?:string;observing?:boolean;at?:number}|null};
  pause_reason?:string;
  pauseReason?:string;
  pause_detail?:Parameters<typeof restartPauseStatus>[0];
};
interface IntegrationIssue {
  peerId?:string;code:string;scope?:string;owner?:string;message?:string;human_message?:string;model_message?:string;
  config_home?:string;trust?:'required'|'trusted'|'unknown';user_windows?:readonly {name:string;peer_id?:string}[];
  state?:string;error_code?:string;
  retry_command?:string;exit_command?:string;since?:number;
}
interface Projection {
  quietClock?:StatusQuietClock;
  room?:{id:string;paused:boolean}|null;
  selfId?:string;
  members:readonly Member[];
  continuation?:StatusProblem;
  incidents?:readonly IncidentStatus[];
  integrationIssues?:readonly IntegrationIssue[];
  formation?:Parameters<typeof formationStateText>[0]&{since?:number;plan_id?:string};
  agy?:AgyRoomStatus;
  agy_enrollments?:readonly AgyEnrollmentView[];
}
const transitionalLaunch=new Set(['formation_origin_disabled','formation_activation_held','formation_permission_changed']);
const userAgy=new Set(['agy_login_required','agy_unavailable','agy_protocol_version','agy_resume_unsupported']);
const automaticAgy=new Set(['agy_recovery_resetting','agy_recovery_active_tools','agy_idle_unverified']);
const retryingRecovery=new Set(['claude_start_pending','process_identity_unknown','launch_probe_unavailable','codex_socket_idle_unverified','runtime_workload_unverified']);
const automaticCompletion=new Set(['foreground_busy','notice_cooldown','notice_retry_held','foreground_tip_pending']);
const agyProblem=(agy:AgyRoomStatus,now:number)=>Boolean(agy.status_text)&&
  (agy.state!=='busy'||Boolean(agy.progress&&now-agy.progress.at>=600_000));


export function projectStatus(input:Projection,now=Date.now()):{problems:StatusProblem[];status_bar:StatusBarLines}{
  const ranked:{priority:number;problem:StatusProblem;timing?:AutomaticStatusTiming}[]=[],seen=new Set<string>();
  const add=(owner:StatusProblem['owner'],priority:number,copy:Copy|undefined,member_id?:string,timing?:AutomaticStatusTiming)=>{
    const zh=stripStatusSelfPointer(copy?.zh),en=copy?.en?.trim();
    if(!zh||!en)return;
    const key=JSON.stringify([member_id,zh]);
    if(seen.has(key))return;
    seen.add(key);ranked.push({priority,problem:{...(member_id?{member_id}:{}),owner,zh,en},timing});
  };
  const {room,agy,members}=input;
  if(input.continuation)ranked.push({priority:15,problem:input.continuation});
  if(room?.paused)add('user',20,STATUS_PROJECTION_TEXT.paused(room.id));
  for(const member of members){
    const id=member.member_id;
    const ownsAgy=agy?.memberId===id;
    const hasAgyRow=ownsAgy&&(agy.state!=='waiting_user'||agy.code)&&agyProblem(agy,now);
    if(hasAgyRow){
      const autoRetry=typeof agy.nextAt==='number'&&agy.nextAt>now;
      const user=member.enabled!==false&&(agy.state==='disabled'||userAgy.has(agy.code??'')||agy.state==='held'&&!autoRetry&&!agy.rearmPending&&!automaticAgy.has(agy.code??'')&&!agy.recoveryPossible);
      const handling=member.enabled!==false&&agy.state!=='disabled'&&(agy.rearmPending||
        !user&&(agy.state==='starting'||autoRetry||automaticAgy.has(agy.code??'')||agy.recoveryPossible));
      add(user?'user':'auto',user?40:140,agy.status_text,id,handling?{since:agy.since,until:autoRetry?agy.nextAt:undefined,hasTimeText:autoRetry}:undefined);
    }
    if(member.enabled===false){
      if(!ownsAgy||!agy.status_text)add('auto',170,STATUS_PROJECTION_TEXT.disabled(member.host,id),id);
      continue;
    }
    const pause=hasAgyRow?undefined:providerPauseStatusText(member.provider_pause,{now,member:{host:member.host,id}});
    add('auto',140,pause,id,{since:member.provider_pause?.observedAt,until:member.provider_pause?.resumeAt,hasTimeText:true});
    const wait=member.delivery_wait;
    if(wait&&wait.state!=='paused'){
      const user=wait.state==='needs_human';
      const handling=wait.state==='waiting_native_interaction'||wait.state==='context_changing'&&wait.reason!=='native_context_changed';
      add(user?'user':'auto',user?10:160,STATUS_PROJECTION_TEXT.delivery(wait),id,handling?{since:wait.since}:undefined);
    }else if(member.host==='claude'&&member.state==='needsHuman'){
      const open=member.takeoverCommand&&memberOpenCommand(member,{paused:room?.paused});
      add('user',10,STATUS_PROJECTION_TEXT.claudeHuman(open||undefined),id);
    }
    const recovery=member.recovery,hosting=member.hosting,refresh=member.mod_reload_restart;
    const rechecking=recovery?.state==='blocked'&&recoveryRecheckScheduled(recovery);
    const automaticRecovery=!recovery?.recycle&&(recovery?.state==='recovering'||Boolean(rechecking&&recoveryAutoWait(recovery?.precondition,recovery)));
    if(refresh?.status_text){
      const user=refresh.state==='failed'&&Boolean(refresh.user_step)||Boolean(refresh.user_step&&refresh.hold_code);
      add(user?'user':'auto',user?70:130,refresh.status_text,id,!user?{since:refresh.since}:undefined);
    }else if(!recoveryOwnsLaunchStep(recovery)){
      const failure=member.launch_failure?.code??member.launchFailure?.code;
      if(failure){
        const auto=transitionalLaunch.has(failure);
        add(auto?'auto':'user',auto?130:60,launchFailureText(failure,room?.id,member),id,
          failure==='formation_permission_changed'?{since:member.launch_failure?.at??member.launchFailure?.at}:undefined);
      }
    }
    add('user',70,member.claude_context_hold,id);
    if(recovery?.state){
      const zh=memberRecoveryHostingLines({...member,hosting:undefined}).join(' ');
      const auto=recovery.state==='recovering'||recovery.state==='blocked'&&recoveryAutoWait(recovery.precondition,recovery);
      const handling=automaticRecovery||rechecking&&retryingRecovery.has(recovery.precondition??'');
      add(auto?'auto':'user',auto?110:80,{zh,en:STATUS_EN.recovery(recovery.state,recovery.precondition,stripStatusSelfPointer(recovery.user_step))},id,
        handling?{since:recovery.since}:undefined);
    }
    if(hosting?.phase){
      const action=['blocked','window_closed','awaiting_window'].includes(hosting.phase);
      const handling=['adopting','releasing','verifying'].includes(hosting.phase);
      const zh=memberRecoveryHostingLines({...member,recovery:undefined}).join(' ');
      const copy=zh?{zh,en:STATUS_EN.hosting(hosting.phase,hosting.reason,stripStatusSelfPointer(hosting.user_step))}:handling?STATUS_PROJECTION_TEXT.hosting:undefined;
      add(action?'user':'auto',action?85:160,copy,id,
        handling?{since:hosting.since}:undefined);
    }
    const profile=member.partner_profile;
    if(profile?.delivery_held){
      const verifying=profile.status!=='failed';
      add(verifying?'auto':'user',verifying?160:95,STATUS_PROJECTION_TEXT.profile(profile.status,profile.error?.message),id,verifying?{since:profile.at}:undefined);
    }
    if((member.pause_reason??member.pauseReason)==='restart_incomplete'&&member.state==='paused'&&
        !input.integrationIssues?.some(issue=>issue.peerId===id&&issue.code==='hooks_refresh_pending')){
      add('auto',160,restartPauseStatus(member.pause_detail),id,automaticRecovery&&!member.pause_detail?{since:recovery?.since}:undefined);
    }
    const health=member.health;
    const cause=!pause&&member.host==='codex'&&providerStatusCause(health);
    if(cause)add('auto',150,STATUS_PROJECTION_TEXT.codexCause(cause),id,!cause.failed?
      {since:health?.retry?.since,clockKey:`model-retry:${id}:${health?.turnId??''}`} :undefined);
    else if(!pause&&health?.state==='failed'&&member.host!=='agy')
      add('auto',150,STATUS_PROJECTION_TEXT.failed,id);
    else if(!pause&&health?.state==='networkRetrying')
      add('auto',150,STATUS_PROJECTION_TEXT.reconnecting,id,{since:health.retry?.since});
    else if(!pause&&health?.state==='silent')
      add('auto',150,health.progressEvidence===false?STATUS_PROJECTION_TEXT.progressUnobserved:
        STATUS_PROJECTION_TEXT.silent(Math.max(0,Math.floor((now-health.lastProgressAt)/60_000))),id);
    const guard=member.completion_guard;
    if(guard?.user_text&&(guard.state!=='completed'||guard.reason!=='reported'))
      add('auto',180,STATUS_PROJECTION_TEXT.completion(guard.user_text,guard.state,guard.reason),id,
        guard.state==='pending'&&automaticCompletion.has(guard.hold??'')?{since:guard.completed_at,hasTimeText:true}:undefined);
    const child=member.childCompletions?.hold;
    if(child?.reason)add('auto',180,STATUS_PROJECTION_TEXT.childCompletion(child.reason),id,child.observing?{since:child.at}:undefined);
  }
  for(const issue of input.integrationIssues??[]){
    if(issue.code==='claude_mod_restart'||issue.code==='launch_failed'&&members.some(member=>member.member_id===issue.peerId&&
        (member.launch_failure||member.launchFailure)))continue;
    const member=members.find(value=>value.member_id===issue.peerId);
    if(issue.peerId&&(!member||!member.enabled))continue;
    const trusted=issue.code==='hooks_trust_required',restart=issue.code==='hooks_restart_required';
    let copy:Copy|undefined;
    if(trusted&&issue.config_home)copy={zh:configHookTrustMessage(issue.config_home,true),en:configHookTrustMessage(issue.config_home)};
    else if(restart&&isStaleUserWindows(issue)&&issue.config_home&&issue.user_windows){
      const windows=issue.user_windows.filter((window):window is StaleUserWindow=>'certainty'in window&&'recovery'in window);
      const args=[issue.config_home,issue.trust??'unknown',windows] as const;
      copy={zh:staleUserWindowsMessage(...args,true),en:staleUserWindowsMessage(...args)};
    }else if((trusted||restart)&&member&&member.owner){
      const peer={id:member.member_id,owner:member.owner};
      copy={zh:hookTrustMessage(peer,issue.code as 'hooks_trust_required'|'hooks_restart_required',true),en:hookTrustMessage(peer,issue.code as 'hooks_trust_required'|'hooks_restart_required')};
    }else if(issue.code==='hooks_refresh_pending'&&issue.error_code==='restart_incomplete'&&issue.retry_command){
      copy=restartPauseStatus(member?.pause_detail,issue.retry_command);
    }else if(issue.code==='hooks_refresh_pending'){
      const fact=issue as Parameters<typeof hookRefreshIssueMessage>[0];
      copy={zh:issue.human_message??hookRefreshIssueMessage(fact,true),en:issue.model_message??hookRefreshIssueMessage(fact)};
    }else if(issue.human_message??issue.message){
      copy={zh:(issue.human_message??issue.message)!,en:issue.model_message??issue.code};
    }
    const user=trusted||restart&&issue.owner==='user'||issue.code==='hooks_refresh_unavailable'||issue.error_code==='restart_incomplete'||
      issue.code==='hooks_refresh_pending'&&['held','bootstrap_required','service_outdated'].includes(issue.state??'');
    add(user?'user':'auto',user?30:135,copy,issue.peerId,!user?{since:issue.since}:undefined);
  }
  for(const incident of input.incidents??[]){
    const member=members.find(value=>value.member_id===incident.peerId);
    if(!member?.enabled)continue;
    const user=incident.state!=='recovering'&&incident.action?.owner==='user';
    const step=user?stripStatusSelfPointer(incident.action?.text):undefined;
    add(user?'user':'auto',user?100:165,{zh:step&&step!==incident.userText?incident.userText+'。'+step:incident.userText,en:incident.message},incident.peerId,
      !user&&['recovering','observing'].includes(incident.state)?{since:incident.since}:undefined);
  }
  const plan=input.formation;
  if(plan){
    const zh=formationStateText(plan,'zh'),en=formationStateText(plan,'en');
    const user=plan.status==='blocked'||plan.reason_code==='rules_codex_session_start_required';
    if(zh&&en)add(user?'user':'auto',user?90:170,{zh,en},undefined,plan.status==='queued'?{since:plan.since}:undefined);
  }
  for(const {owner,status_text,since} of input.agy_enrollments??[])add(owner,owner==='user'?90:170,status_text,undefined,owner==='auto'?{since}:undefined);
  const clocks=input.quietClock?.observe(input.room?.id??'unpaired',ranked.flatMap(row=>row.timing?.clockKey?[row.timing.clockKey]:[]),now);
  const problems=ranked.sort((a,b)=>a.priority-b.priority).map(({problem,timing})=>timing?
    applyStatusVisibility(problem,{...timing,since:timing.since??(timing.clockKey?clocks?.get(timing.clockKey):undefined)},now):problem);
  const shown=visibleStatusProblems(problems);
  const status_bar:StatusBarLines={};
  for(const owner of ['user','auto'] as const){
    const group=shown.filter(problem=>problem.owner===owner),p=group[0];
    if(!p)continue;
    const member=p.member_id&&members.find(value=>value.member_id===p.member_id);
    const text=member&&member.member_id!==input.selfId?`${member.name}：${p.zh}`:p.zh;
    const more=owner==='user'?shown.length-1:group.length-1;
    status_bar[owner==='user'?'user':'info']=text+(more?statusBarMore(more):'');
  }
  return{problems,status_bar};
}

export function roomStatusLines(room:NonNullable<Projection['room']>,selfId:string,members:readonly Member[],problems:readonly StatusProblem[]):string[]{
  const self=members.find(member=>member.member_id===selfId);
  const names=new Map(members.map(member=>[member.member_id,member.address]));
  return[
    STATUS_EN.room(room.id,room.paused,selfId,self?.host??'unknown'),
    ...members.filter(member=>member.member_id!==selfId).map(member=>STATUS_EN.member(member.address,member.host,
      roomMemberWindow(member),member.state,member.enabled,member.member_id,
      memberOpenCommand(member,{paused:room.paused}),member.model,member.effort)),
    ...problems.map(problem=>problem.member_id?`nxbridge:${names.get(problem.member_id)??problem.member_id}: ${statusProblemModelText(problem)}`:statusProblemModelText(problem)),
  ];
}
