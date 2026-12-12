import {lifecycle} from './support/broker-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync,writeFileSync } from 'node:fs';
import { temporaryDirectory, temporary } from './support/temporary.js';
import { registration } from './support/registration.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { ClaudeAdapter } from '../hosts/claude/adapter.js';
import { Broker } from '../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { Store } from '../storage/store.js';
import { beginNativeLaunch, bindNativeLaunch, captureNativeProcess, failNativeLaunch, forgetNativeOwnership, nativeLaunchHandle, nativeOwnership, nativeSupervisorIdentity, saveNativeOwnership, verifyNativeSupervisorIdentity } from '../process/owned-native.js';
import { hostControlFailure } from '../hosts/host-control.js';
import {processIdentity} from '../process/process.js';
import {randomUUID} from 'node:crypto';
import {atomicJson} from '../shared/files.js';

test('只将原生管理器登记缺失或有效旧代次消失视为没有管理器',async t=>{
  const home=temporary(t),filename=path.join(home,'daemon.status.json'),identity=await processIdentity(process.pid);
  const generation=identity.procStartFt??identity.procStart!;
  assert.equal(await verifyNativeSupervisorIdentity(home),undefined);
  for(const invalid of [{},{pid:identity.pid},{pid:-1,procStart:generation},{pid:1.5,procStart:generation},
    {pid:String(identity.pid),procStart:generation},{pid:identity.pid,procStart:42},{pid:identity.pid,procStart:'invalid'},
    {supervisorPid:identity.pid,pid:identity.pid,procStart:generation}]){
    atomicJson(filename,invalid);
    await assert.rejects(verifyNativeSupervisorIdentity(home),{code:'claude_session_unverified'});
  }
  assert.deepEqual(await nativeSupervisorIdentity(home),identity,'普通核验仍兼容旧字段的代次回退');
  atomicJson(filename,{supervisorPid:identity.pid});
  assert.equal(await nativeSupervisorIdentity(home),undefined,'普通核验把不完整登记作为没有可用身份处理');
  writeFileSync(filename,'{','utf8');
  await assert.rejects(verifyNativeSupervisorIdentity(home,performance.now()),{code:'claude_session_unverified'});
  atomicJson(filename,{supervisorPid:identity.pid,supervisorProcStart:generation});
  assert.deepEqual(await verifyNativeSupervisorIdentity(home),identity);
  atomicJson(filename,{pid:identity.pid,procStart:process.platform==='darwin'?'Mon Jan  1 00:00:00 2024':'1'});
  assert.equal(await verifyNativeSupervisorIdentity(home),undefined);
});

test('退役核验只使用原截止点，迟到的原生管理器代次保持待核验',async t=>{
  const home=temporary(t),identity=await processIdentity(process.pid);
  atomicJson(path.join(home,'daemon.status.json'),{supervisorPid:identity.pid,supervisorProcStart:identity.procStartFt??identity.procStart});
  let now=1000,seen:{pid:number;deadline?:number}|undefined;
  t.mock.method(performance,'now',()=>now);
  const deadline=1300;
  await assert.rejects(verifyNativeSupervisorIdentity(home,1250,deadline,async(pid:number,options?:{deadline?:number})=>{
    seen={pid,deadline:options?.deadline};
    now=deadline+1;return identity;
  }),{code:'claude_session_unverified'});
  assert.deepEqual(seen,{pid:identity.pid,deadline});
});

test('后台意图登记后权限关闭或提交守卫拒绝均立即结算，不留下每分钟重试的无身份意图',async t=>{
  const home=temporary(t),store=new Store(':memory:'),peer=store.placeholder('claude',home),adapter=new ClaudeAdapter(DEFAULT_CONFIG,home);t.after(()=>{adapter.close();store.close();});
  const program=path.join(home,'claude.cjs');
  writeFileSync(program,`
    const args=process.argv.slice(2);
    const option=args.find(value=>value.startsWith('--')&&value!=='--messaging-socket-path');
    if(option)console.error("error: unknown option '"+option+"'");
    process.exitCode=1;
  `,'utf8');
  const launch={host:'claude',executable:{command:process.execPath,prefix:[program]},configHome:home,cwd:home,env:{...process.env},method:'pin',notes:[],environment:{source:'test',dropped:[],replaced:[],inheritedLoopbackProxy:[]}};
  let intent=await beginNativeLaunch(home,peer,home);adapter.setEnabled(peer,undefined,false);
  await assert.rejects((adapter as any).submitLaunch(peer,intent,launch,[]),{code:'member_disabled'});assert.equal(nativeOwnership(home,peer.id)?.phase,'failed');
  adapter.setEnabled(peer,undefined,true);intent=await beginNativeLaunch(home,peer,home);
  await assert.rejects((adapter as any).submitLaunch(peer,intent,launch,[],()=>{throw new Error('提交前已解除配对');}),/提交前已解除配对/);assert.equal(nativeOwnership(home,peer.id)?.phase,'failed');
});

