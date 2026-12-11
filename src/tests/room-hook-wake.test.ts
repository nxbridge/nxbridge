import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyMemberScope} from '../hosts/agy/contracts.js';
import type {CodexAdapter} from '../hosts/codex/adapter.js';
import {CODEX_WAKE_MAX_ATTEMPTS,CODEX_WAKE_RETRY_MS} from '../hosts/codex/codex-wake.js';
import {daemonRegistration} from '../hosts/codex/codex-daemon.js';
import {observeDaemonContext} from '../hosts/codex/daemon-wake.js';
import {queueCodexWake,type CodexQueueParams} from '../hosts/codex/queue-wake.js';
import {RpcClient} from '../ipc/rpc.js';
import {normalizedHome} from '../integration/hooks/session-bindings.js';
import {processIdentity} from '../process/process.js';
import {ROOM_WAKE_NOTICE,HEALTH_WAKE_NOTICE,ownChildrenWakeId,type Actor} from '../types.js';
import type {RoomReceiveResult} from '../broker/rooms/runtime.js';
import type {RoomServices} from '../broker/rooms/services.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function setup(t:TestContext,senderHost:'claude'|'agy'='claude',third=false,legacy=false,nativeQueue=false){
  const original=fixture(t),f={...original,x:nativeQueue?original.store.register(registration('codex',randomUUID())):original.x};
  const g=f.store.placeholder('agy',f.x.cwd);
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  const endpoint={...f.store.endpoint(f.x.id)!,mode:'embedded' as const,address:'',configHome:f.broker.home};
  f.store.saveEndpoint(endpoint);f.store.updatePeer(f.x.id,{state:'ready'});
  const sender=senderHost==='claude'?f.c:g,other=senderHost==='claude'?g:f.c;
  const pair=legacy?f.store.pair(f.c.id,f.x.id):undefined;
  const room=pair?f.store.rooms.room(pair.id)!:f.store.rooms.create([f.x.id,sender.id,...(third?[other.id]:[])]);
  f.broker.installRoomSupport({MEMBER_RULES_REVISION:'mr:wake-fixture',composeMemberRules:()=> 'current neutral rules',familySection:()=>''});
  const actor:Actor={host:'codex',sessionId:f.x.sessionId!,memberId:f.x.id,callId:'room-wake'};
  const context_key=`${endpoint.pid}:${endpoint.procStart}:${f.x.sessionId}`;
  const turn=()=>({turn_id:randomUUID(),context_key,nxbridge_rule_output_started_at:Date.now()});
  const prompt=(text=ROOM_WAKE_NOTICE,fields:Partial<ReturnType<typeof turn>>=turn())=>f.broker.dispatch('hook',{
    session_id:f.x.sessionId,hook_event_name:'UserPromptSubmit',actor,prompt:text,...fields}) as
    Promise<{continue?:boolean;hookSpecificOutput?:{additionalContext:string}}>;
  const stop=(turn_id:string)=>f.broker.dispatch('hook',{session_id:f.x.sessionId,actor,hook_event_name:'Stop',...turn(),turn_id});
  const send=(callId:string,intent:'message'|'progress'='message')=>f.store.rooms.accept({roomId:room.id,
    expectedRevision:f.store.rooms.room(room.id)!.revision,senderId:sender.id,callId,body:'保留原文 '+callId,intent,
    addressees:[{peerId:f.x.id,replyRequired:intent==='message'}]}).message;
  return{...f,room,actor,turn,prompt,stop,send,endpoint};
}

for(const sender of ['claude','agy'] as const)for(const third of [false,true])test(`${sender} 向 ${third?'三':'两'}人成员房间的前台 Codex 发信，由同一窗口取件`,async t=>{
  const f=setup(t,sender,third),activity=f.store.peer(f.x.id).activityAt;
  assert.deepEqual(await f.prompt(),{continue:false});
  assert.equal(f.store.setting('memberRuleDelivery:'+f.x.id),undefined);
  const original=f.send('foreground-task');
  const boundary=f.turn(),result=await f.prompt(ROOM_WAKE_NOTICE,boundary);
  assert.notEqual(result.continue,false);assert.match(result.hookSpecificOutput!.additionalContext,/room msgs\/notices pending/);
  assert.equal(f.store.peer(f.x.id).activityAt,activity);
  assert.equal(f.store.rooms.deliveryFor(original.id,f.x.id)?.attempts,0);
  const picked=f.broker.receive({...f.actor,callId:'room-pickup'}) as RoomReceiveResult;
  assert.equal(picked.status,'received');
  assert.equal(picked.messages.find(message=>message.message_id===original.id)?.message,'保留原文 foreground-task');
  assert.ok(picked.room_receipt);
  const runtime=(f.broker as unknown as {roomServices:RoomServices}).roomServices.runtime;
  assert.equal(runtime.observed(f.x,{messageId:original.id,roomReceipt:picked.room_receipt,turnId:boundary.turn_id,itemId:'native-pickup'},
    {sessionId:f.x.sessionId!,epoch:f.store.endpoint(f.x.id)!.epoch}),true);
  const asked=await f.broker.dispatch('question.peer',{actor:{...f.actor,turnId:boundary.turn_id,callId:'after-first-wake'},
    questions:[{id:'choice',header:'接口',question:'这个任务应使用哪个接口？'}]}) as {request_id:string};
  assert.equal(f.store.question(asked.request_id).to,original.senderId,'重建观察时钟后的首次真实房间任务能够找到交接人');
});

