import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdirSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {inspectLegacyBrokers,legacyBrokerView,stopVerifiedLegacyBrokers,verifyBrokerConstruction} from '../broker/broker-legacy.js';
import {recoverLegacyBrokers} from '../broker/broker-legacy-control.js';
import {reserveBrokerStartup} from '../broker/broker-startup.js';
import {managedMarker} from '../install/installation.js';
import {uninstall} from '../install/setup.js';
import {ensureHome} from '../ipc/home.js';
import {rememberOwnedChild} from '../process/owned-processes.js';
import {processIdentity} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {ipcAddress} from '../shared/local-paths.js';
import {temporaryDirectory} from './support/temporary.js';

async function legacyFixture(home:string,buildId:string,installed=true,registered=true,resource=!registered){
  const directory=path.join(home,installed?'runtime':'other',buildId),entry=path.join(directory,'nxbridge.mjs');
  mkdirSync(directory,{recursive:true});
  atomicJson(path.join(directory,'.nxbridge-runtime.json'),{owner:managedMarker(home)});
  atomicJson(path.join(directory,'publish.json'),{owner:'nxbridge-publish-v1',buildId,version:'0.1.1',files:{'nxbridge.mjs':'fixture'}});
  writeFileSync(entry,`
    import net from 'node:net';
    import {DatabaseSync} from 'node:sqlite';
    if(process.env.TEST_BROKER_DB){
      globalThis.db=new DatabaseSync(process.env.TEST_BROKER_DB);
      globalThis.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS fixture(value)');
    }
    const socket=net.createServer(connection=>connection.end()).listen(process.env.TEST_BROKER_ADDRESS,()=>process.send('ready'));
    process.on('SIGTERM',()=>socket.close());
  `,'utf8');
  const child=spawn(process.execPath,['--no-warnings',entry,'service'],{
    env:{...process.env,NXBRIDGE_HOME:home,TEST_BROKER_ADDRESS:ipcAddress(home),TEST_BROKER_DB:resource?path.join(home,'nxbridge.db'):undefined},
    windowsHide:true,stdio:['ignore','ignore','inherit','ipc']
  });
  const closed=once(child,'close'),ready=once(child,'message',{signal:AbortSignal.timeout(5000)});
  try{
    const [event]=await Promise.race([ready,closed.then(()=>assert.fail('旧协调器夹具没有开始监听'))]);
    assert.equal(event,'ready');
    const owned=await rememberOwnedChild(home,child,registered?'broker':'host-control');assert.ok(owned);
    const {pid,startedAt}=owned.identity;
    if(registered)atomicJson(path.join(home,'run',`runtime-${pid}-${startedAt.replace(/[^\w-]/g,'_')}.json`),
      {owner:managedMarker(home),pid,generation:startedAt,entry,buildId});
    return{pid,startedAt,entry,buildId,child,closed};
  }catch(error){child.kill('SIGKILL');await closed;throw error;}
}

test('只回收旧协调器的精确代次，POSIX 被顶替的旧监听不会删除当前入口',async()=>{
  const tmp=temporaryDirectory(),home=tmp.directory;
  let previous:Awaited<ReturnType<typeof legacyFixture>>|undefined,current:typeof previous;
  try{
    await ensureHome(home);
    previous=await legacyFixture(home,'0.1.1-previous');
    if(process.platform!=='win32'){
      unlinkSync(ipcAddress(home));
      assert.equal(await verifyBrokerConstruction(home,previous,performance.now()+5000),false,'缺失的当前入口不能提供创建归属证明');
      current=await legacyFixture(home,'0.1.2-current');
    }
    const report=await inspectLegacyBrokers(home,{exclude:current});
    assert.deepEqual(report.unverified,[]);
    const expected={pid:previous.pid,startedAt:previous.startedAt,entry:previous.entry,buildId:previous.buildId};
    assert.deepEqual(report.verified.map(legacyBrokerView),[expected]);
    await stopVerifiedLegacyBrokers(home,report.verified,()=>{},performance.now()+10000);
    await previous.closed;
    if(current){
      assert.equal(existsSync(ipcAddress(home)),true);
      assert.equal(current.child.exitCode,null);
      assert.deepEqual((await inspectLegacyBrokers(home)).verified.map(value=>value.pid),[current.pid]);
    }
  }finally{
    for(const process of [previous,current])if(process){
      if(process.child.exitCode===null&&process.child.signalCode===null)process.child.kill('SIGKILL');
      await process.closed;
    }
    await tmp.cleanup();
  }
});

test('仅同名入口和监听无法替代安装目录证据',async()=>{
  const tmp=temporaryDirectory(),home=tmp.directory;
  let candidate:Awaited<ReturnType<typeof legacyFixture>>|undefined;
  try{
    await ensureHome(home);
    candidate=await legacyFixture(home,'0.1.1-foreign',false);
    const report=await inspectLegacyBrokers(home);
    assert.deepEqual(report.verified,[]);
    assert.deepEqual(report.unverified,[{pid:candidate.pid,startedAt:candidate.startedAt,reason:'broker_legacy_unverified'}]);
    assert.equal(candidate.child.exitCode,null);
  }finally{
    if(candidate){candidate.child.kill('SIGKILL');await candidate.closed;}
    await tmp.cleanup();
  }
});

