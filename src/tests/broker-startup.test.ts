import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync } from 'node:fs';
import { reserveBrokerStartup, startupHeldElsewhere, startupReservationNoticeObserver, withBrokerStartup, assertStartupReservation, currentStartupToken, BROKER_STARTUP_LEASE_MS } from '../broker/broker-startup.js';
import { createRequire } from 'node:module';
import path from 'node:path';
import { processIdentity, liveProcess } from '../process/process.js';
import { differentGeneration } from './support/process-generation.js';
import {delay} from '../shared/time.js';
import { temporary, temporaryDirectory } from './support/temporary.js';
import { ensureHome } from '../ipc/home.js';
import { connectBroker, listenBroker, listenWorkerSocket } from '../ipc/ipc.js';
import {CUSTODY_PROTOCOL} from '../broker/custody-protocol.js';

test('生命周期服务在预约期间同时需要令牌与来源，预约释放后允许原持锁者恢复',async t=>{
  const home=temporary(t),owner=await processIdentity(process.pid),release=await reserveBrokerStartup(home,owner);t.after(release);
  assert.equal(await withBrokerStartup(home,[owner],async()=>true,undefined,true),undefined);
  assert.equal(await withBrokerStartup(home,[],async()=>true,release.token,true),undefined);
  assert.equal(await withBrokerStartup(home,[owner],async()=>true,release.token,true),true);
  await release();
  assert.equal(await withBrokerStartup(home,[owner],async()=>true,release.token),undefined,'首次交接不能沿用已释放的预约');
  assert.equal(await withBrokerStartup(home,[owner],async()=>true,release.token,true),true);
});

test('封存后的启动凭据不能借用同一更新者的另一轮预约',async t=>{
  const home=temporary(t),updater=await processIdentity(process.pid),first=await reserveBrokerStartup(home,updater);
  t.after(first);
  const descriptor={protocol:CUSTODY_PROTOCOL,updater,expected:{pid:1,startedAt:'old'},buildId:'0.1.2-123456789abc',
    updateId:'a'.repeat(16),ticket:'b'.repeat(64),expiresAt:Date.now()+30000} as const;
  const custody={descriptor,startupToken:first.token},lost={code:'broker_reservation_lost'};
  assert.equal(await currentStartupToken(home,custody),first.token);
  await assert.rejects(currentStartupToken(home,{...custody,descriptor:{...descriptor,expiresAt:Date.now()}}),lost);
  await assert.rejects(currentStartupToken(home,{...custody,descriptor:{...descriptor,updater:{...updater,startedAt:'changed'}}}),lost);
  await first();
  const next=await reserveBrokerStartup(home,updater);t.after(next);
  await assert.rejects(currentStartupToken(home,custody),lost);
  assert.equal(await currentStartupToken(home),next.token);
});

test('提示只观察本安装未到期的预约，从缺失到释放都不改变预约',async t=>{
  const home=temporary(t),other=temporary(t),owner=await processIdentity(process.pid),pending=startupReservationNoticeObserver(home);
  assert.equal(pending(),false);
  assert.equal(existsSync(path.join(home,'run','broker-startup.db')),false);
  const release=await reserveBrokerStartup(home,owner);t.after(release);
  assert.equal(pending(),true);
  assert.equal(startupReservationNoticeObserver(other)(),false);
  await release();
  assert.equal(pending(),false);
  const crash=await reserveBrokerStartup(home,owner);t.after(crash);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  t.mock.timers.tick(BROKER_STARTUP_LEASE_MS+1);
  assert.equal(pending(),false);

  const now=performance.now(),clock=t.mock.method(performance,'now',()=>now);
  try{await assert.rejects(crash.assertCurrent(now+1000),{code:'broker_reservation_lost'});}
  finally{clock.mock.restore();}
});

