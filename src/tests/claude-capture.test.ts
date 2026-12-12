import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { Server } from 'node:net';
import { randomUUID } from 'node:crypto';
import { ClaudeAdapter, type ClaudeReleaseGeneration } from '../hosts/claude/adapter.js';
import {claudeIdentity} from '../hosts/claude/identity.js';
import {claudeChildFile} from '../hosts/claude/claude-child.js';
import { acquireHostControl } from '../hosts/host-control.js';
import { selectHostLaunch } from '../hosts/host-launch.js';
import { runCli } from '../process/host-command.js';
import { bindNativeLaunch, captureNativeProcess, forgetNativeOwnership, nativeOwnership, saveNativeOwnership, type NativeOwnership } from '../process/owned-native.js';
import { currentLinuxBootId, forgetOwnedProcess, ownedProcesses, processRegistryDirectory, rememberOwnedChild, releaseOwnedProcess, recordOwnedProcess, type OwnedProcessRecord } from '../process/owned-processes.js';
import { saveClaudeBackground } from '../hosts/claude/claude-capability.js';
import { atomicJson } from '../shared/files.js';
import { liveProcess, processIdentity } from '../process/process.js';
import { ownedProcessState, stopOwnedProcess } from '../process/process-stop.js';
import { releaseOwnedOfflineStatus } from '../process/process-cleanup.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { Store } from '../storage/store.js';
import { readOnlyNodeFixture, temporaryDirectory } from './support/temporary.js';

async function fixture(t:TestContext,persistent=false){
  const temp=temporaryDirectory(),home=temp.directory,store=new Store(persistent?path.join(home,'nxbridge.db'):':memory:'),
    peer=store.placeholder('claude',home),sessionId=randomUUID(),executable=path.join(home,process.platform==='win32'?'claude.exe':'claude');
  let child:ChildProcess|undefined,processProof:OwnedProcessRecord|undefined,adapter:ClaudeAdapter|undefined;
  t.after(async()=>{
    adapter?.close();
    try{const current=nativeOwnership(home,peer.id,{includePreviousBoot:true});if(current)forgetNativeOwnership(current);}
    finally{
      try{if(processProof)await releaseOwnedProcess(processProof);else if(child?.pid&&child.exitCode===null&&child.signalCode===null){const closed=once(child,'exit');child.kill();await closed;}}
      finally{store.close();await temp.cleanup();}
    }
  });
  readOnlyNodeFixture(executable);
  const spawned=child=spawn(executable,['-e',"process.title='claude';process.send('ready');process.disconnect();setInterval(()=>{},1000)"],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});

  const exited=new Promise<void>(resolve=>spawned.once('exit',()=>resolve()));
  await once(spawned,'message');
  processProof=await rememberOwnedChild(home,child,'claude-native',{peerId:peer.id,sessionId,configHome:home});assert.ok(processProof);
  const identity=processProof.identity,record={sessionId,cwd:home,procStart:identity.procStartFt??identity.procStart??identity.startedAt,messagingSocketPath:'native-inbox',pid:identity.pid,kind:'bg',unwatched:true};
  mkdirSync(path.join(home,'sessions'));mkdirSync(path.join(home,'run'));const file=path.join(home,'sessions',identity.pid+'.json');writeFileSync(file,JSON.stringify(record),'utf8');
  const proof:NativeOwnership={version:1,id:randomUUID(),home,peerId:peer.id,configHome:home,phase:'bound',createdAt:Date.now(),sessionId,handle:'abc00001',native:{pid:identity.pid,startedAt:identity.startedAt}};
  saveNativeOwnership(proof);
  adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeBinary:executable,claudeHome:home},home);const agent={id:proof.handle,sessionId,pid:identity.pid,kind:'background',status:'idle'};
  adapter.list=async()=>[agent];
  return{home,store,peer,record,file,proof,identity,agent,adapter,processProof,exited};
}

async function assertExited(f:Awaited<ReturnType<typeof fixture>>){
  assert.equal(await ownedProcessState(f.identity),'dead');
  await f.exited;
  assert.equal(liveProcess(f.identity.pid),false);
}

function identityQueries(t:TestContext,pid:number){
  const prototype=ChildProcess.prototype as unknown as {spawn:(options:any)=>unknown},original=prototype.spawn,count={value:0};
  t.mock.method(prototype,'spawn',function(this:ChildProcess,options:any){

    if(options.args?.[1]==='read-result'&&options.args[2]==='ancestors'&&options.args[3]===String(pid)&&options.args[4]==='1')count.value++;
    return Reflect.apply(original,this,[options]);
  });
  return count;
}

test('Claude 暂未发布 PID 但原控制器仍存活时不重复恢复、不替换启动归属',async t=>{
  const f=await fixture(t),proof={...f.proof,native:{pid:2147483647,startedAt:'已退出的原生子进程'}};
  saveNativeOwnership(proof);saveClaudeBackground(f.home,(f.adapter as any).config,{available:true,checkedAt:Date.now()});
  await recordOwnedProcess(f.home,{role:'claude-native',identity:f.identity,peerId:f.peer.id,sessionId:f.record.sessionId,configHome:f.home,proof:{kind:'native-session',launchId:proof.id}});
  f.adapter.list=async()=>[{...f.agent,pid:undefined}];let submissions=0;
  await assert.rejects(f.adapter.wake({...f.peer,owner:'nxbridge',sessionId:f.record.sessionId},undefined,undefined,()=>{submissions++;}),{code:'claude_start_pending'});
  assert.equal(submissions,0);assert.deepEqual(nativeOwnership(f.home,f.peer.id),proof);
  const waiting=(f.adapter as any).nativeRestartWaits.get(f.peer.id);waiting.at-=60000;
  await assert.rejects(f.adapter.wake({...f.peer,owner:'nxbridge',sessionId:f.record.sessionId},undefined,undefined,()=>{submissions++;}),{code:'claude_native_recovery_waiting'});
  assert.equal(submissions,0);assert.deepEqual(nativeOwnership(f.home,f.peer.id),proof);
});

test('旧启动回执没有 supervisor 字段时也等待同一 handle，不重新恢复出副本',async t=>{
  const f=await fixture(t),proof={...f.proof,native:{pid:2147483647,startedAt:'已退出'}};saveNativeOwnership(proof);
  saveClaudeBackground(f.home,(f.adapter as any).config,{available:true,checkedAt:Date.now()});f.adapter.list=async()=>[{...f.agent,pid:undefined,state:'working'}];
  await assert.rejects(f.adapter.wake({...f.peer,owner:'nxbridge',sessionId:f.record.sessionId}),{code:'claude_start_pending'});
  (f.adapter as any).nativeRestartWaits.get(f.peer.id).at-=60000;
  await assert.rejects(f.adapter.wake({...f.peer,owner:'nxbridge',sessionId:f.record.sessionId}),{code:'claude_native_recovery_waiting'});
  assert.deepEqual(nativeOwnership(f.home,f.peer.id),proof);
});

test('原生 PID 先于后台列表到达时，不缓存瞬时缺失阻塞后续身份核验',async t=>{
  const f=await fixture(t),input={host:'claude' as const,sessionId:f.record.sessionId,cwd:f.home,kind:'root' as const,endpoint:{mode:'claude-inbox' as const,address:'native-inbox',epoch:'test',pid:f.identity.pid,procStart:f.identity.startedAt}};
  let queries=0;f.adapter.list=async()=>++queries===1?[]:[f.agent];
  assert.equal(await f.adapter.corroborateRegistration(input,f.proof),undefined);
  assert.equal((await f.adapter.corroborateRegistration(input,f.proof))?.native?.pid,f.identity.pid);assert.equal(queries,2);
});

