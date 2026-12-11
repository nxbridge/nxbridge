import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {EventEmitter,once} from 'node:events';
import fs,{appendFileSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {RpcClient,RpcRequestOptions} from '../ipc/rpc.js';
import type {Endpoint,Peer} from '../types.js';
import type {CodexThread} from '../hosts/codex/adapter.js';
import {restartCodexRuntime,stopCodexRuntime} from '../hosts/codex/codex-restart.js';
import {codexRestartSourceId} from '../hosts/codex/codex-restart-profile.js';
import {runtimeFor,saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {processIdentity} from '../process/process.js';
import {rememberOwnedChild,releaseOwnedProcess} from '../process/owned-processes.js';
import {ownedProcessState} from '../process/process-stop.js';
import {BridgeError} from '../shared/errors.js';
import {readOnlyNodeFixture,temporaryDirectory} from './support/temporary.js';

async function stopProfileFixture(t:TestContext){
  const fixture=temporaryDirectory(),home=fixture.directory,executable=process.platform==='win32'?path.join(home,'codex.exe'):process.execPath;
  const id=randomUUID(),peerId=randomUUID(),runtimeId=randomUUID();
  if(process.platform==='win32')readOnlyNodeFixture(executable);

  const child=spawn(executable,['-e','process.title="codex";process.send("ready");setInterval(()=>{},1000)'],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']}),closed=once(child,'close');
  const ready=once(child,'message'),owner=await rememberOwnedChild(home,child,'codex-runtime',{peerId,sessionId:id,configHome:home},runtimeId);assert.ok(owner);
  t.after(async()=>{await releaseOwnedProcess(owner);await closed;await fixture.cleanup();});
  await ready;const native=await processIdentity(child.pid!),file=path.join(home,'history.jsonl');
  const peer:Peer={id:peerId,host:'codex',sessionId:id,cwd:home,name:'隔离后台',kind:'root',parentId:null,owner:'nxbridge',state:'ready',permission:'prompting',updatedAt:1};
  const endpoint:Endpoint={peerId:peer.id,address:'ws://127.0.0.1:1',mode:'app-server',epoch:runtimeId,runtimeId,pid:native.pid,procStart:native.startedAt,configHome:home,active:true,seenAt:1};
  saveManagedRuntime(home,{id:runtimeId,peerId:peer.id,sessionId:id,configHome:home,owner:managedMarker(home),kind:'owned',state:'ready',dedicated:true,endpoint:endpoint.address,pid:native.pid,procStart:native.startedAt,createdAt:1});
  const row=(type:string,payload:object)=>JSON.stringify({type,payload})+'\n',turn={id:'finished',status:'completed'};
  const settings={model:'fixture',model_provider:'fixture',reasoning_effort:null,service_tier:null,approval_policy:'never',approvals_reviewer:'user',permission_profile:{type:'disabled'},cwd:home};
  writeFileSync(file,row('session_meta',{id})+row('turn_context',settings)+row('event_msg',{type:'task_complete',turn_id:turn.id}),'utf8');
  const createRpc=(onSettingsApplied?:()=>void,children:CodexThread[]=[])=>{
    const calls:string[]=[],thread={id,path:file,status:{type:'idle'},turns:[turn]};
    const rpc=Object.assign(new EventEmitter(),{closed:false,close:()=>{},request:async(method:string,params?:{threadId?:string},options?:RpcRequestOptions)=>{
      calls.push(method);options?.beforeSend?.();
      if(method==='thread/loaded/list')return{data:[id,...children.filter(child=>child.status?.type!=='notLoaded').map(child=>child.id)]};
      if(method==='thread/list')return{data:children};
      const selected=children.find(child=>child.id===params?.threadId)??thread;
      if(method==='thread/read')return{thread:selected};
      if(method==='thread/turns/list')return{data:[...(selected.turns??[])].reverse()};
      if(method==='thread/queue/list'||method==='thread/backgroundTerminals/list')return{data:[]};
      if(method==='config/read')return{config:{features:{plugins:false}}};
      if(method==='thread/resume')return{thread,model:'fixture',reasoningEffort:null,serviceTier:null,approvalPolicy:'never',approvalsReviewer:'user',cwd:home};
      assert.equal(method,'thread/settings/update');
      appendFileSync(file,row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:settings}),'utf8');onSettingsApplied?.();
      return{};
    }}) as unknown as RpcClient;
    return{rpc,calls,thread};
  };
  return{home,peer,endpoint,native,runtimeId,createRpc};
}

test('真实停止路径用独立读取围栏核验配置，投递证明之后仍核验完整停止围栏',async t=>{
  const {home,peer,endpoint,createRpc}=await stopProfileFixture(t);
  for(const result of ['verified','unverified','new_reservation','cancelled'] as const)await t.test(result,async()=>{
    let prepared=0,proofs=0,finals=0,verified=false,reservation=false,cancelled=false;
    const boundary=new BridgeError('test_stop_boundary','已通过最终围栏；夹具在真实停止前终止'),cancel=new BridgeError('session_changed','读取期间已取消');
    const profileReadGuard=()=>{if(cancelled)throw cancel;prepared++;};
    const guard=()=>{
      if(cancelled)throw cancel;
      finals++;if(!verified||reservation)throw new BridgeError('delivery_unsettled','尚无当前投递或预约的核验证据');
      throw boundary;
    };
    const {rpc,calls}=createRpc(()=>{if(result==='cancelled')cancelled=true;});
    await assert.rejects(stopCodexRuntime({peer,endpoint,home,connect:async()=>rpc,borrowLostSocket:async()=>rpc,guard,profileReadGuard,
      verifyDelivery:async()=>{proofs++;assert.equal(calls.filter(method=>method==='thread/resume').length,1);assert.equal(calls.filter(method=>method==='thread/settings/update').length,1);verified=result!=='unverified';reservation=result==='new_reservation';},
      onStopSubmitted:()=>assert.fail('夹具不能提交真实停止'),
    }),{code:result==='cancelled'?'session_changed':result==='verified'?'test_stop_boundary':'delivery_unsettled'});
    assert.ok(prepared>0);assert.equal(proofs,result==='cancelled'?0:1);assert.equal(finals,result==='cancelled'?0:1);
  });
});

test('自动刷新准备只暂缓未知投递，子线程持久证明后仍严格核对最终停止围栏',async t=>{
  const {home,peer,endpoint,createRpc}=await stopProfileFixture(t);
  const child:CodexThread={id:'delivery-child',cwd:home,parentThreadId:peer.sessionId!,status:{type:'idle'},path:path.join(home,'child.jsonl'),turns:[{id:'child-final',status:'completed'}]};
  writeFileSync(child.path!,JSON.stringify({type:'session_meta',payload:{id:child.id}})+'\n'+JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'child-final'}})+'\n','utf8');
  for(const result of ['verified','unverified','late-sending'] as const)await t.test(result,async()=>{
    let committed=0,prepared=0,finals=0,proofs=0,verified=false,sending=false;
    const guard=(stage?:'prepare')=>{
      if(stage==='prepare')prepared++;else finals++;
      if(sending||stage!=='prepare'&&!verified)throw new BridgeError('delivery_unsettled','尚无当前投递的最终证明');
      if(stage!=='prepare')throw new BridgeError('test_stop_boundary','已完成最终围栏，夹具不提交停止');
    };
    const {rpc,calls}=createRpc(undefined,[child]);
    await assert.rejects(stopCodexRuntime({peer,endpoint,home,connect:async()=>rpc,borrowLostSocket:async()=>rpc,guard,
      beforeCommit:async()=>{committed++;},deliveryChildren:[child.id],
      childControl:(connection,method,id,beforeSend,timeout)=>connection.request(method,{threadId:id,limit:1},{beforeSend,timeout}),
      verifyDelivery:async(thread,children)=>{
        proofs++;assert.equal(thread.id,peer.sessionId);assert.deepEqual(children,[child]);
        verified=result==='verified';sending=result==='late-sending';
      },
      onStopSubmitted:()=>assert.fail('夹具不能提交真实停止'),
    }),{code:result==='verified'?'test_stop_boundary':'delivery_unsettled'});
    assert.equal(committed,1);assert.ok(prepared>0);assert.equal(proofs,1);assert.equal(finals,1);
    assert.equal(calls.filter(method=>method==='thread/resume').length,1,'只沿用根线程原有的配置快照，不恢复子线程');
  });
});

