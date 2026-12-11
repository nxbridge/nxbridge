import test from 'node:test';
import assert from 'node:assert/strict';
import { reloadAction, reloadOutcome, reloadStatusView, recordReloadAttempt, modStaleNotice, MOD_RELOAD_STABLE_MS, MOD_RELOAD_ATTEMPT_MS, MOD_STALE_NOTICE_MS, MOD_RELOAD_SETTLE_MS, type ReloadUpdate } from '../integration/mod/mod-reload.js';
import { MOD_REVISION } from '../mod-revision.js';
import { VERSION } from '../version.js';
import type {OwnedModRefresh} from '../integration/mod/owned-mod-refresh.js';
import {modRefreshPermissions,pendingOwnedModLaunch,pendingOwnedModStop} from '../integration/mod/owned-mod-refresh.js';
import {markOwnedCreationAbsent} from '../hosts/owned-launch-policy.js';
import {MOD_RESUME_IDENTITY_HOLD} from '../integration/mod/owned-mod-refresh.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {forgetNativeOwnership,nativeOwnership,saveNativeOwnership} from '../process/owned-native.js';
import {currentLinuxBootId} from '../process/owned-processes.js';
import {claudeChildFile} from '../hosts/claude/claude-child.js';
import {atomicJson} from '../shared/files.js';
import {processIdentity} from '../process/process.js';
import {randomUUID} from 'node:crypto';
import {mkdirSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {assertClaudeResumeOptions,claudeResumeFlagStep,CLAUDE_RESUME_FLAG_HOLD} from '../hosts/claude/claude-resume.js';
import {recoveryUserStep} from '../broker/recovery/managed-recovery.js';
import {selectHostLaunch} from '../hosts/host-launch.js';
import {Broker} from '../broker/coordinator.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {ClaudeAdapter} from '../hosts/claude/adapter.js';
import type {Endpoint,Peer} from '../types.js';
import {roomAdminArgs,runRoomAdmin} from '../app/commands/room-command.js';
import type {RoomCoordinatorPorts} from '../broker/rooms/coordinator.js';
import {requireExternalTerminal,terminalOriginSchema} from '../hosts/user-origin.js';

const memory=()=>{const values=new Map<string,unknown>();return{setting:<T>(key:string)=>values.get(key) as T|undefined,setSetting:(key:string,value:unknown)=>{values.set(key,value);}};};
const REV='a'.repeat(16),NEXT='b'.repeat(16);
const fixtureNative=await processIdentity(process.pid);
const fixtureHandle='476ab5e1';
const evidence=(since:number)=>({scope:'窗口代次',since});

function backgroundFixture(t:Parameters<typeof fixture>[0],mode:'room'|'pair'='pair',sessionId?:string){
  const f=fixture(t),{store,broker,c,x}=f;
  if(sessionId)store.adopt(c.id,registration('claude',sessionId,{endpoint:store.endpoint(c.id)!}));
  const peer=store.updatePeer(c.id,{owner:'nxbridge'});
  const group=mode==='room'?(broker.enableRooms(),store.rooms.create([c.id,x.id,store.register(registration('agy','第三成员')).id])):store.pair(c.id,x.id);
  const adapter=f.claude as unknown as ClaudeAdapter;
  const idle=(original:Endpoint)=>({...original,questionSupport:true,modVersion:VERSION,modRevision:REV,
    nativePermission:{mode:'unknown',permission:'bypass' as const,observedAt:Date.now()},nativeDecision:{bash:'allow' as const,observedAt:Date.now()},
    nativeInbound:{policy:'default' as const,observedAt:Date.now()},
    nativeHealth:{turnId:'complete',state:'ready' as const,lastEventAt:Date.now(),lastProgressAt:Date.now(),tools:[]},
    nativeBackground:{tasks:0,crons:0,observedAt:Date.now()}});
  const saved=idle(store.endpoint(c.id)!);store.saveEndpoint(saved);
  const nativeFile=(ep:Endpoint)=>path.join(broker.home,'sessions',ep.pid+'.json');
  const publishNative=(ep:Endpoint,patch:Record<string,unknown>={})=>atomicJson(nativeFile(ep),{
    sessionId:peer.sessionId,pid:ep.pid,procStart:ep.procStart,kind:'bg',unwatched:true,...patch});
  const bind=(ep:Endpoint,id=nativeOwnership(broker.home,peer.id)?.id??randomUUID())=>{
    publishNative(ep);
    saveNativeOwnership({version:1,id,home:broker.home,peerId:peer.id,configHome:broker.home,
      phase:'bound',createdAt:Date.now(),sessionId:peer.sessionId!,handle:fixtureHandle,native:{pid:ep.pid!,startedAt:ep.procStart!},
      executable:'原 Claude',profileId:'原启动配置'});
  };
  bind(saved);
  const profile={model:'已核验模型',effort:'high'} as const;
  const starts:{peer:Peer;affinity:Parameters<ClaudeAdapter['wake']>[4]}[]=[],stops:Peer[]=[];
  adapter.preflightRestart=async()=>profile;
  adapter.assertIdleWorkload=async()=>{};
  adapter.release=async(target,beforeStop)=>{const commit=await beforeStop?.({status:'idle',pid:saved.pid});commit?.();stops.push(target);};
  const seedLaunch=async(target:Peer,_endpoint?:Endpoint,_signal?:AbortSignal,claim?:Parameters<ClaudeAdapter['wake']>[3],affinity?:Parameters<ClaudeAdapter['wake']>[4])=>{
    await claim?.();starts.push({peer:target,affinity});
  };
  let defaultLaunch:string|undefined;
  adapter.wake=async(...args)=>{
    const id=randomUUID(),intent={...nativeOwnership(broker.home,peer.id)!,id,phase:'intent' as const,native:undefined,createdAt:Date.now()};
    saveNativeOwnership(intent);
    await seedLaunch(...args);defaultLaunch=id;
  };
  let publishedRevision=REV;
  adapter.discover=async (sessionId,_id,launchId)=>{
    const input=registration('claude',sessionId,{state:'ready',endpoint:{
      ...saved,configHome:broker.home,epoch:'替代连接',procStart:fixtureNative.startedAt,modVersion:VERSION,modRevision:publishedRevision,
      bindingEpoch:undefined,questionSupport:true}});
    if(launchId&&nativeOwnership(broker.home,peer.id)?.id===launchId)bind({...input.endpoint,peerId:peer.id,seenAt:Date.now(),active:true},launchId);
    return input;
  };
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
  const pump=async(current=broker)=>{
    await current.pump();
    const life=lifecycle(current);
    await Promise.all([life.recoveryWork(peer.id),life.modRefreshWork(peer.id)]);
    if(defaultLaunch&&store.setting<OwnedModRefresh>('modReloadRestart:'+peer.id)?.phase==='launching'&&nativeOwnership(broker.home,peer.id)?.id===defaultLaunch)
      await life.schedulePairedRecovery(peer.id,false);
  };
  const state=(current=broker)=>lifecycle(current).modRefreshStatus(store.peer(peer.id));
  const publishCurrent=()=>{
    publishedRevision=MOD_REVISION;
    store.saveEndpoint({...store.endpoint(peer.id)!,modRevision:MOD_REVISION,modVersion:VERSION});
    bind(store.endpoint(peer.id)!,nativeOwnership(broker.home,peer.id)?.id);
  };
  return{...f,peer,group,adapter,bind,idle,starts,stops,actor,beat,giveOutcome,pump,state,publishCurrent,profile,seedLaunch,nativeFile,publishNative};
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
  assert.match(f.state()?.status_text?.zh??'',/等后台任务结束、定时任务取消后/);
  store.saveEndpoint({...f.idle(endpoint),nativeBackground:{tasks:0,crons:1,observedAt:Date.now()-1}});
  await f.pump();assert.equal(f.state()?.hold_code,'claude_inbox_idle_unverified');assert.equal(f.stops.length,0);
  assert.equal(f.state()?.reason,'还没确认后台 Claude 已空闲');
  assert.doesNotMatch(f.state()?.status_text?.zh??'',/定时任务在运行/);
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

for(const scope of ['pair','room'] as const)test(`旧版后台重载尝试在 ${scope} 仅显示事实，继续投递且新版登记后清除`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,scope),{store,broker,peer}=f;
  const endpoint=store.endpoint(peer.id)!;
  store.saveEndpoint({...endpoint,nativeInbound:{policy:'accept',observedAt:Date.now()}});
  await f.giveOutcome('legacy');await f.pump();
  const life=lifecycle(broker),copy='后台 Claude 的旧版插件不报告重载结果，nxbridge 无法安全地自动重启它；它会继续用旧版插件工作，下次启动时自动加载新版。';
  const modelCopy="Background Claude's old plugin does not report reload results, so nxbridge cannot safely restart it automatically; it keeps working with the old plugin and loads the new version on its next start.";
  const state=f.state();
  assert.equal(state?.state,undefined);
  assert.equal(state?.hold_code,undefined);
  assert.equal(state?.status_text?.zh,copy+`如果它不需要继续运行，可在终端运行 claude stop ${fixtureHandle}，nxbridge 会随后用新版插件按原会话重启。`);
  assert.ok(state?.status_text?.en.startsWith(modelCopy));assert.match(state.status_text.en,new RegExp('claude stop '+fixtureHandle));
  const cli=()=>broker.status(f.actor(f.x,'读取旧版状态'));
  const global=()=>broker.status();
  const room=()=>broker.dispatch('room.status',{actor:f.actor(f.x,'查看房间旧版状态')}) as Promise<{lines:string[]}>;
  for(const output of [formatStatus(cli()),formatGlobalStatus(global())])assert.ok(output.includes(copy));
  if(scope==='room')assert.ok((await room()).lines.join('\n').includes(modelCopy));
  assert.equal(store.setting('modReloadRestart:'+peer.id),undefined);
  assert.equal(broker.managedRecovery.get(peer.id),undefined);
  assert.equal(life.deliveryActivationHold(peer.id),undefined);
  if(scope==='pair'){
    const message=store.accept(store.pairFor(peer.id)!,f.x,'旧插件继续正常收信','legacy-reload-delivery');
    await f.pump();assert.ok(f.claude.delivered.some(item=>item.id===message.id));
  }
  assert.equal(f.starts.length,0);assert.equal(f.stops.length,0);
  const ownership=nativeOwnership(broker.home,peer.id)!;
  for(const invalid of [{handle:undefined},{configHome:path.join(broker.home,'其他配置')},{releasedToUser:true}]){
    saveNativeOwnership({...ownership,...invalid});
    assert.deepEqual(f.state()?.status_text,{zh:copy,en:modelCopy});
    assert.equal(f.state()?.user_step,undefined);
  }
  saveNativeOwnership(ownership);f.publishNative(endpoint,{procStart:'更换了代次'});
  assert.deepEqual(f.state()?.status_text,{zh:copy,en:modelCopy});
  f.publishCurrent();
  assert.equal(f.state(),undefined);
  for(const output of [formatStatus(cli()),formatGlobalStatus(global())])assert.ok(!output.includes(copy));
  if(scope==='room')assert.ok(!(await room()).lines.join('\n').includes(modelCopy));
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

test('自有 Claude 后台的 PTY 可以报告交互，但只有精确且无人附加的原生登记授权自动停止',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  for(const scenario of ['unwatched','attached','unknown','invalid','foreground','wrong-session','wrong-pid','wrong-generation','desktop','vscode'] as const){
    const f=backgroundFixture(t),endpoint=f.store.endpoint(f.peer.id)!;
    const userSurface=scenario==='desktop'||scenario==='vscode'?scenario:'composer';
    f.store.saveEndpoint({...endpoint,nativeSession:{interactive:true,userSurface}});
    if(scenario==='attached')f.publishNative(endpoint,{unwatched:undefined});
    if(scenario==='unknown')unlinkSync(f.nativeFile(endpoint));
    if(scenario==='invalid')f.publishNative(endpoint,{unwatched:'true'});
    if(scenario==='foreground')f.publishNative(endpoint,{kind:'interactive'});
    if(scenario==='wrong-session')f.publishNative(endpoint,{sessionId:'另一个原生会话'});
    if(scenario==='wrong-pid')f.publishNative(endpoint,{pid:2147483647});
    if(scenario==='wrong-generation')f.publishNative(endpoint,{procStart:'另一个原生代次'});
    await f.giveOutcome('unavailable');await f.pump();
    const authorized=scenario==='unwatched';
    assert.equal(f.stops.length,authorized?1:0,scenario);
    assert.equal(f.starts.length,authorized?1:0,scenario);
    assert.equal(f.state()?.state,authorized?'verifying':'waiting',scenario);
    if(!authorized)assert.equal(f.store.endpoint(f.peer.id)?.epoch,endpoint.epoch,scenario);
    if(['attached','unknown','invalid'].includes(scenario)){
      const status=f.state();
      assert.equal(status?.hold_code,'claude_attachment_unverified',scenario);
      assert.equal(status?.reason,'还没核实是否有人正接入这个后台 Claude，暂不自动重启，期间继续用旧版插件工作');
      assert.match(status?.status_text?.en??'',/Whether someone is attached to this background Claude is unconfirmed; automatic restart is held and the old plugin keeps working meanwhile\./);
      assert.equal(status?.user_step,undefined);
    }
  }
});

test('原生后台在停止提交前被附加时保留进程，脱离后才重试更新',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),endpoint=f.store.endpoint(f.peer.id)!;
  f.store.saveEndpoint({...endpoint,nativeSession:{interactive:true,userSurface:'composer'}});
  let attach=true,stopChecks=0;
  f.adapter.release=async(target,beforeStop,control)=>{
    if(control?.observeStopOnly){control.guard();control.settled?.({recordIds:[]});return;}
    const commit=await beforeStop?.({status:'idle',pid:endpoint.pid,id:fixtureHandle});
    stopChecks++;
    if(attach)f.publishNative(endpoint,{unwatched:undefined});
    commit?.();f.stops.push(target);
  };
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(stopChecks,1);assert.equal(f.stops.length,0);assert.equal(f.starts.length,0);
  assert.equal(f.state()?.state,'waiting');
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined);
  assert.equal(f.store.endpoint(f.peer.id)?.epoch,endpoint.epoch);
  const waiting=f.store.setting<OwnedModRefresh>('modReloadRestart:'+f.peer.id)!;
  assert.equal(waiting.committed,undefined);
  attach=false;f.publishNative(endpoint);
  t.mock.timers.tick(Math.max(0,(waiting.retryAt??Date.now())-Date.now()+1));await f.pump();
  assert.equal(stopChecks,2);assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
});

