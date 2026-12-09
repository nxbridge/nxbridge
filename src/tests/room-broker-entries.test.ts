import assert from 'node:assert/strict';
import {observedUserOrigin} from '../broker/rooms/native-user.js';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {crc32,deflateSync} from 'node:zlib';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {openModReadReceipt} from '../integration/mod/mod-read-receipt.js';
import {ImageSnapshots} from '../media/snapshots.js';
import {atomicJson} from '../shared/files.js';
import type {Room,RoomAttachment} from '../shared/room-model.js';
import {Store} from '../storage/store.js';
import type {Actor,Peer} from '../types.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';
import {modelError} from '../integration/mcp/model-error.js';
import {roomHeader} from '../broker/rooms/presentation.js';
import {BridgeError} from '../shared/errors.js';
import type {RuntimeNotice} from '../broker/health/contracts.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';

class ImageCodex extends FakeAdapter {
  async imageState(peer:Peer){
    return{sessionId:peer.sessionId!,model:'test-image-model',runtimeId:'fixture',providerId:'openai',config:{},inputModalities:['text','image']};
  }
}

function setup(t:TestContext){
  const scratch=temporaryDirectory(),home=scratch.directory,store=new Store(':memory:');
  const codex=new ImageCodex(),claude=new FakeAdapter(),agy=new AgyAdapter(home,{},async()=>{throw new Error('此夹具不会启动原生后台。');});
  const config={...DEFAULT_CONFIG,agyRooms:false,implicit:'never' as const,codexBinary:process.execPath,claudeBinary:process.execPath,
    codexHome:home,claudeHome:home};
  const broker=new Broker(store,config,{codex,claude,agy} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await scratch.cleanup();});
  const claudeInput=registration('claude','c',{state:'ready'});
  claudeInput.endpoint.configHome=home;
  claudeInput.endpoint.roomCapability=1;
  claudeInput.endpoint.modRevision='ed01abcd2389f456';
  claudeInput.endpoint.imageReceiver={model:'claude-sonnet-4-6',provider_mode:'anthropic',base_url:null};
  mkdirSync(path.join(home,'sessions'),{recursive:true});
  atomicJson(path.join(home,'sessions',process.pid+'.json'),{sessionId:'c',pid:process.pid,procStart:claudeInput.endpoint.procStart});
  const c=store.register(claudeInput),x=store.register(registration('codex','x',{state:'ready'})),
    y=store.register(registration('codex','y',{state:'ready'}));
  const actor=(peer:Peer,callId:string):Actor=>{
    const binding=store.bindings.current(peer.id);
    return{host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  broker.installRoomSupport();
  const accept=(room:Room,sender:Peer,recipient:Peer,callId:string,body:string,attachments:RoomAttachment[]=[])=>
    store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,senderId:sender.id,callId,body,
      addressees:[{peerId:recipient.id,replyRequired:false}],...(attachments.length?{contentType:'text_images',attachments}:{})}).message;
  return{broker,store,c,x,y,actor,accept,home};
}

test('AGY 工具身份入口校验请求后交给当前原生进程归属核验',async t=>{
  const f=setup(t),services=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  const input={token:'launch-token',bridge_pid:process.pid,bridge_proc_start:'bridge-generation'};
  await assert.rejects(f.broker.dispatch('agy.mcp.identity',input),{code:'agy_room_changed'});
  const returned={verified:true},calls:unknown[][]=[];
  t.mock.method(services.agy,'mcpIdentity',async(...args:unknown[])=>{calls.push(args);return returned;});
  assert.equal(await f.broker.dispatch('agy.mcp.identity',input),returned);
  assert.deepEqual(calls,[[input.token,input.bridge_pid,input.bridge_proc_start]]);
  for(const invalid of [{...input,bridge_pid:0},{...input,bridge_proc_start:''},{...input,permission:'bypass'}])
    await assert.rejects(f.broker.dispatch('agy.mcp.identity',invalid));
  assert.equal(calls.length,1);
});

test('两人入口不忽略明确的第三方地址或结案，原搭档地址仍可发信',async t=>{
  const f=setup(t);f.store.pair(f.c.id,f.x.id);
  const before=f.store.messages().length;
  await assert.rejects(f.broker.dispatch('send',{actor:f.actor(f.x,'wrong-target'),to:f.y.id,message:'不能误投给原搭档'}),{code:'unknown_room_member'});
  await assert.rejects(f.broker.dispatch('send',{actor:f.actor(f.x,'pair-close'),close_topic:true,message:'不能悄悄丢掉结案标记'}),{code:'room_topic_required'});
  assert.equal(f.store.messages().length,before);
  const sent=await f.broker.dispatch('send',{actor:f.actor(f.x,'right-target'),to:'claude',message:'仍发给当前搭档'}) as {message_id:string};
  assert.equal(f.store.message(sent.message_id).to,f.c.id);
});

test('未配对时明确的第三方地址不会进入自动配对草稿',async t=>{
  const f=setup(t);
  await assert.rejects(f.broker.dispatch('send',{actor:f.actor(f.x,'unpaired-target'),to:f.y.id,message:'先验证地址'}),{code:'room_required'});
  assert.equal(f.store.messages().length,0);assert.equal(f.store.cooperationFor(f.x.id),undefined);
});

