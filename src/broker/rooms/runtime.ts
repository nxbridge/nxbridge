import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import {roomImagesLine} from '../../integration/room-copy.js';
import type {Store} from '../../storage/store.js';
import {effectEndpoint} from '../../storage/effect-scope.js';
import {StorageBusyError} from '../../storage/storage-errors.js';
import {roomWakeNotice} from '../../types.js';
import type {Actor,Endpoint,Message,Peer,PermissionClass} from '../../types.js';
import type {RoomDelivery,RoomMessage} from '../../shared/room-model.js';
import {IMAGE_LIMITS} from '../../media/contracts.js';
import {BridgeError,DeliveryError,RuntimeRecoveryHold,describeError} from '../../shared/errors.js';
import {CodexDirectDelivery,directScope,type CodexDeliveryLedger,type RoomInjectionOutput} from '../../hosts/codex/codex-direct.js';
import type {CodexAdapter,ConfirmCodexTailTurn} from '../../hosts/codex/adapter.js';
import type {ClaudeAdapter} from '../../hosts/claude/adapter.js';
import type {CodexFunctionOutput,DeliveryMessage,RoomReceiptToken} from '../../hosts/host-contract.js';
import {receivedRoomMessage,roomHeader,roomInboxBatchHeader,roomMemberName,roomPresentation} from './presentation.js';
import {liveRoomPayload,recordTipOmission,type TipOmission} from './completion-tip.js';
import {resolveRoomMessageId,shortRoomMessageId} from './message-ids.js';
import {batchKey,claimRoomBatch,closeClaim,matchesOrderedIds,observeBatchClaims,observeDetachedReceipt,readVerifiedRoomBatch,
  resolveRoomReceiptByToken,sameAttempt,saveRoomBatch,withdrawRoomBatch,verifiedNativeReceipt,
  type Attempt,type BatchReceipt,type CodexHookBoundary,type NativeRoomContext,type NativeRoomReceipt,
  type PinnedCodexClaim} from './batch-receipt.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {isPassiveRoomCopy,payloadWakeWork,roomNeedsTurn,roomWakeWork,roomPickupWork,type PassiveWakePolicy} from './wake-policy.js';
import {RoomWakeAdmission,type RoomWakeGrant} from './wake-admission.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {memberEnabled} from '../member-control.js';
import {deliveryHealthKey,type RuntimeNotice} from '../health/contracts.js';
import {RuntimeIncidents} from '../health/runtime-incidents.js';
import {inboxWrites} from '../health/mod-inbox.js';
import {catchUpCodexTurnEvidence,readCodexRoomHookEvidence,type SampledRoomHookFrame} from '../../hosts/codex/codex-turn-evidence.js';
import type {PatrolReads} from '../../hosts/codex/codex-patrol-reads.js';
import {codexRoomHookFingerprint,codexRoomHookFrame} from '../../shared/codex-room-hook-frame.js';
import {codexRoomHookPointer} from './pending-projection.js';
import {agyReceiptWindow,type AgyReceiptSource} from './agy-receipt-source.js';
import {AGY_PICKUP_BYTES,agyPickupStep} from '../../hosts/agy/pickup-receipt.js';
import {createTranscriptCursor,isAgyTranscriptCursorUnchanged,MAX_AGY_REJECTED_BATCHES,readAgyTranscriptChunk,
  type AgyTranscriptBatchKind,type AgyTranscriptCursor,type AgyTranscriptRejection} from '../../hosts/agy/hook-bundle.js';
import {AGY_PROMPT_BATCH_CUTOFF_KEY} from '../../storage/settings.js';
import {currentMemberEndpoint} from './member-facts.js';
import {recordRoomClaudeApproval} from './claude-approval.js';
import {currentRoomReplyNotices,isRoomReplyOwed} from './reply-duties.js';
import {currentRetryText,isRetryPickup} from './retry.js';
import {currentTerminalNotices} from '../health/group-health-notices.js';
import {terminalWake} from '../health/notice-policy.js';
import {assertClaudeSession} from '../../hosts/claude/claude-session.js';
import {canonicalPipe} from '../../hosts/claude/claude-inbox.js';
import {captureClaudeReceiptFloor,claudeReceiptCursor,readClaudeRoomEvidence,type ClaudeReceiptCursor,type ClaudeReceiptFloor,type ClaudeReceiptFrame} from '../../hosts/claude/claude-room-evidence.js';
import {sameDirectory} from '../../shared/files.js';
import {claudePermissionClass} from '../../hosts/claude/claude-inbound.js';
import {claudeBypassPrerequisite,localClaudePrerequisite} from '../../hosts/launch-failure.js';

export {claimRoomBatch,failRoomBatch,observeRoomBatch,readVerifiedRoomBatch,resolveRoomReceiptByToken,saveRoomBatch,
  type BatchReceipt,type NativeRoomContext,type RoomBatchTarget} from './batch-receipt.js';

type CodexTransport=Pick<CodexAdapter,'injectionState'|'inject'|'continueInjected'>&Partial<Pick<CodexAdapter,'reconcile'>>;
type BatchCopy={message:RoomMessage;delivery:RoomDelivery;body:string};
const BATCH_BYTES=192*1024;
const BATCH_COUNT=16;
const textBudget=(copies:readonly BatchCopy[])=>copies.length>1?BATCH_BYTES:IMAGE_LIMITS.textBytes;
interface Route {roomId:string;membershipId:string;peer:Peer;endpoint:Endpoint;pickup?:true}
const noticeAttempts=(notices:readonly RuntimeNotice[])=>Object.fromEntries(notices.flatMap(n=>n.attemptId?[[n.id,n.attemptId] as const]:[]));
interface CodexHookBoundaries {sessionId:string;turnId:string;tools:string[]}
export interface RoomReceiveResult {
  messages:(ReturnType<typeof receivedRoomMessage>&{tip?:string})[];
  status:'received';
  room_id:string;
  room_receipt?:RoomReceiptToken;
  notices?:{notice_id:string;message:string;source?:RuntimeNotice['source']}[];
}
export interface RoomRuntimePorts {
  incidents?:RuntimeIncidents;
  patrolReads?:Pick<PatrolReads,'claim'>;
  wakeAdmission?:RoomWakeAdmission;
  passiveWakePolicy?():PassiveWakePolicy;
  allowed(peer:Peer,endpoint:Endpoint,pickup?:true):boolean;
  recover(peer:Peer):Promise<void>;
  launchHeld?(peer:Peer):boolean;
  body(message:RoomMessage):string;
  codexDirectCapable(address:string):boolean;
  codexTransport(endpoint:Endpoint):CodexTransport;
  watchCodexIdentity?(peer:Peer,endpoint:Endpoint):((error:unknown)=>boolean)|undefined;
  codexTranscript?(peer:Peer):string|undefined;
  agyActivePromptIds?(peerId:string):ReadonlySet<string>|undefined;
  agyTranscript?(peer:Peer,membershipId:string):AgyReceiptSource|undefined;
  agyDeliveryObserved?(roomId:string,message:RoomMessage,delivery:RoomDelivery):void;
  agyAcpPickup?(peer:Peer,token:RoomReceiptToken,step:number,claim:(promptId:string)=>readonly Attempt[],notices:readonly string[]):void;

  wakeCodex(peer:Peer,endpoint:Endpoint,guard:(anchor:string)=>boolean,anchors:readonly string[],admit:()=>RoomWakeGrant|undefined):Promise<boolean>;
  ownChildrenPending?(peer:Peer):boolean;
  wakeOwnChildren?(peer:Peer,endpoint:Endpoint,guard:()=>boolean):Promise<void>;
  codexWakeBlocked?(peer:Peer):boolean;
  providerPaused?(peer:Peer):boolean;
  syntheticWakeAllowed?(peer:Peer,endpoint:Endpoint):boolean;
  renderCodex?(peer:Peer,endpoint:Endpoint,text:string,messages:readonly RoomMessage[],textWithoutTips?:string):Promise<CodexFunctionOutput|Omit<RoomInjectionOutput,'noticeIds'>>;
  exposeImages?(peer:Peer,endpoint:Endpoint,turnId:string,scopes:readonly string[]):void;

  notices?(peer:Peer,endpoint:Endpoint,draining?:true):readonly RuntimeNotice[];
  prepareNotice?(peer:Peer,id:string,readyBoundary:boolean,visible?:(notice:RuntimeNotice)=>boolean):RuntimeNotice|undefined;
  noticeOutcome?(peer:Peer,id:string,state:'pending'|'unknown'|'submitted',roomId:string,attemptId?:string,error?:string):void;
  noticeCurrent?(roomId:string,peerId:string,id:string,attemptId:string|undefined,phase:'submit'|'replay'|'continue'):boolean;
  pendingNoticeReceipts?(roomId:string,peerId:string):ReadonlyMap<string,number|undefined>;
  noticeCanContinue?(peer:Peer,id:string,attemptId?:string):boolean;
  wake():void;
  contextObserved?(peer:Peer,turnId:string|undefined,originalIds?:readonly string[],receiptIds?:readonly string[]):void;
  rulesAdopted?(peer:Peer):boolean;
}

const sameEndpoint=(a:Endpoint,b:Endpoint)=>a.epoch===b.epoch&&a.address===b.address&&a.mode===b.mode&&a.runtimeId===b.runtimeId&&
  a.daemon?.address===b.daemon?.address&&a.deliveryRevision===b.deliveryRevision&&
  a.bindingEpoch===b.bindingEpoch&&(a.native?.pid??a.pid)===(b.native?.pid??b.pid)&&(a.native?.procStart??a.procStart)===(b.native?.procStart??b.procStart);
const claimRefused=(error:unknown)=>error instanceof DeliveryError&&error.code==='room_claim_changed'&&error.uncertain===false;
const claudeFloorKey=(peerId:string)=>'claudeReceiptFloor:'+peerId;
const claudeReceiptScope=(route:Route,binding:{key:string;epoch:string})=>JSON.stringify([route.membershipId,route.peer.sessionId,
  binding.key,binding.epoch,route.endpoint.epoch,route.endpoint.nativeSession?.transcriptPath,route.endpoint.configHome]);
interface SavedClaudeReceiptFloor {scope:string;floor:ClaudeReceiptFloor}
interface AgyReceiptSlot {
  membershipId:string;
  sessionId:string;
  window:string;
  source?:AgyReceiptSource;
  issued?:readonly {anchor:string;batch:BatchReceipt}[];
  cursor:AgyTranscriptCursor;
  lastStateKey?:string;
  missingSourceKey?:string;
  reported:Map<string,Set<string>>;
}

function agyNoticeClaims(store:Store,roomId:string,peerId:string){

  const ledger=store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(roomId,peerId));
  return new Map(ledger?.notices.filter(n=>n.admitted&&n.batchId===n.id&&n.state==='unknown').map(n=>[n.id,n]));
}

function matchesAgyNotice(batch:BatchReceipt,id:string,notice:RuntimeNotice|undefined){
  const attempt=batch.noticeAttempts?.[id];
  return !!notice&&(attempt===undefined?(notice.attempts??1)===1:notice.attemptId===attempt);
}
type AgyReceiptRejection=AgyTranscriptRejection|{kind:AgyTranscriptBatchKind;reason:'kind_mismatch';stepIndex:number}|{reason:'session_changed'};
const receiptUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const receiptEvidence={
  runtimeQueued:'原生宿主确认收到房间原文，等待进入会话。',
  held:'原生宿主暂缓接收房间原文，等待放行。',
  refused:'原生宿主拒收房间原文。',
  contextObserved:'原生宿主确认房间原文进入同一会话。',
};
const noticeHeader=(notice:Pick<RuntimeNotice,'id'|'source'>,token?:RoomReceiptToken)=>'[nxbridge system_notice source='+(notice.source??'runtime_monitor')+' notice_id='+notice.id+
  (token?' room_receipt='+token.id+' room_anchor='+token.anchor:'')+']';


