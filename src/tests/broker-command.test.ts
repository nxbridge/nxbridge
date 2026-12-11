import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdirSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {CLI_PATH,PACKAGE_ROOT} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import {brokerCall} from '../ipc/ipc.js';
import {installShim,planShim} from '../install/installation.js';
import {pointerDetails,stageRuntime} from '../install/runtime-install.js';
import {rememberOwnedChild} from '../process/owned-processes.js';
import {temporary,temporaryDirectory} from './support/temporary.js';

const execute=promisify(execFile);
test('协调器状态和修复预览输出单个 JSON，不创建安装目录',async t=>{
  const home=path.join(temporary(t),'uninstalled'),options={env:{...process.env,NXBRIDGE_HOME:home},windowsHide:true,timeout:10000};
  const run=async(args:string[])=>JSON.parse((await execute(process.execPath,[CLI_PATH,...args],options)).stdout);
  assert.equal((await run(['broker','status'])).state,'offline');
  assert.deepEqual(await run(['broker','stop']),{stopped:false,state:'offline'});
  const result=await run(['repair']);
  assert.equal(result.preview,true);
  assert.deepEqual(result.legacy,{verified:[],unverified:[]});
  assert.equal(result.verdict?.ok,true);
  assert.equal(result.verdict?.action_needed,false);
  assert.match(result.verdict?.summary_zh??'',/无需修复/);
  const explicitJson=await run(['repair','--json']);
  assert.equal(explicitJson.preview,true);
  assert.equal(explicitJson.verdict?.ok,true);
  await assert.rejects(execute(process.execPath,[CLI_PATH,'repair','--apply','--apply'],options),/用法为 nxbridge repair/);
  assert.equal(existsSync(home),false);
});

test('显式修复在原协调器停滞时只回收持锁代次并启动后继',{skip:process.platform==='win32'},async t=>{
  const tmp=temporaryDirectory(),home=tmp.directory;
  let child:ReturnType<typeof spawn>|undefined,closed:ReturnType<typeof once>|undefined;
  t.after(async()=>{
    if(child?.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    await closed;
    await tmp.cleanup();
  });
  const candidate=await stageRuntime(home,path.join(PACKAGE_ROOT,'publish'));
  const env={...process.env,NXBRIDGE_HOME:home},bin=path.join(home,'cli-bin');
  mkdirSync(bin);
  installShim(planShim(home,{directories:[bin],pathValue:bin,entry:candidate.entry,runtime:pointerDetails(home,candidate)}));
  child=spawn(process.execPath,[candidate.entry,'service'],{env,stdio:['ignore','ignore','pipe']});
  closed=once(child,'close');let stderr='';
  child.stderr?.on('data',part=>{stderr+=String(part);});
  await once(child,'spawn');
  assert.ok(await rememberOwnedChild(home,child,'host-control'));
  const deadline=performance.now()+10000;
  for(;;)try{
    const ping=await brokerCall('ping',{}, {home,start:false,timeout:500});
    assert.equal(ping.pid,child.pid);break;
  }catch(error){
    if(performance.now()>deadline||child.exitCode!==null)throw new Error('隔离协调器未就绪 '+String(error)+' '+stderr);
    await delay(50);
  }
  child.kill('SIGSTOP');
  const {stdout}=await execute(process.execPath,[candidate.entry,'repair','--apply'],{env,timeout:20000});
  const repaired=JSON.parse(stdout);
  assert.equal(repaired.repaired,true,stdout);
  assert.equal(repaired.stopped.owner.pid,child.pid);
  assert.equal(repaired.broker.state,'serving');
  assert.notEqual(repaired.broker.serving.pid,child.pid);
  assert.equal((await closed)[1],'SIGKILL');
});
