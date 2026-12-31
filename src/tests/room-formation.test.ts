import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import path from 'node:path';
import {RoomFormation,type RoomFormationActivationRecord,type RoomFormationHostPolicy,
  type RoomFormationInventoryRequest,type RoomFormationPorts} from '../broker/rooms/formation.js';
import {formationActivation,formationCreationPermission,reserveFormationActivation,sourcePermission} from '../broker/rooms/formation-activation.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {HOSTS} from '../shared/host-metadata.js';
import type {RoomFormationChoice,RoomFormationPlan} from '../shared/room-formation.js';
import {Store} from '../storage/store.js';
import type {Actor,Host,Peer} from '../types.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';
import {legacyFormationWait} from './support/legacy-formation.js';
import {modelTraces} from './support/model-traces.js';
import {AGY_TYPED_PROOF,answerTypedFormation,openTypedFormation} from '../broker/rooms/agy-typed-formation.js';

function fixture(t:TestContext,initiator:Host='claude'){
  const store=new Store(':memory:');t.after(()=>store.close());
  const register=(host:Host,id:string,owner:Peer['owner']='user')=>{
    const input=registration(host,id);
    if(host==='agy'&&owner==='user')input.endpoint={...input.endpoint,mode:'agy-foreground',nativeSession:{interactive:true}};
    const peer=store.register(input);
    return owner==='user'?peer:store.updatePeer(peer.id,{owner});
  };
  const self=register(initiator,'origin');
  const actor=(callId:string,peer=self):Actor=>({host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId});
  const hostPolicies=HOSTS.map(host=>({host,installed:true,enabled:true,canAttach:host!=='agy',canCreate:true,
    ...(host==='agy'?{requiresResumeOwnership:true}:{})})) as RoomFormationHostPolicy[];
  const proof=Object.freeze({accepted:true}),waiting=new Set<string>(),unsupported=new Set<string>(),reservations:RoomFormationActivationRecord[][]=[];
  const uncertain=new Set<Host>(),observed:RoomFormationInventoryRequest[]=[],rules=t.mock.fn((peer:Peer)=>!waiting.has(peer.id));
  const slots=(plan:RoomFormationPlan)=>Object.fromEntries(plan.slots.map(slot=>[slot.host,slot]));
  const ports:RoomFormationPorts={
    policies:()=>hostPolicies,
    observe:async input=>{
      observed.push(input);
      return{complete:!uncertain.has(input.policy.host),candidates:input.attachable.map(peer=>({kind:'attach',peerId:peer.id}))};
    },
    supportsRoom:peer=>!unsupported.has(peer.id),rulesAdopted:rules,
    authorizeNative:(_actor,value)=>{if(value!==proof)throw new BridgeError('native_required','需要原生确认。');},
    withRosterChange:async(_ids,work)=>work(),
    reserve:({peer,requestedProfile})=>store.setSetting('partnerProfile:'+peer.id,requestedProfile??null),
    acceptDraft:input=>{
      const peer=store.resolve(input.actor)!,room=store.rooms.roomFor(peer.id)!;
      const saved=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:peer.id,
        body:input.message,callId:input.actor.callId,addressees:[],broadcast:true,topic:{id:'first-topic'}});
      return{message_id:saved.message.id};
    },
    committed:(_receipt,activations)=>reservations.push(activations),
  };
  return{store,self,register,actor,hostPolicies,proof,waiting,unsupported,reservations,uncertain,observed,slots,ports,
    formation:new RoomFormation(store,ports)};
}

test('用户指定的入口失效时保留候选位置和修复步骤，已有的可信窗口仍可选择',async t=>{
  const f=fixture(t),actor=f.actor('入口'),policy=f.hostPolicies.find(p=>p.host==='codex')!;
  const hint={zh:'请改正 hosts.codex.command 的程序路径。',en:'Correct hosts.codex.command.'};
  Object.assign(policy,{installed:false,canCreate:false,creationReasonCode:'launch_command_missing',creationIssue:hint});
  const plan=await f.formation.prepare(actor);
  assert.equal(f.slots(plan).codex!.mode,'unavailable');
  const blocked=f.slots(plan).codex!.status_text!;
  assert.ok(blocked.zh.startsWith(hint.zh));
  assert.match(blocked.zh,/nxbridge config set hosts\.codex\.enabled false.*以后组房间/);
  await assert.rejects(f.formation.claim(actor,plan,f.proof),{code:'launch_command_missing',message:blocked.zh});
  f.register('codex','原窗口');
  const refreshed=await f.formation.refresh(actor,plan);
  assert.deepEqual(f.slots(refreshed).codex!.candidates.map(c=>c.kind),['attach']);
  assert.deepEqual(f.slots(refreshed).codex!.status_text,hint);
  const form=await f.formation.claim(actor,refreshed,f.proof);
  await f.formation.commit(actor,{...form,selections:{codex:f.slots(refreshed).codex!.candidates[0]!.key}},f.proof);
});

function typedFixture(t:TestContext){
  const f=fixture(t,'agy'),actor={...f.actor('typed'),formationCapability:2 as const};
  f.ports.authorizeNative=(_actor,proof)=>assert.equal(proof,AGY_TYPED_PROOF);
  const open=async(plan:RoomFormationPlan)=>{
    const prompt=await openTypedFormation(f.formation,actor,plan.plan_id,plan.version);
    assert.ok(prompt);return prompt;
  };
  return{...f,actor,open,answer:answerTypedFormation.bind(null,f.formation,actor)};
}

test('Gemini 按用户看到的顺序一次收齐所有宿主的编号，只提交原草稿',async t=>{
  const {register,formation,actor,open,answer,store}=typedFixture(t);
  register('claude','窗口甲');const codex=register('codex','窗口乙');
  const plan=await formation.prepare(actor,{draft:{message:'最初的原稿'}});
  const prompt=await open(plan);
  assert.equal(prompt.title,'选择要加入房间的会话：');
  assert.equal(prompt.items.length,2);
  assert.match(prompt.items[0]!.question,/原草稿/);
  assert.doesNotMatch(JSON.stringify(prompt.items),/最初的原稿|lease_id|"key"/);
  for(const choices of [[[0]],[[0],[0,1]],[[0],[2]]])assert.equal(await answer(prompt,choices),'stale');
  assert.equal(store.rooms.list().length,0);
  const choices=prompt.items.map(({question})=>[question.includes('Codex')?0:1]);
  assert.equal(await answer(JSON.parse(JSON.stringify(prompt)),choices),'done');
  const receipt=formation.inspect(actor,plan.plan_id).receipt!;
  assert.ok(receipt.members.some(member=>member.member_id===codex.id));
  assert.ok(receipt.members.some(member=>member.host==='claude'&&member.kind==='new'));
  assert.deepEqual(store.rooms.history(receipt.room_id).map(message=>message.body),['最初的原稿']);
});

test('Gemini 选中已离开的候选后重画同一计划，过期编号和旧取消不能影响新租约',async t=>{
  const {register,formation,actor,open,answer,store}=typedFixture(t);
  const departed=register('codex','已关闭'),plan=await formation.prepare(actor,{draft:{message:'保留草稿'}});
  const prompt=await open(plan);
  store.updatePeer(departed.id,{state:'offline'});
  const fresh=await answer(prompt,[[0]]);
  assert.ok(typeof fresh==='object');
  assert.equal(fresh.plan_id,prompt.plan_id);assert.ok(fresh.version>prompt.version);
  assert.notEqual(fresh.lease_id,prompt.lease_id);
  assert.deepEqual(fresh.items[0]!.options.map(option=>option.label),['新建后台 Codex']);
  assert.equal(await answer(prompt,[[0]]),'stale');
  assert.equal(await answer(prompt,undefined),'stale');
  assert.equal(store.rooms.list().length,0);
  assert.equal(await answer(fresh,undefined),'cancelled');
  assert.equal(formation.inspect(actor,plan.plan_id).status,'cancelled');
});