test('尾部缺口补证只能用新鲜的原生终态，最终围栏再次核对同一轮次及状态',async t=>{
  const {home,peer,endpoint,createRpc}=await stopProfileFixture(t);
  for(const scenario of ['confirmed','wrong-status','unloaded','late-turn','late-status'] as const)await t.test(scenario,async()=>{
    const {rpc,calls,thread}=createRpc();
    const boundary=new BridgeError('test_stop_boundary','已通过最后的原生核验，夹具不提交停止');
    let confirmed=false,claim=0;
    await assert.rejects(stopCodexRuntime({peer,endpoint,home,connect:async()=>rpc,borrowLostSocket:async()=>rpc,guard:()=>{},
      verifyDelivery:async(current,_children,confirm)=>{
        const before=calls.length,terminal={turnId:current.turns!.at(-1).id,status:'completed'} as const;
        if(scenario==='wrong-status')thread.turns=[{id:terminal.turnId,status:'interrupted'}];
        if(scenario==='unloaded')thread.status={type:'notLoaded'};
        await confirm!(current.id,terminal);
        assert.deepEqual(calls.slice(before),['thread/read','thread/turns/list']);
        confirmed=true;
      },
      beforeStop:()=>{
        if(scenario==='late-turn')thread.turns=[{id:'another-turn',status:'completed'}];
        if(scenario==='late-status')thread.turns=[{id:'finished',status:'interrupted'}];
      },
      claimStop:()=>{
        claim++;
        assert.equal(calls.at(-1),'thread/turns/list');
        throw boundary;
      },
      onStopSubmitted:()=>assert.fail('夹具不能提交真实停止'),
    }),{code:scenario==='confirmed'?'test_stop_boundary':'history_read_unverified'});
    assert.equal(confirmed,!['wrong-status','unloaded'].includes(scenario));
    assert.equal(claim,scenario==='confirmed'?1:0);
  });
});

