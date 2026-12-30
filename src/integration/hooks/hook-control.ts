import { randomUUID } from 'node:crypto';
export {modelError} from '../mcp/model-error.js';
import { brokerCall as callBroker } from '../../ipc/ipc.js';
import {claudeIdentity,claudeRegistration} from '../../hosts/claude/identity.js';
import {codexProcessIdentity,generationFormat} from '../../process/process.js';
import { codexAgentPath } from '../../hosts/codex/adapter.js';
import {bridgeHome,codexHome} from '../../shared/local-paths.js';
import {describeError} from '../../shared/errors.js';
import {HOOK_DENY_REASONS} from '../room-copy.js';
import {isEmbeddedWake,type Actor,type Host} from '../../types.js';
import { hookCommand as runHookCommand } from './hook-command.js';
import { acknowledgeRuntimeNotice, brokerConnectionFailure, collectRuntimeNotices } from '../../broker/health/runtime-monitor.js';
import {runtimeNoticeText,type RuntimeNotice} from '../../broker/health/contracts.js';
import { compactedMessageIds } from '../../broker/delivery/compacted-messages.js';
import {commandHookStart,hookBudget,hookDeadline,hookStartedAt,remainingTime} from '../../shared/time-budget.js';
import {claudeSessionEndHook} from './hook-client.js';
import { disabledMember } from '../../broker/member-control.js';
import { hookRecoveryHeld, unverifiedHookOutput } from '../../broker/health/hook-identity.js';
import { formatStatus } from '../mcp/presentation.js';
import { codexHookApproval } from '../../hosts/codex/codex-permission.js';
import {claudeFallbackRpcName,claudeFallbackTool} from '../../hosts/claude/mcp-authority.js';
import {brokerStartBlocked,codexHookContextBudget,disabledHookPrompt,hookControlPrompt,hookMemberCommand} from './hook-output.js';

