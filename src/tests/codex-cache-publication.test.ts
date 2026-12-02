import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { preparePlugins, setup } from '../install/setup.js';
import { recoverSetup } from '../install/setup-journal.js';
import { atomicJson, readJson } from '../shared/files.js';
import { fileHashes } from '../install/runtime-install.js';
import { VERSION } from '../version.js';
import { fixture } from './setup-fixture.js';

const advertised=(home:string)=>path.join(home,'marketplace','plugins','codex','.codex-plugin','plugin.json');
const payload=(home:string)=>path.join(home,'marketplace','.nxbridge-payload','codex');

for(const kind of ['missing','empty','missing-manifest','truncated-manifest','missing-runtime'])test(`原生已登记的 ${kind} 缓存原地修复，保留禁用状态与用户配置`,async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const cache=f.cache('codex'),birth=statSync(cache).birthtimeMs,config=readFileSync(path.join(f.codex,'config.toml'),'utf8');
  f.registry.codex.enabled=false;f.calls.length=0;
  if(kind==='missing')rmSync(cache,{recursive:true});
  else if(kind==='empty'){rmSync(cache,{recursive:true});mkdirSync(cache);rmSync(path.join(f.home,'install-manifest.json'));}
  else if(kind==='missing-manifest')rmSync(path.join(cache,'.codex-plugin','plugin.json'));
  else if(kind==='missing-runtime')rmSync(path.join(cache,'runtime.json'));
  else {writeFileSync(path.join(cache,'.codex-plugin','plugin.json'),'{"name":','utf8');rmSync(path.join(cache,'runtime.json'));rmSync(path.join(cache,'bridge.cjs'));}
  const damagedBirth=kind==='missing'?undefined:statSync(cache).birthtimeMs;
  const result=await setup({home:f.home},f.services) as any;
  if(damagedBirth!==undefined){assert.equal(statSync(cache).birthtimeMs,damagedBirth);if(kind!=='empty')assert.equal(damagedBirth,birth);}
  assert.deepEqual(fileHashes(cache),fileHashes(payload(f.home)));
  assert.equal(f.registry.codex.enabled,false);assert.equal(f.calls.some(call=>call.host==='codex'&&call.args[1]==='add'),false);
  assert.equal(readFileSync(path.join(f.codex,'config.toml'),'utf8'),config);
  assert.equal(result.reloadRequired.codex,true);assert.ok(result.notes.some((note:string)=>note.includes('已补齐并修复')));
});


test('较高的半复制目录遮住完整旧目录时，只补齐已知载荷子集且保留活宿主旧路径',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const partial=f.cache('codex');f.registry.codex.version='0.1.0';renameSync(partial,f.cache('codex'));
  const previous=f.cache('codex'),before=fileHashes(previous);f.registry.codex.version=VERSION;f.registry.codex.enabled=false;
  mkdirSync(partial);cpSync(path.join(previous,'hooks'),path.join(partial,'hooks'),{recursive:true});
  const receiptFile=path.join(f.home,'install-manifest.json'),receipt=readJson<any>(receiptFile);receipt.roots=receipt.roots.filter((root:any)=>root.directory!==partial);atomicJson(receiptFile,receipt);
  f.services.nativeProcesses=async()=>[{pid:123,startedAt:'仍持有旧路径的原生进程'}];
  await setup({home:f.home},f.services);
  assert.deepEqual(fileHashes(previous),before);assert.deepEqual(fileHashes(partial),fileHashes(payload(f.home)));
  assert.equal(f.registry.codex.enabled,false);
});

for(const kind of ['extra','foreign'])test(`不完整缓存含 ${kind} 内容时保留全部字节，并给出可执行的恢复步骤`,async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);const cache=f.cache('codex');
  rmSync(path.join(cache,'runtime.json'));
  if(kind==='extra')writeFileSync(path.join(cache,'user.txt'),'必须保留的用户文件','utf8');
  if(kind==='foreign')atomicJson(path.join(cache,'runtime.json'),{home:path.join(f.directory,'另一套安装')});
  const before=fileHashes(cache);
  await assert.rejects(setup({home:f.home},f.services),error=>(error as any).code==='cache_conflict'&&(error as Error).message.includes('plugin add nxbridge@nxbridge-local --json')&&(error as Error).message.includes('缓存目录之外'));
  assert.deepEqual(fileHashes(cache),before);
});

