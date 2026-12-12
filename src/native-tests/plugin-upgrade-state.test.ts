import { overrideEnvironment } from '../tests/support/environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { parse, stringify } from 'smol-toml';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {atomicJson,readJson} from '../shared/files.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {loadConfig} from '../config/load.js';
import {runCli} from '../process/host-command.js';
import { configClient } from '../hosts/codex/stdio-codex.js';
import { selectHostLaunch } from '../hosts/host-launch.js';
import { fileHashes, verifyPublish } from '../install/runtime-install.js';
import { installedCacheDirectories, installedCacheStatus } from '../install/installation.js';
import { delay } from '../shared/time.js';
import { temporaryDirectory } from '../tests/support/temporary.js';
import { windowsIndependentAvailable } from '../tests/support/windows-job.js';
import { cacheSnapshot, publishEnvironment, seedHistoricalHostConfig } from './publish-fixture.js';

const execute=promisify(execFile),previousPublish=process.env.NXBRIDGE_TEST_PREVIOUS_PUBLISH;
const delivery=process.env.NXBRIDGE_TEST_CACHE_UPGRADE_PUBLISH??path.join(PACKAGE_ROOT,'publish');
const pluginId='nxbridge@nxbridge-local',manifestPath=path.join('.codex-plugin','plugin.json');
const autonomousNext=process.platform==='linux'&&process.getuid?.()===0?['Claude 原生禁止 root/sudo 使用无人审批模式。请以普通 Linux 用户运行 nxbridge；原草稿已保留。']:[];
async function assertNoReloadSteps(result:{next:string[];notice:string;brokerUpdateFailure?:{code?:string;phase?:string}},needsTrust:boolean){
  const {next,notice,brokerUpdateFailure}=result,diagnostic=JSON.stringify({next,notice,code:brokerUpdateFailure?.code});
  let index=0;
  if(brokerUpdateFailure){
    assert.equal(process.platform,'win32',diagnostic);
    assert.equal(brokerUpdateFailure.phase,'preflight',diagnostic);
    assert.equal(brokerUpdateFailure.code,'bootstrap_context_unavailable',diagnostic);

    assert.equal(await windowsIndependentAvailable(),false,diagnostic);
    assert.match(notice,/^更新没有全部完成/,diagnostic);
    assert.ok(next[index]?.length,diagnostic);
    assert.doesNotMatch(next[index++]!,/\/hooks/,diagnostic);
  }else{
    assert.match(notice,needsTrust?/还没有重新信任/:/不需要已打开的 Claude 和 Codex 窗口额外操作/,diagnostic);
  }
  if(needsTrust)assert.match(next[index++]!,brokerUpdateFailure?/^另外，.*重新信任.*\/hooks/:/^先做这一步：.*重新信任.*\/hooks/,diagnostic);
  assert.deepEqual(next.slice(index),autonomousNext,diagnostic);
}
test('实际旧版更新保留禁用状态与信任记录，两种更新路径均由原生宿主要求重新信任',{skip:!previousPublish,timeout:170000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),codexhome=path.join(root,'codex'),claudehome=path.join(root,'claude'),bin=path.join(root,'bin'),old=path.join(root,'old');
  for(const directory of [home,codexhome,claudehome,bin,old])mkdirSync(directory,{recursive:true});
  writeFileSync(path.join(claudehome,'settings.json'),JSON.stringify({skipDangerousModePermissionPrompt:true}),'utf8');
  const manifest=verifyPublish(previousPublish!),targetVersion=verifyPublish(delivery).version;
  assert.ok(['0.1.0','0.1.1'].includes(manifest.version));assert.notEqual(manifest.version,targetVersion);
  for(const relative of [...Object.keys(manifest.files),'publish.json']){const target=path.join(old,relative);mkdirSync(path.dirname(target),{recursive:true});cpSync(path.join(previousPublish!,relative),target);}
  const overrides={NXBRIDGE_HOME:home,CODEX_HOME:codexhome,CLAUDE_CONFIG_DIR:claudehome},restoreEnvironment=overrideEnvironment(overrides);
  t.after(async()=>{try{await temp.cleanup();}finally{restoreEnvironment();}});
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,codexHome:codexhome,claudeHome:claudehome,codexBinary:process.env.NXBRIDGE_TEST_CODEX_BINARY}),'utf8');
  const filename=path.join(codexhome,'config.toml');writeFileSync(filename,stringify({model_provider:'cache_test',check_for_update_on_startup:false,projects:{[root]:{trust_level:'trusted'}},features:{hooks:true,remote_plugin:false,apps:false,daemon_auto_start:false},model_providers:{cache_test:{name:'本地缓存验收',base_url:'http://127.0.0.1:1/v1',wire_api:'responses',requires_openai_auth:false}}}),'utf8');
  const env=publishEnvironment(home,bin),run=async(entry:string,args:string[])=>JSON.parse((await execute(process.execPath,[entry,...args],{env,windowsHide:true,timeout:75000,maxBuffer:8*1024*1024})).stdout);
  if(manifest.version==='0.1.1')seedHistoricalHostConfig(home);
  await run(path.join(old,'nxbridge.mjs'),['setup','--bin-dir',bin]);
  const codexLaunch=()=>{const launch=selectHostLaunch('codex',loadConfig(home),{home,cwd:root});return{...launch,env:{...launch.env,...overrides}};};
  const query=async<T>(action:(client:Awaited<ReturnType<typeof configClient>>)=>Promise<T>)=>{const client=await configClient(loadConfig(home),home,codexLaunch());try{return await action(client);}finally{await client.close();}};
  const nativeInventory=async()=>JSON.parse(await runCli('codex',['plugin','list','--json','--marketplace','nxbridge-local'],{home,launch:codexLaunch()})).installed.find((value:any)=>value.pluginId===pluginId);
  const hooks=()=>query(async client=>(await client.request('hooks/list',{cwds:[root]})).data.flatMap((value:any)=>value.hooks??[]).filter((value:any)=>value.pluginId==='nxbridge@nxbridge-local'));
  const edit=(keyPath:string,value:unknown)=>query(client=>client.request('config/batchWrite',{edits:[{keyPath,value,mergeStrategy:'replace'}],filePath:filename},{mutation:true}));
  const original=await hooks();assert.equal(original.length,9);

  await edit('hooks.state',Object.fromEntries(original.map((hook:any,index:number)=>[hook.key,{enabled:index!==0,trusted_hash:hook.currentHash}])));
  const trusted=await hooks();assert.ok(trusted.every((hook:any)=>hook.trustStatus==='trusted'));assert.equal(trusted.filter((hook:any)=>!hook.enabled).length,1);
  const before=(parse(readFileSync(filename,'utf8')) as any).hooks.state;
  await edit('plugins."nxbridge@nxbridge-local".enabled',false);
  const update=()=>run(path.join(delivery,'nxbridge.mjs'),['update','--from',delivery,'--bin-dir',bin]);
  const disabled=await update(),inventory=await nativeInventory();
  assert.equal(inventory.enabled,false);assert.equal(inventory.version,manifest.version);
  assert.equal(disabled.updates.find((value:any)=>value.host==='codex').mode,'file-sync-fallback');assert.ok(disabled.notes.some((value:string)=>value.includes('原生清单版本可能仍显示旧版')));
  assert.deepEqual((parse(readFileSync(filename,'utf8')) as any).hooks.state,before);
  const [active]=installedCacheDirectories(codexhome,'codex');assert.ok(active);
  assert.equal(path.basename(active),manifest.version);
  assert.deepEqual(readdirSync(path.dirname(active)),[manifest.version]);
  const marketplaceManifest=path.join(home,'marketplace','plugins','codex',manifestPath);
  assert.equal(readJson<{version:string}>(marketplaceManifest).version,manifest.version);
  assert.equal(readJson<{version:string}>(path.join(active,manifestPath)).version,targetVersion);
  const snapshot=cacheSnapshot(active);
  const assertRetained=async(operation:string)=>{
    assert.deepEqual(readdirSync(path.dirname(active)),[manifest.version],operation);
    assert.deepEqual(cacheSnapshot(active),snapshot,operation);
    const listed=await nativeInventory();assert.equal(listed.version,manifest.version,operation);assert.equal(listed.enabled,false,operation);
    const status=installedCacheStatus(home).find(value=>value.host==='codex');
    assert.equal(status?.cacheVersion,targetVersion,operation);assert.equal(status?.nativeVersionAtUpdate,manifest.version,operation);assert.equal(status?.nativeInventoryLag,true,operation);
  };
  await query(client=>client.request('thread/start',{cwd:root,ephemeral:true}));await assertRetained('新原生线程启动');
  await query(async client=>{await client.request('plugin/list',{cwds:[root]});await delay(500);});await assertRetained('原生默认插件列表');
  await query(client=>client.request('plugin/list',{cwds:[root],forceRefetch:true}));await assertRetained('原生强制刷新插件列表');

  const configBeforeRepair=readFileSync(filename),activeManifest=path.join(active,manifestPath);
  writeFileSync(activeManifest,readFileSync(activeManifest).subarray(0,9));
  for(const file of ['runtime.json','bridge.cjs'])unlinkSync(path.join(active,file));
  const partial=await nativeInventory();assert.equal(partial.installed,true);assert.equal(partial.version,manifest.version);assert.equal(partial.enabled,false);
  const repaired=await update();assert.equal(repaired.updates.find((value:any)=>value.host==='codex').mode,'file-sync-fallback');
  assert.deepEqual(readdirSync(path.dirname(active)),[manifest.version]);
  assert.deepEqual(fileHashes(active),snapshot.hashes,'恢复的插件文件应与中断前逐字节相同');
  assert.deepEqual(readFileSync(filename),configBeforeRepair,'修复不得改变原生启用状态、配置或信任记录');
  const repairedInventory=await nativeInventory();assert.equal(repairedInventory.enabled,false);assert.equal(repairedInventory.version,manifest.version);
  await edit('plugins."nxbridge@nxbridge-local".enabled',true);
  const synced=await hooks();assert.equal(synced.length,9);assert.ok(synced.every((hook:any)=>hook.trustStatus==='modified'));assert.equal(synced.filter((hook:any)=>!hook.enabled).length,1);
  const enabled=await update(),upgraded=await hooks();assert.equal(enabled.updates.find((value:any)=>value.host==='codex').mode,'official-update');
  const fresh=await nativeInventory();assert.equal(fresh.version,targetVersion);assert.equal(fresh.enabled,true);
  const deliveryManifest=readFileSync(path.join(delivery,'plugins','codex',manifestPath));
  assert.deepEqual(readFileSync(marketplaceManifest),deliveryManifest);
  assert.deepEqual(readFileSync(path.join(path.dirname(active),targetVersion,manifestPath)),deliveryManifest);
  assert.equal(upgraded.length,9);assert.ok(upgraded.every((hook:any)=>hook.trustStatus==='modified'));assert.equal(upgraded.filter((hook:any)=>!hook.enabled).length,1);
  const declarations=readJson<any>(path.join(delivery,'plugins','codex','hooks','hooks.json')).hooks;
  for(const hook of upgraded){
    assert.equal(hook.statusMessage,declarations[hook.eventName.replace(/^./,(value:string)=>value.toUpperCase())][0].hooks[0].statusMessage,'原生钩子名称应与发布定义一致');
    assert.match(hook.statusMessage,/^nxbridge: /);assert.doesNotMatch(hook.statusMessage,/\p{Script=Han}/u);
    assert.notEqual(hook.currentHash,original.find((value:any)=>value.key===hook.key)?.currentHash);
  }
  assert.deepEqual((parse(readFileSync(filename,'utf8')) as any).hooks.state,before);
  for(const result of [disabled,enabled])assert.ok(result.next.some((value:string)=>value.includes('/hooks')&&value.includes('重新信任')));
  const pending=await update();assert.deepEqual(pending.reloadRequired,{claude:false,codex:false});assert.equal(pending.hookTrustRequired,true);await assertNoReloadSteps(pending,true);
  assert.deepEqual((parse(readFileSync(filename,'utf8')) as any).hooks.state,before);
  await edit('hooks.state',Object.fromEntries(upgraded.map((hook:any,index:number)=>[hook.key,{enabled:index!==0,trusted_hash:hook.currentHash}])));
  const accepted=(parse(readFileSync(filename,'utf8')) as any).hooks.state,unchanged=await update();
  assert.deepEqual(unchanged.reloadRequired,{claude:false,codex:false});assert.equal(unchanged.hookTrustRequired,false);await assertNoReloadSteps(unchanged,false);assert.deepEqual((parse(readFileSync(filename,'utf8')) as any).hooks.state,accepted);
  await edit('plugins."nxbridge@nxbridge-local".enabled',false);
  const currentCache=path.join(path.dirname(active),targetVersion),currentFiles=fileHashes(currentCache),configBeforeMissing=readFileSync(filename);
  assert.deepEqual(readdirSync(path.dirname(currentCache)),[targetVersion]);

  renameSync(currentCache,path.join(root,'removed-active-cache'));
  assert.equal(await nativeInventory(),undefined);
  await update();
  const recoveredInventory=await nativeInventory();assert.equal(recoveredInventory.version,targetVersion);assert.equal(recoveredInventory.enabled,false);
  assert.deepEqual(fileHashes(currentCache),currentFiles);
  assert.deepEqual(readFileSync(filename),configBeforeMissing,'缓存目录整棵缺失时也必须保留原生禁用和信任记录');
  t.diagnostic(JSON.stringify({codex:disabled.versions.find((value:any)=>value.host==='codex')?.version,disabledPreserved:true,disabledInventoryVersion:inventory.version,cacheBytesAndMtimesPreserved:true,partialManifestAndMissingFilesRepaired:true,missingActiveDirectoryRecovered:true,enabledInventoryVersion:fresh.version,nativeManifestBytesEqual:true,trustRecordsPreserved:true,fileSyncTrust:'modified',officialUpgradeTrust:'modified',disabledHooks:1,realModelCalls:0}));
});

