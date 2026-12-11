import type { Peer } from '../../types.js';
import { codexView, claudeView } from './questions.js';
import {errors} from './model-error.js';
import {formationStateText,formationStatusProblem} from '../room-formation-view.js';
import type {StatusProblem} from '../room-copy.js';
import {statusProblemModelText} from '../../shared/status-visibility.js';
import {missingClaudeInboxModelText,missingCodexSocketModelText} from '../../broker/health/runtime-incidents.js';
import {UNREAD_TIP_LINE_PREFIX} from '../../broker/rooms/pending-projection.js';
import { displayTimestamp } from '../../shared/time.js';
import type { RuntimeAvailability } from '../../broker/health/contracts.js';
import type { IncidentStatus } from '../../broker/health/runtime-incidents.js';
import type { NativeIssue, TurnHealth } from '../../broker/health/turn-health.js';
import type { PairLoss } from '../../broker/pairing/pair-loss.js';
import type { PairCandidate } from '../../broker/pairing/pair-selection.js';
import type { ManagedIncident } from '../../broker/recovery/managed-recovery.js';
import type { CodexRecycleWork } from '../../broker/recovery/codex-recycle.js';
import type { ClaudeAutoFallback } from '../../hosts/claude/claude-auto-mode.js';
export { modelError, MODEL_ERROR_FALLBACK, referenceDeny } from './model-error.js';

export function modelPeerName(peer:Peer):string{
  return /^(?:nxbridge\s*[·:]\s*(?:codex|claude)\s*搭档|nxbridge-[0-9a-f-]{36})$/i.test(peer.name)?`nxbridge:${peer.host}`:peer.name;
}


export const retryClock=(at:number|undefined)=>at===0?at:displayTimestamp(at);
const atClockView=<T extends {at?:number|string}>(value:T)=>value.at===undefined?value:{...value,at:displayTimestamp(value.at)};

export const profileClockView=atClockView;
export const nativeIssueClockView=atClockView;

export function healthClockView(health:TurnHealth){
  const {deliveryTurn:_deliveryTurn,nativeStartedAt:_nativeStartedAt,...visible}=health;
  return {...visible,lastProgressAt:displayTimestamp(health.lastProgressAt),lastEventAt:displayTimestamp(health.lastEventAt),
    ...(health.observedProgressAt!==undefined?{observedProgressAt:displayTimestamp(health.observedProgressAt)}:{}),
    ...(health.retry?{retry:{...health.retry,since:displayTimestamp(health.retry.since)}}:{}),
    ...(health.modelRequest?{modelRequest:atClockView(health.modelRequest)}:{}),
    ...(health.nativeIssue?{nativeIssue:nativeIssueClockView(health.nativeIssue)}:{})};
}

export function incidentClockView(incident:IncidentStatus){
  return {...incident,since:displayTimestamp(incident.since),lastFailureAt:displayTimestamp(incident.lastFailureAt),
    ...(incident.retryAt!==undefined?{retryAt:displayTimestamp(incident.retryAt)}:{})};
}

export function pairLossClockView(loss:PairLoss){
  return {...loss,at:displayTimestamp(loss.at),
    ...(loss.replacement?{replacement:{...loss.replacement,next_at:retryClock(loss.replacement.next_at)}}:{})};
}

interface RecoverySummary {
  next_at?:number;
  recycle?:{since?:number;work?:CodexRecycleWork};
}
export function recoveryClockView<T extends RecoverySummary>(summary:T){
  const {recycle}=summary;
  return {...summary,...(summary.next_at!==undefined?{next_at:retryClock(summary.next_at)}:{}),
    ...(recycle?{recycle:{...recycle,since:displayTimestamp(recycle.since),
      ...(recycle.work?{work:{...recycle.work,lastProgressAt:displayTimestamp(recycle.work.lastProgressAt)}}:{})}}:{})};
}

export function modelRecoveryResult<T extends {incident?:ManagedIncident|null;recovery?:RecoverySummary}>(value:T){
  const {incident,recovery}=value;

  return {...value,...(incident?{incident:{...incident,openedAt:displayTimestamp(incident.openedAt),
    updatedAt:displayTimestamp(incident.updatedAt),nextAt:retryClock(incident.nextAt),attempts:incident.attempts.map(atClockView)}}:{}),
    ...(recovery?{recovery:recoveryClockView(recovery)}:{})};
}

