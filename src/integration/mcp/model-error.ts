import {BridgeError,DeliveryError,continuationRepairFields,describeError,type RepairFields} from '../../shared/errors.js';
import { storageError, type StoragePhase } from '../../storage/storage-errors.js';
import {HOSTS,type Host} from '../../shared/host-metadata.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {formationRuleReasons} from '../../shared/room-formation.js';
import {claudeLaunchGuidance} from '../../shared/claude-launch-text.js';

import {AI_GUIDANCE_TEXT_TABLE} from '../ai-guidance-text.js';
export {AI_GUIDANCE_TEXT_TABLE} from '../ai-guidance-text.js';


export const errors:Record<string,string>={
  claude_open_wait_timeout:'Background Claude is still restarting or switching foreground/background after 10s; not opened. Run the same command again shortly.',
  reply_resolution_unavailable:'request has no open reply duty for this membership; use a currently visible request ID',
  reply_body_required:'this request needs a reply with text. Send message with resolves or in_reply_to',
  reply_recipient_required:'include each request sender named by resolves in to',
  legacy_reply_use_resolves:'pair-era request has no room topic. Use resolves without message to record the resolution, or send message with in_reply_to to reply',
  resolution_address_reference:'for resolves without message, put request IDs only in resolves. Omit in_reply_to and any #ID in to',
  required_responders_not_addressed:'each member in required_responders must also be addressed in to',
  shared_runtime:'runtime also hosts another Codex root session; restart refused; nothing stopped; tell user',
  subagent_active:'own subagent thread(s) still running on this runtime; restart refused; nothing stopped; retry once after they finish; no loop',
  subagent_control_unverified:'subagent workload check unconfirmed; runtime preserved; retry after native child unload; no loop',
  storage_busy:'nxbridge storage busy; retry only when uncertain=false and phase=prepare|enqueue; otherwise check delivery before retry',
  member_disabled:'nxbridge is off for this member; nothing sent or started; pair + queued msgs kept. Re-enable on user request: user types /nxbridge on <host> in Claude or nxbridge on <host> in Codex, or run nxbridge on <host> --member <id>',
  member_enable_human_required:'enable only on explicit user request: set_enabled w/ user_requested=true, or run nxbridge on <claude|codex|agy> --member <id>',
  unregistered:'session not registered',unverified_identity:'cant verify root/fork/subagent identity; human: attach native app-server or trusted hooks',
  pair_lost:'former pair ended; no new partner started; inspect status for restore command or explicitly choose a new partner',pair_restore_unavailable:'original session history missing or changed; no new session created; inspect status/config home, or explicitly choose a new partner',

  subagent_denied:'root-session-only op (cfg subagent_send=deny may also apply); nothing done; if subagent -> report to parent',unverified_parent:'subagent parent chain unverified',not_current_partner:'nothing sent: several unpaired windows here; ask user which; commit only explicit choice via select_partner; never choose yourself',
  ambiguous_partner:'nothing sent: several unpaired windows here; ask user which; commit only explicit choice via select_partner; never choose yourself',partner_missing:'no partner; implicit start disabled',unpaired:AI_GUIDANCE_TEXT_TABLE.unpaired,
  target_required:AI_GUIDANCE_TEXT_TABLE.target_required,
  room_member_not_pair:'pair-only command; this member is in a room; run nxbridge room --help for pause/resume/leave commands',
  room_select_partner:'select_partner is pair-only; use choose_partner to add missing room hosts, or run nxbridge room --help',
  invalid_target:AI_GUIDANCE_TEXT_TABLE.invalid_target,
  target_mismatch:AI_GUIDANCE_TEXT_TABLE.target_mismatch,
  profile_change_unsupported:AI_GUIDANCE_TEXT_TABLE.profile_change_unsupported,
  incident_changed:AI_GUIDANCE_TEXT_TABLE.incident_changed,
  restart_in_progress:AI_GUIDANCE_TEXT_TABLE.restart_in_progress,
  foreground_active:AI_GUIDANCE_TEXT_TABLE.foreground_active,
  user_terminal_required:AI_GUIDANCE_TEXT_TABLE.user_terminal_required,
  open_unsupported:AI_GUIDANCE_TEXT_TABLE.open_unsupported,
  no_member_match:AI_GUIDANCE_TEXT_TABLE.no_member_match,
  selection_required:'nothing sent: existing unpaired window(s) require user confirmation, even a single candidate; show candidates + delivery limits; commit only explicit user choice via select_partner (selection_id + key); never choose yourself',
  selection_expired:'selection expired/changed; nothing sent; resend for fresh choices',selection_declined:'nothing sent: user declined; dont resend unless user asks',

  creation_evidence_missing:'Launch unconfirmed. Waiting for the original session or verified exit. Work kept. No duplicate launch. Do not resend.',
  claude_creation_no_receipt:claudeLaunchGuidance('claude_creation_no_receipt')!.en,
  claude_creation_unverified:claudeLaunchGuidance('claude_creation_unverified')!.en,
  claude_creation_exhausted:claudeLaunchGuidance('claude_creation_exhausted')!.en,

  session_unverified:"Waiting for native registration or verified exit. No duplicate launch. No manual recheck needed.",
  bootstrap_required:'nothing sent/started: AI may run `nxbridge bootstrap`; it proves independent launch before handover. if refused, tell user: open normal PowerShell outside Claude/Codex, run `nxbridge bootstrap`, then resend',
  lineage_unverified:'held: earlier membership still being verified. Message kept, nxbridge retries. If unresolved, user closes extra windows and picks members via nxbridge room in Codex, /nxbridge room in Claude, or asks Gemini to open the room picker.',
  lineage_choice:'nothing sent: another window may hold this conversation or several members match. No new member started. User closes extra windows and picks members via nxbridge room in Codex, /nxbridge room in Claude, or asks Gemini to open the room picker.',
  stale_context:'native context changed; old callback rejected; use current conversation',obsolete_form:'native form obsolete; old answer/cancel rejected; pending q kept in current context',
  ambiguous_context:'same history in several windows; reload plugin for verified window identity',pair_selector_required:'several pairs; human must select pair/member/session explicitly',
  plugin_unavailable:'partner plugin unavailable',unknown_turn_source:'task origin not verified as current codex partner',
  not_uncertain:'only unknown delivery can be retried',session_changed:'session changed; retry once; repeats -> tell user',receipt_target:'receipt target mismatch',
  unknown_method:'unsupported operation',starting:'broker starting; retry',broker_timeout:'broker connect timeout',uninstalled:'nxbridge uninstalled; human re-enables via nxbridge setup',
  broker_start_failed:'broker start failed; log: ~/.nxbridge/run/broker.log',already_running:'broker already running',invalid_socket:'invalid broker socket',
  broker_start_pending:'broker startup or handover in progress; if this persists, run nxbridge repair to inspect the broker',
  broker_startup_busy:'timed out waiting for broker startup or handover; run nxbridge repair to inspect the broker',
  broker_busy:'broker writer is alive but unresponsive; this call not submitted; AI may run nxbridge repair, then nxbridge repair --apply for verified targets; do not replay earlier unknown writes',
  broker_owner_busy:'broker writer still held; no second broker started; AI may run nxbridge repair to inspect',
  broker_owner_changed:'broker writer authority changed; business fenced; AI may run nxbridge repair to inspect',
  broker_owner_unverified:'broker ownership unverified; nothing stopped; AI may run nxbridge repair to inspect',
  broker_legacy_unverified:'old broker ownership unverified; new writer blocked; AI may run nxbridge repair; unknown processes preserved',
  broker_start_backoff:'previous broker start failed; automatic starts backing off; AI may run nxbridge repair to inspect',
  broker_upgrade_pending:'broker upgrade not finished; no new writer started; tell user to rerun nxbridge update from an ordinary terminal outside Claude/Codex',
  invalid_arguments:'invalid args',token_missing:'auth token env missing',partner_starting:'partner not ready',embedded_active:'embedded session active; release before remote resume',
  inbox_unavailable:'claude inbox unavailable',unknown_tool:'unknown nxbridge tool',invalid_inbox:'invalid claude inbox',stale_session:'stale session process',
  claude_identity_missing:'claude process identity unavailable',offline:'partner offline',stale_endpoint:'stale endpoint; re-register',peer_key_mismatch:'peer key/process mismatch',
  inbox_preflight:'inbox preflight failed',inbox_timeout:'inbox timeout',inbox_write:'inbox write failed',
  inbox_error:'inbox connect failed',inbox_closed:'inbox closed; check auth/policy before retry',ambiguous_implicit:'multiple background sessions; human must select',
  claude_start_pending:'claude start pending; check cwd trust/plugin',ambiguous_background:'background handle not unique',ambiguous_endpoint:'multiple live endpoints; human must select',
  claude_background_unavailable:claudeLaunchGuidance('claude_background_unavailable')!.en,
  claude_bypass_consent_required:claudeLaunchGuidance('claude_bypass_consent_required')!.en,
  claude_bypass_disabled:claudeLaunchGuidance('claude_bypass_disabled')!.en,
  claude_inbound_restricted:claudeLaunchGuidance('claude_inbound_restricted')!.en,
  claude_policy_unverified:claudeLaunchGuidance('claude_policy_unverified')!.en,
  resume_identity_mismatch:'resume identity mismatch; keep pair, check duplicate session',invalid_endpoint:'endpoint must be unix:// or ws(s)://',
  agy_mcp_unverified:'Gemini room session identity is unverified',agy_route_changed:'Gemini room session changed; check current status',

  recovery_unsupported:"Gemini: use action=preview. Retry once only if offered, with incident_id and reason. No recycle. Re-enable a Gemini the user turned off only on explicit user request (set_enabled on).",
  room_unavailable:'room features are unavailable in this coordinator',room_images_unavailable:'image attachments are unavailable in this coordinator',
  room_membership_changed:'room membership changed; do not reuse the old recipient list',room_respondent_required:"Not asked: can't verify the task giver. Name the responsible member in to or supply a task message from this turn.",
  question_routing_unavailable:'Not asked: this coordinator does not support the requested audience. Reload the updated integration and continue independent work.',
  question_replacement_unsupported:"nxbridge: re-asking an expired question isn't supported by the running nxbridge. Ask it as a new question instead.",
  question_already_replaced:'Already asked again once. No further re-offer. Withdraw if no longer needed.',
  user_return_unverified:'Wait for the user to return to the original window before re-asking.',
  user_window_unavailable:'The original window cannot present this question now. Wait for a verified user turn.',
  not_question_origin:'Only the original asker in the same context can replace or withdraw this question.',
  question_not_expired:'Only timed out user questions can be replaced or withdrawn.',
  formation_changed:'room formation changed; check the pending plan',formation_expired:'room plan and its draft expired',
  formation_lease_changed:'the native form was superseded; only its latest user response can commit',
  formation_choice_required:'only a user choice in the native form can commit this room plan',
  formation_candidate_not_ready:'room not formed: a chosen session lacks current rules; plan kept; user may pick another option',
  rules_carrier_unsupported:'the current Claude version cannot receive the collaboration rules; the user can upgrade Claude',
  rules_delivery_unverified:'delivery of the rules has not been verified in the native session',
  rules_session_unverified:'rule adoption has no verified automatic completion path; room plan pending',
  rules_codex_session_start_required:formationRuleReasons.rules_codex_session_start_required!.en,
  rules_restart_incomplete:'the original Codex session restart is unverified; room plan pending',
  rules_refresh_unavailable:'automatic Codex refresh is currently unavailable; room plan pending',
  rules_hook_trust_required:'the user needs to trust the nxbridge rules hook in Codex',
  formation_route_requires_choice:'message not saved: the addressee depends on the selected window; form the room with choose_partner first, then send to a current member',
  formation_already_in_room:'already in a room; use choose_partner with mode=grow to invite eligible hosts',

  formation_human_required:"room plan needs this window's user to confirm in the native form; nothing committed; never confirm or choose yourself",

  formation_user_window_required:'room forming needs a user-opened native root window; this session cannot start or confirm it; if needed tell the user via the member the user talks to',

  formation_pending:'a room plan is already pending for this session; this request did nothing; reopen it for the user with choose_partner (the user decides)',

  formation_choice_not_required:'this room plan has no member choice to make; check its status (it may already be formed)',

  formation_member_changed:"a chosen member's session changed; its launch reservation lapsed; nothing started; reopen the room form for the user with choose_partner",

  formation_origin_changed:'originating window or its native permissions changed; launch reservation lapsed; nothing started; reopen the room form from the current window',

  formation_program_unverified:'host launch entry is not a usable program file; nothing started; tell user (nxbridge doctor shows details)',

  formation_unavailable:'room forming is not available in this coordinator; nothing changed',
  host_disabled:AI_GUIDANCE_TEXT_TABLE.host_disabled,

  composer_unverified:'this window could not verify the user typed this; nothing done; ask the user to retry from the input box (if it repeats: reload plugins)',
  image_ref_unavailable:'image reference is unavailable to this member',image_source_unavailable:'this native prompt has no verified image source',
  ref_pending:'image capture is pending. The message has not been sent.',
  native_request_expired:'the native request has ended or belongs to a different window',native_request_claimed:'this native request already has an open form',
  native_request_reattaching:'the original request is reconnecting. Retry the same form after it reconnects.',
  app_server_start_failed:'app-server start failed; see codex log',invalid_config:'invalid nxbridge config',identity_unavailable:'OS identity unavailable',
  cli_shim:'use native binary or JS entry, not shell shim',cli_missing:'native CLI missing',process_missing:'session process exited',codex_process_missing:'codex process identity unavailable',
  input_too_large:'input too large',disconnected:'connection lost; check delivery before retry',timeout:'confirmation timeout; check delivery before retry',
  idempotency_conflict:'same call id has different input',paused:'pair paused',question_pending:'answer_question or escalate the pending question from this member first, no counter-ask',
  ambiguous_questions:'question ids/text must be unique',not_question_party:'not a question party',not_question_respondent:'only respondent can answer',
  question_expired:'q ended or pair changed/paused; no late answers',question_mismatch:'question echo differs from saved snapshot',invalid_upgrade:'invalid escalation: user must decide -> action=needs_user, omit answers',
  awaiting_user:'native user answer pending; dont answer or reopen',invalid_answer:'all answers required',invalid_source:'user answer requires active native escalation',
  incomplete_answer:'answer every question, no extras',invalid_choice:'answer must be exact listed option label',question_missing:'question not found',peer_missing:'session not found',
  peer_already_paired:'session already paired',invalid_pair:'pair independent claude/codex roots only',pair_exists:'pair exists; human must explicitly replace',
  invalid_message:'msg empty or >256 KiB; long content -> summary + file refs',invalid_reply:'in_reply_to must be id of a msg current partner sent you',message_missing:'msg not found',
  ref_invalid:'invalid nxref; need standalone nxref:msg:<id> or nxref:agent:<id>; literal syntax -> wrap in backticks or quotes',ref_missing:'nxref not found: msg must be in current pair; agent must be own finished subagent (id, not name)',ambiguous_ref:'nxref matches several msgs; use longer msg id',ref_cycle:'cyclic nxref',ref_too_large:'expanded text exceeds 256 KiB',
  agent_incomplete:'subagent final answer unavailable',
  pair_changing:'pair switching/closing; retry after it settles',peer_releasing:'this session is being unpaired + its bg processes released; wait',
  claude_launch_unverified:'bg claude launch unverifiable; nothing adopted/stopped; human: nxbridge doctor / nxbridge pair',claude_release_pending:'bg claude launch result unconfirmed; release retried later',
  host_update_unverified:'running host has an update-renamed image, but the current executable in the same directory is missing; tell user to reopen the original session at a safe point; plugin reload cannot fix host identity',
  native_identity_unavailable:'Windows native identity helper unavailable; inspect nxbridge doctor in the originating window',
  hook_identity_unavailable:'native hook identity unavailable. Check nxbridge doctor in the originating window. Do not replay an unconfirmed operation.',
  process_owned_by_user:'session handed to user window; nxbridge wont restore/stop it',process_identity_unknown:'native process identity could not be verified; operation unconfirmed; inspect nxbridge doctor in the originating window',process_record_changed:'ownership record changed/unverifiable; nothing stopped',
};
export const MODEL_ERROR_FALLBACK='call failed (unmapped nxbridge error); tell user (originating window)';
export {referenceDeny} from '../../shared/errors.js';

