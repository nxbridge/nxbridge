import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import type {Actor,Peer} from '../types.js';
import type {Store} from '../storage/store.js';
import {receivedRoomMessage,roomHeader} from '../broker/rooms/presentation.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

const actor=(sessionId:string,callId:string):Actor=>({host:'codex',sessionId,callId});

function memberActor(store:Store,peer:Peer,callId:string):Actor{
  const binding=store.bindings.current(peer.id);
  return{host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
}

test('多人任选一人作答，明确的批量请求原子提交且未知投递独立保留',async t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms();
  const g=store.register(registration('agy','group-gemini')),y=store.register(registration('codex','group-observer'));
  const ledger=store.rooms,room=ledger.create([c.id,x.id,g.id,y.id]);
  const send=(peer:Peer,callId:string,message:string,rest:Partial<Parameters<typeof rooms.send>[0]>={})=>
    rooms.send({actor:memberActor(store,peer,callId),message,...rest});
  const one=send(c,'first','第一个独立请求',{to:[x.id,g.id],reply_expected:true}).message;
  const two=send(c,'second','同话题的另一请求',{to:[x.id,g.id],reply_expected:true,in_reply_to:one.id}).message;
  const named=send(c,'named','必须由指定成员作答',{to:[x.id,g.id,y.id],required_responders:[x.id,g.id],in_reply_to:one.id}).message;
  const unknown=ledger.deliveryFor(one.id,x.id)!;
  assert.ok(ledger.claim(unknown,'unknown-era'));
  const before=ledger.transition(unknown,'unknown',{evidence:'原始提交证据'})!;
  assert.equal(ledger.replyPolicy(one.id),'any');assert.equal(ledger.replyPolicy(named.id),'named');
  assert.equal(receivedRoomMessage(store,one,before).reply_policy,'any');
  assert.match(roomHeader(store,one,before),/ reply_expected=any(?:[ ;]|\])/);
  assert.equal(ledger.deliveryFor(named.id,y.id)?.replyRequired,false);
  const wrong={to:y.id,in_reply_to:one.id};
  const misaddressed=send(x,'wrong-shorthand','讨论中的答复',wrong);
  assert.deepEqual(misaddressed.resolutions,[{message_id:one.id,status:'requester_not_addressed'}]);
  assert.deepEqual(send(x,'wrong-shorthand','讨论中的答复',wrong).resolutions,misaddressed.resolutions);
  const answer={to:c.id,in_reply_to:two.id,resolves:[one.id,named.id]};
  const count=ledger.history(room.id).length;
  const only={actor:memberActor(store,x,'text-required'),message:'',resolves:[one.id]};
  assert.throws(()=>rooms.resolveOnly({...only,in_reply_to:one.id}),{code:'resolution_address_reference'});
  assert.throws(()=>rooms.resolveOnly(only),{code:'reply_body_required'});
  assert.throws(()=>send(c,'required-mismatch','指定成员未收信',{to:x.id,required_responders:[g.id]}),{code:'required_responders_not_addressed'});
  assert.throws(()=>send(x,'wrong-target','答复送错对象',{...answer,to:y.id}),{code:'reply_recipient_required'});
  assert.throws(()=>send(y,'not-authorized','旁听不能结清',{...answer}),{code:'unknown_reply'});
  assert.throws(()=>send(x,'invalid-batch','其中一条不存在',{...answer,resolves:[one.id,'q-00000000']}),{code:'unknown_reply'});
  assert.equal(ledger.history(room.id).length,count);
  assert.deepEqual(ledger.delivery(before),before);
  const [first,late,repeated]=await Promise.all([
    Promise.resolve().then(()=>send(x,'atomic','同时回答两条',answer)),
    Promise.resolve().then(()=>send(g,'late','提交稍晚的补充答复',{to:c.id,in_reply_to:one.id,resolves:[one.id]})),
    Promise.resolve().then(()=>send(x,'atomic','同时回答两条',{...answer,resolves:[named.id,one.id]})),
  ]);
  assert.deepEqual(late.resolutions,[{message_id:one.id,status:'already_resolved'}]);
  assert.equal(ledger.message(late.message.id)?.body,'提交稍晚的补充答复');
  assert.equal(first.message.id,repeated.message.id);assert.equal(repeated.reused,true);
  assert.deepEqual(first.resolutions,repeated.resolutions);
  assert.deepEqual(new Set(first.resolutions?.map(row=>row.message_id)),new Set([one.id,named.id]));
  const after=ledger.delivery(before)!;
  assert.deepEqual({...after,repliedAt:null,replyMessageId:null},before);
  assert.ok(after.repliedAt);assert.equal(after.replyMessageId,first.message.id);
  assert.equal(after.repliedAt,first.message.createdAt);
  assert.equal(ledger.pendingGroup(x.id).some(copy=>copy.messageId===one.id),false);
  assert.equal(ledger.replyResolution(ledger.deliveryFor(one.id,g.id)!),'satisfied_by_peer');
  assert.equal(ledger.deliveryFor(one.id,g.id)?.repliedAt,null);
  assert.deepEqual(send(g,'late-shorthand','过后补充',{in_reply_to:one.id}).resolutions,
    [{message_id:one.id,status:'already_resolved'}]);
  assert.equal(ledger.deliveryFor(two.id,x.id)?.repliedAt,null);
  assert.equal(ledger.deliveryFor(named.id,g.id)?.repliedAt,null);
  const view=ledger.outboundFacts(room.id,one.senderMembershipId);
  assert.equal(view.recent.find(copy=>copy.messageId===one.id&&copy.peerId===x.id)?.resolution,'answered');
  assert.equal(view.recent.find(copy=>copy.messageId===one.id&&copy.peerId===x.id)?.replyMessageId,first.message.id);
  assert.equal(view.recent.find(copy=>copy.messageId===one.id&&copy.peerId===g.id)?.replyMessageId,null);
  assert.equal(receivedRoomMessage(store,one,ledger.deliveryFor(one.id,g.id)!).reply_resolution,'satisfied_by_peer');
  assert.throws(()=>rooms.resolveOnly(only),{code:'reply_resolution_unavailable'});
  assert.throws(()=>rooms.resolveOnly({actor:memberActor(store,x,'atomic'),message:'',resolves:[one.id]}),{code:'idempotency_conflict'});
  assert.throws(()=>send(x,'atomic','同时回答两条',{...answer,resolves:[two.id]}),{code:'idempotency_conflict'});
  const noTo=send(g,'shorthand','准确回复父请求',{in_reply_to:named.id});
  assert.equal(ledger.deliveryFor(named.id,g.id)?.replyMessageId,noTo.message.id);
  ledger.leave(room.id,x.id);ledger.join(room.id,x.id);
  assert.throws(()=>send(x,'after-rejoin','旧资格不能继承',{to:c.id,resolves:[two.id]}),{code:'unknown_reply'});
});

