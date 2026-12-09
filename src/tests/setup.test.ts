import test from 'node:test';
import { VERSION } from '../version.js';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, renameSync, statSync, utimesSync } from 'node:fs';
import path from 'node:path';
import {parse} from 'smol-toml';
import { preparePlugins, setup, uninstall, updateGuidance, type SetupServices } from '../install/setup.js';
import { installedCacheDirectories } from '../install/installation.js';
import {atomicJson,readJson} from '../shared/files.js';
import {CLI_PATH} from '../shared/package-location.js';
import { activeRuntime,fileHashes } from '../install/runtime-install.js';
import { startupHeldElsewhere, withBrokerStartup } from '../broker/broker-startup.js';
import { CUSTODY_PROTOCOL } from '../broker/custody-protocol.js';
import { processIdentity } from '../process/process.js';
import { listenBroker } from '../ipc/ipc.js';
import { readBrokerUpgradePending } from '../ipc/broker-upgrade.js';
import { ownedSocketDirectory } from '../shared/local-paths.js';
import { Store } from '../storage/store.js';

import { fixture, autonomousNext } from './setup-fixture.js';

test('升级保留有效的 IPC 令牌，旧令牌为空且没有监听时重新生成并启动协调器',async t=>{
  const f=fixture(t),file=path.join(f.home,'run','token');
  await setup({home:f.home},f.services);
  const token=readFileSync(file,'utf8');
  await setup({home:f.home},f.services);
  assert.equal(readFileSync(file,'utf8'),token);
  writeFileSync(file,'','utf8');
  const preview=await setup({home:f.home,dryRun:true},f.services) as {actions:string[]};
  assert.ok(preview.actions.some(action=>action.includes('修复损坏的本地 IPC 令牌')));
  assert.equal(readFileSync(file,'utf8'),'');
  let starts=0;
  f.services.broker=async(method,_params,options)=>{
    if(method==='ping'&&options?.start!==false){
      starts++;assert.match(readFileSync(file,'utf8'),/^[a-f0-9]{64}$/);return {pid:process.pid,runtime:{generation:'new',buildId:activeRuntime(f.home)?.buildId,windowsIndependent:true}} as any;
    }
    throw Object.assign(Error('隔离 broker 不存在'),{code:'ENOENT'});
  };
  const result=await setup({home:f.home},f.services) as {brokerRestarted:boolean};
  assert.equal(result.brokerRestarted,true);
  assert.equal(starts,1);
  assert.notEqual(readFileSync(file,'utf8'),token);
});

test('旧 Claude worker 仍监听时，损坏令牌阻止升级且保留安装和原连接',{skip:process.platform!=='linux'},async t=>{
  const f=fixture(t),file=path.join(f.home,'run','token');
  await setup({home:f.home},f.services);
  const address=path.join(ownedSocketDirectory(f.home),'cc-0123456789abcdef.sock');
  const server=await listenBroker(f.home,async()=>({}),address);
  try{
    const corrupted=Buffer.alloc(64);writeFileSync(file,corrupted);

    const ignored=readdirSync(path.dirname(address)).flatMap(name=>{
      const entry=path.join(path.dirname(address),name),stat=lstatSync(entry,{bigint:true});
      return stat.isSocket()&&String(stat.dev)===server.identity?.dev&&String(stat.ino)===server.identity?.ino?[path.relative(f.home,entry).replaceAll('\\','/')]:[];
    });
    const before=fileHashes(f.home,ignored),calls=f.calls.length;
    await assert.rejects(setup({home:f.home},f.services),{code:'ipc_token_repair_blocked',message:/重启电脑，或等后台 Claude 退出后，再运行同样的安装命令/});
    assert.deepEqual(fileHashes(f.home,ignored),before);
    assert.equal(f.calls.length,calls);
    assert.deepEqual(readFileSync(file),corrupted);
    assert.equal(existsSync(address),true);
  }finally{await server.close();}
});

