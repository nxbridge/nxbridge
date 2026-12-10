import type {RoomReplyPolicy,RoomResolution} from '../shared/room-model.js';

export const roomReplyKey=(messageId:string)=>'roomReply:'+messageId;
export interface RoomReplyFact {
  policy?:RoomReplyPolicy;
  winner?:string;
  withdrawn?:true;
  bookkeeping?:string[];
  resolutions?:RoomResolution[];
}


const noDirectClosure=`(m.topic_id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM room_messages closure JOIN work_topics closed ON closed.id=closure.topic_id
    WHERE closure.room_id=m.room_id AND closure.in_reply_to=m.id AND closure.intent='close'
      AND closure.sender_membership_id=m.sender_membership_id AND closed.closed_at IS NOT NULL
  ))`;
export const openRoomReply=`d.reply_required=1 AND d.replied_at IS NULL AND d.eligibility='ready'
  AND d.state NOT IN ('responded','refused','expired') AND ${noDirectClosure}
  AND NOT EXISTS (SELECT 1 FROM work_topics rt WHERE rt.id=m.topic_id AND rt.closed_at IS NOT NULL)
  AND EXISTS (SELECT 1 FROM room_members author WHERE author.id=m.sender_membership_id AND author.left_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM settings rr WHERE rr.key='roomReply:'||m.id AND CASE WHEN json_valid(rr.value) THEN
    json_extract(rr.value,'$.withdrawn')=1 OR json_extract(rr.value,'$.winner') IS NOT NULL
    OR d.membership_id IN (SELECT value FROM json_each(rr.value,'$.bookkeeping')) END)`;