test('Gemini 计划版本已刷新则重新确认，选择所在宿主停用后不得自动提交剩余成员',async t=>{
  const {register,formation,actor,open,answer,store,hostPolicies}=typedFixture(t);
  register('codex','待核验');
  const plan=await formation.prepare(actor),prompt=await open(plan);
  const latest=await formation.refresh(actor,plan);
  const fresh=await answer(prompt,[[0]]);
  assert.ok(typeof fresh==='object');assert.equal(fresh.version,latest.version);
  assert.notEqual(fresh.lease_id,prompt.lease_id);
  hostPolicies.find(policy=>policy.host==='codex')!.enabled=false;
  assert.equal(await answer(fresh,[[0]]),'stale');
  assert.equal(store.rooms.list().length,0);
});

test('Gemini 已排队的组队计划可以保留、重新核对成员和取消',async t=>{
  const {register,formation,actor,open,answer,store}=typedFixture(t);
  register('codex','候选');
  const plan=await formation.prepare(actor,{draft:{message:'原草稿'}});
  legacyFormationWait(t,formation);
  assert.equal(await answer(await open(plan),[[0]]),'done');
  const queued=formation.inspect(actor,plan.plan_id);
  assert.equal(queued.status,'queued');
  const manage=await open(queued);
  assert.deepEqual(manage.items[0]!.options.map(option=>option.label),['保留计划','取消计划','重新核对成员']);
  assert.equal(await answer(manage,[[0]]),'done');
  assert.equal(formation.inspect(actor,plan.plan_id).status,'queued');
  const repick=await answer(await open(queued),[[2]]);
  assert.ok(typeof repick==='object');assert.match(repick.items[0]!.question,/原草稿/);
  legacyFormationWait(t,formation);
  assert.equal(await answer(repick,[[1]]),'done');
  assert.equal(await answer(await open(formation.inspect(actor,plan.plan_id)),[[1]]),'cancelled');
  assert.equal(store.rooms.list().length,0);
});

test('组队一次确认所有候选并原子写入完整名单、设置、原草稿和回执',async t=>{
  const f=fixture(t),opened=f.register('codex','existing'),actor=f.actor('first-send');
  const request={draft:{message:'发给全体'},requestedProfiles:{agy:{model:'gemini-test',effort:'high'}}};
  const [plan,repeated]=await Promise.all([f.formation.prepare(actor,request),f.formation.prepare(actor,request)]);
  assert.deepEqual(repeated,plan);
  const slots=f.slots(plan);
  assert.equal(slots.claude?.mode,'self');assert.equal(slots.codex?.mode,'choose');assert.equal(slots.agy?.mode,'auto_create');
  assert.deepEqual(slots.codex?.candidates.map(candidate=>candidate.kind),['attach','new']);
  assert.equal(slots.agy?.candidates[0]?.facts.model,'gemini-test');
  assert.equal(f.store.cooperationFor(f.self.id),undefined);
  assert.equal(f.store.selections.pending(f.self.id,f.self.sessionId!),false);
  assert.throws(()=>f.store.selections.view(actor,plan.plan_id,DEFAULT_CONFIG),{code:'selection_expired'});
  await assert.rejects(f.formation.prepare(actor,{...request,draft:{message:'换正文'}}),{code:'idempotency_conflict'});
  await assert.rejects(f.formation.commitAutomatic(actor,plan),{code:'formation_choice_required'});
  await assert.rejects(f.formation.claim(actor,plan,{}),{code:'native_required'});
  const obsolete=await f.formation.claim(actor,plan,f.proof),form=await f.formation.claim(actor,plan,f.proof);
  assert.equal(JSON.stringify(f.formation.inspect(actor,plan.plan_id)).includes(form.lease_id),false);
  const selection:RoomFormationChoice={...plan,lease_id:form.lease_id,selections:{codex:slots.codex!.candidates[0]!.key}};
  await assert.rejects(f.formation.commit(actor,{...selection,lease_id:obsolete.lease_id},f.proof),{code:'formation_lease_changed'});
  await assert.rejects(f.formation.commit(actor,{...selection,selections:{}},f.proof),{code:'formation_choice_required'});
  await assert.rejects(f.formation.commit(actor,selection,{}),{code:'native_required'});
  const receipt=await f.formation.commit(actor,selection,f.proof);
  assert.deepEqual(await f.formation.commit(actor,selection,{}),receipt,'回执重放不再使用已消费的原生确认');
  await assert.rejects(f.formation.commit(actor,{...selection,selections:{codex:slots.codex!.candidates[1]!.key}},f.proof),{code:'idempotency_conflict'});
  assert.equal(JSON.stringify(receipt).includes(form.lease_id),false);
  assert.equal((await f.formation.prepare(actor,request)).receipt?.room_id,receipt.room_id);
  assert.equal(f.store.rooms.room(receipt.room_id)?.kind,'room');
  assert.equal(f.store.pairs().length,0);
  assert.deepEqual(receipt.members.map(member=>[member.host,member.kind,member.activation]),
    [['claude','self','live'],['codex','attach','live'],['agy','new','starting']]);
  assert.equal(receipt.members[1]?.member_id,opened.id);
  assert.equal(f.reservations.length,1);
  assert.deepEqual(f.reservations[0]?.map(row=>row.requestedProfile),[undefined,{model:'gemini-test',effort:'high'}]);
  assert.deepEqual(f.store.rooms.history(receipt.room_id).map(message=>message.id),[receipt.draft_message_id]);
  assert.equal(f.store.rooms.deliveries(receipt.draft_message_id!).length,2);
});

for(const initiator of HOSTS)test(`每个 ${initiator} 发起者按相同宿主列表自动补齐其余空槽`,async t=>{
  const f=fixture(t,initiator),actor=f.actor('automatic');
  for(const policy of f.hostPolicies)policy.defaultProfile={model:'host-default'};
  const plan=await f.formation.prepare(actor);
  assert.equal(f.slots(plan)[initiator]?.mode,'self');
  assert.ok(plan.slots.filter(slot=>slot.host!==initiator).every(slot=>slot.mode==='auto_create'));
  assert.ok(plan.slots.filter(slot=>slot.host!==initiator).every(slot=>slot.requested_profile?.model==='host-default'));
  await assert.rejects(f.formation.claim(actor,plan,{}),{code:'formation_choice_not_required'});
  const receipt=await f.formation.commitAutomatic(actor,plan);
  assert.equal(f.store.rooms.members(receipt.room_id).length,3);
  assert.equal(receipt.draft_sent,false);
  assert.equal(f.reservations[0]?.length,2);
  assert.ok(f.reservations[0]?.every(activation=>activation.requestedProfile===undefined));
});

test('清单未核实时要求原生选择，停用宿主后仅补齐其余空槽',async t=>{
  const f=fixture(t),actor=f.actor('availability');
  f.uncertain.add('agy');
  const initial=await f.formation.prepare(actor);
  assert.equal(initial.reason_code,undefined);
  assert.equal(f.slots(initial).agy?.reason_code,'inventory_unverified');
  assert.equal(f.slots(initial).agy?.mode,'choose');
  await assert.rejects(f.formation.commitAutomatic(actor,initial),{code:'formation_choice_required'});
  assert.equal(f.store.peers().length,1);
  f.hostPolicies.find(policy=>policy.host==='agy')!.enabled=false;
  const refreshed=await f.formation.refresh(actor,initial);
  assert.equal(refreshed.plan_id,initial.plan_id);assert.equal(refreshed.version,initial.version+1);
  assert.equal(f.slots(refreshed).agy,undefined);
  const receipt=await f.formation.commitAutomatic(actor,refreshed);
  assert.deepEqual(receipt.members.map(member=>member.host),['claude','codex']);
});

