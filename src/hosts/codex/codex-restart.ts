import {existsSync} from 'node:fs';
import { assertSessionProfileAvailable, planCodexResume, resumeSession, waitForSessionProfile, snapshotLiveSession, verifyRestartProfileCurrent, type SessionPolicy, type SessionProfile, type SessionProfileReadOptions } from './codex-session-profile.js';
import {BridgeError,RuntimeRecoveryHold,describeError} from '../../shared/errors.js';
import {remainingTime} from '../../shared/time-budget.js';
import {type Endpoint,type Peer} from '../../types.js';
import {readJson} from '../../shared/files.js';
import {removeOwnedSocket} from '../../ipc/home.js';
import type { ProcessIdentity } from '../../process/process.js';
import type { RpcClient,RpcMessage } from '../../ipc/rpc.js';
import { readCodexThread } from './codex-evidence.js';
import { stopOwnedProcess } from '../../process/process-stop.js';
import { retireDeadOwnedProcess, ownedProcesses, ownedRecordState, releaseOwnedProcess, type OwnedProcessRecord } from '../../process/owned-processes.js';
import { runtimeFor, removeManagedRuntime, saveManagedRuntime, type ManagedRuntime } from '../managed-runtimes.js';
import { assertRuntimeWorkloadIdle, codexNativeHelperInfrastructure, createMcpWorkload, mcpCommands, nativeMcpPath, nxbridgeMcpCommands, nxbridgeRuntimeInfrastructure, ownedWindowsConsoleInfrastructure, pluginMcpCommands } from '../../process/runtime-workload.js';
import type {McpCommandContext} from '../../process/mcp-command.js';
import type {McpCleanupReceipt} from '../../process/posix/mcp-groups.js';
import {runCli} from '../../process/host-command.js';
import {loadConfig} from '../../config/load.js';
import {profileState} from '../launch-profiles.js';
import {cleanInstanceEnvironment,environmentPath} from '../../process/environment.js';
import type { TargetSelector } from '../../broker/pairing/admin-target.js';
import { verifyCodexNativeGeneration, verifyDedicatedCodex } from './codex-isolation.js';
import { codexThreadIdle } from './codex-thread-state.js';
import {CodexNativeRpc} from './codex-native-rpc.js';
import {custodyInvalidation} from './codex-handoff.js';
import {assertCodexFamilyWork,assertCodexRuntimeScope,assertCodexWorkIdle as idle,assertNoPendingCodexWork,codexThreadLoaded,durable,forgetAbsentChildControls,probeCodexChildWork,type CodexChildWorkControl} from './codex-runtime-work.js';
import { prepareRestartProfile } from './codex-restart-profile.js';
import type {ConfirmCodexTailTurn,VerifyCodexRestartDeliveries} from './adapter.js';
import type {CodexTerminalTurn} from './codex-turn-evidence.js';
import type { CodexServiceTierError } from './codex-service-tier.js';
import { timeCodexRestart, traceCodexRestartMcpCleanup,traceCodexRestartReplacement } from './codex-restart-timing.js';
import type {CodexRuntimeRoute} from './codex-lineage.js';

export interface CodexRestartResult {endpoint:string;oldPid:number;pid:number;resumed:any;notes?:string[];mcpCleanup?:McpCleanupReceipt[]}
export interface RestartSelector extends TargetSelector {partner?:true;expected_runtime?:CodexRuntimeRoute;expected_membership_id?:string;preserve_pause?:true;hooks_refresh?:true}
interface Runtime {endpoint:string;pid:number;procStart?:string}
interface CodexStopOptions extends SessionProfileReadOptions {
  peer:Peer;endpoint:Endpoint;home:string;connect:(address:string)=>Promise<RpcClient>;connectOld?:(address:string)=>Promise<RpcClient>;guard:(stage?:'prepare')=>void;
  profileReadGuard?:()=>void;claimStop?:()=>void;
  profile?:SessionProfile;inspect?:(address:string)=>Promise<RpcClient>;verifyDelivery?:VerifyCodexRestartDeliveries;observeThread?:(thread:any)=>void;onStopped?:()=>void;onStopSubmitted?:()=>void;
  deliveryChildren?:readonly string[];
  acquire?: (rpc:RpcClient,runtime:ManagedRuntime)=>Promise<SessionProfile>;
  borrowLostSocket?:(saved:ManagedRuntime,native:ProcessIdentity)=>Promise<RpcClient>;
  beforeStop?:()=>void|Promise<void>;
  verifyResume?:(profile:SessionProfile)=>Promise<void>;
  beforeCommit?:()=>Promise<void>;
  restoring?:boolean;
  childControl?:CodexChildWorkControl;
}

