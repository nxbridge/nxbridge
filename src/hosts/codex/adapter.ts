import {NativeControls,type ActiveControl} from '../native-controls.js';
import WebSocket from 'ws';
import { backendCodexClient, codexServerVersion, isCodexIdentityError, officialCodexClient } from './codex-client-identity.js';
import {preSubmitError} from '../../storage/storage-errors.js';
import { retireIdleCodexDuplicate } from './codex-duplicate-retirement.js';
import { hostVersion,profileVersionSupported } from '../host-version.js';
import net from 'node:net';
import { proxySocket } from '../../ipc/proxy-socket.js';
import {openSync,closeSync,statSync} from 'node:fs';
import {readCodexRolloutHeader,withRolloutSync} from './codex-rollout.js';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { codexThreadIdle, codexThreadUnmaterialized } from './codex-thread-state.js';
import { profileChangeFailure } from '../../broker/profiles/partner-profile.js';
import type { CodexTierCheckpoint, CommonHostOps, EffectiveModelProfile, HostRuntimeProbe, ProfileApplyOptions } from '../host-contract.js';
import { nativeServiceTier, observedServiceTier, type CodexServiceTierError } from './codex-service-tier.js';
import { codexTierCheckpoint, CodexTierReads, readCodexTier, type CodexTierQuery } from './codex-tier-readback.js';
import { createHash, randomUUID } from 'node:crypto';
import { spawnPosixSupervisor, posixSupervisorExit, startPosixNative } from '../../process/posix/posix-supervisor.js';
import { RpcClient, clearRpcFaults, type RpcMessage } from '../../ipc/rpc.js';
import {BridgeError,DeliveryError,RuntimeRecoveryHold,describeError} from '../../shared/errors.js';
import {HEALTH_WAKE_NOTICE,wakeNotice,type BridgeConfig,type CodexPermissionEvidence,type Endpoint,type ModelProfile,type Peer,type PeerState,type RegisterInput} from '../../types.js';
import {directoryAvailable,directoryKey,sameDirectory} from '../../shared/files.js';
import {bridgeHome,codexHome} from '../../shared/local-paths.js';
import { normalizedHome } from '../../integration/hooks/session-bindings.js';
import {delay} from '../../shared/time.js';
import {remainingTime} from '../../shared/time-budget.js';
import {removeOwnedSocket,socketDirectory} from '../../ipc/home.js';
import {codexSocketTargetMissing,currentCodexSocketAlias,currentUnixSocketProof,linuxOwnsLoopbackListener,proveUnixCodexSocket,type UnixSocketProof} from '../../ipc/unix-socket.js';
import {generationFormat,processIdentity,type ProcessIdentity} from '../../process/process.js';
import { restartCodexRuntime, type CodexRestartResult } from './codex-restart.js';
import { assertCodexRuntimeScope, codexThreadLoaded, codexHookRestartReadiness, forgetAbsentChildControls, loadedCodexThreads, probeCodexRecycleQueue, probeLoadedCodexThread, type CodexChildWorkMethod, type CodexChildWorkPage } from './codex-runtime-work.js';
import {launchDiagnostics,launchEnvironmentProfile,prepareOwnedLaunch,recordHostLaunch,selectHostLaunch,spawnSelectedHost,type HostLaunch} from '../host-launch.js';
import {codexControlLaunch,codexLaunchCommandKey,codexObservedHome,requireCodexHome,sameCodexLogin} from './codex-launch.js';
import { nativeDescendant } from '../../process/process.js';
import { providerRetryInfo } from '../../broker/health/turn-health.js';
import {probeAppServer,probePeerRuntime} from '../../broker/health/probe.js';
import {declareOwnedNative,retireDeadOwnedProcess,ownedProcesses,ownedRecordState,prepareProcessRegistry,releaseOwnedProcess,releaseRecordedProcesses,rememberOwnedChild,rememberOwnedHost,type OwnedProcessRecord} from '../../process/owned-processes.js';
import {ownedProcessState,type OwnedIdentity} from '../../process/process-stop.js';
import {currentCreationBoot,type CreationBoot} from '../../process/creation-boot.js';
import { managedMarker } from '../../install/installation.js';
import { managedRuntimes, runtimeFor, endpointRuntime, saveManagedRuntime, writeExistingRuntime, removeManagedRuntime, managedRuntimeState, managedRuntimeNativeState, managedRuntimeToken,createRuntimeToken,localCodexEndpoint,assertManagedRuntimeEndpoint,preparedLaunchEnvironment,managedSessionLaunchAffinity,provedManagedSessionLaunch,reconcileManagedRuntimeConflicts,pendingManagedRuntimeEvidence,sameCreationRuntime,type ManagedRuntime, type RuntimeRecord } from '../managed-runtimes.js';
import { launchIndependentWindows } from '../../process/windows/windows-background.js';
import { requireDedicatedCodex, verifyCodexNativeGeneration, verifyDedicatedCodex, verifyDedicatedCodexArguments, requireRestoreBootstrap, restoreBootstrapKey, codexRuntimeArguments } from './codex-isolation.js';
import {projectHookTrust} from './codex-hook-trust.js';
import {configClient} from './stdio-codex.js';
import {persistentSocketDirectory} from '../../process/posix/persistent-socket-directory.js';
import {completeRestartProfile,pendingCodexRestartLogin,pendingRestartTakeoverEvidence,pendingRestartVerification} from './codex-restart-profile.js';
import {acceptedTakeoverProfile,captureNamedTakeoverDefinition,readTakeoverPolicy,restartTakeoverEvidence,takeoverPolicyEvidence,takeoverRestoreArgs} from './codex-takeover-permission.js';
import {canOrderPermission,drainPermissionQueue,permissionRejection,permissionWriter,permissionWriterExited,requirePermissionOrder} from './codex-permission-order.js';
import {sameTakeoverPermission,sameTakeoverScope,type AcceptedTakeoverPermission,type TakeoverPermissionEvidence,type TakeoverRestoreIntent} from '../takeover-permission.js';
import { timeCodexRestart, traceCodexRestartReplacement } from './codex-restart-timing.js';
import { selectSessionLaunch } from '../session-launch.js';
import { launchProfileSource, recordManagedSessionLaunch, sameLaunchProfileSource, type LaunchProfileAffinity, type LaunchProfileDecision } from '../launch-profiles.js';
import { restoreState } from '../../broker/pairing/pair-restore.js';
import { backgroundState, requireBackgroundRetry } from '../background-state.js';
import { catchUpCodexHistory, codexMessageReadTool, codexReceiptKey, codexToolOutputReceipts, readCodexHistory, type CodexToolReceipt, type HistoryCursor, type HistoryEvidence } from './codex-history.js';
import { catalogCodexThreads, codexTurnSummaryPage, observeCodexThreadIdentity, readCodexThread, readCodexItems } from './codex-evidence.js';
import { classifyCodexPermission, codexRuntimeEvidence } from './codex-permission.js';
import { markOwnedCreationAbsent, ownedCreationWasAbsent, startOwnedCodex, unloadFailedOwnedCodex } from '../owned-launch-policy.js';
import type { PermissionClass } from '../../types.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import { assertSessionProfileAvailable, materializeCodexResumeSettings, resumeSession, readSessionProfile, waitForSessionProfile, sessionFile, planCodexResume, planTakenOverCodexResume, verifyCodexResumeAck, verifyResumedSession, verifyRestartProfileCurrent, readAppliedSessionSettings, withPersistedCodexPermission, type SessionProfile, type SessionPolicy } from './codex-session-profile.js';
import {verifyCodexResumeIdentity,verifyCodexResumePrerequisites} from './codex-resume-prerequisites.js';
import { CodexOwnedRoutes, exitedOwnedCodexRoute, ownedCodexLease, type OwnedCodexRoute, type OwnedCodexSource } from './codex-owned-routes.js';
import { CodexNativeRpc, injectCodexPickup, codexStartedTurn, submitCodexMutation } from './codex-native-rpc.js';
import type {CodexFunctionOutput,CodexInjectionGuard} from '../host-contract.js';
import { codexParent, codexRuntimeEndpoint, codexSubagent, codexUserWindow } from './codex-lineage.js';
import { codexThreadState } from './codex-thread-state.js';
import { queueCodexWake } from './queue-wake.js';
import type { CodexTurnCause,CodexTurnOriginProvider } from './codex-turn-origin.js';
import {CodexTurnControl,type CodexTurnTarget,type TurnControlMethod} from './codex-turn-control.js';
import {acquireCodexGroups,custodyInvalidation,handoffUnavailable,parkCodexGroups,
  type CustodyAcquisition,type CustodyOffer,type ParkedCustody,type ProvisionalCodexGroup} from './codex-handoff.js';
import {CodexHandoffObservations,prepareCodexOffers,type HandoffCandidate} from './codex-handoff-source.js';
import {CodexSubmissions,type CodexSubmission} from './codex-submissions.js';
import { codexRecycleRuntimeGeneration, collectCodexRecycleEvidence, inspectCodexRecycleLaunch, inspectCodexRecycleOld, latestTurn, persistCodexRecycleProfile, planExactCodexRecycle, retireCodexRecycleOld, stopCodexRecycleOld, type CodexRecycleObservation } from './codex-recycle.js';
import { sameCodexRecycleGeneration } from '../../broker/recovery/codex-recycle.js';
import type { CodexRecycleGeneration, CodexRecyclePorts, CodexRecycleProfileRef } from '../../broker/recovery/codex-recycle.js';

interface PreparedRuntimeLaunch {launch:HostLaunch;authenticatedLoopback:boolean}
export interface CodexCreationScope {runtimeId:string;boot?:CreationBoot}
type RecycleObservation=Extract<CodexRecycleObservation,{runtime:ManagedRuntime}>;
type RecycleHostPorts=Pick<CodexRecyclePorts,'observe'|'persistProfile'|'inspectOld'|'stop'|'retireOld'|'prepareLaunch'|'launch'|'inspectLaunch'|'verify'>;
interface RecycleAdmission {input:RegisterInput;rpc:RpcClient;runtime:ManagedRuntime;policy:SessionPolicy;receipts:HistoryEvidence['receipts'];revision:number}
type RecycleHandback=RegisterInput&{runtime:ManagedRuntime};
type RecycleLaunchProof=NonNullable<CodexRecycleProfileRef['launch']>;
function sameRecycleLaunch(source:RecycleLaunchProof,current:Partial<Pick<RecycleLaunchProof,'configHome'|'configHomeExplicit'|'executable'|'method'|'commandKey'>>):boolean{

  return !!current.configHome&&sameCodexLogin(source,current.configHome,current.configHomeExplicit)&&!!current.executable&&sameDirectory(current.executable,source.executable)
    &&current.method===source.method&&current.commandKey===(source.commandKey||codexLaunchCommandKey({executable:{command:current.executable,prefix:[]}}));
}

function compatibleRecycleVersion(previous:string,next:string|undefined):boolean{
  return !!next&&profileVersionSupported(previous,'0.166.0')&&profileVersionSupported(next,previous);
}
function sameRecycleProfile(source:RecycleLaunchProof,current:LaunchProfileAffinity&{profileSourceDecision?:LaunchProfileDecision},sessionId:string):boolean{

  if(sameLaunchProfileSource(source.profileSource,current.profileSource))return true;
  if(source.profileSource&&current.profileSource&&current.profileSourceDecision!=='fallback')return false;
  return source.profileId===current.profileId||current.profileSource?.kind==='managed'&&current.profileSource.sessionId===sessionId;
}
export type ConfirmCodexTailTurn=(threadId:string,terminal:import('./codex-turn-evidence.js').CodexTerminalTurn)=>Promise<void>;
export type VerifyCodexRestartDeliveries=(thread:CodexThread,children?:readonly CodexThread[],confirmTailTurn?:ConfirmCodexTailTurn,loadedIds?:ReadonlySet<string>)=>Promise<void>;

export interface CodexRestartOptions {
  identityMigration?:boolean;verificationRecovery?:boolean;lostSocketRecovery?:boolean;requesterSession?:string;
  profileReadGuard?:()=>void;claimStop?:()=>void;beforeColdResume?:()=>void;
  wakeTurnId?:string;deliveryTurns?:readonly string[];deliveryChildren?:readonly string[];verifyDelivery?:VerifyCodexRestartDeliveries;
  refreshHooks?:boolean;
  beforeStop?:()=>void|Promise<void>;beforeLaunch?:()=>void|Promise<void>;beforeCommit?:()=>Promise<void>;onStopSubmitted?:()=>void;
}
interface AppServerConnectionProof {runtimeId:string;image:string;socket:UnixSocketProof}

export interface CodexThread {
  id:string;cwd:string;name?:string;ephemeral?:boolean;parentThreadId?:string|null;forkedFromId?:string|null;threadSource?:string;path?:string;
  status?:{type:string;activeFlags?:string[]};source?:any;turns?:any[];
  modelProvider?:string;model?:string|null;reasoningEffort?:string|null;progressEvidence?:boolean;
}


function imageConfig(config:any, providerId:string) {
  if(!config)return;
  const provider=config.model_providers?.[providerId];
  return {model_provider:config.model_provider,openai_base_url:config.openai_base_url,chatgpt_base_url:config.chatgpt_base_url,
    model_catalog_json:config.model_catalog_json,mcpNames:Object.keys(config.mcp_servers??{}),
    model_providers:provider?{[providerId]:{base_url:provider.base_url,wire_api:provider.wire_api,
      extended:!!(provider.http_headers||provider.env_http_headers||provider.query_params)}}:{}};
}

export interface CodexContextReceipt extends CodexToolReceipt {turnId:string;itemId:string;callId?:string}
export interface CodexInjectionReadOptions {cursor?:HistoryCursor;tail?:boolean;since?:number;turnIds?:readonly string[];newDelivery?:boolean;observeTurn?:boolean}

export function codexContextReceipts(item:any,turnId:unknown):CodexContextReceipt[]{
  if(typeof item?.id!=='string'||!item.id||typeof turnId!=='string'||!turnId)return[];
  let receipts:CodexToolReceipt[];
  if(item.type==='functionCallOutput'&&codexMessageReadTool(item.name,item.namespace)){
    receipts=codexToolOutputReceipts(item.output);
  }else if(item.type==='mcpToolCall'&&item.server!==undefined&&codexMessageReadTool(item.tool,item.server)&&item.status==='completed'&&!item.error){
    const content=item.result?.content;
    if(!Array.isArray(content))return[];
    receipts=codexToolOutputReceipts(content);
  }else return[];
  const callId=item.callId??item.call_id;
  return [...new Map(receipts.map(receipt=>[codexReceiptKey(receipt),receipt])).values()].map(receipt=>({...receipt,turnId,itemId:item.id,
    ...(typeof callId==='string'&&callId.startsWith('nxbridge-')?{callId}:{})}));
}


export function codexAgentPath(sessionId:string,agentId:string,transcript:string,parentTranscript:string):string|undefined{

  const metadata=(filename:string,id:string)=>withRolloutSync(filename,id,(_fd,_snapshot,header)=>header.meta,{allowAppend:true});
  const parent=metadata(parentTranscript,sessionId),meta=metadata(transcript,agentId);
  if(parent?.session_id!==sessionId||meta?.session_id!==sessionId)throw new BridgeError('unverified_parent','子代理及根元数据与 hook 身份不符。');
  return typeof meta.agent_path==='string'?meta.agent_path:undefined;
}

interface AppServerConnectionOptions {readOnly?:boolean;signal?:AbortSignal;launch?:HostLaunch;configHome?:string;configHomeExplicit?:boolean;sessionId?:string;authorize?:()=>void}
interface TransportInspection {start:()=>boolean;current:()=>boolean;signal:AbortSignal;defer:(work:Promise<boolean>)=>void}
const sharedDaemonAddress=/[\\/]app-server-(?:control|daemon)[\\/]/i;
export async function connectAppServer(endpoint:string,config:BridgeConfig,bearerToken?:string,home=bridgeHome(),options:AppServerConnectionOptions={}):Promise<RpcClient>{
  return (options.readOnly?backendCodexClient:officialCodexClient)(()=>openAppServerTransport(endpoint,config,bearerToken,home,options));
}

