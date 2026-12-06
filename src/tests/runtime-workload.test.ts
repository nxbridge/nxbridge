import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync,writeFileSync,symlinkSync } from 'node:fs';
import path from 'node:path';
import { assertRuntimeWorkloadIdle, codexNativeHelperInfrastructure, configuredMcpInfrastructure, createMcpWorkload,nativeMcpPath,ownedWindowsConsoleInfrastructure,pluginMcpCommands,verifyMcpRoot,type RuntimeWorkloadScope } from '../process/runtime-workload.js';
import {matchesMcpCommand,mcpArgumentsProvable,mcpInterpreter} from '../process/mcp-command.js';
import { declareOwnedNative, releaseOwnedProcess, rememberOwnedChild } from '../process/owned-processes.js';
import { spawnPosixSupervisor } from '../process/posix/posix-supervisor.js';
import { processDescendants,processIdentity,type ProcessIdentity } from '../process/process.js';
import {readWindowsProcessArguments} from '../process/windows/windows-hook-identity.js';
import { ownedProcessState, stopOwnedProcess, type OwnedIdentity } from '../process/process-stop.js';
import { delay } from '../shared/time.js';
import { temporaryDirectory } from './support/temporary.js';
import {releaseNativeTestLaunches,startNativeTestHost} from './support/native-launch.js';
import {captureMcpGroups,cleanupMcpGroups,readMcpProcesses,verifyMcpGroup,type McpGroupProof} from '../process/posix/mcp-groups.js';

