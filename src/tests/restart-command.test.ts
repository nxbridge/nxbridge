import test from 'node:test';
import assert from 'node:assert/strict';
import {restartCodexClient as restartCommand,readCodexRestartResult as restartResultCommand} from '../hosts/codex/codex-restart-client.js';
import { listenBroker, localRpcServer } from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import {ipcToken} from '../ipc/token.js';
import {ipcAddress} from '../shared/local-paths.js';
import { processIdentity } from '../process/process.js';
import { temporary } from './support/temporary.js';
import {BridgeError} from '../shared/errors.js';

for(const outcome of ['completed','failed','timeout'] as const)test(`单组重启回复断连后等待持久${outcome==='completed'?'完成':outcome==='failed'?'失败':'超时'}结果，不重复执行或重建协调器`,async t=>{
  const home=temporary(t);await ensureHome(home);let restartCalls=0,resultCalls=0,submittedId:string|undefined;
  const server=localRpcServer(ipcToken(home),async(method,params:any,socket)=>{
    if(method==='ping')return{pid:process.pid,origin:[]};
    if(method==='codex.restart.target')return{owner:'nxbridge',session_id:'chosen',broker:{pid:process.pid,generation:'broker-generation',windowsIndependent:true}};
    if(method==='codex.restart'){
      assert.equal(params.session_id,'chosen');assert.equal(params.broker_pid,process.pid);assert.equal(params.broker_generation,'broker-generation');
      restartCalls++;submittedId=params.request_id;
      socket.destroy();return;
    }
    assert.equal(method,'codex.restart.result');
    assert.ok(submittedId);assert.equal(params.request_id,submittedId);

    if(++resultCalls===1)return{request_id:submittedId,state:'pending'};
    if(outcome!=='completed')throw Object.assign(new BridgeError(outcome==='timeout'?'timeout':'restart_incomplete','原 ID 未完整恢复'),{operation:'codex.restart'});
    return{text:'确认已完成的重启'};
  });
  await server.listen(ipcAddress(home));t.after(server.close);
  let requestId:string|undefined;
  const work=restartCommand({},home,id=>{requestId=id;});
  if(outcome==='completed'){const {text}=await work;assert.match(text,/^确认已完成的重启/);assert.ok(requestId&&text.includes(requestId));}
  else await assert.rejects(work,{code:outcome==='timeout'?'timeout':'restart_incomplete',uncertain:false});
  assert.equal(restartCalls,1);assert.equal(resultCalls,2);
});

test('独立协调器保留原身份，仅重启选中会话，不影响其他配对',async t=>{
  const home=temporary(t);await ensureHome(home);let restarts=0;
  const server=await listenBroker(home,async(method,params:any)=>{
    if(method==='ping')return{pid:process.pid};
    if(method==='codex.restart.target'){assert.equal(params.session_id,'project-a');return{owner:'nxbridge',session_id:'project-a',runtime:{pid:2147483647,procStart:'gone'},broker:{pid:process.pid,generation:'kept',windowsIndependent:true}};}
    assert.equal(method,'codex.restart');assert.equal(params.session_id,'project-a');assert.equal(params.broker_pid,process.pid);assert.equal(params.broker_generation,'kept');restarts++;return{text:'原会话已恢复'};
  });t.after(()=>server.close());
  assert.match((await restartCommand({session_id:'project-a'},home)).text,/^原会话已恢复/);assert.equal(restarts,1);
});

test('重启调用属于目标宿主时先拒绝，不停止自身或其他会话',async t=>{
  const home=temporary(t);await ensureHome(home);const generation=(await processIdentity(process.pid)).startedAt;
  const server=await listenBroker(home,async method=>{if(method==='ping')return{pid:process.pid};assert.equal(method,'codex.restart.target');return{owner:'nxbridge',runtime:{pid:process.pid,procStart:generation},broker:{windowsIndependent:true}};});t.after(()=>server.close());
  await assert.rejects(restartCommand({},home),{code:'self_restart'});
});