test('混合撤回已由其他成员回答的请求和待答请求时逐项确认，不重复写入或发送',t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms(),ledger=store.rooms;
  const g=store.register(registration('agy','withdraw-member')),room=ledger.create([c.id,x.id,g.id]);
  const send=(callId:string,reply_expected:boolean)=>rooms.send({actor:memberActor(store,c,callId),message:callId,to:[x.id,g.id],reply_expected}).message;
  const first=send('first',true),pending=send('pending',true),notice=send('notice',false);
  rooms.send({actor:memberActor(store,x,'answer'),message:'已处理',in_reply_to:first.id});
  const count=ledger.history(room.id).length;
  const withdraw=(callId:string,...resolves:string[])=>rooms.resolveOnly({actor:memberActor(store,c,callId),to:g.id,message:'',resolves}).resolutions;
  assert.throws(()=>withdraw('invalid',pending.id,notice.id),{code:'reply_resolution_unavailable',uncertain:false,operation:'send.preflight'});
  assert.equal(ledger.replyResolution(ledger.deliveryFor(pending.id,g.id)!),undefined);
  const receipt=withdraw('batch',first.id,pending.id);
  const expected=[{message_id:first.id,status:'already_resolved'},{message_id:pending.id,status:'withdrawn'}];
  assert.deepEqual(receipt,expected.sort((a,b)=>a.message_id.localeCompare(b.message_id)));
  assert.deepEqual(withdraw('batch',pending.id,first.id),receipt);
  assert.deepEqual(withdraw('later',pending.id),[{message_id:pending.id,status:'already_resolved'}]);
  assert.equal(ledger.replyResolution(ledger.deliveryFor(first.id,g.id)!),'satisfied_by_peer');
  assert.equal(ledger.replyResolution(ledger.deliveryFor(pending.id,g.id)!),'withdrawn');
  assert.equal(ledger.history(room.id).length,count);
});

test('带正文的 resolves 可引用已发布的知会，只结清同批的本人任务',t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms(),ledger=store.rooms;
  const y=store.register(registration('codex','observer')),room=ledger.create([c.id,x.id,y.id]);
  const notice=rooms.send({actor:memberActor(store,c,'notice'),message:'同步进展'}).message;
  const before=ledger.deliveryFor(notice.id,x.id)!;
  assert.equal(before.addressed,false);
  const ack={actor:memberActor(store,x,'ack'),message:'收到',resolves:[notice.id.slice(0,8)]};
  assert.throws(()=>rooms.resolveOnly({...ack,message:''}),{code:'unknown_reply'});
  const sent=rooms.send(ack);
  assert.deepEqual(sent.deliveries.filter(copy=>copy.addressed).map(copy=>copy.peerId),[c.id]);
  assert.equal(sent.resolutions,undefined);
  assert.equal(rooms.send(ack).message.id,sent.message.id);
  assert.throws(()=>rooms.send({...ack,resolves:undefined}),{code:'idempotency_conflict'});

  const request=rooms.send({actor:memberActor(store,c,'request'),message:'请核验',to:[x.id,y.id],required_responders:[x.id]}).message;
  const batch={actor:memberActor(store,x,'batch'),message:'核验通过',to:c.id,resolves:[notice.id,request.id]};
  assert.throws(()=>rooms.send({...batch,actor:memberActor(store,y,'unauthorized')}),{code:'unknown_reply'});
  assert.throws(()=>rooms.send({...batch,resolves:[...batch.resolves,'missing-id']}),{code:'unknown_reply'});
  assert.equal(ledger.deliveryFor(request.id,x.id)?.repliedAt,null);
  const answer=rooms.send(batch);
  assert.deepEqual(answer.resolutions,[{message_id:request.id,status:'answered'}]);
  assert.equal(ledger.deliveryFor(request.id,x.id)?.replyMessageId,answer.message.id);
  assert.deepEqual(ledger.delivery(before),before);
  ledger.leave(room.id,c.id);ledger.join(room.id,c.id);
  assert.throws(()=>rooms.send({...ack,actor:memberActor(store,x,'stale')}),{code:'unknown_reply'});
});

for(const explicit of [true,false])test('重开真实话题时答复记录和话题状态同一事务提交：'+explicit,t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms(),g=store.register(registration('agy','reopen-observer'));
  const ledger=store.rooms,room=ledger.create([c.id,x.id,g.id]);
  const task=rooms.send({actor:memberActor(store,c,'request'),to:x.id,message:'请核验',reply_expected:true}).message;
  rooms.send({actor:memberActor(store,c,'close'),to:'all',in_reply_to:task.id,message:'暂停处理',close_topic:true});
  const closed=ledger.topic(task.topicId!)!;
  assert.equal(closed.roomId,room.id);
  assert.ok(closed.closedAt);
  const input={actor:memberActor(store,x,'reopen'),in_reply_to:task.id,message:'已核验',...(explicit?{resolves:[task.id]}:{})};
  assert.throws(()=>rooms.send({...input,resolves:[task.id,g.id]}),{code:'unknown_reply'});
  assert.deepEqual(ledger.topic(task.topicId!),closed);
  const answer=rooms.send(input);
  assert.equal(answer.message.topicId,task.topicId);
  assert.deepEqual(answer.resolutions,[{message_id:task.id,status:'answered'}]);
  assert.equal(ledger.topic(task.topicId!)?.closedAt,null);
  assert.equal(ledger.deliveryFor(task.id,x.id)?.replyMessageId,answer.message.id);
});

