import {JsonObjectProjection,decodeJsonText,type JsonProjection} from '../../shared/json-object-projection.js';

export interface RolloutProjection {
  type?:string;payloadType?:string;role?:string;turnId?:string;clientAuthored?:boolean;compactionOutput?:boolean;
  eventThreadId?:string|null;eventTurnId?:string|null;
  timestamp?:string;callId?:string;retainedTurnId?:string;sampledSequence?:number;hasContentItemKinds?:true;
  itemType?:string;itemId?:string;itemKind?:string;itemAgentId?:string;itemAgentPath?:string;
}

enum Position { Other, Root, Payload, Native, Metadata, Retained, RetainedId, EventItem, Type, PayloadType, Role, TurnId,
  ThreadId, EventTurnId, ClientAuthored, CompactionOutput, Timestamp, CallId, RetainedTurnId, SampledSequence, ContentItemKinds,
  ItemType, ItemId, ItemKind, ItemAgentId, ItemAgentPath }

const fields:Partial<Record<Position,Record<string,Position>>>={
  [Position.Root]:{type:Position.Type,payload:Position.Payload,metadata:Position.Metadata,timestamp:Position.Timestamp},
  [Position.Payload]:{type:Position.PayloadType,role:Position.Role,thread_id:Position.ThreadId,turn_id:Position.EventTurnId,
    call_id:Position.CallId,item:Position.EventItem,internal_chat_message_metadata_passthrough:Position.Native},
  [Position.Native]:{turn_id:Position.TurnId,content_item_kinds:Position.ContentItemKinds},
  [Position.Metadata]:{client_authored:Position.ClientAuthored,compaction_output:Position.CompactionOutput,
    sampled_through_sequence:Position.SampledSequence,retained_source:Position.Retained},
  [Position.Retained]:{id:Position.RetainedId},
  [Position.RetainedId]:{turn_id:Position.RetainedTurnId},
  [Position.EventItem]:{type:Position.ItemType,id:Position.ItemId,kind:Position.ItemKind,agent_thread_id:Position.ItemAgentId,agent_path:Position.ItemAgentPath},
};
const strings={
  [Position.Type]:'type',[Position.PayloadType]:'payloadType',[Position.Role]:'role',[Position.TurnId]:'turnId',
  [Position.ThreadId]:'eventThreadId',[Position.EventTurnId]:'eventTurnId',[Position.Timestamp]:'timestamp',
  [Position.CallId]:'callId',[Position.RetainedTurnId]:'retainedTurnId',
  [Position.ItemType]:'itemType',[Position.ItemId]:'itemId',[Position.ItemKind]:'itemKind',
  [Position.ItemAgentId]:'itemAgentId',[Position.ItemAgentPath]:'itemAgentPath',
} as const;
const isString=(position:Position):position is keyof typeof strings=>Object.hasOwn(strings,position);
const isScope=(position:Position)=>position===Position.ThreadId||position===Position.EventTurnId;


export class RolloutProjectionReader implements JsonProjection {
  private reader=new JsonObjectProjection(this);
  private result:RolloutProjection={};
  private seen=new Set<Position>();
  private ambiguous=new Set<Position>();
  private invalid=false;
  private raw?:string;

  push(bytes:Buffer):void{this.reader.push(bytes);}
  finish():RolloutProjection|undefined{if(!this.invalid&&this.reader.finish())return this.result;}
  clone():RolloutProjectionReader{
    const copy=new RolloutProjectionReader();
    copy.reader=this.reader.clone(copy);copy.result={...this.result};copy.seen=new Set(this.seen);copy.ambiguous=new Set(this.ambiguous);
    copy.invalid=this.invalid;copy.raw=this.raw;return copy;
  }

  field(parent:Position,key:string|undefined):Position{
    const table=this.ambiguous.has(parent)?undefined:fields[parent];
    return table&&key&&Object.hasOwn(table,key)?table[key]!:Position.Other;
  }
  start(position:Position,marker:string):boolean{
    if(this.seen.has(position)){
      if(position===Position.EventItem){
        this.ambiguous.add(position);
        delete this.result.itemType;delete this.result.itemId;delete this.result.itemKind;
        delete this.result.itemAgentId;delete this.result.itemAgentPath;
      }else if(position===Position.Retained||position===Position.RetainedId){
        this.ambiguous.add(position);delete this.result.retainedTurnId;
      }else if(position===Position.SampledSequence){
        this.ambiguous.add(position);delete this.result.sampledSequence;
      }else if(position>=Position.Timestamp&&isString(position)){
        this.ambiguous.add(position);delete this.result[strings[position]];
      }else if(position!==Position.ContentItemKinds)this.invalid=true;
    }
    this.seen.add(position);
    if(position>=Position.Payload&&position<=Position.EventItem){
      if(marker!=='{'&&position<=Position.Metadata)this.invalid=true;
      return false;
    }
    if(this.ambiguous.has(position))return false;
    if(position===Position.ClientAuthored||position===Position.CompactionOutput){
      if(marker!=='t'&&marker!=='f')this.invalid=true;
      return true;
    }
    if(position===Position.SampledSequence)return marker>='0'&&marker<='9';
    if(position===Position.ContentItemKinds){this.result.hasContentItemKinds=true;return false;}
    if(isString(position)){
      const key=strings[position];
      if(key==='eventThreadId'||key==='eventTurnId')this.result[key]=null;
      if(marker==='"'){this.raw='';return true;}
      if(position<Position.Timestamp&&!isScope(position))this.invalid=true;
    }
    return false;
  }
  text(_position:Position,raw:string):void{
    if(this.raw!==undefined)this.raw=this.raw.length+raw.length<=256?this.raw+raw:undefined;
  }
  end(position:Position,value?:string):void{
    if(this.ambiguous.has(position))return;
    if(position===Position.ClientAuthored)this.result.clientAuthored=value==='true';
    else if(position===Position.CompactionOutput)this.result.compactionOutput=value==='true';
    else if(position===Position.SampledSequence){
      if(value&&/^\d+$/.test(value)&&Number.isSafeInteger(Number(value)))this.result.sampledSequence=Number(value);
    }else if(isString(position)){
      const text=this.raw===undefined?undefined:decodeJsonText(this.raw);this.raw=undefined;
      if(text)this.result[strings[position]]=text;
      else if(position<Position.Timestamp&&!isScope(position))this.invalid=true;
    }
  }
}