test('空闲停止保留未核实的原生预约，确认终态与代次退出后才清理登记',async t=>{
  const home=temporary(t),store=new Store(':memory:'),adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeHome:home},home);
  t.after(()=>{store.close();adapter.close();});
  const peer=store.updatePeer(store.placeholder('claude',home).id,{sessionId:randomUUID()});
  const native=await processIdentity(process.pid);
  const proof={version:1 as const,id:randomUUID(),home,peerId:peer.id,sessionId:peer.sessionId!,configHome:home,
    phase:'bound' as const,createdAt:Date.now(),handle:'已登记但未在后台清单出现',native};
  const guard=()=>{assert.fail('没有原生空闲 handle 时不得提交停止');};
  saveNativeOwnership(proof);
  await assert.rejects(adapter.release(peer,guard),{code:'claude_native_retirement_waiting'});
  assert.equal(nativeOwnership(home,peer.id)?.id,proof.id);

  const supervisor=await processIdentity(process.ppid);
  atomicJson(path.join(home,'daemon.status.json'),{supervisorPid:supervisor.pid,supervisorProcStart:supervisor.procStartFt??supervisor.procStart});
  let rotate=false;
  t.mock.method(adapter as any,'officialNativeInventory',async(scope:{sessionId:string;handle:string},observed:typeof supervisor)=>{
    assert.equal(scope.sessionId,proof.sessionId);assert.equal(scope.handle,proof.handle);
    assert.equal(observed.startedAt,supervisor.startedAt);

    if(rotate)saveNativeOwnership(proof);
    return{agents:[{id:proof.handle,sessionId:proof.sessionId,kind:'background',state:'stopped'}],supervisor:observed,launch:{}};
  });
  await assert.rejects(adapter.release(peer,guard),{code:'claude_native_retirement_waiting'});
  assert.equal(nativeOwnership(home,peer.id)?.native?.startedAt,native.startedAt);
  const dead={...proof,native:{...native,startedAt:'已退出的进程代次'}};
  saveNativeOwnership(dead);rotate=true;
  await assert.rejects(adapter.release(peer,guard),{code:'claude_native_retirement_waiting'});
  assert.equal(nativeOwnership(home,peer.id)?.native?.startedAt,native.startedAt);
  saveNativeOwnership(dead);rotate=false;
  await adapter.release(peer,guard);
  assert.equal(nativeOwnership(home,peer.id),undefined);
});

test('指定启动编号的发现只查看匹配归属，错误选择不会退回通用查询或唤醒',async t=>{
  const home=temporary(t),store=new Store(':memory:'),adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeHome:home},home);
  t.after(()=>{store.close();adapter.close();});
  const peer=store.updatePeer(store.placeholder('claude',home).id,{sessionId:randomUUID()});
  const launchId=randomUUID(),foreign=randomUUID();
  const intent={version:1 as const,id:launchId,home,peerId:peer.id,sessionId:peer.sessionId!,configHome:home,phase:'intent' as const,
    createdAt:Date.now(),handle:'只用于精确选择的原生回执'};
  saveNativeOwnership(intent);
  let allowExactLookup=false;
  t.mock.method(adapter,'list',async()=>assert.fail('确切启动的发现不能退回通用启动器查询'));
  t.mock.method(adapter as any,'officialResumeInventory',async(proof:typeof intent)=>{
    assert.ok(allowExactLookup,'选择不明确时不枚举原生后台');assert.equal(proof.sessionId,peer.sessionId);
    assert.equal(proof.id,launchId);assert.equal(proof.configHome,home);
    saveNativeOwnership({...intent,phase:'bound',native:{pid:process.pid,startedAt:'并行登记的后继代次'}});
    return[{id:intent.handle,sessionId:proof.sessionId,kind:'background',pid:process.pid}];
  });
  t.mock.method(adapter,'wake',async()=>assert.fail('只读确认不提交任何原生启动'));
  for(const [sessionId,peerId,selector] of [[peer.sessionId!,peer.id,''],[peer.sessionId!,peer.id,'坏编号'],
    [peer.sessionId!,peer.id,foreign],[foreign,peer.id,launchId],[peer.sessionId!,undefined,launchId]] as const)
    assert.equal(await adapter.discover(sessionId,peerId,selector),undefined);
  allowExactLookup=true;
  assert.equal(await adapter.discover(peer.sessionId!,peer.id,launchId),undefined);
  assert.equal(nativeOwnership(home,peer.id)?.native?.startedAt,'并行登记的后继代次');
});