for(const continueFirst of [false,true])test('升级前的私人任务只关闭实际话题，原文不向新成员放出：'+continueFirst,t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms(),pair=store.pair(c.id,x.id);
  const original=broker.send({actor:memberActor(store,c,'old-task'),message:'旧配对的私人任务',reply_expected:true},false);
  const privateRecord=store.rooms.message(original.message_id)!;
  assert.equal(privateRecord.topicId,null);
  store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
  const watcher=store.register(registration('codex','new-room-member'));
  store.rooms.join(pair.id,watcher.id);
  const quote={actor:memberActor(store,watcher,'quote-private'),to:c.id,message:'引用 nxref:msg:'+privateRecord.id};
  assert.throws(()=>rooms.send(quote),{code:'ref_missing'});
  assert.deepEqual(store.rooms.history(pair.id),[privateRecord]);
  const close={actor:memberActor(store,x,'close-original'),to:'all',in_reply_to:privateRecord.id,close_topic:true,message:'任务已完成'};
  assert.throws(()=>rooms.send({...close,actor:memberActor(store,watcher,'cannot-close')}),
    {code:'unknown_reply'});
  if(!continueFirst){
    assert.throws(()=>rooms.send(close),{code:'legacy_reply_use_resolves'});
    assert.deepEqual(rooms.resolveOnly({actor:close.actor,message:'',resolves:[privateRecord.id]}).resolutions,
      [{message_id:privateRecord.id,status:'resolved_without_message'}]);
    assert.deepEqual(store.rooms.history(pair.id),[privateRecord]);
    assert.deepEqual(store.rooms.topics.replyTopics(pair.id,privateRecord.id),[]);
    return;
  }
  let topicId:string|null|undefined,heldId:string|undefined;
  if(continueFirst){
    const first=rooms.send({actor:memberActor(store,x,'continue-original'),to:c.id,in_reply_to:privateRecord.id,message:'继续处理旧任务'});
    const held=rooms.send({actor:memberActor(store,x,'continue-again'),to:c.id,in_reply_to:privateRecord.id,message:'只发给任务负责人'});
    topicId=first.message.topicId;heldId=held.message.id;
    assert.equal(held.message.topicId,topicId);
    assert.equal(store.rooms.deliveryFor(heldId,watcher.id)?.eligibility,'deferred');
    assert.throws(()=>rooms.send({...quote,message:'引用 nxref:msg:'+heldId}),{code:'ref_missing'});
  }
  const done=rooms.send(close);
  assert.equal(done.message.inReplyTo,privateRecord.id);
  assert.equal(done.message.intent,'close');
  assert.ok(done.message.topicId);
  if(topicId)assert.equal(done.message.topicId,topicId);
  assert.equal(typeof store.rooms.topic(done.message.topicId)?.closedAt,'number');
  if(heldId)assert.equal(store.rooms.deliveryFor(heldId,watcher.id)?.eligibility,'ready');
  assert.equal(rooms.send(close).message.id,done.message.id);
  assert.deepEqual(store.rooms.message(privateRecord.id),privateRecord);
  assert.equal(store.rooms.deliveryFor(privateRecord.id,watcher.id),undefined);
  const viewer=memberActor(store,watcher,'view-after-close');
  assert.throws(()=>rooms.read(viewer,{message_ids:[privateRecord.id]}),{code:'message_unavailable'});
  assert.equal(rooms.read(viewer,{message_ids:[done.message.id]}).messages[0]?.body,'任务已完成');
  const shared=rooms.send({...quote,message:'引用 nxref:msg:'+heldId});
  assert.match(rooms.read(viewer,{message_ids:[shared.message.id]}).messages[0]!.body,/只发给任务负责人/);
  const control=rooms.send({actor:memberActor(store,c,'control'),to:'op',message:'房间控制消息'});
  assert.throws(()=>rooms.send({...close,actor:memberActor(store,x,'bad-control-close'),in_reply_to:control.message.id}),
    {code:'room_topic_required'});
});

test('原请求人撤回旧配对欠答时保留原文与投递结果',t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms(),pair=store.pair(c.id,x.id);
  const {message_id}=broker.send({actor:memberActor(store,c,'reply-needed'),message:'请完成旧任务',reply_expected:true},false);
  store.transition(message_id,'contextObserved','原生结果确认');
  store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
  const participant=store.register(registration('codex','new-after-drop'));
  store.rooms.join(pair.id,participant.id);
  assert.deepEqual(store.rooms.owedReplies(pair.id,x.id,[c.id]),[message_id]);
  assert.deepEqual(store.rooms.replyDuties({owingMemberId:x.id}).map(duty=>duty.messageId),[message_id]);
  const done=rooms.resolveOnly({actor:memberActor(store,c,'drop-old-task'),message:'',resolves:[message_id]});
  assert.deepEqual(done.resolutions,[{message_id,status:'withdrawn'}]);
  assert.throws(()=>rooms.send({actor:memberActor(store,c,'drop-old-task'),message:'另发消息',to:x.id}),{code:'idempotency_conflict'});
  assert.equal(store.rooms.history(pair.id).length,1);
  assert.deepEqual(store.rooms.owedReplies(pair.id,x.id,[c.id]),[]);
  assert.deepEqual(store.rooms.replyDuties({owingMemberId:x.id}),[]);
  const original=store.rooms.deliveryFor(message_id,x.id);
  assert.equal(original?.state,'contextObserved');
  assert.equal(original?.replyMessageId,null);
});

