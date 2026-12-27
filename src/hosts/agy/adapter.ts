import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import path from 'node:path';
import {probeBrokerOwner} from '../../ipc/broker-owner.js';
import {ownedProcessState} from '../../process/process-stop.js';
import {currentWindowScope,prepareWindowScope} from '../../process/window-scope.js';
import {AgyStartFences,previousUnresolved,verifyAgyPredecessor} from './start-fences.js';
import {agyToolsStatus,updateAgyTool} from './background-tools.js';
import {processIdentity} from '../../process/process.js';
import {neutralEnvironment,neutralEnvironmentAsync} from '../../process/environment.js';
import {BridgeError, DeliveryError} from '../../shared/errors.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {sameDirectory} from '../../shared/files.js';
import type {Endpoint, ModelProfile, Peer} from '../../types.js';
import type {EffectiveModelProfile,HostRuntimeProbe,ProfileApplyOptions,RecommendedProfileField} from '../host-contract.js';
import {VERSION} from '../../version.js';
import type {
  AgyHostOps, AgyMemberScope, AgyNativeReplyInput, AgyNativeReplyReceipt, AgyNativeRequest,
  AgyHeldRecovery,AgyOpenInput, AgyOpenResult, AgyPromptInput, AgyPromptReceipt, AgyReadyState, AgyRoute, AgyRuntimeEvents,
  AgyStopReason, AgyTranscriptRoot, AgyTurnProgress,AgyOpeningHolder,AgyOpeningReceipt,AgyStoppingRoute,AgyStopSubmission,
  AgyCustodyPort,AgyCustodySnapshot,AgyCustodyPrompt,AgyReattachOptions,
} from './contracts.js';
import {pinAgyTranscriptRoot,refreshPinnedTranscriptRoot,verifyPinnedRoot} from './hook-bundle.js';
import {activeModelInput, capabilitiesOf, configOptionsOf, contextUsage, decisionResult, hasModelResponse, knownSessionProfileOptions, modelProgress, offersCompact, permissionOptions, profileOptionsShape, sessionProfileOptions, stopReasonOf, toolActivity,
  type AgyOption} from './protocol.js';
import {AGY_CONTEXT_TARGET, agyContextAllowsCompaction, agyContextPreferences} from './context-policy.js';
import {AgyRuntimeRecords, agyCommandKey, closedAgyRoute, decodeTranscriptRoot, encodeTranscriptRoot, sameAgyHolder, scopeKey, type AgyRuntimeRecord} from './runtime-record.js';
import {AgyRpcError, openAgyStdio, rpcObject, type AgyInbound, type AgyRpcCall} from './stdio.js';
import {AgyAdapterCustody,detached,issueNative,unverified} from './adapter-custody.js';
import {attachHolder,launchHolder,recoveredRuntime,verifyCommand} from './adapter-holder.js';
import type {Runtime,PendingNative,AgyTurnInput} from './adapter-runtime.js';
import {agyHolderBuild} from './holder-process.js';
import {AgyHolderWire,type AgySubmitGuard,type AgyWire,type AgyWireEvent} from './holder-wire.js';
import {pinAgyAcpHost} from './acp-host.js';
import {assertAgyPluginEnabled} from './plugin.js';
import {AGY_RECREATION_USED} from '../../shared/agy-launch-text.js';

const CONTROL_MS = 30000;
const COMPACT_MS = 180000;
const stopCode = (error: unknown): string => error instanceof BridgeError ? error.code : 'agy_unconfirmed';
const hold = (code: string, message: string) => new DeliveryError(code, message);
const unsavedSid=()=>hold('agy_sid_unsaved','Gemini 已返回会话编号，但还没能保存。原会话保留，暂时不再新建。');
const matchesOpening=(record:AgyRuntimeRecord,holder:AgyOpeningHolder)=>record.ownerMode==='acp'&&
  record.generation===holder.generation&&!!holder.process?.startedAt&&record.process?.pid===holder.process.pid&&
  record.process?.startedAt===holder.process.startedAt&&record.process.generationFormat===holder.process.generationFormat;
function resolveOption(runtime:Runtime,category:AgyOption['category'],value:string|number,exact=false){
  const matches=runtime.options.filter(option=>option.category===category),option=matches[0];
  if(!option)return 'missing' as const;
  if(matches.length!==1)return 'ambiguous' as const;
  const id=String(value);
  if(!runtime.profileStale&&option.current===id||option.values.some(choice=>choice.id===id))return{option,value:id};
  if(exact||option.valuesKnown===false)return 'missing' as const;
  const labels=option.values.filter(choice=>choice.name.toLowerCase()===id.toLowerCase());
  if(labels.length===1)return{option,value:labels[0]!.id};
  return labels.length?'ambiguous' as const:'missing' as const;
}

type ProfileStep={field:RecommendedProfileField;option:AgyOption;value:string;recommended:boolean};
const catalogKnown=(runtime:Runtime)=>!!runtime.profileOptionsKnown&&runtime.options.every(option=>option.valuesKnown!==false);
const profilePending=({profileRecovery,custody}:Runtime)=>!!profileRecovery||!!custody&&(!custody.wire.prefixConfirmed||custody.detached);
const profileRejected=(error:unknown)=>error instanceof AgyRpcError&&(error.rpcCode===-32601||error.rpcCode===-32602);
function canSetProfile(runtime:Runtime|undefined):runtime is Runtime{
  return !!runtime&&runtime.enabled&&runtime.state==='ready'&&!runtime.attempt&&!runtime.configuring&&
    !runtime.wire.closed&&!runtime.closing&&!profilePending(runtime);
}


function resolveProfile(runtime:Runtime,profile:ModelProfile,inheritedEffort=false,optional:readonly RecommendedProfileField[]=[]){
  const name=profile.model,parts=name?.match(/^(.+?)\s+\(([^()]+)\)$/);
  let model=name===undefined?undefined:resolveOption(runtime,'model',name);
  let effort=profile.effort===undefined?undefined:resolveOption(runtime,'thought_level',profile.effort);
  let combined=false;
  if(parts&&model==='missing'&&catalogKnown(runtime)){
    const base=resolveOption(runtime,'model',parts[1]!.trim()),level=resolveOption(runtime,'thought_level',parts[2]!.trim());
    if(typeof base==='string')model=base;
    else if(typeof level==='string')model=level;
    else if(!inheritedEffort&&!optional.includes('effort')&&effort&&(typeof effort==='string'||effort.value!==level.value)){
      if(!optional.includes('model'))return{issue:'conflict' as const};
    }else{
      model=base;effort=level;combined=true;
    }
  }
  const resolved:ModelProfile={},steps:ProfileStep[]=[],unavailableRecommendations:RecommendedProfileField[]=[];
  for(const [field,selected] of [['model',model],['effort',effort]] as const){
    if(!selected)continue;
    const recommended=!combined&&optional.includes(field);
    if(typeof selected==='string'){
      if(!recommended)return{issue:selected};
      unavailableRecommendations.push(field);
      continue;
    }
    resolved[field]=selected.value;
    steps.push({...selected,field,recommended});
  }
  return{resolved,combined:combined?resolved:undefined,steps,unavailableRecommendations};
}



function preflightProfile(runtime:Runtime,profile:ModelProfile,inheritedEffort:boolean,optional?:readonly RecommendedProfileField[]){
  const plan=resolveProfile(runtime,profile,inheritedEffort,optional);
  if(!catalogKnown(runtime)&&(!plan.steps?.length||plan.unavailableRecommendations?.length))return;
  return plan;
}

function catalogError(known:boolean,changed:boolean){
  const error=known?hold('agy_profile_unsupported','Gemini 当前会话没有你选的模型设置。'):
    new DeliveryError('agy_profile_unverified','Gemini 的模型选项尚无法识别，继续使用当前会话设置。',true);
  return Object.assign(error,changed?{catalogMiss:false}:{phase:'prepare',catalogMiss:true});
}


function profileLabels(runtime:Runtime,category:AgyOption['category']){
  const labels:string[]=[];
  for(const {id,name} of runtime.options.find(option=>option.category===category)?.values??[]){
    if(name.length>64||name.trim()!==name||!/^[\p{L}\p{N}][\p{L}\p{N} ._+()（）-]*$/u.test(name)||
      /(?:^|[^a-z\d])(?:sk[-_]|gh[opurs]_|github_pat_|AIza|eyJ[\w-]+\.|basic |(?:token|secret|password|api[ _-]?key)[ _-])|[\w+-]{32,}/i.test(name)||
      redactDiagnosticText(name)!==name)continue;
    const selected=resolveOption(runtime,category,name);
    if(typeof selected==='string'||selected.value!==id||labels.includes(name))continue;
    labels.push(name);
    if(labels.length===6)break;
  }
  return labels;
}
const baseUrlVariables = new Set(['GOOGLE_GEMINI_BASE_URL', 'GOOGLE_VERTEX_BASE_URL']);

function configuredBaseUrl(env: NodeJS.ProcessEnv): string | null | undefined {
  const urls = new Set(Object.entries(env).flatMap(([name, value]) =>
    value && baseUrlVariables.has(process.platform === 'win32' ? name.toUpperCase() : name) ? [value] : []));
  return urls.size > 1 ? null : urls.values().next().value;
}

type AgyLauncher = typeof openAgyStdio;

export class AgyAdapter implements AgyHostOps {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly modelWrites=new WeakMap<Runtime,{id:number;options:AgyOption[]}>();
  private readonly openings = new Set<string>();
  private readonly attaching=new Map<string,object>();
  private readonly unsaved = new Map<string,{record:AgyRuntimeRecord;sessionId:string}>();
  private readonly records: AgyRuntimeRecords;
  private readonly fences:AgyStartFences;
  private closed = false;

  constructor(
    readonly home: string,
    private events: AgyRuntimeEvents = {},
    private readonly launch: AgyLauncher = openAgyStdio,
    private readonly readWindowsEnvironment = async (home:string) => (await neutralEnvironmentAsync({NXBRIDGE_HOME:home},true)).env,
  ) {
    this.records = new AgyRuntimeRecords(home);
    this.fences=new AgyStartFences(this.records,home);
  }

  bindRoomEvents(events:AgyRuntimeEvents):void{
    if(this.runtimes.size||this.openings.size)throw hold('agy_open_pending','只能在房间接管原生连接前接入状态回执。');
    this.events=events;
  }


  private flushReceipt(scope:AgyMemberScope):void{
    const key=scopeKey(scope),pending=this.unsaved.get(key);
    if(!pending)return;
    try{
      if(this.records.current(pending.record)){
        this.records.set({...pending.record,sessionId:pending.sessionId,phase:'held',emptyRetryUsed:undefined,recreated:undefined});
      }else{
        const latest=this.records.get(scope);
        if(!latest||!matchesOpening(latest,{...scope,generation:pending.record.generation,process:pending.record.process!})||
          latest.sessionId!==pending.sessionId)
          throw hold('agy_stale_route','Gemini 原会话回执已失去对应的持有者。');
      }
    }catch{throw unsavedSid();}
    this.unsaved.delete(key);
  }

  restoreReceipt(receipt:AgyOpeningReceipt):void{
    const key=scopeKey(receipt),record=this.records.get(receipt),pending=this.unsaved.get(key);
    const live=this.runtimes.get(key);
    if(!record||!matchesOpening(record,receipt)||this.openings.has(key)||
      live&&(!matchesOpening(live.record,receipt)||live.record.sessionId!==receipt.sessionId||record.sessionId!==receipt.sessionId)||
      record.sessionId&&record.sessionId!==receipt.sessionId||
      pending&&(!matchesOpening(pending.record,receipt)||pending.sessionId!==receipt.sessionId))throw unsavedSid();
    if(record.sessionId===receipt.sessionId){this.unsaved.delete(key);return;}
    if(record.phase!=='opening'&&record.phase!=='held')throw unsavedSid();
    this.unsaved.set(key,{record,sessionId:receipt.sessionId});
    this.flushReceipt(receipt);
  }