test('尾部补证从原生读取到发信号持续核对同一线程订阅',async t=>{
  const {home,peer,endpoint,native,createRpc}=await stopProfileFixture(t);
  for(const scenario of ['first-read','final-read','signal-edge','foreign'] as const)await t.test(scenario,async t=>{
    const {rpc}=createRpc(),request=rpc.request.bind(rpc);
    const boundary=new BridgeError('test_stop_boundary','已到发送信号边界，夹具不提交真实停止');
    let firstRead=false,finalRead=false,finalSummaries=0,edgeScheduled=false,claimed=0,revoked=false;
    const revoke=()=>{
      revoked=true;
      rpc.emit('notification',{method:'thread/status/changed',
        params:{threadId:scenario==='foreign'?'another-thread':peer.sessionId,status:{type:'notLoaded'}}});
    };
    t.mock.method(rpc,'request',async(method:string,params:unknown,options?:RpcRequestOptions)=>{

      const value=await request(method,params,options);
      if(method==='thread/turns/list'){
        if(finalRead)finalSummaries++;
        if(scenario==='first-read'&&firstRead||scenario==='final-read'&&finalSummaries===2)revoke();
      }
      return value;
    });
    await assert.rejects(stopCodexRuntime({peer,endpoint,home,connect:async()=>rpc,borrowLostSocket:async()=>rpc,
      guard:()=>{
        if((scenario==='signal-edge'||scenario==='foreign')&&finalSummaries===2&&!edgeScheduled){
          edgeScheduled=true;queueMicrotask(revoke);
        }
      },
      verifyDelivery:async(thread,_children,confirm)=>{
        firstRead=true;
        await confirm!(thread.id,{turnId:'finished',status:'completed'});
        firstRead=false;
      },
      beforeStop:()=>{finalRead=true;},
      claimStop:()=>{claimed++;assert.equal(revoked,true);throw boundary;},
      onStopSubmitted:()=>assert.fail('夹具不能提交真实停止'),
    }),{code:scenario==='foreign'?'test_stop_boundary':'history_read_unverified'});
    assert.equal(revoked,true);
    assert.equal(claimed,scenario==='foreign'?1:0);
    assert.equal(rpc.listenerCount('notification'),0);
    assert.equal(await ownedProcessState(native),'alive');
  });
});

