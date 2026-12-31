import test from 'node:test';
import { hostControlFailure } from '../hosts/host-control.js';
import assert from 'node:assert/strict';
import {fixture, lifecycle} from './support/broker-fixture.js';
import { temporary } from './support/temporary.js';
import { registration } from './support/registration.js';
import { PartnerProfiles, modelProfileSchema, codexProfileSchema, profileChangeFailure } from '../broker/profiles/partner-profile.js';
import type {PartnerProfileCoordination} from '../broker/profiles/coordination.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {DeliveryError} from '../shared/errors.js';
import {type Endpoint,type ModelProfile,type Peer} from '../types.js';
import { Store } from '../storage/store.js';
import { frozenProfileStatus, recommendedProfile } from '../broker/profiles/frozen-profile.js';
import { PROFILE_SOURCE_LABELS, formatGlobalStatus, formatStatus } from '../integration/mcp/presentation.js';
import { ownedCodexPolicy, startOwnedCodex } from '../hosts/owned-launch-policy.js';
import type { RpcClient } from '../ipc/rpc.js';
import { CodexAdapter } from '../hosts/codex/adapter.js';
import { ClaudeAdapter } from '../hosts/claude/adapter.js';
import { saveManagedRuntime } from '../hosts/managed-runtimes.js';
import { managedMarker } from '../install/installation.js';
import { randomUUID } from 'node:crypto';
import {atomicJson} from '../shared/files.js';
import { claudeChild, claudeChildFile, type ClaudeChildRecord } from '../hosts/claude/claude-child.js';
import { formatPartnerProfile } from '../app/commands/partner-profile-command.js';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { partnerProfileCommand } from '../app/commands/partner-profile-command.js';

const actor={host:'claude' as const,sessionId:'c',callId:'profile'};

test('Codex 档位接受原始非空字符串；CLI 仍校验参数和值',async()=>{
  for(const serviceTier of ['standard','default','fast','priority','flex','ultrafast',' Future-Tier/V2 ']){
    assert.deepEqual(codexProfileSchema.parse({serviceTier}),{serviceTier});
  }
  for(const serviceTier of ['',null,1])assert.equal(codexProfileSchema.safeParse({serviceTier}).success,false);
  await assert.rejects(partnerProfileCommand(['codex','--service-tier','']),{code:'invalid_arguments'});
  await assert.rejects(partnerProfileCommand(['claude','--service-tier','ultrafast']),{code:'invalid_arguments',message:/仅用于 Codex/});
});
function owned(t:Parameters<typeof fixture>[0]){
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready',model:'old',effort:'low'});
  const calls:ModelProfile[]=[];
  (f.codex as unknown as {setProfile:(peer:Peer,endpoint:Endpoint,profile:ModelProfile,guard:()=>void)=>Promise<ModelProfile>}).setProfile=async(peer,_endpoint,profile,guard)=>{guard();calls.push(profile);return{model:peer.model,effort:peer.effort,...profile};};
  return{...f,calls};
}

for(const role of ['issuer','target'] as const)test('仅原设置的发起者和目标资格有效时允许变更，离房方 '+role,async t=>{
  const f=owned(t),peer=f.store.peer(f.x.id),profiles=f.broker.profiles,rooms=f.store.rooms;
  const pair=f.store.pairFor(peer.id)!,other=f.store.register(registration('agy','profile-other'));
  const room=rooms.promotePair(pair.id,other.id,rooms.room(pair.id)!.revision);
  profiles.set(peer,{model:'old'},false,f.c);
  profiles.applied(peer,{model:'old',effort:'low'});
  const confirmed=profiles.intent(peer);
  const retained=()=>{
    const current=profiles.intent(peer);
    assert.equal(current?.status,'applied');assert.equal(current?.reference,true);
    assert.deepEqual(current?.requested,confirmed?.requested);
    assert.equal(current?.context,undefined);assert.equal(current?.authorization,undefined);
    assert.equal(current?.warnings,undefined);assert.deepEqual(profiles.requested(peer),{});
  };
  profiles.set(peer,{model:'pending'},false,f.c);
  profiles.set(peer,{effort:'high'},false,f.c);
  const pending=profiles.intent(peer),departing=role==='issuer'?f.c.id:peer.id;
  rooms.leave(room.id,other.id);rooms.setPaused(room.id,true);rooms.setPaused(room.id,false);
  assert.deepEqual(profiles.intent(peer),pending);
  assert.throws(()=>f.store.transaction(()=>{
    rooms.leave(room.id,departing);
    retained();
    throw Error('回滚离房');
  }),/回滚离房/);
  assert.deepEqual(profiles.intent(peer),pending);
  rooms.leave(room.id,departing);rooms.join(room.id,departing);
  await (f.broker as any).profileCoordination.apply(peer);
  retained();assert.deepEqual(f.calls,[]);
});

test('提交设置期间重入只留待核实记录，迟到的结果不会覆盖新资格',async t=>{
  const f=owned(t),peer=f.store.peer(f.x.id),profiles=f.broker.profiles,rooms=f.store.rooms;
  const pair=f.store.pairFor(peer.id)!;
  rooms.adoptPair(pair.id,rooms.room(pair.id)!.revision);
  profiles.set(peer,{model:'pending'},false,f.c);
  const authorization=profiles.intent(peer)?.authorization;
  (f.codex as any).setProfile=async()=>{
    f.calls.push({model:'pending'});
    rooms.leave(pair.id,peer.id);rooms.join(pair.id,peer.id);
    return{model:'pending'};
  };
  await (f.broker as any).profileCoordination.apply(peer);
  await (f.broker as any).profileCoordination.apply(peer);
  assert.equal(f.calls.length,1);assert.equal(profiles.intent(peer),undefined);
  assert.deepEqual(f.store.setting<{authorization:unknown}>('partnerProfileEvidence:'+peer.id)?.authorization,authorization);
  assert.equal(f.store.peer(peer.id).model,'old');
});

test('核对离房发起者的首笔写入，不让后续选择漏掉模型和强度',async t=>{
  const f=owned(t),peer=()=>f.store.peer(f.x.id),profiles=f.broker.profiles,rooms=f.store.rooms;
  const pair=f.store.pairFor(f.x.id)!,other=f.store.register(registration('agy','new-issuer'));
  const room=rooms.promotePair(pair.id,other.id,rooms.room(pair.id)!.revision);
  const adapter=f.codex as unknown as Pick<CodexAdapter,'setProfile'|'readProfile'>,original=adapter.setProfile;
  const sync=()=> (f.broker as any).profileCoordination.synchronize(f.x.id);
  profiles.set(peer(),{model:'first'},false,f.c);
  adapter.setProfile=async(_peer,_endpoint,profile,_guard,options)=>{
    options?.beforeSubmit?.();rooms.leave(room.id,f.c.id);return profile;
  };
  await sync();
  assert.ok(profiles.evidence(peer()));assert.equal(profiles.intent(peer()),undefined);
  const next={model:'second',effort:'high',serviceTier:'fast'};
  profiles.set(peer(),next,false,other);
  adapter.setProfile=original;adapter.readProfile=async()=>({model:'first'});
  await sync();
  assert.equal(profiles.evidence(peer()),undefined);assert.equal(profiles.intent(peer())?.context,undefined);
  assert.deepEqual(f.calls,[]);await sync();assert.deepEqual(f.calls,[next]);
});

for(const leaving of ['原发起者','后继发起者'] as const)test('同一成员的在途写入和后继选择分别按发起者撤销 '+leaving,async t=>{
  const f=owned(t),peer=()=>f.store.peer(f.x.id),profiles=f.broker.profiles,rooms=f.store.rooms;
  const pair=f.store.pairFor(f.x.id)!,other=f.store.register(registration('agy','second-issuer'));
  const room=rooms.promotePair(pair.id,other.id,rooms.room(pair.id)!.revision);
  const adapter=f.codex as unknown as Pick<CodexAdapter,'setProfile'|'readProfile'>;
  const coordination=(f.broker as unknown as {profileCoordination:PartnerProfileCoordination}).profileCoordination;
  const first={model:'first'},next={model:'second',effort:'high'},calls:ModelProfile[]=[];
  adapter.setProfile=async(_peer,_endpoint,profile,guard,options)=>{
    guard();options?.beforeSubmit?.();calls.push(profile);
    if(calls.length===1){
      profiles.set(peer(),next,false,other);
      rooms.leave(room.id,leaving==='原发起者'?f.c.id:other.id);
    }
    return profile;
  };
  adapter.readProfile=async()=>first;
  profiles.set(peer(),first,false,f.c);
  const sync=()=>coordination.synchronize(f.x.id);
  await sync();
  if(leaving==='原发起者'){
    assert.equal(peer().model,'old');
    assert.deepEqual(profiles.evidence(peer())?.requested,first);
    assert.equal(profiles.evidence(peer())?.queued,undefined);
    assert.equal(profiles.intent(peer())?.queued?.authorization?.issuer?.id,other.id);
    await sync();
    assert.equal(profiles.evidence(peer()),undefined);
    assert.deepEqual(profiles.intent(peer())?.queued?.requested,next);
    await sync();await sync();
    assert.deepEqual(calls,[first,next]);
    assert.deepEqual(profiles.requested(peer()),next);
  }else{
    assert.equal(profiles.intent(peer())?.queued,undefined);
    assert.equal(profiles.evidence(peer()),undefined);
    assert.equal(peer().model,first.model);
    assert.deepEqual(calls,[first]);
  }
  assert.equal(profiles.intent(peer())?.status,'applied');
});

test('成员设置告警仅对已选定的当前成员可见，清除后下一次查询立即生效',t=>{
  const f=owned(t),saved={requested:{},status:'applied',source:'defaults',at:1,warnings:['档位暂不可用']};
  f.store.setSetting('partnerProfile:deleted',saved);
  f.store.setSetting('partnerProfile:'+f.x.id,saved);
  assert.deepEqual(f.broker.profiles.warnings(),[]);
  assert.deepEqual(f.broker.profiles.warnings([f.store.peer(f.x.id)]),[f.x.id+'：档位暂不可用']);
  f.store.setSetting('partnerProfile:'+f.x.id,null);
  assert.deepEqual(f.broker.profiles.warnings(),[]);
});

