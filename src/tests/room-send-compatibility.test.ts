import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import type {RoomSendRequest} from '../broker/rooms/coordinator.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {RoomInstructions,type MemberRulesComposer} from '../broker/rooms/instructions.js';
import {roomHeader} from '../broker/rooms/presentation.js';
import type {TurnEndEvidence} from '../broker/turn-end-evidence.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {encodePeerMessage,escapeInboxBody} from '../hosts/claude/claude-inbox.js';
import type {Actor,Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function setup(t:TestContext,rules?:MemberRulesComposer){
  const f=fixture(t,{agyRooms:false}),g=f.store.placeholder('agy',f.x.cwd);
  f.store.updatePeer(g.id,{sessionId:'gemini-native'});
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  for(const peer of [f.c,f.x])f.store.saveEndpoint({...f.store.endpoint(peer.id)!,roomCapability:1});
  f.broker.installRoomSupport(rules);
  const actor=(peer:Peer,callId:string):Actor=>{
    const binding=f.store.bindings.current(peer.id);
    return{host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  return{...f,g,actor};
}

for(const host of ['claude','codex'] as const)test(`已采用新规则的 ${host} 在旧配对按明确回复编号和受托成员发信`,async t=>{
  const rules={MEMBER_RULES_REVISION:'mr:pair-send',composeMemberRules:()=> '当前规则',familySection:()=>''};
  const f=setup(t,rules),pair=f.store.pair(f.c.id,f.x.id),sender=host==='claude'?f.c:f.x,recipient=host==='claude'?f.x:f.c;
  t.mock.method(f.broker,'pump',async()=>{});
  const accept=(callId:string)=>{
    const row=f.store.accept(pair,recipient,'需要回复 '+callId,callId,undefined,undefined,'explicit',true);
    f.store.transition(row.id,'contextObserved','原生上下文确认');return row;
  };
  const send=async(input:RoomSendRequest & {auto_reply_to?:string;auto_reply_text?:string})=>
    await f.broker.dispatch('send',input) as {message_id:string};
  const old=accept('legacy-task'),legacy={actor:f.actor(sender,'legacy-reply'),message:'旧客户端答复',
    auto_reply_to:old.id,auto_reply_text:old.body,reply_expected:true};
  const saved=await send(legacy);
  assert.equal(f.store.message(saved.message_id).inReplyTo,host==='claude'?old.id:null);
  const overdue=accept('still-owed'),unlinked={actor:f.actor(sender,'explicit-all'),message:'另一个话题',
    auto_reply_to:overdue.id,auto_reply_text:overdue.body};
  const all=await send({...unlinked,to:'all'});
  assert.equal(f.store.message(all.message_id).inReplyTo,null);
  assert.ok(f.store.rooms.message(all.message_id)?.broadcast);
  const allReply=await send({...unlinked,actor:f.actor(sender,'all-reply-required'),to:'all',reply_expected:true});
  const copyToPartner=f.store.rooms.deliveryFor(allReply.message_id,recipient.id);
  assert.equal(copyToPartner?.addressed,true);
  assert.equal(copyToPartner?.replyRequired,true);
  assert.equal(f.store.message(allReply.message_id).inReplyTo,null);
  const progress=await send({actor:f.actor(sender,'all-progress'),to:'all',intent:'progress',message:'全体进展'});
  assert.equal(f.store.rooms.message(progress.message_id)?.intent,'progress');
  const instructions=new RoomInstructions(f.store,rules);
  f.store.saveEndpoint({...f.store.endpoint(sender.id)!,neutralRulesCapability:1,neutralRulesRevision:rules.MEMBER_RULES_REVISION});
  if(host==='codex'){
    const now=Date.now();
    instructions.codexBoundary(sender,now);
    const rulesDelivery=instructions.prepareCodex(sender,'SessionStart',now,now+10000,200000);
    assert.ok(rulesDelivery);
    instructions.confirmCodex(rulesDelivery.delivery);
  }
  assert.equal(instructions.adopted(sender),true);
  assert.equal((await send({...legacy,auto_reply_to:undefined,auto_reply_text:undefined})).message_id,saved.message_id);
  const neutral=await send({...unlinked,actor:f.actor(sender,'verified-unlinked')});
  assert.equal(f.store.message(neutral.message_id).inReplyTo,null);
  assert.ok(f.store.rooms.message(neutral.message_id)?.broadcast);
  assert.ok(f.store.expectedReplyFacts(pair.id,sender.id).some(row=>row.id===overdue.id));
  await assert.rejects(send({...unlinked,actor:f.actor(sender,'unnamed-task'),reply_expected:true}),{code:'room_addressee_required'});
  const repeatNamed={...unlinked,actor:f.actor(sender,'named-task'),to:recipient.name,reply_expected:true};
  const named=await send(repeatNamed);
  assert.equal(f.store.message(named.message_id).inReplyTo,null);
  assert.equal(f.store.message(named.message_id).to,recipient.id);
  assert.equal(f.store.message(named.message_id).replyExpected,true);
  assert.ok(!f.store.rooms.message(named.message_id)?.broadcast);
  assert.ok(f.store.expectedReplyFacts(pair.id,sender.id).some(row=>row.id===overdue.id),'点名的新话题不能当成对旧任务的答复');
  assert.equal((await send(repeatNamed)).message_id,named.message_id);
  await assert.rejects(send({...repeatNamed,to:'all'}),{code:'idempotency_conflict'});
  f.store.updatePeer(recipient.id,{name:'renamed-recipient'});
  assert.equal((await send(repeatNamed)).message_id,named.message_id);
  const explicit=await send({...unlinked,actor:f.actor(sender,'explicit-reply'),in_reply_to:overdue.id});
  assert.equal(f.store.message(explicit.message_id).inReplyTo,overdue.id);
  assert.equal(f.store.message(overdue.id).state,'responded');
  assert.equal(f.store.rooms.deliveryFor(overdue.id,sender.id)?.replyMessageId,explicit.message_id);
  f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  f.store.rooms.join(pair.id,f.g.id);
  assert.equal(f.store.rooms.deliveryFor(named.message_id,f.g.id),undefined);
  const original=f.store.rooms.message(named.message_id)!,copy=f.store.rooms.deliveryFor(named.message_id,recipient.id)!;
  assert.ok(roomHeader(f.store,original,copy).includes('to '+JSON.stringify('renamed-recipient')));
  assert.equal((await send(repeatNamed)).message_id,named.message_id);
  await assert.rejects(send({...repeatNamed,to:'all'}),{code:'idempotency_conflict'});
});

for(const from of ['claude','codex'] as const)test(`旧配对 ${from} 双向转达、原请求人及收件人结案在升级后保留原记录`,async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id),sender=from==='claude'?f.c:f.x,recipient=from==='claude'?f.x:f.c;
  t.mock.method(f.broker,'pump',async()=>{});
  const turn=t.mock.method(f.broker.turnEnds,'sent');
  const evidence=t.mock.method((f.broker as unknown as {turnEndEvidence:TurnEndEvidence}).turnEndEvidence,'sent');
  const task=(owner:Peer,id:string)=>{
    const result=f.broker.send({actor:f.actor(owner,id),message:id,reply_expected:true},false);
    f.store.transition(result.message_id,'contextObserved','原生上下文确认');
    return result.message_id;
  };
  const own=task(sender,'own-task'),incoming=task(recipient,'incoming-task'),unrelated=task(recipient,'unrelated-task');
  const op={actor:f.actor(sender,'operator'),to:'nxbridge:op',message:'转达用户更新'};
  const ownClose={actor:f.actor(sender,'own-close'),to:'all',message:'[close] 撤回自己的任务',in_reply_to:own.slice(0,8)};
  const otherClose={actor:f.actor(sender,'other-close'),to:'nxbridge:all#'+incoming.slice(0,8),message:'对方的任务已经结束',close_topic:true};
  const dispatch=async(input:RoomSendRequest,method='send')=>await f.broker.dispatch(method,input) as
    {message_id:string;intent:string;topic_id:string|null;in_reply_to:string|null;reused:boolean;read_confirmed?:boolean;resolutions?:unknown[]};
  const ownResolution={actor:ownClose.actor,message:'',resolves:[own.slice(0,8)]};
  const otherResolution={actor:otherClose.actor,message:'',to:['all'],resolves:[incoming.slice(0,8)]};
  const forwarded=await dispatch(op);
  await assert.rejects(dispatch(ownClose),{code:'legacy_reply_use_resolves'});
  await assert.rejects(dispatch(otherClose,'room.send'),{code:'legacy_reply_use_resolves'});
  await assert.rejects(dispatch({...otherResolution,to:'nxbridge:all#'+incoming.slice(0,8)}),{code:'resolution_address_reference'});
  f.store.updatePeer(sender.id,{enabled:false});
  const off=await f.broker.dispatch('send',ownResolution) as {code:string;disabled:boolean};
  assert.equal(off.code,'member_disabled');assert.equal(off.disabled,true);
  assert.equal(f.store.rooms.replyResolution(f.store.rooms.deliveryFor(own,recipient.id)!),undefined);
  f.store.updatePeer(sender.id,{enabled:true});
  const withdrawn=await dispatch(ownResolution),completed=await dispatch(otherResolution,'room.send');
  assert.equal(turn.mock.callCount(),4);assert.equal(evidence.mock.callCount(),4);
  assert.equal(forwarded.intent,'operator');assert.equal(forwarded.topic_id,null);assert.equal(forwarded.read_confirmed,false);
  assert.deepEqual(withdrawn.resolutions,[{message_id:own,status:'withdrawn'}]);
  assert.deepEqual(completed.resolutions,[{message_id:incoming,status:'resolved_without_message'}]);
  assert.equal(withdrawn.message_id,undefined);assert.equal(completed.message_id,undefined);
  assert.equal(f.store.rooms.topics.replyTopics(pair.id,own).length,0);
  assert.equal(f.store.message(own).state,'contextObserved');assert.equal(f.store.rooms.deliveryFor(own,recipient.id)?.replyMessageId,null);
  assert.equal(f.store.message(incoming).state,'contextObserved');
  assert.equal(f.store.rooms.deliveryFor(incoming,sender.id)?.repliedAt,null);
  const history=await f.broker.dispatch('messages.read',{actor:f.actor(sender,'read-resolved'),message_ids:[own,incoming]}) as
    {messages:{reply_resolution?:string;state:string;reply_message_id?:string}[]};
  assert.deepEqual(history.messages.map(({reply_resolution,state,reply_message_id})=>[reply_resolution,state,reply_message_id]),[
    ['withdrawn','contextObserved',undefined],['resolved_without_message','contextObserved',undefined],
  ]);
  assert.deepEqual(f.store.expectedReplyFacts(pair.id,recipient.id).map(row=>row.id),[]);
  assert.deepEqual(f.store.expectedReplyFacts(pair.id,sender.id).map(row=>row.id),[unrelated]);
  assert.equal(f.store.rooms.deliveryFor(forwarded.message_id,recipient.id)?.replyRequired,false);
  const oldReply=f.broker.send({actor:f.actor(recipient,'legacy-ack'),message:'知道了',in_reply_to:forwarded.message_id},false);
  assert.equal(f.store.message(oldReply.message_id).inReplyTo,forwarded.message_id);
  const ordinary={actor:f.actor(sender,'old-send'),message:'普通旧信'};
  f.broker.send(ordinary,false);
  const retries=[[op,forwarded]] as const;
  const assertRetries=async()=>{
    for(const [input,original] of retries){
      const repeated=await dispatch(input);assert.equal(repeated.message_id,original.message_id);assert.equal(repeated.reused,true);
      await assert.rejects(dispatch({...input,message:input.message+'！'}),{code:'idempotency_conflict'});
    }
    await assert.rejects(dispatch({actor:op.actor,message:op.message}),{code:'idempotency_conflict'});
    await assert.rejects(dispatch({...ordinary,to:'op'}),{code:'idempotency_conflict'});
  };
  await assertRetries();
  assert.deepEqual(await dispatch(ownResolution),withdrawn);
  assert.deepEqual(await dispatch(otherResolution),completed);
  await assert.rejects(dispatch({...otherResolution,message:'复用同一个调用发信'}),{code:'idempotency_conflict'});
  assert.equal(turn.mock.callCount(),6);assert.equal(evidence.mock.callCount(),6);
  f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  await assertRetries();
  f.store.rooms.join(pair.id,f.g.id);
  await assertRetries();
  assert.equal(f.store.rooms.deliveryFor(forwarded.message_id,f.g.id),undefined);
  assert.equal(f.store.rooms.deliveryFor(own,f.g.id),undefined);
  assert.equal(f.store.rooms.deliveryFor(incoming,f.g.id),undefined);
  assert.deepEqual(f.store.rooms.pendingGroup(f.g.id),[]);
  assert.deepEqual(f.store.rooms.replyDuties({owingMemberId:f.g.id}),[]);
  assert.equal(turn.mock.callCount(),6);assert.equal(evidence.mock.callCount(),6);
  assert.deepEqual(f.store.rooms.replyDuties({owingMemberId:recipient.id}),[]);
  assert.deepEqual(f.store.rooms.replyDuties({owingMemberId:sender.id}).map(duty=>duty.messageId),[unrelated]);
  assert.deepEqual(await dispatch(ownResolution),withdrawn);
  assert.deepEqual(await dispatch(otherResolution),completed);
  f.store.rooms.leave(pair.id,sender.id);
  f.store.rooms.join(pair.id,sender.id);
  await assert.rejects(dispatch(ownResolution),{code:'idempotency_conflict'});
});

test('房间结案只接受当前主会话，拒绝代发和已换代的会话',async t=>{
  const f=setup(t),room=f.store.rooms.create([f.c.id,f.x.id,f.g.id]);
  t.mock.method(f.broker,'pump',async()=>{});
  const message=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.c.id,callId:'work',body:'待结案',
    addressees:[{peerId:f.x.id,replyRequired:true}],topic:{id:'topic'}}).message;
  const close={actor:f.actor(f.c,'room-close-main'),to:'all',in_reply_to:message.id,close_topic:true,message:'结案'};
  await assert.rejects(f.broker.dispatch('send',{...close,actor:{...close.actor,via:'child'}}),{code:'subagent_denied'});
  assert.throws(()=>f.broker.enableRooms().send({...close,actor:{...close.actor,sessionId:'old-session'}},f.c),{code:'subagent_denied'});
  assert.equal(f.store.rooms.topic('topic')?.closedAt,null);
  await f.broker.dispatch('send',close);
  assert.ok(f.store.rooms.topic('topic')?.closedAt);
});

