import type {DatabaseSync} from 'node:sqlite';
import {BridgeError} from '../shared/errors.js';
import type {RoomDeliveryKey,RoomTopic,RoomTopicPlan,RoomTopicRelease} from '../shared/room-model.js';
import {statement} from './sql-statements.js';

type Row=Record<string,unknown>;
const topicFrom=(r:Row):RoomTopic=>({id:r.id as string,roomId:r.room_id as string,createdAt:r.created_at as number,
  lastActivityAt:r.last_activity_at as number,closedAt:r.closed_at as number|null,revision:r.revision as number,nextReleaseAt:r.next_release_at as number|null});
type Transaction=<T>(fn:()=>T)=>T;
const changed=()=>new BridgeError('topic_changed','话题已发生变化，请按最新状态继续。');

export class RoomTopics {
  constructor(private db:DatabaseSync,private transaction:Transaction){}

  topic(id:string):RoomTopic|undefined{
    const row=statement(this.db,'SELECT * FROM work_topics WHERE id=?').get(id);
    return row?topicFrom(row):undefined;
  }
  replyTopics(roomId:string,originalId:string):string[]{
    return statement(this.db,`SELECT DISTINCT topic_id FROM room_messages
      WHERE room_id=? AND in_reply_to=? AND topic_id IS NOT NULL LIMIT 2`)
      .all(roomId,originalId).map(row=>String(row.topic_id));
  }
  deadlines():RoomTopic[]{
    return statement(this.db,`SELECT t.* FROM work_topics t JOIN rooms r ON r.id=t.room_id
      WHERE r.archived=0 AND t.next_release_at IS NOT NULL ORDER BY t.next_release_at,t.id`).all().map(topicFrom);
  }
  participants(id:string):string[]{
    return statement(this.db,'SELECT membership_id FROM topic_participants WHERE topic_id=? ORDER BY rowid')
      .all(id).map(row=>row.membership_id as string);
  }
  oldestHeld(id:string):number|null{
    return (statement(this.db,`SELECT min(m.created_at) AS oldest FROM room_messages m JOIN message_recipients d ON d.message_id=m.id
      WHERE m.topic_id=? AND d.eligibility='deferred' AND d.state='accepted' AND d.attempts=0`).get(id)?.oldest??null) as number|null;
  }
  throughOrder(id:string,membershipId:string):number|null{
    return (statement(this.db,'SELECT through_order FROM topic_release_watermarks WHERE topic_id=? AND membership_id=?').get(id,membershipId)?.through_order??null) as number|null;
  }
  latestOrder(id:string):number{
    return (statement(this.db,'SELECT max(accepted_order) AS latest FROM room_messages WHERE topic_id=?').get(id)?.latest??0) as number;
  }
  firstOrder(id:string):number|undefined{
    return (statement(this.db,'SELECT first_order FROM work_topics WHERE id=?').get(id)?.first_order??undefined) as number|undefined;
  }
  rememberFirstOrder(id:string,order:number):void{
    statement(this.db,'UPDATE work_topics SET first_order=? WHERE id=? AND first_order IS NULL').run(order,id);
  }
  hasOpenReplies(id:string,except?:{messageId:string;recipientId:string}):boolean{
    return !!statement(this.db,`SELECT 1 FROM room_messages m JOIN message_recipients d ON d.message_id=m.id
      JOIN room_members r ON r.id=d.membership_id WHERE m.topic_id=? AND r.left_at IS NULL
        AND d.reply_required=1 AND d.replied_at IS NULL AND d.eligibility='ready'
        AND d.state NOT IN ('refused','expired') AND (? IS NULL OR m.id<>? OR d.peer_id<>?) LIMIT 1`)
      .get(id,except?.messageId??null,except?.messageId??null,except?.recipientId??null);
  }