test('Gemini 未核实设置持久显示未知并停止重复设置，完整正向观测才能确认生效',t=>{
  const f=owned(t),peer=f.store.updatePeer(f.store.placeholder('agy',f.c.cwd).id,
    {sessionId:'known-agy-session',state:'ready',model:'gemini-a',effort:'low'}),profiles=f.broker.profiles;
  profiles.set(peer,{model:'gemini-b',effort:'high'});
  profiles.failed(peer,Object.assign(new DeliveryError('agy_profile_unverified','模型目录尚未核实',true),{phase:'prepare'}));
  assert.equal(profiles.intent(peer)?.status,'unknown');
  f.store.setSetting('partnerProfile:'+peer.id,{...profiles.intent(peer),status:'failed',blocked:true,failedAt:1});
  const reloaded=new PartnerProfiles(f.store,f.broker.home,f.broker.config),view=reloaded.view(peer);
  assert.equal(view.status,'unknown');assert.equal(view.delivery_held,false);assert.equal(view.verification_pending,false);
  assert.equal(reloaded.needsReconciliation(peer,reloaded.intent(peer)!),true);
  assert.ok(view.unknown_at!==undefined&&view.unknown_at>=view.at!);
  assert.match(formatPartnerProfile({host:'agy',...view}),/尚未确认生效/);
  assert.doesNotMatch(formatPartnerProfile({host:'agy',...view}),/已生效|修改失败|暂停/);
  reloaded.observed(peer,{model:'gemini-a',effort:'low'});assert.equal(reloaded.intent(peer)?.status,'unknown');
  reloaded.observed(peer,{model:'gemini-b'});assert.equal(reloaded.intent(peer)?.status,'unknown');
  reloaded.modelObserved(f.store.updatePeer(peer.id,{model:'gemini-b',effort:'high'}),'gemini-b');
  assert.equal(reloaded.intent(peer)?.status,'applied');
  assert.equal(reloaded.intent(peer)?.error,undefined);
});

test('实际模型来源跨排队和拒绝保留，旧模型观测不借用新选择的来源',t=>{
  const f=owned(t),peer=f.store.peer(f.x.id),profiles=f.broker.profiles,key='partnerProfile:'+peer.id;
  f.store.setSetting(key,{requested:{model:'old',effort:'low'},sources:{model:'recommended',effort:'recommended'},source:'defaults',status:'applied',at:1,sessionId:peer.sessionId});
  assert.equal(profiles.intent(peer)?.observedModel,undefined);assert.equal(profiles.effectiveModelSource(f.store.peer(peer.id)),'recommended');
  profiles.set(f.store.peer(peer.id),{model:'next'});profiles.modelObserved(f.store.peer(peer.id),'old');
  assert.equal(profiles.intent(peer)?.status,'pending');assert.equal(profiles.effectiveModelSource(f.store.peer(peer.id)),'recommended');
  assert.equal(profiles.modelSelectionProtected(peer),true);assert.equal(profiles.requested(peer).model,'next');
  profiles.failed(peer,new DeliveryError('profile_change_unsupported','隔离模型拒绝',false));
  const reloaded=new PartnerProfiles(f.store,f.broker.home,f.broker.config);
  assert.equal(reloaded.effectiveModelSource(f.store.peer(peer.id)),'recommended');assert.equal(reloaded.modelSelectionProtected(peer),true);
  assert.equal(reloaded.requested(peer).model,'next');
  const drifted=f.store.updatePeer(peer.id,{model:'unselected-model'});
  assert.equal(reloaded.effectiveModelSource(drifted),undefined,'同一会话的模型变化也不能继承旧值的来源');
  reloaded.modelObserved(drifted,'unselected-model');assert.equal(reloaded.effectiveModelSource(drifted),undefined);
  f.store.updatePeer(peer.id,{model:'old'});
  const moved=f.store.updatePeer(peer.id,{sessionId:'replacement-session'});
  assert.equal(reloaded.effectiveModelSource(moved),undefined,'来源不能跨原生会话继承');
  f.store.setSetting(key,{requested:{model:'next'},sources:{model:'explicit'},source:'explicit',status:'pending',at:2});
  reloaded.modelObserved(moved,'old');assert.equal(reloaded.effectiveModelSource(moved),undefined,'缺少旧模型来源证据时不能猜测 host 或 explicit');
  f.store.setSetting(key,{requested:{model:'old'},sources:{model:'recommended'},source:'defaults',status:'applied',at:3,sessionId:moved.sessionId});
  reloaded.set(moved,{},true);assert.equal(reloaded.effectiveModelSource(moved),'recommended','reset 先保留旧版已核验的模型来源');
  reloaded.modelObserved(moved,'old');assert.equal(reloaded.effectiveModelSource(moved),'recommended','宿主默认值的观测不覆盖同一已证明来源');
});

test('模型选择保护只读当前模型意图，显式配置和冻结选择在排队或拒绝后仍保护',t=>{
  const f=owned(t),peer=f.store.peer(f.x.id),profiles=f.broker.profiles,key='partnerProfile:'+peer.id;
  for(const source of ['explicit','config','frozen'] as const)for(const status of ['pending','failed','applied'] as const){
    f.store.setSetting(key,{requested:{model:'next'},sources:{model:source},source:'defaults',status,at:1});
    assert.equal(profiles.modelSelectionProtected(peer),true,source+':'+status);
  }
  for(const source of ['host','recommended'] as const){
    f.store.setSetting(key,{requested:{model:'next'},sources:{model:source},source:'defaults',status:'pending',at:1});
    assert.equal(profiles.modelSelectionProtected(peer),false);
  }
  f.store.setSetting(key,{requested:{effort:'high'},sources:{effort:'explicit'},source:'explicit',status:'pending',at:1});
  assert.equal(profiles.modelSelectionProtected(peer),false);
});

test('原有 flex 持久选择保留请求及字段来源，并按原值提交',async t=>{
  const f=owned(t);f.store.updatePeer(f.x.id,{serviceTier:'flex'});const peer=f.store.peer(f.x.id);
  const selected={model:'chosen',effort:'high',serviceTier:'flex'};
  const saved={requested:selected,resolved:selected,sources:{model:'explicit',effort:'explicit',serviceTier:'explicit'},explicitFields:['model','effort','serviceTier'],source:'explicit',status:'pending',at:1,sessionId:peer.sessionId};
  f.store.setSetting('partnerProfile:'+peer.id,saved);
  assert.deepEqual(f.broker.profiles.intent(peer),saved);
  await (f.broker as any).profileCoordination.apply(peer);
  assert.deepEqual(f.calls,[selected]);
  const view=f.broker.profiles.view(f.store.peer(peer.id));
  assert.ok('requested' in view);
  assert.deepEqual(view.requested,selected);assert.deepEqual(view.effective,selected);
  assert.equal(view.status,'applied');assert.equal(view.delivery_held,false);assert.equal(view.tier_notice,undefined);
});

test('待提交的档位不会被旧档位或无档位的观察提前标为已提交',async t=>{
  const f=owned(t),address=f.store.endpoint(f.x.id)!.address,session=f.store.peer(f.x.id).sessionId!;
  f.store.updatePeer(f.x.id,{state:'busy',serviceTier:'standard'});
  const selected={model:'old',effort:'low',serviceTier:'ultrafast'};
  const pending=await f.broker.dispatch('partner.profile',{actor,action:'set',...selected}) as any;
  assert.equal(pending.status,'pending');
  for(const serviceTier of ['standard',null]){
    f.codex.emit('profile',session,{model:'old',effort:'low',serviceTier},address);
    const view=f.broker.profiles.view(f.store.peer(f.x.id));
    assert.equal(view.status,'pending');assert.equal(view.delivery_held,false);assert.equal(view.tier_notice,undefined);
    assert.equal(view.effective.serviceTier,serviceTier);
    assert.deepEqual(view.requested,selected);assert.equal(f.calls.length,0);
  }
  await (f.broker as any).profileCoordination.apply(f.store.updatePeer(f.x.id,{state:'ready'}));
  assert.deepEqual(f.calls,[selected]);assert.equal(f.broker.profiles.verificationPending(f.store.peer(f.x.id)),false);
});

test('档位单独排队时仍可取件，已核验的模型和强度随会话保留',async t=>{
  const f=owned(t),peer=()=>f.store.peer(f.x.id),profile={model:'old',effort:'low',serviceTier:'fast'};
  await f.broker.dispatch('partner.profile',{actor,action:'set',...profile});
  f.store.updatePeer(f.x.id,{state:'busy'});
  const pending=await f.broker.dispatch('partner.profile',{actor,action:'set',serviceTier:'standard'}) as any;
  assert.equal(pending.status,'pending');assert.equal(pending.delivery_held,false);
  assert.deepEqual(pending.requested,{...profile,serviceTier:'standard'});assert.equal(f.calls.length,1);
  const message=f.store.accept(f.store.pairFor(f.x.id)!,f.c,'忙碌时仍可取件','tier-pending-pickup');
  const received=f.broker.receive({host:'codex',sessionId:peer().sessionId!,callId:'tier-pending-receive'}) as any;
  assert.equal(received.status,'received');assert.equal(received.messages[0].message_id,message.id);

  const reloaded=new PartnerProfiles(f.store,f.c.cwd,f.broker.config);
  assert.equal(reloaded.verificationPending(peer()),false);
  const endpoint=f.store.endpoint(f.x.id)!;
  f.store.deactivate(f.x.id);f.store.saveEndpoint({...endpoint,epoch:'new-native'});
  assert.equal(reloaded.verificationPending(peer()),true,'新宿主先核验原来的模型和强度');
  reloaded.observed(peer(),{serviceTier:'fast'});assert.equal(reloaded.verificationPending(peer()),true);
  reloaded.observed(peer(),profile);
  assert.equal(reloaded.verificationPending(peer()),false);assert.equal(reloaded.intent(peer())?.status,'pending');
  f.store.updatePeer(f.x.id,{effort:'high'});
  assert.equal(reloaded.verificationPending(peer()),true,'已有强度偏离仍显示待核对');
  f.store.updatePeer(f.x.id,{effort:'low',state:'ready'});
  await (f.broker as any).profileCoordination.apply(peer());
  assert.deepEqual(f.calls,[profile,{serviceTier:'standard'}]);
  assert.equal(reloaded.view(peer()).status,'applied');assert.equal(reloaded.verificationPending(peer()),false);
});

test('档位单独切换回执不明时继续投递，后续只读核对保留实际档位',async t=>{
  const f=owned(t),peer=()=>f.store.peer(f.x.id);
  const selected={model:'old',effort:'low',serviceTier:'fast'};
  await f.broker.dispatch('partner.profile',{actor,action:'set',...selected});
  let reads=0;
  (f.codex as any).setProfile=async(_peer:Peer,_endpoint:Endpoint,profile:ModelProfile)=>{
    assert.deepEqual(profile,{serviceTier:'standard'});
    throw profileChangeFailure(new DeliveryError('timeout','档位回执不明'),true);
  };
  (f.codex as any).readProfile=async()=>{reads++;return selected;};
  const failed=await f.broker.dispatch('partner.profile',{actor,action:'set',serviceTier:'standard'}) as any;
  assert.equal(failed.status,'unknown');assert.equal(failed.delivery_held,false);assert.equal(failed.error.code,'timeout');
  await (f.broker as any).profileCoordination.reconcile(peer());
  const actual=f.broker.profiles.view(peer());
  assert.equal(reads,1);assert.equal(actual.delivery_held,false);assert.equal(actual.tier_notice?.reported,'fast');
});