test('已入账的配对消息保留原回执，即使提交后的投递说明查询失败',async t=>{
  const f=setup(t);
  f.store.pair(f.c.id,f.x.id);
  const runtime=(f.broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  t.mock.method(runtime,'communicationTip',()=>{throw new Error('提交后读取投递说明失败');});
  const actor=f.actor(f.x,'pair-post-commit'),result=await f.broker.dispatch('send',{actor,message:'只入账一次'}) as Record<string,unknown>;
  const saved=f.store.messageByCall(f.x.id,'x:pair-post-commit');
  assert.ok(saved);
  assert.equal(result.message_id,saved.id);
  assert.equal(result.persisted,true);
  assert.equal(result.read_confirmed,false);
  assert.equal(result.status,'unverified');
  assert.ok(f.store.faults.status().some(fault=>fault.stage==='send_result:pair'));
  await assert.rejects(f.broker.dispatch('send',{actor,message:'原编号不能提交另一条消息'}),{code:'idempotency_conflict'});
  assert.equal(f.store.messages().length,1);
});

test('房间发送区分写入回滚和提交后的展示失败',async t=>{
  const f=setup(t),room=f.store.rooms.create([f.c.id,f.x.id,f.y.id]);
  const services=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  const actor=f.actor(f.x,'room-post-commit'),input={actor,message:'保持本次原编号',to:f.c.id};
  const remember=t.mock.method(services,'remember',()=>{throw new Error('入账事务内保存证据失败');});
  await assert.rejects(f.broker.dispatch('room.send',input),/入账事务内保存证据失败/);
  assert.deepEqual(f.store.rooms.history(room.id),[]);
  remember.mock.restore();
  t.mock.method(services.agy,'status',()=>{throw new Error('提交后读取成员状态失败');});
  const result=await f.broker.dispatch('room.send',input) as Record<string,unknown>;
  const saved=f.store.rooms.history(room.id);
  assert.equal(saved.length,1);
  assert.equal(result.message_id,saved[0]!.id);
  assert.equal(result.room_id,room.id);
  assert.equal(result.persisted,true);
  assert.equal(result.status,'unverified');
  assert.ok(f.store.faults.status().some(fault=>fault.stage==='send_result:room'));
});

function pixel():Buffer{
  const chunk=(name:string,data:Buffer)=>{
    const body=Buffer.concat([Buffer.from(name),data]),size=Buffer.alloc(4),crc=Buffer.alloc(4);
    size.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(body));
    return Buffer.concat([size,body,crc]);
  };
  const header=Buffer.alloc(13);header.writeUInt32BE(1);header.writeUInt32BE(1,4);header[8]=8;header[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),
    chunk('IDAT',deflateSync(Buffer.from([0,80,160,240]))),chunk('IEND',Buffer.alloc(0))]);
}

async function snapshot(f:ReturnType<typeof setup>,peer:Peer,turn='user-image'){
  const data=pixel(),epoch=f.store.bindings.current(peer.id)?.epoch??f.store.endpoint(peer.id)!.epoch;
  const [asset]=await new ImageSnapshots(f.home,f.store.media).capture({variant:'host_prepared',origin:{originPeerId:peer.id,
    sourceSessionId:peer.sessionId!,sourceEpoch:epoch,sourceTurnId:turn},
    images:[{sourceImageId:'#1',label:'采集截图',mediaType:'image/png',data}]});
  return{ref:asset!.id,base64:data.toString('base64')};
}

test('带用户图片的首次发信随统一组队原子保存，组队不改变原图引用权限',async t=>{
  const f=setup(t),image=await snapshot(f,f.c);
  f.broker.config.implicit='on-demand';
  t.mock.method(f.broker,'pump',async()=>{});
  const result=await f.broker.dispatch('send',{actor:{...f.actor(f.c,'image-first'),formationCapability:1},message:'图片原任务',image_refs:[image.ref]}) as
    {plan:{status:string;receipt:{draft_message_id:string;room_id:string}}};
  assert.equal(result.plan.status,'committed');
  const saved=f.store.rooms.message(result.plan.receipt.draft_message_id)!;
  assert.equal(saved.body,'图片原任务');assert.equal(saved.contentType,'text_images');assert.equal(saved.attachments.length,1);
  assert.equal(f.store.rooms.history(result.plan.receipt.room_id).length,1);
});

test('房间状态显示成员启动失败的原因代码，模型结果不带原生失败详情',async t=>{
  const f=setup(t),room=f.store.rooms.create([f.c.id,f.x.id,f.y.id]);
  f.store.updatePeer(f.x.id,{state:'offline',launchFailure:{at:Date.now(),code:'formation_origin_disabled',message:'内部原生详情不直接转给模型'}});
  const result=await f.broker.dispatch('status',{actor:f.actor(f.c,'failed-member'),model_view:true}) as
    {members:{member_id:string;address:string;launch_failure?:{code:string}}[];lines:string[]};
  const failed=result.members.find(member=>member.member_id===f.x.id)!;
  assert.equal(failed.launch_failure!.code,'formation_origin_disabled');
  assert.match(result.lines.find(line=>line.startsWith('nxbridge:'+failed.address+' '))!,/waiting: nxbridge is off for the window that formed the room/);
  assert.equal(f.store.rooms.members(room.id).length,3);
  assert.equal(JSON.stringify(result).includes('内部原生详情'),false);
});

