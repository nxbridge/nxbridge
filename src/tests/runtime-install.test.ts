import test from 'node:test';
import { VERSION } from '../version.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { temporary, temporaryAlias } from './support/temporary.js';
import { activeRuntime, fileHashes, inspectRuntime, ownsRuntime, pointerDetails, pruneRuntimes, registerRuntimeProcess, requireNoOtherBroker, runtimeProcessRecords, stageRuntime, verifyPublish } from '../install/runtime-install.js';
import { installShim, managedMarker, planShim } from '../install/installation.js';
import {atomicJson,readJson} from '../shared/files.js';
import {CLI_PATH,PACKAGE_ROOT} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import { brokerCall } from '../ipc/ipc.js';
import {acquireBrokerOwner} from '../ipc/broker-owner.js';
import { forgetOwnedProcess, processRegistryDirectory, registerCurrentProcess, rememberOwnedChild } from '../process/owned-processes.js';
import {generationFormat} from '../process/process.js';
import {differentGeneration} from './support/process-generation.js';
import { windowsHelperStatus } from '../process/windows/windows-hook-identity.js';

const execute=promisify(execFile);
test('入口登记区分协调器和 Claude worker，并保留旧格式证据',async t=>{
  const home=temporary(t),run=path.join(home,'run');
  assert.deepEqual(runtimeProcessRecords(home),{records:[],notes:[]});
  mkdirSync(run);
  const legacy=path.join(run,'runtime-672-legacy_start.json');
  atomicJson(legacy,{owner:managedMarker(home),pid:672,generation:'legacy start',entry:CLI_PATH});
  const current=await registerRuntimeProcess(home,{role:'broker',lockAware:true});
  assert.equal(current.record.lockAware,1);
  assert.equal(runtimeProcessRecords(home).records.find(value=>value.file===legacy)?.record.role,undefined);
  const worker=await registerRuntimeProcess(home,{role:'claude-worker'});
  assert.equal(worker.file,current.file);
  assert.equal(runtimeProcessRecords(home).records.find(value=>value.file===worker.file)?.record.role,'claude-worker');
  assert.equal(runtimeProcessRecords(home).records.find(value=>value.file===worker.file)?.record.lockAware,undefined);
  atomicJson(path.join(run,'runtime-673-wrong.json'),{owner:managedMarker(home),pid:673,generation:'changed',entry:CLI_PATH});
  assert.match(runtimeProcessRecords(home).notes.join(' '),/runtime-673-wrong\.json/);
});

test('封存证明仅排除本次交接的旧代，普通启动和其他登记仍须核验',async t=>{
  const home=temporary(t);
  mkdirSync(path.join(home,'run'));
  const {file,record}=await registerRuntimeProcess(home);
  const old={pid:record.pid,startedAt:record.generation};
  const blocked={code:'broker_legacy_unverified'};
  await assert.rejects(requireNoOtherBroker(home),blocked);
  await assert.rejects(requireNoOtherBroker(home,undefined,undefined,{...old,startedAt:'旧代'}),blocked);
  await assert.rejects(requireNoOtherBroker(home,undefined,undefined,{...old,pid:old.pid+1}),blocked);
  await requireNoOtherBroker(home,undefined,undefined,old);
  atomicJson(file,{...record,generationFormat:undefined});
  await requireNoOtherBroker(home,undefined,undefined,old);
  await assert.rejects(requireNoOtherBroker(home),blocked);
  atomicJson(file,{...record,generationFormat:generationFormat==='win-filetime'?'linux-starttime':'win-filetime'});
  await assert.rejects(requireNoOtherBroker(home,undefined,undefined,old),blocked);
  await assert.rejects(requireNoOtherBroker(home,old),blocked);
});

