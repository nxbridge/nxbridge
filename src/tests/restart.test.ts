import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture,lifecycle } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { manualCodexRestart, restartArguments } from '../hosts/codex/codex-restart.js';
import { assertNoPendingCodexWork,assertCodexWorkIdle } from '../hosts/codex/codex-runtime-work.js';
import { RpcClient } from '../ipc/rpc.js';
import {BridgeError} from '../shared/errors.js';
import {CodexNativeWorkError} from '../shared/codex-native-work.js';
import type {CodexRestartOptions} from '../hosts/codex/adapter.js';
import {codexRuntimeRoute} from '../hosts/codex/codex-lineage.js';
import {modelError} from '../integration/mcp/model-error.js';
import {type Endpoint,type Peer,type DeliveryState} from '../types.js';
import {readMcpCleanup} from '../broker/health/mcp-cleanup.js';
import {processIdentity} from '../process/process.js';
import type {McpCleanupReceipt} from '../process/posix/mcp-groups.js';

test('重启参数只接受 Codex 和可选的原会话 ID，用户窗口仅给出原生步骤',async t=>{
  assert.deepEqual(restartArguments(['codex']),{});
  assert.deepEqual(restartArguments(['codex','--session','same']),{session_id:'same'});
  for(const args of [[],['claude'],['codex','--session'],['codex','--session','--all'],['codex','extra'],['codex','--session','same','extra']])assert.throws(()=>restartArguments(args),{code:'invalid_arguments'});
  const {store,broker,x,codex}=fixture(t);store.updatePeer(x.id,{cwd:"C:\\项目's dir",model:'gpt-6.1-sol',effort:'xhigh'});
  const before=store.peer(x.id),result=await broker.dispatch('codex.restart',{session_id:'x'}) as any;
  assert.equal(result.restarted,false);assert.match(result.text,/\/quit/);assert.match(result.text,/--no-daemon/);assert.match(result.text,/resume 'x'/);
  assert.match(manualCodexRestart(before,'win32'),/项目''s dir/);
  assert.match(manualCodexRestart(before,'linux'),/项目'"'"'s dir/);
  assert.match(result.text,/gpt-6.1-sol/);assert.match(result.text,/xhigh/);
  assert.deepEqual(store.peer(x.id),before);assert.equal(codex.attached.length,0);assert.equal(codex.ensured,0);assert.equal(codex.released.length,0);
});

test('默认只选择当前配对；显式指定也不能选择未知会话或子代理',async t=>{
  const {store,broker,c,x}=fixture(t);
  await assert.rejects(broker.dispatch('codex.restart',{}),{code:'session_missing'});
  store.pair(c.id,x.id);assert.equal((await broker.dispatch('codex.restart',{}) as any).session_id,'x');
  await assert.rejects(broker.dispatch('codex.restart',{session_id:'unknown'}),{code:'session_missing'});
  store.register(registration('codex','child',{kind:'subagent',parentId:'x'}));
  await assert.rejects(broker.dispatch('codex.restart',{session_id:'child'}),{code:'invalid_restart_target'});
});

test('显式会话不能绕过预检固定的成员或配对',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const other=f.store.register(registration('codex','other-session'));
  for(const selector of [{session_id:'x',peer_id:other.id,pair_id:pair.id},{session_id:'x',peer_id:f.x.id,pair_id:'another-pair'}]){
    await assert.rejects(f.broker.dispatch('codex.restart.target',selector),{code:'pair_selector_mismatch'});
    await assert.rejects(f.broker.dispatch('codex.restart',selector),{code:'pair_selector_mismatch'});
  }
  assert.equal(f.codex.ensured,0);assert.equal(f.codex.created.length,0);
});

