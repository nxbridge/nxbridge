import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {observedUserOrigin} from '../broker/rooms/native-user.js';
import type {Actor,Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

const choices=[{label:'甲',description:'第一种'},{label:'乙',description:'第二种'}];
const questions=[{id:'choice',header:'选择',question:'用户选择哪一种？',isOther:false,options:choices}];
const preview='预览内容：\n┌─ 用户选项 ─┐';
const claudeQuestions=[{header:'选择',question:'用户选择哪一种？',options:[{...choices[0]!,preview},choices[1]!],multiSelect:false}];

function setup(t:TestContext,userHost:'claude'|'codex'='claude'){
  const f=fixture(t,{agyRooms:true});
  const x=registration('codex','x');
  f.store.adopt(f.x.id,{...x,endpoint:{...x.endpoint,configHome:f.x.cwd,mode:'embedded',processKind:'foreground',mcpForm:true}});
  f.broker.adapters.agy=new AgyAdapter(f.broker.home,{},async()=>{throw Error('本夹具不启动原生模型');});
  const g=f.store.register(registration('agy','g',{state:'busy'}));f.store.updatePeer(g.id,{owner:'nxbridge'});
  const user=userHost==='claude'?f.c:f.x;
  f.store.updatePeer(f.c.id,{owner:userHost==='claude'?'user':'nxbridge'});
  f.store.updatePeer(f.x.id,{owner:userHost==='codex'?'user':'nxbridge'});
  f.store.saveEndpoint({...f.store.endpoint(user.id)!,mcpForm:true,nativeSession:{interactive:true}});
  f.broker.installRoomSupport();
  const room=f.store.rooms.create([f.c.id,f.x.id,g.id]);
  const peers={claude:f.store.peer(f.c.id),codex:f.store.peer(f.x.id),agy:g};
  const actor=(peer:Peer,callId:string):Actor=>{
    const binding=f.store.bindings.current(peer.id);
    return{host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  const services=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  const task=(sender:Peer,receiver:Peer)=>{
    const accepted=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'task:'+receiver.id,
      body:'原始工作',addressees:[{peerId:receiver.id,replyRequired:false}]});
    services.remember(accepted.message,actor(sender,'task'));
    return accepted.message.id;
  };
  return{...f,g,user,room,peers,actor,services,task};
}

async function waitFor(condition:()=>boolean){
  for(let index=0;index<100;index++){if(condition())return;await setImmediate();}
  assert.fail('问答的异步原生表单未完成');
}

for(const [askHost,answerHost] of [
  ['claude','codex'],['claude','agy'],['codex','claude'],['codex','agy'],['agy','claude'],['agy','codex'],
] as const)test(`${askHost} 向 ${answerHost} 提问后可结构化交给用户，不能用普通答案冒充`,async t=>{
  const f=setup(t,askHost==='claude'?'codex':'claude'),asker=f.peers[askHost],respondent=f.peers[answerHost];
  const taskId=f.task(f.user,asker);
  const made=await f.broker.dispatch('question.create',{actor:f.actor(asker,'ask'),to:respondent.id,task_message_id:taskId,
    questions:askHost==='claude'?claudeQuestions:questions}) as any;
  const input={request_id:made.request_id,action:'needs_user',rationale:'这项选择由用户决定。'};
  const receipt=await f.broker.dispatch('question.answer',{actor:f.actor(respondent,'escalate'),input}) as any;
  assert.equal(receipt.status,'awaiting_user');assert.equal(receipt.user_routed,true);
  assert.equal(receipt.user_routing.member_id,f.user.id);assert.equal(receipt.form_lease,undefined);
  assert.equal((await f.broker.dispatch('question.answer',{actor:f.actor(respondent,'escalate'),input}) as any).replayed,true);
  await assert.rejects(f.broker.dispatch('question.answer',{actor:f.actor(respondent,'model-answer'),input:{
    request_id:made.request_id,answers:answerHost==='claude'?{'用户选择哪一种？':'甲'}:{choice:{answers:['甲']}},rationale:'模型猜测。'}}),{code:'awaiting_user'});
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const nativeId=f.services.nativeUser.status(f.user.id)[0]!.request_id,userActor=f.actor(f.user,'user');
  const form=await f.broker.dispatch('native-user.claim',{actor:userActor,request_id:nativeId}) as any;
  const item=f.store.question(made.request_id).items[0]!;
  if(askHost==='claude'){
    assert.ok(form.requested_schema.properties[item.id].description.includes(preview));
    await assert.rejects(f.broker.dispatch('native-user.answer',{actor:userActor,request_id:nativeId,lease:form.lease,
      action:'accept',content:{[item.id]:''}}),{code:'agy_invalid_native_decision'});
  }
  if(askHost!=='claude')await assert.rejects(f.broker.dispatch('native-user.answer',{actor:userActor,request_id:nativeId,lease:form.lease,
    action:'accept',content:{[item.id]:'用户必须决定'}}),{code:'agy_invalid_native_decision'});
  await f.broker.dispatch('native-user.answer',{actor:userActor,request_id:nativeId,lease:form.lease,action:'accept',content:{[item.id]:'乙'}});
  await waitFor(()=>f.store.question(made.request_id).status==='answered');
  const saved=f.store.question(made.request_id);
  assert.deepEqual(saved.answers,{[item.id]:{answers:['乙']}});
  assert.deepEqual(saved.source,{kind:'user_via_native',host:f.user.host});
  assert.equal(saved.rationale,undefined);
  assert.equal(f.store.rooms.history(f.room.id).filter(row=>row.callId==='question-result:'+made.request_id).length,1);
});

test('后台直接询问用户沿用原问题快照；用户窗口可直接使用自己的原生提问',async t=>{
  const f=setup(t),taskId=f.task(f.user,f.x);
  const own=await f.broker.dispatch('question.user',{actor:f.actor(f.user,'own'),questions:claudeQuestions}) as any;
  assert.deepEqual(own,{native_allowed:true});
  const input={actor:f.actor(f.x,'direct'),task_message_id:taskId,questions};
  const routed=await f.broker.dispatch('question.user',input) as any;
  assert.equal(routed.user_routed,true);assert.equal(f.store.question(routed.request_id).userOnly,true);
  assert.equal((await f.broker.dispatch('question.user',input) as any).request_id,routed.request_id);
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const id=f.services.nativeUser.status(f.user.id)[0]!.request_id,actor=f.actor(f.user,'complete');
  const claim=await f.broker.dispatch('native-user.claim',{actor,request_id:id}) as any;
  await f.broker.dispatch('native-user.answer',{actor,request_id:id,lease:claim.lease,action:'accept',content:{choice:'甲'}});
  await waitFor(()=>f.store.question(routed.request_id).status==='answered');
  assert.deepEqual((await f.broker.dispatch('question.get',{actor:f.actor(f.x,'read'),request_id:routed.request_id}) as any).answers,{choice:{answers:['甲']}});
  const replay=await f.broker.dispatch('question.user',input) as any;
  assert.equal(replay.status,'answered');assert.equal(replay.request_id,routed.request_id);
  assert.deepEqual(replay.answers,{choice:{answers:['甲']}});assert.equal(replay.source.kind,'user_via_native');
});

test('没有用户窗口时持久等待，出现唯一用户窗口后自动转交，旧表单不能跨窗口作答',async t=>{
  const f=setup(t);f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:false}});
  const held=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'held'),questions}) as any;
  assert.equal(held.status,'needs_user');assert.equal(held.user_routing.reason,'user_window_unavailable');
  const status=await f.broker.dispatch('status',{actor:f.actor(f.x,'status'),model_view:true}) as any;
  assert.equal(status.questions[0].user_routing.state,'held');assert.equal(status.questions[0].questions,undefined);
  const global=await f.broker.dispatch('status',{}) as any;
  assert.equal(global.rooms.find((room:any)=>room.id===f.room.id).questions[0].userRouting.state,'held');
  const count=f.store.rooms.history(f.room.id).length;
  f.broker.questions.sweep();f.broker.questions.sweep();
  assert.equal(f.store.rooms.history(f.room.id).length,count);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:true}});
  f.broker.questions.sweep();
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  const oldId=f.services.nativeUser.status(f.c.id)[0]!.request_id,oldActor=f.actor(f.c,'old');
  const old=await f.broker.dispatch('native-user.claim',{actor:oldActor,request_id:oldId}) as any;
  f.store.updatePeer(f.c.id,{state:'offline'});f.store.updatePeer(f.x.id,{owner:'user'});
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,nativeSession:{interactive:true}});
  f.broker.questions.sweep();
  await waitFor(()=>f.services.nativeUser.status(f.x.id).length===1);
  await assert.rejects(f.broker.dispatch('native-user.answer',{actor:oldActor,request_id:oldId,lease:old.lease,action:'accept',content:{choice:'甲'}}),{code:'native_request_expired'});
  assert.equal(f.store.question(held.request_id).status,'awaiting_user');assert.equal(f.store.question(held.request_id).answers,undefined);
  f.broker.questions.cancelPeer(f.x.id);assert.equal(f.store.question(held.request_id).status,'cancelled');
});