test('仅档位的持久选择在创建、失败和更换宿主时均不等待设置核验',t=>{
  const f=owned(t),pending=f.store.placeholder('codex',f.c.cwd);
  f.broker.config.partnerProfiles={codex:{source:'host'}};
  f.broker.profiles.set(pending,{serviceTier:'standard'});
  assert.deepEqual(f.broker.profiles.requested(pending),{serviceTier:'standard'});
  assert.equal(f.broker.profiles.verificationPending(pending),false);
  const peer=f.store.peer(f.x.id);
  f.broker.profiles.set(peer,{serviceTier:'standard'});
  assert.equal(f.broker.profiles.verificationPending(peer),false);
  f.broker.profiles.failed(peer,profileChangeFailure(new DeliveryError('timeout','档位回执不明'),true));
  assert.equal(f.broker.profiles.verificationPending(peer),false);
  f.broker.profiles.observed(peer,{serviceTier:'default'});
  assert.equal(f.broker.profiles.view(peer).status,'applied');
  const endpoint=f.store.endpoint(peer.id)!;
  f.store.deactivate(peer.id);f.store.saveEndpoint({...endpoint,epoch:'new-native'});
  assert.equal(f.broker.profiles.verificationPending(peer),false);
});

test('Codex 已接收的档位差异只提示，模型和推理强度偏离也继续投递',async t=>{
  const f=owned(t),session=f.store.peer(f.x.id).sessionId!,address=f.store.endpoint(f.x.id)!.address;
  f.store.updatePeer(f.x.id,{serviceTier:'standard'});
  const selected={model:'chosen',effort:'high',serviceTier:'ultrafast'};
  const different='服务档位：要求 ultrafast，Codex 报告 flex',missing='服务档位：要求 ultrafast，Codex 未报告实际档位';
  for(const [reported,message] of [['flex',different],[null,missing]] as const){
    (f.codex as any).setProfile=async()=>({...selected,serviceTier:reported});
    const result=await f.broker.dispatch('partner.profile',{actor,action:'set',...selected}) as any;
    assert.equal(result.status,'applied');assert.equal(result.delivery_held,false);
    assert.deepEqual(result.requested,selected);assert.deepEqual(result.effective,{...selected,serviceTier:reported});
    assert.deepEqual(result.tier_notice,{requested:'ultrafast',reported,message});
    assert.ok(formatPartnerProfile(result).includes(message));
  }
  f.codex.emit('profile',session,{serviceTier:'flex'},address);
  const view=()=>f.broker.profiles.view(f.store.peer(f.x.id));
  assert.equal(view().status,'applied');assert.equal(view().delivery_held,false);
  assert.deepEqual(view().tier_notice,{requested:'ultrafast',reported:'flex',message:different});
  assert.deepEqual(f.broker.profiles.requested(f.store.peer(f.x.id)),selected);
  f.codex.emit('profile',session,{serviceTier:'ultrafast'},address);
  assert.equal(view().effective.serviceTier,null);
  assert.equal(view().tier_notice?.saved,'ultrafast');
  assert.match(view().tier_notice!.message,/服务档位设为 ultrafast，Codex 还没确认/);
  const status=f.broker.status() as any;
  assert.equal(status.peers.find((p:Peer)=>p.id===f.x.id).serviceTier,null);
  assert.match(formatGlobalStatus(status),/还没确认实际在用哪个档位/);
  const member={member_id:f.x.id,host:'codex',partner_profile:view()};
  assert.match(formatStatus({room:{kind:'room'},members:[member]}),/还没确认实际在用哪个档位/);
  f.codex.emit('profile',session,{serviceTier:'future-tier'},address);
  assert.equal(view().tier_notice?.saved,'future-tier');
  assert.match(view().tier_notice!.message,/要求 ultrafast，Codex 记下的是 future-tier/);
  f.codex.emit('profile',session,{effort:'low'},address);
  assert.equal(view().status,'applied');assert.equal(view().delivery_held,false);
});

test('后台和显式查询都可补全迟到的档位，不能覆盖新的选择或重发设置',async t=>{
  const f=owned(t),peer=()=>f.store.peer(f.x.id),profiles=f.broker.profiles;
  const missing=()=>{
    profiles.set(peer(),{serviceTier:'future'});
    profiles.applied(peer(),{serviceTier:null});
  };
  missing();
  (f.codex as any).publishedTier=async()=> 'native-saved';
  await (f.broker as any).profileCoordination.synchronize(f.x.id);
  assert.equal(profiles.view(peer()).tier_notice?.saved,'native-saved');
  missing();
  const get=()=>f.broker.dispatch('partner.profile',{actor,action:'get'}) as Promise<any>;
  assert.equal((await get()).tier_notice.saved,'native-saved');
  missing();
  (f.codex as any).publishedTier=async()=>{profiles.set(peer(),{serviceTier:'fast'});return 'old';};
  const newer=await get();
  assert.equal(newer.status,'pending');assert.equal(newer.requested.serviceTier,'fast');
  assert.equal(peer().serviceTier,null);assert.deepEqual(f.calls,[]);
});

test('Codex 档位别名在回读时等价，不产生差异提示',t=>{
  const f=owned(t),peer=f.store.peer(f.x.id);
  for(const [requested,reported] of [['fast','priority'],['priority','fast'],['standard','default'],['default','standard']] as const){
    f.broker.profiles.set(peer,{serviceTier:requested});
    const current=f.store.updatePeer(peer.id,{serviceTier:reported});
    f.broker.profiles.observed(current,{serviceTier:reported});
    const view=f.broker.profiles.view(current);
    assert.equal(view.status,'applied');assert.equal(view.delivery_held,false);assert.equal(view.tier_notice,undefined);
    assert.equal(view.requested?.serviceTier,requested);
  }
});

test('搭档设置在空闲时核验生效，观察事件不覆盖持久选择；reset 保持当前会话设置',async t=>{
  const f=owned(t),before=f.store.peer(f.x.id).sessionId;
  const result=await f.broker.dispatch('partner.profile',{actor,action:'set',model:'chosen',effort:'high'}) as any;
  assert.equal(result.status,'applied');assert.deepEqual(result.effective,{model:'chosen',effort:'high'});assert.equal(f.store.peer(f.x.id).sessionId,before);
  f.codex.emit('profile',before,{model:'observed',effort:'low'},f.store.endpoint(f.x.id)!.address);
  assert.deepEqual(f.broker.profiles.requested(f.store.peer(f.x.id)),{model:'chosen',effort:'high'});
  f.broker.config.partnerProfiles={codex:{model:'default-now',effort:'medium'}};
  const reset=await f.broker.dispatch('partner.profile',{actor,action:'reset'}) as any;
  assert.equal(reset.status,'applied');assert.deepEqual(reset.requested,{});assert.equal(f.calls.length,1);assert.equal(reset.effective.model,'observed');
});

test('忙碌及等待人工时保存选择，不中断；安全空闲点一次应用',async t=>{
  const f=owned(t);f.store.updatePeer(f.x.id,{state:'busy'});
  const result=await f.broker.dispatch('partner.profile',{actor,action:'set',model:'next'}) as any;
  assert.equal(result.status,'pending');assert.equal(f.calls.length,0);assert.equal(f.broker.profiles.verificationPending(f.store.peer(f.x.id)),true);
  f.store.updatePeer(f.x.id,{state:'needsHuman'});
  await (f.broker as any).profileCoordination.apply(f.store.peer(f.x.id));assert.equal(f.calls.length,0);
  f.store.updatePeer(f.x.id,{state:'ready'});
  await (f.broker as any).profileCoordination.apply(f.store.peer(f.x.id));
  assert.equal(f.calls.length,1);assert.equal(f.broker.profiles.view(f.store.peer(f.x.id)).status,'applied');assert.equal(f.broker.profiles.verificationPending(f.store.peer(f.x.id)),false);
});

test('待生效的模型选择不妨碍忙碌轮次取件，接管后保留同次取件结果',t=>{
  const f=owned(t),pair=f.store.pairFor(f.x.id)!,message=f.store.accept(pair,f.c,'等待模型切换','held-profile'),receiver={host:'codex' as const,sessionId:'x',callId:'held-pickup'};
  f.broker.profiles.set(f.store.peer(f.x.id),{model:'next'});
  f.store.updatePeer(f.x.id,{state:'busy'});
  const picked=f.broker.receive(receiver) as any;
  assert.equal(picked.status,'received');assert.equal(picked.messages[0].message_id,message.id);
  assert.equal(f.broker.profiles.view(f.store.peer(f.x.id)).delivery_held,false);
  f.store.updatePeer(f.x.id,{owner:'user'});
  assert.equal(f.broker.profiles.verificationPending(f.store.peer(f.x.id)),false);
  const received=f.broker.receive(receiver) as any;assert.equal(received.status,'received');assert.equal(received.messages[0].message_id,message.id);
});

test('投递异步核验期间新增模型选择，继续提交原消息',async t=>{
  const f=owned(t);f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'ready'});let checked=false;
  f.claude.deliver=async(_peer,_endpoint,message)=>{
    await Promise.resolve();f.broker.profiles.set(f.store.peer(f.c.id),{model:'next'});checked=true;
    assert.equal(await message.beforeSubmit!(),true);return{state:'contextObserved',evidence:'已收到原文'};
  };
  const message=f.store.accept(f.store.pairFor(f.c.id)!,f.x,'切换前已进入投递路径','profile-race');
  await f.broker.pump();assert.equal(checked,true);assert.equal(f.store.message(message.id).state,'contextObserved');
});

test('配对 Claude 在收件箱写出前开始修改模型，完成设置后只自动补发一次',async t=>{
  const f=owned(t),peer=f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'ready'});
  const adapter=f.claude as unknown as Pick<ClaudeAdapter,'setProfile'>,profiles=f.broker.profiles;
  const sync=()=> (f.broker as any).profileCoordination.synchronize(peer.id) as Promise<void>;
  const message=f.store.accept(f.store.pairFor(peer.id)!,f.x,'等设置提交后再写入','inbox-race');
  let release!:()=>void,change!:Promise<void>,native=0,attempts=0;
  const pending=new Promise<void>(done=>{release=done;});
  adapter.setProfile=async(_peer,_endpoint,profile,_guard,options)=>{
    options?.beforeSubmit?.();native++;await pending;return profile;
  };
  f.claude.deliver=async(_peer,_endpoint,wire)=>{
    if(++attempts===1){
      profiles.set(peer,{model:'next'});change=sync();
      if(!await wire.beforeSubmit!())return{state:'expired',evidence:'原生设置正在修改'};
    }else{
      assert.ok(await wire.beforeSubmit!());
      profiles.set(peer,{effort:'high'});
      await sync();
      assert.equal(native,1,'收件箱写入进行时不能发出第二次设置');
    }
    return{state:'contextObserved',evidence:'已收到原文'};
  };
  try{
    await f.broker.pump();
    assert.equal(native,1);assert.equal(attempts,1);assert.equal(f.store.message(message.id).state,'accepted');
  }finally{release();await change;}
  await (f.broker as any).pumping;
  assert.equal(attempts,2);assert.equal(f.store.message(message.id).state,'contextObserved');
  await sync();assert.equal(native,2);assert.equal(profiles.intent(peer)?.status,'applied');
});