test('空槽核验之后若出现候选，不擅自启动后台或提交原草稿',async t=>{
  const f=fixture(t),actor=f.actor('race');
  const plan=await f.formation.prepare(actor,{draft:{message:'保留原草稿'}});
  f.ports.withRosterChange=async(_ids,work)=>{f.register('codex','arrived');return work();};
  await assert.rejects(f.formation.commitAutomatic(actor,plan),{code:'formation_changed'});
  assert.equal(f.store.rooms.list().length,0);assert.equal(f.reservations.length,0);
  const refreshed=await f.formation.refresh(actor,plan);
  assert.equal(f.slots(refreshed).codex?.mode,'choose');
});

test('未收到规则的候选仍须在提交事务内保持房间能力，确认后只提交一次',async t=>{
  const f=fixture(t),actor=f.actor('candidate-rules'),target=f.register('codex','原窗口');
  f.waiting.add(target.id);
  const plan=await f.formation.prepare(actor,{draft:{message:'等规则后继续'}});
  const slot=f.slots(plan).codex!;
  assert.equal(slot.mode,'choose');
  assert.equal(slot.candidates[0]?.facts.rules_ready,false);
  assert.deepEqual(slot.candidates.map(item=>item.kind),['attach','new']);
  const form=await f.formation.claim(actor,plan,f.proof),choice={...form,selections:{codex:slot.candidates[0]!.key}};
  f.ports.withRosterChange=async(_ids,work)=>{f.unsupported.add(target.id);return work();};
  await assert.rejects(f.formation.commit(actor,choice,f.proof),{code:'formation_changed'});
  assert.ok(f.observed.some(input=>input.selected?.peerId===target.id));
  assert.equal(f.store.rooms.list().length,0);
  assert.equal(f.reservations.length,0);
  assert.equal(f.formation.inspect(actor,plan.plan_id).status,'pending');
  f.ports.withRosterChange=async(_ids,work)=>work();f.unsupported.clear();
  const receipt=await f.formation.commit(actor,choice,f.proof);
  assert.equal(receipt.members.find(member=>member.host==='codex')?.member_id,target.id);
  assert.equal(f.store.rooms.message(receipt.draft_message_id!)?.body,'等规则后继续');
});

test('关闭隐式创建后空库存仍提供明确的新建选择，旧自动方案不得提交',async t=>{
  const f=fixture(t),actor=f.actor('implicit-policy'),policy=f.hostPolicies.find(value=>value.host==='codex')!;
  const plan=await f.formation.prepare(actor,{draft:{message:'明确新建后发送'}});
  assert.equal(f.slots(plan).codex?.mode,'auto_create');
  const roster=f.ports.withRosterChange;
  f.ports.withRosterChange=async(_ids,work)=>{policy.canAutoCreate=false;return work();};
  await assert.rejects(f.formation.commitAutomatic(actor,plan),{code:'formation_changed'});
  assert.equal(f.store.rooms.list().length,0);
  assert.equal(f.reservations.length,0);
  f.ports.withRosterChange=roster;
  const refreshed=await f.formation.refresh(actor,plan),slot=f.slots(refreshed).codex!;
  assert.equal(slot.mode,'choose');
  assert.deepEqual(slot.candidates.map(item=>item.kind),['new']);
  await assert.rejects(f.formation.commitAutomatic(actor,refreshed),{code:'formation_choice_required'});
  const form=await f.formation.claim(actor,refreshed,f.proof);
  const receipt=await f.formation.commit(actor,{...form,selections:{codex:slot.candidates[0]!.key}},f.proof);
  assert.equal(receipt.members.find(member=>member.host==='codex')?.kind,'new');
  assert.equal(f.store.rooms.message(receipt.draft_message_id!)?.body,'明确新建后发送');
});

for(const transition of ['直接核实为空','先无法核实','先停用宿主'])test(`所选现有窗口消失后（${transition}）仍须明确选择新建`,async t=>{
  const f=fixture(t),actor=f.actor('original-choice'),target=f.register('codex','原候选');
  const plan=await f.formation.prepare(actor,{draft:{message:'保留原草稿'}});
  const form=await f.formation.claim(actor,plan,f.proof);
  const selected=f.slots(plan).codex!.candidates.find(candidate=>candidate.kind==='attach')!.key;
  f.store.updatePeer(target.id,{state:'offline'});
  await assert.rejects(f.formation.commit(actor,{...form,selections:{codex:selected}},f.proof),{code:'formation_changed'});
  let before=plan;
  if(transition==='先无法核实'){
    f.uncertain.add('codex');
    before=await f.formation.refresh(actor,before);
    assert.equal(f.slots(before).codex?.mode,'choose');
    f.uncertain.clear();
  }else if(transition==='先停用宿主'){
    const policy=f.hostPolicies.find(candidate=>candidate.host==='codex')!;
    policy.enabled=false;f.uncertain.add('agy');
    before=await f.formation.refresh(actor,before);
    assert.equal(f.slots(before).codex,undefined);
    assert.equal(f.slots(before).agy?.mode,'choose');
    policy.enabled=true;f.uncertain.clear();
  }
  const refreshed=await f.formation.refresh(actor,before),slot=f.slots(refreshed).codex!;
  assert.equal(slot.mode,'choose');
  assert.deepEqual(slot.candidates.map(candidate=>candidate.kind),['new']);
  await assert.rejects(f.formation.commitAutomatic(actor,refreshed),{code:'formation_choice_required'});
  assert.equal(f.store.rooms.list().length,0);
  const selections=Object.fromEntries(refreshed.slots.filter(value=>value.mode==='choose').map(value=>[value.slot_id,value.candidates[0]!.key]));
  const receipt=await f.formation.commit(actor,{...form,version:refreshed.version,selections},f.proof);
  assert.equal(receipt.members.find(member=>member.host==='codex')?.kind,'new');
  assert.equal(f.store.rooms.message(receipt.draft_message_id!)?.body,'保留原草稿');
});

test('核验不完整时保留已确认候选，未登记房间能力的窗口只能跳过',async t=>{
  const f=fixture(t),actor=f.actor('incomplete'),candidate=f.register('codex','verified-codex');
  f.uncertain.add('codex');
  const plan=await f.formation.prepare(actor);
  assert.deepEqual(f.slots(plan).codex?.candidates.map(candidate=>candidate.kind),['attach','new']);
  assert.equal(f.slots(plan).codex?.mode,'choose');
  assert.equal(f.slots(plan).agy?.mode,'auto_create');
  f.uncertain.clear();
  const endpoint=f.store.endpoint(candidate.id)!;
  f.store.saveEndpoint({...endpoint,epoch:'ambiguous',address:'unix://ambiguous'});
  const ambiguous=await f.formation.refresh(actor,plan);
  assert.equal(f.slots(ambiguous).codex?.reason_code,'inventory_unverified');
  assert.equal(f.slots(ambiguous).agy?.mode,'auto_create');
  f.store.deactivate(candidate.id,'ambiguous');f.unsupported.add(candidate.id);
  const unsupported=await f.formation.refresh(actor,ambiguous);
  assert.deepEqual(f.slots(unsupported).codex?.candidates.map(candidate=>candidate.kind),['new']);
  assert.equal(f.slots(unsupported).codex?.reason_code,undefined);
  assert.match(f.slots(unsupported).codex!.status_text!.zh,/暂时不能加入房间/);
  f.unsupported.delete(candidate.id);
  const verified=await f.formation.refresh(actor,unsupported);
  assert.equal(f.slots(verified).codex?.mode,'choose');
  assert.deepEqual(f.slots(verified).codex?.candidates.map(item=>item.kind),['attach','new']);
});

test('已核实的现有窗口和已知启动故障分开描述',async t=>{
  const f=fixture(t),actor=f.actor('bad-launch'),candidate=f.register('codex','existing-without-launch');
  const policy=f.hostPolicies.find(value=>value.host==='codex')!;
  policy.canCreate=false;policy.creationReasonCode='workspace_untrusted';
  const plan=await f.formation.prepare(actor);
  assert.deepEqual(f.slots(plan).codex?.candidates.map(value=>value.kind),['attach']);
  assert.equal(f.slots(plan).codex?.mode,'choose');
  f.store.updatePeer(candidate.id,{state:'offline'});
  const noCandidate=await f.formation.refresh(actor,plan);
  assert.equal(noCandidate.reason_code,undefined);
  assert.equal(f.slots(noCandidate).codex?.reason_code,'workspace_untrusted');
  await assert.rejects(f.formation.commitAutomatic(actor,noCandidate),{code:'workspace_untrusted'});
});

