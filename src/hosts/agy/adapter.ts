import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {ownedProcessState} from '../../process/process-stop.js';
import {processIdentity} from '../../process/process.js';
import {neutralEnvironmentAsync} from '../../process/environment.js';
import {BridgeError, DeliveryError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import type {Endpoint, ModelProfile, Peer} from '../../types.js';
import type {EffectiveModelProfile,HostRuntimeProbe,ProfileApplyOptions,RecommendedProfileField} from '../host-contract.js';
import {VERSION} from '../../version.js';
import type {
  AgyCapabilities, AgyHostOps, AgyMemberScope, AgyNativeReplyInput, AgyNativeReplyReceipt, AgyNativeRequest,
  AgyHeldRecovery,AgyOpenInput, AgyOpenResult, AgyPromptInput, AgyPromptReceipt, AgyReadyState, AgyRoute, AgyRuntimeEvents,
  AgyStopReason, AgyTranscriptRoot, AgyTurnProgress, AgyAcpHostIdentity,
} from './contracts.js';
import {pinAgyTranscriptRoot,refreshPinnedTranscriptRoot} from './hook-bundle.js';
import {capabilitiesOf, contextUsage, decisionResult, modelProgress, offersCompact, permissionOptions, profileOptions, sessionProfileOptions, stopReasonOf, toolActivity,
  type AgyContextUsage, type AgyOption} from './protocol.js';
import {AGY_CONTEXT_TARGET, agyContextAllowsCompaction, agyContextPreferences} from './context-policy.js';
import {AgyRuntimeRecords, decodeTranscriptRoot, encodeTranscriptRoot, scopeKey, type AgyRuntimeRecord} from './runtime-record.js';
import {AgyRpcError, openAgyStdio, rpcObject, type AgyInbound, type AgyRpcCall, type AgyStdio} from './stdio.js';
import {pinAgyAcpHost} from './acp-host.js';

const CONTROL_MS = 30000;
const COMPACT_MS = 180000;
const stopCode = (error: unknown): string => error instanceof BridgeError ? error.code : 'agy_unconfirmed';
const hold = (code: string, message: string) => new DeliveryError(code, message);
const baseUrlVariables = new Set(['GOOGLE_GEMINI_BASE_URL', 'GOOGLE_VERTEX_BASE_URL']);

function configuredBaseUrl(env: NodeJS.ProcessEnv): string | null | undefined {
  const urls = new Set(Object.entries(env).flatMap(([name, value]) =>
    value && baseUrlVariables.has(process.platform === 'win32' ? name.toUpperCase() : name) ? [value] : []));
  return urls.size > 1 ? null : urls.values().next().value;
}

interface PendingNative {
  request: AgyNativeRequest;
  id: NonNullable<AgyInbound['id']>;
  answering: boolean;
  writing: boolean;
  published?:true;
}

type AgyTurnInput = Omit<AgyPromptInput, 'origin'> & {origin?:AgyPromptInput['origin']};

interface Runtime {
  record: AgyRuntimeRecord;
  wire: AgyStdio;
  contextPreferences: ReturnType<typeof agyContextPreferences>;
  transcriptRoot: AgyTranscriptRoot;
  capabilities?: AgyCapabilities;
  configuredBaseUrl?: string | null;
  customLaunch?:boolean;
  expectedNativeImage?:string;
  pinnedAcpHost?:AgyAcpHostIdentity;
  state: AgyReadyState;
  native: Map<string, PendingNative>;
  options: AgyOption[];
  modelUnverified?:boolean;
  enabled: boolean;
  closing: boolean;
  configuring: boolean;
  cancelling: boolean;
  attempt?: AgyTurnInput;
  promptSent: boolean;
  promptActivity?:boolean;
  turnProducedOutput?:boolean;
  turnProgress?:AgyTurnProgress;
  opening: boolean;
  activeRoute?:true;
  replaying: boolean;
  idleProof: boolean;
  backgroundTools: Map<string,'pending'|'in_progress'>;
  completedTools: Set<string>;
  recoveryPending?:'terminal'|'config_unverified';
  compactOffered?: boolean;
  openingCommands?: {sessionId:string; compact:boolean};
  turnUsage?: AgyContextUsage;
  compactUsage?: AgyContextUsage;
}

type AgyLauncher = typeof openAgyStdio;

export class AgyAdapter implements AgyHostOps {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly openings = new Map<string, Promise<AgyOpenResult>>();
  private readonly records: AgyRuntimeRecords;
  private closed = false;

  constructor(
    readonly home: string,
    private events: AgyRuntimeEvents = {},
    private readonly launch: AgyLauncher = openAgyStdio,
    private readonly readWindowsEnvironment = async (home:string) => (await neutralEnvironmentAsync({NXBRIDGE_HOME:home},true)).env,
  ) {
    this.records = new AgyRuntimeRecords(home);
  }

  bindRoomEvents(events:AgyRuntimeEvents):void{
    if(this.runtimes.size||this.openings.size)throw hold('agy_open_pending','只能在房间接管原生连接前接入状态回执。');
    this.events=events;
  }

  ownedSession(scope:AgyMemberScope):string|undefined{return this.records.get(scope)?.sessionId;}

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
    const record=this.records.get(scope);
    if(!record||record.phase==='closed')return 'none';
    return record.process?ownedProcessState(record.process):'unknown';
  }

  private route(runtime: Runtime): AgyRoute | undefined {
    const {scope, generation, sessionId} = runtime.record;
    return sessionId ? {...scope, generation, sessionId} : undefined;
  }

  private saveRuntime(runtime:Runtime, changes:Partial<Pick<AgyRuntimeRecord,'phase'|'recoveryUsed'|'needsContextRecovery'|'transcriptRoot'>>):void {
    if (this.runtimes.get(scopeKey(runtime.record.scope)) !== runtime) {
      throw hold('agy_stale_route', 'AGY 原生会话路由已失效。');
    }
    const record = {...runtime.record,...changes};
    this.records.set(record);
    runtime.record = record;
  }

  private phase(runtime: Runtime, phase: AgyRuntimeRecord['phase'], recovery?:'consume'|'rearm'): void {
    this.saveRuntime(runtime,{phase,recoveryUsed:recovery==='consume'?true:recovery==='rearm'?undefined:runtime.record.recoveryUsed});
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
    const state=runtime.idleProof&&!runtime.backgroundTools.size?'ready':'held';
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

  private async control(wire: AgyStdio, method: string, params: unknown, onResponse?:()=>void): Promise<unknown> {
    const call = wire.request(method, params, CONTROL_MS,onResponse);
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

  openOwned(input: AgyOpenInput): Promise<AgyOpenResult> {
    const key = scopeKey(input.scope);
    if (this.openings.has(key)) return Promise.reject(hold('agy_open_pending', 'AGY 会话仍在打开。'));
    const operation = this.open(input, key);
    this.openings.set(key, operation);
    return operation.finally(() => this.openings.delete(key));
  }

  private async open(input: AgyOpenInput, key: string): Promise<AgyOpenResult> {
    if (this.closed) throw hold('agy_adapter_closed', 'AGY 适配器已关闭。');
    const {scope, expectedSessionId, cwd, executable} = input;
    const command=[executable,...(input.prefix??[])];
    if (!path.isAbsolute(cwd) || !path.isAbsolute(executable)) throw hold('agy_launch_path', 'AGY 启动程序与工作目录须使用绝对路径。');
    input.authorize?.();
    input.signal?.throwIfAborted();
    const live = this.runtimes.get(key);
    if (live && !live.wire.closed) {
      if (!live.capabilities || live.closing || !sameDirectory(live.record.cwd,cwd) || JSON.stringify(live.record.command??[live.record.executable])!==JSON.stringify(command)
        || (expectedSessionId !== undefined && live.record.sessionId !== expectedSessionId)) {
        throw hold('agy_open_conflict', '当前 AGY 托管会话与所请求的启动范围不一致。');
      }
      return this.openResult(live);
    }
    let launchEnvironment=input.env;
    if(launchEnvironment===undefined&&process.platform==='win32'){
      try{launchEnvironment=await this.readWindowsEnvironment(this.home);}
      catch{throw hold('agy_unavailable','无法读取用于启动 AGY 的 Windows 持久环境。');}
      input.authorize?.();
      input.signal?.throwIfAborted();
    }
    const local = this.records.get(scope);
    const historical = input.restoreFrom && !local?.sessionId ? this.records.get(input.restoreFrom) : undefined;
    if(input.restoreFrom && !local?.sessionId &&
      (!historical||historical.generation!==input.restoreFrom.generation||historical.sessionId!==input.restoreFrom.sessionId||
        scopeKey(input.restoreFrom)===key||input.restoreFrom.memberId!==scope.memberId)){
      throw hold('agy_session_unverified', 'AGY 的历史成员归属已改变，无法恢复原会话。');
    }
    if(local&&local.phase!=='closed'&&!local.sessionId){
      throw hold('agy_previous_unresolved', '上一次 AGY 会话操作结果未知，保留原有会话归属。');
    }
    const previous = historical ?? local;
    const previousId = previous?.sessionId;
    if (previous && !sameDirectory(previous.cwd,cwd)) {
      throw hold('agy_open_conflict', 'AGY 持久会话的工作目录已改变。');
    }
    if (previousId ? input.intent !== 'resume' || (expectedSessionId !== undefined && expectedSessionId !== previousId)
      : input.intent !== 'create' || expectedSessionId !== undefined) {
      throw hold('agy_session_unverified', '无法核验请求恢复的原 AGY 会话。');
    }
    if (previous && previous.phase !== 'closed') {
      if (!previousId || !previous.process || await ownedProcessState(previous.process) !== 'dead') {
        throw hold('agy_previous_unresolved', '上一次 AGY 会话操作结果未知，保留原有会话归属。');
      }
      const latest=this.records.get(previous.scope);
      if(latest?.generation!==previous.generation||latest.sessionId!==previousId||latest.process?.pid!==previous.process.pid||
        latest.process.startedAt!==previous.process.startedAt){
        throw hold('agy_previous_unresolved', '退出核验期间 AGY 原生进程已改变，未打开同一会话。');
      }
    }

    const env={...(launchEnvironment??process.env),...(input.extraEnv??{})};
    const contextPreferences=agyContextPreferences(env);
    const launchTranscriptRoot=pinAgyTranscriptRoot(path.dirname(contextPreferences.settingsFile));
    if (this.closed) throw hold('agy_adapter_closed', 'AGY 适配器已关闭。');
    const nativeCwd=previous?.cwd??cwd;
    const launchChanged=!!previous&&JSON.stringify(previous.command??[previous.executable])!==JSON.stringify(command);
    let record: AgyRuntimeRecord = {version: 1, scope, generation: randomUUID(), cwd:nativeCwd, executable, command, phase: 'starting', sessionId: previousId,
      recoveryUsed:previous?.recoveryUsed,needsContextRecovery:previous?.needsContextRecovery,
      transcriptRoot:encodeTranscriptRoot(launchTranscriptRoot)};
    this.records.set(record);
    let wire: AgyStdio | undefined;
    let runtime: Runtime | undefined;
    let openSubmitted = false;
    const abort=()=>{if(wire)void wire.close().catch(()=>this.diagnostic('AGY 取消启动后的进程回收尚未确认。'));};
    input.signal?.addEventListener('abort',abort,{once:true});
    try {
      wire = await this.launch({executable, prefix:input.prefix, cwd:nativeCwd, env, home: this.home, addDirs: input.addDirs, authorize:input.authorize});
      const owned = await processIdentity(wire.child.pid!);
      record = {...record, process: {pid: owned.pid, startedAt: owned.startedAt}};
      this.records.set(record);
      runtime = {record, wire, contextPreferences, transcriptRoot: launchTranscriptRoot, configuredBaseUrl: configuredBaseUrl(env), state: 'held', native: new Map(), options: [], enabled: true, closing: false, configuring: false,
        customLaunch:input.customLaunch,expectedNativeImage:input.expectedNativeImage,
        cancelling: false, promptSent: false, opening: true, replaying: true, idleProof: false,
        backgroundTools:new Map(),completedTools:new Set()};
      const current = runtime;
      this.runtimes.set(key, current);
      wire.onInbound = message => this.onInbound(current, message);
      wire.onDisconnect = () => {void this.onDisconnect(current);};
      if (this.closed) throw hold('agy_adapter_closed', 'AGY 适配器已关闭。');
      input.signal?.throwIfAborted();
      const hello = await this.control(wire, 'initialize', {
        protocolVersion: 1,
        clientCapabilities: this.events.nativeRequest ? {elicitation: {form: {}}} : {},
        clientInfo: {name: 'nxbridge', version: VERSION},
      });
      const capabilities = capabilitiesOf(hello);
      current.capabilities = capabilities;
      const method = !previousId ? 'session/new' : capabilities.resumeSession ? 'session/resume' : capabilities.loadSession ? 'session/load' : undefined;
      if (!method || (!previousId && !capabilities.resumeSession && !capabilities.loadSession)) {
        throw hold('agy_resume_unsupported', '当前 AGY 版本未协商到持久会话恢复能力。');
      }
      this.phase(current, 'opening');
      input.authorize?.();
      input.signal?.throwIfAborted();
      if(method==='session/new')input.beforeCreate?.();
      let openedSession:string|undefined;
      current.replaying=method==='session/load';
      const call = wire.request(method, {cwd:nativeCwd, mcpServers: input.mcpServers ?? [], ...(previousId ? {sessionId: previousId} : {})}, CONTROL_MS,result=>{

        current.replaying=false;
        const response=rpcObject(result),sessionId=previousId??response?.sessionId;
        if(response&&typeof sessionId==='string'&&sessionId&&
          (!previousId||response.sessionId===undefined||response.sessionId===previousId)){
          openedSession=sessionId;
          current.record={...current.record,sessionId};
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
      if(Array.isArray(response.configOptions)||rpcObject(response.models))current.options=sessionProfileOptions(response);
      if(input.customLaunch&&input.expectedNativeImage&&wire.contained)
        current.pinnedAcpHost=await pinAgyAcpHost(owned,input.expectedNativeImage,input.addDirs??[]);
      input.authorize?.();
      input.signal?.throwIfAborted();
      for(const [requestKey,pending] of current.native)if(pending.request.route.sessionId!==openedSession){
        current.native.delete(requestKey);
        void wire.reject(pending.id,-32602,'Unknown native session.').catch(()=>{});
      }

      if(wire.closed)throw new DeliveryError('agy_disconnected','AGY 打开会话后原生连接已断开。',true);
      current.transcriptRoot=refreshPinnedTranscriptRoot(current.transcriptRoot);
      this.saveRuntime(current,{phase:current.backgroundTools.size||current.native.size?'held':'ready',
        transcriptRoot:encodeTranscriptRoot(current.transcriptRoot)});
      current.idleProof=true;
      current.opening=false;
      this.refreshIdle(current);
      this.reportProfile(current);
      return this.openResult(current);
    } catch (error) {
      let stopped = !wire;
      if (runtime) runtime.closing = true;
      if (wire) {
        try { await wire.close(); stopped = true; }
        catch { this.diagnostic('AGY 启动失败后的进程回收尚未确认。'); }
      }
      this.runtimes.delete(key);
      if (stopped && (!openSubmitted || (error instanceof AgyRpcError&&(
        [-32601,-32602].includes(error.rpcCode)||['agy_login_required','agy_quota'].includes(error.code))))) {
        this.records.set(local ?? {...record, phase: 'closed'});
      }
      if(previousId&&launchChanged&&error instanceof AgyRpcError&&error.rpcCode===-32602)
        throw hold('agy_session_not_found_after_reconfig','AGY 新启动程序找不到原会话，未另建会话。');
      throw error;
    } finally {
      input.signal?.removeEventListener('abort',abort);
    }
  }

  private onDisconnect(runtime: Runtime): Promise<void>|undefined {
    this.finishNative(runtime, 'disconnected');
    if (!runtime.closing) {
      try { this.phase(runtime, 'held'); }
      catch { this.diagnostic('AGY 断连状态未能写入持久记录。'); }

      return runtime.wire.close().then(() => this.retire(runtime), () => this.diagnostic('AGY 原生进程回收尚未确认。'))
        .finally(()=>this.setState(runtime,'offline'));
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
    const runtime=this.find(route);
    if(runtime.activeRoute)return;
    runtime.activeRoute=true;
    this.reportProfile(runtime);
    for(const pending of runtime.native.values())this.publishNative(runtime,pending);
  }

  turnProgress(route:AgyRoute):AgyTurnProgress|undefined{
    const runtime=this.currentRuntime(route);
    if(runtime?.activeRoute&&runtime.state==='busy'&&runtime.promptSent)return runtime.turnProgress;
  }

  private publishNative(runtime:Runtime,pending:PendingNative):void{
    if(!runtime.activeRoute)return;
    pending.published=true;
    this.report(()=>this.events.nativeRequest?.(pending.request));
  }

  private onInbound(runtime: Runtime, message: AgyInbound): void {
    const {wire} = runtime;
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
      if(update?.sessionUpdate==='usage_update'&&runtime.promptSent&&runtime.attempt?.origin)
        runtime.turnUsage=contextUsage(update);
      if (update?.sessionUpdate === 'config_option_update'){
        const options=profileOptions(update.configOptions);
        if(options)this.observeOptions(runtime,options);
      }
      if (!runtime.replaying) {
        const activity=toolActivity(update);
        const progress=activity?(this.advanceTool(runtime,activity)?'tool':undefined):modelProgress(update);
        if(runtime.promptSent&&(activity||progress==='response'))runtime.turnProducedOutput=true;
        if(progress&&runtime.promptSent&&runtime.turnProgress)runtime.turnProgress={kind:progress,at:Date.now()};
      }
      return;
    }
    const id = message.id;
    const reject = (code: number, text: string) => { void wire.reject(id, code, text).catch(() => {}); };
    const nativeSession=params?.sessionId;
    const route = this.route(runtime)??(runtime.opening&&runtime.record.phase==='opening'&&typeof nativeSession==='string'&&nativeSession
      ?{...runtime.record.scope,generation:runtime.record.generation,sessionId:nativeSession}:undefined);
    if (!route || nativeSession !== route.sessionId || runtime.closing || runtime.opening&&runtime.record.phase!=='opening') {
      reject(-32602, 'Unknown native session.');
      return;
    }
    if(runtime.promptSent)runtime.promptActivity=true;
    if(runtime.promptSent&&runtime.attempt&&!runtime.attempt.origin&&!runtime.attempt.noticeOnly&&
      (message.method==='session/request_permission'||message.method==='elicitation/create')){

      const cancelled=message.method==='session/request_permission'?{outcome:{outcome:'cancelled'}}:{action:'cancel'};
      void wire.respond(id,cancelled).catch(()=>this.diagnostic('AGY 压缩请求取消回执未确认。'));
      this.cancelCompaction(runtime);
      return;
    }
    const requestKey = randomUUID();
    const base = {route, requestKey, origin: runtime.promptSent ? runtime.attempt?.origin ?? null : null};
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
    this.refreshIdle(runtime);
    this.publishNative(runtime,pending);
  }

  private advanceTool(runtime:Runtime,{id,state}:NonNullable<ReturnType<typeof toolActivity>>):boolean{
    const previous=runtime.backgroundTools.get(id);
    if(previous===state||runtime.completedTools.has(id)||previous==='in_progress'&&state==='pending')return false;
    if(state==='terminal'){
      if(!runtime.backgroundTools.delete(id))return false;
      runtime.completedTools.add(id);
    }else{
      runtime.backgroundTools.set(id,state);
      if(runtime.promptSent&&runtime.attempt&&!runtime.attempt.origin&&!runtime.attempt.noticeOnly)this.cancelCompaction(runtime);
    }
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

  private async runTurn(route:AgyRoute,input:AgyTurnInput):Promise<AgyPromptReceipt>{
    const runtime = this.find(route);
    if (!runtime.enabled || runtime.state !== 'ready' || runtime.attempt || runtime.configuring) {
      throw hold('agy_not_idle', 'AGY 当前没有已核验的空闲轮次，消息继续排队。');
    }
    if (!input.content.length&&!input.noticeOnly) throw hold('agy_empty_prompt', 'AGY 提示缺少内容。');
    if (!runtime.capabilities?.images && input.content.some(block => block.type === 'image')) {
      throw hold('agy_images_unsupported', '当前 AGY 连接未协商原生图片输入。');
    }
    const compact=!input.origin&&!input.noticeOnly,priorContextRecovery=runtime.record.needsContextRecovery;
    runtime.attempt = input;
    runtime.turnUsage=undefined;
    runtime.compactUsage=undefined;
    let call: AgyRpcCall | undefined;
    let stopReason:AgyStopReason|undefined;
    let toolsAtStop=false;
    let admitted=false;
    try {
      admitted=await input.beforeSubmit();
      if (!admitted || !input.content.length || this.find(route) !== runtime || !runtime.enabled || runtime.state !== 'ready'||compact&&!runtime.compactOffered) {
        throw hold('agy_submit_fenced', 'AGY 投递认领先决条件已经改变。');
      }
      this.saveRuntime(runtime,{phase:'active',...(compact?{needsContextRecovery:true}:{})});
      runtime.idleProof = false;
      runtime.promptActivity=false;
      runtime.turnProducedOutput=false;
      runtime.completedTools.clear();
      runtime.promptSent = true;
      if(!compact)runtime.turnProgress={kind:'submitted',at:Date.now()};
      try {
        call = runtime.wire.request('session/prompt', {sessionId: route.sessionId, prompt: input.content}, compact?COMPACT_MS:undefined, result => {
          runtime.promptSent = false;
          stopReason=stopReasonOf(result);
          runtime.recoveryPending=stopReason?undefined:'terminal';

          toolsAtStop=runtime.native.size>0||runtime.backgroundTools.size>0;
          if(stopReason)runtime.backgroundTools.clear();
        });
      }
      catch (error) {
        runtime.promptSent = false;
        runtime.idleProof = true;
        this.saveRuntime(runtime,{phase:'ready',needsContextRecovery:priorContextRecovery});
        throw error;
      }
      this.setState(runtime, 'busy');

      const written = await call.written.then(() => true, () => false);
      if (written) {
        try { await input.receipt({state: 'submitted'}); }
        catch { this.diagnostic('AGY 提交回执暂未结算，继续等待原生终止回执。'); }
      }
      await call.response;
      if(!stopReason)throw new DeliveryError('agy_stop_unverified','AGY 未返回可核验的轮次结束原因。',true);
      runtime.idleProof = true;

      if(runtime.record.recoveryUsed&&!runtime.wire.closed&&!runtime.closing){
        try{this.phase(runtime,runtime.record.phase,'rearm');}
        catch{this.diagnostic('AGY 已结束轮次的恢复配额未能写入持久记录。');}
      }
      const observed = {state: 'observed', stopReason,producedOutput:Boolean(runtime.turnProducedOutput)} as const;
      this.finishNative(runtime, stopReason === 'cancelled' ? 'cancelled' : 'completed', input.origin?.messageId);
      await input.receipt(observed);
      if(input.origin&&stopReason!=='refusal'&&stopReason!=='cancelled'&&this.currentRuntime(route)===runtime){
        if(input.contextRecovery&&priorContextRecovery){
          try{this.saveRuntime(runtime,{needsContextRecovery:undefined});}
          catch{this.diagnostic('AGY 恢复上下文回执尚未写入持久记录。');}
        }
        if(!toolsAtStop&&!runtime.native.size&&!runtime.backgroundTools.size)runtime.compactUsage=runtime.turnUsage;
      }
      return observed;
    } catch (error) {
      if (!call){
        if(admitted)await input.receipt({state:'not_submitted',code:stopCode(error)});
        throw error;
      }
      const nativeError=error instanceof AgyRpcError?error:undefined;
      const providerError=nativeError?.providerErrorFor(this.readObservedProfile(runtime)?.model);
      const live=this.currentRuntime(route)===runtime;
      const noActive=!runtime.backgroundTools.size&&!runtime.native.size;

      const notProcessed=noActive&&!runtime.promptActivity&&(nativeError?.rpcCode===-32601||nativeError?.rpcCode===-32602);
      const providerIdle=noActive&&providerError!==undefined;
      if(live&&(notProcessed||providerIdle)){
        runtime.idleProof=true;
        runtime.recoveryPending=undefined;
      }else if(live){
        if(compact)runtime.recoveryPending='terminal';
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
        await input.receipt(receipt);
        return receipt;
      }
      const imageRejection=nativeError?.imageRejection;
      const recoveryPossible=!runtime.wire.closed&&this.recoveryState(runtime)==='available';
      const receipt = {state: 'unknown',code,producedOutput:Boolean(runtime.turnProducedOutput),...(imageRejection?{imageRejection}:{}),
        ...(providerError?{providerError}:{}),
        ...(recoveryPossible?{recoveryPossible:true as const}:{}),...(live&&providerIdle?{retryReady:true as const}:{})} as const;
      await input.receipt(receipt);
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

  async answerNative(route: AgyRoute, requestKey: string, input: AgyNativeReplyInput): Promise<AgyNativeReplyReceipt> {
    const runtime = this.find(route);
    const pending = runtime.native.get(requestKey);
    if (!pending?.published || pending.answering || runtime.cancelling) throw hold('agy_native_stale', 'AGY 原生请求已结束或正在结算。');
    const response = decisionResult(pending.request, input.decision);
    pending.answering = true;
    try {
      if (!await input.beforeSubmit() || this.find(route) !== runtime || runtime.cancelling || runtime.native.get(requestKey) !== pending) {
        throw hold('agy_native_stale', 'AGY 原生请求已失去提交资格。');
      }
      let receipt: AgyNativeReplyReceipt;
      try {
        pending.writing = true;
        await runtime.wire.respond(pending.id, response);
        receipt = {state: 'submitted'};
      } catch (error) {
        receipt = {state: 'unknown', code: stopCode(error)};
      }
      runtime.native.delete(requestKey);
      await input.receipt(receipt);
      this.refreshIdle(runtime);
      return receipt;
    } finally {
      pending.answering = false;
    }
  }

  async cancelOwned(route: AgyRoute): Promise<void> {
    const runtime = this.find(route);
    if (!runtime.promptSent || runtime.cancelling) throw hold('agy_no_active_prompt', '当前 AGY 连接没有可取消的活动提示。');
    runtime.cancelling = true;
    const cancel = runtime.wire.notify('session/cancel', {sessionId: route.sessionId});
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
        if (!pending.writing) writes.push(runtime.wire.respond(pending.id,
          pending.request.kind === 'permission' ? {outcome: {outcome: 'cancelled'}} : {action: 'cancel'}));
        this.report(() => this.events.nativeRequestClosed?.(route, key, 'cancelled'));
      }
    }
    await Promise.all(writes);
  }

  async closeOwned(route: AgyRoute): Promise<void> {
    const runtime = this.find(route);
    if (!runtime.capabilities?.closeSession) throw hold('agy_close_unsupported', '当前 AGY 连接未协商原生会话关闭。');
    runtime.closing = true;
    runtime.enabled = false;
    try {
      this.phase(runtime, 'held');
      await this.cancelNativeRequests(runtime, route);
      await this.closeSession(runtime,route);
      await runtime.wire.close();
      this.phase(runtime, 'closed');
    } finally {
      await runtime.wire.close();
      this.setState(runtime, 'offline');
      this.retire(runtime);
    }
  }

  private async closeSession(runtime:Runtime,route:AgyRoute):Promise<void>{
    const result=rpcObject(await this.control(runtime.wire,'session/close',{sessionId:route.sessionId}));
    if(!result)
      throw new DeliveryError('agy_close_unverified','AGY 未返回可核验的会话关闭回执。',true);
  }

  private heldRecoveryRuntime(route:AgyRoute):Runtime|undefined{
    const runtime=this.currentRuntime(route);
    if(runtime?.state==='held'&&runtime.enabled&&!runtime.attempt&&!runtime.configuring)return runtime;
  }

  private recoveryState(runtime:Runtime):AgyHeldRecovery|undefined{
    if(!runtime.recoveryPending||runtime.native.size)return;
    if(runtime.recoveryPending==='config_unverified')return 'agy_recovery_config_unverified';
    if(runtime.backgroundTools.size)return 'agy_recovery_active_tools';
    if(!runtime.capabilities?.closeSession)return 'agy_recovery_close_unsupported';
    if(runtime.record.recoveryUsed)return 'agy_recovery_already_used';
    return 'available';
  }

  heldRecovery(route:AgyRoute):AgyHeldRecovery|undefined{
    const runtime=this.heldRecoveryRuntime(route);return runtime&&this.recoveryState(runtime);
  }

  async recoverHeld(route:AgyRoute,authorize:()=>void):Promise<boolean>{
    const runtime=this.heldRecoveryRuntime(route);if(!runtime||this.recoveryState(runtime)!=='available')return false;
    authorize();
    runtime.recoveryPending=undefined;
    this.phase(runtime,'held','consume');
    runtime.closing=true;
    try{await this.closeSession(runtime,route);}
    catch(error){
      runtime.closing=false;

      if(runtime.wire.closed)await this.onDisconnect(runtime);
      throw error;
    }
    runtime.enabled=false;
    try{
      await runtime.wire.close();
      this.phase(runtime,'closed');
    }finally{
      this.setState(runtime,'offline');
      this.retire(runtime);
    }
    return true;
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
      this.setState(runtime,'offline');
      this.retire(runtime);
    }
  }

  reconnectReady(route:AgyRoute):boolean{
    const runtime=this.currentRuntime(route);
    return !!runtime&&!runtime.promptSent&&!runtime.attempt&&!runtime.configuring&&!runtime.opening&&
      !runtime.native.size&&!runtime.backgroundTools.size;
  }

  async rearmOwned(scope:AgyMemberScope,authorize:()=>void,expectedSessionId?:string):Promise<boolean>{
    const record=this.records.get(scope),runtime=this.runtimes.get(scopeKey(scope));
    if(!record)return expectedSessionId===undefined;
    if(record.sessionId!==expectedSessionId||!record.sessionId&&record.phase!=='closed')return false;
    const route=runtime&&this.route(runtime);
    if(runtime&&(!route||!this.reconnectReady(route)))return false;
    authorize();
    if(runtime){this.phase(runtime,'held');runtime.closing=true;runtime.enabled=false;}
    try{

      if(runtime)await runtime.wire.close();
      if(record.phase!=='closed'&&(!record.process||await ownedProcessState(record.process)!=='dead'))return false;
      authorize();
      const latest=this.records.get(scope);
      if(latest?.generation!==record.generation||latest.sessionId!==record.sessionId||
        latest.process?.pid!==record.process?.pid||latest.process?.startedAt!==record.process?.startedAt)return false;
      this.records.set({...latest,phase:'closed',recoveryUsed:undefined});
      return true;
    }finally{
      if(runtime){this.setState(runtime,'offline');this.retire(runtime);}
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

  modelProfile(peer: Peer): ModelProfile {
    return this.readObservedProfile(this.forPeer(peer))??{};
  }

  roomProfile(peer:Peer,endpoint:Endpoint):ModelProfile|undefined {
    const runtime=this.forPeer(peer,endpoint),profile=this.readObservedProfile(runtime);
    return profile&&runtime?.modelUnverified?{...profile,model:undefined}:profile;
  }

  private observeOptions(runtime:Runtime,options:AgyOption[]):void{
    if(options.some(option=>runtime.options.find(previous=>previous.id===option.id)?.current!==option.current)){
      runtime.compactUsage=undefined;
      runtime.turnUsage=undefined;
    }
    runtime.options=options;
    if(options.some(option=>option.category==='model'))runtime.modelUnverified=false;
    this.reportProfile(runtime);
  }

  private reportProfile(runtime:Runtime):void{
    const route=this.route(runtime),profile=this.readObservedProfile(runtime);
    if(runtime.activeRoute&&route&&profile)this.report(()=>this.events.profileObserved?.(route,profile));
  }

  private readObservedProfile(runtime:Runtime|undefined):ModelProfile|undefined{
    if(!runtime||runtime.wire.closed||runtime.closing)return;
    const options=runtime.options;
    return {model: options?.find(option => option.category === 'model')?.current, effort: options?.find(option => option.category === 'thought_level')?.current};
  }

  async setProfile(peer: Peer, endpoint: Endpoint, profile: ModelProfile, guard: () => void, application:ProfileApplyOptions={}): Promise<Omit<EffectiveModelProfile,'serviceTier'>> {
    const runtime = this.forPeer(peer, endpoint);
    if (!runtime || runtime.wire.closed || runtime.closing || runtime.attempt || runtime.configuring || runtime.state !== 'ready') {
      throw hold('agy_profile_busy', 'AGY 模型设置需要已核验的空闲会话。');
    }
    if (profile.serviceTier !== undefined) throw hold('agy_profile_unsupported', 'AGY 未协商服务档位设置。');
    const requested = [['model', 'model', profile.model], ['thought_level', 'effort', profile.effort]] as const;
    const unavailableRecommendations:RecommendedProfileField[]=[];
    const locate = (category: AgyOption['category'], value: string | number) => {
      const option = runtime.options.find(option => option.category === category);
      const exact = option?.values.find(choice => choice.id === String(value));
      const byLabel = option?.values.filter(choice => choice.name.toLowerCase() === String(value).toLowerCase()) ?? [];
      const choice = exact ?? (byLabel.length === 1 ? byLabel[0] : undefined);
      return option&&choice?{option, value: choice.id}:undefined;
    };
    runtime.configuring = true;
    let changed = false;
    try {
      const verified: {id:string;value:string}[] = [];
      for (const [category, field, value] of requested) {
        if (value === undefined) continue;
        const selected = locate(category, value);
        if(!selected){
          if(application.optionalRecommendations?.includes(field)){unavailableRecommendations.push(field);continue;}
          throw hold('agy_profile_unsupported', 'AGY 当前会话未提供所请求的模型设置。');
        }
        verified.push({id:selected.option.id,value:selected.value});
        if (selected.option.current === selected.value) continue;
        guard();
        if (runtime.wire.closed || runtime.closing || !runtime.enabled || runtime.state !== 'ready') {
          throw hold('agy_profile_busy', 'AGY 模型设置提交条件已经改变。');
        }
        let options: AgyOption[] | undefined,answered=false;
        try {
          const legacy=selected.option.method==='session/set_model';
          const response=rpcObject(await this.control(runtime.wire,legacy?'session/set_model':'session/set_config_option',legacy?
            {sessionId:runtime.record.sessionId,modelId:selected.value}:
            {sessionId:runtime.record.sessionId,configId:selected.option.id,value:selected.value},()=>{answered=true;}));
          options=profileOptions(response?.configOptions);

          if(legacy&&response&&!options)options=runtime.options.map(option=>option.id===selected.option.id?{...option,current:selected.value}:option);
          if (!options) throw new DeliveryError('agy_profile_unverified', 'AGY 未返回当前模型设置。', true);
        } catch (error) {
          if (error instanceof AgyRpcError && (error.rpcCode === -32601 || error.rpcCode === -32602)) {
            throw hold('agy_profile_unsupported', 'AGY 拒绝了当前会话的模型设置。');
          }
          if(!answered&&!(error instanceof DeliveryError&&error.uncertain))throw error;
          if(category==='model')runtime.modelUnverified=true;
          runtime.idleProof=false;
          runtime.recoveryPending=answered?'terminal':'config_unverified';
          this.refreshIdle(runtime);
          throw error;
        }
        this.observeOptions(runtime,options);
        changed = true;
        guard();
        if (options.find(option => option.id === selected.option.id)?.current !== selected.value) {
          throw hold('agy_profile_unapplied', 'AGY 返回的生效值与请求不一致。');
        }
      }
      if (verified.some(({id,value}) => runtime.options.find(option => option.id === id)?.current !== value)) {
        throw hold('agy_profile_unapplied', 'AGY 返回的生效值与请求不一致。');
      }
      return {...this.modelProfile(peer),...(unavailableRecommendations.length?{unavailableRecommendations}:{})};
    } catch (error) {
      if (changed && error instanceof Error) {
        const field = error instanceof DeliveryError && error.uncertain ? 'lastObservedProfile' : 'effectiveProfile';
        throw Object.assign(error, {[field]: this.modelProfile(peer)});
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
    for (const runtime of this.runtimes.values()) {
      runtime.enabled = false;
      const route = this.route(runtime);
      const closing = route && runtime.state === 'ready' && !runtime.attempt && !runtime.configuring && runtime.capabilities?.closeSession
        ? this.closeOwned(route) : runtime.wire.close();
      void closing.catch(() => this.diagnostic('AGY 关闭尚未确认。'));
    }
  }
}
