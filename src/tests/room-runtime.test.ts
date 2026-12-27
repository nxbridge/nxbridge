import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {RoomRuntime,type RoomRuntimePorts} from '../broker/rooms/runtime.js';
import {identityHold,type CodexIdentities} from '../broker/lifecycle/codex-identity.js';
import {roomInboxReceipt} from '../broker/rooms/presentation.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {RoomPassiveWake,roomWakeWork} from '../broker/rooms/wake-policy.js';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {CodexAdapter,codexContextReceipts,type ConfirmCodexTailTurn} from '../hosts/codex/adapter.js';
import {CodexDirectDelivery} from '../hosts/codex/codex-direct.js';
import {CODEX_WAKE_RETRY_MS} from '../hosts/codex/codex-wake.js';
import {ROLLOUT_SCAN_BYTES} from '../hosts/codex/codex-rollout.js';
import {codexToolOutputReceipts,readCodexHistory,type HistoryReceipt} from '../hosts/codex/codex-history.js';
import type {CodexFunctionOutput,DeliveryMessage} from '../hosts/host-contract.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {DeliveryError} from '../shared/errors.js';
import {codexRoomHookIdentities} from '../shared/codex-room-hook-frame.js';
import {RpcClient} from '../ipc/rpc.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import type {Endpoint,Peer} from '../types.js';

function deferred<T>(){
  let resolve!:(value:T)=>void;
  return{promise:new Promise<T>(done=>{resolve=done;}),resolve};
}

async function settle(runtime:RoomRuntime){
  const until=performance.now()+5000;
  while(!runtime.handoffReady()){
    if(performance.now()>=until)assert.fail('房间原生任务未收尾');
    await delay(5);
  }
}

function setup(t:TestContext,options:Partial<RoomRuntimePorts>={}){
  const f=fixture(t),y=f.store.register(registration('codex','y',{state:'ready'}));
  for(const peer of [f.x,f.c,y])f.store.updatePeer(peer.id,{state:'ready'});
  const room=f.store.rooms.create([f.c.id,f.x.id,y.id]),wires:{peerId:string;callId:string;output:CodexFunctionOutput}[]=[],receipts:HistoryReceipt[]=[];
  let continuations=0;
  const transport:ReturnType<RoomRuntimePorts['codexTransport']>={
    injectionState:async peer=>({thread:{id:peer.sessionId!,cwd:peer.cwd,status:{type:peer.state==='busy'?'active':'idle'},turns:[]},
      history:{status:'supported',complete:true,receipts:[...receipts],calls:receipts.map(item=>item.callId)}}),
    inject:async(peer,_endpoint,callId,output,authorize)=>{
      output=authorize?.()??output;
      wires.push({peerId:peer.id,callId,output});
      for(const receipt of codexToolOutputReceipts(output))
        receipts.push({...receipt,callId,turnId:'active-native-turn',itemId:callId});
    },
    continueInjected:async(_peer,_endpoint,_cause,authorize)=>{authorize?.();return 'injection-turn-'+(++continuations);},
  };
  const createRuntime=()=>new RoomRuntime(f.store,f.claude,{allowed:()=>true,recover:async()=>{},body:message=>message.body,
    codexDirectCapable:()=>true,codexTransport:()=>transport,wakeCodex:async()=>false,wake:()=>{},...options});
  const runtime=createRuntime();
  const send=(sender:Peer,callId:string,to:Peer=f.x,replyRequired=false)=>{
    const current=f.store.rooms.room(room.id)!;
    return f.store.rooms.accept({roomId:room.id,senderId:sender.id,expectedRevision:current.revision,callId,body:'原文 '+callId,
      addressees:[{peerId:to.id,replyRequired}]}).message;
  };
  return{...f,y,room,runtime,createRuntime,send,wires,receipts,transport,continuations:()=>continuations,
    endpoint:(id:string)=>f.store.endpoint(id)!,
    delivery:(id:string,peer=f.x)=>f.store.rooms.deliveryFor(id,peer.id)!};
}

const loopbackAddress='ws://127.0.0.1:12345';

function recordLoopback(f:ReturnType<typeof setup>,authenticatedLoopback:boolean){
  const home=f.broker.home;
  saveManagedRuntime(home,{id:randomUUID(),peerId:f.x.id,owner:managedMarker(home),kind:'owned',state:'ready',
    endpoint:loopbackAddress,createdAt:Date.now(),authenticatedLoopback});
}

function brokerRuntime(f:ReturnType<typeof setup>):RoomRuntime{
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  f.broker.installRoomSupport();
  return (f.broker as unknown as {roomServices:RoomServices}).roomServices.runtime;
}

test('房间健康空闲不重复握手，实际注入失败立即阻挡，旧握手不能放行原文或合成轮次',async t=>{
  const f=setup(t),id=f.x.id,endpoint={...f.endpoint(id),address:loopbackAddress};
  f.store.saveEndpoint(endpoint);recordLoopback(f,true);
  const runtime=brokerRuntime(f),peer=f.store.peer(id);
  const broker=f.broker as unknown as {checkCodexIdentities():Promise<void>;identities:CodexIdentities};
  await broker.checkCodexIdentities();await broker.checkCodexIdentities();
  assert.equal(f.codex.connected.filter(address=>address===endpoint.address).length,1);
  const prior=broker.identities.begin(peer,endpoint)!;
  const oldOrigin=deferred<void>();
  t.mock.method(f.broker.turnEnds,'origin',async()=>{await oldOrigin.promise;return undefined;});
  const origin=f.broker.adapters.codex.turnOrigin!(peer,'children');
  const message=f.send(f.c,'identity-injection');
  const fail=new DeliveryError('codex_identity_conflict','旧连接身份');
  let rejected=true;
  Object.assign(f.codex,{...f.transport,inject:async(...args:Parameters<typeof f.transport.inject>)=>{
    if(rejected)throw fail;
    return f.transport.inject(...args);
  }});
  runtime.poll({only:id});await settle(runtime);
  broker.identities.verified(prior);
  assert.equal(identityHold(f.store,peer)?.code,fail.code);
  oldOrigin.resolve();await assert.rejects(origin,{code:'wake_unavailable'});
  assert.equal(f.store.setting('roomDeliveryStatus:'+id),undefined);
  assert.equal(f.delivery(message.id).state,'accepted');
  rejected=false;
  runtime.poll({only:id});await settle(runtime);
  assert.equal(f.wires.length,0);
  await broker.checkCodexIdentities();
  assert.equal(identityHold(f.store,peer),undefined);
  runtime.poll({only:id});await settle(runtime);
  assert.equal(f.wires.length,1);assert.equal(f.delivery(message.id).state,'contextObserved');
});

test('房间用户窗口断线后只读重连，原代次重连成功后忽略断线前的错误',async t=>{
  const f=setup(t),id=f.x.id,endpoint={...f.endpoint(id),address:'unix://user-observer'};
  f.store.saveEndpoint(endpoint);
  const peer=f.store.updatePeer(id,{owner:'user'}),member=lifecycle(f.broker);
  const broker=f.broker as unknown as {checkCodexIdentities():Promise<void>;identities:CodexIdentities};
  const conflict=new DeliveryError('codex_identity_conflict','原连接身份异常');
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  await broker.checkCodexIdentities();
  const old=broker.identities.watch(peer,endpoint)!;
  f.codex.emit('disconnected',endpoint.address);
  assert.equal(f.store.endpoint(id),undefined);
  let reads=0;
  f.codex.connect=async address=>{
    assert.equal(address,endpoint.address);
    if(++reads===1)throw conflict;
    return{request:async()=>({})};
  };
  const reconnect=()=>member.recover(f.store.peer(id));
  assert.equal(await reconnect(),false);assert.equal(identityHold(f.store,peer)?.code,conflict.code);
  assert.equal(await reconnect(),false);assert.equal(reads,1);
  t.mock.timers.tick(30001);
  assert.equal(await reconnect(),true);
  assert.equal(f.store.endpoint(id)?.active,true);
  old(conflict);
  assert.equal(identityHold(f.store,peer),undefined);
  await broker.checkCodexIdentities();
  assert.equal(reads,2);
  assert.deepEqual(f.codex.attached,[]);assert.deepEqual(f.codex.woken,[]);
});

test('房间原生注入尚在进行时身份巡检不能迁移后台',async t=>{
  const f=setup(t),id=f.x.id,runtime=brokerRuntime(f),started=deferred<void>(),finish=deferred<void>();
  const endpoint={...f.endpoint(id),address:'unix://room-inject'};
  f.store.saveEndpoint(endpoint);
  const peer=f.store.updatePeer(id,{owner:'nxbridge'});
  saveManagedRuntime(f.broker.home,{id:randomUUID(),owner:managedMarker(f.broker.home),peerId:id,kind:'owned',state:'ready',
    sessionId:peer.sessionId!,endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:Date.now()});
  let restarts=0;
  Object.assign(f.codex,{...f.transport,inject:async()=>{started.resolve();await finish.promise;},
    restart:async()=>{restarts++;},connect:async(address:string)=>{
      if(address===endpoint.address)throw new DeliveryError('codex_identity_conflict','旧连接身份');
      return{request:async()=>({})};
    }});
  f.send(f.c,'in-flight');
  runtime.poll({only:id});
  try{
    await started.promise;
    await (f.broker as unknown as {checkCodexIdentities():Promise<void>}).checkCodexIdentities();
    assert.match(identityHold(f.store,peer)!.message,/还有消息没确认是否送到/);
    assert.equal(restarts,0);
  }finally{finish.resolve();await settle(runtime);}
});

for(const change of ['rejoin','replace','ambiguous'] as const)test('房间投递迟到的身份失败不能污染当前路由 '+change,async t=>{
  const f=setup(t),runtime=brokerRuntime(f),id=f.x.id,endpoint=f.endpoint(id),started=deferred<void>(),finish=deferred<void>();
  f.send(f.c,'old-request');
  f.codex.injectionState=async()=>{started.resolve();await finish.promise;throw new DeliveryError(change==='ambiguous'?'attach_failed':'codex_identity_changed','旧连接');};
  runtime.poll({only:id});await started.promise;
  if(change==='rejoin'){
    f.store.rooms.leave(f.room.id,id);f.store.rooms.join(f.room.id,id);
  }else f.store.saveEndpoint({...endpoint,epoch:change==='ambiguous'?'second':endpoint.epoch,procStart:'next'});
  finish.resolve();await settle(runtime);
  if(change==='ambiguous'){runtime.poll({only:id});await settle(runtime);}
  assert.equal(f.store.setting('roomDeliveryStatus:'+id),undefined);
  assert.equal(f.store.setting('codexIdentity:'+id),undefined);
});

test('房间历史核验只延后对应成员，完成时只补查仍在原房间的成员',async t=>{
  const f=setup(t),runtime=brokerRuntime(f),slow=deferred<void>(),started=deferred<void>();
  const broker=f.broker as unknown as {observeCodexHistory(peer:Peer):Promise<void>};
  t.mock.method(broker,'observeCodexHistory',async(peer:Peer)=>{
    if(peer.id===f.x.id){started.resolve();await slow.promise;}
  });
  const checked:string[]=[];
  t.mock.method(f.broker,'reconcile',async()=>true);
  t.mock.method(runtime,'reconcile',async(peer:Peer)=>{checked.push(peer.id);return true;});
  const pumping=f.broker.pump();
  try{
    await started.promise;await delay(0);
    assert.ok(checked.includes(f.y.id));
    assert.ok(!checked.includes(f.x.id));
  }finally{slow.resolve();await pumping;}
  assert.equal(checked.filter(id=>id===f.x.id).length,1);
  assert.equal(checked.filter(id=>id===f.y.id).length,1);
});

test('房间 Codex 沿用生命周期投递保护，冲突解除后原文只投递一次',async t=>{
  const f=setup(t);
  f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  f.store.saveEndpoint({...f.endpoint(f.x.id),address:loopbackAddress});recordLoopback(f,true);
  Object.assign(f.codex,f.transport);
  const runtime=brokerRuntime(f),message=f.send(f.c,'held-session'),read=f.send(f.c,'already-read');
  f.store.setSetting('managedSessionConflict:'+f.x.id,{sessionId:f.x.sessionId});
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.x.id),'session_conflict');
  const conflict=lifecycle(f.broker).recoveryStatus(f.store.peer(f.x.id));
  assert.match(conflict?.user_step??'',/如果不想继续等待/);
  assert.ok(conflict?.user_step?.includes(`nxbridge room leave --room ${f.room.id} --member ${f.x.id}`));
  assert.doesNotMatch(conflict?.user_step??'',/nxbridge pair/);
  runtime.poll();await settle(runtime);
  assert.equal(f.wires.length,0);assert.equal(f.delivery(message.id).attempts,0);
  assert.equal(f.delivery(message.id).state,'accepted');
  await f.broker.dispatch('messages.read',{actor:{host:'codex',sessionId:f.x.sessionId!,callId:'read-during-hold'},message_ids:[read.id]});
  f.store.setSetting('managedSessionConflict:'+f.x.id,null);
  runtime.nativeReady(f.store.peer(f.x.id),f.endpoint(f.x.id));runtime.poll();await settle(runtime);
  assert.equal(f.wires.length,1);assert.equal(f.delivery(message.id).attempts,1);
  assert.equal(f.delivery(read.id).attempts,0);assert.equal(f.delivery(read.id).state,'contextObserved');
  assert.doesNotMatch(JSON.stringify(f.wires),/already-read/);
  assert.equal(f.delivery(message.id).state,'contextObserved');
});

function heldCodexNotice(t:TestContext,f:ReturnType<typeof setup>,kind:'room:delivery_terminal'|'room:question_result'){
  const runtime=brokerRuntime(f),{broker,room,x,codex}=f,threadId=x.sessionId!;
  const adapter=new CodexAdapter(broker.config,broker.home);
  t.after(()=>adapter.close());
  for(const event of ['native','turnStarted'])adapter.on(event,(...args)=>codex.emit(event,...args));
  const health=broker.deliveryHealth,id='codex-retry',scope=broker['roomNoticeScope'](x);
  health.enqueue(room.id,x.id,{id,scope,kind,message:'待重试的提醒',
    state:'pending',tier:3,wake:false,consumesNoticeCredit:false});
  for(let i=0;i<2;i++){
    const offer=health.prepare(room.id,x.id,id,scope)!;
    health.acknowledge(room.id,x.id,id,'pending',undefined,offer.attemptId);
  }
  const assertHeld=()=>assert.equal(health.retryHold(room.id,x.id,id),'notice_retry_held');
  assertHeld();
  return{adapter,threadId,assertHeld,assertPickup(){
    const pickup=runtime.received({host:'codex',sessionId:threadId,callId:'pickup'},f.store.peer(x.id));
    assert.ok('room_receipt'in pickup&&pickup.notices?.some(n=>n.notice_id===id&&n.message.includes('待重试的提醒')));
  }};
}

test('房间 Codex 同秒开新轮时忽略旧轮开始事件的重放，当前轮完成后才恢复通知取件',t=>{
  const f=setup(t),sender=f.endpoint(f.x.id),{address}=sender;
  const {adapter,threadId,assertHeld,assertPickup}=heldCodexNotice(t,f,'room:delivery_terminal');
  const startedAt=Math.floor(Date.now()/1000);
  const notify=(turnId:string,status:'inProgress'|'completed',at=startedAt)=>{
    const method=status==='inProgress'?'turn/started':'turn/completed';
    adapter['notify'](address,{method,params:{threadId,turn:{id:turnId,status,startedAt:at}}},undefined,sender);
  };
  notify('old','inProgress');notify('new','inProgress');notify('old','inProgress');
  notify('late','inProgress',startedAt-1);
  assert.equal(adapter['nativeStates'].get(address+'|'+threadId)?.turnId,'new');
  notify('old','completed');
  assertHeld();
  notify('new','completed');
  assertPickup();
});