const batchLiteral=(value:string)=>{
  const quote=!value||value.endsWith('\\')||[...value].some(character=>character.charCodeAt(0)<128&&!/[\w#$*+./:?@\\-]/.test(character)||/[\x00-\x1f\x7f-\x9f]/.test(character));
  const encoded=value.replace(/(\\*)"/g,(_match,slashes:string)=>slashes+slashes+'""').replace(/%/g,'%%cd:~,%');
  return quote?'"'+encoded.replace(/\\+$/,slashes=>slashes+slashes)+'"':encoded;
};

test('原生常驻助手只接受包内实映像、直接父代次和固定服务参数',async t=>{
  const temp=temporaryDirectory();t.after(()=>temp.cleanup());
  const packageDirectory=path.join(temp.directory,'原生 package'),otherDirectory=path.join(temp.directory,'外部 package');
  mkdirSync(packageDirectory);mkdirSync(otherDirectory);
  const name=process.platform==='win32'?'codex-code-mode-host.exe':'codex-code-mode-host',nativeImage=path.join(packageDirectory,'codex'),image=path.join(packageDirectory,name),outside=path.join(otherDirectory,name);
  for(const file of [nativeImage,image,outside])writeFileSync(file,'隔离映像','utf8');
  const native={pid:100,parentPid:1,name:'codex',image:nativeImage,startedAt:'100'},helper={pid:101,parentPid:100,name,image,startedAt:'101'};
  const args=[image,'--listen','grpc+stdio://'];
  assert.equal(await codexNativeHelperInfrastructure(native,helper,async()=>args),true);
  for(const candidate of [{...helper,image:outside},{...helper,parentPid:99},{...helper,startedAt:'99'},{...helper,image:undefined}]){
    assert.equal(await codexNativeHelperInfrastructure(native,candidate,async()=>{assert.fail('归属未通过时不能采用服务参数');}),false);
  }
  for(const observed of [[image], [...args,'extra'],[image,'--listen','tcp://127.0.0.1:1'],[image,'--listen','grpc+stdio://','']]){
    assert.equal(await codexNativeHelperInfrastructure(native,helper,async()=>observed),false);
  }
  const alias=path.join(packageDirectory,'外部别名');symlinkSync(otherDirectory,alias,process.platform==='win32'?'junction':'dir');
  assert.equal(await codexNativeHelperInfrastructure(native,{...helper,image:path.join(alias,name)},async()=>args),false);
  await assert.rejects(codexNativeHelperInfrastructure(native,helper,async()=>{throw Error('精确代次已改变');}),/精确代次已改变/);
});

test('Windows 系统控制台只接受同一 Job 内已核验的原生监督父链',{skip:process.platform!=='win32'},async()=>{
  const parent=await processIdentity(process.pid),candidate={pid:2147483000,parentPid:parent.pid,name:'conhost.exe',image:path.join(process.env.SystemRoot!,'System32','conhost.exe'),startedAt:String(BigInt(parent.startedAt)+1n)};
  const scope={inWindowsJob:true,nativeChain:[parent]};
  assert.equal(ownedWindowsConsoleInfrastructure(candidate,scope),true);
  for(const [observed,context] of [
    [candidate,{...scope,inWindowsJob:false}],
    [candidate,{...scope,nativeChain:[]}],
    [{...candidate,image:process.execPath},scope],
    [{...candidate,parentPid:parent.pid+1},scope],
    [{...candidate,startedAt:String(BigInt(parent.startedAt)-1n)},scope],
  ] as const)assert.equal(ownedWindowsConsoleInfrastructure(observed,context),false);
});

test('Windows MCP 按 PATHEXT 选择批处理并保留 Rust cmd 的原始外引号和完整字面量参数',{skip:process.platform!=='win32'},async t=>{
  const temp=temporaryDirectory();t.after(()=>temp.cleanup());
  const directory=path.join(temp.directory,'shim directory (with spaces)');mkdirSync(directory);
  const file=path.join(directory,'npx.cmd');writeFileSync(file,'@echo off\r\n','utf8');writeFileSync(path.join(directory,'npx'),'#!/bin/sh\n','utf8');
  const image=path.join(process.env.SystemRoot!,'System32','cmd.exe'),candidate={pid:1,parentPid:0,name:'cmd.exe',image,startedAt:'1'};
  const args=['./mcp/launch.mjs','two words','','C:\\trailing\\','literal&value','literal"quote','literal%PATH%','literal!value','literal^value'],context={cwd:directory,path:directory,pathExt:'.COM;.EXE;.BAT;.CMD'};
  const payload='""'+file+'" '+args.map(batchLiteral).join(' ')+'"',line='"'+image+'" /e:ON /v:OFF /d /c '+payload;
  assert.equal(matchesMcpCommand(candidate,line,{command:'npx',args},context),true);
  const alias=path.join(temp.directory,'alias directory');symlinkSync(directory,alias,'junction');
  assert.equal(matchesMcpCommand(candidate,line.replace(file,path.join(alias,'NPX.CMD')),{command:'npx',args},context),true,'脚本按文件身份核验，保留路径联接和大小写别名');
  for(const changed of [line.replace('two words','other words'),line+' & echo unsafe',line.replace('/v:OFF','/unknown'),line.replace('two words','%UNTRUSTED%'),line.replace('two words','!UNTRUSTED!')])
    assert.equal(matchesMcpCommand(candidate,changed,{command:'npx',args},context),false);
});

test('POSIX 隔离后台可保留已配置的 MCP，分离的工具仍在运行时不得回收',{skip:process.platform==='win32',timeout:30000},async t=>{
  const temp=temporaryDirectory(),home=temp.directory,ready=path.join(home,'ready.json');
  mkdirSync(path.join(home,'run'));
  const mcpArgs=['-e','setInterval(()=>{},1000)'];
  const source=`const{spawn}=require('node:child_process'),fs=require('node:fs');
    const options={stdio:'ignore',windowsHide:true};
    const mcp=spawn(process.execPath,${JSON.stringify(mcpArgs)},options);
    const tool=spawn(process.execPath,['-e','setInterval(()=>{},2000)'],{...options,detached:true});
    fs.writeFileSync(process.argv[1]+'.tmp',JSON.stringify({native:process.pid,mcp:mcp.pid,tool:tool.pid}));
    fs.renameSync(process.argv[1]+'.tmp',process.argv[1]);
    setInterval(()=>{},1000);
  `;
  const args=['-e',source,ready],launchId=randomUUID();
  const owner=await rememberOwnedChild(home,spawnPosixSupervisor(process.execPath,args,{stdio:'ignore',waitForNative:true,home}),'codex-runtime',{posixGroup:true},launchId);
  let tool:OwnedIdentity|undefined;
  t.after(async()=>{

    try{if(tool)await stopOwnedProcess(tool);if(owner)await releaseOwnedProcess(owner);}
    finally{await temp.cleanup();}
  });
  assert.ok(owner);
  for(let i=0;!existsSync(ready)&&i<150;i++)await delay(20);
  const pids=JSON.parse(readFileSync(ready,'utf8')) as {native:number;mcp:number;tool:number};
  tool=await processIdentity(pids.tool);
  const native=await processIdentity(pids.native),mcp=await processIdentity(pids.mcp);
  await declareOwnedNative(owner,native);
  const commands=[{command:process.execPath,args:mcpArgs}],infrastructure=(candidate:typeof native)=>configuredMcpInfrastructure(native,commands,candidate);
  const owners=[owner,{...owner,id:randomUUID(),native:undefined}];
  assert.equal(await infrastructure(mcp),true);
  await assert.rejects(assertRuntimeWorkloadIdle({native,owners,infrastructure}),
    {code:'runtime_workload_active',message:new RegExp('PID '+tool.pid+'）')});
  assert.equal(await ownedProcessState(native),'alive');assert.equal(await ownedProcessState(tool),'alive');
  await stopOwnedProcess(tool);
  await assertRuntimeWorkloadIdle({native,owners,infrastructure});
  assert.equal(await ownedProcessState(mcp),'alive');

  let inspected=false;
  await assertRuntimeWorkloadIdle({native,owners,infrastructure:async candidate=>{
    assert.equal(candidate.pid,mcp.pid);
    inspected=true;
    await stopOwnedProcess(mcp);
    return false;
  }});
  assert.equal(inspected,true);
  assert.equal(await ownedProcessState(native),'alive');
});

test('插件 MCP 命令只来自原生清单中启用的精确版本，并展开插件自身路径',async t=>{
  const temp=temporaryDirectory();t.after(()=>temp.cleanup());
  const home=temp.directory,root=path.join(home,'plugins','cache','market','server','1.0'),next=path.join(home,'plugins','cache','market','server','2.0');
  for(const directory of [root,next]){
    mkdirSync(path.join(directory,'.codex-plugin'),{recursive:true});
    writeFileSync(path.join(directory,'.codex-plugin','plugin.json'),JSON.stringify({name:'server'}),'utf8');
    writeFileSync(path.join(directory,'.mcp.json'),JSON.stringify({mcpServers:{server:{command:process.execPath,args:['${CODEX_PLUGIN_ROOT}/server.mjs'],cwd:'${CODEX_PLUGIN_ROOT}',env:{PATH:'${CODEX_PLUGIN_ROOT}/bin'}}}}),'utf8');
  }
  const plugin={name:'server',marketplaceName:'market',version:'1.0',installed:true,enabled:true};
  const commands=pluginMcpCommands({installed:[plugin],available:[]},home);
  assert.equal(commands.length,1);assert.equal(commands[0]!.args![0],root+'/server.mjs');assert.equal(commands[0]!.cwd,root);assert.equal(commands[0]!.env!.PATH,root+'/bin');
  assert.deepEqual(pluginMcpCommands({installed:[{...plugin,enabled:false}]},home),[]);
  assert.deepEqual(pluginMcpCommands({installed:[{...plugin,installed:false}]},home),[]);
  assert.deepEqual(pluginMcpCommands({installed:[{...plugin,version:'../2.0'}]},home),[]);
  assert.deepEqual(pluginMcpCommands({installed:[{...plugin,name:'other',installPath:root}]},home),[]);
  assert.equal(pluginMcpCommands([{...plugin,version:undefined,installPath:root}],home).length,1);
});

test('插件允许自己的嵌套声明，目录穿越、绝对外部路径和目录链接均不给进程放行',async t=>{
  const temp=temporaryDirectory();t.after(()=>temp.cleanup());
  const home=temp.directory,root=path.join(home,'package'),sibling=path.join(home,'package-extra');
  mkdirSync(path.join(root,'.codex-plugin'),{recursive:true});mkdirSync(path.join(root,'inside'));mkdirSync(sibling);
  const command=(name:string)=>JSON.stringify({mcpServers:{name:{command:name}}});
  writeFileSync(path.join(sibling,'outside.json'),command('outside'));writeFileSync(path.join(root,'inside','valid.json'),command('verified'));
  symlinkSync(sibling,path.join(root,'linked'),process.platform==='win32'?'junction':'dir');
  const manifest={name:'fixture',mcpServers:['inside/valid.json','../package-extra/outside.json',path.join(sibling,'outside.json'),'linked/outside.json']};
  writeFileSync(path.join(root,'.codex-plugin','plugin.json'),JSON.stringify(manifest));
  assert.deepEqual(pluginMcpCommands([{name:manifest.name,installPath:root,enabled:true}],home).map(item=>item.command),['verified']);
});

test('脚本与别名的进程证明使用声明的 PATH 和完整参数，不借用协调器 PATH',{skip:process.platform==='win32'},async t=>{
  const temp=temporaryDirectory();t.after(()=>temp.cleanup());
  const root=temp.directory,script=path.join(root,'mcp-script'),alias=path.join(root,'mcp-alias');
  writeFileSync(script,'#!/usr/bin/env -S node --no-warnings\nsetInterval(()=>{},1000);\n','utf8');
  chmodSync(script,0o755);
  symlinkSync(process.execPath,path.join(root,'node'));symlinkSync(process.execPath,alias);
  const candidate={pid:100,parentPid:99,name:'node',image:process.execPath,startedAt:'1'};
  assert.equal(matchesMcpCommand(candidate,[process.execPath,'--no-warnings',script,'expected'],{command:script,args:['expected'],env:{PATH:root}}),true);
  assert.equal(matchesMcpCommand(candidate,[process.execPath,'--no-warnings',script,'other'],{command:script,args:['expected'],env:{PATH:root}}),false);
  assert.equal(matchesMcpCommand(candidate,[process.execPath,'--no-warnings',script,'expected'],{command:script,args:['expected']},{path:path.join(root,'missing')}),false);
  assert.equal(matchesMcpCommand(candidate,[alias,'expected'],{command:'mcp-alias',args:['expected']},{path:root}),true);
  assert.equal(matchesMcpCommand(candidate,[alias,'expected'],{command:'mcp-alias',args:['expected']},{path:path.join(root,'missing')}),false);
});

test('解释器参数遵循 Linux 与 XNU 各自的内核分词，只有 env -S 执行字面量拆分',()=>{
  assert.deepEqual(mcpInterpreter('/usr/bin/node --no-warnings --flag','linux'),{command:'/usr/bin/node',args:['--no-warnings --flag']});
  assert.deepEqual(mcpInterpreter('/usr/bin/node --no-warnings --flag # comment','darwin'),{command:'/usr/bin/node',args:['--no-warnings','--flag']});
  assert.deepEqual(mcpInterpreter('/usr/bin/node "two words"','darwin'),{command:'/usr/bin/node',args:['"two','words"']});
  assert.deepEqual(mcpInterpreter('/usr/bin/env node --no-warnings','linux'),{command:'node --no-warnings',args:[]});
  assert.deepEqual(mcpInterpreter('/usr/bin/env node --no-warnings','darwin'),{command:'node',args:['--no-warnings']});
  for(const platform of ['linux','darwin'] as const)assert.deepEqual(mcpInterpreter('/usr/bin/env -S node --no-warnings',platform),{command:'node',args:['--no-warnings']});
  assert.equal(mcpInterpreter('/usr/bin/env -S ${UNTRUSTED}','linux'),undefined);
});

test('Darwin 参数证明明确拒绝空值、空白和引号，其他平台保留完整字面量支持',()=>{
  assert.equal(mcpArgumentsProvable(['plain','--flag=value'],'darwin'),true);
  for(const value of ['','two words','with\ttab','single\'quote','double"quote']){
    assert.equal(mcpArgumentsProvable([value],'darwin'),false);
    for(const platform of ['linux','win32'] as const)assert.equal(mcpArgumentsProvable([value],platform),true);
  }
});

test('Darwin 的不明确参数不能绕过直接程序、脚本解释器或旧裸命令回退',{skip:process.platform!=='darwin'},async t=>{
  const temp=temporaryDirectory();t.after(()=>temp.cleanup());
  const candidate={pid:1,parentPid:0,name:path.basename(process.execPath),image:process.execPath,startedAt:'1'};
  for(const arg of ['','two words','single\'quote','double"quote'])for(const command of [process.execPath,path.basename(process.execPath)])
    assert.equal(matchesMcpCommand(candidate,[process.execPath,arg],{command,args:[arg]},{cwd:temp.directory}),false);
  const script=path.join(temp.directory,'script with spaces');writeFileSync(script,'#!/bin/sh\n','utf8');chmodSync(script,0o755);
  assert.equal(matchesMcpCommand({...candidate,image:'/bin/sh'},['/bin/sh',script],{command:script},{cwd:temp.directory}),false);
  assert.equal(matchesMcpCommand(candidate,[process.execPath,'plain'],{command:process.execPath,args:['plain']}),true);
});

test('已证明的 MCP 包装器及同容器后代可在空闲核验中保留，未知旁路进程仍阻止回收',{timeout:45000},async t=>{
  const temp=temporaryDirectory(),home=temp.directory,ready=path.join(home,'native.json'),mcpReady=path.join(home,'mcp.json'),directory=path.join(home,process.platform==='darwin'?'shim':'shim with spaces');mkdirSync(directory);
  const wrapper=path.join(directory,process.platform==='win32'?'launch.cmd':'mcp-script'),server=path.join(home,'mcp.mjs');
  writeFileSync(server,`import{spawn}from'node:child_process';import{writeFileSync,renameSync}from'node:fs';const leaf=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});writeFileSync(process.argv[2]+'.tmp',JSON.stringify({mcp:process.pid,leaf:leaf.pid,args:process.argv.slice(3)}));renameSync(process.argv[2]+'.tmp',process.argv[2]);setInterval(()=>{},1000);`,'utf8');
  writeFileSync(wrapper,process.platform==='win32'?'@"'+process.execPath+'" "'+server+'" %*\r\n':'#!'+process.execPath+'\n'+readFileSync(server,'utf8'),'utf8');
  if(process.platform!=='win32')chmodSync(wrapper,0o755);
  const command=process.platform==='win32'?path.join(process.env.SystemRoot!,'System32','cmd.exe'):wrapper;

  const literalArgs=process.platform==='darwin'?['plain']:['two words','','C:\\trailing\\','literal"quote','literal%PATH%','literal!value','literal^value','literal&value'],wrapperArgs=[mcpReady,...literalArgs];
  const mcpArgs=process.platform==='win32'?['/e:ON','/v:OFF','/d','/c','""'+wrapper+'" '+wrapperArgs.map(batchLiteral).join(' ')+'"']:wrapperArgs;
  const source=`const{spawn}=require('node:child_process'),fs=require('node:fs');const options={stdio:'ignore',windowsHide:true};const mcp=spawn(${JSON.stringify(command)},${JSON.stringify(mcpArgs)},{...options,windowsVerbatimArguments:process.platform==='win32'}),tool=spawn(process.execPath,['-e','setInterval(()=>{},2000)'],options);fs.writeFileSync(process.argv[1]+'.tmp',JSON.stringify({native:process.pid,mcp:mcp.pid,tool:tool.pid}));fs.renameSync(process.argv[1]+'.tmp',process.argv[1]);setInterval(()=>{},1000);`;
  let owner:Awaited<ReturnType<typeof rememberOwnedChild>>;
  if(process.platform==='win32')owner=(await startNativeTestHost({executable:{command:process.execPath,prefix:[]},cwd:home,configHome:home,env:{...process.env}},['-e',source,ready],{home})).record;
  else owner=await rememberOwnedChild(home,spawnPosixSupervisor(process.execPath,['-e',source,ready],{stdio:'ignore',waitForNative:true,home}),'codex-runtime',{posixGroup:true});
  t.after(async()=>{try{assert.deepEqual(await releaseNativeTestLaunches(home),[]);}finally{await temp.cleanup();}});
  assert.ok(owner);
  for(let count=0;(!existsSync(ready)||!existsSync(mcpReady))&&count<200;count++)await delay(20);
  const pids=JSON.parse(readFileSync(ready,'utf8')) as {native:number;mcp:number;tool:number},serverPids=JSON.parse(readFileSync(mcpReady,'utf8')) as {mcp:number;leaf:number;args:string[]};
  assert.deepEqual(serverPids.args,literalArgs,'真实 cmd/脚本链传给 Node 的参数必须与声明值相同');
  const native=await processIdentity(pids.native);if(process.platform!=='win32')await declareOwnedNative(owner,native);
  const mcp=await processIdentity(pids.mcp),leaf=await processIdentity(serverPids.leaf),tool=await processIdentity(pids.tool);
  const members=[owner.identity,...await processDescendants(owner.identity,owner)],context={cwd:home,path:await nativeMcpPath(native)};
  const scope={inWindowsJob:process.platform==='win32',nativeChain:[native,owner.identity],windowsJobMembers:members,inContainer:true,containerMembers:members};
  const infrastructure=createMcpWorkload(native,[{command:wrapper,args:wrapperArgs}],context).infrastructure;
  assert.equal(await infrastructure(mcp,scope),true);assert.equal(await infrastructure(leaf,scope),true);assert.equal(await infrastructure(tool,scope),false);
  assert.equal(await infrastructure(leaf,{...scope,inContainer:false}),false);
  assert.equal(await infrastructure({...leaf,startedAt:'0'},scope),false);
  if(process.platform==='win32'){
    const raw=await readWindowsProcessArguments(mcp);
    assert.equal(matchesMcpCommand(mcp,raw,{command:wrapper,args:wrapperArgs},context),true,raw);
  }
  const inspect=(candidate:ProcessIdentity,actual:RuntimeWorkloadScope)=>ownedWindowsConsoleInfrastructure(candidate,actual)||infrastructure(candidate,actual);
  const toolTree=members.filter(member=>member.pid===tool.pid||member.parentPid===tool.pid);
  await assert.rejects(assertRuntimeWorkloadIdle({native,owners:[owner],infrastructure:inspect}),error=>{
    const failure=error as {code?:string;restartBlocker?:{pid:number;procStart:string}};
    return failure.code==='runtime_workload_active'&&toolTree.some(member=>member.pid===failure.restartBlocker?.pid&&member.startedAt===failure.restartBlocker.procStart);
  });
  await stopOwnedProcess(tool);
  for(let count=0;count<100&&(await Promise.all(toolTree.map(ownedProcessState))).some(state=>state!=='dead');count++)await delay(20);
  assert.ok((await Promise.all(toolTree.map(ownedProcessState))).every(state=>state==='dead'));
  await assertRuntimeWorkloadIdle({native,owners:[owner],infrastructure:inspect});
  assert.equal(await ownedProcessState(native),'alive');assert.equal(await ownedProcessState(leaf),'alive');
});

test('同一 MCP 根的拒绝或查询错误不缓存，下一份新证据仍可重新核验',async()=>{
  const root=await processIdentity(process.pid),native=await processIdentity(root.parentPid);
  const scope={inWindowsJob:process.platform==='win32',nativeChain:[native],windowsJobMembers:[root],inContainer:true,containerMembers:[root]};
  for(const reject of [false,true]){
    let attempts=0;
    const infrastructure=createMcpWorkload(native,[],{},async()=>{attempts++;if(attempts===1){if(reject)throw Error('瞬时查询失败');return false;}return true;}).infrastructure;
    if(reject)await assert.rejects(infrastructure(root,scope),/瞬时查询失败/);else assert.equal(await infrastructure(root,scope),false);
    assert.equal(await infrastructure(root,scope),true);assert.equal(attempts,2);
  }
});

test('相对 argv0 的 MCP 根只按需补齐映像，补查期间换代或重挂不能通过归属证明',async()=>{
  const native={pid:100,parentPid:1,name:'codex',startedAt:'1'},root:ProcessIdentity={pid:200,parentPid:100,name:'./node',startedAt:'2'};
  const recovered={...root,image:process.execPath};let reads=0;
  const verify=async(candidate:ProcessIdentity)=>matchesMcpCommand(candidate,['./node','plain'],{command:process.execPath,args:['plain']});
  assert.equal(await verify(root),false);
  assert.equal(await verifyMcpRoot(native,root,verify,{identity:async pid=>{assert.equal(pid,root.pid);reads++;return recovered;},state:async()=>{assert.fail('成功的根不应另查状态');}}),true);
  assert.equal(reads,1);assert.equal(root.image,undefined);
  assert.equal(await verifyMcpRoot(native,root,async()=>true,{identity:async()=>{assert.fail('其他精确证明已通过时不应补查映像');},state:async()=>{assert.fail('成功的根不应另查状态');}}),true);
  assert.equal(await verifyMcpRoot(native,recovered,verify,{identity:async()=>{assert.fail('已有完整映像不应重复补查');},state:async()=>{assert.fail('成功的根不应另查状态');}}),true);
  for(const changed of [{...recovered,startedAt:'3'},{...recovered,parentPid:101}])
    await assert.rejects(verifyMcpRoot(native,root,verify,{identity:async()=>changed,state:async()=> 'alive'}),{code:'runtime_workload_unverified'});
});

test('批量根核验仅忽略精确旧代次已死的查询错误，活代次及未知状态仍拒绝',async()=>{
  const native={pid:100,parentPid:1,name:'codex',startedAt:'1'},root:ProcessIdentity={pid:200,parentPid:100,name:'node',image:process.execPath,startedAt:'2'};
  for(const stage of ['identity','proof'] as const)for(const code of ['ENOENT','process_identity_unknown']){
    const candidate={...root,...(stage==='identity'?{image:undefined}:{})},failure=Object.assign(Error('根在查询中退出'),{code});
    for(const state of ['alive','unknown','dead'] as const){
      const checking=verifyMcpRoot(native,candidate,async()=>{if(stage==='identity')return false;throw failure;},{identity:async()=>{throw failure;},state:async pinned=>{assert.deepEqual(pinned,candidate);return state;}});
      if(state==='dead')assert.equal(await checking,false);else await assert.rejects(checking,error=>error===failure);
    }
  }
  const failure=Object.assign(Error('旁支已退出'),{code:'ENOENT'});
  assert.deepEqual(await Promise.all([
    verifyMcpRoot(native,root,async()=>true),
    verifyMcpRoot(native,{...root,pid:201},async()=>{throw failure;},{identity:async()=>root,state:async()=> 'dead'}),
  ]),[true,false]);
});

test('MCP 独立组的每个成员都须属于同一原生会话并可追溯到精确根，未知成员拒绝整组',()=>{
  const native={pid:100,parentPid:1,name:'codex',startedAt:'1',group:90,session:90};
  const root={pid:200,parentPid:100,name:'wrapper',startedAt:'2',group:200,session:90};
  const server={pid:300,parentPid:200,name:'server',startedAt:'3',group:200,session:90};
  assert.equal(verifyMcpGroup(native,root,[root,server]).members.length,2);
  assert.throws(()=>verifyMcpGroup(native,root,[root,server,{pid:400,parentPid:100,name:'other',startedAt:'4',group:200,session:90}]),{code:'runtime_workload_active'});
  for(const changed of [{...root,parentPid:101},{...root,group:90},{...root,session:91},{...root,startedAt:'0'}])
    assert.throws(()=>verifyMcpGroup(native,changed,[changed,server]),{code:'runtime_workload_active'});
  assert.throws(()=>verifyMcpGroup(native,root,[root,{...server,parentPid:999}]),{code:'runtime_workload_active'});
});

test('Darwin 多个 MCP 共用一次 ps/JXA/ps 快照，跨查询复用的代次不能进入组证明',async()=>{
  const startedAt='Wed Dec  2 12:00:00 2026',native={pid:100,parentPid:1,name:'codex',image:'/usr/bin/codex',startedAt,group:100,session:100};
  const rows=[native,...[200,300,400,500].flatMap(pid=>[{pid,parentPid:100,name:'node',image:'/usr/bin/node',startedAt,group:pid,session:100},{pid:pid+1,parentPid:pid,name:'server',image:'/usr/bin/node',startedAt,group:pid,session:100}])];
  let calls:string[]=[],changed=false;
  const query=async(command:string)=>{
    calls.push(command);
    return{stdout:command.endsWith('osascript')?JSON.stringify(rows.map(({pid,group,session})=>({pid,group,session}))):rows.map(row=>`${row.pid} ${row.parentPid} S ${changed&&calls.length===3&&row.pid===200?'Wed Dec  2 12:00:01 2026':row.startedAt} ${row.image}`).join('\n')};
  };
  assert.equal((await readMcpProcesses(rows.map(row=>row.pid),query,'darwin')).length,9);
  assert.deepEqual(calls,['/bin/ps','/usr/bin/osascript','/bin/ps']);
  calls=[];changed=true;
  await assert.rejects(readMcpProcesses(rows.map(row=>row.pid),query,'darwin'),{code:'runtime_workload_active'});
});

test('批量组复核覆盖所有原生根，已捕获的活后代离开组时仍阻止停止',async()=>{
  const native={pid:100,parentPid:1,name:'codex',startedAt:'1',group:100,session:100};
  const root={pid:200,parentPid:100,name:'wrapper',startedAt:'2',group:200,session:100},server={pid:201,parentPid:200,name:'server',startedAt:'3',group:200,session:100};
  const other={...root,pid:300,group:300},proof=verifyMcpGroup(native,root,[root,server]);
  let queries=0;
  const current=await captureMcpGroups(native,[root,other],[proof],async(groups,pinned=[])=>{
    queries++;assert.deepEqual(groups,[200,300]);assert.ok(pinned.includes(100)&&pinned.includes(201));return[native,root,server,other];
  });
  assert.equal(queries,1);assert.equal(current.length,2);
  await assert.rejects(captureMcpGroups(native,[root],[proof],async()=>[native,root,{...server,group:999}]),error=>(error as {restartBlocker?:{pid:number}}).restartBlocker?.pid===201);
  assert.equal((await captureMcpGroups(native,[root],[proof],async()=>[native,root,{...server,startedAt:'4',group:999}]))[0]!.members.length,1,'旧 PID 已复用时不能把新代次认作旧幸存者');
});

test('MCP 组回收共享 EOF 与 TERM 宽限期，每组最多一次 TERM 和一次 KILL',async()=>{
  const native={pid:100,parentPid:1,name:'codex',startedAt:'1',group:100,session:100};
  const rows=[200,300].flatMap(pid=>[{pid,parentPid:100,name:'wrapper',startedAt:'2',group:pid,session:100},{pid:pid+1,parentPid:pid,name:'server',startedAt:'3',group:pid,session:100}]);
  const proofs=[200,300].map(pid=>verifyMcpGroup(native,rows.find(row=>row.pid===pid)!,rows.filter(row=>row.group===pid)));
  let current=rows;const waits:number[]=[],signals:{group:number;signal:string}[]=[],pins:number[][]=[];
  const receipts=await cleanupMcpGroups(proofs,{
    processes:async pids=>{pins.push([...pids]);return current.filter(row=>pids.includes(row.pid));},
    groups:async groups=>current.filter(row=>groups.includes(row.group)),
    signal:(group,signal)=>{signals.push({group,signal});if(signal==='SIGKILL')current=current.filter(row=>row.group!==group);},
    wait:async milliseconds=>{waits.push(milliseconds);},
  });
  assert.deepEqual(waits,[1000,2000,200]);
  assert.deepEqual(signals,[{group:200,signal:'SIGTERM'},{group:300,signal:'SIGTERM'},{group:200,signal:'SIGKILL'},{group:300,signal:'SIGKILL'}]);
  assert.equal(pins.filter(pids=>pids.length===2&&pids.includes(200)&&pids.includes(300)).length,2,'每次发送前批量核验两组组长，不能仅凭组号回收');
  assert.ok(receipts.every(receipt=>receipt.outcome==='stopped'&&receipt.survivors.length===0));
});

test('MCP 在最终发信号前失去组长代次或组归属时，不发送负组号信号并保留精确幸存者',async()=>{
  const native={pid:100,parentPid:1,name:'codex',startedAt:'1',group:100,session:100};
  const root={pid:200,parentPid:100,name:'wrapper',startedAt:'2',group:200,session:100},server={pid:201,parentPid:200,name:'server',startedAt:'3',group:200,session:100};
  const proof=verifyMcpGroup(native,root,[root,server]);
  for(const late of [undefined,{...root,startedAt:'4'},{...root,group:999},{...root,session:999}]){
    let reads=0;
    const [receipt]=await cleanupMcpGroups([proof],{
      processes:async pids=>{reads++;return(reads===2?(late?[late]:[]):reads===1?[root,server]:[server]).filter(row=>pids.includes(row.pid));},
      groups:async()=>[root,server],signal:()=>assert.fail('最终组长 pin 不符时禁止任何负组号信号'),wait:async()=>{},
    });
    assert.equal(receipt!.outcome,'leader_gone');assert.deepEqual(receipt!.signals,[]);
    assert.deepEqual(receipt!.survivors,[{pid:201,procStart:'3',image:'server'}]);
  }
  const [unknown]=await cleanupMcpGroups([proof],{
    processes:async pids=>[root,server].filter(row=>pids.includes(row.pid)),
    groups:async()=>[root,server,{...server,pid:202,parentPid:100}],
    signal:()=>assert.fail('未知成员不能被原服务器根扩大回收权限'),wait:async()=>{},
  });
  assert.equal(unknown!.outcome,'unverified');assert.deepEqual(unknown!.signals,[]);
  assert.deepEqual(unknown!.survivors.map(value=>value.pid),[200,201]);
  let reads=0;
  const [drained]=await cleanupMcpGroups([proof],{
    processes:async()=>++reads===1?[root,server]:[],groups:async()=>[root,server],
    signal:()=>assert.fail('最终 pin 后组长消失时不能发送信号'),wait:async()=>{},
  });
  assert.equal(drained!.outcome,'leader_gone');assert.deepEqual(drained!.signals,[]);assert.deepEqual(drained!.survivors,[]);
});

test('后续组查询失败不会改写清理终态或复活已结束的 pin，终态幸存者仍可只读裁减',async()=>{
  const native={pid:100,parentPid:1,name:'codex',startedAt:'1',group:100,session:100};
  const members=[200,300].flatMap(pid=>[{pid,parentPid:100,name:'wrapper',startedAt:'2',group:pid,session:100},{pid:pid+1,parentPid:pid,name:'server',startedAt:'3',group:pid,session:100}]);
  const proofs=[200,300].map(pid=>verifyMcpGroup(native,members.find(row=>row.pid===pid)!,members.filter(row=>row.group===pid)));
  for(const mode of ['eof','stopped','leader_gone','leader_pruned'] as const){
    let current=members.filter(member=>mode==='eof'?member.group!==200:mode.startsWith('leader')?member.pid!==200:true),elapsed=0;
    const failAt=mode==='stopped'||mode==='leader_pruned'?3200:3000;
    const receipts=await cleanupMcpGroups(proofs,{
      processes:async pids=>{if(elapsed>=failAt)throw Error('后续快照不可读取');return current.filter(member=>pids.includes(member.pid));},
      groups:async groups=>current.filter(member=>groups.includes(member.group)),
      signal:(group,signal)=>{if(group===200){assert.equal(mode,'stopped');assert.equal(signal,'SIGTERM');current=current.filter(member=>member.group!==200);}},
      wait:async milliseconds=>{elapsed+=milliseconds;if(mode==='leader_pruned'&&milliseconds===2000)current=current.filter(member=>member.group!==200);},
    });
    assert.equal(receipts[0]!.outcome,mode==='eof'?'exited':mode==='stopped'?'stopped':'leader_gone');
    assert.deepEqual(receipts[0]!.survivors,mode==='leader_gone'?[{pid:201,procStart:'3',image:'server'}]:[]);
    assert.equal(receipts[1]!.outcome,'unverified');assert.ok(receipts[1]!.survivors.every(member=>member.pid>=300));
  }
  let reads=0;
  const added={pid:202,parentPid:201,name:'new-server',startedAt:'4',group:200,session:100};
  const [unverified]=await cleanupMcpGroups([proofs[0]!],{
    processes:async()=>{if(++reads===1)return members.filter(member=>member.group===200);throw Error('最终组长查询失败');},
    groups:async()=>[...members.filter(member=>member.group===200),added],
    signal:()=>assert.fail('最终 pin 查询失败时不得发送组信号'),wait:async()=>{},
  });
  assert.equal(unverified!.outcome,'unverified');assert.ok(unverified!.survivors.some(member=>member.pid===202&&member.procStart==='4'));
});

test('MCP 回收只对仍匹配原代次的活组长发送有界组信号，组长消失后仅报告精确幸存代次',{skip:process.platform==='win32',timeout:30000},async t=>{
  for(const loseLeader of [false,true]){
    const temp=temporaryDirectory(),home=temp.directory;
    const nativeChild=spawnPosixSupervisor(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',waitForNative:false,home});
    const native=await rememberOwnedChild(home,nativeChild,'host-control',{posixGroup:true});assert.ok(native);
    const child=spawnPosixSupervisor(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',waitForNative:false,home});
    const owner=await rememberOwnedChild(home,child,'host-control',{posixGroup:true});assert.ok(owner);
    let members:ProcessIdentity[]=[];
    t.after(async()=>{try{for(const member of members)if(member.pid!==owner.identity.pid)await stopOwnedProcess(member);await releaseOwnedProcess(owner);await releaseOwnedProcess(native);}finally{await temp.cleanup();}});
    for(let count=0;count<100;count++){members=[owner.identity,...await processDescendants(owner.identity,owner)];if(members.length>1)break;await delay(20);}
    assert.ok(members.length>1);

    const proof:McpGroupProof={native:native.identity,root:owner.identity,group:owner.identity.pid,session:owner.identity.pid,members};
    await stopOwnedProcess(native.identity);
    if(loseLeader)await stopOwnedProcess(owner.identity,{force:true});
    const [receipt]=await cleanupMcpGroups([proof]);assert.ok(receipt);
    if(loseLeader){assert.equal(receipt.outcome,'leader_gone');assert.deepEqual(receipt.signals,[]);assert.ok(receipt.survivors.length>0);assert.ok(receipt.survivors.every(value=>members.some(member=>member.pid===value.pid&&member.startedAt===value.procStart)));}
    else{assert.equal(receipt.outcome,'stopped');assert.equal(receipt.signals[0],'SIGTERM');assert.ok(receipt.signals.length===1||receipt.signals.length===2&&receipt.signals[1]==='SIGKILL');assert.deepEqual(receipt.survivors,[]);}
  }
});
