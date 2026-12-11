import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import { CodexWakeSignals, CODEX_WAKE_RETRY_MS, codexWakeScope } from '../hosts/codex/codex-wake.js';
import { codexContextReceipts } from '../hosts/codex/adapter.js';
import {catchUpCodexTurnEvidence,readCodexTurnEvidence} from '../hosts/codex/codex-turn-evidence.js';
import {roomNoticeScope} from '../broker/health/contracts.js';
import {registration} from './support/registration.js';
import { fixture } from './support/broker-fixture.js';
import {temporary} from './support/temporary.js';

test('专用宿主一批只唤醒一次；忽略取件后有限重试，重启协调器也不能无限重试',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),first=f.store.accept(pair,f.c,'正文甲','a');f.store.accept(pair,f.c,'正文乙','b');
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,address:'ws://remote-test'});
  await f.broker.pump();await f.broker.pump();assert.equal(f.codex.woken.length,1);assert.equal(f.store.message(first.id).state,'accepted');assert.equal(f.store.message(first.id).attempts,0);
  for(let i=0;i<3;i++){t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await f.broker.pump();}
  assert.equal(f.codex.woken.length,3);assert.equal(f.store.pendingCount(f.x.id),2);
  const resumed=new CodexWakeSignals(f.store);let repeated=0;
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await resumed.signal(f.x.id,resumed.status(f.x.id)!.scope,first.id,async()=>{repeated++;});assert.equal(repeated,0);
  await f.broker.pump();assert.ok(JSON.stringify(f.broker.status()).includes('pickup_exhausted'));
});

test('忙碌轮次中断不认领消息；原窗口下一次取件只消费一次，旧 queued 不自动重放',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),old=f.store.accept(pair,f.c,'旧版本不确定输出','old');f.store.claim(old.id);f.store.transition(old.id,'runtimeQueued');
  f.store.updatePeer(f.x.id,{state:'busy'});const pending=f.store.accept(pair,f.c,'新协议正文','new');
  await f.broker.pump();assert.equal(f.codex.woken.length,0);assert.equal(f.store.message(pending.id).state,'accepted');
  f.codex.emit('interrupted','x','unix://test-server');await f.broker.pump();assert.equal(f.store.message(pending.id).state,'accepted');
  f.store.updatePeer(f.x.id,{state:'ready'});await f.broker.pump();assert.equal(f.codex.woken.length,1);
  const actor={host:'codex' as const,sessionId:'x',callId:'real-pickup'},result=f.broker.receive(actor) as any;
  assert.deepEqual(result.messages,[]);assert.equal(f.store.message(pending.id).state,'contextObserved');assert.deepEqual(f.broker.receive(actor),result);assert.equal((f.broker.receive({...actor,callId:'next'}) as any).messages.length,0);assert.equal(f.store.message(old.id).state,'runtimeQueued');
});

test('旧配对 Codex 等待原生投递状态期间开始额度暂停，最后准入不会认领或提交',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),message=f.store.accept(pair,f.c,'等额度恢复','provider-race');
  f.store.updatePeer(f.x.id,{state:'ready'});
  const original=f.codex.injectionState.bind(f.codex);
  const probe=t.mock.method(f.codex,'injectionState',async(...args:Parameters<typeof original>)=>{
    const state=await original(...args);
    f.broker.providerPauses.ledger.setMember(f.x.id,{kind:'quota',attempts:1,configFingerprint:'fixture',
      observedAt:Date.now(),resumeAt:Date.now()+60000});
    return state;
  });
  await f.broker.pump();
  assert.ok(probe.mock.callCount()>0);
  assert.equal(f.codex.injected.length,0);
  assert.equal(f.store.message(message.id).state,'accepted');
  assert.equal(f.store.message(message.id).attempts,0);
});

test('唤醒预约有轮次编号时必须核对同一轮终态；提交中的回调不能覆盖完成',async t=>{
  const {store,x}=fixture(t),signals=new CodexWakeSignals(store,()=>1000);
  await signals.signal(x.id,'scope','anchor',async accepted=>{
    assert.equal(signals.complete(x.id,'scope','native-turn'),false);
    accepted('native-turn');assert.equal(signals.status(x.id)?.turnId,'native-turn');
    assert.equal(signals.pending(x.id),undefined);
    assert.equal(signals.inFlight(x.id),true);
    assert.equal(signals.restartCandidate(x.id,'scope'),undefined);
    accepted('later-turn');
    throw Error('提交后的额外确认失败');
  });
  assert.equal(signals.inFlight(x.id),false);
  assert.deepEqual(signals.status(x.id),{scope:'scope',anchor:'anchor',attempts:1,at:1000,turnId:'native-turn',completed:true});
  assert.deepEqual(store.events().filter(event=>String(event.type).startsWith('wake.')).map(event=>event.type),['wake.completed']);
});