function claudeNoticeAdmission(store:Store,peer:Peer):{unattested?:true;permission?:Exclude<PermissionClass,'unknown'>;blocked?:'mod'|'identity'|'policy'|'connection'}{
  const endpoint=currentMemberEndpoint(store,peer);
  if(endpoint?.mode!=='claude-inbox'||!endpoint.address)return{blocked:'connection'};
  if(!endpoint.modVersion&&!endpoint.modRevision)return{blocked:'mod'};
  const binding=store.bindings.current(peer.id),inbound=endpoint.nativeInbound,observation=endpoint.nativePermission;
  if(!binding?.active||binding.transitioning||binding.activatedAt===undefined||!endpoint.configHome||!sameDirectory(endpoint.configHome,binding.configHome))return{blocked:'identity'};
  const start=Math.max(binding.activatedAt,binding.contextEndAt??0),now=Date.now();
  const current=(observedAt:number|undefined)=>observedAt!==undefined&&observedAt>=start&&observedAt<=now;
  if(!inbound||!current(inbound.observedAt))return{blocked:'identity'};
  if(!['accept','default'].includes(inbound.policy))return{blocked:'policy'};
  const policy=inbound.policy,kind=claudePermissionClass(observation?.mode);
  const permission=kind!=='unknown'&&observation?.permission===kind&&current(observation.modeObservedAt)?kind:undefined;
  if(policy!=='accept'&&!permission)return{blocked:'identity'};
  return{...(policy==='accept'||permission==='prompting'?{unattested:true}:{}),permission};
}


export class RoomRuntime {
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly direct=new Map<string,{route:Route;delivery:CodexDirectDelivery}>();
  private stopped=false;
  private detached=false;
  private draining=false;
  private readonly receiptReads=new Map<string,{work:Promise<boolean>;patrol:boolean}>();
  private readonly claudeCursors=new Map<string,{scope:string;cursor:ClaudeReceiptCursor;proofs:ClaudeReceiptFrame[]}>();
  private readonly agyCursors=new Map<string,AgyReceiptSlot>();

  private readonly wakeAdmission:RoomWakeAdmission;
  private readonly incidents:RuntimeIncidents;
  constructor(private store:Store,private claude:Pick<ClaudeAdapter,'deliver'>,private ports:RoomRuntimePorts){
    this.incidents=ports.incidents??new RuntimeIncidents(store);
    this.wakeAdmission=ports.wakeAdmission??new RoomWakeAdmission(store,undefined,ports.passiveWakePolicy);
  }

  prune(sessions:ReadonlyMap<string,string|null>):void{

    for(const [id,slot] of this.agyCursors){
      if(this.receiptReads.has(id))continue;
      const member=this.store.cooperationFor(id);
      if(sessions.get(id)!==slot.sessionId||member?.membershipId!==slot.membershipId){
        this.agyCursors.delete(id);continue;
      }
      if(slot.lastStateKey===undefined&&slot.missingSourceKey===undefined||this.store.rooms.hasUnsettled(slot.membershipId)||
        agyNoticeClaims(this.store,member.id,id).size)continue;

      slot.cursor.batches.clear();
      slot.cursor.rejections?.clear();
      slot.reported.clear();
      slot.cursor.retainBatchIds=slot.cursor.legacyFilter=slot.cursor.legacyMessages=undefined;
      slot.lastStateKey=slot.missingSourceKey=slot.issued=undefined;
    }
  }

  drain(paused:boolean):void{this.draining=paused;}
  get deliveryPaused():boolean{return this.draining||this.stopped;}
  private work(peerId:string){return this.draining?[]:this.store.rooms.pendingGroupActivity(peerId);}
  private wakeWork(work:ReturnType<RoomRuntime['work']>){return roomWakeWork(this.store,work,this.ports.passiveWakePolicy?.());}
  private notices(peer:Peer,endpoint:Endpoint,pickup=false){

    return this.ports.notices?.(peer,endpoint,this.draining?true:undefined).map(notice=>this.wakeAdmission.present(peer,notice,pickup))??[];
  }

  poll({pending:observing,only}:{pending?:ReadonlySet<string>;only?:string}={}):void{
    if(this.stopped)return;
    const members=only?[only]:this.store.activeGroupMembers();
    for(const peerId of members){
      if(observing?.has(peerId))continue;
      const peer=this.store.peer(peerId);
      if(peer.host==='codex'||peer.host==='agy'||peer.host==='claude')void this.reconcile(peer);
      if(peer.host==='agy'||this.jobs.has(peerId)||!memberEnabled(this.store,peer)||['paused','needsHuman'].includes(peer.state))continue;
      if(this.ports.providerPaused?.(peer))continue;
      const member=this.store.cooperationFor(peerId);
      if(!member||member.paused||!member.membershipId)continue;
      const endpoint=this.endpoint(peer),stage='room_endpoint:'+peerId;
      if(endpoint===null){
        if(this.store.faults.ready(stage))this.store.faults.failed(stage,new BridgeError('ambiguous_endpoint','这个会话同时在多个窗口里连着 nxbridge，消息先保留。请核对各窗口的插件连接，关掉多余的窗口。'));
        continue;
      }
      this.store.faults.recovered(stage);
      const pending=this.work(peerId);
      const wakes=this.wakeWork(pending).length>0||!!endpoint&&(peer.host==='claude'?
        !!this.claudeNoticeWake(peer,member.id,member.membershipId,this.notices(peer,endpoint)):
        this.notices(peer,endpoint).some(notice=>notice.wake));
      const route=this.route(peer),direct=!this.draining&&peer.host==='codex'&&CodexDirectDelivery.pending(this.store,peerId);
      const children=!this.draining&&peer.host==='codex'&&!!route&&this.ports.ownChildrenPending?.(peer);
      if(!wakes&&!direct&&!children||peer.host==='codex'&&this.ports.codexWakeBlocked?.(peer))continue;
      if(!route&&peer.owner==='nxbridge'&&this.ports.launchHeld?.(peer))continue;
      const retry=this.retryStatus(peer,member.membershipId,endpoint);
      if(route&&retry&&!peer.launchFailure&&(retry.code==='room_recovery_held'||claudeBypassPrerequisite(retry.code)||
        retry.code==='claude_policy_unverified'||retry.code==='claude_inbound_restricted'))
        this.store.setSetting('roomDeliveryStatus:'+peerId,null);
      else if(retry&&retry.nextAt>Date.now())continue;
      const membershipId=member.membershipId;
      const job=Promise.resolve().then(()=>this.deliver(peer,wakes,membershipId))
        .catch(error=>this.failed(peer,error,membershipId,endpoint)).finally(()=>this.jobs.delete(peerId));
      this.jobs.set(peerId,job);
    }
    if(only)return;
    for(const peerId of this.claudeCursors.keys())if(!members.includes(peerId))this.claudeCursors.delete(peerId);
    for(const [peerId,entry] of this.direct)if(!this.jobs.has(peerId)&&!this.current(entry.route,false))this.direct.delete(peerId);
  }

  private endpoint(peer:Peer){
    return effectEndpoint(this.store,peer,this.store.bindings.current(peer.id));
  }
  private receiptEndpoint(peer:Peer,initial=false){

    const active=initial?this.store.endpoint(peer.id):this.endpoint(peer);
    if(active!==undefined)return active;
    return this.store.endpoints(peer.id).filter(endpoint=>endpoint.mode==='app-server'||endpoint.mode==='embedded'||endpoint.daemon).sort((a,b)=>b.seenAt-a.seenAt)[0];
  }


  private detachedReceiptOwner({peer,endpoint,membershipId}:Route):Peer|undefined{
    if(this.stopped||this.store.cooperationFor(peer.id)?.membershipId===membershipId)return;
    const owner=this.store.getPeer(peer.id),active=owner&&this.receiptEndpoint(owner);
    if(!owner||owner.host!==peer.host||owner.sessionId!==peer.sessionId||owner.owner!==peer.owner||
      !memberEnabled(this.store,owner)||!active||!sameEndpoint(active,endpoint))return;
    if(peer.host==='codex'){
      const binding=this.store.bindings.current(peer.id);
      if(endpoint.pendingContext||active.pendingContext||binding?.transitioning||binding?.epoch!==active.bindingEpoch||
        binding&&binding.sessionId!==peer.sessionId||active.daemon?.address!==endpoint.daemon?.address)return;
    }
    return owner;
  }

  private route(peer:Peer,pickup?:true,admit=true):Route|undefined{
    const current=this.store.getPeer(peer.id),member=this.store.cooperationFor(peer.id),endpoint=current&&(admit?this.endpoint(current):this.receiptEndpoint(current,true));
    if(!current||!endpoint||member?.kind!=='room'||!member.membershipId||!current.sessionId||current.sessionId!==peer.sessionId||
      current.owner!==peer.owner||current.host==='agy'&&(!pickup||this.draining||
        endpoint.mode!=='agy-foreground'&&endpoint.mode!=='agy-acp'))return;
    const route={roomId:member.id,membershipId:member.membershipId,peer:current,endpoint,pickup};
    if(this.current(route,admit))return route;
  }

  private current(route:Route,admit=true):boolean{
    if(this.stopped)return false;
    const {peer,endpoint,roomId,membershipId}=route,current=this.store.getPeer(peer.id),member=this.store.cooperationFor(peer.id);
    if(!current||member?.kind!=='room'||member.id!==roomId||member.membershipId!==membershipId||
      current.sessionId!==peer.sessionId||current.owner!==peer.owner||!memberEnabled(this.store,current))return false;
    const active=admit?this.endpoint(current):this.receiptEndpoint(current);
    if(!active||!sameEndpoint(active,endpoint))return false;
    return !admit||!member.paused&&!['paused','needsHuman','offline'].includes(current.state)&&!active.pendingContext&&
      !this.store.bindings.current(peer.id)?.transitioning&&this.ports.allowed(current,active,route.pickup);
  }


  async routeReady(id:string,current:(registered:boolean)=>boolean):Promise<void>{
    await this.jobs.get(id);
    if(!this.stopped&&current(true))this.poll({only:id});
  }
  delivering(peerId:string):boolean{return this.jobs.has(peerId);}
  private directFor(peer:Peer,endpoint:Endpoint,membershipId:string){
    const entry=this.direct.get(peer.id);
    if(entry&&entry.route.membershipId===membershipId&&entry.route.peer.sessionId===peer.sessionId&&
      entry.route.peer.owner===peer.owner&&sameEndpoint(entry.route.endpoint,endpoint))return entry;
  }
  injectingCodex(peerId:string,current?:Pick<Route,'peer'|'endpoint'|'membershipId'>):boolean{
    const entry=current?this.directFor(current.peer,current.endpoint,current.membershipId):this.direct.get(peerId);
    return !!entry?.delivery.inFlight(peerId);
  }
  hasPendingWork(peerId:string):boolean{
    return this.wakeWork(this.work(peerId)).length>0;
  }

  private claudeNoticeWake(peer:Peer,roomId:string,membershipId:string,signals:readonly RuntimeNotice[]){
    if(!signals.some(notice=>notice.wake))return;
    const admission=claudeNoticeAdmission(this.store,peer);
    if(admission.permission){
      const ids=signals.flatMap(notice=>notice.wakeComponentIds??(notice.wake?[notice.id]:[]));
      const terminal=currentTerminalNotices(this.store,peer,roomId,membershipId);
      const stop=ids.find(id=>terminal.has(id));
      if(stop)return{id:stop,self:'terminal'} as const;
      const duties=currentRoomReplyNotices(this.store,peer,roomId,membershipId);
      const dutyId=ids.find(id=>duties.has(id));
      if(dutyId)return{id:dutyId,self:'duty'} as const;
      const retry=ids.find(id=>currentRetryText(this.store,peer,membershipId,id));
      if(retry)return{id:retry,self:'retry'} as const;
    }
    if(admission.unattested)return signals.find(notice=>notice.wake);
  }

  acceptsWake(peer:Peer):boolean{
    const route=this.route(peer);
    return !!route&&this.wakeAnchors(peer,route.endpoint,true).length>0;
  }

  wakeOriginalIds(peer:Peer):string[]{
    return this.route(peer)?roomPickupWork(this.store,this.work(peer.id),this.ports.passiveWakePolicy?.()).map(({message})=>message.id):[];
  }

  private wakeAnchors(peer:Peer,endpoint:Endpoint,pickup=false):string[]{
    if(this.ports.providerPaused?.(peer)||this.ports.syntheticWakeAllowed?.(peer,endpoint)===false)return[];
    const pending=this.work(peer.id),work=pickup?roomPickupWork(this.store,pending,this.ports.passiveWakePolicy?.()):this.wakeWork(pending);
    return [
      ...work.map(({message})=>message.id),
      ...this.notices(peer,endpoint,pickup).filter(notice=>notice.wake&&!notice.readyOnly).flatMap(notice=>notice.wakeComponentIds??[notice.id]),
    ];
  }
  hasPickup(peer:Peer):boolean{
    const route=this.route(peer,true);
    return !!route&&(this.store.rooms.hasPending(peer.id,true)||
      !!this.ports.notices?.(peer,route.endpoint).some(notice=>!notice.readyOnly));
  }