function modReader(f:ReturnType<typeof setup>){
  const endpoint=f.store.endpoint(f.c.id)!;
  const pid=endpoint.pid!,procStart=endpoint.procStart!;
  return openModReadReceipt(f.home,f.home,{pid,record:{sessionId:f.c.sessionId!,cwd:f.home,procStart},
    native:{pid,parentPid:1,name:'claude',startedAt:procStart}},endpoint.modRevision);
}

type NativeBlocks=Array<{type:'text';text:string}|{type:'image';data?:string;source?:{data:string}}>;
function blocks(value:unknown,key:'result'|'mcp_content'){
  const wire=(value as Record<string,NativeBlocks>)[key];
  assert.ok(Array.isArray(wire)&&wire[0]?.type==='text');
  return{wire,packet:JSON.parse(wire[0].text)};
}

test('房间状态保留实际模型和权限边，成员变化只保留最新被动通知',async t=>{
  const f=setup(t),room=f.store.rooms.create([f.c.id,f.x.id,f.y.id]);
  const {broker,store,c,x,y}=f;
  store.updatePeer(c.id,{permission:'bypass'});
  const rooms=broker.roomCoordinator!;
  const notices=(peer:Peer)=>(broker as unknown as {roomNotices(peer:Peer):RuntimeNotice[]}).roomNotices(peer)
    .filter(notice=>notice.kind==='room:member_facts');
  rooms.refreshMemberFacts();
  const actor=f.actor(x,'member-facts');
  const status=await broker.dispatch('status',{actor,model_view:true}) as {
    members:{member_id:string;model:string|null;model_family:string}[];
    permission_edges:{sender_member_id:string;receiver_member_id:string}[];
  };
  assert.equal(status.members.find(member=>member.member_id===c.id)?.model,'claude-sonnet-4-6');
  assert.deepEqual(status.permission_edges.map(edge=>[edge.sender_member_id,edge.receiver_member_id]),[[x.id,c.id],[y.id,c.id]]);
  store.observeRuntimeModel(c,'claude-opus-4-6');rooms.refreshMemberFacts();
  assert.equal(notices(x).length,1);
  assert.equal(notices(x)[0]?.wake,false);
  store.observeRuntimeModel(c,'claude-haiku-4-5-20251001');rooms.refreshMemberFacts();
  assert.equal(notices(x).length,1);
  assert.match(notices(x)[0]!.message,/claude-haiku-4-5-20251001/);
  store.rooms.leave(room.id,c.id);
  assert.equal(notices(x).length,0);
});

test('宿主发信入口按房间寻址并传递结案意图，能力握手与状态可见',async t=>{
  const f=setup(t),room=f.store.rooms.create([f.c.id,f.x.id,f.y.id]),image=await snapshot(f,f.x);
  const status=await f.broker.dispatch('room.status',{actor:f.actor(f.x,'status')}) as {capabilities:{room:boolean;images:boolean};members:unknown[]};
  assert.equal(status.capabilities.room,true);
  assert.equal(status.capabilities.images,true);
  assert.equal(status.members.length,3);
  const sent=await f.broker.dispatch('send',{actor:f.actor(f.x,'topic'),to:[f.c.id,f.y.id],message:'请共同处理',image_refs:[image.ref]}) as
    {message_id:string;topic_id:string;resolved_addressees:string[]};
  assert.deepEqual(new Set(sent.resolved_addressees),new Set([f.c.name,f.y.name]));
  assert.deepEqual(f.store.rooms.message(sent.message_id)?.attachments,[{ref:image.ref}]);
  const closed=await f.broker.dispatch('send',{actor:f.actor(f.x,'close'),to:'all',in_reply_to:sent.message_id,close_topic:true,message:'事情已处理'}) as
    {room_id:string;intent:string;topic_id:string};
  assert.equal(closed.room_id,room.id);
  assert.equal(closed.intent,'close');
  assert.equal(closed.topic_id,sent.topic_id);
  assert.ok(f.store.rooms.topic(sent.topic_id)?.closedAt);
});

