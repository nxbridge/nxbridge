import test from 'node:test';
import assert from 'node:assert/strict';
import { BrokerSession, brokerCall, connectBroker, listenBroker } from '../ipc/ipc.js';
import { RpcClient } from '../ipc/rpc.js';
import { registerMcpIdentity } from '../integration/mcp/server.js';
import {ensureHome} from '../ipc/home.js';
import { temporary } from './support/temporary.js';
import {delay} from '../shared/time.js';
import {BridgeError} from '../shared/errors.js';

test('维护冷恢复凭证只跨重启 RPC 传递，普通原生错误不能伪造它',async()=>{
  const rpc=new RpcClient(message=>queueMicrotask(()=>rpc.receive({id:message.id,error:{code:'fixture',message:'隔离错误',data:{restartMaintenanceResumeSubmitted:true}}})),()=>{});
  try{for(const method of ['codex.restart','codex.restart.result','thread/read'])await assert.rejects(rpc.request(method),error=>{
    assert.equal((error as any).restartMaintenanceResumeSubmitted,method.startsWith('codex.restart')?true:undefined);return true;
  });}finally{rpc.close();}
});

test('本地重启错误传递维护凭证，普通请求和空异常仍返回有效错误',async t=>{
  const home=temporary(t);await ensureHome(home);
  const server=await listenBroker(home,async method=>{
    if(method==='throws-null')throw null;
    throw Object.assign(new BridgeError('fixture','隔离错误'),{restartMaintenanceResumeSubmitted:true});
  });t.after(server.close);
  for(const method of ['codex.restart','codex.restart.result','ordinary'])await assert.rejects(brokerCall(method,{}, {home,start:false}),error=>{
    assert.equal((error as any).restartMaintenanceResumeSubmitted,method.startsWith('codex.restart')?true:undefined);return true;
  });
  await assert.rejects(brokerCall('throws-null',{}, {home,start:false}),{code:'internal'});
});

test('已接通的问题轮询不受重连截止点截断，原有总截止时间仍生效',async t=>{
  const home=temporary(t);await ensureHome(home);
  let now=performance.now(),calls=0;
  t.mock.method(performance,'now',()=>now);
  const server=await listenBroker(home,async()=>{
    calls++;now+=1000;
    await delay(100);
    return{status:'pending'};
  });
  t.after(server.close);
  await assert.rejects(brokerCall('question.wait',{}, {home,start:false,connectionDeadline:now-1}),{code:'timeout'});
  assert.equal(calls,0,'连接期限已到不能再连接');
  assert.deepEqual(await brokerCall('question.wait',{}, {home,start:false,connectionDeadline:now+50}),{status:'pending'});
  await assert.rejects(brokerCall('question.wait',{}, {home,start:false,connectionDeadline:now+5000,deadline:now+30}),{code:'timeout'});
  assert.equal(calls,2);
});

test('长驻前端并行调用共用一条连接，断线恢复后不重放结果未知的写入',async t=>{
  const home=temporary(t);await ensureHome(home);let opens=0,writes=0,entered!:()=>void;
  const writing=new Promise<void>(resolve=>entered=resolve),handler=async(method:string)=>{if(method==='write'){writes++;entered();return new Promise(()=>{});}return{ok:true};};
  let server=await listenBroker(home,handler);const session=new BrokerSession(home,async()=>{opens++;return connectBroker(home);});
  t.after(async()=>{session.close();await server.close();});
  const results=await Promise.all(Array.from({length:20},()=>session.request('status')));assert.ok(results.every(r=>r.ok));assert.equal(opens,1);assert.equal(session.connected,true);
  const unknown=session.request('write',{}, {mutation:true}),rejected=assert.rejects(unknown,error=>(error as any).uncertain===true&&(error as any).code==='disconnected');await writing;await server.close();await rejected;
  server=await listenBroker(home,handler);assert.deepEqual(await session.request('status'),{ok:true});assert.equal(opens,2);assert.equal(writes,1);
});

test('关闭期间尚未完成的连接不会留下句柄，也不能再发请求',async()=>{
  let complete!:(rpc:RpcClient)=>void,closed=0;const session=new BrokerSession('/unused',()=>new Promise(resolve=>complete=resolve));
  const pending=session.connect(),rejected=assert.rejects(pending,{code:'disconnected'});session.close();complete(new RpcClient(()=>{},()=>closed++));await rejected;
  assert.equal(closed,1);await assert.rejects(session.request('status'),{code:'disconnected'});
});