  private emptyRecord(scope:AgyMemberScope,closed:boolean){
    const key=scopeKey(scope);
    if(this.openings.has(key)||this.runtimes.has(key)||this.unsaved.has(key))return;
    const record=this.records.get(scope);
    if(record?.ownerMode!=='acp'||record.startFence||record.sessionId||record.recreated||!record.process?.startedAt||
      (closed?record.phase!=='closed':record.phase!=='opening'&&record.phase!=='held'))return;
    return record;
  }

  emptyHolder(scope:AgyMemberScope,closed:boolean):AgyOpeningHolder|undefined{
    const record=this.emptyRecord(scope,closed);
    if(record)return{...record.scope,generation:record.generation,process:record.process!};
  }

  closeEmptyHolder(holder:AgyOpeningHolder):boolean{
    const record=this.emptyRecord(holder,false);
    if(!record||!matchesOpening(record,holder))return false;
    this.records.set({...record,phase:'closed',emptyRetryUsed:undefined});
    return true;
  }

  ownedSession(scope:AgyMemberScope):string|undefined{
    this.flushReceipt(scope);
    return this.records.get(scope)?.sessionId;
  }

  ownedExecutable(scope:AgyMemberScope):string|undefined{
    const record=this.runtimes.get(scopeKey(scope))?.record??this.records.get(scope);
    return record?.sessionId&&record.executable||undefined;
  }

  openingGeneration(scope:AgyMemberScope):string|undefined{return this.records.get(scope)?.generation;}

  exhaustedOpening(scope:AgyMemberScope):string|undefined{
    const key=scopeKey(scope);
    if(this.openings.has(key)||this.unsaved.has(key))return;
    const record=this.records.get(scope);
    if(record?.emptyRetryUsed&&!record.startFence&&!record.recreated&&!record.sessionId&&record.ownerMode!=='foreground')return record.generation;
  }

  ownedTranscriptRoot(scope:AgyMemberScope):AgyTranscriptRoot|undefined{
    const live=this.runtimes.get(scopeKey(scope));
    if(live)return live.transcriptRoot;
    const record=this.records.get(scope);
    if(!record?.sessionId)return;
    const decoded=decodeTranscriptRoot(record.transcriptRoot);
    if(decoded)return refreshPinnedTranscriptRoot(decoded);

    return pinAgyTranscriptRoot(path.dirname(agyContextPreferences(process.env).settingsFile));
  }

  ownedProcess(route:AgyRoute){
    const runtime=this.find(route);
    return runtime.record.process?{...runtime.record.process,contained:runtime.wire.contained,executable:runtime.record.executable,
      ...(runtime.customLaunch?{customLaunch:true,expectedNativeImage:runtime.expectedNativeImage,pinnedAcpHost:runtime.pinnedAcpHost}:{})}:undefined;
  }

  async previousProcessState(scope:AgyMemberScope):Promise<'none'|'alive'|'dead'|'unknown'>{
    const key=scopeKey(scope),live=this.runtimes.get(key);
    if(this.openings.has(key))return 'unknown';
    this.flushReceipt(scope);
    const record=this.records.get(scope);
    if(record?.startFence){
      try{await this.fences.release(record);}catch{return 'unknown';}
    }
    if(!record||record.phase==='closed'&&!record.process)return 'none';
    const state=record.process?.startedAt?await ownedProcessState(record.process):'unknown';

    return !this.records.current(record)||state==='dead'&&live&&!live.wire.closed?'unknown':state;
  }

  private route(runtime: Runtime): AgyRoute | undefined {
    const {scope, generation, sessionId} = runtime.record;
    return sessionId ? {...scope, generation, sessionId} : undefined;
  }

  private saveRuntime(runtime:Runtime, changes:Partial<Pick<AgyRuntimeRecord,'phase'|'sessionId'|'emptyRetryUsed'|'recreated'|'recoveryUsed'|'extraRecoveryUsed'|'closeUnverified'|'needsContextRecovery'|'transcriptRoot'>>):void {
    runtime.custody?.check();
    if (this.runtimes.get(scopeKey(runtime.record.scope)) !== runtime||!this.records.current(runtime.record)) {
      throw hold('agy_stale_route', 'AGY 原生会话路由已失效。');
    }
    const record = {...runtime.record,...changes};
    this.records.set(record);
    runtime.record = record;
  }

  private phase(runtime: Runtime, phase: AgyRuntimeRecord['phase'], recovery?:'rearm'): void {
    this.saveRuntime(runtime,{phase,
      ...(phase==='closed'?{closeUnverified:undefined}:{}),
      ...(recovery==='rearm'?{recoveryUsed:undefined,extraRecoveryUsed:undefined}:{})});
    if(phase==='closed')this.reportClosed(runtime.record);
  }

  private reportClosed(record:AgyRuntimeRecord):void{
    const route=closedAgyRoute(record);
    if(route)this.report(()=>this.events.generationClosed?.(route));
  }

  private retire(runtime: Runtime): void {
    const key = scopeKey(runtime.record.scope);
    if (this.runtimes.get(key) === runtime) this.runtimes.delete(key);
  }

  private setState(runtime: Runtime, state: AgyReadyState): void {
    if (state === runtime.state) return;
    runtime.state = state;
    const route = this.route(runtime);
    if (route) this.report(() => this.events.stateChanged?.(route, state));
  }

  private refreshIdle(runtime:Runtime):void{
    if(runtime.opening||runtime.closing||runtime.wire.closed)return;
    if(runtime.native.size){this.setState(runtime,'waiting_user');return;}
    if(runtime.promptSent||runtime.attempt&&!runtime.idleProof){this.setState(runtime,'busy');return;}
    const state=runtime.idleProof&&!runtime.record.closeUnverified&&!runtime.backgroundTools.size?'ready':'held';
    try{
      if(runtime.record.phase!==state)this.phase(runtime,state);
      this.setState(runtime,state);
    }catch{
      this.diagnostic('AGY 活动状态未能写入持久记录。');
      this.setState(runtime,'held');
    }
  }

  private report(callback: () => void | Promise<void>): void {
    try { void Promise.resolve(callback()).catch(() => this.diagnostic('AGY 状态通知处理失败。')); }
    catch { this.diagnostic('AGY 状态通知处理失败。'); }
  }

  private diagnostic(message: string): void {
    try { this.events.diagnostic?.(message); } catch {                      }
  }

  private async control(wire: AgyWire, method: string, params: unknown, onResponse?:(result:unknown)=>void,
    handoff?:true,beforeSubmit?:AgySubmitGuard): Promise<unknown> {
    let call:AgyRpcCall;
    if(wire instanceof AgyHolderWire)call=wire.request(method,params,CONTROL_MS,onResponse,handoff,beforeSubmit);
    else{
      beforeSubmit?.();
      call=wire.request(method,params,CONTROL_MS,onResponse);
    }
    await call.written;
    return call.response;
  }

  private currentRuntime(route:AgyRoute):Runtime|undefined{
    const runtime = this.runtimes.get(scopeKey(route));
    if(runtime&&runtime.record.generation===route.generation&&runtime.record.sessionId===route.sessionId&&
      !runtime.wire.closed&&!runtime.closing)return runtime;
  }

  private find(route: AgyRoute): Runtime {
    const runtime=this.currentRuntime(route);
    if(!runtime)throw hold('agy_stale_route', 'AGY 原生会话路由已失效。');
    return runtime;
  }

  private openResult(runtime: Runtime): AgyOpenResult {
    return {route: this.route(runtime)!, capabilities: runtime.capabilities!, state: runtime.state, permission: runtime.wire.permission,
      ...(runtime.configuredBaseUrl === undefined ? {} : {configuredBaseUrl: runtime.configuredBaseUrl}),
      transcriptRoot: runtime.transcriptRoot};
  }

  async openOwned(input: AgyOpenInput): Promise<AgyOpenResult> {
    const opened=await this.start(input);
    if(!opened)throw previousUnresolved();
    return opened;
  }

  async checkLoginOwned(input:AgyOpenInput):Promise<boolean>{
    const probe={confirmed:false};
    await this.start(input,probe);
    return probe.confirmed;
  }

  private async start(input:AgyOpenInput,probe?:{confirmed:boolean}){
    const key = scopeKey(input.scope);
    if (this.openings.has(key)||this.attaching.has(key)) return Promise.reject(hold('agy_open_pending', 'AGY 会话仍在打开。'));
    const token={};
    this.attaching.set(key,token);
    this.openings.add(key);
    try{return await this.open(input,key,token,probe);}
    finally{
      this.openings.delete(key);
      if(this.attaching.get(key)===token)this.attaching.delete(key);
    }
  }

