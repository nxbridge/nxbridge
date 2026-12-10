import type { CodexAdapter, CodexContextReceipt } from './adapter.js';
import {randomUUID} from 'node:crypto';
import type { Store } from '../../storage/store.js';
import {BridgeError,DeliveryError,describeError} from '../../shared/errors.js';
import {type Endpoint,type Message,type Peer} from '../../types.js';
import type { HistoryCursor } from './codex-history.js';
import { memberEnabled } from '../../broker/member-control.js';
import { hostingGate } from '../../broker/recovery/session-hosting.js';
import { codexThreadIdle } from './codex-thread-state.js';
import { redactDiagnosticText } from '../../shared/diagnostic-redaction.js';
import type {CodexFunctionOutput,RoomReceiptToken} from '../host-contract.js';


export interface CodexDeliveryLedger {
  scope(peerId:string):string|undefined;
  message(id:string):Message;
  claim(id:string):boolean|CodexClaim;
  transition(id:string,state:Message['state'],evidence?:string,error?:string,expected?:CodexClaim):unknown;
  canContinue?(source:WakeSource,phase:'inject'|'continue'):boolean;
  cancelClaim?(id:string,expected:CodexClaim):unknown;
  batch?(receipt:RoomReceiptToken,claims:readonly {id:string;claim:CodexClaim}[],notices:readonly string[]):void;
}
export interface RoomInjectionOutput {wire:CodexFunctionOutput;noticeIds:readonly string[];imageScope?:string}

export interface CodexClaim {attempts:number;epoch:string|null;previous?:{epoch:string|null;updatedAt:number}}
interface WakeSource {id:string;notice?:boolean;expected?:Pick<CodexClaim,'attempts'|'epoch'>;roomReceipt?:RoomReceiptToken}
interface Attempt extends WakeSource {callId:string;waitingTurn?:string;at?:number;checks?:number;historyCursor?:HistoryCursor;imageScope?:string;expected?:CodexClaim}
interface Continuation {anchor:string;notice?:boolean;baseline?:string;attempts:number;at:number;uncertain?:boolean;error?:string;imageScopes?:string[];sources?:WakeSource[]}
interface Reservation {scope:string;attempts:Attempt[];continuation?:Continuation;parked?:string[];checkedAt?:number;wait?:{route?:string;native_status:string;active_flags:string[];turn_id?:string;since:number;message:string}}
const RECEIPT_GRACE_MS=3000,RECHECK_MS=10000,RETRY_MS=30000;
const key=(peerId:string)=>'codexDirect:'+peerId;
const scope=(peer:Peer,endpoint:Endpoint)=>JSON.stringify([peer.sessionId,endpoint.epoch]);
const identity=(peer:Peer,endpoint:Endpoint,pairId:string|undefined)=>JSON.stringify([pairId,scope(peer,endpoint)]);
const nativeRoute=(endpoint:Endpoint)=>JSON.stringify([endpoint.address,endpoint.bindingEpoch,endpoint.runtimeId,endpoint.native?.pid??endpoint.pid,endpoint.native?.procStart??endpoint.procStart]);