test('重复准备保留稳定入口及未变文件，清理废弃文件而不删除插件目录',async t=>{
  const f=fixture(t),root=await preparePlugins(f.home),target=path.join(root,'plugins','codex'),bridge=path.join(target,'bridge.cjs'),old=new Date('2000-01-01T00:00:00Z');
  utimesSync(bridge,old,old);const before=statSync(bridge).mtimeMs;writeFileSync(path.join(target,'obsolete.js'),'已废弃','utf8');
  await preparePlugins(f.home);assert.equal(statSync(bridge).mtimeMs,before);assert.equal(existsSync(path.join(target,'obsolete.js')),false);assert.ok(existsSync(path.join(target,'.mcp.json')));
  const server=readJson<any>(path.join(target,'.mcp.json')).mcpServers.claude;
  for(const name of ['NXBRIDGE_PROCESS_REGISTRY','NXBRIDGE_TEST_SCOPE']){assert.ok(server.env_vars.includes(name),'原生 MCP 必须转交测试归属变量');assert.equal(server.env?.[name],undefined,'插件只声明变量名，不固化本次测试路径或范围');}
});

test('嵌套来源清单在安装与卸载中使用同一归属判定',async t=>{
  const f=fixture(t),run=f.services.run!;
  f.services.run=async(host,args)=>{
    const result=await run(host,args);
    return args[1]==='marketplace'&&args[2]==='list'?JSON.stringify(JSON.parse(result).map((value:any)=>({name:value.name,source:{source:{path:value.path}}}))):result;
  };
  assert.equal((await setup({home:f.home},f.services) as any).installed,true);
  assert.equal((await setup({home:f.home},f.services) as any).installed,true);
  assert.equal((await uninstall(f.home,{},f.services) as any).removed,true);assert.equal(f.registry.codex.installed,false);assert.equal(f.registry.claude.installed,false);
});

test('安装、更新和卸载只读取自有 Codex 市场，远程目录故障不阻塞本地维护',async t=>{
  const f=fixture(t),run=f.services.run!;
  f.services.run=async(host,args)=>{
    if(host==='codex'&&args[0]==='plugin'&&args[1]==='list'&&args[args.indexOf('--marketplace')+1]!=='nxbridge-local')throw Error('隔离远程插件目录不可达');
    return run(host,args);
  };
  assert.equal((await setup({home:f.home},f.services) as any).installed,true);
  f.registry.codex.enabled=false;
  assert.equal((await setup({home:f.home},f.services) as any).installed,true);
  assert.equal(f.registry.codex.enabled,false);
  assert.equal((await uninstall(f.home,{},f.services) as any).removed,true);
  assert.ok(f.calls.filter(call=>call.host==='codex'&&call.args[1]==='list').length>=3);
});


test('跨版本已登记宿主仍存活或代次未知时只同步现有路径，退出后才刷新原生版本登记',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const previous=path.join(path.dirname(f.cache('codex')),'0.1.0');renameSync(f.cache('codex'),previous);f.registry.codex.version='0.1.0';
  atomicJson(path.join(previous,'.codex-plugin','plugin.json'),{name:'nxbridge',version:'0.1.0'});writeFileSync(path.join(previous,'bridge.cjs'),'旧轮次已信任的字节','utf8');const before=fileHashes(previous),run=f.services.run!;
  f.services.run=async(host,args)=>{if(host==='codex'&&args[1]==='add')rmSync(previous,{recursive:true});return run(host,args);};
  f.services.nativeProcesses=async()=>[{pid:123,startedAt:'仍在运行的原生代次'}];
  const updated=await setup({home:f.home},f.services) as any;
  const update=updated.updates.find((value:any)=>value.host==='codex');
  assert.ok(existsSync(previous));assert.notDeepEqual(fileHashes(previous),before);assert.equal(update.mode,'file-sync-fallback');assert.deepEqual(update.paths,[previous]);assert.equal(readJson<any>(path.join(previous,'.codex-plugin','plugin.json')).version,VERSION);
  assert.equal(f.registry.codex.version,'0.1.0');assert.equal(update.cacheVersions[0].nativeVersion,'0.1.0');assert.equal(update.cacheVersions[0].cacheVersion,VERSION);assert.equal(update.cacheVersions[0].nativeInventoryLag,true);
  const advertised=path.join(f.home,'marketplace','plugins','codex','.codex-plugin','plugin.json'),payload=path.join(f.home,'marketplace','.nxbridge-payload','codex');
  assert.equal(readJson<any>(advertised).version,'0.1.0');assert.deepEqual(fileHashes(payload),fileHashes(previous));
  assert.ok(updated.notes.some((value:string)=>value.includes('原生清单版本可能仍显示旧版')));
  assert.deepEqual(updated.reloadRequired,{claude:false,codex:true});
  const synced=fileHashes(previous);f.services.nativeProcesses=async()=>{throw Error('隔离探测不可用');};
  const unchanged=await setup({home:f.home},f.services) as any;assert.deepEqual(fileHashes(previous),synced);assert.deepEqual(unchanged.reloadRequired,{claude:false,codex:false});assert.deepEqual(unchanged.next,autonomousNext);
  f.services.nativeProcesses=async()=>[];
  f.services.run=async(host,args)=>{if(host==='codex'&&args[1]==='add'){assert.ok(existsSync(path.join(f.home,'cache-retention-pending.json')));assert.equal(readJson<any>(advertised).version,VERSION);}return run(host,args);};
  await setup({home:f.home},f.services);assert.equal(f.registry.codex.version,VERSION);assert.ok(existsSync(f.cache('codex')));assert.equal(readJson<any>(advertised).version,VERSION);
  await setup({home:f.home},f.services);assert.equal(existsSync(previous),false);
});