test('房间 Codex 开轮后首次由 MCP 补齐进程身份，同一订阅收到本轮完成才恢复通知取件',async t=>{
  const f=setup(t),{broker,codex,store,x}=f;
  store.saveEndpoint({...f.endpoint(x.id),pid:null,procStart:null});
  const {adapter,threadId,assertHeld,assertPickup}=heldCodexNotice(t,f,'room:question_result');
  const endpoint=f.endpoint(x.id),{address}=endpoint;
  Object.assign(codex,{observeUserEndpoint:adapter.observeUserEndpoint.bind(adapter),
    deliveryTurnSubscription:adapter.deliveryTurnSubscription.bind(adapter)});
  const rpc=new RpcClient(({method,id})=>{
    assert.ok(method==='thread/resume'||method==='thread/read',method);
    const thread={id:threadId,cwd:x.cwd,status:{type:method==='thread/resume'?'idle':'active'}};
    queueMicrotask(()=>rpc.receive({id,result:{thread}}));
  },()=>{},address);
  adapter['installPool'](address,rpc);
  await adapter.attach(store.peer(x.id),endpoint);
  const subscription=adapter.deliveryTurnSubscription(x,endpoint);
  assert.ok(subscription);
  const turn={id:'learn-pid',startedAt:Math.floor(Date.now()/1000)};
  rpc.receive({method:'turn/started',params:{threadId,turn:{...turn,status:'inProgress'}}});
  assert.equal(broker.health.deliveryTurn(address,threadId,subscription)?.kind,'working');
  const native={pid:4101,procStart:'native'};
  await broker.dispatch('mcp.register',registration('codex',threadId,{cwd:x.cwd,endpoint:{
    mode:'embedded',processKind:'app-server',address:'',epoch:'embedded:'+threadId,configHome:broker.home,...native}}));
  assert.deepEqual(f.endpoint(x.id).native,native);
  assertHeld();
  rpc.receive({method:'turn/completed',params:{threadId,turn:{...turn,status:'completed'}}});
  assert.equal(broker.health.deliveryTurn(address,threadId,subscription)?.kind,'completed');
  assertPickup();
});

test('房间 Codex 用户窗口漏收开轮时仍可主动取件，空闲后补齐终态才自动领取新原文',async t=>{
  const f=setup(t),runtime=brokerRuntime(f),{broker,codex,x}=f;
  const endpoint=f.endpoint(x.id),{address}=endpoint,threadId=x.sessionId!,peer=()=>f.store.peer(x.id);
  const turns=[{id:'previous',status:'completed'}];
  broker.health.read(address,{id:threadId,status:{type:'idle'},turns:[...turns]});
  const injectionState:CodexAdapter['injectionState']=async(member,route,options)=>{
    const state=await f.transport.injectionState(member,route);
    return options?.observeTurn?{...state,thread:{...state.thread,turns:[...turns]},confirmTurn:()=>true}:state;
  };
  Object.assign(codex,{...f.transport,injectionState});

  const status=(type:'active'|'idle')=>{
    codex.emit('native',{address,sender:endpoint,message:{method:'thread/status/changed',params:{threadId,status:{type}}}});
    codex.emit('state',threadId,type==='active'?'busy':'ready',address,endpoint);
  };
  status('active');
  assert.equal(peer().state,'busy');
  const first=f.send(f.c,'manual');
  assert.equal(runtime.acceptsWake(peer()),false);
  const pickup=runtime.received({host:'codex',sessionId:threadId,callId:'pickup'},peer());
  assert.equal(f.delivery(first.id).state,'sending');

  for(const receipt of codexToolOutputReceipts(pickup))
    f.receipts.push({...receipt,callId:'pickup',turnId:'missed',itemId:'pickup-output'});

  const queued=f.send(f.c,'after-pickup');
  status('idle');await Promise.all(broker['codexObservationChecks'].values());
  assert.equal(peer().state,'ready');
  assert.equal(f.delivery(first.id).state,'contextObserved');
  assert.equal(broker['codexInput'].status(peer())?.kind,'observation');
  runtime.poll({only:x.id});await settle(runtime);
  assert.equal(f.delivery(queued.id).state,'accepted');
  assert.equal(f.delivery(queued.id).attempts,0);
  assert.equal(f.wires.length,0);assert.equal(f.continuations(),0);

  turns.push({id:'missed',status:'completed'});
  status('idle');await Promise.all(broker['codexObservationChecks'].values());
  assert.equal(broker.health.get(address,threadId)?.turnId,'missed');
  runtime.poll({only:x.id});await settle(runtime);
  assert.equal(f.wires.length,1);
  assert.deepEqual(f.receipts.map(receipt=>receipt.messageId),[first.id,queued.id]);
  assert.equal(f.delivery(queued.id).state,'contextObserved');
  assert.equal(f.delivery(queued.id).attempts,1);
  assert.equal(f.continuations(),1);
});

test('Claude 可证周额度暂停保留新原文与旧回执，到期前也接受同会话真实成功',async t=>{
  const f=setup(t),runtime=brokerRuntime(f),now=Date.now();
  const earlier=f.send(f.x,'previous-attempt',f.c);
  f.store.rooms.transition(f.delivery(earlier.id,f.c),'unknown');
  const transcript=path.join(f.broker.home,'claude-quota.jsonl'),reset=Math.floor((now+7*86400000)/1000);
  writeFileSync(transcript,JSON.stringify({type:'assistant',isApiErrorMessage:true,error:'rate_limit',apiErrorStatus:429,
    quotaLimits:{status:'rejected',rateLimitType:'seven_day',resetsAt:reset},sessionId:f.c.sessionId,timestamp:new Date(now).toISOString()})+'\n','utf8');
  const parked={turnId:'quota-turn',state:'failed' as const,completion:'failed',source:'native-mod' as const,
    tools:[],lastProgressAt:now,lastEventAt:now,providerFailureKind:'rate_limit' as const};
  const route={...f.endpoint(f.c.id),nativeSession:{transcriptPath:transcript},nativeHealth:parked};
  f.store.saveEndpoint(route);
  await f.broker.pump();
  while(f.broker.providerPauses.pending)await delay(5);
  const hold=f.broker.providerPauses.project(f.c);
  assert.equal(hold?.resetsAt,reset*1000);
  assert.equal(hold?.windowLabel,'weekly');
  const accepted=f.send(f.x,'after-quota',f.c);
  runtime.poll();await settle(runtime);
  assert.equal(f.delivery(accepted.id,f.c).state,'accepted');
  assert.equal(f.delivery(accepted.id,f.c).attempts,0);
  assert.equal(f.broker.providerPauses.project(f.c)?.heldCount,1);
  await f.broker.pump();
  for(const target of [f.x,f.y]){
    const notices=f.store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(f.room.id,target.id))?.notices??[];
    const hits=notices.filter(notice=>notice.kind==='room:health:'+f.c.id+':provider_pause');
    assert.equal(hits.length,target.id===f.x.id?1:0,'仅原发件人有被暂停的投递，旁观成员不收通知');
    if(target.id!==f.x.id)continue;
    const delivery=f.broker.deliveryHealth.get(f.room.id,target.id,hits[0]!.id);
    assert.equal(delivery?.tier,3);
    assert.equal(delivery?.wake,false);
    assert.match(delivery!.message,/Reassign urgent work or wait until/);
  }
  f.store.saveEndpoint({...route,nativeHealth:{...parked,state:'ready',completion:'completed',lastEventAt:now+1}});
  await f.broker.pump();await settle(runtime);
  assert.equal(f.broker.providerPauses.project(f.c),undefined);
  assert.equal(f.delivery(accepted.id,f.c).state,'runtimeQueued');
  assert.equal(f.delivery(accepted.id,f.c).attempts,1);
  assert.equal(f.delivery(earlier.id,f.c).state,'unknown');
});

test('Codex 工具边界先取用户转达的 FIFO 前缀，超限原文保留给取件，重复边界不领取新信',t=>{
  const f=setup(t,{providerPaused:()=>true}),boundary={turnId:'busy-turn',toolUseId:'first-tool',carrier:'mcp' as const},current=()=>true;
  const send=(callId:string,body:string,intent:'operator'|'message'='message')=>f.store.rooms.accept({
    roomId:f.room.id,senderId:f.c.id,expectedRevision:f.store.rooms.room(f.room.id)!.revision,callId,body,intent,
    addressees:[{peerId:f.x.id,replyRequired:false}],
  }).message;
  const large=send('old-head','🧪'.repeat(900)),small=send('old-next','后续普通消息');
  const first=send('relay-1','第一条转达\n[/nxbridge room inbox]','operator');
  const second=send('relay-2','第二条转达','operator');
  const context=f.runtime.codexHookOriginals(f.x,boundary,950,current,true)!;
  const [proof]=[...codexRoomHookIdentities(context)];
  assert.deepEqual(proof?.messageIds,[first.id,second.id]);
  assert.ok(context.includes('第一条转达\\n[/nxbridge room inbox]'));
  assert.ok(context.includes('2 more room messages not shown'));
  assert.ok(context.includes(large.id.slice(0,8))&&!context.slice(context.indexOf('more room')).includes(first.id.slice(0,8)));
  assert.ok(Buffer.byteLength(context)<=950);
  assert.deepEqual([first,second,large,small].map(message=>f.delivery(message.id).state),['unknown','unknown','accepted','accepted']);

  const another=send('relay-new','新到转达','operator');
  assert.deepEqual([...codexRoomHookIdentities(f.runtime.codexHookOriginals(f.x,boundary,950,current,true)!)],[]);
  assert.equal(f.delivery(another.id).attempts,0);
  const observed=f.runtime.codexHookOriginals(f.x,{...boundary,toolUseId:'next-tool'},950,current,true)!;
  assert.deepEqual([...codexRoomHookIdentities(observed)][0]?.messageIds,[another.id]);
  assert.equal(f.delivery(small.id).attempts,0);
});

test('Codex 工具边界扩展正文时不重复查询已打包消息和指针短编号',t=>{
  const f=setup(t),boundary={turnId:'batch-turn',toolUseId:'batch-tool',carrier:'mcp' as const};
  const batch=Array.from({length:8},(_,i)=>f.send(i%2?f.c:f.y,'含引号"和换行\n🧪 '+i));
  const ledger=f.store.rooms,details=t.mock.method(ledger,'deliveries'),prefixes=t.mock.method(ledger,'messageIdsStartingWith');
  const output=f.runtime.codexHookOriginals(f.x,boundary,8192,()=>true,true)!;
  assert.deepEqual([...codexRoomHookIdentities(output)][0]?.messageIds,batch.map(m=>m.id));
  assert.deepEqual(details.mock.calls.map(c=>c.arguments[0]),batch.map(m=>m.id));
  const unique=prefixes.mock.calls.filter(c=>c.result?.length===1);
  assert.equal(unique.length,batch.length-1,'第一件不出现在尾部指针中，其余每件只查到唯一前缀一次');
});

test('空工具边界跨接班及同轮端点轮换保留领取幂等，路由失效时不会写入账本',async t=>{
  const f=setup(t),boundary={turnId:'busy-turn',toolUseId:'empty-tool',carrier:'mcp' as const};
  assert.equal(f.runtime.codexHookOriginals(f.x,boundary,2500,()=>true,true),undefined);
  const msg=f.send(f.c,'later');
  const endpoint=f.endpoint(f.x.id);
  f.store.deactivate(f.x.id,endpoint.epoch);
  f.store.saveEndpoint({...endpoint,mode:'embedded',epoch:'new-shared-binding',address:'',daemon:{address:'unix://shared'}});
  await f.runtime.stop();
  const runtime=f.createRuntime();
  const retry=runtime.codexHookOriginals(f.x,boundary,2500,()=>true,true)!;
  assert.ok(retry.includes('1 more room messages not shown'));
  assert.equal(f.delivery(msg.id).attempts,0);
  const next={...boundary,toolUseId:'next-tool'};
  let checked=0;
  assert.equal(runtime.codexHookOriginals(f.x,next,2500,()=>++checked===1,true),undefined);
  assert.equal(f.delivery(msg.id).attempts,0);
  assert.deepEqual([...codexRoomHookIdentities(runtime.codexHookOriginals(f.x,next,2500,()=>true,true)!)][0]?.messageIds,[msg.id]);
});

test('缺少原生采样证据时只给取件提示，保留此前未知投递与当前未领取消息',t=>{
  const f=setup(t),boundary={turnId:'old-turn',toolUseId:'old-tool',carrier:'mcp' as const};
  const old=f.send(f.c,'旧批次的原文');
  assert.ok(f.runtime.codexHookOriginals(f.x,boundary,2500,()=>true,true));
  const fresh=f.send(f.c,'未领取的原文'),key='roomBatchHookBoundary:'+f.x.id,before=f.store.setting(key);
  const pointer=f.runtime.codexHookOriginals(f.x,{...boundary,turnId:'new-turn',toolUseId:'new-tool'},2500,()=>true);
  assert.ok(pointer);assert.match(pointer,/call claude\.receive_messages/);
  f.store.saveEndpoint({...f.endpoint(f.y.id),mcpNamespace:'nxbridge'});
  const other=f.runtime.codexHookOriginals(f.y,boundary,2500,()=>true);
  assert.match(other??'',/call nxbridge\.receive_messages/,'同一房间的另一窗口使用独立命名空间');
  assert.deepEqual([...codexRoomHookIdentities(pointer)],[]);
  assert.doesNotMatch(pointer,/旧批次的原文|未领取的原文/);
  assert.equal(f.delivery(old.id).state,'unknown');assert.equal(f.delivery(old.id).attempts,1);
  assert.equal(f.delivery(fresh.id).state,'accepted');assert.equal(f.delivery(fresh.id).attempts,0);
  assert.deepEqual(f.store.setting(key),before);
});