for(const [publication,prefix] of [['empty',''],['partial','{"sessionId":']] as const)
for(const entry of ['identity','discover','capture'] as const)test('原生登记先截断后发布时等待完整事实，不丢弃同次后台：'+publication+'/'+entry,async t=>{
  const f=await fixture(t),read=fs.readFileSync;let reads=0,timer:ReturnType<typeof setTimeout>|undefined;
  if(entry==='discover')forgetNativeOwnership(f.proof);
  writeFileSync(f.file,prefix,'utf8');
  t.mock.method(fs,'readFileSync',((file:Parameters<typeof fs.readFileSync>[0],...args:any[])=>{
    if(file===f.file&&++reads===1)timer=setTimeout(()=>atomicJson(f.file,f.record),60);
    return Reflect.apply(read,fs,[file,...args]);
  }) as typeof read);syncBuiltinESMExports();
  try{
    if(entry==='identity'){
      const result=await claudeIdentity(f.record.sessionId,{pid:f.identity.pid,home:f.home,timeout:2000,readNative:async()=>({
        pid:f.identity.pid,parentPid:f.identity.parentPid??process.pid,image:f.identity.image??'',launchImage:f.identity.launchImage??f.identity.image??'',
        procStart:f.identity.startedAt,procStartTicks:f.identity.procStart??'',commandLine:'',
      })});
      assert.equal(result.record.sessionId,f.record.sessionId);assert.equal(result.pid,f.identity.pid);
    }else if(entry==='discover')assert.equal((await f.adapter.discover(f.record.sessionId,f.peer.id))?.endpoint.pid,f.identity.pid);
    else assert.equal((await captureNativeProcess(f.proof,f.agent,undefined,performance.now()+2000)).native?.startedAt,f.identity.startedAt);
    assert.ok(reads>=2);assert.equal(liveProcess(f.identity.pid),true);
    if(entry!=='discover')assert.equal(nativeOwnership(f.home,f.peer.id)?.id,f.proof.id);
  }finally{clearTimeout(timer);t.mock.restoreAll();syncBuiltinESMExports();}
});

test('名为 Claude 的活祖先没有登记文件时立即继续，不能耗尽十秒身份预算',async t=>{
  const f=await fixture(t);fs.unlinkSync(f.file);
  const began=performance.now();
  await assert.rejects(claudeIdentity(f.record.sessionId,{pid:f.identity.pid,home:f.home,readNative:async()=>({
    pid:f.identity.pid,parentPid:f.identity.parentPid??process.pid,image:f.identity.image??'',launchImage:f.identity.launchImage??f.identity.image??'',
    procStart:f.identity.startedAt,procStartTicks:f.identity.procStart??'',commandLine:'',
  })}),{code:'claude_identity_missing'});
  assert.ok(performance.now()-began<1500,'没有登记的控制命令不能按正在发布会话处理');
  assert.equal(liveProcess(f.identity.pid),true);
});

test('已有零字节登记仍只等原身份预算，耗尽后保留未知且不修改后台',async t=>{
  const f=await fixture(t);writeFileSync(f.file,'','utf8');const began=performance.now();
  await assert.rejects(claudeIdentity(f.record.sessionId,{pid:f.identity.pid,home:f.home,timeout:100,readNative:async()=>({
    pid:f.identity.pid,parentPid:f.identity.parentPid??process.pid,image:f.identity.image??'',launchImage:f.identity.launchImage??f.identity.image??'',
    procStart:f.identity.startedAt,procStartTicks:f.identity.procStart??'',commandLine:'',
  })}),{code:'claude_session_unverified'});
  assert.ok(performance.now()-began<1500);assert.equal(fs.readFileSync(f.file,'utf8'),'');assert.equal(liveProcess(f.identity.pid),true);
  assert.deepEqual(nativeOwnership(f.home,f.peer.id),f.proof);
});

test('Claude 身份查询开始前预算耗尽时保留待核验状态',async()=>{
  await assert.rejects(claudeIdentity(undefined,{timeout:0}),{code:'claude_session_unverified'});
});