test('旧配对编号已有多个不同话题时，须引用要结案话题中的新消息',t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms(),pair=store.pair(c.id,x.id);
  const {message_id}=broker.send({actor:memberActor(store,c,'legacy-branch'),message:'升级前任务'},false);
  const room=store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
  const branch=(id:string)=>store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,
    callId:id,body:'不同的后续话题',inReplyTo:message_id,topic:{id},addressees:[{peerId:c.id,replyRequired:false}]}).message;
  const one=branch('branch-one'),two=branch('branch-two');
  const request={actor:memberActor(store,x,'close-branch'),to:'all',in_reply_to:message_id,close_topic:true,message:'结束'};
  assert.throws(()=>rooms.send(request),{code:'room_topic_required'});
  const closed=rooms.send({...request,in_reply_to:one.id});
  assert.equal(closed.message.topicId,one.topicId);
  assert.equal(typeof store.rooms.topic(one.topicId!)?.closedAt,'number');
  assert.equal(store.rooms.topic(two.topicId!)?.closedAt,null);
});

test('名册投影只读一次名单，停用成员仍占用地址，缺少记录时只给出编号',t=>{
  const {broker,store,c}=fixture(t),rooms=broker.enableRooms();
  const create=(name:string)=>store.placeholder('codex',c.cwd,name);
  const first=create('审阅_A'),disabled=create('审阅_a'),all=create('ALL'),operator=create('oP'),named=create('Codex');
  const outside=create('CODEX'),ids=[first.id,disabled.id,all.id,operator.id,named.id],room=store.rooms.create(ids);
  store.updatePeer(disabled.id,{enabled:false});
  const global=new Map(store.peers().map(peer=>[peer.id,peer]));
  const rosters=t.mock.method(store.rooms,'members'),peers=t.mock.method(store,'peer');
  const read=(snapshot?:ReadonlyMap<string,Peer>)=>rooms.memberViews(room.id,'claude',()=>({}),snapshot);
  const local=read();
  assert.deepEqual(local.map(row=>row.address),[first.id,disabled.id,all.id,operator.id,'Codex']);
  assert.equal(local[1]?.enabled,false);
  assert.equal(local.at(-1)?.reply_syntax,'nxbridge:Codex#<id8>');
  assert.equal(rosters.mock.callCount(),1);
  assert.deepEqual(peers.mock.calls.map(call=>call.arguments[0]),ids);

  assert.deepEqual(read(global),local,'房间外的同名成员不参与地址判定');
  global.delete(disabled.id);
  assert.deepEqual(read(global).map(row=>row.address),[first.id,all.id,operator.id,named.id]);
  assert.equal(rosters.mock.callCount(),3);
  assert.equal(peers.mock.callCount(),ids.length,'全局名册直接复用本次已读记录，不重读缺失成员');

  store.rooms.leave(room.id,disabled.id);
  const joined=store.rooms.join(room.id,outside.id),next=read();
  assert.deepEqual(next.map(row=>row.address),['审阅_A',all.id,operator.id,named.id,outside.id]);
  assert.equal(next.at(-1)?.membership_id,joined.id);
});

test('相同宿主的两个自动默认名都回退到稳定地址，旧成员编号始终可解析',t=>{
  const {broker,store,c}=fixture(t),rooms=broker.enableRooms();
  const first=store.placeholder('agy',c.cwd),second=store.placeholder('agy',c.cwd);
  const room=store.rooms.create([c.id,first.id,second.id]),members=store.rooms.members(room.id);
  const views=rooms.memberViews(room.id).filter(member=>member.host==='agy');
  assert.deepEqual(views.map(member=>[member.name,member.address]),[['Gemini',first.id],['Gemini',second.id]]);
  assert.throws(()=>rooms.resolveMember(members,'Gemini'),{code:'ambiguous_room_member'});
  for(const peer of [first,second])assert.equal(rooms.resolveMember(members,peer.id).peerId,peer.id);
});

test('两人房间的任意宿主组合共用寻址、欠答、回复头、管理广播与结案',t=>{
  for(const hosts of [['claude','codex'],['claude','agy'],['codex','agy']] as const){
    const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms();
    const created=store.placeholder('agy',x.cwd);
    const gemini=store.updatePeer(created.id,{name:'Gemini',sessionId:'gemini',state:'ready'});
    const byHost={claude:c,codex:x,agy:gemini};
    const [first,second]=hosts.map(host=>byHost[host]) as [Peer,Peer];
    const room=store.rooms.create([first.id,second.id]);
    for(const [sender,receiver] of [[first,second],[second,first]] as const){
      const start=rooms.send({actor:memberActor(store,sender,'start-'+sender.id),to:receiver.id,message:'请处理这项工作',reply_expected:true});
      const unlinked=rooms.send({actor:memberActor(store,receiver,'new-'+sender.id),message:'另外一件事'});
      assert.equal(unlinked.message.inReplyTo,null);assert.equal(unlinked.message.broadcast,true);
      assert.notEqual(unlinked.message.topicId,start.message.topicId);
      assert.equal(store.rooms.deliveryFor(start.message.id,receiver.id)?.replyMessageId,null);
      const reply=rooms.send({actor:memberActor(store,receiver,'reply-'+sender.id),in_reply_to:start.message.id,message:'已处理'});
      assert.equal(reply.message.inReplyTo,start.message.id);assert.equal(reply.message.replySource,'explicit');
      assert.equal(reply.message.topicId,start.message.topicId);
      assert.equal(store.rooms.deliveryFor(start.message.id,receiver.id)?.replyMessageId,reply.message.id);
      assert.deepEqual(reply.deliveries.filter(copy=>copy.addressed).map(copy=>copy.peerId),[sender.id]);
      assert.match(roomHeader(store,start.message,start.deliveries[0]!),receiver.host==='claude'?/reply: nxbridge:/:/reply: in_reply_to=/);
      const closed=rooms.send({actor:memberActor(store,sender,'close-'+sender.id),message:'[close] 已结束',in_reply_to:start.message.id});
      assert.equal(closed.message.intent,'close');assert.equal(closed.message.broadcast,true);
      assert.equal(closed.deliveries[0]?.replyRequired,false);
    }
    const user=first.host==='agy'?second:first;
    const op=rooms.send({actor:memberActor(store,user,'op'),to:'op',message:'用户调整范围'});
    assert.equal(op.message.intent,'operator');assert.equal(op.message.topicId,null);
    assert.ok(op.deliveries.every(copy=>!copy.addressed&&!copy.replyRequired&&copy.eligibility==='ready'));
    assert.equal(store.rooms.members(room.id).length,2);
    if(hosts.some(host=>host==='agy'))assert.throws(()=>rooms.send({actor:memberActor(store,gemini,'not-user'),to:'op',message:'不能冒充用户'}),{code:'subagent_denied'});
  }
});