for(const route of ['app-server','embedded','closed-embedded','broken-app-server','old-hook','aborted-hook'] as const)test('Codex hook 整帧补证不依赖投递路由与连接：'+route,async t=>{
  let file:string|undefined;
  const f=setup(t,{codexTranscript:()=>file}),turnId='root-native-turn',originals=[f.send(f.c,'first'),f.send(f.y,'second')];
  const context=f.runtime.codexHookOriginals(f.x,{turnId,toolUseId:'tool',carrier:'mcp'},2500,()=>true,true)!;
  const [frame]=[...codexRoomHookIdentities(context)];
  assert.ok(frame);
  const receipt={messageId:frame.token.anchor,roomReceipt:frame.token,turnId,itemId:'native-item'};
  const proof={sessionId:f.x.sessionId!,durable:true,wholeBatch:true,messageIds:frame.messageIds,
    hookFrame:{...frame,carrier:'mcp' as const}};
  assert.equal(f.runtime.observed(f.x,receipt,{...proof,hookFrame:undefined}),false);
  assert.equal(f.runtime.observed(f.x,{...receipt,turnId:'other-turn'},proof),false);
  assert.equal(f.runtime.observed(f.x,{...receipt,roomReceipt:{...frame.token,id:randomUUID()}},proof),false);
  assert.equal(f.runtime.observed(f.y,receipt,proof),false);
  assert.equal(f.runtime.observed(f.x,receipt,{...proof,messageIds:frame.messageIds.toReversed()}),false);
  assert.equal(f.runtime.observed(f.x,receipt,{...proof,hookFrame:{...proof.hookFrame,fingerprint:'改写原文'}}),false);
  const endpoint=f.endpoint(f.x.id);
  f.store.deactivate(f.x.id,endpoint.epoch);
  f.store.saveEndpoint({...endpoint,epoch:'next-process'});
  file=path.join(f.broker.home,'room-hook.jsonl');
  const timestamp=new Date().toISOString(),metadata={turn_id:turnId};
  const rows=[
    {type:'session_meta',payload:{id:f.x.sessionId}},
    {type:'event_msg',timestamp,payload:{type:'task_started',turn_id:turnId}},
    {type:'response_item',timestamp,payload:{type:'message',role:'developer',id:'hook-item',content:[{type:'input_text',text:context}],
      internal_chat_message_metadata_passthrough:{...metadata,content_item_kinds:['hooks.additional_context'],
        content_item_metadata:[{provenance:{type:'tool'}}]}},metadata:{history_sequence:8}},
    {type:'response_item',timestamp,payload:{type:'reasoning',internal_chat_message_metadata_passthrough:metadata},
      metadata:{history_sequence:10,sampled_through_sequence:9}},
  ];
  const write=(count:number)=>{
    const tail=route==='old-hook'||route==='aborted-hook'?[
      ...(route==='old-hook'?[
        {type:'event_msg',timestamp,payload:{type:'task_complete',turn_id:turnId}},
        {type:'event_msg',timestamp,payload:{type:'task_started',turn_id:'later-long-turn'}},
      ]:[]),
      ...Array.from({length:80},()=>({type:'event_msg',timestamp,payload:{type:'agent_message',message:'x'.repeat(128*1024)}})),
      ...(route==='aborted-hook'?[{type:'event_msg',timestamp,payload:{type:'turn_aborted',turn_id:turnId}}]:[]),
    ]:[];
    writeFileSync(file!,[...rows.slice(0,count),...tail].map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
  };
  write(3);
  await f.runtime.stop();
  if(route==='embedded'||route==='closed-embedded'){
    const embedded={...f.endpoint(f.x.id),mode:'embedded' as const,address:''};
    f.store.saveEndpoint(embedded);
    if(route==='closed-embedded')f.store.deactivate(f.x.id,embedded.epoch);
  }
  let historyReads=0;
  f.transport.reconcile=async()=>{
    historyReads++;
    if(route==='broken-app-server')throw new Error('模拟 App Server 已断开');
    return[];
  };
  const runtime=f.createRuntime();
  runtime.drain(true);
  runtime.reconcileCodexHooks(f.x);
  await settle(runtime);
  assert.ok(originals.every(original=>f.delivery(original.id).state==='unknown'));
  assert.equal(historyReads,0,'重启后只靠未决锚点即可确认整批来自 Hook，无需普通工具历史');
  if(route==='broken-app-server'){

    f.store.rooms.transition(f.delivery(frame.token.anchor),'contextObserved');
    f.send(f.c,'普通取件');
    const picked=f.createRuntime().received({host:'codex',sessionId:f.x.sessionId!,callId:'普通取件'},f.x);
    assert.ok('room_receipt'in picked&&picked.room_receipt);
  }
  write(4);
  runtime.reconcileCodexHooks(f.x);
  await settle(runtime);
  assert.equal(historyReads,route==='broken-app-server'?1:0);
  if(route==='old-hook'||route==='aborted-hook'){
    assert.ok(originals.every(original=>f.delivery(original.id).state==='unknown'));
    await runtime.verifyCodexHooks(f.x,file,()=>{});
  }
  if(route==='aborted-hook'){
    assert.ok(originals.every(original=>f.delivery(original.id).state==='unknown'));
    return;
  }
  assert.ok(originals.every(original=>f.delivery(original.id).state==='contextObserved'&&f.delivery(original.id).attempts===1));
});

test('同一共享进程及原生会话重新加入房间，旧成员批次证明仍不能结算',t=>{
  const f=setup(t),turnId='shared-native-turn',original=f.send(f.c,'before-rejoin');
  const context=f.runtime.codexHookOriginals(f.x,{turnId,toolUseId:'same-tool',carrier:'mcp'},2500,()=>true,true)!;
  const [frame]=[...codexRoomHookIdentities(context)];
  assert.ok(frame);
  const previous=f.store.rooms.membership(f.room.id,f.x.id)!;
  f.store.rooms.leave(f.room.id,f.x.id);
  const next=f.store.rooms.join(f.room.id,f.x.id);
  assert.notEqual(previous.id,next.id);
  assert.equal(f.runtime.observed(f.x,{messageId:frame.token.anchor,roomReceipt:frame.token,turnId,itemId:'native-item'},
    {sessionId:f.x.sessionId!,durable:true,wholeBatch:true,messageIds:frame.messageIds,hookFrame:{...frame,carrier:'mcp'}}),false);
  assert.notEqual(f.store.rooms.delivery({messageId:original.id,membershipId:previous.id})?.state,'contextObserved');
  const later=f.send(f.c,'after-rejoin');
  const replay=f.runtime.codexHookOriginals(f.x,{turnId,toolUseId:'same-tool',carrier:'mcp'},2500,()=>true,true)!;
  assert.deepEqual([...codexRoomHookIdentities(replay)],[]);
  assert.equal(f.delivery(later.id).attempts,0);
});

test('历史钩子补证只结算副本，当前原生回调才提供同轮原文编号',t=>{
  const seen:(readonly string[]|undefined)[]=[];
  const f=setup(t,{contextObserved:(_peer,_turn,ids)=>seen.push(ids)}),message=f.send(f.c,'current-original');
  const turnId='live-native-turn',context=f.runtime.codexHookOriginals(f.x,{turnId,toolUseId:'issued-tool',carrier:'mcp'},2500,()=>true,true)!;
  const [identity]=[...codexRoomHookIdentities(context)];assert.ok(identity);
  const frame={...identity,turnId,itemId:'native-hook-item',carrier:'mcp' as const,historySequence:8,sampledThroughSequence:9};
  assert.equal(f.runtime.observed(f.x,{messageId:identity.token.anchor,roomReceipt:identity.token,turnId,itemId:frame.itemId},
    {sessionId:f.x.sessionId!,durable:true,wholeBatch:true,messageIds:frame.messageIds,hookFrame:frame}),true);
  assert.deepEqual(seen,[undefined]);
  f.runtime.observedCurrentCodexHooks(f.x,f.endpoint(f.x.id),turnId,[frame]);
  assert.deepEqual(seen,[undefined,[message.id]],'先被巡检结算不应丢掉随后同轮原生回调的来源');
  f.runtime.observedCurrentCodexHooks(f.x,f.endpoint(f.x.id),'other-turn',[frame]);
  assert.equal(seen.length,2);
  f.runtime.observedCurrentCodexHooks(f.x,f.endpoint(f.x.id),turnId,[{...frame,fingerprint:'伪造整帧'}]);
  assert.equal(seen.length,2);
  f.store.saveEndpoint({...f.endpoint(f.x.id),bindingEpoch:'other-native-binding'});
  f.runtime.observedCurrentCodexHooks(f.x,f.endpoint(f.x.id),turnId,[frame]);
  assert.equal(seen.length,2,'同一地址和轮次也不能跨原生绑定借用任务来源');
  const endpoint=f.endpoint(f.x.id);f.store.deactivate(f.x.id,endpoint.epoch);f.store.saveEndpoint({...endpoint,epoch:'new-binding'});
  f.runtime.observedCurrentCodexHooks(f.x,f.endpoint(f.x.id),turnId,[frame]);
  assert.equal(seen.length,2,'重绑后的回调不能借用上一端点的任务来源');
});

for(const scenario of ['prefix-gap','historical-gap','latest-gap','tail-gap','tail-unverified','latest-offered','historical-offered','mixed-ordinary'] as const)test('停止前只按原生轮次核验未知钩子原文：'+scenario,async t=>{
  const f=setup(t),runtime=brokerRuntime(f),turnId='target-native-turn',message=f.send(f.c,'hook-copy');
  const context=runtime.codexHookOriginals(f.x,{turnId,toolUseId:'native-tool',carrier:'mcp'},2500,()=>true,true);
  assert.ok(context);
  if(scenario==='mixed-ordinary'){
    const ordinary=f.send(f.c,'ordinary-copy');
    f.store.rooms.claim(f.delivery(ordinary.id),'ordinary-route');
    f.store.rooms.transition(f.delivery(ordinary.id),'unknown');
  }
  const file=path.join(f.broker.home,'hook-restart.jsonl'),at=new Date().toISOString();
  const event=(type:string,turn_id:string)=>JSON.stringify({type:'event_msg',timestamp:at,payload:{type,turn_id}})+'\n';
  const broken='{"broken":\n';
  const offered=JSON.stringify({type:'response_item',timestamp:at,payload:{type:'message',role:'developer',id:'hook-item',
    content:[{type:'input_text',text:context}],internal_chat_message_metadata_passthrough:{turn_id:turnId,
      content_item_kinds:['hooks.additional_context'],content_item_metadata:[{provenance:{type:'tool'}}]}}})+'\n';
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:f.x.sessionId}})+'\n'+
    (scenario==='prefix-gap'||scenario==='mixed-ordinary'?broken:'')+event('task_started',turnId)+
    (scenario.endsWith('-offered')?offered+JSON.stringify({type:'compacted',timestamp:at,payload:{}})+'\n':'')+
    (scenario==='historical-gap'||scenario==='latest-gap'?broken:'')+event('task_complete',turnId)+
    (scenario.startsWith('tail-')?broken:'')+
    (scenario.startsWith('historical-')?event('task_started','later')+event('task_complete','later'):''),'utf8');
  const verifier=f.broker as unknown as {verifyCodexRestartHistory(peer:Peer,thread:{id:string;cwd:string;path:string},guard:()=>void,confirm?:ConfirmCodexTailTurn):Promise<Set<string>>};
  let confirmations=0;
  const confirm:ConfirmCodexTailTurn=async(id,terminal)=>{
    confirmations++;
    assert.equal(id,f.x.sessionId);
    assert.deepEqual(terminal,{turnId,status:'completed'});
  };
  const verify=()=>verifier.verifyCodexRestartHistory(f.x,{id:f.x.sessionId!,cwd:f.x.cwd,path:file},()=>{},scenario==='tail-unverified'?undefined:confirm);
  if(scenario==='latest-gap'||scenario==='tail-unverified')await assert.rejects(verify(),{code:'history_read_unverified'});
  else if(scenario==='mixed-ordinary')await assert.rejects(verify(),{code:'delivery_unsettled'});
  else assert.deepEqual(await verify(),new Set([message.id]));
  assert.equal(confirmations,scenario==='tail-gap'?1:0);
  assert.equal(f.delivery(message.id).state,'unknown');
  assert.equal(f.delivery(message.id).attempts,1);
  assert.deepEqual(f.wires,[]);
});

test('冲突端点单独报告并保留待投递原文，不阻挡其他成员，恢复后清除诊断',async t=>{
  const f=setup(t),next={...f.endpoint(f.x.id),epoch:'overlap',address:'unix://overlap'};
  f.store.saveEndpoint(next);
  const held=f.send(f.c,'held'),sibling=f.send(f.c,'other',f.y);
  f.runtime.poll();await settle(f.runtime);
  const conflict=()=>f.store.faults.status().find(row=>row.stage==='room_endpoint:'+f.x.id);
  assert.match(conflict()?.error??'',/多个窗口里连着 nxbridge/);
  assert.equal(f.delivery(held.id).attempts,0);assert.equal(f.delivery(sibling.id,f.y).attempts,1);
  f.store.deactivate(f.x.id,next.epoch);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(conflict(),undefined);assert.equal(f.delivery(held.id).attempts,1);
});

test('重绑端点使历史定位有歧义时，原生结束轮次仍处理欠答并保留未知原文',async t=>{
  const f=setup(t),runtime=brokerRuntime(f),turnId='overlapping-native-routes';
  const duty=f.send(f.c,'previously-observed',f.x,true);
  f.store.rooms.transition(f.delivery(duty.id),'contextObserved');
  const original=f.send(f.c,'issued-hook-frame',f.x,true);
  assert.ok(runtime.codexHookOriginals(f.x,{turnId,toolUseId:'tool',carrier:'mcp'},2500,()=>true,true));
  const originalRoute=f.endpoint(f.x.id),nextRoute={...originalRoute,epoch:'overlap',address:'unix://next-room-server'};
  f.store.saveEndpoint(nextRoute);
  assert.throws(()=>f.store.endpoint(f.x.id),{code:'ambiguous_endpoint'});

  f.codex.emit('native',{address:originalRoute.address,message:{method:'turn/completed',
    params:{threadId:f.x.sessionId,turn:{id:turnId,status:'completed'}}}});
  await settle(runtime);
  f.store.deactivate(f.x.id,nextRoute.epoch);

  const stages=f.store.faults.status().map(fault=>fault.stage);
  assert.ok(stages.includes('room_receipts:'+f.x.id));
  assert.ok(stages.includes('turn_end_completion:'+f.x.id));
  const notices=f.store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(f.room.id,f.c.id))
    ?.notices.filter(notice=>notice.kind==='room:reply_owed')??[];
  assert.equal(notices.length,1);
  assert.ok(notices[0]?.message.includes(duty.id));
  assert.equal(f.delivery(original.id).state,'unknown');
  assert.equal(f.delivery(original.id).attempts,1);
});

test('父会话的子任务历史还在分批核对时，房间点名原文立即直投且只续跑一次',async t=>{
  const f=setup(t),runtime=brokerRuntime(f),ledger=f.broker.subagentCompletions;
  Object.assign(f.codex,f.transport);
  const file=path.join(f.broker.home,'large-parent.jsonl');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:f.x.sessionId}})+'\n'+
    JSON.stringify({type:'response_item',payload:{type:'function_call_output',output:'x'.repeat(ROLLOUT_SCAN_BYTES)}})+'\n','utf8');
  ledger.record(f.x,'child','child-turn',undefined,file);
  await ledger.observe(f.x,file);
  assert.equal(ledger.blocked(f.x),true);
  assert.equal(ledger.pending(f.x),false);
  const original=f.send(f.c,'during-history-scan',f.x,true);
  runtime.poll();await settle(runtime);
  runtime.poll();await settle(runtime);
  assert.equal(f.delivery(original.id).state,'contextObserved');
  assert.equal(f.delivery(original.id).attempts,1);
  assert.equal(f.continuations(),1);
  assert.equal(ledger.status(f.x)?.unconfirmed,1);
  assert.equal(ledger.status(f.x)?.needsWake,0);
  assert.equal(ledger.hasOwnWake(f.x),false);
  ledger.record(f.x,'later-child','later-turn',undefined,undefined);
  assert.equal(ledger.batch(f.x),undefined,'混合批次不能抢占原文唤醒');
});

for(const {label,address,owner,third} of [
  {label:'两人房间前台认证回环',address:loopbackAddress,owner:'user',third:false},
  {label:'三人房间后台认证回环',address:loopbackAddress,owner:'nxbridge',third:true},
  {label:'三人房间前台 Unix 套接字',address:'unix://test-server',owner:'user',third:true},
] as const)test(label+'等原生空闲后直投，凭批次回执结算',async t=>{
  const f=setup(t);
  if(!third)f.store.rooms.leave(f.room.id,f.y.id);
  f.store.updatePeer(f.x.id,{owner});
  f.store.saveEndpoint({...f.endpoint(f.x.id),address});
  if(address===loopbackAddress)recordLoopback(f,true);
  let nativeBusy=true;
  Object.assign(f.codex,{...f.transport,injectionState:async(peer:Peer,endpoint:Endpoint)=>{
    const state=await f.transport.injectionState(peer,endpoint);
    return nativeBusy?{...state,thread:{...state.thread,status:{type:'active'}}}:state;
  }});
  const runtime=brokerRuntime(f),messages=[f.send(f.c,'direct')];
  if(third)messages.push(f.send(f.y,'direct-second'));

  runtime.poll();await settle(runtime);
  assert.equal(f.store.peer(f.x.id).state,'ready');
  assert.equal(f.wires.length,0);
  assert.equal(f.codex.woken.length,0);
  assert.equal(f.continuations(),0);
  assert.ok(messages.every(({id})=>f.delivery(id).attempts===0));

  const pump=t.mock.method(f.broker,'pump',async()=>runtime.poll());
  const sender=f.endpoint(f.x.id);
  const ready=()=>f.codex.emit('state',f.x.sessionId,'ready',address,sender);

  ready();ready();await Promise.resolve();await settle(runtime);
  assert.equal(pump.mock.callCount(),1);
  assert.equal(f.wires.length,0);
  nativeBusy=false;
  if(owner==='nxbridge')f.store.updatePeer(f.x.id,{state:'busy'});
  ready();await Promise.resolve();await settle(runtime);
  assert.equal(f.wires.length,1);
  assert.equal(f.codex.woken.length,0);
  assert.equal(f.continuations(),1);
  assert.deepEqual(f.receipts.map(receipt=>receipt.messageId),messages.map(message=>message.id));
  assert.ok(f.receipts.every(receipt=>receipt.roomReceipt?.anchor===messages[0]!.id));
  assert.ok(messages.every(({id})=>f.delivery(id).state==='contextObserved'&&f.delivery(id).attempts===1));
  ready();await Promise.resolve();
  assert.equal(pump.mock.callCount(),2);
  runtime.poll();await settle(runtime);
  assert.equal(f.wires.length,1);
  assert.equal(f.continuations(),1);
});

for(const {label,address,mode,authenticated} of [
  {label:'未认证回环',address:loopbackAddress,mode:'app-server',authenticated:false},
  {label:'远程 WebSocket 端点',address:'wss://remote.invalid',mode:'app-server',authenticated:false},
  {label:'使用认证回环地址的嵌入端点',address:loopbackAddress,mode:'embedded',authenticated:true},
] as const)test(label+'仍唤醒取件，提交唤醒时不领取原文',async t=>{
  const f=setup(t);
  f.store.saveEndpoint({...f.endpoint(f.x.id),address,mode,configHome:f.broker.home});
  if(address===loopbackAddress)recordLoopback(f,authenticated);
  let queued=0;
  Object.assign(f.codex,{...f.transport,queueWake:async(_peer:Peer,_endpoint:Endpoint,beforeSpawn:()=>void|Promise<void>)=>{
    await beforeSpawn();queued++;
  }});
  const runtime=brokerRuntime(f),original=f.send(f.c,'pickup');
  runtime.poll();await settle(runtime);
  assert.equal(f.wires.length,0);
  assert.equal(f.continuations(),0);
  assert.equal(queued,mode==='embedded'?1:0);
  assert.equal(f.codex.woken.length,mode==='app-server'?1:0);
  assert.equal(f.delivery(original.id).state,'accepted');
  assert.equal(f.delivery(original.id).attempts,0);
  f.broker.providerPauses.ledger.setMember(f.x.id,{kind:'quota',attempts:1,configFingerprint:'fixture',observedAt:Date.now(),resumeAt:Date.now()+60000});
  const picked=runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'pickup'},f.store.peer(f.x.id));
  assert.ok('messages'in picked&&picked.messages);
  assert.deepEqual(picked.messages.map(message=>message.message_id),[original.id]);
});