test('当前会话的第二个草稿提示先处理原方案，原始发送调用与正文保留',async t=>{
  const f=fixture(t),first=f.actor('first-draft'),other=f.actor('another-draft');
  const plan=await f.formation.prepare(first,{draft:{message:'原草稿'}});
  await assert.rejects(f.formation.prepare(other,{draft:{message:'后续草稿'}}),{
    code:'formation_pending',formation_plan:plan,draft_pending:true,
  });
  const receipt=await f.formation.commitAutomatic(first,plan);
  assert.equal(f.store.rooms.message(receipt.draft_message_id!)?.body,'原草稿');
  await assert.rejects(f.formation.prepare(other,{mode:'form'}),{code:'formation_already_in_room'});
});

test('隐式组队提交后按原请求重放回执，新的未指定模式请求在原房间扩容',async t=>{
  const f=fixture(t),first=f.actor('initial-form'),later=f.actor('later-grow');
  const agy=f.hostPolicies.find(policy=>policy.host==='agy')!;
  agy.enabled=false;
  const request={draft:{message:'只发一次'},requestedProfiles:{codex:{model:'codex-original'}}};
  assert.equal(f.formation.replay(first,request),undefined);
  const plan=await f.formation.prepare(first,request),receipt=await f.formation.commitAutomatic(first,plan);
  const observations=f.observed.length,replayed=f.formation.replay(first,request);
  assert.deepEqual(replayed?.receipt,receipt);
  assert.deepEqual(await f.formation.prepare(first,request),replayed);
  assert.deepEqual(f.formation.replay(first,{...request,mode:'form'}),replayed);
  assert.throws(()=>f.formation.replay(first,{...request,mode:'grow'}),{code:'idempotency_conflict'});
  assert.throws(()=>f.formation.replay(first,{...request,draft:{message:'换了正文'}}),{code:'idempotency_conflict'});
  await assert.rejects(f.formation.prepare(first,{...request,requestedProfiles:{codex:{model:'other'}}}),{code:'idempotency_conflict'});
  assert.equal(f.observed.length,observations);
  assert.equal(f.store.rooms.history(receipt.room_id).length,1);
  assert.equal(f.formation.replay(later),undefined);
  agy.enabled=true;
  const growth=await f.formation.prepare(later),grown=await f.formation.commitAutomatic(later,growth);
  assert.equal(grown.room_id,receipt.room_id);
  assert.equal(f.formation.replay(later)?.receipt?.room_id,receipt.room_id);
  assert.equal(f.store.rooms.list().length,1);
  assert.equal(f.store.rooms.members(receipt.room_id).length,3);
});

test('同一窗口并行准备不同请求只登记一个方案，其余请求得到已登记方案',async t=>{
  const f=fixture(t);
  const calls=['并行请求甲','并行请求乙'].map(callId=>f.formation.prepare(f.actor(callId)));
  const results=await Promise.allSettled(calls),winner=results.find(result=>result.status==='fulfilled');
  const declined=results.find(result=>result.status==='rejected');
  assert.ok(winner&&declined);
  assert.deepEqual(declined.reason.formation_plan,winner.value);
  assert.equal(declined.reason.code,'formation_pending');
  assert.equal(declined.reason.draft_pending,false);
});

test('托管成员不能在离房后以原成员身份发起新组队',async t=>{
  const f=fixture(t),managed=f.register('codex','managed','nxbridge'),room=f.store.rooms.create([f.self.id,managed.id]);
  f.store.rooms.leave(room.id,managed.id,room.revision);
  await assert.rejects(f.formation.prepare(f.actor('try-new-room',managed)),{code:'formation_user_window_required'});
  assert.equal(f.store.rooms.members(room.id).length,1);
  assert.equal(f.store.rooms.list().length,1);
});

for(const prune of [false,true])test('曾主动离房的宿主必须经原生明确选择才创建新的成员'+(prune?'，历史已回收':''),async t=>{
  const f=fixture(t),former=f.register('codex','departed'),room=f.store.rooms.create([f.self.id,former.id]);
  f.store.rooms.leave(room.id,former.id,room.revision);f.store.updatePeer(former.id,{state:'offline'});
  if(prune){
    f.store.deactivate(former.id);
    f.store.maintain({historyMaxAgeMs:1,peerMaxIdleMs:1},Date.now()+1000);
    assert.equal(f.store.rooms.members(room.id,true).length,1);
    assert.equal(f.store.getPeer(former.id),undefined);
  }
  const actor=f.actor('grow-after-leave'),plan=await f.formation.prepare(actor,{mode:'grow'}),slots=f.slots(plan);
  assert.equal(slots.codex?.mode,'choose');assert.equal(slots.agy?.mode,'auto_create');
  assert.deepEqual(slots.codex?.candidates.map(value=>value.kind),['new']);
  await assert.rejects(f.formation.commitAutomatic(actor,plan),{code:'formation_choice_required'});
  assert.equal(f.store.rooms.members(room.id).length,1);
  const form=await f.formation.claim(actor,plan,f.proof);
  const receipt=await f.formation.commit(actor,{...form,selections:{codex:slots.codex!.candidates[0]!.key}},f.proof);
  assert.notEqual(receipt.members.find(value=>value.host==='codex')?.member_id,former.id);
  assert.equal(f.store.rooms.members(room.id).length,3);
});