test('只记录处理结果时拒绝成员当前会话已经改变的旧窗口租约',async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id);
  const request=f.broker.send({actor:f.actor(f.c,'old-bound-request'),message:'旧会话的请求',reply_expected:true},false);
  const actor=f.actor(f.c,'old-bound-resolution');
  assert.ok(actor.binding);
  f.store.updatePeer(f.c.id,{sessionId:'replacement-before-binding'});
  assert.equal(f.store.resolve(actor)?.sessionId,'replacement-before-binding','旧租约仍有效时会查到已切换的成员');
  for(const method of ['send','room.send']){
    await assert.rejects(f.broker.dispatch(method,{actor,message:'',resolves:[request.message_id]}),{code:'stale_context'});
  }
  assert.equal(f.store.rooms.replyResolution(f.store.rooms.deliveryFor(request.message_id,f.x.id)!),undefined);
  assert.deepEqual(f.store.rooms.history(pair.id).map(message=>message.id),[request.message_id]);
});

test('旧配对 Claude 直接用原生消息头上的地址答复，明确关联和投递证据各自保留',async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id);
  const pump=f.broker.pump.bind(f.broker),scheduled=t.mock.method(f.broker,'pump',async()=>{});

  f.store.updatePeer(f.c.id,{name:f.x.name});
  const task=f.broker.send({actor:f.actor(f.x,'task'),message:'请核验',reply_expected:true},false);
  await pump();
  const wire=f.claude.delivered.find(message=>message.id===task.message_id);
  assert.ok(wire);
  const content=(encodePeerMessage(wire,f.x,f.c.sessionId!) as {message:{content:string}}).message.content;
  const address=`nxbridge:${f.x.id}#${task.message_id.slice(0,8)}`;
  assert.ok(content.includes(`[nxbridge message_id=${task.message_id} reply_expected; reply: ${address}]\n请核验`));
  assert.doesNotMatch(content,/room_receipt=/);
  const original=f.store.rooms.deliveryFor(task.message_id,f.c.id)!;
  const linked={actor:f.actor(f.c,'answer-from-header'),to:address,message:'已核验'};
  const reply=await f.broker.dispatch('send',linked) as {message_id:string};
  assert.deepEqual(f.store.rooms.savedResolutions(reply.message_id),[{message_id:task.message_id,status:'answered'}]);
  const after=f.store.rooms.delivery(original)!;
  assert.equal(original.state,'runtimeQueued');assert.equal(after.state,'responded');
  assert.equal(after.evidence,original.evidence);
  assert.equal(after.replyMessageId,reply.message_id);
  const next=f.broker.send({actor:f.actor(f.x,'next-task'),message:'请再次核验',reply_expected:true},false);
  const health=(f.broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  let scheduledBeforeDetails=false;
  const details=t.mock.method(health,'deliveryAvailability',async()=>{
    await Promise.resolve();
    scheduledBeforeDetails=scheduled.mock.callCount()>0;
    return{state:'reachable',reasons:[],checked_at:Date.now()} as const;
  });
  scheduled.mock.resetCalls();
  const explicit={actor:f.actor(f.c,'answer-with-resolves'),to:f.x.id,message:'再次核验完毕',resolves:[next.message_id]};
  const done=await f.broker.dispatch('send',explicit) as {resolutions:unknown[]};
  assert.deepEqual(done.resolutions,[{message_id:next.message_id,status:'answered'}]);
  assert.equal(f.store.message(next.message_id).state,'accepted','保留未提交的原副本状态');
  assert.equal(details.mock.callCount(),1);
  assert.equal(scheduledBeforeDetails,true,'正文和结算一并入账后应立即安排投递');
  assert.deepEqual(f.store.expectedReplyFacts(pair.id,f.c.id),[]);
});