test('协调器的大型 Unicode 历史回复不受请求帧上限截断，请求上限仍在入口生效',async t=>{
  const home=temporary(t);await ensureHome(home);
  const body='汉🙂'.repeat(750000);let requests=0;
  const server=await listenBroker(home,async method=>{requests++;return method==='history'?{body}:{ok:true};});
  const rpc=await connectBroker(home);t.after(async()=>{rpc.close();await server.close();});
  assert.equal((await rpc.request('history')).body,body);
  assert.deepEqual(await rpc.request('ping'),{ok:true});
  await assert.rejects(rpc.request('oversized',{body:'a'.repeat(2*1024*1024+1)}),{code:'disconnected'});
  assert.equal(requests,2,'超长请求不能进入业务处理');
});

test('长驻 MCP 的启动类请求超过十五秒仍可确认，调用方短预算仍生效',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const pending:any[]=[],rpc=new RpcClient(message=>pending.push(message),()=>{}),session=new BrokerSession('/unused',async()=>rpc);
  t.after(()=>session.close());await session.connect();
  for(const method of ['send','pair.selection.resolve','pair.selection.commit']){
    const response=session.request(method,{}, {mutation:true});await Promise.resolve();await Promise.resolve();t.mock.timers.tick(16000);
    rpc.receive({id:pending.at(-1).id,result:{confirmed:true}});assert.deepEqual(await response,{confirmed:true});
  }
  const short=session.request('pair.selection.resolve',{}, {mutation:true,timeout:100}),rejected=assert.rejects(short,{code:'timeout',uncertain:true});
  await Promise.resolve();await Promise.resolve();t.mock.timers.tick(101);await rejected;
});

test('MCP 身份注册覆盖慢恢复，保留有界等待且不重放注册或业务写入',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const pending:any[]=[],rpc=new RpcClient(message=>pending.push(message),()=>{}),session=new BrokerSession('/unused',async()=>rpc);
  t.after(()=>session.close());await session.connect();
  for(const method of ['mcp.register','register'] as const){
    const count=pending.length,response=registerMcpIdentity(session,method,{});await Promise.resolve();await Promise.resolve();t.mock.timers.tick(16000);
    assert.equal(pending.length,count+1);rpc.receive({id:pending.at(-1).id,result:{id:'verified-member'}});assert.deepEqual(await response,{id:'verified-member'});
    const bounded=registerMcpIdentity(session,method,{}),expired=assert.rejects(bounded,{code:'timeout',uncertain:false});await Promise.resolve();await Promise.resolve();t.mock.timers.tick(45001);await expired;
    assert.equal(pending.length,count+2,'超时不能自行重发注册，更不能发送业务负载');
    const short=session.request(method,{}, {timeout:100}),shortExpired=assert.rejects(short,{code:'timeout'});await Promise.resolve();await Promise.resolve();t.mock.timers.tick(101);await shortExpired;
    const otherCaller=session.request(method),ordinaryExpired=assert.rejects(otherCaller,{code:'timeout'});await Promise.resolve();await Promise.resolve();t.mock.timers.tick(15001);await ordinaryExpired;
  }
  const ordinary=session.request('status'),expired=assert.rejects(ordinary,{code:'timeout'});await Promise.resolve();await Promise.resolve();t.mock.timers.tick(15001);await expired;
});

test('带 deadline 且未设 timeout 的 brokerCall 按完整剩余预算等待，且客户端断连可由服务端 socket 感知',async t=>{
  const home=temporary(t);await ensureHome(home);
  let releaseAbort!:()=>void;
  const abortHold=new Promise<void>(resolve=>{releaseAbort=resolve;});
  let observedDisconnected=false;
  const server=await listenBroker(home,async(method,_params,socket)=>{
    if(method==='slow.hook'){
      await delay(2200);
      return{ok:true,connected:!socket.destroyed&&socket.writable};
    }
    if(method==='abort.hook'){
      const deadline=Date.now()+2000;
      while(!socket.destroyed&&socket.writable&&Date.now()<deadline)await delay(10);
      observedDisconnected=socket.destroyed||!socket.writable;
      releaseAbort();
      return{ok:false};
    }
    return{};
  });
  t.after(server.close);

  const slow=await brokerCall<{ok:boolean;connected:boolean}>('slow.hook',{}, {home,start:false,deadline:performance.now()+3500});
  assert.deepEqual(slow,{ok:true,connected:true});

  await assert.rejects(brokerCall('abort.hook',{}, {home,start:false,timeout:120,deadline:performance.now()+3500}),{code:'timeout'});
  await abortHold;
  assert.equal(observedDisconnected,true,'客户端超时断连后，服务端必须能检测到 socket 已不可写/销毁');
});