export interface HookExecution {
  home?:string;configHome?:string;configHomeExplicit?:boolean;startedAt?:number;deadline?:number;
  claude?:{identity:Awaited<ReturnType<typeof claudeIdentity>>;address?:string;configHome:string;configHomeExplicit?:boolean;ownedLaunch?:{peerId:string;launchId:string}};
  runtime?:Awaited<ReturnType<typeof codexProcessIdentity>>;identityMs?:number;elapsedMs?:number|null;
  mcpNamespace?:'claude'|'nxbridge';
  mcpForm?:boolean;
  mcp?:boolean;
  active?:()=>boolean;
  call?:typeof callBroker;
  localMonitor?:NonNullable<Parameters<typeof collectRuntimeNotices>[7]>['local'];
}
export async function hook(host:Host,input:any,provided:(ack:()=>Promise<void>)=>void,execution:HookExecution={}):Promise<unknown>{
  const began=performance.now(),home=execution.home??bridgeHome(),configHome=execution.configHome??codexHome();
  if(host==='claude'&&input.hook_event_name==='SessionEnd')return claudeSessionEndHook({session_id:input.session_id,reason:input.reason},home);
  const startedAt=execution.startedAt??hookStartedAt();
  const commandStart=host==='codex'&&execution.deadline===undefined?commandHookStart(startedAt):undefined;
  const deadline=execution.deadline??(commandStart===undefined?undefined:hookDeadline(startedAt,hookBudget(host,input.hook_event_name).request,commandStart));
  const brokerCall=<T=any>(method:string,params:unknown={},options:Parameters<typeof callBroker>[2]={})=>(execution.call??callBroker)<T>(method,params,{...options,deadline});
  const control=hookMemberCommand(input);
  const unverified=(changed=false)=>{

    delete input.context_key;
    return unverifiedHookOutput(host,input.hook_event_name,input,changed);
  };
  const staleRegistration=(error:unknown)=>{
    if(hookRecoveryHeld(error))return unverified();
    const failure=error as {operation?:string;uncertain?:boolean};
    if(failure?.uncertain||failure?.operation!=='registration_race')return;

    return unverified(true);
  };
  const disabledResult=()=>{input.nxbridge_disabled=true;return disabledHookPrompt(host,input)??{};};
  const fallback=host==='claude'&&input.hook_event_name==='PreToolUse'&&claudeFallbackTool(input.tool_name);

  if(fallback&&(input.agent_id||input.agent_transcript_path))return{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:HOOK_DENY_REASONS.subagent}};
  if(!control&&disabledMember(home,{host,sessionId:input.session_id}))return disabledResult();
  if(host==='claude'){
    const identity=execution.claude?.identity??await claudeIdentity(input.session_id),address=execution.claude?execution.claude.address:process.env.CLAUDE_CODE_MESSAGING_SOCKET;
    if(address){
      const registration=claudeRegistration(identity,address,undefined,execution.claude);
      if(!input.agent_id&&!input.agent_transcript_path&&typeof input.transcript_path==='string')registration.endpoint.nativeSession={transcriptPath:input.transcript_path};

      registration.contextStart=input.hook_event_name==='SessionStart';
      registration.contextReason=input.source==='clear'?'reset':input.source==='resume'?'switch':'unknown';
      registration.boundaryStartedAt=execution.startedAt??performance.timeOrigin;
      try{await brokerCall('register',registration);}
      catch(error){const skipped=staleRegistration(error);if(skipped)return skipped;throw error;}
    }
    if(fallback){
      const result=await brokerCall<{authorized:boolean}>('claude.mcp.authorize',{
        origin:{sessionId:identity.record.sessionId,pid:identity.pid,procStart:identity.native.startedAt},
        input:{tool_use_id:input.tool_use_id,tool_name:claudeFallbackRpcName(input.tool_name),tool_input:input.tool_input},
      });
      if(!result.authorized)return{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:HOOK_DENY_REASONS.rootProof}};
    }
    return{};
  }
  if(input.hook_event_name==='UserPromptSubmit'&&(input.agent_id||input.agent_transcript_path||input.agent_type||
    input.source!==undefined&&input.source!=='user')&&hookControlPrompt(input.prompt))
    return unverifiedHookOutput(host,input.hook_event_name,input);
  const identityStartedAt=performance.now(),runtime=execution.runtime??await codexProcessIdentity(remainingTime(deadline,10000)),identityMs=execution.identityMs??performance.now()-identityStartedAt,registrationStartedAt=performance.now();
  const disabled=disabledMember(home,{host,sessionId:input.session_id,...runtime,configHome});
  const runControl=async(actor:Actor,command:NonNullable<typeof control>)=>{
    if(command.action==='status')return{decision:'block',reason:formatStatus(await brokerCall('status',{actor},{timeout:8000}))};
    const target=command.host&&command.host!==host?'partner':'self';
    const result=await brokerCall<any>('member.switch',{actor,target,host:command.host,enabled:command.action==='on',user_requested:true,origin:'composer'},{mutation:true,timeout:8000});
    return{decision:'block',reason:result.message};
  };
  if(disabled){
    if(!control)return disabledResult();
    input.nxbridge_disabled=true;
    return runControl({host,memberId:disabled.peerId,sessionId:disabled.sessionId!,callId:randomUUID()},control);
  }
  input.context_key=`${runtime.pid}:${runtime.procStart}:${input.transcript_path??input.session_id}`;
  if(input.hook_event_name==='SubagentStop'&&typeof input.agent_id==='string'&&typeof input.agent_transcript_path==='string'&&typeof input.transcript_path==='string'){
    delete input.agent_path;
    try{input.agent_path=codexAgentPath(input.session_id,input.agent_id,input.agent_transcript_path,input.transcript_path);}
    catch(error){process.stderr.write('nxbridge 子代理路径读取：'+describeError(error)+'\n');}
  }
  const start=input.hook_event_name==='SessionStart';
  const monitor=['PostToolUse','UserPromptSubmit','SessionStart'].includes(input.hook_event_name)&&!input.agent_id&&!input.agent_transcript_path;

  const roomHook=monitor&&!execution.mcp&&!input.agent_type&&!input.via&&
    (input.hook_event_name!=='UserPromptSubmit'||(input.source===undefined||input.source==='user')&&!hookControlPrompt(input.prompt)&&!isEmbeddedWake(input.prompt));
  const collect=(reachable:boolean)=>collectRuntimeNotices(home,'codex',input.session_id,runtime,input.context_key,undefined,undefined,{
    deadline,local:reachable?execution.localMonitor:undefined,
    hook:roomHook?{startedAt,configHome,transcript:input.transcript_path,appServer:runtime.appServer,managedDaemon:runtime.managedDaemon,
      appServerListener:runtime.appServerListener,reachable,active:execution.active,binding:input.actor?.binding}:undefined,
  });

  const startupOutage=(error:unknown)=>host==='codex'&&roomHook&&start&&!execution.localMonitor&&
    brokerStartBlocked(error)&&(error as {code?:string}).code!=='broker_upgrade_pending';
  const offline=async(error:unknown)=>{
    const notices=await collect(false);
    if(!notices.length)throw error;
    if(!brokerStartBlocked(error))process.stderr.write('nxbridge hook：'+describeError(error)+'\n');
    return finish(undefined,notices);
  };
  let registrationWritten=false;
  if((!runtime.appServer||runtime.managedDaemon)&&monitor)try{
    const approval=input.permission_mode?{approval:codexHookApproval(input.permission_mode)}:{};
    const nativeSession=typeof input.transcript_path==='string'&&input.transcript_path?{transcriptPath:input.transcript_path}:undefined;
    const registered=await brokerCall<{binding?:Actor['binding']}>('mcp.register',{host:'codex',sessionId:input.session_id,context_key:input.context_key,cwd:input.cwd??process.cwd(),name:'Codex',kind:'root',boundaryStartedAt:startedAt,contextStart:start,contextReason:input.source==='resume'?'switch':input.source==='fork'?'fork':start&&input.source==='startup'?'reset':'unknown',permission:'unknown',endpoint:{mode:'embedded',address:'',epoch:`embedded:${runtime.pid}:${runtime.procStart}:${input.session_id}`,pid:runtime.pid,procStart:runtime.procStart,generationFormat,configHome,configHomeExplicit:execution.configHome===undefined?!!process.env.CODEX_HOME:execution.configHomeExplicit,nativeSession,codexPermission:approval,mcpNamespace:execution.mcpNamespace,...(execution.mcpForm===undefined?{}:{mcpForm:execution.mcpForm}),...(runtime.managedDaemon?{daemon:{address:'',...approval},processKind:'app-server'}:{})}},
      {mutation:true,start,timeout:start||runtime.managedDaemon?8000:2000,writeAhead:()=>{registrationWritten=true;}});
    input.actor={host:'codex',sessionId:input.session_id,callId:randomUUID(),...(registered.binding?{binding:registered.binding}:{})};
  }catch(error){
    const skipped=staleRegistration(error);if(skipped)return skipped;
    const {code='',uncertain,phase}=error as {code?:string;uncertain?:boolean;phase?:string};
    if(uncertain||phase==='enqueue')throw error;

    if(runtime.managedDaemon){
      if(['daemon_thread_ended','daemon_identity_changed','unverified_parent'].includes(code))return unverified(true);
      if(['daemon_pid_unverified','daemon_unavailable','timeout','broker_timeout'].includes(code))return unverified();
    }

    if(startupOutage(error)){
      if(registrationWritten)throw error;
      return offline(error);
    }
    if(!['ENOENT','ECONNREFUSED','EPIPE','disconnected','broker_timeout','timeout','starting','handoff_retry','stopping','storage_busy','rpc_backpressure','broker_busy'].includes(code))throw error;
    if(!brokerStartBlocked(error))process.stderr.write('nxbridge hook 登记：'+describeError(error)+'\n');
  }
  try{
  if((!runtime.appServer||runtime.managedDaemon)&&!input.actor){
    const current=await brokerCall<{binding?:Actor['binding']}>('context.lookup',{host:'codex',configHome,pid:runtime.pid,procStart:runtime.procStart,session_id:input.session_id,...(runtime.managedDaemon?{threadId:input.session_id}:{}),boundary_started_at:startedAt},{start:false,timeout:2000});
    if(current.binding)input.actor={host:'codex',sessionId:input.session_id,callId:randomUUID(),binding:current.binding};
  }
  }catch(error){if(!['ENOENT','ECONNREFUSED','EPIPE','disconnected','broker_timeout','timeout','starting','handoff_retry','stopping','storage_busy','rpc_backpressure','broker_busy'].includes((error as {code?:string}).code??''))throw error;}
  if(control)return runControl(input.actor??{host,sessionId:input.session_id,callId:randomUUID()},control);
  if(monitor&&start&&input.source==='compact'&&typeof input.transcript_path==='string'){
    try{input.nxbridge_compacted_message_ids=await compactedMessageIds(input.transcript_path);}
    catch(error){process.stderr.write('nxbridge 压缩窗口读取失败：'+describeError(error)+'\n');}
  }
  if(execution.elapsedMs!==null)input.nxbridge_timing={identityMs,registrationMs:performance.now()-registrationStartedAt,elapsedBeforeBrokerMs:execution.elapsedMs===undefined?performance.now():execution.elapsedMs+identityMs+performance.now()-began};
  let result:any,submitted=false;

  try{result=await brokerCall('hook',{...input,nxbridge_rule_output_started_at:startedAt,nxbridge_monotonic_start_ms:commandStart},
    {start,writeAhead:()=>{submitted=true;},mutation:true});}
  catch(error){
    if(hookRecoveryHeld(error))return unverified();
    const {uncertain,phase}=error as {uncertain?:boolean;phase?:string};
    if(uncertain||phase==='enqueue')throw error;
    if(!monitor||input.hook_event_name==='UserPromptSubmit'&&hookControlPrompt(input.prompt))throw error;

    if(input.hook_event_name==='UserPromptSubmit'&&isEmbeddedWake(input.prompt))return{continue:false};
    if(execution.localMonitor||submitted||!brokerConnectionFailure(error,home)&&!startupOutage(error))throw error;
    return offline(error);
  }
  return finish(result);

  async function finish(result:any,notices:RuntimeNotice[]=[]){
    if(disabledMember(home,{host,sessionId:input.session_id,...runtime,configHome}))return disabledResult();
    if(result?.continue===false||input.hook_event_name==='UserPromptSubmit'&&result?.decision==='block')return result;
    if(monitor&&!notices.length)try{notices=await collect(true);}catch(error){process.stderr.write('nxbridge 运行时监测：'+describeError(error)+'\n');}
    const {nxbridge_member_rules:ruleOutput,...output}=result??{};
    if(ruleOutput&&disabledMember(home,{host,sessionId:input.session_id,...runtime,configHome}))return disabledResult();
    const original=output.hookSpecificOutput??{},context=[original.additionalContext,...notices.map(runtimeNoticeText)].filter(Boolean).join('\n\n');
    const withRules=ruleOutput&&[ruleOutput.text,context].filter(Boolean).join('\n\n');
    const writtenRule=typeof withRules==='string'&&Buffer.byteLength(withRules)<=codexHookContextBudget(input.hook_event_name);
    const acknowledgments:(()=>Promise<unknown>)[]=[];
    if(writtenRule)acknowledgments.push(()=>brokerCall('hook.client.ack',{receipt:ruleOutput.receipt},{start:false,mutation:true,timeout:1000}));
    const receipts=notices.filter(notice=>notice.source!=='broker_outage');
    if(receipts.length){

      acknowledgments.push(async()=>{for(const notice of receipts)await acknowledgeRuntimeNotice(home,'codex',input.session_id,runtime,notice.id,'unknown','hook output written; native admission unconfirmed',input.context_key,Math.max(0,Math.min(3000,(deadline??Infinity)-performance.now())),undefined,notice.attemptId);});
    }
    if(acknowledgments.length)provided(async()=>{await Promise.all(acknowledgments.map(ack=>ack()));});
    if(writtenRule||notices.length)return{...output,hookSpecificOutput:{...original,hookEventName:input.hook_event_name,additionalContext:writtenRule?withRules:context}};
    return output;
  }
}

export async function hookCommand(args:string[]):Promise<void>{await runHookCommand(args,hook);}
