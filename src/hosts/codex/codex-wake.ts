import type { Store } from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {describeError} from '../../shared/errors.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';

export const CODEX_WAKE_RETRY_MS=30000,CODEX_WAKE_MAX_ATTEMPTS=3;
interface WakeReservation {scope:string;anchor:string;attempts:number;at:number;error?:string;exhausted?:boolean;turnId?:string;completed?:true}
interface RoomWakeReservations {scope:string;items:WakeReservation[]}
interface WakeSlot {read():WakeReservation|undefined;save(value:WakeReservation|undefined):void}
interface WakeSubmission {scope:string;completed:Set<string>}


export function codexWakeScope(peer:Peer,endpoint:Endpoint,room:Pick<CooperationMembership,'id'>&Partial<CooperationMembership>):string{
  return JSON.stringify([room.id,peer.sessionId,endpoint.epoch,endpoint.bindingEpoch,
    ...(room.kind==='room'&&!room.legacyMember?[room.membershipId]:[])]);
}


export class CodexWakeSignals {
  private active=new Map<string,WakeSubmission>();
  constructor(private store:Store,private now=Date.now){}
  status(peerId:string):WakeReservation|undefined{return this.store.setting<WakeReservation>('codexWake:'+peerId);}
  pending(peerId:string):WakeReservation|undefined{
    const value=this.status(peerId);
    if(value&&!value.completed)return value;
  }
  inFlight(peerId:string):boolean{return this.active.has(peerId);}
  private roomReservations(peerId:string,scope:string):WakeReservation[]{
    const saved=this.store.setting<RoomWakeReservations>('roomCodexWake:'+peerId);
    return saved?.scope===scope?saved.items:[];
  }
  roomPickupExhausted(peerId:string,scope:string,membershipId:string|null):WakeReservation|undefined{
    return this.roomReservations(peerId,scope).find(wake=>{
      if(!wake.exhausted)return false;
      const copy=this.store.rooms.deliveryFor(wake.anchor,peerId);
      return copy?.membershipId===membershipId&&copy.eligibility==='ready'&&copy.state==='accepted';
    });
  }
  pendingTurnIds(peerId:string,scope:string):string[]{
    const wake=this.pending(peerId),room=this.roomReservations(peerId,scope);
    const values=wake?.scope===scope?[wake,...room]:room;
    return [...new Set(values.flatMap(value=>!value.completed&&value.turnId?[value.turnId]:[]))];
  }

