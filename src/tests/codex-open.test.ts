import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {preparePartnerOpen,launchCodex} from '../hosts/launch.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {processIdentity} from '../process/process.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {overrideEnvironment} from './support/environment.js';
import {temporary} from './support/temporary.js';

const approval='plugin contents changed; hook approval required';
for(const tty of [true,false])test('打开 Claude 的等待覆盖协调与启动，慢速请求只提交一次：'+(tty?'交互终端':'非交互终端'),async t=>{
  const home=temporary(t);await ensureHome(home);const identity=await processIdentity(process.pid);
  const descriptor=Object.getOwnPropertyDescriptor(process.stderr,'isTTY'),lines:string[]=[];
  Object.defineProperty(process.stderr,'isTTY',{configurable:true,value:tty});
  t.after(()=>{if(descriptor)Object.defineProperty(process.stderr,'isTTY',descriptor);else Reflect.deleteProperty(process.stderr,'isTTY');});
  t.mock.method(process.stderr,'write',(chunk:any)=>{lines.push(String(chunk));return true;});
  let entered!:()=>void,release!:()=>void,requests=0,settled=false;
  const reached=new Promise<void>(resolve=>entered=resolve),ready=new Promise<void>(resolve=>release=resolve);
  const server=await listenBroker(home,async(method)=>{
    if(method==='open'){requests++;entered();await ready;return{peer:{id:'chosen',sessionId:'same'},handle:'original',leaseId:'lease'};}
    if(method==='ping')return{pid:process.pid};
    return{};
  });t.after(()=>server.close());
  t.mock.timers.enable({apis:['setTimeout']});
  const work=preparePartnerOpen('claude',{peer_id:'chosen'},{pid:identity.pid,procStart:identity.startedAt},home);
  void work.then(()=>{settled=true;},()=>{settled=true;});
  try{
    await reached;t.mock.timers.tick(3000);
    assert.equal(lines.filter(line=>line.includes('正在等待后台 Claude')).length,tty?1:0);
    t.mock.timers.tick(40001);await Promise.resolve();
    assert.equal(settled,false,'协调等待之后的启动不能被旧的四十秒客户端预算截断');
    release();const result=await work;assert.equal(result.leaseId,'lease');assert.equal(requests,1);
    t.mock.timers.tick(90000);
    assert.equal(lines.filter(line=>line.includes('正在等待后台 Claude')).length,tty?1:0);
  }finally{release();t.mock.timers.reset();}
});

function managed(t:TestContext,trust:'trusted'|'required'|'unknown'='trusted',fault=true){
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,configHome:f.broker.home});
  t.mock.method((f.broker as any).hookTrust,'check',async()=>trust);
  if(fault)f.broker.pairAnomalies.integration(f.store.peer(f.x.id),{hookError:approval});
  return{...f,pair,open:(refused?:unknown)=>f.broker.dispatch('open',{host:'codex',peer_id:f.x.id,...(refused?{hook_restart_refused:refused}:{})}) as Promise<any>};
}

test('已信任但需重启的空闲后台先返回精确目标，不提前建立接管或启动模型',async t=>{
  const f=managed(t),result=await f.open();
  const {runtime,...target}=result.hookRestart;
  assert.deepEqual(target,{peer_id:f.x.id,pair_id:f.pair.id,session_id:'x'});
  assert.equal(runtime.epoch,f.store.endpoint(f.x.id)!.epoch);
  assert.equal(f.store.setting('takeover:'+f.x.id),undefined);
  assert.equal(f.codex.ensured,0);assert.equal(f.codex.created.length,0);assert.equal(f.codex.delivered.length,0);
});

test('当前原生 hook 完成事件的失败能够归属后台并进入打开前刷新',async t=>{
  const f=managed(t,'trusted',false),endpoint=f.store.endpoint(f.x.id)!;
  f.store.saveEndpoint({...endpoint,runtimeId:'native-runtime'});
  f.codex.emit('native',{address:endpoint.address,runtime:{runtimeId:'native-runtime',pid:endpoint.pid,procStart:endpoint.procStart},message:{method:'hook/completed',params:{threadId:'x',run:{source:'plugin',sourcePath:'nxbridge/hooks',status:'failed',entries:[{kind:'error',text:approval}]}}}});
  const result=await f.open();assert.equal(result.hookRestart.runtime.runtimeId,'native-runtime');assert.equal(result.hookRestart.session_id,'x');
  assert.equal(f.store.setting('takeover:'+f.x.id),undefined);assert.equal(f.codex.ensured,0);
});

