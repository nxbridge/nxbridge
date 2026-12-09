import test from 'node:test';
import assert from 'node:assert/strict';
import {codexSocketTarget,codexSocketTargetMissing,currentCodexSocketAlias,proveUnixCodexSocket,linuxSocketListener,linuxHistoricalSocketListener,linuxOwnsOnlyLoopbackConnection,macSocketListener,requireSocketAddressUnbound,type UnixSocketIo} from '../ipc/unix-socket.js';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createConnection,createServer,type Socket} from 'node:net';
import {symlinkSync,lstatSync,writeFileSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {ensureHome,removeDanglingCodexSockets,removeOwnedSocket} from '../ipc/home.js';
import { temporary } from './support/temporary.js';
import {readDarwinListeners} from '../process/posix/darwin-native.js';

const filename='/var/bridge/run/cx-own.sock',native={pid:42,parentPid:1,name:'codex',image:'/Applications/ChatGPT.app/codex',startedAt:'Thu Nov 12 02:11:01 2026'};
function fixture(){
  const stat=(kind:'link'|'socket'|'directory',ino:number,mode:number)=>({dev:1,ino,uid:501,mode,isSocket:()=>kind==='socket',isDirectory:()=>kind==='directory',isSymbolicLink:()=>kind==='link'});
  const io:UnixSocketIo={uid:501,realpath:file=>file==='/tmp'?'/private/tmp':file==='/var/bridge/run'?'/private/var/bridge/run':file===filename?target:file,readlink:()=>target,lstat:file=>file===filename?entry:file===target?socket:directory,identity:async()=>({...native}),listener:async(file,pid)=>file===target&&pid===native.pid};
  const target=codexSocketTarget(filename,io),entry=stat('link',1,0o777),socket=stat('socket',2,0o600),directory=stat('directory',3,0o700);
  return{io,target,entry,socket,directory};
}
test('Codex Unix 确定性链接在当前监听进程和代次证明下可回收，父目录别名不误判',async()=>{
  const f=fixture(),proof=await proveUnixCodexSocket(filename,native,f.io);
  assert.equal(proof.kind,'codex-alias');assert.equal(proof.resolved,f.target);assert.match(f.target,/^\/private\/tmp\/codex-daemon-501\/[a-f0-9]{64}$/);
  assert.equal(codexSocketTarget('/private/var/bridge/run/cx-own.sock',f.io),f.target);
});
test('链接指向其他端点、监听由其他 PID 持有、进程切代和端点替换均拒绝',async()=>{
  for(const change of ['target','listener','generation','entry'] as const){
    const f=fixture();
    if(change==='target')f.io.readlink=()=>f.target+'-foreign';
    if(change==='listener')f.io.listener=async()=>false;
    if(change==='generation')f.io.listener=async()=>{f.io.identity=async()=>({...native,startedAt:'后继进程'});return true;};
    if(change==='entry')f.io.listener=async()=>{f.entry.ino++;return true;};
    await assert.rejects(proveUnixCodexSocket(filename,native,f.io),(error:any)=>error.code==='shared_backend'&&error.message.includes('expectedPid')&&error.socketProof.expectedGeneration===native.startedAt,change);
  }
});
test('原生 socket 权限变化不推翻监听归属，非 socket 仍然拒绝',async()=>{
  const f=fixture();f.socket.uid=502;f.socket.mode=0o666;f.directory.mode=0o755;
  assert.equal((await proveUnixCodexSocket(filename,native,f.io)).pid,native.pid);
  f.socket.isSocket=()=>false;
  await assert.rejects(proveUnixCodexSocket(filename,native,f.io),{code:'shared_backend'});
});
test('原生目标丢失与入口丢失、权限制约和非原生链接分别判定',async()=>{
  const f=fixture(),proof=await proveUnixCodexSocket(filename,native,f.io),lstat=f.io.lstat;
  assert.equal(currentCodexSocketAlias(proof,f.io),true);
  assert.equal(codexSocketTargetMissing(filename,undefined,f.io),false);
  let code='EACCES',missingAlias=false;
  f.io.lstat=file=>{
    if(file===f.target||missingAlias&&file===filename)throw Object.assign(Error(),{code});
    return lstat(file);
  };
  assert.equal(currentCodexSocketAlias(proof,f.io),false);
  assert.equal(codexSocketTargetMissing(filename,proof,f.io),false);
  code='ENOENT';
  assert.equal(codexSocketTargetMissing(filename,undefined,f.io),true);
  missingAlias=true;
  assert.equal(codexSocketTargetMissing(filename,undefined,f.io),false);
  assert.equal(codexSocketTargetMissing(filename,proof,f.io),true);
  missingAlias=false;f.entry.ino++;
  assert.equal(codexSocketTargetMissing(filename,proof,f.io),false);
  f.io.readlink=()=>f.target+'-other';
  assert.equal(codexSocketTargetMissing(filename,undefined,f.io),false);
});
test('连接前后必须持有同一组入口与监听 inode，真实目录必须私有',async()=>{
  const f=fixture(),proof=await proveUnixCodexSocket(filename,native,f.io);
  f.socket.ino++;
  assert.equal(currentCodexSocketAlias(proof,f.io),false);
  f.socket.ino--;f.directory.mode=0o770;
  assert.equal(currentCodexSocketAlias(proof,f.io),false);
});
test('旧版直接监听 socket 仍需监听归属，不能只凭命令行认领被替换的端点',async()=>{
  const f=fixture();f.io.lstat=file=>file===filename?f.socket:f.directory;f.io.realpath=file=>file;f.io.listener=async(file,pid)=>file===filename&&pid===42;
  assert.equal((await proveUnixCodexSocket(filename,native,f.io)).kind,'direct');f.io.listener=async()=>false;await assert.rejects(proveUnixCodexSocket(filename,native,f.io),{code:'shared_backend'});
});
test('Linux 监听证明连接 inode 与当前进程 FD；客户端、别的 inode 和路径均不算',()=>{
  const row='00000000: 00000002 00000000 00010000 0001 01 12345 /private/tmp/own socket\n',canonical=(file:string)=>file;
  assert.equal(linuxSocketListener(row,['socket:[12345]'],'/private/tmp/own socket',canonical),true);
  assert.equal(linuxSocketListener(row,['socket:[67890]'],'/private/tmp/own socket',canonical),false);
  assert.equal(linuxSocketListener(row.replace('00010000','00000000'),['socket:[12345]'],'/private/tmp/own socket',canonical),false);
  assert.equal(linuxSocketListener(row,['socket:[12345]'],'/private/tmp/foreign',canonical),false);
  const rebound=row.replace('12345','67890');
  assert.equal(linuxSocketListener(row+rebound,['socket:[12345]'],'/private/tmp/own socket',canonical),false,'路径被重新绑定时，旧监听器仍持有的 inode 不能证明当前端点');
  assert.equal(linuxSocketListener(row+rebound,['socket:[67890]'],'/private/tmp/own socket',canonical),false);
  assert.equal(linuxHistoricalSocketListener(row+rebound,['socket:[12345]'],'/private/tmp/own socket',canonical),true);
  assert.equal(linuxHistoricalSocketListener(row+rebound,['socket:[67890]'],'/private/tmp/own socket',canonical),true);
  assert.equal(linuxHistoricalSocketListener(row+rebound,['socket:[99999]'],'/private/tmp/own socket',canonical),false);
  assert.equal(linuxHistoricalSocketListener(row+rebound,['socket:[12345]'],'/private/tmp/foreign',canonical),false);
  assert.equal(linuxHistoricalSocketListener(row.replace('00010000','00000000'),['socket:[12345]'],'/private/tmp/own socket',canonical),false);
});

test('Linux 清理只在原截止时间内复查套接字绑定，确认释放后才继续',{skip:process.platform!=='linux'},async t=>{
  const address=path.join(temporary(t),'bind.sock'),server=createServer();
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(address,resolve);});
  const closed=once(server,'close'),release=setTimeout(()=>server.close(),150);
  try{
    await assert.rejects(requireSocketAddressUnbound(address,performance.now()+50),{code:'socket_address_occupied'});
    assert.equal(lstatSync(address).isSocket(),true);
    await requireSocketAddressUnbound(address,performance.now()+1000);
  }finally{
    clearTimeout(release);
    if(server.listening)server.close();
    await closed;
  }
});

