import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdirSync} from 'node:fs';
import {Store} from '../storage/store.js';
import {DeliveryHealth,isStaleDeliveryNotice,STALE_DELIVERY_AGE_MS} from '../broker/health/delivery.js';
import {deliveryHealthKey,runtimeNoticeText,type RuntimeNotice} from '../broker/health/contracts.js';
import {acknowledgeRoomHealthNotice,readMonitorSnapshot} from '../broker/health/snapshot.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {RECENT_PROGRESS_MS,SILENCE_MS} from '../broker/health/turn-health.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {mod,type ModExecution} from '../integration/mod/mod-control.js';
import {atomicJson} from '../shared/files.js';
import {isPassiveRoomCopy,type RoomIntent} from '../shared/room-model.js';
import {fixture} from './support/broker-fixture.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

function ledger(t:TestContext,legacy=false){
  const store=legacy?Store.openLegacyFixture(':memory:'):new Store(':memory:');
  t.after(()=>store.close());
  return store;
}

for(const legacy of [true,false])test(`配对发件只按当前发送方和原始入账时间排序：${legacy?'旧账本':'房间账本'}`,t=>{
  const store=ledger(t,legacy),c=store.register(registration('claude','c')),x=store.register(registration('codex','x'));
  const pair=store.pair(c.id,x.id);
  let now=1700000000000;t.mock.method(Date,'now',()=>now);
  const incoming=store.accept(pair,c,'搭档发件','c:incoming');
  now++;
  const original=store.accept(pair,x,'需要检查的原件','x:original');
  const cutoff=original.createdAt;
  now+=STALE_DELIVERY_AGE_MS+100;
  assert.equal(store.oldestOutgoing(x.id,cutoff-1),undefined);
  assert.deepEqual(store.oldestOutgoing(x.id,cutoff),{id:original.id,state:'accepted',createdAt:original.createdAt});
  assert.equal(store.oldestOutgoing(x.id,cutoff,undefined,()=>true),undefined);
  assert.deepEqual(store.oldestOutgoing(c.id,cutoff),{id:incoming.id,state:'accepted',createdAt:incoming.createdAt});
  assert.equal(store.claim(original.id),true);
  assert.equal(store.oldestOutgoing(x.id,cutoff),undefined);
  store.transition(original.id,'unknown','原生结果无法确认');
  assert.ok(store.message(original.id).updatedAt>cutoff);
  assert.deepEqual(store.oldestOutgoing(x.id,cutoff),{id:original.id,state:'unknown',createdAt:original.createdAt});
  assert.equal(store.oldestOutgoing(x.id,cutoff,undefined,()=>true)?.state,'unknown');
  store.setPaused(true,pair.id);
  assert.equal(store.oldestOutgoing(x.id,cutoff),undefined);
  store.setPaused(false,pair.id);
  store.transition(original.id,'contextObserved','已经核验原生记录');
  assert.equal(store.oldestOutgoing(x.id,cutoff),undefined);
});