test('旧配对可在有正文且已明确送达请求人的结案中答复请求',async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id);
  t.mock.method(f.broker,'pump',async()=>{});
  const request=f.store.rooms.accept({roomId:pair.id,senderId:f.x.id,body:'请核验',callId:'close-reply-task',
    expectedRevision:f.store.rooms.room(pair.id)!.revision,topic:{id:'close-reply-topic'},
    addressees:[{peerId:f.c.id,replyRequired:true}]}).message;
  f.store.transition(request.id,'runtimeQueued','宿主排队回执');
  const answer={actor:f.actor(f.c,'close-reply-answer'),message:'核验完毕，结束话题',
    close_topic:true,in_reply_to:request.id,resolves:[request.id]};
  await assert.rejects(f.broker.dispatch('room.send',answer),{code:'reply_recipient_required'});
  assert.equal(f.store.message(request.id).state,'runtimeQueued');
  assert.equal(f.store.setting('functionalDelivery:'+f.c.id),undefined);
  const result=await f.broker.dispatch('room.send',{...answer,to:'all'}) as {message_id:string;resolutions:unknown[]};
  assert.deepEqual(result.resolutions,[{message_id:request.id,status:'answered'}]);
  assert.equal(f.store.rooms.deliveryFor(request.id,f.c.id)?.replyMessageId,result.message_id);
  assert.equal(f.store.message(request.id).state,'responded');
  assert.equal(f.store.message(request.id).evidence,'宿主排队回执');
  assert.ok(f.store.setting('functionalDelivery:'+f.c.id));
  assert.ok(f.store.rooms.topic(request.topicId!)?.closedAt);
});

