import {createHash,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {BridgeError} from '../shared/errors.js';
import {validateMessageText} from '../shared/message-content.js';
import type {Pair} from '../types.js';
import {PASSIVE_ROOM_COPY_SQL,type CooperationMembership,type Room,type RoomAcceptance,type RoomDelivery,type RoomDeliveryKey,type RoomDeliveryState,type RoomKind,type RoomMember,type RoomMessage,
  type RoomSend,type RoomTopic,type RoomTopicRelease,type RoomResolution,type RoomReplyResolution} from '../shared/room-model.js';
import {RoomTopics} from './room-topics.js';
import {MediaLedger,messageAttachmentsProjection} from './media.js';
import {statement} from './sql-statements.js';
import {writeSetting} from './settings.js';
import {openRoomReply,roomReplyKey,type RoomReplyFact} from './room-reply-facts.js';

type Row=Record<string,unknown>;
type Transaction=<T>(fn:()=>T)=>T;
export type RoomPendingMessage=Pick<RoomMessage,'id'|'roomId'|'senderId'|'senderMembershipId'|'order'|'topicId'|'intent'|'broadcast'|'inReplyTo'|'createdAt'|'contentType'>;
export interface RoomPendingActivity {message:RoomPendingMessage;delivery:RoomDelivery}
export interface OutstandingDeliveryFact {id:string;state:'accepted'|'unknown';createdAt:number}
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
}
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
export interface RoomPromotionHold {
  message_id:string;member_id:string;state:RoomDeliveryState;reason:'native_pending'|'retirement_unverified';
}
const legacyDeliveryKey=(id:string)=>'roomLegacyDelivery:'+id;
const roomFrom=(row:Row):Room=>({id:row.id as string,kind:row.kind as RoomKind,paused:!!row.paused,archived:!!row.archived,
  createdAt:row.created_at as number,archivedAt:row.archived_at as number|null,revision:row.revision as number});
const memberFrom=(row:Row):RoomMember=>({id:row.id as string,roomId:row.room_id as string,peerId:row.peer_id as string,
  joinedAt:row.joined_at as number,leftAt:row.left_at as number|null});
const pendingMessageFrom=(row:Row):RoomPendingMessage=>({id:row.id as string,roomId:row.room_id as string,senderId:row.sender_id as string,
  senderMembershipId:row.sender_membership_id as string,order:row.accepted_order as number,topicId:row.topic_id as string|null,
  intent:row.intent as RoomMessage['intent'],...(row.broadcast?{broadcast:true}:{}),
  contentType:row.content_type as RoomMessage['contentType'],inReplyTo:(row.original_reply_to??row.in_reply_to) as string|null,
  createdAt:row.created_at as number});
const messageFrom=(row:Row):RoomMessage=>({...pendingMessageFrom(row),body:Buffer.from(row.body_bytes as Uint8Array).toString('utf8'),
  attachments:JSON.parse(row.attachment_refs as string) as RoomMessage['attachments'],callId:row.call_id as string,via:row.via as string|null,
  ...(row.reply_source?{replySource:row.reply_source as RoomMessage['replySource']}:{})});
const deliveryFrom=(row:Row):RoomDelivery=>({messageId:row.message_id as string,roomId:row.room_id as string,membershipId:row.membership_id as string,
  peerId:row.peer_id as string,addressed:!!row.addressed,replyRequired:!!row.reply_required,repliedAt:row.replied_at as number|null,
  replyMessageId:row.reply_message_id as string|null,state:row.state as RoomDeliveryState,eligibility:row.eligibility as RoomDelivery['eligibility'],
  attempts:row.attempts as number,epoch:row.delivery_epoch as string|null,evidence:row.evidence as string|null,error:row.error as string|null,updatedAt:row.updated_at as number});
const messageFields='m.*,CAST(m.body AS BLOB) AS body_bytes,'+messageAttachmentsProjection;
const absent=()=>new BridgeError('room_missing','房间不存在。');
const membershipChanged=()=>new BridgeError('room_membership_changed','房间成员已变化，请按最新成员名单继续。');
const replyInvalid=(kind:RoomKind,ref:string)=>Object.assign(new BridgeError(kind==='room'?'unknown_reply':'invalid_reply','回复关联必须指向当前房间可回复的消息。'),{room_params:{ref}});
const keyConflict=()=>new BridgeError('idempotency_conflict','同一次工具调用不能改变房间、消息正文或回复约定。');
export function canTransitionDelivery(before:RoomDeliveryState,state:RoomDeliveryState):boolean{
  return before!==state&&before!=='responded'&&
    !(before==='contextObserved'&&state!=='responded')&&
    !(['refused','expired'].includes(before)&&!['contextObserved','responded'].includes(state))&&
    !(['runtimeQueued','held'].includes(before)&&['accepted','sending','unknown'].includes(state));
}

