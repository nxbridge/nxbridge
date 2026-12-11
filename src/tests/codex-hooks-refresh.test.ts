import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync,writeFileSync,appendFileSync,readFileSync,existsSync,symlinkSync} from 'node:fs';
import {CodexHooks} from '../broker/lifecycle/codex-hooks.js';
import {RoomFormation} from '../broker/rooms/formation.js';
import {CodexHookTrust,type HookTrust} from '../hosts/codex/codex-hook-trust.js';
import {captureCodexHookRefresh,publishCodexHookRefresh,codexHookRefreshRecords} from '../hosts/codex/codex-hook-refresh.js';
import {CodexUserHookGenerations} from '../hosts/codex/codex-user-hook-generations.js';
import {managedMarker} from '../install/installation.js';
import {commitCache,recoverSetup} from '../install/setup-journal.js';
import {saveManagedRuntime,removeManagedRuntime,runtimeFor} from '../hosts/managed-runtimes.js';
import {codexRuntimeRoute} from '../hosts/codex/codex-lineage.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {CodexNativeWorkError,type CodexNativeWorkBlocker} from '../shared/codex-native-work.js';
import {hookPairIssues} from '../broker/pairing/pair-anomalies.js';
import {processIdentity} from '../process/process.js';
import {createHash} from 'node:crypto';
import {atomicJson,readJson,sameDirectory} from '../shared/files.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import type {Endpoint,Peer} from '../types.js';
import {fixture as brokerFixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';
import {rememberOwnedChild,releaseOwnedProcess} from '../process/owned-processes.js';
import {ownedProcessState} from '../process/process-stop.js';
import {hookRefreshIssueMessage} from '../hosts/codex/codex-hook-text.js';

function fixture(t:TestContext){const value=brokerFixture(t);return{...value,home:value.broker.home};}

function cache(home:string){mkdirSync(path.join(home,'plugins','cache','nxbridge-local','nxbridge','local'),{recursive:true});}
function native(f:ReturnType<typeof fixture>,peer:Peer,configHome=f.home){
  f.store.updatePeer(peer.id,{owner:'nxbridge',cwd:configHome,state:'ready'});
  const old=f.store.endpoint(peer.id);if(old)f.store.deactivate(peer.id,old.epoch);
  const id=randomUUID(),endpoint={...old!,seenAt:(old?.seenAt??0)+1,active:true,peerId:peer.id,mode:'app-server' as const,address:'unix://'+id,epoch:id,runtimeId:id,pid:2147482000,procStart:id,configHome};
  f.store.saveEndpoint(endpoint);
  saveManagedRuntime(f.home,{id,kind:'owned',owner:managedMarker(f.home),state:'ready',peerId:peer.id,sessionId:peer.sessionId!,endpoint:endpoint.address,pid:endpoint.pid,procStart:endpoint.procStart,configHome,createdAt:1,dedicated:true});
  return endpoint;
}
function harness(t:TestContext){
  const f=fixture(t);cache(f.home);native(f,f.x);f.store.pair(f.c.id,f.x.id);
  let trustValue:HookTrust='trusted',nativeReady=true,nativeProgress=0,now=0,pump:Promise<void>|undefined;
  let controller:CodexHooks;
  const jobs=new Set<Promise<void>>(),requests=new Set<string>(),calls:{peerId:string;endpoint:Endpoint}[]=[];
  const trust=new CodexHookTrust(async()=>trustValue);
  const hooks={
    paused:()=>false,enabled:()=>true,autoRefresh:()=>true,servingBuildId:():string|undefined=>undefined,afterPump:()=>pump,inFlight:(requestId:string)=>requests.has(requestId),endpoint:(peer:Peer)=>f.store.endpoint(peer.id),evidence:(peer:Peer)=>f.broker.pairAnomalies.evidence(peer),
    progress:(peer:Peer)=>[peer.state,peer.pauseReason,nativeReady,nativeProgress],workProgress:()=>[nativeReady,nativeProgress],readiness:async(_peer:Peer,_endpoint:Endpoint):Promise<{ready:boolean;progress?:unknown;blocker?:CodexNativeWorkBlocker;error?:string;code?:string}>=>({ready:nativeReady,progress:nativeProgress}),changed:()=>{},
    track:(work:Promise<void>)=>{jobs.add(work);void work.then(()=>jobs.delete(work),()=>jobs.delete(work));},
    restart:async(peer:Peer,endpoint:Endpoint,onRequest:(id:string)=>void):Promise<{restarted?:boolean;text?:string}>=>{
      calls.push({peerId:peer.id,endpoint});onRequest(randomUUID());replace(peer,endpoint);controller.completed(peer);return{restarted:true};
    },
  };
  function replace(peer:Peer,endpoint:Endpoint){const old=runtimeFor(f.home,{id:endpoint.runtimeId})!;removeManagedRuntime(old);return native(f,peer,endpoint.configHome);}
  const create=()=>new CodexHooks(f.store,{...DEFAULT_CONFIG,codexHome:f.home},f.home,trust,hooks,()=>now);
  controller=create();
  const settle=async()=>{while(jobs.size)await Promise.all([...jobs]);};
  const sweep=async()=>{await controller.refresh();await settle();};
  const mark=()=>publishCodexHookRefresh(f.home,captureCodexHookRefresh(f.home,f.home,randomUUID()));
  const add=()=>{const peer=f.store.register(registration('codex',randomUUID(),{cwd:f.home}));native(f,peer);const partner=f.store.register(registration('claude',randomUUID(),{cwd:f.home}));f.store.pair(partner.id,peer.id);return f.store.peer(peer.id);};
  t.after(settle);
  return{...f,trust,hooks,calls,requests,mark,add,replace,settle,sweep,get controller(){return controller;},reload(){controller=create();return controller;},advance(milliseconds:number){now+=milliseconds;},setPump(value:Promise<void>){pump=value;},ready(value:boolean){nativeReady=value;},progress(){nativeProgress++;},setTrust(value:HookTrust){trustValue=value;writeFileSync(path.join(f.home,'config.toml'),value+' '+randomUUID(),'utf8');}};
}

test('状态起点来自最早的 Codex 刷新记录，重试和重载保留旧起点',async t=>{
  const f=harness(t);f.ready(false);
  const first=captureCodexHookRefresh(f.home,f.home,randomUUID());
  assert.ok(Number.isFinite(first.createdAt));
  publishCodexHookRefresh(f.home,first);
  publishCodexHookRefresh(f.home,{...first,id:randomUUID(),createdAt:first.createdAt!+5000});
  await f.sweep();
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.since,first.createdAt);
  f.advance(120_000);f.progress();f.reload();
  await f.sweep();
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.since,first.createdAt);
  const saved=f.store.setting<{entries:[string,{startedAt?:number}][]}>('codexHookRestarts')!;
  for(const [,attempt] of saved.entries)delete attempt.startedAt;
  f.store.setSetting('codexHookRestarts',saved);
  f.advance(120_000);f.progress();f.reload();await f.sweep();
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.since,undefined);
  f.store.setSetting('codexHookRestarts',{version:1,entries:[]});
  const {createdAt:_since,...legacy}=first;
  publishCodexHookRefresh(f.home,{...legacy,id:randomUUID()});
  f.reload();
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.since,undefined);
});

test('离开配对的后台不安排刷新或显示刷新故障，保留旧进程交由回收状态说明',async t=>{
  const f=harness(t);let reads=0;const read=f.hooks.readiness;f.hooks.readiness=async(...args)=>{reads++;return read(...args);};
  const endpoint=f.store.endpoint(f.x.id)!;f.mark();f.store.unpair(f.store.pairFor(f.x.id)!.id);await f.sweep();
  assert.equal(reads,0);assert.equal(f.calls.length,0);assert.deepEqual(f.controller.runtimeIssues([f.x.id]),[]);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  assert.equal(runtimeFor(f.home,{id:endpoint.runtimeId})?.value.pid,endpoint.pid);assert.equal(codexHookRefreshRecords(f.home).length,1);
});

test('已经提交停止但结果未知的旧后台即使离开配对仍保留安全提示和投递保护',async t=>{
  const f=harness(t);f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);f.controller.stopping(requestId);
    f.store.unpair(f.store.pairFor(f.x.id)!.id);throw new DeliveryError('timeout','停止结果未确认',true);
  };
  f.mark();await f.sweep();assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'held');assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
});

test('子代理终端等待不占用投递，普通进度与元数据变化不会重置同一阻塞项退避',async t=>{
  const f=harness(t),blocker:CodexNativeWorkBlocker={kind:'child_terminal',threadId:'child',childName:'检查任务',processId:'opaque-session',itemId:'exec-item',commandName:'unshare',verdict:'unverified'};
  let reads=0,workEpoch=0;Object.assign(f.hooks,{workProgress:()=>workEpoch});
  f.hooks.readiness=async()=>{reads++;return{ready:false,blocker};};f.mark();await f.sweep();
  const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
  assert.equal(issue.state,'blocked');assert.equal(issue.work_blocker?.process_id,'opaque-session');assert.equal(issue.work_blocker?.verdict,'unverified');
  assert.equal(issue.retry_command,undefined);assert.equal(f.controller.deliveryHold(f.x.id),undefined);assert.equal(f.calls.length,0);
  assert.deepEqual(f.controller.formationRuleHold(f.store.peer(f.x.id)),{code:'rules_refresh_unavailable'});
  for(let index=0;index<15;index++){f.progress();f.advance(100);await f.sweep();}
  assert.equal(reads,1);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.work_blocker?.first_observed_at,issue.work_blocker?.first_observed_at);
  f.advance(5000);await f.sweep();assert.equal(reads,2);
  workEpoch++;await f.sweep();assert.equal(reads,3);
  f.hooks.readiness=async()=>({ready:true});workEpoch++;await f.sweep();assert.equal(f.calls.length,1);
});

