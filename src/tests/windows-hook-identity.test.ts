import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { copyFileSync, renameSync, unlinkSync, mkdirSync, existsSync, readFileSync, statSync, writeFileSync, rmdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { spawn,execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter,once } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { readOnlyNodeFixture, temporaryDirectory } from './support/temporary.js';
import { registration } from './support/registration.js';
import { generationFormat, processIdentity, processAncestry, probeProcesses, windowsArguments, codexArguments } from '../process/process.js';
import { assignGatedWindowsJob, parseWindowsProcessSnapshot, readWindowsHookIdentity, readWindowsJobMembers, readWindowsJobState, readWindowsProcessGenerations, windowsHelperStatus, windowsHookIdentityHelper, windowsIdentitySession, withWindowsIdentityHome, watchWindowsJobNative } from '../process/windows/windows-hook-identity.js';
import { launchIndependentWindows } from '../process/windows/windows-background.js';
import { requireIndependentWindows } from './support/windows-job.js';
import { releaseOwnedProcess, ownedRecordState, completeOwnedContainer, ownedContainerRetirementReady, rememberOwnedDescendants, declareOwnedNative, ownedProcesses } from '../process/owned-processes.js';
import {createConnection} from 'node:net';
import { ownedProcessState, stopOwnedProcess } from '../process/process-stop.js';
import { relaunchHostImage } from '../hosts/host-image.js';
import { captureUserLaunch } from '../hosts/launch-profiles.js';
import { Store } from '../storage/store.js';
import {sameDirectory} from '../shared/files.js';
import {delay} from '../shared/time.js';
import {windowsPowerShell} from '../shared/windows-tools.js';
import { WindowsIdentitySession,WindowsIdentityTimeout,withWindowsIdentitySession } from '../process/windows/windows-identity-session.js';

test('Windows 进程查询只接受带完整结束标记的原生快照',()=>{
  const rows=[{pid:42,generation:'123'},{pid:43,missing:true}],json=JSON.stringify(rows),end='\nNXBRIDGE_READ_COMPLETE\n';
  assert.deepEqual(parseWindowsProcessSnapshot(json+end),rows);
  for(const partial of ['',json,json.slice(0,-1)+end,json+end.slice(0,-2)])
    assert.throws(()=>parseWindowsProcessSnapshot(partial),{code:'process_census_incomplete'});
});

test('Windows 原生查询通过受检管道输出跨块快照，输出中断时退出失败',{skip:process.platform!=='win32'},async()=>{
  const binary=await windowsHookIdentityHelper(),identity=await processIdentity(process.pid);
  const args=['read-result','probe',...Array<string>(1200).fill(String(process.pid))];
  const result=await promisify(execFile)(binary,args,{windowsHide:true,encoding:'utf8',timeout:4000});
  assert.ok(Buffer.byteLength(result.stdout)>65536);
  const rows=parseWindowsProcessSnapshot<{pid:number;generation:string}[]>(result.stdout);
  assert.equal(rows.length,1200);
  assert.ok(rows.every(row=>row.pid===process.pid&&row.generation===identity.startedAt));
  const child=spawn(binary,args,{windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:4000});
  const ended=once(child,'close');
  child.stdout.destroy();child.stderr.resume();
  const [code,signal]=await ended;
  assert.equal(signal,null);
  assert.notEqual(code,0,'写入失败不能作为成功快照退出');
});

test('预检原生助手目录仅作用于当前异步调用，并行上下文与退出后的默认值保持独立',async t=>{
  const temp=temporaryDirectory(),original=windowsHelperStatus().binary;t.after(temp.cleanup);
  await Promise.all(['a','b'].map(name=>withWindowsIdentityHome(path.join(temp.directory,name),async()=>{
    const binary=windowsHelperStatus().binary;assert.ok(binary.startsWith(path.join(temp.directory,name)+path.sep));
    await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(windowsHelperStatus().binary,binary);
  })));
  assert.equal(windowsHelperStatus().binary,original);
});

test('Windows 常驻助手并发查询使用新句柄，崩溃后重建且退出不沿用旧身份',{skip:process.platform!=='win32',timeout:30000},async t=>{
  const temp=temporaryDirectory(),binary=path.join(temp.directory,'codex.exe'),home=path.join(temp.directory,'bridge');readOnlyNodeFixture(binary);
  const native=spawn(binary,['-e',"process.send('ready');setInterval(()=>{},1000)"],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']}),ended=once(native,'exit'),session=new WindowsIdentitySession(home);
  t.after(async()=>{session.close();if(native.exitCode===null&&native.signalCode===null)native.kill();await ended;await temp.cleanup();});await once(native,'message');
  await session.prepare(10000);const prepared=(session as any).child;
  const expected=await processIdentity(native.pid!),first=await session.read(native.pid!,10000);
  assert.equal((session as any).child,prepared,'预热后应复用查询进程，每次查询仍持有新句柄');
  for(const value of await Promise.all([session.read(native.pid!),session.read(native.pid!)]))assert.equal(value.procStart,first.procStart);
  assert.equal(first.procStart,expected.startedAt);
  const helper=(session as any).child,helperEnded=once(helper,'exit');helper.kill();await helperEnded;
  assert.equal((await session.read(native.pid!)).procStart,first.procStart);assert.notEqual((session as any).child.pid,helper.pid);
  native.kill();await ended;await assert.rejects(session.read(native.pid!),{code:'process_identity_unknown'});
  session.close();await assert.rejects(session.read(process.pid),{code:'process_identity_unknown'});
  await assert.rejects(session.read(process.pid,1000,true),{code:'hook_identity_unavailable'});
  await assert.rejects(session.prepare(),{code:'process_identity_unknown'});
});

test('hook 等待共用助手启动时保留自己的截止预算，不取消后台启动',async t=>{
  const session=new WindowsIdentitySession('unused');let opened!:(child:any)=>void,writes=0;
  const opening=new Promise<any>(resolve=>opened=resolve);t.mock.method(session as any,'open',()=>opening);
  const began=performance.now(),request=session.read(process.pid,30);
  await assert.rejects(request,WindowsIdentityTimeout);
  assert.ok(performance.now()-began<1000,'短请求不能等待预热的完整编译预算');
  opened({stdin:{write:()=>writes++}});await opening;await delay(0);
  assert.equal(writes,0,'预算到期后不能向后来启动的助手提交查询');session.close();
});

test('Windows 服务混合查询复用一次启动，退出和代次冲突仍可区分，CLI 与嵌套目录独立',{skip:process.platform!=='win32',timeout:30000},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge');
  const native=spawn(process.execPath,['-e',"process.send('ready');setInterval(()=>{},1000)",'带空格 参数'],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
  const ended=once(native,'exit');
  t.after(async()=>{if(native.exitCode===null&&native.signalCode===null)native.kill();await ended;await temp.cleanup();});
  await once(native,'message');
  const pid=native.pid!,identity=await processIdentity(pid),args=await codexArguments(identity),chain=await processAncestry(pid,2);
  const record={pid,procStart:identity.startedAt},other=path.join(temp.directory,'other');
  assert.equal(windowsIdentitySession(),undefined);
  const closed=await withWindowsIdentitySession(home,async()=>{
    const session=windowsIdentitySession(home)!;
    const launch=t.mock.method(session as any,'launch'),query=t.mock.method(session as any,'request');
    assert.equal(windowsIdentitySession(other),undefined);
    await withWindowsIdentityHome(other,async()=>assert.equal(windowsIdentitySession(),undefined));
    const [large,ancestors,argumentsRead,states,batched]=await Promise.all([
      readWindowsProcessGenerations(Array<number>(1200).fill(pid),10000),
      processAncestry(pid,2),codexArguments(identity),probeProcesses([record],10000),probeProcesses([record],10000),
    ]);
    assert.equal(large.length,1200);
    assert.ok(large.every(row=>row.pid===pid&&row.generation===identity.startedAt));
    assert.deepEqual(ancestors,chain);assert.deepEqual(argumentsRead,args);
    assert.deepEqual(states,['alive']);assert.deepEqual(batched,['alive']);
    assert.equal(query.mock.callCount(),4,'同轮同预算探测只提交一个批次');
    for(let round=0;round<12;round++){
      assert.deepEqual(await probeProcesses([record]),['alive']);
      assert.deepEqual(await processIdentity(pid),identity);
    }
    await assert.rejects(codexArguments({...identity,startedAt:'1'}),{code:'process_identity_unknown'});
    native.kill();await ended;
    await assert.rejects(codexArguments(identity),{code:'process_missing'});
    await assert.rejects(processIdentity(pid),{code:'process_missing'});
    assert.deepEqual(await readWindowsProcessGenerations([pid],2000),[{pid,missing:true}]);
    assert.equal(launch.mock.callCount(),1);
    return session;
  });
  assert.equal(windowsIdentitySession(),undefined);
  await assert.rejects(closed.prepare(),{code:'process_identity_unknown'});
});

test('常驻助手拒绝串写与损坏结果，同批查询一并失败且连续重启有上限',async t=>{
  let now=0;t.mock.method(performance,'now',()=>now);
  const writes=new EventEmitter();
  const fixture=()=>{
    const lines:string[]=[];
    const stdin=Object.assign(new EventEmitter(),{write:(line:string)=>{
      lines.push(...line.trimEnd().split('\n'));writes.emit('write',lines.length);return true;
    }});
    return Object.assign(new EventEmitter(),{stdin,lines,stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true});
  };
  const children:ReturnType<typeof fixture>[]=[];
  const session=new WindowsIdentitySession('unused',()=>{const child=fixture();children.push(child);return child as any;});
  t.after(()=>session.close());
  t.mock.method(session as any,'open',async()=>(session as any).start('fixture'));
  const root={pid:1,startedAt:'10'};
  await assert.rejects(session.jobState('name',root,{...root,startedAt:'10\n2 probe 1'},500),{code:'process_identity_invalid'});
  assert.equal(children.length,0);
  for(let attempt=0;attempt<3;attempt++){
    const ready=new Promise<void>(resolve=>writes.on('write',count=>{if(count>=2)resolve();}));
    const batch=Promise.allSettled([session.jobState('安全 名称\n3 probe 1',root,root,5000),session.probe([1],5000)]);
    await ready;writes.removeAllListeners('write');
    const child=children[attempt]!,lines=child.lines;
    assert.equal(lines.length,2);
    if(!attempt){
      const id=Number(lines[0]!.split(' ')[0]);
      child.stdout.write(JSON.stringify({id,result:'invalid'})+'\n');
    }else child.emit('exit',1);
    const [first,second]=await batch;
    assert.ok(first.status==='rejected'&&second.status==='rejected');
    assert.equal(first.reason.code,'process_identity_unknown');
    assert.equal(second.reason.code,'process_census_incomplete');
    assert.equal(first.reason.message,second.reason.message);
  }
  await assert.rejects(session.probe([1],500),{code:'process_census_incomplete'});
  assert.equal(session.takeSingleShot(),true);
  assert.equal(session.takeSingleShot(),false);
  assert.equal(children.length,3);
  now+=5000;
  const written=once(writes,'write'),next=assert.rejects(session.ancestors(1,1,1000),{code:'process_census_incomplete'});
  await written;children[3]!.emit('exit',1);await next;
  now+=5000;
  assert.equal(session.takeSingleShot(),true);assert.equal(session.takeSingleShot(),false);
  await assert.rejects(session.identify(1,'process',1000),{code:'process_identity_unknown'});
  assert.equal(children.length,4,'第四次连续故障应延长冷却时间');
});

test('Windows 常驻助手在直接父进程强制退出后自行结束',{skip:process.platform!=='win32',timeout:20000},async t=>{
  const binary=await windowsHookIdentityHelper();
  const script="const child=require('node:child_process').spawn(process.argv[1],['serve'],{windowsHide:true});child.stdout.once('data',()=>process.send(child.pid));child.stdin.write('1 probe '+process.pid+'\\n');";
  const owner=spawn(process.execPath,['-e',script,binary],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
  const ended=once(owner,'exit');
  t.after(async()=>{if(owner.exitCode===null&&owner.signalCode===null)owner.kill();await ended;});
  const [pid]=await once(owner,'message'),helper=await processIdentity(pid);
  t.after(async()=>{if(await ownedProcessState(helper)==='alive')await stopOwnedProcess(helper);});
  owner.kill();await ended;
  for(let i=0;i<50&&await ownedProcessState(helper)!=='dead';i++)await delay(20);
  assert.equal(await ownedProcessState(helper),'dead');
});

test('正式重启路径只规范化精确更新后缀，不扩大宿主命名规则',()=>{
  for(const host of ['claude','codex'] as const){
    assert.equal(relaunchHostImage('C:\\bin\\'+host.toUpperCase()+'.EXE.old.123',host,'win32'),'C:\\bin\\'+host+'.exe');
    for(const suffix of ['','.old.','.old.1x','.old.-1','.old.1.exe','.backup.123']){const value='C:\\bin\\'+host+'.exe'+suffix;assert.equal(relaunchHostImage(value,host,'win32'),value);}
    assert.equal(relaunchHostImage('/opt/'+host+'.exe.old.123',host,'linux'),'/opt/'+host+'.exe.old.123');
  }
});

test('Windows 常驻助手短请求超时不取消并发请求，悬挂后下一次可重建',{skip:process.platform!=='win32',timeout:15000},async t=>{
  const temp=temporaryDirectory(),children:ReturnType<typeof spawn>[]=[],script=`require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const[id,,pid]=line.split(' ');if(pid==='3')return;setTimeout(()=>console.log(JSON.stringify({id:+id,result:{pid:+pid,parentPid:0,image:'codex.exe',launchImage:'codex.exe',procStart:'1',procStartTicks:'1',commandLine:'codex'}})),pid==='1'?120:200);});`;
  const session=new WindowsIdentitySession(path.join(temp.directory,'bridge'),()=>{const child=spawn(process.execPath,['-e',script],{windowsHide:true,stdio:['pipe','pipe','pipe']});children.push(child);return child;});
  t.after(async()=>{session.close();await Promise.all(children.map(child=>child.exitCode===null&&child.signalCode===null?once(child,'close'):Promise.resolve()));await temp.cleanup();});
  await assert.rejects(session.readClaudeEnd(4,1000),{code:'hook_identity_unavailable'});assert.equal(children.length,0);
  await session.read(4,10000);
  const timed=Array.from({length:4},()=>assert.rejects(session.read(1,50),WindowsIdentityTimeout)),other=session.read(2,1000);
  await Promise.all(timed);assert.equal((await other).pid,2);assert.equal(children.length,1);
  await assert.rejects(session.read(3,50),WindowsIdentityTimeout);assert.equal((await session.readClaudeEnd(4,1000)).pid,4);assert.equal(children.length,1);
  await once(children[0]!,'close');
  assert.equal((await session.readClaudeEnd(4,1000)).pid,4);assert.equal(children.length,2);
  const child=children[1]!,exited=once(child,'close');child.kill();await exited;
  assert.equal((await session.readClaudeEnd(4,1000)).pid,4);assert.equal(children.length,3);
});

test('Windows 常驻助手的长回复只按单行上限判定，同一分块里紧随的回复照常交付',{skip:process.platform!=='win32',timeout:15000},async t=>{

  const temp=temporaryDirectory(),children:ReturnType<typeof spawn>[]=[],script=`require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const[id,,pid]=line.split(' ');const head=JSON.stringify({id:-1,result:{pad:''}}).slice(0,-3);process.stdout.write(JSON.stringify({id:-2})+'\\n'+head+'x'.repeat(1024*1024-16-head.length-3)+'"}}\\n'+JSON.stringify({id:+id,result:{pid:+pid,parentPid:0,image:'codex.exe',launchImage:'codex.exe',procStart:'1',procStartTicks:'1',commandLine:'codex'}})+'\\n');});`;
  const session=new WindowsIdentitySession(path.join(temp.directory,'bridge'),()=>{const child=spawn(process.execPath,['-e',script],{windowsHide:true,stdio:['pipe','pipe','pipe']});children.push(child);return child;});
  t.after(async()=>{session.close();await Promise.all(children.map(child=>child.exitCode===null&&child.signalCode===null?once(child,'close'):Promise.resolve()));await temp.cleanup();});
  assert.equal((await session.read(4,10000)).pid,4);assert.equal((await session.read(5,5000)).pid,5);assert.equal(children.length,1);
});

for(const host of ['codex','claude'] as const)test('Windows '+host+' 更新改名后原进程继续核验，启动捕获不保存旧映像',{skip:process.platform!=='win32',timeout:30000},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),binary=path.join(temp.directory,host+'.exe'),old=binary+'.old.1793751136207';copyFileSync(process.execPath,binary);
  const child=spawn(binary,['-e',"process.send('ready');setInterval(()=>{},1000)"],{argv0:host,windowsHide:true,stdio:['ignore','ignore','ignore','ipc']}),exit=once(child,'exit');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await exit;await temp.cleanup();});await once(child,'message');
  const expected=await processIdentity(child.pid!);renameSync(binary,old);copyFileSync(process.execPath,binary);
  const found=await readWindowsHookIdentity(child.pid!,home,host);
  assert.equal(found.pid,child.pid);assert.equal(found.procStart,expected.startedAt);assert.equal(found.image,old);assert.ok(sameDirectory(found.launchImage,binary));
  const row=await processIdentity(child.pid!);
  assert.ok(row);assert.equal(row.name,host+'.exe');assert.equal(row.image,old);assert.ok(sameDirectory(row.launchImage!,binary));
  const store=new Store(':memory:');t.after(()=>store.close());const peer=store.register(registration(host,'renamed',{cwd:temp.directory}));
  const captured=await captureUserLaunch(home,{host,sessionId:'renamed',nativePid:found.pid,nativeGeneration:found.procStart,sourcePid:found.pid,sourceGeneration:found.procStart,env:{}},peer,found.pid,{ancestors:async()=>[row],version:async()=> 'native-update'});
  assert.ok(captured.profile&&sameDirectory(captured.profile.exe,binary));assert.equal(child.exitCode,null);
  unlinkSync(binary);try{
    const live=await readWindowsHookIdentity(child.pid!,home,host);
    assert.equal(live.pid,child.pid);assert.equal(live.procStart,expected.startedAt);assert.equal(live.image,old);
    const missing=await processIdentity(child.pid!);
    assert.ok(missing);assert.equal(missing.startedAt,expected.startedAt);
    await assert.rejects(captureUserLaunch(home,{host,sessionId:'renamed',nativePid:live.pid,nativeGeneration:live.procStart,sourcePid:live.pid,sourceGeneration:live.procStart,env:{},force:true},peer,live.pid,{ancestors:async()=>[missing],version:async()=> 'native-update'}),{code:'launch_image_missing'});
    assert.equal(child.exitCode,null);
  }finally{copyFileSync(process.execPath,binary);}
});