test('连续读不到预约只暂缓一个期限，实际读到预约后才重新计算',async t=>{
  const home=temporary(t),owner=await processIdentity(process.pid),release=await reserveBrokerStartup(home,owner);
  t.after(release);
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const lock=new DatabaseSync(path.join(home,'run','broker-startup.db'));
  const pending=startupReservationNoticeObserver(home);
  let now=100;
  t.mock.method(performance,'now',()=>now);
  try{
    lock.exec('BEGIN EXCLUSIVE');
    assert.equal(pending(),true);
    now+=BROKER_STARTUP_LEASE_MS-1;assert.equal(pending(),true);
    now++;assert.equal(pending(),false);
    now+=BROKER_STARTUP_LEASE_MS;assert.equal(pending(),false);
    lock.exec('ROLLBACK');
    assert.equal(pending(),true);
    lock.exec('BEGIN EXCLUSIVE');
    assert.equal(pending(),true);
  }finally{if(lock.isTransaction)lock.exec('ROLLBACK');lock.close();}
});

test('外部预约只允许对应调用方启动，重复释放不会清除后来的预约',async t=>{
  const home=temporary(t),owner=await processIdentity(process.pid),release=await reserveBrokerStartup(home,owner);
  t.after(release);
  let starts=0;
  assert.equal(await withBrokerStartup(home,[],async()=>++starts),undefined);
  assert.equal(await withBrokerStartup(home,[owner],async()=>++starts),1);
  await assert.rejects(reserveBrokerStartup(home,owner),{code:'broker_start_pending'});
  await release();
  const later=await reserveBrokerStartup(home,owner);t.after(later);
  await release();
  assert.equal(await withBrokerStartup(home,[],async()=>++starts),undefined);
  await later();
  assert.equal(await withBrokerStartup(home,[],async()=>++starts),2);
});

test('预约与端点绑定互斥，已核验的竞争启动必须先完成绑定才能开始交接',async t=>{
  const home=temporary(t),owner=await processIdentity(process.pid);
  let entered!:()=>void,finish!:()=>void;
  const ready=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>finish=resolve);
  const startup=withBrokerStartup(home,[],async()=>{entered();await gate;return 'bound';});
  await ready;
  let reserved=false;
  const pending=reserveBrokerStartup(home,owner).then(release=>{reserved=true;return release;});
  try{await delay(100);assert.equal(reserved,false);}
  finally{finish();}
  assert.equal(await startup,'bound');
  const release=await pending;t.after(release);
  assert.equal(await withBrokerStartup(home,[],async()=>true),undefined);
});

for(const legacy of [false,true])test(legacy?'Linux 协调器释放绑定事务后，worker 才接管旧版崩溃地址':
  '协调器释放绑定事务后，新代 worker 使用独立地址并保留旧版崩溃入口',
  {skip:process.platform==='win32'||legacy&&process.platform!=='linux'},async t=>{
  const temp=temporaryDirectory('/tmp'),home=temp.directory;
  await ensureHome(home);
  const previousAddress=path.join(home,'run','cc-0000000000000000.sock');
  const address=legacy?previousAddress:path.join(home,'run','cc-1111111111111111.sock');
  const old=spawn(process.execPath,['-e',"require('node:net').createServer().listen(process.argv[1],()=>console.log('ready'))",previousAddress],{stdio:['ignore','pipe','ignore']});
  const closed=once(old,'close');
  let broker:Awaited<ReturnType<typeof listenBroker>>|undefined,worker:Awaited<ReturnType<typeof listenWorkerSocket>>|undefined;
  t.after(async()=>{if(old.exitCode===null&&old.signalCode===null)old.kill('SIGKILL');await closed;await worker?.close();await broker?.close();await temp.cleanup();});
  await Promise.race([once(old.stdout,'data'),closed.then(()=>{throw new Error('自有旧 worker 提前退出');})]);
  old.kill('SIGKILL');await closed;
  const stale=lstatSync(previousAddress,{bigint:true});
  assert.ok(stale.isSocket());

  let entered!:()=>void,release!:()=>void;
  const bound=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
  const startup=withBrokerStartup(home,[],async()=>{
    broker=await listenBroker(home,async()=>({role:'broker'}));
    entered();await gate;
  });
  await Promise.race([bound,startup]);
  const pending=listenWorkerSocket(home,async()=>({role:'worker'}),address).then(server=>{worker=server;});
  try{
    await delay(100);
    assert.equal(worker,undefined);
    assert.equal(lstatSync(previousAddress,{bigint:true}).ino,stale.ino);
  }finally{release();}
  await Promise.all([startup,pending]);
  if(!legacy)assert.equal(lstatSync(previousAddress,{bigint:true}).ino,stale.ino,'新代入口不接管旧代套接字');
  await assert.rejects(listenWorkerSocket(home,async()=>({}),address),{code:'already_running'});
  for(const [endpoint,role] of [[undefined,'broker'],[address,'worker']]){
    const rpc=await connectBroker(home,1000,endpoint);
    try{assert.deepEqual(await rpc.request('ping',{}),{role});}finally{rpc.close();}
  }
});

