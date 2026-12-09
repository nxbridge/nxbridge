import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import { temporary } from './support/temporary.js';
import {profileState,captureDaemonLaunch,captureUserLaunch,latestLaunchObservations,launchProfileSource,launchSourceObservations,launchProfilesFile,recordManagedSessionLaunch,type LaunchProfile} from '../hosts/launch-profiles.js';
import {managedSessionLaunchAffinity, runtimeFile, runtimeFor, saveManagedRuntime, type ManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import { saveUserProfile } from './support/launch-profile.js';
import {selectSessionLaunch,selectNewSessionLaunch} from '../hosts/session-launch.js';
import {setPreferredProfiles} from '../hosts/launch-profiles.js';

test('新后台按当前实际版本比较同 home 入口，跨 home 不借环境，明确配对和固定配置保留',async t=>{
  const home=temporary(t),app=record(home,'ChatGPT','codex-cli 0.170.0','recent',2),brew=record(home,'brew','codex-cli 0.167.0','older',1);
  saveUserProfile(home,app);saveUserProfile(home,brew);
  const other=path.join(home,'other-home');mkdirSync(other);saveUserProfile(home,record(other,'other','codex-cli 99.0.0','other',0));
  const checked:string[]=[],probe=async(launch:any)=>{checked.push(launch.executable.command);return launch.executable.command===app.exe?'codex-cli 0.167.0-alpha.3':'codex-cli 0.167.2';},options={home,cwd:home};
  let chosen=await selectNewSessionLaunch('codex',DEFAULT_CONFIG,options,probe);assert.equal(chosen.executable.command,brew.exe);assert.equal(checked.length,2);assert.equal(chosen.configHome,home);assert.match(chosen.selectionReason!,/重新核验.*0.167.2/);
  setPreferredProfiles(home,{codex:app.sourceSession});checked.length=0;
  chosen=await selectNewSessionLaunch('codex',DEFAULT_CONFIG,options,probe);assert.equal(chosen.executable.command,app.exe);assert.equal(checked.length,0);assert.match(chosen.selectionReason!,/明确选择/);
  chosen=await selectNewSessionLaunch('codex',{...DEFAULT_CONFIG,codexBinary:app.exe},options,probe);assert.equal(chosen.executable.command,app.exe);assert.match(chosen.selectionReason!,/显式固定/);
});
import {launchEnvironmentProfile,selectHostLaunch} from '../hosts/host-launch.js';
import {deterministicLaunchFailure,launchInputFingerprint} from '../hosts/launch-park.js';
import {recoveryPrecondition} from '../broker/recovery/managed-recovery.js';
import {BridgeError} from '../shared/errors.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {atomicJson} from '../shared/files.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {restoreBootstrapKey} from '../hosts/codex/codex-isolation.js';
import type {Endpoint, Peer} from '../types.js';

function record(root:string,name:string,version:string,session='other',at=1):LaunchProfile{
  const exe=path.join(root,name);writeFileSync(exe,'隔离入口','utf8');
  return{id:name,host:'codex',exe,version,configHome:root,cwd:root,env:{PATH:'',TERM:'原终端'},sourceSession:session,sourcePid:2,sourceGeneration:'2',capturedAt:at,dropped:[]};
}
const version=async(launch:any)=>launch.profile?.version??'codex-cli 0.167.1';

test('接续沿用原来源窗口的新环境，旧账本和来源丢失保留原选入口行为',async t=>{
  const home=temporary(t),older=record(home,'shared','codex-cli 0.167.1','first-window',1);
  const selected={...older,sourceSession:'second-window',sourcePid:3,capturedAt:2,env:{CUSTOM_PROVIDER_KEY:'第二个窗口'}};
  const refreshed={...selected,sourcePid:4,sourceGeneration:'新代次不透明值',capturedAt:3,env:{CUSTOM_PROVIDER_KEY:'第二个窗口重新登记'}};
  const save=(source:LaunchProfile|undefined)=>atomicJson(launchProfilesFile(home),{version:1,profiles:[source??older],observations:source?[older,source]:[older],preferred:{}});
  save(selected);
  const options={home,cwd:home,configHome:home,sessionId:'background-session',executable:older.exe,profileId:older.id};
  const resolve=(source?:LaunchProfile)=>selectSessionLaunch('codex',DEFAULT_CONFIG,{...options,profileSource:launchProfileSource(source)},{version,writer:'0.167.1'});
  const legacy=await resolve();assert.equal(legacy.profile?.sourceSession,older.sourceSession);assert.equal(legacy.profileSourceDecision,'legacy_ambiguous');
  assert.equal((await resolve(selected)).env.CUSTOM_PROVIDER_KEY,selected.env.CUSTOM_PROVIDER_KEY);
  const visited:string[]=[];
  const probe=async(launch:Awaited<ReturnType<typeof resolve>>)=>{
    visited.push(launch.profile!.sourceSession);
    if(launch.profile?.sourceSession===selected.sourceSession)throw new BridgeError('host_control_timeout','隔离：原启动来源正在使用');
    return version(launch);
  };
  await assert.rejects(selectSessionLaunch('codex',DEFAULT_CONFIG,{...options,profileSource:launchProfileSource(selected)},{version:probe,writer:'0.167.1'}),{code:'launch_probe_unavailable'});
  assert.deepEqual(visited,[selected.sourceSession]);
  save(refreshed);
  const current=await resolve(selected);
  assert.equal(current.env.CUSTOM_PROVIDER_KEY,refreshed.env.CUSTOM_PROVIDER_KEY);
  assert.equal(current.profile?.sourceGeneration,refreshed.sourceGeneration);
  assert.equal(current.profileSourceDecision,undefined);
  save(undefined);
  const fallback=await resolve(selected);
  assert.equal(fallback.profile?.sourceSession,older.sourceSession);
  assert.equal(fallback.profileSourceDecision,'fallback');
  assert.equal((await resolve()).profileSourceDecision,undefined);
});

test('接手根会话后，另一窗口刷新同一模板不会覆盖原用户环境',async t=>{
  const home=temporary(t),exe=process.execPath,sessionId='adopted-root',otherId='other-window';
  const capture=async(id:string,pid:number,key:string,owned=false)=>{
    const native={pid,parentPid:1,name:'codex',image:exe,startedAt:'native-'+pid};
    return captureUserLaunch(home,{host:'codex',sessionId:id,nativePid:pid,nativeGeneration:native.startedAt,
      sourcePid:pid+500,sourceGeneration:'entry',env:{CODEX_HOME:home,PROJECT_KEY:key},force:true},
    {id,host:'codex',sessionId:id,cwd:home,owner:owned?'nxbridge':'user'} as Peer,pid,{
      ancestors:async()=>[{pid:pid+500,parentPid:pid,name:'node',startedAt:'entry'},native],
      version:async()=> 'codex 0.167.1',
    });
  };
  const first=await capture(otherId,10,'另一个窗口');
  const adopted=await capture(sessionId,20,'原来的窗口');
  assert.equal(adopted.profile?.id,first.profile?.id,'两个窗口共用同一模板编号');
  const runtime={id:'replacement',owner:'nxbridge',kind:'owned',state:'ready',dedicated:true,endpoint:'ws://127.0.0.1:1',createdAt:1,pid:30,procStart:'native-30',configHome:home,executable:exe} as const;
  recordManagedSessionLaunch(home,sessionId,home,runtime);
  await capture(otherId,11,'另一个窗口再次登记');
  let state=profileState(home);
  assert.equal(state.profiles[0]?.sourceSession,otherId);
  assert.deepEqual(state.observations?.filter(row=>row.sourceSession===sessionId).map(row=>[row.kind,row.sourcePid]),[['managed',30]]);
  assert.deepEqual(launchSourceObservations(state).filter(row=>row.sourceSession===sessionId).map(row=>[row.kind,row.sourcePid]),[[undefined,20],['managed',30]]);
  assert.equal(latestLaunchObservations(state).find(row=>row.sourceSession===sessionId)?.kind,'managed');
  const options={home,cwd:home,sessionId,configHome:home,executable:exe,profileId:adopted.profile?.id,profileSource:launchProfileSource(adopted.profile)};
  const probe={version:async()=> 'codex 0.167.1',writer:'0.167.1'};
  const selected=await selectSessionLaunch('codex',DEFAULT_CONFIG,options,probe);
  assert.equal(selected.env.PROJECT_KEY,'原来的窗口');
  const legacy=await selectSessionLaunch('codex',DEFAULT_CONFIG,{...options,profileSource:undefined},probe);
  assert.equal(legacy.env.PROJECT_KEY,'另一个窗口再次登记');
  assert.equal(legacy.profileSourceDecision,'legacy_ambiguous');
  const peer={host:'codex' as const,sessionId,cwd:home};
  const beforeLegacy=launchInputFingerprint(home,DEFAULT_CONFIG,peer,home,{}),beforeBound=launchInputFingerprint(home,DEFAULT_CONFIG,peer,home,options);
  const oldWriter={...state,observations:[...(state.observations??[]).filter(row=>row.sourceSession!==sessionId),
    ...latestLaunchObservations(state).filter(row=>row.sourceSession===sessionId)]};
  atomicJson(launchProfilesFile(home),oldWriter);
  assert.equal(launchInputFingerprint(home,DEFAULT_CONFIG,peer,home,{}),beforeLegacy);
  assert.equal(launchInputFingerprint(home,DEFAULT_CONFIG,peer,home,options),beforeBound);
  assert.equal((await selectSessionLaunch('codex',DEFAULT_CONFIG,options,probe)).env.PROJECT_KEY,'原来的窗口');


  await capture('misclassified',40,'错误模板');await capture('misclassified',40,'后台环境',true);
  state=profileState(home);
  assert.deepEqual(state.observations?.filter(row=>row.sourceSession==='misclassified').map(row=>row.owned),[true]);
  assert.equal(state.profiles.some(row=>row.sourceSession==='misclassified'),false);
});

test('已就绪的原会话后台优先于旧启动证明，预留和外部会话仍沿用已确认来源',t=>{
  const home=temporary(t),peerId='peer',sessionId='managed-session';
  const old={executable:path.join(home,'older'),profileId:'old-template',profileSource:{sessionId:'old-window',kind:'captured'}} as const;
  const current={id:'replacement',peerId,sessionId,owner:'nxbridge',kind:'owned',state:'ready',dedicated:true,endpoint:'unix://replacement',
    createdAt:1,pid:30,procStart:'native-30',configHome:home,executable:path.join(home,'settled'),profileId:'new-template',
    profileSource:{sessionId:'new-window',kind:'captured'}} as const;
  assert.deepEqual(managedSessionLaunchAffinity(peerId,sessionId,current,old),
    {executable:current.executable,profileId:current.profileId,profileSource:current.profileSource});
  assert.deepEqual(managedSessionLaunchAffinity(peerId,sessionId,{...current,state:'starting'},old),old);
  assert.deepEqual(managedSessionLaunchAffinity(peerId,'other',current,old),old);
});

test('实际接续越过已退出的后台和失败预约，重复预检仍沿用上次已就绪来源',async t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home),peerId='peer',sessionId='managed-session';
  t.after(()=>adapter.close());
  const old={executable:path.join(home,'old'),profileId:'old-template',profileSource:{sessionId:'old-window',kind:'captured'}} as const;
  const ready:ManagedRuntime={id:randomUUID(),peerId,sessionId,owner:managedMarker(home),kind:'owned',state:'ready',dedicated:true,
    endpoint:'unix://'+path.join(home,'previous.sock'),createdAt:1,pid:process.pid,procStart:'exited-generation',
    configHome:home,executable:path.join(home,'current'),profileId:'current-template',profileSource:{sessionId:'current-window',kind:'captured'}};
  const previousFile=runtimeFile(home,ready.id);
  mkdirSync(path.dirname(previousFile),{recursive:true});
  atomicJson(previousFile,ready);
  const reservation:ManagedRuntime={...ready,id:randomUUID(),endpoint:'unix://'+path.join(home,'reservation.sock'),state:'failed',createdAt:2,
    executable:path.join(home,'reservation'),profileId:'reservation-template',profileSource:{sessionId:'reservation-window',kind:'captured'}};
  saveManagedRuntime(home,reservation);
  const beforeSpawn=new BridgeError('fixture_preflight','在测试里停止实际进程启动');
  const affinities:unknown[]=[];
  t.mock.method(adapter as any,'prepareRuntimeLaunch',async(...args:unknown[])=>{affinities.push(args[5]);throw beforeSpawn;});
  for(const affinity of [old,undefined])await assert.rejects(adapter.ensureEndpoint(home,peerId,undefined,sessionId,home,undefined,affinity),beforeSpawn);
  const proof={executable:ready.executable,profileId:ready.profileId,profileSource:ready.profileSource};
  assert.deepEqual(affinities,[proof,proof]);
  assert.equal(runtimeFor(home,{id:reservation.id}),undefined);
  assert.equal(runtimeFor(home,{id:ready.id})?.value.state,'failed');
  assert.equal(runtimeFor(home,{id:ready.id})?.value.launchReady,true);
});