for(const host of ['codex','claude'] as const)test('Windows 原生 '+host+' 助手以同一句柄读取完整代次和含中文引号的启动参数',{skip:process.platform!=='win32',timeout:30000},async t=>{
  const temp=temporaryDirectory(),binary=path.join(temp.directory,host+'.exe'),home=path.join(temp.directory,'bridge');readOnlyNodeFixture(binary);
  const argument='本地身份 Ω "带引号"',child=spawn(binary,['-e',"process.send('ready');setInterval(()=>{},1000)",argument],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']}),exit=once(child,'exit');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await exit;await temp.cleanup();});await once(child,'message');
  const expected=await processIdentity(child.pid!),began=performance.now(),first=await readWindowsHookIdentity(child.pid!,home,host),coldMs=performance.now()-began,warm=performance.now();
  const again=await Promise.all([readWindowsHookIdentity(child.pid!,home,host),readWindowsHookIdentity(child.pid!,home,host)]);
  for(const found of [first,...again]){assert.equal(found.pid,child.pid);assert.equal(found.procStart,expected.startedAt);assert.equal(found.procStartTicks,expected.procStart);assert.ok(windowsArguments(found.commandLine).includes(argument));}
  await assert.rejects(readWindowsHookIdentity(0,home,host),(error:any)=>error.code==='process_identity_unknown'&&/退出码 1/.test(error.message));
  t.diagnostic(JSON.stringify({coldMs,warmParallelMs:performance.now()-warm,backend:'native handles/FILETIME; no PowerShell/CIM query'}));
});

test('Windows 持久 Job 只列出本次成员，根退出后仍回收后代且不影响旁边进程',{skip:process.platform!=='win32',timeout:30000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),ready=path.join(temp.directory,'ready.json');mkdirSync(path.join(home,'run'),{recursive:true});
  const source="const{spawn}=require('node:child_process'),fs=require('node:fs'),file=process.argv[1];const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true,detached:true});child.once('spawn',()=>{fs.writeFileSync(file+'.tmp',JSON.stringify({pid:child.pid}));fs.renameSync(file+'.tmp',file);});setInterval(()=>{},1000);";
  const root=await launchIndependentWindows({home,executable:process.execPath,args:['-e',source,ready],cwd:home,env:{...process.env},logfile:path.join(home,'run','root.log'),role:'codex-runtime',launchId:randomUUID()});
  const unrelated=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'}),otherClosed=once(unrelated,'close');
  t.after(async()=>{try{await releaseOwnedProcess(root);}finally{if(unrelated.exitCode===null&&unrelated.signalCode===null)unrelated.kill();await otherClosed;await temp.cleanup();}});
  for(let i=0;!existsSync(ready)&&i<100;i++)await delay(20);
  const pid=JSON.parse(readFileSync(ready,'utf8')).pid,identity=await processIdentity(pid),members=await readWindowsJobMembers(root.windowsJob!,root.identity);
  await withWindowsIdentitySession(home,async()=>{
    const state=()=>readWindowsJobState(root.windowsJob!,root.identity,root.windowsHolder!);
    assert.equal(await state(),'alive');
    await assert.rejects(readWindowsJobState(root.windowsJob!,root.identity,{...root.windowsHolder!,startedAt:'1'}),{code:'process_identity_unknown'});
    assert.equal(await state(),'alive');
  });
  assert.ok(members.some(value=>value.pid===pid));assert.ok(members.some(value=>value.pid===root.identity.pid));assert.ok(!members.some(value=>value.pid===unrelated.pid));
  await assert.rejects(readWindowsJobMembers(root.windowsJob!,{...root.identity,startedAt:(BigInt(root.identity.startedAt)+1n).toString()}),/job root generation changed/);
  await stopOwnedProcess(root.identity);assert.equal(await ownedProcessState(identity),'alive','根退出不能丢失持久容器中的后代');
  assert.ok((await readWindowsJobMembers(root.windowsJob!,root.identity)).some(value=>value.pid===pid));
  await releaseOwnedProcess(root);assert.equal(await ownedProcessState(identity),'dead');assert.equal(unrelated.exitCode,null);
});

