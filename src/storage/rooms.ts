import {createHash,randomUUID} from 'node:crypto';
import type {DeliveryScope} from './effect-scope.js';
import type {DatabaseSync} from 'node:sqlite';
import {BridgeError,legacyPairExitError} from '../shared/errors.js';
import {validateMessageText} from '../shared/message-content.js';
import type {Pair} from '../types.js';
import {PASSIVE_ROOM_COPY_SQL,type CooperationMembership,type Room,type RoomAcceptance,type RoomDelivery,type RoomDeliveryKey,type RoomDeliveryState,type RoomKind,type RoomMember,type RoomMessage,
  type RoomSend,type RoomTopic,type RoomTopicRelease,type RoomResolution,type RoomReplyResolution} from '../shared/room-model.js';
import {RoomTopics} from './room-topics.js';
import {RoomFollowups} from './room-followup.js';
import {endAddressedWaits} from './room-busy.js';
import {MediaLedger,messageAttachmentsProjection} from './media.js';
import {messageIdPrefix} from './message-id-prefix.js';
import {observedRows,sqliteText,statement} from './sql-statements.js';
import {waitingQuestionSql} from './question-state.js';
import {writeSetting} from './settings.js';
import {endpointMayBeActive,roomOutboundCandidate} from './schema-rooms.js';
import {closedClaimDeadline,closedClaimWaitMs,pastDeliveryJoin,visibleDelivery} from './room-past-delivery.js';
import {openRoomReply,unsettledRoomReply,roomTopicOpen,linkedPickupReply,roomReplyKey,replyClosure,type RoomReplyFact} from './room-reply-facts.js';

type Row=Record<string,unknown>;
type Transaction=<T>(fn:()=>T)=>T;
export type RoomPendingMessage=Pick<RoomMessage,'id'|'roomId'|'senderId'|'senderMembershipId'|'order'|'topicId'|'intent'|'broadcast'|'inReplyTo'|'createdAt'|'contentType'>;
export interface RoomPendingActivity {message:RoomPendingMessage;delivery:RoomDelivery}
export interface OutstandingDeliveryFact {id:string;state:'accepted'|'unknown';createdAt:number;recipientId?:string}
export type RoomOutboundBucket='accepted'|'topic_held'|'sending'|'runtimeQueued'|'held'|'unknown'|'awaiting_reply';
export type RoomOutboundActiveKind='initial_offer'|'midturn_offer'|'midturn_observed';
export interface RoomOutboundActiveCopy {
  messageId:string;topicId?:string;attempts:number;epoch:string;kind:RoomOutboundActiveKind;
}
export interface RoomOutboundActiveDelivery {
  membershipId:string;copies:readonly RoomOutboundActiveCopy[];
}
export interface RoomOutboundCopy {
  messageId:string;topicId:string|null;peerId:string;membershipId:string;addressed:0|1;
  replyRequired:0|1;replyOpen:0|1;repliedAt:number|null;replyMessageId:string|null;completed:0|1;
  state:RoomDeliveryState;eligibility:'ready'|'deferred';attempts:number;epoch:string|null;activeDelivery:RoomOutboundActiveKind|null;resolution?:RoomReplyResolution;
}
export interface RoomOutboundFacts {
  recent:RoomOutboundCopy[];
  totals:{peerId:string;bucket:RoomOutboundBucket;count:number}[];
  activeTotals?:{peerId:string;offered:number;observed:number}[];
}
export interface RoomReplyDuty {
  messageId:string;roomId:string;owingMemberId:string;owingMembershipId:string;waitingMemberId:string;waitingMembershipId:string;
  closure:number;observedAt:number;
}
const pendingDeliverySource=(groupOnly:boolean)=>`FROM message_recipients d
  JOIN room_members rm ON rm.id=d.membership_id AND rm.left_at IS NULL
  JOIN rooms r ON r.id=d.room_id AND r.archived=0 AND r.paused=0 ${groupOnly?"AND r.kind='room'":''}
  JOIN room_messages m ON m.id=d.message_id WHERE d.eligibility='ready' AND d.state='accepted'`;
const unsettledSource=`FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
  WHERE d.membership_id=? AND d.state IN ('sending','runtimeQueued','held','unknown')`;
const replyDutySource=`FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
  JOIN room_members owing ON owing.id=d.membership_id AND owing.left_at IS NULL
  JOIN room_members waiting ON waiting.id=m.sender_membership_id AND waiting.left_at IS NULL
  JOIN rooms r ON r.id=d.room_id AND r.archived=0 WHERE ${openRoomReply}`;
const replyCallKey=(senderId:string,actorScope:string,callId:string)=>'roomReplyCall:'+createHash('sha256').update(JSON.stringify([senderId,actorScope,callId])).digest('hex');
interface ReplyCall {roomId:string;membershipId:string;requestKey:string;resolutions:RoomResolution[]}
interface ResolutionTarget {messageId:string;memberId:string;fact:RoomReplyFact;result:RoomResolution}
export interface LegacyDeliveryOrigin {sessionId:string;configHome?:string}
interface LegacyDeliveryRetirement extends LegacyDeliveryOrigin {
  membershipId:string;attempts:number;epoch:string|null;updatedAt:number;promoted?:true;retired?:true;
}
type Retirements=Record<string,LegacyDeliveryRetirement>;
type RetirementClaim=Pick<RoomDelivery,'messageId'|'membershipId'|'attempts'|'epoch'|'updatedAt'>;
interface RetirementUpdate {
  copy:RoomDelivery;origin:LegacyDeliveryOrigin;records:Retirements;previous?:LegacyDeliveryRetirement;
}
export interface RoomPromotionHold {
  message_id:string;member_id:string;state:RoomDeliveryState;reason:'native_pending'|'retirement_unverified';
}
const legacyDeliveryKey=(id:string)=>'roomLegacyDelivery:'+id;

function settingObject<T>(row:Row,key:string):T{
  try{
    const value=JSON.parse(String(row.value));
    if(value&&typeof value==='object'&&!Array.isArray(value))return value;
  }catch{}
  throw new BridgeError('record_invalid','房间状态记录无法解析：'+key);
}
const roomFrom=(row:Row):Room=>({id:row.id as string,kind:row.kind as RoomKind,paused:!!row.paused,archived:!!row.archived,
  createdAt:row.created_at as number,archivedAt:row.archived_at as number|null,revision:row.revision as number});
const memberFrom=(row:Row):RoomMember=>({id:row.id as string,roomId:row.room_id as string,peerId:row.peer_id as string,
  joinedAt:row.joined_at as number,leftAt:row.left_at as number|null});
const pendingMessageFrom=(row:Row):RoomPendingMessage=>({id:row.id as string,roomId:row.room_id as string,senderId:row.sender_id as string,
  senderMembershipId:row.sender_membership_id as string,order:row.accepted_order as number,topicId:row.topic_id as string|null,
  intent:row.intent as RoomMessage['intent'],...(row.broadcast?{broadcast:true}:{}),
  contentType:row.content_type as RoomMessage['contentType'],inReplyTo:(row.original_reply_to??row.in_reply_to) as string|null,
  createdAt:row.created_at as number});
const messageFrom=(row:Row):RoomMessage=>({...pendingMessageFrom(row),body:sqliteText(row.body_bytes),
  attachments:JSON.parse(row.attachment_refs as string) as RoomMessage['attachments'],callId:row.call_id as string,via:row.via as string|null,
  ...(row.reply_source?{replySource:row.reply_source as RoomMessage['replySource']}:{})});
const deliveryFrom=(row:Row):RoomDelivery=>({messageId:row.message_id as string,roomId:row.room_id as string,membershipId:row.membership_id as string,
  peerId:row.peer_id as string,addressed:!!row.addressed,replyRequired:!!row.reply_required,repliedAt:row.replied_at as number|null,
  replyMessageId:row.reply_message_id as string|null,state:row.state as RoomDeliveryState,eligibility:row.eligibility as RoomDelivery['eligibility'],
  attempts:row.attempts as number,epoch:row.delivery_epoch as string|null,evidence:row.evidence as string|null,error:row.error as string|null,updatedAt:row.updated_at as number});
const pendingMessageFields=`m.id,m.sender_id,m.sender_membership_id,m.accepted_order,m.topic_id,m.intent,m.broadcast,
  m.in_reply_to,m.original_reply_to,m.created_at,m.content_type`;
const messageFields=pendingMessageFields+',m.room_id,m.call_id,m.via,m.reply_source,CAST(m.body AS BLOB) AS body_bytes,'+messageAttachmentsProjection;
const visibleMessageSource=` FROM room_messages m
  LEFT JOIN message_recipients d ON d.message_id=m.id AND d.membership_id=?
  WHERE m.room_id=? AND m.id=? AND (m.sender_membership_id=? OR d.eligibility='ready')`;
const absent=()=>new BridgeError('room_missing','房间不存在。');
const membershipChanged=()=>new BridgeError('room_membership_changed','房间成员已变化，请按最新成员名单继续。');
const replyInvalid=(kind:RoomKind,ref:string)=>Object.assign(new BridgeError(kind==='room'?'unknown_reply':'invalid_reply','回复关联必须指向当前房间可回复的消息。'),{room_params:{ref}});
const keyConflict=()=>new BridgeError('idempotency_conflict','同一次工具调用不能改变房间、消息正文或回复约定。');
export function canTransitionDelivery(before:RoomDeliveryState,state:RoomDeliveryState):boolean{
  return before!==state&&before!=='responded'&&!(before==='unknown'&&state==='sending')&&
    !(before==='contextObserved'&&state!=='responded')&&
    !(['refused','expired'].includes(before)&&!['contextObserved','responded'].includes(state))&&
    !(['runtimeQueued','held'].includes(before)&&['accepted','sending','unknown'].includes(state));
}

export class RoomLedger {
  readonly topics:RoomTopics;
  readonly followups:RoomFollowups;
  onAccepted?:(message:RoomMessage,deliveries:readonly RoomDelivery[])=>void;
  onDelivery?:(delivery:RoomDelivery,previous:RoomDeliveryState,effect?:DeliveryScope)=>void;
  onQueueChange?:(peerId:string)=>void;
  onPause?:(peerId:string)=>void;

  onMembershipChange?:(peerId:string)=>void;
  constructor(private db:DatabaseSync,private transaction:Transaction,private media:MediaLedger,
    private legacyContext:(copy:RoomDelivery,requireRetired:boolean)=>LegacyDeliveryOrigin|undefined,
    private onPairResponded:(messageId:string,previous:RoomDeliveryState)=>void,private assertAcquirable:(peerId:string)=>void,
    private activeDeliveryEpochs:(peerId:string)=>{active:Set<string>;proven:Set<string>},
    private expirePair:(copy:RoomDelivery)=>void,followupScope:(peerId:string)=>string|undefined){
    this.followups=new RoomFollowups(db,followupScope);
    this.topics=new RoomTopics(db,transaction,id=>this.onQueueChange?.(id),this.followups);
  }

  private replyFact(messageId:string):RoomReplyFact{
    const row=statement(this.db,'SELECT value FROM settings WHERE key=?').get(roomReplyKey(messageId));
    return row?settingObject<RoomReplyFact>(row,roomReplyKey(messageId)):{};
  }

  savedResolutions(messageId:string):RoomResolution[]|undefined{return this.replyFact(messageId).resolutions;}
  replyPolicy(messageId:string){return this.replyFact(messageId).policy;}