for(const [name,steps] of modelTraces<{proof:string;choice:string;room:boolean;joined:boolean;aged:boolean}>('membershipPromotion'))
test('Quint 原配对投递与限时扩员 '+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const f=fixture(t),target=f.register('codex','paired'),pair=f.store.pair(f.self.id,target.id);
  const msg=f.store.accept(pair,f.self,'原配对消息','private');
  const attempt=f.store.claimPair(msg.id);assert.ok(attempt);
  const actor={...f.actor('grow'),formationCapability:2 as const};
  f.hostPolicies.find(policy=>policy.host==='agy')!.canAutoCreate=false;
  const first=await f.formation.prepare(actor,{mode:'grow'}),form=await f.formation.claim(actor,first,f.proof);
  const choice={...form,selections:{agy:f.slots(first).agy!.candidates[0]!.key}};
  let formation=f.formation;
  for(const {event,state} of steps){
    switch(event){
      case'init':break;
      case'choose':
        if(Date.now()>=first.expires_at)await assert.rejects(formation.submit(actor,first,choice,f.proof),{code:'formation_expired'});
        else await formation.submit(actor,first,choice,f.proof);
        break;
      case'auto':
        if(!f.store.rooms.promotionHold(pair.id))f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
        break;
      case'advance':await formation.advance(()=>true);break;
      case'clock':t.mock.timers.tick(300001);break;
      case'deadline':{
        t.mock.timers.tick(first.expires_at-Date.now());
        const saved=f.store.roomFormationPlans.get(first.plan_id)!;
        if(saved.status==='queued'){
          assert.equal(formation.inspect(actor,first.plan_id).status,'expired');
          assert.equal(formation.status(f.self)?.reason_code,'room_promotion_expired');
          assert.equal(formation.waiting(actor),undefined);
          await assert.rejects(formation.claim(actor,first,f.proof),{code:'formation_expired'});
          assert.equal(f.store.roomFormationPlans.get(first.plan_id)?.status,'queued','读取不写入名单事务');
        }
        await formation.advance(()=>true);break;
      }
      case'restart':f.store.recover();formation=new RoomFormation(f.store,f.ports);break;
      case'queue':case'hold':f.store.settlePairAttempt(msg.id,attempt,event==='queue'?'runtimeQueued':'held');break;
      case'wrongReceipt':f.store.settlePairAttempt(msg.id,{...attempt,attempts:attempt.attempts+1},'contextObserved');break;
      case'unattributed':
        f.store.deleteSetting('pairDelivery:'+msg.id);
        f.store.transition(msg.id,'unknown');break;
      case'unknown':f.store.transition(msg.id,'unknown');break;
      case'receipt':
        if(f.store.rooms.room(pair.id)?.kind==='pair')f.store.transition(msg.id,'contextObserved');
        else assert.ok(f.store.rooms.observeLegacyCodexDelivery(target.id,target.sessionId!,msg.id,'同一原生会话的回执',attempt));
        break;
      case'replace':{
        const endpoint=f.store.endpoint(f.self.id)!;
        f.store.deactivate(f.self.id,endpoint.epoch);f.store.saveEndpoint({...endpoint,epoch:'successor'});
        await formation.advance(()=>true);break;
      }
      case'retire':{
        const peer=f.store.updatePeer(target.id,{owner:'nxbridge'});
        const prior=f.store.pairAttempt(msg.id)!;
        const proof=prior.state==='runtimeQueued'?f.store.retireQueuedDelivery(prior,'已核验旧队列为空')!:prior;
        f.store.recordLegacyCodexRetirement(peer,f.store.endpoint(peer.id)!,new Map([[msg.id,proof]]));break;
      }
      default:assert.fail(event);
    }
    const room=f.store.rooms.room(pair.id)!;
    assert.equal(room.kind==='room',state.room,event);
    assert.equal(f.store.rooms.members(room.id).length===3,state.joined,event);
    const saved=f.store.roomFormationPlans.get(first.plan_id)!;
    if(state.choice==='waiting'){
      assert.equal(saved.status,'queued',event);
      const status=formation.status(f.self);
      if(state.room)assert.equal(status,undefined,'升级后不再提示原配对');
      else{
        assert.ok(status?.since!==undefined,event);
        assert.equal(Date.now()-status.since>=300000,state.aged,event);
        const deadline=new Date(first.expires_at).toTimeString().slice(0,5);
        assert.match(status?.status_text?.zh??'',/发给「paired」.*自动组好房间/);
        assert.ok(status?.status_text?.zh.includes('最晚等到 '+deadline));
        assert.ok(status?.status_text?.en.includes(deadline));
      }
    }
    if(state.choice==='expired'){
      const view=formation.inspect(actor,first.plan_id);
      assert.equal(view.status,'expired',event);
      if(saved.status==='expired')assert.match(view.status_text?.zh??'',/发给「paired」.*没有组好房间.*原配对照常可用/);
    }
    if(state.choice==='cancelled')assert.ok(['blocked','cancelled'].includes(saved.status),event);
    const copies=f.store.rooms.deliveries(msg.id);
    assert.equal(copies.length,1,event);
    const copy=copies[0]!;
    const proof=copy.state==='contextObserved'?'observed':copy.state==='runtimeQueued'?'queued':
      copy.state!=='unknown'?copy.state:f.store.rooms.isRetiredUnknown(copy,target.sessionId)?'retired':
      f.store.pairOrigin(msg.id,target.id,copy)?'unknown':'unattributed';
    assert.equal(proof,state.proof,event);
  }
  assert.equal(f.reservations.length,Number(steps.at(-1)!.state.joined));
  if(steps.at(-1)!.state.choice==='expired'&&formation.inspect(actor,first.plan_id).reason_code==='room_promotion_expired'){
    const retiredAt=f.store.roomFormationPlans.get(first.plan_id)!.retiredAt!;
    t.mock.timers.setTime(retiredAt+3599999);
    assert.equal(formation.status(f.self)?.reason_code,'room_promotion_expired');
    t.mock.timers.tick(1);
    assert.equal(formation.status(f.self),undefined);
    assert.equal(formation.inspect(actor,first.plan_id).reason_code,'room_promotion_expired');
    t.mock.timers.setTime(retiredAt+1000);
    f.store.unpair(pair.id);
    f.store.pair(f.self.id,f.register('codex','新搭档').id);
    assert.equal(formation.status(f.self),undefined);
  }
});

test('旧配对中的未知原文允许按 join 模式加入成员，未知原文仍只归原收件人',async t=>{
  const f=fixture(t),target=f.register('codex','paired'),pair=f.store.pair(f.self.id,target.id);
  const old=f.store.accept(pair,f.self,'原配对私信','private');
  assert.ok(f.store.claim(old.id));
  const actor=f.actor('grow'),initial=await f.formation.prepare(actor,{mode:'grow'});
  assert.equal(initial.reason_code,'room_promotion_pending');
  assert.equal(f.store.rooms.promotionHold(pair.id,'join')?.reason,'native_pending');
  await assert.rejects(f.formation.commitAutomatic(actor,initial),{code:'room_promotion_pending'});
  f.store.transition(old.id,'unknown');
  assert.equal(f.store.rooms.promotionHold(pair.id)?.reason,'retirement_unverified');
  const plan=await f.formation.refresh(actor,initial);
  assert.equal(plan.reason_code,undefined);
  const oldDelivery=f.store.rooms.deliveryFor(old.id,target.id);
  const receipt=await f.formation.commitAutomatic(actor,plan),added=receipt.members.find(value=>value.host==='agy')!;
  assert.equal(f.store.rooms.room(pair.id)?.kind,'room');
  assert.deepEqual(f.store.rooms.deliveryFor(old.id,target.id),oldDelivery);
  assert.equal(f.store.rooms.deliveryFor(old.id,added.member_id!),undefined);
});

test('同一计划第二次未作答才给独立终端入口，重复释放或已被取代的租约不计数',async t=>{
  const f=fixture(t),actor=f.actor('unanswered');
  f.register('codex','offered');
  const plan=await f.formation.prepare(actor);
  const stale=await f.formation.claim(actor,plan,f.proof),first=await f.formation.claim(actor,plan,f.proof);
  for(const form of [stale,first,first])assert.equal((await f.formation.release(actor,form,true)).terminal_command,undefined);
  const second=await f.formation.claim(actor,plan,f.proof);
  const released=await f.formation.release(actor,second,true);
  assert.equal(released.status,'pending');
  assert.equal(released.terminal_command,`nxbridge room form --member ${actor.memberId} --plan ${plan.plan_id}`);
  assert.ok(!JSON.stringify(released).includes(second.lease_id));
});

test('表单释放、刷新、取消及源窗口换代不会泄露租约或改变成员',async t=>{
  const f=fixture(t),actor=f.actor('lease'),target=f.register('codex','offered');
  const plan=await f.formation.prepare(actor);
  const offered=f.slots(plan).codex!.candidates[0]!.key;
  const form=await f.formation.claim(actor,plan,f.proof);
  assert.equal((await f.formation.release(actor,form)).status,'pending');
  const again=await f.formation.claim(actor,plan,f.proof);
  await assert.rejects(f.formation.commit(actor,{...form,selections:{codex:offered}},f.proof),{code:'formation_lease_changed'});
  assert.notEqual(again.lease_id,form.lease_id);
  const count=f.observed.length;
  assert.equal(f.formation.inspect(actor,plan.plan_id).status,'pending');
  assert.equal(f.observed.length,count);
  const refreshed=await f.formation.refresh(actor,plan,{agy:{model:'gemini-new'}});
  assert.equal(f.slots(refreshed).agy?.requested_profile?.model,'gemini-new');
  await assert.rejects(f.formation.commit(actor,{...again,selections:{codex:offered}},f.proof),{code:'formation_changed'});
  assert.deepEqual(await f.formation.release(actor,form),refreshed);
  await assert.rejects(f.formation.cancel(actor,form,f.proof),{code:'formation_lease_changed'});
  const cancelled=await f.formation.cancel(actor,again,f.proof);
  assert.equal(cancelled.status,'cancelled');
  assert.equal(cancelled.version,refreshed.version);
  assert.deepEqual(await f.formation.cancel(actor,again,{}),cancelled);
  assert.deepEqual(await f.formation.release(actor,again),cancelled);
  const next=f.actor('after-cancel'),nextPlan=await f.formation.prepare(next),nextForm=await f.formation.claim(next,nextPlan,f.proof);
  const nextChoice=f.slots(nextPlan).codex!.candidates[0]!.key;
  f.store.updatePeer(target.id,{sessionId:'rotated-target'});
  await assert.rejects(f.formation.commit(next,{...nextForm,selections:{codex:nextChoice}},f.proof),{code:'formation_changed'});
  const endpoint=f.store.endpoint(f.self.id)!;
  f.store.deactivate(f.self.id,endpoint.epoch);
  f.store.saveEndpoint({...endpoint,epoch:'rotated-origin'});
  assert.throws(()=>f.formation.inspect(next,nextPlan.plan_id),{code:'formation_expired'});
  assert.equal(f.store.rooms.list().length,0);
});