test('房间发件排除暂缓给旁听成员的副本及已离开成员的副本',t=>{
  const store=ledger(t),c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),y=store.register(registration('codex','y'));
  const room=store.rooms.create([c.id,x.id,y.id]),membership=(peerId:string)=>store.rooms.membership(room.id,peerId)!.id;
  const add=(senderId:string,recipientId:string,otherId:string,callId:string,createdAt:number)=>
    store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,senderId,callId,body:'房间任务',
      topic:{id:'topic-'+callId,nextReleaseAt:createdAt+1},addressees:[{peerId:recipientId,replyRequired:true}],
      deferredMembershipIds:[membership(otherId)]},createdAt);
  const first=add(x.id,c.id,y.id,'first',10).message;
  const second=add(x.id,y.id,c.id,'second',20).message;
  add(y.id,x.id,c.id,'unrelated',1);
  const yCopy={messageId:second.id,membershipId:membership(y.id)};
  assert.equal(store.rooms.claim(yCopy,null,0,100),true);
  store.rooms.transition(yCopy,'unknown',{now:110});
  assert.equal(store.oldestOutgoing(x.id,25)?.id,first.id);
  assert.equal(store.oldestOutgoing(x.id,25,undefined,peer=>peer.id===c.id)?.id,second.id);
  store.rooms.transition({messageId:first.id,membershipId:membership(c.id)},'contextObserved',{now:120});
  assert.deepEqual(store.oldestOutgoing(x.id,25),{id:second.id,state:'unknown',createdAt:20});
  store.updatePeer(y.id,{state:'paused'});
  assert.equal(store.oldestOutgoing(x.id,25),undefined);
  store.updatePeer(y.id,{state:'ready',enabled:false});
  assert.equal(store.oldestOutgoing(x.id,25),undefined);
  store.updatePeer(y.id,{enabled:true});
  assert.equal(store.oldestOutgoing(x.id,25)?.id,second.id);
  store.rooms.leave(room.id,y.id);
  store.rooms.join(room.id,y.id);
  assert.equal(store.oldestOutgoing(x.id,25),undefined);
  store.rooms.leave(room.id,x.id);
  store.rooms.join(room.id,x.id);
  assert.equal(store.oldestOutgoing(x.id,25),undefined);
});

test('Claude 原生进展暂缓排队副本，静默、失败和调度宽限结束后沿用原始年龄',t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const {broker,store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth,health=new DeliveryHealth(store);
  const queued=store.accept(pair,x,'等收件方本轮结束','queued');
  const fact=()=>runtime.staleDeliveryFact(x);
  store.updatePeer(c.id,{state:'busy'});
  now+=7.2*60000;
  assert.equal(fact()?.id,queued.id,'忙碌状态本身不推迟提醒');
  runtime.reconcileStaleDelivery(x);
  const offered=health.peek(pair.id,x.id);
  assert.equal(offered[0]?.factKey,queued.id);
  broker.foregroundHealth.observe(store.peer(c.id),'start','turn');
  assert.deepEqual(runtime.admitNotices(pair,x,offered,runtime.noticeScope(pair,x)),[]);
  assert.equal(fact(),undefined);
  now+=SILENCE_MS;
  broker.foregroundHealth.observe(store.peer(c.id),'progress','turn',undefined,false);
  assert.equal(fact()?.id,queued.id,'心跳不充当实际进展');
  broker.foregroundHealth.observe(store.peer(c.id),'tool_end','turn','tool');
  assert.equal(fact(),undefined);
  broker.foregroundHealth.observe(store.peer(c.id),'ready','turn');
  assert.equal(fact(),undefined,'原生正常结束给既有调度一次机会');
  now+=RECENT_PROGRESS_MS;
  broker.foregroundHealth.observe(store.peer(c.id),'ready','turn');
  assert.deepEqual(fact(),{id:queued.id,state:'accepted',createdAt:queued.createdAt});
  broker.foregroundHealth.observe(store.peer(c.id),'start','failure');
  broker.foregroundHealth.observe(store.peer(c.id),'failed','failure');
  assert.equal(fact()?.id,queued.id,'原生失败不延后发件提醒');
  store.updatePeer(c.id,{state:'offline'});
  assert.equal(fact()?.id,queued.id);
});