test('核验不符或回执超时保留失败与选择，不重复提交设置',async t=>{
  const f=owned(t);
  (f.codex as any).setProfile=async()=>({model:'wrong',effort:'low'});
  let result=await f.broker.dispatch('partner.profile',{actor,action:'set',model:'chosen'}) as any;
  assert.equal(result.status,'applied');assert.equal(result.error,undefined);assert.equal(f.broker.profiles.verificationPending(f.store.peer(f.x.id)),false);
  assert.equal(result.effective.model,'wrong');assert.equal(result.requested.model,'chosen');
  const formatted=formatPartnerProfile({host:'codex',...result});assert.match(formatted,/当前实际设置以上面的宿主回报为准/);assert.doesNotMatch(formatted,/这是为它指定的设置，已生效/);
  let attempts=0;(f.codex as any).setProfile=async()=>{attempts++;throw Object.assign(Error('回执超时'),{code:'timeout'});};
  result=await f.broker.dispatch('partner.profile',{actor,action:'set',effort:'high'}) as any;
  assert.equal(result.status,'failed');assert.equal(result.error.code,'timeout');assert.equal(attempts,1);
  await (f.broker as any).profileCoordination.apply(f.store.peer(f.x.id));assert.equal(attempts,1);
  assert.deepEqual(result.requested,{model:'chosen',effort:'high'});
});

test('超时后确认不匹配时报告差异，旧版差异记录只提示，当前上下文回读一次后不再轮询',async t=>{
  const f=owned(t),peer=()=>f.store.peer(f.x.id),profiles=f.broker.profiles;
  profiles.set(peer(),{model:'chosen',effort:'max'});let reads=0;
  (f.codex as any).readProfile=async()=>{reads++;return{model:'host-actual',effort:'high'};};
  profiles.failed(peer(),profileChangeFailure(new DeliveryError('timeout','旧回执不明'),true));
  assert.equal(profiles.intent(peer())?.status,'unknown');assert.equal(profiles.intent(peer())?.error?.code,'timeout');
  await (f.broker as any).profileCoordination.reconcile(peer());
  assert.equal(reads,1);assert.equal(profiles.view(peer()).status,'failed');assert.deepEqual(profiles.requested(peer()),{model:'chosen',effort:'max'});
  assert.equal(profiles.intent(peer())?.error?.code,'not_applied');
  assert.deepEqual(profiles.view(peer()).effective,{model:'host-actual',effort:'high'});
  assert.deepEqual(profiles.view(peer()).differing_fields,['model','effort']);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});t.mock.timers.tick(60000);
  await (f.broker as any).profileCoordination.reconcile(peer());assert.equal(reads,1);
  f.store.setSetting('partnerProfile:'+peer().id,{...profiles.intent(peer())!,status:'failed',blocked:true,error:{code:'profile_verification_failed',message:'旧版配置差异'}});
  const legacy=profiles.view(peer());assert.equal(legacy.status,'applied');assert.equal(legacy.verification_pending,false);assert.equal('error' in legacy?legacy.error:undefined,undefined);
  await (f.broker as any).profileCoordination.reconcile(peer());assert.equal(reads,2);
  t.mock.timers.tick(60000);await (f.broker as any).profileCoordination.reconcile(peer());assert.equal(reads,2);
});

test('Claude child 的公开设置把新强度交给宿主判断',async t=>{
  const f=owned(t),peer=f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'ready'}),home=f.broker.home;
  mkdirSync(path.join(home,'run'),{recursive:true});atomicJson(claudeChildFile(home,peer.id),{version:1,peerId:peer.id,sessionId:peer.sessionId,cwd:peer.cwd,address:'profile-fixture',phase:'active',hasSession:true,updatedAt:Date.now()});
  const calls:ModelProfile[]=[];(f.claude as any).setProfile=async(_peer:Peer,_endpoint:Endpoint,profile:ModelProfile)=>{calls.push(profile);return{model:'native-claude',...profile};};
  const result=await (f.broker as any).profileCoordination.command(peer,'set',{effort:'max'});
  assert.equal(result.status,'applied');assert.equal(result.effective.effort,'max');assert.deepEqual(calls,[{effort:'max'}]);
});

test('Claude worker 收到设置后只凭明确的原生提交前拒绝恢复等待，超时后只读核对',async t=>{
  const f=owned(t),peer=f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'ready'});
  const adapter=f.claude as unknown as Pick<ClaudeAdapter,'setProfile'|'readProfile'>,profiles=f.broker.profiles;
  const sync=()=> (f.broker as any).profileCoordination.synchronize(peer.id);
  const selected={model:'claude-chosen',effort:0};
  profiles.set(peer,selected);
  let calls=0,reads=0;
  adapter.setProfile=async(_peer,_endpoint,_profile,_guard,options)=>{
    options?.beforeSubmit?.();
    if(++calls===1)throw profileChangeFailure(new DeliveryError('session_busy','仍在工作'),false);
    throw profileChangeFailure(new DeliveryError('timeout','设置回执丢失'),true);
  };
  adapter.readProfile=async()=>{reads++;return selected;};
  await sync();assert.equal(profiles.intent(peer)?.submitting,undefined);
  await sync();assert.equal(profiles.intent(peer)?.submitting,true);
  profiles.set(peer,{model:'later'});
  assert.equal(profiles.intent(peer)?.queued?.requested.model,'later');
  mkdirSync(path.join(f.broker.home,'run'),{recursive:true});
  atomicJson(claudeChildFile(f.broker.home,peer.id),{version:1,peerId:peer.id,sessionId:peer.sessionId,phase:'active'});
  await sync();
  assert.equal(calls,2);assert.equal(reads,1);assert.equal(profiles.intent(peer)?.status,'applied');
  assert.equal(profiles.intent(peer)?.queued?.requested.model,'later');
});

for(const reset of [false,true])test('同毫秒并发命令只结算原提交并保留最新选择：'+(reset?'重置':'分字段合并'),async t=>{
  const f=owned(t),adapter=f.codex as unknown as Pick<CodexAdapter,'setProfile'>,original=adapter.setProfile;
  const sync=()=> (f.broker as any).profileCoordination.synchronize(f.x.id) as Promise<void>;
  const intent=()=>f.broker.profiles.intent(f.store.peer(f.x.id))!;
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  t.mock.method(f.broker,'pump',async()=>{});
  let release!:()=>void,entered!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),waiting=new Promise<void>(resolve=>release=resolve);
  adapter.setProfile=async(...args)=>{
    args[4]?.beforeSubmit?.();
    const actual=await original(...args);
    entered();await waiting;return actual;
  };
  const first={model:'first',effort:'low'},next=reset?{}:{model:'last',effort:'high'};
  const pending=f.broker.dispatch('partner.profile',{actor,action:'set',...first});
  await started;
  const shared=sync();
  try{
    await f.broker.dispatch('partner.profile',{actor,action:'set',effort:'high'});
    const latest=await f.broker.dispatch('partner.profile',{actor,...(reset?{action:'reset'}:{action:'set',model:'last'})}) as any;
    assert.equal(latest.queued,true);assert.deepEqual(latest.queued_request,next);
    assert.deepEqual(latest.requested,first);assert.equal(latest.delivery_held,false);
    const old=intent();
    assert.equal(old.submitting,true);assert.equal(old.at,old.queued?.at);
    assert.ok(old.queued!.serial!>old.serial!);assert.equal(sync(),shared);
    assert.deepEqual(f.calls,[first]);
  }finally{release();}
  await Promise.all([pending,shared]);
  assert.equal(intent().submitting,undefined);assert.equal(intent().status,'applied');
  assert.deepEqual(intent().requested,first);assert.deepEqual(intent().queued?.requested,next);
  await sync();assert.deepEqual(intent().requested,next);assert.deepEqual(f.calls,[first]);
  await sync();await sync();
  assert.equal(intent().status,'applied');assert.equal(intent().queued,undefined);
  assert.deepEqual(f.calls,reset?[first]:[first,next]);
  assert.equal(f.store.peer(f.x.id).model,reset?'first':'last');
});

for(const sent of [false,true])test('设置'+(sent?'发出后':'发出前')+'更换端点，只提交一次原选择',async t=>{
  const f=owned(t),peer=()=>f.store.peer(f.x.id),profiles=f.broker.profiles;
  const sync=()=> (f.broker as any).profileCoordination.synchronize(f.x.id);
  const adapter=f.codex as unknown as Pick<CodexAdapter,'setProfile'|'readProfile'>,original=adapter.setProfile;
  const selected={model:'new',effort:'high'};
  profiles.set(peer(),selected,false,f.c);
  let reads=0;
  adapter.setProfile=async(_peer,endpoint,profile,guard,options)=>{
    if(sent){options?.beforeSubmit?.();f.calls.push(profile);}
    f.store.deactivate(f.x.id);f.store.saveEndpoint({...endpoint,epoch:'new-native'});
    guard();throw Error('旧端点不应继续提交');
  };
  await sync();
  assert.equal(profiles.intent(peer())?.submitting,sent?true:undefined);
  assert.equal(profiles.intent(peer())?.status,sent?'unknown':'pending');
  adapter.setProfile=original;adapter.readProfile=async()=>{reads++;return selected;};
  await sync();
  assert.equal(reads,sent?1:0);assert.deepEqual(f.calls,[selected]);
  assert.equal(profiles.intent(peer())?.status,'applied');
});

test('Codex 设置回执和补读缺少必需字段时保留提交凭据，不拼接旧字段或重发',async t=>{
  const f=owned(t),peer=()=>f.store.peer(f.x.id),profiles=f.broker.profiles;
  const sync=()=> (f.broker as any).profileCoordination.synchronize(f.x.id);
  const adapter=f.codex as unknown as Pick<CodexAdapter,'setProfile'|'readProfile'>;
  const selected={model:'chosen',effort:'high',serviceTier:'standard'};
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  profiles.set(peer(),selected);
  adapter.setProfile=async(_peer,_endpoint,profile,_guard,options)=>{
    options?.beforeSubmit?.();f.calls.push(profile);return {model:'chosen',serviceTier:null};
  };
  let reads=0;
  adapter.readProfile=async()=>++reads===1?{effort:'high'}:{model:'chosen',effort:'high'};
  await sync();
  const pending=profiles.intent(peer());
  assert.equal(pending?.submitting,true);assert.equal(pending?.context,undefined);
  assert.equal(f.store.events().some(event=>event.type==='partner.profile.applied'),false);
  await sync();assert.deepEqual(profiles.intent(peer()),pending);assert.equal(peer().model,'old');
  t.mock.timers.tick(5000);await sync();
  assert.equal(profiles.intent(peer())?.status,'applied');assert.equal(profiles.verificationPending(peer()),false);
  assert.equal(reads,2);assert.deepEqual(f.calls,[selected]);
});