test('同版本只补钩子名称：原生显示九个名称，保留禁用和信任记录并准确要求重审',{timeout:170000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),codexhome=path.join(root,'codex'),claudehome=path.join(root,'claude'),bin=path.join(root,'bin'),old=path.join(root,'unnamed-source');
  for(const directory of [home,codexhome,claudehome,bin])mkdirSync(directory,{recursive:true});
  writeFileSync(path.join(claudehome,'settings.json'),JSON.stringify({skipDangerousModePermissionPrompt:true}),'utf8');
  const published=verifyPublish(delivery);
  cpSync(delivery,old,{recursive:true});
  const hookFile=path.join(old,'plugins','codex','hooks','hooks.json'),namedText=readFileSync(hookFile,'utf8');
  assert.equal([...namedText.matchAll(/,\s*"statusMessage":\s*"[^"]*"/g)].length,9);
  writeFileSync(hookFile,namedText.replace(/,\s*"statusMessage":\s*"[^"]*"/g,''),'utf8');
  const manifest=readJson<any>(path.join(old,'publish.json'));manifest.files=fileHashes(old,['publish.json']);
  manifest.buildId=manifest.version+'-'+createHash('sha256').update(JSON.stringify({files:manifest.files,dependencies:manifest.dependencies})).digest('hex').slice(0,12);
  atomicJson(path.join(old,'publish.json'),manifest);assert.equal(manifest.version,published.version);assert.notEqual(manifest.buildId,published.buildId);
  const overrides={NXBRIDGE_HOME:home,CODEX_HOME:codexhome,CLAUDE_CONFIG_DIR:claudehome},restoreEnvironment=overrideEnvironment(overrides);
  t.after(async()=>{try{await temp.cleanup();}finally{restoreEnvironment();}});
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,codexHome:codexhome,claudeHome:claudehome}),'utf8');
  const filename=path.join(codexhome,'config.toml');writeFileSync(filename,'[features]\nhooks=true\n','utf8');
  const env=publishEnvironment(home,bin),run=async(entry:string,args:string[])=>JSON.parse((await execute(process.execPath,[entry,...args],{env,windowsHide:true,timeout:75000,maxBuffer:8*1024*1024})).stdout);
  await run(path.join(old,'nxbridge.mjs'),['setup','--bin-dir',bin]);
  const query=async<T>(action:(client:Awaited<ReturnType<typeof configClient>>)=>Promise<T>)=>{const client=await configClient(loadConfig(home),home);try{return await action(client);}finally{client.close();}};
  const hooks=()=>query(async client=>(await client.request('hooks/list',{cwds:[root]})).data.flatMap((value:any)=>value.hooks??[]).filter((value:any)=>value.pluginId==='nxbridge@nxbridge-local'));
  const approve=(items:any[])=>query(client=>client.request('config/batchWrite',{edits:[{keyPath:'hooks.state',value:Object.fromEntries(items.map((hook:any,index:number)=>[hook.key,{enabled:index!==0,trusted_hash:hook.currentHash}])),mergeStrategy:'replace'}],filePath:filename},{mutation:true}));
  const original=await hooks();assert.equal(original.length,9);assert.ok(original.every((hook:any)=>hook.statusMessage==null));

  await approve(original);assert.ok((await hooks()).every((hook:any)=>hook.trustStatus==='trusted'));
  const before=(parse(readFileSync(filename,'utf8')) as any).hooks.state;
  const update=()=>run(path.join(delivery,'nxbridge.mjs'),['update','--from',delivery,'--bin-dir',bin]);
  const updated=await update(),named=await hooks(),declarations=readJson<any>(path.join(delivery,'plugins','codex','hooks','hooks.json')).hooks;
  assert.equal(updated.runtime.buildId,published.buildId);assert.equal(named.length,9);assert.equal(named.filter((hook:any)=>!hook.enabled).length,1);
  for(const hook of named){
    assert.equal(hook.statusMessage,declarations[hook.eventName.replace(/^./,(value:string)=>value.toUpperCase())][0].hooks[0].statusMessage,'原生钩子名称应与发布定义一致');
    assert.match(hook.statusMessage,/^nxbridge: /);assert.doesNotMatch(hook.statusMessage,/\p{Script=Han}/u);
    assert.equal(hook.trustStatus,'modified');assert.notEqual(hook.currentHash,original.find((value:any)=>value.key===hook.key)?.currentHash);
  }
  assert.deepEqual((parse(readFileSync(filename,'utf8')) as any).hooks.state,before);
  assert.equal(updated.hookTrustRequired,true);
  if(updated.brokerUpdateFailure)await assertNoReloadSteps(updated,true);
  else assert.ok(updated.next.some((value:string)=>value.includes('/hooks')&&value.includes('重新信任')),JSON.stringify({next:updated.next,notice:updated.notice}));
  const pending=await update();assert.deepEqual(pending.reloadRequired,{claude:false,codex:false});assert.equal(pending.hookTrustRequired,true);await assertNoReloadSteps(pending,true);
  assert.deepEqual((parse(readFileSync(filename,'utf8')) as any).hooks.state,before);
  await approve(named);const accepted=(parse(readFileSync(filename,'utf8')) as any).hooks.state,unchanged=await update();
  assert.equal(unchanged.hookTrustRequired,false);await assertNoReloadSteps(unchanged,false);assert.deepEqual((parse(readFileSync(filename,'utf8')) as any).hooks.state,accepted);
  t.diagnostic(JSON.stringify({sameVersion:true,names:9,nameOnlyTrust:'modified',disabledPreserved:true,trustRecordsPreserved:true,pendingNoopRequiresTrust:true,approvedNoopRequiresTrust:false,realModelCalls:0}));
});

