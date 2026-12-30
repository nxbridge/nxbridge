import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdirSync,readFileSync,realpathSync,renameSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {claudeBackground,probeClaudeBackground,saveClaudeBackground} from '../hosts/claude/claude-capability.js';
import {claudeChildLogin} from '../hosts/claude/claude-child.js';
import {claudeLaunchAffinity,claudeLaunchExecutable,claudeRestoreAffinity,requireClaudeLogin} from '../hosts/claude/launch-affinity.js';
import {claudeRegistration} from '../hosts/claude/identity.js';
import {generationFormat} from '../process/process.js';
import {selectHostLaunch} from '../hosts/host-launch.js';
import {claudeNpmEntry,claudeProcessEntry} from '../process/claude-entry.js';
import {atomicJson,directoryKey} from '../shared/files.js';
import {temporary,temporaryAlias} from './support/temporary.js';

test('Claude 能力记录按会话参数和环境区分，探测回显与缓存均隐藏配置值',async t=>{
  const home=temporary(t),base={...DEFAULT_CONFIG,claudeHome:home};
  const config={...base,claudeArgs:['--settings','{"env":{"X":"fixture-args"}}'],claudeEnv:{CUSTOM:'fixture-private',SECOND:'abc'}};
  atomicJson(path.join(home,'claude-background.json'),{version:1,command:[],binary:null,configHome:home,available:true,checkedAt:10});
  saveClaudeBackground(home,base,{available:true,checkedAt:20});
  assert.equal(claudeBackground(home,config),undefined);
  const failed=await probeClaudeBackground(async args=>{
    assert.deepEqual(args,['agents','--json','--all']);
    throw Error('控制命令回显 fixture-private abc fixture-args');
  },config);
  assert.match(failed.error??'',/控制命令回显/);
  assert.doesNotMatch(failed.error??'',/fixture-|abc/);
  saveClaudeBackground(home,config,{...failed,error:'控制命令回显 fixture-private abc fixture-args'});
  const receipt=readFileSync(path.join(home,'claude-background-v2.json'),'utf8');
  assert.doesNotMatch(receipt,/fixture-| abc /);
  assert.equal(claudeBackground(home,{...config,claudeEnv:{SECOND:'abc',CUSTOM:'fixture-private'}})?.available,false);
  assert.equal(claudeBackground(home,{...config,claudeArgs:[]}),undefined);
  assert.equal(claudeBackground(home,{...config,claudeEnv:{CUSTOM:'changed'}}),undefined);
  assert.equal(claudeBackground(home,base)?.checkedAt,10);
});

test('Claude 恢复保留原登录目录的写法和显式性，核验包装器最终传递的环境',t=>{
  const home=temporary(t),directory=path.join(home,'.claude'),alias=directory+'-per';
  mkdirSync(directory);symlinkSync(directory,alias,process.platform==='win32'?'junction':'dir');
  const implicit={configHome:directory,configHomeExplicit:false},explicit={configHome:alias,configHomeExplicit:true};
  const selected=claudeRestoreAffinity(explicit,{...implicit,profileId:'其他登录'});
  assert.equal(selected.configHome,alias);assert.equal(selected.configHomeExplicit,true);assert.equal(selected.profileId,undefined);
  assert.equal(claudeRestoreAffinity(implicit,{configHome:directory,configHomeExplicit:true}).configHomeExplicit,false);
  assert.throws(()=>claudeRestoreAffinity(implicit,{configHome:home}),{code:'original_home_changed'});
  assert.deepEqual(claudeChildLogin(implicit,true,undefined,home),implicit);
  assert.deepEqual(claudeChildLogin(implicit,false,alias,home),explicit);
  assert.throws(()=>claudeChildLogin(implicit,true,directory,home),{code:'original_home_changed'});
  assert.throws(()=>claudeChildLogin(explicit,true,directory,home),{code:'original_home_changed'});
  const identity={pid:1,record:{sessionId:'测试会话',cwd:home}};
  for(const login of [implicit,explicit,{configHome:directory,configHomeExplicit:undefined}]){
    const result=claudeRegistration(identity,'inbox',undefined,login);
    assert.equal(result.endpoint.configHome,login.configHome);assert.equal(result.endpoint.configHomeExplicit,login.configHomeExplicit);
  }
});