test('Windows 持有进程异常退出后仅回收登记代次，不将缺失的结束凭据当作 Job 已空',{skip:process.platform!=='win32',timeout:30000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge');mkdirSync(path.join(home,'run'),{recursive:true});
  const root=await launchIndependentWindows({home,executable:process.execPath,args:['-e','setInterval(()=>{},1000)'],cwd:home,env:process.env,logfile:path.join(home,'run','root.log'),role:'codex-runtime',launchId:randomUUID()});

  t.after(async()=>{await stopOwnedProcess(root.identity);assert.equal(await ownedProcessState(root.identity),'dead');completeOwnedContainer(root);await releaseOwnedProcess(root);await temp.cleanup();});
  assert.ok(root.windowsHolder);await stopOwnedProcess(root.windowsHolder);
  assert.equal(await ownedRecordState(root),'unknown');assert.equal(await ownedProcessState(root.identity),'alive');
  await assert.rejects(rememberOwnedDescendants(home,root.identity,root.proof.launchId!),/job_holder_missing/);
  await assert.rejects(releaseOwnedProcess(root),{code:'process_identity_unknown'});assert.equal(await ownedProcessState(root.identity),'dead');assert.equal(await ownedRecordState(root),'unknown');
  completeOwnedContainer(root);await rememberOwnedDescendants(home,root.identity,root.proof.launchId!);

  const original=fs.lstatSync;let observations=0;
  t.mock.method(fs,'lstatSync',(file:fs.PathLike,options?:fs.StatOptions)=>{
    if(file===root.completionFile&&++observations===1)throw Object.assign(Error('凭据尚未发布'),{code:'ENOENT'});
    return original(file,options);
  });syncBuiltinESMExports();
  try{
    await rememberOwnedDescendants(home,root.identity,root.proof.launchId!);assert.equal(observations,2);
    observations=0;assert.equal(await ownedRecordState(root),'dead');assert.equal(observations,2);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('Windows 持有器在连接等待请求时可自然结束并保留准确的 Job 凭据',{skip:process.platform!=='win32',timeout:30000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const temp=temporaryDirectory(),home=temp.directory,stop=path.join(home,'stop');
  mkdirSync(path.join(home,'run'));
  const record=await launchIndependentWindows({home,executable:process.execPath,args:['-e',"setInterval(()=>{if(require('node:fs').existsSync(process.argv[1]))process.exit(0);},20)",stop],cwd:home,env:process.env,logfile:path.join(home,'run','holder.log'),role:'codex-runtime',launchId:randomUUID()});
  const socket=createConnection('\\\\.\\pipe\\'+record.windowsJob!.split('\\').at(-1)+'-native');
  socket.on('error',()=>{});
  t.after(async()=>{socket.destroy();await releaseOwnedProcess(record);await temp.cleanup();});
  await once(socket,'connect');
  writeFileSync(record.completionFile!,'','utf8');
  assert.equal(await ownedContainerRetirementReady(record),false,'旧格式空文件不能替代仍存活的 Job');
  writeFileSync(stop,'停止','utf8');
  const deadline=Date.now()+5000;
  do{
    if(await ownedProcessState(record.windowsHolder!)==='dead')break;
    assert.ok(Date.now()<deadline,'等待请求的连接阻碍了持有器结束');
    await delay(25);
  }while(true);
  const receipt=JSON.parse(readFileSync(record.completionFile!,'utf8'));
  assert.deepEqual(receipt,{version:2,job:record.windowsJob,holderPid:record.windowsHolder!.pid,holderStartedAt:record.windowsHolder!.startedAt,activeProcesses:0});
  assert.equal(await ownedContainerRetirementReady(record),true);
  assert.equal(await ownedContainerRetirementReady({...record,windowsHolder:{...record.windowsHolder!,startedAt:'1'}}),false);
});

test('Windows 包装器提前退出后交接真实宿主句柄，宿主退出会回收 Job 后代和持有进程',{skip:process.platform!=='win32',timeout:30000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),ready=path.join(temp.directory,'native.json'),stop=path.join(temp.directory,'native-exit');mkdirSync(path.join(home,'run'),{recursive:true});
  const native="const{spawn}=require('node:child_process'),fs=require('node:fs'),file=process.argv[1];const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true,detached:true});fs.writeFileSync(file+'.tmp',JSON.stringify({native:process.pid,child:child.pid}));fs.renameSync(file+'.tmp',file);setInterval(()=>{if(fs.existsSync(process.argv[2]))process.exit(0);},25);";
  const wrapper="const{spawn}=require('node:child_process');const child=spawn(process.execPath,['-e',"+JSON.stringify(native)+",...process.argv.slice(1)],{stdio:'ignore',windowsHide:true,detached:true});child.unref();";
  const root=await launchIndependentWindows({home,executable:process.execPath,args:['-e',wrapper,ready,stop],cwd:home,env:process.env,logfile:path.join(home,'run','root.log'),role:'codex-runtime',launchId:randomUUID()});
  t.after(async()=>{await releaseOwnedProcess(root);await temp.cleanup();});
  const deadline=Date.now()+7000;while(!existsSync(ready)&&Date.now()<deadline)await delay(20);
  const pids=JSON.parse(readFileSync(ready,'utf8')),identity=await processIdentity(pids.native),descendant=await processIdentity(pids.child);
  assert.equal(await ownedProcessState(root.identity),'dead');
  for(const invalid of [{pid:2147483647,startedAt:identity.startedAt},{...identity,startedAt:(BigInt(identity.startedAt)+1n).toString()},await processIdentity(process.pid)]){
    await assert.rejects(watchWindowsJobNative(root.windowsJob!,invalid),{code:'launch_owner_unverified'});
    assert.equal(await ownedProcessState(identity),'alive','错误声明不能停止有效的容器');
  }
  await declareOwnedNative(root,identity);await declareOwnedNative(ownedProcesses(home).records.find(value=>value.id===root.id)!,identity);
  assert.deepEqual(ownedProcesses(home).records.find(value=>value.id===root.id)!.native,{pid:identity.pid,startedAt:identity.startedAt,generationFormat});
  await assert.rejects(watchWindowsJobNative(root.windowsJob!,descendant),{code:'launch_owner_unverified'});
  await watchWindowsJobNative(root.windowsJob!,identity);
  assert.equal(await ownedRecordState(root),'alive');writeFileSync(stop,'退出','utf8');
  while(await ownedRecordState(root)!=='dead'&&Date.now()<deadline)await delay(30);
  assert.equal(await ownedProcessState(descendant),'dead');assert.equal(await ownedProcessState(root.windowsHolder!),'dead');
});

test('Windows 程序别名的参数只取精确 PID 和代次，不替换成同名祖先',{skip:process.platform!=='win32',timeout:30000},async t=>{
  const temp=temporaryDirectory(),binary=path.join(temp.directory,'custom-runtime.exe');readOnlyNodeFixture(binary);
  const argument='精确参数 Ω "引号"',child=spawn(binary,['-e',"process.send('ready');setInterval(()=>{},1000)",argument],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']}),exit=once(child,'exit');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await exit;await temp.cleanup();});await once(child,'message');
  const identity=await processIdentity(child.pid!);
  assert.ok((await codexArguments(identity)).includes(argument));
  await assert.rejects(codexArguments({...identity,startedAt:(BigInt(identity.startedAt)+1n).toString()}),{code:'process_identity_unknown'});
  assert.equal(child.exitCode,null);
  child.kill();
  await exit;
  await assert.rejects(codexArguments(identity),{code:'process_missing'});
});

test('Windows 测试助手复用同修订号模板，每个 home 拥有独立的二进制和校验文件',{skip:!process.env.NXBRIDGE_TEST_WINDOWS_FIXTURES||process.platform!=='win32'},async t=>{
  const fixtures=process.env.NXBRIDGE_TEST_WINDOWS_FIXTURES!,template=windowsHelperStatus(fixtures).binary;
  const temp=temporaryDirectory();t.after(temp.cleanup);
  const homes=['first','second'].map(name=>path.join(temp.directory,name));
  const copies=await Promise.all(homes.map(home=>windowsHookIdentityHelper(home)));
  for(const extension of ['','.sha256']){
    const files=[template,...copies].map(binary=>binary+extension),expected=readFileSync(files[0]!);
    const inodes=new Set<bigint>();
    for(const file of files){
      const stat=statSync(file,{bigint:true});
      assert.equal(stat.nlink,1n);inodes.add(stat.ino);
      assert.deepEqual(readFileSync(file),expected);
    }
    assert.equal(inodes.size,files.length);
  }
});

test('Windows 首次发布助手短暂被拒后沿用原暂存目录，短查询超时不取消共用准备',{skip:process.platform!=='win32',timeout:30000},async t=>{
  const temp=temporaryDirectory();t.after(temp.cleanup);
  const binary=windowsHelperStatus(temp.directory).binary,rename=fs.promises.rename,staging:string[]=[];
  t.mock.method(fs.promises,'rename',async(from:fs.PathLike,to:fs.PathLike)=>{
    if(to===path.dirname(binary)){
      staging.push(String(from));
      if(staging.length===1)throw Object.assign(Error('暂存目录暂时被占用'),{code:'EPERM'});
    }
    return rename(from,to);
  });syncBuiltinESMExports();
  try{
    const short=windowsHookIdentityHelper(temp.directory,1),normal=windowsHookIdentityHelper(temp.directory);
    const [expired,ready]=await Promise.allSettled([short,normal]);
    assert.equal(expired.status,'rejected');
    if(expired.status==='rejected')assert.equal(expired.reason.code,'timeout');
    assert.equal(ready.status,'fulfilled');
    if(ready.status==='fulfilled')assert.equal(ready.value,binary);
    assert.ok(staging.length>=2&&new Set(staging).size===1);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('Windows Job 持有器完成退出时不重建已移除的凭据目录',{skip:process.platform!=='win32',timeout:30000},async t=>{
  const temp=temporaryDirectory(),directory=path.join(temp.directory,'completion'),file=path.join(directory,'job.done');
  mkdirSync(directory);
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'}),closed=once(child,'close');
  let holder:Awaited<ReturnType<typeof assignGatedWindowsJob>>['holder']|undefined;
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;if(holder)await stopOwnedProcess(holder);await temp.cleanup();});
  await once(child,'spawn');
  holder=(await assignGatedWindowsJob(await processIdentity(child.pid!),file)).holder;
  rmdirSync(directory);
  child.kill();await closed;
  const deadline=Date.now()+5000;
  while(await ownedProcessState(holder)!=='dead'){assert.ok(Date.now()<deadline,'持有器未结束');await delay(25);}
  assert.equal(existsSync(directory),false);
});

test('旧代次的 PID 已复用为禁止终止的进程时，只读核验即可结束旧记录',{skip:process.platform!=='win32'},async t=>{
  const temp=temporaryDirectory(),child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true}),closed=once(child,'close');await once(child,'spawn');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;await temp.cleanup();});
  const identity=await processIdentity(child.pid!),worker=path.join(temp.directory,'stop-reused.mjs'),source=String.raw`
using System;using System.Runtime.InteropServices;
public static class NxDenyTerminate {
 [StructLayout(LayoutKind.Sequential,Pack=1)]struct Privilege{public uint count;public long luid;public uint attributes;}
 [DllImport("advapi32.dll",SetLastError=true)]static extern bool SetKernelObjectSecurity(IntPtr handle,uint information,byte[] descriptor);
 [DllImport("advapi32.dll",SetLastError=true)]static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
 [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern bool LookupPrivilegeValueW(string system,string name,out long luid);
 [DllImport("advapi32.dll",SetLastError=true)]static extern bool AdjustTokenPrivileges(IntPtr token,bool disableAll,ref Privilege privileges,uint size,IntPtr previous,IntPtr returned);
 [DllImport("kernel32.dll",SetLastError=true)]static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
 [DllImport("kernel32.dll")]static extern IntPtr GetCurrentProcess();
 [DllImport("kernel32.dll")]static extern bool CloseHandle(IntPtr handle);
 static void Check(bool ok){if(!ok)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
 public static void DisableDebug(){IntPtr token;Check(OpenProcessToken(GetCurrentProcess(),0x20,out token));try{Privilege value=new Privilege();value.count=1;Check(LookupPrivilegeValueW(null,"SeDebugPrivilege",out value.luid));Check(AdjustTokenPrivileges(token,false,ref value,0,IntPtr.Zero,IntPtr.Zero));}finally{CloseHandle(token);}}
 public static void Deny(uint pid,byte[] descriptor){IntPtr handle=OpenProcess(0x40000,false,pid);Check(handle!=IntPtr.Zero);try{Check(SetKernelObjectSecurity(handle,4,descriptor));}finally{CloseHandle(handle);}}
 public static bool Denied(uint pid){IntPtr handle=OpenProcess(0x101001,false,pid);if(handle==IntPtr.Zero)return Marshal.GetLastWin32Error()==5;CloseHandle(handle);return false;}
}`;
  writeFileSync(worker,`import{spawn}from'node:child_process';import{once}from'node:events';import{processIdentity}from ${JSON.stringify(new URL('../process/process.js',import.meta.url).href)};import{stopWindowsProcess}from ${JSON.stringify(new URL('../process/windows/windows-hook-identity.js',import.meta.url).href)};await stopWindowsProcess(${JSON.stringify({...identity,startedAt:(BigInt(identity.startedAt)+1n).toString()})},1000);const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});await once(child,'spawn');const closed=once(child,'close');try{await stopWindowsProcess(await processIdentity(child.pid),1000);await closed;}finally{if(child.exitCode===null&&child.signalCode===null)child.kill();}`,'utf8');

  const script="$ErrorActionPreference='Stop';Add-Type -TypeDefinition $env:NXBRIDGE_DENY_SOURCE;[NxDenyTerminate]::DisableDebug();$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$descriptor=[Security.AccessControl.RawSecurityDescriptor]::new('D:(D;;0x1;;;'+$sid+')(A;;0x1fffff;;;'+$sid+')');$bytes=New-Object byte[] $descriptor.BinaryLength;$descriptor.GetBinaryForm($bytes,0);[NxDenyTerminate]::Deny([uint32]$env:NXBRIDGE_DENY_PID,$bytes);[NxDenyTerminate]::Denied([uint32]$env:NXBRIDGE_DENY_PID);& $env:NXBRIDGE_DENY_NODE $env:NXBRIDGE_DENY_WORKER;if($LASTEXITCODE -ne 0){throw '旧代次只读停止失败'}";
  const result=await promisify(execFile)(windowsPowerShell(),['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,env:{...process.env,NXBRIDGE_DENY_SOURCE:source,NXBRIDGE_DENY_PID:String(child.pid),NXBRIDGE_DENY_NODE:process.execPath,NXBRIDGE_DENY_WORKER:worker}});assert.equal(result.stdout.trim(),'True');
  assert.equal(await ownedProcessState(identity),'alive');
});
