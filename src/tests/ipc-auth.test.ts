import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {IpcClientAuth,IpcServerAuth} from '../ipc/auth.js';
import {connectLocalRpc,localRpcServer} from '../ipc/ipc.js';
import {ipcAddress} from '../shared/local-paths.js';
import {temporary,temporaryDirectory} from './support/temporary.js';
import {ensureHome} from '../ipc/home.js';
import {ipcAuthToken,ipcToken} from '../ipc/token.js';
import {initializeLegacyAdmission,LegacyAdmission,readLegacyAdmission} from '../ipc/legacy-admission.js';
import {ipcAuthScope} from '../ipc/auth.js';
import {lineSplitter} from '../shared/line-splitter.js';
import {hookClient} from '../integration/hooks/hook-client.js';
import {overrideEnvironment} from './support/environment.js';
import {fixture} from './support/broker-fixture.js';

function authTestAddress(t:TestContext):string{
  if(process.platform==='win32')return ipcAddress(temporary(t));

  const temp=temporaryDirectory('/tmp');t.after(temp.cleanup);return path.join(temp.directory,'rpc.sock');
}

function channel(){
  const secret=randomBytes(32).toString('hex'),client=new IpcClientAuth(secret),server=new IpcServerAuth(secret);
  const hello=client.hello(),challenge=server.receive(hello).reply!,proof=client.receive(challenge).reply!,ready=server.receive(proof).reply!;client.receive(ready);
  assert.equal(client.ready,true);assert.equal(server.ready,true);
  return{secret,client,server,handshake:[hello,challenge,proof,ready]};
}

test('双向本地认证不发送令牌，业务正文只出现在解密后的对应方向',()=>{
  const {secret,client,server,handshake}=channel(),text=JSON.stringify({id:1,method:'message',params:{body:'私有业务正文🙂'}}),frame=client.encode(text);
  assert.ok(handshake.every(line=>!line.includes(secret)));assert.ok(!frame.includes('私有业务正文'));
  assert.deepEqual(server.receive(frame).message,JSON.parse(text));
  const reply=server.encode(JSON.stringify({id:1,result:{body:'搭档回信'}}));assert.ok(!reply.includes('搭档回信'));assert.equal(JSON.parse(client.receive(reply).payload!).result.body,'搭档回信');
});

for(const attack of ['tamper','replay','out_of_order','reflection'] as const)test('认证帧拒绝篡改、重放、乱序与方向反射：'+attack,()=>{
  const {client,server}=channel(),frame=client.encode(JSON.stringify({id:1,method:'write'}));
  if(attack==='replay'){server.receive(frame);assert.throws(()=>server.receive(frame),{code:'ipc_auth_failed'});}
  else if(attack==='out_of_order'){const later=client.encode(JSON.stringify({id:2,method:'write'}));assert.throws(()=>server.receive(later),{code:'ipc_auth_failed'});}
  else if(attack==='reflection')assert.throws(()=>client.receive(frame),{code:'ipc_auth_failed'});
  else{const changed=JSON.parse(frame);changed.data=Buffer.from('被替换的正文').toString('base64');assert.throws(()=>server.receive(JSON.stringify(changed)),{code:'ipc_auth_failed'});}
});

for(const outcome of ['wrong_proof','old_broker'] as const)test('真实连接在未核验服务端时不发送令牌或业务：'+outcome,async t=>{
  const address=authTestAddress(t),seen:string[]=[],sockets=new Set<net.Socket>(),secret=randomBytes(32).toString('hex');
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.setEncoding('utf8');
    socket.on('data',(line:string)=>{
      seen.push(line);const hello=JSON.parse(line.trim());
      if(outcome==='old_broker')socket.destroy();
      else socket.end(JSON.stringify({auth:'challenge',protocol:'nxbridge-ipc-v1',client:hello.nonce,nonce:'0'.repeat(64),proof:'0'.repeat(64)})+'\n');
    });
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(address,resolve);});
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await assert.rejects(connectLocalRpc(address,secret,1000),{code:outcome==='old_broker'?'ipc_peer_closed':'ipc_auth_failed'});
  assert.equal(seen.length,1);assert.ok(!seen.join('').includes(secret));assert.deepEqual(Object.keys(JSON.parse(seen[0]!)).sort(),['auth','nonce','protocol']);
});