test('已知会分叉的自定义 Claude 参数暂停更新，入口改变后自动接续',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),life=lifecycle(f.broker),endpoint=f.store.endpoint(f.peer.id)!;
  const exe=path.join(f.broker.home,process.platform==='win32'?'claude.exe':'claude');
  f.broker.config.claudeCommand=[exe,'--disable-slash-commands'];
  let preflights=0;
  f.adapter.preflightRestart=async()=>{
    preflights++;assertClaudeResumeOptions(selectHostLaunch('claude',f.broker.config,{home:f.broker.home}));
    return f.profile;
  };
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.state()?.hold_code,CLAUDE_RESUME_FLAG_HOLD);
  assert.match(f.state()?.status_text?.zh??'',/--disable-slash-commands.*继续用旧版插件工作.*nxbridge config set hosts\.claude\.command/);
  assert.equal(f.stops.length,0);assert.equal(f.starts.length,0);
  assert.equal(f.store.endpoint(f.peer.id)?.epoch,endpoint.epoch);
  assert.equal(f.broker.managedRecovery.get(f.peer.id)?.launchPark?.code,CLAUDE_RESUME_FLAG_HOLD);
  assert.deepEqual(f.broker.managedRecovery.get(f.peer.id)?.attempts,[]);
  const incident=f.broker.managedRecovery.get(f.peer.id)!,projected=life.publicRecoveryIncident(f.peer,incident);
  assert.match(projected.precondition??'',/继续用旧版插件工作/);
  assert.equal(recoveryUserStep(f.store,f.peer,projected),claudeResumeFlagStep('--disable-slash-commands'));
  assert.equal(recoveryUserStep(f.store,f.peer,projected,false),claudeResumeFlagStep('--disable-slash-commands',false));
  const checks=preflights;await f.pump();assert.equal(preflights,checks);
  f.broker.config.claudeCommand=[exe];life.launchInputsChanged();
  await f.pump();
  assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
  assert.equal(f.broker.managedRecovery.get(f.peer.id)?.launchPark,undefined);
});

test('停止回执丢失后跨协调器保留围栏，过期或换代的证据不能授权重试',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),endpoint=f.store.endpoint(f.peer.id)!,identity=await processIdentity(process.pid);
  f.store.saveEndpoint({...endpoint,procStart:identity.startedAt});
  const binding=f.store.bindings.current(f.peer.id)!;
  f.store.bindings.save({...binding,procStart:identity.startedAt});
  f.bind(f.store.endpoint(f.peer.id)!);
  const owned=nativeOwnership(f.broker.home,f.peer.id)!;
  f.adapter.release=async(target,beforeStop)=>{
    const commit=await beforeStop?.({status:'idle',pid:identity.pid,id:fixtureHandle});commit?.();f.stops.push(target);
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
    f.store.updatePeer(f.peer.id,{state:'busy'});
    t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);
    await f.pump(restarted);
    const status=f.state(restarted);
    assert.equal(status?.state,'failed');assert.match(status?.status_text?.zh??'',/正在为更新插件而停止/);
    assert.equal(lifecycle(restarted).deliveryActivationHold(f.peer.id),'restart_in_progress');
    const now=t.mock.method(performance,'now',(()=>{let at=0;return()=>{at+=11000;return at;};})());
    try{
      await assert.rejects(lifecycle(restarted).beginClaudeOpen(f.store.peer(f.peer.id),f.store.cooperationFor(f.peer.id)!),
        error=>error instanceof BridgeError&&error.code==='claude_open_wait_timeout'&&/还没确认它是否已退出/.test(error.message));
    }finally{now.mock.restore();}
    await f.pump(restarted);assert.equal(f.stops.length,1);
    f.store.updatePeer(f.peer.id,{state:'ready'});
    for(const changed of [{...owned,id:randomUUID()},{...owned,handle:'另一个停止编号'}]){
      saveNativeOwnership(changed);
      await f.pump(restarted);assert.equal(f.stops.length,1,'不能为同一 PID 的另一原生执行器重试');
    }
    saveNativeOwnership(owned);
    t.mock.timers.tick(60000);

    await f.pump(restarted);assert.equal(f.stops.length,1);
    f.beat(restarted);
    const currentEvidence=restarted.pairAnomalies.modStale(f.store.peer(f.peer.id))?.evidence;
    assert.ok(currentEvidence);
    const record=f.store.setting<OwnedModRefresh>('modReloadRestart:'+f.peer.id)!;
    assert.notEqual(currentEvidence.scope,record.scope);
    await f.pump(restarted);assert.equal(f.stops.length,1);
    f.publishCurrent();await f.pump(restarted);
    assert.equal(lifecycle(restarted).deliveryActivationHold(f.peer.id),'restart_in_progress','新版已报到也不能代替首次停止的退出回执');
    t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);
    await f.pump(restarted);await f.pump(restarted);
    assert.equal(f.stops.length,1);assert.equal(f.starts.length,0);
    assert.equal(f.state(restarted)?.user_step,undefined,'没有提交第二次停止时继续观察首个请求');
    assert.equal(lifecycle(restarted).deliveryActivationHold(f.peer.id),'restart_in_progress');
    const clock=t.mock.method(performance,'now',(()=>{let at=0;return()=>{at+=11000;return at;};})());
    try{
      const open=()=>lifecycle(restarted).beginClaudeOpen(f.store.peer(f.peer.id),f.store.cooperationFor(f.peer.id)!);
      await assert.rejects(open(),{code:'claude_open_wait_timeout'});
      saveNativeOwnership({...owned,id:randomUUID()});
      await assert.rejects(open(),error=>error instanceof BridgeError&&error.code==='claude_open_wait_timeout'&&!error.message.includes('claude stop'));
    }finally{clock.mock.restore();}
  }finally{await restarted.stop(false,null);}
});

test('旧的 inbox 探测迟到时，不能绕过后台更新已提交的停止',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),probeEntered=refreshBarrier(),probeReturn=refreshBarrier(),life=lifecycle(f.broker);
  let releaseCalls=0;
  f.adapter.probe=async()=>{
    probeEntered.release();await probeReturn.wait;
    return{state:'blocked',deliveryIssue:'claude_inbox_missing',reasons:[],checked_at:Date.now()};
  };
  f.adapter.release=async(target,beforeStop)=>{
    releaseCalls++;
    const commit=await beforeStop?.({status:'idle',pid:f.store.endpoint(f.peer.id)?.pid,id:fixtureHandle});
    commit?.();f.stops.push(target);
    throw new DeliveryError('timeout','停止结果还未知',true);
  };
  await f.giveOutcome('unavailable');
  const oldRecovery=life.schedulePairedRecovery(f.peer.id,false);
  try{
    await probeEntered.wait;
    await life.modRefreshWork(f.peer.id);
    assert.equal(f.state()?.state,'stopping');
    t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);
  }finally{probeReturn.release();await oldRecovery;}
  assert.equal(releaseCalls,1);
  assert.equal(f.stops.length,1);
  assert.equal(f.starts.length,0);
  assert.equal(life.isRestarting(f.peer.id),true);
});

