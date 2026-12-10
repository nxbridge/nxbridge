import {randomUUID} from 'node:crypto';
import {BridgeError} from '../../shared/errors.js';
import type {Room,RoomAcceptance,RoomAddressee,RoomDeliveryKey,RoomIntent,RoomMember,RoomMessage,RoomTopic,RoomTopicPlan,RoomTopicRelease} from '../../shared/room-model.js';


export const TOPIC_RELEASE_TIMING={quietMs:15000,awaitingReplyMs:90000,maxHeldMs:300000} as const;

export interface RoomTopicInput {
  room:Room;
  members:readonly RoomMember[];
  sender:{id:string};
  addressees:readonly RoomAddressee[];
  reply?:RoomMessage;
  intent:RoomIntent;
  all:boolean;
  close:boolean;
  now:number;
}

export interface RoomTopicDecision {
  topic?:RoomTopicPlan;
  deferredMembershipIds?:readonly string[];
  release?:(accepted:RoomAcceptance)=>RoomDeliveryKey[];
}

interface TopicFacts {
  replyTopics(roomId:string,originalId:string):string[];
  participants(id:string):string[];
  oldestHeld(id:string):number|null;
  latestOrder(id:string):number;
  hasOpenReplies(id:string):boolean;
  shortenRelease(id:string,at:number):void;
}

export interface TopicReleaseStore {
  transaction<T>(work:()=>T):T;
  rooms:{
    topics:TopicFacts;
    promotedPairOriginal(roomId:string,messageId:string,membershipId:string):boolean;
    recoveryMessage(roomId:string,membershipId:string,messageId:string):RoomMessage|undefined;
    topic(id:string):RoomTopic|undefined;
    message(id:string):RoomMessage|undefined;
    topicDeadlines():RoomTopic[];
    members(roomId:string):RoomMember[];
    releaseTopic(plan:RoomTopicRelease):RoomDeliveryKey[]|undefined;
    joinTopic(topicId:string,membershipId:string,revision?:number):RoomDeliveryKey[];
  };
}


export class TopicRelease {
  constructor(private store:TopicReleaseStore,private notify:()=>void,
    private timing:{quietMs:number;awaitingReplyMs:number;maxHeldMs:number}=TOPIC_RELEASE_TIMING){}

  private deadline(activityAt:number,oldestHeld:number,pendingReply:boolean):number{
    return Math.min(activityAt+(pendingReply?this.timing.awaitingReplyMs:this.timing.quietMs),oldestHeld+this.timing.maxHeldMs);
  }