test('崩溃后写入权记录的 PID 被复用时允许接手，存活或无法确认的原代次仍阻止启动',async t=>{
  const home=temporary(t),owner=await acquireBrokerOwner(home);
  const previous={...owner.record};
  owner.release();
  const blocked={code:'broker_legacy_unverified'};
  await assert.rejects(requireNoOtherBroker(home,undefined,previous),blocked);
  await assert.rejects(requireNoOtherBroker(home,undefined,{...previous,startedAt:'无法核验'}),blocked);
  const startedAt=differentGeneration(previous.startedAt);
  const stale={...previous,startedAt};
  await requireNoOtherBroker(home,undefined,stale);
  const {file,record}=await registerRuntimeProcess(home,{role:'broker',lockAware:true});
  unlinkSync(file);
  atomicJson(path.join(home,'run',`runtime-${record.pid}-${startedAt.replace(/[^\w-]/g,'_')}.json`),{...record,generation:startedAt});
  await requireNoOtherBroker(home,undefined,stale);
});

test('同一 PID 的两份旧登记只有本机格式能证明换代时，不能覆盖另一份未知代次',async t=>{
  const home=temporary(t);
  mkdirSync(path.join(home,'run'));
  const owned=await registerCurrentProcess(home,'broker');
  try{
    const {record}=await registerRuntimeProcess(home,{role:'broker',lockAware:true});
    const prior=generationFormat==='darwin-lstart'?'Sat Jan  1 00:00:00 2000':'1';
    const stale=path.join(home,'run',`runtime-${record.pid}-${prior.replace(/[^\w-]/g,'_')}.json`);
    atomicJson(stale,{...record,generation:prior});
    await requireNoOtherBroker(home,owned.identity);
    atomicJson(path.join(processRegistryDirectory(home),owned.id+'.json'),{
      ...owned,identity:{...owned.identity,startedAt:prior,generationFormat:undefined}});
    await assert.rejects(requireNoOtherBroker(home,owned.identity),{code:'broker_legacy_unverified'});
  }finally{

    forgetOwnedProcess(owned);
  }
});

function manifestFor(source:string){
  const manifest=readJson<any>(path.join(source,'publish.json'));manifest.files=fileHashes(source,['publish.json']);
  manifest.buildId=manifest.version+'-'+createHash('sha256').update(JSON.stringify({files:manifest.files,dependencies:manifest.dependencies})).digest('hex').slice(0,12);atomicJson(path.join(source,'publish.json'),manifest);return manifest;
}
function revision(directory:string,name:string){
  const source=path.join(directory,name);cpSync(path.join(PACKAGE_ROOT,'publish'),source,{recursive:true});
  writeFileSync(path.join(source,'nxbridge-collaboration.md'),readFileSync(path.join(source,'nxbridge-collaboration.md'),'utf8')+'\n'+name+'\n','utf8');
  manifestFor(source);return source;
}

test('发布清单按文件名和摘要核验，保留旧版本的构建编号',t=>{
  const source=revision(temporary(t),'manifest-order'),filename=path.join(source,'publish.json');
  const canonical=manifestFor(source),files=Object.fromEntries(Object.entries(canonical.files).reverse());
  const dependencies=Object.fromEntries(Object.entries(canonical.dependencies).reverse());
  atomicJson(filename,{...canonical,files,dependencies});
  assert.equal(verifyPublish(source).buildId,canonical.buildId);

  writeFileSync(path.join(source,'plugins','.DS_Store'),'访达元数据');
  writeFileSync(path.join(source,'Thumbs.db'),'缩略图');
  const staged=new Map<string,Buffer>();
  assert.equal(verifyPublish(source,staged).buildId,canonical.buildId);
  assert.equal(staged.has('plugins/.DS_Store'),false);assert.equal(staged.has('Thumbs.db'),false);
  const legacyId=canonical.version+'-'+createHash('sha256').update(JSON.stringify({files,dependencies})).digest('hex').slice(0,12);
  assert.notEqual(canonical.buildId,legacyId);
  atomicJson(filename,{...canonical,files,dependencies,buildId:legacyId});
  assert.equal(verifyPublish(source).buildId,legacyId);
  writeFileSync(path.join(source,'nxbridge-collaboration.md'),'实际内容改变','utf8');
  assert.throws(()=>verifyPublish(source),{code:'runtime_drift'});
});

