import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {roomAdminArgs,runRoomAdmin} from '../app/commands/room-command.js';
import {RoomFormationHosts} from '../broker/rooms/formation-hosts.js';
import {registerPendingCodex} from '../broker/pending-windows.js';
import type {CodexHooks} from '../broker/lifecycle/codex-hooks.js';
import type {RoomCoordinatorPorts} from '../broker/rooms/coordinator.js';
import type {RoomFormationService} from '../broker/rooms/formation-service.js';
import type {RoomFormationInventoryRequest} from '../broker/rooms/formation.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {formationActivation} from '../broker/rooms/formation-activation.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {WindowRecovery} from '../broker/recovery/window-recovery.js';
import {ClaudeLineage} from '../hosts/claude/claude-lineage.js';
import {codexResumeCommand} from '../hosts/codex/codex-hook-text.js';
import {configurationStatus,writeConfiguration} from '../config/configuration.js';
import {normalizedHome} from '../integration/hooks/session-bindings.js';
import {mod,type ModExecution} from '../integration/mod/mod-control.js';
import {hostEnabled} from '../config/host-enabled.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyOpenResult} from '../hosts/agy/contracts.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {runtimeFor,saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {startOwnedCodex} from '../hosts/owned-launch-policy.js';
import {managedMarker} from '../install/installation.js';
import {requireExternalTerminal,terminalOriginSchema} from '../hosts/user-origin.js';
import type {RpcClient} from '../ipc/rpc.js';
import {processIdentity} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import type {RoomFormationChoice,RoomFormationForm,RoomFormationPlan,RoomFormationReceipt} from '../shared/room-formation.js';
import type {RoomDelivery} from '../shared/room-model.js';
import {Store} from '../storage/store.js';
import type {Actor,Host,Peer} from '../types.js';
import type {RegisterInput} from '../types.js';
import * as rules from '../integration/member-rules.js';
import {MOD_REVISION} from '../mod-revision.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import {formationStateText} from '../integration/room-formation-view.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {modelStatus} from '../integration/mcp/model-output.js';
import type {AgyEnrollmentView,StatusProblem} from '../integration/room-copy.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';
import {retirementAdapter,unregisteredCodex} from './support/unregistered-codex.js';
import {requireIndependentWindows} from './support/windows-job.js';

async function setup(t:TestContext,originHost:'claude'|'codex'='codex',requireRules=false,persistent=false){
  const scratch=temporaryDirectory(),home=scratch.directory,db=persistent?path.join(home,'broker.db'):':memory:';
  const store=new Store(db),native=await processIdentity(process.pid);
  const config={...DEFAULT_CONFIG,codexHome:home,claudeHome:home,
    codexBinary:process.execPath,claudeBinary:process.execPath,agyBinary:process.execPath};
  const agy=new AgyAdapter(home,{},async()=>{throw Error('本套件不启动原生宿主。');});
  const codex=new FakeAdapter(),broker=new Broker(store,config,{codex,claude:new FakeAdapter(),agy} as unknown as Adapters,home);

  t.mock.method(broker,'pump',async()=>{});
  broker.installRoomSupport(requireRules?rules:undefined);
  const hosts=(broker as unknown as {formationHosts:RoomFormationHosts}).formationHosts;
  t.mock.method(hosts,'observe',async(input:RoomFormationInventoryRequest)=>({complete:true,candidates:input.attachable.map(peer=>({kind:'attach' as const,peerId:peer.id}))}));
  const add=(host:Host,id:string)=>{
    const input=registration(host,id,{cwd:home,state:'ready'});
    input.endpoint={...input.endpoint,roomCapability:1,procStart:native.startedAt,configHome:home,nativeSession:{interactive:true}};
    if(host==='claude'){
      mkdirSync(path.join(home,'sessions'),{recursive:true});
      atomicJson(path.join(home,'sessions',process.pid+'.json'),{sessionId:id,pid:process.pid,procStart:native.startedAt});
    }
    return store.register(input);
  };
  const foregroundCodex=(id:string)=>{
    const peer=add('codex',id),endpoint=store.endpoint(peer.id)!;
    return store.adopt(peer.id,registration('codex',id,{cwd:home,state:'ready',endpoint:{...endpoint,mode:'embedded',processKind:'foreground'}}));
  };
  const origin=add(originHost,'origin');
  const actor=(peer:Peer,callId:string,formation=true):Actor=>{
    const binding=store.bindings.current(peer.id);
    return{host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId,...(formation?{formationCapability:1}:{}),
      ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  const proof=(peer:Peer,revision?:string)=>{
    if(peer.host==='codex')return{source:'mcp'};
    const credential={id:randomBytes(32).toString('hex'),secret:randomBytes(32).toString('hex')};
    mkdirSync(path.join(home,'run','mod-read'),{recursive:true});
    atomicJson(path.join(home,'run','mod-read',credential.id+'.json'),{protocol:2,scope:'mod-read',...credential,
      home:normalizedHome(home),configHome:normalizedHome(home),native:{pid:process.pid,procStart:native.startedAt},sessionId:peer.sessionId,
      revision,composer:true,openedAt:Date.now()});
    return{source:'mod',credential};
  };
  let closed=false;
  const closeBroker=async()=>{
    if(closed)return;
    closed=true;try{await broker.stop();}finally{store.close();}
  };
  t.after(async()=>{await closeBroker();await scratch.cleanup();});
  return{home,db,store,broker,config,origin,hosts,add,foregroundCodex,actor,proof,native,codex,agy,closeBroker};
}

test('无采样水位的 Codex 组队结果给出精确的原会话恢复命令',async t=>{
  const f=await setup(t,'codex',true),{roomServices}=f.broker as unknown as {roomServices:RoomServices};
  const endpoint=f.store.endpoint(f.origin.id)!;
  roomServices.instructions.observeCodexSampling(f.origin,endpoint,'absent');
  const actor={...f.actor(f.origin,'旧版 Codex 组队'),formationCapability:2 as const};
  const {plan}=await f.broker.dispatch('send',{actor,message:'待组房间首信'}) as {plan:RoomFormationPlan};
  const command=codexResumeCommand(f.origin.sessionId!,endpoint.configHome,process.platform,f.origin.cwd);
  assert.equal(plan.status,'pending');
  assert.equal(plan.reason_code,'rules_codex_session_start_required');
  assert.ok(plan.status_text?.zh.includes(command));
  assert.ok(plan.status_text?.en.includes(command));
  assert.equal(formationStateText(plan,'en'),plan.status_text?.en);
  assert.equal(f.store.cooperationFor(f.origin.id),undefined);
});

async function legacyLaunchTimeout(t:TestContext,f:Awaited<ReturnType<typeof setup>>){
  const actor=f.actor(f.origin,'旧发送',false),message='原发送草稿必须保留',launched:string[]=[];
  t.mock.method(f.codex,'create',async(...args:Parameters<FakeAdapter['create']>)=>{
    await args[4]!();
    launched.push(args[0].id);
    throw new DeliveryError('timeout','原生创建回执超时',true);
  });
  const draft=await f.broker.dispatch('send',{actor,message}) as {selection_id:string;launch_precondition:{code:string}};
  assert.equal(draft.launch_precondition.code,'session_unverified');
  assert.equal(launched.length,1);
  return{actor,message,draft,launched,target:launched[0]!};
}

function lineageFixture(f:Awaited<ReturnType<typeof setup>>){
  const parent='11111111-1111-4111-8111-111111111111',child='22222222-2222-4222-8222-222222222222';
  const input=(id:string,pid:number):RegisterInput=>registration('claude',id,{cwd:f.home,state:'ready',
    endpoint:{mode:'claude-inbox',address:'inbox-'+pid,epoch:'native-'+pid,pid,procStart:'generation-'+pid,configHome:f.home,roomCapability:1}});
  const previous=f.store.register(input(parent,10));
  const original=f.add('codex','原搭档'),pair=f.store.pair(previous.id,original.id);
  let parentState:'alive'|'unknown'|'dead'='alive';
  const recovery=new WindowRecovery(f.store,async targets=>targets.map(({pid})=>pid===10?parentState:'alive'),
    undefined,undefined,undefined,new ClaudeLineage(async request=>request.sessionId===child?['claude','--session-id',child,'--fork-session','--resume',parent]:['claude']));
  (f.broker as unknown as {windowRecovery:WindowRecovery}).windowRecovery=recovery;
  return{previous,original,pair,next:input(child,20),recovery,changeState:(state:typeof parentState)=>{parentState=state;}};
}

for(const capability of [1,2] as const)test('原生首信 '+capability+' 等待核验并只向原搭档发送一次，保留图片',async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f);
  const registered=await f.broker.dispatch('register',lineage.next) as Peer;
  const nativeActor={...f.actor(registered,'含图片的草稿'),formationCapability:capability,turnId:'image-turn'};
  const image=f.store.media.add({id:randomUUID(),originPeerId:registered.id,sourceSessionId:registered.sessionId!,sourceEpoch:nativeActor.binding!.epoch,
    sourceTurnId:nativeActor.turnId,sourceImageId:'native-image-id',label:'单元测试图片',mimeType:'image/png',variant:'host_prepared',
    byteLength:12,width:1,height:1,createdAt:Date.now(),expiresAt:Date.now()+3600000});
  const message=capability===1?'续接后发送图片':'',request={actor:nativeActor,message,image_refs:[image.id]};
  const held=await f.broker.dispatch('send',request) as {status:string;selection_id:string;user_text:string};
  assert.equal(held.status,'lineage_held');assert.match(held.user_text,/不用重发/);
  assert.deepEqual(await f.broker.dispatch('send',request),held);
  assert.equal(f.store.roomFormationPlans.latestOutcome(registered.id),undefined);
  const plan=await f.broker.dispatch('room.formation.prepare',{actor:f.actor(registered,'打开组队')}) as RoomFormationPlan;
  assert.equal(plan.status,'pending');
  assert.ok(plan.slots.every(slot=>slot.candidates.every(candidate=>candidate.kind==='attach')));
  assert.equal(f.store.messages().length,0);
  assert.equal(f.codex.created.length,0);
  lineage.changeState('unknown');
  t.mock.timers.enable({apis:['Date'],now:Date.now()+24*3600000+5001});
  const images=(f.broker as unknown as {roomServices:RoomServices}).roomServices.images;
  assert.equal(await images.collectExpired(),0);
  assert.equal(f.store.media.get(image.id)?.id,image.id);
  await f.broker.dispatch('register',lineage.next);
  assert.equal(f.store.messages().length,0);
  lineage.changeState('dead');t.mock.timers.tick(5001);
  const resumed=await f.broker.dispatch('register',lineage.next) as Peer;
  await f.broker.dispatch('register',lineage.next);
  assert.equal(resumed.id,lineage.previous.id);
  assert.equal(f.store.media.get(image.id)?.originPeerId,resumed.id);
  assert.equal(f.store.messages().length,1);
  const sent=f.store.messages()[0]!;
  assert.equal(sent.body,message);assert.equal(sent.pairId,lineage.pair.id);
  assert.deepEqual(f.store.rooms.message(sent.id)?.attachments,[{ref:image.id}]);
  const replay=await f.broker.dispatch('send',{...request,actor:{...nativeActor,memberId:resumed.id}});
  assert.equal((replay as {message_id:string}).message_id,sent.id);
  assert.equal(f.store.messages().length,1);
});

test('核验前可选择无关的现有窗口，旧调用重试和取消只结算原草稿',async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f),target=f.foregroundCodex('另外打开的窗口');
  const live=await f.broker.dispatch('register',lineage.next) as Peer;
  const request={actor:{...f.actor(live,'等待核验的首信'),turnId:'图像回合'},message:''};
  const image=f.store.media.add({id:randomUUID(),originPeerId:live.id,sourceSessionId:live.sessionId!,sourceEpoch:request.actor.binding!.epoch,
    sourceTurnId:request.actor.turnId,sourceImageId:'image-to-cancel',label:'单元测试图片',mimeType:'image/png',variant:'host_prepared',
    byteLength:12,width:1,height:1,createdAt:Date.now(),expiresAt:Date.now()+3600000});
  const send={...request,image_refs:[image.id]};
  const held=await f.broker.dispatch('send',send) as {status:string;selection_id:string};
  assert.equal(held.status,'lineage_held');
  const actor=f.actor(live,'人工另选');
  const plan=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;
  const candidates=plan.slots.find(slot=>slot.host==='codex')!.candidates;
  assert.deepEqual(candidates.map(candidate=>candidate.kind),['attach']);
  const service=(f.broker as unknown as {roomFormation:RoomFormationService}).roomFormation;
  const formation=service.formation as unknown as {ports:{authorizeNative(...args:unknown[]):void}};
  t.mock.method(formation.ports,'authorizeNative',()=>{});
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:plan.plan_id,version:plan.version,source:'mod'}) as RoomFormationForm;
  const receipt=await f.broker.dispatch('room.formation.commit',{actor,plan_id:plan.plan_id,version:plan.version,lease_id:form.lease_id,
    selections:{codex:candidates[0]!.key},source:'mod'}) as RoomFormationReceipt;
  assert.equal(f.store.cooperationFor(target.id)?.id,receipt.room_id);
  assert.equal(receipt.draft_sent,false);
  assert.equal(f.store.cooperationFor(lineage.previous.id)?.id,lineage.pair.id);
  await assert.rejects(f.broker.dispatch('send',send),{code:'selection_expired'});
  await assert.rejects(f.broker.dispatch('send',{...send,message:'改写原调用'}),{code:'idempotency_conflict'});
  const cancelled=await f.broker.dispatch('pair.selection.commit',{actor,selection_id:held.selection_id,action:'cancel'}) as {status:string};
  assert.equal(cancelled.status,'selection_declined');
  t.mock.timers.enable({apis:['Date'],now:Date.now()+24*3600000+5001});
  f.store.selections.maintain();
  const images=(f.broker as unknown as {roomServices:RoomServices}).roomServices.images;
  assert.equal(await images.collectExpired(),1);
  assert.equal(f.store.media.get(image.id),undefined);
  assert.deepEqual(await f.broker.dispatch('send',send),cancelled);
  assert.deepEqual(f.store.messages(),[]);
  assert.deepEqual(f.store.rooms.history(receipt.room_id),[]);
});

for(const implicit of ['never','on-demand'] as const)test('核验到期后按当前策略另选组队，取消和确认各自结算新调用：'+implicit,async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f),target=f.foregroundCodex('明确选择的 Codex');
  f.config.implicit=implicit;
  if(implicit==='on-demand')f.config.agyRooms=false;
  const live=await f.broker.dispatch('register',lineage.next) as Peer;
  const old={actor:f.actor(live,'先等待原关系'),message:'原草稿'};
  const held=await f.broker.dispatch('send',old) as {status:string;proof_deadline:number};
  assert.equal(held.status,'lineage_held');
  t.mock.timers.enable({apis:['Date'],now:held.proof_deadline+1});
  const service=(f.broker as unknown as {roomFormation:RoomFormationService}).roomFormation;
  const formation=service.formation as unknown as {ports:{authorizeNative(...args:unknown[]):void}};
  t.mock.method(formation.ports,'authorizeNative',()=>{});
  const prepare=async(callId:string)=>{
    const request={actor:{...f.actor(live,callId),formationCapability:2 as const},message:callId};
    const result=await f.broker.dispatch('send',request) as {status:string;plan:RoomFormationPlan};
    assert.equal(result.status,'formation_required');
    assert.equal(result.plan.status,'pending');
    const slot=result.plan.slots.find(slot=>slot.host==='codex')!;
    assert.equal(slot.mode,'choose');
    assert.deepEqual(slot.candidates.map(candidate=>candidate.kind),implicit==='never'?['attach']:['attach','new']);
    if(implicit==='never')assert.ok(result.plan.slots.every(item=>item.candidates.every(candidate=>candidate.kind!=='new')));
    const form=await f.broker.dispatch('room.formation.form',{actor:request.actor,plan_id:result.plan.plan_id,version:result.plan.version,source:'mod'}) as RoomFormationForm;
    return{request,slot,ref:{actor:request.actor,plan_id:result.plan.plan_id,version:result.plan.version,lease_id:form.lease_id,source:'mod'}};
  };
  const cancelled=await prepare('另选后取消');
  const {version:_cancelledVersion,...cancelRef}=cancelled.ref;
  assert.equal((await f.broker.dispatch('room.formation.cancel',cancelRef) as RoomFormationPlan).status,'cancelled');
  assert.equal((await f.broker.dispatch('send',cancelled.request) as {plan:RoomFormationPlan}).plan.status,'cancelled');
  assert.equal(f.store.messages().length,0);
  assert.equal(lineage.recovery.status(live.id)?.state,'needs_choice');
  const picked=await prepare('另选后发送');
  const choice={...picked.ref,selections:{codex:picked.slot.candidates.find(candidate=>candidate.kind==='attach')!.key}};
  const receipt=await f.broker.dispatch('room.formation.commit',choice) as RoomFormationReceipt;
  assert.equal(f.store.cooperationFor(target.id)?.id,receipt.room_id);
  assert.equal(f.store.rooms.message(receipt.draft_message_id!)?.body,picked.request.message);
  assert.equal((await f.broker.dispatch('send',picked.request) as {message_id:string}).message_id,receipt.draft_message_id);
  await assert.rejects(f.broker.dispatch('send',old),{code:'selection_expired'});
  assert.equal(f.store.cooperationFor(lineage.previous.id)?.id,lineage.pair.id);
  assert.equal(f.store.rooms.history(receipt.room_id).length,1);
  assert.equal(f.codex.created.length,0);
});