test('插件文件未变仍提示原生待信任状态，已信任和元数据不可读时分别给出准确操作',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);f.trust('modified');
  const pending=await setup({home:f.home},f.services) as any;
  assert.deepEqual(pending.reloadRequired,{claude:false,codex:false});assert.equal(pending.next.length,1+autonomousNext.length);assert.match(pending.next[0],/\/hooks.*确认/);assert.deepEqual(pending.next.slice(1),autonomousNext);assert.match(pending.notice,/还没有重新信任/);
  const config=readFileSync(path.join(f.codex,'config.toml'),'utf8');f.trust('trusted');
  const trusted=await setup({home:f.home},f.services) as any;assert.deepEqual(trusted.next,autonomousNext);assert.match(trusted.notice,/这次更新不需要已打开的 Claude 和 Codex 窗口额外操作；以前就有的 Codex hook 报错.*仍按 nxbridge status 里的清单处理/);assert.equal(readFileSync(path.join(f.codex,'config.toml'),'utf8'),config);
  f.trust(undefined);writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'隔离旧内容','utf8');
  const unknown=await setup({home:f.home},f.services) as any;assert.equal(unknown.reloadRequired.codex,true);assert.ok(unknown.next.some((value:string)=>value.startsWith('先做这一步：')&&value.includes('显示内容已变更')));assert.ok(!unknown.next.some((value:string)=>value.includes('/reload-plugins')));
});

test('插件更新按当前存活的 Codex 根会话给出确切重启或恢复命令，已结束会话不提示',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const peers=[{id:'owned',host:'codex',name:'后台搭档',owner:'nxbridge',kind:'root',sessionId:'owned-session'},{id:'user',host:'codex',name:'用户窗口',owner:'user',kind:'root',sessionId:'user-session'},{id:'gone',host:'codex',name:'已结束窗口',owner:'user',kind:'root',sessionId:'gone-session'},{id:'child',host:'codex',name:'子代理',owner:'nxbridge',kind:'subagent',sessionId:'child-session'},{id:'off',host:'codex',name:'已关闭成员',owner:'nxbridge',kind:'root',enabled:false,sessionId:'off-session'}];
  let status={peers,endpoints:peers.map(peer=>({peerId:peer.id,active:peer.id!=='gone'}))};
  const broker=f.services.broker!;
  f.services.broker=async(method,params,options)=>method==='status'?status as any:broker(method,params,options);
  writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'待更新的原插件','utf8');
  const updated=await setup({home:f.home},f.services) as any,text=updated.next.join('\n');
  assert.match(text,/nxbridge restart codex --member owned/);assert.match(text,/你自己开的 Codex 窗口：/);assert.doesNotMatch(text,/「已结束窗口」|codex resume/);assert.doesNotMatch(text,/gone-session|child-session|off-session|<成员ID>|下一轮会自动恢复/);

  assert.match(text,/你自己开的 Codex 窗口：(先信任 hooks，再)?逐个退出再恢复原会话，在那之前可能一直报“plugin contents changed; hook approval required”；哪些窗口受影响、各自怎么恢复，以 nxbridge status 里的清单为准/);
  status={peers:[],endpoints:[]};writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'再次更新的原插件','utf8');
  const empty=await setup({home:f.home},f.services) as any;assert.equal(empty.next.some((value:string)=>/restart codex|codex resume/.test(value)),false);
});