test('前台成员在正常工具回调中获知房间进展，不依赖旧配对待收计数或空闲唤醒授权',async t=>{
  const f=setup(t);f.send('mid-turn-progress','progress');
  assert.equal(f.store.pendingCount(f.x.id),0);
  const result=await f.broker.dispatch('hook',{session_id:f.x.sessionId,hook_event_name:'PostToolUse',actor:f.actor,
    tool_name:'exec_command',tool_response:'done'}) as {hookSpecificOutput?:{additionalContext:string}};
  assert.match(result.hookSpecificOutput!.additionalContext,/room msgs\/notices pending/);
});

test('只有进展、暂停或异步检查期间暂停的房间不会产生空转，也不会提前采用规则',async t=>{
  const f=setup(t);f.send('progress-only','progress');
  assert.deepEqual(await f.prompt(),{continue:false});
  f.send('real-task');f.store.rooms.setPaused(f.room.id,true);
  assert.deepEqual(await f.prompt(),{continue:false});
  f.store.rooms.setPaused(f.room.id,false);
  const health=(f.broker as unknown as {runtimeHealth:{refreshCodexPermission:()=>Promise<void>}}).runtimeHealth;
  const refresh=health.refreshCodexPermission;
  health.refreshCodexPermission=async()=>{f.store.rooms.setPaused(f.room.id,true);};
  try{assert.deepEqual(await f.prompt(),{continue:false});}finally{health.refreshCodexPermission=refresh;}
  assert.equal(f.store.peer(f.x.id).state,'ready');
  assert.equal(f.broker.foregroundHealth.get(f.x),undefined);
  assert.equal(f.store.setting('communicationTurn:'+f.x.id),undefined);
  assert.equal(f.store.setting('memberRuleDelivery:'+f.x.id),undefined);
  f.store.rooms.setPaused(f.room.id,false);
  const accepted=await f.prompt(HEALTH_WAKE_NOTICE);
  assert.notEqual(accepted.continue,false);assert.match(accepted.hookSpecificOutput!.additionalContext,/claude\.receive_messages/);
});

test('原生唤醒等待权限观察时换了端点，不会登记旧轮次或消费新收件',async t=>{
  const f=setup(t),original=f.send('pending-before-endpoint-rotation');
  const refresh=t.mock.method((f.broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth,'refreshCodexPermission',async()=>{
    f.store.deactivate(f.x.id,f.endpoint.epoch);
    f.store.saveEndpoint({...f.endpoint,epoch:'replaced-wake-endpoint'});
  });
  assert.deepEqual(await f.prompt(),{continue:false});
  assert.equal(f.store.peer(f.x.id).state,'ready');
  assert.equal(f.broker.foregroundHealth.get(f.x),undefined);
  assert.equal(f.store.rooms.deliveryFor(original.id,f.x.id)?.attempts,0);
  refresh.mock.restore();
  assert.match((await f.prompt()).hookSpecificOutput!.additionalContext,/room msgs\/notices pending/);
});

test('房间守护进程仍要求原用户授权和当前上下文，升级不补推授权',async t=>{
  const f=setup(t,'claude',false,true),endpoint={...f.endpoint,daemon:{address:'unix://room-daemon'}};
  f.store.rooms.adoptPair(f.room.id,f.room.revision);
  f.store.saveEndpoint(endpoint);f.send('daemon-task');
  assert.deepEqual(await f.prompt(),{continue:false});
  f.store.setSetting('daemonWakeConsent:'+f.room.id,{source:'selection',contextRevision:0});
  assert.notEqual((await f.prompt()).continue,false);
  observeDaemonContext(f.store,{...f.x,sessionId:'another-native-thread'},endpoint);
  assert.deepEqual(await f.prompt(),{continue:false});
});

test('共享 daemon 只向有授权的空闲房间线程启动唤醒，并复用原生间隔',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=fixture(t),{startedAt:procStart}=await processIdentity(process.pid),pid=process.pid;
  const configHome=f.broker.home,address='unix://room-daemon-native',domain={configHome,address,pid,procStart};
  const thread={id:randomUUID(),cwd:f.c.cwd,source:'cli',status:{type:'idle' as const}};
  const peer=f.store.register(daemonRegistration(thread,domain)),endpoint=f.store.endpoint(peer.id)!;
  const pair=f.store.pair(f.c.id,peer.id),room=f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  f.broker.installRoomSupport();
  const dir=path.join(configHome,'app-server-daemon');mkdirSync(dir);
  writeFileSync(path.join(dir,'daemon.pid'),JSON.stringify({pid}),'utf8');
  Object.assign(f.broker,{pump:async()=>{}});
  const broker=f.broker as any,wire:{method:string;params:any}[]=[];
  const rpc=new RpcClient(request=>{
    wire.push({method:request.method!,params:request.params});
    const result=request.method==='thread/read'?{thread}:request.method==='turn/start'?{turn:{id:'room-daemon-turn'}}:assert.fail('共享 daemon 使用非预期方法');
    rpc.receive({id:request.id,result});
  },()=>{});
  broker.daemons.clients.set(normalizedHome(configHome),{...domain,rpc,at:Date.now(),revision:0,threads:[thread]});
  const original=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.c.id,callId:'daemon-native-room-inbox',
    body:'房间原文',addressees:[{peerId:peer.id,replyRequired:true}]}).message;
  const runtime=broker.roomServices.runtime;
  const poll=async()=>{
    runtime.poll();
    const deadline=performance.now()+3000;
    while(!runtime.handoffReady()&&performance.now()<deadline)await delay(5);
    assert.ok(runtime.handoffReady());
  };
  await poll();assert.equal(wire.length,0);
  f.store.setSetting('daemonWakeConsent:'+room.id,{source:'selection',contextRevision:0});
  assert.equal(broker.daemons.wakeMayAdvance(peer,endpoint),true);
  await poll();await poll();await poll();
  const starts=wire.filter(({method})=>method==='turn/start');
  assert.equal(starts.length,1,JSON.stringify({methods:wire.map(value=>value.method),status:broker.codexWake.status(peer.id)}));
  assert.equal(starts[0]?.params.threadId,peer.sessionId);
  assert.equal(starts[0]?.params.input[0].text,ROOM_WAKE_NOTICE);
  assert.match(starts[0]?.params.turnTrigger,/^nxbridge:partner:/);
  for(let round=0;round<CODEX_WAKE_MAX_ATTEMPTS+1;round++){
    t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
    await poll();
  }
  assert.equal(wire.filter(({method})=>method==='turn/start').length,CODEX_WAKE_MAX_ATTEMPTS);
  assert.equal(f.store.rooms.deliveryFor(original.id,peer.id)?.attempts,0);
});

