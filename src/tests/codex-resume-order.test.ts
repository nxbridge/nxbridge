import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {writeFileSync,appendFileSync} from 'node:fs';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import {codexRecycleRuntimeGeneration} from '../hosts/codex/codex-recycle.js';
import {codexRestartPending,prepareRestartProfile} from '../hosts/codex/codex-restart-profile.js';
import {readSessionProfile} from '../hosts/codex/codex-session-profile.js';
import {runtimeFor,saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {Store} from '../storage/store.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {temporary} from './support/temporary.js';
import {registration} from './support/registration.js';

const row=(type:string,payload:unknown)=>JSON.stringify({type,payload})+'\n';

async function fixture(t:TestContext,kind:'warm'|'cold'|'recycle',event:'before'|'after'|'busy'|'none',named=false,brokered=false){
  const home=temporary(t),store=new Store(':memory:'),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  const broker=brokered?new Broker(store,DEFAULT_CONFIG,{codex:adapter,claude:new FakeAdapter()} as unknown as Adapters,home):undefined;
  t.after(async()=>{await broker?.stop();adapter.close();store.close();});
  const id='resume-order',file=path.join(home,'history.jsonl');
  const name='preserved_fixture',sandbox=named?{type:'managed',file_system:{type:'restricted',entries:[{path:{type:'special',value:{kind:'root'}},access:'read'}]},network:'restricted'}:{type:'disabled'};
  const settings={cwd:home,runtime_workspace_roots:[home],model:'model-a',model_provider:'fixture',reasoning_effort:'high',service_tier:'priority',
    approval_policy:'never',approvals_reviewer:'user',permission_profile:sandbox,...(named?{active_permission_profile:{id:name}}:{})};
  const applied=()=>row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:settings});
  writeFileSync(file,row('session_meta',{id})+applied(),'utf8');
  const profile=await readSessionProfile(file,id),registered=store.register(registration('codex',id,{cwd:home}));
  if(brokered){const partner=store.register(registration('claude','resume-order-partner'));store.pair(partner.id,registered.id);}
  store.updatePeer(registered.id,{owner:'nxbridge',state:'ready'});
  const peer=store.peer(registered.id),endpoint=store.endpoint(peer.id)!,runtimeId=randomUUID();
  Object.assign(endpoint,{runtimeId,pid:process.pid,procStart:'fixture-native',configHome:home,nativeSession:{transcriptPath:file}});store.saveEndpoint(endpoint);
  const runtime={id:runtimeId,peerId:peer.id,sessionId:id,configHome:home,owner:managedMarker(home),kind:'owned' as const,state:'ready' as const,
    pid:process.pid,procStart:'fixture-native',endpoint:endpoint.address,createdAt:Date.now(),
    ...(kind==='recycle'?{sessionVerification:{sessionId:id,profile,restartSourceId:'original-source'}}:{})};
  saveManagedRuntime(home,runtime);
  const calls:string[]=[],resumes:unknown[]=[];
  const rpc=new CodexNativeRpc(message=>{
    calls.push(message.method!);
    if(message.method==='thread/resume')resumes.push(message.params);
    if(message.method==='thread/settings/update')appendFileSync(file,applied(),'utf8');
    const result=message.method==='thread/loaded/list'?{data:kind==='warm'?[id]:[]}:message.method==='thread/resume'?
      {thread:{id,path:file,cwd:home,status:{type:'idle'}},cwd:home,runtimeWorkspaceRoots:[home],model:settings.model,modelProvider:'fixture',
        reasoningEffort:'high',serviceTier:'priority',approvalPolicy:'never',approvalsReviewer:'user',
        ...(named?{sandbox:{type:'readOnly',networkAccess:false},activePermissionProfile:{id:name}}:{sandbox:{type:'dangerFullAccess'}})}:{};
    queueMicrotask(()=>{
      if(message.method==='thread/resume'&&event==='before')unload();
      rpc.receive({id:message.id,result});
      if(message.method==='thread/resume'&&event==='after')unload();
      if(message.method==='thread/resume'&&event==='busy')rpc.receive({method:'turn/started',params:{threadId:id}});
    });
  },()=>{},endpoint.address);
  adapter.connect=async()=>rpc;
  (adapter as any).installPool(endpoint.address,rpc,runtime);
  if(!brokered)adapter.bindOwnedRoutes(memberId=>memberId===peer.id?{peer,endpoint}:undefined);
  t.mock.method(adapter as any,'verifyColdResumeRuntime',async()=>{});
  const unload=()=>rpc.receive({method:'thread/unloaded',params:{threadId:id}});
  const fresh=codexRecycleRuntimeGeneration(runtime);
  const source={sourceId:'original-source',sessionId:id,file,settingsKey:'fixture'};
  return {home,id,file,settings,store,adapter,peer,endpoint,rpc,calls,resumes,unload,fresh,source,profile,runtime};
}