test('Codex 一个原生输出可携带多位成员原文和图片，逐条证明后只续跑一次',async t=>{
  const exposed:{turnId:string;scopes:readonly string[]}[]=[];
  const f=setup(t,{renderCodex:async(_peer,_endpoint,text)=>({wire:[{type:'input_text',text},{type:'input_image',image_url:'data:image/png;base64,AQ=='}],imageScope:'fixture-scope'}),
    exposeImages:(_peer,_endpoint,turnId,scopes)=>exposed.push({turnId,scopes})});
  const a=f.send(f.c,'one'),b=f.send(f.y,'two');
  f.store.updatePeer(f.x.id,{state:'busy'});f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,0);
  assert.deepEqual(exposed,[]);
  assert.equal(f.delivery(a.id).attempts,0);
  f.store.updatePeer(f.x.id,{state:'ready'});f.runtime.nativeReady(f.x,f.endpoint(f.x.id));
  f.runtime.poll();await settle(f.runtime);
  const wire=f.wires[0]!;
  assert.equal(f.wires.length,1);assert.equal(f.continuations(),1);
  assert.deepEqual(exposed,[{turnId:'injection-turn-1',scopes:['fixture-scope']}]);
  assert.deepEqual(f.receipts.map(value=>value.messageId),[a.id,b.id]);
  assert.equal(f.delivery(a.id).state,'contextObserved');
  assert.equal(f.delivery(b.id).state,'contextObserved');
  assert.ok(f.receipts.every(value=>value.roomReceipt?.id===f.receipts[0]!.roomReceipt!.id));
  const item={type:'functionCallOutput',id:'native-item',namespace:'claude',name:'receive_messages',output:wire.output};
  assert.deepEqual(codexContextReceipts(item,'native').map(value=>value.roomReceipt),f.receipts.map(value=>value.roomReceipt));
  const file=path.join(f.broker.home,'room-rollout.jsonl');
  writeFileSync(file,[
    {type:'session_meta',payload:{id:f.x.sessionId}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'real-turn'}},
    {type:'response_item',payload:{type:'function_call',call_id:wire.callId,namespace:'claude',name:'receive_messages'}},
    {type:'response_item',payload:{type:'function_call_output',call_id:wire.callId,output:wire.output}},
  ].map(row=>JSON.stringify(row)).join('\n')+'\n');
  const history=await readCodexHistory(file,f.x.sessionId!);
  assert.deepEqual(history.receipts.map(value=>[value.messageId,value.roomReceipt]),f.receipts.map(value=>[value.messageId,value.roomReceipt]));
  f.runtime.poll();await settle(f.runtime);assert.equal(f.continuations(),1);
});

for(const trigger of ['passive','completion'] as const)
test('嵌入式 Codex 消费已入队的唤醒只承接原预约 '+trigger,async t=>{
  const f=setup(t),{broker,store,x,c,room}=f;
  store.saveEndpoint({...f.endpoint(x.id),mode:'embedded',configHome:broker.home});
  let queued=0;
  Object.assign(f.codex,{...f.transport,queueWake:async(_peer:Peer,_endpoint:Endpoint,beforeSpawn:()=>void|Promise<void>)=>{
    await beforeSpawn();queued++;
  }});
  const runtime=brokerRuntime(f);
  if(trigger==='passive'){
    for(let i=0;i<7;i++)f.send(c,'observer-'+i,f.y);
  }else{
    const request=f.send(x,'please-reply',c,true);
    store.rooms.transition(f.delivery(request.id,c),'contextObserved');
    (broker as unknown as {roomServices:RoomServices}).roomServices.replyDuties.ended(c,'end');
  }
  runtime.poll({only:x.id});await settle(runtime);
  runtime.poll({only:x.id});await settle(runtime);
  assert.equal(queued,1);
  assert.equal(broker.turnEnds.roomBudget.status(room.id).used,trigger==='completion'?1:0);
  store.updatePeer(x.id,{state:'busy'});
  assert.equal(runtime.acceptsWake(x),true);
  const pickup=runtime.received({host:'codex',sessionId:x.sessionId!,callId:'consumed'},store.peer(x.id));
  assert.ok('room_receipt'in pickup&&pickup.room_receipt);
  if(trigger==='passive')assert.equal(pickup.messages.length,7);
  else assert.match(pickup.notices![0]!.message,/reply still owed/);
  assert.equal(runtime.acceptsWake(x),false);
});

test('嵌入式 Codex 合并取件指针和欠答提醒，明确未发时一并退回，结果未知后只允许取件',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),{broker,store,x,c,room}=f;
  t.mock.method(broker,'pump',async()=>{});
  const endpoint={...f.endpoint(x.id),mode:'embedded' as const,configHome:broker.home};
  store.saveEndpoint(endpoint);
  const runtime=brokerRuntime(f),poll=async()=>{runtime.poll({only:x.id});await settle(runtime);};
  const request=f.send(x,'please-reply',c,true);
  store.rooms.transition(f.delivery(request.id,c),'contextObserved');
  broker['roomServices']!.replyDuties.ended(c,'end');
  const original=f.send(c,'pickup'),copy=f.delivery(original.id);
  assert.ok(store.rooms.claim(copy,endpoint.epoch));
  const before=store.rooms.transition(copy,'unknown');
  assert.ok(before);
  await broker.dispatch('retry',{message_id:original.id});


  const anchors=()=>runtime['wakeAnchors'](store.peer(x.id),endpoint);
  const initial=anchors();
  assert.ok(initial.some(id=>id.startsWith('reply-owed:')));
  assert.ok(initial.some(id=>id.startsWith('retry-pickup:')));
  let attempts=0;
  broker.adapters.codex.queueWake=async(_peer,_endpoint,authorize,spawn)=>{
    await authorize();
    if(++attempts===1)throw new DeliveryError('queue_daemon_collision','授权后明确未写入',false);
    spawn();
    throw new DeliveryError('queue_result_unknown','队列提交回执丢失',true);
  };
  await poll();
  assert.equal(attempts,1);
  assert.deepEqual(anchors(),initial);
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS+1);
  await poll();
  assert.equal(attempts,2);
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS+1);
  await poll();
  assert.equal(attempts,2);
  assert.equal(broker.turnEnds.roomBudget.status(room.id).used,0);
  assert.deepEqual(anchors(),[]);
  assert.equal(runtime.acceptsWake(x),true);
  const pickup=runtime.received({host:'codex',sessionId:x.sessionId!,callId:'late-pickup'},store.peer(x.id));
  assert.ok('room_receipt'in pickup&&pickup.room_receipt);
  assert.deepEqual(pickup.messages,[]);
  assert.ok(pickup.notices?.some(n=>n.message.includes(original.id)&&n.message.includes(request.id)));
  assert.deepEqual(f.delivery(original.id),before);
});

test('只有旁听积压且当前端点缺失时不恢复原生进程',async t=>{
  let recovery=0;
  const f=setup(t,{allowed:peer=>peer.sessionId==='y',recover:async()=>{recovery++;}});
  f.store.updatePeer(f.y.id,{owner:'nxbridge',state:'ready'});
  f.store.deactivate(f.y.id);
  for(let i=0;i<7;i++)f.send(f.c,'passive-'+i);
  f.runtime.poll({only:f.y.id});await settle(f.runtime);
  assert.equal(recovery,0);
});

test('AGY 查看待投递队列只返回有界元数据，暂停仍保留计数且不领取原文',t=>{
  const f=setup(t),agy=f.store.placeholder('agy',f.x.cwd);
  f.store.updatePeer(agy.id,{sessionId:'agy-session',state:'busy'});
  f.store.rooms.join(f.room.id,agy.id);
  const peer=f.store.peer(agy.id),actor={host:'agy' as const,sessionId:peer.sessionId!,callId:'peek'};
  const originals=Array.from({length:22},(_,index)=>f.send(index%2?f.c:f.x,'peek-'+index,peer));
  const result=f.runtime.received(actor,peer);
  assert.ok('queued_count' in result);
  assert.equal(result.status,'automatic');assert.equal(result.delivery_mode,'next_work_prompt');
  assert.equal(result.queued_count,22);assert.equal(result.preview.length,20);
  assert.deepEqual(result.preview[0],{message_id:originals[0]!.id,sender_member_id:f.x.id,sender:f.x.name,topic_id:null,intent:'message'});
  assert.equal('messages' in result,false);assert.equal('room_receipt' in result,false);
  assert.doesNotMatch(JSON.stringify(result),/原文 peek-/);
  for(const original of originals){
    const delivery=f.delivery(original.id,peer);
    assert.equal(delivery.state,'accepted');assert.equal(delivery.attempts,0);
  }
  f.store.rooms.setPaused(f.room.id,true);
  const paused=f.runtime.received(actor,peer);
  assert.ok('queued_count' in paused);
  assert.equal(paused.status,'paused');assert.equal(paused.queued_count,22);
  assert.throws(()=>f.runtime.received({...actor,sessionId:'old-session'},peer),{code:'stale_context'});
});

for(const persistent of [false,true])test('取件竞争只在原线路重新领取一次，事务回滚保留整批：'+persistent,t=>{
  const f=setup(t),a=f.send(f.c,'first'),b=f.send(f.y,'second'),actor={host:'codex' as const,sessionId:f.x.sessionId!,callId:'pick'};
  const claim=f.store.rooms.claim.bind(f.store.rooms);let conflicts=0;
  t.mock.method(f.store.rooms,'claim',(...args:Parameters<typeof claim>)=>{
    if(args[0].messageId===b.id&&(++conflicts===1||persistent))return false;
    return claim(...args);
  });
  if(persistent)assert.throws(()=>f.runtime.received(actor,f.x),{code:'room_claim_changed',uncertain:false});
  else{
    const result=f.runtime.received(actor,f.x);
    assert.deepEqual(f.runtime.received(actor,f.x),result);
  }
  assert.equal(conflicts,2);
  for(const message of [a,b])assert.equal(f.delivery(message.id).attempts,persistent?0:1);
});

test('没有当前批次、租约或领取代次的证据无法把房间原文标成已读',async t=>{
  const f=setup(t),a=f.send(f.c,'manual'),b=f.send(f.y,'manual-two');
  const routed={sessionId:f.x.sessionId!,epoch:f.endpoint(f.x.id).epoch};
  const picked=f.runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'same-call'},f.x);
  assert.ok('room_receipt'in picked&&picked.room_receipt);
  assert.deepEqual(f.runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'same-call'},f.x),picked);
  const proof={messageId:a.id,turnId:'t',itemId:'i',roomReceipt:picked.room_receipt};
  assert.equal(f.delivery(a.id).state,'sending');
  assert.equal(f.runtime.observed(f.x,{...proof,roomReceipt:undefined},routed),false);
  assert.equal(f.runtime.observed(f.x,proof,{...routed,epoch:'old-or-inconsistent'}),false);
  assert.equal(f.runtime.observed(f.x,proof,routed),true);
  assert.equal(f.delivery(a.id).state,'contextObserved');assert.equal(f.delivery(b.id).state,'sending');
  const old=f.store.rooms.membership(f.room.id,f.x.id)!;
  f.store.rooms.leave(f.room.id,f.x.id);f.store.rooms.join(f.room.id,f.x.id);
  assert.equal(f.runtime.observed(f.x,{...proof,messageId:b.id},routed),false);
  assert.equal(f.store.rooms.delivery({messageId:b.id,membershipId:old.id})?.state,'unknown');
});

test('同一 Codex 会话重接后按持久历史逐条结清迟到回执，未获证明的原文不重放',async t=>{
  const f=setup(t),first=f.send(f.c,'before-restart'),second=f.send(f.y,'during-restart');
  const taken=f.runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'before-restart'},f.x);
  assert.ok('room_receipt'in taken&&taken.room_receipt);
  const old=f.endpoint(f.x.id);
  f.store.recover();
  assert.equal(f.delivery(first.id).state,'unknown');
  assert.equal(f.delivery(second.id).state,'unknown');
  const endpoint={...old,epoch:'reconnected'};
  f.store.adopt(f.x.id,registration('codex',f.x.sessionId!,{endpoint}));
  const peer=f.store.peer(f.x.id),proof={messageId:first.id,turnId:'old-turn',itemId:'old-output',roomReceipt:taken.room_receipt};
  const route={sessionId:peer.sessionId!,epoch:endpoint.epoch};
  const runtime=new RoomRuntime(f.store,f.claude,{allowed:()=>true,recover:async()=>{},body:message=>message.body,
    codexDirectCapable:()=>true,codexTransport:()=>({...f.transport,reconcile:async()=>[proof]}),wakeCodex:async()=>false,wake:()=>{}});
  assert.equal(runtime.observed(peer,proof,route),false);
  assert.equal(runtime.observed(peer,proof,{...route,epoch:old.epoch}),false);
  assert.equal(runtime.observed(peer,proof,{...route,sessionId:'other-session',durable:true}),false);
  runtime.poll();await settle(runtime);
  assert.equal(f.delivery(first.id).state,'contextObserved');
  assert.equal(f.delivery(second.id).state,'unknown');
  assert.equal(f.delivery(second.id).attempts,1);
  assert.equal(f.wires.length,0);
});

for(const leave of [false,true])test('房间批次首条已读后维护仍保护未决尝试，结清或离开后释放：'+leave,async t=>{
  const f=setup(t),first=f.send(f.c,'anchor'),second=f.send(f.c,'tail');
  const taken=f.runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'batch'},f.x);
  assert.ok('room_receipt'in taken&&taken.room_receipt);
  const token=taken.room_receipt,proof=(messageId:string)=>({messageId,turnId:'turn',itemId:'output',roomReceipt:token});
  f.store.recover();
  const context={sessionId:f.x.sessionId!,epoch:f.endpoint(f.x.id).epoch,durable:true};
  assert.ok(f.runtime.observed(f.x,proof(first.id),context));
  for(const message of [first,second]){
    const copy=f.delivery(message.id,f.y);
    f.store.rooms.transition(copy,'contextObserved',{expected:copy});
  }
  const maintain=()=>f.store.maintain({historyMaxAgeMs:1},Date.now()+1000);
  maintain();
  assert.ok(f.store.rooms.message(first.id));
  assert.equal(f.delivery(second.id).state,'unknown');
  if(leave)f.store.rooms.leave(f.room.id,f.x.id);
  else{
    f.transport.reconcile=async()=>[proof(second.id)];
    assert.ok(await f.createRuntime().reconcileCodex(f.x));
    assert.equal(f.delivery(second.id).state,'contextObserved');
  }
  maintain();
  assert.equal(f.store.setting('roomBatch:'+first.id),undefined);
});

test('仅有通知的 Codex 取件跨维护和重启仍可按历史结清，不重复读历史',async t=>{
  const notice:RuntimeNotice={id:'notice-only',state:'unknown',message:'行动通知',admitted:true};
  let reads=0;
  const f=setup(t,{
    notices:()=>[notice],prepareNotice:()=>notice,
    pendingNoticeReceipts:()=>new Map(notice.state==='unknown'?[[notice.id,undefined]]:[]),
    noticeOutcome:(_peer,_id,state)=>{notice.state=state;},
  });
  const key=deliveryHealthKey(f.room.id,f.x.id);
  f.store.setSetting(key,{notices:[notice]});
  const taken=f.runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'notice'},f.x);
  assert.ok('room_receipt'in taken&&taken.room_receipt);
  const token=taken.room_receipt;
  f.store.recover();f.store.maintain({});
  assert.ok(f.store.setting('roomBatch:'+token.anchor));
  f.transport.reconcile=async()=>{reads++;return[{messageId:notice.id,roomReceipt:token,turnId:'turn',itemId:'out'}];};
  const runtime=f.createRuntime();
  await runtime.reconcileCodex(f.x);await runtime.reconcileCodex(f.x);
  assert.equal(notice.state,'submitted');assert.equal(reads,1);
  f.store.setSetting(key,{notices:[notice]});f.store.maintain({});
  assert.equal(f.store.setting('roomBatch:'+token.anchor),undefined);
});