  replyPresentation(copy:RoomDelivery){
    if(!copy.replyRequired)return;
    const row=statement(this.db,`SELECT d.replied_at,rr.value,(${openRoomReply}) AS reply_open
      FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
      JOIN room_members rm ON rm.id=d.membership_id AND rm.left_at IS NULL
      JOIN rooms r ON r.id=d.room_id AND r.archived=0
      LEFT JOIN settings rr ON rr.key='roomReply:'||m.id
      WHERE d.message_id=? AND d.membership_id=?`).get(copy.messageId,copy.membershipId);
    if(!row)return;
    const fact=row.value===null?{}:settingObject<RoomReplyFact>(row,roomReplyKey(copy.messageId));
    return{open:!!row.reply_open,policy:fact.policy,
      resolution:this.replyResolution({...copy,repliedAt:row.replied_at as number|null},fact)};
  }

  replyResolution(delivery:Pick<RoomDelivery,'messageId'|'membershipId'|'replyRequired'|'repliedAt'>,fact?:RoomReplyFact):RoomReplyResolution|undefined{
    if(delivery.repliedAt!==null)return 'answered';
    if(!delivery.replyRequired)return;
    fact??=this.replyFact(delivery.messageId);
    if(fact.bookkeeping?.includes(delivery.membershipId))return 'resolved_without_message';
    if(fact.winner&&fact.winner!==delivery.membershipId)return 'satisfied_by_peer';
    if(fact.withdrawn)return 'withdrawn';
  }

  resolutionReference(roomId:string,memberId:string,message:RoomMessage,mode:'bookkeeping'|'explicit'|'implicit'):'request'|'notice'|undefined{
    if(message.roomId!==roomId||this.membership(roomId,message.senderId)?.id!==message.senderMembershipId)return;
    if(message.senderMembershipId===memberId)return mode==='bookkeeping'?'request':undefined;
    const copy=this.delivery({messageId:message.id,membershipId:memberId});
    if(copy?.eligibility!=='ready')return;
    if(copy.addressed&&copy.replyRequired)return 'request';

    if(mode==='explicit'&&!statement(this.db,'SELECT 1 FROM message_recipients WHERE message_id=? AND reply_required=1 LIMIT 1').get(message.id))
      return 'notice';
  }

  private resolutionTargets(room:Room,sender:RoomMember,ids:readonly string[],addressed:ReadonlyMap<string,boolean>|undefined,
    explicit:boolean):ResolutionTarget[]{
    const targets:ResolutionTarget[]=[],bodyless=!addressed;
    const mode=bodyless?'bookkeeping':explicit?'explicit':'implicit';
    for(const messageId of new Set(ids)){
      const original=this.message(messageId);
      const fail=()=>new BridgeError('reply_resolution_unavailable','此编号的回复义务不属于当前成员，或已经结束。');
      const reference=original&&this.resolutionReference(room.id,sender.id,original,mode);
      if(!original||!reference){if(explicit)throw fail();continue;}
      if(reference==='notice')continue;
      const own=original.senderMembershipId===sender.id;
      const wrongRecipient=addressed&&!addressed.has(original.senderId);
      if(wrongRecipient&&explicit)throw new BridgeError('reply_recipient_required','请将答复同时发给所解决请求的原发件人。');
      const status:RoomResolution['status']=own?'withdrawn':bodyless?'resolved_without_message':'answered';
      const open=statement(this.db,`SELECT 1 FROM room_messages m JOIN message_recipients d ON d.message_id=m.id
        JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
        WHERE m.id=? AND (? IS NULL OR d.membership_id=?) AND ${own?unsettledRoomReply:openRoomReply} LIMIT 1`).get(messageId,own?null:sender.id,own?null:sender.id);
      const fact=this.replyFact(messageId);
      if(!open){
        const closed=original.topicId!==null&&this.topic(original.topicId)?.closedAt!=null;

        const settled=(copy:RoomDelivery)=>copy.replyRequired&&
          (!!this.replyResolution(copy,fact)||copy.state==='responded'||closed);
        const copy=!own&&!bodyless&&this.delivery({messageId,membershipId:sender.id});
        if(!(own?this.deliveries(messageId).some(settled):copy&&settled(copy))){
          if(explicit)throw fail();
          continue;
        }
        targets.push({messageId,memberId:sender.id,fact,result:{message_id:messageId,status:'already_resolved'}});
      }else{
        if(bodyless&&!own&&!(original.topicId===null&&(room.kind==='pair'||this.promotedPairOriginal(room.id,messageId,sender.id))))
          throw new BridgeError('reply_body_required','此请求需要带正文的答复。');
        targets.push({messageId,memberId:sender.id,fact,
          result:{message_id:messageId,status:wrongRecipient?'requester_not_addressed':status}});
      }
    }
    return targets;
  }

  private recordAnswer(messageId:string,membershipId:string,answerId:string,now:number,pairResponse:boolean):void{
    const copy=statement(this.db,`UPDATE message_recipients SET replied_at=?,reply_message_id=?
      WHERE message_id=? AND membership_id=? AND replied_at IS NULL RETURNING state,evidence,error`)
      .get(now,answerId,messageId,membershipId) as Pick<RoomDelivery,'state'|'evidence'|'error'>|undefined;

    if(pairResponse&&(copy?.state==='runtimeQueued'||copy?.state==='contextObserved')){
      const responded=this.transition({messageId,membershipId},'responded',{
        evidence:copy.evidence??undefined,error:copy.error??undefined,now});
      if(responded)this.onPairResponded(messageId,copy.state);
    }
  }

  private applyResolutions(targets:readonly ResolutionTarget[],now:number,answerId?:string,pairResponse=false):RoomResolution[]{
    for(const target of targets){
      const {messageId,memberId,fact,result}=target;
      if(result.status==='already_resolved'||result.status==='requester_not_addressed')continue;
      if(result.status==='answered')this.recordAnswer(messageId,memberId,answerId!,now,pairResponse);
      else if(result.status==='withdrawn')fact.withdrawn=true;
      else (fact.bookkeeping??=[]).push(memberId);
      if(fact.policy==='any'&&result.status!=='withdrawn')fact.winner=memberId;
      if(result.status!=='answered'||fact.winner)writeSetting(this.db,roomReplyKey(messageId),fact);
    }
    return targets.map(target=>target.result);
  }

  resolveOnly(roomId:string,sender:RoomMember,callId:string,actorScope:string,legacyCallId:string,requestKey:string,ids:()=>readonly string[]):RoomResolution[]{
    return this.transaction(()=>{
      const room=this.activeRoom(roomId);
      if(this.membership(roomId,sender.peerId)?.id!==sender.id)throw membershipChanged();
      const key=replyCallKey(sender.peerId,actorScope,callId),legacyKey=replyCallKey(sender.peerId,'',legacyCallId);
      const row=statement(this.db,'SELECT value FROM settings WHERE key=?').get(key)??
        (room.kind==='room'?statement(this.db,'SELECT value FROM settings WHERE key=?').get(legacyKey):undefined);
      if(row){
        const saved=settingObject<ReplyCall>(row,key);
        if(saved.roomId!==roomId||saved.membershipId!==sender.id||saved.requestKey!==requestKey)throw keyConflict();
        return saved.resolutions;
      }
      if(this.messageByCall(sender.peerId,callId,actorScope)||room.kind==='room'&&this.messageByCall(sender.peerId,legacyCallId))throw keyConflict();
      const result=this.applyResolutions(this.resolutionTargets(room,sender,ids(),undefined,true),Date.now());
      if(room.kind==='room')this.followups.withdrawn(roomId,sender.id,result.map(item=>item.message_id));
      this.topics.repliesChanged({messageIds:result.filter(item=>item.status!=='already_resolved').map(item=>item.message_id)});
      writeSetting(this.db,key,{roomId,membershipId:sender.id,requestKey,resolutions:result} satisfies ReplyCall);
      return result;
    });
  }

  assertNoResolutionCall(senderId:string,callId:string,actorScope:string):void{
    if(statement(this.db,'SELECT 1 FROM settings WHERE key=?').get(replyCallKey(senderId,actorScope,callId)))throw keyConflict();
  }