test('配对内的旧版原生停止回执只读结算并按原配置启动一次',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'pair',randomUUID()),{store,peer,broker}=f,life=lifecycle(broker);
  const original={...store.endpoint(peer.id)!,pid:2147483646,procStart:'1'},lease=store.bindings.current(peer.id)!;
  store.saveEndpoint(original);store.bindings.save({...lease,pid:original.pid,procStart:original.procStart});
  const proof=nativeOwnership(broker.home,peer.id)!;
  forgetNativeOwnership(proof);
  const key='modReloadRestart:'+peer.id;
  const receipt:OwnedModRefresh={targetRevision:MOD_REVISION,sessionId:peer.sessionId!,roomId:f.group.id,
    membershipId:store.cooperationFor(peer.id)!.membershipId,scope:'旧停止回执',phase:'stopping',committed:true,at:Date.now(),
    source:{epoch:original.epoch,bindingEpoch:original.bindingEpoch,pid:original.pid,procStart:original.procStart},
    affinity:{configHome:broker.home},permissions:modRefreshPermissions(original),stopHandle:proof.handle,
    stopActuator:{kind:'native',launchId:proof.id,handle:proof.handle!}};
  store.setSetting(key,receipt);
  let observed=0,terminal=false,interleave:(()=>void)|undefined;
  f.adapter.release=async(_target,beforeStop,control)=>{
    assert.equal(beforeStop,undefined);assert.equal(control?.observeStopOnly,true);assert.equal(control?.legacyStopObservation,true);
    assert.equal(control?.generation?.launchId,proof.id);control!.guard();observed++;
    if(!terminal)throw new BridgeError('claude_native_retirement_waiting','原生预约尚未结束');
    interleave?.();
    control!.settled?.({native:{pid:original.pid,startedAt:original.procStart},recordIds:[]});
  };
  f.adapter.wake=f.seedLaunch;
  const tick=()=>life.schedulePairedRecovery(peer.id,false);
  await tick();assert.equal(observed,1);assert.equal(f.starts.length,0);
  assert.deepEqual(store.endpoint(peer.id),original);
  terminal=true;
  interleave=()=>store.setSetting(key,{...receipt,stopActuator:{...receipt.stopActuator!,launchId:randomUUID()}});
  await tick();assert.equal(observed,2);assert.equal(f.starts.length,0);
  assert.notDeepEqual(pendingOwnedModStop(store,peer.id)?.stopActuator,receipt.stopActuator);
  assert.deepEqual(store.endpoint(peer.id),original);
  store.setSetting(key,receipt);
  const originalLease=store.bindings.current(peer.id)!,successorLease={...originalLease,epoch:randomUUID()};
  interleave=()=>store.bindings.save(successorLease);
  await tick();assert.equal(observed,3);assert.equal(f.starts.length,0);
  assert.deepEqual(store.bindings.current(peer.id),successorLease);
  assert.deepEqual(store.endpoint(peer.id),original);
  store.bindings.save(originalLease);
  const successor={...original,epoch:randomUUID(),address:'后继端点'};
  interleave=()=>store.saveEndpoint(successor);
  await tick();assert.equal(observed,4);assert.equal(f.starts.length,0);
  assert.deepEqual(store.endpoints(peer.id).find(ep=>ep.epoch===successor.epoch),successor);
  store.deactivate(peer.id,successor.epoch);interleave=undefined;
  await tick();assert.equal(observed,5);assert.equal(f.starts.length,1);
  assert.equal(f.starts[0]?.peer.sessionId,peer.sessionId);assert.equal(f.starts[0]?.affinity?.configHome,broker.home);
  assert.equal(store.endpoint(peer.id),undefined);assert.equal(nativeOwnership(broker.home,peer.id),undefined);
});

test('离开房间再加入时，耐久停止围栏只等原代次退出，不沿用旧资格启动',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const child=spawn(process.execPath,['-e','process.stdin.resume()'],{windowsHide:true,stdio:['pipe','ignore','ignore']});
  const exited=once(child,'exit');t.after(async()=>{child.stdin.end();await exited;});await once(child,'spawn');
  const identity=await processIdentity(child.pid!);
  const f=backgroundFixture(t,'room'),{store,peer,group,broker}=f;
  const inbound={policy:'accept' as const,observedAt:Date.now()};
  const original={...store.endpoint(peer.id)!,pid:identity.pid,procStart:identity.startedAt,nativeInbound:inbound};
  store.saveEndpoint(original);
  store.bindings.save({...store.bindings.current(peer.id)!,pid:identity.pid,procStart:identity.startedAt});
  f.bind(original);
  f.adapter.release=async(target,beforeStop,control)=>{
    if(control?.observeStopOnly){control.guard();control.settled?.({native:{pid:identity.pid,startedAt:identity.startedAt},recordIds:[]});return;}
    const commit=await beforeStop?.({status:'idle',pid:identity.pid,id:fixtureHandle});
    commit?.();f.stops.push(target);
    throw new DeliveryError('timeout','停止结果还未知',true);
  };
  f.adapter.cleanupNativeRetirement=()=>{};
  await f.giveOutcome('unavailable');await f.pump();
  const ending=store.bindings.current(peer.id)!;
  assert.equal(store.endBoundContext(ending,'unknown',Date.now()),true);
  const membership=store.cooperationFor(peer.id)!;
  store.rooms.leave(group.id,peer.id);
  store.rooms.join(group.id,peer.id);
  assert.notEqual(store.cooperationFor(peer.id)?.membershipId,membership.membershipId);
  assert.equal(lifecycle(broker).isRestarting(peer.id),true);
  assert.equal(lifecycle(broker).deliveryActivationHold(peer.id),'restart_in_progress');
  await f.pump();
  assert.equal(f.stops.length,1);assert.equal(f.starts.length,0);
  assert.equal(lifecycle(broker).isRestarting(peer.id),true);
  child.stdin.end();await exited;
  await f.pump();
  assert.equal(f.starts.length,0,'新资格不能提交旧请求的重启');
  assert.equal(lifecycle(broker).isRestarting(peer.id),false);
  assert.equal(store.endpoint(peer.id),undefined);
  assert.equal(store.bindings.current(peer.id),undefined);
  assert.equal(store.bindings.get(ending.key)?.active,false);
});

for(const legacy of [false,true])test('解除配对时 Claude 预约接续原 Mod 停止观察：'+(legacy?'旧版已清理原生证明':'已经排队'),async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const child=spawn(process.execPath,['-e','process.stdin.resume()'],{windowsHide:true,stdio:['pipe','ignore','ignore']});
  const exited=once(child,'exit');t.after(async()=>{child.stdin.end();await exited;});await once(child,'spawn');
  const identity=await processIdentity(child.pid!),f=backgroundFixture(t,'pair',legacy?randomUUID():undefined),{store,peer,broker}=f,life=lifecycle(broker);
  const original={...store.endpoint(peer.id)!,pid:identity.pid,procStart:identity.startedAt};
  store.saveEndpoint(original);store.bindings.save({...store.bindings.current(peer.id)!,pid:identity.pid,procStart:identity.startedAt});f.bind(original);
  let observed=0,terminal=false,replaceReceipt=false;
  f.adapter.release=async(target,beforeStop,control)=>{
    if(control?.observeStopOnly){
      control.guard();observed++;
      assert.equal(control.legacyStopObservation,legacy?true:undefined);
      if(!terminal)throw new BridgeError('claude_native_retirement_waiting','原生预约尚未结束');
      if(replaceReceipt){
        const pending=pendingOwnedModStop(store,peer.id)!;
        store.setSetting('modReloadRestart:'+peer.id,{...pending,stopAttempts:2});
      }
      control.settled?.({native:{pid:identity.pid,startedAt:identity.startedAt},recordIds:[]});return;
    }
    assert.ok(beforeStop,'旧请求未结算时不提交第二次停止');
    const commit=await beforeStop({status:'idle',pid:identity.pid,id:fixtureHandle});commit?.();f.stops.push(target);
    throw new DeliveryError('timeout','停止回执已丢失',true);
  };
  f.adapter.cleanupNativeRetirement=()=>{};
  await f.giveOutcome('unavailable');await f.pump();
  if(legacy)forgetNativeOwnership(nativeOwnership(broker.home,peer.id)!);
  await broker.dispatch('unpair',{peer_id:peer.id});await life.waitForRelease(peer.id);
  assert.equal(!!store.claudeRetirement(peer.id),!legacy);assert.equal(observed,0);
  child.stdin.end();await exited;
  t.mock.timers.tick(2500);life.scheduleDueRetirements();await life.waitForRelease(peer.id);
  assert.equal(observed,1);assert.equal(store.claudeRetirement(peer.id)?.detachedMod,true);
  terminal=true;
  if(legacy){
    const receipt=pendingOwnedModStop(store,peer.id)!;
    replaceReceipt=true;t.mock.timers.tick(2500);life.scheduleDueRetirements();await life.waitForRelease(peer.id);
    assert.equal(observed,2);assert.equal(pendingOwnedModStop(store,peer.id)?.stopAttempts,2);
    assert.equal(store.bindings.current(peer.id)?.epoch,original.bindingEpoch);
    assert.equal(store.claudeRetirement(peer.id)?.settled,undefined);
    replaceReceipt=false;store.setSetting('modReloadRestart:'+peer.id,receipt);
    life.resetRetirement(peer.id);
  }
  t.mock.timers.tick(2500);life.scheduleDueRetirements();await life.waitForRelease(peer.id);
  assert.equal(observed,legacy?3:2);assert.equal(f.stops.length,1);assert.equal(f.starts.length,0);
  assert.equal(store.claudeRetirement(peer.id),undefined);assert.equal(store.bindings.current(peer.id),undefined);
});

test('启动提交后回执丢失，超时移交未知事故并阻止再次启动',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t);
  f.adapter.wake=async(...args)=>{await f.seedLaunch(...args);throw new BridgeError('resume_identity_mismatch','原生恢复仍无回执');};
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.state()?.state,'launching');assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);
  await f.pump();await f.pump();
  const life=lifecycle(f.broker),incident=f.broker.managedRecovery.get(f.peer.id)!;
  assert.equal(incident.state,'unknown');assert.equal(incident.attempts.length,0);
  assert.match(life.recoveryStatus(f.store.peer(f.peer.id))?.user_step??'',/nxbridge status/);
  assert.equal(await life.recover(f.store.peer(f.peer.id),'不得重放'),false);
  await assert.rejects(life.prepare(f.store.peer(f.peer.id),{authorization:f.broker.managedRecovery.authorize(f.peer.id,'不得重放')}),{code:'claude_mod_restart_pending'});
  assert.equal(f.starts.length,1);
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
  f.store.updatePeer(f.peer.id,{state:'busy'});
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  assert.equal(f.state()?.hold_code,'claude_mod_stop_unconfirmed');assert.equal(f.starts.length,0);
  processFixture.stdin.end();await exited;
  await f.pump();assert.equal(f.state()?.state,'verifying');
  f.publishCurrent();await f.pump();
  assert.equal(f.state()?.state,'ready');assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
});

test('原生预检期间关闭成员会保留待办，重新开启能自动继续',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),entered=refreshBarrier(),release=refreshBarrier();
  let checks=0;
  f.adapter.preflightRestart=async()=>{
    checks++;
    if(checks===1){entered.release();await release.wait;throw new BridgeError('member_disabled','成员在原生预检中关闭');}
    return f.profile;
  };
  await f.giveOutcome('unavailable');
  const pending=f.pump();
  await entered.wait;
  try{
    assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined,'只读预检不持有收信围栏');
    f.store.updatePeer(f.peer.id,{enabled:false});
  }finally{release.release();}
  await pending;
  assert.equal(f.state()?.state,'waiting');assert.equal(f.stops.length,0);
  f.store.updatePeer(f.peer.id,{enabled:true});
  await f.pump();
  assert.equal(checks,2);assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
});

test('完成上一版本的接续后开放收信，并以新连接独立核验下一版',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),key='modReloadRestart:'+f.peer.id;
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.state()?.state,'verifying');
  const previous=f.store.setting<OwnedModRefresh>(key)!;
  f.store.setSetting(key,{...previous,targetRevision:REV});
  f.bind(f.store.endpoint(f.peer.id)!);
  await f.pump();
  assert.equal(f.store.setting<OwnedModRefresh>(key)?.targetRevision,REV);
  assert.equal(f.store.setting<OwnedModRefresh>(key)?.phase,'ready');
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined);
  assert.equal(f.stops.length,1);
  await f.giveOutcome('unavailable');
  assert.ok(f.broker.pairAnomalies.modStale(f.store.peer(f.peer.id)),'新连接能独立报告当前版本过期');
});

