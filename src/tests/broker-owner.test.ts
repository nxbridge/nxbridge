import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,lstatSync,renameSync} from 'node:fs';
import path from 'node:path';
import {acquireBrokerOwner,probeBrokerOwner,brokerOwnerFile,withBrokerOwnerGuard} from '../broker/broker-owner.js';
import {temporaryDirectory} from './support/temporary.js';
import type {TestContext} from 'node:test';

const moduleUrl=new URL('../broker/broker-owner.js',import.meta.url).href;
function fixture(t:TestContext){
  const temp=temporaryDirectory(),cleanup:(()=>unknown|Promise<unknown>)[]=[];
  t.after(async()=>{try{for(const work of cleanup.reverse())await work();}finally{await temp.cleanup();}});
  return{home:temp.directory,dispose:(work:()=>unknown|Promise<unknown>)=>{cleanup.push(work);}};
}
async function ownerChild(home:string,dispose:ReturnType<typeof fixture>['dispose']):Promise<ChildProcessWithoutNullStreams>{
  const script=`import{acquireBrokerOwner}from${JSON.stringify(moduleUrl)};await acquireBrokerOwner(process.argv[1]);globalThis.gc();console.log('ready');setInterval(()=>{},1000);`;
  const child=spawn(process.execPath,['--no-warnings','--expose-gc','--input-type=module','-e',script,home],{windowsHide:true,stdio:'pipe'}),closed=once(child,'close');
  let errors='';child.stderr.on('data',chunk=>errors+=chunk);
  dispose(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await closed;});
  await Promise.race([once(child.stdout,'data'),closed.then(()=>{throw Error('隔离持锁者提前退出：'+errors);})]);
  return child;
}

test('活跃持锁者不因没有响应或反复探测被抢占，崩溃后同文件自动接手',async t=>{
  const {home,dispose}=fixture(t),child=await ownerChild(home,dispose),before=lstatSync(brokerOwnerFile(home),{bigint:true});
  for(let i=0;i<3;i++)assert.equal(probeBrokerOwner(home).state,'held');
  await assert.rejects(acquireBrokerOwner(home),{code:'broker_owner_busy'});
  const closed=once(child,'close');child.kill('SIGKILL');await closed;
  assert.equal(probeBrokerOwner(home).state,'available');
  const successor=await acquireBrokerOwner(home);dispose(successor.release);
  assert.equal(successor.previous?.pid,child.pid);
  const after=lstatSync(brokerOwnerFile(home),{bigint:true});
  assert.equal(after.ino,before.ino);assert.equal(after.dev,before.dev);
});

test('持锁进程的本地状态查询不打开第二个 SQLite 句柄或释放 POSIX 锁',async t=>{
  const {home,dispose}=fixture(t),owner=await acquireBrokerOwner(home);dispose(owner.release);
  for(let i=0;i<3;i++)assert.equal(probeBrokerOwner(home).state,'held');
  const script=`import{probeBrokerOwner}from${JSON.stringify(moduleUrl)};console.log(probeBrokerOwner(process.argv[1]).state);`;
  const child=spawn(process.execPath,['--no-warnings','--input-type=module','-e',script,home],{windowsHide:true,stdio:'pipe'});
  let output='',errors='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>errors+=chunk);
  const [code]=await once(child,'close');assert.equal(code,0,errors);assert.equal(output.trim(),'held');
  owner.assertCurrent();
});

test('释放写入权保留锁文件，且后继在原进程存活时可正常接手',async t=>{
  const {home,dispose}=fixture(t),first=await acquireBrokerOwner(home),inode=lstatSync(brokerOwnerFile(home),{bigint:true}).ino;dispose(first.release);
  first.release();first.release();
  const next=await acquireBrokerOwner(home);dispose(next.release);
  assert.equal(next.previous?.state,'released');assert.notEqual(next.record.generation,first.record.generation);
  assert.equal(lstatSync(brokerOwnerFile(home),{bigint:true}).ino,inode);
});

test('锁文件被外部替换时旧持锁者自我隔离，关闭不覆盖后继记录',{skip:process.platform==='win32'},async t=>{
  const {home,dispose}=fixture(t),old=await acquireBrokerOwner(home);dispose(old.release);
  const file=brokerOwnerFile(home);renameSync(file,file+'.retained');
  await assert.rejects(async()=>old.assertCurrent(),{code:'broker_owner_changed'});
  old.release();
  const next=await acquireBrokerOwner(home);dispose(next.release);next.assertCurrent();
});

test('只读探测不创建锁文件，清除数据闸门不留下个人运行元数据',async t=>{
  const {home}=fixture(t);
  assert.equal(probeBrokerOwner(home).state,'missing');
  assert.equal(existsSync(brokerOwnerFile(home)),false);
  await withBrokerOwnerGuard(home,()=>{
    assert.equal(probeBrokerOwner(home).state,'held');
    assert.equal(existsSync(path.join(home,'run','broker-owner.json')),false);
  });
  assert.equal(existsSync(brokerOwnerFile(home)),true);
  assert.equal(probeBrokerOwner(home).state,'available');
  assert.equal(existsSync(path.join(home,'run','broker-owner.json')),false);
});
