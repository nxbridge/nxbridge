import type { Store } from '../../storage/store.js';
import {describeError} from '../../shared/errors.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';

export const CODEX_WAKE_RETRY_MS=30000,CODEX_WAKE_MAX_ATTEMPTS=3;
interface WakeReservation {scope:string;anchor:string;attempts:number;at:number;error?:string;exhausted?:boolean;turnId?:string}
interface RoomWakeReservations {scope:string;items:WakeReservation[]}
interface WakeSlot {read():WakeReservation|undefined;save(value:WakeReservation|undefined):void}


export class CodexWakeSignals {
  private active=new Set<string>();
  constructor(private store:Store,private now=Date.now){}
  status(peerId:string):WakeReservation|undefined{return this.store.setting<WakeReservation>('codexWake:'+peerId);}
  private roomReservations(peerId:string,scope:string):WakeReservation[]{
    const saved=this.store.setting<RoomWakeReservations>('roomCodexWake:'+peerId);
    return saved?.scope===scope?saved.items:[];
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
    const value=this.status(peerId);
    if(!this.active.has(peerId)&&value?.scope===scope&&value.attempts===1&&value.error===undefined&&!value.exhausted)return value;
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
    this.active.add(peerId);
    try{
      const previous=slot.read(),state=this.disposition(previous,scope,anchor);
      if(state==='waiting'||state==='exhausted')return;
      if(state==='exhaust'){
        slot.save({...previous!,exhausted:true});this.store.event('wake.exhausted',{peerId,anchor,attempts:previous!.attempts});
        return;
      }
      const reservation:WakeReservation={scope,anchor,attempts:state==='retry'?previous!.attempts+1:1,at:this.now()};
      slot.save(reservation);
      try{
        const accepted=(turnId:string)=>{if(slot.read()?.at===reservation.at){reservation.turnId=turnId;slot.save(reservation);}};
        if(await submit(accepted)===false&&slot.read()?.at===reservation.at)slot.save(previous);
      }
      catch(error){const detail=redactDiagnosticText(describeError(error)).slice(0,1200);if(slot.read()?.at===reservation.at)slot.save({...reservation,error:detail});this.store.event('wake.unknown',{peerId,error:detail});}
    }finally{this.active.delete(peerId);}
  }
}