test('明确的任务来源优先；多个当前用户窗口且无来源时不随意选人',async t=>{
  const f=setup(t),taskId=f.task(f.user,f.g);
  f.store.updatePeer(f.x.id,{owner:'user'});f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,nativeSession:{interactive:true}});
  assert.ok(observedUserOrigin(f.store,f.x.id,f.room.id));
  const routed=await f.broker.dispatch('question.user',{actor:f.actor(f.g,'known'),questions,task_message_id:taskId}) as any;
  assert.equal(routed.user_routing.member_id,f.c.id);
  f.broker.questions.cancelPeer(f.g.id);
  const held=await f.broker.dispatch('question.user',{actor:f.actor(f.g,'ambiguous'),questions}) as any;
  assert.equal(held.status,'needs_user');assert.equal(held.user_routing.state,'held');
  f.store.updatePeer(f.g.id,{state:'paused'});f.broker.questions.cancelPeer(f.g.id);
  assert.equal(f.store.question(held.request_id).status,'cancelled');
});

for(const linked of [false,true])test('桌面来源没有表单时转交唯一支持表单的用户窗口：'+linked,async t=>{
  const f=setup(t);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:false,userSurface:'desktop'},mcpForm:false});
  f.store.updatePeer(f.x.id,{owner:'user'});
  assert.ok(observedUserOrigin(f.store,f.c.id,f.room.id),'桌面窗口仍是用户所在窗口');
  const taskId=linked?f.task(f.user,f.g):undefined;
  const routed=await f.broker.dispatch('question.user',{actor:f.actor(f.g,'desktop-fallback'),questions,task_message_id:taskId}) as any;
  assert.equal(routed.status,'awaiting_user');assert.equal(routed.user_routing.member_id,f.x.id);
  await waitFor(()=>f.services.nativeUser.status(f.x.id).length===1);
  assert.deepEqual(f.services.nativeUser.status(f.c.id),[]);
  await assert.rejects(f.broker.dispatch('question.answer',{actor:f.actor(f.g,'cannot-fake-user'),input:{
    request_id:routed.request_id,answers:{choice:{answers:['甲']}},rationale:'模型不能代替用户。'}}),{code:'awaiting_user'});
});

