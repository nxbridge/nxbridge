import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {reserveBrokerStartup} from '../broker/broker-startup.js';
import {pendingBrokerRuntime} from '../install/runtime-install.js';
import {readBrokerUpgradePending} from '../ipc/broker-upgrade.js';
import {scheduleBrokerUpgradeResume} from '../ipc/broker-upgrade-trigger.js';
import {ownedProcesses} from '../process/owned-processes.js';
import {ownedProcessState,stopOwnedProcess} from '../process/process-stop.js';
import {processIdentity} from '../process/process.js';
import {windowsHookIdentityHelper} from '../process/windows/windows-hook-identity.js';
import {atomicJson,readJson} from '../shared/files.js';
import {requireIndependentWindows} from './support/windows-job.js';
import {untilUpgrade,upgradeFixture} from './support/broker-upgrade-fixture.js';

test('普通和已停用的客户端不认领升级；待发布目标不借用旧指针',async t=>{
  const f=await upgradeFixture(t,false),gate=path.join(f.home,'run','broker-upgrade-resume.db');
  const target=(buildId:string)=>pendingBrokerRuntime(f.home,buildId);
  let lookups=0;
  const lookup=()=>{lookups++;return undefined;};
  scheduleBrokerUpgradeResume(f.home,lookup);
  f.record();scheduleBrokerUpgradeResume(f.home,target);
  assert.equal(existsSync(gate),false);
  writeFileSync(f.entry,'throw Error("未获准运行的旧目标");','utf8');
  f.publish();
  assert.ok(target(f.buildId));
  atomicJson(f.stateFile,{version:1,brokerUpgradePending:{...f.pending,buildId:'future-build'}});
  scheduleBrokerUpgradeResume(f.home,target);
  assert.equal(existsSync(gate),false);
  f.record(true);scheduleBrokerUpgradeResume(f.home,lookup);
  assert.equal(lookups,0);
  assert.equal(existsSync(gate),false);
  assert.equal(readBrokerUpgradePending(f.home)?.buildId,f.buildId);
});

test('短客户端退出后恢复者继续等待，恢复者中断后再次启动沿用磁盘待办和退避',async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await upgradeFixture(t);
  f.publish();f.record();
  if(process.platform==='win32')await windowsHookIdentityHelper(f.home);
  const startup=await reserveBrokerStartup(f.home,await processIdentity(process.pid));
  let released=false;
  const release=async()=>{if(!released){released=true;await startup();}};
  const launch=async()=>{
    const ipc=new URL('../ipc/ipc.js',import.meta.url).href;
    const helper=new URL('../process/windows/windows-hook-identity.js',import.meta.url).href;
    const script=`import {ensureBroker} from ${JSON.stringify(ipc)};
      import {windowsHookIdentityHelper} from ${JSON.stringify(helper)};
      const home=process.argv[1];if(process.platform==='win32')await windowsHookIdentityHelper(home);
      try{const connection=await ensureBroker(home,{deadline:performance.now()+500});connection.close();}catch(error){if(error.code!=='broker_upgrade_pending')throw error;}`;
    const began=performance.now();
    await promisify(execFile)(process.execPath,['--input-type=module','-e',script,f.home],{windowsHide:true,timeout:3000});
    assert.ok(performance.now()-began<3000,'短客户端应先于占用着启动预约的升级退出');
  };
  try{
    await launch();
    const interrupted=await untilUpgrade(()=>ownedProcesses(f.home).records.find(record=>record.role==='host-control'),'后台恢复者未启动');
    assert.equal(readBrokerUpgradePending(f.home)?.buildId,f.buildId);
    assert.equal(await ownedProcessState(interrupted.identity),'alive');
    await stopOwnedProcess(interrupted.identity,{force:true});
    const retryFile=path.join(f.home,'run','broker-upgrade-retry.json'),retryAt=Date.now()+4500;
    atomicJson(retryFile,{...f.pending,attempts:2,retryAt});

    const recovered=await untilUpgrade(async()=>{
      await launch();
      const next=ownedProcesses(f.home).records.find(record=>record.role==='host-control'&&record.identity.pid!==interrupted.identity.pid);
      return next;
    },'没有恢复已持久化的升级待办');
    await release();
    const ready=await untilUpgrade(()=>f.ping().catch(()=>undefined),'恢复者退出前未启动新的协调器');
    assert.equal(ready.runtime.buildId,f.buildId);
    assert.equal(readBrokerUpgradePending(f.home),undefined);
    assert.equal(readJson<{attempts:number}>(retryFile).attempts,3);
    assert.equal(await untilUpgrade(async()=>await ownedProcessState(recovered.identity)==='dead'?true:undefined,'恢复进程未退出'),true);
  }catch(error){
    const logfile=path.join(f.home,'run','broker.log');
    if(existsSync(logfile))t.diagnostic(readFileSync(logfile,'utf8').slice(-2000));
    throw error;
  }finally{await release();}
});