test('已确认退出的失败预约保留尚待核验的原生创建证据',async t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home),peerId='peer',sessionId='managed-session';
  t.after(()=>adapter.close());
  const reservation:ManagedRuntime={id:randomUUID(),peerId,sessionId,owner:managedMarker(home),kind:'owned',state:'failed',
    endpoint:'unix://'+path.join(home,'reservation.sock'),createdAt:1,pid:process.pid,procStart:'exited-generation',configHome:home,
    unregisteredCreation:{attempt:randomUUID(),cwd:home}};
  saveManagedRuntime(home,reservation);
  t.mock.method(adapter as any,'prepareRuntimeLaunch',async()=>{throw new BridgeError('fixture_preflight','在测试里停止实际进程启动');});
  await assert.rejects(adapter.ensureEndpoint(home,peerId,undefined,sessionId,home),{code:'fixture_preflight'});
  const retained=runtimeFor(home,{id:reservation.id})?.value;
  assert.equal(retained?.nativeExited,true);
  assert.deepEqual(retained?.unregisteredCreation,reservation.unregisteredCreation);
});

test('执行成功但版本不可解析的已知启动来源进入输入变化等待，不反复探测',async t=>{
  const home=temporary(t),profile=record(home,'entry','codex 0.167.1','known-session');
  saveUserProfile(home,profile);
  const options={home,cwd:home,configHome:home,sessionId:'managed-session',profileSource:launchProfileSource(profile)};
  await assert.rejects(selectSessionLaunch('codex',DEFAULT_CONFIG,options,{version:async()=> '版本包装器输出',writer:'0.167.1'}),error=>{
    assert.equal((error as BridgeError).code,'launch_version_unreadable');
    assert.equal(deterministicLaunchFailure(error),true);return true;
  });
});