test('维护订阅失败按代次退避，达到上限后保留诊断并等待明确重启',async t=>{
  const f=harness(t),normalRestart=f.hooks.restart;let attempts=0;
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    attempts++;onRequest(randomUUID());f.progress();
    throw Object.assign(new BridgeError('native_prepare_failed','恢复订阅后的隔离预检失败'),{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true});
  };
  f.mark();await f.sweep();assert.equal(attempts,1);
  for(const cooldown of [5000,10000]){
    const previous:number=attempts;
    f.advance(cooldown-1);f.progress();await f.sweep();assert.equal(attempts,previous,'恢复订阅自身的进度不能绕过退避');
    f.advance(1);f.progress();await f.sweep();assert.equal(attempts,previous+1);
  }
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(issue.state,'held');assert.equal(issue.error_code,'hooks_refresh_retry_limit');assert.equal(issue.maintenance_attempts,3);
  assert.match(issue.retry_command!,/nxbridge restart codex --member/);assert.equal(f.controller.deliveryHold(f.x.id),undefined,'准备失败不冒充停止结果不明');
  const saved=f.store.setting<{version:1;entries:[string,{nativeWork?:CodexNativeWorkBlocker}][]}>('codexHookRestarts')!;
  saved.entries[0]![1].nativeWork={kind:'active',threadId:f.x.sessionId!};
  f.store.setSetting('codexHookRestarts',saved);
  f.reload();f.advance(60*60_000);f.progress();await f.sweep();assert.equal(attempts,3,'协调器重建或普通进度不能补充同代次额度');
  assert.equal(f.controller.formationRuleHold(f.store.peer(f.x.id)).automatic,true,'保留原有的组队决策');
  assert.deepEqual(f.controller.formationRuleHold(f.store.peer(f.x.id),true,undefined,true),{code:'rules_refresh_unavailable'});
  f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'restart_incomplete'});
  const manualFailure=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(manualFailure.error_code,'restart_incomplete');assert.equal(manualFailure.human_message,undefined);
  assert.doesNotMatch(manualFailure.message,/original Codex process keeps running/);
  f.store.updatePeer(f.x.id,{state:'ready',pauseReason:undefined});

  f.hooks.restart=normalRestart;f.controller.completed(f.store.peer(f.x.id));await f.sweep();assert.equal(f.calls.length,1);
});

test('维护曾冷恢复也不把后续忙碌或交接拒绝计成新的冷恢复失败',async t=>{
  const f=harness(t);let attempts=0;
  const codes=['cold_failed','session_busy','handoff_retry','delivery_unsettled'];
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    onRequest('cold-fact-'+attempts);const first=attempts===0,code=codes[attempts++]!;
    throw Object.assign(new BridgeError(code,'隔离的停止前拒绝'),{restartPhase:'before_stop',...(first?{restartMaintenanceResumeSubmitted:true}:{})});
  };
  f.mark();await f.sweep();
  for(const cooldown of [5000,10000,20000]){f.advance(cooldown);f.progress();await f.sweep();}
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(attempts,4);assert.equal(issue.maintenance_attempts,1);assert.notEqual(issue.error_code,'hooks_refresh_retry_limit');
});

for(const kind of ['busy','queue','process','handoff','delivery'] as const)test('维护订阅之后正常等工作不会耗尽故障额度，空闲后仍可自动更新：'+kind,async t=>{
  const f=harness(t),normalRestart=f.hooks.restart;let attempts=0,workProgress=0;
  Object.assign(f.hooks,{workProgress:()=>workProgress});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    onRequest('warm-work-'+(++attempts));
    const error=kind==='queue'?new CodexNativeWorkError('delivery_unsettled','原生仍有排队工作',{kind:'queue',threadId:f.x.sessionId!}):
      Object.assign(new BridgeError(kind==='handoff'?'handoff_retry':kind==='delivery'?'delivery_unsettled':kind==='process'?'runtime_workload_active':'session_busy','等现有工作完成'),
        kind==='process'?{restartBlocker:{pid:91231,procStart:'working-generation'}}:{});
    throw Object.assign(error,{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true});
  };
  f.mark();await f.sweep();
  for(let index=0;index<2;index++){workProgress++;f.advance(10000);f.progress();await f.sweep();}
  assert.equal(attempts,3);assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.maintenance_attempts,undefined);
  assert.notEqual(f.controller.runtimeIssues([f.x.id])[0]?.error_code,'hooks_refresh_retry_limit');
  f.hooks.restart=normalRestart;workProgress++;f.advance(10000);f.progress();await f.sweep();
  assert.equal(f.calls.length,1,'实际工作结束后仍须自动换到新版本');
});

for(const kind of ['probe','terminal','process'] as const)test('维护接续后的未核验故障仍受次数上限约束：'+kind,async t=>{
  const f=harness(t);let attempts=0,workProgress=0;Object.assign(f.hooks,{workProgress:()=>workProgress});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    onRequest('unverified-'+kind+'-'+(++attempts));
    const error=kind==='process'?Object.assign(new BridgeError('runtime_workload_unverified','无法核验进程'),{restartBlocker:{pid:91231,procStart:'unknown-generation'}}):
      new CodexNativeWorkError(kind==='terminal'?'session_busy':'timeout','无法核验原生工作',kind==='terminal'?
        {kind:'root_terminal',threadId:f.x.sessionId!,verdict:'unverified'}:{kind:'unverified',threadId:f.x.sessionId!});
    throw Object.assign(error,{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true});
  };
  f.mark();await f.sweep();
  for(const cooldown of [5000,10000]){workProgress++;f.advance(cooldown);f.progress();await f.sweep();}
  assert.equal(attempts,3);assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.error_code,'hooks_refresh_retry_limit');
  f.reload();workProgress++;f.advance(600000);f.progress();await f.sweep();assert.equal(attempts,3);
});

test('未核验故障回复尚未返回时重建协调器，持久失败只记账一次',async t=>{
  const f=harness(t);let attempts=0,entered!:()=>void,rejectPending!:(error:Error)=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),pending=new Promise<never>((_resolve,reject)=>{rejectPending=reject;});
  const nativeWorkBlocker:CodexNativeWorkBlocker={kind:'unverified',threadId:f.x.sessionId!};
  const failure=()=>Object.assign(new BridgeError('timeout','维护接续后原生探测超时'),{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true,nativeWorkBlocker});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    attempts++;onRequest('cold-retry-'+attempts);
    if(attempts<3)throw failure();entered();return pending;
  };
  f.mark();await f.sweep();f.advance(5000);f.progress();await f.sweep();
  f.advance(10000);f.progress();const running=f.sweep();await started;
  try{
    f.store.event('codex.restart.result',{requestId:'cold-retry-3',error:{code:'timeout',message:'维护接续后原生探测超时',restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true,nativeWorkBlocker}});
    f.reload();await f.controller.refresh();assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.maintenance_attempts,3);
    f.reload();await f.controller.refresh();assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.maintenance_attempts,3);assert.equal(attempts,3);
  }finally{rejectPending(failure());await running;}
});

test('第三次维护若停止结果不明，优先显示真实停止故障而不是额度用尽',async t=>{
  const f=harness(t);let attempts=0;
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    attempts++;onRequest('cold-stop-'+attempts);
    throw Object.assign(new BridgeError(attempts<3?'native_prepare_failed':'restart_incomplete','隔离的维护失败'),
      {restartMaintenanceResumeSubmitted:true,...(attempts<3?{restartPhase:'before_stop'}:{})});
  };
  f.mark();await f.sweep();for(const wait of [5000,10000]){f.advance(wait);f.progress();await f.sweep();}
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(issue.state,'held');assert.equal(issue.error_code,'restart_incomplete');assert.equal(issue.maintenance_attempts,2);
  assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');assert.doesNotMatch(issue.message,/original process retained/);
});

test('原生快照之后因新任务中止，不借自身历史变化重新触发停止预检',async t=>{
  const f=harness(t),blocker:CodexNativeWorkBlocker={kind:'child_terminal',threadId:'child',processId:'pending',verdict:'unverified'};
  Object.assign(f.hooks,{workProgress:()=>0});
  let reads=0,writes=0;f.hooks.readiness=async()=>{reads++;return{ready:true};};
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);writes++;f.progress();
    throw Object.assign(new CodexNativeWorkError('session_busy','子代理后台终端尚未结束',blocker),{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();assert.equal(writes,1);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  for(let index=0;index<10;index++){f.progress();f.advance(100);await f.sweep();}
  assert.equal(reads,1);assert.equal(writes,1);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'blocked');
});

