import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {processIdentity} from '../process/process.js';
import {connectLegacyMigrationRpc} from '../ipc/legacy-upgrade.js';
import {temporary} from './support/temporary.js';

test('旧接班只向已经核验的本地连接写入凭据',async t=>{
  const home=temporary(t),token=randomUUID().replaceAll('-','').repeat(2);
  const address=process.platform==='win32'
    ?'\\\\.\\pipe\\nxbridge-'+randomUUID().replaceAll('-','').slice(0,24)
    :path.join(home,'broker.sock');
  const connections=new Set<net.Socket>(),received:string[]=[];
  const server=net.createServer(socket=>{
    connections.add(socket);socket.on('close',()=>connections.delete(socket));socket.on('error',()=>{});
    socket.setEncoding('utf8');let buffer='';
    socket.on('data',chunk=>{
      buffer+=chunk;const end=buffer.indexOf('\n');if(end<0)return;
      const request=JSON.parse(buffer.slice(0,end));received.push(request.token);
      socket.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{ok:true}})+'\n');
    });
  });
  server.listen(address);
  t.after(async()=>{for(const socket of connections)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await once(server,'listening');
  const exact=await processIdentity(process.pid);
  const wrong={pid:exact.pid,startedAt:exact.startedAt+'1'};
  await assert.rejects(connectLegacyMigrationRpc(home,address,token,wrong,5000),{code:'legacy_broker_unverified'});
  assert.deepEqual(received,[]);
  if(process.platform==='win32'){
    const other=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
    const closed=once(other,'close');t.after(async()=>{other.kill();await closed;});
    await once(other,'spawn');
    await assert.rejects(connectLegacyMigrationRpc(home,address,token,await processIdentity(other.pid!),5000),{code:'legacy_broker_unverified'});
    assert.deepEqual(received,[],'同一个管道客户端连接必须先核验服务器进程');
  }
  const connection=await connectLegacyMigrationRpc(home,address,token,exact,5000);
  try{assert.deepEqual(await connection.request('ping',{}),{ok:true});}
  finally{connection.close();}
  assert.deepEqual(received,[token]);
});