test('主动接管的同代 Codex 前台可以手动领取原文，自动唤醒、其他代次与恢复中的窗口仍暂缓',async t=>{
  const f=setup(t),runtimeId='takeover-room-runtime',endpoint={...f.endpoint,mode:'app-server' as const,address:'unix://takeover-room',runtimeId};
  f.store.saveEndpoint(endpoint);
  const membership=f.store.cooperationFor(f.x.id)!;
  const lease={id:'takeover-room',kind:'remote',peerId:f.x.id,pairId:f.room.id,membershipId:membership.membershipId,sessionId:f.x.sessionId,
    endpoint,foreground:{pid:process.pid,procStart:'verified-foreground'}};
  const key='takeover:'+f.x.id;
  f.store.setSetting(key,{...lease,endpoint:{...endpoint,runtimeId:'other-generation'}});
  const original=f.send('read-in-takeover');
  const receive=()=>f.broker.receive({...f.actor,callId:'takeover-pickup'}) as {status:string;messages:{message_id:string}[]};
  assert.equal(receive().status,'held');
  f.store.setSetting(key,{...lease,kind:'child'});
  assert.equal(receive().status,'held');
  f.store.setSetting(key,lease);
  const holds=t.mock.method((f.broker as any).takeoverPermissions,'holdsDelivery',()=>true);
  assert.equal(receive().status,'held');holds.mock.restore();
  assert.deepEqual(await f.prompt(),{continue:false});
  assert.equal(f.store.rooms.deliveryFor(original.id,f.x.id)?.attempts,0);
  assert.equal(receive().messages[0]?.message_id,original.id);
});

