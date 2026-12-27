import type {Store} from '../../storage/store.js';
import {codexNamespace,type Endpoint,type Peer} from '../../types.js';
import type {CooperationMembership,RoomIntent} from '../../shared/room-model.js';
import {shortRoomMessageId} from './message-ids.js';
import {roomPresentation} from './presentation.js';
import {currentMemberEndpoint} from './member-facts.js';

export interface PendingInboxItem {
  id:string;
  from:string;
  intent?:Exclude<RoomIntent,'message'>;
  addressed?:true;
  reply_expected?:true;
  age_s:number;
}

export interface PendingInboxProjection {
  total:number;
  addressed:number;
  operator?:number;
  items:PendingInboxItem[];
  hint:string;
}

export interface CompactPendingProjection {
  total:number;
  addressed:number;
  operator?:number;
  unchanged:true;
}

export type GatedPendingProjection=PendingInboxProjection|CompactPendingProjection;

export const UNREAD_TIP_LINE_PREFIX='nxbridge tip: unread (';

const DEFAULT_LIMIT=5;


const AGY_PENDING_HINT='arrive at your next step/turn; read_messages(ids) only if needed now';

const AGY_FOREGROUND_HINT='unread room messages waiting. Call receive_messages.';

const CLAUDE_PENDING_HINT='unread room msgs waiting';

const codexPendingHint=(namespace:NonNullable<Endpoint['mcpNamespace']>)=>`unread room msgs waiting; call ${namespace}.receive_messages`;


export function roomPendingProjection(store:Store,peer:Peer,now=Date.now(),limit=DEFAULT_LIMIT,namespace?:Endpoint['mcpNamespace']):PendingInboxProjection|undefined{
  const scope=store.cooperationFor(peer.id);
  if(scope)return scopedRoomPendingProjection(store,peer,scope,now,limit,namespace);
}

export function scopedRoomPendingProjection(store:Store,peer:Peer,scope:CooperationMembership,now=Date.now(),limit=DEFAULT_LIMIT,namespace?:Endpoint['mcpNamespace']):PendingInboxProjection|undefined{
  if(scope.kind!=='room'||scope.paused||!scope.membershipId)return;
  const page=store.rooms.pendingGroupProjection(peer.id,scope.membershipId,limit);
  if(!page.total)return;
  const {alias}=roomPresentation(store,scope.id);
  const items:PendingInboxItem[]=page.items.map(original=>({
    id:shortRoomMessageId(store,scope.id,original.message.id),
    from:alias(original.message.senderId),
    ...(original.message.intent!=='message'?{intent:original.message.intent}:{}),
    ...(original.delivery.addressed?{addressed:true as const}:{}),
    ...(original.replyOpen?{reply_expected:true as const}:{}),
    age_s:Math.max(0,Math.floor((now-original.message.createdAt)/1000)),
  }));
  const hint=peer.host==='agy'?(currentMemberEndpoint(store,peer)?.mode==='agy-foreground'?AGY_FOREGROUND_HINT:AGY_PENDING_HINT):
    peer.host==='claude'?CLAUDE_PENDING_HINT:codexPendingHint(namespace??codexNamespace(currentMemberEndpoint(store,peer)));
  return{total:page.total,addressed:page.addressed,...(page.operator?{operator:page.operator}:{}),items,hint};
}

export function formatPendingHintLine(projection:PendingInboxProjection):string{
  const summary=projection.items.map(item=>{
    const tags=[item.intent,item.reply_expected?'reply':undefined].filter(Boolean);
    return`${item.id} from ${item.from} (${item.age_s}s${tags.length?', '+tags.join('/'):''})`;
  }).join(', ');
  const parts=[
    projection.addressed?`${projection.addressed} addressed`:undefined,
    projection.operator?`${projection.operator} op`:undefined,
  ].filter(Boolean);
  const counts=parts.length?`${parts.join(', ')}/${projection.total} total`:`${projection.total} total`;

  return`unread (${counts}): ${summary}`;
}


export function codexRoomHookPointer(store:Store,roomId:string,page:ReturnType<Store['rooms']['pendingGroupProjection']>,endpoint:Endpoint){
  const prefixes:string[]=[];
  return (taken:number,budget:number):string|undefined=>{
    const count=page.total-taken;
    if(!count||budget<=0)return;
    const ids=page.items.slice(taken,taken+DEFAULT_LIMIT).map((item,i)=>
      prefixes[taken+i]??=shortRoomMessageId(store,roomId,item.message.id));
    while(ids.length){
      const tip=`nxbridge: ${count} more room messages not shown (${ids.join(', ')}); call ${codexNamespace(endpoint)}.receive_messages.`;
      if(Buffer.byteLength(tip)<=budget)return tip;
      ids.pop();
    }
  };
}

function isPendingProjection(value:unknown):value is PendingInboxProjection{
  return !!value&&typeof value==='object'&&typeof (value as PendingInboxProjection).total==='number'&&Array.isArray((value as PendingInboxProjection).items);
}


export class PendingProjectionGate {
  private scope?:string;
  private signature?:string;

  reset():void{
    this.scope=undefined;
    this.signature=undefined;
  }

  apply(scope:string,projection:unknown):GatedPendingProjection|unknown{
    if(!isPendingProjection(projection))return projection;
    const signature=JSON.stringify([
      projection.total,
      projection.addressed,
      projection.operator??0,
      projection.hint,
      projection.items.map(item=>[item.id,item.from,item.addressed?1:0,item.reply_expected?1:0,item.intent??'']),
    ]);
    if(this.scope===scope&&this.signature===signature){
      return{
        total:projection.total,
        addressed:projection.addressed,
        ...(projection.operator?{operator:projection.operator}:{}),
        unchanged:true as const,
      };
    }
    this.scope=scope;
    this.signature=signature;
    return projection;
  }
}
