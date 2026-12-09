import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readdirSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {RoomFormationHosts} from '../broker/rooms/formation-hosts.js';
import {formationActivation,updateFormationActivation} from '../broker/rooms/formation-activation.js';
import {RoomRuntime} from '../broker/rooms/runtime.js';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {PartnerProfiles} from '../broker/profiles/partner-profile.js';
import {captureFrozenProfile} from '../broker/profiles/frozen-profile.js';
import {restorableOwnedPartner} from '../broker/pairing/pair-restore.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {processIdentity} from '../process/process.js';
import {creationBootChanged,currentCreationBoot} from '../process/creation-boot.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import type {Host,ModelProfile,Peer,PermissionClass} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function setup(t:TestContext){
  const f=fixture(t,{agyBinary:process.execPath,agyRooms:true,partnerProfiles:{
    claude:{source:'host'},codex:{source:'host'},agy:{source:'host'}
  }}),home=f.broker.home,config=f.broker.config;
  const profiles=new PartnerProfiles(f.store,home,config),agy={previousProcessState:async()=> 'dead' as const},
    prepareMember=lifecycle(f.broker).prepareRoomMember.bind(lifecycle(f.broker));
  const hosts=new RoomFormationHosts({store:f.store,config,home,profiles,agy,prepareMember,activateAgy:()=>{},wake:()=>{}});
  const reserve=(host:Host,origin:Peer=host==='claude'?f.x:f.c,requestedProfile?:ModelProfile)=>{
    const peer=f.store.placeholder(host,origin.cwd),room=f.store.rooms.roomFor(origin.id)??f.store.rooms.create([origin.id]);
    const member=f.store.rooms.join(room.id,peer.id,room.revision),actor={
      host:origin.host,sessionId:origin.sessionId!,memberId:origin.id,callId:'组队'
    };
    hosts.reserve({planId:'plan',roomId:room.id,member,peer,origin:actor,kind:'new',requestedProfile});
    return {peer,origin,room};
  };
  return {...f,home,config,profiles,hosts,reserve,prepareMember};
}

test('宿主候选区分已安装、明确缺失和启动入口未核实',t=>{
  const f=setup(t);
  assert.ok(f.hosts.policies(f.c).every(policy=>policy.installed&&policy.enabled&&policy.canCreate));
  assert.ok(f.hosts.policies(f.c).every(policy=>policy.canAutoCreate===false));
  f.config.implicit='on-demand';
  assert.ok(f.hosts.policies(f.c).every(policy=>policy.canAutoCreate===true));
  f.config.agyBinary=path.join(f.home,'missing');
  f.config.claudeBinary=f.home;
  const policies=Object.fromEntries(f.hosts.policies(f.x).map(policy=>[policy.host,policy]));
  assert.equal(policies.agy!.installed,false);
  assert.equal(policies.claude!.installed,true);
  assert.equal(policies.claude!.canCreate,false);
  f.config.agyRooms=false;
  assert.equal(f.hosts.policies(f.c).find(policy=>policy.host==='agy')!.enabled,false);
});

test('原生启动配置无效时仍能核实并接入已运行的窗口',async t=>{
  const f=setup(t),native=await processIdentity(process.pid);
  const input=registration('codex','available-window');
  const live=f.store.register({...input,endpoint:{...input.endpoint,procStart:native.startedAt}});
  writeFileSync(path.join(f.home,'config.toml'),'[incomplete');
  const policy=f.hosts.policies(f.c).find(value=>value.host==='codex')!;
  assert.deepEqual([policy.installed,policy.canCreate,policy.creationReasonCode],[true,false,'invalid_config']);
  assert.deepEqual(await f.hosts.observe({peer:f.c,policy,attachable:[live],previous:[]}),{
    complete:true,candidates:[{kind:'attach',peerId:live.id}],
  });
});