  private async open(input:AgyOpenInput,key:string,token:object,probe?:{confirmed:boolean}):Promise<AgyOpenResult|undefined>{
    if (this.closed) throw hold('agy_adapter_closed', 'AGY 适配器已关闭。');
    const {scope, expectedSessionId, cwd, executable} = input;
    const custody=!probe&&this.launch===openAgyStdio&&this.events.custody&&probeBrokerOwner(this.home).state!=='missing'
      ?this.events.custody:undefined;
    let foregroundResume:(()=>void)|undefined;
    const check=()=>{
      if(custody&&(!custody.current()||this.attaching.get(key)!==token||this.closed))throw detached();
      foregroundResume?.();
    };
    check();
    const launchKey=input.launchKey??agyCommandKey(input);
    if (!path.isAbsolute(cwd) || !path.isAbsolute(executable)) throw hold('agy_launch_path', 'AGY 启动程序与工作目录须使用绝对路径。');
    input.authorize?.();
    input.signal?.throwIfAborted();
    const live = this.runtimes.get(key);
    if(probe&&(live||expectedSessionId||input.intent!=='create'||input.restoreFrom||input.recreate))throw previousUnresolved();
    if (live && !live.wire.closed) {
      if (!live.capabilities || live.closing || !sameDirectory(live.record.cwd,cwd) || (live.record.launchKey??agyCommandKey(live.record))!==launchKey
        || (expectedSessionId !== undefined && live.record.sessionId !== expectedSessionId)) {
        throw hold('agy_open_conflict', '当前 AGY 托管会话与所请求的启动范围不一致。');
      }
      return this.openResult(live);
    }
    this.flushReceipt(scope);
    const local = this.records.get(scope);
    let launchEnvironment=input.env;
    if(launchEnvironment===undefined&&process.platform==='win32'){
      try{launchEnvironment=await this.readWindowsEnvironment(this.home);}
      catch{throw hold('agy_unavailable','无法读取用于启动 AGY 的 Windows 持久环境。');}
      input.authorize?.();
      input.signal?.throwIfAborted();
    }
    const historical = input.restoreFrom && !local?.sessionId ? this.records.get(input.restoreFrom) : undefined;
    if(input.restoreFrom && !local?.sessionId &&
      (!historical||historical.generation!==input.restoreFrom.generation||historical.sessionId!==input.restoreFrom.sessionId||
        scopeKey(input.restoreFrom)===key||input.restoreFrom.memberId!==scope.memberId)){
      throw hold('agy_session_unverified', 'AGY 的历史成员归属已改变，无法恢复原会话。');
    }
    const empty=local&&!historical&&!local.sessionId&&(local.phase!=='closed'||local.retryDue||local.emptyRetryUsed)?local:undefined;
    if(empty&&(!input.authorizeEmptyRetry||empty.ownerMode==='foreground'||
      !['starting','retrying','opening','held','closed'].includes(empty.phase))){
      throw hold('agy_previous_unresolved', '上一次 AGY 会话操作结果未知，保留原有会话归属。');
    }
    const previous = historical ?? local;
    const previousId = previous?.sessionId;
    if (previous && !sameDirectory(previous.cwd,cwd)||local&&!sameDirectory(local.cwd,cwd)) {
      throw hold('agy_open_conflict', 'AGY 持久会话的工作目录已改变。');
    }
    if (previousId ? input.intent !== 'resume' || (expectedSessionId !== undefined && expectedSessionId !== previousId)
      : input.intent !== 'create' || expectedSessionId !== undefined) {
      throw hold('agy_session_unverified', '无法核验请求恢复的原 AGY 会话。');
    }

    if(!input.restoreFrom&&input.intent==='resume'&&expectedSessionId&&previousId===expectedSessionId&&
      previous?.ownerMode==='foreground'&&previous.phase==='active')
      foregroundResume=input.authorizeForegroundResume?.(previous);
    check();
    if(empty)input.authorizeEmptyRetry!(empty.generation);
    for(const holder of [local,historical]){
      if(!holder)continue;
      if(holder.startFence)await this.fences.release(holder);
      if(!foregroundResume)await verifyAgyPredecessor(holder);
      check();
      input.authorize?.();
      input.signal?.throwIfAborted();
    }

    const base=launchEnvironment??neutralEnvironment({NXBRIDGE_HOME:this.home}).env;
    const env:NodeJS.ProcessEnv={...(input.configureEnvironment?.(base)??base),...(input.extraEnv??{})};

    for(const key of Object.keys(env))
      if(/^NXBRIDGE_AGY_(GLOBAL_PLUGIN|MCP_TOKEN|MCP_SCOPE|HOOK_TOKEN|ACP_INLINE)$/i.test(key))delete env[key];
    const inline=input.mcpServers?.some(server=>server.name==='nxbridge');
    if(inline)env.NXBRIDGE_AGY_ACP_INLINE='1';
    if(input.expectedNativeImage||input.customLaunch||inline){
      await assertAgyPluginEnabled({expectedNativeImage:input.expectedNativeImage,customLaunch:!!input.customLaunch},this.home,cwd,false,env);
      input.authorize?.();
      input.signal?.throwIfAborted();
    }
    const contextPreferences=agyContextPreferences(env);
    await prepareWindowScope();
    check();
    const launchTranscriptRoot=pinAgyTranscriptRoot(path.dirname(contextPreferences.settingsFile));
    let remounted=false;
    for(const holder of [local,historical]){
      if(!holder?.transcriptRoot)continue;
      const match=this.records.matchTranscriptRoot(holder,launchTranscriptRoot);
      if(!match)throw hold('agy_open_conflict','Gemini 的会话目录已改变。');
      remounted||=match==='remounted';
    }
    const checkResumeRoot=()=>{
      if(previousId&&launchTranscriptRoot.ino!==undefined&&!verifyPinnedRoot(launchTranscriptRoot))
        throw hold('agy_open_conflict','恢复期间 Gemini 的会话目录已改变。');
    };
    input.authorize?.();
    input.signal?.throwIfAborted();
    if(empty)input.authorizeEmptyRetry!(empty.generation);
    let reserved:AgyRuntimeRecord|undefined;
    const localCurrent=()=>reserved?this.records.current(reserved):foregroundResume?isDeepStrictEqual(local,this.records.get(scope)):
      local?this.records.current(local):!this.records.get(scope);
    check();
    if(!localCurrent()||historical&&!this.records.current(historical))
      throw hold('agy_previous_unresolved', '退出核验期间 AGY 原生进程已改变，未打开同一会话。');
    if(previous?.sessionId&&!foregroundResume){

      if(previous.phase!=='closed'||previous.closeUnverified||remounted){
        delete previous.closeUnverified;
        previous.phase='closed';

        if(remounted)previous.transcriptRoot=encodeTranscriptRoot(launchTranscriptRoot);
        this.records.set(previous);
      }
      await this.events.generationClosed?.(closedAgyRoute(previous)!);
      input.authorize?.();
      input.signal?.throwIfAborted();
    }
    check();
    if(empty?.recreated&&(!input.recreate||empty.phase!=='retrying'&&!empty.retryDue))
      throw hold('agy_recreation_used',AGY_RECREATION_USED.zh);
    if(input.recreate&&(!local||previousId||!(local.phase==='closed'&&matchesOpening(local,input.recreate)||
      (local.phase==='retrying'||local.retryDue)&&local.recreated)))throw hold('agy_previous_unresolved','Gemini 已经换过会话，这次重新创建的申请不再适用。');
    if(empty?.emptyRetryUsed&&!probe)throw hold('agy_empty_retry_used','上一次创建 Gemini 会话未收到编号，自动重试也未成功。');
    if (this.closed) throw hold('agy_adapter_closed', 'AGY 适配器已关闭。');
    const nativeCwd=previous?.cwd??cwd;
    const saved=previous&&(previous.launchKey??agyCommandKey(previous));
    const launchChanged=!!saved&&saved!==launchKey&&!input.matchesLegacyKey?.(saved);
    const retry=!!input.recreate||!!empty&&(!!empty.retryDue||empty.phase!=='starting');
    let record: AgyRuntimeRecord = {version: 1, ownerMode:'acp', scope, generation: randomUUID(), cwd:nativeCwd, executable, launchKey, phase:retry?'retrying':'starting', sessionId: previousId,
      recreated:input.recreate?true:undefined,
      recoveryUsed:previous?.recoveryUsed,extraRecoveryUsed:previous?.extraRecoveryUsed,needsContextRecovery:previous?.needsContextRecovery,
      transcriptRoot:encodeTranscriptRoot(launchTranscriptRoot)};


    const priorLocal:AgyRuntimeRecord=local??{...record,phase:'closed',sessionId:undefined};
    if(!probe&&!previousId&&local)input.prepareCreate?.(local.generation,record.generation);
    let wire:AgyWire|undefined;
    let runtime: Runtime | undefined;
    let creationReserved=false;
    let openSubmitted = false;
    const initialize={protocolVersion:1,clientCapabilities:this.events.nativeRequest?{elicitation:{form:{}}}:{},
      clientInfo:{name:'nxbridge',version:VERSION}};
    const abort=()=>{
      if(wire instanceof AgyHolderWire&&(!custody?.current()||this.attaching.get(key)!==token||this.closed))wire.detach();
      else if(wire)void wire.close().catch(()=>this.diagnostic('AGY 取消启动后的进程回收尚未确认。'));
    };
    input.signal?.addEventListener('abort',abort,{once:true});
    try {
      const launch={executable,prefix:input.prefix,args:input.args,cwd:nativeCwd,env,home:this.home,addDirs:input.addDirs,authorize:()=>{
        check();input.authorize?.();
      }};
      check();
      input.authorize?.();
      input.signal?.throwIfAborted();
      if(!localCurrent()||historical&&!this.records.current(historical))throw previousUnresolved();
      reserved={...priorLocal,startFence:{generation:record.generation,boot:currentWindowScope(),...(custody?{holder:true}:{})}};
      this.records.set(reserved);
      let owned,childIdentity:Awaited<ReturnType<typeof processIdentity>>|undefined;
      if(custody){
        const holder=await launchHolder({...launch,scope,generation:record.generation,signal:input.signal});
        wire=holder.wire;owned=holder.owned;
      }else{
        wire=await this.launch(launch);
        owned=childIdentity=await processIdentity(wire.child.pid!);
      }
      record = {...record, process: {pid: owned.pid, startedAt: owned.startedAt,generationFormat:owned.generationFormat}};
      check();
      if(foregroundResume)input.authorize?.();
      if(!localCurrent()||historical&&!this.records.current(historical))throw hold('agy_stale_route','启动期间 Gemini 的进程变了，这次结果没有采用。');
      if(probe){

        this.records.set(reserved={...reserved,startFence:{...reserved.startFence!,process:record.process}});
        const hello=await this.control(wire,'initialize',initialize);
        const capabilities=capabilitiesOf(hello);
        const status=rpcObject(hello);
        if(status?.authRequired===true||status?.authenticated===false)throw hold('agy_login_required','Gemini 仍需登录。');
        probe.confirmed=status?.authenticated===true||status?.authRequired===false;
        if(!capabilities.resumeSession&&!capabilities.loadSession)
          throw hold('agy_resume_unsupported','当前 Gemini 版本未协商到持久会话恢复能力。');
        await wire.close();
        check();input.authorize?.();input.signal?.throwIfAborted();
        if(!localCurrent())throw previousUnresolved();
        this.records.set(priorLocal);
        return;
      }
      this.records.set(record);
      runtime = {record, wire, contextPreferences, transcriptRoot: launchTranscriptRoot, configuredBaseUrl: configuredBaseUrl(env), state: 'held', native: new Map(), options: [], enabled: true, closing: false, configuring: false,
        customLaunch:input.customLaunch,expectedNativeImage:input.expectedNativeImage,
        cancelling: false, promptSent: false, opening: true, replaying: true, idleProof: false,
        backgroundTools:new Map(),completedTools:new Set()};
      const current = runtime;
      this.runtimes.set(key, current);
      this.bindWire(current);
      if(custody&&wire instanceof AgyHolderWire){
        current.custody=this.custody(current,wire,custody);
        current.custody.save();
        current.custody.activate();
      }
      if (this.closed) throw hold('agy_adapter_closed', 'AGY 适配器已关闭。');
      input.signal?.throwIfAborted();
      const hello = await this.control(wire,'initialize',initialize,result=>{
        if(current.custody&&result)current.capabilities=capabilitiesOf(result);
      });
      check();
      const capabilities=current.capabilities??capabilitiesOf(hello);
      current.capabilities = capabilities;
      const method = !previousId ? 'session/new' : capabilities.resumeSession ? 'session/resume' : capabilities.loadSession ? 'session/load' : undefined;
      if (!method || (!previousId && !capabilities.resumeSession && !capabilities.loadSession)) {
        throw hold('agy_resume_unsupported', '当前 AGY 版本未协商到持久会话恢复能力。');
      }
      input.authorize?.();
      input.signal?.throwIfAborted();
      if(empty)input.authorizeEmptyRetry!(empty.generation);
      if(historical&&!this.records.current(historical))throw previousUnresolved();
      checkResumeRoot();
      if(method==='session/new'){
        if(!this.records.current(current.record))throw hold('agy_stale_route','提交创建前 Gemini 进程归属已改变。');
        input.beforeCreate?.(record.generation);
        creationReserved=true;
      }
      this.saveRuntime(current,{phase:'opening',emptyRetryUsed:retry?true:undefined});
      if(input.recreate)input.consumeRecreation!();
      current.custody?.save();
      let openedSession:string|undefined;
      current.replaying=method!=='session/new';
      const call = wire.request(method, {cwd:nativeCwd, mcpServers: input.mcpServers ?? [], ...(previousId ? {sessionId: previousId} : {})}, CONTROL_MS,result=>{
        check();

        current.replaying=false;
        const response=rpcObject(result),sessionId=previousId??response?.sessionId;
        if(response&&typeof sessionId==='string'&&sessionId&&
          (!previousId||response.sessionId===undefined||response.sessionId===previousId)){
          openedSession=sessionId;

          if(!previousId){
            let committed:(()=>void)|undefined;
            const receipt={...scope,generation:current.record.generation,process:current.record.process!,sessionId};
            try{committed=input.stageReceipt?.(receipt);}
            catch{this.diagnostic('无法暂存 Gemini 返回的会话编号，继续尝试保存到本机文件。');}
            try{this.saveRuntime(current,{sessionId,emptyRetryUsed:undefined,recreated:undefined});}
            catch(error){
              if(stopCode(error)==='agy_stale_route')throw error;

              current.closing=true;
              this.unsaved.set(key,{record:current.record,sessionId});
              this.flushReceipt(scope);
              committed?.();
              throw error;
            }
            committed?.();
          }

          if(configOptionsOf(response)!==undefined||rpcObject(response.models))this.observeCatalog(current,response);
          current.custody?.save();
          if(current.openingCommands?.sessionId===sessionId)current.compactOffered=current.openingCommands.compact;
          current.openingCommands=undefined;
        }
      });
      openSubmitted = true;
      await call.written;
      const response = rpcObject(await call.response);
      if (!response || !openedSession) {
        throw new DeliveryError('agy_open_unverified', 'AGY 打开回执无法证明目标会话。', true);
      }
      if(input.customLaunch&&input.expectedNativeImage&&wire.contained){
        const identity=childIdentity??await processIdentity(owned.pid);
        if(identity.startedAt!==owned.startedAt)throw unverified();
        current.pinnedAcpHost=await pinAgyAcpHost(identity,input.expectedNativeImage,input.addDirs??[]);
      }
      input.authorize?.();
      input.signal?.throwIfAborted();
      if(historical&&!this.records.current(historical))throw previousUnresolved();
      for(const [requestKey,pending] of current.native)if(pending.request.route.sessionId!==openedSession){
        current.native.delete(requestKey);
        void wire.reject(pending.id,-32602,'Unknown native session.').catch(()=>{});
      }

      if(wire.closed)throw new DeliveryError('agy_disconnected','AGY 打开会话后原生连接已断开。',true);
      checkResumeRoot();
      current.transcriptRoot=refreshPinnedTranscriptRoot(current.transcriptRoot);
      this.saveRuntime(current,{phase:current.backgroundTools.size||current.native.size?'held':'ready',
        transcriptRoot:encodeTranscriptRoot(current.transcriptRoot)});
      check();
      current.idleProof=true;
      current.opening=false;
      current.custody?.save();
      this.refreshIdle(current);
      const route=this.route(current);
      if(route)this.report(()=>this.events.profileOptionsObserved?.(route,{
        ...(/^\d+(?:\.\d+){1,3}$/.test(capabilities.agentVersion??'')?{agentVersion:capabilities.agentVersion}:{}),...profileOptionsShape(response)}));
      this.reportProfile(current);
      return this.openResult(current);
    } catch (error) {
      if(custody&&(!custody.current()||this.attaching.get(key)!==token||this.closed||
        wire instanceof AgyHolderWire&&wire.detached||stopCode(error)==='agy_holder_detached')){
        if(runtime?.custody)runtime.custody.detach();
        else if(wire instanceof AgyHolderWire)wire.detach();
        throw detached();
      }
      let stopped = !wire;
      if (runtime) runtime.closing = true;
      if (wire) {
        try { await wire.close(); stopped = true;runtime?.custody?.retired(); }
        catch { this.diagnostic('AGY 启动失败后的进程回收尚未确认。'); }
      }
      this.runtimes.delete(key);
      const current=runtime?.record??record;
      if(this.unsaved.has(key))throw unsavedSid();
      if(!runtime&&reserved&&localCurrent()){
        if(custody&&!wire)await this.fences.release(reserved);
        else if(stopped)this.records.set(priorLocal);
        else{
          this.fences.retain(record.generation,()=>wire!.close());
          if(record.process)this.records.set({...reserved,startFence:{...reserved.startFence!,process:record.process}});
          throw previousUnresolved();
        }
      }else if(!openSubmitted&&creationReserved){

        if(current.phase==='opening'&&this.records.current(current))this.records.set(record);
      }else if(stopped){
        const rejected=error instanceof AgyRpcError&&([-32601,-32602].includes(error.rpcCode)||
          ['agy_login_required','agy_quota'].includes(error.code));

        const settled=!openSubmitted||rejected&&current.process?.startedAt&&await ownedProcessState(current.process)==='dead';
        if(settled&&this.records.current(current)){
          if(openSubmitted&&!previousId)this.records.set({...current,phase:current.emptyRetryUsed?'held':'closed'});
          else{
            this.records.set(priorLocal);
            if(openSubmitted&&previousId&&!historical&&priorLocal.phase==='closed'&&
              error instanceof AgyRpcError&&error.rpcCode===-32602)input.resumeRejected?.(priorLocal);
          }
        }
      }
      if(previousId&&openSubmitted&&error instanceof AgyRpcError&&error.rpcCode===-32602)
        throw launchChanged?hold('agy_session_not_found_after_reconfig','AGY 新启动程序找不到原会话，未另建会话。'):
          hold('agy_open_unverified','Gemini 未确认原会话，未另建会话。');
      throw error;
    } finally {
      input.signal?.removeEventListener('abort',abort);
    }
  }

