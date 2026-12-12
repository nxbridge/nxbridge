import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync,mkdirSync,readFileSync,unlinkSync,writeFileSync } from 'node:fs';
import { pruneProcessOwnership,releaseOwnedOfflineStatus,retireUnconfirmedContainers } from '../process/process-cleanup.js';
import { managedRuntimes,saveManagedRuntime,runtimeFor,removeManagedRuntime } from '../hosts/managed-runtimes.js';
import { currentLinuxBootId,forgetOwnedProcess,ownedProcesses,ownedRecordState,processRegistryDirectory,processRegistryRoot,recordOwnedProcess } from '../process/owned-processes.js';
import { managedMarker } from '../install/installation.js';
import {atomicJson} from '../shared/files.js';
import { processIdentity } from '../process/process.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {type Endpoint} from '../types.js';
import { temporaryDirectory } from './support/temporary.js';
import { unknownContainerFixture } from './unknown-container-fixture.js';
import { saveNativeOwnership,forgetNativeOwnership,nativeOwnership,type NativeOwnership } from '../process/owned-native.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {Store} from '../storage/store.js';
import {unregisteredCodex} from './support/unregistered-codex.js';
import {requireIndependentWindows} from './support/windows-job.js';
import {ownedProcessState} from '../process/process-stop.js';

test('离线卸载账本不可读时保留原文件与原提示',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,filename=path.join(home,'nxbridge.db');
  t.after(temp.cleanup);writeFileSync(filename,'不可读取的账本','utf8');
  const result=await releaseOwnedOfflineStatus(home,DEFAULT_CONFIG);
  assert.equal(result.pending,true);assert.equal(result.settledClaude,undefined);
  assert.match(result.notes.join(' '),/配对账本无法读取/);
  assert.equal(readFileSync(filename,'utf8'),'不可读取的账本');
});

test('原生归属文件损坏时保留对应后台已退出的进程凭证',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,peerId=randomUUID(),launchId=randomUUID();
  t.after(temp.cleanup);
  const identity={pid:2147483646,parentPid:0,startedAt:'1',name:'claude'};
  assert.equal(await ownedProcessState(identity),'dead');
  const record=await recordOwnedProcess(home,{role:'claude-native',identity,peerId,proof:{kind:'native-session',launchId}});
  const filename=path.join(processRegistryDirectory(home),'native-'+peerId+'.json');
  writeFileSync(filename,'{','utf8');
  try{
    const cleanup=await pruneProcessOwnership(home,true);
    assert.equal(cleanup.removed,false);assert.match(cleanup.notes.join(' '),/原生后台归属无法读取/);
    assert.ok(ownedProcesses(home).records.some(value=>value.id===record.id));
    assert.equal(readFileSync(filename,'utf8'),'{');
  }finally{unlinkSync(filename);forgetOwnedProcess(record);}
});

test('离线清理只报告无法核验归属的旧套接字，不影响已退出运行时的回收',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),other=path.join(temp.directory,'other'),socket=path.join(other,'old.sock');
  t.after(temp.cleanup);mkdirSync(other);writeFileSync(socket,'原有文件','utf8');
  const id=randomUUID();saveManagedRuntime(home,{id,owner:managedMarker(home),kind:'owned',state:'failed',launchSettled:true,createdAt:Date.now(),endpoint:'unix://'+socket});
  const result=await releaseOwnedOfflineStatus(home,DEFAULT_CONFIG);
  assert.equal(result.pending,false);assert.equal(result.notes.length,1);assert.match(result.notes[0]!,/没能核实归属/);
  assert.equal(readFileSync(socket,'utf8'),'原有文件');assert.equal(runtimeFor(home,{id}),undefined);
});

for(const previousBoot of [false,true])test('离线卸载和后续 purge 均保留无法核验原生终态的 Claude 预约：'+(previousBoot?'上次启动':'当前启动'),
  {skip:previousBoot&&process.platform!=='linux'},async t=>{
    const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');
    t.after(temp.cleanup);
    if(previousBoot)assert.ok(currentLinuxBootId());
    const bootId=previousBoot?randomUUID():currentLinuxBootId();
    const proof:NativeOwnership={version:1,home,configHome,id:randomUUID(),peerId:randomUUID(),
      phase:'bound',createdAt:Date.now(),sessionId:randomUUID(),handle:'1234abcd',native:{pid:2147483646,startedAt:'1'},
      ...(bootId?{bootId}:{})};
    saveNativeOwnership(proof);
    assert.equal(await ownedProcessState(proof.native!),'dead');
    for(const purge of [false,true]){
      const released=await releaseOwnedOfflineStatus(home,DEFAULT_CONFIG,{purge});
      assert.equal(released.pending,true);assert.match(released.notes.join(' '),/尚未确认停止/);
      const pruned=await pruneProcessOwnership(home,purge);
      assert.equal(pruned.removed,false);assert.match(pruned.notes.join(' '),/尚未通过原生清单/);
      assert.deepEqual(nativeOwnership(home,proof.peerId,{includePreviousBoot:true}),proof);
    }
  });

