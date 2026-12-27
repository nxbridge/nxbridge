import assert from 'node:assert/strict';
import {chmodSync,copyFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {currentTerminalNotices} from '../broker/health/group-health-notices.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {runAgyHook} from '../integration/hooks/agy-hook.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {detachedFormationLaunch,reserveFormationActivation} from '../broker/rooms/formation-activation.js';
import type {RoomFormationHosts} from '../broker/rooms/formation-hosts.js';
import {processIdentity} from '../process/process.js';
import type {AgyOpenInput} from '../hosts/agy/contracts.js';
import type {AgyStdio} from '../hosts/agy/stdio.js';
import type {AgyRoomRuntime,AgyRoomStatus} from '../broker/rooms/agy-runtime.js';
import {agyHistoryCandidate,verifyAgyHistoryMissing} from '../broker/rooms/agy-history.js';
import {providerPauseFor,type AgyTurnFailure} from '../broker/rooms/agy-provider-state.js';
import {recommendedProfile} from '../broker/profiles/frozen-profile.js';
import {formatStatus,formatGlobalStatus} from '../integration/mcp/presentation.js';
import {registration} from './support/registration.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {fixture,restartFixture,until} from './support/agy-field.js';
import {modelTraces} from './support/model-traces.js';

test('Gemini 重试同一启动冲突时沿用告警编号，恢复后只提交一次排队原文',async t=>{
  const f=fixture(t),records=new AgyRuntimeRecords(f.home),memberId=f.target.id,roomId=f.room.id;
  const scope={roomId,memberId,membershipId:f.store.rooms.membership(roomId,memberId)!.id};
  const peer=f.store.updatePeer(memberId,{sessionId:'saved-field-session'});
  const record={version:1 as const,scope,generation:'old',cwd:f.home,executable:process.execPath,phase:'closed' as const,sessionId:peer.sessionId!};
  records.set({...record,cwd:path.join(f.home,'other')});
  const message=f.send();
  const sender=f.store.updatePeer(f.sender.id,{state:'ready'});
  const now=Date.now;let elapsed=0;
  t.mock.method(Date,'now',()=>now()+elapsed);
  const poll=async()=>{f.runtime.poll();await until(()=>f.runtime.handoffReady());};
  await poll();
  assert.equal(f.status().code,'agy_open_conflict');
  const reads=t.mock.method(f.adapter,'ownedSession');
  const first=f.status().turnFailure!.at;
  const alert=()=>{
    f.broker['runtimeHealth'].refreshRoomNotices();
    return f.broker.deliveryHealth.peek(roomId,sender.id,false,n=>n.kind?.endsWith(':turn_failed')===true)[0];
  };
  elapsed+=31000;
  await poll();
  assert.equal(reads.mock.callCount(),0,'退避期不读取持有者记录');
  const notice=alert()!;
  assert.match(notice.message,/could not open the session/);
  assert.match(currentTerminalNotices(f.store,sender,roomId,f.store.rooms.membership(roomId,sender.id)!.id)
    .get(notice.id)!.body,/could not open the session.*Do not resend/);
  const claim=f.broker.deliveryHealth.prepare(roomId,sender.id,notice.id,notice.scope)!;
  f.broker.deliveryHealth.outcome(roomId,sender.id,claim.id,'submitted');
  const endpoint=f.store.endpoint(sender.id)!;
  f.store.deactivate(sender.id,endpoint.epoch);
  f.store.saveEndpoint({...endpoint,epoch:'reconnected'});
  elapsed+=601000;
  await poll();
  assert.ok(f.status().turnFailure!.at>first);
  elapsed+=31000;
  assert.equal(alert(),undefined,'同一原会话重连后不重复唤醒');
  assert.equal(f.store.rooms.deliveryFor(message.id,memberId)?.attempts,0);
  records.set(record);f.due();await poll();
  assert.equal(f.status().turnFailure,undefined);
  assert.equal(alert(),undefined);
  assert.deepEqual(f.messages().filter(row=>['session/new','session/resume','session/prompt'].includes(row.method)).map(row=>row.method),
    ['session/resume','session/prompt']);
  const key='agyRoomStatus:'+memberId;
  f.store.setSetting(key,{...f.store.setting(key) as object,turnFailure:{phase:'turn',turnId:'next-turn',at:Date.now(),code:'agy_disconnected',partial:false}});
  elapsed+=31000;
  assert.match(alert()!.message,/Turn next-turn failed/);
});

test('Gemini 打开期间登记了另一个端点，迟到的回执不能停用它或领取来信',async t=>{
  const f=fixture(t,'controlled'),message=f.send();
  f.runtime.poll();
  await until(()=>f.messages().some(row=>row.method==='session/new'));
  f.store.saveEndpoint({peerId:f.target.id,mode:'agy-acp',address:'agy:successor',runtimeId:'successor',
    epoch:'successor',pid:process.pid,procStart:'后继进程',active:true,seenAt:Date.now()});
  await f.wires[0]!.notify('_answer',{});
  await until(()=>f.runtime.handoffReady());
  assert.equal(f.store.endpoint(f.target.id)?.epoch,'successor');
  assert.equal(f.store.rooms.deliveryFor(message.id,f.target.id)?.state,'accepted');
  assert.equal(f.messages().some(row=>row.method==='session/prompt'),false);
});

test('房间真实故障提醒可唤醒空闲 AGY，原生表单和权限请求无法借此获得用户来源',async t=>{
  const f=fixture(t),first=await f.start();
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'contextObserved');
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  const batches=f.store.settingKeys('roomBatch');
  f.setMode('notice-permissions');
  f.store.updatePeer(f.sender.id,{state:'ready'});
  const endpoint=f.store.endpoint(f.sender.id)!;
  f.broker.health.read(endpoint.address,{id:f.sender.sessionId,status:{type:'idle'},turns:[{
    id:'failed-turn',status:'failed',error:{message:'隔离供应商故障'},items:[]}]});
  const originalNow=Date.now;
  const now=t.mock.method(Date,'now',()=>originalNow()+31000);
  await f.broker.pump();
  const kind='room:health:'+f.sender.id+':turn_failed';
  const failureNotice=()=>f.store.setting<{notices:{kind?:string;state:string}[]}>('turnHealthDelivery:'+f.room.id+':'+f.target.id)?.notices.find(row=>row.kind===kind);
  try{await until(()=>failureNotice()?.state==='submitted');}finally{now.mock.restore();}
  const prompts=f.messages().filter(row=>row.method==='session/prompt');
  assert.equal(prompts.length,2);
  assert.match(JSON.stringify(prompts[1]?.params.prompt),/failed-turn/);
  assert.equal(f.store.settingKeys('agyOrigin').length,0);
  assert.equal(f.store.userQuestions().length,0);
  assert.equal(f.store.rooms.pendingGroupActivity(f.target.id).length,0);
  assert.deepEqual(f.store.settingKeys('roomBatch'),batches);
  const rejected=f.messages().filter(row=>!row.method);
  assert.deepEqual(Object.fromEntries(rejected.map(row=>[row.id,row.result])),
    {'notice-permission':{outcome:{outcome:'cancelled'}},'notice-form':{action:'cancel'}});
});

test('AGY 结构化错误不静默就绪，暂停期间新消息保持 accepted，实际模型改变才放行',async t=>{
  const f=fixture(t,'model404'),first=await f.start();
  assert.equal(f.status().turnFailure?.code,'agy_model_not_found');assert.equal(f.status().state,'held');
  assert.equal(f.status().providerPause?.resumeAt,undefined);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'unknown');
  const second=f.send();for(let i=0;i<3;i++)await f.broker.pump();
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.equal(f.store.rooms.deliveryFor(second.id,f.target.id)?.state,'accepted');
  f.setMode('ok');
  const result=await f.broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'}) as {status:string};
  assert.equal(result.status,'applied');await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved'&&f.status().state==='ready');
  assert.equal(f.store.peer(f.target.id).model,'gemini-b');assert.equal(f.status().turnFailure,undefined);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'unknown');
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
});

test('AGY 普通 404 保留慢速退避，503 保留分级次数，拒答只影响该条消息',async t=>{
  const f=fixture(t,'generic404'),first=await f.start();
  assert.equal(f.status().turnFailure?.code,'agy_provider_error');assert.equal(f.status().turnFailure?.httpStatus,404);
  assert.equal(f.status().providerPause?.attempts,1);assert.ok(f.status().providerPause?.resumeAt);
  const second=f.send();await f.broker.pump();assert.equal(f.store.rooms.deliveryFor(second.id,f.target.id)?.state,'accepted');
  f.due();await f.broker.pump();await until(()=>f.status().providerPause?.attempts===2);
  assert.ok(f.status().providerPause!.resumeAt!>Date.now());
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
  f.setMode('refusal');f.due();
  const third=f.send();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(third.id,f.target.id)?.state==='refused');
  assert.equal(f.status().turnFailure?.code,'agy_refusal');assert.equal(f.status().providerPause,undefined);
  f.setMode('ok');const fourth=f.send();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(fourth.id,f.target.id)?.state==='contextObserved');
});