test('Claude 登记读取耗尽身份预算时，有效结果和文件缺失都只能保留待核验',async t=>{
  const f=await fixture(t),read=fs.readFileSync,timeout=2000;
  let now=1000,reads=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.method(fs,'readFileSync',((file:Parameters<typeof fs.readFileSync>[0],...args:any[])=>{
    try{return Reflect.apply(read,fs,[file,...args]);}
    finally{if(file===f.file){now+=timeout;reads++;}}
  }) as typeof read);syncBuiltinESMExports();
  try{
    const identify=()=>claudeIdentity(f.record.sessionId,{pid:f.identity.pid,home:f.home,timeout,readNative:async()=>({
      pid:f.identity.pid,parentPid:f.identity.parentPid??process.pid,image:f.identity.image??'',launchImage:f.identity.launchImage??f.identity.image??'',
      procStart:f.identity.startedAt,procStartTicks:f.identity.procStart??'',commandLine:'',
    })});
    await assert.rejects(identify(),{code:'claude_session_unverified'});
    assert.equal(reads,1);
    fs.unlinkSync(f.file);
    now=1000;
    await assert.rejects(identify(),{code:'claude_session_unverified'});
    assert.equal(reads,2);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('无关托管记录损坏不阻塞发现和唤醒，自己的记录无法读取时仍阻止全部入口',async t=>{
  const f=await fixture(t),peer={...f.peer,owner:'nxbridge' as const,sessionId:f.record.sessionId};
  const foreign=claudeChildFile(f.home,'unrelated-member');writeFileSync(foreign,'{"version":','utf8');
  saveClaudeBackground(f.home,(f.adapter as any).config,{available:true,checkedAt:Date.now()});
  assert.equal((await f.adapter.discover(peer.sessionId,peer.id))?.endpoint.pid,f.identity.pid);
  await f.adapter.wake(peer);assert.equal(liveProcess(f.identity.pid),true);assert.equal(nativeOwnership(f.home,f.peer.id)?.id,f.proof.id);
  const own=claudeChildFile(f.home,peer.id);writeFileSync(own,'','utf8');
  for(const operation of [()=>f.adapter.discover(peer.sessionId,peer.id),()=>f.adapter.wake(peer),()=>f.adapter.release(peer)])await assert.rejects(operation,{code:'claude_child_unverified'});
  assert.equal(fs.readFileSync(own,'utf8'),'');assert.equal(fs.readFileSync(foreign,'utf8'),'{"version":');assert.equal(liveProcess(f.identity.pid),true);
});

test('登记一直不完整时保留原后台和启动绑定，不把读失败当成应另起副本',async t=>{
  const f=await fixture(t);writeFileSync(f.file,'{"private":"不能进入诊断的正文','utf8');let observed=false;
  await assert.rejects(captureNativeProcess(f.proof,f.agent,()=>{observed=true;},performance.now()+100),error=>{
    assert.equal((error as {code:string}).code,'claude_session_unverified');assert.equal(String(error).includes('不能进入诊断的正文'),false);return true;
  });
  assert.equal(observed,false);assert.deepEqual(nativeOwnership(f.home,f.peer.id),f.proof);assert.equal(liveProcess(f.identity.pid),true);
});

test('登记补写等待期间已交给用户的后台不能再被认领',async t=>{
  const f=await fixture(t),read=fs.readFileSync,released={...f.proof,releasedToUser:true};let timer:ReturnType<typeof setTimeout>|undefined,observed=false;
  writeFileSync(f.file,'{"sessionId":','utf8');
  t.mock.method(fs,'readFileSync',((file:Parameters<typeof fs.readFileSync>[0],...args:any[])=>{
    if(file===f.file&&!timer)timer=setTimeout(()=>{saveNativeOwnership(released);atomicJson(f.file,f.record);},40);
    return Reflect.apply(read,fs,[file,...args]);
  }) as typeof read);syncBuiltinESMExports();
  try{
    await assert.rejects(captureNativeProcess(f.proof,f.agent,()=>{observed=true;},performance.now()+2000),{code:'process_record_changed'});
    assert.equal(observed,false);assert.deepEqual(nativeOwnership(f.home,f.peer.id),released);assert.equal(liveProcess(f.identity.pid),true);
  }finally{clearTimeout(timer);t.mock.restoreAll();syncBuiltinESMExports();}
});

for(const [epoch,label] of [['current','当前启动'],['previous','上次启动'],['legacy','未记录启动代号']] as const)
  test(`同 PID 和代次的已登记记录按平台核对启动身份：${label}`,async t=>{
    const f=await fixture(t),bootId=currentLinuxBootId(),file=path.join(processRegistryDirectory(f.home),f.processProof.id+'.json');
    if(process.platform==='linux')assert.ok(bootId);
    const existing:OwnedProcessRecord={...f.processProof,proof:{kind:'native-session',launchId:f.proof.id},
      bootId:epoch==='current'?bootId:epoch==='previous'?'previous-boot':undefined,
      bootTime:epoch==='previous'?0:f.processProof.bootTime};
    atomicJson(file,existing);
    try{
      await captureNativeProcess(f.proof,f.agent);
      const records=ownedProcesses(f.home).records;
      const newGeneration=process.platform==='linux'&&epoch==='previous';
      assert.equal(records.length,newGeneration?2:1);
      assert.equal(records.find(record=>record.id===existing.id)?.bootId,existing.bootId);
      const fresh=records.find(record=>record.id!==existing.id);
      if(newGeneration){
        assert.ok(fresh);assert.equal(fresh.bootId,bootId);
        assert.deepEqual(fresh.proof,{kind:'native-session',launchId:f.proof.id});
        assert.deepEqual([fresh.identity.pid,fresh.identity.startedAt],[f.identity.pid,f.identity.startedAt]);
      }
      await captureNativeProcess(f.proof,f.agent);
      assert.deepEqual(ownedProcesses(f.home).records.map(record=>record.id).sort(),records.map(record=>record.id).sort());
    }finally{

      atomicJson(file,f.processProof);
      for(const record of ownedProcesses(f.home).records)if(record.id!==f.processProof.id)forgetOwnedProcess(record);
    }
  });

for(const transferred of [false,true])test(`没有启动绑定时，Claude 唤醒和停止只接受仍有效的原生进程归属（${transferred?'已转交':'启动代号变化'}）`,async t=>{
  const f=await fixture(t),peer={...f.peer,owner:'nxbridge' as const,sessionId:f.record.sessionId};
  const file=path.join(processRegistryDirectory(f.home),f.processProof.id+'.json');
  forgetNativeOwnership(f.proof);
  saveClaudeBackground(f.home,(f.adapter as any).config,{available:true,checkedAt:Date.now()});
  atomicJson(path.join(f.home,'daemon.status.json'),{supervisorPid:f.identity.pid,supervisorProcStart:f.record.procStart});
  atomicJson(file,transferred?{...f.processProof,releasedToUser:true}:{...f.processProof,bootId:'previous-boot',bootTime:0});
  try{
    let stopChecks=0;
    const blocked=Error('隔离夹具不提交停止请求'),beforeStop=()=>{stopChecks++;throw blocked;};
    if(transferred||process.platform==='linux'){
      await assert.rejects(f.adapter.wake(peer),{code:'claude_launch_unverified'});
      await assert.rejects(f.adapter.release(peer,beforeStop),{code:'claude_launch_unverified'});
      assert.equal(stopChecks,0);
    }else{
      await f.adapter.wake(peer);
      await assert.rejects(f.adapter.release(peer,beforeStop),error=>error===blocked);
      assert.equal(stopChecks,1,'Windows 的原生进程代次不依赖启动时钟推断');
    }
  }finally{atomicJson(file,f.processProof);}
});

async function stopFixture(t:TestContext,f:Awaited<ReturnType<typeof fixture>>,updates:ReadonlyArray<readonly [string,unknown]>=[]){
  const program=path.join(f.home,'claude-stop.cjs'),sentinel=path.join(f.home,'stop-submitted');
  writeFileSync(program,`
    const fs=require('node:fs');
    if(process.argv.includes('stop')){
      fs.writeFileSync(${JSON.stringify(sentinel)},'stop');
      for(const [filename,value] of ${JSON.stringify(updates)})fs.writeFileSync(filename,JSON.stringify(value));
    }
  `,'utf8');
  const supervisor=await fixture(t);
  await recordOwnedProcess(f.home,{role:'test-daemon',identity:supervisor.identity,configHome:f.home,parent:supervisor.processProof.parent,proof:{kind:'spawn'}});
  atomicJson(path.join(f.home,'daemon.status.json'),{supervisorPid:supervisor.identity.pid,supervisorProcStart:supervisor.record.procStart});
  const adapter=new ClaudeAdapter({...DEFAULT_CONFIG,claudeBinary:program,claudeHome:f.home},f.home);
  const list=async()=>{
    if(existsSync(sentinel)&&!nativeOwnership(f.home,f.peer.id)&&await ownedProcessState(f.identity)==='alive')await stopOwnedProcess(f.identity);
    return await ownedProcessState(f.identity)==='dead'?[{...f.agent,pid:undefined,state:'stopped'}]:[f.agent];
  };
  adapter.list=list;
  Object.assign(adapter,{officialNativeInventory:async(_scope:unknown,supervisor:unknown)=>({agents:await list(),supervisor,launch:{}}),
    stopOfficialNativeReservation:async(_reservation:unknown,_launch:unknown,guard:()=>void)=>{
      const launch=selectHostLaunch('claude',{...DEFAULT_CONFIG,claudeBinary:program,claudeHome:f.home},{home:f.home,configHome:f.home});
      await runCli('claude',['stop',f.proof.handle!],{home:f.home,launch,beforeSpawn:guard});
      if(!updates.length)await stopOwnedProcess(f.identity);
      return '';
    }});
  t.after(()=>adapter.close());
  return{adapter,sentinel,peer:{...f.peer,owner:'nxbridge' as const,sessionId:f.record.sessionId}};
}

function stopGeneration(proof:NativeOwnership):Extract<ClaudeReleaseGeneration,{kind:'native'}>{
  return{kind:'native',peerId:proof.peerId,sessionId:proof.sessionId!,configHome:proof.configHome,launchId:proof.id,
    handle:proof.handle!,native:proof.native!,bootId:proof.bootId};
}

type RetirementTestRow={id?:string;sessionId:string;kind:string;state:string;pid?:number;status?:string};
const retiredHistory=(f:Awaited<ReturnType<typeof fixture>>):RetirementTestRow=>
  ({id:f.agent.id,sessionId:f.agent.sessionId,kind:'background',state:'done'});
const registerSupervisor=(home:string,identity:Awaited<ReturnType<typeof processIdentity>>)=>
  atomicJson(path.join(home,'daemon.status.json'),{supervisorPid:identity.pid,supervisorProcStart:identity.procStartFt??identity.procStart});

test('已确认停止的历史条目只在原管理器、唯一预约和全部代次退出时结算',async t=>{
  const f=await fixture(t),late=await fixture(t),supervisor=await processIdentity(process.pid);
  registerSupervisor(f.home,supervisor);
  const peer={...f.peer,sessionId:f.proof.sessionId!},generation=stopGeneration(f.proof),history=retiredHistory(f);
  const live={...f.agent,state:'done'},expected={pid:supervisor.pid,startedAt:supervisor.startedAt};
  let agents:RetirementTestRow[]|undefined=[live],stops=0,acknowledged=0,settled=0;
  let successorReads:number|undefined;
  Object.assign(f.adapter,{
    officialNativeInventory:async(_scope:unknown,observed:unknown)=>{
      if(successorReads!==undefined&&++successorReads===2)agents=[{...live,pid:process.ppid}];
      return agents&&{agents,supervisor:observed,launch:{}};
    },
    stopOfficialNativeReservation:async(_reservation:unknown,_launch:unknown,guard:()=>void)=>{
      assert.equal(++stops,1);guard();await releaseOwnedProcess(f.processProof);
      agents=undefined;
    },
  });
  const release=()=>f.adapter.release(peer,undefined,{generation,guard:()=>{},observeStopOnly:acknowledged>0,
    acknowledgeStop:()=>{
      acknowledged++;
      assert.deepEqual(nativeOwnership(f.home,peer.id)?.stopReceipt,{
        launchId:generation.launchId,handle:generation.handle,sessionId:generation.sessionId,configHome:generation.configHome,
        native:generation.native,supervisor:expected,
      });
    },
    settled:receipt=>{
      settled++;f.adapter.cleanupNativeRetirement(peer.id,generation,receipt!,()=>{});
    },
  });
  const pending=()=>assert.rejects(release(),{code:'claude_native_retirement_waiting'});
  await pending();
  assert.equal(acknowledged,1);await assertExited(f);
  for(const rows of [[{...history,pid:f.identity.pid}],[{...history,status:'idle'}],[history,{...history,id:'另一个 handle',state:'stopped'}]]){
    agents=rows;await pending();
  }
  agents=[history];
  registerSupervisor(f.home,late.identity);
  await pending();
  registerSupervisor(f.home,supervisor);
  const owned=await recordOwnedProcess(f.home,{role:'claude-native',identity:late.identity,peerId:peer.id,
    sessionId:generation.sessionId,configHome:f.home,handle:generation.handle,proof:{kind:'native-session',launchId:generation.launchId}});
  await pending();
  assert.equal(settled,0);assert.equal(stops,1);
  assert.equal(await ownedProcessState(late.identity),'alive');
  await releaseOwnedProcess(late.processProof);

  successorReads=0;
  await pending();
  assert.equal(successorReads,2);assert.equal(settled,0);assert.equal(stops,1);
  successorReads=undefined;agents=[history];
  await release();
  assert.equal(settled,1);assert.equal(nativeOwnership(f.home,peer.id),undefined);
  assert.ok(!ownedProcesses(f.home).records.some(record=>record.id===owned.id));
});

test('官方停止回执先于原代次退出，短暂收尾后可在同一次退役中结算',async t=>{
  const f=await fixture(t),supervisor=await processIdentity(process.pid),generation=stopGeneration(f.proof);
  registerSupervisor(f.home,supervisor);
  let stops=0,observations=0;
  Object.assign(f.adapter,{
    officialNativeInventory:async(_scope:unknown,observed:unknown)=>{
      if(stops){
        assert.equal(nativeOwnership(f.home,f.peer.id)?.stopReceipt?.launchId,generation.launchId);
        if(++observations===2)await releaseOwnedProcess(f.processProof);
      }
      return{agents:[observations>=2?retiredHistory(f):{...f.agent,state:'done'}],supervisor:observed,launch:{}};
    },
    stopOfficialNativeReservation:async(_reservation:unknown,_launch:unknown,guard:()=>void)=>{
      guard();assert.equal(++stops,1);
    },
  });
  let settlements=0;
  await f.adapter.release({...f.peer,sessionId:generation.sessionId},undefined,{generation,guard:()=>{},
    settled:receipt=>{assert.ok(receipt);settlements++;f.adapter.cleanupNativeRetirement(f.peer.id,generation,receipt,()=>{});}});
  assert.equal(stops,1);assert.equal(observations,3);assert.equal(settlements,1);
  assert.equal(nativeOwnership(f.home,f.peer.id),undefined);await assertExited(f);
});

test('离线回收不从空 PID 的历史条目推断停止，已有精确回执时重启后可继续核验',async t=>{
  const f=await fixture(t,true),supervisor=await processIdentity(process.pid),history=retiredHistory(f);
  registerSupervisor(f.home,supervisor);
  const {kind:_kind,peerId,...reservation}=stopGeneration(f.proof),lease={key:'隔离原窗口',epoch:'原窗口代次',
    host:'claude' as const,peerId,sessionId:reservation.sessionId,configHome:f.home,pid:f.identity.pid,
    procStart:f.identity.startedAt,active:true,transitioning:false,observedAt:Date.now()};
  f.store.updatePeer(peerId,{sessionId:reservation.sessionId});
  f.store.bindings.save(lease);
  f.store.saveEndpoint({peerId,mode:'claude-inbox',address:f.record.messagingSocketPath,configHome:f.home,epoch:'原端点',
    bindingEpoch:lease.epoch,pid:lease.pid,procStart:lease.procStart,active:true,seenAt:Date.now()});
  assert.equal(f.store.claudeRetirement(peerId),undefined);
  let agents:RetirementTestRow[]|undefined=[history],stops=0;
  t.mock.method(ClaudeAdapter.prototype as any,'officialNativeInventory',async(_scope:unknown,observed:unknown)=>{
    if(stops)assert.ok(nativeOwnership(f.home,f.peer.id)?.stopReceipt,'读取停止后的清单前必须保存回执');
    return agents&&{agents,supervisor:observed,launch:{}};
  });
  t.mock.method(ClaudeAdapter.prototype as any,'stopOfficialNativeReservation',async(_reservation:unknown,_launch:unknown,guard:()=>void)=>{
    assert.equal(++stops,1);guard();
    assert.equal(f.store.claudeRetirement(peerId)?.lease?.key,lease.key,'停止前写入旧协调器留下的准确窗口租约');
    await releaseOwnedProcess(f.processProof);agents=undefined;
  });
  const release=()=>releaseOwnedOfflineStatus(f.home,{...DEFAULT_CONFIG,claudeHome:f.home});

  const dead={...f.proof,native:{pid:f.identity.pid,startedAt:'原进程代次已结束'}};
  saveNativeOwnership(dead);
  assert.equal((await release()).pending,true);
  assert.deepEqual(nativeOwnership(f.home,f.peer.id),dead);assert.equal(stops,0);
  saveNativeOwnership(f.proof);
  agents=[{...f.agent,state:'done'}];
  assert.equal((await release()).pending,true);await assertExited(f);
  const stopped=nativeOwnership(f.home,f.peer.id)!;
  assert.equal(stopped.stopReceipt?.launchId,f.proof.id);
  assert.equal(f.store.claudeRetirement(peerId)?.stopAcknowledged,true);
  agents=[{...history,pid:f.identity.pid}];
  assert.equal((await release()).pending,true);assert.equal(stops,1);
  agents=[history];
  saveNativeOwnership({...stopped,stopReceipt:{...stopped.stopReceipt!,handle:'不同 handle 的回执'}});
  assert.equal((await release()).pending,true);
  saveNativeOwnership(stopped);
  assert.equal(f.store.claudeRetirement(peerId)?.settled,undefined);
  const wrapping=await fixture(t);
  await recordOwnedProcess(f.home,{role:'claude-native',identity:wrapping.identity,peerId,sessionId:reservation.sessionId,
    configHome:f.home,handle:reservation.handle,proof:{kind:'native-session',launchId:reservation.launchId}});
  let observedAfterReceipt=0;
  t.mock.method(ClaudeAdapter.prototype as any,'officialNativeInventory',async(_scope:unknown,observed:unknown)=>{
    if(++observedAfterReceipt===2)await releaseOwnedProcess(wrapping.processProof);
    return{agents:[history],supervisor:observed,launch:{}};
  });
  const cleanup=ClaudeAdapter.prototype.cleanupNativeRetirement;
  let cleanupAttempts=0;
  t.mock.method(ClaudeAdapter.prototype,'cleanupNativeRetirement',function(this:ClaudeAdapter,...args:Parameters<typeof cleanup>){
    assert.ok(f.store.claudeRetirement(peerId)?.settled,'先提交原预约的结算，再删除外部凭证');
    if(++cleanupAttempts===1)throw Error('隔离夹具：结算后清理中断');
    return cleanup.apply(this,args);
  });
  assert.equal((await release()).pending,true);
  assert.ok(nativeOwnership(f.home,peerId));
  assert.equal(observedAfterReceipt,3,'在同一回收里先确认旧包装进程退出，再复读官方清单');
  assert.equal(f.store.bindings.current(peerId),undefined);assert.equal(f.store.endpoint(peerId),undefined);
  assert.deepEqual(await release(),{notes:[],pending:false,settledClaude:[{peerId,launchId:reservation.launchId,sessionId:reservation.sessionId}]});
  assert.equal(f.store.claudeRetirement(peerId),undefined);
  assert.equal(stops,1);assert.equal(cleanupAttempts,2);assert.equal(nativeOwnership(f.home,f.peer.id),undefined);
});

for(const initial of ['空清单','终态条目'])test('结算前复读清单并保留后发的原生代次：'+initial,async t=>{
  const f=await fixture(t),supervisor=await processIdentity(process.pid),generation=stopGeneration(f.proof);
  registerSupervisor(f.home,supervisor);await releaseOwnedProcess(f.processProof);
  let reads=0;
  Object.assign(f.adapter,{
    officialNativeInventory:async(_scope:unknown,observed:unknown)=>({
      agents:++reads===1?(initial==='空清单'?[]:[{...retiredHistory(f),state:'stopped'}]):[{...f.agent,pid:supervisor.pid}],
      supervisor:observed,launch:{},
    }),
    stopOfficialNativeReservation:()=>assert.fail('仅核验原预约，无权停止后继进程'),
  });
  await assert.rejects(f.adapter.release({...f.peer,sessionId:generation.sessionId},undefined,
    {generation,guard:()=>{},settled:()=>assert.fail('后继代次已发布，不可结算')}),{code:'claude_native_retirement_waiting'});
  assert.equal(reads,2);assert.deepEqual(nativeOwnership(f.home,f.peer.id),f.proof);
});

test('原生控制排队超时后，后续命令仍等待当前进程退出',async()=>{
  const command=path.join(process.cwd(),'隔离控制队列'),unlock=await acquireHostControl(command);
  try{
    const timedOut=acquireHostControl(command,performance.now()+40);
    let entered=false;
    const following=acquireHostControl(command).then(release=>{entered=true;release();});
    await assert.rejects(timedOut,{code:'timeout'});
    assert.equal(entered,false);
    unlock();await following;assert.equal(entered,true);
  }finally{unlock();}
});

test('旧版原生停止回执仅观察官方终态，核验期间出现后继归属则保留',async t=>{
  const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f);
  forgetNativeOwnership(f.proof);
  const generation=stopGeneration(f.proof),successor={...f.proof,id:randomUUID()};
  let state='working',publishSuccessor=false,settled=0;
  Object.assign(adapter,{officialNativeInventory:async(_scope:unknown,supervisor:unknown)=>{
    if(publishSuccessor)saveNativeOwnership(successor);
    return {agents:[{...f.agent,pid:undefined,state}],supervisor,launch:{}};
  }});
  const release=()=>adapter.release(peer,undefined,{generation,guard:()=>{},
    observeStopOnly:true,legacyStopObservation:true,settled:receipt=>{
      assert.deepEqual(receipt?.native,f.proof.native);settled++;
    }});
  await assert.rejects(release(),{code:'claude_native_retirement_waiting'});
  state='stopped';
  await assert.rejects(release(),{code:'claude_native_retirement_waiting'});
  await releaseOwnedProcess(f.processProof);await assertExited(f);
  state='working';
  await assert.rejects(release(),{code:'claude_native_retirement_waiting'});
  state='stopped';publishSuccessor=true;
  await assert.rejects(release(),{code:'claude_native_retirement_waiting'});
  assert.equal(settled,0);assert.deepEqual(nativeOwnership(f.home,peer.id),successor);
  publishSuccessor=false;forgetNativeOwnership(successor);
  await release();
  assert.equal(settled,1);assert.equal(nativeOwnership(f.home,peer.id),undefined);assert.equal(existsSync(sentinel),false);
});

for(const state of ['stopped','working'] as const)test('精确退役保留异成员 worker、异会话和异配置目录的进程：'+state,async t=>{
  const f=await fixture(t),other=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f);
  atomicJson(path.join(f.home,'daemon.status.json'),{supervisorPid:other.identity.pid,supervisorProcStart:other.record.procStart});
  atomicJson(f.file,{...f.record,pid:f.identity.pid,kind:'bg',unwatched:true});
  await recordOwnedProcess(f.home,{role:'claude-native',identity:f.identity,peerId:peer.id,sessionId:peer.sessionId,
    configHome:f.home,handle:f.proof.handle,proof:{kind:'native-session',launchId:f.proof.id}});
  await captureNativeProcess(f.proof,f.agent,undefined,performance.now()+5000);
  const original=nativeOwnership(f.home,f.peer.id)!;

  const foreignPeer=randomUUID(),foreignChild=claudeChildFile(f.home,foreignPeer);
  atomicJson(foreignChild,{version:1,peerId:foreignPeer,sessionId:peer.sessionId,phase:'active',
    worker:other.identity,native:other.identity,configHome:f.home,address:'foreign-worker'});
  const record=(sessionId:string,configHome:string)=>recordOwnedProcess(f.home,{role:'claude-native',identity:other.identity,
    peerId:peer.id,sessionId,configHome,handle:original.handle,proof:{kind:'native-session',launchId:original.id}});
  const unrelated=await Promise.all([record(randomUUID(),f.home),record(peer.sessionId,other.home)]);
  const official={supervisor:other.identity,launch:{}};
  Object.assign(adapter,{officialNativeInventory:async()=>({...official,agents:await ownedProcessState(f.identity)==='dead'?
    [{...f.agent,pid:undefined,state}]:[f.agent]})});
  Object.assign(adapter,{stopOfficialNativeReservation:async(expected:ReturnType<typeof stopGeneration>,_launch:unknown,guard:()=>void)=>{
    assert.equal(expected.handle,f.proof.handle);guard();writeFileSync(sentinel,'stop','utf8');
    await releaseOwnedProcess(f.processProof);return '';
  }});
  let settled=0;
  try{
    const release=adapter.release(peer,undefined,{generation:stopGeneration(original),guard:()=>{},settled:receipt=>{
      settled++;adapter.cleanupNativeRetirement(peer.id,stopGeneration(original),receipt!,()=>{});
    }});
    if(state==='working')await assert.rejects(release,{code:'claude_native_retirement_waiting'});
    else await release;
    assert.equal(settled,state==='stopped'?1:0);await assertExited(f);
    assert.equal(existsSync(sentinel),true);assert.equal(await ownedProcessState(other.identity),'alive');
    assert.equal(existsSync(foreignChild),true);
    const current=nativeOwnership(f.home,peer.id);
    if(state==='stopped')assert.equal(current,undefined);
    else{
      assert.equal(current?.stopReceipt?.launchId,original.id);
      const {stopReceipt:_,...preserved}=current!;
      assert.deepEqual(preserved,original);
    }
    for(const foreign of unrelated)assert.ok(ownedProcesses(f.home).records.some(record=>record.id===foreign.id));
  }finally{for(const foreign of unrelated)forgetOwnedProcess(foreign);}
});

test('同一个 handle 在退役等候时真实捕获后继 PTY，旧租约不能停止后继',{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f);
  const executable=path.join(f.home,process.platform==='win32'?'claude.exe':'claude');
  const parent=spawn(executable,['-e',`const c=require('node:child_process').spawn(process.execPath,['-e',"process.title='claude';process.send('ready');setInterval(()=>{},1000)"],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});c.once('message',()=>process.send(c.pid));setInterval(()=>{},1000);`,'--','--bg-pty-host'],
    {stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
  const closed=once(parent,'exit'),message=once(parent,'message');
  const parentProof=await rememberOwnedChild(f.home,parent,'claude-native',{peerId:peer.id,configHome:f.home,sessionId:peer.sessionId},f.proof.id);
  let successor:Awaited<ReturnType<typeof processIdentity>>|undefined;
  t.after(async()=>{
    const owned=successor&&ownedProcesses(f.home).records.find(record=>record.identity.pid===successor!.pid);
    if(owned)await releaseOwnedProcess(owned);
    if(successor&&await ownedProcessState(successor)==='alive')await stopOwnedProcess(successor);
    if(parentProof)await releaseOwnedProcess(parentProof);
    await closed;
  });
  const pid=(await message)[0] as number;
  successor=await processIdentity(pid);
  const parentIdentity=await processIdentity(parent.pid!);
  atomicJson(path.join(f.home,'daemon.status.json'),{supervisorPid:parentIdentity.pid,
    supervisorProcStart:parentIdentity.procStartFt??parentIdentity.procStart??parentIdentity.startedAt});
  atomicJson(path.join(f.home,'sessions',pid+'.json'),{...f.record,pid,procStart:successor.procStartFt??successor.procStart??successor.startedAt});
  const scope=stopGeneration(f.proof);
  let capturedNext=false;
  (adapter as any).officialNativeInventory=async()=>{
    await releaseOwnedProcess(f.processProof);
    const next={...f.agent,pid};
    await captureNativeProcess(f.proof,next,undefined,performance.now()+5000);
    capturedNext=true;
    return{agents:[next],supervisor:parentIdentity,launch:{}};
  };
  let settled=false;
  await assert.rejects(adapter.release(peer,undefined,{generation:scope,guard:()=>{},settled:()=>{settled=true;}}),error=>{
    assert.ok(capturedNext,error instanceof Error?error.stack:String(error));
    return (error as {code:string}).code==='claude_native_retirement_waiting';
  });
  assert.equal(nativeOwnership(f.home,peer.id)?.native?.pid,pid);
  assert.equal(settled,false);assert.equal(existsSync(sentinel),false);assert.equal(await ownedProcessState(successor),'alive');
});

test('无关托管记录损坏不阻塞原生后台释放的提交前核验',async t=>{
  const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f),blocked=Error('隔离夹具不提交原生停止');let checks=0;
  writeFileSync(claudeChildFile(f.home,'unrelated-member'),'','utf8');
  await assert.rejects(adapter.release(peer,()=>{checks++;throw blocked;}),error=>error===blocked);
  assert.equal(checks,1);assert.equal(existsSync(sentinel),false);assert.equal(liveProcess(f.identity.pid),true);
});

test('释放前的首次缺失之后自有记录变为未知时，目录回退也不能跳过它',async t=>{
  const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f),own=claudeChildFile(f.home,f.peer.id),read=fs.readFileSync;let checked=false;
  t.mock.method(fs,'readFileSync',((file:fs.PathOrFileDescriptor,...args:any[])=>{
    if(file===own&&!checked){checked=true;writeFileSync(own,'','utf8');throw Object.assign(Error('首次尚未发布'),{code:'ENOENT'});}
    return Reflect.apply(read,fs,[file,...args]);
  }) as typeof read);syncBuiltinESMExports();
  try{
    await assert.rejects(adapter.release(peer),{code:'claude_child_unverified'});
    assert.equal(existsSync(sentinel),false);assert.equal(liveProcess(f.identity.pid),true);assert.equal(fs.readFileSync(own,'utf8'),'');
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('Claude 在控制队列中等待时归属发生变化，不会提交停止命令',async t=>{
  const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f);
  const unlock=await acquireHostControl(process.execPath);
  let checks=0,callbackReached!:()=>void,callbackFailed!:(error:unknown)=>void;
  const callback=new Promise<void>((resolve,reject)=>{callbackReached=resolve;callbackFailed=reject;});
  const pending=adapter.release(peer,()=>{checks++;callbackReached();});void pending.catch(callbackFailed);
  try{
    await callback;
    await new Promise<void>(resolve=>setImmediate(resolve));
    saveNativeOwnership({...f.proof,releasedToUser:true});
  }finally{unlock();}
  await assert.rejects(pending,{code:'process_record_changed'});
  assert.equal(checks,1);assert.equal(existsSync(sentinel),false);assert.equal(liveProcess(f.identity.pid),true);
});

test('Windows 控制容器准备期间 Claude 被转交，不会提交停止命令',{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f),listen=Server.prototype.listen;
  let changes=0;
  t.mock.method(Server.prototype,'listen',function(this:Server,...args:Parameters<typeof listen>){
    if(typeof args[0]==='string'&&args[0].includes('nxbridge-command-')){
      changes++;saveNativeOwnership({...f.proof,releasedToUser:true});
    }
    return Reflect.apply(listen,this,args);
  });
  await assert.rejects(adapter.release(peer),{code:'process_record_changed'});
  assert.equal(changes,1);assert.equal(existsSync(sentinel),false);assert.equal(liveProcess(f.identity.pid),true);
});

test('普通官方停止在最终提交前重新核对用户接入，失败后保留进程和归属',async t=>{
  const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f);
  let check=0,commit=0;
  await assert.rejects(adapter.release(peer,()=>{
    check++;atomicJson(f.file,{...f.record,unwatched:false});return()=>{commit++;};
  }),{code:'claude_native_retirement_waiting'});
  assert.equal(check,1);assert.equal(commit,0);assert.equal(existsSync(sentinel),false);
  assert.equal(await ownedProcessState(f.identity),'alive');
  assert.equal(nativeOwnership(f.home,f.peer.id)?.id,f.proof.id);
  assert.deepEqual(nativeOwnership(f.home,f.peer.id)?.native,f.proof.native);
});