  private bindWire(runtime:Runtime):void{
    runtime.wire.onInbound=(message,promptId)=>this.onInbound(runtime,message,promptId);
    runtime.wire.onDisconnect=()=>{void this.onDisconnect(runtime);};
  }

  private custody(runtime:Runtime,wire:AgyHolderWire,port:AgyCustodyPort,snapshot?:AgyCustodySnapshot):AgyAdapterCustody{

    for(const command of wire.snapshot.inFlight)if(command.kind==='request')
      (runtime.profileRecovery??=new Set()).add(command.id);
    const closed=(event:AgyWireEvent)=>{
      if((event.kind==='result'||event.kind==='unknown')&&event.command.kind==='request'){
        if(snapshot&&event.command.id<=wire.snapshot.lastCommand){

          (runtime.profileRecovery??=new Set()).delete(event.command.id);
          runtime.profileStale=true;
          const response=event.kind==='result'?rpcObject(event.value.result):undefined;

          if(configOptionsOf(response)!==undefined||rpcObject(response?.models))this.observeCatalog(runtime,response,!snapshot.sessionId);
          else if(snapshot.sessionId&&!profileRejected(event.value.error))this.unverifiedModel(runtime);
        }else{

          const write=this.modelWrites.get(runtime);
          if(write?.id===event.command.id&&runtime.options===write.options&&!profileRejected(event.value.error))this.unverifiedModel(runtime);
        }
      }
      if(!('closedRequests'in event))return;
      const route=this.route(runtime);
      for(const seq of event.closedRequests){

        if(!snapshot||!route||seq>wire.snapshot.issued||runtime.restoredRequests?.has(seq))continue;
        const key=route.generation+'-'+seq;
        if(!runtime.native.has(key))this.events.nativeRequestClosed?.(route,key,event.kind==='exit'?'disconnected':
          stopReasonOf(event.value.result)==='cancelled'?'cancelled':'completed');
      }
    };
    return new AgyAdapterCustody(wire,runtime,port,()=>{
      runtime.enabled=false;
      this.retire(runtime);
    },closed,snapshot);
  }

  async reattachOwned(snapshot:AgyCustodySnapshot,options:AgyReattachOptions):Promise<AgyOpenResult|undefined>{
    const {scope,generation}=snapshot,key=scopeKey(scope),port=this.events.custody;
    if(!port||this.attaching.has(key)||this.openings.has(key))throw unverified();
    const live=this.runtimes.get(key);
    if(live&&!live.wire.closed){
      if(live.record.generation!==generation||live.custody?.wire.snapshot.access!==options.access)throw unverified();
      return this.openResult(live);
    }
    const token={};
    this.attaching.set(key,token);
    const check=()=>{
      if(this.closed||!port.current()||this.attaching.get(key)!==token)throw detached();
    };
    let wire:AgyHolderWire|undefined,runtime:Runtime|undefined;
    try{
      check();
      const record=this.records.get(scope);
      wire=await attachHolder(this.home,record,snapshot,options,check,value=>port.save(value));
      check();

      if(!record||!this.records.current(record))throw unverified();
      if(!wire)return;
      runtime=recoveredRuntime(record,snapshot,wire);
      this.runtimes.set(key,runtime);
      this.bindWire(runtime);
      runtime.custody=this.custody(runtime,wire,port,snapshot);
      if(!record.sessionId){
        this.saveRuntime(runtime,{sessionId:wire.snapshot.sessionId,emptyRetryUsed:undefined,recreated:undefined});
        port.save({...snapshot,sessionId:wire.snapshot.sessionId});
      }
      await this.restoreCommands(runtime,snapshot,options);
      check();
      if(wire.detached||!this.records.current(runtime.record))throw unverified();
      runtime.state=runtime.native.size?'waiting_user':runtime.attempt?'busy':
        runtime.idleProof&&!record.closeUnverified&&!runtime.backgroundTools.size&&!wire.snapshot.closed?'ready':'held';
      return this.openResult(runtime);
    }catch(error){
      wire?.detach();
      if(runtime)this.retire(runtime);
      throw error;
    }finally{if(this.attaching.get(key)===token)this.attaching.delete(key);}
  }

  private async restoreCommands(runtime:Runtime,snapshot:AgyCustodySnapshot,options:AgyReattachOptions):Promise<void>{
    const custody=runtime.custody!,wire=custody.wire,route=this.route(runtime)!;
    const pending=wire.snapshot.inFlight.find(row=>row.kind==='prompt');
    const prompt=snapshot.prompt??(options.commandId===undefined?undefined:{
      id:options.commandId,origin:options.origin,startedAt:pending?.progress?.at??Date.now(),
    });
    if(options.commandId!==undefined&&prompt?.id!==options.commandId||pending&&pending.id!==prompt?.id)throw unverified();
    const tasks:(()=>void)[]=[];
    const start=(operation:Promise<unknown>)=>{void operation.catch(error=>custody.detach(error));}
    if(prompt){
      const id=prompt.id,proof=await wire.query(id);
      custody.check();
      const input:AgyTurnInput={content:[],origin:prompt.origin,noticeOnly:prompt.noticeOnly,contextRecovery:prompt.contextRecovery,
        beforeSubmit:()=>false,receipt:options.receipt};
      custody.prompt=prompt;
      runtime.attempt=input;
      if(proof.state==='not_received'||proof.state==='unverified'||proof.state==='closed'){
        custody.verifyAbsent(id,async()=>{
          await custody.commit(id,true,()=>options.receipt({state:'not_submitted',code:'agy_not_received'}));
          runtime.attempt=undefined;
          this.refreshIdle(runtime);
        });
      }else{
        verifyCommand(proof,id);
        runtime.promptSent=true;
        runtime.promptActivity=pending?.activity;
        runtime.turnProducedOutput=pending?.producedOutput;
        runtime.turnModelResponse=pending?.modelResponse;
        if(input.origin||input.noticeOnly)runtime.turnProgress=pending?.progress??{kind:'submitted',at:prompt.startedAt};
        tasks.push(()=>start(this.runTurn(route,input,prompt)));
      }
    }

    const prior=new Map(snapshot.requests.map(request=>[request.requestSeq,request]));
    for(const request of wire.snapshot.requests){
      if(request.seq>snapshot.ack||request.replying!==undefined)continue;
      const message=await wire.inbound(request.seq);
      custody.check();
      if(!message)continue;
      const row=prior.get(request.seq);
      if(row){
        this.onInbound(runtime,message,request.promptId,row);
        (runtime.restoredRequests??=new Set()).add(request.seq);
      }
      else tasks.push(()=>this.onInbound(runtime,message,request.promptId));
    }
    for(const reply of options.replies??[]){
      const {commandId:id,requestKey,receipt}=reply;
      const proof=await wire.query(id);
      custody.check();
      const native=runtime.native.get(requestKey);
      if(native){native.writing=true;native.answering=true;}
      if(proof.state==='not_received'||proof.state==='unverified'||proof.state==='closed'){
        custody.verifyAbsent(id,async closed=>{
          await custody.commit(id,true,()=>receipt({state:'not_submitted',code:'agy_not_received'}));

          const pending=runtime.native.get(requestKey);
          if(!closed&&pending){
            pending.answering=false;pending.writing=false;pending.replyId=undefined;
            this.publishNative(runtime,pending);
          }else if(!closed)this.events.nativeRequestClosed?.(route,requestKey,'completed');
        });
      }else{
        verifyCommand(proof,id,{key:requestKey,generation:route.generation});
        tasks.push(()=>{
          custody.track(id);
          start(this.finishReply(runtime,requestKey,id,wire.resume(id).written,receipt));
        });
      }
    }
    runtime.resume=()=>{for(const task of tasks)task();};
  }