for(const mode of ['no-output','proof-no-output','proof-error','partial-error','proof-partial-error','proof-recovered','tool-only'] as const)
test(`AGY 原生正文证明与轮次执行健康独立（${mode}）`,async t=>{
  const f=fixture(t,mode),enqueue=t.mock.method(f.broker.deliveryHealth,'enqueue'),message=await f.start(),delivery=f.store.rooms.deliveryFor(message.id,f.target.id)!;
  const healthy=mode==='proof-recovered'||mode==='tool-only';
  assert.equal(delivery.state,mode.startsWith('proof-')||mode.includes('partial')||healthy?'contextObserved':'unknown');
  assert.equal(delivery.attempts,1);
  if(mode.startsWith('proof-'))assert.equal(f.instructions.adopted(f.store.peer(f.target.id)),true,'规则正文的正向回执独立于执行健康');
  if(healthy||mode==='no-output'||mode==='proof-no-output'){
    assert.equal(f.status().turnFailure,undefined);assert.equal(f.status().state,'ready');
    if(mode==='no-output'||mode==='proof-no-output')assert.equal(f.status().providerPause,undefined);
    assert.equal(enqueue.mock.calls.filter(call=>call.arguments[2].id.startsWith('agy:'+message.id+':')).length,0);
  }
  else{
    assert.ok(f.status().turnFailure);
    assert.equal(f.status().providerPause?.observedAt,f.status().turnFailure?.at);
    const notices=enqueue.mock.calls.map(call=>call.arguments[2]).filter(notice=>notice.id.startsWith('agy:'+message.id+':'));
    assert.equal(notices.length,1,'执行失败向发信人留下单份持久通知');
    assert.match(notices[0]!.message,/turn failed/);
    if(mode.includes('partial'))assert.match(notices[0]!.message,/stopped partway; work so far kept/);
    assert.equal(f.status().providerPause?.resumeAt,f.status().turnFailure!.at+60000);
    assert.equal(f.status().providerReviewPending,true,'原件已确认到达或已有部分工作，可核对原会话');
    assert.equal(f.status().turnFailure?.partial,mode.includes('partial'));
    const next=f.send();await f.broker.pump();assert.equal(f.store.rooms.deliveryFor(next.id,f.target.id)?.state,'accepted');
  }
});

test('AGY 暂停到期后的拒答替换旧失败时一并清除旧暂停，后续消息仍可正常投递',async t=>{
  const f=fixture(t,'generic404'),first=await f.start();
  assert.equal(f.status().providerPause?.observedAt,f.status().turnFailure?.at);
  f.due();f.setMode('refusal');const second=f.send();await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='refused');
  assert.equal(f.status().turnFailure?.code,'agy_refusal');assert.equal(f.status().providerPause,undefined);
  f.setMode('ok');const third=f.send();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(third.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'unknown');assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('AGY 恢复预算和暂停等待策略持久有界，不对旧原文自动重放',()=>{
  const failure:AgyTurnFailure={code:'agy_provider_error',httpStatus:503,partial:false,phase:'turn',at:1000};
  let pause=providerPauseFor(failure,'same')!;
  for(const [attempt,delayMs] of [[1,60000],[2,300000],[3,900000],[4,900000],[5,900000]] as const){
    if(attempt>1)pause=providerPauseFor(failure,'same',pause)!;
    assert.equal(pause.attempts,attempt);assert.equal(pause.resumeAt,1000+delayMs);
  }
  assert.equal(providerPauseFor({...failure,code:'agy_spend_cap'},'same')?.resumeAt,undefined);
  assert.equal(providerPauseFor({...failure,code:'agy_spend_cap',phase:'open'},'same')?.resumeAt,901000);
  assert.equal(providerPauseFor({...failure,code:'agy_login_required',authNeedsLogin:true},'same',pause)?.resumeAt,61000);
  assert.equal(providerPauseFor({...failure,code:'agy_login_required'},'same')?.resumeAt,31000);
  assert.equal(providerPauseFor({...failure,code:'agy_login_required',partial:true},'same')?.resumeAt,31000);
  assert.equal(providerPauseFor({...failure,code:'agy_turn_no_output'},'same'),undefined);
  assert.equal(providerPauseFor({...failure,partial:true},'same')?.resumeAt,61000);
  assert.equal(providerPauseFor({...failure,partial:true,httpStatus:undefined},'same')?.resumeAt,61000);
  for(const httpStatus of [400,404,415,501,505,511])
    assert.equal(providerPauseFor({...failure,partial:true,httpStatus},'same')?.resumeAt,undefined);
  for(const code of ['agy_quota','agy_permission_denied','agy_spend_cap','agy_model_not_found'])
    assert.equal(providerPauseFor({...failure,code,partial:true},'same')?.resumeAt,undefined);
  assert.equal(providerPauseFor({...failure,code:'agy_refusal'},'same'),undefined);
});

for(const layout of ['direct','spawning','exec'] as const)test(`AGY 包装器钩子只接受预先固定的宿主（${layout}）`,{skip:layout==='exec'&&process.platform==='win32'},async t=>{
  const f=fixture(t,'busy'),native=path.join(f.home,process.platform==='win32'?'agy.exe':'agy'),wrapper=path.join(f.home,'wrapper.mjs');
  copyFileSync(process.execPath,native);chmodSync(native,0o755);
  f.config.agyBinary=native;
  if(layout==='spawning'){
    writeFileSync(wrapper,'import {spawn} from "node:child_process";const c=spawn('+JSON.stringify(native)+','+
      JSON.stringify([f.script,f.log,f.control])+'.concat(process.argv.slice(2)),{stdio:"inherit"});c.once("exit",code=>process.exit(code??1));','utf8');
    f.config.agyCommand=[process.execPath,wrapper];
  }else if(layout==='exec'){
    const shell=path.join(f.home,'wrapper.sh'),quote=(text:string)=>"'"+text.replaceAll("'","'\\''")+"'";
    writeFileSync(shell,'#!/bin/sh\nexec '+[native,f.script,f.log,f.control].map(quote).join(' ')+' "$@"\n','utf8');chmodSync(shell,0o755);
    f.config.agyCommand=[shell];
  }else f.config.agyCommand=[native,f.script,f.log,f.control];
  const stub=path.join(f.home,'hook-entry.mjs');
  writeFileSync(stub,'console.log(process.pid);process.stdin.resume();','utf8');
  (f.runtime as unknown as {ports:{hookConfig:()=>unknown}}).ports.hookConfig=()=>({entry:stub,home:f.home,node:process.execPath});
  const first=f.send();await f.broker.pump();await until(()=>f.messages().some(row=>row.method==='session/prompt'));
  const opened=(f.runtime as unknown as {live:Map<string,{opened:{route:import('../hosts/agy/contracts.js').AgyRoute};hookBundle:{tokenFile:string;dir:string}}>} ).live.get(f.room.id)!;
  const token=(JSON.parse(readFileSync(opened.hookBundle.tokenFile,'utf8')) as {token:string}).token;
  const pending=f.send(),wire=f.wires[0]!;
  const input=(pid:number)=>({token,event:'PreInvocation',conversation_id:opened.opened.route.sessionId,invocation_num:1,initial_num_steps:1,hook_pid:pid,started_at:Date.now()});

  for(const kind of ['nested','tool']){
    const child=await wire.request('_hook',{kind}).response as {pid:number};assert.ok(child.pid);
    await assert.rejects(f.broker.dispatch('agy.hook.event',input(child.pid)),{code:'agy_mcp_unverified'});
    assert.equal(f.store.rooms.deliveryFor(pending.id,f.target.id)?.state,'accepted');
    if(kind==='nested'&&process.platform!=='win32')assert.ok(f.store.events(0).some(event=>event.type==='agy.hook.provenance_rejected'&&
      (event.data as {reason?:string}).reason==='host_gen_mismatch'));
  }
  const child=await wire.request('_hook',{kind:'direct'}).response as {pid:number};
  const opaque=layout==='spawning'&&process.platform==='win32';
  if(opaque){
    await assert.rejects(f.broker.dispatch('agy.hook.event',input(child.pid)),{code:'agy_mcp_unverified'});
    assert.equal(f.adapter.ownedProcess(opened.opened.route)?.pinnedAcpHost,undefined);
    const result=await runAgyHook(JSON.stringify({hookEventName:'PreInvocation',conversationId:opened.opened.route.sessionId,invocationNum:1}),
      {token,home:f.home,pid:child.pid,startedAt:Date.now(),call:async(_method,params)=>f.broker.dispatch('agy.hook.event',params) as Promise<{inject_text?:string}>});
    assert.equal(result,'{}','不透明包装器的官方钩子客户端不中断原生轮次');
  }else{
    const delivered=await f.broker.dispatch('agy.hook.event',input(child.pid)) as {inject_text?:string};
    assert.match(delivered.inject_text??'',/任务/);
    if(process.platform!=='win32')assert.ok(f.adapter.ownedProcess(opened.opened.route)?.pinnedAcpHost);
  }
  f.setMode('ok');await wire.request('_finish',{}).response;await until(()=>f.store.rooms.deliveryFor(first.id,f.target.id)?.state==='contextObserved');
  if(opaque){await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(pending.id,f.target.id)?.state==='contextObserved');}
});