  plan(input:RoomTopicInput):RoomTopicDecision{
    if(input.intent==='operator'||input.room.kind==='pair'&&!input.close)return{};
    const rooms=this.store.rooms,reply=input.reply,sender=input.members.find(member=>member.peerId===input.sender.id);
    const pair=input.room.kind==='pair';
    const legacy=!!reply&&!reply.topicId&&!!sender&&(pair
      ?reply.intent==='message'&&!!rooms.recoveryMessage(input.room.id,sender.id,reply.id)
      :rooms.promotedPairOriginal(input.room.id,reply.id,sender.id));

    const continuations=legacy?rooms.topics.replyTopics(input.room.id,reply.id):[];
    if(input.close&&continuations.length>1)throw new BridgeError('room_topic_required','原配对消息关联多个话题，请引用要结案话题中的消息。');
    const topicId=reply?.topicId??(continuations.length===1?continuations[0]:undefined);
    const current=topicId?rooms.topic(topicId):undefined;
    if(input.close&&!current&&legacy&&topicId===undefined)
      throw new BridgeError('legacy_reply_use_resolves','旧配对请求没有房间话题。请用 resolves 处理义务；正文可作为普通回复发送。');
    if(input.close&&!current)
      throw new BridgeError('room_topic_required','结案需要引用当前房间的话题消息或原配对任务。');
    const liveMembers=new Set(input.members.map(member=>member.id));
    const id=current?.id??randomUUID(),previous=current?rooms.topics.participants(id).filter(member=>liveMembers.has(member)):[];
    const addressed=new Set(input.addressees.map(value=>value.peerId));
    const participants=new Set(previous);

    for(const member of input.members)if(pair||member.peerId===input.sender.id||!input.all&&addressed.has(member.peerId))participants.add(member.id);
    const reopening=!!current&&current.closedAt!==null,broadcast=input.all||input.close||!current||reopening;
    const deferred=broadcast?[]:input.members.filter(member=>member.peerId!==input.sender.id&&!participants.has(member.id)).map(member=>member.id);
    const oldest=current?rooms.topics.oldestHeld(id):null;
    const hasHeld=oldest!==null||deferred.length>0;
    const pending=input.addressees.some(value=>value.replyRequired)||!!current&&rooms.topics.hasOpenReplies(id);
    const topic:RoomTopicPlan={id,...(current?{expectedRevision:current.revision}:{}),
      participantMembershipIds:[...participants],nextReleaseAt:input.all||input.close?null:hasHeld?this.deadline(input.now,oldest??input.now,pending):null,
      ...(input.close?{close:true}:{}),...(reopening?{reopen:true}:{})};
    const joined=[...participants].filter(member=>!previous.includes(member));
    return{topic,deferredMembershipIds:deferred,
      ...((input.all||input.close||reopening||!!current&&joined.length>0)?{release:(accepted:RoomAcceptance)=>{
        if(accepted.reused)return[];
        const saved=rooms.topic(id)!;
        return rooms.releaseTopic({topicId:id,revision:saved.revision,throughOrder:rooms.topics.latestOrder(id),
          ...(input.all||input.close||reopening?{nextReleaseAt:null}:{membershipIds:joined})})??[];
      }}:{})};
  }

  follow(input:{room:Room;member:RoomMember;topicId:string}):RoomDeliveryKey[]{
    const topic=this.store.rooms.topic(input.topicId);
    if(!topic||topic.roomId!==input.room.id)return[];
    const released=this.store.rooms.joinTopic(topic.id,input.member.id,topic.revision);
    if(released.length)this.notify();
    return released;
  }

  committed(accepted:RoomAcceptance):void{if(!accepted.reused)this.notify();}

  settled(messageIds:readonly string[]):void{
    const rooms=this.store.rooms,topics=new Set(messageIds.map(id=>rooms.message(id)?.topicId));
    for(const id of topics){
      if(!id||rooms.topics.hasOpenReplies(id))continue;
      const topic=rooms.topic(id),oldest=rooms.topics.oldestHeld(id);
      if(topic&&oldest!==null)rooms.topics.shortenRelease(id,this.deadline(topic.lastActivityAt,oldest,false));
    }
  }


  tick(now=Date.now()):RoomDeliveryKey[]{
    const released:RoomDeliveryKey[]=[];
    for(const observed of this.store.rooms.topicDeadlines())if(observed.nextReleaseAt!==null&&observed.nextReleaseAt<=now){
      this.store.transaction(()=>{
        const topic=this.store.rooms.topic(observed.id);
        if(!topic||topic.revision!==observed.revision)return;
        const oldest=this.store.rooms.topics.oldestHeld(topic.id);
        const due=oldest===null?null:this.deadline(topic.lastActivityAt,oldest,this.store.rooms.topics.hasOpenReplies(topic.id));
        const keys=this.store.rooms.releaseTopic({topicId:topic.id,revision:topic.revision,
          throughOrder:due!==null&&(topic.closedAt!==null||due<=now)?this.store.rooms.topics.latestOrder(topic.id):0,
          nextReleaseAt:due!==null&&topic.closedAt===null&&due>now?due:null});
        if(keys)released.push(...keys);
      });
    }
    if(released.length)this.notify();
    return released;
  }
}
