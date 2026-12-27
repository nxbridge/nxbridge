import type {RoomDelivery,RoomMember,RoomMessage,RoomReplyResolution} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {RoomReceiptToken} from '../../hosts/host-contract.js';
import {roomReplyHint} from '../../integration/room-copy.js';
import {memberDisplayName} from '../../shared/host-metadata.js';
import {SHORT_MESSAGE_ID_MIN} from '../../shared/message-ids.js';
import {hostLabel,type Peer} from '../../types.js';
import {shortRoomMessageId} from './message-ids.js';

export type RoomRouteMember=Pick<Peer,'host'>&Partial<Pick<Peer,'id'|'name'|'owner'>>;
export interface RoomHeaderOptions {shortIds?:boolean;omitReplyHint?:boolean;tip?:string;presentation?:ReturnType<typeof roomPresentation>}
export interface ReceivedRoomMessageOptions {shortMessageId?:boolean;shortRefs?:boolean;presentation?:ReturnType<typeof roomPresentation>}

export function roomMemberName(member:RoomRouteMember):string{
  return memberDisplayName(member);
}

export function roomAddressRank(member:RoomRouteMember,alias:string):number{
  if(member.id?.toLowerCase()===alias)return 3;
  if(roomMemberName(member).toLowerCase()===alias||member.name?.toLowerCase()===alias)return 2;
  return member.host===alias||hostLabel(member.host).toLowerCase()===alias?1:0;
}


export function roomMemberAddress(peer:Peer,members:()=>readonly RoomMember[],lookup:(id:string)=>Peer):string{
  const name=roomMemberName(peer),alias=name.toLowerCase(),rank=roomAddressRank(peer,alias);
  return /^[\p{L}\p{N}_-]+$/u.test(name)&&!['all','op'].includes(alias)&&
    !members().some(member=>member.peerId!==peer.id&&roomAddressRank(lookup(member.peerId),alias)>=rank)?
    name:peer.id;
}

export function roomAlias(store:Store,roomId:string,peerId:string):string{
  return roomMemberAddress(store.peer(peerId),()=>store.rooms.members(roomId),id=>store.peer(id));
}


export function roomPresentation(store:Store,roomId:string){
  let members:RoomMember[]|undefined;
  const peers=new Map<string,Peer>(),aliases=new Map<string,string>();
  const roster=()=>members??=store.rooms.members(roomId);
  function peer(id:string){
    let value=peers.get(id);
    if(!value)peers.set(id,value=store.peer(id));
    return value;
  }
  function alias(id:string){
    let value=aliases.get(id);
    if(value===undefined)aliases.set(id,value=roomMemberAddress(peer(id),roster,peer));
    return value;
  }
  return{peer,alias};
}

function addressees(store:Store,message:RoomMessage,alias:(id:string)=>string){
  if(message.intent==='operator')return 'op';
  if(message.broadcast)return 'all';
  return store.rooms.deliveries(message.id).filter(copy=>copy.addressed).map(copy=>alias(copy.peerId));
}

type HistoryMessage=RoomMessage&{deliveries:(RoomDelivery&{replyResolution?:RoomReplyResolution})[]};


export function modelRoomHistory(history:{room_id:string;messages:HistoryMessage[]}){
  return{...history,messages:history.messages.map(message=>{
    const {roomId,callId,senderMembershipId,attachments,via,topicId,inReplyTo,deliveries,...facts}=message;
    return{...facts,...(topicId?{topicId}:{}),...(inReplyTo?{inReplyTo}:{}),...(via?{via}:{}),
      ...(attachments.length?{attachments}:{}),
      deliveries:deliveries.map(({peerId,state,addressed,replyRequired,eligibility,replyResolution,replyMessageId,repliedAt,error})=>({
        peerId,state,addressed,replyRequired,...(eligibility!=='ready'?{eligibility}:{}),
        ...(replyResolution?{replyResolution}:{}),...(replyMessageId?{replyMessageId}:{}),
        ...(repliedAt!==null?{repliedAt}:{}),...(error?{error}:{}),
      })),
    };
  })};
}