test('原来源入口确实过旧时，兼容入口沿用原来的环境并保存实际程序',async t=>{
  const home=temporary(t),old=record(home,'old-entry','codex 0.166.0','source-window'),alternate=record(home,'updated-entry','codex 0.167.1','target');
  old.env.CUSTOM_PROVIDER_KEY='原窗口';alternate.env.CUSTOM_PROVIDER_KEY='其他窗口';
  saveUserProfile(home,old);saveUserProfile(home,alternate);
  const options={home,cwd:home,sessionId:'target',configHome:home,profileId:old.id,profileSource:launchProfileSource(old)};
  const probe={version,writer:'0.167.1'};
  const selected=await selectSessionLaunch('codex',DEFAULT_CONFIG,options,probe);
  assert.equal(selected.executable.command,alternate.exe);
  assert.equal(selected.env.CUSTOM_PROVIDER_KEY,'原窗口');
  assert.equal(launchEnvironmentProfile(selected)?.id,old.id);
  assert.equal(selected.profileSourceDecision,undefined);
  const restored=await selectSessionLaunch('codex',DEFAULT_CONFIG,{...options,executable:selected.executable.command},probe);
  assert.equal(restored.env.CUSTOM_PROVIDER_KEY,'原窗口');assert.equal(restored.executable.command,alternate.exe);
  assert.equal(restored.method,selected.method);
  const bootstrap=selectHostLaunch('codex',DEFAULT_CONFIG,{...options,executable:selected.executable.command});
  assert.equal(restoreBootstrapKey(restored),restoreBootstrapKey(bootstrap));
});