  detachOwned(scope:AgyMemberScope):void{
    const key=scopeKey(scope);
    this.attaching.delete(key);
    this.runtimes.get(key)?.custody?.detach();
  }

  needsReplacement(route:AgyRoute):boolean{
    const wire=this.currentRuntime(route)?.custody?.wire;
    return !!wire&&wire.snapshot.buildId!==agyHolderBuild();
  }

  async retireOwned(route:AgyRoute,ended=false):Promise<boolean>{
    const runtime=this.currentRuntime(route);
    if(!runtime?.custody||!this.reconnectReady(route))return false;
    runtime.custody.check();
    runtime.closing=true;
    let stopped=false;
    try{
      stopped=await runtime.custody.wire.retire(ended?route.sessionId:undefined);
      if(!stopped)return false;
      this.phase(runtime,'closed');
      runtime.custody.retired();
      return true;
    }finally{
      if(stopped){this.retire(runtime);this.setState(runtime,'offline');}
      else runtime.closing=false;
    }
  }

  private onDisconnect(runtime: Runtime): Promise<void>|undefined {
    this.finishNative(runtime, 'disconnected');
    if (!runtime.closing) {
      try { if(runtime.record.phase!=='starting'&&runtime.record.phase!=='retrying')this.phase(runtime, 'held'); }
      catch { this.diagnostic('AGY 断连状态未能写入持久记录。'); }
      if(runtime.custody&&runtime.custody.wire.snapshot.access!=='control')return;

      return runtime.wire.close().then(() => {runtime.custody?.retired();this.retire(runtime);}, error=>{
        runtime.custody?.detach(error);
        this.diagnostic('AGY 原生进程回收尚未确认。');
      }).finally(()=>{if(!runtime.custody?.wire.detached)this.setState(runtime,'offline');});
    }
  }

  private finishNative(runtime: Runtime, reason: 'completed' | 'disconnected' | 'cancelled', messageId?: string): void {
    const route = this.route(runtime);
    for (const [key, pending] of runtime.native) {
      if (messageId !== undefined && pending.request.origin?.messageId !== messageId) continue;
      runtime.native.delete(key);
      if (route&&pending.published) this.report(() => this.events.nativeRequestClosed?.(route, key, reason));
    }
  }

  activateOwned(route:AgyRoute):void{
    const current=this.runtimes.get(scopeKey(route));
    if(current?.record.generation===route.generation)current.custody?.check();
    const runtime=this.find(route);
    if(runtime.activeRoute)return;
    runtime.activeRoute=true;
    this.reportProfile(runtime);
    if(runtime.resume){
      const resume=runtime.resume;
      runtime.resume=undefined;
      resume();
      runtime.custody!.activate();
      if(runtime.idleProof&&!runtime.attempt&&runtime.enabled)this.refreshIdle(runtime);
    }
    for(const pending of runtime.native.values())if(!pending.published&&!pending.writing)this.publishNative(runtime,pending);
  }

  turnProgress(route:AgyRoute):AgyTurnProgress|undefined{
    const runtime=this.currentRuntime(route);
    if(runtime?.activeRoute&&runtime.state==='busy'&&runtime.promptSent)return runtime.turnProgress;
  }

  private publishNative(runtime:Runtime,pending:PendingNative):void{
    if(!runtime.activeRoute)return;
    pending.published=true;
    if(runtime.custody){
      runtime.custody.check();
      if(runtime.custody.wire.snapshot.access!=='evidence'){
        try{runtime.custody.registered(this.events.nativeRequest?.(pending.request));}
        catch(error){runtime.custody.detach(error);throw detached();}
      }
    }else this.report(()=>this.events.nativeRequest?.(pending.request));
  }

  private onInbound(runtime:Runtime,message:AgyInbound,promptId?:number,restored?:AgyCustodySnapshot['requests'][number]):void{
    runtime.custody?.check();
    const {wire} = runtime;


    const currentPrompt=runtime.promptSent&&(!runtime.custody||promptId!==undefined&&runtime.custody.prompt?.id===promptId);
    const params = rpcObject(message.params);
    if (message.id === undefined) {
      if (message.method !== 'session/update' || typeof params?.sessionId !== 'string') return;
      const update = rpcObject(params?.update);
      if(params.sessionId!==runtime.record.sessionId){

        if(!runtime.record.sessionId&&runtime.opening&&runtime.record.phase==='opening'&&update?.sessionUpdate==='available_commands_update')
          runtime.openingCommands={sessionId:params.sessionId,compact:offersCompact(update)};
        return;
      }
      if(runtime.promptSent)runtime.promptActivity=true;
      if(update?.sessionUpdate==='available_commands_update')runtime.compactOffered=offersCompact(update);
      if(update?.sessionUpdate==='usage_update'&&currentPrompt&&runtime.attempt?.origin){
        runtime.turnUsage=contextUsage(update);
        const route=this.route(runtime),usage=runtime.turnUsage;
        if(route&&usage&&!runtime.replaying)this.report(()=>this.events.contextUsage?.(route,usage.used));
      }
      if(update?.sessionUpdate==='config_option_update')this.observeCatalog(runtime,update);
      if (!runtime.replaying) {
        const activity=toolActivity(update);
        if(activity&&currentPrompt){
          const route=this.route(runtime);
          if(route)this.report(()=>this.events.toolActivity?.(route));
        }
        const progress=activity?(this.advanceTool(runtime,activity,currentPrompt,message.receivedAt)?'tool':undefined):modelProgress(update);

        if(currentPrompt&&(progress==='response'||progress==='tool'||activity&&update?.sessionUpdate==='tool_call'))runtime.turnProducedOutput=true;
        if(currentPrompt&&progress==='response'&&!runtime.turnModelResponse&&hasModelResponse(update))runtime.turnModelResponse=true;
        if(progress&&currentPrompt&&runtime.turnProgress)runtime.turnProgress={kind:progress,at:Date.now()};
      }
      return;
    }
    const id = message.id;
    const reject=(code:number,text:string)=>{
      if(!runtime.custody||runtime.custody.wire.snapshot.access==='control')
        void issueNative(runtime,()=>wire.reject(id,code,text,message.requestSeq)).catch(()=>{});
    };
    const nativeSession=params?.sessionId;
    const route = this.route(runtime)??(runtime.opening&&runtime.record.phase==='opening'&&typeof nativeSession==='string'&&nativeSession
      ?{...runtime.record.scope,generation:runtime.record.generation,sessionId:nativeSession}:undefined);
    if (!route || nativeSession !== route.sessionId || runtime.closing&&!runtime.guardedClose || runtime.opening&&runtime.record.phase!=='opening') {
      reject(-32602, 'Unknown native session.');
      return;
    }
    if(runtime.promptSent)runtime.promptActivity=true;
    if(runtime.enabled&&currentPrompt&&runtime.attempt&&!runtime.attempt.origin&&!runtime.attempt.noticeOnly&&
      (message.method==='session/request_permission'||message.method==='elicitation/create')){

      const cancelled=message.method==='session/request_permission'?{outcome:{outcome:'cancelled'}}:{action:'cancel'};
      void issueNative(runtime,()=>wire.respond(id,cancelled,message.requestSeq)).catch(()=>this.diagnostic('AGY 压缩请求取消回执未确认。'));
      this.cancelCompaction(runtime);
      return;
    }
    const {requestSeq,receivedAt}=message;
    const requestKey=requestSeq===undefined?randomUUID():route.generation+'-'+requestSeq;
    if(restored&&restored.requestKey!==requestKey)throw unverified();
    const origin=restored?restored.origin??null:currentPrompt?runtime.attempt?.origin??null:null;
    const base={route,requestKey,origin,...(requestSeq!==undefined?{requestSeq,receivedAt}:{})};
    let request: AgyNativeRequest;
    if (message.method === 'session/request_permission') {
      const toolCall = rpcObject(params?.toolCall);
      const options = permissionOptions(params?.options);
      if (!toolCall || !options) {
        reject(-32602, 'Invalid permission request.');
        return;
      }
      request = {...base, kind: 'permission', toolCall, options};
    } else if (message.method === 'elicitation/create') {
      const schema = rpcObject(params?.requestedSchema);
      if (!this.events.nativeRequest || params?.mode !== 'form' || typeof params.message !== 'string'
        || schema?.type !== 'object' || !rpcObject(schema.properties)) {
        reject(-32602, 'Unsupported elicitation request.');
        return;
      }
      request = {...base, kind: 'form', message: params.message, requestedSchema: schema};
    } else {
      reject(-32601, 'Unsupported ACP method.');
      return;
    }
    if ([...runtime.native.values()].some(pending => pending.id === id)) {
      wire.disconnect(new DeliveryError('agy_native_request_reused', 'AGY 原生连接重复使用了未结算的请求标识。', true));
      return;
    }
    const pending={id,request,answering:false,writing:false};
    runtime.native.set(requestKey,pending);
    if(!restored){
      runtime.custody?.save();
      this.refreshIdle(runtime);
      this.publishNative(runtime,pending);
    }
  }

  private advanceTool(runtime:Runtime,tool:NonNullable<ReturnType<typeof toolActivity>>,currentPrompt:boolean,at?:number):boolean{
    runtime.heldRevision=(runtime.heldRevision??0)+1;
    if(!updateAgyTool(runtime.backgroundTools,runtime.completedTools,tool,at))return false;
    if(tool.state!=='terminal'&&currentPrompt&&runtime.attempt&&!runtime.attempt.origin&&!runtime.attempt.noticeOnly)
      this.cancelCompaction(runtime);
    this.refreshIdle(runtime);
    return true;
  }

  sendOwned(route:AgyRoute,input:AgyPromptInput):Promise<AgyPromptReceipt>{
    return this.runTurn(route,input);
  }


  promptInProgress(route:AgyRoute,originMessageId?:string):boolean{
    const runtime=this.currentRuntime(route);
    return !!runtime&&(runtime.state==='busy'||runtime.state==='waiting_user')&&runtime.promptSent&&!!runtime.attempt?.origin&&
      (originMessageId===undefined||runtime.attempt.origin.messageId===originMessageId);
  }

  contextRecoveryNeeded(route:AgyRoute):true|undefined{
    return this.find(route).record.needsContextRecovery;
  }

  async compactIdle(route:AgyRoute,authorize:()=>boolean):Promise<AgyPromptReceipt|undefined>{
    const runtime=this.currentRuntime(route),usage=runtime?.compactUsage;
    if(!runtime||!usage)return;
    runtime.compactUsage=undefined;
    if(runtime.state!=='ready'||runtime.attempt||runtime.configuring||runtime.native.size||runtime.backgroundTools.size||
      runtime.record.needsContextRecovery||!runtime.compactOffered||usage.used<AGY_CONTEXT_TARGET||
      !agyContextAllowsCompaction(runtime.contextPreferences,usage.size))return;
    return this.runTurn(route,{content:[{type:'text',text:'/compact'}],beforeSubmit:authorize,receipt:()=>{}});
  }

