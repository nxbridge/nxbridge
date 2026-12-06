import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {chmodSync,existsSync,mkdirSync,readFileSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import { fixtureHardLink, readOnlyNodeFixture, temporary, temporaryDirectory } from './support/temporary.js';
import {startNativeTestHost} from './support/native-launch.js';
import {processIdentity} from '../process/process.js';
import {ownedProcessState} from '../process/process-stop.js';
import {snapshotTestServices,testServiceLeaks} from '../process/test-processes.js';

test('Linux 监督器发现丢失登记的隔离服务，不停止它或误报开始前的服务',{skip:process.platform!=='linux'},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),before=snapshotTestServices();
  const env:NodeJS.ProcessEnv={...process.env,NXBRIDGE_HOME:home};delete env.NXBRIDGE_TEST_SCOPE;delete env.NXBRIDGE_PROCESS_REGISTRY;
  const child=spawn(process.execPath,['-e','process.send("ready");setInterval(()=>{},1000)','service'],{env,stdio:['ignore','ignore','inherit','ipc']});
  const ended=once(child,'exit');t.after(async()=>{child.kill();await ended;await temp.cleanup();});
  await once(child,'message');const identity=await processIdentity(child.pid!);
  assert.deepEqual(testServiceLeaks(before).filter(value=>value.pid===child.pid),[{pid:identity.pid,startedAt:identity.startedAt,home}]);
  assert.equal(testServiceLeaks(snapshotTestServices()).some(value=>value.pid===child.pid),false);
  assert.equal(await ownedProcessState(identity),'alive');
});

test('Windows 夹具清理支持只读 Git 长路径，目录联接之外的文件保持原样',{skip:process.platform!=='win32'},async t=>{
  const outside=temporary(t),sentinel=path.join(outside,'sentinel');writeFileSync(sentinel,'外部文件','utf8');chmodSync(sentinel,0o444);
  const temp=temporaryDirectory();t.after(temp.cleanup);
  const nested=path.join(temp.directory,'codex','.tmp','plugins-clone','.git','objects','pack','long-segment-'.repeat(18));mkdirSync(nested,{recursive:true});
  const pack=path.join(nested,'sample.pack');writeFileSync(pack,'隔离只读 pack','utf8');chmodSync(pack,0o444);
  symlinkSync(outside,path.join(temp.directory,'outside-link'),'junction');
  await temp.cleanup();assert.equal(existsSync(temp.directory),false);
  assert.equal(readFileSync(sentinel,'utf8'),'外部文件');assert.equal(statSync(sentinel).mode&0o200,0);
});

test('夹具硬链接只能连接同一隔离根内的文件，不能经过指向外部的目录链接',t=>{
  const home=temporary(t),outside=temporary(t),source=path.join(home,'本地'),foreign=path.join(outside,'外部'),destination=path.join(home,'目标');
  writeFileSync(source,'本地文件','utf8');writeFileSync(foreign,'外部文件','utf8');
  assert.throws(()=>fixtureHardLink(foreign,destination),/同一隔离夹具/);
  assert.throws(()=>fixtureHardLink(source,path.join(outside,'目标')),/同一隔离夹具/);

  const escape=path.join(home,'越界');symlinkSync(outside,escape,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>fixtureHardLink(path.join(escape,'外部'),destination),/夹具外/);
  assert.throws(()=>fixtureHardLink(source,path.join(escape,'目标')),/夹具外/);
  fixtureHardLink(source,destination);
  assert.equal(statSync(destination,{bigint:true}).ino,statSync(source,{bigint:true}).ino);
  assert.equal(statSync(foreign).nlink,1);
  assert.equal(existsSync(path.join(outside,'目标')),false);
});

test('Windows 清理只读宿主夹具时移除自己的链接，其他夹具和安装的 Node 不受影响',{skip:!process.env.NXBRIDGE_TEST_WINDOWS_FIXTURES||process.platform!=='win32'},async t=>{
  const source=path.join(process.env.NXBRIDGE_TEST_WINDOWS_FIXTURES!,'node.exe');
  const first=temporaryDirectory(),second=temporaryDirectory(),foreign=path.join(second.directory,'外部');
  t.after(first.cleanup);t.after(second.cleanup);
  const left=path.join(first.directory,'codex.exe'),right=path.join(second.directory,'claude.exe');
  const escape=path.join(first.directory,'越界');symlinkSync(second.directory,escape,'junction');
  assert.throws(()=>readOnlyNodeFixture(path.join(escape,'外部')),/已登记的隔离夹具/);
  const installed=statSync(process.execPath,{bigint:true}),base=statSync(source,{bigint:true});
  readOnlyNodeFixture(left);readOnlyNodeFixture(right);
  for(const alias of [left,right])assert.equal(statSync(alias,{bigint:true}).ino,base.ino);
  await first.cleanup();
  assert.equal(existsSync(foreign),false);
  assert.equal(statSync(right,{bigint:true}).ino,base.ino);
  assert.equal(statSync(source,{bigint:true}).mode,base.mode);
  await second.cleanup();
  assert.equal(statSync(process.execPath,{bigint:true}).nlink,installed.nlink);
  assert.notDeepEqual([base.dev,base.ino],[installed.dev,installed.ino]);
});

test('Windows 删除夹具前结束仍占用工作目录的原生孙进程',{skip:process.platform!=='win32'},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'codex');t.after(temp.cleanup);mkdirSync(home);

  const script=`const {spawn}=require('node:child_process');
const holder=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{cwd:process.argv[1],stdio:'ignore',windowsHide:true,detached:true});
holder.once('spawn',()=>console.log(holder.pid));`;
  const launch={executable:{command:process.execPath,prefix:[]},cwd:temp.directory,configHome:home,env:process.env};
  const {child}=await startNativeTestHost(launch,['-e',script,home],{home,stdio:['ignore','pipe','inherit']});
  const output=once(child.stdout!,'data');
  const [pid]=await Promise.race([output,once(child,'close').then(([code,signal])=>assert.fail(`占用目录的原生孙进程没有启动（${code??signal}）`))]);
  const holder=await processIdentity(Number(pid.toString()));
  assert.equal(await ownedProcessState(holder),'alive');
  await temp.cleanup();
  assert.equal(await ownedProcessState(holder),'dead');
  assert.equal(existsSync(temp.directory),false);
});