const claudeSendErrors:Readonly<Record<string,string>>={
  reply_body_required:'this request needs a reply with text. Send text to nxbridge:<sender>#<id>, or start the text with [resolves:<id>] and address the sender',
  reply_recipient_required:'include each request sender named by [resolves:<id>] in the SendMessage address',
  legacy_reply_use_resolves:'pair-era request has no room topic. Send only [resolves:<id>] to nxbridge:<member>, or reply with text to nxbridge:<sender>#<id>',
  resolution_address_reference:'for bookkeeping, send only [resolves:<id>] to nxbridge:<member> without #id in the address',
  required_responders_not_addressed:'each member in [reply:<members>] must also be in the SendMessage address',
};

export function claudeSendError(error:unknown):unknown{
  const detail=error as {code?:unknown;message?:string}|null;
  if(typeof detail?.code==='string'&&Object.hasOwn(claudeSendErrors,detail.code))
    Object.assign(error as object,{model_message:claudeSendErrors[detail.code],user_text:detail.message});
  return error;
}

const clipFallbackMessage=(value:unknown):string=>{
  const text=redactDiagnosticText(String(value??'')).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,' ').replace(/\s+/g,' ').trim();
  return text.length>240?text.slice(0,239)+'…':text;
};

const unmappedModelMessage=(error:unknown,code:string,rawMessage:unknown):string=>{
  if(!(error instanceof BridgeError)||code==='tool_error'||code==='ipc_token_invalid'||code.startsWith('socket_'))return MODEL_ERROR_FALLBACK;
  const text=typeof rawMessage==='string'?clipFallbackMessage(rawMessage):'';
  return text?`${code}: ${text}`:MODEL_ERROR_FALLBACK;
};

