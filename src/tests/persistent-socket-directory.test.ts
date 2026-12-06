import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { persistentSocketDirectory } from '../process/posix/persistent-socket-directory.js';
import { ipcAddress, legacyOwnedSocketDirectory, ownedSocketDirectory, ownedSocketSelection, socketDirectoryRecordFile } from '../shared/local-paths.js';
import { windowsPowerShell } from '../shared/windows-tools.js';
import { withBrokerStartup } from '../broker/broker-startup.js';
import { ensureHome, ownedSocketFile, removeOwnedSocket, socketDirectory } from '../ipc/home.js';
import { connectBroker, listenBroker, listenServiceBroker } from '../ipc/ipc.js';
import { LegacyAdmission, readLegacyAdmission } from '../ipc/legacy-admission.js';
import { rememberOwnedChild } from '../process/owned-processes.js';
import { overrideEnvironment } from './support/environment.js';
import { temporaryDirectory } from './support/temporary.js';

const posix = { skip: process.platform === 'win32' };
const name = 'ci-0123456789abcdef.sock';

test('Windows 长路径的后台套接字归属跨 TEMP 变更保持一致',{skip:process.platform!=='win32'},async t=>{
  const fixture=temporaryDirectory(),home=path.join(fixture.directory,'长'.repeat(40));
  t.after(fixture.cleanup);
  const initialTemp=tmpdir(),legacy=legacyOwnedSocketDirectory(home);
  const restoreAppData=overrideEnvironment({LOCALAPPDATA:initialTemp});
  t.after(restoreAppData);
  await ensureHome(home);
  assert.equal(existsSync(socketDirectoryRecordFile(home)),false,'仅初始化命名管道无需登记 AF_UNIX 目录');
  const directory=await socketDirectory(home);
  assert.equal(path.dirname(directory),path.join(initialTemp,'nxb'));
  t.after(()=>rmdirSync(directory));
  const filename=path.join(directory,'cx-0000000000000000.sock'),endpoint='unix://'+filename;
  const otherTemp=path.dirname(initialTemp),restore=overrideEnvironment({TEMP:otherTemp,TMP:otherTemp});
  try{
    assert.equal(ownedSocketDirectory(home.toUpperCase()),directory);
    assert.equal(ownedSocketFile(home,endpoint),filename);
    const outside='unix://'+path.join(otherTemp,path.basename(directory),path.basename(filename));
    assert.equal(ownedSocketFile(home,outside),undefined);
    const note=(await removeOwnedSocket(home,outside))??'';
    assert.match(note,/没能核实归属/);
    assert.ok(note.includes(outside.slice(7)),'显示实际路径，不重复转义 Windows 分隔符');
    const controlled=(await removeOwnedSocket(home,outside+'\u001b'))??'';
    assert.ok(controlled.includes('\\u001b'));
    assert.doesNotMatch(controlled,/\u001b/);
  }finally{restore();}
  rmdirSync(directory);
  assert.match((await removeOwnedSocket(home,endpoint))??'',/所以没有删除/,'已登记目录丢失时仍明确说明未核实归属');
  assert.equal(await socketDirectory(home),directory);
  mkdirSync(legacy);
  t.after(()=>rmdirSync(legacy));
  const oldFile=path.join(legacy,path.basename(filename)),oldEndpoint='unix://'+oldFile;
  writeFileSync(oldFile,'旧端点');
  try{
    assert.equal(ownedSocketFile(home.toUpperCase(),oldEndpoint,true),oldFile,'登记新目录后仍能识别旧接管的路径指纹');
    assert.equal(ownedSocketFile(home,oldEndpoint),undefined);
    assert.match((await removeOwnedSocket(home,oldEndpoint))??'',/没能核实归属/);
    assert.equal(existsSync(oldFile),true);
    unlinkSync(socketDirectoryRecordFile(home));
    assert.equal(ownedSocketFile(home,oldEndpoint,true),oldFile,'旧接管仍可识别路径指纹');
    assert.match((await removeOwnedSocket(home,oldEndpoint))??'',/没能核实归属/);
    assert.equal(existsSync(oldFile),true);
    assert.equal(existsSync(socketDirectoryRecordFile(home)),false);
  }finally{unlinkSync(oldFile);}
});

