import {daemonDelivery,nativeDeliveryWait} from '../delivery/delivery-guidance.js';
import {displayTimestamp} from '../../shared/time.js';
import {permissionGuidance} from '../../integration/mcp/permission-guidance.js';
import {observeCodexPermission,codexProfileEvidence} from '../../hosts/codex/codex-permission.js';
import {daemonContextChanged} from '../../hosts/codex/daemon-wake.js';
import {codexResumeCommand} from '../../hosts/codex/codex-hook-text.js';
import {readMcpCleanup,refreshMcpCleanup} from './mcp-cleanup.js';
import {Store} from '../../storage/store.js';
import {brokerRecoveryNotice} from '../broker-outage.js';
import {BridgeError,DeliveryError,describeError} from '../../shared/errors.js';
import {pairMemberIds,partnerOf,type Actor,type BridgeConfig,type Endpoint,type Peer,type Pair} from '../../types.js';
import {codexHome} from '../../shared/local-paths.js';
import {sameDirectory} from '../../shared/files.js';
import {Questions} from '../../integration/mcp/questions.js';
import {runtimeProfile} from '../profiles/runtime-profile.js';
import {type PartnerProfiles} from '../profiles/partner-profile.js';
import {randomUUID} from 'node:crypto';
import {TurnHealthTracker,RECENT_PROGRESS_MS,SILENCE_MS,type DeliveryTurnEvidence,type TurnHealth} from './turn-health.js';
import {ForegroundHealth} from './foreground-health.js';
import {CodexModelRequests,providerBlocked,withModelRequest} from '../../hosts/codex/codex-model-request.js';
import type {DeliveryMessage} from '../../hosts/host-contract.js';
import {claudeChild,type ClaudeChildRecord} from '../../hosts/claude/claude-child.js';
import {normalizeClaudeTurnHealth} from '../../hosts/claude/claude-stream.js';
import {probeProcesses} from '../../process/process.js';
import {DeliveryHealth,STALE_DELIVERY_AGE_MS,staleDeliveryText} from './delivery.js';
import {noticeScope,roomNoticeScope,unsettledCount,type RuntimeAvailability,type RuntimeNotice} from './contracts.js';
import {readCodexThread} from '../../hosts/codex/codex-evidence.js';
import {readCodexPendingTools} from '../../hosts/codex/codex-pending-tools.js';
import {RuntimeIncidents,missingClaudeInboxModelText,missingCodexSocketModelText} from './runtime-incidents.js';
import {SKIPPED} from '../fault-boundary.js';
import {CommunicationTips} from '../delivery/communication-tips.js';
import {IdleNotices} from './idle-notices.js';
import {PairAnomalies} from '../pairing/pair-anomalies.js';
import {ResourceHealth} from './resource-health.js';
import {assertClaudeSession} from '../../hosts/claude/claude-session.js';
import {pairLoss,pairLossKey,pairLossText,type PairLoss} from '../pairing/pair-loss.js';
import {sessionPresence} from '../deleted-sessions.js';
import {claudeAutoStatus} from '../../hosts/claude/claude-auto-mode.js';
import {CodexDaemons,daemonPermission} from '../../hosts/codex/codex-daemon.js';
import {CodexDirectDelivery} from '../../hosts/codex/codex-direct.js';
import {ManagedRecovery,recoveryUserStep,type ManagedIncident} from '../recovery/managed-recovery.js';
import {hostingGate,hostingStatus,hostingRecord} from '../recovery/session-hosting.js';
import {readSessionProfile,sessionFile} from '../../hosts/codex/codex-session-profile.js';
import type {Adapters} from '../coordinator.js';
import type {TurnEndCoordinator} from '../turn-end.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import {GroupHealthNotices} from './group-health-notices.js';
import type {ProviderPauseRuntime} from './provider-pause-runtime.js';

interface HealthEnvironment {readonly store:Store;readonly config:BridgeConfig;readonly adapters:Adapters;readonly home:string;readonly resources?:ResourceHealth;}
interface HealthServices {readonly incidents:RuntimeIncidents;readonly deliveryHealth:DeliveryHealth;readonly communicationTips:CommunicationTips;readonly pairAnomalies:PairAnomalies;readonly idleNotices:IdleNotices;readonly profiles:PartnerProfiles;readonly foregroundHealth:ForegroundHealth;readonly managedRecovery:ManagedRecovery;readonly health:TurnHealthTracker;readonly codexDirect:CodexDirectDelivery;readonly daemons:CodexDaemons;readonly questions:Questions;readonly turnEnds:TurnEndCoordinator;}
interface HealthHooks {
 hostingStatus(peer:Peer):ReturnType<typeof hostingStatus>;
 publicRecoveryIncident(peer:Peer,incident:ManagedIncident):ManagedIncident;
 stopped():boolean;
 startupPending?(id:string):boolean;
 actor(input:Actor):Peer;
 enabled(id:string):boolean;
 requireEnabled(peer:Peer):void;
 ownedClaudeLaunchReady(peer:Peer):boolean;
 claudeDeliveryAllowed(peer:Peer,endpoint:Endpoint):boolean;
 ownedClaudeLaunchFailure(peer:Peer):Peer['launchFailure'];
 signalCodexWake(peer:Peer,endpoint:Endpoint):Promise<void|typeof SKIPPED>;
 signalEmbeddedWake(peer:Peer,endpoint:Endpoint):Promise<void>;
 imageWakePaused(peer:Peer,endpoint:Endpoint):Promise<boolean>;
 refreshHookTrust(peer:Peer):void;
 runtimeProbeFailed(id:string):void;
 agyDeliveryTurn?(peer:Peer,endpoint:Endpoint):DeliveryTurnEvidence|undefined;
 agyHealth?(peer:Peer):TurnHealth|undefined;
 roomPickup?(peer:Peer):import('../pairing/pair-anomalies.js').IntegrationEvidence['pickup'];
 providerPauses?:ProviderPauseRuntime;
 pumpStage(stage:string,work:()=>unknown|Promise<unknown>):Promise<boolean>;
}