test('AGY 配置更换在繁忙时延后，空闲后以同一 SID 重连，新启动器不偷换会话',async t=>{
  const f=fixture(t,'busy'),first=f.send();await f.broker.pump();await until(()=>f.wires.length===1&&f.messages().some(row=>row.method==='session/prompt'));
  const oldPid=f.messages().find(row=>row.method==='session/prompt')!.pid,sid=f.store.peer(f.target.id).sessionId;
  f.config.agyCommand=[process.execPath,f.script,f.log,f.control,'--new-launch'];f.runtime.launchInputsChanged();
  const second=f.send();await f.broker.pump();assert.equal(f.wires.length,1);
  f.setMode('ok');await f.wires[0]!.request('_finish',{}).response;
  await until(()=>f.store.rooms.deliveryFor(first.id,f.target.id)?.state==='contextObserved');
  await until(()=>f.runtime.handoffReady());await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,sid);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.ok(f.messages().some(row=>row.method==='session/resume'&&row.pid!==oldPid));
});

test('AGY 用户 on 可解除恢复预算门禁，同一会话重连且不重放未知原信',async t=>{
  const f=fixture(t,'invalid-stop'),first=await f.start();
  const membership=f.store.rooms.membership(f.room.id,f.target.id)!,scope={roomId:f.room.id,memberId:f.target.id,membershipId:membership.id};
  const secondUnknown=f.send();f.due();await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(secondUnknown.id,f.target.id)?.state==='unknown');
  const records=new AgyRuntimeRecords(f.home),before=records.get(scope)!;
  assert.equal(before.recoveryUsed,true);
  f.runtime.resumeDelivery(f.target.id);assert.equal(f.status().rearmPending,true);
  f.setMode('ok');const second=f.send();await f.broker.pump();
  await until(()=>!f.status().rearmPending&&f.runtime.handoffReady());await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,before.sessionId);
  assert.equal(records.get(scope)?.recoveryUsed,undefined);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'unknown');
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('AGY 繁忙时的用户 on 持久保存，协调器重启后只恢复原会话',async t=>{
  const f=fixture(t,'busy',true),first=f.send();await f.broker.pump();await until(()=>f.messages().some(row=>row.method==='session/prompt'));
  const sid=f.store.peer(f.target.id).sessionId;f.runtime.resumeDelivery(f.target.id);
  await f.broker.pump();assert.equal(f.status().rearmPending,true);assert.equal(f.wires.length,1);
  await f.broker.stop();f.setMode('ok');
  const adapter=new AgyAdapter(f.home),original=adapter.openOwned.bind(adapter);
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>original({...input,env:{...process.env,HOME:f.home,USERPROFILE:f.home}}));
  const broker=new Broker(f.store,f.config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.home);
  broker.installRoomSupport(f.rules);f.brokers.push(broker);
  const runtime=(broker as unknown as {roomServices:{agy:AgyRoomRuntime}}).roomServices.agy;
  assert.equal(runtime.status(f.room.id)?.rearmPending,true);
  const second=f.send();await broker.pump();await until(()=>!runtime.status(f.room.id)?.rearmPending&&runtime.handoffReady());
  await broker.pump();await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,sid);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

interface OpeningState {phase:string;member:string;sid:string;retried:boolean;sends:number;unknown:boolean}

for(const [name,trace] of modelTraces<OpeningState>('opening'))test('Gemini 创建轨迹回放 '+name,async t=>{
  const f=fixture(t,'controlled'),{store,room,target}=f;
  let {runtime,adapter,broker}=f;

  t.mock.method((runtime as unknown as {ports:{wake():void}}).ports,'wake',()=>{});
  const member=store.rooms.membership(room.id,target.id)!,scope={roomId:room.id,memberId:target.id,membershipId:member.id};
  const records=new AgyRuntimeRecords(f.home),record=()=>records.get(scope),wire=()=>f.wires.at(-1)!;
  reserveFormationActivation(store,{planId:'隔离启动',roomId:room.id,member,peer:target,kind:'new',origin:f.selector().actor});
  const restart=async()=>{
    ({runtime,adapter,broker}=await restartFixture(t,f));
    t.mock.method((runtime as unknown as {ports:{wake():void}}).ports,'wake',()=>{});
  };
  const calls=(method:string)=>f.messages().filter(row=>row.method===method);
  const idle=()=>until(()=>runtime.handoffReady());
  const replace=()=>records.set({...record()!,generation:'replacement'});
  const open=adapter.openOwned.bind(adapter);
  let staleAt:string|undefined,register:(()=>void)|undefined;
  t.mock.method(adapter,'openOwned',async(input:AgyOpenInput)=>{
    let checks=0;
    const result=await open({...input,authorizeEmptyRetry:generation=>{
      input.authorizeEmptyRetry!(generation);

      checks++;
      if(checks===1&&staleAt==='probing')queueMicrotask(replace);
      if(checks===2&&staleAt==='dead')replace();
    }});
    await new Promise<void>(resolve=>{register=resolve;});
    return result;
  });
  let submitted:ReturnType<typeof f.send>|undefined,creates=0,resumes=0,registered=false;
  let finish:undefined|(()=>Promise<void>);
  const retry=(incident_id:string)=>f.broker.dispatch('partner.recover',{...f.selector(),action:'retry',incident_id,reason:'核对无编号的创建故障'});
  try{
    for(const [index,{event,state}] of trace.entries()){
      const from=trace[index-1]?.state,next=trace[index+1]?.event,why=name+' #'+index+' '+event;
      if(event==='create'||event==='resume'||event==='retry'&&state.phase==='opening'){
        if(event!=='create')f.due();
        if(event==='resume')resumes++;else creates++;
        runtime.poll();
        try{
          await until(()=>calls('session/new').length===creates&&calls('session/resume').length===resumes);
        }catch(error){
          const context={step:why,phase:state.phase,expected:{creates,resumes},wires:f.wires.length,closed:wire()?.closed};
          try{
            const frames=f.messages(),count=(method:string)=>frames.filter(row=>row.method===method).length;
            const status=runtime.status(room.id);
            t.diagnostic(JSON.stringify({...context,actual:{initialize:count('initialize'),creates:count('session/new'),resumes:count('session/resume')},
              recordPhase:record()?.phase,state:status?.state,code:status?.code,failure:status?.turnFailure?.code,handoffReady:runtime.handoffReady()}));
          }catch{t.diagnostic(JSON.stringify(context));}
          throw error;
        }

        if(trace.some(step=>step.event==='live'||step.event==='retire'&&step.state.sid!=='?')&&index===1){
          finish=wire().close.bind(wire());
          t.mock.method(wire(),'close',async()=>{wire().disconnect();throw Error('隔离进程等待退出');});
        }
      }else if(event==='prepare'){
        f.setMode('wait-init');f.due();runtime.poll();
        await until(()=>calls('initialize').length===2);
        assert.equal(record()!.phase,'retrying',why);
        assert.equal(f.status().preparingGeneration,record()!.generation,why);
        assert.notEqual(f.status().openingGeneration,record()!.generation,why);
      }else if(event==='unsaved'){
        const files=(adapter as unknown as {records:AgyRuntimeRecords}).records,save=files.set.bind(files);
        t.mock.method(files,'set',(value:Parameters<typeof save>[0])=>{
          if(value.sessionId)throw Error('隔离回执落盘故障');
          save(value);
        });
        await wire().notify('_answer',{});await idle();
        assert.equal(store.setting<AgyRoomStatus>('agyRoomStatus:'+target.id)?.receivedSid,true,why);

        for(const key of store.settingKeys('agyOpeningReceipt'))store.deleteSetting(key);
        await restart();
      }else if(event==='reply'||event==='reject'){
        const disconnect=event==='reply'&&next==='lost';
        await wire().notify('_answer',{reject:event==='reject',disconnect});
        if(event==='reply'&&!disconnect&&state.member==='active'&&state.phase!=='stale')await until(()=>!!register);
        else await idle();
        if(event==='reject')assert.equal(f.status().code,'agy_rpc_-32602',why);
        if(!registered)assert.equal(store.peer(target.id).sessionId,null,why);
      }else if(event==='register'){
        if(register){register();register=undefined;await idle();registered=state.phase==='registered';}
        assert.equal(store.peer(target.id).sessionId,state.phase==='registered'?'saved-field-session':null,why);
        if(state.phase==='registered')assert.equal(f.status().state,'ready',why);
        if(state.phase==='stale')assert.equal(record()?.generation,'replacement',why);
      }else if(event==='send'){
        submitted??=f.send();runtime.poll();
        if(state.phase==='sending')await until(()=>calls('session/prompt').length===1);
        else await idle();
      }else if(event==='lost'){
        if(from?.phase==='preparing'){

          const saved=record()!,key='agyRoomStatus:'+target.id,atCrash=store.setting<AgyRoomStatus>(key)!;
          wire().disconnect();await idle();await restart();
          records.set(saved);store.setSetting(key,atCrash);f.setMode('controlled');
        }else{wire().disconnect();await idle();}
        if(registered)await until(()=>runtime.status(room.id)?.state==='offline');
        if(state.member==='active'&&from?.phase!=='preparing'){
          assert.ok(runtime.status(room.id)!.nextAt!>Date.now(),why);
          runtime.poll();await idle();
        }
      }else if(event==='probe'){
        assert.ok(wire().closed,why);
      }else if(event==='live'||event==='dead'){
        if(event==='dead'&&finish){await finish();finish=undefined;}
        assert.equal(await adapter.previousProcessState(scope),event==='live'?'alive':'dead',why);
      }else if(event==='stale'){
        staleAt=from!.phase;
        if(!['probing','dead'].includes(staleAt))replace();
      }else if(event==='detach'){
        if(from?.phase==='opening')store.rooms.leave(room.id,target.id);
        else store.rooms.archive(room.id);
      }else if(event==='disable')store.updatePeer(target.id,{enabled:false});
      else if(event==='retire'){
        const hosts=(broker as unknown as {formationHosts:RoomFormationHosts}).formationHosts;
        const inventory=await hosts.observe({peer:f.sender,room,attachable:[],previous:[{peer:target,membership:member}],
          policy:{host:'agy',installed:true,enabled:true,canAttach:true,canCreate:true}});
        assert.equal(!!detachedFormationLaunch(store,target.id),state.phase!=='retired',why);
        if(state.sid==='?')assert.equal(inventory.reasonCode,'formation_launch_pending',why);
      }else if(event==='retry'){
        if(state.sid){
          await assert.rejects(adapter.openOwned({scope,intent:'create',cwd:f.home,executable:process.execPath,env:{HOME:f.home}}),
            {code:'agy_session_unverified'});
        }else{
          if(from?.phase!=='rejected'&&state.member==='active')f.due();
          runtime.poll();await idle();
          if(state.phase==='stale')assert.equal(record()?.generation,'replacement',why);
          if(state.phase==='dead'&&state.retried){
            assert.equal(runtime.status(room.id)?.retryIncidentId,record()?.generation,why);
            assert.match(runtime.status(room.id)!.status_text!.en,/recover_partner/);
          }
        }
      }else if(event==='obsolete')await assert.rejects(retry('outdated'),{code:'incident_changed'});
      else if(event==='rearm'){
        const id=record()!.generation;
        if(next==='create')await retry(id);
        else runtime.resumeDelivery(target.id);
        assert.equal(f.status().rearmPending,true,why);
        runtime.poll();await idle();
        assert.equal(record()?.phase,'closed',why);
        await assert.rejects(retry(id),{code:'incident_changed'});
      }else assert.equal(event,'init',why);
      assert.equal(calls('session/new').length,creates,why);
      assert.equal(calls('session/resume').length,resumes,why);
      assert.equal(calls('session/prompt').length,state.sends,why);
      assert.equal(record()?.sessionId,state.sid==='A'?'saved-field-session':undefined,why);
      assert.equal(!!record()?.emptyRetryUsed,state.retried,why);
      if(submitted){
        const copy=store.rooms.deliveryFor(submitted.id,target.id)!;
        assert.equal(copy.attempts,state.sends,why);
        assert.equal(copy.state==='unknown',state.unknown,why);
      }
      for(const row of calls('session/resume'))assert.equal(row.params.sessionId,'saved-field-session',why);
    }
    if(submitted&&trace.at(-1)?.state.unknown){
      const original=store.rooms.deliveryFor(submitted.id,target.id)!;
      f.setMode('ok');const fresh=f.send();runtime.poll();
      await until(()=>store.rooms.deliveryFor(fresh.id,target.id)?.state==='contextObserved');
      assert.equal(calls('session/prompt').length,2);
      assert.deepEqual(store.rooms.deliveryFor(submitted.id,target.id),original);
    }
  }finally{register?.();await finish?.();}
});

