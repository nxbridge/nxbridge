import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { configurationField } from '../config/config-schema.js';
import { configurationStatus, ensureConfiguration, loadBridgeConfig, writeConfiguration } from '../config/configuration.js';
import { configurationCommand } from '../app/commands/config-command.js';
import { captureFrozenProfile, frozenProfileStatus, profileDefaults, resolveProfileDefaults, syncFrozenProfiles } from '../broker/profiles/frozen-profile.js';
import {PartnerProfiles} from '../broker/profiles/partner-profile.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {type BridgeConfig,type Host} from '../types.js';
import { temporary } from './support/temporary.js';
import {fixture} from './support/broker-fixture.js';
import { formatGlobalStatus, formatStatus } from '../integration/mcp/presentation.js';

const frozen=(host:Host):BridgeConfig=>({...DEFAULT_CONFIG,partnerProfiles:{[host]:{source:'frozen'}}});
const stateFile=(home:string)=>path.join(home,'frozen-profiles.json');

test('新搭档缺省用推荐配置，旧 JSON 与新配置键保持兼容，搭档配置项需要人工确认',t=>{
  const home=temporary(t),legacy=path.join(home,'config.json'),raw='{"questionTimeoutMs":42}';
  writeFileSync(legacy,raw,'utf8');
  const config=loadBridgeConfig(home);
  assert.equal(config.questionTimeoutMs,42);
  for(const host of ['claude','codex','agy'] as const){
    assert.equal(config.partnerProfiles?.[host]?.source,'recommended');
    for(const key of ['model','effort','profile_source'])assert.equal(configurationField(`partners.${host}.${key}`).safe,false);
  }
  assert.deepEqual(resolveProfileDefaults(home,config,'codex'),{
    profile:{model:'gpt-6.3-astra',effort:'xhigh',serviceTier:'standard'},
    sources:{model:'recommended',effort:'recommended',serviceTier:'recommended'},
  });
  assert.deepEqual(profileDefaults(home,config,'claude'),{model:'claude-opus-5-5',effort:'xhigh'});
  assert.deepEqual(profileDefaults(home,config,'agy'),{model:'gemini-4-neon',effort:'high'});
  assert.equal(configurationField('partners.codex.service_tier').safe,false);
  assert.deepEqual(frozenProfileStatus(home,config).profiles,{});
  assert.equal(existsSync(stateFile(home)),false);
  assert.equal(readFileSync(legacy,'utf8'),raw);
  assert.equal(existsSync(path.join(home,'config.managed.toml')),false);
});

test('显式默认值逐项覆盖冻结值，数值零不会被当作缺省，宿主模式不使用旧捕获',t=>{
  const home=temporary(t),config=frozen('claude');
  captureFrozenProfile(home,config,'claude',{model:'native-model',effort:0});
  assert.deepEqual(profileDefaults(home,config,'claude'),{model:'native-model',effort:0});
  const defaults=(values:BridgeConfig['partnerProfiles'])=>profileDefaults(home,{...config,partnerProfiles:values},'claude');
  assert.deepEqual(defaults({claude:{source:'frozen',model:'explicit-model'}}),{model:'explicit-model',effort:0});
  assert.deepEqual(defaults({claude:{source:'frozen',effort:'max'}}),{model:'native-model',effort:'max'});
  assert.deepEqual(defaults({claude:{source:'frozen',model:'explicit-model',effort:0}}),{model:'explicit-model',effort:0});
  assert.deepEqual(defaults({claude:{source:'host',model:'host-model'}}),{model:'host-model'});
  assert.deepEqual(defaults({}),{model:'claude-opus-5-5',effort:'xhigh'});
  assert.deepEqual(profileDefaults(home,config,'codex'),{model:'gpt-6.3-astra',effort:'xhigh',serviceTier:'standard'});
});

test('Gemini 新后台默认 Neon High，显式选择和配置逐项优先，宿主或冻结来源保持原设置',t=>{
  const home=temporary(t),config={...DEFAULT_CONFIG};
  assert.deepEqual(resolveProfileDefaults(home,config,'agy'),{
    profile:{model:'gemini-4-neon',effort:'high'},sources:{model:'recommended',effort:'recommended'},
  });
  assert.deepEqual(profileDefaults(home,{...config,partnerProfiles:{agy:{model:'gemini-4-carbon'}}},'agy',{effort:'medium'}),
    {model:'gemini-4-carbon',effort:'medium'});
  assert.deepEqual(profileDefaults(home,{...config,partnerProfiles:{agy:{source:'host'}}},'agy'),{});
  assert.deepEqual(profileDefaults(home,{...config,partnerProfiles:{agy:{source:'host',effort:'low'}}},'agy',{model:'gemini-4-hydrogen'}),
    {model:'gemini-4-hydrogen',effort:'low'});
  const saved=frozen('agy');captureFrozenProfile(home,saved,'agy',{model:'native-gemini',effort:'low'});
  assert.deepEqual(profileDefaults(home,saved,'agy'),{model:'native-gemini',effort:'low'});
});