test('私有运行时不依赖源目录、npm 或 node_modules；校验漂移后拒绝覆盖',async t=>{
  const directory=temporary(t),home=path.join(directory,'中文 私有目录'),source=revision(directory,'source'),candidate=await stageRuntime(home,source);
  if(process.platform==='win32'){
    const helper=windowsHelperStatus(home);assert.equal(helper.prepared,true,'候选运行时切换前必须准备自身修订的原生助手');
    assert.equal(readJson<{identityRevision:string}>(path.join(candidate.directory,'.nxbridge-runtime.json')).identityRevision,helper.revision);
    unlinkSync(helper.binary);assert.equal((await stageRuntime(home,source)).reused,true);assert.equal(windowsHelperStatus(home).prepared,true,'重用运行时也要恢复丢失的助手');
  }
  const bin=path.join(directory,'bin');mkdirSync(bin);installShim(planShim(home,{directories:[bin],pathValue:bin,entry:candidate.entry,runtime:pointerDetails(home,candidate)}));
  renameSync(source,path.join(directory,'moved-source'));
  const result=await execute(process.execPath,['--no-warnings',path.join(home,'bin','nxbridge.cjs'),'--version'],{cwd:directory,env:{...process.env,PATH:''},windowsHide:true});assert.equal(result.stdout.trim(),'nxbridge '+VERSION);
  assert.equal(existsSync(path.join(candidate.directory,'node_modules')),false);assert.deepEqual(inspectRuntime(home).drift,[]);
  writeFileSync(candidate.entry,'已被用户改变','utf8');assert.ok((inspectRuntime(home).drift as string[]).length>0);
  await assert.rejects(stageRuntime(home,path.join(directory,'moved-source')),{code:'runtime_drift'});
});

test('暂存目录的漂移和加载失败均不切换当前指针，也不留下半成品版本',async t=>{
  const directory=temporary(t),home=path.join(directory,'bridge'),good=await stageRuntime(home,revision(directory,'good'));
  installShim(planShim(home,{entry:good.entry,pathValue:'',runtime:pointerDetails(home,good)}));
  const before=readFileSync(path.join(home,'bin','runtime.json'),'utf8');
  for(const mode of ['drift','load'] as const){
    const source=revision(directory,mode);writeFileSync(path.join(source,'nxbridge.mjs'),"throw new Error('隔离的加载失败');",'utf8');
    if(mode==='load')manifestFor(source);
    await assert.rejects(stageRuntime(home,source),mode==='drift'?{code:'runtime_drift'}:/隔离的加载失败/);
    assert.equal(readFileSync(path.join(home,'bin','runtime.json'),'utf8'),before);assert.deepEqual(readdirSync(path.join(home,'runtime')),[good.buildId]);
  }
});

test('只按来源清单复制时仍拒绝目录外的构建编号和文件路径',async t=>{
  const directory=temporary(t),home=path.join(directory,'bridge');
  for(const field of ['buildId','files'] as const){
    const source=revision(directory,field),manifest=readJson<any>(path.join(source,'publish.json'));
    if(field==='buildId')manifest.buildId='../outside';else manifest.files['../outside.txt']='0'.repeat(64);
    atomicJson(path.join(source,'publish.json'),manifest);
    await assert.rejects(stageRuntime(home,source),{code:'publish_invalid'});
    assert.equal(existsSync(path.join(home,'outside')),false);assert.equal(existsSync(path.join(home,'runtime','outside.txt')),false);
  }
});

test('发布源目录被等字节的联接替换时拒绝暂存',async t=>{
  const directory=temporary(t),home=path.join(directory,'bridge'),source=revision(directory,'source');
  const plugins=path.join(source,'plugins'),detached=path.join(directory,'detached');
  renameSync(plugins,detached);symlinkSync(detached,plugins,process.platform==='win32'?'junction':'dir');
  await assert.rejects(stageRuntime(home,source),{code:'runtime_path'});
  assert.equal(activeRuntime(home),undefined);
  assert.deepEqual(readdirSync(path.join(home,'runtime')),[]);
});