test('设置回读期间关闭成员不确认过期结果，失败后释放跨域互斥',async t=>{
  const f=owned(t),adapter=f.codex as unknown as Pick<CodexAdapter,'setProfile'>,original=adapter.setProfile;let release!:()=>void,entered!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),waiting=new Promise<void>(resolve=>release=resolve);
  adapter.setProfile=async()=>{entered();await waiting;return{model:'stale'};};
  const pending=f.broker.dispatch('partner.profile',{actor,action:'set',model:'stale'});
  try{
    await started;
    assert.equal(lifecycle(f.broker).deliveryActivationHold(f.x.id),undefined);
    assert.throws(()=>lifecycle(f.broker).beginRestart(f.x.id),{code:'restart_in_progress'});
    const message=f.store.accept(f.store.pairFor(f.x.id)!,f.c,'设置回执还没到也能取件','during-profile-change');
    const receipt=f.broker.receive({host:'codex',sessionId:f.x.sessionId!,callId:'profile-read'}) as {messages:{message_id:string}[]};
    assert.deepEqual(receipt.messages.map(item=>item.message_id),[message.id]);
    f.store.updatePeer(f.x.id,{enabled:false});
  }
  finally{release();}
  const failed=await pending as any;
  assert.equal(failed.status,'pending');assert.equal(failed.error,undefined);assert.equal(failed.effective.model,'old');
  assert.equal(f.broker.profiles.intent(f.store.peer(f.x.id))?.submitting,true);
  assert.equal(lifecycle(f.broker).isRestarting(f.x.id),false);
  let reads=0;
  (f.codex as any).readProfile=async()=>{reads++;return{model:'observed',effort:'low'};};
  adapter.setProfile=original;f.store.updatePeer(f.x.id,{enabled:true});
  await (f.broker as any).profileCoordination.synchronize(f.x.id);
  assert.equal(reads,1);assert.equal(f.store.peer(f.x.id).model,'observed');assert.deepEqual(f.calls,[]);
  assert.equal(f.broker.profiles.intent(f.store.peer(f.x.id))?.error?.code,'not_applied');
  const applied=await f.broker.dispatch('partner.profile',{actor,action:'set',model:'fresh'}) as any;
  assert.equal(applied.status,'applied');assert.equal(applied.effective.model,'fresh');
});

test('拒绝用户窗口、子代理、自身宿主与不支持的 Claude 会话变更',async t=>{
  const f=owned(t);
  f.store.updatePeer(f.x.id,{owner:'user'});
  await assert.rejects(f.broker.dispatch('partner.profile',{actor,action:'set',model:'x'}),{code:'process_owned_by_user'});
  await assert.rejects(f.broker.dispatch('partner.profile',{actor:{...actor,via:'child'},action:'set',model:'x'}),{code:'subagent_denied'});
  await assert.rejects(f.broker.dispatch('partner.profile',{actor,host:'claude',action:'set',model:'x'}),{code:'invalid_target'});
  f.store.updatePeer(f.c.id,{owner:'nxbridge'});
  await assert.rejects(f.broker.dispatch('partner.profile',{host:'claude',peer_id:f.c.id,action:'set',model:'next'}),{code:'profile_change_unsupported'});
  assert.equal(f.broker.profiles.intent(f.store.peer(f.c.id)),undefined);
});

test('新建默认配置只解析一次；冻结仅采集新后台的同事件配置',t=>{
  const home=temporary(t),store=new Store(':memory:');t.after(()=>store.close());
  const config={...DEFAULT_CONFIG,partnerProfiles:{codex:{model:'first',source:'frozen' as const}}},profiles=new PartnerProfiles(store,home,config);
  const x=store.placeholder('codex',home);profiles.initialize(x);config.partnerProfiles.codex.model='later';profiles.initialize(x);
  assert.deepEqual(profiles.requested(x),{model:'first'});
  store.adopt(x.id,registration('codex','created',{model:'first',effort:'low'}));
  profiles.observed(store.peer(x.id),{effort:'low'});assert.deepEqual(frozenProfileStatus(home,config).profiles,{});
  profiles.observed(store.peer(x.id),{model:'first',effort:'low'});assert.equal(frozenProfileStatus(home,config).profiles.codex?.model,'first');
  const existing=store.register(registration('codex','existing',{model:'existing'}));profiles.initialize(existing);assert.deepEqual(profiles.requested(existing),{});
});

test('模型和 effort 输入不限定模型列表，拒绝空值；零值及逐字段修改保留',()=>{
  assert.deepEqual(modelProfileSchema.parse({model:' custom-provider/new ',effort:0}),{model:'custom-provider/new',effort:0});
  for(const input of [{model:''},{model:' '},{effort:''},{effort:NaN},{effort:-1}])assert.equal(modelProfileSchema.safeParse(input).success,false);
});

test('创建时只指定一个字段仍逐字段继承默认值；原生明确拒绝不拦住原会话',async t=>{
  const f=owned(t);f.broker.config.partnerProfiles={codex:{model:'default',effort:'high'}};
  const fresh=f.store.placeholder('codex',f.c.cwd);f.broker.profiles.set(fresh,{model:'picked'});
  assert.deepEqual(f.broker.profiles.requested(fresh),{model:'picked',effort:'high',serviceTier:'standard'});
  const rejection=Object.assign(Error('service_tier ultrafast rejected by host policy'),{code:-32602});
  (f.codex as any).setProfile=async()=>{throw rejection;};
  const result=await f.broker.dispatch('partner.profile',{actor,action:'set',serviceTier:'ultrafast'}) as any;
  assert.equal(result.status,'failed');assert.equal(result.delivery_held,false);assert.equal(result.effective.model,'old');
  assert.deepEqual(result.error,{code:'-32602',message:rejection.message});
});

test('Claude 别名保留原请求并以已核验解析结果判断观察，偏离选择时只显示差异',t=>{
  const f=owned(t);f.store.updatePeer(f.c.id,{owner:'nxbridge',model:'previous',effort:'low'});const peer=f.store.peer(f.c.id);
  f.broker.profiles.set(peer,{model:'opus',effort:'high'});
  f.broker.profiles.applied(peer,{model:'claude-opus-current',effort:'high',requestedModel:'opus'});
  assert.deepEqual(f.broker.profiles.requested(peer),{model:'opus',effort:'high'});assert.equal(f.broker.profiles.view(f.store.peer(peer.id)).status,'applied');
  f.broker.profiles.observed(f.store.peer(peer.id),{model:'claude-opus-current',effort:'high'});assert.equal(f.broker.profiles.verificationPending(peer),false);
  f.broker.profiles.observed(f.store.peer(peer.id),{model:'other'});assert.equal(f.broker.profiles.verificationPending(peer),false);
});

test('新 Claude 的请求先等待原生回读，不能把任意首个模型当成别名解析结果',async t=>{
  const f=owned(t),peer=f.store.placeholder('claude',f.c.cwd);
  f.broker.profiles.set(peer,{model:'opus',effort:'high'});
  f.store.adopt(peer.id,registration('claude','new-profile',{model:'different',effort:'low'}));
  const current=f.store.peer(peer.id);f.broker.profiles.observed(current,{model:'different',effort:'low'});
  assert.equal(f.broker.profiles.intent(current)?.resolved,undefined);assert.equal(f.broker.profiles.view(current).status,'pending');assert.equal(f.broker.profiles.verificationPending(current),true);
  await (f.broker as any).profileCoordination.verifyInitial(current);
  assert.equal(f.broker.profiles.view(current).status,'pending');assert.equal(f.broker.profiles.verificationPending(current),true);
  f.store.saveEndpoint({...f.store.endpoint(peer.id)!,nativeProfile:{model:'claude-opus-current',flag:{model:'opus',effort:'high'},effective:{model:'opus',effort:'high'},observedAt:Date.now()}});
  await (f.broker as any).profileCoordination.verifyInitial(current);
  const view=f.broker.profiles.view(f.store.peer(peer.id));
  assert.equal(view.status,'applied');assert.equal(view.verification_pending,false);assert.equal(view.effective.model,'claude-opus-current');
  assert.equal(view.warnings,undefined);
});

test('新 Claude 原生设置或环境覆盖与选择冲突时，仍可投递首份任务',async t=>{
  const requested={model:'opus',effort:'high'},other={model:'policy',effort:'high'};
  for(const profile of [
    {model:'sonnet',flag:other,effective:other},
    {model:'sonnet',flag:requested,effective:other},
    {model:'sonnet',effective:requested},
    {model:'claude-opus-current',flag:requested,effective:requested,effortOverride:'low'},
  ]){
    const f=owned(t),peer=f.store.placeholder('claude',f.c.cwd);f.broker.profiles.set(peer,requested);
    f.store.adopt(peer.id,registration('claude','conflict'));
    f.store.saveEndpoint({...f.store.endpoint(peer.id)!,nativeProfile:{...profile,observedAt:Date.now()}});
    await (f.broker as any).profileCoordination.verifyInitial(f.store.peer(peer.id));
    const view=f.broker.profiles.view(f.store.peer(peer.id));assert.equal(view.status,'applied');assert.equal(view.delivery_held,false);assert.equal(view.requested?.model,'opus');
    assert.deepEqual(view.differing_fields,[profile.effortOverride?'effort':'model']);
  }
});

test('新 Codex 启动和安全权限降级都保留模型与 effort；实际模型不一致时使用原生回执',async()=>{
  const calls:{method:string;params:any}[]=[];let starts=0;
  const rpc={request:async(method:string,params:any)=>{calls.push({method,params});if(method==='thread/start'){starts++;return{thread:{id:'new'},model:'chosen',reasoningEffort:'high',...(starts===1?{approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:{type:'workspaceWrite'}}:{approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:'dangerFullAccess'}})};}return method==='thread/loaded/list'?{data:[]}:{};}} as RpcClient;
  await startOwnedCodex(rpc,'/project','prompting',undefined,undefined,{model:'chosen',effort:'high'});
  const requests=calls.filter(call=>call.method==='thread/start');assert.equal(requests.length,2);
  for(const call of requests){assert.equal(call.params.model,'chosen');assert.equal(call.params.config.model_reasoning_effort,'high');}
  assert.equal(requests[1]!.params.approvalPolicy,ownedCodexPolicy('bypass').approvalPolicy);
  (rpc as any).request=async(method:string)=>method==='thread/start'?{thread:{id:'wrong'},model:'wrong',approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:'dangerFullAccess'}}:method==='thread/loaded/list'?{data:[]}:{};
  assert.equal((await startOwnedCodex(rpc,'/project','bypass',undefined,undefined,{model:'chosen'})).thread.id,'wrong');
});

test('新 Codex 按别名或原始档位提交，保留原生回执和会话',async()=>{
  for(const [requested,forwarded,reported] of [['standard','default','default'],['fast','priority',null],['ultrafast','ultrafast','flex'],[' Future-Tier/V2 ',' Future-Tier/V2 ',null]] as const){
    const calls:{method:string;params:any}[]=[];
    const started={thread:{id:'new'},serviceTier:reported,approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:'dangerFullAccess'}};
    const rpc={request:async(method:string,params:any)=>{
      calls.push({method,params});return method==='thread/start'?started:{};
  }} as unknown as RpcClient;
    assert.deepEqual(await startOwnedCodex(rpc,'/project','bypass',undefined,undefined,{serviceTier:requested}),started);
    assert.deepEqual(calls.filter(call=>Object.hasOwn(call.params,'serviceTier')).map(({method,params})=>[method,params.serviceTier]),[['thread/start',forwarded]]);
    assert.deepEqual(calls.map(call=>call.method),['thread/start']);
  }
});

