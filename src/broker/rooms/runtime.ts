import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import {roomImagesLine} from '../../integration/room-copy.js';
import type {Store} from '../../storage/store.js';
import {ROOM_WAKE_NOTICE} from '../../types.js';
import type {Actor,Endpoint,Message,Peer,PermissionClass} from '../../types.js';
import type {RoomDelivery,RoomMessage} from '../../shared/room-model.js';
import {BridgeError,DeliveryError,RuntimeRecoveryHold,describeError} from '../../shared/errors.js';
import {CodexDirectDelivery,type CodexClaim,type CodexDeliveryLedger,type RoomInjectionOutput} from '../../hosts/codex/codex-direct.js';
import type {CodexAdapter,CodexContextReceipt,ConfirmCodexTailTurn} from '../../hosts/codex/adapter.js';
import type {ClaudeAdapter} from '../../hosts/claude/adapter.js';
import type {CodexFunctionOutput,DeliveryMessage,RoomReceiptToken} from '../../hosts/host-contract.js';
import {receivedRoomMessage,roomHeader,roomInboxBatchHeader,roomMemberName} from './presentation.js';
import {resolveRoomMessageId,shortRoomMessageId} from './message-ids.js';
import {SHORT_MESSAGE_ID_MIN} from '../../shared/message-ids.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {roomNeedsTurn,roomWakeWork,type PassiveWakePolicy} from './wake-policy.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {memberEnabled} from '../member-control.js';
import type {RuntimeNotice} from '../health/contracts.js';
import {catchUpCodexTurnEvidence,readCodexRoomHookEvidence,type SampledRoomHookFrame} from '../../hosts/codex/codex-turn-evidence.js';
import {codexRoomHookFingerprint,codexRoomHookFrame} from '../../shared/codex-room-hook-frame.js';
import {codexRoomHookPointer} from './pending-projection.js';
import type {AgyTranscriptRoot} from '../../hosts/agy/contracts.js';
import {createTranscriptCursor,isAgyTranscriptCursorUnchanged,scanAgyTranscriptBatchesAsync,type AgyTranscriptBatchKind,type AgyTranscriptCursor} from '../../hosts/agy/hook-bundle.js';
import {AGY_PROMPT_BATCH_CUTOFF_KEY} from '../../storage/settings.js';
import {currentMemberEndpoint} from './member-facts.js';
import {currentRoomReplyNotices,isRoomReplyOwed} from './reply-duties.js';
import {assertClaudeSession} from '../../hosts/claude/claude-session.js';
import {canonicalPipe} from '../../hosts/claude/claude-inbox.js';
import {captureClaudeReceiptFloor,claudeReceiptCursor,readClaudeRoomEvidence,type ClaudeReceiptCursor,type ClaudeReceiptFloor,type ClaudeReceiptFrame} from '../../hosts/claude/claude-room-evidence.js';
import {sameDirectory} from '../../shared/files.js';
import {claudePermissionClass} from '../../hosts/claude/claude-inbound.js';

type CodexTransport=Pick<CodexAdapter,'injectionState'|'inject'|'continueInjected'>&Partial<Pick<CodexAdapter,'reconcile'>>;
type BatchCopy={message:RoomMessage;delivery:RoomDelivery;body:string};
type Attempt={id:string;claim:CodexClaim};
interface Route {roomId:string;membershipId:string;peer:Peer;endpoint:Endpoint;pickup?:true}
export interface BatchReceipt {
  id:string;epoch:string;sessionId:string;transport:'codex'|'claude'|'agy';claims:Attempt[];notices?:string[];observedNotices?:string[];
  bindingEpoch?:string;
  claudePickup?:true;
  hook?:CodexHookBatch;
  agyKind?:AgyTranscriptBatchKind;
}
type CodexHookBoundary={turnId:string;toolUseId:string;carrier:'mcp'|'command'};
interface CodexHookBatch extends CodexHookBoundary {fingerprint:string;observed?:true}
interface CodexHookBoundaries {sessionId:string;turnId:string;tools:string[]}
export interface RoomBatchTarget {
  membershipId:string;sessionId:string;epoch:string;transport:BatchReceipt['transport'];bindingEpoch?:string;agyKind?:AgyTranscriptBatchKind;
  claudePickup?:true;
}
type NativeRoomReceipt=Pick<CodexContextReceipt,'messageId'|'roomReceipt'>&Partial<Pick<CodexContextReceipt,'turnId'|'itemId'>>;
export interface NativeRoomContext {
  sessionId:string;epoch?:string;durable?:boolean;wholeBatch?:boolean;strictBatch?:true;messageIds?:readonly string[];

  currentTask?:true;
  nativeAppend?:true;
  hookFrame?:Pick<SampledRoomHookFrame,'fingerprint'|'carrier'|'roomId'>;
  agyKind?:AgyTranscriptBatchKind;
  stage?:'runtimeQueued'|'held'|'refused';
}
export interface RoomReceiveResult {
  messages:ReturnType<typeof receivedRoomMessage>[];
  status:'received';
  room_id:string;
  room_receipt?:RoomReceiptToken;
  notices?:{notice_id:string;message:string;source?:RuntimeNotice['source']}[];
}
export interface RoomRuntimePorts {
  passiveWakePolicy?():PassiveWakePolicy;
  allowed(peer:Peer,endpoint:Endpoint,pickup?:true):boolean;
  automaticAllowed?(peer:Peer,endpoint:Endpoint):Promise<boolean>;
  recover(peer:Peer):Promise<void>;
  body(message:RoomMessage):string;
  codexDirectCapable(address:string):boolean;
  codexTransport(endpoint:Endpoint):CodexTransport;
  codexTranscript?(peer:Peer):string|undefined;
  agyActivePromptIds?(peerId:string):ReadonlySet<string>|undefined;
  agyTranscript?(peer:Peer,membershipId:string):{file:string;root?:AgyTranscriptRoot;activePromptIds?:ReadonlySet<string>}|undefined;
  agyDeliveryObserved?(roomId:string,message:RoomMessage,delivery:RoomDelivery):void;

  wakeCodex(peer:Peer,endpoint:Endpoint,guard:(anchor:string)=>boolean,anchors:readonly string[]):Promise<boolean>;
  ownChildrenPending?(peer:Peer):boolean;
  wakeOwnChildren?(peer:Peer,endpoint:Endpoint,guard:()=>boolean):Promise<void>;
  codexWakeBlocked?(peer:Peer):boolean;
  providerPaused?(peer:Peer):boolean;
  syntheticWakeAllowed?(peer:Peer,endpoint:Endpoint):boolean;
  renderCodex?(peer:Peer,endpoint:Endpoint,text:string,messages:readonly RoomMessage[]):Promise<CodexFunctionOutput|Omit<RoomInjectionOutput,'noticeIds'>>;
  exposeImages?(peer:Peer,endpoint:Endpoint,turnId:string,scopes:readonly string[]):void;

  notices?(peer:Peer,endpoint:Endpoint,draining?:true):readonly RuntimeNotice[];
  prepareNotice?(peer:Peer,id:string,readyBoundary:boolean,visible?:(notice:RuntimeNotice)=>boolean):RuntimeNotice|undefined;
  noticeOutcome?(peer:Peer,id:string,state:'pending'|'unknown'|'submitted',error?:string):void;
  pendingNoticeReceipts?(roomId:string,peerId:string):ReadonlySet<string>;
  noticeCanContinue?(peer:Peer,id:string):boolean;
  wake():void;
  contextObserved?(peer:Peer,turnId:string|undefined,originalIds?:readonly string[]):void;
  rulesAdopted?(peer:Peer):boolean;
}