test('未写回复编号就另开话题并默认发给全体，有欠答也不隐式结清',t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms(),y=store.register(registration('codex','y'));
  const room=store.rooms.create([c.id,x.id,y.id]);
  const first=rooms.send({actor:memberActor(store,x,'owed'),to:y.id,reply_expected:true,message:'唯一待答'});
  const reply=rooms.send({actor:memberActor(store,y,'unique'),message:'答复'});
  assert.equal(reply.message.roomId,room.id);
  assert.equal(reply.message.inReplyTo,null);assert.equal(reply.message.broadcast,true);
  assert.notEqual(reply.message.topicId,first.message.topicId);
  assert.ok(reply.deliveries.every(copy=>!copy.addressed&&copy.eligibility==='ready'));
  assert.equal(store.rooms.deliveryFor(first.message.id,y.id)?.replyMessageId,null);
  const named=rooms.send({actor:memberActor(store,y,'named-new-topic'),to:x.id,message:'点名的新话题'});
  assert.equal(named.message.inReplyTo,null);assert.ok(!named.message.broadcast);
  assert.deepEqual(named.deliveries.filter(copy=>copy.addressed).map(copy=>copy.peerId),[x.id]);
  const note=rooms.send({actor:memberActor(store,x,'note'),to:y.id,message:'无需欠答也可明确回复'});
  const explicit=rooms.send({actor:memberActor(store,y,'explicit'),in_reply_to:note.message.id,message:'引用这条'});
  assert.equal(explicit.message.inReplyTo,note.message.id);
  assert.deepEqual(explicit.deliveries.filter(copy=>copy.addressed).map(copy=>copy.peerId),[x.id]);
  const a=rooms.send({actor:memberActor(store,x,'a'),to:y.id,reply_expected:true,message:'待答一'});
  rooms.send({actor:memberActor(store,c,'b'),to:y.id,reply_expected:true,message:'待答二'});
  const broadcast=rooms.send({actor:memberActor(store,y,'unlinked'),message:'新话题'});
  assert.equal(broadcast.message.inReplyTo,null);assert.equal(broadcast.message.broadcast,true);
  assert.ok(broadcast.deliveries.every(copy=>copy.eligibility==='ready'));
  assert.equal(store.rooms.deliveryFor(a.message.id,y.id)?.replyMessageId,null);
  assert.equal(rooms.send({actor:memberActor(store,y,'selected'),to:x.id,in_reply_to:a.message.id,message:'明确回复'}).message.inReplyTo,a.message.id);
});

test('两人多项欠答不阻止新话题，点名但不写编号也不自动关联',t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms(),room=store.rooms.create([c.id,x.id]);
  for(const callId of ['one','two'])rooms.send({actor:memberActor(store,c,callId),to:x.id,message:'待答消息',reply_expected:true});
  for(const to of [undefined,c.id]){
    const standalone=rooms.send({actor:memberActor(store,x,'new-'+to),to,message:'另开话题'});
    assert.equal(standalone.message.inReplyTo,null);
    assert.equal(!!standalone.message.broadcast,to===undefined);
  }
  assert.equal(store.rooms.owedReplies(room.id,x.id,[c.id]).length,2);
  store.rooms.archive(room.id);
  const y=store.register(registration('codex','y')),next=store.rooms.create([c.id,x.id,y.id]);
  const notice=rooms.send({actor:memberActor(store,x,'new-topic'),message:'无欠答的新话题'});
  assert.ok(notice.message.topicId);assert.equal(notice.message.inReplyTo,null);
  assert.equal(notice.deliveries.length,2);assert.ok(notice.deliveries.every(copy=>copy.eligibility==='ready'&&!copy.replyRequired));
  assert.equal(notice.message.roomId,next.id);
});

test('多人发送区分主题暂缓、欠答、管理广播与明确放出，并稳定复用原收件人',async t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms();
  const y=store.register(registration('codex','y')),z=store.register(registration('codex','z'));
  const room=store.rooms.create([x.id,y.id,c.id,z.id]);
  const start=rooms.send({actor:actor('x','start'),to:'nxbridge:y',message:'请处理',reply_expected:true});
  assert.equal(start.deliveries.length,3);
  assert.ok(start.deliveries.every(delivery=>delivery.eligibility==='ready'));
  assert.deepEqual(start.deliveries.filter(delivery=>delivery.replyRequired).map(delivery=>delivery.peerId),[y.id]);
  const answerInput={actor:actor('y','answer'),to:'x',in_reply_to:start.message.id,message:'处理完成'};
  const answer=rooms.send(answerInput);
  assert.equal(answer.message.replySource,'explicit');
  assert.equal(answer.message.inReplyTo,start.message.id);
  assert.equal(answer.message.topicId,start.message.topicId);
  assert.equal(store.rooms.deliveryFor(start.message.id,y.id)?.replyMessageId,answer.message.id);
  const copy=()=>store.rooms.deliveryFor(answer.message.id,c.id);
  assert.equal(copy()?.eligibility,'deferred');
  assert.throws(()=>rooms.send({actor:memberActor(store,c,'held'),message:'尚未发布',resolves:[answer.message.id]}),{code:'unknown_reply'});
  assert.equal(rooms.send({actor:actor('x','operator'),message:'用户调整了范围',to:'op'}).message.intent,'operator');
  assert.equal(copy()?.eligibility,'deferred');
  store.updatePeer(x.id,{name:'renamed'});
  assert.equal(rooms.send(answerInput).message.id,answer.message.id);
  assert.throws(()=>rooms.send({...answerInput,message:'换掉原文'}),{code:'idempotency_conflict'});
  const end=rooms.send({actor:actor('y','close'),message:'[close] 可以结案',to:'all#'+answer.message.id.slice(0,12)});
  assert.equal(end.message.broadcast,true);
  assert.equal(end.message.intent,'close');
  assert.equal(end.message.body,'可以结案');
  assert.equal(copy()?.eligibility,'ready');
  assert.equal(store.rooms.room(room.id)?.revision,room.revision);
  await assert.rejects(broker.dispatch('room.join',{actor:actor('y','join'),room_id:room.id,peer_id:y.id,revision:room.revision}),
    {code:'pairing_human_origin_required'});
  await assert.rejects(broker.dispatch('send',{actor:actor('y','legacy'),message:'旧客户端'}),{code:'room_client_required'});
});