test('升级前后记录的子结果共用一次房间唤醒，独立于被动进展；重入拒收旧预约',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t,'claude',false,true),sent:string[]=[];
  Object.assign(f.broker,{pump:async()=>{}});
  const services=(f.broker as any).roomServices;
  const poll=async()=>{
    services.runtime.poll();
    const deadline=performance.now()+3000;
    while(!services.runtime.handoffReady()&&performance.now()<deadline)await delay(5);
    assert.ok(services.runtime.handoffReady());
  };
  Object.assign(f.codex,{queueWake:async(_p:unknown,_e:unknown,authorize:()=>Promise<void>,_spawn:()=>void,text:string,marker?:()=>string)=>{
    await authorize();sent.push(marker?text+'\n'+marker():text);
  }});
  const ledger=f.broker.subagentCompletions,peer=()=>f.store.peer(f.x.id);
  const complete=(agent_id:string)=>f.broker.dispatch('hook',{session_id:f.x.sessionId,actor:f.actor,hook_event_name:'SubagentStop',agent_id,turn_id:agent_id+'-turn'});
  await complete('before-promotion');
  const originalScope=ledger.context(peer());
  const room=f.store.rooms.adoptPair(f.room.id,f.room.revision);
  assert.equal(ledger.context(peer()),originalScope);
  await complete('after-promotion');
  const progress=f.send('progress-only','progress');
  assert.deepEqual(await f.prompt(),{continue:false});
  await poll();await poll();
  assert.equal(sent.length,1);assert.ok(ownChildrenWakeId(sent[0]));
  const first=f.turn(),accepted=await f.prompt(sent[0],first);
  assert.match(accepted.hookSpecificOutput!.additionalContext,/own_subagents_completed/);
  assert.match(accepted.hookSpecificOutput!.additionalContext,/before-promotion.*after-promotion/);
  assert.doesNotMatch(accepted.hookSpecificOutput!.additionalContext,/room msgs\/notices pending/);
  assert.deepEqual(await f.prompt(sent[0],first),{continue:false});
  assert.equal(f.store.rooms.deliveryFor(progress.id,f.x.id)?.attempts,0);
  assert.equal(ledger.status(peer())?.awaitingContext,0);
  assert.equal(ledger.status(peer())?.unconfirmed,2);
  assert.equal(ledger.blocked(peer()),false);

  await f.stop(first.turn_id);
  await complete('old-membership');
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
  await poll();
  assert.equal(sent.length,2);

  const third=f.store.register(registration('codex','third-room-member'));
  f.store.rooms.join(room.id,third.id,f.store.rooms.room(room.id)!.revision);
  f.store.rooms.leave(room.id,f.x.id,f.store.rooms.room(room.id)!.revision);
  f.store.rooms.join(room.id,f.x.id,f.store.rooms.room(room.id)!.revision);
  assert.notEqual(ledger.context(peer()),originalScope);
  assert.equal(ledger.status(peer()),undefined);
  await complete('new-membership');
  assert.deepEqual(await f.prompt(sent[1]),{continue:false});
  assert.equal(ledger.status(peer())?.awaitingContext,1);
  await poll();assert.equal(sent.length,3);
  const reserved=ledger.status(peer());
  const refresh=t.mock.method((f.broker as any).runtimeHealth,'refreshCodexPermission',async()=>{
    t.mock.timers.tick(1);
    const next=f.turn();
    assert.equal(f.broker.foregroundHealth.observe(peer(),'start',next.turn_id,undefined,true,undefined,undefined,next.nxbridge_rule_output_started_at),true);
  });
  assert.deepEqual(await f.prompt(sent[2]),{continue:false});
  refresh.mock.restore();
  assert.deepEqual(ledger.status(peer()),reserved,'权限观察期间启动了新轮次，迟到 Hook 保留当前子结果预约');
  t.mock.timers.tick(1);
  const resumed=await f.prompt(sent[2]);
  assert.match(resumed.hookSpecificOutput!.additionalContext,/new-membership/);
  assert.doesNotMatch(resumed.hookSpecificOutput!.additionalContext,/old-membership/);
});

test('升级前已经提交的原生父唤醒由升级后 hook 直接消费',async t=>{
  const f=setup(t,'claude',false,true),ledger=f.broker.subagentCompletions;
  Object.assign(f.broker,{pump:async()=>{}});
  const peer=f.store.peer(f.x.id);
  ledger.record(peer,'child-before-wake','original-turn',undefined,undefined);
  const id=ledger.reserve(peer,'native');assert.ok(id);
  ledger.outcome(peer,id,'submitted','parent-next');
  f.store.rooms.adoptPair(f.room.id,f.room.revision);
  const accepted=await f.prompt(HEALTH_WAKE_NOTICE);
  assert.match(accepted.hookSpecificOutput!.additionalContext,/child-before-wake/);
  assert.doesNotMatch(accepted.hookSpecificOutput!.additionalContext,/room msgs\/notices pending/);
  assert.equal(ledger.status(peer)?.awaitingContext,0);
  assert.equal(ledger.blocked(peer),false);
});

test('缺少宿主边界的旧配对 Hook 仍能投递，重复编号不会刷新健康证据',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t,'claude',false,true),pair=f.store.pairFor(f.x.id)!;
  f.store.accept(pair,f.c,'等待取件的原文','legacy-repeat');
  const legacy={turn_id:randomUUID()};
  assert.notEqual((await f.prompt(HEALTH_WAKE_NOTICE,legacy)).continue,false);
  const health=f.broker.foregroundHealth.get(f.x);
  assert.equal(health?.turnId,legacy.turn_id);
  t.mock.timers.tick(1000);
  const accepted=await f.prompt(HEALTH_WAKE_NOTICE,legacy);
  assert.match(accepted.hookSpecificOutput!.additionalContext,/receive_messages/);
  assert.deepEqual(f.broker.foregroundHealth.get(f.x),health);
});

