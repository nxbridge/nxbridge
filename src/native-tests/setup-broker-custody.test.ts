import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,readdirSync,readlinkSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {managedMarker} from '../install/installation.js';
import {IPC_AUTH_MANIFEST_ENTRY,pointerDetails,stageRuntime,verifyPublish} from '../install/runtime-install.js';
import {updateBroker} from '../install/setup-broker.js';
import {ensureHome} from '../ipc/home.js';
import {brokerCall} from '../ipc/ipc.js';
import {probeProcesses} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {ownedSocketDirectory} from '../shared/local-paths.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import {multiRuntimeFixture} from './multi-runtime-fixture.js';

test('发布协调器通过真实独立启动传送凭据，封存进程和私有地址及时退出',{timeout:120000},async t=>{
  const temp=temporaryDirectory(),home=temp.directory;
  t.after(async()=>{try{await brokerCall('shutdown',{reason:'test_cleanup'},{home,start:false});}catch{}await temp.cleanup();});
  await ensureHome(home);
  const candidate=await stageRuntime(home,path.join(PACKAGE_ROOT,'publish'));
  mkdirSync(path.join(home,'bin'),{recursive:true});
  atomicJson(path.join(home,'bin','runtime.json'),{owner:managedMarker(home),home,node:process.execPath,entry:candidate.entry,...pointerDetails(home,candidate)});
  const before=await brokerCall('ping',{}, {home});
  if(process.platform==='linux')assert.equal(readlinkSync('/proc/'+before.pid+'/cwd'),realpathSync(home));
  if(process.platform==='win32')assert.equal(before.runtime.windowsIndependent,true);
  assert.equal(before.runtime.buildId,candidate.buildId);
  const began=performance.now(),outcome=await updateBroker(home,candidate.manifest,brokerCall);
  assert.equal(outcome.restarted,true,JSON.stringify({...outcome,error:String(outcome.error)}));
  assert.deepEqual(outcome.handoff,{supported:true,used:true,transferred:0,held:0});
  assert.notEqual(outcome.servingGeneration?.pid,before.pid);

  if(process.platform==='linux')assert.equal(readlinkSync('/proc/'+outcome.servingGeneration!.pid+'/cwd'),realpathSync(home));
  const elapsedMs=Math.round(performance.now()-began);
  assert.ok(elapsedMs<45000,'启动与认领必须落在一次固定交接窗口内。');
  t.diagnostic(JSON.stringify({platform:process.platform,elapsedMs,independent:outcome.windowsIndependent,oldPid:before.pid,newPid:outcome.servingGeneration?.pid}));
  if(process.platform==='win32')assert.equal(outcome.windowsIndependent,true);
  const deadline=performance.now()+6500;
  for(;;){
    const [state]=await probeProcesses([{pid:before.pid,procStart:before.runtime.generation}]);
    if(state==='dead')break;
    if(performance.now()>=deadline)assert.fail('封存进程仍然存活。');await delay(100);
  }
  const sockets=ownedSocketDirectory(home);
  if(process.platform!=='win32'&&existsSync(sockets))assert.deepEqual(readdirSync(sockets).filter(name=>/^h-[a-f0-9]+\.sock$/.test(name)),[]);
  const launch=readFileSync(path.join(home,'run','launch-broker.json'),'utf8');
  assert.doesNotMatch(launch,/"ticket"|"startupToken"/);
});

const predecessor=process.env.NXBRIDGE_TEST_PREVIOUS_PUBLISH;
test('首条认证连接自动接班，真实旧版的后台 Codex 原生轮次与代次继续运行',{skip:!predecessor,timeout:170000},async t=>{
  const source=path.join(PACKAGE_ROOT,'publish');
  const beforeManifest=verifyPublish(predecessor!);
  assert.equal(beforeManifest.files[IPC_AUTH_MANIFEST_ENTRY],undefined,'前序必须是真实旧协议版本');
  assert.ok(verifyPublish(source).files[IPC_AUTH_MANIFEST_ENTRY],'验收需要包含认证功能的新版发布目录');
  const fixture=await multiRuntimeFixture(t,true,1,predecessor);
  const before=await fixture.call('ping');
  assert.equal(before.runtime.buildId,beforeManifest.buildId);
  await fixture.busy(0,'-跨协议接班');
  const heldRequests=fixture.requests.length,candidate=await stageRuntime(fixture.home,source);
  atomicJson(path.join(fixture.home,'bin','runtime.json'),{owner:managedMarker(fixture.home),home:fixture.home,node:process.execPath,entry:candidate.entry,...pointerDetails(fixture.home,candidate)});
  const concurrent=await Promise.all(Array.from({length:4},()=>brokerCall('ping',{}, {home:fixture.home,deadline:performance.now()+90000})));
  const after=concurrent[0]!;
  assert.notEqual(after.pid,before.pid);assert.equal(after.runtime.buildId,candidate.buildId);
  assert.deepEqual([...new Set(concurrent.map(value=>value.pid))],[after.pid],'并发客户端必须复用同一个接班协调器');
  let completed:any;
  await fixture.wait(async()=>{
    completed=await fixture.call('ping');
    return !completed.handoff?.pending&&completed.handoff?.transferred===1;
  },'旧版保存的活动路由没有完成认领',30000);
  assert.equal(completed.pid,after.pid);
  assert.equal((await fixture.status()).endpoints.find((row:any)=>row.peerId===fixture.targets[0].id&&row.active)?.procStart,fixture.endpoints[0].procStart);
  assert.equal(fixture.requests.length,heldRequests,'原生轮次未重复提交');
  fixture.release(0);
  await fixture.wait(async()=> (await fixture.readNativeThreads())[0]?.turns.at(-1)?.status==='completed','先前的真实原生轮次未能结束',15000);
  assert.deepEqual(fixture.errors,[]);
  t.diagnostic(JSON.stringify({from:beforeManifest.buildId,to:candidate.buildId,oldCoordinator:before.pid,newCoordinator:after.pid,existingTurnPreserved:true,realModelCalls:0}));
});
