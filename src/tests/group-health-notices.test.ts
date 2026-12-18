import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {GroupHealthNotices} from '../broker/health/group-health-notices.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {roomNoticeScope} from '../broker/health/contracts.js';
import type {ProviderPause} from '../broker/health/provider-pause.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import type {PairIssue} from '../broker/pairing/pair-anomalies.js';
import {hookPairIssues} from '../broker/pairing/pair-anomalies.js';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function setup(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:10000000});
  const f=fixture(t),{store,c,x}=f,y=store.register(registration('codex','y'));
  for(const peer of [c,x,y])store.updatePeer(peer.id,{state:'ready',owner:'nxbridge'});
  const room=store.rooms.create([c.id,x.id,y.id]),delivery=new DeliveryHealth(store),group=new GroupHealthNotices(store,delivery);
  const send=(sender:Peer,target:Peer,callId:string,replyRequired=false,inReplyTo?:string)=>{
    const message=store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,senderId:sender.id,
      callId,body:'原文 '+callId,inReplyTo,addressees:[{peerId:target.id,replyRequired}]}).message;
    return store.rooms.deliveryFor(message.id,target.id)!;
  };
  const peers=(include?:(id:string)=>boolean)=>store.rooms.members(room.id).filter(m=>!include||include(m.peerId))
    .map(m=>({peer:store.peer(m.peerId),scope:m.id}));
  const refresh=(issues:PairIssue[],pause?:ProviderPause)=>group.refresh({id:room.id,kind:'room',subject:store.peer(x.id),
    membershipId:store.rooms.membership(room.id,x.id)!.id,peers,issues,pause});
  const pending=(member:Peer)=>delivery.peek(room.id,member.id);
  return {...f,y,room,delivery,group,send,refresh,pending};
}

test('端点重叠期间不显示或改写原代次的故障，只有原端点恢复时才能继续使用',t=>{
  const {store,x,refresh,group}=setup(t),peer=store.peer(x.id),endpoint=store.endpoint(x.id)!;
  refresh([{kind:'provider_retry',message:'原代次的故障'}]);
  const original=group.issues(peer);
  assert.equal(original.length,1);
  const other={...endpoint,epoch:'另一代次'};
  store.saveEndpoint(other);refresh([]);
  assert.deepEqual(group.issues(peer),[]);
  store.deactivate(x.id,other.epoch);
  assert.deepEqual(group.issues(peer),original);
  store.deactivate(x.id);store.saveEndpoint(other);
  assert.deepEqual(group.issues(peer),[]);
});

test('插件刷新等待同一唤醒回执时，只给有依赖的发件人一次被动提醒',t=>{
  const {x,c,y,send,refresh,pending}=setup(t);
  send(c,x,'waiting',true);
  const at=Date.now(),issues=hookPairIssues([{code:'hooks_refresh_pending',message:'',state:'blocked',error_code:'wake_turn_unverified'}],
    undefined,undefined,()=>({turnId:'waiting-turn',at}));
  refresh(issues);assert.deepEqual(pending(c),[]);
  t.mock.timers.tick(300000);refresh(issues);
  const notice=pending(c)[0]!;
  assert.match(notice.message,/wake turn ended/);assert.doesNotMatch(notice.message,/waiting-turn/);assert.equal(notice.wake,false);
  assert.deepEqual(pending(y),[]);assert.deepEqual(pending(x),[]);
  refresh(issues);assert.deepEqual(pending(c).map(n=>n.id),[notice.id]);
  refresh([]);assert.deepEqual(pending(c),[]);
});

test('额度暂停按实际等待升降档，只有欠回复时被动提示，无关成员不收，已领取的过时通知也撤销',t=>{
  const f=setup(t),{x,c,y,store,send,refresh,pending}=f;
  const pause:ProviderPause={kind:'quota',attempts:1,observedAt:Date.now(),resumeAt:Date.now()+60000,configFingerprint:'test'};
  refresh([],pause);assert.deepEqual(pending(c),[]);
  const owed=send(x,c,'owed',true);
  store.rooms.transition(owed,'contextObserved');
  refresh([],pause);
  const passive=pending(c)[0]!;
  assert.equal(passive.tier,3);assert.equal(passive.wake,false);
  assert.deepEqual(pending(x),[]);assert.deepEqual(pending(y),[]);
  const held=send(c,x,'waiting');
  refresh([],pause);
  const active=pending(c)[0]!;
  assert.equal(active.id,passive.id);assert.equal(active.wake,true);
  assert.match(active.message,/Reassign urgent work or wait until/);
  store.rooms.transition(held,'contextObserved');refresh([],pause);
  assert.equal(pending(c)[0]!.wake,false);
  const [claimed]=f.delivery.take(f.room.id,c.id);
  store.rooms.transition(send(c,x,'answered',false,owed.messageId),'contextObserved');
  refresh([],pause);
  assert.equal(f.delivery.prepare(f.room.id,c.id,claimed!.id,claimed!.scope),undefined);
  assert.deepEqual(pending(y),[]);
});