test('旧配对 Hook 在健康通知探测期间落后时保留通知租约',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t,'claude',false,true),pair=f.store.pairFor(f.x.id)!;
  f.broker.deliveryHealth.enqueue(pair.id,f.x.id,{id:'health-fact',state:'pending',source:'turn_health',kind:'explicit_recovery',message:'待领取的健康通知'});
  const health=(f.broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const prepare=health.prepareNotices.bind(health);
  const probe=t.mock.method(health,'prepareNotices',async(...args:Parameters<typeof prepare>)=>{
    const offered=await prepare(...args);
    assert.equal(offered.length,1);
    t.mock.timers.tick(1);
    const next=f.turn();
    assert.equal(f.broker.foregroundHealth.observe(f.x,'start',next.turn_id,undefined,true,undefined,undefined,next.nxbridge_rule_output_started_at),true);
    return offered;
  });
  assert.deepEqual(await f.prompt(HEALTH_WAKE_NOTICE),{continue:false});
  probe.mock.restore();
  assert.equal(f.broker.deliveryHealth.due(pair.id,f.x.id),true);
  t.mock.timers.tick(1);
  assert.match((await f.prompt(HEALTH_WAKE_NOTICE)).hookSpecificOutput!.additionalContext,/待领取的健康通知/);
});

for(const source of ['hook','legacy'] as const)test('App Server 房间只提交一轮子结果唤醒，父轮次原生读取后结算 '+source,async t=>{
  const f=setup(t),sent:string[]=[],pump=f.broker.pump.bind(f.broker);
  const endpoint={...f.endpoint,mode:'app-server' as const,address:'unix://room-children'};
  f.store.saveEndpoint(endpoint);
  const file=source==='legacy'?path.join(f.broker.home,'sessions',f.x.sessionId+'.jsonl'):path.join(f.broker.home,'room-parent.jsonl');
  const row=(type:string,payload:unknown)=>JSON.stringify({type,payload})+'\n';
  writeFileSync(file,row('session_meta',{id:f.x.sessionId})+row('event_msg',{type:'task_started',turn_id:'parent-native'}),'utf8');
  Object.assign(f.broker,{pump:async()=>{}});
  Object.assign(f.codex,{wakeSubagents:async(_p:unknown,_e:unknown,_signal:unknown,authorize:()=>Promise<boolean>,message:()=>string)=>{
    if(await authorize()){sent.push(message());return 'parent-native';}
  }});
  const hook=(hook_event_name:string,fields:Record<string,unknown>)=>f.broker.dispatch('hook',{session_id:f.x.sessionId,actor:f.actor,hook_event_name,transcript_path:file,...fields});
  if(source==='legacy'){
    f.broker.subagentCompletions.record(f.x,'native-child','native-child-turn',undefined,file);
    assert.equal(f.store.setting('codexTranscript:'+f.x.id),undefined);
  }else{
    await hook('SubagentStop',{agent_id:'native-child',turn_id:'native-child-turn'});
    assert.deepEqual(f.store.setting('codexTranscript:'+f.x.id),{sessionId:f.x.sessionId,file});
  }
  for(let i=0;i<2;i++){
    await pump();
    const runtime=(f.broker as any).roomServices.runtime,deadline=performance.now()+3000;
    while(!runtime.handoffReady()&&performance.now()<deadline)await delay(5);
    assert.ok(runtime.handoffReady());
  }
  assert.equal(sent.length,1);
  const accepted=await f.prompt(sent[0]);
  assert.match(accepted.hookSpecificOutput!.additionalContext,/native-child/);
  const ledger=f.broker.subagentCompletions,peer=f.store.peer(f.x.id);
  assert.equal(ledger.status(peer)?.unconfirmed,1,'系统提示本身不是原生已读证明');
  appendFileSync(file,row('response_item',{type:'message',role:'user',content:[{type:'input_text',text:'<subagent_notification>\n'+
    JSON.stringify({agent_path:'native-child',status:{completed:'子结果'}})+'\n</subagent_notification>'}],
    internal_chat_message_metadata_passthrough:{content_item_kinds:['multi_agent.subagent_notification']}})+row('response_item',{
    type:'message',role:'assistant',content:[{type:'output_text',text:'读取后的父轮次'}]}),'utf8');
  await hook('Stop',{turn_id:'parent-native',transcript_path:undefined});
  assert.equal(ledger.status(peer),undefined);
});

test('异会话子任务日志不能登记为父房间的历史来源',async t=>{
  const f=setup(t),file=path.join(f.broker.home,'different-room-parent.jsonl');
  Object.assign(f.broker,{pump:async()=>{}});
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:'different-parent-session'}})+'\n');
  await f.broker.dispatch('hook',{session_id:f.x.sessionId,actor:f.actor,hook_event_name:'SubagentStop',
    transcript_path:file,agent_id:'native-child',turn_id:'native-child-turn'});
  assert.equal(f.store.setting('codexTranscript:'+f.x.id),undefined);
  assert.equal(f.broker.subagentCompletions.status(f.store.peer(f.x.id))?.unconfirmed,1);
});

