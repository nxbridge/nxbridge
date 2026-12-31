import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readdirSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {RoomFormationHosts} from '../broker/rooms/formation-hosts.js';
import {RoomFormationService} from '../broker/rooms/formation-service.js';
import {formationActivation,updateFormationActivation,holdRejectedFormationCreation} from '../broker/rooms/formation-activation.js';
import {RoomRuntime} from '../broker/rooms/runtime.js';
import {formatGlobalRoomRows} from '../integration/room-copy.js';
import {ownedCodexPolicy} from '../hosts/owned-launch-policy.js';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {PartnerProfiles} from '../broker/profiles/partner-profile.js';
import {captureFrozenProfile} from '../broker/profiles/frozen-profile.js';
import {restorableOwnedPartner} from '../broker/pairing/pair-restore.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {processIdentity} from '../process/process.js';
import {creationBootChanged,currentCreationBoot} from '../process/creation-boot.js';
import {beginNativeLaunch,forgetNativeOwnership,nativeOwnership,saveNativeOwnership,submitNativeLaunch} from '../process/owned-native.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {directoryKey} from '../shared/files.js';
import type {RoomFormationChoice,RoomFormationPlan} from '../shared/room-formation.js';
import type {Host,ModelProfile,Peer,PermissionClass} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {formationActivationKey} from '../storage/settings.js';
import {requireClaudeBypassConsent} from '../hosts/claude/claude-autonomy.js';
import {launchStatus} from '../hosts/host-launch.js';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {saveUserProfile} from './support/launch-profile.js';
import {overrideEnvironment} from './support/environment.js';

function setup(t:TestContext){
  const f=fixture(t,{agyBinary:process.execPath,agyRooms:true,partnerProfiles:{
    claude:{source:'host'},codex:{source:'host'},agy:{source:'host'}
  }}),home=f.broker.home,config=f.broker.config;
  const profiles=new PartnerProfiles(f.store,home,config),agy={previousProcessState:async()=> 'dead' as const},
    prepareMember=lifecycle(f.broker).prepareRoomMember.bind(lifecycle(f.broker));
  const hosts=new RoomFormationHosts({store:f.store,config,home,profiles,agy,prepareMember,
    launchHeld:(peer,activation)=>lifecycle(f.broker).roomLaunchHeld(peer,activation),activateAgy:()=>{},wake:()=>{}});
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

test('配置差异不永久停放组队预约，旧记录自动续接，原生明确拒绝仍保留',t=>{
  const f=setup(t),{peer}=f.reserve('codex'),entry=formationActivation(f.store,peer.id)!;
  for(const [code,nextAt] of [['profile_verification_failed',undefined],['recommended_model_unavailable',Number.MAX_SAFE_INTEGER],['model_not_supported',Number.MAX_SAFE_INTEGER],['-32602',Number.MAX_SAFE_INTEGER]] as const){
    holdRejectedFormationCreation(f.store,peer.id,entry,new BridgeError(code,'测试宿主结果'));
    assert.equal(formationActivation(f.store,peer.id)?.nextAt,nextAt,code);
  }
  f.store.setSetting(formationActivationKey(peer.id),{...formationActivation(f.store,peer.id)!,rejectionCode:undefined});
  f.store.updatePeer(peer.id,{launchFailure:{at:Date.now(),code:'profile_verification_failed',message:'旧版模型差异'}});
  assert.equal(formationActivation(f.store,peer.id)?.nextAt,undefined);
  holdRejectedFormationCreation(f.store,peer.id,entry,new BridgeError('model_not_supported','新的原生明确拒绝'));
  assert.equal(formationActivation(f.store,peer.id)?.nextAt,Number.MAX_SAFE_INTEGER,'新拒绝不能被旧版差异诊断重新放行');
  assert.equal(updateFormationActivation(f.store,peer.id,entry,'submitted',Number.MAX_SAFE_INTEGER),true);
  assert.equal(formationActivation(f.store,peer.id)?.state,'submitted');assert.equal(formationActivation(f.store,peer.id)?.nextAt,Number.MAX_SAFE_INTEGER,'创建结果未知仍保留提交围栏');
});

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
  assert.equal(policies.agy!.canCreate,false);
  assert.match(policies.agy!.creationIssue!.zh,/hosts\.agy\.binary.*missing/);
  assert.equal(policies.claude!.installed,true);
  assert.equal(policies.claude!.canCreate,false);
  assert.match(policies.claude!.creationIssue!.zh,/hosts\.claude\.binary/);
  f.config.agyCommand=[path.join(f.home,'wrapper'),'--token','禁止回显'];
  const command=f.hosts.policies(f.x).find(policy=>policy.host==='agy')!;
  assert.match(command.creationIssue!.zh,/hosts\.agy\.command.*wrapper/);
  assert.doesNotMatch(JSON.stringify(command),/禁止回显|hosts\.agy\.binary/);
  f.config.agyRooms=false;
  assert.equal(f.hosts.policies(f.c).find(policy=>policy.host==='agy')!.enabled,false);
});