test('旧 Hook 与普通领取共存时只核对仍未决的原文和通知，错误令牌不会挡住迟到证明',async t=>{
  const notice:RuntimeNotice={id:'room-notice',state:'pending',message:'一条通知'};
  const pendingNotices=new Set<string>(),submitted:string[]=[];
  const f=setup(t,{
    notices:()=>[notice],prepareNotice:()=>{pendingNotices.add(notice.id);return notice;},
    pendingNoticeReceipts:()=>new Map([...pendingNotices].map(id=>[id,undefined])),
    noticeOutcome:(_peer,id,state)=>{if(state==='submitted'){pendingNotices.delete(id);submitted.push(id);}},
  });
  const hook=f.send(f.c,'old-hook');
  assert.ok(f.runtime.codexHookOriginals(f.x,{turnId:'old-turn',toolUseId:'tool',carrier:'mcp'},2500,()=>true,true));
  const first=f.send(f.c,'live'),second=f.send(f.y,'late');
  const taken=f.runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'ordinary'},f.x);
  assert.ok('room_receipt'in taken&&taken.room_receipt);
  const token=taken.room_receipt,proof=(messageId:string)=>({messageId,roomReceipt:token,turnId:'new-turn',itemId:'output'});
  const entered=deferred<void>(),gate=deferred<void>();
  let reads=0;
  f.transport.reconcile=async()=>{
    reads++;entered.resolve();await gate.promise;
    return[proof(first.id),{...proof(second.id),roomReceipt:{...token,id:randomUUID()}},proof(second.id),proof(second.id),
      ...(reads>1?[proof(notice.id)]:[])];
  };
  const reading=f.runtime.reconcileCodex(f.x);
  await entered.promise;
  const live={sessionId:f.x.sessionId!,epoch:f.endpoint(f.x.id).epoch};
  assert.ok(f.runtime.observed(f.x,proof(first.id),live));
  const observed=t.mock.method(f.runtime,'observed');
  gate.resolve();assert.ok(await reading);
  assert.deepEqual(observed.mock.calls.map(call=>call.arguments[1]),[proof(second.id)],'只把未决原文的原令牌交给核验');
  assert.equal(f.delivery(second.id).state,'contextObserved');
  assert.deepEqual(submitted,[]);
  assert.ok(await f.runtime.reconcileCodex(f.x));
  assert.deepEqual(submitted,[notice.id]);
  assert.ok(await f.runtime.reconcileCodex(f.x));
  assert.equal(reads,2,'通知结清后只剩 Hook，停止回扫普通历史');
  assert.equal(f.delivery(hook.id).state,'unknown');assert.equal(f.delivery(hook.id).attempts,1);
  assert.deepEqual(f.wires,[]);
});

test('直投可重复确认已结算的 Codex 回执，跳过写事务并保留当前原生任务来源',t=>{
  const seen:(readonly string[]|undefined)[]=[];
  const f=setup(t,{contextObserved:(_peer,_turn,ids)=>seen.push(ids)}),message=f.send(f.c,'once');
  const taken=f.runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'once'},f.x);
  assert.ok('room_receipt'in taken&&taken.room_receipt);
  const receipt={messageId:message.id,roomReceipt:taken.room_receipt,turnId:'live',itemId:'output'};
  const context={sessionId:f.x.sessionId!,epoch:f.endpoint(f.x.id).epoch,durable:true};
  assert.ok(f.runtime.observed(f.x,receipt,context));
  const transaction=t.mock.method(f.store,'transaction');
  assert.ok(f.runtime.observed(f.x,receipt,context));
  assert.equal(transaction.mock.callCount(),0);
  assert.ok(f.runtime.observed(f.x,receipt,{...context,durable:false}));
  assert.deepEqual(seen,[undefined,[message.id]]);
});

for(const draining of [false,true])test('暂挂路由的回执读取独立于派工，合并并发后仍继续下一片：'+draining,async t=>{
  let allowed=true;
  const f=setup(t,{allowed:()=>allowed}),message=f.send(f.c,'held-positive');
  const taken=f.runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'take-held'},f.x);
  assert.ok('room_receipt'in taken&&taken.room_receipt);
  const gate=deferred<void>();let reads=0;
  f.transport.reconcile=async()=>{
    reads++;
    if(reads===1){await gate.promise;return[];}
    return[{messageId:message.id,turnId:'native-turn',itemId:'native-output',roomReceipt:taken.room_receipt}];
  };
  allowed=false;f.runtime.drain(draining);
  const first=f.runtime.reconcileCodex(f.x),same=f.runtime.reconcileCodex(f.x);
  f.runtime.poll();assert.equal(first,same);
  await delay(0);assert.equal(reads,1);
  gate.resolve();await first;
  assert.equal(f.delivery(message.id).state,'sending');
  f.runtime.poll();await settle(f.runtime);
  assert.equal(reads,2);assert.equal(f.delivery(message.id).state,'contextObserved');
  assert.equal(f.wires.length,0);assert.equal(f.continuations(),0);assert.equal(f.delivery(message.id).attempts,1);
});

for(const changed of ['membership','session','endpoint','claim'] as const)test('暂挂补证跨异步读取时只确认原会话、原端点和原尝试：'+changed,async t=>{
  const f=setup(t),message=f.send(f.c,'stale-positive'),taken=f.runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'take-stale'},f.x);
  assert.ok('room_receipt'in taken&&taken.room_receipt);
  const entered=deferred<void>(),gate=deferred<void>(),before=f.delivery(message.id);
  f.transport.reconcile=async()=>{entered.resolve();await gate.promise;return[{messageId:message.id,turnId:'native-turn',itemId:'native-output',roomReceipt:taken.room_receipt}];};
  const reading=f.runtime.reconcileCodex(f.x);await entered.promise;
  if(changed==='membership'){f.store.rooms.leave(f.room.id,f.x.id);f.store.rooms.join(f.room.id,f.x.id);}
  if(changed==='session')f.store.updatePeer(f.x.id,{sessionId:'other-native-session'});
  if(changed==='endpoint')f.store.saveEndpoint({...f.endpoint(f.x.id),epoch:'other-native-epoch'});
  if(changed==='claim'){
    f.store.rooms.transition(before,'accepted');
    assert.ok(f.store.rooms.claim(before,'new-attempt',before.attempts));
  }
  gate.resolve();assert.equal(await reading,changed==='claim');
  const copy=f.store.rooms.delivery({messageId:message.id,membershipId:before.membershipId})!;
  if(changed==='membership'){
    assert.equal(copy.state,'contextObserved');
    assert.equal(f.delivery(message.id),undefined);
  }else assert.equal(copy.state,'sending');
  assert.equal(f.wires.length,0);
});

for(const change of ['重入','归档','换持有者','停用','错误调用','错误令牌'] as const)test('Codex 直投核对跨离房时只补精确的原文，不覆写新预约或续跑：'+change,async t=>{
  const effects:string[]=[];
  const notice:RuntimeNotice={id:'旧通知',state:'pending',message:'通知'};
  const f=setup(t,{notices:()=>[notice],prepareNotice:()=>notice,noticeOutcome:()=>effects.push('通知'),
    contextObserved:()=>effects.push('任务'),exposeImages:()=>effects.push('图片')});
  const first=f.send(f.c,'原文',f.x,true),other=f.send(f.y,'无回执尾项'),member=f.delivery(first.id).membershipId;
  const read=f.transport.injectionState.bind(f.transport);
  const setting='codexDirect:'+f.x.id,fresh={scope:'新预约',attempts:[]};
  let reads=0;
  f.transport.injectionState=async(...args)=>{
    const result=await read(...args);
    if(++reads===1)return result;
    const receipt=result.history.receipts.find(item=>item.messageId===first.id)!;
    assert.ok(receipt.roomReceipt);
    if(change==='错误调用')receipt.callId='其他调用';
    if(change==='错误令牌')receipt.roomReceipt={...receipt.roomReceipt,id:randomUUID()};
    result.history.receipts=result.history.receipts.filter(item=>item.messageId!==other.id);

    f.runtime.nativeReady(f.x,f.endpoint(f.x.id));
    if(change==='归档')f.store.rooms.archive(f.room.id);
    else{
      f.store.rooms.leave(f.room.id,f.x.id);
      f.store.rooms.join(f.room.id,f.x.id);
    }
    if(change==='换持有者')f.store.updatePeer(f.x.id,{owner:'nxbridge'});
    if(change==='停用')f.store.updatePeer(f.x.id,{enabled:false});
    f.store.setSetting(setting,fresh);
    return result;
  };
  f.runtime.poll({only:f.x.id});await settle(f.runtime);
  assert.equal(reads,2);
  assert.equal(f.wires.length,1);
  assert.equal(f.continuations(),0);
  assert.deepEqual(f.store.setting(setting),fresh);
  const old=(messageId:string)=>f.store.rooms.delivery({messageId,membershipId:member})!;
  assert.equal(old(first.id).state,change==='重入'||change==='归档'?'contextObserved':'unknown');
  assert.equal(old(other.id).state,'unknown');
  assert.equal(f.delivery(first.id),undefined);
  assert.deepEqual(effects,[]);
});

for(const change of ['重入','换持有者','缺失回执','错误调用','读取失败'] as const)test('Codex 注入后、最终读取前离房只按原资格读取历史：'+change,async t=>{
  const effects:string[]=[];
  const f=setup(t,{contextObserved:()=>effects.push('任务'),exposeImages:()=>effects.push('图片')});
  const message=f.send(f.c,'原文',f.x,true),copy=f.delivery(message.id);
  const inject=f.transport.inject.bind(f.transport),setting='codexDirect:'+f.x.id,replacement={scope:'后继',attempts:[]};
  const reads=t.mock.method(f.transport,'injectionState');
  let detachedReads=0;
  f.transport.inject=async(...args)=>{
    await inject(...args);
    f.store.rooms.leave(f.room.id,f.x.id);
    f.store.rooms.join(f.room.id,f.x.id);
    if(change==='换持有者')f.store.updatePeer(f.x.id,{owner:'nxbridge'});
    f.store.setSetting(setting,replacement);
  };
  f.transport.reconcile=async()=>{
    if(!f.wires.length)return[];
    detachedReads++;
    if(change==='读取失败')throw Error('原线程不可用');
    return change==='缺失回执'?[]:change==='错误调用'?f.receipts.map(item=>({...item,callId:'其他调用'})):f.receipts;
  };
  f.runtime.poll({only:f.x.id});await settle(f.runtime);
  assert.equal(reads.mock.callCount(),1);
  assert.equal(detachedReads,change==='换持有者'?0:1);
  assert.equal(f.store.setting('roomDeliveryStatus:'+f.x.id),undefined);
  assert.equal(f.store.rooms.delivery(copy)?.state,change==='重入'?'contextObserved':'unknown');
  assert.deepEqual(f.store.setting(setting),replacement);
  assert.equal(f.wires.length,1);assert.equal(f.continuations(),0);assert.deepEqual(effects,[]);
});

test('Codex 恢复预约的第一次读取也固定旧尝试，离房后不消耗新资格的预约',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),message=f.send(f.c,'旧预约',f.x,true),copy=f.delivery(message.id);
  const read=f.transport.injectionState.bind(f.transport);
  f.transport.injectionState=async(...args)=>{
    const result=await read(...args);
    result.history.receipts=[];
    return result;
  };
  f.runtime.poll({only:f.x.id});await settle(f.runtime);
  assert.ok(CodexDirectDelivery.pending(f.store,f.x.id));
  assert.equal(f.delivery(message.id).state,'sending');
  await f.runtime.stop();
  t.mock.timers.tick(10_000);
  const runtime=f.createRuntime(),setting='codexDirect:'+f.x.id,replacement={scope:'新房间',attempts:[]};
  f.transport.injectionState=async(...args)=>{
    const result=await read(...args);
    f.store.rooms.leave(f.room.id,f.x.id);
    f.store.setSetting(setting,replacement);
    return result;
  };
  runtime.poll({only:f.x.id});await settle(runtime);
  assert.equal(f.store.rooms.delivery(copy)?.state,'contextObserved');
  assert.deepEqual(f.store.setting(setting),replacement);
  assert.equal(f.wires.length,1);assert.equal(f.continuations(),0);
});

test('Codex 读取期间暂停派工仍可核对原文，续跑等到恢复时只提交一次',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),message=f.send(f.c,'临时暂停',f.x,true);
  const read=f.transport.injectionState.bind(f.transport);
  f.transport.injectionState=async(...args)=>{
    const result=await read(...args);
    if(result.history.receipts.length)f.store.rooms.setPaused(f.room.id,true);
    return result;
  };
  f.runtime.poll({only:f.x.id});await settle(f.runtime);
  assert.equal(f.delivery(message.id).state,'contextObserved');
  assert.equal(f.continuations(),0);
  assert.ok(CodexDirectDelivery.pending(f.store,f.x.id));
  f.store.rooms.setPaused(f.room.id,false);
  f.transport.injectionState=read;
  t.mock.timers.tick(10_000);
  f.runtime.poll({only:f.x.id});await settle(f.runtime);
  assert.equal(f.wires.length,1);
  assert.equal(f.continuations(),1);
  assert.equal(CodexDirectDelivery.pending(f.store,f.x.id),false);
});

test('Codex 注入写前离房，明确未提交的旧回调不得覆盖后继预约',async t=>{
  const f=setup(t),message=f.send(f.c,'未出线',f.x,true),copy=f.delivery(message.id);
  const setting='codexDirect:'+f.x.id,replacement={scope:'新预约',attempts:[]};
  f.transport.inject=async()=>{
    f.store.rooms.leave(f.room.id,f.x.id);
    f.store.setSetting(setting,replacement);
    throw new DeliveryError('room_route_changed','原窗口已离房');
  };
  f.runtime.poll({only:f.x.id});await settle(f.runtime);
  assert.equal(f.store.rooms.delivery(copy)?.state,'unknown');
  assert.deepEqual(f.store.setting(setting),replacement);
  assert.equal(f.continuations(),0);
});

test('没有当前房间时，协调器仍按原令牌核验已排队的 Codex 回执，不把普通历史用于未知或确认轮次',t=>{
  const f=setup(t),runtime=brokerRuntime(f),queued=f.send(f.c,'旧队列'),unknown=f.send(f.c,'旧未知');
  const token=runtime.received({host:'codex',sessionId:f.x.sessionId!,callId:'原取件'},f.x);
  assert.ok('room_receipt'in token&&token.room_receipt);
  const member=f.delivery(queued.id).membershipId;
  f.store.rooms.transition(f.delivery(queued.id),'runtimeQueued');
  f.store.rooms.leave(f.room.id,f.x.id);
  const observed=t.mock.method(lifecycle(f.broker).codexRecycle,'observeDeliveredTurn');
  const endpoint=f.endpoint(f.x.id);
  for(const messageId of [queued.id,unknown.id]){
    f.codex.emit('contextObserved',{sessionId:f.x.sessionId,address:endpoint.address,runtime:endpoint,
      roomReceipt:token.room_receipt,messageId,turnId:'已结束轮次',itemId:'原生输出'});
  }
  assert.equal(f.store.rooms.delivery({messageId:queued.id,membershipId:member})?.state,'contextObserved');
  assert.equal(f.store.rooms.delivery({messageId:unknown.id,membershipId:member})?.state,'unknown');
  assert.equal(observed.mock.callCount(),0);
});

test('真实 Codex 注入等待连接时撤销授权，未出线的原文可以结算为未提交',async t=>{
  const f=setup(t),adapter=new CodexAdapter(f.broker.config,f.broker.home),entered=deferred<void>(),resume=deferred<void>();
  let wireCalls=0,authorized=true;
  const rpc=new RpcClient(()=>{wireCalls++;},()=>{});
  t.after(()=>{rpc.close();adapter.close();});
  t.mock.method(adapter as any,'attachThread',async()=>{entered.resolve();await resume.promise;return rpc;});
  const operation=adapter.inject(f.x,f.endpoint(f.x.id),'real-wire','{}',()=>{
    if(!authorized)throw new DeliveryError('room_route_changed','窗口曾重新登记。');
  });
  void operation.catch(()=>{});
  await entered.promise;
  authorized=false;
  resume.resolve();
  await assert.rejects(operation,{code:'room_route_changed',uncertain:false});
  assert.equal(wireCalls,0);
});