  complete(peerId:string,scope:string,turnId:string):boolean{
    if(!turnId)return false;
    const active=this.active.get(peerId);

    if(active?.scope===scope)active.completed.add(turnId);
    const wake=this.pending(peerId),room=this.roomReservations(peerId,scope);
    const matches=(value:WakeReservation)=>value.scope===scope&&value.turnId===turnId&&!value.completed;
    const common=!!wake&&matches(wake),roomMatch=room.some(matches);
    if(!common&&!roomMatch)return false;
    this.store.transaction(()=>{
      if(common)this.store.setSetting('codexWake:'+peerId,{...wake,completed:true});
      if(roomMatch)this.store.setSetting('roomCodexWake:'+peerId,{scope,items:room.map(value=>matches(value)?{...value,completed:true}:value)});
      this.store.event('wake.completed',{peerId,turnId});
    });
    return true;
  }
  roomChoice(peerId:string,scope:string,anchors:readonly string[],unsettled:(anchor:string)=>boolean):{anchor?:string;hasBudget:boolean}{
    if(this.active.has(peerId))return{hasBudget:true};
    const key='roomCodexWake:'+peerId,saved=this.store.setting<RoomWakeReservations>(key),current=new Set(anchors);
    const previous=saved?.scope===scope?saved.items:[];
    const items=previous.filter(value=>current.has(value.anchor)||unsettled(value.anchor));

    const old=saved?undefined:this.status(peerId);
    if(old?.scope===scope&&current.has(old.anchor))items.push(old);
    if(previous.length!==items.length)this.store.setSetting(key,{scope,items});
    const byAnchor=new Map(items.map(value=>[value.anchor,value]));
    let hasBudget=false;
    for(const anchor of anchors){
      const reservation=byAnchor.get(anchor),state=this.disposition(reservation,scope,anchor);
      if(state!=='waiting'&&state!=='exhausted')return{anchor,hasBudget:true};
      if(state==='waiting'&&reservation!.attempts<CODEX_WAKE_MAX_ATTEMPTS)hasBudget=true;
    }
    return{hasBudget};
  }
  private disposition(previous:WakeReservation|undefined,scope:string,anchor:string):'fresh'|'retry'|'waiting'|'exhaust'|'exhausted'{
    if(previous?.scope!==scope||previous.anchor!==anchor)return'fresh';
    if(previous.exhausted)return'exhausted';
    if(this.now()-previous.at<CODEX_WAKE_RETRY_MS)return'waiting';
    return previous.attempts>=CODEX_WAKE_MAX_ATTEMPTS?'exhaust':'retry';
  }
  ready(peerId:string,scope:string,anchor:string):boolean{
    if(this.active.has(peerId))return false;
    const state=this.disposition(this.status(peerId),scope,anchor);
    return state!=='waiting'&&state!=='exhausted';
  }
  clear(peerId:string):void{if(this.status(peerId))this.store.setSetting('codexWake:'+peerId,null);}
  restartCandidate(peerId:string,scope:string):WakeReservation|undefined{
    const value=this.pending(peerId);
    if(!this.active.has(peerId)&&value?.scope===scope&&value.attempts===1&&!value.turnId&&value.error===undefined&&!value.exhausted)return value;
  }
  settleQuiesced(peerId:string,expected:WakeReservation):boolean{
    const current=this.restartCandidate(peerId,expected.scope);
    if(!current||current.anchor!==expected.anchor||current.at!==expected.at||current.turnId!==expected.turnId)return false;
    this.clear(peerId);this.store.event('wake.quiesced',{peerId,attempts:current.attempts,turnId:current.turnId});return true;
  }
  async signal(peerId:string,scope:string,anchor:string,submit:(accepted:(turnId:string)=>void)=>Promise<void|false>):Promise<void>{
    return this.reserve(peerId,scope,anchor,{
      read:()=>this.status(peerId),
      save:value=>this.store.setSetting('codexWake:'+peerId,value??null),
    },submit);
  }
  async signalRoom(peerId:string,scope:string,anchor:string,submit:(accepted:(turnId:string)=>void)=>Promise<void|false>):Promise<void>{
    return this.reserve(peerId,scope,anchor,{
      read:()=>this.roomReservations(peerId,scope).find(item=>item.anchor===anchor),
      save:value=>{
        const other=this.roomReservations(peerId,scope).filter(item=>item.anchor!==anchor);
        const items=value?[...other,value]:other;
        this.store.setSetting('roomCodexWake:'+peerId,items.length?{scope,items}:null);
      },
    },submit);
  }
  private async reserve(peerId:string,scope:string,anchor:string,slot:WakeSlot,submit:(accepted:(turnId:string)=>void)=>Promise<void|false>):Promise<void>{
    if(this.active.has(peerId))return;
    const work:WakeSubmission={scope,completed:new Set()};
    this.active.set(peerId,work);
    try{
      const previous=slot.read(),state=this.disposition(previous,scope,anchor);
      if(state==='waiting'||state==='exhausted')return;
      if(state==='exhaust'){
        slot.save({...previous!,exhausted:true});this.store.event('wake.exhausted',{peerId,anchor,attempts:previous!.attempts});
        return;
      }
      const reservation:WakeReservation={scope,anchor,attempts:state==='retry'?previous!.attempts+1:1,at:this.now()};
      slot.save(reservation);
      const pending=()=>{
        const value=slot.read();
        return value?.scope===scope&&value.anchor===anchor&&value.at===reservation.at&&!value.completed?value:undefined;
      };
      try{
        const accepted=(turnId:string)=>{
          const value=pending();if(!turnId||!value||value.turnId||this.active.get(peerId)!==work)return;
          slot.save({...value,turnId});
          if(work.completed.has(turnId))this.complete(peerId,scope,turnId);
        };
        if(await submit(accepted)===false&&pending())slot.save(previous);
      }
      catch(error){
        const value=pending();if(!value)return;
        const detail=redactDiagnosticText(describeError(error)).slice(0,1200);
        slot.save({...value,error:detail});this.store.event('wake.unknown',{peerId,error:detail});
      }
    }finally{this.active.delete(peerId);}
  }
}