test('没有可显示表单的窗口时仍在桌面任务来源保留原生请求通知',async t=>{
  const f=setup(t);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:false,userSurface:'vscode'},mcpForm:false});
  const taskId=f.task(f.user,f.g);
  const routed=await f.broker.dispatch('question.user',{actor:f.actor(f.g,'desktop-notice'),questions,task_message_id:taskId}) as any;
  assert.equal(routed.status,'awaiting_user');assert.equal(routed.user_routing.member_id,f.c.id);
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
});

test('用户问题到期后旧租约不能提交答案，后续询问另存原始快照',async t=>{
  const f=setup(t),made=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'deadline'),questions}) as any;
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const id=f.services.nativeUser.status(f.user.id)[0]!.request_id,actor=f.actor(f.user,'late');
  const form=await f.broker.dispatch('native-user.claim',{actor,request_id:id}) as any;
  const saved=f.store.question(made.request_id);t.mock.method(Date,'now',()=>saved.expiresAt+1);
  f.broker.questions.sweep();assert.equal(f.store.question(saved.id).status,'timed_out');
  const expired=await f.broker.dispatch('question.get',{actor:f.actor(f.x,'expired'),request_id:saved.id}) as any;
  assert.equal(expired.reason,'user_routing_timed_out');assert.match(expired.message,/^no user answer in time/);
  await assert.rejects(f.broker.dispatch('native-user.answer',{actor,request_id:id,lease:form.lease,action:'accept',content:{choice:'甲'}}),{code:'native_request_expired'});
  const next=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'deadline:user'),request_id:saved.id,questions}) as any;
  assert.notEqual(next.request_id,saved.id);assert.equal(next.status,'awaiting_user');
  assert.deepEqual(f.store.question(next.request_id).original,saved.original);
});

test('保存中的成员问题出现用户窗口后，后续原生升级调用立即开始路由',async t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...endpoint,nativeSession:{interactive:false}});
  const made=await f.broker.dispatch('question.create',{actor:f.actor(f.x,'held-peer'),to:f.g.id,questions}) as any;
  const held=await f.broker.dispatch('question.answer',{actor:f.actor(f.g,'escalate-held'),
    input:{request_id:made.request_id,action:'needs_user',rationale:'用户决定。'}}) as any;
  assert.equal(held.status,'needs_user');assert.equal(held.user_routing.state,'held');
  f.store.saveEndpoint({...endpoint,nativeSession:{interactive:true}});
  const routed=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'held-peer:user'),request_id:made.request_id,questions}) as any;
  assert.equal(routed.request_id,made.request_id);assert.equal(routed.status,'awaiting_user');
  assert.equal(routed.user_routing.member_id,f.c.id);
});

