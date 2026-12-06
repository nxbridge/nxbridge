import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {connectLocalRpc,localRpcServer} from '../ipc/ipc.js';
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