test('AGY 数据库已登记补建代次但提交前写盘失败，重启后仍可提交这一次补建',async t=>{
  const f=fixture(t,'auth-after-new',true),first=f.send();
  const member=f.store.rooms.membership(f.room.id,f.target.id)!,scope={roomId:f.room.id,memberId:f.target.id,membershipId:member.id};
  const records=(f.adapter as unknown as {records:AgyRuntimeRecords}).records,save=records.set.bind(records);
  await f.broker.pump();await until(()=>f.status()?.code==='agy_login_required'&&f.runtime.handoffReady());
  const initial=records.get(scope)!;
  t.mock.method(records,'set',(record:Parameters<typeof save>[0])=>{
    if(record.phase==='opening')throw Error('隔离写入补建提交阶段故障');
    save(record);
  });
  f.due();await f.broker.pump();await until(()=>f.runtime.handoffReady());
  const pending=records.get(scope)!;
  assert.notEqual(pending.generation,initial.generation);
  assert.equal(pending.phase,'retrying');assert.equal(f.status().openingGeneration,pending.generation);
  assert.equal(f.status().preparingGeneration,undefined);assert.equal(pending.emptyRetryUsed,undefined);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  const {broker,runtime}=await restartFixture(t,f);
  f.due();await broker.pump();await until(()=>records.get(scope)?.emptyRetryUsed===true&&runtime.handoffReady());
  f.setMode('authenticated');
  f.due();await broker.pump();await until(()=>!!runtime.status(f.room.id)?.retryIncidentId);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,2);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,0);
});

test('AGY 提交创建后断流的认证诊断不能伪造原生拒绝，核验退出后只补建一次',async t=>{
  const f=fixture(t,'auth-after-new'),first=f.send();await f.broker.pump();
  await until(()=>f.status()?.turnFailure?.code==='agy_login_required');
  const membership=f.store.rooms.membership(f.room.id,f.target.id)!,scope={roomId:f.room.id,memberId:f.target.id,membershipId:membership.id};
  const record=new AgyRuntimeRecords(f.home).get(scope)!;
  assert.notEqual(record.phase,'closed');assert.equal(record.sessionId,undefined);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'accepted');
  assert.equal(await f.adapter.previousProcessState(scope),'dead');
  await f.broker.pump();assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  f.setMode('ok');f.config.agyCommand=[...f.config.agyCommand!,'--changed'];f.runtime.launchInputsChanged();
  await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(first.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,2);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.notEqual(new AgyRuntimeRecords(f.home).get(scope)?.generation,record.generation);
});

for(const restart of [false,true])test('AGY 创建 SID 连续写盘失败后'+(restart?'重启后只凭私有回执接回原会话':'恢复存储后只接回原会话'),async t=>{
  const f=fixture(t,'ok',true),first=f.send();
  const records=(f.adapter as unknown as {records:AgyRuntimeRecords}).records,save=records.set.bind(records);
  const failure=t.mock.method(records,'set',(record:Parameters<AgyRuntimeRecords['set']>[0])=>{
    if(record.sessionId)throw Error('隔离磁盘故障');
    save(record);
  });
  await f.broker.pump();await until(()=>f.status()?.code==='agy_sid_unsaved'&&f.runtime.handoffReady());
  assert.ok(f.status().receivedSid);assert.equal(f.store.peer(f.target.id).sessionId,null);
  const keys=f.store.settingKeys('agyOpeningReceipt');
  assert.equal(keys.length,1);assert.match(f.store.rawSetting(keys[0]!)!,/saved-field-session/);
  const preview=await f.broker.dispatch('partner.recover',{...f.selector(),action:'preview'});
  assert.doesNotMatch(JSON.stringify([preview,f.status(),f.store.events(),f.store.setting('agyRoomStatus:'+f.target.id)]),/saved-field-session/);
  failure.mock.restore();
  const {broker,runtime}=restart?await restartFixture(t,f):f;
  f.due();await broker.pump();await until(()=>runtime.handoffReady());
  const copy=f.store.rooms.deliveryFor(first.id,f.target.id)!;
  assert.equal(copy.state,'contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,'saved-field-session');
  assert.equal(runtime.status(f.room.id)?.receivedSid,undefined);
  assert.equal(f.store.setting(keys[0]!),undefined);
  assert.deepEqual(f.messages().filter(row=>row.method==='session/resume').map(row=>row.params.sessionId),['saved-field-session']);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
});

test('AGY 首建断流后跨协调器重启也只补建一次，过期恢复事件不能触碰替代代次',async t=>{
  const f=fixture(t,'auth-after-new',true),first=f.send();
  const member=f.store.rooms.membership(f.room.id,f.target.id)!,scope={roomId:f.room.id,memberId:f.target.id,membershipId:member.id};
  const records=new AgyRuntimeRecords(f.home);
  await f.broker.pump();await until(()=>f.status()?.code==='agy_login_required'&&f.runtime.handoffReady());
  f.due();let next=await restartFixture(t,f);
  await next.broker.pump();await until(()=>records.get(scope)?.emptyRetryUsed===true&&next.runtime.handoffReady());
  const exhausted=records.get(scope)!;
  next=await restartFixture(t,f);
  const attempts=next.runtime.status(f.room.id)!.providerPause!.attempts;
  f.due();await next.broker.pump();await until(()=>next.runtime.handoffReady());
  const pending=next.runtime.status(f.room.id)!;
  assert.equal(pending.providerPause?.kind,'auth_required','只有 initialize 成功，没有认证证明');
  assert.equal(pending.providerPause?.attempts,attempts+1);
  assert.equal(pending.retryIncidentId,undefined);
  next.runtime.resumeDelivery(f.target.id);
  assert.equal(next.runtime.status(f.room.id)!.providerPause?.kind,'auth_required');
  assert.throws(()=>next.runtime.retryHeld(f.room.id,exhausted.generation,f.sender.id,'复核原创建故障'),{code:'incident_changed'});
  assert.equal(records.get(scope)?.emptyRetryUsed,true);
  assert.equal(f.messages().some(row=>row.method==='session/prompt'),false);
  f.setMode('authenticated');
  f.due();await next.broker.pump();await until(()=>!!next.runtime.status(f.room.id)?.retryIncidentId);
  assert.equal(next.runtime.status(f.room.id)?.retryIncidentId,exhausted.generation);
  records.set({...exhausted,generation:'replacement'});
  await assert.rejects(next.broker.dispatch('partner.recover',{...f.selector(),action:'retry',incident_id:exhausted.generation,
    reason:'复核原创建故障'}),{code:'incident_changed'});
  await next.broker.pump();await until(()=>next.runtime.handoffReady());
  assert.equal(records.get(scope)?.generation,'replacement');
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,2);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,0);
});