test('Windows 盘符大小写改变后仍能识别自有入口、复用运行时和保留当前指针',{skip:process.platform!=='win32'},async t=>{
  const directory=temporary(t),home=path.join(directory,'bridge'),alternative=home[0]===home[0]!.toLowerCase()?home[0]!.toUpperCase()+home.slice(1):home[0]!.toLowerCase()+home.slice(1);
  const source=revision(directory,'case'),candidate=await stageRuntime(home,source);
  installShim(planShim(home,{entry:candidate.entry,pathValue:'',runtime:pointerDetails(home,candidate)}));
  assert.equal(activeRuntime(alternative)?.buildId,candidate.buildId);
  assert.equal(ownsRuntime(alternative,path.join(alternative,'runtime',candidate.buildId)),true);
  assert.equal((await stageRuntime(alternative,source)).reused,true);
  assert.ok(planShim(alternative,{pathValue:''}).launcher.length>0);
  assert.deepEqual((await pruneRuntimes(alternative)).removed,[]);
});

test('保留当前与上一版；更老版本按活 broker 的 PID 和进程代次保护，退出后清理',async t=>{

  const directory=process.platform==='win32'?temporary(t):temporaryAlias(t),home=path.join(directory,'bridge'),bin=path.join(directory,'bin');mkdirSync(bin);
  let broker:ChildProcess|undefined;
  const candidates=[];
  for(const name of ['a','b','c']){
    const candidate=await stageRuntime(home,revision(directory,name));candidates.push(candidate);
    installShim(planShim(home,{directories:[bin],pathValue:bin,entry:candidate.entry,runtime:pointerDetails(home,candidate)}));
    if(name==='a'){

      const child=broker=spawn(process.execPath,['--no-warnings',CLI_PATH,'service'],{env:{...process.env,NXBRIDGE_HOME:home},windowsHide:true,stdio:['ignore','pipe','pipe']});
      let logs='';child.stdout.on('data',value=>logs=(logs+value).slice(-3000));child.stderr.on('data',value=>logs=(logs+value).slice(-3000));
      await once(child,'spawn');

      try{assert.ok(await rememberOwnedChild(home,child,'host-control'));}catch(error){child.kill();throw error;}
      let identity:any;const end=Date.now()+10000;
      while(!identity){try{identity=await brokerCall('ping',{}, {home,start:false,timeout:300});}catch(error){assert.ok(child.exitCode===null&&Date.now()<end,'隔离 broker 未启动：'+String(error)+'\n'+logs);await delay(50);}}
      assert.equal(identity.pid,child.pid);assert.equal(identity.runtime.buildId,candidate.buildId);
    }
  }
  assert.equal(activeRuntime(home)?.previous?.buildId,candidates[1]!.buildId);
  const oldest=candidates[0]!,movedEntry=oldest.entry+'.moved';
  const held=await pruneRuntimes(home);assert.ok(held.protected.includes(oldest.directory));assert.equal(readdirSync(path.join(home,'runtime')).length,3);
  renameSync(oldest.entry,movedEntry);
  try{
    const heldWithoutEntry=await pruneRuntimes(home);
    assert.ok(heldWithoutEntry.protected.includes(oldest.directory),'活 broker 的入口被移走时仍应保护该版本');
  }finally{if(existsSync(movedEntry))renameSync(movedEntry,oldest.entry);}
  assert.ok(broker);
  await Promise.all([once(broker,'exit',{signal:AbortSignal.timeout(7000)}),brokerCall('shutdown',{releaseOwned:false},{home,start:false})]);
  const cleaned=await pruneRuntimes(home);assert.deepEqual(cleaned.removed,[oldest.directory]);assert.equal(readdirSync(path.join(home,'runtime')).length,2);
});