test('原生目录候选存疑时，Stop 仍释放对应预约并保留子结果待核验',async t=>{
  const f=setup(t),file=path.join(f.broker.home,'sessions',f.x.sessionId+'.jsonl'),ledger=f.broker.subagentCompletions;
  Object.assign(f.broker,{pump:async()=>{}});
  const session=JSON.stringify({type:'session_meta',payload:{id:f.x.sessionId}})+'\n';
  writeFileSync(file,session,'utf8');
  ledger.record(f.x,'native-child','native-child-turn',undefined,file);
  const reservation=ledger.reserve(f.x,'native');assert.ok(reservation);
  const scope=ledger.context(f.x);assert.ok(scope);
  const turn=f.turn();
  ledger.outcome(f.x,reservation,'submitted',turn.turn_id);
  writeFileSync(path.join(f.broker.home,'sessions','rollout-duplicate-'+f.x.sessionId+'.jsonl'),session,'utf8');
  await f.broker.dispatch('hook',{session_id:f.x.sessionId,actor:f.actor,hook_event_name:'Stop',...turn});
  assert.equal(ledger.wakeTurn(f.x,scope),undefined);
  assert.equal(ledger.status(f.x)?.unconfirmed,1);
  assert.equal(f.store.setting('codexTranscript:'+f.x.id),undefined);
  assert.equal(f.broker.foregroundHealth.get(f.x)?.state,'ready');
});

test('没有待办时，Stop 仍释放同一轮次的子任务唤醒预约',async t=>{
  const f=setup(t),ledger=f.broker.subagentCompletions;
  Object.assign(f.broker,{pump:async()=>{}});
  const scope=ledger.context(f.x);assert.ok(scope);
  const turn=f.turn();
  f.store.setSetting('subagentCompletions:'+f.x.id,{scope,seen:[],pending:[],
    wake:{id:'read-before-terminal',channel:'native',state:'submitted',at:Date.now(),own:true,keys:[],turnId:turn.turn_id}});
  assert.equal(ledger.status(f.x),undefined);
  assert.equal(ledger.wakeTurn(f.x,scope),turn.turn_id);
  await f.broker.dispatch('hook',{session_id:f.x.sessionId,actor:f.actor,hook_event_name:'Stop',...turn});
  assert.equal(ledger.wakeTurn(f.x,scope),undefined);
});

test('房间原生队列使用中立取件通知，排队本身不领取原文',async t=>{
  const f=setup(t),signals:unknown[]=[];
  Object.assign(f.codex,{queueWake:async(...args:unknown[])=>{
    await (args[2] as ()=>void|Promise<void>)();
    (args[3] as ()=>void)();signals.push(args[4]);
  }});
  const original=f.send('queued-task');
  f.broker.subagentCompletions.record(f.store.peer(f.x.id),'room-own-child','shared-wake',undefined,undefined);
  await f.broker.pump();
  const deadline=performance.now()+3000;
  while(!signals.length&&performance.now()<deadline)await delay(5);
  assert.ok(signals.length);assert.ok(signals.every(message=>message===ROOM_WAKE_NOTICE));
  assert.equal(f.store.rooms.deliveryFor(original.id,f.x.id)?.attempts,0);
  const result=await f.prompt();
  assert.match(result.hookSpecificOutput!.additionalContext,/room msgs\/notices pending/);
  assert.match(result.hookSpecificOutput!.additionalContext,/room-own-child/);
  assert.equal(signals.length,1);
});

function nativeQueue(f:ReturnType<typeof setup>,beforeSubmit?:()=>void){
  const adapter=f.codex as unknown as CodexAdapter;
  Object.assign(f.broker,{pump:async()=>{}});
  const file=path.join(f.broker.home,'queue_1.sqlite'),sent:CodexQueueParams[]=[];
  const database=(operation:(db:DatabaseSync)=>void)=>{
    const db=new DatabaseSync(file);try{operation(db);}finally{db.close();}
  };
  database(db=>db.exec('CREATE TABLE queued_items(id TEXT,thread_id TEXT,payload_json TEXT)'));
  const image=path.join(f.broker.home,process.platform==='win32'?'codex.exe':'codex');
  Object.assign(f.codex,{queueWake:async(peer,endpoint,beforeSpawn,_onSpawn,message,completionNotice)=>{
    const origin=await adapter.turnOrigin?.(peer,'queue');
    assert.ok(origin);
    await queueCodexWake(f.broker.home,f.broker.config,peer,endpoint,{clientUserMessageId:origin.clientUserMessageId,
      message:message!,completionNotice,beforeSubmit:async()=>{beforeSubmit?.();await beforeSpawn();}},{
      identity:async()=>({pid:endpoint.pid!,parentPid:1,name:'codex',image,startedAt:endpoint.procStart!}),
      dedicated:async()=>assert.fail('嵌入式原生队列不使用专用端点'),
      daemon:async()=>false,unixSocket:async()=>assert.fail('嵌入式原生队列不连接共享端点'),
      live:()=>false,socketVacant:async()=>true,run:async()=>assert.fail('原生入队不走命令行替代路径'),
      control:async()=>{
        const client=new RpcClient(request=>{
          assert.equal(request.method,'thread/queue/add');
          const params=request.params as CodexQueueParams,id='native-queue-id';
          database(db=>db.prepare('INSERT INTO queued_items VALUES (?,?,?)').run(id,params.threadId,
            JSON.stringify({UserInput:{client_id:params.clientUserMessageId,content:params.input}})));
          sent.push(params);
          client.receive({id:request.id,result:{queuedSubmission:{id,clientUserMessageId:params.clientUserMessageId}}});
        },()=>{});
        return client;
      },
    });
  }} satisfies {queueWake:CodexAdapter['queueWake']});
  return{sent,consume:()=>database(db=>db.exec('DELETE FROM queued_items'))};
}