test('同一目标未加载时，已核验的旧插件照常收信，也不会再为该版本停止',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),original=f.store.endpoint(f.peer.id)!;
  const inbound={policy:'accept' as const,observedAt:Date.now()};
  f.store.saveEndpoint({...original,nativeInbound:inbound});
  await f.giveOutcome('unavailable');await f.pump();
  const replacement={...f.store.endpoint(f.peer.id)!,nativeInbound:inbound};
  f.store.saveEndpoint(replacement);f.bind(replacement);
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  assert.equal(f.state()?.state,'failed');assert.equal(f.state()?.hold_code,'claude_mod_update_not_loaded');
  assert.match(f.state()?.status_text?.zh??'',/继续用旧版插件正常工作/);
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined);
  const message=f.store.accept(f.store.pairFor(f.peer.id)!,f.x,'已核验的旧插件继续收信','旧版连接');
  await f.pump();assert.ok(f.claude.delivered.some(item=>item.id===message.id));
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
  f.store.saveEndpoint({...replacement,nativeInbound:{policy:'hold',observedAt:Date.now()}});
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),'permission_restore_unverified');
  f.store.saveEndpoint(replacement);f.publishCurrent();await f.pump();
  assert.equal(f.state()?.state,'ready');
});

for(const change of ['policy','route','transition'] as const)test('旧插件正文提交前重查异步等待期间变化的权限与路线：'+change,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),original=f.store.endpoint(f.peer.id)!;
  const inbound={policy:'accept' as const,observedAt:Date.now()};
  f.store.saveEndpoint({...original,nativeInbound:inbound});
  await f.giveOutcome('unavailable');await f.pump();
  const replacement={...f.store.endpoint(f.peer.id)!,nativeInbound:inbound};
  f.store.saveEndpoint(replacement);f.bind(replacement);
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  assert.equal(f.state()?.hold_code,'claude_mod_update_not_loaded');
  const entered=refreshBarrier(),release=refreshBarrier(),deliver=f.claude.deliver.bind(f.claude);
  f.claude.deliver=async(...args)=>{entered.release();await release.wait;return deliver(...args);};
  const message=f.store.accept(f.store.pairFor(f.peer.id)!,f.x,'这条正文必须等权限和路线都仍匹配才提交','final-guard-'+change);
  const pumping=f.pump();
  try{
    await entered.wait;
    if(change==='transition')assert.equal(f.store.endContext(f.actor(f.peer,'late-end'),'switch'),true);
    else f.store.saveEndpoint(change==='policy'?{...replacement,nativeInbound:{policy:'hold',observedAt:Date.now()}}:
      {...replacement,address:'改变后的收件地址'});
  }finally{release.release();}
  await pumping;
  assert.ok(!f.claude.delivered.some(item=>item.id===message.id));
  assert.equal(f.store.message(message.id).state,'accepted');
});

test('直接接回的旧插件退出后关闭收信并移交普通恢复',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const child=spawn(process.execPath,['-e','process.stdin.resume()'],{windowsHide:true,stdio:['pipe','ignore','ignore']});
  const exited=once(child,'exit');t.after(async()=>{child.stdin.end();await exited;});await once(child,'spawn');
  const identity=await processIdentity(child.pid!);
  const f=backgroundFixture(t,'room'),discover=f.adapter.discover.bind(f.adapter);
  f.adapter.discover=async (sid,id,launchId)=>{
    const input=(await discover(sid,id,launchId))!;
    const endpoint={...input.endpoint,pid:identity.pid,procStart:identity.startedAt};
    f.bind({...endpoint,peerId:f.peer.id,seenAt:Date.now(),active:true},launchId);
    return{...input,endpoint};
  };
  await f.giveOutcome('unavailable');await f.pump();
  f.bind(f.store.endpoint(f.peer.id)!);
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  assert.equal(f.state()?.hold_code,'claude_mod_update_not_loaded');
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined);
  child.stdin.end();await exited;await f.pump();
  assert.equal(f.store.endpoint(f.peer.id),undefined);
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),'permission_restore_unverified');
  assert.equal(f.broker.managedRecovery.get(f.peer.id)?.state,'pending');
  assert.equal(f.starts.length,1);assert.equal(f.stops.length,1);
});

test('临时预检失败后按退避自动重试，原进程继续可用',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),key='modReloadRestart:'+f.peer.id;
  let preflights=0;
  f.adapter.preflightRestart=async()=>{
    if(++preflights===1)throw new BridgeError('launch_probe_unavailable','测试：原生对照读取暂缺');
    return f.profile;
  };
  await f.giveOutcome('unavailable');await f.pump();await f.pump();
  assert.equal(preflights,1);assert.equal(f.stops.length,0);
  assert.equal(f.state()?.state,'waiting');
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined);
  t.mock.timers.tick((f.store.setting<OwnedModRefresh>(key)?.retryAt??Date.now())-Date.now());
  await f.pump();
  assert.equal(preflights,2);assert.equal(f.stops.length,1);
});

test('升级预检还在等宿主时照常投递，未结算的来信阻止最后提交停止',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),entered=refreshBarrier(),release=refreshBarrier(),endpoint=f.store.endpoint(f.peer.id)!;
  f.store.saveEndpoint({...endpoint,nativeInbound:{policy:'accept',observedAt:Date.now()}});
  f.adapter.preflightRestart=async()=>{entered.release();await release.wait;return f.profile;};
  await f.giveOutcome('unavailable');
  const pumping=f.broker.pump();
  await entered.wait;
  try{
    const message=f.store.accept(f.store.pairFor(f.peer.id)!,f.x,'在只读预检期间仍可投递','预检来信');
    await f.broker.pump();
    assert.ok(f.claude.delivered.some(item=>item.id===message.id));
    assert.equal(f.store.message(message.id).state,'runtimeQueued');
    assert.ok(lifecycle(f.broker).pending,'预检由协调器生命周期跟踪');
    assert.equal(f.stops.length,0);
  }finally{release.release();await pumping;await lifecycle(f.broker).modRefreshWork(f.peer.id);}
  assert.equal(f.stops.length,0);assert.equal(f.starts.length,0);
  assert.match(f.state()?.hold_code??'',/delivery_unsettled/);
});

test('启动编号损坏时保留已提交结果，不走通用发现或另起后台',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),wake=f.seedLaunch;
  f.adapter.wake=async(...args)=>{
    saveNativeOwnership({version:1,id:'损坏的启动编号',peerId:f.peer.id,sessionId:f.peer.sessionId!,home:f.broker.home,
      configHome:f.broker.home,phase:'intent',createdAt:Date.now()});
    await wake(...args);
    throw new BridgeError('timeout','未确认启动');
  };
  f.adapter.discover=async()=>assert.fail('编号没有证据时不能查询通用后台');
  await f.giveOutcome('unavailable');await f.pump();await f.pump();
  assert.equal(f.broker.managedRecovery.get(f.peer.id)?.state,'unknown');
  assert.match(lifecycle(f.broker).recoveryStatus(f.store.peer(f.peer.id))?.user_step??'',/nxbridge status/);
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  assert.equal(f.starts.length,1);
});

test('权限失配保持围栏，确认同一替代进程死亡后交还普通恢复',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const child=spawn(process.execPath,['-e','process.stdin.resume()'],{windowsHide:true,stdio:['pipe','ignore','ignore']});
  const exited=once(child,'exit');t.after(async()=>{child.stdin.end();await exited;});await once(child,'spawn');
  const identity=await processIdentity(child.pid!);
  const f=backgroundFixture(t,'room'),discover=f.adapter.discover.bind(f.adapter);
  f.adapter.discover=async (sid,id,launchId)=>{
    const input=(await discover(sid,id,launchId))!;
    const endpoint={...input.endpoint,pid:identity.pid,procStart:identity.startedAt};
    f.bind({...endpoint,peerId:f.peer.id,seenAt:Date.now(),active:true},launchId);
    return{...input,endpoint};
  };
  await f.giveOutcome('unavailable');await f.pump();f.publishCurrent();
  const ep=f.store.endpoint(f.peer.id)!;
  f.store.saveEndpoint({...ep,nativeInbound:{policy:'hold',observedAt:Date.now()}});
  await f.pump();
  assert.equal(f.state()?.hold_code,'claude_mod_permission_changed');
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),'permission_restore_unverified');
  child.stdin.end();await exited;await f.pump();
  assert.equal(f.broker.managedRecovery.get(f.peer.id)?.state,'pending');
  assert.equal(f.starts.length,1);assert.equal(f.stops.length,1);
});

test('启动回执保留确切 handle 时只读认领，确切失败记录立即结算',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  for(const result of ['handle','late_handle','failed'] as const){
    const f=backgroundFixture(t),launchId=randomUUID(),discover=f.adapter.discover.bind(f.adapter);
    const proof={version:1 as const,id:launchId,home:f.broker.home,peerId:f.peer.id,configHome:f.broker.home,sessionId:f.peer.sessionId!,
      phase:'intent' as const,createdAt:Date.now(),executable:'原 Claude',profileId:'原启动配置'};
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
      assert.equal(lookups,0);assert.equal(f.broker.managedRecovery.get(f.peer.id)?.state,'unknown');
      saveNativeOwnership({...proof,handle:'可认领的精确回执'});
    }
    await f.pump();
    if(result!=='failed'){
      assert.equal(lookups,1);
      if(result==='handle')assert.equal(f.state()?.state,'verifying');
      const registered=f.store.endpoint(f.peer.id)!;
      f.store.saveEndpoint({...registered,modRevision:MOD_REVISION,nativeSession:{interactive:true,userSurface:'composer'}});
      f.publishNative(registered,{unwatched:undefined});
      await f.pump();assert.equal(f.state()?.state,'ready');
    }else{
      assert.equal(lookups,0);assert.equal(f.state(),undefined);
      assert.equal(f.broker.managedRecovery.get(f.peer.id)?.state,'pending');
    }
    assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
  }
});

test('已保存 handle 持续不在原生清单时保留未知事故并只读复核',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),launchId=randomUUID();
  f.adapter.wake=async(peer,_endpoint,_signal,claim,affinity)=>{
    saveNativeOwnership({version:1,id:launchId,home:f.broker.home,peerId:peer.id,configHome:f.broker.home,
      sessionId:peer.sessionId!,phase:'intent',handle:fixtureHandle,createdAt:Date.now(),executable:'原 Claude',profileId:'原启动配置'});
    await claim?.();f.starts.push({peer,affinity});
    throw new BridgeError('timeout','等待启动结果超时');
  };
  let reads=0;f.adapter.discover=async(_sid,_id,exact)=>{assert.equal(exact,launchId);reads++;return undefined;};
  await f.giveOutcome('unavailable');await f.pump();await f.pump();
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  const incident=f.broker.managedRecovery.get(f.peer.id)!;
  assert.equal(incident.state,'unknown');assert.equal(incident.attempts.length,0);
  const before=reads; t.mock.timers.tick(60000);await f.pump();
  assert.ok(reads>before);assert.equal(f.starts.length,1);
  const life=lifecycle(f.broker),peer=f.store.peer(f.peer.id),membership=f.store.cooperationFor(peer.id)!;
  await assert.rejects(life.beginClaudeOpen(peer,membership),/nxbridge status/);
  f.store.rooms.leave(membership.id,peer.id);f.store.rooms.join(membership.id,peer.id);
  await f.pump();
  assert.equal(life.deliveryActivationHold(peer.id),'restart_in_progress');
  assert.match(f.state()?.user_step??'',/nxbridge status/);assert.equal(f.starts.length,1);
});