test('显式 purge 只删除已无关联进程记录的恢复回执观察',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),peerId=randomUUID(),identity=await processIdentity(process.pid);
  t.after(temp.cleanup);
  const binding:NativeOwnership={version:1,id:randomUUID(),home,peerId,configHome:home,phase:'unproven',
    createdAt:Date.now(),sessionId:'原会话',handle:'fedcba98',...(currentLinuxBootId()?{bootId:randomUUID()}:{})};
  const record=await recordOwnedProcess(home,{role:'claude-native',identity,proof:{kind:'native-session',launchId:binding.id}});
  t.after(()=>forgetOwnedProcess(record));
  saveNativeOwnership(binding);
  const retained=await pruneProcessOwnership(home,true);
  assert.equal(retained.removed,false);
  assert.match(retained.notes.join(' '),/恢复回执观察记录.*未证明进程归属/);
  assert.doesNotMatch(retained.notes.join(' '),/仍有对应进程或用户窗口/);
  assert.deepEqual(nativeOwnership(home,peerId,{includePreviousBoot:true}),binding);
  assert.equal(await ownedRecordState(record),'alive');
  forgetOwnedProcess(record);
  assert.match((await pruneProcessOwnership(home)).notes.join(' '),/恢复回执观察记录/);
  assert.deepEqual(nativeOwnership(home,peerId,{includePreviousBoot:true}),binding);
  const purged=await pruneProcessOwnership(home,true);
  assert.equal(purged.removed,true);assert.deepEqual(purged.notes,[]);
  assert.equal(nativeOwnership(home,peerId,{includePreviousBoot:true}),undefined);
  assert.equal(await ownedProcessState(identity),'alive');
  for(const suffix of ['.json','.done'])assert.equal(existsSync(path.join(processRegistryRoot(),'retired',binding.id+suffix)),false);
});

test('离线卸载回收本次空白创建的专用后台并保留预约退出证明',async t=>{
  if(!await requireIndependentWindows(t))return;
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),filename=path.join(home,'nxbridge.db');
  mkdirSync(home);t.after(temp.cleanup);
  const store=new Store(filename),peer=store.placeholder('codex',home);
  store.close();
  const runtime=await unregisteredCodex(t,home,peer,'idle',true);

  t.mock.method(CodexAdapter.prototype as unknown as {verifyReleaseEndpoint(value:{id:string},native:{pid:number;startedAt:string}):Promise<void>},
    'verifyReleaseEndpoint',async(value:{id:string},native:{pid:number;startedAt:string})=>{
      assert.equal(value.id,runtime.id);assert.equal(native.pid,runtime.pid);assert.equal(native.startedAt,runtime.procStart);
    });
  const status=await releaseOwnedOfflineStatus(home,DEFAULT_CONFIG);
  assert.deepEqual(status,{pending:false,notes:[]});
  assert.equal(await ownedProcessState({pid:runtime.pid!,startedAt:runtime.procStart!}),'dead');
  const retained=runtimeFor(home,{id:runtime.id})?.value;
  assert.equal(retained?.launchSettled,true);
  assert.deepEqual(retained?.unregisteredCreation,runtime.unregisteredCreation);
  const adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  t.after(()=>adapter.close());
  const ledger=new Store(filename);
  try{
    const settle=()=>ledger.setSetting('runtime-fixture-settlement',runtime.id);
    await assert.rejects(adapter.releaseRuntime([],runtime.endpoint,[peer],{runtimeId:runtime.id,unregistered:{peer,guard:()=>{},settled:()=>{
      settle();throw new Error('模拟账本结算后中断');
    }}}),/账本结算后中断/);
    assert.equal(ledger.setting('runtime-fixture-settlement'),runtime.id);
    assert.equal(runtimeFor(home,{id:runtime.id})?.value.launchSettled,true);
    assert.equal(await adapter.releaseRuntime([],runtime.endpoint,[peer],{runtimeId:runtime.id,unregistered:{peer,guard:()=>{},settled:settle}}),undefined);
    assert.equal(runtimeFor(home,{id:runtime.id}),undefined);
  }finally{ledger.close();}
});

