import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { registerPendingCodex } from '../broker/pending-windows.js';
import { pairLoss } from '../broker/pairing/pair-loss.js';
import { AgyAdapter } from '../hosts/agy/adapter.js';
import type { Actor } from '../types.js';
import { codexStartupArguments, generationFormat, processIdentity } from '../process/process.js';
import { differentGeneration } from './support/process-generation.js';

test('启动参数只接受明确 resume UUID，选项值、fork、last 和提示正文不能当作对话证明',()=>{
  const id='00000000-0000-7000-8000-000000000002';
  assert.equal(codexStartupArguments(['codex','-c','x=1','resume',id]).resumeSessionId,id);
  for(const args of [['--profile','resume',id],['resume','--last'],['fork',id],['resume',id,'--fork'],['exec','resume',id],[id],['--','resume',id]])assert.equal(codexStartupArguments(['codex',...args]).resumeSessionId,undefined);
  assert.equal(codexStartupArguments(['codex','-m','model','app-server','--listen','stdio://']).appServer,true);
});

test('窗口进程核验完成前 MCP 已断开，不留下未确认对话的候选',async t=>{
  const {broker,store,c}=fixture(t),native=await processIdentity(process.pid),before=store.peers();
  const bridge={pid:process.pid,procStart:native.startedAt};let connected=true;
  const pending=broker.dispatch('window.pending',{window:{host:'codex',configHome:broker.config.codexHome,...bridge},cwd:c.cwd,bridge},{connected:()=>connected});
  connected=false;
  await assert.rejects(pending,{code:'disconnected'});
  assert.deepEqual(store.peers(),before);
});

test('首次对话前 PID 被复用时巡检只关闭有同源启动时间的旧窗口',async t=>{
  const {broker,store,c}=fixture(t),{pid,startedAt}=await processIdentity(process.pid);
  const bridge={pid,procStart:startedAt,generationFormat};
  const window={host:'codex' as const,configHome:broker.home,...bridge};
  const current=await broker.dispatch('window.pending',{window,cwd:c.cwd,bridge}) as {id:string};
  const endpoint=store.endpoint(current.id)!;
  assert.equal(endpoint.generationFormat,generationFormat);
  assert.deepEqual(endpoint.bridge,bridge);
  const prior=(offset:number,format?:typeof generationFormat)=>registerPendingCodex(store,{
    window:{...window,procStart:differentGeneration(startedAt,offset),generationFormat:format},cwd:c.cwd,bridge
  });
  const stale=prior(1,generationFormat),legacy=prior(2);
  await broker.pump();
  assert.equal(store.peer(stale.id).state,'offline');
  assert.equal(store.endpoint(current.id)?.active,true);
  assert.equal(store.endpoint(legacy.id)?.active,true);
});

