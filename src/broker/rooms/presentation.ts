import type {RoomDelivery,RoomMessage} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {RoomReceiptToken} from '../../hosts/host-contract.js';
import {roomReplyHint} from '../../integration/room-copy.js';
import {memberDisplayName} from '../../shared/host-metadata.js';
import {hostLabel,type Peer} from '../../types.js';

export type RoomRouteMember=Pick<Peer,'host'>&Partial<Pick<Peer,'id'|'name'|'owner'>>;

export function roomMemberName(member:RoomRouteMember):string{
  return memberDisplayName(member);
}

export function roomAddressRank(member:RoomRouteMember,alias:string):number{
  if(member.id?.toLowerCase()===alias)return 3;
  if(roomMemberName(member).toLowerCase()===alias||member.name?.toLowerCase()===alias)return 2;
  return member.host===alias||hostLabel(member.host).toLowerCase()===alias?1:0;
}


export function roomAlias(store:Store,roomId:string,peerId:string):string{
  const peer=store.peer(peerId),name=roomMemberName(peer),alias=name.toLowerCase(),rank=roomAddressRank(peer,alias);
  return /^[\p{L}\p{N}_-]+$/u.test(name)&&!['all','op'].includes(alias)&&
    !store.rooms.members(roomId).some(member=>member.peerId!==peerId&&roomAddressRank(store.peer(member.peerId),alias)>=rank)?
    name:peer.id;
}

export function roomHeader(store:Store,message:RoomMessage,delivery:RoomDelivery,receipt?:RoomReceiptToken):string{
  const from=roomAlias(store,message.roomId,message.senderId);
  const names=store.rooms.deliveries(message.id).filter(copy=>copy.addressed).map(copy=>roomAlias(store,message.roomId,copy.peerId));
  const to=message.intent==='operator'?'op':message.broadcast?'all':names.join(',')||'none';
  const parent=message.inReplyTo?' '+(store.rooms.room(message.roomId)!.kind==='room'?'re=':'in_reply_to=')+message.inReplyTo:'';
  return`[nxbridge message_id=${message.id} from ${JSON.stringify(from)} to ${JSON.stringify(to)} topic ${message.topicId?.slice(0,8)??'-'}${message.intent==='close'?' intent=close':''}${delivery.replyRequired?' reply_expected':''}${parent}${receipt?' room_receipt='+receipt.id+' room_anchor='+receipt.anchor:''}; ${roomReplyHint(store.peer(delivery.peerId).host,from,message.id)}]`;
}

export function receivedRoomMessage(store:Store,message:RoomMessage,delivery:RoomDelivery,body=message.body){
  return{message_id:message.id,room_id:message.roomId,topic_id:message.topicId,
    from:roomAlias(store,message.roomId,message.senderId),sender_member_id:message.senderId,
    to:store.rooms.deliveries(message.id).filter(copy=>copy.addressed).map(copy=>roomAlias(store,message.roomId,copy.peerId)),
    addressed:delivery.addressed,reply_expected:delivery.replyRequired,intent:message.intent,
    ...(message.inReplyTo?{in_reply_to:message.inReplyTo,reply_source:message.replySource}:{}),
    message:body,header:roomHeader(store,message,delivery),image_refs:message.attachments.map(attachment=>attachment.ref)};
}

export function roomInboxBatchHeader(header:string,messageIds:readonly string[]):string{
  return messageIds.length>1?'[nxbridge batch count='+messageIds.length+' message_ids='+messageIds.join(',')+']\n'+header:header;
}


export function roomInboxReceipt(header:string):{messageId:string;roomReceipt:RoomReceiptToken}|undefined{
  if(/[\r\n]/.test(header)||!header.endsWith(']'))return;
  const opening=/^\[nxbridge (?:message_id=|system_notice source=[\w-]+ notice_id=)([\w:.-]+)(?: |\])/.exec(header);
  const token=/ room_receipt=([\w-]+) room_anchor=([\w:.-]+)(?:;|\])/.exec(header);
  if(opening&&token&&opening[1]===token[2])return{messageId:opening[1]!,roomReceipt:{id:token[1]!,anchor:token[2]!}};
}
