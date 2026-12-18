import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs,{mkdirSync,symlinkSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {CodexHooks} from '../broker/lifecycle/codex-hooks.js';
import {hookPairIssues} from '../broker/pairing/pair-anomalies.js';
import {CodexHookTrust,type HookTrust} from '../hosts/codex/codex-hook-trust.js';
import {codexUserHookCandidates,type CodexUserHookGenerations,type CodexUserHookWindow} from '../hosts/codex/codex-user-hook-generations.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {fixture,seedPairIssues} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

function setup(t:TestContext,clock=()=>0){
  const base=fixture(t),f={...base,home:base.broker.home},other=temporary(t);
  for(const home of [f.home,other])mkdirSync(path.join(home,'plugins/cache/nxbridge-local/nxbridge/local'),{recursive:true});
  f.store.updatePeer(f.x.id,{owner:'nxbridge',cwd:f.home});
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,configHome:f.home});
  const user=f.store.register(registration('codex','old-user',{cwd:f.home,endpoint:{mode:'embedded',address:'',epoch:'old-user',pid:2147483001,procStart:'old-user',configHome:f.home}}));
  f.store.deactivate(user.id);f.store.updatePeer(user.id,{state:'offline'});
  const rows:CodexUserHookWindow[]=[{peerId:user.id,name:'旧用户窗口',sessionId:'old-user',configHome:f.home,cwd:f.home,pid:2147483001,procStart:'old-user',mode:'embedded',cause:'legacy',recovery:'resume_window'},
    {peerId:'other-user',name:'另一配置窗口',sessionId:'other',configHome:other,cwd:other,pid:2147483002,procStart:'other-user',mode:'daemon',cause:'legacy',recovery:'reload_backend_then_resume'}];
  const seen:HookTrust[]=[];let value:HookTrust='required',restarts=0,trustReads=0;
  const trust=new CodexHookTrust(async()=>{trustReads++;return value;});
  const quarantined:string[]=[];
  const users={ledgerPath:path.join(f.home,'user-generations.db'),refresh:async()=>{},observeTrust:(_home:string,_cwd:string,state:HookTrust)=>{seen.push(state);},windows:()=>rows,liveWindows:()=>rows,quarantinedFiles:()=>quarantined};
  const controller=new CodexHooks(f.store,{...DEFAULT_CONFIG,codexHome:f.home},f.home,trust,{
    paused:()=>false,enabled:()=>true,afterPump:()=>undefined,autoRefresh:()=>false,servingBuildId:()=>undefined,inFlight:()=>false,
    endpoint:peer=>f.store.endpoint(peer.id),evidence:peer=>f.broker.pairAnomalies.evidence(peer),progress:()=>null,readiness:async()=>({ready:true}),
    restart:async()=>{restarts++;return{restarted:true};},changed:()=>{},track:()=>{},
  },clock,users);
  return{...f,controller,seen,users,rows,trust,quarantined,get restarts(){return restarts;},get trustReads(){return trustReads;},setTrust(state:HookTrust){value=state;writeFileSync(path.join(f.home,'config.toml'),state+'\n','utf8');}};
}

test('信任后仍显示离线未配对用户窗口，并按配置范围提供原项目恢复命令',async t=>{
  const f=setup(t);await f.controller.refresh();
  const initial=f.controller.configIssues([f.x.id]),group=initial.find(issue=>issue.code==='hooks_restart_required')!;
  assert.equal(group.tier,1);assert.equal(group.user_windows.length,1);
  assert.equal(initial.find(issue=>issue.code==='hooks_trust_required')!.user_windows,group.user_windows);
  assert.match(group.user_windows[0]!.resume_command,/codex --cd '.+' resume old-user$/);
  f.setTrust('trusted');await f.controller.refresh();
  const after=f.controller.configIssues([f.x.id]);
  assert.equal(after.some(issue=>issue.code==='hooks_trust_required'),false);
  assert.equal(after.filter(issue=>issue.code==='hooks_restart_required').length,1);
  assert.equal(f.controller.configIssues().filter(issue=>issue.code==='hooks_restart_required').length,2);
  assert.ok(f.seen.includes('required')&&f.seen.includes('trusted'));assert.equal(f.restarts,0);
});