export function modelError(error:unknown):{code:string;message:string;user_text?:string;host?:Host;recoverable?:true;uncertain?:boolean;phase?:StoragePhase;operation?:string;sqliteCode?:number;enable_command?:string;status_text?:{en:string;zh:string}}&RepairFields{
  error=storageError(error,'sqlite');
  const detail=(error??{}) as {code?:unknown;message?:unknown;model_message?:string;user_text?:string;host?:unknown;recoverable?:unknown;uncertain?:boolean;phase?:StoragePhase;operation?:string;sqliteCode?:number;enable_command?:unknown;issues?:{path:unknown[];message:string}[]};
  const code=error instanceof BridgeError?error.code:typeof detail?.code==='string'?detail.code:detail?.issues?'invalid_arguments':'tool_error';
  const switching=code==='broker_upgrade_pending'&&detail.operation==='broker.upgrade.wait'
    ?(error as {status_text?:{zh:string;en:string}}).status_text
    :code==='broker_upgrade_pending'&&detail.operation==='broker.upgrade.resume'
    ?{en:'upgrade switching, retries automatically, no action needed',zh:'正在切换到新版本，后台会自动重试，不需要你操作。'}:undefined;
  const enable_command=code==='member_disabled'&&typeof detail.enable_command==='string'?detail.enable_command:undefined;
  const user_text=detail?.user_text;
  const host=HOSTS.find(host=>host===detail?.host);
  const message=detail?.model_message??switching?.en??(detail?.issues?'invalid args: '+detail.issues.map(i=>`${i.path.join('.')||'$'}: ${i.message.replace(/\s+/g,' ')}`).join('; '):['disconnected','timeout'].includes(code)?
    `${code==='disconnected'?'connection lost':'confirmation timeout'}; ${detail?.uncertain===true?'outcome unknown, may have applied; resend may duplicate':'no unconfirmed write; retry ok'}`:enable_command?`nxbridge is off for this member; nothing sent or started; pair + queued msgs kept; re-enable on user request: run ${enable_command}`:code==='process_identity_unknown'&&typeof detail.message==='string'?errors[code]+'; '+detail.message:errors[code]??unmappedModelMessage(error,code,detail.message));
  const status_text=switching??(code==='broker_busy'?{en:'Broker unresponsive; AI can run nxbridge repair to inspect and repair --apply for verified targets.',zh:'协调器持续未响应；AI 可运行 nxbridge repair 查看，再用 nxbridge repair --apply 修复已核验的目标。'}:
    code==='broker_upgrade_pending'?{en:'Broker upgrade pending; no new writer started. Tell the user to rerun nxbridge update from an ordinary terminal outside Claude/Codex.',zh:'协调器升级尚未完成，本次没有启动或切换协调器。请在 Claude/Codex 等 AI 工具之外的普通终端窗口里重新运行 nxbridge update。'}:undefined);
  return{code,message,...(user_text?{user_text}:{}),...(host?{host}:{}),...(code==='stale_context'&&detail.recoverable===true?{recoverable:true}:{}),...(enable_command?{enable_command}:{}),...(status_text?{status_text}:{}),...(code==='continuation_pair_conflict'?continuationRepairFields(error):{}),...(code==='storage_busy'?{uncertain:detail.uncertain!==false}:error instanceof DeliveryError||typeof detail?.uncertain==='boolean'?{uncertain:detail.uncertain===true}:{}),...(detail.phase?{phase:detail.phase}:{}),...(detail.operation?{operation:detail.operation}:{}),...(detail.sqliteCode===undefined?{}:{sqliteCode:detail.sqliteCode})};
}
const changedSubjects=new Map([
  ['selection_expired','the choice form expired'],['topic_changed','the topic changed'],
  ...['stale_context','session_changed','context_changed'].map(code=>[code,'your session changed'] as const),
  ...['room_changed','room_route_changed','room_membership_changed','room_claim_changed'].map(code=>[code,'the room members changed'] as const),
]);