test('普通释放不能凭相同 SID 停止另一成员进程或结算无 PID 的预约',async t=>{
  const f=await fixture(t),peer={...f.peer,owner:'nxbridge' as const,sessionId:f.record.sessionId};
  const pidless={...f.proof,native:undefined};
  saveNativeOwnership(pidless);
  await assert.rejects(f.adapter.release(peer),{code:'claude_native_retirement_waiting'});
  assert.equal(nativeOwnership(f.home,peer.id)?.id,pidless.id);
  forgetNativeOwnership(pidless);
  forgetOwnedProcess(f.processProof);
  const foreignId=randomUUID(),foreign=claudeChildFile(f.home,foreignId);
  atomicJson(foreign,{version:1,peerId:foreignId,sessionId:peer.sessionId,worker:f.identity,native:f.identity,phase:'active'});
  try{
    await assert.rejects(f.adapter.release(peer),{code:'claude_launch_unverified'});
    assert.equal(await ownedProcessState(f.identity),'alive');
  }finally{atomicJson(path.join(processRegistryDirectory(f.home),f.processProof.id+'.json'),f.processProof);}
});

for(const inventory of [true,false])test('离线卸载遇到已附加 Claude 时保留原生后台与控制进程：'+(inventory?'有清单':'无清单'),async t=>{
  const f=await fixture(t,true),{sentinel}=await stopFixture(t,f);
  f.store.updatePeer(f.peer.id,{sessionId:f.proof.sessionId!});
  const launcher=await fixture(t);
  const owner=await recordOwnedProcess(f.home,{role:'host-control',identity:launcher.identity,parent:launcher.processProof.parent,
    peerId:f.peer.id,configHome:f.home,proof:{kind:'spawn',launchId:f.proof.id}});
  let reads=0;
  t.mock.method(ClaudeAdapter.prototype as any,'officialNativeInventory',async function(_scope:unknown,supervisor:unknown){
    reads++;return{agents:[f.agent],supervisor,launch:{}};
  });
  atomicJson(f.file,{...f.record,unwatched:false});
  if(!inventory)fs.unlinkSync(path.join(f.home,'daemon.status.json'));
  try{
    const result=await releaseOwnedOfflineStatus(f.home,{...DEFAULT_CONFIG,claudeHome:f.home},{purge:true});
    assert.equal(result.pending,true);assert.match(result.notes.join(' '),/尚未确认停止/);
    assert.equal(reads,inventory?1:0);assert.equal(existsSync(sentinel),false);
    assert.equal(await ownedProcessState(f.identity),'alive');assert.equal(await ownedProcessState(launcher.identity),'alive');
    const proof=nativeOwnership(f.home,f.peer.id);
    assert.equal(proof?.id,f.proof.id);assert.deepEqual(proof?.native,f.proof.native);
    assert.ok(ownedProcesses(f.home).records.some(value=>value.id===owner.id));
  }finally{forgetOwnedProcess(owner);}
});

