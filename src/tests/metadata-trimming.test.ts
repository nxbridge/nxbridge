import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {MOD_REVISION} from '../mod-revision.js';
import {MEMBER_RULES_REVISION} from '../integration/member-rules.js';
import {neutralRuleCapability} from '../shared/member-rule-capability.js';
import {receivedRoomMessage,roomHeader,roomInboxReceipt} from '../broker/rooms/presentation.js';
import {RoomRuntime,resolveRoomReceiptByToken} from '../broker/rooms/runtime.js';
import {RoomServices} from '../broker/rooms/services.js';
import {IMAGE_LIMITS} from '../media/contracts.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyOpenResult,AgyPromptInput,AgyRoute,AgyRuntimeEvents} from '../hosts/agy/contracts.js';
import {appendFileSync,mkdirSync,renameSync,symlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {encodePeerMessage} from '../hosts/claude/claude-inbox.js';
import {captureClaudeReceiptFloor,claudeReceiptCursor,readClaudeRoomEvidence} from '../hosts/claude/claude-room-evidence.js';
import type {DeliveryMessage} from '../hosts/host-contract.js';
import {openModReadReceipt} from '../integration/mod/mod-read-receipt.js';
import type {RuntimeNotice} from '../broker/health/contracts.js';
import {DEFAULT_RETENTION} from '../config/defaults.js';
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
  assert.equal(delivered[0]!.nativeUuid,undefined,'旧版 Mod 不切换信封 uuid');
  assert.match(delivered[0]!.roomHeader!,new RegExp('message_id='+m1.message.id+' '));
  assert.match(delivered[0]!.roomHeader!,/ room_receipt=[\w-]+ room_anchor=[\w:.-]+/);
  assert.match(delivered[0]!.roomHeader!,/; reply: nxbridge:/);
  const oldReceipt=roomInboxReceipt(delivered[0]!.roomHeader!);
  assert.ok(oldReceipt);
  assert.equal(oldReceipt.messageId,m1.message.id,'旧版头仍由 roomInboxReceipt 解析出规范完整 anchor');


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
  assert.match(firstHeader!,new RegExp('re='+m1.message.id.slice(0,8)+'\\]'));
  assert.doesNotMatch(firstHeader!,/ topic |; reply:|room_receipt=|room_anchor=/);
  assert.equal(roomInboxReceipt(firstHeader!),undefined,'新版模型可见头不再出现 room_receipt/room_anchor');
  const nativeToken=delivered[1]!.nativeUuid;
  assert.ok(nativeToken&&/^[0-9a-f-]{36}$/i.test(nativeToken),'新版 Mod 信封 uuid 为逐次尝试的 128 位 UUID');
  const encoded=encodePeerMessage(delivered[1]!,f.store.peer(f.x.id),f.c.sessionId!);
  assert.equal(encoded.uuid,nativeToken);
  assert.equal(encoded.msg_id,nativeToken);
  const membershipId=f.store.cooperationFor(f.c.id)!.membershipId!;
  const resolved=resolveRoomReceiptByToken(f.store,nativeToken!,membershipId);
  assert.deepEqual(resolved,{id:nativeToken,anchor:m2.message.id});


  const ep=f.store.endpoint(f.c.id)!;
  const credential=await openModReadReceipt(f.broker.home,f.broker.home,{pid:ep.pid!,record:{sessionId:f.c.sessionId!,cwd:f.c.cwd,procStart:ep.procStart!},
    native:{pid:ep.pid!,parentPid:1,name:'claude',startedAt:ep.procStart!}},ep.modRevision);

  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'obs-recv'),credential,message_id:m3.message.id.slice(0,8),
    message_ids:[m2.message.id.slice(0,8),m3.message.id.slice(0,8)],state:'observed',
  }),{recorded:false});
  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'obs-held-diag'),credential,message_id:m3.message.id.slice(0,8),
    message_ids:[m2.message.id.slice(0,8),m3.message.id.slice(0,8)],state:'observed',admission:'approval_required',
  }),{recorded:false});
  assert.ok(f.store.events(0).some(ev=>ev.type==='room.inbound.approval_required'));
  assert.equal(f.store.rooms.deliveryFor(m2.message.id,f.c.id)?.state,'runtimeQueued');
  assert.equal(f.store.rooms.deliveryFor(m3.message.id,f.c.id)?.state,'runtimeQueued');

  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'obs-short'),credential,message_id:m3.message.id.slice(0,8),
    message_ids:[m2.message.id.slice(0,7),m3.message.id.slice(0,8)],item_id:nativeToken,state:'contextObserved',
  }),{recorded:false});
  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'obs-order'),credential,message_id:m2.message.id.slice(0,8),
    message_ids:[m3.message.id.slice(0,8),m2.message.id.slice(0,8)],item_id:nativeToken,state:'contextObserved',
  }),{recorded:false});
  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'obs-folded'),credential,message_id:m1.message.id.slice(0,8),
    message_ids:[m2.message.id.slice(0,8),m3.message.id.slice(0,8),m1.message.id.slice(0,8)],item_id:nativeToken,state:'contextObserved',
  }),{recorded:false});
  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'obs-unknown-uuid'),credential,message_id:m3.message.id.slice(0,8),
    message_ids:[m2.message.id.slice(0,8),m3.message.id.slice(0,8)],item_id:randomUUID(),state:'contextObserved',
  }),{recorded:false});
  assert.equal(f.store.rooms.deliveryFor(m2.message.id,f.c.id)?.state,'runtimeQueued');
  assert.equal(f.store.rooms.deliveryFor(m3.message.id,f.c.id)?.state,'runtimeQueued');

  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'obs-ok'),credential,message_id:m3.message.id.slice(0,8),
    message_ids:[m2.message.id.slice(0,8),m3.message.id.slice(0,8)],item_id:nativeToken,state:'contextObserved',
  }),{recorded:true});
  assert.equal(f.store.rooms.deliveryFor(m2.message.id,f.c.id)?.state,'contextObserved');
  assert.equal(f.store.rooms.deliveryFor(m3.message.id,f.c.id)?.state,'contextObserved');

  assert.equal(runtime.observed(f.store.peer(f.c.id),{messageId:m2.message.id.slice(0,8),roomReceipt:{id:nativeToken!,anchor:m2.message.id.slice(0,8)},itemId:randomUUID()},
    {sessionId:f.c.sessionId!,epoch:ep.epoch,wholeBatch:true,messageIds:[m2.message.id.slice(0,8),m3.message.id.slice(0,8)],nativeAppend:true}),false);


  onBeforeAllow=()=>{f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,modRevision:'1'.repeat(16)});};
  const m4=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'c-downgrade',body:'等待期降级',
    contentType:'text',attachments:[],intent:'message',broadcast:false,addressees:[{peerId:f.c.id,replyRequired:false}],
    topic:{id:'bbbb1111-2222-4000-8000-000000000001'},replySource:'explicit'});
  runtime.poll();
  await new Promise(r=>setTimeout(r,20));
  assert.equal(delivered.length,3);
  assert.equal(delivered[2]!.nativeUuid,undefined);
  assert.match(delivered[2]!.roomHeader!,new RegExp('message_id='+m4.message.id+' '));
  assert.match(delivered[2]!.roomHeader!,/ room_receipt=[\w-]+ room_anchor=[\w:.-]+/);

  assert.equal(roomInboxReceipt(delivered[0]!.roomHeader!.replace(m1.message.id,m1.message.id.slice(0,7))),undefined);
  assert.doesNotMatch(roomHeader(f.store,m2.message,m2.deliveries[0]!,undefined,{shortIds:true,omitReplyHint:true}),/ topic |; reply:/);
});