test('Codex 活动证据绑定到实际订阅，概要和最新项交替读取均不刷新进展',t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const {broker,store,c,x,codex}=fixture(t),pair=store.pair(c.id,x.id),endpoint=store.endpoint(x.id)!;
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const queued=store.accept(pair,c,'等活动线程处理','queued'),fact=()=>runtime.staleDeliveryFact(c);
  const turn={id:'native-turn',status:'inProgress',items:[]},thread={id:x.sessionId,status:{type:'active'},turns:[turn],progressEvidence:false};
  let subscription:object={};codex.deliveryTurnSubscription=()=>subscription;
  const native=(method:string,params:object)=>codex.emit('native',{address:endpoint.address,
    message:{method,params:{threadId:x.sessionId,...params}},subscription});
  store.updatePeer(x.id,{state:'busy'});
  now+=7.2*60000;
  broker.health.read(endpoint.address,thread);
  assert.equal(fact()?.id,queued.id,'首次状态读取不能当作原生轮次开始');
  native('turn/started',{turn});
  assert.equal(fact(),undefined);
  subscription={};
  assert.equal(fact()?.id,queued.id,'同地址和同线程的新订阅不能借用旧进展');
  native('item/agentMessage/delta',{turnId:turn.id});
  assert.equal(fact(),undefined);
  const before=broker.health.get(endpoint.address,x.sessionId!)?.lastProgressAt;
  now+=SILENCE_MS;
  const latest={...thread,progressEvidence:true,turns:[{...turn,items:[{id:'item',type:'agentMessage',text:'同一条正文'}]}]};
  for(const reading of [latest,thread,latest,thread])broker.health.read(endpoint.address,reading);
  assert.equal(broker.health.get(endpoint.address,x.sessionId!)?.lastProgressAt,before);
  native('item/agentMessage/delta',{});
  assert.equal(fact()?.id,queued.id,'交替轮询不能为旧轮次延期开工');
  turn.status='completed';thread.status.type='idle';
  native('turn/completed',{turn});
  store.updatePeer(x.id,{state:'ready'});
  assert.equal(fact(),undefined);
  now+=RECENT_PROGRESS_MS;
  native('turn/completed',{turn});
  broker.health.read(endpoint.address,{...thread,turns:[{...turn,items:[{id:'late',type:'agentMessage',text:'结果补证'}]}]});
  assert.equal(fact()?.id,queued.id);
  assert.equal(store.message(queued.id).createdAt,queued.createdAt);
});

test('歧义收件端点仍参加积压判断，也不会遮住其他收件人的未知结果',t=>{
  const {broker,store,c,x}=fixture(t),y=store.register(registration('codex','other'));
  const room=store.rooms.create([c.id,x.id,y.id]),old=Date.now()-STALE_DELIVERY_AGE_MS;
  const send=(recipient:string,deferred:string,id:string,at:number)=>store.rooms.accept({roomId:room.id,expectedRevision:room.revision,
    senderId:c.id,callId:id,body:'测试原文',addressees:[{peerId:recipient,replyRequired:false}],
    topic:{id:'topic-'+id},deferredMembershipIds:[store.rooms.membership(room.id,deferred)!.id]},at).message;
  const other=send(y.id,x.id,'unknown',old-1),ambiguous=send(x.id,y.id,'ambiguous',old),copy=store.rooms.deliveryFor(other.id,y.id)!;
  assert.ok(store.rooms.claim(copy,null,0));assert.ok(store.rooms.transition(copy,'unknown'));
  const endpoint=store.endpoint(x.id)!;
  store.saveEndpoint({...endpoint,epoch:'also-active'});
  store.updatePeer(x.id,{state:'busy'});
  assert.throws(()=>store.endpoint(x.id),{code:'ambiguous_endpoint'});
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  assert.deepEqual(runtime.staleDeliveryFact(c),{id:other.id,state:'unknown',createdAt:other.createdAt});
  assert.ok(store.rooms.transition(copy,'contextObserved'));
  assert.deepEqual(runtime.staleDeliveryFact(c),{id:ambiguous.id,state:'accepted',createdAt:ambiguous.createdAt});
});