test('Linux 回收只信任目标接受的核验连接，再有客户端接入便保留后台',{skip:process.platform!=='linux'},async t=>{
  const sockets:Socket[]=[],server=createServer(socket=>sockets.push(socket));
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const port=(server.address() as {port:number}).port,address='ws://127.0.0.1:'+port;
  const dial=async()=>{const accepted=once(server,'connection'),socket=createConnection({port,host:'127.0.0.1'});sockets.push(socket);await accepted;return socket.localPort!;};
  const inspector=await dial();
  assert.equal(linuxOwnsOnlyLoopbackConnection(address,process.pid,inspector),true);
  assert.equal(linuxOwnsOnlyLoopbackConnection(address,process.pid,port),false);
  await dial();
  assert.equal(linuxOwnsOnlyLoopbackConnection(address,process.pid,inspector),false);
});

test('Darwin 监听证明使用相同 PID 的内核 FD；连接、仅绑定和非流式 FD 都不算',async()=>{
  const reply=(options:number,kind=3,type=1,name=filename)=>{
    const info=Buffer.alloc(792);info.writeInt32LE(type,176);info.writeInt32LE(1,184);info.writeUInt16LE(options,188);info.writeInt32LE(kind,256);
    info[280]=Buffer.byteLength(name)+2;info[281]=1;info.write(name,282);return info.toString('base64');
  };
  const lsof=async()=>`p8\0\nf0\0tunix\0n${filename}->0x211\0\nf4\0tunix\0n${filename}\0\nf5\0tREG\0npid\0\np9\0\nf4\0tunix\0`;
  let includeListener=false;
  const inspect=(pid:number,fds:number[])=>readDarwinListeners(pid,fds,async(command,args)=>{
    assert.equal(command,'/usr/bin/osascript');assert.deepEqual(args.slice(-4),['8','792','0','4']);
    return{stdout:[reply(0),reply(0,3,1),reply(2,3,2),reply(2,2),reply(2,3,1,filename+'.other'),...(includeListener?[reply(2)]:[])].join('\n')};
  });
  assert.equal(await macSocketListener(filename,8,lsof,inspect,file=>file),false);
  includeListener=true;assert.equal(await macSocketListener(filename,8,lsof,inspect,file=>file),true);
});