  passiveClaudeNoticeWaiting(peer:Peer):boolean{
    if(peer.host!=='claude')return false;
    const route=this.route(peer,true);
    if(!route)return false;
    const notices=this.notices(route.peer,route.endpoint).filter(notice=>!notice.readyOnly);
    return notices.some(notice=>notice.wake)&&!this.claudeNoticeWake(route.peer,route.roomId,route.membershipId,notices);
  }

  blockedTerminalWakes(peer:Peer){
    if(peer.state!=='ready'||!memberEnabled(this.store,peer))return[];
    const foreground=peer.host==='agy'?currentMemberEndpoint(this.store,peer):undefined;
    if(peer.host!=='claude'&&!(foreground?.mode==='agy-foreground'&&foreground.nativeSession?.interactive))return[];
    const room=this.store.cooperationFor(peer.id);
    if(room?.kind!=='room'||room.paused||!room.membershipId)return[];
    const terminal=currentTerminalNotices(this.store,peer,room.id,room.membershipId);
    if(!terminal.size)return[];
    const endpoint=foreground??this.endpoint(peer);
    if(endpoint===null)return[];
    const retry=this.retryStatus(peer,room.membershipId,endpoint);
    const reason=foreground?'agy_foreground' as const:claudeNoticeAdmission(this.store,peer).blocked??(retry&&retry.nextAt>Date.now()?'connection':undefined);
    if(!reason)return[];
    return [...terminal.values()].map(({subject,failed})=>({subjectId:subject.id,recipientId:peer.id,failed,reason}));
  }

  private async deliver(initial:Peer,wakes:boolean,expectedMembership:string,replanned=false):Promise<void>{
    if(this.stopped||this.store.cooperationFor(initial.id)?.membershipId!==expectedMembership)return;
    let route=this.route(initial);
    const active=this.endpoint(initial);
    if(active===null)return;
    if(!this.draining&&(!active||initial.state==='offline')&&wakes&&initial.owner==='nxbridge'){
      await this.ports.recover(initial);
      if(this.stopped)return;
      route=this.route(initial);
    }
    if(!route||route.membershipId!==expectedMembership)return;
    const watch=route.peer.host==='codex'&&this.ports.watchCodexIdentity?.(route.peer,route.endpoint);
    try{await this.deliverRoute(route,wakes,replanned);}
    catch(error){

      if(!watch||!watch(error))this.failed(route.peer,error,route.membershipId,route.endpoint);
    }
  }