test('Windows 套接字目录拒绝其他用户可修改的候选，原样保留现有 ACL',{skip:process.platform!=='win32'},async t=>{
  const fixture=temporaryDirectory(),home=path.join(fixture.directory,'长'.repeat(40));
  t.after(fixture.cleanup);
  const restore=overrideEnvironment({LOCALAPPDATA:path.dirname(fixture.directory)});
  t.after(restore);
  const {directory:primary,windowsAlternatives}=ownedSocketSelection(home);
  const [alternative]=windowsAlternatives??[];
  assert.ok(alternative);
  mkdirSync(primary,{recursive:true});
  const acl=(directory:string,grant=false)=>promisify(execFile)(windowsPowerShell(),['-NoLogo','-NoProfile','-NonInteractive','-Command',`
    $ErrorActionPreference='Stop';
    $item=[IO.DirectoryInfo]::new($env:NXBRIDGE_TEST_DIRECTORY);
    $acl=$item.GetAccessControl();
    ${grant?"$sid=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-545');$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'Modify','None','None','Allow'));$item.SetAccessControl($acl);":""}
    $item.GetAccessControl().GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)
  `],{windowsHide:true,env:{...process.env,NXBRIDGE_TEST_DIRECTORY:directory}}).then(result=>result.stdout.trim());
  const before=await acl(primary,true);
  assert.equal(await socketDirectory(home),alternative);
  assert.equal(ownedSocketDirectory(home),alternative);
  assert.equal(await acl(primary),before,'不改写既有候选以取得它的归属');
  const oldFile=path.join(alternative,'cx-0000000000000000.sock');
  writeFileSync(oldFile,'旧端点');
  const changed=await acl(alternative,true);
  assert.match((await removeOwnedSocket(home,'unix://'+oldFile))??'',/没能核实归属/);
  assert.equal(existsSync(oldFile),true);
  await assert.rejects(socketDirectory(home),{code:'native_identity_unavailable',message:/untrusted writes/});
  assert.equal(await acl(alternative),changed,'后续启动和清理不能改写已变更的 ACL');
});

test('旧安装仅剩安装记录时仍按旧位置连接原客户端',posix,t=>{
  const fixture=temporaryDirectory('/tmp'),userHome=fixture.directory;
  t.after(fixture.cleanup);
  const home=path.join(userHome,'旧'.repeat(40)),temporary=path.join(userHome,'temp');
  mkdirSync(home);
  writeFileSync(path.join(home,'setup-state.json'),JSON.stringify({version:1,codexInstalled:true}));
  const location=ownedSocketSelection(home,temporary,process.platform,userHome);
  assert.equal(location.kind,'legacy');
  assert.equal(location.directory,legacyOwnedSocketDirectory(home,temporary));
  assert.equal(existsSync(socketDirectoryRecordFile(home)),false);
});

test('持久 Unix socket 地址优先使用各自归属目录，按 UTF-8 字节判定后备位置', posix, t => {
  const fixture = temporaryDirectory('/tmp'), userHome = fixture.directory, home = path.join(userHome, 'bridge');
  t.after(fixture.cleanup);
  const local = persistentSocketDirectory(home, name, userHome);
  assert.equal(local, path.join(home, 'run'));
  assert.equal(lstatSync(local).mode & 0o777, 0o700);
  const longHome = path.join(userHome, '长'.repeat(40));
  const fallback = persistentSocketDirectory(longHome, name, userHome);
  assert.equal(path.dirname(fallback), userHome);
  assert.match(path.basename(fallback), /^\.nxb-[a-f0-9]{12}$/);
  assert.equal(lstatSync(fallback).mode & 0o777, 0o700);
  assert.ok(Buffer.byteLength(path.join(fallback, name)) <= 103);
  assert.equal(persistentSocketDirectory(longHome, name, userHome), fallback);
  assert.notEqual(persistentSocketDirectory(longHome+'2', name, userHome), fallback);
  assert.equal(existsSync(longHome), false);
  assert.throws(() => persistentSocketDirectory(longHome, name, longHome), { code: 'socket_path_too_long' });
});