test('停止提交后收到原生轮次中断，清理旧进程后报告未完整恢复',async t=>{
  const {home,peer,endpoint,native,runtimeId,createRpc}=await stopProfileFixture(t),{rpc}=createRpc();
  let stopped=0;
  await assert.rejects(restartCodexRuntime({peer,endpoint,home,connect:async()=>rpc,borrowLostSocket:async()=>rpc,guard:()=>{},
    verifyDelivery:async(thread,_children,confirm)=>{await confirm!(thread.id,{turnId:'finished',status:'completed'});},
    onStopSubmitted:()=>queueMicrotask(()=>rpc.emit('notification',{method:'turn/completed',
      params:{threadId:peer.sessionId,turn:{id:'intervening-turn',status:'interrupted'}}})),
    onStopped:()=>{stopped++;},
    start:async()=>assert.fail('已观察到中断，不能当作正常重启启动替代进程'),
    restore:async()=>assert.fail('已观察到中断，不能提交正常恢复回执'),
  }),{code:'restart_incomplete',message:/停止期间收到原生轮次中断事件.*未知投递/});
  assert.equal(stopped,1);
  assert.equal(await ownedProcessState(native),'dead');
  assert.equal(runtimeFor(home,{id:runtimeId}),undefined);
  assert.equal(codexRestartSourceId(home,peer.id,peer.sessionId!),runtimeId,'停止前的恢复凭据继续保留');
  assert.equal(rpc.listenerCount('notification'),0);
});

for(const outcome of ['claim_refused','write_failed','stopped'] as const)test('停止额度、快照及原进程按同一提交顺序结算：'+outcome,async t=>{
  const {home,peer,endpoint,native,runtimeId,createRpc}=await stopProfileFixture(t),{rpc}=createRpc();
  const trace:string[]=[],refusal=new BridgeError('recovery_limit','停止额度已被占用'),writeFailure=Object.assign(Error('快照发布失败'),{code:'EIO'});
  const rename=fs.renameSync;let claims=0,notifications=0;
  t.mock.method(fs,'renameSync',((source:fs.PathLike,target:fs.PathLike)=>{
    if(/^codex-restart-[a-f0-9]{64}\.json$/.test(path.basename(String(target)))){
      assert.deepEqual(trace,['claim']);
      if(outcome==='write_failed')throw writeFailure;
      trace.push('preserve');
    }
    return rename(source,target);
  }) as typeof rename);syncBuiltinESMExports();
  try{
    const work=stopCodexRuntime({peer,endpoint,home,connect:async()=>rpc,borrowLostSocket:async()=>rpc,guard:()=>{},profileReadGuard:()=>{},
      claimStop:()=>{claims++;trace.push('claim');assert.equal(codexRestartSourceId(home,peer.id,peer.sessionId!),undefined);if(outcome==='claim_refused')throw refusal;},
      onStopSubmitted:()=>{notifications++;trace.push('notification');},
      onStopped:()=>{trace.push('stop');assert.equal(codexRestartSourceId(home,peer.id,peer.sessionId!),runtimeId);},
    });
    if(outcome==='stopped'){
      assert.equal((await work).oldPid,native.pid);assert.deepEqual(trace,['claim','preserve','notification','stop']);
      assert.equal(await ownedProcessState(native),'dead');
    }else{
      await assert.rejects(work,error=>error===(outcome==='claim_refused'?refusal:writeFailure));
      assert.deepEqual(trace,['claim']);assert.equal(codexRestartSourceId(home,peer.id,peer.sessionId!),undefined);
      assert.equal(await ownedProcessState(native),'alive');
    }
    assert.equal(claims,1);assert.equal(notifications,outcome==='stopped'?1:0);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});