test('Darwin 实际 Unix 活监听与客户端的 FD 分开取证',{skip:process.platform!=='darwin'},async t=>{
  const address=path.join(temporary(t),'e.sock'),server=createServer(socket=>socket.on('end',()=>socket.destroy()));
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(address,resolve);});
  const child=spawn(process.execPath,['-e',`const socket=require('node:net').createConnection(process.argv[1]);socket.once('connect',()=>process.send('ready'));`,address],{stdio:['ignore','ignore','ignore','ipc']});
  const closed=once(child,'close');
  try{
    await once(child,'message');const socket=realpathSync.native(address);
    assert.equal(await macSocketListener(socket,process.pid),true);
    assert.equal(await macSocketListener(socket,child.pid!),false);
  }finally{child.kill();await closed;await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
test('自有目录清理原生死链，保留任意目标链接和被替换的普通文件',{skip:process.platform==='win32'},async t=>{
  const home=temporary(t);await ensureHome(home);
  const own=path.join(home,'run','cx-0123456789abcdef.sock'),foreign=path.join(home,'run','cx-fedcba9876543210.sock'),file=path.join(home,'run','cx-1123456789abcdef.sock');
  symlinkSync(codexSocketTarget(own),own);symlinkSync('/tmp/unrelated-user-socket',foreign);writeFileSync(file,'不属于 socket 的用户文件','utf8');
  assert.deepEqual(removeDanglingCodexSockets(home),[own]);assert.throws(()=>lstatSync(own),{code:'ENOENT'});assert.equal(lstatSync(foreign).isSymbolicLink(),true);
  await assert.rejects(removeOwnedSocket(home,'unix://'+foreign),{code:'shared_backend'});await assert.rejects(removeOwnedSocket(home,'unix://'+file),{code:'socket_type_changed'});
});