test('无法归属的故障和复用地址的旧代次不能借后续超时变成当前信任故障',async t=>{
  const f=managed(t,'trusted',false),endpoint=f.store.endpoint(f.x.id)!;
  f.store.saveEndpoint({...endpoint,runtimeId:'current-runtime'});
  f.broker.pairAnomalies.integration(f.store.peer(f.x.id),{hookError:approval,hookRuntime:null});
  const emit=(runtimeId:string,error:string)=>f.codex.emit('native',{address:endpoint.address,runtime:{runtimeId,pid:endpoint.pid,procStart:endpoint.procStart},message:{method:'hook/completed',params:{threadId:'x',run:{source:'plugin',sourcePath:'nxbridge/hooks',status:'failed',entries:[{kind:'error',text:error}]}}}});
  emit('old-runtime',approval);emit('current-runtime','hook timed out after 3s');
  const evidence=f.broker.pairAnomalies.evidence(f.store.peer(f.x.id));
  assert.equal(evidence.hookError,undefined);assert.equal(evidence.hookRuntime,undefined);assert.equal(evidence.hookTimeouts?.count,1);
  const result=await f.open();assert.equal(result.hookRestart,undefined);assert.ok(result.leaseId);
  await f.broker.dispatch('open.return',{peer_id:f.x.id,session_id:'x',lease_id:result.leaseId,foreground_outcome:'not_started'});
});

test('故障证据在暂时存在多个端点时仍按原后台读取，不抛出路由歧义',t=>{
  const f=managed(t),endpoint=f.store.endpoint(f.x.id)!;
  f.store.saveEndpoint({...endpoint,address:'unix://other',epoch:'other',active:true});
  assert.throws(()=>f.store.endpoint(f.x.id),{code:'ambiguous_endpoint'});
  f.broker.pairAnomalies.integration(f.store.peer(f.x.id),{turn:true});
  assert.equal(f.broker.pairAnomalies.evidence(f.store.peer(f.x.id)).hookError,approval);
});

test('不完整重启的暂停也不能通过刷新用的重启入口绕过',async t=>{
  const f=managed(t);f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'restart_incomplete'});
  await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:f.x.id,preserve_pause:true}),{code:'session_busy',restartPhase:'before_stop'});
  assert.equal(f.store.peer(f.x.id).pauseReason,'restart_incomplete');assert.equal(f.codex.ensured,0);
});

for(const condition of ['required','unknown','busy','needsHuman','user'] as const)test('普通接管仍可用于未信任、未知、忙碌、审批和用户窗口：'+condition,async t=>{
  const f=managed(t,condition==='required'||condition==='unknown'?condition:'trusted');
  if(condition==='busy'||condition==='needsHuman')f.store.updatePeer(f.x.id,{state:condition});
  if(condition==='user')f.store.updatePeer(f.x.id,{owner:'user'});
  const result=await f.open();assert.equal(result.hookRestart,undefined);assert.equal(result.peer.sessionId,'x');
  if(result.leaseId)await f.broker.dispatch('open.return',{peer_id:f.x.id,session_id:'x',lease_id:result.leaseId,foreground_outcome:'not_started'});
  assert.equal(f.codex.ensured,0);assert.equal(f.codex.created.length,0);
});

test('停止前拒绝只允许接回原代次，不能借旧回执跳过另一个后台的刷新',async t=>{
  const f=managed(t),first=await f.open(),runtime=first.hookRestart.runtime;
  await assert.rejects(f.open({...runtime,epoch:'another-generation'}),{code:'session_changed'});
  assert.equal(f.store.setting('takeover:'+f.x.id),undefined);
  const result=await f.open(runtime);assert.equal(result.hookRestart,undefined);assert.ok(result.leaseId);
  assert.equal(result.endpoint.epoch,runtime.epoch);
  await f.broker.dispatch('open.return',{peer_id:f.x.id,session_id:'x',lease_id:result.leaseId,foreground_outcome:'not_started'});
});