for(const status of ['cancelled','timed_out','expired'] as const)test(`已交给用户的成员问题关闭后，迟到的原生升级调用不能重新提问：${status}`,async t=>{
  const f=setup(t,'codex'),taskId=f.task(f.user,f.c);
  const made=await f.broker.dispatch('question.create',{actor:f.actor(f.c,'native-ask'),to:f.x.id,
    task_message_id:taskId,tool_use_id:'native-ask',questions:claudeQuestions}) as any;
  await f.broker.dispatch('question.answer',{actor:f.actor(f.x,'escalate'),
    input:{request_id:made.request_id,action:'needs_user',rationale:'用户决定。'}});
  assert.equal(f.store.question(made.request_id).status,'awaiting_user');
  if(status==='cancelled')await f.broker.dispatch('question.cancel',{actor:f.actor(f.x,'cancel'),request_id:made.request_id});
  else if(status==='timed_out'){
    const saved=f.store.question(made.request_id);t.mock.method(Date,'now',()=>saved.expiresAt+1);f.broker.questions.sweep();
  }else f.broker.questions.recover();
  const count=f.store.questions().length;
  const result=await f.broker.dispatch('question.user',{actor:f.actor(f.c,'native-ask:user'),request_id:made.request_id,
    tool_use_id:'native-ask',questions:claudeQuestions}) as any;
  assert.equal(result.request_id,made.request_id);assert.equal(result.status,status);
  assert.equal(f.store.questions().length,count);assert.equal(f.store.question(made.request_id).answers,undefined);
});

test('未启用原生路由的后台也不能把升级回执变成自己的用户表单',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);f.store.updatePeer(f.c.id,{owner:'nxbridge'});
  const made=await f.broker.dispatch('question.create',{actor:{host:'codex',sessionId:'x',callId:'bg'},questions}) as any;
  const result=await f.broker.dispatch('question.answer',{actor:{host:'claude',sessionId:'c',callId:'bg-answer'},
    input:{request_id:made.request_id,action:'ask_user'}}) as any;
  assert.equal(result.status,'needs_user');assert.equal(result.user_routed,false);assert.equal(result.form_lease,undefined);
});

test('没有用户窗口的问题到期时说明用户路由未完成，不提示成员重新答题',async t=>{
  const f=setup(t);f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:false}});
  const made=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'held-deadline'),questions}) as any;
  assert.equal(made.status,'needs_user');
  const saved=f.store.question(made.request_id);t.mock.method(Date,'now',()=>saved.expiresAt+1);
  const result=await f.broker.dispatch('question.get',{actor:f.actor(f.x,'expired'),request_id:saved.id}) as any;
  assert.equal(result.status,'timed_out');assert.equal(result.reason,'user_routing_timed_out');
  assert.match(result.message,/^no user answer in time/);assert.doesNotMatch(result.message,/partner answer|re-ask claude/);
});

for(const owner of ['user','nxbridge'] as const)test(`Claude 桌面窗口未标记交互终端时，${owner==='user'?'用户自己的窗口仍可原生提问':'专用后台仍不能原生提问'}`,async t=>{
  const f=setup(t);f.store.updatePeer(f.c.id,{owner});
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:false}});
  const result=await f.broker.dispatch('question.user',{actor:f.actor(f.c,'desktop'),questions:claudeQuestions}) as any;
  if(owner==='user'){
    assert.deepEqual(result,{native_allowed:true});
    f.store.updatePeer(f.x.id,{owner:'user'});const taskId=f.task(f.store.peer(f.x.id),f.c);
    const linked=await f.broker.dispatch('question.user',{actor:f.actor(f.c,'desktop:task'),task_message_id:taskId,questions:claudeQuestions}) as any;
    assert.equal(linked.native_allowed,undefined);assert.equal(linked.user_routing.member_id,f.x.id);
  }
  else{assert.equal(result.native_allowed,undefined);assert.equal(result.user_routed,false);assert.equal(result.status,'needs_user');}
});

test('旧配对的前台升级也复用用户原生绑定，不要求桌面窗口伪装成交互终端',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:false}});
  const q=await f.broker.dispatch('question.create',{actor:{host:'codex',sessionId:'x',callId:'legacy-desktop'},questions}) as any;
  const result=await f.broker.dispatch('question.answer',{actor:{host:'claude',sessionId:'c',callId:'legacy-desktop-answer'},
    input:{request_id:q.request_id,action:'needs_user',rationale:'请用户决定。'}}) as any;
  assert.equal(result.status,'awaiting_user');assert.equal(typeof result.form_lease,'string');assert.equal(result.user_routed,undefined);
});