  private async deliverRoute(route:Route,wakes:boolean,replanned:boolean):Promise<void>{
    const {peer,endpoint,roomId,membershipId}=route;
    let includesWork=false;
    const guard=()=>this.current(route)&&!this.ports.providerPaused?.(this.store.peer(route.peer.id))&&(!this.draining||!includesWork);
    const signals=this.notices(peer,endpoint);
    if(peer.host==='codex'){
      const transport=this.ports.codexTransport(endpoint);
      await this.reconcileCodex(peer);
      if(!guard())return;
      const active=this.work(peer.id),triggers=this.wakeWork(active),mayWake=signals.some(notice=>notice.wake)||triggers.length>0;
      const wakeChildren=()=>!this.draining&&this.ports.wakeOwnChildren?.(peer,endpoint,()=>guard()&&!this.draining&&!this.acceptsWake(peer));
      if(endpoint.mode!=='app-server'||!this.ports.codexDirectCapable(endpoint.address)){
        const anchors=mayWake?this.wakeAnchors(peer,endpoint):[];
        const inbox=anchors.length?await this.ports.wakeCodex(peer,endpoint,anchor=>guard()&&this.wakeAnchors(peer,endpoint).includes(anchor),anchors,
          ()=>this.wakeAdmission.admit(peer,this.wakeWork(this.work(peer.id)),this.notices(peer,endpoint).filter(n=>!n.readyOnly))):false;

        if(inbox===false&&!this.deliveryPaused&&!CodexDirectDelivery.pending(this.store,peer.id))await this.ports.wakeOwnChildren?.(peer,endpoint,()=>guard()&&!this.draining);
        return;
      }

      if(!mayWake&&!CodexDirectDelivery.pending(this.store,peer.id)){await wakeChildren();return;}
      let direct=this.directFor(peer,endpoint,membershipId);
      if(!direct){

        const activeWork=(pending:ReturnType<RoomRuntime['work']>,phase:'inject'|'continue')=>
          this.wakeWork(pending).some(item=>!isPassiveRoomCopy(item)&&(phase==='inject'||!this.store.rooms.replyResolution(item.delivery)));
        const sourceActivity=({id,expected,roomReceipt}:Parameters<NonNullable<CodexDeliveryLedger['canContinue']>>[0],
          phase:'inject'|'continue',pending:ReturnType<RoomRuntime['work']>)=>{
          const message=this.store.rooms.message(id),delivery=this.store.rooms.delivery({messageId:id,membershipId});
          if(!message||!delivery||phase==='continue'&&this.store.rooms.replyResolution(delivery))return;
          const saved=roomReceipt&&expected?.epoch===endpoint.epoch&&
            this.store.setting<Record<string,BatchReceipt>>(batchKey(roomReceipt.anchor))?.[membershipId];
          const batch=saved&&roomReceipt&&expected&&saved.id===roomReceipt.id&&saved.transport==='codex'&&saved.epoch===endpoint.epoch&&
            saved.sessionId===peer.sessionId&&delivery.attempts===expected.attempts&&delivery.epoch===expected.epoch&&
            saved.claims.some(entry=>entry.id===id&&entry.claim.attempts===expected.attempts&&entry.claim.epoch===expected.epoch)
            ?{epoch:saved.epoch,claims:saved.claims.filter(({claim})=>claim.epoch===saved.epoch)
              .map(({id,claim})=>({id,attempts:claim.attempts})),injecting:phase==='inject'}:undefined;
          const activity={message,delivery};
          if(roomNeedsTurn(this.store,activity,pending,this.ports.passiveWakePolicy?.(),batch))return{activity,batch};
        };
        const ledger:CodexDeliveryLedger={
          scope:()=>directScope(roomId,membershipId),
          message:id=>this.message(id,membershipId),
          claim:(id,attempts)=>{
            const claimed=this.store.rooms.delivery({messageId:id,membershipId});

            if(!claimed||!guard()||!this.store.rooms.claim(claimed,endpoint.epoch,attempts))return false;
            return{attempts:claimed.attempts+1,epoch:endpoint.epoch,previous:{epoch:claimed.epoch,updatedAt:claimed.updatedAt}};
          },
          transition:(id,state,evidence,error,expected)=>expected&&this.store.rooms.transition({messageId:id,membershipId},state,{expected,evidence,error}),
          cancelClaim:(id,expected)=>expected.previous&&this.store.rooms.cancelClaim({messageId:id,membershipId},expected,expected.previous),
          withdrawBatch:token=>withdrawRoomBatch(this.store,membershipId,token),
          canContinue:(source,phase)=>{
            const pending=this.work(peer.id);

            return activeWork(pending,phase)||!!sourceActivity(source,phase,pending);
          },
          admitContinuation:sources=>{
            const injected=sources.filter(source=>source.notice);
            const signals=injected.filter(source=>this.ports.noticeCanContinue?.(peer,source.id,source.noticeAttempt));
            const pending=this.work(peer.id);
            let active=activeWork(pending,'continue');
            const notices:string[]=[];
            const passive=new Map<string,NonNullable<ReturnType<typeof sourceActivity>>>();
            for(const source of sources){
              if(source.notice){
                if(this.ports.noticeCurrent?.(roomId,peer.id,source.id,source.noticeAttempt,'continue')===false)continue;
                notices.push(source.id);continue;
              }
              const eligible=sourceActivity(source,'continue',pending);
              if(!eligible)continue;
              if(!isPassiveRoomCopy(eligible.activity)){active=true;continue;}
              if(source.roomReceipt&&eligible.batch)passive.set(source.roomReceipt.id,eligible);
            }

            const batches=[...passive.values()],items=batches.map(item=>item.activity),claims=batches.map(item=>item.batch!);
            if(signals.length)return this.wakeAdmission.reservePickup(peer,signals.map(source=>source.id),
              new Map(injected.map(source=>[source.id,source.noticeAttempt])),items,claims)??{};
            const grant=passive.size?this.wakeAdmission.admit(peer,items,[],claims):undefined;
            return grant??(active?{}:this.wakeAdmission.reserve(peer,notices,true));
          },
          batch:(receipt,claims,notices,attempts)=>this.saveBatch(route,receipt,'codex',claims,notices,attempts),
          readAfterChange:async since=>{
            if(!transport.reconcile||!this.current(route,false)&&!this.detachedReceiptOwner(route))return[];
            try{return await transport.reconcile(peer,endpoint,{since});}
            catch(error){

              if(!this.stopped)this.store.event('room.receipt.read_failed',{membershipId,code:error instanceof BridgeError?error.code:'history_unavailable'});
              return[];
            }
          },
          observedAfterChange:(receipt,original)=>{
            const context={sessionId:peer.sessionId!,epoch:endpoint.epoch,durable:true};
            if(this.current(route,false)){

              const copy=this.store.rooms.delivery({messageId:original.id,membershipId});
              if(copy&&sameAttempt(copy,original.claim))this.observed(peer,receipt,context);
              return;
            }
            const owner=this.detachedReceiptOwner(route);
            if(owner)observeDetachedReceipt(this.store,owner,receipt,context,receiptEvidence.contextObserved,{membershipId,...original});
          },
        };
        direct={route,delivery:new CodexDirectDelivery(this.store,transport,ledger,true)};
        this.direct.set(peer.id,direct);
      }
      const copies=mayWake?this.wakeBatch(active,triggers):[];
      includesWork=copies.length>0;
      const notices=mayWake?(copies.length?signals:[...signals].sort((a,b)=>Number(!!b.wake)-Number(!!a.wake))).slice(0,2):[];
      if(!direct.delivery.ready(peer,endpoint,directScope(roomId,membershipId),copies.length>0||notices.length>0))return;
      const byId=new Map(copies.map(copy=>[copy.message.id,copy]));
      const outgoing=[...copies.map(copy=>this.message(copy.message.id,membershipId)),...notices.map(notice=>this.noticeMessage(route,notice))];
      await direct.delivery.deliver(peer,endpoint,outgoing,async(_first,batch,receipt)=>{
        if(!guard())return;
        const selected=batch.filter(message=>!message.notice).map(message=>byId.get(message.id)!);
        const prepared=this.prepareNotices(route,batch.filter(message=>message.notice).map(message=>message.id),true);
        if(!selected.length&&!prepared.length)return;
        if(!this.hasPendingWork(peer.id)&&!prepared.some(notice=>notice.wake)){this.settleNotices(route,prepared,'pending');return;}
        if(!selected.length&&prepared[0]?.id!==receipt?.anchor){this.settleNotices(route,prepared,'pending');return;}
        try{
          const {packet}=this.packet(roomId,selected,receipt,prepared),{payload:live,tipOmission}=this.livePacket(packet,selected);
          const text=JSON.stringify(live),messages=selected.map(copy=>copy.message);
          const textWithoutTips=live.messages!==packet.messages&&messages.some(message=>message.attachments.length)?JSON.stringify(packet):undefined;
          const output=this.ports.renderCodex?await this.ports.renderCodex(peer,endpoint,text,messages,textWithoutTips):text;
          const rendered=typeof output==='object'&&'wire'in output?output:{wire:output};
          return{...rendered,noticeIds:prepared.map(notice=>notice.id),noticeAttempts:noticeAttempts(prepared),
            ...(tipOmission?{onInjected:()=>recordTipOmission(this.store,tipOmission)}:{})};
        }catch(error){this.settleNotices(route,prepared,'pending');throw error;}
      },guard,receipt=>this.observed(peer,receipt,{sessionId:peer.sessionId!,epoch:endpoint.epoch,durable:true}),
      (id,attempt)=>this.ports.noticeCanContinue?.(peer,id,attempt)||
        this.ports.noticeCurrent?.(roomId,peer.id,id,attempt,'continue')!==false&&this.wakeAdmission.canContinue(peer,id),
      (turnId,scopes)=>this.ports.exposeImages?.(peer,endpoint,turnId,scopes),
      (id,attempt)=>this.ports.noticeOutcome?.(peer,id,'pending',roomId,attempt),
      (id,attempt)=>this.ports.noticeCurrent?.(roomId,peer.id,id,attempt,'submit')!==false,
      (id,attempt)=>this.ports.noticeOutcome?.(peer,id,'unknown',roomId,attempt));
      return;
    }
    if(peer.host!=='claude'||!guard())return;
    const pending=this.work(peer.id);
    const triggers=this.wakeWork(pending),wakesForOriginal=triggers.length>0;
    const noticeWake=wakesForOriginal?undefined:this.claudeNoticeWake(peer,roomId,membershipId,signals);
    if(!wakesForOriginal&&!noticeWake)return;

    const self=noticeWake&&'self'in noticeWake?noticeWake:undefined;
    const selfText=(submitted=false)=>self?.self==='terminal'
      ?currentTerminalNotices(this.store,this.store.peer(peer.id),roomId,membershipId,submitted?self.id:undefined).get(self.id)?.body
      :self?.self==='retry'?currentRetryText(this.store,peer,membershipId,self.id)
      :self&&currentRoomReplyNotices(this.store,peer,roomId,membershipId).get(self.id);
    const copies=self?[]:this.wakeBatch(pending,triggers,true);
    includesWork=copies.length>0;
    const anchor=copies[0];
    const signal=noticeWake??signals.find(notice=>notice.wake)??signals[0];
    if(!anchor&&!signal)return;
    const token={id:randomUUID(),anchor:anchor?.message.id??signal!.id};
    const source=anchor?this.store.peer(anchor.message.senderId):{...peer,permission:'unknown' as const};
    const renderClaudeBatch=(headerOptions:{shortIds:boolean;omitReplyHint:boolean;inlineReceipt:boolean},notices:readonly RuntimeNotice[]=[])=>{
      const presentation=roomPresentation(this.store,roomId);
      const ids=headerOptions.shortIds?copies.map(copy=>shortRoomMessageId(this.store,copy.message.roomId,copy.message.id)):copies.map(copy=>copy.message.id);
      return liveRoomPayload(this.store,copies,copies,rows=>{
        const headers=rows.map((copy,index)=>roomHeader(this.store,copy.message,copy.delivery,
          index===0&&headerOptions.inlineReceipt?token:undefined,{...headerOptions,tip:copy.tip,presentation}));
        const header=roomInboxBatchHeader(headers[0]!,ids);
        const originals=rows.map((copy,index)=>(index?headers[index]+'\n':'')+copy.body+
          (copy.message.attachments.length?'\n'+roomImagesLine(copy.message.attachments.map(image=>image.ref)):''));
        const body=[...originals,...notices.map(value=>noticeHeader(value)+'\n'+value.message)].join('\n\n');
        return{header,body};
      },textBudget(copies));
    };
    const initialClaude=anchor?renderClaudeBatch({shortIds:false,omitReplyHint:false,inlineReceipt:true}).payload:undefined;
    let claudeTipOmission:TipOmission;
    let claims:Attempt[]=[],prepared:RuntimeNotice[]=[];
    let grant:RoomWakeGrant|undefined;
    let selfPermission:PermissionClass='unknown';
    let sentPermission:PermissionClass='unknown';
    const senderPermission=()=>{
      const fresh=this.store.peer(source.id);
      return fresh.sessionId===source.sessionId&&this.store.cooperationFor(source.id)?.membershipId===anchor?.message.senderMembershipId
        ?fresh.permission:'unknown';
    };
    const wire:DeliveryMessage=anchor?{...this.message(anchor.message.id,membershipId),body:initialClaude!.body,
      roomHeader:initialClaude!.header}:
      {...this.noticeMessage(route,signal!),roomSystem:true};

    const transcript=endpoint.nativeSession?.transcriptPath,configHome=endpoint.configHome,sessionId=peer.sessionId!;
    const hasOutstanding=()=>this.store.rooms.hasUnsettled(membershipId)||!!this.ports.pendingNoticeReceipts?.(roomId,peer.id)?.size;
    const floor=transcript&&configHome&&!hasOutstanding()?await captureClaudeReceiptFloor(transcript,configHome,sessionId):undefined;
    if(!guard())return;

    let releaseWrite:(()=>void)|undefined;
    wire.beforeSubmit=deadline=>{
      if(!guard()||deadline!==undefined&&performance.now()>=deadline)return false;
      let selfBody:string|undefined;
      if(!anchor){
        const fresh=claudeNoticeAdmission(this.store,peer);
        if(self){
          if(!fresh.permission)return false;
          selfBody=selfText();
          if(!selfBody)return false;
          selfPermission=fresh.permission;
        }else if(!fresh.unattested)return false;
      }else if(!this.hasPendingWork(peer.id)&&!claudeNoticeAdmission(this.store,peer).unattested){

        return false;
      }

      const accepted=this.store.transaction(()=>{
        const binding=this.store.bindings.current(peer.id),start=floor&&binding?.active&&!binding.transitioning&&
          binding.sessionId===sessionId&&binding.epoch===endpoint.bindingEpoch&&!hasOutstanding()?claudeReceiptScope(route,binding):undefined;
        const offered=anchor?signals.slice(0,2):self?[signal!]:[signal!,...signals.filter(value=>value.id!==signal!.id)].slice(0,2);
        const prepared=this.prepareNotices(route,offered.map(value=>value.id),this.store.peer(peer.id).state==='ready',
          self?notice=>notice.id===self.id&&(self.self==='terminal'?terminalWake(notice):
            self.self==='retry'?isRetryPickup(notice):isRoomReplyOwed(notice)):undefined);
        if(!anchor&&prepared[0]?.id!==token.anchor||
          !(grant=this.wakeAdmission.admit(peer,anchor?payloadWakeWork(this.wakeWork(this.work(peer.id)),copies):[],prepared))){
          this.settleNotices(route,prepared,'pending');return;
        }

        const currentMod=this.store.endpoint(peer.id)?.modRevision===MOD_REVISION;
        const boundary=this.store.rawSetting('memberHookBoundary:'+peer.id);
        sentPermission=anchor?senderPermission():'unknown';
        const claims=this.claimBatch(route,copies,token,'claude',prepared,{
          ...(currentMod&&anchor?{claudeEnvelope:{boundary}}:{}),
          ...(sentPermission!=='unknown'?{claudeInbox:{permission:sentPermission,recipientBoundary:boundary,
            senderBoundary:this.store.rawSetting('memberHookBoundary:'+source.id),
            passive:copies.filter(isPassiveRoomCopy).map(copy=>copy.message.id)}}:{}),
        });
        if(start&&floor)this.store.setSetting(claudeFloorKey(peer.id),{scope:start,floor} satisfies SavedClaudeReceiptFloor);
        return{claims,prepared,currentMod};
      });
      if(!accepted)return false;
      prepared=accepted.prepared;claims=accepted.claims;
      const livePeer=this.store.peer(peer.id),{currentMod}=accepted;

      wire.nativeUuid=currentMod?token.id:undefined;
      if(anchor){
        const {payload:rendered,tipOmission}=renderClaudeBatch({shortIds:currentMod,omitReplyHint:this.ports.rulesAdopted?.(livePeer)===true,inlineReceipt:!currentMod},prepared);
        wire.roomHeader=rendered.header;
        wire.body=rendered.body;
        claudeTipOmission=tipOmission;
      }else{
        const [first,...rest]=prepared;
        wire.roomHeader=noticeHeader(self?{id:self.id}:first!,currentMod?undefined:token);
        wire.body=selfBody??[first!.message,...rest.map(value=>noticeHeader(value)+'\n'+value.message)].join('\n\n');
      }
      releaseWrite=inboxWrites(this.store).submit(endpoint,deadline);
      return true;
    };
    const noticesValid=()=>prepared.every(n=>this.ports.noticeCurrent?.(roomId,peer.id,n.id,n.attemptId,'submit')!==false);
    if(anchor)wire.senderSnapshot=()=>{

      if(grant?.valid?.()===false||!noticesValid()||senderPermission()!==sentPermission)throw closeClaim();
      return{...source,permission:sentPermission};
    };
    else wire.senderSnapshot=()=>{
      const fresh=claudeNoticeAdmission(this.store,peer);
      if(!guard()||!noticesValid()||grant?.valid?.()===false||(self?fresh.permission!==selfPermission:!fresh.unattested))throw closeClaim();
      if(self){
        if(selfText(true)!==wire.body)throw closeClaim();

        const record=assertClaudeSession(endpoint.configHome,peer.sessionId!,{pid:endpoint.pid!,procStart:endpoint.procStart!});
        const address=record.messagingSocketPath;
        if(!address||(process.platform==='win32'?canonicalPipe(address)!==canonicalPipe(endpoint.address):address!==endpoint.address))
          throw new DeliveryError('stale_endpoint','Claude 官方收件地址已改变或无法核验，未提交房间提醒。');
      }
      return{...source,permission:selfPermission};
    };
    try{
      const result=await this.claude.deliver(peer,endpoint,wire,source);
      if(this.detached)return;
      if(result.state==='expired')grant?.unsent?.();
      else{
        grant?.sent?.();
        recordTipOmission(this.store,claudeTipOmission);
        if(this.retryStatus(peer,membershipId,endpoint)?.code==='reply_socket_conflict')this.store.setSetting('roomDeliveryStatus:'+peer.id,null);
      }
      const settled=this.settle(route,claims,token,result.state==='expired'?'accepted':result.state,result.evidence);
      this.settleNotices(route,prepared,settled&&result.state==='expired'?'pending':
        result.state==='contextObserved'?'submitted':'unknown');
    }catch(error){
      if(this.detached)return;
      const knownUnsent=(error instanceof DeliveryError||error instanceof StorageBusyError)&&error.uncertain===false;
      if(knownUnsent)grant?.unsent?.();else grant?.sent?.();

      if(claims.length&&!claims.some(({id,claim})=>{
        const copy=this.store.rooms.delivery({messageId:id,membershipId});
        return copy?.state==='sending'&&sameAttempt(copy,claim);
      })){

        this.settleNotices(route,prepared,'unknown');
        return;
      }
      const detail=redactDiagnosticText(describeError(error));
      const settled=this.settle(route,claims,token,knownUnsent?'accepted':'unknown',undefined,detail);
      this.settleNotices(route,prepared,settled&&knownUnsent?'pending':'unknown',detail);

      if(!replanned&&claimRefused(error)&&!claims.length&&!prepared.length&&guard())
        return this.deliver(this.store.peer(peer.id),wakes,membershipId,true);

      if(error instanceof DeliveryError&&error.code==='reply_socket_conflict'&&knownUnsent&&guard()){
        const ids=copies.filter(({delivery})=>{
          const current=this.store.rooms.delivery(delivery);
          return current?.state==='accepted'&&sameAttempt(current,delivery);
        }).map(copy=>copy.message.id);
        if(ids.length||!copies.length)this.failed(peer,error,membershipId,endpoint,ids);
        return;
      }
      throw error;
    }finally{releaseWrite?.();}
  }

  private wakeBatch(pending:ReturnType<RoomRuntime['work']>,triggers:ReturnType<RoomRuntime['wakeWork']>,oneSender=false){
    const deliveries=pending.map(item=>item.delivery),prefix=[...this.batch(deliveries,oneSender)];
    if(!triggers.length||payloadWakeWork(triggers,prefix).length)return prefix;

    return [...this.batch(deliveries.slice(pending.indexOf(triggers[0]!)),oneSender)];
  }


  private *batch(deliveries:readonly RoomDelivery[],oneSender=false):Generator<BatchCopy>{
    let count=0,bytes=0,sender:string|undefined;
    for(const delivery of deliveries){
      if(count===BATCH_COUNT)break;
      const message=this.store.rooms.message(delivery.messageId);
      if(!message)continue;
      if(oneSender&&count&&sender!==message.senderMembershipId)break;
      sender=message.senderMembershipId;
      const body=this.ports.body(message);
      bytes+=Buffer.byteLength(body);
      if(count&&bytes>BATCH_BYTES)break;
      count++;
      yield {message,delivery,body};
    }
  }

  private message(id:string,membershipId:string):Message{
    const message=this.store.rooms.message(id),copy=this.store.rooms.delivery({messageId:id,membershipId});
    if(!message||!copy)throw new BridgeError('message_missing','房间收件记录已过期。');
    return{id:message.id,pairId:message.roomId,from:message.senderId,to:copy.peerId,body:message.body,inReplyTo:message.inReplyTo,
      replySource:message.replySource,replyExpected:copy.replyRequired,via:message.via,callId:message.callId,state:copy.state,
      createdAt:message.createdAt,updatedAt:copy.updatedAt,evidence:copy.evidence,error:copy.error,attempts:copy.attempts};
  }