test('最早发件仅保留一条被动提醒，重新打开账本仍沿用已领取记录',t=>{
  const scratch=temporaryDirectory(),filename=path.join(scratch.directory,'stalled.sqlite');
  let store=new Store(filename);t.after(async()=>{store.close();await scratch.cleanup();});
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),pair=store.pair(c.id,x.id);
  let now=1700000000000;t.mock.method(Date,'now',()=>now);
  const first=store.accept(pair,x,'先发消息','x:first');
  now++;
  const second=store.accept(pair,x,'后发消息','x:second');
  now+=STALE_DELIVERY_AGE_MS;
  let health=new DeliveryHealth(store);
  const reconcile=(scope='current')=>health.reconcileStaleDelivery(pair.id,x.id,scope,store.oldestOutgoing(x.id,now-STALE_DELIVERY_AGE_MS));
  const recorded=()=>store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(pair.id,x.id))?.notices.filter(isStaleDeliveryNotice)??[];
  reconcile();
  const original=recorded()[0]!;
  assert.equal(original.factKey,first.id);assert.equal(original.wake,false);assert.equal(original.tier,3);
  assert.equal(store.claim(first.id),true);
  store.transition(first.id,'unknown');
  reconcile('new-scope');
  assert.equal(recorded().length,1);
  assert.equal(recorded()[0]?.id,original.id);
  assert.equal(recorded()[0]?.scope,'new-scope');
  assert.match(recorded()[0]!.message,/unconfirmed/);
  assert.deepEqual(health.peek(pair.id,x.id,true),[]);
  assert.ok(health.prepare(pair.id,x.id,original.id,'new-scope'));
  health.outcome(pair.id,x.id,original.id,'submitted');
  store.close();store=new Store(filename);health=new DeliveryHealth(store);
  reconcile('new-scope');
  assert.equal(health.peek(pair.id,x.id).length,0);
  assert.equal(recorded().length,1);
  store.transition(first.id,'contextObserved','已核验');
  reconcile('new-scope');
  assert.equal(recorded().filter(notice=>notice.retainUntilReconciled).length,1);
  assert.equal(recorded()[0]?.factKey,second.id);
  assert.equal(health.peek(pair.id,c.id).length,0);
});

test('房间 Mod 只通过同一原生窗口和绑定确认已准入的被动提醒',t=>{
  const scratch=temporaryDirectory(),home=scratch.directory,store=new Store(path.join(home,'nxbridge.db'));
  t.after(async()=>{store.close();await scratch.cleanup();});
  const input=registration('claude','c'),native={pid:input.endpoint.pid!,procStart:input.endpoint.procStart!};
  input.endpoint.configHome=home;
  mkdirSync(path.join(home,'sessions'));atomicJson(path.join(home,'sessions',native.pid+'.json'),{sessionId:'c',procStart:native.procStart});
  const c=store.register(input),x=store.register(registration('codex','x')),room=store.rooms.create([c.id,x.id]);
  const binding=store.bindings.current(c.id)!;
  const old=Date.now()-STALE_DELIVERY_AGE_MS-1;
  const original=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId:'outgoing',
    body:'发送正文',addressees:[{peerId:x.id,replyRequired:false}]},old).message;
  const snapshot=readMonitorSnapshot(home,'claude','c',native,undefined,binding);
  assert.ok(snapshot&&'roomId'in snapshot);
  assert.equal(snapshot?.roomId,room.id);
  assert.equal(readMonitorSnapshot(home,'claude','c',native,undefined,{...binding,epoch:'旧绑定'}),undefined);
  const health=new DeliveryHealth(store),fact=store.oldestOutgoing(c.id,old);
  health.reconcileStaleDelivery(room.id,c.id,snapshot!.scope,fact);
  const notice=health.peek(room.id,c.id)[0]!;
  assert.equal(notice.factKey,original.id);
  assert.equal(acknowledgeRoomHealthNotice(home,'c',native,binding,notice.id,'submitted'),false);
  assert.ok(health.prepare(room.id,c.id,notice.id,snapshot!.scope));
  assert.equal(acknowledgeRoomHealthNotice(home,'c',native,{...binding,epoch:'旧绑定'},notice.id,'submitted'),false);
  assert.equal(health.noticeState(room.id,c.id,notice.id),'unknown');
  assert.equal(acknowledgeRoomHealthNotice(home,'c',native,binding,notice.id,'submitted'),true);
  assert.equal(health.noticeState(room.id,c.id,notice.id),'submitted');
});