test('用户窗口配置组只供状态展示，不覆盖原生故障或进入模型通知队列',async t=>{
  const f=setup(t);await f.controller.refresh();
  const group=f.controller.configIssues([f.x.id]).find(issue=>issue.code==='hooks_restart_required')!;
  assert.deepEqual(hookPairIssues([group]),[]);
  assert.deepEqual(hookPairIssues([{code:'hooks_restart_required',message:'原生故障'}]),[{kind:'hooks_restart_required',message:'原生故障'}]);
  assert.equal(hookPairIssues([{code:'hooks_refresh_pending',message:'停止结果待核验',state:'held'}])[0]!.tier,4);
});

test('同一轮的成员通知共用配置别名的校验，下一轮重新识别变更与读取故障',async t=>{
  const f=setup(t),alias=path.join(temporary(t),'config-alias');
  symlinkSync(f.home,alias,process.platform==='win32'?'junction':'dir');
  const tracked=path.join(f.home,'plugins','cache','nxbridge-local','nxbridge','local','probe.md');
  writeFileSync(tracked,'已安装的插件文件','utf8');
  const nested=path.join(f.home,'project','nested');
  mkdirSync(nested,{recursive:true});mkdirSync(path.join(f.home,'.codex'));
  writeFileSync(path.join(f.home,'.codex','config.toml'),'# 共用上级项目配置\n','utf8');
  const second=f.store.register(registration('codex','another-member',{cwd:f.home,
    endpoint:{mode:'embedded',address:'',epoch:'another-member',pid:2147483003,procStart:'another-member',configHome:alias}}));
  const third=f.store.register(registration('codex','nested-member',{cwd:nested,
    endpoint:{mode:'embedded',address:'',epoch:'nested-member',pid:2147483004,procStart:'nested-member',configHome:alias}}));
  await f.controller.refresh();
  assert.equal(f.trust.snapshot(f.home,f.home).trust,'required');
  assert.equal(f.trust.snapshot(alias,nested).trust,'required','批量校验生成的指纹通过独立完整校验');
  const expected=hookPairIssues(f.controller.configIssues([f.x.id]));
  assert.equal(expected.length,1);
  assert.equal(expected[0]?.kind,'hooks_trust_required');
  assert.equal(f.controller.configIssues([f.x.id]).some(issue=>issue.code==='hooks_restart_required'),true);

  const lstat=fs.lstatSync;let reads=0,readable=true;
  const mock=t.mock.method(fs,'lstatSync',(...args:Parameters<typeof lstat>)=>{
    if(String(args[0]).endsWith(path.join('local','probe.md'))){reads++;
      if(!readable)throw Object.assign(Error('插件文件暂时不可读'),{code:'EACCES'});
    }
    return lstat(...args);
  });
  syncBuiltinESMExports();
  t.after(()=>{mock.mock.restore();syncBuiltinESMExports();});
  const issues=(peer:typeof f.x)=>hookPairIssues(f.controller.configNoticeIssues(peer.id));
  f.controller.withConfigObservation(()=>{
    assert.deepEqual(issues(f.x),expected);
    assert.equal(issues(second)[0]?.kind,'hooks_trust_required');
    assert.equal(issues(third)[0]?.kind,'hooks_trust_required');
    assert.equal(f.controller.configIssues([f.x.id],false,true).some(issue=>issue.code==='hooks_trust_required'),true);
  });
  assert.equal(reads,1);

  readable=false;
  f.controller.withConfigObservation(()=>{
    assert.deepEqual(issues(f.x),[]);
    assert.deepEqual(issues(third),[],'一次配置读取失败使该目录的所有项目失去证据');
  });
  assert.equal(reads,2);
  readable=true;
  assert.deepEqual(issues(f.x),[],'读取故障撤销旧证据，直至重新核验');
  await f.controller.refresh();
  assert.deepEqual(issues(f.x),expected);

  f.controller.withConfigObservation(()=>{
    assert.deepEqual(issues(f.x),expected);
  });
  f.setTrust('trusted');
  assert.deepEqual(issues(f.x),[],'下一次观察立即撤销已变更的配置');
  await f.controller.refresh();
  assert.deepEqual(issues(second),[]);
});