  private noticeMessage(route:Route,notice:Pick<RuntimeNotice,'id'|'source'>):DeliveryMessage{
    const now=Date.now(),id=route.peer.id;
    return{id:notice.id,pairId:route.roomId,from:id,to:id,body:'',inReplyTo:null,via:null,callId:notice.id,
      state:'accepted',createdAt:now,updatedAt:now,evidence:null,error:null,attempts:0,notice:true,noticeSource:notice.source};
  }

  private prepareNotices(route:Route,ids:readonly string[],readyBoundary:boolean,visible?:(notice:RuntimeNotice)=>boolean):RuntimeNotice[]{
    return this.store.transaction(()=>ids.flatMap(id=>{
      const notice=this.ports.prepareNotice?.(route.peer,id,readyBoundary,visible);
      return notice?[readyBoundary?this.wakeAdmission.present(route.peer,notice):notice]:[];
    }));
  }

  private settleNotices(route:Route,notices:readonly RuntimeNotice[],state:'pending'|'unknown'|'submitted',error?:string):void{
    if(notices.length)this.store.transaction(()=>{for(const notice of notices)this.ports.noticeOutcome?.(route.peer,notice.id,state,route.roomId,notice.attemptId,error);});
  }

  private packet(roomId:string,candidates:Iterable<BatchCopy>,token?:RoomReceiptToken,notices:readonly RuntimeNotice[]=[],budget?:number){
    const presentation=roomPresentation(this.store,roomId);
    const copies:BatchCopy[]=[];
    const packet:RoomReceiveResult={room_id:roomId,status:'received',...(token?{room_receipt:token}:{}),
      ...(notices.length?{notices:notices.map(notice=>({notice_id:notice.id,message:notice.message,source:notice.source}))}:{}),
      messages:[]};
    let bytes=budget===undefined?0:Buffer.byteLength(JSON.stringify(packet));
    for(const copy of candidates){
      const row=receivedRoomMessage(this.store,copy.message,copy.delivery,copy.body,{shortRefs:true,presentation});
      if(budget!==undefined){
        bytes+=Buffer.byteLength(JSON.stringify(row))+(packet.messages.length?1:0);

        if(packet.messages.length&&bytes>budget)break;
      }
      packet.messages.push(row);
      copies.push(copy);
    }
    return {packet,copies};
  }

  private livePacket(packet:RoomReceiveResult,copies:readonly BatchCopy[],budget=textBudget(copies)){
    return liveRoomPayload(this.store,copies,packet.messages,messages=>({...packet,messages}),budget);
  }

  private claimBatch(route:Route,copies:readonly BatchCopy[],token:RoomReceiptToken,transport:BatchReceipt['transport'],
    notices:readonly RuntimeNotice[]=[],{hook,...inbox}:Pick<BatchReceipt,'claudeInbox'|'claudeEnvelope'|'hook'>={}):Attempt[]{
    return claimRoomBatch(this.store,{membershipId:route.membershipId,sessionId:route.peer.sessionId!,epoch:route.endpoint.epoch,transport,bindingEpoch:route.endpoint.bindingEpoch,
      ...inbox,
      noticeAttempts:noticeAttempts(notices),...(route.pickup&&transport==='claude'?{claudePickup:true}:{})},
      copies.map(copy=>copy.delivery),token,notices.map(n=>n.id),()=>this.current(route),hook);
  }

  private saveBatch(route:Route,token:RoomReceiptToken,transport:BatchReceipt['transport'],claims:readonly Attempt[],notices:readonly string[]=[],attempts?:Record<string,string>):void{
    saveRoomBatch(this.store,{membershipId:route.membershipId,sessionId:route.peer.sessionId!,epoch:route.endpoint.epoch,transport,bindingEpoch:route.endpoint.bindingEpoch,noticeAttempts:attempts},token,claims,notices);
  }

  private settle(route:Route,claims:readonly Attempt[],token:RoomReceiptToken,state:Message['state'],evidence?:string,error?:string):boolean{
    return this.store.transaction(()=>{
      if(state==='accepted'&&!withdrawRoomBatch(this.store,route.membershipId,token,{evidence,error}))return false;
      for(const {id,claim,effect} of claims)
        this.store.rooms.transition({messageId:id,membershipId:route.membershipId},state,{expected:claim,evidence,error,effect});
      return true;
    });
  }


  codexHookOriginals(peer:Peer,boundary:CodexHookBoundary,budget:number,current:()=>boolean,inlineEligible=false):string|undefined{
    const route=this.route(peer,true);
    if(peer.host!=='codex'||!route||this.draining||!current())return;
    const {roomId,membershipId}=route,sessionId=route.peer.sessionId!,key='roomBatchHookBoundary:'+peer.id;
    const previous=this.store.setting<CodexHookBoundaries>(key);

    const tools=previous?.sessionId===sessionId&&previous.turnId===boundary.turnId?previous.tools:[];

    const minimum=JSON.stringify({message_id:'',from:'',to:[],message:''}).length;
    const inline=inlineEligible&&!tools.includes(boundary.toolUseId);
    const page=this.store.rooms.pendingGroupProjection(peer.id,membershipId,inline?Math.floor(Math.max(0,budget)/minimum)+5:5,'operator-first');
    const pointer=codexRoomHookPointer(this.store,roomId,page,route.endpoint);
    const pickup=roomWakeNotice(route.endpoint);
    const notice=()=>this.ports.notices?.(route.peer,route.endpoint).some(value=>!value.readyOnly)&&Buffer.byteLength(pickup)<=budget?
      pickup:undefined;
    if(!inline)return pointer(0,budget)??(!page.total?notice():undefined);
    const selected:BatchCopy[]=[];
    const anchor=page.items[0]?.message.id,token=anchor?{id:randomUUID(),anchor}:undefined;
    const presentation=roomPresentation(this.store,roomId),rows:RoomReceiveResult['messages']=[];
    const render=(messages:RoomReceiveResult['messages'])=>codexRoomHookFrame({room_id:roomId,room_receipt:token,messages});

    let bytes=token?Buffer.byteLength(render([])):0,suffix='';
    for(const item of page.items){
      const message=this.store.rooms.message(item.message.id);

      if(!message||message.attachments.length||!token)break;
      const next={message,delivery:item.delivery,body:this.ports.body(message)};
      const row=receivedRoomMessage(this.store,message,item.delivery,next.body,{shortRefs:true,presentation});
      bytes+=Buffer.byteLength(JSON.stringify(row))+(rows.length?1:0);
      if(bytes>budget)break;
      const tail=pointer(selected.length+1,budget-bytes-2);
      if(page.total>selected.length+1&&!tail)break;
      selected.push(next);
      rows.push(row);
      suffix=tail?'\n\n'+tail:'';
    }
    const rendered=rows.length?liveRoomPayload(this.store,selected,rows,render,budget-Buffer.byteLength(suffix)):undefined;
    const frame=rendered?.payload;
    const output=frame?frame+suffix:pointer(0,budget)??(!page.total?notice():undefined);
    return this.store.transaction(()=>{
      if(!this.current(route)||!current())return;
      this.store.setSetting(key,{sessionId,turnId:boundary.turnId,tools:[...tools,boundary.toolUseId]} satisfies CodexHookBoundaries);
      if(frame&&token){
        const claims=this.claimBatch(route,selected,token,'codex',[],{hook:{...boundary,fingerprint:codexRoomHookFingerprint(frame)}});
        this.settle(route,claims,token,'unknown','PostToolUse 已可能返回原文，等待同轮原生采样。');
        recordTipOmission(this.store,rendered?.tipOmission);
      }
      return output;
    });
  }


  reconcile(peer:Peer,mode:'foreground'|'patrol'='patrol'):Promise<boolean>{
    if(this.stopped||!peer.sessionId||!['codex','agy','claude'].includes(peer.host))return Promise.resolve(false);
    const pending=this.receiptReads.get(peer.id);

    if(pending)return pending.patrol&&mode==='foreground'?pending.work.then(()=>this.reconcile(peer,mode)):pending.work;
    const reads=peer.host==='agy'&&mode==='patrol'?this.ports.patrolReads:undefined;
    const read=peer.host==='agy'?()=>this.reconcileAgyMember(peer,reads):
      peer.host==='claude'?()=>this.reconcileClaudeMember(peer):()=>this.reconcileCodexMember(peer);

    const work=Promise.resolve().then(()=>this.stopped?false:this.store.withObservation(read)).catch(error=>{
      if(peer.host==='agy'){
        this.agyCursors.delete(peer.id);
        error=new BridgeError('agy_receipt_unverified','Gemini 回执核验未完成，稍后重新核对。');
      }
      if(!this.detached)this.store.faults.failed('room_receipts:'+peer.id,error);
      return false;
    })
      .finally(()=>this.receiptReads.delete(peer.id));
    this.receiptReads.set(peer.id,{work,patrol:!!reads});
    return work;
  }

  reconcileCodex(peer:Peer):Promise<boolean>{
    return peer.host==='codex'?this.reconcile(peer):Promise.resolve(false);
  }

  claudePickupReceipt(peer:Peer,endpoint:Endpoint,membershipId:string,token:RoomReceiptToken):boolean{
    return readVerifiedRoomBatch(this.store,{membershipId,sessionId:peer.sessionId!,epoch:endpoint.epoch,
      bindingEpoch:endpoint.bindingEpoch,transport:'claude'},token)?.claudePickup===true;
  }

  private async reconcileClaudeMember(peer:Peer):Promise<boolean>{
    const route=this.route(peer,undefined,false),binding=this.store.bindings.current(peer.id);
    const endpoint=route?.endpoint,transcript=endpoint?.nativeSession?.transcriptPath,configHome=endpoint?.configHome;
    if(!route||endpoint?.mode!=='claude-inbox'||!endpoint.active||endpoint.pendingContext||!transcript||!configHome||
      !binding?.active||binding.transitioning||binding.epoch!==endpoint.bindingEpoch||binding.sessionId!==peer.sessionId){
      this.claudeCursors.delete(peer.id);return true;
    }
    const {roomId,membershipId}=route,sessionId=route.peer.sessionId!;
    const notices=this.ports.pendingNoticeReceipts?.(roomId,peer.id);
    const scope=claudeReceiptScope(route,binding),key=claudeFloorKey(peer.id);
    let slot=this.claudeCursors.get(peer.id);
    if(slot?.scope!==scope){this.claudeCursors.delete(peer.id);slot=undefined;}
    if(!slot?.proofs.length&&!this.store.rooms.hasUnsettled(membershipId)&&!notices?.size){

      this.claudeCursors.delete(peer.id);return true;
    }
    if(!slot){slot={scope,cursor:claudeReceiptCursor(),proofs:[]};this.claudeCursors.set(peer.id,slot);}
    const sameWindow=()=>{
      const active=this.store.endpoint(peer.id),link=this.store.bindings.current(peer.id);
      return active?.active&&!active.pendingContext&&active.nativeSession?.transcriptPath===transcript&&
        active.configHome===configHome&&link?.active&&!link.transitioning&&link.key===binding.key&&link.epoch===binding.epoch;
    };
    const target={membershipId,sessionId,epoch:endpoint.epoch,bindingEpoch:binding.epoch,transport:'claude' as const};
    const verified=(frame:ClaudeReceiptFrame,pendingNotices:typeof notices)=>{
      const token=resolveRoomReceiptByToken(this.store,frame.token,membershipId);
      if(!token)return;
      const batch=readVerifiedRoomBatch(this.store,target,token);
      if(!batch)return;
      if(!batch.claims.length)return frame.ids.length===1&&frame.ids[0]===token.anchor&&batch.notices?.[0]===token.anchor&&
        pendingNotices?.has(token.anchor)?token:undefined;
      if(!matchesOrderedIds(batch.claims,frame.ids))return;
      let unsettled=false;
      for(const {id,claim} of batch.claims){
        const copy=this.store.rooms.delivery({messageId:id,membershipId});
        if(!copy||copy.eligibility!=='ready'||copy.attempts!==claim.attempts||copy.epoch!==claim.epoch||
          !['sending','unknown','held','runtimeQueued','refused','responded','contextObserved'].includes(copy.state))return;
        if(['sending','unknown','held','runtimeQueued','refused'].includes(copy.state))unsettled=true;
      }
      if(unsettled||batch.notices?.some(id=>pendingNotices?.has(id)))return token;
    };

    const saved=this.store.setting<SavedClaudeReceiptFloor>(key);
    const floor=saved?.scope===scope?saved.floor:undefined;
    if(!slot.proofs.length)slot.proofs=await readClaudeRoomEvidence(slot.cursor,transcript,configHome,sessionId,frame=>!this.stopped&&!!verified(frame,notices),floor);

    const attached=this.current(route,false);
    if(!attached&&!this.detachedReceiptOwner(route)||!sameWindow()){
      this.claudeCursors.delete(peer.id);return false;
    }
    const freshNotices=attached&&slot.proofs.length?this.ports.pendingNoticeReceipts?.(roomId,peer.id):undefined;
    while(slot.proofs.length){
      const hit=slot.proofs[0]!;
      const token=verified(hit,freshNotices);
      if(token)this.observed(route.peer,{messageId:token.anchor,roomReceipt:token,itemId:hit.itemId},
        {sessionId,epoch:endpoint.epoch,nativeAppend:true,wholeBatch:true,strictBatch:true,messageIds:hit.ids});
      slot.proofs.shift();
    }
    if(!attached){this.claudeCursors.delete(peer.id);return false;}
    const next=slot.cursor.floor,latest=this.store.setting<SavedClaudeReceiptFloor>(key);

    if(next&&JSON.stringify(next)!==JSON.stringify(floor)&&JSON.stringify(saved)===JSON.stringify(latest))
      this.store.setSetting(key,{scope,floor:next} satisfies SavedClaudeReceiptFloor);
    if(slot.cursor.recovery!==undefined||slot.cursor.offset<slot.cursor.size){

      setImmediate(()=>{if(this.claudeCursors.get(peer.id)===slot)void this.reconcile(peer);});
    }
    this.store.faults.recovered('room_receipts:'+peer.id);
    return true;
  }