for(const reason of ['interrupted','restart_incomplete',undefined] as const)test('刷新只接纳用户中断的暂停，且不因重启恢复投递：'+reason,async t=>{
  const f=managed(t);f.store.updatePeer(f.x.id,{state:'paused',pauseReason:reason});
  const mail=f.store.accept(f.pair,f.c,'由用户恢复后再投递','paused-mail');
  const first=await f.open();
  if(reason==='interrupted'){
    assert.ok(first.hookRestart);
    (f.codex as any).restart=async(peer:any,endpoint:any,guard:()=>void,options:any)=>{
      guard();options.onStopSubmitted();
      f.codex.emit('disconnected',endpoint.address);f.codex.emit('runtimeStopped',endpoint);
      f.store.adopt(peer.id,registration('codex','x',{state:'ready',endpoint:{...endpoint,address:'unix://fresh',epoch:'fresh',runtimeId:'fresh'}}));
      return{endpoint:'unix://fresh',oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol',reasoningEffort:'xhigh'}};
    };
    const target={peer_id:f.x.id,pair_id:f.pair.id,session_id:'x'};
    await f.broker.dispatch('codex.restart',{...target,expected_runtime:first.hookRestart.runtime,preserve_pause:true});
    await f.broker.pump();
    const opened=await f.broker.dispatch('open',{host:'codex',...target}) as any;
    assert.equal(opened.hookRestart,undefined);assert.ok(opened.leaseId);
    await f.broker.dispatch('open.return',{peer_id:f.x.id,session_id:'x',lease_id:opened.leaseId,foreground_outcome:'not_started'});
  }else{
    assert.equal(first.hookRestart,undefined);assert.ok(first.leaseId);
    await f.broker.dispatch('open.return',{peer_id:f.x.id,session_id:'x',lease_id:first.leaseId,foreground_outcome:'not_started'});
  }
  await f.broker.pump();assert.equal(f.store.peer(f.x.id).state,'paused');assert.equal(f.store.peer(f.x.id).pauseReason,reason);
  assert.equal(f.store.message(mail.id).state,'accepted');assert.equal(f.store.message(mail.id).attempts,0);assert.equal(f.codex.delivered.length,0);
  if(reason==='interrupted'){
    await f.broker.dispatch('resume',{peer_id:f.x.id});await f.broker.pump();
    assert.equal(f.store.message(mail.id).state,'contextObserved');assert.equal(f.store.message(mail.id).attempts,1);
  }
});

test('明确成员的打开和重启不受同会话旧记录影响',async t=>{
  const f=managed(t);f.store.savePeer({...f.store.peer(f.x.id),id:randomUUID(),state:'offline'});
  const target={peer_id:f.x.id,pair_id:f.pair.id,session_id:'x'},opened=await f.broker.dispatch('open',{host:'codex',...target}) as any;
  assert.equal(opened.hookRestart.peer_id,f.x.id);
  assert.equal((await f.broker.dispatch('codex.restart.target',target) as any).peer_id,f.x.id);
  await assert.rejects(f.broker.dispatch('codex.restart.target',{session_id:'x'}),{code:'ambiguous_context'});
});

test('暂停窗口探测与受控重启交错时，旧进程退出不能抹掉暂停',async t=>{
  const f=managed(t);f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'interrupted'});
  let entered!:()=>void,release!:()=>void;
  const ready=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
  const probe=t.mock.method((f.broker as any).runtimeHealth,'probeRuntime',async()=>{entered();await gate;return{state:'blocked',nativeState:'dead'};});
  const pending=(f.broker as any).syncPendingWindows(new Set([f.x.id]));await ready;
  const finish=(f.broker as any).memberLifecycle.beginRestart(f.x.id);
  try{
    release();await pending;await (f.broker as any).syncPendingWindows(new Set([f.x.id]));
    assert.equal(probe.mock.callCount(),1);assert.equal(f.store.peer(f.x.id).state,'paused');assert.equal(f.store.peer(f.x.id).pauseReason,'interrupted');
    assert.ok(f.store.endpoint(f.x.id)?.active);
  }finally{release();finish();}
});