test('Step-4 私有回执索引：重试代次隔离、非 UUID 通知投递与随 roomBatch 同步清理',async t=>{
  const f=createRoomSetup(t);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,modRevision:MOD_REVISION,...neutralRuleCapability(MEMBER_RULES_REVISION),
    nativeInbound:{policy:'accept',observedAt:Date.now()}});
  const ep=f.store.endpoint(f.c.id)!;
  const credential=await openModReadReceipt(f.broker.home,f.broker.home,{pid:ep.pid!,record:{sessionId:f.c.sessionId!,cwd:f.c.cwd,procStart:ep.procStart!},
    native:{pid:ep.pid!,parentPid:1,name:'claude',startedAt:ep.procStart!}},ep.modRevision);
  const delivered:DeliveryMessage[]=[];
  const noticeOutcomes:{id:string;state:string}[]=[];
  let pendingNotices:RuntimeNotice[]=[];
  let expireFirst=true;
  const runtime=new RoomRuntime(f.store,{deliver:async(_peer,_endpoint,wire)=>{
    if(wire.beforeSubmit&&!await wire.beforeSubmit())return{state:'expired',evidence:'expired'};
    delivered.push({...wire});
    if(expireFirst){expireFirst=false;return{state:'expired',evidence:'attempt-1-unsent'};}
    return{state:'unknown',evidence:'written'};
  }},{
    allowed:()=>true,
    recover:async()=>{},
    body:m=>m.body,
    codexDirectCapable:()=>false,
    codexTransport:()=>({injectionState:async()=>({} as never),inject:async()=>({} as never),continueInjected:async()=>''}),
    wakeCodex:async()=>false,
    wake:()=>{},
    rulesAdopted:()=>true,
    notices:()=>pendingNotices,
    prepareNotice:(_peer,id)=>pendingNotices.find(n=>n.id===id),
    noticeOutcome:(_peer,id,state)=>{noticeOutcomes.push({id,state});if(state==='submitted')pendingNotices=pendingNotices.filter(n=>n.id!==id);},
  });


  const m1=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'retry-1',body:'首次投递',
    contentType:'text',attachments:[],intent:'message',broadcast:false,addressees:[{peerId:f.c.id,replyRequired:false}],
    topic:{id:'cccc1111-2222-4000-8000-000000000001'},replySource:'explicit'});
  runtime.poll();
  await new Promise(r=>setTimeout(r,20));
  assert.equal(delivered.length,1);
  const tok1=delivered[0]!.nativeUuid!;
  assert.equal(f.store.rooms.deliveryFor(m1.message.id,f.c.id)?.state,'accepted');
  assert.equal(f.store.rooms.deliveryFor(m1.message.id,f.c.id)?.attempts,1);
  runtime.poll();
  await new Promise(r=>setTimeout(r,20));
  assert.equal(delivered.length,2);
  const tok2=delivered[1]!.nativeUuid!;
  assert.notEqual(tok1,tok2,'每次投递尝试必须生成独立的 128 位 UUID');
  assert.equal(f.store.rooms.deliveryFor(m1.message.id,f.c.id)?.attempts,2);
  const membershipId=f.store.cooperationFor(f.c.id)!.membershipId!;
  assert.equal(resolveRoomReceiptByToken(f.store,tok1,membershipId),undefined,'被替换的旧尝试回执索引必须同步清除');
  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'obs-stale-tok1'),credential,message_id:m1.message.id.slice(0,8),
    item_id:tok1,state:'contextObserved',
  }),{recorded:false},'旧尝试 tok1 迟到回执绝不能结清新尝试');
  assert.equal(f.store.rooms.deliveryFor(m1.message.id,f.c.id)?.state,'unknown');
  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'obs-live-tok2'),credential,message_id:m1.message.id.slice(0,8),
    item_id:tok2,state:'contextObserved',
  }),{recorded:true});
  assert.equal(f.store.rooms.deliveryFor(m1.message.id,f.c.id)?.state,'contextObserved');


  const noticeId='room:native_user:req-step4';
  pendingNotices=[{id:noticeId,source:'turn_health',state:'pending',message:'需要你确认',wake:true}];
  runtime.poll();
  await new Promise(r=>setTimeout(r,20));
  assert.equal(delivered.length,3);
  const noticeWire=delivered[2]!;
  assert.doesNotMatch(noticeWire.roomHeader!,/room_receipt=|room_anchor=/);
  assert.match(noticeWire.roomHeader!,/\[nxbridge system_notice source=turn_health notice_id=room:native_user:req-step4\]/);
  const tokNotice=noticeWire.nativeUuid!;
  assert.match(tokNotice,/^[0-9a-f-]{36}$/i,'非 UUID 通知仍使用合法 UUIDv4 作为信封 uuid');
  assert.equal(encodePeerMessage(noticeWire,f.store.peer(f.c.id),f.c.sessionId!).uuid,tokNotice);
  assert.equal(runtime.observed(f.store.peer(f.c.id),{messageId:noticeId,roomReceipt:{id:tokNotice,anchor:noticeId},itemId:tokNotice},
    {sessionId:f.c.sessionId!,epoch:ep.epoch,wholeBatch:true,strictBatch:true,messageIds:[noticeId],nativeAppend:true}),true);
  assert.ok(noticeOutcomes.some(o=>o.id===noticeId&&o.state==='submitted'));


  const gCopy=f.store.rooms.deliveryFor(m1.message.id,f.g.id);
  if(gCopy)f.store.rooms.transition(gCopy,'contextObserved');
  const now=Date.now()+DEFAULT_RETENTION.historyMaxAgeMs+60_000;
  f.store.maintain({maxMessages:0},now);
  assert.equal(f.store.setting('roomBatch:'+m1.message.id),undefined);
  assert.equal(f.store.setting('roomReceipt:'+tok2),undefined);
  assert.equal(f.store.setting('roomReceipt:'+tokNotice),undefined);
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
    turnProgress:()=>undefined,
    sendOwned:async(_r:AgyRoute,input:AgyPromptInput)=>{
      if(!input.beforeSubmit())return{state:'cancelled',stopReason:'cancelled'};
      const json=input.content.find(c=>c.type==='text'&&c.text.startsWith('{'));
      if(json&&json.type==='text')prompts.push(json.text);
      if(nextOutcome==='fail'){
        input.receipt({state:'unknown',code:'agy_refused'});
        return{state:'unknown',code:'agy_refused'};
      }
      const receipt={state:'observed',stopReason:'end_turn',producedOutput:true} as const;
      input.receipt(receipt);
      return receipt;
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
    wakeCodex:async()=>false,wake:()=>{},wakeWork:work=>work,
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


  const resumeAt=services.agy.status(f.room.id)?.nextAt;
  assert.ok(resumeAt&&resumeAt>Date.now(),'失败后应等待原有退避期限');
  const clock=t.mock.method(Date,'now',()=>resumeAt);
  nextOutcome='ok';
  try{await sendToAgy('a2','第二次成功');}finally{clock.mock.restore();}
  assert.equal(prompts.length,2);
  assert.ok(JSON.parse(prompts[1]!).member_facts,'上次未完成不得记为已送达');


  await sendToAgy('a3','第三次无变化');
  assert.equal(prompts.length,3);
  assert.equal(JSON.parse(prompts[2]!).member_facts,undefined,'事实未变应省略 member_facts');


  userWindow='here';
  await sendToAgy('a4','x'.repeat(IMAGE_LIMITS.textBytes-240));
  assert.equal(prompts.length,4);
  const trimmedPrompt=JSON.parse(prompts[3]!);
  assert.equal(trimmedPrompt.member_facts,undefined,'超大正文应优先保留原文并裁掉 member_facts');
  assert.match(trimmedPrompt.prompt_batch,/^[0-9a-f-]{36}$/i,'贴近上限时也必须保留 prompt_batch 收敛身份');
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

test('Claude 2.1.332 与 2.1.337 普通入站记录只从受信同会话完整行补证',async t=>{
  const f=createRoomSetup(t),home=f.broker.home,project=path.join(home,'projects','proj-a');
  mkdirSync(project,{recursive:true});
  const file=path.join(project,'c.jsonl'),outside=path.join(home,'c.jsonl'),token=randomUUID(),item=randomUUID(),id=randomUUID();
  const content='<cross-session-message from-name="nxbridge-codex">\n[nxbridge message_id='+id+' from "Codex" to "Claude"]\n正文\n</cross-session-message>';
  const user={type:'user',isSidechain:false,sessionId:'c',message:{role:'user',content},origin:{kind:'peer',msg_id:token}};
  const cursor=claudeReceiptCursor(),read=(filePath=file)=>readClaudeRoomEvidence(cursor,filePath,home,'c',()=>true);
  const first=JSON.stringify({version:'2.1.332',...user,uuid:token});
  const second=JSON.stringify({version:'2.1.337',...user,uuid:item});
  writeFileSync(outside,first+'\n','utf8');
  assert.deepEqual(await read(outside),[]);

  const filler=JSON.stringify({type:'system',padding:'x'.repeat(256*1024-180)});
  writeFileSync(file,filler+'\n'+first+'\n'+second,'utf8');
  assert.deepEqual(await read(),[{token,ids:[id],itemId:token}]);
  assert.deepEqual(await read(),[]);
  appendFileSync(file,'\n','utf8');
  assert.deepEqual(await read(),[{token,ids:[id],itemId:item}]);
  assert.deepEqual(await read(),[]);
  const escaped=JSON.stringify({...user,uuid:item}).replaceAll('cross-session-message','cross\\u002dsession-message');
  appendFileSync(file,escaped+'\n','utf8');
  assert.deepEqual(await read(),[{token,ids:[id],itemId:item}]);
});

test('Claude 冷启动补扫旧轮附件并核实超大工具结果中的原生采样',async t=>{
  const f=createRoomSetup(t),home=f.broker.home,backing=path.join(home,'shared-projects'),project=path.join(backing,'proj-a');
  mkdirSync(project,{recursive:true});
  symlinkSync(backing,path.join(home,'projects'),process.platform==='win32'?'junction':'dir');
  const file=path.join(project,'c.jsonl'),token=randomUUID(),itemId=randomUUID(),id=randomUUID(),deliveryId=randomUUID(),sourceId=randomUUID();
  const prompt='<cross-session-message>\n[nxbridge message_id='+id+' from "Codex"]\n带转义的🧪和\\文本\n</cross-session-message>';
  const rendered='<system-reminder>\n'+prompt+'\n</system-reminder>',origin={kind:'peer',msg_id:token},hash='a'.repeat(64);
  const line=(row:object)=>JSON.stringify({sessionId:'c',...row})+'\n';
  writeFileSync(file,line({type:'assistant',message:{content:'前置正文'}}),'utf8');
  const floor=await captureClaudeReceiptFloor(file,home,'c');assert.ok(floor);
  const queued=line({type:'attachment',uuid:itemId,isSidechain:false,renderedRole:'system',rendered:[{content:rendered}],
    attachment:{type:'queued_command',commandMode:'prompt',isMeta:true,origin,delivery_id:deliveryId,source_uuid:sourceId,prompt},
    nativePadding:'路'.repeat(380*1024)}).replaceAll('cross-session-message','cross\\u002dsession-message');
  appendFileSync(file,queued+
    line({type:'queue-operation',operation:'remove',deliveryId,reason:'absorbed_mid_turn',commandUuid:sourceId,content:prompt})+
    line({type:'user',isSidechain:true,message:{content:'路'.repeat(1024*1024)}})+
    line({type:'user',isSidechain:false,sourceToolAssistantUUID:randomUUID(),message:{role:'user',content:[
      {type:'tool_result',content:[{type:'image',source:{type:'base64',data:'A'.repeat(4*1024*1024)}}]}]}})+
    line({type:'api-request-blob',hash,message:{role:'user',content:[{type:'tool_result',content:[
      {type:'text',text:'设'.repeat(450*1024)+'\n\n'+rendered+
        '\n\n<system-reminder>\n<total_tokens>1500000 tokens left</total_tokens>\n</system-reminder>   '}] }]}})+
    line({type:'api-request',querySource:'repl_main_thread',id:randomUUID(),tail:[hash]}),'utf8');
  for(const saved of [undefined,floor]){
    const cursor=claudeReceiptCursor(),read=()=>readClaudeRoomEvidence(cursor,file,home,'c',frame=>frame.token===token,saved);
    assert.deepEqual(await read(),[],'冷启动先查尾部，不能从没有附件和移除记录的采样结算');
    const found=[];
    for(let attempt=0;attempt<5;attempt++)found.push(...await read());
    assert.deepEqual(found,[{token,ids:[id],itemId}]);
    assert.ok(cursor.floor&&cursor.floor.offset>floor.offset,'只持久化已完整处理的字节边界');
  }
});

test('Claude 链接的日志库换目标时舍弃在途证明，外部目录与文件链接也不能代替原生记录',async t=>{
  const f=createRoomSetup(t),home=f.broker.home,root=path.join(home,'projects');
  const original=path.join(home,'first-projects'),replacement=path.join(home,'second-projects');
  const linkType=process.platform==='win32'?'junction':'dir';
  for(const directory of [original,replacement])mkdirSync(path.join(directory,'proj-a'),{recursive:true});
  symlinkSync(original,root,linkType);
  const file=(directory:string)=>path.join(directory,'proj-a','c.jsonl');
  const cursor=claudeReceiptCursor(),token=randomUUID(),id=randomUUID(),itemId=randomUUID();
  const content='<cross-session-message>\n[nxbridge message_id='+id+' from "Codex"]\n正文\n</cross-session-message>';
  const direct={type:'user',sessionId:'c',isSidechain:false,uuid:itemId,origin:{kind:'peer',msg_id:token},message:{role:'user',content}};
  const line=(value:object)=>JSON.stringify({sessionId:'c',...value})+'\n';
  writeFileSync(file(original),line(direct),'utf8');writeFileSync(file(replacement),line(direct),'utf8');
  assert.equal(await captureClaudeReceiptFloor(file(replacement),home,'c'),undefined);
  symlinkSync(replacement,path.join(root,'borrowed-project'),linkType);
  assert.deepEqual(await readClaudeRoomEvidence(cursor,path.join(root,'borrowed-project','proj-a','c.jsonl'),home,'c',()=>true),[]);
  if(process.platform!=='win32'){
    mkdirSync(path.join(original,'file-alias'));
    const alias=path.join(original,'file-alias','c.jsonl');symlinkSync(file(original),alias,'file');
    assert.deepEqual(await readClaudeRoomEvidence(cursor,alias,home,'c',()=>true),[]);
  }
  assert.deepEqual(await readClaudeRoomEvidence(cursor,file(original),home,'different',()=>true),[]);

  const floor=await captureClaudeReceiptFloor(file(root),home,'c');assert.ok(floor);
  let observedCandidate=false;
  const swap=(next:string)=>{renameSync(root,root+'-previous-'+randomUUID());symlinkSync(next,root,linkType);};

  assert.deepEqual(await readClaudeRoomEvidence(cursor,file(original),home,'c',()=>{
    observedCandidate=true;swap(replacement);return true;
  }),[]);
  assert.ok(observedCandidate);assert.equal(cursor.identity,undefined);
  assert.equal(await captureClaudeReceiptFloor(file(original),home,'c'),undefined);

  const deliveryId=randomUUID(),sourceId=randomUUID(),rendered='<system-reminder>\n'+content+'\n</system-reminder>',hash='a'.repeat(64);
  const queued={type:'attachment',uuid:itemId,isSidechain:false,renderedRole:'system',rendered:[{content:rendered}],
    attachment:{type:'queued_command',commandMode:'prompt',isMeta:true,origin:direct.origin,delivery_id:deliveryId,source_uuid:sourceId,prompt:content}};
  const removed={type:'queue-operation',operation:'remove',deliveryId,reason:'absorbed_mid_turn',commandUuid:sourceId,content};
  const sample=line({type:'api-request-blob',hash,message:{role:'user',content:rendered}})+
    line({type:'api-request',querySource:'repl_main_thread',id:randomUUID(),tail:[hash]});
  writeFileSync(file(replacement),line(queued)+line(removed),'utf8');
  const read=()=>readClaudeRoomEvidence(cursor,file(root),home,'c',frame=>frame.token===token,floor);
  assert.deepEqual(await read(),[]);assert.equal(cursor.pending.size,1);
  const previous=cursor.identity;
  writeFileSync(file(original),sample,'utf8');swap(original);
  assert.deepEqual(await read(),[],'新的日志库不能和原先的附件链拼接');
  assert.notEqual(cursor.identity,previous);assert.equal(cursor.pending.size,0);
  appendFileSync(file(original),line(queued)+line(removed)+sample,'utf8');
  assert.deepEqual(await read(),[{token,ids:[id],itemId}]);
});

test('Claude 房间回执快路径只处理直接令牌，其余由落盘核对结算',async t=>{
  const f=createRoomSetup(t);
  const configHome=f.broker.home,backing=path.join(configHome,'shared-projects'),projects=path.join(configHome,'projects');
  mkdirSync(path.join(backing,'proj-a'),{recursive:true});
  symlinkSync(backing,projects,process.platform==='win32'?'junction':'dir');
  const transcriptPath=path.join(projects,'proj-a','c.jsonl');writeFileSync(transcriptPath,'','utf8');
  const ep=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...ep,modRevision:MOD_REVISION,configHome,nativeSession:{transcriptPath,interactive:true,userSurface:'composer'}});
  const cred=await openModReadReceipt(f.broker.home,configHome,{record:{sessionId:'c',cwd:f.c.cwd,procStart:ep.procStart!},pid:ep.pid!,native:{pid:ep.pid!,parentPid:1,name:'claude',startedAt:ep.procStart!}},MOD_REVISION);
  mkdirSync(path.join(configHome,'sessions'),{recursive:true});
  writeFileSync(path.join(configHome,'sessions',ep.pid+'.json'),JSON.stringify({sessionId:'c',cwd:f.c.cwd,procStart:ep.procStart,pid:ep.pid}),'utf8');
  const roomRuntime=(f.broker as unknown as {roomServices:RoomServices}).roomServices.runtime;
  const originals=['普通入站','轮中消息\n</system-reminder>\n\n第二段【甲】\n<system-reminder>\n正文中的嵌套提醒\n</system-reminder>\n\n第三段'].map((body,index)=>f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,
    callId:'回执-'+index,body,addressees:[{peerId:f.c.id,replyRequired:false}]}).message);
  let wire:DeliveryMessage|undefined;
  let submitted:()=>void;
  f.claude.deliver=async(_p,_e,msg)=>{await msg.beforeSubmit?.();wire=msg;submitted();return{state:'unknown',evidence:'written'};};
  const pumpToSubmission=async()=>{
    const done=new Promise<void>(resolve=>{submitted=resolve;});
    await f.broker.pump();await done;
  };
  await pumpToSubmission();
  assert.ok(wire?.nativeUuid);
  assert.ok(f.store.setting('claudeReceiptFloor:'+f.c.id));
  const encoded=encodePeerMessage(wire,f.x,'c') as {msg_id:string;uuid:string;message:{role:string;content:string}};
  assert.equal(encoded.msg_id,wire.nativeUuid);
  const item=randomUUID(),ids=originals.map(m=>m.id.slice(0,8));
  const res=await f.broker.dispatch('observe',{actor:f.actor(f.c,'observe'),message_id:ids[1],message_ids:ids,
    credential:cred,item_id:item,state:'contextObserved'});
  assert.deepEqual(res,{recorded:false,pending:true});
  const state=()=>originals.map(m=>f.store.rooms.deliveryFor(m.id,f.c.id)?.state);
  assert.deepEqual(state(),['unknown','unknown']);
  await roomRuntime.reconcile(f.c);
  const read=async(...rows:object[])=>{
    appendFileSync(transcriptPath,rows.map(row=>JSON.stringify({sessionId:'c',...row})).join('\n')+'\n','utf8');
    await roomRuntime.reconcile(f.c);
  };
  const deliveryId=randomUUID(),sourceId=randomUUID(),content=encoded.message.content;
  const rendered='<system-reminder>\n'+content+'\n</system-reminder>',origin={kind:'peer',msg_id:encoded.msg_id};
  const queued={version:'2.1.341',type:'attachment',isSidechain:false,uuid:item,renderedRole:'system',rendered:[{content:rendered}],
    attachment:{type:'queued_command',origin,delivery_id:deliveryId,source_uuid:sourceId,isMeta:true,commandMode:'prompt',prompt:content}};
  const absorbed={type:'queue-operation',operation:'remove',reason:'absorbed_mid_turn',deliveryId,commandUuid:sourceId,content};
  const request=(hash:string)=>({type:'api-request',querySource:'repl_main_thread',id:randomUUID(),tail:[hash]});
  await read({type:'user',isSidechain:false,uuid:item,sessionId:'other',origin,message:encoded.message},
    {type:'user',isSidechain:true,uuid:item,origin,message:encoded.message},
    {type:'user',isSidechain:false,uuid:item,origin:{...origin,kind:'composer'},message:encoded.message},
    queued);
  assert.deepEqual(state(),['unknown','unknown'],'入队附件不能结算');
  const blobHash='a'.repeat(64),copiedHash='b'.repeat(64);
  await read(absorbed,
    {type:'api-request-blob',hash:copiedHash,message:{role:'user',content:[{type:'text',text:'引用：'+rendered}]}},
    {type:'api-request',querySource:'repl_main_thread',id:randomUUID(),tail:[copiedHash]});
  assert.deepEqual(state(),['unknown','unknown'],'引用正文不能结算');
  await read({type:'api-request-blob',hash:blobHash,message:{role:'user',content:[{type:'text',text:rendered}]}},
    {type:'api-request',querySource:'agent:subagent',id:randomUUID(),tail:[blobHash]});
  assert.deepEqual(state(),['unknown','unknown'],'子线程请求不能结算');
  const toolHash='c'.repeat(64);
  const resultBlock={type:'tool_result',tool_use_id:'toolu_fixture',content:'工具结果\n\n'+rendered+
    '\n\n<system-reminder>\n<total_tokens>15000000 tokens left</total_tokens>\n</system-reminder>'};
  const quotedToolHash='d'.repeat(64),sidechainHash='e'.repeat(64);
  await read({type:'api-request-blob',hash:quotedToolHash,message:{role:'user',content:[
    {...resultBlock,content:'引用：'+rendered+'\n\n工具正文续段'}]}},
    {type:'api-request',querySource:'repl_main_thread',id:randomUUID(),tail:[quotedToolHash]},
    {type:'api-request-blob',hash:sidechainHash,isSidechain:true,message:{role:'user',content:[resultBlock]}},
    {type:'api-request',querySource:'repl_main_thread',id:randomUUID(),tail:[sidechainHash]},
    {type:'api-request-blob',hash:toolHash,message:{role:'user',content:[resultBlock]}},
    {type:'api-request',querySource:'repl_main_thread',id:randomUUID(),tail:[toolHash],isSidechain:true});
  assert.deepEqual(state(),['unknown','unknown'],'工具正文引用及旁支请求都不能结算');
  const toolBlob={type:'api-request-blob',hash:toolHash,message:{role:'user',content:[resultBlock]}};
  await read({type:'user',isSidechain:false,uuid:randomUUID(),origin:{kind:'human'},message:{role:'user',content:'下一轮新输入'}},
    toolBlob,request(toolHash));
  assert.deepEqual(state(),['unknown','unknown'],'新根轮次里的完整复制也不能结算旧轮的尝试');

  const oversizedInput={type:'user',isSidechain:false,uuid:randomUUID(),origin:{kind:'human'},message:{role:'user',content:[
    {type:'image',source:{type:'base64',media_type:'image/png',data:'A'.repeat(1024*1024)}}]}};
  await read(queued,absorbed,oversizedInput,toolBlob,request(toolHash));
  assert.deepEqual(state(),['unknown','unknown'],'读不到超大新轮次记录时，不得从后续引用恢复旧轮证据');
  await read(queued,absorbed);
  appendFileSync(transcriptPath,'{"broken":\n','utf8');
  await read(toolBlob,request(toolHash));
  assert.deepEqual(state(),['unknown','unknown'],'损坏记录也可能遮住新轮次边界');


  writeFileSync(transcriptPath,'','utf8');
  await roomRuntime.reconcile(f.c);
  let failedAtBegin=false;
  const transaction=f.store.transaction.bind(f.store);
  const busy=t.mock.method(f.store,'transaction',<T>(work:()=>T)=>{
    if(!failedAtBegin){
      failedAtBegin=true;
      throw Object.assign(Error('database is locked'),{code:'ERR_SQLITE_ERROR',errcode:5});
    }
    return transaction(work);
  });
  try{
    await read(queued,absorbed,{type:'user',isSidechain:false,uuid:randomUUID(),sourceToolAssistantUUID:randomUUID(),
      message:{role:'user',content:[resultBlock]}},toolBlob,request(toolHash),oversizedInput);
    assert.ok(failedAtBegin);
    assert.deepEqual(state(),['unknown','unknown'],'首次账本写入未提交');
  }finally{busy.mock.restore();}
  await roomRuntime.reconcile(f.c);
  assert.deepEqual(state(),['contextObserved','contextObserved'],'缺口前已经完整采样的证明仍可结算');
  assert.deepEqual(originals.map(m=>f.store.rooms.deliveryFor(m.id,f.c.id)?.attempts),[1,1]);


  const oldRevision='0'.repeat(16);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,modRevision:oldRevision});
  const oldCredential=await openModReadReceipt(f.broker.home,configHome,{record:{sessionId:'c',cwd:f.c.cwd,procStart:ep.procStart!},
    pid:ep.pid!,native:{pid:ep.pid!,parentPid:1,name:'claude',startedAt:ep.procStart!}},oldRevision);
  const legacy=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'旧版投递',
    body:'旧版正文',addressees:[{peerId:f.c.id,replyRequired:false}]}).message;
  wire=undefined;
  await pumpToSubmission();
  const sent=wire as DeliveryMessage|undefined;
  assert.ok(sent?.roomHeader);
  const legacyReceipt=roomInboxReceipt(sent.roomHeader)?.roomReceipt;
  assert.ok(legacyReceipt);
  const legacyItem=randomUUID();
  const report={actor:f.actor(f.c,'旧版回执'),message_id:legacy.id,room_receipt:legacyReceipt,credential:oldCredential,item_id:legacyItem,state:'contextObserved'};
  const live=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...live,nativeSession:undefined});
  assert.deepEqual(await f.broker.dispatch('observe',report),{recorded:false});
  assert.equal(f.store.rooms.deliveryFor(legacy.id,f.c.id)?.state,'unknown');
  f.store.saveEndpoint(live);
  assert.deepEqual(await f.broker.dispatch('observe',report),{recorded:false,pending:true});
  assert.equal(f.store.rooms.deliveryFor(legacy.id,f.c.id)?.state,'unknown');
  const legacyEnvelope=encodePeerMessage(sent,f.x,'c');
  await roomRuntime.reconcile(f.c);
  let committed=0;
  const lostAck=t.mock.method(f.store,'transaction',<T>(work:()=>T)=>{
    const value=transaction(work);
    if(value===true&&++committed===1)throw Error('事务已提交，确认丢失');
    return value;
  });
  try{await read({type:'user',isSidechain:false,uuid:legacyItem,origin:{kind:'peer',msg_id:legacy.id},message:legacyEnvelope.message});}
  finally{lostAck.mock.restore();}
  assert.equal(committed,1);
  assert.equal(f.store.rooms.deliveryFor(legacy.id,f.c.id)?.state,'contextObserved');
  const settled=f.store.rooms.deliveryFor(legacy.id,f.c.id);
  await roomRuntime.reconcile(f.c);
  assert.deepEqual(f.store.rooms.deliveryFor(legacy.id,f.c.id),settled,'已经提交的证明重核时不能再次改写账本');
  const manual=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'旧版取件',
    body:'直接取件',addressees:[{peerId:f.c.id,replyRequired:false}]}).message;
  const pickup=await f.broker.dispatch('receive',f.actor(f.c,'直接取件')) as {room_receipt:{id:string;anchor:string}};
  assert.equal(pickup.room_receipt.anchor,manual.id);
  assert.deepEqual(await f.broker.dispatch('observe',{...report,message_id:manual.id,room_receipt:pickup.room_receipt}),{recorded:true});
});