test('配对暂停不唤醒无依赖的后台，已通知且确实有原文待送才被动提示恢复',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  store.updatePeer(c.id,{owner:'nxbridge'});
  const delivery=new DeliveryHealth(store),group=new GroupHealthNotices(store,delivery);
  const refresh=(pause?:ProviderPause)=>group.refresh({id:pair.id,kind:'pair',subject:x,issues:[],pause,
    peers:()=>[c,x].map(peer=>({peer,scope:peer.id}))});
  const pause:ProviderPause={kind:'auth_required',attempts:1,observedAt:Date.now(),configFingerprint:'test'};
  refresh(pause);assert.deepEqual(delivery.peek(pair.id,c.id),[]);
  const task=store.accept(pair,c,'任务','waiting');
  refresh(pause);
  const [notice]=delivery.peek(pair.id,c.id);
  assert.equal(notice?.wake,true);
  assert.ok(delivery.prepare(pair.id,c.id,notice!.id,c.id));
  delivery.outcome(pair.id,c.id,notice!.id,'submitted');
  refresh();
  const resumed=delivery.recordedForSource(pair.id,c.id,'pair_anomaly').find(n=>n.kind?.endsWith(':provider_resumed'));
  assert.equal(resumed?.tier,3);
  store.transition(task.id,'contextObserved');refresh();
  assert.equal(delivery.get(pair.id,c.id,resumed!.id),undefined);
});

test('房间投递持续满两分钟后再稳定三分钟，各发件人独立计时和接收编号，验证进展后及时撤销',t=>{
  const {store,broker,room,c,x,y,send,refresh,pending}=setup(t);
  const check=(progress=false)=>refresh(broker.pairAnomalies.roomIssues(room,store.peer(x.id),undefined,undefined,
    store.deliveryIssueFacts(room.id,x.id),()=>progress));
  const first=send(c,x,'first');
  t.mock.timers.tick(120000);check();
  const later=send(y,x,'second');
  t.mock.timers.tick(179999);check();assert.deepEqual(pending(c),[]);
  t.mock.timers.tick(1);check();
  assert.ok(pending(c)[0]?.message.includes(first.messageId));assert.deepEqual(pending(y),[]);
  t.mock.timers.tick(120000);check();
  for(const [member,own,other] of [[c,first,later],[y,later,first]] as const){
    const text=pending(member)[0]!.message;
    assert.ok(text.includes(own.messageId));assert.ok(!text.includes(other.messageId));
    assert.doesNotMatch(text,/\p{Script=Han}|partner|doctor/u);
  }
  check(true);assert.deepEqual(pending(c),[]);assert.deepEqual(pending(y),[]);
  assert.ok(store.rooms.claim(first,'probe'));
  assert.ok(store.rooms.transition(first,'unknown'));check(true);
  assert.deepEqual(pending(c),[],'刚进入未确认状态，仍在两分钟观察期内');
  t.mock.timers.tick(120000);check(true);
  assert.ok(pending(c)[0]?.message.includes(first.messageId),'提交不明仍给发信人防重发提示');
  assert.deepEqual(pending(y),[]);
});

