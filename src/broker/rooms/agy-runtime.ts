import {existsSync} from 'node:fs';
import {roomMemberName} from './presentation.js';
import {homedir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {
  AgyHostOps,AgyMemberScope,AgyNativeDecision,AgyNativeRequest,AgyOpenResult,AgyPromptContent,AgyPromptReceipt,
  AgyReadyState,AgyRecoveryBlock,AgyRoute,AgyRuntimeEvents,AgyStdioMcpServer,AgyTurnProgress,
} from '../../hosts/agy/contracts.js';
import {scopeKey} from '../../hosts/agy/runtime-record.js';
import {processAncestors} from '../../process/process.js';
import {BridgeError} from '../../shared/errors.js';
import type {ImageAdmissionRejection} from '../../shared/image-admission.js';
import {IMAGE_LIMITS} from '../../media/contracts.js';
import {runtimeNoticeText,type RuntimeNotice} from '../health/contracts.js';
import type {DeliveryTurnEvidence} from '../health/turn-health.js';
import type {Room,RoomDelivery,RoomMember,RoomMessage} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {RoomPendingActivity} from '../../storage/rooms.js';
import type {Actor,BridgeConfig,Endpoint,Peer,PeerState} from '../../types.js';
import {memberEnabled} from '../member-control.js';
import {hostEnabled} from '../../config/host-enabled.js';
import {agyStatusText} from '../../integration/room-copy.js';
import {AgyUserRequests,type AgyNativeUserPort,type AgyUserOrigin} from './agy-user-requests.js';
import type {MemberRuleAdoption,MemberRuleDelivery} from './instructions.js';
import {detachedFormationLaunch,finishFormationActivation,formationActivation,recordFormationFailure,updateFormationActivation,verifyFormationActivationOrigin,
  verifyFormationActivationTarget} from './formation-activation.js';

export type {AgyNativeUserPort,AgyUserOrigin} from './agy-user-requests.js';

export interface AgyRoomOriginal {message:RoomMessage;delivery:RoomDelivery}
export interface AgyRoomRender {content:readonly AgyPromptContent[];count:number;imageScope?:string;rules?:MemberRuleAdoption;contextRecovery?:true}
export interface AgyRoomPorts {
  prepareProfile?(peer:Peer):Promise<boolean>;
  profileHeld?(peer:Peer):boolean;
  registered?(open:AgyOpenResult,peer:Peer):void;
  rulesSubmitting?(route:AgyRoute,rules:MemberRuleAdoption|undefined):MemberRuleDelivery|true|undefined;
  rulesSettled?(route:AgyRoute,rules:MemberRuleDelivery|undefined,observed:boolean):void;
  completed?(route:AgyRoute):void;
  prepareWorkNotice?(peer:Peer,maxBytes:number):RuntimeNotice|undefined;
  workNoticeOutcome?(peer:Peer,id:string,state:'pending'|'submitted'|'unknown'):void;
  shouldWake(original:RoomPendingActivity):boolean;

  render(open:AgyOpenResult,originals:readonly AgyRoomOriginal[],contextRecovery?:true):Promise<AgyRoomRender>;
  imageRejected?(route:AgyRoute,scopes:readonly string[],rejection:ImageAdmissionRejection):void;
  wake():void;
  authorizeOrigin?(message:RoomMessage,actor:Actor):AgyUserOrigin|undefined;
  nativeUser?:AgyNativeUserPort;
  mcpServers?(scope:AgyMemberScope,token:string):readonly AgyStdioMcpServer[];
  deliveryHeld?(message:RoomMessage,delivery:RoomDelivery,code:string,recoveryPossible?:true):void;
  recoveryBlocked?(senderId:string,route:AgyRoute,code:AgyRecoveryBlock):void;
}

interface StoredAgyRoomStatus {
  state:AgyReadyState|'starting'|'disabled';
  code?:string;
  nextAt?:number;
  failures?:number;
  recoveryPossible?:true;
  memberId:string;
  membershipId:string;
}
export interface AgyRoomStatus extends StoredAgyRoomStatus {
  progress?:AgyTurnProgress;
  status_text?:{zh:string;en:string};
}
interface Live {
  opened:AgyOpenResult;
  token:string;
  compacting?:true;
  resetting?:Promise<boolean>;
  recoveryBlock?:{code:AgyRecoveryBlock;notified:boolean};
  active?:{originMessageId:string;origin?:AgyUserOrigin;imageScopes:Set<string>};
  completedAt?:number;
}
interface Member {room:Room;member:RoomMember;peer:Peer;scope:AgyMemberScope}
type DeliveryClaim=RoomDelivery;
const statusKey=(id:string)=>'agyRoomStatus:'+id;
const gate=()=>new BridgeError('agy_room_changed','AGY 房间成员、配置或上下文已改变。');
const claimChanged=()=>new BridgeError('agy_claim_changed','房间投递领取已改变。');
const roomState:Record<AgyRoomStatus['state'],PeerState>={
  starting:'starting',disabled:'offline',offline:'offline',held:'unknown',busy:'busy',waiting_user:'needsHuman',ready:'ready'
};
const codeOf=(error:unknown)=>error instanceof BridgeError?error.code:'agy_unavailable';
const permanentHold=new Set(['agy_previous_unresolved','agy_open_conflict','agy_session_unverified',
  'agy_protocol_version','agy_resume_unsupported']);
const sameRoute=(a:AgyRoute,b:AgyRoute)=>scopeKey(a)===scopeKey(b)&&a.generation===b.generation&&a.sessionId===b.sessionId;
const MAX_BATCH=16;

export function agyExecutable(config:BridgeConfig):string{
  const configured=config.agyBinary,filename=process.platform==='win32'?'agy.exe':'agy';
  const installed=process.platform==='win32'?
    path.join(process.env.LOCALAPPDATA??path.join(homedir(),'AppData','Local'),'agy','bin',filename):
    path.join(homedir(),'.local','bin',filename);
  if(configured){
    if(path.isAbsolute(configured)&&existsSync(configured))return configured;
    throw new BridgeError('agy_unavailable','未找到当前配置的 AGY 原生程序。');
  }
  const found=[...((process.env.PATH??'').split(path.delimiter).filter(directory=>path.isAbsolute(directory)).map(directory=>path.join(directory,filename))),installed].find(existsSync);
  if(!found)throw new BridgeError('agy_unavailable','未找到当前系统用户安装的 AGY 原生程序。');
  return found;
}





export class AgyRoomRuntime {
  private readonly live=new Map<string,Live>();
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly openings=new Map<string,AbortController>();
  private readonly closes=new Map<string,Promise<boolean>>();
  private readonly userRequests:AgyUserRequests;
  private stopping=false;
  private draining=false;
  readonly events:AgyRuntimeEvents;

  constructor(private readonly store:Store,private readonly config:BridgeConfig,private readonly adapter:AgyHostOps,
    private readonly ports:AgyRoomPorts){
    this.userRequests=new AgyUserRequests(store,ports.nativeUser,config.questionTimeoutMs??600000,
      route=>!!this.current(route),route=>!!this.current(route,true),(...args)=>this.answerNative(...args),
      route=>{const current=this.current(route);if(current)this.setStatus(current,'waiting_user',{code:'agy_native_user_unavailable'});});
    this.events={
      stateChanged:(route,state)=>this.nativeState(route,state),
      nativeRequest:request=>this.nativeRequest(request),
      nativeRequestClosed:(route,key)=>this.userRequests.close(route,key),
      diagnostic:()=>this.store.event('agy.native.diagnostic',{}),
    };
  }

  rememberOrigin(message:RoomMessage,actor:Actor):void{
    this.userRequests.remember(message,actor,this.ports.authorizeOrigin?.(message,actor));
  }

  userOrigin(peerId:string):AgyUserOrigin|undefined{
    const room=this.store.cooperationFor(peerId),entry=room&&this.live.get(room.id);
    const route=entry?.opened.route;
    if(route?.memberId===peerId&&this.current(route))return entry?.active?.origin;
  }

  handoffReady():boolean{
    return !this.jobs.size&&!this.closes.size&&[...this.live.values()].every(entry=>entry.opened.state==='ready'||entry.opened.state==='offline');
  }

  drain(paused:boolean):void{this.draining=paused;if(!paused)this.ports.wake();}


  async mcpIdentity(token:string,bridgePid:number,bridgeProcStart:string){
    const live=[...this.live.values()].find(value=>value.token===token);
    if(!live||live.compacting)throw gate();
    const route=live.opened.route,member=this.current(route);
    if(!member)throw gate();
    const owned=this.adapter.ownedProcess(route);
    if(!owned)throw gate();
    const chain=await processAncestors(bridgePid,24);
    if(chain[0]?.startedAt!==bridgeProcStart||!chain.slice(1).some(value=>value.pid===owned.pid&&value.startedAt===owned.startedAt))
      throw new BridgeError('agy_mcp_unverified','AGY 工具窗口不属于已核验的原生房间进程。');
    const current=this.current(route);
    if(!current||live.compacting)throw gate();
    return{peer:current.peer,actor:{host:'agy',memberId:current.peer.id,sessionId:route.sessionId,callId:randomUUID()} satisfies Actor,
      route,capabilities:live.opened.capabilities};
  }

  status(roomId:string):AgyRoomStatus|undefined{
    const member=this.store.rooms.members(roomId).find(entry=>this.store.getPeer(entry.peerId)?.host==='agy');
    if(!member)return;
    const scope={roomId,memberId:member.peerId,membershipId:member.id};
    const status=this.store.setting<StoredAgyRoomStatus>(statusKey(member.peerId));
    const current:StoredAgyRoomStatus=status?.membershipId===scope.membershipId?status:{state:hostEnabled(this.config,'agy')?'offline':'disabled',memberId:scope.memberId,membershipId:scope.membershipId};
    const route=this.live.get(roomId)?.opened.route;
    const progress=current.state==='busy'&&route&&scopeKey(route)===scopeKey(scope)&&this.current(route,true)
      ?this.adapter.turnProgress(route):undefined;
    const status_text=agyStatusText({...current,progress,now:Date.now(),member:roomMemberName(this.store.peer(member.peerId))});
    return{...current,...(progress?{progress}:{}),...(status_text?{status_text}:{})};
  }

  deliveryTurn(peer:Peer,endpoint:Endpoint):DeliveryTurnEvidence|undefined{
    const member=this.store.cooperationFor(peer.id),entry=member&&this.live.get(member.id);
    if(!entry)return;
    const route=entry.opened.route;
    if(route.memberId!==peer.id||!this.current(route))return;
    if(!endpoint?.active||endpoint.mode!=='agy-acp'||endpoint.runtimeId!==route.generation||endpoint.epoch!==route.generation)return;

    const progress=this.adapter.turnProgress(route);
    if(progress)return{kind:progress.kind==='submitted'?'starting':'working',at:progress.at};
    if(entry.completedAt!==undefined)return{kind:'completed',at:entry.completedAt};
  }

  private setStatus(member:Member,state:AgyRoomStatus['state'],extra:Pick<AgyRoomStatus,'code'|'nextAt'|'failures'|'recoveryPossible'>={}):void{
    const value:StoredAgyRoomStatus={state,memberId:member.peer.id,membershipId:member.member.id,...extra};
    const previous=this.store.setting<StoredAgyRoomStatus>(statusKey(member.peer.id));
    if(previous?.state===value.state&&previous.code===value.code&&previous.nextAt===value.nextAt&&previous.failures===value.failures&&
      previous.membershipId===value.membershipId&&previous.recoveryPossible===value.recoveryPossible)return;
    this.store.transaction(()=>{
      this.store.setSetting(statusKey(member.peer.id),value);
      const prior=this.store.getPeer(member.peer.id);
      if(prior&&prior.state!==roomState[state])this.store.updatePeer(member.peer.id,{state:roomState[state]});
      if(value.code!==previous?.code&&value.code)this.store.event('agy.room.status',{roomId:member.room.id,...value},
        this.store.rooms.members(member.room.id).map(current=>current.peerId));
    });
  }

  private find(scope:AgyMemberScope):Member|undefined{
    const peer=this.store.getPeer(scope.memberId),room=this.store.rooms.room(scope.roomId);
    if(!peer||peer.host!=='agy'||peer.owner!=='nxbridge'||room?.kind!=='room'||room.archived)return;
    const member=this.store.rooms.membership(room.id,peer.id);
    if(member?.id===scope.membershipId)return{room,member,peer,scope};
  }

  private enabled(member:Member):boolean{
    return !this.stopping&&hostEnabled(this.config,'agy')&&memberEnabled(this.store,member.peer);
  }

  private requireWork(scope:AgyMemberScope):Member{
    const member=this.find(scope);
    if(this.draining||!member||member.room.paused||!this.enabled(member))throw gate();
    return member;
  }

  private current(route:AgyRoute,allowPaused=false):Member|undefined{
    const live=this.live.get(route.roomId),member=this.find(route);
    if(live&&sameRoute(live.opened.route,route)&&member&&this.enabled(member)&&(allowPaused||!member.room.paused)&&member.peer.sessionId===route.sessionId)return member;
  }


  poll():void{
    if(this.stopping)return;
    this.userRequests.sweep();
    for(const [roomId,entry] of this.live){
      const member=this.find(entry.opened.route);
      if(!member||!this.enabled(member))this.close(roomId,entry);
    }
    if(this.draining)return;
    for(const room of this.store.rooms.activeGroups()){
      const member=this.store.rooms.members(room.id).find(candidate=>{
        const peer=this.store.getPeer(candidate.peerId);
        return peer?.host==='agy'&&peer.owner==='nxbridge';
      });
      if(!member)continue;
      const scope={roomId:room.id,memberId:member.peerId,membershipId:member.id},current=this.find(scope)!;
      if(!this.enabled(current)){this.setStatus(current,'disabled');continue;}
      if(room.paused||this.jobs.has(room.id)||this.closes.has(room.id))continue;
      const entry=this.live.get(room.id),status=this.status(room.id);
      if(status?.state==='disabled')this.setStatus(current,entry?.opened.state??'offline');
      const recovery=entry?.opened.state==='held'?this.adapter.heldRecovery(entry.opened.route)??entry.recoveryBlock?.code:undefined;
      if(entry&&recovery&&recovery!=='available'){
        if(status?.code!==recovery||!entry.recoveryBlock?.notified)this.store.faults.sync('agy_room_recovery:'+room.id,()=>
          this.recordRecoveryBlock(current,entry,recovery));
        continue;
      }
      if(recovery==='available'&&entry?.recoveryBlock?.code==='agy_recovery_active_tools'){
        delete entry.recoveryBlock;
        this.setStatus(current,'held',{code:'agy_stop_unverified',failures:status?.failures,recoveryPossible:true});
      }
      if(entry&&entry.opened.state!=='ready'&&recovery!=='available'||
        status?.nextAt!==undefined&&status.nextAt>Date.now())continue;
      const activation=formationActivation(this.store,current.peer.id);
      if(activation?.state==='blocked'||!activation&&!this.pending(current).some(original=>this.ports.shouldWake(original)))continue;

      const job=Promise.resolve().then(()=>this.run(scope)).catch(error=>{
        const fresh=this.find(scope);
        if(fresh&&this.enabled(fresh)){
          const code=codeOf(error);
          if(activation&&code.startsWith('formation_'))recordFormationFailure(this.store,fresh.peer,activation,error);
          this.failed(fresh,code);
        }
      }).finally(()=>{if(this.jobs.get(room.id)===job)this.jobs.delete(room.id);});
      this.jobs.set(room.id,job);
    }
  }

  private pending(member:Member):RoomPendingActivity[]{
    return this.store.rooms.pendingGroupActivity(member.peer.id).filter(original=>original.delivery.membershipId===member.member.id);
  }

  private failed(member:Member,code:string,state:AgyRoomStatus['state']='offline',recoveryPossible?:true):void{
    if(code==='agy_room_changed'||code==='agy_claim_changed')return;
    const failures=Math.min(6,(this.status(member.room.id)?.failures??0)+1);
    const delay=permanentHold.has(code)?300000:code==='agy_quota'?120000:code==='agy_login_required'||code==='agy_unavailable'?30000:
      Math.min(120000,5000*2**(failures-1));
    this.setStatus(member,state,{code,nextAt:state!=='held'||recoveryPossible?Date.now()+delay:undefined,failures,recoveryPossible});
  }

  private async run(scope:AgyMemberScope):Promise<void>{
    let member=this.requireWork(scope),entry=this.live.get(scope.roomId);
    const activation=formationActivation(this.store,scope.memberId),source=activation?.ownership;
    const authorize=()=>{
      this.requireWork(scope);
      if(activation){
        verifyFormationActivationTarget(this.store,scope.memberId,activation);
        verifyFormationActivationOrigin(this.store,this.config,activation);
      }
    };
    if(entry?.opened.state==='ready'&&!this.pending(member).some(original=>this.ports.shouldWake(original)))return;
    if(entry?.opened.state==='held'){
      const held=entry,route=held.opened.route;
      const recovery=this.adapter.recoverHeld(route,()=>{
        const current=this.current(route);
        if(!current||!this.pending(current).some(original=>this.ports.shouldWake(original)))throw gate();
        this.setStatus(current,'held',{code:'agy_recovery_resetting',failures:this.status(scope.roomId)?.failures});
      });
      held.resetting=recovery;
      try{
        if(!await recovery||this.closes.has(scope.roomId))return;
        entry=undefined;
        const current=this.find(scope);
        if(!current||!this.enabled(current))return;
        this.setStatus(current,'offline');
        if(current.room.paused)return;
      }catch(error){
        const current=this.find(scope);
        if(current&&this.enabled(current)&&codeOf(error)!=='agy_room_changed'){
          if(this.live.get(scope.roomId)===held){
            this.recordRecoveryBlock(current,held,'agy_recovery_close_unverified');
          }else this.failed(current,'agy_disconnected');
        }
        return;
      }finally{delete held.resetting;}
    }
    if(!entry){

      const previous=new Map([...this.store.rooms.members(scope.roomId,true),...this.store.rooms.leftMemberships(scope.memberId)].map(old=>[old.id,old]));
      for(const old of previous.values()){
        if(old.id===scope.membershipId||this.store.getPeer(old.peerId)?.host!=='agy')continue;
        const state=await this.adapter.previousProcessState({roomId:old.roomId,memberId:old.peerId,membershipId:old.id});
        if(state==='alive'||state==='unknown')throw new BridgeError('agy_previous_unresolved','先前的 AGY 房间进程仍待核验。');
      }
      member=this.requireWork(scope);
      if(!activation&&!this.pending(member).some(original=>this.ports.shouldWake(original)))return;
      authorize();
      const token=randomUUID(),abort=new AbortController();
      const sessionId=this.adapter.ownedSession(scope)??source?.sessionId;
      if(!sessionId&&(member.peer.sessionId||detachedFormationLaunch(this.store,scope.memberId)))
        throw new BridgeError('agy_previous_unresolved','未能核实这个成员的原 Gemini 会话，请从组队入口核对原成员。');
      this.setStatus(member,'starting',{failures:this.status(member.room.id)?.failures});
      this.openings.set(scope.roomId,abort);
      let opened:AgyOpenResult;
      try{
        opened=await this.adapter.openOwned({scope,cwd:member.peer.cwd,executable:agyExecutable(this.config),
          intent:sessionId?'resume':'create',expectedSessionId:sessionId??undefined,
          ...(source?{restoreFrom:source}:{}),
          mcpServers:this.ports.mcpServers?.(scope,token),authorize,signal:abort.signal,
          beforeCreate:activation&&(()=>{authorize();updateFormationActivation(this.store,scope.memberId,activation,'submitted');})});
      }finally{this.openings.delete(scope.roomId);}
      entry={opened,token};
      this.live.set(scope.roomId,entry);
      try{
        this.store.transaction(()=>{
          member=this.requireWork(scope);
          if(activation)verifyFormationActivationTarget(this.store,scope.memberId,activation);
          if(scopeKey(opened.route)!==scopeKey(scope)||sessionId&&sessionId!==opened.route.sessionId)throw gate();
          this.store.updatePeer(member.peer.id,{sessionId:opened.route.sessionId,permission:opened.permission,
            ...(activation?{launchFailure:undefined}:{})});
          this.ports.registered?.(opened,this.store.peer(member.peer.id));
          this.setStatus(member,opened.state,opened.state==='held'?{code:'agy_idle_unverified'}:{});
          if(activation)finishFormationActivation(this.store,member.peer.id,activation);
        });
        if(!this.current(opened.route))throw gate();
        this.adapter.activateOwned(opened.route);
      }catch(error){
        await this.close(scope.roomId,entry);
        throw error;
      }
    }
    if(entry.opened.state!=='ready')return;
    if(this.ports.prepareProfile&&!await this.ports.prepareProfile(this.store.peer(member.peer.id)))return;
    const pending=this.pending(member);
    if(!pending.some(original=>this.ports.shouldWake(original)))return;

    const operator=pending.findLastIndex(original=>original.message.intent==='operator');
    const start=operator<0?0:operator,first=pending[start]!,origin=this.userRequests.origin(first.message);
    const batch:AgyRoomOriginal[]=[];
    for(const original of pending.slice(start,start+MAX_BATCH)){
      const next=this.userRequests.origin(original.message);
      if(next?.peerId!==origin?.peerId||next?.sessionId!==origin?.sessionId||next?.endpointEpoch!==origin?.endpointEpoch||
        next?.bindingEpoch!==origin?.bindingEpoch)break;
      const message=this.store.rooms.message(original.message.id);
      if(message)batch.push({message,delivery:original.delivery});
    }
    const route=entry.opened.route;
    const {content,count,imageScope,rules,contextRecovery}=await this.ports.render(entry.opened,batch,this.adapter.contextRecoveryNeeded(route));
    if(!Number.isInteger(count)||count<1||count>batch.length||!content.length)
      throw new BridgeError('agy_render_unavailable','AGY 原文暂无法以当前宿主能力完整投递。');
    const selected=batch.slice(0,count);
    if(this.draining)return;

    const newerOperator=this.pending(member).findLast(original=>original.message.intent==='operator');
    if(newerOperator&&newerOperator.message.order>first.message.order&&!selected.some(original=>original.message.id===newerOperator.message.id)){
      this.ports.wake();return;
    }
    let claims:DeliveryClaim[]=[];
    let rulesDelivery:MemberRuleDelivery|undefined;
    let notice:RuntimeNotice|undefined;
    const prompt=[...content],noticeBudget=IMAGE_LIMITS.textBytes-content.reduce((bytes,block)=>bytes+(block.type==='text'?Buffer.byteLength(block.text):0),0);
    const imageScopes=new Set(imageScope?[imageScope]:[]);
    let observed=false;
    let drainFenced=false;
    entry.active={originMessageId:first.message.id,origin,imageScopes};
    try{
      const result=await this.adapter.sendOwned(route,{
        origin:{messageId:first.message.id,senderMemberId:first.message.senderId,
          senderSessionId:origin?.sessionId??this.store.getPeer(first.message.senderId)?.sessionId??''},
        content:prompt,contextRecovery,
        beforeSubmit:()=>{
          if(this.draining){drainFenced=true;return false;}
          const current=this.current(route);
          if(!current||this.ports.profileHeld?.(current.peer))return false;
          try{
            claims=this.store.transaction(()=>{
              const claimed=selected.map(({delivery})=>{
                if(!this.store.rooms.claim(delivery,route.generation,delivery.attempts))throw claimChanged();
                return {...delivery,attempts:delivery.attempts+1,epoch:route.generation};
              });
              if(this.ports.rulesSubmitting){
                const admission=this.ports.rulesSubmitting(route,rules);
                if(!admission)throw claimChanged();
                if(admission!==true)rulesDelivery=admission;
              }

              if(noticeBudget>0)notice=this.ports.prepareWorkNotice?.(current.peer,noticeBudget);
              if(notice)prompt.unshift({type:'text',text:runtimeNoticeText(notice)});
              return claimed;
            });
            delete entry.completedAt;
            return true;
          }catch(error){if(error instanceof BridgeError&&error.code==='agy_claim_changed')return false;throw error;}
        },
        receipt:receipt=>{
          if(receipt.state==='unknown'&&receipt.imageRejection&&this.current(route))
            this.ports.imageRejected?.(route,[...imageScopes],receipt.imageRejection);
          this.settle(route,claims,receipt,rulesDelivery,notice);
        },
      });
      observed=result.state==='observed'&&result.stopReason!=='refusal'&&result.stopReason!=='cancelled';
    }catch(error){
      if(drainFenced&&codeOf(error)==='agy_submit_fenced')return;

      this.store.transaction(()=>{for(const claim of claims){
        const latest=this.store.rooms.delivery(claim);
        if(latest?.state==='sending'||latest?.state==='runtimeQueued')
          this.store.rooms.transition(claim,'unknown',{expected:claim,error:codeOf(error)});
      }});
      const fresh=this.current(route);
      if(fresh)this.failed(fresh,codeOf(error),entry.opened.state);
    }finally{
      entry.active=undefined;
    }
    if(observed)await this.compactIdle(route);
  }

  private async compactIdle(route:AgyRoute):Promise<void>{
    const entry=this.live.get(route.roomId);
    if(!entry||!sameRoute(entry.opened.route,route))return;
    try{
      const result=await this.adapter.compactIdle(route,()=>{
        const member=this.current(route);
        if(this.draining||!member||this.ports.profileHeld?.(member.peer))return false;
        entry.compacting=true;
        return true;
      });
      if(result)this.store.event('agy.compaction.outcome',{...route,state:result.state==='observed'?'returned':result.state,
        ...('stopReason'in result?{stopReason:result.stopReason}:'code'in result?{code:result.code}:{})});
    }catch(error){this.store.event('agy.compaction.outcome',{...route,code:codeOf(error)});}
    finally{entry.compacting=undefined;}
  }

  private recordRecoveryBlock(member:Member,entry:Live,code:AgyRecoveryBlock):void{
    const route=entry.opened.route;
    const block=this.store.transaction(()=>{
      const actionable=this.pending(member).filter(original=>this.ports.shouldWake(original));
      if(!actionable.length&&code!=='agy_recovery_close_unverified')return;
      this.setStatus(member,'held',{code,failures:this.status(route.roomId)?.failures});
      const notified=entry.recoveryBlock?.notified??false;
      const pending=!notified&&actionable.find(original=>{
        const {senderId,senderMembershipId}=original.message,sender=this.store.getPeer(senderId);
        return sender&&memberEnabled(this.store,sender)&&this.store.rooms.membership(route.roomId,senderId)?.id===senderMembershipId;
      });
      if(pending)this.ports.recoveryBlocked?.(pending.message.senderId,route,code);
      return{code,notified:notified||!!pending};
    });
    if(block)entry.recoveryBlock=block;
  }

  exposeImage(route:AgyRoute,scope:string):void{
    const entry=this.live.get(route.roomId);
    if(entry&&sameRoute(entry.opened.route,route)&&this.current(route))entry.active?.imageScopes.add(scope);
  }

  private settle(route:AgyRoute,claims:readonly DeliveryClaim[],receipt:AgyPromptReceipt,rules?:MemberRuleDelivery,notice?:RuntimeNotice):void{

    if(receipt.state==='submitted')return;
    const safelyRejected=receipt.state==='not_submitted'||receipt.state==='not_processed';
    this.store.transaction(()=>{

      const current=this.current(route);
      if(current){
        if(safelyRejected)this.ports.rulesSettled?.(route,rules,false);
        else if(receipt.state==='observed'&&receipt.stopReason!=='refusal'&&receipt.stopReason!=='cancelled')
          this.ports.rulesSettled?.(route,rules,true);
      }
      const noticePeer=notice&&(current??this.current(route,true))?.peer;
      if(notice&&noticePeer)this.ports.workNoticeOutcome?.(noticePeer,notice.id,safelyRejected?'pending':
        receipt.state==='observed'&&receipt.stopReason!=='refusal'&&receipt.stopReason!=='cancelled'?'submitted':'unknown');
      for(const claim of claims){
        const state=safelyRejected?'accepted':receipt.state==='unknown'?'unknown':
          receipt.stopReason==='refusal'?'refused':receipt.stopReason==='cancelled'?'unknown':'contextObserved';
        const code='code'in receipt?receipt.code:state==='refused'?'agy_refusal':receipt.stopReason==='cancelled'?'agy_cancelled':undefined;
        const saved=this.store.rooms.transition(claim,state,{expected:claim,evidence:receipt.state==='observed'?'AGY ACP '+receipt.stopReason:undefined,
          error:code});
        if(saved&&(state==='refused'||state==='unknown')){
          const message=this.store.rooms.message(claim.messageId);

          if(message)this.ports.deliveryHeld?.(message,saved,code??'agy_unconfirmed',
            receipt.state==='unknown'?receipt.recoveryPossible:undefined);
        }
      }
    });
    if(receipt.state==='observed'&&receipt.stopReason!=='refusal'&&receipt.stopReason!=='cancelled'&&this.current(route)){
      this.live.get(route.roomId)!.completedAt=Date.now();
      this.ports.completed?.(route);
    }
    const current=this.current(route);
    if(current&&(receipt.state==='unknown'||safelyRejected))this.failed(current,receipt.code,
      receipt.state==='unknown'&&!receipt.retryReady?'held':'ready',receipt.state==='unknown'?receipt.recoveryPossible:undefined);
  }

  private nativeState(route:AgyRoute,state:AgyReadyState):void{
    const entry=this.live.get(route.roomId);
    if(!entry||!sameRoute(entry.opened.route,route))return;
    entry.opened={...entry.opened,state};
    const current=this.current(route);
    if(current){
      if(state==='offline'){if(!entry.resetting&&!this.closes.has(route.roomId))this.failed(current,'agy_disconnected');}
      else if(state==='held')this.setStatus(current,'held',{code:entry.recoveryBlock?.code??'agy_idle_unverified'});
      else{
        const previous=this.status(route.roomId);
        if(state==='ready'){
          delete entry.recoveryBlock;

          if(previous?.state!=='ready'||previous.nextAt===undefined)this.setStatus(current,state);
        }else this.setStatus(current,state,state==='busy'?{failures:previous?.failures}:{});
      }
    }
    if(state==='offline')this.live.delete(route.roomId);
    this.ports.wake();
  }

  private async nativeRequest(request:AgyNativeRequest):Promise<void>{
    const entry=this.live.get(request.route.roomId),active=entry?.active;
    const origin=request.origin&&active&&request.origin.messageId===active.originMessageId?active.origin:undefined;
    await this.userRequests.open(request,origin);
  }

  private async answerNative(request:AgyNativeRequest,decision:AgyNativeDecision,authorize:()=>boolean):Promise<void>{
    const outcome=await this.adapter.answerNative(request.route,request.requestKey,{decision,beforeSubmit:authorize,receipt:()=>{}});
    const member=this.current(request.route);
    if(member&&outcome.state==='unknown')this.failed(member,outcome.code,'held');
  }

  private close(roomId:string,entry:Live):Promise<boolean>{
    const pending=this.closes.get(roomId);if(pending)return pending;
    const reset=entry.resetting;
    const closing=Promise.resolve().then(async()=>{
      await reset?.catch(()=>{});
      if(this.live.get(roomId)===entry)await this.adapter.disconnectOwned(entry.opened.route);
    }).then(()=>true,error=>{

      if(codeOf(error)==='agy_stale_route')return true;
      this.store.faults.failed('agy_room_close:'+roomId,error);
      return false;
    }).finally(()=>{
      if(this.live.get(roomId)===entry)this.live.delete(roomId);
      this.closes.delete(roomId);
      this.ports.wake();
    });
    this.closes.set(roomId,closing);
    return closing;
  }

  async stop(_releaseOwned=false):Promise<void>{
    this.stopping=true;
    for(const work of this.openings.values())work.abort();
    this.userRequests.cancelAll();
    const draining=[...this.live].map(([roomId,entry])=>this.close(roomId,entry));
    const outcomes=await Promise.all(draining);
    await Promise.allSettled(this.jobs.values());
    if(outcomes.some(outcome=>!outcome))throw new BridgeError('agy_stop_unverified','部分 AGY 原生进程的关闭尚未核验，已保留归属记录。');
  }
}
