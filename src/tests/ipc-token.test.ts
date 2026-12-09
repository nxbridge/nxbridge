import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdirSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import test,{type TestContext} from 'node:test';
import {reserveBrokerStartup} from '../broker/broker-startup.js';
import {ensureHome} from '../ipc/home.js';
import {connectBroker,ensureBroker,listenBroker} from '../ipc/ipc.js';
import {preflightIpcTokenRepair,repairIpcToken} from '../install/ipc-token-repair.js';
import {managedMarker} from '../install/installation.js';
import {atomicJson} from '../shared/files.js';
import {rememberOwnedChild} from '../process/owned-processes.js';
import {processIdentity} from '../process/process.js';
import {persistentSocketDirectory} from '../process/posix/persistent-socket-directory.js';
import {ipcAddress,legacyOwnedSocketDirectory,ownedSocketDirectory,persistentSocketLocation} from '../shared/local-paths.js';
import {overrideEnvironment} from './support/environment.js';
import {temporary} from './support/temporary.js';

test('仅连接的探测遇到缺失凭据时不创建目录、令牌或启动状态',async t=>{
  const root=temporary(t),home=path.join(root,'not-created');
  await assert.rejects(connectBroker(home),{code:'ENOENT'});assert.equal(existsSync(home),false);
  await assert.rejects(connectBroker(root),{code:'ENOENT'});assert.equal(existsSync(path.join(root,'run')),false);
});

test('并行初始化与重复使用共享同一个完整的私有 IPC 令牌',async t=>{
  const home=temporary(t),file=path.join(home,'run','token');
  await Promise.all([ensureHome(home),ensureHome(home)]);
  const token=readFileSync(file,'utf8');
  assert.match(token,/^[a-f0-9]{64}$/);
  if(process.platform!=='win32')assert.equal(statSync(file).mode&0o777,0o600);
  const server=await listenBroker(home,async()=>({ready:true}));
  try{
    await ensureHome(home);
    assert.equal(readFileSync(file,'utf8'),token);
    const client=await connectBroker(home);
    try{assert.deepEqual(await client.request('ping'),{ready:true});}finally{client.close();}
  }finally{await server.close();}
});

test('损坏的 IPC 令牌阻止启动和连接，原文件保留',async t=>{
  const home=temporary(t),file=path.join(home,'run','token');
  await ensureHome(home);
  for(const content of [Buffer.alloc(0),Buffer.alloc(64),Buffer.from('deadbeef')]){
    writeFileSync(file,content);
    await ensureHome(home);
    await assert.rejects(connectBroker(home),{code:'ipc_token_invalid'});
    await assert.rejects(ensureBroker(home),{code:'ipc_token_invalid'});
    await assert.rejects(async()=>{
      const server=await listenBroker(home,async()=>({}));
      await server.close();
    },{code:'ipc_token_invalid'});
    assert.deepEqual(readFileSync(file),content);
  }
});

async function oldBroker(t:TestContext,installed=true){
  const home=temporary(t),file=path.join(home,'run','token');
  await ensureHome(home);
  const buildId='0.1.1-token',directory=path.join(home,installed?'runtime':'other',buildId),entry=path.join(directory,'nxbridge.mjs');
  mkdirSync(directory,{recursive:true});
  atomicJson(path.join(directory,'.nxbridge-runtime.json'),{owner:managedMarker(home)});
  atomicJson(path.join(directory,'publish.json'),{owner:'nxbridge-publish-v1',buildId,version:'0.1.1',files:{'nxbridge.mjs':'fixture'}});
  writeFileSync(entry,"import net from 'node:net'; net.createServer(socket=>socket.destroy()).listen(process.env.TEST_BROKER_ADDRESS,()=>process.stdout.write('ready'));",'utf8');
  const child=spawn(process.execPath,[entry,'service'],{env:{...process.env,TEST_BROKER_ADDRESS:ipcAddress(home)},stdio:['ignore','pipe','inherit']});
  const closed=once(child,'close');
  t.after(async()=>{
    if(child.exitCode===null&&child.signalCode===null)child.kill();
    await closed;
  });
  await Promise.race([once(child.stdout,'data'),closed.then(()=>assert.fail('隔离旧协调器未开始监听'))]);
  assert.ok(await rememberOwnedChild(home,child,'broker'));
  writeFileSync(file,'','utf8');
  return{home,file,closed,child};
}

test('持有启动预约时，仅关闭已登记的旧协调器再更换令牌',async t=>{
  const {home,file,closed}=await oldBroker(t),startup=await reserveBrokerStartup(home,await processIdentity(process.pid));
  try{assert.equal(await repairIpcToken(home,startup),true);}finally{await startup();}
  await closed;
  assert.match(readFileSync(file,'utf8'),/^[a-f0-9]{64}$/);
});

test('坏令牌修复拒绝仅有进程登记和同名监听的不同安装脚本',async t=>{
  const {home,file,child}=await oldBroker(t,false),startup=await reserveBrokerStartup(home,await processIdentity(process.pid));
  try{await assert.rejects(repairIpcToken(home,startup),{code:'ipc_token_repair_blocked'});}
  finally{await startup();}
  assert.equal(child.exitCode,null);
  assert.equal(child.signalCode,null);
  assert.equal(readFileSync(file,'utf8'),'');
});