for(const phase of ['confirm','queued'] as const)test('关闭隐式创建后续接方案停止新建后台：'+phase,async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f);
  f.config.implicit='on-demand';f.config.agyRooms=false;
  const live=await f.broker.dispatch('register',lineage.next) as Peer;
  const held=await f.broker.dispatch('send',{actor:f.actor(live,'核验之前'),message:'等待原搭档'}) as {proof_deadline:number};
  t.mock.timers.enable({apis:['Date'],now:held.proof_deadline+1});
  const actor={...f.actor(live,'等待新后台'),formationCapability:2 as const};
  const service=(f.broker as unknown as {roomFormation:RoomFormationService}).roomFormation;
  const formation=service.formation as unknown as {ports:{authorizeNative(...args:unknown[]):void;rulesAdopted(peer:Peer):boolean;rulesHold(peer:Peer):{code:string;automatic:true}}};
  t.mock.method(formation.ports,'authorizeNative',async(_actor:unknown,_proof:unknown,operation:string)=>{
    if(phase==='confirm'&&operation==='commit')f.config.implicit='never';
  });
  let adopted=phase!=='queued';
  if(!adopted){
    t.mock.method(formation.ports,'rulesAdopted',()=>adopted);
    t.mock.method(formation.ports,'rulesHold',()=>({code:'waiting_rules',automatic:true}));
  }
  const {plan}=await f.broker.dispatch('send',{actor,message:'等待明确选择的新后台'}) as {plan:RoomFormationPlan};
  const slot=plan.slots.find(item=>item.host==='codex')!;
  assert.equal(slot.mode,'choose');
  const choice=slot.candidates.find(candidate=>candidate.kind==='new')!;
  const {lease_id}=await f.broker.dispatch('room.formation.form',{actor,plan_id:plan.plan_id,version:plan.version,source:'mod'}) as RoomFormationForm;
  const commit={actor,plan_id:plan.plan_id,version:plan.version,lease_id,selections:{codex:choice.key},source:'mod'};
  if(phase==='confirm')await assert.rejects(f.broker.dispatch('room.formation.commit',commit),{code:'formation_changed'});
  else{
    assert.equal((await f.broker.dispatch('room.formation.commit',commit) as RoomFormationPlan).status,'queued');
    f.config.implicit='never';adopted=true;
    await service.formation.advance(()=>true);
    const result=await f.broker.dispatch('room.formation.commit',commit) as RoomFormationPlan;
    assert.equal(result.status,'blocked');assert.equal(result.reason_code,'formation_changed');
  }
  assert.equal(f.store.cooperationFor(live.id),undefined);
  assert.equal(f.store.rooms.activeGroups().length,0);
  assert.equal(f.store.messages().length,0);
  assert.equal(f.codex.created.length,0);
});

test('续接核验在五分钟内仅给模型事实，之后原生状态栏给出待选择提示',async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const live=await f.broker.dispatch('register',lineage.next) as Peer,actor=f.actor(live,'续接状态');
  const status=async()=>await f.broker.dispatch('room.status',{actor}) as {status_bar?:{user:string};problems?:StatusProblem[]};
  assert.equal((await status()).status_bar,undefined);
  const waiting=await f.broker.dispatch('status',{actor,model_view:true}) as {notice:string};
  assert.match(waiting.notice,/is verifying/);
  assert.doesNotMatch(waiting.notice,/zero candidates/);
  t.mock.timers.tick(QUIET_MS);
  const choice=await status();
  assert.equal(choice.problems?.[0]?.owner,'user');
  assert.equal(choice.status_bar?.user,choice.problems?.[0]?.zh);
  assert.match(choice.status_bar?.user??'',/nxbridge pair/);
});

test('旧发信候选核验失败时说明未发出，房间方案则保留原稿',async t=>{
  const f=await setup(t,'claude'),target=f.foregroundCodex('暂时读不到的窗口');
  const resolver=(f.broker as unknown as {selectionResolver:{probeCandidate(peer:Peer):Promise<boolean>}}).selectionResolver;
  t.mock.method(resolver,'probeCandidate',async(peer:Peer)=>peer.id!==target.id);
  const actor=f.actor(f.origin,'旧入口候选探测',false);
  await assert.rejects(f.broker.dispatch('send',{actor,message:'本次未保存'}),{
    code:'inventory_unverified',user_text:'还没查清有哪些可用的会话，这次没有新建后台成员，消息也没有发出。',
  });
  assert.deepEqual(f.store.messages(),[]);
  assert.equal(f.codex.created.length,0);
  t.mock.method(f.hosts,'observe',async()=>({complete:false,candidates:[],reasonCode:'inventory_unverified'}));
  const send={actor:f.actor(f.origin,'新版组队候选探测'),message:'原草稿仍待处理'};
  const {plan}=await f.broker.dispatch('send',send) as {plan:RoomFormationPlan};
  assert.ok(plan.slots.some(slot=>slot.reason_code==='inventory_unverified'));
  const stored=f.store.roomFormationPlans.get(plan.plan_id) as {draft?:{message:string}}|undefined;
  assert.equal(stored?.draft?.message,send.message);
});

test('恢复旧配对时按原成员重新核验草稿地址、答复与广播',async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f);
  const original=f.store.accept(lineage.pair,lineage.original,'原待答消息','原搭档的调用');
  const live=await f.broker.dispatch('register',lineage.next) as Peer;
  const requests=[
    {message:'给其他成员',to:'无关窗口',error:'unknown_room_member'},
    {message:'冲突的广播',to:['all','codex'],error:'invalid_room_route'},
    {message:'找不到的回复',to:'codex',in_reply_to:'deadbeef',error:'invalid_reply'},
    {message:'给原搭档的回复',to:'codex',in_reply_to:original.id},
    {message:'原配对广播',to:['all']},
    {message:'旧请求不能结案',to:'all',close_topic:true,in_reply_to:original.id,error:'legacy_reply_use_resolves'},
  ];
  for(const [index,{error:_error,...draft}] of requests.entries()){
    const held=await f.broker.dispatch('send',{actor:f.actor(live,'原调用'+index),...draft}) as {status:string};
    assert.equal(held.status,'lineage_held');
  }
  lineage.changeState('dead');
  t.mock.timers.enable({apis:['Date'],now:Date.now()+5001});
  const resumed=await f.broker.dispatch('register',lineage.next) as Peer;
  assert.equal(resumed.id,lineage.previous.id);
  for(const [index,{error,...draft}] of requests.entries()){
    const retry=f.broker.dispatch('send',{actor:f.actor(resumed,'原调用'+index),...draft});
    if(error)await assert.rejects(retry,{code:error});
    else assert.ok((await retry as {message_id:string}).message_id);
  }
  const messages=f.store.rooms.history(lineage.pair.id);
  assert.deepEqual(messages.map(message=>message.body),['原待答消息','给原搭档的回复','原配对广播']);
  assert.equal(messages.find(message=>message.body==='给原搭档的回复')?.inReplyTo,original.id);
  assert.equal(messages.find(message=>message.body==='原配对广播')?.broadcast,true);
});

for(const replace of [false,true])test('待核验时可直接指定两个活窗口配对：replace='+replace,async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f),target=f.foregroundCodex('另一个 Codex 窗口');
  const live=await f.broker.dispatch('register',lineage.next) as Peer;
  const request={actor:f.actor(live,'保留的原草稿'),message:'等待原搭档的消息'};
  const held=await f.broker.dispatch('send',request) as {status:string;selection_id:string};
  assert.equal(held.status,'lineage_held');
  const pairInput={claude:live.id,codex:target.id,...(replace?{replace:true}:{})};
  const endpoint=f.store.endpoint(target.id)!;
  f.store.deactivate(target.id);
  await assert.rejects(f.broker.dispatch('pair',pairInput),{code:'lineage_unverified'});
  f.store.saveEndpoint(endpoint);
  const result=await f.broker.dispatch('pair',pairInput) as {id:string};
  assert.equal(f.store.pairFor(live.id)?.id,result.id);
  assert.equal(f.store.pairFor(target.id)?.id,result.id);
  assert.equal(f.store.pairFor(lineage.previous.id)?.id,lineage.pair.id);
  await assert.rejects(f.broker.dispatch('send',request),{code:'selection_expired'});
  assert.deepEqual(f.store.messages(),[]);
});

for(const paired of [false,true])test('待核验时可明确指定原有托管成员：已有配对='+paired,async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f);
  const target=f.store.register(registration('codex','managed-original',{cwd:f.home}));
  f.store.updatePeer(target.id,{owner:'nxbridge'});
  f.store.saveEndpoint({...f.store.endpoint(target.id)!,configHome:f.home});
  f.store.pair(lineage.previous.id,target.id,true);
  const originalPair=f.store.pairFor(target.id)!;
  if(!paired){
    f.store.unpair(originalPair.id,{reason:'broker_shutdown'});
    f.store.updatePeer(target.id,{state:'offline'});
    f.store.deactivate(target.id);
    const sessions=path.join(f.home,'sessions');
    mkdirSync(sessions,{recursive:true});
    atomicJson(path.join(sessions,target.sessionId+'.jsonl'),{type:'session_meta',payload:{id:target.sessionId,cwd:f.home}});
    t.mock.method(lifecycle(f.broker),'prepare',async (peer:Peer)=>f.store.peer(peer.id));
  }
  const live=await f.broker.dispatch('register',lineage.next) as Peer;
  const old={actor:f.actor(live,'早先草稿'),message:'原草稿'};
  const held=await f.broker.dispatch('send',old) as {status:string};
  assert.equal(held.status,'lineage_held');
  const args={claude:live.id,codex:target.id};
  if(paired)await assert.rejects(f.broker.dispatch('pair',args),{code:'pair_exists'});
  const result=await f.broker.dispatch('pair',{...args,replace:paired}) as {id:string;codex:string};
  assert.equal(result.codex,target.id);
  assert.notEqual(result.id,originalPair.id);
  assert.equal(f.store.pairFor(live.id)?.id,result.id);
  assert.equal(f.store.peer(target.id).sessionId,target.sessionId);
  await assert.rejects(f.broker.dispatch('send',old),{code:'selection_expired'});
  assert.equal(f.store.messages().length,0);
  assert.equal(f.codex.created.length,0);
});

test('替换离线托管成员时先核验原历史和持有者，失败保留双方配对',async t=>{
  const f=await setup(t,'claude'),target=f.add('codex','offline-managed'),prior=f.add('codex','当前搭档');
  const other=f.store.register(registration('claude','另一端',{cwd:f.home}));
  f.store.updatePeer(target.id,{owner:'nxbridge',state:'offline'});
  f.store.deactivate(target.id);
  const a=f.store.pair(f.origin.id,prior.id),b=f.store.pair(other.id,target.id);
  const old=f.store.accept(b,other,'原消息','offline-before-replace');
  const args={claude:f.origin.id,codex:target.id,replace:true};
  await assert.rejects(f.broker.dispatch('pair',args),{code:'pair_restore_unavailable'});
  const sessions=path.join(f.home,'sessions');
  mkdirSync(sessions,{recursive:true});
  atomicJson(path.join(sessions,target.sessionId+'.jsonl'),{type:'session_meta',payload:{id:target.sessionId,cwd:f.home}});
  let verdict:'occupied'|'changed'|'verified'='occupied';
  t.mock.method(lifecycle(f.broker),'assertNoLiveSessionHolder',async()=>{
    if(verdict==='occupied')throw new BridgeError('foreground_active','会话仍受占用');
    if(verdict==='changed')f.store.updatePeer(target.id,{sessionId:'changed-during-check'});
  });
  const restore=t.mock.method(lifecycle(f.broker),'prepare',async(peer:Peer)=>f.store.peer(peer.id));
  await assert.rejects(f.broker.dispatch('pair',args),{code:'foreground_active'});
  verdict='changed';
  await assert.rejects(f.broker.dispatch('pair',args),{code:'context_changed'});
  assert.equal(f.store.pairFor(f.origin.id)?.id,a.id);
  assert.equal(f.store.pairFor(target.id)?.id,b.id);
  assert.equal(f.store.message(old.id).state,'accepted');
  assert.equal(restore.mock.callCount(),0);
  f.store.updatePeer(target.id,{sessionId:target.sessionId});
  verdict='verified';
  const result=await f.broker.dispatch('pair',args) as {id:string;restored_members:{member_id:string}[]};
  assert.equal(f.store.pairFor(target.id)?.id,result.id);
  assert.deepEqual(result.restored_members.map(member=>member.member_id),[target.id]);
  assert.equal(restore.mock.calls[0]?.arguments[0].id,target.id);
});

for(const entry of ['form','ids'] as const)test('显式选择的后台配对跨续接退出和恢复扫描保留：'+entry,async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f);
  f.config.implicit='on-demand';
  const live=await f.broker.dispatch('register',lineage.next) as Peer;
  const frozen={actor:f.actor(live,'冻结旧稿',false),message:'只随原配对恢复'};
  const held=await f.broker.dispatch('send',frozen) as {proof_deadline:number};
  t.mock.timers.enable({apis:['Date'],now:held.proof_deadline+1});
  if(entry==='form'){
    const actor=f.actor(live,'人工新建',false);
    const choice=await f.broker.dispatch('send',{actor,message:'发给明确选择的后台'}) as {selection_id:string};
    await f.broker.dispatch('pair.selection.commit',{actor,selection_id:choice.selection_id,action:'create'});
  }else{
    const target=f.add('codex','explicit-managed');
    f.store.updatePeer(target.id,{owner:'nxbridge'});
    await f.broker.dispatch('pair',{claude:live.id,codex:target.id});
  }
  const chosen=f.store.pairFor(live.id)!;
  assert.equal(f.store.peer(chosen.codex).owner,'nxbridge');
  lineage.changeState('dead');t.mock.timers.tick(5001);
  await lineage.recovery.retry(()=>assert.fail('选择已结算，冻结草稿不得改投'));
  await lineage.recovery.reconcileBindingsAtStartup();
  await f.broker.dispatch('register',lineage.next);
  assert.equal(lineage.recovery.continuationRepair(live.id),undefined);
  assert.equal(lineage.recovery.status(live.id),undefined);
  assert.equal(f.store.pairFor(live.id)?.id,chosen.id);
  assert.equal(f.store.pairFor(lineage.previous.id)?.id,lineage.pair.id);
  await assert.rejects(f.broker.dispatch('send',frozen),{code:'selection_expired'});
});