  private async runTurn(route:AgyRoute,input:AgyTurnInput,resume?:AgyCustodyPrompt):Promise<AgyPromptReceipt>{
    const runtime = this.find(route);
    if (!resume&&(!runtime.enabled || runtime.state !== 'ready' || runtime.attempt || runtime.configuring || this.needsReplacement(route))) {
      throw hold('agy_not_idle', 'AGY 当前没有已核验的空闲轮次，消息继续排队。');
    }
    if (!resume&&!input.content.length&&!input.noticeOnly) throw hold('agy_empty_prompt', 'AGY 提示缺少内容。');
    if (!runtime.capabilities?.images && input.content.some(block => block.type === 'image')) {
      throw hold('agy_images_unsupported', '当前 AGY 连接未协商原生图片输入。');
    }
    const custody=runtime.custody,compact=!input.origin&&!input.noticeOnly;
    const priorContextRecovery=resume?resume.priorContextRecovery:runtime.record.needsContextRecovery;
    let commandId=resume?.id;
    const deliver=async(value:AgyPromptReceipt)=>{
      if(commandId===undefined||!custody)return input.receipt(value);
      await custody.commit(commandId,value.state!=='submitted',()=>
        resume?.submitted&&value.state==='submitted'?undefined:input.receipt(value));
    };
    runtime.attempt = input;
    if(!resume)runtime.turnUsage=undefined;
    runtime.compactUsage=undefined;
    let call: AgyRpcCall | undefined;
    let stopReason:AgyStopReason|undefined;
    let toolsAtStop=false;
    let admitted=false;
    const onResponse=(result:unknown)=>{
      runtime.promptSent=false;
      stopReason=stopReasonOf(result);
      runtime.recoveryPending=stopReason?undefined:'terminal';

      toolsAtStop=runtime.native.size>0||runtime.backgroundTools.size>0;
      if(stopReason)runtime.backgroundTools.clear();
    };
    const start=async(id?:number):Promise<AgyRpcCall>=>{
      admitted=await input.beforeSubmit(id);
      custody?.check();
      if(custody&&admitted&&id!==custody.wire.nextId){custody.detach(unverified());throw detached();}
      if(!admitted||!input.content.length||this.find(route)!==runtime||!runtime.enabled||runtime.state!=='ready'||compact&&!runtime.compactOffered)
        throw hold('agy_submit_fenced','AGY 投递认领先决条件已经改变。');
      commandId=id;
      this.saveRuntime(runtime,{phase:'active',...(compact?{needsContextRecovery:true}:{})});
      runtime.idleProof=false;
      runtime.promptActivity=false;
      runtime.turnProducedOutput=false;
      runtime.turnModelResponse=undefined;
      runtime.completedTools.clear();
      runtime.promptSent=true;
      const startedAt=Date.now();
      if(!compact)runtime.turnProgress={kind:'submitted',at:startedAt};
      if(id!==undefined&&custody){
        custody.prompt={id,origin:input.origin,noticeOnly:input.noticeOnly,contextRecovery:input.contextRecovery,
          priorContextRecovery,startedAt};
        custody.save();
      }
      try{
        const call=runtime.wire.request('session/prompt',{sessionId:route.sessionId,prompt:input.content},
          compact?COMPACT_MS:undefined,onResponse);
        if(id!==undefined)custody!.track(id);
        return call;
      }catch(error){
        runtime.promptSent=false;
        runtime.idleProof=true;
        this.saveRuntime(runtime,{phase:'ready',needsContextRecovery:priorContextRecovery});
        throw error;
      }
    };
    try{
      if(resume){
        custody!.track(resume.id);
        call=custody!.wire.resume(resume.id,onResponse);
      }else call=await (custody?custody.claim(start):start());
      this.setState(runtime,runtime.native.size?'waiting_user':'busy');

      const written = await call.written.then(() => true, () => false);
      if (written) {
        try { await deliver({state:'submitted'}); }
        catch(error){if(custody)throw error;this.diagnostic('AGY 提交回执暂未结算，继续等待原生终止回执。'); }
      }
      await call.response;
      if(!stopReason)throw new DeliveryError('agy_stop_unverified','AGY 未返回可核验的轮次结束原因。',true);
      runtime.idleProof = true;

      if(runtime.record.recoveryUsed&&!runtime.wire.closed&&!runtime.closing){
        try{this.phase(runtime,runtime.record.phase,'rearm');}
        catch{this.diagnostic('AGY 已结束轮次的恢复配额未能写入持久记录。');}
      }
      const observed = {state: 'observed', stopReason,producedOutput:Boolean(runtime.turnProducedOutput),
        ...(runtime.turnModelResponse===true?{modelResponse:true as const}:{})} as const;
      this.finishNative(runtime, stopReason === 'cancelled' ? 'cancelled' : 'completed', input.origin?.messageId);
      await deliver(observed);
      if(input.origin&&stopReason!=='refusal'&&stopReason!=='cancelled'&&this.currentRuntime(route)===runtime){
        if(input.contextRecovery&&priorContextRecovery){
          try{this.saveRuntime(runtime,{needsContextRecovery:undefined});}
          catch{this.diagnostic('AGY 恢复上下文回执尚未写入持久记录。');}
        }
        if(!toolsAtStop&&!runtime.native.size&&!runtime.backgroundTools.size)runtime.compactUsage=runtime.turnUsage;
      }
      return observed;
    } catch (error) {
      if(custody?.detached||stopCode(error)==='agy_holder_detached')throw detached();
      if (!call){
        if(admitted){await deliver({state:'not_submitted',code:stopCode(error)});custody?.save();}
        throw error;
      }
      const nativeError=error instanceof AgyRpcError?error:undefined;
      const providerError=nativeError?.providerErrorFor(this.readObservedProfile(runtime)?.model);
      const live=this.currentRuntime(route)===runtime;
      const noActive=!runtime.backgroundTools.size&&!runtime.native.size;

      if(custody&&stopCode(error)==='agy_not_received'){
        runtime.idleProof=true;
        const receipt={state:'not_submitted',code:'agy_not_received'} as const;
        await deliver(receipt);
        return receipt;
      }
      const notProcessed=noActive&&!runtime.promptActivity&&(nativeError?.rpcCode===-32601||nativeError?.rpcCode===-32602);
      const providerIdle=noActive&&providerError!==undefined;
      if(live&&(notProcessed||providerIdle)){
        runtime.idleProof=true;
        runtime.recoveryPending=undefined;
      }else if(live){
        if(compact)runtime.recoveryPending='compact';
        try { this.phase(runtime, 'held'); }
        catch { this.diagnostic('AGY 未确认轮次无法写入持久记录。'); }
        this.setState(runtime, 'held');
      }
      const code=providerError?.code??stopCode(error);
      if(notProcessed){
        if(compact&&live){
          try{this.saveRuntime(runtime,{needsContextRecovery:priorContextRecovery});}
          catch{this.diagnostic('AGY 压缩未提交的回执尚未写入持久记录。');}
        }
        const receipt={state:'not_processed',code} as const;
        await deliver(receipt);
        return receipt;
      }
      const imageRejection=nativeError?.imageRejection;
      const recoveryPossible=!runtime.wire.closed&&this.recoveryState(runtime)==='available';
      const receipt = {state: 'unknown',code,producedOutput:Boolean(runtime.turnProducedOutput),...(imageRejection?{imageRejection}:{}),
        ...(providerError?{providerError}:{}),
        ...(recoveryPossible?{recoveryPossible:true as const}:{}),...(live&&providerIdle?{retryReady:true as const}:{})} as const;
      await deliver(receipt);
      return receipt;
    } finally {
      if (runtime.attempt === input) {
        runtime.promptSent = false;
        runtime.turnProgress=undefined;
        runtime.turnUsage=undefined;
        runtime.attempt = undefined;
        runtime.cancelling = false;
        this.refreshIdle(runtime);
      }
    }
  }

  async answerNative(route:AgyRoute,requestKey:string,input:AgyNativeReplyInput):Promise<AgyNativeReplyReceipt>{
    const runtime=this.find(route),pending=runtime.native.get(requestKey),custody=runtime.custody;
    if(!pending?.published||pending.answering||runtime.cancelling||custody?.wire.snapshot.access==='evidence')
      throw hold('agy_native_stale','AGY 原生请求已结束或正在结算。');
    const response=decisionResult(pending.request,input.decision);
    const withdraw=custody?.wire.snapshot.access==='departed';
    if(withdraw&&(input.decision.kind==='permission'?input.decision.outcome!=='cancelled':input.decision.action!=='cancel'))
      throw hold('agy_native_stale','离房后不能再作出原生决定。');
    pending.answering=true;
    const start=async(id?:number)=>{
      const current=()=>runtime.native.get(requestKey)===pending&&!runtime.cancelling&&this.currentRuntime(route)===runtime;
      if(!current()||!await input.beforeSubmit(id))throw hold('agy_native_stale','AGY 原生请求已失去提交资格。');
      custody?.check();
      if(custody&&id!==custody.wire.nextId){custody.detach(unverified());throw detached();}
      if(!current()){
        if(custody&&id!==undefined&&!runtime.native.has(requestKey))
          return{id,written:Promise.reject(new DeliveryError('agy_not_received','原生请求已经结束。'))};
        if(custody){custody.detach();throw detached();}
        throw hold('agy_native_stale','AGY 原生请求已失去提交资格。');
      }
      pending.writing=true;
      if(custody&&id!==undefined){
        pending.replyId=id;
        custody.save();
        custody.track(id);
      }
      return{id,written:withdraw?custody.wire.withdraw(pending.request.requestSeq!):
        runtime.wire.respond(pending.id,response,pending.request.requestSeq)};
    };
    try{
      const {id,written}=await (custody?custody.claim(start):start());
      return await this.finishReply(runtime,requestKey,id,written,input.receipt);
    }finally{pending.answering=false;}
  }

  private async finishReply(runtime:Runtime,requestKey:string,id:number|undefined,written:Promise<void>,
    report:AgyNativeReplyInput['receipt']):Promise<AgyNativeReplyReceipt>{
    let receipt:AgyNativeReplyReceipt;
    try{
      await written;
      receipt={state:'submitted'};
    }catch(error){
      if(runtime.custody?.detached||stopCode(error)==='agy_holder_detached')throw detached();
      if(runtime.custody&&['agy_holder_fenced','agy_frame_limit'].includes(stopCode(error))){
        runtime.custody.detach();
        throw detached();
      }
      receipt={state:stopCode(error)==='agy_not_received'?'not_submitted':'unknown',code:stopCode(error)};
    }
    runtime.native.delete(requestKey);
    if(id!==undefined&&runtime.custody)await runtime.custody.commit(id,true,()=>report(receipt));
    else await report(receipt);
    if(receipt.state==='not_submitted')this.events.nativeRequestClosed?.(this.route(runtime)!,requestKey,'completed');
    this.refreshIdle(runtime);
    return receipt;
  }

  async cancelOwned(route: AgyRoute): Promise<void> {
    const runtime = this.find(route);
    if (!runtime.promptSent || runtime.cancelling) throw hold('agy_no_active_prompt', '当前 AGY 连接没有可取消的活动提示。');
    runtime.cancelling = true;
    const cancel=issueNative(runtime,()=>runtime.wire.notify('session/cancel',{sessionId:route.sessionId}));
    await Promise.all([cancel, this.cancelNativeRequests(runtime, route, runtime.attempt?.origin?.messageId)]);
  }

  private cancelCompaction(runtime:Runtime):void{
    const route=this.route(runtime);
    if(route&&!runtime.cancelling)void this.cancelOwned(route).catch(()=>this.diagnostic('AGY 压缩轮次取消尚未确认。'));
  }

  private async cancelNativeRequests(runtime: Runtime, route: AgyRoute, messageId?: string): Promise<void> {
    const writes: Promise<void>[] = [];
    for (const pending of runtime.native.values()) {
      if (messageId !== undefined && pending.request.origin?.messageId !== messageId) continue;
      const key = pending.request.requestKey;
      runtime.native.delete(key);
      if(pending.published){
        if(!pending.writing)writes.push(issueNative(runtime,()=>runtime.wire.respond(pending.id,
          pending.request.kind==='permission'?{outcome:{outcome:'cancelled'}}:{action:'cancel'},pending.request.requestSeq)));
        this.report(() => this.events.nativeRequestClosed?.(route, key, 'cancelled'));
      }
    }
    await Promise.all(writes);
  }

