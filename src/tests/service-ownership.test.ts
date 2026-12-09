import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,renameSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {brokerCall,ensureBroker,listenBroker} from '../ipc/ipc.js';
import {ipcAddress} from '../shared/local-paths.js';
import {CLI_PATH} from '../shared/package-location.js';
import {readBrokerOwner,probeBrokerOwner,brokerOwnerFile} from '../broker/broker-owner.js';
import {processIdentity} from '../process/process.js';
import {delay} from '../shared/time.js';
import {temporaryDirectory} from './support/temporary.js';
import {atomicJson} from '../shared/files.js';

test('未完成旧版切换时普通启动不创建令牌或写入者，等待既有更新恢复',async t=>{
  const temp=temporaryDirectory(),home=temp.directory;t.after(temp.cleanup);
  atomicJson(path.join(home,'setup-state.json'),{version:1,brokerUpgradePending:{buildId:'pending-build',createdAt:Date.now(),repairLegacy:true}});
  await assert.rejects(ensureBroker(home),{code:'broker_upgrade_pending'});
  assert.equal(existsSync(brokerOwnerFile(home)),false);
  assert.equal(existsSync(path.join(home,'run','token')),false);
});

async function waitFor<T>(read:()=>Promise<T|undefined>|T|undefined):Promise<T>{
  const deadline=performance.now()+10000;
  for(;;){const value=await read();if(value!==undefined)return value;if(performance.now()>=deadline)throw Error('协调器归属恢复超时');await delay(40);}
}
async function fixture(t:test.TestContext,before=''){
  const temp=temporaryDirectory(),home=temp.directory;
  const args=before?['--no-warnings','--input-type=module','-e',before+`;const{runService}=await import(${JSON.stringify(new URL('../broker/service.js',import.meta.url).href)});await runService();`]:['--no-warnings',CLI_PATH,'service'];
  const child=spawn(process.execPath,args,{windowsHide:true,env:{...process.env,NXBRIDGE_HOME:home},stdio:'pipe'}),closed=once(child,'close');
  let logs='';child.stderr.on('data',chunk=>logs+=chunk);child.stdout.resume();
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await closed;await temp.cleanup();});
  const ping=()=>brokerCall<{pid:number;runtime:{generation:string}}>('ping',{}, {home,start:false,timeout:300}).catch(()=>undefined);
  const ready=await waitFor(async()=>{
    if(child.exitCode!==null||child.signalCode!==null)throw Error('隔离协调器提前退出：'+logs);
    return ping();
  });
  return{home,child,closed,ping,ready,logs:()=>logs};
}

test('公开入口被删除后持锁协调器自动恢复，代次不变',{skip:process.platform==='win32'},async t=>{
  const {home,ready,ping}=await fixture(t),generation=readBrokerOwner(home)!.generation;
  unlinkSync(ipcAddress(home));
  const resumed=await waitFor(ping);
  assert.equal(resumed.pid,ready.pid);assert.equal(readBrokerOwner(home)!.generation,generation);
  assert.equal(probeBrokerOwner(home).state,'held');
});

test('发布后立即丢失入口不会遗漏隔离，原持锁者仍能重建服务',{skip:process.platform==='win32'},async t=>{
  const before=`import fs from'node:fs';import{syncBuiltinESMExports}from'node:module';let first=true;const link=fs.linkSync;fs.linkSync=(source,target)=>{link(source,target);if(first&&target.endsWith('/broker.sock')){first=false;fs.unlinkSync(target);}};syncBuiltinESMExports();`;
  const {home,ready}=await fixture(t,before);
  assert.equal(readBrokerOwner(home)!.pid,ready.pid);assert.equal(readBrokerOwner(home)!.state,'serving');
});