test('新协调器会自动刷新时，后台 Codex 不再列手动命令；用户窗口仍逐个列出，已信任时不要求先信任',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const peers=[{id:'owned',host:'codex',name:'后台搭档',owner:'nxbridge',kind:'root',sessionId:'owned-session'},{id:'user',host:'codex',name:'用户窗口',owner:'user',kind:'root',sessionId:'user-session'}];
  const status={peers,endpoints:peers.map(peer=>({peerId:peer.id,active:true})),capabilities:{codexHookAutoRefresh:true}};
  const broker=f.services.broker!;
  f.services.broker=async(method,params,options)=>method==='status'?status as any:broker(method,params,options);
  for(const trust of ['modified','trusted'] as const){
    f.trust(trust);writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'自动刷新前的原插件 '+trust,'utf8');
    const updated=await setup({home:f.home},f.services) as any,text=updated.next.join('\n');
    assert.equal(updated.reloadRequired.codex,true,trust);
    assert.match(text,/nxbridge 后台的 Codex：.*nxbridge 会在它们空闲时自动按原会话重启，不用操作/,trust);
    assert.doesNotMatch(text,/nxbridge restart codex --member owned/,trust);
    assert.match(text,/你自己开的 Codex 窗口：.*以 nxbridge status 里的清单为准/,trust);
    if(trust==='trusted'){assert.doesNotMatch(text,/先信任 hooks|先做这一步/);assert.match(text,/你自己开的 Codex 窗口：逐个退出再恢复原会话/);}
    else{assert.match(text,/先做这一步：/);assert.match(text,/信任 hooks 后，nxbridge 会在它们空闲时自动按原会话重启/);assert.match(text,/先信任 hooks，再逐个退出再恢复原会话/);}
  }

  delete (status.capabilities as any).codexHookAutoRefresh;f.trust('trusted');writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'旧协调器下的原插件','utf8');
  const manual=(await setup({home:f.home},f.services) as any).next.join('\n');
  assert.match(manual,/nxbridge restart codex --member owned/);assert.doesNotMatch(manual,/自动按原会话重启/);

  (status.capabilities as any).codexHookAutoRefresh=false;(status.endpoints[1] as any).configHome=f.codex;writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'未启动独立后台时的原插件','utf8');
  const bootstrap=(await setup({home:f.home},f.services) as any).next.join('\n');
  assert.match(bootstrap,/独立后台还没启动，没法自动重启：先在普通 PowerShell 运行一次 nxbridge bootstrap/);assert.doesNotMatch(bootstrap,/--member owned/);
  assert.match(bootstrap,/你自己开的 Codex 窗口：.*以 nxbridge status 里的清单为准/);
});

test('只是程序入口变了时，不要求信任也不承诺不报错；已有报错按状态清单处理',()=>{
  const targets={owned:[{id:'owned',name:'后台搭档'}],user:[{name:'用户窗口',sessionId:'s'}],autoRestartAvailable:true};
  const entryOnly=updateGuidance({claude:false,codex:true},false,targets,false).next.join(' ');
  assert.match(entryOnly,/你自己开的 Codex 窗口：这次更新没有改 Codex 插件的 hooks，不需要重新信任；窗口里 nxbridge 的工具要等这个窗口退出再恢复原会话后才用上新版.*按 nxbridge status 里的清单处理/);
  assert.doesNotMatch(entryOnly,/先信任 hooks|不会报错/);assert.match(entryOnly,/nxbridge 会在它们空闲时自动按原会话重启/);

  const unknownTrust=updateGuidance({claude:false,codex:true},undefined,targets,false).next;
  assert.doesNotMatch(unknownTrust.join(' '),/先信任 hooks，再|重新信任才会生效/);assert.equal(unknownTrust.some(value=>value.startsWith('先做这一步')),false);

  const pendingTrust=updateGuidance({claude:false,codex:true},true,targets,false).next.join(' ');
  assert.match(pendingTrust,/先做这一步：Codex 里 nxbridge 的 hook 需要重新信任/);assert.doesNotMatch(pendingTrust,/不需要重新信任/);
  assert.match(updateGuidance({claude:false,codex:true},true,targets,true).next.join(' '),/先信任 hooks，再逐个退出再恢复原会话/);
});

