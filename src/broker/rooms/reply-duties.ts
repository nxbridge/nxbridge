import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import type {RoomReplyDuty} from '../../storage/rooms.js';
import {roomReplyOwedNotice} from '../../integration/room-copy.js';
import {roomAlias} from './presentation.js';

const noticeId=(duty:RoomReplyDuty)=>'reply-owed:'+duty.owingMembershipId+':'+duty.messageId;


export class RoomReplyDuties {
  constructor(private store:Store,private enqueue:(waitingMemberId:string,id:string,message:string)=>void){}

  ended(peer:Peer):void{
    const current=this.store.getPeer(peer.id),membership=this.store.cooperationFor(peer.id);
    if(!current||current.sessionId!==peer.sessionId||membership?.kind!=='room')return;
    for(const duty of this.store.rooms.replyDuties({owingMemberId:peer.id}))
      this.enqueue(duty.waitingMemberId,noticeId(duty),roomReplyOwedNotice(roomAlias(this.store,membership.id,current.id),duty.messageId,this.store.peer(duty.waitingMemberId).host));
  }

  currentNoticeIds(waitingMemberId:string):Set<string>{
    return new Set(this.store.rooms.replyDuties({waitingMemberId}).map(noticeId));
  }
}
