import {randomUUID} from 'node:crypto';
import {roomImagesLine} from '../../integration/room-copy.js';
import type {Store} from '../../storage/store.js';
import type {Actor,Endpoint,Message,Peer} from '../../types.js';
import type {RoomDelivery,RoomMessage} from '../../shared/room-model.js';
import {BridgeError,DeliveryError,describeError} from '../../shared/errors.js';
import {CodexDirectDelivery,type CodexClaim,type CodexDeliveryLedger,type RoomInjectionOutput} from '../../hosts/codex/codex-direct.js';
import type {CodexAdapter,CodexContextReceipt} from '../../hosts/codex/adapter.js';
import type {ClaudeAdapter} from '../../hosts/claude/adapter.js';
import type {CodexFunctionOutput,DeliveryMessage,RoomReceiptToken} from '../../hosts/host-contract.js';
import {receivedRoomMessage,roomHeader,roomInboxBatchHeader,roomMemberName} from './presentation.js';
import {shortRoomMessageId} from './message-ids.js';
import {SHORT_MESSAGE_ID_MIN} from '../../shared/message-ids.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {roomNeedsTurn,roomShouldWake} from './wake-policy.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {memberEnabled} from '../member-control.js';
import type {RuntimeNotice} from '../health/contracts.js';

type CodexTransport=Pick<CodexAdapter,'injectionState'|'inject'|'continueInjected'>&Partial<Pick<CodexAdapter,'reconcile'>>;
type BatchCopy={message:RoomMessage;delivery:RoomDelivery;body:string};
type Attempt={id:string;claim:CodexClaim};
interface Route {roomId:string;membershipId:string;peer:Peer;endpoint:Endpoint;pickup?:true}
export interface BatchReceipt {
  id:string;epoch:string;sessionId:string;transport:'codex'|'claude'|'agy';claims:Attempt[];notices?:string[];observedNotices?:string[];
}
export interface RoomBatchTarget {
  membershipId:string;sessionId:string;epoch:string;transport:BatchReceipt['transport'];
}
type NativeRoomReceipt=Pick<CodexContextReceipt,'messageId'|'roomReceipt'>&Partial<Pick<CodexContextReceipt,'turnId'|'itemId'>>;
export interface NativeRoomContext {
  sessionId:string;epoch?:string;durable?:boolean;wholeBatch?:boolean;messageIds?:readonly string[];
  nativeAppend?:true;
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
  allowed(peer:Peer,endpoint:Endpoint,pickup?:true):boolean;
  automaticAllowed?(peer:Peer,endpoint:Endpoint):Promise<boolean>;
  recover(peer:Peer):Promise<void>;
  body(message:RoomMessage):string;
  codexDirectCapable(address:string):boolean;
  codexTransport(endpoint:Endpoint):CodexTransport;

  wakeCodex(peer:Peer,endpoint:Endpoint,guard:(anchor:string)=>boolean,anchors:readonly string[]):Promise<boolean>;
  ownChildrenPending?(peer:Peer):boolean;
  wakeOwnChildren?(peer:Peer,endpoint:Endpoint,guard:()=>boolean):Promise<void>;
  codexWakeBlocked?(peer:Peer):boolean;
  syntheticWakeAllowed?(peer:Peer,endpoint:Endpoint):boolean;
  renderCodex?(peer:Peer,endpoint:Endpoint,text:string,messages:readonly RoomMessage[]):Promise<CodexFunctionOutput|Omit<RoomInjectionOutput,'noticeIds'>>;
  exposeImages?(peer:Peer,endpoint:Endpoint,turnId:string,scopes:readonly string[]):void;

  notices?(peer:Peer,endpoint:Endpoint,draining?:true):readonly RuntimeNotice[];
  prepareNotice?(peer:Peer,id:string,readyBoundary:boolean):RuntimeNotice|undefined;
  noticeOutcome?(peer:Peer,id:string,state:'pending'|'unknown'|'submitted',error?:string):void;
  noticeCanContinue?(peer:Peer,id:string):boolean;
  wake():void;
  contextObserved?(peer:Peer,turnId:string|undefined):void;
  rulesAdopted?(peer:Peer):boolean;
}