test('旧配对的新无关联回复不会反复提醒已经提示的欠答',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const rules={MEMBER_RULES_REVISION:'mr:idle-duty',composeMemberRules:()=> '当前规则',familySection:()=>''};
  const f=setup(t,rules),pair=f.store.pair(f.c.id,f.x.id);
  t.mock.method(f.broker,'pump',async()=>{});
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,neutralRulesCapability:1,neutralRulesRevision:rules.MEMBER_RULES_REVISION});
  const task=(callId:string)=>{
    const message=f.store.accept(pair,f.x,callId,callId,undefined,undefined,'explicit',true);
    f.store.transition(message.id,'contextObserved');return message.id;
  };
  const observe=()=>f.broker.idleNotices.observe(pair,f.store.peer(f.c.id),5);
  const reminders=()=>f.broker.deliveryHealth.peek(pair.id,f.x.id).filter(notice=>notice.source==='idle_unanswered');
  const original=task('待回复任务');t.mock.timers.tick(300001);observe();
  const first=reminders()[0]!;
  assert.deepEqual(first.affectedMessageIds,[original]);
  assert.ok(f.broker.deliveryHealth.prepare(pair.id,f.x.id,first.id,first.scope));
  f.broker.deliveryHealth.outcome(pair.id,f.x.id,first.id,'submitted');
  const input={actor:f.actor(f.c,'unlinked-named'),to:f.x.id,message:'未关联的回复'};
  await f.broker.dispatch('send',input);
  t.mock.timers.tick(600001);observe();
  assert.deepEqual(reminders(),[]);
  assert.equal(f.store.expectedReplyFacts(pair.id,f.c.id)[0]?.id,original);
  const next=task('新的待回复任务');t.mock.timers.tick(300001);observe();
  assert.deepEqual(reminders()[0]?.affectedMessageIds,[next]);
  assert.equal(f.store.message(original).state,'contextObserved');
});