test('房间发信结果使用实际地址和 Gemini 状态，报错保留当前成员名单',async t=>{
  const f=setup(t),agy=f.store.placeholder('agy',f.x.cwd);
  f.store.updatePeer(agy.id,{name:'Gemini'});
  f.store.rooms.create([f.c.id,f.x.id,agy.id]);
  const actor=f.actor(f.x,'member-status');
  const status=await f.broker.dispatch('room.status',{actor}) as {agy:{status_text:{en:string;zh:string}};lines:string[]};
  assert.match(status.agy.status_text.zh,/Gemini.*关闭/);
  assert.ok(status.lines.some(line=>line.includes(status.agy.status_text.en)));
  const facts=await f.broker.dispatch('recovery.facts',{actor}) as {text:string};
  assert.ok(facts.text.includes(status.agy.status_text.en));
  const shown=await f.broker.dispatch('status',{actor,model_view:true}) as {agy:{status_text:{en:string;zh?:string}}};
  assert.equal(shown.agy.status_text.zh,undefined);assert.equal(shown.agy.status_text.en,status.agy.status_text.en);
  assert.doesNotMatch(JSON.stringify(shown.agy),/\p{Script=Han}/u);
  const direct=await f.broker.dispatch('send',{actor:{...actor,callId:'named'},to:'Gemini',message:'保留这个任务'}) as {model_text:string;agy?:unknown};
  assert.match(direct.model_text,/to Gemini;/);assert.ok(direct.model_text.includes(status.agy.status_text.en));
  assert.equal(direct.agy,undefined);assert.doesNotMatch(JSON.stringify(direct),/\p{Script=Han}/u);
  for(const to of ['all','op']){
    const result=await f.broker.dispatch('send',{actor:{...actor,callId:to},to,message:'发送范围 '+to}) as {model_text:string};
    assert.ok(result.model_text.includes('; to '+to+';'));assert.doesNotMatch(result.model_text,/to (?:operator|progress)/);
    if(to==='all')assert.ok(result.model_text.includes(status.agy.status_text.en));
  }
  await assert.rejects(f.broker.dispatch('send',{actor:{...actor,callId:'missing'},to:'missing',message:'不应保存'}),error=>{
    const result=modelError(error);assert.equal(result.code,'unknown_room_member');
    assert.match(result.message,/no member 'missing'.*Gemini/);assert.match(result.user_text!,/当前成员/);
    assert.doesNotMatch(result.user_text!,/[a-f0-9]{8}-[a-f0-9-]{27,}/i);return true;
  });
  f.store.rooms.setPaused(f.store.cooperationFor(f.x.id)!.id,true);
  await assert.rejects(f.broker.dispatch('send',{actor:{...actor,callId:'paused'},to:'Gemini',message:'等待恢复'}),error=>{
    assert.match(modelError(error).user_text!,/房间已暂停/);return true;
  });
});

test('多人回复标头按收件宿主给出唯一可复制地址，旧配对的父关联保留原字段',t=>{
  const f=setup(t),agy=f.store.placeholder('agy',f.x.cwd),room=f.store.rooms.create([f.c.id,f.x.id,agy.id]);
  const parent=f.accept(room,f.c,f.x,'parent','父消息');
  const reply=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.x.id,callId:'reply',body:'答复',
    inReplyTo:parent.id,addressees:[{peerId:f.c.id,replyRequired:false},{peerId:agy.id,replyRequired:false}]}).message;
  for(const peer of [f.c,agy]){
    const header=roomHeader(f.store,reply,f.store.rooms.deliveryFor(reply.id,peer.id)!);
    assert.ok(header.includes(' re='+parent.id));
    if(peer.host==='claude'){
      assert.ok(header.includes('; reply: nxbridge:'));assert.equal(header.includes('in_reply_to='),false);
    }else{
      assert.ok(header.includes('; reply: in_reply_to='+reply.id.slice(0,8)));
      assert.equal(header.match(/in_reply_to=/g)?.length,1);
    }
  }
  const codexHeader=roomHeader(f.store,parent,f.store.rooms.deliveryFor(parent.id,f.x.id)!);
  assert.ok(codexHeader.includes('; reply: in_reply_to='+parent.id.slice(0,8)));
  const legacy=setup(t),pair=legacy.store.pair(legacy.c.id,legacy.x.id),pairRoom=legacy.store.rooms.room(pair.id)!;
  const original=legacy.accept(pairRoom,legacy.c,legacy.x,'pair-parent','配对父消息');
  const response=legacy.store.rooms.accept({roomId:pair.id,senderId:legacy.x.id,expectedRevision:pairRoom.revision,callId:'pair-reply',body:'配对回复',
    inReplyTo:original.id,addressees:[{peerId:legacy.c.id,replyRequired:false}]}).message;
  assert.ok(roomHeader(legacy.store,response,legacy.store.rooms.deliveryFor(response.id,legacy.c.id)!).includes(' in_reply_to='+original.id));
});

test('统一组队纳入 Gemini 只排入被动加入通知，不唤醒空闲成员',async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id);
  for(const peer of [f.c,f.x])f.store.saveEndpoint({...f.store.endpoint(peer.id)!,roomCapability:1});
  f.broker.config.agyRooms=true;f.broker.config.agyBinary=process.execPath;f.broker.config.implicit='on-demand';
  await f.broker.dispatch('room.formation.prepare',{actor:f.actor(f.x,'grow')});
  assert.equal(f.store.rooms.members(pair.id).length,3);
  const health=(f.broker as unknown as {deliveryHealth:{peek(roomId:string,peerId:string):RuntimeNotice[]}}).deliveryHealth;
  for(const peer of [f.c,f.x]){
    const notices=health.peek(pair.id,peer.id).filter(notice=>notice.kind==='room:member_joined');
    assert.equal(notices.length,1);assert.equal(notices[0]!.wake,false);
  }
  const transaction=f.store.transaction.bind(f.store);let writes=0;
  t.mock.method(f.store,'transaction',<T>(work:()=>T)=>{writes++;return transaction(work);});
  const view=f.broker as unknown as {roomNotices(peer:Peer):RuntimeNotice[]};
  for(const peer of [f.c,f.x])assert.equal(view.roomNotices(peer).length,1);
  assert.equal(writes,0);
});

