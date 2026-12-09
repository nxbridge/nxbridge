import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,statSync} from 'node:fs';
import {createRequire} from 'node:module';
import {Server} from 'node:net';
import path from 'node:path';
import {reserveBrokerStartup,startupReservationDeadline} from '../broker/broker-startup.js';
import type {CustodyOffer,CustodySeal,ParkedCustody} from '../broker/broker-custody.js';
import {custodyCall,SuccessorCustody} from '../broker/custody-client.js';
import {CustodyHolder} from '../broker/custody-holder.js';
import {custodyAddress,custodyDeadlines,CUSTODY_MANIFEST_ENTRY,CUSTODY_PROTOCOL} from '../broker/custody-protocol.js';
import {managedMarker} from '../install/installation.js';
import {ensureHome} from '../ipc/home.js';
import {connectLocalRpc} from '../ipc/ipc.js';
import {processIdentity,probeProcesses} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {delay} from '../shared/time.js';
import {temporary} from './support/temporary.js';
import {ROOM_SCHEMA_MANIFEST_ENTRY} from '../shared/room-schema-version.js';

const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const buildId='0.1.1-123456789abc';
const rows:CustodyOffer[]=['a','b','c'].map((id,index)=>({id,groupId:index===2?'second':'first',memberId:id,sessionId:id,address:'test',epoch:'epoch',runtimeId:'runtime',pid:42,procStart:'native'}));

async function stoppedChild(t:TestContext){
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
  const ended=once(child,'close');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await ended;});
  return{child,identity:await processIdentity(child.pid!),ended};
}

async function preparationFixture(t:TestContext,seal:(cutover:CustodySeal)=>Promise<ParkedCustody>,updaterChild=false,roomLedger=false){
  const home=temporary(t),directory=path.join(home,'runtime',buildId),expected={pid:2147483646,startedAt:'predecessor'};
  await ensureHome(home);mkdirSync(directory,{recursive:true});mkdirSync(path.join(home,'bin'));
  const owner=managedMarker(home);
  atomicJson(path.join(home,'bin','runtime.json'),{owner,buildId,directory});
  atomicJson(path.join(directory,'.nxbridge-runtime.json'),{owner,buildId});
  atomicJson(path.join(directory,'publish.json'),{owner:'nxbridge-publish-v1',buildId,version:'0.1.1',files:{[CUSTODY_MANIFEST_ENTRY]:'fixture'}});
  const updaterRun=updaterChild?await stoppedChild(t):undefined,updater=updaterRun?.identity??await processIdentity(process.pid),reservation=await reserveBrokerStartup(home,updater);
  t.after(reservation);
  const endings:boolean[]=[];
  const holder=new CustodyHolder(home,expected,seal,()=>endings.push(true),roomLedger);
  t.after(()=>holder.close());
  const request={protocol:CUSTODY_PROTOCOL,expected,updater,buildId,startupToken:reservation.token};
  return{home,directory,holder,endings,reservation,request,updaterRun};
}

async function fixture(t:TestContext,seal:(cutover:CustodySeal)=>Promise<ParkedCustody>,updaterChild=false){
  const f=await preparationFixture(t,seal,updaterChild),descriptor=await f.holder.prepare(f.request),{deadline}=custodyDeadlines(descriptor.expiresAt);
  return{...f,descriptor,deadline,call:<T>(method:Parameters<typeof custodyCall>[2])=>custodyCall<T>(f.home,descriptor,method,deadline)};
}

const eventually=async(check:()=>boolean)=>{
  const deadline=performance.now()+3500;
  while(!check()){if(performance.now()>deadline)assert.fail('交接端点没有结束');await delay(25);}
};

