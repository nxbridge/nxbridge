import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {launchInputFingerprint,parkLaunchFailure} from '../hosts/launch-park.js';
import {type LaunchProfile} from '../hosts/launch-profiles.js';
import { saveUserProfile } from './support/launch-profile.js';
import {BridgeError} from '../shared/errors.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {fixture, lifecycle} from './support/broker-fixture.js';
import { temporary } from './support/temporary.js';
import {writeHosting,hostingRecord} from '../broker/recovery/session-hosting.js';
import {assertClaudeResumeOptions,CLAUDE_RESUME_FLAG_HOLD} from '../hosts/claude/claude-resume.js';
import {selectHostLaunch} from '../hosts/host-launch.js';

for(const code of ['invalid_config','session_not_found','resume_not_found','rollout_not_found'])test('文件读取失败按原退避复核，不沿用无限暂停、不启动原生会话：'+code,async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const f=fixture(t),home=f.broker.home,pair=f.store.pair(f.c.id,f.x.id),member=lifecycle(f.broker),engine=f.broker.managedRecovery;
  const peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'}),error=new BridgeError(code,'原生文件暂时无法完整读取');
  f.store.setSetting('managedLaunchProof:'+peer.id,{sessionId:peer.sessionId,configHome:home});f.store.deactivate(peer.id);
  assert.equal(parkLaunchFailure(error,home,f.broker.config,peer,home),undefined);
  const incident=engine.observe(peer,pair,undefined,{configHome:home});

  engine.blocked(incident,error,{code,fingerprint:launchInputFingerprint(home,f.broker.config,peer,home),configHome:home});
  let reads=0;t.mock.method(member,'prepare',async()=>{reads++;throw error;});
  assert.equal(await member.recover(peer),false);assert.equal(reads,1);
  const current=engine.get(peer.id)!;assert.equal(current.state,'blocked');assert.equal(current.preconditionCode,code);
  assert.equal(current.launchPark,undefined);assert.equal(current.attempts.length,0);assert.equal(current.nextAt,Date.now()+30000);
  const events=f.store.events(0,1000).length,step=member.recoveryStatus(peer)?.user_step;
  t.mock.timers.tick(30001);assert.equal(await member.recover(peer),false);assert.equal(reads,2);
  assert.equal(f.store.events(0,1000).length,events,'相同的失败不重复发布事件或通知');
  assert.equal(member.recoveryStatus(peer)?.user_step,step);assert.equal(engine.get(peer.id)?.attempts.length,0);
  assert.equal(f.codex.ensured,0);assert.equal(f.codex.created.length,0);assert.equal(f.codex.woken.length,0);
});

test('暂停只随原会话来源、配置和入口改变；其他窗口新记录不能重新启动旧会话',t=>{
  const home=temporary(t),exe=path.join(home,'codex'),peer={host:'codex' as const,sessionId:'original',cwd:home};writeFileSync(exe,'原入口','utf8');
  const record:LaunchProfile={id:'original',host:'codex',exe,version:'0.167.1',configHome:home,cwd:home,env:{},sourceSession:'original',sourcePid:1,sourceGeneration:'one',capturedAt:1,dropped:[]};saveUserProfile(home,record);
  const before=launchInputFingerprint(home,DEFAULT_CONFIG,peer,home,{executable:exe});
  saveUserProfile(home,{...record,id:'other',exe:path.join(home,'other'),sourceSession:'other',capturedAt:2});
  assert.equal(launchInputFingerprint(home,DEFAULT_CONFIG,peer,home,{executable:exe}),before);
  writeFileSync(exe,'已更新的原入口','utf8');assert.notEqual(launchInputFingerprint(home,DEFAULT_CONFIG,peer,home,{executable:exe}),before);
  assert.equal(parkLaunchFailure(new BridgeError('holder_unknown','共享持有者尚不明确'),home,DEFAULT_CONFIG,peer,home),undefined);
});

test('原生提供方定义在项目父目录时，修改后也能解除恢复等待',t=>{
  const home=temporary(t),project=path.join(home,'project'),cwd=path.join(project,'child');mkdirSync(cwd,{recursive:true});
  const peer={host:'codex' as const,sessionId:'saved-provider',cwd},before=launchInputFingerprint(home,DEFAULT_CONFIG,peer,home);
  mkdirSync(path.join(project,'.codex'));writeFileSync(path.join(project,'.codex','config.toml'),'[model_providers.fixture]\nname="原会话"\n','utf8');
  assert.notEqual(launchInputFingerprint(home,DEFAULT_CONFIG,peer,home),before);
  const repaired=launchInputFingerprint(home,DEFAULT_CONFIG,peer,home);
  writeFileSync(path.join(cwd,'unrelated.txt'),'无关内容','utf8');assert.equal(launchInputFingerprint(home,DEFAULT_CONFIG,peer,home),repaired);
});