const codexProbeScope=(peer:Peer,endpoint:Endpoint|undefined):string|undefined=>
  peer.host==='codex'&&peer.owner==='nxbridge'&&endpoint?.active&&endpoint.mode==='app-server'&&!endpoint.daemon
    ?JSON.stringify([peer.sessionId,endpoint.address,endpoint.epoch,endpoint.bindingEpoch,endpoint.runtimeId,endpoint.native?.pid??endpoint.pid,endpoint.native?.procStart??endpoint.procStart]):undefined;
interface RuntimeProbeFailure {scope:string;retryAt:number}


export class BrokerHealthCoordinator {
  private noticeAbort=new AbortController();
  private modelRequests=new CodexModelRequests();
  private deliveryHealthCheckedAt=0;
  private unqueuedHealthCheckedAt=0;
  private runtimeProbes=new Map<string,{key:string;at:number;work:Promise<RuntimeAvailability>}>();
  private failedRuntimeProbes=new Map<string,RuntimeProbeFailure>();
  private healthRequests=new Set<Promise<unknown>>();
  private healthCheckedAt=0;
  private turnHealthProbes=new Map<string,{key:string;at:number}>();
  private pendingToolEvidence=new Map<string,{scope:string;tools:string[];complete:boolean}>();
  private mcpCleanupChecks=new Map<string,Promise<void>>();
  private readonly groupNotices:GroupHealthNotices;
  constructor(private readonly environment:HealthEnvironment,private readonly services:HealthServices,private readonly hooks:HealthHooks){
    this.groupNotices=new GroupHealthNotices(environment.store,services.deliveryHealth);
  }

  groupIssues(peer:Peer){return this.groupNotices.issues(peer);}
  private runtimeEndpoint(id:string):Endpoint|undefined{return this.environment.store.endpoint(id)??this.environment.store.endpoints(id).at(-1);}
  get pending():boolean{return this.healthRequests.size>0;}
  prune(peers:ReadonlyMap<string,unknown>):void{
    for(const records of [this.runtimeProbes,this.failedRuntimeProbes,this.turnHealthProbes,this.pendingToolEvidence])
      for(const id of records.keys())if(!peers.has(id))records.delete(id);
  }
  get abortSignal():AbortSignal{return this.noticeAbort.signal;}
  abortNotices():void{this.noticeAbort.abort();}
  resetTurnCheck():void{this.healthCheckedAt=0;}
  async waitForIdle():Promise<void>{while(this.healthRequests.size)await Promise.all(this.healthRequests);}
  incidentViews(ids:string[]){return this.services.incidents.list(ids.map(id=>({peer:this.environment.store.peer(id),endpoint:this.runtimeEndpoint(id)}))).map(value=>{
    const {store}=this.environment,peer=store.peer(value.peerId),recovery=this.services.managedRecovery.get(value.peerId);
    if(value.code==='codex_socket_target_missing'&&recovery&&['session_busy','runtime_workload_active'].includes(recovery.preconditionCode??''))return value;
    if(['claude_inbox_missing','codex_socket_target_missing'].includes(value.code)&&peer.owner==='nxbridge'&&recovery?.sessionId===peer.sessionId&&['blocked','exhausted','unknown'].includes(recovery.state)){
      const projected=this.hooks.publicRecoveryIncident(peer,recovery);

      const step=projected===recovery?recoveryUserStep(store,peer,recovery):projected.notice?.user_step;
      return{...value,userText:`后台 ${value.code==='claude_inbox_missing'?'Claude':'Codex'} 接收消息的连接文件不见了，自动恢复没有成功（运行 nxbridge status 查看）`,
        action:{owner:'user' as const,text:step??'运行 nxbridge status 查看原因。'}};
    }
    return value;
  });}

  incidentNotes(ids:string[],viewerId?:string){
    const notes:{incidentId?:string;text:string}[]=this.incidentViews(ids).filter(value=>value.state!=='recovering').map(value=>({incidentId:value.id,text:value.code==='claude_inbox_missing'?missingClaudeInboxModelText(this.environment.store.peer(value.peerId),value.peerId===viewerId):value.code==='codex_socket_target_missing'?missingCodexSocketModelText(this.environment.store.peer(value.peerId),value.peerId===viewerId):`Delivery unconfirmed since ${new Date(value.since).toISOString().slice(11,16)} UTC (${value.attempts} attempts, ${value.code}); messages kept, ${value.state==='blocked'?'same request held; inspect status action':'auto-retrying'}; do not resend.`})).slice(0,3);
    for(const id of ids){
      if(notes.length===3)break;
      const pair=this.environment.store.pairFor(id);
      if(pair)notes.push(...this.services.deliveryHealth.notes(pair.id,id,viewerId,3-notes.length));
    }
    return notes;
  }

  deliveryGuidance(peer:Peer,pending?:number,evidence?:{health?:TurnHealth}){
    const {store}=this.environment;
      const endpoint=store.endpoint(peer.id),pair=store.pairFor(peer.id);
      const count=pending??(pair?.paused?store.deliveryCounts(pair.id,partnerOf(pair,peer.id)).accepted:store.pendingCount(peer.id));
      const hosting=this.hooks.hostingStatus(peer);
      const pauseDetail=peer.state==='paused'&&peer.pauseReason==='restart_incomplete'&&hosting?.phase==='blocked'?hostingRecord(store,peer)?.verificationError?.pauseDetail:undefined;
      const auto=claudeAutoStatus(store,peer);
      const failure=this.hooks.ownedClaudeLaunchFailure(peer);
      const direct=peer.host==='codex'&&count>0?this.services.codexDirect.status(peer.id):undefined,wait=direct?.scope===JSON.stringify([pair?.id,JSON.stringify([peer.sessionId,endpoint?.epoch])])?direct.wait:undefined;
      const result={owner:peer.owner,...(peer.state==='paused'&&peer.pauseReason?{pause_reason:peer.pauseReason}:{}),...(pauseDetail?{pause_detail:pauseDetail}:{}),...daemonDelivery(peer,endpoint,count,store.bindings.current(peer.id)?.transitioning,this.services.daemons.canWake(peer,endpoint),pair?.paused,daemonContextChanged(store,peer,endpoint)),...(wait?{delivery_wait:{state:'waiting_native_interaction' as const,reason:'native_thread_state' as const,host:'codex' as const,member_id:peer.id,session_id:peer.sessionId,name:peer.name,pending:count,...wait}}:{}),...nativeDeliveryWait(peer,endpoint,count,evidence?evidence.health:this.peerHealth(peer)),...(hosting?{hosting}:{}),...(auto?{claude_auto_mode:auto}:{}),...(failure?{launchFailure:failure,launch_precondition:failure}:{})};
      const scope=result.delivery_wait&&store.cooperationFor(peer.id);
      if(scope&&result.delivery_wait)result.delivery_wait={...result.delivery_wait,since:store.deliveryDependencySince(scope.id,peer.id)};
      return result;
    }