test('已有读取事务阻塞提交时等待其释放，不泄漏原始 SQLite busy 错误',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,owner=await processIdentity(process.pid),{DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  await withBrokerStartup(home,[],async()=>true);
  const reader=new DatabaseSync(path.join(home,'run','broker-startup.db'));t.after(async()=>{reader.close();await temp.cleanup();});
  reader.exec('BEGIN');reader.prepare('SELECT * FROM reservation').all();let finished=false;
  const pending=reserveBrokerStartup(home,owner).then(value=>{finished=true;return value;});
  try{await delay(120);assert.equal(finished,false);}finally{reader.exec('ROLLBACK');}
  const release=await pending;t.after(release);await release.assertCurrent();
});

test('读取事务在等待截止后释放时，迟到的预约提交回滚且不留下令牌',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,owner=await processIdentity(process.pid),{DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  await withBrokerStartup(home,[],async()=>true);
  const reader=new DatabaseSync(path.join(home,'run','broker-startup.db'));
  t.after(async()=>{reader.close();await temp.cleanup();});
  reader.exec('BEGIN');reader.prepare('SELECT * FROM reservation').all();
  let now=100,blocked=false,release:Awaited<ReturnType<typeof reserveBrokerStartup>>|undefined;
  const deadline=now+1000,exec=DatabaseSync.prototype.exec;
  t.mock.method(performance,'now',()=>now);
  t.mock.method(DatabaseSync.prototype,'exec',function(this:InstanceType<typeof DatabaseSync>,sql:string){
    try{return exec.call(this,sql);}
    catch(error){
      if(sql==='COMMIT'&&(error as {errcode?:number}).errcode===5&&!blocked){
        blocked=true;

        queueMicrotask(()=>{now=deadline+1;reader.exec('ROLLBACK');});
      }
      throw error;
    }
  });
  try{
    await assert.rejects(reserveBrokerStartup(home,owner,deadline).then(value=>{release=value;}),{code:'broker_startup_busy'});
    assert.equal(blocked,true);
    assert.equal(reader.prepare('SELECT token FROM reservation').get(),undefined);
    await assert.rejects(currentStartupToken(home),{code:'broker_reservation_lost'});
  }finally{if(reader.isTransaction)reader.exec('ROLLBACK');await release?.();}
});

test('过期记录先提交清理再绑定端点，绑定后的读取者不会阻塞只读提交',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,owner=await processIdentity(process.pid),{DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const release=await reserveBrokerStartup(home,owner);await release();
  const reader=new DatabaseSync(path.join(home,'run','broker-startup.db')),after=new DatabaseSync(path.join(home,'run','broker-startup.db'));t.after(async()=>{reader.close();after.close();await temp.cleanup();});
  reader.prepare('INSERT INTO reservation VALUES(1,?,?,?,?)').run(owner.pid,owner.startedAt,'expired',Date.now()-1);
  reader.exec('BEGIN');reader.prepare('SELECT * FROM reservation').all();let starts=0;
  const pending=withBrokerStartup(home,[],async()=>{starts++;after.exec('BEGIN');after.prepare('SELECT * FROM reservation').all();return 'bound';});
  try{await delay(120);assert.equal(starts,0);}finally{reader.exec('ROLLBACK');}
  try{assert.equal(await pending,'bound');assert.equal(starts,1);}finally{if(after.isTransaction)after.exec('ROLLBACK');}
});

