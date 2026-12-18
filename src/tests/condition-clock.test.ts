import assert from 'node:assert/strict';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {ConditionClock} from '../broker/health/condition-clock.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {MemberConditions,type StatusWork} from '../broker/health/member-conditions.js';
import type {TurnHealth} from '../broker/health/turn-health.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {AgyPluginSync} from '../install/agy-plugin-sync.js';
import {pendingBuildSince} from '../ipc/broker-upgrade.js';
import {atomicJson} from '../shared/files.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import {Store} from '../storage/store.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

const start=1_800_000_000_000;
const coordinator=(broker:unknown)=>(broker as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
const changes=(store:Store)=>(store as unknown as {db:DatabaseSync}).db.prepare('SELECT total_changes() AS n').get()!.n;
type Member={id?:string;member_id?:string;retryBudget?:{requestMaxRetries:number;warning?:string};health?:TurnHealth};
type Status={partner?:Member;members?:Member[];problems:{zh:string;quiet?:boolean;since?:number}[]};

for(const group of [false,true])test((group?'房间':'配对')+'只有生产巡检提交模型重试，原生进展及换代打断旧计时',async t=>{
  t.mock.timers.enable({apis:['Date'],now:start});
  const {broker,store,c,x,codex}=fixture(t),runtime=coordinator(broker);
  const endpoint={...store.endpoint(x.id)!,configHome:broker.home},address=endpoint.address;
  store.saveEndpoint(endpoint);
  if(group)broker.enableRooms();
  const room=group?store.rooms.create([c.id,x.id,store.register(registration('codex','y')).id]):undefined;
  const pair=room?undefined:store.pair(c.id,x.id);
  const patrol=()=>pair?runtime.refreshNoticeConditions(pair,'periodic_pump'):runtime.refreshRoomNotices();
  const binding=store.bindings.current(c.id);
  const actor={host:'claude' as const,sessionId:'c',memberId:c.id,callId:'clock',...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  const read=()=>broker.status(actor) as Status;
  const member=(value=read())=>value.partner??value.members!.find(row=>row.member_id===x.id)!;
  const retry=(value=read())=>value.problems.find(row=>row.zh.includes('503'));
  const emit=(method:string,extra:object={})=>codex.emit('native',{address,message:{method,params:{threadId:x.sessionId,turnId:'t',...extra}}});
  const logs=new DatabaseSync(path.join(broker.home,'logs_2.sqlite'));
  logs.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
  const append=()=>logs.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,?,?,?)')
    .run(x.sessionId,'codex_http_client::client',Math.floor(Date.now()/1000),Date.now()%1000*1000000,'pid:'+endpoint.pid+':instance',
      'turn{turn.id=t}:model_client.stream_responses_api{api.path="/responses"}: Request completed method=POST url=https://example.invalid/responses status=503 Service');
  try{
    store.setSetting('providerRetries:'+address,{requestMaxRetries:25,warning:'重试预算过高'});
    emit('turn/started',{turn:{id:'t'}});store.updatePeer(x.id,{state:'busy'});
    emit('error',{willRetry:true,message:'retry 1/2'});
    t.mock.timers.tick(60000);append();
    const before=changes(store),first=read();
    assert.equal(retry(first)?.quiet,true);
    assert.equal(retry(first)?.since,undefined,'不能沿用早一分钟的网络重连');
    assert.equal(member(first).health?.modelRequest?.since,undefined);
    assert.equal(member(first).retryBudget?.requestMaxRetries,25);
    assert.equal(member(first).retryBudget?.warning,undefined);
    assert.equal('conditionSince'in member(first),false);
    assert.deepEqual(read().problems,first.problems);
    await broker.dispatch('status',{actor,model_view:true});
    assert.equal(changes(store),before,'读取状态不能提交新的条件起点');
    patrol();
    const since=Date.now();
    t.mock.timers.tick(QUIET_MS-1);
    assert.equal(retry()?.quiet,true);assert.equal(member().retryBudget?.warning,undefined);
    t.mock.timers.tick(1);
    assert.equal(retry()?.since,since);assert.equal(retry()?.quiet,false);
    assert.equal(member().retryBudget?.warning,'重试预算过高');
    broker.health.forget(address);
    emit('error',{willRetry:true,message:'retry 2/2'});patrol();
    t.mock.timers.tick(5000);append();patrol();
    assert.equal(retry()?.since,since,'接班后先收到同轮重试，仍应沿用原起点');
    t.mock.timers.tick(1);
    emit('item/agentMessage/delta',{delta:'进展'});
    assert.equal(member().retryBudget?.warning,undefined);
    t.mock.timers.tick(5000);append();patrol();
    assert.equal(retry()?.since,Date.now());
    t.mock.timers.tick(QUIET_MS);
    store.saveEndpoint({...endpoint,runtimeId:'next'});store.saveEndpoint(endpoint);
    assert.equal(retry()?.since,undefined,'两次巡检之间往返换代也要清除旧起点');
    patrol();assert.equal(retry()?.since,Date.now());
    emit('turn/completed',{turn:{id:'t',status:'completed'}});
    assert.equal(member().retryBudget?.warning,undefined);
    if(room)store.rooms.leave(room.id,x.id);else store.unpair(pair!.id);
    assert.equal(store.rawSetting('conditionOnset:'+x.id),undefined);
  }finally{logs.close();}
});

test('发送权限、接收策略和成员开关在两次巡检间变更后独立重新计时',t=>{
  t.mock.timers.enable({apis:['Date'],now:start});
  const {broker,store,c,x}=fixture(t);
  store.updatePeer(c.id,{permission:'bypass'});store.updatePeer(x.id,{permission:'unknown'});
  store.pair(c.id,x.id);
  const read=()=>coordinator(broker).conditionSince(store.peer(c.id),undefined).sender;
  assert.equal(read(),start);
  t.mock.timers.tick(QUIET_MS);
  store.updatePeer(x.id,{permission:'prompting'});assert.equal(read(),undefined);
  store.updatePeer(x.id,{permission:'unknown'});assert.equal(read(),Date.now());
  t.mock.timers.tick(20);
  const endpoint=store.endpoint(c.id)!;
  store.saveEndpoint({...endpoint,nativeInbound:{permission:'bypass',policy:'accept',source:'policy',observedAt:Date.now()}});
  assert.equal(read(),undefined);
  store.saveEndpoint(endpoint);assert.equal(read(),Date.now());
  t.mock.timers.tick(20);
  store.updatePeer(x.id,{enabled:false});assert.equal(read(),undefined);
  store.updatePeer(x.id,{enabled:true});assert.equal(read(),Date.now());
});

test('房间发件人分别起算权限核验，先到期者可见，核验后不把起点传给其他成员',t=>{
  t.mock.timers.enable({apis:['Date'],now:start});
  const {broker,store,c,x}=fixture(t);broker.enableRooms();
  const y=store.register(registration('codex','y'));
  store.updatePeer(c.id,{permission:'bypass'});store.updatePeer(x.id,{permission:'unknown',name:'先到'});
  store.updatePeer(y.id,{permission:'prompting',name:'后来'});
  const group=store.rooms.create([c.id,x.id,y.id]);
  const sender=()=>((broker.status() as Status).problems as (Status['problems'][number]&{code:string})[]).filter(row=>row.code==='sender_unknown');
  t.mock.timers.tick(QUIET_MS-1);store.updatePeer(y.id,{permission:'unknown'});
  assert.equal(sender()[0]?.quiet,true);
  t.mock.timers.tick(1);
  assert.equal(sender().length,1);assert.equal(sender()[0]?.since,start);
  assert.match(sender()[0]!.zh,/先到.*待审核/);assert.equal(sender()[0]?.quiet,false);
  store.updatePeer(x.id,{permission:'prompting'});
  assert.equal(sender()[0]?.since,start+QUIET_MS-1);assert.equal(sender()[0]?.quiet,true);
  store.rooms.leave(group.id,y.id);assert.deepEqual(sender(),[]);
  store.rooms.join(group.id,y.id);assert.equal(sender()[0]?.since,Date.now());
});

test('Claude 不需要核对发件人权限时跳过名册，当前端点权限改变后照常起算和清除',t=>{
  t.mock.timers.enable({apis:['Date'],now:start});
  const {store,c,x}=fixture(t);
  store.updatePeer(x.id,{permission:'unknown'});
  store.rooms.create([c.id,x.id]);
  const conditions=new MemberConditions(store,()=>true),endpoint=store.endpoint(c.id)!;
  const members=t.mock.method(store,'cooperationMembers'),slot=`sender:${x.id}` as const;
  const check=()=>{
    const peer=store.peer(c.id);
    conditions.observe(peer);
    return conditions.view(peer)[slot];
  };
  assert.equal(check(),undefined);assert.equal(members.mock.callCount(),0);
  const nativeInbound={policy:'default' as const,permission:'bypass' as const,observedAt:start};
  store.saveEndpoint({...endpoint,nativeInbound});
  assert.equal(check(),start);
  store.saveEndpoint({...endpoint,nativeInbound,nativePermission:{permission:'prompting',observedAt:start}});
  const previous=members.mock.callCount();
  assert.equal(check(),undefined);assert.equal(members.mock.callCount(),previous);
});

test('空闲巡检不写入，墙钟回拨后交接仅继承已确认的下界，同轮工具缺证时起点仍保留',t=>{
  const file=path.join(temporary(t),'clock.db');
  let store=new Store(file),wall=start,mono=0;
  const x=store.register(registration('codex','x'));
  store.pair(store.register(registration('claude','c')).id,x.id);
  const open=()=>new MemberConditions(store,()=>true,new ConditionClock(store,()=>wall,()=>mono));
  let source=open();
  const health:TurnHealth={state:'waitingTool',turnId:'t',tools:['a'],lastProgressAt:start,lastEventAt:start};
  try{
    source.observe(x,health);
    const before=changes(store);
    for(let i=0;i<5;i++){
      mono+=5001;wall+=5000;source.clock.sample();source.observe(x,health);
    }
    assert.equal(changes(store),before);
    wall-=60000;mono+=1000;source.clock.sample();mono+=1000;source.clock.sample();source.clock.save();
    const floor=source.clock.read().now;
    store.close();store=new Store(file);mono=1;
    source=open();source.restore();
    assert.equal(source.clock.read().now,floor);
    const blank={...health,state:'running' as const,lastProgressAt:wall,tools:[]};
    source.observe(x,blank,true);assert.equal(source.view(x,blank,true).tool,undefined);
    source.observe(x,health,true);assert.equal(source.view(x,health,true).tool,start);
    source.observe(x,{...health,tools:['b']},true);assert.equal(source.view(x,{...health,tools:['b']},true).tool,floor);
  }finally{store.close();}
});

test('退出和离线工作从首次确认需要唤醒起算，清空、重新来信和退出换代不复用计时',t=>{
  t.mock.timers.enable({apis:['Date'],now:start});
  const {broker,store,c,x}=fixture(t);
  broker.adapters.agy=new AgyAdapter(broker.home,{},async()=>{throw Error('测试不启动宿主');});
  broker.installRoomSupport();
  const room=store.rooms.create([c.id,x.id,store.register(registration('codex','y')).id]);
  const peer=store.updatePeer(c.id,{owner:'nxbridge',state:'offline'});store.deactivate(c.id);
  const source=coordinator(broker).conditions;
  const pending=()=>source.viewWork(peer,{wake_pending:true}).offline;
  const send=(callId:string)=>store.rooms.accept({roomId:room.id,senderId:x.id,expectedRevision:room.revision,
    body:'待办',callId,addressees:[{peerId:c.id,replyRequired:false}]}).deliveries.find(row=>row.peerId===c.id)!;
  t.mock.timers.tick(QUIET_MS);assert.equal(pending(),undefined);
  const copy=send('first');assert.equal(pending(),Date.now());
  t.mock.timers.tick(QUIET_MS);store.rooms.transition(copy,'contextObserved');assert.equal(pending(),undefined);
  send('again');assert.equal(pending(),Date.now());
  const work:StatusWork={carrier_exit:{at:start,work:true,pending:0}};
  source.observeWork(c.id,()=>work);assert.equal(source.viewWork(peer,work).exit,Date.now());
  t.mock.timers.tick(100);work.carrier_exit!.at=Date.now();
  assert.equal(source.viewWork(peer,work).exit,undefined);
  source.observeWork(c.id,()=>work);assert.equal(source.viewWork(peer,work).exit,Date.now());
  store.rooms.leave(room.id,c.id);assert.equal(store.rawSetting('conditionWork:'+c.id),undefined);
});

test('同一安装目标保留起点，插件忙碌检查后重新核对同构建的后继待办',async t=>{
  t.mock.timers.enable({apis:['Date'],now:start});
  const home=temporary(t),file=path.join(home,'setup-state.json'),buildId='target';
  const initial={buildId,createdAt:start};
  t.mock.timers.tick(QUIET_MS);
  assert.equal(pendingBuildSince(buildId,initial),start);
  assert.equal(pendingBuildSince('next',initial),Date.now());
  const set=(since:number)=>atomicJson(file,{agyDirectory:home,agyInstalled:true,agySync:{buildId,since,installed:true}});
  set(start);
  const service=new AgyPluginSync(home,buildId,DEFAULT_CONFIG,undefined,async()=>{set(Date.now());return true;});
  assert.equal(service.since,start);await service.poll();assert.equal(service.since,Date.now());
});
