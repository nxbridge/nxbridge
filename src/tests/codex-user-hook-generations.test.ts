import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {cpSync,existsSync,mkdirSync,readFileSync,readdirSync,statSync,symlinkSync,unlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test,{type TestContext} from 'node:test';
import {codexHookRefreshRecords} from '../hosts/codex/codex-hook-refresh.js';
import {CodexUserHookGenerations,codexUserHookCandidates,deferredCodexUserHookJournal,isCodexUserHookStorageBusy,publishCodexUserHookContentChange,type CodexUserHookCandidate} from '../hosts/codex/codex-user-hook-generations.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {normalizedHome} from '../integration/hooks/session-bindings.js';
import {managedMarker} from '../install/installation.js';
import {commitCache,recoverSetup} from '../install/setup-journal.js';
import {processStartTimeUpperBound} from '../process/process-wall-time.js';
import {readJson} from '../shared/files.js';
import {Store} from '../storage/store.js';
import type {Endpoint,Peer,SessionBinding} from '../types.js';
import {temporary} from './support/temporary.js';

const base=Date.UTC(2025,0,5);
const id=1_000_000_000;
const approvalKey='nxbridge@nxbridge-local:hooks/hooks.json:session_start:0';
const userHookFiles=(home:string,kind='deferred')=>readdirSync(home).filter(name=>name.startsWith('codex-user-hook-'+kind+'-')).map(name=>path.join(home,name));

function configAt(configHome:string,at:number,body:string){
  const file=path.join(configHome,'config.toml');
  writeFileSync(file,body);
  utimesSync(file,at/1000,at/1000);
  return file;
}

function ownCache(home:string,configHome:string){
  const cache=path.join(configHome,'plugins','cache','nxbridge-local','nxbridge','local');
  mkdirSync(path.join(cache,'.codex-plugin'),{recursive:true});
  mkdirSync(path.join(cache,'hooks'));
  writeFileSync(path.join(cache,'.codex-plugin','plugin.json'),'{"name":"nxbridge"}');
  writeFileSync(path.join(cache,'hooks','hooks.json'),'{"hooks":{}}');
  writeFileSync(path.join(cache,'bridge.cjs'),'版本一');
  writeFileSync(path.join(cache,'runtime.json'),JSON.stringify({home}));
  for(const relative of ['.codex-plugin/plugin.json','hooks/hooks.json','bridge.cjs','runtime.json'])
    utimesSync(path.join(cache,relative),(base+10_000)/1000,(base+10_000)/1000);
  return cache;
}

function fixture(t:TestContext){
  const root=temporary(t),home=path.join(root,'bridge'),directory=path.join(root,'codex');
  mkdirSync(home);
  const cache=ownCache(home,directory),configHome=normalizedHome(directory),source=path.join(home,'payload');
  cpSync(cache,source,{recursive:true});
  const now={time:base+90_000};
  const dead=new Set<string>(),unknown=new Set<string>();
  const io={
    now:()=>now.time,
    probes:async (targets:{pid:number;procStart:string}[])=>targets.map(({procStart})=>dead.has(procStart)?'dead' as const:unknown.has(procStart)?'unknown' as const:'alive' as const),
    wallClock:async()=> (value:string)=>Number(value)||undefined,
    serverMode:async (window:CodexUserHookCandidate)=>window.pid===id+20?'app-server' as const:'embedded' as const,
  };
  const window=(pid:number,ms:number,mode:CodexUserHookCandidate['mode']='embedded',overrides:Partial<CodexUserHookCandidate>={}):CodexUserHookCandidate=>
    ({pid,procStart:String(ms),sessionId:'会话-'+pid,peerId:'成员-'+pid,name:'窗口 '+pid,cwd:root,configHome,mode,...overrides});
  return {root,home,configHome,cache,source,now,dead,unknown,io,window};
}

function registerWindows(home:string,windows:readonly CodexUserHookCandidate[]):void{
  const store=new Store(path.join(home,'nxbridge.db'));
  try{
    for(const window of windows){
      store.savePeer({id:window.peerId,name:window.name,sessionId:window.sessionId,cwd:window.cwd,host:'codex',owner:'user',kind:'root',parentId:null,state:'offline',permission:'unknown',updatedAt:base});
      store.saveEndpoint({peerId:window.peerId,pid:window.pid,procStart:window.procStart,configHome:window.configHome,
        mode:window.mode==='app-server'?'app-server':'embedded',address:'unix://隔离',epoch:String(window.pid),active:false,seenAt:base,
        ...(window.mode==='daemon'?{daemon:{address:'unix://隔离'}}:{})});
    }
  }finally{store.close();}
}

test('用户代次只来自已登记的原生证据，保留多个窗口和离线分叉',()=>{
  const peer={id:'用户',sessionId:'原会话',host:'codex',name:'窗口',cwd:process.cwd(),owner:'user',kind:'root',state:'offline',permission:'unknown',parentId:null,updatedAt:0} satisfies Peer;
  const fork={...peer,id:'分叉',kind:'fork',sessionId:'独立分叉'} satisfies Peer;
  const owned={...peer,id:'后台',owner:'nxbridge'} satisfies Peer;
  const subagent={...peer,id:'子任务',kind:'subagent'} satisfies Peer;
  const configHome=normalizedHome(process.cwd());
  const endpoint=(peerId:string,pid:number,overrides:Partial<Endpoint>={}):Endpoint=>({
    peerId,pid,procStart:String(pid),configHome,mode:'embedded',address:'',epoch:String(pid),active:false,seenAt:0,...overrides,
  });
  const binding={key:'用户历史',peerId:peer.id,host:'codex',configHome,pid:id+1,procStart:String(id+1),sessionId:'核验过的原会话',epoch:'历史代次',active:false,transitioning:false,observedAt:1} satisfies SessionBinding;
  const rows=codexUserHookCandidates([peer,fork,owned,subagent],[
    endpoint(peer.id,id+1),endpoint(peer.id,id+2),endpoint(fork.id,id+3,{mode:'app-server',pid:null,procStart:null,native:{pid:id+3,procStart:'原生证明'}}),
    endpoint(owned.id,id+4),endpoint(subagent.id,id+5),endpoint(peer.id,id+6,{configHome:undefined}),
    endpoint(peer.id,id+7,{daemon:{address:'unix://隔离'},processKind:'app-server'}),
  ],[binding]);
  assert.deepEqual(rows.map(({pid,mode,sessionId})=>[pid,mode,sessionId]),[
    [id+1,'embedded','核验过的原会话'],[id+2,'embedded','原会话'],[id+3,'app-server','独立分叉'],[id+7,'daemon','原会话'],
  ]);
});

test('旧版升级无插件字节变化时回填固定证据，新的配置改动不会向后扩大范围',async t=>{
  const f=fixture(t);
  const config=configAt(f.configHome,base+30_000,`[hooks.state."${approvalKey}"]\ntrusted_hash = "sha256:隔离"\n`);
  const times=()=>['bridge.cjs','hooks/hooks.json','runtime.json'].map(file=>statSync(path.join(f.cache,file)).mtimeMs);
  const before=times();
  await commitCache(f.home,'codex',f.configHome,f.source,f.cache);
  assert.deepEqual(times(),before);
  const windows=[f.window(id+1,base+5_000),f.window(id+2,base+20_000,'daemon'),f.window(id+3,base+35_000,'daemon'),f.window(id+20,base+4_000)];
  const generations=new CodexUserHookGenerations(f.home,f.io);
  await generations.refresh(windows);
  assert.deepEqual(generations.liveWindows().map(window=>window.pid),windows.map(window=>window.pid));
  assert.deepEqual(generations.windows().map(({pid,cause,recovery})=>[pid,cause,recovery]),[
    [id+1,'legacy','resume_window'],[id+2,'legacy','reload_backend_then_resume'],[id+20,'legacy','reload_backend_then_resume'],
  ]);
  utimesSync(config,(base+80_000)/1000,(base+80_000)/1000);
  const reopen=new CodexUserHookGenerations(f.home,f.io);
  f.dead.add(windows[0]!.procStart);
  f.unknown.add(windows[1]!.procStart);
  await reopen.refresh([windows[2]!,f.window(id+1,base+85_000)]);
  assert.deepEqual(reopen.windows().map(window=>window.pid),[id+2,id+20]);
});

test('回填使用较新的缓存时间，早于缓存的配置审批写入不缩小范围',async t=>{
  const f=fixture(t);
  configAt(f.configHome,base+5_000,`[hooks.state."${approvalKey}"]\ntrusted_hash = "sha256:旧审批"\n`);
  const beforeCache=f.window(id+1,base+8_000),afterCache=f.window(id+2,base+12_000);
  const service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([beforeCache,afterCache]);
  assert.equal(service.ledgerPath,path.join(f.home,'codex-user-hook-generations.db'));
  assert.deepEqual(service.windows().map(({pid,cause})=>[pid,cause]),[[id+1,'legacy']]);
});

test('重启错过待批准状态时以本插件审批变化补录，配置和存储格式的无关改动不会扩大范围',async t=>{
  const f=fixture(t),repository=f.root;
  const approval=(hash:string)=>`[hooks.state."${approvalKey}"]\ntrusted_hash = "sha256:声明"\ntrusted_content_hash = "sha256:${hash}"\n`;
  configAt(f.configHome,base+5_000,`[hooks.state."${approvalKey}"]\ntrusted_hash = "sha256:声明/sha256:初始内容"\n`);
  const older=f.window(id+1,base+20_000,'daemon');
  let service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([older]);
  assert.deepEqual(service.windows(),[]);
  writeFileSync(path.join(f.source,'bridge.cjs'),'新包内容');
  await commitCache(f.home,'codex',f.configHome,f.source,f.cache);
  const changedAt=statSync(path.join(f.cache,'bridge.cjs')).mtimeMs;
  f.now.time=changedAt+30_000;
  const beforeApproval=f.window(id+2,changedAt+2_000,'app-server');
  const afterApproval=f.window(id+3,changedAt+12_000,'embedded');
  const unrelated='model = "隔离"\n[hooks.state."其他插件:hooks/a.json:0"]\ntrusted_hash = "sha256:别的审批"\n';

  configAt(f.configHome,changedAt+4_000,unrelated+approval('初始内容'));
  service.observeTrust(f.configHome,repository,'trusted',[beforeApproval]);
  await service.refresh([beforeApproval]);
  assert.deepEqual(service.windows(),[]);


  configAt(f.configHome,changedAt+10_000,approval('新版内容'));
  service=new CodexUserHookGenerations(f.home,f.io);
  service.observeTrust(f.configHome,repository,'trusted',[beforeApproval,afterApproval]);
  const anotherCwd=f.window(id+4,changedAt+3_000,'daemon',{cwd:path.join(repository,'其他目录')});
  await service.refresh([beforeApproval,afterApproval,anotherCwd]);
  assert.deepEqual(service.windows().map(({pid,cause,recovery})=>[pid,cause,recovery]),[
    [id+2,'trust_change','unload_then_resume'],[id+4,'trust_change','unload_then_resume'],
  ]);

  configAt(f.configHome,changedAt+20_000,unrelated+approval('新版内容'));
  service=new CodexUserHookGenerations(f.home,f.io);
  service.observeTrust(f.configHome,repository,'trusted',[beforeApproval,afterApproval]);
  await service.refresh([beforeApproval,afterApproval]);
  assert.deepEqual(service.windows().map(window=>window.pid),[id+2,id+4]);
});

test('同一配置不同项目的审批状态独立保存，重启后从待批准轮转到可信并保留离线代次',async t=>{
  const f=fixture(t),first=f.window(id+1,base+20_000,'daemon'),second=f.window(id+2,base+20_000,'embedded',{cwd:path.join(f.root,'另一个项目')});
  const otherHome=normalizedHome(path.join(f.root,'其他配置'));
  ownCache(path.join(f.root,'另一套安装'),otherHome);
  const foreign=f.window(id+3,base+1_000,'embedded',{configHome:otherHome});
  let service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([first,second,foreign]);
  assert.deepEqual(service.liveWindows().map(window=>window.pid),[id+1,id+2]);
  const candidates=[first,second,foreign];
  service.observeTrust(f.configHome,first.cwd,'required',candidates);
  service.observeTrust(f.configHome,first.cwd,'unknown',candidates);
  service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([]);
  assert.deepEqual(service.liveWindows().map(window=>window.pid),[id+1]);
  service.observeTrust(f.configHome,first.cwd,'trusted',[]);
  service.observeTrust(f.configHome,second.cwd,'trusted',candidates);
  assert.deepEqual(service.windows().map(({pid,cause,recovery})=>[pid,cause,recovery]),[[id+1,'trust_change','unload_then_resume']]);
  f.unknown.add(first.procStart);
  await service.refresh([]);
  assert.equal(service.windows().length,1);
  await service.refresh([f.window(id+4,base+40_000,'daemon')]);
  assert.deepEqual(service.windows().map(window=>window.pid),[id+1,id+4]);
});

test('已观察到待批准时，以有证据的审批写入时间排除之后新开的窗口',async t=>{
  const f=fixture(t);
  const pending=f.window(id+1,base+20_000,'daemon'),late=f.window(id+2,base+35_000,'daemon'),fresh=f.window(id+3,base+50_000,'daemon');
  const approval=(hash:string)=>`[hooks.state."${approvalKey}"]\ntrusted_hash = "sha256:${hash}"\n`;
  configAt(f.configHome,base+8_000,approval('旧'));
  f.now.time=base+32_000;
  let service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([pending]);
  service.observeTrust(f.configHome,pending.cwd,'required',[pending]);
  configAt(f.configHome,base+40_000,approval('新'));
  f.now.time=base+60_000;
  service=new CodexUserHookGenerations(f.home,f.io);
  const otherProject=path.join(f.root,'同一配置的另一个项目');
  service.observeTrust(f.configHome,otherProject,'trusted',[]);
  service.observeTrust(f.configHome,pending.cwd,'trusted',[fresh,late]);
  await service.refresh([late,fresh]);
  assert.deepEqual(service.windows().map(({pid,cause})=>[pid,cause]),[[id+1,'trust_change'],[id+2,'trust_change']]);
});

test('未变化的审批和窗口巡检不需要数据库写锁，外部更新在探测之后仍可合并',async t=>{
  const f=fixture(t),window=f.window(id+1,base+2_000,'daemon');
  configAt(f.configHome,base+5_000,`[hooks.state."${approvalKey}"]\ntrusted_hash = "sha256:隔离"\n`);
  const active=new CodexUserHookGenerations(f.home,f.io);
  await active.refresh([window]);
  active.observeTrust(f.configHome,window.cwd,'trusted',[window]);
  const locked=new DatabaseSync(active.ledgerPath);
  try{
    locked.exec('BEGIN IMMEDIATE');
    active.observeTrust(f.configHome,window.cwd,'trusted',[window]);
    await active.refresh([window]);
    assert.deepEqual(active.windows().map(value=>value.pid),[window.pid]);
  }finally{locked.close();}
  let release!:()=>void;
  const barrier=new Promise<void>(resolve=>{release=resolve;});
  const loading=new CodexUserHookGenerations(f.home,{...f.io,probes:async targets=>{await barrier;return f.io.probes(targets);}});
  const check=loading.refresh([window]);
  writeFileSync(path.join(f.source,'hooks','hooks.json'),'{"hooks":{"SessionStart":[]}}');
  try{await commitCache(f.home,'codex',f.configHome,f.source,f.cache);}
  finally{release();}
  await check;
  assert.deepEqual(loading.windows().map(({pid,cause,recovery})=>[pid,cause,recovery]),[[window.pid,'content_change','reload_backend_then_resume']]);
});

test('首次建表尚未提交时账本读取为空，原生审批随后可以写入',async t=>{
  const f=fixture(t),service=new CodexUserHookGenerations(f.home,f.io);
  const installing=new DatabaseSync(service.ledgerPath);
  try{
    installing.exec('BEGIN IMMEDIATE');
    installing.exec('CREATE TABLE config_provenance (config_home TEXT PRIMARY KEY, data TEXT NOT NULL)');
    await service.refresh([]);
    assert.deepEqual(service.windows(),[]);
    installing.exec('ROLLBACK');
  }finally{installing.close();}
  const window=f.window(id+1,base+20_000);
  service.observeTrust(f.configHome,window.cwd,'required',[window]);
  service.observeTrust(f.configHome,window.cwd,'trusted',[window]);
  assert.equal(service.windows()[0]?.cause,'trust_change');
});

test('刷新原生进程类型时完整发布窗口快照，保留同代次证据与并发安装记录',async t=>{
  const f=fixture(t),old=f.window(id+1,base+2_000,'app-server'),embedded={...old,mode:'embedded' as const};
  const replacement=f.window(old.pid,base+3_000),other=f.window(id+2,base+2_000);
  let release!:()=>void,signal!:()=>void;
  const gate=new Promise<void>(resolve=>release=resolve),entered=new Promise<void>(resolve=>signal=resolve);
  const service=new CodexUserHookGenerations(f.home,{...f.io,serverMode:async window=>{
    if(window.pid===other.pid){signal();await gate;}
    return 'embedded';
  }});
  await service.refresh([old]);
  assert.deepEqual(service.liveWindows(),[old]);
  const refreshing=service.refresh([embedded,replacement,other]);
  try{
    await Promise.race([entered,refreshing.then(()=>assert.fail('刷新没有等待另一窗口的进程类型'))]);
    assert.deepEqual(service.liveWindows(),[old],'类型查询完成前保持上一轮完整视图');
    publishCodexUserHookContentChange(f.home,{configHome:f.configHome,at:f.now.time,declarationsChanged:true,legacy:null,windows:[replacement]});
  }finally{release();}
  await refreshing;
  assert.deepEqual(service.liveWindows().map(window=>[window.procStart,window.mode]),[
    [old.procStart,'app-server'],[replacement.procStart,'embedded'],[other.procStart,'embedded'],
  ]);
  assert.ok(service.windows().some(window=>window.procStart===replacement.procStart&&window.cause==='content_change'&&window.mode==='embedded'));
});

test('同一或其他配置的通知账本损坏不阻断插件安装，精确记录保留到可以重放',async t=>{
  const f=fixture(t),window=f.window(id+1,base+20_000,'daemon');
  const service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([window]);
  const ledger=new DatabaseSync(service.ledgerPath);
  const get=(scope:string)=>ledger.prepare('SELECT data FROM config_provenance WHERE config_home=?').get(scope)?.data;
  const replace=(scope:string,data:string)=>ledger.prepare('INSERT OR REPLACE INTO config_provenance(config_home,data) VALUES (?,?)').run(scope,data);
  const other=path.join(f.root,'其他配置'),invalid=JSON.stringify({version:1,trust:{},marks:{损坏的窗口:null}}),invalidOther='{坏账本';
  const mainPending=path.join(f.home,'setup-pending.json');
  try{
    replace(other,invalidOther);
    await assert.rejects(service.refresh([window]),/其他配置.*通知记录/);
    writeFileSync(path.join(f.source,'bridge.cjs'),'账本里另一配置损坏');
    await commitCache(f.home,'codex',f.configHome,f.source,f.cache);
    assert.deepEqual(userHookFiles(f.home),[]);
    assert.equal(get(other),invalidOther);
    ledger.prepare('DELETE FROM config_provenance WHERE config_home=?').run(other);

    const prior=get(f.configHome);
    assert.equal(typeof prior,'string');
    replace(f.configHome,invalid);
    registerWindows(f.home,[window]);
    saveManagedRuntime(f.home,{id:randomUUID(),kind:'owned',owner:managedMarker(f.home),state:'ready',endpoint:'unix://隔离后台',
      configHome:f.configHome,createdAt:base,dedicated:true});
    writeFileSync(path.join(f.source,'hooks','hooks.json'),'{"hooks":{"Stop":[]}}');
    await commitCache(f.home,'codex',f.configHome,f.source,f.cache);
    assert.equal(get(f.configHome),invalid);
    assert.equal(existsSync(mainPending),false);
    assert.equal(readFileSync(path.join(f.cache,'hooks','hooks.json'),'utf8'),'{"hooks":{"Stop":[]}}');
    assert.equal(codexHookRefreshRecords(f.home).length,1,'后台刷新仍按原有通道发布');
    const names=userHookFiles(f.home);
    assert.equal(names.length,1);
    const evidence=readJson<{version:number;userHookContent:{windows:CodexUserHookCandidate[]}}>(names[0]!);
    assert.equal(evidence.version,2);
    assert.deepEqual(evidence.userHookContent.windows,[window]);
    const healthyHome=path.join(f.root,'独立配置');
    ownCache(f.home,healthyHome);
    const healthy=f.window(id+2,base+5_000,'daemon',{configHome:normalizedHome(healthyHome)});
    await assert.rejects(service.refresh([window,healthy]),/已保留记录/);
    assert.deepEqual(userHookFiles(f.home),names);
    assert.deepEqual(service.windows().map(value=>value.pid),[healthy.pid]);
    replace(f.configHome,prior as string);
    await service.refresh([window]);
    assert.deepEqual(userHookFiles(f.home),[]);
    assert.equal(service.windows().find(value=>value.pid===window.pid)?.recovery,'reload_backend_then_resume');
  }finally{ledger.close();}
});

test('通知账本忙碌时主安装恢复只保留一个延期事件，原代次结束仍重放给晚登记代次',async t=>{
  const f=fixture(t),captured=f.window(id+1,base+20_000,'daemon');
  const service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([captured]);
  registerWindows(f.home,[captured]);
  const locked=new DatabaseSync(service.ledgerPath);
  const pending=path.join(f.home,'setup-pending.json'),obsolete=path.join(f.home,'codex-user-hook-deferred');
  const mkdir=fs.mkdirSync;
  const mocked=t.mock.method(fs,'mkdirSync',(...args:Parameters<typeof fs.mkdirSync>)=>{
    if(String(args[0])===obsolete)throw Object.assign(Error('隔离旧目录禁止写入'),{code:'EACCES'});
    return Reflect.apply(mkdir,fs,args);
  });
  syncBuiltinESMExports();
  let at=0;
  try{
    locked.exec('BEGIN IMMEDIATE');
    writeFileSync(path.join(f.source,'hooks','hooks.json'),'{"hooks":{"SessionStart":[]}}');
    await assert.rejects(commitCache(f.home,'codex',f.configHome,f.source,f.cache,step=>{
      if(step==='cache:codex:hook-refresh')throw Error('隔离故障：安装日志已完全写入');
    }),/隔离故障/);
    assert.ok(existsSync(pending));
    const original=readFileSync(pending);
    at=readJson<{userHookContent:{at:number}}>(pending).userHookContent.at;
    await recoverSetup(f.home);
    const names=userHookFiles(f.home);
    assert.equal(names.length,1);
    const file=names[0]!;
    assert.equal(existsSync(pending),false);
    assert.deepEqual(await recoverSetup(f.home),[]);
    await assert.rejects(service.refresh([captured]),isCodexUserHookStorageBusy);
    assert.deepEqual(userHookFiles(f.home),names);
    assert.deepEqual(readFileSync(file),original);
    writeFileSync(pending,original);
    await recoverSetup(f.home);
    assert.equal(existsSync(pending),false);
    assert.deepEqual(readFileSync(file),original);
    const conflicting=JSON.parse(original.toString('utf8'));
    conflicting.userHookContent.at++;
    writeFileSync(pending,JSON.stringify(conflicting));
    await assert.rejects(recoverSetup(f.home),{code:'setup_recovery_conflict'});
    assert.ok(existsSync(pending));
    assert.deepEqual(readFileSync(file),original);
    writeFileSync(pending,original);
    await recoverSetup(f.home);
    assert.ok(!mocked.mock.calls.some(call=>String(call.arguments[0])===obsolete));
  }finally{locked.close();mocked.mock.restore();syncBuiltinESMExports();}
  f.dead.add(captured.procStart);
  await service.refresh([]);
  assert.deepEqual(userHookFiles(f.home),[]);
  assert.deepEqual(service.windows(),[]);
  const late=f.window(id+2,at-100,'app-server');
  await service.refresh([late]);
  assert.deepEqual(service.windows().map(({pid,cause,recovery})=>[pid,cause,recovery]),[[id+2,'content_change','reload_backend_then_resume']]);
});

test('损坏的待补录日志只隔离一次，之后继续更新其余窗口并保留诊断',async t=>{
  const f=fixture(t),old=f.window(id+1,base+2_000,'daemon'),later=f.window(id+2,base+4_000,'daemon');
  const service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([old]);
  assert.deepEqual(service.windows().map(value=>value.pid),[old.pid]);
  const malformed=deferredCodexUserHookJournal(f.home,randomUUID());
  writeFileSync(malformed,'{损坏的日志');
  const invalidId=randomUUID(),invalid=deferredCodexUserHookJournal(f.home,invalidId);
  writeFileSync(invalid,JSON.stringify({version:2,kind:'cache',host:'codex',owner:managedMarker(f.home),temporaryToken:invalidId,hookRefresh:[],
    userHookContent:{configHome:f.configHome,windows:[],at:base+50_000,declarationsChanged:true,legacy:'损坏的历史证据'}}));
  f.dead.add(old.procStart);
  await service.refresh([later]);
  assert.deepEqual(service.windows().map(value=>value.pid),[later.pid]);
  assert.deepEqual(userHookFiles(f.home),[]);
  const quarantined=userHookFiles(f.home,'quarantine').sort();
  assert.equal(quarantined.length,2);
  assert.deepEqual(service.quarantinedFiles(),quarantined);
  assert.ok(quarantined.some(file=>readFileSync(file,'utf8')==='{损坏的日志'));

  const read=fs.readFileSync;
  const mocked=t.mock.method(fs,'readFileSync',(...args:Parameters<typeof fs.readFileSync>)=>Reflect.apply(read,fs,args));
  syncBuiltinESMExports();
  try{
    const newlyObserved=f.window(id+3,base+6_000,'daemon');
    f.dead.add(later.procStart);
    await service.refresh([newlyObserved]);
    assert.deepEqual(service.windows().map(value=>value.pid),[newlyObserved.pid]);
    assert.deepEqual(service.quarantinedFiles(),quarantined);
    assert.ok(!mocked.mock.calls.some(call=>quarantined.includes(String(call.arguments[0]))));
    for(const file of quarantined)unlinkSync(file);
    await service.refresh([newlyObserved]);
    assert.deepEqual(service.quarantinedFiles(),[]);
    assert.deepEqual(service.windows().map(value=>value.pid),[newlyObserved.pid]);
  }finally{mocked.mock.restore();syncBuiltinESMExports();}
});

test('同一安装目录的别名可以恢复及补录日志，其他物理目录不能认领',async t=>{
  const f=fixture(t),observed=f.window(id+1,base+25_000,'daemon');
  const alias=path.join(f.root,'安装目录别名'),other=path.join(f.root,'别的安装目录');
  symlinkSync(f.home,alias,process.platform==='win32'?'junction':'dir');
  mkdirSync(other);
  registerWindows(f.home,[observed]);
  const originalService=new CodexUserHookGenerations(f.home,f.io);
  await originalService.refresh([observed]);
  const locked=new DatabaseSync(originalService.ledgerPath);
  const pending=path.join(f.home,'setup-pending.json'),otherPending=path.join(other,'setup-pending.json');
  let deferred:string|undefined;
  try{
    locked.exec('BEGIN IMMEDIATE');
    writeFileSync(path.join(f.source,'bridge.cjs'),'隔离插件更新');
    await assert.rejects(commitCache(f.home,'codex',f.configHome,f.source,f.cache,step=>{
      if(step==='cache:codex:hook-refresh')throw Error('隔离中断');
    }),/隔离中断/);
    const original=readFileSync(pending);
    writeFileSync(otherPending,original);
    await assert.rejects(recoverSetup(other),{code:'setup_recovery_conflict'});
    assert.deepEqual(readFileSync(otherPending),original);
    await recoverSetup(alias);
    assert.equal(existsSync(pending),false);
    const records=userHookFiles(f.home);
    assert.equal(records.length,1);
    deferred=records[0]!;
    assert.deepEqual(readFileSync(deferred),original);
    writeFileSync(path.join(other,path.basename(deferred)),original);
  }finally{locked.close();}
  const samePhysicalHome=new CodexUserHookGenerations(alias,f.io);
  await samePhysicalHome.refresh([observed]);
  assert.deepEqual(samePhysicalHome.quarantinedFiles(),[]);
  assert.deepEqual(samePhysicalHome.windows().map(window=>window.pid),[observed.pid]);
  assert.equal(existsSync(deferred!),false);
  const differentHome=new CodexUserHookGenerations(other,f.io);
  await differentHome.refresh([]);
  assert.deepEqual(differentHome.windows(),[]);
  assert.equal(differentHome.quarantinedFiles().length,1);
});

test('移交已完成后目录同步失败只报告持久化诊断',{skip:process.platform==='win32'},async t=>{
  const f=fixture(t),window=f.window(id+1,base+20_000,'daemon');
  const service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([window]);
  const locked=new DatabaseSync(service.ledgerPath);
  let handingOff=false,directoryOpened=false;
  const open=fs.openSync;
  const mocked=t.mock.method(fs,'openSync',(...args:Parameters<typeof fs.openSync>)=>{
    if(handingOff&&String(args[0])===f.home){
      directoryOpened=true;
      throw Object.assign(Error('隔离目录同步故障'),{code:'EIO'});
    }
    return Reflect.apply(open,fs,args);
  });
  const stderr=t.mock.method(process.stderr,'write',(..._args:Parameters<typeof process.stderr.write>)=>true);
  syncBuiltinESMExports();
  const steps:string[]=[];
  try{
    locked.exec('BEGIN IMMEDIATE');
    writeFileSync(path.join(f.source,'bridge.cjs'),'保留已移交的安装日志');
    await commitCache(f.home,'codex',f.configHome,f.source,f.cache,step=>{
      steps.push(step);
      if(step==='cache:codex:hook-refresh')handingOff=true;
    });
    assert.ok(directoryOpened);
    assert.match(stderr.mock.calls.map(call=>String(call.arguments[0])).join(''),/日志已移交.*隔离目录同步故障/);
    assert.ok(steps.includes('cache:codex:complete'));
    assert.equal(existsSync(path.join(f.home,'setup-pending.json')),false);
    assert.equal(userHookFiles(f.home).length,1);
  }finally{locked.close();mocked.mock.restore();stderr.mock.restore();syncBuiltinESMExports();}
  await service.refresh([window]);
  assert.deepEqual(userHookFiles(f.home),[]);
  assert.deepEqual(service.windows().map(value=>value.pid),[window.pid]);
});

test('历史缓存和窗口登记取证独立失败均不阻断主安装日志',async t=>{
  const f=fixture(t),observed=f.window(id+1,base+7_000,'daemon');
  const prior=f.window(id+2,base+5_000,'app-server');
  registerWindows(f.home,[observed]);
  const read=readdirSync;
  const cache=normalizedHome(f.cache);
  const mocked=t.mock.method(fs,'readdirSync',(...args:Parameters<typeof fs.readdirSync>)=>{
    const options=args[1] as {recursive?:boolean}|undefined;
    if(options?.recursive&&normalizedHome(String(args[0]))===cache)throw Object.assign(Error('隔离历史缓存不可读'),{code:'EACCES'});
    return Reflect.apply(read,fs,args);
  });
  syncBuiltinESMExports();
  const change='历史取证失败后仍提交的文件';
  writeFileSync(path.join(f.source,'bridge.cjs'),change);
  try{await commitCache(f.home,'codex',f.configHome,f.source,f.cache);}
  finally{mocked.mock.restore();syncBuiltinESMExports();}
  assert.equal(existsSync(path.join(f.home,'setup-pending.json')),false);
  assert.equal(readFileSync(path.join(f.cache,'bridge.cjs'),'utf8'),change);
  const service=new CodexUserHookGenerations(f.home,f.io);
  assert.deepEqual(service.windows().map(value=>value.pid),[observed.pid]);

  const independent=fixture(t);
  writeFileSync(path.join(independent.home,'nxbridge.db'),'损坏的窗口登记数据库');
  writeFileSync(path.join(independent.source,'bridge.cjs'),change);
  await commitCache(independent.home,'codex',independent.configHome,independent.source,independent.cache);
  assert.equal(existsSync(path.join(independent.home,'setup-pending.json')),false);
  const loaded=new CodexUserHookGenerations(independent.home,independent.io);
  await loaded.refresh([{...prior,cwd:independent.root,configHome:independent.configHome}]);
  assert.deepEqual(loaded.windows().map(value=>value.pid),[prior.pid]);
});

test('安装日志崩溃重放保留精确用户代次与旧声明风险，后来的已登记代次也按内容时间判定',async t=>{
  const f=fixture(t),registered=f.window(id+1,base+60_000,'daemon');
  registerWindows(f.home,[registered]);
  writeFileSync(path.join(f.source,'hooks','hooks.json'),'{"hooks":{"SessionStart":[]}}');
  const pending=path.join(f.home,'setup-pending.json');
  const stop=(at:string)=>(step:string)=>{if(step===at)throw Error('隔离提交故障');};
  await assert.rejects(commitCache(f.home,'codex',f.configHome,f.source,f.cache,stop('cache:codex:intent')),/隔离提交故障/);
  const intent=readJson<{version:number;userHookContent:{at:number;windows:CodexUserHookCandidate[]}}>(pending);
  assert.equal(intent.version,2);
  assert.deepEqual(intent.userHookContent.windows,[registered]);
  assert.equal(new CodexUserHookGenerations(f.home,f.io).windows().length,0);

  await new Promise(resolve=>setTimeout(resolve,30));
  const bornDuringInterruption=f.window(id+4,intent.userHookContent.at+5,'daemon');
  await recoverSetup(f.home);
  assert.equal(existsSync(pending),false);
  const late=f.window(id+2,intent.userHookContent.at-3000,'app-server'),future=f.window(id+3,intent.userHookContent.at+60_000,'app-server');
  let service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([late,future,bornDuringInterruption]);
  assert.deepEqual(service.windows().map(({pid,cause,recovery})=>[pid,cause,recovery]),[
    [id+1,'content_change','reload_backend_then_resume'],[id+2,'content_change','reload_backend_then_resume'],[id+4,'content_change','reload_backend_then_resume'],
  ]);
  writeFileSync(path.join(f.source,'bridge.cjs'),'只改包内容');
  await assert.rejects(commitCache(f.home,'codex',f.configHome,f.source,f.cache,stop('cache:codex:user-hook-generations')),/隔离提交故障/);
  await recoverSetup(f.home);
  service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([late,future]);
  assert.ok(service.windows().every(window=>window.recovery==='reload_backend_then_resume'));
  assert.equal(new Set(service.windows().map(window=>window.pid)).size,3);
  f.dead.add(late.procStart);
  f.dead.add(bornDuringInterruption.procStart);
  await service.refresh([late]);
  assert.deepEqual(service.windows().map(window=>window.pid),[id+1]);
});

test('原生启动时间比较使用正确纪元、时钟粒度和上界',()=>{
  const fileTime=(BigInt(base)+11644473600000n)*10000n;
  assert.equal(processStartTimeUpperBound(String(fileTime),'win32'),base+1);
  assert.equal(processStartTimeUpperBound(String(BigInt(base)*10000n+621355968000000000n),'win32'),undefined);
  assert.equal(processStartTimeUpperBound('195','linux',{bootMs:base,ticksPerSecond:100}),base+2960);
  assert.equal(processStartTimeUpperBound('Sun Jan 5 00:00:00 2025','darwin'),base+1000);
  assert.equal(processStartTimeUpperBound('未知','linux',{bootMs:base,ticksPerSecond:100}),undefined);
});

test('审批正文读取期间原生重写配置时按新版本复核，不把新审批归到旧时间',async t=>{
  const f=fixture(t),approval=(hash:string)=>`[hooks.state."${approvalKey}"]\ntrusted_hash = "sha256:${hash}"\n`;
  const config=configAt(f.configHome,base+5_000,approval('原审批'));
  const before=f.window(id+1,base+20_000),after=f.window(id+2,base+60_000),service=new CodexUserHookGenerations(f.home,f.io);
  await service.refresh([before,after]);assert.deepEqual(service.windows(),[]);
  configAt(f.configHome,base+10_000,'model = "其他变化"\n'+approval('原审批'));
  const original=fs.readFileSync;let reads=0;
  t.mock.method(fs,'readFileSync',function(...args:unknown[]){
    if(typeof args[0]==='number'&&fs.fstatSync(args[0]).ino===statSync(config).ino){
      reads++;
      if(reads===1)configAt(f.configHome,base+50_000,approval('新审批'));
    }
    return Reflect.apply(original,fs,args);
  });
  syncBuiltinESMExports();t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  service.observeTrust(f.configHome,f.root,'trusted',[before,after]);
  await service.refresh([before,after]);
  assert.equal(reads,2,'第一次版本变化后仅重新读取一次稳定配置');
  assert.deepEqual(service.windows().map(({pid,cause})=>[pid,cause]),[[before.pid,'trust_change']]);
  service.observeTrust(f.configHome,f.root,'trusted',[before,after]);
  assert.equal(reads,2,'稳定版本继续复用已有缓存');
});
