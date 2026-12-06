import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { statSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Broker } from '../broker/coordinator.js';
import { Store } from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { registration } from './support/registration.js';
import { temporary } from './support/temporary.js';
import {atomicJson} from '../shared/files.js';
import { profileMetadata, profileState } from '../hosts/launch-profiles.js';
import { saveUserProfile } from './support/launch-profile.js';
import { launchMetadata, selectHostLaunch } from '../hosts/host-launch.js';
import { ensureHome } from '../ipc/home.js';
import { windowsPowerShell } from '../shared/windows-tools.js';

test('普通 RPC 复用启动首选缓存，配对和成员归属改变仍刷新且保留采集记录',async t=>{
  const home=temporary(t),store=new Store(':memory:'),broker=new Broker(store,DEFAULT_CONFIG,{codex:new FakeAdapter(),claude:new FakeAdapter()} as any,home);
  t.after(async()=>{await broker.stop();store.close();});
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x'));store.pair(c.id,x.id);
  await broker.dispatch('ping',{});assert.deepEqual(profileState(home).preferred,{codex:'x',claude:'c'});
  const filename=path.join(home,'launch-profiles.json'),state=profileState(home);
  writeFileSync(filename,'临时不可解析的采集文件','utf8');
  await broker.dispatch('ping',{});
  atomicJson(filename,{...state,observations:[]});
  store.updatePeer(c.id,{owner:'nxbridge'});await broker.dispatch('ping',{});assert.deepEqual(profileState(home).preferred,{codex:'x'});
  const c2=store.register(registration('claude','c2')),x2=store.register(registration('codex','x2'));store.pair(c2.id,x2.id);
  await (broker as any).syncLaunchPreferences();assert.deepEqual(profileState(home).preferred,{});assert.deepEqual(profileState(home).observations,[]);
  store.unpair(c2.id);store.updatePeer(x.id,{sessionId:'next'});await (broker as any).syncLaunchPreferences();assert.deepEqual(profileState(home).preferred,{codex:'next'});
});