test('旧登录目录不可用时，组队和诊断都指向配置目录，恢复后仍用原入口',t=>{
  const f=setup(t),directory=path.join(f.home,'旧登录');
  delete f.config.claudeHome;
  saveUserProfile(f.home,{id:'original',host:'claude',exe:process.execPath,version:'2.1.321',configHome:directory,
    cwd:f.x.cwd,sourceSession:'原窗口',sourcePid:1,sourceGeneration:'原代次',env:{},capturedAt:1,dropped:[]});
  const choose=()=>f.hosts.policies(f.x).find(value=>value.host==='claude')!;
  const policy=choose();
  assert.deepEqual([policy.installed,policy.canCreate,policy.creationReasonCode],[true,false,'launch_profile_missing']);
  const launches=launchStatus(f.home,f.config,f.x.cwd);
  const verdict=buildDoctorVerdict({launches,compatibility:{hosts:{claude:{status:'unavailable'}}}});
  const issue=verdict.issues.find(row=>row.code==='launch_selection_claude')!;
  assert.equal(issue.zh,policy.creationIssue!.zh);
  assert.ok(issue.zh.includes(directory)&&issue.en.includes('hosts.claude.home'));
  assert.doesNotMatch(JSON.stringify(verdict.issues),/hosts\.claude\.binary/);
  mkdirSync(directory);
  assert.equal(choose().canCreate,true);
});

type RestoreView={mode:string;restore:boolean;create:boolean;result:string;joined:boolean};