for(const room of [false,true])test('完成原生唤醒后仍然保留未读锚点的重试退避及上限：'+room,async t=>{
  const {store,x}=fixture(t),scope='scope',anchor='anchor';
  let now=1000;
  const clock=()=>now,first=new CodexWakeSignals(store,clock);
  const signal=(signals:CodexWakeSignals,submit:(accepted:(turnId:string)=>void)=>Promise<void>)=>
    room?signals.signalRoom(x.id,scope,anchor,submit):signals.signal(x.id,scope,anchor,submit);
  await signal(first,async accepted=>accepted('first'));
  const restored=new CodexWakeSignals(store,clock);
  assert.equal(restored.complete(x.id,'old-scope','first'),false);
  assert.equal(restored.complete(x.id,scope,'different-turn'),false);
  assert.deepEqual(restored.pendingTurnIds(x.id,scope),['first']);
  assert.equal(restored.complete(x.id,scope,'first'),true);
  assert.equal(restored.complete(x.id,scope,'first'),false);
  assert.deepEqual(restored.pendingTurnIds(x.id,scope),[]);
  assert.equal(restored.pending(x.id),undefined);
  let retries=0;
  const submit=async(accepted:(id:string)=>void)=>accepted('retry-'+ ++retries);
  await signal(restored,submit);
  assert.equal(retries,0);
  for(let attempt=0;attempt<3;attempt++){
    now+=CODEX_WAKE_RETRY_MS;
    await signal(restored,submit);
    if(attempt<2)assert.equal(restored.complete(x.id,scope,'retry-'+retries),true);
  }
  assert.equal(retries,2);
  if(room)assert.equal(restored.roomChoice(x.id,scope,[anchor],()=>true).hasBudget,false);
  else assert.equal(restored.status(x.id)?.exhausted,true);
});

test('原生通知只结算当前运行时订阅上成功结束的精确轮次',async t=>{
  const {store,broker,codex,x,c}=fixture(t),endpoint=store.endpoint(x.id)!;
  store.pair(c.id,x.id);
  const scope=codexWakeScope(x,endpoint,store.cooperationFor(x.id)!);
  const key='codexWake:'+x.id,wake={scope,anchor:'anchor',attempts:2,at:1,turnId:'wake-turn'};
  const subscription={},runtime={pid:endpoint.pid,procStart:endpoint.procStart};
  codex.deliveryTurnSubscription=()=>subscription;
  store.setSetting(key,wake);
  const complete=(turnId:string,status:string,lease=subscription,source=runtime,threadId=x.sessionId)=>
    codex.emit('native',{address:endpoint.address,runtime:source,subscription:lease,message:{method:'turn/completed',params:{threadId,turn:{id:turnId,status}}}});
  complete('other-turn','completed');
  complete('wake-turn','interrupted');complete('wake-turn','failed');
  complete('wake-turn','completed',{});
  complete('wake-turn','completed',subscription,{...runtime,procStart:'other-process'});
  complete('wake-turn','completed',subscription,runtime,'other-thread');
  store.saveEndpoint({...endpoint,bindingEpoch:'other-binding'});
  complete('wake-turn','completed');
  assert.deepEqual(store.setting(key),wake);
  store.saveEndpoint(endpoint);
  complete('wake-turn','completed');
  assert.deepEqual(store.setting(key),{...wake,completed:true});
  await broker.pump();
});