for(const group of [false,true])test('配对和房间的重启预检均保留真实成员归属：'+group,async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);
  if(group)f.store.rooms.join(pair.id,f.store.placeholder('agy',f.x.cwd).id);
  f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const membership=f.store.cooperationFor(f.x.id)!,selector={peer_id:f.x.id,pair_id:pair.id};
  const target=await f.broker.dispatch('codex.restart.target',selector) as any;
  assert.ok(membership.membershipId);assert.equal(target.membership_id,membership.membershipId);
  for(const method of ['codex.restart.target','codex.restart']){
    await assert.rejects(f.broker.dispatch(method,{...selector,expected_membership_id:'previous-membership'}),{code:'session_changed'});
  }
  assert.equal(f.codex.ensured,0);assert.equal(f.codex.created.length,0);
});

for(const submitted of [false,true])test('停止前拒绝凭证来自停止边界并保存到请求回执：'+submitted,async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  let claimed=0;
  const restart=(f.broker as any).restartCodexInner.bind(f.broker);
  t.mock.method(f.broker as any,'restartCodexInner',(selector:unknown)=>restart(selector,{endpoint:f.store.endpoint(f.x.id),options:{claimStop:()=>{claimed++;}}}));
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:()=>void,options:{claimStop?:()=>void;onStopSubmitted?:()=>void})=>{
    guard();options.claimStop?.();if(submitted)options.onStopSubmitted?.();

    throw Object.assign(new BridgeError('session_busy','原生状态发生变化'),submitted?{}:{restartMaintenanceResumeSubmitted:true});
  };
  const requestId='stop-phase-'+submitted,expected=submitted?undefined:'before_stop';
  const check=(error:any)=>{assert.equal(error.code,'session_busy');assert.equal(error.restartPhase,expected);assert.equal(error.restartMaintenanceResumeSubmitted,submitted?undefined:true);assert.equal(Object.hasOwn(modelError(error),'restartPhase'),false);assert.equal(Object.hasOwn(modelError(error),'restartMaintenanceResumeSubmitted'),false);return true;};
  await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:f.x.id,request_id:requestId}),check);
  assert.equal(claimed,1,'领取额度不能冒充停止已经提交，保存失败仍须留下停止前凭证');
  assert.equal(f.store.restartRequest(requestId)?.error?.restartPhase,expected);
  assert.equal(f.store.restartRequest(requestId)?.error?.restartMaintenanceResumeSubmitted,submitted?undefined:true);
  await assert.rejects(f.broker.dispatch('codex.restart.result',{request_id:requestId}),check);
});

test('自动停止的记账拒绝会在提交标记前返回，不丢掉调用方的同步钩子',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  let requested=0;
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:()=>void,options:{claimStop:()=>void})=>{
    guard();options.claimStop();requested++;
  };
  await assert.rejects((f.broker as any).restartCodex({peer_id:f.x.id},{endpoint:f.store.endpoint(f.x.id),options:{claimStop:()=>{throw new BridgeError('recovery_exhausted','隔离额度拒绝');}}}),{code:'recovery_exhausted',restartPhase:'before_stop'});
  assert.equal(requested,0);
});

test('协调器代次不符的拒绝同样证明尚未提交停止并保留请求回执',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const request_id='changed-broker';
  const check=(error:any)=>{assert.equal(error.code,'broker_changed');assert.equal(error.restartPhase,'before_stop');return true;};
  await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:f.x.id,request_id,broker_pid:process.pid+1,broker_generation:'another'}),check);
  await assert.rejects(f.broker.dispatch('codex.restart.result',{request_id}),check);
  assert.equal(f.codex.ensured,0);assert.equal(f.codex.created.length,0);
});