export function integrationIssueClockView<T extends {code?:string;work_blocker?:{first_observed_at?:number}}>(issue:T){
  return issue.code==='hooks_refresh_pending'&&issue.work_blocker?.first_observed_at!==undefined
    ?{...issue,work_blocker:{...issue.work_blocker,first_observed_at:displayTimestamp(issue.work_blocker.first_observed_at)}}:issue;
}

export function pairCandidateClockView(candidate:PairCandidate){
  return {...candidate,observed_at:displayTimestamp(candidate.observed_at),
    activity_at:displayTimestamp(candidate.activity_at),opened_at:displayTimestamp(candidate.opened_at)};
}

function availabilityClockView(runtime:RuntimeAvailability){
  return {...runtime,checked_at:displayTimestamp(runtime.checked_at),
    ...(runtime.functionalSuccessAt!==undefined?{functionalSuccessAt:displayTimestamp(runtime.functionalSuccessAt)}:{}),
    ...(runtime.incident?{incident:incidentClockView(runtime.incident)}:{})};
}

const deliveryWaitClockView=<T extends {since?:number}>(wait:T)=>
  wait.since===undefined?wait:{...wait,since:displayTimestamp(wait.since)};

interface DeliveryClockFields {
  partner_runtime?:RuntimeAvailability;
  native_issue?:NativeIssue;
  delivery_wait?:{since?:number};
  launchFailure?:{at?:number};
  launch_precondition?:{at?:number};
  claude_auto_mode?:Omit<ClaudeAutoFallback,'source'>;
}


export function deliveryClockView<T extends DeliveryClockFields>(value:T){
  const {partner_runtime,native_issue,delivery_wait,launchFailure,launch_precondition,claude_auto_mode}=value;
  return {...value,...(partner_runtime?{partner_runtime:availabilityClockView(partner_runtime)}:{}),
    ...(native_issue?{native_issue:nativeIssueClockView(native_issue)}:{}),
    ...(delivery_wait?{delivery_wait:deliveryWaitClockView(delivery_wait)}:{}),
    ...(launchFailure?{launchFailure:atClockView(launchFailure)}:{}),
    ...(launch_precondition?{launch_precondition:atClockView(launch_precondition)}:{}),
    ...(claude_auto_mode?{claude_auto_mode:{...claude_auto_mode,at:displayTimestamp(claude_auto_mode.at),
      denied_at:displayTimestamp(claude_auto_mode.denied_at),
      ...(claude_auto_mode.phase_at!==undefined?{phase_at:displayTimestamp(claude_auto_mode.phase_at)}:{}),
      ...(claude_auto_mode.idle_at!==undefined?{idle_at:displayTimestamp(claude_auto_mode.idle_at)}:{})}}:{})};
}

export function modelSelectionResult<T extends DeliveryClockFields & {expires_at?:number;proof_deadline?:number;candidates?:PairCandidate[];pair_lost?:PairLoss}>(value:T){
  return {...deliveryClockView(value),...(value.expires_at!==undefined?{expires_at:displayTimestamp(value.expires_at)}:{}),
    ...(value.proof_deadline!==undefined?{proof_deadline:displayTimestamp(value.proof_deadline)}:{}),
    ...(value.candidates?{candidates:value.candidates.map(pairCandidateClockView)}:{}),
    ...(value.pair_lost?{pair_lost:pairLossClockView(value.pair_lost)}:{})};
}

export function modelCheckpointResult<T extends {registeredAt?:string}>(value:T){
  return value.registeredAt===undefined?value:{...value,registeredAt:displayTimestamp(value.registeredAt)};
}

export function modelConfigResult<T extends {expiresAt?:number}>(value:T){
  return value.expiresAt===undefined?value:{...value,expiresAt:displayTimestamp(value.expiresAt)};
}


export function modelToolResult(name:string,value:unknown):unknown{
  if(!value||typeof value!=='object')return value;
  const result=value as Record<string,any>;
  switch(name){
    case 'send_message':{


      if(result.status==='sent'&&typeof result.model_text==='string'&&Array.isArray(result.deliveries)){
        const {
          deliveries:_d,room_id:_r,topic_id:_t,in_reply_to:_ir,reply_source:_rs,new_topic:_nt,intent:_in,resolved_addressees:_ra,reused,tip,
          ...rest
        }=result;
        const cleanedTip=result.unread_pending&&typeof tip==='string'
          ?tip.split('\n').filter((line:string)=>!line.startsWith(UNREAD_TIP_LINE_PREFIX)).join('\n')
          :tip;
        return{...rest,...(cleanedTip?{tip:cleanedTip}:{}),...(reused?{reused:true}:{})};
      }
      return modelSelectionResult(result);
    }
    case 'choose_partner':case 'select_partner':return modelSelectionResult(result);
    case 'receive_messages':return result.partner_profile?{...result,partner_profile:profileClockView(result.partner_profile)}:value;
    case 'partner_profile':return profileClockView(result);
    case 'recover_partner':return modelRecoveryResult(result);
    case 'checkpoint':return modelCheckpointResult(result);
    case 'config':return modelConfigResult(result);
    case 'ask':case 'answer_question':return result.expires_at===undefined?value:{...result,expires_at:displayTimestamp(result.expires_at)};
    default:return value;
  }
}