test('ACP 提示剩余字节只领取放得下的通知，批次确认不结算其他记录',t=>{
  const store=ledger(t),c=store.register(registration('claude','c')),x=store.register(registration('codex','x'));
  const room=store.rooms.create([c.id,x.id]),health=new DeliveryHealth(store);
  const first:RuntimeNotice={id:'first',state:'pending',message:'成员资料已更新',kind:'room:member_facts',tier:3,scope:'current'};
  const other={...first,id:'other',message:'另一个待领取的提醒'};
  for(const notice of [first,other])health.enqueue(room.id,c.id,notice);
  const maxBytes=Buffer.byteLength(runtimeNoticeText(first));
  assert.equal(health.prepare(room.id,c.id,first.id,'current',false,false,true,undefined,maxBytes-1),undefined);
  const prepared=health.prepare(room.id,c.id,first.id,'current',false,false,true,undefined,maxBytes);
  assert.deepEqual(prepared?.componentIds,[first.id]);
  assert.equal(health.acknowledgePassiveRoomNotice(room.id,c.id,'current',other.id,'submitted'),false);
  assert.equal(health.acknowledgePassiveRoomNotice(room.id,c.id,'current',first.id,'submitted'),true);
  assert.equal(health.noticeState(room.id,c.id,other.id),'pending');
});

test('Codex 配对发件通过现有状态、Hook 和取件入口提供被动提醒',async t=>{
  const {store,broker,c,x,claude,codex}=fixture(t),pair=store.pair(c.id,x.id),health=new DeliveryHealth(store);
  const old=Date.now()-STALE_DELIVERY_AGE_MS-10,clock=t.mock.method(Date,'now',()=>old);
  const original=store.accept(pair,x,'只有原收件方应看到的正文','send');
  clock.mock.restore();
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth,oldScope=runtime.noticeScope(pair,x);
  health.observe(pair,x,c,store.deliveryCounts(pair.id,x.id),{state:'reachable',checked_at:Date.now(),reasons:[]},true,oldScope);
  runtime.reconcileStaleDelivery(x);

  store.updatePeer(c.id,{sessionId:'next'});
  runtime.reconcileStaleDelivery(x);
  health.observe(pair,x,store.peer(c.id),store.deliveryCounts(pair.id,x.id),{state:'reachable',checked_at:Date.now(),reasons:[]},
    true,runtime.noticeScope(pair,x));
  const actor={host:'codex',sessionId:x.sessionId!,memberId:x.id,callId:'pickup',turnId:'status-turn'};
  const status=await broker.dispatch('status',{actor,model_view:true}) as {notes:{text:string}[]};
  assert.ok(status.notes.some(note=>note.text.includes(original.id)));
  const output=await broker.dispatch('hook',{actor,session_id:x.sessionId,hook_event_name:'PostToolUse',context_key:`${process.pid}:test:${x.sessionId}`}) as
    {hookSpecificOutput:{additionalContext:string}};
  assert.match(output.hookSpecificOutput.additionalContext,/outgoing delivery status pending/);
  const result=await broker.dispatch('receive',actor) as {messages:unknown[];notices:{notice_id:string;message:string}[]};
  assert.deepEqual(result.messages,[]);
  const notice=result.notices.find(notice=>notice.notice_id==='stale-delivery:'+original.id);
  assert.ok(notice);assert.doesNotMatch(notice.message,/只有原收件方应看到的正文/);
  assert.deepEqual(await broker.dispatch('messages.pending-hint',actor),{});
  assert.equal(claude.delivered.length+codex.delivered.length,0);
});