  probeRuntime(peer:Peer,fresh=false):Promise<RuntimeAvailability>{
      this.hooks.requireEnabled(peer);
      const endpoint=this.runtimeEndpoint(peer.id),key=JSON.stringify([peer.sessionId,peer.owner,endpoint]),cached=this.runtimeProbes.get(peer.id);
      if(cached&&cached.key===key&&Date.now()-cached.at<2000&&!fresh)return cached.work;
      const priorFailure=this.failedRuntimeProbes.get(peer.id);
      if(priorFailure&&priorFailure.scope===codexProbeScope(peer,endpoint))priorFailure.retryAt=Date.now()+5000;
      const work=this.environment.adapters[peer.host].probe(peer,endpoint).then(value=>{

        if(value.deliveryIssue&&this.runtimeEndpoint(peer.id)?.epoch===endpoint?.epoch&&this.environment.store.peer(peer.id).sessionId===peer.sessionId)this.services.incidents.failed(peer,endpoint,new BridgeError(value.deliveryIssue,value.deliveryIssue==='claude_inbox_missing'?'Claude inbox socket pathname missing':'Codex protected socket target pathname missing'));
        return value;
      }).catch(():RuntimeAvailability=>({state:'unknown',reasons:['runtime availability check failed'],checked_at:Date.now()})).then(value=>{
        if(this.runtimeProbes.get(peer.id)?.work===work){
          if(value.state==='blocked'||value.state==='unknown')this.recordRuntimeProbeFailure(peer,endpoint,Date.now()+5000);
          else if(value.state==='reachable'&&value.threadConfirmed)this.confirmRuntimeProbe(peer,endpoint,priorFailure);
        }
        return value;
      });this.runtimeProbes.set(peer.id,{key,at:Date.now(),work});return work;
    }