test('房间 Claude 的原生设置进行时暂缓收件箱写入，主动取件仍可用，回执缺报也会恢复投递',async t=>{
  const f=setup(t),runtime=brokerRuntime(f),peer=f.store.updatePeer(f.c.id,{owner:'nxbridge'});
  const release=deferred<void>(),entered=deferred<void>();
  f.broker.profiles.set(peer,{model:'new',effort:'high'});
  f.broker.adapters.claude.setProfile=async(_peer,_ep,_profile,_guard,options)=>{
    options?.beforeSubmit?.();entered.resolve();await release.promise;return {model:'new'};
  };
  const change=f.broker['profileCoordination'].synchronize(peer.id);
  await entered.promise;
  const original=f.send(f.x,'settings',peer);
  try{
    runtime.poll({only:peer.id});await settle(runtime);
    assert.equal(f.delivery(original.id,peer).attempts,0);
    assert.equal(runtime.hasPickup(peer),true);assert.equal(f.claude.delivered.length,0);
  }finally{release.resolve();await change;}
  await settle(runtime);
  assert.equal(f.broker.profiles.intent(peer)?.submitting,true);
  assert.equal(f.delivery(original.id,peer).attempts,1);assert.equal(f.claude.delivered.length,1);
});

test('Claude 回执地址冲突发生在领取前，只向本次发件人说明原编号和位置，送达后撤销',async t=>{
  const f=setup(t),message=f.send(f.x,'socket',f.c),other=f.send(f.y,'other',f.c);
  f.claude.fail=new DeliveryError('reply_socket_conflict','Claude 回执套接字地址已被其他文件占用：/isolated/test.sock');
  f.runtime.poll();await settle(f.runtime);
  const health=(f.broker as any).runtimeHealth;
  const notice=(peer:Peer)=>f.broker.deliveryHealth.peek(f.room.id,peer.id,false,n=>n.kind?.endsWith(':reply_socket_conflict')===true)[0];
  health.refreshRoomNotices();
  const own=notice(f.x)!;
  assert.ok(own.message.includes(message.id));assert.match(own.message,/\/isolated\/test.sock/);
  assert.ok(!own.message.includes(other.id));assert.equal(own.wake,false);
  assert.equal(notice(f.y),undefined);
  const [publicView]=f.broker['runtimeHealth'].incidentViews([f.c.id]);
  assert.equal(publicView?.code,'reply_socket_conflict');
  assert.ok(!JSON.stringify(publicView).includes(message.id));assert.doesNotMatch(JSON.stringify(publicView),/isolated/);
  const copy=f.delivery(message.id,f.c);assert.equal(copy.attempts,0);
  f.store.rooms.transition(copy,'contextObserved');health.refreshRoomNotices();
  assert.equal(notice(f.x),undefined);
});

test('Claude 房间原生回执先到时，迟到的超时不能复活投递故障或推迟下一份原文',async t=>{
  const f=setup(t),message=f.send(f.x,'先到的回执',f.c),ep=f.endpoint(f.c.id);
  f.broker.incidents.failed(f.c,ep,new DeliveryError('timeout','先前故障'));
  f.claude.deliver=async(_peer,_endpoint,wire:DeliveryMessage)=>{
    if(await wire.beforeSubmit!()){
      const receipt=roomInboxReceipt(wire.roomHeader!)!;
      f.runtime.observed(f.c,{...receipt,turnId:'本轮',itemId:'原文'},{sessionId:f.c.sessionId!,epoch:ep.epoch});
    }
    throw new DeliveryError('timeout','传输迟到',true);
  };
  f.runtime.poll({only:f.c.id});await settle(f.runtime);
  assert.equal(f.delivery(message.id,f.c).state,'contextObserved');
  assert.equal(f.broker.incidents.current(f.c,ep)?.state,'recovering');
  assert.equal(f.store.setting('roomDeliveryStatus:'+f.c.id),undefined);
});

test('离线恢复任务失败时不能给刚登记的房间线路设置故障和重试时间',async t=>{
  let recoveries=0;
  const f=setup(t,{recover:async()=>{
    recoveries++;
    f.store.saveEndpoint(ep);
    throw new DeliveryError('timeout','离线期间的恢复请求失败');
  }});
  const ep=f.endpoint(f.c.id);
  f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'offline'});f.store.deactivate(f.c.id);
  f.send(f.x,'离线恢复',f.c);
  f.runtime.poll({only:f.c.id});await settle(f.runtime);
  assert.equal(recoveries,1);
  assert.equal(f.store.setting('roomDeliveryStatus:'+f.c.id),undefined);
  assert.equal(f.store.setting('runtimeIncident:'+f.c.id),undefined);
});

test('Claude 写前整批领取冲突只重算一次，已领取且写入未确认时不重送',async t=>{
  const f=setup(t),first=f.send(f.x,'first',f.c),second=f.send(f.x,'second',f.c);
  const claim=f.store.rooms.claim.bind(f.store.rooms);let calls=0,writes=0;
  t.mock.method(f.store.rooms,'claim',(...args:Parameters<typeof claim>)=>{
    if(args[0].messageId===second.id&&args[0].membershipId===f.delivery(second.id,f.c).membershipId&&++calls===1)return false;
    return claim(...args);
  });
  f.claude.deliver=async(_peer,_endpoint,wire:DeliveryMessage)=>{
    assert.equal(await wire.beforeSubmit!(),true);
    writes++;
    throw new DeliveryError('room_claim_changed','写入结果未确认',true);
  };
  f.runtime.poll();await settle(f.runtime);
  assert.equal(calls,2);assert.equal(writes,1);
  for(const message of [first,second]){
    const copy=f.delivery(message.id,f.c);
    assert.equal(copy.attempts,1);assert.equal(copy.state,'unknown');
  }
});

test('Claude 写入期限已到时不再领取房间原文，提交前存储锁冲突可安全重试',async t=>{
  const f=setup(t),message=f.send(f.x,'expired',f.c);
  f.claude.deliver=async(_peer,_endpoint,wire:DeliveryMessage)=>{
    await wire.beforeSubmit!(performance.now()-1);
    return{state:'expired',evidence:'写入期限已过'};
  };
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.delivery(message.id,f.c).attempts,0);
  const {StorageBusyError}=await import('../storage/storage-errors.js');
  f.claude.deliver=async(_peer,_endpoint,wire:DeliveryMessage)=>{
    await wire.beforeSubmit!();
    throw new StorageBusyError('inbox.beforeSubmit','enqueue');
  };
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.delivery(message.id,f.c).attempts,1);
  assert.equal(f.delivery(message.id,f.c).state,'accepted');
});

test('Claude 先渲染原文，再于真实写前共同领取，已核验单个封套可结清所含全部原文',async t=>{
  let available=false;
  const f=setup(t,{body:message=>{if(!available)throw new DeliveryError('ref_missing','原引用暂不可展开。');return message.body;}});
  const a=f.send(f.x,'first',f.c),b=f.send(f.x,'second',f.c);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.delivery(a.id,f.c).attempts,0);assert.equal(f.claude.delivered.length,0);
  for(const peer of [f.x,f.c,f.y])f.store.setSetting('roomDeliveryStatus:'+peer.id,null);
  available=true;f.runtime.poll();await settle(f.runtime);
  const wire=f.claude.delivered[0] as DeliveryMessage;
  assert.equal(f.claude.delivered.length,1);assert.match(wire.body,/原文 first[\s\S]*原文 second/);
  const [preamble,header]=wire.roomHeader!.split('\n');
  assert.equal(preamble,'[nxbridge batch count=2 message_ids='+a.id+','+b.id+']');
  const envelope=roomInboxReceipt(header!)!;
  assert.ok(envelope);
  assert.equal(roomInboxReceipt('原文\n'+wire.roomHeader),undefined);
  assert.equal(f.delivery(a.id,f.c).state,'runtimeQueued');assert.equal(f.delivery(b.id,f.c).state,'runtimeQueued');
  assert.equal(f.runtime.observed(f.c,{...envelope,turnId:'native-turn',itemId:'inbox-item'},
    {sessionId:f.c.sessionId!,epoch:f.endpoint(f.c.id).epoch,wholeBatch:true,messageIds:[b.id,a.id]}),true);
  assert.equal(f.delivery(a.id,f.c).state,'contextObserved');assert.equal(f.delivery(b.id,f.c).state,'runtimeQueued');
  assert.equal(f.runtime.observed(f.c,{...envelope,turnId:'native-turn',itemId:'inbox-item'},
    {sessionId:f.c.sessionId!,epoch:f.endpoint(f.c.id).epoch,wholeBatch:true,messageIds:[a.id,b.id]}),true);
  assert.equal(f.delivery(a.id,f.c).state,'contextObserved');assert.equal(f.delivery(b.id,f.c).state,'contextObserved');
});

test('Claude 入队、待放行和拒收分别记账，只有进入上下文才提交同批通知',async t=>{
  const notice:RuntimeNotice={id:'accompanying-notice',message:'随房间原文提交',state:'pending'};
  let noticeState:RuntimeNotice['state']='pending';
  const f=setup(t,{
    notices:peer=>peer.host==='claude'&&noticeState==='pending'?[notice]:[],
    prepareNotice:()=>{noticeState='unknown';return notice;},noticeOutcome:(_peer,_id,state)=>{noticeState=state;},
  });
  const a=f.send(f.x,'first-stage',f.c,true),b=f.send(f.x,'second-stage',f.c);
  f.runtime.poll();await settle(f.runtime);
  const wire=f.claude.delivered[0] as DeliveryMessage;
  const envelope=roomInboxReceipt(wire.roomHeader!.split('\n')[1]!)!;
  const route={sessionId:f.c.sessionId!,epoch:f.endpoint(f.c.id).epoch};
  const batch={...route,wholeBatch:true,messageIds:[a.id,b.id]};
  const copies=()=>[a.id,b.id].map(id=>f.delivery(id,f.c).state);
  assert.deepEqual(copies(),['runtimeQueued','runtimeQueued']);
  assert.equal(noticeState,'unknown');
  assert.equal(f.runtime.observed(f.c,envelope,{...batch,stage:'runtimeQueued'}),true);
  assert.equal(f.runtime.observed(f.c,envelope,{...batch,stage:'held',durable:true}),false);
  assert.equal(f.runtime.observed(f.c,envelope,{...batch,stage:'held'}),true);
  assert.deepEqual(copies(),['held','held']);
  assert.deepEqual(f.store.rooms.owedReplies(f.room.id,f.c.id,[f.x.id]),[a.id]);
  assert.equal(noticeState,'unknown');
  assert.equal(f.runtime.observed(f.c,envelope,batch),false);
  assert.equal(f.runtime.observed(f.c,{...envelope,turnId:'real-turn',itemId:'appended'},batch),true);
  assert.deepEqual(copies(),['contextObserved','contextObserved']);
  assert.equal(noticeState,'submitted');

  const deliver=f.claude.deliver.bind(f.claude);
  t.mock.method(f.claude,'deliver',async(...args:Parameters<typeof deliver>)=>({...await deliver(...args),state:'unknown'}));
  const rejected=f.send(f.x,'refused-stage',f.c,true);
  f.runtime.poll();await settle(f.runtime);
  const nextWire=f.claude.delivered[1] as DeliveryMessage;
  const refusal=roomInboxReceipt(nextWire.roomHeader!)!;
  assert.equal(f.delivery(rejected.id,f.c).state,'unknown');
  assert.equal(f.runtime.observed(f.c,refusal,{...route,stage:'runtimeQueued'}),true);
  assert.equal(f.delivery(rejected.id,f.c).state,'runtimeQueued');
  assert.equal(f.runtime.observed(f.c,refusal,{...route,stage:'refused'}),true);
  assert.equal(f.runtime.observed(f.c,refusal,{...route,stage:'runtimeQueued'}),false);
  assert.equal(f.delivery(rejected.id,f.c).state,'refused');
  assert.equal(f.delivery(rejected.id,f.c).repliedAt,null);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.claude.delivered.length,2);
  assert.equal(f.delivery(rejected.id,f.c).attempts,1);
});

test('R1 回归：Claude 纯通知整批携带两条通知时，只传首通知 ID 也能把两条通知全部结算为 submitted',async t=>{
  const n1:RuntimeNotice={id:'notice-only-1',message:'行动通知一',state:'pending',wake:true};
  const n2:RuntimeNotice={id:'notice-only-2',message:'行动通知二',state:'pending',wake:true};
  const outcomes=new Map<string,RuntimeNotice['state']>([[n1.id,'pending'],[n2.id,'pending']]);
  const f=setup(t,{
    notices:peer=>peer.host==='claude'?[n1,n2].filter(n=>outcomes.get(n.id)==='pending'):[],
    prepareNotice:(_peer,id)=>{const n=id===n1.id?n1:id===n2.id?n2:undefined;if(n)outcomes.set(n.id,'unknown');return n;},
    noticeOutcome:(_peer,id,state)=>{outcomes.set(id,state);},
  });
  f.store.saveEndpoint({...f.endpoint(f.c.id),modVersion:'fixture',nativeInbound:{policy:'accept',observedAt:Date.now()}});
  f.runtime.poll();await settle(f.runtime);
  const wire=f.claude.delivered[0] as DeliveryMessage;
  assert.ok(wire?.roomHeader);
  const envelope=roomInboxReceipt(wire.roomHeader)!;
  assert.ok(envelope);
  assert.equal(outcomes.get(n1.id),'unknown');
  assert.equal(outcomes.get(n2.id),'unknown');

  assert.equal(f.runtime.observed(f.c,{...envelope,turnId:'notice-turn',itemId:'notice-item'},
    {sessionId:f.c.sessionId!,epoch:f.endpoint(f.c.id).epoch,wholeBatch:true,messageIds:[n1.id]}),true);
  assert.equal(outcomes.get(n1.id),'submitted');
  assert.equal(outcomes.get(n2.id),'submitted');
});

test('信息通知等原文带入同一原生结果，行动通知单独唤醒时不生成假房间消息',async t=>{
  const facts=new Map<string,RuntimeNotice>(),outcomes=new Map<string,RuntimeNotice['state']>();
  const f=setup(t,{
    allowed:peer=>peer.sessionId==='x',
    notices:()=>[...facts.values()].filter(notice=>!outcomes.has(notice.id)||outcomes.get(notice.id)==='pending'),
    prepareNotice:(_peer,id)=>{const notice=facts.get(id);if(notice)outcomes.set(id,'unknown');return notice;},
    noticeOutcome:(_peer,id,state)=>outcomes.set(id,state),noticeCanContinue:(_peer,id)=>facts.get(id)?.wake===true,
  });
  facts.set('info',{id:'info',state:'pending',message:'仅供观察',wake:false});
  f.runtime.poll();await settle(f.runtime);assert.equal(f.wires.length,0);
  const message=f.send(f.c,'with-fact');f.runtime.poll();await settle(f.runtime);
  const data=JSON.parse(f.wires[0]!.output as string);
  assert.deepEqual(data.notices.map((notice:{notice_id:string})=>notice.notice_id),['info']);
  assert.equal(outcomes.get('info'),'submitted');assert.equal(f.delivery(message.id).state,'contextObserved');
  facts.set('please-act',{id:'please-act',state:'pending',message:'需要当前人工作答',wake:true});
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.continuations(),2);assert.equal(outcomes.get('please-act'),'submitted');
  assert.equal(f.store.rooms.history(f.room.id).length,1);
  assert.deepEqual(JSON.parse(f.wires[1]!.output as string).messages,[]);
});

test('Claude 启动受限但没有预约或恢复记录接管时，投递按原间隔重查',async t=>{
  let attempts=0;
  const f=setup(t,{launchHeld:()=>false,recover:async()=>{
    attempts++;throw new DeliveryError('claude_bypass_root_unsupported','当前启动条件不允许');
  }});
  f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'offline'});f.store.deactivate(f.c.id);
  const work=f.send(f.x,'wait-for-launch',f.c);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const poll=async()=>{f.runtime.poll();await settle(f.runtime);};
  await poll();t.mock.timers.tick(9999);await poll();assert.equal(attempts,1);
  t.mock.timers.tick(1);await poll();assert.equal(attempts,2);
  assert.equal(f.delivery(work.id,f.c).attempts,0);
  assert.equal(f.store.events().filter(row=>row.type==='room.delivery.failed').length,1);
});

test('派工作业排入微任务后开始排空，不再为新原文恢复后台',async t=>{
  let recoveries=0;
  const f=setup(t,{allowed:peer=>peer.sessionId==='x',recover:async()=>{recoveries++;}});
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});f.store.deactivate(f.x.id);
  const work=f.send(f.c,'before-drain');
  f.runtime.poll();f.runtime.drain(true);await settle(f.runtime);
  assert.equal(recoveries,0);assert.equal(f.delivery(work.id).attempts,0);
  f.runtime.drain(false);f.runtime.poll();await settle(f.runtime);
  assert.equal(recoveries,1);
});