test('用户恢复撞上已决定暂缓的投递检查时，合并唤醒后继续投递一次',async t=>{
  const f=managed(t);f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'interrupted'});
  const mail=f.store.accept(f.pair,f.c,'用户恢复后立即投递','resume-pump');
  const lifecycle=(f.broker as any).memberLifecycle,recover=lifecycle.schedulePairedRecovery.bind(lifecycle);
  let first=true,entered!:()=>void,release!:()=>void;
  const ready=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
  t.mock.method(lifecycle,'schedulePairedRecovery',async(id:string,queued:boolean)=>{
    if(id===f.x.id&&first){first=false;entered();await gate;return false;}
    return recover(id,queued);
  });
  const running=f.broker.pump();await ready;
  try{await f.broker.dispatch('resume',{peer_id:f.x.id});release();await running;}
  finally{release();}
  assert.equal(f.store.message(mail.id).state,'contextObserved');assert.equal(f.store.message(mail.id).attempts,1);assert.equal(f.codex.delivered.length,1);
});

test('投递检查结算间隙的新唤醒仍等待自己触发的检查完成',async t=>{
  const f=managed(t,'trusted',false);f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'interrupted'});
  const mail=f.store.accept(f.pair,f.c,'结算间隙收到的恢复','settlement-resume'),pumpOnce=(f.broker as any).pumpOnce.bind(f.broker);
  let first=true,queued!:Promise<void>,entered!:()=>void;
  const requested=new Promise<void>(resolve=>entered=resolve);
  t.mock.method(f.broker as any,'pumpOnce',async()=>{
    if(first){
      first=false;queueMicrotask(()=>queueMicrotask(()=>{f.store.updatePeer(f.x.id,{state:'ready'});queued=f.broker.pump();entered();}));return;
    }
    await pumpOnce();
  });
  const initial=f.broker.pump();await requested;await Promise.all([initial,queued]);
  assert.equal(f.store.message(mail.id).state,'contextObserved');assert.equal(f.store.message(mail.id).attempts,1);
});

test('投递检查失败后不循环重试，后续请求仍能正常唤醒',async t=>{
  const f=managed(t,'trusted',false),mail=f.store.accept(f.pair,f.c,'失败后的新检查','pump-recovery'),pumpOnce=(f.broker as any).pumpOnce.bind(f.broker);
  let calls=0,release!:()=>void;
  const gate=new Promise<void>(resolve=>release=resolve);
  t.mock.method(f.broker as any,'pumpOnce',async()=>{if(++calls===1){await gate;throw new BridgeError('isolated_failure','隔离的投递检查失败');}await pumpOnce();});
  const initial=f.broker.pump(),queued=f.broker.pump();release();await Promise.all([initial,queued]);
  assert.equal(calls,1);assert.equal(f.store.message(mail.id).attempts,0);assert.ok(f.store.faults.status().some(fault=>fault.stage==='pump'));
  await f.broker.pump();assert.equal(f.store.message(mail.id).state,'contextObserved');assert.equal(f.store.message(mail.id).attempts,1);
});

