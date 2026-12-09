import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {RoomRuntime,type RoomRuntimePorts} from '../broker/rooms/runtime.js';
import {roomInboxReceipt} from '../broker/rooms/presentation.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {roomShouldWake} from '../broker/rooms/wake-policy.js';
import type {RuntimeNotice} from '../broker/health/contracts.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {CodexAdapter,codexContextReceipts} from '../hosts/codex/adapter.js';
import {CodexDirectDelivery} from '../hosts/codex/codex-direct.js';
import {codexToolOutputReceipts,readCodexHistory,type HistoryReceipt} from '../hosts/codex/codex-history.js';
import type {CodexFunctionOutput,DeliveryMessage} from '../hosts/host-contract.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {DeliveryError} from '../shared/errors.js';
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
      authorize?.();
      wires.push({peerId:peer.id,callId,output});
      for(const receipt of codexToolOutputReceipts(output))
        receipts.push({...receipt,callId,turnId:'active-native-turn',itemId:callId});
    },
    continueInjected:async(_peer,_endpoint,_cause,authorize)=>{authorize?.();return 'injection-turn-'+(++continuations);},
  };
  const runtime=new RoomRuntime(f.store,f.claude,{allowed:()=>true,recover:async()=>{},body:message=>message.body,
    codexDirectCapable:()=>true,codexTransport:()=>transport,wakeCodex:async()=>false,wake:()=>{},...options});
  const send=(sender:Peer,callId:string,to:Peer=f.x,replyRequired=false)=>{
    const current=f.store.rooms.room(room.id)!;
    return f.store.rooms.accept({roomId:room.id,senderId:sender.id,expectedRevision:current.revision,callId,body:'原文 '+callId,
      addressees:[{peerId:to.id,replyRequired}]}).message;
  };
  return{...f,y,room,runtime,send,wires,receipts,transport,continuations:()=>continuations,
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

  nativeBusy=false;
  runtime.nativeReady(f.store.peer(f.x.id),f.endpoint(f.x.id));
  runtime.poll();await settle(runtime);
  assert.equal(f.wires.length,1);
  assert.equal(f.codex.woken.length,0);
  assert.equal(f.continuations(),1);
  assert.deepEqual(f.receipts.map(receipt=>receipt.messageId),messages.map(message=>message.id));
  assert.ok(f.receipts.every(receipt=>receipt.roomReceipt?.anchor===messages[0]!.id));
  assert.ok(messages.every(({id})=>f.delivery(id).state==='contextObserved'&&f.delivery(id).attempts===1));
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

test('新话题、释放和管理信使用同一唤醒规则，普通进展留待下一次取件',t=>{
  const f=fixture(t),other=f.store.register(registration('codex','other')),rooms=f.broker.enableRooms();
  const room=f.store.rooms.create([f.c.id,f.x.id,other.id]),actor={host:'codex' as const,sessionId:'x',callId:'first'};
  const root=rooms.send({actor,to:'other',message:'话题开始'}).message;
  const observer=(messageId:string)=>f.store.rooms.pendingGroupActivity(f.c.id).find(value=>value.message.id===messageId)!;
  assert.equal(roomShouldWake(f.store,observer(root.id)),true);
  const quiet=rooms.send({actor:{...actor,callId:'progress'},to:'other',message:'继续交流',in_reply_to:root.id,intent:'progress'}).message;
  assert.equal(observer(quiet.id),undefined);
  const bare=rooms.send({actor:{...actor,callId:'another'},to:'other',message:'旁听信息',intent:'progress'}).message;
  assert.equal(roomShouldWake(f.store,observer(bare.id)),false);
  const unlinked=rooms.send({actor:{...actor,callId:'unlinked'},message:'默认向全体发布的新话题',intent:'progress'}).message;
  assert.equal(unlinked.inReplyTo,null);assert.equal(unlinked.broadcast,true);
  assert.equal(roomShouldWake(f.store,observer(unlinked.id)),true);
  const op=rooms.send({actor:{...actor,callId:'control'},to:'op',message:'用户调整范围'}).message;
  assert.equal(roomShouldWake(f.store,observer(op.id)),true);
  assert.equal(observer(quiet.id),undefined);
  rooms.send({actor:{...actor,callId:'release'},to:'all',in_reply_to:root.id,message:'发布原文'});
  assert.equal(roomShouldWake(f.store,observer(quiet.id)),true);
  assert.ok(room.id);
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