test('后台服务切换未确认时按正在运行的版本说明结果、原因和下一步',()=>{
  const partial=updateGuidance({claude:false,codex:false},false,undefined,false,{reason:'原协调器拒绝了交接准备。',log:'/h/run/broker-update.log',serving:'old'});
  const unknown=updateGuidance({claude:false,codex:false},false,undefined,false,{reason:'等待新服务就绪超时',serving:'unknown'}).notice;
  const next=updateGuidance({claude:false,codex:false},false,undefined,false,{reason:'交接结果未结算',serving:'new'}).notice;
  const suffix='。原工程目录可以移走或删除。插件内容没有变化，这次更新不需要已打开的 Claude 和 Codex 窗口额外操作；以前就有的 Codex hook 报错（如“plugin contents changed”）仍按 nxbridge status 里的清单处理。';
  assert.equal(partial.notice,'更新没有全部完成：新版运行文件和插件已经装好，但没能确认 nxbridge 后台服务已换成新版（原协调器拒绝了交接准备），仍由旧版照常工作，会话和消息不受影响'+suffix);
  assert.equal(next,'更新没有全部完成：新版运行文件和插件已经装好，但没能确认 nxbridge 后台服务已换成新版（交接结果未结算）；新版后台服务已经在运行，但这一步的结果没能完全确认，会话和消息记录都保留着'+suffix);
  assert.equal(unknown,'更新没有全部完成：新版运行文件和插件已经装好，但没能确认 nxbridge 后台服务已换成新版（等待新服务就绪超时）；后台服务现在是哪个版本、能不能连上暂时确认不了，会话和消息记录都保留着'+suffix);
  assert.deepEqual(partial.next,['后台服务换成新版的这一步没完成：等手头没有进行中的任务时，再运行一次 nxbridge update；还是不行就运行 nxbridge doctor 查看详情（这次的过程记录在 /h/run/broker-update.log）。']);
  assert.match(updateGuidance({claude:false,codex:false},false,undefined,false).notice,/^更新完成/);
});

test('协调器交接失败不会把安装留在“没装完”状态：恢复标记照常清除，下次更新照常进行',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const stateFile=path.join(f.home,'setup-state.json'),pending=()=>readJson<{pendingSetup?:unknown}>(stateFile).pendingSetup!==undefined;

  for(const [phase,code] of [['reserved','EPERM'],['reserved','EPIPE'],['wait_ready','ENOENT'],['prepare','ECONNREFUSED'],['prepare','EPIPE']] as const){
    writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'恢复标记检查 '+code,'utf8');
    let oldProbes=0;
    f.services.broker=async(method,_params,options)=>{
      assert.ok(phase!=='reserved'||!options?.reserved,'首次探测失败后不能启动协调器');
      if(method==='ping'&&options?.start===false){
        if(phase==='prepare'&&oldProbes++===0)return{pid:2147483647,runtime:{generation:'old',buildId:'0.1.1-2441d4ab28d8'},handoff:{protocol:CUSTODY_PROTOCOL}} as any;
        if(phase==='wait_ready')throw Object.assign(Error('隔离 broker 不存在'),{code:'ENOENT'});
      }
      throw Object.assign(Error('交接失败'),{code});
    };
    const result=await setup({home:f.home},f.services) as any;
    assert.equal(pending(),false,code);

    assert.equal(result.installed,true);assert.equal(result.brokerRestarted,false);

    const reason=code==='ECONNREFUSED'?'旧入口拒绝连接。可运行 nxbridge repair 查看目前的协调器证据。':'无法核验本次协调器交接。';
    assert.equal(result.brokerUpdateFailure.code,code);assert.equal(result.brokerUpdateFailure.message,reason);
    assert.equal(result.brokerUpdateFailure.phase,phase);assert.doesNotMatch(JSON.stringify(result.brokerUpdateFailure),/交接失败/);
    assert.ok(result.notice.startsWith('更新没有全部完成：新版运行文件和插件已经装好，但没能确认 nxbridge 后台服务已换成新版（'+
      reason.slice(0,-1)+'）；后台服务现在是哪个版本、能不能连上暂时确认不了'),result.notice);

    assert.ok(result.next.some((value:string)=>/再运行一次 nxbridge update.*broker-update\.log/.test(value)),result.next.join('\n'));assert.equal(result.notes.some((value:string)=>value.includes('broker 更新状态')),false);
  }
});