test('等待权限时更换房间资格，仍只接纳刊出的同次启动、原配置和可达 inbox',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),{store,peer,broker}=f,life=lifecycle(broker);
  await f.giveOutcome('unavailable');await f.pump();
  const ep=store.endpoint(peer.id)!,owned=nativeOwnership(broker.home,peer.id)!;
  assert.equal(f.state()?.state,'verifying');
  store.rooms.leave(f.group.id,peer.id);
  await f.pump();assert.equal(life.deliveryActivationHold(peer.id),'restart_in_progress');
  store.rooms.join(f.group.id,peer.id);
  f.publishCurrent();
  let reachable=false;
  const probe=f.adapter.probe.bind(f.adapter);
  f.adapter.probe=async(...args)=>reachable?probe(...args):{state:'unknown',reasons:[],checked_at:Date.now()};
  for(const change of [{id:randomUUID()},{profileId:'其他配置档案'},{executable:'其他安装入口'}]){
    saveNativeOwnership({...owned,...change});
    await f.pump();assert.equal(life.deliveryActivationHold(peer.id),'restart_in_progress');
  }
  saveNativeOwnership(owned);
  await f.pump();assert.equal(life.deliveryActivationHold(peer.id),'restart_in_progress');
  reachable=true;await f.pump();
  assert.equal(store.endpoint(peer.id)?.epoch,ep.epoch);
  assert.equal(life.deliveryActivationHold(peer.id),undefined);
  assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
});

test('无房间时只读确认同次启动已失败并释放保管',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),{store,peer,broker}=f,life=lifecycle(broker);
  f.adapter.wake=async(...args)=>{
    const proof={...nativeOwnership(broker.home,peer.id)!,id:randomUUID(),phase:'intent' as const,handle:undefined,native:undefined};
    saveNativeOwnership(proof);await f.seedLaunch(...args);
    throw new BridgeError('timeout','隔离启动没有回执');
  };
  await f.giveOutcome('unavailable');await f.pump();
  store.rooms.leave(f.group.id,peer.id);
  const proof=nativeOwnership(broker.home,peer.id)!;
  saveNativeOwnership({...proof,phase:'failed'});
  await f.pump();
  assert.equal(life.deliveryActivationHold(peer.id),undefined);
  assert.equal(f.starts.length,1);assert.equal(f.stops.length,1);
});

test('原生监督器先接回原会话时独立核验，未提交第二次启动',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),{store,peer,broker}=f;
  const release=f.adapter.release.bind(f.adapter),original=store.endpoint(peer.id)!;
  f.adapter.release=async(...args)=>{
    await release(...args);
    const input=(await f.adapter.discover(peer.sessionId!))!;
    const adopted={...input,endpoint:{...input.endpoint,epoch:'监督器重新接续'}};
    store.deactivate(peer.id,original.epoch);
    store.adopt(peer.id,adopted);f.bind(store.endpoint(peer.id)!);
  };
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.state()?.state,'verifying');
  assert.equal(f.starts.length,0);
  f.publishCurrent();await f.pump();
  assert.equal(f.state()?.state,'ready');
  assert.equal(lifecycle(broker).deliveryActivationHold(peer.id),undefined);
  assert.equal(f.starts.length,0);assert.equal(f.stops.length,1);
});

test('协调器在领取启动前重启，监督器已接续时只核验可用性，不凭阶段建立启动保管',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),{store,peer,broker}=f,original=store.endpoint(peer.id)!;
  store.setSetting('modReloadRestart:'+peer.id,{targetRevision:MOD_REVISION,sessionId:peer.sessionId,
    roomId:f.group.id,membershipId:store.cooperationFor(peer.id)!.membershipId,scope:'已停止但未领取启动',
    source:{epoch:original.epoch,bindingEpoch:original.bindingEpoch,pid:original.pid,procStart:original.procStart},
    affinity:{configHome:broker.home,executable:'原 Claude',profileId:'原启动配置'},
    permissions:modRefreshPermissions(original),committed:true,phase:'stopped',at:Date.now()});
  await broker.stop(false,null);
  const restarted=new Broker(store,broker.config,broker.adapters,broker.home);
  try{
    restarted.enableRooms();
    const input=(await f.adapter.discover(peer.sessionId!))!;
    store.deactivate(peer.id,original.epoch);
    store.adopt(peer.id,{...input,endpoint:{...input.endpoint,modRevision:MOD_REVISION,nativeInbound:undefined}});
    f.bind(store.endpoint(peer.id)!);
    const life=lifecycle(restarted),recheck=()=>life.schedulePairedRecovery(peer.id,false);
    await recheck();
    assert.equal(f.state(restarted)?.state,'verifying');
    assert.equal(pendingOwnedModLaunch(store,peer.id),undefined);
    t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);
    await recheck();
    assert.equal(pendingOwnedModLaunch(store,peer.id),undefined);
    assert.equal(restarted.managedRecovery.get(peer.id),undefined);
    const ep=store.endpoint(peer.id)!;
    store.saveEndpoint({...ep,nativeInbound:{policy:'default',observedAt:Date.now()}});
    await recheck();
    assert.equal(f.state(restarted)?.state,'ready');
    assert.equal(life.deliveryActivationHold(peer.id),undefined);
    assert.equal(f.starts.length,0);assert.equal(f.stops.length,0);
  }finally{await restarted.stop(false,null);}
});

test('没有启动提交的核验记录在原进程确认退出后超时移交普通恢复',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),{store,peer,broker}=f,old=store.endpoint(peer.id)!;
  const source={...old,procStart:'已退出的原进程代次'};
  store.saveEndpoint(source);store.deactivate(peer.id,source.epoch);
  saveNativeOwnership({...nativeOwnership(broker.home,peer.id)!,phase:'failed'});
  f.adapter.discover=async()=>undefined;
  store.setSetting('modReloadRestart:'+peer.id,{targetRevision:MOD_REVISION,sessionId:peer.sessionId,
    roomId:f.group.id,membershipId:store.cooperationFor(peer.id)!.membershipId,scope:'没有启动提交',
    source:{epoch:source.epoch,bindingEpoch:source.bindingEpoch,pid:source.pid,procStart:source.procStart},
    affinity:{configHome:broker.home,executable:'原 Claude',profileId:'原启动配置'},
    permissions:modRefreshPermissions(old),committed:true,phase:'verifying',at:Date.now()});
  const life=lifecycle(broker);
  await life.schedulePairedRecovery(peer.id,false);assert.equal(f.state()?.state,'verifying');
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);
  await life.schedulePairedRecovery(peer.id,false);
  assert.equal(store.setting<OwnedModRefresh>('modReloadRestart:'+peer.id)?.phase,'failed');assert.equal(pendingOwnedModLaunch(store,peer.id),undefined);
  assert.equal(broker.managedRecovery.get(peer.id)?.state,'pending');
  assert.equal(f.starts.length,0);assert.equal(f.stops.length,0);
});

test('等十秒仍在启动时打开请求显示重启进度，不引导退出原房间',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),{store,peer,broker}=f;
  f.adapter.wake=async(...args)=>{
    saveNativeOwnership({...nativeOwnership(broker.home,peer.id)!,id:randomUUID(),phase:'intent',native:undefined});
    await f.seedLaunch(...args);
    throw new BridgeError('timeout','隔离启动尚未返回');
  };
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.state()?.state,'launching');
  let now=performance.now();
  const clock=t.mock.method(performance,'now',()=>now+=11000);
  try{
    await assert.rejects(lifecycle(broker).beginClaudeOpen(store.peer(peer.id),store.cooperationFor(peer.id)!),error=>{
      const failure=error as BridgeError&{model_message:string};
      assert.match(failure.message,/正在重启.*这次没有打开，请稍后再运行同样的命令/);
      assert.match(failure.model_message,/restarting.*Tell the user: run the same command again shortly/);
      assert.doesNotMatch(failure.message,/启动结果|未确认|退出房间|nxbridge status/);
      return true;
    });
  }finally{clock.mock.restore();}
});

for(const late of [false,true])test(`确切后继进程存活且尚未登记 Mod，超过等待期仍保管（${late?'未知结果后迟到进程证据':'已有进程证据'}）`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const child=spawn(process.execPath,['-e','process.stdin.resume()'],{windowsHide:true,stdio:['pipe','ignore','ignore']});
  const exited=once(child,'exit');t.after(async()=>{child.stdin.end();await exited;});await once(child,'spawn');
  const identity=await processIdentity(child.pid!),f=backgroundFixture(t,'room'),{store,peer,broker}=f;
  const original=store.endpoint(peer.id)!,launchId=randomUUID(),life=lifecycle(broker);
  const prove=()=>f.bind({...original,pid:identity.pid,procStart:identity.startedAt},launchId);
  f.adapter.wake=async(...args)=>{
    const proof={...nativeOwnership(broker.home,peer.id)!,id:launchId,phase:'intent' as const,native:undefined};
    saveNativeOwnership(proof);await f.seedLaunch(...args);
    if(!late)prove();
    throw new BridgeError('plugin_unavailable','确切后继尚未登记 Mod');
  };
  f.adapter.discover=async()=>undefined;
  await f.giveOutcome('unavailable');await f.pump();
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  if(late){
    assert.equal(pendingOwnedModLaunch(store,peer.id)?.launchOutcomeUnknown,true);
    assert.equal(broker.managedRecovery.get(peer.id)?.state,'unknown');
    prove();await f.pump();
    const incident=broker.managedRecovery.get(peer.id)!;
    assert.equal(incident.state,'unknown','尚未确认 Mod 可用，不能把事故改为恢复完成');
    const projected=life.publicRecoveryIncident(store.peer(peer.id),incident);
    assert.equal(projected.state,'blocked');
    assert.match(projected.notice?.user_step??'',new RegExp('claude stop '+fixtureHandle));
    assert.equal(life.recoveryStatus(store.peer(peer.id)),undefined);
    const publicStatus=JSON.stringify(broker.status());
    assert.match(publicStatus,/还没连上 nxbridge/);
    assert.doesNotMatch(publicStatus,/nxbridge (room leave|unpair)/);
    const tick=t.mock.method(performance,'now',(()=>{let now=0;return()=>now+=11000;})());
    try{
      await assert.rejects(life.beginClaudeOpen(store.peer(peer.id),store.cooperationFor(peer.id)!),error=>{
        const failure=error as BridgeError&{model_message:string};
        assert.match(failure.message,/还没连上 nxbridge/);
        assert.match(failure.model_message,/inbox connection for the same session/);
        assert.doesNotMatch(failure.message,/退出房间|解除配对|启动结果/);
        return true;
      });
    }finally{tick.mock.restore();}
  }else assert.equal(broker.managedRecovery.get(peer.id),undefined);
  const held=pendingOwnedModLaunch(store,peer.id)!;
  assert.equal(held.phase,'verifying');assert.equal(held.launchOutcomeUnknown,undefined);
  assert.equal(life.deliveryActivationHold(peer.id),'restart_in_progress');
  assert.match(f.state()?.status_text?.zh??'',/还没连上 nxbridge/);
  assert.match(f.state()?.user_step??'',new RegExp('claude stop '+fixtureHandle));
  assert.doesNotMatch(f.state()?.status_text?.en??'',/unconfirmed launch|room leave|unpair/);
  assert.equal(f.starts.length,1);
  child.stdin.end();await exited;await f.pump();
  assert.equal(pendingOwnedModLaunch(store,peer.id),undefined);
  assert.equal(broker.managedRecovery.get(peer.id)?.state,'pending');
  assert.equal(f.starts.length,1);
});