function runtimeOwners(home:string,saved:ManagedRuntime):OwnedProcessRecord[]{
  return ownedProcesses(home).records.filter(value=>value.proof.launchId===saved.id||saved.kind==='legacy'&&value.proof.launchId===saved.endpoint
    ||value.role==='codex-runtime'&&value.identity.pid===saved.pid&&value.identity.startedAt===saved.procStart);
}

export async function codexMcpCommandContext(home:string,saved:ManagedRuntime,native:ProcessIdentity,cwd:string):Promise<McpCommandContext>{
  let environment=saved.launchEnvironment;

  if(!environment){
    const launchProfile=saved.profileId?profileState(home).profiles.find(value=>value.id===saved.profileId&&!value.kind&&value.capturedAt<=saved.createdAt):undefined;
    const captured=launchProfile?cleanInstanceEnvironment(launchProfile.env).env:undefined;
    if(captured)environment={path:environmentPath(captured),pathExt:Object.entries(captured).find(([key])=>key.toUpperCase()==='PATHEXT')?.[1]};
  }
  return{cwd,path:await nativeMcpPath(native)??environment?.path,pathExt:environment?.pathExt};
}


export async function finishStoppedCodexMcp(onStopped:()=>void,close:()=>void,cleanup:()=>Promise<void>):Promise<void>{
  try{onStopped();}
  finally{try{close();}finally{await cleanup();}}
}

export function restartArguments(args:string[]):RestartSelector{
  if(args.length===2&&args[0]==='codex'&&args[1]==='--partner')return{partner:true};
  const flags={'--session':'session_id','--member':'peer_id','--pair':'pair_id'} as const,key=flags[args[1] as keyof typeof flags];
  if(args[0]!=='codex'||![1,3].includes(args.length)||(args.length===3&&(!key||!args[2]||args[2].startsWith('-'))))throw new BridgeError('invalid_arguments','用法：nxbridge restart codex [--partner | --session <会话 ID> | --member <成员 ID> | --pair <配对 ID>]；--partner 仅供当前 Claude 窗口重启自己的托管搭档。');
  return args.length===3?{[key!]:args[2]}:{};
}

export function manualCodexRestart(peer:Peer,platform:NodeJS.Platform=process.platform):string{

  const quote=(value:string)=>"'"+value.replace(/'/g,platform==='win32'?"''":"'\"'\"'")+"'";
  const args=['codex','--no-daemon','--cd',quote(peer.cwd),...(peer.model?['--model',quote(peer.model)]:[]),...(peer.effort!==undefined?['-c',quote('model_reasoning_effort='+JSON.stringify(String(peer.effort)))]:[]),'resume',quote(peer.sessionId!)];
  return `会话 ${peer.sessionId} 由用户窗口管理，未执行重启。\n等待任务、问题和审批结束后，在原窗口输入 /quit，再在终端执行：\n${args.join(' ')}\n此命令用独立原生运行时恢复原 ID；请勿同时打开原会话的两个窗口。`;
}

export async function restartCodexRuntime(options:CodexStopOptions&{
  start:()=>Promise<string>;onVerifying?:(runtimeId:string,endpoint:string)=>void;onPolicy?:(policy:SessionPolicy,runtimeId:string,endpoint:string)=>void;
  restore:(rpc:RpcClient,id:string,profile:SessionProfile,runtime:ManagedRuntime)=>ReturnType<typeof resumeSession>;
}):Promise<CodexRestartResult>{
  const stopped=await timeCodexRestart('old_runtime',()=>stopCodexRuntime({...options,restoring:true})),id=options.peer.sessionId!;
  try{
    const address=await timeCodexRestart('start_replacement',()=>options.start()),fresh=await timeCodexRestart('connect_replacement',()=>options.connect(address));
    const pending=runtimeFor(options.home,{endpoint:address});if(!pending)throw new BridgeError('runtime_missing','新运行时缺少启动记录。');
    traceCodexRestartReplacement(pending.value.id,pending.value.pid,pending.value.procStart);
    if(!pending.value.sessionVerification){pending.value.sessionVerification={sessionId:id,profile:stopped.profile};saveManagedRuntime(options.home,pending.value);}
    options.onVerifying?.(pending.value.id,address);
    const restored=await timeCodexRestart('restore_replacement',()=>options.restore(fresh,id,stopped.profile,pending.value));
    const runtime=runtimeFor(options.home,{endpoint:address});if(!runtime?.value.pid)throw new BridgeError('runtime_missing','新运行时缺少已核验的进程记录。');
    timeCodexRestart('host_post_ack',()=>{
      options.onPolicy?.(restored.policy,runtime.value.id,address);

      if(!runtime.value.sessionVerification?.restartSourceId){delete runtime.value.sessionVerification;saveManagedRuntime(options.home,runtime.value);}
    });
    return{endpoint:address,oldPid:stopped.oldPid,pid:runtime.value.pid,resumed:restored.resumed,notes:stopped.notes,...(stopped.mcpCleanup.length?{mcpCleanup:stopped.mcpCleanup}:{})};
  }catch(error){throw Object.assign(new BridgeError('restart_incomplete',`旧托管进程已停止，但原会话 ${id} 未完整恢复；已暂停自动投递。原因：`+describeError(error)),{pauseDetail:(error as Partial<CodexServiceTierError>|null)?.pauseDetail,...(stopped.mcpCleanup.length?{mcpCleanup:stopped.mcpCleanup}:{})});}
}


