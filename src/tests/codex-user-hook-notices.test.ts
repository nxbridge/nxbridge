import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {CodexHooks} from '../broker/lifecycle/codex-hooks.js';
import {hookPairIssues} from '../broker/pairing/pair-anomalies.js';
import {CodexHookTrust,type HookTrust} from '../hosts/codex/codex-hook-trust.js';
import type {CodexUserHookWindow} from '../hosts/codex/codex-user-hook-generations.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {fixture} from './support/broker-fixture.js';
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
  const seen:HookTrust[]=[];let value:HookTrust='required',restarts=0;
  const trust=new CodexHookTrust(async()=>value);
  const quarantined:string[]=[];
  const users={ledgerPath:path.join(f.home,'user-generations.db'),refresh:async()=>{},observeTrust:(_home:string,_cwd:string,state:HookTrust)=>{seen.push(state);},windows:()=>rows,liveWindows:()=>rows,quarantinedFiles:()=>quarantined};
  const controller=new CodexHooks(f.store,{...DEFAULT_CONFIG,codexHome:f.home},f.home,trust,{
    paused:()=>false,enabled:()=>true,afterPump:()=>undefined,autoRefresh:()=>false,servingBuildId:()=>undefined,inFlight:()=>false,
    endpoint:peer=>f.store.endpoint(peer.id),evidence:peer=>f.broker.pairAnomalies.evidence(peer),progress:()=>null,readiness:async()=>({ready:true}),
    restart:async()=>{restarts++;return{restarted:true};},changed:()=>{},track:()=>{},
  },clock,users);
  return{...f,controller,seen,users,rows,trust,quarantined,get restarts(){return restarts;},setTrust(state:HookTrust){value=state;writeFileSync(path.join(f.home,'config.toml'),state+'\n','utf8');}};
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

test('旧用户窗口分组不能遮住同配置其他成员的原生审批错误',async t=>{
  const f=setup(t);f.store.pair(f.c.id,f.x.id);f.setTrust('unknown');await f.controller.refresh();
  t.mock.method((f.broker as any).codexHooks,'configIssues',()=>f.controller.configIssues([f.x.id]));
  f.store.setSetting('pairIssues:'+f.x.id,{issues:[{kind:'hooks_trust_required',message:'原生审批仍然失败'}]});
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
  f.store.setSetting('pairIssues:'+f.x.id,{issues:[{kind:'hooks_restart_required',message:'当前原生代次仍在报错'}]});
  t.mock.method((f.broker as any).codexHooks,'configIssues',()=>[group]);
  const read=()=>(f.broker.status({host:'codex',sessionId:'x',callId:'native-generation-'+window.procStart}) as any).integrationIssues;
  assert.ok(read().some((issue:any)=>issue.code==='hooks_restart_required'&&issue.peerId===f.x.id));
  group.user_windows[0]!.certainty='confirmed';
  assert.equal(read().some((issue:any)=>issue.code==='hooks_restart_required'&&issue.peerId===f.x.id),false);
});

test('用户代次静态巡检限频且不因旧窗口长期启动原生信任检查',async t=>{
  let clock=0;
  const f=setup(t,()=>clock),refresh=t.mock.method(f.users,'refresh',async()=>{}),check=f.trust.check.bind(f.trust);
  const checks=t.mock.method(f.trust,'check',(home:string,cwd:string,options?:{refreshExpired?:boolean})=>check(home,cwd,options));
  await f.controller.refresh();await f.controller.refresh();
  assert.equal(refresh.mock.callCount(),1);
  clock=30_000;await f.controller.refresh();
  assert.equal(refresh.mock.callCount(),2);
  assert.ok(checks.mock.calls.every(call=>call.arguments[2]?.refreshExpired===false));
  f.store.updatePeer(f.rows[0]!.peerId,{name:'成员名称更新'});await f.controller.refresh();
  assert.equal(refresh.mock.callCount(),3);
});

test('用户窗口组显示登记时的配置目录写法',async t=>{
  const f=setup(t);
                               
  const display=f.home+path.sep+'.';
  const alias=f.store.register(registration('codex','alias-home',{cwd:f.home,endpoint:{mode:'embedded',address:'',epoch:'alias-home',pid:2147483003,procStart:'alias-home',configHome:display}}));
  if(process.platform==='win32')f.rows[0]!.configHome=f.home.toLowerCase();
  await f.controller.refresh();
  const issues=f.controller.configIssues([alias.id]),group=issues.find(issue=>issue.code==='hooks_restart_required')!;
  assert.equal(group.config_home,display);
  assert.equal(issues.find(issue=>issue.code==='hooks_trust_required')!.config_home,group.config_home);
  assert.ok(group.message.includes(display));
  assert.ok(group.user_windows[0]!.resume_command.includes(display));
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