async function pollRoom(f:ReturnType<typeof setup>){
  const runtime=(f.broker as any).roomServices.runtime;
  runtime.poll();
  const deadline=performance.now()+3000;
  while(!runtime.handoffReady()&&performance.now()<deadline)await delay(5);
  assert.ok(runtime.handoffReady());
}

test('空闲旁观 Codex 只收到一条原文时，达到年龄阈值也会进入原生队列并可取件',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t,'claude',true,false,true),{sent,consume}=nativeQueue(f);
  const target=f.store.rooms.members(f.room.id).find(member=>f.store.peer(member.peerId).host==='agy')!;
  const original=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.c.id,
    callId:'one-passive-copy',body:'一条旁观原文',addressees:[{peerId:target.peerId,replyRequired:false}]}).message;
  await pollRoom(f);
  assert.equal(sent.length,0);
  t.mock.timers.tick(30*60_000);
  await pollRoom(f);
  await pollRoom(f);
  assert.equal(sent.length,1);
  assert.equal(f.store.rooms.deliveryFor(original.id,f.x.id)?.attempts,0);
  consume();
  const output=await f.prompt(sent[0]!.input[0].text);
  assert.match(output.hookSpecificOutput!.additionalContext,/room msgs\/notices pending/);
  const picked=f.broker.receive({...f.actor,callId:'passive-pickup'}) as RoomReceiveResult;
  assert.deepEqual(picked.messages.map(message=>message.message_id),[original.id]);
});

test('空闲旁观 AGY 的既有巡检使用当前阈值，忙碌时继续留在队列',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t,'claude',true),services=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  const bystander=f.store.rooms.members(f.room.id).find(member=>f.store.peer(member.peerId).host==='agy')!;
  const runtime=services.agy as unknown as {poll():void;run(scope:AgyMemberScope):Promise<void>};
  const scheduled:AgyMemberScope[]=[];
  const exactBatch=t.mock.method(f.store.rooms,'passiveWakeBatch');
  t.mock.method(runtime,'run',async(scope:AgyMemberScope)=>{scheduled.push(scope);});
  f.store.updatePeer(bystander.peerId,{state:'ready'});
  const originals=Array.from({length:6},(_,index)=>f.send('passive-for-agy-'+index));
  t.mock.timers.tick(60_000);
  runtime.poll();await Promise.resolve();
  assert.deepEqual(scheduled,[]);
  f.broker.config.passiveWakeMinutes=1;
  f.store.updatePeer(bystander.peerId,{state:'busy'});
  runtime.poll();await Promise.resolve();
  assert.deepEqual(scheduled,[]);
  f.store.updatePeer(bystander.peerId,{state:'ready'});
  runtime.poll();await Promise.resolve();
  assert.deepEqual(scheduled,[{roomId:f.room.id,memberId:bystander.peerId,membershipId:bystander.id}]);
  assert.equal(exactBatch.mock.callCount(),0,'普通巡检使用已读取的待投递列表');
  assert.ok(originals.every(original=>f.store.rooms.deliveryFor(original.id,bystander.peerId)?.attempts===0));
});

for(const work of ['inbox','children'] as const)test('房间投递经原生队列协议只提交一次：'+work,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t,'claude',false,false,true),{sent,consume}=nativeQueue(f);
  const activity=f.store.peer(f.x.id).activityAt;
  if(work==='inbox')f.send('native-inbox');
  else f.broker.subagentCompletions.record(f.x,'native-queue-child','done',undefined,undefined);
  for(let i=0;i<4;i++){
    await pollRoom(f);
    t.mock.timers.tick(61000);
  }
  assert.equal(sent.length,1);
  assert.equal(sent[0]!.threadId,f.x.sessionId);
  assert.match(sent[0]!.clientUserMessageId,/^nxbridge-input:/);
  const text=sent[0]!.input[0].text;
  if(work==='inbox')assert.equal(text,ROOM_WAKE_NOTICE);
  else assert.ok(ownChildrenWakeId(text));
  consume();
  const output=await f.prompt(text);
  assert.match(output.hookSpecificOutput!.additionalContext,work==='inbox'?/room msgs\/notices pending/:/own_subagents_completed/);
  assert.equal(f.store.peer(f.x.id).activityAt,activity);
});

