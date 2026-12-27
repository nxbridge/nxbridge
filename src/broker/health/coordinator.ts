import {inboxWrites} from './mod-inbox.js';
import {daemonDelivery,nativeDeliveryWait} from '../delivery/delivery-guidance.js';
import {deliverySince} from '../delivery/delivery-onset.js';
import {codexThreadState} from '../../hosts/codex/codex-thread-state.js';
import {stageDiagnosis} from '../../shared/stage-diagnosis.js';
import {displayTimestamp} from '../../shared/time.js';
import type {PermissionGuidance} from '../../integration/mcp/permission-guidance.js';
import {observeCodexPermission,codexSettingsEvidence} from '../../hosts/codex/codex-permission.js';
import {daemonContextChanged} from '../../hosts/codex/daemon-wake.js';
import {codexResumeCommand,mcpCleanupMessage} from '../../hosts/codex/codex-hook-text.js';
import {readMcpCleanup,refreshMcpCleanup} from './mcp-cleanup.js';
import {Store} from '../../storage/store.js';
import {effectEndpoint,effectReader,functionalDeliveryAt,reconcileRuntimeIncident,runtimeStamp,type DeliveryScope} from '../../storage/effect-scope.js';
import {hasCodexSocketPath,verifiedRuntimeTransport} from './probe.js';
import type {CooperationMembership,Room} from '../../shared/room-model.js';
import {brokerRecoveryNotice} from '../broker-outage.js';
import {claudeRoomOutageAllowed} from './room-outage.js';
import {BridgeError,DeliveryError,describeError} from '../../shared/errors.js';
import {codexUserWindow,pairMemberIds,partnerOf,type Actor,type BridgeConfig,type Endpoint,type Peer,type Pair} from '../../types.js';
import {codexHome} from '../../shared/local-paths.js';
import {sameDirectory} from '../../shared/files.js';
import {Questions} from '../../integration/mcp/questions.js';
import {runtimeProfile} from '../profiles/runtime-profile.js';
import {randomUUID} from 'node:crypto';
import {TurnHealthTracker,RECENT_PROGRESS_MS,SILENCE_MS,type DeliveryTurnEvidence,type TurnHealth} from './turn-health.js';
import {ForegroundHealth} from './foreground-health.js';
import {ClaudeTurnReconciliation} from './claude-turn-reconciliation.js';
import {CodexModelRequests,MODEL_LOG_INTERVAL_MS,providerBlocked,withModelRequest} from '../../hosts/codex/codex-model-request.js';
import type {DeliveryMessage} from '../../hosts/host-contract.js';
import {statSync,type BigIntStats} from 'node:fs';
import {claudeChild,claudeChildFile,type ClaudeChildRecord} from '../../hosts/claude/claude-child.js';
import {normalizeClaudeTurnHealth} from '../../hosts/claude/claude-stream.js';
import {nativeOwnership} from '../../process/owned-native.js';
import {loginRejection,type LoginAttempt,type LoginPaths} from './login-rejection.js';
import {probeProcesses} from '../../process/process.js';
import {DeliveryHealth,STALE_DELIVERY_AGE_MS,staleDeliveryText} from './delivery.js';
import {noticeScope,roomNoticeScope,unsettledCount,type DeliveryCounts,type RuntimeAvailability,type RuntimeNotice} from './contracts.js';
import {readCodexThread} from '../../hosts/codex/codex-evidence.js';
import {readCodexPendingTools,type CodexPendingTools} from '../../hosts/codex/codex-pending-tools.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import {RuntimeIncidents,missingClaudeInboxModelText,missingCodexSocketModelText,missingPath} from './runtime-incidents.js';
import {SKIPPED} from '../fault-boundary.js';
import {CommunicationTips} from '../delivery/communication-tips.js';
import {IdleNotices} from './idle-notices.js';
import {PairAnomalies,type IntegrationEvidence} from '../pairing/pair-anomalies.js';
import {ResourceHealth} from './resource-health.js';
import {assertClaudeSession} from '../../hosts/claude/claude-session.js';
import {originalPairWindow,pairLoss,pairLossKey,pairLossText,type PairLoss} from '../pairing/pair-loss.js';
import {sessionPresence} from '../deleted-sessions.js';
import {claudeResumeGuidance} from './claude-resume-status.js';
import {CodexDaemons,daemonPermission} from '../../hosts/codex/codex-daemon.js';
import {codexRequestWaiting} from '../../hosts/codex/codex-native-rpc.js';
import {CodexDirectDelivery} from '../../hosts/codex/codex-direct.js';
import {ManagedRecovery,recoveryUserStep,type ManagedIncident} from '../recovery/managed-recovery.js';
import {assertedTakeover,hostingGate,hostingStatus,hostingRecord} from '../recovery/session-hosting.js';
import {readHealthProfile,readPatrolProfile,sessionFile} from '../../hosts/codex/codex-session-profile.js';
import type {HealthCheckpoint} from '../../hosts/codex/codex-health-checkpoint.js';
import {PatrolReads} from '../../hosts/codex/codex-patrol-reads.js';
import type {ProfilePatrolCheckpoint} from '../../hosts/codex/codex-profile-patrol.js';
import type {Adapters} from '../coordinator.js';
import type {TurnEndCoordinator} from '../turn-end.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import type {RoomImages} from '../rooms/images.js';
import {GroupHealthNotices} from './group-health-notices.js';
import {MemberConditions,type StatusWork} from './member-conditions.js';
import type {ProviderPauseRuntime} from './provider-pause-runtime.js';

type HealthMode=boolean|'compact'|'notice'|'cooperation';
interface HealthEnvironment {readonly store:Store;readonly config:BridgeConfig;readonly adapters:Adapters;readonly home:string;readonly resources?:ResourceHealth;}
const loginPaths=({executable,configHome,configHomeExplicit}:LoginPaths):LoginPaths=>({executable,configHome,configHomeExplicit});
interface HealthServices {readonly incidents:RuntimeIncidents;readonly deliveryHealth:DeliveryHealth;readonly communicationTips:CommunicationTips;readonly pairAnomalies:PairAnomalies;readonly idleNotices:IdleNotices;readonly foregroundHealth:ForegroundHealth;readonly managedRecovery:ManagedRecovery;readonly health:TurnHealthTracker;readonly codexDirect:CodexDirectDelivery;readonly daemons:CodexDaemons;readonly questions:Questions;readonly turnEnds:TurnEndCoordinator;}
interface HealthHooks {
 hostingStatus(peer:Peer,incoming?:DeliveryCounts):ReturnType<typeof hostingStatus>;
 statusWork?(peer:Peer):StatusWork;
 publicRecoveryIncident(peer:Peer,incident:ManagedIncident):ManagedIncident;
 stopped():boolean;
 startupPending?(id:string):boolean;
 historyReview?(peer:Peer):boolean;
  restoring?(id:string):boolean;
 actor(input:Actor):Peer;
 enabled(id:string):boolean;
 requireEnabled(peer:Peer):void;
 ownedClaudeLaunchReady(peer:Peer):boolean;
 claudeDeliveryAllowed(peer:Peer,endpoint:Endpoint):boolean;
 claudeObservation(id:string):()=>boolean;
 modDeliveryHeld?(peer:Peer):boolean;
 ownedClaudeLaunchFailure(peer:Peer):Peer['launchFailure'];
 signalCodexWake(peer:Peer,endpoint:Endpoint):Promise<void|typeof SKIPPED>;
 signalEmbeddedWake(peer:Peer,endpoint:Endpoint):Promise<void>;
 refreshHookTrust(peer:Peer):void;
 runtimeProbeFailed(id:string):void;
 agyDeliveryTurn?(peer:Peer,endpoint:Endpoint):DeliveryTurnEvidence|undefined;
 agyHealth?(peer:Peer,membershipId:string):TurnHealth|undefined;
 codexImages?():Pick<RoomImages,'codexExposure'|'rejectExposed'|'pendingCodexLogs'>|undefined;
 codexTurnRead?(peer:Peer,endpoint:Endpoint,turnId:string):void;
 roomPickup?(peer:Peer):IntegrationEvidence['pickup'];
 roomSubagentHold?(peer:Peer,health:TurnHealth|undefined,record:boolean):IntegrationEvidence['subagentHold'];
 providerPauses?:ProviderPauseRuntime;
 pumpStage(stage:string,work:()=>unknown|Promise<unknown>):Promise<boolean>;
}

interface RuntimeProbeFailure {scope:string;at:number;retryAt:number}
interface RuntimeProbeWork {key:string;at:number;work:Promise<RuntimeAvailability>;inspection?:{scope:string;at:number};proxyPending?:boolean}