for(const phase of ['plan','other-host','backup'])test(`用户在 ${phase} 阶段禁用插件后，不再调用会重新启用它的官方 add`,async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const original=f.cache('codex');f.registry.codex.version='0.1.0';renameSync(original,f.cache('codex'));
  const run=f.services.run!;let probes=0;f.calls.length=0;
  f.services.checkpoint=step=>{if(phase==='plan'&&step==='plan')f.registry.codex.enabled=false;};
  f.services.run=async(host,args)=>{if(phase==='other-host'&&host==='claude'&&args[1]==='update')f.registry.codex.enabled=false;return run(host,args);};
  f.services.nativeProcesses=async()=>{if(phase==='backup'&&++probes===2)f.registry.codex.enabled=false;return[];};
  await setup({home:f.home},f.services);
  assert.equal(f.registry.codex.enabled,false);assert.equal(f.registry.codex.version,'0.1.0');
  assert.equal(f.calls.some(call=>call.host==='codex'&&call.args[1]==='add'),false);
  assert.equal(readJson<any>(advertised(f.home)).version,'0.1.0');
});

test('同版本安装与重复更新的原生源、持久载荷和缓存逐字节一致',async t=>{
  const f=fixture(t);
  for(let round=0;round<2;round++){
    await setup({home:f.home},f.services);
    assert.deepEqual(fileHashes(path.join(f.home,'marketplace','plugins','codex')),fileHashes(payload(f.home)));
    assert.deepEqual(fileHashes(payload(f.home)),fileHashes(f.cache('codex')));
  }
});

test('缓存目录完全丢失而原生清单不再报告时，沿本安装记录修复并保留禁用配置',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const cache=f.cache('codex'),run=f.services.run!,configFile=path.join(f.codex,'config.toml');
  writeFileSync(configFile,readFileSync(configFile,'utf8')+'\n[plugins."nxbridge@nxbridge-local"]\nenabled=false\n','utf8');
  f.registry.codex.enabled=false;rmSync(cache,{recursive:true});f.calls.length=0;
  const config=readFileSync(configFile,'utf8');
  f.services.run=async(host,args)=>host==='codex'&&args[1]==='list'&&!existsSync(cache)?'[]':run(host,args);
  await setup({home:f.home},f.services);
  assert.deepEqual(fileHashes(cache),fileHashes(payload(f.home)));
  assert.equal(readFileSync(configFile,'utf8'),config);assert.equal(f.registry.codex.enabled,false);
  assert.equal(f.calls.some(call=>call.host==='codex'&&call.args[1]==='add'),false);
});

test('卸载后残留禁用配置和旧缓存观测时，新的安装仍正式登记目标版本',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  rmSync(f.cache('codex'),{recursive:true});f.registry.codex.installed=false;f.registry.codex.enabled=false;
  const stateFile=path.join(f.home,'setup-state.json'),state=readJson<any>(stateFile);
  state.codexInstalled=false;state.cacheInventory=state.cacheInventory.map((value:any)=>value.host==='codex'?{...value,directory:path.join(f.codex,'plugins','cache','nxbridge-local','nxbridge','0.1.0'),nativeVersion:'0.1.0'}:value);atomicJson(stateFile,state);
  atomicJson(advertised(f.home),{...readJson<any>(advertised(f.home)),version:'0.1.0'});
  const configFile=path.join(f.codex,'config.toml');writeFileSync(configFile,readFileSync(configFile,'utf8')+'\n[plugins."nxbridge@nxbridge-local"]\nenabled=false\n','utf8');f.calls.length=0;
  await setup({home:f.home},f.services);
  assert.equal(f.registry.codex.version,VERSION);assert.equal(f.registry.codex.enabled,true);
  assert.equal(f.calls.filter(call=>call.host==='codex'&&call.args[1]==='add').length,1);
  assert.equal(readJson<any>(advertised(f.home)).version,VERSION);
});

