import test from 'node:test';
import assert from 'node:assert/strict';
import { reloadAction, reloadOutcome, recordReloadAttempt, modStaleNotice, MOD_RELOAD_STABLE_MS, MOD_RELOAD_ATTEMPT_MS, MOD_STALE_NOTICE_MS, MOD_RELOAD_SETTLE_MS, type ReloadUpdate } from '../integration/mod/mod-reload.js';
import { MOD_REVISION } from '../mod-revision.js';
import { VERSION } from '../version.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {saveNativeOwnership} from '../process/owned-native.js';
import {processIdentity} from '../process/process.js';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {Broker} from '../broker/coordinator.js';
import type {ClaudeAdapter} from '../hosts/claude/adapter.js';
import type {Endpoint,Peer} from '../types.js';

const memory=()=>{const values=new Map<string,unknown>();return{setting:<T>(key:string)=>values.get(key) as T|undefined,setSetting:(key:string,value:unknown)=>{values.set(key,value);}};};
const REV='a'.repeat(16),NEXT='b'.repeat(16);
const evidence=(since:number)=>({scope:'窗口代次',since});

function backgroundFixture(t:Parameters<typeof fixture>[0],mode:'room'|'pair'='pair'){
  const f=fixture(t),{store,broker,c,x}=f;
  const peer=store.updatePeer(c.id,{owner:'nxbridge'});
  const group=mode==='room'?(broker.enableRooms(),store.rooms.create([c.id,x.id,store.register(registration('agy','第三成员')).id])):store.pair(c.id,x.id);
  const adapter=f.claude as unknown as ClaudeAdapter;
  const idle=(original:Endpoint)=>({...original,questionSupport:true,modVersion:VERSION,modRevision:REV,
    nativePermission:{mode:'unknown',permission:'bypass' as const,observedAt:Date.now()},nativeDecision:{bash:'allow' as const,observedAt:Date.now()},
    nativeInbound:{policy:'default' as const,observedAt:Date.now()},
    nativeHealth:{turnId:'complete',state:'ready' as const,lastEventAt:Date.now(),lastProgressAt:Date.now(),tools:[]},
    nativeBackground:{tasks:0,crons:0,observedAt:Date.now()}});
  const saved=idle(store.endpoint(c.id)!);store.saveEndpoint(saved);
  const bind=(ep:Endpoint)=>saveNativeOwnership({version:1,id:randomUUID(),home:broker.home,peerId:peer.id,configHome:broker.home,
    phase:'bound',createdAt:Date.now(),sessionId:peer.sessionId!,handle:'自有测试后台',native:{pid:ep.pid!,startedAt:ep.procStart!},
    executable:'原 Claude',profileId:'原启动配置'});
  bind(saved);
  const profile={model:'已核验模型',effort:'high'} as const;
  const starts:{peer:Peer;affinity:Parameters<ClaudeAdapter['wake']>[4]}[]=[],stops:Peer[]=[];
  adapter.preflightRestart=async()=>profile;
  adapter.assertIdleWorkload=async()=>{};
  adapter.release=async(target,beforeStop)=>{const commit=await beforeStop?.({status:'idle',pid:saved.pid});commit?.();stops.push(target);};
  adapter.wake=async(target,_endpoint,_signal,claim,affinity)=>{await claim?.();starts.push({peer:target,affinity});};
  let publishedRevision=REV;
  adapter.discover=async sessionId=>registration('claude',sessionId,{state:'ready',endpoint:{
    ...saved,configHome:broker.home,epoch:'替代连接',procStart:'替代原生代次',modVersion:VERSION,modRevision:publishedRevision,
    bindingEpoch:undefined,questionSupport:true}});
  const actor=(target:Peer,callId:string)=>{
    const bound=store.bindings.current(target.id);
    return{host:target.host,sessionId:target.sessionId!,memberId:target.id,callId,...(bound?{binding:{key:bound.key,epoch:bound.epoch}}:{})};
  };
  const beat=(current=broker)=>current.pairAnomalies.integration(store.peer(peer.id),{mod:true,modVersion:VERSION,modRevision:REV});
  const giveOutcome=async(outcome:'unavailable'|'unknown'|'reserved'|'legacy')=>{
    beat();
    t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
    const original=store.endpoint(peer.id)!,binding=store.bindings.current(peer.id)!;
    const status=await (broker as any).modRead(actor(peer,'status'),'status',{
      sessionId:peer.sessionId,native:{pid:original.pid,procStart:original.procStart},revision:REV},original.epoch);
    const report=(update?:object)=>broker.dispatch('mod.reload.attempt',{actor:actor(peer,'outcome'),attempt_id:status.integrationAction.attemptId,
      target_revision:MOD_REVISION,...(update?{update}:{})});
    if(outcome==='legacy'){await report();return;}
    for(let i=0;i<(outcome==='unknown'?3:1);i++){
      const completed_at=Date.now()+i;
      await report({kind:'reserve',completed_at});
      if(outcome!=='reserved')await report({kind:outcome,completed_at});
    }
    assert.equal(store.bindings.current(peer.id)?.epoch,binding.epoch);
  };
  const pump=async(current=broker)=>{await current.pump();await lifecycle(current).recoveryWork(peer.id);};
  const state=(current=broker)=>lifecycle(current).modRefreshStatus(store.peer(peer.id));
  const publishCurrent=()=>{
    publishedRevision=MOD_REVISION;
    store.saveEndpoint({...store.endpoint(peer.id)!,modRevision:MOD_REVISION,modVersion:VERSION});
    bind(store.endpoint(peer.id)!);
  };
  return{...f,peer,group,adapter,bind,idle,starts,stops,actor,beat,giveOutcome,pump,state,publishCurrent,profile};
}

