import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bootstrapBackground } from '../hosts/background-bootstrap.js';
import { recordBackgroundState } from '../hosts/background-state.js';
import { connectBroker, listenBroker } from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import {BridgeError} from '../shared/errors.js';
import { temporary } from './support/temporary.js';

for(const pendingAt of ['before','preflight'])test('协调器升级'+pendingAt+'存在时 bootstrap 不停止旧协调器',{skip:process.platform!=='win32'},async t=>{
  const home=temporary(t);await ensureHome(home);
  const stateFile=path.join(home,'setup-state.json'),pending={version:1,brokerUpgradePending:{buildId:'awaiting-update',createdAt:Date.now()}};
  const methods:string[]=[];
  const server=await listenBroker(home,async method=>{methods.push(method);assert.equal(method,'ping');return{pid:process.pid,runtime:{windowsIndependent:false}};});t.after(()=>server.close());
  if(pendingAt==='before')writeFileSync(stateFile,JSON.stringify(pending),'utf8');
  let probes=0;
  await assert.rejects(bootstrapBackground(home,{preflight:async()=>{
    probes++;writeFileSync(stateFile,JSON.stringify(pending),'utf8');
  }}),error=>{
    assert.equal((error as BridgeError).code,'broker_upgrade_pending');assert.match((error as Error).message,/普通 PowerShell.*nxbridge update/);return true;
  });
  assert.deepEqual(methods,['ping']);assert.equal(probes,pendingAt==='before'?0:1);
  assert.deepEqual(JSON.parse(readFileSync(stateFile,'utf8')),pending);
  const rpc=await connectBroker(home);
  try{assert.equal((await rpc.request<{pid:number}>('ping')).pid,process.pid);}finally{rpc.close();}
  assert.deepEqual(methods,['ping','ping'],'升级待办不能关闭仍在响应的原协调器');
});

test('Windows bootstrap 预检拒绝时不停止现有协调器、不预约、不改变持久诊断',{skip:process.platform!=='win32'},async t=>{
  const home=temporary(t);await ensureHome(home);recordBackgroundState(home,'先前环境的失败诊断');
  const state=path.join(home,'run','background-state.json'),before=readFileSync(state),methods:string[]=[];
  const server=await listenBroker(home,async method=>{methods.push(method);assert.equal(method,'ping');return{pid:process.pid,runtime:{windowsIndependent:false}};});t.after(()=>server.close());
  let probes=0;
  await assert.rejects(bootstrapBackground(home,{preflight:async()=>{probes++;throw new BridgeError('bootstrap_context_unavailable','请在普通 PowerShell 运行 nxbridge bootstrap');}}),{code:'bootstrap_context_unavailable'});
  assert.equal(probes,1);assert.deepEqual(methods,['ping']);assert.deepEqual(readFileSync(state),before);
  assert.equal(existsSync(path.join(home,'run','broker-startup.db')),false);
});

test('已独立运行的协调器直接复用，不执行启动能力探针',async t=>{
  const home=temporary(t);await ensureHome(home);let probes=0;
  const server=await listenBroker(home,async method=>{assert.equal(method,'ping');return{pid:process.pid,runtime:{windowsIndependent:true}};});t.after(()=>server.close());
  assert.match((await bootstrapBackground(home,{preflight:async()=>{probes++;}})).text,/无需重复操作/);assert.equal(probes,0);
  assert.equal(existsSync(path.join(home,'run','broker-startup.db')),false);
});

test('令牌损坏且本地监听没有归属记录时，引导不会关闭监听或换令牌',async t=>{
  const home=temporary(t),file=path.join(home,'run','token');await ensureHome(home);
  const server=await listenBroker(home,async()=>({}));
  try{
    writeFileSync(file,'','utf8');
    await assert.rejects(bootstrapBackground(home,{preflight:async()=>assert.fail('未核验旧监听器时不应启动')}),{code:'ipc_token_repair_blocked'});
    assert.equal(readFileSync(file,'utf8'),'');
    assert.equal(existsSync(path.join(home,'run','broker-startup.db')),false);
  }finally{await server.close();}
});