test('写入者崩溃遗留热日志时，读取预约先自动回滚日志再正常接手',async t=>{
  const home=temporary(t),owner=await processIdentity(process.pid),{DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const release=await reserveBrokerStartup(home,owner);await release();const file=path.join(home,'run','broker-startup.db');
  const seed=new DatabaseSync(file);seed.exec('CREATE TABLE spill(value BLOB)');seed.close();
  const script=`import{DatabaseSync}from'node:sqlite';const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA cache_size=10;BEGIN IMMEDIATE');db.prepare('INSERT INTO reservation VALUES(1,?,?,?,?)').run(process.pid,'torn','uncommitted',Date.now()+120000);const insert=db.prepare('INSERT INTO spill VALUES(?)');for(let i=0;i<100;i++)insert.run(Buffer.alloc(16384));console.log('ready');setInterval(()=>{},1000);`;
  const child=spawn(process.execPath,['--no-warnings','--input-type=module','-e',script,file],{windowsHide:true,stdio:['ignore','pipe','pipe']}),closed=once(child,'close');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;});
  await new Promise<void>((resolve,reject)=>{child.stdout.once('data',()=>resolve());child.once('error',reject);child.once('exit',()=>reject(Error('热日志写入进程提前退出')));});
  child.kill();await closed;assert.equal(existsSync(file+'-journal'),true);
  assert.equal(await startupHeldElsewhere(home),false);
  const fresh=await reserveBrokerStartup(home,owner);t.after(fresh);await fresh.assertCurrent();
  const db=new DatabaseSync(file);try{assert.equal(Number(db.prepare('SELECT count(*) AS n FROM spill').get()!.n),0);}finally{db.close();}
});

test('预约调用方崩溃后自动允许启动，无需删除状态文件',async t=>{
  const home=temporary(t),moduleUrl=new URL('../broker/broker-startup.js',import.meta.url).href;
  const script=`import{reserveBrokerStartup}from${JSON.stringify(moduleUrl)};import{processIdentity}from${JSON.stringify(new URL('../process/process.js',import.meta.url).href)};await reserveBrokerStartup(process.argv[1],await processIdentity(process.pid));console.log('ready');setInterval(()=>{},1000);`;
  const child=spawn(process.execPath,['--no-warnings','--input-type=module','-e',script,home],{windowsHide:true,stdio:['ignore','pipe','pipe']}),closed=once(child,'close');
  t.after(async()=>{if(child.pid&&liveProcess(child.pid))child.kill();await closed;});
  await new Promise<void>((resolve,reject)=>{child.stdout.once('data',()=>resolve());child.once('error',reject);child.once('exit',()=>reject(Error('隔离预约进程提前退出')));});
  assert.equal(await withBrokerStartup(home,[],async()=>true),undefined);
  assert.equal(await startupHeldElsewhere(home),true);
  child.kill();await closed;
  assert.equal(await startupHeldElsewhere(home),false);
  assert.equal(await withBrokerStartup(home,[],async()=>true),true);
  const release=await reserveBrokerStartup(home,await processIdentity(process.pid));await release();
});

test('释放预约不重新创建已经清理的状态目录',async()=>{
  const temp=temporaryDirectory();
  try{
    const release=await reserveBrokerStartup(temp.directory,await processIdentity(process.pid));
    await temp.cleanup();await release();
    assert.equal(existsSync(temp.directory),false);
  }finally{await temp.cleanup();}
});