for(const [source,change] of [['bound','handoff'],['bound','replacement'],['record','handoff'],['record','replacement']] as const)
  test(`等待停止前回调时 Claude 归属改变，阻止原生停止：${source==='bound'?'绑定':'进程记录'}/${change==='handoff'?'转交':'替换'}`,async t=>{
    const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f);
    const registry=processRegistryDirectory(f.home),file=path.join(registry,f.processProof.id+'.json');
    const replacement={...f.processProof,id:randomUUID()};
    if(source==='record')forgetNativeOwnership(f.proof);
    let checks=0;
    try{
      await assert.rejects(adapter.release(peer,async()=>{
        checks++;await Promise.resolve();
        if(source==='bound')saveNativeOwnership(change==='handoff'?{...f.proof,releasedToUser:true}:{...f.proof,id:randomUUID()});
        else if(change==='handoff')atomicJson(file,{...f.processProof,releasedToUser:true});
        else{forgetOwnedProcess(f.processProof);atomicJson(path.join(registry,replacement.id+'.json'),replacement);}
      }),{code:'process_record_changed'});
      assert.equal(checks,1);assert.equal(existsSync(sentinel),false);assert.equal(liveProcess(f.identity.pid),true);
    }finally{
      if(source==='record'){atomicJson(file,f.processProof);if(change==='replacement')forgetOwnedProcess(replacement);}
    }
  });