test('同会话重新启动后的旧故障及迟到旧事件不能重启健康的新后台',async t=>{
  const f=managed(t),old=f.store.endpoint(f.x.id)!;assert.ok((await f.open()).hookRestart);
  f.store.deactivate(f.x.id);f.store.saveEndpoint({...old,address:'fresh',epoch:'fresh',runtimeId:'fresh',procStart:'fresh',active:true,seenAt:Date.now()});
  const fresh=f.store.endpoint(f.x.id)!;
  f.codex.emit('native',{address:old.address,message:{method:'hook/completed',params:{threadId:'x',run:{source:'plugin',sourcePath:'nxbridge/hooks',status:'failed',entries:[{kind:'error',text:approval}]}}}});
  await (f.broker as any).runtimeHealth.waitForIdle();
  const result=await f.open();assert.equal(result.hookRestart,undefined);assert.equal(result.endpoint.epoch,fresh.epoch);
  assert.equal(f.broker.pairAnomalies.evidence(f.store.peer(f.x.id)).hookTrustIssue,undefined);
  await f.broker.dispatch('open.return',{peer_id:f.x.id,session_id:'x',lease_id:result.leaseId,foreground_outcome:'not_started'});
  f.codex.emit('disconnected',old.address);
  assert.equal(f.store.peer(f.x.id).state,'ready');assert.equal(f.store.endpoint(f.x.id)!.epoch,fresh.epoch);
});

for(const state of ['busy','clear'] as const)test('拒绝回执在忙碌或故障消失后也不能接入另一代后台：'+state,async t=>{
  const f=managed(t),first=await f.open(),old=f.store.endpoint(f.x.id)!;
  f.store.deactivate(f.x.id);f.store.saveEndpoint({...old,epoch:'changed',runtimeId:'changed',active:true,seenAt:Date.now()});
  if(state==='busy')f.store.updatePeer(f.x.id,{state:'busy'});else f.broker.pairAnomalies.integration(f.store.peer(f.x.id),{hook:true});
  await assert.rejects(f.open(first.hookRestart.runtime),{code:'session_changed'});assert.equal(f.store.setting('takeover:'+f.x.id),undefined);
});

test('第一阶段后台换代后停止前拒绝；daemon 路由不进入自动刷新',async t=>{
  const f=managed(t),first=await f.open(),old=f.store.endpoint(f.x.id)!;
  f.store.deactivate(f.x.id);f.store.saveEndpoint({...old,epoch:'changed',runtimeId:'changed',active:true,seenAt:Date.now()});
  const target={peer_id:f.x.id,pair_id:f.pair.id,session_id:'x',expected_runtime:first.hookRestart.runtime,preserve_pause:true};
  await assert.rejects(f.broker.dispatch('codex.restart',target),(error:any)=>{assert.equal(error.code,'session_changed');assert.equal(error.restartPhase,'before_stop');return true;});
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,daemon:{address:'daemon'}});
  f.broker.pairAnomalies.integration(f.store.peer(f.x.id),{hookError:approval});
  const opened=await f.open();assert.equal(opened.hookRestart,undefined);assert.ok(opened.leaseId);
  await f.broker.dispatch('open.return',{peer_id:f.x.id,session_id:'x',lease_id:opened.leaseId,foreground_outcome:'not_started'});
});

test('并发预检结束后只保留一个重启预约，拒绝回执不能绕过进行中的重启',async t=>{
  const f=managed(t),staged=await f.open();let readers=0,calls=0,ready!:()=>void,releaseRead!:()=>void,entered!:()=>void,finish!:()=>void;
  const both=new Promise<void>(resolve=>ready=resolve),readGate=new Promise<void>(resolve=>releaseRead=resolve),active=new Promise<void>(resolve=>entered=resolve),nativeGate=new Promise<void>(resolve=>finish=resolve);
  t.mock.method(f.broker as any,'refreshCodexSubagents',async()=>{if(++readers===2)ready();await readGate;});
  (f.codex as any).restart=async(peer:any,endpoint:any,guard:()=>void,options:any)=>{
    if(++calls>1)throw new BridgeError('duplicate_restart','不应有第二次停止');
    entered();await nativeGate;guard();options.onStopSubmitted();
    f.store.adopt(peer.id,registration('codex','x',{state:'ready',endpoint:{...endpoint,address:'fresh',epoch:'fresh',runtimeId:'fresh'}}));
    return{endpoint:'fresh',oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol'}};
  };
  const target={peer_id:f.x.id,pair_id:f.pair.id,session_id:'x',expected_runtime:staged.hookRestart.runtime,preserve_pause:true};
  const first=f.broker.dispatch('codex.restart',target),second=f.broker.dispatch('codex.restart',target).catch(error=>error);
  try{
    await both;releaseRead();const rejected=await second;assert.ok(rejected instanceof BridgeError);
    assert.equal(rejected.code,'restart_in_progress');assert.equal((rejected as BridgeError&{restartPhase?:string}).restartPhase,'before_stop');await active;
    await assert.rejects(f.open(staged.hookRestart.runtime),{code:'restart_in_progress'});
    assert.equal(f.store.setting('takeover:'+f.x.id),undefined);assert.equal(calls,1);
  }finally{releaseRead();finish();await Promise.allSettled([first,second]);}
});

test('两个阶段之间另一个窗口接手时，既不停止后台也不产生第二个租约',async t=>{
  const f=managed(t),staged=await f.open(),other=await f.open(staged.hookRestart.runtime),identity=await processIdentity(process.pid);
  (f.broker as any).takeovers.claim(f.x.id,other.leaseId,{pid:identity.pid,procStart:identity.startedAt});
  await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:f.x.id,expected_runtime:staged.hookRestart.runtime,preserve_pause:true}),(error:any)=>{
    assert.equal(error.code,'foreground_active');assert.equal(error.restartPhase,'before_stop');return true;
  });
  await assert.rejects(f.open(staged.hookRestart.runtime),{code:'foreground_active'});
  assert.equal(f.store.setting<any>('takeover:'+f.x.id)?.id,other.leaseId);assert.equal(f.codex.ensured,0);
});