test('本进程释放失败遗留的预约可由自身收回，进行中的预约仍互斥',async t=>{
  const home=temporary(t),owner=await processIdentity(process.pid);
  assert.equal(await startupHeldElsewhere(home),false);
  const release=await reserveBrokerStartup(home,owner);
  assert.equal(await startupHeldElsewhere(home),true);
  await assert.rejects(reserveBrokerStartup(home,owner),{code:'broker_start_pending'});
  await release();
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db=new DatabaseSync(path.join(home,'run','broker-startup.db'));
  try{db.prepare('INSERT OR REPLACE INTO reservation(slot,pid,generation,token) VALUES(1,?,?,?)').run(owner.pid,owner.startedAt,'leaked');}finally{db.close();}
  assert.equal(await startupHeldElsewhere(home),false);
  assert.equal(await withBrokerStartup(home,[],async()=>true),undefined);
  const again=await reserveBrokerStartup(home,owner);
  assert.equal(await startupHeldElsewhere(home),true);
  await again();
  assert.equal(await withBrokerStartup(home,[],async()=>true),true);
});

test('存活所有者的预约到期后可接手，旧令牌不能绑定、交接或清除新预约',async t=>{
  const home=temporary(t),owner=await processIdentity(process.pid);t.mock.timers.enable({apis:['Date'],now:1000000});
  const old=await reserveBrokerStartup(home,owner);t.after(old);assert.equal(await currentStartupToken(home),old.token);
  t.mock.timers.tick(BROKER_STARTUP_LEASE_MS+1);assert.equal(await startupHeldElsewhere(home),false);
  const fresh=await reserveBrokerStartup(home,owner);t.after(fresh);
  let started=0;assert.equal(await withBrokerStartup(home,[owner],async()=>++started,old.token),undefined);
  await assert.rejects(old.assertCurrent(),{code:'broker_reservation_lost'});await assert.rejects(assertStartupReservation(home),{code:'broker_reservation_lost'});
  await old();await fresh.assertCurrent();assert.equal(await withBrokerStartup(home,[owner],async()=>++started,fresh.token),1);assert.equal(started,1);
});

test('旧格式活进程预约只获得一次固定宽限，多次检查不续期并能由新版接手',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,owner=await processIdentity(process.pid),{DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const release=await reserveBrokerStartup(home,owner);await release();
  const db=new DatabaseSync(path.join(home,'run','broker-startup.db'));t.after(async()=>{db.close();t.mock.timers.reset();await temp.cleanup();});
  db.exec('DROP TABLE reservation;CREATE TABLE reservation(slot INTEGER PRIMARY KEY,pid INTEGER,generation TEXT,token TEXT)');
  db.prepare('INSERT INTO reservation VALUES(1,?,?,?)').run(owner.pid,owner.startedAt,'old-runtime-token');
  t.mock.timers.enable({apis:['Date'],now:1000000});
  assert.equal(await withBrokerStartup(home,[],async()=>true),undefined);
  const expiry=Number(db.prepare('SELECT expires_at FROM reservation').get()!.expires_at);assert.equal(expiry,1000000+BROKER_STARTUP_LEASE_MS);
  t.mock.timers.tick(10000);assert.equal(await withBrokerStartup(home,[],async()=>true),undefined);
  assert.equal(Number(db.prepare('SELECT expires_at FROM reservation').get()!.expires_at),expiry);
  t.mock.timers.tick(BROKER_STARTUP_LEASE_MS);const fresh=await reserveBrokerStartup(home,owner);t.after(fresh);
  assert.notEqual(fresh.token,'old-runtime-token');await fresh.assertCurrent();
});

test('预约方的 PID 被复用后，预检和正式启动均不必等待旧预约到期',async t=>{
  const home=temporary(t),self=await processIdentity(process.pid);

  const release=await reserveBrokerStartup(home,self);await release();
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  for(const {pid,startedAt} of [await processIdentity(process.ppid),self]){
    const db=new DatabaseSync(path.join(home,'run','broker-startup.db'));
    try{db.prepare('INSERT INTO reservation VALUES(1,?,?,?,?)').run(pid,differentGeneration(startedAt),'crashed',Date.now()+BROKER_STARTUP_LEASE_MS);}
    finally{db.close();}
    assert.equal(await startupHeldElsewhere(home),false);
    const fresh=await reserveBrokerStartup(home,self);
    try{await fresh.assertCurrent();}finally{await fresh();}
  }
});