test('原生启动尚未完成时入口丢失仍由同一持锁者恢复',{skip:process.platform==='win32'},async t=>{
  const before=`import{Broker}from${JSON.stringify(new URL('../broker/coordinator.js',import.meta.url).href)};import{unlinkSync}from'node:fs';import{ipcAddress}from${JSON.stringify(new URL('../shared/local-paths.js',import.meta.url).href)};const start=Broker.prototype.start;let first=true;Broker.prototype.start=async function(...args){if(first){first=false;unlinkSync(ipcAddress(process.env.NXBRIDGE_HOME));await new Promise(resolve=>setTimeout(resolve,1200));}return start.apply(this,args);};`;
  const {home,ready}=await fixture(t,before);
  assert.equal(readBrokerOwner(home)!.pid,ready.pid);assert.equal(readBrokerOwner(home)!.state,'serving');
});

test('就绪提交时失去写入权也先关闭 Store 和监听再退出',{skip:process.platform==='win32'},async t=>{
  const temp=temporaryDirectory(),home=temp.directory;
  const script=`import{Broker}from${JSON.stringify(new URL('../broker/coordinator.js',import.meta.url).href)};import{runService}from${JSON.stringify(new URL('../broker/service.js',import.meta.url).href)};import{renameSync}from'node:fs';const start=Broker.prototype.start;Broker.prototype.start=async function(...args){await start.apply(this,args);renameSync(process.env.NXBRIDGE_HOME+'/run/broker-owner.db',process.env.NXBRIDGE_HOME+'/run/broker-owner.db.retained');};await runService();`;
  const child=spawn(process.execPath,['--no-warnings','--input-type=module','-e',script],{windowsHide:true,env:{...process.env,NXBRIDGE_HOME:home},stdio:'pipe'}),closed=once(child,'close');
  child.stderr.resume();child.stdout.resume();
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await closed;await temp.cleanup();});
  let timer:NodeJS.Timeout|undefined;
  const result=await Promise.race([closed,new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(Error('启动失败后未关闭资源')),10000);})]).finally(()=>clearTimeout(timer));
  assert.deepEqual(result,[1,null]);await assert.rejects(brokerCall('ping',{}, {home,start:false,timeout:300}));
});

test('未知替代入口保持隔离且不丢锁，替代入口退出后自动恢复',{skip:process.platform==='win32'},async t=>{
  const {home,ready,ping}=await fixture(t),generation=readBrokerOwner(home)!.generation;
  unlinkSync(ipcAddress(home));
  const other=await listenBroker(home,async()=>new Promise(()=>{}));
  t.after(other.close);
  await waitFor(()=>readBrokerOwner(home)?.state==='degraded'?true:undefined);
  assert.equal(probeBrokerOwner(home).state,'held');assert.equal(readBrokerOwner(home)!.generation,generation);
  await other.close();
  assert.equal((await waitFor(ping)).pid,ready.pid);
});

test('已核验替代协调器经同连接排空后恢复原持锁者',{skip:process.platform==='win32'},async t=>{
  const {home,ready,ping}=await fixture(t),identity=await processIdentity(process.pid);
  unlinkSync(ipcAddress(home));let requested=false;
  const other=await listenBroker(home,async(method,params)=>{
    if(method==='ping')return{pid:identity.pid,runtime:{generation:identity.startedAt}};
    assert.equal(method,'shutdown');assert.deepEqual((params as {expectedBroker:unknown}).expectedBroker,{pid:identity.pid,generation:identity.startedAt});
    requested=true;setTimeout(()=>void other.close(),10);return{stopping:true,notes:[]};
  });
  t.after(other.close);
  await waitFor(()=>requested?true:undefined);
  assert.equal((await waitFor(async()=>{const result=await ping();return result?.pid===ready.pid?result:undefined;})).pid,ready.pid);
});

test('锁文件身份改变时关闭业务和监听，不继续使用已丢失的写入权',{skip:process.platform==='win32'},async t=>{
  const {home,closed,logs}=await fixture(t),filename=brokerOwnerFile(home);
  renameSync(filename,filename+'.retained');
  let timer:NodeJS.Timeout|undefined;
  const result=await Promise.race([closed,new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(Error('丢失写入权后仍未退出：'+logs())),10000);})]).finally(()=>clearTimeout(timer));
  assert.deepEqual(result,[1,null]);
  await assert.rejects(brokerCall('ping',{}, {home,start:false,timeout:300}));
});