test('第一轮前的新窗口是候选，发信只保存；实际对话接续同一成员和配对',async t=>{
  const f=fixture(t),native=await processIdentity(process.pid);

  f.store.updatePeer(f.x.id,{state:'offline'});
  const input={window:{host:'codex' as const,pid:process.pid,procStart:native.startedAt,configHome:path.join(tmpdir(),'pending-codex')},cwd:f.c.cwd,bridge:{pid:process.pid,procStart:native.startedAt}};
  const pending=registerPendingCodex(f.store,input);assert.equal(pending.sessionId,null);assert.equal(registerPendingCodex(f.store,input).id,pending.id);
  await f.broker.dispatch('window.pending',{...input,mcpForm:true,mcpNamespace:'nxbridge',roomCapability:1});
  assert.equal(f.store.endpoint(pending.id)?.mcpForm,true,'MCP 初始化可更新尚未确认对话的窗口能力');
  assert.deepEqual(f.store.candidates('codex',f.c.cwd).map(p=>p.id),[pending.id]);
  const actor={host:'claude' as const,sessionId:'c',callId:'before-turn'},choice:any=await f.broker.dispatch('send',{actor,message:'启动前保存的任务'});
  assert.equal(choice.status,'selection_required');assert.equal(f.store.pairFor(pending.id),undefined);assert.equal(f.store.messages().length,0);
  const sent:any=await f.broker.dispatch('pair.selection.commit',{actor,selection_id:choice.selection_id,key:choice.candidates[0].key});
  const pair=f.store.pairFor(pending.id)!;assert.ok(pair);await f.broker.pump();assert.equal(f.codex.created.length,0);assert.equal(f.store.message(sent.message_id).attempts,0);
  const actual=f.store.register(registration('codex','actual',{endpoint:{mode:'embedded',address:'',epoch:'actual',pid:process.pid,procStart:native.startedAt,configHome:input.window.configHome},contextStart:true}));
  assert.equal(actual.id,pending.id);assert.equal(f.store.pairFor(actual.id)!.id,pair.id);assert.equal(f.store.endpoint(actual.id)!.pendingContext,undefined);
  assert.equal(f.store.endpoint(actual.id)?.mcpForm,true,'首次原生对话确认保留同代次窗口的初始化能力');
  assert.equal(f.store.endpoint(actual.id)?.roomCapability,1);
  assert.equal(f.store.endpoint(actual.id)?.mcpNamespace,'nxbridge');
  assert.equal(registerPendingCodex(f.store,{...input,mcpForm:false}).id,actual.id);
  assert.equal(f.store.endpoint(actual.id)?.mcpNamespace,'claude','切回旧版 MCP 时不继承新版工具名称');
  assert.equal(f.store.endpoint(actual.id)?.mcpForm,false,'已绑定空闲窗口也会更新新的 MCP 能力');
});

function pendingResume(t:TestContext){
  const f=fixture(t),native={pid:process.pid,procStart:'generation',configHome:f.broker.home};
  const proposal={window:{host:'codex',...native},cwd:f.c.cwd,sessionId:'proposed',bridge:{pid:234,procStart:'bridge'},
    mcpForm:true,mcpNamespace:'nxbridge',roomCapability:1} as const;
  const pending=registerPendingCodex(f.store,proposal);
  const input=registration('codex','actual',{endpoint:{mode:'embedded',address:'',epoch:'actual',...native},contextStart:true});
  return{...f,proposal,pending,input,actor:{host:'codex' as const,sessionId:input.sessionId,callId:'pickup'}};
}

for(const condition of ['正常配对','配对暂停','搭档停用'])test('resume 提案与原生对话不符，'+condition+'时归档原配对并保留来信',t=>{
  const {store,broker,c,proposal,pending,input,actor}=pendingResume(t);
  const pair=store.pair(c.id,pending.id),message=store.accept(pair,c,'原任务','draft');
  if(condition==='配对暂停')store.setPaused(true,pair.id);
  if(condition==='搭档停用')store.updatePeer(c.id,{enabled:false});
  const actual=store.register(input);
  assert.notEqual(actual.id,pending.id);
  assert.equal(store.peer(pending.id).sessionId,proposal.sessionId);
  assert.equal(store.peer(pending.id).state,'offline');
  assert.equal(store.endpoint(pending.id),undefined);
  assert.equal(store.pairById(pair.id)?.archived,true);
  assert.equal(pairLoss(store,c)?.reason,'identity_mismatch');
  assert.equal(store.cooperationFor(actual.id),undefined);
  assert.throws(()=>broker.receive(actor),{code:'unpaired'});
  const saved=store.message(message.id);
  assert.equal(saved.to,pending.id);assert.equal(saved.state,'held');assert.equal(saved.attempts,0);
});