test('原生停止返回时遇到后继绑定，不删除后继证据或按过期范围终止进程',async t=>{
  const f=await fixture(t),registry=processRegistryDirectory(f.home);
  const successor={...f.proof,id:randomUUID()},newRecord={...f.processProof,id:randomUUID(),proof:{kind:'native-session' as const,launchId:successor.id}};
  const {adapter,sentinel,peer}=await stopFixture(t,f,[
    [path.join(registry,'native-'+f.peer.id+'.json'),successor],
    [path.join(registry,newRecord.id+'.json'),newRecord],
  ]);
  try{
    await assert.rejects(adapter.release(peer),{code:'process_record_changed'});
    assert.equal(existsSync(sentinel),true);
    assert.equal(nativeOwnership(f.home,f.peer.id)?.id,successor.id);
    assert.ok(ownedProcesses(f.home).records.some(record=>record.id===newRecord.id));
    assert.equal(liveProcess(f.identity.pid),true);
  }finally{forgetOwnedProcess(newRecord);}
});

test('原生停止返回时没有终态仍保留后继和其他启动进程',async t=>{
  const f=await fixture(t),late=await fixture(t),other=await fixture(t),registry=processRegistryDirectory(f.home);
  const added=(source:typeof late,launchId:string):OwnedProcessRecord=>({...source.processProof,id:randomUUID(),
    home:f.home,peerId:f.peer.id,sessionId:f.record.sessionId,configHome:f.home,proof:{kind:'native-session',launchId}});
  const sameLaunch=added(late,f.proof.id),differentLaunch=added(other,randomUUID());
  const {adapter,sentinel,peer}=await stopFixture(t,f,[sameLaunch,differentLaunch].map(record=>[path.join(registry,record.id+'.json'),record]));
  try{
    await assert.rejects(adapter.release(peer),{code:'claude_native_retirement_waiting'});
    assert.equal(existsSync(sentinel),true);
    const remaining=ownedProcesses(f.home).records;
    assert.ok(remaining.some(record=>record.id===sameLaunch.id));assert.equal(liveProcess(late.identity.pid),true);
    assert.ok(remaining.some(record=>record.id===differentLaunch.id));assert.equal(liveProcess(other.identity.pid),true);
    assert.equal(nativeOwnership(f.home,f.peer.id)?.id,f.proof.id);
  }finally{forgetOwnedProcess(sameLaunch);forgetOwnedProcess(differentLaunch);}
});

