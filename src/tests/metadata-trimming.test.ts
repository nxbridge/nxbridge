import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {MOD_REVISION} from '../mod-revision.js';
import {MEMBER_RULES_REVISION} from '../integration/member-rules.js';
import {neutralRuleCapability} from '../shared/member-rule-capability.js';
import {receivedRoomMessage,roomHeader,roomInboxReceipt} from '../broker/rooms/presentation.js';
import {RoomRuntime} from '../broker/rooms/runtime.js';
import {RoomServices} from '../broker/rooms/services.js';
import {IMAGE_LIMITS} from '../media/contracts.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyOpenResult,AgyPromptInput,AgyRoute,AgyRuntimeEvents} from '../hosts/agy/contracts.js';
import type {DeliveryMessage} from '../hosts/host-contract.js';
import type {RoomMemberView} from '../shared/room-model.js';
import type {Actor,Endpoint,Peer} from '../types.js';

function createRoomSetup(t:TestContext){
  const f=fixture(t);
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw new Error('夹具不启动原生后台');})});
  for(const peer of [f.c,f.x])f.store.saveEndpoint({...f.store.endpoint(peer.id)!,roomCapability:1});
  f.broker.installRoomSupport();
  const g=f.store.updatePeer(f.store.register(registration('agy','g',{cwd:f.c.cwd,name:'Gemini'})).id,{owner:'nxbridge'});
  const room=f.store.rooms.create([f.c.id,f.x.id,g.id]);
  const actor=(peer:Peer,callId:string):Actor=>{
    const binding=f.store.bindings.current(peer.id);
    return{host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  return{...f,g,room,actor};
}

test('SendMessage 的 nxbridge:<sender>#<8位前缀> 在房间与旧配对均能解析为规范回复编号',async t=>{
  const {parseAddress,roomSendFields}=await import(new URL('../../plugins/claude/hooks/room.js',import.meta.url).href) as {
    parseAddress(v:string):{invalid?:boolean;to?:string|string[];inReplyTo?:string}|undefined;
    roomSendFields(a:unknown,m:{close:boolean;images:string[]}):Record<string,unknown>;
  };
  const f=createRoomSetup(t);
  t.mock.method(f.broker,'pump',async()=>{});
  const first=await f.broker.dispatch('send',{actor:f.actor(f.x,'s1'),to:'all',message:'首个话题'}) as {message_id:string};
  const parsed=parseAddress('nxbridge:Codex#'+first.message_id.slice(0,8));
  assert.ok(parsed&&!parsed.invalid);
  const fields=roomSendFields(parsed,{close:false,images:[]});
  const reply=await f.broker.dispatch('send',{actor:f.actor(f.c,'s2'),...fields,message:'短前缀回复'}) as {message_id:string;in_reply_to:string;model_text:string};
  assert.equal(reply.in_reply_to,first.message_id);
  assert.match(reply.model_text,new RegExp('message_id='+reply.message_id.slice(0,8)+'(?:$|;)'));
});

test('Stage 1 裁剪与显式广播：Codex 保留规范全文 message_id，AGY 使用 8 位短标记且不带 header',t=>{
  const f=createRoomSetup(t);
  const root=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.c.id,callId:'r1',body:'广播正文',
    contentType:'text',attachments:[],intent:'message',broadcast:true,addressees:[{peerId:f.x.id,replyRequired:false},{peerId:f.g.id,replyRequired:false}],
    topic:{id:'11112222-3333-4444-5555-666677778888'},replySource:'explicit'});
  const reply=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'r2',body:'回复正文',
    contentType:'text',attachments:[],intent:'message',broadcast:false,inReplyTo:root.message.id,
    addressees:[{peerId:f.c.id,replyRequired:true},{peerId:f.g.id,replyRequired:false}],
    topic:{id:'11112222-3333-4444-5555-666677778888',expectedRevision:1},replySource:'explicit'});

  const codexRoot=receivedRoomMessage(f.store,root.message,root.deliveries.find(d=>d.peerId===f.x.id)!,root.message.body,{shortMessageId:false,shortRefs:true}) as Record<string,unknown>;
  assert.equal(codexRoot.message_id,root.message.id,'Codex 结构化回执编号保持规范全文');
  assert.equal(codexRoot.to,'all');
  assert.equal(codexRoot.topic_id,'11112222');
  assert.equal(codexRoot.header,undefined);
  assert.equal(codexRoot.room_id,undefined);
  assert.equal(codexRoot.sender_member_id,undefined);
  assert.equal(codexRoot.intent,undefined);
  assert.equal(codexRoot.reply_expected,undefined);
  assert.equal(codexRoot.image_refs,undefined);

  const agyReply=receivedRoomMessage(f.store,reply.message,reply.deliveries.find(d=>d.peerId===f.g.id)!,reply.message.body,{shortMessageId:true,shortRefs:true}) as Record<string,unknown>;
  assert.equal(agyReply.message_id,reply.message.id.slice(0,8));
  assert.equal(agyReply.in_reply_to,root.message.id.slice(0,8));
  assert.equal(agyReply.topic_id,undefined,'已有 in_reply_to 时省略 topic_id');
  assert.equal(agyReply.reply_source,undefined,'默认 explicit 省略');
  assert.equal(agyReply.header,undefined);
  assert.equal(agyReply.sender_member_id,undefined);
});