export class RoomLedger {
  readonly topics:RoomTopics;
  constructor(private db:DatabaseSync,private transaction:Transaction,private media:MediaLedger,
    private legacyContext:(copy:RoomDelivery,requireRetired:boolean)=>LegacyDeliveryOrigin|undefined,
    private onPairResponded:(messageId:string)=>void,private assertAcquirable:(peerId:string)=>void){
    this.topics=new RoomTopics(db,transaction);
  }

  private replyFact(messageId:string):RoomReplyFact{
    const row=statement(this.db,'SELECT value FROM settings WHERE key=?').get(roomReplyKey(messageId));
    return row?JSON.parse(String(row.value)) as RoomReplyFact:{};
  }

  savedResolutions(messageId:string):RoomResolution[]|undefined{return this.replyFact(messageId).resolutions;}
  replyPolicy(messageId:string){return this.replyFact(messageId).policy;}

  replyResolution(delivery:Pick<RoomDelivery,'messageId'|'membershipId'|'replyRequired'|'repliedAt'>,fact?:RoomReplyFact):RoomReplyResolution|undefined{
    if(delivery.repliedAt!==null)return 'answered';
    if(!delivery.replyRequired)return;
    fact??=this.replyFact(delivery.messageId);
    if(fact.bookkeeping?.includes(delivery.membershipId))return 'resolved_without_message';
    if(fact.winner&&fact.winner!==delivery.membershipId)return 'satisfied_by_peer';
    if(fact.withdrawn)return 'withdrawn';
  }

  resolutionVisible(roomId:string,memberId:string,message:RoomMessage,bodyless:boolean):boolean{
    if(message.roomId!==roomId||this.membership(roomId,message.senderId)?.id!==message.senderMembershipId)return false;
    if(bodyless&&message.senderMembershipId===memberId)return true;
    const copy=this.delivery({messageId:message.id,membershipId:memberId});
    return !!copy?.addressed&&copy.replyRequired&&copy.eligibility==='ready';
  }