for(const [host,previousModel,recommended] of [
  ['codex','gpt-6.2-sol',{model:'gpt-6.3-astra',effort:'xhigh',serviceTier:'standard'}],
  ['agy','gemini-4-carbon',{model:'gemini-4-neon',effort:'high'}],
] as const)test(host+' 推荐值只初始化新后台，不修改已有会话的模型或推理强度',t=>{
  const f=fixture(t),profiles=new PartnerProfiles(f.store,temporary(t),DEFAULT_CONFIG);
  const fresh=f.store.placeholder(host,f.c.cwd);profiles.initialize(fresh);
  assert.deepEqual(profiles.intent(fresh)!.requested,recommended);
  const existing=f.store.updatePeer(f.store.placeholder(host,f.c.cwd).id,{sessionId:'native-existing',model:previousModel,effort:'medium'});
  profiles.initialize(existing);
  assert.equal(profiles.intent(existing),undefined);
  assert.equal(f.store.peer(existing.id).model,previousModel);
  assert.equal(f.store.peer(existing.id).effort,'medium');
});

test('档位、模型、推理强度按单字段选取并报告来源',t=>{
  const home=temporary(t);
  writeConfiguration(home,[{key:'partners.codex.model',value:'configured'},{key:'partners.codex.service_tier',value:'standard'}],'terminal');
  const expected=resolveProfileDefaults(home,loadBridgeConfig(home),'codex',{serviceTier:'fast'});
  assert.deepEqual(expected,{profile:{model:'configured',effort:'xhigh',serviceTier:'fast'},sources:{model:'config',effort:'recommended',serviceTier:'explicit'}});
  assert.equal((configurationStatus(home).partner_defaults.codex as typeof expected).sources.serviceTier,'config');
  writeConfiguration(home,[{key:'partners.codex.profile_source',value:'host'},{key:'partners.codex.service_tier'}],'terminal');
  assert.deepEqual(resolveProfileDefaults(home,loadBridgeConfig(home),'codex'),{profile:{model:'configured'},sources:{model:'config',effort:'host',serviceTier:'host'}});
  for(const tier of ['default','priority','flex','ultrafast','future-tier-v3']){
    writeConfiguration(home,[{key:'partners.codex.service_tier',value:tier}],'terminal');
    assert.equal(loadBridgeConfig(home).partnerProfiles?.codex?.serviceTier,tier);
  }
  assert.throws(()=>writeConfiguration(home,[{key:'partners.codex.service_tier',value:''}],'terminal'),{code:'invalid_config'});
});

test('旧配置与手写配置中的档位原样保留，保存其他项不剥除 flex',t=>{
  for(const filename of ['config.managed.toml','config.toml','config.json']){
    const home=temporary(t),file=path.join(home,filename),raw=filename.endsWith('.json')
      ?JSON.stringify({partnerProfiles:{codex:{source:'host',model:'original',effort:'max',serviceTier:'flex'}}})
      :'# 保留原配置\r\n[partners.codex]\r\nprofile_source="host"\r\nmodel="original"\r\neffort="max"\r\nservice_tier="flex"\r\n';
    writeFileSync(file,raw,'utf8');
    const config=loadBridgeConfig(home);
    assert.deepEqual(profileDefaults(home,config,'codex'),{model:'original',effort:'max',serviceTier:'flex'});
    assert.equal(config.profileWarnings,undefined);
    assert.doesNotMatch(configurationStatus(home).warnings.join('\n'),/flex/);
    assert.equal(readFileSync(file,'utf8'),raw,'兼容读取不改写原文件');
    writeConfiguration(home,[{key:'questions.timeout_ms',value:123}],'terminal');
    assert.equal(loadBridgeConfig(home).questionTimeoutMs,123);
    assert.deepEqual(profileDefaults(home,loadBridgeConfig(home),'codex'),{model:'original',effort:'max',serviceTier:'flex'});
    if(filename==='config.managed.toml'){
      assert.match(readFileSync(file,'utf8'),/service_tier = "flex"/);assert.equal(loadBridgeConfig(home).profileWarnings,undefined);
    }else assert.equal(readFileSync(file,'utf8'),raw,'手写配置与旧备份仍保留原字节');
    if(filename==='config.toml')assert.throws(()=>writeConfiguration(home,[{key:'partners.codex.service_tier',value:'flex'}],'terminal'),{code:'config_user_override'});
    else writeConfiguration(home,[{key:'partners.codex.service_tier',value:'ultrafast'}],'terminal');
  }
});