test('旧进程停止后监听短暂残留时等待释放，释放前不更换令牌',async t=>{
  const {home,file,closed}=await oldBroker(t),startup=await reserveBrokerStartup(home,await processIdentity(process.pid));
  const create=net.createConnection;let probes=0;
  t.mock.method(net,'createConnection',((...args:any[])=>{
    if(args[0]!==ipcAddress(home))return Reflect.apply(create,net,args);
    assert.equal(readFileSync(file,'utf8'),'');
    if(++probes>1)return Reflect.apply(create,net,args);

    const socket=new net.Socket();queueMicrotask(()=>socket.emit('connect'));return socket;
  }) as typeof net.createConnection);
  try{
    assert.equal(await repairIpcToken(home,startup),true);
    assert.ok(probes>=2);await closed;assert.match(readFileSync(file,'utf8'),/^[a-f0-9]{64}$/);
  }finally{t.mock.restoreAll();await startup();}
});


async function longHomes(t:TestContext,userHome='u'){
  const root=temporary(t),home=path.join(root,userHome),temp=path.join(root,'t');mkdirSync(home);mkdirSync(temp);
  t.after(overrideEnvironment({HOME:home,TMPDIR:temp}));
  return async(bytes:number,legacy=false)=>{
    const prefix=path.join(root,'h'+bytes+'-'),value=prefix+'x'.repeat(bytes-Buffer.byteLength(prefix));
    if(legacy){
      mkdirSync(path.join(value,'run'),{recursive:true,mode:0o700});
      writeFileSync(path.join(value,'run','token'),'a'.repeat(64),{mode:0o600});
      mkdirSync(legacyOwnedSocketDirectory(value),{mode:0o700});
    }
    assert.equal(Buffer.byteLength(value),bytes);await ensureHome(value);writeFileSync(path.join(value,'run','token'),'','utf8');return value;
  };
}
async function listenOn(t:TestContext,address:string):Promise<void>{
  const server=net.createServer(socket=>socket.destroy());
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(address,resolve);});
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
}
const linux={skip:process.platform!=='linux'};
const workerName='cc-0123456789abcdef.sock';

test('令牌损坏时在 worker 实际绑定的持久目录中识别仍在监听的后台 Claude',linux,async t=>{
  const home=await longHomes(t);
  for(const bytes of [71,74,75,90]){
    const value=await home(bytes),directory=persistentSocketDirectory(value,workerName);
    if(bytes<=74)assert.notEqual(path.resolve(directory),path.resolve(ownedSocketDirectory(value)),'短 worker 文件名仍能使用 home/run');
    await listenOn(t,path.join(directory,workerName));
    await assert.rejects(preflightIpcTokenRepair(value),{code:'ipc_token_repair_blocked'},`${bytes} 字节的 home`);
    assert.equal(readFileSync(path.join(value,'run','token'),'utf8'),'');
  }
});

test('令牌损坏时仍识别旧版 worker 在自有 socket 目录中的监听，两个目录都没有监听时允许修复',linux,async t=>{
  const home=await longHomes(t),legacy=await home(80,true);
  assert.equal(ownedSocketDirectory(legacy),legacyOwnedSocketDirectory(legacy));
  await listenOn(t,path.join(legacyOwnedSocketDirectory(legacy),workerName));
  await assert.rejects(preflightIpcTokenRepair(legacy),{code:'ipc_token_repair_blocked'});
  for(const bytes of [60,74,90])assert.equal(await preflightIpcTokenRepair(await home(bytes)),true);
});

test('用户主目录过长时仍可修复使用旧私有目录的安装',linux,async t=>{
  const home=await longHomes(t,'u'+'y'.repeat(90)),value=await home(90,true);
  assert.throws(()=>persistentSocketLocation(value,workerName),{code:'socket_path_too_long'});
  assert.equal(await preflightIpcTokenRepair(value),true);
});

test('原停止期限内监听一直未释放时拒绝换密，不重新获得一份等待预算',async t=>{
  const {home,file,closed}=await oldBroker(t),startup=await reserveBrokerStartup(home,await processIdentity(process.pid));
  const create=net.createConnection,now=performance.now.bind(performance);let probes=0;
  t.mock.method(net,'createConnection',((...args:any[])=>{
    if(args[0]!==ipcAddress(home))return Reflect.apply(create,net,args);
    probes++;assert.equal(readFileSync(file,'utf8'),'');
    t.mock.method(performance,'now',()=>now()+15000);
    const socket=new net.Socket();queueMicrotask(()=>socket.emit('connect'));return socket;
  }) as typeof net.createConnection);
  try{
    await assert.rejects(repairIpcToken(home,startup),{code:'ipc_token_repair_blocked'});
    assert.ok(probes>=1);await closed;assert.equal(readFileSync(file,'utf8'),'');
  }finally{t.mock.restoreAll();await startup();}
});