test('忙碌、审批、挂起问题、共享宿主和未确认消息都阻止自动重启',async t=>{
  const {store,broker,c,x,codex}=fixture(t);const pair=store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  let called=0;(codex as any).restart=async()=>{called++;throw Error('不应启动');};
  for(const state of ['busy','needsHuman','unknown','starting'] as const){store.updatePeer(x.id,{state});await assert.rejects(broker.dispatch('codex.restart',{}),{code:'session_busy'});}
  store.updatePeer(x.id,{state:'ready'});
  broker.questions.create(pair,x,{host:'codex',sessionId:'x',callId:'pending'},{questions:[{header:'选择',id:'q',question:'选择方案？',options:[{label:'甲',description:'甲'},{label:'乙',description:'乙'}]}]});
  await assert.rejects(broker.dispatch('codex.restart.target',{}),{code:'question_pending'});await assert.rejects(broker.dispatch('codex.restart',{}),{code:'question_pending'});broker.questions.cancelPeer(x.id);
  for(const state of ['sending','runtimeQueued','held'] as DeliveryState[]){
    const message=store.accept(pair,c,'保留未确认消息',state);store.claim(message.id);if(state!=='sending')store.transition(message.id,state);
    await assert.rejects(broker.dispatch('codex.restart',{}),{code:'delivery_unsettled'});
    assert.equal(store.message(message.id).state,state);store.transition(message.id,'contextObserved');
  }
  const other=store.register(registration('codex','other'));
  await assert.rejects(broker.dispatch('codex.restart',{}),{code:'shared_runtime'});
  store.deactivate(other.id);assert.equal(called,0);assert.equal(store.currentPair()?.id,pair.id);
});

for(const status of ['notLoaded','active','unknown','rebound'] as const)test('离线托管线程只按当前原生证明决定重启：'+status,async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});
  let inspected=0,stopped=0;
  (f.codex as any).restart=async(peer:Peer,endpoint:Endpoint,guard:()=>void,options:CodexRestartOptions)=>{
    inspected++;guard();
    if(status==='rebound'){
      f.store.deactivate(peer.id,endpoint.epoch);
      f.store.saveEndpoint({...endpoint,epoch:'new-generation',runtimeId:'new-runtime'});guard();
    }
    assertCodexWorkIdle({id:peer.sessionId!,cwd:peer.cwd,status:{type:status==='rebound'?'notLoaded':status},turns:[]},true);
    options.onStopSubmitted?.();stopped++;
    f.store.adopt(peer.id,registration('codex','x',{state:'ready',endpoint:{...endpoint,address:'replacement',epoch:'replacement'}}));
    return{endpoint:'replacement',oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol',reasoningEffort:'xhigh'}};
  };
  if(status==='notLoaded'){
    const result=await f.broker.dispatch('codex.restart',{peer_id:f.x.id}) as any;
    assert.equal(result.restarted,true);assert.equal(result.session_id,'x');assert.equal(stopped,1);
    assert.equal(f.store.currentPair()?.id,pair.id);
  }else{
    await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:f.x.id}),{code:status==='rebound'?'session_changed':'session_busy',restartPhase:'before_stop'});
    assert.equal(stopped,0);
  }
  assert.equal(inspected,1);
});