test('Codex 明确拒绝新会话档位时保留原生错误并停止本次创建',async()=>{
  const calls:{method:string;params:any}[]=[],rejection=Object.assign(Error('service_tier ultrafast rejected by host policy'),{code:-32602});
  const rpc={request:async(method:string,params:any)=>{calls.push({method,params});throw rejection;}} as unknown as RpcClient;
  await assert.rejects(startOwnedCodex(rpc,'/project','prompting',undefined,undefined,{serviceTier:'ultrafast'}),error=>error===rejection);
  assert.deepEqual(calls.map(({method,params})=>[method,params.serviceTier]),[['thread/start','ultrafast']]);
});

test('Codex 设置回读只使用对应原生证据；缺报时清除旧档位，修改只提交一次',async t=>{
  for(const actualTier of ['priority','flex',undefined]){
    const home=temporary(t),store=new Store(':memory:'),file=path.join(home,'profile.jsonl');t.after(()=>store.close());
    const peer=store.register(registration('codex','profile-tier'));store.updatePeer(peer.id,{owner:'nxbridge',serviceTier:'fast'});
    const endpoint={...store.endpoint(peer.id)!,runtimeId:randomUUID()};
    saveManagedRuntime(home,{id:endpoint.runtimeId,peerId:peer.id,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:Date.now()});
    const line=(settings:object)=>JSON.stringify({type:'event_msg',payload:{type:'thread_settings_applied',thread_id:peer.sessionId,thread_settings:settings}})+'\n';
    const nativeSettings={model:'chosen',reasoning_effort:'high',permission_profile:{type:'disabled'},approval_policy:'never',approvals_reviewer:'user'};
    const latest=line({...nativeSettings,...(actualTier===undefined?{}:{service_tier:actualTier})});
    writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:peer.sessionId}})+'\n'+line({...nativeSettings,service_tier:'previous-tier'})+latest,'utf8');
    const adapter=new CodexAdapter(DEFAULT_CONFIG,home);t.after(()=>adapter.close());
    const calls:{method:string;params:any}[]=[];
    let publish=true;
    const rpc={closed:false,close:()=>{},request:async(method:string,params:any,options?:{beforeSend?:()=>void;writeAhead?:()=>void})=>{
      options?.beforeSend?.();options?.writeAhead?.();
      calls.push({method,params});
      if(method==='thread/settings/update'&&publish)appendFileSync(file,latest,'utf8');
      return{thread:{id:peer.sessionId,path:file,status:{type:'idle'},model:'chosen',reasoningEffort:'high'},model:'chosen',reasoningEffort:'high',serviceTier:null,approvalPolicy:'never'};
    }};
    const current=store.peer(peer.id);
    (adapter as any).connect=async()=>rpc;
    (adapter as any).clients.set(endpoint.address,rpc);
    (adapter as any).ownedRoutes.subscribed({peer:current,endpoint},rpc);
    const actual=await adapter.readProfile(current,endpoint,()=>{});
    assert.deepEqual(actual,{model:'chosen',effort:'high',serviceTier:actualTier==='priority'?'fast':actualTier??null});
    assert.deepEqual(calls.map(call=>call.method),['thread/read']);
    calls.length=0;
    assert.deepEqual(await adapter.setProfile(current,endpoint,{serviceTier:'ultrafast'},()=>{}),actual);
    assert.deepEqual(calls.filter(call=>call.method==='thread/settings/update').map(call=>call.params),[{threadId:peer.sessionId,serviceTier:'ultrafast'}]);
    publish=false;
    const delayed=await adapter.setProfile(current,endpoint,{serviceTier:'future'},()=>{});
    assert.equal(delayed.serviceTier,null);
    const after={...current,...delayed},count=calls.length;
    assert.equal(await adapter.publishedTier(after,endpoint,false),undefined,'同模型旧档位不能作为本次回报');
    appendFileSync(file,line({...nativeSettings,service_tier:'actual'}),'utf8');
    assert.equal(await adapter.publishedTier(after,endpoint,false),undefined,'后台只补读一次');
    assert.equal(await adapter.publishedTier(after,endpoint,true),'actual');
    assert.equal(await adapter.publishedTier(after,endpoint,true),undefined);
    assert.equal(calls.length,count,'补读不得调用原生接口');
  }
});

test('只给原生明确拒绝的新搭档推荐模型附上换模型提示',t=>{
  const home=temporary(t),store=new Store(':memory:'),profiles=new PartnerProfiles(store,home,DEFAULT_CONFIG);t.after(()=>store.close());
  const peer=store.placeholder('codex',home);profiles.initialize(peer);
  const model=recommendedProfile('codex').model!;
  const rejection=Object.assign(Error(`model ${model} is not available`),{code:-32602});
  assert.match((profiles.launchError(peer,rejection) as Error).message,/nxbridge config set partners\.codex\.profile_source host/);
  const tier=Object.assign(Error(`model ${model} is not supported with service_tier ultrafast`),{code:-32602});
  assert.equal(profiles.launchError(peer,tier),tier,'档位拒绝不得改写成推荐模型不可用');
  const network=Object.assign(Error(`model ${model} is not available after network timeout`),{code:'timeout'});
  assert.equal(profiles.launchError(peer,network),network);
  const secret='fixture-model-credential',control=hostControlFailure('codex',['--api-key',secret],{code:1,stderr:`model ${model} is not available ${secret}`});
  const classified=profiles.launchError(peer,control) as Error&{code:string};
  assert.equal(classified.code,'recommended_model_unavailable');assert.doesNotMatch(classified.message,/fixture-model-credential/);
  assert.equal(profiles.launchError({...peer,sessionId:'existing'},rejection),rejection);
  profiles.set(peer,{model});assert.equal(profiles.launchError(peer,rejection),rejection);

  const agy=store.placeholder('agy',home);profiles.initialize(agy);
  const message=(profiles.launchError(agy,Object.assign(Error(`model ${recommendedProfile('agy').model} is not available`),{code:-32602})) as Error).message;
  assert.match(message,/在终端运行 nxbridge config set partners\.agy\.model <模型名> 改用你指定的模型。$/);assert.doesNotMatch(message,/profile_source/);
  const claude=store.placeholder('claude',home);profiles.initialize(claude);
  assert.match((profiles.launchError(claude,Object.assign(Error(`model ${recommendedProfile('claude').model} is not available`),{code:-32602})) as Error).message,
    /在终端运行 nxbridge config set partners\.claude\.profile_source host 改用你自己的配置。$/);
});

test('模型来源标签只有一处：partner-profile 和 status 用同一张表，宿主决定的写成“宿主自己定的”',()=>{
  assert.equal(PROFILE_SOURCE_LABELS.host,'宿主自己定的');
  assert.deepEqual({...PROFILE_SOURCE_LABELS,host:undefined},{recommended:'nxbridge 推荐',config:'nxbridge 配置',explicit:'此搭档单独指定',host:undefined,frozen:'冻结'});
  assert.equal(formatPartnerProfile({host:'agy',effective:{model:'gemini-x',effort:'high'},status:'applied',sources:{model:'host',effort:'recommended'}}),
    '后台 Gemini：模型 gemini-x（宿主自己定的），推理强度 high（nxbridge 推荐）。\n没有单独指定；当前会话保持上面的设置。\n');
  const partner={id:'x',host:'codex',name:'Codex',state:'ready',model:'gpt-x',partner_profile:{status:'host',effective:{model:'gpt-x'},sources:{model:'host'}}};
  assert.ok(formatStatus({paired:true,self:{id:'c',host:'claude',name:'Claude',state:'ready'},partner,pending:0,questions:0}).includes('模型来自'+PROFILE_SOURCE_LABELS.host));
  assert.deepEqual(recommendedProfile('agy'),{model:'gemini-4-neon',effort:'high'});
});

test('提交边界区分读取失败与提交后回读失败，不让 RPC 缺省 uncertain=false 丢掉不确定性',()=>{
  for(const submitted of [false,true]){
    const error=profileChangeFailure(new DeliveryError('timeout','读取超时'),submitted);
    assert.equal(error.uncertain,submitted);
  }
  assert.equal(profileChangeFailure(Object.assign(new DeliveryError('disconnected','连接失败'),{phase:'prepare'}),true).uncertain,false);
  assert.equal(profileChangeFailure(Object.assign(Error('明确拒绝'),{code:-32602}),true).uncertain,false);
  assert.equal(profileChangeFailure(Object.assign(Error('回读拒绝'),{code:-32602}),true,true).uncertain,true);
  assert.equal(profileChangeFailure(profileChangeFailure(Object.assign(Error('回读拒绝'),{code:'claude_control_rejected'}),true,true),true).uncertain,true);
});

test('Codex 长会话设置只读取摘要；提交前失败不暂停，提交后超时保留不确定性',async t=>{
  const home=temporary(t),store=new Store(':memory:');t.after(()=>store.close());
  const peer=store.register(registration('codex','long-session'));store.updatePeer(peer.id,{owner:'nxbridge'});
  const current=store.peer(peer.id),endpoint={...store.endpoint(peer.id)!,runtimeId:randomUUID()};
  saveManagedRuntime(home,{id:endpoint.runtimeId,peerId:peer.id,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:Date.now()});
  const adapter=new CodexAdapter(DEFAULT_CONFIG,home);t.after(()=>adapter.close());
  const calls:{method:string;params:any}[]=[];let fail:'pre'|'post'|undefined,rejected=false;
  const rpc={closed:false,close:()=>{},request:async(method:string,params:any,options?:{beforeSend?:()=>void;writeAhead?:()=>void})=>{
    options?.beforeSend?.();options?.writeAhead?.();
    calls.push({method,params});if(method==='thread/read'&&(fail==='pre'||fail==='post'&&calls.some(call=>call.method==='thread/settings/update')))throw new DeliveryError(rejected?'-32602':'timeout','宿主回读失败');
    return{thread:{id:peer.sessionId,status:{type:'idle'},model:'chosen',reasoningEffort:'high'}};
  }};
  (adapter as any).connect=async()=>rpc;
  (adapter as any).clients.set(endpoint.address,rpc);
  (adapter as any).ownedRoutes.subscribed({peer:current,endpoint},rpc);
  fail='pre';await assert.rejects(adapter.setProfile(current,endpoint,{model:'chosen'},()=>{}),{uncertain:false});
  assert.equal(calls.some(call=>call.method==='thread/settings/update'),false);
  calls.length=0;fail='post';await assert.rejects(adapter.setProfile(current,endpoint,{model:'chosen'},()=>{}),{uncertain:true});
  assert.deepEqual(calls[0],{method:'thread/read',params:{threadId:peer.sessionId,includeTurns:false}});
  assert.equal(calls.filter(call=>call.method==='thread/settings/update').length,1);
  calls.length=0;rejected=true;await assert.rejects(adapter.setProfile(current,endpoint,{model:'chosen'},()=>{}),{uncertain:true});
  calls.length=0;fail=undefined;assert.deepEqual(await adapter.readProfile(current,endpoint,()=>{}),{model:'chosen',effort:'high'});
  assert.deepEqual(calls,[{method:'thread/read',params:{threadId:peer.sessionId,includeTurns:false}}]);
});