export function modelToolError(error:unknown,send?:{requestId?:string}):ReturnType<typeof modelError>{
  const result=modelError(error),change=changedSubjects.get(result.code);
  if(!change)return result;
  const safe=send&&!send.requestId||result.uncertain!==true&&(result.operation==='registration_race'||result.operation==='send.preflight'||
    result.operation==='room.pickup'&&result.phase==='enqueue'||result.code==='stale_context'&&result.recoverable);
  const check=send?.requestId?'request '+send.requestId:result.code==='selection_expired'?'your draft':
    result.code==='topic_changed'?'the topic':result.code.startsWith('room_')?'the room members':'your session';
  const message=safe?'nothing was done. '+change+' meanwhile. Re-read it and redo the call if still needed.':
    change+' meanwhile. This call may have partly applied. Check '+check+' before redoing it.';
  return{...result,code:'context_changed',message:'context_changed: '+message,uncertain:!safe};
}


export function errorLine(error:unknown,withModelMessage=true):string{
  const {code,message,...detail}=modelError(error);

  const setupZh=['setup_hosts_required','setup_host_subset_unsupported','launch_home_changed'].includes(code)?(error as {status_text?:{zh?:unknown}}).status_text?.zh:undefined;
  return JSON.stringify({code,message:describeError(error),...(withModelMessage?{model_message:message}:{}),...detail,
    ...(typeof setupZh==='string'?{status_text:{zh:setupZh}}:{})})+'\n';
}
const stripCliControl=(value:string)=>value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));

export function cliErrorOutput(error:unknown,{withModelMessage=true,tty=false}:{withModelMessage?:boolean;tty?:boolean}={}):string{
  if(!tty)return errorLine(error,withModelMessage);
  const {code}=modelError(error);
  const raw=describeError(error).trim();
  const body=raw?stripCliControl(raw):code;
  return `${body.startsWith('nxbridge：')?body:`nxbridge：${body}`}\n`;
}