test('resume 提案只剩归档历史，实际对话保留同代窗口能力，不能重读旧信或图片',async t=>{
  const {store,broker,c,proposal,pending,input,actor}=pendingResume(t);
  broker.adapters.agy=new AgyAdapter(broker.home,{},async()=>{throw Error('本夹具不启动原生后台。');});
  broker.installRoomSupport();
  const pair=store.pair(c.id,pending.id);
  const image=store.media.add({id:randomUUID(),originPeerId:c.id,sourceSessionId:c.sessionId!,sourceTurnId:'turn',sourceImageId:'#1',
    label:'原图',mimeType:'image/png',byteLength:100,width:1,height:1,variant:'original',createdAt:Date.now(),expiresAt:Date.now()+60000});
  const message=store.accept(pair,c,'归档任务','archive',undefined,undefined,'explicit',false,[{ref:image.id}]);
  store.unpair(pair.id);
  const actual=store.register(input),endpoint=store.endpoint(actual.id)!;
  assert.notEqual(actual.id,pending.id);
  assert.equal(registerPendingCodex(store,proposal).id,actual.id);
  assert.equal(endpoint.mcpForm,true);assert.equal(endpoint.mcpNamespace,'nxbridge');assert.equal(endpoint.roomCapability,1);
  const read={message_ids:[message.id],result_format:'mcp',image_refs:[image.id]};
  const original=await broker.dispatch('messages.read',{...read,actor:{host:'claude',sessionId:c.sessionId,callId:'original'}}) as {image_delivery:{image_refs:string[]}};
  assert.deepEqual(original.image_delivery.image_refs,[image.id]);
  assert.deepEqual(await broker.dispatch('messages.read',{actor,message_ids:read.message_ids}),{messages:[],unavailable:[message.id]});
  await assert.rejects(broker.dispatch('messages.read',{actor,...read}),{code:'image_ref_unavailable'});
});

test('resume 提案被否定只让原成员退房一次，取消未发副本，在途结果标记为未知',t=>{
  const {store,broker,c,x,pending,input,actor}=pendingResume(t);
  broker.enableRooms();
  const ledger=store.rooms,room=ledger.create([c.id,pending.id,x.id]);
  const send=(callId:string)=>{
    const {message}=ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId,body:'房间任务',
      addressees:[{peerId:pending.id,replyRequired:true}]});
    return ledger.deliveryFor(message.id,pending.id)!;
  };
  const sending=send('sending'),waiting=send('waiting');
  assert.ok(ledger.claim(sending,'previous',0));
  const actual=store.register(input);
  assert.equal(store.register(input).id,actual.id);
  assert.notEqual(actual.id,pending.id);
  assert.equal(store.peer(pending.id).state,'offline');
  assert.equal(store.cooperationFor(actual.id),undefined);
  assert.equal(ledger.room(room.id)?.revision,room.revision+1);
  assert.deepEqual(new Set(ledger.members(room.id).map(member=>member.peerId)),new Set([c.id,x.id]));
  assert.equal(ledger.delivery(waiting)?.eligibility,'cancelled');
  assert.equal(ledger.delivery(sending)?.state,'unknown');
  assert.equal(ledger.deliveryFor(waiting.messageId,x.id)?.eligibility,'ready');
  for(const id of [c.id,x.id]){
    const rows=broker.deliveryHealth.peek(room.id,id).filter(row=>row.kind==='room:codex_resume_mismatch');
    assert.equal(rows.length,1);
    assert.equal(rows[0]!.wake,false);
  }
  const visible=(who?:Actor)=>
    (broker.status(who) as {problems:{member_id?:string;code?:string;zh?:string}[]}).problems.filter(p=>p.code==='codex_resume_mismatch');
  assert.match(visible(actor)[0]!.zh!,/已离开房间/);
  assert.equal(visible()[0]?.member_id,actual.id);
  assert.equal(visible({host:'claude',sessionId:c.sessionId!,callId:'peer',binding:store.bindings.current(c.id)}).length,0);
  const saved=store.codexResumeMismatch(actual.id,Date.now())!;
  assert.equal(store.codexResumeMismatch(actual.id,saved.at+86_400_000),undefined);
});