  apply(roomId:string,plan:RoomTopicPlan,now:number):void{
    const current=this.topic(plan.id);
    if(current){
      if(current.roomId!==roomId||current.revision!==plan.expectedRevision||current.closedAt!==null&&!plan.reopen)throw changed();
      statement(this.db,`UPDATE work_topics SET last_activity_at=?,closed_at=?,next_release_at=?,revision=revision+1
        WHERE id=?`).run(now,plan.close?now:null,plan.nextReleaseAt===undefined?current.nextReleaseAt:plan.nextReleaseAt,plan.id);
    }else{
      if(plan.expectedRevision!==undefined)throw changed();
      statement(this.db,`INSERT INTO work_topics(id,room_id,created_at,last_activity_at,closed_at,next_release_at)
        VALUES(?,?,?,?,?,?)`).run(plan.id,roomId,now,now,plan.close?now:null,plan.nextReleaseAt??null);
    }
    for(const membershipId of plan.participantMembershipIds??[])this.addParticipant(plan.id,roomId,membershipId,now);
  }

  private addParticipant(topicId:string,roomId:string,membershipId:string,now:number):boolean{
    return statement(this.db,`INSERT INTO topic_participants(topic_id,room_id,membership_id,joined_at)
      VALUES(?,?,?,?) ON CONFLICT(topic_id,membership_id) DO NOTHING`).run(topicId,roomId,membershipId,now).changes>0;
  }

  join(topicId:string,membershipId:string,expectedRevision?:number,now=Date.now()):RoomDeliveryKey[]{
    return this.transaction(()=>{
      const topic=this.topic(topicId);
      if(!topic||expectedRevision!==undefined&&expectedRevision!==topic.revision)throw changed();
      if(!statement(this.db,`SELECT 1 FROM room_members m JOIN rooms r ON r.id=m.room_id
        WHERE m.id=? AND m.room_id=? AND m.left_at IS NULL AND r.archived=0`).get(membershipId,topic.roomId))throw changed();
      if(this.addParticipant(topic.id,topic.roomId,membershipId,now))
        statement(this.db,'UPDATE work_topics SET revision=revision+1 WHERE id=?').run(topicId);
      return this.unlock(topic,this.latestOrder(topic.id),[membershipId]);
    });
  }

  release(plan:RoomTopicRelease):RoomDeliveryKey[]|undefined{
    return this.transaction(()=>{
      const topic=this.topic(plan.topicId);
      if(!topic||topic.revision!==plan.revision)return undefined;
      const unlocked=this.unlock(topic,Math.min(plan.throughOrder,this.latestOrder(topic.id)),plan.membershipIds);
      statement(this.db,'UPDATE work_topics SET next_release_at=?,revision=revision+1 WHERE id=?')
        .run(plan.nextReleaseAt===undefined?topic.nextReleaseAt:plan.nextReleaseAt,topic.id);
      return unlocked;
    });
  }

  private unlock(topic:RoomTopic,throughOrder:number,membershipIds?:readonly string[]):RoomDeliveryKey[]{
    const members=statement(this.db,`SELECT m.id FROM room_members m JOIN rooms r ON r.id=m.room_id
      WHERE m.room_id=? AND m.left_at IS NULL AND r.archived=0`).all(topic.roomId)
      .map(row=>row.id as string).filter(id=>membershipIds===undefined||membershipIds.includes(id));
    const change=statement(this.db,`UPDATE message_recipients SET eligibility='ready'
      WHERE membership_id=? AND eligibility='deferred' AND state='accepted' AND attempts=0 AND message_id IN
         (SELECT id FROM room_messages WHERE topic_id=? AND accepted_order<=?)
      RETURNING message_id`);
    const mark=statement(this.db,`INSERT INTO topic_release_watermarks(topic_id,room_id,membership_id,through_order)
      VALUES(?,?,?,?) ON CONFLICT(topic_id,membership_id) DO UPDATE SET through_order=max(through_order,excluded.through_order)`);
    return members.flatMap(membershipId=>{
      const rows=change.all(membershipId,topic.id,throughOrder);
      mark.run(topic.id,topic.roomId,membershipId,throughOrder);
      return rows.map(row=>({messageId:row.message_id as string,membershipId}));
    });
  }
}