export async function stopCodexRuntime(options:CodexStopOptions):Promise<{oldPid:number;notes:string[];profile:SessionProfile;mcpCleanup:McpCleanupReceipt[]}>{
  const {peer,endpoint,home,connect,guard}=options,id=peer.sessionId!,record=runtimeFor(home,{endpoint:endpoint.address});
  if(!record)throw new BridgeError('unowned_runtime','没有 nxbridge 托管运行时记录，未执行重启；用户 daemon 或远程宿主需要原生重载。');
  const filename=record.file,saved=record.value;
  if(timeCodexRestart('owners_read',()=>ownedProcesses(home)).records.some(r=>r.releasedToUser&&(r.identity.pid===saved.pid||r.proof.launchId===saved.id||r.proof.launchId===saved.endpoint)))throw new BridgeError('shared_runtime','这个 App Server 还有你的窗口在用，nxbridge 不会重启它。请在对应的 Codex 窗口里退出后重新打开。');
  const verify=async()=>{
    const current=existsSync(filename)?readJson<ManagedRuntime>(filename):undefined;
    if(saved.endpoint!==endpoint.address||!current||current.pid!==saved.pid||current.procStart!==saved.procStart||current.endpoint!==saved.endpoint
      ||(options.beforeStop||options.borrowLostSocket)&&(current.id!==saved.id||current.owner!==saved.owner||current.peerId!==peer.id||current.sessionId&&current.sessionId!==id))
      throw new BridgeError('runtime_changed','运行时归属记录已经变化，未执行重启。');
    return timeCodexRestart('native_generation',()=>verifyCodexNativeGeneration(saved,home));
  };
  const originalNative=await verify();
  if(!options.borrowLostSocket)await timeCodexRestart('dedicated_endpoint',()=>verifyDedicatedCodex(saved.endpoint,originalNative));
  const rpc=await timeCodexRestart('connect_old',()=>options.borrowLostSocket?options.borrowLostSocket(saved,originalNative):(options.inspect??options.connectOld??connect)(endpoint.address));
  let removeTailObservers:(()=>void)|undefined;
  try{
  const inspectThread=(thread:any,allowUnloaded=false)=>{options.observeThread?.(thread);idle(thread,allowUnloaded);};
  if(options.acquire&&await codexThreadLoaded(rpc,id))throw new RuntimeRecoveryHold('owned_subscription_waiting','要等后台 Codex 这个会话闲下来、被 Codex 卸载后，才能完成迁移前的核对；消息已保留。');
  await timeCodexRestart('runtime_scope',()=>assertCodexRuntimeScope(rpc,id,{inspectOnly:!!options.childControl,observed:loaded=>forgetAbsentChildControls(home,saved,threadId=>loaded.has(threadId))}));

  const acquired=await timeCodexRestart('acquire_subscription',()=>options.acquire?.(rpc,saved));
  const readThread=()=>timeCodexRestart('native_thread_check',()=>readCodexThread(rpc,id));
  const readIdleThread=async()=>{const thread=await readThread();inspectThread(thread,true);return thread;};
  const live={thread:await readThread()};inspectThread(live.thread,true);await timeCodexRestart('terminal_proof_first',()=>durable(live.thread));
  const prepareGuard=()=>guard('prepare');
  const inspectRuntimeScope=async(phaseGuard:()=>void=guard,deliveryChildren?:readonly string[])=>{
    const children=await timeCodexRestart('runtime_scope',()=>assertCodexRuntimeScope(rpc,id,{deliveryChildren,observed:loaded=>forgetAbsentChildControls(home,saved,threadId=>loaded.has(threadId)),
      ...(options.childControl?{probe:(threadId,metadata)=>probeCodexChildWork(home,saved,threadId,()=>codexThreadLoaded(rpc,threadId),
        (method,beforeSend)=>options.childControl!(rpc,method,threadId,beforeSend),phaseGuard,metadata)}:{})}));
    const thread=await readIdleThread();
    return{thread,children};
  };
  let owners:OwnedProcessRecord[]|undefined,mcpWorkload:ReturnType<typeof createMcpWorkload>|undefined,inspectWorkload:(()=>Promise<void>)|undefined;
  const prepareWorkload=async()=>{
    const config=(await timeCodexRestart('native_config',()=>rpc.request('config/read',{cwd:peer.cwd},{timeout:3000}))).config;

    const inventory=saved.configHome&&config?.features?.plugins!==false?await runCli('codex',['plugin','list','--json'],{home,cwd:peer.cwd,
      config:{...loadConfig(home),codexHome:saved.configHome},timeout:10000}).then(raw=>JSON.parse(raw)).catch(()=>undefined):undefined;
    const commands=[...mcpCommands(config?.mcp_servers),...(saved.configHome?[...nxbridgeMcpCommands(home,'codex',saved.configHome),...pluginMcpCommands(inventory,saved.configHome)]:[])];
    const native=await verify(),commandContext=await codexMcpCommandContext(home,saved,native,peer.cwd);
    owners=timeCodexRestart('owners_read',()=>runtimeOwners(home,saved));
    mcpWorkload=createMcpWorkload(native,commands,commandContext,async root=>await codexNativeHelperInfrastructure(native,root)||await nxbridgeRuntimeInfrastructure(home,root));
    inspectWorkload=()=>timeCodexRestart('runtime_workload',()=>assertRuntimeWorkloadIdle({native,owners:owners!,infrastructure:async(candidate,scope)=>ownedWindowsConsoleInfrastructure(candidate,scope)||await mcpWorkload!.infrastructure(candidate,scope)}));
    return native;
  };
  if(options.beforeCommit){
    if(!options.childControl)throw new BridgeError('native_work_unverified','没法检查这个后台 Codex 的子代理任务，这次没有重启。');
    const family=()=>timeCodexRestart('family_precheck',()=>assertCodexFamilyWork(rpc,id,{home,runtime:saved,guard:prepareGuard,childControl:options.childControl!}));
    await family();await prepareWorkload();await inspectWorkload!();await options.beforeStop?.();
    await timeCodexRestart('acquire_restart_hold',()=>options.beforeCommit!());

    live.thread=await family();await verify();await inspectWorkload!();await mcpWorkload!.recheck();prepareGuard();
  }

  const profileRead={deadline:options.deadline,signal:options.signal,guard:options.profileReadGuard??(()=>guard('prepare'))};
  let profile:SessionProfile;
  try{
    profile=options.profile??acquired??await timeCodexRestart('profile_snapshot',()=>codexThreadIdle(live.thread)?snapshotLiveSession(rpc,id,live.thread.path!,options.verifyResume,profileRead):waitForSessionProfile(live.thread.path,id,undefined,profileRead));
    assertSessionProfileAvailable(profile);
    if(!profile.verified||!profile.complete)throw new BridgeError('profile_unavailable','无法核验原会话完整持久设置，未停止原运行时。');
    if(options.restoring)planCodexResume(id,profile,peer.cwd,{exact:true});
  }catch(error){
    if(options.restoring&&error instanceof RuntimeRecoveryHold&&error.code==='owned_profile_unverified')
      throw new RuntimeRecoveryHold(error.code,'无法确认后台 Codex 原来的模型、推理强度、服务档位和安全设置，为免换成别的设置，这次没有重启，原来的进程照常运行。');
    throw error;
  }
  await timeCodexRestart('resume_prerequisites',()=>options.verifyResume?.(profile));
  const unloaded=live.thread.status?.type==='notLoaded';
  await verify();await assertNoPendingCodexWork(rpc,id,{allowUnloaded:unloaded});
  const checked=options.verifyDelivery&&options.deliveryChildren?.length
    ?await inspectRuntimeScope(prepareGuard,options.deliveryChildren):{thread:await readIdleThread(),children:[]};
  const verified=checked.thread;
  if(unloaded&&verified.status?.type!=='notLoaded')throw new BridgeError('session_busy','已卸载线程在停止核验期间重新加载，未停止运行时。');
  const tailTurns=new Map<string,{path:string;terminal:CodexTerminalTurn}>();
  let stopSubmitted=false,tailInterrupted=false,mcpCleanup:McpCleanupReceipt[]=[];
  const tailChanged=()=>new RuntimeRecoveryHold('history_read_unverified','原生线程的最新终态无法与缺口前已闭合的记录对应，保留原进程和未知投递。');
  const watchedTailThreads=new Map<string,object|true>();
  let tailRevoked=false;
  const readPermit=(threadId:string)=>rpc instanceof CodexNativeRpc?rpc.threadGuard?.('thread/read',threadId,{}):true;
  const assertTailCurrent=()=>{
    if(tailRevoked||rpc.closed)throw tailChanged();
    for(const [threadId,permit] of watchedTailThreads)if(readPermit(threadId)!==permit)throw tailChanged();
  };
  const watchTailThread=(threadId:string)=>{
    if(watchedTailThreads.has(threadId))return;
    const permit=readPermit(threadId);
    if(!permit)throw tailChanged();
    watchedTailThreads.set(threadId,permit);
  };
  const revokeTailThread=(threadId:string)=>{if(watchedTailThreads.has(threadId))tailRevoked=true;};
  const revokeTailRequest=(message:RpcMessage)=>revokeTailThread(message.params?.threadId);
  const observeTailNotification=(message:RpcMessage)=>{
    const {method,params}=message,invalidated=custodyInvalidation(message);
    if(stopSubmitted&&method==='turn/completed'&&params?.turn?.status==='interrupted'&&watchedTailThreads.has(params.threadId))tailInterrupted=true;
    if(invalidated)revokeTailThread(invalidated);
    else if(method==='thread/started')revokeTailThread(params?.thread?.id);
    else if(method==='thread/status/changed'&&!codexThreadIdle({status:params?.status})||
      method==='turn/started'||method==='turn/completed'||method==='item/started'||method==='item/completed')revokeTailThread(params?.threadId);
  };
  const requireTailTurn=async(threadId:string,path:string,terminal:CodexTerminalTurn)=>{
    assertTailCurrent();
    const thread=await readCodexThread(rpc,threadId,{requireSummary:true,deadline:options.deadline}),last=thread.turns?.at(-1);
    assertTailCurrent();
    if(thread.path!==path||!codexThreadIdle(thread)||last?.id!==terminal.turnId||last.status!==terminal.status)throw tailChanged();
  };
  const confirmTailTurn:ConfirmCodexTailTurn=async(threadId,terminal)=>{
    const thread=threadId===verified.id?verified:checked.children.find(child=>child.id===threadId);
    if(!thread?.path)throw tailChanged();
    if(!removeTailObservers){
      rpc.prependListener('notification',observeTailNotification);
      rpc.prependListener('threadAbsent',revokeTailThread);
      rpc.prependListener('request',revokeTailRequest);
      removeTailObservers=()=>{rpc.off('notification',observeTailNotification);rpc.off('threadAbsent',revokeTailThread);rpc.off('request',revokeTailRequest);};
    }
    watchTailThread(id);watchTailThread(threadId);

    await requireTailTurn(threadId,thread.path,terminal);
    tailTurns.set(threadId,{path:thread.path,terminal});
  };
  if(options.verifyDelivery){
    await timeCodexRestart('terminal_proof_final',()=>durable(verified));
    await timeCodexRestart('delivery_proof',()=>options.verifyDelivery!(verified,checked.children,confirmTailTurn));
  }guard();
  const notes:string[]=[];
  const incompleteStop=(failure?:{error:unknown})=>Object.assign(new BridgeError('restart_incomplete',
    `旧托管进程已收到停止请求，但原会话 ${id} 未完整恢复；已暂停目标自动投递，请检查原宿主后再恢复。`+
    (tailInterrupted?' 停止期间收到原生轮次中断事件，未知投递仍保留。':'')+
    (failure?' 原因：'+describeError(failure.error):'')),mcpCleanup.length?{mcpCleanup}:{});
  try{
    if(options.beforeStop||options.borrowLostSocket){
      const native=inspectWorkload?await verify():await prepareWorkload();
      await inspectRuntimeScope();
      await inspectWorkload!();
      if(options.borrowLostSocket&&await options.borrowLostSocket(saved,native)!==rpc)
        throw new BridgeError('codex_socket_idle_unverified','原连接在空闲核验后发生变化，未停止原会话。');
      if(!options.borrowLostSocket)await timeCodexRestart('dedicated_endpoint',()=>verifyDedicatedCodex(saved.endpoint,native));
    }else await inspectRuntimeScope();
    guard();
    const preserve=options.restoring||options.beforeStop||options.borrowLostSocket?prepareRestartProfile(home,saved,profile,{...(profile.live?{}:{recycle:true as const}),...(saved.kind==='legacy'&&options.acquire?{legacy:true as const}:{})}):undefined;
    if(options.beforeStop)await timeCodexRestart('before_stop',()=>options.beforeStop!());
    if(options.restoring)await timeCodexRestart('profile_recheck',()=>verifyRestartProfileCurrent(profile,options));
    if(options.beforeStop||options.borrowLostSocket){

      await inspectWorkload?.();
      await mcpWorkload?.recheck();
      await inspectRuntimeScope();await assertNoPendingCodexWork(rpc,id,{allowUnloaded:unloaded});
    }
    if(options.restoring||options.beforeStop)guard();
    if(tailTurns.size){
      await timeCodexRestart('tail_terminal_recheck',()=>Promise.all([...tailTurns].map(([threadId,proof])=>requireTailTurn(threadId,proof.path,proof.terminal))));
      guard();
    }
    options.signal?.throwIfAborted();
    if(options.deadline!==undefined)remainingTime(options.deadline,Infinity);
    if(rpc.closed)throw new BridgeError('disconnected','原生连接在停止前断开，未停止原会话。');

    const submitStop=()=>{options.claimStop?.();preserve?.();options.onStopSubmitted?.();stopSubmitted=true;};
    const beforeSignal=tailTurns.size?()=>{
      assertTailCurrent();guard();options.signal?.throwIfAborted();
      if(options.deadline!==undefined)remainingTime(options.deadline,Infinity);
      submitStop();
    }:undefined;
    if(!beforeSignal)submitStop();
    await timeCodexRestart('stop_process',()=>stopOwnedProcess({pid:saved.pid!,startedAt:saved.procStart!},{timeout:15000,beforeSignal}));
    if(!stopSubmitted)throw new RuntimeRecoveryHold('history_read_unverified','发出停止信号前原运行时已退出，本次保留未知投递。');
    await finishStoppedCodexMcp(()=>timeCodexRestart('old_runtime_offline',()=>options.onStopped?.()),()=>rpc.close(),async()=>{
      mcpCleanup=await timeCodexRestart('cleanup_mcp_groups',()=>mcpWorkload?.cleanup()??Promise.resolve([]));
      traceCodexRestartMcpCleanup(mcpCleanup);
    });
    const current=readJson<Runtime>(filename);
    if(current.pid!==saved.pid||current.procStart!==saved.procStart||current.endpoint!==saved.endpoint)throw new BridgeError('runtime_changed','运行时记录已被其他操作更新，停止自动恢复；原会话 ID 保留。');
    for(const receipt of mcpCleanup)if(receipt.note)notes.push(receipt.note);
    try{
      const note=await timeCodexRestart('cleanup_socket',()=>removeOwnedSocket(home,saved.endpoint));if(note)notes.push(note);
    }catch(error){notes.push('旧 socket 清理未完成：'+describeError(error));}
    await timeCodexRestart('cleanup_owners',async()=>{
      const records=owners??timeCodexRestart('owners_read',()=>runtimeOwners(home,saved));
      for(const proof of records.sort((a,b)=>Number(!!(b.windowsJob||b.posixGroup))-Number(!!(a.windowsJob||a.posixGroup))||b.createdAt-a.createdAt))
        if(await ownedRecordState(proof)==='dead')await retireDeadOwnedProcess(proof);else await releaseOwnedProcess(proof);
    });
    timeCodexRestart('cleanup_runtime_record',()=>removeManagedRuntime(record));
  }catch(error){if(!stopSubmitted)throw error;throw incompleteStop({error});}

  if(tailInterrupted)throw incompleteStop();
  return{oldPid:saved.pid!,notes,profile,mcpCleanup};
  }finally{removeTailObservers?.();if(options.inspect&&!rpc.closed)rpc.close();}
}
