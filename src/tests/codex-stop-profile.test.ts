import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {appendFileSync,copyFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {RpcClient,RpcRequestOptions} from '../ipc/rpc.js';
import type {Endpoint,Peer} from '../types.js';
import {stopCodexRuntime} from '../hosts/codex/codex-restart.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {processIdentity} from '../process/process.js';
import {rememberOwnedChild,releaseOwnedProcess} from '../process/owned-processes.js';
import {BridgeError} from '../shared/errors.js';
import {temporaryDirectory} from './support/temporary.js';

test('真实停止路径用独立读取围栏核验配置，投递证明之后仍核验完整停止围栏',async t=>{
  const fixture=temporaryDirectory(),home=fixture.directory,executable=process.platform==='win32'?path.join(home,'codex.exe'):process.execPath;
  if(process.platform==='win32')copyFileSync(process.execPath,executable);

  const child=spawn(executable,['-e','process.title="codex";process.send("ready");setInterval(()=>{},1000)'],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']}),closed=once(child,'close');
  const ready=once(child,'message'),owner=await rememberOwnedChild(home,child,'host-control');assert.ok(owner);
  t.after(async()=>{await releaseOwnedProcess(owner);await closed;await fixture.cleanup();});
  await ready;const native=await processIdentity(child.pid!),id=randomUUID(),runtimeId=randomUUID(),file=path.join(home,'history.jsonl');
  const peer:Peer={id:randomUUID(),host:'codex',sessionId:id,cwd:home,name:'隔离后台',kind:'root',parentId:null,owner:'nxbridge',state:'ready',permission:'prompting',updatedAt:1};
  const endpoint:Endpoint={peerId:peer.id,address:'ws://127.0.0.1:1',mode:'app-server',epoch:runtimeId,runtimeId,pid:native.pid,procStart:native.startedAt,configHome:home,active:true,seenAt:1};
  saveManagedRuntime(home,{id:runtimeId,peerId:peer.id,sessionId:id,configHome:home,owner:managedMarker(home),kind:'owned',state:'ready',dedicated:true,endpoint:endpoint.address,pid:native.pid,procStart:native.startedAt,createdAt:1});
  const row=(type:string,payload:object)=>JSON.stringify({type,payload})+'\n',turn={id:'finished',status:'completed'};
  const settings={model:'fixture',model_provider:'fixture',reasoning_effort:null,service_tier:null,approval_policy:'never',approvals_reviewer:'user',permission_profile:{type:'disabled'},cwd:home};
  writeFileSync(file,row('session_meta',{id})+row('turn_context',settings)+row('event_msg',{type:'task_complete',turn_id:turn.id}),'utf8');
  for(const result of ['verified','unverified','new_reservation','cancelled'] as const)await t.test(result,async()=>{
    let prepared=0,proofs=0,finals=0,resumes=0,settingsWrites=0,verified=false,reservation=false,cancelled=false;
    const boundary=new BridgeError('test_stop_boundary','已通过最终围栏；夹具在真实停止前终止'),cancel=new BridgeError('session_changed','读取期间已取消');
    const profileReadGuard=()=>{if(cancelled)throw cancel;prepared++;};
    const guard=()=>{
      if(cancelled)throw cancel;
      finals++;if(!verified||reservation)throw new BridgeError('delivery_unsettled','尚无当前投递或预约的核验证据');
      throw boundary;
    };
    const thread={id,path:file,status:{type:'idle'},turns:[turn]};
    const rpc={closed:false,close:()=>{},request:async(method:string,_params?:unknown,options?:RpcRequestOptions)=>{
      options?.beforeSend?.();
      if(method==='thread/loaded/list')return{data:[id]};
      if(method==='thread/read')return{thread};
      if(method==='thread/turns/list')return{data:[turn]};
      if(method==='thread/queue/list'||method==='thread/backgroundTerminals/list')return{data:[]};
      if(method==='thread/resume'){resumes++;return{thread,model:'fixture',reasoningEffort:null,serviceTier:null,approvalPolicy:'never',approvalsReviewer:'user',cwd:home};}
      assert.equal(method,'thread/settings/update');settingsWrites++;
      appendFileSync(file,row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:settings}),'utf8');
      if(result==='cancelled')cancelled=true;
      return{};
    }} as unknown as RpcClient;
    await assert.rejects(stopCodexRuntime({peer,endpoint,home,connect:async()=>rpc,borrowLostSocket:async()=>rpc,guard,profileReadGuard,
      verifyDelivery:async()=>{proofs++;assert.equal(resumes,1);assert.equal(settingsWrites,1);verified=result!=='unverified';reservation=result==='new_reservation';},
      onStopSubmitted:()=>assert.fail('夹具不能提交真实停止'),
    }),{code:result==='cancelled'?'session_changed':result==='verified'?'test_stop_boundary':'delivery_unsettled'});
    assert.ok(prepared>0);assert.equal(proofs,result==='cancelled'?0:1);assert.equal(finals,result==='cancelled'?0:1);
  });
});