test('私有主目录保存并逐字重放启动环境，选用记录的公开诊断不回显凭据',async t=>{
  const home=path.join(temporary(t),'private-profiles'),file=path.join(home,'launch-profiles.json');
  await ensureHome(home);
  const env={FIXTURE_API_KEY:'profile-credential-sample',HTTPS_PROXY:'http://fixture-proxy:profile-proxy-secret@proxy.invalid:8080',FIXTURE_INPUT:'甲\n乙'};
  const saved=saveUserProfile(home,{id:'saved',host:'codex',exe:process.execPath,version:'codex 0.166.0\n'+env.FIXTURE_API_KEY,
    configHome:home,cwd:home,env,sourceSession:'original',sourcePid:process.pid,sourceGeneration:'native-fixture',capturedAt:Date.now(),dropped:[]});
  assert.deepEqual(profileState(home).profiles[0]?.env,env);
  const launch=selectHostLaunch('codex',DEFAULT_CONFIG,{home,cwd:home,baseline:{},current:{},profileId:saved.id});
  for(const [name,value] of Object.entries(env))assert.equal(launch.env[name],value,name);
  const preview=JSON.stringify([profileMetadata(saved),launchMetadata(launch)]);assert.match(preview,/0\.166\.0/);
  assert.doesNotMatch(preview,/profile-credential-sample|profile-proxy-secret|fixture-proxy/);
  if(process.platform==='win32'){
    const script=`$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
      foreach($p in @($env:NXBRIDGE_PROFILE_TEST_HOME,$env:NXBRIDGE_PROFILE_TEST_FILE)){
        $item=if([IO.Directory]::Exists($p)){[IO.DirectoryInfo]::new($p)}else{[IO.FileInfo]::new($p)}
        $rules=$item.GetAccessControl([Security.AccessControl.AccessControlSections]::Access).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        if(!$rules -or @($rules|Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference -ne $sid }).Count -gt 0){exit 1}
      }`;
    await promisify(execFile)(windowsPowerShell(),['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,env:{...process.env,NXBRIDGE_PROFILE_TEST_HOME:home,NXBRIDGE_PROFILE_TEST_FILE:file}});
  }else{
    assert.equal(statSync(home).mode&0o777,0o700);assert.equal(statSync(file).mode&0o777,0o600);
    assert.equal(statSync(file).uid,process.getuid?.());
  }
});

test('状态和事件隐藏端点密码与令牌，内部路由和持久回执保持原值',async t=>{
  const home=temporary(t),store=new Store(':memory:'),broker=new Broker(store,DEFAULT_CONFIG,{codex:new FakeAdapter(),claude:new FakeAdapter()} as any,home);
  t.after(async()=>{await broker.stop();store.close();});
  const endpoint='wss://fixture-user:fixture-password@codex.invalid/rpc?token=fixture-token&mode=control';
  const member=store.register(registration('codex','fixture-session',{endpoint:{mode:'app-server',address:endpoint,epoch:endpoint,pid:process.pid,procStart:'native-fixture'}}));
  const partner=store.register(registration('claude','fixture-partner'));
  const body='保留原消息 https://message.invalid/?token=message-body';
  store.accept(store.pair(partner.id,member.id),partner,body,'preserve-body');
  store.event('codex.restart.requested',{requestId:'fixture-restart',expectedRuntime:{endpoint},error:'Authorization: Bearer fixture-header'});
  const view=JSON.stringify([broker.status(),await broker.dispatch('events',{after:0})]);
  assert.match(view,/codex\.invalid/);assert.match(view,/mode=control/);
  assert.ok(view.includes(body));
  assert.doesNotMatch(view,/fixture-(?:user|password|token|header)/);
  assert.equal(store.endpoint(member.id)?.address,endpoint);
  assert.deepEqual(store.restartRequest('fixture-restart')?.expectedRuntime,{endpoint});
});

for(const switched of [false,true])test('启动环境异步核验'+(switched?'不能把旧元数据写入新上下文':'只合并元数据，不覆盖已完成的原生健康状态'),async t=>{
  const home=temporary(t),store=new Store(':memory:'),broker=new Broker(store,{...DEFAULT_CONFIG,implicit:'never'},{codex:new FakeAdapter(),claude:new FakeAdapter()} as any,home);
  t.after(async()=>{await broker.stop();store.close();});
  const health={turnId:'turn-a',lastProgressAt:100,lastEventAt:100,state:'running' as const,tools:[]};
  const input=registration('claude','session-a',{cwd:home,endpoint:{mode:'claude-inbox',address:'inbox',epoch:'native-window',pid:process.pid,procStart:'native-generation',configHome:home,nativeHealth:health}}),peer=store.register(input);
  let entered!:()=>void,finish!:(value:any)=>void;
  const started=new Promise<void>(resolve=>entered=resolve),result=new Promise<any>(resolve=>finish=resolve);
  t.mock.method(broker as any,'captureLaunch',()=>{entered();return result;});
  const pending=broker.dispatch('launch.capture',{host:'claude',sessionId:peer.sessionId,nativePid:process.pid,nativeGeneration:'native-generation',sourcePid:process.pid,sourceGeneration:'source-generation',env:{}});await started;
  const latest={turnId:switched?'turn-b':'turn-a',lastProgressAt:200,lastEventAt:200,observedProgressAt:200,state:'ready' as const,completion:'completed',tools:[]};
  if(switched)store.register({...input,sessionId:'session-b',endpoint:{...input.endpoint,nativeHealth:latest}});
  else store.saveEndpoint({...store.endpoint(peer.id)!,nativeHealth:latest,modRevision:'1'.repeat(16)});
  finish({owned:false,configHome:path.join(home,'captured'),profile:{id:'profile-a',host:'claude',exe:process.execPath,version:'test',configHome:home,cwd:home,env:{},sourceSession:'session-a',sourcePid:process.pid,sourceGeneration:'native-generation',capturedAt:300,dropped:[]}});await pending;
  const current=store.endpoint(peer.id)!;assert.deepEqual(current.nativeHealth,latest);
  assert.equal(current.configHome,switched?home:path.join(home,'captured'));assert.equal(current.launchProfileId,switched?undefined:'profile-a');
  if(!switched)assert.equal(current.modRevision,'1'.repeat(16));
});

test('同一原生上下文的晚登记保留较新轮次证据，真实换对话仍重置',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());const home=temporary(t);
  const health={turnId:'turn-a',lastProgressAt:200,lastEventAt:200,observedProgressAt:200,state:'ready' as const,completion:'completed',tools:[]};
  const input=registration('claude','session-a',{cwd:home,endpoint:{mode:'claude-inbox',address:'inbox',epoch:'native-window',pid:process.pid,procStart:'native-generation',configHome:home,nativeHealth:health}}),peer=store.register(input);
  store.saveEndpoint({...store.endpoint(peer.id)!,bindingEpoch:undefined});
  const stale={turnId:'turn-a',lastProgressAt:100,lastEventAt:100,state:'running' as const,tools:[]};
  store.register({...input,endpoint:{...input.endpoint,nativeHealth:stale}});assert.deepEqual(store.endpoint(peer.id)!.nativeHealth,health);
  store.register({...input,sessionId:'session-b',endpoint:{...input.endpoint,nativeHealth:stale}});assert.deepEqual(store.endpoint(peer.id)!.nativeHealth,stale);assert.equal(store.peer(peer.id).sessionId,'session-b');
});