  room(id:string):Room|undefined{
    const row=statement(this.db,'SELECT * FROM rooms WHERE id=?').get(id);
    return row?roomFrom(row):undefined;
  }
  roomFor(peerId:string):Room|undefined{
    const row=statement(this.db,`SELECT r.* FROM room_members m JOIN rooms r ON r.id=m.room_id
      WHERE m.peer_id=? AND m.left_at IS NULL AND r.archived=0`).get(peerId);
    return row?roomFrom(row):undefined;
  }
  cooperationFor(peerId:string):CooperationMembership|undefined{
    const row=observedRows(this.db,'cooperationFor:'+peerId,()=>statement(this.db,`SELECT r.id,r.kind,r.paused,m.id AS membership_id,m.legacy_role FROM room_members m JOIN rooms r ON r.id=m.room_id
      WHERE m.peer_id=? AND m.left_at IS NULL AND r.archived=0`).get(peerId));
    return row?{id:row.id as string,kind:row.kind as RoomKind,paused:!!row.paused,membershipId:row.membership_id as string,
      ...(row.legacy_role?{legacyMember:true as const}:{})}:undefined;
  }
  promotedPairFor(peerId:string):Pair|undefined{
    const row=statement(this.db,`SELECT r.id,r.paused,r.created_at,c.peer_id AS claude,x.peer_id AS codex
      FROM rooms r JOIN room_members c ON c.room_id=r.id AND c.legacy_role='claude' AND c.left_at IS NULL
      JOIN room_members x ON x.room_id=r.id AND x.legacy_role='codex' AND x.left_at IS NULL
      WHERE r.kind='room' AND r.archived=0 AND (c.peer_id=? OR x.peer_id=?)`).get(peerId,peerId);
    return row?{id:row.id as string,claude:row.claude as string,codex:row.codex as string,
      paused:!!row.paused,archived:false,createdAt:row.created_at as number}:undefined;
  }
  activeGroupMembers():string[]{
    return observedRows(this.db,'activeGroupMembers',()=>statement(this.db,`SELECT m.peer_id FROM room_members m JOIN rooms r ON r.id=m.room_id
      WHERE m.left_at IS NULL AND r.archived=0 AND r.kind='room'`).all()).map(row=>row.peer_id as string);
  }
  hasPending(peerId:string,groupOnly=false):boolean{
    return !!statement(this.db,`SELECT 1 ${pendingDeliverySource(groupOnly)} AND d.peer_id=? LIMIT 1`).get(peerId);
  }
  messageIdsStartingWith(roomId:string,prefix:string,limit=2):string[]{
    return this.messageIdPageStartingWith(roomId,prefix,undefined,limit).map(row=>row.id);
  }
  messageIdPageStartingWith(roomId:string,prefix:string,afterOrder:number|undefined,limit:number):{id:string;order:number}[]{
    const match=messageIdPrefix(prefix);

    const rows=statement(this.db,`SELECT id,accepted_order FROM room_messages WHERE room_id=? AND ${match.sql}
      ${afterOrder===undefined?'':'AND accepted_order>?'} ORDER BY +accepted_order LIMIT ?`)
      .all(roomId,...match.params,...(afterOrder===undefined?[]:[afterOrder]),limit);
    return rows.map(row=>({id:row.id as string,order:Number(row.accepted_order)}));
  }
  owedReplies(roomId:string,peerId:string,senderIds:readonly string[]):string[]{
    return statement(this.db,`SELECT m.id ${replyDutySource} AND d.room_id=? AND d.peer_id=?
      AND m.sender_id IN (SELECT value FROM json_each(?)) ORDER BY m.accepted_order DESC LIMIT 2`)
      .all(roomId,peerId,JSON.stringify(senderIds)).map(row=>row.id as string);
  }
  recentVisibleIds(roomId:string,membershipId:string,limit=128,scanLimit=512):string[]{

    return statement(this.db,`SELECT m.id FROM (SELECT id,sender_membership_id,accepted_order FROM room_messages
      WHERE room_id=? ORDER BY accepted_order DESC LIMIT ?) m
      WHERE m.sender_membership_id=? OR EXISTS(SELECT 1 FROM message_recipients d WHERE d.message_id=m.id AND d.membership_id=? AND d.eligibility='ready')
      ORDER BY m.accepted_order DESC LIMIT ?`).all(roomId,scanLimit,membershipId,membershipId,limit).map(row=>row.id as string);
  }
  openTopicOwedReplies(roomId:string,membershipId:string,topicId:string,senderIds:readonly string[],excludeMessageId?:string|null):{id:string;senderId:string}[]{
    if(!senderIds.length)return[];
    return statement(this.db,`SELECT d.message_id,m.sender_id FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
      WHERE d.room_id=? AND d.membership_id=? AND m.topic_id=? AND ${openRoomReply}
      AND m.sender_id IN (SELECT value FROM json_each(?))
      ${excludeMessageId?'AND d.message_id<>?':''}
      ORDER BY m.accepted_order DESC LIMIT 5`)
      .all(roomId,membershipId,topicId,JSON.stringify(senderIds),...(excludeMessageId?[excludeMessageId]:[]))
      .map(row=>({id:row.message_id as string,senderId:row.sender_id as string}));
  }
  replyDuties(selector:{owingMemberId?:string;waitingMemberId?:string}):RoomReplyDuty[]{
    const clauses:string[]=[],params:string[]=[];
    if(selector.owingMemberId){clauses.push('d.peer_id=?');params.push(selector.owingMemberId);}
    if(selector.waitingMemberId){clauses.push('m.sender_id=?');params.push(selector.waitingMemberId);}
    return statement(this.db,`SELECT m.id,d.room_id,d.peer_id,d.membership_id,d.updated_at,m.sender_id,m.sender_membership_id,${replyClosure} AS closure
      ${replyDutySource} AND r.kind='room' AND d.state='contextObserved'${clauses.length?' AND '+clauses.join(' AND '):''}
      ORDER BY m.accepted_order`).all(...params).map(row=>({messageId:row.id as string,roomId:row.room_id as string,
        owingMemberId:row.peer_id as string,owingMembershipId:row.membership_id as string,observedAt:Number(row.updated_at),
        waitingMemberId:row.sender_id as string,waitingMembershipId:row.sender_membership_id as string,closure:Number(row.closure)}));
  }
  list(archived=false):Room[]{
    return statement(this.db,'SELECT * FROM rooms WHERE archived=? ORDER BY created_at,rowid').all(Number(archived)).map(roomFrom);
  }
  activeGroups():Room[]{
    return statement(this.db,"SELECT * FROM rooms WHERE archived=0 AND kind='room' ORDER BY created_at,rowid").all().map(roomFrom);
  }
  hasHistory(peerId:string):boolean{
    return !!statement(this.db,'SELECT 1 FROM room_members WHERE peer_id=? LIMIT 1').get(peerId);
  }

  hasPreviousMembership(peerId:string,membershipId?:string|null):boolean{
    return !!statement(this.db,`SELECT 1 FROM room_members WHERE peer_id=? AND id IS NOT ?
      UNION ALL SELECT 1 FROM settings WHERE key='formerMember:'||? LIMIT 1`).get(peerId,membershipId??null,peerId);
  }

  legacyMembershipCurrent(peerId:string,room:CooperationMembership|undefined,at?:number,roomId?:string):boolean{
    if(roomId&&roomId!==room?.id)return false;
    if(!room)return !this.hasPreviousMembership(peerId);
    const previous=roomId?statement(this.db,`SELECT 1 FROM room_members WHERE peer_id=? AND room_id=? AND id<>? LIMIT 1`)
      .get(peerId,roomId,room.membershipId):this.hasPreviousMembership(peerId,room.membershipId);
    if(!previous)return true;

    const member=this.membership(room.id,peerId);
    return !!member&&at!==undefined&&at>member.joinedAt;
  }