test('精确回收接受同来源换号或旧托管换号，拒绝其他窗口档案',async t=>{
  const home=temporary(t),original=record(home,'codex','codex-cli 0.167.1','user-window');
  const peer={id:'member',host:'codex',sessionId:'managed-session',cwd:home} as Peer;
  const adapter=new CodexAdapter(DEFAULT_CONFIG,home);t.after(()=>adapter.close());
  let profile={...original,id:'updated-profile-id'};
  t.mock.method(adapter as any,'prepareRuntimeLaunch',async()=>({authenticatedLoopback:false,launch:{
    configHome:home,executable:{command:original.exe,prefix:[]},method:'profile',version:original.version,profile,
  }}));
  const recycle=adapter.recycleHost(peer,{} as Endpoint);
  const launch={configHome:home,executable:original.exe,method:'profile',version:'0.167.1',profileId:original.id,profileSource:launchProfileSource(original)};
  const proof={sourceId:'runtime',sessionId:peer.sessionId!,file:'rollout',settingsKey:'key',launch};
  assert.ok((await recycle.prepareLaunch(proof)).runtimeId);
  profile={...profile,sourceSession:'different-user-window'};
  await assert.rejects(recycle.prepareLaunch(proof),{code:'launch_provenance_missing'});
  profile={...profile,kind:'managed',sourceSession:peer.sessionId!};
  assert.ok((await recycle.prepareLaunch({...proof,launch:{...launch,profileSource:undefined}})).runtimeId);
});