test('用户在备份期间移除插件后，不重新安装或启用它',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const original=f.cache('codex');f.registry.codex.version='0.1.0';renameSync(original,f.cache('codex'));
  const run=f.services.run!;let probes=0;f.calls.length=0;
  f.services.nativeProcesses=async()=>{if(++probes===2)f.registry.codex.installed=false;return[];};
  f.services.run=async(host,args)=>run(host,args);
  await assert.rejects(setup({home:f.home},f.services),{code:'plugin_registration_missing'});
  assert.equal(f.registry.codex.installed,false);assert.equal(f.calls.some(call=>call.host==='codex'&&call.args[1]==='add'),false);
});

for(const phase of ['plan','prepared'])test(`原生缓存在 ${phase} 后被其他刷新切换时，发布令牌重新观察并保持一致`,async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const original=f.cache('codex');f.registry.codex.version='0.1.0';renameSync(original,f.cache('codex'));
  const previous=f.cache('codex'),run=f.services.run!;let changed=false;
  f.services.nativeProcesses=async()=>[{pid:123,startedAt:'刷新后启动的原生进程'}];
  const refresh=()=>{const from=f.cache('codex');f.registry.codex.version=VERSION;renameSync(from,f.cache('codex'));changed=true;};
  f.services.checkpoint=step=>{
    if(phase==='plan'&&step==='plan')refresh();
    if(step==='cache:codex:intent')assert.equal(readJson<any>(advertised(f.home)).version,VERSION);
  };
  f.services.run=async(host,args)=>{
    if(host==='claude'&&args[1]==='update'){
      if(phase==='prepared')refresh();
      else assert.equal(readJson<any>(advertised(f.home)).version,VERSION,'运行时暂存之后必须重新观察，不能先发布过时令牌');
    }
    return run(host,args);
  };
  await setup({home:f.home},f.services);
  assert.ok(changed);assert.equal(existsSync(previous),false);
  assert.equal(readJson<any>(advertised(f.home)).version,VERSION);
  assert.deepEqual(fileHashes(path.join(f.home,'marketplace','plugins','codex')),fileHashes(f.cache('codex')));
});

test('官方 add 成功返回但仍使用旧目录时，也按实际活动目录发布令牌',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const original=f.cache('codex');f.registry.codex.version='0.1.0';renameSync(original,f.cache('codex'));
  const run=f.services.run!;f.services.run=async(host,args)=>host==='codex'&&args[1]==='add'?'{}':run(host,args);
  const result=await setup({home:f.home},f.services) as any;
  assert.equal(result.installed,true);assert.equal(f.registry.codex.version,'0.1.0');
  assert.equal(readJson<any>(advertised(f.home)).version,'0.1.0');
  assert.equal(readJson<any>(path.join(f.cache('codex'),'.codex-plugin','plugin.json')).version,VERSION);
});

for(const token of ['local','0.1.0-rc.1'])test(`原生缓存令牌 ${token} 在其他宿主更新和 prepare-only 时保持，载荷使用真实版本`,async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const old=f.cache('codex');f.registry.codex.version=token;renameSync(old,f.cache('codex'));
  f.services.nativeProcesses=async()=>[{pid:123,startedAt:'隔离的原生持有者'}];
  const run=f.services.run!;
  f.services.run=async(host,args)=>{
    if(host==='claude'&&args[1]==='update')assert.equal(readJson<any>(advertised(f.home)).version,token,'在其他宿主操作前就要固定原生可见版本');
    return run(host,args);
  };
  await setup({home:f.home},f.services);
  assert.equal(readJson<any>(advertised(f.home)).version,token);
  assert.equal(readJson<any>(path.join(f.cache('codex'),'.codex-plugin','plugin.json')).version,VERSION);
  assert.deepEqual(fileHashes(payload(f.home)),fileHashes(f.cache('codex')));
  const stable=readJson<any>(path.join(payload(f.home),'.mcp.json'));
  assert.equal(stable.mcpServers.claude.args[0],path.join(f.home,'marketplace','plugins','codex','bridge.cjs'));
                                              
  rmSync(f.cache('codex'),{recursive:true});const calls=f.calls.length;
  await setup({home:f.home,prepareOnly:true},f.services);
  assert.equal(f.calls.length,calls);assert.equal(readJson<any>(advertised(f.home)).version,token);
  atomicJson(advertised(f.home),{name:'nxbridge',version:17});const before=fileHashes(path.join(f.home,'marketplace'));
  await assert.rejects(preparePlugins(f.home),{code:'installed_cache_missing'});
  assert.deepEqual(fileHashes(path.join(f.home,'marketplace')),before);
});