test('关闭成员后本地明确拒绝启动，立即结算已领取 worker 且不再启动',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),{store,peer,broker}=f;
  let claims=0;
  f.adapter.wake=async(_peer,_ep,_signal,claim)=>{
    await claim?.(undefined,randomUUID());claims++;
    store.updatePeer(peer.id,{enabled:false});
    throw markOwnedCreationAbsent(new BridgeError('member_disabled','领取后关闭成员，未提交原生启动'));
  };
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(claims,1);assert.equal(store.peer(peer.id).enabled,false);
  assert.equal(pendingOwnedModLaunch(store,peer.id),undefined);
  assert.equal(broker.managedRecovery.get(peer.id)?.state,'pending');
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  assert.equal(claims,1);assert.equal(f.starts.length,0);assert.equal(f.stops.length,1);
});

test('wake 已复用正在运行的后继但 Mod 未登记时等待同一代次，不记录启动失败',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),{store,peer,broker}=f;
  const discover=f.adapter.discover.bind(f.adapter),launchId=randomUUID();
  let adopted:Awaited<ReturnType<typeof discover>>,registered=false;
  f.adapter.wake=async()=>{
    adopted=(await discover(peer.sessionId!))!;
    f.bind({...adopted.endpoint,peerId:peer.id,seenAt:Date.now(),active:true},launchId);
  };
  f.adapter.discover=async(_sid,_id,exact)=>{
    assert.equal(exact,launchId);
    return registered&&adopted?{...adopted,endpoint:{...adopted.endpoint,modRevision:MOD_REVISION}}:undefined;
  };
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.state()?.state,'verifying');
  assert.equal(pendingOwnedModLaunch(store,peer.id),undefined);
  assert.equal(broker.managedRecovery.get(peer.id),undefined);
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  assert.equal(f.state()?.state,'verifying');
  registered=true;t.mock.timers.tick(60000);await f.pump();
  assert.equal(f.state()?.state,'ready');assert.equal(store.endpoint(peer.id)?.modRevision,MOD_REVISION);
  assert.equal(f.starts.length,0);assert.equal(f.stops.length,1);
  assert.equal(lifecycle(broker).deliveryActivationHold(peer.id),undefined);
});

for(const scenario of ['当前资格','成员资格变化','启动结果待核验时换房','上次 Linux 启动'])test(`启动器返回无关用户后台句柄时不认领或停止，并暂停原入口（${scenario}）`,
  {skip:scenario==='上次 Linux 启动'&&process.platform!=='linux'},async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),{store,peer,broker}=f,life=lifecycle(broker);
  const moveBeforeResult=scenario==='启动结果待核验时换房',changedScope=scenario==='成员资格变化'||moveBeforeResult,
    previousBoot=scenario==='上次 Linux 启动';
  const member=store.rooms.membership(f.group.id,peer.id)!,otherSession='早已存在的用户后台',otherHandle='fedcba98',launchId=randomUUID();
  const other=store.register(registration('claude',otherSession,{state:'ready'}));
  const unrelated={id:otherHandle,sessionId:otherSession,pid:fixtureNative.pid,kind:'background',status:'idle'};
  const exit=`nxbridge room leave --room ${f.group.id} --member ${peer.id}`;
  let currentExit=exit;
  const moveRoom=async(checkDetached:boolean)=>{
    const terminal={pid:process.pid,procStart:fixtureNative.startedAt,tty:true as const};
    const {ports}=broker.roomCoordinator as unknown as {ports:RoomCoordinatorPorts};
    t.mock.method(ports,'authorizeRoster',async(_change:unknown,actor:unknown,raw:{terminal_origin:unknown})=>{
      assert.equal(actor,undefined);
      await requireExternalTerminal(terminalOriginSchema.parse(raw.terminal_origin),async()=>({complete:true,reason:'root',ancestors:[fixtureNative]}));
    });
    const call=<T>(method:string,params:unknown={})=>broker.dispatch(method,params) as Promise<T>;
    assert.match(await runRoomAdmin(roomAdminArgs(exit.split(' ').slice(2)),terminal,call),/成员已退出房间/);
    assert.equal(store.cooperationFor(peer.id),undefined);
    assert.equal(store.rooms.room(f.group.id)?.archived,false);
    if(checkDetached){
      const detached=f.state()?.status_text;
      assert.ok(detached);
      assert.doesNotMatch(JSON.stringify(detached),/自动再试|自动继续|automatically|nxbridge config|room leave|unpair/);
    }
    const otherMember=store.register(registration('agy','另一房间成员'));
    const otherRoom=await call<{id:string}>('room.create',{peer_ids:[peer.id,otherMember.id],terminal_origin:terminal});
    currentExit=`nxbridge room leave --room ${otherRoom.id} --member ${peer.id}`;
  };
  let reads=0,originalVisible=false,trusted=false;
  const badInputs=broker.config.claudeCommand=[process.execPath,'不透明启动脚本'];
  f.adapter.wake=async(...args)=>{
    saveNativeOwnership({...nativeOwnership(broker.home,peer.id)!,id:launchId,phase:'intent',handle:otherHandle,native:undefined});
    await f.seedLaunch(...args);throw new BridgeError('resume_identity_mismatch','启动脚本返回其他后台句柄');
  };
  const existingRelease=f.adapter.release.bind(f.adapter);
  f.adapter.release=async(target,...args)=>{
    assert.equal(target.id,peer.id,'绝不能停止无关用户后台');await existingRelease(target,...args);
  };
  let lookups=0;
  f.adapter.discover=async()=>{lookups++;return undefined;};
  f.adapter.observeResumeHandle=proof=>Reflect.apply(ClaudeAdapter.prototype.observeResumeHandle,{
    list:()=>assert.fail('不使用包装器清单来核对回执'),
    officialResumeInventory:async()=>{
      reads++;
      return trusted?[unrelated,...(originalVisible?[{...unrelated,id:'abcdef12',sessionId:peer.sessionId}]:[])]:undefined;
    },
  },[proof]);
  await f.giveOutcome('unavailable');await f.pump();
  const originalMessage=store.rooms.accept({roomId:f.group.id,expectedRevision:store.rooms.room(f.group.id)!.revision,senderId:f.x.id,
    body:'始终归原会话的消息',callId:'原始消息',addressees:[{peerId:peer.id,replyRequired:false}]}).message;
  await f.pump();
  assert.notEqual(f.state()?.hold_code,MOD_RESUME_IDENTITY_HOLD,'仅包装器回执不能确认返回了另一个会话');
  let priorIncidentId:string|undefined;
  if(moveBeforeResult){
    t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
    const pending=pendingOwnedModLaunch(store,peer.id),incident=broker.managedRecovery.get(peer.id);
    assert.ok(pending?.launchOutcomeUnknown&&incident?.state==='unknown');
    assert.equal(pending.recoveryId,incident.id);assert.equal(incident.pairId,f.group.id);
    priorIncidentId=incident.id;
    await moveRoom(false);
    assert.equal(pendingOwnedModLaunch(store,peer.id)?.recoveryId,priorIncidentId);
  }
  trusted=true;t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  const projected=f.state();
  assert.equal(projected?.hold_code,MOD_RESUME_IDENTITY_HOLD);
  assert.ok(projected?.status_text);
  assert.match(projected?.status_text?.zh??'',/启动命令返回了另一个会话.*无法确认.*没有使用也没有结束它.*自动恢复暂停/);
  assert.match(projected?.status_text?.en??'',/cannot confirm this launch created it/);
  assert.match(projected?.status_text?.zh??'',/nxbridge config get hosts\.claude\.command/);
  assert.ok(projected.status_text.zh.includes(currentExit));assert.ok(projected.status_text.en.includes(currentExit));
  if(moveBeforeResult){
    const held=store.setting<OwnedModRefresh>('modReloadRestart:'+peer.id),incident=broker.managedRecovery.get(peer.id);
    assert.equal(incident?.id,priorIncidentId);
    assert.equal(held?.recoveryId,priorIncidentId);assert.equal(held?.roomId,f.group.id);assert.equal(held?.membershipId,member.id);
    assert.ok(!projected.status_text.zh.includes(exit));
  }
  assert.doesNotMatch(JSON.stringify(projected),/claude stop|fedcba98|unpair/);
  await assert.rejects(life.beginClaudeOpen(store.peer(peer.id),store.cooperationFor(peer.id)!),
    {code:'claude_mod_restart_pending',message:'这次没有打开。'+projected.status_text.zh,
      model_message:'This open request did not open a window. '+projected.status_text.en});
  assert.equal(life.deliveryActivationHold(peer.id),'permission_restore_unverified');
  assert.equal(nativeOwnership(broker.home,peer.id)?.sessionId,peer.sessionId);
  assert.equal(nativeOwnership(broker.home,peer.id)?.handle,otherHandle);
  assert.equal(nativeOwnership(broker.home,peer.id)?.phase,'unproven');
  const release=new ClaudeAdapter(broker.config,broker.home);
  try{
    t.mock.method(release,'list',async()=>assert.fail('未核验的返回句柄不能进入停止路径'));
    let settled=false;
    await release.release(peer,undefined,{guard:()=>{}});
    await assert.rejects(release.release(peer,undefined,{guard:()=>{},settled:()=>{settled=true;}}),{code:'claude_release_pending'});
    assert.equal(settled,false,'解除成员保管不能伪造原生停止回执');
    assert.equal(nativeOwnership(broker.home,peer.id)?.phase,'unproven');
    t.mock.method(release as any,'childMode',()=>true);
    await assert.rejects(release.wake(peer),{code:'resume_identity_mismatch'});
    await assert.rejects(release.create(peer),{code:'resume_identity_mismatch'});
    const starts=f.starts.length;
    await assert.rejects(life.prepare(store.peer(peer.id)),{code:'claude_mod_restart_pending'});
    assert.equal(f.starts.length,starts,'更换后台实现不能绕过未核验恢复的保管');
  }finally{release.close();}
  if(changedScope&&!moveBeforeResult){
    await moveRoom(true);
    const rejoined=f.state()?.status_text;
    assert.ok(rejoined);
    assert.ok(rejoined.zh.includes(currentExit));
    assert.ok(!rejoined.zh.includes(exit));
  }
  broker.config.claudeCommand=undefined;
  originalVisible=true;t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
  if(!changedScope){
    const copy=f.state()?.status_text?.zh??'';
    assert.doesNotMatch(copy,/nxbridge config|get hosts/);
    assert.match(copy,/Claude 程序更新后会自动再试.*不想等的话.*nxbridge room leave/);
  }
  const incident=broker.managedRecovery.get(peer.id);
  assert.equal(incident?.state,'unknown');assert.equal(incident?.launchPark?.code,CLAUDE_RESUME_FLAG_HOLD);
  assert.equal(incident?.launchPark?.proof?.executable,'原 Claude');
  assert.equal(pendingOwnedModLaunch(store,peer.id),undefined);
  const readsAtPark=lookups;
  assert.ok(readsAtPark>=1);
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();await f.pump();
  assert.ok(reads>=2);assert.equal(lookups,readsAtPark,'暂停后只核对原生清单，不再尝试认领句柄');
  assert.equal(f.starts.length,1,'入口变化也不能替代原会话未退出的证据');
  assert.equal(f.stops.length,1);assert.equal(store.peer(other.id).owner,'user');
  assert.ok(store.endpoint(other.id)?.active);
  assert.equal(store.peer(peer.id).sessionId,peer.sessionId);
  assert.equal(store.rooms.message(originalMessage.id)?.body,originalMessage.body);
  assert.equal(store.rooms.delivery({messageId:originalMessage.id,membershipId:member.id})?.attempts,0);
  if(changedScope){
    assert.ok(incident);
    const scope=store.cooperationFor(peer.id)!;
    assert.notEqual(scope.id,incident.pairId);
    const official=new ClaudeAdapter(broker.config,broker.home);
    t.after(()=>official.close());

    f.adapter.observeResumeHandle=proof=>official.observeResumeHandle(proof);
    t.mock.timers.tick(60000);
    await life.schedulePairedRecovery(peer.id,false);
    const recovery=broker.managedRecovery.get(peer.id),refresh=store.setting<OwnedModRefresh>('modReloadRestart:'+peer.id);
    assert.ok(recovery);
    assert.notEqual(recovery.id,incident.id);
    assert.equal(recovery.pairId,scope.id);assert.equal(recovery.membershipId,scope.membershipId);
    assert.equal(recovery.state,'pending');assert.equal(recovery.launchPark,undefined);
    assert.equal(recovery.userAuthorization,undefined);
    assert.equal(refresh?.recoveryId,recovery.id);assert.equal(refresh?.code,'claude_mod_launch_failed');
    assert.equal(refresh?.roomId,scope.id);assert.equal(refresh?.membershipId,scope.membershipId);
    assert.equal(f.starts.length,1,'交接只移交恢复权限');
    const resume=f.seedLaunch;
    f.adapter.wake=async(...args)=>{await resume(...args);throw new BridgeError('claude_start_pending','等待本次测试恢复的新连接');};
    await life.schedulePairedRecovery(peer.id,false);
    assert.equal(f.starts.length,2,'新房间的普通恢复能按额度提交原会话');
    assert.equal(f.starts.at(-1)?.peer.sessionId,peer.sessionId);
    assert.equal(f.starts.at(-1)?.affinity?.configHome,broker.home);
  }else{
    const key='modReloadRestart:'+peer.id,ledger=(store as unknown as {db:{exec:(sql:string)=>void}}).db;
    const official=new ClaudeAdapter(broker.config,broker.home);
    t.after(()=>official.close());
    f.adapter.observeResumeHandle=proof=>official.observeResumeHandle(proof);
    const daemon=path.join(broker.home,'daemon.status.json');
    atomicJson(daemon,{});
    if(previousBoot){
      const proof=nativeOwnership(broker.home,peer.id)!,refresh=store.setting<OwnedModRefresh>(key)!;
      assert.ok(currentLinuxBootId());
      saveNativeOwnership({...proof,bootId:randomUUID()});
      store.setSetting(key,{...refresh,source:{...refresh.source,pid:fixtureNative.pid,procStart:fixtureNative.startedAt}});
      assert.equal(nativeOwnership(broker.home,peer.id),undefined,'上次启动的 PID 和代次可与当前进程完全相同');
    }
    const binding=()=>nativeOwnership(broker.home,peer.id,{includePreviousBoot:true});
    t.mock.timers.tick(60000);await life.schedulePairedRecovery(peer.id,false);
    assert.equal(binding()?.phase,'unproven','登记损坏不是原会话已退出的证明');
    assert.ok(f.state()?.status_text?.zh.includes(exit));
    unlinkSync(daemon);
    t.mock.timers.tick(60000);
    ledger.exec(`CREATE TEMP TRIGGER interrupt_handback BEFORE INSERT ON settings WHEN NEW.key='${key}'
      BEGIN SELECT RAISE(ABORT,'模拟归属提交后账本事务中断'); END`);
    try{
      assert.equal(await life.schedulePairedRecovery(peer.id,false),false);
      assert.equal(binding()?.phase,'failed');
      assert.equal(store.setting<OwnedModRefresh>(key)?.code,MOD_RESUME_IDENTITY_HOLD);
      assert.deepEqual(broker.managedRecovery.get(peer.id)?.launchPark,incident?.launchPark);
    }finally{ledger.exec('DROP TRIGGER interrupt_handback');}
    const receipt=binding();
    const observe=t.mock.method(f.adapter,'observeResumeHandle',async()=>undefined);
    broker.config.claudeCommand=badInputs;
    await life.schedulePairedRecovery(peer.id,false);
    assert.equal(store.setting<OwnedModRefresh>(key)?.code,MOD_RESUME_IDENTITY_HOLD,'恢复原配置会继续保留门禁');
    assert.equal(observe.mock.callCount(),0,'恢复原配置不发起原生核验');
    if(previousBoot){
      broker.config.claudeCommand=[process.execPath,'另一份未核验的启动脚本'];
      atomicJson(daemon,{});
      observe.mock.mockImplementation(proof=>official.observeResumeHandle(proof));
      await life.schedulePairedRecovery(peer.id,false);
      assert.equal(observe.mock.callCount(),1,'另一份改动必须重新核验');
      assert.equal(store.setting<OwnedModRefresh>(key)?.code,MOD_RESUME_IDENTITY_HOLD);
      assert.deepEqual(binding(),receipt,'当前清单未知时保留原回执');
      unlinkSync(daemon);
      t.mock.timers.tick(30000);
    }else broker.config.claudeCommand=undefined;
    await life.schedulePairedRecovery(peer.id,false);
    assert.equal(observe.mock.callCount(),previousBoot?2:0);
    if(previousBoot)assert.notEqual(binding()?.failure,receipt?.failure,'重新核验后登记新输入的回执');
    else assert.deepEqual(binding(),receipt,'补交账本不重写归属');
    assert.equal(store.setting<OwnedModRefresh>(key)?.code,'claude_mod_launch_failed');
    assert.equal(broker.managedRecovery.get(peer.id)?.launchPark,undefined);
    assert.equal(broker.managedRecovery.get(peer.id)?.state,'pending');
    assert.equal(f.starts.length,1,'核对和交回本身不提交启动');
  }
});