test('接受原草稿的事务失败会一起撤销成员、启动预留和回执',async t=>{
  const f=fixture(t),actor=f.actor('rollback'),request={draft:{message:'待接受'}};
  const plan=await f.formation.prepare(actor,request),accept=f.ports.acceptDraft;
  f.ports.acceptDraft=input=>{accept(input);throw new BridgeError('draft_rejected','提交未完成。');};
  await assert.rejects(f.formation.commitAutomatic(actor,plan),{code:'draft_rejected'});
  assert.equal(f.store.rooms.list().length,0);assert.equal(f.store.peers().length,1);
  assert.equal(f.reservations.length,0);assert.equal(f.formation.inspect(actor,plan.plan_id).status,'pending');
  f.ports.acceptDraft=accept;
  assert.equal((await f.formation.commitAutomatic(actor,plan)).draft_sent,true);
});

test('确定的草稿失败在保存点中撤销整个组队，过期调用不能重新提交',async t=>{
  const f=fixture(t),actor=f.actor('invalid'),request={draft:{message:'提交期间失效'}};
  const plan=await f.formation.prepare(actor,request),accept=f.ports.acceptDraft;
  f.ports.acceptDraft=input=>{accept(input);throw new BridgeError('ref_missing','引用已过期。');};
  await assert.rejects(f.formation.commitAutomatic(actor,plan),{code:'formation_draft_rejected',uncertain:false});
  assert.equal(f.store.rooms.list().length,0);assert.equal(f.store.peers().length,1);
  assert.equal(f.reservations.length,0);assert.equal(f.formation.replay(actor,request)?.status,'expired');
  f.ports.acceptDraft=accept;
  await assert.rejects(f.formation.commitAutomatic(actor,plan),{code:'formation_expired'});
  const next=f.actor('replacement'),replacement=await f.formation.prepare(next,{draft:{message:'替代消息'}});
  const receipt=await f.formation.commitAutomatic(next,replacement);
  assert.deepEqual(f.store.rooms.history(receipt.room_id).map(message=>message.body),['替代消息']);
});

test('结果未明、图片采集中或其他阶段的错误均不能结束已保存的原调用',async t=>{
  const f=fixture(t),actor=f.actor('uncertain'),request={draft:{message:'原稿'}};
  const plan=await f.formation.prepare(actor,request);
  const {reserve,acceptDraft}=f.ports;
  f.ports.reserve=()=>{throw new BridgeError('ref_missing','与正文无关。');};
  await assert.rejects(f.formation.commitAutomatic(actor,plan),{code:'ref_missing'});
  f.ports.reserve=reserve;
  f.ports.acceptDraft=()=>{throw new BridgeError('ref_pending','图片采集中。');};
  await assert.rejects(f.formation.commitAutomatic(actor,plan),{code:'ref_pending'});
  f.ports.acceptDraft=()=>{throw new DeliveryError('ref_missing','结果未明。',true);};
  await assert.rejects(f.formation.commitAutomatic(actor,plan),{code:'ref_missing',uncertain:true});
  assert.equal(f.formation.inspect(actor,plan.plan_id).status,'pending');
  f.ports.acceptDraft=acceptDraft;
  await assert.rejects(f.formation.prepare(f.actor('new'),{draft:{message:'新稿'}}),{code:'formation_pending'});
  assert.deepEqual(f.store.rooms.list(),[]);
});

test('同一观察端点后面的原生进程换代会使当前表单失效',async t=>{
  const f=fixture(t),actor=f.actor('native-generation'),target=f.register('codex','native-target');
  const endpoint=f.store.endpoint(target.id)!,origin=f.store.endpoint(f.self.id)!;
  f.store.saveEndpoint({...endpoint,native:{pid:11,procStart:'first'}});
  f.store.saveEndpoint({...origin,native:{pid:12,procStart:'first'}});
  const plan=await f.formation.prepare(actor),form=await f.formation.claim(actor,plan,f.proof);
  const key=f.slots(plan).codex!.candidates.find(candidate=>candidate.kind==='attach')!.key;
  f.ports.withRosterChange=async(_ids,work)=>{
    f.store.saveEndpoint({...endpoint,native:{pid:11,procStart:'replacement'}});
    return work();
  };
  await assert.rejects(f.formation.commit(actor,{...form,selections:{codex:key}},f.proof),{code:'formation_changed'});
  f.store.saveEndpoint({...origin,native:{pid:12,procStart:'replacement'}});
  assert.throws(()=>f.formation.inspect(actor,plan.plan_id),{code:'formation_expired'});
  assert.equal(f.store.rooms.list().length,0);
});

test('重新打开账本后同一次组队提交仍只返回原回执',async t=>{
  const f=fixture(t),temp=temporaryDirectory(),file=path.join(temp.directory,'formation.db');
  let store=new Store(file);
  t.after(async()=>{store.close();await temp.cleanup();});
  const peer=store.register(registration('codex','persisted-origin')),actor=f.actor('persisted-call',peer);
  const first=new RoomFormation(store,f.ports),plan=await first.prepare(actor);
  const ports={...f.ports,reserve:()=>{}};
  store.close();store=new Store(file);
  const reopened=new RoomFormation(store,ports);
  assert.deepEqual(reopened.inspect(actor,plan.plan_id),plan);
  const receipt=await reopened.commitAutomatic(actor,plan);
  store.close();store=new Store(file);
  assert.deepEqual(await new RoomFormation(store,ports).commitAutomatic(actor,plan),receipt);
  assert.equal(store.rooms.list().length,1);
  assert.equal(f.reservations.length,1);
});

test('已授权的自动扩员跨重启和表单到期继续，原配对升级不改变授权',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const f=fixture(t),temp=temporaryDirectory(),file=path.join(temp.directory,'queued.db');
  let store=new Store(file);
  t.after(async()=>{store.close();await temp.cleanup();});
  const claude=store.register(registration('claude','queued-origin')),codex=store.register(registration('codex','retained-codex'));
  const pair=store.rooms.create([claude.id,codex.id],{kind:'pair'}),actor={...f.actor('grow',claude),formationCapability:2 as const};
  f.ports.sourcePermission=()=> 'prompting';
  const formation=new RoomFormation(store,f.ports),plan=await formation.prepare(actor);
  assert.equal(plan.reason_code,undefined);
  legacyFormationWait(t,formation);
  assert.equal((await formation.submit(actor,plan)).status,'queued');
  assert.equal(formation.inspect({...actor,formationCapability:1},plan.plan_id).status,'pending','旧客户端继续收到可识别的计划');
  assert.equal(f.reservations.length,0);
  store.close();store=new Store(file);
  const resumed=new RoomFormation(store,{...f.ports,reserve:()=>{}});
  t.mock.timers.tick(1_201_000);store.selections.maintain();
  assert.equal(resumed.inspect(actor,plan.plan_id).status,'queued');
  assert.equal(store.rooms.members(pair.id).length,2);
  store.rooms.adoptPair(pair.id,pair.revision);
  await resumed.advance(()=>true);await resumed.advance(()=>true);
  const result=await resumed.submit(actor,plan);
  assert.equal(result.status,'committed');
  assert.equal(store.rooms.members(pair.id).length,3);
  assert.equal(f.reservations.length,1);
  assert.equal(f.reservations[0]?.[0]?.sourcePermission,'prompting');
});