export function roomHeader(store:Store,message:RoomMessage,delivery:RoomDelivery,receipt?:RoomReceiptToken,options:RoomHeaderOptions={}):string{
  const {peer,alias}=options.presentation??roomPresentation(store,message.roomId);
  const from=alias(message.senderId),names=addressees(store,message,alias);
  const to=typeof names==='string'?names:names.join(',')||'none';
  const id=options.shortIds?shortRoomMessageId(store,message.roomId,message.id):message.id;
  const replyId=message.inReplyTo?(options.shortIds?shortRoomMessageId(store,message.roomId,message.inReplyTo):message.inReplyTo):undefined;
  const parent=replyId?' '+(store.rooms.room(message.roomId)!.kind==='room'?'re=':'in_reply_to=')+replyId:'';
  const topic=!message.inReplyTo&&message.topicId?' topic '+message.topicId.slice(0,8):'';
  const duty=store.rooms.replyPresentation(delivery);
  const reply=duty?.open?duty.policy==='any'?' reply_expected=any':' reply_expected':'';
  const hint=options.omitReplyHint?'':'; '+roomReplyHint(peer(delivery.peerId).host,from,
    options.shortIds?id:shortRoomMessageId(store,message.roomId,message.id));
  const tip=options.tip?'; tip='+JSON.stringify(options.tip):'';
  return`[nxbridge message_id=${id} from ${JSON.stringify(from)} to ${JSON.stringify(to)}${topic}${message.intent==='close'?' intent=close':''}${reply}${parent}${receipt?' room_receipt='+receipt.id+' room_anchor='+receipt.anchor:''}${hint}${tip}]`;
}


export function receivedRoomMessage(store:Store,message:RoomMessage,delivery:RoomDelivery,body=message.body,options:ReceivedRoomMessageOptions={}){
  const {alias}=options.presentation??roomPresentation(store,message.roomId);
  const to=addressees(store,message,alias);
  const id=options.shortMessageId?shortRoomMessageId(store,message.roomId,message.id):message.id;
  const inReplyTo=message.inReplyTo?(options.shortRefs?shortRoomMessageId(store,message.roomId,message.inReplyTo):message.inReplyTo):undefined;
  const topicId=!message.inReplyTo&&message.topicId?(options.shortRefs?message.topicId.slice(0,8):message.topicId):undefined;
  const imageRefs=message.attachments.map(attachment=>attachment.ref);
  const duty=store.rooms.replyPresentation(delivery);
  return{
    message_id:id,
    from:alias(message.senderId),
    to,
    ...(delivery.addressed?{addressed:true as const}:{}),
    ...(duty?.open?{reply_expected:true as const,...(duty.policy?{reply_policy:duty.policy}:{})}:{}),
    ...(duty?.resolution?{reply_resolution:duty.resolution}:{}),
    ...(message.intent!=='message'?{intent:message.intent}:{}),
    ...(topicId?{topic_id:topicId}:{}),
    ...(inReplyTo?{in_reply_to:inReplyTo,...(message.replySource!=='explicit'?{reply_source:message.replySource}:{})}:{}),
    message:body,
    ...(imageRefs.length?{image_refs:imageRefs}:{}),
  };
}

export function roomInboxBatchHeader(header:string,messageIds:readonly string[]):string{
  return messageIds.length>1?'[nxbridge batch count='+messageIds.length+' message_ids='+messageIds.join(',')+']\n'+header:header;
}


export function roomInboxReceipt(header:string):{messageId:string;roomReceipt:RoomReceiptToken}|undefined{
  if(/[\r\n]/.test(header)||!header.endsWith(']'))return;
  const opening=/^\[nxbridge (?:message_id=|system_notice source=[\w-]+ notice_id=)([\w:.-]+)(?: |\])/.exec(header);
  const token=/ room_receipt=([\w-]+) room_anchor=([\w:.-]+)(?:;|\])/.exec(header);
  if(opening&&token&&(opening[1]===token[2]||opening[1]!.length>=SHORT_MESSAGE_ID_MIN&&token[2]!.startsWith(opening[1]!)))
    return{messageId:token[2]!,roomReceipt:{id:token[1]!,anchor:token[2]!}};
}