export class CodexDirectDelivery {
  private active=new Map<string,{scope:string;physicalRoute:string;readyDuringRead:boolean}>();
  private readonly ledger:CodexDeliveryLedger;
  constructor(private store:Store,private adapter:Pick<CodexAdapter,'injectionState'|'inject'|'continueInjected'>,ledger?:CodexDeliveryLedger,private batchOutput=false){
    this.ledger=ledger??{scope:id=>store.cooperationFor(id)?.id,message:id=>store.message(id),claim:id=>store.claim(id),
      transition:(id,state,evidence,error)=>store.transition(id,state,evidence,error)};
  }
  static pending(store:Store,peerId:string):boolean{const value=store.setting<Reservation>(key(peerId));return !!value&&(value.attempts.length>0||!!value.continuation&&(value.continuation.attempts<3||!!value.continuation.uncertain));}
  pending(peerId:string):boolean{return CodexDirectDelivery.pending(this.store,peerId);}
  status(peerId:string):Reservation|undefined{return this.store.setting(key(peerId));}
  private canCheck(value:Reservation|undefined,route:string,endpoint:Endpoint,hasNewMessages:boolean):boolean{
    if(!value||value.scope!==route)return true;
    const now=Date.now(),continuation=value.continuation,recheck=value.checkedAt===undefined||now-value.checkedAt>=RECHECK_MS;
    if(value.wait?.route===nativeRoute(endpoint))return recheck;
    if(hasNewMessages)return true;
    if(value.attempts.length||continuation?.attempts===0&&!continuation.uncertain)return recheck;
    return !!continuation&&(continuation.attempts<3||continuation.uncertain===true)&&now-continuation.at>=RETRY_MS;
  }
  ready(peer:Peer,endpoint:Endpoint,pairId:string,hasMessages:boolean):boolean{
    return !this.active.has(peer.id)&&this.canCheck(this.status(peer.id),identity(peer,endpoint,pairId),endpoint,hasMessages);
  }
  continuationUncertain(peer:Peer,endpoint:Endpoint,pairId:string):boolean{
    const value=this.status(peer.id);
    return value?.scope===identity(peer,endpoint,pairId)&&value.continuation?.uncertain===true;
  }
  nativeReady(peer:Peer,endpoint:Endpoint,pairId:string):void{
    const scope=identity(peer,endpoint,pairId),route=nativeRoute(endpoint),running=this.active.get(peer.id);
    if(running?.scope===scope&&running.physicalRoute===route)running.readyDuringRead=true;
    const value=this.status(peer.id);
    if(value?.scope===scope&&value.checkedAt!==undefined&&(value.wait?value.wait.route===route:value.continuation?.attempts===0&&!value.continuation.uncertain)){
      delete value.checkedAt;this.store.setSetting(key(peer.id),value);
    }
  }
  continued(peerId:string,turnId:string):readonly string[]{const value=this.status(peerId);if(value?.continuation&&turnId!==value.continuation.baseline){const scopes=value.continuation.imageScopes??[];delete value.continuation;this.store.setSetting(key(peerId),value);return scopes;}return[];}
  async deliver(peer:Peer,endpoint:Endpoint,messages:(Message&{notice?:boolean})[],output:(message:Message&{notice?:boolean},batch:readonly (Message&{notice?:boolean})[],roomReceipt?:RoomReceiptToken)=>Promise<CodexFunctionOutput|RoomInjectionOutput|undefined>,guard:()=>boolean,observed:(receipt:CodexContextReceipt)=>unknown,noticeCanContinue:(id:string)=>boolean=()=>true,continued?:(turnId:string,scopes:readonly string[])=>void,notSubmitted?:(id:string)=>void):Promise<void>{
    if(hostingGate(this.store,peer))return;
    const enabled=()=>memberEnabled(this.store,this.store.peer(peer.id));if(!enabled())return;
    if(this.active.has(peer.id))return;
    const route=identity(peer,endpoint,this.ledger.scope(peer.id)),physical=nativeRoute(endpoint),running={scope:route,physicalRoute:physical,readyDuringRead:false};
    const canContinue=(source:WakeSource,phase:'inject'|'continue')=>source.notice?noticeCanContinue(source.id):this.ledger.canContinue?.(source,phase)??true;
    const authorize=(sources:readonly WakeSource[],phase:'inject'|'continue')=>this.batchOutput?()=>{
      if(!guard())throw new DeliveryError('room_route_changed','房间收件上下文已变化，未提交原生请求。');
      if(!sources.some(source=>canContinue(source,phase)))throw new DeliveryError('room_turn_unneeded','当前已无需开启新轮次，未提交原生请求。');
    }:undefined;
    this.active.set(peer.id,running);
    try{
      const previous=this.status(peer.id);
      if(previous&&previous.scope!==route){this.store.setSetting(key(peer.id),null);return;}
      const reservation:Reservation=previous??{scope:route,attempts:[]},save=()=>this.store.setSetting(key(peer.id),reservation);
      const continuationCanRun=(continuation:Continuation)=>{
        if(continuation.sources)return continuation.sources.some(source=>canContinue(source,'continue'));
        const id=continuation.anchor.slice('nxbridge-'.length);let message=continuation.notice===false;
        if(continuation.notice===undefined)try{message=this.ledger.message(id).to===peer.id;}catch(error){if(!(error instanceof BridgeError)||error.code!=='message_missing')throw error;}
        return message?canContinue({id},'continue'):noticeCanContinue(id);
      };

      if(reservation.continuation&&!continuationCanRun(reservation.continuation)){delete reservation.continuation;save();}
      if(!this.canCheck(reservation,route,endpoint,messages.some(message=>!reservation.attempts.some(attempt=>attempt.id===message.id))))return;
      const historyOptions=()=>{

        if(reservation.attempts.some(value=>!value.historyCursor))return{since:Math.min(...reservation.attempts.map(value=>value.at??0))};
        const cursors=reservation.attempts.flatMap(value=>value.historyCursor?[value.historyCursor]:[]).sort((a,b)=>a.offset-b.offset);return cursors.length?{cursor:cursors[0]}:{tail:true};
      };
      const readState=async()=>{
        running.readyDuringRead=false;
        reservation.checkedAt=Date.now();
        if(previous)save();
        const turnIds=reservation.attempts.flatMap(attempt=>attempt.waitingTurn?[attempt.waitingTurn]:[]);
        try{return await this.adapter.injectionState(peer,endpoint,{...historyOptions(),turnIds});}
        finally{

          if(running.readyDuringRead){delete reservation.checkedAt;if(previous||reservation.attempts.length)save();}
        }
      };
      let state=await readState();
      if(!enabled()||this.batchOutput&&!guard())return;
      const latest=()=>state.thread.turns?.at(-1),idle=()=>codexThreadIdle(state.thread);
      const recordWait=()=>{
        if(idle()){if(reservation.wait){delete reservation.wait;save();this.store.event('codex.delivery.resumed',{peerId:peer.id});}return;}
        const turn=state.thread.turns?.find(turn=>turn.status==='inProgress'),facts={native_status:state.thread.status?.type??'unknown',active_flags:state.thread.status?.activeFlags??[],...(turn?{turn_id:turn.id}:{})};
        if(reservation.wait?.route===physical&&reservation.wait.native_status===facts.native_status&&JSON.stringify(reservation.wait.active_flags)===JSON.stringify(facts.active_flags)&&reservation.wait.turn_id===facts.turn_id)return;
        const wait={...facts,since:Date.now(),message:'原生 Codex 尚未空闲（'+facts.native_status+(facts.active_flags.length?'；'+facts.active_flags.join(', '):'')+(turn?'；轮次 '+turn.id+' 仍在运行':'')+'）；消息保留，等待原生任务或输入处理完成后继续投递。'};
        reservation.wait={...wait,route:physical};save();this.store.event('codex.delivery.wait',{peerId:peer.id,...wait});
      };
      recordWait();
      const reconcile=()=>{
        for(const attempt of [...reservation.attempts]){
          const candidate=state.history.receipts.find(value=>value.callId===attempt.callId&&value.messageId===attempt.id&&
            (!attempt.roomReceipt||value.roomReceipt?.id===attempt.roomReceipt.id&&value.roomReceipt.anchor===attempt.roomReceipt.anchor));
          const receipt=candidate&&(!this.batchOutput||observed(candidate)!==false)?candidate:undefined;
          if(receipt){
            reservation.attempts=reservation.attempts.filter(value=>value!==attempt);
            const current=reservation.continuation;
            const actionable=canContinue(attempt,'continue');
            if(actionable&&(!current||current.attempts>=3&&!current.uncertain))reservation.continuation={anchor:attempt.callId,notice:attempt.notice===true,baseline:latest()?.id,attempts:0,at:0};
            else if(current&&!attempt.notice&&actionable){
              if(current.notice){current.attempts=0;if(!current.uncertain){current.at=0;current.baseline=latest()?.id;}}
              current.anchor=attempt.callId;current.notice=false;
            }
            if(this.batchOutput&&actionable&&reservation.continuation){
              const sources=reservation.continuation.sources??=[];
              const {id,notice,expected,roomReceipt}=attempt;
              if(!sources.some(source=>source.id===id&&!!source.notice===!!notice))sources.push({id,notice,roomReceipt,
                ...(expected?{expected:{attempts:expected.attempts,epoch:expected.epoch}}:{})});
            }
            if(attempt.imageScope&&reservation.continuation){
              const scopes=reservation.continuation.imageScopes??=[];
              if(!scopes.includes(attempt.imageScope))scopes.push(attempt.imageScope);
            }
            save();if(!this.batchOutput)observed(receipt);
          }else if(!this.batchOutput&&!attempt.notice&&attempt.historyCursor&&Date.now()-(attempt.at??Date.now())>=RECEIPT_GRACE_MS&&state.history.status==='supported'&&state.history.complete===true&&!state.history.calls.includes(attempt.callId)&&attempt.waitingTurn&&idle()&&state.thread.turns?.some(turn=>turn.id===attempt.waitingTurn&&['interrupted','completed','failed'].includes(turn.status))){

            this.ledger.transition(attempt.id,'accepted','原生轮次已结束且成对调用未进入持久历史，继续原编号投递');reservation.attempts=reservation.attempts.filter(value=>value!==attempt);save();
          }else{
            if(!attempt.notice&&Date.now()-(attempt.at??Date.now())>=RECEIPT_GRACE_MS&&this.ledger.message(attempt.id).state==='sending')
              this.ledger.transition(attempt.id,'unknown','注入已请求，尚无完整原生持久历史证明',undefined,attempt.expected);
            const waiting=state.thread.turns?.find(turn=>turn.id===attempt.waitingTurn);
            if(attempt.waitingTurn&&(!idle()||waiting&&!['interrupted','completed','failed'].includes(waiting.status)))continue;
            if(Date.now()-(attempt.at??Date.now())<RETRY_MS)continue;
            attempt.checks=(attempt.checks??0)+1;
            if(attempt.checks>=3){reservation.parked=[...(reservation.parked??[]),attempt.id];reservation.attempts=reservation.attempts.filter(value=>value!==attempt);this.store.event('codex.injection.unknown',{peerId:peer.id,id:attempt.id});}
            save();
          }
        }
      };
      reconcile();
      const continuation=reservation.continuation;
      const currentTurn=latest()?.id;
      if(continuation&&continuation.attempts>0&&currentTurn&&currentTurn!==continuation.baseline){continued?.(currentTurn,continuation.imageScopes??[]);delete reservation.continuation;save();}
      else if(continuation?.uncertain&&idle()&&Date.now()-continuation.at>=30000){continuation.uncertain=false;save();}
      if(!idle()||!guard())return;
      const submitted:Attempt[]=[];
      const finishBatch=async()=>{
        if(!enabled())return;
        if(submitted.length){
          state=await readState();if(!enabled()||this.batchOutput&&!guard())return;recordWait();
          const active=latest();
          if(!idle()&&active?.status==='inProgress')for(const attempt of submitted)attempt.waitingTurn=active.id;
          save();reconcile();if(!idle()||!guard())return;
        }
        const start=reservation.continuation;if(!start||!guard()||start.uncertain||start.attempts>=3||Date.now()-start.at<30000&&start.attempts>0)return;
        if(!continuationCanRun(start)){delete reservation.continuation;save();return;}
        start.attempts++;start.at=Date.now();start.baseline=latest()?.id;start.uncertain=true;save();
        try{const sources=start.sources??[{id:start.anchor.slice('nxbridge-'.length),notice:start.notice}];const turnId=await this.adapter.continueInjected(peer,endpoint,start.notice?'notice':'partner',authorize(sources,'continue'));if(!enabled())return;continued?.(turnId,start.imageScopes??[]);delete reservation.continuation;save();}
        catch(error){
          if(!enabled())return;
          if(error instanceof DeliveryError&&error.code==='room_turn_unneeded'&&!error.uncertain){delete reservation.continuation;save();return;}
          start.error=redactDiagnosticText(describeError(error)).slice(0,1200);start.uncertain=(error as {uncertain?:boolean}).uncertain!==false;save();this.store.event('codex.continuation.failed',{peerId:peer.id,error:start.error,uncertain:start.uncertain});
        }
      };
      try{
      const eligible=messages.filter(message=>!reservation.attempts.some(value=>value.id===message.id)&&(message.notice||this.ledger.message(message.id).state==='accepted'));
      for(const batch of this.batchOutput?[eligible]:eligible.map(message=>[message])){
        const message=batch[0];if(!message)continue;
        const roomReceipt=this.batchOutput?{id:randomUUID(),anchor:message.id}:undefined;
        const prepared=await output(message,batch,roomReceipt);if(prepared===undefined)continue;
        const packet=typeof prepared==='object'&&'wire'in prepared?prepared:undefined,body=packet?packet.wire:prepared as CodexFunctionOutput;
        const selected=packet?batch.filter(item=>!item.notice||packet.noticeIds.includes(item.id)):batch;
        const notices=selected.filter(item=>item.notice).map(item=>item.id),cancelNotices=()=>{for(const id of notices)notSubmitted?.(id);};
        if(!selected.length)continue;
        if(!guard()){cancelNotices();continue;}

        const attempts:Attempt[]=selected.map(item=>({id:item.id,callId:roomReceipt?'nxbridge-room-'+roomReceipt.id:'nxbridge-'+message.id,at:Date.now(),
          ...(state.history.cursor?{historyCursor:state.history.cursor}:{}),...(item.notice?{notice:true}:{}),...(roomReceipt?{roomReceipt}:{}),
          ...(!item.notice&&packet?.imageScope?{imageScope:packet.imageScope}:{})}));
        const changed={};
        try{this.store.transaction(()=>{
          const claims:{id:string;claim:CodexClaim}[]=[];
          for(const attempt of attempts)if(!attempt.notice){
            const claim=this.ledger.claim(attempt.id);
            if(!claim||roomReceipt&&claim===true)throw changed;
            if(claim!==true){attempt.expected=claim;claims.push({id:attempt.id,claim:{attempts:claim.attempts,epoch:claim.epoch}});}
          }
          if(roomReceipt)this.ledger.batch?.(roomReceipt,claims,notices);
          reservation.attempts.push(...attempts);save();
        });}catch(error){cancelNotices();if(error===changed)continue;throw error;}
        submitted.push(...attempts);try{await this.adapter.inject(peer,endpoint,attempts[0]!.callId,body,authorize(attempts,'inject'));}
        catch(error){
          if(!enabled()&&!this.batchOutput)return;
          if((error as {uncertain?:boolean}).uncertain===false){
            const unneeded=error instanceof DeliveryError&&error.code==='room_turn_unneeded';
            submitted.splice(submitted.length-attempts.length);
            this.store.transaction(()=>{
              reservation.attempts=reservation.attempts.filter(value=>!attempts.includes(value));save();
              for(const attempt of attempts)if(attempt.notice)notSubmitted?.(attempt.id);
              else if(unneeded&&attempt.expected&&this.ledger.cancelClaim)this.ledger.cancelClaim(attempt.id,attempt.expected);
              else this.ledger.transition(attempt.id,'accepted',undefined,unneeded?undefined:describeError(error),attempt.expected);
            });
            if(unneeded)return;
            throw error;
          }
          for(const attempt of attempts)if(!attempt.notice)this.ledger.transition(attempt.id,'unknown',undefined,describeError(error),attempt.expected);
        }
      }
      }finally{await finishBatch();}
    }finally{this.active.delete(peer.id);}
  }
}