test('Claude 只给与系统原生时间一致的登记附加格式，旧 ticks 保留原值',()=>{
  const native={pid:123,parentPid:1,startedAt:'133500000000000000'},record={sessionId:'test',cwd:process.cwd()};
  const endpoint=(procStart:string)=>claudeRegistration({pid:native.pid,record:{...record,procStart},native},'inbox').endpoint;
  assert.equal(endpoint(native.startedAt).generationFormat,generationFormat);
  const ticks='638411232000000000';
  assert.equal(endpoint(ticks).generationFormat,undefined);
  assert.equal(endpoint(ticks).procStart,ticks);
});

test('Claude 恢复沿用已保存的目录标识，拒绝登录冲突和保存后改指的链接',t=>{
  const alias=temporaryAlias(t),next=path.join(path.dirname(alias),'新目录');
  const legacy={configHome:alias,configHomeExplicit:true},saved={...legacy,configHomeKey:directoryKey(alias)};
  const original=claudeRestoreAffinity(legacy,saved),changed={code:'original_home_changed'};
  assert.equal(original.configHomeKey,saved.configHomeKey);
  requireClaudeLogin(original,legacy);
  assert.throws(()=>claudeRestoreAffinity({...legacy,configHome:realpathSync.native(alias)},saved),changed);
  assert.throws(()=>claudeRestoreAffinity({...legacy,configHomeExplicit:false},saved),changed);
  mkdirSync(next);unlinkSync(alias);symlinkSync(next,alias,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>claudeRestoreAffinity(legacy,saved),changed);
  assert.throws(()=>requireClaudeLogin(original,legacy),changed);
  assert.equal(claudeRestoreAffinity(legacy).configHome,alias);
  const plain={configHome:next,configHomeKey:directoryKey(next)};
  renameSync(next,next+'-moved');
  assert.throws(()=>requireClaudeLogin(plain,plain),changed);
});

test('Claude 重启凭据保留脚本和来源窗口，不把解释器或私密参数写成启动模板',t=>{
  const home=temporary(t),script=path.join(home,'node_modules','@anthropic-ai','claude-code','cli.js');
  mkdirSync(path.dirname(script),{recursive:true});writeFileSync(script,'');
  const launch=selectHostLaunch('claude',{...DEFAULT_CONFIG,claudeHome:home,claudeCommand:[script,'--auth-token','仅用于启动']},
    {cwd:home,home,current:{},baseline:{}});
  const source={id:'模板',host:'claude' as const,exe:script,version:'2.1.3',configHome:home,cwd:home,env:{},sourceSession:'原窗口',
    sourcePid:11,sourceGeneration:'代次',capturedAt:1,dropped:[]};
  const affinity=claudeLaunchAffinity({...launch,environmentProfile:source});
  assert.deepEqual(affinity,{configHome:home,configHomeExplicit:true,executable:script,profileId:'模板',profileSource:{sessionId:'原窗口',kind:'captured'}});
  assert.deepEqual(claudeRestoreAffinity(affinity),affinity);
  const binary=path.join(home,'claude');
  assert.equal(claudeLaunchExecutable({command:binary,prefix:[script]}),binary);
  assert.equal(claudeLaunchExecutable({command:process.execPath,prefix:['--eval',script]}),process.execPath);
});

test('核验 Claude 进程入口时只采用独立版映像或 Node 的真实首个脚本',{skip:process.platform==='win32'},async t=>{
  const home=temporary(t),script=path.join(home,'node_modules','@anthropic-ai','claude-code','cli.js'),alias=path.join(home,'claude');
  mkdirSync(path.dirname(script),{recursive:true});writeFileSync(script,'');symlinkSync(script,alias);
  const native={pid:11,parentPid:10,name:'node',image:process.execPath,startedAt:'代次'};
  assert.equal(claudeNpmEntry(['node','--',alias]),realpathSync.native(script));
  assert.equal(await claudeProcessEntry(native,async()=>['node',alias,'普通参数']),realpathSync.native(script));
  for(const args of [['node','--eval',script],['node','wrapper.js',script],['node']])
    assert.equal(await claudeProcessEntry({...native,name:'claude'},async()=>args),undefined);
  const image=path.join(home,'.local','share','claude','versions','2.1.3');
  assert.equal(await claudeProcessEntry({...native,name:'2.1.3',image},async()=>assert.fail('独立版不用读取参数')),image);
});