test('broker 保持确定失败暂停，相关配置改变后重查而不丢失配对或消息',async t=>{
  const f=fixture(t),home=f.broker.home,pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'}),message=f.store.accept(pair,f.c,'保留原消息','original-message');
  const broker=f.broker as any;
  const launchPark=parkLaunchFailure(new BridgeError('profile_version_unsupported','原入口版本较旧'),home,f.broker.config,peer,home)!;
  writeHosting(f.store,peer,{phase:'adopting',verified:false,nextAt:Number.MAX_SAFE_INTEGER,launchPark},home);
  let adopted=0;broker.transfers.adopt=async()=>{adopted++;return{};};
  assert.equal(await lifecycle(broker).recover(peer),false);assert.equal(await lifecycle(broker).recover(peer),false);assert.equal(adopted,0);
  const exe=path.join(home,'codex');writeFileSync(exe,'更新后的入口','utf8');f.broker.config.codexBinary=exe;lifecycle(broker).launchInputsChanged();
  assert.equal(await lifecycle(broker).recover(peer),true);assert.equal(adopted,1);assert.equal(hostingRecord(f.store,peer)?.launchPark,undefined);
  assert.equal(f.store.pairFor(peer.id)?.id,pair.id);assert.equal(f.store.message(message.id).state,'accepted');
});

test('Claude 冷恢复遇到会分叉的入口时暂停，只有启动配置改变才重新恢复',async t=>{
  const f=fixture(t),home=f.broker.home,life=lifecycle(f.broker),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.c.id)!;
  const peer=f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'offline'}),message=f.store.accept(pair,f.x,'未发送的原消息','pending');
  f.store.deactivate(peer.id);
  const exe=path.join(home,process.platform==='win32'?'claude.exe':'claude');
  f.broker.config.claudeCommand=[exe,'--permission-mode','default'];
  let attempts=0;
  t.mock.method(life,'prepare',async()=>{
    attempts++;
    assertClaudeResumeOptions(selectHostLaunch('claude',f.broker.config,{home}));
    f.store.saveEndpoint({...endpoint,active:true});f.store.updatePeer(peer.id,{state:'ready'});
  });
  assert.equal(await life.recover(peer),false);
  const parked=f.broker.managedRecovery.get(peer.id)!;
  assert.equal(parked.launchPark?.code,CLAUDE_RESUME_FLAG_HOLD);
  assert.deepEqual(parked.attempts,[]);
  writeFileSync(path.join(home,'settings.json'),'{}','utf8');life.launchInputsChanged();
  assert.equal(await life.recover(peer),false);assert.equal(attempts,1);
  f.broker.config.claudeCommand=[exe];life.launchInputsChanged();
  assert.equal(await life.recover(peer),true);assert.equal(attempts,2);
  assert.equal(f.store.pairFor(peer.id)?.id,pair.id);assert.equal(f.store.message(message.id).state,'accepted');
});

test('启动配置超时和受管供应商冲突在本地配置不变时仍按原恢复退避重查',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const f=fixture(t),home=f.broker.home,member=lifecycle(f.broker),recovery=(f.broker as any).managedRecovery;
  const pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});
  const message=f.store.accept(pair,f.c,'等待原会话恢复','config-retry-message');
  const before=launchInputFingerprint(home,f.broker.config,peer,home);
  let attempts=0;
  const failures=['restart_config_probe_unavailable','restart_provider_conflict'];
  t.mock.method(member,'prepare',async()=>{
    const code=failures[attempts++];
    if(code)throw new BridgeError(code,'本次无法核验启动配置');
    f.store.updatePeer(peer.id,{state:'ready'});
  });
  for(const code of failures){
    assert.equal(await member.recover(peer),false);
    const incident=recovery.get(peer.id);
    assert.equal(incident.preconditionCode,code);assert.equal(incident.launchPark,undefined);
    assert.deepEqual(incident.attempts,[],'只读预检不消耗原生启动额度');
    assert.equal(incident.nextAt,Date.now()+30000);
    t.mock.timers.tick(29999);const beforeRetry=attempts;
    assert.equal(await member.recover(peer),false);assert.equal(attempts,beforeRetry);
    t.mock.timers.tick(1);
  }
  assert.equal(await member.recover(peer),true);assert.equal(attempts,3);
  assert.equal(launchInputFingerprint(home,f.broker.config,peer,home),before);
  assert.equal(f.store.pairFor(peer.id)?.id,pair.id);assert.equal(f.store.message(message.id).state,'accepted');
});