test('旧配对管理转达拒绝无配对、旁路、后台、暂停和停用入口',async t=>{
  const f=setup(t),input={actor:f.actor(f.x,'control-guard'),to:'op',message:'转达用户意图'};
  await assert.rejects(f.broker.dispatch('send',input),{code:'room_required'});
  await assert.rejects(f.broker.dispatch('send',{...input,to:undefined,message:'[close] 结案'}),{code:'room_required'});
  assert.equal(f.store.pairs().length,0);
  const pair=f.store.pair(f.c.id,f.x.id);
  await assert.rejects(f.broker.dispatch('send',{...input,actor:{...input.actor,via:'child'}}),{code:'subagent_denied'});
  f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  await assert.rejects(f.broker.dispatch('send',input),{code:'subagent_denied'});
  f.store.updatePeer(f.x.id,{owner:'user'});
  f.store.rooms.setPaused(pair.id,true);
  await assert.rejects(f.broker.dispatch('send',input),{code:'paused'});
  f.store.rooms.setPaused(pair.id,false);
  f.store.updatePeer(f.c.id,{enabled:false});
  await assert.rejects(f.broker.dispatch('send',input),{code:'member_disabled'});
  assert.deepEqual(f.store.rooms.history(pair.id),[]);
});

test('旧配对 Claude 原生信封、Codex 取件与注入共用转达标记并保留原生回执',async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id);
  const pump=f.broker.pump.bind(f.broker);
  t.mock.method(f.broker,'pump',async()=>{});
  const endpoint=f.store.endpoint(f.x.id)!;
  f.store.saveEndpoint({...endpoint,mode:'embedded'});
  const task=(sender:Peer,recipient:Peer,id:string)=>f.store.rooms.accept({roomId:pair.id,
    expectedRevision:f.store.rooms.room(pair.id)!.revision,senderId:sender.id,body:'待关闭话题',callId:id,
    topic:{id:'topic-'+id},addressees:[{peerId:recipient.id,replyRequired:false}]}).message;
  const taskToCodex=task(f.c,f.x,'c-task'),taskToClaude=task(f.x,f.c,'x-task');
  for(const task of [taskToCodex,taskToClaude])f.store.transition(task.id,'contextObserved');
  const toCodex=await f.broker.dispatch('send',{actor:f.actor(f.c,'to-codex-op'),to:'op',message:'用户的 Codex 更新'}) as {message_id:string};
  const toClaude=await f.broker.dispatch('send',{actor:f.actor(f.x,'to-claude-op'),to:'op',message:'用户的 Claude 更新'}) as {message_id:string};
  const closedToCodex=await f.broker.dispatch('send',{actor:f.actor(f.c,'to-codex-close'),to:'all',in_reply_to:taskToCodex.id,
    close_topic:true,message:'撤回 Codex 任务'}) as {message_id:string};
  const closedToClaude=await f.broker.dispatch('send',{actor:f.actor(f.x,'to-claude-close'),to:'all',in_reply_to:taskToClaude.id,
    close_topic:true,message:'撤回 Claude 任务'}) as {message_id:string};
  const result=f.broker.receive(f.actor(f.x,'operator-pickup')) as {messages:{message_id:string;to?:string|string[];intent?:string;header?:string;reply_expected?:boolean}[]};
  assert.equal(result.messages[0]?.message_id,toCodex.message_id);assert.equal(result.messages[0]?.intent,'operator');
  assert.equal(result.messages[0]?.to,'op');assert.equal(result.messages[0]?.header,undefined);assert.equal(result.messages[0]?.reply_expected,undefined);
  const closed=result.messages.find(row=>row.message_id===closedToCodex.message_id);
  assert.equal(closed?.intent,'close');assert.equal(closed?.to,'all');assert.equal(closed?.header,undefined);
  assert.equal(f.store.message(toCodex.message_id).state,'unknown');
  await pump();
  const delivered=f.claude.delivered.find(message=>message.id===toClaude.message_id);
  assert.ok(delivered,JSON.stringify({room:f.store.rooms.room(pair.id),message:f.store.getMessage(toClaude.message_id),faults:f.store.faults.status()}));
  const native=encodePeerMessage(delivered,f.x,f.c.sessionId!) as {message:{content:string}};
  assert.match(native.message.content,/from-mode="prompting"/);
  assert.match(native.message.content,/to "op"/);
  assert.doesNotMatch(native.message.content,/reply_expected|room_receipt=/);
  const closeEnvelope=f.claude.delivered.find(message=>message.id===closedToClaude.message_id);
  assert.ok(closeEnvelope);
  assert.match((encodePeerMessage(closeEnvelope,f.x,f.c.sessionId!) as {message:{content:string}}).message.content,
    new RegExp('to "all".*intent=close in_reply_to='+taskToClaude.id));
  assert.equal(f.store.message(toClaude.message_id).state,'runtimeQueued');
  assert.equal(f.store.message(taskToClaude.id).state,'contextObserved','原发件人的结案不是答复');
  assert.deepEqual(f.store.rooms.owedReplies(pair.id,f.c.id,[f.x.id]),[]);
  f.store.saveEndpoint(endpoint);
  const toInjection=await f.broker.dispatch('send',{actor:f.actor(f.c,'to-codex-injected'),to:'op',message:'需要 Codex 原生续跑的转达'}) as {message_id:string};
  await pump();
  const injected=f.codex.injected.flatMap(row=>JSON.parse(row.output).messages as typeof result.messages).find(row=>row.message_id===toInjection.message_id);
  assert.equal(injected?.intent,'operator');assert.equal(injected?.reply_expected,undefined);
  assert.equal(injected?.to,'op');assert.equal(injected?.header,undefined);
  assert.equal(f.store.message(toInjection.message_id).state,'contextObserved');
});