test('Gemini 有会话时重新启用仍保留入口缺失，只有核验成功才接回原会话',async t=>{
  const f=fixture(t,'ok',true);
  await f.start();
  const id=f.target.id,sid=f.store.peer(id).sessionId,command=f.config.agyCommand;
  f.config.agyCommand=[path.join(f.home,'missing.exe')];
  const {runtime,broker}=await restartFixture(t,f),status=()=>runtime.status(f.room.id)!;
  await broker.pump();await until(()=>status().code==='agy_unavailable'&&runtime.handoffReady());
  const prior=status().turnFailure;
  runtime.resumeDelivery(id);
  assert.deepEqual(status().turnFailure,prior);
  assert.equal(status().rearmPending,undefined);
  f.store.updatePeer(id,{enabled:false});runtime.poll();
  assert.equal(status().state,'disabled');
  f.store.updatePeer(id,{enabled:true});runtime.resumeDelivery(id);
  assert.equal(status().code,'agy_unavailable');
  assert.deepEqual(status().turnFailure,prior);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  f.config.agyCommand=command;runtime.launchInputsChanged();
  await broker.pump();await until(()=>status().state==='ready'&&runtime.handoffReady());
  assert.equal(status().turnFailure,undefined);
  assert.deepEqual(f.messages().filter(row=>row.method==='session/resume').map(row=>row.params.sessionId),[sid]);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
});

for(const source of ['旧资格','启动隔离','补建已用完'])test('Gemini 空闲且没有会话时仍复核旧进程，确认退出前不放行，退出后不新建：'+source,async t=>{
  const f=fixture(t),{store,room,runtime,target}=f,memberId=target.id,roomId=room.id;
  t.mock.method(f.broker,'pump',async()=>{});
  const former=store.rooms.membership(roomId,memberId)!;
  if(source==='旧资格'){store.rooms.leave(roomId,memberId);store.rooms.join(roomId,memberId);}
  const membershipId=store.rooms.membership(roomId,memberId)!.id,scope={roomId,memberId,membershipId:former.id};
  const records=new AgyRuntimeRecords(f.home),generation='original',live=await processIdentity(process.pid);
  const setHolder=(identity:{pid:number;startedAt:string})=>records.set({version:1,ownerMode:'acp',scope,generation,
    cwd:f.home,executable:process.execPath,...(source==='旧资格'?{phase:'held',process:identity}:
      {phase:'closed',startFence:{generation:'child',process:identity},emptyRetryUsed:source==='补建已用完'?true:undefined})});
  setHolder({pid:live.pid,startedAt:live.startedAt});
  store.setSetting('agyRoomStatus:'+memberId,{memberId,membershipId,...(source==='旧资格'?
    {state:'held',code:'agy_previous_unresolved'}:{state:'disabled',code:'member_disabled',openingGeneration:generation})});
  const poll=async()=>{runtime.poll();await until(()=>runtime.handoffReady());};
  assert.equal(f.status().code,'agy_previous_unresolved');
  await poll();
  assert.equal(f.status().code,'agy_previous_unresolved');
  assert.equal(f.status().retryIncidentId,undefined);
  assert.equal(f.status().nextAt,undefined);
  setHolder({pid:2_000_000_000,startedAt:'1'});
  await poll();
  assert.equal(f.status().code,'agy_previous_unresolved','退避期内不反复探活');
  f.due();await poll();
  assert.equal(records.get(scope)?.startFence,undefined);
  if(source==='补建已用完')assert.equal(f.status().retryIncidentId,generation);
  else{assert.equal(f.status().state,'offline');assert.equal(f.status().code,undefined);}
  assert.equal(f.wires.length,0);
});

test('AGY 无编号补建前拒绝已有投递历史和无法核实的进程身份',async t=>{
  const f=fixture(t,'auth-after-new'),first=f.send();
  const member=f.store.rooms.membership(f.room.id,f.target.id)!,scope={roomId:f.room.id,memberId:f.target.id,membershipId:member.id};
  const records=new AgyRuntimeRecords(f.home);
  await f.broker.pump();await until(()=>f.status()?.code==='agy_login_required'&&f.runtime.handoffReady());
  const original=records.get(scope)!;
  records.set({...original,process:{pid:0,startedAt:'unknown'}});
  f.setMode('ok');f.due();await f.broker.pump();await until(()=>f.runtime.handoffReady());
  assert.equal(f.status().code,'agy_previous_unresolved');
  records.set(original);
  const copy=f.store.rooms.deliveryFor(first.id,f.target.id)!;
  assert.ok(f.store.rooms.claim(copy,'old-delivery'));
  f.store.rooms.transition(copy,'contextObserved');
  f.send();f.due();await f.broker.pump();await until(()=>f.runtime.handoffReady());
  assert.equal(f.status().code,'agy_previous_unresolved');
  assert.deepEqual(records.get(scope),original);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
});

test('AGY 原生明确认证拒绝慢速放行，外部登录完成后接续未提交原文',async t=>{
  const f=fixture(t,'auth-open'),first=f.send();await f.broker.pump();await until(()=>f.status()?.providerPause?.kind==='auth_required');
  assert.equal(f.status().turnFailure?.phase,'open');assert.equal(f.status().providerPause?.attempts,1);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'accepted');
  f.due();await f.broker.pump();await until(()=>f.status().providerPause?.attempts===2);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,0);
  f.setMode('ok');f.due();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(first.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.status().providerPause,undefined);
});

for(const mode of ['auth-open','login-open'] as const)test('AGY 重启后的认证失败无需新来信也持续核验原会话：'+mode,async t=>{
  const f=fixture(t,'ok',true),first=await f.start(),sid=f.store.peer(f.target.id).sessionId;
  f.setMode(mode);let next=await restartFixture(t,f);
  await next.broker.pump();await until(()=>next.runtime.status(f.room.id)?.providerPause?.attempts===1);
  const status=()=>next.runtime.status(f.room.id)!;
  assert.equal(status().state,'held');assert.equal(status().turnFailure?.phase,'open');
  assert.equal(status().turnFailure?.authNeedsLogin,mode==='login-open'?true:undefined);
  assert.match(status().status_text?.zh??'',/认证暂时不可用/);
  const started=status().providerPause!.authSince!;assert.ok(started);
  const attempts=f.messages().filter(row=>row.method==='session/resume').length;
  for(let i=0;i<3;i++)await next.broker.pump();
  assert.equal(f.messages().filter(row=>row.method==='session/resume').length,attempts,'退避期间不重复启动');
  next=await restartFixture(t,f);
  await next.broker.pump();assert.equal(status().providerPause?.attempts,1,'退避跨协调器重启保留');
  for(let attempt=2;attempt<=4;attempt++){
    f.due();await next.broker.pump();await until(()=>status().providerPause?.attempts===attempt);
    assert.equal(status().state,'held');assert.ok(status().nextAt!>Date.now());
    assert.equal(status().providerPause?.authSince,started);assert.doesNotMatch(status().status_text!.zh,/--login/);
  }
  if(mode==='auth-open'){
    f.store.updatePeer(f.target.id,{enabled:false});f.due();await next.broker.pump();
    assert.equal(status().state,'disabled');
    const disabledAttempts=f.messages().filter(row=>row.method==='session/resume').length;
    await next.broker.pump();assert.equal(f.messages().filter(row=>row.method==='session/resume').length,disabledAttempts);
    f.store.updatePeer(f.target.id,{enabled:true});
  }
  f.setMode('ok');f.due();await next.broker.pump();await until(()=>status().state==='ready'&&next.runtime.handoffReady());
  assert.equal(status().providerPause,undefined);assert.equal(status().turnFailure,undefined);
  assert.equal(f.store.peer(f.target.id).sessionId,sid);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1,'恢复连接不发送探测提示或重放原文');
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
  const second=f.send();await next.broker.pump();await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
});