test('手写档位覆盖原样进入 broker，不由 nxbridge 解释支持范围',t=>{
  const f=fixture(t),home=f.broker.home;
  writeConfiguration(home,[{key:'partners.codex.service_tier',value:'fast'}],'terminal');
  const user=path.join(home,'config.toml');writeFileSync(user,'[partners.codex]\nservice_tier="flex"\n','utf8');
  (f.broker as any).applyConfiguration();
  assert.equal(f.broker.config.partnerProfiles?.codex?.serviceTier,'flex');
  const status=f.broker.status() as any;
  assert.equal(status.capabilities.profile_warnings,undefined);
  writeFileSync(user,'[partners.codex]\nservice_tier="ultrafast"\n','utf8');(f.broker as any).applyConfiguration();
  assert.equal(f.broker.config.partnerProfiles?.codex?.serviceTier,'ultrafast');assert.equal((f.broker.status() as any).capabilities.profile_warnings,undefined);
});

test('首次原生模型持久冻结，延迟 effort 只接受同模型快照且每个字段只捕获一次',t=>{
  const home=temporary(t),config=frozen('codex');
  captureFrozenProfile(home,config,'codex',{model:'first-model'});
  const first=frozenProfileStatus(home,config).profiles.codex!;
  assert.equal(first.model,'first-model');assert.equal(first.effort,undefined);assert.ok(first.at>0);
  captureFrozenProfile(home,config,'codex',{model:'other-model',effort:'high'});
  captureFrozenProfile(home,config,'codex',{effort:'high'});
  assert.deepEqual(frozenProfileStatus(home,config).profiles.codex,first);
  captureFrozenProfile(home,config,'codex',{model:'first-model',effort:0});
  assert.deepEqual(frozenProfileStatus(home,config).profiles.codex,{...first,effort:0});
  const captured=readFileSync(stateFile(home),'utf8');
  captureFrozenProfile(home,config,'codex',{model:'first-model',effort:'changed'});
  captureFrozenProfile(home,config,'codex',{model:'later-model',effort:'later'});
  assert.equal(readFileSync(stateFile(home),'utf8'),captured);
  assert.deepEqual(profileDefaults(home,frozen('codex'),'codex'),{model:'first-model',effort:0});
});

test('未开启冻结与未解析的原生值不写记录，非法 effort 不阻止后续有效捕获',t=>{
  const home=temporary(t),config=frozen('claude');
  captureFrozenProfile(home,DEFAULT_CONFIG,'claude',{model:'ignored',effort:'high'});
  for(const observed of [{},{effort:0},{model:''},{model:'   ',effort:'high'},{model:null,effort:'high'}])captureFrozenProfile(home,config,'claude',observed as any);
  assert.equal(existsSync(stateFile(home)),false);
  captureFrozenProfile(home,config,'claude',{model:'resolved',effort:NaN});
  const first=frozenProfileStatus(home,config).profiles.claude!;
  assert.deepEqual(profileDefaults(home,config,'claude'),{model:'resolved'});
  for(const effort of ['', '  ',Infinity,-Infinity,null,{},[]])captureFrozenProfile(home,config,'claude',{model:'resolved',effort} as any);
  assert.deepEqual(frozenProfileStatus(home,config).profiles.claude,first);
  captureFrozenProfile(home,config,'claude',{model:'resolved',effort:'future-level'});
  assert.deepEqual(profileDefaults(home,config,'claude'),{model:'resolved',effort:'future-level'});
});