test('安装预检拒绝 Node、命名空间、市场和命令冲突，检查失败不写安装目录',async t=>{
  const f=fixture(t);
  await assert.rejects(setup({home:f.home},{...f.services,nodeVersion:'23.0.0'}),{code:'node_version'});assert.equal(existsSync(f.home),false);
  writeFileSync(path.join(f.codex,'config.toml'),'[mcp_servers.claude]\ncommand="用户命令"\n','utf8');
  await assert.rejects(setup({home:f.home},f.services),{code:'namespace_conflict'});assert.equal(existsSync(f.home),false);
  rmSync(path.join(f.codex,'config.toml'));
  f.registry.codex.market=true;f.marketSource(path.join(f.directory,'foreign'));
  await assert.rejects(setup({home:f.home},f.services),{code:'marketplace_conflict'});assert.equal(existsSync(f.home),false);
  f.registry.codex.market=false;
  const filename=path.join(f.bin,process.platform==='win32'?'nxbridge.cmd':'nxbridge');writeFileSync(filename,'用户自己的命令','utf8');
  await assert.rejects(setup({home:f.home},f.services),{code:'shim_conflict'});assert.equal(readFileSync(filename,'utf8'),'用户自己的命令');assert.equal(existsSync(f.home),false);
  rmSync(filename);const root=path.join(f.home,'marketplace');mkdirSync(root,{recursive:true});writeFileSync(path.join(root,'user.txt'),'用户目录','utf8');
  await assert.rejects(setup({home:f.home},f.services),{code:'marketplace_conflict'});assert.deepEqual(readdirSync(root),['user.txt']);
});

test('首次安装创建可撤销入口，重复 setup 同步缓存且保留两端禁用状态',async t=>{
  const f=fixture(t);writeFileSync(path.join(f.codex,'config.toml'),'[features]\ncode_mode=true\nother_feature=true\n','utf8');
  const broker=f.services.broker!;
  f.services.broker=async(method,params,options)=>{
    if(method==='ping'&&options?.start===false)throw Object.assign(Error('隔离协调器尚未运行'),{code:'ENOENT'});
    return broker(method,params,options);
  };
  const first:any=await setup({home:f.home},f.services);assert.equal(first.command,'nxbridge');assert.equal(first.installed,true);
  assert.equal(first.brokerRestarted,true);assert.equal(first.brokerUpdateFailure,undefined);assert.match(first.notice,/^更新完成/);
  const runtime=readJson<any>(path.join(f.home,'bin','runtime.json'));
  assert.ok(runtime.entry.startsWith(path.join(f.home,'runtime')+path.sep));assert.notEqual(runtime.entry,CLI_PATH);
  for(const host of ['claude','codex'] as const){f.registry[host].enabled=false;writeFileSync(path.join(f.cache(host),'skills','partner','SKILL.md'),'旧缓存','utf8');}
  f.calls.length=0;
  const next:any=await setup({home:f.home},f.services);
  assert.equal(f.calls.some(call=>['add','install','remove','uninstall'].includes(call.args[1]!)),false);
  assert.equal(f.registry.codex.enabled,false);assert.equal(f.registry.claude.enabled,false);
  assert.ok(next.updates.some((update:any)=>update.host==='codex'&&update.mode==='file-sync-fallback'));
  assert.notEqual(readFileSync(path.join(f.cache('codex'),'skills','partner','SKILL.md'),'utf8'),'旧缓存');
  const config:any=parse(readFileSync(path.join(f.codex,'config.toml'),'utf8'));assert.equal(config.features.other_feature,true);assert.equal(config.features.code_mode.enabled,true);
  const before=readFileSync(path.join(f.home,'setup-state.json'),'utf8');
  assert.equal((await setup({home:f.home,dryRun:true},f.services) as any).dryRun,true);assert.equal(readFileSync(path.join(f.home,'setup-state.json'),'utf8'),before);
});