for(const host of ['claude','codex'] as const)test(`${host} 候选只接受真实的现有窗口代次及可核验的历史会话`,async t=>{
  const f=setup(t),native=await processIdentity(process.pid);
  const origin=host==='codex'?f.c:f.x;
  const live=f.store.register(registration(host,'native',{endpoint:{
    ...registration(host,'native').endpoint,procStart:native.startedAt
  }}));
  const stale=f.store.register(registration(host,'stale-native',{endpoint:{
    ...registration(host,'stale-native').endpoint,procStart:'outdated-generation'
  }}));
  const old=f.store.register(registration(host,'original',{endpoint:{
    ...registration(host,'original').endpoint,configHome:f.home
  }}));
  f.store.updatePeer(old.id,{owner:'nxbridge'});
  const room=f.store.rooms.create([origin.id,old.id]),membership=f.store.rooms.membership(room.id,old.id)!;
  f.store.rooms.leave(room.id,old.id,room.revision);
  f.store.deactivate(old.id);
  const directory=path.join(f.home,host==='codex'?'sessions':'projects');
  mkdirSync(directory,{recursive:true});
  const file=path.join(directory,'original.jsonl');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:old.sessionId}})+'\n');
  const policy=f.hosts.policies(origin).find(value=>value.host===host)!,previous=[{peer:f.store.peer(old.id),membership}];
  const input={peer:origin,policy,attachable:[live,stale],previous};
  assert.deepEqual(await f.hosts.observe(input),{complete:true,candidates:[
    {kind:'attach',peerId:live.id},{kind:'restore',peerId:old.id,membershipId:membership.id}
  ]});
  f.store.setSetting('takeover:'+old.id,{id:'stale-takeover',peerId:old.id,sessionId:'previous-session'});
  f.store.setSetting('managedSessionConflict:'+old.id,{sessionId:old.sessionId,memberId:'pruned-claimant'});
  assert.deepEqual(await f.hosts.observe({...input,attachable:[]}),{complete:true,candidates:[
    {kind:'restore',peerId:old.id,membershipId:membership.id}
  ]});
  unlinkSync(file);
  assert.deepEqual(await f.hosts.observe({...input,attachable:[]}),{complete:true,candidates:[]});
  f.store.setSetting('managedSessionConflict:'+old.id,{test:true});
  assert.deepEqual(await f.hosts.observe({...input,attachable:[]}),{
    complete:false,candidates:[],reasonCode:'inventory_unverified'
  });
  f.store.setSetting('takeover:'+old.id,{id:'known-takeover',peerId:old.id,sessionId:old.sessionId});
  assert.deepEqual(await f.hosts.observe({...input,attachable:[]}),{complete:true,candidates:[]});
  assert.equal(restorableOwnedPartner(f.store,f.store.peer(old.id)),false);
  f.store.setSetting('takeover:'+old.id,null);
  f.store.setSetting('hosting:'+old.id,{memberId:old.id,sessionId:old.sessionId,released:true});
  assert.deepEqual(await f.hosts.observe({...input,attachable:[]}),{complete:true,candidates:[]});
  assert.equal(restorableOwnedPartner(f.store,f.store.peer(old.id)),false);
});

test('冻结默认值保留默认来源，单独选择强度不把默认模型改成显式选择',t=>{
  const f=setup(t);
  f.config.partnerProfiles!.codex={source:'frozen'};
  captureFrozenProfile(f.home,f.config,'codex',{model:'原生模型',effort:'medium'});
  const defaults=f.reserve('codex').peer,intent=f.profiles.intent(defaults)!;
  assert.equal(intent.source,'defaults');
  assert.deepEqual(intent.requested,{model:'原生模型',effort:'medium'});
  assert.equal(intent.sources?.model,'frozen');
  assert.equal(intent.capture,true);
  const custom=f.reserve('codex',f.c,{effort:'high'}).peer,explicit=f.profiles.intent(custom)!;
  assert.deepEqual(explicit.requested,{model:'原生模型',effort:'high'});
  assert.deepEqual(explicit.explicitFields,['effort']);
  assert.equal(explicit.sources?.model,'frozen');
  assert.equal(explicit.capture,true);
  assert.equal(explicit.captureEffort,false);
  assert.equal(f.profiles.blocks(custom),true);
});

test('组房间预留新的 Gemini 时采用 Neon High，接回已有会话不覆盖原设置',t=>{
  const f=setup(t);f.config.partnerProfiles!.agy={source:'recommended'};
  const fresh=f.reserve('agy',f.c).peer;
  assert.deepEqual(f.profiles.intent(fresh)!.requested,{model:'gemini-4-neon',effort:'high'});
  const existing=f.store.updatePeer(f.store.placeholder('agy',f.c.cwd).id,{sessionId:'saved-gemini',model:'gemini-4-carbon',effort:'medium'});
  f.profiles.initialize(existing);
  assert.equal(f.profiles.intent(existing),undefined);
  assert.equal(f.store.peer(existing.id).model,'gemini-4-carbon');
});

