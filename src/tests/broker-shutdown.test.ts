import assert from 'node:assert/strict';
import type {Socket} from 'node:net';
import test from 'node:test';
import {shutdownResponsiveBroker} from '../broker/broker-shutdown.js';
import {ensureHome} from '../ipc/home.js';
import {localRpcServer} from '../ipc/ipc.js';
import {ipcToken} from '../ipc/token.js';
import {processIdentity} from '../process/process.js';
import {ipcAddress} from '../shared/local-paths.js';
import {temporary} from './support/temporary.js';

test('用原连接向已核验的协调器发送旧版兼容的排空请求',async t=>{
  const home=temporary(t);
  await ensureHome(home);
  const identity=await processIdentity(process.pid);
  const sockets:Socket[]=[];
  const server=localRpcServer(ipcToken(home),async(method,params,socket)=>{
    sockets.push(socket);
    if(method==='ping')return{pid:process.pid,runtime:{generation:identity.startedAt}};
    assert.equal(method,'shutdown');
    assert.deepEqual(params,{
      expectedBroker:{pid:process.pid,generation:identity.startedAt},
      startupToken:'startup-reservation',reason:'shutdown',releaseOwned:false
    });
    return{stopping:true,notes:['已排空']};
  });
  try{
    await server.listen(ipcAddress(home));
    assert.deepEqual(await shutdownResponsiveBroker(home,{expected:identity,startupToken:'startup-reservation'}),{
      state:'stopping',pid:process.pid,generation:identity.startedAt,notes:['已排空']
    });
    assert.equal(sockets.length,2);
    assert.equal(sockets[0],sockets[1]);
  }finally{await server.close();}
});

test('进程代次过期、目标变化或排除自身时拒绝写入',async t=>{
  const home=temporary(t);
  await ensureHome(home);
  const identity=await processIdentity(process.pid);
  let generation=identity.startedAt,shutdowns=0;
  const server=localRpcServer(ipcToken(home),async method=>{
    if(method==='ping')return{pid:process.pid,runtime:{generation}};
    shutdowns++;
    return{stopping:true};
  });
  try{
    await server.listen(ipcAddress(home));
    assert.equal((await shutdownResponsiveBroker(home,{exclude:identity})).reason,'broker_is_caller');
    assert.equal((await shutdownResponsiveBroker(home,{expected:{pid:process.pid,startedAt:'旧代次'}})).reason,'broker_changed');
    generation='旧代次';
    assert.equal((await shutdownResponsiveBroker(home)).reason,'broker_generation_unknown');
    generation='';
    assert.equal((await shutdownResponsiveBroker(home)).reason,'broker_generation_unknown');
    assert.equal(shutdowns,0);
  }finally{await server.close();}
});

test('连接地址缺失可以报告，但令牌缺失和未确认的关闭必须保留未知',async t=>{
  const home=temporary(t);
  assert.deepEqual(await shutdownResponsiveBroker(home),{state:'unknown',reason:'ENOENT'});
  await ensureHome(home);
  assert.deepEqual(await shutdownResponsiveBroker(home),{state:'absent'});
  const identity=await processIdentity(process.pid);
  const server=localRpcServer(ipcToken(home),async method=>method==='ping'
    ?{pid:process.pid,runtime:{generation:identity.startedAt}}
    :{stopping:false});
  try{
    await server.listen(ipcAddress(home));
    assert.deepEqual(await shutdownResponsiveBroker(home),{
      state:'unknown',pid:process.pid,generation:identity.startedAt,reason:'broker_shutdown_unconfirmed'
    });
  }finally{await server.close();}
});
