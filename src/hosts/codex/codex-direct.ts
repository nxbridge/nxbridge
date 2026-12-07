import type { CodexAdapter, CodexContextReceipt } from './adapter.js';
import type { Store } from '../../storage/store.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {type Endpoint,type Message,type Peer} from '../../types.js';
import type { HistoryCursor } from './codex-history.js';
import { memberEnabled } from '../../broker/member-control.js';
import { hostingGate } from '../../broker/recovery/session-hosting.js';
import { codexThreadIdle } from './codex-thread-state.js';
import { redactDiagnosticText } from '../../shared/diagnostic-redaction.js';

interface Attempt {id:string;callId:string;waitingTurn?:string;notice?:boolean;at?:number;checks?:number;historyCursor?:HistoryCursor}
interface Continuation {anchor:string;notice?:boolean;baseline?:string;attempts:number;at:number;uncertain?:boolean;error?:string}
interface Reservation {scope:string;attempts:Attempt[];continuation?:Continuation;parked?:string[];checkedAt?:number;wait?:{route?:string;native_status:string;active_flags:string[];turn_id?:string;since:number;message:string}}
const RECEIPT_GRACE_MS=3000,RECHECK_MS=10000,RETRY_MS=30000;
const key=(peerId:string)=>'codexDirect:'+peerId;
const scope=(peer:Peer,endpoint:Endpoint)=>JSON.stringify([peer.sessionId,endpoint.epoch]);
const identity=(peer:Peer,endpoint:Endpoint,pairId:string|undefined)=>JSON.stringify([pairId,scope(peer,endpoint)]);
const nativeRoute=(endpoint:Endpoint)=>JSON.stringify([endpoint.address,endpoint.bindingEpoch,endpoint.runtimeId,endpoint.native?.pid??endpoint.pid,endpoint.native?.procStart??endpoint.procStart]);