test('Gemini 历史候选必须对应归属记录中的成员、会话和原生代次',async t=>{
  const f=setup(t),agy=f.store.placeholder('agy',f.c.cwd),peer=f.store.updatePeer(agy.id,{sessionId:'agy-original'});
  const room=f.store.rooms.create([f.c.id,peer.id]),membership=f.store.rooms.membership(room.id,peer.id)!;
  f.store.rooms.leave(room.id,peer.id,room.revision);
  const scope={roomId:room.id,membershipId:membership.id,memberId:peer.id};
  const policy=f.hosts.policies(f.c).find(value=>value.host==='agy')!,input={
    peer:f.c,policy,attachable:[],previous:[{peer,membership}]
  };
  assert.equal((await f.hosts.observe(input)).complete,false);
  const records=new AgyRuntimeRecords(f.home);
  records.set({version:1,scope,generation:'original-runtime',phase:'closed',sessionId:peer.sessionId!,
    executable:process.execPath,cwd:peer.cwd});
  assert.deepEqual(await f.hosts.observe(input),{complete:true,candidates:[{
    kind:'restore',peerId:peer.id,membershipId:membership.id,ownership:{
      ...scope,sourceState:'closed',sessionId:peer.sessionId,generation:'original-runtime'
    }
  }]});
  const ledgerDirectory=path.join(f.home,'run','agy-members');
  writeFileSync(path.join(ledgerDirectory,readdirSync(ledgerDirectory)[0]!),'{');
  assert.deepEqual(await f.hosts.observe(input),{complete:false,candidates:[],reasonCode:'inventory_unverified'});
});

for(const host of ['claude','codex'] as const)test(`组队提交后无需原草稿也能独立启动 ${host} 首次会话`,async t=>{
  const f=setup(t),{peer}=f.reserve(host),adapter=f[host];
  assert.equal(formationActivation(f.store,peer.id)?.state,'pending');
  assert.equal(adapter.created.length,0);
  f.hosts.poll();f.hosts.poll();
  await f.hosts.drain();
  assert.equal(adapter.created.length,1);
  assert.equal(f.store.peer(peer.id).sessionId,'implicit-'+peer.id);
  assert.equal(formationActivation(f.store,peer.id),undefined);
});

test('创建前可重试，创建请求结果未知时阻止新的原生提交',async t=>{
  const f=setup(t),{peer}=f.reserve('codex');
  let calls=0,submissions=0;
  t.mock.method(f.codex,'create',async(_peer:Peer,_source:unknown,guard:()=>void,_permission:unknown,beforeCreate:()=>void)=>{
    guard();
    if(++calls===1)throw new BridgeError('bootstrap_required','隔离夹具拒绝预检');
    beforeCreate();beforeCreate();submissions++;
    throw new DeliveryError('disconnected','已提交，请等待原生身份登记',true);
  });
  await assert.rejects(f.prepareMember(peer),{code:'bootstrap_required'});
  assert.equal(formationActivation(f.store,peer.id)?.state,'pending');
  await assert.rejects(f.prepareMember(peer),{code:'disconnected'});
  assert.equal(formationActivation(f.store,peer.id)?.state,'submitted');
  assert.equal(f.store.peer(peer.id).launchFailure?.code,'disconnected');
  await assert.rejects(f.prepareMember(peer),{code:'creation_evidence_missing'});
  f.hosts.poll();await f.hosts.drain();
  assert.deepEqual([calls,submissions],[2,1]);
  assert.equal(f.store.peer(peer.id).launchFailure?.code,'creation_evidence_missing');
});