const recent=(at:number,interval:number,now=Date.now())=>now>=at&&now-at<interval;
interface ChildFile {file:string;cached?:{stat:BigIntStats;record:ClaudeChildRecord}}
const sameChildFile=(a:BigIntStats,b:BigIntStats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;


export class BrokerHealthCoordinator {
  readonly patrolReads=new PatrolReads();
  private noticeAbort=new AbortController();
  private modelRequests=new CodexModelRequests();
  private imageLogCheckedAt?:number;
  private childFiles=new Map<string,ChildFile>();
  private deliveryHealthCheckedAt=0;
  private unqueuedHealthCheckedAt=0;
  private runtimeProbes=new Map<string,RuntimeProbeWork>();
  private failedRuntimeProbes=new Map<string,RuntimeProbeFailure>();
  private healthRequests=new Set<Promise<unknown>>();
  private healthCheckedAt=0;
  private turnHealthProbes=new Map<string,{key:string;at:number}>();
  private readonly checkingTurns=new Set<string>();
  private readonly deferredProfiles=new Map<string,{file:string;scope:string;at:number}>();
  private pendingToolEvidence=new Map<string,CodexPendingTools&{scope:string}>();
  private mcpCleanupChecks=new Map<string,Promise<void>>();
  private readonly groupNotices:GroupHealthNotices;
  readonly conditions:MemberConditions;
  readonly claudeTurns:ClaudeTurnReconciliation;
  constructor(private readonly environment:HealthEnvironment,private readonly services:HealthServices,private readonly hooks:HealthHooks){
    this.groupNotices=new GroupHealthNotices(environment.store,services.deliveryHealth);
    this.conditions=new MemberConditions(environment.store,id=>hooks.enabled(id));
    this.claudeTurns=new ClaudeTurnReconciliation(environment.store,environment.home,services.foregroundHealth,
      id=>this.observedClaudeChild(id),(peer,child)=>this.claudeHealth(peer,child),hooks,this.patrolReads);
  }


  private baseline(peer:Peer,health?:TurnHealth){
    if(peer.host!=='codex'||!peer.sessionId||!health||health.observedProgressAt!==undefined)return false;
    const endpoint=this.environment.store.endpoint(peer.id);

    return endpoint?.mode==='app-server';
  }
  conditionSince(peer:Peer,health:TurnHealth|undefined,time=this.conditions.clock.read()){
    return this.conditions.view(peer,health,this.baseline(peer,health),time);
  }
  private commitConditions(peer:Peer,health?:TurnHealth){
    if(!this.hooks.stopped()&&!this.hooks.startupPending?.(peer.id)&&!this.hooks.restoring?.(peer.id))
      this.conditions.observe(peer,health,this.baseline(peer,health));
  }
  workChanged(id:string){
    if(this.hooks.statusWork&&!this.hooks.stopped()&&!this.hooks.startupPending?.(id))
      this.conditions.observeWork(id,this.hooks.statusWork);
  }
  observeNativeConditions(peer:Peer,endpoint:Endpoint){

    if(!peer.sessionId||this.environment.store.endpoint(peer.id)?.epoch!==endpoint.epoch)return;
    const health=this.services.health.get(endpoint.address,peer.sessionId);
    if(health)this.commitConditions(peer,health);
  }

  groupIssues(peer:Peer){return this.groupNotices.issues(peer);}
  private runtimeEndpoint(id:string):Endpoint|undefined{return this.environment.store.endpoint(id)??this.environment.store.endpoints(id).at(-1);}
  get pending():boolean{return this.healthRequests.size>0;}
  prune(peers:ReadonlyMap<string,unknown>):void{
    this.claudeTurns.prune(peers);
    for(const records of [this.runtimeProbes,this.failedRuntimeProbes,this.turnHealthProbes,this.pendingToolEvidence,this.childFiles,this.deferredProfiles])
      for(const id of records.keys())if(!peers.has(id))records.delete(id);
  }
  get abortSignal():AbortSignal{return this.noticeAbort.signal;}
  abortNotices():void{this.noticeAbort.abort();}
  resetTurnCheck():void{this.healthCheckedAt=0;}
  async waitForIdle():Promise<void>{while(this.healthRequests.size)await Promise.all(this.healthRequests);}
  statusEndpoint(peer:Peer){
    const {store}=this.environment;
    return effectEndpoint(store,peer,store.bindings.current(peer.id));
  }
  incidentViews(ids:string[],active=(peer:Peer)=>this.statusEndpoint(peer)){
    const {store}=this.environment;
    const members=ids.flatMap(id=>{
      const peer=store.peer(id),endpoint=active(peer);

      return endpoint===null?[]:[{peer,endpoint:endpoint??store.endpoints(id).at(-1)}];
    });
    return this.services.incidents.list(members).map(value=>{
      const peer=store.peer(value.peerId),recovery=this.services.managedRecovery.get(value.peerId);
      if(value.code==='reply_socket_conflict'&&store.cooperationFor(peer.id)?.kind==='room'){

        const {affectedMessageIds:_,...publicIncident}=value;
        return value.state==='recovering'?publicIncident:{...publicIncident,message:'Claude reply socket occupied. No message submitted.'};
      }
      if(value.code==='codex_socket_target_missing'&&recovery&&['session_busy','runtime_workload_active'].includes(recovery.preconditionCode??''))return value;
      if(['claude_inbox_missing','codex_socket_target_missing'].includes(value.code)&&peer.owner==='nxbridge'&&recovery?.sessionId===peer.sessionId&&['blocked','exhausted','unknown'].includes(recovery.state)){
        const projected=this.hooks.publicRecoveryIncident(peer,recovery);

        const step=projected===recovery?recoveryUserStep(store,peer,recovery):projected.notice?.user_step;
        const waiting=!step||projected.state==='unknown'||projected.preconditionCode==='claude_inbox_idle_unverified';
        return{...value,userText:`后台 ${value.code==='claude_inbox_missing'?'Claude':'Codex'} 接收消息的连接文件不见了，自动恢复没有成功`+
            (waiting?'。'+(step??'消息已保留，等待原会话重新连接。'):''),
          action:{owner:waiting?'runtime' as const:'user' as const,text:step??'等待原会话重新连接，不重放结果不明的发送。'}};
      }
      return value;
    });
  }

  incidentNotes(ids:string[],viewerId?:string,incidents=this.incidentViews(ids)){
    const notes:{incidentId?:string;text:string}[]=incidents.filter(value=>value.state!=='recovering'&&value.code!=='reply_socket_conflict'&&value.code!=='delivery_unsettled').slice(0,3).map(value=>{
      if(value.code==='claude_inbox_missing'||value.code==='codex_socket_target_missing'){
        const describe=value.code==='claude_inbox_missing'?missingClaudeInboxModelText:missingCodexSocketModelText;
        return{incidentId:value.id,text:describe(this.environment.store.peer(value.peerId),value.peerId===viewerId)};
      }
      const retry=value.retryAt?' Next eligible attempt '+displayTimestamp(value.retryAt)+'.':'';
      return{incidentId:value.id,text:`Delivery unconfirmed since ${displayTimestamp(value.since)} (${value.attempts} attempts). ${value.message}${retry} Messages kept. Do not resend.`};
    });
    for(const id of ids){
      if(notes.length===3)break;
      const pair=this.environment.store.pairFor(id);
      if(pair)notes.push(...this.services.deliveryHealth.notes(pair.id,id,viewerId,3-notes.length));
    }
    return notes;
  }


  deliveryRoute(peer:Peer,member:CooperationMembership|undefined,endpoint:Endpoint|undefined,count:number,health?:TurnHealth):ReturnType<typeof daemonDelivery>{
    if(peer.host!=='codex')return{};
    const {store}=this.environment;
    const daemon=endpoint?.daemon?daemonDelivery(peer,endpoint,count,store.bindings.current(peer.id)?.transitioning,
      this.services.daemons.canWake(peer,endpoint),member?.paused,daemonContextChanged(store,peer,endpoint)):{};
    const native=nativeDeliveryWait(peer,endpoint,count,health);
    if(native.delivery_wait)return{...daemon,...native};
    if(!count||!member||!endpoint||member.paused||peer.state==='paused'||daemon.delivery_wait?.state==='context_changing')return daemon;
    const wait=this.services.codexDirect.currentWait(peer,endpoint,member);
    if(!wait)return daemon;
    const human=codexThreadState({status:{type:wait.native_status,activeFlags:wait.active_flags}})==='needsHuman';
    return{...daemon,delivery_wait:{state:human?'needs_human':'waiting_native_interaction',reason:'native_thread_state',
      host:'codex',member_id:peer.id,session_id:peer.sessionId,name:peer.name,pending:count,...wait}};
  }

  deliveryGuidance(peer:Peer,pending?:number,evidence?:{health?:TurnHealth}){
    const {store}=this.environment;
    const member=peer.host==='codex'?store.cooperationFor(peer.id):undefined,endpoint=store.endpoint(peer.id);
    const incoming=member?store.incomingDeliveryCounts(peer.id,'ready'):undefined;
    const hosting=this.hooks.hostingStatus(peer,incoming);
    const pauseDetail=peer.state==='paused'&&peer.pauseReason==='restart_incomplete'&&hosting?.phase==='blocked'?hostingRecord(store,peer)?.verificationError?.pauseDetail:undefined;
    const resume=peer.host==='claude'&&this.hooks.enabled(peer.id)?claudeResumeGuidance(store,this.environment.home,peer):undefined;
    const failure=this.hooks.ownedClaudeLaunchFailure(peer);
    const health=evidence?evidence.health:this.peerHealth(peer);
    const route=this.deliveryRoute(peer,member,endpoint,pending??incoming?.accepted??0,health);
    if(member&&route.delivery_wait){
      const progress=route.delivery_wait.turn_id&&route.delivery_wait.turn_id===health?.turnId?health.observedProgressAt:undefined;
      const since=deliverySince(store,peer,member,endpoint,{wait:route.delivery_wait,progress});
      if(since!==undefined)route.delivery_wait.since=since;
    }
    return{owner:peer.owner,...(peer.state==='paused'&&peer.pauseReason?{pause_reason:peer.pauseReason}:{}),
      ...(pauseDetail?{pause_detail:pauseDetail}:{}),...route,...(hosting?{hosting}:{}),
      ...resume,...(failure?{launchFailure:failure,launch_precondition:failure}:{})};
  }

  probeRuntime(peer:Peer,fresh=false):Promise<RuntimeAvailability>{
      this.hooks.requireEnabled(peer);
      const {incidents}=this.services;
      const endpoint=this.runtimeEndpoint(peer.id),identity=incidents.scope(peer,endpoint);
      const key=JSON.stringify([identity,peer.owner,endpoint]),cached=this.runtimeProbes.get(peer.id);
      const sameMember=()=>{
        const current=this.environment.store.getPeer(peer.id);
        return current&&identity===incidents.scope(current,this.runtimeEndpoint(peer.id));
      };

      if(cached&&cached.key===key&&(cached.proxyPending||!fresh&&recent(cached.at,2000)))return cached.work;
      const probe=incidents.beginProbe(peer,endpoint,identity);
      const priorFailure=this.failedRuntimeProbes.get(peer.id);
      if(priorFailure&&priorFailure.scope===this.codexProbeScope(peer,endpoint)){
        priorFailure.at=Date.now();priorFailure.retryAt=priorFailure.at+5000;
      }
      const latest=()=>!this.hooks.stopped()&&this.runtimeProbes.get(peer.id)?.work===work;
      let deferred:Promise<boolean>|undefined;
      const currentInspection=()=>latest()&&!!probe&&this.environment.store.withObservation(()=>
        this.hooks.enabled(peer.id)&&!this.hooks.startupPending?.(peer.id)&&incidents.canInspect(peer,probe));
      const inspect=peer.host==='codex'&&endpoint&&probe?.row&&!hasCodexSocketPath(endpoint.address)?{
        current:currentInspection,signal:this.abortSignal,
        start:()=>{
          const previous=entry.inspection,now=Date.now();
          if(previous?.scope===identity&&recent(previous.at,endpoint.address.startsWith('unix://')&&!endpoint.daemon?30000:5000,now))return false;
          if(!currentInspection())return false;
          entry.inspection={scope:identity,at:now};return true;
        },
        defer:(work:Promise<boolean>)=>{deferred=work;},
      }:undefined;
      const {adapters}=this.environment;
      const request=inspect?adapters.codex.probe(peer,endpoint,inspect):adapters[peer.host].probe(peer,endpoint);
      const work:Promise<RuntimeAvailability>=request
        .catch(():RuntimeAvailability=>({state:'unknown',reasons:['runtime availability check failed'],checked_at:Date.now()})).then(async value=>{
        if(deferred){
          entry.proxyPending=true;
          void this.trackHealth(deferred.then(confirmed=>this.hooks.pumpStage('runtime_proxy:'+peer.id,()=>{
            const missed=!confirmed&&currentInspection();
            incidents.finishProbe(peer,probe,undefined,confirmed&&latest());
            if(missed)this.recordRuntimeProbeFailure(peer,endpoint,Date.now()+5000);
          })).finally(()=>{entry.proxyPending=false;}));
          return value;
        }
        if(inspect&&endpoint?.mode==='embedded'&&endpoint.daemon&&value.state==='reachable'&&value.nativeState==='alive'&&
          inspect.start()&&await this.services.daemons.inspectTransport(peer,endpoint,inspect.current))value={...value,transportConfirmed:true};
        const verified=!!probe?.row&&!!endpoint&&value.state==='reachable'&&latest()&&incidents.canProbe(peer,endpoint)
          &&await verifiedRuntimeTransport(peer,endpoint,value);

        const current=latest();
        incidents.finishProbe(peer,probe,current?value.deliveryIssue:undefined,current&&verified);
        if(current&&sameMember()){
          if(value.state==='blocked'||value.state==='unknown')this.recordRuntimeProbeFailure(peer,endpoint,Date.now()+5000);
          else if(value.state==='reachable'&&value.threadConfirmed)this.confirmRuntimeProbe(peer,endpoint,priorFailure);
        }
        return value;
      });
      const entry:RuntimeProbeWork={key,at:Date.now(),work,inspection:cached?.inspection};
      this.runtimeProbes.set(peer.id,entry);return work;
    }

  private codexProbeScope(peer:Peer,endpoint:Endpoint|undefined):string|undefined{
    if(peer.host==='codex'&&peer.owner==='nxbridge'&&endpoint?.active&&endpoint.mode==='app-server'&&!endpoint.daemon)
      return JSON.stringify([endpoint.address,this.services.incidents.scope(peer,endpoint)]);
  }
  runtimeProbeFailed(peer:Peer,endpoint:Endpoint):boolean{
    const failure=this.failedRuntimeProbes.get(peer.id);
    if(!failure)return false;
    if(failure.scope===this.codexProbeScope(peer,endpoint))return true;
    this.failedRuntimeProbes.delete(peer.id);return false;
  }
  runtimeProbeDue(peer:Peer,endpoint:Endpoint,recheck?:(at:number)=>void):boolean{
    if(!this.runtimeProbeFailed(peer,endpoint))return false;
    const {at,retryAt}=this.failedRuntimeProbes.get(peer.id)!,now=Date.now();
    if(now<at||retryAt<=now)return true;
    recheck?.(retryAt);
    return false;
  }
  private confirmRuntimeProbe(peer:Peer,endpoint:Endpoint|undefined,prior:RuntimeProbeFailure|undefined):void{
    if(prior&&this.failedRuntimeProbes.get(peer.id)===prior&&prior.scope===this.codexProbeScope(peer,endpoint))this.failedRuntimeProbes.delete(peer.id);
  }
  recordRuntimeProbeFailure(peer:Peer,endpoint:Endpoint|undefined,retryAt=0):void{
    const scope=this.codexProbeScope(peer,endpoint);
    if(!scope||this.hooks.stopped())return;
    const existing=this.failedRuntimeProbes.get(peer.id),failure={scope,at:Date.now(),retryAt};
    if(existing?.scope===scope){

      if(failure.at>=existing.at)failure.retryAt=Math.max(existing.retryAt,retryAt);
      this.failedRuntimeProbes.set(peer.id,failure);return;
    }
    const {store}=this.environment;
    store.faults.sync('runtime_probe_signal:'+peer.id,()=>{
      const current=store.getPeer(peer.id);
      if(!current||scope!==this.codexProbeScope(current,store.endpoint(peer.id)))return;
      this.failedRuntimeProbes.set(peer.id,failure);
      this.hooks.runtimeProbeFailed(peer.id);
    });
  }

  async deliveryAvailability(sender:Peer,partner:Peer):Promise<RuntimeAvailability>{
      const source=this.runtimeEndpoint(sender.id);
      const [availability,bridge]=await Promise.all([this.probeRuntime(partner,true),sender.host==='codex'&&source?.bridge&&!source.daemon?probeProcesses([source.bridge]):Promise.resolve([])]);
      if(availability.state==='unknown'||bridge[0]==='unknown')void this.environment.resources?.request('runtime_unverified');
      if(bridge.length){
        const state=bridge[0];
        if(state!=='alive')return{state:state==='dead'?'blocked':availability.state==='blocked'?'blocked':'unknown',reasons:[...availability.reasons,state==='dead'?'sender MCP bridge exited or PID generation changed':'sender MCP bridge PID generation unverifiable'],checked_at:Date.now()};
      }
      const incident=this.services.incidents.current(partner,this.runtimeEndpoint(partner.id));
      const functionalSuccessAt=functionalDeliveryAt(this.environment.store,partner.id,sender.id);
      if(incident)return{...availability,state:incident.state==='blocked'?'blocked':'unknown',reasons:[incident.code],incident,functionalSuccessAt};
      return{...availability,functionalSuccessAt};
    }

  communicationTip(peer:Peer,body:string,channel:'partner'|'agent',actor:Actor,messageId?:string):string|undefined{
      const turnId=actor.turnId??this.peerHealth(peer)?.turnId??this.environment.store.setting<string>('communicationTurn:'+peer.id);
      try{return this.services.communicationTips.record(peer,body,channel,channel+':'+actor.sessionId+':'+actor.callId,turnId,messageId);}
      catch(error){this.environment.store.event('communication.tip.failed',{peerId:peer.id,error:describeError(error)});return undefined;}
    }

  async trackHealth<T>(work:Promise<T>):Promise<T>{this.healthRequests.add(work);try{return await work;}finally{this.healthRequests.delete(work);}}

  private checkMcpCleanup(peer:Peer):void{
    const {store}=this.environment;
    if(this.mcpCleanupChecks.has(peer.id)||!readMcpCleanup(store,peer))return;
    const work=this.trackHealth(store.faults.run('mcp_cleanup:'+peer.id,async()=>{
      if(await refreshMcpCleanup(store,peer,this.noticeAbort.signal)){
        const pair=store.pairFor(peer.id);if(pair)this.refreshNoticeConditions(pair,'mcp_cleanup_changed');
      }
    })).then(()=>{}).finally(()=>{if(this.mcpCleanupChecks.get(peer.id)===work)this.mcpCleanupChecks.delete(peer.id);});
    this.mcpCleanupChecks.set(peer.id,work);
  }

  noticeScope(pair:Pair,sender:Peer):string{
      const partner=this.environment.store.peer(partnerOf(pair,sender.id));
      return noticeScope(pair,sender,partner,this.environment.store.bindings.current(sender.id)?.epoch,this.environment.store.bindings.current(partner.id)?.epoch);
    }

  private deferPendingNotice(peer:Peer,now:number,room=false):boolean{
    const working=['busy','ready'].includes(peer.state);
    if(!working&&!room)return false;
    const {store}=this.environment,endpoint=currentMemberEndpoint(store,peer);
    if(!endpoint)return false;
    if(working&&(endpoint.mode==='agy-foreground'||this.recentRecipientDeliveryTurn(peer,endpoint,now)))return true;

    if(!room||peer.host==='agy')return false;
    const incident=this.roomDeliveryIncident(peer,endpoint);
    return incident?.state==='blocked'&&missingPath(incident.code);
  }

  recentRecipientDeliveryTurn(peer:Peer,endpoint:Endpoint,now=Date.now()):DeliveryTurnEvidence|undefined{
    const {store}=this.environment;
    const turn=this.recipientDeliveryTurn(peer,endpoint);
    if(!turn||now<turn.at||turn.at<(store.bindings.current(peer.id)?.activatedAt??0))return;
    if(turn.kind==='completed')return now-turn.at<RECENT_PROGRESS_MS?turn:undefined;
    if(peer.state==='busy'&&now-turn.at<(turn.kind==='starting'?RECENT_PROGRESS_MS:SILENCE_MS))return turn;
  }

  private recipientDeliveryTurn(peer:Peer,endpoint:Endpoint):DeliveryTurnEvidence|undefined{
    const {store,home,adapters}=this.environment;
    if(peer.host==='agy')return this.hooks.agyDeliveryTurn?.(peer,endpoint);
    if(endpoint.mode==='app-server'&&peer.sessionId){
      const subscription=adapters.codex.deliveryTurnSubscription?.(peer,endpoint);
      return subscription&&this.services.health.deliveryTurn(endpoint.address,peer.sessionId,subscription);
    }
    const native=endpoint.native??endpoint,child=peer.host==='claude'&&peer.owner==='nxbridge'?claudeChild(home,peer.id):undefined;
    const owned=child?.phase==='active'&&child.sessionId===peer.sessionId&&child.native?.pid===native.pid&&child.native?.startedAt===native.procStart;
    const childHealth=owned&&child.health&&child.health.lastEventAt>=(store.setting<number>('claudeTurnStart:'+peer.id)??0)?child.health:undefined;
    const health=childHealth??this.services.foregroundHealth.get(peer,endpoint);
    if(!health||health.retry||health.state==='failed'||health.state==='needsHuman')return;
    const turn=health.deliveryTurn;
    if(turn&&(turn.kind==='completed'?health.state==='ready':health.state!=='ready'))return turn;
  }

  private roomDeliveryIncident(peer:Peer,endpoint:Endpoint|undefined){
    const incident=this.services.incidents.current(peer,endpoint);

    if(incident?.code==='codex_socket_target_missing'&&
      (endpoint?.mode!=='app-server'||endpoint.daemon||peer.owner==='user'&&!codexUserWindow(peer)||
        this.environment.adapters.codex.subscriptionAddresses?.().has(endpoint.address)))return;
    return incident;
  }

  staleDeliveryFact(sender:Peer,includeRecipient=false){
    const now=Date.now();
    if(!this.hooks.enabled(sender.id))return;
    const {store}=this.environment,room=store.cooperationFor(sender.id)?.kind==='room';
    return store.oldestOutgoing(sender.id,now-STALE_DELIVERY_AGE_MS,
      peer=>this.hooks.enabled(peer.id),peer=>this.hooks.historyReview?.(peer)===true||this.hooks.providerPauses?.staleDeliveryPaused(peer,now,STALE_DELIVERY_AGE_MS)===true||
        this.deferPendingNotice(peer,now,room),includeRecipient);
  }

  staleDeliveryNote(sender:Peer):{text:string}|undefined{
    const fact=this.staleDeliveryFact(sender);
    return fact?{text:staleDeliveryText(fact)}:undefined;
  }

  reconcileStaleDelivery(sender:Peer):void{
    const {store}=this.environment,member=store.cooperationFor(sender.id);if(!member)return;
    const pair=member.kind==='pair'?store.pairFor(sender.id):undefined;
    const scope=pair?this.noticeScope(pair,sender):
      roomNoticeScope(member.id,member.membershipId,sender,store.endpoint(sender.id)?.epoch,store.bindings.current(sender.id)?.epoch);
    this.services.deliveryHealth.reconcileStaleDelivery(member.id,sender.id,scope,this.staleDeliveryFact(sender,true));
  }

  refreshNoticeConditions(pair:Pair,site:string):void{
    const {store}=this.environment;
      if(!this.hooks.enabled(pair.claude)||!this.hooks.enabled(pair.codex))return;
      this.services.turnEnds.refresh(pair);
      const stages=store.faults.status().filter(value=>value.degraded),key='brokerDegraded:'+pair.id;
      let degraded=store.setting<{id:string}>(key);
      if(stages.length){if(!degraded){degraded={id:randomUUID()};store.setSetting(key,degraded);}}
      else if(degraded){for(const id of pairMemberIds(pair))this.services.deliveryHealth.cancel(pair.id,id,degraded.id);store.setSetting(key,null);degraded=undefined;}
      for(const id of pairMemberIds(pair)){
        const peer=store.peer(id);
        if(degraded)this.services.deliveryHealth.enqueue(pair.id,id,{id:degraded.id,source:'broker_degraded',kind:'broker_degraded',wake:false,state:'pending',scope:this.noticeScope(pair,peer),message:stageDiagnosis(stages).en+' No action needed. Do not replay messages.'});
        if(peer.host==='codex'){this.hooks.refreshHookTrust(peer);this.checkMcpCleanup(peer);}
        const health=this.peerHealth(peer,'notice',undefined,site==='periodic_pump'?id=>this.observedClaudeChild(id):undefined);
        if(site==='periodic_pump'){this.commitConditions(peer,health);this.workChanged(id);}
      if(peer.host==='claude')this.hooks.providerPauses?.observeClaude(peer,store.endpoint(peer.id),health);
        this.services.communicationTips.cooperation.observe(peer);
        const failure=this.hooks.ownedClaudeLaunchFailure(peer);
      const pause=this.hooks.providerPauses?.effective(peer);
      this.groupNotices.refresh({id:pair.id,kind:'pair',subject:peer,issues:[],pause,
        incident:peer.host==='claude'?this.services.incidents.current(peer,this.runtimeEndpoint(id)):undefined,
        recovery:this.services.managedRecovery.get(id),membershipId:store.cooperationFor(id)?.membershipId,
        peers:()=>pairMemberIds(pair).map(id=>store.peer(id)).map(peer=>({peer,scope:this.noticeScope(pair,peer)}))});
      this.services.pairAnomalies.observe(pair,failure?{...peer,launchFailure:failure}:peer,health,
        this.services.communicationTips.syncReminder(peer,this.environment.config.syncTipMinutes),site,()=>this.deferPendingNotice(peer,Date.now()));
        this.services.idleNotices.observe(pair,peer,this.environment.config.idleNoticeMinutes);
      }
    }

  withModelLogs<T>(work:()=>T):T{return this.modelRequests.batch(work);}
  refreshRoomNotices():void{
    const {store}=this.environment,cycle=store.faults.degradation();
    const degraded=cycle&&{id:cycle.id,message:stageDiagnosis(cycle.stages).en+' No action needed. Do not replay messages.'};
    for(const room of store.rooms.activeGroups())if(!room.paused)this.refreshGroup(room,undefined,degraded);

    const images=this.hooks.codexImages?.(),now=Date.now();
    if(!images||this.imageLogCheckedAt!==undefined&&recent(this.imageLogCheckedAt,MODEL_LOG_INTERVAL_MS,now))return;
    this.imageLogCheckedAt=now;
    for(const {peer,endpoint,turnId,until} of images.pendingCodexLogs()){
      if(!peer.sessionId||!endpoint.configHome||!endpoint.pid||!this.hooks.enabled(peer.id))continue;
      const current=this.services.health.get(endpoint.address,peer.sessionId);
      if(current&&(current.turnId!==turnId||current.state!=='failed'||current.loginRejection))continue;
      const request=this.modelRequests.read(endpoint.configHome,peer.sessionId,turnId,endpoint.pid,undefined,'failed',false,until);
      if(request?.state==='failed'&&request.imageRejection)images.rejectExposed(peer,endpoint,turnId,request.imageRejection);
    }
  }

  recheckRoomHealthNotices(roomId:string,recipient:Peer,subjects:ReadonlySet<string>):void{
    const room=this.environment.store.rooms.room(roomId);
    if(room?.kind==='room'&&!room.archived&&!room.paused)this.refreshGroup(room,{recipient,subjects});
  }
  private refreshGroup(room:Room,recheck?:{recipient:Peer;subjects:ReadonlySet<string>},degraded?:{id:string;message:string}):void{
      const {store}=this.environment;
      const members=store.rooms.members(room.id).filter(member=>this.hooks.enabled(member.peerId));
      if(recheck)for(const subject of recheck.subjects){
        if(store.rooms.membership(room.id,subject))continue;
        const obsolete=(notice:RuntimeNotice)=>notice.kind?.startsWith('room:health:'+subject+':')===true;
        this.services.deliveryHealth.resolveRetainedWhere(room.id,recheck.recipient.id,obsolete);
        this.services.deliveryHealth.cancelWhere(room.id,recheck.recipient.id,obsolete);
      }

      for(const member of members)store.endpoint(member.peerId);
      const destinations=new Map<string,{peer:Peer;scope:string}>();
      const invalidatePeers=()=>destinations.clear();
      const peers=(include?:(id:string)=>boolean)=>members.filter(member=>!include||include(member.peerId)).map(member=>{
        const known=destinations.get(member.peerId);
        if(known)return known;
        const peer=store.peer(member.peerId);
        const destination={peer,scope:roomNoticeScope(room.id,member.id,peer,store.endpoint(peer.id)?.epoch,store.bindings.current(peer.id)?.epoch)};
        destinations.set(peer.id,destination);
        return destination;
      });
      if(degraded)for(const {peer,scope} of peers()){
        if(!peer.sessionId||this.hooks.startupPending?.(peer.id))continue;
        const {id,message}=degraded,delivery=this.services.deliveryHealth;
        delivery.resolveRetainedWhere(room.id,peer.id,n=>n.kind==='room:broker_degraded'&&n.id!==id);
        if(!delivery.enqueue(room.id,peer.id,{id,scope,message,source:'broker_degraded',kind:'room:broker_degraded',
          state:'pending',tier:3,wake:false,factKey:id,retainUntilReconciled:true}))
          delivery.updatePending(room.id,peer.id,id,message,scope);
      }
      const readChild=recheck?undefined:(id:string)=>this.observedClaudeChild(id);
      for(const member of members){
        if(recheck&&!recheck.subjects.has(member.peerId))continue;
        const peer=store.peer(member.peerId);
        if(this.hooks.startupPending?.(peer.id))continue;
        if(!recheck&&peer.host==='codex'){this.hooks.refreshHookTrust(peer);this.checkMcpCleanup(peer);}
        const endpoint=store.endpoint(peer.id),health=peer.host==='agy'?this.hooks.agyHealth?.(peer,member.id):
          this.peerHealth(peer,'notice',undefined,readChild,{endpoint});
        if(!recheck){this.commitConditions(peer,health);this.workChanged(peer.id);}
        if(!recheck&&peer.host==='claude')this.hooks.providerPauses?.observeClaude(peer,endpoint,health);
        const failure=this.hooks.ownedClaudeLaunchFailure(peer),subject=failure?{...peer,launchFailure:failure}:peer;
        const provider=this.hooks.providerPauses,pause=provider?.effective(peer);

        const messages=subject.launchFailure||['offline','starting','paused','needsHuman'].includes(subject.state)?
          undefined:store.deliveryIssueFacts(room.id,peer.id);
        const hold=peer.host==='codex'?this.hooks.roomSubagentHold?.(peer,health,!recheck):undefined;
        const issues=this.services.pairAnomalies.roomIssues(room,subject,health,this.hooks.roomPickup?.(peer),messages??[],
          ()=>this.deferPendingNotice(peer,Date.now()),provider&&!!pause,hold);
        this.groupNotices.refresh({id:room.id,kind:'room',subject,membershipId:member.id,issues,health,messages,
          cooperation:this.services.communicationTips.cooperation,
          recovery:this.services.managedRecovery.get(peer.id),
          incident:this.roomDeliveryIncident(peer,endpoint),
          peers,invalidatePeers,pause});
      }
  }

  private noticeBlocked(pair:Pair,recipient:Peer):boolean{
    return this.hooks.stopped()||!!this.hooks.startupPending?.(recipient.id)||assertedTakeover(this.environment.store,recipient.id)||
      !!this.hooks.modDeliveryHeld?.(recipient)||hostingGate(this.environment.store,recipient)||!this.hooks.enabled(pair.claude)||!this.hooks.enabled(pair.codex);
  }
  async prepareNotices(actor:Actor,ids?:string[],admit=true,requireWake=false,readyBoundary=false):Promise<RuntimeNotice[]>{
    const {store}=this.environment;
      const sender=this.hooks.actor(actor),pair=store.pairFor(sender.id);if(!pair||pair.paused)return[];
      if(this.noticeBlocked(pair,sender))return[];
      this.refreshNoticeConditions(pair,'prepare_notices_before_probe');



      const selectedPending=ids?ids.some(id=>!!this.services.deliveryHealth.get(pair.id,sender.id,id)):this.services.deliveryHealth.due(pair.id,sender.id);
      if(!selectedPending&&!this.services.deliveryHealth.active(pair.id,sender.id))return[];
      const scope=this.noticeScope(pair,sender),partner=store.peer(partnerOf(pair,sender.id)),effect=effectReader(store,pair.id,sender.id).capture();
      const availability=await this.deliveryAvailability(sender,partner);
      const turnIncident=store.setting<{id:string;recoveryId?:string}>('turnHealthIncident:'+pair.id);
      if(turnIncident){
        if(this.checkingTurns.has(pair.codex))return [];
        await this.checkTurnOnce(pair.codex,()=>this.checkPairTurnHealth(pair));
      }
      const current=store.pairFor(sender.id);
      if(!current||current.id!==pair.id||current.paused||this.noticeBlocked(current,store.peer(sender.id))||this.noticeScope(current,this.hooks.actor(actor))!==scope||
        effectReader(store,pair.id,sender.id).status(effect)!=='ready')return[];
      if(['paused','needsHuman','offline'].includes(store.peer(sender.id).state))return[];
      this.services.deliveryHealth.observe(current,store.peer(sender.id),store.peer(partner.id),store.deliveryCounts(pair.id,sender.id,'active'),availability,true,scope);
      this.refreshNoticeConditions(current,'prepare_notices_after_probe');

      const selected=ids?ids.flatMap(id=>{const n=this.services.deliveryHealth.get(pair.id,sender.id,id);return n?[n]:[]}):this.services.deliveryHealth.peek(pair.id,sender.id);
      if(admit)this.assertClaudeNoticeSession(sender);
      return admit?this.admitNotices(pair,sender,selected,scope,requireWake,readyBoundary):selected;
    }

  assertClaudeNoticeSession(peer:Peer):void{
      if(peer.host!=='claude')return;
      const endpoint=this.environment.store.endpoint(peer.id);
      if(!peer.sessionId||!endpoint?.configHome||!endpoint.pid||!endpoint.procStart)throw new BridgeError('session_changed','无法核验当前 Claude 官方会话，未领取通知。');
      assertClaudeSession(endpoint.configHome,peer.sessionId,{pid:endpoint.pid,procStart:endpoint.procStart});
    }

  admitNotices(pair:Pair,sender:Peer,selected:RuntimeNotice[],scope:string,requireWake=false,readyBoundary=false):RuntimeNotice[]{
      return this.environment.store.transaction(()=>{
        if(selected.length)this.reconcileStaleDelivery(sender);
        return selected.flatMap(n=>{
        const allowReady=readyBoundary&&this.services.turnEnds.ready(pair,true);
        const prepared=this.services.deliveryHealth.prepare(pair.id,sender.id,n.id,scope,false,requireWake,allowReady);
        if(prepared){
          this.services.turnEnds.admitted(pair,prepared);
          const key='turnHealthIncident:'+pair.id,value=this.environment.store.setting<{id:string;alertAdmitted?:boolean}>(key);
          if(value&&prepared.componentIds?.includes(value.id)){value.alertAdmitted=true;this.environment.store.setSetting(key,value);}
        }
        return prepared?[prepared]:[];
        });
      });
    }

  outageRecovery(peer:Peer,admit:boolean,noticeId?:string,room?:{scope:string;revision?:string}):RuntimeNotice|undefined{
      const endpoint=this.environment.store.endpoint(peer.id),native=endpoint?.native??endpoint;
      if(!peer.sessionId||!['root','fork'].includes(peer.kind)||!native?.pid||!native.procStart)return;
      if(room&&(!endpoint||!claudeRoomOutageAllowed(peer,endpoint,room.revision)||admit&&!noticeId))return;
      return brokerRecoveryNotice(this.environment.home,{host:peer.host,peerId:peer.id,sessionId:peer.sessionId,pid:native.pid,procStart:native.procStart,
        ...(room?{roomScope:runtimeStamp(room.scope,endpoint?.deliveryRevision)}:{})},{admit,noticeId});
    }

  async notifyDeletedReplacementFailure(peer:Peer,loss:PairLoss):Promise<void>{
    const {store}=this.environment;
      const route=()=>{
        const recipient=store.peer(peer.id);
        if(this.hooks.stopped()||this.hooks.modDeliveryHeld?.(recipient)||!this.hooks.enabled(peer.id)||recipient.sessionId!==peer.sessionId||recipient.state!=='ready'||
          !originalPairWindow(store,recipient,loss)||pairLoss(store,recipient)?.id!==loss.id)return;
        return this.runtimeEndpoint(peer.id);
      };
      const endpoint=route();
      if(!endpoint||!peer.sessionId||await sessionPresence(store,store.peer(peer.id),probeProcesses,this.environment.home)!=='absent')return;
      let finished=false,releaseWrite:(()=>void)|undefined;
      const beforeSubmit=async(deadline?:number)=>{
        if(route()?.epoch!==endpoint.epoch||await sessionPresence(store,store.peer(peer.id),probeProcesses,this.environment.home)!=='absent'||
          finished||deadline!==undefined&&performance.now()>=deadline||route()?.epoch!==endpoint.epoch)return false;
        const fresh=pairLoss(store,store.peer(peer.id));if(!fresh||!fresh.replacement?.terminal)return false;
        store.setSetting(pairLossKey(peer.id),{...fresh,state:'unknown',admitted:true});
        if(peer.host==='claude')releaseWrite=inboxWrites(store).submit(endpoint,deadline);
        return true;
      };
      const message=pairLossText(loss),id='deleted-replacement-failure:'+loss.id;
      try{
        if(peer.host==='codex')await this.environment.adapters.codex.wake(peer,endpoint,this.noticeAbort.signal,beforeSubmit,message);
        else await this.environment.adapters.claude.deliver(peer,endpoint,{id,pairId:loss.pair_id,from:peer.id,to:peer.id,body:message,inReplyTo:null,via:null,callId:id,state:'accepted',createdAt:Date.now(),updatedAt:Date.now(),evidence:null,error:null,attempts:1,notice:true,noticeSource:'pair_lost',beforeSubmit},peer);
        store.event('session.replacement.failure_notice',{memberId:peer.id,lossId:loss.id});
      }catch(error){store.event('session.replacement.failure_notice_failed',{memberId:peer.id,lossId:loss.id,error:describeError(error)});}
      finally{finished=true;releaseWrite?.();}
    }

  integrationIssues(peerId:string,includeMessage=false){
      const peer=this.environment.store.peer(peerId),owner=peer.owner;

      const issues=this.services.pairAnomalies.issues(peerId).filter(issue=>issue.kind!=='mod_stale'&&issue.kind!=='mod_missing'&&issue.kind!=='mcp_cleanup_incomplete');
      const cleanup=peer.host==='codex'&&this.environment.store.cooperationFor(peerId)?readMcpCleanup(this.environment.store,peer):undefined;
      if(cleanup?.survivors.length)issues.push({kind:'mcp_cleanup_incomplete',message:mcpCleanupMessage(cleanup.survivors),firstSeenAt:cleanup.since??cleanup.at});
      const mod=this.services.pairAnomalies.modStatus(peer,includeMessage);
      const endpoint=peer.host==='codex'&&this.services.daemons.hasWaits?currentMemberEndpoint(this.environment.store,peer):undefined;
      const since=endpoint&&this.services.daemons.waitSince(peer,endpoint);
      const waiting=since!==undefined&&Date.now()-since>=QUIET_MS?[{
        peerId,host:peer.host,code:'native_thread_unconfirmed',since,human_message:codexRequestWaiting,
        model_message:"Codex hasn't answered nxbridge's request for this session yet. Messages are kept; nxbridge re-checks automatically.",
        ...(includeMessage?{message:codexRequestWaiting}:{})
      }]:[];
      const extra=mod?[...waiting,mod]:waiting;
      if(!issues.length)return extra;

      const homes=this.environment.store.activeEndpoints(peerId).map(endpoint=>endpoint.configHome??this.environment.config.codexHome??codexHome());
      const configHome=!homes.length?this.environment.config.codexHome??codexHome():homes.every(home=>sameDirectory(home,homes[0]!))?homes[0]:undefined;
      const mapped=issues.map(issue=>({peerId,host:peer.host,code:issue.kind,...(includeMessage||issue.kind==='launch_failed'?{message:issue.message}:{}),
        ...(['hooks_restart_required','contract_inactive','subagent_completion_held'].includes(issue.kind)?{owner,...(owner==='user'&&peer.sessionId?{session_id:peer.sessionId,name:peer.name,...(peer.host==='codex'&&configHome?{resume_command:codexResumeCommand(peer.sessionId,configHome)}:{})}:{})}:{}),
        ...(issue.kind==='hooks_trust_required'&&configHome&&!sameDirectory(configHome,codexHome())?{config_home:configHome}:{}),
        ...(issue.kind==='mcp_cleanup_incomplete'&&cleanup?{since:this.conditions.cleanupSince(peer,cleanup),human_message:mcpCleanupMessage(cleanup.survivors,true),
          model_message:issue.message,processes:cleanup.survivors.map(({pid,image})=>({pid,...(image?{image}:{})}))}:{})}));
      return[...mapped,...extra];
    }

  deliveryAdmission(peer:Peer,pair:Pair,permission:PermissionGuidance|undefined){
    const {store}=this.environment;
    return{inbound:store.deliveryAdmissionCounts(pair.id,partnerOf(pair,peer.id)),outbound:store.deliveryAdmissionCounts(pair.id,peer.id),approval_required:permission?.state==='class_mismatch'};
  }


  observedClaudeChild(id:string):ClaudeChildRecord|undefined{
    const {home}=this.environment;
    let entry=this.childFiles.get(id);
    if(!entry){entry={file:claudeChildFile(home,id)};this.childFiles.set(id,entry);}
    const stat=()=>statSync(entry.file,{bigint:true,throwIfNoEntry:false});
    let before;
    try{before=stat();}catch{entry.cached=undefined;return claudeChild(home,id);}
    if(entry.cached&&before&&sameChildFile(entry.cached.stat,before))return structuredClone(entry.cached.record);
    entry.cached=undefined;
    if(!before)return;
    const record=claudeChild(home,id);
    if(record&&before.ino&&before.isFile()){
      let after;
      try{after=stat();}catch{return claudeChild(home,id);}
      if(!after||!sameChildFile(before,after))return claudeChild(home,id);
      entry.cached={stat:after,record:structuredClone(record)};
    }
    return record;
  }
  peerHealth(peer:Peer,mode:HealthMode=false,loginAttempts?:Map<string,LoginAttempt>,
    readChild?:(id:string)=>ClaudeChildRecord|undefined,observed?:{endpoint:Endpoint|undefined}):TurnHealth|undefined{
      if(!this.hooks.enabled(peer.id))return;
      const child=peer.host==='claude'?(readChild?readChild(peer.id):peer.state==='offline'||mode==='cooperation'?this.observedClaudeChild(peer.id):claudeChild(this.environment.home,peer.id)):undefined;
      const worker=child&&this.claudeHealth(peer,child);
      let health=worker;
      if(!health){
        const endpoint=observed?observed.endpoint:this.environment.store.endpoint(peer.id);
        const current=endpoint?.mode==='app-server'&&peer.sessionId?this.services.health.get(endpoint.address,peer.sessionId):
          endpoint&&this.services.foregroundHealth.get(peer,endpoint);
        health=this.modelRequestHealth(peer,endpoint,current,mode);
      }
      if(peer.host==='claude'&&health)health=this.claudeTurns.view(peer,health,worker?child:undefined);
      if(loginAttempts&&['root','fork'].includes(peer.kind)&&health){
        const rejection=loginRejection(peer.host,health);
        const paths=rejection&&this.loginAttempt(peer,health,worker?child:undefined);
        if(rejection&&paths)loginAttempts.set(peer.id,{rejection,...paths});
      }
      return health;
    }


  private loginAttempt(peer:Peer,health:TurnHealth,child?:ClaudeChildRecord):LoginPaths|undefined{
    const {store,home}=this.environment,endpoint=currentMemberEndpoint(store,peer);
    if(!endpoint||!peer.sessionId)return;
    const {pid,procStart}=endpoint.native??endpoint;
    if(child){
      if(child.sessionId!==peer.sessionId||child.native&&(child.native.pid!==pid||child.native.startedAt!==procStart))return;
      return loginPaths(child);
    }
    if(peer.host==='claude'){
      if(health.source!=='native-mod'||!health.terminal||endpoint.mode!=='claude-inbox')return;
      if(peer.owner==='user')return {};
      let proof;
      try{proof=nativeOwnership(home,peer.id);}catch{return {};}
      return proof?.phase==='bound'&&!proof.releasedToUser&&proof.peerId===peer.id&&proof.sessionId===peer.sessionId&&
        proof.native?.pid===pid&&proof.native.startedAt===procStart?loginPaths(proof):{};
    }
    if(endpoint.mode!=='app-server')return peer.owner==='user'?{}:undefined;
    const origin=this.services.health.loginRuntime(endpoint.address,peer.sessionId,health.turnId);
    if(origin&&(origin.runtimeId!==endpoint.runtimeId||origin.pid!==pid||origin.procStart!==procStart))return;

    if(peer.owner==='user'||endpoint.daemon||!origin&&!(health.modelRequest?.source==='native-log'&&health.modelRequest.statusCode===401))return {};
    const proof=store.setting<ManagedIncident['proof']&{sessionId:string}>('managedLaunchProof:'+peer.id);
    return proof&&endpoint.runtimeId&&pid&&procStart&&proof.sessionId===peer.sessionId&&proof.runtimeId===endpoint.runtimeId&&proof.endpoint===endpoint.address&&
      proof.pid===pid&&proof.procStart===procStart?loginPaths(proof):{};
  }

  modelRequestHealth(peer:Peer,endpoint:Endpoint|undefined,health:TurnHealth|undefined,mode:HealthMode=false):TurnHealth|undefined{
    const images=peer.host==='codex'&&health?.state==='failed'?this.hooks.codexImages?.():undefined;

    const failedAt=mode==='notice'&&!health?.imageRejection&&!health?.loginRejection?health?.lastEventAt:undefined;
    const exposure=endpoint&&health&&images?.codexExposure(peer,endpoint,health.turnId,failedAt);
    const pending=!!exposure&&!exposure.rejection&&!health?.imageRejection&&!health?.loginRejection;
    const result=this.readModelRequest(peer,endpoint,health,mode,pending,exposure?.logUntil);
    if(!exposure||!endpoint||!result||result.loginRejection)return result;
    let image=exposure.rejection;
    if(!image&&mode==='notice'&&result.imageRejection&&images?.rejectExposed(peer,endpoint,result.turnId,result.imageRejection))
      image=result.imageRejection;
    return image?{...result,imageRejection:image,bridgeImagesPaused:true,error:'模型服务拒绝了图片输入'}:result;
  }

  private readModelRequest(peer:Peer,endpoint:Endpoint|undefined,health:TurnHealth|undefined,mode:HealthMode,pendingImages:boolean,until?:number):TurnHealth|undefined{
      const pending=this.pendingToolEvidence.get(peer.id);
      if(health&&peer.host==='codex'&&this.shouldCheckTools(health)){
        if(pending?.scope===this.pendingToolScope(peer,endpoint,health)){

          const observed=pending.completed?health.tools.filter(id=>!pending.completed!.has(id)):health.tools;
          const tools=[...new Set([...observed,...pending.calls.map(call=>call.id)])];
          const verified=health.progressEvidence!==false&&pending.complete;
          const since=pending.calls.reduce((time,call)=>Math.max(time,call.at),health.lastProgressAt);
          const sleepUntil=verified&&tools.length===1?pending.calls[0]?.sleepUntil:undefined;

          const state=health.state!=='waitingTool'?health.state:Date.now()-health.lastProgressAt>=SILENCE_MS?'silent':'running';
          health={...health,tools,state:tools.length?'waitingTool':state,progressEvidence:observed.length?health.progressEvidence:verified,
            ...(tools.length?{toolWait:{since,...(sleepUntil===undefined?{}:{sleepUntil})}}:{})};
        }else if(!health.tools.length)health={...health,progressEvidence:false};
      }

      if(!health||health.state==='ready'&&mode!==true&&mode!=='compact'||peer.host!=='codex'||!peer.sessionId||!endpoint?.configHome||!endpoint.pid)return health;

      if(health.state==='waitingTool'&&health.tools.length&&!health.retry&&mode!==true)return health;
      const age=Date.now()-health.lastProgressAt;
      const fresh=health.state==='running'&&age>=0&&age<MODEL_LOG_INTERVAL_MS;

      const probe=health.state==='ready'?'completed':health.state==='failed'?'failed':health.retry||health.state==='networkRetrying'?'retry':
        mode===true||age<0||age>=RECENT_PROGRESS_MS?'diagnostic':
        fresh&&health.progressEvidence&&health.observedProgressAt===health.lastProgressAt?{progressAt:health.lastProgressAt}:
        fresh&&mode==='cooperation'&&endpoint.mode==='app-server'&&this.services.health.awaitingFirstProgress(endpoint.address,peer.sessionId)?'cached':'passive';
      return withModelRequest(health,this.modelRequests.read(endpoint.configHome,peer.sessionId,health.turnId,endpoint.pid,
        health.state==='ready'||health.state==='failed'&&!pendingImages?health.lastEventAt:undefined,probe,mode===true,until));
    }

  private shouldCheckTools(health:TurnHealth):boolean{
      return ['running','silent','waitingTool','networkRetrying'].includes(health.state)&&Date.now()-health.lastProgressAt>=QUIET_MS;
  }

  private pendingToolScope(peer:Peer,endpoint:Endpoint|undefined,health:TurnHealth):string{
      return JSON.stringify([peer.sessionId,endpoint?.epoch,endpoint?.active,endpoint?.bindingEpoch,health.turnId,health.lastEventAt,health.lastProgressAt,health.state,health.tools,endpoint?.mode==='app-server'?this.services.health.revision(endpoint.address,peer.sessionId!):null]);
    }

  private claimTurnHealthProbe(peer:Peer,endpoint:Endpoint):boolean{
      const key=JSON.stringify([peer.sessionId,endpoint.address,endpoint.epoch]),previous=this.turnHealthProbes.get(peer.id),now=Date.now();
      if(previous?.key===key&&recent(previous.at,RECENT_PROGRESS_MS,now))return false;
      this.turnHealthProbes.set(peer.id,{key,at:now});return true;
    }

  private async probePendingTools(peer:Peer,endpoint:Endpoint,health:TurnHealth,file:unknown,mode?:'patrol',native=false):Promise<TurnHealth|undefined>{
      const scope=this.pendingToolScope(peer,endpoint,health),evidence=await readCodexPendingTools(file,peer.sessionId!,health.turnId,mode?this.patrolReads:undefined);
      if(this.hooks.stopped())return;
      const current=this.environment.store.peer(peer.id),currentEndpoint=this.environment.store.endpoint(peer.id);
      if(current.sessionId!==peer.sessionId||currentEndpoint?.epoch!==endpoint.epoch)throw new BridgeError('session_changed','工具等待核对期间目标会话已经改变。');
      const latest=native||endpoint.mode==='app-server'?this.services.health.get(endpoint.address,peer.sessionId!):this.services.foregroundHealth.get(current);

      if(latest&&this.pendingToolScope(current,currentEndpoint,latest)===scope){
        const completed=latest.tools.filter(id=>evidence?.completed?.has(id));
        this.pendingToolEvidence.delete(peer.id);this.pendingToolEvidence.set(peer.id,{scope,calls:evidence?.calls??[],complete:evidence?.complete===true,
          ...(completed.length?{completed:new Set(completed)}:{})});
        while(this.pendingToolEvidence.size>64)this.pendingToolEvidence.delete(this.pendingToolEvidence.keys().next().value!);
      }
      return latest;
    }

  claudeHealth(peer:Peer,child:ClaudeChildRecord):TurnHealth|undefined{
      if(child.phase!=='active'||peer.owner!=='nxbridge')return;
      const start=this.environment.store.setting<number>('claudeTurnStart:'+peer.id),value=child.health;
      if(start&&peer.state==='busy'&&(!value||value.lastEventAt<start))return{turnId:peer.sessionId+':'+start,lastProgressAt:start,lastEventAt:start,state:Date.now()-start>=SILENCE_MS?'silent':'running',tools:[]};
      if(!value)return;
      return{...normalizeClaudeTurnHealth(value),state:peer.state==='needsHuman'?'needsHuman':['ready','failed','needsHuman'].includes(value.state)?value.state:value.retry?'networkRetrying':value.tools.length?'waitingTool':Date.now()-value.lastProgressAt>=SILENCE_MS?'silent':'running'};
    }

  deliverySucceeded(groupId:string,recipient:string,effect:DeliveryScope):void{
      const {store}=this.environment;
      store.transaction(()=>{
        if(!this.services.incidents.confirmReceipt(groupId,recipient,effect))return;

        if(!('subjectId'in effect)||effectReader(store,groupId,recipient).deliveryStatus(effect)!=='ready')return;
        const now=Date.now();
        store.setSetting('functionalDelivery:'+recipient,now);
        store.setSetting('functionalDeliveryScope:'+recipient,effect);
        if(store.pairFor(recipient)?.id===groupId)this.services.deliveryHealth.succeeded(groupId,effect.subjectId,now);
      });
    }

  async probeTurnHealth(peer:Peer,endpoint:Endpoint,mode?:'patrol',read?:()=>ReturnType<typeof readCodexThread>):Promise<TurnHealth|undefined>{
    const {store}=this.environment;
      this.hooks.requireEnabled(peer);
      const currentRevision=()=>this.services.health.revision(endpoint.address,peer.sessionId!);
      const revision=currentRevision(),identity=this.services.incidents.scope(peer,endpoint);
      const sameMember=()=>this.services.incidents.scope(store.peer(peer.id),store.endpoint(peer.id))===identity;
      const priorFailure=this.failedRuntimeProbes.get(peer.id);
      let result:{thread:Awaited<ReturnType<typeof readCodexThread>>};
      try{
        if(read)result={thread:await read()};
        else{
          const rpc=await this.environment.adapters.codex.connect(endpoint.address);this.hooks.requireEnabled(peer);
          result={thread:await readCodexThread(rpc,peer.sessionId!,{timeout:5000,progress:true})};
        }
      }
      catch(error){
        if(sameMember()){this.services.health.unverified(endpoint.address,peer.sessionId!,revision);this.recordRuntimeProbeFailure(peer,endpoint);}
        throw error;
      }
      if(this.hooks.stopped())return;
      if(result.thread?.id!==peer.sessionId)throw new BridgeError('session_changed','原生状态返回了不同的线程，未处理目标。');
      const current=store.peer(peer.id),status=result.thread.status;
      if(!sameMember())throw new BridgeError('session_changed','原生状态核对期间目标会话已经改变。');
      if(status?.type&&status.type!=='notLoaded')this.confirmRuntimeProbe(current,store.endpoint(peer.id),priorFailure);

      let observedRevision:number|undefined;
      const observe=()=>{
        if(currentRevision()!==revision)return;
        if(store.peer(peer.id).state==='unknown'&&status?.type)
          store.updatePeer(peer.id,{state:status.activeFlags?.some((flag:string)=>/approval|input/i.test(flag))?'needsHuman':status.type==='active'?'busy':status.type==='idle'?'ready':status.type==='notLoaded'?'offline':'unknown'});
        const observed=this.services.health.read(endpoint.address,result.thread,revision);
        const turn=result.thread.turns?.at(-1);
        if(turn?.id&&turn.id===observed?.turnId)this.hooks.codexTurnRead?.(current,endpoint,turn.id);
        observedRevision=currentRevision();
      };
      if(mode)observe();
      if(current.kind!=='subagent')await this.refreshCodexPermission(current,result.thread.path,mode);
      if(this.hooks.stopped())return;
      if(!sameMember())
        throw new BridgeError('session_changed','历史补证期间目标会话已经改变。');
      if(!mode)observe();
      let health=this.services.health.get(endpoint.address,peer.sessionId!);

      if(observedRevision!==currentRevision())return this.modelRequestHealth(peer,endpoint,health);
      const latest=result.thread.turns?.at(-1);
      if(current.kind!=='subagent'&&latest?.id===health?.turnId&&typeof latest?.completedAt==='number')this.hooks.providerPauses?.observeCodex(current,endpoint,latest);

      if(health&&this.shouldCheckTools(health))health=await this.probePendingTools(peer,endpoint,health,result.thread.path??endpoint.nativeSession?.transcriptPath,mode,true);
      return this.modelRequestHealth(peer,endpoint,health);
    }

  private profileScope(peer:Peer,endpoint:Endpoint):string{
    const known=this.environment.store.setting<{sessionId:string;file:string}>('codexTranscript:'+peer.id);
    return JSON.stringify([this.services.incidents.scope(peer,endpoint),peer.owner,endpoint.mode,endpoint.address,endpoint.pid,endpoint.procStart,
      endpoint.configHome,endpoint.nativeSession?.transcriptPath,known?.sessionId===peer.sessionId?known.file:undefined]);
  }

  async refreshCodexPermission(peer:Peer,file:unknown,mode?:'patrol'|'hook'|'continue'):Promise<void>{
    const {store}=this.environment;
      if(!peer.sessionId)return;const endpoint=store.endpoint(peer.id);if(!endpoint)return;
      const key='codexPatrolProfile:'+peer.id,verifiedKey='codexHealthProfile:'+peer.id;

      const passive=mode==='patrol'&&endpoint.mode==='app-server'&&!endpoint.daemon&&peer.owner==='nxbridge'
        &&endpoint.processKind!=='foreground'&&!endpoint.nativeSession?.interactive;

      const task=mode&&!passive&&typeof file==='string'&&file?{file,scope:this.profileScope(peer,endpoint),at:Infinity}:undefined;
      if(task)this.deferredProfiles.set(peer.id,task);
      else if(file&&(!passive||this.deferredProfiles.get(peer.id)?.file!==file))this.deferredProfiles.delete(peer.id);
      const profile=passive?await readPatrolProfile(file,peer.sessionId,this.patrolReads,
        ()=>this.hooks.stopped()?undefined:store.setting<ProfilePatrolCheckpoint>(key)):
        await readHealthProfile(file,peer.sessionId,()=>this.hooks.stopped()?undefined:store.setting<HealthCheckpoint>(verifiedKey),
          mode?this.patrolReads:undefined,mode==='hook'?'cold':'all');

      if(this.hooks.stopped())return;
      if(task){
        if(this.deferredProfiles.get(peer.id)!==task)return;
        if(profile?.deferred){task.at=this.patrolReads.nextWindow;return;}
        this.deferredProfiles.delete(peer.id);
      }
      if(!profile)return;
      const current=store.endpoint(peer.id),currentPeer=store.peer(peer.id);
      if(!current)return;
      if(task?task.scope!==this.profileScope(currentPeer,current):
        currentPeer.sessionId!==peer.sessionId||current.epoch!==endpoint.epoch||current.bindingEpoch!==endpoint.bindingEpoch||
        current.mode!==endpoint.mode||current.address!==endpoint.address||
        current.pid!==endpoint.pid||current.procStart!==endpoint.procStart||current.runtimeId!==endpoint.runtimeId)return;

      store.transaction(()=>{
        if(profile.checkpoint)store.setSetting(key,profile.checkpoint);
        if(profile.verifiedCheckpoint)store.setSetting(verifiedKey,profile.verifiedCheckpoint);
        if(profile.runtime){
          const observed=runtimeProfile(currentPeer,profile.runtime);
          if(!mode||observed.model!==currentPeer.model||observed.effort!==currentPeer.effort)store.updatePeer(peer.id,observed);
        }
        if(endpoint.mode!=='app-server'&&profile.compaction)this.services.communicationTips.cooperation.compacted(peer,profile.compaction.id,profile.compaction.at);
        if(profile.usage)this.services.communicationTips.cooperation.usage(peer,{tokens:profile.usage.inputTokens,at:profile.usage.at});
        const evidence=profile.verifiedSettings&&codexSettingsEvidence(profile.verifiedSettings);
        if(evidence){
          const observed=observeCodexPermission(current,peer.sessionId,evidence,'native-rollout');
          store.saveEndpoint(observed);
          const permission=daemonPermission(observed.codexPermission??{});
          if(permission!==currentPeer.permission)store.updatePeer(peer.id,{permission});
        }
        if(profile.runtime)store.observeRuntimeModel(currentPeer,profile.runtime.model);
      },true);
      if(profile.verifiedSettings&&this.services.foregroundHealth.reconcile(currentPeer,profile.turn)==='paused')this.services.questions.cancelPeer(peer.id);
    }

  private async healthNotice(pairId:string,peer:Peer,id:string,message:string,source?:RuntimeNotice['source']):Promise<'submitted'|'pending'|'unknown'|'denied'>{
    const {store}=this.environment;
      const pair=store.pairById(pairId);if(!pair||pair.archived||pair.paused)return'pending';
      const target=store.peer(partnerOf(pair,peer.id)),endpoint=store.endpoint(target.id);if(!endpoint||!target.sessionId||['paused','needsHuman','offline'].includes(target.state))return'pending';
      if(this.noticeBlocked(pair,target))return'pending';
      if(!this.hooks.ownedClaudeLaunchReady(target))return'pending';
      const actor:Actor={host:target.host,memberId:target.id,sessionId:target.sessionId,callId:randomUUID(),...(store.bindings.current(target.id)?{binding:{key:store.bindings.current(target.id)!.key,epoch:store.bindings.current(target.id)!.epoch}}:{})};
      let admitted:RuntimeNotice|undefined,finished=false,guardHeld=false;
      let releaseWrite:(()=>void)|undefined;
      const unsubmitted=(notice:RuntimeNotice)=>store.transaction(()=>this.services.turnEnds.notSubmitted(target,this.services.deliveryHealth.acknowledge(pairId,target.id,notice.id,'pending',undefined,notice.attemptId)));
      const valid=(notice:RuntimeNotice)=>this.hooks.claudeDeliveryAllowed(target,endpoint)&&this.services.deliveryHealth.submissionCurrent(pairId,target.id,notice.id,notice.attemptId);
      const delivery:DeliveryMessage={id,pairId,from:peer.id,to:target.id,body:message,inReplyTo:null,via:null,callId:id,state:'accepted',createdAt:Date.now(),updatedAt:Date.now(),evidence:null,error:null,attempts:1,notice:true,...(source?{noticeSource:source}:{}),beforeSubmit:async deadline=>{
        const fresh=(await this.prepareNotices(actor,[id],true,true,true))[0];if(!fresh)return false;
        const completionId=fresh.interventionIds?.[0]??fresh.interventionId;
        if(!valid(fresh)){
          guardHeld=true;unsubmitted(fresh);return false;
        }
        if(finished||deadline!==undefined&&performance.now()>=deadline||completionId&&!this.services.turnEnds.reservedReady(pair,completionId)){
          unsubmitted(fresh);return false;
        }
        admitted=fresh;delivery.body=fresh.message;
        releaseWrite=inboxWrites(store).submit(endpoint,deadline);
        return true;
      },senderSnapshot:()=>{
        if(!admitted||!valid(admitted))throw new DeliveryError('notice_changed','通知条件改变，未提交。');
        return store.peer(peer.id);
      }};

      try{
        if(endpoint.daemon){await this.hooks.signalCodexWake(target,endpoint);return'pending';}
        if(endpoint.mode==='embedded'){
          await this.hooks.signalEmbeddedWake(target,endpoint);
          return'pending';
        }
        if(target.host==='codex'){
          await this.hooks.signalCodexWake(target,endpoint);
          return'pending';
        }
        const result=await this.environment.adapters.claude.deliver(target,endpoint,delivery,peer);
        store.event('health.notice',{noticeId:id,peerId:target.id,state:result.state});
        const outcome=result.state==='expired'&&(guardHeld||source==='background_completed')?'pending':result.state==='expired'?'denied':result.state==='unknown'?'unknown':'submitted';
        if(admitted){const notices=this.services.deliveryHealth.acknowledge(pairId,target.id,id,outcome,undefined,admitted.attemptId);if(outcome==='pending')this.services.turnEnds.notSubmitted(target,notices);}
        return outcome;
      }catch(error){
        store.event('health.notice.unknown',{noticeId:id,peerId:target.id,error:describeError(error)});
        const outcome=error instanceof DeliveryError&&!error.uncertain?'pending':'unknown';
        if(admitted)store.transaction(()=>{
          const notices=this.services.deliveryHealth.acknowledge(pairId,target.id,id,outcome,undefined,admitted!.attemptId);
          if(outcome==='pending')this.services.turnEnds.notSubmitted(target,notices);
        });
        return outcome;
      }finally{finished=true;releaseWrite?.();}
    }


  async checkRuntimeIncidents():Promise<void>{
    const {store}=this.environment;
    await Promise.allSettled(store.settingKeys('runtimeIncident').map(key=>{
      const id=key.slice('runtimeIncident:'.length);
      return this.hooks.pumpStage('runtime_incident:'+id,async()=>{
        if(this.hooks.stopped())return;
        const target=store.transaction(()=>reconcileRuntimeIncident(store,id),true);
        if(!target||target.changing||target.member.paused||this.hooks.startupPending?.(id)||!this.hooks.enabled(id))return;
        if(this.services.incidents.canProbe(target.peer,target.endpoint))await this.probeRuntime(target.peer);
      });
    }));
  }

  async checkDeliveryHealth():Promise<void>{
    const {store}=this.environment;
      const now=Date.now();
      if(recent(this.deliveryHealthCheckedAt,5000,now))return;
      this.deliveryHealthCheckedAt=now;
      const monitor=!recent(this.unqueuedHealthCheckedAt,30000,now);if(monitor)this.unqueuedHealthCheckedAt=now;
      if(monitor)await Promise.allSettled(store.activeGroupMembers().map(id=>this.hooks.pumpStage('stale_delivery:'+id,()=>{
        if(!this.hooks.stopped()&&!this.hooks.startupPending?.(id))this.reconcileStaleDelivery(store.peer(id));
      })));


      let ready:{observe:()=>boolean;resolve:(current:boolean)=>void;reject:(error:unknown)=>void}[]=[];
      const record=(observe:()=>boolean)=>new Promise<boolean>((resolve,reject)=>{
        ready.push({observe,resolve,reject});
        if(ready.length!==1)return;
        queueMicrotask(()=>{
          const batch=ready;ready=[];
          try{
            const apply=()=>batch.map(item=>{
              try{return item.observe();}catch(error){item.reject(error);return false;}
            });
            const results=batch.length===1?apply():store.transaction(apply);
            batch.forEach((item,i)=>item.resolve(results[i]!));
          }catch(error){for(const item of batch)item.reject(error);}
        });
      });
      const checks=store.pairs().filter(pair=>!pair.paused).flatMap(pair=>[pair.codex,pair.claude].map(id=>({pair,id}))).map(({pair,id})=>this.hooks.pumpStage('delivery_health:'+id,async()=>{
        const sender=store.peer(id),partner=store.peer(partnerOf(pair,id)),counts=store.deliveryCounts(pair.id,id,'active');
        if(this.hooks.startupPending?.(id))return;
        if(monitor)this.reconcileStaleDelivery(sender);
        if(!this.hooks.enabled(id)||!this.hooks.enabled(partner.id))return;
        if(!monitor&&!unsettledCount(counts)&&!this.services.deliveryHealth.active(pair.id,id)&&!this.services.deliveryHealth.hasPending(pair.id,id))return;
        const scope=this.noticeScope(pair,sender),effect=effectReader(store,pair.id,id).capture(),availability=await this.deliveryAvailability(sender,partner);
        const current=()=>{
          if(this.hooks.stopped())return false;
          const active=store.pairFor(id);
          return active?.id===pair.id&&!active.paused&&scope===this.noticeScope(active,store.peer(id))&&effectReader(store,pair.id,id).status(effect)==='ready';
        };
        if(!await record(()=>{
          if(!current())return false;
          this.services.deliveryHealth.observe(pair,sender,partner,store.deliveryCounts(pair.id,id,'active'),availability,monitor,scope);
          return true;
        })||!current())return;
        const endpoint=store.endpoint(sender.id);

        if(!endpoint||sender.host==='claude'&&endpoint.questionSupport||['paused','needsHuman','offline'].includes(sender.state))return;
        if(endpoint.mode==='embedded'&&sender.state!=='ready')return;

        for(const notice of this.services.deliveryHealth.peek(pair.id,id).filter(n=>n.wake===true&&(!n.readyOnly||this.services.turnEnds.ready(pair)))){
          await this.healthNotice(pair.id,partner,notice.id,notice.message,notice.source);
        }
      }));

      await Promise.allSettled([...checks,this.checkRuntimeIncidents()]);
    }

  private async checkTurnOnce(id:string,check:()=>Promise<void>):Promise<void>{
    if(this.checkingTurns.has(id))return;
    this.checkingTurns.add(id);
    try{await check();}finally{this.checkingTurns.delete(id);}
  }


  private async continueProfiles():Promise<void>{
    if(!this.deferredProfiles.size||this.hooks.stopped())return;
    const {store}=this.environment,now=performance.now();
    const due=[...this.deferredProfiles].filter(([,task])=>task.at<=now);
    await Promise.allSettled(due.map(([id,task])=>this.hooks.pumpStage('turn_health_member:'+id,()=>this.checkTurnOnce(id,async()=>{
      if(this.hooks.stopped()||this.deferredProfiles.get(id)!==task)return;
      const peer=store.getPeer(id),endpoint=store.endpoint(id);
      if(!peer||!endpoint||!this.hooks.enabled(id)||task.scope!==this.profileScope(peer,endpoint)){
        this.deferredProfiles.delete(id);return;
      }
      if(this.hooks.startupPending?.(id)||this.hooks.restoring?.(id)||store.cooperationFor(id)?.paused)return;
        await this.refreshCodexPermission(peer,task.file,'continue');
    }))));
  }

  async checkTurnHealth():Promise<void>{
      const now=Date.now();
      if(recent(this.healthCheckedAt,30000,now))return this.continueProfiles();this.healthCheckedAt=now;
      const {store}=this.environment;

      const probe=(id:string,work:Promise<boolean>)=>{
        if(this.hooks.restoring?.(id)){void this.trackHealth(work);return;}
        return work;
      };
      const active=store.pairs().filter(pair=>!pair.paused);
      const pairs=active.map(pair=>probe(pair.codex,this.hooks.pumpStage('turn_health:'+pair.id,()=>this.checkTurnOnce(pair.codex,()=>this.checkPairTurnHealth(pair)))));
      const members=store.rooms.activeGroups().filter(room=>!room.paused).flatMap(room=>store.rooms.members(room.id))
        .map(member=>store.peer(member.peerId));
      const claude=[...active.map(pair=>pair.claude),...members.filter(peer=>peer.host==='claude').map(peer=>peer.id)];
      await Promise.allSettled([...pairs,
        ...members.filter(peer=>peer.host==='codex').map(peer=>probe(peer.id,this.hooks.pumpStage('turn_health_member:'+peer.id,()=>this.checkTurnOnce(peer.id,()=>this.checkRoomTurnHealth(peer))))),
        ...claude.map(id=>this.hooks.pumpStage('turn_health_member:'+id,()=>this.checkTurnOnce(id,()=>this.claudeTurns.check(id))))]);
      await this.continueProfiles();
    }

  private async refreshForegroundTurnHealth(peer:Peer,endpoint:Endpoint):Promise<void>{
    const {store}=this.environment;
    let health=this.services.foregroundHealth.get(peer);
    const known=store.setting<{sessionId:string;file:string}>('codexTranscript:'+peer.id);
    let file:unknown=known?.sessionId===peer.sessionId?known.file:endpoint.nativeSession?.transcriptPath;
    if(endpoint.configHome&&health&&!['ready','failed'].includes(health.state)){
      file??=sessionFile(endpoint.configHome,peer.sessionId!);
      if(file&&known?.file!==file)store.setSetting('codexTranscript:'+peer.id,{sessionId:peer.sessionId,file});
      const scope=this.pendingToolScope(peer,endpoint,health);
      await this.refreshCodexPermission(peer,file,'patrol');
      if(this.hooks.stopped())return;
      const current=store.peer(peer.id),active=store.endpoint(peer.id);
      health=this.services.foregroundHealth.get(current,active);
      if(!health||this.pendingToolScope(current,active,health)!==scope)return;
    }
    if(health&&this.shouldCheckTools(health)&&this.claimTurnHealthProbe(peer,endpoint))await this.probePendingTools(peer,endpoint,health,file,'patrol');
  }

  private async checkRoomTurnHealth(peer:Peer):Promise<void>{
    if(this.hooks.startupPending?.(peer.id)||!this.hooks.enabled(peer.id))return;
    const endpoint=this.environment.store.endpoint(peer.id);if(!peer.sessionId||!endpoint)return;
    if(endpoint.mode!=='app-server')return this.refreshForegroundTurnHealth(peer,endpoint);
    const health=this.peerHealth(peer);
    if(health&&['ready','failed'].includes(health.state)||peer.state!=='busy'&&peer.state!=='unknown'&&!health)return;
    if((!health||!recent(health.lastEventAt,RECENT_PROGRESS_MS)||['silent','networkRetrying'].includes(health.state))&&
      this.claimTurnHealthProbe(peer,endpoint))await this.probeTurnHealth(peer,endpoint,'patrol');
  }

  private turnNoticeTier(pair:Pair,peer:Peer,health:TurnHealth|undefined):1|3{
    const {store}=this.environment;
      if(!health||health.state==='waitingTool'||health.progressEvidence===false||providerBlocked(health)||store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))return 1;
      const since=store.deliveryDependencySince(pair.id,peer.id);if(since===undefined)return 1;

      const contact=Math.max(store.lastMessageFacts(pair.id,peer.id)?.createdAt??0,functionalDeliveryAt(store,peer.id)??0);
      return Date.now()-Math.max(since,contact,health.retry?.since??health.lastProgressAt)>=(health.retry?300000:900000)?3:1;
    }

  private async checkPairTurnHealth(pair:Pair):Promise<void>{
    const {store}=this.environment;
      if(this.hooks.startupPending?.(pair.codex))return;
      if(!this.hooks.enabled(pair.codex)||!this.hooks.enabled(pair.claude))return;
      const peer=store.peer(pair.codex),endpoint=store.endpoint(peer.id);if(!peer.sessionId||!endpoint)return;
      if(endpoint.mode!=='app-server'){
        return this.refreshForegroundTurnHealth(peer,endpoint);
      }
      type Incident={id:string;pairId:string;peerId:string;turnId:string;lastProgressAt:number;recovered?:boolean;scope?:string;endpointEpoch?:string;alertAdmitted?:boolean;recoveryId?:string};
      const incidentKey='turnHealthIncident:'+pair.id;let previous=store.setting<Incident>(incidentKey);
      const recipient=store.peer(pair.claude),scope=this.noticeScope(pair,recipient);
      const managed=this.services.managedRecovery.get(peer.id);if(managed?.pairId===pair.id&&managed.state!=='closed'){if(previous){this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.id);if(previous.recoveryId)this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.recoveryId);store.setSetting(incidentKey,null);}return;}
      if(previous&&(previous.scope&&previous.scope!==scope||previous.endpointEpoch&&previous.endpointEpoch!==endpoint.epoch)){this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.id);if(previous.recoveryId)this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.recoveryId);previous=undefined;store.setSetting(incidentKey,null);}
      let health=this.modelRequestHealth(peer,endpoint,this.services.health.get(endpoint.address,peer.sessionId));

      if(previous&&!previous.recovered&&this.turnNoticeTier(pair,peer,health)<3)this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.id);
      const openTurn=health&&!['ready','failed'].includes(health.state);
      if(peer.state!=='busy'&&peer.state!=='unknown'&&(!previous||previous.recovered)&&!openTurn)return;
      let baselineOnly=false;
      if(!health||!recent(health.lastEventAt,RECENT_PROGRESS_MS)||health.state==='silent'||health.state==='networkRetrying'){

        if(!this.claimTurnHealthProbe(peer,endpoint))return;
        baselineOnly=!this.services.health.hasSnapshot(endpoint.address,peer.sessionId);
        try{health=await this.probeTurnHealth(peer,endpoint,'patrol');}catch(error){store.event('health.probe.failed',{peerId:peer.id,error:describeError(error)});return;}
      }
      if(this.hooks.stopped()||!health||store.pairFor(peer.id)?.id!==pair.id||this.noticeScope(pair,store.peer(recipient.id))!==scope||store.endpoint(peer.id)?.epoch!==endpoint.epoch)return;
      if(previous?.pairId===pair.id&&!previous.recovered&&(health.turnId!==previous.turnId||(health.observedProgressAt??0)>previous.lastProgressAt||['ready','failed','waitingTool'].includes(health.state))){
        previous.recovered=true;store.setSetting(incidentKey,previous);store.event('health.recovered',{peerId:peer.id,turnId:previous.turnId});
        this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.id);
        if(previous.alertAdmitted){
          previous.recoveryId??=randomUUID();store.setSetting(incidentKey,previous);
          const message=`nxbridge runtime monitor (not partner reply or user msg): codex ${health.state==='failed'?'turn failed, not recovered':health.state==='ready'?'turn ended ('+health.completion+')':health.state==='waitingTool'?'native tool wait confirmed; earlier silence alert withdrawn, no new progress claimed':'progress resumed'}, turn ${previous.turnId}; nothing replayed; current turn ${health.turnId}, state ${health.state}${health.error?'; native error: '+health.error:''}`;
          this.services.deliveryHealth.enqueue(pair.id,recipient.id,{id:previous.recoveryId,message,state:'pending',source:'turn_health',kind:'turn_health:'+peer.id,phase:'recovery',scope});
        }
      }
      if(providerBlocked(health)){
        if(previous){this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.id);if(previous.recoveryId)this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.recoveryId);store.setSetting(incidentKey,null);}
        return;
      }
      const tier=this.turnNoticeTier(pair,peer,health);
      if(previous&&!previous.recovered&&previous.turnId===health.turnId){
        if(tier<3)this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.id);
        else if(!previous.alertAdmitted&&!this.services.deliveryHealth.get(pair.id,recipient.id,previous.id))previous=undefined;
        else this.services.deliveryHealth.updatePending(pair.id,recipient.id,previous.id,'Partner work still has no verified progress; work stays queued. No intervention while progress is unverified.',scope,undefined,{tier,wake:false});
      }

      if(baselineOnly||health.progressEvidence===false||!['silent','networkRetrying'].includes(health.state)||previous?.pairId===pair.id&&previous.turnId===health.turnId&&!previous.recovered)return;
      if(store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))return;
      if(previous?.recoveryId)this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.recoveryId);
      const incident:Incident={id:randomUUID(),pairId:pair.id,peerId:peer.id,turnId:health.turnId,lastProgressAt:health.lastProgressAt,scope,endpointEpoch:endpoint.epoch};
      store.setSetting(incidentKey,incident);store.event('health.alert',{...incident,health:{state:health.state,lastEventAt:health.lastEventAt,...(health.retry?{retry:health.retry}:{}),...(health.error?{error:health.error}: {})}});
        const message=`nxbridge runtime monitor (not partner reply or user msg): codex ${health.state}, turn ${health.turnId}, last progress ${displayTimestamp(health.lastProgressAt)}. ${health.retry?'native retry: '+health.retry.message:'no observed progress 10+ min, cause unknown, not proof of deadlock'}. work + msg ledger kept. dont resend tasks or kill processes. tools in progress: ${health.tools.length}${health.retry?'; keep native retry; interrupt/restart cannot repair a provider outage':'; explicit recovery on user request: nxbridge recover codex --turn '+health.turnId}`;
      this.services.deliveryHealth.enqueue(pair.id,recipient.id,{id:incident.id,message,tier,wake:false,state:'pending',source:'turn_health',kind:'turn_health:'+peer.id,phase:'alert',scope});
    }
}