test('待核验时明确指定 replace 可改配已核验的窗口，保留被换下的成员和消息',async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f),target=f.foregroundCodex('已配对的 Codex');
  const previous=f.store.pair(f.origin.id,target.id),saved=f.store.accept(previous,f.origin,'原配对消息','之前的发信');
  const live=await f.broker.dispatch('register',lineage.next) as Peer;
  const input={claude:live.id,codex:target.id};
  await assert.rejects(f.broker.dispatch('pair',input),{code:'pair_exists'});
  const result=await f.broker.dispatch('pair',{...input,replace:true}) as {id:string};
  assert.equal(f.store.pairFor(live.id)?.id,result.id);
  assert.equal(f.store.pairFor(target.id)?.id,result.id);
  assert.equal(f.store.pairById(previous.id)?.archived,true);
  assert.equal(f.store.peer(f.origin.id).sessionId,f.origin.sessionId);
  assert.equal(f.store.message(saved.id).body,'原配对消息');
  assert.equal(f.store.pairFor(lineage.previous.id)?.id,lineage.pair.id);
});

test('错误配对保留普通发送，所有组队入口给出同一替换命令',async t=>{
  const f=await setup(t,'claude',true),lineage=lineageFixture(f),live=f.store.register(lineage.next);
  const blank=f.add('codex','后建 Codex');f.store.updatePeer(blank.id,{owner:'nxbridge'});
  const wrong=f.store.pair(live.id,blank.id),message=f.store.accept(wrong,live,'已使用错误配对','old-wrong-message');
  lineage.changeState('dead');
  await f.broker.dispatch('register',lineage.next);
  const endpoint=f.store.endpoint(live.id)!;
  f.store.saveEndpoint({...endpoint,neutralRulesGap:{code:'delivery_unverified'}});
  const command='nxbridge pair --claude '+live.id+' --codex '+lineage.original.id+' --replace';
  const repair={repair_command:command,previous_member:lineage.previous.id,current_member:live.id,original_partner:lineage.original.id};
  const user_text='这个窗口接着原来的会话，但现在配着的是后来新建的 Codex；原来的 Codex 搭档还在。要换回原来的搭档，可以直接让 AI 帮你换，或者自己运行 '+command+'。换回后，后来新建的那个 Codex 会解除配对，随后停止后台运行，会话和消息记录都保留；和它之间确认还没送到的消息、还没答复的提问会取消。';
  const model_message="This window continues an earlier session but is paired with a Codex created later; the original Codex partner is still kept. To switch back, ask the AI or run: "+command+". After switching, nxbridge unpairs the later Codex and schedules its background process to stop. Session and message history is kept. Messages with it confirmed undelivered and pending questions with it are cancelled. AI: ask the user once whether to switch back; run the command only after they agree, never on your own; meanwhile don't create, pair or restore members with other tools.";
  const routes:[string,unknown][]=[
    ['pair.restore',{pair_id:lineage.pair.id}],
    ['room.formation.prepare',{actor:f.actor(live,'新建房间')}],
    ['pair.code',{actor:f.actor(live,'旧选择',false)}],
    ['pair',{claude:live.id,codex:lineage.original.id,replace:false}],
  ];
  t.mock.method(f.broker as unknown as {requireComposer(...args:unknown[]):void},'requireComposer',()=>{});
  routes.push(['room.create',{actor:f.actor(live,'直接组队'),peer_ids:[live.id,lineage.original.id],composer_credential:{}}]);
  for(const [route,params] of routes)
    await assert.rejects(f.broker.dispatch(route,params),{code:'continuation_pair_conflict',...repair,user_text,model_message});
  const status=f.broker.status(f.actor(live,'状态')) as {problems:(StatusProblem&{code:string;repair_command:string})[];status_bar:{user:string}};
  const conflict=status.problems.find(problem=>problem.code==='continuation_pair_conflict')!;
  assert.equal(conflict.owner,'user');assert.notEqual(conflict.quiet,true);assert.equal(conflict.repair_command,command);
  assert.equal(conflict.zh,user_text);
  assert.equal(status.status_bar.user,user_text);
  const roomStatus=await f.broker.dispatch('room.status',{actor:f.actor(live,'配对快照')}) as {status_bar:{user:string}};
  assert.equal(roomStatus.status_bar.user,user_text);
  const model=await f.broker.dispatch('status',{actor:f.actor(live,'模型状态'),model_view:true});
  assert.ok(JSON.stringify(model).includes(model_message));
  assert.equal(formatGlobalStatus(f.broker.status()).split(command).length,2);
  await f.broker.dispatch('send',{actor:f.actor(live,'给当前搭档'),message:'仍可正常发送'});
  assert.equal(f.store.messages().filter(item=>item.pairId===wrong.id).length,2);
  const replace={claude:live.id,codex:lineage.original.id,replace:true};
  await assert.rejects(f.broker.dispatch('pair',replace),{code:'rules_delivery_unverified'});
  const instructions=(f.broker as unknown as {roomServices:RoomServices}).roomServices.instructions;
  t.mock.method(instructions,'adopted',()=>true);
  f.store.saveEndpoint({...f.store.endpoint(live.id)!,neutralRulesGap:undefined});
  const retirement=t.mock.method(lifecycle(f.broker),'releaseOwned',async()=>[]);
  const repaired=await f.broker.dispatch('pair',replace) as {codex:string;releasePending?:string[]};
  assert.equal(repaired.codex,lineage.original.id);assert.deepEqual(repaired.releasePending,[blank.id]);
  assert.deepEqual(retirement.mock.calls.map(call=>call.arguments[0]),[[blank.id]]);
  assert.equal(f.store.pairFor(live.id)?.codex,lineage.original.id);
  assert.equal(f.store.message(message.id).body,'已使用错误配对');
  assert.ok(f.store.getPeer(blank.id)?.sessionId);
  assert.doesNotMatch(JSON.stringify(f.broker.status(f.actor(live,'修复后状态'))),/continuation_pair_conflict/);
});

test('已打开的原生组队表单遇到后继核验时，允许读和取消，禁止创建后台',async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f),live=f.store.register(lineage.next);
  f.config.implicit='never';
  const actor={...f.actor(live,'已打开的表单'),formationCapability:2 as const};
  const plan=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;

  const service=(f.broker as unknown as {roomFormation:RoomFormationService}).roomFormation;
  const formation=service.formation as unknown as {ports:{authorizeNative(...args:unknown[]):void}};
  t.mock.method(formation.ports,'authorizeNative',()=>{});
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:plan.plan_id,version:plan.version,source:'mod'}) as RoomFormationForm;
  await f.broker.dispatch('register',lineage.next);
  const selected=Object.fromEntries(plan.slots.filter(slot=>slot.mode!=='self').map(slot=>[slot.slot_id,slot.candidates.find(candidate=>candidate.kind==='new')!.key]));
  await assert.rejects(f.broker.dispatch('room.formation.commit',{actor,plan_id:plan.plan_id,version:plan.version,lease_id:form.lease_id,selections:selected,source:'mod'}),{code:'lineage_unverified'});
  assert.equal((await f.broker.dispatch('room.formation.get',{actor,plan_id:plan.plan_id}) as RoomFormationPlan).status,'pending');
  await f.broker.dispatch('room.formation.cancel',{actor,plan_id:plan.plan_id,lease_id:form.lease_id,source:'mod'});
  assert.equal(f.store.rooms.list().length,1);
  assert.equal(f.codex.created.length,0);
});

for(const timing of ['confirm','queued'] as const)test('已有首信草稿时不能通过另选窗口绕过续接核验：'+timing,async t=>{
  const f=await setup(t,'claude',timing==='queued'),lineage=lineageFixture(f),live=f.store.register(lineage.next);
  f.config.agyRooms=false;
  const target=f.foregroundCodex('不应收到旧稿的窗口'),actor={...f.actor(live,'旧首信组队'),formationCapability:2 as const};
  const {roomServices,roomFormation}=f.broker as unknown as {roomServices:RoomServices;roomFormation:RoomFormationService};
  const formation=roomFormation.formation as unknown as {ports:{authorizeNative(...args:unknown[]):void}};
  t.mock.method(formation.ports,'authorizeNative',()=>{});
  let adopted=timing==='confirm';
  if(timing==='queued'){
    t.mock.method(roomServices.instructions,'adopted',()=>adopted);
    t.mock.method(roomServices.instructions,'ruleReceiptPending',()=>!adopted);
  }
  const request={actor,message:'原发送意图'};
  const {plan}=await f.broker.dispatch('send',request) as {plan:RoomFormationPlan};
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:plan.plan_id,version:plan.version,source:'mod'}) as RoomFormationForm;
  const selections=Object.fromEntries(plan.slots.filter(slot=>slot.mode==='choose').map(slot=>[slot.slot_id,slot.candidates.find(candidate=>candidate.kind==='attach')!.key]));
  const commit={actor,plan_id:plan.plan_id,version:plan.version,lease_id:form.lease_id,selections,source:'mod'};
  if(timing==='queued')assert.equal((await f.broker.dispatch('room.formation.commit',commit) as RoomFormationPlan).status,'queued');
  await f.broker.dispatch('register',lineage.next);
  adopted=true;
  if(timing==='confirm')await assert.rejects(f.broker.dispatch('room.formation.commit',commit),{code:'lineage_unverified'});
  else{roomFormation.poll(()=>true);await roomFormation.drain();}
  const current=await f.broker.dispatch('room.formation.get',{actor,plan_id:plan.plan_id}) as RoomFormationPlan;
  assert.equal(current.status,timing==='queued'?'blocked':'pending');
  assert.equal(f.store.cooperationFor(target.id),undefined);
  assert.equal(f.store.rooms.list().length,1);
  assert.deepEqual(f.store.messages(),[]);
  const status=lineage.recovery.status(live.id)!;
  assert.equal(status.state,'verifying');
  t.mock.timers.enable({apis:['Date'],now:status.proofDeadline!+1});
  if(timing==='queued'){
    const fresh={actor:{...actor,callId:'从待核验进入新选择'},message:'只属于新选择'};
    const next=await f.broker.dispatch('send',fresh) as {plan:RoomFormationPlan};
    assert.notEqual(next.plan.plan_id,plan.plan_id);
    const old=await f.broker.dispatch('room.formation.get',{actor,plan_id:plan.plan_id}) as RoomFormationPlan;
    assert.equal(old.status,'blocked');
    const nextForm=await f.broker.dispatch('room.formation.form',{actor:fresh.actor,plan_id:next.plan.plan_id,version:next.plan.version,source:'mod'}) as RoomFormationForm;
    await f.broker.dispatch('room.formation.cancel',{actor:fresh.actor,plan_id:next.plan.plan_id,lease_id:nextForm.lease_id,source:'mod'});
  }
  const pair=await f.broker.dispatch('pair',{claude:live.id,codex:target.id}) as {id:string};
  assert.equal((await f.broker.dispatch('room.formation.get',{actor,plan_id:plan.plan_id}) as RoomFormationPlan).status,current.status);
  assert.deepEqual(f.store.rooms.history(pair.id),[]);
  const cancel=timing==='queued'?await f.broker.dispatch('room.formation.form',{actor,plan_id:plan.plan_id,version:plan.version,source:'mod'}) as RoomFormationForm:form;
  assert.equal((await f.broker.dispatch('room.formation.cancel',{actor,plan_id:plan.plan_id,lease_id:cancel.lease_id,source:'mod'}) as RoomFormationPlan).status,'cancelled');
  t.mock.timers.tick(21*60000);
  f.store.selections.maintain();
  await assert.rejects(f.broker.dispatch('send',request),{code:'formation_changed'});
  await f.broker.dispatch('send',{actor:{...actor,callId:'新调用'},message:'新发给这个搭档'});
  assert.deepEqual(f.store.rooms.history(pair.id).map(message=>message.body),['新发给这个搭档']);
});

test('旧入口原生创建回执超时后，新版首信和旧版重试都等待原身份登记',async t=>{
  const f=await setup(t,'claude'),old=await legacyLaunchTimeout(t,f);
  const actor=f.actor(f.origin,'新版首信'),result=await f.broker.dispatch('send',{actor,message:'来自新版入口'}) as {plan:RoomFormationPlan};
  assert.equal(result.plan.status,'pending');
  assert.equal(result.plan.reason_code,'formation_launch_pending');
  const choice={actor:f.actor(f.origin,'旧版重试'),selection_id:old.draft.selection_id};
  assert.deepEqual(await f.broker.dispatch('pair.selection.resolve',choice),await f.broker.dispatch('pair.selection.get',choice));
  await assert.rejects(f.broker.dispatch('pair.selection.commit',{...choice,action:'create',model:'gpt-6'}),{code:'formation_pending'});
  assert.deepEqual(old.launched,[old.target]);
  assert.equal(f.store.peers().length,2);
  assert.deepEqual(f.store.rooms.list(),[]);
  assert.deepEqual(f.store.messages(),[]);


  f.store.adopt(old.target,registration('codex','verified-legacy-thread',{cwd:f.home,state:'ready'}));
  const resumed=await f.broker.dispatch('pair.selection.resolve',choice) as {message_id:string};
  assert.equal(f.store.pairFor(f.origin.id)?.codex,old.target);
  assert.equal(f.store.message(resumed.message_id).body,old.message);
  assert.equal(f.store.messages().length,1);
  assert.deepEqual(old.launched,[old.target]);
  const grow=await f.broker.dispatch('room.formation.prepare',{actor:f.actor(f.origin,'接续后扩员'),mode:'grow'}) as RoomFormationPlan;
  assert.notEqual(grow.plan_id,result.plan.plan_id);
  assert.equal(grow.receipt?.room_id,f.store.cooperationFor(f.origin.id)?.id);
  const original=await f.broker.dispatch('room.formation.get',{actor,plan_id:result.plan.plan_id}) as RoomFormationPlan;
  assert.equal(original.status,'expired');
  assert.equal(original.receipt,undefined);
});

test('旧入口已提交的原生启动发现续接后只完成自己的同一份预约',async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f),live=f.store.register(lineage.next);
  const actor=f.actor(live,'既有启动预约',false),created:string[]=[];
  t.mock.method(f.codex,'create',async(...args:Parameters<FakeAdapter['create']>)=>{
    await args[4]!();
    created.push(args[0].id);
    await f.broker.dispatch('register',lineage.next);
    return registration('codex','预留给原发送的会话',{cwd:f.home,state:'ready'});
  });
  const request={actor,message:'只送到原预约'};
  const {message_id}=await f.broker.dispatch('send',request) as {message_id:string};
  assert.equal(created.length,1);
  assert.equal(f.store.pairFor(live.id)?.codex,created[0]);
  assert.equal(f.store.message(message_id).to,created[0]);
  assert.equal(f.store.pairFor(lineage.previous.id)?.id,lineage.pair.id);
  assert.equal((await f.broker.dispatch('send',request) as {message_id:string}).message_id,message_id);
  assert.equal(f.store.messages().length,1);
});

for(const firstOutcome of ['invalid-params','empty-thread'] as const)test('原生回退再次创建前复核续接关系：'+firstOutcome,async t=>{
  const f=await setup(t,'claude'),lineage=lineageFixture(f),live=f.store.register(lineage.next);
  const mutations:string[]=[];
  const rpc={request:async(method:string)=>{
    if(method==='thread/loaded/list')return{data:[]};
    mutations.push(method);
    if(method==='thread/delete')return{};
    assert.equal(method,'thread/start');
    assert.equal(mutations.filter(item=>item==='thread/start').length,1);
    await f.broker.dispatch('register',lineage.next);
    if(firstOutcome==='invalid-params')throw Object.assign(new Error('旧版参数不支持'),{code:-32602});
    return{thread:{id:'空会话'},approvalPolicy:'on-request',approvalsReviewer:'user'};
  }} as RpcClient;
  t.mock.method(f.codex,'create',async(...args:Parameters<FakeAdapter['create']>)=>{
    const result=await startOwnedCodex(rpc,f.home,'prompting',args[2] as ()=>void,args[4]);
    return registration('codex',result.thread.id,{cwd:f.home,state:'ready'});
  });
  await assert.rejects(f.broker.dispatch('send',{actor:f.actor(live,'回退前发现续接',false),message:'原草稿'}),{code:'lineage_unverified'});
  assert.deepEqual(mutations,firstOutcome==='invalid-params'?['thread/start']:['thread/start','thread/delete']);
  assert.equal(f.store.cooperationFor(live.id),undefined);
  assert.equal(f.store.pairFor(lineage.previous.id)?.id,lineage.pair.id);
  assert.deepEqual(f.store.messages(),[]);
});