test('三成员房间通过正常消息泵等待忙碌、子代理、定时任务、问题和未结算投递，然后按原配置恢复后台 Claude',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),{store,peer,broker,group}=f;
  const endpoint=store.endpoint(peer.id)!;
  store.updatePeer(peer.id,{state:'busy'});
  await f.giveOutcome('unavailable');
  await f.pump();assert.equal(f.state()?.hold_code,'session_busy');assert.equal(f.stops.length,0);
  store.updatePeer(peer.id,{state:'ready'});
  store.saveEndpoint({...f.idle(endpoint),nativeBackground:{tasks:0,crons:1,observedAt:Date.now()}});
  await f.pump();assert.equal(f.state()?.hold_code,'claude_inbox_scheduled_work');assert.equal(f.stops.length,0);
  store.saveEndpoint(f.idle(endpoint));
  const child=store.register(registration('claude','后台子代理',{kind:'subagent',parentId:peer.sessionId!,state:'busy'}));
  await f.pump();assert.equal(f.state()?.hold_code,'runtime_workload_active');assert.equal(f.stops.length,0);
  store.updatePeer(child.id,{state:'ready'});
  const {request_id}=await broker.dispatch('question.create',{actor:f.actor(f.x,'提问'),to:peer.id,
    questions:[{id:'format',header:'格式',question:'请确认格式？'}]}) as {request_id:string};
  await f.pump();assert.ok(f.state()?.hold_code);assert.equal(f.stops.length,0);
  const question=store.question(request_id);
  store.saveQuestion({...question,status:'cancelled'});
  const queued=store.rooms.deliveryFor(question.messageId,peer.id)!;
  if(queued.state==='accepted')assert.ok(store.rooms.claim(queued,'原提交'));
  store.rooms.transition(queued,'unknown',{evidence:'原生回执未结算'});
  await f.pump();assert.equal(f.state()?.hold_code,'claude_inbox_delivery_unsettled');assert.equal(f.stops.length,0);
  store.rooms.transition(queued,'contextObserved',{evidence:'原生回执已核验'});
  await f.pump();
  assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
  assert.equal(f.starts[0]?.peer.sessionId,peer.sessionId);
  assert.deepEqual(f.starts[0]?.affinity,{configHome:broker.home,executable:'原 Claude',profileId:'原启动配置',modelProfile:f.profile});
  assert.equal(store.cooperationFor(peer.id)?.id,group.id);
  assert.equal(f.state()?.state,'verifying','同会话重新登记以后，只有当前 Mod 到达才能算更新完成');
  const room=await broker.dispatch('room.status',{actor:f.actor(f.x,'查看进度')}) as {lines:string[]};
  assert.match(room.lines.join('\n'),/restarted; verifying the updated plugin loaded/);
  assert.equal(broker.managedRecovery.get(peer.id),undefined);
  f.publishCurrent();await f.pump();
  assert.equal(f.state()?.state,'ready');assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
});

