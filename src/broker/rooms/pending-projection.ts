import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import type {RoomIntent} from '../../shared/room-model.js';
import {shortRoomMessageId} from './message-ids.js';
import {roomAlias} from './presentation.js';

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

const CLAUDE_PENDING_HINT='unread room msgs waiting';

const CODEX_PENDING_HINT='unread room msgs waiting; call receive_messages';


export function roomPendingProjection(store:Store,peer:Peer,now=Date.now(),limit=DEFAULT_LIMIT):PendingInboxProjection|undefined{
  const scope=store.cooperationFor(peer.id);
  if(scope?.kind!=='room'||scope.paused||!scope.membershipId)return;
  const page=store.rooms.pendingGroupProjection(peer.id,scope.membershipId,limit);
  if(!page.total)return;
  const items:PendingInboxItem[]=page.items.map(original=>({
    id:shortRoomMessageId(store,scope.id,original.message.id),
    from:roomAlias(store,scope.id,original.message.senderId),
    ...(original.message.intent!=='message'?{intent:original.message.intent}:{}),
    ...(original.delivery.addressed?{addressed:true as const}:{}),
    ...(original.delivery.replyRequired?{reply_expected:true as const}:{}),
    age_s:Math.max(0,Math.floor((now-original.message.createdAt)/1000)),
  }));
  const hint=peer.host==='agy'?AGY_PENDING_HINT:peer.host==='claude'?CLAUDE_PENDING_HINT:CODEX_PENDING_HINT;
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


export function codexRoomHookPointer(store:Store,roomId:string,page:ReturnType<Store['rooms']['pendingGroupProjection']>,taken:number,budget:number):string|undefined{
  const count=page.total-taken;
  if(!count)return;
  const ids=page.items.slice(taken,taken+DEFAULT_LIMIT).map(item=>shortRoomMessageId(store,roomId,item.message.id));
  while(ids.length){
    const tip=`nxbridge: ${count} more room messages not shown (${ids.join(', ')}); call receive_messages.`;
    if(Buffer.byteLength(tip)<=budget)return tip;
    ids.pop();
  }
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
      projection.items.map(item=>[item.id,item.addressed?1:0,item.reply_expected?1:0,item.intent??'']),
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