for(const kind of ['active','queue'] as const)test('正常轮次和队列只等待空闲，持续多久都不生成故障通知：'+kind,async t=>{
  const f=harness(t);f.hooks.readiness=async()=>({ready:false,blocker:{kind,threadId:'child'}});f.mark();await f.sweep();
  f.advance(10*60_000);await f.sweep();
  const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
  assert.equal(issue.state,'waiting_idle');assert.equal(issue.retry_command,undefined);assert.doesNotMatch(issue.message,/没法确认|核验不了/);
  assert.equal(hookPairIssues([issue])[0]!.tier,1);assert.equal(hookPairIssues([issue])[0]!.settleMs,undefined);
  assert.equal(f.controller.deliveryHold(f.x.id),undefined);assert.equal(f.calls.length,0);
  const busy=f.store.updatePeer(f.x.id,{state:'busy'});
  assert.deepEqual(f.controller.formationRuleHold(busy),{code:'waiting_rules',automatic:true,restart:true});
});

test('同一托管 Codex 原生忙碌可排队，普通等待空闲状态不能充当原生证据',async t=>{
  const f=harness(t),busy=f.store.updatePeer(f.x.id,{state:'busy'});
  f.mark();await f.sweep();
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.state,'waiting_idle');
  assert.deepEqual(f.controller.formationRuleHold(busy),{code:'rules_session_unverified'});
  Object.assign(f.hooks,{nativeActive:()=>true});
  assert.deepEqual(f.controller.formationRuleHold(busy),{code:'waiting_rules',automatic:true,restart:true});
  assert.equal(f.calls.length,0);
  f.store.updatePeer(f.x.id,{state:'ready'});await f.sweep();
  assert.equal(f.calls.length,1);
});

test('可信的当前 Codex 载体可等待自然规则回执，缺失或失去信任时不能使用',async t=>{
  const f=harness(t),peer=f.store.peer(f.x.id),endpoint=f.store.endpoint(peer.id)!;
  await f.sweep();
  assert.deepEqual(f.controller.formationRuleHold(peer),{code:'rules_session_unverified'});
  assert.deepEqual(f.controller.formationRuleHold(peer,false,endpoint),{code:'waiting_rules',automatic:true});
  f.setTrust('required');await f.sweep();
  assert.deepEqual(f.controller.formationRuleHold(peer,false,endpoint),{code:'rules_hook_trust_required'});
  assert.equal(f.calls.length,0);
});

for(const verdict of ['trusted','unknown'] as const)test(`已确认扩员等待协调器冷启动的原生信任结算：${verdict}`,async t=>{
  const f=harness(t),peer=f.store.updatePeer(f.x.id,{state:'busy'});
  f.mark();Object.assign(f.hooks,{nativeActive:()=>true});await f.sweep();
  let controller=f.controller,adopted=false;
  const binding=f.store.bindings.current(f.c.id),actor={host:'claude' as const,memberId:f.c.id,sessionId:f.c.sessionId!,callId:'cold-formation',
    formationCapability:2 as const,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  const formation=new RoomFormation(f.store,{
    policies:()=>['claude','codex','agy'].map(host=>({host:host as Peer['host'],installed:true,enabled:true,canAttach:false,canCreate:true})),
    observe:async()=>({complete:true,candidates:[]}),supportsRoom:()=>true,rulesAdopted:member=>member.id!==peer.id||adopted,
    rulesHold:(member,queued)=>controller.formationRuleHold(member,queued),authorizeNative:()=>assert.fail('自动扩员无需表单'),
    withRosterChange:async(_ids,work)=>work(),reserve:()=>{},acceptDraft:()=>assert.fail('扩员没有草稿'),committed:()=>{},
  });
  const plan=await formation.prepare(actor);
  assert.equal((await formation.submit(actor,plan)).status,'queued');
  let entered!:()=>void,finish!:(value:HookTrust)=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),probe=new Promise<HookTrust>(resolve=>{finish=resolve;});
  const coldTrust=new CodexHookTrust(async()=>{entered();return probe;});
  controller=new CodexHooks(f.store,{...DEFAULT_CONFIG,codexHome:f.home},f.home,coldTrust,f.hooks);
  await formation.advance(()=>true);
  assert.equal(formation.inspect(actor,plan.plan_id).status,'queued','刷新账本和信任缓存尚未建立');
  const refreshing=controller.refresh();await started;
  await formation.advance(()=>true);
  assert.equal(formation.inspect(actor,plan.plan_id).status,'queued','信任检查已出发，等它结算');
  finish(verdict);await refreshing;await f.settle();
  await formation.advance(()=>true);
  assert.equal(formation.inspect(actor,plan.plan_id).status,verdict==='trusted'?'queued':'blocked');
  if(verdict==='trusted'){
    adopted=true;await formation.advance(()=>true);
    assert.equal(formation.inspect(actor,plan.plan_id).status,'committed');
  }
});

for(const code of ['profile_unavailable','restart_profile_unverified','history_not_persisted'])test('配置或历史核验失败不借快照自身变化重启循环，同一进展仅重试一次：'+code,async t=>{
  const f=harness(t),normalRestart=f.hooks.restart;let writes=0,workEpoch=0,fail=true;
  Object.assign(f.hooks,{workProgress:()=>workEpoch});
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    if(!fail)return normalRestart(peer,endpoint,onRequest);
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);writes++;f.progress();
    const error=code==='history_not_persisted'?new CodexNativeWorkError(code,'快照之后无法核验完整配置',{kind:'unverified',threadId:'child'}):new BridgeError(code,'快照之后无法核验完整配置');
    throw Object.assign(error,{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();assert.equal(writes,1);
  for(let index=0;index<10;index++){f.progress();f.advance(100);await f.sweep();}
  assert.equal(writes,1);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  f.advance(5000);await f.sweep();assert.equal(writes,2);
  for(let index=0;index<4;index++){f.progress();f.advance(60000);await f.sweep();}
  assert.equal(writes,2,'只读重查不能把自身落盘变化当作又一次快照的许可');
  const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;assert.equal(issue.state,'blocked');assert.equal(issue.error_code,code);assert.match(issue.message,/快照之后无法核验完整配置/);
  fail=false;workEpoch++;await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.controller.runtimeIssues([f.x.id]).length,0);
});

test('单次阶段预算不足不会留下永久预约，下一次正常只读重查在故障通知稳定期前完成刷新',async t=>{
  const f=harness(t);let reads=0;f.hooks.readiness=async()=>++reads===1?{ready:false,blocker:{kind:'unverified',threadId:'child'},code:'timeout',error:'阶段预算不足'}:{ready:true};
  f.mark();await f.sweep();assert.equal(f.calls.length,0);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  f.advance(5000);await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.controller.runtimeIssues([f.x.id]).length,0);
});

for(const condition of ['message','question'] as const)test('快照之后被消息或问题挡住，条件解除无需新轮次就重新检查：'+condition,async t=>{
  const f=harness(t),pair=f.store.pair(f.c.id,f.x.id),normalRestart=f.hooks.restart;
  const production=(f.broker as any).codexHooks.hooks;Object.assign(f.hooks,{workProgress:production.workProgress});
  let attempts=0,cleared=false,messageId:string|undefined;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    if(cleared)return normalRestart(peer,endpoint,onRequest);
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);attempts++;f.progress();
    if(attempts===1){
      if(condition==='message'){
        messageId=f.store.accept(pair,f.c,'等待结算的输入','semantic-progress').id;f.store.claim(messageId);f.store.transition(messageId,'runtimeQueued');
      }
      else f.broker.questions.create(pair,f.x,{host:'codex',sessionId:'x',callId:'semantic-question'},
        {questions:[{header:'选择',id:'q',question:'请选择',options:[{label:'甲',description:'甲'},{label:'乙',description:'乙'}]}]});
    }
    throw Object.assign(new BridgeError(condition==='message'?'delivery_unsettled':'question_pending','等待输入结算'),{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();f.advance(5000);await f.sweep();assert.equal(attempts,2);
  cleared=true;if(messageId)f.store.transition(messageId,'contextObserved');else f.broker.questions.cancelPeer(f.x.id);
  await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.controller.runtimeIssues([f.x.id]).length,0);
});