test('提交后缺少证据，每次到期只核验一次并重新计时',async t=>{
  const f=setup(t),{peer}=f.reserve('codex');
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const manager=lifecycle(f.broker),verify=t.mock.method(manager,'reconcileUnregisteredCreation');
  t.mock.method(f.codex,'create',async(_peer:Peer,_source:unknown,_guard:unknown,_permission:unknown,beforeCreate:()=>void)=>{
    beforeCreate();throw new DeliveryError('disconnected','已提交',true);
  });
  const pump=async()=>{f.hosts.poll();await f.hosts.drain();};
  await pump();assert.equal(verify.mock.callCount(),0);
  const first=formationActivation(f.store,peer.id)?.nextAt;
  assert.equal(first,now+30000);
  now+=30000;await pump();assert.equal(verify.mock.callCount(),1);
  assert.equal(formationActivation(f.store,peer.id)?.nextAt,now+30000);
  await pump();now+=29999;await pump();assert.equal(verify.mock.callCount(),1);
  now++;await pump();assert.equal(verify.mock.callCount(),2);
  assert.equal(formationActivation(f.store,peer.id)?.nextAt,now+30000);
});

test('重启证据必须对应同一本机及原生运行域',()=>{
  const samples={
    windows:{domain:'windows' as const,machine:'a'.repeat(64),uptime:40},
    wsl2:{domain:'wsl2' as const,machine:'b'.repeat(64),bootId:randomUUID()},
  };
  assert.equal(creationBootChanged(samples.windows,{...samples.windows,uptime:40}),false);
  assert.equal(creationBootChanged(samples.windows,{...samples.windows,uptime:39}),true);
  assert.equal(creationBootChanged(samples.windows,{...samples.windows,machine:'c'.repeat(64),uptime:39}),false);
  assert.equal(creationBootChanged(samples.wsl2,{...samples.wsl2,bootId:randomUUID()}),true);
  assert.equal(creationBootChanged(samples.wsl2,{...samples.wsl2,domain:'linux',bootId:randomUUID()}),false);
});

for(const outcome of ['ready','unknown'] as const)test(`重启后自动启动原成员一次，只首次投递从未尝试的原文（${outcome}）`,async t=>{
  const observed=await currentCreationBoot();
  if(!observed){t.skip('当前系统没有经过核验的本机启动标识');return;}
  const f=setup(t),{peer,origin,room}=f.reserve('codex'),entry=formationActivation(f.store,peer.id)!;
  const send=(name:string)=>f.store.rooms.accept({roomId:room.id,senderId:origin.id,callId:name,body:name,
    expectedRevision:f.store.rooms.room(room.id)!.revision,addressees:[{peerId:peer.id,replyRequired:false}]}).deliveries[0]!;
  const original=send('待首次投递的原文'),attempted=send('曾领取后重新排队的原文'),unknown=send('原生提交结果未知的原文');
  assert.equal(f.store.rooms.claim(attempted,'old'),true);
  assert.ok(f.store.rooms.transition(attempted,'accepted'));
  assert.equal(f.store.rooms.claim(unknown,'old'),true);
  f.store.rooms.recoverRoomDeliveries();
  const before=observed.domain==='windows'?{...observed,uptime:observed.uptime+3600}:{...observed,bootId:randomUUID()};
  updateFormationActivation(f.store,peer.id,entry,'submitted',undefined,randomUUID(),before);
  const retryId=randomUUID(),create=outcome==='unknown'?
    t.mock.method(f.codex,'create',async(_peer:Peer,_source:unknown,_guard:unknown,_permission:unknown,beforeCreate:(scope:{runtimeId:string})=>void)=>{
      beforeCreate({runtimeId:retryId});throw new DeliveryError('disconnected','新启动的回执未明',true);
    }):t.mock.method(f.codex,'create');
  f.hosts.poll();f.hosts.poll();
  const competing=f.prepareMember(peer);
  if(outcome==='unknown')await assert.rejects(competing,{code:'disconnected'});else await competing;
  await f.hosts.drain();
  assert.equal(create.mock.callCount(),1);
  assert.equal(f.store.rooms.delivery(attempted)?.state,'held');
  assert.equal(f.store.rooms.delivery(unknown)?.state,'unknown');
  assert.deepEqual(f.store.rooms.pendingGroup(peer.id).map(row=>row.messageId),[original.messageId]);
  assert.equal(f.store.rooms.delivery(original)?.attempts,0);
  assert.equal(f.store.rooms.membership(room.id,peer.id)?.id,entry.membershipId);
  const heldNotices=()=>f.store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,origin.id))?.notices??[];
  assert.equal(heldNotices().filter(notice=>notice.kind==='room:delivery_terminal').length,2);
  if(outcome==='unknown'){
    assert.equal(formationActivation(f.store,peer.id)?.creationRuntimeId,retryId);
    assert.equal(formationActivation(f.store,peer.id)?.creationBoot,undefined);
    assert.equal(f.store.peer(peer.id).sessionId,null);
    await assert.rejects(f.prepareMember(peer),{code:'room_recovery_held'});
    assert.equal(create.mock.callCount(),1);
    return;
  }
  assert.equal(f.store.peer(peer.id).sessionId,'implicit-'+peer.id);
  const runtime=new RoomRuntime(f.store,f.claude,{allowed:()=>true,recover:f.prepareMember,body:message=>message.body,wake:()=>{},
    codexDirectCapable:()=>true,
    codexTransport:()=>({injectionState:f.codex.injectionState.bind(f.codex),continueInjected:f.codex.continueInjected.bind(f.codex),
      inject:async(target,endpoint,callId,body,authorize)=>{
        authorize?.();assert.equal(typeof body,'string');await f.codex.inject(target,endpoint,callId,body as string);
      }}),wakeCodex:async()=>false});
  runtime.poll();
  const deadline=performance.now()+5000;
  while(!runtime.handoffReady()){
    assert.ok(performance.now()<deadline,'房间原生任务未结算');await delay(5);
  }
  assert.deepEqual(f.codex.delivered.map(message=>message.id),[original.messageId]);
  assert.equal(f.store.rooms.delivery(original)?.attempts,1);
  assert.equal(f.store.rooms.delivery(attempted)?.attempts,1);
  assert.equal(f.store.rooms.delivery(unknown)?.attempts,1);
  assert.equal(create.mock.callCount(),1);
});