for(const change of ['session','busy'] as const)test('磁盘检查期间重新核对发生变化的会话和忙碌状态：'+change,async t=>{
  const f=managed(t);let release!:()=>void,entered!:()=>void;
  const waiting=new Promise<void>(resolve=>entered=resolve),ready=new Promise<void>(resolve=>release=resolve);
  t.mock.method((f.broker as any).hookTrust,'check',async()=>{entered();await ready;return'trusted';});
  const opening=f.open();await waiting;f.store.updatePeer(f.x.id,change==='session'?{sessionId:'changed'}:{state:'busy'});release();
  if(change==='session'){
    await assert.rejects(opening,{code:'session_changed'});assert.equal(f.store.setting('takeover:'+f.x.id),undefined);
  }else{
    const result=await opening;assert.equal(result.hookRestart,undefined);assert.ok(result.leaseId);
    await f.broker.dispatch('open.return',{peer_id:f.x.id,session_id:'x',lease_id:result.leaseId,foreground_outcome:'not_started'});
  }
});

for(const outcome of ['success','preflight','before_stop','stored_before_stop','after_stop','unknown','bootstrap','user','changed'] as const)test('客户端按原目标刷新并打开，只有明确停止前拒绝才继续接管：'+outcome,{skip:outcome==='bootstrap'&&process.platform!=='win32'},async t=>{
  const home=temporary(t);await ensureHome(home);const identity=await processIdentity(process.pid);
  const runtime={mode:'app-server',address:'ws://127.0.0.1:9001',epoch:'original',runtimeId:'original-runtime',pid:2147483647,procStart:'original-generation'};
  const target={peer_id:'chosen',pair_id:'pair',session_id:'same'},calls:string[]=[],messages:string[]=[],requestIds:string[]=[];
  t.mock.method(process.stderr,'write',(chunk:any)=>{messages.push(String(chunk));return true;});
  const server=await listenBroker(home,async(method,params:any)=>{
    calls.push(method);
    if(method==='ping')return{pid:process.pid};
    if(method==='shutdown')return{};
    if(method==='open'){
      requestIds.push(params.request_id);
      if(calls.filter(name=>name==='open').length===1)return{hookRestart:{...target,runtime}};
      if(outcome==='changed')throw new BridgeError('session_changed','后台代次发生变化');
      for(const [key,value] of Object.entries(target))assert.equal(params[key],value);
      assert.deepEqual(params.hook_restart_refused,outcome==='success'?undefined:runtime);
      return{peer:{id:'chosen',sessionId:'same'},endpoint:{address:outcome==='success'?'fresh':runtime.address},leaseId:'lease'};
    }
    if(method==='codex.restart.target'){
      assert.deepEqual(params,{...target,expected_runtime:runtime,preserve_pause:true});
      if(outcome==='preflight')throw new BridgeError('session_busy','原生任务仍在运行');
      if(outcome==='user')return{owner:'user',...target,text:'会话已由用户窗口管理，请在原窗口恢复'};
      return{owner:'nxbridge',...target,runtime:{pid:2147483647,procStart:'gone'},broker:{pid:process.pid,generation:'broker',windowsIndependent:outcome!=='bootstrap'}};
    }
    if(method==='codex.restart'){
      for(const [key,value] of Object.entries(target))assert.equal(params[key],value);
      assert.deepEqual(params.expected_runtime,runtime);assert.equal(params.preserve_pause,true);
      if(outcome==='before_stop')throw Object.assign(new BridgeError('subagent_active','子代理仍在工作'),{restartPhase:'before_stop'});
      if(outcome==='after_stop')throw new BridgeError('restart_incomplete','停止后尚未恢复');
      if(outcome==='unknown'||outcome==='stored_before_stop')throw new DeliveryError('timeout','重启结果尚未确认',true);
      return{text:'原会话已恢复'};
    }
    if(method==='codex.restart.result'){
      if(outcome==='stored_before_stop')throw Object.assign(new BridgeError('timeout','确定尚未停止原会话'),{operation:'codex.restart',restartPhase:'before_stop'});
      throw new BridgeError('restart_result_unknown','原请求结果不可确认');
    }
    throw Error('意外的方法 '+method);
  });t.after(()=>server.close());
  const work=preparePartnerOpen('codex',{pair_id:'pair'},{pid:identity.pid,procStart:identity.startedAt},home);
  if(outcome==='changed'){
    await assert.rejects(work,{code:'session_changed',message:'后台 Codex 刚换了运行时，请重新运行同一条命令。'});
    assert.equal(calls.filter(name=>name==='open').length,2);
  }else if(outcome==='after_stop'||outcome==='unknown'){
    await assert.rejects(work,{code:outcome==='after_stop'?'restart_incomplete':'restart_unconfirmed'});
    assert.equal(calls.filter(name=>name==='open').length,1);
  }else{
    const result=await work;assert.equal(result.peer.sessionId,'same');assert.equal(calls.filter(name=>name==='open').length,2);
  }
  assert.equal(calls.filter(name=>name==='codex.restart').length,['preflight','bootstrap','user'].includes(outcome)?0:1);
  assert.equal(new Set(requestIds).size,1);
  assert.equal(messages.filter(line=>line.includes('先按原会话重启后台 Codex')).length,1);
});