test('自动离线清理保留未知容器；显式 purge 仅撤销归属且不伪造完成凭据',{skip:process.platform!=='win32'},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),peerId=randomUUID(),record=await unknownContainerFixture(home,peerId);
  t.after(async()=>{forgetOwnedProcess(record);await temp.cleanup();});
  saveManagedRuntime(home,{id:record.proof.launchId!,peerId,owner:managedMarker(home),kind:'owned',state:'starting',createdAt:Date.now(),endpoint:'unix://unconfirmed'});
  assert.equal(await ownedRecordState(record),'unknown');
  const automatic=await releaseOwnedOfflineStatus(home,DEFAULT_CONFIG);assert.equal(automatic.pending,true);assert.equal(ownedProcesses(home).records.length,1);assert.equal(managedRuntimes(home).length,1);
  const explicit=await releaseOwnedOfflineStatus(home,DEFAULT_CONFIG,{purge:true});assert.equal(explicit.pending,false);assert.match(explicit.notes.join(' '),/显式请求.*未.*发送信号.*未确认.*全部退出/);
  assert.match(explicit.notes.join(' '),/未声明的 App Server 可能仍在运行.*重新配对前请核对/);
  assert.deepEqual(ownedProcesses(home).records,[]);assert.deepEqual(managedRuntimes(home),[]);assert.equal(existsSync(record.completionFile!),false);
  const retired=JSON.parse(readFileSync(path.join(processRegistryRoot(),'retired',record.id+'.json'),'utf8'));assert.equal(retired.reason,'explicit-unknown-retirement');assert.equal(existsSync(path.join(processRegistryRoot(),'retired',record.id+'.done')),false);
});

test('已记录的原生代次、包装器或声明冲突仍未知时，显式退役保留接管门禁',{skip:process.platform!=='win32'},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge');t.after(temp.cleanup);
  for(const unknown of ['native','runtime','binding','root','wrapper','ambiguous-native'] as const){
    const peerId=randomUUID(),record=await unknownContainerFixture(home,peerId),identity={pid:process.pid,startedAt:''},binding:NativeOwnership={version:1,id:record.proof.launchId!,home,peerId,configHome:home,phase:'bound',createdAt:Date.now(),native:identity};
    const runtime={id:record.proof.launchId!,peerId,owner:managedMarker(home),kind:'owned' as const,state:'starting' as const,endpoint:'unix://'+peerId,createdAt:Date.now(),...(unknown==='runtime'?{pid:identity.pid,procStart:identity.startedAt}:{}),...(unknown==='wrapper'?{wrapperPid:identity.pid,wrapperProcStart:identity.startedAt}:{})};
    const sibling={...record,id:randomUUID(),role:'host-control' as const,windowsJob:undefined,completionFile:undefined,native:{pid:2147483646,startedAt:'1'}};
    if(unknown==='native')record.native=identity;
    if(unknown==='root')record.identity={...record.identity,...identity};
    if(unknown==='binding')saveNativeOwnership(binding);
    if(unknown==='ambiguous-native'){record.native={pid:2147483647,startedAt:'1'};atomicJson(path.join(processRegistryDirectory(home),sibling.id+'.json'),sibling);}
    atomicJson(path.join(processRegistryDirectory(home),record.id+'.json'),record);saveManagedRuntime(home,runtime);
    try{
      assert.deepEqual(await retireUnconfirmedContainers(home,{peerId}),{notes:[],peerIds:[]});
      assert.ok(ownedProcesses(home).records.some(value=>value.id===record.id));assert.equal(runtimeFor(home,{id:runtime.id})!.value.state,'starting');
      if(unknown==='binding')assert.deepEqual(nativeOwnership(home,peerId),binding);
    }finally{forgetOwnedProcess(record);if(unknown==='ambiguous-native')forgetOwnedProcess(sibling);if(unknown==='binding')forgetNativeOwnership(binding);removeManagedRuntime(runtimeFor(home,{id:runtime.id})!);}
  }
});