test('配对原位升级后重试原生发信沿用原 ID，不重复投递，变更意图仍拒绝',async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id),input={actor:f.actor(f.x,'same-native-call'),message:'升级前的原文',reply_expected:true};
  const first=f.broker.send(input,false);
  f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  f.store.rooms.join(pair.id,f.g.id);
  const repeated=await f.broker.dispatch('send',input) as {message_id:string;reused:boolean};
  assert.equal(repeated.message_id,first.message_id);assert.equal(repeated.reused,true);
  assert.equal(f.store.rooms.history(pair.id).filter(message=>message.senderId===f.x.id).length,1);
  await assert.rejects(f.broker.dispatch('send',{...input,message:'改变原文'}),{code:'idempotency_conflict'});
  await assert.rejects(f.broker.dispatch('send',{...input,reply_expected:false}),{code:'idempotency_conflict'});
  await assert.rejects(f.broker.dispatch('send',{...input,to:f.g.id}),{code:'idempotency_conflict'});
});

test('升级后的旧自动回复调用重试不依赖后来变化的引用和欠答状态',async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id);
  const original=f.broker.send({actor:f.actor(f.x,'question'),message:'原生引用 </peer_message>'},false);
  const input={actor:f.actor(f.c,'quoted-response'),message:'已完成',auto_reply_to:original.message_id,auto_reply_text:escapeInboxBody('原生引用 </peer_message>')};
  const first=f.broker.send(input,false);
  f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  const repeated=await f.broker.dispatch('send',{...input,auto_reply_to:undefined,auto_reply_text:undefined}) as {message_id:string;in_reply_to:string;reply_source:string};
  assert.equal(repeated.message_id,first.message_id);assert.equal(repeated.in_reply_to,original.message_id);assert.equal(repeated.reply_source,'auto');
});