test('原生启动回执先于 PID 时持久绑定；前台、错误 handle 和陈旧回执不能认领',{timeout:30000},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),previous=process.env.NXBRIDGE_PROCESS_REGISTRY;
  mkdirSync(home);process.env.NXBRIDGE_PROCESS_REGISTRY=path.join(temp.directory,'evidence');
  const store=new Store(path.join(home,'nxbridge.db')),peer=store.placeholder('claude',temp.directory);
  t.after(async()=>{
    try{const binding=nativeOwnership(home,peer.id);if(binding)forgetNativeOwnership(binding);}
    finally{
      store.close();

      if(previous===undefined)delete process.env.NXBRIDGE_PROCESS_REGISTRY;else process.env.NXBRIDGE_PROCESS_REGISTRY=previous;
      await temp.cleanup();
    }
  });
  const intent=await beginNativeLaunch(home,peer,path.join(temp.directory,'claude'));
  assert.equal(nativeOwnership(home,peer.id)?.phase,'intent');
  assert.equal(failNativeLaunch(intent,Object.assign(new Error('超时'),{exitCode:null,signal:'SIGTERM'})),false);
  assert.equal(failNativeLaunch(intent,hostControlFailure('claude',[],{code:1,stdout:'backgrounded · abc00001 · 启动'})),false);
  assert.equal(nativeOwnership(home,peer.id)?.handle,'abc00001','非零退出中的可核验回执仍要保存');
  assert.equal(failNativeLaunch(intent,hostControlFailure('claude',[],{code:1,stdout:'backgrounded · abc00001 (idle — send a prompt to start)'})),false);
  assert.equal(failNativeLaunch(intent,hostControlFailure('claude',[],{code:1,killed:true})),false);
  assert.equal(failNativeLaunch(intent,Object.assign(new Error('缺少原生结果'),{exitCode:1})),false);
  assert.equal(failNativeLaunch(intent,hostControlFailure('claude',[],{code:1,stdout:''})),true);assert.equal(nativeOwnership(home,peer.id)?.phase,'failed');saveNativeOwnership(intent);
  assert.throws(()=>nativeLaunchHandle('后台命令已返回，但没有可核验 handle'),{code:'claude_launch_unverified'});
  assert.equal(nativeLaunchHandle('backgrounded · abc00001 (idle — send a prompt to start)'),'abc00001');
  assert.equal(nativeLaunchHandle('backgrounded · abc00001\r\n  claude agents             list sessions\r\n  claude attach abc00001    open in this terminal\r\n'),'abc00001');
  assert.throws(()=>nativeLaunchHandle('backgrounded · abc00001oops (idle)'),{code:'claude_launch_unverified'});
  const ambiguous='backgrounded · abc00001\nbackgrounded · abc00002 (idle)';
  assert.throws(()=>nativeLaunchHandle(ambiguous),{code:'claude_launch_unverified'});
  assert.equal(failNativeLaunch(intent,hostControlFailure('claude',[],{code:1,stdout:ambiguous})),false);
  assert.equal(nativeOwnership(home,peer.id)?.phase,'intent');assert.equal(nativeOwnership(home,peer.id)?.handle,undefined);
  const launched={...intent,handle:nativeLaunchHandle('backgrounded · abc00001 · 临时后台 (idle)')};saveNativeOwnership(launched);
  const agent={id:'abc00001',sessionId:'abc00001-0000-4000-8000-000000000001',kind:'background'};
  await assert.rejects(bindNativeLaunch(launched,{...agent,kind:'foreground'}),{code:'claude_launch_unverified'});
  await assert.rejects(bindNativeLaunch(launched,{...agent,id:'另一个 handle'}),{code:'claude_launch_unverified'});
  const bound=await bindNativeLaunch(launched,agent);assert.equal(bound.native,undefined);assert.equal(nativeOwnership(home,peer.id)?.sessionId,agent.sessionId);
  const codex=store.register(registration('codex','source')),pair=store.pair(peer.id,codex.id),adapter=new ClaudeAdapter(DEFAULT_CONFIG,home);
  store.setSetting('claudeAutoFallback:'+peer.id,{phase:'binding',pair_id:pair.id,old_session_id:'original'});
  const original=store.updatePeer(peer.id,{sessionId:'original'}),broker=new Broker(store,DEFAULT_CONFIG,{claude:adapter,codex:new FakeAdapter()} as any,home);
  await assert.rejects(lifecycle(broker).prepare(original),{code:'claude_start_pending'});
  assert.equal(nativeOwnership(home,peer.id)?.id,bound.id,'普通恢复不能覆盖副本启动记录');
  await broker.stop();
  store.unpair(pair.id);adapter.close();
  await assert.rejects(captureNativeProcess(bound,{...agent,kind:'foreground'}),{code:'claude_launch_unverified'});
  const transferred={...bound,releasedToUser:true};saveNativeOwnership(transferred);
  await assert.rejects(captureNativeProcess(transferred,agent),{code:'claude_launch_unverified'});
});