test('快照之前的根历史等待仍能由落盘进度解除，不等待无关的新轮次',async t=>{
  const f=harness(t),normalRestart=f.hooks.restart;let attempts=0,complete=false;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    if(complete)return normalRestart(peer,endpoint,onRequest);
    onRequest(randomUUID());attempts++;throw Object.assign(new BridgeError('history_not_persisted','末轮还没写完'),{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();f.advance(5000);await f.sweep();assert.equal(attempts,2);
  complete=true;f.progress();await f.sweep();assert.equal(f.calls.length,1);
});

test('没有状态事件的配置或尾部记录修复由长期重查发现，期间不恢复快照循环',async t=>{
  const f=harness(t),normalRestart=f.hooks.restart;let attempts=0,complete=false;
  Object.assign(f.hooks,{workProgress:()=>0});
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    if(complete)return normalRestart(peer,endpoint,onRequest);
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);attempts++;f.progress();
    throw Object.assign(new BridgeError('restart_profile_pending_tail','尾部记录还没写完'),{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();f.advance(5000);await f.sweep();assert.equal(attempts,2);
  complete=true;f.advance(60000);await f.sweep();assert.equal(f.calls.length,0);assert.equal(attempts,2);
  f.advance(10*60_000);await f.sweep();assert.equal(f.calls.length,1);
});

test('一次短暂的只读核验失败不会清掉快照重试上限',async t=>{
  const f=harness(t);let attempts=0;Object.assign(f.hooks,{workProgress:()=>0});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);attempts++;f.progress();
    throw Object.assign(new BridgeError('profile_unavailable','配置尚未完整'),{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();f.advance(5000);await f.sweep();assert.equal(attempts,2);
  f.hooks.readiness=async()=>({ready:false,blocker:{kind:'unverified',threadId:'child'},code:'timeout',error:'短暂预算不足'});
  f.advance(10000);await f.sweep();f.hooks.readiness=async()=>({ready:true});
  f.advance(20000);await f.sweep();f.advance(40000);await f.sweep();assert.equal(attempts,2);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
});

test('快照自身短暂进程不断换号并退出不会重置失败退避或再次开始快照循环',async t=>{
  const f=harness(t);let attempts=0;Object.assign(f.hooks,{workProgress:()=>0});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);attempts++;f.progress();
    throw Object.assign(new BridgeError('runtime_workload_active','短暂进程仍未退出'),{restartPhase:'before_stop',restartBlocker:{pid:2147483000+attempts,procStart:'synthetic-process'}});
  };
  f.mark();await f.sweep();for(let index=0;index<5;index++){f.advance(100);await f.sweep();}assert.equal(attempts,1);
  f.advance(5000);await f.sweep();assert.equal(attempts,2);
  for(const delay of [10000,20000,40000,60000]){f.advance(delay);await f.sweep();}assert.equal(attempts,2);
});

test('停止前等待不显示正在重启，提交停止后才显示且结果不明继续保护消息',async t=>{
  const f=harness(t);let entered!:()=>void,finish!:()=>void,requestId='';
  const started=new Promise<void>(resolve=>entered=resolve),waiting=new Promise<void>(resolve=>finish=resolve);
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{requestId=randomUUID();onRequest(requestId);entered();await waiting;throw new DeliveryError('timeout','停止结果未确认',true);};
  f.mark();await f.controller.refresh();await started;
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'waiting_idle');assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  f.controller.committing(requestId);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'waiting_idle');assert.equal(f.controller.deliveryHold(f.x.id),'restart_in_progress');
  f.controller.stopping(requestId);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'restarting');
  finish();await f.settle();assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'held');assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
});

for(const condition of ['intact','old_broker_alive','generation_changed','profile_unreadable','stop_submitted','pruned_request'] as const)test('停止前预约接班只在原代次完整且未提交停止时解除占用：'+condition,async t=>{
  const f=harness(t),identity=await processIdentity(process.pid),endpoint={...f.store.endpoint(f.x.id)!,pid:identity.pid,procStart:identity.startedAt},requestId=randomUUID();
  f.store.saveEndpoint(endpoint);const runtime=runtimeFor(f.home,{id:endpoint.runtimeId})!.value;saveManagedRuntime(f.home,{...runtime,state:condition==='pruned_request'?'starting':'ready',pid:identity.pid,procStart:condition==='generation_changed'?'different':identity.startedAt});
  f.mark();
  f.store.setSetting('codexHookRestarts',{version:1,entries:[[JSON.stringify(codexRuntimeRoute(endpoint)),{peerId:f.x.id,sessionId:f.x.sessionId,source:codexRuntimeRoute(endpoint),configHome:f.home,progress:'old-format',held:true,submitted:true,requestId,...(condition==='stop_submitted'?{phase:'stopping'}:{})}]]});
  f.store.event('codex.restart.requested',{requestId,hooksRefresh:true,peerId:f.x.id,sessionId:f.x.sessionId,expectedRuntime:codexRuntimeRoute(endpoint),brokerPid:condition==='old_broker_alive'?identity.pid:2147483001,brokerGeneration:condition==='old_broker_alive'?identity.startedAt:'old-broker'});
  if(condition==='profile_unreadable')writeFileSync(path.join(f.home,'run','codex-restart-'+createHash('sha256').update(f.x.id).digest('hex')+'.json'),'{损坏的停止凭据','utf8');
  f.hooks.readiness=async()=>({ready:false,blocker:{kind:'child_terminal',threadId:'child',processId:'fixture-terminal',verdict:'unverified'}});
  f.reload();await f.sweep();assert.equal(f.calls.length,0);
  if(condition==='pruned_request'){
    assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
    const db=(f.store as unknown as {db:import('node:sqlite').DatabaseSync}).db;
    db.prepare("DELETE FROM events WHERE type='codex.restart.requested' AND json_extract(data,'$.requestId')=?").run(requestId);
    saveManagedRuntime(f.home,{...runtimeFor(f.home,{id:runtime.id})!.value,state:'ready'});f.reload();await f.sweep();
  }
  if(condition==='intact'||condition==='pruned_request'){
    assert.equal(f.controller.deliveryHold(f.x.id),undefined);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'blocked');
    assert.equal(f.store.restartRequest(requestId)?.error?.restartPhase,'before_stop');
  }else assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  assert.equal(f.store.endpoint(f.x.id)?.pid,identity.pid);assert.equal(f.store.peer(f.x.id).sessionId,'x');
});

test('配置目录巡检不等 hook 失败，按目录合并告警并列出用户原会话命令',async t=>{
  const f=fixture(t),controller=(f.broker as any).codexHooks;cache(f.home);
  f.store.updatePeer(f.x.id,{cwd:f.home});f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,configHome:f.home});
  const second=f.store.register(registration('codex','manual-second',{cwd:f.home,endpoint:{mode:'embedded',address:'',epoch:'manual-second',pid:2147483001,procStart:'manual-second',configHome:f.home}}));
  const otherHome=temporary(t);cache(otherHome);f.store.register(registration('codex','other-config',{cwd:otherHome,endpoint:{mode:'embedded',address:'',epoch:'other-config',pid:process.pid,procStart:'test',configHome:otherHome}}));
  const homeAlias=path.join(temporary(t),'config-alias');symlinkSync(f.home,homeAlias,process.platform==='win32'?'junction':'dir');
  f.store.register(registration('codex','manual-config-alias',{cwd:f.home,endpoint:{mode:'embedded',address:'',epoch:'manual-config-alias',pid:2147483002,procStart:'manual-alias',configHome:homeAlias}}));
  let reads=0;t.mock.method((f.broker as any).hookTrust,'read',async(configHome:string)=>{reads++;return sameDirectory(configHome,f.home)?'required':'trusted';});
  await controller.refresh();await(f.broker as any).runtimeHealth.waitForIdle();
  const issues=(f.broker.status() as any).capabilities.integrationIssues.filter((issue:any)=>issue.scope==='config');
  assert.equal(reads,2);assert.equal(issues.length,1);assert.ok(sameDirectory(issues[0].config_home,f.home));
  const commands=issues[0].user_windows.map((window:any)=>window.resume_command) as string[];
  assert.ok(commands.every(command=>command.includes(f.home)&&command.includes('CODEX_HOME')));
  assert.deepEqual(commands.map(command=>command.slice(command.indexOf('codex resume '))).sort(),['codex resume manual-config-alias','codex resume manual-second','codex resume x']);
  assert.equal(f.broker.pairAnomalies.evidence(f.x).hookError,undefined);assert.equal(f.broker.pairAnomalies.evidence(second).hookError,undefined);

  const pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.c.id)!,revision='fixture-scope';
  f.store.saveEndpoint({...endpoint,modRevision:revision});
  const binding=f.store.bindings.current(f.c.id)!;
  const actor={host:'claude' as const,memberId:f.c.id,sessionId:'c',callId:'scope',binding:{key:binding.key,epoch:binding.epoch}};
  const read=()=> (f.broker as any).modRead(actor,'status',{
    sessionId:'c',native:{pid:endpoint.pid,procStart:endpoint.procStart},revision,
  },endpoint.epoch);
  const windowSessions=(view:any)=>view.integrationIssues.flatMap((issue:any)=>issue.user_windows??[]).map((row:any)=>row.session_id);
  const legacy=await read();
  assert.ok(windowSessions(legacy).includes('manual-second'),'两人快速状态仍列出同一 Codex 配置目录的其他旧窗口');
  f.broker.enableRooms();
  const g=f.store.register(registration('agy','scope-gemini'));
  f.store.rooms.promotePair(pair.id,g.id,f.store.rooms.room(pair.id)!.revision);
  const room=f.broker.status(actor) as any;
  assert.deepEqual(windowSessions(room),['x'],'房间状态只展开房间里的旧窗口');
  assert.ok(!(await read()).integrationIssues.some((issue:any)=>issue.user_windows?.length));
});

test('缓存内容真正改变才标记原代次，安装恢复重放不追加后来创建的后台',async t=>{
  const f=harness(t),source=path.join(f.home,'marketplace','plugins','codex'),target=path.join(f.home,'plugins','cache','nxbridge-local','nxbridge','local');
  for(const root of [source,target]){mkdirSync(path.join(root,'.codex-plugin'),{recursive:true});atomicJson(path.join(root,'.codex-plugin','plugin.json'),{name:'nxbridge'});atomicJson(path.join(root,'runtime.json'),{home:f.home});}
  writeFileSync(path.join(source,'guide.md'),'新版完整指南','utf8');writeFileSync(path.join(target,'guide.md'),'旧版指南','utf8');
  const original=f.store.endpoint(f.x.id)!.runtimeId;
  await assert.rejects(commitCache(f.home,'codex',f.home,source,target,step=>{if(step==='cache:codex:hook-refresh')throw Error('记录发布后中断');}),/记录发布后中断/);
  const recorded=codexHookRefreshRecords(f.home);assert.equal(recorded.length,1);assert.deepEqual(recorded[0]!.value.runtimes.map(runtime=>runtime.id),[original]);
  f.add();await recoverSetup(f.home);assert.deepEqual(codexHookRefreshRecords(f.home),recorded);assert.equal(existsSync(path.join(f.home,'setup-pending.json')),false);
  await commitCache(f.home,'codex',f.home,source,target);assert.deepEqual(codexHookRefreshRecords(f.home),recorded);
});