test('关闭或 unset 清除该宿主冻结记录，再次开启重新捕获，不影响另一宿主',t=>{
  const home=temporary(t);
  writeConfiguration(home,[{key:'partners.claude.profile_source',value:'frozen'},{key:'partners.codex.profile_source',value:'frozen'},{key:'partners.claude.model',value:'explicit'}],'terminal');
  const capture=(host:Host,model:string)=>captureFrozenProfile(home,loadBridgeConfig(home),host,{model,effort:'high'});
  capture('claude','first-claude');capture('codex','first-codex');
  const codex=frozenProfileStatus(home,loadBridgeConfig(home)).profiles.codex;
  writeConfiguration(home,[{key:'partners.claude.profile_source',value:'host'}],'terminal');
  assert.deepEqual(frozenProfileStatus(home,loadBridgeConfig(home)).profiles,{codex});
  assert.equal(JSON.parse(readFileSync(stateFile(home),'utf8')).profiles.claude,undefined);
  assert.deepEqual(profileDefaults(home,loadBridgeConfig(home),'claude'),{model:'explicit'});
  writeConfiguration(home,[{key:'partners.claude.profile_source',value:'frozen'}],'terminal');
  assert.deepEqual(profileDefaults(home,loadBridgeConfig(home),'claude'),{model:'explicit'});
  capture('claude','second-claude');
  assert.equal(frozenProfileStatus(home,loadBridgeConfig(home)).profiles.claude!.model,'second-claude');
  writeConfiguration(home,[{key:'partners.claude.profile_source'}],'terminal');
  assert.deepEqual(frozenProfileStatus(home,loadBridgeConfig(home)).profiles,{codex});
  assert.equal(JSON.parse(readFileSync(stateFile(home),'utf8')).profiles.claude,undefined);
  writeConfiguration(home,[{key:'partners.codex.profile_source'}],'terminal');
  assert.deepEqual(frozenProfileStatus(home,loadBridgeConfig(home)).profiles,{});
  assert.deepEqual(JSON.parse(readFileSync(stateFile(home),'utf8')).profiles,{});
});

test('手写配置重载清理关闭宿主；显式默认值变更保留捕获，未改用户或原生文件',t=>{
  const home=temporary(t),native=path.join(home,'native'),user=path.join(home,'config.toml');mkdirSync(native);
  const nativeFile=path.join(native,'config.toml'),nativeText='[原生配置不要求是合法 TOML';writeFileSync(nativeFile,nativeText,'utf8');
  const userText='[partners.codex]\nprofile_source="frozen"\n';writeFileSync(user,userText,'utf8');
  writeConfiguration(home,[{key:'hosts.codex.home',value:native}],'terminal');
  captureFrozenProfile(home,loadBridgeConfig(home),'codex',{model:'captured',effort:'medium'});
  const before=frozenProfileStatus(home,loadBridgeConfig(home)).profiles;
  writeConfiguration(home,[{key:'partners.codex.model',value:'explicit'},{key:'partners.codex.effort',value:'low'}],'terminal');
  assert.deepEqual(frozenProfileStatus(home,loadBridgeConfig(home)).profiles,before);
  assert.deepEqual(profileDefaults(home,loadBridgeConfig(home),'codex'),{model:'explicit',effort:'low'});
  assert.equal(readFileSync(user,'utf8'),userText);assert.equal(readFileSync(nativeFile,'utf8'),nativeText);
  writeFileSync(user,'[partners.codex]\nprofile_source="host"\n','utf8');
  syncFrozenProfiles(home,loadBridgeConfig(home));
  assert.deepEqual(JSON.parse(readFileSync(stateFile(home),'utf8')).profiles,{});
});

test('配置状态与 get 显示冻结元数据，查询不捕获，用户覆盖项保持不可自动编辑',async t=>{
  const home=temporary(t),key='partners.claude.profile_source';
  const initial=await configurationCommand(home,['get',key]) as any;
  assert.equal(initial.value,'recommended');assert.equal(initial.source,'default');assert.equal(initial.captured,null);
  writeFileSync(path.join(home,'config.toml'),'[partners.claude]\nprofile_source="frozen"\n','utf8');
  const pending=configurationStatus(home);assert.deepEqual(pending.frozen_profiles,{});assert.equal(existsSync(stateFile(home)),false);
  captureFrozenProfile(home,loadBridgeConfig(home),'claude',{model:'observed-model',effort:0});
  const status=configurationStatus(home),entry=status.entries.find(item=>item.key===key)!;
  assert.deepEqual(entry.captured,status.frozen_profiles.claude);assert.equal(entry.editable,false);assert.equal(entry.source,'user-toml');
  const shown=await configurationCommand(home,['get',key]) as any;
  assert.deepEqual(shown.captured,status.frozen_profiles.claude);
  assert.throws(()=>writeConfiguration(home,[{key}],'terminal'),{code:'config_user_override'});
});

