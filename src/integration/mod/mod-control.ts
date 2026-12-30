import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { brokerCall,installationEnabled } from '../../ipc/ipc.js';
import {probeBrokerOwner} from '../../ipc/broker-owner.js';
import {claudeIdentity,claudeRegistration} from '../../hosts/claude/identity.js';
import {claudeSessionEndMod} from '../hooks/hook-client.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {formCallError,nativeRequestReattaching,retryFormSubmission} from '../../shared/native-submission.js';
import {type Actor} from '../../types.js';
import {bridgeHome,claudeHome} from '../../shared/local-paths.js';
import { currentLaunchCapture } from '../../hosts/launch-profiles.js';
import { collectRuntimeNotices, acknowledgeRuntimeNotice } from '../../broker/health/runtime-monitor.js';
import { configurationArguments } from '../../config/config-in-host.js';
import { formatStatus } from '../mcp/presentation.js';
import { deliveryClockView, modelCheckpointResult, modelConfigResult, modelRecoveryResult, profileClockView } from '../mcp/model-output.js';
import { claudeHumanPromptSchema, claudeSdkPromptSchema, claudeTurnCompletedSchema, claudeTurnStopSchema, modContextRecoverySchema, modReceiverSchema, modMonitorAdmission, modResponse } from './mod-protocol.js';
import { openModReadReceipt, readModReadReceipt } from './mod-read-receipt.js';
import { queueRuntimeNotice } from '../../broker/health/runtime-notice-delivery.js';
import { claudeObservedPermission } from '../../hosts/claude/claude-inbound.js';
import { disabledMember, memberOffResult } from '../../broker/member-control.js';
import { preSubmitError } from '../../storage/storage-errors.js';
import {waitForPartnerQuestion} from '../mcp/question-wait.js';
import {claudeSendError} from '../mcp/model-error.js';
import {returningReload} from './mod-reload-ledger.js';


const OFF_ALLOWED=['switch','status','status-human'];
const offValue=(operation:string)=>['monitor','monitor-prepare'].includes(operation)?{...memberOffResult,notices:[]}:memberOffResult;

function switchParams(input:any){
  const enabled=z.boolean().parse(input.enabled),target=z.enum(['self','partner']).optional().parse(input.target),target_member_id=z.string().min(1).optional().parse(input.target_member_id),human=input.origin==='composer'&&!input.agentId;
  if(input.agentId||input.via)throw new BridgeError('subagent_denied','开关只接受原生根窗口操作。');
  if(!human&&(enabled||input.user_requested!==undefined))z.literal(true).parse(input.user_requested);
  return{target,target_member_id,host:z.enum(['claude','codex','agy']).optional().parse(input.host),enabled,user_requested:true as const,...(human?{origin:'composer' as const,composer_credential:input.composer_credential}:{})};
}

export interface ModExecution {home:string;configHome:string;configHomeExplicit?:boolean;identity:Awaited<ReturnType<typeof claudeIdentity>>;request:typeof brokerCall}