test('中断后的 paused peer 可交给原生空闲核验，重启保留配对暂停',async t=>{
  const {store,broker,c,x,codex}=fixture(t);const pair=store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge',state:'paused'});
  await broker.dispatch('pause',{});
  (codex as any).restart=async(peer:Peer,endpoint:Endpoint,guard:()=>void)=>{
    guard();assert.equal(peer.state,'paused');
    store.adopt(peer.id,registration('codex','x',{state:'ready',endpoint:{...endpoint,address:'new',epoch:'new'}}));
    return{endpoint:'new',oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol',reasoningEffort:'xhigh'}};
  };
  const result=await broker.dispatch('codex.restart',{}) as any;
  assert.equal(result.restarted,true);assert.equal(store.currentPair()?.id,pair.id);assert.equal(store.currentPair()?.paused,true);
  assert.equal(store.peer(x.id).state,'ready');
});

test('重启隔离目标投递，其他方向照常，新来信仅在恢复后投递一次',async t=>{
  const {store,broker,c,x,codex,claude}=fixture(t);const pair=store.pair(c.id,x.id);
  store.updatePeer(x.id,{owner:'nxbridge',model:'gpt-6.1-sol',effort:'xhigh'});
  let entered!:()=>void,finish!:()=>void;
  const waiting=new Promise<void>(resolve=>entered=resolve),resume=new Promise<void>(resolve=>finish=resolve);
  (codex as any).restart=async(peer:Peer,endpoint:Endpoint,guard:()=>void)=>{
    entered();await resume;guard();
    store.adopt(peer.id,registration('codex','x',{model:peer.model,effort:peer.effort,state:'ready',endpoint:{...endpoint,address:'unix://new',epoch:'new'}}));
    return{endpoint:'new',oldPid:1,pid:2,resumed:{model:peer.model,reasoningEffort:peer.effort}};
  };
  const restarting=broker.dispatch('codex.restart',{});await waiting;
  await assert.rejects(broker.dispatch('codex.restart',{}),{code:'restart_in_progress'});
  await assert.rejects(broker.dispatch('open',{host:'codex'}),{code:'restart_in_progress'});
  const incoming=store.accept(pair,c,'重启期间的新消息','during'),outgoing=store.accept(pair,x,'另一方向仍能投递','other-direction');
  await broker.pump();assert.equal(store.message(incoming.id).state,'accepted');assert.equal(codex.delivered.length,0);assert.equal(claude.delivered[0]?.id,outgoing.id);
  finish();assert.equal((await restarting as any).restarted,true);await broker.pump();
  assert.equal(codex.delivered.length,1);assert.equal(codex.delivered[0]?.id,incoming.id);assert.equal(store.message(incoming.id).attempts,1);
  assert.equal(store.peer(x.id).sessionId,'x');assert.equal(store.peer(x.id).model,'gpt-6.1-sol');assert.equal(store.peer(x.id).effort,'xhigh');
  assert.equal(store.currentPair()?.id,pair.id);assert.equal(store.peer(x.id).owner,'nxbridge');assert.equal(codex.created.length,0);
});

test('自动刷新预检只排斥重复重启，提交围栏后保留新消息，停止前中止会解除围栏',async t=>{
  const {store,broker,c,x,codex}=fixture(t),pair=store.pair(c.id,x.id),coordinator=lifecycle(broker);
  store.updatePeer(x.id,{owner:'nxbridge'});
  broker.pairAnomalies.integration(store.peer(x.id),{hookError:'hooks definition changed',hookTrustIssue:'hooks_restart_required',hookRuntime:codexRuntimeRoute(store.endpoint(x.id)!)});
  let entered!:()=>void,commit!:()=>void,committed!:()=>void,finish!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),preflight=new Promise<void>(resolve=>commit=resolve),held=new Promise<void>(resolve=>committed=resolve),waiting=new Promise<void>(resolve=>finish=resolve);
  const blocker={kind:'child_terminal' as const,threadId:'child',processId:'native-session',commandName:'unshare',verdict:'unverified' as const};
  (codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,_guard:()=>void,options:CodexRestartOptions)=>{
    entered();await preflight;await options.beforeCommit!();committed();await waiting;
    throw new CodexNativeWorkError('session_busy','停止前发现子代理后台终端仍未结束',blocker);
  };
  const request_id='hooks-preflight-fence',operation=broker.dispatch('codex.restart',{peer_id:x.id,request_id,hooks_refresh:true,preserve_pause:true,expected_runtime:codexRuntimeRoute(store.endpoint(x.id)!)});
  const outcome=assert.rejects(operation,{code:'session_busy',restartPhase:'before_stop',nativeWorkBlocker:blocker});
  await started;
  try{
    assert.equal(coordinator.isRestartChecking(x.id),true);assert.equal(coordinator.deliveryActivationHold(x.id),undefined);
    await assert.rejects(broker.dispatch('codex.restart',{peer_id:x.id}),{code:'restart_in_progress'});
    commit();await held;assert.equal(coordinator.deliveryActivationHold(x.id),'restart_in_progress');
    const incoming=store.accept(pair,c,'停止提交前保留的来信','hooks-preflight-incoming');await broker.pump();
    assert.equal(store.message(incoming.id).state,'accepted');assert.equal(codex.delivered.length,0);
    finish();await outcome;assert.equal(coordinator.isRestartChecking(x.id),false);assert.equal(coordinator.deliveryActivationHold(x.id),undefined);
    await broker.pump();assert.equal(codex.delivered.length,1);assert.equal(codex.delivered[0]?.id,incoming.id);assert.equal(store.message(incoming.id).attempts,1);
    await assert.rejects(broker.dispatch('codex.restart.result',{request_id}),{code:'session_busy',nativeWorkBlocker:blocker});
    assert.equal(store.peer(x.id).sessionId,'x');assert.equal(store.peer(x.id).state,'ready');assert.equal(store.pairFor(x.id)?.paused,false);
  }finally{commit();finish();await outcome;}
});