test('仅终态结果允许更新自有后台，用户窗口、旧版报告和在途命令均保持原进程',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  for(const outcome of ['legacy','reserved','unavailable','unknown'] as const){
    const f=backgroundFixture(t);
    if(outcome==='unavailable')f.store.updatePeer(f.peer.id,{owner:'user'});
    await f.giveOutcome(outcome);await f.pump();
    assert.equal(f.stops.length,outcome==='unknown'?1:0,outcome);
  }
});

test('原生代次在最后停止边界改变时不提交停止',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),endpoint=f.store.endpoint(f.peer.id)!;
  f.adapter.release=async(target,beforeStop)=>{
    const commit=await beforeStop?.({status:'idle',pid:endpoint.pid});
    f.store.saveEndpoint({...endpoint,procStart:'后继进程'});
    commit?.();f.stops.push(target);
  };
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.stops.length,0);assert.equal(f.starts.length,0);
  assert.equal(f.store.endpoint(f.peer.id)?.procStart,'后继进程');
});

test('停止回执丢失后跨协调器核对物理代次，未确认退出时显示真实原因且不重复提交',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),endpoint=f.store.endpoint(f.peer.id)!,identity=await processIdentity(process.pid);
  f.store.saveEndpoint({...endpoint,procStart:identity.startedAt});
  const binding=f.store.bindings.current(f.peer.id)!;
  f.store.bindings.save({...binding,procStart:identity.startedAt});
  f.bind(f.store.endpoint(f.peer.id)!);
  f.adapter.release=async(target,beforeStop)=>{
    const commit=await beforeStop?.({status:'idle',pid:identity.pid});commit?.();f.stops.push(target);
    throw new DeliveryError('timeout','原生停止回执丢失',true);
  };
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.state()?.state,'stopping');assert.equal(f.starts.length,0);
  await f.broker.stop(false,null);
  const restarted=new Broker(f.store,f.broker.config,f.broker.adapters,f.broker.home);
  try{
    await f.pump(restarted);
    assert.equal(f.state(restarted)?.state,'stopping');assert.equal(f.stops.length,1);
    assert.equal(f.starts.length,0,'同代原生进程仍存活，不能再次停止或启动副本');
    t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);
    await f.pump(restarted);
    const status=f.state(restarted);
    assert.equal(status?.state,'failed');assert.match(status?.reason??'',/原生停止回执丢失/);
    assert.match(status?.user_step??'',/nxbridge doctor/);
    await f.pump(restarted);assert.equal(f.stops.length,1);assert.equal(f.starts.length,0);
  }finally{await restarted.stop(false,null);}
});

test('启动提交后回执丢失只等待同会话的新 Mod，超时后状态显示失败，不重复启动',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),wake=f.adapter.wake.bind(f.adapter);
  f.adapter.wake=async(...args)=>{await wake(...args);throw new BridgeError('resume_identity_mismatch','原生恢复仍无回执');};
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.state()?.state,'launching');assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);
  await f.pump();await f.pump();
  assert.equal(f.state()?.state,'failed');assert.match(f.state()?.reason??'',/原生恢复仍无回执/);assert.equal(f.starts.length,1);
});

test('停止超时后原代次迟到退出时，继续一次原会话恢复，不再提交停止',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const processFixture=spawn(process.execPath,['-e','process.stdin.resume()'],{windowsHide:true,stdio:['pipe','ignore','ignore']});
  const exited=once(processFixture,'exit');t.after(async()=>{processFixture.stdin.end();await exited;});
  await once(processFixture,'spawn');
  const identity=await processIdentity(processFixture.pid!);
  const f=backgroundFixture(t),old=f.store.endpoint(f.peer.id)!,endpoint={...old,pid:identity.pid,procStart:identity.startedAt};
  f.store.saveEndpoint(endpoint);
  const binding=f.store.bindings.current(f.peer.id)!;
  f.store.bindings.save({...binding,pid:identity.pid,procStart:identity.startedAt});
  f.bind(endpoint);
  f.adapter.release=async(target,beforeStop)=>{
    const commit=await beforeStop?.({status:'idle',pid:identity.pid});commit?.();f.stops.push(target);
    throw new DeliveryError('timeout','停止回执已丢失',true);
  };
  await f.giveOutcome('unavailable');await f.pump();
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  assert.equal(f.state()?.hold_code,'claude_mod_stop_unconfirmed');assert.equal(f.starts.length,0);
  processFixture.stdin.end();await exited;
  await f.pump();assert.equal(f.state()?.state,'verifying');
  f.publishCurrent();await f.pump();
  assert.equal(f.state()?.state,'ready');assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
});