  async stopNotReceived(route:AgyStoppingRoute):Promise<boolean>{
    const {command,process}=route;
    const runtime=this.currentRuntime(route),custody=runtime?.custody,wire=custody?.wire;

    if(!runtime||!custody||!wire?.holder||!process||!command?.holder||custody.detached||wire.snapshot.access==='control'||
      !Number.isSafeInteger(command.lease)||command.lease<1||wire.snapshot.lease<=command.lease||
      wire.nextId!==command.id||wire.snapshot.sessionId!==route.sessionId||
      wire.holder.pid!==command.holder.pid||wire.holder.startedAt!==command.holder.startedAt||
      wire.holder.generationFormat!==command.holder.generationFormat||
      runtime.record.process?.pid!==process.pid||runtime.record.process.startedAt!==process.startedAt||
      runtime.record.process.generationFormat!==process.generationFormat)return false;
    const proof=await wire.query(command.id);
    return proof.state==='not_received'&&proof.id===command.id&&proof.generation===route.generation&&
      proof.lease===wire.snapshot.lease&&!custody.detached&&this.currentRuntime(route)===runtime;
  }

  async closeOwned(route: AgyRoute,options?:{handoff:true;beforeSubmit?:(submission:AgyStopSubmission)=>void}): Promise<void> {
    const runtime = this.find(route);
    if (!runtime.capabilities?.closeSession) throw hold('agy_close_unsupported', '当前 AGY 连接未协商原生会话关闭。');
    const wire=runtime.custody?.wire;
    if(wire&&wire.snapshot.access!=='control')throw unverified();
    runtime.closing = true;
    let submitted=!options?.beforeSubmit;
    if(submitted)runtime.enabled=false;
    try {
      this.phase(runtime, 'held');
      await this.cancelNativeRequests(runtime, route);
      await this.closeSession(runtime,route,options?.handoff?()=>{
        options.beforeSubmit?.({command:wire?.holder?{holder:wire.holder,lease:wire.snapshot.lease,id:wire.nextId}:undefined});
        runtime.custody?.check();
        submitted=true;
        runtime.enabled=false;
      }:undefined);

      if(!options?.handoff){
        await runtime.wire.close();
        this.phase(runtime, 'closed');
      }
    }catch(error){
      if(options?.beforeSubmit&&wire&&stopCode(error)==='agy_not_received'){

        submitted=false;
      }
      throw error;
    } finally {
      if(submitted){
        await runtime.wire.close();
        runtime.custody?.retired();
        this.setState(runtime, 'offline');
        this.retire(runtime);
      }else{

        runtime.closing=false;
        if(runtime.custody)runtime.custody.detach();
        else if(runtime.wire.closed)await this.onDisconnect(runtime);
        else this.refreshIdle(runtime);
      }
    }
  }

  private async closeSession(runtime:Runtime,route:AgyRoute,beforeSubmit?:()=>void):Promise<void>{

    const result=rpcObject(await issueNative(runtime,()=>{
      beforeSubmit?.();
      return this.control(runtime.wire,'session/close',{sessionId:route.sessionId},undefined,beforeSubmit?true:undefined);
    }));
    if(!result)
      throw new DeliveryError('agy_close_unverified','AGY 未返回可核验的会话关闭回执。',true);
  }

  private heldRecoveryRuntime(route:AgyRoute):Runtime|undefined{
    const runtime=this.currentRuntime(route);
    if(runtime?.state==='held'&&runtime.enabled&&!runtime.attempt&&!runtime.configuring)return runtime;
  }

  private recoveryState(runtime:Runtime):AgyHeldRecovery|undefined{
    if(runtime.record.closeUnverified)return 'agy_recovery_close_unverified';
    if(runtime.native.size||runtime.custody?.settlingAbsent)return;
    if(runtime.recoveryPending==='config_unverified')return 'agy_recovery_config_unverified';
    if(runtime.backgroundTools.size)return 'agy_recovery_active_tools';
    if(!runtime.recoveryPending)return;
    if(!runtime.capabilities?.closeSession)return 'agy_recovery_close_unsupported';
    if(runtime.record.recoveryUsed)return 'agy_recovery_already_used';
    return 'available';
  }

  heldRecovery(route:AgyRoute):AgyHeldRecovery|undefined{
    const runtime=this.heldRecoveryRuntime(route);return runtime&&this.recoveryState(runtime);
  }

  heldTools(route:AgyRoute){
    const runtime=this.heldRecoveryRuntime(route);
    if(runtime)return agyToolsStatus(runtime.backgroundTools);
  }

  async verifyHeldIdle(route:AgyRoute,authorize:()=>boolean):Promise<boolean>{
    const runtime=this.heldRecoveryRuntime(route);
    if(!runtime||runtime.record.closeUnverified||runtime.recoveryPending==='config_unverified'||
      !this.noActiveCommand(runtime)||!authorize())return false;
    const revision=runtime.heldRevision;
    if(!await runtime.custody?.wire.verifyIdle(route.sessionId)||runtime!==this.heldRecoveryRuntime(route)||
      runtime.heldRevision!==revision||!this.noActiveCommand(runtime)||!authorize())return false;

    runtime.backgroundTools.clear();
    runtime.recoveryPending=undefined;
    runtime.idleProof=true;
    runtime.custody?.save();
    this.refreshIdle(runtime);
    return true;
  }

  canRetryHeld(route:AgyRoute):boolean{
    const runtime=this.heldRecoveryRuntime(route);
    if(!runtime||runtime.record.ownerMode!=='acp'||runtime.record.extraRecoveryUsed||runtime.recoveryPending!=='terminal'||
      this.recoveryState(runtime)!=='agy_recovery_already_used'||!this.reconnectReady(route))return false;
    try{
      const record=this.records.get(route);
      return sameAgyHolder(runtime.record,record)&&record.phase==='held'&&!!record.recoveryUsed&&!record.extraRecoveryUsed;
    }catch(error){
      if(error instanceof BridgeError&&error.code==='agy_record_unverified')return false;
      throw error;
    }
  }

  async recoverHeld(route:AgyRoute,authorize:()=>void,extra=false):Promise<boolean>{
    const runtime=this.heldRecoveryRuntime(route);
    if(!runtime||runtime.custody?.wire.quiet===false||!this.reconnectReady(route)||
      !(extra?this.canRetryHeld(route):this.recoveryState(runtime)==='available'))return false;
    authorize();
    try{
      if(!await this.guardedClose(runtime,route,extra?'extra':'auto'))return false;
    }
    catch(error){
      runtime.closing=false;
      runtime.guardedClose=false;

      if(runtime.wire.closed)await this.onDisconnect(runtime);
      throw error;
    }
    runtime.enabled=false;
    try{
      await runtime.wire.close();
      this.phase(runtime,'closed');
      runtime.custody?.retired();
    }finally{
      this.setState(runtime,'offline');
      this.retire(runtime);
    }
    return true;
  }


  private async guardedClose(runtime:Runtime,route:AgyRoute,mode:'auto'|'extra'|'manual'):Promise<boolean>{
    const {recoveryUsed,extraRecoveryUsed}=runtime.record,prior=runtime.recoveryPending;
    this.saveRuntime(runtime,{phase:'held',closeUnverified:true,
      recoveryUsed:mode==='auto'?true:recoveryUsed,extraRecoveryUsed:mode==='extra'?true:extraRecoveryUsed});
    runtime.recoveryPending=undefined;
    runtime.custody?.save();
    runtime.closing=runtime.guardedClose=true;
    try{
      const wire=runtime.wire;
      const call=wire instanceof AgyHolderWire?wire.closeSessionIfQuiet(route.sessionId,CONTROL_MS):
        wire.request('session/close',{sessionId:route.sessionId},CONTROL_MS);
      await call.written;
      const result=rpcObject(await call.response);
      if(!result||result.sessionId!==undefined&&result.sessionId!==route.sessionId)
        throw new DeliveryError('agy_close_unverified','还没确认 Gemini 已经关闭。',true);
      runtime.guardedClose=false;
      return true;
    }catch(error){
      runtime.closing=runtime.guardedClose=false;
      if(stopCode(error)!=='agy_not_received')throw error;
      this.saveRuntime(runtime,{closeUnverified:undefined,recoveryUsed,extraRecoveryUsed});
      runtime.recoveryPending=prior;
      runtime.custody?.save();
      this.refreshIdle(runtime);
      return false;
    }
  }

  async disconnectOwned(route:AgyRoute):Promise<void>{
    const runtime=this.find(route);
    if(runtime.state==='ready'&&!runtime.attempt&&!runtime.configuring&&runtime.capabilities?.closeSession)
      return this.closeOwned(route);
    runtime.closing=true;
    runtime.enabled=false;
    try{
      this.phase(runtime,'held');
      this.finishNative(runtime,'cancelled');
    }finally{
      await runtime.wire.close();
      runtime.custody?.retired();
      this.setState(runtime,'offline');
      this.retire(runtime);
    }
  }

  reconnectReady(route:AgyRoute,profileOwner?:()=>void):boolean{
    const runtime=this.currentRuntime(route);
    return !!runtime&&this.noActiveCommand(runtime,profileOwner)&&!runtime.backgroundTools.size;
  }

  private noActiveCommand(runtime:Runtime,profileOwner?:()=>void){
    return !runtime.custody?.settlingAbsent&&!runtime.custody?.prompt&&
      !runtime.promptSent&&!runtime.attempt&&(!runtime.configuring||runtime.configuring===profileOwner)&&
      !runtime.opening&&!runtime.cancelling&&!runtime.closing&&
      !runtime.native.size;
  }

  rearmReady(route:AgyRoute):boolean{
    const runtime=this.currentRuntime(route);
    if(!runtime?.enabled||!this.noActiveCommand(runtime)||agyToolsStatus(runtime.backgroundTools)?.stale===false)return false;
    const wire=runtime.custody?.wire;
    return !wire||wire.quiet&&!!(wire.snapshot.guardedRearm||runtime.idleProof&&!runtime.backgroundTools.size||
      !runtime.record.closeUnverified&&runtime.capabilities?.closeSession);
  }

  async rearmOwned(scope:AgyMemberScope,authorize:()=>void,expectedSessionId?:string,emptyGeneration?:string):Promise<boolean>{
    this.flushReceipt(scope);
    const record=this.records.get(scope),runtime=this.runtimes.get(scopeKey(scope));
    if(!record)return expectedSessionId===undefined&&!emptyGeneration;
    if(record.startFence)await this.fences.release(record);
    if(record.sessionId!==expectedSessionId||!record.sessionId&&
      (!emptyGeneration||this.exhaustedOpening(scope)!==emptyGeneration||runtime))return false;
    const route=runtime&&this.route(runtime);
    if(runtime&&(!route||!this.rearmReady(route)||!sameAgyHolder(runtime.record,record)))return false;
    authorize();
    let retiring=false;
    try{

      if(runtime&&route){
        this.phase(runtime,'held');
        const {wire}=runtime;
        if(wire instanceof AgyHolderWire){
          if(wire.snapshot.guardedRearm){
            runtime.closing=runtime.guardedClose=true;
            await wire.rearm(route.sessionId);
          }else if(runtime.idleProof&&!runtime.backgroundTools.size){

            runtime.closing=runtime.guardedClose=true;
            if(!await wire.retire())return false;
          }else{
            if(record.closeUnverified||!runtime.capabilities?.closeSession||!await this.guardedClose(runtime,route,'manual'))return false;
            await wire.close();
          }
        }else{
          runtime.closing=true;
          await wire.close();
        }
        retiring=true;
        runtime.enabled=false;
        runtime.custody?.retired();
      }
      const held=runtime?.record??record;
      if((record.phase!=='closed'||record.ownerMode==='foreground'||record.closeUnverified)&&
        (!record.process?.startedAt||await ownedProcessState(record.process)!=='dead'))return false;
      authorize();
      if(!this.records.current(held))return false;
      const closed={...held,phase:'closed' as const,emptyRetryUsed:undefined,recoveryUsed:undefined,extraRecoveryUsed:undefined,closeUnverified:undefined};
      this.records.saveWithRootEvidence(closed);
      this.reportClosed(closed);
      return true;
    }catch(error){
      if(stopCode(error)==='agy_not_received')return false;
      throw error;
    }finally{
      if(runtime){
        if(retiring||runtime.wire.closed){this.setState(runtime,'offline');this.retire(runtime);}
        else{runtime.closing=runtime.guardedClose=false;this.refreshIdle(runtime);}
      }
    }
  }