const sameEndpoint=(a:Endpoint,b:Endpoint)=>a.epoch===b.epoch&&a.address===b.address&&a.mode===b.mode&&a.runtimeId===b.runtimeId&&
  a.bindingEpoch===b.bindingEpoch&&(a.native?.pid??a.pid)===(b.native?.pid??b.pid)&&(a.native?.procStart??a.procStart)===(b.native?.procStart??b.procStart);
const closeClaim=()=>new DeliveryError('room_claim_changed','房间收件记录已改变，未提交原文。');
const batchKey=(anchor:string)=>'roomBatch:'+anchor;
const receiptIndexKey=(tokenId:string)=>'roomReceipt:'+tokenId;
const claudeFloorKey=(peerId:string)=>'claudeReceiptFloor:'+peerId;
const claudeReceiptScope=(route:Route,binding:{key:string;epoch:string})=>JSON.stringify([route.membershipId,route.peer.sessionId,
  binding.key,binding.epoch,route.endpoint.epoch,route.endpoint.nativeSession?.transcriptPath,route.endpoint.configHome]);
interface SavedClaudeReceiptFloor {scope:string;floor:ClaudeReceiptFloor}
interface RoomReceiptIndex {anchor:string;membershipId:string}
const matchesOrderedIds=(claims:readonly Attempt[],ids:readonly string[])=>
  ids.length===claims.length&&ids.every((id,index)=>{
    const expected=claims[index]!.id;
    return id===expected||id.length>=SHORT_MESSAGE_ID_MIN&&expected.startsWith(id);
  });


export function resolveRoomReceiptByToken(store:Store,tokenId:string,membershipId:string):RoomReceiptToken|undefined{
  const entry=store.setting<RoomReceiptIndex>(receiptIndexKey(tokenId));
  if(!entry||typeof entry.anchor!=='string'||!entry.anchor||entry.membershipId!==membershipId)return;
  return{id:tokenId,anchor:entry.anchor};
}

export function saveRoomBatch(store:Store,target:RoomBatchTarget,token:RoomReceiptToken,claims:readonly Attempt[],notices:readonly string[]=[],hook?:CodexHookBatch):void{
  const key=batchKey(token.anchor),saved=store.setting<Record<string,BatchReceipt>>(key)??{};
  const previousId=saved[target.membershipId]?.id;
  if(previousId&&previousId!==token.id)store.deleteSetting(receiptIndexKey(previousId));
  saved[target.membershipId]={id:token.id,epoch:target.epoch,sessionId:target.sessionId,transport:target.transport,claims:[...claims],
    ...(target.bindingEpoch?{bindingEpoch:target.bindingEpoch}:{}),...(target.claudePickup?{claudePickup:true}:{}),
    ...(target.agyKind&&target.agyKind!=='midturn'?{agyKind:target.agyKind}:{}),...(notices.length?{notices:[...notices]}:{}),...(hook?{hook}:{})};
  store.setSetting(key,saved);
  if(target.transport==='claude')store.setSetting(receiptIndexKey(token.id),{anchor:token.anchor,membershipId:target.membershipId} satisfies RoomReceiptIndex);
}

export function claimRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  deliveries:readonly RoomDelivery[],
  token:RoomReceiptToken,
  notices:readonly string[]=[],
  guard?:()=>boolean,
  hook?:CodexHookBatch,
):Attempt[]{
  return store.transaction(()=>{
    if(guard&&!guard())throw closeClaim();
    const claims=deliveries.map(delivery=>{
      if(delivery.membershipId!==target.membershipId||!store.rooms.claim(delivery,target.epoch,delivery.attempts))throw closeClaim();
      return{id:delivery.messageId,claim:{attempts:delivery.attempts+1,epoch:target.epoch}};
    });
    saveRoomBatch(store,target,token,claims,notices,hook);
    return claims;
  });
}

export function readVerifiedRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  token:RoomReceiptToken,
  options:{durable?:boolean;orderedIds?:readonly string[]}={},
):BatchReceipt|undefined{
  const saved=store.setting<Record<string,BatchReceipt>>(batchKey(token.anchor));
  const batch=saved?.[target.membershipId];
  if(!batch||batch.id!==token.id||batch.sessionId!==target.sessionId||batch.transport!==target.transport)return;
  if(target.transport==='agy'&&target.agyKind&&(batch.agyKind??'midturn')!==target.agyKind)return;
  if(!options.durable&&batch.epoch!==target.epoch)return;
  if(options.orderedIds&&!matchesOrderedIds(batch.claims,options.orderedIds))return;
  return batch;
}

function observeBatchClaims(
  store:Store,
  membershipId:string,
  claims:readonly Attempt[],
  state:Message['state'],
  evidence:string,
  observed?:string[],
):boolean{
  let proved=false;
  for(const {id,claim} of claims){
    const key={messageId:id,membershipId},copy=store.rooms.delivery(key);
    if(!copy||copy.eligibility!=='ready'||copy.attempts!==claim.attempts||copy.epoch!==claim.epoch||copy.state==='accepted')continue;
    if(copy.state===state||store.rooms.transition(key,state,{expected:claim,evidence})){
      proved=true;observed?.push(id);
    }
  }
  return proved;
}

export function observeRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  token:RoomReceiptToken,
  orderedIds:readonly string[],
  evidence:string,
):boolean{
  const batch=readVerifiedRoomBatch(store,target,token,{orderedIds});
  if(!batch)return false;
  return store.transaction(()=>observeBatchClaims(store,target.membershipId,batch.claims,'contextObserved',evidence));
}

export function failRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  token:RoomReceiptToken,
  errorCode:string,
):RoomDelivery[]|undefined{
  const batch=readVerifiedRoomBatch(store,target,token);
  if(!batch)return;
  return store.transaction(()=>{
    const failed:RoomDelivery[]=[];
    for(const {id,claim} of batch.claims){
      const key={messageId:id,membershipId:target.membershipId},copy=store.rooms.delivery(key);
      if(copy?.state!=='sending'&&copy?.state!=='runtimeQueued')continue;
      const saved=store.rooms.transition(key,'unknown',{expected:claim,error:errorCode});
      if(saved)failed.push(saved);
    }
    return failed;
  });
}
const directScope=(roomId:string,membershipId:string)=>roomId+':'+membershipId;
const receiptEvidence={
  runtimeQueued:'原生宿主确认收到房间原文，等待进入会话。',
  held:'原生宿主暂缓接收房间原文，等待放行。',
  refused:'原生宿主拒收房间原文。',
  contextObserved:'原生宿主确认房间原文进入同一会话。',
};
const noticeHeader=(notice:Pick<RuntimeNotice,'id'|'source'>,token?:RoomReceiptToken)=>'[nxbridge system_notice source='+(notice.source??'runtime_monitor')+' notice_id='+notice.id+
  (token?' room_receipt='+token.id+' room_anchor='+token.anchor:'')+']';


function claudeNoticeAdmission(store:Store,peer:Peer):{unattested?:true;permission?:Exclude<PermissionClass,'unknown'>}{
  const endpoint=currentMemberEndpoint(store,peer);
  if(endpoint?.mode!=='claude-inbox'||!endpoint.modVersion&&!endpoint.modRevision)return{};
  const binding=store.bindings.current(peer.id),inbound=endpoint.nativeInbound,observation=endpoint.nativePermission;
  if(!binding?.active||binding.activatedAt===undefined||!endpoint.configHome||!sameDirectory(endpoint.configHome,binding.configHome))return{};
  const start=Math.max(binding.activatedAt,binding.contextEndAt??0),now=Date.now();
  const current=(observedAt:number|undefined)=>observedAt!==undefined&&observedAt>=start&&observedAt<=now;
  if(!inbound||!current(inbound.observedAt)||!['accept','default'].includes(inbound.policy))return{};
  const policy=inbound.policy,kind=claudePermissionClass(observation?.mode);
  const permission=kind!=='unknown'&&observation?.permission===kind&&current(observation.modeObservedAt)?kind:undefined;
  return{...(policy==='accept'||permission==='prompting'?{unattested:true}:{}),permission};
}