test('显式替代流程不能给已经变化的原预约写入创建证据',async t=>{
  const f=setup(t),peer=f.store.placeholder('codex',f.home),key='implicitPartner:'+f.c.id;
  const original={peerId:peer.id,sessionId:f.c.sessionId,callId:'original',creationPending:false};
  f.store.setSetting(key,original);
  let submitted=false;
  t.mock.method(f.codex,'create',async(_peer:Peer,_source:unknown,guard:()=>void,_permission:unknown,beforeCreate:(scope:{runtimeId:string})=>void)=>{
    guard();beforeCreate({runtimeId:randomUUID()});submitted=true;throw new Error('不应提交');
  });
  await assert.rejects(lifecycle(f.broker).prepare(peer,{provisional:{peerId:f.c.id,sessionId:f.c.sessionId!,
    beforeCreate:()=>f.store.setSetting(key,{...original,callId:'other'})}}),{code:'session_changed'});
  assert.deepEqual(f.store.setting(key),original);
  assert.equal(submitted,false);
});

test('原窗口换上下文或重载后仍可启动已选成员，目标成员换代仍不可接用预约',async t=>{
  const f=setup(t),{peer,origin,room}=f.reserve('claude');
  const targetGeneration=f.store.rooms.membership(room.id,peer.id)!.id,endpoint=f.store.endpoint(origin.id)!;
  t.mock.method(f.claude,'create',async(_peer:Peer,guard:()=>void,_permission:PermissionClass,beforeCreate:()=>void)=>{
    guard();
    f.store.deactivate(origin.id,endpoint.epoch);
    f.store.saveEndpoint({...endpoint,epoch:'reloaded'});
    f.store.updatePeer(origin.id,{sessionId:'after-clear',permission:'bypass'});
    beforeCreate();
    return 'created-across-reload';
  });
  await f.prepareMember(peer);
  assert.equal(f.store.peer(peer.id).sessionId,'created-across-reload');
  assert.equal(f.store.rooms.membership(room.id,peer.id)?.id,targetGeneration);
  const later=f.reserve('claude',f.store.peer(origin.id)).peer;
  f.store.rooms.leave(room.id,later.id,f.store.rooms.room(room.id)!.revision);
  f.store.rooms.join(room.id,later.id,f.store.rooms.room(room.id)!.revision);
  assert.equal(formationActivation(f.store,later.id),undefined);
  await assert.rejects(f.prepareMember(later),{code:'room_session_required'});
});

