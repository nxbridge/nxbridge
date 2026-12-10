import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {saveRoomBatch} from '../broker/rooms/runtime.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import type {CodexRestartOptions,CodexThread} from '../hosts/codex/adapter.js';
import type {Endpoint,Peer} from '../types.js';

function setup(t:TestContext){
  const f=fixture(t),thirdInput=registration('codex','third');
  const third=f.store.register({...thirdInput,endpoint:{...thirdInput.endpoint,address:'unix://third',epoch:'third'}});
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  const room=f.store.rooms.create([f.c.id,f.x.id,third.id]);
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  f.broker.installRoomSupport();
  const claim=(callId:string,target=f.x)=>{
    const message=f.store.rooms.accept({roomId:room.id,senderId:f.c.id,expectedRevision:f.store.rooms.room(room.id)!.revision,
      callId,body:'待核验原文 '+callId,addressees:[{peerId:target.id,replyRequired:false}]}).message;
    const copy=f.store.rooms.deliveryFor(message.id,target.id)!,endpoint=f.store.endpoint(target.id)!,token={id:randomUUID(),anchor:message.id};
    assert.ok(f.store.rooms.claim(copy,endpoint.epoch,copy.attempts));
    saveRoomBatch(f.store,{membershipId:copy.membershipId,sessionId:target.sessionId!,epoch:endpoint.epoch,transport:'codex'},token,
      [{id:message.id,claim:{attempts:1,epoch:endpoint.epoch}}]);
    return{message,token,copy:()=>f.store.rooms.deliveryFor(message.id,target.id)!};
  };
  const history=(sessionId:string,packets:ReturnType<typeof claim>[]=[]):CodexThread=>{
    const file=path.join(f.broker.home,sessionId+'.jsonl');
    const rows:unknown[]=[{type:'session_meta',payload:{id:sessionId}}];
    for(const packet of packets)rows.push(
      {type:'response_item',payload:{type:'function_call',namespace:'claude',name:'receive_messages',call_id:packet.message.id}},
      {type:'response_item',payload:{type:'function_call_output',call_id:packet.message.id,output:JSON.stringify({room_receipt:packet.token,messages:[{message_id:packet.message.id}]})}});
    writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
    return{id:sessionId,cwd:f.x.cwd,path:file,turns:[]};
  };
  return{...f,room,third,claim,history};
}

for(const partner of [false,true])for(const preflight of [false,true])test('房间重启补证 sending，unknown 保留可见且支持重复刷新：'+partner+'/'+preflight,async t=>{
  const f=setup(t),positive=f.claim('positive'),absent=f.claim('absent');
  f.store.rooms.transition(absent.copy(),'unknown');
  const before=absent.copy(),thread=f.history('x',[positive]),selector={peer_id:f.x.id,target_member_id:f.x.id,...(partner?{partner:true,actor:{host:'claude' as const,sessionId:'c',callId:'restart'}}:{})};

  t.mock.method(f.codex,'reconcile',async()=>[{messageId:positive.message.id,roomReceipt:positive.token,itemId:'output',turnId:'turn'}]);
  if(preflight)await f.broker.dispatch('codex.restart.target',selector);
  let stops=0;
  (f.codex as any).restart=async(peer:Peer,endpoint:Endpoint,guard:(stage?:'prepare')=>void,options:CodexRestartOptions)=>{
    guard('prepare');
    if(!stops){assert.throws(guard,{code:'delivery_unsettled'});await options.verifyDelivery!(thread);}
    guard();stops++;
    f.store.adopt(peer.id,registration('codex','x',{state:'ready',endpoint:{...endpoint,epoch:'replacement-'+stops,address:'unix://replacement-'+stops}}));
    return{oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol'}};
  };
  assert.equal((await f.broker.dispatch('codex.restart',selector) as any).restarted,true);
  assert.equal(positive.copy().state,'contextObserved');assert.deepEqual(absent.copy(),before);
  const retained=f.store.rooms.retainedUnknownFacts(before.membershipId,'x');
  assert.deepEqual(retained,{ids:[absent.message.id],total:1});
  assert.equal(f.store.restartUnsettled(f.x.id),undefined);
  assert.equal((await f.broker.dispatch('codex.restart',selector) as any).restarted,true);
  assert.equal(stops,2);assert.deepEqual(absent.copy(),before);assert.equal(f.codex.delivered.length,0);
  assert.equal(f.store.rooms.claim(before,'late-attempt',before.attempts),false);
  f.store.rooms.transition(before,'runtimeQueued');
  assert.equal(f.store.restartUnsettled(f.x.id)?.id,absent.message.id);
});

for(const childProof of [false,true])test('房间根进程只凭同次原生子线程证明放行未知副本：'+childProof,async t=>{
  const f=setup(t),root=f.store.peer(f.x.id),endpoint=f.store.endpoint(root.id)!;
  const child=f.store.register(registration('codex','child',{kind:'subagent',parentId:'x',state:'ready',endpoint:{...endpoint,epoch:'child',runtimeId:endpoint.runtimeId}}));
  t.mock.method(f.codex,'observe',async()=>{});
  f.store.rooms.join(f.room.id,child.id);
  const packet=f.claim('child-unknown',child);f.store.rooms.transition(packet.copy(),'unknown');
  const positive=f.claim('child-sending',child);
  t.mock.method(f.codex,'reconcile',async(peer:Peer)=>peer.id===child.id?[{messageId:positive.message.id,roomReceipt:positive.token,itemId:'child-output',turnId:'child-turn'}]:[]);
  const before=packet.copy(),rootThread=f.history('x'),childThread=f.history('child');let stopped=0;
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:(stage?:'prepare')=>void,options:CodexRestartOptions)=>{
    guard('prepare');assert.throws(guard,{code:'delivery_unsettled'});
    assert.deepEqual(options.deliveryChildren,['child']);
    await options.verifyDelivery!(rootThread,childProof?[childThread]:[]);guard();stopped++;
    return{oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol'}};
  };
  if(childProof){
    assert.equal((await f.broker.dispatch('codex.restart',{peer_id:root.id}) as any).restarted,true);
    assert.equal(stopped,1);assert.equal(f.store.subagentRestartUnsettled(child.id),undefined);
  }else{await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:root.id}),{code:'delivery_unsettled'});assert.equal(stopped,0);}
  assert.deepEqual(packet.copy(),before);assert.equal(f.codex.delivered.length,0);
  assert.equal(positive.copy().state,'contextObserved');
});

