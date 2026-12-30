import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {connectLocalRpc,localRpcServer} from '../ipc/ipc.js';
import {createLocalConnection,finishPipeClient} from '../ipc/local-connection.js';
import {probeSocket} from '../broker/health/probe.js';
import {ensureHome} from '../ipc/home.js';
import {ipcAddress} from '../shared/local-paths.js';
import {lineSplitter} from '../shared/line-splitter.js';
import {hookClient} from '../integration/hooks/hook-client.js';
import {temporary} from './support/temporary.js';
import {overrideEnvironment} from './support/environment.js';

const address=(t:TestContext)=>process.platform==='win32'?'\\\\.\\pipe\\nxb-wire-'+randomUUID():path.join(temporary(t),'rpc.sock');

test('客户端直接兼容现有 JSON 行协议，每个请求携带同一个令牌',async t=>{
  const endpoint=address(t),token=randomBytes(32).toString('hex'),requests:any[]=[],sockets=new Set<net.Socket>();
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});socket.setEncoding('utf8');
    socket.on('data',lineSplitter(8192,{line:line=>{const request=JSON.parse(line);requests.push(request);socket.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result:request.params})+'\n');},overflow:()=>socket.destroy()}));
  });
  await new Promise<void>(resolve=>server.listen(endpoint,resolve));
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const rpc=await connectLocalRpc(endpoint,token,1000);t.after(()=>rpc.close());
  for(const value of ['原文 空格','第二条'])assert.equal(await rpc.request('echo',value),value);
  assert.deepEqual(requests.map(({jsonrpc,id,method,params,token:credential})=>({jsonrpc,id,method,params,token:credential})),[
    {jsonrpc:'2.0',id:1,method:'echo',params:'原文 空格',token},
    {jsonrpc:'2.0',id:2,method:'echo',params:'第二条',token},
  ]);
});

test('Windows 忙管道超时后，原生连接关闭前不追加等待线程，其他地址照常连接',{skip:process.platform!=='win32'},async t=>{
  const busy=address(t),other=address(t),stalled=new net.Socket();
  const first=localRpcServer('a',async()=>1),second=localRpcServer('b',async()=>2);
  await first.listen(busy);t.after(first.close);
  await second.listen(other);t.after(second.close);

  const destroy=t.mock.method(stalled,'destroy',()=>stalled);
  t.mock.method(net,'createConnection').mock.mockImplementationOnce(()=>stalled);
  const opens=t.mock.method(net.Socket.prototype,'connect');
  const timedOut={code:'broker_timeout'};
  await assert.rejects(connectLocalRpc(busy,'a',20),timedOut);
  assert.equal(destroy.mock.callCount(),1);
  const queued=connectLocalRpc(busy,'a',3000);
  await Promise.all(Array.from({length:8},()=>assert.rejects(connectLocalRpc(busy,'a',20),timedOut)));
  assert.equal(await probeSocket(busy,20),false);
  assert.equal(opens.mock.callCount(),0);
  const independent=await connectLocalRpc(other,'b',1000);t.after(()=>independent.close());
  assert.equal(await independent.request('ping',{}),2);
  stalled.emit('close');
  const ready=await queued;t.after(()=>ready.close());
  assert.equal(await ready.request('ping',{}),1);
  assert.equal(opens.mock.callCount(),2);
});

test('Windows 客户端收尾只处理仍卡在原生连接的请求，不能误关后来的连接',{skip:process.platform!=='win32'},t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const exit=t.mock.method(process,'exit',()=>{});
  t.mock.method(net,'createConnection',()=>new net.Socket());
  const pipe=address(t),first=createLocalConnection(pipe);
  finishPipeClient();
  first.emit('close');
  const next=createLocalConnection(pipe);
  t.mock.timers.tick(2000);
  assert.equal(exit.mock.callCount(),0);
  finishPipeClient();
  t.mock.timers.tick(2000);
  assert.equal(exit.mock.callCount(),1);
  next.emit('close');
});

test('服务端接纳原有令牌帧，损坏或错误凭据在业务调用前断开',async t=>{
  const endpoint=address(t),token=randomBytes(32).toString('hex');let called=0;
  const server=localRpcServer(token,async(_method,params)=>{called++;return params;});await server.listen(endpoint);t.after(server.close);
  for(const line of ['null','{invalid',JSON.stringify({id:1,method:'echo',token:'wrong'})]){
    const socket=net.createConnection(endpoint);socket.on('error',()=>{});const closed=new Promise<void>(resolve=>socket.once('close',()=>resolve()));
    await once(socket,'connect');socket.write(line+'\n');await closed;
  }
  assert.equal(called,0);
  const socket=net.createConnection(endpoint);socket.on('error',()=>{});socket.setEncoding('utf8');t.after(()=>socket.destroy());
  const reply=new Promise<any>(resolve=>socket.on('data',lineSplitter(8192,{line:line=>resolve(JSON.parse(line)),overflow:()=>socket.destroy()})));
  await once(socket,'connect');socket.write(JSON.stringify({jsonrpc:'2.0',id:42,method:'echo',params:'现有客户端',token})+'\n');
  assert.deepEqual(await reply,{jsonrpc:'2.0',id:42,result:'现有客户端'});assert.equal(called,1);
});

test('hook 已提交后断线保留结果未知，不执行兜底重放',async t=>{
  const home=temporary(t);await ensureHome(home);t.after(overrideEnvironment({NXBRIDGE_HOME:home}));t.mock.method(Date,'now',()=>performance.timeOrigin);
  let submitted=0,fallbacks=0;const sockets=new Set<net.Socket>();
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});socket.setEncoding('utf8');
    socket.on('data',lineSplitter(8192,{line:()=>{submitted++;socket.destroy();},overflow:()=>socket.destroy()}));
  });
  await new Promise<void>(resolve=>server.listen(ipcAddress(home),resolve));
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await assert.rejects(hookClient('codex',{hook_event_name:'SessionStart',session_id:'session'},()=>{},async()=>{fallbacks++;return{};}),{code:'disconnected',uncertain:true,phase:'enqueue'});
  assert.equal(submitted,1);assert.equal(fallbacks,0);
});