test('只准备插件和预演均不会启动协调器',async t=>{
  const f=fixture(t);let calls=0;
  f.services.broker=async()=>{calls++;throw Error('不应调用协调器');};
  assert.equal((await setup({home:f.home,dryRun:true},f.services) as {dryRun:boolean}).dryRun,true);
  assert.equal((await setup({home:f.home,prepareOnly:true},f.services) as {prepared:boolean}).prepared,true);
  assert.equal(calls,0);
  assert.equal(existsSync(path.join(f.home,'run','broker-startup.db')),false);
});

for(const enabled of [true,false,undefined])test(`跨版本更新：Codex 启用状态 ${enabled} 决定官方登记更新或保留文件同步`,async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const original=f.cache('codex');f.registry.codex.version='0.1.0';renameSync(original,f.cache('codex'));
  f.registry.codex.enabled=enabled;const previous=f.cache('codex'),configuration=readFileSync(path.join(f.codex,'config.toml'),'utf8');f.calls.length=0;
  const result:any=await setup({home:f.home},f.services);
  const adds=f.calls.filter(call=>call.host==='codex'&&call.args[1]==='add');
  assert.equal(adds.length,enabled===true?1:0);assert.equal(f.registry.codex.enabled,enabled);
  assert.equal(f.registry.codex.version,enabled===true?VERSION:'0.1.0');
  assert.equal(readJson<any>(path.join(f.home,'marketplace','plugins','codex','.codex-plugin','plugin.json')).version,enabled===true?VERSION:'0.1.0');
  assert.equal(result.updates.find((update:any)=>update.host==='codex').mode,enabled===true?'official-update':'file-sync-fallback');
  if(enabled!==true)assert.ok(result.notes.some((note:string)=>note.includes('原生清单版本可能仍显示旧版')));
  for(const cache of installedCacheDirectories(f.codex,'codex'))assert.equal(readJson<any>(path.join(cache,'.codex-plugin','plugin.json')).version,VERSION);
  assert.equal(readJson<any>(path.join(f.cache('codex'),'.codex-plugin','plugin.json')).version,VERSION);

  if(enabled===true)assert.equal(existsSync(previous),false);
  else assert.equal(readJson<any>(path.join(previous,'.codex-plugin','plugin.json')).version,VERSION);
  assert.equal(readFileSync(path.join(f.codex,'config.toml'),'utf8'),configuration);
});

test('Windows 更新在旧协调器停止前预约，直到新协调器就绪才释放',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),owner=await processIdentity(process.pid),steps:string[]=[];
  mkdirSync(f.home);Store.openLegacyFixture(path.join(f.home,'nxbridge.db')).close();
  f.services.broker=(async(method,_params,options)=>{
    steps.push(method+(options?.start===false?':existing':':start'));
    if(steps.length<=3){
      assert.equal(await withBrokerStartup(f.home,[],async()=>true),undefined,'交接期间其他宿主不能绑定端点');
      assert.equal(await withBrokerStartup(f.home,[owner],async()=>true),true,'更新调用方仍可启动');
    }else assert.equal(await withBrokerStartup(f.home,[],async()=>true),true,'就绪检查前已释放交接预约');
    if(method==='status')return{questions:[]};
    if(options?.start!==false){assert.equal(options?.reserved,true);return{pid:process.pid,runtime:{generation:owner.startedAt,buildId:activeRuntime(f.home)?.buildId,windowsIndependent:true}};}
    return{pid:2147483647,runtime:{generation:'old',buildId:'0.1.1-2441d4ab28d8',windowsIndependent:true}};
  }) as SetupServices['broker'];
  f.services.shutdown=async(_home,request)=>{
    steps.push('shutdown:existing');assert.ok(request?.startupToken);
    assert.equal(await withBrokerStartup(f.home,[],async()=>true),undefined,'停止期间仍持有预约');
    return{state:'stopping'};
  };
  const result:any=await setup({home:f.home},f.services);
  assert.equal(result.brokerRestarted,true);
  assert.equal(result.brokerUpdateFailure,undefined);assert.match(result.notice,/^更新完成/);
  assert.deepEqual(steps,['ping:existing','shutdown:existing','ping:start','status:existing']);
  assert.deepEqual(result.handoff,{supported:false,used:false,transferred:0,held:0});
  assert.equal(await withBrokerStartup(f.home,[],async()=>true),true);
});