test('明确全体发送把当前其他成员列为收件人并按需逐一要求回复',t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms();
  const y=store.register(registration('codex','y'));
  const room=store.rooms.create([x.id,c.id]),all={actor:actor('x','explicit-all'),to:'all',message:'请各自回复',reply_expected:true};
  const first=rooms.send(all);
  assert.equal(first.message.intent,'message');
  assert.deepEqual(first.deliveries.map(copy=>[copy.peerId,copy.addressed,copy.replyRequired]),[[c.id,true,true]]);
  store.rooms.join(room.id,y.id);
  const replay=rooms.send(all);
  assert.equal(replay.message.id,first.message.id);
  assert.deepEqual(replay.deliveries.map(copy=>copy.peerId),[c.id]);
  assert.throws(()=>rooms.send({...all,reply_expected:false}),{code:'idempotency_conflict'});
  const everyone=rooms.send({...all,actor:actor('x','all-after-join')});
  assert.equal(everyone.message.intent,'message');
  assert.equal(everyone.message.broadcast,true);
  assert.deepEqual(new Set(everyone.deliveries.filter(copy=>copy.addressed&&copy.replyRequired).map(copy=>copy.peerId)),new Set([c.id,y.id]));
  const answer=rooms.send({actor:actor('y','answer-one'),to:x.id,in_reply_to:everyone.message.id,message:'我的回复'});
  assert.equal(store.rooms.deliveryFor(everyone.message.id,y.id)?.replyMessageId,answer.message.id);
  assert.equal(store.rooms.deliveryFor(everyone.message.id,c.id)?.replyMessageId,null);
  assert.equal(store.rooms.deliveryFor(answer.message.id,c.id)?.eligibility,'deferred','全体收信不让未回复成员自动加入后续讨论');
  const join=rooms.send({actor:memberActor(store,c,'join-by-reply'),to:x.id,in_reply_to:answer.message.id,message:'我也参与讨论'});
  assert.equal(store.rooms.deliveryFor(answer.message.id,c.id)?.eligibility,'ready');
  const follow=rooms.send({actor:actor('x','follow-after-join'),to:y.id,in_reply_to:join.message.id,message:'继续讨论'});
  assert.equal(store.rooms.deliveryFor(follow.message.id,c.id)?.eligibility,'ready','实际回复后会收到同话题后续原文');
  const progress=rooms.send({...all,actor:actor('x','all-progress'),intent:'progress',reply_expected:false,message:'同步进展'});
  assert.equal(progress.message.intent,'progress');
  assert.ok(progress.deliveries.every(copy=>copy.addressed&&!copy.replyRequired));
  const implicit=rooms.send({actor:actor('x','implicit-progress'),message:'默认进展'});
  assert.equal(implicit.message.intent,'progress');
  assert.ok(implicit.deliveries.every(copy=>!copy.addressed&&!copy.replyRequired));
  const task=rooms.send({...all,actor:actor('x','implicit-reply'),to:undefined});
  assert.equal(store.rooms.replyPolicy(task.message.id),'any');
  assert.ok(task.deliveries.every(copy=>copy.addressed&&copy.replyRequired));
});

test('升级前的私人配对调用重试不能借全体寻址增加收件人',t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms(),pair=store.pair(c.id,x.id);
  const input={actor:memberActor(store,x,'legacy-private-retry'),message:'原来的私人配对信'};
  const original=broker.send(input,false);
  store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
  const watcher=store.register(registration('codex','new-recipient'));
  store.rooms.join(pair.id,watcher.id);
  assert.equal(rooms.send(input).message.id,original.message_id);
  assert.throws(()=>rooms.send({...input,to:'all'}),{code:'idempotency_conflict'});
  assert.equal(store.rooms.deliveryFor(original.message_id,watcher.id),undefined);
});