test('用户窗口记录损坏仅报告诊断，不阻止已有后台的安全自动刷新',async t=>{
  const f=harness(t),file=new CodexUserHookGenerations(f.home).ledgerPath;
  writeFileSync(file,'损坏的用户窗口测试账本','utf8');
  f.mark();await f.sweep();
  assert.equal(f.calls.length,1);
  const issue=f.controller.configIssues().find(value=>'reason'in value&&value.reason==='user_records_invalid');
  assert.ok(issue);assert.equal(issue.tier,1);assert.equal(issue.file,file);
  assert.equal(readFileSync(file,'utf8'),'损坏的用户窗口测试账本');
});

test('信任前不重启，忙碌与原生后台任务结束后才按原会话刷新，标记不会循环',async t=>{
  const f=harness(t);f.mark();f.setTrust('required');await f.sweep();assert.equal(f.calls.length,0);
  f.setTrust('trusted');f.store.updatePeer(f.x.id,{state:'busy'});await f.sweep();assert.equal(f.calls.length,0);
  f.store.updatePeer(f.x.id,{state:'ready'});f.ready(false);await f.sweep();assert.equal(f.calls.length,0);
  f.ready(true);await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.calls[0]!.peerId,f.x.id);assert.equal(codexHookRefreshRecords(f.home).length,0);
  await f.sweep();assert.equal(f.calls.length,1);
});

for(const change of ['leave','rejoin'] as const)test('原生空闲核验期间离开或重入不继承旧成员的自动刷新：'+change,async t=>{
  const f=harness(t),room=f.store.cooperationFor(f.x.id)!;
  f.store.rooms.join(room.id,f.store.placeholder('agy',f.home).id);
  const membership=f.store.cooperationFor(f.x.id)!,readiness=f.hooks.readiness;
  f.mark();f.store.updatePeer(f.x.id,{state:'offline'});
  f.hooks.readiness=async()=>{
    f.store.rooms.leave(room.id,f.x.id);
    if(change==='rejoin')f.store.rooms.join(room.id,f.x.id);
    return{ready:true};
  };
  await f.sweep();assert.equal(f.calls.length,0);
  if(change==='rejoin'){
    assert.notEqual(f.store.cooperationFor(f.x.id)?.membershipId,membership.membershipId);
    f.hooks.readiness=readiness;await f.sweep();assert.equal(f.calls.length,1);
  }else assert.equal(f.store.cooperationFor(f.x.id),undefined);
});

for(const group of [false,true])test('正常卸载的离线后台在当前协作中继续核验空闲，离开后不刷新：'+group,async t=>{
  const f=harness(t);
  if(group){
    const room=f.store.cooperationFor(f.x.id)!;
    f.store.rooms.join(room.id,f.store.placeholder('agy',f.home).id);
    assert.equal(f.store.pairFor(f.x.id),undefined);
  }
  f.mark();f.store.updatePeer(f.x.id,{state:'offline'});f.ready(false);
  await f.sweep();assert.equal(f.calls.length,0);
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.state,'waiting_idle');
  f.ready(true);f.progress();await f.sweep();assert.equal(f.calls.length,1);
  f.mark();f.store.updatePeer(f.x.id,{state:'offline'});
  const room=f.store.cooperationFor(f.x.id)!;
  f.store.rooms.leave(room.id,f.x.id);await f.sweep();
  assert.equal(f.calls.length,1);assert.deepEqual(f.controller.runtimeIssues([f.x.id]),[]);
});

test('重启等待本轮消息泵结束并串行处理多个后台，不等待自己',async t=>{
  const f=harness(t),second=f.add();f.mark();
  let finishPump!:()=>void;f.setPump(new Promise<void>(resolve=>{finishPump=resolve;}));
  let release!:()=>void,active=0,peak=0;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    active++;peak=Math.max(peak,active);f.calls.push({peerId:peer.id,endpoint});onRequest(randomUUID());
    if(peer.id===f.x.id)await new Promise<void>(resolve=>{release=resolve;});
    f.replace(peer,endpoint);f.controller.completed(peer);active--;return{restarted:true};
  };
  await f.controller.refresh();await Promise.resolve();assert.equal(f.calls.length,0);
  finishPump();await new Promise(resolve=>setImmediate(resolve));assert.ok(release);assert.equal(f.calls.length,1);
  release();await f.settle();assert.deepEqual(f.calls.map(call=>call.peerId),[f.x.id,second.id]);assert.equal(peak,1);
});

test('停止前拒绝只在实际历史或信任进展后重试，失效信任不能通过最终门禁',async t=>{
  const f=harness(t);f.mark();const succeed=f.hooks.restart;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    f.calls.push({peerId:peer.id,endpoint});onRequest(randomUUID());throw Object.assign(new BridgeError('history_not_persisted','末轮还没写完'),{restartPhase:'before_stop'});
  };
  await f.sweep();await f.sweep();assert.equal(f.calls.length,1);
  f.hooks.restart=succeed;f.progress();await f.sweep();assert.equal(f.calls.length,2);
  const next=f.store.peer(f.x.id);f.mark();t.mock.method(f.controller,'schedule',()=>{});await f.controller.refresh();f.controller.guard(next,f.store.endpoint(next.id)!);
  f.setTrust('required');assert.doesNotThrow(()=>f.controller.guard(next,f.store.endpoint(next.id)!));
});

for(const rollback of [false,true])test('房间主线程的旧子结果唤醒在历史完成后结算，信息摘要不再卡住自动刷新：'+rollback,async t=>{
  const f=harness(t),pair=f.store.cooperationFor(f.x.id)!;
  f.store.rooms.join(pair.id,f.store.placeholder('agy',f.home).id);
  assert.equal(f.store.cooperationFor(f.x.id)?.kind,'room');
  assert.equal(f.store.pairFor(f.x.id),undefined,'覆盖没有旧配对兼容对象的真实房间');
  const production=(f.broker as any).codexHooks.hooks;
  Object.assign(f.hooks,{progress:production.progress,workProgress:production.workProgress});
  (f.broker as any).codexHooks=f.controller;
  const endpoint=f.store.endpoint(f.x.id)!,file=path.join(f.home,'completed-child-wake.jsonl'),turnId='ended-child-wake';
  const at=Date.now()-2000,row=(payload:unknown,offset:number)=>JSON.stringify({timestamp:new Date(at+offset).toISOString(),type:'event_msg',payload})+'\n';
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:f.x.sessionId}})+'\n'+row({type:'task_started',turn_id:turnId},0),'utf8');
  f.store.setSetting('codexTranscript:'+f.x.id,{sessionId:f.x.sessionId,file});
  const key='codexWake:'+f.x.id,scope=JSON.stringify([pair.id,f.x.sessionId,endpoint.epoch,endpoint.bindingEpoch]);
  f.store.setSetting(key,{scope,anchor:randomUUID(),attempts:1,at,turnId});
  f.broker.deliveryHealth.enqueue(pair.id,f.x.id,{id:'old-restart-summary',kind:'bridge_restart',state:'pending',message:'协调器已重启，旧消息已经检查'});
  let attempts=0,stops=0;
  f.hooks.restart=async(peer,current,onRequest)=>{
    attempts++;const requestId=randomUUID();onRequest(requestId);
    return f.broker.dispatch('codex.restart',{peer_id:peer.id,session_id:peer.sessionId,request_id:requestId,
      hooks_refresh:true,preserve_pause:true,expected_runtime:codexRuntimeRoute(current)}) as Promise<any>;
  };
  (f.codex as any).restart=async(peer:Peer,current:Endpoint,guard:(stage?:'prepare')=>void,options:any)=>{
    guard('prepare');await options.verifyDelivery({id:peer.sessionId,path:file,turns:[]});guard();
    await options.beforeCommit?.();await options.beforeStop?.();guard();options.onStopSubmitted?.();stops++;
    const replacement=f.replace(peer,current);
    return{oldPid:current.pid,pid:replacement.pid,resumed:{model:'gpt-6.1-sol',reasoningEffort:'xhigh'}};
  };
  f.mark();await f.sweep();
  assert.equal(attempts,1);assert.equal(stops,0,'只有空闲状态、没有精确结束证据时不能清除预约');
  assert.equal(f.store.setting<any>(key)?.completed,undefined);
  appendFileSync(file,row({type:'task_complete',turn_id:turnId},1000),'utf8');
  if(rollback)appendFileSync(file,row({type:'thread_rolled_back',num_turns:1},1500),'utf8');
  await f.broker.pump();await f.sweep();
  assert.equal(stops,1,'历史补证推进实际状态后自动刷新，不需要手动重试或改账本');
  assert.equal(f.store.peer(f.x.id).sessionId,f.x.sessionId);
  assert.notEqual(f.store.endpoint(f.x.id)?.epoch,endpoint.epoch);
  assert.equal(f.store.setting<any>(key)?.completed,true);
  assert.equal(f.broker.deliveryHealth.noticeState(pair.id,f.x.id,'old-restart-summary'),'pending','信息提示保留，不伪造投递');
  assert.equal(f.store.events().filter(event=>event.type==='wake.completed').length,1);
});