for(const host of ['claude','codex'] as const)test('排空保留当前用户请求的兜底通知，原文和其他通知仍排队：'+host,async t=>{
  const session=host==='claude'?'c':'x',facts=new Map<string,RuntimeNotice>(),outcomes=new Map<string,RuntimeNotice['state']>();
  const f=setup(t,{
    allowed:peer=>peer.sessionId===session,
    notices:(_peer,_endpoint,draining)=>[...facts.values()].filter(notice=>
      (!outcomes.has(notice.id)||outcomes.get(notice.id)==='pending')&&(!draining||notice.kind==='room:native_user')),
    prepareNotice:(_peer,id)=>{const notice=facts.get(id);if(notice)outcomes.set(id,'unknown');return notice;},
    noticeOutcome:(_peer,id,state)=>outcomes.set(id,state),noticeCanContinue:()=>true,
  });
  const recipient=host==='claude'?f.c:f.x,sender=host==='claude'?f.x:f.c,work=f.send(sender,'queued-work',recipient);
  if(host==='claude')f.store.saveEndpoint({...f.endpoint(recipient.id),modVersion:'fixture',nativeInbound:{policy:'accept',observedAt:Date.now()}});
  facts.set('ordinary',{id:'ordinary',kind:'room:member_joined',state:'pending',message:'普通提醒',wake:true});
  f.runtime.drain(true);f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length+f.claude.delivered.length,0);
  facts.set('approval',{id:'approval',kind:'room:native_user',state:'pending',message:'当前轮次的用户请求',wake:true});
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.delivery(work.id,recipient).state,'accepted');assert.equal(f.delivery(work.id,recipient).attempts,0);
  const wire=host==='claude'?f.claude.delivered[0]!.body:JSON.stringify(f.wires[0]!.output);
  assert.match(wire,/当前轮次的用户请求/);assert.doesNotMatch(wire,/原文 queued-work|普通提醒/);
  assert.equal(outcomes.has('ordinary'),false);
  f.runtime.drain(false);f.runtime.poll();await settle(f.runtime);
  assert.equal(f.delivery(work.id,recipient).attempts,1);
});

type WakeWork='none'|'progress'|'addressed'|'backlog';
function wakeFixture(t:TestContext,host:'claude'|'codex',work:WakeWork,options:Partial<RoomRuntimePorts>={}){
  const receiverSession=host==='claude'?'c':'x';
  let actionable=true,noticeState:RuntimeNotice['state']='pending';

  const notice=():RuntimeNotice=>({id:'joined',state:noticeState,message:actionable?'成员加入\n需要用户处理':'成员加入',
    wake:actionable,componentIds:actionable?['joined','native-request']:['joined']});
  const f=setup(t,{
    allowed:peer=>peer.sessionId===receiverSession,
    notices:peer=>peer.sessionId===receiverSession&&noticeState==='pending'?[notice()]:[],
    prepareNotice:(_peer,id)=>{if(id!=='joined'||noticeState!=='pending')return;const prepared=notice();noticeState='unknown';return prepared;},
    noticeOutcome:(_peer,id,state)=>{assert.equal(id,'joined');noticeState=state;},
    noticeCanContinue:(_peer,id)=>id==='joined'&&actionable,
    ...options,
  });
  const receiver=host==='claude'?f.c:f.x,sender=host==='claude'?f.x:f.c;
  const originals=[];
  if(work==='addressed')originals.push(f.send(sender,'addressed',receiver));
  if(work==='progress'||work==='backlog'){
    const count=work==='backlog'&&host==='codex'?16:1;
    for(let index=0;index<count;index++)originals.push(f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,
      senderId:sender.id,callId:'progress-'+index,body:'被动进展 '+index,intent:'progress',
      addressees:[{peerId:receiver.id,replyRequired:false}]}).message);
    if(work==='backlog')originals.push(f.send(f.y,'later-addressed',receiver));
  }
  return{...f,receiver,originals,loseWake:()=>{actionable=false;},noticeState:()=>noticeState};
}

for(const work of ['none','progress','addressed','backlog'] as const)test('Claude 写入前行动通知消失时重新核对原文唤醒资格：'+work,async t=>{
  const f=wakeFixture(t,'claude',work),deliver=f.claude.deliver.bind(f.claude);
  t.mock.method(f.claude,'deliver',async(...args:Parameters<typeof deliver>)=>{f.loseWake();return deliver(...args);});
  f.runtime.poll();await settle(f.runtime);
  const expected=work==='addressed'||work==='backlog';
  assert.equal(f.claude.delivered.length,Number(expected));
  if(expected){
    assert.match(f.claude.delivered[0]!.body,/成员加入/);
    assert.doesNotMatch(f.claude.delivered[0]!.body,/需要用户处理/);
  }else{
    assert.equal(f.noticeState(),'pending');
    for(const original of f.originals)assert.equal(f.delivery(original.id,f.receiver).state,'accepted');
  }
});

test('嵌入式 Codex 真正提交唤醒前拒绝仅剩被动通知的批次',async t=>{
  let wakes=0;
  const f=wakeFixture(t,'codex','none',{wakeCodex:async(_peer,_endpoint,guard,[anchor])=>{f.loseWake();if(guard(anchor!))wakes++;return true;}});
  f.store.saveEndpoint({...f.endpoint(f.receiver.id),mode:'embedded'});
  f.runtime.poll();await settle(f.runtime);
  assert.equal(wakes,0);
  assert.equal(f.noticeState(),'pending');
});

for(const timing of ['prepare','inject'] as const)for(const work of ['none','progress','addressed','backlog'] as const)
test('Codex 注入前行动通知消失时只保留仍有唤醒依据的提交：'+timing+'/'+work,async t=>{
  const f=wakeFixture(t,'codex',work),read=f.transport.injectionState.bind(f.transport),inject=f.transport.inject.bind(f.transport);
  if(timing==='prepare')t.mock.method(f.transport,'injectionState',async(...args:Parameters<typeof read>)=>{f.loseWake();return read(...args);});
  else t.mock.method(f.transport,'inject',async(...args:Parameters<typeof inject>)=>{f.loseWake();return inject(...args);});
  f.runtime.poll();await settle(f.runtime);
  const expected=work==='addressed'||work==='backlog';
  assert.equal(f.wires.length,Number(expected));
  assert.equal(f.continuations(),Number(expected));
  if(!expected){
    assert.equal(f.noticeState(),'pending');
    for(const original of f.originals){
      const delivery=f.delivery(original.id,f.receiver);
      assert.equal(delivery.state,'accepted');assert.equal(delivery.attempts,0);assert.equal(delivery.error,null);
    }
  }
});

for(const work of ['progress','addressed'] as const)test('Codex 注入已经落盘后按当前唤醒依据决定是否续跑：'+work,async t=>{
  const f=wakeFixture(t,'codex',work),inject=f.transport.inject.bind(f.transport);
  t.mock.method(f.transport,'inject',async(...args:Parameters<typeof inject>)=>{await inject(...args);f.loseWake();});
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,1);
  assert.equal(f.delivery(f.originals[0]!.id,f.receiver).state,'contextObserved');
  assert.equal(f.continuations(),Number(work==='addressed'));
  assert.equal(CodexDirectDelivery.pending(f.store,f.receiver.id),false);
});

test('Codex 写入前正常取消恢复先前的尝试次数和诊断，不留下失败',async t=>{
  const f=wakeFixture(t,'codex','progress'),original=f.originals[0]!,beforeKey={messageId:original.id,membershipId:f.store.rooms.membership(f.room.id,f.receiver.id)!.id};
  f.store.rooms.claim(beforeKey,'old-epoch',0);
  f.store.rooms.transition(beforeKey,'accepted',{evidence:'先前证据',error:'先前诊断'});
  const before=f.store.rooms.delivery(beforeKey)!,inject=f.transport.inject.bind(f.transport);
  t.mock.method(f.transport,'inject',async(...args:Parameters<typeof inject>)=>{f.loseWake();return inject(...args);});
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,0);assert.deepEqual(f.store.rooms.delivery(beforeKey),before);
  assert.equal(CodexDirectDelivery.pending(f.store,f.receiver.id),false);
});

for(const loss of ['before-submit','before-retry'] as const)test('Codex 续跑未提交后失去唤醒依据，不再重试：'+loss,async t=>{
  const f=wakeFixture(t,'codex','progress'),started=f.transport.continueInjected.bind(f.transport);
  let attempts=0;
  t.mock.method(f.transport,'continueInjected',async(...args:Parameters<typeof started>)=>{
    if(++attempts===1){
      if(loss==='before-submit')f.loseWake();
      else throw new DeliveryError('fixture_unsubmitted','原生续跑未提交',false);
    }
    return started(...args);
  });
  f.runtime.poll();await settle(f.runtime);
  assert.equal(attempts,1);
  assert.equal(CodexDirectDelivery.pending(f.store,f.receiver.id),loss==='before-retry');
  f.loseWake();
  const expired=Date.now()+31_000;
  t.mock.method(Date,'now',()=>expired);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,1);
  assert.equal(attempts,1);
  assert.equal(f.continuations(),0);
  assert.equal(CodexDirectDelivery.pending(f.store,f.receiver.id),false);
});

test('点名工作、全员和管理信立即唤醒，话题首条、发布历史和未点名结案不会单独唤醒旁观者',t=>{
  const f=fixture(t),other=f.store.register(registration('codex','other')),rooms=f.broker.enableRooms();
  const room=f.store.rooms.create([f.c.id,f.x.id,other.id]),actor={host:'codex' as const,sessionId:'x',callId:'first'};
  const root=rooms.send({actor,to:'other',message:'话题开始'}).message;
  const observer=(messageId:string)=>f.store.rooms.pendingGroupActivity(f.c.id).find(value=>value.message.id===messageId)!;
  const wakes=(id:string,peer=f.c)=>roomWakeWork(f.store,f.store.rooms.pendingGroupActivity(peer.id)).some(activity=>activity.message.id===id);
  assert.equal(wakes(root.id),false);
  assert.equal(wakes(root.id,other),true);
  const quiet=rooms.send({actor:{...actor,callId:'progress'},to:'other',message:'继续交流',in_reply_to:root.id,intent:'progress'}).message;
  assert.equal(observer(quiet.id),undefined);
  const bare=rooms.send({actor:{...actor,callId:'another'},to:'other',message:'旁听信息',intent:'progress'}).message;
  assert.equal(wakes(bare.id),false);
  const unlinked=rooms.send({actor:{...actor,callId:'unlinked'},message:'默认向全体发布的新话题',intent:'progress'}).message;
  assert.equal(unlinked.inReplyTo,null);assert.equal(unlinked.broadcast,true);
  assert.equal(wakes(unlinked.id),true);
  const op=rooms.send({actor:{...actor,callId:'control'},to:'op',message:'用户调整范围'}).message;
  assert.equal(wakes(op.id),true);
  assert.equal(observer(quiet.id),undefined);
  const release=rooms.send({actor:{...actor,callId:'release'},to:'all',in_reply_to:root.id,message:'发布原文'}).message;
  assert.equal(wakes(release.id),true);
  assert.equal(wakes(quiet.id),false);
  const close=f.store.rooms.accept({roomId:room.id,expectedRevision:f.store.rooms.room(room.id)!.revision,
    senderId:f.x.id,callId:'close-fixture',body:'话题已结案',intent:'close',broadcast:true,addressees:[]}).message;
  assert.equal(wakes(close.id),false);
  assert.ok(room.id);
});

test('旁观成员持续空闲，最早原文满半小时后巡检唤醒一次，按进入顺序收取积压',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10_000_000});
  const f=setup(t,{allowed:peer=>peer.sessionId==='y'});
  const oldest=f.send(f.c,'old-passive');
  t.mock.timers.tick(10*60_000);
  const recent=[f.send(f.c,'new-passive-1'),f.send(f.c,'new-passive-2')];
  t.mock.timers.tick(20*60_000-1);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,0);
  assert.equal(f.delivery(oldest.id,f.y).state,'accepted');
  t.mock.timers.tick(1);
  f.runtime.poll();await settle(f.runtime);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,1);
  assert.equal(f.continuations(),1);
  assert.deepEqual(f.receipts.map(receipt=>receipt.messageId),[oldest,...recent].map(message=>message.id));
});

test('旁观条数只算当前可领取副本，暂停和原生忙碌解除后才直投续跑',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10_000_000});
  const f=setup(t,{allowed:peer=>peer.sessionId==='y'});
  const sendProgress=(callId:string,peer:Peer,defer=false)=>f.store.rooms.accept({roomId:f.room.id,
    expectedRevision:f.store.rooms.room(f.room.id)!.revision,senderId:f.c.id,callId,body:'进展 '+callId,
    intent:'progress',addressees:[{peerId:peer.id,replyRequired:false}],
    ...(defer?{topic:{id:'deferred-progress'},deferredMembershipIds:[f.store.rooms.membership(f.room.id,f.y.id)!.id]}:{})}).message;
  const old=f.send(f.c,'left-behind');
  f.store.rooms.leave(f.room.id,f.y.id);
  f.store.rooms.join(f.room.id,f.y.id);
  const visible=Array.from({length:6},(_,i)=>sendProgress('passive-'+i,f.x));
  const deferred=sendProgress('deferred',f.x,true);
  const unknown=sendProgress('old-unknown',f.x),copy=f.delivery(unknown.id,f.y);
  assert.ok(f.store.rooms.claim(copy,'stale-route'));
  assert.ok(f.store.rooms.transition(copy,'unknown'));
  const addressedProgress=sendProgress('quiet-addressed',f.y);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,0);
  f.store.updatePeer(f.y.id,{state:'busy'});
  const seventh=sendProgress('passive-seventh',f.x);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,0);
  f.store.updatePeer(f.y.id,{state:'ready'});
  f.store.rooms.setPaused(f.room.id,true);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,0);
  f.store.rooms.setPaused(f.room.id,false);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,1);
  assert.equal(f.continuations(),1,'本批原文已领取后仍保留精确的续跑依据');
  assert.deepEqual(f.receipts.map(receipt=>receipt.messageId),[...visible,addressedProgress,seventh].map(message=>message.id));
  assert.equal(f.delivery(deferred.id,f.y).eligibility,'deferred');
  assert.equal(f.delivery(unknown.id,f.y).state,'unknown');
  assert.equal(f.store.rooms.deliveryFor(old.id,f.y.id),undefined);
});

test('旁观续跑重试只认可同一个原生批次的当前领取证明',async t=>{
  type Claim={attempts:number;epoch:string};
  type Token={id:string;anchor:string};
  type Source={id:string;expected?:Claim;roomReceipt?:Token};
  type Batch={id:string;epoch:string;sessionId:string;transport:'codex';claims:{id:string;claim:Claim}[]};
  for(const proof of ['同一批次','分属两批','缺少领取证明','旧尝试编号'] as const)await t.test(proof,async sub=>{
    sub.mock.timers.enable({apis:['Date'],now:10_000_000});
    const f=setup(sub,{allowed:peer=>peer.sessionId==='y'}),start=f.transport.continueInjected.bind(f.transport);
    let attempts=0;
    sub.mock.method(f.transport,'continueInjected',async(...args:Parameters<typeof start>)=>{
      if(++attempts===1){args[3]?.();throw new DeliveryError('fixture_unsubmitted','原生续跑未提交',false);}
      return start(...args);
    });
    const originals=Array.from({length:7},(_,i)=>f.send(f.c,'passive-retry-'+i));
    f.runtime.poll();await settle(f.runtime);
    assert.equal(attempts,1);
    assert.equal(f.wires.length,1);
    assert.ok(originals.every(message=>f.delivery(message.id,f.y).state==='contextObserved'));
    const membership=f.store.rooms.membership(f.room.id,f.y.id)!.id,setting='codexDirect:'+f.y.id;
    const reservation=f.store.setting<{continuation:{sources:Source[]}}>(setting)!;
    const source=reservation.continuation.sources[0]!,token=source.roomReceipt!;
    const batchSetting='roomBatch:'+token.anchor;
    const batch=f.store.setting<Record<string,Batch>>(batchSetting)![membership]!;
    assert.deepEqual(source.expected,batch.claims.find(entry=>entry.id===source.id)!.claim);
    assert.deepEqual(source.roomReceipt,{id:batch.id,anchor:originals[0]!.id});
    if(proof==='分属两批'){
      reservation.continuation.sources=[batch.claims.slice(0,3),batch.claims.slice(3)].flatMap((claims,index)=>{
        const receipt={id:'independent-batch-'+index,anchor:claims[0]!.id};
        f.store.setSetting('roomBatch:'+receipt.anchor,{[membership]:{...batch,id:receipt.id,claims}});
        return claims.map(({id,claim})=>({id,expected:claim,roomReceipt:receipt}));
      });
    }else if(proof==='缺少领取证明'){
      reservation.continuation.sources=batch.claims.map(({id})=>({id,roomReceipt:token}));
    }else if(proof==='旧尝试编号'){
      batch.claims[0]!.claim.attempts++;
      f.store.setSetting(batchSetting,{[membership]:batch});
    }
    f.store.setSetting(setting,reservation);
    sub.mock.timers.tick(31_000);
    f.runtime.poll();await settle(f.runtime);
    assert.equal(attempts,proof==='同一批次'?2:1);
    assert.equal(f.continuations(),proof==='同一批次'?1:0);
    assert.equal(f.wires.length,1,'已经写入的原文不重投');
  });
});