test('队列保持原生选择和原草稿，取消与后台提交相撞时只应用一次授权',async t=>{
  const f=fixture(t),actor={...f.actor('queued-draft'),formationCapability:2 as const};
  const first=f.register('codex','first-candidate'),second=f.register('codex','second-candidate');
  legacyFormationWait(t,f.formation);
  const plan=await f.formation.prepare(actor,{draft:{message:'原消息'}}),form=await f.formation.claim(actor,plan,f.proof);
  const slot=f.slots(plan).codex!,original=slot.candidates.find(item=>item.facts.name===first.name)!;
  const choice={...form,selections:{codex:original.key}};
  await assert.rejects(f.formation.submit(actor,plan,choice,{}),{code:'native_required'});
  const queued=await f.formation.submit(actor,plan,choice,f.proof);
  assert.equal(queued.status,'queued');
  assert.deepEqual(await f.formation.submit(actor,plan,choice,{}),queued);
  const manage=await f.formation.claim(actor,plan,f.proof);
  let atRoster!:()=>void,allowRoster!:()=>void;
  const reached=new Promise<void>(resolve=>{atRoster=resolve;}),apply=new Promise<void>(resolve=>{allowRoster=resolve;});
  const change=f.ports.withRosterChange;
  f.ports.withRosterChange=async(_ids,work)=>{atRoster();await apply;return work();};
  const advancing=f.formation.advance(()=>true);await reached;
  const reopened=await f.formation.cancel(actor,manage,f.proof,true);
  allowRoster();await advancing;
  assert.equal(reopened.status,'pending');assert.equal(f.store.rooms.list().length,0);
  f.ports.withRosterChange=change;
  const refreshed=await f.formation.refresh(actor,reopened),next=await f.formation.claim(actor,refreshed,f.proof);
  const select=f.slots(refreshed).codex!.candidates.find(item=>item.facts.name===second.name)!;
  const receipt=await f.formation.commit(actor,{...next,selections:{codex:select.key}},f.proof);
  assert.equal(f.store.rooms.history(receipt.room_id)[0]?.body,'原消息');
  assert.equal(receipt.members.find(value=>value.host==='codex')?.member_id,second.id);
  assert.equal(f.reservations.length,1);
});

test('状态起点从组队排队算起，重复提交和等待期间保持',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const f=fixture(t),actor={...f.actor('formation-since'),formationCapability:2 as const};
  const other=f.register('codex','待结算');
  const pair=f.store.pair(f.self.id,other.id),message=f.store.accept(pair,f.self,'未结算原稿','pending');
  assert.ok(f.store.claim(message.id));
  const plan=await f.formation.prepare(actor);
  t.mock.timers.tick(60_000);
  assert.equal((await f.formation.submit(actor,plan)).status,'queued');
  assert.equal(f.formation.status(f.self)?.since,61_000);
  t.mock.timers.tick(120_000);
  assert.equal((await f.formation.submit(actor,plan)).status,'queued');
  await f.formation.advance(()=>true);
  assert.equal(f.formation.status(f.self)?.since,61_000);
});

test('规则缺口不阻止旧方案继续，宿主停用时保留已确认的原草稿',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const f=fixture(t),actor={...f.actor('queued-blocked'),formationCapability:2 as const};
  legacyFormationWait(t,f.formation);
  const plan=await f.formation.prepare(actor,{draft:{message:'仍待处理的原草稿'}});
  assert.equal((await f.formation.submit(actor,plan)).status,'queued');
  f.hostPolicies.find(policy=>policy.host==='codex')!.enabled=false;
  await f.formation.advance(()=>true);
  const blocked=f.formation.inspect(actor,plan.plan_id);
  assert.equal(blocked.status,'blocked');assert.equal(blocked.reason_code,'host_disabled');
  t.mock.timers.tick(1_207_000);f.store.selections.maintain();
  assert.deepEqual(f.formation.waiting(actor),{plan:blocked,pending_plan:true,pending_draft:true});
  await assert.rejects(f.formation.prepare({...actor,callId:'later'},{draft:{message:'后来消息'}}),{code:'formation_pending'});
  assert.equal(f.store.rooms.list().length,0);
});

for(const draft of [false,true])test(`原生清空对话后${draft?'原草稿授权失效':'同一房间成员的扩员授权继续'}`,async t=>{
  const f=fixture(t),register=(sessionId:string)=>{
    const initial=sessionId==='before-clear';
    const input=registration('claude',sessionId,{contextStart:true,contextReason:'reset',...(initial?{permission:'bypass' as const}:{permission:'unknown' as const})});
    return f.store.register({...input,endpoint:{...input.endpoint,configHome:process.cwd(),procStart:'bound-origin',epoch:'same-endpoint',
      ...(initial?{nativePermission:{permission:'bypass',mode:'bypassPermissions',observedAt:Date.now()}}:{})}});
  };
  const peer=register('before-clear'),retained=f.register('agy','retained','nxbridge');
  const room=f.store.rooms.create([peer.id,retained.id]);
  const binding=f.store.bindings.current(peer.id)!;
  const actor={...f.actor('before-clear',peer),formationCapability:2 as const,binding:{key:binding.key,epoch:binding.epoch}};
  legacyFormationWait(t,f.formation);
  f.ports.sourcePermission=peer=>sourcePermission(f.store,peer);
  f.ports.reserve=activation=>reserveFormationActivation(f.store,activation);
  const plan=await f.formation.prepare(actor,draft?{draft:{message:'只属于旧对话'}}:{});
  assert.equal((await f.formation.submit(actor,plan)).status,'queued');
  assert.equal(f.store.endContext(actor,'reset'),true);
  await f.formation.advance(()=>true);
  assert.equal(f.formation.status(peer)?.status,'queued');
  const cleared=register('after-clear');assert.equal(cleared.id,peer.id);
  assert.equal(cleared.permission,'unknown');
  assert.equal(sourcePermission(f.store,cleared),'unknown','同一 Claude 进程换对话也不得继承旧的权限快照');

  f.store.updatePeer(cleared.id,{permission:'bypass'});
  f.store.saveEndpoint({...f.store.endpoint(cleared.id)!,nativePermission:{permission:'bypass',mode:'bypassPermissions',observedAt:Date.now()}});
  const renewed=f.store.peer(cleared.id);
  assert.equal(sourcePermission(f.store,renewed),'bypass');
  await f.formation.advance(()=>true);
  assert.equal(f.formation.status(cleared)?.status,draft?'blocked':'committed');
  assert.equal(f.store.rooms.members(room.id).length,draft?2:3);
  assert.equal(f.store.rooms.history(room.id).length,0);
  if(!draft){
    const codex=f.store.rooms.members(room.id).find(member=>f.store.peer(member.peerId).host==='codex')!;
    const activation=formationActivation(f.store,codex.peerId)!;
    assert.equal(activation.permission,'unknown');
    assert.equal(formationCreationPermission(f.store,activation,renewed,'codex'),'prompting');
  }
});

test('管理表单打开时自动提交，放回、取消和重新选择都返回原回执',async t=>{
  const f=fixture(t),actor={...f.actor('manage-race'),formationCapability:2 as const};
  legacyFormationWait(t,f.formation);
  const plan=await f.formation.prepare(actor);
  assert.equal((await f.formation.submit(actor,plan)).status,'queued');
  const manage=await f.formation.claim(actor,plan,f.proof);
  await f.formation.advance(()=>true);
  const committed=f.formation.inspect(actor,plan.plan_id);
  assert.equal(committed.status,'committed');assert.equal(f.reservations.length,1);
  assert.deepEqual(await f.formation.release(actor,manage),committed);
  assert.deepEqual(await f.formation.cancel(actor,manage,f.proof),committed);
  assert.deepEqual(await f.formation.cancel(actor,manage,f.proof,true),committed);
});

