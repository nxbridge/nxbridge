import assert from 'node:assert/strict';
import test from 'node:test';
import {TopicRelease} from '../broker/rooms/topic-release.js';
import {Store} from '../storage/store.js';
import type {RoomMessage} from '../shared/room-model.js';
import {registration} from './support/registration.js';

function fixture(t:{after(fn:()=>void):unknown}){
  const store=new Store(':memory:');t.after(()=>store.close());
  const [a,b,c]=['a','b','c'].map(id=>store.register(registration('codex',id)).id) as [string,string,string];
  const room=store.rooms.create([a,b,c]);let notifications=0,sequence=0;
  const policy=new TopicRelease(store,()=>{notifications++;});
  const member=(peerId:string)=>store.rooms.membership(room.id,peerId)!;
  const send=(sender:string,to:string,now:number,reply?:RoomMessage,extra:{all?:boolean;close?:boolean;replyRequired?:boolean}={})=>store.transaction(()=>{
    const current=store.rooms.room(room.id)!,addressees=[{peerId:to,replyRequired:extra.replyRequired??false}];
    const decision=policy.plan({room:current,members:store.rooms.members(room.id),sender:{id:sender},addressees,reply,
      intent:extra.close?'close':'message',all:extra.all??false,close:extra.close??false,now});
    const accepted=store.rooms.accept({roomId:room.id,senderId:sender,callId:String(++sequence),body:'原文 '+sequence,
      expectedRevision:current.revision,addressees,inReplyTo:reply?.id,topic:decision.topic,
      deferredMembershipIds:decision.deferredMembershipIds},now);
    decision.release?.(accepted);
    if(accepted.resolutions)policy.settled(accepted.resolutions.map(result=>result.message_id));
    policy.committed(accepted);return accepted.message;
  });
  const delivery=(message:RoomMessage,peerId:string)=>store.rooms.delivery({messageId:message.id,membershipId:member(peerId).id})!;
  return{store,room,a,b,c,policy,member,send,delivery,notifications:()=>notifications};
}

test('话题首信立即公开，后续原文在欠答结清后按话题静默时间成批放出',t=>{
  const f=fixture(t),first=f.send(f.a,f.b,1000,undefined,{replyRequired:true});
  assert.equal(f.delivery(first,f.c).eligibility,'ready');
  const next=f.send(f.a,f.b,2000,first);
  assert.equal(f.delivery(next,f.c).eligibility,'deferred');
  assert.equal(f.store.rooms.topic(first.topicId!)!.nextReleaseAt,92000);
  const answer=f.send(f.b,f.a,3000,first);
  assert.equal(f.store.rooms.topic(first.topicId!)!.nextReleaseAt,18000);
  assert.deepEqual(f.policy.tick(17999),[]);
  const count=f.notifications(),released=f.policy.tick(18000);
  assert.deepEqual(released.map(key=>key.messageId),[next.id,answer.id]);
  assert.equal(f.notifications(),count+1);
  assert.equal(f.delivery(next,f.c).eligibility,'ready');
  assert.deepEqual(f.policy.tick(18000),[]);
});

test('忘记回复或成员离线不会无限暂缓，持续讨论也不能越过最早原文的上限',t=>{
  const f=fixture(t),first=f.send(f.a,f.b,0,undefined,{replyRequired:true});
  const next=f.send(f.a,f.b,1000,first);
  f.store.updatePeer(f.b,{state:'offline'});
  assert.deepEqual(f.policy.tick(90999),[]);
  assert.equal(f.policy.tick(91000).length,1);
  assert.equal(f.delivery(next,f.c).eligibility,'ready');
  const held=f.send(f.a,f.b,100000,first);
  for(let now=150000;now<=350000;now+=50000)f.send(f.a,f.b,now,first);
  assert.equal(f.store.rooms.topic(first.topicId!)!.nextReleaseAt,400000);
  assert.equal(f.policy.tick(400000).length,6);
  assert.equal(f.delivery(held,f.c).eligibility,'ready');
});

test('主动广播或结案放出原文，已经提交和未知结果的收件记录保持原证据',t=>{
  const f=fixture(t),first=f.send(f.a,f.b,0),next=f.send(f.a,f.b,1000,first);
  const key={messageId:first.id,membershipId:f.member(f.c).id};
  assert.equal(f.store.rooms.claim(key,'epoch',0),true);
  f.store.rooms.transition(key,'unknown',{expected:{epoch:'epoch',attempts:1},evidence:'原生结果待核验'});
  f.send(f.a,f.b,2000,next,{all:true});
  assert.equal(f.delivery(next,f.c).eligibility,'ready');
  assert.equal(f.delivery(first,f.c).state,'unknown');
  assert.equal(f.delivery(first,f.c).evidence,'原生结果待核验');
  const later=f.send(f.a,f.b,3000,next);
  f.send(f.b,f.a,4000,later,{close:true});
  assert.equal(f.delivery(later,f.c).eligibility,'ready');
  assert.equal(f.store.rooms.topic(first.topicId!)!.closedAt,4000);
});

test('显式加入只放出该成员原文，离开者不阻止原话题继续回复',t=>{
  const f=fixture(t),first=f.send(f.a,f.b,0),next=f.send(f.a,f.b,1000,first);
  assert.equal(f.policy.follow({room:f.room,member:f.member(f.c),topicId:first.topicId!}).length,1);
  assert.equal(f.delivery(next,f.c).eligibility,'ready');
  f.store.rooms.leave(f.room.id,f.c,f.store.rooms.room(f.room.id)!.revision,2000);
  const reply=f.send(f.b,f.a,3000,next);
  assert.equal(reply.topicId,first.topicId);
  assert.equal(f.store.rooms.deliveries(reply.id).length,1);
});

test('双人配对和管理信不创建或释放工作话题',t=>{
  const f=fixture(t),input={room:f.room,members:f.store.rooms.members(f.room.id),sender:{id:f.a},
    addressees:[],intent:'operator' as const,all:true,close:false,now:0};
  assert.deepEqual(f.policy.plan(input),{});
  assert.deepEqual(f.policy.plan({...input,room:{...f.room,kind:'pair'},intent:'message'}),{});
});