test('启动回执保留确切 handle 时只读认领，确切失败记录立即结算',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  for(const result of ['handle','late_handle','failed'] as const){
    const f=backgroundFixture(t),launchId=randomUUID(),discover=f.adapter.discover.bind(f.adapter);
    const proof={version:1 as const,id:launchId,home:f.broker.home,peerId:f.peer.id,configHome:f.broker.home,sessionId:f.peer.sessionId!,
      phase:'intent' as const,createdAt:Date.now()};
    f.adapter.wake=async(peer,_endpoint,_signal,claim,affinity)=>{
      saveNativeOwnership(proof);await claim?.();f.starts.push({peer,affinity});
      if(result==='handle')saveNativeOwnership({...proof,handle:'可认领的精确回执'});
      else if(result==='failed')saveNativeOwnership({...proof,phase:'failed',failure:'原生明确拒绝重新启动'});
      throw new BridgeError('native_launch_interrupted',result==='failed'?'原生明确拒绝重新启动':'等待同会话接续超时');
    };
    let lookups=0;
    f.adapter.discover=async(sessionId,peerId,exactLaunchId)=>{
      lookups++;assert.equal(exactLaunchId,launchId);assert.equal(sessionId,f.peer.sessionId);assert.equal(peerId,f.peer.id);
      const input=(await discover(sessionId))!;
      saveNativeOwnership({...proof,phase:'bound',handle:'可认领的精确回执',
        native:{pid:input.endpoint.pid!,startedAt:input.endpoint.procStart!}});
      return input;
    };
    await f.giveOutcome('unavailable');await f.pump();assert.equal(f.state()?.state,'launching');
    if(result==='late_handle'){
      t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
      assert.equal(lookups,0);assert.equal(f.state()?.state,'failed');
      saveNativeOwnership({...proof,handle:'可认领的精确回执'});
    }
    await f.pump();
    if(result!=='failed'){
      assert.equal(lookups,1);assert.equal(f.state()?.state,result==='handle'?'verifying':'failed');
      const registered=f.store.endpoint(f.peer.id)!;
      f.store.saveEndpoint({...registered,modRevision:MOD_REVISION});
      await f.pump();assert.equal(f.state()?.state,'ready');
    }else{
      assert.equal(lookups,0);assert.equal(f.state()?.state,'failed');assert.match(f.state()?.reason??'',/原生明确拒绝重新启动/);
    }
    assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
  }
});

test('新 Mod 已登记但实际权限改变时暂停投递，核验原权限后才结算更新',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),old=f.store.endpoint(f.peer.id)!;
  const expected={mode:'default',permission:'prompting' as const,observedAt:Date.now()};
  f.store.saveEndpoint({...old,nativePermission:expected});
  await f.giveOutcome('unavailable');await f.pump();f.publishCurrent();
  const replacement=f.store.endpoint(f.peer.id)!;
  f.store.saveEndpoint({...replacement,nativePermission:{...expected,mode:'bypassPermissions',permission:'bypass'}});
  await f.pump();
  assert.equal(f.state()?.hold_code,'claude_mod_permission_changed');
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),'permission_restore_unverified');
  f.store.saveEndpoint({...replacement,nativePermission:expected});
  await f.pump();assert.equal(f.state()?.state,'ready');
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined);
  assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
});

test('原后台权限不明时保留进程，新连接的入站证据缺失时超时也不放行',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),old=f.store.endpoint(f.peer.id)!;
  f.store.saveEndpoint({...old,nativePermission:undefined,nativeDecision:undefined});
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.state()?.hold_code,'claude_mod_permission_unverified');
  assert.equal(f.stops.length,0);assert.equal(f.starts.length,0);
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined,'尚未停止的原后台继续可用');
  f.store.saveEndpoint(old);
  await f.pump();f.publishCurrent();
  const current=f.store.endpoint(f.peer.id)!;
  f.store.saveEndpoint({...current,nativeInbound:undefined});
  await f.pump();assert.equal(f.state()?.state,'verifying');
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  assert.equal(f.state()?.state,'failed');assert.match(f.state()?.reason??'',/正在核对原会话的权限和入站策略/);
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),'permission_restore_unverified');
  f.store.saveEndpoint(current);await f.pump();
  assert.equal(f.state()?.state,'ready');assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
});