test('AGY 模型设置回执丢失只影响观察状态，不清空会话的空闲证据或阻止新消息',async t=>{
  const f=fixture(t),first=await f.start(),wire=f.wires[0]!,request=wire.request.bind(wire);
  t.mock.method(wire,'request',(...args:Parameters<AgyStdio['request']>)=>{
    if(args[0]==='session/set_config_option')args[2]=25;
    return request(...args);
  });
  f.setMode('profile-lost');await f.broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'});
  assert.equal(f.status().state,'ready');assert.equal(f.broker.profiles.view(f.store.peer(f.target.id)).delivery_held,false);
  f.setMode('ok');const second=f.send();await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(f.messages().filter(row=>row.method==='session/close').length,0);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('Gemini 上轮要求登录，空闲到期只重连原会话，成功后不等下条消息就撤下登录提示',async t=>{
  const f=fixture(t,'login-turn'),first=await f.start();
  const original=f.store.rooms.deliveryFor(first.id,f.target.id)!;
  assert.equal(original.state,'unknown');
  assert.equal(f.status().turnFailure?.authNeedsLogin,true);
  f.setMode('login-open');
  f.due();await f.broker.pump();
  await until(()=>f.status().providerPause?.attempts===2&&f.runtime.handoffReady());
  assert.equal(f.status().state,'held');
  assert.equal(f.status().turnFailure?.phase,'turn');
  f.setMode('ok');f.due();
  await f.broker.pump();
  await until(()=>f.status().state==='ready'&&f.runtime.handoffReady());
  assert.equal(f.status().turnFailure,undefined);
  assert.equal(f.status().providerPause,undefined);
  assert.equal(f.status().status_text,undefined);
  assert.deepEqual(f.messages().filter(row=>row.method==='session/resume').map(row=>row.params.sessionId),
    ['saved-field-session','saved-field-session']);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.deepEqual(f.store.rooms.deliveryFor(first.id,f.target.id),original);
});

test('Gemini 工具过期只接受明确重连，接回原 SID 后只送新消息',async t=>{
  const f=fixture(t,'stale-tool'),first=await f.start();
  const original=f.store.rooms.deliveryFor(first.id,f.target.id)!;
  assert.equal(original.state,'unknown');
  await until(()=>!!f.status().heldTools);
  await f.broker.pump();
  const observed=Date.now;
  const clock=t.mock.method(Date,'now',()=>observed()+600000);
  try{
    assert.equal(f.status().heldTools?.stale,true);
    assert.match(f.status().status_text!.zh,/中断.+nxbridge on agy/);
    f.setMode('ok');
    const second=f.send();
    await f.broker.pump();
    assert.equal(f.store.rooms.deliveryFor(second.id,f.target.id)?.state,'accepted');
    assert.equal(f.wires.length,1);
    f.runtime.resumeDelivery(f.target.id);
    await f.broker.pump();
    await until(()=>!f.status().rearmPending&&f.runtime.handoffReady());
    await f.broker.pump();
    await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
    assert.deepEqual(f.store.rooms.deliveryFor(first.id,f.target.id),original);
    assert.deepEqual(f.messages().filter(row=>row.method==='session/resume').map(row=>row.params.sessionId),['saved-field-session']);
    assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,2);
  }finally{clock.mock.restore();}
});

test('AGY 轮次认证错误不会因计时到期冒充就绪，后续新任务恢复且不重放原副本',async t=>{
  const f=fixture(t,'auth-turn'),first=await f.start(),unknown=f.store.rooms.deliveryFor(first.id,f.target.id)!;
  assert.equal(unknown.state,'unknown');f.setMode('ok');f.due();await f.broker.pump();
  assert.equal(f.status().state,'held');assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  const second=f.send();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.status().state,'ready');assert.equal(f.status().providerPause,undefined);
  assert.deepEqual(f.store.rooms.deliveryFor(first.id,f.target.id),unknown);
});

for(const mode of ['no-output','proof-no-output'] as const)test('AGY 空结束回执只记录诊断，不永久停放后续消息：'+mode,async t=>{
  const f=fixture(t,mode),first=await f.start(),copy=f.store.rooms.deliveryFor(first.id,f.target.id)!;
  assert.equal(f.status().state,'ready');assert.equal(f.status().providerPause,undefined);
  assert.equal(f.store.events().filter(event=>event.type==='agy.turn.no_output').length,1);
  if(mode==='no-output'){
    const status=f.status(),at=Date.now();
    f.store.setSetting('agyRoomStatus:'+f.target.id,{...status,state:'held',code:'agy_turn_no_output',
      turnFailure:{code:'agy_turn_no_output',partial:false,phase:'turn',at}});
    f.broker.providerPauses.ledger.setMember(f.target.id,{kind:'unconfirmed',attempts:1,observedAt:at,configFingerprint:'legacy'});
    await f.broker.pump();assert.equal(f.status().state,'ready');assert.equal(f.status().providerPause,undefined);
  }
  f.setMode('ok');const second=f.send();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
  assert.deepEqual(f.store.rooms.deliveryFor(first.id,f.target.id),copy);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,2);
});

test('AGY 连续临时错误保留有上限的退避，只接续新的原文，不为探测主动发起轮次',async t=>{
  const f=fixture(t,'provider503'),previous:ReturnType<typeof f.send>[]=[];
  for(let attempt=1;attempt<=5;attempt++){
    const message=f.send();previous.push(message);if(attempt>1)f.due();
    await f.broker.pump();await until(()=>f.status().providerPause?.attempts===attempt);
    assert.ok(f.status().nextAt!>Date.now());assert.equal(f.store.rooms.deliveryFor(message.id,f.target.id)?.attempts,1);
  }
  const copies=previous.map(message=>f.store.rooms.deliveryFor(message.id,f.target.id));
  f.setMode('ok');f.due();await f.broker.pump();
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,5);
  const next=f.send();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(next.id,f.target.id)?.state==='contextObserved');
  assert.deepEqual(previous.map(message=>f.store.rooms.deliveryFor(message.id,f.target.id)),copies);
});

test('AGY 实际模型、强度和来源进入成员事实，明确模型选择不冒充宿主默认',async t=>{
  const f=fixture(t,'model-update');await f.start();
  const status=await f.broker.dispatch('status',{actor:{host:'codex',memberId:f.sender.id,sessionId:f.sender.sessionId,callId:'model-status'},model_view:true}) as {
    members:{member_id:string;model:string|null;effort?:string;model_source?:string}[];lines:string[];
  };
  const member=status.members.find(candidate=>candidate.member_id===f.target.id)!;
  assert.equal(member.model,'gemini-b');assert.equal(member.effort,'high');assert.equal(member.model_source,'host');
  assert.ok(status.lines.some(line=>line.includes('model=gemini-b')&&line.includes('effort=high')));
  f.setMode('ok');await f.broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-a'});
  f.setMode('model404');const next=f.send();await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(next.id,f.target.id)?.state==='unknown');
  assert.equal(f.status().turnFailure?.profileSource,'explicit');
});