function modelQuestions(questions:any[],selfId:string,host:string){
  return questions.filter(q=>['pending','awaiting_user','needs_user'].includes(q.status)).map(q=>{
    const asker=q.from===selfId,active=['pending','awaiting_user'].includes(q.status);
    return{request_id:q.request_id,status:q.status,role:asker?'asker':'respondent',
      ...(active||q.user_routing?{expires_at:displayTimestamp(q.expires_at)}:{}),
      ...(active&&!asker?{questions:(host==='claude'?claudeView:codexView)({items:q.questions,format:q.format} as any)}:{}),
      ...(q.user_routing?{user_routing:q.user_routing,user_routed:q.user_routed}:{}),
      ...(q.audience?{audience:q.audience}:{}),...(q.model_text?{model_text:q.model_text}:{}),
      ...(q.rationale?{rationale:q.rationale}:{}),...(q.message?{message:q.message}:{}),
    };
  });
}

export function modelStatus(status:any):Record<string,unknown>{
  const plan=status.formation_plan??status.self?.formation_plan;
  const enrollment=status.agy_enrollment??status.self?.agy_enrollment;
  const fallback=status.room?.kind==='room'&&Array.isArray(status.problems)?undefined:formationStatusProblem(plan,enrollment);
  const fallbackText=fallback&&statusProblemModelText(fallback);
  const formation=plan?{formation_plan:{...plan,...(enrollment?{}:{message:fallbackText??formationStateText(plan,'en')})}}:{};
  const rawRetirements:any[]=Array.isArray(status.retirements)?status.retirements:Array.isArray(status.capabilities?.retirements)?status.capabilities.retirements:[];
  const retirements=rawRetirements.filter((r:any)=>r&&typeof r.peerId==='string').map((r:any)=>({member_id:r.peerId,exhausted:Boolean(r.exhausted),...(typeof r.action==='string'?{retire_command:r.action}:{})}));
  const agy=status.agy?{...status.agy,...(status.agy.status_text?{status_text:{en:status.agy.status_text.en}}:{})}:undefined;
  const agyEnrollment=enrollment?{...enrollment,
    ...(enrollment.status_text?{status_text:{en:fallbackText??enrollment.status_text.en}}:{})}:undefined;
  const diagnostics={
    ...(status.problems?{problems:status.problems.map(({zh:_zh,...problem}:StatusProblem)=>({...problem,en:statusProblemModelText(problem)}))}:{}),
    ...(status.incidents?.length?{incidents:status.incidents.map(incidentClockView)}:{}),
    ...(status.degraded?.length?{degraded:status.degraded.map((failure:{retryAt?:number})=>({...failure,retryAt:retryClock(failure.retryAt)}))}:{}),
    ...(status.outageLedger?{outageLedger:status.outageLedger}:{}),
    ...(status.integrationIssues?.length?{integrationIssues:status.integrationIssues.map(integrationIssueClockView)}:{}),
  };
  if(status.room?.kind==='room')return{room:status.room,room_id:status.room_id,roster_revision:status.roster_revision,
    members:status.members?.map(({claude_context_hold,mod_reload_restart,health,recovery,delivery_wait,partner_profile,native_issue,takeoverCommand,...member}:any)=>({
      ...member,
      ...(claude_context_hold?{claude_context_hold:{en:claude_context_hold.en}}:{}),
      ...(mod_reload_restart?{mod_reload_restart:{...mod_reload_restart,status_text:mod_reload_restart.status_text?{en:mod_reload_restart.status_text.en}:undefined}}:{}),
      ...(health?{health:health.turnId?healthClockView(health.nativeIssue?.kind==='tool_failed'?{...health,nativeIssue:undefined}:health):health}:{}),
      ...(native_issue&&native_issue.kind!=='tool_failed'?{native_issue:nativeIssueClockView(native_issue)}:{}),
      ...(recovery?{recovery:recoveryClockView(recovery)}:{}),
      ...(delivery_wait?{delivery_wait:deliveryWaitClockView(delivery_wait)}:{}),
      ...(partner_profile?{partner_profile:profileClockView(partner_profile)}:{}),
      ...(takeoverCommand?{takeover:takeoverCommand,takeoverCommand}:{}),
    })),self_member_id:status.self_member_id,capabilities:status.capabilities,...diagnostics,
    ...(status.permission_edges?.length?{permission_edges:status.permission_edges}:{}),
    ...(status.room_notice_pending?{room_notice_pending:'Room notices are waiting for pickup via receive_messages.'}:{}),
    ...(status.lines?{lines:status.lines}:{}),...(status.native_requests?.length?{native_requests:status.native_requests}:{}),
    ...(status.outbound?{outbound:{recipients:status.outbound.recipients,recent:status.outbound.recent,
      status_text:{en:status.outbound.status_text.en}}}:{}),
    ...(agy?{agy}:{}),...(agyEnrollment?{agy_enrollment:agyEnrollment}:{}),...formation,
    ...(retirements.length?{retirements}:{}),
    ...(status.images?{images:status.images}:{}),...(status.questions?.length?{questions:modelQuestions(status.questions,status.self_member_id,
      status.members?.find((member:any)=>member.member_id===status.self_member_id)?.host)}:{}),
    ...(status.notes?.length?{notes:status.notes}:{})};
  if(status.identityIssues?.length)status={...status,integrationIssues:[...(status.integrationIssues??[]),...status.identityIssues]};
  const visible=(p:any)=>p?{...p,...(p.native_issue?.kind==='tool_failed'?{native_issue:undefined}:{}),...(p.health?.nativeIssue?.kind==='tool_failed'?{health:{...p.health,nativeIssue:undefined}}:{})}:p;
  status={...status,self:visible(status.self),partner:visible(status.partner)};

  status={...status,incidents:status.incidents?.map((incident:any)=>{
    if(!['claude_inbox_missing','codex_socket_target_missing','reply_socket_conflict'].includes(incident.code))return incident;
    const {userText:_userText,action,...facts}=incident,self=incident.peerId===status.self?.id;
    const host=incident.code==='codex_socket_target_missing'?'Codex':'Claude';
    const message=incident.state==='recovering'?(self?'Your '+host:host+' partner')+' transport is responding again; observing stability. Uncertain sends are not replayed.':incident.code==='claude_inbox_missing'?missingClaudeInboxModelText(self?status.self:status.partner,self):incident.code==='codex_socket_target_missing'?missingCodexSocketModelText(self?status.self:status.partner,self):'Claude reply listener address is occupied by another file; delivery is blocked before submission. Tell user to inspect the occupied path in nxbridge status; do not resend tasks.';
    return{...facts,message,...(action?{action:{owner:action.owner,text:message}}:{})};
  })};
  const peer=(p:any,self=false)=>({member_id:p.id,session_id:p.sessionId,enabled:p.enabled!==false,
    ...(p.claude_context_hold?{claude_context_hold:{en:p.claude_context_hold.en}}:{}),
    ...(p.rules_gap?{rules_gap:p.rules_gap}:{}),
    ...(p.partner_profile?{partner_profile:profileClockView(p.partner_profile)}:{}),
    ...(p.recovery?{recovery:recoveryClockView(p.recovery)}:{}),
    ...(p.context?{context_state:p.context.transitioning?'transitioning; msgs held until next verified context':'current',lineage_count:p.context.lineage.length}:{}),
    ...(!self||!['ready','busy'].includes(p.state)?{state:p.state}:{}),permission:p.permission,
    ...(p.permission_facts?{permission_facts:{...p.permission_facts,observed_at:displayTimestamp(p.permission_facts.observed_at)}}:{}),
    ...(p.model?{model:p.model}:{}),...(p.effort!==undefined?{effort:p.effort}:{}),
    ...(p.health?{health:healthClockView(p.health)}:{}),
    ...(p.native_issue?{native_issue:nativeIssueClockView(p.native_issue)}:{}),
    ...(p.delivery_mode?{delivery_mode:p.delivery_mode}:{}),...(p.delivery_wait?{delivery_wait:deliveryWaitClockView(p.delivery_wait)}:{}),
    ...(p.backgroundMode?{background_mode:p.backgroundMode,takeover:p.takeoverCommand}:{}),
    ...(p.retryBudget?.warning?{retryBudget:{requestMaxRetries:p.retryBudget.requestMaxRetries,streamMaxRetries:p.retryBudget.streamMaxRetries}}:{})});
  const questions=modelQuestions(status.questions??[],status.self.id,status.self.host);
  const outbound=status.delivery_admission?.outbound;
  const windowRecovery=status.window_recovery,pairLoss=status.pair_lost?pairLossClockView(status.pair_lost):undefined;
  const continuationNotice=windowRecovery?.continuation?(windowRecovery.state==='verifying'?
    "nxbridge is verifying whether this window continues an earlier session and its pairing. Drafts already saved for it are sent to the original partner once the window rejoins; don't resend them. Until verification finishes, don't create or pair members on your own; do so only on the user's explicit request.":
    status.problems?.find((problem:{code?:string})=>problem.code==='lineage_choice')?.en):undefined;
  const replacement=pairLoss?.replacement;
  return{paired:status.paired,...(status.capabilities?{capabilities:status.capabilities}:{}),...(status.notes?.length?{notes:status.notes}:{}),
    ...formation,
    ...(diagnostics.problems?{problems:diagnostics.problems}:{}),
    ...(retirements.length?{retirements}:{}),
    ...(status.promotion_hold?{promotion_hold:status.promotion_hold}:{}),
    ...(agyEnrollment?{agy_enrollment:agyEnrollment}:{}),
    ...(status.incidents?.length?{incidents:status.incidents.map(incidentClockView)}:{}),
    ...(status.degraded?.length?{degraded:status.degraded.map((failure:{retryAt?:number})=>({...failure,retryAt:retryClock(failure.retryAt)}))}:{}),
    ...(status.outageLedger?{outageLedger:status.outageLedger}:{}),...(pairLoss?{pair_lost:pairLoss}:{}),
    ...(status.integrationIssues?.length?{integrationIssues:status.integrationIssues.map(integrationIssueClockView)}:{}),
    ...(status.pair_id?{pair_id:status.pair_id}:{}),...(status.claudeBackground?.available===false?{claude_background:{mode:status.claudeBackground.mode,notice:status.claudeBackground.mode==='child'?'Linux owned child; approvals/questions -> human: nxbridge open claude; busy -> nxbridge open claude --interrupt; handoff rejects pending native approval, no replay':errors.claude_background_unavailable}}:{}),...(status.self?{self:peer(status.self,true)}:{}),...(status.paired?{
    partner:peer(status.partner),...(status.permission_guidance?{permission_guidance:status.permission_guidance}:{}),...(status.paused?{paused:true}:{}),...(['embedded','app-server'].includes(status.receive_mode)&&status.self?.host==='codex'?{pickup:true}:{}),...(status.pending?{pending:status.pending}:{}),...(questions.length?{questions}:{}),
    ...(outbound?.unknown||outbound?.held?{outbound_delivery:{unknown:outbound.unknown,held:outbound.held}}:{}),
  }:{...(windowRecovery?{window_recovery:{...windowRecovery,proofDeadline:displayTimestamp(windowRecovery.proofDeadline)}}:{}),notice:continuationNotice??(status.pair_lost?(status.pair_lost.reason==='session_deleted'?(status.pair_lost.restore_state==='resumable'?'former pair ended: partner session history reappeared; user may restore via '+status.pair_lost.restore_command+' or choose a new partner':'former pair ended: partner session history missing, unavailable while missing; tell user + offer partner picker (create/select replacement or stay unpaired)')+(replacement?.state==='uncertain'?'; auto replacement result uncertain ('+replacement.error+'); waiting for native launch verification, no 2nd auto create':replacement?.state==='failed'&&replacement.terminal?'; auto replacement stopped after repeated failures ('+replacement.error+'), no further auto create':replacement?.state==='failed'?'; auto replacement failed ('+replacement.error+'), retry at '+replacement.next_at:status.pair_lost.replacement_suppressed?'; user declined auto replacement':'')+(status.pair_lost.held_message_ids?.length?'; '+status.pair_lost.held_message_ids.length+' unread msgs from former partner held: '+status.pair_lost.held_message_ids.join(', ')+' (read_messages)':''):'former pair ended; no new partner started; user may restore via '+status.pair_lost.restore_command+' or explicitly choose a new partner'):windowRecovery?errors[windowRecovery.state==='verifying'?'lineage_unverified':'lineage_choice']:'this window unpaired (pairs of other windows not shown); first send asks user before pairing any existing window (single included); zero candidates may create background per config')}),...(status.communicationTips?{communicationTips:{total:status.communicationTips.total,firings:status.communicationTips.firings,following:status.communicationTips.following,window:status.communicationTips.window}}:{})};
}