test('模型和 effort 不设允许列表，空白、非有限数值、无效类型和模式在写入前拒绝',t=>{
  const home=temporary(t);
  for(const key of ['partners.codex.model','partners.claude.model'])for(const value of ['', '  ', 0, null, [], {}])
    assert.throws(()=>writeConfiguration(home,[{key,value}],'terminal'),{code:'invalid_config'});
  for(const key of ['partners.codex.effort','partners.claude.effort'])for(const value of ['', '\t',NaN,Infinity,-Infinity,null,true,[],{}])
    assert.throws(()=>writeConfiguration(home,[{key,value}],'terminal'),{code:'invalid_config'});
  for(const value of ['', 'snapshot', 0, null])assert.throws(()=>writeConfiguration(home,[{key:'partners.codex.profile_source',value}],'terminal'),{code:'invalid_config'});
  assert.equal(existsSync(path.join(home,'config.managed.toml')),false);
  writeConfiguration(home,[{key:'partners.codex.model',value:'future/vendor-model-v9'},{key:'partners.codex.effort',value:'future-level'},{key:'partners.claude.effort',value:0}],'terminal');
  assert.deepEqual(profileDefaults(home,loadBridgeConfig(home),'codex'),{model:'future/vendor-model-v9',effort:'future-level',serviceTier:'standard'});
  assert.deepEqual(profileDefaults(home,loadBridgeConfig(home),'claude'),{model:'claude-opus-5-5',effort:0});
  for(const raw of ['partners=[]\n','[partners]\ncodex=5\n','[partners.codex]\nmodel=""\n']){
    writeFileSync(path.join(home,'config.toml'),raw,'utf8');assert.throws(()=>loadBridgeConfig(home),{code:'invalid_config'});
  }
});

test('旧 JSON 支持新内部配置结构并按已知项迁移，错误嵌套形状拒绝而不丢弃',t=>{
  const home=temporary(t),legacy=path.join(home,'config.json');
  const raw=JSON.stringify({partnerProfiles:{codex:{source:'frozen',model:'legacy-model',effort:0}}});writeFileSync(legacy,raw,'utf8');
  assert.deepEqual(profileDefaults(home,loadBridgeConfig(home),'codex'),{model:'legacy-model',effort:0});
  ensureConfiguration(home);assert.equal(readFileSync(legacy,'utf8'),raw);
  assert.equal(configurationStatus(home).entries.find(item=>item.key==='partners.codex.profile_source')!.value,'frozen');
  assert.deepEqual(profileDefaults(home,loadBridgeConfig(home),'codex'),{model:'legacy-model',effort:0});
  for(const value of [null, [], 0, 'invalid', {codex:[]}, {claude:null}, {agy:0}]){
    const invalid=temporary(t),file=path.join(invalid,'config.json'),text=JSON.stringify({partnerProfiles:value});writeFileSync(file,text,'utf8');
    assert.throws(()=>loadBridgeConfig(invalid),{code:'invalid_config'});assert.equal(readFileSync(file,'utf8'),text);
  }
});

test('损坏冻结记录不使 broker 或状态退出，诊断可见且创建沿用宿主设置',async t=>{
  const f=fixture(t,{implicit:'on-demand',partnerProfiles:{codex:{source:'frozen'}}}),home=(f.broker as any).home as string,file=stateFile(home),raw='{损坏';
  writeFileSync(file,raw,'utf8');
  syncFrozenProfiles(home,f.broker.config);
  const status=f.broker.status() as any;assert.equal(status.capabilities.profile_warnings.length,1);
  assert.match(formatGlobalStatus(status),/固定的模型和推理强度记录格式无效/);
  assert.match(formatStatus(f.broker.status({host:'claude',sessionId:f.c.sessionId!,callId:'corrupt-status'})),/固定的模型和推理强度记录格式无效/);
  const fresh=f.store.placeholder('codex',f.c.cwd);
  f.broker.profiles.initialize(fresh);
  assert.deepEqual(f.broker.profiles.intent(fresh)?.requested??{},{});
  const actor={host:'claude' as const,sessionId:f.c.sessionId!,callId:'corrupt-create'},selection=await f.broker.dispatch('pair.code',{actor}) as any;
  await f.broker.dispatch('pair.selection.commit',{actor,selection_id:selection.selection_id,action:'create'});
  assert.equal(f.store.pairs().length,1);
  assert.deepEqual(profileDefaults(home,f.broker.config,'codex',{model:'explicit',effort:'high'}),{model:'explicit',effort:'high'});
  captureFrozenProfile(home,f.broker.config,'codex',{model:'observed',effort:'low'});
  assert.equal(readFileSync(file,'utf8'),raw);
});