test('新协调器继续接纳已缓存客户端的旧令牌帧，新连接使用加密协议',async t=>{
  const address=authTestAddress(t),secret=randomBytes(32).toString('hex'),legacySecret=randomBytes(32).toString('hex'),methods:string[]=[],server=localRpcServer(secret,async method=>{methods.push(method);return{ok:true};},false,{legacy:{secret:legacySecret,admit:()=>true,disconnected:()=>{}}});
  await server.listen(address);t.after(server.close);
  const socket=net.createConnection(address);t.after(()=>socket.destroy());await once(socket,'connect');
  const reply=once(socket,'data');socket.write(JSON.stringify({id:1,method:'legacy',token:legacySecret})+'\n');assert.equal(JSON.parse(String((await reply)[0])).result.ok,true);
  await assert.rejects(connectLocalRpc(address,legacySecret,1000),{code:'ipc_auth_failed'});
  const rpc=await connectLocalRpc(address,secret,1000);t.after(()=>rpc.close());assert.deepEqual(await rpc.request('secure'),{ok:true});assert.deepEqual(methods,['legacy','secure']);
});

test('新安装关闭旧协议，升级保留旧令牌并生成独立认证凭据',async t=>{
  for(const upgrading of [false,true]){
    const home=temporary(t),old=randomBytes(32).toString('hex');
    if(upgrading){mkdirSync(path.join(home,'run'));writeFileSync(path.join(home,'run','token'),old,'utf8');}
    await ensureHome(home);
    assert.notEqual(ipcAuthToken(home),ipcToken(home));
    if(upgrading)assert.equal(ipcToken(home),old);
    assert.equal(new LegacyAdmission(home).closed,!upgrading);
    const secure=ipcAuthToken(home);await ensureHome(home);assert.equal(ipcAuthToken(home),secure);
  }
});

test('旧连接保持过渡窗口，最后断开 24 小时后永久关闭，重启或时钟回退不能重新打开',t=>{
  const home=temporary(t);mkdirSync(path.join(home,'run'));let now=1000;t.mock.method(Date,'now',()=>now);
  initializeLegacyAdmission(home,true);const legacy=new LegacyAdmission(home,()=>now),day=24*60*60*1000;
  assert.equal(legacy.admit(),true);now+=2*day;assert.equal(legacy.closed,false);
  legacy.disconnected();now+=day-1;assert.equal(legacy.closed,false);now++;
  assert.equal(legacy.admit(),false);assert.equal(readLegacyAdmission(home)!.closed,true);
  now=0;initializeLegacyAdmission(home,true);assert.equal(new LegacyAdmission(home,()=>now).admit(),false);
});

test('兼容记录只跟踪根会话，安全重连或上下文结束解除旧窗口提示',t=>{
  const home=temporary(t);mkdirSync(path.join(home,'run'));initializeLegacyAdmission(home,true);const legacy=new LegacyAdmission(home);
  const actor={host:'codex',sessionId:'root',memberId:'member'};
  legacy.completed({method:'status',params:{actor}},undefined,true);
  legacy.completed({method:'status',params:{actor:{...actor,sessionId:'child',via:'child'}}},undefined,true);
  assert.deepEqual(readLegacyAdmission(home)!.clients,[{host:'codex',sessionId:'root',peerId:'member'}]);
  legacy.completed({method:'status',params:{actor}},undefined,false);assert.deepEqual(readLegacyAdmission(home)!.clients,[]);
  legacy.completed({method:'status',params:{actor}},undefined,true);
  legacy.completed({method:'context.end',params:{actor}},undefined,true);assert.deepEqual(readLegacyAdmission(home)!.clients,[]);
});

test('兼容期结束后状态指向仍活动的旧窗口，安全重连解除提示',async t=>{
  const f=fixture(t);mkdirSync(path.join(f.broker.home,'run'),{recursive:true});let now=1000;t.mock.method(Date,'now',()=>now);
  initializeLegacyAdmission(f.broker.home,true);const legacy=new LegacyAdmission(f.broker.home,()=>now),actor={host:'codex',sessionId:f.x.sessionId!,memberId:f.x.id};
  legacy.completed({method:'status',params:{actor}},undefined,true);now+=24*60*60*1000;assert.equal(legacy.closed,true);
  const status=await f.broker.dispatch('status',{}) as any,issue=status.capabilities.integrationIssues.find((value:any)=>value.code==='legacy_ipc_retired');
  assert.equal(issue.peerId,f.x.id);assert.equal(issue.host,'codex');assert.equal(issue.owner,'user');assert.equal(issue.session_id,f.x.sessionId);assert.match(issue.resume_command,/resume/);
  legacy.completed({method:'status',params:{actor}},undefined,false);
  const current=await f.broker.dispatch('status',{}) as any;assert.equal(current.capabilities.integrationIssues.some((value:any)=>value.code==='legacy_ipc_retired'),false);
});