test('桌面用户窗口收到模型可见的原生提问，不能因界面存在而隐藏无法弹出的表单',async t=>{
  const f=setup(t),agy=f.store.placeholder('agy',f.c.cwd),room=f.store.rooms.create([f.c.id,f.x.id,agy.id]);
  const internal=f.broker as unknown as {nativeFormInMod(peer:Peer):boolean;roomNotices(peer:Peer):RuntimeNotice[];modReads:{composer(peerId:string,epoch:string):boolean}};
  t.mock.method(internal.modReads,'composer',()=>true);
  const endpoint=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...endpoint,nativeSession:{interactive:false,userSurface:'desktop'}});
  const origin=observedUserOrigin(f.store,f.c.id,room.id)!;
  assert.ok(origin,'桌面用户窗口仍是原生请求的正确接收方');
  assert.equal(internal.nativeFormInMod(f.c),false);
  const native=(f.broker as unknown as {roomServices:RoomServices}).roomServices.nativeUser;
  const result=native.present({origin,request:{route:{roomId:room.id,memberId:agy.id,membershipId:f.store.rooms.membership(room.id,agy.id)!.id,
    generation:'fixture',sessionId:'agy-native'},origin:null,requestKey:'desktop-form',kind:'form',message:'请用户确认',requestedSchema:{type:'object',properties:{}}},
    expiresAt:Date.now()+120_000,signal:new AbortController().signal});
  assert.equal(internal.roomNotices(f.c).some(notice=>notice.kind==='room:native_user'),true);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:true,userSurface:'composer'}});
  assert.equal(internal.nativeFormInMod(f.c),true);
  assert.equal(internal.roomNotices(f.c).some(notice=>notice.kind==='room:native_user'),false);
  native.close();assert.equal(await result,undefined);
});

test('表单显示能力变化后仍保留原请求通知，说明查询失败不覆盖原始错误',async t=>{
  const f=setup(t),agy=f.store.placeholder('agy',f.c.cwd),room=f.store.rooms.create([f.c.id,f.x.id,agy.id]);
  const internal=f.broker as unknown as {nativeFormInMod():boolean;roomNotices(peer:Peer):RuntimeNotice[];dispatchRequest():Promise<unknown>;recordModCall():void};
  let renderable=true;
  t.mock.method(internal,'nativeFormInMod',()=>renderable);
  const native=(f.broker as unknown as {roomServices:RoomServices}).roomServices.nativeUser,actor=f.actor(f.c,'pending'),endpoint=f.store.endpoint(f.c.id)!;
  const result=native.present({origin:{peerId:f.c.id,sessionId:actor.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:actor.binding?.epoch},
    request:{route:{roomId:room.id,memberId:agy.id,membershipId:f.store.rooms.membership(room.id,agy.id)!.id,generation:'fixture',sessionId:'agy-native'},
      origin:null,requestKey:'form',kind:'form',message:'原生表单',requestedSchema:{type:'object',properties:{}}},
    expiresAt:Date.now()+120_000,signal:new AbortController().signal});
  assert.equal(internal.roomNotices(f.c).some(notice=>notice.kind==='room:native_user'),false);
  renderable=false;
  assert.equal(internal.roomNotices(f.c).some(notice=>notice.kind==='room:native_user'),true);
  assert.equal(internal.roomNotices(f.c).find(notice=>notice.kind==='room:native_user')?.wake,true);
  native.close();assert.equal(await result,undefined);
  const original=new BridgeError('paused','原本的暂停错误');let recorded=false;
  t.mock.method(internal,'dispatchRequest',async()=>{throw original;});
  t.mock.method(f.store,'peersForSession',()=>{throw new BridgeError('storage_busy','说明查询暂时不可用');});
  t.mock.method(internal,'recordModCall',()=>{recorded=true;});
  await assert.rejects(f.broker.dispatch('send',{actor:{host:'codex',sessionId:'x',callId:'error'}}),error=>error===original);
  assert.equal(recorded,true);
});

test('原生表单经协调器领取、关闭和作答，租约只向请求的发起窗口开放',async t=>{
  const f=setup(t),agy=f.store.placeholder('agy',f.x.cwd),room=f.store.rooms.create([f.c.id,f.x.id,agy.id]);
  const native=(f.broker as unknown as {roomServices:RoomServices}).roomServices.nativeUser;
  const actor=f.actor(f.x,'native-form'),other=f.actor(f.c,'other-window'),endpoint=f.store.endpoint(f.x.id)!;
  const result=native.present({origin:{peerId:f.x.id,sessionId:actor.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:actor.binding?.epoch},
    request:{route:{roomId:room.id,memberId:agy.id,membershipId:f.store.rooms.membership(room.id,agy.id)!.id,
      generation:'fixture',sessionId:'agy-native'},origin:null,requestKey:'permission',kind:'permission',toolCall:{title:'修改文件'},
      options:[{optionId:'deny',name:'拒绝一次',kind:'reject_once'}]},expiresAt:Date.now()+120_000,signal:new AbortController().signal});
  const pending=await f.broker.dispatch('native-user.status',{actor}) as {requests:{request_id:string;claimed:boolean}[]};
  assert.equal(pending.requests.length,1);
  const request_id=pending.requests[0]!.request_id;
  assert.equal(pending.requests[0]!.claimed,false);
  await assert.rejects(f.broker.dispatch('native-user.claim',{actor:other,request_id}));
  await assert.rejects(f.broker.dispatch('native-user.claim',{actor:other,request_id,source:'mod',credential:await modReader(f)}),
    {code:'composer_unverified'});
  const claim=await f.broker.dispatch('native-user.claim',{actor,request_id}) as {lease:string;options:{id:string;kind:string}[]};
  assert.deepEqual(claim.options,[{id:'deny',label:'拒绝一次',kind:'reject_once'}]);
  assert.deepEqual(await f.broker.dispatch('native-user.release',{actor,request_id,lease:claim.lease}),{pending:true});
  const reopened=await f.broker.dispatch('native-user.claim',{actor,request_id}) as {lease:string};
  await assert.rejects(f.broker.dispatch('native-user.answer',{actor,request_id,lease:claim.lease,action:'accept',content:{option:'deny'}}),
    {code:'native_request_expired'});
  assert.deepEqual(await f.broker.dispatch('native-user.answer',{actor,request_id,lease:reopened.lease,action:'accept',content:{option:'deny'}}),{applied:true});
  assert.deepEqual(await result,{kind:'permission',outcome:'selected',optionId:'deny'});
  assert.deepEqual(await f.broker.dispatch('native-user.status',{actor}),{requests:[]});
});