test('配置名仅大小写不同但无法解析时不复用另一目录的信任', {skip:process.platform!=='win32'},async t=>{
  const f=setup(t);
  await f.controller.refresh();
  const missing=path.resolve(f.home).toUpperCase(),realpath=fs.realpathSync.native;
  assert.notEqual(missing,path.resolve(f.home));
  const mock=t.mock.method(fs.realpathSync,'native',(filename:fs.PathLike,...args:unknown[])=>{
    if(filename===missing)throw Object.assign(Error('配置目录不存在'),{code:'ENOENT'});
    return Reflect.apply(realpath,fs.realpathSync,[filename,...args]);
  });
  t.after(()=>mock.mock.restore());
  f.trust.observe(trust=>{
    assert.equal(trust.current(f.home,f.home),'required');
    assert.equal(trust.current(missing,f.home),'unknown');
  });
});

test('成员通知保留托管刷新记录与预约故障，用户窗口告警仍只进状态',async t=>{
  const f=setup(t);
  await f.controller.refresh();
  const controller=f.controller as unknown as {recordErrors:string[];invalidAttemptsFile:string;invalidAttemptsKey:string};
  controller.recordErrors=[path.join(f.home,'refresh.json')];
  controller.invalidAttemptsFile=path.join(f.home,'nxbridge.db');
  controller.invalidAttemptsKey='quarantine';
  f.quarantined.push(path.join(f.home,'user-generations.db'));
  const status=f.controller.configIssues([f.x.id]);
  assert.equal(status.some(issue=>issue.code==='hooks_restart_required'&&issue.owner==='user'),true);
  const expected=hookPairIssues(status);
  assert.deepEqual(expected.map(issue=>issue.kind),['hooks_trust_required','hooks_refresh_unavailable','hooks_refresh_unavailable']);
  assert.deepEqual(hookPairIssues(f.controller.configNoticeIssues(f.x.id)),expected);
  assert.deepEqual(hookPairIssues(f.controller.configNoticeIssues(f.c.id)),[],'Claude 成员不接收 Codex 配置告警');
  assert.deepEqual(hookPairIssues(f.controller.configIssues()),expected,'全局诊断仍需保留所有托管记录与预约故障');
});

test('旧用户窗口分组不能遮住同配置其他成员的原生审批错误',async t=>{
  const f=setup(t);f.store.pair(f.c.id,f.x.id);f.setTrust('unknown');await f.controller.refresh();
  t.mock.method((f.broker as any).codexHooks,'configIssues',()=>f.controller.configIssues([f.x.id]));
  seedPairIssues(f.store,f.x.id,[{kind:'hooks_trust_required',message:'原生审批仍然失败'}]);
  const status:any=f.broker.status({host:'codex',sessionId:'x',callId:'user-window-trust'});
  assert.ok(status.integrationIssues.some((issue:any)=>issue.code==='hooks_restart_required'&&issue.owner==='user'));
  assert.ok(status.integrationIssues.some((issue:any)=>issue.code==='hooks_trust_required'&&issue.peerId===f.x.id));
});

test('只有准确对应当前原生故障的窗口组才合并用户重启提示',async t=>{
  const f=setup(t);f.store.pair(f.c.id,f.x.id);f.setTrust('trusted');await f.controller.refresh();
  const window=f.rows[0]!;
  const group=f.controller.configIssues([f.x.id]).find(issue=>issue.code==='hooks_restart_required')!;
  group.user_windows[0]!.peer_id=f.x.id;
  f.store.updatePeer(f.x.id,{owner:'user'});
  seedPairIssues(f.store,f.x.id,[{kind:'hooks_restart_required',message:'当前原生代次仍在报错'}]);
  t.mock.method((f.broker as any).codexHooks,'configIssues',()=>[group]);
  const read=()=>(f.broker.status({host:'codex',sessionId:'x',callId:'native-generation-'+window.procStart}) as any).integrationIssues;
  assert.ok(read().some((issue:any)=>issue.code==='hooks_restart_required'&&issue.peerId===f.x.id));
  group.user_windows[0]!.certainty='confirmed';
  assert.equal(read().some((issue:any)=>issue.code==='hooks_restart_required'&&issue.peerId===f.x.id),false);
});