  private forPeer(peer: Peer, endpoint?: Endpoint): Runtime | undefined {
    const candidates = [...this.runtimes.values()].filter(runtime => runtime.record.scope.memberId === peer.id
      && runtime.record.sessionId === peer.sessionId && (!endpoint?.runtimeId || runtime.record.generation === endpoint.runtimeId));
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  async probe(peer: Peer, endpoint?: Endpoint): Promise<HostRuntimeProbe> {
    const runtime = this.forPeer(peer, endpoint);
    if (!runtime || runtime.wire.closed) return {state: 'unknown', reasons: ['agy_disconnected'], checked_at: Date.now()};
    return {state: runtime.state === 'held' ? 'blocked' : 'reachable', reasons: runtime.state === 'held' ? ['agy_idle_unverified'] : [],
      checked_at: Date.now(), nativeState: 'alive', threadConfirmed: true};
  }

  modelProfile(peer: Peer, purpose?:'provider'): ModelProfile {
    const runtime=this.forPeer(peer),profile:ModelProfile=this.readObservedProfile(runtime)??{};
    if(purpose==='provider'&&(runtime?.modelUnverified||runtime?.profileRecovery))delete profile.model;
    return profile;
  }


  readProfile(peer:Peer,endpoint:Endpoint):ModelProfile|undefined{
    if(!endpoint.runtimeId||endpoint.active===false||endpoint.mode&&endpoint.mode!=='agy-acp')return;
    const runtime=this.forPeer(peer,endpoint);
    if(!runtime?.enabled||runtime.opening||runtime.configuring||runtime.profileStale||runtime.modelUnverified||profilePending(runtime))return;
    return this.readObservedProfile(runtime);
  }


  profilePlan(peer:Peer,endpoint:Endpoint,profile:ModelProfile,inheritedEffort=false,optional:readonly RecommendedProfileField[]=[]){
    const runtime=this.forPeer(peer,endpoint);
    if(!canSetProfile(runtime))return;
    const plan=preflightProfile(runtime,profile,inheritedEffort,optional);
    if(!plan)return;
    const {combined,resolved}=plan;
    return{combined,available:!!resolved,resolved};
  }

  profileChoices(peer:Peer,endpoint:Endpoint,profile:ModelProfile,inheritedEffort=false){
    const runtime=this.forPeer(peer,endpoint);
    if(!runtime||!catalogKnown(runtime)||runtime.profileStale||runtime.wire.closed||runtime.closing||profilePending(runtime))return;
    return{model:profileLabels(runtime,'model'),effort:profileLabels(runtime,'thought_level'),issue:resolveProfile(runtime,profile,inheritedEffort).issue};
  }

  roomProfile(peer:Peer,endpoint:Endpoint):(ModelProfile & {inputModalities?:readonly string[]})|undefined {
    const runtime=this.forPeer(peer,endpoint),profile=this.readObservedProfile(runtime);
    if(!profile||!runtime)return;
    if(runtime.modelUnverified)return {...profile,model:undefined};
    const inputModalities=activeModelInput(runtime.options);
    return inputModalities?{...profile,inputModalities}:profile;
  }

  private invalidateProvider(runtime:Runtime):void{
    const route=this.route(runtime);
    if(runtime.activeRoute&&route&&this.currentRuntime(route)===runtime)this.report(()=>this.events.providerInvalidated?.(route));
  }

  private unverifiedModel(runtime:Runtime):void{
    if(runtime.modelUnverified)return;
    runtime.modelUnverified=true;
    this.invalidateProvider(runtime);
  }

  private observeCatalog(runtime:Runtime,value:unknown,publish=true):void{
    if(runtime.profileRecovery?.size){

      const model=sessionProfileOptions(value).find(option=>option.category==='model')?.current;
      if(model&&runtime.options.some(option=>option.category==='model'&&option.current!==model))this.invalidateProvider(runtime);
      return;
    }

    runtime.profileOptionsKnown=knownSessionProfileOptions(value);
    this.observeOptions(runtime,sessionProfileOptions(value),publish);
  }
  private observeOptions(runtime:Runtime,options:AgyOption[],publish=true):void{
    const model=runtime.options.find(option=>option.category==='model')?.current;
    const current=options.find(option=>option.category==='model')?.current;
    if(options.some(option=>runtime.options.find(previous=>previous.id===option.id)?.current!==option.current)){
      runtime.compactUsage=undefined;
      runtime.turnUsage=undefined;
    }
    runtime.options=options;
    if(options.length)runtime.profileRecovery=undefined;
    runtime.profileStale=!!runtime.profileRecovery;
    if(current!==undefined)runtime.modelUnverified=false;
    if(model!==undefined&&model!==current)this.invalidateProvider(runtime);
    if(publish)this.reportProfile(runtime);
  }

  private reportProfile(runtime:Runtime):void{
    if(runtime.profileRecovery||runtime.custody&&(runtime.custody.detached||runtime.custody.wire.snapshot.access!=='control'))return;
    if(runtime.custody?.wire.prefixConfirmed===false){

      const {options}=runtime;
      runtime.reportProfileAfterReplay=()=>{if(runtime.options===options)this.reportProfile(runtime);};
      return;
    }
    const route=this.route(runtime),profile=this.readObservedProfile(runtime);
    if(!runtime.activeRoute||!route||!profile||this.currentRuntime(route)!==runtime)return;

    if(runtime.configuring){
      try{runtime.configuring();}catch{return;}
    }
    this.report(()=>this.events.profileObserved?.(route,profile));
  }

  private readObservedProfile(runtime:Runtime|undefined):ModelProfile|undefined{
    if(!runtime||runtime.wire.closed||runtime.closing)return;
    const options=runtime.options;
    return {model: options?.find(option => option.category === 'model')?.current, effort: options?.find(option => option.category === 'thought_level')?.current};
  }

  async setProfile(peer: Peer, endpoint: Endpoint, profile: ModelProfile, guard: () => void, application:ProfileApplyOptions={}): Promise<Omit<EffectiveModelProfile,'serviceTier'>> {
    const runtime = this.forPeer(peer, endpoint);
    if (!canSetProfile(runtime)) {
      throw hold('agy_profile_busy', 'Gemini 模型设置需要已核验的空闲会话。');
    }
    if (profile.serviceTier !== undefined) throw hold('agy_profile_unsupported', 'Gemini 未协商服务档位设置。');
    const plan=preflightProfile(runtime,profile,false,application.optionalRecommendations);
    if(!plan?.steps)throw catalogError(!!plan,false);
    const {steps,unavailableRecommendations=[]}=plan;
    runtime.configuring = guard;
    let changed=false,submitted=false;
    const checkResult=()=>{
      guard();
      if(this.forPeer(peer,endpoint)!==runtime)throw hold('session_changed','Gemini 设置回执所属的连接已改变。');
    };
    try {
      const verified: {id:string;category:AgyOption['category'];value:string}[] = [];
      const checkReadback=()=>{
        for(const {id,category,value} of verified){
          const echoed=runtime.options.find(option=>option.id===id&&option.category===category);
          if(!echoed)throw new DeliveryError('agy_profile_unverified','Gemini 没有返回当前的模型设置。',true);
          if(echoed.current!==value)throw hold('agy_profile_unapplied','Gemini 回报的实际设置和你选的不一样。');
        }
      };
      for(const step of steps){

        const category=step.option.category;
        const selected=changed?resolveOption(runtime,category,step.value,true):step;
        if(typeof selected==='string'){
          const updatedCatalogKnown=catalogKnown(runtime);
          if(updatedCatalogKnown&&step.recommended){unavailableRecommendations.push(step.field);continue;}
          throw catalogError(updatedCatalogKnown,changed);
        }
        verified.push({id:selected.option.id,category,value:selected.value});
        if (selected.option.current === selected.value&&!runtime.profileStale) continue;
        let answered=false;
        const legacy=selected.option.method==='session/set_model';
        const previous=runtime.options;
        try {
          const beforeSubmit=()=>{

            guard();
            if(runtime.wire.closed||runtime.custody?.detached||runtime.closing||!runtime.enabled||runtime.state!=='ready'||
              runtime.options!==previous||this.forPeer(peer,endpoint)!==runtime)
              throw hold('agy_profile_busy','Gemini 模型设置提交条件已经改变。');
            application.beforeSubmit?.();
            submitted=true;

            if(!changed)return ()=>{submitted=false;application.unsubmitted?.();};
          };
          await issueNative(runtime,()=>{
            if(category==='model'&&runtime.custody)this.modelWrites.set(runtime,{id:runtime.custody.wire.nextId,options:previous});
            return this.control(runtime.wire,legacy?'session/set_model':'session/set_config_option',legacy?
              {sessionId:runtime.record.sessionId,modelId:selected.value}:
              {sessionId:runtime.record.sessionId,configId:selected.option.id,value:selected.value},result=>{
                answered=true;

                const response=rpcObject(result);
                if(!response)return;
                if(configOptionsOf(response)!==undefined||rpcObject(response.models))this.observeCatalog(runtime,response);

                else if(legacy&&runtime.options===previous)this.observeOptions(runtime,
                  previous.map(option=>option.id===selected.option.id?{...option,current:selected.value}:option));
              },undefined,beforeSubmit);
          });
          if(runtime.options===previous)throw new DeliveryError('agy_profile_unverified','Gemini 没有返回当前的模型设置。',true);
        } catch (error) {
          if(runtime.custody&&error instanceof DeliveryError&&
            (error.code==='agy_not_received'||!submitted&&error.code==='agy_holder_detached'))
            throw hold('agy_profile_busy','Gemini 尚未受理这次设置。');
          const rejected=profileRejected(error);
          if(!rejected&&(answered||error instanceof DeliveryError&&error.uncertain)){
            if(runtime.options===previous){
              runtime.profileStale=true;
              if(category==='model'&&submitted)this.unverifiedModel(runtime);
            }

            this.refreshIdle(runtime);
          }
          if(submitted)checkResult();
          if(rejected)throw hold('agy_profile_unsupported','Gemini 拒绝了当前会话的模型设置。');
          throw error;
        }finally{this.modelWrites.delete(runtime);}
        changed = true;
        checkResult();
        checkReadback();
      }
      return {...this.readObservedProfile(runtime),...(unavailableRecommendations.length?{unavailableRecommendations}:{})};
    } catch (error) {
      if(submitted&&error instanceof BridgeError&&error.code==='session_changed')
        throw new DeliveryError(error.code,error.message,true);
      if (changed && error instanceof Error) {
        const field = error instanceof DeliveryError && error.uncertain ? 'lastObservedProfile' : 'effectiveProfile';
        throw Object.assign(error, {[field]: this.readObservedProfile(runtime)});
      }
      throw error;
    } finally {
      runtime.configuring = false;
    }
  }

  setEnabled(peer: Peer, endpoint: Endpoint | undefined, enabled: boolean, disconnect = false): void {
    const runtime = this.forPeer(peer, endpoint);
    if (!runtime) return;
    runtime.enabled = enabled;
    if (!enabled && disconnect) void runtime.wire.close().catch(() => this.diagnostic('AGY 原生进程回收尚未确认。'));
  }

  close(): void {
    this.closed = true;
    this.attaching.clear();
    for (const runtime of this.runtimes.values()) {
      if(runtime.custody){runtime.custody.detach();continue;}
      runtime.enabled = false;
      const route = this.route(runtime);
      const closing = route && runtime.state === 'ready' && !runtime.attempt && !runtime.configuring && runtime.capabilities?.closeSession
        ? this.closeOwned(route) : runtime.wire.close();
      void closing.catch(() => this.diagnostic('AGY 关闭尚未确认。'));
    }
  }
}