export function claudeModConfigHome(cwd:unknown):string{
  const override=process.env.CLAUDE_CONFIG_DIR;
  if(!override||path.isAbsolute(override))return claudeHome();
  if(typeof cwd!=='string'||!path.isAbsolute(cwd))throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，未采用旧上下文。');
  return path.resolve(cwd,override);
}
export async function mod(input:any,execution?:ModExecution):Promise<unknown>{
  try{return await modNow(input,execution);}
  catch(error){
    if(['monitor','monitor-prepare'].includes(input?.operation))throw preSubmitError(error,input.operation,'prepare');
    throw input?.operation==='send'?claudeSendError(error):error;
  }
}
function modPermissionEvidence(input:any){
  const observation=modReceiverSchema.shape.nativePermission.parse(input.nativePermission);
  const decision=modReceiverSchema.shape.nativeDecision.parse(input.nativeDecision);
  const inbound=modReceiverSchema.shape.nativeInbound.parse(input.nativeInbound);
  const permission=claudeObservedPermission(observation?.mode,decision);

  const mod={inbox:input.inbox,contextStart:input.contextStart,inbound,
    permission:observation?claudeObservedPermission(observation.mode):decision?permission:undefined,
    permissionAt:observation?.observedAt??decision?.observedAt};
  return{observation,decision,permission,inbound,mod};
}
async function modNow(input:any,execution?:ModExecution):Promise<unknown>{
  if((input.agentId||input.via)&&['monitor','monitor-prepare','monitor-enqueue','monitor-ack'].includes(input.operation))
    throw new BridgeError('subagent_denied','运行时通知只接受当前 Claude 根窗口操作。');
  if(input.operation==='native-user-status'&&(input.feedback_id||input.feedback_check)&&(input.agentId||input.via))
    throw new BridgeError('subagent_denied','原生反馈只接受当前主窗口领取。');
  const stop=input.operation==='turn-stop-check'?claudeTurnStopSchema.parse({turn_id:input.turn_id,stop_hook_active:input.stop_hook_active,stats:input.stats,background:input.background,deadline_at:input.deadline_at}):undefined;
  const heartbeat=input.operation==='status'&&input.heartbeat===true&&input.model_view!==true;
  if(stop&&!stop.stop_hook_active&&(stop.deadline_at===undefined||stop.deadline_at<=Date.now()))return{};
  const home=execution?.home??bridgeHome(),configHome=execution?.configHome??claudeModConfigHome(input.cwd),rawRequest=execution?.request??brokerCall;
  if(input.operation==='context-end'){
    const sessionId=z.string().parse(input.sessionId),binding=modReceiverSchema.shape.binding.parse(input.binding);
    const result=await claudeSessionEndMod({session_id:sessionId,reason:input.reason,binding,
      boundary_started_at:z.number().finite().optional().parse(input.boundary_started_at)},home,configHome);
    return modResponse(input,result,{sessionId,binding});
  }
  if(input.operation==='monitor'&&input.read_credential){
    let receipt;try{receipt=readModReadReceipt(home,input.read_credential);}catch{                      }
    if(receipt&&receipt.sessionId===input.sessionId&&disabledMember(home,{host:'claude',sessionId:receipt.sessionId,pid:receipt.native.pid,procStart:receipt.native.procStart,configHome}))return offValue('monitor');
    if(receipt&&receipt.sessionId===input.sessionId&&receipt.revision===input.mod_revision){
      const binding=modReceiverSchema.shape.binding.parse(input.binding);
      if(receipt.binding&&(binding?.key!==receipt.binding.key||binding.epoch!==receipt.binding.epoch))return{notices:[]};
      return{notices:await collectRuntimeNotices(home,'claude',receipt.sessionId,receipt.native,undefined,input.mod_version,receipt.revision,
        {admit:false,binding,mod:modPermissionEvidence(input).mod})};
    }
  }
  const finish=input.operation==='compact'&&input.phase==='finish';

  if(input.operation==='recovery'&&!installationEnabled(home))return{disabled:true};
  if(input.operation==='compact'||input.operation==='reload-attempt'){
    if(input.via||input.agentId)throw new BridgeError('subagent_denied','重载和压缩只接受 Claude 根会话。');

    if(input.operation==='compact'&&input.phase==='enter'&&!installationEnabled(home))return{disabled:true};
    if(finish||returningReload(input.update)){

      const identity=execution?.identity??await claudeIdentity(undefined,{home:configHome});
      const sessionId=z.string().parse(input.sessionId),binding=modReceiverSchema.shape.binding.parse(input.binding);
      const actor:Actor={host:'claude',sessionId:identity.record.sessionId,callId:randomUUID(),binding};
      const native={pid:identity.pid,procStart:identity.record.procStartFt??identity.record.procStart??identity.native.startedAt};
      const request=finish?{phase:'finish',compact_id:input.compact_id,compaction:sessionId===actor.sessionId?input.compaction:undefined}:
        {attempt_id:input.attempt_id,target_revision:input.target_revision,update:input.update,
          ...(sessionId===actor.sessionId?{manual_reload:input.manual_reload,mod_revision:input.mod_revision}:{})};
      const result=await rawRequest(finish?'mod.compact':'mod.reload.attempt',{actor,native,...request},{start:false,mutation:true,timeout:3500});
      return modResponse(input,result,{sessionId,binding});
    }
  }
  const identity=execution?.identity??await claudeIdentity(z.string().parse(input.sessionId),{home:configHome});
  if(input.operation==='control-open'){
    const credential=await openModReadReceipt(home,configHome,identity,input.mod_revision);
    return{credential,...(readModReadReceipt(home,credential).composer?{composer:true}:{})};
  }
  const registration=claudeRegistration(identity,z.string().min(1).parse(input.inbox),true,execution?{configHome,configHomeExplicit:execution.configHomeExplicit}:undefined,configHome);
  const disabled=disabledMember(home,{host:'claude',sessionId:identity.record.sessionId,pid:identity.pid,procStart:registration.endpoint.procStart??undefined,configHome});
  if(disabled){
    if(!OFF_ALLOWED.includes(input.operation))return offValue(input.operation);
    const actor:Actor={host:'claude',memberId:disabled.peerId,sessionId:disabled.sessionId??identity.record.sessionId,callId:typeof input.callId==='string'?input.callId:randomUUID()};
    if(input.operation==='switch')return rawRequest('member.switch',{actor,...switchParams(input)},{mutation:true});
    const status=await rawRequest<object>('status',{actor,model_view:input.model_view===true,...(heartbeat?{heartbeat:true}:{})});
    return input.operation==='status-human'?{text:`${memberOffResult.message}\n${formatStatus(status)}`}:{...status,...memberOffResult};
  }
  if(typeof input.mod_version==='string'&&input.mod_version.length<100)registration.endpoint.modVersion=input.mod_version;
  if(typeof input.mod_revision==='string'&&input.mod_revision.length>0&&input.mod_revision.length<=128)registration.endpoint.modRevision=input.mod_revision;
  const manualReload=modReceiverSchema.shape.manual_reload.parse(input.manual_reload);
  if(manualReload!==undefined&&!input.via&&!input.agentId)registration.endpoint.manualReload=manualReload;
  const {observation,decision,permission,inbound,mod:monitorEvidence}=modPermissionEvidence(input);
  if(observation||decision){
    registration.permission=permission;

    registration.endpoint.nativePermission={permission,mode:observation?.mode??'unknown',
      ...(observation?{modeObservedAt:observation.observedAt}:{}),observedAt:Math.max(observation?.observedAt??0,decision?.observedAt??0)};
  }
  if(decision)registration.endpoint.nativeDecision=decision;
  const autoMode=modReceiverSchema.shape.nativeAutoMode.parse(input.nativeAutoMode);
  if(autoMode)registration.endpoint.nativeAutoMode=autoMode;
  const background=modReceiverSchema.shape.nativeBackground.parse(input.nativeBackground);
  if(background)registration.endpoint.nativeBackground=background;
  if(inbound)registration.endpoint.nativeInbound={...inbound,...(observation||decision?{permission}:{})};
  const nativeProfile=modReceiverSchema.shape.nativeProfile.parse(input.nativeProfile);
  if(nativeProfile)registration.endpoint.nativeProfile=nativeProfile;
  const roomCapability=modReceiverSchema.shape.room_capability.parse(input.room_capability);
  if(roomCapability)registration.endpoint.roomCapability=roomCapability;
  const formationCapability=modReceiverSchema.shape.formation_capability.parse(input.formation_capability);
  const formationForm=modReceiverSchema.shape.formation_form.parse(input.formation_form);
  const formationClient={formationCapability,...(formationForm===false?{formationForm}:{})};
  const neutralRulesCapability=modReceiverSchema.shape.neutral_rules_capability.parse(input.neutral_rules_capability);
  const neutralRulesRevision=modReceiverSchema.shape.neutral_rules_revision.parse(input.neutral_rules_revision);
  const neutralRulesGap=modReceiverSchema.shape.neutral_rules_gap.parse(input.neutral_rules_gap);
  if(neutralRulesCapability)registration.endpoint.neutralRulesCapability=neutralRulesCapability;
  if(neutralRulesRevision)registration.endpoint.neutralRulesRevision=neutralRulesRevision;
  if(neutralRulesGap)registration.endpoint.neutralRulesGap=neutralRulesGap;
  const imageReceiver=modReceiverSchema.shape.image_receiver.parse(input.image_receiver);
  if(imageReceiver)registration.endpoint.imageReceiver=imageReceiver;
  const nativeHealth=modReceiverSchema.shape.nativeHealth.parse(input.nativeHealth);
  if(nativeHealth)registration.endpoint.nativeHealth={...nativeHealth,source:'native-mod'};
  const nativeSession=modReceiverSchema.shape.nativeSession.parse(input.nativeSession);
  if(nativeSession)registration.endpoint.nativeSession=nativeSession;
  const native={pid:identity.pid,procStart:registration.endpoint.procStart!};
  const binding=modReceiverSchema.shape.binding.parse(input.binding);
  if(input.operation==='context-recovery-check'){
    if(input.contextStart!==true||input.agentId||input.via)return{};
    return rawRequest('mod.context-recovery.check',{session_id:identity.record.sessionId,credential:input.read_credential,binding,
      boundary_started_at:input.boundary_started_at,completed_at:input.completed_at,blocker:input.blocker},{start:false,timeout:3500});
  }
  if(input.operation==='monitor-enqueue')return queueRuntimeNotice(home,identity.record.sessionId,native,z.object({key:z.string(),epoch:z.string()}).parse(binding),z.string().min(1).parse(input.inbox),z.string().min(1).max(128).parse(input.notice_id),z.string().min(1).max(128).parse(input.mod_revision),observation||decision?permission:undefined,monitorEvidence);

  const passive=['register','prompt','state','observe','tip-agent','tip-sync','ref-capture','turn-stop-check','turn-completed','native-user-status','compact','recovery'].includes(input.operation);

  const submission=({'native-user-answer':'native-user.answer','native-user-release':'native-user.release',
    'native-user-claim':'native-user.claim','question-user_submit':'question.user.submit','question-answer_user':'question.answer_user'} as Record<string,string>)[input.operation];
  const deadline=performance.now()+18_000,retryUntil=Date.now()+8_000;
  const request=<T=any>(method:string,params:any,options:Parameters<typeof brokerCall>[2]={}):Promise<T>=>{
    const send=(writeAhead?:()=>void)=>rawRequest<T>(method,params,{...options,...(writeAhead?{writeAhead}:{}),...(passive?{start:false,timeout:options?.timeout??2000}:{}),
      ...(submission?{deadline}:{})});

    if(input.operation==='compact'&&method==='register')return send().catch(error=>{
      if(error?.code!=='ENOENT'&&error?.code!=='ECONNREFUSED')throw error;
      if(probeBrokerOwner(home).state!=='held')throw new BridgeError('broker_unavailable','协调器未运行。');
      throw new BridgeError('handoff_retry','协调器暂时无法连接，尚未取得压缩许可。');
    });
    if(!submission||method!=='register'&&method!==submission)return send();
    const attempt=async(guard?:()=>void)=>{
      try{return await send(guard);}
      catch(error){throw formCallError(submission,error,method==='register');}
    };
    return input.lease_expires_at!==undefined||submission==='native-user.claim'?attempt(input.retry===true&&Number.isFinite(input.lease_expires_at)?()=>{
      if(Date.now()>=input.lease_expires_at)throw nativeRequestReattaching();
    }:undefined):
      retryFormSubmission(attempt,retryUntil,nativeRequestReattaching);
  };

  if(input.operation==='monitor'||input.operation==='monitor-prepare'){
    let deferred=false;
    const notices=await collectRuntimeNotices(home,'claude',identity.record.sessionId,native,undefined,typeof input.mod_version==='string'?input.mod_version:undefined,registration.endpoint.modRevision,
      {admit:modMonitorAdmission(input),binding,mod:monitorEvidence,...(input.operation==='monitor-prepare'?{noticeId:z.string().parse(input.notice_id),readyBoundary:input.ready_boundary===true,onDeferred:()=>{deferred=true;}}:{})});
    return{notices,...(deferred?{deferred:true}:{})};
  }
  if(input.operation==='monitor-ack'){
    await acknowledgeRuntimeNotice(home,'claude',identity.record.sessionId,native,z.string().parse(input.notice_id),
      z.enum(['submitted','denied','unknown','not_submitted']).parse(input.state),typeof input.error==='string'?input.error:undefined,
      undefined,undefined,binding,typeof input.attempt_id==='string'?input.attempt_id:undefined,
      z.enum(['reserved','enqueued']).optional().parse(input.outage_stage));
    return{recorded:true};
  }
  registration.contextStart=input.operation==='context-start'||input.contextStart===true;
  if(registration.contextStart)registration.boundaryStartedAt=z.number().finite().optional().parse(input.boundary_started_at)??performance.timeOrigin;
  if(binding)registration.expectedBinding=binding;
  if(input.operation==='context-start'&&input.recovery_boundary!==undefined)registration.expectedContextRecovery=modContextRecoverySchema.parse(input.recovery_boundary);
  if(['reset','switch','fork','unknown'].includes(input.contextReason))registration.contextReason=input.contextReason;
  const latches=input.latchProtocol===1;
  const expectedTurnScope=latches&&['state','prompt'].includes(input.operation)?z.string().min(1).optional().parse(input.turnScope):undefined;
  const sdk=input.operation==='prompt'&&input.sdk_user_prompt!==undefined?claudeSdkPromptSchema.parse(input):undefined;
  if(sdk&&(input.via||input.agentId))throw new BridgeError('subagent_denied','子代理不能登记根会话输入。');
  const registered=await request<{binding?:Actor['binding'];owner?:'user'|'nxbridge';turnFloor?:number;turnScope?:string;compactProtocol?:1}>('register',{...registration,mod_operation:input.operation,
    ...(latches?{latchProtocol:1,expectedTurnScope}:{}),
    ...(registration.contextStart&&!input.agentId&&!input.via&&input.context_recovery_credential?{contextRecoveryCredential:input.context_recovery_credential}:{}),
    ...(input.mod_diagnostics?{mod_diagnostics:input.mod_diagnostics}:{}),...(input.mod_read_diagnostics?{mod_read_diagnostics:input.mod_read_diagnostics}:{}),...(input.question_diagnostics?{question_diagnostics:input.question_diagnostics}:{})});

  if(!execution&&(registration.contextStart||input.operation==='register'&&!Object.hasOwn(input,'contextStart')))try{await request('launch.capture',await currentLaunchCapture('claude',identity.record.sessionId,{pid:identity.pid,procStart:identity.native.startedAt}));}catch(error){process.stderr.write('nxbridge 启动环境登记：'+describeError(error)+'\n');}
  const actor:Actor={host:'claude',sessionId:identity.record.sessionId,callId:typeof input.callId==='string'?input.callId:randomUUID(),...(registered.binding?{binding:registered.binding}:{}),...(typeof input.turnId==='string'?{turnId:input.turnId}:{})};
  if(['send','tip-agent'].includes(input.operation)&&input.via){
    const agents=z.array(z.object({id:z.string(),parentId:z.string().optional()})).parse(input.agents),chain:typeof agents=[];
    let id=z.string().parse(input.via);const seen=new Set<string>();
    while(id){if(seen.has(id))throw new BridgeError('unverified_parent','Claude 子代理父链存在循环。');seen.add(id);const agent=agents.find(a=>a.id===id);if(!agent)throw new BridgeError('unverified_parent','Claude 未确认这个子代理属于当前会话。');chain.unshift(agent);id=agent.parentId??'';}
    for(const agent of chain)await request('register',{...registration,sessionId:identity.record.sessionId+'#'+agent.id,kind:'subagent',parentId:agent.parentId?identity.record.sessionId+'#'+agent.parentId:identity.record.sessionId});
    actor.sessionId=identity.record.sessionId+'#'+input.via;actor.via=input.via;
  }

  const turnScope=latches&&input.turnSeq!==undefined?registered.turnScope:undefined;
  const execute=async()=>{
    if(expectedTurnScope!==undefined&&expectedTurnScope!==turnScope)return{stale:true};
    switch(input.operation){
    case'question-create':case'question-user':case'question-get':case'question-answer':case'question-answer_user':case'question-cancel':case'question-cancel_turn':case'question-origin':case'question-wait':{
      const operation=input.operation.slice('question-'.length) as 'create'|'user'|'get'|'answer'|'answer_user'|'cancel'|'cancel_turn'|'origin'|'wait';
      const params={actor,...(input.form_lease?{form_lease:input.form_lease}:{}),...(operation==='create'||operation==='user'?{questions:input.questions,request_id:input.request_id,turn_id:input.turn_id,tool_use_id:input.tool_use_id,task_message_id:input.task_message_id,task_message_ids:input.task_message_ids}:operation==='origin'?{message_id:input.message_id,message_ids:input.message_ids}:operation==='cancel_turn'?{turn_id:input.turn_id}:operation==='answer'||operation==='answer_user'?{input:input.input,tool_form:input.tool_form}:{request_id:input.request_id})};
      return operation==='wait'?waitForPartnerQuestion({...params,stop_on_user_routing:input.stop_on_user_routing},home,input.stop_on_user_routing===true):
        request('question.'+(operation==='create'&&input.peer_routing?'peer':operation),{...params,
          ...(input.version?{version:input.version,form_supported:input.form_supported,local_only:input.local_only}:{}),
          ...(operation==='user'?{replaces_request_id:input.replaces_request_id,withdraw:input.withdraw}:{})},
          {mutation:['create','user','answer','answer_user','cancel','cancel_turn'].includes(operation)});
    }
    case'question-user_submit':return request('question.user.submit',{actor,request_id:input.request_id,lease:input.lease,action:input.action,content:input.content,annotations:input.annotations,reason:input.reason},{mutation:true});
    case'checkpoint':return request('checkpoint',{actor,input:input.input},{mutation:true}).then(modelCheckpointResult);
    case'recovery':return request('recovery.facts',{actor},{start:false,timeout:2000});
    case'room-status':return request('room.status',{actor});
    case'formation-prepare':return request('room.formation.prepare',{actor:{...actor,...formationClient},...(input.mode?{mode:input.mode}:{}),...(input.requested_profiles?{requested_profiles:input.requested_profiles}:{})},{mutation:true,timeout:45000});
    case'formation-get':return request('room.formation.get',{actor:{...actor,...formationClient},plan_id:input.plan_id});
    case'formation-refresh':return request('room.formation.refresh',{actor:{...actor,...formationClient},plan_id:input.plan_id,version:input.version,...(input.requested_profiles?{requested_profiles:input.requested_profiles}:{})},{mutation:true,timeout:45000});
    case'formation-form':case'formation-commit':case'formation-cancel':case'formation-release':{
      const operation=input.operation.slice('formation-'.length);
      if(input.agentId)throw new BridgeError('subagent_denied','组队表单只接受当前主窗口。');
      return request('room.formation.'+operation,{actor:{...actor,...formationClient},plan_id:input.plan_id,
        ...(['form','commit'].includes(operation)?{version:input.version}:{}),
        ...(operation!=='form'?{lease_id:input.lease_id}:{}),...(operation==='commit'?{selections:input.selections}:{}),
        ...(operation==='release'&&input.unanswered===true?{unanswered:true}:{}),
        ...(operation==='cancel'&&input.reopen===true?{reopen:true}:{}),source:'mod',credential:input.read_credential},{mutation:true,timeout:45000});
    }
    case'image-capture':return request('image.capture',{actor:{...actor,turnId:input.turn_id??actor.turnId},credential:input.read_credential,input:input.input??input},{mutation:true});
    case'native-user-status':case'native-user-claim':case'native-user-answer':case'native-user-release':{
      const operation=input.operation.slice('native-user-'.length);
      return request('native-user.'+operation,{actor,source:'mod',credential:input.read_credential,...(operation==='status'?{feedback_id:input.feedback_id,feedback_check:input.feedback_check}:{request_id:input.request_id}),
        ...(operation==='status'&&latches&&input.turnScope!==undefined?{turnScope:input.turnScope}:{}),
        ...(['answer','release'].includes(operation)?{lease:input.lease}:{}),...(operation==='release'&&input.reason?{reason:input.reason}:{}),
        ...(operation==='answer'?{action:input.action,content:input.content,annotations:input.annotations}:{})},{mutation:operation!=='status'||!!input.feedback_id});
    }
    case'read-messages':{
      const health=registration.endpoint.nativeHealth;
      const turnId=actor.turnId??(health&&!['ready','failed'].includes(health.state)?health.turnId:undefined);
      return request('messages.read',{actor:{...actor,turnId},message_ids:input.message_ids,image_refs:input.image_refs,result_format:'claude-mod'});
    }
    case'register':case'context-start':return{registered:true,binding:registered.binding,owner:registered.owner,
      ...(registered.compactProtocol===1?{compactProtocol:1}:{}),...await request('room.status',{actor})};
    case'compact':return registered.compactProtocol===1?
      request('mod.compact',{actor,native,phase:input.phase,compact_id:input.compact_id},{mutation:true,start:false,timeout:3500}):{};
    case'send':return request('send',{actor:formationCapability?{...actor,...formationClient}:actor,message:input.message,to:input.to,in_reply_to:input.in_reply_to,auto_reply_to:input.auto_reply_to,auto_reply_text:input.auto_reply_text,reply_expected:input.reply_expected,close_topic:input.close_topic,image_refs:input.image_refs,resolves:input.resolves,required_responders:input.required_responders},{mutation:true}).then(deliveryClockView);
    case'selection-get':case'selection-refresh':return request(input.operation==='selection-get'?'pair.selection.get':'pair.selection.refresh',{actor,selection_id:input.selection_id});
    case'selection-resolve':return request('pair.selection.resolve',{actor,selection_id:input.selection_id},{mutation:true}).then(deliveryClockView);
    case'selection-commit':return request('pair.selection.commit',{actor,selection_id:input.selection_id,key:input.key,action:input.action,...(input.model!==undefined?{model:input.model}:{}),...(input.effort!==undefined?{effort:input.effort}:{}),...(input.serviceTier!==undefined?{serviceTier:input.serviceTier}:{})},{mutation:true}).then(deliveryClockView);
    case'partner-profile':{const action=input.action??'get';return request('partner.profile',{actor,action,target_member_id:input.target_member_id,...(input.change_id!==undefined?{change_id:input.change_id}:{}),...(input.model!==undefined?{model:input.model}:{}),...(input.effort!==undefined?{effort:input.effort}:{}),...(input.serviceTier!==undefined?{serviceTier:input.serviceTier}:{})},{mutation:action!=='get'}).then(profileClockView);}
    case'partner-recover':{const action=input.action??'preview';return request('partner.recover',{actor,action,target_member_id:input.target_member_id,incident_id:input.incident_id,evidence_revision:input.evidence_revision,thread_id:input.thread_id,turn_id:input.turn_id,reason:input.reason},
      {mutation:action==='confirm_stop'||action==='retry'||action==='recycle'||action==='recover_turn',timeout:action==='recycle'?75000:45000}).then(modelRecoveryResult);}
    case'pair-code':return request('pair.code',{actor});
    case'pair-code-commit':{if(input.origin!=='composer'||input.agentId)throw new BridgeError('pairing_human_origin_required','配对码必须由本窗口用户输入。');return request('pair.code.commit',{actor,code:input.code,origin:'composer',composer_credential:input.composer_credential},{mutation:true});}
    case'switch':return request('member.switch',{actor,...switchParams(input)},{mutation:true});
    case'status':{
      const modelView=input.model_view===true;
      const providerNotes=modelView&&input.provider_notes===true&&!input.via&&!input.agentId&&!input.heartbeat;
      return request('status',{actor,model_view:modelView,...(heartbeat?{heartbeat:true}:{}),...(providerNotes?{provider_notes:true}:{})});
    }
    case'status-human':return{text:formatStatus(await request('status',{actor}))};
    case'observe':return request('observe',{actor,message_id:input.message_id,message_ids:input.message_ids,room_receipt:input.room_receipt,
      credential:input.read_credential,turn_id:input.turn_id,item_id:input.item_id,receipt_token:input.receipt_token,state:input.state,admission:input.admission},{mutation:true});
    case'state':return request('peer.state',{actor,state:input.state,turnSeq:input.turnSeq,turnFloor:nativeHealth?.turnFloor,
      ...(turnScope&&expectedTurnScope?{turnScope}:{}),waitRevision:nativeHealth?.waitRevision,model:input.model,effort:input.effort});
    case'prompt':{
      const prompt={actor,turnSeq:input.turnSeq,turnFloor:nativeHealth?.turnFloor,...(turnScope?{turnScope}:{})};
      if(sdk){

        const verified=binding&&expectedTurnScope&&nativeHealth?.turnFloor!==undefined&&input.turnSeq!==undefined&&
          sdk.human_turn_id===input.turnId&&nativeHealth.turnId===input.turnId&&nativeHealth.turnSeq===input.turnSeq;
        return request('peer.prompt',verified?{...prompt,...sdk}:prompt,{mutation:true});
      }
      const {human_origin,human_turn_id,human_input_at}=input;
      const human=human_origin!==undefined||human_turn_id!==undefined||human_input_at!==undefined?claudeHumanPromptSchema.parse({human_origin,human_turn_id,human_input_at}):{};
      return request('peer.prompt',{...prompt,...human,composer_credential:input.composer_credential},{mutation:true});
    }
    case'turn-stop-check':return request('peer.turn.stop',{actor,...stop},{mutation:true,timeout:1500,start:false});
    case'turn-completed':{
      const facts=claudeTurnCompletedSchema.parse({turn_id:input.turn_id,completed_at:input.completed_at,stats:input.stats,background:input.background,interventions:input.interventions});
      return request('peer.turn.completed',{actor,...facts},{mutation:true,timeout:2000,start:false});
    }
    case'config':{
      if(input.origin!=='composer'||input.agentId)throw new BridgeError('config_human_origin_required','配置命令必须由本窗口用户在 Claude 原生输入框提交。');
      const args=configurationArguments(z.string().parse(input.args));
      return request('config.human',{actor,origin:'composer',args,composer_credential:input.composer_credential},{mutation:true});
    }

    case'human-refused':return request('config.human.refused',{actor,command:z.enum(['config','pair','switch']).parse(input.command),origin:z.string().max(64).parse(input.origin),surfaces:z.array(z.string().max(32)).max(8).parse(input.surfaces)},{mutation:true});
    case'config-model':{
      if(input.agentId)throw new BridgeError('subagent_denied','配置入口只接受独立根会话。');
      return request('config.model',{actor,input:input.input},{mutation:true}).then(modelConfigResult);
    }
    case'ref-expand':return request('ref.expand',{actor,text:input.text});
    case'tip-agent':return request('tip.agent',{actor,text:input.text});
    case'tip-sync':return request('tip.sync',{actor,usage:input.usage,compaction:input.compaction});
    case'reload-attempt':return request('mod.reload.attempt',{actor,attempt_id:input.attempt_id,target_revision:input.target_revision,update:input.update},{mutation:true});
    case'ref-capture':{
      const agents=z.array(z.object({id:z.string(),parentId:z.string().optional()})).parse(input.agents);
      let id=z.string().parse(input.agent_id);const seen=new Set<string>();
      while(id){if(seen.has(id))throw new BridgeError('unverified_parent','Claude 子代理父链存在循环。');seen.add(id);const agent=agents.find(a=>a.id===id);if(!agent)throw new BridgeError('unverified_parent','子代理不属于当前原生会话。');id=agent.parentId??'';}
      return request('ref.capture',{actor,agent_id:input.agent_id,text:input.text});
    }
    default:throw new BridgeError('unknown_mod_operation','不支持的 Mod 操作。');
  }};
  const value=await execute();let readTransport;
  if(input.read_credential&&['register','context-start','status'].includes(input.operation))try{
    readTransport=await request('mod.read.open',{actor,credential:input.read_credential},{start:false,timeout:2000});
  }catch{                        }
  const response=modResponse(input,value,{sessionId:identity.record.sessionId,binding:registered.binding});
  if(!response||typeof response!=='object')return response;
  const turnFloor='context'in response?registered.turnFloor:undefined,scope=latches&&'context'in response?registered.turnScope:undefined;
  return readTransport||turnFloor!==undefined||scope?{...response,...(readTransport?{readTransport}:{}),...(turnFloor!==undefined?{turnFloor}:{}),...(scope?{turnScope:scope}:{})}:response;
}