test('同一权限模式下 Bash 规则或入站审批期限不同也不放行',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  for(const changed of ['bash','expiry'] as const){
    const f=backgroundFixture(t),old=f.store.endpoint(f.peer.id)!;
    f.store.saveEndpoint({...old,nativePermission:{mode:'bypassPermissions',permission:'bypass',observedAt:Date.now()}});
    await f.giveOutcome('unavailable');await f.pump();f.publishCurrent();
    const current=f.store.endpoint(f.peer.id)!;
    f.store.saveEndpoint(changed==='bash'?{...current,nativePermission:{mode:'bypassPermissions',permission:'bypass',observedAt:Date.now()},
      nativeDecision:{bash:'allow',rule:'改变后的 Bash 规则',observedAt:Date.now()}}:
      {...current,nativeInbound:{policy:'default',dialogExpiry:'10m',observedAt:Date.now()}});
    await f.pump();
    assert.equal(f.state()?.hold_code,'claude_mod_permission_changed',changed);
    assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),'permission_restore_unverified');
  }
});

function refreshBarrier(){
  let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});return{wait,release};
}

test('房间先打开 Claude 时持有围栏到原生 handle 和接管租约都确认',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),lookup=refreshBarrier(),finish=refreshBarrier();
  f.adapter.handle=async()=>{lookup.release();await finish.wait;return'原后台 handle';};
  await f.giveOutcome('unavailable');
  const opening=f.broker.dispatch('open',{host:'claude',peer_id:f.peer.id}) as Promise<{handle:string;leaseId:string}>;
  try{
    await lookup.wait;await f.pump();
    assert.equal(f.stops.length,0);assert.equal(f.starts.length,0);
  }finally{finish.release();}
  const result=await opening;assert.ok(result.leaseId);assert.equal(result.handle,'原后台 handle');
});

test('后台更新先持有围栏时，房间打开请求等待更新结算后自动接管',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),stopping=refreshBarrier(),finish=refreshBarrier();
  const release=f.adapter.release.bind(f.adapter);
  f.adapter.release=async(...args)=>{await release(...args);stopping.release();await finish.wait;};
  let queries=0;
  f.adapter.handle=async()=>{queries++;return'新后台 handle';};
  await f.giveOutcome('unavailable');
  const refreshing=f.pump();
  await stopping.wait;
  const opening=f.broker.dispatch('open',{host:'claude',peer_id:f.peer.id}) as Promise<{handle:string;leaseId:string}>;
  void opening.catch(()=>{});
  try{assert.equal(queries,0);assert.equal(f.state()?.state,'stopping');}finally{finish.release();}
  await refreshing;assert.equal(f.state()?.state,'verifying');assert.equal(queries,0);
  f.publishCurrent();await f.pump();
  const result=await opening;assert.ok(result.leaseId);assert.equal(result.handle,'新后台 handle');
  assert.equal(queries,1);assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
});

test('插件自动重新加载：新版稳定后才下发，同一目标版本只下发到报告尝试为止，新版本重新开始',()=>{
  const store=memory(),since=1_000_000;
  assert.equal(reloadAction(store,'c',evidence(since),REV,since+MOD_RELOAD_STABLE_MS-1),undefined,'刚发布的版本先等稳定');
  assert.equal(reloadAction(store,'c',undefined,REV,since+MOD_RELOAD_STABLE_MS),undefined,'没有过期不下发');
  const action=reloadAction(store,'c',evidence(since),REV,since+MOD_RELOAD_STABLE_MS)!;assert.equal(action.kind,'reload_plugins');assert.equal(action.targetRevision,REV);
  assert.equal(reloadAction(store,'c',evidence(since),REV,since+MOD_RELOAD_STABLE_MS+15000)?.attemptId,action.attemptId,'报告前沿用同一编号');
  assert.throws(()=>recordReloadAttempt(store,'c','00000000-0000-4000-8000-000000000000',REV,evidence(since)),{code:'reload_attempt_stale'});
  assert.throws(()=>recordReloadAttempt(store,'c',action.attemptId,NEXT,evidence(since)),{code:'reload_attempt_stale'});
  assert.deepEqual(recordReloadAttempt(store,'c',action.attemptId,REV,evidence(since)),{recorded:true});
  assert.equal(reloadAction(store,'c',evidence(since),REV,since+MOD_RELOAD_STABLE_MS+30000),undefined,'试过就不再下发，避免反复重载');
  const next=reloadAction(store,'c',evidence(since+100000),NEXT,since+100000+MOD_RELOAD_STABLE_MS)!;assert.notEqual(next.attemptId,action.attemptId);assert.equal(next.targetRevision,NEXT);
});