async function openAppServerTransport(endpoint:string,config:BridgeConfig,bearerToken:string|undefined,home:string,connection:AppServerConnectionOptions):Promise<RpcClient>{
  const {signal}=connection;
  signal?.throwIfAborted();
  let proxy:ReturnType<typeof spawnSelectedHost>|undefined;
  const launchId=randomUUID();let cleanup:Promise<void>|undefined;
  const stopProxy=()=>{if(!proxy)return;cleanup??=releaseRecordedProcesses(home,record=>record.proof.launchId===launchId).then(notes=>{for(const note of notes)process.stderr.write(note+'\n');}).catch(error=>{process.stderr.write('proxy 回收未完成：'+describeError(error)+'\n');});};




  const options:WebSocket.ClientOptions&{closeTimeout:number}={handshakeTimeout:5000,closeTimeout:1000,maxPayload:16*1024*1024,perMessageDeflate:false};
  if(!endpoint.startsWith('unix://')){
    await assertManagedRuntimeEndpoint(home,endpoint,undefined,()=>signal?.throwIfAborted());
    signal?.throwIfAborted();
    connection.authorize?.();
    const token=bearerToken??managedRuntimeToken(home,endpoint)??(config.codexAuthTokenEnv?process.env[config.codexAuthTokenEnv]:undefined);
    if(config.codexAuthTokenEnv&&!token)throw new BridgeError('token_missing',`缺少环境变量 ${config.codexAuthTokenEnv}，无法认证远程 App Server。`);
    if(token)options.headers={Authorization:`Bearer ${token}`};
  }
  let url=endpoint;
  if(endpoint.startsWith('unix://')){
    const filename=endpoint.slice('unix://'.length);url='ws://localhost';
    if(process.platform==='win32'){
      await prepareProcessRegistry(home);
      signal?.throwIfAborted();
      connection.authorize?.();
      const launch=connection.launch??codexControlLaunch(home,config,runtimeFor(home,{endpoint})?.value??connection);
      proxy=spawnSelectedHost(launch,['app-server','proxy','--sock',filename],{stdio:['pipe','pipe','pipe']});
      proxy.stderr?.on('data',()=>{});
      const stream=proxySocket(proxy);

      let streamError:Error|undefined;
      stream.on('error',error=>{streamError=error;});

      options.createConnection=()=>stream.setTimeout(options.handshakeTimeout??0) as unknown as net.Socket;
      try{
        await rememberOwnedHost(home,proxy,'codex','proxy',launchId);
        signal?.throwIfAborted();
        connection.authorize?.();
        if(stream.destroyed)throw streamError??stream.errored??new BridgeError('proxy_closed','App Server proxy 在连接建立前已关闭。');
      }catch(error){stream.destroy();stopProxy();if(proxy.exitCode===null&&proxy.signalCode===null)proxy.kill();throw error;}
    }else options.createConnection=()=>net.createConnection({path:filename,timeout:options.handshakeTimeout});
  }else if(!/^wss?:\/\//.test(endpoint))throw new BridgeError('invalid_endpoint','App Server 地址必须是 unix:// 或 ws(s)://。');
  const socket=new WebSocket(url,options);
  let clientPort:number|undefined;
  socket.once('upgrade',response=>{if(response.socket.localAddress==='127.0.0.1'&&response.socket.remoteAddress==='127.0.0.1')clientPort=response.socket.localPort;});
  const abort=()=>socket.terminate(),detachAbort=()=>signal?.removeEventListener('abort',abort);
  signal?.addEventListener('abort',abort,{once:true});

  const rpc=new CodexNativeRpc(message=>socket.send(JSON.stringify(message)),()=>socket.close(),endpoint,undefined,()=>{
    if(socket.readyState!==WebSocket.OPEN)throw new DeliveryError('disconnected','Codex 连接已开始关闭，未写入请求。');
    if(socket.bufferedAmount>4*1024*1024)throw new BridgeError('rpc_backpressure','Codex 那边的写入还在排队，稍后自动重试。');
  });
  codexTransports.set(rpc,{id:randomUUID(),closed:new Promise(resolve=>socket.once('close',()=>resolve())),terminate:abort,detachAbort,clientPort:()=>clientPort,
    pause:()=>{socket.pause();if(pongTimer){clearTimeout(pongTimer);pongTimer=undefined;}},
    resume:()=>socket.resume()});
  let lastInput=Date.now(),misses=0,pongTimer:NodeJS.Timeout|undefined;
  const heartbeat=setInterval(()=>{
    if(rpc.closed||socket.isPaused||socket.readyState!==WebSocket.OPEN||Date.now()-lastInput<30000||pongTimer)return;
    socket.ping();pongTimer=setTimeout(()=>{pongTimer=undefined;if(++misses>=2){rpc.disconnected('原生心跳连续未确认。','heartbeat_timeout');socket.terminate();}},10000);pongTimer.unref();
  },30000);heartbeat.unref();
  const received=()=>{lastInput=Date.now();misses=0;if(pongTimer){clearTimeout(pongTimer);pongTimer=undefined;}};
  const clean=()=>{clearInterval(heartbeat);if(pongTimer)clearTimeout(pongTimer);};socket.on('pong',received);
  socket.on('message',data=>{received();if(!rpc.receiveText(data.toString())){rpc.disconnected('原生响应不是有效 JSON。','invalid_json');socket.close();}});
  socket.on('close',(code,reason)=>{clean();detachAbort();rpc.disconnected(reason.toString()||'连接已断开。',code===1009?'payload_too_large':'disconnected');stopProxy();});
  socket.on('error',(error:any)=>{clean();rpc.disconnected(error?.code==='WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'?'原生响应超过 16 MiB 大小保护。':'原生连接中断。',error?.code==='WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'?'payload_too_large':'disconnected');});
  await new Promise<void>((resolve,reject)=>{
    const opened=()=>{socket.off('error',failed);resolve();};
    const failed=(error:Error)=>{socket.off('open',opened);stopProxy();reject(error);};
    socket.once('open',opened);socket.once('error',failed);
    if(signal?.aborted)abort();
  }).catch(error=>{detachAbort();throw error;});
  return rpc;
}

const codexTransports=new WeakMap<RpcClient,{id:string;closed:Promise<void>;terminate:()=>void;detachAbort:()=>void;clientPort:()=>number|undefined;pause():void;resume():void}>();
const creationControls=new Set(['thread/read','thread/resume','thread/settings/update','thread/name/set','thread/delete']);
type ColdResumePlan={attempt:1|2;broker:OwnedIdentity};
type ReadInterruptedHistory=()=>Promise<SessionProfile|undefined>;
interface CodexAttachOptions {verify?:boolean;prepare?:()=>void;beforeColdResume?:()=>void;deadline?:number;onResumeSubmitted?:()=>void;subscribeLoaded?:{purpose:'takeover'|'maintenance'|'repair';authorize:()=>Promise<()=>void>};readInterruptedHistory?:ReadInterruptedHistory}
type VerificationMembership=Pick<CooperationMembership,'id'|'membershipId'>;
export interface CodexVerificationSubject {
  memberId:string;sessionId:string|null;membership?:VerificationMembership;runtimeId?:string;endpoint?:string;
}


async function deliveryStep<T>(work:()=>Promise<T>,signal?:AbortSignal,uncertain:boolean|(()=>boolean)=false):Promise<T>{
  const submitted=()=>typeof uncertain==='function'?uncertain():uncertain;
  if(signal?.aborted)throw new DeliveryError('stopping','协调器正在关闭，已停止等待系统通知。',submitted());
  if(!signal)return work();
  let abort!:()=>void;
  try{return await new Promise<T>((resolve,reject)=>{
    abort=()=>reject(new DeliveryError('stopping','协调器正在关闭，已停止等待系统通知。',submitted()));
    signal.addEventListener('abort',abort,{once:true});
    work().then(resolve,reject);
  });}finally{signal.removeEventListener('abort',abort);}
}

interface CodexRuntimeProfile extends Pick<CodexThread,'model'|'reasoningEffort'> {serviceTier?:string|null;approvalPolicy?:unknown;approvalsReviewer?:unknown;autoReviewEnabled?:boolean;sandbox?:{type?:string}}

function runtimeGeneration(runtime:ManagedRuntime){
  return {runtimeId:runtime.id,pid:runtime.pid??null,procStart:runtime.procStart??null,generationFormat:runtime.generationFormat};
}

export function threadRegistration(thread:CodexThread,endpoint:string,profile:CodexRuntimeProfile={}):RegisterInput|undefined{
  if(thread.ephemeral)return undefined;
  const parent=codexParent(thread);
  const model=profile.model===undefined?thread.model:profile.model,effort=profile.reasoningEffort===undefined?thread.reasoningEffort:profile.reasoningEffort;
  const serviceTier=observedServiceTier(profile.serviceTier);
  const evidence:CodexPermissionEvidence=codexRuntimeEvidence(profile);
  return {host:'codex',sessionId:thread.id,cwd:thread.cwd,name:thread.name??'Codex',kind:codexSubagent(thread)?'subagent':thread.forkedFromId?'fork':'root',parentId:parent,
    ...(model===undefined?{}:{model}),...(effort===undefined?{}:{effort}),...(serviceTier===undefined?{}:{serviceTier}),
    state:codexThreadState(thread),
    endpoint:{mode:'app-server',address:endpoint,epoch:endpoint,pid:null,procStart:null,...(thread.path?{nativeSession:{transcriptPath:thread.path}}:{}),...(Object.keys(evidence).length?{codexPermission:evidence}:{})}};
}

export class CodexAdapter extends EventEmitter implements CommonHostOps {
  modelProfile:(peer:Peer)=>ModelProfile=()=>({});
  acceptedTakeoverPermission:(peerId:string)=>AcceptedTakeoverPermission|undefined=()=>undefined;
  private readonly takeoverProbeGenerations=new WeakMap<RpcClient,string>();
  private readonly permissionReads=new WeakMap<()=>void,{rpc:RpcClient;route:OwnedCodexRoute}>();
  private readonly initialWriters=new WeakMap<RpcClient,string>();
  turnOrigin?:CodexTurnOriginProvider;
  private disabledMembers=new Set<string>();
  private disabledThreads=new Set<string>();
  setEnabled(peer:Peer,endpoint:Endpoint|undefined,enabled:boolean,disconnect=false):void{
    const key=endpoint?endpoint.address+'|'+peer.sessionId:undefined;
    if(enabled){this.disabledMembers.delete(peer.id);if(key)this.disabledThreads.delete(key);}
    else{this.disabledMembers.add(peer.id);if(key&&endpoint){this.disabledThreads.add(key);this.nativeStates.delete(key);this.ownedRoutes.revoke(endpoint.address,peer.sessionId??undefined);}if(disconnect&&endpoint)this.clients.get(endpoint.address)?.close();}
  }
  private requireLive():void{if(this.lifetime.signal.aborted)throw new RuntimeRecoveryHold('handoff_sealed','原协调器已封存，未继续操作原生宿主。');}
  private requireMember(id?:string):void{this.requireLive();if(id&&this.disabledMembers.has(id))throw new BridgeError('member_disabled','此成员的 nxbridge 已关闭，未访问原生宿主。');}
  private clients=new Map<string,RpcClient>();
  private readonly tierReads=new CodexTierReads();
  private ownedRoutes=new CodexOwnedRoutes();
  private coldControls=new WeakMap<()=>void,{rpc:RpcClient;id:string;tracked?:boolean}>();
  private childControls=new WeakMap<()=>void,{rpc:RpcClient;method:CodexChildWorkMethod|TurnControlMethod;id:string}>();
  private verifyingControls=new WeakMap<RpcClient,string>();
  private migrationLeases=new WeakMap<RpcClient,{id:string;current:()=>boolean}>();
  private verificationMembership?:(id:string)=>VerificationMembership|undefined;
  bindOwnedRoutes(source:OwnedCodexSource,identity?:(memberId:string)=>string|undefined,
    membership?:(id:string)=>VerificationMembership|undefined):void{
    this.ownedRoutes.bind(source,identity);this.verificationMembership=membership;
  }
  private verificationSubject(peer:Peer){
    const membership=this.verificationMembership?.(peer.id);
    const subject:CodexVerificationSubject={memberId:peer.id,sessionId:peer.sessionId,membership};
    const guard=()=>{
      const current=this.verificationMembership?.(peer.id);
      if(current?.id!==membership?.id||current?.membershipId!==membership?.membershipId)
        throw new RuntimeRecoveryHold('session_changed','权限核验期间房间成员资格已经改变。');
    };
    return{subject,guard};
  }
  routeExited(peer:Peer,endpoint:Endpoint):Promise<boolean>{return exitedOwnedCodexRoute(this.home,{peer,endpoint});}
  async retireIdleDuplicate(cwd:string,keeper:ManagedRuntime,duplicate:ManagedRuntime,guard:()=>void):Promise<void>{
    this.requireMember(keeper.peerId);
    await this.changingRuntime({memberId:duplicate.peerId,operation:'stop'},onStop=>retireIdleCodexDuplicate({home:this.home,cwd,keeper,duplicate,guard,onStop,connect:async(endpoint,signal)=>{
      const rpc=await connectAppServer(endpoint,this.config,undefined,this.home,{readOnly:true,signal:AbortSignal.any([signal,this.lifetime.signal])});
      return{rpc,clientPort:codexTransports.get(rpc)?.clientPort()};
    }}));
  }

  async interruptedHistory(peer:Peer,endpoint:Pick<Endpoint,'configHome'>,guard:()=>void):Promise<SessionProfile|undefined>{
    const id=peer.sessionId,file=id&&endpoint.configHome?sessionFile(endpoint.configHome,id):undefined;
    if(peer.owner!=='nxbridge'||!id||!file)return;
    const profile=await readSessionProfile(file,id);guard();
    if(!profile.verified||profile.complete||!profile.pendingTail)return;
    const runtimes=()=>managedRuntimes(this.home).map(row=>row.value).filter(runtime=>runtime.peerId===peer.id);
    const nativeGenerations=(values:ManagedRuntime[])=>JSON.stringify(values.map(value=>[value.id,value.endpoint,value.pid,value.procStart,value.bootId,value.sessionId]).sort());
    const writers=runtimes(),generations=nativeGenerations(writers);
    for(const runtime of writers){
      const state=await managedRuntimeNativeState(this.home,runtime);guard();
      if(state==='dead')continue;
      if(state!=='alive'||!runtime.endpoint)throw new RuntimeRecoveryHold('history_writer_unverified','尚未确认原会话记录的写入进程已经退出，消息已保留。');
      const rpc=await connectAppServer(runtime.endpoint,this.config,undefined,this.home,{readOnly:true,signal:this.lifetime.signal});
      try{if((await loadedCodexThreads(rpc)).has(id))throw new RuntimeRecoveryHold('history_writer_unverified','原会话仍在另一个后台加载，未忽略末尾记录。');}
      finally{rpc.close();}
      guard();
    }
    const recovered=await readSessionProfile(file,id,{abandonedTail:true});guard();
    const sameWriters=nativeGenerations(runtimes())===generations;
    if(sameWriters&&recovered.invalidUtf8)
      throw new RuntimeRecoveryHold('history_invalid_utf8','原会话历史包含无效的 UTF-8 字节，Codex 无法读取；消息已保留。');
    if(!sameWriters||!recovered.verified||!recovered.complete)
      throw new RuntimeRecoveryHold('history_writer_unverified','核验期间历史或后台进程发生变化，消息已保留。');
    return recovered;
  }
  reconcileOwnedRoute(route:OwnedCodexRoute,prepare:()=>Promise<unknown>):Promise<unknown>|undefined{return this.ownedRoutes.reconcile(route,prepare);}
  private connectionProofs=new WeakMap<RpcClient,AppServerConnectionProof>();
  private readonly poolRuntimes=new WeakMap<RpcClient,ManagedRuntime>();
  rpcMetrics(){return[...this.clients.values()].reduce((sum,rpc)=>({connections:sum.connections+1,responses:sum.responses+rpc.metrics.responses,bytes:sum.bytes+rpc.metrics.bytes,parseMs:sum.parseMs+rpc.metrics.parseMs,largestBytes:Math.max(sum.largestBytes,rpc.metrics.largestBytes),timeouts:sum.timeouts+rpc.metrics.timeouts,rejected:sum.rejected+rpc.metrics.rejected}),{connections:0,responses:0,bytes:0,parseMs:0,largestBytes:0,timeouts:0,rejected:0});}
  private connecting=new Map<string,{work:Promise<RpcClient>;cancel:AbortController}>();
  private acquisition?:{custody:CustodyAcquisition;addresses:Map<string,number>;signal:AbortSignal;cancel:AbortController;running?:true};
  private attached=new Set<string>();
  private subscriptionOwners=new Map<string,{peer:Peer;endpoint:Endpoint;rpc:RpcClient}>();

  private readonly userSenders=new WeakMap<RpcClient,Map<string,Endpoint>>();
  private attaching=new Map<string,Promise<RpcClient>>();
  private threadOperations=new Map<string,Promise<unknown>>();
  private verifying=new Set<string>();
  private invalidated=new Map<string,number>();
  private starting=new Map<string,Promise<string>>();
  private declaredNatives=new Set<string>();
  private restarting=new Map<string,Promise<CodexRestartResult>>();
  private tokens=new Map<string,string>();
  private configHomes=new Map<string,string>();
  private observedConfigHomes=new WeakMap<RpcClient,string>();
  private discovering=new Map<string,{source:object;work:Promise<void>}>();
  private discoveringLoaded=new Set<Promise<void>>();
  private observing=new Set<Promise<unknown>>();
  private handoffPaused=false;
  private controlGeneration=0;
  private readonly lifetime=new AbortController();
  private readonly submissions=new CodexSubmissions();
  private deferredNative?:CodexHandoffObservations;
  private handoffPrepared:HandoffCandidate[]=[];
  private cancelPreparation?:()=>void;
  nativeControls=new NativeControls();
  private discovered=new Map<string,{source:object;until:number}>();
  private nativeStates=new Map<string,{state:PeerState;revision:number;turnId?:string}>();
  private nativeStateRevision=0;
  private hookWorkRevisions=new Map<string,number>();
  private verifiedLineage=new Map<string,CodexThread>();
  private brokerIdentity?:Promise<OwnedIdentity>;
  private repairAcks=new WeakMap<RpcClient,{requestId:string;ack:unknown;revision:number;fresh:boolean;id:string;epoch:string;bindingEpoch?:string;membership?:VerificationMembership}>();
  takeLateSubscriptionSignal(peer:Peer,endpoint:Endpoint):boolean{
    const rpc=this.clients.get(endpoint.address),entry=rpc&&this.repairAcks.get(rpc);
    if(!entry?.fresh||entry.id!==peer.sessionId)return false;
    entry.fresh=false;return true;
  }
  private recycleAcks=new Map<string,{rpc:RpcClient;ack:any;revision:number}>();
  prune(peers:ReadonlyMap<string,unknown>,endpoints:readonly Endpoint[]):void{
    for(const id of this.disabledMembers)if(!peers.has(id))this.disabledMembers.delete(id);
    this.ownedRoutes.prune(peers);
    const now=Date.now();
    for(const [key,{until}] of this.discovered)if(until<=now)this.discovered.delete(key);

    if(this.connecting.size||this.attaching.size||this.threadOperations.size||this.starting.size||this.restarting.size||
      this.verifying.size||this.discovering.size||this.discoveringLoaded.size||this.observing.size)return;
    const runtimes=managedRuntimes(this.home).map(row=>row.value);
    const addresses=new Set([...this.clients.keys(),...endpoints.map(endpoint=>endpoint.address),...runtimes.map(runtime=>runtime.endpoint)]);
    if(this.config.codexEndpoint)addresses.add(this.config.codexEndpoint);
    for(const records of [this.tokens,this.configHomes,this.hookWorkRevisions])
      for(const address of records.keys())if(!addresses.has(address))records.delete(address);
    for(const records of [this.attached,this.invalidated,this.disabledThreads,this.subscriptionOwners,this.nativeStates])
      for(const key of records.keys())if(!addresses.has(key.slice(0,key.lastIndexOf('|'))))records.delete(key);
    const declared=new Set(runtimes.map(runtime=>runtime.id+':'+runtime.pid+':'+runtime.procStart));
    for(const key of this.declaredNatives)if(!declared.has(key))this.declaredNatives.delete(key);
  }
  private clearEarlierInvalidation(key:string,revision:number):void{

    if((this.invalidated.get(key)??Infinity)<revision)this.invalidated.delete(key);
  }

  constructor(private config:BridgeConfig,private home=bridgeHome(),private startupBroker?:OwnedIdentity){super();}
  pauseHandoff():{pending:()=>boolean;resume:()=>void}{
    this.requireLive();
    if(this.handoffPaused)throw handoffUnavailable();
    this.handoffPaused=true;
    this.controlGeneration++;
    const deferred=this.deferredNative=new CodexHandoffObservations(rpc=>codexTransports.get(rpc));
    const reopen=this.submissions.pause();

    return {pending:()=>!!this.nativeControls.pending,resume:()=>{
      if(this.deferredNative!==deferred)return;
      this.cancelPreparation?.();
      this.deferredNative=undefined;this.handoffPaused=false;this.controlGeneration++;reopen();
      deferred.finish(true);
    }};
  }
  private observeAfterHandoff(rpc:RpcClient,message:RpcMessage|undefined,observe:()=>void,progressKey?:string):void{
    if(this.deferredNative)this.deferredNative.defer(rpc,message,observe,progressKey);
    else if(!this.handoffPaused)observe();
  }
  private requireControl(generation=this.controlGeneration):void{
    this.requireLive();
    if(this.handoffPaused||generation!==this.controlGeneration)
      throw new RuntimeRecoveryHold('handoff_retry','协调器交接期间已撤回尚未提交的 Codex 会话操作。');
  }

  private changingRuntime<T>(target:ActiveControl,work:(commit:()=>void)=>Promise<T>):Promise<T>{
    const generation=this.controlGeneration;
    return this.nativeControls.run(target,begin=>{
      let committed=false;
      return work(()=>{
        if(!committed){this.requireControl(generation);begin();committed=true;}
        else this.requireLive();
      });
    });
  }
  private handoffRuntime(route:OwnedCodexRoute,offer:CustodyOffer):ManagedRuntime{
    const lease=ownedCodexLease(route),{peer,endpoint}=route;
    const runtime=runtimeFor(this.home,{id:offer.runtimeId})?.value;
    if(!lease||!Object.entries(lease).every(([key,value])=>offer[key as keyof CustodyOffer]===value)||!this.ownedRoutes.current(route)||
      endpoint.processKind==='foreground'||endpoint.nativeSession?.interactive||!['root','fork'].includes(peer.kind)||this.disabledMembers.has(peer.id)||
      !runtime||runtime.kind!=='owned'||!runtime.dedicated||runtime.state!=='ready'||runtime.peerId!==peer.id||runtime.sessionId!==offer.sessionId||
      runtime.endpoint!==offer.address||runtime.pid!==offer.pid||runtime.procStart!==offer.procStart||!runtime.configHome||
      offer.configHome&&!sameDirectory(runtime.configHome,offer.configHome)||endpoint.configHome&&!sameDirectory(runtime.configHome,endpoint.configHome)||
      !localCodexEndpoint(this.home,offer.address))throw handoffUnavailable();
    return runtime;
  }
  async prepareHandoff(routes:readonly OwnedCodexRoute[],signal:AbortSignal,measured?:(stage:string,ms:number)=>void):Promise<void>{
    this.cancelPreparation?.();
    if(!routes.length||signal.aborted||this.lifetime.signal.aborted)return;
    const controller=new AbortController();
    const cancel=this.cancelPreparation=()=>{
      signal.removeEventListener('abort',cancel);
      this.cancelPreparation=undefined;this.handoffPrepared=[];
      controller.abort();
    };
    signal.addEventListener('abort',cancel,{once:true});
    const candidates=routes.flatMap(route=>{
      const lease=ownedCodexLease(route),rpc=this.clients.get(route.endpoint.address);
      if(!lease||!(rpc instanceof CodexNativeRpc))return[];
      const transport=codexTransports.get(rpc);
      let identity:object|undefined;
      try{identity=this.ownedRoutes.leaseIdentity(route,rpc);}catch{return[];}
      if(!identity||!transport)return[];
      const offer={...lease,id:randomUUID(),groupId:transport.id};
      return[{offer,route,rpc,lease:identity}];
    });
    const prepared=await prepareCodexOffers(candidates,controller.signal,async({route,offer},signal)=>{
      const runtime=this.handoffRuntime(route,offer);
      const native=await verifyCodexNativeGeneration(runtime,this.home);
      signal.throwIfAborted();
      await verifyDedicatedCodex(offer.address,native);
      return runtime.configHome!;
    },measured);
    if(!controller.signal.aborted)this.handoffPrepared=prepared;
  }
  parkHandoff(routes:readonly OwnedCodexRoute[]):ParkedCustody{
    const current=new Map(routes.map(route=>[route.peer.id,route]));
    const deferred=this.deferredNative;
    const parked=this.handoffPrepared.flatMap(({offer,rpc,lease,route:previous})=>{
      const route=current.get(offer.memberId);
      if(!route||this.clients.get(offer.address)!==rpc)return[];
      try{
        if(this.ownedRoutes.leaseIdentity(route,rpc)!==lease)return[];
        this.handoffRuntime(route,offer);
      }catch{return[];}

      if(deferred?.paused(rpc)||route.peer.cwd!==previous.peer.cwd||
        route.endpoint.nativeSession?.transcriptPath!==previous.endpoint.nativeSession?.transcriptPath)
        return[{rpc,offer:{...offer,profile:undefined,profileFailureCode:deferred?.paused(rpc)?'handoff_observations_busy':'handoff_native_unverified'}}];
      return[{offer,rpc}];
    });
    const retained=new Set(parked.map(row=>row.rpc));
    this.cancelPreparation?.();
    this.deferredNative=undefined;this.handoffPaused=true;this.lifetime.abort();this.turnOrigin=undefined;
    for(const rpc of this.clients.values()){
      if(rpc instanceof CodexNativeRpc){rpc.threadGuard=undefined;rpc.seal();}
      for(const event of ['notification','request','threadAbsent','threadUnconfirmed','disconnected'])rpc.removeAllListeners(event);
      if(!retained.has(rpc))rpc.close();
    }
    this.clients.clear();this.attached.clear();this.nativeStates.clear();this.subscriptionOwners.clear();this.ownedRoutes.clear();
    const parkedGroups=parkCodexGroups(parked,rpc=>{rpc.close();codexTransports.get(rpc)?.terminate();});
    deferred?.finish(false);
    return parkedGroups;
  }
  async acquireHandoff(custody:CustodyAcquisition,measure?:<T>(stage:string,work:()=>Promise<T>,memberId?:string)=>Promise<T>,
    settled?:import('./codex-handoff.js').CodexGroupSettled){
    this.reserveHandoff(custody);
    const current=this.acquisition;
    if(current?.running)throw handoffUnavailable();
    if(current)current.running=true;
    try{
      return await acquireCodexGroups(custody,(offers,signal)=>this.openHandoffGroup(offers,signal),
        measure,undefined,failure=>this.emit('handoffFailed',failure),(members,promoted,offers)=>{

          if(current)for(const {address} of offers){
            const remaining=current.addresses.get(address)!-1;
            if(remaining)current.addresses.set(address,remaining);
            else current.addresses.delete(address);
          }
          settled?.(members,promoted);
        },current?.signal);
    }finally{current?.cancel.abort();}
  }

  reserveHandoff(custody:CustodyAcquisition):void{
    this.requireLive();
    if(this.acquisition?.custody===custody)return;
    if(this.acquisition)throw handoffUnavailable();
    if(custody.signal.aborted)return;
    const addresses=new Map<string,number>();
    for(const {address} of custody.offers)addresses.set(address,(addresses.get(address)??0)+1);
    const cancel=new AbortController(),signal=AbortSignal.any([custody.signal,this.lifetime.signal,cancel.signal]);
    this.acquisition={custody,addresses,signal,cancel};
    signal.addEventListener('abort',()=>{if(this.acquisition?.signal===signal)this.acquisition=undefined;},{once:true});
    for(const address of addresses.keys()){
      const opening=this.connecting.get(address);
      if(!opening)continue;
      this.connecting.delete(address);
      opening.cancel.abort(this.claimingError());
    }
  }
  releaseHandoff(custody:CustodyAcquisition):void{
    if(this.acquisition?.custody===custody)this.acquisition.cancel.abort();
  }
  claimingHandoff(address:string):boolean{return this.acquisition?.addresses.has(address)??false;}
  private claimingError(){return new RuntimeRecoveryHold('handoff_retry','正在接管这个 Codex 连接，请稍后重试。');}
  private async openHandoffGroup(offers:readonly CustodyOffer[],signal:AbortSignal):Promise<ProvisionalCodexGroup>{
    const first=offers[0]!,address=first.address;
    const route=(offer:CustodyOffer)=>{
      const current=this.ownedRoutes.selected(offer.memberId);if(!current)throw handoffUnavailable();
      return {current,runtime:this.handoffRuntime(current,offer)};
    };
    for(const offer of offers){const {runtime}=route(offer);await verifyDedicatedCodex(address,await verifyCodexNativeGeneration(runtime,this.home));}
    signal.throwIfAborted();
    const rpc=await connectAppServer(address,this.config,undefined,this.home,{signal});
    if(!(rpc instanceof CodexNativeRpc)){rpc.close();throw handoffUnavailable();}
    const transport=codexTransports.get(rpc)!;
    const lost=new Set<string>(),acknowledged=new Map<string,{thread:CodexThread;revision:number}>(),states=new Map<string,{state:PeerState;revision:number}>();
    const absent=(id:string)=>lost.add(id);
    const observe=(message:RpcMessage)=>{
      const id=custodyInvalidation(message);if(id){absent(id);return;}
      const p=message.params??{};if(typeof p.threadId!=='string')return;
      let state:PeerState|undefined;
      if(message.method==='thread/status/changed')state=codexThreadState({status:p.status});
      else if(message.method==='turn/started')state='busy';
      else if(message.method==='turn/completed')state=p.turn?.status==='interrupted'?'paused':'ready';
      if(state)states.set(p.threadId,{state,revision:++this.nativeStateRevision});
    };
    rpc.on('notification',observe);rpc.on('threadAbsent',absent);
    const validate=()=>{
      if(signal.aborted||rpc.closed||this.clients.has(address)||offers.some(offer=>lost.has(offer.sessionId)))throw handoffUnavailable();
      for(const offer of offers)route(offer);
    };
    const close=async()=>{transport.terminate();await transport.closed;};
    return{validate,close,acquire:async(offer,verify)=>{
      const {current}=route(offer),profile=offer.profile!;
      if(profile.sessionId!==offer.sessionId)throw handoffUnavailable();
      const latest=await verifyRestartProfileCurrent(profile,{exact:true,signal,guard:validate});
      const args=planExactCodexRecycle(latest,current.peer.cwd);
      do{
        if(this.deferredNative)await this.deferredNative.finished;
        await verify();
      }while(this.deferredNative);
      let revision=0;
      const ack=await rpc.resumeForHandoff(args,{timeout:8000,beforeSend:validate,onResponse:()=>{revision=++this.nativeStateRevision;}});
      validate();
      await verifyCodexResumeAck(latest,ack,{cwd:current.peer.cwd,guard:validate,signal});
      acknowledged.set(offer.id,{thread:ack.thread,revision});
    },promote:()=>{
      validate();
      const adopted=offers.map(offer=>({offer,...route(offer),ack:acknowledged.get(offer.id)!}));
      if(adopted.some(row=>!row.ack))throw handoffUnavailable();
      transport.detachAbort();rpc.off('notification',observe);rpc.off('threadAbsent',absent);
      this.installPool(address,rpc,adopted[0]!.runtime);this.configHomes.set(address,adopted[0]!.runtime.configHome!);
      for(const {offer,current,ack} of adopted){
        const key=address+'|'+offer.sessionId;
        this.invalidated.delete(key);this.attached.add(key);this.subscriptionOwners.set(key,{...current,rpc});
        this.ownedRoutes.subscribed(current,rpc);observeCodexThreadIdentity(rpc,ack.thread);
        const latest=states.get(offer.sessionId);
        this.nativeStates.set(key,latest&&latest.revision>ack.revision?latest:{state:codexThreadState(ack.thread),revision:++this.nativeStateRevision});
      }
    }};
  }

  private async inspectTransport(peer:Peer,endpoint:Endpoint,pooled:RpcClient|undefined,inspect:TransportInspection):Promise<boolean>{
    const {address}=endpoint,id=peer.sessionId,generation=this.controlGeneration;
    if(!id||endpoint.daemon||sharedDaemonAddress.test(address))return false;
    const current=()=>{
      if(this.handoffPaused||this.controlGeneration!==generation||this.lifetime.signal.aborted||this.claimingHandoff(address)||
        this.disabledMembers.has(peer.id)||this.clients.get(address)!==pooled||!inspect.current())return false;
      if(peer.owner==='nxbridge'&&!this.ownedRoutes.current({peer,endpoint}))return false;
      const runtime=runtimeFor(this.home,{endpoint:address})?.value,native=endpoint.native??endpoint;
      if(!runtime?.peerId)return !endpoint.runtimeId||endpoint.runtimeId===runtime?.id;
      return runtime.state==='ready'&&runtime.peerId===peer.id&&runtime.id===endpoint.runtimeId&&
        runtime.pid===native.pid&&runtime.procStart===native.procStart&&(!runtime.sessionId||runtime.sessionId===id);
    };
    let inspector:RpcClient|undefined;
    try{

      const budget=pooled&&!pooled.closed?750:address.startsWith('unix://')?10000:1500;
      const deadline=performance.now()+budget;
      const rpc=pooled&&!pooled.closed?pooled:inspector=await connectAppServer(address,this.config,this.tokens.get(address),this.home,{
        readOnly:true,signal:AbortSignal.any([this.lifetime.signal,inspect.signal,AbortSignal.timeout(budget)]),
        authorize:()=>{if(!current())throw new BridgeError('session_changed','只读探测的目标已改变。');},
        configHome:endpoint.configHome,configHomeExplicit:endpoint.configHomeExplicit,sessionId:id});
      return await probeLoadedCodexThread(rpc,id,deadline,current);
    }catch{return false;}finally{inspector?.close();}
  }
  async probe(peer:Peer,endpoint?:Endpoint,inspect?:TransportInspection):Promise<HostRuntimeProbe>{
    this.requireMember(peer.id);
    let threadConfirmed=false,transportConfirmed=false;
    const availability=await probePeerRuntime(peer,endpoint,this.home,async identityVerified=>{
      if(!endpoint)return false;
      const rpc=this.clients.get(endpoint.address);
      const lease=rpc&&peer.owner==='nxbridge'?this.ownedRoutes.leaseIdentity({peer,endpoint},rpc):undefined;
      if(rpc&&!rpc.closed&&(peer.owner!=='nxbridge'||lease)){
        try{
          const result=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false},{timeout:750});
          const matches=typeof result.thread?.id==='string'?result.thread.id===peer.sessionId:undefined;
          threadConfirmed=matches===true&&!rpc.closed&&this.clients.get(endpoint.address)===rpc
            &&typeof result.thread.status?.type==='string'&&result.thread.status.type!=='notLoaded'
            &&(peer.owner!=='nxbridge'||!!lease&&this.ownedRoutes.leaseIdentity({peer,endpoint},rpc)===lease);
          return matches;
        }
        catch(error){return rpc.closed?false:undefined;}
      }
      if(identityVerified&&inspect?.start()){
        const work=this.inspectTransport(peer,endpoint,rpc,inspect);
        if((!rpc||rpc.closed)&&process.platform==='win32'&&endpoint.address.startsWith('unix://')){

          inspect.defer(work);return undefined;
        }
        transportConfirmed=await work;
        return transportConfirmed||rpc&&!rpc.closed||undefined;
      }
      if(rpc&&!rpc.closed)return true;
      const token=this.tokens.get(endpoint.address)??managedRuntimeToken(this.home,endpoint.address)??(this.config.codexAuthTokenEnv?process.env[this.config.codexAuthTokenEnv]:undefined);
      return probeAppServer(endpoint.address,token);
    });
    return threadConfirmed?{...availability,threadConfirmed:true}:transportConfirmed?{...availability,transportConfirmed:true}:availability;
  }
  async connect(endpoint:string,bearerToken?:string):Promise<RpcClient>{
    this.requireLive();
    if(this.claimingHandoff(endpoint))throw this.claimingError();
    if(sharedDaemonAddress.test(endpoint))throw new BridgeError('shared_daemon_read_only','共享 daemon 只能通过只读发现连接访问，不能交给专用投递适配器。');
    if(bearerToken)this.tokens.set(endpoint,bearerToken);
    const existing=this.clients.get(endpoint);if(existing&&!existing.closed)return existing;
    const pending=this.connecting.get(endpoint);if(pending)return pending.work;
    const cancel=new AbortController(),signal=AbortSignal.any([cancel.signal,this.lifetime.signal]);
    const validate=()=>{this.requireLive();cancel.signal.throwIfAborted();};
    const ready=(async()=>{
      await reconcileManagedRuntimeConflicts(this.home,{endpoint},{validate});
      const proof=await this.prepareConnectionProof(endpoint);
      const runtime=runtimeFor(this.home,{endpoint})?.value;
      const rpc=await timeCodexRestart('native_handshake',()=>connectAppServer(endpoint,this.config,this.tokens.get(endpoint),this.home,{signal}));
      if(proof)try{
        const live=await processIdentity(proof.socket.pid),current=runtimeFor(this.home,{endpoint})?.value;
        if(!rpc.closed&&current?.id===proof.runtimeId&&current.pid===live.pid&&current.procStart===live.startedAt
          &&live.startedAt===proof.socket.generation&&live.image===proof.image&&currentCodexSocketAlias(proof.socket))
          this.connectionProofs.set(rpc,proof);
      }catch{                                          }
      validate();
      if(rpc.closed)throw new BridgeError('disconnected','原生连接在确认进程代次时断开。');

      codexTransports.get(rpc)?.detachAbort();
      this.installPool(endpoint,rpc,runtime);
      if(!this.handoffPaused)try{
        const value=await rpc.request('config/read',{includeLayers:true},{timeout:3000}),user=value.layers?.find((layer:any)=>layer.name?.type==='user'&&typeof layer.name.file==='string');
        if(!signal.aborted&&!this.handoffPaused&&this.clients.get(endpoint)===rpc){
          if(user){
            const observed=path.dirname(user.name.file);
            this.observedConfigHomes.set(rpc,observed);
            this.configHomes.set(endpoint,codexObservedHome(runtime?.configHome??this.configHomes.get(endpoint),observed));
          }
          this.emit('providerRetries',{address:endpoint,budget:providerRetryInfo(value.config)});
        }
      }catch{}
      validate();
      if(rpc.closed)throw new BridgeError('disconnected','和 Codex 的连接在建立时断开了，会自动重试。');
      if(!this.handoffPaused)void this.discoverLoaded(endpoint,rpc).catch(error=>this.emit('diagnostic','还没找到对应的 Codex 会话：'+describeError(error)));
      return rpc;
    })();
    this.connecting.set(endpoint,{work:ready,cancel});
    try{return await ready;}finally{if(this.connecting.get(endpoint)?.work===ready)this.connecting.delete(endpoint);}
  }


  async verifyHookThread(address:string,sessionId:string,configHome:string,transcript:string,native:{pid:number;procStart:string},deadline:number):Promise<(()=>boolean)|undefined>{
    const rpc=this.clients.get(address),home=rpc&&this.observedConfigHomes.get(rpc);
    if(!rpc||rpc.closed||!home||!path.isAbsolute(home)||!path.isAbsolute(transcript)||!sameDirectory(home,configHome))return;
    try{
      const source=this.observationSource(address,sessionId,rpc);
      if(!source)return;
      const current=()=>!!this.currentObservation(address,sessionId,rpc,source);
      const {thread}=await rpc.request<{thread:CodexThread}>('thread/read',{threadId:sessionId,includeTurns:false},{timeout:remainingTime(deadline,1500)});
      if(!current()||thread?.id!==sessionId||!thread.status||thread.status.type==='notLoaded'||thread.ephemeral||codexSubagent(thread)||
        !thread.path||!path.isAbsolute(thread.path)||path.relative(thread.path,transcript)!=='')return;
      const header=await readCodexRolloutHeader(thread.path,sessionId,deadline);
      if(!header)return;
      if(process.platform!=='win32'&&address.startsWith('unix://')){
        const identity=await processIdentity(native.pid);
        if(identity.startedAt!==native.procStart)return;
        await proveUnixCodexSocket(address.slice(7),identity);
      }
      if(current()&&performance.now()<deadline)return current;
    }catch{                                  }
  }


  private bindPoolGeneration(rpc:RpcClient,runtime:ManagedRuntime):void{
    const original=this.poolRuntimes.get(rpc);
    if(!original||original.pid||original.procStart||original.id!==runtime.id||original.endpoint!==runtime.endpoint||
      this.clients.get(runtime.endpoint)!==rpc||rpc.closed||!runtime.pid||!runtime.procStart)return;
    this.poolRuntimes.set(rpc,{...runtime});
  }

  private installPool(endpoint:string,rpc:RpcClient,initial?:ManagedRuntime):void{
      if(this.lifetime.signal.aborted){rpc.close();this.requireLive();}
      clearRpcFaults(endpoint);this.clients.set(endpoint,rpc);
      if(initial)this.poolRuntimes.set(rpc,{...initial});
      rpc.on('diagnostic',message=>this.emit('diagnostic',message));
      this.installThreadGuard(rpc,endpoint,(id,method)=>this.observationPermit(endpoint,id,rpc,undefined,method));
      if(rpc instanceof CodexNativeRpc)rpc.dedicatedOwner=id=>{
        const runtime=this.poolRuntimes.get(rpc);
        if(!runtime?.dedicated||runtime.kind!=='owned'||!runtime.peerId||this.clients.get(endpoint)!==rpc)return false;
        const route=this.ownedRoutes.selected(runtime.peerId);
        return route?.peer.owner==='nxbridge'&&route.peer.sessionId===id&&route.endpoint.runtimeId===runtime.id;
      };
      const samePhysical=()=>!this.clients.has(endpoint)||this.clients.get(endpoint)===rpc;
      const forgetChild=(id:string,runtime?:ManagedRuntime)=>{
        if(this.handoffPaused||!runtime?.peerId||!runtime.pid||!runtime.procStart||this.clients.get(endpoint)!==rpc)return;
        try{forgetAbsentChildControls(this.home,runtime,value=>value!==id);}
        catch(error){if(!(error instanceof BridgeError)||error.code!=='runtime_changed')this.emit('diagnostic',describeError(error));}
      };
      const observeNotification=(message:RpcMessage,sender:ReturnType<CodexAdapter['eventSender']>,runtime?:ManagedRuntime)=>{
        const id=message.params?.threadId;
        if(typeof id==='string'&&id&&(['thread/unloaded','thread/closed','thread/archived','thread/deleted'].includes(message.method??'')||message.method==='thread/status/changed'&&message.params.status?.type==='notLoaded'))forgetChild(id,runtime);
        this.notify(endpoint,message,runtime,sender);
      };
      rpc.on('threadAbsent',(id:string)=>{
        if(this.clients.get(endpoint)!==rpc||!id)return;
        const runtime=this.poolRuntimes.get(rpc),key=endpoint+'|'+id,sender=this.eventSender(endpoint,id,runtime);
        this.ownedRoutes.revoke(endpoint,id,rpc);this.attached.delete(key);this.subscriptionOwners.delete(key);this.invalidated.set(key,++this.nativeStateRevision);
        this.nativeStates.set(key,{state:'offline',revision:++this.nativeStateRevision});
        this.observeAfterHandoff(rpc,undefined,()=>{if(samePhysical()){forgetChild(id,runtime);this.emit('state',id,'offline',endpoint,sender);}});
      });
      rpc.on('threadUnconfirmed',(id:string)=>{
        if(this.clients.get(endpoint)===rpc)this.observeAfterHandoff(rpc,undefined,()=>{
          if(this.clients.get(endpoint)===rpc)this.emit('threadUnconfirmed',id,endpoint);
        },JSON.stringify(['threadUnconfirmed',endpoint,id]));
      });
      rpc.on('notification',(message:RpcMessage)=>{if(this.clients.get(endpoint)===rpc){

        const runtime=this.poolRuntimes.get(rpc),sender=this.eventSender(endpoint,message.params?.threadId,runtime);
        if(!this.handoffPaused){observeNotification(message,sender,runtime);return;}
        const id=custodyInvalidation(message);
        if(id){const key=endpoint+'|'+id;this.ownedRoutes.revoke(endpoint,id,rpc);this.attached.delete(key);this.subscriptionOwners.delete(key);this.invalidated.set(key,++this.nativeStateRevision);}
        const {threadId,turnId}=message.params??{};
        if(typeof threadId==='string'&&typeof turnId==='string'&&/^item\/(?:agentMessage|reasoning|commandExecution)\/.*(?:Delta|delta)$/.test(message.method??'')){

          const progress={method:message.method,params:{threadId,turnId}};
          this.observeAfterHandoff(rpc,progress,()=>{if(this.clients.get(endpoint)===rpc)this.notify(endpoint,progress,runtime,sender);},JSON.stringify([endpoint,threadId,turnId]));
          return;
        }
        this.observeAfterHandoff(rpc,message,()=>{if(samePhysical())observeNotification(message,sender,runtime);});
      }});
      rpc.on('request',(message:RpcMessage)=>{
        if(this.clients.get(endpoint)!==rpc)return;
        const sender=this.eventSender(endpoint,message.params?.threadId,this.poolRuntimes.get(rpc));

        this.observeAfterHandoff(rpc,message,()=>{
          if(!samePhysical())return;
          const {threadId,turnId}=message.params??{},key=endpoint+'|'+threadId;
          const current=this.nativeStates.get(key)?.turnId;
          if(current&&turnId&&turnId!==current)return;
          this.emit('native',{address:endpoint,message,sender});
          if(threadId){
            this.nativeStates.set(key,{state:'needsHuman',revision:++this.nativeStateRevision,turnId:current});
            this.emit('state',threadId,'needsHuman',endpoint,sender,turnId);
          }
        });
      });
      rpc.on('disconnected',()=>{
        this.ownedRoutes.revoke(endpoint,undefined,rpc);
        for(const [id,ack] of this.recycleAcks)if(ack.rpc===rpc)this.recycleAcks.delete(id);
        if(this.clients.get(endpoint)!==rpc)return;
        this.clients.delete(endpoint);
        for(const key of this.nativeStates.keys())if(key.startsWith(endpoint+'|'))this.nativeStates.delete(key);
        for(const key of new Set([...this.attached,...this.attaching.keys()]))if(key.startsWith(endpoint+'|')){this.attached.delete(key);this.subscriptionOwners.delete(key);this.invalidated.set(key,++this.nativeStateRevision);}
        this.observeAfterHandoff(rpc,undefined,()=>{if(samePhysical())this.emit('disconnected',endpoint);});
      });
  }
  private installThreadGuard(rpc:RpcClient,address:string,leased:(id:string,method:string)=>object|boolean|undefined):void{
    if(!(rpc instanceof CodexNativeRpc))return;
    rpc.beginSessionChange=(method,id,options)=>{

      if(this.handoffPaused&&method==='thread/settings/update'&&this.ownedRoutes.creationIdentity(address,id,rpc,runtimeFor(this.home,{endpoint:address})?.value))return;
      this.requireControl();

      const cold=options.beforeSend&&this.coldControls.get(options.beforeSend);
      if(method==='thread/resume'&&cold?.tracked&&cold.rpc===rpc&&cold.id===id)return;
      return this.nativeControls.begin({sessionId:id,operation:method==='thread/resume'?'resume':'settings'});
    };
    rpc.threadGuard=(method,id,options)=>{
      const permit=leased(id,method);
      if(permit)return permit;
      const read=options.beforeSend&&this.permissionReads.get(options.beforeSend);
      if(read?.rpc===rpc&&read.route.peer.sessionId===id&&(method==='thread/read'||method==='turn/settings/update')){
        const lease=this.ownedRoutes.permissionReadLease(read.route,rpc);
        if(lease)return lease;
      }
      const cold=options.beforeSend&&this.coldControls.get(options.beforeSend);
      if(method==='thread/resume'&&cold?.rpc===rpc&&cold.id===id)return;
      const child=options.beforeSend&&this.childControls.get(options.beforeSend);
      if(child?.rpc===rpc&&child.method===method&&child.id===id)return;
      if(this.clients.get(address)===rpc&&this.verifyingControls.get(rpc)===id&&method==='thread/settings/update'&&!this.invalidated.has(address+'|'+id))return;
      throw new RuntimeRecoveryHold('owned_subscription_waiting','后台 Codex 还没重新接上，这次没有发给它；消息已保留，接上后自动送达。');
    };
  }
  private async prepareConnectionProof(endpoint:string):Promise<AppServerConnectionProof|undefined>{
    if(process.platform!=='darwin'||!endpoint.startsWith('unix://'))return;
    try{
      const runtime=runtimeFor(this.home,{endpoint})?.value;
      if(runtime?.kind!=='owned'||!runtime.peerId||runtime.state==='failed'||!runtime.pid||!runtime.procStart)return;
      const native=await verifyCodexNativeGeneration(runtime,this.home);
      if(!native.image)return;
      await verifyDedicatedCodexArguments(endpoint,native);
      const socket=await proveUnixCodexSocket(endpoint.slice(7),native);
      if(currentCodexSocketAlias(socket))return{runtimeId:runtime.id,image:native.image,socket};
    }catch{                               }
  }
  private async borrowLostConnection(peer:Peer,endpoint:Endpoint,runtime:ManagedRuntime,native:ProcessIdentity):Promise<RpcClient>{
    const unavailable=()=>new BridgeError('codex_socket_idle_unverified','Codex 物理连接文件已丢失，无法从既有可信连接核验原生空闲及归属，保留原会话。');
    const rpc=this.clients.get(endpoint.address),proof=rpc&&this.connectionProofs.get(rpc),identity=endpoint.native??endpoint;
    if(process.platform!=='darwin'||peer.owner!=='nxbridge'||endpoint.daemon||runtime.kind!=='owned'||runtime.peerId!==peer.id
      ||runtime.state!=='ready'||runtime.sessionId&&runtime.sessionId!==peer.sessionId||endpoint.runtimeId!==runtime.id
      ||!rpc||rpc.closed||!proof||proof.runtimeId!==runtime.id||native.pid!==identity.pid||native.startedAt!==identity.procStart
      ||proof.socket.pid!==native.pid||proof.socket.generation!==native.startedAt||proof.image!==native.image
      ||!codexSocketTargetMissing(endpoint.address.slice(7),proof.socket))throw unavailable();
    await verifyDedicatedCodexArguments(endpoint.address,native);
    if(rpc.closed||this.clients.get(endpoint.address)!==rpc||!codexSocketTargetMissing(endpoint.address.slice(7),proof.socket))throw unavailable();
    return rpc;
  }
  discoverLoaded(endpoint:string,rpc=this.clients.get(endpoint)):Promise<void>{
    if(this.handoffPaused||!rpc||rpc.closed)return Promise.resolve();
    const work=this.readLoaded(endpoint,rpc).finally(()=>this.discoveringLoaded.delete(work));
    this.discoveringLoaded.add(work);return work;
  }

  private turnAccess(root:Peer,endpoint:Endpoint,rpc:RpcClient,revision:number,purpose:'discover'|'control'){
    const id=root.sessionId,{address}=endpoint;
    if(!id||root.host!=='codex'||!['root','fork'].includes(root.kind)||root.enabled===false||endpoint.peerId!==root.id||
      !endpoint.active||endpoint.pendingContext||endpoint.mode!=='app-server'||endpoint.daemon||sharedDaemonAddress.test(address))return;
    const native=endpoint.native??endpoint;
    const userNative:Endpoint['native']=root.owner==='user'&&!endpoint.runtimeId&&native.pid&&native.procStart?
      {pid:native.pid,procStart:native.procStart,...(native.generationFormat?{generationFormat:native.generationFormat}:{})}:undefined;
    const generation=this.controlGeneration,membership=this.verificationMembership?.(root.id);
    const available=(session:string)=>{
      const key=address+'|'+session;
      if(this.disabledThreads.has(key)||this.verifying.has(key)||(this.invalidated.get(key)??0)>revision)return false;
      if(session===id)return true;
      if(this.userSenders.get(rpc)?.has(session))return false;
      const owner=this.userTurnSubscription(address,session,rpc);
      return !owner||!codexUserWindow(owner.peer);
    };
    const current=()=>{
      if(this.handoffPaused||generation!==this.controlGeneration||this.lifetime.signal.aborted||this.claimingHandoff(address)||
        this.disabledMembers.has(root.id)||!available(id)||rpc.closed||this.clients.get(address)!==rpc)return;
      const member=this.verificationMembership?.(root.id);
      if(member?.id!==membership?.id||member?.membershipId!==membership?.membershipId)return;

      const original=this.poolRuntimes.get(rpc);
      if(original?.id!==endpoint.runtimeId)return;
      if(purpose==='discover'||original&&root.owner==='user'){
        const runtime=runtimeFor(this.home,{endpoint:address})?.value;
        if(runtime?.id!==original?.id)return;
        if(runtime&&(runtime.state!=='ready'||runtime.nativeExited||runtime.pid!==original?.pid||runtime.procStart!==original?.procStart||
          runtime.pid!==native.pid||runtime.procStart!==native.procStart))return;
        if(runtime?.peerId&&(root.owner!=='nxbridge'||runtime.peerId!==root.id||runtime.sessionId&&runtime.sessionId!==id))return;
      }
      if(root.owner==='nxbridge')return this.ownedRoutes.leaseIdentity({peer:root,endpoint},rpc);
      if(original)return rpc;

      const route=this.userSenders.get(rpc)?.get(id),subscription=route?undefined:this.userTurnSubscription(address,id,rpc);
      if(subscription&&(!codexUserWindow(subscription.peer)||subscription.peer.id!==root.id))return;
      const observed=route??subscription?.endpoint;
      if(!userNative||!observed?.active||observed.pendingContext||observed.peerId!==root.id||!codexRuntimeEndpoint(endpoint,observed,'route')||
        observed.bindingEpoch!==endpoint.bindingEpoch||observed.deliveryRevision!==endpoint.deliveryRevision)return;
      const sender=observed.native??observed;

      if(sender.pid===userNative.pid&&sender.procStart===userNative.procStart&&sender.generationFormat===userNative.generationFormat)return subscription??rpc;
    };
    const held=current();
    if(held)return{id,userNative,available,current:()=>current()===held};
  }

  async discoverTurnChildren(root:Peer,endpoint:Endpoint,known?:ReadonlySet<string>):Promise<ReadonlySet<string>>{
    const {address}=endpoint,rpc=this.clients.get(address),active=new Set<string>(),revision=this.nativeStateRevision;
    if(!rpc)return active;
    const access=this.turnAccess(root,endpoint,rpc,revision,'discover');
    if(!access)return active;
    const {id,userNative,available,current}=access;
    const deadline=performance.now()+5000,loaded=await loadedCodexThreads(rpc,deadline);
    if(!loaded.delete(id)||!loaded.size||!current())return active;
    for(const session of loaded)if(!available(session))loaded.delete(session);
    if(!loaded.size)return active;
    const catalog=await catalogCodexThreads(rpc,loaded,{independent:true,ancestorThreadId:id,deadline});
    if(!current())return active;

    const checked=new Set<string>(),verified=new Map<string,CodexThread>();
    for(const [session,thread] of catalog){
      const latest=this.nativeStates.get(address+'|'+session);
      const state=latest&&latest.revision>revision?latest.state:codexThreadState(thread);
      if(state==='ready'||state==='offline')continue;
      const chain:CodexThread[]=[];
      let cursor:string|undefined=session;
      while(cursor&&cursor!==id&&!checked.has(cursor)){
        checked.add(cursor);
        const child=catalog.get(cursor);
        if(!child||child.ephemeral||child.status?.type==='notLoaded'||!available(cursor))break;
        chain.push(child);cursor=codexParent(child);
      }
      if(cursor!==id&&(!cursor||!verified.has(cursor)))continue;
      for(const child of chain.reverse())verified.set(child.id,child);
      active.add(session);
    }
    for(const [session,thread] of verified)if(!known?.has(session))this.record(thread,address,undefined,undefined,revision,{userNative});
    return active;
  }
  private async readLoaded(endpoint:string,rpc:RpcClient):Promise<void>{
    const loaded=await loadedCodexThreads(rpc);
    if(this.handoffPaused)return;
    const scope=this.ownedNativeScope(runtimeFor(this.home,{endpoint})?.value);
    const serialized:string[]=[],scoped=new Set<string>();
    for(const id of loaded)if(this.observationPermit(endpoint,id,rpc,scope))serialized.push(id);else if(scope?.isChild(id))scoped.add(id);
    const revision=this.nativeStateRevision;
    const [catalog]=await Promise.all([catalogCodexThreads(rpc,scoped,{independent:true,ancestorThreadId:scope?.root}),Promise.all(serialized.map(id=>this.discoverThread(endpoint,id,rpc)))]);
    if(!this.handoffPaused&&this.clients.get(endpoint)===rpc)for(const thread of catalog.values())if(thread.status?.type!=='notLoaded')this.record(thread,endpoint,undefined,undefined,revision);
  }
  private priorDiscovery(key:string,source:object){
    const pending=this.discovering.get(key),recent=this.discovered.get(key);
    if(pending?.source===source)return pending.work;
    if(recent?.source===source&&recent.until>Date.now())return Promise.resolve();
  }
  private discoverThread(endpoint:string,id:string,rpc=this.clients.get(endpoint),hint?:object):Promise<void>{
    const key=endpoint+'|'+id;
    if(this.handoffPaused||!rpc||rpc.closed||typeof id!=='string'||this.disabledThreads.has(key))return Promise.resolve();

    const cached=hint&&this.priorDiscovery(key,hint);
    if(cached)return cached;
    const scope=this.ownedNativeScope(runtimeFor(this.home,{endpoint})?.value),serialized=this.observationSource(endpoint,id,rpc,scope);
    if(!serialized&&!scope?.isChild(id))return Promise.resolve();

    const source=serialized??rpc,prior=source!==hint&&this.priorDiscovery(key,source);
    if(prior)return prior;
    const revision=this.nativeStateRevision;
    const cooldown=()=>this.discovered.set(key,{source,until:Date.now()+1000});
    const work=(serialized?rpc.request('thread/read',{threadId:id,includeTurns:false},{timeout:3000}).then(r=>r.thread):catalogCodexThreads(rpc,new Set([id]),{independent:true,ancestorThreadId:scope?.root}).then(catalog=>catalog.get(id)))
      .then(thread=>{
        if(thread?.id!==id||thread.status?.type==='notLoaded')return;
        const observation=this.currentObservation(endpoint,id,rpc,serialized);if(!observation)return;
        this.record(thread,endpoint,undefined,undefined,revision,observation);cooldown();
      }).catch(()=>{if(this.discovering.get(key)?.work===work)cooldown();})
      .finally(()=>{if(this.discovering.get(key)?.work===work)this.discovering.delete(key);});
    this.discovering.set(key,{source,work});if(this.discovered.size>256)this.discovered.delete(this.discovered.keys().next().value!);return work;
  }
  private ownedNativeScope(runtime?:ManagedRuntime){
    if(!runtime?.peerId)return null;
    const route=this.ownedRoutes.selected(runtime.peerId);
    const rpc=this.clients.get(runtime.endpoint);
    const root=this.ownedRoutes.sessionId(runtime.peerId)??route?.peer.sessionId??runtime.sessionId
      ??(rpc?this.ownedRoutes.nativeRoot(runtime.endpoint,rpc,runtime):undefined);

    const isChild=(id:string)=>!!root&&id!==root&&id!==runtime.sessionId&&id!==route?.peer.sessionId;
    return{runtime,route,root,isChild};
  }

  private observationSource(address:string,id:string,rpc:RpcClient,scope?:ReturnType<CodexAdapter['ownedNativeScope']>){
    const permit=this.observationPermit(address,id,rpc,scope);
    if(permit)return permit===true?this.userTurnSubscription(address,id,rpc)??rpc:permit;
  }
  private currentObservation(address:string,id:string,rpc:RpcClient,source:object|undefined,pooled=true){
    if(this.handoffPaused||rpc.closed||this.clients.get(address)!==(pooled?rpc:undefined))return;
    const runtime=runtimeFor(this.home,{endpoint:address})?.value,scope=this.ownedNativeScope(runtime);

    if((source||scope?.isChild(id))&&this.observationSource(address,id,rpc,scope)===source)return{runtime};
  }
  private observationPermit(address:string,id:string,rpc:RpcClient,scope=this.ownedNativeScope(runtimeFor(this.home,{endpoint:address})?.value),method='thread/read'):object|boolean{
    const creating=this.ownedRoutes.creationIdentity(address,id,rpc,scope?.runtime);

    if(creating)return creationControls.has(method)?creating:false;
    if(!scope)return true;
    const {runtime,route,root}=scope;
    if(route&&id===root){
      if(route.peer.sessionId!==id||route.endpoint.address!==address||!this.ownedRoutes.nativeHolds(address,id,rpc,runtime))return false;
      return this.ownedRoutes.leaseIdentity(route,rpc)??false;
    }
    return (id===root||scope.isChild(id))&&(this.ownedRoutes.nativeLease(address,id,rpc,runtime)??false);
  }
  private record(thread:CodexThread,endpoint:string,profile?:CodexRuntimeProfile,memberId?:string,readRevision=this.nativeStateRevision,
    evidence?:{runtime:ManagedRuntime|undefined}|{userNative:Endpoint['native']}):void {
    if(this.lifetime.signal.aborted)return;
    if(this.verifying.has(endpoint+'|'+thread.id))return;
    if(this.disabledThreads.has(endpoint+'|'+thread.id)||memberId&&this.disabledMembers.has(memberId))return;
    const key=endpoint+'|'+thread.id,nativeState=this.nativeStates.get(key);
    if(thread.status?.type==='notLoaded'&&(!nativeState||nativeState.revision<=readRevision)){this.ownedRoutes.revoke(endpoint,thread.id);this.attached.delete(key);this.subscriptionOwners.delete(key);this.invalidated.set(key,++this.nativeStateRevision);}
    const registration=threadRegistration(thread,endpoint,profile);

    if(registration&&nativeState&&nativeState.revision>readRevision)registration.state=nativeState.state;
    if(registration){
      const home=this.configHomes.get(endpoint);if(home)registration.endpoint.configHome=home;

      const runtime=evidence&&'runtime'in evidence?evidence.runtime:runtimeFor(this.home,{endpoint})?.value;
      const userNative=evidence&&'userNative'in evidence?evidence.userNative:undefined;
      if(userNative){
        if(runtime||registration.kind!=='subagent')return;
        registration.endpoint.native={...userNative};
      }
      if(runtime){
        registration.endpoint.configHome??=runtime.configHome;
        if(registration.endpoint.configHome===runtime.configHome)registration.endpoint.configHomeExplicit=runtime.configHomeExplicit;
        recordManagedSessionLaunch(this.home,thread.id,thread.cwd,runtime);Object.assign(registration.endpoint,runtimeGeneration(runtime));
        if(runtime.pid&&runtime.procStart&&runtime.kind==='owned'&&runtime.peerId&&runtime.sessionId===thread.id)registration.endpoint.managedSessionId=thread.id;
      }
      const rpc=this.clients.get(endpoint);
      this.emit('register',registration,memberId,rpc&&!runtime?
        (peer:Peer,route:Endpoint)=>this.observeUserEndpoint(peer,route,rpc):undefined);
    }
  }

  observeUserEndpoint(peer:Peer,endpoint:Endpoint,rpc=this.clients.get(endpoint.address)):void{
    if(!rpc||rpc.closed||this.clients.get(endpoint.address)!==rpc||!peer.sessionId||!codexUserWindow(peer)||
      !endpoint.active||endpoint.peerId!==peer.id||endpoint.mode!=='app-server'||endpoint.daemon||endpoint.runtimeId)return;
    let routes=this.userSenders.get(rpc);
    if(!routes)this.userSenders.set(rpc,routes=new Map());
    routes.set(peer.sessionId,endpoint);
    const owner=this.userTurnSubscription(endpoint.address,peer.sessionId,rpc);
    if(owner&&owner.peer.id===peer.id)owner.endpoint=this.withUserProcess(owner.endpoint,endpoint);
  }
  private withUserProcess(before:Endpoint,current?:Endpoint):Endpoint{
    if(!current?.native||before.native||before.pid||before.procStart||!before.active||before.peerId!==current.peerId||
      before.bindingEpoch!==current.bindingEpoch||before.deliveryRevision!==current.deliveryRevision||
      !codexRuntimeEndpoint(before,current,'route'))return before;
    return{...before,native:current.native};
  }
  private eventSender(address:string,sessionId:string|undefined,runtime?:ManagedRuntime){
    const subscription=sessionId?this.subscriptionOwners.get(address+'|'+sessionId):undefined;
    if(subscription&&this.clients.get(address)===subscription.rpc&&(!runtime||subscription.endpoint.runtimeId===runtime.id))
      return subscription.endpoint;
    if(runtime)return{...runtimeGeneration(runtime),bootId:runtime.bootId};
    const rpc=this.clients.get(address);
    return rpc&&sessionId?this.userSenders.get(rpc)?.get(sessionId):undefined;
  }
  private notify(endpoint:string,message:RpcMessage,runtime?:ManagedRuntime,sender?:ReturnType<CodexAdapter['eventSender']>):void {
    const p=message.params??{},threadId=typeof p.threadId==='string'&&p.threadId?p.threadId:undefined;
    const ended=['thread/closed','thread/archived','thread/unloaded','thread/deleted'].includes(message.method??''),statusChanged=message.method==='thread/status/changed';
    if((ended||statusChanged)&&!threadId||this.disabledThreads.has(endpoint+'|'+(p.threadId??p.thread?.id)))return;

    const completed=message.method==='turn/completed';
    const activeTurn=threadId&&(statusChanged||completed)?this.nativeStates.get(endpoint+'|'+threadId)?.turnId:undefined;
    if(activeTurn&&(completed&&p.turn?.id!==activeTurn||statusChanged&&p.turnId&&p.turnId!==activeTurn))return;
    this.hookWorkRevisions.set(endpoint,(this.hookWorkRevisions.get(endpoint)??0)+1);
    const rpc=threadId?this.clients.get(endpoint):undefined,subscription=rpc&&threadId?
      this.userTurnSubscription(endpoint,threadId,rpc)??(runtime&&this.ownedRoutes.nativeLease(endpoint,threadId,rpc,runtime)):undefined;
    const runtimeIdentity=runtime?{runtimeId:runtime.id,pid:runtime.pid??null,procStart:runtime.procStart??null}:undefined;

    let replay=false;
    this.emit('native',{address:endpoint,message,subscription,sender,...(runtimeIdentity?{runtime:runtimeIdentity}:{}),
      ...(message.method==='turn/started'?{ignoreReplay:()=>{replay=true;}}:{})});
    if(replay)return;
    if(message.method==='thread/started'&&p.thread){
      const rpc=this.clients.get(endpoint);if(rpc)observeCodexThreadIdentity(rpc,p.thread);
      this.nativeStates.set(endpoint+'|'+p.thread.id,{state:codexThreadState(p.thread),revision:++this.nativeStateRevision});this.record(p.thread,endpoint);
    }
    if(threadId&&ended){
      this.ownedRoutes.revoke(endpoint,threadId);
      const key=endpoint+'|'+threadId;this.attached.delete(key);this.subscriptionOwners.delete(key);this.invalidated.set(key,++this.nativeStateRevision);
      this.nativeStates.set(key,{state:'offline',revision:++this.nativeStateRevision});this.emit('state',threadId,'offline',endpoint,sender);
    }
    if(threadId&&statusChanged){
      if(p.status?.type!=='notLoaded')void this.discoverThread(endpoint,threadId,rpc,subscription??rpc);
      if(p.status?.type==='notLoaded'){
        this.ownedRoutes.revoke(endpoint,threadId);
        const key=endpoint+'|'+threadId;this.attached.delete(key);this.subscriptionOwners.delete(key);this.invalidated.set(key,++this.nativeStateRevision);
      }
      const state=codexThreadState({status:p.status});
      this.nativeStates.set(endpoint+'|'+threadId,{state,revision:++this.nativeStateRevision,turnId:state==='offline'?undefined:activeTurn});
      this.emit('state',threadId,state,endpoint,sender,p.turnId);
    }
    if(threadId&&message.method==='turn/started'){
      this.nativeStates.set(endpoint+'|'+threadId,{state:'busy',revision:++this.nativeStateRevision,turnId:p.turn?.id});
      this.emit('turnStarted',threadId,endpoint,p.turn?.id,sender);

      const revision=this.nativeStateRevision,startedAt=Date.now();
      const source=rpc&&this.observationSource(endpoint,threadId,rpc);
      if(rpc&&source){
        const work=rpc.request('thread/read',{threadId,includeTurns:false}).then(r=>{
          if(r.thread?.id===threadId&&this.currentObservation(endpoint,threadId,rpc,source)){
            this.emit('profile',threadId,{model:r.thread.model,effort:r.thread.reasoningEffort},endpoint,{startedAt});
            this.record(r.thread,endpoint,undefined,undefined,revision);
          }
        }).catch(()=>{}).finally(()=>this.observing.delete(work));
        this.observing.add(work);
      }
    }
    if(completed&&p.turn?.status==='interrupted'){

      this.nativeStates.set(endpoint+'|'+p.threadId,{state:'unknown',revision:++this.nativeStateRevision,turnId:p.turn.id});
      this.emit('interrupted',p.threadId,endpoint,p.turn.id,sender);
    }
    if(message.method==='item/completed'){
      this.emit('item',p);
      if(typeof p.threadId==='string')for(const receipt of codexContextReceipts(p.item,p.turnId))
        this.emit('contextObserved',{...receipt,sessionId:p.threadId,address:endpoint,...(runtimeIdentity?{runtime:runtimeIdentity}:{})});
    }
  }

  private threadOperation<T>(peer:Peer,endpoint:Endpoint,work:()=>Promise<T>):Promise<T>{
    const key=endpoint.address+'|'+peer.sessionId;
    const generation=this.controlGeneration;
    const next=(this.threadOperations.get(key)??Promise.resolve()).catch(()=>{}).then(()=>{this.requireControl(generation);return work();}).finally(()=>{if(this.threadOperations.get(key)===next)this.threadOperations.delete(key);});
    this.threadOperations.set(key,next);return next;
  }
  private submission<T>(peer:Peer,endpoint:Endpoint,work:(permit:CodexSubmission)=>Promise<T>):Promise<T>{
    return this.submissions.run(permit=>this.threadOperation(peer,endpoint,()=>{permit.check();return work(permit);}));
  }
  withTurnControl<T>(target:CodexTurnTarget,work:(control:CodexTurnControl)=>Promise<T>):Promise<T>{
    const {peer,endpoint,root,rootEndpoint,lineage}=target;

    const original=this.clients.get(endpoint.address),revision=this.nativeStateRevision;
    return this.submission(peer,endpoint,async permit=>{
      const changed=()=>new RuntimeRecoveryHold('owned_subscription_waiting','Codex 连接或主线程的身份已变化，暂不恢复。');
      const native=endpoint.native??endpoint,owner=rootEndpoint.native??rootEndpoint;
      if(endpoint.daemon||!endpoint.active||endpoint.peerId!==peer.id||!codexRuntimeEndpoint(endpoint,rootEndpoint)||
        native.pid!==owner.pid||native.procStart!==owner.procStart||lineage[0]!==peer.sessionId||lineage.at(-1)!==root.sessionId||
        (lineage.length===1?peer.id!==root.id:peer.kind!=='subagent'||peer.rootPeerId&&peer.rootPeerId!==root.id))throw changed();
      const rpc=original??await this.connect(endpoint.address);
      const access=this.turnAccess(root,rootEndpoint,rpc,revision,'control');
      if(!access)throw changed();
      const children=lineage.slice(0,-1);
      const check=()=>{
        permit.check();this.requireMember(root.id);this.requireMember(peer.id);
        if(!access.current()||!children.every(access.available))throw changed();
      };
      return work(new CodexTurnControl(rpc,target,{check,permit,
        grant:(method,beforeSend)=>this.childControls.set(beforeSend,{rpc,method,id:peer.sessionId!}),
        origin:async()=>this.turnOrigin?.(peer,'notice','recovery'),
        started:id=>this.emit('turnOriginObserved',peer.id,id,'notice'),
      }));
    });
  }
  async observe(peer:Peer,endpoint:Endpoint):Promise<void>{
    this.requireMember(peer.id);
    const id=peer.sessionId;
    if(!id)return;
    if(endpoint.configHome)this.configHomes.set(endpoint.address,endpoint.configHome);
    const rpc=await this.connect(endpoint.address),revision=this.nativeStateRevision;
    const source=this.observationSource(endpoint.address,id,rpc);
    const absent=()=>{
      if((this.nativeStates.get(endpoint.address+'|'+id)?.revision??0)<=revision)this.emit('state',id,'offline',endpoint.address,endpoint);
    };
    if(peer.kind==='subagent'&&!source){
      const loaded=await loadedCodexThreads(rpc);
      const scope=this.ownedNativeScope(runtimeFor(this.home,{endpoint:endpoint.address})?.value);
      const thread=loaded.has(id)?(await catalogCodexThreads(rpc,new Set([id]),{independent:true,ancestorThreadId:scope?.root})).get(id):undefined;
      const observation=this.currentObservation(endpoint.address,id,rpc,source);if(!observation)return;
      if(thread&&codexSubagent(thread))this.record(thread,endpoint.address,undefined,peer.id,revision,observation);
      else if(!loaded.has(id))absent();
      return;
    }
    if(!source)throw new RuntimeRecoveryHold('owned_subscription_waiting','后台 Codex 还没重新接上，稍后再读取线程。');
    const pooled=this.clients.has(endpoint.address),current=()=>this.currentObservation(endpoint.address,id,rpc,source,pooled);
    let result:any;
    try{result=await rpc.request('thread/read',{threadId:id,includeTurns:false});}
    catch(error){
      if(!current())return;
      if(peer.kind!=='subagent'||String((error as {code?:unknown}).code)!=='-32600'||describeError(error)!=='thread not loaded: '+id)throw error;
      absent();
      return;
    }
    this.requireMember(peer.id);
    const observation=current();if(!observation)return;
    if(result.thread?.id!==id)throw new BridgeError('session_changed','观察返回的线程与目标不符。');
    this.record(result.thread,endpoint.address,undefined,peer.id,revision,observation);
  }
  async observeActive(peer:Peer,endpoint:Endpoint):Promise<void>{
    await this.threadOperation(peer,endpoint,async()=>{
      this.requireMember(peer.id);
      const id=peer.sessionId;
      if(!id)return;
      const rpc=await this.connect(endpoint.address),revision=this.nativeStateRevision;
      const source=this.observationSource(endpoint.address,id,rpc);
      if(!source)return;
      const result=await rpc.request('thread/read',{threadId:id,includeTurns:false});
      const observation=this.currentObservation(endpoint.address,id,rpc,source);if(!observation)return;
      if(result.thread?.id!==id)throw new BridgeError('session_changed','运行中观察返回的线程与目标不符。');
      this.record(result.thread,endpoint.address,undefined,peer.id,revision,observation);
      const native=this.nativeStates.get(endpoint.address+'|'+peer.sessionId);
      if(!codexUserWindow(peer)||codexSubagent(result.thread)||result.thread.status?.type!=='active'||native&&native.revision>revision&&!['busy','needsHuman'].includes(native.state))return;
      await this.attachThread(peer,endpoint);
    });
  }
  async restoreRegisteredRoute(peer:Peer,endpoint:Endpoint,attachOptions:()=>CodexAttachOptions):Promise<void>{
    if(codexUserWindow(peer))await this.observe(peer,endpoint);
    else await this.attach(peer,endpoint,attachOptions());
  }
  bootstrapProbeKey(peer:Peer,configHome:string|undefined,proof?:LaunchProfileAffinity):string|undefined{
    return restoreBootstrapKey(selectHostLaunch('codex',this.config,{home:this.home,sessionId:peer.sessionId!,cwd:peer.cwd,configHome,configHomeExplicit:proof?.configHomeExplicit,
      ...(proof?.executable?{executable:proof.executable,profileId:proof.profileId,profileSource:proof.profileSource}:{})}));
  }
  async attach(peer:Peer,endpoint:Endpoint,options:CodexAttachOptions={}):Promise<RpcClient>{
    const timeout=options.deadline===undefined?undefined:remainingTime(options.deadline,Infinity);
    const work=this.threadOperation(peer,endpoint,()=>{remainingTime(options.deadline,Infinity);return this.attachThread(peer,endpoint,options);});
    if(timeout===undefined)return work;
    let timer:NodeJS.Timeout|undefined;

    try{return await new Promise<RpcClient>((resolve,reject)=>{
      timer=setTimeout(()=>reject(new BridgeError('timeout','等待后台 Codex 维护订阅超过时间预算，原任务继续保留。')),timeout);
      work.then(resolve,reject);
    });}finally{clearTimeout(timer);}
  }
  private async attachThread(peer:Peer,endpoint:Endpoint,options:CodexAttachOptions={}):Promise<RpcClient>{
    this.requireControl();
    const generation=this.controlGeneration;
    this.requireMember(peer.id);
    const key=endpoint.address+'|'+peer.sessionId;
    const pending=this.attaching.get(key);if(pending)return pending;
    const verificationScope=this.verificationSubject(peer);
    const work=(async()=>{
      const {records}=await reconcileManagedRuntimeConflicts(this.home,{endpoint:endpoint.address},{validate:()=>this.requireLive()});
      this.requireMember(peer.id);
      const runtime=runtimeFor(this.home,{endpoint:endpoint.address},records)?.value,native=endpoint.native??endpoint;
      const existing=this.clients.get(endpoint.address);
      if(existing)this.ownedRoutes.adoptCreation({peer,endpoint},existing);
      const external=!runtime&&existing&&this.ownedRoutes.permits({peer,endpoint},existing);
      if(peer.owner==='nxbridge'&&!external&&(runtime?.kind!=='owned'||runtime.state!=='ready'||runtime.peerId!==peer.id
        ||runtime.sessionId&&runtime.sessionId!==peer.sessionId||!runtime.pid||!runtime.procStart
        ||endpoint.runtimeId&&endpoint.runtimeId!==runtime.id||native.pid&&native.pid!==runtime.pid||native.procStart&&native.procStart!==runtime.procStart))
        throw new RuntimeRecoveryHold('owned_route_unverified','还没确认这个后台 Codex 就是 nxbridge 启动的那个；消息已保留，确认后自动送达。');
      if(endpoint.configHome)this.configHomes.set(endpoint.address,endpoint.configHome);
      const rpc=await this.connect(endpoint.address);
      this.requireControl(generation);
      this.requireMember(peer.id);
      this.ownedRoutes.adoptCreation({peer,endpoint},rpc);
      const currentRoute=()=>{
        this.requireLive();
        remainingTime(options.deadline,Infinity);
        options.prepare?.();
        verificationScope.guard();
        const selected=this.ownedRoutes.selected(peer.id);
        if(rpc.closed||this.clients.get(endpoint.address)!==rpc||peer.owner==='nxbridge'
          &&(selected?selected.peer.sessionId!==peer.sessionId||selected.endpoint.address!==endpoint.address||selected.endpoint.epoch!==endpoint.epoch
            ||selected.endpoint.bindingEpoch!==endpoint.bindingEpoch||endpoint.runtimeId&&selected.endpoint.runtimeId!==endpoint.runtimeId
            ||(endpoint.native??endpoint).procStart&&(selected.endpoint.native??selected.endpoint).procStart!==(endpoint.native??endpoint).procStart
            :!options.prepare&&!this.ownedRoutes.current({peer,endpoint})))
          throw new RuntimeRecoveryHold('owned_subscription_waiting','和后台 Codex 的连接刚刚变了，正在重新确认；消息已保留。');
      };
      if(peer.owner==='nxbridge')currentRoute();
      const checkRuntime=()=>{
        currentRoute();this.requireMember(peer.id);
        const record=runtimeFor(this.home,{endpoint:endpoint.address}),current=record?.value;
        if(!runtime||current?.id!==runtime.id||current.kind!=='owned'||current.state!=='ready'||current.peerId!==peer.id
          ||current.sessionId&&current.sessionId!==peer.sessionId||current.pid!==runtime.pid||current.procStart!==runtime.procStart)
          throw new RuntimeRecoveryHold('owned_subscription_waiting','恢复过程中后台 Codex 进程换了；消息已保留，重新确认后再送。');
        return record!;
      };

      const readLease=()=>peer.owner==='nxbridge'?this.ownedSubscription(peer,endpoint,rpc,currentRoute):undefined;
      if((peer.owner==='nxbridge'?this.ownedRoutes.permits({peer,endpoint},rpc):this.attached.has(key))&&!options.verify&&!runtime?.sessionVerification){
        if(!['offline','unknown'].includes(peer.state))return rpc;

        const lease=readLease(),revision=this.nativeStateRevision,current=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false});
        this.requireMember(peer.id);lease?.check();
        if(current.thread?.id!==peer.sessionId)throw new BridgeError('session_changed','重新接上时 Codex 返回的不是原来的会话，消息没有送出。');
        this.record(current.thread,endpoint.address,undefined,peer.id,revision);
        if(current.thread?.status?.type!=='notLoaded'&&(peer.owner!=='nxbridge'||this.ownedRoutes.permits({peer,endpoint},rpc)))return rpc;
      }

      if(!runtime?.subscriptionRepair)this.invalidated.delete(key);
      let result:any,subscribed=true,revision=this.nativeStateRevision,verifying=false,loadedSubscription=false;
      let reading:ReturnType<typeof readLease>;
      try{
        let cold=false;
        if(peer.owner==='nxbridge'&&runtime?.kind==='owned'&&runtime.peerId===peer.id){
          if(!this.ownedRoutes.permits({peer,endpoint},rpc)){

            try{
              cold=!await codexThreadLoaded(rpc,peer.sessionId!,options.deadline);
            }
            catch(error){throw new RuntimeRecoveryHold('owned_subscription_waiting','暂时无法确认后台 Codex 的会话状态；消息已保留，稍后自动重试。'+describeError(error));}

            if(cold)options.beforeColdResume?.();
            else{
              if(options.subscribeLoaded)loadedSubscription=true;
              else throw Object.assign(new RuntimeRecoveryHold('owned_subscription_waiting','后台 Codex 还没重新接上。nxbridge 会继续尝试直接接回，接不回时等它空闲下来按原设置恢复；消息已保留，接上后自动送达。'),{recycleEvidence:'loaded_unleased'});
            }
          }
        }
        if(loadedSubscription&&runtime){
          this.requireControl(generation);
          result=await this.subscribeLoadedThread(peer,endpoint,rpc,runtime,checkRuntime,options.subscribeLoaded!,observed=>{revision=observed??++this.nativeStateRevision;},verificationScope.subject,options);
        }else if(peer.owner==='nxbridge'&&runtime?.kind==='owned'&&runtime.peerId===peer.id&&(cold||runtime.sessionVerification||options.verify)){
          verifying=true;
          const id=peer.sessionId!;
          if(runtime.sessionVerification&&runtime.sessionVerification.sessionId!==id)throw new RuntimeRecoveryHold('owned_subscription_waiting','上次恢复的记录和这个 Codex 会话对不上；消息已保留，没有送出。');
          this.verifying.add(key);
          try{
            const detectedHome=this.observedConfigHomes.get(rpc)??this.configHomes.get(endpoint.address);
            const startVerification=()=>this.emit('sessionVerifying',{...verificationScope.subject,runtimeId:runtime.id,endpoint:endpoint.address});
            const initialRevision=this.nativeStateRevision;let plan:ColdResumePlan|undefined;
            if(cold)try{
              plan=await this.prepareColdResume(checkRuntime(),id);
              await this.verifyColdResumeRuntime(runtime);

              if(await codexThreadLoaded(rpc,id,options.deadline))throw new BridgeError('session_busy','Codex 会话在核对期间被重新加载了。');
            }
            catch(error){if(error instanceof RuntimeRecoveryHold)throw error;throw new RuntimeRecoveryHold('owned_cold_resume_waiting','没能确认原 Codex 会话已卸载，暂不恢复；消息已保留。'+describeError(error));}
            const recovered=cold?await options.readInterruptedHistory?.():undefined;
            const accepted=this.acceptedTakeoverPermission(peer.id),saved=runtime.sessionVerification;
            const fromArchive=await this.attachedRestartArchive(peer,endpoint,runtime,accepted,detectedHome,
              {guard:checkRuntime,deadline:options.deadline,readCurrent:recovered?async()=>recovered:undefined,onHomeMismatch:startVerification});
            const verification=fromArchive??saved;
            let original=fromArchive?.profile??(saved?await acceptedTakeoverProfile(saved.profile,accepted):
              withPersistedCodexPermission(recovered??await waitForSessionProfile(endpoint.nativeSession?.transcriptPath??sessionFile(runtime.configHome??endpoint.configHome??detectedHome??'',id),id,undefined,{guard:checkRuntime,deadline:options.deadline,allowCompressed:cold})));
            if(cold&&saved?.restartSourceId)original=await verifyRestartProfileCurrent(original,{current:recovered,guard:checkRuntime,deadline:options.deadline,allowCompressed:true});
            if(cold&&verification){
              const prepared=await this.prepareRuntimeLaunch(peer.cwd,peer.id,id,runtime.configHome??endpoint.configHome,undefined,runtime);
              verifyCodexResumeIdentity({configHome:prepared.launch.configHome,launch:prepared.launch,profile:original});
              checkRuntime();
            }
            revision=this.nativeStateRevision;
            this.requireControl(generation);
            if(fromArchive){const {value:current}=checkRuntime();current.sessionVerification=fromArchive;saveManagedRuntime(this.home,current);}
            checkRuntime();
            let acknowledged=false;
            const guard=()=>{
              const current=checkRuntime();
              if(!acknowledged||this.invalidated.has(key))throw new RuntimeRecoveryHold('owned_subscription_waiting','恢复后没能重新接上后台 Codex；消息已保留，会自动重试。');
              return current;
            };
            if(!cold)startVerification();
            const restored=plan?await this.resumeOwnedCold(rpc,id,{profile:original,file:original.file,home:endpoint.configHome??detectedHome,cwd:peer.cwd,plan,deadline:options.deadline,
              beforeResume:()=>{
                const current=checkRuntime(),nativeState=this.nativeStates.get(key);
                if(this.ownedRoutes.permits({peer,endpoint},rpc)||nativeState&&nativeState.revision>initialRevision&&nativeState.state!=='offline')
                  throw new RuntimeRecoveryHold('owned_cold_resume_waiting','恢复时原 Codex 会话已重新加载，暂不恢复；消息已保留。');

                options.beforeColdResume?.();
                current.value.sessionVerification??={sessionId:id,profile:original};return current;
              },
              onReserved:()=>{startVerification();this.invalidated.delete(key);options.onResumeSubmitted?.();},
              onResponse:()=>{revision=this.nativeStateRevision;},
              onResumed:thread=>{acknowledged=thread.status?.type!=='notLoaded';guard();},guard,
            }):await verifyResumedSession(rpc,id,original,()=>{checkRuntime();this.ownedRoutes.require({peer,endpoint},rpc);},peer.cwd,{deadline:options.deadline});
            const {value:current}=cold?guard():checkRuntime();
            this.emit('sessionPolicy',{...verificationScope.subject,runtimeId:runtime.id,endpoint:endpoint.address,policy:restored.policy,recoveredHistory:restored.profile.recoveredHistory});
            if(!current.sessionVerification?.restartSourceId){delete current.sessionVerification;saveManagedRuntime(this.home,current);}
            result=restored.resumed;
          }catch(error){
            if(this.lifetime.signal.aborted||error instanceof BridgeError&&(error.code==='handoff_retry'||error.code==='owned_subscription_idle'))throw error;
            this.emit('sessionVerificationFailed',{...verificationScope.subject,runtimeId:runtime.id,endpoint:endpoint.address,error:{code:error instanceof BridgeError?error.code:'policy_verification_failed',message:describeError(error),pauseDetail:(error as Partial<CodexServiceTierError>|null)?.pauseDetail}});
            if(error instanceof RuntimeRecoveryHold)throw error;
            throw new RuntimeRecoveryHold(error instanceof BridgeError?error.code:'owned_verification_waiting','恢复后的设置还没核对完；消息已保留，核对完再送。'+describeError(error));
          }finally{this.verifying.delete(key);}
        }else{
          revision=this.nativeStateRevision;
          if(peer.owner==='nxbridge'){
            reading=readLease();
            result=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false});
            subscribed=false;
          }else result=await rpc.request('thread/resume',{threadId:peer.sessionId,excludeTurns:true},{beforeSend:()=>this.requireControl(generation),onResponse:()=>{revision=++this.nativeStateRevision;}});
        }
      }
      catch(error){


        if(verifying||loadedSubscription||!(error instanceof Error)||!['no rollout found','list_turns is not supported yet'].some(reason=>error.message.includes(reason)))throw error;
        reading?.check();
        const loaded=await codexThreadLoaded(rpc,peer.sessionId!);
        reading?.check();
        if(!loaded)throw error;
        this.requireMember(peer.id);
        reading??=readLease();
        revision=this.nativeStateRevision;result=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false});
        subscribed=false;
      }
      this.requireLive();
      if(reading)reading.check();
      else if(peer.owner==='nxbridge')currentRoute();
      if(result.thread?.id!==peer.sessionId)throw new BridgeError('session_changed','重新接上时 Codex 返回的不是原来的会话。');
      if(subscribed&&result.thread.status?.type!=='notLoaded')this.clearEarlierInvalidation(key,revision);
      const permission=codexPermission(result);if(permission!=='unknown')this.emit('permission',peer.sessionId,permission,endpoint.address);
      if(!this.invalidated.has(key)&&!rpc.closed){
        this.record(result.thread,endpoint.address,result,peer.id,revision);

        if(subscribed&&result.thread.status?.type!=='notLoaded'){

          const sender=codexUserWindow(peer)?this.withUserProcess(endpoint,this.userSenders.get(rpc)?.get(peer.sessionId!)):endpoint;
          this.attached.add(key);this.subscriptionOwners.set(key,{peer:{...peer},endpoint:{...sender},rpc});
          if(peer.owner==='nxbridge'){
            const nativeState=this.nativeStates.get(key);
            this.nativeStates.set(key,{state:nativeState&&nativeState.revision>revision?nativeState.state:codexThreadState(result.thread),revision:++this.nativeStateRevision});
            const runtime=runtimeFor(this.home,{endpoint:endpoint.address})?.value;
            if(runtime?.peerId===peer.id){
              const selected=this.ownedRoutes.selected(peer.id);
              if(selected&&selected.peer.sessionId===peer.sessionId&&selected.endpoint.address===endpoint.address&&selected.endpoint.runtimeId===runtime.id)this.ownedRoutes.subscribed(selected,rpc);
              else this.ownedRoutes.subscribed({peer,endpoint:{...endpoint,runtimeId:runtime.id,pid:runtime.pid??endpoint.pid,procStart:runtime.procStart??endpoint.procStart}},rpc);
            }
          }
        }
      }
      if((verifying||loadedSubscription)&&peer.owner==='nxbridge'){
        const runtime=runtimeFor(this.home,{endpoint:endpoint.address})?.value;
        if(runtime?.peerId===peer.id){

          const route=this.ownedRoutes.selected(peer.id)??{peer,endpoint:{...endpoint,...runtimeGeneration(runtime)}};
          if(route.peer.sessionId===peer.sessionId&&route.endpoint.address===endpoint.address&&this.ownedRoutes.permits(route,rpc)
            &&this.ownedRoutes.nativeHolds(endpoint.address,peer.sessionId!,rpc,runtime)){
            if(runtime.subscriptionRepair){
              delete runtime.subscriptionRepair;
              saveManagedRuntime(this.home,runtime);this.repairAcks.delete(rpc);
            }
            this.emit('sessionVerified',{...verificationScope.subject,runtimeId:runtime.id,endpoint:endpoint.address});
          }
        }
      }
      return rpc;
    })();
    this.attaching.set(key,work);try{return await work;}finally{if(this.attaching.get(key)===work)this.attaching.delete(key);}
  }
  private async attachedRestartArchive(peer:Peer,endpoint:Endpoint,runtime:ManagedRuntime,accepted:AcceptedTakeoverPermission|undefined,detectedHome:string|undefined,
    {onHomeMismatch,...options}:{guard:()=>void;deadline?:number;readCurrent?:()=>Promise<SessionProfile|undefined>;exact?:true;onHomeMismatch?:()=>void}){
    const configHome=runtime.configHome??endpoint.configHome,saved=runtime.sessionVerification;
    if(configHome)requireCodexHome(configHome,runtime.configHomeKey);
    const fromArchive=saved?.restartSourceId?undefined:await pendingRestartVerification(this.home,peer.id,peer.sessionId!,configHome??'',accepted,{
      ...options,configHomeExplicit:runtime.configHomeExplicit,source:{runtimeId:runtime.id,pid:runtime.pid,procStart:runtime.procStart,configHome:runtime.configHome}
    });
    if((fromArchive??saved)?.restartSourceId&&configHome&&detectedHome&&!sameDirectory(detectedHome,configHome)){
      options.guard();onHomeMismatch?.();
      throw new BridgeError('original_home_changed','替代 Codex 进程使用了不同的配置目录，未加载原会话。');
    }
    return fromArchive;
  }
  private settleSubscriptionRepair(runtime:ManagedRuntime,requestId:string,outcome:Exclude<NonNullable<ManagedRuntime['subscriptionRepair']>['outcome'],'pending'>){
    if(this.lifetime.signal.aborted)return;
    const record=runtimeFor(this.home,{id:runtime.id,endpoint:runtime.endpoint}),pending=record?.value.subscriptionRepair;
    if(record&&pending?.requestId===requestId&&pending.outcome==='pending'&&record.value.pid===runtime.pid&&record.value.procStart===runtime.procStart){
      pending.outcome=outcome;writeExistingRuntime(record);
    }
  }
  private async resumeOwnerExited(owner:OwnedIdentity,broker:OwnedIdentity){
    return (owner.pid!==broker.pid||owner.startedAt!==broker.startedAt)&&await ownedProcessState(owner)==='dead';
  }
  private async prepareSubscriptionRepair(runtime:ManagedRuntime,rpc:RpcClient,id:string,guard:()=>RuntimeRecord,endpoint:Endpoint,subject:CodexVerificationSubject){
    const old=runtime.subscriptionRepair;
    const prior=old?.sessionId===id&&old.pid===runtime.pid&&old.procStart===runtime.procStart?old:undefined;
    const cached=this.repairAcks.get(rpc);
    const waiting=()=>Object.assign(new RuntimeRecoveryHold('owned_subscription_waiting','原线程仍在运行，等待订阅核验。',prior?.outcome==='pending'),{recycleEvidence:'busy_unleased'});
    if(cached&&cached.requestId===prior?.requestId){
      if((this.invalidated.get(endpoint.address+'|'+id)??0)<=cached.revision&&cached.epoch===endpoint.epoch&&cached.bindingEpoch===endpoint.bindingEpoch&&
        cached.membership?.id===subject.membership?.id&&cached.membership?.membershipId===subject.membership?.membershipId)return {cached};
      this.settleSubscriptionRepair(runtime,cached.requestId,'superseded');
      this.repairAcks.delete(rpc);
      throw waiting();
    }
    if(prior&&Date.now()<prior.submittedAt+5000*2**prior.attempts)throw waiting();
    const broker=await this.currentBrokerIdentity();
    if(prior?.outcome==='pending'&&!await this.resumeOwnerExited(prior.broker,broker)){

      if(Date.now()-prior.submittedAt<30000)throw waiting();
      await this.verifyColdResumeRuntime(runtime);
      const current=guard().value.subscriptionRepair;
      if(current?.requestId===prior.requestId&&current.outcome==='pending'&&
        rpc instanceof CodexNativeRpc&&rpc.canCloseRepair(id)&&this.clients.get(endpoint.address)===rpc&&
        !this.ownedRoutes.hasLeaseOn(rpc)&&![...this.subscriptionOwners.values()].some(owner=>owner.rpc===rpc)&&codexTransports.has(rpc))
        await this.closeResumeTransport(rpc);
      throw waiting();
    }
    const latest=await latestTurn(rpc,id);
    if(!latest?.id||latest.status!=='inProgress')
      throw Object.assign(new RuntimeRecoveryHold('owned_subscription_waiting','原线程正在等待卸载或核验。'),{recycleEvidence:'loaded_unleased'});

    const attempts=prior?.turnId===latest.id?prior.attempts:0;
    if(attempts>=3)throw waiting();
    guard();
    return {attempt:{sessionId:id,pid:runtime.pid!,procStart:runtime.procStart!,turnId:latest.id,attempts:attempts+1,
      requestId:randomUUID(),broker,submittedAt:Date.now(),outcome:'pending'} satisfies NonNullable<ManagedRuntime['subscriptionRepair']>};
  }
  private async subscribeLoadedThread(peer:Peer,endpoint:Endpoint,rpc:RpcClient,runtime:ManagedRuntime,checkRuntime:()=>RuntimeRecord,subscription:NonNullable<CodexAttachOptions['subscribeLoaded']>,onResponse:(revision?:number)=>void,
    subject:CodexVerificationSubject,options:CodexAttachOptions):Promise<any>{
    const id=peer.sessionId!,generation=this.controlGeneration;
    let guard:(()=>RuntimeRecord)|undefined;
    try{
      const leaseGuard=await subscription.authorize();
      const repair=subscription.purpose==='repair';
      guard=()=>{
        this.requireControl(generation);
        const current=checkRuntime();leaseGuard();
        if(repair&&(!this.ownedRoutes.current({peer,endpoint})||
          !current.value.dedicated||current.value.sessionId!==id||current.value.coldResumeUnconfirmed||current.value.configHome!==runtime.configHome))
          throw handoffUnavailable();
        return current;
      };
      if(runtime.sessionVerification&&runtime.sessionVerification.sessionId!==id)
        throw new RuntimeRecoveryHold('owned_subscription_waiting','上次恢复的记录和这个 Codex 会话对不上；消息已保留，没有送出。');
      const readOptions={guard,deadline:options.deadline},accepted=this.acceptedTakeoverPermission(peer.id),saved=runtime.sessionVerification;
      const detectedHome=this.observedConfigHomes.get(rpc)??this.configHomes.get(endpoint.address);
      if(repair){
        const lease=ownedCodexLease({peer,endpoint});
        if(!lease||!this.ownedRoutes.current({peer,endpoint})||endpoint.processKind==='foreground'||endpoint.nativeSession?.interactive||
          !runtime.dedicated||runtime.sessionId!==id||runtime.id!==lease.runtimeId||runtime.pid!==lease.pid||runtime.procStart!==lease.procStart||
          !runtime.configHome||detectedHome&&!sameDirectory(runtime.configHome,detectedHome)||runtime.coldResumeUnconfirmed)
          throw handoffUnavailable();
      }
      const {attempt,cached}=repair?await this.prepareSubscriptionRepair(runtime,rpc,id,guard,endpoint,subject):{};
      if(repair){
        await this.verifyColdResumeRuntime(runtime);
        guard();
      }
      const fromArchive=await this.attachedRestartArchive(peer,endpoint,runtime,accepted,detectedHome,{...readOptions,exact:true});
      const archiveBacked=!!(fromArchive??saved)?.restartSourceId;
      let original=fromArchive?.profile??(saved?await acceptedTakeoverProfile(saved.profile,accepted):
        withPersistedCodexPermission(await waitForSessionProfile(endpoint.nativeSession?.transcriptPath??sessionFile(runtime.configHome??endpoint.configHome??'',id),id,undefined,{...readOptions,allowCompressed:false})));
      if(!fromArchive&&(saved?.restartSourceId||repair&&saved))original=await verifyRestartProfileCurrent(original,{...readOptions,exact:true});
      const {args,profile}=archiveBacked||repair?{...planCodexResume(id,original,peer.cwd,{exact:true}),profile:original}:
        planTakenOverCodexResume(id,original,saved?await readAppliedSessionSettings(original.file,id,undefined,readOptions):original,peer.cwd);
      if(fromArchive){
        const {value:current}=guard();
        current.sessionVerification=fromArchive;saveManagedRuntime(this.home,current);
      }
      let ack:any;
      if(cached){
        guard();
        if((this.invalidated.get(endpoint.address+'|'+id)??0)>cached.revision)throw handoffUnavailable();
        ack=cached.ack;onResponse(cached.revision);
      }else{
        if(attempt){
          const latest=await latestTurn(rpc,id);
          if(latest?.id!==attempt.turnId||latest.status!=='inProgress'||!await codexThreadLoaded(rpc,id,options.deadline))throw handoffUnavailable();
        }
        this.coldControls.set(guard,{rpc,id,tracked:!!attempt});
        let submitted=false;
        const settle=(outcome:'rejected'|'closed'|'uncertain'|'superseded')=>{
          if(attempt&&submitted)this.settleSubscriptionRepair(runtime,attempt.requestId,outcome);
        };
        let responseRevision=0;
        const remember=(result:unknown,revision:number,fresh=false)=>{
          if(!attempt||this.clients.get(endpoint.address)!==rpc||rpc.closed)return;
          this.repairAcks.set(rpc,{requestId:attempt.requestId,ack:result,revision,fresh,id,
            epoch:endpoint.epoch,bindingEpoch:endpoint.bindingEpoch,membership:subject.membership});
          if(fresh)this.emit('subscriptionResponse',id,endpoint.address);
        };
        try{
          ack=await rpc.request('thread/resume',args,{mutation:true,timeout:remainingTime(options.deadline,repair?8000:3000),beforeSend:guard,
            writeAhead:()=>{
              this.requireControl(generation);
              options.onResumeSubmitted?.();
              if(!attempt)return;
              const record=guard!();
              if(record.value.subscriptionRepair?.requestId!==runtime.subscriptionRepair?.requestId)throw handoffUnavailable();
              attempt.submittedAt=Date.now();record.value.subscriptionRepair=attempt;writeExistingRuntime(record);submitted=true;
              void codexTransports.get(rpc)?.closed.then(()=>settle('closed')).catch(error=>this.emit('diagnostic',describeError(error)));
            },onResponse:()=>onResponse(responseRevision=++this.nativeStateRevision),
            onLateSuccess:attempt?result=>remember(result,++this.nativeStateRevision,true):undefined,
            onWaitSuperseded:attempt?()=>settle('superseded'):undefined,
            onLateError:attempt?error=>{
              const rejected=[-32600,-32601,-32602].includes(Number(error.code))&&!(error.data as {uncertain?:boolean})?.uncertain;
              settle(rejected?'rejected':'uncertain');
            }:undefined});
          remember(ack,responseRevision);
        }catch(error){
          if(error instanceof DeliveryError&&!error.uncertain)settle('rejected');
          if(attempt&&submitted&&error instanceof DeliveryError)
            throw Object.assign(new RuntimeRecoveryHold('owned_subscription_waiting','原订阅尚未核验，保留当前任务。'+describeError(error),error.uncertain),
              {recycleEvidence:'busy_unleased'});
          throw error;
        }
      }

      const {policy}=await verifyCodexResumeAck(profile,ack,{cwd:peer.cwd,guard:checkRuntime,deadline:options.deadline,...(archiveBacked||repair?{}:{adoptLiveModelSettings:true as const})}).catch(error=>{
        const requestId=attempt?.requestId??cached?.requestId;
        if(requestId&&error instanceof BridgeError&&['session_changed','policy_verification_failed','restart_profile_changed'].includes(error.code)){
          this.settleSubscriptionRepair(runtime,requestId,'uncertain');
          this.repairAcks.delete(rpc);
        }
        throw error;
      });
      const {value:current}=checkRuntime();
      if(repair)guard();
      if(current.sessionVerification&&current.sessionVerification.sessionId!==id)
        throw new RuntimeRecoveryHold('owned_subscription_waiting','恢复过程中后台 Codex 进程换了；消息已保留，重新确认后再送。');
      this.emit('sessionPolicy',{...subject,runtimeId:runtime.id,endpoint:endpoint.address,policy});

      if(current.sessionVerification&&!current.sessionVerification.restartSourceId){delete current.sessionVerification;saveManagedRuntime(this.home,current);}
      return ack;
    }catch(error){
      if(subscription.purpose==='repair'&&!(error instanceof RuntimeRecoveryHold)){
        if(isCodexIdentityError(error))throw error;
        if(error instanceof BridgeError&&!(error instanceof DeliveryError)&&error.code!=='handoff_native_unverified'){
          const hold=new RuntimeRecoveryHold(error.code,describeError(error));
          if(error.code==='restart_profile_changed'&&'changedFields' in error)Object.assign(hold,{changedFields:error.changedFields});
          throw hold;
        }
        throw new RuntimeRecoveryHold('owned_subscription_waiting','原订阅尚未核验，保留当前任务。'+describeError(error),error instanceof DeliveryError&&error.uncertain);
      }
      if(subscription.purpose==='takeover'&&guard&&error instanceof BridgeError&&['policy_verification_failed','restart_profile_changed','restart_profile_unverified','takeover_profile_unverified'].includes(error.code)){

        try{guard();}catch{throw error;}
        this.emit('sessionVerificationFailed',{...subject,runtimeId:runtime.id,endpoint:endpoint.address,takeover:true,error:{code:error.code,message:describeError(error),pauseDetail:(error as Partial<CodexServiceTierError>|null)?.pauseDetail}});
      }
      throw error;
    }finally{if(guard)this.coldControls.delete(guard);}
  }
  private async verifyColdResumeRuntime(runtime:ManagedRuntime):Promise<void>{
    if(!runtime.dedicated||!runtime.pid||!runtime.procStart)throw new BridgeError('runtime_endpoint_unverified','无法确认后台 Codex 的进程只属于 nxbridge。');
    const native=await verifyCodexNativeGeneration(runtime,this.home);
    await verifyDedicatedCodex(runtime.endpoint,native);
  }
  private unconfirmedColdResume(runtime:ManagedRuntime,id:string):ManagedRuntime['coldResumeUnconfirmed']{
    const pending=runtime.coldResumeUnconfirmed;
    return pending?.sessionId===id&&pending.pid===runtime.pid&&pending.procStart===runtime.procStart?pending:undefined;
  }
  private coldResumeAttempt(runtime:ManagedRuntime,id:string):1|2{
    const previous=this.unconfirmedColdResume(runtime,id);
    if(!previous)return 1;
    if((previous.attempts??1)===1&&previous.transportClosed)return 2;
    throw this.coldResumeHold();
  }
  private async currentBrokerIdentity():Promise<OwnedIdentity>{
    return this.startupBroker??(this.brokerIdentity??=processIdentity(process.pid).then(({pid,startedAt})=>({pid,startedAt,generationFormat})).catch(error=>{this.brokerIdentity=undefined;throw error;}));
  }
  private async prepareColdResume(record:RuntimeRecord,id:string):Promise<ColdResumePlan>{
    const generation=this.controlGeneration;
    const broker=await this.currentBrokerIdentity();
    const original=record.value,previous=this.unconfirmedColdResume(original,id);
    if(previous&&!previous.transportClosed){
      const owner=previous.broker;
      let exited=false;
      if(owner){
        exited=await this.resumeOwnerExited(owner,broker);
      }else if(this.startupBroker){

        const ownership=ownedProcesses(this.home);
        const predecessors=ownership.records.filter(r=>r.role==='broker'&&(r.identity.pid!==broker.pid||r.identity.startedAt!==broker.startedAt));
        exited=!ownership.notes.length&&(await Promise.all(predecessors.map(r=>ownedProcessState(r.identity)))).every(state=>state==='dead');
      }
      if(exited){
        this.requireControl(generation);
        const current=runtimeFor(this.home,{id:original.id,endpoint:original.endpoint}),pending=current&&this.unconfirmedColdResume(current.value,id);
        if(!current||!pending||pending.pid!==previous.pid||pending.procStart!==previous.procStart
          ||pending.attempts!==previous.attempts||pending.connectionId!==previous.connectionId||pending.broker?.pid!==owner?.pid||pending.broker?.startedAt!==owner?.startedAt)throw this.coldResumeWait();
        pending.transportClosed=true;writeExistingRuntime(current);record=current;
      }
    }
    return{broker,attempt:this.coldResumeAttempt(record.value,id)};
  }
  private coldResumeHold():RuntimeRecoveryHold{
    return Object.assign(new RuntimeRecoveryHold('owned_subscription_waiting','后台 Codex 的恢复还没能确认成功，原来的进程和消息都保留着。自动恢复的次数已用完，或者旧连接还没确认关闭；要等这个 Codex 进程退出后才能再恢复。'),{recycleEvidence:'cold_exhausted'});
  }
  private coldResumeWait():RuntimeRecoveryHold{
    return new RuntimeRecoveryHold('owned_subscription_waiting','还没确认后台 Codex 的这个会话已经卸载，先不恢复；消息已保留，确认后会自动恢复。');
  }
  private async closeResumeTransport(rpc:RpcClient,onClosed?:()=>void):Promise<boolean>{
    const closed=codexTransports.get(rpc)?.closed;rpc.close();
    if(!closed)return false;
    let timer:NodeJS.Timeout|undefined;
    const observed=closed.then(()=>{
      if(!this.lifetime.signal.aborted)try{onClosed?.();}catch(error){this.emit('diagnostic','记录原生连接关闭失败：'+describeError(error));}
      return true;
    });
    try{return await Promise.race([observed,new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),1500);})]);}
    finally{clearTimeout(timer);}
  }
  private async resumeOwnedCold(rpc:RpcClient,id:string,options:Omit<Parameters<typeof resumeSession>[2],'beforeResume'>&{plan:ColdResumePlan;beforeResume:()=>RuntimeRecord;onReserved?:()=>void}):ReturnType<typeof resumeSession>{
    const generation=this.controlGeneration;
    let reserved:{runtime:ManagedRuntime;attempt:1|2;connectionId:string}|undefined;
    let prepared:{record:RuntimeRecord;attempt:1|2;previous:ManagedRuntime['coldResumeUnconfirmed']}|undefined;
    let revision=0;
    const update=(attempt:NonNullable<typeof reserved>,apply:(value:ManagedRuntime)=>void)=>{
      this.requireLive();
      const {runtime}=attempt,record=runtimeFor(this.home,{id:runtime.id,endpoint:runtime.endpoint});
      const pending=record&&this.unconfirmedColdResume(record.value,id);
      if(!record||pending?.attempts!==attempt.attempt||pending.connectionId!==attempt.connectionId||record.value.pid!==runtime.pid||record.value.procStart!==runtime.procStart)
        throw new BridgeError('runtime_changed','核对恢复时后台 Codex 进程换了，暂不恢复。');
      apply(record.value);writeExistingRuntime(record);
    };
    const beforeResume=()=>{
      this.requireControl(generation);
      const record=options.beforeResume(),value=record.value;
      const previous=this.unconfirmedColdResume(value,id),attempt=this.coldResumeAttempt(value,id);
      if(this.lifetime.signal.aborted||attempt!==options.plan.attempt)throw this.coldResumeWait();
      if(!value.pid||!value.procStart)throw new BridgeError('runtime_changed','恢复前没法确认后台 Codex 是不是原来那个进程，暂不恢复。');
      prepared={record,attempt,previous};
    };
    const writeAheadResume=()=>{
      this.requireControl(generation);
      const {record,attempt,previous}=prepared!,value=record.value;
      const connectionId=codexTransports.get(rpc)?.id??randomUUID();
      value.coldResumeUnconfirmed={sessionId:id,pid:value.pid!,procStart:value.procStart!,attempts:attempt,broker:options.plan.broker,connectionId};
      writeExistingRuntime(record);reserved={runtime:value,attempt,connectionId};
      try{options.onReserved?.();}catch(error){
        update(reserved,current=>{if(previous)current.coldResumeUnconfirmed=previous;else delete current.coldResumeUnconfirmed;});
        reserved=undefined;throw error;
      }
    };
    this.coldControls.set(beforeResume,{rpc,id,tracked:true});
    try{

      const restored=await this.changingRuntime({sessionId:id,operation:'resume'},commit=>resumeSession(rpc,id,{...options,beforeResume,
        writeAheadResume:()=>{commit();writeAheadResume();},
        onResponse:()=>{revision=++this.nativeStateRevision;options.onResponse?.();},
        onResumed:async thread=>{

          if(this.deferredNative){await this.deferredNative.finished;this.requireLive();}
          if(thread.status?.type==='notLoaded')throw this.coldResumeWait();
          if(reserved&&!rpc.closed&&this.clients.get(reserved.runtime.endpoint)===rpc)this.clearEarlierInvalidation(reserved.runtime.endpoint+'|'+id,revision);
          options.onResumed?.(thread);
          this.verifyingControls.set(rpc,id);
        },
      }));
      if(reserved)update(reserved,current=>{delete current.coldResumeUnconfirmed;});
      return restored;
    }catch(error){

      if(reserved&&!this.lifetime.signal.aborted){
        const failed=reserved;
        await this.closeResumeTransport(rpc,()=>update(failed,current=>{current.coldResumeUnconfirmed!.transportClosed=true;}));
        if(failed.attempt===2)throw this.coldResumeHold();
      }
      throw error;
    }finally{this.coldControls.delete(beforeResume);this.verifyingControls.delete(rpc);}
  }
  async wake(peer:Peer,endpoint:Endpoint,signal?:AbortSignal,beforeSubmit?:()=>Promise<boolean>,message:string|(()=>string)=wakeNotice(endpoint),started?:(turnId:string)=>void):Promise<string|undefined>{
    let submitted=false;
    return deliveryStep(()=>this.submission(peer,endpoint,async permit=>{
      if(signal?.aborted)return;
      let rpc:RpcClient;
      try{rpc=await this.attachThread(peer,endpoint);}catch(error){
        if(error instanceof RuntimeRecoveryHold)throw error;
        if(isCodexIdentityError(error))throw preSubmitError(error,'turn/start','prepare');
        throw new DeliveryError('attach_failed',describeError(error));
      }
      const cause=typeof message==='function'||message===HEALTH_WAKE_NOTICE?'notice':'partner';
      permit.check();
      const origin=await this.turnOrigin?.(peer,cause);
      permit.check();
      if(signal?.aborted||beforeSubmit&&!await beforeSubmit()||signal?.aborted)return;
      permit.check();
      const result=await submitCodexMutation('turn/start',options=>{
        this.requireMember(peer.id);this.ownedRoutes.require({peer,endpoint},rpc);
        return rpc.request('turn/start',{threadId:peer.sessionId,input:[{type:'text',text:typeof message==='function'?message():message}],...origin},
          {...options,writeAhead:()=>{options.writeAhead?.();submitted=true;}});
      },permit);
      const turnId=codexStartedTurn(result,true);
      this.emit('turnOriginObserved',peer.id,turnId,cause);started?.(turnId);
      if(peer.owner!=='nxbridge'&&!this.attached.has(endpoint.address+'|'+peer.sessionId)){
        try{await this.attachThread(peer,endpoint);}catch(error){this.emit('diagnostic','唤醒已提交，后续线程订阅需要重连；正文仍等待正常取件。');}
      }
      return turnId;
    }),signal,()=>submitted);
  }
  private async completionNative(endpoint:Endpoint):Promise<void>{
    const address=endpoint.address,{pid,procStart}=endpoint.native??endpoint;
    const {runtime,local}=endpointRuntime(this.home,address);
    if(!pid||!procStart||!local||endpoint.runtimeId&&runtime?.id!==endpoint.runtimeId
      ||runtime&&(runtime.state!=='ready'||runtime.pid!==pid||runtime.procStart!==procStart))throw new DeliveryError('wake_route_unverified','父会话的原生后台代次无法核验。');
    const native=await verifyCodexNativeGeneration(runtime??{pid,procStart},this.home);
    await verifyDedicatedCodex(address,native);
  }

  async wakeSubagents(peer:Peer,endpoint:Endpoint,signal:AbortSignal|undefined,beforeSubmit:()=>Promise<boolean>,message:()=>string=()=>HEALTH_WAKE_NOTICE):Promise<string|undefined>{
    return this.submission(peer,endpoint,async permit=>{
      if(signal?.aborted||this.disabledMembers.has(peer.id)||peer.host!=='codex'||!peer.sessionId||!['root','fork'].includes(peer.kind)
        ||endpoint.peerId!==peer.id||!endpoint.active||endpoint.pendingContext||endpoint.mode!=='app-server'||endpoint.daemon)return;
      if(peer.owner==='nxbridge'&&!this.hasSubscription(peer,endpoint))return;
      try{await this.completionNative(endpoint);}catch(error){if(signal?.aborted)return;throw new DeliveryError((error as BridgeError).code??'wake_route_unverified',describeError(error));}
      permit.check();
      if(signal?.aborted||this.disabledMembers.has(peer.id))return;
      let rpc:RpcClient;
      try{rpc=await this.connect(endpoint.address);}catch(error){
        if(signal?.aborted)return;
        if(isCodexIdentityError(error))throw preSubmitError(error,'turn/start','prepare');
        throw new DeliveryError('attach_failed',describeError(error));
      }
      permit.check();
      const key=endpoint.address+'|'+peer.sessionId,revision=this.nativeStates.get(key)?.revision;
      const changed=()=>signal?.aborted||this.disabledMembers.has(peer.id)||rpc.closed||this.nativeStates.get(key)?.revision!==revision
        ||peer.owner==='nxbridge'&&(!this.ownedRoutes.permits({peer,endpoint},rpc)||this.clients.get(endpoint.address)!==rpc);
      if(changed())return;
      let thread:CodexThread;
      try{({thread}=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false},{timeout:5000}));}
      catch(error){
        if(signal?.aborted)return;
        if(String((error as BridgeError).code)!=='-32600'||describeError(error)!=='thread not loaded: '+peer.sessionId)throw error;
        if(!changed())this.emit('state',peer.sessionId,'offline',endpoint.address,endpoint);
        return;
      }
      if(thread?.id!==peer.sessionId)throw new DeliveryError('session_changed','唤醒读取返回的线程与父会话不符。');
      if(changed())return;
      if(thread.ephemeral||codexSubagent(thread))throw new DeliveryError('session_changed','唤醒读取不再是已登记的父线程。');
      if(!codexThreadIdle(thread)){this.emit('state',peer.sessionId,codexThreadState(thread),endpoint.address,endpoint);return;}
      permit.check();
      const origin=await this.turnOrigin?.(peer,'children');
      permit.check();
      if(!await beforeSubmit()||changed())return;
      permit.check();
      let result:any;
      let submitted=false;
      result=await submitCodexMutation('turn/start',options=>deliveryStep(()=>rpc.request('turn/start',{threadId:peer.sessionId,input:[{type:'text',text:message()}],...origin},{...options,writeAhead:()=>{options.writeAhead?.();submitted=true;}}),signal,()=>submitted),permit);
      return codexStartedTurn(result,true);
    });
  }
  async queueWake(peer:Peer,endpoint:Endpoint,beforeSpawn:()=>void|Promise<void>,onSpawn:()=>void,message=HEALTH_WAKE_NOTICE,completionNotice?:()=>string):Promise<void>{
    return this.submission(peer,endpoint,async permit=>{
      this.requireMember(peer.id);
      const origin=await this.turnOrigin?.(peer,'queue');
      permit.check();
      const writeAhead=()=>{permit.writeAhead();onSpawn();};
      await queueCodexWake(this.home,this.config,peer,endpoint,{clientUserMessageId:origin?.clientUserMessageId??randomUUID(),message,completionNotice,
        beforeSubmit:async()=>{permit.check();await beforeSpawn();permit.check();this.requireMember(peer.id);},
        writeAhead,
        ...(endpoint.mode==='app-server'||endpoint.daemon?{requestRemote:async(params:any,authorize:()=>Promise<void>)=>{
          const rpc=await this.connect(endpoint.address);await authorize();if(!endpoint.daemon)this.ownedRoutes.require({peer,endpoint},rpc);
          return rpc.request('thread/queue/add',params,{mutation:true,writeAhead});
        }}:{})});
    });
  }

  async queueWakeReady(peer:Peer,endpoint:Endpoint,onIdentity?:(error:BridgeError)=>void):Promise<boolean>{
    const rpc=this.clients.get(endpoint.address),key=endpoint.address+'|'+peer.sessionId,revision=this.nativeStates.get(key)?.revision;
    if(!rpc||rpc.closed||this.disabledMembers.has(peer.id)||!peer.sessionId||peer.owner==='nxbridge'&&endpoint.mode==='app-server'&&!endpoint.daemon&&!this.ownedRoutes.permits({peer,endpoint},rpc))return false;
    try{
      const {thread}=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false},{timeout:5000});
      return !rpc.closed&&!this.disabledMembers.has(peer.id)&&this.nativeStates.get(key)?.revision===revision
        &&(peer.owner!=='nxbridge'||endpoint.daemon||this.ownedRoutes.permits({peer,endpoint},rpc))
        &&thread?.id===peer.sessionId&&!thread.ephemeral&&!codexSubagent(thread)&&codexThreadIdle(thread);
    }catch(error){if(isCodexIdentityError(error))onIdentity?.(error);return false;}
  }
  async reconcile(peer:Peer,endpoint:Endpoint,options:{since?:number}={}):Promise<CodexContextReceipt[]>{
    this.requireMember(peer.id);
    const readLocalHistory=async(file:unknown)=>{
      const history=options.since===undefined?await readCodexHistory(file,peer.sessionId!,{tail:true}):await catchUpCodexHistory(file,peer.sessionId!,options.since);
      this.emit('historyCompatibility',{sessionId:peer.sessionId,address:endpoint.address,status:history.status,reason:history.reason});
      return history.receipts;
    };
    if(peer.owner==='nxbridge'&&!this.hasSubscription(peer,endpoint)){
      const {runtime,local}=endpointRuntime(this.home,endpoint.address);
      if(!local||runtime?.kind!=='owned'||runtime.peerId!==peer.id)return [];
      const file=endpoint.nativeSession?.transcriptPath??sessionFile(runtime.configHome??endpoint.configHome??'',peer.sessionId!);
      return readLocalHistory(file);
    }
    const rpc=await this.connect(endpoint.address);
    this.requireMember(peer.id);
    const thread=await readCodexThread(rpc,peer.sessionId!);
    if(localCodexEndpoint(this.home,endpoint.address))return readLocalHistory(thread.path);
    const receipts:CodexContextReceipt[]=[];
    for(const entry of (await readCodexItems(rpc,peer.sessionId!)).items){const item=entry.item??entry;receipts.push(...codexContextReceipts(item,entry.turnId??thread.turns?.at(-1)?.id));}
    return receipts;
  }
  async injectionState(peer:Peer,endpoint:Endpoint,options:CodexInjectionReadOptions={}){
    this.requireMember(peer.id);
    const rpc=codexUserWindow(peer)?await this.connect(endpoint.address):await this.attach(peer,endpoint);this.requireMember(peer.id);
    const key=endpoint.address+'|'+peer.sessionId;
    const prior=options.observeTurn&&this.nativeStates.get(key),subscription=options.observeTurn&&this.subscriptionOwners.get(key);
    const thread=await readCodexThread(rpc,peer.sessionId!,{turnIds:options.turnIds,newDelivery:options.newDelivery,observeTurn:options.observeTurn});
    if(options.newDelivery&&!codexThreadIdle(thread))
      return{thread,history:{status:'unavailable',receipts:[],calls:[]} as HistoryEvidence};
    const history:HistoryEvidence=localCodexEndpoint(this.home,endpoint.address)?await readCodexHistory(thread.path,peer.sessionId!,options):{status:'unavailable',receipts:[],calls:[],reason:'远程端点没有本机持久历史证明'};
    this.emit('historyCompatibility',{sessionId:peer.sessionId,address:endpoint.address,status:history.status,reason:history.reason});

    const confirmTurn=options.observeTurn?(mode?:'health')=>{
      if(rpc.closed||this.clients.get(endpoint.address)!==rpc||this.nativeStates.get(key)!==prior||
        this.subscriptionOwners.get(key)!==subscription||this.disabledMembers.has(peer.id))return false;

      if(mode==='health')return true;
      this.nativeStates.set(key,{state:codexThreadState(thread),turnId:thread.turns!.at(-1)!.id,revision:++this.nativeStateRevision});
      return true;
    }:undefined;
    return{thread,history,confirmTurn};
  }
  async imageState(peer:Peer,endpoint:Endpoint):Promise<{sessionId:string;model:string;providerId:string;config:unknown;runtimeId?:string;probeConfig?(cwd:string):Promise<unknown>}>{
    this.requireMember(peer.id);
    const rpc=codexUserWindow(peer)?await this.connect(endpoint.address):await this.attach(peer,endpoint);
    const {thread}=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false},{timeout:3000}) as {thread:CodexThread};
    const result=await rpc.request('config/read',{cwd:peer.cwd,includeLayers:false},{timeout:3000}) as {config?:{model?:string;model_provider?:string}};
    this.requireMember(peer.id);
    if(thread.id!==peer.sessionId)throw new BridgeError('session_changed','图片能力读取期间原生会话已改变。');
    const provider=thread.modelProvider??result.config?.model_provider??'';
    const observed=thread.model??(endpoint.modelObservation?.sessionId===peer.sessionId?endpoint.modelObservation.model:undefined);
    return{sessionId:thread.id,model:observed??result.config?.model??'',
      ...(observed&&thread.modelProvider&&provider===(result.config?.model_provider??'openai')?{probeConfig:async(cwd:string)=>{
        this.requireMember(peer.id);
        const {config}=await rpc.request('config/read',{cwd,includeLayers:false},{timeout:3000});
        this.requireMember(peer.id);
        return imageConfig(config,provider);
      }}:{}),
      providerId:provider,config:imageConfig(result.config,provider),runtimeId:endpoint.runtimeId};
  }
  async inject(peer:Peer,endpoint:Endpoint,callId:string,output:CodexFunctionOutput,authorize?:CodexInjectionGuard):Promise<void>{
    return this.submission(peer,endpoint,permit=>submitCodexMutation('thread/inject_items',async options=>{
      const rpc=await this.attachThread(peer,endpoint);
      permit.check();this.requireMember(peer.id);this.ownedRoutes.require({peer,endpoint},rpc);
      await injectCodexPickup(rpc,peer,endpoint,callId,output,options,authorize);
    },permit));
  }
  async continueInjected(peer:Peer,endpoint:Endpoint,cause:CodexTurnCause='partner',authorize?:()=>void):Promise<string>{
    return this.submission(peer,endpoint,permit=>this.continueThread(permit,peer,endpoint,cause,authorize));
  }
  private async continueThread(permit:CodexSubmission,peer:Peer,endpoint:Endpoint,cause:CodexTurnCause,authorize?:()=>void):Promise<string>{
    const result=await submitCodexMutation('turn/start',async options=>{
      this.requireMember(peer.id);
      const rpc=await this.attachThread(peer,endpoint);permit.check();this.requireMember(peer.id);
      const origin=await this.turnOrigin?.(peer,cause);permit.check();this.requireMember(peer.id);this.ownedRoutes.require({peer,endpoint},rpc);
      return rpc.request('turn/start',{threadId:peer.sessionId,input:[],...origin},authorize?{...options,beforeSend:authorize}:options);
    },permit);
    const turnId=codexStartedTurn(result);

    if(peer.owner!=='nxbridge'&&!this.attached.has(endpoint.address+'|'+peer.sessionId))try{await this.attachThread(peer,endpoint);}catch(error){this.emit('diagnostic','已让 Codex 接着做，但接收它进展的连接需要重连：'+describeError(error));}
    this.emit('turnOriginObserved',peer.id,turnId,cause);return turnId;
  }
  async ensureEndpoint(cwd=process.cwd(),peerId?:string,requesterSession?:string,sessionId?:string,configHome?:string,beforeLaunch?:(begin:()=>void)=>void|Promise<void>,affinity?:LaunchProfileAffinity,readInterruptedHistory?:ReadInterruptedHistory):Promise<string>{
    this.requireMember(peerId);
    const key=peerId??'foreground:'+normalizedHome(configHome??this.config.codexHome??codexHome()),restarting=this.restarting.get(key);if(restarting)return(await restarting).endpoint;
    if(this.config.codexEndpoint){await this.connect(this.config.codexEndpoint);return this.config.codexEndpoint;}
    const pending=this.starting.get(key);if(pending){if(peerId)return pending;await pending;return this.ensureEndpoint(cwd,peerId,requesterSession,sessionId,configHome,beforeLaunch,affinity,readInterruptedHistory);}
    const work=this.ensureEndpointInner(cwd,peerId,sessionId,configHome,requesterSession,beforeLaunch,affinity,undefined,undefined,readInterruptedHistory).finally(()=>{this.starting.delete(key);});this.starting.set(key,work);return work;
  }
  async resumeForeground(endpoint:string,configHome:string):Promise<void>{
    this.configHomes.set(endpoint,configHome);await this.connect(endpoint);await this.discoverLoaded(endpoint);
  }
  private async readChildWork(rpc:RpcClient,runtime:ManagedRuntime,peer:Peer,endpoint:Endpoint,method:CodexChildWorkMethod,id:string,reserve:()=>void,timeout=1500,recycleLease?:object):Promise<CodexChildWorkPage>{
    const beforeSend=()=>{
      const migration=this.migrationLeases.get(rpc);
      const permitted=recycleLease?this.clients.get(endpoint.address)===rpc&&this.ownedRoutes.recycleReadLease({peer,endpoint},rpc)===recycleLease:
        migration?migration.id===peer.sessionId&&migration.current():this.clients.get(endpoint.address)===rpc&&this.ownedRoutes.permits({peer,endpoint},rpc);
      if(id===peer.sessionId||rpc.closed||!permitted)
        throw new RuntimeRecoveryHold('owned_subscription_waiting','原托管主线程尚无当前原生订阅，未核验子代理工作。');
      const current=runtimeFor(this.home,{peerId:peer.id,endpoint:endpoint.address})?.value;
      if(current?.id!==runtime.id||current.pid!==runtime.pid||current.procStart!==runtime.procStart)
        throw new BridgeError('runtime_changed','核验子代理前原生进程代次已变化。');
      reserve();
    };
    this.childControls.set(beforeSend,{rpc,method,id});
    try{return await rpc.request(method,{threadId:id,limit:1},{timeout:Math.min(1500,timeout),beforeSend});}
    finally{this.childControls.delete(beforeSend);}
  }
  private async acquireMigrationRoot(rpc:RpcClient,runtime:ManagedRuntime,peer:Peer,endpoint:Endpoint,guard:(stage?:'prepare')=>void,beforeColdResume?:()=>void):Promise<SessionProfile>{
    beforeColdResume?.();
    const id=peer.sessionId!,{pid,procStart}=runtime;
    const verify=()=>{

      guard('prepare');this.requireMember(peer.id);
      const current=runtimeFor(this.home,{endpoint:endpoint.address});
      if(rpc.closed||!current||current.value.id!==runtime.id||current.value.owner!==runtime.owner||current.value.kind!==runtime.kind
        ||current.value.state!=='ready'||current.value.peerId!==peer.id||current.value.sessionId&&current.value.sessionId!==id
        ||current.value.pid!==pid||current.value.procStart!==procStart)throw new BridgeError('runtime_changed','迁移核对期间后台 Codex 进程换了或归属变了，没有执行迁移。');
      return current;
    };
    const hold=()=>this.coldResumeWait();
    const current=verify(),plan=await this.prepareColdResume(current,id);
    const file=endpoint.nativeSession?.transcriptPath??sessionFile(runtime.configHome??endpoint.configHome??'',id);
    const savedProfile=current.value.sessionVerification;
    if(savedProfile&&savedProfile.sessionId!==id)throw hold();
    const profile=savedProfile?await acceptedTakeoverProfile(savedProfile.profile,this.acceptedTakeoverPermission(peer.id)):withPersistedCodexPermission(await waitForSessionProfile(file,id,undefined,{guard:verify,allowCompressed:true}));
    let reloaded=false,acknowledged=false;
    rpc.on('notification',(message:RpcMessage)=>{
      if(message.method==='thread/started'&&message.params?.thread?.id===id||message.params?.threadId===id&&message.method==='thread/status/changed'&&message.params.status?.type!=='notLoaded')reloaded=true;
      if(acknowledged&&message.params?.threadId===id&&(['thread/closed','thread/unloaded','thread/archived','thread/deleted'].includes(message.method??'')||message.method==='thread/status/changed'&&message.params.status?.type==='notLoaded'))rpc.close();
    });
    rpc.on('threadAbsent',(absent:string)=>{if(absent===id&&acknowledged)rpc.close();});
    if(await codexThreadLoaded(rpc,id))throw hold();
    const lease=()=>{try{verify();return acknowledged&&!rpc.closed;}catch{return false;}};
    const restored=await this.resumeOwnedCold(rpc,id,{profile,file:profile.file,home:runtime.configHome??endpoint.configHome,cwd:peer.cwd,plan,
      beforeResume:()=>{
        const record=verify();if(reloaded||this.hasSubscription(peer,endpoint))throw hold();
        beforeColdResume?.();
        record.value.sessionVerification??={sessionId:id,profile};return record;
      },
      onResumed:thread=>{
        if(thread.status?.type==='notLoaded')throw hold();acknowledged=true;
        this.migrationLeases.set(rpc,{id,current:lease});
      },guard:()=>{if(!lease())throw hold();},
    });
    verify();

    return withPersistedCodexPermission(restored.profile);
  }
  hookRestartProgress(_peer:Peer,endpoint:Endpoint):unknown{
    let history:string|undefined;
    const file=endpoint.nativeSession?.transcriptPath;
    if(file)try{const info=statSync(file,{bigint:true,throwIfNoEntry:false});if(info)history=`${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;}catch{history='unavailable';}
    return[this.hookWorkRevisions.get(endpoint.address),history];
  }
  async hookRestartReadiness(peer:Peer,endpoint:Endpoint,wakeTurnId?:string){
    const runtime=runtimeFor(this.home,{endpoint:endpoint.address})?.value;
    if(!runtime)throw new BridgeError('runtime_missing','找不到这个后台 Codex 可以核对的运行记录。');
    const scope=this.verificationSubject(peer),native=endpoint.native??endpoint;
    const guard=()=>{this.requireMember(peer.id);scope.guard();if(this.handoffPaused)throw new BridgeError('handoff_retry','nxbridge 后台服务正在交接，这次没有重启后台 Codex。');};
    const exactOwnedRuntime=()=>{
      const current=runtimeFor(this.home,{endpoint:endpoint.address})?.value;
      return peer.owner==='nxbridge'&&endpoint.mode==='app-server'&&!endpoint.daemon&&endpoint.active&&
        current?.kind==='owned'&&current.state==='ready'&&current.peerId===peer.id&&(!current.sessionId||current.sessionId===peer.sessionId)&&
        current.id===runtime.id&&endpoint.runtimeId===runtime.id&&!!current.pid&&!!current.procStart&&
        current.pid===runtime.pid&&current.procStart===runtime.procStart&&native.pid===current.pid&&native.procStart===current.procStart;
    };
    const rpc=await this.connect(endpoint.address);guard();
    if(exactOwnedRuntime()&&!this.ownedRoutes.nativeHolds(endpoint.address,peer.sessionId!,rpc,runtime)){

      const absent=!await codexThreadLoaded(rpc,peer.sessionId!,performance.now()+5000);guard();
      if(this.clients.get(endpoint.address)!==rpc||!exactOwnedRuntime())throw this.coldResumeWait();
      return{ready:true,progress:[absent?'notLoaded':'loadedUnleased',this.hookRestartProgress(peer,endpoint)]};
    }
    return codexHookRestartReadiness(rpc,peer.sessionId!,{
      home:this.home,runtime,guard,wakeTurnId,signal:this.lifetime.signal,
      childControl:(rpc,method,id,beforeSend,timeout)=>this.readChildWork(rpc,runtime,peer,endpoint,method,id,beforeSend,timeout),
    });
  }
  async restart(peer:Peer,endpoint:Endpoint,authorize:(stage?:'prepare')=>void,options:CodexRestartOptions={}):Promise<CodexRestartResult>{
    const generation=this.controlGeneration,epoch=this.nativeControls.epoch;
    const guard=(stage?:'prepare')=>{this.requireLive();authorize(stage);};
    this.requireMember(peer.id);
    const {records}=await reconcileManagedRuntimeConflicts(this.home,runtime=>runtime.peerId===peer.id||runtime.endpoint===endpoint.address,{validate:()=>this.requireLive()});
    this.requireMember(peer.id);
    if(this.restarting.has(peer.id)||this.starting.has(peer.id))throw new BridgeError('restart_in_progress','目标托管运行时正在启动或重启，请稍后重试。');
    runtimeFor(this.home,{peerId:peer.id},records);
    const original=runtimeFor(this.home,{endpoint:endpoint.address},records)?.value,interrupted=options.verificationRecovery?original:undefined;
    if(options.identityMigration&&(peer.owner!=='nxbridge'||!peer.sessionId||original?.peerId!==peer.id||endpoint.daemon||!localCodexEndpoint(this.home,endpoint.address)))throw new BridgeError('unowned_runtime','无法确认这个后台 Codex 只属于 nxbridge，迁移没有停止它。');
    if(options.verificationRecovery&&(peer.owner!=='nxbridge'||!interrupted?.dedicated||interrupted.peerId!==peer.id||interrupted.sessionVerification?.sessionId!==peer.sessionId))throw new BridgeError('unowned_runtime','缺少待核验原线程的独占运行时证明，未停止任何进程。');
    const automatic=options.beforeStop!==undefined||options.lostSocketRecovery===true;
    if(automatic&&(options.identityMigration||options.verificationRecovery||peer.owner!=='nxbridge'||!peer.sessionId
      ||original?.kind!=='owned'||original.peerId!==peer.id||!original.configHome||original.sessionVerification||endpoint.daemon))
      throw new BridgeError('unowned_runtime','当前会话缺少可核验的独立运行时，未自动关闭。');
    const verificationScope=this.verificationSubject(peer);
    let revision=this.nativeStateRevision;
    let maintenanceResumeSubmitted=false,releaseRestart:(()=>void)|undefined;
    const claimStop=()=>{
      this.requireControl(generation);
      releaseRestart??=this.nativeControls.begin({memberId:peer.id,operation:'restart'},epoch);
      options.claimStop?.();
    };
    const work=(async()=>{
      let prepared:PreparedRuntimeLaunch|undefined;
      if(automatic){
        guard('prepare');
        if(options.lostSocketRecovery){
          if(!original!.pid)throw new BridgeError('codex_socket_idle_unverified','物理连接文件已丢失，缺少原生进程证据，保留原会话。');
          await timeCodexRestart('borrow_old_connection',async()=>this.borrowLostConnection(peer,endpoint,original!,await verifyCodexNativeGeneration(original!,this.home)));
        }
        prepared=await this.prepareRuntimeLaunch(peer.cwd,peer.id,peer.sessionId!,original!.configHome,options.requesterSession,original);
        if(process.platform!=='win32')persistentSocketDirectory(this.home,'ps-XXXXXX/native.sock');
        if(!prepared.authenticatedLoopback)await socketDirectory(this.home);
        guard('prepare');
      }

      const connectOld=peer.owner==='nxbridge'&&original?.kind==='owned'&&!options.identityMigration&&!options.verificationRecovery&&!options.lostSocketRecovery
        ?()=>this.attach(peer,endpoint,{prepare:()=>guard('prepare'),deadline:performance.now()+30000,onResumeSubmitted:()=>{maintenanceResumeSubmitted=true;},
          subscribeLoaded:{purpose:'maintenance',authorize:async()=>()=>guard('prepare')}}):undefined;
      return restartCodexRuntime({peer,endpoint,home:this.home,connect:address=>this.connect(address),connectOld,...(interrupted?.sessionVerification?{profile:interrupted.sessionVerification.profile}:{}),profileReadGuard:options.profileReadGuard,claimStop,signal:this.lifetime.signal,wakeTurnId:options.wakeTurnId,deliveryTurns:options.deliveryTurns,deliveryChildren:options.deliveryChildren,verifyDelivery:options.verifyDelivery,beforeCommit:options.beforeCommit,onStopSubmitted:options.onStopSubmitted,onStopped:()=>this.emit('runtimeStopped',endpoint),verifyResume:async profile=>{
        prepared??=await this.prepareRuntimeLaunch(peer.cwd,peer.id,peer.sessionId!,original?.configHome??endpoint.configHome,options.requesterSession,original);
        await verifyCodexResumePrerequisites({home:this.home,configHome:prepared.launch.configHome,launch:prepared.launch,profile});
      },...(options.identityMigration?{
        inspect:async(address:string)=>{
          const rpc=await connectAppServer(address,this.config,this.tokens.get(address),this.home,{readOnly:true,signal:this.lifetime.signal});
          this.installThreadGuard(rpc,address,id=>{const lease=this.migrationLeases.get(rpc);return lease?.id===id&&lease.current()?lease:undefined;});
          return rpc;
        },acquire:(rpc:RpcClient,runtime:ManagedRuntime)=>this.acquireMigrationRoot(rpc,runtime,peer,endpoint,guard,options.beforeColdResume),
        observeThread:(thread:CodexThread)=>{const state=threadRegistration(thread,endpoint.address)?.state;if(state)this.emit('state',thread.id,state,endpoint.address,endpoint);},
      }:{}),
        ...(options.lostSocketRecovery?{borrowLostSocket:(runtime,native)=>this.borrowLostConnection(peer,endpoint,runtime,native)}:{}),
        ...(peer.owner==='nxbridge'&&original?.peerId===peer.id&&(original.kind==='owned'||original.kind==='legacy'&&options.identityMigration)?{childControl:(rpc:RpcClient,method:CodexChildWorkMethod,id:string,beforeSend:()=>void,timeout?:number)=>this.readChildWork(rpc,original,peer,endpoint,method,id,beforeSend,timeout)}:{}),
        refreshHooks:options.refreshHooks,beforeStop:options.refreshHooks?async()=>{

          const control=await timeCodexRestart('launch_hooks_connect',()=>configClient(this.config,this.home,prepared!.launch));
          try{
            const result=await timeCodexRestart('launch_hooks',()=>control.request('hooks/list',{cwds:[peer.cwd]},{timeout:5000}));
            const trust=projectHookTrust(result.data??[],peer.cwd);
            if(trust!=='trusted')throw trust==='required'
              ?new BridgeError('trust_required','所选 Codex 的 nxbridge hooks 需要重新信任，未停止原会话。')
              :new BridgeError('hooks_unverified','无法确认所选 Codex 在本项目中已启用并信任 nxbridge hooks，未停止原会话。');
          }finally{await control.close();}
          await options.beforeStop?.();
        }:options.beforeStop,start:()=>this.ensureEndpointInner(peer.cwd,peer.id,peer.sessionId??undefined,endpoint.configHome,options.requesterSession,options.beforeLaunch,original,prepared),
        restore:(rpc,id,profile,runtime)=>this.restoreRestartTarget(rpc,id,profile,runtime,peer,verificationScope.guard,()=>{revision=this.nativeStateRevision;}),
        guard,onVerifying:(runtimeId,address)=>{verificationScope.guard();this.emit('sessionVerifying',{...verificationScope.subject,runtimeId,endpoint:address});},
        onPolicy:(policy,runtimeId,address)=>{verificationScope.guard();this.emit('sessionPolicy',{...verificationScope.subject,runtimeId,endpoint:address,policy});}});
    })();
    this.restarting.set(peer.id,work);
    let mcpCleanup:CodexRestartResult['mcpCleanup'];
    try{
      const result=await work;
      mcpCleanup=result.mcpCleanup;
      try{timeCodexRestart('adapter_post_ack',()=>{
        verificationScope.guard();
        const key=result.endpoint+'|'+peer.sessionId,rpc=this.clients.get(result.endpoint),runtime=runtimeFor(this.home,{endpoint:result.endpoint})?.value;
        if(!rpc||rpc.closed||this.invalidated.has(key))throw this.coldResumeWait();
        this.record(result.resumed.thread,result.endpoint,result.resumed,peer.id,revision);
        this.attached.add(key);
        if(rpc&&runtime)this.ownedRoutes.subscribed({peer,endpoint:{...endpoint,address:result.endpoint,epoch:result.endpoint,...runtimeGeneration(runtime),native:undefined}},rpc);
        const permission=codexPermission(result.resumed);if(permission!=='unknown')this.emit('permission',peer.sessionId,permission,result.endpoint);
      });}catch(error){throw new BridgeError('restart_incomplete','原 ID 已恢复，但宿主状态登记失败；已暂停目标自动投递。原因：'+describeError(error));}
      const runtime=runtimeFor(this.home,{endpoint:result.endpoint})?.value;
      if(runtime)this.emit('sessionVerified',{...verificationScope.subject,runtimeId:runtime.id,endpoint:result.endpoint});
      return result;
    }catch(error){
      if(maintenanceResumeSubmitted&&error instanceof Error)Object.assign(error,{restartMaintenanceResumeSubmitted:true});

      if(mcpCleanup&&error instanceof Error)Object.assign(error,{mcpCleanup});
      if(error instanceof RuntimeRecoveryHold&&error.code==='owned_subscription_idle')throw error;
      const runtime=runtimeFor(this.home,{peerId:peer.id})?.value;
      if(runtime?.sessionVerification)this.emit('sessionVerificationFailed',{...verificationScope.subject,runtimeId:runtime.id,endpoint:runtime.endpoint,error:{code:error instanceof BridgeError?error.code:'policy_verification_failed',message:describeError(error),pauseDetail:(error as Partial<CodexServiceTierError>|null)?.pauseDetail}});
      throw error;
    }finally{this.restarting.delete(peer.id);releaseRestart?.();}
  }
  private async restoreRestartTarget(rpc:RpcClient,id:string,profile:SessionProfile,runtime:ManagedRuntime,peer:Peer,verificationGuard:()=>void,onResponse?:()=>void):ReturnType<typeof resumeSession>{
    const key=runtime.endpoint+'|'+id,revision=this.nativeStateRevision;
    const custody=()=>{
      this.requireMember(peer.id);
      verificationGuard();
      const current=runtimeFor(this.home,{id:runtime.id,endpoint:runtime.endpoint});
      if(!current||this.clients.get(runtime.endpoint)!==rpc||rpc.closed||current.value.peerId!==peer.id||current.value.pid!==runtime.pid||current.value.procStart!==runtime.procStart)
        throw new BridgeError('runtime_changed','恢复前发现新的后台 Codex 归属变了，暂不恢复。');
      return current;
    };
    const plan=await this.prepareColdResume(custody(),id);
    if(await codexThreadLoaded(rpc,id))throw this.coldResumeWait();
    return this.resumeOwnedCold(rpc,id,{profile,cwd:peer.cwd,home:runtime.configHome,plan,onResponse,beforeResume:()=>{
      const current=custody(),nativeState=this.nativeStates.get(key);
      if(nativeState&&nativeState.revision>revision&&nativeState.state!=='offline')throw this.coldResumeWait();
      return current;
    },onReserved:()=>{this.invalidated.delete(key);},guard:()=>{custody();if(this.invalidated.has(key))throw this.coldResumeWait();}});
  }
  inspectRecycleOld(old:CodexRecycleGeneration){return inspectCodexRecycleOld(this.home,old);}
  inspectRecycleLaunch(peer:Pick<Peer,'id'|'sessionId'>,intent:{runtimeId:string},expected?:CodexRecycleGeneration){
    return inspectCodexRecycleLaunch(this.home,peer,intent,expected);
  }

  finalizeRecycle(peerId:string,sessionId:string,fresh:CodexRecycleGeneration,sourceId:string):void{
    this.requireLive();
    const runtime=runtimeFor(this.home,{id:fresh.runtimeId,endpoint:fresh.endpoint})?.value;
    if(runtime?.kind!=='owned'||runtime.peerId!==peerId||runtime.sessionId!==sessionId||runtime.pid!==fresh.pid||runtime.procStart!==fresh.procStart||runtime.bootId!==fresh.bootId
      ||runtime.sessionVerification?.sessionId!==sessionId||runtime.sessionVerification.restartSourceId!==sourceId)return;
    completeRestartProfile(this.home,runtime);delete runtime.sessionVerification;
    if(runtime.state==='starting')runtime.state='ready';
    saveManagedRuntime(this.home,runtime);
  }

  private recycleQueueProbe(route:OwnedCodexRoute){
    const {peer,endpoint}=route;
    const scope=this.verificationSubject(peer);
    const receipt=()=>{
      const rpc=this.clients.get(endpoint.address);
      return rpc&&this.ownedRoutes.recycleReadLease(route,rpc);
    };
    const rpc=this.clients.get(endpoint.address),lease=receipt();
    const guard=()=>{
      this.requireMember(peer.id);scope.guard();
      if(receipt()!==lease)throw new BridgeError('codex_recycle_work_changed','核验期间原会话的订阅发生变化，已保留原会话。');
    };
    const probeWork=async(inspector:RpcClient,id:string,runtime:ManagedRuntime,checkRead:()=>void):ReturnType<typeof probeCodexRecycleQueue>=>{
      const authorize=()=>{checkRead();guard();};

      try{
        if(!rpc||!lease){authorize();return 'unknown';}
        return await probeCodexRecycleQueue(inspector,rpc,id,{
          home:this.home,runtime,signal:this.lifetime.signal,guard:authorize,
          childControl:(connection,method,child,reserve,timeout)=>this.readChildWork(connection,runtime,peer,endpoint,method,child,reserve,timeout,lease),
        });
      }catch(error){
        if(error instanceof BridgeError&&error.code==='codex_recycle_work_changed')return 'changed';
        throw error;
      }
    };
    return {probeWork,guard};
  }

  recycleHost(peer:Peer,endpoint:Endpoint,requesterSession?:string):RecycleHostPorts&{admission:(fresh:CodexRecycleGeneration)=>RecycleAdmission;prepareUnsubscribed:(fresh:CodexRecycleGeneration,source:CodexRecycleProfileRef)=>Promise<RecycleHandback>;subscribe:(route:OwnedCodexRoute,receipt:RecycleAdmission)=>void}{
    const id=peer.sessionId!,home=this.home;
    const queue=this.recycleQueueProbe({peer,endpoint});
    let observed:RecycleObservation|undefined,prepared:PreparedRuntimeLaunch|undefined,planned:string|undefined,receipt:RecycleAdmission|undefined;
    const exactLaunch=async(source:RecycleLaunchProof)=>{
      const candidate=await this.prepareRuntimeLaunch(peer.cwd,peer.id,id,source.configHome,requesterSession,source);
      const {launch}=candidate,environmentProfile=launchEnvironmentProfile(launch);
      if(!sameRecycleProfile(source,{profileId:environmentProfile?.id,profileSource:launchProfileSource(environmentProfile),profileSourceDecision:launch.profileSourceDecision},id)||!sameRecycleLaunch(source,{configHome:launch.configHome,configHomeExplicit:launch.configHomeExplicit,executable:launch.executable.command,
        method:launch.method,commandKey:codexLaunchCommandKey(launch)}))
        throw new BridgeError('launch_provenance_missing','原后台的安装入口或启动配置已经改变，未回收。');
      const version=launch.version&&hostVersion(launch.version);
      if(!compatibleRecycleVersion(source.version,version))
        throw new BridgeError('profile_version_unsupported','原后台版本不支持精确接续，或替代入口版本过低，未回收。');
      launch.version=version;return candidate;
    };
    const getNew=(fresh:CodexRecycleGeneration)=>{
      this.requireLive();
      const record=runtimeFor(home,{id:fresh.runtimeId,endpoint:fresh.endpoint});
      if(!record||record.value.kind!=='owned'||record.value.peerId!==peer.id||record.value.sessionId!==id||!record.value.pid||!record.value.procStart
        ||!sameCodexRecycleGeneration(codexRecycleRuntimeGeneration(record.value),fresh))
        throw new BridgeError('runtime_changed','替代后台的归属或代次已改变。');
      return record.value;
    };
    return {
      observe:async(trigger,{guard,hasHeldInput})=>{
        const inspection=await collectCodexRecycleEvidence({home,peer,endpoint,trigger,hasHeldInput,
          connect:address=>connectAppServer(address,this.config,this.tokens.get(address),home,{readOnly:true,signal:this.lifetime.signal}),
          probeWork:(rpc,id,runtime)=>queue.probeWork(rpc,id,runtime,guard),
          preflight:async(runtime,_profile,_args,rpc)=>{
            const version=codexServerVersion(rpc);
            if(!version||hostVersion(runtime.version??'')!==version)throw new BridgeError('profile_version_unsupported','原驻留后台与记录的安装版本不符。');
            prepared=await exactLaunch({configHome:runtime.configHome!,configHomeExplicit:runtime.configHomeExplicit,configHomeKey:runtime.configHomeKey,executable:runtime.executable!,method:runtime.launchMethod!,
              version,profileId:runtime.profileId,profileSource:runtime.profileSource,commandKey:runtime.launchCommandKey});
          }});
        if(inspection.runtime)observed=inspection;
        return inspection.evidence;
      },
      persistProfile:proof=>{
        this.requireLive();
        if(!observed||observed.evidence.profile.settingsKey!==proof.profile.settingsKey)throw new BridgeError('restart_profile_changed','原设置证据已经改变。');
        persistCodexRecycleProfile(home,observed);
      },
      inspectOld:old=>this.inspectRecycleOld(old),
      stop:(old,deadline,_guard,markSignal,force)=>this.changingRuntime({memberId:peer.id,operation:'stop'},commit=>
        stopCodexRecycleOld(home,old,deadline,()=>{queue.guard();commit();markSignal();},force,observed?.recheckGroups)),
      retireOld:async(old,guard,work,drainUntil)=>{
        this.requireLive();guard();
        this.clients.get(old.endpoint)?.close();
        this.reportSocketCleanup(await this.changingRuntime({memberId:peer.id,operation:'stop'},commit=>
          retireCodexRecycleOld(home,old,()=>{this.requireLive();guard();},work,drainUntil,commit)));
      },
      prepareLaunch:async source=>{
        if(!source.launch)throw new BridgeError('launch_provenance_missing','原启动记录不完整，未启动替代后台。');
        prepared=await exactLaunch(source.launch);
        planned=randomUUID();return {runtimeId:planned};
      },
      launch:async(intent,guard,source)=>{
        guard();
        if(!prepared||planned!==intent.runtimeId){
          if(!source.launch)throw new BridgeError('launch_provenance_missing','原启动记录不完整，未启动替代后台。');
          prepared=await exactLaunch(source.launch);guard();
        }
        prepared.launch.env.NXBRIDGE_OWNED_LAUNCH='codex:'+intent.runtimeId;
        await this.ensureEndpointInner(peer.cwd,peer.id,id,prepared.launch.configHome,requesterSession,()=>guard(),undefined,prepared,guard);
      },
      inspectLaunch:async(intent,expected)=>{
        if(expected)return inspectCodexRecycleLaunch(home,peer,intent,expected);
        const record=runtimeFor(home,{id:intent.runtimeId});
        if(record?.value.state==='starting'&&record.value.peerId===peer.id&&record.value.sessionId===id&&record.value.sessionVerification?.sessionId===id){
          const original=record.value;
          const candidate=ownedProcesses(home).records.filter(owner=>owner.proof.launchId===intent.runtimeId&&owner.peerId===peer.id&&owner.role==='codex-runtime'&&!owner.releasedToUser);
          if(candidate.length===1){
            const native=await this.declareRuntimeNative(original,candidate[0]).catch(()=>undefined);
            if(native){await verifyDedicatedCodex(original.endpoint,native);this.requireLive();original.dedicated=true;saveManagedRuntime(home,original);}
          }
        }
        return inspectCodexRecycleLaunch(home,peer,intent);
      },
      verify:async(fresh,source,options)=>{
        const runtime=getNew(fresh),profile=runtime.sessionVerification?.profile;
        if(!profile||runtime.sessionVerification?.restartSourceId!==source.sourceId)throw new BridgeError('restart_profile_unverified','未取得替代后台的原设置记录。');
        const key=fresh.endpoint+'|'+id;
        this.verifying.add(key);
        let rpc:RpcClient|undefined,verified=false;
        try{
          let ack:any,revision=0;
          const prior=this.recycleAcks.get(fresh.runtimeId);
          if(options.resumeSubmitted){
            if(!prior||prior.rpc.closed||this.clients.get(fresh.endpoint)!==prior.rpc)
              throw new BridgeError('codex_recycle_ack_missing','无法证明此前恢复回执仍持有当前订阅，已保留替代后台。');
            ({rpc,ack,revision}=prior);
          }else{
            rpc=await this.connect(fresh.endpoint);options.guard();
            if(await codexThreadLoaded(rpc,id))throw new BridgeError('codex_recycle_verify_unknown','替代后台意外加载原会话，未重复提交恢复。');
            const args=planExactCodexRecycle(profile,peer.cwd),connection=rpc;
            const beforeSend=()=>{options.guard();getNew(fresh);};
            this.coldControls.set(beforeSend,{rpc,id});
            ack=await timeCodexRestart('native_resume',()=>connection.request('thread/resume',args,{mutation:true,timeout:30000,beforeSend,writeAhead:()=>{this.invalidated.delete(key);options.markSubmitted();},onResponse:()=>{revision=++this.nativeStateRevision;}}));
            this.recycleAcks.set(fresh.runtimeId,{rpc:connection,ack,revision});
          }
          if(ack.thread?.id===id&&ack.thread.status?.type!=='notLoaded'&&!rpc.closed&&this.clients.get(fresh.endpoint)===rpc)this.clearEarlierInvalidation(key,revision);
          const guard=()=>{
            options.guard();getNew(fresh);
            if(rpc!.closed||this.clients.get(fresh.endpoint)!==rpc||this.invalidated.has(key))
              throw new BridgeError('runtime_changed','替代后台的首次恢复连接已经失效。');
          };
          guard();this.verifyingControls.set(rpc,id);
          try{await materializeCodexResumeSettings(rpc,profile,ack,peer.cwd,guard);}
          finally{this.verifyingControls.delete(rpc);}
          const {policy}=await verifyCodexResumeAck(profile,ack,{cwd:peer.cwd,guard:options.guard,requireFreshSettings:true});
          const input=threadRegistration(ack.thread,fresh.endpoint,ack);
          if(!input)throw new BridgeError('session_changed','未核验替代后台中的原根会话。');
          const history=options.uncertainSince===undefined?undefined:await catchUpCodexHistory(profile.file,id,options.uncertainSince);
          options.guard();getNew(fresh);
          input.endpoint={...input.endpoint,configHome:runtime.configHome,configHomeExplicit:runtime.configHomeExplicit,...runtimeGeneration(runtime)};
          receipt={input,rpc,runtime,policy,receipts:history?.receipts??[],revision};verified=true;
        }finally{
          this.verifying.delete(key);
          if(!verified&&rpc&&!this.recycleAcks.has(fresh.runtimeId))await this.closeResumeTransport(rpc);
        }
      },
      admission:fresh=>{
        if(!receipt||receipt.rpc.closed||receipt.runtime.id!==fresh.runtimeId||this.clients.get(fresh.endpoint)!==receipt.rpc||this.invalidated.has(fresh.endpoint+'|'+id))
          throw new BridgeError('codex_recycle_verify_unknown','原生已核验连接在接入前关闭，恢复继续保留。');
        getNew(fresh);
        const latest=this.nativeStates.get(fresh.endpoint+'|'+id);
        if(latest&&latest.revision>receipt.revision)receipt.input.state=latest.state;
        return receipt;
      },
      prepareUnsubscribed:async(fresh,source)=>{
        const runtime=getNew(fresh),launch=source.launch,proof=runtime.sessionVerification;
        const observed=await inspectCodexRecycleLaunch(home,peer,{runtimeId:fresh.runtimeId});
        if(observed.kind!=='matched'||!sameCodexRecycleGeneration(observed.fresh,fresh)
          ||!launch||!proof||proof.sessionId!==id||proof.restartSourceId!==source.sourceId
          ||runtime.profileSource&&!sameRecycleProfile(launch,runtime,id)
          ||!sameRecycleLaunch(launch,{configHome:runtime.configHome,configHomeExplicit:runtime.configHomeExplicit,executable:runtime.executable,method:runtime.launchMethod,commandKey:runtime.launchCommandKey})
          ||!compatibleRecycleVersion(launch.version,hostVersion(runtime.version??'')))
          throw new BridgeError('codex_recycle_verify_unknown','无法核验替代后台的原生归属或原启动设置，已保留进程。');
        await verifyRestartProfileCurrent(proof.profile,{exact:true,guard:()=>{getNew(fresh);}});
        return {host:'codex',sessionId:id,cwd:peer.cwd,name:peer.name,kind:peer.kind,state:'offline',runtime,endpoint:{mode:'app-server',
          address:fresh.endpoint,epoch:fresh.runtimeId,...runtimeGeneration(runtime),configHome:runtime.configHome,configHomeExplicit:runtime.configHomeExplicit}};
      },
      subscribe:(route,admitted)=>{
        this.requireLive();
        this.ownedRoutes.subscribed(route,admitted.rpc);
        this.recycleAcks.delete(admitted.runtime.id);
        const key=route.endpoint.address+'|'+id,latest=this.nativeStates.get(key);
        this.nativeStates.set(key,latest&&latest.revision>admitted.revision?latest:{state:admitted.input.state??'unknown',revision:admitted.revision});
        this.attached.add(key);
      },
    };
  }
  private async declareRuntimeNative(saved:ManagedRuntime,wrapper?:OwnedProcessRecord){
    if(!wrapper){
      const records=ownedProcesses(this.home).records.filter(value=>value.proof.launchId===saved.id||saved.kind==='legacy'&&value.proof.launchId===saved.endpoint);
      const containers=records.filter(value=>value.windowsJob||value.posixGroup);
      if(containers.length>1)throw new BridgeError('process_launch_unverified','同次启动有多个容器，未声明原生宿主。');
      wrapper=containers[0]??records.find(value=>value.identity.pid===saved.wrapperPid&&value.identity.startedAt===saved.wrapperProcStart);
    }
    const expected=saved.pid&&saved.procStart?{pid:saved.pid,startedAt:saved.procStart,generationFormat:saved.generationFormat}:wrapper?.native;
    const native=expected?await verifyCodexNativeGeneration({...saved,pid:expected.pid,procStart:expected.startedAt},this.home):wrapper?await nativeDescendant(wrapper.identity.pid,'codex',saved.createdAt,saved.endpoint,wrapper):undefined;
    if(!native)return;
    const key=saved.id+':'+native.pid+':'+native.startedAt;
    if(wrapper&&!this.declaredNatives.has(key)){
      const holder=wrapper;
      await this.changingRuntime({memberId:saved.peerId,operation:'launch'},commit=>{commit();return declareOwnedNative(holder,native);});
      this.declaredNatives.add(key);
    }
    this.requireLive();
    if(saved.pid!==native.pid||saved.procStart!==native.startedAt||saved.generationFormat!==generationFormat){saved.generationFormat=generationFormat;saved.pid=native.pid;saved.procStart=native.startedAt;if(saved.kind==='owned')saveManagedRuntime(this.home,saved);}
    return native;
  }
  private async prepareRuntimeLaunch(cwd:string,peerId?:string,sessionId?:string,configHome?:string,requesterSession?:string,affinity?:LaunchProfileAffinity):Promise<PreparedRuntimeLaunch>{
    if(configHome)requireCodexHome(configHome,affinity?.configHomeKey);
    const archived=peerId&&sessionId&&affinity?.configHomeExplicit===undefined?pendingCodexRestartLogin(this.home,peerId,sessionId):undefined;
    if(archived&&configHome&&!sameDirectory(configHome,archived.configHome))
      throw new BridgeError('original_home_changed','重启档案与原会话的配置目录不一致，未启动替代后台。');
    const selection=await timeCodexRestart('launch_selection',()=>selectSessionLaunch('codex',this.config,{home:this.home,cwd,sessionId,requesterSession,
      configHome:archived?.configHome??configHome,configHomeExplicit:archived?.configHomeExplicit??affinity?.configHomeExplicit,
      executable:affinity?.executable,profileId:affinity?.profileId,profileSource:affinity?.profileSource}));
    const launch=await timeCodexRestart('launch_preconditions',()=>prepareOwnedLaunch(selection));
    if(peerId&&sessionId&&await timeCodexRestart('launch_history_lookup',()=>restoreState({host:'codex',sessionId,owner:'nxbridge'} as Peer,launch.configHome))==='gone')throw new BridgeError('session_not_found','原配置目录中没有该 Codex 会话，请先恢复原会话文件或在原生窗口恢复。');
    const capabilities=await timeCodexRestart('launch_dedicated_capability',()=>requireDedicatedCodex(launch)),authenticatedLoopback=['linux','win32'].includes(process.platform)&&capabilities.authenticatedWebsocket;
    if(peerId&&sessionId)await timeCodexRestart('launch_restore_capability',()=>requireRestoreBootstrap(launch));
    return{launch,authenticatedLoopback};
  }
  private async ensureEndpointInner(cwd=process.cwd(),peerId?:string,sessionId?:string,configHome?:string,requesterSession?:string,beforeLaunch?:(begin:()=>void)=>void|Promise<void>,affinity?:LaunchProfileAffinity,prepared?:PreparedRuntimeLaunch,recycleGuard?:()=>void,readInterruptedHistory?:ReadInterruptedHistory):Promise<string>{
    this.requireMember(peerId);
    const inScope=(runtime:ManagedRuntime)=>peerId?runtime.peerId===peerId:!runtime.peerId&&(!configHome||!!runtime.configHome&&sameDirectory(runtime.configHome,configHome));
    const reconciled=await reconcileManagedRuntimeConflicts(this.home,inScope,{probeAll:true,validate:()=>this.requireLive()}),{states}=reconciled;
    this.requireLive();
    let records=reconciled.records;
    for(const {value} of records){
      const client=this.clients.get(value.endpoint);
      if(client&&states.get(value.id)==='dead'&&!this.hasEndpointSibling(value))client.close();
    }
    if(!peerId){
      for(const record of records.filter(r=>r.value.state==='failed'&&r.value.threadUnloadDelaySecs!==0))if(states.get(record.value.id)!=='dead')throw new BridgeError('runtime_launch_unconfirmed','旧后台的启动尚未核验结束，保留启动预约，不再创建第二个进程。');

      const loaded:RuntimeRecord[]=[];
      if(sessionId&&/^[a-f0-9-]{36}$/i.test(sessionId))for(const record of records.filter(r=>r.value.state!=='failed'&&r.value.threadUnloadDelaySecs!==0)){
        if(states.get(record.value.id)==='dead')continue;
        try{
          await this.declareRuntimeNative(record.value);
          const rpc=await this.connect(record.value.endpoint);
          if(await codexThreadLoaded(rpc,sessionId))loaded.push(record);
        }catch(error){this.emit('diagnostic','旧后台的会话归属尚未确认，新窗口改用当前后台：'+describeError(error));}
      }
      records=loaded.length?loaded:records.filter(r=>r.value.threadUnloadDelaySecs===0);
    }
    const usable=records.filter(r=>states.get(r.value.id)!=='dead');
    if(usable.length>1)throw new BridgeError('runtime_ambiguous','成员有多个尚未核验结束的运行时，未重复启动。');
    records.sort((a,b)=>b.value.createdAt-a.value.createdAt);
    const previous=usable[0]??records[0];
    const proved=records.find(({value})=>provedManagedSessionLaunch(peerId,sessionId,value));
    if(peerId&&!sessionId&&records.some(({value})=>value.unregisteredCreation))
      throw new RuntimeRecoveryHold('session_unverified','原生创建请求仍待核验，保留原预约。');
    if(previous){
      const saved=previous.value;
      if(saved.failureCode==='bootstrap_required')requireBackgroundRetry(this.home);
      if(saved.configHome)this.configHomes.set(saved.endpoint,saved.configHome);
      const state=states.get(saved.id)!;
      if(state==='dead'){
        if(await managedRuntimeState(this.home,saved)==='dead'){
          if(!this.hasEndpointSibling(saved))this.reportSocketCleanup(await this.changingRuntime({memberId:saved.peerId,operation:'stop'},commit=>{commit();return removeOwnedSocket(this.home,saved.endpoint);}));
          this.requireLive();

          if(previous!==proved&&!saved.launchReady&&!pendingManagedRuntimeEvidence(saved))removeManagedRuntime(previous);
        }
      }
      else{
        if(prepared)throw new BridgeError('runtime_ambiguous','原会话已有另一个存活或尚未核验的运行时，未重复恢复。');
        if(sessionId&&saved.sessionId&&saved.sessionId!==sessionId)throw new RuntimeRecoveryHold('session_unverified','仍未退出的后台登记了其他会话，保留原会话和启动记录。');
        const failed=saved.state==='failed';
        try{

          const native=await this.declareRuntimeNative(saved);
          if(failed&&saved.authenticatedLoopback){
            if(!native)throw new BridgeError('runtime_endpoint_unverified','原后台尚无可核验的原生代次，未恢复凭证。');
            await verifyDedicatedCodex(saved.endpoint,native);this.requireMember(peerId);
            saved.state='starting';saved.dedicated=true;saveManagedRuntime(this.home,saved);
          }
          const connected=await this.connect(saved.endpoint);
          if(native)this.bindPoolGeneration(connected,saved);
          this.requireLive();
          if(saved.state!=='ready'){saved.state='ready';delete saved.error;delete saved.failureCode;if(saved.kind==='owned')saveManagedRuntime(this.home,saved);}
          return saved.endpoint;
        }catch(error){
          this.requireLive();
          const containers=ownedProcesses(this.home).records.filter(record=>(record.windowsJob||record.posixGroup)&&(record.proof.launchId===saved.id||saved.kind==='legacy'&&record.proof.launchId===saved.endpoint));
          const undeclared=containers.length===1?containers[0]:undefined;
          if(!saved.pid&&!saved.procStart&&undeclared?.posixGroup&&!undeclared.native&&undeclared.parent&&await ownedProcessState(undeclared.parent)==='dead'){

            if(pendingManagedRuntimeEvidence(saved)||this.hasEndpointSibling(saved))throw error;
            await this.changingRuntime({memberId:saved.peerId,operation:'stop'},async commit=>{
              commit();await releaseOwnedProcess(undeclared);
              removeManagedRuntime(previous);this.reportSocketCleanup(await removeOwnedSocket(this.home,saved.endpoint));
            });
          }else{
            if(failed&&saved.state==='starting'){saved.state='failed';saved.error=describeError(error);saveManagedRuntime(this.home,saved);}
            throw new BridgeError('runtime_launch_unconfirmed',`原运行时${state==='alive'?'仍存活但连接失败':'进程代次尚无法核验且连接失败'}，保留启动预约，不再创建第二个进程。原因：${describeError(error)}`);
          }
        }
      }
    }
    const prior=proved?.value??previous?.value;
    const proof=managedSessionLaunchAffinity(peerId,sessionId,prior,affinity);
    if(proved?.value.configHome&&configHome&&!sameDirectory(proved.value.configHome,configHome))
      throw new BridgeError('original_home_changed','托管记录与原会话的配置目录不一致，未启动替代后台。');
    const fallbackHome=prior&&prior.sessionId===sessionId&&(prior.launchReady||prior.state==='ready')?prior.configHome:undefined;
    const {launch,authenticatedLoopback}=prepared??await this.prepareRuntimeLaunch(cwd,peerId,sessionId,proved?.value.configHome??configHome??fallbackHome,requesterSession,proof);
    this.requireMember(peerId);
    const diagnostic=launchDiagnostics(launch);
    for(const note of launch.notes)this.emit('diagnostic',diagnostic.text(note));

    const runtimeId=launch.env.NXBRIDGE_OWNED_LAUNCH!.slice('codex:'.length),endpoint=authenticatedLoopback?await new Promise<string>((resolve,reject)=>{const server=net.createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const port=(server.address() as net.AddressInfo).port;server.close(error=>error?reject(error):resolve('ws://127.0.0.1:'+port));});}):'unix://'+path.join(await socketDirectory(this.home),'cx-'+createHash('sha256').update(runtimeId).digest('hex').slice(0,16)+'.sock');
    const sessionVerification=peerId&&sessionId?await timeCodexRestart('pending_restart_verification',()=>pendingRestartVerification(this.home,peerId,sessionId,launch.configHome,this.acceptedTakeoverPermission(peerId),{configHomeExplicit:launch.configHomeExplicit,readCurrent:readInterruptedHistory})):undefined;
    if(sessionVerification)verifyCodexResumeIdentity({configHome:launch.configHome,launch,profile:sessionVerification.profile});
    const posixLaunchOwner=process.platform==='win32'?undefined:await processIdentity(process.pid).then(({pid,startedAt})=>({pid,startedAt,generationFormat}));
    return this.changingRuntime({memberId:peerId,operation:'launch'},async commit=>{
      await timeCodexRestart('before_launch',()=>beforeLaunch?.(commit));
      this.requireLive();

      const checked=new Map(reconciled.records.map(({value})=>[value.id,JSON.stringify(value)]));
      if(managedRuntimes(this.home).some(({value})=>inScope(value)&&(!value.nativeExited&&(peerId||value.threadUnloadDelaySecs===0)||checked.get(value.id)!==JSON.stringify(value))))
        throw new BridgeError('runtime_changed','启动预检期间出现新的或有变化的运行时，未重复启动。');

      if(peerId&&sessionId&&proof.configHomeKey&&!directoryAvailable(launch.configHome))
        throw new BridgeError('original_home_changed','原 Codex 配置目录已不可用，请恢复原目录后重试。');
      requireCodexHome(launch.configHome,proof.configHomeKey);
      const environmentProfile=launchEnvironmentProfile(launch);

      const recorded=launch.profile?.version,version=launch.version??(recorded&&hostVersion(recorded)?recorded:undefined);
      const saved:ManagedRuntime={id:runtimeId,...(peerId?{peerId}:{}),owner:managedMarker(this.home),kind:'owned',state:'starting',endpoint,
        configHome:launch.configHome,configHomeExplicit:launch.configHomeExplicit,configHomeKey:proof.configHomeKey,launchMethod:launch.method,createdAt:Date.now(),bootstrapRevision:backgroundState(this.home)?.revision,
        executable:launch.executable.command,launchCommandKey:codexLaunchCommandKey(launch),version:version&&diagnostic.text(version),
        profileId:environmentProfile?.id,profileSource:launchProfileSource(environmentProfile),profileSourceDecision:launch.profileSourceDecision,
        launchEnvironment:preparedLaunchEnvironment(launch.env),sessionId,threadUnloadDelaySecs:0,...(posixLaunchOwner?{posixLaunchOwner}:{}),
        ...(authenticatedLoopback?{authenticatedLoopback:true}:{}),...(sessionVerification?{sessionVerification}:{})};
    commit();timeCodexRestart('reserve_runtime',()=>saveManagedRuntime(this.home,saved));traceCodexRestartReplacement(runtimeId);
    const logfile=path.join(this.home,'run','codex-'+runtimeId+'.log');
    let failure:unknown,spawnAttempted=false,wrapper:OwnedProcessRecord|undefined,child:ReturnType<typeof spawnSelectedHost>|undefined;
    try{

    const nativeArgs=codexRuntimeArguments(launch,saved,authenticatedLoopback?createRuntimeToken(this.home,saved):undefined);
    await timeCodexRestart('prepare_process_registry',()=>prepareProcessRegistry(this.home));
    this.requireMember(peerId);
    recycleGuard?.();
    launch.env.RUST_LOG??='error';
    if(process.platform==='win32'){
      spawnAttempted=true;
      wrapper=await timeCodexRestart('spawn_process',()=>launchIndependentWindows({home:this.home,executable:launch.executable.command,args:nativeArgs,cwd:launch.cwd,env:launch.env,logfile,role:'codex-runtime',launchId:runtimeId,configHome:launch.configHome,...(peerId?{peerId}:{})}));
    }else{
      const fd=openSync(logfile,'a',0o600);
      try{child=timeCodexRestart('spawn_process',()=>spawnPosixSupervisor(launch.executable.command,nativeArgs,{cwd:launch.cwd,env:launch.env,stdio:['ignore',fd,fd],waitForNative:true,home:this.home,startGated:true}));spawnAttempted=true;}
      finally{closeSync(fd);}
      child.on('error',error=>{failure=error;});child.unref();
      wrapper=await timeCodexRestart('spawn_ownership',()=>rememberOwnedChild(this.home,child!,'codex-runtime',{configHome:launch.configHome,posixGroup:true,...(peerId?{peerId}:{})},runtimeId));
    }
    if(!wrapper)throw new BridgeError('runtime_launch_unconfirmed','未核验启动包装器身份，保留预约。');

    saved.wrapperPid=wrapper.identity.pid;saved.wrapperProcStart=wrapper.identity.startedAt;saved.wrapperGenerationFormat=wrapper.identity.generationFormat;delete saved.posixLaunchOwner;saveManagedRuntime(this.home,saved);
    if(child){this.requireMember(peerId);recycleGuard?.();await startPosixNative(child);}
    for(let i=0;i<60;i++){
      if(failure)throw failure;await delay(200);
      try{

        const declare=()=>timeCodexRestart('native_declare_generation',()=>this.declareRuntimeNative(saved,wrapper));
        let identity=authenticatedLoopback||process.platform==='darwin'&&peerId?await declare():undefined;
        const connected=await this.connect(endpoint);identity??=await declare();
        if(!identity)throw new BridgeError('launch_owner_unverified','未确认本次启动的原生宿主。');
        this.bindPoolGeneration(connected,saved);
        let dedicated=false;try{await verifyDedicatedCodex(endpoint,identity);dedicated=true;}catch(error){this.emit('diagnostic','后台已连接，但独占性尚无法核验；仅允许非破坏性恢复：'+describeError(error));}
        const detectedHome=this.observedConfigHomes.get(connected)??this.configHomes.get(endpoint);
        if(detectedHome&&!sameDirectory(detectedHome,launch.configHome)){
          if(sessionId||launch.configHomeExplicit||launch.profile)
            throw new BridgeError('original_home_changed','Codex 实际使用了不同的配置目录，未加载会话。');
          launch.configHome=detectedHome;delete launch.configHomeExplicit;delete saved.configHomeExplicit;
        }
        if(saved.configHomeKey)requireCodexHome(launch.configHome,saved.configHomeKey);
        else saved.configHomeKey=directoryKey(launch.configHome);
        this.configHomes.set(endpoint,launch.configHome);
        traceCodexRestartReplacement(runtimeId,identity.pid,identity.startedAt);
        Object.assign(saved,{state:'ready',pid:identity.pid,procStart:identity.startedAt,generationFormat,configHome:launch.configHome,dedicated,version:saved.version??codexServerVersion(connected)});saveManagedRuntime(this.home,saved);recordHostLaunch(this.home,'codex-app-server',launch,identity.pid);
        if(dedicated)this.initialWriters.set(connected,runtimeId);

        if(peerId&&sessionId&&!recycleGuard)this.emit('managedLaunchReady',{peerId,sessionId,runtimeId});
        if(proved&&states.get(proved.value.id)==='dead'&&!pendingManagedRuntimeEvidence(proved.value))try{
          if(await managedRuntimeState(this.home,proved.value)==='dead'){
            if(!this.hasEndpointSibling(proved.value))this.reportSocketCleanup(await removeOwnedSocket(this.home,proved.value.endpoint));removeManagedRuntime(proved);
          }
        }catch(error){this.emit('diagnostic','旧后台启动记录暂未清理：'+describeError(error));}
        return endpoint;
      }catch(error){
        if(error instanceof BridgeError&&['process_launch_unverified','shared_backend','original_home_changed'].includes(error.code))throw error;
        const nativeExit=child?posixSupervisorExit(child):undefined;
        failure=child&&(child.exitCode!==null||child.signalCode!==null||nativeExit&&(nativeExit.code!==0||nativeExit.signal!==null))?error:undefined;
      }
    }
    throw new BridgeError('app_server_start_failed','App Server 启动超时，检查 '+logfile+'。');
    }catch(error){
      this.clients.get(endpoint)?.close();
      const records=ownedProcesses(this.home).records.filter(value=>value.proof.launchId===runtimeId),cleanupErrors:string[]=[];
      wrapper??=records.find(value=>value.role==='codex-runtime');
      if(wrapper&&!saved.wrapperPid){saved.wrapperPid=wrapper.identity.pid;saved.wrapperProcStart=wrapper.identity.startedAt;saved.wrapperGenerationFormat=wrapper.identity.generationFormat;}

      for(const record of records.sort((a,b)=>Number(!!(b.windowsJob||b.posixGroup))-Number(!!(a.windowsJob||a.posixGroup))||b.createdAt-a.createdAt))try{await releaseOwnedProcess(record);}catch(cleanup){const note=describeError(cleanup);cleanupErrors.push(note);this.emit('diagnostic','App Server 启动失败后的回收未完成：'+note);}
      let childStopped=false;
      if(child&&!wrapper)try{
        if(child.exitCode===null&&child.signalCode===null)child.kill();
        const deadline=Date.now()+5000;while(child.exitCode===null&&child.signalCode===null&&Date.now()<deadline)await delay(25);
        childStopped=child.exitCode!==null||child.signalCode!==null;
        if(!childStopped)throw new BridgeError('process_stop_pending','本次创建的启动监督进程尚未退出。');
      }catch(cleanup){cleanupErrors.push(describeError(cleanup));}
      saved.state='failed';saved.error=diagnostic.text(describeError(error)+(cleanupErrors.length?'；启动清理未完成：'+cleanupErrors.join('；'):''));saved.failureCode=error instanceof BridgeError?error.code:undefined;
      saved.launchSettled=cleanupErrors.length===0&&(!spawnAttempted||records.length>0||childStopped||error instanceof BridgeError&&error.code==='bootstrap_required');saveManagedRuntime(this.home,saved);throw error;
    }
    });
  }
  private async creationBoot(runtime:ManagedRuntime):Promise<CreationBoot|undefined>{
    if(!runtime.dedicated||!runtime.pid||!runtime.procStart)return;
    try{
      const boot=await currentCreationBoot();
      if(!boot)return;
      const receipts=ownedProcesses(this.home).records.filter(record=>record.role==='codex-runtime'&&record.proof.kind==='spawn'&&
        record.proof.launchId===runtime.id&&record.peerId===runtime.peerId&&record.native?.pid===runtime.pid&&
        record.native?.startedAt===runtime.procStart&&(process.platform==='win32'?record.windowsJob:record.posixGroup));
      if(receipts.length!==1||receipts[0]!.releasedToUser)return;
      const native=await verifyCodexNativeGeneration(runtime,this.home);
      const image=path.basename(native.image??'');
      if(boot.domain==='windows'&&!/^codex(?:-[a-z0-9_-]+)?\.exe$/i.test(image))return;
      if(boot.domain==='wsl2'&&!/^codex(?:-[a-z0-9_-]+)?$/i.test(image))return;
      await verifyDedicatedCodex(runtime.endpoint,native);

      if(boot.domain!=='windows'&&!runtime.endpoint.startsWith('unix://')){
        if(!runtime.authenticatedLoopback||!linuxOwnsLoopbackListener(runtime.endpoint,native.pid))return;
        const after=await processIdentity(native.pid);
        if(after.startedAt!==native.startedAt||after.image!==native.image)return;
      }
      return boot;
    }catch{return undefined;}
  }

  async create(peer:Peer,requesterSession?:string,beforeLaunch?:()=>void|Promise<void>,sourcePermission:PermissionClass='unknown',
    beforeCreate?:(scope?:CodexCreationScope)=>void|Promise<void>,{allowBypassFallback=true}:{allowBypassFallback?:boolean}={}):Promise<RegisterInput>{
    const guard=()=>{this.requireMember(peer.id);return beforeLaunch?.();};
    const endpoint=await this.ensureEndpoint(peer.cwd,peer.id,requesterSession,undefined,undefined,beforeLaunch),rpc=await this.connect(endpoint);
    return this.changingRuntime({memberId:peer.id,operation:'launch'},async commit=>{
    const runtime=runtimeFor(this.home,{endpoint})?.value;
    let attempt:string|undefined;
    const settle=()=>{
      const saved=runtime&&runtimeFor(this.home,{id:runtime.id,endpoint});
      if(attempt&&saved?.value.unregisteredCreation?.attempt===attempt){
        delete saved.value.unregisteredCreation;writeExistingRuntime(saved);
      }
    };
    const mark=async()=>{
      if(!runtime||runtime.kind!=='owned'||runtime.peerId!==peer.id){commit();await beforeCreate?.();return;}
      const boot=beforeCreate?await this.creationBoot(runtime):undefined;
      if(await loadedCodexThreads(rpc).then(ids=>ids.size))throw new RuntimeRecoveryHold('session_unverified','自有后台已加载线程，未创建第二个原生会话。');
      await guard();
      commit();
      await beforeCreate?.({runtimeId:runtime.id,boot});
      const saved=runtimeFor(this.home,{id:runtime.id,endpoint});
      if(!saved||saved.value.peerId!==peer.id||saved.value.pid!==runtime.pid||saved.value.procStart!==runtime.procStart||saved.value.sessionId)
        throw markOwnedCreationAbsent(new BridgeError('runtime_changed','提交前的原生运行时代次已改变。'));
      attempt=randomUUID();
      saved.value.unregisteredCreation={attempt,cwd:peer.cwd};writeExistingRuntime(saved);
    };
    const result=await startOwnedCodex(rpc,peer.cwd,sourcePermission,guard,mark,this.modelProfile(peer),id=>{
      if(!this.invalidated.has(endpoint+'|'+id)){
        this.ownedRoutes.created({peer:{...peer,sessionId:id},endpoint:{address:endpoint,epoch:endpoint,peerId:peer.id,mode:'app-server',
          ...(runtime?runtimeGeneration(runtime):{pid:null,procStart:null}),active:true,seenAt:Date.now()}},rpc);
      }
    },allowBypassFallback).catch(error=>{if(ownedCreationWasAbsent(error))settle();throw error;}),thread=result.thread;
    let serviceTier=result.serviceTier;
    try{
      await guard();
      await rpc.request('thread/name/set',{threadId:thread.id,name:peer.name},{mutation:true});

      await guard();
      const checkpoint=serviceTier===null?codexTierCheckpoint(thread.path,thread.id):undefined;
      await rpc.request('thread/settings/update',{threadId:thread.id,approvalPolicy:result.approvalPolicy},{mutation:true});
      if(serviceTier===null&&thread.path){

        serviceTier=await readCodexTier(thread.path,thread.id,{model:result.model??thread.model,
          effort:result.reasoningEffort??thread.reasoningEffort},checkpoint)??null;
        if(serviceTier===null)this.tierReads.remember(rpc,thread.id,thread.path,checkpoint);
      }
      if(runtime?.peerId===peer.id){

        const saved=runtimeFor(this.home,{id:runtime.id,endpoint});
        if(!saved||saved.value.peerId!==peer.id||saved.value.pid!==runtime.pid||saved.value.procStart!==runtime.procStart
          ||saved.value.sessionId&&saved.value.sessionId!==thread.id)throw new BridgeError('runtime_changed','新后台创建后运行时归属变了，未登记会话。');
        saved.value.sessionId=thread.id;writeExistingRuntime(saved);
      }
    }
    catch(error){
      await unloadFailedOwnedCodex(rpc,thread.id,error);
      if(typeof thread.id==='string'){settle();throw markOwnedCreationAbsent(error);}
      throw error;
    }
    const key=endpoint+'|'+thread.id,current=!rpc.closed&&this.clients.get(endpoint)===rpc&&!this.invalidated.has(key);
    if(current)this.attached.add(key);
    const registration={...threadRegistration({...thread,name:peer.name},endpoint,{...result,serviceTier})!,permission:codexPermission(result)};
    registration.endpoint.configHome=this.configHomes.get(endpoint)??runtime?.configHome;
    if(runtime){
      if(registration.endpoint.configHome===runtime.configHome)registration.endpoint.configHomeExplicit=runtime.configHomeExplicit;
      recordManagedSessionLaunch(this.home,thread.id,thread.cwd,runtime);Object.assign(registration.endpoint,runtimeGeneration(runtime));
    }
    if(current){
      this.ownedRoutes.creationReady({peer:{...peer,sessionId:thread.id},endpoint:{...registration.endpoint,peerId:peer.id,active:true,seenAt:Date.now()}},rpc);
      const selected=this.ownedRoutes.selected(peer.id);if(selected&&selected.peer.sessionId===thread.id)this.ownedRoutes.adoptCreation(selected,rpc);
    }
    settle();
    return registration;
    });
  }
  async observeTakeoverPermission(peer:Peer,opened:TakeoverPermissionEvidence):Promise<TakeoverPermissionEvidence>{
    if(peer.sessionId!==opened.sessionId||peer.owner!=='nxbridge')throw new BridgeError('policy_unverified','原权限记录不属于当前后台。');
    return (await readTakeoverPolicy(opened.file,opened.sessionId)).evidence;
  }
  takeoverPermissionReferences(peer:Peer):TakeoverPermissionEvidence[]{
    if(!peer.sessionId)return[];
    const archive=pendingRestartTakeoverEvidence(this.home,peer.id,peer.sessionId);
    const evidence=archive?[archive]:[];
    for(const {value} of managedRuntimes(this.home)){
      if(value.kind!=='owned'||value.peerId!==peer.id||value.sessionVerification?.sessionId!==peer.sessionId)continue;
      const reference=restartTakeoverEvidence(value.sessionVerification.profile);
      if(!reference)throw new BridgeError('restart_profile_unverified','无法核验后台恢复档案的权限引用。');
      evidence.push(reference);
    }
    return evidence;
  }

  async captureTakeoverPermission(peer:Peer,endpoint:Endpoint):Promise<TakeoverPermissionEvidence>{
    const runtime=this.takeoverRuntime(peer,endpoint),id=peer.sessionId!;
    const file=endpoint.nativeSession?.transcriptPath??sessionFile(runtime.configHome??endpoint.configHome??'',id);
    if(!file)throw new BridgeError('policy_unverified','原会话权限记录尚未落盘。');
    const {evidence,profile}=await readTakeoverPolicy(file,id),rpc=this.clients.get(endpoint.address);
    if(rpc&&this.ownedRoutes.permits({peer,endpoint},rpc)){
      const named=await captureNamedTakeoverDefinition(rpc,evidence,profile).catch(()=>undefined);
      if(named)evidence.named=named;
    }
    if(this.takeoverRuntime(peer,endpoint).id!==runtime.id)throw new BridgeError('session_changed','权限核验期间后台已改变。');
    return evidence;
  }
  private takeoverRuntime(peer:Peer,endpoint:Endpoint,scope:'current'|'original'='current'):ManagedRuntime{
    this.requireMember(peer.id);
    const runtime=runtimeFor(this.home,{endpoint:endpoint.address})?.value,native=endpoint.native??endpoint;
    if(!peer.sessionId||scope==='current'&&peer.owner!=='nxbridge'||endpoint.mode!=='app-server'||endpoint.daemon||runtime?.kind!=='owned'||!runtime.dedicated
      ||runtime.peerId!==peer.id||runtime.state!=='ready'||runtime.sessionId&&runtime.sessionId!==peer.sessionId
      ||runtime.id!==endpoint.runtimeId||runtime.pid!==native.pid||runtime.procStart!==native.procStart)
      throw new BridgeError('policy_unverified','无法核验原会话的自有后台。');
    return runtime;
  }

  async takeoverIdle(peer:Peer,endpoint:Endpoint,observe?:(stamp:string)=>void):Promise<boolean>{
    const id=peer.sessionId,{address}=endpoint,native=endpoint.native??endpoint;
    if(!id||peer.host!=='codex'||!['root','fork'].includes(peer.kind)||endpoint.peerId!==peer.id||endpoint.pendingContext||
      !endpoint.runtimeId||!native.pid||!native.procStart||endpoint.managedSessionId&&endpoint.managedSessionId!==id||this.handoffPaused)return false;
    let inspector:RpcClient|undefined;
    try{
      const runtime=this.takeoverRuntime(peer,endpoint,'original'),key=address+'|'+id;
      const pooled=this.clients.get(address),lease=pooled&&this.ownedRoutes.nativeLease(address,id,pooled,runtime);
      const revision=this.nativeStates.get(key)?.revision;
      let rpc:RpcClient;
      if(pooled&&lease)rpc=pooled;
      else{
        if(!localCodexEndpoint(this.home,address))return false;
        let socket:UnixSocketProof|undefined;
        if(address.startsWith('unix://')){

          if(process.platform==='win32')return false;
          const processInfo=await processIdentity(native.pid);
          if(processInfo.startedAt!==native.procStart)return false;
          socket=await proveUnixCodexSocket(address.slice(7),processInfo);
        }
        rpc=inspector=await connectAppServer(address,this.config,undefined,this.home,{readOnly:true,signal:this.lifetime.signal});
        if(socket&&!currentUnixSocketProof(socket))return false;
      }

      const deadline=performance.now()+5000;
      let stamp='unloaded';
      if((await loadedCodexThreads(rpc,deadline)).has(id)){
        const thread=(await catalogCodexThreads(rpc,new Set([id]),{independent:true,deadline})).get(id);
        if(!thread||thread.ephemeral||codexSubagent(thread)||!codexThreadIdle(thread))return false;
        const page=await rpc.request('thread/turns/list',{threadId:id,limit:1,sortDirection:'desc',itemsView:'summary'},
          {timeout:remainingTime(deadline,3000)});
        if(!codexTurnSummaryPage(page)||page.data.some(turn=>turn.status==='inProgress'))return false;
        const last=page.data[0];
        stamp=JSON.stringify([thread.status?.type,last?.id,last?.status]);
      }
      const currentId=this.ownedRoutes.sessionId(peer.id);
      const idle=!rpc.closed&&!this.handoffPaused&&(!currentId||currentId===id)&&this.clients.get(address)===pooled&&
        (!lease||this.ownedRoutes.nativeLease(address,id,rpc,runtime)===lease)&&this.nativeStates.get(key)?.revision===revision&&
        this.takeoverRuntime(peer,endpoint,'original').id===runtime.id;
      if(idle)observe?.(stamp);
      return idle;
    }catch{return false;}finally{inspector?.close();}
  }
  takeoverProbeGeneration(peer:Peer,endpoint:Endpoint,detached?:TakeoverRestoreIntent):string|undefined{
    const rpc=this.clients.get(endpoint.address);
    if(!rpc||rpc.closed)return;
    if(detached){
      if(detached.before.sessionId!==peer.sessionId||!this.ownedRoutes.permissionReadLease({peer,endpoint},rpc))return;
    }else if(!this.ownedRoutes.permits({peer,endpoint},rpc))return;
    return JSON.stringify([endpoint.epoch,endpoint.runtimeId,this.takeoverConnection(rpc),endpoint.nativeSession?.transcriptPath,
      this.nativeStates.get(endpoint.address+'|'+peer.sessionId)?.revision]);
  }
  private takeoverConnection(rpc:RpcClient):string{
    let generation=this.takeoverProbeGenerations.get(rpc);
    if(!generation)this.takeoverProbeGenerations.set(rpc,generation=randomUUID());
    return generation;
  }
  takeoverWriterExited(intent:TakeoverRestoreIntent):Promise<boolean>{return permissionWriterExited(intent);}
  private async soleTakeoverWriter(runtime:ManagedRuntime,rpc:RpcClient):Promise<boolean>{
    if(this.initialWriters.get(rpc)!==runtime.id)return false;
    for(const {value} of managedRuntimes(this.home)){
      if(value.peerId===runtime.peerId&&value.id!==runtime.id&&await managedRuntimeNativeState(this.home,value)!=='dead')return false;
    }
    return true;
  }
  private async idleTakeoverThread(peer:Peer,endpoint:Endpoint,guard:()=>void,intent?:TakeoverRestoreIntent,detached?:true){
    guard();
    const rpc=this.clients.get(endpoint.address),route={peer,endpoint};
    const readLease=rpc&&detached&&intent&&this.ownedRoutes.permissionReadLease(route,rpc);
    if(!rpc||!(detached?readLease:this.ownedRoutes.permits(route,rpc)))throw new RuntimeRecoveryHold('owned_subscription_waiting','后台重新接通后再核对权限。');
    const runtime=this.takeoverRuntime(peer,endpoint,readLease?'original':'current');
    const id=peer.sessionId!,threadKey=endpoint.address+'|'+id;
    if(intent){

      requirePermissionOrder(rpc);
      if(id!==intent.before.sessionId||!canOrderPermission(intent,runtime,this.takeoverConnection(rpc),!intent.writer&&await this.soleTakeoverWriter(runtime,rpc)))
        throw new BridgeError('policy_unverified','无法确认原请求的写入连接，保留原意图。');
    }
    const revision=this.nativeStates.get(threadKey)?.revision??0;
    const beforeSend=()=>{
      guard();
      if(readLease){
        if(this.clients.get(endpoint.address)!==rpc||this.ownedRoutes.permissionReadLease(route,rpc)!==readLease)
          throw new BridgeError('session_changed','原权限写入的订阅已改变。');
      }else this.ownedRoutes.require(route,rpc);
      if((this.nativeStates.get(threadKey)?.revision??0)!==revision)throw new BridgeError('session_busy','后台状态刚改变，等待空闲。');
    };
    if(readLease)this.permissionReads.set(beforeSend,{rpc,route});
    const {thread}=await rpc.request('thread/read',{threadId:id,includeTurns:false},{timeout:3000,beforeSend});
    guard();
    if(thread?.id!==id||typeof thread.path!=='string')throw new BridgeError('policy_changed','原会话历史已改变。');
    if(!codexThreadIdle(thread))throw new BridgeError('session_busy','将在后台空闲时核对权限。');
    return{rpc,id,thread,route,beforeSend,runtime};
  }
  private async snapshotTakeoverThread(control:Awaited<ReturnType<CodexAdapter['idleTakeoverThread']>>,profile:SessionProfile,guard:()=>void,submitting?:()=>void):Promise<TakeoverPermissionEvidence>{
    const {rpc,id,thread,route,beforeSend}=control;
    assertSessionProfileAvailable(profile,'policy_unverified');
    if(typeof thread.model!=='string'||!thread.model)throw new BridgeError('policy_unverified','原生未回报当前生效模型。');
    if(!profile.verified||!profile.complete)throw new BridgeError('policy_unverified','原会话证据尚未完整落盘。');

    await rpc.request('thread/settings/update',{threadId:id,model:thread.model},{mutation:true,timeout:3000,beforeSend,writeAhead:submitting});
    const {evidence}=await readTakeoverPolicy(thread.path,id,profile.offset,undefined,{guard});
    guard();this.ownedRoutes.require(route,rpc);
    return evidence;
  }
  private async orderedPermission(control:Awaited<ReturnType<CodexAdapter['idleTakeoverThread']>>,before:TakeoverPermissionEvidence,
    ordered?:()=>void,wait=0):Promise<TakeoverPermissionEvidence>{
    const {rpc,id,thread,beforeSend}=control;
    await drainPermissionQueue(rpc,id,beforeSend);
    const reply=await rpc.request('thread/read',{threadId:id,includeTurns:false},{timeout:3000,beforeSend});
    beforeSend();
    if(reply?.thread?.id!==id||reply.thread.path!==thread.path||!codexThreadIdle(reply.thread))
      throw new BridgeError('policy_unverified','顺序核验期间会话、历史路径或空闲状态已改变。');
    ordered?.();
    const same=sameDirectory(thread.path,before.file);
    const {evidence}=await readTakeoverPolicy(thread.path,id,same?before.offset:undefined,wait,{guard:beforeSend});
    beforeSend();return evidence;
  }
  async probeTakeoverPermission(peer:Peer,endpoint:Endpoint,before:TakeoverPermissionEvidence,guard:()=>void,submitting?:()=>void,readOnly=false,
    intent?:TakeoverRestoreIntent,ordered?:()=>void,detached?:true):Promise<TakeoverPermissionEvidence>{
    return this.threadOperation(peer,endpoint,async()=>{
      if(detached&&(!readOnly||!intent)||intent&&before.sessionId!==intent.before.sessionId)
        throw new BridgeError('session_changed','原权限请求只能在原会话只读核对。');
      const control=await this.idleTakeoverThread(peer,endpoint,guard,intent,detached),{thread,id,runtime,beforeSend}=control;
      if(intent){
        if(!sameDirectory(thread.path,before.file)){
          const file=runtime.configHome&&sessionFile(runtime.configHome,id);
          if(!file||!sameDirectory(file,thread.path))throw new BridgeError('policy_unverified','新历史路径不属于原托管会话。');
        }
        let drained=false;
        try{return await this.orderedPermission(control,before,()=>{ordered?.();drained=true;});}
        catch(error){
          if(!drained||readOnly||!(error instanceof BridgeError&&error.code==='policy_unverified')||!sameDirectory(thread.path,before.file))throw error;

          const {evidence,profile}=await readTakeoverPolicy(thread.path,id,undefined,0,{guard:beforeSend});
          if(evidence.offset!==before.offset||evidence.modelSettings?.model!==thread.model||profile.settingsOffset!==before.offset)throw error;
          await this.snapshotTakeoverThread(control,profile,guard,submitting);
          return this.orderedPermission(control,before,ordered);
        }
      }

      if(readOnly){
        if(!sameDirectory(thread.path,before.file))throw new BridgeError('policy_unverified','历史路径改变，不能按原位置核对权限。');
        const {evidence}=await readTakeoverPolicy(thread.path,id,before.offset,0,{guard});
        control.beforeSend();return evidence;
      }
      if(!sameDirectory(thread.path,before.file)){
        const file=runtime.configHome&&sessionFile(runtime.configHome,id);
        if(!file||!sameDirectory(file,thread.path))throw new BridgeError('policy_unverified','新历史路径不属于原托管会话。');
      }
      return this.snapshotTakeoverThread(control,await waitForSessionProfile(thread.path,id,undefined,{guard}),guard,submitting);
    });
  }
  async restoreTakeoverPermission(peer:Peer,endpoint:Endpoint,original:TakeoverPermissionEvidence,closed:TakeoverPermissionEvidence,guard:()=>void,submitting:(intent:TakeoverRestoreIntent)=>void,
    received?:(rejected?:string)=>void,ordered?:()=>void,sending?:()=>void):Promise<TakeoverPermissionEvidence>{
    return this.threadOperation(peer,endpoint,async()=>{
      const control=await this.idleTakeoverThread(peer,endpoint,guard),{rpc,id,thread,runtime,beforeSend}=control;
      requirePermissionOrder(rpc);
      if(!sameDirectory(thread.path,closed.file))throw new BridgeError('policy_changed','原会话历史已改变。');
      const profile=await waitForSessionProfile(thread.path,id,undefined,{guard});
      let current=takeoverPolicyEvidence(profile);
      const model=current?.modelSettings;
      if(!model||thread.model!==model.model||(thread.reasoningEffort??null)!==model.reasoningEffort
        ||typeof thread.modelProvider==='string'&&thread.modelProvider!==model.modelProvider
        ||profile.settingsOffset!==current?.offset){
        current=await this.snapshotTakeoverThread(control,profile,guard);
      }
      if(!current?.modelSettings)throw new BridgeError('policy_unverified','无法核验恢复前的生效模型设置。');
      if(!sameTakeoverScope(current,closed)||current.offset<closed.offset)throw new BridgeError('policy_changed','恢复前原权限证据已改变。');
      if(sameTakeoverPermission(current.policy,original.policy))return current;
      if(!sameTakeoverPermission(current.policy,closed.policy))throw new BridgeError('policy_changed','权限已再次改变。');
      const settings=await takeoverRestoreArgs(rpc,original,current);
      const latest=(await readTakeoverPolicy(thread.path,id,undefined,undefined,{guard})).evidence;
      if(!sameTakeoverScope(latest,current)||!sameTakeoverPermission(latest.policy,current.policy))throw new BridgeError('policy_changed','恢复提交前权限已再次改变。');
      if(latest.offset!==current.offset)throw new BridgeError('session_busy','后台设置刚改变，等待重新核对。');
      const queued=()=>received?.();
      const rejected=(error:Parameters<typeof permissionRejection>[0])=>{
        const code=permissionRejection(error);if(code)received?.(code);
      };
      try{
        await rpc.request('thread/settings/update',{threadId:id,...settings},{mutation:true,timeout:5000,beforeSend,
          writeAhead:()=>{submitting({before:current,at:Date.now(),writer:permissionWriter(runtime,this.takeoverConnection(rpc))});sending?.();},
          onResponse:queued,onLateSuccess:queued,onLateError:rejected});
      }catch(error){
        if(error instanceof DeliveryError)rejected(error);
        throw error;
      }
      try{
        return await this.orderedPermission(control,current,ordered,5000);
      }catch{

        throw new BridgeError('restore_unconfirmed','原生已接收权限请求，生效结果仍待核对。');
      }
    });
  }

  private ownedSubscription(peer:Peer,endpoint:Endpoint,rpc:RpcClient,guard:()=>void){
    const lease=this.ownedRoutes.leaseIdentity({peer,endpoint},rpc);
    const waiting=()=>new RuntimeRecoveryHold('owned_subscription_waiting','后台 Codex 的订阅已改变，重新接上后再核对。');
    if(!lease||this.clients.get(endpoint.address)!==rpc)throw waiting();
    const current=()=>this.deliveryTurnSubscription(peer,endpoint)===lease;
    const check=()=>{if(!current())throw waiting();guard();};
    return{current,check};
  }

  async setProfile(peer:Peer,endpoint:Endpoint,profile:ModelProfile,guard:()=>void,application:ProfileApplyOptions={}):Promise<EffectiveModelProfile>{
    let submitted=false,accepted=false,subscribed:(()=>boolean)|undefined;
    return this.submission(peer,endpoint,async permit=>{
      guard();this.requireMember(peer.id);
      const runtime=runtimeFor(this.home,{endpoint:endpoint.address})?.value;
      if(peer.owner!=='nxbridge'||endpoint.daemon||runtime?.kind!=='owned'||runtime.peerId!==peer.id)throw new BridgeError('process_owned_by_user','模型切换只支持 nxbridge 自有后台运行时。');
      const rpc=await this.attachThread(peer,endpoint);permit.check();
      const lease=this.ownedSubscription(peer,endpoint,rpc,guard);
      subscribed=lease.current;
      const current=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false});permit.check();lease.check();
      if(current.thread?.id!==peer.sessionId)throw new BridgeError('session_changed','模型切换前线程身份已改变。');
      if(!codexThreadIdle(current.thread))throw new BridgeError('session_busy','搭档仍在工作，模型选择将在安全空闲点应用。');
      const {serviceTier,...settings}=profile;
      const withTier=serviceTier!==undefined||peer.serviceTier!==undefined;
      const file=current.thread.path??endpoint.nativeSession?.transcriptPath;
      let checkpoint:CodexTierCheckpoint|undefined;
      await rpc.request('thread/settings/update',{threadId:peer.sessionId,...settings,...(serviceTier===undefined?{}:{serviceTier:nativeServiceTier(serviceTier)})},
        {mutation:true,writeAhead:()=>{
          lease.check();permit.writeAhead();
          if(withTier)checkpoint=codexTierCheckpoint(file,peer.sessionId!);
          application.beforeSubmit?.(checkpoint);
          this.tierReads.clear(rpc);submitted=true;
        }});
      accepted=true;

      return this.submissions.run(async read=>{
        lease.check();
        const actual=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false});read.check();lease.check();
        if(actual.thread?.id!==peer.sessionId)throw new BridgeError('session_changed','模型切换返回了不同会话。');
        const result=await this.settingsProfile(endpoint,actual.thread,withTier,checkpoint??null);
        read.check();lease.check();
        if(result.serviceTier===null&&checkpoint)this.tierReads.remember(rpc,checkpoint.sessionId,checkpoint.file,checkpoint);
        return result;
      });
    }).catch(error=>{

      if(!submitted&&error instanceof DeliveryError&&error.code==='handoff_retry')
        throw profileChangeFailure(new BridgeError('session_busy','交接期间保留模型选择，等待再次空闲。'),false);
      throw profileChangeFailure(error,submitted,accepted||submitted&&subscribed?.()===false);
    });
  }
  async publishedTier(peer:Peer,endpoint:Endpoint,explicit:boolean,query?:CodexTierQuery):Promise<string|undefined>{
    const rpc=this.clients.get(endpoint.address);
    if(!rpc||peer.owner!=='nxbridge')return;
    return this.tierReads.published(rpc,peer,endpoint,explicit,()=>this.deliveryTurnSubscription(peer,endpoint),query);
  }
  async readProfile(peer:Peer,endpoint:Endpoint,guard:()=>void,checkpoint?:CodexTierCheckpoint|null):Promise<EffectiveModelProfile>{
    return this.threadOperation(peer,endpoint,async()=>{
      guard();this.requireMember(peer.id);const runtime=runtimeFor(this.home,{endpoint:endpoint.address})?.value;
      if(endpoint.daemon||runtime?.kind!=='owned'||runtime.peerId!==peer.id)throw new BridgeError('process_owned_by_user','只能核对自有后台运行时的设置。');
      const rpc=this.clients.get(endpoint.address);
      if(!rpc)throw new RuntimeRecoveryHold('owned_subscription_waiting','后台 Codex 还没重新接上，设置先不读取，接上后再核对。');
      const lease=this.ownedSubscription(peer,endpoint,rpc,guard);
      const actual=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false});lease.check();
      if(actual.thread?.id!==peer.sessionId)throw new BridgeError('session_changed','设置回读返回了不同会话。');
      const withTier=!!checkpoint||this.modelProfile(peer).serviceTier!==undefined||peer.serviceTier!==undefined;
      const result=await this.settingsProfile(endpoint,actual.thread,withTier,checkpoint);
      lease.check();return result;
    });
  }

  private async settingsProfile(endpoint:Endpoint,thread:CodexThread,withTier:boolean,checkpoint?:CodexTierCheckpoint|null):Promise<EffectiveModelProfile>{
    if(thread.status?.type==='notLoaded')throw new BridgeError('profile_unverified','原会话尚未由已核验的恢复路径加载，设置等待回读。');
    const profile={model:thread.model??undefined,effort:thread.reasoningEffort??undefined};
    if(!withTier)return profile;
    if(!codexThreadIdle(thread))return{...profile,serviceTier:null};
    const serviceTier=await readCodexTier(thread.path??endpoint.nativeSession?.transcriptPath,thread.id,profile,checkpoint);
    return{...profile,serviceTier:serviceTier??null};
  }

  async loadedRuntime(sessionId:string,configHome:string):Promise<ManagedRuntime|undefined>{
    const loaded:ManagedRuntime[]=[];
    for(const {value} of managedRuntimes(this.home)){
      if(value.state!=='ready'||!value.configHome||!sameDirectory(value.configHome,configHome)||!value.pid||!value.procStart)continue;
      if(await managedRuntimeNativeState(this.home,value)!=='alive')continue;
      if(await this.sessionState({sessionId},{address:value.endpoint,configHome:value.configHome,configHomeExplicit:value.configHomeExplicit})==='alive')loaded.push(value);
    }
    if(loaded.length>1)throw new BridgeError('runtime_ambiguous','同一会话在多个自有后台中加载，请先在原窗口核对。');
    return loaded[0];
  }
  async sessionState(peer:Pick<Peer,'sessionId'>,endpoint:Pick<Endpoint,'address'|'configHome'|'configHomeExplicit'>):Promise<'alive'|'dead'|'unknown'>{
    if(!peer.sessionId)return'unknown';
    const existing=this.clients.get(endpoint.address);let inspector:RpcClient|undefined;
    try{
      const rpc=existing&&!existing.closed?existing:inspector=await connectAppServer(endpoint.address,this.config,undefined,this.home,{readOnly:true,signal:this.lifetime.signal,configHome:endpoint.configHome,configHomeExplicit:endpoint.configHomeExplicit,sessionId:peer.sessionId??undefined});
      const loaded=await codexThreadLoaded(rpc,peer.sessionId);
      return rpc.closed||!inspector&&this.clients.get(endpoint.address)!==rpc?'unknown':loaded?'alive':'dead';
    }catch{return'unknown';}finally{inspector?.close();}
  }

  async inspectThread(runtime:ManagedRuntime,sessionId:string):Promise<CodexThread|undefined>{
    this.requireMember(runtime.peerId);
    if(runtime.state!=='ready'||!runtime.pid||!runtime.procStart||!localCodexEndpoint(this.home,runtime.endpoint))throw new BridgeError('managed_proof_unverified','自有运行时的原生代次尚未确认存活。');
    const scope=this.ownedNativeScope(runtime);
    if(scope&&!scope.isChild(sessionId)){
      const rpc=this.clients.get(runtime.endpoint),source=rpc&&this.observationSource(runtime.endpoint,sessionId,rpc,scope);
      if(!rpc||!source)return;
      const {thread}=await rpc.request('thread/read',{threadId:sessionId,includeTurns:false},{timeout:2000});
      if(thread?.id===sessionId&&this.currentObservation(runtime.endpoint,sessionId,rpc,source))return thread;
      return;
    }
    const key=JSON.stringify([runtime.id,runtime.endpoint,runtime.pid,runtime.procStart,runtime.configHome,sessionId]),known=this.verifiedLineage.get(key);if(known)return known;

    if(runtime.endpoint.startsWith('unix://')&&await ownedProcessState({pid:runtime.pid,startedAt:runtime.procStart,generationFormat:runtime.generationFormat})!=='alive')throw new BridgeError('managed_proof_unverified','自有运行时的原生代次尚未确认存活。');
    const rpc=await connectAppServer(runtime.endpoint,this.config,undefined,this.home,{readOnly:true,signal:this.lifetime.signal});
    try{
      const thread=scope?(await catalogCodexThreads(rpc,new Set([sessionId]),{independent:true,ancestorThreadId:scope.root})).get(sessionId)
        :(await rpc.request('thread/read',{threadId:sessionId,includeTurns:false},{timeout:2000})).thread;
      if(thread?.id!==sessionId)return;

      if(codexSubagent(thread)){if(this.verifiedLineage.size>=256)this.verifiedLineage.delete(this.verifiedLineage.keys().next().value!);this.verifiedLineage.set(key,thread);}return thread;
    }
    finally{rpc.close();}
  }
  async release(peer:Peer,endpoint:Endpoint,guard?:()=>void):Promise<void>{
    return this.threadOperation(peer,endpoint,()=>this.releaseThread(peer,endpoint,guard));
  }

  subscriptionAddresses():ReadonlySet<string>{
    const addresses=new Set(this.connecting.keys());
    for(const [address,rpc] of this.clients)if(!rpc.closed)addresses.add(address);
    if(this.acquisition)for(const address of this.acquisition.addresses.keys())addresses.add(address);
    return addresses;
  }
  hasSubscription(peer:Peer,endpoint:Endpoint):boolean{const rpc=this.clients.get(endpoint.address);return !!rpc&&!rpc.closed&&(peer.owner==='nxbridge'?this.ownedRoutes.permits({peer,endpoint},rpc):this.attached.has(endpoint.address+'|'+peer.sessionId));}
  private userTurnSubscription(address:string,sessionId:string,rpc:RpcClient){
    if(rpc.closed||this.clients.get(address)!==rpc)return;
    const key=address+'|'+sessionId,subscription=this.subscriptionOwners.get(key);
    if(subscription?.rpc===rpc&&subscription.peer.owner==='user'&&this.attached.has(key))return subscription;
  }

  deliveryTurnSubscription(peer:Peer,endpoint:Endpoint):object|undefined{
    const rpc=this.clients.get(endpoint.address);
    if(!rpc||rpc.closed||!peer.sessionId)return;
    if(peer.owner==='nxbridge')return this.ownedRoutes.leaseIdentity({peer,endpoint},rpc);
    const subscription=this.userTurnSubscription(endpoint.address,peer.sessionId,rpc);
    if(subscription?.peer.id!==peer.id||!codexRuntimeEndpoint(endpoint,subscription.endpoint,'route')||
      endpoint.bindingEpoch!==subscription.endpoint.bindingEpoch||endpoint.deliveryRevision!==subscription.endpoint.deliveryRevision)return;
    const native=endpoint.native??endpoint,prior=subscription.endpoint.native??subscription.endpoint;
    if(native.pid===prior.pid&&native.procStart===prior.procStart)return subscription;
  }
  userSubscriptions():{peer:Peer;endpoint:Endpoint}[]{return[...this.subscriptionOwners].filter(([key,value])=>this.attached.has(key)&&codexUserWindow(value.peer)).map(([, {peer,endpoint}])=>({peer,endpoint}));}
  async releaseIdle(peer:Peer,endpoint:Endpoint,guard:()=>boolean,closing=false):Promise<'retained'|'released'|'unloaded'|'idle'>{
    const key=endpoint.address+'|'+peer.sessionId;
    if(this.threadOperations.has(key))return'retained';
    return this.threadOperation(peer,endpoint,async()=>{
      const rpc=this.clients.get(endpoint.address);
      if(!codexUserWindow(peer)||!rpc||rpc.closed||!guard())return'retained';
      const revision=this.nativeStateRevision,subscription=this.subscriptionOwners.get(key);
      let status:CodexThread['status'];
      try{
        const {thread}=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false},{timeout:2000});
        if(thread?.id!==peer.sessionId)return'retained';
        status=thread.status;
      }catch(error){
        if(String((error as {code?:unknown}).code)!=='-32600'||describeError(error)!=='thread not loaded: '+peer.sessionId)throw error;
        status={type:'notLoaded'};
      }

      if(!status||rpc.closed||this.clients.get(endpoint.address)!==rpc||this.subscriptionOwners.get(key)!==subscription||!guard())return'retained';
      const native=this.nativeStates.get(key);
      const newer=native&&native.revision>revision?native.state:undefined;
      if(status.type==='notLoaded'){

        if(newer&&newer!=='offline')return'retained';
        this.attached.delete(key);this.subscriptionOwners.delete(key);return'unloaded';
      }
      if(newer&&newer!=='ready'&&newer!=='offline'&&!(closing&&newer==='needsHuman'))return'retained';

      const waiting=closing&&this.attached.has(key)&&status.activeFlags?.some(flag=>/approval|input/i.test(flag));
      if(!waiting&&(!['idle','systemError'].includes(status.type)||status.activeFlags?.length))return'retained';
      if(!this.attached.has(key))return'idle';
      const released=()=>{
        if(this.clients.get(endpoint.address)!==rpc||this.subscriptionOwners.get(key)!==subscription)return;
        this.attached.delete(key);this.subscriptionOwners.delete(key);
      };

      await rpc.request('thread/unsubscribe',{threadId:peer.sessionId},{onResponse:released,onLateSuccess:released});
      return'released';
    });
  }
  private async releaseThread(peer:Peer,endpoint:Endpoint,guard?:()=>void):Promise<void>{

    const native=endpoint.native??endpoint;
    if(native.pid&&native.procStart&&await ownedProcessState({pid:native.pid,startedAt:native.procStart,generationFormat:native.generationFormat})==='dead'){
      guard?.();
      this.ownedRoutes.revoke(endpoint.address,peer.sessionId??undefined);
      this.attached.delete(endpoint.address+'|'+peer.sessionId);this.subscriptionOwners.delete(endpoint.address+'|'+peer.sessionId);return;
    }
    const rpc=await this.connect(endpoint.address);
    guard?.();
    try{
      if(peer.owner==='nxbridge'){
        const runtime=runtimeFor(this.home,{endpoint:endpoint.address})?.value;
        this.ownedRoutes.adoptCreation({peer,endpoint},rpc);
        if(runtime?runtime.peerId!==peer.id||!this.ownedRoutes.nativeHolds(endpoint.address,peer.sessionId!,rpc,runtime):!this.ownedRoutes.permits({peer,endpoint},rpc))
          throw new RuntimeRecoveryHold('owned_subscription_waiting','和后台 Codex 的连接已经断了，没法正常退订；后台会话保留着，不会被强行结束。');
      }
      await rpc.request('thread/unsubscribe',{threadId:peer.sessionId});
    }
    catch(error){
      if(await codexThreadLoaded(rpc,peer.sessionId!))throw error;
    }
    this.ownedRoutes.revoke(endpoint.address,peer.sessionId??undefined,rpc);
    this.attached.delete(endpoint.address+'|'+peer.sessionId);
    this.subscriptionOwners.delete(endpoint.address+'|'+peer.sessionId);
  }
  async releaseRuntime(protectedEndpoints:Endpoint[]=[],address?:string,retired:Peer[]=[],options:{
    guard?:()=>void;runtimeId?:string;unassignedOnly?:true;exitedOnly?:boolean;
    unregistered?:{peer:Peer;guard:(threadId?:string)=>void;settled?:()=>void};
    offlineCreation?:(runtime:ManagedRuntime)=>{peer:Peer;guard:(threadId?:string)=>void}|undefined;
  }={}):Promise<string|undefined>{
    const notes:string[]=[];
    const records=managedRuntimes(this.home).filter(r=>(!address||r.value.endpoint===address)&&(!options.runtimeId||r.value.id===options.runtimeId)&&
      (!options.unassignedOnly||!r.value.peerId));
    if(options.unregistered&&(!options.runtimeId||!address||records.length!==1))return'未能核实原预约的精确 Codex 运行时代次。';
    for(const record of records){
      const offline=record.value.unregisteredCreation&&options.offlineCreation?.(record.value);
      const note=await this.releaseOneRuntime(record,protectedEndpoints,retired,offline?{...options,unregistered:offline}:options);
      if(note)notes.push(note);
    }
    return notes.length?notes.join('；'):undefined;
  }
  private reportSocketCleanup(note:string|undefined):void{if(note)this.emit('diagnostic',note);}
  private hasEndpointSibling(saved:ManagedRuntime):boolean{
    return managedRuntimes(this.home).some(({value})=>value.id!==saved.id&&value.endpoint===saved.endpoint&&!value.nativeExited);
  }
  private async verifyReleaseEndpoint(runtime:ManagedRuntime,native:Awaited<ReturnType<typeof verifyCodexNativeGeneration>>):Promise<void>{
    await verifyDedicatedCodex(runtime.endpoint,native);
  }
  private async unregisteredThread(saved:ManagedRuntime,peer:Peer):Promise<string|undefined>{
    const rpc=await connectAppServer(saved.endpoint,this.config,undefined,this.home,{readOnly:true,signal:this.lifetime.signal});
    try{
      const loaded=await loadedCodexThreads(rpc);
      if(!loaded.size)return;
      const [id]=loaded;
      const hold=()=>new BridgeError('runtime_release_pending','专用后台中仍有无法归属于本次空白创建的原生会话。');
      if(!id||loaded.size!==1||(saved.sessionId?saved.sessionId!==id:!saved.unregisteredCreation))throw hold();
      const {thread}=await rpc.request('thread/read',{threadId:id,includeTurns:false},{timeout:3000});
      if(thread?.id!==id||!codexThreadIdle(thread)||!thread.cwd||!sameDirectory(thread.cwd,saved.unregisteredCreation?.cwd??peer.cwd))throw hold();
      try{
        const page=await rpc.request('thread/turns/list',{threadId:id,limit:1,itemsView:'summary'},{timeout:3000});
        if(!Array.isArray(page?.data)||page.data.length||page.nextCursor!=null)throw hold();
      }catch(error){if(!codexThreadUnmaterialized(error as Error,id))throw error;}
      const latest=await loadedCodexThreads(rpc);
      if(latest.size!==1||!latest.has(id))throw hold();
      return id;
    }finally{await rpc.close();}
  }
  private async releaseOneRuntime(record:RuntimeRecord,protectedEndpoints:Endpoint[],retired:Peer[],options:Parameters<CodexAdapter['releaseRuntime']>[3]={}):Promise<string|undefined>{
    const saved=record.value,unregistered=options.unregistered;
    if(unregistered&&(saved.kind!=='owned'||saved.peerId!==unregistered.peer.id))return'运行时不属于原启动预约成员。';
    if(!unregistered&&saved.unregisteredCreation&&!retired.some(peer=>peer.id===saved.peerId&&peer.sessionId&&peer.sessionId===saved.sessionId))
      return'原生创建结果仍需按成员预约核验。';
    if(protectedEndpoints.some(endpoint=>endpoint.active&&(endpoint.address===saved.endpoint||endpoint.runtimeId===saved.id)))return'托管 App Server 仍被用户窗口引用，保留运行时及归属记录。';
    const owned=ownedProcesses(this.home).records.filter(value=>value.proof.launchId===saved.id||
      saved.kind==='legacy'&&value.proof.launchId===saved.endpoint||
      value.role==='codex-runtime'&&value.identity.pid===saved.pid&&value.identity.startedAt===saved.procStart);
    if(owned.some(value=>value.releasedToUser))return'托管 App Server 已交给用户窗口，保留运行时及归属记录。';
    const conflictingRuntime=()=>managedRuntimes(this.home).some(({value})=>value.id!==saved.id&&
      (value.endpoint===saved.endpoint||!!saved.pid&&value.pid===saved.pid&&value.procStart===saved.procStart));
    if(unregistered&&(owned.some(value=>value.proof.launchId!==saved.id||value.peerId&&value.peerId!==saved.peerId)||conflictingRuntime()))
      return'无法确认原生进程或端点归本次预约独用。';
    return this.changingRuntime({memberId:saved.peerId,operation:'stop'},async commit=>{
    let observedThread:string|undefined;
    const guard=unregistered?()=>{
      options.guard?.();
      const current=runtimeFor(this.home,{id:saved.id})?.value;
      if(!sameCreationRuntime(saved,current)||conflictingRuntime())
        throw new BridgeError('runtime_changed','原启动预约的运行时代次已经改变。');
      unregistered.guard(observedThread??saved.sessionId);
    }:options.guard;
    const finish=()=>{
      guard?.();

      if(!unregistered||unregistered.settled){
        unregistered?.settled?.();
        removeManagedRuntime(record);
      }

      this.emit('runtimeStopped',{address:saved.endpoint,pid:saved.pid??null,procStart:saved.procStart??null,runtimeId:saved.id});
    };
    if(await managedRuntimeState(this.home,saved)==='dead'){
      guard?.();commit();
      if(unregistered&&!saved.launchSettled){saved.launchSettled=true;writeExistingRuntime(record);}
      if(!this.hasEndpointSibling(saved))this.reportSocketCleanup(await removeOwnedSocket(this.home,saved.endpoint));
      for(const value of owned)if(await ownedRecordState(value)==='dead')await retireDeadOwnedProcess(value,'dead-generation',guard);
      finish();return;
    }
    if(options.exitedOnly)return'仍在等待托管运行时退出，未再提交停止。';
    const nativeState=saved.pid&&saved.procStart?await ownedProcessState({pid:saved.pid,startedAt:saved.procStart,generationFormat:saved.generationFormat}):undefined;
    if(nativeState==='unknown')return'无法核验托管 App Server 的进程代次，保留进程。';
    if(nativeState==='alive'){
      try{await this.verifyReleaseEndpoint(saved,await verifyCodexNativeGeneration(saved,this.home));}catch(error){return'无法确认这个后台 Codex 只属于 nxbridge，进程保留：'+describeError(error);}

      const allowed=new Set(retired.filter(peer=>saved.kind==='owned'&&peer.id===saved.peerId&&peer.owner==='nxbridge'&&peer.host==='codex').map(peer=>peer.sessionId).filter(Boolean));
      if(unregistered){
        const receipts=owned.filter(value=>value.role==='codex-runtime'&&value.proof.kind==='spawn'&&value.proof.launchId===saved.id&&
          value.peerId===saved.peerId&&value.native?.pid===saved.pid&&value.native?.startedAt===saved.procStart&&(value.windowsJob||value.posixGroup));
        if(!saved.dedicated||!saved.authenticatedLoopback&&!saved.endpoint.startsWith('unix://')||receipts.length!==1)
          return'专用 Codex 运行时没有单一可核验的启动归属。';
        try{observedThread=await this.unregisteredThread(saved,unregistered.peer);}
        catch(error){return describeError(error);}
        guard?.();commit();await this.clients.get(saved.endpoint)?.close();
      }else{
        const rpc=await this.connect(saved.endpoint);
        if(allowed.size===1){try{await assertCodexRuntimeScope(rpc,[...allowed][0]!);}catch(error){return'托管 App Server 的线程范围或未完成工作尚未核验，保留运行时：'+describeError(error);}}
        else if((await loadedCodexThreads(rpc)).size)return'后台 Codex 里还有会话没卸载（可能还在 Codex 的卸载等待期内），这次没有停止它。';
        guard?.();commit();rpc.close();
      }
    }
    else if(unregistered||saved.dedicated!==true)return'原生后台尚无独占性证明，保留仍存活的启动包装器及其后代。';
    if(!owned.length)return'托管运行时的启动归属尚未核验，保留预约和归属记录。';
    commit();
    for(const value of owned.sort((a,b)=>Number(!!(b.windowsJob||b.posixGroup))-Number(!!(a.windowsJob||a.posixGroup))||b.createdAt-a.createdAt))await releaseOwnedProcess(value,guard);

    guard?.();saved.launchSettled=true;if(saved.kind==='owned')saveManagedRuntime(this.home,saved);
    if(await managedRuntimeState(this.home,saved)!=='dead')return'托管运行时仍有无法核验的进程，保留预约和归属记录。';
    guard?.();if(!this.hasEndpointSibling(saved))this.reportSocketCleanup(await removeOwnedSocket(this.home,saved.endpoint));finish();
    });
  }
  close():void {this.lifetime.abort();this.submissions.pause();this.cancelPreparation?.();this.deferredNative?.finish(false);this.deferredNative=undefined;for(const rpc of this.clients.values())rpc.close();this.clients.clear();this.recycleAcks.clear();this.nativeStates.clear();this.subscriptionOwners.clear();this.ownedRoutes.clear();}
}

export function codexPermission(result:any):Peer['permission']{
  return classifyCodexPermission(codexRuntimeEvidence(result));
}