test('持久 Unix socket 目录升级旧权限并拒绝更改目录链接的目标', posix, t => {
  const fixture = temporaryDirectory('/tmp'), home = fixture.directory, loose = path.join(home, 'loose'), linked = path.join(home, 'linked');
  t.after(fixture.cleanup);
  const looseRun = path.join(loose, 'run'), linkedRun = path.join(linked, 'run');
  mkdirSync(looseRun, { recursive: true });
  chmodSync(looseRun, 0o755);
  mkdirSync(linked);
  symlinkSync(looseRun, linkedRun);
  assert.throws(() => persistentSocketDirectory(linked, name, home), { code: 'socket_directory_conflict' });
  assert.equal(lstatSync(looseRun).mode & 0o777, 0o755);
  assert.ok(lstatSync(linkedRun).isSymbolicLink());
  assert.equal(persistentSocketDirectory(loose, name, home), looseRun);
  assert.equal(lstatSync(looseRun).mode & 0o777, 0o700);
});

test('长路径的新安装保持已启用的持久地址，不受旧临时目录变化影响', posix, async t => {
  const fixture = temporaryDirectory('/tmp'), userHome = fixture.directory;
  t.after(fixture.cleanup);
  const home = path.join(userHome, '长'.repeat(40)), oldTemp = path.join(userHome, 'temp'), anotherTemp = path.join(userHome, 'temp2');
  mkdirSync(oldTemp, {mode:0o700});
  const location = (temp:string) => ownedSocketDirectory(home, temp, process.platform, userHome);
  const directory = location(oldTemp);
  assert.equal(path.dirname(directory), userHome);
  assert.equal(location(anotherTemp), directory);
  const legacy = legacyOwnedSocketDirectory(home, oldTemp), unrelated = path.join(userHome,'unrelated');
  symlinkSync(unrelated,legacy);
  symlinkSync(unrelated,directory);
  assert.throws(()=>location(oldTemp),{code:'socket_directory_conflict'});
  unlinkSync(directory);
  t.after(overrideEnvironment({HOME:userHome,TMPDIR:oldTemp}));
  await Promise.all([ensureHome(home),ensureHome(home)]);
  assert.equal(lstatSync(directory).mode&0o777,0o700);
  assert.ok(lstatSync(legacy).isSymbolicLink());
  assert.equal(existsSync(unrelated),false);
  const server=await withBrokerStartup(home,[],()=>listenBroker(home,async()=>({ready:true})));
  assert.ok(server);
  try{
    unlinkSync(legacy);
    mkdirSync(legacy, {mode:0o700});
    const readStat=lstatSync;
    const foreign=t.mock.method(fs,'lstatSync',((...args:unknown[])=>{
      const stat=Reflect.apply(readStat,fs,args);
      if(args[0]===legacy&&stat)stat.uid+=1;
      return stat;
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    try{assert.equal(location(oldTemp),directory);}
    finally{foreign.mock.restore();syncBuiltinESMExports();}
    assert.equal(location(oldTemp),directory);
    for(const env of [{TMPDIR:oldTemp},{TMPDIR:anotherTemp,HOME:path.join(userHome,'u'.repeat(90))}]){
      const restoreTemp=overrideEnvironment(env);
      try{
        const client=await connectBroker(home);
        try{assert.deepEqual(await client.request('ping',{}),{ready:true});}finally{client.close();}
      }finally{restoreTemp();}
    }
  }finally{await server.close();}
});

test('旧安装在过渡期内保留原地址，协调器实际退出后才迁到持久目录',posix,async t=>{
  const fixture=temporaryDirectory('/tmp'),userHome=fixture.directory,temporary=path.join(userHome,'temp');
  const home=path.join(userHome,'旧'.repeat(40)),run=path.join(home,'run'),legacy=legacyOwnedSocketDirectory(home,temporary);
  mkdirSync(temporary,{mode:0o700});mkdirSync(run,{recursive:true,mode:0o700});
  writeFileSync(path.join(run,'token'),'a'.repeat(64),{mode:0o600});
  const restore=overrideEnvironment({HOME:userHome,TMPDIR:temporary});
  let old:Awaited<ReturnType<typeof listenServiceBroker>>|undefined,replacement:typeof old;
  t.after(async()=>{await replacement?.close();await old?.close();restore();await fixture.cleanup();});
  await ensureHome(home);
  const start=()=>withBrokerStartup(home,[],()=>listenServiceBroker(home,async()=>({ready:true})));
  assert.equal(ipcAddress(home),path.join(legacy,'broker.sock'));
  await assert.rejects(start(),{code:'socket_directory_conflict'});
  assert.equal(existsSync(legacy),false);

  mkdirSync(legacy,{mode:0o700});
  old=await start();
  assert.ok(old);
  assert.equal(new LegacyAdmission(home,()=>Date.now()+2*86400000).closed,true);
  await assert.rejects(start(),{code:'already_running'});
  assert.equal(ipcAddress(home),path.join(legacy,'broker.sock'));
  await old.close();
  rmdirSync(legacy);

  const live=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  const exited=once(live,'close');
  try{
    assert.ok(await rememberOwnedChild(home,live,'broker'));
    await assert.rejects(start(),{code:'broker_start_pending'});
    assert.equal(ipcAddress(home),path.join(legacy,'broker.sock'));
  }finally{live.kill('SIGKILL');await exited;}

  replacement=await start();
  assert.ok(replacement);
  assert.equal(path.dirname(path.dirname(ipcAddress(home))),userHome);
  assert.equal(existsSync(legacy),false);
  mkdirSync(legacy,{mode:0o700});
  const managed=path.join(legacy,'cx-0000000000000000.sock');
  assert.equal(ownedSocketFile(home,'unix://'+managed),managed);
  assert.equal(path.dirname(path.dirname(ipcAddress(home))),userHome);
  const client=await connectBroker(home);
  try{assert.deepEqual(await client.request('ping',{}),{ready:true});}finally{client.close();}
});

test('旧目录丢失且原进程已退出时，仍沿用原有二十四小时到期规则',posix,async t=>{
  const fixture=temporaryDirectory('/tmp'),userHome=fixture.directory,temporary=path.join(userHome,'temp');
  const home=path.join(userHome,'旧'.repeat(40)),run=path.join(home,'run'),legacy=legacyOwnedSocketDirectory(home,temporary);
  mkdirSync(temporary,{mode:0o700});mkdirSync(run,{recursive:true,mode:0o700});
  writeFileSync(path.join(run,'token'),'a'.repeat(64),{mode:0o600});
  const restore=overrideEnvironment({HOME:userHome,TMPDIR:temporary});
  let server:Awaited<ReturnType<typeof listenServiceBroker>>|undefined;
  t.after(async()=>{await server?.close();restore();await fixture.cleanup();});
  await ensureHome(home);
  const state=readLegacyAdmission(home)!;
  assert.equal(state.closed,false);
  const clock=t.mock.method(Date,'now',()=>state.lastSeen+86400000);
  try{server=await withBrokerStartup(home,[],()=>listenServiceBroker(home,async()=>({ready:true})));}
  finally{clock.mock.restore();}
  assert.ok(server);
  assert.equal(readLegacyAdmission(home)?.closed,true);
  assert.equal(path.dirname(path.dirname(ipcAddress(home))),userHome);
  assert.equal(existsSync(legacy),false);
});