  private codexReadClaims({membershipId,peer}:Route){

    const pending=new Map(this.store.rooms.unsettledDeliveries(membershipId).map(copy=>[copy.messageId,copy]));
    const claims=new Map<string,PinnedCodexClaim>();
    if(!pending.size)return{claims,onlyHooks:false};
    const capture=(anchor:string,batch:BatchReceipt)=>{
      if(batch.transport!=='codex'||batch.sessionId!==peer.sessionId||batch.claims[0]?.id!==anchor)return;
      const token={id:batch.id,anchor};
      for(const {id,claim} of batch.claims){
        const copy=pending.get(id);
        if(!copy||claim.epoch!==batch.epoch||!sameAttempt(copy,claim))continue;
        if(!batch.hook)claims.set(id,{id,membershipId,token,claim});
        else if(batch.hook.observed||copy.state!=='unknown')continue;
        pending.delete(id);
      }
    };

    for(const anchor of pending.keys()){
      const batch=this.store.setting<Record<string,BatchReceipt>>(batchKey(anchor))?.[membershipId];
      if(!batch)break;
      capture(anchor,batch);
    }
    if(pending.size)for(const {anchor,batch} of this.store.roomBatches<BatchReceipt>(membershipId,'codex',true))capture(anchor,batch);
    return{claims,onlyHooks:!pending.size&&!claims.size};
  }

  private async reconcileCodexMember(peer:Peer):Promise<boolean>{
    const route=this.route(peer,undefined,false);
    if(!route)return false;
    const originalSince=this.store.rooms.unsettledSince(route.membershipId);
    let since=originalSince;
    const notices=this.ports.pendingNoticeReceipts?.(route.roomId,peer.id);

    if(notices?.size){
      const joined=this.store.rooms.membership(route.roomId,peer.id)!.joinedAt;
      for(const at of notices.values())since=Math.min(since??Infinity,Math.max(at??joined,joined));
    }
    if(since===undefined)return true;
    const current=()=>this.current(route,false);
    const watch=this.ports.watchCodexIdentity?.(route.peer,route.endpoint);

    const results=await Promise.allSettled([
      (async()=>{
        if(route.endpoint.mode!=='app-server'&&!route.endpoint.daemon)return;

        const unlistedNotices=this.ports.prepareNotice&&!this.ports.pendingNoticeReceipts;
        const {claims,onlyHooks}=this.codexReadClaims(route);
        if(onlyHooks&&!notices?.size&&!unlistedNotices)return;
        const transport=this.ports.codexTransport(route.endpoint);
        if(!transport.reconcile)return;
        const receipts=await transport.reconcile(route.peer,route.endpoint,{since});
        if(!receipts.length)return;
        const context={sessionId:peer.sessionId!,epoch:route.endpoint.epoch,durable:true};
        if(!current()){

          const owner=this.detachedReceiptOwner(route);
          if(!owner)return;
          for(const receipt of receipts){
            const original=claims.get(receipt.messageId);
            if(original)observeDetachedReceipt(this.store,owner,receipt,context,receiptEvidence.contextObserved,original);
          }
          return;
        }

        const pending=new Map<string,RoomDelivery|undefined>();
        for(const copy of this.store.rooms.unsettledDeliveries(route.membershipId))pending.set(copy.messageId,copy);
        for(const id of this.ports.pendingNoticeReceipts?.(route.roomId,peer.id).keys()??[])if(notices?.has(id))pending.set(id,undefined);
        for(const receipt of receipts){
          if(!unlistedNotices&&!pending.size)break;
          if(!receipt.roomReceipt||!unlistedNotices&&!pending.has(receipt.messageId))continue;
          const copy=pending.get(receipt.messageId);
          if(copy){
            const original=claims.get(receipt.messageId);
            if(!original||original.token.id!==receipt.roomReceipt.id||original.token.anchor!==receipt.roomReceipt.anchor||
              !sameAttempt(copy,original.claim))continue;
          }
          if(this.observed(route.peer,receipt,context))pending.delete(receipt.messageId);
        }
      })(),
      originalSince===undefined?undefined:this.readCodexHooks(route,current),
    ]);
    for(const result of results)if(result.status==='rejected'){
      if(watch?.(result.reason))return false;
      throw result.reason;
    }
    this.store.faults.recovered('room_receipts:'+peer.id);
    return current();
  }

  private rejectedAgyReceipt(slot:AgyReceiptSlot,roomId:string,memberId:string,anchor:string,batch:BatchReceipt,rejection:AgyReceiptRejection):void{
    const {membershipId,reported,cursor}=slot,expectedKind=batch.agyKind??'midturn';
    const seen=reported.get(batch.id);
    if(seen?.has(rejection.reason)||!seen&&reported.size>=MAX_AGY_REJECTED_BATCHES||!['pickup','prompt','midturn'].includes(expectedKind)||
      ![roomId,memberId,batch.id].every(id=>receiptUuid.test(id)))return;

    try{
      const current=this.store.setting<Record<string,BatchReceipt>>(batchKey(anchor))?.[membershipId];
      if(current?.id!==batch.id||current.sessionId!==batch.sessionId||current.transport!=='agy')return;
      const unknown=current.claims.some(({id,claim})=>{
        const copy=this.store.rooms.delivery({messageId:id,membershipId});
        return copy?.eligibility==='ready'&&copy.state==='unknown'&&sameAttempt(copy,claim);
      });
      if(!unknown){
        if(expectedKind!=='pickup'||!current.notices?.length)return;
        const pending=agyNoticeClaims(this.store,roomId,memberId);
        if(!current.notices.some(id=>matchesAgyNotice(current,id,pending.get(id))&&!current.observedNotices?.includes(id)))return;
      }
      const info={roomId,memberId,batchId:batch.id,expectedKind,reason:rejection.reason,
        ...(batch.agyStep!==undefined&&Number.isSafeInteger(batch.agyStep)&&batch.agyStep>=0?{expectedStep:batch.agyStep}:{}),
        ...(rejection.reason==='session_changed'?{}:{actualKind:rejection.kind,actualStep:rejection.stepIndex,
          transcript:path.basename(cursor.file??'')==='transcript_full.jsonl'?'full':'standard'})};
      this.store.warnAgyReceipt(info);
      reported.set(batch.id,(seen??new Set<string>()).add(rejection.reason));
    }catch{

    }
  }