test('准备阶段逐项返回固定拒绝原因，令牌和请求正文不进入错误',async t=>{
  const f=await preparationFixture(t,async()=>{assert.fail('拒绝准备时不能封存');});
  const refused=(request:unknown,message:string)=>assert.rejects(f.holder.prepare(request),error=>{
    assert.equal((error as {code:string}).code,'handoff_rejected');
    assert.equal((error as Error).message,'旧版后台服务拒绝了交接：'+message);
    assert.ok(!(error as Error).message.includes(f.reservation.token));return true;
  });
  await refused({...f.request,protocol:'invalid',secret:f.reservation.token},'交接请求的内容不对');
  await refused({...f.request,expected:{...f.request.expected,startedAt:'changed'}},'准备期间正在运行的后台服务已经换了一代');
  atomicJson(path.join(f.home,'setup-state.json'),{disabled:true});
  await refused(f.request,'nxbridge 安装当前处于停用状态（例如正在卸载）');
  atomicJson(path.join(f.home,'setup-state.json'),{disabled:false});
  await refused({...f.request,buildId:'0.1.1-ffffffffffff'},'准备期间已安装的版本又被改动了（可能同时在运行另一次更新）');
  atomicJson(path.join(f.directory,'publish.json'),{owner:'nxbridge-publish-v1',buildId,version:'0.1.1',files:{}});
  await refused(f.request,'新版不支持和正在运行的后台服务交接');
  atomicJson(path.join(f.directory,'.nxbridge-runtime.json'),{owner:'unowned',buildId});
  await refused(f.request,'没法确认新版文件属于这次安装');
});

test('已有房间账本的协调器拒绝把写入权交给只支持旧账本的包',async t=>{
  const f=await preparationFixture(t,async()=>assert.fail('不兼容的候选包不能封存'),false,true);
  await assert.rejects(f.holder.prepare(f.request),{code:'handoff_rejected',handoffReason:'candidate_unsupported'});
  assert.equal(f.holder.inProgress,false);
  atomicJson(path.join(f.directory,'publish.json'),{owner:'nxbridge-publish-v1',buildId,version:'0.1.1',
    files:{[CUSTODY_MANIFEST_ENTRY]:'fixture',[ROOM_SCHEMA_MANIFEST_ENTRY]:'fixture'}});
  const descriptor=await f.holder.prepare(f.request);
  assert.equal(descriptor.buildId,buildId);
});

test('监听期间预约已释放时不发布准备凭据，也不阻塞下一次交接',async t=>{
  const f=await preparationFixture(t,async()=>assert.fail('旧预约不能封存'));
  const listen=Server.prototype.listen;
  const releasing=t.mock.method(Server.prototype,'listen',function(this:Server,...args:Parameters<Server['listen']>){
    const db=new DatabaseSync(path.join(f.home,'run','broker-startup.db'));
    try{db.prepare('DELETE FROM reservation WHERE token=?').run(f.reservation.token);}finally{db.close();}
    return Reflect.apply(listen,this,args);
  });
  await assert.rejects(f.holder.prepare(f.request),{code:'broker_reservation_lost'});
  releasing.mock.restore();
  assert.equal(f.holder.inProgress,false);
  const next=await reserveBrokerStartup(f.home,f.request.updater);t.after(next);
  const descriptor=await f.holder.prepare({...f.request,startupToken:next.token});
  assert.deepEqual(await custodyCall(f.home,descriptor,'status',custodyDeadlines(descriptor.expiresAt).deadline),{phase:'prepared',offered:0});
});

for(const unlock of [true,false])test(unlock?'等到短暂的预约排他锁释放后发布准备凭据':'预约排他锁超过等待期限时关闭未发布的端点',async t=>{
  const f=await preparationFixture(t,async()=>assert.fail('准备期间不能封存'));
  const lock=new DatabaseSync(path.join(f.home,'run','broker-startup.db'));
  const clock=performance.now.bind(performance);
  let observedAt:number|undefined,server:Server|undefined;
  t.mock.method(performance,'now',()=>observedAt??clock());
  const listen=Server.prototype.listen;
  const mocked=t.mock.method(Server.prototype,'listen',function(this:Server,...args:Parameters<Server['listen']>){
    server=this;
    this.once('listening',()=>{
      observedAt=clock();lock.exec('BEGIN EXCLUSIVE');

      setImmediate(()=>{if(unlock)lock.exec('ROLLBACK');else observedAt!+=250;});
    });
    return Reflect.apply(listen,this,args);
  });
  try{
    const prepared=f.holder.prepare(f.request);
    if(unlock){
      const descriptor=await prepared;
      assert.deepEqual(await custodyCall(f.home,descriptor,'status',custodyDeadlines(descriptor.expiresAt).deadline),{phase:'prepared',offered:0});
    }else{
      await assert.rejects(prepared,{code:'broker_reservation_lost'});
      assert.equal(server?.listening,false);assert.equal(f.holder.inProgress,false);
    }
  }finally{
    mocked.mock.restore();
    if(lock.isTransaction)lock.exec('ROLLBACK');lock.close();
  }
});

