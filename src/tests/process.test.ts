import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {chmodSync,copyFileSync,mkdirSync,readFileSync,realpathSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {nativeDescendant,processAncestors,processIdentity,selectNativeHost,codexDedicatedEndpointArguments,codexStartupArguments,probeProcesses,processProbeStatus,codexArguments,readDarwinProcessArguments} from '../process/process.js';
import {readDarwinArguments} from '../process/posix/darwin-native.js';
import { readOnlyNodeFixture, temporary } from './support/temporary.js';

test('同名辅助后代不阻止真正宿主登记，独立的宿主分支仍拒绝猜选',()=>{
  const root={pid:1,parentPid:0,name:'node',startedAt:'1'},host={...root,pid:2,parentPid:1,name:'codex'},helper={...host,pid:3,parentPid:2},other={...host,pid:4};
  assert.equal(selectNativeHost([host,helper],[root,host,helper]).pid,2);
  assert.equal(selectNativeHost([host],[root,host]).pid,2);
  assert.throws(()=>selectNativeHost([host,helper,other],[root,host,helper,other]),{code:'launch_owner_unverified'});
});

test('专用端点选择按原生角色与精确参数，支持程序别名且排除其他监听及包装器',()=>{
  const address='unix:///tmp/launch.sock';
  assert.ok(codexDedicatedEndpointArguments(['/opt/custom-runtime','app-server','--listen',address],address));
  assert.ok(codexDedicatedEndpointArguments(['codex','-c','key=value','app-server','--listen='+address],address));
  for(const args of [['codex','app-server','--listen',address+'-other'],['node','wrapper.js','app-server','--listen',address],['codex','exec','app-server','--listen',address]])assert.equal(codexDedicatedEndpointArguments(args,address),false);
  for(const options of [['--listen',address],['--listen='+address]])
    assert.deepEqual(codexStartupArguments(['codex','app-server',...options]),{appServer:true,appServerListener:address});
  for(const args of [['codex','app-server','--listen',address,'--listen=stdio://'],
    ['codex','-p','--listen='+address,'app-server'],['codex','app-server','--','--listen='+address]])
    assert.deepEqual(codexStartupArguments(args),{appServer:true});
});

test('Darwin 参数按内核边界读取，并区分退出、换代和查询失败',async()=>{
  const found={pid:123,parentPid:1,name:'codex',startedAt:'Wed Nov  4 03:24:30 2026',image:'/opt/Some Tools/codex'};
  const expected=[found.image,'app-server','--listen','unix:///tmp/会话 端口.sock','--config','key="a b"','C:\\文件',''];
  const argc=Buffer.alloc(4);argc.writeInt32LE(expected.length);
  const bytes=Buffer.concat([argc,Buffer.from(found.image+'\0\0\0'+expected.join('\0')+'\0SECRET=environment\0')]);
  const read=async(pid:number,timeout:number)=>readDarwinArguments(pid,timeout,async(command,args,options)=>{
    assert.equal(command,'/usr/bin/osascript');assert.equal(options.timeout,timeout);assert.equal(Buffer.from(args.at(-1)!,'base64').readInt32LE(8),found.pid);
    return{stdout:bytes.toString('base64')+'\n'};
  });
  const verify=(rows:typeof found[],query=read)=>readDarwinProcessArguments(found,performance.now()+2000,query,async()=>rows);
  assert.deepEqual(await verify([{...found,startedAt:found.startedAt.replace('Nov  4','Nov 4')}]),expected);
  await assert.rejects(verify([]),{code:'process_missing'});
  await assert.rejects(verify([{...found,startedAt:found.startedAt.replace('03:24:30','03:24:31')}]),{code:'process_identity_unknown'});
  await assert.rejects(verify([found],async()=>readDarwinArguments(found.pid,1500,async()=>({stdout:''}))),{code:'process_identity_unknown',phase:'decode'});
  await assert.rejects(readDarwinArguments(found.pid,1500,async()=>{throw Object.assign(Error('SECRET=environment'),{stdout:'SECRET=environment'});}),error=>{
    assert.equal((error as {phase:string}).phase,'query');
    assert.doesNotMatch(String(error)+JSON.stringify(error),/SECRET/);
    return (error as {code:string}).code==='process_identity_unknown';
  });
});

test('Darwin 原生参数查询在子进程退出后报告缺失',{skip:process.platform!=='darwin'},async()=>{
  const child=spawn(process.execPath,['-e','process.send("ready");setInterval(()=>{},1000)'],{stdio:['ignore','ignore','ignore','ipc']}),closed=new Promise<void>(resolve=>child.once('close',()=>resolve()));
  try{
    await new Promise<void>((resolve,reject)=>{child.once('message',()=>resolve());child.once('error',reject);});
    const identity=await processIdentity(child.pid!);child.kill();await closed;
    await assert.rejects(codexArguments(identity),{code:'process_missing'});
  }finally{if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;}
});

test('Darwin 实际子进程参数保留空格、引号、反斜杠和空参数',{skip:process.platform!=='darwin'},async()=>{
  const args=['-e','process.send("ready");setInterval(()=>{},1000)','--','unix:///tmp/原生 会话.sock','"保留"','a\\b',''];
  const child=spawn(process.execPath,args,{stdio:['ignore','ignore','ignore','ipc']}),closed=new Promise<void>(resolve=>child.once('close',()=>resolve()));
  try{
    await new Promise<void>((resolve,reject)=>{child.once('message',()=>resolve());child.once('error',reject);});
    assert.deepEqual((await codexArguments(await processIdentity(child.pid!))).slice(1),args);
  }finally{child.kill();await closed;}
});

test('Linux 自更新删除旧二进制后仍能观察内核映像，代次保持不变',{skip:process.platform!=='linux'},async t=>{
  const binary=path.join(temporary(t),'updating-node');copyFileSync(process.execPath,binary);chmodSync(binary,0o700);
  const child=spawn(binary,['-e','process.send("ready");setInterval(()=>{},1000)'],{stdio:['ignore','ignore','ignore','ipc']}),closed=new Promise<void>(resolve=>child.once('close',()=>resolve()));
  try{
    await new Promise<void>((resolve,reject)=>{child.once('message',()=>resolve());child.once('error',reject);});
    const identity=await processIdentity(child.pid!);unlinkSync(binary);copyFileSync(process.execPath,binary);
    assert.equal((await processIdentity(child.pid!)).image,identity.image+' (deleted)');
    assert.equal((await processIdentity(child.pid!)).startedAt,identity.startedAt);
  }finally{child.kill();await closed;}
});

test('同一轮多组健康探测合并查询，分别保留正确和错误代次结果',async()=>{
  const identity=await processIdentity(process.pid),before=processProbeStatus();
  const results=await Promise.all(Array.from({length:12},(_,index)=>probeProcesses([{pid:process.pid,procStart:index%2?'wrong':identity.startedAt}])));
  assert.deepEqual(results.map(r=>r[0]),Array.from({length:12},(_,i)=>i%2?'dead':'alive'));assert.equal(processProbeStatus().batches-before.batches,1);assert.equal(processProbeStatus().requests-before.requests,12);
});

test('Windows 原生后代保持宿主身份、父链和 FILETIME 代次一致',{skip:process.platform!=='win32'},async t=>{
  const home=temporary(t),binary=path.join(home,'codex.exe');readOnlyNodeFixture(binary);
  const started=Date.now(),child=spawn(binary,['-e','process.send("ready");setInterval(()=>{},1000)'],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
  try{
    await new Promise<void>((resolve,reject)=>{child.once('message',()=>resolve());child.once('error',reject);child.once('exit',()=>reject(Error('后代夹具提前退出')));});
    const identity=await processIdentity(child.pid!),native=await nativeDescendant(child.pid!,'codex',started);
    assert.equal(native.pid,child.pid);assert.equal(native.parentPid,process.pid);assert.equal(native.name,'codex.exe');
    assert.equal(native.startedAt,identity.startedAt);assert.equal(native.startedAt,identity.procStartFt);
    assert.equal((await processAncestors(child.pid!,2))[1]?.pid,process.pid);
  }finally{child.kill();await new Promise<void>(resolve=>child.exitCode!==null||child.signalCode!==null?resolve():child.once('exit',()=>resolve()));}
});

test('Windows 原生后代按精确端点选择程序别名，拒绝不同端点与独立宿主分支',{skip:process.platform!=='win32'},async t=>{
  const home=temporary(t),alias=path.join(home,'custom-runtime.exe'),binary=path.join(home,'codex.exe'),endpoint='ws://127.0.0.1:34567';readOnlyNodeFixture(alias);readOnlyNodeFixture(binary);
  const children:ReturnType<typeof spawn>[]=[],started=Date.now();
  const start=async(executable:string,address:string)=>{
    const child=spawn(executable,['--eval=process.send("ready");setInterval(()=>{},1000)','app-server','--listen',address],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});children.push(child);
    await new Promise<void>((resolve,reject)=>{child.once('message',()=>resolve());child.once('error',reject);});return child;
  };
  try{
    const matching=await start(alias,endpoint);await start(binary,endpoint+'-other');
    assert.equal((await nativeDescendant(matching.pid!,'codex',started,endpoint)).pid,matching.pid);
    await assert.rejects(nativeDescendant(process.pid,'codex',started,endpoint),{code:'launch_owner_unverified'});
    await start(binary,endpoint);await assert.rejects(nativeDescendant(process.pid,'codex',started,endpoint),{code:'launch_owner_unverified'});
  }finally{await Promise.all(children.map(child=>new Promise<void>(resolve=>{if(child.exitCode!==null||child.signalCode!==null)return resolve();child.once('exit',()=>resolve());child.kill();})));}
});


test('Linux 进程身份采用原生 starttime，正确解析含空格和括号的 comm',{skip:process.platform!=='linux'},async()=>{
  const child=spawn(process.execPath,['-e','process.title="a ) ( b";process.send("ready");setInterval(()=>{},1000)'],{stdio:['ignore','ignore','ignore','ipc']});
  try{
    await new Promise<void>((resolve,reject)=>{child.once('message',()=>resolve());child.once('error',reject);child.once('exit',()=>reject(Error('身份夹具提前退出')));});
    const identity=await processIdentity(child.pid!),stat=readFileSync(`/proc/${child.pid}/stat`,'utf8');
    const generation=stat.slice(stat.lastIndexOf(')')+2).trim().split(/\s+/)[19];
    assert.equal(identity.name,'a ) ( b');assert.equal(identity.startedAt,generation);assert.equal(identity.procStart,generation);
    const ancestors=await processAncestors(child.pid!,2);assert.equal(ancestors[1]?.pid,process.pid);assert.equal(identity.parentPid,process.pid);
  }finally{child.kill();await new Promise<void>(resolve=>child.exitCode!==null||child.signalCode!==null?resolve():child.once('exit',()=>resolve()));}
});

test('Darwin 改名后的后代按内核程序名及真实映像发现，保留原生代次',{skip:process.platform!=='darwin'},async t=>{
  const root=temporary(t),binary=path.join(root,'claude');copyFileSync(process.execPath,binary);chmodSync(binary,0o700);
  const child=spawn(binary,['-e','process.title="renamed background worker";process.send("ready");setInterval(()=>{},1000)'],{stdio:['ignore','ignore','ignore','ipc']});
  try{
    await new Promise<void>((resolve,reject)=>{child.once('message',()=>resolve());child.once('error',reject);child.once('exit',()=>reject(Error('后代夹具提前退出')));});
    const native=await nativeDescendant(process.pid,'claude',Date.now()-10000),identity=await processIdentity(child.pid!);
    assert.equal(native.pid,child.pid);assert.equal(native.name,'claude');assert.equal(native.image,realpathSync(binary));assert.equal(native.startedAt,identity.startedAt);
  }finally{child.kill();await new Promise<void>(resolve=>child.exitCode!==null||child.signalCode!==null?resolve():child.once('exit',()=>resolve()));}
});

test('Linux 原生后代返回同一套 /proc 代次与真实程序路径',{skip:process.platform!=='linux'},async()=>{
  const started=Date.now(),child=spawn(process.execPath,['-e','process.title="codex";process.send("ready");setInterval(()=>{},1000)'],{stdio:['ignore','ignore','ignore','ipc']});
  try{
    await new Promise<void>((resolve,reject)=>{child.once('message',()=>resolve());child.once('error',reject);child.once('exit',()=>reject(Error('后代夹具提前退出')));});

    const {state:_nativeState,...nativeIdentity}=await nativeDescendant(child.pid!,'codex',started);
    const {state:_queriedState,...queriedIdentity}=await processIdentity(child.pid!);
    assert.deepEqual(nativeIdentity,queriedIdentity);
  }finally{child.kill();await new Promise<void>(resolve=>child.exitCode!==null||child.signalCode!==null?resolve():child.once('exit',()=>resolve()));}
});

test('Linux 无 ps 和 pgrep 时能发现原生后代，保留 C locale 下完整的中文及 NFD 程序路径',{skip:process.platform!=='linux'},async t=>{
  const root=temporary(t),directory=path.join(root,'中文 Ω e\u0301 含 空格'),binary=path.join(directory,'codex');mkdirSync(directory);copyFileSync(process.execPath,binary);chmodSync(binary,0o700);

  const child=spawn(binary,['-e','process.title="codex";process.send("ready");setInterval(()=>{},1000)'],{stdio:['ignore','ignore','ignore','ipc']}),closed=new Promise<void>(resolve=>child.once('close',()=>resolve())),saved={LC_ALL:process.env.LC_ALL,LANG:process.env.LANG,PATH:process.env.PATH};
  try{
    await new Promise<void>((resolve,reject)=>{child.once('message',()=>resolve());child.once('error',reject);});
    Object.assign(process.env,{LC_ALL:'C',LANG:'C',PATH:root});
    const native=await nativeDescendant(process.pid,'codex',Date.now()-10000);assert.equal(native.image,binary);assert.equal(native.startedAt,(await processIdentity(child.pid!)).startedAt);
  }finally{for(const [key,value]of Object.entries(saved))if(value===undefined)delete process.env[key];else process.env[key]=value;child.kill();await closed;}
});