  recordSettlement(membershipId:string):void{
    const now=Date.now();
    statement(this.db,`INSERT INTO settings(key,value,updated_at)
      SELECT 'membershipSettled:'||m.id,?,? FROM room_members m JOIN rooms r ON r.id=m.room_id
      WHERE m.id=? AND (m.left_at IS NOT NULL OR r.archived=1)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(String(now),now,membershipId);
  }
  members(roomId:string,includeLeft=false):RoomMember[]{
    if(includeLeft)return statement(this.db,'SELECT * FROM room_members WHERE room_id=? ORDER BY rowid').all(roomId).map(memberFrom);
    const rows=observedRows(this.db,'roomMembers:'+roomId,()=>statement(this.db,
      'SELECT * FROM room_members WHERE room_id=? AND left_at IS NULL AND EXISTS(SELECT 1 FROM rooms WHERE id=room_id AND archived=0) ORDER BY rowid').all(roomId));
    return rows.map(memberFrom);
  }

  pendingQuestionMemberships(roomId:string):Set<string>{
    const rows=statement(this.db,`SELECT q.from_membership_id,q.to_membership_id FROM questions q
      JOIN room_members f ON f.id=q.from_membership_id AND f.left_at IS NULL
      JOIN room_members t ON t.id=q.to_membership_id AND t.left_at IS NULL
      JOIN rooms r ON r.id=q.pair_id AND r.archived=0
      WHERE q.pair_id=? AND ${waitingQuestionSql}`).all(roomId);
    return new Set(rows.flatMap(row=>[row.from_membership_id as string,row.to_membership_id as string]));
  }
  leftMemberships(peerId:string):RoomMember[]{
    return statement(this.db,'SELECT * FROM room_members WHERE peer_id=? AND left_at IS NOT NULL ORDER BY left_at DESC').all(peerId).map(memberFrom);
  }

  membership(roomId:string,peerId:string):RoomMember|undefined{
    const row=statement(this.db,'SELECT * FROM room_members WHERE room_id=? AND peer_id=? AND left_at IS NULL').get(roomId,peerId);
    return row?memberFrom(row):undefined;
  }
  originalMember(membershipId:string):RoomMember|undefined{
    const row=statement(this.db,'SELECT * FROM room_members WHERE id=?').get(membershipId);
    return row?memberFrom(row):undefined;
  }
  previousMembers(peerId:string):RoomMember[]{
    return statement(this.db,`SELECT DISTINCT candidate.* FROM room_members own
      JOIN room_members candidate ON candidate.room_id=own.room_id AND candidate.peer_id<>own.peer_id
      JOIN rooms r ON r.id=own.room_id
      WHERE own.peer_id=? AND (candidate.left_at IS NOT NULL OR r.archived=1)
        AND (own.left_at IS NULL OR candidate.joined_at<=own.left_at)
        AND (candidate.left_at IS NULL OR own.joined_at<=candidate.left_at)
      ORDER BY coalesce(candidate.left_at,r.archived_at) DESC,candidate.joined_at DESC`).all(peerId).map(memberFrom);
  }
  create(peerIds:readonly string[],options:{kind?:RoomKind;id?:string;now?:number}={}):Room{
    const kind=options.kind??'room',id=options.id??randomUUID(),now=options.now??Date.now();
    return this.transaction(()=>{
      if(!peerIds.length||new Set(peerIds).size!==peerIds.length||kind==='pair'&&peerIds.length!==2)throw membershipChanged();
      for(const peerId of peerIds)this.requireAvailable(peerId,kind);
      statement(this.db,'INSERT INTO rooms(id,kind,created_at) VALUES(?,?,?)').run(id,kind,now);
      for(const peerId of peerIds)this.addMember(id,peerId,now);
      for(const peerId of peerIds)this.onMembershipChange?.(peerId);
      return this.room(id)!;
    });
  }
  private requireAvailable(peerId:string,kind:RoomKind='room'):void{
    if(this.roomFor(peerId))throw new BridgeError(kind==='room'?'room_member_busy':'pair_exists','该成员已参加另一个活动房间。');
    this.assertAcquirable(peerId);
  }
  private addMember(roomId:string,peerId:string,now:number):RoomMember{
    const id=randomUUID();
    statement(this.db,'INSERT INTO room_members(id,room_id,peer_id,joined_at) VALUES(?,?,?,?)').run(id,roomId,peerId,now);
    return{id,roomId,peerId,joinedAt:now,leftAt:null};
  }
  join(roomId:string,peerId:string,expectedRevision?:number,now=Date.now()):RoomMember{
    return this.transaction(()=>{
      const room=this.activeRoom(roomId,expectedRevision),existing=this.membership(roomId,peerId);
      if(existing)return existing;
      this.requireAvailable(peerId);
      if(room.kind==='pair')this.preparePairPromotion(room,'join');
      const member=this.addMember(roomId,peerId,now);
      statement(this.db,"UPDATE rooms SET kind='room',revision=revision+1 WHERE id=?").run(room.id);
      for(const current of this.members(roomId))this.onMembershipChange?.(current.peerId);
      return member;
    });
  }
  promotePair(pairId:string,peerId:string,expectedRevision:number):Room{
    return this.transaction(()=>{
      const pair=this.activeRoom(pairId,expectedRevision);
      if(pair.kind!=='pair'||this.membership(pairId,peerId))throw membershipChanged();
      this.join(pairId,peerId,expectedRevision);
      return this.room(pairId)!;
    });
  }
  private retirements(messageId:string,row?:Row):Retirements{
    const key=legacyDeliveryKey(messageId);
    row??=statement(this.db,'SELECT value FROM settings WHERE key=?').get(key);
    if(!row)return{};
    const saved=settingObject<LegacyDeliveryRetirement|Retirements>(row,key);
    return typeof saved.membershipId==='string'?{[saved.membershipId]:saved as LegacyDeliveryRetirement}:saved as Retirements;
  }
  private savedRetirement(copy:RetirementClaim,records=this.retirements(copy.messageId)):LegacyDeliveryRetirement|undefined{
    const saved=records[copy.membershipId];
    if(saved?.membershipId===copy.membershipId&&saved.attempts===copy.attempts&&saved.epoch===copy.epoch&&saved.updatedAt===copy.updatedAt)return saved;
  }

  clearUnknownProofs(copy:RoomDelivery):void{
    const saved=this.retirements(copy.messageId);
    if(saved[copy.membershipId]){
      delete saved[copy.membershipId];
      writeSetting(this.db,legacyDeliveryKey(copy.messageId),Object.keys(saved).length?saved:null);
    }
    const key='codexRefreshAccepted:'+copy.peerId,row=statement(this.db,'SELECT value FROM settings WHERE key=?').get(key);
    if(!row)return;
    const accepted=settingObject<{membershipId:string;copies:Record<string,unknown>}>(row,key);
    if(accepted.membershipId===copy.membershipId&&accepted.copies[copy.messageId]){
      delete accepted.copies[copy.messageId];
      writeSetting(this.db,key,Object.keys(accepted.copies).length?accepted:null);
    }
  }
  recordVerifiedRetirement(copy:RoomDelivery,origin:LegacyDeliveryOrigin):void{
    const records=this.retirements(copy.messageId),previous=this.savedRetirement(copy,records);
    if(previous?.promoted&&previous.sessionId!==origin.sessionId)return;
    this.saveRetirement({copy,origin,records,previous},{retired:true});
    this.markPastDelivery(copy);
  }
  private markPastDelivery(copy:RoomDelivery,now=Date.now()):void{
    const key='roomPastDelivery:'+copy.messageId;
    const row=statement(this.db,'SELECT value FROM settings WHERE key=?').get(key);
    let past:Record<string,unknown>={};
    if(row)try{past=settingObject(row,key);}catch{                        }
    past[copy.membershipId]=copy.state==='sending'
      ?{claim:[copy.attempts,copy.epoch],deadline:now+closedClaimWaitMs}
      :[copy.attempts,copy.epoch,copy.updatedAt];
    writeSetting(this.db,key,past);
  }
  recordClosedGeneration(membershipId:string,peerId:string,epoch:string,bindingEpoch?:string):void{
    this.transaction(()=>{
      const {active}=this.activeDeliveryEpochs(peerId);
      const closed=[epoch,bindingEpoch].filter((id):id is string=>!!id&&!active.has(id));
      if(!closed.length)return;
      const rows=statement(this.db,`SELECT d.* FROM message_recipients d WHERE d.membership_id=? AND d.peer_id=?
        AND d.delivery_epoch IN (?,?) AND d.state IN ('sending','unknown') AND ${visibleDelivery}`).all(membershipId,peerId,closed[0]!,closed[1]??null);

      const now=Date.now();
      for(const row of rows)this.markPastDelivery(deliveryFrom(row),now);
    });
  }

  closedDeadline(messageId:string,membershipId?:string):number|undefined{

    const row=statement(this.db,`SELECT ${closedClaimDeadline} AS deadline FROM message_recipients d${pastDeliveryJoin}
      WHERE d.message_id=?${membershipId?' AND d.membership_id=?':''} AND d.state='sending'`).get(messageId,...(membershipId?[membershipId]:[]));
    return (row?.deadline??undefined) as number|undefined;
  }
  expireClosedClaims(membershipId?:string,now=Date.now()):void{

    const due=statement(this.db,`SELECT d.*,r.kind FROM message_recipients d${pastDeliveryJoin}
      CROSS JOIN rooms r ON r.id=d.room_id WHERE d.state='sending' AND ${closedClaimDeadline}<=?
      ${membershipId?'AND d.membership_id=?':''}
      AND (r.kind<>'pair' OR NOT EXISTS (
        SELECT 1 FROM room_messages m JOIN peers p ON p.id IN (m.sender_id,d.peer_id)
        LEFT JOIN peers root ON root.id=CASE WHEN json_valid(p.data) THEN json_extract(p.data,'$.rootPeerId') END
        WHERE m.id=d.message_id AND CASE WHEN json_valid(p.data) THEN
          json_extract(p.data,'$.enabled')=0 OR (json_extract(p.data,'$.rootPeerId') IS NOT NULL AND
            (root.id IS NULL OR CASE WHEN json_valid(root.data) THEN json_extract(root.data,'$.enabled')=0 END))
        END))`).all(now,...(membershipId?[membershipId]:[]));
    for(const row of due){
      const copy=deliveryFrom(row);
      if(row.kind==='pair')this.expirePair(copy);
      else this.transition(copy,'unknown',{expected:copy,now,error:'原端点关闭后未收到提交结果，需要核对原生历史'});
    }
  }

  closureCandidates():{files:string[];successors:string[]}{
    const files:string[]=[],successors:string[]=[];
    const rows=statement(this.db,`SELECT d.peer_id,p.host,MAX(EXISTS (
        SELECT 1 FROM endpoints ep WHERE ep.peer_id=d.peer_id AND ep.epoch<>d.delivery_epoch AND ${endpointMayBeActive}
          AND CASE WHEN json_valid(ep.data) THEN json_extract(ep.data,'$.bindingEpoch') IS NOT d.delivery_epoch ELSE 1 END
      )) AS successor FROM message_recipients d
      CROSS JOIN room_members member ON member.id=d.membership_id AND member.left_at IS NULL
      JOIN rooms r ON r.id=d.room_id AND r.archived=0
      CROSS JOIN peers p ON p.id=d.peer_id
      WHERE d.state IN ('sending','unknown') AND d.eligibility='ready' AND d.delivery_epoch IS NOT NULL
        AND ${visibleDelivery} GROUP BY d.peer_id HAVING p.host='agy' OR successor`).all();
    for(const row of rows){
      if(row.host==='agy')files.push(String(row.peer_id));
      if(row.successor)successors.push(String(row.peer_id));
    }
    return{files,successors};
  }

  reconcilePastDeliveries(change?:{peerId:string;messageId:string;state:'unknown'|'contextObserved'|'responded'}|{peerId:string;state:'patrol'}):void{

    const filter=!change?'':change.state==='patrol'?' AND d.peer_id=?':change.state==='unknown'?' AND d.peer_id=? AND d.message_id=?':
      ` AND d.peer_id=? AND d.delivery_epoch<>(SELECT seen.delivery_epoch FROM message_recipients seen
        WHERE seen.message_id=? AND seen.membership_id=d.membership_id)`;

    const candidates=statement(this.db,`SELECT d.*,m.accepted_order${change?'':',legacy.value'} FROM message_recipients d
      CROSS JOIN room_messages m ON m.id=d.message_id
      JOIN room_members member ON member.id=d.membership_id AND member.left_at IS NULL
      JOIN rooms r ON r.id=d.room_id AND r.archived=0
      ${change?'':"LEFT JOIN settings legacy ON d.state='unknown' AND legacy.key='roomLegacyDelivery:'||d.message_id"}
      WHERE d.state IN ('sending','unknown') AND d.eligibility='ready'${filter} AND ${visibleDelivery}
      ORDER BY m.accepted_order`)
      .all(...(!change?[]:change.state==='patrol'?[change.peerId]:[change.peerId,change.messageId]));
    const observed=new Map<string,{order?:number;active:Set<string>;proven:Set<string>}>(),now=Date.now();
    for(const row of candidates){
      const copy=deliveryFrom(row);
      if(!change&&row.value!==null){
        let retired=false;
        try{retired=this.savedRetirement(copy,this.retirements(copy.messageId,row))?.retired===true;}
        catch(error){if(!(error instanceof BridgeError&&error.code==='record_invalid'))throw error;}
        if(retired){this.markPastDelivery(copy,now);continue;}
      }
      if(!copy.epoch)continue;
      let proof=observed.get(copy.membershipId);
      if(!proof){
        proof=this.activeDeliveryEpochs(copy.peerId);
        observed.set(copy.membershipId,proof);
      }
      if(proof.active.has(copy.epoch)||!proof.proven.size)continue;
      if(proof.order===undefined){
        const latest=statement(this.db,`SELECT m.accepted_order FROM room_messages m
          CROSS JOIN message_recipients d ON d.message_id=m.id AND d.membership_id=?
          WHERE m.room_id=? AND m.accepted_order>? AND d.state IN ('contextObserved','responded') AND d.eligibility='ready'
            AND d.delivery_epoch IN (SELECT value FROM json_each(?))
          ORDER BY m.accepted_order DESC LIMIT 1`).get(copy.membershipId,copy.roomId,Number(row.accepted_order),JSON.stringify([...proof.proven]));
        proof.order=latest?Number(latest.accepted_order):0;
      }
      if(proof.order>Number(row.accepted_order))this.markPastDelivery(copy,now);
    }
  }
  isRetiredUnknown(copy:RoomDelivery,sessionId:string|null):boolean{
    const saved=this.savedRetirement(copy);
    return copy.state==='unknown'&&!!sessionId&&saved?.retired===true&&saved.sessionId===sessionId;
  }
  retainedUnknownFacts(membershipId:string,sessionId:string|null,limit=5):{ids:string[];total:number}{

    const rows=statement(this.db,`SELECT d.message_id,d.attempts,d.delivery_epoch,d.updated_at,s.value
      FROM message_recipients d JOIN settings s ON s.key='roomLegacyDelivery:'||d.message_id
      WHERE d.membership_id=? AND d.state='unknown' ORDER BY d.rowid`).iterate(membershipId);
    const ids:string[]=[];
    let total=0;
    for(const row of rows){
      const messageId=row.message_id as string;
      const saved=this.savedRetirement({messageId,membershipId,attempts:row.attempts as number,
        epoch:row.delivery_epoch as string|null,updatedAt:row.updated_at as number},this.retirements(messageId,row));
      if(!sessionId||saved?.retired!==true||saved.sessionId!==sessionId)continue;
      if(total<limit)ids.push(messageId);
      total++;
    }
    return{ids,total};
  }
  private saveRetirement({copy,origin,records,previous}:RetirementUpdate,flags:{promoted?:true;retired?:true}):void{

    const source=previous?.promoted?{sessionId:previous.sessionId,configHome:previous.configHome}:
      {sessionId:origin.sessionId,configHome:origin.configHome??previous?.configHome};
    records[copy.membershipId]={...previous,...source,membershipId:copy.membershipId,attempts:copy.attempts,epoch:copy.epoch,updatedAt:copy.updatedAt,...flags};
    writeSetting(this.db,legacyDeliveryKey(copy.messageId),records);
  }
  private promotionPlan(roomId:string,mode:'join'|'adopt'='adopt'):{hold?:RoomPromotionHold;preserved:RetirementUpdate[]}{
    const preserved:RetirementUpdate[]=[];
    for(const row of statement(this.db,`SELECT d.*,s.value FROM message_recipients d JOIN room_members m ON m.id=d.membership_id
      LEFT JOIN settings s ON d.state<>'sending' AND s.key='roomLegacyDelivery:'||d.message_id
      WHERE d.room_id=? AND m.left_at IS NULL AND d.state IN ('sending','runtimeQueued','held','unknown') ORDER BY d.rowid`).iterate(roomId)){
      const copy=deliveryFrom(row);
      const nativePending=copy.state==='sending'||copy.state==='runtimeQueued';
      const records=row.value===null?{}:this.retirements(copy.messageId,row),previous=this.savedRetirement(copy,records);
      let origin=copy.state==='sending'?undefined:previous??this.legacyContext(copy,true);
      if(!origin&&mode==='join'&&copy.state==='unknown'&&!statement(this.db,"SELECT 1 FROM settings WHERE key=? AND value<>'null'").get('claudeApproval:'+copy.messageId)){

        origin=this.legacyContext(copy,false);
      }
      if(!origin)return{hold:{message_id:copy.messageId,member_id:copy.peerId,state:copy.state,reason:nativePending?'native_pending':'retirement_unverified'},preserved:[]};
      preserved.push({copy,origin,records,previous});
    }
    return{preserved};
  }
  promotionHold(roomId:string,mode:'join'|'adopt'='adopt'):RoomPromotionHold|undefined{return this.promotionPlan(roomId,mode).hold;}
  private preparePairPromotion(room:Room,mode:'join'|'adopt'='adopt'):void{
    const {hold,preserved}=this.promotionPlan(room.id,mode);
    if(hold)throw new BridgeError('room_promotion_pending',`旧原生投递 ${hold.message_id} 仍为 ${hold.state}，`+
      (hold.reason==='native_pending'?'仍在提交或入队，待原生确认。':'尚无证据确认原投递上下文已退役，暂不升级。'));

    for(const update of preserved)this.saveRetirement(update,{promoted:true});

    statement(this.db,`UPDATE room_members SET legacy_role=(SELECT p.host FROM peers p WHERE p.id=room_members.peer_id)
      WHERE room_id=? AND left_at IS NULL`).run(room.id);
  }
  adoptPair(pairId:string,expectedRevision:number):Room{
    return this.transaction(()=>{
      const room=this.activeRoom(pairId,expectedRevision);
      if(room.kind!=='pair')throw membershipChanged();
      this.preparePairPromotion(room);
      statement(this.db,"UPDATE rooms SET kind='room',revision=revision+1 WHERE id=?").run(room.id);
      for(const current of this.members(room.id))this.onMembershipChange?.(current.peerId);
      return this.room(room.id)!;
    });
  }

  legacyCodexDeliveries(peerId?:string,messageId?:string):{copy:RoomDelivery;origin:LegacyDeliveryOrigin;createdAt:number}[]{
    return statement(this.db,`SELECT d.*,m.created_at,s.value FROM message_recipients d
      JOIN settings s ON s.key='roomLegacyDelivery:'||d.message_id
      JOIN room_messages m ON m.id=d.message_id JOIN rooms r ON r.id=d.room_id AND r.kind='room'
      JOIN room_members member ON member.id=d.membership_id AND member.legacy_role='codex'
      WHERE d.state IN ('unknown','held','runtimeQueued')${peerId?' AND d.peer_id=?':''}${messageId?' AND d.message_id=?':''}`)
      .all(...(peerId?[peerId]:[]),...(messageId?[messageId]:[])).flatMap(row=>{
      const copy=deliveryFrom(row),origin=this.savedRetirement(copy,this.retirements(copy.messageId,row));
      return origin?.promoted?[{copy,origin,createdAt:Number(row.created_at)}]:[];
    });
  }
  observeLegacyCodexDelivery(peerId:string,sessionId:string,messageId:string,evidence:string,expected?:Pick<RoomDelivery,'attempts'|'epoch'>):boolean{
    const legacy=this.legacyCodexDeliveries(peerId,messageId).find(({origin})=>origin.sessionId===sessionId);
    return !!legacy&&!!this.transition(legacy.copy,'contextObserved',{expected:expected??legacy.copy,evidence,historyOnly:true});
  }

  legacyClaudeDelivery(peerId:string,sessionId:string,bindingEpoch:string,messageId:string){
    const row=statement(this.db,`SELECT d.*,m.sender_id,r.kind FROM message_recipients d
      JOIN room_messages m ON m.id=d.message_id JOIN rooms r ON r.id=d.room_id
      JOIN room_members member ON member.id=d.membership_id
      WHERE d.message_id=? AND d.peer_id=? AND d.delivery_epoch=? AND d.attempts>0 AND d.eligibility='ready'
        AND d.state IN ('unknown','held','runtimeQueued','refused')
        AND (r.kind='pair' AND r.archived=1 OR r.kind='room' AND member.legacy_role='claude')`)
      .get(messageId,peerId,bindingEpoch);
    if(!row)return;
    const copy=deliveryFrom(row);
    if(row.kind==='pair'){
      if(this.legacyContext(copy,false)?.sessionId!==sessionId)return;
    }else{
      const origin=this.savedRetirement(copy);
      if(!origin?.promoted||origin.sessionId!==sessionId)return;
    }
    return{copy,senderId:row.sender_id as string};
  }
  leave(roomId:string,peerId:string,expectedRevision?:number,now=Date.now()):RoomMember|undefined{
    return this.transaction(()=>{
      if(this.activeRoom(roomId,expectedRevision).kind==='pair')throw legacyPairExitError(roomId);
      const member=this.membership(roomId,peerId);
      if(!member)return undefined;
      statement(this.db,'UPDATE room_members SET left_at=? WHERE id=?').run(now,member.id);
      statement(this.db,`UPDATE message_recipients SET eligibility='cancelled',updated_at=?
        WHERE membership_id=? AND state='accepted'`).run(now,member.id);
      statement(this.db,"UPDATE message_recipients SET state='unknown',updated_at=? WHERE membership_id=? AND state='sending'").run(now,member.id);
      statement(this.db,'UPDATE rooms SET revision=revision+1 WHERE id=?').run(roomId);
      this.topics.repliesChanged({roomId});
      this.onMembershipChange?.(peerId);

      for(const current of this.members(roomId))this.onMembershipChange?.(current.peerId);
      this.onQueueChange?.(peerId);
      return{...member,leftAt:now};
    });
  }
  private activeRoom(id:string,expectedRevision?:number):Room{
    const room=this.room(id);
    if(!room)throw absent();
    if(room.archived||expectedRevision!==undefined&&room.revision!==expectedRevision)throw membershipChanged();
    return room;
  }
  archive(id:string,now=Date.now(),freezePair=false):Room{
    return this.transaction(()=>{
      const room=this.room(id);if(!room)throw absent();
      if(!room.archived){
        const members=this.members(id);
        for(const member of members)this.onQueueChange?.(member.peerId);
        statement(this.db,'UPDATE rooms SET archived=1,archived_at=?,revision=revision+1 WHERE id=?').run(now,id);
        if(room.kind==='room'||!freezePair)
          statement(this.db,"UPDATE message_recipients SET state='unknown',updated_at=? WHERE room_id=? AND state='sending'").run(now,id);
        if(room.kind==='room'){
          statement(this.db,`UPDATE message_recipients SET eligibility='cancelled',updated_at=?
            WHERE room_id=? AND state='accepted'`).run(now,id);
          statement(this.db,'UPDATE room_members SET left_at=? WHERE room_id=? AND left_at IS NULL').run(now,id);
        }
        for(const member of members)this.onMembershipChange?.(member.peerId);
      }
      return this.room(id)!;
    });
  }
  restore(id:string):Room{
    return this.transaction(()=>{
      const room=this.room(id);if(!room)throw absent();
      if(!room.archived)return room;
      if(room.kind==='room')throw membershipChanged();
      for(const member of this.members(id,true)){
        if(member.leftAt!==null)continue;
        this.requireAvailable(member.peerId,room.kind);
        this.onQueueChange?.(member.peerId);
      }
      statement(this.db,'UPDATE rooms SET archived=0,archived_at=NULL,revision=revision+1 WHERE id=?').run(id);
      for(const member of this.members(id))this.onMembershipChange?.(member.peerId);
      return this.room(id)!;
    });
  }
  setPaused(id:string,paused:boolean):void{
    if(!this.db.isTransaction)return this.transaction(()=>this.setPaused(id,paused));
    this.activeRoom(id);
    const changed=statement(this.db,'UPDATE rooms SET paused=?,revision=revision+1 WHERE id=? AND paused<>?').run(Number(paused),id,Number(paused));
    if(changed.changes)for(const member of this.members(id)){
      if(paused)this.onPause?.(member.peerId);
      this.onQueueChange?.(member.peerId);
    }
  }

  message(id:string):RoomMessage|undefined{
    const row=statement(this.db,'SELECT '+messageFields+' FROM room_messages m WHERE m.id=?').get(id);
    return row?messageFrom(row):undefined;
  }

  addressedBy(messageId:string,senderMembershipId:string,recipientMembershipId:string):boolean{
    return !!statement(this.db,`SELECT 1 FROM room_messages m JOIN message_recipients d ON d.message_id=m.id
      WHERE m.id=? AND m.sender_membership_id=? AND d.membership_id=? AND d.addressed=1`)
      .get(messageId,senderMembershipId,recipientMembershipId);
  }
  claimParticipants(messageId:string,membershipId:string):{roomId:string;senderId:string|null;peerId:string}|undefined{
    return statement(this.db,`SELECT d.room_id AS roomId,CASE WHEN sender.left_at IS NULL THEN m.sender_id END AS senderId,d.peer_id AS peerId
      FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
      JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
      JOIN room_members sender ON sender.id=m.sender_membership_id
      WHERE d.message_id=? AND d.membership_id=?`).get(messageId,membershipId) as {roomId:string;senderId:string|null;peerId:string}|undefined;
  }
  promotedPairOriginal(roomId:string,messageId:string,membershipId:string):boolean{
    const row=statement(this.db,`SELECT m.call_id,m.via,m.sender_id,p.session_id FROM room_messages m
      JOIN room_members sender ON sender.id=m.sender_membership_id AND sender.legacy_role IS NOT NULL
      JOIN peers p ON p.id=m.sender_id JOIN message_recipients d ON d.message_id=m.id AND d.addressed=1
      JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.legacy_role IS NOT NULL
      WHERE m.id=? AND m.room_id=? AND m.topic_id IS NULL AND m.intent='message'
      AND m.actor_scope=''
      AND (sender.id=? OR recipient.id=? AND d.eligibility='ready')`).get(messageId,roomId,membershipId,membershipId);
    if(!row)return false;

    const callId=String(row.call_id),separator=callId.indexOf(':');
    if(separator<1)return false;
    const sessionId=callId.slice(0,separator);
    return row.session_id===sessionId||row.via===sessionId||
      !!statement(this.db,'SELECT 1 FROM session_lineage WHERE peer_id=? AND session_id=? LIMIT 1').get(row.sender_id as string,sessionId);
  }
  messageByCall(senderId:string,callId:string,actorScope=''):RoomMessage|undefined{
    const row=statement(this.db,'SELECT '+messageFields+' FROM room_messages m WHERE m.sender_id=? AND m.actor_scope=? AND m.call_id=?').get(senderId,actorScope,callId);
    return row?messageFrom(row):undefined;
  }
  retry(roomId:string,membershipId:string,senderId:string,callId:string,actorScope:string,requestKey:string|undefined,keyedOnly=false):RoomAcceptance|undefined{
    const row=statement(this.db,'SELECT '+messageFields+',m.request_key FROM room_messages m WHERE m.sender_id=? AND m.actor_scope=? AND m.call_id=?')
      .get(senderId,actorScope,callId);
    if(!row||keyedOnly&&row.request_key===null)return;
    if(row.room_id!==roomId||row.sender_membership_id!==membershipId||row.request_key!==requestKey)throw keyConflict();
    const message=messageFrom(row);
    const resolutions=this.savedResolutions(message.id);
    return{message,deliveries:this.deliveries(message.id),reused:true,...(resolutions?{resolutions}:{})};
  }
  history(roomId:string,{before,limit=100}:{before?:number;limit?:number}={}):RoomMessage[]{
    return statement(this.db,'SELECT '+messageFields+' FROM room_messages m WHERE m.room_id=?'+
      (before===undefined?'':' AND m.accepted_order<?')+' ORDER BY m.accepted_order DESC LIMIT ?')
      .all(roomId,...(before===undefined?[]:[before]),limit).map(messageFrom).reverse();
  }
  taskTopics(originals:readonly Pick<RoomMessage,'id'|'topicId'>[]):string[]{

    const children=statement(this.db,'SELECT DISTINCT topic_id FROM room_messages WHERE in_reply_to IN ('+
      originals.map(()=>'?').join(',')+') AND topic_id IS NOT NULL').all(...originals.map(original=>original.id));
    return [...new Set([...originals.flatMap(original=>original.topicId?[original.topicId]:[]),...children.map(row=>row.topic_id as string)])];
  }
  observedTaskContext(membershipId:string,after:number,topics:readonly string[]):RoomMessage[]{
    const base='SELECT '+messageFields+` FROM room_messages m
      JOIN message_recipients d ON d.message_id=m.id WHERE d.membership_id=? AND d.eligibility='ready'
      AND d.state IN ('contextObserved','responded') AND m.accepted_order>? AND `;
    const operator=statement(this.db,base+"m.intent='operator' ORDER BY m.accepted_order DESC LIMIT 1").all(membershipId,after).map(messageFrom);
    const related=topics.length?statement(this.db,base+"m.intent<>'operator' AND m.topic_id IN ("+topics.map(()=>'?').join(',')+
      ') ORDER BY m.accepted_order DESC LIMIT 3').all(membershipId,after,...topics).map(messageFrom):[];
    return [...related,...operator].sort((left,right)=>left.order-right.order);
  }
  recoveryIds(roomId:string,membershipId:string):{recent:string[];outstanding:string[];outstandingMore:number}{
    const recent=statement(this.db,`SELECT m.id FROM room_messages m
      LEFT JOIN message_recipients d ON d.message_id=m.id AND d.membership_id=?
      WHERE m.room_id=? AND (m.sender_membership_id=? OR d.eligibility='ready')
      ORDER BY m.accepted_order DESC LIMIT 5`).all(membershipId,roomId,membershipId);
    const outstandingWhere=`WHERE d.membership_id=? AND ${openRoomReply}`;
    const outstanding=statement(this.db,`SELECT d.message_id FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
      ${outstandingWhere} ORDER BY m.accepted_order DESC LIMIT 8`).all(membershipId);
    const total=statement(this.db,`SELECT COUNT(*) AS count FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
      ${outstandingWhere}`).get(membershipId) as {count:number}|undefined;
    return{
      recent:recent.map(row=>row.id as string),
      outstanding:outstanding.map(row=>row.message_id as string),
      outstandingMore:Math.max(0,(total?.count??0)-outstanding.length),
    };
  }
  visibleMessage(roomId:string,membershipId:string,messageId:string):boolean{
    return !!statement(this.db,'SELECT 1'+visibleMessageSource).get(membershipId,roomId,messageId,membershipId);
  }
  recoveryMessage(roomId:string,membershipId:string,messageId:string):RoomMessage|undefined{
    const row=statement(this.db,'SELECT '+messageFields+visibleMessageSource)
      .get(membershipId,roomId,messageId,membershipId);
    return row?messageFrom(row):undefined;
  }
  visibleAttachment(roomId:string,membershipId:string,ref:string):boolean{
    return !!statement(this.db,`SELECT 1 FROM room_message_attachments a JOIN room_messages m ON m.id=a.message_id
      LEFT JOIN message_recipients d ON d.message_id=m.id AND d.membership_id=?
      WHERE a.asset_id=? AND m.room_id=? AND (m.sender_membership_id=? OR d.eligibility='ready') LIMIT 1`)
      .get(membershipId,ref,roomId,membershipId);
  }
  deliveries(messageId:string):RoomDelivery[]{
    return statement(this.db,'SELECT * FROM message_recipients WHERE message_id=? ORDER BY rowid').all(messageId).map(deliveryFrom);
  }

  pickupFacts(copy:RoomDelivery){
    const row=statement(this.db,`SELECT (${roomTopicOpen}) AS open,
      (SELECT json_extract(value,'$."'||d.membership_id||'"') FROM settings WHERE key='roomRetry:'||m.id) AS registered,
      m.snapshot_required AND NOT EXISTS(SELECT 1 FROM settings WHERE key='ref:message:'||m.id) AS missing,
      EXISTS(SELECT 1 FROM room_messages reply WHERE ${linkedPickupReply}) AS linked
      FROM room_messages m JOIN message_recipients d ON d.message_id=m.id
      WHERE m.id=? AND d.membership_id=? AND d.eligibility='ready'`).get(copy.messageId,copy.membershipId);
    if(row)return{open:!!row.open,missing:!!row.missing,linked:!!row.linked||row.registered==='answered',resolution:this.replyResolution(copy),
      registered:row.registered===null?undefined:row.registered==='registered'};
  }

  registerPickup(copy:RoomDeliveryKey):void{
    statement(this.db,`INSERT INTO settings(key,value,updated_at) VALUES(?,json_object(?,'registered'),?)
      ON CONFLICT(key) DO UPDATE SET value=json_patch(settings.value,excluded.value),updated_at=excluded.updated_at`)
      .run('roomRetry:'+copy.messageId,copy.membershipId,Date.now());
  }
  contextDeliveries(membershipId:string,includePairUpdates=false):RoomDelivery[]{
    return statement(this.db,`SELECT d.* FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
      WHERE d.membership_id=? AND (d.state IN ('sending','unknown') OR
        (d.state IN ('runtimeQueued','contextObserved','held') AND (
          (${openRoomReply}) OR (? AND d.reply_required=0 AND d.replied_at IS NULL AND d.eligibility='ready')
        )))
      ORDER BY m.accepted_order`).all(membershipId,Number(includePairUpdates)).map(deliveryFrom);
  }
  delivery(key:RoomDeliveryKey):RoomDelivery|undefined{
    const row=statement(this.db,'SELECT * FROM message_recipients WHERE message_id=? AND membership_id=?').get(key.messageId,key.membershipId);
    return row?deliveryFrom(row):undefined;
  }
  deliveryFor(messageId:string,peerId:string):RoomDelivery|undefined{
    const row=statement(this.db,`SELECT d.* FROM message_recipients d JOIN room_members m ON m.id=d.membership_id
      JOIN rooms r ON r.id=d.room_id WHERE d.message_id=? AND d.peer_id=? AND m.left_at IS NULL AND r.archived=0`).get(messageId,peerId);
    return row?deliveryFrom(row):undefined;
  }
  pairReplyFacts(messageId:string,peerId:string){
    const row=statement(this.db,`SELECT d.* FROM message_recipients d JOIN rooms r ON r.id=d.room_id AND r.kind='pair'
      WHERE d.message_id=? AND d.peer_id=?`).get(messageId,peerId);
    if(!row)return;
    const copy=deliveryFrom(row);
    return{resolution:this.replyResolution(copy),replyMessageId:copy.replyMessageId,repliedAt:copy.repliedAt};
  }
  pending(peerId?:string):RoomDelivery[]{return this.pendingDeliveries(peerId,false);}
  pendingGroup(peerId?:string,limit?:number):RoomDelivery[]{return this.pendingDeliveries(peerId,true,limit);}
  outboundFacts(roomId:string,senderMembershipId:string,active?:RoomOutboundActiveDelivery):RoomOutboundFacts{




    const row=statement(this.db,`WITH copies AS NOT MATERIALIZED (
      SELECT m.id AS message_id,m.accepted_order,m.topic_id,d.peer_id,d.membership_id,d.addressed,
        d.reply_required,d.replied_at,d.reply_message_id,d.state,d.eligibility,d.attempts,d.delivery_epoch,
        CASE WHEN d.reply_required=1 AND d.replied_at IS NULL AND d.eligibility='ready'
          THEN (${openRoomReply}) ELSE 0 END AS reply_open
      FROM room_messages m JOIN rooms r ON r.id=m.room_id AND r.kind='room' AND r.archived=0
      JOIN room_members sender ON sender.id=m.sender_membership_id AND sender.left_at IS NULL
      JOIN message_recipients d ON d.message_id=m.id AND d.eligibility IN ('ready','deferred')
      JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
      WHERE m.room_id=? AND m.sender_membership_id=? AND ${visibleDelivery}
    ), classified AS MATERIALIZED (
      SELECT message_id,accepted_order,peer_id,CASE
        WHEN eligibility='deferred' THEN 'topic_held'
        WHEN state IN ('accepted','sending','runtimeQueued','held','unknown') THEN state
        WHEN state='contextObserved' AND reply_open THEN 'awaiting_reply'
      END AS bucket FROM copies
      WHERE ${roomOutboundCandidate}
    ), active_copies AS MATERIALIZED (
      SELECT c.message_id,c.membership_id,c.peer_id,j.value->>'kind' AS kind
      FROM json_each(?) j CROSS JOIN copies c ON c.membership_id=? AND c.message_id=j.value->>'messageId'
      WHERE c.eligibility='ready' AND c.attempts=j.value->>'attempts' AND c.delivery_epoch=j.value->>'epoch'
        AND c.topic_id IS j.value->>'topicId'
        AND c.state=CASE WHEN j.value->>'kind'='midturn_observed' THEN 'contextObserved' ELSE 'sending' END
    ), latest AS (
      SELECT DISTINCT message_id,accepted_order FROM classified WHERE bucket IS NOT NULL
      ORDER BY accepted_order DESC LIMIT 5
    ), recent_copies AS MATERIALIZED (
      SELECT c.* FROM latest CROSS JOIN copies c ON c.message_id=latest.message_id
    )
    SELECT (
      SELECT json_group_array(json_object('messageId',c.message_id,'topicId',c.topic_id,'peerId',c.peer_id,
        'membershipId',c.membership_id,'addressed',c.addressed,'state',c.state,'eligibility',c.eligibility,
        'attempts',c.attempts,'epoch',c.delivery_epoch,'activeDelivery',a.kind,
        'completed',(c.eligibility='ready' AND c.state IN ('contextObserved','responded') AND NOT c.reply_open),'replyRequired',c.reply_required,
        'replyOpen',c.reply_open,'repliedAt',c.replied_at,'replyMessageId',CASE WHEN c.reply_required=1 THEN c.reply_message_id ELSE (
          SELECT reply.id FROM room_messages reply
          JOIN message_recipients visible ON visible.message_id=reply.id AND visible.membership_id=? AND visible.eligibility='ready'
          WHERE reply.room_id=? AND reply.accepted_order>c.accepted_order
            AND reply.sender_membership_id=c.membership_id AND reply.intent<>'operator'
            AND reply.reply_source='explicit' AND reply.in_reply_to=c.message_id
          ORDER BY reply.accepted_order DESC LIMIT 1
        ) END) ORDER BY c.accepted_order DESC,c.membership_id)
      FROM recent_copies c
      LEFT JOIN active_copies a ON a.message_id=c.message_id AND a.membership_id=c.membership_id
    ) AS recent, (
      SELECT json_group_array(json_object('peerId',peer_id,'bucket',bucket,'count',n)) FROM (
        SELECT peer_id,bucket,count(*) AS n FROM classified WHERE bucket IS NOT NULL GROUP BY peer_id,bucket
      )
    ) AS totals, (
      SELECT json_group_array(json_object('peerId',peer_id,'offered',offered,'observed',observed)) FROM (
        SELECT peer_id,sum(kind<>'midturn_observed') AS offered,sum(kind='midturn_observed') AS observed FROM active_copies GROUP BY peer_id
      )
    ) AS active_totals`).get(roomId,senderMembershipId,JSON.stringify(active?.copies??[]),active?.membershipId??null,
      senderMembershipId,roomId)!;
    const recent=JSON.parse(row.recent as string) as RoomOutboundCopy[],facts=new Map<string,RoomReplyFact>();
    for(const copy of recent)if(copy.replyRequired){
      const fact=facts.get(copy.messageId)??this.replyFact(copy.messageId);
      facts.set(copy.messageId,fact);
      copy.resolution=this.replyResolution({...copy,replyRequired:true},fact);
    }
    const activeTotals=JSON.parse(row.active_totals as string);
    return{recent,totals:JSON.parse(row.totals as string),...(activeTotals.length?{activeTotals}:{})};
  }
  passiveWakeBatch(membershipId:string,batch:{epoch:string;claims:readonly {id:string;attempts:number}[];injecting:boolean}){

    return statement(this.db,`SELECT DISTINCT m.id,m.accepted_order AS "order",m.created_at AS createdAt
      FROM json_each(?) AS claim
      CROSS JOIN message_recipients d ON d.message_id=json_extract(claim.value,'$.id') AND d.membership_id=?
      CROSS JOIN room_messages m ON m.id=d.message_id
      JOIN room_members member ON member.id=d.membership_id AND member.room_id=d.room_id
      JOIN rooms r ON r.id=member.room_id
      WHERE member.left_at IS NULL AND r.kind='room' AND r.archived=0 AND r.paused=0
      AND d.eligibility='ready' AND ${PASSIVE_ROOM_COPY_SQL}
      AND d.delivery_epoch=? AND d.attempts=json_extract(claim.value,'$.attempts')
      AND (d.state='contextObserved' OR ?=1 AND d.state='sending')`)
      .all(JSON.stringify(batch.claims),membershipId,batch.epoch,Number(batch.injecting)) as {id:string;order:number;createdAt:number}[];
  }

  passiveWakeProgress(membershipId:string,orders:readonly number[]){
    return statement(this.db,`SELECT m.accepted_order AS "order",m.id,d.state IN ('contextObserved','responded') AS observed
      FROM json_each(?) c
      CROSS JOIN room_messages m ON m.accepted_order=c.value
      CROSS JOIN message_recipients d ON d.message_id=m.id AND d.membership_id=?
      WHERE d.eligibility='ready' AND d.state NOT IN ('refused','expired')`)
      .all(JSON.stringify(orders),membershipId) as {order:number;id:string;observed:number}[];
  }
  oldestOutgoing(roomId:string,senderMembershipId:string,cutoff:number,recipients:Record<string,boolean>,includeRecipient=false):OutstandingDeliveryFact|undefined{

    const row=statement(this.db,`SELECT m.id,d.state,m.created_at AS createdAt${includeRecipient?',d.peer_id AS recipientId':''}
      FROM message_recipients d CROSS JOIN room_messages m ON m.id=d.message_id
      JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
      JOIN json_each(?) eligible ON eligible.key=d.peer_id
      WHERE d.room_id=? AND d.state IN ('accepted','unknown') AND d.eligibility='ready'
      AND ${visibleDelivery}
      AND NOT (${PASSIVE_ROOM_COPY_SQL})
      AND (d.state='unknown' OR eligible.value=1) AND m.sender_membership_id=? AND m.created_at<=?
      ORDER BY m.created_at,m.accepted_order,d.state DESC,d.membership_id LIMIT 1`)
      .get(JSON.stringify(recipients),roomId,senderMembershipId,cutoff) as OutstandingDeliveryFact|undefined;
    return row&&{...row};
  }

  hasSubmittedWork(roomId:string,membershipId:string):boolean{
    return !!statement(this.db,`SELECT 1 FROM message_recipients
      WHERE membership_id=? AND (attempts>0 OR delivery_epoch IS NOT NULL OR state IN ('sending','runtimeQueued','held','unknown'))
      UNION ALL SELECT 1 FROM room_messages WHERE room_id=? AND sender_membership_id=? LIMIT 1`).get(membershipId,roomId,membershipId);
  }

  hasReplacementWork(membershipId:string,allowUnclaimed=false):boolean{

    return !!statement(this.db,`SELECT 1 FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
      WHERE (d.membership_id=? OR m.sender_membership_id=?) AND d.eligibility IN ('ready','deferred')
      AND ((d.room_id=(SELECT room_id FROM room_members WHERE id=?)
          AND d.state IN ('accepted','sending','runtimeQueued','held','unknown')
          AND (d.state<>'accepted' OR NOT ? OR d.attempts>0))
        OR (d.state='contextObserved' AND ${openRoomReply})) LIMIT 1`)
      .get(membershipId,membershipId,membershipId,Number(allowUnclaimed));
  }

  observingDelivery(roomId:string,peerId:string,membershipId:string):boolean{
    return !!statement(this.db,`SELECT 1 FROM message_recipients d
      WHERE d.room_id=? AND d.peer_id=? AND d.membership_id=? AND d.eligibility='ready' AND d.state IN ('sending','runtimeQueued')
      UNION ALL SELECT 1 ${replyDutySource}
      AND d.room_id=? AND d.peer_id=? AND d.membership_id=? AND d.state='contextObserved' LIMIT 1`)
      .get(roomId,peerId,membershipId,roomId,peerId,membershipId);
  }
  pendingReplyAttempts(membershipId:string){
    return statement(this.db,`SELECT d.message_id,d.attempts,d.delivery_epoch,m.sender_id,${replyClosure} AS closure ${replyDutySource}
      AND d.membership_id=? AND d.state IN ('sending','runtimeQueued','held','unknown')`)
      .all(membershipId).map(row=>({id:row.message_id as string,attempts:Number(row.attempts),epoch:row.delivery_epoch as string|null,
        waitingMemberId:row.sender_id as string,closure:Number(row.closure)}));
  }
  hasUnsettled(membershipId:string):boolean{
    return !!statement(this.db,'SELECT 1 '+unsettledSource+' LIMIT 1').get(membershipId);
  }
  unsettledSince(membershipId:string):number|undefined{
    const row=statement(this.db,'SELECT min(m.created_at) AS since '+unsettledSource).get(membershipId);
    return (row?.since??undefined) as number|undefined;
  }
  unsettledDeliveries(membershipId:string):RoomDelivery[]{
    return statement(this.db,`SELECT d.* FROM message_recipients d
      WHERE d.membership_id=? AND d.eligibility='ready' AND d.state IN ('sending','runtimeQueued','held','unknown')
      ORDER BY d.rowid`).all(membershipId).map(deliveryFrom);
  }
  pendingGroupActivity(peerId:string,options:{includePaused?:boolean}={}):RoomPendingActivity[]{
    return statement(this.db,`SELECT d.*,${pendingMessageFields}
      FROM message_recipients d JOIN room_members rm ON rm.id=d.membership_id AND rm.left_at IS NULL
      JOIN rooms r ON r.id=d.room_id AND r.kind='room' AND r.archived=0 ${options.includePaused?'':'AND r.paused=0'}
      JOIN room_messages m ON m.id=d.message_id WHERE d.peer_id=? AND d.eligibility='ready' AND d.state='accepted'
      ORDER BY m.accepted_order`).all(peerId).map(row=>({delivery:deliveryFrom(row),message:pendingMessageFrom(row)}));
  }

  pendingGroupProjection(peerId:string,membershipId:string,limit=5,order:'summary'|'operator-first'='summary'):{total:number;addressed:number;operator:number;items:(RoomPendingActivity&{replyOpen:boolean})[]}{
    const counts=statement(this.db,`SELECT count(*) AS total,
      coalesce(sum(CASE WHEN d.addressed=1 THEN 1 ELSE 0 END),0) AS addressed,
      coalesce(sum(CASE WHEN d.addressed=0 AND m.intent='operator' THEN 1 ELSE 0 END),0) AS operator
      FROM message_recipients d JOIN room_members rm ON rm.id=d.membership_id AND rm.left_at IS NULL
      JOIN rooms r ON r.id=d.room_id AND r.kind='room' AND r.archived=0 AND r.paused=0
      JOIN room_messages m ON m.id=d.message_id
      WHERE d.peer_id=? AND d.membership_id=? AND d.eligibility='ready' AND d.state='accepted'`).get(peerId,membershipId) as
      {total:number;addressed:number;operator:number}|undefined;
    const total=Number(counts?.total??0),addressed=Number(counts?.addressed??0),operator=Number(counts?.operator??0);
    if(!total)return{total:0,addressed:0,operator:0,items:[]};

    const items=statement(this.db,`WITH page AS MATERIALIZED (
      SELECT d.rowid AS rid,CASE WHEN ${order==='operator-first'?"m.intent='operator'":"d.addressed=1 OR m.intent='operator'"} THEN 0 ELSE 1 END AS priority
      FROM message_recipients d JOIN room_members rm ON rm.id=d.membership_id AND rm.left_at IS NULL
      JOIN rooms r ON r.id=d.room_id AND r.kind='room' AND r.archived=0 AND r.paused=0
      JOIN room_messages m ON m.id=d.message_id
      WHERE d.peer_id=? AND d.membership_id=? AND d.eligibility='ready' AND d.state='accepted'
      ORDER BY priority,m.accepted_order LIMIT ?)
      SELECT d.*,${pendingMessageFields},
        CASE WHEN d.reply_required THEN (${openRoomReply}) ELSE 0 END AS reply_open
      FROM page CROSS JOIN message_recipients d ON d.rowid=page.rid CROSS JOIN room_messages m ON m.id=d.message_id
      ORDER BY page.priority,m.accepted_order`)
      .all(peerId,membershipId,limit).map(row=>({delivery:deliveryFrom(row),message:pendingMessageFrom(row),replyOpen:!!row.reply_open}));
    return{total,addressed,operator,items};
  }
  private pendingDeliveries(peerId:string|undefined,groupOnly:boolean,limit=-1):RoomDelivery[]{
    return statement(this.db,`SELECT d.* ${pendingDeliverySource(groupOnly)}${peerId?' AND d.peer_id=?':''} ORDER BY m.accepted_order,d.rowid LIMIT ?`)
      .all(...(peerId?[peerId]:[]),limit).map(deliveryFrom);
  }

  accept(input:RoomSend,now=Date.now()):RoomAcceptance{
    return this.transaction(()=>{
      const intent=input.intent??'message',contentType=input.contentType??'text',attachments=input.attachments??[];
      this.assertNoResolutionCall(input.senderId,input.callId,input.actorScope??'');
      if(input.requestKey!==undefined){
        const sender=this.membership(input.roomId,input.senderId);
        if(!sender)throw membershipChanged();
        const retry=this.retry(input.roomId,sender.id,input.senderId,input.callId,input.actorScope??'',input.requestKey);
        if(retry)return retry;
      }
      const address=new Map(input.addressees.map(a=>[a.peerId,a.replyRequired]));
      if(address.size!==input.addressees.length||address.has(input.senderId))throw membershipChanged();
      const previous=this.messageByCall(input.senderId,input.callId,input.actorScope);
      if(previous){
        const deliveries=this.deliveries(previous.id),addressed=deliveries.filter(d=>d.addressed);
        if(previous.roomId!==input.roomId||previous.body!==input.body||previous.contentType!==contentType||
          previous.attachments.length!==attachments.length||previous.attachments.some((a,i)=>a.ref!==attachments[i]?.ref)||previous.inReplyTo!==(input.inReplyTo??null)||
          previous.via!==(input.via??null)||previous.intent!==intent||!!previous.broadcast!==!!input.broadcast||addressed.length!==address.size||
          addressed.some(d=>address.get(d.peerId)!==d.replyRequired))throw keyConflict();
        const resolutions=this.savedResolutions(previous.id);
        return{message:previous,deliveries,reused:true,...(resolutions?{resolutions}:{})};
      }
      if((contentType==='text_images')!==(attachments.length>0))throw new BridgeError('invalid_attachments','消息内容与附件引用不匹配。');
      validateMessageText(input.body,contentType==='text_images');
      const room=this.activeRoom(input.roomId,input.expectedRevision),members=this.members(room.id),
        sender=members.find(m=>m.peerId===input.senderId);
      if(!sender||[...address.keys()].some(id=>!members.some(m=>m.peerId===id)))throw membershipChanged();
      const deferred=new Set(input.deferredMembershipIds),recipients=members.filter(m=>m.id!==sender.id);
      if([...deferred].some(id=>!recipients.some(m=>m.id===id&&!address.has(m.peerId)))||!input.topic&&deferred.size)throw membershipChanged();
      const topicId=input.topic?.id??null;
      if(input.topic?.participantMembershipIds?.some(id=>!members.some(m=>m.id===id)))throw membershipChanged();
      const original=input.inReplyTo?this.message(input.inReplyTo):undefined;
      const duty=original?this.delivery({messageId:original.id,membershipId:sender.id}):undefined;
      const ownClosure=intent==='close'&&original?.senderMembershipId===sender.id;
      if(input.inReplyTo&&(!original||original.roomId!==room.id||
        room.kind==='pair'&&(!duty&&!ownClosure||intent==='close'&&!!original.topicId&&original.topicId!==topicId)||
        room.kind==='room'&&intent!=='operator'&&original.topicId!==null&&original.topicId!==topicId))throw replyInvalid(room.kind,input.inReplyTo);
      const exactParent=original&&input.replySource!=='auto'&&intent!=='operator'&&input.body.trim()&&!input.via;

      if(input.topic?.reopen&&!input.topic.close)this.topics.apply(room.id,input.topic,now);
      const targets=this.resolutionTargets(room,sender,input.resolves??(exactParent?[original.id]:[]),
        address,input.resolves!==undefined);
      const pairReply=room.kind==='pair'&&exactParent&&!input.resolves&&duty?.addressed&&!duty.replyRequired&&duty.eligibility==='ready'&&
        members.some(member=>member.id===original.senderMembershipId&&address.has(member.peerId));
      if(input.topic&&(!input.topic.reopen||input.topic.close)){
        this.topics.apply(room.id,input.topic,now,ownClosure&&!original?.topicId?original?.id:undefined);

        if(input.topic.close)for(const target of targets)target.fact=this.replyFact(target.messageId);
      }
      const id=randomUUID();
      const result=statement(this.db,`INSERT INTO room_messages(id,room_id,sender_id,sender_membership_id,body,content_type,intent,broadcast,topic_id,
        in_reply_to,reply_source,via,actor_scope,call_id,created_at,request_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id,room.id,input.senderId,sender.id,input.body,contentType,intent,Number(!!input.broadcast),topicId,input.inReplyTo??null,input.inReplyTo?input.replySource??'explicit':null,
          input.via??null,input.actorScope??'',input.callId,now,input.requestKey??null);
      if(topicId&&input.topic?.expectedRevision===undefined)this.topics.rememberFirstOrder(topicId,Number(result.lastInsertRowid));
      if(attachments.length)this.media.linkMessage(id,attachments);
      const put=statement(this.db,`INSERT INTO message_recipients(message_id,room_id,membership_id,peer_id,
        addressed,reply_required,state,eligibility,updated_at) VALUES(?,?,?,?,?,?,'accepted',?,?)`);
      for(const member of recipients)put.run(id,room.id,member.id,member.peerId,Number(address.has(member.peerId)),
        Number(address.get(member.peerId)===true),deferred.has(member.id)?'deferred':'ready',now);

      const pairResponse=room.kind==='pair'&&!input.via&&!!input.body.trim()&&
        intent!=='operator'&&(intent==='message'||input.resolves!==undefined);
      const resolutions=this.applyResolutions(targets,now,id,pairResponse);
      if(pairReply)this.recordAnswer(duty.messageId,duty.membershipId,id,now,pairResponse);
      if(input.replyPolicy||resolutions.length)writeSetting(this.db,roomReplyKey(id),{
        ...(input.replyPolicy?{policy:input.replyPolicy}:{}),...(resolutions.length?{resolutions}:{})
      } satisfies RoomReplyFact);
      const message=this.message(id)!,deliveries=this.deliveries(id);
      if(room.kind==='room'){
        this.followups.accepted(message,deliveries,resolutions);
        endAddressedWaits(this.db,message,deliveries);
        this.onAccepted?.(message,deliveries);
      }
      return{message,deliveries,reused:false,...(resolutions.length?{resolutions}:{})};
    });
  }

  claim(key:RoomDeliveryKey,epoch:string|null,attempts?:number,now=Date.now()):boolean{
    const row=statement(this.db,`UPDATE message_recipients SET state='sending',delivery_epoch=?,attempts=attempts+1,updated_at=?
      WHERE message_id=? AND membership_id=? AND state='accepted' AND eligibility='ready'
      AND (? IS NULL OR attempts=?) AND EXISTS(SELECT 1 FROM room_members rm JOIN rooms r ON r.id=rm.room_id
        WHERE rm.id=message_recipients.membership_id AND rm.left_at IS NULL AND r.archived=0 AND r.paused=0) RETURNING peer_id`)
      .get(epoch,now,key.messageId,key.membershipId,attempts??null,attempts??null);
    if(row)this.onQueueChange?.(String(row.peer_id));
    return !!row;
  }
  transition(key:RoomDeliveryKey,state:RoomDeliveryState,options:{expected?:Pick<RoomDelivery,'attempts'|'epoch'>;
    evidence?:string;error?:string;now?:number;historyOnly?:true;effect?:DeliveryScope}={}):RoomDelivery|undefined{
    return this.transaction(()=>{
      const original=statement(this.db,`SELECT d.*,m.left_at,past.value AS past_entry,${closedClaimDeadline} AS deadline
        FROM message_recipients d JOIN room_members m ON m.id=d.membership_id${pastDeliveryJoin}
        WHERE d.message_id=? AND d.membership_id=?`).get(key.messageId,key.membershipId);
      if(!original||original.eligibility==='cancelled')return;
      const before=deliveryFrom(original),expected=options.expected,now=options.now??Date.now();
      if(expected&&(expected.attempts!==before.attempts||expected.epoch!==before.epoch)||
        !canTransitionDelivery(before.state,state)||state==='sending')return;

      if(expected&&state!=='expired'&&(before.state==='expired'||before.state==='accepted'&&before.attempts>0))return;
      if(state==='expired'&&before.state!=='accepted'||state==='responded'&&this.room(before.roomId)?.kind!=='pair')return;
      if(state==='accepted'){
        if(before.state!=='sending')return;
        if(original.deadline!==null&&Number(original.deadline)<=now){this.expireClosedClaims(before.membershipId,now);return;}
      }
      const row=statement(this.db,`UPDATE message_recipients SET state=?,evidence=?,error=?,updated_at=?
        WHERE message_id=? AND membership_id=? RETURNING *`).get(state,options.evidence??null,options.error??null,now,key.messageId,key.membershipId)!;
      const delivery=deliveryFrom(row);
      if(before.state==='unknown'&&(state==='runtimeQueued'||state==='held')){

        statement(this.db,`UPDATE settings SET value=json_replace(value,?,'revoked')
          WHERE key=? AND json_extract(value,?)='registered'`)
          .run('$."'+key.membershipId+'"','roomRetry:'+key.messageId,'$."'+key.membershipId+'"');
      }
      if(before.state==='unknown'&&state!=='unknown')this.clearUnknownProofs(before);

      if(original.past_entry!==null&&state!=='unknown'){
        const past=JSON.parse(String(original.past_entry));
        delete past[key.membershipId];
        writeSetting(this.db,'roomPastDelivery:'+key.messageId,Object.keys(past).length?past:null);
      }

      if(original.left_at!==null||options.historyOnly)return delivery;
      if(state==='contextObserved'||state==='responded'||state==='unknown')this.reconcilePastDeliveries({...delivery,state});
      if(delivery.replyRequired&&(state==='refused'||state==='expired'))this.topics.repliesChanged({messageIds:[delivery.messageId]});
      this.onDelivery?.(delivery,before.state,expected?options.effect:undefined);
      return delivery;
    });
  }


  cancelClaim(key:RoomDeliveryKey,expected:Pick<RoomDelivery,'attempts'|'epoch'>,previous:Pick<RoomDelivery,'epoch'|'updatedAt'>):boolean{
    return this.transaction(()=>{
      const original=statement(this.db,`SELECT ${closedClaimDeadline} AS deadline FROM message_recipients d${pastDeliveryJoin}
        WHERE d.message_id=? AND d.membership_id=? AND d.state='sending' AND d.eligibility='ready'
        AND d.attempts=? AND d.delivery_epoch IS ?`).get(key.messageId,key.membershipId,expected.attempts,expected.epoch);
      if(!original)return false;

      if(original.deadline!==null)return !!this.transition(key,'accepted',{expected});
      const row=statement(this.db,`UPDATE message_recipients SET state='accepted',attempts=attempts-1,delivery_epoch=?,updated_at=?
        WHERE message_id=? AND membership_id=? RETURNING peer_id`).get(previous.epoch,previous.updatedAt,key.messageId,key.membershipId)!;
      this.onQueueChange?.(String(row.peer_id));
      return true;
    });
  }
  recoverRoomDeliveries(now=Date.now(),retained:readonly Pick<RoomDelivery,'messageId'|'membershipId'|'attempts'|'epoch'>[]=[]):void{
    statement(this.db,`UPDATE message_recipients AS d SET state='unknown',updated_at=?
      WHERE state='sending' AND room_id IN (SELECT id FROM rooms WHERE kind='room')
      AND NOT EXISTS (SELECT 1 FROM json_each(?) r WHERE d.membership_id=json_extract(r.value,'$.membershipId')
        AND d.message_id=json_extract(r.value,'$.messageId') AND d.attempts=json_extract(r.value,'$.attempts')
        AND d.delivery_epoch=json_extract(r.value,'$.epoch'))`).run(now,JSON.stringify(retained));
  }

  holdAttemptedDeliveries(membershipId:string,now=Date.now()):RoomDelivery[]{
    const changed=statement(this.db,`UPDATE message_recipients AS d SET state='held',updated_at=?
      WHERE membership_id=? AND eligibility='ready' AND ((state='sending' AND ${visibleDelivery}) OR (state='accepted' AND attempts>0))`).run(now,membershipId);
    const held=statement(this.db,`SELECT * FROM message_recipients WHERE membership_id=? AND eligibility='ready'
      AND state IN ('held','unknown','runtimeQueued') ORDER BY rowid`).all(membershipId).map(deliveryFrom);
    if(changed.changes&&held.length)this.onQueueChange?.(held[0]!.peerId);
    return held;
  }
  topic(id:string):RoomTopic|undefined{return this.topics.topic(id);}
  topicDeadlines():RoomTopic[]{return this.topics.deadlines();}
  joinTopic(topicId:string,membershipId:string,revision?:number):RoomDeliveryKey[]{return this.topics.join(topicId,membershipId,revision);}
  releaseTopic(plan:RoomTopicRelease):RoomDeliveryKey[]|undefined{return this.topics.release(plan);}
}