  private resolutionTargets(room:Room,sender:RoomMember,ids:readonly string[],addressed:ReadonlyMap<string,boolean>|undefined,
    explicit:boolean):ResolutionTarget[]{
    const targets:ResolutionTarget[]=[];
    for(const messageId of new Set(ids)){
      const original=this.message(messageId),bodyless=!addressed;
      const fail=()=>new BridgeError('reply_resolution_unavailable','此编号的回复义务不属于当前成员，或已经结束。');
      if(!original||!this.resolutionVisible(room.id,sender.id,original,bodyless)){if(explicit)throw fail();continue;}
      const own=original.senderMembershipId===sender.id;
      const wrongRecipient=addressed&&!addressed.has(original.senderId);
      if(wrongRecipient&&explicit)throw new BridgeError('reply_recipient_required','请将答复同时发给所解决请求的原发件人。');
      const status:RoomResolution['status']=own?'withdrawn':bodyless?'resolved_without_message':'answered';
      const open=statement(this.db,`SELECT 1 FROM room_messages m JOIN message_recipients d ON d.message_id=m.id
        JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
        WHERE m.id=? AND (? IS NULL OR d.membership_id=?) AND ${openRoomReply} LIMIT 1`).get(messageId,own?null:sender.id,own?null:sender.id);
      const fact=this.replyFact(messageId);
      if(!open){
        const copy=this.delivery({messageId,membershipId:sender.id});
        const closed=original.topicId!==null&&this.topic(original.topicId)?.closedAt!=null;
        if(bodyless||!copy||!(this.replyResolution(copy,fact)||copy.state==='responded'||closed)){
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
      if(responded)this.onPairResponded(messageId);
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
        const saved=JSON.parse(String(row.value)) as ReplyCall;
        if(saved.roomId!==roomId||saved.membershipId!==sender.id||saved.requestKey!==requestKey)throw keyConflict();
        return saved.resolutions;
      }
      if(this.messageByCall(sender.peerId,callId,actorScope)||room.kind==='room'&&this.messageByCall(sender.peerId,legacyCallId))throw keyConflict();
      const result=this.applyResolutions(this.resolutionTargets(room,sender,ids(),undefined,true),Date.now());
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
    const row=statement(this.db,`SELECT r.id,r.kind,r.paused,m.id AS membership_id,m.legacy_role FROM room_members m JOIN rooms r ON r.id=m.room_id
      WHERE m.peer_id=? AND m.left_at IS NULL AND r.archived=0`).get(peerId);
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
    return statement(this.db,`SELECT m.peer_id FROM room_members m JOIN rooms r ON r.id=m.room_id
      WHERE m.left_at IS NULL AND r.archived=0 AND r.kind='room'`).all().map(row=>row.peer_id as string);
  }
  hasPending(peerId:string):boolean{
    return !!statement(this.db,`SELECT 1 FROM message_recipients d JOIN room_members m ON m.id=d.membership_id
      JOIN rooms r ON r.id=d.room_id WHERE d.peer_id=? AND m.left_at IS NULL AND r.archived=0 AND r.paused=0
      AND d.eligibility='ready' AND d.state='accepted' LIMIT 1`).get(peerId);
  }
  messageIdsStartingWith(roomId:string,prefix:string,limit=2):string[]{
    return statement(this.db,`SELECT id FROM room_messages WHERE room_id=? AND substr(id,1,length(?))=? ORDER BY accepted_order LIMIT ?`)
      .all(roomId,prefix,prefix,limit).map(row=>row.id as string);
  }
  messageIdPageStartingWith(roomId:string,prefix:string,afterOrder:number|undefined,limit:number):{id:string;order:number}[]{
    const rows=afterOrder===undefined
      ?statement(this.db,`SELECT id,accepted_order FROM room_messages WHERE room_id=? AND substr(id,1,length(?))=? ORDER BY accepted_order LIMIT ?`)
        .all(roomId,prefix,prefix,limit)
      :statement(this.db,`SELECT id,accepted_order FROM room_messages WHERE room_id=? AND substr(id,1,length(?))=? AND accepted_order>? ORDER BY accepted_order LIMIT ?`)
        .all(roomId,prefix,prefix,afterOrder,limit);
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
    return statement(this.db,`SELECT m.id,d.room_id,d.peer_id,d.membership_id,m.sender_id,m.sender_membership_id
      ${replyDutySource} AND r.kind='room' AND d.state='contextObserved'${clauses.length?' AND '+clauses.join(' AND '):''}
      ORDER BY m.accepted_order`).all(...params).map(row=>({messageId:row.id as string,roomId:row.room_id as string,
        owingMemberId:row.peer_id as string,owingMembershipId:row.membership_id as string,
        waitingMemberId:row.sender_id as string,waitingMembershipId:row.sender_membership_id as string}));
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
  members(roomId:string,includeLeft=false):RoomMember[]{
    return statement(this.db,'SELECT * FROM room_members WHERE room_id=?'+(includeLeft?'':' AND left_at IS NULL')+' ORDER BY rowid').all(roomId).map(memberFrom);
  }
  leftMemberships(peerId:string):RoomMember[]{
    return statement(this.db,'SELECT * FROM room_members WHERE peer_id=? AND left_at IS NOT NULL ORDER BY left_at DESC').all(peerId).map(memberFrom);
  }
  membership(roomId:string,peerId:string):RoomMember|undefined{
    const row=statement(this.db,'SELECT * FROM room_members WHERE room_id=? AND peer_id=? AND left_at IS NULL').get(roomId,peerId);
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
  private retirements(messageId:string):Record<string,LegacyDeliveryRetirement>{
    const row=statement(this.db,'SELECT value FROM settings WHERE key=?').get(legacyDeliveryKey(messageId));
    const saved=row?JSON.parse(String(row.value)) as LegacyDeliveryRetirement|Record<string,LegacyDeliveryRetirement>|null:undefined;
    return saved&&typeof saved.membershipId==='string'?{[saved.membershipId]:saved as LegacyDeliveryRetirement}:saved as Record<string,LegacyDeliveryRetirement>??{};
  }
  private savedRetirement(copy:RoomDelivery):LegacyDeliveryRetirement|undefined{
    const saved=this.retirements(copy.messageId)[copy.membershipId];
    if(saved?.membershipId===copy.membershipId&&saved.attempts===copy.attempts&&saved.epoch===copy.epoch&&saved.updatedAt===copy.updatedAt)return saved;
  }
  recordVerifiedRetirement(copy:RoomDelivery,origin:LegacyDeliveryOrigin):void{
    const previous=this.savedRetirement(copy);
    if(previous?.promoted&&previous.sessionId!==origin.sessionId)return;
    this.saveRetirement(copy,origin,{retired:true});
  }
  isRetiredUnknown(copy:RoomDelivery,sessionId:string|null):boolean{
    const saved=this.savedRetirement(copy);
    return copy.state==='unknown'&&!!sessionId&&saved?.retired===true&&saved.sessionId===sessionId;
  }
  retainedUnknownFacts(membershipId:string,sessionId:string|null,limit=5):{ids:string[];total:number}{
    const copies=statement(this.db,"SELECT * FROM message_recipients WHERE membership_id=? AND state='unknown' ORDER BY rowid").all(membershipId)
      .map(deliveryFrom).filter(copy=>this.isRetiredUnknown(copy,sessionId));
    return{ids:copies.slice(0,limit).map(copy=>copy.messageId),total:copies.length};
  }
  private saveRetirement(copy:RoomDelivery,origin:LegacyDeliveryOrigin,flags:{promoted?:true;retired?:true}={}):void{
    const saved=this.retirements(copy.messageId),previous=this.savedRetirement(copy);

    const source=previous?.promoted?{sessionId:previous.sessionId,configHome:previous.configHome}:
      {sessionId:origin.sessionId,configHome:origin.configHome??previous?.configHome};
    saved[copy.membershipId]={...previous,...source,membershipId:copy.membershipId,attempts:copy.attempts,epoch:copy.epoch,updatedAt:copy.updatedAt,...flags};
    writeSetting(this.db,legacyDeliveryKey(copy.messageId),saved);
  }
  private promotionPlan(roomId:string,mode:'join'|'adopt'='adopt'):{hold?:RoomPromotionHold;preserved:{copy:RoomDelivery;origin:LegacyDeliveryOrigin}[]}{
    const preserved:{copy:RoomDelivery;origin:LegacyDeliveryOrigin}[]=[];
    for(const row of statement(this.db,`SELECT d.* FROM message_recipients d JOIN room_members m ON m.id=d.membership_id
      WHERE d.room_id=? AND m.left_at IS NULL AND d.state IN ('sending','runtimeQueued','held','unknown') ORDER BY d.rowid`).all(roomId)){
      const copy=deliveryFrom(row);
      const nativePending=copy.state==='sending'||copy.state==='runtimeQueued';
      let origin=copy.state==='sending'?undefined:this.savedRetirement(copy)??this.legacyContext(copy,true);
      if(!origin&&mode==='join'&&copy.state==='unknown'){

        origin=this.legacyContext(copy,false);
        if(!origin)continue;
      }
      if(!origin)return{hold:{message_id:copy.messageId,member_id:copy.peerId,state:copy.state,reason:nativePending?'native_pending':'retirement_unverified'},preserved:[]};
      preserved.push({copy,origin});
    }
    return{preserved};
  }
  promotionHold(roomId:string,mode:'join'|'adopt'='adopt'):RoomPromotionHold|undefined{return this.promotionPlan(roomId,mode).hold;}
  private preparePairPromotion(room:Room,mode:'join'|'adopt'='adopt'):void{
    const {hold,preserved}=this.promotionPlan(room.id,mode);
    if(hold)throw new BridgeError('room_promotion_pending',`旧原生投递 ${hold.message_id} 仍为 ${hold.state}，`+
      (hold.reason==='native_pending'?'仍在提交或入队，待原生确认。':'尚无证据确认原投递上下文已退役，暂不升级。'));

    for(const {copy,origin} of preserved)this.saveRetirement(copy,origin,{promoted:true});

    statement(this.db,`UPDATE room_members SET legacy_role=(SELECT p.host FROM peers p WHERE p.id=room_members.peer_id)
      WHERE room_id=? AND left_at IS NULL`).run(room.id);
  }
  adoptPair(pairId:string,expectedRevision:number):Room{
    return this.transaction(()=>{
      const room=this.activeRoom(pairId,expectedRevision);
      if(room.kind!=='pair')throw membershipChanged();
      this.preparePairPromotion(room);
      statement(this.db,"UPDATE rooms SET kind='room',revision=revision+1 WHERE id=?").run(room.id);
      return this.room(room.id)!;
    });
  }

  legacyCodexDeliveries(peerId?:string,messageId?:string):{copy:RoomDelivery;origin:LegacyDeliveryOrigin;createdAt:number}[]{
    return statement(this.db,`SELECT d.*,m.created_at FROM message_recipients d
      JOIN settings s ON s.key='roomLegacyDelivery:'||d.message_id
      JOIN room_messages m ON m.id=d.message_id JOIN rooms r ON r.id=d.room_id AND r.kind='room'
      JOIN room_members member ON member.id=d.membership_id AND member.legacy_role='codex'
      WHERE d.state IN ('unknown','held','runtimeQueued')${peerId?' AND d.peer_id=?':''}${messageId?' AND d.message_id=?':''}`)
      .all(...(peerId?[peerId]:[]),...(messageId?[messageId]:[])).flatMap(row=>{
      const copy=deliveryFrom(row),origin=this.savedRetirement(copy);
      return origin?.promoted?[{copy,origin,createdAt:Number(row.created_at)}]:[];
    });
  }
  observeLegacyCodexDelivery(peerId:string,sessionId:string,messageId:string,evidence:string):boolean{
    const legacy=this.legacyCodexDeliveries(peerId,messageId).find(({origin})=>origin.sessionId===sessionId);
    return !!legacy&&!!this.transition(legacy.copy,'contextObserved',{expected:legacy.copy,evidence});
  }
  leave(roomId:string,peerId:string,expectedRevision?:number,now=Date.now()):RoomMember|undefined{
    return this.transaction(()=>{
      this.activeRoom(roomId,expectedRevision);
      const member=this.membership(roomId,peerId);
      if(!member)return undefined;
      statement(this.db,'UPDATE room_members SET left_at=? WHERE id=?').run(now,member.id);
      statement(this.db,`UPDATE message_recipients SET eligibility='cancelled',updated_at=?
        WHERE membership_id=? AND state='accepted' AND attempts=0`).run(now,member.id);
      statement(this.db,"UPDATE message_recipients SET state='unknown',updated_at=? WHERE membership_id=? AND state='sending'").run(now,member.id);
      statement(this.db,"UPDATE rooms SET kind='room',revision=revision+1 WHERE id=?").run(roomId);
      return{...member,leftAt:now};
    });
  }
  private activeRoom(id:string,expectedRevision?:number):Room{
    const room=this.room(id);
    if(!room)throw absent();
    if(room.archived||expectedRevision!==undefined&&room.revision!==expectedRevision)throw membershipChanged();
    return room;
  }
  archive(id:string,now=Date.now()):Room{
    return this.transaction(()=>{
      const room=this.room(id);if(!room)throw absent();
      if(!room.archived){
        statement(this.db,'UPDATE rooms SET archived=1,archived_at=?,revision=revision+1 WHERE id=?').run(now,id);
        if(room.kind==='room'){
          statement(this.db,`UPDATE message_recipients SET eligibility='cancelled',updated_at=?
            WHERE room_id=? AND state='accepted' AND attempts=0`).run(now,id);
          statement(this.db,"UPDATE message_recipients SET state='unknown',updated_at=? WHERE room_id=? AND state='sending'").run(now,id);
          statement(this.db,'UPDATE room_members SET left_at=? WHERE room_id=? AND left_at IS NULL').run(now,id);
        }
      }
      return this.room(id)!;
    });
  }
  restore(id:string):Room{
    return this.transaction(()=>{
      const room=this.room(id);if(!room)throw absent();
      if(!room.archived)return room;
      if(room.kind==='room')throw membershipChanged();
      for(const member of this.members(id))this.requireAvailable(member.peerId,room.kind);
      statement(this.db,'UPDATE rooms SET archived=0,archived_at=NULL,revision=revision+1 WHERE id=?').run(id);
      return this.room(id)!;
    });
  }
  setPaused(id:string,paused:boolean):void{
    this.activeRoom(id);
    statement(this.db,'UPDATE rooms SET paused=?,revision=revision+1 WHERE id=? AND paused<>?').run(Number(paused),id,Number(paused));
  }

  message(id:string):RoomMessage|undefined{
    const row=statement(this.db,'SELECT '+messageFields+' FROM room_messages m WHERE m.id=?').get(id);
    return row?messageFrom(row):undefined;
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
    const row=statement(this.db,'SELECT '+messageFields+' FROM room_messages m WHERE m.sender_id=? AND m.actor_scope=? AND m.call_id=?')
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
  recoveryMessage(roomId:string,membershipId:string,messageId:string):RoomMessage|undefined{
    const row=statement(this.db,'SELECT '+messageFields+` FROM room_messages m
      LEFT JOIN message_recipients d ON d.message_id=m.id AND d.membership_id=?
      WHERE m.room_id=? AND m.id=? AND (m.sender_membership_id=? OR d.eligibility='ready')`)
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
  pendingGroup(peerId?:string):RoomDelivery[]{return this.pendingDeliveries(peerId,true);}
  outboundFacts(roomId:string,senderMembershipId:string,active?:RoomOutboundActiveDelivery):RoomOutboundFacts{


    const row=statement(this.db,`WITH copies AS (
      SELECT m.id AS message_id,m.accepted_order,m.topic_id,d.peer_id,d.membership_id,d.addressed,
        d.reply_required,d.replied_at,d.reply_message_id,d.state,d.eligibility,d.attempts,d.delivery_epoch,
        (${openRoomReply}) AS reply_open
      FROM room_messages m JOIN rooms r ON r.id=m.room_id AND r.kind='room' AND r.archived=0
      JOIN room_members sender ON sender.id=m.sender_membership_id AND sender.left_at IS NULL
      JOIN message_recipients d ON d.message_id=m.id AND d.eligibility IN ('ready','deferred')
      JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
      WHERE m.room_id=? AND m.sender_membership_id=?
    ), classified AS MATERIALIZED (
      SELECT copies.*,CASE
        WHEN eligibility='deferred' THEN 'topic_held'
        WHEN state IN ('accepted','sending','runtimeQueued','held','unknown') THEN state
        WHEN state='contextObserved' AND reply_open THEN 'awaiting_reply'
      END AS bucket,
        (eligibility='ready' AND state IN ('contextObserved','responded') AND NOT reply_open) AS completed
      FROM copies
    ), active_copies AS MATERIALIZED (
      SELECT c.message_id,c.membership_id,c.peer_id,j.value->>'kind' AS kind
      FROM json_each(?) j CROSS JOIN classified c ON c.membership_id=? AND c.message_id=j.value->>'messageId'
      WHERE c.eligibility='ready' AND c.attempts=j.value->>'attempts' AND c.delivery_epoch=j.value->>'epoch'
        AND c.topic_id IS j.value->>'topicId'
        AND c.state=CASE WHEN j.value->>'kind'='midturn_observed' THEN 'contextObserved' ELSE 'sending' END
    ), latest AS (
      SELECT DISTINCT message_id,accepted_order FROM classified WHERE bucket IS NOT NULL
      ORDER BY accepted_order DESC LIMIT 5
    )
    SELECT (
      SELECT json_group_array(json_object('messageId',c.message_id,'topicId',c.topic_id,'peerId',c.peer_id,
        'membershipId',c.membership_id,'addressed',c.addressed,'state',c.state,'eligibility',c.eligibility,
        'attempts',c.attempts,'epoch',c.delivery_epoch,'activeDelivery',a.kind,'completed',c.completed,'replyRequired',c.reply_required,
        'replyOpen',c.reply_open,'repliedAt',c.replied_at,'replyMessageId',CASE WHEN c.reply_required=1 THEN c.reply_message_id ELSE (
          SELECT reply.id FROM room_messages reply
          JOIN message_recipients visible ON visible.message_id=reply.id AND visible.membership_id=? AND visible.eligibility='ready'
          WHERE reply.room_id=? AND reply.accepted_order>c.accepted_order
            AND reply.sender_membership_id=c.membership_id AND reply.intent<>'operator'
            AND reply.reply_source='explicit' AND (reply.in_reply_to=c.message_id OR reply.original_reply_to=c.message_id)
          ORDER BY reply.accepted_order DESC LIMIT 1
        ) END) ORDER BY c.accepted_order DESC,c.membership_id)
      FROM latest JOIN classified c ON c.message_id=latest.message_id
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
  passiveWakeBatch(membershipId:string,batch:{epoch:string;claims:readonly {id:string;attempts:number}[];injecting:boolean}):{count:number;oldestAt:number|null}{

    const row=statement(this.db,`SELECT count(DISTINCT d.message_id) AS count,min(m.created_at) AS oldestAt
      FROM json_each(?) AS claim
      CROSS JOIN message_recipients d ON d.message_id=json_extract(claim.value,'$.id') AND d.membership_id=?
      CROSS JOIN room_messages m ON m.id=d.message_id
      JOIN room_members member ON member.id=d.membership_id AND member.room_id=d.room_id
      JOIN rooms r ON r.id=member.room_id
      WHERE member.left_at IS NULL AND r.kind='room' AND r.archived=0 AND r.paused=0
      AND d.eligibility='ready' AND ${PASSIVE_ROOM_COPY_SQL}
      AND d.delivery_epoch=? AND d.attempts=json_extract(claim.value,'$.attempts')
      AND (d.state='contextObserved' OR ?=1 AND d.state='sending')`)
      .get(JSON.stringify(batch.claims),membershipId,batch.epoch,Number(batch.injecting))!;
    return{count:row.count as number,oldestAt:row.oldestAt as number|null};
  }
  oldestOutgoing(roomId:string,senderMembershipId:string,cutoff:number,recipients:Record<string,boolean>):OutstandingDeliveryFact|undefined{

    const row=statement(this.db,`SELECT m.id,d.state,m.created_at AS createdAt
      FROM message_recipients d CROSS JOIN room_messages m ON m.id=d.message_id
      JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
      JOIN json_each(?) eligible ON eligible.key=d.peer_id
      WHERE d.room_id=? AND d.state IN ('accepted','unknown') AND d.eligibility='ready'
      AND NOT (${PASSIVE_ROOM_COPY_SQL})
      AND (d.state='unknown' OR eligible.value=1) AND m.sender_membership_id=? AND m.created_at<=?
      ORDER BY m.created_at,m.accepted_order,d.state DESC,d.membership_id LIMIT 1`)
      .get(JSON.stringify(recipients),roomId,senderMembershipId,cutoff) as OutstandingDeliveryFact|undefined;
    return row&&{...row};
  }
  unsettledSince(membershipId:string):number|undefined{
    const row=statement(this.db,`SELECT min(m.created_at) AS since FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
      WHERE d.membership_id=? AND d.state IN ('sending','runtimeQueued','held','unknown')`).get(membershipId);
    return (row?.since??undefined) as number|undefined;
  }
  unsettledDeliveries(membershipId:string):RoomDelivery[]{
    return statement(this.db,`SELECT d.* FROM message_recipients d
      WHERE d.membership_id=? AND d.eligibility='ready' AND d.state IN ('sending','runtimeQueued','held','unknown')
      ORDER BY d.rowid`).all(membershipId).map(deliveryFrom);
  }
  pendingGroupActivity(peerId:string,options:{includePaused?:boolean}={}):RoomPendingActivity[]{
    return statement(this.db,`SELECT d.*,m.id,m.sender_id,m.sender_membership_id,m.accepted_order,m.topic_id,m.intent,m.broadcast,
      m.in_reply_to,m.original_reply_to,m.created_at,m.content_type
      FROM message_recipients d JOIN room_members rm ON rm.id=d.membership_id AND rm.left_at IS NULL
      JOIN rooms r ON r.id=d.room_id AND r.kind='room' AND r.archived=0 ${options.includePaused?'':'AND r.paused=0'}
      JOIN room_messages m ON m.id=d.message_id WHERE d.peer_id=? AND d.eligibility='ready' AND d.state='accepted'
      ORDER BY m.accepted_order`).all(peerId).map(row=>({delivery:deliveryFrom(row),message:pendingMessageFrom(row)}));
  }

  pendingGroupProjection(peerId:string,membershipId:string,limit=5,order:'summary'|'operator-first'='summary'):{total:number;addressed:number;operator:number;items:RoomPendingActivity[]}{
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
    const items=statement(this.db,`SELECT d.*,m.id,m.sender_id,m.sender_membership_id,m.accepted_order,m.topic_id,m.intent,m.broadcast,
      m.in_reply_to,m.original_reply_to,m.created_at,m.content_type
      FROM message_recipients d JOIN room_members rm ON rm.id=d.membership_id AND rm.left_at IS NULL
      JOIN rooms r ON r.id=d.room_id AND r.kind='room' AND r.archived=0 AND r.paused=0
      JOIN room_messages m ON m.id=d.message_id
      WHERE d.peer_id=? AND d.membership_id=? AND d.eligibility='ready' AND d.state='accepted'
      ORDER BY CASE WHEN ${order==='operator-first'?"m.intent='operator'":"d.addressed=1 OR m.intent='operator'"} THEN 0 ELSE 1 END,m.accepted_order LIMIT ?`)
      .all(peerId,membershipId,limit).map(row=>({delivery:deliveryFrom(row),message:pendingMessageFrom(row)}));
    return{total,addressed,operator,items};
  }
  private pendingDeliveries(peerId:string|undefined,groupOnly:boolean):RoomDelivery[]{
    return statement(this.db,`SELECT d.* FROM message_recipients d JOIN room_members rm ON rm.id=d.membership_id AND rm.left_at IS NULL
      JOIN rooms r ON r.id=d.room_id AND r.archived=0 AND r.paused=0 JOIN room_messages m ON m.id=d.message_id
      WHERE d.eligibility='ready' AND d.state='accepted'`+(groupOnly?" AND r.kind='room'":'')+(peerId?' AND d.peer_id=?':'')+' ORDER BY m.accepted_order,d.rowid')
      .all(...(peerId?[peerId]:[])).map(deliveryFrom);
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
      if(input.topic&&(!input.topic.reopen||input.topic.close))this.topics.apply(room.id,input.topic,now);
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
      return{message:this.message(id)!,deliveries:this.deliveries(id),reused:false,...(resolutions.length?{resolutions}:{})};
    });
  }

  claim(key:RoomDeliveryKey,epoch:string|null,attempts?:number,now=Date.now()):boolean{
    return statement(this.db,`UPDATE message_recipients SET state='sending',delivery_epoch=?,attempts=attempts+1,updated_at=?
      WHERE message_id=? AND membership_id=? AND state='accepted' AND eligibility='ready'
      AND (? IS NULL OR attempts=?) AND EXISTS(SELECT 1 FROM room_members rm JOIN rooms r ON r.id=rm.room_id
        WHERE rm.id=message_recipients.membership_id AND rm.left_at IS NULL AND r.archived=0 AND r.paused=0)`)
      .run(epoch,now,key.messageId,key.membershipId,attempts??null,attempts??null).changes===1;
  }
  transition(key:RoomDeliveryKey,state:RoomDeliveryState,options:{expected?:Pick<RoomDelivery,'attempts'|'epoch'>;
    evidence?:string;error?:string;now?:number}={}):RoomDelivery|undefined{
    return this.transaction(()=>{
      const before=this.delivery(key),expected=options.expected;
      if(!before||before.eligibility==='cancelled'||expected&&(expected.attempts!==before.attempts||expected.epoch!==before.epoch)||
        !canTransitionDelivery(before.state,state))return undefined;
      if((state==='responded'||state==='accepted'&&before.state==='unknown')&&this.room(before.roomId)?.kind!=='pair')return undefined;
      const row=statement(this.db,`UPDATE message_recipients SET state=?,evidence=?,error=?,updated_at=?
        WHERE message_id=? AND membership_id=? RETURNING *`).get(state,options.evidence??null,options.error??null,options.now??Date.now(),key.messageId,key.membershipId)!;
      return deliveryFrom(row);
    });
  }


  cancelClaim(key:RoomDeliveryKey,expected:Pick<RoomDelivery,'attempts'|'epoch'>,previous:Pick<RoomDelivery,'epoch'|'updatedAt'>):boolean{
    return statement(this.db,`UPDATE message_recipients SET state='accepted',attempts=attempts-1,delivery_epoch=?,updated_at=?
      WHERE message_id=? AND membership_id=? AND state='sending' AND eligibility='ready' AND attempts=? AND delivery_epoch IS ?`)
      .run(previous.epoch,previous.updatedAt,key.messageId,key.membershipId,expected.attempts,expected.epoch).changes===1;
  }
  recoverRoomDeliveries(now=Date.now()):void{
    statement(this.db,`UPDATE message_recipients SET state='unknown',updated_at=?
      WHERE state='sending' AND room_id IN (SELECT id FROM rooms WHERE kind='room')`).run(now);
  }

  holdAttemptedDeliveries(membershipId:string,now=Date.now()):RoomDelivery[]{
    statement(this.db,`UPDATE message_recipients SET state='held',updated_at=?
      WHERE membership_id=? AND eligibility='ready' AND (state='sending' OR (state='accepted' AND attempts>0))`).run(now,membershipId);
    return statement(this.db,`SELECT * FROM message_recipients WHERE membership_id=? AND eligibility='ready'
      AND state IN ('held','unknown','runtimeQueued') ORDER BY rowid`).all(membershipId).map(deliveryFrom);
  }
  topic(id:string):RoomTopic|undefined{return this.topics.topic(id);}
  topicDeadlines():RoomTopic[]{return this.topics.deadlines();}
  joinTopic(topicId:string,membershipId:string,revision?:number):RoomDeliveryKey[]{return this.topics.join(topicId,membershipId,revision);}
  releaseTopic(plan:RoomTopicRelease):RoomDeliveryKey[]|undefined{return this.topics.release(plan);}
}