  runtimeProbeFailed(peer:Peer,endpoint:Endpoint):boolean{
    const failure=this.failedRuntimeProbes.get(peer.id);
    if(!failure)return false;
    if(failure.scope===codexProbeScope(peer,endpoint))return true;
    this.failedRuntimeProbes.delete(peer.id);return false;
  }
  runtimeProbeDue(peer:Peer,endpoint:Endpoint):boolean{
    return this.runtimeProbeFailed(peer,endpoint)&&this.failedRuntimeProbes.get(peer.id)!.retryAt<=Date.now();
  }
  private confirmRuntimeProbe(peer:Peer,endpoint:Endpoint|undefined,prior:RuntimeProbeFailure|undefined):void{
    if(prior&&this.failedRuntimeProbes.get(peer.id)===prior&&prior.scope===codexProbeScope(peer,endpoint))this.failedRuntimeProbes.delete(peer.id);
  }
  recordRuntimeProbeFailure(peer:Peer,endpoint:Endpoint|undefined,retryAt=0):void{
    const scope=codexProbeScope(peer,endpoint);
    if(!scope||this.hooks.stopped())return;
    const existing=this.failedRuntimeProbes.get(peer.id),failure={scope,retryAt};
    if(existing?.scope===scope){

      this.failedRuntimeProbes.set(peer.id,{scope,retryAt:Math.max(existing.retryAt,retryAt)});return;
    }
    const {store}=this.environment;
    store.faults.sync('runtime_probe_signal:'+peer.id,()=>{
      const current=store.getPeer(peer.id);
      if(!current||scope!==codexProbeScope(current,store.endpoint(peer.id)))return;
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
      if(incident)return{...availability,state:incident.state==='blocked'?'blocked':'unknown',reasons:[incident.code],incident,functionalSuccessAt:this.environment.store.setting<number>('functionalDelivery:'+partner.id)};
      return{...availability,functionalSuccessAt:this.environment.store.setting<number>('functionalDelivery:'+partner.id)};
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

  private queuedBehindTurn(peer:Peer,now:number):boolean{
    if(!['busy','ready'].includes(peer.state))return false;
    const {store}=this.environment,endpoint=currentMemberEndpoint(store,peer);
    return !!endpoint&&!!this.recentRecipientDeliveryTurn(peer,endpoint,now);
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

  staleDeliveryFact(sender:Peer){
    const now=Date.now();
    return this.hooks.enabled(sender.id)?this.environment.store.oldestOutgoing(sender.id,now-STALE_DELIVERY_AGE_MS,
      peer=>this.hooks.enabled(peer.id),peer=>this.hooks.providerPauses?.staleDeliveryPaused(peer,now,STALE_DELIVERY_AGE_MS)===true||
        this.queuedBehindTurn(peer,now)):undefined;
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
    this.services.deliveryHealth.reconcileStaleDelivery(member.id,sender.id,scope,this.staleDeliveryFact(sender));
  }

  refreshNoticeConditions(pair:Pair,site:string):void{
    const {store}=this.environment;
      if(!this.hooks.enabled(pair.claude)||!this.hooks.enabled(pair.codex))return;
      this.services.turnEnds.refresh(pair);
      const stages=[...new Set(store.faults.status().filter(value=>value.degraded).map(value=>value.stage.split(':')[0]!))].sort(),key='brokerDegraded:'+pair.id;
      let degraded=store.setting<{id:string}>(key);
      if(stages.length){if(!degraded){degraded={id:randomUUID()};store.setSetting(key,degraded);}}
      else if(degraded){for(const id of pairMemberIds(pair))this.services.deliveryHealth.cancel(pair.id,id,degraded.id);store.setSetting(key,null);degraded=undefined;}
      for(const id of pairMemberIds(pair)){
        const peer=store.peer(id);
        if(degraded)this.services.deliveryHealth.enqueue(pair.id,id,{id:degraded.id,source:'broker_degraded',kind:'broker_degraded',wake:false,state:'pending',scope:this.noticeScope(pair,peer),message:'nxbridge coordinator is reachable but degraded in '+stages.join(', ')+'. Run nxbridge doctor once to inspect the failed stage and broker log; report the cause and next step. Do not replay messages or retry in a loop.'});
        if(peer.host==='codex'){this.hooks.refreshHookTrust(peer);this.checkMcpCleanup(peer);}
        const health=this.peerHealth(peer);
      if(peer.host==='claude')this.hooks.providerPauses?.observeClaude(peer,store.endpoint(peer.id),health);
        this.services.communicationTips.cooperation.observe(peer);
        const failure=this.hooks.ownedClaudeLaunchFailure(peer);
      const pause=this.hooks.providerPauses?.effective(peer);
      this.groupNotices.refresh({id:pair.id,kind:'pair',subject:peer,issues:[],pause,
        peers:()=>pairMemberIds(pair).map(id=>store.peer(id)).map(peer=>({peer,scope:this.noticeScope(pair,peer)}))});
      this.services.pairAnomalies.observe(pair,failure?{...peer,launchFailure:failure}:peer,health,
        this.services.communicationTips.syncReminder(peer,this.environment.config.syncTipMinutes),site);
        this.services.idleNotices.observe(pair,peer,this.environment.config.idleNoticeMinutes);
      }
    }

  refreshRoomNotices():void{
    const {store}=this.environment;
    for(const room of store.rooms.activeGroups()){
      if(room.paused)continue;
      const members=store.rooms.members(room.id).filter(member=>this.hooks.enabled(member.peerId));
      const recipients=members.map(member=>{
        const peer=store.peer(member.peerId);
        return {peer,scope:roomNoticeScope(room.id,member.id,peer,store.endpoint(peer.id)?.epoch,store.bindings.current(peer.id)?.epoch)};
      });
      for(const member of members){
        const peer=store.peer(member.peerId);
        if(this.hooks.startupPending?.(peer.id))continue;
        if(peer.host==='codex'){this.hooks.refreshHookTrust(peer);this.checkMcpCleanup(peer);}
        const endpoint=store.endpoint(peer.id),health=peer.host==='agy'?this.hooks.agyHealth?.(peer):this.peerHealth(peer);
        if(peer.host==='claude')this.hooks.providerPauses?.observeClaude(peer,endpoint,health);
        const failure=this.hooks.ownedClaudeLaunchFailure(peer),subject=failure?{...peer,launchFailure:failure}:peer;
        const pause=this.hooks.providerPauses?.effective(peer);
        const issues=this.services.pairAnomalies.roomIssues(room,subject,health,this.hooks.roomPickup?.(peer));
        this.groupNotices.refresh({id:room.id,kind:'room',subject,membershipId:member.id,issues,health,
          peers:()=>recipients,pause});
      }
    }
  }

  private noticeBlocked(pair:Pair,recipient:Peer):boolean{
    return this.hooks.stopped()||!!this.hooks.startupPending?.(recipient.id)||hostingGate(this.environment.store,recipient)||!this.hooks.enabled(pair.claude)||!this.hooks.enabled(pair.codex);
  }
  async prepareNotices(actor:Actor,ids?:string[],admit=true,requireWake=false,readyBoundary=false):Promise<RuntimeNotice[]>{
    const {store}=this.environment;
      const sender=this.hooks.actor(actor),pair=store.pairFor(sender.id);if(!pair||pair.paused)return[];
      if(this.noticeBlocked(pair,sender))return[];
      this.refreshNoticeConditions(pair,'prepare_notices_before_probe');



      const selectedPending=ids?ids.some(id=>!!this.services.deliveryHealth.get(pair.id,sender.id,id)):this.services.deliveryHealth.due(pair.id,sender.id);
      if(!selectedPending&&!this.services.deliveryHealth.active(pair.id,sender.id))return[];
      const scope=this.noticeScope(pair,sender),partner=store.peer(partnerOf(pair,sender.id)),availability=await this.deliveryAvailability(sender,partner);
      const turnIncident=store.setting<{id:string;recoveryId?:string}>('turnHealthIncident:'+pair.id);
      if(turnIncident)await this.checkPairTurnHealth(pair);
      const current=store.pairFor(sender.id);
      if(!current||current.id!==pair.id||current.paused||this.noticeBlocked(current,store.peer(sender.id))||this.noticeScope(current,this.hooks.actor(actor))!==scope)return[];
      if(['paused','needsHuman','offline'].includes(store.peer(sender.id).state))return[];
      this.services.deliveryHealth.observe(current,store.peer(sender.id),store.peer(partner.id),store.deliveryCounts(pair.id,sender.id),availability,true,scope);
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

  outageRecovery(peer:Peer,admit:boolean,noticeId?:string):RuntimeNotice|undefined{
      const endpoint=this.environment.store.endpoint(peer.id),native=endpoint?.native??endpoint;
      if(!peer.sessionId||!['root','fork'].includes(peer.kind)||!native?.pid||!native.procStart)return;
      return brokerRecoveryNotice(this.environment.home,{host:peer.host,peerId:peer.id,sessionId:peer.sessionId,pid:native.pid,procStart:native.procStart},{admit,noticeId});
    }

  async notifyDeletedReplacementFailure(peer:Peer,loss:PairLoss):Promise<void>{
    const {store}=this.environment;
      const endpoint=this.runtimeEndpoint(peer.id);if(!endpoint||!peer.sessionId)return;
      const current=()=>!this.hooks.stopped()&&this.hooks.enabled(peer.id)&&store.peer(peer.id).sessionId===peer.sessionId&&store.peer(peer.id).state==='ready'&&!store.pairFor(peer.id)&&pairLoss(store,store.peer(peer.id))?.id===loss.id&&this.runtimeEndpoint(peer.id)?.epoch===endpoint.epoch;
      if(!current()||await sessionPresence(store,store.peer(peer.id),probeProcesses,this.environment.home)!=='absent')return;
      const beforeSubmit=async()=>{
        if(await this.hooks.imageWakePaused(peer,endpoint)||!current()||await sessionPresence(store,store.peer(peer.id),probeProcesses,this.environment.home)!=='absent'||!current())return false;
        const fresh=pairLoss(store,store.peer(peer.id));if(!fresh||!fresh.replacement?.terminal)return false;
        store.setSetting(pairLossKey(peer.id),{...fresh,state:'unknown',admitted:true});return true;
      };
      const message=pairLossText(loss),id='deleted-replacement-failure:'+loss.id;
      try{
        if(peer.host==='codex')await this.environment.adapters.codex.wake(peer,endpoint,this.noticeAbort.signal,beforeSubmit,message);
        else await this.environment.adapters.claude.deliver(peer,endpoint,{id,pairId:loss.pair_id,from:peer.id,to:peer.id,body:message,inReplyTo:null,via:null,callId:id,state:'accepted',createdAt:Date.now(),updatedAt:Date.now(),evidence:null,error:null,attempts:1,notice:true,noticeSource:'pair_lost',beforeSubmit},peer);
        store.event('session.replacement.failure_notice',{memberId:peer.id,lossId:loss.id});
      }catch(error){store.event('session.replacement.failure_notice_failed',{memberId:peer.id,lossId:loss.id,error:describeError(error)});}
    }

  integrationIssues(peerId:string,includeMessage=false){
      const peer=this.environment.store.peer(peerId),owner=peer.owner;
      const issues=this.services.pairAnomalies.issues(peerId).filter(issue=>issue.kind!=='mod_stale');
      const stale=this.services.pairAnomalies.modStale(peer);
      if(stale)issues.push(stale.issue);

      const homes=this.environment.store.endpoints(peerId).filter(endpoint=>endpoint.active).map(endpoint=>endpoint.configHome??this.environment.config.codexHome??codexHome());
      const configHome=!homes.length?this.environment.config.codexHome??codexHome():homes.every(home=>sameDirectory(home,homes[0]!))?homes[0]:undefined;
      return issues.map(issue=>({peerId,host:peer.host,code:issue.kind,...(includeMessage||issue.kind==='launch_failed'?{message:issue.message}:{}),
        ...(['hooks_restart_required','contract_inactive','subagent_completion_held'].includes(issue.kind)?{owner,...(owner==='user'&&peer.sessionId?{session_id:peer.sessionId,name:peer.name,...(peer.host==='codex'&&configHome?{resume_command:codexResumeCommand(peer.sessionId,configHome)}:{})}:{})}:{}),
        ...(issue.kind==='hooks_trust_required'&&configHome&&!sameDirectory(configHome,codexHome())?{config_home:configHome}:{}),
        ...(issue.kind==='launch_failed'?{retry_command:'nxbridge open '+peer.host+' --member '+peer.id}:{}),
        ...(issue.kind==='mcp_cleanup_incomplete'?{processes:(readMcpCleanup(this.environment.store,peer)?.survivors??[]).map(({pid,image})=>({pid,...(image?{image}:{})}))}:{})}));
    }

  deliveryAdmission(peer:Peer,pair:Pair){
    const {store}=this.environment;
      const permission=permissionGuidance(store.peer(pair.codex),store.peer(pair.claude),store.endpoint(pair.claude));
      return{inbound:store.deliveryAdmissionCounts(pair.id,partnerOf(pair,peer.id)),outbound:store.deliveryAdmissionCounts(pair.id,peer.id),approval_required:permission?.state==='class_mismatch'};
    }

  peerHealth(peer:Peer):TurnHealth|undefined{
      if(!this.hooks.enabled(peer.id))return;
      const child=peer.host==='claude'?claudeChild(this.environment.home,peer.id):undefined;
      if(child){const health=this.claudeHealth(peer,child);if(health)return health;}
      const endpoint=this.environment.store.endpoint(peer.id);
      const health=endpoint?.mode==='app-server'&&peer.sessionId?this.services.health.get(endpoint.address,peer.sessionId):this.services.foregroundHealth.get(peer);
      return this.modelRequestHealth(peer,endpoint,health);
    }

  modelRequestHealth(peer:Peer,endpoint:Endpoint|undefined,health:TurnHealth|undefined):TurnHealth|undefined{
      const pending=this.pendingToolEvidence.get(peer.id);
      if(health?.state==='silent'&&peer.host==='codex'){
        const current=pending&&pending.scope===this.pendingToolScope(peer,endpoint,health);
        health=current?{...health,tools:[...pending.tools],state:pending.tools.length?'waitingTool':'silent',progressEvidence:health.progressEvidence!==false&&pending.complete}:{...health,progressEvidence:false};
      }
      if(!health||peer.host!=='codex'||!peer.sessionId||!endpoint?.configHome||!endpoint.pid)return health;
      return withModelRequest(health,this.modelRequests.read(endpoint.configHome,peer.sessionId,health.turnId,endpoint.pid));
    }

  private pendingToolScope(peer:Peer,endpoint:Endpoint|undefined,health:TurnHealth):string{
      return JSON.stringify([peer.sessionId,endpoint?.epoch,endpoint?.active,endpoint?.bindingEpoch,health.turnId,health.lastEventAt,health.lastProgressAt,health.state,health.tools,endpoint?.mode==='app-server'?this.services.health.revision(endpoint.address,peer.sessionId!):null]);
    }

  private claimTurnHealthProbe(peer:Peer,endpoint:Endpoint):boolean{
      const key=JSON.stringify([peer.sessionId,endpoint.address,endpoint.epoch]),previous=this.turnHealthProbes.get(peer.id),now=Date.now();
      if(previous?.key===key&&now-previous.at<RECENT_PROGRESS_MS)return false;
      this.turnHealthProbes.set(peer.id,{key,at:now});return true;
    }

  private async probePendingTools(peer:Peer,endpoint:Endpoint,health:TurnHealth,file:unknown):Promise<TurnHealth|undefined>{
      const scope=this.pendingToolScope(peer,endpoint,health),evidence=await readCodexPendingTools(file,peer.sessionId!,health.turnId);
      if(this.hooks.stopped())return;
      const current=this.environment.store.peer(peer.id),currentEndpoint=this.environment.store.endpoint(peer.id);
      if(current.sessionId!==peer.sessionId||currentEndpoint?.epoch!==endpoint.epoch)throw new BridgeError('session_changed','工具等待核对期间目标会话已经改变。');
      const latest=endpoint.mode==='app-server'?this.services.health.get(endpoint.address,peer.sessionId!):this.services.foregroundHealth.get(current);

      if(latest&&this.pendingToolScope(current,currentEndpoint,latest)===scope){
        this.pendingToolEvidence.delete(peer.id);this.pendingToolEvidence.set(peer.id,{scope,tools:evidence?.calls.map(call=>call.id)??[],complete:evidence?.complete===true});
        while(this.pendingToolEvidence.size>64)this.pendingToolEvidence.delete(this.pendingToolEvidence.keys().next().value!);
      }else if(latest?.state==='silent')this.pendingToolEvidence.set(peer.id,{scope:this.pendingToolScope(current,currentEndpoint,latest),tools:[],complete:false});
      return latest;
    }

  claudeHealth(peer:Peer,child:ClaudeChildRecord):TurnHealth|undefined{
      if(child.phase!=='active'||peer.owner!=='nxbridge')return;
      const start=this.environment.store.setting<number>('claudeTurnStart:'+peer.id),value=child.health;
      if(start&&peer.state==='busy'&&(!value||value.lastEventAt<start))return{turnId:peer.sessionId+':'+start,lastProgressAt:start,lastEventAt:start,state:Date.now()-start>=SILENCE_MS?'silent':'running',tools:[]};
      if(!value)return;
      return{...normalizeClaudeTurnHealth(value),state:peer.state==='needsHuman'?'needsHuman':['ready','failed','needsHuman'].includes(value.state)?value.state:value.retry?'networkRetrying':value.tools.length?'waitingTool':Date.now()-value.lastProgressAt>=SILENCE_MS?'silent':'running'};
    }

  deliverySucceeded(peer:Peer,endpoint=this.runtimeEndpoint(peer.id)):void{
      const now=Date.now();this.environment.store.setSetting('functionalDelivery:'+peer.id,now);this.services.incidents.succeeded(peer,endpoint);
      const pair=this.environment.store.pairFor(peer.id);if(pair)this.services.deliveryHealth.succeeded(pair.id,partnerOf(pair,peer.id),now);
    }

  async probeTurnHealth(peer:Peer,endpoint:Endpoint):Promise<TurnHealth|undefined>{
    const {store}=this.environment;
      this.hooks.requireEnabled(peer);
      const revision=this.services.health.revision(endpoint.address,peer.sessionId!);
      const priorFailure=this.failedRuntimeProbes.get(peer.id);
      let result:{thread:Awaited<ReturnType<typeof readCodexThread>>};
      try{const rpc=await this.environment.adapters.codex.connect(endpoint.address);this.hooks.requireEnabled(peer);result={thread:await readCodexThread(rpc,peer.sessionId!,{timeout:5000,progress:true})};}
      catch(error){this.services.health.unverified(endpoint.address,peer.sessionId!,revision);this.recordRuntimeProbeFailure(peer,endpoint);throw error;}
      if(this.hooks.stopped())return;
      if(result.thread?.id!==peer.sessionId)throw new BridgeError('session_changed','原生状态返回了不同的线程，未处理目标。');
      const current=store.peer(peer.id),status=result.thread.status;
      if(current.sessionId!==peer.sessionId||store.endpoint(peer.id)?.epoch!==endpoint.epoch)throw new BridgeError('session_changed','原生状态核对期间目标会话已经改变。');
      if(status?.type&&status.type!=='notLoaded')this.confirmRuntimeProbe(current,store.endpoint(peer.id),priorFailure);
      await this.refreshCodexPermission(current,result.thread.path);
      if(this.hooks.stopped())return;
      if(store.peer(peer.id).sessionId!==peer.sessionId||store.endpoint(peer.id)?.epoch!==endpoint.epoch)
        throw new BridgeError('session_changed','历史补证期间目标会话已经改变。');
      if(this.services.health.revision(endpoint.address,peer.sessionId!)===revision&&store.peer(peer.id).state==='unknown'&&status?.type)store.updatePeer(peer.id,{state:status.activeFlags?.some((flag:string)=>/approval|input/i.test(flag))?'needsHuman':status.type==='active'?'busy':status.type==='idle'?'ready':status.type==='notLoaded'?'offline':'unknown'});
      let health=this.services.health.read(endpoint.address,result.thread,revision);
      const latest=result.thread.turns?.at(-1);
      if(latest?.id===health?.turnId&&typeof latest?.completedAt==='number')this.hooks.providerPauses?.observeCodex(current,endpoint,latest);

      if(health?.state==='silent')health=await this.probePendingTools(peer,endpoint,health,result.thread.path??endpoint.nativeSession?.transcriptPath);
      return this.modelRequestHealth(peer,endpoint,health);
    }

  async refreshCodexPermission(peer:Peer,file:unknown):Promise<void>{
    const {store}=this.environment;
      if(!peer.sessionId)return;const endpoint=store.endpoint(peer.id);if(!endpoint)return;
      const profile=await readSessionProfile(file,peer.sessionId);

      if(this.hooks.stopped())return;
      const current=store.endpoint(peer.id),currentPeer=store.peer(peer.id);
      if(currentPeer.sessionId!==peer.sessionId||current?.epoch!==endpoint.epoch||current.bindingEpoch!==endpoint.bindingEpoch||
        current.mode!==endpoint.mode||current.address!==endpoint.address||
        current.pid!==endpoint.pid||current.procStart!==endpoint.procStart||current.runtimeId!==endpoint.runtimeId)return;
      if(profile.verified&&profile.complete){
        const observed=runtimeProfile(currentPeer,{model:profile.settings.model,effort:profile.settings.reasoningEffort});store.updatePeer(peer.id,observed);
        if(endpoint.mode!=='app-server'&&profile.compaction)this.services.communicationTips.cooperation.compacted(peer,profile.compaction.id,profile.compaction.at);
        if(profile.usage)this.services.communicationTips.cooperation.usage(peer,{tokens:profile.usage.inputTokens,at:profile.usage.at});
      }
      const evidence=codexProfileEvidence(profile);
      if(evidence){const observed=observeCodexPermission(current,peer.sessionId,evidence,'native-rollout');store.saveEndpoint(observed);store.updatePeer(peer.id,{permission:daemonPermission(observed.codexPermission??{})});}
      if(profile.verified&&profile.complete)store.observeRuntimeModel(currentPeer,profile.settings.model);
      if(this.services.foregroundHealth.reconcile(currentPeer,profile)==='paused')this.services.questions.cancelPeer(peer.id);
    }

  private async healthNotice(pairId:string,peer:Peer,id:string,message:string,source?:RuntimeNotice['source']):Promise<'submitted'|'pending'|'unknown'|'denied'>{
    const {store}=this.environment;
      const pair=store.pairById(pairId);if(!pair||pair.archived||pair.paused)return'pending';
      const target=store.peer(partnerOf(pair,peer.id)),endpoint=store.endpoint(target.id);if(!endpoint||!target.sessionId||['paused','needsHuman','offline'].includes(target.state))return'pending';
      if(this.noticeBlocked(pair,target))return'pending';
      if(!this.hooks.ownedClaudeLaunchReady(target)||this.services.profiles.blocks(target))return'pending';
      const actor:Actor={host:target.host,memberId:target.id,sessionId:target.sessionId,callId:randomUUID(),...(store.bindings.current(target.id)?{binding:{key:store.bindings.current(target.id)!.key,epoch:store.bindings.current(target.id)!.epoch}}:{})};
      let admitted=false,finished=false,guardHeld=false;
      const unsubmitted=(notice:RuntimeNotice)=>store.transaction(()=>this.services.turnEnds.notSubmitted(target,this.services.deliveryHealth.outcome(pairId,target.id,notice.id,'pending')));
      const delivery:DeliveryMessage={id,pairId,from:peer.id,to:target.id,body:message,inReplyTo:null,via:null,callId:id,state:'accepted',createdAt:Date.now(),updatedAt:Date.now(),evidence:null,error:null,attempts:1,notice:true,...(source?{noticeSource:source}:{}),beforeSubmit:async deadline=>{
        if(await this.hooks.imageWakePaused(target,endpoint))return false;
        const fresh=(await this.prepareNotices(actor,[id],true,true,true))[0];if(!fresh)return false;
        const completionId=fresh.interventionIds?.[0]??fresh.interventionId;
        if(!this.hooks.claudeDeliveryAllowed(target,endpoint)){
          guardHeld=true;unsubmitted(fresh);return false;
        }
        if(finished||deadline!==undefined&&performance.now()>=deadline||this.services.profiles.blocks(store.peer(target.id))||completionId&&!this.services.turnEnds.reservedReady(pair,completionId)){
          unsubmitted(fresh);return false;
        }
        admitted=true;delivery.body=fresh.message;return true;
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
        if(await this.hooks.imageWakePaused(target,endpoint))return'pending';
        const result=await this.environment.adapters.claude.deliver(target,endpoint,delivery,peer);
        store.event('health.notice',{noticeId:id,peerId:target.id,state:result.state});
        const outcome=result.state==='expired'&&(guardHeld||source==='background_completed')?'pending':result.state==='expired'?'denied':result.state==='unknown'?'unknown':'submitted';
        if(admitted){const notices=this.services.deliveryHealth.outcome(pairId,target.id,id,outcome);if(outcome==='pending')this.services.turnEnds.notSubmitted(target,notices);}
        return outcome;
      }catch(error){
        store.event('health.notice.unknown',{noticeId:id,peerId:target.id,error:describeError(error)});
        const outcome=error instanceof DeliveryError&&!error.uncertain?'pending':'unknown';
        if(admitted)store.transaction(()=>{
          const notices=this.services.deliveryHealth.outcome(pairId,target.id,id,outcome);
          if(outcome==='pending')this.services.turnEnds.notSubmitted(target,notices);
        });
        return outcome;
      }finally{finished=true;}
    }

  async checkDeliveryHealth():Promise<void>{
    const {store}=this.environment;
      if(Date.now()-this.deliveryHealthCheckedAt<5000)return;this.deliveryHealthCheckedAt=Date.now();
      const monitor=Date.now()-this.unqueuedHealthCheckedAt>=30000;if(monitor)this.unqueuedHealthCheckedAt=Date.now();
      if(monitor)await Promise.allSettled(store.activeGroupMembers().map(id=>this.hooks.pumpStage('stale_delivery:'+id,()=>{
        if(!this.hooks.stopped()&&!this.hooks.startupPending?.(id))this.reconcileStaleDelivery(store.peer(id));
      })));
      await Promise.allSettled(store.pairs().filter(pair=>!pair.paused).flatMap(pair=>[pair.codex,pair.claude].map(id=>({pair,id}))).map(({pair,id})=>this.hooks.pumpStage('delivery_health:'+id,async()=>{
        const sender=store.peer(id),partner=store.peer(partnerOf(pair,id)),counts=store.deliveryCounts(pair.id,id);
        if(this.hooks.startupPending?.(id))return;
        if(monitor)this.reconcileStaleDelivery(sender);
        if(!this.hooks.enabled(id)||!this.hooks.enabled(partner.id))return;
        if(!monitor&&!unsettledCount(counts)&&!this.services.deliveryHealth.active(pair.id,id)&&!this.services.deliveryHealth.hasPending(pair.id,id))return;
        const availability=await this.deliveryAvailability(sender,partner);
        if(this.hooks.stopped()||store.pairFor(id)?.id!==pair.id||store.pairFor(id)?.paused)return;
        this.services.deliveryHealth.observe(pair,sender,partner,counts,availability,monitor,this.noticeScope(pair,store.peer(id)));
        const endpoint=store.endpoint(sender.id);

        if(!endpoint||sender.host==='claude'&&endpoint.questionSupport||['paused','needsHuman','offline'].includes(sender.state))return;
        if(endpoint.mode==='embedded'&&sender.state!=='ready')return;

        for(const notice of this.services.deliveryHealth.peek(pair.id,id).filter(n=>n.wake===true&&(!n.readyOnly||this.services.turnEnds.ready(pair)))){
          await this.healthNotice(pair.id,partner,notice.id,notice.message,notice.source);
        }
      })));
    }

  async checkTurnHealth():Promise<void>{
      if(Date.now()-this.healthCheckedAt<30000)return;this.healthCheckedAt=Date.now();
      const {store}=this.environment;
      const pairs=store.pairs().filter(pair=>!pair.paused).map(pair=>this.hooks.pumpStage('turn_health:'+pair.id,()=>this.checkPairTurnHealth(pair)));
      const members=store.rooms.activeGroups().filter(room=>!room.paused).flatMap(room=>store.rooms.members(room.id))
        .map(member=>store.peer(member.peerId)).filter(peer=>peer.host==='codex');
      await Promise.allSettled([...pairs,...members.map(peer=>this.hooks.pumpStage('turn_health_member:'+peer.id,()=>this.checkRoomTurnHealth(peer)))]);
    }

  private async refreshForegroundTurnHealth(peer:Peer,endpoint:Endpoint):Promise<void>{
    const {store}=this.environment;
    let health=this.services.foregroundHealth.get(peer);
    const known=store.setting<{sessionId:string;file:string}>('codexTranscript:'+peer.id);
    let file:unknown=known?.sessionId===peer.sessionId?known.file:endpoint.nativeSession?.transcriptPath;
    if(endpoint.configHome&&health&&!['ready','failed'].includes(health.state)){
      file??=sessionFile(endpoint.configHome,peer.sessionId!);
      if(file&&known?.file!==file)store.setSetting('codexTranscript:'+peer.id,{sessionId:peer.sessionId,file});
      await this.refreshCodexPermission(peer,file);
      health=this.services.foregroundHealth.get(store.peer(peer.id));
    }
    if(health?.state==='silent'&&this.claimTurnHealthProbe(peer,endpoint))await this.probePendingTools(peer,endpoint,health,file);
  }

  private async checkRoomTurnHealth(peer:Peer):Promise<void>{
    if(this.hooks.startupPending?.(peer.id)||!this.hooks.enabled(peer.id))return;
    const endpoint=this.environment.store.endpoint(peer.id);if(!peer.sessionId||!endpoint)return;
    if(endpoint.mode!=='app-server')return this.refreshForegroundTurnHealth(peer,endpoint);
    const health=this.peerHealth(peer);
    if(health&&['ready','failed'].includes(health.state)||peer.state!=='busy'&&peer.state!=='unknown'&&!health)return;
    if((!health||Date.now()-health.lastEventAt>=RECENT_PROGRESS_MS||['silent','networkRetrying'].includes(health.state))&&
      this.claimTurnHealthProbe(peer,endpoint))await this.probeTurnHealth(peer,endpoint);
  }

  private turnNoticeTier(pair:Pair,peer:Peer,health:TurnHealth|undefined):1|3{
    const {store}=this.environment;
      if(!health||health.state==='waitingTool'||health.progressEvidence===false||providerBlocked(health)||store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))return 1;
      const since=store.deliveryDependencySince(pair.id,peer.id);if(since===undefined)return 1;

      const contact=Math.max(store.lastMessageFacts(pair.id,peer.id)?.createdAt??0,store.setting<number>('functionalDelivery:'+peer.id)??0);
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
      if(!health||Date.now()-health.lastEventAt>=RECENT_PROGRESS_MS||health.state==='silent'||health.state==='networkRetrying'){

        if(!this.claimTurnHealthProbe(peer,endpoint))return;
        baselineOnly=!this.services.health.hasSnapshot(endpoint.address,peer.sessionId);
        try{health=await this.probeTurnHealth(peer,endpoint);}catch(error){store.event('health.probe.failed',{peerId:peer.id,error:describeError(error)});return;}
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
        else this.services.deliveryHealth.updatePending(pair.id,recipient.id,previous.id,'Partner work still has no verified progress; continue independent work and inspect nxbridge status before changing the held task.',scope,undefined,{tier,wake:false});
      }

      if(baselineOnly||health.progressEvidence===false||!['silent','networkRetrying'].includes(health.state)||previous?.pairId===pair.id&&previous.turnId===health.turnId&&!previous.recovered)return;
      if(store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))return;
      if(previous?.recoveryId)this.services.deliveryHealth.cancel(pair.id,recipient.id,previous.recoveryId);
      const incident:Incident={id:randomUUID(),pairId:pair.id,peerId:peer.id,turnId:health.turnId,lastProgressAt:health.lastProgressAt,scope,endpointEpoch:endpoint.epoch};
      store.setSetting(incidentKey,incident);store.event('health.alert',{...incident,health:{state:health.state,lastEventAt:health.lastEventAt,...(health.retry?{retry:health.retry}:{}),...(health.error?{error:health.error}: {})}});
        const message=`nxbridge runtime monitor (not partner reply or user msg): codex ${health.state}, turn ${health.turnId}, last progress ${displayTimestamp(health.lastProgressAt)}. ${health.retry?'native retry: '+health.retry.message:'no observed progress 10+ min, cause unknown, not proof of deadlock'}. work + msg ledger kept. dont resend tasks or kill processes. details: nxbridge status/doctor${health.retry?'; keep native retry; interrupt/restart cannot repair a provider outage':'; explicit recovery (user, outside codex): nxbridge recover codex --turn '+health.turnId}`;
      this.services.deliveryHealth.enqueue(pair.id,recipient.id,{id:incident.id,message,tier,wake:false,state:'pending',source:'turn_health',kind:'turn_health:'+peer.id,phase:'alert',scope});
    }
}