for(const expired of [false,true])test(`补处理旧版规则等待不会替用户选成员或唤回过期方案：${expired}`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const f=fixture(t),actor={...f.actor('old-carrier'),formationCapability:2 as const};
  if(!expired)f.register('codex','待人工选择');
  legacyFormationWait(t,f.formation,true);
  const plan=await f.formation.prepare(actor);
  if(expired)t.mock.timers.tick(601000);
  await f.formation.advance(()=>true);
  assert.equal(f.formation.inspect(actor,plan.plan_id).status,expired?'expired':'pending');
  assert.equal(f.store.rooms.list().length,0);
});

for(const deferred of [false,true])test(`旧自动方案缺少权限快照时沿用保守限制：${deferred}`,async t=>{
  const f=fixture(t),actor={...f.actor('old-permission'),formationCapability:2 as const};
  legacyFormationWait(t,f.formation,true);
  f.ports.sourcePermission=()=> 'prompting';
  const plan=await f.formation.prepare(actor);
  f.ports.sourcePermission=()=> 'bypass';
  if(deferred)legacyFormationWait(t,f.formation);
  await f.formation.advance(()=>true);
  assert.equal(f.formation.inspect(actor,plan.plan_id).status,deferred?'queued':'committed');
  await f.formation.advance(()=>true);
  assert.equal(f.reservations[0]?.find(activation=>activation.peer.host==='codex')?.sourcePermission,'unknown');
});

for(const deferred of [false,true])test(`旧自动方案在等名单锁时过期，不再组队或排队：${deferred}`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const f=fixture(t),actor={...f.actor('old-deadline'),formationCapability:2 as const};
  legacyFormationWait(t,f.formation,true);
  const plan=await f.formation.prepare(actor);
  if(deferred)legacyFormationWait(t,f.formation);
  let entered!:()=>void,unlock!:()=>void;
  const locking=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{unlock=resolve;});
  f.ports.withRosterChange=async(_ids,work)=>{entered();await gate;return work();};
  t.mock.timers.tick(plan.expires_at-Date.now()-1);
  const advancing=f.formation.advance(()=>true);await locking;
  t.mock.timers.tick(1);unlock();await advancing;
  assert.equal(f.formation.inspect(actor,plan.plan_id).status,'expired');
  assert.equal(f.store.rooms.list().length,0);assert.equal(f.reservations.length,0);
});

test('表单可使用到方案到期，提交过程中跨过期限仍完成并从提交时刻保留回执',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000});
  const f=fixture(t),actor=f.actor('retention');f.register('codex','existing');
  const plan=await f.formation.prepare(actor),form=await f.formation.claim(actor,plan,f.proof);
  const choice={...form,selections:{codex:f.slots(plan).codex!.candidates[0]!.key}};
  assert.equal(form.expires_at,plan.expires_at);
  t.mock.timers.tick(plan.expires_at-Date.now()-1);
  f.ports.withRosterChange=async(_ids,work)=>{
    t.mock.timers.tick(30_000);f.store.selections.maintain();
    return work();
  };
  const receipt=await f.formation.commit(actor,choice,f.proof);
  assert.equal(f.formation.inspect(actor,plan.plan_id).expires_at,plan.expires_at);
  t.mock.timers.tick(580_000);f.store.selections.maintain();
  assert.deepEqual(await f.formation.commit(actor,choice,{}),receipt);
  t.mock.timers.tick(21_000);f.store.selections.maintain();
  await assert.rejects(f.formation.commit(actor,choice,{}),{code:'formation_expired'});
});

test('历史 Gemini 候选只接续经核验的同一原生会话和成员归属',async t=>{
  const f=fixture(t),actor=f.actor('restore'),previous=f.register('agy','agy-native','nxbridge');
  f.waiting.add(previous.id);
  const original=f.store.rooms.create([f.self.id,previous.id]),oldMembership=f.store.rooms.membership(original.id,previous.id)!;
  f.store.rooms.archive(original.id);
  const codex=f.register('codex','open-codex');
  const observe=f.ports.observe;
  let verified=false;
  let sourceState:'closed'|'dead'='closed';
  f.ports.observe=async input=>input.policy.host!=='agy'?observe(input):({
    complete:true,candidates:input.previous.map(({peer,membership})=>({kind:'restore',peerId:peer.id,membershipId:membership.id,
      ...(verified?{ownership:{roomId:membership.roomId,membershipId:membership.id,memberId:peer.id,sessionId:peer.sessionId!,
        generation:'native-record-generation',sourceState}}:{})})),
  });
  const initial=await f.formation.prepare(actor);
  assert.equal(f.slots(initial).agy?.mode,'unavailable');
  await assert.rejects(f.formation.commitAutomatic(actor,initial),{code:'inventory_unverified'});
  verified=true;
  const plan=await f.formation.refresh(actor,initial),form=await f.formation.claim(actor,plan,f.proof);
  const key=f.slots(plan).agy!.candidates.find(candidate=>candidate.kind==='restore')!.key;
  await assert.rejects(f.formation.commit(actor,{...form,selections:{agy:key}},f.proof),{code:'formation_choice_required'});
  const codexKey=f.slots(plan).codex!.candidates.find(candidate=>candidate.kind==='attach')!.key;
  sourceState='dead';
  await assert.rejects(f.formation.commit(actor,{...form,selections:{agy:key,codex:codexKey}},f.proof),{code:'formation_changed'});
  const current=await f.formation.refresh(actor,plan);
  const receipt=await f.formation.commit(actor,{...form,version:current.version,selections:{
    agy:f.slots(current).agy!.candidates.find(candidate=>candidate.kind==='restore')!.key,
    codex:f.slots(current).codex!.candidates.find(candidate=>candidate.kind==='attach')!.key,
  }},f.proof);
  assert.equal(receipt.members.find(member=>member.host==='agy')?.member_id,previous.id);
  assert.equal(receipt.members.find(member=>member.host==='agy')?.activation,'starting');
  assert.equal(receipt.members.find(member=>member.host==='codex')?.member_id,codex.id);
  const restored=f.reservations[0]?.find(row=>row.kind==='restore');
  assert.equal(restored?.ownership?.membershipId,oldMembership.id);
  assert.equal(restored?.ownership?.sessionId,'agy-native');
  assert.notEqual(restored?.member.id,oldMembership.id);
});

test('已有成员未采用新规则仍可扩容，成员和宿主开关继续生效',async t=>{
  const f=fixture(t),other=f.register('codex','current-room'),room=f.store.rooms.create([f.self.id,other.id]),actor=f.actor('growth');
  f.waiting.add(other.id);
  const plan=await f.formation.prepare(actor,{mode:'grow'});
  assert.equal(plan.reason_code,undefined);
  assert.equal(f.store.rooms.members(room.id).length,2);
  const otherPolicy=f.hostPolicies.find(value=>value.host===other.host)!;
  otherPolicy.enabled=false;
  const disabledHost=await f.formation.refresh(actor,plan);
  assert.equal(disabledHost.reason_code,'host_disabled');
  await assert.rejects(f.formation.commitAutomatic(actor,disabledHost),{code:'host_disabled'});
  otherPolicy.enabled=true;
  f.store.updatePeer(other.id,{enabled:false});
  const disabled=await f.formation.refresh(actor,disabledHost);
  assert.equal(disabled.reason_code,'member_disabled');
  await assert.rejects(f.formation.commitAutomatic(actor,disabled),{code:'member_disabled'});
  f.store.updatePeer(other.id,{enabled:true});
  const refreshed=await f.formation.refresh(actor,disabled);
  const receipt=await f.formation.commitAutomatic(actor,refreshed);
  assert.equal(receipt.room_id,room.id);assert.equal(f.store.rooms.members(room.id).length,3);
  assert.equal(f.reservations[0]?.[0]?.peer.host,'agy');
});