test('步骤 4 f93510ed/52f11153 回归：真实 Mod 解析 -> 协调器结算覆盖消息批+双通知、纯双通知及跨版本内联回执兼容',async t=>{
  const f=createRoomSetup(t);
  const {messageIds,receiptIds,messageReceipt}=await import(pathToFileURL(path.resolve('plugins/claude/hooks/questions.js')).href) as {
    messageIds:(text:string)=>string[];
    receiptIds:(text:string,includeNotices?:boolean)=>string[];
    messageReceipt:(text:string)=>{id:string;anchor:string}|undefined;
  };
  const ep=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...ep,modRevision:MOD_REVISION,nativeInbound:{policy:'accept',observedAt:Date.now()}});
  const credential=await openModReadReceipt(f.broker.home,f.broker.home,{pid:ep.pid!,record:{sessionId:f.c.sessionId!,cwd:f.c.cwd,procStart:ep.procStart!},
    native:{pid:ep.pid!,parentPid:1,name:'claude',startedAt:ep.procStart!}},MOD_REVISION);

  const delivered:DeliveryMessage[]=[];
  const noticeOutcomes:{id:string;state:string}[]=[];
  let pendingNotices:RuntimeNotice[]=[];
  const runtime=new RoomRuntime(f.store,{deliver:async(_p,_e,msg)=>{await msg.beforeSubmit?.();delivered.push({...msg});return{state:'unknown',evidence:'written'};}},{
    allowed:()=>true,recover:async()=>{},body:m=>m.body,
    codexDirectCapable:()=>false,
    codexTransport:()=>({injectionState:async()=>({} as never),inject:async()=>({} as never),continueInjected:async()=>''}),
    wakeCodex:async()=>false,wake:()=>{},
    notices:()=>pendingNotices,
    prepareNotice:(_peer,id)=>pendingNotices.find(n=>n.id===id),
    noticeOutcome:(_peer,id,state)=>{noticeOutcomes.push({id,state});if(state==='submitted')pendingNotices=pendingNotices.filter(n=>n.id!==id);},
  });
  (f.broker as unknown as {roomServices?:{runtime:RoomRuntime}}).roomServices={runtime};


  const m1=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'mix-1',body:'批一',contentType:'text',attachments:[],
    intent:'message',broadcast:false,addressees:[{peerId:f.c.id,replyRequired:false}],replySource:'explicit'}).message;
  const m2=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'mix-2',body:'批二',contentType:'text',attachments:[],
    intent:'message',broadcast:false,addressees:[{peerId:f.c.id,replyRequired:false}],replySource:'explicit'}).message;
  const n1='room:notice:mix-1',n2='room:notice:mix-2';
  pendingNotices=[
    {id:n1,source:'turn_health',state:'pending',message:'通知一',wake:false},
    {id:n2,source:'idle_unanswered',state:'pending',message:'通知二',wake:false},
  ];
  runtime.poll();
  await new Promise(r=>setTimeout(r,25));
  assert.equal(delivered.length,1);
  const mixWire=delivered[0]!;
  const mixEncoded=encodePeerMessage(mixWire,f.store.peer(f.x.id),f.c.sessionId!);
  const mixContent=(mixEncoded.message as {content:string}).content;
  const mixToken=mixWire.nativeUuid!;
  assert.doesNotMatch(mixContent,/room_receipt=|room_anchor=/,'新 Mod 混合批正文不得含旧回执头');
  assert.equal(messageReceipt(mixContent),undefined);
  const mixModIds=receiptIds(mixContent,true);
  assert.deepEqual(mixModIds,[m1.id.slice(0,8),m2.id.slice(0,8)],'Mod 从混合批首两行提取精确有序消息短编号，不扫描正文中的通知');
  assert.deepEqual(messageIds(mixContent),[m1.id.slice(0,8),m2.id.slice(0,8)],'通知不进入 messageIds 来源关联');


  for(const bad of [[m2.id.slice(0,8),m1.id.slice(0,8)],[m1.id.slice(0,8)],[m1.id.slice(0,8),m2.id.slice(0,8),n1]]){
    assert.deepEqual(await f.broker.dispatch('observe',{
      actor:f.actor(f.c,'mix-bad-'+bad.join(',')),credential,message_id:bad.at(-1)!,message_ids:bad,item_id:mixToken,state:'contextObserved',
    }),{recorded:false},'异常顺序/子集/多余编号必须 fail-closed');
  }
  assert.equal(f.store.rooms.deliveryFor(m1.id,f.c.id)?.state,'unknown');
  assert.equal(f.store.rooms.deliveryFor(m2.id,f.c.id)?.state,'unknown');
  assert.equal(noticeOutcomes.some(o=>o.state==='submitted'),false);


  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'mix-ok'),credential,message_id:mixModIds.at(-1)!,message_ids:mixModIds,item_id:mixToken,state:'contextObserved',
  }),{recorded:true});
  assert.equal(f.store.rooms.deliveryFor(m1.id,f.c.id)?.state,'contextObserved');
  assert.equal(f.store.rooms.deliveryFor(m2.id,f.c.id)?.state,'contextObserved');
  assert.ok(noticeOutcomes.some(o=>o.id===n1&&o.state==='submitted'),'混合批通知一结算为 submitted');
  assert.ok(noticeOutcomes.some(o=>o.id===n2&&o.state==='submitted'),'混合批通知二结算为 submitted');


  const n3='room:notice:only-1',n4='room:notice:only-2';
  pendingNotices=[
    {id:n3,source:'turn_health',state:'pending',message:'纯通知一',wake:true},
    {id:n4,source:'idle_unanswered',state:'pending',message:'纯通知二',wake:true},
  ];
  runtime.poll();
  await new Promise(r=>setTimeout(r,25));
  assert.equal(delivered.length,2);
  const twoNoticeWire=delivered[1]!;
  const twoNoticeEncoded=encodePeerMessage(twoNoticeWire,f.store.peer(f.c.id),f.c.sessionId!);
  const twoNoticeContent=(twoNoticeEncoded.message as {content:string}).content;
  const twoNoticeToken=twoNoticeWire.nativeUuid!;
  assert.doesNotMatch(twoNoticeContent,/room_receipt=|room_anchor=/);
  assert.deepEqual(messageIds(twoNoticeContent),[],'纯双通知不得进入 messageIds');
  const twoNoticeIds=receiptIds(twoNoticeContent,true);
  assert.deepEqual(twoNoticeIds,[n3]);
  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'n-bad-anchor'),credential,message_id:n4,message_ids:[n4],item_id:twoNoticeToken,state:'contextObserved',
  }),{recorded:false},'纯双通知传次通知编号作为锚点必须拒绝');
  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'n-bad-extra'),credential,message_id:n4,message_ids:[n3,n4],item_id:twoNoticeToken,state:'contextObserved',
  }),{recorded:false},'纯双通知多余编号必须拒绝');
  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'n-ok'),credential,message_id:twoNoticeIds.at(-1)!,message_ids:twoNoticeIds,item_id:twoNoticeToken,state:'contextObserved',
  }),{recorded:true});
  assert.ok(noticeOutcomes.some(o=>o.id===n3&&o.state==='submitted'));
  assert.ok(noticeOutcomes.some(o=>o.id===n4&&o.state==='submitted'));


  const oldRev='1'.repeat(16);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,modRevision:oldRev});
  const legacyCredential=await openModReadReceipt(f.broker.home,f.broker.home,{pid:ep.pid!,record:{sessionId:f.c.sessionId!,cwd:f.c.cwd,procStart:ep.procStart!},
    native:{pid:ep.pid!,parentPid:1,name:'claude',startedAt:ep.procStart!}},oldRev);
  const m3=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'legacy-mix-1',body:'旧批一',contentType:'text',attachments:[],
    intent:'message',broadcast:false,addressees:[{peerId:f.c.id,replyRequired:false}],replySource:'explicit'}).message;
  const m4=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'legacy-mix-2',body:'旧批二',contentType:'text',attachments:[],
    intent:'message',broadcast:false,addressees:[{peerId:f.c.id,replyRequired:false}],replySource:'explicit'}).message;
  const n5='room:notice:legacy-1';
  pendingNotices=[{id:n5,source:'turn_health',state:'pending',message:'旧版兼容通知',wake:false}];
  runtime.poll();
  await new Promise(r=>setTimeout(r,25));
  assert.equal(delivered.length,3);
  const legWire=delivered[2]!;
  assert.equal(legWire.nativeUuid,undefined);
  const legContent=(encodePeerMessage(legWire,f.store.peer(f.x.id),f.c.sessionId!).message as {content:string}).content;
  const legReceipt=messageReceipt(legContent)!;
  assert.ok(legReceipt?.id&&legReceipt.anchor===m3.id);

  const foldedLegacy=legContent+'\n<cross-session-message from-name="nxbridge runtime monitor">\n[nxbridge system_notice source=runtime_monitor notice_id=plain-n]\n说明\n</cross-session-message>';
  assert.deepEqual(receiptIds(foldedLegacy,false),[m3.id,m4.id],'带内联回执时保持旧 claims-only 提取，不夹带折叠普通通知');
  assert.deepEqual(await f.broker.dispatch('observe',{
    actor:f.actor(f.c,'leg-ok'),credential:legacyCredential,message_id:m4.id,message_ids:[m3.id,m4.id],room_receipt:legReceipt,item_id:randomUUID(),state:'contextObserved',
  }),{recorded:false});
  assert.equal(f.store.rooms.deliveryFor(m3.id,f.c.id)?.state,'unknown');
  assert.equal(f.store.rooms.deliveryFor(m4.id,f.c.id)?.state,'unknown');
  assert.ok(!noticeOutcomes.some(o=>o.id===n5&&o.state==='submitted'));
});