test('房间历史仅供当前成员读取，不确认投递，也不把暂缓原文带入自动恢复',t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms();
  const y=store.register(registration('codex','y')),other=store.register(registration('codex','outside'));
  const room=store.rooms.create([x.id,y.id,c.id]);
  const a=rooms.send({actor:actor('x','a'),to:'y',message:'所有成员先收到的内容'});
  const b=rooms.send({actor:actor('x','b'),to:'y',in_reply_to:a.message.id,message:'观察成员暂缓的原文'});
  const lease=store.bindings.current(c.id)!;
  const observer:Actor={host:'claude',sessionId:'c',callId:'observer',binding:{key:lease.key,epoch:lease.epoch}};
  assert.throws(()=>rooms.read(observer,{message_ids:[b.message.id]}),{code:'message_unavailable'});
  assert.equal(store.rooms.deliveryFor(b.message.id,c.id)?.state,'accepted');
  assert.throws(()=>rooms.read(actor(other.sessionId!,'read'),{message_ids:[a.message.id]}),{code:'unpaired'});
  assert.throws(()=>rooms.read({...observer,binding:undefined}),{code:'stale_context'});
  assert.throws(()=>rooms.read({...observer,via:'child'}),{code:'subagent_denied'});
  const own=actor('y','checkpoint'),checkpoint=path.join(tmpdir(),'nxbridge-room-checkpoint.md');
  broker.recovery.checkpoint(own,{action:'set',path:checkpoint});
  const hidden=broker.recovery.facts(observer,{includeMessages:true,messageIds:[a.message.id,b.message.id]})!;
  assert.match(hidden.text,/所有成员先收到的内容/);
  assert.doesNotMatch(hidden.text,/观察成员暂缓的原文/);
  rooms.follow(observer,b.message.topicId!);
  assert.equal(rooms.read(observer,{message_ids:[b.message.id]}).messages[0]?.body,b.message.body);
  assert.equal(store.rooms.deliveryFor(b.message.id,c.id)?.state,'accepted');
  assert.equal(rooms.read(own,{message_ids:[b.message.id]}).messages.length,1);
  store.rooms.leave(room.id,y.id);
  store.rooms.join(room.id,y.id);
  assert.equal(broker.recovery.checkpoint(own,{action:'get'}).path,null);
  assert.deepEqual(store.rooms.pending(y.id),[]);
  assert.throws(()=>rooms.read(own,{message_ids:[b.message.id]}),{code:'message_unavailable'});
});

test('已有托管 Gemini 的名册、发送地址和回复提示一致，并保留原成员编号',async t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms();
  const old=store.placeholder('agy',x.cwd);
  const gemini=store.updatePeer(old.id,{sessionId:'gemini-session',state:'ready'});
  const room=store.rooms.create([x.id,c.id,gemini.id]);
  const memberView=(peer:Peer)=>rooms.memberViews(room.id,'claude').find(member=>member.member_id===peer.id)!;
  assert.equal(memberView(gemini).name,'Gemini');
  assert.equal(memberView(gemini).address,'Gemini');
  assert.equal(memberView(gemini).reply_syntax,'nxbridge:Gemini#<id8>');
  const status=await broker.dispatch('room.status',{actor:memberActor(store,c,'roster')}) as {members:{member_id:string;label:string}[];lines:string[]};
  assert.equal(status.members.find(member=>member.member_id===gemini.id)?.label,'Gemini');
  assert.ok(status.lines.some(line=>line.startsWith('nxbridge:Gemini ')));
  assert.equal(store.peer(gemini.id).name,old.name,'显示转换不修改已保存的名称');
  for(const to of ['Gemini','agy',gemini.id,old.name]){
    const sent=rooms.send({actor:memberActor(store,c,'send-'+to),to,message:'交给 Gemini'});
    assert.deepEqual(sent.deliveries.filter(copy=>copy.addressed).map(copy=>copy.peerId),[gemini.id]);
  }
  const outgoing=rooms.send({actor:memberActor(store,gemini,'from-gemini'),to:c.id,message:'来自 Gemini'});
  assert.match(roomHeader(store,outgoing.message,store.rooms.deliveryFor(outgoing.message.id,c.id)!),/from "Gemini".*reply: nxbridge:Gemini#/);

  store.updatePeer(x.id,{name:'gEmInI'});
  assert.equal(memberView(x).name,'gEmInI');
  assert.equal(memberView(x).address,x.id);
  assert.equal(memberView(gemini).address,gemini.id);
  assert.throws(()=>rooms.send({actor:memberActor(store,c,'ambiguous-gemini'),to:'Gemini',message:'有同名成员'}),{code:'ambiguous_room_member'});
  assert.equal(rooms.resolveMember(store.rooms.members(room.id),gemini.id).peerId,gemini.id);

  store.updatePeer(x.id,{name:'自定义 名称'});
  assert.equal(memberView(x).name,'自定义 名称');
  assert.equal(memberView(x).address,x.id);
  store.updatePeer(x.id,{owner:'user',name:'nxbridge · codex 搭档'});
  assert.equal(memberView(x).name,'nxbridge · codex 搭档');
  store.updatePeer(x.id,{name:gemini.id});
  assert.equal(memberView(x).address,x.id);
  assert.equal(rooms.resolveMember(store.rooms.members(room.id),gemini.id).peerId,gemini.id);
  store.updatePeer(gemini.id,{name:'我的Gemini'});
  assert.equal(memberView(gemini).name,'我的Gemini');
  assert.equal(memberView(gemini).address,'我的Gemini');
});

test('重名成员与不唯一的回复前缀会拒绝，明确编号只在当前房间解析',t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms();
  const y=store.register(registration('codex','y',{name:'same'})),z=store.register(registration('codex','z',{name:'same'}));
  const room=store.rooms.create([x.id,y.id,c.id,z.id]);
  assert.throws(()=>rooms.send({actor:actor('x','ambiguous'),to:'same',message:'无需误投'}),{code:'ambiguous_room_member'});
  const attempts=Array.from({length:17},(_,i)=>rooms.send({actor:actor('x','item-'+i),to:y.id,message:'独立问题 '+i,reply_expected:true}));
  const duplicate=attempts.find((value,index)=>attempts.some((other,i)=>i!==index&&other.message.id[0]===value.message.id[0]))!;
  assert.throws(()=>rooms.send({actor:actor('y','prefix'),to:'x',in_reply_to:duplicate.message.id[0],message:'需确认的是哪一条'}),{code:'ambiguous_reply'});
  const standalone=rooms.send({actor:actor('y','standalone'),to:'x',message:'单独开题'});
  assert.equal(standalone.message.inReplyTo,null);
  const explicit=rooms.send({actor:actor('y','explicit'),to:'x#'+duplicate.message.id,message:'明确回应'});
  assert.equal(explicit.message.inReplyTo,duplicate.message.id);
  assert.equal(store.rooms.history(room.id).length,19);
});