test('插件重载领取结果丢失时保留更新，新边界可继续；旧回报不会盖过新边界',()=>{
  const store=memory(),since=1_000_000,now=since+MOD_RELOAD_STABLE_MS;
  const get=()=>reloadAction(store,'c',evidence(since),REV,now);
  const {attemptId}=get()!;
  const report=(update:ReloadUpdate)=>recordReloadAttempt(store,'c',attemptId,REV,evidence(since),now,update);
  report({kind:'waiting'});
  assert.equal(modStaleNotice(store,{id:'c',state:'ready'},since,REV,now+MOD_RELOAD_ATTEMPT_MS),undefined);
  report({kind:'reserve',completed_at:now});
  assert.equal(reloadOutcome(store,'c',REV)?.kind,'unknown');
  assert.equal(get()?.completedAfter,now);
  assert.throws(()=>report({kind:'reserve',completed_at:now}),{code:'reload_attempt_stale'});
  report({kind:'reserve',completed_at:now+1});
  assert.throws(()=>report({kind:'executed',completed_at:now}),{code:'reload_attempt_stale'});
  report({kind:'deferred',completed_at:now+1});report({kind:'deferred',completed_at:now+1});
  assert.equal(reloadOutcome(store,'c',REV),undefined);
  assert.equal(get()?.completedAfter,now+1);
  report({kind:'reserve',completed_at:now+2});report({kind:'unknown',completed_at:now+2});
  report({kind:'reserve',completed_at:now+3});report({kind:'unknown',completed_at:now+3});
  assert.equal(get(),undefined,'只有未确认的预约和结果消耗上限，旧边界的拒绝不消耗');
  assert.equal(reloadOutcome(store,'c',REV)?.kind,'unconfirmed_limit');
  assert.notEqual(reloadAction(store,'c',{scope:'新窗口代次',since},REV,now)?.attemptId,attemptId);
  assert.equal(reloadOutcome(store,'c',REV),undefined,'新窗口能正常重载同一版');
});

test('插件过期提醒模型：旧插件下发后不报告尝试就叫醒一次（第 4 档）；新插件试过后在途不提醒，空闲后仍过期才第 3 档',()=>{
  const store=memory(),since=1_000_000;

  assert.equal(modStaleNotice(store,{id:'c',state:'ready'},since,REV,since+MOD_STALE_NOTICE_MS-1),undefined);
  assert.deepEqual(modStaleNotice(store,{id:'c',state:'ready'},since,REV,since+MOD_STALE_NOTICE_MS),{tier:4});

  const offered=since+MOD_RELOAD_STABLE_MS,action=reloadAction(store,'c',evidence(since),REV,offered)!;
  assert.equal(modStaleNotice(store,{id:'c',state:'ready'},since,REV,offered+MOD_RELOAD_ATTEMPT_MS-1),undefined,'新插件一个状态周期内就会报告，先等');
  assert.deepEqual(modStaleNotice(store,{id:'c',state:'busy'},since,REV,offered+MOD_RELOAD_ATTEMPT_MS),{tier:4},'旧插件：忙时也叫醒（原生收件箱在轮中排队，模型登记本轮结束后重载）');

  const store2=memory(),action2=reloadAction(store2,'c',evidence(since),REV,offered)!;recordReloadAttempt(store2,'c',action2.attemptId,REV,evidence(since),offered+10000);
  assert.equal(modStaleNotice(store2,{id:'c',state:'busy'},since,REV,offered+3600000),undefined,'本轮还没结束，重载排在空闲时执行');
  assert.equal(modStaleNotice(store2,{id:'c',state:'ready'},since,REV,offered+10000+MOD_RELOAD_SETTLE_MS-1),undefined);
  assert.deepEqual(modStaleNotice(store2,{id:'c',state:'ready'},since,REV,offered+10000+MOD_RELOAD_SETTLE_MS),{tier:3},'空闲后仍过期：自动重载没成功，不叫醒地告诉模型');
  assert.deepEqual(modStaleNotice(store2,{id:'c',state:'ready'},since,NEXT,since+MOD_STALE_NOTICE_MS),{tier:4},'试的是旧目标版本，不挡住新版本');
  assert.ok(action.attemptId);
});