for(const ending of ['answer','expire','abort'] as const)test(`原生请求 ${ending} 后取消通知，后来的终止事实仍可领取`,async t=>{
  const f=setup(t),agy=f.store.placeholder('agy',f.c.cwd),room=f.store.rooms.create([f.c.id,f.x.id,agy.id]);
  const internal=f.broker as unknown as {nativeFormInMod():boolean;enqueueRoomNotice(peerId:string,id:string,message:string,kind:string,wake?:boolean):void;
    roomNotices(peer:Peer):RuntimeNotice[];prepareRoomNotice(peer:Peer,id:string):RuntimeNotice|undefined};
  t.mock.method(internal,'nativeFormInMod',()=>true);
  const native=(f.broker as unknown as {roomServices:RoomServices}).roomServices.nativeUser,actor=f.actor(f.c,'finished'),endpoint=f.store.endpoint(f.c.id)!;
  const signal=new AbortController(),now=Date.now();
  const result=native.present({origin:{peerId:f.c.id,sessionId:actor.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:actor.binding?.epoch},
    request:{route:{roomId:room.id,memberId:agy.id,membershipId:f.store.rooms.membership(room.id,agy.id)!.id,generation:'fixture',sessionId:'agy-native'},
      origin:null,requestKey:'form',kind:'form',message:'待填写',requestedSchema:{type:'object',properties:{}}},expiresAt:now+5000,signal:signal.signal});
  const id=native.status(f.c.id)[0]!.request_id;
  if(ending==='answer'){
    const claim=native.claim(actor,id);
    native.answer(actor,{request_id:id,lease:claim.lease,action:'accept',content:{}});
  }else if(ending==='expire'){
    t.mock.method(Date,'now',()=>now+5001);f.store.transaction(()=>internal.roomNotices(f.c));
  }else signal.abort();
  assert.equal(f.broker.deliveryHealth.noticeState(room.id,f.c.id,id),'denied');
  internal.enqueueRoomNotice(f.c.id,'terminal','terminal delivery fact','delivery_terminal');
  const offered=internal.roomNotices(f.c);
  assert.equal(offered.length,1);assert.equal(offered[0]!.id,'terminal');assert.equal(offered[0]!.wake,true);
  const prepared=internal.prepareRoomNotice(f.c,'terminal')!;
  assert.equal(prepared.message,'terminal delivery fact');assert.deepEqual(prepared.componentIds,['terminal']);
  assert.equal((await result)?.kind,ending==='answer'?'form':undefined);
});

for(const hiddenFirst of [true,false])test(`原生请求隐藏在${hiddenFirst?'首':'后'}位时不影响被动通知正文和唤醒`,async t=>{
  const f=setup(t),agy=f.store.placeholder('agy',f.c.cwd),room=f.store.rooms.create([f.c.id,f.x.id,agy.id]);
  const internal=f.broker as unknown as {nativeFormInMod():boolean;enqueueRoomNotice(peerId:string,id:string,message:string,kind:string,wake?:boolean):void;
    roomNotices(peer:Peer):RuntimeNotice[];prepareRoomNotice(peer:Peer,id:string):RuntimeNotice|undefined};
  let inMod=true;t.mock.method(internal,'nativeFormInMod',()=>inMod);
  const passive=()=>internal.enqueueRoomNotice(f.c.id,'joined','member joined','member_joined',false);
  if(!hiddenFirst)passive();
  const native=(f.broker as unknown as {roomServices:RoomServices}).roomServices.nativeUser,actor=f.actor(f.c,'mixed'),endpoint=f.store.endpoint(f.c.id)!;
  const result=native.present({origin:{peerId:f.c.id,sessionId:actor.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:actor.binding?.epoch},
    request:{route:{roomId:room.id,memberId:agy.id,membershipId:f.store.rooms.membership(room.id,agy.id)!.id,generation:'fixture',sessionId:'agy-native'},
      origin:null,requestKey:'form',kind:'form',message:'待填写',requestedSchema:{type:'object',properties:{}}},
    expiresAt:Date.now()+5000,signal:new AbortController().signal});
  const id=native.status(f.c.id)[0]!.request_id;
  if(hiddenFirst)passive();
  const offered=internal.roomNotices(f.c);
  assert.equal(offered.length,1);assert.equal(offered[0]!.wake,false);assert.equal(offered[0]!.message,'member joined');
  assert.deepEqual(offered[0]!.componentIds,['joined']);
  assert.equal(internal.prepareRoomNotice(f.c,id),undefined);
  const prepared=internal.prepareRoomNotice(f.c,'joined')!;
  assert.equal(prepared.wake,false);assert.equal(prepared.message,'member joined');
  assert.equal(f.broker.deliveryHealth.noticeState(room.id,f.c.id,id),'pending');
  inMod=false;
  assert.equal(internal.roomNotices(f.c)[0]?.id,id);
  assert.equal(internal.prepareRoomNotice(f.c,id)?.wake,true);
  native.close();await result;
});