test('停止前重新核验状态，晚到的任务和所有权变化阻止停止进程',async t=>{
  const {store,broker,c,x,codex}=fixture(t);const pair=store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  let stopped=0;
  (codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:()=>void)=>{store.updatePeer(x.id,{state:'busy'});guard();stopped++;};
  await assert.rejects(broker.dispatch('codex.restart',{}),{code:'session_busy'});
  store.updatePeer(x.id,{state:'ready'});
  (codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:()=>void)=>{store.updatePeer(x.id,{owner:'user'});guard();stopped++;};
  await assert.rejects(broker.dispatch('codex.restart',{}),{code:'session_changed'});assert.equal(stopped,0);
  store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const waiting=store.accept(pair,c,'失败后不得自动投递','failed-restart');
  (codex as any).restart=async()=>{throw new BridgeError('restart_incomplete','原 ID 尚未恢复');};
  await assert.rejects(broker.dispatch('codex.restart',{}),{code:'restart_incomplete'});await broker.pump();
  codex.emit('state','x','ready');codex.emit('register',registration('codex','x',{state:'ready'}));
  assert.equal(store.peer(x.id).state,'paused');assert.equal(store.message(waiting.id).state,'accepted');assert.equal(codex.delivered.length,0);assert.equal(codex.created.length,0);
});

for(const failed of [false,true])test('成功或后置失败的 MCP 遗留回执同时保存在请求和被动健康记录中：'+failed,async t=>{
  const f=fixture(t),identity=await processIdentity(process.pid);f.store.pair(f.c.id,f.x.id);f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const receipt:McpCleanupReceipt={root:{pid:identity.pid,procStart:identity.startedAt},group:identity.pid,session:identity.pid,signals:[],outcome:'survivors',survivors:[{pid:identity.pid,procStart:identity.startedAt}]};
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,_guard:()=>void,options:{onStopSubmitted?:()=>void})=>{
    options.onStopSubmitted?.();
    if(failed)throw Object.assign(new BridgeError('restart_incomplete','替代线程已经恢复，后置登记失败'),{mcpCleanup:[receipt]});
    return{endpoint:'new',oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol'},mcpCleanup:[receipt]};
  };
  const requestId='cleanup-'+failed,operation=f.broker.dispatch('codex.restart',{peer_id:f.x.id,request_id:requestId});
  if(failed){
    await assert.rejects(operation,{code:'restart_incomplete'});
    assert.deepEqual((f.store.restartRequest(requestId)?.error as {mcp_cleanup?:McpCleanupReceipt[]}).mcp_cleanup,[receipt]);
  }else assert.deepEqual((await operation as {mcp_cleanup:McpCleanupReceipt[]}).mcp_cleanup,[receipt]);
  assert.deepEqual(readMcpCleanup(f.store,f.store.peer(f.x.id))?.survivors,receipt.survivors);
});