function archivedCodex(t:TestContext){
  const f=setup(t),{store,config,home,c,x}=f;
  config.agyRooms=false;
  config.implicit='on-demand';
  delete config.codexHome;
  const missing=path.join(home,'新建默认登录'),original=path.join(home,'原会话登录'),other=path.join(home,'另一个登录');
  saveUserProfile(home,{id:'default',host:'codex',exe:process.execPath,version:'0.167.1',configHome:missing,
    cwd:c.cwd,sourceSession:'default-window',sourcePid:1,sourceGeneration:'1',env:{},capturedAt:1,dropped:[]});
  store.updatePeer(x.id,{owner:'nxbridge',state:'offline'});
  store.deactivate(x.id);
  store.rooms.archive(store.rooms.create([c.id,x.id]).id);
  const runtimeId=randomUUID(),proofKey='managedLaunchProof:'+x.id;
  const recordSession=(configHome:string)=>{
    const file=path.join(configHome,'sessions',x.sessionId+'.jsonl');
    mkdirSync(path.dirname(file),{recursive:true});
    writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:x.sessionId,cwd:x.cwd}})+'\n','utf8');

    store.setSetting(proofKey,{sessionId:x.sessionId,runtimeId,configHome});
    return file;
  };
  const file=recordSession(original),{key,epoch}=store.bindings.current(c.id)!;
  const actor={host:c.host,memberId:c.id,sessionId:c.sessionId!,binding:{key,epoch},callId:'重组房间'},proof={source:'terminal'};
  let moveAtLock=false;
  const service=new RoomFormationService(store,{
    hosts:f.hosts,syncInventory:async()=>{},supportsRoom:()=>true,rulesAdopted:()=>true,
    authorizeNative:(_actor,value)=>assert.equal(value,proof),
    withRosterChange:async(_ids,work)=>{

      if(moveAtLock)recordSession(other);
      return work();
    },
    acceptDraft:()=>assert.fail('本次组队没有草稿'),rosterChanged:()=>{},
  });
  const {formation}=service;
  t.mock.method(f.codex,'routeExited',async()=>true);
  const ensure=t.mock.method(f.codex,'ensureEndpoint');
  let plan:RoomFormationPlan|undefined,choice:RoomFormationChoice|undefined,expectedHome=original;
  return async(event:string):Promise<RestoreView>=>{
    let result='';
    switch(event){
      case 'init':break;
      case 'choose':{
        const prepared=await service.prepare(actor);
        assert.ok('slots' in prepared);
        const form=await formation.claim(actor,prepared,proof);
        plan=form.plan;
        const slot=plan.slots.find(value=>value.host==='codex')!;
        assert.deepEqual(slot.candidates.map(value=>value.kind),['restore']);
        assert.ok(slot.status_text?.zh.includes(missing)&&slot.status_text.en.includes('hosts.codex.home'));
        choice={...form,selections:{[slot.slot_id]:slot.candidates[0]!.key}};
        break;
      }
      case 'refresh':plan=await formation.refresh(actor,plan!);choice=undefined;break;
      case 'historyGone':unlinkSync(file);break;
      case 'moveHome':recordSession(other);expectedHome=other;break;
      case 'repairDefault':mkdirSync(missing);break;
      case 'pinOther':mkdirSync(other);config.codexHome=other;break;
      case 'pinHome':config.codexHome=missing;break;
      case 'badProgram':config.codexBinary=path.join(home,'不存在的程序');break;
      case 'auto':case 'commit':case 'moveAtLock':{
        if(event==='moveAtLock'){moveAtLock=true;expectedHome=other;}
        try{
          const receipt=event==='auto'?await formation.commitAutomatic(actor,plan!):await formation.commit(actor,choice!,proof);
          const member=receipt.members.find(value=>value.host==='codex')!;
          assert.equal(member.member_id,x.id);
          result=member.kind;
        }catch(error){
          if(!(error instanceof BridgeError))throw error;
          result=error.code;
        }
        break;
      }
      default:assert.fail('未知恢复事件 '+event);
    }
    const slot=plan?.slots.find(value=>value.host==='codex'),kinds=slot?.candidates.map(value=>value.kind)??[];
    const room=store.cooperationFor(c.id);
    assert.equal(store.cooperationFor(x.id)?.id,room?.id);
    assert.equal(ensure.mock.callCount(),0);
    if(room){
      assert.equal(formationActivation(store,x.id)?.kind,'restore');
      assert.deepEqual(store.setting(proofKey),{sessionId:x.sessionId,runtimeId,configHome:original,
        configHomeKey:directoryKey(original),configHomeExplicit:true});
      f.hosts.poll(x.id);await f.hosts.drain();
      assert.deepEqual(ensure.mock.calls.map(({arguments:[,id,,session,home]})=>[id,session,home]),[[x.id,x.sessionId,original]]);
      assert.equal(formationActivation(store,x.id),undefined);
    }else{
      assert.equal(store.setting(formationActivationKey(x.id)),undefined);
      assert.deepEqual(store.setting(proofKey),{sessionId:x.sessionId,runtimeId,configHome:expectedHome});
    }
    assert.equal(f.codex.created.length,0);
    return{mode:slot?.mode??'',restore:kinds.includes('restore'),create:kinds.includes('new'),result,joined:!!room};
  };
}

for(const [name,frames] of modelTraces<RestoreView>('restoreChoice')){
  test('组队恢复原 Codex 会话和登录的逐帧回放 '+name,async t=>{
    const next=archivedCodex(t);
    for(const [index,{event,state}] of frames.entries())assert.deepEqual(await next(event),state,name+' '+index+' '+event);
  });
}