test('resume 提案被否定后，已有同代进程证明的实际对话只接续自己的配对和来信',t=>{
  const {store,broker,c,pending,input,actor}=pendingResume(t);
  const prior=store.register({...input,endpoint:{...input.endpoint,configHome:undefined}});
  const other=store.register(registration('claude','other'));
  const previous=store.pair(c.id,pending.id),own=store.pair(other.id,prior.id);
  const old=store.accept(previous,c,'原任务','old'),current=store.accept(own,other,'当前任务','current');
  const actual=store.register(input);
  assert.equal(actual.id,prior.id);assert.equal(store.pairFor(actual.id)?.id,own.id);
  const received=broker.receive(actor) as {messages:{message_id:string}[]};
  assert.deepEqual(received.messages.map(row=>row.message_id),[current.id]);
  assert.equal(store.message(old.id).state,'held');
});

test('原生会话接回已核实的成员时，错误的 resume 提案不参与合并',t=>{
  const {store,c,pending,input,actor}=pendingResume(t);
  const original=store.register(registration('codex',input.sessionId));
  const pair=store.pair(c.id,original.id),mail=store.accept(pair,c,'已保存','own');
  const actual=store.adopt(original.id,input,pending.id);
  assert.equal(actual.id,original.id);
  assert.equal(store.peer(pending.id).state,'offline');
  assert.equal(store.codexResumeMismatch(actual.id,Date.now())?.kind,'past');
  assert.equal(store.endpoint(actual.id)?.mcpForm,true);
  assert.equal(store.resolve(actor)?.id,original.id);
  assert.equal(store.message(mail.id).to,original.id);
});

test('resume 提案与原生会话一致时沿用成员和配对，可领取之前保存的来信',t=>{
  const {store,broker,c,proposal,pending,input,actor}=pendingResume(t);
  const pair=store.pair(c.id,pending.id),message=store.accept(pair,c,'原任务','draft');
  const actual=store.register({...input,sessionId:proposal.sessionId});
  assert.equal(actual.id,pending.id);assert.equal(store.pairFor(actual.id)?.id,pair.id);
  const received=broker.receive({...actor,sessionId:proposal.sessionId}) as {messages:{message_id:string}[]};
  assert.deepEqual(received.messages.map(row=>row.message_id),[message.id]);
});

test('第一轮前退出的窗口不再是候选，临时配对解除但任务不丢失',async t=>{
  const f=fixture(t),pending=registerPendingCodex(f.store,{window:{host:'codex',pid:2147483647,procStart:'1',configHome:path.join(tmpdir(),'pending-dead')},cwd:f.c.cwd,bridge:{pid:2147483647,procStart:'1'}}),pair=f.store.pair(f.c.id,pending.id),message=f.store.accept(pair,f.c,'保留的任务','dead');
  await f.broker.pump();assert.equal(f.store.pairFor(pending.id),undefined);assert.equal(f.store.peer(pending.id).state,'offline');assert.ok(!f.store.candidates('codex',f.c.cwd).some(p=>p.id===pending.id));assert.equal(f.store.message(message.id).state,'held');assert.equal(f.store.message(message.id).attempts,0);
});

test('Esc 暂停窗口明确选择后配对，消息等原窗口下一次用户输入；退出优先转离线',async t=>{
  const f=fixture(t,{implicit:'on-demand'});f.store.updatePeer(f.x.id,{state:'paused'});
  const actor={host:'claude' as const,sessionId:'c',callId:'paused'},choice:any=await f.broker.dispatch('send',{actor,message:'等你继续'});
  assert.equal(choice.status,'selection_required');assert.equal(f.store.pairFor(f.c.id),undefined);
  const sent:any=await f.broker.dispatch('pair.selection.commit',{actor,selection_id:choice.selection_id,key:choice.candidates[0].key});
  assert.equal(f.store.pairFor(f.c.id)!.codex,f.x.id);
  await f.broker.pump();assert.equal(f.codex.delivered.length,0);assert.equal(f.codex.created.length,0);assert.equal(f.store.message(sent.message_id).attempts,0);
  await f.broker.dispatch('hook',{host:'codex',session_id:'x',hook_event_name:'UserPromptSubmit',prompt:'继续'});
  await f.broker.pump();assert.equal(f.store.message(sent.message_id).state,'accepted');
  const pickup=f.broker.receive({host:'codex',sessionId:'x',callId:'after-user-input'}) as any;assert.equal(pickup.messages[0].message_id,sent.message_id);assert.equal(f.store.message(sent.message_id).state,'unknown');
  f.store.unpair();f.store.updatePeer(f.x.id,{state:'paused'});
  f.codex.probe=async()=>({state:'blocked',nativeState:'dead',reasons:['native host exited or PID generation changed'],checked_at:Date.now()});
  const inventory:any=await f.broker.dispatch('pair.inventory',{});assert.ok(!inventory.members.some((p:any)=>p.member_id===f.x.id));assert.equal(f.store.peer(f.x.id).state,'offline');
});