test('AGY 繁忙模型的实际来源不借用排队或被拒的新选择，原选择持续受保护',async t=>{
  const f=fixture(t,'busy');

  f.store.setSetting('partnerProfile:'+f.target.id,{requested:{model:'gemini-a',effort:'high'},sources:{model:'recommended',effort:'recommended'},
    source:'defaults',status:'pending',at:1});
  const first=f.send();await f.broker.pump();await until(()=>f.messages().some(row=>row.method==='session/prompt'));
  assert.equal(f.broker.profiles.effectiveModelSource(f.store.peer(f.target.id)),'recommended');
  const selected=await f.broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'}) as {status:string};
  assert.equal(selected.status,'pending');assert.equal(f.store.peer(f.target.id).model,'gemini-a');
  assert.equal(f.broker.profiles.effectiveModelSource(f.store.peer(f.target.id)),'recommended');
  assert.equal(f.broker.profiles.modelSelectionProtected(f.store.peer(f.target.id)),true);
  f.setMode('profile-reject');await f.wires[0]!.request('_finish',{error:'model404'}).response;
  await until(()=>f.status().turnFailure?.code==='agy_model_not_found');
  assert.equal(f.status().turnFailure?.model,'gemini-a');assert.equal(f.status().turnFailure?.profileSource,'recommended');
  await f.broker.pump();await until(()=>f.broker.profiles.intent(f.store.peer(f.target.id))?.status==='failed');
  const current=f.store.peer(f.target.id),intent=f.broker.profiles.intent(current)!;
  assert.equal(current.model,'gemini-a');assert.equal(intent.requested.model,'gemini-b');assert.equal(intent.sources?.model,'explicit');
  assert.equal(f.broker.profiles.modelSelectionProtected(current),true);
  assert.equal(f.status().modelSelectionProtected,true);assert.equal(f.status().profileSource,'recommended');
  assert.match(f.status().status_text!.en,/ask the user which model/);assert.doesNotMatch(f.status().status_text!.en,/you may switch it/);
  const status=await f.broker.dispatch('status',{actor:{host:'codex',memberId:f.sender.id,sessionId:f.sender.sessionId!,callId:'observed-source'},model_view:true}) as {
    members:{member_id:string;model_source?:string}[];
  };
  assert.equal(status.members.find(member=>member.member_id===f.target.id)?.model_source,'recommended');
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.equal(f.messages().filter(row=>row.method==='session/set_config_option'&&row.params.value===recommendedProfile('agy').model).length,0);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

for(const mode of ['partial-auth','partial-spend'] as const)test(`AGY 中途服务拒绝保留已做部分，认证重查不重放原文（${mode}）`,async t=>{
  const f=fixture(t,mode),first=await f.start();
  assert.equal(f.status().turnFailure?.partial,true);
  if(mode==='partial-auth')assert.ok(f.status().providerPause!.resumeAt!>Date.now());
  else assert.equal(f.status().providerPause?.resumeAt,undefined);
  const local=await f.broker.dispatch('status',{actor:{host:'codex',memberId:f.sender.id,sessionId:f.sender.sessionId!,callId:'partial-terminal'}});
  const global=await f.broker.dispatch('status',{});
  for(const text of [formatStatus(local),formatGlobalStatus(global)]){
    assert.doesNotMatch(text,/会自动继续/);
    if(mode==='partial-auth')assert.doesNotMatch(text,/agy acp --login|on agy|认证暂时不可用/);
    else{assert.match(text,/已做的部分保留/);assert.match(text,/on agy/);}
  }
  assert.match(f.status().status_text!.en,/work so far kept/i);assert.doesNotMatch(f.status().status_text!.en,/auto-continues after/);
  const next=f.send();await f.broker.pump();assert.equal(f.store.rooms.deliveryFor(next.id,f.target.id)?.state,'accepted');
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  if(mode==='partial-auth'){
    const copy=f.store.rooms.deliveryFor(first.id,f.target.id);f.setMode('ok');f.due();await f.broker.pump();
    await until(()=>f.store.rooms.deliveryFor(next.id,f.target.id)?.state==='contextObserved');
    assert.deepEqual(f.store.rooms.deliveryFor(first.id,f.target.id),copy);assert.equal(f.status().providerPause,undefined);
    assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,2);
  }
});

for(const retry of ['恢复启动设置','用户明确重连'])test(`AGY 换启动程序后找不到原会话会暂停，绝不转成新建（${retry}）`,async t=>{
  const f=fixture(t),id=f.target.id,command=f.config.agyCommand!;
  for(const name of ['brain','conversations'])mkdirSync(path.join(f.home,'.gemini','antigravity-cli',name),{recursive:true});
  const first=await f.start(),copy=f.store.rooms.deliveryFor(first.id,id),sid=f.store.peer(id).sessionId!;
  f.setMode('missing-session');
  f.config.agyCommand=[...command,'--other-account'];f.runtime.launchInputsChanged();
  const pending=f.send();await until(()=>f.runtime.handoffReady());await f.broker.pump();
  await until(()=>f.status().turnFailure?.code==='agy_session_not_found_after_reconfig'&&f.runtime.handoffReady());
  const peer=f.store.peer(id),key=agyHistoryCandidate(f.store,peer),pause=f.status().providerPause;
  assert.ok(key);
  assert.equal(await verifyAgyHistoryMissing(f.store,f.home,peer,key),true);
  assert.ok(pause);
  assert.equal(pause.kind,'unconfirmed');
  assert.equal(pause.resumeAt,undefined);
  const text=f.status().status_text!;
  assert.match(text.zh,/历史文件.*放回原处.*账号.*启动命令/);
  assert.ok(text.zh.includes('nxbridge on agy --member '+id));
  assert.match(text.en,/original account.*only on the user's request/);
  assert.doesNotMatch(JSON.stringify(f.status()),/other-account|resumeRejection|transcriptRoot/);

  const prior=f.messages();
  writeFileSync(path.join(f.home,'.gemini','antigravity-cli','conversations',sid+'.db'),'');
  assert.equal(await verifyAgyHistoryMissing(f.store,f.home,peer,key),false);
  f.setMode('ok');
  await f.broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'});
  await f.broker.pump();await until(()=>f.runtime.handoffReady());
  assert.deepEqual(f.status().providerPause,pause);
  assert.deepEqual(f.status().status_text,text);
  assert.equal(f.status().profilePending,true);
  assert.deepEqual(f.messages(),prior);
  assert.equal(f.store.rooms.deliveryFor(pending.id,id)?.state,'accepted');
  assert.equal(f.store.rooms.deliveryFor(pending.id,id)?.attempts,0);

  if(retry==='恢复启动设置'){
    f.config.agyCommand=command;f.runtime.launchInputsChanged();
  }else{
    f.runtime.resumeDelivery(id);await f.broker.pump();
    await until(()=>!f.status().rearmPending&&f.runtime.handoffReady());
  }
  await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(pending.id,id)?.state==='contextObserved');
  assert.equal(f.status().providerPause,undefined);
  assert.equal(f.store.peer(id).model,'gemini-b');
  assert.equal(f.store.peer(id).sessionId,sid);
  assert.deepEqual(f.store.rooms.deliveryFor(first.id,id),copy);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,2);
  assert.deepEqual(f.messages().filter(row=>row.method==='session/resume').map(row=>row.params.sessionId),[sid,sid]);
});

test('AGY 以新的后台参数重连时沿用 SID，环境变更能解除原配置的认证暂停',async t=>{
  const f=fixture(t);await f.start();
  const sid=f.store.peer(f.target.id).sessionId;
  f.setMode('auth-open');
  f.config.agyArgs=['--log-file','配置更新后的文件'];f.runtime.launchInputsChanged();
  const next=f.send();await until(()=>f.runtime.handoffReady());await f.broker.pump();
  await until(()=>f.status().providerPause?.kind==='auth_required');
  f.setMode('ok');f.config.agyEnv={AGY_FIXTURE:'已更新的环境'};f.runtime.launchInputsChanged();
  await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(next.id,f.target.id)?.state==='contextObserved');
  const launch=await f.wires.at(-1)!.request('_launchOptions',{}).response as {args:string[];fixture:string};
  assert.deepEqual(launch.args.slice(-2),f.config.agyArgs);
  assert.equal(launch.fixture,f.config.agyEnv.AGY_FIXTURE);
  assert.doesNotMatch(JSON.stringify(f.status()),/配置更新后的文件|已更新的环境/);
  assert.equal(f.store.peer(f.target.id).sessionId,sid);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(f.status().providerPause,undefined);
});

test('三个成员的房间同步显示 Claude 与 Codex 的原生失败健康事实',async t=>{
  const f=fixture(t),claude=f.store.register(registration('claude','claude-source',{cwd:f.home}));
  f.store.rooms.join(f.room.id,claude.id);
  const nativeAt=Date.now()-100;
  f.broker.foregroundHealth.observe(claude,'start','claude-failed',undefined,true,undefined,undefined,nativeAt);
  f.broker.foregroundHealth.observe(claude,'failed','claude-failed',undefined,true,undefined,undefined,nativeAt+1);
  f.store.updatePeer(f.sender.id,{state:'busy'});
  const codex=f.broker.adapters.codex as unknown as FakeAdapter;
  t.mock.method(codex,'connect',async()=>({request:async(method:string)=>method==='thread/turns/list'?
    {data:[{id:'codex-failed',status:'failed',error:{message:'provider rejected request'},items:[]}],nextCursor:null}:
    {thread:{id:f.sender.sessionId,cwd:f.home,status:{type:'idle'}}}}));
  const health=(f.broker as unknown as {runtimeHealth:import('../broker/health/coordinator.js').BrokerHealthCoordinator}).runtimeHealth;
  await health.checkTurnHealth();
  const status=await f.broker.dispatch('status',{actor:{host:'claude',memberId:claude.id,sessionId:claude.sessionId,callId:'failed-health'},model_view:true}) as {
    members:{member_id:string;health?:{state:string}}[];lines:string[];problems:{member_id?:string;en:string}[];
  };
  assert.equal(status.members.find(peer=>peer.member_id===claude.id)?.health?.state,'failed');
  assert.equal(status.members.find(peer=>peer.member_id===f.sender.id)?.health?.state,'failed');
  for(const id of [claude.id,f.sender.id]){
    const problem=status.problems.find(problem=>problem.member_id===id&&problem.en.includes('last turn failed'));
    assert.ok(problem);
    assert.ok(status.lines.some(line=>line.endsWith(problem.en)));
  }
});