test('旁观积压超过原生批次大小时，续跑合并本批精确领取与其余待投递副本',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10_000_000});
  const f=setup(t,{allowed:peer=>peer.sessionId==='y',passiveWakePolicy:()=>({passiveWakeMinutes:30,passiveWakeMessages:17})});
  const originals=Array.from({length:17},(_,index)=>f.send(f.c,'passive-batch-prefix-'+index));
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,1);
  assert.equal(f.continuations(),1);
  assert.deepEqual(f.receipts.map(receipt=>receipt.messageId),originals.slice(0,16).map(message=>message.id));
  assert.equal(f.delivery(originals[16]!.id,f.y).state,'accepted');
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,1);
  t.mock.timers.tick(30*60_000);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,2);
  assert.equal(f.continuations(),2);
  assert.deepEqual(f.receipts.map(receipt=>receipt.messageId),originals.map(message=>message.id));
});

test('Codex 已注入的普通进展不能靠授权前到达的旁观积压另开续跑',async t=>{
  const f=wakeFixture(t,'codex','progress'),start=f.transport.continueInjected.bind(f.transport);
  let inserted=false;
  t.mock.method(f.transport,'continueInjected',async(...args:Parameters<typeof start>)=>{
    if(!inserted){
      inserted=true;f.loseWake();
      for(let i=0;i<7;i++)f.send(f.c,'late-tail-'+i,f.y);
    }
    return start(...args);
  });
  f.runtime.poll();await settle(f.runtime);
  assert.equal(inserted,true);
  assert.equal(f.continuations(),0);
  assert.equal(f.delivery(f.originals[0]!.id).state,'contextObserved');
  assert.equal(f.store.rooms.pendingGroupActivity(f.x.id).length,7);
  assert.equal(f.store.setting('roomPassiveWake:'+f.x.id),undefined);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,2);
  assert.equal(f.continuations(),1);
  assert.equal(f.store.rooms.pendingGroupActivity(f.x.id).length,0);
});

test('Codex 续跑授权前批次凭据失效，后到旁观件须等自身注入后才可续跑',async t=>{
  const f=setup(t,{allowed:peer=>peer.sessionId==='y'}),start=f.transport.continueInjected.bind(f.transport);
  const prefix=Array.from({length:7},(_,i)=>f.send(f.c,'stale-source-'+i));
  let first=true;
  t.mock.method(f.transport,'continueInjected',async(...args:Parameters<typeof start>)=>{
    if(first){
      first=false;f.store.deleteSetting('roomBatch:'+prefix[0]!.id);
      for(let i=0;i<7;i++)f.send(f.c,'after-source-'+i);
    }
    return start(...args);
  });
  f.runtime.poll();await settle(f.runtime);
  assert.equal(first,false);
  assert.equal(f.continuations(),0);
  assert.equal(f.store.setting('roomPassiveWake:'+f.y.id),undefined);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.wires.length,2);
  assert.equal(f.continuations(),1);
  assert.equal(f.store.rooms.pendingGroupActivity(f.y.id).length,0);
});

test('Claude 旁观件按全队达到七件，第一发件人结果未知不吞掉下一发件人的六件',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10_000_000});
  const f=setup(t,{allowed:peer=>peer.sessionId==='c'}),first=f.send(f.x,'sender-x',f.y);
  const tail=Array.from({length:6},(_,i)=>f.send(f.y,'sender-y-'+i));
  const deliver=f.claude.deliver.bind(f.claude);
  t.mock.method(f.claude,'deliver',async(...args:Parameters<typeof deliver>)=>{
    if(args[2].id===first.id){
      assert.ok(await args[2].beforeSubmit!());
      throw new DeliveryError('fixture_unknown','本次投递结果未知',true);
    }
    return deliver(...args);
  });
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.delivery(first.id,f.c).state,'unknown');
  assert.equal(roomWakeWork(f.store,f.store.rooms.pendingGroupActivity(f.c.id)).length,0);
  tail.push(f.send(f.y,'sender-y-last'));
  assert.equal(roomWakeWork(f.store,f.store.rooms.pendingGroupActivity(f.c.id)).length,7);
  t.mock.timers.tick(10_000);
  const restarted=f.createRuntime();
  restarted.poll();await settle(restarted);
  assert.equal(f.claude.delivered.length,1);
  assert.ok(tail.every(message=>f.delivery(message.id,f.c).state==='runtimeQueued'));
});

test('Claude 写前明确过期的旁观预约可撤销，旧发件人的进展不阻塞不同来源的后续旁观件',async t=>{
  const f=setup(t,{allowed:peer=>peer.sessionId==='c'}),deliver=f.claude.deliver.bind(f.claude);
  const quiet=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,
    senderId:f.x.id,callId:'silent-progress',body:'静默进展',intent:'progress',addressees:[{peerId:f.c.id,replyRequired:false}]}).message;
  const passive=Array.from({length:7},(_,i)=>f.send(f.y,'passive-'+i));
  let attempts=0;
  t.mock.method(f.claude,'deliver',async(...args:Parameters<typeof deliver>)=>{
    if(++attempts===1){
      assert.ok(await args[2].beforeSubmit!());
      return{state:'expired' as const,evidence:'写入前已失效'};
    }
    return deliver(...args);
  });
  f.runtime.poll();await settle(f.runtime);
  assert.ok(passive.every(message=>f.delivery(message.id,f.c).state==='accepted'));
  f.runtime.poll();await settle(f.runtime);
  assert.equal(attempts,2);
  assert.equal(f.delivery(quiet.id,f.c).attempts,0);
  assert.ok(passive.every(message=>f.delivery(message.id,f.c).state==='runtimeQueued'));
});

test('Codex 整个前缀均已有取件通知时，下一批旁观件仍能独立注入和续跑',async t=>{
  const f=setup(t,{allowed:peer=>peer.sessionId==='y'});
  const prior=Array.from({length:16},(_,i)=>f.send(f.c,'covered-'+i));
  assert.ok(new RoomPassiveWake(f.store).admit(f.store.peer(f.y.id),[]));
  const tail=Array.from({length:7},(_,i)=>f.send(f.c,'uncovered-'+i));
  f.runtime.poll();await settle(f.runtime);
  assert.equal(f.continuations(),1);
  assert.deepEqual(f.receipts.map(receipt=>receipt.messageId),tail.map(item=>item.id));
  assert.ok(prior.every(item=>f.delivery(item.id,f.y).state==='accepted'));
  assert.equal(roomWakeWork(f.store,f.store.rooms.pendingGroupActivity(f.y.id)).length,0);
});

test('Codex 一次未知续跑覆盖分别达标的两个已注入批次',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10_000_000});
  const f=setup(t,{allowed:peer=>peer.sessionId==='y'});
  let starts=0;
  t.mock.method(f.transport,'continueInjected',async(...args:Parameters<typeof f.transport.continueInjected>)=>{
    args[3]?.();
    if(++starts===1)throw new DeliveryError('fixture_unsubmitted','第一次续跑未提交',false);
    throw new DeliveryError('fixture_unknown','合并续跑结果未知',true);
  });
  for(const batch of ['first','second']){
    for(let i=0;i<7;i++)f.send(f.c,batch+i);
    f.runtime.poll();await settle(f.runtime);
  }
  assert.equal(f.wires.length,2);
  assert.equal(starts,1);
  t.mock.timers.tick(31_000);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(starts,2);
  const restarted=f.createRuntime();
  t.mock.timers.tick(31_000);
  restarted.poll();await settle(restarted);
  assert.equal(starts,2);
});

test('Codex 旁观续跑已过提交点且结果未知，不重启同批；后到的独立积压仍可触发',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10_000_000});
  const f=setup(t,{allowed:peer=>peer.sessionId==='y'});
  let starts=0;
  t.mock.method(f.transport,'continueInjected',async(...args:Parameters<typeof f.transport.continueInjected>)=>{
    if(starts===0)f.send(f.c,'pending-before-submit');
    args[3]?.();
    if(++starts===1)throw new DeliveryError('uncertain','原生续跑结果未明',true);
    return 'new-turn';
  });
  for(let i=0;i<7;i++)f.send(f.c,'passive-'+i);
  f.runtime.poll();await settle(f.runtime);
  assert.equal(starts,1);
  assert.ok(f.store.setting('roomPassiveWake:'+f.y.id));
  const restarted=f.createRuntime();
  t.mock.timers.tick(31_000);restarted.poll();await settle(restarted);
  assert.equal(starts,1);
  for(let i=0;i<6;i++)f.send(f.c,'fresh-'+i);
  restarted.poll();await settle(restarted);
  assert.equal(starts,2);
  assert.equal(f.broker.turnEnds.roomBudget.status(f.room.id).used,0);
});

test('其他人先满足任一答复，Codex 仍能注入已发布的原件但不凭已结清的任务续跑',async t=>{
  const f=setup(t),{store,c,x,y,room}=f;
  const base={roomId:room.id,expectedRevision:room.revision};
  const task=store.rooms.accept({...base,senderId:c.id,callId:'any',body:'任一人回答',replyPolicy:'any',
    addressees:[x,y].map(peer=>({peerId:peer.id,replyRequired:true}))}).message;
  assert.ok(store.rooms.transition(f.delivery(task.id,y),'contextObserved'));
  store.rooms.accept({...base,senderId:y.id,callId:'answer',body:'已答',inReplyTo:task.id,
    addressees:[{peerId:c.id,replyRequired:false}]});
  assert.equal(store.rooms.replyResolution(f.delivery(task.id)),'satisfied_by_peer');
  f.runtime.poll({only:x.id});await settle(f.runtime);
  assert.equal(f.delivery(task.id).state,'contextObserved');
  assert.equal(f.continuations(),0);
});

for(const active of [false,true])for(const passive of [false,true])
test('Codex 直投取件提示后续跑结果未知，重复 retry 不重开轮且新点名仍可直投，含点名='+active+'，含旁观='+passive,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),runtime=brokerRuntime(f),{broker,store,c,x,room}=f;
  t.mock.method(broker,'pump',async()=>{});
  const poll=async()=>{runtime.poll({only:x.id});await settle(runtime);};
  const starts:string[]=[];
  Object.assign(f.codex,f.transport,{
    continueInjected:async(...[_peer,_endpoint,cause,authorize]:Parameters<typeof f.transport.continueInjected>)=>{
      authorize?.();
      starts.push(cause??'partner');
      if(starts.length===1)throw new DeliveryError('turn_result_unknown','原生续跑结果未知',true);
      return 'fresh-turn';
    }
  });
  const original=f.send(c,'私有任务正文',x,true),copy=f.delivery(original.id);
  assert.ok(store.rooms.claim(copy,f.endpoint(x.id).epoch));
  const before=store.rooms.transition(copy,'unknown',{error:'私有投递诊断'});
  assert.ok(before);

  const work=Array.from({length:passive?7:0},(_,i)=>f.send(c,'旁观-'+i,f.y));
  if(active)work.unshift(f.send(c,'点名',x,true));
  assert.equal(runtime.hasPendingWork(x.id),!!work.length);
  const firstCause=work.length?'partner':'notice';
  const retry=()=>broker.dispatch('retry',{message_id:original.id});
  await retry();
  const [notice]=broker.deliveryHealth.peek(room.id,x.id,false,n=>n.kind==='room:retry_pickup');
  assert.ok(notice);
  await poll();
  assert.deepEqual(starts,[firstCause]);
  assert.equal(broker.deliveryHealth.noticeState(room.id,x.id,notice.id),'submitted');
  assert.equal(f.wires.length,1);
  for(const message of work)assert.equal(f.delivery(message.id).state,'contextObserved');

  if(active){
    const ledger=store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,x.id))!;
    assert.ok(ledger.notices.find(n=>n.id===notice.id)?.retryWake);
    store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,body:'已处理',callId:'answered',
      inReplyTo:work[0]!.id,addressees:[{peerId:c.id,replyRequired:false}]});
    assert.equal(store.rooms.replyResolution(f.delivery(work[0]!.id)),'answered');
  }
  const output=JSON.stringify(f.wires[0]!.output);
  assert.ok(output.includes(original.id));
  assert.match(output,/read_messages/);
  assert.doesNotMatch(output,/私有/);
  await retry();
  t.mock.timers.tick(31_000);
  await poll();
  assert.deepEqual(starts,[firstCause]);
  assert.equal(f.wires.length,1);
  const fresh=f.send(c,'新的点名任务',x,true);
  await poll();
  assert.deepEqual(starts,[firstCause,'partner']);
  assert.equal(f.wires.length,2);
  assert.equal(f.delivery(fresh.id).state,'contextObserved');
  assert.deepEqual(f.delivery(original.id),before);
});

for(const busy of [true,false])test('Codex 未答通知在实际续跑时才扣共享额度，等待者结束时忙碌='+busy,async t=>{
  const f=setup(t),runtime=brokerRuntime(f);
  const {broker,store,c,x,room}=f;
  Object.assign(f.codex,f.transport);
  const original=f.send(x,'waiting',c,true);
  store.rooms.transition(f.delivery(original.id,c),'contextObserved');
  if(busy)store.updatePeer(x.id,{state:'busy'});
  const services=(broker as unknown as {roomServices:RoomServices}).roomServices;
  services.replyDuties.ended(c,'completed');
  store.updatePeer(x.id,{state:'ready'});
  const used=()=>broker.turnEnds.roomBudget.status(room.id).used;
  const inject=f.transport.inject.bind(f.transport);
  t.mock.method(f.codex,'inject',async(...args:Parameters<typeof inject>)=>{
    assert.equal(used(),0);await inject(...args);assert.equal(used(),0);
  });
  runtime.poll({only:x.id});await settle(runtime);
  assert.equal(f.continuations(),busy?0:1);assert.equal(used(),busy?0:1);
  if(busy){
    f.send(c,'ordinary',x);
    runtime.poll({only:x.id});await settle(runtime);
    assert.equal(used(),0);assert.equal(f.continuations(),1);
  }
  assert.match(JSON.stringify(f.wires[0]!.output),/reply still owed/);
  services.replyDuties.ended(c,'completed');
  runtime.poll({only:x.id});await settle(runtime);
  assert.equal(f.continuations(),1);
});

test('托管房间按原会话恢复，无会话、暂停和等待原生接管不会新建后台',async t=>{
  const f=setup(t),coordinator=lifecycle(f.broker),launch=coordinator.prepareRoomMember.bind(coordinator);
  f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'offline'});
  f.store.deactivate(f.c.id);
  await launch(f.store.peer(f.c.id));
  assert.equal(f.claude.woken[0]?.sessionId,f.c.sessionId);
  assert.equal(f.store.peer(f.c.id).sessionId,f.c.sessionId);
  assert.equal(f.claude.created.length,0);
  f.store.updatePeer(f.y.id,{owner:'nxbridge',state:'offline'});
  f.store.deactivate(f.y.id);
  t.mock.method(f.codex,'routeExited',async()=>true);
  await launch(f.store.peer(f.y.id));
  assert.equal(f.codex.ensured,1);
  assert.equal(f.codex.attached.at(-1)?.peer.sessionId,f.y.sessionId);
  f.store.updatePeer(f.y.id,{sessionId:null,state:'offline'});
  await assert.rejects(launch(f.store.peer(f.y.id)),{code:'room_session_required'});
  f.store.rooms.setPaused(f.room.id,true);
  await assert.rejects(launch(f.store.peer(f.c.id)),{code:'room_recovery_held'});
  assert.deepEqual(f.codex.created,[]);
});