test('同一广播的退役事实按成员代次隔离，恢复事实只列有界编号且不含正文',async t=>{
  const f=setup(t),first=f.claim('retained-first');f.store.rooms.transition(first.copy(),'unknown');
  const copy=first.copy();f.store.recordLegacyCodexRetirement(f.store.peer(f.x.id),f.store.endpoint(f.x.id)!,new Map([[copy.messageId,copy]]));
  const other=f.store.rooms.deliveryFor(first.message.id,f.third.id)!;
  assert.ok(f.store.rooms.claim(other,'third',0));
  f.store.rooms.transition(other,'unknown');
  const otherCopy=f.store.rooms.deliveryFor(first.message.id,f.third.id)!;
  f.store.updatePeer(f.third.id,{owner:'nxbridge'});
  f.store.recordLegacyCodexRetirement(f.store.peer(f.third.id),f.store.endpoint(f.third.id)!,new Map([[otherCopy.messageId,otherCopy]]));
  assert.equal(f.store.rooms.retainedUnknownFacts(otherCopy.membershipId,'third').total,1);
  assert.equal(f.store.rooms.retainedUnknownFacts(copy.membershipId,'x').total,1);
  assert.equal(f.store.rooms.retainedUnknownFacts(copy.membershipId,'other-session').total,0);
  const facts=(f.broker.recovery as any).roomFacts(f.store.cooperationFor(f.x.id),'codex',1,{revision:0},{});
  assert.match(facts,/retained unknown.*not replayed/);assert.ok(facts.includes(first.message.id.slice(0,8)));assert.ok(!facts.includes(first.message.body));
  f.store.rooms.leave(f.room.id,f.x.id);const member=f.store.rooms.join(f.room.id,f.x.id);
  assert.deepEqual(f.store.rooms.retainedUnknownFacts(member.id,'x'),{ids:[],total:0});
});

for(const subscribed of [false,true])for(const pending of [false,true])test('巡检只为待投递工作重接缺少订阅的活动端点：'+subscribed+'/'+pending,async t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.x.id)!;
  if(pending)f.store.rooms.accept({roomId:f.room.id,senderId:f.c.id,expectedRevision:f.store.rooms.room(f.room.id)!.revision,
    callId:'pending-reconnect',body:'实际待投递工作',addressees:[{peerId:f.x.id,replyRequired:false}]});
  saveManagedRuntime(f.broker.home,{id:randomUUID(),peerId:f.x.id,sessionId:'x',owner:managedMarker(f.broker.home),kind:'owned',
    state:'ready',endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:Date.now()});
  let subscribedNow=subscribed;t.mock.method(f.codex,'hasSubscription',()=>subscribedNow);
  const attach=f.codex.attach.bind(f.codex);
  t.mock.method(f.codex,'attach',async(peer:Peer,target:Endpoint)=>{const result=await attach(peer,target);subscribedNow=true;return result;});
  let ingress=0;t.mock.method(f.broker as any,'restoreOwnedCodexIngress',async()=>{ingress++;});
  for(let pass=0;pass<3;pass++)await (f.broker as any).restoreOwnedCodexRoutes();
  const expected=!subscribed&&pending?1:0;
  assert.equal(ingress,expected);assert.equal(f.codex.attached.length,expected);
  assert.equal(f.codex.created.length,0);assert.equal(f.codex.ensured,0);
});

for(const hook of [false,true])test('当前会话的完整历史不能证明另一会话的房间尝试缺席：'+hook,async t=>{
  const f=setup(t),packet=f.claim('previous-context');f.store.rooms.transition(packet.copy(),'unknown');
  if(hook)saveRoomBatch(f.store,{membershipId:packet.copy().membershipId,sessionId:'x',epoch:packet.copy().epoch!,transport:'codex'},packet.token,
    [{id:packet.message.id,claim:{attempts:1,epoch:packet.copy().epoch!}}],[],{turnId:'old-turn',toolUseId:'old-tool',carrier:'mcp',fingerprint:'issued-old-frame'});
  const before=packet.copy();f.store.updatePeer(f.x.id,{sessionId:'next-context'});
  const thread=f.history('next-context');let stopped=0;
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:(stage?:'prepare')=>void,options:CodexRestartOptions)=>{
    guard('prepare');await options.verifyDelivery!(thread);guard();stopped++;
  };
  await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:f.x.id}),{code:'delivery_unsettled'});
  assert.equal(stopped,0);assert.deepEqual(packet.copy(),before);assert.equal(f.codex.delivered.length,0);
});