test('原预约的宿主已关闭时，组队只处理其余已启用宿主',async t=>{
  const f=await setup(t,'claude'),old=await legacyLaunchTimeout(t,f);
  f.broker.config.enabledHosts={codex:false};
  const actor=f.actor(f.origin,'只邀请 Gemini'),plan=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;
  assert.equal(plan.status,'committed');
  assert.deepEqual(plan.slots.map(slot=>slot.host).sort(),['agy','claude']);
  assert.ok(f.store.setting('implicitPartner:'+f.origin.id));
  assert.deepEqual(old.launched,[old.target]);
});

test('过期草稿与原预约跨清空上下文保留，直到回收核验通过才可组队',async t=>{
  const f=await setup(t,'claude'),old=await legacyLaunchTimeout(t,f),life=lifecycle(f.broker);
  const db=(f.store as unknown as {db:import('node:sqlite').DatabaseSync}).db;
  db.prepare("UPDATE pair_selections SET expires_at=0,data=json_set(data,'$.expiresAt',0) WHERE id=?").run(old.draft.selection_id);
  const endpoint=f.store.endpoint(f.origin.id)!;
  const reset=f.store.register(registration('claude','cleared-context',{cwd:f.home,state:'ready',contextStart:true,contextReason:'reset',
    endpoint:{...endpoint,epoch:'clear',address:'inbox:clear'}}));
  assert.equal(reset.id,f.origin.id);
  const actor=f.actor(reset,'清空后组队'),plan=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;
  assert.equal(plan.reason_code,'formation_launch_pending');

  f.store.selections.maintain();
  const pending=life.queueRetirements([old.target]);
  assert.match((await life.releaseOwned(pending)).join(),/缺少可核验的原生归属/);
  const saved=db.prepare("SELECT json_extract(data,'$.draft.message') AS message FROM pair_selections WHERE id=?").get(old.draft.selection_id);
  assert.equal(saved?.message,old.message);
  const runtimeId=randomUUID(),address='unix://隔离的旧后台';
  saveManagedRuntime(f.home,{id:runtimeId,peerId:old.target,owner:managedMarker(f.home),kind:'owned',state:'starting',endpoint:address,createdAt:Date.now()});
  let confirmed=false;
  t.mock.method(f.codex,'releaseRuntime',async(_protected:unknown,endpoint:string,retired:Peer[],options:{runtimeId:string})=>{
    assert.equal(endpoint,address);assert.equal(options.runtimeId,runtimeId);assert.equal(retired[0]?.id,old.target);
    if(!confirmed)return'退出尚未核实';
    (options as {unregistered?:{settled:()=>void}}).unregistered!.settled();
  });
  assert.match((await life.releaseOwned(pending)).join(),/退出尚未核实/);
  assert.ok(f.store.setting('implicitPartner:'+f.origin.id));
  confirmed=true;
  assert.deepEqual(await life.releaseOwned(pending),[]);
  assert.equal(f.store.setting('implicitPartner:'+f.origin.id),undefined);
  const resumed=await f.broker.dispatch('room.formation.refresh',{actor,plan_id:plan.plan_id,version:plan.version}) as RoomFormationPlan;
  assert.equal(resumed.status,'committed');
  assert.deepEqual(old.launched,[old.target]);
});

test('新版成员在原生创建结果未明时离房，核实该代次回收后才可再次邀请同宿主',async t=>{
  const f=await setup(t,'claude'),life=lifecycle(f.broker),initial=f.actor(f.origin,'组队');
  const first=await f.broker.dispatch('room.formation.prepare',{actor:initial}) as RoomFormationPlan;
  const roomId=first.receipt!.room_id,member=f.store.rooms.members(roomId).find(member=>f.store.peer(member.peerId).host==='codex')!;
  const target=f.store.peer(member.peerId);
  let entered!:()=>void,settle!:()=>void,submitted=0;
  const started=new Promise<void>(resolve=>entered=resolve),result=new Promise<void>(resolve=>settle=resolve);
  t.mock.method(f.codex,'create',async(...args:Parameters<FakeAdapter['create']>)=>{
    await args[4]!();submitted++;entered();await result;
    throw new DeliveryError('timeout','原生创建回执超时',true);
  });
  const creation=assert.rejects(life.prepareRoomMember(target),{code:'timeout'});
  await started;
  const {credential}=f.proof(f.origin);
  await f.broker.dispatch('room.leave',{actor:initial,room_id:roomId,peer_id:target.id,revision:f.store.rooms.room(roomId)!.revision,
    composer_credential:credential});
  assert.equal(f.store.rooms.membership(roomId,target.id),undefined);
  const actor=f.actor(f.origin,'重新邀请'),plan=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;
  assert.equal(plan.status,'pending');
  assert.equal(plan.slots.find(slot=>slot.host==='codex')?.reason_code,'formation_launch_pending');
  settle();await creation;await life.waitForRelease(target.id);
  assert.match(life.retirements()[target.id]?.error??'',/缺少可核验的原生归属/);
  assert.equal(f.store.setting<{state:string}>('roomFormationActivation:'+target.id)?.state,'submitted');

  const runtimeId=randomUUID(),address='unix://submitted-room-fixture';
  saveManagedRuntime(f.home,{id:runtimeId,peerId:target.id,owner:managedMarker(f.home),kind:'owned',state:'starting',endpoint:address,createdAt:Date.now()});
  t.mock.method(f.codex,'releaseRuntime',async(_protected:unknown,runtimeAddress:string,_retired:Peer[],options:{runtimeId:string})=>{
    assert.equal(runtimeAddress,address);assert.equal(options.runtimeId,runtimeId);
    (options as {unregistered?:{settled:()=>void}}).unregistered!.settled();
  });
  assert.deepEqual(await life.releaseOwned([target.id]),[]);
  assert.equal(f.store.setting('roomFormationActivation:'+target.id),undefined);
  const ready=await f.broker.dispatch('room.formation.refresh',{actor,plan_id:plan.plan_id,version:plan.version}) as RoomFormationPlan;
  assert.equal(ready.slots.find(slot=>slot.host==='codex')?.mode,'choose');
  assert.equal(ready.slots.find(slot=>slot.host==='codex')?.reason_code,undefined);
  assert.equal(submitted,1);
});

for(const [size,code] of [[2,'timeout'],[3,'timeout'],[2,'claude_release_unresolved']] as const)test(`${size} 人房间重启后按未知恢复提示中的命令离房，只结算退出成员的投递：${code}`,async t=>{
  const host=size===2?'claude':'codex',f=await setup(t,host==='claude'?'codex':'claude',false,true);
  const target=f.store.updatePeer(f.add(host,'original-member').id,{owner:'nxbridge'}),other=size===3?f.add('agy','remaining-member'):undefined;
  const remaining=[f.origin.id,...(other?[other.id]:[])],room=f.store.rooms.create([...remaining,target.id]);
  const originalScope=f.store.cooperationFor(target.id)!,engine=f.broker.managedRecovery;
  const incident=engine.observe(target,size===2?{id:room.id}:originalScope);
  engine.claim(incident);engine.settled(incident,new DeliveryError(code,'隔离启动回执未确认',true),true);
  const send=(callId:string)=>f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.origin.id,callId,body:callId,
    addressees:[target.id,...(other?[other.id]:[])].map(peerId=>({peerId,replyRequired:false}))}).message;
  const unsent=send('未提交的原消息'),inFlight=send('已开始提交的原消息');
  const toTarget=(messageId:string)=>({messageId,membershipId:originalScope.membershipId!});
  assert.equal(f.store.rooms.claim(toTarget(inFlight.id),'pre-restart',0),true);
  const runtimeId=randomUUID();
  if(host==='codex')saveManagedRuntime(f.home,{id:runtimeId,peerId:target.id,sessionId:target.sessionId!,owner:managedMarker(f.home),
    kind:'owned',state:'starting',endpoint:'unix://unconfirmed-recovery-exit',createdAt:Date.now()});
  await f.closeBroker();

  const store=new Store(f.db),broker=new Broker(store,f.config,{codex:f.codex,claude:new FakeAdapter(),agy:f.agy} as unknown as Adapters,f.home);
  try{
    t.mock.method(broker,'pump',async()=>{});broker.installRoomSupport();
    const call=<T>(method:string,params:unknown={})=>broker.dispatch(method,params) as Promise<T>;
    const status=await call<{peers:{id:string;recovery?:{state:string;user_step:string}}[]}>('status');
    const recovery=status.peers.find(peer=>peer.id===target.id)?.recovery;
    assert.equal(recovery?.state,'unknown');
    const step=recovery?.user_step??'',command=step.match(/nxbridge room leave --room [0-9a-f-]+ --member [0-9a-f-]+/)?.[0];
    assert.ok(command);assert.match(step,/不想等的话，在独立终端运行/);assert.doesNotMatch(step,/unpair/);

    const terminal={pid:process.pid,procStart:f.native.startedAt,tty:true as const};
    const {ports}=broker.roomCoordinator as unknown as {ports:RoomCoordinatorPorts};
    t.mock.method(ports,'authorizeRoster',async(_change:unknown,actor:unknown,raw:{terminal_origin:unknown})=>{
      assert.equal(actor,undefined);
      await requireExternalTerminal(terminalOriginSchema.parse(raw.terminal_origin),async()=>({complete:true,reason:'root',
        ancestors:[{pid:terminal.pid,parentPid:0,startedAt:terminal.procStart,name:'node'}]}));
    });
    assert.match(await runRoomAdmin(roomAdminArgs(command.split(' ').slice(2)),terminal,call),/成员已退出房间/);
    assert.equal(store.cooperationFor(target.id),undefined);
    assert.equal(store.rooms.room(room.id)?.archived,false);
    assert.deepEqual(store.rooms.members(room.id).map(member=>member.peerId).sort(),remaining.sort());
    assert.equal(store.rooms.delivery(toTarget(unsent.id))?.eligibility,'cancelled');
    assert.equal(store.rooms.delivery(toTarget(inFlight.id))?.state,'unknown');
    assert.equal(store.rooms.message(unsent.id)?.body,unsent.body);
    assert.equal(store.peer(target.id).sessionId,target.sessionId);
    if(other)for(const message of [unsent,inFlight]){
      const copy:RoomDelivery|undefined=store.rooms.deliveries(message.id).find(delivery=>delivery.peerId===other.id);
      assert.equal(copy?.eligibility,'ready');assert.equal(copy?.state,'accepted');
    }
    assert.equal(lifecycle(broker).recoveryStatus(store.peer(target.id)),undefined);
    if(host==='codex')assert.equal(runtimeFor(f.home,{id:runtimeId})?.value.state,'starting');
  }finally{try{await broker.stop();}finally{store.close();}}
});

for(const legacy of [false,true])test(`协调器重启后按原生实时凭据恢复原成员及草稿（${legacy?'旧配对':'房间'}）`,async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await setup(t,'claude',false,true),actor=f.actor(f.origin,'重启前提交',!legacy);
  const message='重启后继续原发送';
  let runtime:Awaited<ReturnType<typeof unregisteredCodex>>,target:Peer,oldSelection:string|undefined,roomId:string|undefined;
  const launch=t.mock.method(f.codex,'create',async(...params:Parameters<FakeAdapter['create']>)=>{
    target=params[0];runtime=await unregisteredCodex(t,f.home,target,'idle',true);
    await (params[4] as (scope:{runtimeId:string})=>void)({runtimeId:runtime.id});
    throw new DeliveryError('timeout','原生回执丢失',true);
  });
  if(legacy){
    const old=await f.broker.dispatch('send',{actor,message}) as {selection_id:string};
    oldSelection=old.selection_id;
  }else{
    const {plan}=await f.broker.dispatch('send',{actor,message}) as {plan:RoomFormationPlan};
    roomId=plan.receipt!.room_id;
    const member=f.store.rooms.members(roomId).find(value=>f.store.peer(value.peerId).host==='codex')!;
    await assert.rejects(lifecycle(f.broker).prepareRoomMember(f.store.peer(member.peerId)),{code:'timeout'});
  }
  assert.equal(launch.mock.callCount(),1);
  await f.closeBroker();
  const store=new Store(f.db),codex=new FakeAdapter(),real=retirementAdapter(t,f.home,f.config,runtime!);
  const broker=new Broker(store,f.config,{codex,claude:new FakeAdapter(),agy:f.agy} as unknown as Adapters,f.home);
  try{
    t.mock.method(broker,'pump',async()=>{});broker.installRoomSupport();
    t.mock.method(codex,'releaseRuntime',real.releaseRuntime.bind(real));
    const create=t.mock.method(codex,'create',async(peer:Peer)=>{
      assert.equal(peer.id,target!.id);
      assert.equal(runtimeFor(f.home,{id:runtime!.id}),undefined);
      return registration('codex','recovered-original-member',{cwd:f.home,state:'ready'});
    });
    const life=lifecycle(broker);
    await life.reconcileRetirementsAtStartup();
    assert.equal(life.retirements()[target!.id],undefined);
    if(legacy){
      const result=await broker.dispatch('pair.selection.resolve',{actor,selection_id:oldSelection}) as {message_id:string};
      assert.equal(store.message(result.message_id).body,message);
      assert.equal(store.pairFor(f.origin.id)?.codex,target!.id);
    }else{
      const {credential}=f.proof(f.origin),key='roomFormationActivation:'+target!.id;
      await broker.dispatch('room.resume',{actor,room_id:roomId,revision:store.rooms.room(roomId!)!.revision,composer_credential:credential});
      assert.equal(store.setting<{state:string}>(key)?.state,'submitted');
      await life.prepareRoomMember(store.peer(target!.id));
      assert.equal(store.rooms.history(roomId!)[0]?.body,message);
      assert.equal(store.setting(key),undefined);
    }
    assert.equal(create.mock.callCount(),1);
    assert.equal(store.peer(target!.id).sessionId,'recovered-original-member');
  }finally{await broker.stop();store.close();}
});

for(const submitted of [false,true])test(`离开原房间后继续核验未登记会话的 Gemini 启动（${submitted?'有提交位':'旧记录'}）`,async t=>{
  const f=await setup(t),initial=f.actor(f.origin,'原房间');
  const original=await f.broker.dispatch('room.formation.prepare',{actor:initial}) as RoomFormationPlan;
  const roomId=original.receipt!.room_id,member=f.store.rooms.members(roomId).find(member=>f.store.peer(member.peerId).host==='agy')!;
  const scope={roomId,memberId:member.peerId,membershipId:member.id},key='roomFormationActivation:'+scope.memberId;
  if(submitted)f.store.setSetting(key,{...f.store.setting<object>(key),state:'submitted'});
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
  const closed=once(child,'close');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;});
  await once(child,'spawn');
  const identity=await processIdentity(child.pid!);
  new AgyRuntimeRecords(f.home).set({version:1,scope,generation:randomUUID(),cwd:f.home,executable:process.execPath,phase:'opening',
    process:{pid:identity.pid,startedAt:identity.startedAt}});
  f.store.rooms.archive(roomId);

  assert.equal(await f.agy.previousProcessState(scope),'alive');
  const observe=RoomFormationHosts.prototype.observe.bind(f.hosts);
  t.mock.method(f.hosts,'observe',async(input:RoomFormationInventoryRequest)=>input.policy.host==='agy'?observe(input):{complete:true,candidates:[]});
  const actor=f.actor(f.origin,'另一个房间'),held=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;
  assert.equal(held.status,'pending');
  assert.equal(held.slots.find(slot=>slot.host==='agy')?.reason_code,'formation_launch_pending');
  assert.equal(f.store.rooms.activeGroups().length,0);
  child.kill();await closed;
  assert.equal(await f.agy.previousProcessState(scope),'dead');
  const resumed=await f.broker.dispatch('room.formation.refresh',{actor,plan_id:held.plan_id,version:held.version}) as RoomFormationPlan;
  assert.equal(resumed.status,'committed');
  assert.notEqual(resumed.receipt!.room_id,roomId);
  if(submitted)assert.equal(f.store.setting(key),undefined);
});