test('旧运行时已删除而替代会话未核验时，跨协调器重建仍暂停投递与后续重启',async t=>{
  const f=harness(t),second=f.add();f.mark();const succeed=f.hooks.restart;let requestId='';
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    f.calls.push({peerId:peer.id,endpoint});requestId=randomUUID();onRequest(requestId);f.store.event('codex.restart.requested',{requestId});f.controller.requested(requestId);f.requests.add(requestId);f.replace(peer,endpoint);
    throw new DeliveryError('timeout','停止后结果不明',true);
  };
  await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  f.reload();await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  const held=f.controller.runtimeIssues([f.x.id])[0]!;assert.equal(held.state,'held');assert.equal(held.retry_command,'nxbridge restart codex --member '+f.x.id);assert.equal(held.request_id,requestId);
  assert.equal(codexHookRefreshRecords(f.home).length,1);assert.ok(readJson<any>(path.join(f.home,'codex-hook-refresh',codexHookRefreshRecords(f.home)[0]!.value.id+'.json')));
  f.requests.delete(requestId);f.hooks.restart=succeed;await f.sweep();assert.deepEqual(f.calls.map(call=>call.peerId),[f.x.id,second.id]);assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  f.controller.completed(f.store.peer(f.x.id));await f.sweep();assert.equal(f.controller.deliveryHold(f.x.id),undefined);
});

test('目标已变为用户窗口的确定拒绝不会阻塞其他后台，也不暂停该窗口投递',async t=>{
  const f=harness(t),second=f.add();f.mark();const succeed=f.hooks.restart;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    if(peer.id!==f.x.id)return succeed(peer,endpoint,onRequest);
    f.calls.push({peerId:peer.id,endpoint});f.store.updatePeer(peer.id,{owner:'user'});return{restarted:false};
  };
  await f.sweep();assert.deepEqual(f.calls.map(call=>call.peerId),[f.x.id,second.id]);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
});

test('入口字节单独改变时记录旧代次，安装完成后直接用已有信任刷新',async t=>{
  const f=harness(t);let reads=0;t.mock.method(f.trust as any,'read',async()=>{reads++;return'trusted';});
  await f.trust.check(f.home,f.home);
  const state:{managedFiles:{file:string;content:string}[];pendingSetup?:unknown}={managedFiles:[],pendingSetup:{stage:'入口准备中'}};
  const {commitActivation}=await import('../install/setup-journal.js');
  await commitActivation(f.home,state,[{file:path.join(f.home,'bin','code-only.cjs'),content:'// '+managedMarker(f.home)+'\n'}],{owner:managedMarker(f.home),buildId:'new-entry-only',roots:[]},undefined,[f.home]);
  await f.sweep();assert.equal(f.calls.length,0);assert.equal(f.trust.current(f.home,f.home),'trusted');
  assert.throws(()=>f.controller.guard(f.store.peer(f.x.id),f.store.endpoint(f.x.id)!),{code:'setup_pending'});
  delete state.pendingSetup;atomicJson(path.join(f.home,'setup-state.json'),state);await f.sweep();
  assert.equal(f.calls.length,1);assert.equal(reads,1);assert.equal(codexHookRefreshRecords(f.home).length,0);
});

test('确定未重启的回执在协调器重建后释放预约，结果不明仍暂停直接取件',async t=>{
  const f=harness(t);f.mark();let requestId='';
  f.hooks.restart=async(peer,endpoint,onRequest)=>{f.calls.push({peerId:peer.id,endpoint});requestId=randomUUID();onRequest(requestId);f.store.event('codex.restart.requested',{requestId});f.controller.requested(requestId);return{text:'等待原请求核验'};};
  await f.sweep();assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  const pair=f.store.pair(f.c.id,f.x.id),message=f.store.accept(pair,f.c,'仍需保留的正文','held-pickup');
  (f.broker as any).codexHooks=f.reload();t.mock.method(f.broker.profiles,'blocks',()=>false);
  const received=f.broker.receive({host:'codex',sessionId:'x',callId:'held-pickup'}) as any;
  assert.deepEqual(received.messages,[]);assert.equal(received.reason,'restart_incomplete');assert.equal(f.store.message(message.id).state,'accepted');
  assert.equal((f.broker as any).subagentContextAllowed(f.store.peer(f.x.id),false),false);
  f.store.event('codex.restart.result',{requestId,response:{restarted:false}});f.store.updatePeer(f.x.id,{owner:'user'});
  await f.sweep();assert.equal(f.controller.deliveryHold(f.x.id),undefined);assert.equal(f.calls.length,1);
});

test('自动刷新跳过用户窗口、子代理、前台、daemon 与未知原生代次',async t=>{
  for(const kind of ['user','subagent','foreground','daemon','unknown'] as const){
    const f=harness(t);f.mark();
    if(kind==='user')f.store.updatePeer(f.x.id,{owner:'user'});
    if(kind==='subagent')f.store.savePeer({...f.store.peer(f.x.id),kind:'subagent'});
    if(kind==='foreground')f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,mode:'embedded'});
    if(kind==='daemon')f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,daemon:{address:'unix://shared'}});
    if(kind==='unknown')f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,pid:null,procStart:null});
    await f.sweep();assert.equal(f.calls.length,0,kind);
  }
});

test('单个后台的只读核验失败不阻塞其他后台，读取恢复后继续原代次',async t=>{
  const f=harness(t),second=f.add();f.mark();const ready=f.hooks.readiness;let unavailable=true;
  f.hooks.readiness=async(peer,endpoint)=>{if(peer.id===f.x.id&&unavailable)throw new DeliveryError('disconnected','原连接暂时不可读');return ready(peer,endpoint);};
  await f.sweep();assert.deepEqual(f.calls.map(call=>call.peerId),[second.id]);assert.match(f.controller.runtimeIssues([f.x.id])[0]!.error!,/暂时不可读/);
  unavailable=false;f.progress();await f.sweep();assert.deepEqual(f.calls.map(call=>call.peerId),[second.id,f.x.id]);
});

test('活进程阻塞结论只在同一份就绪证据内复用，新进展或精确代次退出后重新核验',async t=>{
  for(const change of ['progress','exit']){
    const f=harness(t);f.mark();
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'}),closed=once(child,'close');
    const owner=await rememberOwnedChild(f.home,child,'host-control');assert.ok(owner);
    t.after(async()=>{await releaseOwnedProcess(owner);await closed;});
    const succeed=f.hooks.restart;
    f.hooks.restart=async(peer,endpoint,onRequest)=>{f.calls.push({peerId:peer.id,endpoint});onRequest(randomUUID());throw Object.assign(new BridgeError('runtime_workload_active','后台 Git 还没有结束'),{restartPhase:'before_stop',restartBlocker:{pid:owner.identity.pid,procStart:owner.identity.startedAt}});};
    await f.sweep();f.advance(60000);f.reload();await f.sweep();assert.equal(f.calls.length,1);
    if(change==='exit'){await releaseOwnedProcess(owner);await closed;}else f.progress();
    f.hooks.restart=succeed;await f.sweep();assert.equal(f.calls.length,2);
    if(change==='progress')assert.equal(await ownedProcessState(owner.identity),'alive');
  }
});

test('自动停止前遇到协调器交接，仍在原会话存活时拒绝，不把交接留到停止后处理',async t=>{
  const f=harness(t),controller=(f.broker as any).codexHooks,trust=(f.broker as any).hookTrust;
  f.store.pair(f.c.id,f.x.id);f.mark();t.mock.method(controller,'schedule',()=>{});t.mock.method(trust,'read',async()=> 'trusted');
  await controller.refresh();let stopSubmitted=false;
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:()=>void,options:any)=>{
    assert.equal(typeof options.beforeStop,'function');await Promise.resolve();(f.broker as any).handoff='draining';
    await options.beforeStop();guard();options.onStopSubmitted();stopSubmitted=true;throw Error('不得执行到这里');
  };
  const peer=f.store.peer(f.x.id),endpoint=f.store.endpoint(f.x.id)!;
  await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:peer.id,session_id:peer.sessionId,expected_runtime:codexRuntimeRoute(endpoint),preserve_pause:true,hooks_refresh:true}),error=>(error as any).code==='handoff_retry'&&(error as any).restartPhase==='before_stop');
  assert.equal(stopSubmitted,false);assert.equal(runtimeFor(f.home,{id:endpoint.runtimeId})!.value.pid,endpoint.pid);
});

test('未发出的预约在重建时释放，已登记但被事件保留策略清掉的请求仍保持暂停',async t=>{
  for(const submitted of [false,true]){
    const f=harness(t);f.mark();f.hooks.restart=async(peer,endpoint,onRequest)=>{
      f.calls.push({peerId:peer.id,endpoint});const requestId=randomUUID();onRequest(requestId);
      if(submitted)f.controller.requested(requestId);
      return{text:'等待核验'};
    };
    await f.sweep();f.hooks.autoRefresh=()=>false;f.reload();
    assert.equal(f.controller.deliveryHold(f.x.id),submitted?'restart_incomplete':undefined);
  }
});