export class RoomRuntime {
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly direct=new Map<string,{route:Route;delivery:CodexDirectDelivery}>();
  private stopped=false;
  private draining=false;
  private readonly receiptReads=new Map<string,Promise<boolean>>();
  private readonly claudeCursors=new Map<string,{scope:string;cursor:ClaudeReceiptCursor;proofs:ClaudeReceiptFrame[]}>();
  private readonly agyCursors=new Map<string,{cursor:AgyTranscriptCursor;lastStateKey?:string;noCandidates?:boolean;missingPaths?:string[]}>();

  constructor(private store:Store,private claude:Pick<ClaudeAdapter,'deliver'>,private ports:RoomRuntimePorts){}

  drain(paused:boolean):void{this.draining=paused;}
  private work(peerId:string){return this.draining?[]:this.store.rooms.pendingGroupActivity(peerId);}
  private wakeWork(work:ReturnType<RoomRuntime['work']>){return roomWakeWork(this.store,work,this.ports.passiveWakePolicy?.());}
  private notices(peer:Peer,endpoint:Endpoint){

    return this.ports.notices?.(peer,endpoint,this.draining?true:undefined)??[];
  }

  poll():void{
    if(this.stopped)return;
    const members=this.store.activeGroupMembers();
    for(const peerId of members){
      const peer=this.store.peer(peerId);
      if(peer.host==='codex'||peer.host==='agy'||peer.host==='claude')void this.reconcile(peer);
      if(peer.host==='agy'||this.jobs.has(peerId)||!memberEnabled(this.store,peer)||['paused','needsHuman'].includes(peer.state))continue;
      if(this.ports.providerPaused?.(peer))continue;
      const member=this.store.cooperationFor(peerId);
      if(!member||member.paused||!member.membershipId)continue;
      const pending=this.work(peerId),endpoint=this.store.endpoint(peerId);
      const wakes=this.wakeWork(pending).length>0||!!endpoint&&(peer.host==='claude'?
        !!this.claudeNoticeWake(peer,member.id,member.membershipId,this.notices(peer,endpoint)):
        this.notices(peer,endpoint).some(notice=>notice.wake));
      const route=this.route(peer),direct=!this.draining&&peer.host==='codex'&&CodexDirectDelivery.pending(this.store,peerId);
      const children=!this.draining&&peer.host==='codex'&&!!route&&this.ports.ownChildrenPending?.(peer);
      if(!wakes&&!direct&&!children||peer.host==='codex'&&this.ports.codexWakeBlocked?.(peer))continue;
      const retry=this.store.setting<{nextAt:number}>('roomDeliveryStatus:'+peerId);
      if(retry&&retry.nextAt>Date.now())continue;
      const job=Promise.resolve().then(()=>this.deliver(peer,wakes)).catch(error=>this.failed(peer,error)).finally(()=>this.jobs.delete(peerId));
      this.jobs.set(peerId,job);
    }
    for(const peerId of this.claudeCursors.keys())if(!members.includes(peerId))this.claudeCursors.delete(peerId);
    for(const [peerId,entry] of this.direct)if(!this.jobs.has(peerId)&&!this.current(entry.route,false))this.direct.delete(peerId);
  }

  private receiptEndpoint(peerId:string):Endpoint|undefined{
    return this.store.endpoint(peerId)??this.store.endpoints(peerId).filter(endpoint=>endpoint.mode==='app-server'||endpoint.mode==='embedded'||endpoint.daemon).sort((a,b)=>b.seenAt-a.seenAt)[0];
  }

  private route(peer:Peer,pickup?:true,admit=true):Route|undefined{
    const current=this.store.getPeer(peer.id),member=this.store.cooperationFor(peer.id),endpoint=admit?this.store.endpoint(peer.id):this.receiptEndpoint(peer.id);
    if(!current||!endpoint||member?.kind!=='room'||!member.membershipId||!current.sessionId||current.sessionId!==peer.sessionId||
      current.owner!==peer.owner||current.host==='agy')return;
    const route={roomId:member.id,membershipId:member.membershipId,peer:current,endpoint,pickup};
    if(this.current(route,admit))return route;
  }

  private current(route:Route,admit=true):boolean{
    if(this.stopped)return false;
    const {peer,endpoint,roomId,membershipId}=route,current=this.store.getPeer(peer.id),member=this.store.cooperationFor(peer.id);
    if(!current||member?.kind!=='room'||member.id!==roomId||member.membershipId!==membershipId||
      current.sessionId!==peer.sessionId||current.owner!==peer.owner||!memberEnabled(this.store,current))return false;
    const active=admit?this.store.endpoint(peer.id):this.receiptEndpoint(peer.id);
    if(!active||!sameEndpoint(active,endpoint))return false;
    return !admit||!member.paused&&!['paused','needsHuman','offline'].includes(current.state)&&!active.pendingContext&&
      !this.store.bindings.current(peer.id)?.transitioning&&this.ports.allowed(current,active,route.pickup);
  }

  private hasPendingWork(peerId:string):boolean{
    return this.wakeWork(this.work(peerId)).length>0;
  }

  private claudeNoticeWake(peer:Peer,roomId:string,membershipId:string,signals:readonly RuntimeNotice[]){
    if(!signals.some(notice=>notice.wake))return;
    const admission=claudeNoticeAdmission(this.store,peer);
    if(admission.permission){
      const duties=currentRoomReplyNotices(this.store,peer,roomId,membershipId);
      const dutyId=signals.flatMap(notice=>notice.wakeComponentIds??(notice.wake?[notice.id]:[])).find(id=>duties.has(id));
      if(dutyId)return{id:dutyId,duty:true} as const;
    }
    if(admission.unattested)return signals.find(notice=>notice.wake);
  }

  acceptsWake(peer:Peer):boolean{
    const route=this.route(peer);
    return !!route&&this.wakeAnchors(peer,route.endpoint).length>0;
  }

  wakeOriginalIds(peer:Peer):string[]{
    return this.route(peer)?this.wakeWork(this.work(peer.id)).map(({message})=>message.id):[];
  }

  private wakeAnchors(peer:Peer,endpoint:Endpoint):string[]{
    if(this.ports.providerPaused?.(peer)||this.ports.syntheticWakeAllowed?.(peer,endpoint)===false)return[];
    return [
      ...this.wakeWork(this.work(peer.id)).map(({message})=>message.id),
      ...this.notices(peer,endpoint).filter(notice=>notice.wake&&!notice.readyOnly).flatMap(notice=>notice.wakeComponentIds??[notice.id]),
    ];
  }
  hasPickup(peer:Peer):boolean{
    const route=this.route(peer,true);
    return !!route&&(this.store.rooms.pendingGroup(peer.id).length>0||
      !!this.ports.notices?.(peer,route.endpoint).some(notice=>!notice.readyOnly));
  }

  passiveClaudeNoticeWaiting(peer:Peer):boolean{
    if(peer.host!=='claude')return false;
    const route=this.route(peer,true);
    if(!route)return false;
    const notices=this.notices(route.peer,route.endpoint).filter(notice=>!notice.readyOnly);
    return notices.some(notice=>notice.wake)&&!this.claudeNoticeWake(route.peer,route.roomId,route.membershipId,notices);
  }