test('默认登录目录缺失时，组队只列出原登录中有本会话主记录的 Claude 分叉',async t=>{
  const {store,config,home,hosts,c,x}=setup(t);
  config.agyRooms=false;
  delete config.claudeHome;
  const missing=path.join(home,'新建默认登录'),original=path.join(home,'原会话登录');
  saveUserProfile(home,{id:'default',host:'claude',exe:process.execPath,version:'2.1.321',configHome:missing,
    cwd:x.cwd,sourceSession:'default-window',sourcePid:1,sourceGeneration:'1',env:{},capturedAt:1,dropped:[]});
  store.updatePeer(c.id,{state:'offline'});
  store.deactivate(c.id);
  const sessionId=randomUUID(),parentId=randomUUID(),peer=store.updatePeer(store.placeholder('claude',x.cwd).id,{
    kind:'fork',sessionId,parentId,state:'offline'
  });
  store.rooms.archive(store.rooms.create([x.id,peer.id]).id);
  const file=path.join(original,'projects','project',sessionId+'.jsonl'),key='managedLaunchProof:'+peer.id;
  mkdirSync(path.dirname(file),{recursive:true});
  const proof={sessionId,configHome:original,configHomeKey:directoryKey(original),configHomeExplicit:true};
  store.setSetting(key,proof);
  const {formation}=new RoomFormationService(store,{
    hosts,syncInventory:async()=>{},supportsRoom:()=>true,rulesAdopted:()=>true,
    authorizeNative:()=>assert.fail('本次只查看候选'),withRosterChange:async(_ids,work)=>work(),
    acceptDraft:()=>assert.fail('本次组队没有草稿'),rosterChanged:()=>{},
  });
  const actor={host:x.host,memberId:x.id,sessionId:x.sessionId!,callId:'重组房间'};
  const slot=(plan:RoomFormationPlan)=>plan.slots.find(value=>value.host==='claude')!;
  const inherited=JSON.stringify({type:'user',sessionId:parentId})+'\n'+JSON.stringify({type:'assistant',sessionId,isSidechain:true})+'\n';
  writeFileSync(file,inherited,'utf8');
  const initial=await formation.prepare(actor);
  assert.equal(slot(initial).mode,'unavailable','同名文件中的父会话和侧链不能证明分叉会话的身份');
  writeFileSync(file,inherited+JSON.stringify({type:'user',sessionId})+'\n','utf8');
  const restored=await formation.refresh(actor,initial),choice=slot(restored);
  assert.equal(choice.mode,'choose');
  assert.deepEqual(choice.candidates.map(value=>value.kind),['restore']);
  assert.ok(choice.status_text?.zh.includes(missing));
  store.setSetting(key,{...proof,configHomeKey:directoryKey(home)});
  assert.equal(slot(await formation.refresh(actor,restored)).mode,'unavailable','物理目录与启动记录不符');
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
    ...registration(host,'stale-native').endpoint,pid:2147483647,procStart:'1'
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
    complete:true,candidates:[],reasonCode:'history_unverified'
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
  assert.equal(f.profiles.verificationPending(custom),true);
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
  assert.deepEqual(await f.hosts.observe(input),{complete:true,candidates:[],reasonCode:'history_unverified'});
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
  assert.deepEqual(await f.hosts.observe(input),{complete:true,candidates:[],reasonCode:'history_unverified'});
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

test('Linux root 显式关闭时暂停首次创建，撤销覆盖后旧版阻塞成员恢复一次',{skip:process.platform!=='linux'},async t=>{
  const f=setup(t),{peer}=f.reserve('claude'),life=lifecycle(f.broker);
  t.after(overrideEnvironment({IS_SANDBOX:'0'}));
  t.mock.method(process as typeof process&{geteuid:()=>number},'geteuid',()=>0);
  const code='claude_bypass_root_env',original=f.claude.create.bind(f.claude);
  const create=t.mock.method(f.claude,'create',async(...args:Parameters<typeof original>)=>{
    requireClaudeBypassConsent(f.home,peer.cwd);return original(...args);
  });
  await assert.rejects(f.prepareMember(peer),{code});
  const held=formationActivation(f.store,peer.id)!;
  assert.equal(held.launchPark?.code,code);
  f.store.setSetting(formationActivationKey(peer.id),{...held,launchPark:undefined,nextAt:Date.now()-1});
  const poll=async()=>{f.hosts.poll();await f.hosts.drain();};
  writeFileSync(path.join(f.home,'settings.json'),JSON.stringify({skipDangerousModePermissionPrompt:true}),'utf8');
  await poll();assert.equal(formationActivation(f.store,peer.id)?.launchPark?.code,code);
  life.launchInputsChanged();await poll();await assert.rejects(f.prepareMember(peer),{code});
  assert.equal(create.mock.callCount(),1);assert.equal(f.claude.created.length,0);
  delete process.env.IS_SANDBOX;await poll();
  assert.equal(create.mock.callCount(),2);assert.equal(f.claude.created[0]?.id,peer.id);
  assert.equal(formationActivation(f.store,peer.id),undefined);assert.equal(f.store.peer(peer.id).launchFailure,undefined);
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

test('交接中断组队核验不覆盖原诊断或推进退避，下一次仍核验同一提交',async t=>{
  const f=setup(t),{peer}=f.reserve('codex'),entry=formationActivation(f.store,peer.id)!;
  const failure={at:Date.now(),code:'creation_evidence_missing',message:'等待原生回执'};
  f.store.updatePeer(peer.id,{launchFailure:failure});
  updateFormationActivation(f.store,peer.id,{...entry,verificationRound:1},'submitted',Date.now()-1,randomUUID());
  const before=formationActivation(f.store,peer.id);
  const verify=t.mock.method(lifecycle(f.broker),'reconcileUnregisteredCreation',async()=>{throw new BridgeError('handoff_retry','交接中');});
  for(let i=0;i<2;i++){f.hosts.poll();await f.hosts.drain();}
  assert.equal(verify.mock.callCount(),2);
  assert.deepEqual(formationActivation(f.store,peer.id),before);
  assert.deepEqual(f.store.peer(peer.id).launchFailure,failure);
  assert.equal(f.codex.created.length,0);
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
  for(const delay of [120_000,600_000,600_000]){
    const entry=formationActivation(f.store,peer.id)!;
    assert.equal(entry.state,'submitted');
    assert.equal(entry.nextAt,now+delay);
    const count=verify.mock.callCount();
    now+=delay-1;await pump();assert.equal(verify.mock.callCount(),count);
    now++;await pump();assert.equal(verify.mock.callCount(),count+1);
  }
});

test('Claude 缺少回执时启用五分钟诊断，迟到的同代回执仍能接回，待确认原文不重发',async t=>{
  const f=setup(t),{peer,origin,room}=f.reserve('claude'),manager=lifecycle(f.broker);
  const delivery=f.store.rooms.accept({roomId:room.id,senderId:origin.id,callId:'不确定',body:'已提交的消息',
    expectedRevision:f.store.rooms.room(room.id)!.revision,addressees:[{peerId:peer.id,replyRequired:false}]}).deliveries[0]!;
  assert.equal(f.store.rooms.claim(delivery,'old'),true);f.store.rooms.recoverRoomDeliveries();
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const read=()=>nativeOwnership(f.home,peer.id)!;
  t.after(()=>{if(read())forgetNativeOwnership(read());});
  const create=t.mock.method(f.claude,'create',async(_peer:Peer,_guard:unknown,_permission:unknown,beforeCreate:(scope:{runtimeId:string})=>void,
    authority:{reservation:string;guard:(id?:string)=>void})=>{
    const intent=await beginNativeLaunch(f.home,peer,f.home,{...authority,executable:'fixture'});
    beforeCreate({runtimeId:intent.id});authority.guard(intent.id);
    submitNativeLaunch(intent,'fixture');throw new BridgeError('claude_launch_unverified','没有启动回执');
  });
  const poll=async()=>{f.hosts.poll();await f.hosts.drain();};
  await poll();
  const start=now,submitted=read(),key='ownedClaudePolicy:'+peer.id;
  assert.equal(formationActivation(f.store,peer.id)?.creationRuntimeId,submitted.id);
  now+=30_000;await poll();
  assert.equal(f.store.peer(peer.id).launchFailure?.code,'creation_evidence_missing');
  now+=120_000;await poll();
  assert.equal(formationActivation(f.store,peer.id)?.nextAt,start+300_000);
  now=start+300_000;await poll();
  assert.equal(f.store.peer(peer.id).launchFailure?.code,'claude_creation_no_receipt');
  assert.equal(create.mock.callCount(),1);assert.deepEqual(read(),submitted);
  const sid=randomUUID(),target=await f.claude.discover(sid);
  saveNativeOwnership({...submitted,handle:'abc00001'});
  Object.assign(f.claude,{manualCopyRegistration:async()=>{
    saveNativeOwnership({...read(),phase:'bound',sessionId:sid,native:{pid:target!.endpoint.pid!,startedAt:target!.endpoint.procStart!}});
    return target;
  }});
  now+=600_000;await poll();
  assert.equal(create.mock.callCount(),1);
  assert.equal(f.store.peer(peer.id).sessionId,sid);assert.equal(formationActivation(f.store,peer.id),undefined);
  assert.equal(f.store.setting<{reservation:string}>(key)?.reservation,submitted.submission?.reservation);
  assert.equal(manager.ownedClaudeLaunchReady(f.store.peer(peer.id)),true);
  assert.equal(f.store.rooms.delivery(delivery)?.state,'unknown');assert.equal(f.store.rooms.delivery(delivery)?.attempts,1);
});

test('Claude 已登记预约且确实尚未提交，恢复只认同代凭据，并保留曾尝试过的原文',async t=>{
  const f=setup(t),{peer,origin,room}=f.reserve('claude'),entry=formationActivation(f.store,peer.id)!;
  const send=(name:string)=>f.store.rooms.accept({roomId:room.id,senderId:origin.id,callId:name,body:name,
    expectedRevision:f.store.rooms.room(room.id)!.revision,addressees:[{peerId:peer.id,replyRequired:false}]}).deliveries[0]!;
  const first=send('新消息'),attempted=send('曾领取后退回队列'),unknown=send('结果不明');
  assert.ok(f.store.rooms.claim(attempted,'old'));assert.ok(f.store.rooms.transition(attempted,'accepted'));
  assert.ok(f.store.rooms.claim(unknown,'old'));f.store.rooms.recoverRoomDeliveries();
  const reservation=randomUUID(),key='ownedClaudePolicy:'+peer.id;
  const prepared=await beginNativeLaunch(f.home,peer,f.home,{reservation,guard:()=>{},executable:'fixture'});
  t.after(()=>forgetNativeOwnership(prepared));
  f.store.setSetting(key,{reservation,sessionId:null,inboundAccept:true,creationRuntimeId:prepared.id});
  updateFormationActivation(f.store,peer.id,entry,'submitted',undefined,randomUUID());
  await assert.rejects(f.prepareMember(peer),{code:'creation_evidence_missing'});
  assert.equal(f.claude.created.length,0);
  updateFormationActivation(f.store,peer.id,entry,'submitted',undefined,prepared.id);
  await Promise.all([f.prepareMember(peer),f.prepareMember(peer)]);
  assert.equal(f.claude.created.length,1);assert.equal(f.store.rooms.delivery(unknown)?.state,'unknown');
  assert.equal(f.store.rooms.delivery(attempted)?.state,'held');assert.equal(f.store.rooms.delivery(first)?.attempts,0);
  assert.equal(formationActivation(f.store,peer.id),undefined);
});

test('旧版原生策略拒绝预约只在未创建时退避续接，暂停和未知提交都不放行',async t=>{
  const f=setup(t),{peer,room}=f.reserve('codex'),key=formationActivationKey(peer.id);
  const old={...formationActivation(f.store,peer.id)!,nextAt:Number.MAX_SAFE_INTEGER,rejectionCode:'autonomous_policy_unavailable'};
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  f.store.setSetting(key,{...old,state:'submitted'});
  const pump=async()=>{f.hosts.poll();await f.hosts.drain();};
  await pump();assert.equal(formationActivation(f.store,peer.id)?.nextAt,Number.MAX_SAFE_INTEGER);
  f.store.setSetting(key,old);
  await pump();assert.equal(formationActivation(f.store,peer.id)?.nextAt,now+30_000);
  f.store.rooms.setPaused(room.id,true);
  now+=30_000;await pump();
  assert.equal(f.store.rooms.room(room.id)?.paused,true);assert.equal(f.codex.created.length,0);
  f.store.rooms.setPaused(room.id,false);
  await pump();assert.equal(f.codex.created.length,1);
  assert.equal(f.codex.created[0]?.id,peer.id);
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

test('Claude 的实时模式决定房间新后台 Codex 的原生权限，Bash 单独放行不能授权',async t=>{
  for(const [reserved,current,reason] of [
    ['bypassPermissions','bypassPermissions',undefined],
    ['unknown','bypassPermissions','unverified_at_reservation'],
    ['bypassPermissions','unknown','unverified_at_launch'],
  ] as const){
    const f=setup(t);
    const observe=(mode:string,at:number)=>{
      const input=registration('claude','c',{permission:'bypass'});
      f.store.register({...input,endpoint:{...input.endpoint,configHome:f.home,
        nativePermission:{mode,permission:'bypass',modeObservedAt:at,observedAt:at},
        nativeDecision:{bash:'allow',observedAt:at}}});
    };
    observe(reserved,100);
    const {peer,room}=f.reserve('codex');
    observe(current,200);
    t.mock.method(f.codex,'create',async(_peer:Peer,_source:unknown,guard:()=>void,permission:PermissionClass,beforeCreate:()=>void)=>{
      guard();beforeCreate();
      const policy=ownedCodexPolicy(permission);
      assert.equal(policy.sandbox,reason?'workspace-write':'danger-full-access');
      assert.equal(policy.approvalPolicy,reason?'on-request':'never');
      assert.equal(policy.approvalsReviewer,reason?'auto_review':'user');
      return registration('codex','new-room-codex',{permission});
    });
    await f.prepareMember(peer);
    const status=f.broker.status() as any;
    const facts=status.peers.find((p:Peer)=>p.id===peer.id).permission_facts;
    assert.equal(facts.launch_restriction?.reason,reason);
    if(reason){
      const rows=formatGlobalRoomRows([{id:room.id,members:[{member_id:peer.id,host:'codex',name:'Codex'}]}],status.peers);
      assert.match(rows[0]!,/未能.*确认.*Claude.*自动审查/);
      f.store.updatePeer(peer.id,{sessionId:'other-session'});
      assert.equal(f.store.peer(peer.id).codexLaunchRestriction,undefined);
    }
  }
});

test('同一 Claude 窗口的旧登记不能以较新的 Bash 时间覆盖新模式或冲突的判定',t=>{
  const f=setup(t);
  const observe=(mode:string,permission:PermissionClass,modeObservedAt:number,observedAt:number,bash:'allow'|'deny')=>{
    const input=registration('claude','c',{permission});
    f.store.register({...input,endpoint:{...input.endpoint,configHome:f.home,
      nativePermission:{mode,permission,modeObservedAt,observedAt},nativeDecision:{bash,observedAt}}});
  };
  observe('default','prompting',200,200,'deny');
  observe('bypassPermissions','bypass',100,300,'allow');
  assert.equal(f.store.endpoint(f.c.id)?.nativePermission?.mode,'default');
  assert.equal(f.store.peer(f.c.id).permission,'prompting');
  observe('unknown','bypass',350,350,'allow');
  assert.equal(f.store.endpoint(f.c.id)?.nativePermission?.mode,'unknown');
  observe('bypassPermissions','bypass',400,401,'deny');
  const {peer}=f.reserve('codex');
  assert.equal(formationActivation(f.store,peer.id)?.permission,'unknown');
});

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
  assert.equal(f.store.peer(peer.id).codexLaunchRestriction,'permission_changed');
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

test('Gemini 首次选择的模型或强度被明确拒绝或结果未知时不暂停投递',t=>{
  const f=setup(t);
  for(const uncertain of [false,true]){
    const peer=f.store.placeholder('agy',f.c.cwd);
    f.profiles.set(peer,{model:'gemini-custom',effort:'high'});
    const current=f.store.updatePeer(peer.id,{sessionId:'session-'+uncertain});
    f.profiles.failed(current,new DeliveryError('-32602','隔离宿主拒绝设置',uncertain));
    assert.equal(f.profiles.view(current).delivery_held,false);
  }
});