const sameEndpoint=(a:Endpoint,b:Endpoint)=>a.epoch===b.epoch&&a.address===b.address&&a.mode===b.mode&&a.runtimeId===b.runtimeId&&
  a.bindingEpoch===b.bindingEpoch&&(a.native?.pid??a.pid)===(b.native?.pid??b.pid)&&(a.native?.procStart??a.procStart)===(b.native?.procStart??b.procStart);
const closeClaim=()=>new DeliveryError('room_claim_changed','房间收件记录已改变，未提交原文。');
const batchKey=(anchor:string)=>'roomBatch:'+anchor;
const matchesOrderedIds=(claims:readonly Attempt[],ids:readonly string[])=>
  ids.length===claims.length&&ids.every((id,index)=>{
    const expected=claims[index]!.id;
    return id===expected||id.length>=SHORT_MESSAGE_ID_MIN&&expected.startsWith(id);
  });

export function saveRoomBatch(store:Store,target:RoomBatchTarget,token:RoomReceiptToken,claims:readonly Attempt[],notices:readonly string[]=[]):void{
  const key=batchKey(token.anchor),saved=store.setting<Record<string,BatchReceipt>>(key)??{};
  saved[target.membershipId]={id:token.id,epoch:target.epoch,sessionId:target.sessionId,transport:target.transport,claims:[...claims],...(notices.length?{notices:[...notices]}:{})};
  store.setSetting(key,saved);
}