test('同 home 未知来源先过滤写入版本，较新的不兼容记录不能遮住合格入口',async t=>{
  const home=temporary(t),brew=record(home,'brew','codex-cli 0.167.1'),app=record(home,'chatgpt','codex-cli 0.167.0-alpha.3.2','unrelated',2);
  saveUserProfile(home,brew);saveUserProfile(home,app);
  const result=await selectSessionLaunch('codex',DEFAULT_CONFIG,{home,cwd:home,configHome:home,sessionId:'original'},{version,writer:'0.167.1'});
  assert.equal(result.executable.command,brew.exe);assert.match(result.notes.join(' '),/已核验兼容/);
});

test('已知会话来源不跨安装借用；显式配置可替换并仍检查写入版本',async t=>{
  const home=temporary(t),original=record(home,'original','codex-cli 0.167.0','session'),other=record(home,'unrelated','codex-cli 0.168.0','other',2);
  saveUserProfile(home,original);saveUserProfile(home,other);
  await assert.rejects(selectSessionLaunch('codex',DEFAULT_CONFIG,{home,cwd:home,configHome:home,sessionId:'session'},{version,writer:'0.167.1'}),error=>{
    assert.equal((error as any).code,'profile_version_unsupported');assert.equal((error as any).launchCandidates.length,1);assert.match(String(error),/config set hosts.codex.binary/);return true;
  });
  const selected=await selectSessionLaunch('codex',{...DEFAULT_CONFIG,codexBinary:other.exe},{home,cwd:home,configHome:home,sessionId:'session'},{version,writer:'0.167.1'});
  assert.equal(selected.executable.command,other.exe);assert.equal(selected.profile,undefined);
  const different=path.join(home,'different');mkdirSync(different);
  await assert.rejects(selectSessionLaunch('codex',{...DEFAULT_CONFIG,codexBinary:other.exe,codexHome:different},{home,cwd:home,configHome:home,sessionId:'session'},{version}),{code:'original_home_changed'});
});

test('临时版本探测及混合失败不永久暂停，历史异常保持原错误',async t=>{
  const home=temporary(t),a=record(home,'a','codex-cli 0.167.0'),b=record(home,'b','codex-cli 0.167.0','other',2);
  saveUserProfile(home,a);saveUserProfile(home,b);
  const options={home,cwd:home,configHome:home,sessionId:'original'};
  for(const code of ['timeout','host_control_timeout','EACCES','EPERM']){
    await assert.rejects(selectSessionLaunch('codex',DEFAULT_CONFIG,options,{writer:'0.167.1',version:async launch=>{if(launch.executable.command===a.exe)return 'codex-cli 0.167.0';throw new BridgeError(code,'临时探测失败');}}),error=>{
      assert.equal((error as any).code,'launch_probe_unavailable');assert.equal(deterministicLaunchFailure(error),false);assert.equal(recoveryPrecondition(error),true);return true;
    });
  }
  await assert.rejects(selectSessionLaunch('codex',DEFAULT_CONFIG,options,{writer:'0.167.1',version:async()=>{throw new BridgeError('session_ambiguous','原历史重复');}}),{code:'session_ambiguous'});
  assert.equal(deterministicLaunchFailure(new BridgeError('bootstrap_required','启动助手暂时未响应')),false);
});

test('Claude 自动入口保留版本筛选，用户显式固定旧入口会显示写入版本提示',async t=>{
  const home=temporary(t),entry={...record(home,'claude','2.1.0 (Claude Code)','session'),host:'claude' as const};saveUserProfile(home,entry);
  const options={home,cwd:home,configHome:home,sessionId:'session'},dependencies={writer:'2.2.0',version:async()=>entry.version};
  await assert.rejects(selectSessionLaunch('claude',DEFAULT_CONFIG,options,dependencies),{code:'profile_version_unsupported'});
  const selected=await selectSessionLaunch('claude',{...DEFAULT_CONFIG,claudeBinary:entry.exe},options,dependencies);
  assert.equal(selected.executable.command,entry.exe);assert.match(selected.notes.join(' '),/2\.1\.0.*2\.2\.0/);
});