test('Claude 实时 modRevision 与规则门禁：beforeSubmit 重构消息头，短回执仅按持久化 batch 核验',async t=>{
  const f=createRoomSetup(t);
  const delivered:DeliveryMessage[]=[];
  let adopted=false;
  let onBeforeAllow:(()=>void)|undefined;
  const runtime=new RoomRuntime(f.store,{deliver:async(_peer,_endpoint,wire)=>{
    if(wire.beforeSubmit&&!await wire.beforeSubmit())return{state:'expired',evidence:'expired'};
    delivered.push({...wire});
    return{state:'runtimeQueued',evidence:'queued'};
  }},{
    allowed:()=>true,
    automaticAllowed:async()=>{onBeforeAllow?.();return true;},
    recover:async()=>{},
    body:m=>m.body,
    codexDirectCapable:()=>false,
    codexTransport:()=>({injectionState:async()=>({} as never),inject:async()=>({} as never),continueInjected:async()=>''}),
    wakeCodex:async()=>false,
    wake:()=>{},
    rulesAdopted:()=>adopted,
  });


  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,modRevision:'0'.repeat(16)});
  const m1=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'c-old',body:'旧版首信',
    contentType:'text',attachments:[],intent:'message',broadcast:false,addressees:[{peerId:f.c.id,replyRequired:true}],
    topic:{id:'aaaa1111-2222-4000-8000-000000000001'},replySource:'explicit'});
  runtime.poll();
  await new Promise(r=>setTimeout(r,20));
  assert.equal(delivered.length,1);
  assert.match(delivered[0]!.roomHeader!,new RegExp('message_id='+m1.message.id+' '));
  assert.match(delivered[0]!.roomHeader!,/; reply: nxbridge:/);


  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,modRevision:MOD_REVISION,...neutralRuleCapability(MEMBER_RULES_REVISION)});
  adopted=true;
  const m2=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'c-new-1',body:'新版回复一',
    contentType:'text',attachments:[],intent:'message',broadcast:false,inReplyTo:m1.message.id,
    addressees:[{peerId:f.c.id,replyRequired:false}],topic:{id:'aaaa1111-2222-4000-8000-000000000001',expectedRevision:1},replySource:'explicit'});
  const m3=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'c-new-2',body:'新版回复二',
    contentType:'text',attachments:[],intent:'message',broadcast:false,inReplyTo:m1.message.id,
    addressees:[{peerId:f.c.id,replyRequired:false}],topic:{id:'aaaa1111-2222-4000-8000-000000000001',expectedRevision:2},replySource:'explicit'});
  runtime.poll();
  await new Promise(r=>setTimeout(r,20));
  assert.equal(delivered.length,2);
  const [preamble,firstHeader]=delivered[1]!.roomHeader!.split('\n');
  assert.equal(preamble,`[nxbridge batch count=2 message_ids=${m2.message.id.slice(0,8)},${m3.message.id.slice(0,8)}]`);
  assert.match(firstHeader!,new RegExp('message_id='+m2.message.id.slice(0,8)+' '));
  assert.match(firstHeader!,new RegExp('re='+m1.message.id.slice(0,8)+' '));
  assert.doesNotMatch(firstHeader!,/ topic |; reply:/);
  const parsedReceipt=roomInboxReceipt(firstHeader!);
  assert.ok(parsedReceipt);
  assert.equal(parsedReceipt.messageId,m2.message.id,'roomInboxReceipt 返回规范完整 anchor');


  const ep=f.store.endpoint(f.c.id)!;
  assert.equal(runtime.observed(f.store.peer(f.c.id),{messageId:parsedReceipt.messageId,roomReceipt:parsedReceipt.roomReceipt,itemId:randomUUID()},
    {sessionId:f.c.sessionId!,epoch:ep.epoch,wholeBatch:true,messageIds:[m2.message.id.slice(0,7),m3.message.id.slice(0,8)],nativeAppend:true}),true);
  assert.equal(f.store.rooms.deliveryFor(m3.message.id,f.c.id)?.state,'runtimeQueued','过短前缀不能结清批次后续消息');
  assert.equal(runtime.observed(f.store.peer(f.c.id),{messageId:parsedReceipt.messageId,roomReceipt:parsedReceipt.roomReceipt,itemId:randomUUID()},
    {sessionId:f.c.sessionId!,epoch:ep.epoch,wholeBatch:true,messageIds:[m3.message.id.slice(0,8),m2.message.id.slice(0,8)],nativeAppend:true}),true);
  assert.equal(f.store.rooms.deliveryFor(m3.message.id,f.c.id)?.state,'runtimeQueued','错误顺序不能结清批次后续消息');
  assert.equal(runtime.observed(f.store.peer(f.c.id),{messageId:parsedReceipt.messageId,roomReceipt:parsedReceipt.roomReceipt,itemId:randomUUID()},
    {sessionId:f.c.sessionId!,epoch:ep.epoch,wholeBatch:true,messageIds:[m2.message.id.slice(0,8),m3.message.id.slice(0,8)],nativeAppend:true}),true);
  assert.equal(f.store.rooms.deliveryFor(m2.message.id,f.c.id)?.state,'contextObserved');
  assert.equal(f.store.rooms.deliveryFor(m3.message.id,f.c.id)?.state,'contextObserved');

  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'obs-short'),message_id:m3.message.id.slice(0,8),message_ids:[m2.message.id.slice(0,7),m3.message.id.slice(0,8)],
    room_receipt:parsedReceipt.roomReceipt,item_id:randomUUID(),state:'contextObserved',
  }),{recorded:false});
  assert.equal(runtime.observed(f.store.peer(f.c.id),{messageId:m2.message.id.slice(0,8),roomReceipt:{id:parsedReceipt.roomReceipt.id,anchor:m2.message.id.slice(0,8)},itemId:randomUUID()},
    {sessionId:f.c.sessionId!,epoch:ep.epoch,wholeBatch:true,messageIds:[m2.message.id.slice(0,8),m3.message.id.slice(0,8)],nativeAppend:true}),false);


  onBeforeAllow=()=>{f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,modRevision:'1'.repeat(16)});};
  const m4=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'c-downgrade',body:'等待期降级',
    contentType:'text',attachments:[],intent:'message',broadcast:false,addressees:[{peerId:f.c.id,replyRequired:false}],
    topic:{id:'bbbb1111-2222-4000-8000-000000000001'},replySource:'explicit'});
  runtime.poll();
  await new Promise(r=>setTimeout(r,20));
  assert.equal(delivered.length,3);
  assert.match(delivered[2]!.roomHeader!,new RegExp('message_id='+m4.message.id+' '));

  assert.equal(roomInboxReceipt(firstHeader!.replace(m2.message.id.slice(0,8),m2.message.id.slice(0,7))),undefined);
  assert.doesNotMatch(roomHeader(f.store,m2.message,m2.deliveries[0]!,undefined,{shortIds:true,omitReplyHint:true}),/ topic |; reply:/);
});