test('嵌入房间重复空轮次有上限，旧收件不会挡住真正的新消息或子代理结果',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t,'claude',false,false,true);
  let pauseAtWrite=true;
  const {sent,consume}=nativeQueue(f,()=>{if(pauseAtWrite)f.store.rooms.setPaused(f.room.id,true);});
  const old=f.send('older-unread');
  await pollRoom(f);
  assert.equal(sent.length,0);
  assert.equal(f.store.setting('roomCodexWake:'+f.x.id),undefined,'最终准入拒绝不扣尝试');
  assert.equal(f.store.setting('embeddedWake:'+f.x.id),undefined,'未提交不消耗物理间隔');
  pauseAtWrite=false;
  f.store.rooms.setPaused(f.room.id,false);
  const runWithoutPickup=async(turn:ReturnType<typeof f.turn>)=>{
    consume();
    assert.notEqual((await f.prompt(sent.at(-1)?.input[0].text,turn)).continue,false);
    await f.stop(turn.turn_id);
    assert.equal(f.store.peer(f.x.id).state,'ready');
  };
  let previous:ReturnType<typeof f.turn>|undefined;
  for(let i=1;i<=CODEX_WAKE_MAX_ATTEMPTS;i++){
    await pollRoom(f);
    assert.equal(sent.length,i);
    if(previous){
      const receiptKey='embeddedWake:'+f.x.id,receipt=f.store.setting<{nativeId?:string}>(receiptKey);
      assert.ok(receipt?.nativeId);
      assert.deepEqual(await f.prompt(sent.at(-1)?.input[0].text,previous),{continue:false});
      assert.deepEqual(f.store.setting(receiptKey),receipt,'重复 Hook 不清除下一轮的原生收条');
      assert.equal(f.store.peer(f.x.id).state,'ready');
    }
    previous=f.turn();
    await runWithoutPickup(previous);
    await pollRoom(f);
    assert.equal(sent.length,i,'空轮次结束也保留本次原生间隔');
    t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
  }
  await pollRoom(f);
  await pollRoom(f);
  assert.equal(sent.length,CODEX_WAKE_MAX_ATTEMPTS);
  assert.equal(f.store.rooms.deliveryFor(old.id,f.x.id)?.attempts,0);
  const fresh=f.send('newer-unread');
  await pollRoom(f);
  assert.equal(sent.length,CODEX_WAKE_MAX_ATTEMPTS+1);
  await runWithoutPickup(f.turn());
  const delivery=f.store.rooms.deliveryFor(fresh.id,f.x.id)!;
  f.store.rooms.transition(delivery,'contextObserved',{evidence:'其他原生方式只证明新信已读'});
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
  await pollRoom(f);
  assert.equal(sent.length,CODEX_WAKE_MAX_ATTEMPTS+1,'较新原文结算后，旧信不重新获得尝试次数');
  f.broker.subagentCompletions.record(f.x,'independent-child','finished',undefined,undefined);
  await pollRoom(f);
  assert.equal(sent.length,CODEX_WAKE_MAX_ATTEMPTS+2);
  assert.ok(ownChildrenWakeId(sent.at(-1)?.input[0].text));
});

test('托管 App Server 的取件唤醒同样限制空轮次重试',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),endpoint={...f.endpoint,mode:'app-server' as const,address:'ws://127.0.0.1:7342',runtimeId:'owned-room-codex'};
  f.store.saveEndpoint(endpoint);
  f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  Object.assign(f.broker,{pump:async()=>{}});
  const sent:string[]=[];
  Object.assign(f.codex,{wake:async(peer,target,_signal,authorize,message,started)=>{
    assert.equal(peer.owner,'nxbridge');
    assert.equal(target.runtimeId,endpoint.runtimeId);
    if(await authorize?.()){
      sent.push(typeof message==='function'?message():message!);
      started?.('owned-room-turn-'+sent.length);
    }
  }} satisfies {wake:CodexAdapter['wake']});
  const original=f.send('owned-app-server-unread');
  for(let attempt=1;attempt<=CODEX_WAKE_MAX_ATTEMPTS;attempt++){
    await pollRoom(f);
    assert.equal(sent.length,attempt);
    assert.notEqual((await f.prompt(sent.at(-1))).continue,false);

    f.store.updatePeer(f.x.id,{state:'ready'});
    await pollRoom(f);
    assert.equal(sent.length,attempt);
    t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
  }
  await pollRoom(f);await pollRoom(f);
  assert.equal(sent.length,CODEX_WAKE_MAX_ATTEMPTS);
  assert.equal(f.store.rooms.deliveryFor(original.id,f.x.id)?.attempts,0);
});

test('合并通知按实际可行动的编号重试，不占用被动通知的预算',async t=>{
  const f=setup(t,'claude',false,false,true),{sent}=nativeQueue(f),broker=f.broker as any;
  broker.enqueueRoomNotice(f.x.id,'passive-head','被动信息','fixture',false);
  broker.enqueueRoomNotice(f.x.id,'actionable-fact','需要处理','fixture',true);
  const [group]=broker.roomNotices(f.x);
  assert.equal(group.id,'passive-head');
  assert.deepEqual(group.wakeComponentIds,['actionable-fact']);
  await pollRoom(f);
  assert.equal(sent.length,1);
  const status=f.store.setting<{items:{anchor:string}[]}>('roomCodexWake:'+f.x.id);
  assert.deepEqual(status?.items.map(item=>item.anchor),['actionable-fact']);
});