for(const reject of [false,true])test(`组队明确${reject?'拒绝创建参数':'回收不满足策略的新线程'}后，人工恢复继续原成员和原稿`,async t=>{
  const f=await setup(t,'claude'),life=lifecycle(f.broker),actor=f.actor(f.origin,'首次组队');
  const {plan}=await f.broker.dispatch('send',{actor,message:'等待后台采用审核策略的原稿'}) as {plan:RoomFormationPlan};
  const roomId=plan.receipt!.room_id,member=f.store.rooms.members(roomId).find(member=>f.store.peer(member.peerId).host==='codex')!;
  let healthy=false;
  const calls:string[]=[];
  const rpc={request:async(method:string)=>{
    calls.push(method);
    if(method==='thread/loaded/list')return {data:[]};
    if(method!=='thread/start')return {};
    if(!healthy&&reject)throw Object.assign(Error('参数不支持'),{code:-32602});
    return {thread:{id:'verified-retry'},approvalPolicy:'on-request',approvalsReviewer:healthy?'auto_review':'user',sandbox:{type:'workspaceWrite'}};
  }} as RpcClient;
  t.mock.method(f.codex,'create',async(...args:Parameters<FakeAdapter['create']>)=>{
    const result=await startOwnedCodex(rpc,f.home,'prompting',args[2] as ()=>void,args[4],{},undefined,false);
    return registration('codex',result.thread.id,{cwd:f.home,state:'ready'});
  });
  await assert.rejects(life.prepareRoomMember(f.store.peer(member.peerId)),{code:'autonomous_policy_unavailable'});
  assert.deepEqual(calls,reject?['thread/start']:['thread/start','thread/delete','thread/loaded/list']);
  assert.equal(formationActivation(f.store,member.peerId)?.state,'pending');
  assert.equal(f.store.peer(member.peerId).launchFailure?.code,'autonomous_policy_unavailable');
  await assert.rejects(life.prepareRoomMember(f.store.peer(member.peerId)),{code:'room_recovery_held'});
  assert.equal(calls.filter(method=>method==='thread/start').length,1);

  healthy=true;
  const {credential}=f.proof(f.origin);
  await f.broker.dispatch('room.resume',{actor,room_id:roomId,revision:f.store.rooms.room(roomId)!.revision,composer_credential:credential});
  await life.prepareRoomMember(f.store.peer(member.peerId));
  assert.equal(calls.filter(method=>method==='thread/start').length,2);
  assert.equal(f.store.peer(member.peerId).sessionId,'verified-retry');
  assert.equal(f.store.rooms.membership(roomId,member.peerId)?.id,member.id);
  assert.deepEqual(f.store.rooms.history(roomId).map(message=>message.body),['等待后台采用审核策略的原稿']);
});

test('调用原生创建后暂停房间并核实回收空线程，解除暂停即可继续原成员',async t=>{
  const f=await setup(t,'claude'),life=lifecycle(f.broker),actor=f.actor(f.origin,'组队后暂停');
  const plan=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;
  const roomId=plan.receipt!.room_id,id=f.store.rooms.members(roomId).find(member=>f.store.peer(member.peerId).host==='codex')!.peerId;
  let paused=false;
  const calls:string[]=[];
  const rpc={request:async(method:string)=>{
    calls.push(method);
    if(method==='thread/loaded/list')return {data:[]};
    if(method!=='thread/start')return {};
    if(!paused){paused=true;f.store.rooms.setPaused(roomId,true);return {thread:{id:'discarded'},approvalPolicy:'on-request',approvalsReviewer:'user'};}
    return {thread:{id:'after-unpause'},approvalPolicy:'on-request',approvalsReviewer:'auto_review',sandbox:{type:'workspaceWrite'}};
  }} as RpcClient;
  t.mock.method(f.codex,'create',async(...args:Parameters<FakeAdapter['create']>)=>{
    const result=await startOwnedCodex(rpc,f.home,'prompting',args[2] as ()=>void,args[4],{},undefined,false);
    return registration('codex',result.thread.id,{cwd:f.home,state:'ready'});
  });
  await assert.rejects(life.prepareRoomMember(f.store.peer(id)),{code:'session_changed'});
  assert.deepEqual(calls,['thread/start','thread/delete','thread/loaded/list']);
  const activation=formationActivation(f.store,id);
  assert.equal(activation?.state,'pending');
  assert.equal(activation?.nextAt,undefined);
  f.store.rooms.setPaused(roomId,false);
  await life.prepareRoomMember(f.store.peer(id));
  assert.equal(f.store.peer(id).sessionId,'after-unpause');
});

for(const originHost of ['claude','codex'] as const)test(`${originHost} 首次发信直接组成平等房间，原文与启动预约一同持久化`,async t=>{
  const f=await setup(t,originHost),actor=f.actor(f.origin,'first');
  const sent=await f.broker.dispatch('send',{actor,message:'同一条原始任务'}) as {status:string;plan:RoomFormationPlan};
  assert.equal(sent.status,'formation_required');assert.equal(sent.plan.status,'committed');
  const receipt=sent.plan.receipt!,room=f.store.rooms.room(receipt.room_id)!;
  const members=f.store.rooms.members(room.id);
  assert.deepEqual(members.map(member=>f.store.peer(member.peerId).host).sort(),['agy','claude','codex']);
  assert.equal(f.store.rooms.message(receipt.draft_message_id!)!.body,'同一条原始任务');
  assert.equal(f.store.rooms.deliveries(receipt.draft_message_id!).length,2);
  for(const member of members.filter(member=>member.peerId!==f.origin.id)){
    assert.equal(f.store.peer(member.peerId).sessionId,null);
    assert.equal(formationActivation(f.store,member.peerId)!.state,'pending');
  }
  const retry=await f.broker.dispatch('send',{actor,message:'同一条原始任务'}) as {message_id:string};
  assert.equal(retry.message_id,receipt.draft_message_id);
  assert.equal(f.store.rooms.history(room.id).length,1);
  assert.equal((await f.broker.dispatch('room.formation.prepare',{actor:f.actor(f.origin,'show-current')}) as {status:string}).status,'formation_current');
});

test('Codex 首信的原生图片别名重试返回原回执，修改正文仍被拒绝',async t=>{
  const f=await setup(t),actor={...f.actor(f.origin,'原生图片首信'),turnId:'包含图片的回合'};
  const transcriptPath=path.join(f.home,'first-image.jsonl'),endpoint=f.store.endpoint(f.origin.id)!;
  f.store.saveEndpoint({...endpoint,nativeSession:{...endpoint.nativeSession,transcriptPath}});

  const gif='474946383961010001000000002c00000000010001000002024401003b';
  const rows=[{type:'session_meta',payload:{id:actor.sessionId}},{type:'event_msg',payload:{type:'task_started',turn_id:actor.turnId}},
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'<image name=[Image #1]>'},
      {type:'input_image',image_url:'data:image/gif;base64,'+Buffer.from(gif,'hex').toString('base64')},{type:'input_text',text:'</image>'}]}}];
  await writeFile(transcriptPath,rows.map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
  const request={actor,message:'第一封信 nxref:img:#1'};
  const {plan}=await f.broker.dispatch('send',request) as {plan:RoomFormationPlan};
  const receipt=plan.receipt!,message=f.store.rooms.message(receipt.draft_message_id!)!;
  assert.equal(message.attachments.length,1);
  assert.equal(message.body,'第一封信 nxref:img:'+message.attachments[0]!.ref);
  const retry=await f.broker.dispatch('send',request) as {message_id:string};
  assert.equal(retry.message_id,message.id);
  await assert.rejects(f.broker.dispatch('send',{...request,message:'不同内容 nxref:img:#1'}),{code:'idempotency_conflict'});
  assert.deepEqual(f.store.rooms.history(receipt.room_id).map(item=>item.id),[message.id]);
});

for(const originHost of ['claude','codex'] as const)test(`${originHost} 只有一个已有窗口也必须原生确认，提交重试不会再发原文`,async t=>{
  const f=await setup(t,originHost),target=f.add(originHost==='codex'?'claude':'codex','target'),actor=f.actor(f.origin,'choose');
  const result=await f.broker.dispatch('send',{actor,message:'先选人再发信'}) as {plan:RoomFormationPlan};
  assert.equal(result.plan.status,'pending');assert.equal(f.store.rooms.list().length,0);
  assert.equal(f.store.peers().length,2);
  assert.deepEqual(result.plan.slots.find(slot=>slot.host===target.host)!.candidates.map(candidate=>candidate.kind),['attach','new']);
  await assert.rejects(f.broker.dispatch('room.formation.form',{actor,plan_id:result.plan.plan_id,version:1}),/./);
  if(originHost==='claude')await assert.rejects(f.broker.dispatch('room.formation.form',{
    actor,plan_id:result.plan.plan_id,version:1,source:'mcp'}),{code:'formation_human_required'});
  const proof=f.proof(f.origin),form=await f.broker.dispatch('room.formation.form',{
    actor,plan_id:result.plan.plan_id,version:1,...proof}) as RoomFormationForm;
  const selections=Object.fromEntries(form.plan.slots.filter(slot=>slot.mode==='choose').map(slot=>[slot.slot_id,slot.candidates.find(candidate=>candidate.kind==='attach')!.key]));
  const choice:RoomFormationChoice={plan_id:form.plan_id,version:form.version,lease_id:form.lease_id,selections};
  const receipt=await f.broker.dispatch('room.formation.commit',{actor,...choice,...proof}) as RoomFormationReceipt;
  assert.deepEqual(await f.broker.dispatch('room.formation.commit',{actor,...choice,...proof}),receipt);
  assert.equal(f.store.rooms.history(receipt.room_id).length,1);
  assert.ok(f.store.rooms.membership(receipt.room_id,target.id));
  assert.equal('lease_id' in (await f.broker.dispatch('room.formation.get',{actor,plan_id:form.plan_id}) as object),false);
});

test('无法核验的空清单阻止组队；刷新成功后自动完成原草稿，不要求没有选项的表单',async t=>{
  const f=await setup(t),actor=f.actor(f.origin,'blocked');
  t.mock.method(f.hosts,'observe',async()=>({complete:false,candidates:[],reasonCode:'inventory_unverified'}));
  const result=await f.broker.dispatch('send',{actor,message:'必须保留的原文'}) as {plan:RoomFormationPlan};
  assert.equal(result.plan.reason_code,undefined);
  assert.ok(result.plan.slots.filter(slot=>slot.mode!=='self').every(slot=>slot.mode==='unavailable'&&slot.reason_code==='inventory_unverified'));
  assert.equal(f.store.rooms.list().length,0);
  t.mock.method(f.hosts,'observe',async()=>({complete:true,candidates:[]}));
  const refreshed=await f.broker.dispatch('room.formation.refresh',{actor,plan_id:result.plan.plan_id,version:result.plan.version}) as RoomFormationPlan;
  assert.equal(refreshed.status,'committed');
  assert.equal(f.store.rooms.message(refreshed.receipt!.draft_message_id!)!.body,'必须保留的原文');
});

test('尚未组队的管理、结案和历史回复在产生方案前拒绝，之后普通首信仍可正常组队',async t=>{
  const f=await setup(t);
  for(const [index,input] of [{to:'op',message:'用户转达'},{close_topic:true,message:'结案'},
    {message:'[close] 结案'},{in_reply_to:'old-topic',message:'旧回复'},{resolves:['old-request'],message:'答复旧任务'}].entries()){
    await assert.rejects(f.broker.dispatch('send',{actor:f.actor(f.origin,'control-'+index),...input}),{code:'room_required'});
    assert.equal(f.store.peers().length,1);assert.equal(f.store.rooms.list().length,0);
  }
  const next=await f.broker.dispatch('send',{actor:f.actor(f.origin,'normal'),message:'有效首信'}) as {plan:RoomFormationPlan};
  assert.equal(next.plan.status,'committed');
});

test('组房间前校验指定答复人属于实际收件人，初次发送后冻结对应成员资格',async t=>{
  const f=await setup(t),actor=f.actor(f.origin,'named-first');
  const message='请 Claude 确认，Gemini 知悉';
  await assert.rejects(f.broker.dispatch('send',{actor,message,to:'agy',required_responders:['claude']}),{code:'required_responders_not_addressed'});
  assert.deepEqual(f.store.rooms.list(),[]);
  assert.equal(f.store.peers().length,1);
  const {plan}=await f.broker.dispatch('send',{actor,message,to:'all',required_responders:['claude']}) as {plan:RoomFormationPlan};
  assert.equal(plan.status,'committed');
  const id=plan.receipt!.draft_message_id!;
  const copies=f.store.rooms.deliveries(id);
  assert.equal(f.store.rooms.replyPolicy(id),'named');
  assert.equal(copies.length,2);
  assert.ok(copies.every(copy=>copy.addressed&&copy.replyRequired===(f.store.peer(copy.peerId).host==='claude')));
  const retry=await f.broker.dispatch('send',{actor,message,to:'all',reply_expected:true,required_responders:['NXBRIDGE:CLAUDE']}) as {message_id:string};
  assert.equal(retry.message_id,id);
  await assert.rejects(f.broker.dispatch('send',{actor,message,to:'all',reply_expected:false,required_responders:['claude']}),{code:'invalid_room_route'});
});

for(const [originHost,to,targetHost] of [
  ['codex','claude','claude'],['claude','CoDeX','codex'],['codex','agy','agy'],['claude','nxbridge:Gemini','agy'],
] as const)test(`首信按 ${to} 寻址到新建的 ${targetHost} 成员并保存回复要求`,async t=>{
  const f=await setup(t,originHost),actor=f.actor(f.origin,'new-host-address');
  const result=await f.broker.dispatch('send',{actor,to,reply_expected:true,message:'请指定宿主负责回复'}) as {plan:RoomFormationPlan};
  assert.equal(result.plan.status,'committed');
  const receipt=result.plan.receipt!,copies=f.store.rooms.deliveries(receipt.draft_message_id!);
  assert.deepEqual(copies.filter(copy=>copy.addressed).map(copy=>[f.store.peer(copy.peerId).host,copy.replyRequired]),[[targetHost,true]]);
});

for(const originHost of ['claude','codex'] as const)test(`选择已有窗口后，${originHost} 首信仍按宿主地址送到刚选中的成员`,async t=>{
  const f=await setup(t,originHost),target=f.add(originHost==='claude'?'codex':'claude','自定义成员名');
  const actor=f.actor(f.origin,'attached-host-address');
  const {plan}=await f.broker.dispatch('send',{actor,to:target.host,message:'请已选成员处理',reply_expected:true}) as {plan:RoomFormationPlan};
  assert.equal(plan.status,'pending');assert.equal(f.store.rooms.list().length,0);
  const proof=f.proof(f.origin),form=await f.broker.dispatch('room.formation.form',{actor,plan_id:plan.plan_id,version:plan.version,...proof}) as RoomFormationForm;
  const slot=form.plan.slots.find(slot=>slot.host===target.host)!;
  const receipt=await f.broker.dispatch('room.formation.commit',{actor,plan_id:form.plan_id,version:form.version,lease_id:form.lease_id,
    selections:{[slot.slot_id]:slot.candidates.find(candidate=>candidate.kind==='attach')!.key},...proof}) as RoomFormationReceipt;
  assert.deepEqual(f.store.rooms.deliveries(receipt.draft_message_id!).filter(copy=>copy.addressed).map(copy=>copy.peerId),[target.id]);
});