test('房间 Mod 通过真实协调器扫描与确认被动提醒，原信先结清时停止准入',async t=>{
  const scratch=temporaryDirectory(),home=scratch.directory,configHome=path.join(home,'claude');
  await ensureHome(home);
  mkdirSync(path.join(configHome,'sessions'),{recursive:true});
  const store=new Store(path.join(home,'nxbridge.db')),claude=new FakeAdapter(),codex=new FakeAdapter();
  const broker=new Broker(store,{...DEFAULT_CONFIG,claudeHome:configHome,codexHome:home},{claude,codex} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await scratch.cleanup();});
  broker.enableRooms();
  const revision='0123456789abcdef',input=registration('claude','room-mod');
  const pid=input.endpoint.pid!,procStart=input.endpoint.procStart!,record={sessionId:input.sessionId,cwd:home,pid,procStart};
  Object.assign(input.endpoint,{configHome,modRevision:revision});
  atomicJson(path.join(configHome,'sessions',pid+'.json'),record);
  const c=store.register(input),x=store.register(registration('codex','room-recipient'));
  const room=store.rooms.create([c.id,x.id]),binding=store.bindings.current(c.id)!;
  const snapshot=readMonitorSnapshot(home,'claude',c.sessionId!,{pid,procStart},undefined,binding);
  assert.ok(snapshot&&'roomId'in snapshot);
  const health=new DeliveryHealth(store),factsId='member-facts:'+store.rooms.membership(room.id,x.id)!.id+':revision';
  health.enqueue(room.id,c.id,{id:factsId,kind:'room:member_facts',scope:snapshot.scope,
    state:'pending',tier:3,message:'成员资料已更新',consumesNoticeCredit:false});
  health.enqueue(room.id,c.id,{id:'action',kind:'room:delivery_terminal',scope:snapshot.scope,
    state:'pending',tier:4,message:'主动提醒交给房间运行时',consumesNoticeCredit:false});
  const original=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId:'outgoing',
    body:'不得出现在提醒里的原文',addressees:[{peerId:x.id,replyRequired:false}]},Date.now()-STALE_DELIVERY_AGE_MS-100).message;
  const overdueId='stale-delivery:'+original.id;
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  await runtime.checkDeliveryHealth();
  assert.equal(health.noticeState(room.id,c.id,overdueId),'pending');
  const execution:ModExecution={home,configHome,identity:{record,pid,native:{pid,parentPid:process.ppid,name:'claude',startedAt:procStart}},
    request:async()=>{assert.fail('扫描和准入应通过真实协调器套接字');}};
  const context={sessionId:record.sessionId,inbox:input.endpoint.address,binding:{key:binding.key,epoch:binding.epoch},mod_revision:revision};
  const monitor=async(operation:'monitor'|'monitor-prepare',extra:Record<string,unknown>={})=>
    (await mod({...context,operation,...extra},execution) as {notices:RuntimeNotice[]}).notices;
  const server=await listenBroker(home,(method,params)=>broker.dispatch(method,params));
  try{
    const [signal]=await monitor('monitor');
    assert.equal(signal?.id,factsId);assert.equal(signal?.wake,false);
    assert.equal(signal?.message,undefined);
    assert.deepEqual(await monitor('monitor-prepare',{notice_id:factsId,binding:undefined}),[]);
    assert.deepEqual(await monitor('monitor-prepare',{notice_id:'action'}),[]);
    assert.equal(health.noticeState(room.id,c.id,'action'),'pending');
    assert.equal(store.rooms.transition(store.rooms.deliveryFor(original.id,x.id)!,'contextObserved')?.state,'contextObserved');
    assert.deepEqual(await monitor('monitor-prepare',{notice_id:overdueId}),[]);
    assert.equal(health.noticeState(room.id,c.id,overdueId),'denied');
    const [prepared]=await monitor('monitor-prepare',{notice_id:factsId});
    assert.equal(prepared?.message,'成员资料已更新');assert.deepEqual(prepared?.componentIds,[factsId]);
    await mod({...context,operation:'monitor-ack',notice_id:factsId,state:'submitted',binding:{...context.binding,epoch:'旧绑定'}},execution);
    assert.equal(health.noticeState(room.id,c.id,factsId),'unknown');
    await mod({...context,operation:'monitor-ack',notice_id:factsId,state:'submitted'},execution);
    assert.equal(health.noticeState(room.id,c.id,factsId),'submitted');
    assert.deepEqual(await monitor('monitor'),[]);
    assert.equal(health.noticeState(room.id,c.id,'action'),'pending');
    assert.equal(store.rooms.deliveryFor(original.id,x.id)?.attempts,0);
    const other=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId:'other',
      body:'另一个正文',addressees:[{peerId:x.id,replyRequired:false}]},Date.now()-STALE_DELIVERY_AGE_MS-100).message;
    const otherId='stale-delivery:'+other.id;
    const [stale]=await monitor('monitor-prepare',{notice_id:otherId});
    assert.equal(stale?.id,otherId);assert.equal(stale?.wake,false);assert.match(stale!.message,/5 minutes ago/);
    assert.doesNotMatch(stale!.message,/另一个正文/);
    await mod({...context,operation:'monitor-ack',notice_id:otherId,state:'submitted'},execution);
    assert.equal(health.noticeState(room.id,c.id,otherId),'submitted');
    assert.equal(claude.delivered.length+codex.delivered.length,0);
  }finally{await server.close();}
});