for(const [label,bound,hasSupervisor] of [['相同启动绑定',true,true],['仅有进程记录',false,true],['无在线原生代理',true,false]] as const)
  test(`归属未变化时正常清理 Claude 后台：${label}`,async t=>{
    const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f);
    if(!bound)forgetNativeOwnership(f.proof);
    if(!hasSupervisor)fs.unlinkSync(path.join(f.home,'daemon.status.json'));
    if(!hasSupervisor){
      await assert.rejects(adapter.release(peer),{code:'claude_native_retirement_waiting'});
      assert.equal(existsSync(sentinel),false);assert.equal(await ownedProcessState(f.identity),'alive');
      assert.equal(nativeOwnership(f.home,f.peer.id)?.id,f.proof.id);return;
    }
    await adapter.release(peer);
    assert.equal(existsSync(sentinel),hasSupervisor);assert.equal(nativeOwnership(f.home,f.peer.id),undefined);
    assert.ok(!ownedProcesses(f.home).records.some(record=>record.id===f.processProof.id));
    await assertExited(f);
  });

test('原生管理器登记不完整时，普通释放保留待核验的原预约',async t=>{
  const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f);
  atomicJson(path.join(f.home,'daemon.status.json'),{supervisorPid:f.identity.pid});
  const listing=new ClaudeAdapter({...DEFAULT_CONFIG,claudeHome:f.home,claudeBinary:process.execPath},f.home);
  t.after(()=>listing.close());
  assert.deepEqual(await listing.list(peer.sessionId??undefined,f.home),[]);
  await assert.rejects(adapter.release(peer),{code:'claude_native_retirement_waiting'});
  assert.equal(existsSync(sentinel),false);
  assert.equal(nativeOwnership(f.home,f.peer.id)?.id,f.proof.id);
  assert.equal(await ownedProcessState(f.identity),'alive');
});