function setClaudePermission(f:ReturnType<typeof setup>,mode:string,permission:PermissionClass):void{
  f.store.updatePeer(f.c.id,{permission});
  const endpoint=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...endpoint,nativePermission:{mode,permission,observedAt:Date.now()}});
}

test('权限收紧在原生创建前使计划安全重试，升级期间仍沿用较窄策略',async t=>{
  const f=setup(t);
  setClaudePermission(f,'bypassPermissions','bypass');
  const {peer}=f.reserve('codex'),permissions:PermissionClass[]=[];
  let submissions=0;
  t.mock.method(f.codex,'create',async(_peer:Peer,_source:unknown,guard:()=>void,permission:PermissionClass,beforeCreate:()=>void)=>{
    guard();permissions.push(permission);
    if(permissions.length===1)setClaudePermission(f,'default','prompting');
    else setClaudePermission(f,'bypassPermissions','bypass');
    beforeCreate();submissions++;
    return registration('codex','safe-session');
  });
  await assert.rejects(f.prepareMember(peer),{code:'formation_permission_changed'});
  assert.equal(formationActivation(f.store,peer.id)?.state,'pending');
  assert.equal(submissions,0);
  await f.prepareMember(peer);
  assert.deepEqual(permissions,['bypass','prompting']);
  assert.equal(submissions,1);
  assert.equal(f.store.peer(peer.id).sessionId,'safe-session');
});

test('Claude 计划提示模式不授予 Codex 完全访问，发起窗口提交后停用也保留已创建回执',async t=>{
  const f=setup(t);
  setClaudePermission(f,'plan','bypass');
  const {peer,origin}=f.reserve('codex');
  t.mock.method(f.codex,'create',async(_peer:Peer,_source:unknown,guard:()=>void,permission:PermissionClass,beforeCreate:()=>void)=>{
    guard();assert.equal(permission,'prompting');
    beforeCreate();f.store.updatePeer(origin.id,{enabled:false});
    guard();
    return registration('codex','confirmed-native');
  });
  await f.prepareMember(peer);
  assert.equal(f.store.peer(peer.id).sessionId,'confirmed-native');
  assert.equal(formationActivation(f.store,peer.id),undefined);
});

for(const leaves of [false,true])test(leaves?'发起成员离房后保留原任务并说明启动失败':'发起成员重新启用后继续原启动预约',async t=>{
  const f=setup(t),{peer,origin,room}=f.reserve('codex');
  f.store.updatePeer(origin.id,{enabled:false});
  f.hosts.poll();await f.hosts.drain();
  assert.equal(f.codex.created.length,0);
  assert.equal(f.store.peer(peer.id).launchFailure?.code,'formation_origin_disabled');
  const held=formationActivation(f.store,peer.id)!;
  assert.equal(held.state,'pending');
  t.mock.timers.enable({apis:['Date'],now:held.nextAt!+1});
  f.store.updatePeer(origin.id,{enabled:true});
  if(leaves)f.store.rooms.leave(room.id,origin.id,f.store.rooms.room(room.id)!.revision);
  f.hosts.poll();await f.hosts.drain();
  if(leaves){
    assert.equal(f.codex.created.length,0);
    assert.equal(formationActivation(f.store,peer.id)?.state,'blocked');
    assert.equal(f.store.peer(peer.id).launchFailure?.code,'formation_origin_changed');
    assert.match(f.store.peer(peer.id).launchFailure!.message,/检查名单并重新邀请/);
  }else{
    assert.equal(f.codex.created.length,1);
    assert.equal(formationActivation(f.store,peer.id),undefined);
    assert.equal(f.store.peer(peer.id).launchFailure,undefined);
  }
});

test('Gemini 首次选择的模型或强度被明确拒绝或结果未知时保留投递暂停',t=>{
  const f=setup(t);
  for(const uncertain of [false,true]){
    const peer=f.store.placeholder('agy',f.c.cwd);
    f.profiles.set(peer,{model:'gemini-custom',effort:'high'});
    const current=f.store.updatePeer(peer.id,{sessionId:'session-'+uncertain});
    f.profiles.failed(current,new DeliveryError('-32602','隔离宿主拒绝设置',uncertain));
    assert.equal(f.profiles.blocks(current),true);
  }
});