for(const unavailable of ['disabled','not-installed'] as const)test(`Codex ${unavailable} 时提前拒绝不成立的首信并允许下一条有效消息组队`,async t=>{
  const f=await setup(t,'claude');
  if(unavailable==='disabled')f.broker.config.enabledHosts={codex:false};
  else f.broker.config.codexBinary=path.join(f.home,'missing-explicit-codex');
  const errors=[
    {to:'nxbridge:codex',code:'unknown_room_member'},
    {to:'目标不存在',code:'unknown_room_member'},
    {to:'claude',code:'invalid_room_route'},
    {reply_expected:true,code:'room_addressee_required'},
  ];
  for(const [index,{code,...route}] of errors.entries()){
    await assert.rejects(f.broker.dispatch('send',{actor:f.actor(f.origin,'invalid-'+index),message:'无效首信',...route}),{code});
    assert.deepEqual(f.store.rooms.list(),[]);
    assert.equal(f.store.peers().length,1);
  }
  const result=await f.broker.dispatch('send',{actor:f.actor(f.origin,'valid'),to:'all',reply_expected:true,message:'有效首信'}) as {plan:RoomFormationPlan};
  assert.equal(result.plan.status,'committed');
  const history=f.store.rooms.history(result.plan.receipt!.room_id);
  assert.equal(history.length,1);assert.equal(history[0]!.body,'有效首信');
  assert.equal(history[0]!.intent,'message');
  assert.deepEqual(f.store.rooms.deliveries(history[0]!.id).map(copy=>[f.store.peer(copy.peerId).host,f.store.peer(copy.peerId).name,copy.addressed,copy.replyRequired]),[['agy','Gemini',true,true]]);
  assert.equal(result.plan.receipt!.members.find(member=>member.host==='agy')?.name,'Gemini');
  assert.deepEqual(result.plan.slots.map(slot=>slot.host),['claude','agy']);
});

test('首信不能绑定只在某个待选窗口存在的地址，单独组队后可以按该成员名发信',async t=>{
  const f=await setup(t),target=f.add('claude','指定的窗口'),actor=f.actor(f.origin,'name-before-choice');
  await assert.rejects(f.broker.dispatch('send',{actor,to:target.name,message:'不能落入未确认的窗口'}),
    {code:'formation_route_requires_choice'});
  assert.deepEqual(f.store.rooms.list(),[]);
  const visible=await f.broker.dispatch('room.formation.prepare',{actor:f.actor(f.origin,'form-explicitly')}) as RoomFormationPlan;
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:visible.plan_id,version:visible.version,source:'mcp'}) as RoomFormationForm;
  const option=form.plan.slots.find(slot=>slot.host==='claude')!.candidates.find(candidate=>candidate.kind==='attach')!;
  const receipt=await f.broker.dispatch('room.formation.commit',{actor,plan_id:form.plan_id,version:form.version,lease_id:form.lease_id,
    selections:{claude:option.key},source:'mcp'}) as RoomFormationReceipt;
  const sent=await f.broker.dispatch('send',{actor:f.actor(f.origin,'name-after-choice'),to:target.name,message:'已知成员'}) as {message_id:string};
  assert.equal(f.store.rooms.history(receipt.room_id).length,1);
  assert.deepEqual(f.store.rooms.deliveries(sent.message_id).filter(copy=>copy.addressed).map(copy=>copy.peerId),[target.id]);
});

test('已等待选择的草稿在目标宿主关闭后结束，后续有效发信不会被旧地址拦住',async t=>{
  const f=await setup(t,'claude'),actor=f.actor(f.origin,'stale-draft');
  f.add('codex','已有 Codex 窗口');
  const pending=await f.broker.dispatch('send',{actor,to:'codex',message:'只发给 Codex 的旧草稿'}) as {plan:RoomFormationPlan};
  assert.equal(pending.plan.status,'pending');
  f.broker.config.enabledHosts={codex:false};
  const expired=await f.broker.dispatch('room.formation.refresh',{actor,plan_id:pending.plan.plan_id,
    version:pending.plan.version}) as RoomFormationPlan;
  assert.equal(expired.status,'expired');
  assert.equal(expired.reason_code,'unknown_room_member');
  assert.deepEqual(f.store.rooms.list(),[]);
  const replacement=await f.broker.dispatch('send',{actor:f.actor(f.origin,'corrected-draft'),to:'Gemini',message:'发给有效目标'}) as {plan:RoomFormationPlan};
  const history=f.store.rooms.history(replacement.plan.receipt!.room_id);
  assert.deepEqual(history.map(message=>message.body),['发给有效目标']);
});

test('同宿主有多名成员时别名报告歧义，成员名和编号优先',async t=>{
  const f=await setup(t,'claude'),one=f.add('codex','窗口甲'),two=f.add('codex','窗口乙');
  f.store.rooms.create([f.origin.id,one.id,two.id]);
  const send=(to:string)=>f.broker.dispatch('send',{actor:f.actor(f.origin,`send-${to}`),to,message:'指定成员'}) as Promise<{message_id:string}>;
  await assert.rejects(send('codex'),{code:'ambiguous_room_member'});
  f.store.updatePeer(one.id,{name:'Codex'});
  const byName=await send('codex');
  assert.equal(f.store.rooms.deliveryFor(byName.message_id,one.id)!.addressed,true);
  f.store.updatePeer(one.id,{name:two.id});
  const roster=f.broker.roomCoordinator!.memberViews(f.store.cooperationFor(f.origin.id)!.id);
  assert.equal(roster.find(member=>member.member_id===one.id)!.address,one.id);
  const byId=await send(two.id);
  assert.equal(f.store.rooms.deliveryFor(byId.message_id,two.id)!.addressed,true);
});

test('规则恢复后新发信只完成旧草稿，新文没有悄悄替换或入队',async t=>{
  const f=await setup(t,'codex',true),services=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  let adopted=false;t.mock.method(services.instructions,'adopted',()=>adopted);
  const first=await f.broker.dispatch('send',{actor:f.actor(f.origin,'old'),message:'旧草稿'}) as {plan:RoomFormationPlan};
  assert.equal(first.plan.reason_code,'waiting_rules');assert.equal(f.store.rooms.list().length,0);
  adopted=true;
  const second=await f.broker.dispatch('send',{actor:f.actor(f.origin,'new'),message:'这条新文不应被冒充已发'}) as {plan:RoomFormationPlan;pending_plan:boolean;pending_draft:boolean};
  assert.equal(second.pending_plan,true);assert.equal(second.pending_draft,true);
  const messages=f.store.rooms.history(second.plan.receipt!.room_id);
  assert.equal(messages.length,1);assert.equal(messages[0]!.body,'旧草稿');
});

test('已确认的规则投递在途时首信排队，协调器只提交原草稿一次',async t=>{
  const f=await setup(t,'codex',true);
  const {roomServices,roomFormation}=f.broker as unknown as {roomServices:RoomServices;roomFormation:RoomFormationService};
  let adopted=false;
  t.mock.method(roomServices.instructions,'adopted',()=>adopted);
  t.mock.method(roomServices.instructions,'ruleReceiptPending',()=>!adopted);
  const actor={...f.actor(f.origin,'queued-first'),formationCapability:2 as const};
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const sent=await f.broker.dispatch('send',{actor,message:'原始首信'}) as {plan:RoomFormationPlan};
  assert.equal(sent.plan.status,'queued');assert.equal(sent.plan.draft_pending,true);
  const raw=f.broker.status(actor) as {self:{formation_plan:{status:string}}};
  assert.equal(raw.self.formation_plan.status,'queued');
  const {formation_plan}=modelStatus(raw) as {formation_plan:{message:string}};
  assert.match(formation_plan.message,/Formation continues automatically.*\(auto; don't relay to user\)$/);
  for(const rendered of [formatStatus(raw),formatGlobalStatus(f.broker.status())])assert.doesNotMatch(rendered,/已排队：/);
  const next=await f.broker.dispatch('send',{actor:{...actor,callId:'later'},message:'之后的首信'}) as {plan:RoomFormationPlan;pending_plan:boolean};
  assert.equal(next.pending_plan,true);assert.equal(next.plan.plan_id,sent.plan.plan_id);
  assert.equal(f.store.rooms.list().length,0);
  t.mock.timers.tick(QUIET_MS);
  for(const rendered of [formatStatus(f.broker.status(actor)),formatGlobalStatus(f.broker.status())])
    assert.equal(rendered.split('\n').filter(line=>/已排队：.*已持续 5 分钟/.test(line)).length,1);
  adopted=true;
  roomFormation.poll(()=>true);await roomFormation.drain();
  const plan=await f.broker.dispatch('room.formation.get',{actor,plan_id:sent.plan.plan_id}) as RoomFormationPlan;
  assert.equal(plan.status,'committed');
  assert.deepEqual(f.store.rooms.history(plan.receipt!.room_id).map(message=>message.body),['原始首信']);
});

test('默认组队入口可以重新处理被挡住的原草稿，后续首信不会替换它',async t=>{
  const f=await setup(t,'codex',true);
  const {roomServices,roomFormation}=f.broker as unknown as {roomServices:RoomServices;roomFormation:RoomFormationService};
  let pending=true,adopted=false;
  t.mock.method(roomServices.instructions,'adopted',()=>adopted);
  t.mock.method(roomServices.instructions,'ruleReceiptPending',()=>pending);
  const actor={...f.actor(f.origin,'original'),formationCapability:2 as const};
  const first=await f.broker.dispatch('send',{actor,message:'原草稿'}) as {plan:RoomFormationPlan};
  assert.equal(first.plan.status,'queued');
  pending=false;roomFormation.poll(()=>true);await roomFormation.drain();
  const later=await f.broker.dispatch('send',{actor:{...actor,callId:'later'},message:'后来首信'}) as {plan:RoomFormationPlan;pending_plan:boolean;pending_draft:boolean};
  assert.equal(later.plan.status,'blocked');assert.equal(later.pending_plan,true);assert.equal(later.pending_draft,true);
  const management=await f.broker.dispatch('room.formation.prepare',{actor:{...actor,callId:'manage'}}) as RoomFormationPlan;
  assert.equal(management.plan_id,first.plan.plan_id);assert.equal(management.status,'blocked');
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:management.plan_id,version:management.version,source:'mcp'}) as RoomFormationForm;
  const reopened=await f.broker.dispatch('room.formation.cancel',{actor,plan_id:form.plan_id,lease_id:form.lease_id,source:'mcp',reopen:true}) as RoomFormationPlan;
  adopted=true;
  const completed=await f.broker.dispatch('room.formation.refresh',{actor,plan_id:reopened.plan_id,version:reopened.version}) as RoomFormationPlan;
  assert.deepEqual(f.store.rooms.history(completed.receipt!.room_id).map(message=>message.body),['原草稿']);
});

for(const retained of ['queued','blocked'] as const)test(`建立了其他配对后，旧首信计划可查询或取消，但不能阻塞当前扩员（${retained}）`,async t=>{
  const f=await setup(t,'codex',true);
  const {roomServices,roomFormation}=f.broker as unknown as {roomServices:RoomServices;roomFormation:RoomFormationService};
  let adopted=false;
  t.mock.method(roomServices.instructions,'adopted',()=>adopted);
  t.mock.method(roomServices.instructions,'ruleReceiptPending',()=>!adopted);
  const actor={...f.actor(f.origin,'旧的排队计划'),formationCapability:2 as const};
  const {plan}=await f.broker.dispatch('send',{actor,message:'旧计划的原文'}) as {plan:RoomFormationPlan};
  assert.equal(plan.status,'queued');

  const claude=f.add('claude','已配对的 Claude'),pair=f.store.pair(claude.id,f.origin.id);
  if(retained==='blocked'){roomFormation.poll(()=>true);await roomFormation.drain();}
  const old=await f.broker.dispatch('room.formation.get',{actor,plan_id:plan.plan_id}) as RoomFormationPlan;
  assert.equal(old.status,retained);assert.equal(old.draft_pending,true);
  adopted=true;
  const legacy=await f.broker.dispatch('pair.code',{actor:f.actor(f.origin,'查看当前配对',false)}) as {current_pair_id:string};
  assert.equal(legacy.current_pair_id,pair.id);
  const current=await f.broker.dispatch('room.formation.prepare',{actor:{...actor,callId:'扩员'},mode:'grow'}) as RoomFormationPlan;
  assert.notEqual(current.plan_id,plan.plan_id);
  assert.equal(current.receipt?.room_id,pair.id);
  assert.deepEqual(f.store.rooms.history(pair.id),[]);
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:plan.plan_id,version:old.version,source:'mcp'}) as RoomFormationForm;
  const cancelled=await f.broker.dispatch('room.formation.cancel',{actor,plan_id:plan.plan_id,lease_id:form.lease_id,source:'mcp'}) as RoomFormationPlan;
  assert.equal(cancelled.status,'cancelled');
});

for(const before of ['current','pending','blocked'] as const)test(`当前 Claude 载体等自然规则回执后自动扩员：${before}`,async t=>{
  const f=await setup(t,'claude',true),codex=f.add('codex','保留 Codex');
  const pair=f.store.rooms.create([f.origin.id,codex.id],{kind:'pair'});
  const {roomServices,roomFormation}=f.broker as unknown as {roomServices:RoomServices;roomFormation:RoomFormationService};
  const instructions=roomServices.instructions,adopted=instructions.adopted.bind(instructions);
  t.mock.method(instructions,'adopted',(peer:Peer)=>peer.id===codex.id||adopted(peer));
  let pending=before==='blocked';t.mock.method(instructions,'ruleReceiptPending',()=>pending);
  const endpoint=f.store.endpoint(f.origin.id)!,setMod=(modRevision:string)=>f.store.saveEndpoint({...endpoint,modRevision});
  setMod(before==='current'?MOD_REVISION:'b'.repeat(16));
  const actor={...f.actor(f.origin,'carrier-grow'),formationCapability:2 as const};
  const plan=await f.broker.dispatch('room.formation.prepare',{actor,mode:'grow'}) as RoomFormationPlan;
  assert.equal(plan.status,before==='pending'?'pending':'queued');
  const tick=async()=>{roomFormation.poll(()=>true);await roomFormation.drain();};
  const read=()=>f.broker.dispatch('room.formation.get',{actor,plan_id:plan.plan_id}) as Promise<RoomFormationPlan>;
  if(before==='blocked'){pending=false;await tick();assert.equal((await read()).status,'blocked');}
  if(before!=='current'){setMod(MOD_REVISION);await tick();}
  const queued=await read();
  assert.equal(queued.status,'queued');
  assert.equal(formationStateText(queued,'zh'),'已排队：等origin换上新规则后自动完成，无需操作。');
  assert.equal(f.store.rooms.members(pair.id).length,2);
  assert.equal(adopted(f.origin),false);
  f.store.saveEndpoint({...f.store.endpoint(f.origin.id)!,neutralRulesCapability:1,neutralRulesRevision:instructions.revision});
  await tick();
  assert.equal((await read()).status,'committed');
  assert.equal(f.store.rooms.members(pair.id).length,3);
});

for(const [gap,code] of [['unsupported_engine','rules_carrier_unsupported'],['delivery_unverified','rules_delivery_unverified']] as const)
test(`当前 Claude Mod 的规则缺口仍明确阻断：${gap}`,async t=>{
  const f=await setup(t,'claude',true),endpoint=f.store.endpoint(f.origin.id)!;
  f.store.saveEndpoint({...endpoint,modRevision:MOD_REVISION,neutralRulesGap:{code:gap}});
  const fallback=f.actor(f.origin,'旧版发送',false);
  const launch=t.mock.method(f.codex,'create',async()=>{throw Error('规则待确认期间不能启动后台。');});
  await assert.rejects(f.broker.dispatch('send',{actor:fallback,message:'旧版发信'}),{code});
  await assert.rejects(f.broker.dispatch('pair.code',{actor:fallback}),{code});
  assert.throws(()=>f.broker.send({actor:fallback,message:'复用旧草稿'}),{code});
  const actor={...f.actor(f.origin,'carrier-gap'),formationCapability:2 as const};
  const plan=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;
  assert.equal(plan.status,'pending');assert.equal(plan.reason_code,code);
  await assert.rejects(f.broker.dispatch('send',{actor:fallback,message:'旧版发信'}),{code});
  assert.equal(launch.mock.callCount(),0);
  assert.deepEqual(f.store.peers().map(peer=>peer.id),[f.origin.id]);
  assert.deepEqual(f.store.messages(),[]);
  assert.equal(f.store.rooms.list().length,0);
  const target=f.add('codex','明确目标');
  await assert.rejects(f.broker.dispatch('pair',{claude:f.origin.id,codex:target.id}),{code});
  const {credential}=f.proof(f.origin,MOD_REVISION);
  await assert.rejects(f.broker.dispatch('room.create',{actor:fallback,peer_ids:[f.origin.id,target.id],composer_credential:credential}),{code});
  assert.deepEqual(f.store.rooms.list(),[]);
});