test('显式撤销未知容器仍保护已知活原生代次和用户窗口引用',{skip:process.platform!=='win32'},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),identity=await processIdentity(process.pid);t.after(temp.cleanup);
  for(const protection of ['native','runtime','user'] as const){
    const peerId=randomUUID(),record=await unknownContainerFixture(home,peerId),runtime={id:record.proof.launchId!,peerId,owner:managedMarker(home),kind:'owned' as const,state:'starting' as const,createdAt:Date.now(),endpoint:'unix://'+peerId,...(protection==='runtime'?{pid:identity.pid,procStart:identity.startedAt}:{})};
    if(protection==='native'){record.native=identity;atomicJson(path.join(processRegistryDirectory(home),record.id+'.json'),record);}
    saveManagedRuntime(home,runtime);
    try{
      const result=await retireUnconfirmedContainers(home,{peerId,...(protection==='user'?{protectedEndpoints:[{address:runtime.endpoint,active:true} as Endpoint]}:{})});
      assert.deepEqual(result,{notes:[],peerIds:[]});assert.ok(ownedProcesses(home).records.some(value=>value.id===record.id));assert.ok(runtimeFor(home,{id:runtime.id}));
    }finally{forgetOwnedProcess(record);removeManagedRuntime(runtimeFor(home,{id:runtime.id})!);}
  }
});

test('容器退役保留单独的恢复回执观察和关联记录',{skip:process.platform!=='win32'},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),peerId=randomUUID();
  t.after(temp.cleanup);
  const container=await unknownContainerFixture(home,peerId),identity=await processIdentity(process.pid);
  const binding:NativeOwnership={version:1,id:container.proof.launchId!,home,peerId,configHome:home,phase:'unproven',
    createdAt:Date.now(),sessionId:'原会话',handle:'fedcba98'};
  const sibling=await recordOwnedProcess(home,{role:'claude-native',peerId,identity:{...identity,pid:2147483646,startedAt:'1'},
    proof:{kind:'native-session',launchId:randomUUID()}});
  try{
    saveNativeOwnership(binding);
    const retired=await retireUnconfirmedContainers(home,{peerId});
    assert.match(retired.notes.join(' '),/撤销未知容器/);
    assert.deepEqual(retired.peerIds,[]);
    assert.deepEqual(ownedProcesses(home).records,[sibling]);
    assert.deepEqual(nativeOwnership(home,peerId),binding);
  }finally{forgetOwnedProcess(container);forgetOwnedProcess(sibling);forgetNativeOwnership(binding);}
});

test('显式退役异步核验期间出现用户绑定、新进程或新运行时，保留新的归属证据',{skip:process.platform!=='win32'},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),identity=await processIdentity(process.pid);t.after(temp.cleanup);
  for(const change of ['binding','process','runtime'] as const){
    const peerId=randomUUID(),record=await unknownContainerFixture(home,peerId),binding:NativeOwnership={version:1,id:record.proof.launchId!,home,peerId,configHome:home,phase:'intent',createdAt:Date.now()};
    if(change==='binding')saveNativeOwnership(binding);
    const added={...record,id:randomUUID(),role:'proxy' as const,identity,windowsJob:undefined,completionFile:undefined};
    try{
      const retiring=retireUnconfirmedContainers(home,{peerId});
      await Promise.resolve().then(()=>{
        if(change==='binding')saveNativeOwnership({...binding,releasedToUser:true,native:identity});
        else if(change==='process')atomicJson(path.join(processRegistryDirectory(home),added.id+'.json'),added);
        else saveManagedRuntime(home,{id:randomUUID(),peerId,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:'unix://new-holder',createdAt:Date.now(),pid:identity.pid,procStart:identity.startedAt});
      });
      assert.deepEqual(await retiring,{notes:[],peerIds:[]});assert.ok(ownedProcesses(home).records.some(value=>value.id===record.id));
      if(change==='binding')assert.equal(nativeOwnership(home,peerId)!.releasedToUser,true);
      else if(change==='process')assert.ok(ownedProcesses(home).records.some(value=>value.id===added.id));
      else assert.ok(managedRuntimes(home).some(value=>value.value.peerId===peerId));
    }finally{forgetOwnedProcess(record);if(change==='binding')forgetNativeOwnership(nativeOwnership(home,peerId)!);if(change==='process')forgetOwnedProcess(added);for(const runtime of managedRuntimes(home).filter(value=>value.value.peerId===peerId))removeManagedRuntime(runtime);}
  }
});