test('只有显式修复才回收旧代次，且清理后的写入权文件可复用',async()=>{
  const tmp=temporaryDirectory(),home=tmp.directory;
  let candidate:Awaited<ReturnType<typeof legacyFixture>>|undefined;
  try{
    await ensureHome(home);
    candidate=await legacyFixture(home,'0.1.1-retired');
    const updater=await processIdentity(process.pid),startup=await reserveBrokerStartup(home,updater);
    try{
      await assert.rejects(recoverLegacyBrokers(home,{updater,startup,apply:false}),{code:'broker_legacy_repair_required'});
      assert.equal(candidate.child.exitCode,null);
      const retired=await recoverLegacyBrokers(home,{updater,startup,apply:true});
      assert.deepEqual(retired.map(value=>value.pid),[candidate.pid]);
      await candidate.closed;
      if(process.platform!=='win32')assert.equal(existsSync(ipcAddress(home)),false);
    }finally{await startup();}
  }finally{
    if(candidate?.child.exitCode===null&&candidate.child.signalCode===null)candidate.child.kill('SIGKILL');
    if(candidate)await candidate.closed;
    await tmp.cleanup();
  }
});

test('显式更新或修复可由确切账本资源发现没有协调器登记的旧持有者',async()=>{
  const tmp=temporaryDirectory(),home=tmp.directory;
  let candidate:Awaited<ReturnType<typeof legacyFixture>>|undefined;
  try{
    await ensureHome(home);
    candidate=await legacyFixture(home,'0.1.1-no-record',true,false);
    assert.deepEqual(await inspectLegacyBrokers(home),{verified:[],unverified:[]});
    const report=await inspectLegacyBrokers(home,{resources:true});
    assert.deepEqual(report.unverified,[]);
    assert.deepEqual(report.verified.map(value=>value.pid),[candidate.pid]);
  }finally{
    if(candidate){candidate.child.kill('SIGKILL');await candidate.closed;}
    await tmp.cleanup();
  }
});

test('结束历史监听者以后，保留仍有另一进程绑定的同名公开入口',{skip:process.platform==='win32'},async()=>{
  const tmp=temporaryDirectory(),home=tmp.directory;
  let old:Awaited<ReturnType<typeof legacyFixture>>|undefined,replacement:typeof old;
  try{
    await ensureHome(home);
    old=await legacyFixture(home,'0.1.1-displaced');
    unlinkSync(ipcAddress(home));
    replacement=await legacyFixture(home,'foreign-replacement',false,false,false);
    const updater=await processIdentity(process.pid),startup=await reserveBrokerStartup(home,updater);
    try{await assert.rejects(recoverLegacyBrokers(home,{updater,startup,apply:true}),{code:'broker_legacy_unverified'});}
    finally{await startup();}
    if(old.child.exitCode===null&&old.child.signalCode===null)
      await once(old.child,'exit',{signal:AbortSignal.timeout(3000)});
    assert.equal(old.child.signalCode,'SIGKILL');
    await old.closed;
    assert.equal(existsSync(ipcAddress(home)),true);
    assert.equal(replacement.child.exitCode,null);
  }finally{
    for(const fixture of [old,replacement])if(fixture){
      if(fixture.child.exitCode===null&&fixture.child.signalCode===null)fixture.child.kill('SIGKILL');
      await fixture.closed;
    }
    await tmp.cleanup();
  }
});

test('purge 保留未登记旧协调器仍在使用的账本',async()=>{
  const tmp=temporaryDirectory(),home=tmp.directory;
  let candidate:Awaited<ReturnType<typeof legacyFixture>>|undefined;
  try{
    await ensureHome(home);
    candidate=await legacyFixture(home,'0.1.1-unowned-ledger',true,false);
    atomicJson(path.join(home,'setup-state.json'),{version:1,changes:[],claudeInstalled:false,codexInstalled:false,marketplace:path.join(home,'marketplace')});
    const purge=await uninstall(home,{purge:true},{
      run:async()=>'[]',broker:async()=>{throw Object.assign(new Error('无认证连接'),{code:'ENOENT'});},
      codexDirectory:path.join(home,'codex'),claudeDirectory:path.join(home,'claude')
    }) as {purged:boolean;failures:string[]};
    assert.equal(purge.purged,false);
    assert.match(purge.failures.join(' '),/旧协调器尚未确认退出/);
    assert.equal(existsSync(path.join(home,'nxbridge.db')),true);
    assert.equal(candidate.child.exitCode,null);
  }finally{
    if(candidate){candidate.child.kill('SIGKILL');await candidate.closed;}
    await tmp.cleanup();
  }
});