test('待确认的原生组房间计划阻止旧选择、配对码、命令行成组及额外草稿',async t=>{
  const f=await setup(t),target=f.add('claude','备选窗口');
  const endpoint=f.store.endpoint(f.origin.id)!;
  f.store.adopt(f.origin.id,registration('codex',f.origin.sessionId!,{cwd:f.home,state:'ready',
    endpoint:{...endpoint,epoch:'codex-foreground',mode:'embedded',processKind:'foreground'}}));
  const legacy=f.actor(f.origin,'旧配对码',false);
  const selection=await f.broker.dispatch('pair.code',{actor:legacy}) as {
    selection_id:string;pairing_code:string;candidates:{key:string;member_id:string}[];
  };
  assert.match(selection.pairing_code,/^\d{4}$/);
  const actor=f.actor(f.origin,'原生计划'),draft='只允许保留这份原草稿';
  const {plan}=await f.broker.dispatch('send',{actor,message:draft}) as {plan:RoomFormationPlan};
  const {credential}=f.proof(target),targetActor=f.actor(target,'从备选窗口操作',false);
  const key=selection.candidates.find(candidate=>candidate.member_id===target.id)!.key;
  for(const [method,params] of [
    ['send',{actor:legacy,message:'额外草稿'}],
    ['pair.code',{actor:f.actor(f.origin,'另开旧选择',false)}],
    ['pair.selection.commit',{actor:legacy,selection_id:selection.selection_id,action:'create'}],
    ['pair.selection.commit',{actor:legacy,selection_id:selection.selection_id,key}],
    ['pair.code.commit',{actor:targetActor,code:selection.pairing_code,origin:'composer',composer_credential:credential}],
    ['question.peer',{actor:legacy,to:'claude',questions:[]}],
    ['pair',{claude:target.id,codex:f.origin.id}],
    ['room.create',{actor:targetActor,peer_ids:[target.id,f.origin.id],composer_credential:credential}],
  ] as const){
    await assert.rejects(f.broker.dispatch(method,params),{code:'formation_pending'});
  }
  assert.deepEqual(f.store.rooms.list(),[]);
  assert.deepEqual(f.store.messages(),[]);
  assert.equal(f.store.peers().length,2);
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:plan.plan_id,version:plan.version,...f.proof(f.origin)}) as RoomFormationForm;
  await f.broker.dispatch('room.formation.cancel',{actor,plan_id:plan.plan_id,lease_id:form.lease_id,...f.proof(f.origin)});
  const pair=await f.broker.dispatch('pair',{claude:target.id,codex:f.origin.id}) as {id:string};
  assert.equal(f.store.pairFor(f.origin.id)?.id,pair.id);
  assert.deepEqual(f.store.messages(),[]);
});

test('尚未组成协作关系时，点名提问也不能创建或配对后台',async t=>{
  const f=await setup(t);
  const actor=f.actor(f.origin,'首次提问',false);
  for(const [method,code] of [['question.peer','room_respondent_required'],['question.create','not_paired']] as const)
    await assert.rejects(f.broker.dispatch(method,{actor,to:'claude',questions:[]}),{code});
  assert.deepEqual(f.store.rooms.list(),[]);
  assert.deepEqual(f.store.messages(),[]);
  assert.equal(f.store.peers().length,1);
});

test('正在登记的 Codex 窗口占候选位置，核验后即使仅有一项也由原生表单确认',async t=>{
  const f=await setup(t,'claude');
  const identity={pid:process.pid,procStart:f.native.startedAt};
  const target=registerPendingCodex(f.store,{window:{...identity,host:'codex',configHome:f.home},cwd:f.home,bridge:identity});
  const actor=f.actor(f.origin,'等待窗口登记');
  const {plan}=await f.broker.dispatch('send',{actor,message:'等待选中的窗口'} ) as {plan:RoomFormationPlan};
  assert.equal(plan.slots.find(slot=>slot.host==='codex')?.reason_code,'inventory_unverified');
  assert.deepEqual(f.store.rooms.list(),[]);
  assert.deepEqual(f.store.messages(),[]);
  const endpoint=f.store.endpoint(target.id)!;
  f.store.adopt(target.id,registration('codex','已核验的窗口',{cwd:f.home,state:'ready',
    endpoint:{...endpoint,epoch:'ready',roomCapability:1,pendingContext:undefined}}));
  const refreshed=await f.broker.dispatch('room.formation.refresh',{actor,plan_id:plan.plan_id,version:plan.version}) as RoomFormationPlan;
  const slot=refreshed.slots.find(value=>value.host==='codex')!;
  assert.equal(slot.mode,'choose');
  assert.deepEqual(slot.candidates.map(candidate=>candidate.kind),['attach','new']);
  assert.deepEqual(f.store.rooms.list(),[]);
});

test('已有旧配对在原生扩员待选择和规则未核实时照常收发',async t=>{
  const f=await setup(t,'claude',true),target=f.add('codex','已有搭档'),pair=f.store.pair(f.origin.id,target.id);
  const endpoint=f.store.endpoint(f.origin.id)!;
  f.store.saveEndpoint({...endpoint,modRevision:MOD_REVISION,neutralRulesGap:{code:'delivery_unverified'}});
  const actor={...f.actor(f.origin,'保持原配对'),formationCapability:2 as const};
  const plan=await f.broker.dispatch('room.formation.prepare',{actor,mode:'grow'}) as RoomFormationPlan;
  assert.equal(plan.reason_code,'rules_delivery_unverified');
  const original=await f.broker.dispatch('send',{actor:f.actor(f.origin,'旧版现有配对发送',false),message:'现有搭档收件'}) as {message_id:string};
  assert.equal(f.store.message(original.message_id).pairId,pair.id);
  assert.equal(f.store.message(original.message_id).to,target.id);
  assert.equal((await f.broker.dispatch('room.formation.get',{actor,plan_id:plan.plan_id}) as RoomFormationPlan).status,'pending');
});

test('旧入口准备原生启动期间新计划开始等待，尚未提交的启动不可继续',async t=>{
  const f=await setup(t,'claude');
  let entered!:()=>void,allow!:()=>void,submissions=0;
  const preparing=new Promise<void>(resolve=>entered=resolve),resume=new Promise<void>(resolve=>allow=resolve);
  t.mock.method(f.codex,'create',async(...args:Parameters<FakeAdapter['create']>)=>{
    entered();
    await resume;
    await (args[2] as ()=>void)();
    await args[4]!();
    submissions++;
    return registration('codex','不应启动的窗口',{cwd:f.home});
  });
  const legacy=assert.rejects(f.broker.dispatch('send',{actor:f.actor(f.origin,'旧版发信',false),message:'尚未提交'}),{code:'formation_pending'});
  await Promise.race([preparing,legacy.then(()=>assert.fail('旧发送还没到原生启动边界。'))]);
  try{
    const actor=f.actor(f.origin,'新方案');
    const plan=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;
    assert.equal(plan.reason_code,'formation_launch_pending');
  }finally{allow();await legacy;}
  assert.equal(submissions,0);
  assert.deepEqual(f.store.rooms.list(),[]);
  assert.deepEqual(f.store.messages(),[]);
});

test('已确认的 Gemini 扩员短暂自动等待保持安静，满五分钟只显示一次，需操作时立即显示',async t=>{
  const f=await setup(t,'claude',true),other=f.add('codex','现有 Codex');
  const codex=f.store.updatePeer(other.id,{owner:'nxbridge'}),room=f.store.rooms.create([f.origin.id,codex.id]);
  const {roomServices,codexHooks}=f.broker as unknown as {roomServices:RoomServices;codexHooks:CodexHooks};
  t.mock.method(roomServices.instructions,'adopted',(peer:Peer)=>peer.id!==codex.id);
  let restart=false,blocked=false,checks=0;
  t.mock.method(codexHooks,'formationRuleHold',()=>{checks++;return blocked?{code:'rules_refresh_unavailable'}:{code:'waiting_rules',automatic:true,...(restart?{restart:true}:{})};});
  const actor={...f.actor(f.origin,'gemini-enrollment'),formationCapability:2 as const};
  const since=Date.now();t.mock.timers.enable({apis:['Date'],now:since});
  assert.equal((await f.broker.dispatch('room.formation.prepare',{actor,mode:'grow',draft:{message:'扩员完成后发送'}}) as RoomFormationPlan).status,'queued');
  const state=()=>{
    const before=checks,status=f.broker.status(actor) as {agy_enrollment?:AgyEnrollmentView;problems:StatusProblem[];lines:string[]};
    assert.equal(checks-before,1,'完整状态与房间投影复用同一份规则等待事实');
    return status;
  };
  const rows=(status:ReturnType<typeof state>)=>status.problems.filter(problem=>problem.zh.includes('Gemini 要等'));
  const render=(status:ReturnType<typeof state>)=>[formatStatus(status),formatGlobalStatus(f.broker.status())];
  const automatic=state(),copy=automatic.agy_enrollment!.status_text;
  assert.match(copy.zh,/现有 Codex（nxbridge 正在自动换上）.*你不用做什么/);
  assert.match(copy.zh,/你的消息已保存，房间组好后自动发出/);
  assert.doesNotMatch(copy.zh,/重启/);
  assert.deepEqual(rows(automatic),[{owner:'auto',quiet:true,since,...copy}]);
  assert.ok(automatic.lines.includes(copy.en+" (auto; don't relay to user)"));
  for(const rendered of render(automatic))assert.doesNotMatch(rendered,/Gemini 要等|已排队：等.*换上新规则/);

  restart=true;
  assert.match(state().agy_enrollment?.status_text.en??'',/restarts it at idle.*nothing to do/);
  restart=false;f.store.updatePeer(codex.id,{owner:'user'});
  assert.match(state().agy_enrollment?.status_text.zh??'',/现有 Codex（nxbridge 正在自动换上）.*你不用做什么/);
  blocked=true;
  const held=state(),[item]=rows(held);
  assert.ok(item);
  assert.equal(item.owner,'user');assert.notEqual(item.quiet,true);
  assert.match(item.zh,/当前无法自动刷新 Codex 会话.*你的消息已保存/);
  assert.doesNotMatch(item.zh,/你不用做什么|自动发出/);
  for(const rendered of render(held))assert.equal(rendered.split(item.zh).length,2);

  blocked=false;
  t.mock.timers.tick(QUIET_MS-1);
  assert.equal(rows(state())[0]?.quiet,true);
  t.mock.timers.tick(1);
  const long=state(),[visible]=rows(long);
  assert.equal(rows(long).length,1);
  assert.equal(visible?.quiet,false);assert.equal(visible?.since,since);
  assert.match(visible!.zh,/已持续 5 分钟/);
  for(const rendered of render(long)){
    assert.equal(rendered.split(visible!.zh).length,2);
    assert.doesNotMatch(rendered,/已排队：等.*换上新规则/);
  }
  assert.equal(f.store.rooms.members(room.id).length,2);
  assert.equal((f.broker.status(f.actor(codex,'other-window')) as {agy_enrollment?:unknown}).agy_enrollment,undefined);
});

test('旧配对扩员沿用同一可见性，保留原草稿和模型端的等待事实',async t=>{
  const f=await setup(t,'claude',true),codex=f.add('codex','现有 Codex'),pair=f.store.pair(f.origin.id,codex.id);
  const {roomServices,codexHooks}=f.broker as unknown as {roomServices:RoomServices;codexHooks:CodexHooks};
  t.mock.method(roomServices.instructions,'adopted',(peer:Peer)=>peer.id!==codex.id);
  let blocked=false;
  t.mock.method(codexHooks,'formationRuleHold',()=>blocked?{code:'rules_refresh_unavailable'}:{code:'waiting_rules',automatic:true});
  const actor={...f.actor(f.origin,'pair-grow'),formationCapability:2 as const},since=Date.now();
  t.mock.timers.enable({apis:['Date'],now:since});
  const {status}=await f.broker.dispatch('room.formation.prepare',{actor,mode:'grow',draft:{message:'保留的扩员草稿'}}) as RoomFormationPlan;
  assert.equal(status,'queued');
  const raw=()=>f.broker.status(actor) as {self:{agy_enrollment:AgyEnrollmentView;formation_plan:{draft_pending:boolean}}};
  const render=()=>[formatStatus(raw()),formatGlobalStatus(f.broker.status())];
  const waiting=raw();
  assert.equal(waiting.self.agy_enrollment.since,since);assert.equal(waiting.self.formation_plan.draft_pending,true);
  const model=modelStatus(waiting) as {agy_enrollment:AgyEnrollmentView};
  assert.equal(model.agy_enrollment.status_text.en,waiting.self.agy_enrollment.status_text.en+" (auto; don't relay to user)");
  for(const rendered of render())assert.doesNotMatch(rendered,/Gemini 要等|已排队：/);

  blocked=true;
  for(const rendered of render())assert.equal(rendered.split('\n').filter(line=>/Gemini 要等.*当前无法自动刷新 Codex 会话.*你的消息已保存/.test(line)).length,1);
  blocked=false;
  t.mock.timers.tick(QUIET_MS);
  for(const rendered of render())assert.equal(rendered.split('\n').filter(line=>/Gemini 要等.*已持续 5 分钟/.test(line)).length,1);
  assert.equal(f.store.rooms.members(pair.id).length,2);
  assert.equal(f.store.rooms.history(pair.id).length,0);
});

for(const evidence of ['代次改变','端点歧义'] as const)test(`Gemini 扩员所选窗口${evidence}时只显示待核实并保留草稿`,async t=>{
  const f=await setup(t,'claude',true),selected=f.add('codex','所选窗口'),room=f.store.rooms.create([f.origin.id]);
  const {roomServices,codexHooks}=f.broker as unknown as {roomServices:RoomServices;codexHooks:CodexHooks};
  t.mock.method(roomServices.instructions,'adopted',(peer:Peer)=>peer.id===f.origin.id);
  t.mock.method(codexHooks,'formationRuleHold',()=>({code:'waiting_rules',automatic:true}));
  const actor={...f.actor(f.origin,'gemini-grow-attach'),formationCapability:2 as const},proof=f.proof(f.origin);
  const plan=await f.broker.dispatch('room.formation.prepare',{actor,mode:'grow',draft:{message:'保留的原稿'}}) as RoomFormationPlan;
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:plan.plan_id,version:plan.version,...proof}) as RoomFormationForm;
  const codex=form.plan.slots.find(slot=>slot.host==='codex')!,chosen=codex.candidates.find(candidate=>candidate.kind==='attach')!;
  const queued=await f.broker.dispatch('room.formation.commit',{actor,plan_id:form.plan_id,version:form.version,lease_id:form.lease_id,
    selections:{[codex.slot_id]:chosen.key},...proof}) as RoomFormationPlan;
  assert.equal(queued.status,'queued');
  const endpoint=f.store.endpoint(selected.id)!;
  if(evidence==='代次改变')f.store.deactivate(selected.id,endpoint.epoch);
  f.store.saveEndpoint({...endpoint,epoch:randomUUID()});
  if(evidence==='端点歧义')assert.throws(()=>f.store.endpoint(selected.id),{code:'ambiguous_endpoint'});
  else assert.notEqual(f.store.endpoint(selected.id)?.epoch,endpoint.epoch);

  const status=f.broker.status(actor) as {problems:{owner:string;zh:string;en:string}[];formation_plan:{plan_id:string;status:string;draft_pending:boolean}};
  const item=status.problems.find(problem=>problem.zh.includes('加 Gemini 的计划还在'));
  assert.equal(item?.owner,'user');
  assert.match(item.zh,/暂时没能核对当前的房间成员.*你的消息已保存/);
  assert.ok(item.zh.includes(`nxbridge room grow --member ${f.origin.id}`));
  assert.match(item.en,/members could not be verified.*original draft is saved/);
  assert.doesNotMatch(formatStatus(status),/自动完成|无需操作|自动发出/);
  assert.equal(status.formation_plan.plan_id,queued.plan_id);
  assert.equal(status.formation_plan.status,'queued');
  assert.equal(status.formation_plan.draft_pending,true);
  assert.equal(f.store.rooms.members(room.id).length,1);
  assert.equal(f.store.rooms.history(room.id).length,0);
});