test('prepare-only 保留原生无版本清单对应的 local 令牌，不把它升级为交付包版本',async t=>{
  const f=fixture(t);await preparePlugins(f.home);
  const manifest=readJson<any>(advertised(f.home));delete manifest.version;atomicJson(advertised(f.home),manifest);
  await preparePlugins(f.home);
  assert.equal(readJson<any>(advertised(f.home)).version,'local');
  assert.equal(readJson<any>(path.join(payload(f.home),'.codex-plugin','plugin.json')).version,VERSION);
});

for(const activated of [false,true])test(`官方 add 在登记${activated?'后':'前'}报错：先恢复旧缓存，再按原生实际版本重置发布令牌`,async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const old=f.cache('codex');f.registry.codex.version='0.1.0';renameSync(old,f.cache('codex'));
  const previous=f.cache('codex'),run=f.services.run!;
  f.services.run=async(host,args)=>{
    if(host==='codex'&&args[1]==='add'){
      rmSync(previous,{recursive:true});
      if(activated)await run(host,args);
      throw Error('隔离的官方登记故障');
    }
    return run(host,args);
  };
  await assert.rejects(setup({home:f.home},f.services),/隔离的官方登记故障/);
  assert.ok(existsSync(previous));assert.equal(existsSync(path.join(f.home,'cache-retention-pending.json')),false);
  assert.equal(readJson<any>(advertised(f.home)).version,activated?VERSION:'0.1.0');
  f.services.run=run;assert.equal((await setup({home:f.home},f.services) as any).installed,true);
});

test('原生清单指向别的配置目录或无法核验的缓存时，在源发布前失败',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);const run=f.services.run!;
  const before=fileHashes(path.join(f.home,'marketplace')),state=readFileSync(path.join(f.home,'setup-state.json'),'utf8');
  for(const installPath of [path.join(f.directory,'其他配置','plugins','cache','nxbridge-local','nxbridge',VERSION),path.join(f.codex,'plugins','cache','nxbridge-local','nxbridge','未登记目录')]){
    f.services.run=async(host,args)=>{const raw=await run(host,args);return host==='codex'&&args[1]==='list'?JSON.stringify(JSON.parse(raw).map((row:any)=>({...row,installPath}))):raw;};
    await assert.rejects(setup({home:f.home},f.services),{code:'installed_cache_missing'});
    assert.deepEqual(fileHashes(path.join(f.home,'marketplace')),before);assert.equal(readFileSync(path.join(f.home,'setup-state.json'),'utf8'),state);
  }
});

test('固定旧版本时缓存提交中断，恢复仍从持久的新版本载荷提交且不推进可见源',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const old=f.cache('codex');f.registry.codex.version='0.1.0';renameSync(old,f.cache('codex'));
  f.services.nativeProcesses=async()=>[{pid:123,startedAt:'隔离的原生持有者'}];
  await assert.rejects(setup({home:f.home},{...f.services,checkpoint:step=>{if(step==='cache:codex:write:bridge.cjs')throw Error('隔离缓存提交中断');}}),/隔离缓存提交中断/);
  const intent=readJson<any>(path.join(f.home,'setup-pending.json'));
  assert.equal(intent.source,payload(f.home));assert.equal(readJson<any>(advertised(f.home)).version,'0.1.0');
  await recoverSetup(f.home);
  assert.equal(existsSync(path.join(f.home,'setup-pending.json')),false);
  assert.deepEqual(fileHashes(f.cache('codex')),fileHashes(payload(f.home)));
  assert.equal(readJson<any>(advertised(f.home)).version,'0.1.0');
  const result=await setup({home:f.home},f.services) as any;assert.equal(result.installed,true);
});