test('用户代次静态巡检限频且不因旧窗口长期启动原生信任检查',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  let clock=0;
  const f=setup(t,()=>clock),refresh=t.mock.method(f.users,'refresh',async()=>{});
  await f.controller.refresh();await f.controller.refresh();
  assert.equal(refresh.mock.callCount(),1);
  const trustReads=f.trustReads;assert.ok(trustReads>0);
  t.mock.timers.tick(60000);
  clock=30_000;await f.controller.refresh();
  assert.equal(refresh.mock.callCount(),2);
  assert.equal(f.trustReads,trustReads);
  f.store.updatePeer(f.rows[0]!.peerId,{name:'成员名称更新'});await f.controller.refresh();
  assert.equal(refresh.mock.callCount(),3);
});

test('端点暂时失活仍向信任检查提供原生证据，身份或配置变化立即触发用户窗口刷新',async t=>{
  const f=setup(t),users:Pick<CodexUserHookGenerations,'refresh'|'observeTrust'>=f.users;
  const refresh=t.mock.method(users,'refresh'),trust=t.mock.method(users,'observeTrust');
  f.store.updatePeer(f.x.id,{owner:'user'});
  const route={...f.store.endpoint(f.x.id)!,native:{pid:2147483005,procStart:'原生代次'}};
  f.store.saveEndpoint(route);
  const check=async(changed:boolean)=>{
    const expected=codexUserHookCandidates(f.store.peers(),f.store.endpoints(),f.store.bindings.all());
    const before=refresh.mock.callCount(),seen=trust.mock.callCount();
    await f.controller.refresh();
    assert.equal(refresh.mock.callCount(),before+Number(changed));
    if(changed)assert.deepEqual(refresh.mock.calls.at(-1)?.arguments[0],expected);
    assert.ok(trust.mock.callCount()>seen);
    for(const call of trust.mock.calls.slice(seen))assert.deepEqual(call.arguments[3],expected);
    return expected.find(candidate=>candidate.peerId===f.x.id);
  };
  assert.equal((await check(true))?.pid,route.native.pid);
  f.store.deactivate(f.x.id);
  assert.equal((await check(false))?.pid,route.native.pid);
  f.store.saveEndpoint({...route,active:false,native:{...route.native,procStart:'替换代次'}});
  assert.equal((await check(true))?.procStart,'替换代次');
  f.store.saveEndpoint({...route,active:false,configHome:undefined});
  assert.equal(await check(true),undefined);
});

test('用户窗口组显示登记时的配置目录写法',async t=>{
  const f=setup(t);

  const display=f.home+path.sep+'.';
  const alias=f.store.register(registration('codex','alias-home',{cwd:f.home,endpoint:{mode:'embedded',address:'',epoch:'alias-home',pid:2147483003,procStart:'alias-home',configHome:display}}));
  if(process.platform==='win32')f.rows[0]!.configHome=f.home.toLowerCase();
  await f.controller.refresh();
  const endpoints=t.mock.method(f.store,'endpoints'),bindings=t.mock.method(f.store.bindings,'all');
  const issues=f.controller.configIssues([alias.id]),group=issues.find(issue=>issue.code==='hooks_restart_required')!;
  assert.equal(group.config_home,display);
  assert.equal(issues.find(issue=>issue.code==='hooks_trust_required')!.config_home,group.config_home);
  assert.ok(group.message.includes(display));
  assert.ok(group.user_windows[0]!.resume_command.includes(display));
  assert.ok(endpoints.mock.calls.every(call=>call.arguments[0]),'已命中当前路径，不扫描全部历史端点');
  assert.equal(bindings.mock.callCount(),0);

  const historical=f.rows[1]!,old=historical.configHome+path.sep+'.';
  const peer=f.store.register(registration('codex',historical.sessionId,{cwd:historical.cwd,
    endpoint:{mode:'embedded',address:'',epoch:'historical',pid:historical.pid,procStart:historical.procStart,configHome:old}}));
  f.store.deactivate(peer.id);
  assert.ok(f.controller.configIssues().some(issue=>issue.code==='hooks_restart_required'&&issue.config_home===old));
});