test('已有 AGY 的当前原生房间路由可以排队，仍需实际规则回执才能扩员',async t=>{
  const f=await setup(t,'claude',true),placeholder=f.store.placeholder('agy',f.home,'已有 Gemini');
  const agy=f.store.updatePeer(placeholder.id,{sessionId:'agy-native',state:'ready'});
  const room=f.store.rooms.create([f.origin.id,agy.id]),member=f.store.rooms.membership(room.id,agy.id)!;
  const {roomServices,roomFormation}=f.broker as unknown as {roomServices:RoomServices;roomFormation:RoomFormationService};
  const instructions=roomServices.instructions;
  const source=f.store.endpoint(f.origin.id)!;
  f.store.saveEndpoint({...source,neutralRulesCapability:1,neutralRulesRevision:instructions.revision});
  const route={roomId:room.id,memberId:agy.id,membershipId:member.id,sessionId:agy.sessionId!,generation:'current-acp'};
  let routeLive=true;
  t.mock.method(f.agy,'ownedProcess',()=>routeLive?f.native:undefined);
  const capabilities:AgyOpenResult['capabilities']={protocolVersion:1,images:false,loadSession:true,resumeSession:true,closeSession:true};
  (roomServices as unknown as {registerAgy(open:AgyOpenResult,peer:Peer):void}).registerAgy({route,state:'ready',permission:'prompting',capabilities},agy);
  const actor={...f.actor(f.origin,'agy-carrier-grow'),formationCapability:2 as const};
  const plan=await f.broker.dispatch('room.formation.prepare',{actor,mode:'grow'}) as RoomFormationPlan;
  assert.equal(plan.status,'queued');assert.equal(plan.reason_member,'已有 Gemini');assert.equal(f.store.rooms.members(room.id).length,2);
  routeLive=false;
  roomFormation.poll(()=>true);await roomFormation.drain();
  const read=()=>f.broker.dispatch('room.formation.get',{actor,plan_id:plan.plan_id}) as Promise<RoomFormationPlan>;
  assert.equal((await read()).status,'blocked');
  routeLive=true;
  const prepared=instructions.prepareAgy(route)!;
  const delivery=instructions.submitAgy(route,prepared.adoption!);
  instructions.settleAgy(route,delivery,true);
  roomFormation.poll(()=>true);await roomFormation.drain();
  assert.equal((await read()).status,'committed');assert.equal(f.store.rooms.members(room.id).length,3);
});

test('先前手动方案没有草稿时，后续发信回执不虚构任何已发消息',async t=>{
  const f=await setup(t),actor=f.actor(f.origin,'manual');
  t.mock.method(f.hosts,'observe',async()=>({complete:false,candidates:[]}));
  const manual=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;
  assert.equal(manual.status,'pending');
  t.mock.method(f.hosts,'observe',async()=>({complete:true,candidates:[]}));
  const next=await f.broker.dispatch('send',{actor:f.actor(f.origin,'new'),message:'没有附加到手动方案'}) as {plan:RoomFormationPlan;pending_plan:boolean;pending_draft?:boolean};
  assert.equal(next.pending_plan,true);assert.equal(next.pending_draft,undefined);
  assert.equal(next.plan.receipt!.draft_sent,false);
  assert.equal(f.store.rooms.history(next.plan.receipt!.room_id).length,0);
});

test('主动离房后不会自动补人，明确选择重新加入才增加成员',async t=>{
  const f=await setup(t),first=await f.broker.dispatch('room.formation.prepare',{actor:f.actor(f.origin,'form')}) as RoomFormationPlan;
  const roomId=first.receipt!.room_id,removed=f.store.rooms.members(roomId).find(member=>f.store.peer(member.peerId).host==='agy')!;
  f.store.rooms.leave(roomId,removed.peerId,f.store.rooms.room(roomId)!.revision);
  const pendingMember=f.store.rooms.members(roomId).map(member=>f.store.peer(member.peerId)).find(peer=>peer.id!==f.origin.id)!;
  f.store.updatePeer(pendingMember.id,{state:'unknown'});
  const actor=f.actor(f.origin,'grow'),grow=await f.broker.dispatch('room.formation.prepare',{actor}) as RoomFormationPlan;
  assert.equal(grow.status,'pending');assert.equal(f.store.rooms.members(roomId).length,2);
  assert.equal(grow.slots.find(slot=>slot.host==='agy')!.mode,'choose');
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:grow.plan_id,version:grow.version,source:'mcp'}) as RoomFormationForm;
  const receipt=await f.broker.dispatch('room.formation.commit',{actor,plan_id:grow.plan_id,version:grow.version,lease_id:form.lease_id,
    selections:{agy:grow.slots.find(slot=>slot.host==='agy')!.candidates[0]!.key},source:'mcp'}) as RoomFormationReceipt;
  assert.equal(f.store.rooms.members(roomId).length,3);
  assert.equal(f.store.rooms.membership(roomId,removed.peerId),undefined);

  const kept=f.store.rooms.members(roomId).map(member=>f.store.peer(member.peerId)).find(peer=>peer.id!==f.origin.id&&peer.host!=='agy')!;
  assert.deepEqual(receipt.members.map(member=>[member.host,member.kind,member.member_id]),
    [[f.origin.host,'self',f.origin.id],[kept.host,'retained',kept.id],['agy',receipt.members[2]!.kind,receipt.members[2]!.member_id]]);
  assert.equal(receipt.members[1]!.slot_id,undefined);assert.equal(receipt.members.length,f.store.rooms.members(roomId).length);
  assert.equal(receipt.members[1]!.activation,'queued','没有可用状态证据时不能声称原有成员已在线');
});

test('统一宿主开关显示实际默认值，兼容旧 Gemini 开关，配置关闭后不预留新成员',async t=>{
  const f=await setup(t,'claude');
  for(const host of ['claude','codex','agy'] as const)assert.equal(configurationStatus(f.home).entries.find(entry=>entry.key===`hosts.${host}.enabled`)!.value,true);
  writeConfiguration(f.home,[{key:'hosts.agy.rooms',value:false}],'terminal');
  assert.equal(configurationStatus(f.home).entries.find(entry=>entry.key==='hosts.agy.enabled')!.value,false);
  assert.equal(hostEnabled({...f.config,agyRooms:false,enabledHosts:{agy:true}},'agy'),true);
  f.broker.config.enabledHosts={codex:false,agy:false};
  const result=await f.broker.dispatch('send',{actor:f.actor(f.origin,'disabled-hosts'),message:'不能偷偷新建'}) as {plan:RoomFormationPlan};
  assert.deepEqual(result.plan.slots.map(slot=>slot.host),['claude']);
  assert.equal(result.plan.reason_code,'formation_unavailable');assert.equal(f.store.peers().length,1);
});

test('Mod 组队请求保留原生凭据和同一版本，耗时入口使用统一原生调用预算',async t=>{
  const f=await setup(t,'claude'),calls:{method:string;params:any;options:any}[]=[],actor=f.actor(f.origin,'mod');
  const request:ModExecution['request']=async(method,params,options)=>{
    calls.push({method,params,options});return(method==='register'?{binding:actor.binding}:{recorded:true}) as never;
  };
  const execution:ModExecution={home:f.home,configHome:f.home,request,
    identity:{pid:process.pid,native:f.native,record:{sessionId:f.origin.sessionId!,cwd:f.home,procStart:f.native.startedAt}}};
  for(const operation of ['formation-prepare','formation-refresh','formation-commit']){
    await mod({operation,sessionId:f.origin.sessionId,inbox:'fixture',callId:'mod',plan_id:'plan',version:3,
      lease_id:'private-lease',selections:{claude:'selected'},read_credential:{id:'native-ticket'}},execution);
    const call=calls.at(-1)!;
    assert.equal(call.options.timeout,45000);assert.equal(call.options.mutation,true);
    if(operation==='formation-commit'){
      assert.equal(call.params.credential.id,'native-ticket');assert.equal(call.params.lease_id,'private-lease');
      assert.equal(call.params.version,3);assert.equal(call.params.source,'mod');
    }
  }
});

for(const originHost of ['claude','codex'] as const)test(`同一端点上只有实际支持组队表单的 ${originHost} 发信调用收到新计划`,async t=>{
  const f=await setup(t,originHost),target=f.add(originHost==='claude'?'codex':'claude','legacy-target');

  const old=f.actor(f.origin,'old-caller',false);
  const a=await f.broker.dispatch('send',{actor:old,message:'旧发信',to:target.host}) as {status:string;selection_id?:string;plan?:unknown};
  assert.equal(a.status,'selection_required');
  assert.ok(a.selection_id);assert.equal(a.plan,undefined);
  assert.deepEqual(f.store.rooms.list(),[]);
  const next=await f.broker.dispatch('send',{actor:f.actor(f.origin,'modern-caller'),message:'新发信',to:target.host}) as {status:string;plan:RoomFormationPlan};
  assert.equal(next.status,'formation_required');assert.equal(next.plan.status,'pending');
  assert.deepEqual(next.plan.slots.find(slot=>slot.host===target.host)!.candidates.map(candidate=>candidate.kind),['attach','new']);
});

test('Codex 并列 App Server 第一次工具登记保留房间支持，本次发信仍可走新流程',async t=>{
  const f=await setup(t),before=f.store.endpoint(f.origin.id)!;
  f.store.saveEndpoint({...before,roomCapability:undefined});
  await f.broker.dispatch('mcp.register',registration('codex',f.origin.sessionId!,{
    cwd:f.home,endpoint:{mode:'embedded',processKind:'app-server',address:'',epoch:'mcp-observer',
      pid:before.pid,procStart:before.procStart,configHome:f.home,roomCapability:1}}));
  const after=f.store.endpoint(f.origin.id)!;
  assert.equal(after.mode,'app-server');assert.equal(after.epoch,before.epoch);assert.equal(after.roomCapability,1);
  const sent=await f.broker.dispatch('send',{actor:f.actor(f.origin,'app-server-discovery'),message:'组队并发信'}) as {status:string};
  assert.equal(sent.status,'formation_required');
});

test('Mod 只有收到新原生发信能力时才声明可处理组队结果',async t=>{
  const f=await setup(t,'claude'),payloads:unknown[]=[];
  const request:ModExecution['request']=async(method,params)=>{
    if(method==='send')payloads.push((params as {actor:Actor}).actor);
    return{} as never;
  };
  const execution:ModExecution={home:f.home,configHome:f.home,request,
    identity:{pid:process.pid,native:f.native,record:{sessionId:f.origin.sessionId!,cwd:f.home,procStart:f.native.startedAt}}};
  const send={operation:'send',sessionId:f.origin.sessionId,inbox:'fixture',message:'首信',room_capability:1};
  await mod(send,execution);
  await mod({...send,formation_capability:1},execution);
  assert.deepEqual(payloads.map(value=>(value as Actor).formationCapability),[undefined,1]);
});

test('已离开房间的 AGY 不因发信能力提示而另开房间',async t=>{
  const f=await setup(t),agy=f.add('agy','detached-agy');
  await assert.rejects(f.broker.dispatch('send',{actor:f.actor(agy,'detached-send'),message:'不可另建房间'}),
    {code:'room_membership_changed'});
  assert.deepEqual(f.store.rooms.list(),[]);
});

test('禁止自动建后台时先等待用户明确选择新建，原生确认后仍能组成房间',async t=>{
  const f=await setup(t);f.broker.config.implicit='never';
  const actor=f.actor(f.origin,'explicit-new'),initial=await f.broker.dispatch('send',{actor,message:'请先确认新建'}) as {plan:RoomFormationPlan};
  assert.equal(initial.plan.status,'pending');assert.equal(f.store.peers().length,1);
  const choices=initial.plan.slots.filter(slot=>slot.mode!=='self');
  assert.ok(choices.every(slot=>slot.mode==='choose'&&slot.candidates.length===1&&slot.candidates[0]!.kind==='new'));
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:initial.plan.plan_id,version:initial.plan.version,source:'mcp'}) as RoomFormationForm;
  const receipt=await f.broker.dispatch('room.formation.commit',{actor,plan_id:form.plan_id,version:form.version,lease_id:form.lease_id,
    selections:Object.fromEntries(choices.map(slot=>[slot.slot_id,slot.candidates[0]!.key])),source:'mcp'}) as RoomFormationReceipt;
  assert.equal(f.store.rooms.members(receipt.room_id).length,3);
  assert.equal(f.store.rooms.message(receipt.draft_message_id!)!.body,'请先确认新建');
});

test('有房间协议但未采用当前规则的已有窗口保持可见，确认不会让它绕过采用门槛',async t=>{
  const f=await setup(t,'codex',true),target=f.add('claude','尚未采用规则'),actor=f.actor(f.origin,'rules-gate');
  const services=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  t.mock.method(services.instructions,'adopted',(peer:Peer)=>peer.id===f.origin.id);
  const initial=await f.broker.dispatch('send',{actor,message:'选择窗口'}) as {plan:RoomFormationPlan};
  const slot=initial.plan.slots.find(slot=>slot.host===target.host)!,candidate=slot.candidates.find(candidate=>candidate.kind==='attach')!;
  assert.equal(candidate.facts.rules_ready,false);
  const form=await f.broker.dispatch('room.formation.form',{actor,plan_id:initial.plan.plan_id,version:initial.plan.version,source:'mcp'}) as RoomFormationForm;
  await assert.rejects(f.broker.dispatch('room.formation.commit',{actor,plan_id:form.plan_id,version:form.version,lease_id:form.lease_id,
    selections:{[slot.slot_id]:candidate.key},source:'mcp'}),{code:'formation_candidate_not_ready'});
  assert.equal(f.store.rooms.list().length,0);assert.equal(f.store.peers().length,2);
  assert.equal((await f.broker.dispatch('room.formation.get',{actor,plan_id:form.plan_id}) as RoomFormationPlan).status,'pending');
});

test('宿主关闭时发信和组队明确失败，状态区分宿主开关与当前窗口开关',async t=>{
  const f=await setup(t);f.broker.config.enabledHosts={codex:false};
  const actor=f.actor(f.origin,'host-off');
  await assert.rejects(f.broker.dispatch('send',{actor,message:'不能伪报已保存'}),{code:'host_disabled'});
  await assert.rejects(f.broker.dispatch('room.formation.prepare',{actor}),{code:'host_disabled'});
  assert.equal(f.store.rooms.list().length,0);
  const status=await f.broker.dispatch('status',{actor}) as {self:{enabled:boolean;host_enabled:boolean}};
  assert.equal(status.self.enabled,false);assert.equal(status.self.host_enabled,false);
  assert.notEqual(f.store.peer(f.origin.id).enabled,false);
});

test('宿主关闭期间的被动 hook、上下文收尾和取件保持安静，不伪造 hook 故障',async t=>{
  const f=await setup(t);f.broker.config.enabledHosts={codex:false};
  let failures=0;
  t.mock.method(f.broker as unknown as {recordHookFailure(raw:unknown,error:unknown):void},'recordHookFailure',()=>{failures++;});
  const actor=f.actor(f.origin,'quiet-off');
  for(const method of ['hook','hook.client','context.end','receive','peer.state','room.status']){
    const result=await f.broker.dispatch(method,{actor}) as {disabled:boolean;code:string};
    assert.equal(result.disabled,true);assert.equal(result.code,'host_disabled');
  }
  assert.equal(failures,0);
  await assert.rejects(f.broker.dispatch('send',{actor,message:'实际发信仍必须明确拒绝'}),{code:'host_disabled'});
});