export function claimRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  deliveries:readonly RoomDelivery[],
  token:RoomReceiptToken,
  notices:readonly string[]=[],
  guard?:()=>boolean,
):Attempt[]{
  return store.transaction(()=>{
    if(guard&&!guard())throw closeClaim();
    const claims=deliveries.map(delivery=>{
      if(delivery.membershipId!==target.membershipId||!store.rooms.claim(delivery,target.epoch,delivery.attempts))throw closeClaim();
      return{id:delivery.messageId,claim:{attempts:delivery.attempts+1,epoch:target.epoch}};
    });
    saveRoomBatch(store,target,token,claims,notices);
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
):boolean{
  let proved=false;
  for(const {id,claim} of claims){
    const key={messageId:id,membershipId},copy=store.rooms.delivery(key);
    if(!copy||copy.eligibility!=='ready'||copy.attempts!==claim.attempts||copy.epoch!==claim.epoch||copy.state==='accepted')continue;
    if(copy.state===state||store.rooms.transition(key,state,{expected:claim,evidence}))proved=true;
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
const noticeHeader=(notice:RuntimeNotice,token?:RoomReceiptToken)=>'[nxbridge system_notice source='+(notice.source??'runtime_monitor')+' notice_id='+notice.id+
  (token?' room_receipt='+token.id+' room_anchor='+token.anchor:'')+']';


export class RoomRuntime {
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly direct=new Map<string,{route:Route;delivery:CodexDirectDelivery}>();
  private readonly reconciled=new Map<string,Route>();
  private stopped=false;
  private draining=false;

  constructor(private store:Store,private claude:Pick<ClaudeAdapter,'deliver'>,private ports:RoomRuntimePorts){}

  drain(paused:boolean):void{this.draining=paused;}
  private work(peerId:string){return this.draining?[]:this.store.rooms.pendingGroupActivity(peerId);}
  private notices(peer:Peer,endpoint:Endpoint){

    return this.ports.notices?.(peer,endpoint,this.draining?true:undefined)??[];
  }

  poll():void{
    if(this.stopped)return;
    for(const peerId of this.store.activeGroupMembers()){
      const peer=this.store.peer(peerId);
      if(peer.host==='agy'||this.jobs.has(peerId)||!memberEnabled(this.store,peer)||['paused','needsHuman'].includes(peer.state))continue;
      const member=this.store.cooperationFor(peerId);
      if(!member||member.paused||!member.membershipId)continue;
      const pending=this.work(peerId),endpoint=this.store.endpoint(peerId);
      const wakes=pending.some(activity=>roomShouldWake(this.store,activity))||!!endpoint&&this.notices(peer,endpoint).some(notice=>notice.wake);
      const route=this.route(peer),direct=!this.draining&&peer.host==='codex'&&CodexDirectDelivery.pending(this.store,peerId);
      const history=!this.draining&&peer.host==='codex'&&!!route&&!this.reconciledCurrent(route)&&this.store.rooms.unsettledSince(member.membershipId)!==undefined;
      const children=!this.draining&&peer.host==='codex'&&!!route&&this.ports.ownChildrenPending?.(peer);
      if(!wakes&&!direct&&!history&&!children||peer.host==='codex'&&this.ports.codexWakeBlocked?.(peer))continue;
      const retry=this.store.setting<{nextAt:number}>('roomDeliveryStatus:'+peerId);
      if(retry&&retry.nextAt>Date.now())continue;
      const job=Promise.resolve().then(()=>this.deliver(peer,wakes)).catch(error=>this.failed(peer,error)).finally(()=>this.jobs.delete(peerId));
      this.jobs.set(peerId,job);
    }
    for(const [peerId,entry] of this.direct)if(!this.jobs.has(peerId)&&!this.current(entry.route,false))this.direct.delete(peerId);
    for(const [peerId,route] of this.reconciled)if(!this.current(route,false))this.reconciled.delete(peerId);
  }

  private route(peer:Peer,pickup?:true):Route|undefined{
    const current=this.store.getPeer(peer.id),member=this.store.cooperationFor(peer.id),endpoint=this.store.endpoint(peer.id);
    if(!current||!endpoint||member?.kind!=='room'||!member.membershipId||!current.sessionId||current.sessionId!==peer.sessionId||
      current.owner!==peer.owner||current.host==='agy')return;
    const route={roomId:member.id,membershipId:member.membershipId,peer:current,endpoint,pickup};
    if(this.current(route))return route;
  }

  private current(route:Route,admit=true):boolean{
    if(this.stopped)return false;
    const {peer,endpoint,roomId,membershipId}=route,current=this.store.getPeer(peer.id),member=this.store.cooperationFor(peer.id);
    if(!current||member?.kind!=='room'||member.id!==roomId||member.membershipId!==membershipId||
      current.sessionId!==peer.sessionId||current.owner!==peer.owner||!memberEnabled(this.store,current))return false;
    const active=this.store.endpoint(peer.id);
    if(!active||!sameEndpoint(active,endpoint))return false;
    return !admit||!member.paused&&!['paused','needsHuman','offline'].includes(current.state)&&!active.pendingContext&&
      !this.store.bindings.current(peer.id)?.transitioning&&this.ports.allowed(current,active,route.pickup);
  }

  private reconciledCurrent(route:Route):boolean{
    const checked=this.reconciled.get(route.peer.id);
    return !!checked&&checked.membershipId===route.membershipId&&checked.peer.sessionId===route.peer.sessionId&&sameEndpoint(checked.endpoint,route.endpoint);
  }

  private hasPendingWork(peerId:string):boolean{
    return this.work(peerId).some(activity=>roomShouldWake(this.store,activity));
  }

  acceptsWake(peer:Peer):boolean{
    const route=this.route(peer);
    return !!route&&this.wakeAnchors(peer,route.endpoint).length>0;
  }

  private wakeAnchors(peer:Peer,endpoint:Endpoint):string[]{
    if(this.ports.syntheticWakeAllowed?.(peer,endpoint)===false)return[];
    return [
      ...this.work(peer.id).filter(activity=>roomShouldWake(this.store,activity)).map(({message})=>message.id),
      ...this.notices(peer,endpoint).filter(notice=>notice.wake&&!notice.readyOnly).flatMap(notice=>notice.wakeComponentIds??[notice.id]),
    ];
  }
  hasPickup(peer:Peer):boolean{
    const route=this.route(peer,true);
    return !!route&&(this.store.rooms.pendingGroup(peer.id).length>0||
      !!this.ports.notices?.(peer,route.endpoint).some(notice=>!notice.readyOnly));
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
    const guard=()=>this.current(route)&&(!this.draining||!includesWork);
    const signals=this.notices(peer,endpoint);
    if(peer.host==='codex'){
      const transport=this.ports.codexTransport(endpoint);
      const since=this.store.rooms.unsettledSince(membershipId);
      if(since!==undefined&&transport.reconcile&&!this.reconciledCurrent(route)){
        const receipts=await transport.reconcile(peer,endpoint,{since});
        if(!guard())return;
        for(const receipt of receipts)this.observed(peer,receipt,{sessionId:peer.sessionId!,epoch:endpoint.epoch,durable:true});
        this.reconciled.set(peer.id,route);
      }
      const active=this.work(peer.id),mayWake=signals.some(notice=>notice.wake)||active.some(activity=>roomShouldWake(this.store,activity));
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
          canContinue:id=>{
            const message=this.store.rooms.message(id),delivery=this.store.rooms.delivery({messageId:id,membershipId});
            return this.hasPendingWork(peer.id)||!!message&&!!delivery&&roomNeedsTurn(this.store,{message,delivery});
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
    if(!pending.some(activity=>roomShouldWake(this.store,activity))&&!signals.some(notice=>notice.wake))return;

    const copies=this.batch(pending.map(activity=>activity.delivery),true);
    includesWork=copies.length>0;
    const anchor=copies[0],signal=signals.find(notice=>notice.wake)??signals[0];
    if(!anchor&&!signal)return;
    const token={id:randomUUID(),anchor:anchor?.message.id??signal!.id};
    const source=anchor?this.store.peer(anchor.message.senderId):peer;
    const renderClaudeBatch=(headerOptions:{shortIds:boolean;omitReplyHint:boolean})=>{
      const ids=headerOptions.shortIds?copies.map(copy=>shortRoomMessageId(this.store,copy.message.roomId,copy.message.id)):copies.map(copy=>copy.message.id);
      const header=roomInboxBatchHeader(roomHeader(this.store,anchor!.message,anchor!.delivery,token,headerOptions),ids);
      const body=copies.map((copy,index)=>(index?roomHeader(this.store,copy.message,copy.delivery,undefined,headerOptions)+'\n':'')+copy.body+
        (copy.message.attachments.length?'\n'+roomImagesLine(copy.message.attachments.map(image=>image.ref)):'')).join('\n\n');
      return{header,body};
    };
    const initialClaude=anchor?renderClaudeBatch({shortIds:false,omitReplyHint:false}):undefined;
    let claims:Attempt[]=[],prepared:RuntimeNotice[]=[];
    const wire:DeliveryMessage=anchor?{...this.message(anchor.message.id,membershipId),body:initialClaude!.body,
      roomHeader:initialClaude!.header}:
      {...this.noticeMessage(route,signal!),roomSystem:true};
    wire.beforeSubmit=async()=>{
      if(this.ports.automaticAllowed&&!await this.ports.automaticAllowed(peer,endpoint)||!guard())return false;

      const accepted=this.store.transaction(()=>{
        const offered=anchor?signals.slice(0,2):[signal!,...signals.filter(value=>value.id!==signal!.id)].slice(0,2);
        const prepared=this.prepareNotices(route,offered.map(value=>value.id),this.store.peer(peer.id).state==='ready');
        if(!anchor&&prepared[0]?.id!==token.anchor||!this.hasPendingWork(peer.id)&&!prepared.some(notice=>notice.wake)){
          this.settleNotices(route,prepared,'pending');return;
        }
        return{claims:this.claimBatch(route,copies,token,'claude',prepared.map(value=>value.id)),prepared};
      });
      if(!accepted)return false;
      prepared=accepted.prepared;claims=accepted.claims;
      if(anchor){
        const livePeer=this.store.peer(peer.id),liveEndpoint=this.store.endpoint(peer.id);
        const rendered=renderClaudeBatch({shortIds:liveEndpoint?.modRevision===MOD_REVISION,omitReplyHint:this.ports.rulesAdopted?.(livePeer)===true});
        wire.roomHeader=rendered.header;
        wire.body=[rendered.body,...prepared.map(value=>noticeHeader(value)+'\n'+value.message)].join('\n\n');
      }else{
        const [first,...rest]=prepared;
        wire.roomHeader=noticeHeader(first!,token);
        wire.body=[first!.message,...rest.map(value=>noticeHeader(value)+'\n'+value.message)].join('\n\n');
      }
      return true;
    };
    if(anchor)wire.senderSnapshot=()=>{
      const fresh=this.store.peer(source.id);
      return this.store.cooperationFor(source.id)?.membershipId===anchor.message.senderMembershipId?fresh:{...fresh,permission:'unknown'};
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

  private noticeMessage(route:Route,notice:RuntimeNotice):DeliveryMessage{
    const now=Date.now(),id=route.peer.id;
    return{id:notice.id,pairId:route.roomId,from:id,to:id,body:'',inReplyTo:null,via:null,callId:notice.id,
      state:'accepted',createdAt:now,updatedAt:now,evidence:null,error:null,attempts:0,notice:true,noticeSource:notice.source};
  }

  private prepareNotices(route:Route,ids:readonly string[],readyBoundary:boolean):RuntimeNotice[]{
    return this.store.transaction(()=>ids.flatMap(id=>{
      const notice=this.ports.prepareNotice?.(route.peer,id,readyBoundary);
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

  private claimBatch(route:Route,copies:readonly BatchCopy[],token:RoomReceiptToken,transport:BatchReceipt['transport'],notices:readonly string[]=[]):Attempt[]{
    return claimRoomBatch(this.store,{membershipId:route.membershipId,sessionId:route.peer.sessionId!,epoch:route.endpoint.epoch,transport},
      copies.map(copy=>copy.delivery),token,notices,()=>this.current(route));
  }

  private saveBatch(route:Route,token:RoomReceiptToken,transport:BatchReceipt['transport'],claims:readonly Attempt[],notices:readonly string[]=[]):void{
    saveRoomBatch(this.store,{membershipId:route.membershipId,sessionId:route.peer.sessionId!,epoch:route.endpoint.epoch,transport},token,claims,notices);
  }

  private settle(route:Route,claims:readonly Attempt[],state:Message['state'],evidence?:string,error?:string):void{
    this.store.transaction(()=>{for(const {id,claim} of claims)
      this.store.rooms.transition({messageId:id,membershipId:route.membershipId},state,{expected:claim,evidence,error});});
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
    const copies=this.batch(this.store.rooms.pendingGroup(peer.id));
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
    if(!batch||batch.id!==token.id||batch.sessionId!==context.sessionId||batch.transport!==peer.host||
      !context.durable&&(batch.epoch!==context.epoch||this.store.endpoint(peer.id)?.epoch!==context.epoch))return false;
    const state=stage??'contextObserved';
    const ids=context.messageIds,whole=context.wholeBatch&&peer.host==='claude'&&receipt.messageId===token.anchor&&
      (batch.claims.length<=1||!!ids&&matchesOrderedIds(batch.claims,ids));
    const claims=whole?batch.claims:batch.claims.filter(claim=>claim.id===receipt.messageId),
      notices=whole?batch.notices??[]:(batch.notices??[]).filter(id=>id===receipt.messageId);
    if(!claims.length&&!notices.length)return false;
    return this.store.transaction(()=>{
      const proved=observeBatchClaims(this.store,membership.membershipId!,claims,state,receiptEvidence[state]);

      const fresh=state==='contextObserved'?notices.filter(id=>!batch.observedNotices?.includes(id)):[];
      for(const id of fresh)this.ports.noticeOutcome?.(current,id,'submitted');
      if(fresh.length){
        batch.observedNotices=[...batch.observedNotices??[],...fresh];
        this.store.setSetting(key,saved);
      }
      if(proved&&state==='contextObserved')this.ports.contextObserved?.(current,receipt.turnId);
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

  async stop():Promise<void>{this.stopped=true;await Promise.allSettled(this.jobs.values());}
  handoffReady():boolean{return this.jobs.size===0;}
}