export class CodexDirectDelivery {
  private active=new Map<string,{scope:string;physicalRoute:string;readyDuringRead:boolean}>();
  constructor(private store:Store,private adapter:Pick<CodexAdapter,'injectionState'|'inject'|'continueInjected'>){}
  pending(peerId:string):boolean{const value=this.store.setting<Reservation>(key(peerId));return !!value&&(value.attempts.length>0||!!value.continuation&&(value.continuation.attempts<3||!!value.continuation.uncertain));}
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
  continued(peerId:string,turnId:string):void{const value=this.status(peerId);if(value?.continuation&&turnId!==value.continuation.baseline){delete value.continuation;this.store.setSetting(key(peerId),value);}}
  async deliver(peer:Peer,endpoint:Endpoint,messages:(Message&{notice?:boolean})[],output:(message:Message&{notice?:boolean})=>Promise<string|undefined>,guard:()=>boolean,observed:(receipt:CodexContextReceipt)=>void,noticeCanContinue:(id:string)=>boolean=()=>true,continued?:(turnId:string)=>void,notSubmitted?:(id:string)=>void):Promise<void>{
    if(hostingGate(this.store,peer))return;
    const enabled=()=>memberEnabled(this.store,this.store.peer(peer.id));if(!enabled())return;
    if(this.active.has(peer.id))return;
    const route=identity(peer,endpoint,this.store.pairFor(peer.id)?.id),physical=nativeRoute(endpoint),running={scope:route,physicalRoute:physical,readyDuringRead:false};
    this.active.set(peer.id,running);
    try{
      const previous=this.status(peer.id);
      if(previous&&previous.scope!==route){this.store.setSetting(key(peer.id),null);return;}
      const reservation:Reservation=previous??{scope:route,attempts:[]},save=()=>this.store.setSetting(key(peer.id),reservation);

      if(reservation.continuation&&reservation.continuation.notice!==false){
        const continuation=reservation.continuation,id=continuation.anchor.slice('nxbridge-'.length);let message=false;
        if(continuation.notice===undefined)try{message=this.store.message(id).to===peer.id;}catch(error){if(!(error instanceof BridgeError)||error.code!=='message_missing')throw error;}
        if(!message&&!noticeCanContinue(id)){delete reservation.continuation;save();}
      }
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
      if(!enabled())return;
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
          const receipt=state.history.receipts.find(value=>value.callId===attempt.callId&&value.messageId===attempt.id);
          if(receipt){
            reservation.attempts=reservation.attempts.filter(value=>value!==attempt);
            const current=reservation.continuation;
            if((!attempt.notice||noticeCanContinue(attempt.id))&&(!current||current.attempts>=3&&!current.uncertain))reservation.continuation={anchor:attempt.callId,notice:attempt.notice===true,baseline:latest()?.id,attempts:0,at:0};
            else if(current&&!attempt.notice){
              if(current.notice){current.attempts=0;if(!current.uncertain){current.at=0;current.baseline=latest()?.id;}}
              current.anchor=attempt.callId;current.notice=false;
            }
            save();observed(receipt);
          }else if(!attempt.notice&&attempt.historyCursor&&Date.now()-(attempt.at??Date.now())>=RECEIPT_GRACE_MS&&state.history.status==='supported'&&state.history.complete===true&&!state.history.calls.includes(attempt.callId)&&attempt.waitingTurn&&idle()&&state.thread.turns?.some(turn=>turn.id===attempt.waitingTurn&&['interrupted','completed','failed'].includes(turn.status))){

            this.store.transition(attempt.id,'accepted','原生轮次已结束且成对调用未进入持久历史，继续原编号投递');reservation.attempts=reservation.attempts.filter(value=>value!==attempt);save();
          }else{
            if(!attempt.notice&&Date.now()-(attempt.at??Date.now())>=RECEIPT_GRACE_MS&&this.store.message(attempt.id).state==='sending')this.store.transition(attempt.id,'unknown','注入已请求，尚无完整原生持久历史证明');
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
      if(continuation&&continuation.attempts>0&&latest()?.id!==continuation.baseline){delete reservation.continuation;save();}
      else if(continuation?.uncertain&&idle()&&Date.now()-continuation.at>=30000){continuation.uncertain=false;save();}
      if(!idle()||!guard())return;
      const submitted:Attempt[]=[];
      const finishBatch=async()=>{
        if(!enabled())return;
        if(submitted.length){
          state=await readState();if(!enabled())return;recordWait();
          const active=latest();
          if(!idle()&&active?.status==='inProgress')for(const attempt of submitted)attempt.waitingTurn=active.id;
          save();reconcile();if(!idle()||!guard())return;
        }
        const start=reservation.continuation;if(!start||!guard()||start.uncertain||start.attempts>=3||Date.now()-start.at<30000&&start.attempts>0)return;
        start.attempts++;start.at=Date.now();start.baseline=latest()?.id;start.uncertain=true;save();
        try{const turnId=await this.adapter.continueInjected(peer,endpoint,start.notice?'notice':'partner');if(!enabled())return;continued?.(turnId);delete reservation.continuation;save();}
        catch(error){if(!enabled())return;start.error=redactDiagnosticText(describeError(error)).slice(0,1200);start.uncertain=(error as {uncertain?:boolean}).uncertain!==false;save();this.store.event('codex.continuation.failed',{peerId:peer.id,error:start.error,uncertain:start.uncertain});}
      };
      try{
      for(const message of messages){
        if(reservation.attempts.some(value=>value.id===message.id)||!message.notice&&this.store.message(message.id).state!=='accepted')continue;
        const body=await output(message);if(body===undefined)continue;
        if(!guard()){if(message.notice)notSubmitted?.(message.id);continue;}

        const attempt:Attempt={id:message.id,callId:'nxbridge-'+message.id,at:Date.now(),...(state.history.cursor?{historyCursor:state.history.cursor}:{}),...(message.notice?{notice:true}:{})};
        const claimed=this.store.transaction(()=>{if(!message.notice&&!this.store.claim(message.id))return false;reservation.attempts.push(attempt);save();return true;});if(!claimed)continue;
        submitted.push(attempt);try{await this.adapter.inject(peer,endpoint,attempt.callId,body);}
        catch(error){
          if(!enabled())return;
          if((error as {uncertain?:boolean}).uncertain===false){
            submitted.pop();
            this.store.transaction(()=>{
              reservation.attempts=reservation.attempts.filter(value=>value!==attempt);save();
              if(message.notice)notSubmitted?.(message.id);else this.store.transition(message.id,'accepted',undefined,describeError(error));
            });
            throw error;
          }
          if(!message.notice)this.store.transition(message.id,'unknown',undefined,describeError(error));
        }
      }
      }finally{await finishBatch();}
    }finally{this.active.delete(peer.id);}
  }
}