test('Windows 旧协调器缺少独立性证据时只提示引导，不隐式重建或重启',{skip:process.platform!=='win32'},async t=>{
  const home=temporary(t);await ensureHome(home);
  const server=await listenBroker(home,async method=>{if(method==='ping')return{pid:process.pid};assert.equal(method,'codex.restart.target');return{owner:'nxbridge',broker:{pid:process.pid,windowsIndependent:false}};});t.after(()=>server.close());
  await assert.rejects(restartCommand({},home),{code:'bootstrap_required'});
});

test('用户窗口只返回原生恢复步骤，不进入后台引导或停止路径',async t=>{
  const home=temporary(t);await ensureHome(home);
  const server=await listenBroker(home,async method=>{if(method==='ping')return{pid:process.pid};assert.equal(method,'codex.restart.target');return{owner:'user',text:'请在对应原生窗口恢复'};});t.after(()=>server.close());
  assert.equal((await restartCommand({},home)).text,'请在对应原生窗口恢复');
});

test('预检后协调器连接失败属于写入前拒绝，不保留结果不明的停止请求',async t=>{
  const home=temporary(t);await ensureHome(home);let restarts=0,requestId='',closing:Promise<void>|undefined;
  const server=await listenBroker(home,async method=>{
    if(method==='ping')return{pid:process.pid};
    if(method==='codex.restart.target')return{owner:'nxbridge',session_id:'pre-wire',broker:{pid:process.pid,generation:'before-close',windowsIndependent:true}};
    restarts++;throw Error('不得收到变更请求');
  });t.after(()=>closing??server.close());
  await assert.rejects(restartCommand({},home,id=>{requestId=id;closing=server.close();}),error=>(error as any).restartPhase==='before_stop');
  await closing;assert.ok(requestId);assert.equal(restarts,0);
});

test('自动刷新从预检到变更请求保留 hooks 意图、原代次与暂停语义',async t=>{
  const home=temporary(t);await ensureHome(home);
  const runtime={mode:'app-server' as const,address:'unix://old',epoch:'old-epoch',pid:2147483647,procStart:'old-generation',runtimeId:'old-runtime'};
  const server=await listenBroker(home,async(method,params:any)=>{
    if(method==='ping')return{pid:process.pid};
    assert.equal(params.hooks_refresh,true);assert.deepEqual(params.expected_runtime,runtime);assert.equal(params.preserve_pause,true);
    if(method==='codex.restart.target')return{owner:'nxbridge',peer_id:'chosen',session_id:'same',broker:{pid:process.pid,generation:'same-broker',windowsIndependent:true}};
    assert.equal(method,'codex.restart');return{restarted:true,text:'原会话刷新完成'};
  });t.after(()=>server.close());
  assert.equal((await restartCommand({peer_id:'chosen',hooks_refresh:true,preserve_pause:true,expected_runtime:runtime},home)).restarted,true);
});

test('原生工作进程的代次凭证随停止前拒绝返回，不靠解析提示正文',async t=>{
  const home=temporary(t);await ensureHome(home);const blocker={pid:2147483647,procStart:'exact-child-generation'};
  const server=await listenBroker(home,async method=>{
    if(method==='ping')return{pid:process.pid};
    if(method==='codex.restart.target')return{owner:'nxbridge',session_id:'same',broker:{pid:process.pid,generation:'same-broker',windowsIndependent:true}};
    assert.equal(method,'codex.restart');throw Object.assign(new BridgeError('runtime_workload_active','需要等待实际工作进程'),{restartPhase:'before_stop',restartBlocker:blocker,restartMaintenanceResumeSubmitted:true});
  });t.after(()=>server.close());
  await assert.rejects(restartCommand({},home),error=>{assert.equal((error as any).restartPhase,'before_stop');assert.deepEqual((error as any).restartBlocker,blocker);assert.equal((error as any).restartMaintenanceResumeSubmitted,true);return true;});
});