test('AGY member_facts 仅在首投、变化或恢复时发送；预算省略或失败不记为已送达',async t=>{
  const f=createRoomSetup(t);
  let events:AgyRuntimeEvents={};
  const prompts:string[]=[];
  let nextOutcome:'ok'|'fail'='ok';
  let needRecovery=false;
  const route:AgyRoute={roomId:f.room.id,memberId:f.g.id,membershipId:f.store.rooms.membership(f.room.id,f.g.id)!.id,generation:'gen-1',sessionId:'agy-s1'};
  f.store.updatePeer(f.g.id,{sessionId:route.sessionId});
  const opened:AgyOpenResult={route,capabilities:{protocolVersion:1,loadSession:true,resumeSession:false,closeSession:true,images:false},state:'ready',permission:'bypass'};
  const agyAdapter={
    bindRoomEvents:(e:AgyRuntimeEvents)=>{events=e;},
    ownedSession:()=>route.sessionId,
    previousProcessState:async()=>'none' as const,
    openOwned:async()=>opened,
    activateOwned:()=>{},
    ownedProcess:()=>({pid:process.pid,startedAt:'s'}),
    modelProfile:()=>({model:'gemini-4-neon',effort:'high'}),
    roomProfile:(_p:Peer,_e:Endpoint)=>({model:'gemini-4-neon',effort:'high'}),
    contextRecoveryNeeded:()=>needRecovery,
    heldRecovery:()=>undefined,
    sendOwned:async(_r:AgyRoute,input:AgyPromptInput)=>{
      if(!input.beforeSubmit())return{state:'cancelled',stopReason:'cancelled'};
      const json=input.content.find(c=>c.type==='text'&&c.text.startsWith('{'));
      if(json&&json.type==='text')prompts.push(json.text);
      if(nextOutcome==='fail'){
        input.receipt({state:'unknown',code:'agy_refused'});
        return{state:'unknown',code:'agy_refused'};
      }
      input.receipt({state:'observed',stopReason:'end_turn'});
      return{state:'observed',stopReason:'end_turn'};
    },
    closeOwned:async()=>true,
    disconnectOwned:async()=>{},
    replyNative:async()=>{},
    compactIdle:async()=>false,
  };
  let userWindow:'here'|'unknown'='unknown';
  const services=new RoomServices(f.store,{...f.broker.config,agyBinary:process.execPath},{claude:f.claude,codex:f.codex,agy:agyAdapter} as never,f.broker.home,{
    allowed:()=>true,recover:async()=>{},body:m=>m.body,
    codexDirectCapable:()=>false,
    codexTransport:()=>({injectionState:async()=>({} as never),inject:async()=>({} as never),continueInjected:async()=>''}),
    wakeCodex:async()=>false,wake:()=>{},shouldWake:()=>true,
    authorizeOrigin:()=>undefined,userRequest:()=>{},userRequestEnded:()=>{},deliveryHeld:()=>{},
    recoveryFacts:()=>'recovery-facts',
    memberViews:():RoomMemberView[]=>[
      {member_id:f.c.id,membership_id:'m-c',host:'claude',name:'Claude',address:'Claude',reply_syntax:'in_reply_to=<id>',state:'ready',enabled:true,model:'claude-opus-5-5',model_family:'claude',user_window:userWindow},
      {member_id:f.g.id,membership_id:route.membershipId,host:'agy',name:'Gemini',address:'Gemini',reply_syntax:'in_reply_to=<id>',state:'ready',enabled:true,model:'gemini-4-neon',model_family:'gemini',user_window:'background'},
    ],
  });
  void events;
  const sendToAgy=async(callId:string,body:string)=>{
    f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.c.id,callId,body,contentType:'text',attachments:[],
      intent:'message',broadcast:false,addressees:[{peerId:f.g.id,replyRequired:false}],replySource:'explicit'});
    services.agy.poll();
    await new Promise(r=>setTimeout(r,30));
  };


  nextOutcome='fail';
  await sendToAgy('a1','第一次失败');
  assert.equal(prompts.length,1);
  assert.ok(JSON.parse(prompts[0]!).member_facts,'首投应携带 member_facts');


  nextOutcome='ok';
  await sendToAgy('a2','第二次成功');
  assert.equal(prompts.length,2);
  assert.ok(JSON.parse(prompts[1]!).member_facts,'上次未完成不得记为已送达');


  await sendToAgy('a3','第三次无变化');
  assert.equal(prompts.length,3);
  assert.equal(JSON.parse(prompts[2]!).member_facts,undefined,'事实未变应省略 member_facts');


  userWindow='here';
  await sendToAgy('a4','x'.repeat(IMAGE_LIMITS.textBytes-180));
  assert.equal(prompts.length,4);
  assert.equal(JSON.parse(prompts[3]!).member_facts,undefined,'超大正文应优先保留原文并裁掉 member_facts');
  await sendToAgy('a5','预算恢复后补发');
  assert.equal(prompts.length,5);
  assert.equal(JSON.parse(prompts[4]!).member_facts?.[0]?.user_window,'here','预算裁掉后下次必须补发变更后的 member_facts');


  await sendToAgy('a6','无变化省略');
  assert.equal(JSON.parse(prompts[5]!).member_facts,undefined);
  needRecovery=true;
  await sendToAgy('a7','上下文恢复');
  assert.ok(JSON.parse(prompts[6]!).member_facts,'上下文恢复必须重发 member_facts');

  await services.stop(false);
});