function archive(f:Awaited<ReturnType<typeof fixture>>,inline:boolean){
  const source={...f.runtime,id:randomUUID(),procStart:'已退出的原代次'};
  const profile={...f.profile,live:{model:'model-a',reasoningEffort:'high',serviceTier:'priority'}};
  prepareRestartProfile(f.home,source,profile)();
  if(inline)saveManagedRuntime(f.home,{...f.runtime,sessionVerification:{sessionId:f.id,profile,restartSourceId:source.id}});
  return source.id;
}

const maintenance={purpose:'maintenance' as const,authorize:async()=>()=>{}};

for(const kind of ['warm','cold'] as const)test('维护接续只在实际恢复提交时记账：'+kind,async t=>{
  const f=await fixture(t,kind,'none',true);let submitted=0;
  await f.adapter.attach(f.peer,f.endpoint,{deadline:performance.now()+5000,onResumeSubmitted:()=>{submitted++;},
    ...(kind==='warm'?{subscribeLoaded:{purpose:'maintenance' as const,authorize:async()=>()=>{}}}:{})});
  assert.equal(submitted,1);assert.equal(f.resumes.length,1);assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),true);
  await f.adapter.attach(f.peer,f.endpoint,{onResumeSubmitted:()=>{submitted++;}});
  assert.equal(submitted,1,'复用既有订阅不能冒充新的恢复提交');
});

test('维护接续不能使用另一会话留下的设置，也不产生接管专属故障',async t=>{
  const f=await fixture(t,'warm','none');let submitted=0,failed=0;
  saveManagedRuntime((f.adapter as any).home,{...f.runtime,sessionVerification:{sessionId:'another-session',profile:f.profile}});
  f.adapter.on('sessionVerificationFailed',()=>{failed++;});
  await assert.rejects(f.adapter.attach(f.peer,f.endpoint,{onResumeSubmitted:()=>{submitted++;},
    subscribeLoaded:{purpose:'maintenance',authorize:async()=>()=>{}}}),{code:'owned_subscription_waiting'});
  assert.equal(submitted,0);assert.equal(f.resumes.length,0);assert.equal(failed,0);
});

for(const inline of [false,true])for(const changed of ['目录','模型'] as const)
test('加载中的维护接续在提交前拒绝与重启档案不符的'+changed+'，运行时已有核验记录：'+inline,async t=>{
  const f=await fixture(t,'warm','none');archive(f,inline);
  if(changed==='目录')(f.adapter as any).observedConfigHomes.set(f.rpc,temporary(t));
  else appendFileSync(f.file,row('event_msg',{type:'thread_settings_applied',thread_id:f.id,thread_settings:{...f.settings,model:'model-b'}}),'utf8');
  let submitted=0;
  await assert.rejects(f.adapter.attach(f.peer,f.endpoint,{subscribeLoaded:maintenance,onResumeSubmitted:()=>{submitted++;}}),
    {code:changed==='目录'?'original_home_changed':'restart_profile_changed'});
  assert.deepEqual(f.calls,['thread/loaded/list']);assert.equal(submitted,0);
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),false);
  assert.equal(codexRestartPending(f.home,f.peer.id,f.id),true);
});

test('维护订阅的回执与并发落盘一致时仍须匹配原重启档案',async t=>{
  const f=await fixture(t,'warm','none'),source=archive(f,false);
  await assert.rejects(f.adapter.attach(f.peer,f.endpoint,{subscribeLoaded:maintenance,onResumeSubmitted:()=>{
    f.settings.model='model-b';
    appendFileSync(f.file,row('event_msg',{type:'thread_settings_applied',thread_id:f.id,thread_settings:f.settings}),'utf8');
  }}),{code:'policy_verification_failed'});
  assert.deepEqual(f.calls,['thread/loaded/list','thread/resume']);
  assert.equal((f.resumes[0] as {model:string}).model,'model-a');
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),false);
  assert.equal(codexRestartPending(f.home,f.peer.id,f.id),true);
  assert.equal(runtimeFor(f.home,{id:f.runtime.id})?.value.sessionVerification?.restartSourceId,source);
});

for(const event of ['none','after'] as const)test('已加载线程的重启档案由协调器按同代次订阅结清：'+event,async t=>{
  const f=await fixture(t,'warm',event,false,true),source=archive(f,event==='after');
  const hasArchive=()=>codexRestartPending(f.home,f.peer.id,f.id);
  const marker=()=>runtimeFor(f.home,{id:f.runtime.id})?.value.sessionVerification?.restartSourceId;
  const hasSubscription=()=>f.adapter.hasSubscription(f.store.peer(f.peer.id),f.store.endpoint(f.peer.id)!);
  let verified=0;
  f.adapter.prependListener('sessionVerified',()=>{
    verified++;
    assert.equal(hasSubscription(),true);
    assert.equal(hasArchive(),true);assert.equal(marker(),source);
  });
  await f.adapter.attach(f.peer,f.endpoint,{subscribeLoaded:maintenance,onResumeSubmitted:()=>assert.equal(marker(),source)});
  const subscribed=event==='none';
  assert.equal(verified,subscribed?1:0);assert.equal(hasSubscription(),subscribed);
  assert.equal(hasArchive(),!subscribed);assert.equal(marker(),subscribed?undefined:source);
  assert.deepEqual(f.calls,['thread/loaded/list','thread/resume']);
});