test('维护合批核验未配对窗口，短间隔不重查，定向暂停检查可先结算同一窗口',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {broker,store}=fixture(t,{retention:{maintenanceIntervalMs:1}});
  const register=(pid:number)=>store.register(registration('codex','window-'+pid,{state:'busy',endpoint:{
    mode:'embedded',address:'',epoch:'embedded:'+pid,pid,procStart:'123',configHome:broker.home}}));
  const busy=register(2147483646),paused=register(2147483647);
  const queried=new Set<number>(),kill=process.kill;
  let missing=false;
  t.mock.method(process,'kill',(pid:number,signal?:string|number)=>{
    if(pid!==2147483646&&pid!==2147483647)return kill(pid,signal);
    assert.equal(signal,0);queried.add(pid);
    throw Object.assign(new Error('前台进程查询'),{code:missing?'ESRCH':'EACCES'});
  });
  const maintain=async()=>{
    broker['maintain']();
    await Promise.all([broker['recordMaintenance'],broker['runtimeHealth'].waitForIdle()]);
  };
  await maintain();
  assert.deepEqual(queried,new Set([2147483646,2147483647]));
  assert.equal(store.peer(busy.id).state,'busy');assert.ok(store.bindings.current(busy.id));
  missing=true;queried.clear();t.mock.timers.tick(5000);await maintain();
  assert.equal(queried.size,0);
  store.updatePeer(paused.id,{state:'paused',pauseReason:'interrupted'});
  await broker['syncPendingWindows'](new Set([paused.id]));
  assert.deepEqual(queried,new Set([2147483647]));
  assert.equal(store.peer(paused.id).state,'offline');assert.equal(store.peer(paused.id).pauseReason,'interrupted');
  assert.equal(store.bindings.current(paused.id),undefined);assert.equal(store.endpoint(paused.id),undefined);
  queried.clear();t.mock.timers.tick(55000);await maintain();
  assert.deepEqual(queried,new Set([2147483646]));
  assert.equal(store.peer(busy.id).state,'offline');assert.equal(store.bindings.current(busy.id),undefined);
  queried.clear();t.mock.timers.tick(60000);await maintain();assert.equal(queried.size,0);
});

test('选择多个候选时能提交第一轮前的窗口，待对话确认期间不投递',async t=>{
  const f=fixture(t),native=await processIdentity(process.pid),pending=registerPendingCodex(f.store,{window:{host:'codex',pid:process.pid,procStart:native.startedAt,configHome:path.join(tmpdir(),'pending-choice')},cwd:f.c.cwd,bridge:{pid:process.pid,procStart:native.startedAt}});
  const actor={host:'claude' as const,sessionId:'c',callId:'choice'},choice:any=await f.broker.dispatch('send',{actor,message:'选择待开始窗口'}),candidate=choice.candidates.find((p:any)=>p.member_id===pending.id);
  f.codex.probe=async peer=>({state:peer.id===pending.id?'starting':'reachable',nativeState:'alive',reasons:[],checked_at:Date.now()});
  const sent:any=await f.broker.dispatch('pair.selection.commit',{actor,selection_id:choice.selection_id,key:candidate.key});
  assert.equal(f.store.pairFor(f.c.id)!.codex,pending.id);await f.broker.pump();assert.equal(f.store.message(sent.message_id).attempts,0);
});