test('提交后超时通过只读查询确认实际设置，不重发设置；原生代次变化后再次核验',async t=>{
  const f=owned(t);let mutations=0,reads=0,now=Date.now();t.mock.method(Date,'now',()=>now);
  (f.codex as any).setProfile=async()=>{mutations++;throw profileChangeFailure(new DeliveryError('timeout','回读超时'),true);};
  (f.codex as any).readProfile=async()=>{reads++;return{model:'chosen',effort:'high'};};
  const failed=await f.broker.dispatch('partner.profile',{actor,action:'set',model:'chosen',effort:'high'}) as any;
  assert.equal(failed.delivery_held,false);
  await (f.broker as any).profileCoordination.reconcile(f.store.peer(f.x.id));
  assert.equal(f.broker.profiles.verificationPending(f.store.peer(f.x.id)),false);assert.equal(reads,1);assert.equal(mutations,1);
  const previous=f.store.endpoint(f.x.id)!;f.store.deactivate(f.x.id);f.store.saveEndpoint({...previous,epoch:'new-native'});
  assert.equal(f.broker.profiles.verificationPending(f.store.peer(f.x.id)),true);assert.match(formatPartnerProfile({host:'codex',...f.broker.profiles.view(f.store.peer(f.x.id))}),/正在重新核对/);
  (f.codex as any).readProfile=async()=>{reads++;return{model:'wrong',effort:'high'};};
  await (f.broker as any).profileCoordination.reconcile(f.store.peer(f.x.id));assert.equal(reads,1,'核对间隔内不重复读取宿主设置');
  now+=5001;await (f.broker as any).profileCoordination.reconcile(f.store.peer(f.x.id));
  assert.equal(f.broker.profiles.view(f.store.peer(f.x.id)).status,'applied');assert.equal(f.broker.profiles.verificationPending(f.store.peer(f.x.id)),false);
  (f.codex as any).readProfile=async()=>{reads++;return{model:'chosen',effort:'high'};};
  now+=5001;await (f.broker as any).profileCoordination.reconcile(f.store.peer(f.x.id));
  assert.equal(f.broker.profiles.verificationPending(f.store.peer(f.x.id)),false);assert.equal(reads,2);assert.equal(mutations,1);
});

test('失败后的部分事件不能借用旧成员字段确认设置',t=>{
  const f=owned(t),peer=f.store.peer(f.x.id);f.broker.profiles.set(peer,{model:'old',effort:'low'});
  f.broker.profiles.failed(peer,profileChangeFailure(new DeliveryError('timeout','回执不明'),true));
  f.broker.profiles.observed(peer,{model:'old'});assert.equal(f.broker.profiles.intent(peer)?.status,'unknown');
  assert.equal(f.broker.profiles.needsReconciliation(peer,f.broker.profiles.intent(peer)!),true);
  f.broker.profiles.observed(peer,{model:'old',effort:'low'});assert.equal(f.broker.profiles.intent(peer)?.status,'applied');
  assert.equal(f.broker.profiles.needsReconciliation(peer,f.broker.profiles.intent(peer)!),false);
  f.broker.profiles.failed(peer,new DeliveryError('profile_verification_failed','跨进程核验已确认不符',false));assert.equal(f.broker.profiles.verificationPending(peer),false);
});

test('首次 Claude 回读超时保持 pending，较晚的真实原生快照可解锁',async t=>{
  const f=owned(t),peer=f.store.placeholder('claude',f.c.cwd);f.broker.profiles.set(peer,{model:'opus',effort:'high'});
  f.store.adopt(peer.id,registration('claude','late-profile'));
  const current=f.store.peer(peer.id);f.broker.profiles.waiting(current,new DeliveryError('timeout','原生尚未就绪'));
  assert.equal(f.broker.profiles.intent(current)?.status,'pending');assert.equal(f.broker.profiles.verificationPending(current),true);
  f.store.saveEndpoint({...f.store.endpoint(peer.id)!,nativeProfile:{model:'claude-opus-current',flag:{model:'opus',effort:'high'},effective:{model:'opus',effort:'high'},observedAt:Date.now()}});
  await (f.broker as any).profileCoordination.verifyInitial(current);
  assert.equal(f.broker.profiles.verificationPending(f.store.peer(peer.id)),false);
});

test('Claude child 尚在启动时保留首次核验，晚到的原生回读确认设置',async t=>{
  const f=owned(t),peer=f.store.placeholder('claude',f.c.cwd),home=(f.broker as any).home;
  f.broker.profiles.set(peer,{model:'opus',effort:'high'});f.store.adopt(peer.id,registration('claude','starting-child'));
  mkdirSync(home+'/run',{recursive:true});atomicJson(claudeChildFile(home,peer.id),{version:1,peerId:peer.id,sessionId:'starting-child',phase:'starting'});
  const native=new ClaudeAdapter(f.broker.config,home);t.after(()=>native.close());
  (f.claude as any).readProfile=(current:Peer)=>native.readProfile(current);
  await (f.broker as any).profileCoordination.verifyInitial(f.store.peer(peer.id));
  assert.equal(f.broker.profiles.intent(peer)?.status,'pending');assert.equal(f.broker.profiles.verificationPending(f.store.peer(peer.id)),true);
  const pending=f.broker.profiles.intent(peer);
  for(const partial of [{},{model:'claude-opus-current',requestedModel:'opus'},{effort:'high'}]){
    (f.claude as any).readProfile=async()=>partial;
    await (f.broker as any).profileCoordination.verifyInitial(f.store.peer(peer.id));
    assert.deepEqual(f.broker.profiles.intent(peer),pending);
  }
  (f.claude as any).readProfile=async()=>({model:'claude-opus-current',effort:'high',requestedModel:'opus'});
  await (f.broker as any).profileCoordination.verifyInitial(f.store.peer(peer.id));assert.equal(f.broker.profiles.verificationPending(f.store.peer(peer.id)),false);
});

test('显式创建字段不进入冻结记录；effort 单字段选择只冻结宿主模型',t=>{
  const home=temporary(t),store=new Store(':memory:');t.after(()=>store.close());
  const config={...DEFAULT_CONFIG,partnerProfiles:{codex:{source:'frozen' as const}}},profiles=new PartnerProfiles(store,home,config);
  const create=(profile:ModelProfile,model:string,effort:string)=>{const peer=store.placeholder('codex',home);profiles.set(peer,profile);store.adopt(peer.id,registration('codex',randomUUID(),{model,effort}));profiles.observed(store.peer(peer.id),{model,effort});};
  create({model:'explicit',effort:'high'},'explicit','high');assert.deepEqual(frozenProfileStatus(home,config).profiles,{});
  create({effort:'max'},'host-model','max');assert.equal(frozenProfileStatus(home,config).profiles.codex?.model,'host-model');assert.equal(frozenProfileStatus(home,config).profiles.codex?.effort,undefined);
  const peer=store.placeholder('codex',home);profiles.initialize(peer);store.adopt(peer.id,registration('codex','capture-default',{model:'host-model',effort:'low'}));profiles.observed(store.peer(peer.id),{model:'host-model',effort:'low'});
  assert.equal(frozenProfileStatus(home,config).profiles.codex?.effort,'low');
});

test('明确指定创建设置时替换已启动预备成员，回收旧后台且原草稿只发送一次',async t=>{
  const f=fixture(t,{implicit:'on-demand'}),sender={host:'claude' as const,sessionId:f.c.sessionId!,callId:'provisional-profile'};
  const provisional=f.store.placeholder('codex',f.c.cwd);f.store.adopt(provisional.id,registration('codex','already-created'));
  f.store.setSetting('implicitPartner:'+f.c.id,{peerId:provisional.id,sessionId:f.c.sessionId,callId:sender.callId});
  const view=f.store.selections.create(f.c,sender,f.broker.config,{actor:sender,message:'唯一的原草稿'}) as any;
  const choice={actor:sender,selection_id:view.selection_id,action:'create',model:'chosen',effort:'high'};
  const result=await f.broker.dispatch('pair.selection.commit',choice) as any;
  const target=f.store.peer(f.store.pairFor(f.c.id)!.codex);assert.notEqual(target.id,provisional.id);
  assert.deepEqual(f.broker.profiles.requested(target),{model:'chosen',effort:'high',serviceTier:'standard'});
  assert.equal(f.codex.released.some(peer=>peer.id===provisional.id),true);
  assert.deepEqual(await f.broker.dispatch('pair.selection.commit',choice),result);assert.equal(f.store.messages().length,1);assert.equal(f.store.messages()[0]!.body,'唯一的原草稿');
});

test('慢成员的设置核验不阻塞另一配对，同成员的后台阶段不并发提交',async t=>{
  const f=owned(t),c2=f.store.register(registration('claude','second-c')),x2=f.store.register(registration('codex','second-x'));
  f.store.pair(c2.id,x2.id);f.store.updatePeer(x2.id,{owner:'nxbridge'});
  f.broker.profiles.set(f.store.peer(f.x.id),{model:'first'});f.broker.profiles.set(f.store.peer(x2.id),{model:'second'});
  let release!:()=>void,entered!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),waiting=new Promise<void>(resolve=>release=resolve),calls:string[]=[];
  (f.codex as any).setProfile=async(peer:Peer,_endpoint:Endpoint,profile:ModelProfile)=>{calls.push(peer.id);if(peer.id===f.x.id){entered();await waiting;}return profile;};
  const first=(f.broker as any).syncPartnerProfile(f.x.id);
  try{await started;assert.equal((f.broker as any).syncPartnerProfile(f.x.id),first);await (f.broker as any).syncPartnerProfile(x2.id);
    assert.equal(calls.filter(id=>id===f.x.id).length,1);assert.equal(f.broker.profiles.view(f.store.peer(x2.id)).status,'applied');
  }finally{release();await first;}
});

test('已生效或缺省成员的重复状态事件不产生数据库写入',t=>{
  const f=owned(t),peer=f.store.peer(f.x.id),profile={model:'old',effort:'low'};
  f.broker.profiles.set(peer,profile);f.broker.profiles.applied(peer,profile);
  const original=f.store.setSetting.bind(f.store);let writes=0;
  f.store.setSetting=(key,value)=>{writes++;return original(key,value);};
  f.broker.profiles.observed(peer,profile);assert.equal(writes,0);
  f.broker.profiles.set(peer,{},true);writes=0;f.broker.profiles.observed(peer,profile);assert.equal(writes,0);
});