for(const kind of ['warm','cold'] as const)for(const event of ['before','after','busy'] as const)
test('恢复回执只覆盖更早的失效，后到卸载和忙碌仍有效：'+kind+'/'+event,async t=>{
  const f=await fixture(t,kind,event),options=kind==='warm'?{subscribeLoaded:{purpose:'takeover' as const,authorize:async()=>()=>{}}}:undefined;
  if(kind==='cold'&&event==='after'){
    await assert.rejects(f.adapter.attach(f.peer,f.endpoint,options),{code:'owned_subscription_waiting'});
  }else await f.adapter.attach(f.peer,f.endpoint,options);
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),event!=='after');
  assert.equal(f.calls.filter(method=>method==='thread/resume').length,1);
  if(event==='busy')assert.equal((f.adapter as any).nativeStates.get(f.endpoint.address+'|'+f.peer.sessionId).state,'busy');
});

for(const kind of ['warm','cold'] as const)test('原生接管和冷恢复首帧使用落盘的原命名权限及精确定义：'+kind,async t=>{
  const f=await fixture(t,kind,'none',true);
  await f.adapter.attach(f.peer,f.endpoint,kind==='warm'?{subscribeLoaded:{purpose:'takeover',authorize:async()=>()=>{}}}:undefined);
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),true);
  assert.equal(f.resumes.length,1);
  const args=f.resumes[0] as {permissions:string;config:Record<string,unknown>;sandbox?:string};
  assert.equal(args.permissions,'preserved_fixture');assert.equal(args.sandbox,undefined);
  assert.deepEqual(args.config['permissions.preserved_fixture'],{filesystem:{':root':'read'},network:{enabled:false}});
});

for(const event of ['before','after','busy'] as const)test('回收替代后台的原始回执不能清掉后到状态：'+event,async t=>{
  const f=await fixture(t,'recycle',event),ports=f.adapter.recycleHost(f.peer,f.endpoint);
  let submissions=0;
  const options={guard:()=>{},markSubmitted:()=>{submissions++;},resumeSubmitted:false};
  if(event==='after'){
    await assert.rejects(ports.verify(f.fresh,f.source,options),{code:'runtime_changed'});
    await assert.rejects(ports.verify(f.fresh,f.source,{...options,resumeSubmitted:true}),{code:'runtime_changed'});
    assert.equal(submissions,1);assert.equal(f.calls.filter(method=>method==='thread/resume').length,1);
  }else{
    await ports.verify(f.fresh,f.source,options);
    const admitted=ports.admission(f.fresh);assert.equal(admitted.input.state,event==='busy'?'busy':'ready');
    ports.subscribe({peer:f.peer,endpoint:f.endpoint},admitted);
    assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),true);
    assert.equal((f.adapter as any).nativeStates.get(f.endpoint.address+'|'+f.peer.sessionId).state,event==='busy'?'busy':'ready');
    f.unload();assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),false);
  }
});

for(const event of ['before','after'] as const)test('精确重启恢复也按自己的回执结算失效，后到卸载仍中止：'+event,async t=>{
  const f=await fixture(t,'cold',event);let responseRevision=0;
  const restored=(f.adapter as any).restoreRestartTarget(f.rpc,f.peer.sessionId,f.profile,f.runtime,f.peer,()=>{responseRevision=(f.adapter as any).nativeStateRevision;});
  if(event==='after')await assert.rejects(restored,{code:'owned_subscription_waiting'});
  else{
    await restored;
    assert.ok(responseRevision>(f.adapter as any).nativeStates.get(f.endpoint.address+'|'+f.peer.sessionId).revision);
    assert.equal((f.adapter as any).invalidated.has(f.endpoint.address+'|'+f.peer.sessionId),false);
  }
});

test('回收核验完成后至接入前卸载时，准入不能复活订阅',async t=>{
  const f=await fixture(t,'recycle','none'),ports=f.adapter.recycleHost(f.peer,f.endpoint);
  await ports.verify(f.fresh,f.source,{guard:()=>{},markSubmitted:()=>{},resumeSubmitted:false});
  f.unload();
  assert.throws(()=>ports.admission(f.fresh),{code:'codex_recycle_verify_unknown'});
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),false);
});