test('重启预检从旧持久预约补证，可跨过之后多轮历史并保留无证的请求',async t=>{
  const {store,broker,x,c}=fixture(t);
  store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  const scope=codexWakeScope(x,store.endpoint(x.id)!,store.cooperationFor(x.id)!);
  const key='codexWake:'+x.id,wake={scope,anchor:'anchor',attempts:2,at:1,turnId:'original-wake'};
  store.setSetting(key,wake);
  const file=path.join(temporary(t),'rollout.jsonl');
  store.setSetting('codexTranscript:'+x.id,{sessionId:x.sessionId,file});
  const line=(type:string,turn_id:string,thread_id=x.sessionId)=>JSON.stringify({
    timestamp:'2026-12-01T08:34:12.000Z',type:'event_msg',payload:{type,turn_id,thread_id},
  })+'\n';
  const target=()=>broker.dispatch('codex.restart.target',{peer_id:x.id});
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:x.sessionId}})+'\n'+line('task_started',wake.turnId)
    +line('task_complete',wake.turnId,'other-thread')+line('turn_aborted',wake.turnId),'utf8');
  await assert.rejects(target,{code:'delivery_unsettled'});
  assert.deepEqual(store.setting(key),wake);
  appendFileSync(file,line('task_started',wake.turnId)+line('task_complete',wake.turnId)
    +Array.from({length:12},(_,i)=>line('task_started','other-'+i)+line('task_complete','other-'+i)).join('')
    +line('task_started','latest')+line('turn_aborted','latest'),'utf8');
  await target();
  assert.deepEqual(store.setting(key),{...wake,completed:true});
});

test('旧唤醒回合在八兆字节尾部之外时，重启预检跨批读取并在完整历史核验后放行',async t=>{
  const {store,broker,x,c}=fixture(t);
  store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  const scope=codexWakeScope(x,store.endpoint(x.id)!,store.cooperationFor(x.id)!);
  const key='codexWake:'+x.id,wake={scope,anchor:'anchor',attempts:2,at:1,turnId:'original-wake'};
  const file=path.join(temporary(t),'rollout.jsonl');
  store.setSetting(key,wake);store.setSetting('codexTranscript:'+x.id,{sessionId:x.sessionId,file});
  const row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:x.sessionId}})+'\n'
    +row({type:'task_started',turn_id:wake.turnId})+row({type:'task_complete',turn_id:wake.turnId})
    +row({type:'token_count',padding:'x'.repeat(1024*1024)}).repeat(9),'utf8');
  const tail=await readCodexTurnEvidence(file,x.sessionId!);
  assert.deepEqual(tail.turns,[]);
  const target=()=>broker.dispatch('codex.restart.target',{peer_id:x.id});
  await assert.rejects(target,{code:'delivery_unsettled'});
  assert.deepEqual(store.setting(key),wake);
  await assert.rejects(target,{code:'delivery_unsettled'});
  assert.deepEqual(store.setting(key),wake);
  await target();
  assert.deepEqual(store.setting(key),{...wake,completed:true});
});

test('指定轮次在大历史的尾部时，首批即可取得完成证据',async t=>{
  const file=path.join(temporary(t),'rollout.jsonl'),sessionId='old-session',target='new-wake';
  const row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n'
    +row({type:'token_count',padding:'x'.repeat(1024*1024)}).repeat(17)
    +row({type:'task_started',turn_id:target})+row({type:'task_complete',turn_id:target}),'utf8');
  const evidence=await catchUpCodexTurnEvidence(file,sessionId,undefined,[target]);
  assert.equal(evidence.caughtUp,true);
  assert.equal(evidence.bytesRead,8*1024*1024);
  assert.deepEqual(evidence.completedTargets,[target]);
});

for(const later of ['overlapping-start','mismatched-completion'] as const)test('后续轮次缺少终态不撤销更早已结束的唤醒：'+later,async t=>{
  const file=path.join(temporary(t),'rollout.jsonl'),sessionId='completed-before-crash',target='settled-wake';
  const row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  const finish=later==='overlapping-start'?{type:'task_started',turn_id:'after-crash'}:{type:'task_complete',turn_id:'unmatched-end'};
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n'
    +row({type:'task_started',turn_id:target})+row({type:'task_complete',turn_id:target})
    +row({type:'task_started',turn_id:'crashed-open'})+row(finish),'utf8');
  const read=()=>catchUpCodexTurnEvidence(file,sessionId,undefined,[target,'crashed-open',finish.turn_id]);
  const evidence=await read();
  assert.equal(evidence.caughtUp,true);
  assert.deepEqual(evidence.completedTargets,[target],'上下文边界不确定只否定涉及的轮次，不能抹掉独立完成事实');
  assert.equal((await read()).bytesRead,0);
  assert.deepEqual((await read()).completedTargets,[target]);
  appendFileSync(file,row({type:'task_started',turn_id:target}),'utf8');
  assert.deepEqual((await read()).completedTargets,[],'目标轮次自身重新开始时，不能继承上下文重置前的完成证明');
});

