import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {AgyRoomRuntime} from '../broker/rooms/agy-runtime.js';
import {RoomEngineAdmission} from '../broker/rooms/engine-admission.js';
import {RoomFormation} from '../broker/rooms/formation.js';
import {RoomInstructions} from '../broker/rooms/instructions.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import type {Actor,Peer} from '../types.js';

const rules={MEMBER_RULES_REVISION:'mr:engine-retirement',composeMemberRules:()=> '当前房间规则',familySection:()=>''};
const flags={roomCapability:1 as const,neutralRulesCapability:1 as const,neutralRulesRevision:rules.MEMBER_RULES_REVISION};
function install(t:TestContext){
  const f=fixture(t),instructions=new RoomInstructions(f.store,rules);
  const prepare=(...peers:Peer[])=>{
    for(const peer of peers){
      f.store.saveEndpoint({...f.store.endpoint(peer.id)!,...flags});
      if(peer.host==='codex'&&!instructions.adopted(peer)){
        const startedAt=Date.now();instructions.codexBoundary(peer,startedAt);
        const prepared=instructions.prepareCodex(peer,'SessionStart',startedAt,startedAt+10000,200000);
        assert.ok(prepared);instructions.confirmCodex(prepared.delivery);
      }
    }
  };
  const input=(host:'codex'|'claude',sessionId:string)=>{
    const base=registration(host,sessionId);
    return{...base,endpoint:{...base.endpoint,mode:host==='codex'?'embedded' as const:'claude-inbox' as const,
      address:host==='codex'?'':'inbox:'+sessionId,configHome:f.broker.home,...flags}};
  };
  const actor=(peer:Peer):Actor=>{
    const binding=f.store.bindings.current(peer.id);
    return{host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId:'promote-test',
      ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  return{...f,prepare,input,actor,instructions,admission:new RoomEngineAdmission(f.store,instructions,()=>true)};
}

for(const state of ['unknown','runtimeQueued'] as const)test(`旧 Codex ${state} 在可核验换会话后升级，迟到持久回执只结算原尝试`,async t=>{
  const f=install(t),input=f.input('codex','retired-embedded'),target=f.store.register(input),pair=f.store.pair(f.c.id,target.id);
  f.prepare(f.c,target);
  const message=f.store.accept(pair,f.c,'原文仍可查询','old-original');
  assert.ok(f.store.claim(message.id));
  f.store.transition(message.id,state,'旧取件结果没有回执');
  const previous=f.store.rooms.deliveryFor(message.id,target.id)!;
  assert.ok(previous.epoch);
  assert.deepEqual(f.admission.poll(),[]);
  const endpoint=f.store.endpoint(target.id)!;
  f.store.deactivate(target.id,endpoint.epoch);
  f.store.saveEndpoint({...endpoint,epoch:'other-endpoint-same-context'});
  f.prepare(target);
  assert.deepEqual(f.admission.poll(),[]);
  assert.equal(f.store.rooms.promotionHold(pair.id)?.reason,state==='unknown'?'retirement_unverified':'native_pending');
  const next=f.store.register({...input,sessionId:'different-context',contextStart:true,contextReason:'reset',
    endpoint:{...input.endpoint,epoch:'different-endpoint'}});
  assert.equal(next.id,target.id);f.prepare(next);
  assert.equal(f.admission.poll()[0]?.kind,'room');
  assert.deepEqual(f.store.rooms.deliveryFor(message.id,target.id),previous);
  assert.equal(f.store.rooms.message(message.id)?.body,message.body);
  const third=f.store.register(registration('codex','third-after-retirement'));
  f.store.rooms.join(pair.id,third.id);
  const fresh=f.store.rooms.accept({roomId:pair.id,senderId:f.c.id,body:'房间新增消息',callId:'fresh-room-message',
    expectedRevision:f.store.rooms.room(pair.id)!.revision,addressees:[{peerId:target.id,replyRequired:false}]}).message;
  const current=f.store.rooms.deliveryFor(fresh.id,target.id)!;
  f.store.rooms.claim(current,f.store.endpoint(target.id)!.epoch);
  f.store.rooms.transition(current,'unknown');
  assert.deepEqual(f.store.rooms.pendingGroup(target.id),[]);
  const history=path.join(f.broker.home,'sessions');mkdirSync(history,{recursive:true});
  writeFileSync(path.join(history,input.sessionId+'.jsonl'),[
    {type:'session_meta',payload:{id:input.sessionId}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'old-turn'}},
    ...[message.id,fresh.id].flatMap(id=>[
      {type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:'nxbridge-'+id}},
      {type:'response_item',payload:{type:'function_call_output',call_id:'nxbridge-'+id,output:JSON.stringify({messages:[{message_id:id,message:'原文'}]})}},
    ]),
  ].map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
  await f.admission.reconcileLegacyCodex(()=>true);
  assert.equal(f.store.rooms.deliveryFor(message.id,target.id)?.state,'contextObserved');
  assert.equal(f.store.rooms.deliveryFor(fresh.id,target.id)?.state,'unknown','旧历史无法为新房间原文补证');
});

for(const formed of [false,true])test(`当前未知原文允许${formed?'通过组队加入 Gemini':'明确加入成员'}，也不放出原信`,async t=>{
  const f=install(t),input=f.input('codex','live-legacy'),target=f.store.register(input),pair=f.store.pair(f.c.id,target.id);
  f.prepare(f.c,target);
  const message=f.store.accept(pair,f.c,'仅原配对成员可见','private-pending');
  assert.ok(f.store.claim(message.id));f.store.transition(message.id,'unknown');
  const original=f.store.rooms.deliveryFor(message.id,target.id)!;
  assert.deepEqual(f.admission.poll(),[]);
  let joinedId:string;
  if(formed){
    const formation=new RoomFormation(f.store,{
      policies:()=>[{host:'agy',installed:true,enabled:true,canAttach:false,canCreate:true,requiresResumeOwnership:true}],
      observe:async()=>({complete:true,candidates:[]}),supportsRoom:()=>true,rulesAdopted:peer=>f.instructions.adopted(peer),
      authorizeNative:()=>assert.fail('没有候选时无需选择原生表单。'),withRosterChange:async(_members,work)=>work(),
      reserve:()=>{},acceptDraft:()=>assert.fail('未提供草稿。'),committed:()=>{},
    });
    const actor=f.actor(f.c),plan=await formation.prepare(actor,{mode:'grow'});
    joinedId=(await formation.commitAutomatic(actor,plan)).members.find(member=>member.host==='agy')!.member_id!;
  }else{
    const added=f.store.register(registration('codex','added-to-live-unknown'));
    joinedId=f.store.rooms.join(pair.id,added.id).peerId;
  }
  assert.equal(f.store.rooms.room(pair.id)?.kind,'room');
  assert.deepEqual(f.store.rooms.deliveryFor(message.id,target.id),original);
  assert.equal(f.store.rooms.deliveryFor(message.id,joinedId),undefined);
  assert.deepEqual(f.store.rooms.pendingGroup(joinedId),[]);
  assert.equal(f.store.restartUnsettled(target.id)?.id,message.id,'加入成员只保存来源，不能冒充原生停机核验');
  assert.equal(f.store.rooms.retainedUnknownFacts(original.membershipId,input.sessionId).total,0);
  f.store.updatePeer(target.id,{owner:'nxbridge'});
  f.store.recordLegacyCodexRetirement(f.store.peer(target.id),f.store.endpoint(target.id)!,new Map([[message.id,original]]));
  assert.equal(f.store.rooms.retainedUnknownFacts(original.membershipId,input.sessionId).total,1);
  assert.equal(f.store.rooms.observeLegacyCodexDelivery(target.id,'unrelated-session',message.id,'错误来源'),false);
  assert.equal(f.store.rooms.observeLegacyCodexDelivery(target.id,input.sessionId,message.id,'同一原生会话的迟到回执'),true);
  assert.equal(f.store.rooms.deliveryFor(message.id,joinedId),undefined);
});

test('Gemini 运行时在原生规则全部就绪后仍只处理现有成员',async t=>{
  const f=install(t),pair=f.store.pair(f.c.id,f.x.id);
  const adapter=new AgyAdapter(f.broker.home,{},async()=>assert.fail('没有已加入的 Gemini 成员。'));
  const runtime=new AgyRoomRuntime(f.store,f.broker.config,adapter,{
    wakeWork:work=>work,wake:()=>{},render:async()=>assert.fail('没有已加入的 Gemini 成员。'),
  });
  adapter.bindRoomEvents(runtime.events);
  try{
    for(const ready of [[],[f.c],[f.x]]){
      f.prepare(...ready);runtime.poll();
      assert.equal(f.store.rooms.members(pair.id).length,2);
      assert.equal(runtime.status(pair.id),undefined);
    }
    assert.ok(f.instructions.adopted(f.c)&&f.instructions.adopted(f.x));
  }finally{await runtime.stop();}
});

test('Claude 旧审批仍有在途记录时阻止升级，退役后原文仍为 held',t=>{
  const f=install(t),input=f.input('claude','retired-claude'),target=f.store.register(input),pair=f.store.pair(target.id,f.x.id);
  f.prepare(f.x,target);
  const message=f.store.accept(pair,f.x,'审批中的旧信','old-held');
  assert.ok(f.store.claim(message.id));
  f.store.transition(message.id,'held','原生等待批准');
  f.store.setSetting('claudeApproval:'+message.id,{receivedAt:Date.now(),scope:'旧接收方上下文',noticeIds:[]});
  const next=f.store.register({...input,sessionId:'claude-new',contextStart:true,contextReason:'reset',
    endpoint:{...input.endpoint,epoch:'claude-new',address:'inbox:claude-new'}});
  assert.equal(next.id,target.id);f.prepare(next);
  assert.deepEqual(f.admission.poll(),[]);
  const room=f.store.rooms.room(pair.id)!,third=f.store.register(registration('codex','held-third'));
  assert.throws(()=>f.store.rooms.join(room.id,third.id,room.revision),{code:'room_promotion_pending'});
  f.store.setSetting('claudeApproval:'+message.id,null);
  assert.equal(f.admission.poll()[0]?.id,room.id);
  assert.equal(f.store.rooms.deliveryFor(message.id,target.id)?.state,'held');
});

test('无窗口租约的托管 Codex 仅采纳与旧尝试完全一致的原生停机证明',t=>{
  const f=install(t);f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const target=f.store.peer(f.x.id),pair=f.store.pair(f.c.id,target.id);f.prepare(f.c,target);
  const message=f.store.accept(pair,f.c,'托管旧信','owned-old');
  assert.ok(f.store.claim(message.id));
  f.store.transition(message.id,'unknown','原生回执丢失');
  const copy=f.store.rooms.deliveryFor(message.id,target.id)!,endpoint=f.store.endpoint(target.id)!;
  assert.equal(copy.epoch,null);
  f.store.recordLegacyCodexRetirement(target,endpoint,new Map([[message.id,{...copy,attempts:copy.attempts+1}]]));
  assert.deepEqual(f.admission.poll(),[]);
  f.store.recordLegacyCodexRetirement(target,endpoint,new Map([[message.id,copy]]));
  assert.equal(f.admission.poll()[0]?.kind,'room');
  assert.deepEqual(f.store.rooms.deliveryFor(message.id,target.id),copy);
});

test('另一配对的问题长轮询保留停机计入，但不会占住房间升级',async t=>{
  const f=install(t),pair=f.store.pair(f.c.id,f.x.id);
  const c=f.store.register(registration('claude','waiting-c')),x=f.store.register(registration('codex','waiting-x'));
  f.store.pair(c.id,x.id);
  const actor=f.actor(x);
  const created=await f.broker.dispatch('question.create',{actor,questions:[{id:'q',header:'问题',question:'如何继续？'}]}) as {request_id:string};
  const waiting=f.broker.dispatch('question.wait',{actor,request_id:created.request_id}) as Promise<{status:string}>;
  const broker=f.broker as any;
  try{
    assert.equal(broker.questionWaits,1);
    assert.equal(broker.workPending,true);
    f.prepare(f.c,f.x);
    Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw new Error('此夹具不启动宿主。');})});
    f.broker.installRoomSupport(rules);

    await broker.roomRuntime.pump();
    assert.equal(f.store.rooms.room(pair.id)?.kind,'room');
  }finally{
    await f.broker.dispatch('question.cancel',{actor,request_id:created.request_id});
    assert.equal((await waiting).status,'cancelled');
  }
});