test('AGY 暂停跨协调器重启保留，离线修改模型先恢复控制连接再投递',async t=>{
  const f=fixture(t,'model404',true),first=await f.start(),pending=f.send(),sid=f.store.peer(f.target.id).sessionId;
  const paused=f.status().providerPause!;await f.broker.stop();
  const adapter=new AgyAdapter(f.home),original=adapter.openOwned.bind(adapter);
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>original({...input,env:{...process.env,HOME:f.home,USERPROFILE:f.home}}));
  const broker=new Broker(f.store,f.config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.home);
  broker.installRoomSupport(f.rules);f.brokers.push(broker);
  const runtime=(broker as unknown as {roomServices:{agy:AgyRoomRuntime}}).roomServices.agy;
  await broker.pump();assert.deepEqual(runtime.status(f.room.id)?.providerPause,paused);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  f.setMode('ok');await broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'});
  await broker.pump();await until(()=>f.store.rooms.deliveryFor(pending.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,sid);assert.equal(f.store.peer(f.target.id).model,'gemini-b');
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'unknown');assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('AGY 真实房间和全局终端状态沿公开事实显示推荐模型与实际成员 ID',async t=>{
  const f=fixture(t,'model404');await f.start();
  const local=await f.broker.dispatch('status',{actor:{host:'codex',memberId:f.sender.id,sessionId:f.sender.sessionId!,callId:'terminal-status'}});
  const global=await f.broker.dispatch('status',{});
  assert.equal(f.status().recommendedModel,recommendedProfile('agy').model);assert.equal(f.status().memberId,f.target.id);
  for(const text of [formatStatus(local),formatGlobalStatus(global)]){
    assert.ok(text.includes('--member '+f.target.id+' --model '+recommendedProfile('agy').model),text);
    assert.doesNotMatch(text,/--model <模型名>/);
  }
});

test('AGY 离线设置控制失败保留原暂停和退避，恢复控制不触发模型请求',async t=>{
  const f=fixture(t,'model404',true);await f.start();const paused=f.status().providerPause!,failure=f.status().turnFailure;await f.broker.stop();
  const adapter=new AgyAdapter(f.home),original=adapter.openOwned.bind(adapter);
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>original({...input,env:{...process.env,HOME:f.home,USERPROFILE:f.home}}));
  const broker=new Broker(f.store,f.config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.home);
  broker.installRoomSupport(f.rules);f.brokers.push(broker);
  const runtime=(broker as unknown as {roomServices:{agy:AgyRoomRuntime}}).roomServices.agy;
  f.setMode('auth-open');await broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'});await broker.pump();
  await until(()=>runtime.status(f.room.id)?.code==='agy_login_required');
  const status=runtime.status(f.room.id)!;assert.deepEqual(status.providerPause,paused);assert.ok(status.nextAt!>Date.now());
  assert.deepEqual(status.turnFailure,failure);assert.equal(status.providerPause?.observedAt,status.turnFailure?.at);
  const resumes=f.messages().filter(row=>row.method==='session/resume').length;
  for(let i=0;i<3;i++)await broker.pump();assert.equal(f.messages().filter(row=>row.method==='session/resume').length,resumes);
  f.setMode('ok');f.store.setSetting('agyRoomStatus:'+f.target.id,{...status,nextAt:0});await broker.pump();
  await until(()=>broker.profiles.view(f.store.peer(f.target.id)).status==='applied');
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1,'设置控制不能用新原信试探模型');
  const pending=f.send();await broker.pump();await until(()=>f.store.rooms.deliveryFor(pending.id,f.target.id)?.state==='contextObserved');
});

test('AGY 离线用户 on 不清除存活或未知进程的恢复额度，也不跨会话继承',async t=>{
  const f=fixture(t),identity=await processIdentity(process.pid),membership=f.store.rooms.membership(f.room.id,f.target.id)!;
  f.store.updatePeer(f.target.id,{sessionId:'saved-offline'});
  const scope={roomId:f.room.id,memberId:f.target.id,membershipId:membership.id},records=new AgyRuntimeRecords(f.home);
  for(const processRecord of [{pid:identity.pid,startedAt:identity.startedAt},{pid:0,startedAt:'unverified'}]){
    const record={version:1 as const,scope,generation:'offline-record',cwd:f.home,executable:process.execPath,phase:'held' as const,
      process:processRecord,sessionId:'saved-offline',recoveryUsed:true as const};
    records.set(record);assert.equal(await f.adapter.rearmOwned(scope,()=>{},'saved-offline'),false);
    assert.deepEqual(records.get(scope),record);
  }
  f.runtime.resumeDelivery(f.target.id);assert.equal(f.status().rearmPending,true);
  f.store.updatePeer(f.target.id,{sessionId:'replacement'});assert.equal(f.status().rearmPending,undefined);
  await f.broker.pump();await until(()=>!f.status().rearmRequest);assert.equal(f.messages().length,0);
});

test('AGY 全局新成员默认值热重载不解除旧成员暂停，原生生效的成员选择才放行',async t=>{
  const f=fixture(t,'model404'),first=await f.start(),pause=f.status().providerPause!;
  f.setMode('ok');
  writeFileSync(path.join(f.home,'config.json'),JSON.stringify({...f.config,
    partnerProfiles:{agy:{source:'recommended',model:'gemini-b',effort:'low'}}}),'utf8');
  await f.broker.dispatch('reload',{});const pending=f.send();
  for(let i=0;i<3;i++)await f.broker.pump();
  assert.equal(f.store.peer(f.target.id).model,'gemini-a');assert.equal(f.store.peer(f.target.id).effort,'high');
  assert.deepEqual(f.status().providerPause,pause);assert.equal(f.status().profilePending,undefined);
  assert.equal(f.store.rooms.deliveryFor(pending.id,f.target.id)?.state,'accepted');
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.equal(f.messages().filter(row=>row.method==='session/set_config_option').length,0);
  await f.broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'});await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(pending.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).model,'gemini-b');assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('AGY 已实际回信后遇临时故障，核对提示随新消息交付，不重复先前回复',async t=>{
  const f=fixture(t,'busy'),first=f.send();await f.broker.pump();await until(()=>f.messages().some(row=>row.method==='session/prompt'));
  const reply=await f.broker.dispatch('room.send',{actor:{host:'agy',memberId:f.target.id,sessionId:f.store.peer(f.target.id).sessionId!,callId:'actual-reply'},
    message:'已有部分结果',in_reply_to:first.id,to:f.sender.id}) as {message_id:string};
  assert.ok(f.store.rooms.message(reply.message_id));
  f.setMode('reply-error');await f.wires[0]!.request('_finish',{}).response;
  await until(()=>f.status().turnFailure?.code==='agy_provider_error');
  assert.equal(f.status().turnFailure?.partial,true);assert.equal(f.status().providerPause?.resumeAt,f.status().turnFailure!.at+60000);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'contextObserved');
  const next=f.send();await f.broker.pump();assert.equal(f.store.rooms.deliveryFor(next.id,f.target.id)?.state,'accepted');
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  f.setMode('ok');f.due();await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(next.id,f.target.id)?.state==='contextObserved'&&f.runtime.handoffReady());
  const prompts=f.messages().filter(row=>row.method==='session/prompt');
  assert.equal(prompts.length,2);
  const body=JSON.stringify(prompts[1]!.params.prompt);
  assert.match(body,/sent replies first/);assert.match(body,/任务 2/);assert.doesNotMatch(body,/任务 1|已有部分结果/);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
  assert.equal(f.status().providerReviewPending,undefined);
  assert.equal(f.status().providerPause,undefined);
});

test('AGY 首次登记前的用户 on 和旧空 SID 请求不阻断已落盘会话的重启接回',async t=>{
  let released:(()=>void)|undefined,ready=false;
  t.after(()=>released?.());
  const f=fixture(t,'ok',true),open=f.adapter.openOwned.bind(f.adapter);
  const blocked=new Promise<void>(resolve=>released=resolve);
  t.mock.method(f.adapter,'openOwned',async(input:AgyOpenInput)=>{
    await open(input);ready=true;await blocked;throw new Error('隔离模拟：原生 SID 落盘后登记前退出');
  });
  const first=f.send();await f.broker.pump();await until(()=>ready);
  const member=f.store.rooms.membership(f.room.id,f.target.id)!,scope={roomId:f.room.id,memberId:f.target.id,membershipId:member.id};
  const records=new AgyRuntimeRecords(f.home),saved=records.get(scope)!;
  assert.ok(saved.sessionId);assert.equal(f.store.peer(f.target.id).sessionId,null);
  f.runtime.resumeDelivery(f.target.id);assert.equal(f.status().rearmPending,undefined);assert.equal(f.status().rearmRequest,undefined);
  const atCrash=f.status();
  await f.wires[0]!.close();
  released!();await until(()=>f.runtime.handoffReady());await f.broker.stop();

  records.set({...saved,recoveryUsed:true});
  const {providerPause,...crashState}=atCrash;
  f.store.transaction(()=>{
    f.broker.providerPauses.ledger.setMember(f.target.id,providerPause);
    f.store.setSetting('agyRoomStatus:'+f.target.id,{...crashState,nextAt:0,rearmRequest:{sessionId:null}});
  });
  const adapter=new AgyAdapter(f.home),original=adapter.openOwned.bind(adapter);
  const rearm=t.mock.method(adapter,'rearmOwned',async()=>assert.fail('空 SID 请求不能授权重置恢复预算'));
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>original({...input,env:{...process.env,HOME:f.home,USERPROFILE:f.home}}));
  const broker=new Broker(f.store,f.config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.home);
  broker.installRoomSupport(f.rules);f.brokers.push(broker);
  const runtime=(broker as unknown as {roomServices:{agy:AgyRoomRuntime}}).roomServices.agy;
  await broker.pump();await until(()=>!runtime.status(f.room.id)?.rearmRequest&&runtime.handoffReady());await broker.pump();
  await until(()=>f.store.rooms.deliveryFor(first.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,saved.sessionId);assert.equal(rearm.mock.callCount(),0);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);assert.ok(f.messages().some(row=>row.method==='session/resume'));
});