test('没有认领准备回执的更新方释放预约后，即使进程仍存活也回收端点',async t=>{
  const f=await fixture(t,async()=>assert.fail('未封存的交接不能停止服务'));
  await f.reservation();
  const next=await reserveBrokerStartup(f.home,f.request.updater);t.after(next);
  await eventually(()=>!f.holder.inProgress);
  await assert.rejects(f.call('status'));
  assert.deepEqual(f.endings,[]);
  const descriptor=await f.holder.prepare({...f.request,startupToken:next.token});
  assert.notEqual(descriptor.ticket,f.descriptor.ticket);
});

test('更新方释放预约只回收准备中的端点，排空、封存和已封存继续处理',async t=>{
  let draining!:()=>void,sealing!:()=>void,allowCommit!:()=>void,allowSeal!:()=>void;
  const drainStarted=new Promise<void>(resolve=>{draining=resolve;}),sealStarted=new Promise<void>(resolve=>{sealing=resolve;});
  const commitGate=new Promise<void>(resolve=>{allowCommit=resolve;}),sealGate=new Promise<void>(resolve=>{allowSeal=resolve;});
  const f=await preparationFixture(t,async({commit})=>{
    draining();await commitGate;commit();sealing();await sealGate;
    return{offers:rows,live:()=>true,release:()=>{},close:()=>{}};
  });
  t.mock.timers.enable({apis:['setTimeout']});
  const descriptor=await f.holder.prepare(f.request),{deadline}=custodyDeadlines(descriptor.expiresAt);
  const seal=custodyCall(f.home,descriptor,'seal',deadline,15000);
  const earlySeal=seal.then(()=>assert.fail('测试放行前不能完成封存'));
  const stays=async(phase:string,offered:number)=>{
    t.mock.timers.tick(2000);

    const {pid,startedAt}=f.request.updater;
    await probeProcesses([{pid,procStart:startedAt}],1000);
    assert.deepEqual(await custodyCall(f.home,descriptor,'status',deadline),{phase,offered});
  };
  try{
    await Promise.race([drainStarted,earlySeal]);
    await f.reservation();
    await stays('draining',0);
    allowCommit();await Promise.race([sealStarted,earlySeal]);
    await stays('sealing',0);
  }finally{allowCommit();allowSeal();}
  await seal;
  await stays('sealed',rows.length);
  assert.deepEqual(f.endings,[]);
});