test('旧上下文和没有活动请求的残留通知先撤销，新上下文的终止事实可独立领取',t=>{
  const f=setup(t),agy=f.store.placeholder('agy',f.c.cwd),room=f.store.rooms.create([f.c.id,f.x.id,agy.id]);
  const internal=f.broker as unknown as {enqueueRoomNotice(peerId:string,id:string,message:string,kind:string,wake?:boolean):void;
    roomNotices(peer:Peer):RuntimeNotice[];prepareRoomNotice(peer:Peer,id:string):RuntimeNotice|undefined};
  internal.enqueueRoomNotice(f.c.id,'old','old context fact','delivery_terminal');
  const endpoint=f.store.endpoint(f.c.id)!;
  f.store.deactivate(f.c.id);
  f.store.saveEndpoint({...endpoint,epoch:'new-context',active:true});
  internal.enqueueRoomNotice(f.c.id,'orphan','request from a previous broker','native_user');
  internal.enqueueRoomNotice(f.c.id,'fresh','current context fact','delivery_terminal');
  const offered=internal.roomNotices(f.c);
  assert.deepEqual(offered[0]?.componentIds,['fresh']);
  for(const id of ['old','orphan'])assert.equal(f.broker.deliveryHealth.noticeState(room.id,f.c.id,id),'denied');
  assert.equal(internal.prepareRoomNotice(f.c,'fresh')?.message,'current context fact');
});

test('Claude 整批回执用最后一条作关联，只有正确封套和上下文证明能结清全部原文',async t=>{
  const f=setup(t),room=f.store.rooms.create([f.c.id,f.x.id,f.y.id]);
  const credential=await modReader(f);
  const a=f.accept(room,f.x,f.c,'one','第一条'),b=f.accept(room,f.y,f.c,'two','第二条'),c=f.accept(room,f.x,f.c,'three','第三条');
  const actor=f.actor(f.c,'inbox');
  const result=await f.broker.dispatch('receive',actor) as {room_receipt:{id:string;anchor:string};messages:{message_id:string}[]};
  const ids=[a.id,b.id,c.id];
  assert.deepEqual(result.messages.map(message=>message.message_id),ids);
  assert.equal(result.room_receipt.anchor,a.id);
  const states=()=>ids.map(id=>f.store.rooms.deliveryFor(id,f.c.id)?.state);
  const supplied={actor,credential,message_id:c.id,message_ids:ids,room_receipt:result.room_receipt};
  assert.deepEqual(await f.broker.dispatch('observe',{...supplied,room_receipt:{...result.room_receipt,id:c.id},state:'held'}),{recorded:false});
  assert.deepEqual(await f.broker.dispatch('observe',{...supplied,message_ids:[c.id,b.id,a.id],state:'held'}),{recorded:false});
  await assert.rejects(f.broker.dispatch('observe',{...supplied,credential:undefined,state:'held'}),{code:'mod_read_unavailable'});
  assert.deepEqual(states(),['sending','sending','sending']);
  assert.deepEqual(await f.broker.dispatch('observe',{...supplied,state:'observed',admission:'approval_required'}),{recorded:true});
  assert.deepEqual(states(),['held','held','held']);
  assert.deepEqual(await f.broker.dispatch('observe',{...supplied,state:'contextObserved'}),{recorded:false});
  assert.deepEqual(states(),['held','held','held']);
  assert.deepEqual(await f.broker.dispatch('observe',{...supplied,state:'contextObserved',item_id:randomUUID()}),{recorded:true});
  assert.deepEqual(states(),['contextObserved','contextObserved','contextObserved']);
});

test('多人房间历史重读和取件携带已授权图片，重读保持收件状态',async t=>{
  const f=setup(t),room=f.store.rooms.create([f.c.id,f.x.id,f.y.id]),image=await snapshot(f,f.x);
  const note=f.accept(room,f.x,f.c,'image','原文有图',[{ref:image.ref}]);
  const actor={...f.actor(f.c,'read'),turnId:'actual-turn'},rendered=await f.broker.dispatch('messages.read',{actor,message_ids:[note.id],result_format:'claude-mod'});
  const read=blocks(rendered,'result');
  assert.equal(read.packet.messages[0].id,note.id);
  assert.ok(read.wire.some(block=>block.type==='image'&&block.source?.data===image.base64));
  const different=await snapshot(f,f.x,'separate-turn');
  f.accept(room,f.x,f.c,'separate-image','另一条消息的图',[{ref:different.ref}]);
  await assert.rejects(f.broker.dispatch('messages.read',{actor,message_ids:[note.id],image_refs:[different.ref],result_format:'claude-mod'}),
    {code:'image_ref_unavailable'});
  assert.equal(f.store.rooms.deliveryFor(note.id,f.c.id)?.state,'accepted');
  const receive=blocks(await f.broker.dispatch('receive',{...actor,callId:'pickup',result_format:'claude-mod'}),'result');
  assert.equal(receive.packet.messages[0].message_id,note.id);
  assert.equal(receive.packet.room_receipt.anchor,note.id);
  assert.ok(receive.wire.some(block=>block.type==='image'&&block.source?.data===image.base64));
  assert.equal(f.store.rooms.deliveryFor(note.id,f.c.id)?.state,'sending');
});