test('旧进程已停止后才开始交接，仍完成已经承诺的同会话恢复',async t=>{
  const f=harness(t),controller=(f.broker as any).codexHooks,trust=(f.broker as any).hookTrust;
  f.store.pair(f.c.id,f.x.id);f.mark();t.mock.method(controller,'schedule',()=>{});t.mock.method(trust,'read',async()=> 'trusted');await controller.refresh();
  let launched=false;
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,_guard:()=>void,options:any)=>{
    await options.beforeStop();options.onStopSubmitted();(f.broker as any).handoff='draining';
    await options.beforeLaunch();launched=true;
    return{oldPid:123,pid:456,endpoint:'replacement',resumed:{model:'原模型',reasoningEffort:'low'},notes:[]};
  };
  const peer=f.store.peer(f.x.id),endpoint=f.store.endpoint(f.x.id)!;
  const result=await f.broker.dispatch('codex.restart',{peer_id:peer.id,session_id:peer.sessionId,expected_runtime:codexRuntimeRoute(endpoint),preserve_pause:true,hooks_refresh:true}) as any;
  assert.equal(launched,true);assert.equal(result.restarted,true);assert.equal(result.session_id,peer.sessionId);
});

test('独立后台不可用时只给 bootstrap，不运行原生就绪检查；恢复能力后继续',async t=>{
  const f=harness(t);f.mark();let reads=0;const ready=f.hooks.readiness;
  f.hooks.readiness=async(...args)=>{reads++;return ready(...args);};f.hooks.autoRefresh=()=>false;
  await f.sweep();assert.equal(f.calls.length,0);assert.equal(reads,0);
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;assert.equal(issue.state,'bootstrap_required');assert.equal(issue.retry_command,'nxbridge bootstrap');
  f.hooks.autoRefresh=()=>true;await f.sweep();assert.equal(f.calls.length,1);
});

test('停止前拒绝会按有界退避重新核验，巡检之间不重复原生 RPC，新进展可立即重试',async t=>{
  const f=harness(t);f.mark();let reads=0,restarts=0,readFailure=false;const ready=f.hooks.readiness;
  f.hooks.readiness=async(...args)=>{reads++;if(readFailure)throw Error('瞬时只读核验失败');return ready(...args);};
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{restarts++;onRequest(randomUUID());throw Object.assign(new BridgeError('native_work_unverified','无法核验原生工作'),{restartPhase:'before_stop'});};
  await f.sweep();await f.sweep();await f.sweep();assert.equal(reads,1);assert.equal(restarts,1);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'blocked');
  f.advance(4999);await f.sweep();assert.equal(reads,1);f.advance(1);await f.sweep();assert.equal(reads,2);assert.equal(restarts,2);
  for(const delay of [10000,20000,40000,60000]){
    f.advance(delay);await f.sweep();assert.equal(restarts,2);
    const readsBefore:number=reads;await f.sweep();assert.equal(reads,readsBefore);
  }
  readFailure=true;f.advance(60000);await f.sweep();readFailure=false;f.advance(60000);await f.sweep();assert.equal(restarts,2);
  f.reload();await f.sweep();assert.equal(restarts,2);f.progress();await f.sweep();assert.equal(restarts,3);
});

test('停止前拒绝保留真实原因，只给人工路径能够绕过的自动核验提供重试命令',async t=>{
  for(const code of ['delivery_unsettled','question_pending','subagent_active','session_busy','native_work_unverified','runtime_workload_active','runtime_workload_unverified','hooks_readiness_unavailable']){
    const f=harness(t);f.mark();
    f.hooks.restart=async(_peer,_endpoint,onRequest)=>{onRequest(randomUUID());throw Object.assign(new BridgeError(code,'拒绝原因：'+code),{restartPhase:'before_stop'});};
    await f.sweep();
    const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
    assert.equal(issue.state,'blocked');assert.equal(issue.error_code,code);assert.match(issue.error!,new RegExp(code));assert.match(issue.message,new RegExp(code));
    const manual=['runtime_workload_active','runtime_workload_unverified','hooks_readiness_unavailable'].includes(code);
    assert.equal(issue.retry_command,manual?'nxbridge restart codex --member '+f.x.id:undefined);
    if(!manual)assert.doesNotMatch(issue.message,/nxbridge restart codex/);
    assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  }
});

test('仍有安装标记的离线路由只等待重连，不要求接管且不提前消费活后台标记',async t=>{
  const f=harness(t);f.mark();
  const original=f.store.endpoint(f.x.id)!;
  f.hooks.endpoint=peer=>(f.broker as any).runtimeEndpoint(peer.id);
  f.store.deactivate(f.x.id,original.epoch);f.store.updatePeer(f.x.id,{state:'offline'});
  await f.sweep();
  const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
  assert.equal(issue.state,'waiting_idle');assert.equal(issue.retry_command,undefined);assert.doesNotMatch(issue.message,/nxbridge open|nxbridge restart/);
  assert.equal(f.calls.length,0);assert.equal(codexHookRefreshRecords(f.home).length,1);
  f.store.saveEndpoint({...original,active:true});f.store.updatePeer(f.x.id,{state:'ready'});
  await f.sweep();assert.equal(f.calls.length,1);assert.equal(codexHookRefreshRecords(f.home).length,0);
});

test('重启未完成且没有活动路由时保留接管恢复命令，不给必然缺少端点的重启命令',async t=>{
  const f=harness(t);f.mark();
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{onRequest(randomUUID());throw new BridgeError('restart_incomplete','原会话仍待核验');};
  await f.sweep();f.hooks.endpoint=()=>undefined;
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(issue.state,'held');assert.equal(issue.retry_command,'nxbridge open codex --member '+f.x.id);
  assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
});

test('原设置恢复不了或启动结果未知时只提供退出命令，过期故障不影响当前重试',async t=>{
  const f=harness(t);f.mark();
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{onRequest(randomUUID());throw new BridgeError('restart_incomplete','原会话仍待核验');};
  await f.sweep();
  for(const [state,preconditionCode] of [['unknown','restart_incomplete'],['blocked','restart_profile_changed'],['blocked','restart_profile_unverified'],['blocked','profile_verification_failed'],['blocked','original_home_changed'],['blocked','restart_provider_unavailable'],['blocked','restart_config_probe_unavailable'],['blocked','profile_version_unsupported'],['blocked','launch_profile_missing']] as const){
    f.store.setSetting('managedRecovery:'+f.x.id,{state,preconditionCode,sessionId:f.x.sessionId,pairId:f.store.pairFor(f.x.id)!.id});
    const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
    assert.equal(issue.retry_command,undefined);assert.equal(issue.exit_command,'nxbridge unpair --member '+f.x.id);
    assert.match(issue.message,/还没发出的消息会作废/);assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  }
  f.store.setSetting('managedRecovery:'+f.x.id,{state:'unknown',sessionId:'old-session',pairId:f.store.pairFor(f.x.id)!.id});
  const current=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(current.exit_command,undefined);assert.equal(current.retry_command,'nxbridge restart codex --member '+f.x.id);
  f.store.setSetting('managedRecovery:'+f.x.id,{state:'pending',preconditionCode:'runtime_launch_unconfirmed',sessionId:f.x.sessionId,pairId:f.store.pairFor(f.x.id)!.id});
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.exit_command,undefined);
  const runtime=runtimeFor(f.home,{peerId:f.x.id})!.value;
  saveManagedRuntime(f.home,{...runtime,coldResumeUnconfirmed:{sessionId:f.x.sessionId!,pid:runtime.pid!,procStart:runtime.procStart!,attempts:2,transportClosed:true}});
  f.hooks.endpoint=()=>undefined;
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.exit_command,'nxbridge unpair --member '+f.x.id);
});

test('旧配对原位升级后按房间退出，保留两种提示且离房后不再指示退出',async t=>{
  const f=harness(t),pair=f.store.pairFor(f.x.id)!;
  f.mark();f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const id=randomUUID();onRequest(id);f.controller.requested(id);f.controller.committing(id);f.controller.stopping(id);
    throw new BridgeError('restart_incomplete','原会话仍待核验');
  };
  await f.sweep();
  f.store.setSetting('managedRecovery:'+f.x.id,{state:'unknown',sessionId:f.x.sessionId,pairId:pair.id});
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.exit_scope,'pair');
  const two=f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  const issue=f.reload().runtimeIssues([f.x.id])[0]!;
  assert.equal(issue.exit_scope,'room');assert.equal(issue.retry_command,undefined);
  assert.equal(issue.exit_command,`nxbridge room leave --room ${two.id} --member ${f.x.id}`);
  assert.match(issue.message,/To stop waiting, user runs nxbridge room leave.*other members and session history stay.*in-flight sends marked unknown.*unverified processes stay/);
  assert.doesNotMatch(issue.message,/\p{Script=Han}/u);
  assert.match(hookRefreshIssueMessage(issue,true),/不想等的话，在独立终端运行 nxbridge room leave.*房间、其他成员和原会话历史都保留.*正在投递的标成待核对.*确认不了的会保留/);
  f.store.rooms.leave(two.id,f.x.id,two.revision);
  const detached=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(detached.exit_command,undefined);assert.equal(detached.retry_command,undefined);
  assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
});

test('离线回退按最近登记时间选端点，旧代次的字典序不覆盖新路由，活动端点仍优先',t=>{
  const f=fixture(t),original=f.store.endpoint(f.x.id)!;
  for(const endpoint of f.store.endpoints(f.x.id))f.store.saveEndpoint({...endpoint,active:false,seenAt:0});
  const older={...original,active:false,epoch:'zzz-older',seenAt:1},newer={...original,active:false,epoch:'aaa-newer',seenAt:2};
  f.store.saveEndpoint(older);f.store.saveEndpoint(newer);
  assert.equal((f.broker as any).runtimeEndpoint(f.x.id).epoch,newer.epoch);
  f.store.saveEndpoint({...older,active:true});
  assert.equal((f.broker as any).runtimeEndpoint(f.x.id).epoch,older.epoch);
});