test('后台：旧插件窗口过期时只叫醒一次（同一事实只提交一次）；新插件报告尝试后不排队给模型',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  for(const mod of ['old','new'] as const){
    const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),health=f.broker.deliveryHealth;
    f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,questionSupport:true});
    const beat=()=>f.broker.pairAnomalies.integration(f.store.peer(f.c.id),{mod:true,modVersion:VERSION,modRevision:'f'.repeat(16)});
    beat();t.mock.timers.tick(130000);beat();f.broker.pairAnomalies.observe(pair,f.store.peer(f.c.id));
    const stale=f.broker.pairAnomalies.issues(f.c.id).find(issue=>issue.kind==='mod_stale')!;assert.ok(stale);
    t.mock.timers.tick(MOD_RELOAD_STABLE_MS);beat();
    const observation=f.broker.pairAnomalies.modStale(f.store.peer(f.c.id))?.evidence;
    const action=reloadAction(f.store,f.c.id,observation,MOD_REVISION)!;assert.ok(action,'状态读取下发自动重新加载');
    if(mod==='new')recordReloadAttempt(f.store,f.c.id,action.attemptId,MOD_REVISION,observation);
    for(let i=0;i<4;i++){t.mock.timers.tick(15000);beat();f.broker.pairAnomalies.observe(pair,f.store.peer(f.c.id));}
    const pending=health.peek(pair.id,f.c.id);
    if(mod==='new'){assert.equal(pending.length,0,'新插件自己在空闲时重新加载，不惊动模型');continue;}
    assert.equal(pending.length,1);const notice=health.get(pair.id,f.c.id,pending[0]!.id)!;
    assert.equal(notice.tier,4);assert.equal(notice.wake,true,'旧插件：叫醒该窗口去调用 reload_plugins');assert.ok(notice.factKey);
    assert.match(notice.message,/Call reload_plugins once now[\s\S]*will not repeat/,'叫醒时写明要做的一步，不让模型以“还在频繁更新”为由跳过');
    assert.ok(health.prepare(pair.id,f.c.id,notice.id,notice.scope));health.outcome(pair.id,f.c.id,notice.id,'submitted');

    for(let i=0;i<8;i++){t.mock.timers.tick(15000);beat();f.broker.pairAnomalies.observe(pair,f.store.peer(f.c.id));}
    t.mock.timers.tick(600001);beat();f.broker.pairAnomalies.observe(pair,f.store.peer(f.c.id));
    assert.equal(health.peek(pair.id,f.c.id).length,0,'同一事实只叫醒一次');
  }
});

test('后台：本窗口状态带出自动重新加载动作，插件报告尝试走 mod.reload.attempt，只接受根会话',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),peer=f.store.peer(f.c.id);
  f.store.saveEndpoint({...f.store.endpoint(peer.id)!,questionSupport:true});
  f.broker.pairAnomalies.integration(peer,{mod:true,modRevision:REV});
  t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
  const observation=f.broker.pairAnomalies.modStale(peer)?.evidence;
  const action=reloadAction(f.store,peer.id,observation,MOD_REVISION)!;
  await assert.rejects(f.broker.dispatch('mod.reload.attempt',{actor:{host:'claude',sessionId:'c',callId:'r0',via:'child'},attempt_id:action.attemptId,target_revision:MOD_REVISION}),{code:'subagent_denied'});
  const binding=f.store.bindings.current(peer.id)!;
  assert.deepEqual(await f.broker.dispatch('mod.reload.attempt',{actor:{host:'claude',sessionId:'c',callId:'r1',binding:{key:binding.key,epoch:binding.epoch}},attempt_id:action.attemptId,target_revision:MOD_REVISION}),{recorded:true});
  assert.equal(reloadAction(f.store,peer.id,observation,MOD_REVISION),undefined);
});