test('仅固定 home 时使用固定目录和中性认证环境，不借用另一个窗口模板',t=>{
  const home=temporary(t),original=record(home,'codex','codex-cli 0.167.1'),pinned=path.join(home,'pinned');mkdirSync(pinned);saveUserProfile(home,original);
  const binary=path.join(home,process.platform==='win32'?'codex.exe':'codex');writeFileSync(binary,'隔离入口','utf8');
  const selected=selectHostLaunch('codex',{...DEFAULT_CONFIG,codexHome:pinned},{home,cwd:home,baseline:{PATH:home},current:{}});
  assert.equal(selected.configHome,pinned);assert.equal(selected.env.CODEX_HOME,pinned);assert.equal(selected.executable.command,binary);assert.equal(selected.profile,undefined);assert.equal(selected.method,'pin');
});

test('自有后台删除运行时账本后仍能按原会话恢复，独立观测不成为其他会话模板',async t=>{
  const home=temporary(t),exe=record(home,'managed','codex-cli 0.167.1').exe;
  const runtime={id:'managed',owner:'nxbridge',kind:'owned',state:'ready',dedicated:true,endpoint:'ws://127.0.0.1:1',createdAt:1,pid:123,procStart:'generation',configHome:home,executable:exe} as const;
  recordManagedSessionLaunch(home,'managed-session',home,runtime);
  assert.equal(profileState(home).profiles.length,0);assert.equal(profileState(home).observations?.[0]?.kind,'managed');assert.deepEqual(profileState(home).observations?.[0]?.env,{});
  const observedId=profileState(home).observations?.[0]?.id;
  recordManagedSessionLaunch(home,'managed-session',home,{...runtime,pid:124,procStart:'后继进程代次'});
  const updated=profileState(home).observations?.[0];
  assert.equal(updated?.id,observedId);assert.equal(updated?.sourcePid,124);assert.equal(updated?.sourceGeneration,'后继进程代次');
  const options={home,cwd:home,configHome:home},selected=await selectSessionLaunch('codex',DEFAULT_CONFIG,{...options,sessionId:'managed-session'},{version:async()=> 'codex-cli 0.167.1',writer:'0.167.1'});
  assert.equal(selected.executable.command,exe);
  await assert.rejects(selectSessionLaunch('codex',DEFAULT_CONFIG,{...options,sessionId:'unrelated'},{version,writer:'0.167.1'}),{code:'launch_provenance_missing'});
});

test('daemon 来源保存映像和版本，环境不成为用户模板，恢复使用中性环境',async t=>{
  const home=temporary(t),exe=record(home,'daemon','codex-cli 0.167.1').exe,native={pid:2,parentPid:1,name:'codex',startedAt:'generation',image:exe},endpoint={daemon:{address:'unix://isolated'},pid:2,procStart:'generation',configHome:home};
  const observed=await captureDaemonLaunch(home,{sessionId:'daemon-session',cwd:home},endpoint,{identity:async()=>native,daemon:async()=>true,version:async()=> 'codex-cli 0.167.1'});
  assert.equal(observed?.kind,'daemon');assert.deepEqual(observed?.env,{});assert.equal(profileState(home).profiles.length,0);
  const capture={host:'codex' as const,sessionId:'daemon-session',nativePid:2,nativeGeneration:'generation',sourcePid:3,sourceGeneration:'source',force:true,env:{CODEX_HOME:home,NXBRIDGE_OWNED_LAUNCH:'codex:owned',HTTPS_PROXY:'不准用作模板'}};
  await captureUserLaunch(home,capture,{id:'member',host:'codex',sessionId:'daemon-session',cwd:home,owner:'nxbridge'}as any,2,{ancestors:async()=>[{pid:3,parentPid:2,name:'node',startedAt:'source'},native],version:async()=> 'codex-cli 0.167.1'});
  assert.equal(profileState(home).observations?.[0]?.kind,'daemon');assert.deepEqual(profileState(home).observations?.[0]?.env,{});assert.equal(profileState(home).profiles.length,0);
  const selected=await selectSessionLaunch('codex',DEFAULT_CONFIG,{home,cwd:home,configHome:home,sessionId:'daemon-session'},{version,writer:'0.167.1'});
  assert.equal(selected.method,'daemon');assert.equal(selected.executable.command,exe);assert.equal(selected.env.CODEX_HOME,home);
  await assert.rejects(captureDaemonLaunch(home,{sessionId:'changed',cwd:home},{...endpoint,procStart:'different'},{identity:async()=>native,daemon:async()=>true}),{code:'launch_capture_unverified'});
});