for(const membership of ['captured','replacement',undefined])test('自动刷新目标预检保留最初的房间成员归属：'+membership,async t=>{
  const home=temporary(t);await ensureHome(home);let mutations=0;
  const server=await listenBroker(home,async(method,params:any)=>{
    if(method==='ping')return{pid:process.pid};
    if(method==='codex.restart.target'){
      assert.equal(params.pair_id,'original-room');assert.equal(params.expected_membership_id,'captured');
      return{owner:'nxbridge',peer_id:'chosen',pair_id:'original-room',membership_id:membership,session_id:'same',
        broker:{pid:process.pid,generation:'same-broker',windowsIndependent:true}};
    }
    assert.equal(method,'codex.restart');assert.equal(params.pair_id,'original-room');
    assert.equal(params.expected_membership_id,'captured');mutations++;return{restarted:true,text:'原会话刷新完成'};
  });t.after(()=>server.close());
  const operation=restartCommand({peer_id:'chosen',pair_id:'original-room',expected_membership_id:'captured'},home);
  if(membership==='captured'){assert.equal((await operation).restarted,true);assert.equal(mutations,1);}
  else{await assert.rejects(operation,{code:'session_changed',restartPhase:'before_stop'});assert.equal(mutations,0);}
});

test('搭档命令从预检到停止保留原生调用方及配对围栏，拒绝原因指明等待或停止',async t=>{
  const home=temporary(t);await ensureHome(home);const native={host:'claude' as const,pid:101,procStart:'caller'};let failure='';
  const server=await listenBroker(home,async(method,params:any)=>{
    if(method==='ping')return{pid:process.pid};
    assert.equal(params.partner,true);assert.deepEqual(params.native,native);
    if(method==='codex.restart.target')return{owner:'nxbridge',peer_id:'chosen',session_id:'same',pair_id:'pair',broker:{pid:process.pid,generation:'kept',windowsIndependent:true}};
    assert.equal(method,'codex.restart');assert.equal(params.peer_id,'chosen');assert.equal(params.pair_id,'pair');assert.equal(params.session_id,'same');
    if(failure)throw new BridgeError(failure,'拒绝原因');return{text:'原会话恢复'};
  });t.after(()=>server.close());
  assert.match((await restartCommand({native,partner:true},home)).text,/^原会话恢复/);
  for(const code of ['session_busy','subagent_active','history_read_unverified','restart_profile_pending_tail','shared_runtime','profile_unavailable','restart_profile_unverified']){failure=code;await assert.rejects(restartCommand({native,partner:true},home),(error:any)=>{assert.equal(error.code,code);assert.match(error.message,['shared_runtime','profile_unavailable','restart_profile_unverified'].includes(code)?/停止自动重试.*告知用户/:/空闲后再尝试一次.*不要轮询/);return true;});}
});

test('显式按请求 ID 查询仅访问只读结果，区分执行中、确定完成与断档',async t=>{
  const home=temporary(t);await ensureHome(home);let state:'pending'|'done'|'unknown'='pending';
  const server=await listenBroker(home,async(method,params)=>{
    assert.equal(method,'codex.restart.result');assert.deepEqual(params,{request_id:'request-id'});
    if(state==='pending')return{request_id:'request-id',state};
    if(state==='unknown')throw new BridgeError('restart_result_unknown','曾登记、已无在途结果');
    return{text:'原会话已经恢复'};
  });t.after(()=>server.close());
  assert.match((await restartResultCommand('request-id',home)).text,/request-id/);
  state='done';assert.match((await restartResultCommand('request-id',home)).text,/^原会话已经恢复/);
  state='unknown';await assert.rejects(restartResultCommand('request-id',home),{code:'restart_result_unknown',uncertain:true});
});