test('已提交的同一 Linux worker 明确失败后沿用普通恢复额度',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),launchId=randomUUID();
  f.adapter.wake=async(peer,_endpoint,_signal,claim,affinity)=>{
    await claim?.(undefined,launchId);f.starts.push({peer,affinity});
    const filename=claudeChildFile(f.broker.home,peer.id);mkdirSync(path.dirname(filename),{recursive:true});
    atomicJson(filename,{version:1,launchId,peerId:peer.id,sessionId:peer.sessionId,
      configHome:f.broker.home,cwd:peer.cwd,address:'测试 worker',phase:'failed',hasSession:true,updatedAt:Date.now(),executable:'原 Claude',profileId:'原启动配置'});
    throw new BridgeError('claude_child_failed','原生 worker 明确失败');
  };
  await f.giveOutcome('unavailable');await f.pump();await f.pump();
  const incident=f.broker.managedRecovery.get(f.peer.id)!;
  assert.equal(incident.state,'pending');assert.equal(incident.attempts.length,0);assert.equal(f.starts.length,1);
});

test('明确启动失败后，三成员房间按原有恢复额度接回原会话，旧 Mod 也可继续使用',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),wake=f.seedLaunch,discover=f.adapter.discover.bind(f.adapter);
  const privateFailure='普通恢复的内部 SDK 诊断';
  let recoveredEpoch=0,monotonicOffset=0,reachable=true;
  const probe=f.adapter.probe.bind(f.adapter),monotonic=performance.now.bind(performance);
  t.mock.method(performance,'now',()=>monotonic()+monotonicOffset);
  f.adapter.probe=async(...args)=>reachable?probe(...args):{state:'unknown',reasons:[],checked_at:Date.now()};
  f.adapter.wake=async(...args)=>{
    if(f.starts.length){
      const firstRecovery=f.starts.length===1;
      await wake(...args);
      if(firstRecovery)throw new BridgeError('cli_error',privateFailure);
      return;
    }
    const proof={version:1 as const,id:randomUUID(),home:f.broker.home,peerId:f.peer.id,configHome:f.broker.home,
      sessionId:f.peer.sessionId!,phase:'intent' as const,createdAt:Date.now(),executable:'原 Claude',profileId:'原启动配置'};
    saveNativeOwnership(proof);
    await wake(...args);
    saveNativeOwnership({...proof,phase:'failed',failure:'明确的启动拒绝'});
    throw new BridgeError('cli_error','明确的启动拒绝');
  };
  f.adapter.discover=async sessionId=>{
    const input=(await discover(sessionId))!;
    const endpoint={...input.endpoint,epoch:'普通恢复 '+ ++recoveredEpoch};
    f.bind({...endpoint,peerId:f.peer.id,seenAt:Date.now(),active:true});
    return{...input,endpoint};
  };
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.state()?.state,'launching');
  await f.pump();
  const incident=f.broker.managedRecovery.get(f.peer.id)!;
  assert.equal(incident.state,'pending');assert.equal(incident.attempts.length,0);
  assert.equal(f.starts.length,1);
  await f.pump();
  assert.equal(f.broker.managedRecovery.get(f.peer.id)?.attempts[0]?.error,privateFailure);
  t.mock.timers.tick(30000);
  await f.pump();await f.pump();
  const recovered=f.broker.managedRecovery.get(f.peer.id)!;
  assert.equal(recovered.id,incident.id);assert.equal(recovered.state,'ready');assert.equal(recovered.attempts.length,2);
  assert.deepEqual(f.starts.map(start=>start.peer.sessionId),[f.peer.sessionId,f.peer.sessionId,f.peer.sessionId]);
  assert.deepEqual(f.starts[1]?.affinity,f.starts[0]?.affinity);
  assert.equal(f.store.endpoint(f.peer.id)?.modRevision,REV);
  assert.equal(f.state()?.hold_code,'claude_mod_update_not_loaded');
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined);
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.stops.length,1);
  assert.equal(f.starts.length,3);
  const preview=await f.broker.dispatch('partner.recover',{actor:f.actor(f.x,'恢复历史'),target_member_id:f.peer.id,action:'preview'});
  assert.ok(!JSON.stringify(preview).includes(privateFailure),'接回会话后历史事故仍不得公开原文');
  const unrelated={...recovered,id:randomUUID(),error:'独立事故的普通诊断',ownedModRefreshProjection:true as const};
  assert.equal(lifecycle(f.broker).publicRecoveryIncident(f.store.peer(f.peer.id),unrelated),unrelated);

  const replaceGeneration=()=>{

    const key='modReloadRestart:'+f.peer.id,refresh=f.store.setting<OwnedModRefresh>(key)!;
    const reused={...f.store.endpoint(f.peer.id)!,procStart:'已退出的旧 Claude 代次'};
    f.store.saveEndpoint(reused);
    f.store.bindings.save({...f.store.bindings.current(f.peer.id)!,procStart:reused.procStart});
    f.bind(reused);
    const stale={...refresh.replacement!,procStart:reused.procStart!};
    f.store.setSetting(key,{...refresh,replacement:stale,servingPriorMod:stale});
  };
  replaceGeneration();
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined);
  await f.pump();
  const interrupted=f.broker.managedRecovery.get(f.peer.id)!;
  assert.equal(f.store.endpoint(f.peer.id),undefined);
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),'permission_restore_unverified');
  assert.equal(interrupted.id,recovered.id);assert.equal(interrupted.state,'pending');
  assert.deepEqual(interrupted.attempts,recovered.attempts);
  assert.equal(f.starts.length,3);
  t.mock.timers.tick(interrupted.nextAt-Date.now());await f.pump();
  assert.equal(f.broker.managedRecovery.get(f.peer.id)?.state,'ready',JSON.stringify(f.broker.managedRecovery.get(f.peer.id)));
  assert.equal(f.store.endpoint(f.peer.id)?.procStart,fixtureNative.startedAt,JSON.stringify(f.store.endpoints(f.peer.id)));
  await f.pump();
  const restored=f.broker.managedRecovery.get(f.peer.id)!;
  assert.equal(restored.id,recovered.id);assert.equal(restored.state,'ready',restored.error);assert.equal(restored.attempts.length,3);
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.peer.id),undefined);
  assert.deepEqual(f.starts.map(start=>start.peer.sessionId),Array(4).fill(f.peer.sessionId));
  assert.equal(f.stops.length,1);

  const observeFor=async(samples:number)=>{
    for(let i=0;i<samples;i++){
      t.mock.timers.tick(8000);monotonicOffset+=8000;
      await f.pump();
    }
  };
  await observeFor(4);
  reachable=false;await observeFor(1);reachable=true;
  await observeFor(4);
  assert.equal(f.broker.managedRecovery.get(f.peer.id)?.state,'ready','可达性中断会重新计算稳定期');
  await observeFor(5);
  assert.equal(f.broker.managedRecovery.get(f.peer.id)?.state,'closed');
  replaceGeneration();await f.pump();
  const later=f.broker.managedRecovery.get(f.peer.id)!;
  assert.notEqual(later.id,restored.id);assert.equal(later.state,'pending');assert.deepEqual(later.attempts,[]);
  assert.equal(f.store.setting<OwnedModRefresh>('modReloadRestart:'+f.peer.id)?.targetRevision,MOD_REVISION);
  assert.equal(f.starts.length,4);assert.equal(f.stops.length,1);
});