test('原生核验通知读取坏记录只记阶段故障，不把已完成的重启改成失败',async t=>{
  const f=fixture(t),key='hosting:'+f.x.id,db=(f.store as unknown as {db:import('node:sqlite').DatabaseSync}).db;
  f.store.pair(f.c.id,f.x.id);f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:()=>void,options:{onStopSubmitted?:()=>void})=>{
    guard();options.onStopSubmitted?.();f.store.setSetting(key,{});db.prepare('UPDATE settings SET value=? WHERE key=?').run('{损坏的设置',key);
    try{f.codex.emit('sessionVerified',{memberId:f.x.id,sessionId:f.x.sessionId,runtimeId:'已核验的新代次'});}finally{f.store.setSetting(key,null);}
    return{endpoint:'new',oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol'}};
  };
  const result=await f.broker.dispatch('codex.restart',{peer_id:f.x.id,request_id:'verified-notice-fault'}) as {restarted:boolean};
  assert.equal(result.restarted,true);assert.equal(f.store.restartRequest('verified-notice-fault')?.type,'codex.restart.result');
  assert.ok(f.store.faults.status().some(fault=>fault.stage==='codex_hooks_verified:'+f.x.id));
});

test('原生队列和后台终端单独阻止停止；核验只读，不清队列或终止任务',async()=>{
  const calls:string[]=[];let queue:unknown=[],terminals:unknown=[],nextCursor:string|undefined;
  const rpc=new RpcClient(message=>{calls.push(message.method!);queueMicrotask(()=>rpc.receive({id:message.id,result:{data:message.method==='thread/queue/list'?queue:terminals,nextCursor}}));},()=>{});
  try{
    queue=[{id:'queued'}];await assert.rejects(assertNoPendingCodexWork(rpc,'x'),{code:'delivery_unsettled'});
    queue=[];terminals=[{processId:'running'}];await assert.rejects(assertNoPendingCodexWork(rpc,'x'),{code:'session_busy'});
    terminals=[];await assertNoPendingCodexWork(rpc,'x');
    queue=undefined;await assert.rejects(assertNoPendingCodexWork(rpc,'x'),{code:'native_work_unverified'});
    queue=[];terminals={};await assert.rejects(assertNoPendingCodexWork(rpc,'x'),{code:'native_work_unverified'});
    terminals=[];nextCursor='later';await assert.rejects(assertNoPendingCodexWork(rpc,'x'),{code:'native_work_unverified'});
    assert.ok(calls.every(method=>method==='thread/queue/list'||method==='thread/backgroundTerminals/list'));
  }finally{rpc.close();}
});