test('房间重试与沉默分别按依赖和最后进展计时，短暂缺样不重置，回复结清后撤销',t=>{
  const {store,room,c,x,y,send,refresh,pending}=setup(t);
  const issues=[{kind:'provider_retry',message:'本地诊断'},{kind:'tool_wait',message:'工具等待'}];
  refresh(issues);t.mock.timers.tick(1200000);
  const task=send(c,x,'expected',true);store.rooms.transition(task,'contextObserved');refresh(issues);
  t.mock.timers.tick(240000);refresh([]);t.mock.timers.tick(59999);refresh(issues);
  assert.deepEqual(pending(c),[]);
  t.mock.timers.tick(1);refresh(issues);assert.match(pending(c)[0]!.message,/retrying the model request/);
  assert.doesNotMatch(pending(c)[0]!.message,/native tool|\p{Script=Han}/u);
  t.mock.timers.tick(600000);refresh(issues);
  assert.match(pending(c)[0]!.message,/native tool/);assert.deepEqual(pending(y),[]);
  send(x,c,'answer',false,task.messageId);refresh(issues);assert.deepEqual(pending(c),[]);
  const terminal={kind:'turn_failed',terminal:true,factKey:'turn',message:'失败'};
  const next=send(c,x,'new',true);store.rooms.transition(next,'contextObserved');
  refresh([terminal]);t.mock.timers.tick(30000);refresh([terminal]);
  assert.equal(pending(c)[0]?.wake,true);assert.deepEqual(pending(y),[]);
  store.rooms.leave(room.id,c.id);store.rooms.join(room.id,c.id);refresh([terminal]);
  assert.deepEqual(pending(c),[],'同一窗口重新加入不继承旧资格');
});

test('前台只为所等成员的终止事实唤醒，旧版排队记录重算后和其他提示合并仍保留唤醒资格',t=>{
  const {store,room,c,x,y,send,refresh,delivery,pending}=setup(t);
  for(const peer of [c,y]){
    store.updatePeer(peer.id,{owner:'user'});
    store.rooms.transition(send(peer,x,peer.id,true),'contextObserved');
  }
  const issue={kind:'turn_failed',terminal:true,factKey:'failure',message:'失败',firstSeenAt:Date.now()-31000};
  const extra={kind:'hooks_restart_required',message:'恢复中'};
  refresh([extra,issue]);
  for(const peer of [c,y]){
    const notice=pending(peer)[0]!;
    assert.equal(notice.tier,4);assert.equal(notice.wakeComponentIds?.length,1);
    const id=notice.wakeComponentIds![0]!;
    delivery.updatePending(room.id,peer.id,id,'旧版',notice.scope,issue.factKey,{waitingOnFailure:undefined});
    assert.equal(pending(peer)[0]!.wake,false);
    refresh([extra,issue]);
    assert.deepEqual(pending(peer)[0]!.wakeComponentIds,[id]);
    store.updatePeer(peer.id,{state:'busy'});assert.equal(pending(peer)[0]!.wake,false);
    store.updatePeer(peer.id,{state:'ready'});
  }
  refresh([extra]);assert.equal(pending(c)[0]?.wake,false);
});

test('待发的投递提醒合并编号，已送出的提醒只在新增消息后再发',t=>{
  const {store,room,c,x,delivery,send,refresh,pending}=setup(t);
  store.setSetting('healthNoticeAdmission:'+c.id,{kinds:{['room:health:'+x.id+':delivery_unknown']:{at:0,severity:1,factKey:'delivery_unknown'}}});
  const check=()=>refresh([{kind:'delivery_unknown',message:'未确认'}]);
  const add=(id:string)=>{
    const row=send(c,x,id);store.rooms.transition(row,'unknown');t.mock.timers.tick(120000);check();return row;
  };
  const first=add('a'),notice=pending(c)[0]!;
  const second=add('b');
  assert.equal(pending(c)[0]!.id,notice.id);
  assert.ok(pending(c)[0]!.message.includes(second.messageId));
  assert.ok(delivery.prepare(room.id,c.id,notice.id,store.rooms.membership(room.id,c.id)!.id));
  delivery.outcome(room.id,c.id,notice.id,'submitted');
  t.mock.timers.tick(610000);
  store.rooms.transition(first,'contextObserved');check();assert.deepEqual(pending(c),[]);
  const third=add('c');
  assert.ok(pending(c)[0]!.message.includes(third.messageId));
  store.rooms.transition(third,'contextObserved');check();assert.deepEqual(pending(c),[]);
});