for(const outcome of ['success','before_stop','after_stop','unknown'] as const)test('托管 resume 在重复会话记录下保留原目标，并区分停止前后结果：'+outcome,async t=>{
  const f=fixture(t),home=f.broker.home,sessionId=randomUUID(),memberId=f.x.id,pairId=f.store.pair(f.c.id,f.x.id).id,runtimeId=randomUUID();
  f.store.updatePeer(memberId,{sessionId,owner:'nxbridge',state:'ready'});
  f.store.savePeer({...f.store.peer(memberId),id:randomUUID(),state:'offline'});
  await ensureHome(home);const identity=await processIdentity(process.pid),calls:string[]=[],argumentsFile=path.join(home,'arguments.json'),claimed=path.join(home,'claimed');
  const binary=path.join(home,'native.mjs');
  writeFileSync(binary,`import{writeFileSync,existsSync}from'node:fs';if(process.argv.includes('--version')){console.log('codex-cli 0.170.0');process.exit(0);}writeFileSync(${JSON.stringify(argumentsFile)},JSON.stringify(process.argv.slice(2)));const timer=setInterval(()=>{if(existsSync(${JSON.stringify(claimed)})){clearInterval(timer);process.exit(0);}},25);setTimeout(()=>process.exit(3),10000).unref();`,'utf8');
  writeFileSync(path.join(home,'config.json'),JSON.stringify({codexHome:home,codexBinary:binary}),'utf8');
  const restore=overrideEnvironment({NXBRIDGE_HOME:home,CODEX_HOME:home});t.after(restore);
  const originalAddress='unix://'+path.join(home,'unavailable.sock').replaceAll('\\','/');
  saveManagedRuntime(home,{id:runtimeId,peerId:memberId,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:originalAddress,authenticatedLoopback:false,
    pid:identity.pid,procStart:identity.startedAt,configHome:home,createdAt:Date.now()});
  const original={mode:'app-server',address:originalAddress,epoch:runtimeId,runtimeId,pid:identity.pid,procStart:identity.startedAt},fresh='unix://'+path.join(home,'fresh.sock').replaceAll('\\','/');
  const server=await listenBroker(home,async(method,params:any)=>{
    calls.push(method);if(method==='ping')return{pid:process.pid};
    if(method==='shutdown')return{};
    if(method==='hosting.resolve'){assert.equal(params.session_id,sessionId);return{endpoint:original.address,member_id:memberId,owner:'nxbridge'};}
    if(method==='open'){
      assert.equal(params.session_id,sessionId);
      assert.equal((f.broker as any).targetPair(params).id,pairId);
      if(calls.filter(name=>name==='open').length===1)return{hookRestart:{peer_id:memberId,pair_id:pairId,session_id:sessionId,runtime:original}};
      assert.equal(params.session_id,sessionId);assert.equal(params.pair_id,pairId);assert.equal(params.peer_id,memberId);
      assert.deepEqual(params.hook_restart_refused,outcome==='before_stop'?original:undefined);
      return{peer:{id:memberId,sessionId,cwd:home},endpoint:{mode:'app-server',address:outcome==='before_stop'?originalAddress:fresh,configHome:home},leaseId:'wrapper-lease'};
    }
    if(method==='codex.restart.target'){
      assert.equal((f.broker as any).restartTarget(params).peer.id,memberId);
      assert.deepEqual(params.expected_runtime,original);assert.equal(params.preserve_pause,true);
      return{owner:'nxbridge',peer_id:memberId,pair_id:pairId,session_id:sessionId,broker:{pid:process.pid,generation:'broker',windowsIndependent:true}};
    }
    if(method==='codex.restart'){
      assert.equal((f.broker as any).restartTarget(params).peer.id,memberId);assert.equal(params.session_id,sessionId);
      if(outcome==='before_stop')throw Object.assign(new BridgeError('subagent_active','子代理仍在工作'),{restartPhase:'before_stop'});
      if(outcome==='after_stop')throw new BridgeError('restart_incomplete','停止后尚未恢复');
      if(outcome==='unknown')throw new DeliveryError('timeout','结果尚未确认',true);
      return{text:'原会话已恢复',restarted:true};
    }
    if(method==='codex.restart.result')throw new BridgeError('restart_result_unknown','原请求结果不可确认');
    if(method==='open.claim'){assert.equal(params.session_id,sessionId);writeFileSync(claimed,'claimed','utf8');return{};}
    if(method==='open.return'){assert.equal(params.lease_id,'wrapper-lease');return{returned:true};}
    throw Error('意外的方法 '+method);
  });t.after(()=>server.close());
  const work=launchCodex(['resume',sessionId]);
  if(outcome==='after_stop'||outcome==='unknown'){
    await assert.rejects(work,{code:outcome==='after_stop'?'restart_incomplete':'restart_unconfirmed'});
    assert.equal(existsSync(argumentsFile),false);assert.equal(calls.filter(method=>method==='open').length,1);assert.equal(calls.includes('open.claim'),false);
  }else{
    assert.equal(await work,0);
    const args=JSON.parse(readFileSync(argumentsFile,'utf8')) as string[];
    assert.deepEqual(args.slice(0,4),['--remote',outcome==='before_stop'?originalAddress:fresh,'--cd',home]);assert.deepEqual(args.slice(-2),['resume',sessionId]);
    assert.equal(calls.filter(method=>method==='open').length,2);assert.ok(calls.indexOf('codex.restart')<calls.indexOf('open.claim'));assert.ok(calls.includes('open.return'));
  }
  assert.equal(calls.filter(method=>method==='codex.restart').length,1);
});