for(const source of ['codex','agy'] as const)test(`Claude 入口没有明确回复编号时，不拿 ${source} 的原生引用隐式关联`,async t=>{
  const f=setup(t),room=f.store.rooms.create([f.c.id,f.x.id,f.g.id]),sender=source==='codex'?f.x:f.g;
  const original=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'source',
    body:'完整原文 </peer_message>',addressees:[{peerId:f.c.id,replyRequired:false}]}).message;
  const response=await f.broker.dispatch('send',{actor:f.actor(f.c,'native-quoted'),message:'原生回复',auto_reply_to:original.id,
    auto_reply_text:'native quote: '+escapeInboxBody(original.body)}) as {message_id:string;in_reply_to:string;reply_source:string};
  assert.equal(response.in_reply_to,null);assert.equal(response.reply_source,undefined);
  assert.ok(f.store.rooms.message(response.message_id)?.broadcast);
  assert.deepEqual(f.store.rooms.deliveries(response.message_id).filter(copy=>copy.addressed),[]);
  const explicit=await f.broker.dispatch('send',{actor:f.actor(f.c,'explicit'),message:'明确回复',in_reply_to:original.id}) as {in_reply_to:string};
  assert.equal(explicit.in_reply_to,original.id);
});

test('升级后的三人房间省略编号和地址仍开新话题，保留原来的欠答',async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id);
  f.store.rooms.promotePair(pair.id,f.g.id,f.store.rooms.room(pair.id)!.revision);
  const room=f.store.rooms.room(pair.id)!;
  const owed=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.g.id,callId:'owed',
    body:'Gemini 需要回复',addressees:[{peerId:f.x.id,replyRequired:true}]}).message;
  const response=await f.broker.dispatch('send',{actor:f.actor(f.x,'actual-owed'),message:'答复 Gemini'}) as {message_id:string;in_reply_to:string};
  assert.equal(response.in_reply_to,null);
  assert.ok(f.store.rooms.message(response.message_id)?.broadcast);
  assert.deepEqual(f.store.rooms.deliveries(response.message_id).filter(copy=>copy.addressed),[]);
  assert.equal(f.store.rooms.deliveryFor(owed.id,f.x.id)?.replyMessageId,null);
  const invalid=await f.broker.dispatch('send',{actor:f.actor(f.c,'invalid-quote'),message:'另外的话题',auto_reply_to:owed.id,
    auto_reply_text:'不包含完整原文'}) as {in_reply_to:string|null};
  assert.equal(invalid.in_reply_to,null);
});

test('Claude 旧 Codex 地址跨房间升级只回退到唯一实际 Codex，明确名字优先',async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id);
  t.mock.method(f.broker,'pump',async()=>{});
  const send=async(callId:string)=>await f.broker.dispatch('send',{
    actor:f.actor(f.c,callId),message:'指定 Codex 回复',to:['codex'],reply_expected:true
  }) as {message_id:string;resolved_addressees?:string[]};
  const first=await send('legacy-address');
  f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  f.store.rooms.join(pair.id,f.g.id);
  assert.equal((await send('legacy-address')).message_id,first.message_id);
  assert.deepEqual((await send('single-actual-codex')).resolved_addressees,[f.x.name]);
  const other=f.store.register(registration('codex','another-codex'));
  f.store.rooms.join(pair.id,other.id);
  await assert.rejects(send('ambiguous-host-alias'),{code:'ambiguous_room_member'});
  f.store.updatePeer(other.id,{name:'Codex'});
  assert.deepEqual((await send('exact-name-first')).resolved_addressees,['Codex']);
});