test('插件刷新只提醒当前后台本人，在安全点结束轮次，旧代次已读后不重复',t=>{
  const {store,room,x,c,y,delivery,refresh,pending}=setup(t);
  const since=Date.now(),check=()=>refresh(hookPairIssues([{code:'hooks_refresh_pending',state:'waiting_idle',message:'更新中',since}],undefined,()=>'generation'));
  t.mock.timers.tick(299999);check();assert.deepEqual(pending(x),[]);
  t.mock.timers.tick(1);check();
  const hint=pending(x)[0]!;
  assert.equal(hint.wake,false);assert.equal(hint.tier,3);assert.match(hint.message,/safe point/);
  assert.deepEqual(pending(c),[]);assert.deepEqual(pending(y),[]);
  assert.ok(delivery.prepare(room.id,x.id,hint.id,store.rooms.membership(room.id,x.id)!.id));
  delivery.outcome(room.id,x.id,hint.id,'submitted');
  refresh([]);t.mock.timers.tick(610000);check();assert.deepEqual(pending(x),[]);
});

for(const state of ['ready','offline'] as const)test(state+' 成员的原投递未结算时只有相应发件人收到自己的未确认编号，恢复后撤销',t=>{
  const {broker,store,room,c,x,y,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const notice=(who:Peer)=>broker.deliveryHealth.peek(room.id,who.id,false,n=>n.kind?.endsWith(':delivery_unsettled')===true)[0];
  const a=send(c,x,'a'),b=send(y,x,'b');
  store.rooms.transition(a,'unknown');store.rooms.transition(b,'unknown');
  if(state==='offline'){
    store.updatePeer(x.id,{state});
    const facts=t.mock.method(store,'deliveryIssueFacts');
    runtime.refreshRoomNotices();
    assert.equal(facts.mock.calls.some(call=>call.arguments[1]===x.id),false,'离线且无恢复提醒时不查投递明细');
  }
  const incident=broker.managedRecovery.observe(store.peer(x.id),store.cooperationFor(x.id)!,store.endpoint(x.id));
  broker.managedRecovery.blocked(incident,Object.assign(new Error('等待回执'),{code:'delivery_unsettled'}));
  runtime.refreshRoomNotices();
  for(const [who,own,other] of [[c,a,b],[y,b,a]] as const){
    assert.ok(notice(who)?.message.includes(own.messageId));assert.ok(!notice(who)?.message.includes(other.messageId));
    assert.equal(notice(who)?.wake,false);
  }
  store.rooms.transition(a,'contextObserved');runtime.refreshRoomNotices();
  assert.equal(notice(c),undefined);assert.ok(notice(y));
});

test('巡检在发布任何告警前核对全房间的端点歧义，恢复后按现行收件人投递',t=>{
  const {broker,store,room,c,x,y,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const notice=()=>broker.deliveryHealth.peek(room.id,c.id,false,n=>n.kind==='room:health:'+x.id+':delivery_unknown')[0];
  store.rooms.transition(send(c,x,'unconfirmed'),'unknown');t.mock.timers.tick(120000);
  store.saveEndpoint({...store.endpoint(y.id)!,epoch:'overlap'});
  assert.throws(()=>runtime.refreshRoomNotices(),{code:'ambiguous_endpoint'});
  assert.equal(notice(),undefined);
  store.deactivate(y.id,'overlap');runtime.refreshRoomNotices();
  assert.ok(notice());
});

test('多个成员的提醒发往同一窗口时，稳定复核只生成一次收件范围',t=>{
  const {broker,store,room,c,x,y,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  for(const peer of [x,y])store.rooms.transition(send(c,peer,peer.id),'unknown');
  t.mock.timers.tick(120000);
  const check=()=>runtime.recheckRoomHealthNotices(room.id,store.peer(c.id),new Set([x.id,y.id]));
  const alerts=()=>broker.deliveryHealth.recordedForSource(room.id,c.id,'pair_anomaly')
    .filter(n=>n.kind?.endsWith(':delivery_unknown')).map(n=>n.id);
  check();
  const before=alerts();
  assert.equal(before.length,2);
  const route=t.mock.method(store,'endpoint');
  check();
  assert.equal(route.mock.calls.filter(call=>call.arguments[0]===c.id).length,2,'全房间歧义预检一次，两个主体共享一次只读范围');
  assert.deepEqual(alerts(),before);
});

test('提醒从只读比较进入写锁时重新读取收件范围',t=>{
  const {broker,store,room,c,x,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  store.rooms.transition(send(c,x,'waiting'),'unknown');
  t.mock.timers.tick(120000);
  const next={...store.endpoint(c.id)!,epoch:'locked'};
  const transaction=store.transaction.bind(store);
  t.mock.method(store,'transaction',<T>(project:()=>T,deferred?:boolean)=>transaction(()=>{
    store.deactivate(c.id);store.saveEndpoint(next);
    return project();
  },deferred),{times:1});
  runtime.recheckRoomHealthNotices(room.id,store.peer(c.id),new Set([x.id]));
  const alert=broker.deliveryHealth.peek(room.id,c.id,false,n=>n.kind==='room:health:'+x.id+':delivery_unknown')[0];
  assert.equal(alert?.scope,roomNoticeScope(room.id,store.rooms.membership(room.id,c.id)!.id,c,next.epoch,store.bindings.current(c.id)?.epoch));
});

test('发布前一主体的提醒时收件端点切换，后一个主体立即按新端点刷新旧提醒',t=>{
  const {broker,store,room,c,x,y,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  for(const peer of [x,y])store.rooms.transition(send(c,peer,peer.id),'unknown');
  t.mock.timers.tick(120000);
  const check=(subjects:string[])=>runtime.recheckRoomHealthNotices(room.id,store.peer(c.id),new Set(subjects));
  const alert=()=>broker.deliveryHealth.peek(room.id,c.id,false,n=>n.kind==='room:health:'+y.id+':delivery_unknown')[0];
  check([y.id]);
  const before=alert()!;
  assert.ok(before);
  const enqueue=broker.deliveryHealth.enqueue.bind(broker.deliveryHealth);
  const next={...store.endpoint(c.id)!,epoch:'reconnected'};
  t.mock.method(broker.deliveryHealth,'enqueue',(...args:Parameters<typeof enqueue>)=>{
    const queued=enqueue(...args);
    if(args[2].kind==='room:health:'+x.id+':delivery_unknown'){
      store.deactivate(c.id);store.saveEndpoint(next);
    }
    return queued;
  });
  check([x.id,y.id]);
  const after=alert()!;
  assert.equal(after?.scope,roomNoticeScope(room.id,store.rooms.membership(room.id,c.id)!.id,c,next.epoch,store.bindings.current(c.id)?.epoch));
  assert.notEqual(after.id,before.id);
});

test('配对恢复检测到设置变化时向发件人提供不一致字段，消息结清后撤销',t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const message=store.accept(pair,c,'待送消息','profile');
  const incident=broker.managedRecovery.observe(store.peer(x.id),store.cooperationFor(x.id)!,store.endpoint(x.id));
  broker.managedRecovery.blocked(incident,Object.assign(new Error('核对失败'),{code:'restart_profile_changed',changedFields:['approvalPolicy']}));
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const check=()=>{
    runtime.refreshNoticeConditions(pair,'test');
    return broker.deliveryHealth.peek(pair.id,c.id,false,n=>n.kind?.endsWith(':settings_unverified')===true)[0];
  };
  const notice=check()!;
  assert.ok(notice.message.includes(message.id));assert.match(notice.message,/approvalPolicy/);assert.equal(notice.wake,false);
  store.transition(message.id,'contextObserved');assert.equal(check(),undefined);
});

test('房间巡检会撤销已停用成员的待发提醒',t=>{
  const {store,broker,room,c,x,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const notice=()=>broker.deliveryHealth.peek(room.id,c.id,false,n=>n.kind==='room:health:'+x.id+':delivery_unknown')[0];
  store.rooms.transition(send(c,x,'off'),'unknown');t.mock.timers.tick(120000);
  runtime.refreshRoomNotices();assert.ok(notice());
  store.updatePeer(x.id,{enabled:false});runtime.refreshRoomNotices();assert.equal(notice(),undefined);
});

test('房间原生提交前重新核对：目标已读或退出，不再送出巡检排队的异常',t=>{
  const {store,broker,room,c,x,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const notice=()=>broker.deliveryHealth.peek(room.id,c.id,false,n=>n.kind==='room:health:'+x.id+':delivery_unknown')[0];
  for(const step of ['read','leave']){
    const delivery=send(c,x,step);
    store.rooms.transition(delivery,'unknown');t.mock.timers.tick(120000);
    runtime.refreshRoomNotices();assert.ok(notice());
    if(step==='read')store.rooms.transition(delivery,'contextObserved');
    else store.rooms.leave(room.id,x.id);
    runtime.recheckRoomHealthNotices(room.id,store.peer(c.id),new Set([x.id]));
    assert.equal(notice(),undefined);
  }
});