test('旧双人配对原文在 Codex MCP 历史和取件中使用原生图片块',async t=>{
  const f=setup(t),pair=f.store.pair(f.c.id,f.x.id),image=await snapshot(f,f.c);
  const note=f.store.accept(pair,f.c,'配对图片','pair-image',undefined,undefined,'explicit',false,[{ref:image.ref}]);
  const actor={...f.actor(f.x,'pair-read'),turnId:'actual-turn'};
  const read=blocks(await f.broker.dispatch('messages.read',{actor,message_ids:[note.id],result_format:'mcp'}),'mcp_content');
  assert.equal(read.packet.messages[0].message_id,note.id);
  assert.ok(read.wire.some(block=>block.type==='image'&&block.data===image.base64));
  assert.equal(f.store.message(note.id).state,'accepted');
  const receive=blocks(await f.broker.dispatch('receive',{...actor,callId:'pair-pickup',result_format:'mcp'}),'mcp_content');
  assert.equal(receive.packet.messages[0].message_id,note.id);
  assert.ok(receive.wire.some(block=>block.type==='image'&&block.data===image.base64));
  const outsider=await f.broker.dispatch('messages.read',{actor:f.actor(f.y,'not-in-pair'),message_ids:[note.id],result_format:'mcp'}) as {messages:unknown[]};
  assert.deepEqual(outsider.messages,[]);
  f.store.unpair(pair.id);
  const archived=blocks(await f.broker.dispatch('messages.read',{actor,message_ids:[note.id],result_format:'mcp'}),'mcp_content');
  assert.equal(archived.packet.messages[0].message,'配对图片');
  assert.ok(archived.wire.some(block=>block.type==='image'&&block.data===image.base64));
});

test('图片渲染超过内联文本上限时，房间取件仍返回已领取的完整原文和引用',async t=>{
  const f=setup(t),room=f.store.rooms.create([f.c.id,f.x.id,f.y.id]),image=await snapshot(f,f.x);

  const original='\\'.repeat(150*1024),note=f.accept(room,f.x,f.c,'long-image',original,[{ref:image.ref}]);
  const result=await f.broker.dispatch('receive',{...f.actor(f.c,'long-pickup'),turnId:'actual-turn',result_format:'claude-mod'}) as
    {result?:NativeBlocks;room_receipt:{anchor:string};messages:{image_refs:string[];message:string}[]};
  const packet=result.result?blocks(result,'result').packet:result;
  assert.equal(packet.room_receipt.anchor,note.id);
  assert.equal(packet.messages[0].message,original);
  assert.deepEqual(packet.messages[0].image_refs,[image.ref]);
  assert.equal(f.store.rooms.deliveryFor(note.id,f.c.id)?.state,'sending');
});

test('Claude 终止回执只暂停实际收过图片的线路，历史与原文仍可读取',async t=>{
  const f=setup(t),room=f.store.rooms.create([f.c.id,f.x.id,f.y.id]),image=await snapshot(f,f.x);
  const note=f.accept(room,f.x,f.c,'image-failure','仍可重读的原文',[{ref:image.ref}]);
  const actor={...f.actor(f.c,'image-read'),turnId:'image-turn'};
  const option={actor,message_ids:[note.id],result_format:'claude-mod'};
  assert.ok(blocks(await f.broker.dispatch('messages.read',option),'result').wire.some(block=>block.type==='image'));
  const endpoint=f.store.endpoint(f.c.id)!;
  const health={turnId:'another-turn',state:'failed' as const,source:'native-mod' as const,lastProgressAt:1,lastEventAt:2,tools:[],imageRejection:{status:415 as const}};
  const services=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  f.store.saveEndpoint({...endpoint,nativeHealth:health});
  await f.broker.dispatch('peer.state',{actor,state:'ready'});
  assert.equal(await services.images.wakePaused(f.c,endpoint,'claude-mod'),false);
  f.store.saveEndpoint({...endpoint,nativeHealth:{...health,turnId:actor.turnId}});
  await f.broker.dispatch('peer.state',{actor,state:'ready'});
  assert.equal(await services.images.wakePaused(f.c,endpoint,'claude-mod'),true);
  const recovered=blocks(await f.broker.dispatch('messages.read',option),'result');
  assert.equal(recovered.packet.messages[0].body,'仍可重读的原文');
  assert.deepEqual(recovered.packet.messages[0].attachments,[{ref:image.ref}]);
  assert.equal(recovered.wire.some(block=>block.type==='image'),false);
  assert.equal(f.store.rooms.deliveryFor(note.id,f.c.id)?.state,'accepted');
  assert.ok(f.store.media.get(image.ref));
});