test('同一窗口新旧插件环境短暂并存：当前修订号报到后 2 分钟内，旧修订号心跳不把已加载版本降级，也不触发过期；之后旧修订号重新可见',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,questionSupport:true});
  const report=(revision:string)=>f.broker.pairAnomalies.integration(f.store.peer(f.c.id),{mod:true,modVersion:VERSION,modRevision:revision});
  const stale=()=>{f.broker.pairAnomalies.observe(pair,f.store.peer(f.c.id));return f.broker.pairAnomalies.issues(f.c.id).some(issue=>issue.kind==='mod_stale');};
  report(MOD_REVISION);t.mock.timers.tick(130000);report(MOD_REVISION);assert.equal(stale(),false);
  for(let i=0;i<6;i++){t.mock.timers.tick(7500);report('f'.repeat(16));assert.equal(stale(),false,'旧环境心跳不降级');t.mock.timers.tick(7500);report(MOD_REVISION);assert.equal(stale(),false);}
  assert.equal(f.broker.pairAnomalies.evidence(f.store.peer(f.c.id)).modRevision,MOD_REVISION);
  t.mock.timers.tick(121000);report('f'.repeat(16));assert.equal(stale(),true,'当前插件停止报到超过 2 分钟，旧修订号重新可见（例如回滚或重载失败）');
});

test('插件修订号相同但包版本过期时仍提示重载，新版报到后忽略旧包的迟到心跳',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=f.store.peer(f.c.id);
  f.store.saveEndpoint({...f.store.endpoint(peer.id)!,questionSupport:true});
  const report=(version:string)=>f.broker.pairAnomalies.integration(peer,{mod:true,modVersion:version,modRevision:MOD_REVISION});
  const own=()=>f.broker.pairAnomalies.modStale(peer);
  const pairStale=()=>{
    f.broker.pairAnomalies.observe(pair,peer);
    return f.broker.pairAnomalies.issues(peer.id).some(issue=>issue.kind==='mod_stale');
  };
  const oldVersion='0.0.1';
  report(oldVersion);
  assert.equal(own()?.issue.kind,'mod_stale');
  t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
  assert.equal(reloadAction(f.store,peer.id,own()?.evidence,MOD_REVISION)?.targetRevision,MOD_REVISION);
  t.mock.timers.tick(120_000);
  report(oldVersion);assert.equal(pairStale(),true);
  report(VERSION);assert.equal(own(),undefined);assert.equal(pairStale(),false);
  t.mock.timers.tick(60_000);
  report(oldVersion);assert.equal(own(),undefined);assert.equal(pairStale(),false);
  t.mock.timers.tick(61_000);
  report(oldVersion);assert.equal(own()?.issue.kind,'mod_stale');assert.equal(pairStale(),true);
});

test('Claude 有多个活动端点时过期状态未知，新端点只确认当前修订号也不会误报过期',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id),anomalies=broker.pairAnomalies;
  const first={...store.endpoint(c.id)!,questionSupport:true};
  store.saveEndpoint(first);
  anomalies.integration(c,{mod:true,modVersion:'0.0.1',modRevision:REV});
  assert.equal(anomalies.modStale(c)?.issue.kind,'mod_stale');

  const next={...first,epoch:'new-endpoint'};
  store.saveEndpoint(next);
  assert.throws(()=>store.endpoint(c.id),{code:'ambiguous_endpoint'});
  anomalies.integration(c,{mod:true,modRevision:REV});
  assert.doesNotThrow(()=>anomalies.observe(pair,c));
  assert.equal(anomalies.modStale(c),undefined);
  assert.equal(anomalies.hookTimings(c),undefined);
  anomalies.restarted(c);

  store.deactivate(c.id,first.epoch);
  anomalies.integration(c,{mod:true,modRevision:MOD_REVISION});
  assert.equal(anomalies.evidence(c).modVersion,undefined);
  assert.equal(anomalies.modStale(c),undefined);
  t.mock.timers.tick(121_000);
  anomalies.integration(c,{mod:true,modRevision:MOD_REVISION});
  anomalies.observe(pair,c);
  assert.equal(anomalies.modStale(c),undefined);
  assert.equal(anomalies.issues(c.id).some(issue=>issue.kind==='mod_stale'),false);
});