test('泄露的旧令牌不能用来伪装新版服务端',async t=>{
  const address=authTestAddress(t),key=randomBytes(32).toString('hex'),stolen=randomBytes(32).toString('hex');let received=0;
  const impostor=localRpcServer(stolen,async()=>{received++;return'伪造结果';});await impostor.listen(address);t.after(impostor.close);
  await assert.rejects(connectLocalRpc(address,key,1000),{code:'ipc_auth_failed'});assert.equal(received,0);
});

test('不同端点之间的透明转接不能借用真实服务端签名',async t=>{
  const key=randomBytes(32).toString('hex'),target=authTestAddress(t),address=authTestAddress(t),sockets=new Set<net.Socket>();let received=0;
  const actual=localRpcServer(key,async()=>{received++;return'ok';});await actual.listen(target);
  const relay=net.createServer(socket=>{const outgoing=net.createConnection(target);for(const stream of [socket,outgoing]){sockets.add(stream);stream.on('error',()=>{});stream.on('close',()=>sockets.delete(stream));}socket.pipe(outgoing);outgoing.pipe(socket);});
  await new Promise<void>((resolve,reject)=>{relay.once('error',reject);relay.listen(address,resolve);});
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>relay.close(()=>resolve()));await actual.close();});
  await assert.rejects(connectLocalRpc(address,key,1000),{code:'ipc_auth_failed'});assert.equal(received,0);
});

test('hook 已提交后收到无法核验的响应，保留结果未知且不执行兜底重放',async t=>{
  const home=temporary(t);await ensureHome(home);t.after(overrideEnvironment({NXBRIDGE_HOME:home}));t.mock.method(Date,'now',()=>performance.timeOrigin);
  const address=ipcAddress(home),sockets=new Set<net.Socket>();let submitted=0,fallbacks=0;
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});socket.setEncoding('utf8');
    const auth=new IpcServerAuth(ipcAuthToken(home),undefined,ipcAuthScope(address));
    socket.on('data',lineSplitter(8192,{line:line=>{const frame=auth.receive(line);if(frame.reply)socket.write(frame.reply+'\n');if(frame.message){submitted++;socket.write(JSON.stringify({n:1,data:'',tag:'0'.repeat(32)})+'\n');}},overflow:()=>socket.destroy()}));
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(address,resolve);});
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await assert.rejects(hookClient('codex',{hook_event_name:'SessionStart',session_id:'session'},()=>{},async()=>{fallbacks++;return{};}),error=>{
    assert.equal((error as any).code,'ipc_auth_failed');assert.equal((error as any).uncertain,true);assert.equal((error as any).phase,'enqueue');
    assert.match((error as Error).message,/执行结果尚未确认/);assert.doesNotMatch((error as Error).message,/未发送/);return true;
  });
  assert.equal(submitted,1);assert.equal(fallbacks,0);
});

test('大量未认证连接不能挤掉后来的合法连接',async t=>{
  const address=authTestAddress(t),key=randomBytes(32).toString('hex'),server=localRpcServer(key,async()=>({ok:true})),sockets:net.Socket[]=[];
  await server.listen(address);t.after(async()=>{for(const socket of sockets)socket.destroy();await server.close();});
  await Promise.all(Array.from({length:100},()=>new Promise<void>(resolve=>{const socket=net.createConnection(address);sockets.push(socket);socket.on('error',()=>{});socket.once('connect',()=>{socket.write('{');resolve();});})));
  const rpc=await connectLocalRpc(address,key,1000);t.after(()=>rpc.close());assert.deepEqual(await rpc.request('ping'),{ok:true});
});

test('持续零碎输入不能延长认证的五秒硬期限',async t=>{
  const address=authTestAddress(t),server=localRpcServer(randomBytes(32).toString('hex'),async()=>null);await server.listen(address);
  const socket=net.createConnection(address);socket.on('error',()=>{});await once(socket,'connect');

  const closed=new Promise<void>(resolve=>socket.once('close',()=>resolve()));
  const drip=setInterval(()=>{if(!socket.destroyed)socket.write(' ');},500);
  t.after(async()=>{clearInterval(drip);socket.destroy();await server.close();});
  let timer:NodeJS.Timeout|undefined;
  try{await Promise.race([closed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('认证期限被零碎输入续期')),6500);})]);}finally{clearTimeout(timer);}
});

test('已认证的长驻连接空闲三十秒后仍可正常调用',{timeout:40000},async t=>{
  const address=authTestAddress(t),key=randomBytes(32).toString('hex'),server=localRpcServer(key,async()=>({ok:true}));
  await server.listen(address);t.after(server.close);const rpc=await connectLocalRpc(address,key,1000);t.after(()=>rpc.close());
  await new Promise(resolve=>setTimeout(resolve,31000));assert.deepEqual(await rpc.request('ping'),{ok:true});
});