test('发布入口中断保留待核验的升级标记，旧协调器核验后在原预约中清除',async t=>{
  const f=fixture(t);
  mkdirSync(f.home);Store.openLegacyFixture(path.join(f.home,'nxbridge.db')).close();
  f.services.checkpoint=step=>{if(step==='obsolete-state')throw new Error('模拟发布入口后中断');};
  await assert.rejects(setup({home:f.home,repairLegacy:true},f.services),/模拟发布入口后中断/);
  const filename=path.join(f.home,'setup-state.json');
  const interrupted=readJson<any>(filename).brokerUpgradePending;
  assert.equal(interrupted.buildId,activeRuntime(f.home)?.buildId);
  assert.equal(interrupted.repairLegacy,true);
  f.services.checkpoint=undefined;
  const broker=f.services.broker!;
  let startups=0;
  f.services.broker=async(method,params,options)=>{
    if(options?.reserved){
      startups++;
      assert.equal(readJson<any>(filename).brokerUpgradePending,undefined);
    }
    return broker(method,params,options);
  };
  const result=await setup({home:f.home,repairLegacy:true},f.services) as {brokerRestarted:boolean};
  assert.equal(result.brokerRestarted,true);
  assert.equal(startups,1);
  assert.equal(readJson<any>(filename).brokerUpgradePending,undefined);
});

for(const existing of [true,false])test(existing?'Windows 更新预检拒绝时继续保留旧协调器，不进入停止或启动步骤':
  'Windows 首次装入时预检拒绝，释放预约且不留下待核验升级标记',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),steps:string[]=[];
  if(existing){
    await setup({home:f.home},f.services);
    Store.openLegacyFixture(path.join(f.home,'nxbridge.db')).close();
  }
  f.services.backgroundPreflight=async()=>{steps.push('probe');throw Object.assign(Error('普通 PowerShell 中运行 nxbridge bootstrap'),{code:'bootstrap_context_unavailable'});};
  f.services.broker=(async(method,_params,options)=>{
    assert.equal(options?.start,false);
    steps.push(method);
    if(method==='status')return{peers:[],endpoints:[]};
    assert.equal(method,'ping');
    if(!existing)throw Object.assign(Error('隔离协调器尚未启动'),{code:'ENOENT'});
    return{pid:process.pid,runtime:{generation:'old',buildId:'0.1.1-2441d4ab28d8',windowsIndependent:false}};
  }) as SetupServices['broker'];
  const result:any=await setup({home:f.home,repairLegacy:true},f.services);
  assert.equal(result.installed,true);assert.equal(result.brokerRestarted,false);
  assert.equal(result.brokerUpdateFailure.phase,'preflight');
  assert.deepEqual(steps,existing?['probe','ping']:['probe','ping','status']);
  assert.equal(await startupHeldElsewhere(f.home),false);
  const pending=readBrokerUpgradePending(f.home);
  if(existing)assert.equal(pending?.buildId,activeRuntime(f.home)?.buildId);
  else assert.equal(pending,undefined);
  assert.ok(result.notes.some((note:string)=>note.includes('普通 PowerShell')));
  if(!existing){

    steps.length=0;
    const retry=await setup({home:f.home,repairLegacy:true},f.services) as {brokerRestarted:boolean};
    assert.equal(retry.brokerRestarted,false);
    assert.deepEqual(steps,['probe','ping']);
    assert.equal(readBrokerUpgradePending(f.home),undefined);
    assert.equal(await startupHeldElsewhere(f.home),false);
  }
});

test('安装中途失败保留进度，重试修复缺失的宿主与缓存',async t=>{
  const f=fixture(t);f.fail('codex plugin add');
  await assert.rejects(setup({home:f.home},f.services),/隔离故障/);
  assert.equal(readJson<any>(path.join(f.home,'setup-state.json')).claudeInstalled,true);
  f.fail('');f.calls.length=0;await setup({home:f.home},f.services);
  assert.equal(f.calls.some(call=>call.host==='claude'&&call.args[1]==='install'),false);
  assert.equal(f.registry.codex.installed,true);
  f.registry.codex.installed=false;rmSync(f.cache('codex'),{recursive:true});await setup({home:f.home},f.services);
  assert.equal(installedCacheDirectories(f.codex,'codex').length,1);
});