test('损坏的预约在数据库中原样保留，只隔离确有未结算请求的会话，完整原生证明可持久解除',async t=>{
  const f=harness(t),healthy=f.add(),before={version:99,entries:[]},requestId=randomUUID(),endpoint=f.store.endpoint(f.x.id)!;
  f.store.event('codex.restart.requested',{requestId,peerId:f.x.id,sessionId:f.x.sessionId,expectedRuntime:codexRuntimeRoute(endpoint),hooksRefresh:true});f.store.setSetting('codexHookRestarts',before);
  const db=(f.store as any).db;
  db.prepare("UPDATE settings SET updated_at=0 WHERE key='codexHookRestarts'").run();
  const controller=f.reload(),issue=controller.configIssues().find(issue=>issue.code==='hooks_refresh_unavailable');assert.ok(issue&&'file'in issue);
  const archiveKey='archive_key'in issue?issue.archive_key:undefined;assert.ok(archiveKey);assert.deepEqual(JSON.parse(f.store.rawSetting(archiveKey)!),before);
  assert.ok(db.prepare('SELECT updated_at FROM settings WHERE key=?').get(archiveKey).updated_at>0);
  const later=Date.now()+120000;
  f.store.maintain({historyMaxAgeMs:60000},later);assert.deepEqual(JSON.parse(f.store.rawSetting(archiveKey)!),before);
  assert.equal(controller.deliveryHold(f.x.id),'restart_incomplete');assert.equal(controller.deliveryHold(healthy.id),undefined);assert.equal(controller.runtimeIssues([f.x.id])[0]!.quarantined,true);
  controller.verified(f.store.peer(f.x.id),endpoint.runtimeId!);assert.equal(controller.deliveryHold(f.x.id),undefined);
  assert.equal(f.reload().deliveryHold(f.x.id),undefined);assert.deepEqual(JSON.parse(f.store.rawSetting(archiveKey)!),before);
  f.store.maintain({historyMaxAgeMs:60000},later);assert.equal(f.store.rawSetting(archiveKey),undefined);
  f.store.setSetting('codexHookRestarts',before);assert.equal(f.reload().deliveryHold(f.x.id),undefined);
});

test('没有停止证据的未知版本预约不暂停任何正常后台，部分可读的 held 条目仍受保护',t=>{
  const f=harness(t),healthy=f.add(),endpoint=f.store.endpoint(f.x.id)!;
  f.store.setSetting('codexHookRestarts',{version:99,entries:[]});assert.equal(f.reload().deliveryHold(f.x.id),undefined);assert.equal(f.controller.deliveryHold(healthy.id),undefined);
  f.store.setSetting('codexHookRestarts',{version:99,entries:[['partial',{peerId:f.x.id,sessionId:f.x.sessionId,source:codexRuntimeRoute(endpoint),configHome:f.home,progress:'unknown',held:true,submitted:true,requestId:randomUUID()}],['damaged',null]]});
  assert.equal(f.reload().deliveryHold(f.x.id),'restart_incomplete');assert.equal(f.controller.deliveryHold(healthy.id),undefined);
});

test('隔离证据不包括人工请求或已有同会话成功重启的旧 hooks 请求',t=>{
  const f=harness(t),before={version:99,entries:[]};
  f.store.event('codex.restart.requested',{requestId:randomUUID(),peerId:f.x.id,sessionId:f.x.sessionId,hooksRefresh:false});
  f.store.setSetting('codexHookRestarts',before);assert.equal(f.reload().deliveryHold(f.x.id),undefined);
  f.store.event('codex.restart.requested',{requestId:randomUUID(),peerId:f.x.id,sessionId:f.x.sessionId,hooksRefresh:true});
  f.store.event('codex.restarted',{peerId:f.x.id,sessionId:f.x.sessionId});
  f.store.setSetting('codexHookRestarts',before);assert.equal(f.reload().deliveryHold(f.x.id),undefined);
});

test('坏预约原文含 NUL 仍完整保留，归档与替换任一步失败都回滚，恢复后可继续隔离',t=>{
  const f=harness(t),db=(f.store as unknown as {db:import('node:sqlite').DatabaseSync}).db;
  const raw='  {损坏的预约\u0000尾部证据}\n',key='codexHookRestarts',requestId=randomUUID(),save=f.store.setSetting.bind(f.store);
  try{
    f.store.event('codex.restart.requested',{requestId,peerId:f.x.id,sessionId:f.x.sessionId,hooksRefresh:true});
    f.store.setSetting(key,{});db.prepare('UPDATE settings SET value=? WHERE key=?').run(raw,key);
    f.store.setSetting=(name,value)=>{if(name===key)throw Error('模拟替换写入失败');save(name,value);};
    const failed=f.reload().configIssues().find(issue=>issue.code==='hooks_refresh_unavailable');assert.ok(failed&&'error'in failed);
    assert.equal(Buffer.from(db.prepare('SELECT CAST(value AS BLOB) AS bytes FROM settings WHERE key=?').get(key)!.bytes as Uint8Array).toString('utf8'),raw);
    assert.equal(db.prepare('SELECT count(*) AS total FROM settings WHERE key LIKE ?').get(key+'.invalid:%')!.total,0);
    f.store.setSetting=save;
    const recovered=f.reload().configIssues().find(issue=>issue.code==='hooks_refresh_unavailable'),archiveKey=recovered&&'archive_key'in recovered?recovered.archive_key:undefined;assert.ok(archiveKey);
    assert.equal(Buffer.from(db.prepare('SELECT CAST(value AS BLOB) AS bytes FROM settings WHERE key=?').get(archiveKey)!.bytes as Uint8Array).toString('utf8'),raw);
    assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');assert.equal(f.store.setting<{version:number}>(key)!.version,1);
  }finally{f.store.setSetting=save;}
});

test('已安装入口与服务代次分开核验，新服务仍消费旧构建留下的刷新标记',async t=>{
  const f=harness(t);f.mark();
  mkdirSync(path.join(f.home,'bin'),{recursive:true});atomicJson(path.join(f.home,'bin','runtime.json'),{owner:managedMarker(f.home),buildId:'只更新文档的后续构建'});
  f.hooks.servingBuildId=()=>'插件更新构建';await f.sweep();assert.equal(f.calls.length,0);
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;assert.equal(issue.state,'service_outdated');assert.equal(issue.retry_command,'nxbridge update');
  assert.throws(()=>f.controller.guard(f.store.peer(f.x.id),f.store.endpoint(f.x.id)!),{code:'service_outdated'});
  f.hooks.servingBuildId=()=>'只更新文档的后续构建';await f.sweep();assert.equal(f.calls.length,1);assert.equal(codexHookRefreshRecords(f.home).length,0);
});

test('同会话核验解除本次刷新占用并保留原有暂停，设置未匹配时仍显示操作提示',async t=>{
  for(const pausedBefore of [false,true]){
    const f=harness(t);if(pausedBefore)f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'interrupted'});f.mark();
    f.hooks.restart=async(peer,endpoint,onRequest)=>{
      const requestId=randomUUID();onRequest(requestId);f.store.event('codex.restart.requested',{requestId,peerId:peer.id,sessionId:peer.sessionId});f.controller.requested(requestId);
      f.replace(peer,endpoint);f.store.updatePeer(peer.id,{state:'paused',pauseReason:pausedBefore?'interrupted':'restart_incomplete'});throw new BridgeError('restart_incomplete','替代线程还没完成设置核验');
    };
    await f.sweep();const peer=f.store.peer(f.x.id),runtimeId=f.store.endpoint(peer.id)!.runtimeId!;
    f.controller.verified(peer,runtimeId,false);assert.equal(f.controller.deliveryHold(peer.id),'restart_incomplete');
    const held=f.controller.runtimeIssues([peer.id])[0]!;assert.ok(held.retry_command);assert.match(held.retry_command,/nxbridge restart codex --member/);
    f.controller.verified(peer,runtimeId,true);
    assert.equal(f.controller.deliveryHold(peer.id),undefined);
    assert.equal(f.store.peer(peer.id).state,pausedBefore?'paused':'ready');
    if(pausedBefore){assert.equal(f.store.peer(peer.id).pauseReason,'interrupted');f.store.updatePeer(peer.id,{state:'ready'});assert.equal(f.controller.deliveryHold(peer.id),undefined);}
  }
});

test('损坏的安装标记不抛出整个巡检或删除诊断文件，其他协调器功能继续可用',async t=>{
  const f=harness(t);f.mark();const file=codexHookRefreshRecords(f.home)[0]!.file;writeFileSync(file,'{ 损坏的记录','utf8');
  await f.sweep();assert.equal(f.calls.length,0);assert.equal(readFileSync(file,'utf8'),'{ 损坏的记录');
  assert.ok(f.controller.configIssues().some(issue=>issue.code==='hooks_refresh_unavailable'&&'reason'in issue&&issue.reason==='records_invalid'));
  assert.equal(f.controller.deliveryHold(f.x.id),undefined);assert.doesNotThrow(()=>f.broker.status());
});
