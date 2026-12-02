import { overrideEnvironment } from '../tests/support/environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { stringify } from 'smol-toml';
import { temporary, temporaryDirectory } from '../tests/support/temporary.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { configClient } from '../hosts/codex/stdio-codex.js';
import { CodexHookTrust, readCodexHookTrust } from '../hosts/codex/codex-hook-trust.js';
import { PACKAGE_ROOT } from '../shared/package-location.js';
import { setupPublish, uninstallPublish } from './publish-fixture.js';

test('原生磁盘 hooks 信任核验区分人工批准前后，诊断全过程不修改配置',{timeout:170000},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),codexHome=path.join(temp.directory,'codex'),claudeHome=path.join(temp.directory,'claude');
  for(const dir of [home,codexHome,claudeHome])mkdirSync(dir,{recursive:true});
  const config={...DEFAULT_CONFIG,codexHome,claudeHome,...(process.env.NXBRIDGE_TEST_CODEX_BINARY?{codexBinary:process.env.NXBRIDGE_TEST_CODEX_BINARY}:{})};
  writeFileSync(path.join(home,'config.json'),JSON.stringify(config),'utf8');
  const overrides={NXBRIDGE_HOME:home,CODEX_HOME:codexHome,CLAUDE_CONFIG_DIR:claudeHome},restoreEnvironment=overrideEnvironment(overrides);
  t.after(async()=>{try{await uninstallPublish();}finally{restoreEnvironment();await temp.cleanup();}});
  await setupPublish();const file=path.join(codexHome,'config.toml');
  const check=async(expected:'required'|'trusted')=>{const before=readFileSync(file);assert.equal(await readCodexHookTrust(config,home,codexHome,temp.directory),expected);assert.deepEqual(readFileSync(file),before,'诊断不得修改人工信任记录或其他配置');};
  await check('required');
  const client=await configClient(config,home);let hooks:any[];
  try{
    hooks=(await client.request('hooks/list',{cwds:[temp.directory]})).data.flatMap((row:any)=>row.hooks??[]).filter((hook:any)=>hook.pluginId==='nxbridge@nxbridge-local');assert.equal(hooks.length,9);
                                              
    await client.request('config/batchWrite',{edits:[{keyPath:'hooks.state',value:Object.fromEntries(hooks.map(hook=>[hook.key,{enabled:true,trusted_hash:hook.currentHash}])),mergeStrategy:'replace'}],filePath:file},{mutation:true});
  }finally{await client.close();}
  await check('trusted');
  const changed=await configClient(config,home);
  try{await changed.request('config/batchWrite',{edits:[{keyPath:'hooks.state',value:{[hooks![0]!.key]:{enabled:true,trusted_hash:'sha256:obsolete'}},mergeStrategy:'replace'}],filePath:file},{mutation:true});}finally{await changed.close();}
  await check('required');t.diagnostic(JSON.stringify({nativeHooks:hooks!.length,untrusted:true,trusted:true,mismatched:true,readOnlyChecks:3,realModelCalls:0}));
});

test('原生 hooks 信任检查保留项目链接的上级配置',{timeout:60000},async t=>{
  const root=realpathSync.native(temporary(t)),home=path.join(root,'bridge'),codexHome=path.join(root,'codex');
  const actualRepo=path.join(root,'actual-repo'),linkedRepo=path.join(root,'linked-repo');
  const project=path.join(actualRepo,'project'),link=path.join(linkedRepo,'project');
  for(const directory of [home,codexHome,project,linkedRepo])mkdirSync(directory,{recursive:true});
  symlinkSync(project,link,process.platform==='win32'?'junction':'dir');
  for(const repository of [actualRepo,linkedRepo]){
    execFileSync('git',['init','-q',repository],{windowsHide:true,stdio:'pipe',timeout:5000});
    const layer=path.join(repository,'.codex');mkdirSync(layer);
    writeFileSync(path.join(layer,'config.toml'),stringify({features:{hooks:repository===actualRepo}}),'utf8');
  }
  const plugin=path.join(codexHome,'plugins','cache','nxbridge-local','nxbridge','local');
  mkdirSync(path.dirname(plugin),{recursive:true});cpSync(path.join(PACKAGE_ROOT,'plugins','codex'),plugin,{recursive:true});
  const file=path.join(codexHome,'config.toml'),content=stringify({
    model_provider:'isolated_hooks',check_for_update_on_startup:false,
    model_providers:{isolated_hooks:{name:'隔离 hooks 测试',base_url:'http://127.0.0.1:1/v1',wire_api:'responses',requires_openai_auth:false}},
    features:{hooks:true,plugins:true,remote_plugin:false,apps:false,daemon_auto_start:false},
    plugins:{'nxbridge@nxbridge-local':{enabled:true}},
    projects:Object.fromEntries([root,actualRepo,linkedRepo,project,link].map(directory=>[directory,{trust_level:'trusted'}])),
  });
  writeFileSync(file,content,'utf8');
  const config={...DEFAULT_CONFIG,codexHome,...(process.env.NXBRIDGE_TEST_CODEX_BINARY?{codexBinary:process.env.NXBRIDGE_TEST_CODEX_BINARY}:{})};
                                        
  const physicalTrust=await readCodexHookTrust(config,home,codexHome,project),logicalTrust=await readCodexHookTrust(config,home,codexHome,link);
  const results=new Map<string,string>();
  const trust=new CodexHookTrust(async(configHome,cwd)=>{
    const result=await readCodexHookTrust(config,home,configHome,cwd);results.set(cwd,result);return result;
  });
  assert.equal(await trust.check(codexHome,project),physicalTrust);
  assert.equal(await trust.check(codexHome,link),logicalTrust);
  assert.equal(results.get(link),logicalTrust);
  assert.equal(trust.current(codexHome,project),physicalTrust);
  assert.equal(readFileSync(file,'utf8'),content);
});