test('已有配置暂停记录按当前分类重新核验，明确缺少入口开关仍跟踪入口变化',async t=>{
  const f=fixture(t),home=f.broker.home,broker=f.broker as any,member=lifecycle(f.broker);
  const pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});
  const error=new BridgeError('restart_config_unavailable','原生配置来源尚不可用');
  const previousPark={code:error.code,fingerprint:launchInputFingerprint(home,f.broker.config,peer,home),configHome:home};
  assert.equal(parkLaunchFailure(error,home,f.broker.config,peer,home),undefined);
  assert.ok(parkLaunchFailure(new BridgeError('restart_config_probe_unsupported','入口不支持原生开关'),home,f.broker.config,peer,home));
  const incident=broker.managedRecovery.observe(peer,pair,f.store.endpoint(peer.id));
  broker.managedRecovery.blocked(incident,error,previousPark);
  writeHosting(f.store,peer,{phase:'adopting',verified:false,nextAt:Number.MAX_SAFE_INTEGER,launchPark:previousPark},home);
  let adopted=0;broker.transfers.adopt=async()=>{adopted++;return{};};
  assert.equal(await member.recover(peer),true);assert.equal(adopted,1);
  assert.equal(hostingRecord(f.store,peer)?.launchPark,undefined);assert.equal(broker.managedRecovery.get(peer.id)?.launchPark,undefined);
});

test('暂停重查保留创建时的 home 与启动证明，不受后续不同写法影响',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});let monotonic=1000;t.mock.method(performance,'now',()=>monotonic);
  const f=fixture(t),home=f.broker.home,peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});f.store.pair(f.c.id,peer.id);
  const broker=f.broker as any;
  const proof={profileId:'original'},launchPark=parkLaunchFailure(new BridgeError('profile_version_unsupported','较旧入口'),home,f.broker.config,peer,home,proof)!;
  writeHosting(f.store,peer,{phase:'adopting',verified:false,nextAt:Number.MAX_SAFE_INTEGER,launchPark},home+path.sep);
  f.store.setSetting('managedLaunchProof:'+peer.id,{profileId:'later'});
  let attempts=0;broker.transfers.adopt=async()=>{attempts++;return{};};
  assert.equal(await lifecycle(broker).recover(peer),false);assert.equal(attempts,0);assert.equal(launchPark.configHome,home);assert.deepEqual(launchPark.proof,proof);
  const exe=path.join(home,'codex');writeFileSync(exe,'更新后的入口','utf8');f.broker.config.codexBinary=exe;
  t.mock.timers.tick(60000);assert.equal(await lifecycle(broker).recover(peer),false,'墙钟跳变不能提前解除重查节流');assert.equal(attempts,0);
  monotonic+=30001;assert.equal(await lifecycle(broker).recover(peer),true);assert.equal(attempts,1);
});

test('Claude 界面或认证统计更新不解除暂停，原生信任变更会重新核验',t=>{
  const home=temporary(t),peer={host:'claude' as const,sessionId:'original',cwd:home},file=path.join(home,'.claude.json');
  const config={hasCompletedOnboarding:true,projects:{[home.replaceAll('\\','/')]:{hasTrustDialogAccepted:false}},numStartups:1};writeFileSync(file,JSON.stringify(config),'utf8');
  const before=launchInputFingerprint(home,DEFAULT_CONFIG,peer,home);
  writeFileSync(file,JSON.stringify({...config,numStartups:52,oauthAccount:{emailAddress:'test@example.invalid'}}),'utf8');assert.equal(launchInputFingerprint(home,DEFAULT_CONFIG,peer,home),before);
  config.projects[home.replaceAll('\\','/')]!.hasTrustDialogAccepted=true;writeFileSync(file,JSON.stringify(config),'utf8');assert.notEqual(launchInputFingerprint(home,DEFAULT_CONFIG,peer,home),before);
});

test('无关配置热更新保留正在等待的恢复退避',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const f=fixture(t),broker=f.broker as any,coordinator=lifecycle(f.broker),peer=f.store.updatePeer(f.x.id,{state:'offline'});let attempts=0;
  f.store.pair(f.c.id,peer.id);t.mock.method(f.codex,'connect',async()=>{attempts++;throw Error('原观察通道暂不可达');});
  assert.equal(await coordinator.recover(peer),false);assert.equal(attempts,1);
  coordinator.delayRetry(peer.id,60000);broker.stopped=true;
  const state=coordinator as any,retryAt=state.retryAt.get(peer.id),recoveryAt=state.recoveryAt.get(peer.id);state.parkChecks.set(peer.id,789);
  const invalidate=t.mock.method(coordinator,'launchInputsChanged');broker.applyConfiguration();
  assert.equal(state.retryAt.get(peer.id),retryAt);assert.equal(state.recoveryAt.get(peer.id),recoveryAt);assert.equal(state.parkChecks.size,0);
  assert.equal(coordinator.retryPending(peer.id),true);assert.equal(invalidate.mock.callCount(),1);
  assert.equal(await coordinator.recover(peer),false);assert.equal(attempts,1,'配置热更新不能提前解除独立恢复退避');
  t.mock.timers.tick(1001);assert.equal(await coordinator.recover(peer),false);assert.equal(attempts,2);
});