  private async reconcileAgyMember(peer:Peer,reads?:Pick<PatrolReads,'claim'>):Promise<boolean>{
    const sessionId=peer.sessionId;
    const member=this.store.cooperationFor(peer.id);
    const currentPeer=this.store.getPeer(peer.id);
    if(!sessionId||!currentPeer||currentPeer.host!=='agy'||currentPeer.sessionId!==sessionId||
      member?.kind!=='room'||!member.membershipId||!memberEnabled(this.store,currentPeer))return false;
    const roomId=member.id,membershipId=member.membershipId;
    const stage='room_receipts:'+peer.id;
    const failed=()=>{
      if(!this.detached)this.store.faults.failedOnce(stage,new BridgeError('agy_receipt_unverified','Gemini 回执核验未完成，稍后重新核对。'));
      return false;
    };
    const checked=()=>{this.store.faults.recovered(stage);return true;};
    const window=agyReceiptWindow(this.store,currentPeer);
    const stillCurrent=()=>{
      if(this.stopped)return false;
      const fresh=this.store.getPeer(peer.id),coop=this.store.cooperationFor(peer.id);
      return !!fresh&&fresh.host==='agy'&&fresh.sessionId===sessionId&&memberEnabled(this.store,fresh)&&
        coop?.kind==='room'&&coop.id===roomId&&coop.membershipId===membershipId&&agyReceiptWindow(this.store,fresh)===window;
    };
    const notices=agyNoticeClaims(this.store,roomId,peer.id);
    const unsettled=this.store.rooms.unsettledDeliveries(membershipId);
    if(!unsettled.length&&!notices.size)return checked();
    const cutoff=this.store.setting<number>(AGY_PROMPT_BATCH_CUTOFF_KEY);
    const stateKeyFor=(copies:readonly RoomDelivery[],inFlight:ReadonlySet<string>|undefined,pending:typeof notices)=>{
      return JSON.stringify([cutoff,[...pending.values()].map(n=>[n.id,n.claimedAt,n.attemptId,n.attempts]),
        copies.map(copy=>[copy.messageId,copy.state,copy.attempts,copy.epoch,copy.error,inFlight?.has(copy.messageId)??false])]);
    };
    const quickActiveIds=this.ports.agyActivePromptIds?.(currentPeer.id);
    const prior=this.agyCursors.get(peer.id);
    const currentBatch=({anchor,batch}:{anchor:string;batch:BatchReceipt})=>
      isDeepStrictEqual(batch,this.store.setting<Record<string,BatchReceipt>>(batchKey(anchor))?.[membershipId]);
    const cached=prior?.window===window&&prior.source?.current?.()!==false&&prior.issued?.every(currentBatch)!==false?prior:undefined;
    if(cached?.source?.current&&cached.lastStateKey!==undefined&&this.ports.agyActivePromptIds&&
      cached.lastStateKey===stateKeyFor(unsettled,quickActiveIds,notices)&&
      isAgyTranscriptCursorUnchanged(cached.cursor,cached.source,sessionId))return checked();
    const source=this.ports.agyTranscript?.(currentPeer,membershipId);
    const activePromptIds=this.ports.agyActivePromptIds?quickActiveIds:source?.activePromptIds;
    const stateKey=stateKeyFor(unsettled,activePromptIds,notices);
    if(!source&&cached?.missingSourceKey===stateKey)return failed();

    const reconcilable=unsettled.filter(copy=>!(copy.state==='sending'&&activePromptIds?.has(copy.messageId)));
    if(!reconcilable.length&&!notices.size)return checked();
    const unsettledById=new Map(unsettled.map(copy=>[copy.messageId,copy]));
    const reconcilableById=new Map(reconcilable.map(copy=>[copy.messageId,copy]));

    const allBatches=this.store.roomBatches<BatchReceipt>(membershipId,'agy',true,notices.size?[...notices.keys()]:undefined);
    const slot:AgyReceiptSlot=cached??{membershipId,sessionId,window,cursor:createTranscriptCursor(),reported:new Map()};
    if(!cached)this.agyCursors.set(peer.id,slot);
    const sameSource=(value:AgyReceiptSource|undefined)=>!!source&&!!value&&source.origin===value.origin&&
      source.file===value.file&&isDeepStrictEqual(source.root,value.root);
    if(slot.source&&!sameSource(slot.source))slot.cursor=createTranscriptCursor();
    slot.source=source;
    slot.issued=undefined;
    slot.lastStateKey=undefined;
    if(slot.reported.size){
      const remaining=new Set(allBatches.map(({batch})=>batch.id));
      for(const id of slot.reported.keys())if(!remaining.has(id))slot.reported.delete(id);
    }
    const coveredByAnyBatch=new Set<string>();
    const retainBatchIds=new Set<string>();
    const candidateBatches:{anchor:string;batch:BatchReceipt}[]=[];
    for(const entry of allBatches){
      for(const {id} of entry.batch.claims)coveredByAnyBatch.add(id);
      const pendingNotice=entry.batch.agyKind==='pickup'&&entry.batch.notices?.some(id=>matchesAgyNotice(entry.batch,id,notices.get(id)));
      const matchesUnsettled=pendingNotice||entry.batch.claims.some(({id,claim})=>{
        const copy=unsettledById.get(id);
        return !!copy&&copy.attempts===claim.attempts&&copy.epoch===claim.epoch;
      });
      if(!matchesUnsettled)continue;
      if(entry.batch.sessionId!==sessionId){
        this.rejectedAgyReceipt(slot,roomId,peer.id,entry.anchor,entry.batch,{reason:'session_changed'});
        continue;
      }

      retainBatchIds.add(entry.batch.id);
      const matchesReconcilable=pendingNotice||entry.batch.claims.some(({id,claim})=>{
        const copy=reconcilableById.get(id);
        return !!copy&&copy.attempts===claim.attempts&&copy.epoch===claim.epoch;
      });
      if(matchesReconcilable)candidateBatches.push(entry);
    }
    slot.missingSourceKey=source?undefined:stateKey;
    if(!source)return failed();
    const {cursor}=slot;
    cursor.rejections??=new Map();
    for(const id of cursor.rejections.keys())if(!retainBatchIds.has(id))cursor.rejections.delete(id);
    const legacyCandidates:{copy:RoomDelivery;message:RoomMessage}[]=[];
    if(cutoff!==undefined){
      for(const copy of reconcilable){
        if(copy.state!=='unknown'||copy.attempts<1||copy.error==='agy_midturn_unconfirmed'||coveredByAnyBatch.has(copy.messageId))continue;
        const message=this.store.rooms.message(copy.messageId);
        if(!message||message.roomId!==roomId||message.createdAt>=cutoff)continue;
        legacyCandidates.push({copy,message});
      }
    }
    if(!candidateBatches.length&&!legacyCandidates.length)return checked();
    slot.issued=candidateBatches;
    cursor.retainBatchIds=retainBatchIds;
    cursor.pickupSteps=new Map(candidateBatches.flatMap(({batch})=>batch.agyKind==='pickup'&&batch.agyStep!==undefined?
      [[batch.id,{step:batch.agyStep,messages:batch.claims.map(item=>item.id),notices:batch.notices}] as const]:[]));
    if(legacyCandidates.length){
      const byFull=new Set(legacyCandidates.map(item=>item.message.id));
      cursor.legacyFilter={
        roomId,
        matchesId:(ref:string)=>{
          const resolved=resolveRoomMessageId(this.store,roomId,ref);
          if(resolved.status!=='ok')return;
          return byFull.has(resolved.message.id)?resolved.message.id:undefined;
        },
      };
    }else{
      cursor.legacyFilter=undefined;
    }
    const read=await readAgyTranscriptChunk(source.file,sessionId,cursor,source.root,reads?bytes=>reads.claim(bytes,'agy:'+peer.id):undefined);
    if(this.stopped)return false;
    if(read==='limited')return failed();
    const freshPeer=this.store.getPeer(peer.id);
    const freshSource=source.current&&this.ports.agyActivePromptIds?source:freshPeer&&this.ports.agyTranscript?.(freshPeer,membershipId);
    const freshActivePromptIds=this.ports.agyActivePromptIds?this.ports.agyActivePromptIds(peer.id):freshSource?.activePromptIds;

    const pending=agyNoticeClaims(this.store,roomId,peer.id);
    if(!read||!freshPeer||!stillCurrent()||!sameSource(freshSource)||source.current?.()===false||
      !isAgyTranscriptCursorUnchanged(cursor,source,sessionId)||
      stateKeyFor(this.store.rooms.unsettledDeliveries(membershipId),freshActivePromptIds,pending)!==stateKey||
      !candidateBatches.every(currentBatch)){
      this.agyCursors.delete(peer.id);
      return failed();
    }
    if(cursor.offset!==cursor.size)return failed();
    const observedNotifications:{message:RoomMessage;delivery:RoomDelivery}[]=[];
    for(const {anchor,batch} of candidateBatches){
      const hit=cursor.batches.get(batch.id);
      const expectedKind=batch.agyKind??'midturn';
      if(!hit){
        const rejection=cursor.rejections.get(batch.id);
        if(rejection){
          this.rejectedAgyReceipt(slot,roomId,peer.id,anchor,batch,rejection);
          if(slot.reported.get(batch.id)?.has(rejection.reason))cursor.rejections.delete(batch.id);
        }
        continue;
      }
      const kind=hit.kind??'midturn',stepIndex=hit.stepIndex;
      if(kind!==expectedKind||batch.agyStep!==undefined&&(expectedKind==='pickup'?stepIndex!==batch.agyStep:stepIndex<batch.agyStep)){
        this.rejectedAgyReceipt(slot,roomId,peer.id,anchor,batch,{kind,stepIndex,reason:kind!==expectedKind?'kind_mismatch':'step_mismatch'});
        cursor.batches.delete(batch.id);
        continue;
      }
      if(expectedKind==='prompt'&&freshActivePromptIds?.size&&batch.claims.some(({id})=>{
        if(!freshActivePromptIds.has(id))return false;
        return this.store.rooms.delivery({messageId:id,membershipId})?.state==='sending';
      }))continue;
      const beforeStates=new Map(batch.claims.map(({id})=>[id,this.store.rooms.delivery({messageId:id,membershipId})?.state]));
      const itemId='step:'+hit.stepIndex,turnId=expectedKind==='prompt'?batch.id:batch.agyPromptId??itemId;
      const proved=this.observed(freshPeer,{messageId:anchor,roomReceipt:{id:batch.id,anchor},itemId,turnId},
        {sessionId,durable:true,strictBatch:true,wholeBatch:true,messageIds:hit.shortIds,agyKind:expectedKind});
      if(proved){
        let allObserved=true;
        for(const {id} of batch.claims){
          const after=this.store.rooms.delivery({messageId:id,membershipId});
          if(after?.state!=='contextObserved')allObserved=false;
          if(beforeStates.get(id)==='contextObserved')continue;
          const message=after?.state==='contextObserved'?this.store.rooms.message(id):undefined;
          if(after&&message)observedNotifications.push({message,delivery:after});
        }
        if(allObserved)cursor.batches.delete(batch.id);
      }else{
        if(batch.claims.length&&!matchesOrderedIds(batch.claims,hit.shortIds))
          this.rejectedAgyReceipt(slot,roomId,peer.id,anchor,batch,{kind,stepIndex,reason:'ordered_ids'});
        cursor.batches.delete(batch.id);
      }
    }
    if(legacyCandidates.length&&cursor.legacyMessages?.size){
      for(const {copy,message} of legacyCandidates){
        const hits=cursor.legacyMessages.get(copy.messageId);
        if(!hits?.length)continue;
        const sender=this.store.getPeer(message.senderId);
        if(!sender)continue;
        const expectedFrom=roomMemberName(sender),expectedBody=this.ports.body(message);
        const matched=hits.find(hit=>hit.roomId===roomId&&hit.from===expectedFrom&&hit.message===expectedBody);
        if(!matched)continue;
        const saved=this.store.transaction(()=>{
          if(!stillCurrent())return;
          const latest=this.store.rooms.delivery({messageId:copy.messageId,membershipId});
          if(latest?.state!=='unknown'||latest.attempts!==copy.attempts||latest.epoch!==copy.epoch||latest.error==='agy_midturn_unconfirmed')return;
          return this.store.rooms.transition({messageId:copy.messageId,membershipId},'contextObserved',{
            expected:{attempts:copy.attempts,epoch:copy.epoch},
            evidence:'AGY legacy USER_INPUT transcript verified at step '+matched.stepIndex,
          });
        });
        if(saved){
          observedNotifications.push({message,delivery:saved});
          cursor.legacyMessages.delete(copy.messageId);
        }
      }
    }
    for(const {message,delivery} of observedNotifications){
      this.ports.agyDeliveryObserved?.(roomId,message,delivery);
    }
    for(const batchId of [...cursor.batches.keys()]){
      if(!retainBatchIds.has(batchId))cursor.batches.delete(batchId);
    }
    const afterUnsettled=this.store.rooms.unsettledDeliveries(membershipId);
    slot.lastStateKey=stateKeyFor(afterUnsettled,freshActivePromptIds,pending);
    return checked();
  }


  reconcileCodexHooks(peer:Peer):void{
    void this.reconcileCodex(peer);
  }

  private async readCodexHooks({peer,membershipId}:Route,current:()=>boolean):Promise<void>{
    const sessionId=peer.sessionId;

    const source=this.ports.codexTranscript?.(peer);
    if(!source||!sessionId||!current())return;
    const evidence=await catchUpCodexTurnEvidence(source,sessionId,current);
    if(!evidence.caughtUp||!evidence.roomHooks?.length||!current())return;
    const pending=new Set(this.store.rooms.unsettledDeliveries(membershipId).map(copy=>copy.messageId));
    for(const frame of evidence.roomHooks)if(frame.messageIds.some(id=>pending.has(id)))
      this.observed(peer,{messageId:frame.token.anchor,roomReceipt:frame.token,turnId:frame.turnId,itemId:frame.itemId},
        {sessionId,durable:true,wholeBatch:true,messageIds:frame.messageIds,hookFrame:frame});
  }


  observedCurrentCodexHooks(peer:Peer,endpoint:Endpoint,turnId:string,frames:readonly SampledRoomHookFrame[]):void{
    for(const frame of frames)if(frame.turnId===turnId)this.observed(peer,
      {messageId:frame.token.anchor,roomReceipt:frame.token,turnId,itemId:frame.itemId},
      {sessionId:peer.sessionId!,epoch:endpoint.epoch,durable:true,currentTask:true,wholeBatch:true,messageIds:frame.messageIds,hookFrame:frame});
  }


  async verifyCodexHooks(peer:Peer,file:string|undefined,guard:()=>void,confirmTailTurn?:ConfirmCodexTailTurn):Promise<Set<string>>{
    const member=this.store.cooperationFor(peer.id),sessionId=peer.sessionId;
    const verified=new Set<string>();
    if(member?.kind!=='room'||!member.membershipId||!sessionId)return verified;
    const membershipId=member.membershipId;
    const unknown=({id,claim}:Attempt)=>{
      const copy=this.store.rooms.delivery({messageId:id,membershipId});
      return copy?.state==='unknown'&&copy.attempts===claim.attempts&&copy.epoch===claim.epoch&&!this.store.rooms.isRetiredUnknown(copy,sessionId);
    };
    const batches=this.store.codexRoomBatches<BatchReceipt>(membershipId,true).filter(batch=>
      batch.sessionId===sessionId&&batch.transport==='codex'&&batch.hook&&!batch.hook.observed&&batch.claims.some(unknown));
    if(!batches.length)return verified;
    const tokens=new Map(batches.map(batch=>[batch.id,batch.hook!.turnId]));
    const unverified=()=>new RuntimeRecoveryHold('history_read_unverified','旧 hook 原文的完整持久证据尚未核验，原进程和未知消息已保留，不会重发。');
    if(tokens.size!==batches.length||[...tokens.values()].some(turnId=>!turnId))
      throw new BridgeError('delivery_unsettled','旧 hook 缺少唯一的批次或轮次记录，原进程和未知消息已保留。');
    const current=()=>{guard();return !this.stopped&&this.store.getPeer(peer.id)?.sessionId===sessionId&&this.store.membershipMatches(peer.id,member);};
    while(current()){
      const evidence=await readCodexRoomHookEvidence(file,sessionId,tokens,current);
      if(!current())break;
      if(evidence.status==='unsupported')throw new BridgeError('delivery_unsettled','旧 hook 历史格式无法核验，原进程和未知消息已保留。');
      if(evidence.status!=='supported'||!evidence.snapshotComplete&&!evidence.bytesRead)throw unverified();
      if(evidence.snapshotComplete){
        const covered=new Set(evidence.covered),historical=new Set(evidence.historical);
        for(const frame of evidence.roomHooks)if(covered.has(frame.token.id)){
          this.observed(peer,{messageId:frame.token.anchor,roomReceipt:frame.token,turnId:frame.turnId,itemId:frame.itemId},
            {sessionId,durable:true,wholeBatch:true,messageIds:frame.messageIds,hookFrame:frame});
        }
        const tail=evidence.tailGap,closedBeforeGap=new Set(tail?.closed),tailClaims:string[]=[];
        for(const batch of batches)for(const claim of batch.claims)if(unknown(claim)){

          if(covered.has(batch.id)||historical.has(batch.id))verified.add(claim.id);
          else if(closedBeforeGap.has(batch.id))tailClaims.push(claim.id);
          else throw unverified();
        }
        if(tailClaims.length){
          if(!tail||!confirmTailTurn)throw unverified();
          await confirmTailTurn(sessionId,tail.terminal);
          if(!current())break;
          for(const id of tailClaims)verified.add(id);
        }
        return verified;
      }
      await yieldToIo();
    }
    throw new BridgeError('session_changed','核验旧 hook 期间原会话或成员资格已改变，未执行重启。');
  }