test('用户通知账本短暂被占用时保持巡检限频，不误报记录损坏',async t=>{
  for(const phase of ['refresh','observeTrust'] as const){
    let clock=0;const f=setup(t,()=>clock);let busy=true,calls=0;
    t.mock.method(f.users,'refresh',async()=>{calls++;if(busy&&phase==='refresh')throw{errcode:5};});
    t.mock.method(f.users,'observeTrust',()=>{if(busy&&phase==='observeTrust')throw{errcode:262};});
    await f.controller.refresh();
    assert.equal(f.controller.configIssues().some(issue=>issue.code==='hooks_refresh_unavailable'),false);
    busy=false;await f.controller.refresh();
    assert.equal(calls,1);
    clock=30_000;await f.controller.refresh();
    assert.equal(calls,2);
    assert.equal(f.controller.configIssues().some(issue=>issue.code==='hooks_refresh_unavailable'),false);
  }
});

test('短暂锁冲突或单个配置读取成功不能撤销另一个真实用户记录故障',async t=>{
  let clock=0,mode:'invalid'|'busy'|'healthy'='invalid',calls=0;
  const f=setup(t,()=>clock);
  t.mock.method(f.users,'refresh',async()=>{
    calls++;
    if(mode==='invalid')throw Error('待补录记录无法解码');
    if(mode==='busy')throw{errcode:5};
  });
  await f.controller.refresh();
  const failure=()=>f.controller.configIssues().find(issue=>issue.code==='hooks_refresh_unavailable'&&issue.reason==='user_records_invalid');
  assert.ok(failure());
  clock=30_000;mode='busy';await f.controller.refresh();
  assert.ok(failure());
  mode='healthy';clock=60_000;await f.controller.refresh();
  assert.equal(calls,3);assert.equal(failure(),undefined);
});

test('长期锁竞争显示独立等待提示，完整巡检和观察都恢复后才撤销',async t=>{
  for(const phase of ['refresh','observeTrust'] as const){
    let clock=0,busy=true,calls=0;const f=setup(t,()=>clock);
    t.mock.method(f.users,'refresh',async()=>{calls++;if(busy&&phase==='refresh')throw{errcode:5};});
    t.mock.method(f.users,'observeTrust',()=>{if(busy&&phase==='observeTrust')throw{errcode:262};});
    await f.controller.refresh();clock=299_999;await f.controller.refresh();
    assert.equal(f.controller.configIssues().some(issue=>issue.code==='hooks_refresh_unavailable'),false);
    clock=300_000;await f.controller.refresh();
    const issue=f.controller.configIssues().find(issue=>issue.code==='hooks_refresh_unavailable');
    assert.equal(issue?.reason,'user_records_busy');assert.equal(calls,2);
    busy=false;clock=330_000;await f.controller.refresh();
    assert.equal(f.controller.configIssues().some(issue=>issue.code==='hooks_refresh_unavailable'),false);
  }
});

test('隔离记录按真实文件逐项提示，不覆盖健康窗口或变成账本损坏错误',async t=>{
  const f=setup(t);await f.controller.refresh();
  const file=path.join(f.home,'codex-user-hook-quarantine-isolated.json');f.quarantined.push(file);
  const issues=f.controller.configIssues(),issue=issues.find(issue=>issue.code==='hooks_refresh_unavailable');
  assert.equal(issue?.reason,'user_records_quarantined');assert.equal(issue?.file,file);
  assert.ok(issue&&'owner'in issue);assert.equal(issue.owner,'user');assert.equal(issue.tier,1);
  assert.ok(issues.some(issue=>issue.code==='hooks_restart_required'));
  assert.deepEqual(hookPairIssues([issue!]),[]);
  f.quarantined.length=0;
  assert.equal(f.controller.configIssues().some(issue=>issue.code==='hooks_refresh_unavailable'),false);
});