test('所有者身份未知时视为持有，旧格式仍只得到一次固定宽限',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,owner=await processIdentity(process.pid),{DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const release=await reserveBrokerStartup(home,owner);await release();const db=new DatabaseSync(path.join(home,'run','broker-startup.db'));
  t.after(async()=>{db.close();t.mock.timers.reset();await temp.cleanup();});
  db.prepare('INSERT INTO reservation VALUES(1,?,?,?,0)').run(owner.pid,'unverified-generation','legacy-unknown');
  t.mock.timers.enable({apis:['Date'],now:1000000});
  await assert.rejects(reserveBrokerStartup(home,owner),{code:'broker_start_pending'});
  const expiry=db.prepare('SELECT expires_at FROM reservation').get()!.expires_at;assert.equal(expiry,1000000+BROKER_STARTUP_LEASE_MS);
  t.mock.timers.tick(1000);assert.equal(await withBrokerStartup(home,[],async()=>true),undefined);assert.equal(db.prepare('SELECT expires_at FROM reservation').get()!.expires_at,expiry);
});

test('原生代次查询等待期间不占 SQLite 写锁，旧结果不能覆盖已变更的预约',async t=>{
  const home=temporary(t),owner=await processIdentity(process.pid),release=await reserveBrokerStartup(home,owner);t.after(release);
  const pending=withBrokerStartup(home,[owner],async()=>true,release.token);
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite'),db=new DatabaseSync(path.join(home,'run','broker-startup.db'),{timeout:0});
  try{db.exec('BEGIN IMMEDIATE');db.prepare('UPDATE reservation SET token=?').run('replacement-token');db.exec('COMMIT');}finally{db.close();}
  assert.equal(await pending,undefined);
});

test('新版接手旧运行时的过期预约，不结束旧所有者，也不允许其迟到子进程绑定',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,moduleUrl=new URL('../broker/broker-startup.js',import.meta.url).href;
  const script=`import{reserveBrokerStartup}from${JSON.stringify(moduleUrl)};import{processIdentity}from${JSON.stringify(new URL('../process/process.js',import.meta.url).href)};await reserveBrokerStartup(process.argv[1],await processIdentity(process.pid));console.log('ready');setInterval(()=>{},1000);`;
  const child=spawn(process.execPath,['--no-warnings','--input-type=module','-e',script,home],{windowsHide:true,stdio:['ignore','pipe','pipe']}),closed=once(child,'close');let fresh:Awaited<ReturnType<typeof reserveBrokerStartup>>|undefined;
  t.after(async()=>{if(child.pid&&liveProcess(child.pid))child.kill();await closed;await fresh?.();await temp.cleanup();});
  await new Promise<void>((resolve,reject)=>{child.stdout.once('data',()=>resolve());child.once('error',reject);child.once('exit',()=>reject(Error('旧预约所有者提前退出')));});
  const oldOwner=await processIdentity(child.pid!),{DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite'),db=new DatabaseSync(path.join(home,'run','broker-startup.db'));
  try{
    db.exec('UPDATE reservation SET expires_at=0');await assert.rejects(reserveBrokerStartup(home,await processIdentity(process.pid)),{code:'broker_start_pending'});
    assert.ok(Number(db.prepare('SELECT expires_at FROM reservation').get()!.expires_at)>Date.now());
    db.prepare('UPDATE reservation SET expires_at=?').run(Date.now()-1);fresh=await reserveBrokerStartup(home,await processIdentity(process.pid));
  }finally{db.close();}
  assert.equal(liveProcess(child.pid!),true);assert.equal(await withBrokerStartup(home,[oldOwner],async()=>true),undefined);await fresh!.assertCurrent();
});
