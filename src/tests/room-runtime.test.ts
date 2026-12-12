import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {RoomRuntime,type RoomRuntimePorts} from '../broker/rooms/runtime.js';
import {roomInboxReceipt} from '../broker/rooms/presentation.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {roomWakeWork} from '../broker/rooms/wake-policy.js';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {CodexAdapter,codexContextReceipts,type ConfirmCodexTailTurn} from '../hosts/codex/adapter.js';
import {CodexDirectDelivery} from '../hosts/codex/codex-direct.js';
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
      authorize?.();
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

test('房间 Codex 沿用生命周期投递保护，冲突解除后原文只投递一次',async t=>{
  const f=setup(t);
  f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  f.store.saveEndpoint({...f.endpoint(f.x.id),address:loopbackAddress});recordLoopback(f,true);
  Object.assign(f.codex,f.transport);
  const runtime=brokerRuntime(f),message=f.send(f.c,'held-session');
  f.store.setSetting('managedSessionConflict:'+f.x.id,{sessionId:f.x.sessionId});
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.x.id),'session_conflict');
  const conflict=lifecycle(f.broker).recoveryStatus(f.store.peer(f.x.id));
  assert.match(conflict?.user_step??'',/如果不想继续等待/);
  assert.ok(conflict?.user_step?.includes(`nxbridge room leave --room ${f.room.id} --member ${f.x.id}`));
  assert.doesNotMatch(conflict?.user_step??'',/nxbridge pair/);
  runtime.poll();await settle(runtime);
  assert.equal(f.wires.length,0);assert.equal(f.delivery(message.id).attempts,0);
  assert.equal(f.delivery(message.id).state,'accepted');
  f.store.setSetting('managedSessionConflict:'+f.x.id,null);
  runtime.nativeReady(f.store.peer(f.x.id),f.endpoint(f.x.id));runtime.poll();await settle(runtime);
  assert.equal(f.wires.length,1);assert.equal(f.delivery(message.id).attempts,1);
  assert.equal(f.delivery(message.id).state,'contextObserved');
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
    assert.equal(hits.length,1);
    const delivery=f.broker.deliveryHealth.get(f.room.id,target.id,hits[0]!.id);
    assert.equal(delivery?.tier,3);
    assert.equal(delivery?.wake,false);
  }
  f.store.saveEndpoint({...route,nativeHealth:{...parked,state:'ready',completion:'completed',lastEventAt:now+1}});
  await f.broker.pump();await settle(runtime);
  assert.equal(f.broker.providerPauses.project(f.c),undefined);
  assert.equal(f.delivery(accepted.id,f.c).state,'runtimeQueued');
  assert.equal(f.delivery(accepted.id,f.c).attempts,1);
  assert.equal(f.delivery(earlier.id,f.c).state,'unknown');
});

test('Codex 工具边界先取用户转达的 FIFO 前缀，超限原文保留给取件，重复边界不领取新信',t=>{
  const f=setup(t),boundary={turnId:'busy-turn',toolUseId:'first-tool',carrier:'mcp' as const},current=()=>true;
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
  assert.ok(pointer);assert.match(pointer,/call receive_messages/);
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
  if(route==='broken-app-server')f.transport.reconcile=async()=>{throw new Error('模拟 App Server 已断开');};
  const runtime=f.createRuntime();
  runtime.drain(true);
  runtime.reconcileCodexHooks(f.x);
  await settle(runtime);
  assert.ok(originals.every(original=>f.delivery(original.id).state==='unknown'));
  write(4);
  runtime.reconcileCodexHooks(f.x);
  await settle(runtime);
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

for(const changed of ['membership','session','endpoint','claim'] as const)test('暂挂补证跨异步读取不结算已改变的目标：'+changed,async t=>{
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
  gate.resolve();await reading;
  const copy=f.store.rooms.delivery({messageId:message.id,membershipId:before.membershipId})!;
  assert.notEqual(copy.state,'contextObserved');assert.equal(f.wires.length,0);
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

test('点名工作、全员和管理信立即唤醒，话题首条、发布历史和结案不会单独唤醒旁观者',t=>{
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