for(const change of ['rollback','rollback-missing-count','rollback-invalid-time','truncate','corrupt'] as const)test('物理唤醒完成不被上下文回滚撤销，历史截断或损坏仍使证据失效：'+change,async t=>{
  const file=path.join(temporary(t),'rollout.jsonl'),sessionId='old-session',target='old-wake';
  const header=JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n';
  const row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  const large=row({type:'token_count',padding:'x'.repeat(1024*1024)}).repeat(9);
  writeFileSync(file,header+row({type:'task_started',turn_id:target})+row({type:'task_complete',turn_id:target})+large,'utf8');
  const read=()=>catchUpCodexTurnEvidence(file,sessionId,undefined,[target]);
  const tail=await read();
  assert.equal(tail.caughtUp,true);
  assert.deepEqual(tail.completedTargets,[]);
  const partial=await read();
  assert.equal(partial.caughtUp,false);
  assert.equal(partial.bytesRead,8*1024*1024);
  assert.deepEqual(partial.completedTargets,[target]);
  if(change==='rollback')appendFileSync(file,row({type:'thread_rolled_back',num_turns:1}),'utf8');
  else if(change==='rollback-missing-count')appendFileSync(file,row({type:'thread_rolled_back'}),'utf8');
  else if(change==='rollback-invalid-time')appendFileSync(file,JSON.stringify({type:'event_msg',timestamp:'invalid',payload:{type:'thread_rolled_back',num_turns:1}})+'\n','utf8');
  else if(change==='corrupt')appendFileSync(file,'{"broken":\n','utf8');
  else writeFileSync(file,header+row({type:'token_count'}),'utf8');
  const complete=await read();
  assert.equal(complete.caughtUp,true);
  assert.deepEqual(complete.completedTargets,change==='rollback'?[target]:[]);
  assert.deepEqual(complete.turns,[],'上下文来源仍然重置，不能把完成证明当作任务来源');
  assert.equal((await read()).bytesRead,0);
});

test('未取得轮次编号的旧房间预约只因当前可见的待投递通知阻止重启核验',async t=>{
  const {store,broker,x,c}=fixture(t),endpoint=store.endpoint(x.id)!;
  const other=store.register(registration('claude','room-member'));
  const room=store.rooms.create([x.id,c.id,other.id]),member=store.cooperationFor(x.id)!;
  store.updatePeer(x.id,{owner:'nxbridge'});
  const scope=codexWakeScope(x,endpoint,member);
  const key='codexWake:'+x.id,wake={scope,anchor:'anchor',attempts:1,at:1};
  store.setSetting(key,wake);
  const noticeScope=roomNoticeScope(room.id,member.membershipId,x,endpoint.epoch);
  const pending={state:'pending',tier:4,wake:true,message:'待处理通知'} as const;
  broker.deliveryHealth.enqueue(room.id,x.id,{...pending,id:'old-pair',kind:'delivery',scope:noticeScope});
  const target=()=>broker.dispatch('codex.restart.target',{peer_id:x.id});
  await target();
  assert.deepEqual(store.setting(key),wake,'只有原生停机前核验可以结算没有轮次编号的预约');
  broker.deliveryHealth.enqueue(room.id,x.id,{...pending,id:'current-room',kind:'room:question_result',scope:noticeScope});
  await assert.rejects(target,{code:'delivery_unsettled'});
  assert.deepEqual(store.setting(key),wake);
});

test('真实 MCP 工具完成历史能补证；失败工具、其他服务器及正文引用不能冒充回执',()=>{
  const item={type:'mcpToolCall',id:'native-mcp',server:'claude',tool:'receive_messages',status:'completed',result:{content:[{type:'text',text:JSON.stringify({messages:[{message_id:'one',message:'quoted-id'}]})}]}};
  assert.deepEqual(codexContextReceipts(item,'turn'),[{messageId:'one',turnId:'turn',itemId:'native-mcp'}]);
  for(const change of [{server:'other'},{tool:'send_message'},{status:'failed'},{error:{message:'失败'}},{result:{content:[{type:'text',text:'quoted-id'}]}}])assert.deepEqual(codexContextReceipts({...item,...change},'turn'),[]);
});