test('旁观副本未确认或长期排队不触发 stale-delivery，点名、显式与隐式广播及 op 仍触发且与 isPassiveRoomCopy 一致',t=>{
  const store=ledger(t),c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),g=store.register(registration('agy','g'));
  const room=store.rooms.create([c.id,x.id,g.id]),cutoff=1000;
  const accept=(callId:string,addressees:{peerId:string;replyRequired:boolean}[],intent:RoomIntent='message',broadcast=false,createdAt=100)=>
    store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,senderId:c.id,callId,
      body:'测试 '+callId,addressees,intent,broadcast},createdAt).message;


  const msg=accept('addressed-x',[{peerId:x.id,replyRequired:false}],'message',false,100);
  const xCopy=store.rooms.deliveryFor(msg.id,x.id)!,gCopy=store.rooms.deliveryFor(msg.id,g.id)!;
  assert.equal(store.rooms.transition(xCopy,'contextObserved',{now:120})?.state,'contextObserved');
  assert.equal(store.rooms.claim(gCopy,'gen-1',0,120),true);
  assert.equal(store.rooms.transition(gCopy,'unknown',{now:130,error:'agy_midturn_unconfirmed'})?.state,'unknown');
  assert.equal(store.oldestOutgoing(c.id,cutoff),undefined,'仅剩旁观 unknown 副本时不得触发 stale-delivery');

  const health=new DeliveryHealth(store);
  health.reconcileStaleDelivery(room.id,c.id,'scope-1',store.oldestOutgoing(c.id,cutoff));
  assert.equal(health.noticeState(room.id,c.id,'stale-delivery:'+msg.id),undefined);


  const passiveClose=accept('passive-close',[],'close',true,110);
  assert.equal(store.oldestOutgoing(c.id,cutoff),undefined,'旁观关闭副本不触发 stale-delivery');
  for(const peerId of [x.id,g.id])store.rooms.transition(store.rooms.deliveryFor(passiveClose.id,peerId)!,'contextObserved',{now:140});


  const intents:RoomIntent[]=['message','progress','operator','close'];
  let seq=200;
  for(const intent of intents){
    for(const broadcast of [false,true]){
      for(const addressed of [false,true]){
        const callId=`matrix-${intent}-${Number(broadcast)}-${Number(addressed)}`;
        const m=accept(callId,addressed?[{peerId:g.id,replyRequired:false}]:[],intent,broadcast,seq++);

        store.rooms.transition(store.rooms.deliveryFor(m.id,x.id)!,'contextObserved',{now:seq});
        const copy=store.rooms.deliveryFor(m.id,g.id)!;
        const expectedPassive=isPassiveRoomCopy({message:m,delivery:copy});
        const found=store.oldestOutgoing(c.id,cutoff);
        assert.equal(found?.id,expectedPassive?undefined:m.id,`SQL 与 isPassiveRoomCopy 必须一致: ${callId}`);
        store.rooms.transition(copy,'contextObserved',{now:seq});
      }
    }
  }
});