test('按请求查询重启完成与失败，后续请求不会覆盖前一次结果',async t=>{
  const {store,broker,c,x,codex}=fixture(t);store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  await assert.rejects(broker.dispatch('codex.restart',{request_id:'changed-broker',broker_pid:process.pid,broker_generation:'另一个代次'}),{code:'broker_changed'});
  (codex as any).restart=async()=>{throw new BridgeError('history_not_persisted','历史未落盘，未停止宿主');};
  await assert.rejects(broker.dispatch('codex.restart',{request_id:'failed-request'}),{code:'history_not_persisted'});
  (codex as any).restart=async()=>({endpoint:'new',oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol',reasoningEffort:'xhigh'}});
  const completed=await broker.dispatch('codex.restart',{request_id:'completed-request'});
  await assert.rejects(broker.dispatch('codex.restart.result',{request_id:'failed-request'}),{code:'history_not_persisted',uncertain:false});
  assert.deepEqual(await broker.dispatch('codex.restart.result',{request_id:'completed-request'}),completed);
  await assert.rejects(broker.dispatch('codex.restart.result',{request_id:'unknown-request'}),{code:'restart_result_missing'});
});

test('仅存活操作报告执行中，重复请求不会再次启动或覆盖原回执',async t=>{
  const {store,broker,c,x,codex}=fixture(t);store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  let entered!:()=>void,finish!:()=>void,attempts=0;
  const started=new Promise<void>(resolve=>{entered=resolve;}),waiting=new Promise<void>(resolve=>{finish=resolve;});
  (codex as any).restart=async()=>{
    attempts++;entered();await waiting;
    return{endpoint:'new',oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol'}};
  };
  const request_id='pending-restart',work=broker.dispatch('codex.restart',{request_id});
  await started;
  try{
    assert.deepEqual(await broker.dispatch('codex.restart.result',{request_id}),{request_id,state:'pending'});
    await assert.rejects(broker.dispatch('codex.restart',{request_id}),{code:'restart_request_exists'});
  }finally{finish();}
  assert.deepEqual(await work,await broker.dispatch('codex.restart.result',{request_id}));
  await assert.rejects(broker.dispatch('codex.restart',{request_id}),{code:'restart_request_exists'});
  assert.equal(attempts,1);
  store.event('codex.restart.requested',{requestId:'previous-broker-request',brokerPid:99});
  await assert.rejects(broker.dispatch('codex.restart.result',{request_id:'previous-broker-request'}),{code:'restart_result_unknown',uncertain:true});
  const timings=store.events().filter(event=>event.type==='codex.restart.timing').map(event=>event.data as any);
  const timing=timings.find(value=>value.requestId===request_id);
  assert.equal(timings.filter(value=>value.requestId===request_id).length,1);
  assert.equal(timing.target.peerId,x.id);assert.equal(timing.replacement.pid,2);assert.equal(timing.outcome,'complete');
  for(const phase of ['request_admission','target','refresh_children','wait_pump','wait_preparation','reconcile','guard','broker_post_ack','request_result'])
    assert.ok(timing.stages[phase].count>0,phase);
  assert.ok(timing.threadCpuMs.user>=0);assert.ok(timing.eventLoop.utilization>=0);
});

test('完成回执写入失败保留未知结果，不为已执行的重启写入失败回执',async t=>{
  const {store,broker,c,x,codex}=fixture(t);store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  let attempts=0,resultWrites=0;
  (codex as any).restart=async()=>{attempts++;return{endpoint:'new',oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol'}};};
  const event=store.event.bind(store);
  t.mock.method(store,'event',(type:string,data:unknown,ids?:readonly string[])=>{
    if(type==='codex.restart.result'){resultWrites++;throw Error('隔离的回执写入失败');}
    event(type,data,ids);
  });
  const request_id='missing-receipt';
  await assert.rejects(broker.dispatch('codex.restart',{request_id}),{code:'restart_result_unknown',uncertain:true});
  await assert.rejects(broker.dispatch('codex.restart.result',{request_id}),{code:'restart_result_unknown',uncertain:true});
  await assert.rejects(broker.dispatch('codex.restart',{request_id}),{code:'restart_request_exists'});
  assert.equal(attempts,1);assert.equal(resultWrites,1);
});

test('已卸载线程的终端表明确不存在时只读复核，重载、排队和其他失败仍阻止停止',async()=>{
  let status='notLoaded',loaded:string[]=[],queue:any[]=[],failure='thread not found: x';
  const methods:string[]=[];
  const rpc=new RpcClient(message=>{methods.push(message.method!);queueMicrotask(()=>{
    if(message.method==='thread/backgroundTerminals/list')rpc.receive({id:message.id,error:{code:-32600,message:failure}});
    else rpc.receive({id:message.id,result:message.method==='thread/read'?{thread:{id:'x',status:{type:status}}}:{data:message.method==='thread/loaded/list'?loaded:queue}});
  });},()=>{});
  try{
    await assert.rejects(assertNoPendingCodexWork(rpc,'x'),{message:failure});
    await assertNoPendingCodexWork(rpc,'x',{allowUnloaded:true});
    status='idle';await assert.rejects(assertNoPendingCodexWork(rpc,'x',{allowUnloaded:true}),{code:'session_busy'});
    status='notLoaded';loaded=['x'];await assert.rejects(assertNoPendingCodexWork(rpc,'x',{allowUnloaded:true}),{code:'session_busy'});
    loaded=[];queue=[{id:'pending'}];await assert.rejects(assertNoPendingCodexWork(rpc,'x',{allowUnloaded:true}),{code:'delivery_unsettled'});
    queue=[];for(const message of ['thread not found: other','连接已断开','permission denied']){failure=message;await assert.rejects(assertNoPendingCodexWork(rpc,'x',{allowUnloaded:true}),{message});}
    assert.ok(methods.every(method=>['thread/read','thread/loaded/list','thread/queue/list','thread/backgroundTerminals/list'].includes(method)));
  }finally{rpc.close();}
});