  unverifiedCodexClaims(peer:Peer,calls:ReadonlySet<string>):Set<string>{
    const member=this.store.cooperationFor(peer.id),ids=new Set<string>();
    if(member?.kind!=='room'||!member.membershipId)return ids;
    for(const batch of this.store.codexRoomBatches<BatchReceipt>(member.membershipId,true)){
      if(batch.sessionId===peer.sessionId&&!calls.has('nxbridge-room-'+batch.id))continue;
      for(const {id,claim} of batch.claims){
        const copy=this.store.rooms.delivery({messageId:id,membershipId:member.membershipId});
        if(copy?.state==='unknown'&&copy.attempts===claim.attempts&&copy.epoch===claim.epoch)ids.add(id);
      }
    }
    return ids;
  }

  received(actor:Actor,peer:Peer){
    const member=this.store.cooperationFor(peer.id);
    if(member?.kind!=='room')throw new BridgeError('unpaired','当前窗口未加入可读取的房间。');
    if(actor.via||actor.sessionId!==peer.sessionId||actor.binding?.epoch!==this.store.bindings.current(peer.id)?.epoch)
      throw new BridgeError('stale_context','当前房间取件须使用同一根会话的原生窗口。');
    const step=peer.host==='agy'?agyPickupStep(actor.callId):undefined;
    if(peer.host==='agy'&&step===undefined){
      if(actor.binding)return{messages:[],status:'held',room_id:member.id};

      const queued=this.store.rooms.pendingGroupActivity(peer.id,{includePaused:true});
      const preview=queued.slice(0,20).map(({message})=>{
        return{message_id:message.id,sender_member_id:message.senderId,sender:roomMemberName(this.store.peer(message.senderId)),
          topic_id:message.topicId,intent:message.intent};
      });
      return{room_id:member.id,status:member.paused||['paused','needsHuman'].includes(peer.state)?'paused':'automatic',
        delivery_mode:'next_work_prompt',queued_count:queued.length,preview};
    }
    const route=this.route(peer,true);
    if(!route)return{messages:[],status:'held',room_id:member.id};
    const key=['receive',peer.id,route.membershipId,route.endpoint.epoch,actor.callId].join(':');
    const previous=this.store.setting<RoomReceiveResult>(key);
    if(previous){
      const token=previous.room_receipt;
      if(previous.notices?.length&&this.ports.noticeCurrent){
        const batch=token&&this.store.setting<Record<string,BatchReceipt>>(batchKey(token.anchor))?.[route.membershipId];
        previous.notices=previous.notices.filter(n=>batch&&batch.id===token?.id&&
          this.ports.noticeCurrent!(route.roomId,peer.id,n.notice_id,batch.noticeAttempts?.[n.notice_id],'replay'));
        if(!previous.notices.length)delete previous.notices;
      }
      return previous;
    }
    const pickup=()=>this.store.transaction(()=>{
      const pending=this.store.rooms.pendingGroup(peer.id,BATCH_COUNT);
      const offered=this.ports.notices?.(peer,route.endpoint).filter(notice=>!notice.readyOnly).slice(0,1)??[];
      const notices=this.prepareNotices(route,offered.map(notice=>notice.id),false),anchor=pending[0]?.messageId??notices[0]?.id;
      const budget=peer.host==='agy'?AGY_PICKUP_BYTES:undefined;
      const token=anchor?{id:randomUUID(),anchor}:undefined;
      const {packet,copies}=this.packet(route.roomId,this.batch(pending),token,notices,budget);
      if(token&&step!==undefined){
        const noticeIds=notices.map(notice=>notice.id);
        const claim=(agyPromptId?:string)=>claimRoomBatch(this.store,{membershipId:route.membershipId,sessionId:actor.sessionId,epoch:route.endpoint.epoch,
          bindingEpoch:route.endpoint.bindingEpoch,transport:'agy',agyKind:'pickup',agyStep:step,agyPromptId,noticeAttempts:noticeAttempts(notices)},
          copies.map(copy=>copy.delivery),token,noticeIds,()=>this.current(route));
        if(route.endpoint.mode==='agy-acp'&&copies.length){
          if(!this.ports.agyAcpPickup)throw closeClaim();
          this.ports.agyAcpPickup(peer,token,step,claim,noticeIds);
        }else this.settle(route,claim(),token,'unknown','AGY 工具输出等待会话记录核验。');
        this.settleNotices(route,notices,'unknown');
      }else if(token)this.claimBatch(route,copies,token,peer.host==='claude'?'claude':'codex',notices);
      this.store.setSetting(key,packet);
      const {payload,tipOmission}=this.livePacket(packet,copies,budget);
      recordTipOmission(this.store,tipOmission);
      return payload;
    });
    try{return pickup();}
    catch(error){
      if(!claimRefused(error))throw error;
      if(this.current(route)){
        try{return pickup();}
        catch(second){if(!claimRefused(second))throw second;error=second;}
      }
      throw Object.assign(error as DeliveryError,{operation:'room.pickup',phase:'enqueue'});
    }
  }

  observed(peer:Peer,receipt:NativeRoomReceipt,context:NativeRoomContext):boolean{
    const current=this.store.getPeer(peer.id),membership=this.store.cooperationFor(peer.id);
    if(!current||current.host!==peer.host||current.sessionId!==peer.sessionId||!memberEnabled(this.store,current))return false;
    const membershipId=membership?.kind==='room'?membership.membershipId:undefined;
    const verified=membershipId&&membership&&verifiedNativeReceipt(this.store,current,membership.id,membershipId,receipt,context);
    if(!verified){
      if(!this.stopped&&peer.host!=='agy')observeDetachedReceipt(this.store,current,receipt,context,receiptEvidence.contextObserved,undefined,
        this.ports.noticeOutcome?(roomId,id,attempt)=>this.ports.noticeOutcome!(current,id,'submitted',roomId,attempt):undefined);
      return false;
    }
    const {key,saved,batch,claims,notices,sampledHook}=verified,hook=batch.hook,state=context.stage??'contextObserved';


    if(peer.host==='codex'&&context.durable&&!context.currentTask&&!hook){
      if(!claims.length&&notices.every(id=>batch.observedNotices?.includes(id)))return true;
      if(!notices.length){
        const copy=this.store.rooms.delivery({messageId:receipt.messageId,membershipId});
        if(copy?.state==='contextObserved')return copy.eligibility==='ready'&&claims.some(({claim})=>sameAttempt(copy,claim));
      }
    }
    return this.store.transaction(()=>{
      const recordTasks=peer.host==='codex'&&(!context.durable||context.currentTask)||
        peer.host==='agy'&&!!batch.bindingEpoch&&batch.bindingEpoch===this.store.bindings.current(peer.id)?.epoch;
      const receiptIds:string[]|undefined=receipt.turnId&&state==='contextObserved'?[]:undefined;
      const proved=observeBatchClaims(this.store,membershipId,claims,state,receiptEvidence[state],receiptIds,undefined,
        context.approvalRequired?before=>recordRoomClaudeApproval(this.store,batch,before,'inline'):undefined);

      const noticeClaims=peer.host==='agy'&&notices.length?agyNoticeClaims(this.store,membership.id,current.id):undefined;
      const fresh=state==='contextObserved'?notices.filter(id=>!batch.observedNotices?.includes(id)&&
        (!noticeClaims||matchesAgyNotice(batch,id,noticeClaims.get(id)))):[];
      if(fresh.length&&receipt.turnId)this.wakeAdmission.observed(current,receipt.turnId,
        fresh.filter(id=>this.ports.noticeCurrent?.(membership.id,current.id,id,batch.noticeAttempts?.[id],'continue')!==false));
      for(const id of fresh)this.ports.noticeOutcome?.(current,id,'submitted',membership.id,batch.noticeAttempts?.[id]);
      if(fresh.length||sampledHook&&proved){
        if(fresh.length)batch.observedNotices=[...batch.observedNotices??[],...fresh];
        if(sampledHook&&proved)hook!.observed=true;
        this.store.setSetting(key,saved);
      }
      if(proved&&state==='contextObserved')this.ports.contextObserved?.(current,receipt.turnId,recordTasks?receiptIds:undefined,receiptIds);
      return proved||(peer.host==='agy'?fresh.length>0:notices.length>0);
    });
  }

  nativeReady(peer:Peer,endpoint:Endpoint):void{
    const entry=this.direct.get(peer.id);
    if(entry&&sameEndpoint(entry.route.endpoint,endpoint)&&this.current(entry.route,false)){

      if(entry.delivery.nativeReady(peer,endpoint,directScope(entry.route.roomId,entry.route.membershipId)))this.ports.wake();
    }
  }

  nativeContinued(peer:Peer,endpoint:Endpoint,turnId:string,submittedOnly=false):void{
    const entry=this.direct.get(peer.id);
    if(entry&&sameEndpoint(entry.route.endpoint,endpoint)&&this.current(entry.route,false)){
      this.ports.exposeImages?.(peer,endpoint,turnId,entry.delivery.continued(peer,endpoint,turnId,submittedOnly));
    }
  }

  private retryStatus(peer:Peer,membershipId:string,endpoint?:Endpoint){
    const retry=this.store.setting<{membershipId?:string;sessionId?:string;epoch?:string;revision?:string;code:string;nextAt:number}>('roomDeliveryStatus:'+peer.id);
    if(retry&&(!retry.membershipId||retry.membershipId===membershipId)&&(!retry.sessionId||retry.sessionId===peer.sessionId)&&
      retry.epoch===endpoint?.epoch&&retry.revision===endpoint?.deliveryRevision&&retry.nextAt-Date.now()<=10000)return retry;
  }
  private failed(peer:Peer,error:unknown,membershipId:string,endpoint?:Endpoint,messageIds?:string[]):void{
    if(this.detached)return;

    const native=(error as NodeJS.ErrnoException|undefined)?.code;
    const code=error instanceof BridgeError?error.code:
      native&&['ECONNABORTED','ECONNREFUSED','ECONNRESET','EPIPE','ETIMEDOUT'].includes(native)?native:'room_delivery_failed';

    if(code==='room_claim_changed'||code==='room_route_changed')return;
    if(localClaudePrerequisite(error)){
      const current=this.store.getPeer(peer.id);
      if(!current||this.ports.launchHeld?.(current))return;
    }
    this.store.transaction(()=>{
      const current=this.store.getPeer(peer.id);
      if(!current||current.sessionId!==peer.sessionId||current.owner!==peer.owner||
        this.store.cooperationFor(peer.id)?.membershipId!==membershipId)return;
      const active=this.endpoint(current);
      if(endpoint?!active||!sameEndpoint(active,endpoint):active!==undefined)return;
      const key='roomDeliveryStatus:'+peer.id,previous=this.store.setting<{code:string}>(key),
        message=redactDiagnosticText(describeError(error)).slice(0,1200);
      this.store.setSetting(key,{code,message,nextAt:Date.now()+10000,membershipId,sessionId:peer.sessionId,
        epoch:endpoint?.epoch,revision:endpoint?.deliveryRevision,messageIds});
      if(endpoint)this.incidents.failed(current,endpoint,error instanceof BridgeError&&code!=='reply_socket_conflict'?error:new BridgeError(code,message),messageIds);
      if(previous?.code!==code)this.store.event('room.delivery.failed',{peerId:peer.id,code,message});
    });
  }


  detachForHandoff():void{this.detached=this.stopped=true;}
  async stop():Promise<void>{this.stopped=true;await Promise.allSettled([...this.jobs.values(),...Array.from(this.receiptReads.values(),read=>read.work)]);}
  handoffReady(waiting?:Set<string>):boolean{
    if(waiting){
      for(const id of this.jobs.keys())waiting.add('room_delivery:'+id);
      for(const id of this.receiptReads.keys())waiting.add('room_receipt:'+id);
    }
    return this.jobs.size===0&&this.receiptReads.size===0;
  }
}