  private async deliver(initial:Peer,wakes:boolean):Promise<void>{
    let route=this.route(initial);
    if(!this.draining&&(!this.store.endpoint(initial.id)||initial.state==='offline')&&wakes&&initial.owner==='nxbridge'){
      await this.ports.recover(initial);
      route=this.route(initial);
    }
    if(!route)return;
    const {peer,endpoint,roomId,membershipId}=route;
    if(this.ports.automaticAllowed&&!await this.ports.automaticAllowed(peer,endpoint))return;
    let includesWork=false;
    const guard=()=>this.current(route)&&!this.ports.providerPaused?.(this.store.peer(route.peer.id))&&(!this.draining||!includesWork);
    const signals=this.notices(peer,endpoint);
    if(peer.host==='codex'){
      const transport=this.ports.codexTransport(endpoint);
      await this.reconcileCodex(peer);
      if(!guard())return;
      const active=this.work(peer.id),mayWake=signals.some(notice=>notice.wake)||this.wakeWork(active).length>0;
      const wakeChildren=()=>!this.draining&&this.ports.wakeOwnChildren?.(peer,endpoint,()=>guard()&&!this.draining&&!this.acceptsWake(peer));
      if(endpoint.mode!=='app-server'||!this.ports.codexDirectCapable(endpoint.address)){
        const anchors=mayWake?this.wakeAnchors(peer,endpoint):[];
        const inbox=anchors.length?await this.ports.wakeCodex(peer,endpoint,anchor=>guard()&&this.wakeAnchors(peer,endpoint).includes(anchor),anchors):false;

        if(inbox===false&&!this.draining&&!CodexDirectDelivery.pending(this.store,peer.id))await this.ports.wakeOwnChildren?.(peer,endpoint,()=>guard()&&!this.draining);
        return;
      }

      if(!mayWake&&!CodexDirectDelivery.pending(this.store,peer.id)){await wakeChildren();return;}
      let direct=this.direct.get(peer.id);
      if(!direct||!sameEndpoint(direct.route.endpoint,endpoint)||direct.route.membershipId!==membershipId){
        const ledger:CodexDeliveryLedger={
          scope:()=>directScope(roomId,membershipId),
          message:id=>this.message(id,membershipId),
          claim:(id)=>{
            const claimed=this.store.rooms.delivery({messageId:id,membershipId});
            if(!claimed||!guard()||!this.store.rooms.claim(claimed,endpoint.epoch,claimed.attempts))return false;
            return{attempts:claimed.attempts+1,epoch:endpoint.epoch,previous:{epoch:claimed.epoch,updatedAt:claimed.updatedAt}};
          },
          transition:(id,state,evidence,error,expected)=>expected&&this.store.rooms.transition({messageId:id,membershipId},state,{expected,evidence,error}),
          cancelClaim:(id,expected)=>expected.previous&&this.store.rooms.cancelClaim({messageId:id,membershipId},expected,expected.previous),
          canContinue:({id,expected,roomReceipt},phase)=>{
            const pending=this.work(peer.id);
            if(this.wakeWork(pending).length)return true;
            const message=this.store.rooms.message(id),delivery=this.store.rooms.delivery({messageId:id,membershipId});
            if(!message||!delivery)return false;
            const saved=roomReceipt&&expected?.epoch===endpoint.epoch&&
              this.store.setting<Record<string,BatchReceipt>>(batchKey(roomReceipt.anchor))?.[membershipId];
            const batch=saved&&roomReceipt&&expected&&saved.id===roomReceipt.id&&saved.transport==='codex'&&saved.epoch===endpoint.epoch&&
              saved.sessionId===peer.sessionId&&delivery.attempts===expected.attempts&&delivery.epoch===expected.epoch&&
              saved.claims.some(entry=>entry.id===id&&entry.claim.attempts===expected.attempts&&entry.claim.epoch===expected.epoch)
              ?{epoch:saved.epoch,claims:saved.claims.filter(({claim})=>claim.epoch===saved.epoch)
                .map(({id,claim})=>({id,attempts:claim.attempts})),injecting:phase==='inject'}:undefined;
            return roomNeedsTurn(this.store,{message,delivery},pending,this.ports.passiveWakePolicy?.(),batch);
          },
          batch:(receipt,claims,notices)=>this.saveBatch(route,receipt,'codex',claims,notices),
        };
        direct={route,delivery:new CodexDirectDelivery(this.store,transport,ledger,true)};
        this.direct.set(peer.id,direct);
      }
      const copies=mayWake?this.batch(active.map(activity=>activity.delivery)):[];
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
          const text=JSON.stringify(this.packet(roomId,selected,receipt,prepared)),messages=selected.map(copy=>copy.message);
          const output=this.ports.renderCodex?await this.ports.renderCodex(peer,endpoint,text,messages):text;
          const rendered=typeof output==='object'&&'wire'in output?output:{wire:output};
          return{...rendered,noticeIds:prepared.map(notice=>notice.id)};
        }catch(error){this.settleNotices(route,prepared,'pending');throw error;}
      },guard,receipt=>this.observed(peer,receipt,{sessionId:peer.sessionId!,epoch:endpoint.epoch,durable:true}),
      id=>this.ports.noticeCanContinue?.(peer,id)??false,
      (turnId,scopes)=>this.ports.exposeImages?.(peer,endpoint,turnId,scopes),id=>{if(this.current(route,false))this.ports.noticeOutcome?.(peer,id,'pending');});
      return;
    }
    if(peer.host!=='claude'||!guard())return;
    const pending=this.work(peer.id);
    const wakesForOriginal=this.wakeWork(pending).length>0;
    const noticeWake=wakesForOriginal?undefined:this.claudeNoticeWake(peer,roomId,membershipId,signals);
    if(!wakesForOriginal&&!noticeWake)return;

    const dutyId=noticeWake&&'duty'in noticeWake?noticeWake.id:undefined;
    const copies=dutyId?[]:this.batch(pending.map(activity=>activity.delivery),true);
    includesWork=copies.length>0;
    const anchor=copies[0];
    const signal=noticeWake??signals.find(notice=>notice.wake)??signals[0];
    if(!anchor&&!signal)return;
    const token={id:randomUUID(),anchor:anchor?.message.id??signal!.id};
    const source=anchor?this.store.peer(anchor.message.senderId):{...peer,permission:'unknown' as const};
    const renderClaudeBatch=(headerOptions:{shortIds:boolean;omitReplyHint:boolean;inlineReceipt:boolean})=>{
      const ids=headerOptions.shortIds?copies.map(copy=>shortRoomMessageId(this.store,copy.message.roomId,copy.message.id)):copies.map(copy=>copy.message.id);
      const header=roomInboxBatchHeader(roomHeader(this.store,anchor!.message,anchor!.delivery,headerOptions.inlineReceipt?token:undefined,headerOptions),ids);
      const body=copies.map((copy,index)=>(index?roomHeader(this.store,copy.message,copy.delivery,undefined,headerOptions)+'\n':'')+copy.body+
        (copy.message.attachments.length?'\n'+roomImagesLine(copy.message.attachments.map(image=>image.ref)):'')).join('\n\n');
      return{header,body};
    };
    const initialClaude=anchor?renderClaudeBatch({shortIds:false,omitReplyHint:false,inlineReceipt:true}):undefined;
    let claims:Attempt[]=[],prepared:RuntimeNotice[]=[];
    let selfPermission:PermissionClass='unknown';
    const wire:DeliveryMessage=anchor?{...this.message(anchor.message.id,membershipId),body:initialClaude!.body,
      roomHeader:initialClaude!.header}:
      {...this.noticeMessage(route,signal!),roomSystem:true};
    wire.beforeSubmit=async()=>{
      if(this.ports.automaticAllowed&&!await this.ports.automaticAllowed(peer,endpoint)||!guard())return false;
      let selfBody:string|undefined;
      if(!anchor){
        const fresh=claudeNoticeAdmission(this.store,peer);
        if(dutyId){
          if(!fresh.permission)return false;
          selfBody=currentRoomReplyNotices(this.store,peer,roomId,membershipId).get(dutyId);
          if(!selfBody)return false;
          selfPermission=fresh.permission;
        }else if(!fresh.unattested)return false;
      }else if(!this.hasPendingWork(peer.id)&&!claudeNoticeAdmission(this.store,peer).unattested){

        return false;
      }
      const transcript=endpoint.nativeSession?.transcriptPath,configHome=endpoint.configHome,sessionId=peer.sessionId!;
      const hasOutstanding=()=>this.store.rooms.unsettledSince(membershipId)!==undefined||!!this.ports.pendingNoticeReceipts?.(roomId,peer.id)?.size;
      const floor=transcript&&configHome&&!hasOutstanding()?await captureClaudeReceiptFloor(transcript,configHome,sessionId):undefined;
      if(!guard())return false;

      const accepted=this.store.transaction(()=>{
        const binding=this.store.bindings.current(peer.id),start=floor&&binding?.active&&!binding.transitioning&&
          binding.sessionId===sessionId&&binding.epoch===endpoint.bindingEpoch&&!hasOutstanding()?claudeReceiptScope(route,binding):undefined;
        const offered=anchor?signals.slice(0,2):dutyId?[signal!]:[signal!,...signals.filter(value=>value.id!==signal!.id)].slice(0,2);
        const prepared=this.prepareNotices(route,offered.map(value=>value.id),this.store.peer(peer.id).state==='ready',
          dutyId?notice=>notice.id===dutyId&&isRoomReplyOwed(notice):undefined);
        if(!anchor&&prepared[0]?.id!==token.anchor||!this.hasPendingWork(peer.id)&&!prepared.some(notice=>notice.wake)){
          this.settleNotices(route,prepared,'pending');return;
        }
        const claims=this.claimBatch(route,copies,token,'claude',prepared.map(value=>value.id));
        if(start&&floor)this.store.setSetting(claudeFloorKey(peer.id),{scope:start,floor} satisfies SavedClaudeReceiptFloor);
        return{claims,prepared};
      });
      if(!accepted)return false;
      prepared=accepted.prepared;claims=accepted.claims;
      const livePeer=this.store.peer(peer.id),liveEndpoint=this.store.endpoint(peer.id);
      const currentMod=liveEndpoint?.modRevision===MOD_REVISION;

      wire.nativeUuid=currentMod?token.id:undefined;
      if(anchor){
        const rendered=renderClaudeBatch({shortIds:currentMod,omitReplyHint:this.ports.rulesAdopted?.(livePeer)===true,inlineReceipt:!currentMod});
        wire.roomHeader=rendered.header;
        wire.body=[rendered.body,...prepared.map(value=>noticeHeader(value)+'\n'+value.message)].join('\n\n');
      }else{
        const [first,...rest]=prepared;
        wire.roomHeader=noticeHeader(dutyId?{id:dutyId}:first!,currentMod?undefined:token);
        wire.body=selfBody??[first!.message,...rest.map(value=>noticeHeader(value)+'\n'+value.message)].join('\n\n');
      }
      return true;
    };
    if(anchor)wire.senderSnapshot=()=>{
      const fresh=this.store.peer(source.id);
      return this.store.cooperationFor(source.id)?.membershipId===anchor.message.senderMembershipId?fresh:{...fresh,permission:'unknown'};
    };
    else wire.senderSnapshot=()=>{
      const fresh=claudeNoticeAdmission(this.store,peer);
      if(!guard()||(dutyId?fresh.permission!==selfPermission:!fresh.unattested))throw closeClaim();
      if(dutyId){
        if(currentRoomReplyNotices(this.store,peer,roomId,membershipId).get(dutyId)!==wire.body)throw closeClaim();

        const record=assertClaudeSession(endpoint.configHome,peer.sessionId!,{pid:endpoint.pid!,procStart:endpoint.procStart!});
        const address=record.messagingSocketPath;
        if(!address||(process.platform==='win32'?canonicalPipe(address)!==canonicalPipe(endpoint.address):address!==endpoint.address))
          throw new DeliveryError('stale_endpoint','Claude 官方收件地址已改变或无法核验，未提交房间提醒。');
      }
      return{...source,permission:selfPermission};
    };
    try{
      const result=await this.claude.deliver(peer,endpoint,wire,source);
      this.settle(route,claims,result.state==='expired'?'accepted':result.state,result.evidence);
      this.settleNotices(route,prepared,result.state==='expired'?'pending':
        result.state==='contextObserved'?'submitted':'unknown');
    }catch(error){
      const knownUnsent=error instanceof DeliveryError&&!error.uncertain;
      this.settle(route,claims,knownUnsent?'accepted':'unknown',undefined,redactDiagnosticText(describeError(error)));
      this.settleNotices(route,prepared,knownUnsent?'pending':'unknown',redactDiagnosticText(describeError(error)));
      throw error;
    }
  }

  private batch(deliveries:readonly RoomDelivery[],oneSender=false):BatchCopy[]{
    const copies:BatchCopy[]=[];let bytes=0;
    for(const delivery of deliveries){
      if(copies.length===16)break;
      const message=this.store.rooms.message(delivery.messageId);
      if(!message)continue;
      if(oneSender&&copies.length&&copies[0]!.message.senderMembershipId!==message.senderMembershipId)break;
      const body=this.ports.body(message),size=Buffer.byteLength(body);
      if(copies.length&&bytes+size>196608)break;
      copies.push({message,delivery,body});bytes+=size;
    }
    return copies;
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
      return notice?[notice]:[];
    }));
  }

  private settleNotices(route:Route,notices:readonly RuntimeNotice[],state:'pending'|'unknown'|'submitted',error?:string):void{
    if(this.current(route,false))this.store.transaction(()=>{for(const notice of notices)this.ports.noticeOutcome?.(route.peer,notice.id,state,error);});
  }

  private packet(roomId:string,copies:readonly BatchCopy[],token?:RoomReceiptToken,notices:readonly RuntimeNotice[]=[]):RoomReceiveResult{
    return{room_id:roomId,status:'received',...(token?{room_receipt:token}:{}),
      ...(notices.length?{notices:notices.map(notice=>({notice_id:notice.id,message:notice.message,source:notice.source}))}:{}),
      messages:copies.map(copy=>receivedRoomMessage(this.store,copy.message,copy.delivery,copy.body,{shortMessageId:false,shortRefs:true}))};
  }

  private claimBatch(route:Route,copies:readonly BatchCopy[],token:RoomReceiptToken,transport:BatchReceipt['transport'],notices:readonly string[]=[],hook?:CodexHookBatch):Attempt[]{
    return claimRoomBatch(this.store,{membershipId:route.membershipId,sessionId:route.peer.sessionId!,epoch:route.endpoint.epoch,transport,bindingEpoch:route.endpoint.bindingEpoch,
      ...(route.pickup&&transport==='claude'?{claudePickup:true}:{})},
      copies.map(copy=>copy.delivery),token,notices,()=>this.current(route),hook);
  }

  private saveBatch(route:Route,token:RoomReceiptToken,transport:BatchReceipt['transport'],claims:readonly Attempt[],notices:readonly string[]=[]):void{
    saveRoomBatch(this.store,{membershipId:route.membershipId,sessionId:route.peer.sessionId!,epoch:route.endpoint.epoch,transport,bindingEpoch:route.endpoint.bindingEpoch},token,claims,notices);
  }

  private settle(route:Route,claims:readonly Attempt[],state:Message['state'],evidence?:string,error?:string):void{
    this.store.transaction(()=>{for(const {id,claim} of claims)
      this.store.rooms.transition({messageId:id,membershipId:route.membershipId},state,{expected:claim,evidence,error});});
  }


  codexHookOriginals(peer:Peer,boundary:CodexHookBoundary,budget:number,current:()=>boolean,inlineEligible=false):string|undefined{
    const route=this.route(peer,true);
    if(peer.host!=='codex'||!route||this.draining||this.ports.providerPaused?.(peer)||!current())return;
    const {roomId,membershipId}=route,sessionId=route.peer.sessionId!,key='roomBatchHookBoundary:'+peer.id;
    const previous=this.store.setting<CodexHookBoundaries>(key);
    const tools=previous?.sessionId===sessionId&&previous.turnId===boundary.turnId?previous.tools:[];

    const minimum=JSON.stringify({message_id:'',from:'',to:[],message:''}).length;
    const page=this.store.rooms.pendingGroupProjection(peer.id,membershipId,inlineEligible?Math.floor(Math.max(0,budget)/minimum)+5:5,'operator-first');
    const pointer=(taken:number,available:number)=>codexRoomHookPointer(this.store,roomId,page,taken,available);
    const notice=()=>this.ports.notices?.(route.peer,route.endpoint).some(value=>!value.readyOnly)&&Buffer.byteLength(ROOM_WAKE_NOTICE)<=budget?
      ROOM_WAKE_NOTICE:undefined;
    if(!inlineEligible||tools.includes(boundary.toolUseId))return pointer(0,budget)??(!page.total?notice():undefined);
    const selected:BatchCopy[]=[];
    const anchor=page.items[0]?.message.id,token=anchor?{id:randomUUID(),anchor}:undefined;
    let frame:string|undefined,output=pointer(0,budget)??(!page.total?notice():undefined);
    for(const item of page.items){
      const message=this.store.rooms.message(item.message.id);

      if(!message||message.attachments.length||!token)break;
      const next={message,delivery:item.delivery,body:this.ports.body(message)};
      const candidate=codexRoomHookFrame(this.packet(roomId,[...selected,next],token));
      const bytes=Buffer.byteLength(candidate);
      if(bytes>budget)break;
      const tail=pointer(selected.length+1,budget-bytes-2);
      if(page.total>selected.length+1&&!tail)break;
      selected.push(next);
      frame=candidate;
      output=tail?candidate+'\n\n'+tail:candidate;
    }
    return this.store.transaction(()=>{
      if(!this.current(route)||!current())return;
      this.store.setSetting(key,{sessionId,turnId:boundary.turnId,tools:[...tools,boundary.toolUseId]} satisfies CodexHookBoundaries);
      if(frame&&token){
        const claims=this.claimBatch(route,selected,token,'codex',[],{...boundary,fingerprint:codexRoomHookFingerprint(frame)});
        this.settle(route,claims,'unknown','PostToolUse 已可能返回原文，等待同轮原生采样。');
      }
      return output;
    });
  }


  reconcile(peer:Peer):Promise<boolean>{
    if(this.stopped||!peer.sessionId||!['codex','agy','claude'].includes(peer.host))return Promise.resolve(false);
    const pending=this.receiptReads.get(peer.id);if(pending)return pending;
    const read=peer.host==='agy'?()=>this.reconcileAgyMember(peer):
      peer.host==='claude'?()=>this.reconcileClaudeMember(peer):()=>this.reconcileCodexMember(peer);
    const work=Promise.resolve().then(read).catch(error=>{this.store.faults.failed('room_receipts:'+peer.id,error);return false;})
      .finally(()=>this.receiptReads.delete(peer.id));
    this.receiptReads.set(peer.id,work);
    return work;
  }

  reconcileCodex(peer:Peer):Promise<boolean>{
    return peer.host==='codex'?this.reconcile(peer):Promise.resolve(false);
  }

  claudePickupReceipt(peer:Peer,endpoint:Endpoint,membershipId:string,token:RoomReceiptToken):boolean{
    const batch=readVerifiedRoomBatch(this.store,{membershipId,sessionId:peer.sessionId!,epoch:endpoint.epoch,transport:'claude'},token);
    return batch?.claudePickup===true&&batch.bindingEpoch===endpoint.bindingEpoch;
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
    if(!slot?.proofs.length&&this.store.rooms.unsettledSince(membershipId)===undefined&&!notices?.size){

      this.claudeCursors.delete(peer.id);return true;
    }
    if(!slot){slot={scope,cursor:claudeReceiptCursor(),proofs:[]};this.claudeCursors.set(peer.id,slot);}
    const current=()=>{
      const active=this.store.endpoint(peer.id),link=this.store.bindings.current(peer.id);
      return this.current(route,false)&&active?.active&&!active.pendingContext&&active.nativeSession?.transcriptPath===transcript&&
        active.configHome===configHome&&link?.active&&!link.transitioning&&link.key===binding.key&&link.epoch===binding.epoch;
    };
    const target={membershipId,sessionId,epoch:endpoint.epoch,transport:'claude' as const};
    const verified=(frame:ClaudeReceiptFrame,pendingNotices:ReadonlySet<string>|undefined)=>{
      const token=resolveRoomReceiptByToken(this.store,frame.token,membershipId);
      if(!token)return;
      const batch=readVerifiedRoomBatch(this.store,target,token);
      if(!batch||batch.bindingEpoch!==binding.epoch)return;
      if(!batch.claims.length)return frame.ids.length===1&&frame.ids[0]===token.anchor&&batch.notices?.[0]===token.anchor&&
        pendingNotices?.has(token.anchor)?token:undefined;
      if(!matchesOrderedIds(batch.claims,frame.ids))return;
      let unsettled=false;
      for(const {id,claim} of batch.claims){
        const copy=this.store.rooms.delivery({messageId:id,membershipId});
        if(!copy||copy.eligibility!=='ready'||copy.attempts!==claim.attempts||copy.epoch!==claim.epoch||
          !['sending','unknown','held','runtimeQueued','responded','contextObserved'].includes(copy.state))return;
        if(['sending','unknown','held','runtimeQueued'].includes(copy.state))unsettled=true;
      }
      if(unsettled||batch.notices?.some(id=>pendingNotices?.has(id)))return token;
    };

    const saved=this.store.setting<SavedClaudeReceiptFloor>(key);
    const floor=saved?.scope===scope?saved.floor:undefined;
    if(!slot.proofs.length)slot.proofs=await readClaudeRoomEvidence(slot.cursor,transcript,configHome,sessionId,frame=>!!verified(frame,notices),floor);
    if(!current()){this.claudeCursors.delete(peer.id);return false;}
    const freshNotices=slot.proofs.length?this.ports.pendingNoticeReceipts?.(roomId,peer.id):undefined;
    while(slot.proofs.length){
      const hit=slot.proofs[0]!;
      const token=verified(hit,freshNotices);
      if(token)this.observed(route.peer,{messageId:token.anchor,roomReceipt:token,itemId:hit.itemId},
        {sessionId,epoch:endpoint.epoch,nativeAppend:true,wholeBatch:true,strictBatch:true,messageIds:hit.ids});
      slot.proofs.shift();
    }
    const next=slot.cursor.floor,latest=this.store.setting<SavedClaudeReceiptFloor>(key);

    if(next&&JSON.stringify(next)!==JSON.stringify(floor)&&JSON.stringify(saved)===JSON.stringify(latest))
      this.store.setSetting(key,{scope,floor:next} satisfies SavedClaudeReceiptFloor);
    if(slot.cursor.recovery!==undefined||slot.cursor.offset<slot.cursor.size){

      setImmediate(()=>{if(this.claudeCursors.get(peer.id)===slot)void this.reconcile(peer);});
    }
    this.store.faults.recovered('room_receipts:'+peer.id);
    return true;
  }

  private async reconcileCodexMember(peer:Peer):Promise<boolean>{
    const route=this.route(peer,undefined,false);
    if(!route)return false;
    const since=this.store.rooms.unsettledSince(route.membershipId);
    if(since===undefined)return true;
    const current=()=>this.current(route,false),transport=this.ports.codexTransport(route.endpoint);

    const results=await Promise.allSettled([
      (async()=>{
        if(!transport.reconcile||route.endpoint.mode!=='app-server'&&!route.endpoint.daemon)return;
        const receipts=await transport.reconcile(route.peer,route.endpoint,{since});
        if(!current())return;
        for(const receipt of receipts)this.observed(route.peer,receipt,{sessionId:peer.sessionId!,epoch:route.endpoint.epoch,durable:true});
      })(),
      this.readCodexHooks(route.peer,current),
    ]);
    for(const result of results)if(result.status==='rejected')throw result.reason;
    this.store.faults.recovered('room_receipts:'+peer.id);
    return current();
  }

  private async reconcileAgyMember(peer:Peer):Promise<boolean>{
    const sessionId=peer.sessionId;
    const member=this.store.cooperationFor(peer.id);
    const currentPeer=this.store.getPeer(peer.id);
    if(!sessionId||!currentPeer||currentPeer.host!=='agy'||currentPeer.sessionId!==sessionId||
      member?.kind!=='room'||!member.membershipId||!memberEnabled(this.store,currentPeer))return false;
    const roomId=member.id,membershipId=member.membershipId;
    const stillCurrent=()=>{
      if(this.stopped)return false;
      const fresh=this.store.getPeer(peer.id),coop=this.store.cooperationFor(peer.id);
      return !!fresh&&fresh.host==='agy'&&fresh.sessionId===sessionId&&memberEnabled(this.store,fresh)&&
        coop?.kind==='room'&&coop.id===roomId&&coop.membershipId===membershipId;
    };
    if(this.store.rooms.unsettledSince(membershipId)===undefined){
      this.store.faults.recovered('room_receipts:'+peer.id);
      return true;
    }
    const unsettled=this.store.rooms.unsettledDeliveries(membershipId);
    if(!unsettled.length){
      this.store.faults.recovered('room_receipts:'+peer.id);
      return stillCurrent();
    }
    const cutoff=this.store.setting<number>(AGY_PROMPT_BATCH_CUTOFF_KEY);
    const cursorKey=membershipId+':'+sessionId;
    const stateKeyFor=(copies:readonly RoomDelivery[],inFlight?:ReadonlySet<string>)=>
      String(cutoff??'')+'#'+copies.map(copy=>`${copy.messageId}:${copy.state}:${copy.attempts}:${copy.epoch??''}:${copy.error??''}:${inFlight?.has(copy.messageId)?'1':'0'}`).join('|');
    const quickActiveIds=this.ports.agyActivePromptIds?.(currentPeer.id);
    const cached=this.agyCursors.get(cursorKey);
    if(cached&&cached.lastStateKey!==undefined){
      const quickKey=stateKeyFor(unsettled,quickActiveIds);
      if(cached.lastStateKey===quickKey&&(cached.noCandidates||isAgyTranscriptCursorUnchanged(cached.cursor,cached.missingPaths))){
        this.store.faults.recovered('room_receipts:'+peer.id);
        return stillCurrent();
      }
    }
    const source=this.ports.agyTranscript?.(currentPeer,membershipId);
    if(!source){
      this.store.faults.recovered('room_receipts:'+peer.id);
      return stillCurrent();
    }
    const activePromptIds=this.ports.agyActivePromptIds?quickActiveIds:source.activePromptIds;
    const stateKey=stateKeyFor(unsettled,activePromptIds);

    const reconcilable=unsettled.filter(copy=>!(copy.state==='sending'&&activePromptIds?.has(copy.messageId)));
    if(!reconcilable.length){
      this.store.faults.recovered('room_receipts:'+peer.id);
      return stillCurrent();
    }
    const unsettledById=new Map(unsettled.map(copy=>[copy.messageId,copy]));
    const reconcilableById=new Map(reconcilable.map(copy=>[copy.messageId,copy]));
    const allBatches=this.store.roomBatches<BatchReceipt>(membershipId,'agy');
    const coveredByAnyBatch=new Set<string>();
    const retainBatchIds=new Set<string>();
    const candidateBatches:{anchor:string;batch:BatchReceipt}[]=[];
    for(const entry of allBatches){
      for(const {id} of entry.batch.claims)coveredByAnyBatch.add(id);
      if(entry.batch.sessionId!==sessionId)continue;
      const matchesUnsettled=entry.batch.claims.some(({id,claim})=>{
        const copy=unsettledById.get(id);
        return !!copy&&copy.attempts===claim.attempts&&copy.epoch===claim.epoch;
      });
      if(!matchesUnsettled)continue;

      retainBatchIds.add(entry.batch.id);
      const matchesReconcilable=entry.batch.claims.some(({id,claim})=>{
        const copy=reconcilableById.get(id);
        return !!copy&&copy.attempts===claim.attempts&&copy.epoch===claim.epoch;
      });
      if(matchesReconcilable)candidateBatches.push(entry);
    }
    const legacyCandidates:{copy:RoomDelivery;message:RoomMessage}[]=[];
    if(cutoff!==undefined){
      for(const copy of reconcilable){
        if(copy.state!=='unknown'||copy.attempts<1||copy.error==='agy_midturn_unconfirmed'||coveredByAnyBatch.has(copy.messageId))continue;
        const message=this.store.rooms.message(copy.messageId);
        if(!message||message.roomId!==roomId||message.createdAt>=cutoff)continue;
        legacyCandidates.push({copy,message});
      }
    }
    for(const key of this.agyCursors.keys())if(key.startsWith(membershipId+':')&&key!==cursorKey)this.agyCursors.delete(key);
    let slot=this.agyCursors.get(cursorKey);
    if(!slot){slot={cursor:createTranscriptCursor()};this.agyCursors.set(cursorKey,slot);}
    if(!candidateBatches.length&&!legacyCandidates.length){
      slot.lastStateKey=stateKey;
      slot.noCandidates=true;
      slot.missingPaths=undefined;
      this.store.faults.recovered('room_receipts:'+peer.id);
      return stillCurrent();
    }
    slot.noCandidates=false;
    const {cursor}=slot;
    cursor.retainBatchIds=retainBatchIds;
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
    await scanAgyTranscriptBatchesAsync(source.file,sessionId,cursor,source.root);
    if(!stillCurrent())return false;
    const freshPeer=this.store.peer(peer.id);
    const freshActivePromptIds=this.ports.agyActivePromptIds
      ?this.ports.agyActivePromptIds(freshPeer.id)
      :this.ports.agyTranscript?.(freshPeer,membershipId)?.activePromptIds;
    const observedNotifications:{message:RoomMessage;delivery:RoomDelivery}[]=[];
    for(const {anchor,batch} of candidateBatches){
      const hit=cursor.batches.get(batch.id);
      const expectedKind=batch.agyKind??'midturn';
      if(!hit||(hit.kind??'midturn')!==expectedKind)continue;
      if(expectedKind==='prompt'&&freshActivePromptIds?.size&&batch.claims.some(({id})=>{
        if(!freshActivePromptIds.has(id))return false;
        return this.store.rooms.delivery({messageId:id,membershipId})?.state==='sending';
      }))continue;
      const beforeStates=new Map(batch.claims.map(({id})=>[id,this.store.rooms.delivery({messageId:id,membershipId})?.state]));
      const proved=this.observed(freshPeer,{messageId:anchor,roomReceipt:{id:batch.id,anchor},itemId:'step:'+hit.stepIndex,turnId:'step:'+hit.stepIndex},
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
    slot.lastStateKey=stateKeyFor(afterUnsettled,freshActivePromptIds);
    slot.missingPaths=cursor.file?undefined:[
      path.join(path.dirname(source.file),'transcript_full.jsonl'),
      source.file,
    ];
    this.store.faults.recovered('room_receipts:'+peer.id);
    return stillCurrent();
  }


  reconcileCodexHooks(peer:Peer):void{
    void this.reconcileCodex(peer);
  }

  private async readCodexHooks(peer:Peer,current:()=>boolean):Promise<void>{
    const sessionId=peer.sessionId;

    const source=this.ports.codexTranscript?.(peer);
    if(!source||!sessionId||!current())return;
    const evidence=await catchUpCodexTurnEvidence(source,sessionId,current);
    if(!evidence.caughtUp||!current())return;
    for(const frame of evidence.roomHooks??[])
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
    const batches=this.store.codexRoomBatches<BatchReceipt>(membershipId).filter(batch=>
      batch.sessionId===sessionId&&batch.transport==='codex'&&batch.hook&&!batch.hook.observed&&batch.claims.some(unknown));
    if(!batches.length)return verified;
    const tokens=new Map(batches.map(batch=>[batch.id,batch.hook!.turnId]));
    const unverified=()=>new RuntimeRecoveryHold('history_read_unverified','旧 hook 原文的完整持久证据尚未核验，原进程和未知消息已保留，不会重发。');
    if(tokens.size!==batches.length||[...tokens.values()].some(turnId=>!turnId))throw unverified();
    const current=()=>{guard();return !this.stopped&&this.store.getPeer(peer.id)?.sessionId===sessionId&&this.store.membershipMatches(peer.id,member);};
    while(current()){
      const evidence=await readCodexRoomHookEvidence(file,sessionId,tokens,current);
      if(!current())break;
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

  otherCodexContextClaims(peer:Peer):Set<string>{
    const member=this.store.cooperationFor(peer.id),ids=new Set<string>();
    if(member?.kind!=='room'||!member.membershipId)return ids;
    for(const batch of this.store.codexRoomBatches<BatchReceipt>(member.membershipId)){
      if(batch.sessionId===peer.sessionId)continue;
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
    if(peer.host==='agy'){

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
    if(previous)return previous;
    const copies=this.ports.providerPaused?.(peer)?[]:this.batch(this.store.rooms.pendingGroup(peer.id));
    return this.store.transaction(()=>{
      const offered=this.ports.notices?.(peer,route.endpoint).filter(notice=>!notice.readyOnly).slice(0,1)??[];
      const notices=this.prepareNotices(route,offered.map(notice=>notice.id),false),anchor=copies[0]?.message.id??notices[0]?.id;
      const token=anchor?{id:randomUUID(),anchor}:undefined,packet=this.packet(route.roomId,copies,token,notices);
      if(token)this.claimBatch(route,copies,token,peer.host==='claude'?'claude':'codex',notices.map(notice=>notice.id));
      this.store.setSetting(key,packet);
      return packet;
    });
  }

  observed(peer:Peer,receipt:NativeRoomReceipt,context:NativeRoomContext):boolean{
    const current=this.store.getPeer(peer.id),membership=this.store.cooperationFor(peer.id),token=receipt.roomReceipt,stage=context.stage;
    const append=peer.host==='claude'&&context.nativeAppend&&!context.durable;
    if(!token||(stage?context.durable:!receipt.itemId||!receipt.turnId&&!append)||!current||current.sessionId!==context.sessionId||!memberEnabled(this.store,current)||
      membership?.kind!=='room'||!membership.membershipId)return false;
    const key=batchKey(token.anchor),saved=this.store.setting<Record<string,BatchReceipt>>(key),batch=saved?.[membership.membershipId];
    const active=!context.durable||context.currentTask?this.store.endpoint(peer.id):undefined;
    if(!batch||batch.id!==token.id||batch.sessionId!==context.sessionId||batch.transport!==peer.host||
      (!context.durable||context.currentTask)&&(batch.epoch!==context.epoch||active?.epoch!==context.epoch))return false;
    if(peer.host==='codex'&&(!context.durable||context.currentTask)&&batch.bindingEpoch!==active?.bindingEpoch)return false;
    if(peer.host==='agy'&&context.agyKind&&(batch.agyKind??'midturn')!==context.agyKind)return false;
    const state=stage??'contextObserved';
    const ids=context.messageIds,hook=batch.hook,frame=context.hookFrame;

    const sampledHook=!!(hook&&(!hook.observed||context.currentTask)&&frame&&context.durable&&!stage&&receipt.messageId===token.anchor&&
      batch.transport==='codex'&&frame.roomId===membership.id&&frame.carrier===hook.carrier&&
      frame.fingerprint===hook.fingerprint&&receipt.turnId===hook.turnId&&ids?.length===batch.claims.length&&
      batch.claims.every((claim,index)=>claim.id===ids[index]));
    if((hook||frame)&&!sampledHook)return false;
    if(context.strictBatch){
      const exactBatch=batch.claims.length>0
        ?(!!ids&&matchesOrderedIds(batch.claims,ids))
        :(!!ids&&ids.length===1&&ids[0]===token.anchor&&batch.notices?.[0]===token.anchor);
      if(!exactBatch||receipt.messageId!==token.anchor)return false;
    }
    const whole=sampledHook||(context.wholeBatch&&(peer.host==='claude'||peer.host==='agy')&&receipt.messageId===token.anchor&&
      (context.strictBatch||batch.claims.length<=1||!!ids&&matchesOrderedIds(batch.claims,ids)));
    const claims=whole?batch.claims:batch.claims.filter(claim=>claim.id===receipt.messageId),
      notices=whole?batch.notices??[]:(batch.notices??[]).filter(id=>id===receipt.messageId);
    if(!claims.length&&!notices.length)return false;
    return this.store.transaction(()=>{
      const originalIds:string[]|undefined=(!context.durable||context.currentTask)&&peer.host==='codex'&&receipt.turnId&&state==='contextObserved'?[]:undefined;
      const proved=observeBatchClaims(this.store,membership.membershipId!,claims,state,receiptEvidence[state],originalIds);

      const fresh=state==='contextObserved'?notices.filter(id=>!batch.observedNotices?.includes(id)):[];
      for(const id of fresh)this.ports.noticeOutcome?.(current,id,'submitted');
      if(fresh.length||sampledHook&&proved){
        if(fresh.length)batch.observedNotices=[...batch.observedNotices??[],...fresh];
        if(sampledHook&&proved)hook!.observed=true;
        this.store.setSetting(key,saved);
      }
      if(proved&&state==='contextObserved')this.ports.contextObserved?.(current,receipt.turnId,originalIds);
      return proved||notices.length>0;
    });
  }

  nativeReady(peer:Peer,endpoint:Endpoint):void{
    const entry=this.direct.get(peer.id);
    if(entry&&sameEndpoint(entry.route.endpoint,endpoint)&&this.current(entry.route,false)){
      entry.delivery.nativeReady(peer,endpoint,directScope(entry.route.roomId,entry.route.membershipId));
      this.ports.wake();
    }
  }

  nativeContinued(peer:Peer,endpoint:Endpoint,turnId:string):void{
    const entry=this.direct.get(peer.id);
    if(entry&&sameEndpoint(entry.route.endpoint,endpoint)&&this.current(entry.route,false)){
      this.ports.exposeImages?.(peer,endpoint,turnId,entry.delivery.continued(peer.id,turnId));
    }
  }

  private failed(peer:Peer,error:unknown):void{
    const code=error instanceof BridgeError?error.code:'room_delivery_failed';
    if(code==='room_claim_changed'||code==='room_route_changed')return;
    const key='roomDeliveryStatus:'+peer.id,previous=this.store.setting<{code:string}>(key),
      message=redactDiagnosticText(describeError(error)).slice(0,1200);
    this.store.setSetting(key,{code,message,nextAt:Date.now()+10000});
    if(previous?.code!==code)this.store.event('room.delivery.failed',{peerId:peer.id,code,message});
  }

  async stop():Promise<void>{this.stopped=true;await Promise.allSettled([...this.jobs.values(),...this.receiptReads.values()]);}
  handoffReady():boolean{return this.jobs.size===0&&this.receiptReads.size===0;}
}