test('原生 Codex 的无版本清单和显式 local 公布同一个活动缓存令牌',{timeout:45000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),codexHome=path.join(root,'codex'),claudeHome=path.join(root,'claude');
  const marketplace=path.join(home,'marketplace'),source=path.join(marketplace,'plugins','codex');
  for(const directory of [codexHome,claudeHome,path.join(source,'.codex-plugin'),path.join(marketplace,'.agents','plugins')])mkdirSync(directory,{recursive:true});
  const scope={NXBRIDGE_HOME:home,CODEX_HOME:codexHome,CLAUDE_CONFIG_DIR:claudeHome,OPENAI_API_KEY:''},restore=overrideEnvironment(scope);
  t.after(async()=>{try{await temp.cleanup();}finally{restore();}});
  const config={...DEFAULT_CONFIG,codexHome,claudeHome,codexBinary:process.env.NXBRIDGE_TEST_CODEX_BINARY};
  const launch=()=>{const selected=selectHostLaunch('codex',config,{home,cwd:root});return{...selected,env:{...selected.env,...scope}};};
  const invoke=(...args:string[])=>runCli('codex',args,{config,home,cwd:root,launch:launch()});
  writeFileSync(path.join(codexHome,'config.toml'),stringify({check_for_update_on_startup:false,features:{remote_plugin:false,apps:false,daemon_auto_start:false},projects:{[root]:{trust_level:'trusted'}}}),'utf8');
  writeFileSync(path.join(marketplace,'.agents','plugins','marketplace.json'),JSON.stringify({name:'nxbridge-local',plugins:[{name:'nxbridge',source:{source:'local',path:'./plugins/codex'},policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'}}]}),'utf8');
  const manifest=path.join(source,manifestPath),active=path.join(codexHome,'plugins','cache','nxbridge-local','nxbridge','local');
  writeFileSync(manifest,JSON.stringify({name:'nxbridge'}),'utf8');
  await invoke('plugin','marketplace','add',marketplace,'--json');
  await invoke('plugin','add',pluginId,'--json');
  const verify=async()=>{
    const inventory=JSON.parse(await invoke('plugin','list','--json','--marketplace','nxbridge-local')).installed.find((entry:any)=>entry.pluginId===pluginId);
    assert.equal(inventory?.version,'local');assert.equal(inventory?.enabled,true);
    assert.deepEqual(readdirSync(path.dirname(active)),['local']);
  };
  await verify();assert.equal(readJson<{version?:string}>(path.join(active,manifestPath)).version,undefined);
  const before=cacheSnapshot(active);
  writeFileSync(manifest,JSON.stringify({name:'nxbridge',version:'local'}),'utf8');
  const control=await configClient(config,home,launch());
  try{
    await control.request('plugin/list',{cwds:[root]});
    await control.request('plugin/list',{cwds:[root],forceRefetch:true});
  }finally{await control.close();}
  await verify();assert.deepEqual(cacheSnapshot(active),before,'只显式公布相同 local 令牌时不得重写原生活动缓存');
  await invoke('plugin','add',pluginId,'--json');
  await verify();assert.equal(readJson<{version?:string}>(path.join(active,manifestPath)).version,'local');
  t.diagnostic(JSON.stringify({codex:(await invoke('--version')).trim(),absentVersionToken:'local',literalVersionToken:'local',sameCachePath:true,noRewriteOnRead:true,realModelCalls:0}));
});