test('上次 Linux 启动的预约只读等待官方终态，复用的 PID 不被认领或停止',{skip:process.platform!=='linux'},async t=>{
  const f=await fixture(t),{adapter,sentinel,peer}=await stopFixture(t,f),previous={...f.proof,bootId:'previous-boot'};
  assert.ok(currentLinuxBootId());
  saveClaudeBackground(f.home,(adapter as any).config,{available:true,checkedAt:Date.now()});
  saveNativeOwnership(previous);
  const file=path.join(processRegistryDirectory(f.home),f.processProof.id+'.json');
  const record:OwnedProcessRecord={...f.processProof,handle:previous.handle,proof:{kind:'native-session',launchId:previous.id}};
  const oldRecord={...record,bootId:previous.bootId};
  atomicJson(file,oldRecord);
  try{
    assert.equal(nativeOwnership(f.home,f.peer.id),undefined);
    await assert.rejects(bindNativeLaunch({...previous,phase:'intent'},f.agent),{code:'process_record_changed'});
    await assert.rejects(captureNativeProcess(previous,f.agent),{code:'claude_launch_unverified'});
    await assert.rejects(adapter.wake(peer),{code:'claude_launch_unverified'});
    let stopChecks=0,terminal=false;
    const release=()=>adapter.release(peer,()=>{stopChecks++;});
    await assert.rejects(release(),{code:'claude_native_retirement_waiting'});
    Object.assign(adapter,{officialNativeInventory:async(_scope:unknown,supervisor:unknown)=>
      ({agents:terminal?[{...f.agent,pid:undefined,state:'stopped'}]:[f.agent],supervisor,launch:{}})});
    await assert.rejects(release(),{code:'claude_native_retirement_waiting'});
    terminal=true;
    atomicJson(file,record);
    await assert.rejects(release(),{code:'claude_native_retirement_waiting'});
    assert.deepEqual(nativeOwnership(f.home,f.peer.id,{includePreviousBoot:true}),previous);
    assert.deepEqual(ownedProcesses(f.home).records.find(value=>value.id===record.id),record);
    atomicJson(file,oldRecord);
    await release();
    assert.equal(stopChecks,0);assert.equal(existsSync(sentinel),false);assert.equal(liveProcess(f.identity.pid),true);
    assert.equal(nativeOwnership(f.home,f.peer.id,{includePreviousBoot:true}),undefined);
    assert.equal(ownedProcesses(f.home).records.some(value=>value.id===oldRecord.id),false);
  }finally{atomicJson(file,f.processProof);}
});

test('Linux 重启后保留用户转交；允许原会话恢复一次并核对新的启动代号',{skip:process.platform!=='linux'},async t=>{
  const f=await fixture(t),peer={...f.peer,owner:'nxbridge' as const,sessionId:f.record.sessionId},bootId=currentLinuxBootId(),previous={...f.proof,bootId:'previous-boot'};
  assert.ok(bootId);
  saveClaudeBackground(f.home,(f.adapter as any).config,{available:true,checkedAt:Date.now()});
  saveNativeOwnership({...previous,releasedToUser:true});
  await assert.rejects(f.adapter.wake(peer),{code:'process_owned_by_user'});
  await assert.rejects(f.adapter.release(peer),{code:'process_owned_by_user'});
  saveNativeOwnership(previous);
  const projects=path.join(f.home,'projects','fixture');mkdirSync(projects,{recursive:true});
  writeFileSync(path.join(projects,peer.sessionId+'.jsonl'),'','utf8');
  let submitted=0;
  f.adapter.list=async()=>submitted?[f.agent]:[];
  t.mock.method(f.adapter as any,'submitLaunch',async(_peer:unknown,intent:NativeOwnership,_launch:unknown,args:string[])=>{
    submitted++;assert.deepEqual(args,['--resume',peer.sessionId,'--bg']);assert.equal(intent.bootId,bootId);assert.notEqual(intent.id,previous.id);
    const accepted={...intent,handle:f.agent.id};saveNativeOwnership(accepted);return accepted;
  });
  await f.adapter.wake(peer);await f.adapter.wake(peer);
  assert.equal(submitted,1);assert.equal(nativeOwnership(f.home,f.peer.id)?.bootId,bootId);
});

test('托管 Claude 发现与人工副本登记复用同次原生核验，端点来自实际会话',async t=>{
  const f=await fixture(t),queries=identityQueries(t,f.identity.pid);
  for(const registration of [await f.adapter.discover(f.record.sessionId,f.peer.id),await f.adapter.manualCopyRegistration({...f.peer,sessionId:f.record.sessionId})]){
    assert.equal(registration?.sessionId,f.record.sessionId);assert.equal(registration?.endpoint.pid,f.identity.pid);assert.equal(registration?.endpoint.procStart,f.identity.startedAt);assert.equal(registration?.endpoint.address,f.record.messagingSocketPath);
  }
  if(process.platform==='win32')assert.equal(queries.value,2,'两个入口各自只查询一次实际原生身份');
});

test('被动登记只接受同一原生 PID 和代次，不借用旧 hook 的身份',async t=>{
  const f=await fixture(t),queries=identityQueries(t,f.identity.pid),input={host:'claude' as const,sessionId:f.record.sessionId,cwd:f.home,name:'后台',kind:'root' as const,endpoint:{mode:'claude-inbox' as const,address:'native-inbox',epoch:'test',pid:f.identity.pid,procStart:f.identity.startedAt}};
  assert.equal(await f.adapter.corroborateRegistration({...input,endpoint:{...input.endpoint,pid:f.identity.pid+1}},f.proof),undefined);
  assert.equal(await f.adapter.corroborateRegistration({...input,endpoint:{...input.endpoint,procStart:'old-generation'}},f.proof),undefined);
  assert.equal((await f.adapter.corroborateRegistration(input,f.proof))?.native?.startedAt,f.identity.startedAt);
  if(process.platform==='win32')assert.equal(queries.value,2,'PID 不符不查询；每次同 PID 登记仅查询一次代次');
});

for(const operation of ['bind','capture'] as const)test('原生列表等待期间已交给用户的同次启动，旧参数不能重新认领：'+operation,async t=>{
  const f=await fixture(t),stale={...f.proof,...(operation==='bind'?{phase:'intent' as const}:{})},released={...stale,releasedToUser:true};
  saveNativeOwnership(released);
  await assert.rejects((operation==='bind'?bindNativeLaunch:captureNativeProcess)(stale,f.agent),{code:operation==='bind'?'process_record_changed':'claude_launch_unverified'});
  assert.deepEqual(nativeOwnership(f.home,f.peer.id),released);
});

for(const changed of ['session','generation','launch','handoff'] as const)test('PTY 核验等待期间事实改变时不返回旧证据或覆盖归属：'+changed,async t=>{
  const f=await fixture(t),read=fs.readFileSync,successor=randomUUID();let observed=false,reads=0;
  t.mock.method(fs,'readFileSync',((file:Parameters<typeof fs.readFileSync>[0],...args:any[])=>{
    if(file===f.file&&++reads===2){
      if(changed==='session'||changed==='generation')writeFileSync(f.file,JSON.stringify({...f.record,...(changed==='session'?{sessionId:randomUUID()}:{procStart:'new-generation'})}),'utf8');
      else saveNativeOwnership({...f.proof,...(changed==='launch'?{id:successor}:{releasedToUser:true})});
    }
    return Reflect.apply(read,fs,[file,...args]);
  }) as typeof fs.readFileSync);syncBuiltinESMExports();
  try{
    await assert.rejects(captureNativeProcess(f.proof,f.agent,()=>{observed=true;}),{code:changed==='session'||changed==='generation'?'claude_launch_unverified':'process_record_changed'});
    assert.equal(observed,false);
    if(changed==='launch')assert.equal(nativeOwnership(f.home,f.peer.id)?.id,successor);
    if(changed==='handoff')assert.equal(nativeOwnership(f.home,f.peer.id)?.releasedToUser,true);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});