test('交接凭据仅可认领一次，整组回执释放物理连接并支持同连接重复确认',async t=>{
  const release:string[]=[],offers=rows.map((row,index)=>index===0?{...row,profileFailureCode:'restart_profile_pending_tail'}:row);let seals=0,closed=0;
  const f=await fixture(t,async({commit})=>{
    seals++;commit();return{offers,live:id=>rows.some(row=>row.id===id)&&!release.includes(id),release:id=>{release.push(id);},close:()=>{closed++;}};
  });
  const address=custodyAddress(f.home,f.descriptor.updateId);
  if(process.platform!=='win32'){
    assert.ok(Buffer.byteLength(address)<100);assert.equal(statSync(address).mode&0o777,0o600);
  }
  assert.ok(f.descriptor.expiresAt<=await startupReservationDeadline(f.home,f.reservation.token,f.request.updater));
  assert.ok(f.descriptor.expiresAt-Date.now()<=45000);
  const denied=await connectLocalRpc(address,'0'.repeat(64),1000);
  try{await assert.rejects(denied.request('status'),{code:'disconnected'});}finally{denied.close();}
  assert.equal(seals,0);
  assert.deepEqual(await f.call('seal'),{phase:'sealed',offered:3});
  await assert.rejects(f.call('seal'),{code:'handoff_rejected'});
  const {identity}=await stoppedChild(t);
  const acquisition=await SuccessorCustody.claim(f.home,f.descriptor,identity);
  assert.ok(acquisition);t.after(()=>acquisition.close());
  assert.deepEqual(acquisition.offers,offers,'私有 RPC 保留可选诊断字段，旧行也无需补字段');
  assert.equal(await SuccessorCustody.claim(f.home,f.descriptor,identity),undefined);
  await assert.rejects(f.call('abort'),{code:'handoff_rejected'});
  assert.equal(await acquisition.verify('a'),true);
  await assert.rejects(acquisition.resolve(['a'],'transferred'),{code:'handoff_rejected'});
  assert.deepEqual(release,[]);
  await acquisition.resolve(['a','b'],'transferred');await acquisition.resolve(['a','b'],'transferred');
  await acquisition.resolve(['c'],'held');
  assert.deepEqual(acquisition.result,{used:true,transferred:2,held:1});assert.deepEqual(release,['a','b','c']);
  assert.equal(await acquisition.verify('a'),false);
  await assert.rejects(acquisition.resolve(['a','b'],'held'),{code:'handoff_rejected'});
  acquisition.close();await eventually(()=>closed===1&&f.endings.length===1);
  if(process.platform!=='win32')assert.equal(existsSync(address),false);
});

test('排空连接意外断开时撤销排空，同一个服务可重新提供交接',async t=>{
  let attempts=0;let entered!:()=>void,returned!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),aborted=new Promise<void>(resolve=>{returned=resolve;});
  const f=await fixture(t,async({signal,commit})=>{
    if(++attempts===1){entered();await once(signal,'abort');returned();throw Error('撤销排空');}
    commit();return{offers:[],live:()=>false,release:()=>{},close:()=>{}};
  });
  const rpc=await connectLocalRpc(custodyAddress(f.home,f.descriptor.updateId),f.descriptor.ticket,1000);
  const pending=assert.rejects(rpc.request('seal'),{code:'disconnected'});
  await started;rpc.close();await pending;await aborted;
  await delay(100);
  assert.deepEqual(f.endings,[]);
  const next=await f.holder.prepare(f.request);assert.notEqual(next.ticket,f.descriptor.ticket);
  assert.deepEqual(await custodyCall(f.home,next,'seal',custodyDeadlines(next.expiresAt).deadline),{phase:'sealed',offered:0});
});

test('预约者在封存后退出时关闭未被认领的订阅',async t=>{
  let closed=false;
  const f=await fixture(t,async({commit})=>{
    commit();return{offers:rows,live:()=>true,release:()=>{},close:()=>{closed=true;}};
  },true);
  await f.call('seal');
  f.updaterRun!.child.kill();await f.updaterRun!.ended;
  await eventually(()=>closed&&f.endings.length===1);
  await assert.rejects(f.call('status'));
});

test('认领后的预约者退出不打断交接，接班进程退出才释放剩余订阅',async t=>{
  let closed=false;
  const f=await fixture(t,async({commit})=>{
    commit();return{offers:rows,live:()=>true,release:()=>{},close:()=>{closed=true;}};
  },true);
  await f.call('seal');
  const next=await stoppedChild(t),acquisition=await SuccessorCustody.claim(f.home,f.descriptor,next.identity);
  assert.ok(acquisition);t.after(()=>acquisition.close());
  f.updaterRun!.child.kill();await f.updaterRun!.ended;
  assert.equal(await acquisition.verify('a'),true);

  const disconnected=once(acquisition.signal,'abort',{signal:AbortSignal.timeout(3500)});
  next.child.kill();
  await Promise.all([next.ended,eventually(()=>closed&&f.endings.length===1),disconnected]);
  assert.equal(acquisition.signal.aborted,true);
});