test('新 Codex 的身份登记晚于创建，后台阶段仍可只读核验且不拦首轮',async t=>{
  const f=owned(t),peer=f.store.placeholder('codex',f.c.cwd);f.broker.profiles.set(peer,{model:'chosen',effort:'high'});
  f.store.adopt(peer.id,registration('codex','late-codex'));
  let reads=0;(f.codex as any).readProfile=async()=>{reads++;return{model:'chosen',effort:'high',serviceTier:'standard'};};
  await (f.broker as any).profileCoordination.verifyInitial(f.store.peer(peer.id));
  assert.equal(reads,1);assert.equal(f.broker.profiles.verificationPending(f.store.peer(peer.id)),false);
});

test('首次 Codex 登记缺少服务档位仍可核验模型和强度',t=>{
  const f=owned(t),peer=f.store.placeholder('codex',f.c.cwd);
  f.broker.profiles.set(peer,{model:'chosen',effort:'high',serviceTier:'standard'});
  const current=f.store.adopt(peer.id,registration('codex','startup-optional-tier',{model:'chosen',effort:'high'}));
  f.broker.profiles.observed(current,{model:'chosen',effort:'high'});
  assert.equal(f.broker.profiles.intent(current)?.status,'applied');
  assert.equal(f.broker.profiles.verificationPending(current),false);
});

for(const host of ['codex','claude'] as const)test(host+' 启动缺报只限制同代自动回读，换代和显式核验立即生效',async t=>{
  const f=fixture(t),initial=f.store.placeholder(host,f.c.cwd),id=initial.id;
  f.store.pair(host==='claude'?id:f.c.id,host==='codex'?id:f.x.id);
  const selected={model:'chosen',effort:'high'},coordination=(f.broker as any).profileCoordination;
  f.broker.profiles.set(initial,selected);
  const peer=f.store.adopt(id,registration(host,'initial-'+host));
  const worker=(launchId:string)=>atomicJson(claudeChildFile(f.broker.home,id),
    {version:1,peerId:id,sessionId:peer.sessionId,phase:'active',launchId});
  if(host==='claude'){mkdirSync(path.join(f.broker.home,'run'),{recursive:true});worker('first');}
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let reads=0,actual:ModelProfile={model:selected.model};
  (f[host] as unknown as {readProfile():Promise<ModelProfile>}).readProfile=async()=>{reads++;return actual;};
  const sync=()=>coordination.synchronize(id);
  await sync();await sync();
  t.mock.timers.tick(4999);await sync();assert.equal(reads,1);
  t.mock.timers.tick(1);await sync();assert.equal(reads,2);
  if(host==='claude')worker('second');
  else{
    const endpoint=f.store.endpoint(id)!;
    f.store.deactivate(id);f.store.saveEndpoint({...endpoint,epoch:'next'});
  }
  await sync();assert.equal(reads,3);assert.equal(f.broker.profiles.intent(peer)?.status,'pending');
  actual=selected;await coordination.verifyInitial(peer);
  assert.equal(reads,4);assert.equal(f.broker.profiles.intent(peer)?.status,'applied');
});

test('启动回读缺报时不阻塞同期排队的新选择，也不重发启动设置',async t=>{
  const f=fixture(t),initial=f.store.placeholder('codex',f.c.cwd),id=initial.id;
  f.store.pair(f.c.id,id);
  f.broker.profiles.set(initial,{model:'first',effort:'low',serviceTier:'standard'});
  const peer=f.store.adopt(id,registration('codex','queued-launch',{state:'ready'}));
  const coordination=(f.broker as any).profileCoordination,sync=()=>coordination.synchronize(id);
  t.mock.method(f.broker,'pump',async()=>{});
  const adapter=f.codex as unknown as Pick<CodexAdapter,'readProfile'|'setProfile'>,calls:ModelProfile[]=[];
  let reads=0;
  adapter.readProfile=async()=>{reads++;return{model:'first'};};
  adapter.setProfile=async(_peer,_endpoint,profile,guard)=>{guard();calls.push(profile);return profile;};
  const first=sync(),next={model:'first',effort:'high',serviceTier:'standard'};
  await coordination.command(peer,'set',{effort:'high'},f.c);await first;
  assert.deepEqual(f.broker.profiles.intent(peer)?.queued?.requested,next);
  await sync();await sync();await sync();
  assert.equal(reads,1);assert.deepEqual(calls,[next]);assert.equal(f.broker.profiles.intent(peer)?.status,'applied');
});

test('旧 Codex 设置核对的成功和失败都不能改写新的用户选择',async t=>{
  for(const outcome of ['success','timeout','profile_verification_failed'] as const){
    const f=owned(t),peer=f.store.peer(f.x.id),profiles=f.broker.profiles;
    profiles.set(peer,{model:'first'});profiles.failed(peer,profileChangeFailure(new DeliveryError('timeout','等待第一次设置'),true));
    let finish!:()=>void;
    (f.codex as any).readProfile=()=>new Promise((resolve,reject)=>{finish=()=>outcome==='success'?resolve({model:'first'}):reject(new DeliveryError(outcome,'旧核验结果',true));});
    const run=(f.broker as any).profileCoordination.reconcile(peer);
    profiles.set(peer,{model:'new-choice',effort:'high'});
    const expected=profiles.intent(peer)!;
    assert.deepEqual(expected.queued?.requested,{model:'new-choice',effort:'high'});
    finish();await run;
    const saved=profiles.intent(peer)!;
    assert.equal(saved.requested.model,'first');
    assert.deepEqual(saved.queued,expected.queued);
    assert.equal(saved.status,outcome==='success'?'applied':'unknown');
    assert.equal(f.store.peer(peer.id).model,outcome==='success'?'first':'old');
    assert.equal(profiles.activateQueued(peer),outcome==='success');
    if(outcome==='success')assert.deepEqual(profiles.requested(peer),expected.queued!.requested);
    else assert.deepEqual(profiles.intent(peer),expected);
  }
});

test('首次设置回读的拥塞或能力错误保持等待，不能误报为宿主拒绝切换',async t=>{
  const f=owned(t),peer=f.store.placeholder('codex',f.c.cwd);f.broker.profiles.set(peer,{model:'chosen',effort:'high'});
  f.store.adopt(peer.id,registration('codex','read-pending'));
  for(const code of ['rpc_backpressure','-32601']){
    (f.codex as any).readProfile=async()=>{throw new DeliveryError(code,'只读核验暂不可用',false);};
    await (f.broker as any).profileCoordination.verifyInitial(f.store.peer(peer.id));
    assert.equal(f.broker.profiles.intent(peer)?.status,'pending');assert.equal(f.broker.profiles.intent(peer)?.error?.code,code);assert.equal(f.broker.profiles.verificationPending(f.store.peer(peer.id)),true);
  }
  (f.codex as any).readProfile=async()=>({model:'chosen',effort:'high',serviceTier:'standard'});
  await (f.broker as any).profileCoordination.verifyInitial(f.store.peer(peer.id));assert.equal(f.broker.profiles.verificationPending(f.store.peer(peer.id)),false);
});

test('重启、退休或接管期间不读取模型设置；提交接管后的真实观测保留为会话基线',async t=>{
  const f=owned(t),peer=f.store.peer(f.x.id);f.broker.profiles.set(peer,{model:'chosen'});f.broker.profiles.failed(peer,profileChangeFailure(new DeliveryError('timeout','超时'),true));
  let reads=0;(f.codex as any).readProfile=async()=>{reads++;return{model:'chosen'};};
  const releaseRestart=lifecycle(f.broker).beginRestart(peer.id);
  try{await (f.broker as any).profileCoordination.reconcile(peer);}finally{releaseRestart();}
  const retirement=lifecycle(f.broker).releaseOwned([peer.id]);
  try{await (f.broker as any).profileCoordination.reconcile(peer);}finally{await retirement;}
  assert.equal(reads,0);
  const childPeer=f.store.peer(f.c.id),home=(f.broker as any).home,endpoint=f.store.endpoint(childPeer.id)!;
  const child={version:1,peerId:childPeer.id,sessionId:childPeer.sessionId,cwd:childPeer.cwd,address:'test',phase:'user',handoffId:'profile-handoff',updatedAt:Date.now(),modelProfile:{model:'old-canonical',effort:'low'},foreground:{pid:endpoint.pid,startedAt:endpoint.procStart}} as ClaudeChildRecord;
  mkdirSync(home+'/run',{recursive:true});atomicJson(claudeChildFile(home,childPeer.id),child);
  lifecycle(f.broker).returnClaudeChild(childPeer,child,child.handoffId!);assert.deepEqual(claudeChild(home,childPeer.id)?.modelProfile,child.modelProfile);
  atomicJson(claudeChildFile(home,childPeer.id),child);
  f.store.saveEndpoint({...endpoint,nativeProfile:{model:'foreground-canonical',effective:{effort:'high'},observedAt:Date.now()}});
  lifecycle(f.broker).returnClaudeChild(childPeer,child,child.handoffId!);assert.deepEqual(claudeChild(home,childPeer.id)?.modelProfile,{model:'foreground-canonical',effort:'high'});
  atomicJson(claudeChildFile(home,childPeer.id),child);
  f.store.saveEndpoint({...endpoint,nativeProfile:{model:'foreground-canonical',effective:{effort:'high'},runtimeEffort:'medium',observedAt:Date.now()}});
  lifecycle(f.broker).returnClaudeChild(childPeer,child,child.handoffId!);assert.deepEqual(claudeChild(home,childPeer.id)?.modelProfile,{model:'foreground-canonical',effort:'medium'});
  atomicJson(claudeChildFile(home,childPeer.id),child);
  f.store.saveEndpoint({...endpoint,nativeProfile:{model:'foreground-canonical',effective:{effort:'high'},runtimeEffort:null,observedAt:Date.now()}});
  lifecycle(f.broker).returnClaudeChild(childPeer,child,child.handoffId!);assert.deepEqual(claudeChild(home,childPeer.id)?.modelProfile,{model:'foreground-canonical'});
  atomicJson(claudeChildFile(home,childPeer.id),child);
  f.store.saveEndpoint({...endpoint,nativeProfile:{model:'foreground-canonical',effective:{effort:'high'},runtimeEffort:'medium',effortUnverified:true,observedAt:Date.now()}});
  lifecycle(f.broker).returnClaudeChild(childPeer,child,child.handoffId!);assert.deepEqual(claudeChild(home,childPeer.id)?.modelProfile,{model:'foreground-canonical'});
  assert.equal(f.broker.profiles.verificationPending(childPeer),false);
});

test('托管暂停和模型核对期间仍准备通知',async t=>{
  const f=owned(t);(f.broker as any).receive=()=>({status:'held',messages:[],hosting:{phase:'released'}});
  let notices=0;(f.broker as any).runtimeHealth.prepareNotices=async()=>{notices++;return[];};
  await f.broker.dispatch('receive',actor);assert.equal(notices,1);
  (f.broker as any).receive=()=>({status:'held',messages:[],partner_profile:{delivery_held:true}});
  await f.broker.dispatch('receive',actor);assert.equal(notices,1);
});