test('房间问题只由指定成员作答，成员离开与重入作废旧请求',async t=>{
  const {broker,store,c,x}=fixture(t),rooms=broker.enableRooms();
  const y=store.register(registration('codex','y')),room=store.rooms.create([x.id,y.id,c.id]);
  const ask=async(callId:string)=>broker.dispatch('question.create',{actor:actor('x',callId),to:'y',
    questions:[{id:'one',header:'格式',question:'需要哪种格式？'}]}) as Promise<{request_id:string}>;
  const {request_id}=await ask('ask'),q=store.question(request_id);
  assert.equal(q.to,y.id);
  const observers=store.rooms.deliveries(q.messageId);
  assert.deepEqual(observers.filter(item=>item.addressed).map(item=>item.peerId),[y.id]);
  assert.ok(observers.some(item=>item.peerId===c.id));
  const input={request_id,answers:{one:{answers:['纯文本']}},rationale:'便于核对'};
  await assert.rejects(broker.dispatch('question.answer',{actor:actor('x','wrong'),input}),{code:'not_question_respondent'});
  await broker.dispatch('question.answer',{actor:actor('y','answer'),input});
  const reply=store.rooms.history(room.id).at(-1)!;
  assert.equal(JSON.parse(reply.body).request_id,request_id);
  assert.equal(store.rooms.deliveries(reply.id).length,2);
  const next=(await ask('next')).request_id;
  store.rooms.leave(room.id,y.id);
  store.rooms.join(room.id,y.id);
  await assert.rejects(broker.dispatch('question.answer',{actor:actor('y','stale'),input:{...input,request_id:next}}),{code:'not_question_party'});
  assert.equal(store.question(next).status,'cancelled');
  assert.ok(rooms.status(actor('y','status')).members?.some(member=>member.member_id===y.id));
});

test('活动房间成员受回收保护，配对升级旧视图只保留最初的两个成员代次',async t=>{
  const {broker,store,c,x,codex}=fixture(t);
  const pair=store.pair(c.id,x.id),before=store.rooms.room(pair.id)!,third=store.register(registration('codex','third'));
  const sent=store.accept(pair,x,'升级前消息','before');
  const pending=store.accept(pair,x,'尚未投递的旧消息','pending');
  assert.throws(()=>store.rooms.promotePair(pair.id,third.id,before.revision+1),{code:'room_membership_changed'});
  assert.equal(store.claim(sent.id),true);
  for(const state of ['sending','runtimeQueued','held'] as const){
    if(state!=='sending')store.transition(sent.id,state);
    assert.throws(()=>store.rooms.promotePair(pair.id,third.id,before.revision),{code:'room_promotion_pending'});
    assert.throws(()=>store.rooms.join(pair.id,third.id,before.revision),{code:'room_promotion_pending'});
    assert.deepEqual(store.pairFor(x.id),pair);
  }
  store.transition(sent.id,'contextObserved');
  const promoted=store.rooms.promotePair(pair.id,third.id,before.revision);
  assert.equal(promoted.kind,'room');
  assert.equal(promoted.id,pair.id);
  assert.deepEqual(store.legacyPairFor(x.id),pair);
  assert.equal(store.legacyPairFor(third.id),undefined);
  assert.equal(store.pairFor(x.id),undefined);
  assert.equal(store.rooms.message(sent.id)?.body,sent.body);
  assert.equal(store.rooms.deliveries(sent.id).length,1);
  assert.equal(store.rooms.deliveryFor(sent.id,c.id)?.state,'contextObserved');
  assert.deepEqual(store.rooms.pendingGroup(c.id).map(delivery=>delivery.messageId),[pending.id]);
  store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  assert.deepEqual(lifecycle(broker).queueRetirements([x.id]),[]);
  assert.deepEqual(await lifecycle(broker).releaseOwned([x.id]),[]);
  await assert.rejects(broker.dispatch('runtime.retire',{peer_id:x.id}),err=>{
    assert.equal((err as {code?:string}).code,'runtime_in_use');

    const room=store.cooperationFor(x.id)!;assert.equal(room.kind,'room');
    assert.equal((err as {user_text?:string}).user_text,`这个成员还在房间里，nxbridge 不会回收它。要回收的话，先在独立终端运行 nxbridge room leave --room ${room.id} --member ${x.id} 让它离开，再运行 nxbridge retire --member ${x.id}。`);
    return true;
  });
  assert.equal(codex.runtimeReleased,false);
  const incarnation=store.rooms.membership(pair.id,c.id)!;
  store.rooms.leave(pair.id,c.id);
  assert.notEqual(store.rooms.join(pair.id,c.id).id,incarnation.id);
  assert.equal(store.legacyPairFor(x.id),undefined);
});

test('一次上下文切换为每个在场成员保留独立通知，旧成员代次不能再领取',async t=>{
  const {broker,store,c,x}=fixture(t);
  broker.enableRooms();
  const y=store.register(registration('codex','y')),z=store.register(registration('codex','z'));
  const room=store.rooms.create([c.id,x.id,y.id,z.id]);
  for(const peer of [x,y,z]){
    store.updatePeer(peer.id,{state:'ready'});
    store.setSetting('hookContext:'+peer.id,peer.sessionId);
  }
  store.rotateContext(c.id,{sessionId:'previous',epoch:'previous'},'switch');
  const get=async(peer:typeof x,admit:boolean,noticeId?:string)=>broker.dispatch('health.monitor',{
    actor:actor(peer.sessionId!,'monitor'),context_key:peer.id,admit,notice_id:noticeId
  }) as Promise<{notices:{id:string;message?:string;wake:boolean}[]}>;
  const first=(await get(x,false)).notices[0]!;
  assert.equal(first.wake,false);
  assert.equal((await get(y,false)).notices[0]?.id,first.id);
  assert.match((await get(x,true,first.id)).notices[0]!.message!,/room member c changed conversations.*resend what it still needs/);
  assert.deepEqual((await get(x,true,first.id)).notices,[]);
  assert.equal((await get(y,true,first.id)).notices[0]?.id,first.id);
  store.rooms.leave(room.id,z.id);
  store.rooms.join(room.id,z.id);
  assert.deepEqual((await get(z,true,first.id)).notices,[]);
});
