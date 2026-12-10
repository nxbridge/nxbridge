import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import type {RoomReplyDuty} from '../../storage/rooms.js';
import {roomReplyOwedNotice} from '../../integration/room-copy.js';
import {roomAlias} from './presentation.js';
import type {RuntimeNotice} from '../health/contracts.js';

const noticeId=(duty:RoomReplyDuty)=>'reply-owed:'+duty.owingMembershipId+':'+duty.messageId;
export const isRoomReplyOwed=(notice:RuntimeNotice)=>notice.kind==='room:reply_owed';

function dutyText(store:Store,duty:RoomReplyDuty,waiting:Peer):string{
  const alias=roomAlias(store,duty.roomId,duty.owingMemberId);
  return roomReplyOwedNotice(Buffer.byteLength(alias)<=64?alias:duty.owingMemberId,duty.messageId,waiting.host);
}


export function currentRoomReplyNotices(store:Store,waiting:Peer,roomId:string,membershipId:string):Map<string,string>{
  const duties=store.rooms.replyDuties({waitingMemberId:waiting.id});
  return new Map(duties.filter(duty=>duty.roomId===roomId&&duty.waitingMembershipId===membershipId)
    .map(duty=>[noticeId(duty),dutyText(store,duty,waiting)]));
}


export class RoomReplyDuties {
  constructor(private store:Store,private enqueue:(waitingMemberId:string,id:string,message:string)=>void){}

  ended(peer:Peer):void{
    const current=this.store.getPeer(peer.id),membership=this.store.cooperationFor(peer.id);
    if(!current||current.sessionId!==peer.sessionId||membership?.kind!=='room')return;
    for(const duty of this.store.rooms.replyDuties({owingMemberId:peer.id}))
      this.enqueue(duty.waitingMemberId,noticeId(duty),dutyText(this.store,duty,this.store.peer(duty.waitingMemberId)));
  }

  currentNoticeIds(waitingMemberId:string):Set<string>{
    return new Set(this.store.rooms.replyDuties({waitingMemberId}).map(noticeId));
  }
}