test('未知启动的确切代次随后确认已退出时移交恢复，公开状态沿用已知原因和原有下一步',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t,'room'),wake=f.seedLaunch,hostText='外部 SDK 原文不应出现在恢复界面';
  const proof={version:1 as const,id:randomUUID(),home:f.broker.home,peerId:f.peer.id,configHome:f.broker.home,
    sessionId:f.peer.sessionId!,phase:'intent' as const,createdAt:Date.now(),executable:'原 Claude',profileId:'原启动配置'};
  f.adapter.wake=async(...args)=>{
    if(f.starts.length)throw new BridgeError('session_not_found',hostText);
    saveNativeOwnership(proof);
    await wake(...args);
    throw new BridgeError('timeout','上次启动仍未确认');
  };
  await f.giveOutcome('unavailable');await f.pump();
  assert.equal(f.broker.managedRecovery.get(f.peer.id),undefined);
  saveNativeOwnership({...proof,phase:'bound',handle:'已保存回执的启动',
    native:{pid:process.pid,startedAt:'已经退出的替代原生代次'}});
  await f.pump();
  assert.equal(f.broker.managedRecovery.get(f.peer.id)?.state,'pending');
  await f.pump();
  const incident=f.broker.managedRecovery.get(f.peer.id)!;
  assert.equal(incident.state,'blocked');assert.equal(incident.preconditionCode,'session_not_found');
  assert.equal(incident.precondition,hostText,'原恢复引擎继续保存真实诊断');
  assert.equal(incident.attempts.length,0,'前置失败未提交新的普通启动');
  const preview=await f.broker.dispatch('partner.recover',{actor:f.actor(f.x,'恢复预览'),target_member_id:f.peer.id,action:'preview'}) as {recovery:{user_step:string}};
  const publicOutput=JSON.stringify({status:f.broker.status(),preview});
  assert.ok(!publicOutput.includes(hostText));assert.match(preview.recovery.user_step,/另选搭档/);
  assert.equal(f.stops.length,1);assert.equal(f.starts.length,1);
});

for(const revision of [MOD_REVISION,REV])test('后继 Mod 实际权限改变时明确提示检查配置：'+revision,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),old=f.store.endpoint(f.peer.id)!;
  const expected={mode:'default',permission:'prompting' as const,observedAt:Date.now()};
  f.store.saveEndpoint({...old,nativePermission:expected});
  await f.giveOutcome('unavailable');await f.pump();f.publishCurrent();
  const replacement=f.store.endpoint(f.peer.id)!;
  f.store.saveEndpoint({...replacement,modRevision:revision,nativePermission:{...expected,mode:'bypassPermissions',permission:'bypass'}});
  await f.pump();
  assert.equal(f.state()?.hold_code,'claude_mod_permission_changed');
  assert.match(f.state()?.user_step??'',/\/config/);
  assert.match(f.state()?.status_text?.en??'',/Tell the user:/);
  assert.doesNotMatch(f.state()?.status_text?.zh??'',/继续确认/);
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
  assert.equal(f.state()?.state,'verifying');assert.match(f.state()?.reason??'',/还没确认重启后的 Claude 的权限和消息接收设置/);
  assert.equal(f.broker.managedRecovery.get(f.peer.id),undefined);
  assert.equal(pendingOwnedModLaunch(f.store,f.peer.id)?.launchOutcomeUnknown,undefined);
  assert.match(f.state()?.user_step??'',new RegExp('claude stop '+fixtureHandle));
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

test('更新等待理由在 CLI 和 Mod 中使用同一文案，原生错误正文不离开内部账本',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=backgroundFixture(t),hostText='不透明的原生 SDK 正文，可能包含工程内容或凭据';
  f.adapter.release=async()=>{throw new BridgeError('session_busy',hostText);};
  await f.giveOutcome('unavailable');await f.pump();
  const cli=f.broker.status(f.actor(f.x,'用户状态')),global=f.broker.status(),current=f.store.endpoint(f.peer.id)!;
  const mod=await (f.broker as any).modRead(f.actor(f.peer,'Mod 状态'),'status',{
    sessionId:f.peer.sessionId,native:{pid:current.pid,procStart:current.procStart},revision:REV},current.epoch);
  const issue=mod.integrationIssues.find((row:{code:string})=>row.code==='claude_mod_restart');
  assert.equal(f.state()?.hold_code,'session_busy');
  assert.match(issue.model_message,/The original background may still have work or approvals pending/);
  for(const output of [formatStatus(cli),formatGlobalStatus(global),issue.human_message]){
    assert.match(output,/后台 Claude 可能还在工作或等审批/);
    assert.ok(!output.includes(hostText));
  }
  assert.ok(!JSON.stringify({cli,global,mod}).includes(hostText));
  assert.equal(f.store.setting<{reason:string}>('modReloadRestart:'+f.peer.id)?.reason,hostText);
});

test('后台更新失败只公开已核验的状态、已知原因和一个下一步',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const hostText='来自 SDK 的不透明工程正文';
  for(const failure of ['unrecognized SDK code','session_not_found'] as const){
    const f=backgroundFixture(t);
    if(failure==='session_not_found')f.adapter.preflightRestart=async()=>{throw new BridgeError(failure,hostText);};
    else{
      const wake=f.seedLaunch;
      f.adapter.wake=async(...args)=>{await wake(...args);throw new BridgeError(failure,hostText);};
    }
    await f.giveOutcome('unavailable');await f.pump();
    if(failure!=='session_not_found'){
      assert.equal(f.state()?.hold_code,'claude_mod_restart_pending');
      t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);await f.pump();
    }
    const status=f.state();
    if(failure==='session_not_found'){
      assert.equal(status?.state,'failed');
      assert.match(status.reason??'',/本次没有停止后台 Claude。在原配置目录里找不到这个 Claude 会话/);
      assert.equal(status.user_step,undefined);
      assert.match(status.status_text?.zh??'',/找不到它的会话记录.*不会为更新而重启它.*继续用现在的插件工作/);
      assert.doesNotMatch(status.status_text?.zh??'',/下次启动|doctor/);
      assert.match(status.status_text?.en??'',/session history is missing.*will not restart it.*keeps working with its current plugin/);
    }else{
      const incident=lifecycle(f.broker).recoveryStatus(f.store.peer(f.peer.id));
      assert.equal(status,undefined);assert.equal(incident?.state,'unknown');
      assert.match(incident?.user_step??'',/nxbridge status/);
    }
    const exposed=JSON.stringify({cli:f.broker.status(),events:f.store.events(0)});
    assert.ok(!exposed.includes(hostText));assert.ok(!exposed.includes('unrecognized SDK code'));
    assert.equal(f.store.peer(f.peer.id).launchFailure,undefined);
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
  assert.ok(get(),'明确未执行的结果打断了之前的连续未确认');
  report({kind:'reserve',completed_at:now+4});report({kind:'unknown',completed_at:now+4});
  assert.equal(get(),undefined,'只有连续未确认消耗上限');
  assert.equal(reloadOutcome(store,'c',REV)?.kind,'unconfirmed_limit');
  assert.notEqual(reloadAction(store,'c',{scope:'新窗口代次',since},REV,now)?.attemptId,attemptId);
  assert.equal(reloadOutcome(store,'c',REV),undefined,'新窗口能正常重载同一版');
});

test('插件重载等待已核验的阻塞项，每个结束边界只记录一次且不消耗自动机会',()=>{
  const store=memory(),since=1_000_000,now=since+MOD_RELOAD_STABLE_MS,peer={id:'c',owner:'user' as const,sessionId:'session'};
  const {attemptId}=reloadAction(store,peer.id,evidence(since),REV,now)!;
  const report=(update:ReloadUpdate)=>recordReloadAttempt(store,peer.id,attemptId,REV,evidence(since),now,update);
  const copy=()=>reloadStatusView(store,peer,evidence(since),REV,false).integrationReloadOutcome?.human_message;
  report({kind:'blocked',completed_at:now,blocker:'subagent'});report({kind:'blocked',completed_at:now,blocker:'subagent'});
  assert.match(copy()!,/要等后台子代理结束/);
  report({kind:'blocked',completed_at:now+1,blocker:'unknown'});assert.doesNotMatch(copy()!,/\/reload-plugins/);
  report({kind:'blocked',completed_at:now+2,blocker:'workflow'});
  assert.match(copy()!,/要等后台工作流结束.*空闲时输入 \/reload-plugins/);
  assert.doesNotMatch(reloadStatusView(store,{...peer,owner:'nxbridge'},evidence(since),REV,false).integrationReloadOutcome!.human_message!,/\/reload-plugins/);
  assert.equal(reloadAction(store,peer.id,evidence(since),REV,now)?.attemptId,attemptId);
  report({kind:'reserve',completed_at:now+3});report({kind:'executed',completed_at:now+3});
  assert.match(copy()!,/插件已重载/);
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
    f.store.updatePeer(f.c.id,{owner:'nxbridge'});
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
