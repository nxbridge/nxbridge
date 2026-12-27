import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CodexAdapter } from '../hosts/codex/adapter.js';
import { CodexNativeRpc } from '../hosts/codex/codex-native-rpc.js';
import type { RpcMessage } from '../ipc/rpc.js';
import { saveManagedRuntime, type ManagedRuntime } from '../hosts/managed-runtimes.js';
import { managedMarker } from '../install/installation.js';
import { Store } from '../storage/store.js';
import {recycleFeedback} from '../storage/recycle-feedback.js';
import { BridgeError, RuntimeRecoveryHold } from '../shared/errors.js';
import { DeliveryHealth } from '../broker/health/delivery.js';
import { deliveryHealthKey,type RuntimeNotice } from '../broker/health/contracts.js';
import { CodexRecycleControl } from '../broker/recovery/codex-recycle-control.js';
import {codexInputScope} from '../broker/health/codex-input.js';
import { ManagedRecovery } from '../broker/recovery/managed-recovery.js';
import { recycleCleanupUserStep } from '../broker/stuck-session-text.js';
import { codexRecycleCompleted, type CodexRecycle, type CodexRecycleWork } from '../broker/recovery/codex-recycle.js';
import { modelTraces } from './support/model-traces.js';
import { registration } from './support/registration.js';
import { temporary } from './support/temporary.js';

function recycleFixture(t:TestContext,initialWork:CodexRecycleWork,initialHold:boolean|'busy_unleased'|'rpc'=false,roomMode=false){
  const home=temporary(t),store=new Store(':memory:');
  const rollout=path.join(home,'rollout.jsonl');
  t.after(()=>store.close());
  const target=store.register({...registration('codex','recycle-root'),cwd:home,owner:'nxbridge'} as ReturnType<typeof registration>);
  store.updatePeer(target.id,{owner:'nxbridge',state:'ready'});
  const origin=registration('claude','originating-root');
  origin.endpoint.configHome=home;origin.endpoint.nativeSession={interactive:true};
  const peer=store.peer(target.id),sender=store.register(origin),pair=store.pair(sender.id,peer.id);
  const agy=roomMode?store.register(registration('agy','room-agy')):undefined;
  if(agy)store.rooms.promotePair(pair.id,agy.id,store.rooms.room(pair.id)!.revision);
  const old={runtimeId:randomUUID(),endpoint:'ws://127.0.0.1:12345',pid:111,procStart:'old'};
  const fresh={runtimeId:randomUUID(),endpoint:'ws://127.0.0.1:12346',pid:222,procStart:'fresh'};
  const replacement:ManagedRuntime={id:fresh.runtimeId,endpoint:fresh.endpoint,pid:fresh.pid,procStart:fresh.procStart,owner:managedMarker(home),
    kind:'owned',state:'ready',peerId:peer.id,sessionId:peer.sessionId!,configHome:home,dedicated:true,createdAt:Date.now(),
    profileId:'new-profile',profileSource:{kind:'captured',sessionId:'replacement-launch-window'}};
  const endpoint={...store.endpoint(peer.id)!,address:old.endpoint,runtimeId:old.runtimeId,pid:old.pid,procStart:old.procStart,configHome:home};
  store.saveEndpoint(endpoint);
  saveManagedRuntime(home,{id:old.runtimeId,endpoint:old.endpoint,pid:old.pid,procStart:old.procStart,owner:managedMarker(home),
    kind:'owned',state:'ready',peerId:peer.id,sessionId:peer.sessionId!,configHome:home,dedicated:true,createdAt:Date.now()});
  let recovery=new ManagedRecovery(store);const delivery=new DeliveryHealth(store);
  let work=initialWork,oldAlive=true,afterObserve:(()=>void)|undefined,checkingHolders:(()=>void)|undefined,afterSignal:(()=>void)|undefined,
    retiringOld:(()=>void)|undefined,draining=false,lostAck=false,baseSubscription=false,observeFailed=false,firstReplacementExited=false,stopPending=false;
  const effects={stops:0,launches:0,subscriptions:0},finalized:Parameters<CodexAdapter['finalizeRecycle']>[]=[];
  let failProfileCleanup=false,observeTimeout:'return'|'throw'|'census'|'launch'|undefined;
  const input={...registration('codex',peer.sessionId!),cwd:home,endpoint:{
    ...registration('codex',peer.sessionId!).endpoint,address:fresh.endpoint,epoch:fresh.runtimeId,runtimeId:fresh.runtimeId,
    pid:fresh.pid,procStart:fresh.procStart,configHome:home,
  }};
  const codex={hasSubscription:()=>baseSubscription,inspectRecycleOld:async()=>oldAlive?'alive':'dead',
    finalizeRecycle:(...identity:Parameters<CodexAdapter['finalizeRecycle']>)=>{
      if(failProfileCleanup)throw new Error('临时配置文件暂时无法删除');
      finalized.push(identity);
    },recycleHost:()=>({
    observe:async(trigger:string)=>{
      afterObserve?.();
      if(observeTimeout==='throw')throw new BridgeError('timeout','thread/list 等待确认超时');
      if(observeTimeout==='return')return {kind:'held',code:'timeout',reason:'thread/list 等待确认超时'};
      if(observeTimeout==='census')return {kind:'held',code:'process_census_incomplete',reason:'Windows 原生进程查询没有返回完整快照'};
      if(observeTimeout==='launch')return {kind:'held',code:'launch_probe_unavailable',reason:'启动来源的版本暂未核验'};
      if(observeFailed)return {kind:'held',code:'codex_recycle_evidence_unverified',reason:'原进程已无法连接'};
      if(trigger==='loaded_unleased'&&work.progress==='idle')return {kind:'natural',idleLoaded:true};
      return {kind:'available',old,profile:{sourceId:old.runtimeId,sessionId:peer.sessionId,file:rollout,settingsKey:'exact'},work};
    },
    persistProfile(){},inspectOld:async(target:typeof old)=>target.runtimeId===fresh.runtimeId?(firstReplacementExited?'dead':'alive'):oldAlive?'alive':'dead',
    stop:async(_old:unknown,_deadline:number,_guard:()=>void,markSignal:()=>void)=>{
      markSignal();effects.stops++;afterSignal?.();
      if(stopPending)throw new BridgeError('process_stop_pending','原代次仍在运行');
      oldAlive=false;
    },retireOld:async()=>{retiringOld?.();},
    prepareLaunch:async()=>({runtimeId:fresh.runtimeId}),launch:async()=>{effects.launches++;},inspectLaunch:async()=>effects.launches?{kind:'matched',fresh}:{kind:'unstarted'},
    verify:async(_fresh:unknown,_profile:unknown,{markSubmitted}:{markSubmitted:()=>void})=>{
      markSubmitted();if(lostAck)throw new BridgeError('codex_recycle_ack_missing','无法证明原订阅回执');
    },
    prepareUnsubscribed:async()=>({...input,runtime:replacement}),
    admission:()=>({input,runtime:replacement,receipts:[],policy:{source:'persisted'}}),subscribe:()=>{effects.subscriptions++;},
  })} as unknown as CodexAdapter;
  const makeControl=()=>new CodexRecycleControl({home,store,codex,recovery,delivery,stopped:()=>draining,scope:()=>pair.id,
    incident:target=>recovery.observe(target,agy?store.cooperationFor(target.id)!:pair,endpoint),noExternalHolder:async()=>{checkingHolders?.();},
    fold:(_target,receipt)=>{store.transition(receipt.messageId,'contextObserved');}});
  let control=makeControl();
  const hold=initialHold==='rpc'?undefined:initialHold?
    Object.assign(new RuntimeRecoveryHold('owned_subscription_waiting','等待原生订阅'),{recycleEvidence:initialHold===true?'loaded_unleased':initialHold}):
    new RuntimeRecoveryHold('native_thread_wedged','原生工作不可用');
  if(hold)assert.equal(control.noteHold(peer,hold),true);
  return {store,peer,sender,agy,pair,old,fresh,hold,get recovery(){return recovery;},delivery,get control(){return control;},effects,rollout,finalized,
    installReplacement:(reuseAddress=false)=>{
      const address=reuseAddress?endpoint.address:fresh.endpoint;
      saveManagedRuntime(home,{...replacement,endpoint:address});
      if(store.endpoint(peer.id)?.runtimeId===fresh.runtimeId)return;
      if(!reuseAddress)store.deactivate(peer.id,endpoint.epoch);
      store.saveEndpoint({...endpoint,...input.endpoint,address,epoch:reuseAddress?endpoint.epoch:fresh.runtimeId});
    },
    reopenControl:(restartRecovery=false)=>{if(restartRecovery)recovery=new ManagedRecovery(store);control=makeControl();},
    failProfileCleanup:(value:boolean)=>{failProfileCleanup=value;},
    timeOutObservation:(value:typeof observeTimeout)=>{observeTimeout=value;},
    advanceStable:async(acceptance?:Parameters<typeof control.advance>[1])=>{
      await control.advance(peer,acceptance);
      const stage=recovery.get(peer.id)?.recycle;
      if(stage?.phase==='observing'&&stage.basis){
        (control as unknown as {due:Map<string,number>}).due.delete(peer.id);
        await control.advance(peer);
      }
    },
    setWork:(next:CodexRecycleWork)=>{work=next;},
    observeHook:(hook?:()=>void)=>{afterObserve=hook;},
    holderHook:(hook?:()=>void)=>{checkingHolders=hook;},
    signalHook:(hook?:()=>void)=>{afterSignal=hook;},
    retireHook:(hook?:()=>void)=>{retiringOld=hook;},
    setDraining:(value:boolean)=>{draining=value;},
    setStopPending:(value:boolean)=>{stopPending=value;},
    loseAck:()=>{lostAck=true;},
    installBaseSubscription:()=>{baseSubscription=true;},
    exitFirstReplacement:()=>{firstReplacementExited=true;},
    exitBeforeObserve:()=>{oldAlive=false;observeFailed=true;},
    notices:(part:'decision'|'result')=>delivery.peek(pair.id,sender.id).filter(notice=>notice.kind?.startsWith('codex_recycle_'+part+':'))};
}

type WedgeView={pending:boolean;stops:number};
function wedgeFixture(t:TestContext){
  t.mock.timers.enable({apis:['setTimeout']});
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]},'rpc');
  const thread={threadId:f.peer.sessionId!},sent:RpcMessage[]=[];
  const rpc=new CodexNativeRpc(call=>{
    if(call.method==='thread/loaded/list'||call.method==='thread/turns/list'){
      const data=call.method==='thread/loaded/list'?[thread.threadId]:[];
      queueMicrotask(()=>rpc.receive({id:call.id,result:{data}}));
    }else sent.push(call);
  },()=>{},f.old.endpoint);
  rpc.dedicatedOwner=id=>id===thread.threadId;
  rpc.threadGuard=()=>true;
  t.after(()=>rpc.close());
  const requestId=(method:string)=>sent.findLast(call=>call.method===method)!.id!;
  const replyRead=(id=thread.threadId)=>rpc.receive({id:requestId('thread/read'),result:{thread:{id}}});
  const wedge=async(writeTimeout?:number)=>{
    const read=assert.rejects(rpc.request('thread/read',thread,{timeout:10}),{code:'native_thread_unconfirmed'});
    const write=writeTimeout?rpc.request('turn/start',thread,{mutation:true,timeout:writeTimeout}):undefined;
    const expired=write&&assert.rejects(write,{code:'timeout',uncertain:true});
    t.mock.timers.tick(10);
    await read;
    await new Promise<void>(resolve=>setImmediate(resolve));
    const hold=await rpc.request<never>('thread/read',thread,{beforeSend:()=>assert.fail('不得追加线程探针')}).catch((error:unknown)=>error);
    assert.ok(hold instanceof RuntimeRecoveryHold&&hold.code==='native_thread_wedged');
    assert.equal(f.control.noteHold(f.peer,hold),true);

    if(writeTimeout&&writeTimeout>10)t.mock.timers.tick(writeTimeout-10);
    await expired;
    return {hold,write};
  };
  const view=():WedgeView=>{
    const incident=f.recovery.get(f.peer.id);
    const open=!!incident?.recycle&&incident.state!=='closed'&&!codexRecycleCompleted(incident);
    return {pending:open||!!f.store.setting('codexRecycleCandidate:'+f.peer.id),stops:f.effects.stops};
  };
  return {...f,rpc,thread,sent,requestId,replyRead,wedge,view};
}

for(const [name,frames] of modelTraces<WedgeView>('codexWedge'))test('Quint 专用 Codex 迟到回执与回收 '+name,async t=>{
  const f=wedgeFixture(t);
  let unknown:{id:string;write:Promise<unknown>}|undefined;
  for(const {event,state} of frames){
    if(event==='wedge')await f.wedge();
    else if(event==='mixed'){
      const {id}=f.store.accept(f.pair,f.sender,'原写入未确认','mixed');
      f.store.claim(id);
      const {write}=await f.wedge(10);
      assert.ok(write);
      f.store.transition(id,'unknown');
      unknown={id,write};
    }else if(event==='active')f.rpc.receive({method:'turn/started',params:f.thread});
    else if(event==='lateRead')f.replyRead();
    else if(event==='lateWrite')f.rpc.receive({id:f.requestId('turn/start'),result:{turn:{id:'original'}}});
    else if(event==='idle')await f.control.advance(f.peer);
    else if(event!=='init'){
      let at:string|undefined;
      const reply=()=>{
        const stage=f.recovery.get(f.peer.id)?.recycle;
        at=stage?.phase==='stop_requested'?stage.signal:stage?.phase;
        f.replyRead();
      };
      if(event==='observeReply')f.observeHook(reply);
      else if(event==='preflightReply')f.observeHook(()=>{
        if(f.recovery.get(f.peer.id)?.recycle?.phase==='preflight')reply();
      });
      else if(event==='beforeSignal')f.holderHook(reply);
      else if(event==='afterSignal')f.signalHook(reply);
      else assert.fail(event);
      await f.control.advance(f.peer);
      const expected={observeReply:'observing',preflightReply:'preflight',beforeSignal:'unsubmitted',afterSignal:'possibly_submitted'};
      assert.equal(at,expected[event]);
      if(event==='afterSignal')assert.ok(codexRecycleCompleted(f.recovery.get(f.peer.id)),'已经提交停止须完成原回收');
    }
    assert.deepEqual(f.view(),state,event);
  }
  if(unknown){
    await assert.rejects(unknown.write,{code:'timeout',uncertain:true});
    assert.equal(f.store.message(unknown.id).state,'unknown');
    assert.equal(f.sent.filter(call=>call.method==='turn/start').length,1);
  }
});

test('回收已排队但尚未取证，原请求结清后旧任务和旧异常不能重建候选',async t=>{
  const f=wedgeFixture(t),{hold}=await f.wedge();
  const queued=f.control.advance(f.peer);
  f.replyRead();
  await queued;
  f.control.noteHold(f.peer,hold);
  assert.deepEqual(f.view(),{pending:false,stops:0});
  assert.equal(f.recovery.lastRecycle(f.peer.id),undefined);
});

test('等待搭档期间原请求结清即撤销提醒，同一会话再次卡住也不能沿用原批准',async t=>{
  const now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=wedgeFixture(t);
  f.setWork({activeTurnIds:['work'],progress:'stalled',roles:[],unresolved:[]});
  const offer=async()=>{
    await f.wedge();await f.advanceStable();
    const incident=f.recovery.get(f.peer.id)!;
    assert.ok(incident.recycle?.phase==='awaiting_partner');
    assert.equal(f.notices('decision').length,1);
    return {incidentId:incident.id,evidenceRevision:incident.recycle.basis.decision.revision,reason:'已核对正在运行的任务。'};
  };
  const stale=await offer();
  f.replyRead();
  assert.equal(f.notices('decision').length,0);
  assert.deepEqual(f.view(),{pending:false,stops:0});
  const current=await offer();
  await f.control.advance(f.peer,stale);
  assert.deepEqual(f.view(),{pending:true,stops:0});
  await f.control.advance(f.peer,current);
  assert.deepEqual(f.view(),{pending:false,stops:1});
});

test('错请求号、残缺响应和其他会话的读取结果都不能撤销当前回收资格',async t=>{
  const f=wedgeFixture(t);await f.wedge();
  f.rpc.receive({id:'other',result:{thread:{id:f.thread.threadId}}});
  f.rpc.receive({id:f.requestId('thread/read')});
  f.replyRead('other');
  assert.equal(f.view().pending,true);
  await f.control.advance(f.peer);
  assert.deepEqual(f.view(),{pending:false,stops:1});
});

test('候选登记后才超时的并发写入也须等到本请求回包，重复读回执不能代替',async t=>{
  const f=wedgeFixture(t);await f.wedge(20);
  f.replyRead();f.replyRead();
  assert.equal(f.view().pending,true);
  f.rpc.receive({id:f.requestId('turn/start'),error:{code:-32602,message:'参数无效'}});
  await f.control.advance(f.peer);
  assert.deepEqual(f.view(),{pending:false,stops:0});
});

for(const rejoin of [false,true])test('房间按实际投递账本回收并核对同意方成员代次：'+rejoin,async t=>{
  const work={activeTurnIds:['active'],progress:'stalled',roles:[],unresolved:[]} as const;
  const f=recycleFixture(t,{...work,activeTurnIds:[...work.activeTurnIds],roles:[],unresolved:[]},false,true),agy=f.agy!;
  const {message,deliveries}=f.store.rooms.accept({roomId:f.pair.id,senderId:agy.id,callId:'房间来信',body:'保留原文',
    expectedRevision:f.store.rooms.room(f.pair.id)!.revision,addressees:[{peerId:f.peer.id,replyRequired:false}]});
  const delivery=deliveries.find(copy=>copy.peerId===f.peer.id)!;
  assert.ok(f.store.rooms.claim(delivery,'原代次',0));
  assert.ok(f.store.rooms.transition(delivery,'unknown',{expected:{attempts:1,epoch:'原代次'}}));
  const fact=f.store.recycleDeliveryFacts(f.pair.id,f.peer.id).find(copy=>copy.id===message.id);
  assert.equal(fact?.from,agy.id);
  assert.equal(fact?.state,'unknown');
  await f.advanceStable();
  const incident=f.recovery.get(f.peer.id)!,stage=incident.recycle;
  assert.equal(stage?.phase,'awaiting_partner');
  if(stage?.phase!=='awaiting_partner')throw Error('未返回待确认的回收证据');
  for(const recipient of [f.sender,agy])assert.ok(f.delivery.peek(f.pair.id,recipient.id).some(notice=>notice.kind?.startsWith('room:codex_recycle_decision:')));
  const approval={incidentId:incident.id,evidenceRevision:stage.basis.decision.revision,reason:'已核对原任务',
    by:'partner' as const,requester:{memberId:agy.id,sessionId:agy.sessionId!,membershipId:f.store.cooperationFor(agy.id)!.membershipId}};
  if(rejoin)f.observeHook(()=>{
    f.observeHook();
    f.store.rooms.leave(f.pair.id,agy.id);
    f.store.rooms.join(f.pair.id,agy.id);
  });
  await f.advanceStable(approval);
  assert.equal(f.effects.stops,rejoin?0:1);
  assert.equal(f.effects.launches,rejoin?0:1);
  assert.equal(f.store.rooms.delivery({messageId:message.id,membershipId:delivery.membershipId})?.state,'unknown');
  if(!rejoin){
    const ready=f.recovery.get(f.peer.id)?.recycle;
    assert.equal(ready?.phase,'ready',JSON.stringify(ready));
    if(ready?.phase!=='ready')throw Error('未结算替代后台');
    assert.deepEqual(ready.attempt.ledger.uncertain,[{id:message.id,senderId:agy.id,attempts:1}]);
    assert.equal(f.store.recycleDeliveryFacts(f.pair.id,f.peer.id).find(copy=>copy.id===message.id)?.from,agy.id);
    assert.equal(f.store.rooms.message(message.id)?.senderId,agy.id);
    const results=(id:string)=>f.store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(f.pair.id,id))!
      .notices.filter(notice=>notice.kind?.startsWith('room:codex_recycle_result:'));
    assert.equal(results(f.sender.id).some(notice=>notice.affectedMessageIds?.includes(message.id)),false);
    assert.equal(results(agy.id).some(notice=>notice.affectedMessageIds?.includes(message.id)),true,JSON.stringify(results(agy.id)));
  }
});

for(const keyPrefix of ['managedRuntimeConflict:','managedSessionConflict:'])for(const opened of [false,true])test(keyPrefix+' 持续多分钟且协调器重建，不反复创建 L2 事故或通知：'+opened,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:['active'],progress:'stalled',roles:[],unresolved:[]});
  const held=f.store.accept(f.pair,f.sender,'仍待投递','held'),unknown=f.store.accept(f.pair,f.sender,'接收结果未知','unknown');
  f.store.claim(unknown.id);f.store.transition(unknown.id,'unknown');const before=f.store.message(unknown.id);
  if(opened)await f.advanceStable();
  const original=f.recovery.get(f.peer.id)?.id,conflictKey=keyPrefix+f.peer.id;
  f.store.setSetting(conflictKey,{runtimeId:f.old.runtimeId,sessionId:'other'});
  const hold=new RuntimeRecoveryHold('native_thread_wedged','原生工作不可用');
  for(let tick=0;tick<80;tick++){
    now+=5001;
    if(tick===40)f.reopenControl(true);
    assert.equal(f.control.noteHold(f.peer,hold),false);assert.equal(await f.control.advance(f.peer),false);
  }
  assert.equal(f.recovery.get(f.peer.id)?.id,original);
  if(opened)assert.equal(f.recovery.get(f.peer.id)?.state,'closed');
  const notices=f.store.setting<{notices:{kind?:string}[]}>(deliveryHealthKey(f.pair.id,f.sender.id))?.notices??[];
  assert.equal(notices.filter(n=>n.kind==='codex_recycle_authority_lost:'+f.peer.id).length,opened?1:0);
  assert.deepEqual(f.effects,{stops:0,launches:0,subscriptions:0});
  assert.deepEqual(f.store.message(unknown.id),before);assert.equal(f.store.message(held.id).state,'accepted');
  f.store.setSetting(conflictKey,null);
  assert.equal(f.control.noteHold(f.peer,hold),true);await f.advanceStable();
  assert.equal(f.recovery.get(f.peer.id)?.recycle?.phase,'awaiting_partner');
  if(original)assert.notEqual(f.recovery.get(f.peer.id)?.id,original);
});

for(const change of ['恢复订阅','更换端点','原位换代'])test('旧事故关闭后清理失效的回收候选：'+change,async t=>{
  const f=recycleFixture(t,{activeTurnIds:['工作'],progress:'stalled',roles:[],unresolved:[]},true);
  const key='codexRecycleCandidate:'+f.peer.id,conflict='managedRuntimeConflict:'+f.peer.id;
  f.store.accept(f.pair,f.sender,'等待接回','held');
  await f.advanceStable();
  f.store.setSetting(conflict,{runtimeId:f.old.runtimeId});
  f.control.reconcileAuthority(f.peer);
  const closed=f.recovery.get(f.peer.id);
  assert.ok(closed?.state==='closed'&&closed.recycle?.phase==='awaiting_partner');
  f.store.setSetting(conflict,null);
  assert.equal(f.control.noteHold(f.peer,f.hold),true);
  if(change==='恢复订阅')f.installBaseSubscription();
  else f.installReplacement(change==='原位换代');
  f.reopenControl(true);
  assert.equal(await f.control.advance(f.peer),false);
  assert.equal(f.store.setting(key),undefined);
  assert.deepEqual(f.recovery.get(f.peer.id),closed);
  assert.deepEqual(f.effects,{stops:0,launches:0,subscriptions:0});
});

test('撤销旧代次的回收决定时保留新代次已登记的候选',async t=>{
  const f=recycleFixture(t,{activeTurnIds:['工作'],progress:'stalled',roles:[],unresolved:[]},true);
  f.store.accept(f.pair,f.sender,'等待接回','held');
  await f.advanceStable();
  assert.equal(f.notices('decision').length,1);
  f.installReplacement();
  assert.equal(f.control.noteHold(f.peer,f.hold),true);
  assert.equal(await f.control.advance(f.peer),false);
  assert.equal(f.recovery.get(f.peer.id)?.recycle,undefined);
  assert.deepEqual(f.notices('decision'),[]);
  const key='codexRecycleCandidate:'+f.peer.id;
  assert.equal(f.store.setting<{runtimeId:string}>(key)?.runtimeId,f.fresh.runtimeId);
  f.installBaseSubscription();
  assert.equal(await f.control.advance(f.peer),false);
  assert.equal(f.store.setting(key),undefined);
});

test('交回普通恢复的事故关闭后允许登记新的回收候选',async t=>{
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  f.loseAck();await f.control.advance(f.peer);
  const handback=f.recovery.get(f.peer.id)!;
  assert.equal(handback.recycle?.phase,'handback');
  f.installReplacement();
  assert.equal(f.control.noteHold(f.peer,f.hold),false);
  f.recovery.closeRecycle(handback);
  assert.equal(f.control.noteHold(f.peer,f.hold),true);
  assert.equal(f.store.setting<{runtimeId:string}>('codexRecycleCandidate:'+f.peer.id)?.runtimeId,f.fresh.runtimeId);
  assert.equal(f.recovery.get(f.peer.id)?.state,'closed');
});

test('同一事故的实际消息账本保持，只有当前工作证据可接入并通知原发送方',async t=>{
  const work:CodexRecycleWork={activeTurnIds:['active'],progress:'stalled',lastProgressAt:10,roles:[],unresolved:[]};
  const {store,peer,sender,pair,fresh,recovery,delivery,control,effects,setWork,notices,advanceStable}=recycleFixture(t,work);
  const holding=store.accept(pair,sender,'尚未投递','held'),unknown=store.accept(pair,sender,'无法确认投递','unknown');
  store.claim(unknown.id);store.transition(unknown.id,'unknown');
  const originalUnknown=store.message(unknown.id);
  await advanceStable();
  const first=recovery.get(peer.id)!,initial=first.recycle;
  assert.equal(initial?.phase,'awaiting_partner');
  assert.equal(store.events().filter(event=>event.type==='codex.restart.timing').length,0,'只观察和等待决定不持续写重启计时');
  if(initial?.phase!=='awaiting_partner')return;
  const acceptance={incidentId:first.id,evidenceRevision:initial.basis.decision.revision,reason:'已核对可能中断的工作。'};
  setWork({...work,progress:'progressing',lastProgressAt:11});
  await advanceStable(acceptance);
  const current=recovery.get(peer.id)!.recycle;
  assert.equal(current?.phase,'awaiting_partner');
  assert.equal(effects.stops,0);assert.equal(effects.launches,0);
  assert.equal(notices('decision').length,1);
  if(current?.phase!=='awaiting_partner')return;
  store.updatePeer(sender.id,{state:'busy'});
  await control.advance(peer,{...acceptance,evidenceRevision:current.basis.decision.revision});
  assert.equal(recovery.get(peer.id)?.recycle?.phase,'ready');
  assert.deepEqual(effects,{stops:1,launches:1,subscriptions:1});
  assert.equal(store.events().filter(event=>event.type==='codex.restart.timing').length,1,'实际停止和启动的这一轮保留阶段计时');
  assert.equal(store.endpoint(peer.id)?.runtimeId,fresh.runtimeId);
  assert.deepEqual(store.setting<{profileSource:unknown}>('managedLaunchProof:'+peer.id)?.profileSource,{kind:'captured',sessionId:'replacement-launch-window'});
  assert.deepEqual(store.message(unknown.id),originalUnknown);
  assert.equal(store.message(holding.id).state,'accepted');
  const results=notices('result');
  assert.equal(results.length,1);assert.equal(results[0]?.wake,false);
  assert.deepEqual(results[0]!.affectedMessageIds,[unknown.id]);
  assert.ok(results[0]!.message.includes(unknown.id));
  store.updatePeer(sender.id,{state:'ready'});
  delivery.promoteIdleNotices(pair.id,sender.id);delivery.promoteIdleNotices(pair.id,sender.id);
  const wake=notices('result');
  assert.deepEqual(wake.map(notice=>({id:notice.id,wake:notice.wake})),[{id:results[0]!.id,wake:true}]);
  await control.advance(store.peer(peer.id),acceptance);
  assert.equal(effects.launches,1);
});

test('停止超时后反复变化的证据不发新通知，稳定后只发布当前版本',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const work:CodexRecycleWork={activeTurnIds:[],progress:'idle',roles:[],unresolved:[]};
  const f=recycleFixture(t,work);f.setStopPending(true);await f.control.advance(f.peer);
  const poll=async()=>{now+=5001;await f.control.advance(f.peer);};
  const notices=()=>f.delivery.peek(f.pair.id,f.sender.id).filter(notice=>notice.kind?.startsWith('codex_recycle_held:'));
  const status=()=>{
    const result=f.control.summary(f.peer,f.recovery.get(f.peer.id)!)!;
    assert.ok(result.status_text);
    return {...result,status_text:result.status_text};
  };
  now+=15000;await poll();
  const deadline=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(deadline?.phase==='held'&&deadline.code==='codex_recycle_stop_deadline'&&deadline.retryPending);
  const entry=notices();assert.equal(entry.length,1);assert.match(entry[0]!.message,/old process was still alive at the deadline/);
  assert.doesNotMatch(entry[0]!.message,/evidence_revision=/);
  assert.match(entry[0]!.message,/Its facts are still settling/);
  assert.match(status().status_text,/情况还在变化，稳定后会给出再试一次的命令/);
  for(let i=0;i<4;i++){
    f.setWork({...work,progress:'unknown',roles:[i%2?'first-tool':'second-tool']});await poll();
    assert.equal(status().revision,undefined);
    assert.doesNotMatch(status().status_text,/--revision/);
    assert.deepEqual(notices().map(notice=>notice.id),[entry[0]!.id]);
  }
  f.setWork(work);await poll();assert.equal(status().revision,undefined);
  await poll();const revision=status().revision;
  assert.ok(revision);assert.notEqual(revision,deadline.basis?.decision.revision);
  assert.equal(status().evidence_revision,revision);assert.equal(status().action,'recycle');
  assert.doesNotMatch(status().status_text,/nxbridge recover|--revision/);
  f.store.updatePeer(f.sender.id,{state:'offline'});
  assert.equal(status().action,undefined);assert.match(status().status_text,/nxbridge recover codex .*--revision/);
  f.store.updatePeer(f.sender.id,{state:'ready'});
  const retry=notices();assert.equal(retry.length,1);assert.equal(retry[0]?.wake,true);assert.ok(retry[0]?.message.includes(revision));
  await poll();assert.deepEqual(notices().map(notice=>notice.id),[retry[0]?.id]);
  let reads=0;f.observeHook(()=>{reads++;});f.timeOutObservation('return');
  now+=5000;assert.equal(await f.control.advance(f.peer),true);
  await poll();now+=4000;assert.equal(await f.control.advance(f.peer),true);assert.equal(reads,1);
  assert.equal(status().revision,revision);assert.deepEqual(notices().map(notice=>notice.id),[retry[0]?.id]);
  f.timeOutObservation(undefined);
  assert.deepEqual(f.effects,{stops:1,launches:0,subscriptions:0});
  f.setStopPending(false);
  await f.control.advance(f.peer,{incidentId:f.recovery.get(f.peer.id)!.id,evidenceRevision:revision,reason:'当前原进程可明确停止',by:'user'});
  assert.equal(f.recovery.get(f.peer.id)?.recycle?.phase,'ready');assert.deepEqual(notices(),[]);
  assert.deepEqual(f.effects,{stops:2,launches:1,subscriptions:1});
});

test('关闭成功事故后仍按原替代代次结清临时配置，不重发结果',async t=>{
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  f.failProfileCleanup(true);await f.control.advance(f.peer);
  const ready=f.recovery.get(f.peer.id)!;assert.ok(ready.recycle?.phase==='ready'&&ready.recycle.finalized);
  assert.deepEqual(f.finalized,[]);
  const id=ready.recycle.attempt.id+':result';
  assert.deepEqual(f.notices('result').map(n=>n.id),[id]);
  const publish=t.mock.method(f.delivery,'enqueue');
  f.store.unpair(f.pair.id);f.control.reconcileAuthority(f.peer);
  assert.equal(f.recovery.get(f.peer.id)?.state,'closed');
  f.failProfileCleanup(false);f.control.reconcileFinishedProfile(f.peer.id);
  assert.deepEqual(f.finalized,[[f.peer.id,f.peer.sessionId,f.fresh,f.old.runtimeId]]);
  assert.equal(publish.mock.callCount(),0,'清理配置不重复发布回收结果');
  assert.equal(f.delivery.noticeState(f.pair.id,f.sender.id,id),'denied');
  assert.deepEqual(f.notices('result'),[],'解除配对后原结果不再可领取');
});

for(const outcome of ['return','throw','launch'] as const)test(`停止信号前原生取证暂不可用时保持静默并退避：${outcome}`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:['active'],progress:'stalled',roles:[],unresolved:[]},true);
  f.store.accept(f.pair,f.sender,'安全待投递消息','held');
  let reads=0;f.observeHook(()=>{reads++;});f.timeOutObservation(outcome);
  await f.control.advance(f.peer);
  now+=5001;await f.control.advance(f.peer);
  now+=5001;await f.control.advance(f.peer);
  assert.equal(reads,2);assert.equal(f.recovery.get(f.peer.id)?.recycle?.phase,'observing');
  assert.deepEqual(f.delivery.peek(f.pair.id,f.sender.id),[]);
  assert.deepEqual(f.effects,{stops:0,launches:0,subscriptions:0});
  f.timeOutObservation(undefined);now+=20001;await f.control.advance(f.peer);
  now+=30001;await f.control.advance(f.peer);
  assert.equal(f.recovery.get(f.peer.id)?.recycle?.phase,'awaiting_partner');assert.equal(f.notices('decision').length,1);
});

for(const changed of [false,true])test(`等候确认时短暂缺少证据，恢复后的工作${changed?'已变化':'未变化'}`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const work:CodexRecycleWork={activeTurnIds:['active'],progress:'stalled',roles:[],unresolved:[]};
  const f=recycleFixture(t,work),poll=async(ms:number)=>{now+=ms;await f.control.advance(f.peer);};
  await poll(0);await poll(5000);
  const incident=f.recovery.get(f.peer.id)!,waiting=incident.recycle;
  assert.ok(waiting?.phase==='awaiting_partner');
  const {noticeId,revision,since}=waiting.basis.decision;
  const approval={incidentId:incident.id,evidenceRevision:revision,reason:'确认当前工作证据。'};
  const ids=()=>f.notices('decision').map(notice=>notice.id);
  let reads=0;f.observeHook(()=>{reads++;});f.timeOutObservation('return');
  await poll(5000);await poll(5000);
  const interrupted=f.recovery.get(f.peer.id)?.recycle;
  assert.equal(reads,1);assert.ok(interrupted?.phase==='awaiting_partner');
  assert.deepEqual(interrupted.basis,waiting.basis);assert.deepEqual(ids(),[noticeId]);
  f.timeOutObservation('throw');await f.control.advance(f.peer,approval);
  const queued=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(queued?.phase==='awaiting_partner');assert.deepEqual(queued.basis.acceptance,approval);
  assert.deepEqual(queued.basis.decision,waiting.basis.decision);assert.deepEqual(ids(),[noticeId]);
  assert.ok(f.control.acceptanceText(f.peer,incident,approval)?.includes(revision));
  f.timeOutObservation(undefined);
  if(changed)f.setWork({...work,activeTurnIds:['replacement']});
  await poll(19999);assert.equal(reads,2);
  await poll(1);assert.equal(reads,3);assert.equal(f.effects.stops,0);
  assert.deepEqual(ids(),changed?[]:[noticeId]);
  await poll(5000);
  if(!changed){
    assert.equal(f.effects.stops,1);assert.equal(f.recovery.get(f.peer.id)?.recycle?.phase,'ready');
    assert.deepEqual(ids(),[]);assert.equal(f.notices('result').length,1);return;
  }
  const next=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(next?.phase==='awaiting_partner');assert.equal(next.basis.decision.since,since);
  assert.notEqual(next.basis.decision.revision,revision);assert.notEqual(next.basis.decision.noticeId,noticeId);
  await f.control.advance(f.peer,approval);await poll(5000);
  assert.equal(f.effects.stops,0);assert.deepEqual(ids(),[next.basis.decision.noticeId]);
});

for(const read of [2,3])test(`已确认后第 ${read} 次取证超时保留通知和批准，不使用过期证据停止`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:['active'],progress:'stalled',roles:[],unresolved:[]});
  await f.control.advance(f.peer);now+=5000;await f.control.advance(f.peer);
  const incident=f.recovery.get(f.peer.id)!,waiting=incident.recycle;
  assert.ok(waiting?.phase==='awaiting_partner');
  const approval={incidentId:incident.id,evidenceRevision:waiting.basis.decision.revision,reason:'确认当前工作证据。'};
  let reads=0;f.observeHook(()=>{if(++reads===read)f.timeOutObservation('return');});
  await f.control.advance(f.peer,approval);
  const queued=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(queued?.phase==='awaiting_partner');assert.deepEqual(queued.basis.acceptance,approval);
  assert.deepEqual(f.notices('decision').map(notice=>notice.id),[waiting.basis.decision.noticeId]);
  assert.equal(f.effects.stops,0);
  f.timeOutObservation(undefined);
  now+=5000;await f.control.advance(f.peer);assert.equal(reads,read);
  now+=5000;await f.control.advance(f.peer);assert.equal(reads,read+1);assert.equal(f.effects.stops,0);
  now+=5000;await f.control.advance(f.peer);assert.equal(f.effects.stops,1);
});

test('反复取证失败达到次数上限后只留一条阻塞通知，继续退避且不围住原会话',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  const held=f.store.accept(f.pair,f.sender,'等待确认的消息','held');
  const notices=()=>f.delivery.peek(f.pair.id,f.sender.id);
  f.timeOutObservation('return');
  for(let attempt=1;attempt<=6;attempt++){
    await f.control.advance(f.peer);now+=30000;
    assert.equal(notices().length,attempt===6?1:0);
    if(attempt===3)f.reopenControl();
  }
  const incident=f.recovery.get(f.peer.id)!;
  assert.equal(incident.state,'blocked');assert.equal(incident.recycle?.phase,'held');
  assert.match(incident.precondition!,/连续 6 次/);assert.equal(f.control.fenced(f.peer.id),false);
  const notice=notices()[0]!;assert.ok(notice.wake);assert.match(notice.message,/1 msg/);
  for(let i=0;i<40;i++){await f.control.advance(f.peer);now+=60000;}
  assert.deepEqual(notices().map(value=>value.id),[notice.id]);assert.equal(f.effects.stops,0);
  assert.equal(f.store.message(held.id).state,'accepted');
  f.timeOutObservation(undefined);await f.control.advance(f.peer);
  assert.equal(f.effects.stops,1);assert.equal(f.recovery.get(f.peer.id)?.recycle?.phase,'ready');
});

test('忙碌根会话的进程快照反复截断三十分钟，只发布一次同事实决定并保留最初时间',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const work:CodexRecycleWork={activeTurnIds:['root-turn','child-turn'],progress:'progressing',lastProgressAt:now,roles:['child'],unresolved:[]};
  const f=recycleFixture(t,work);f.store.accept(f.pair,f.sender,'等待中的原消息','held');
  const emitted:string[]=[];const enqueue=f.delivery.enqueue.bind(f.delivery);
  t.mock.method(f.delivery,'enqueue',(...args:Parameters<typeof f.delivery.enqueue>)=>{
    if(args[2].kind==='codex_recycle_decision:'+f.peer.id)emitted.push(args[2].id);
    enqueue(...args);
  });
  await f.advanceStable();
  const initial=f.recovery.get(f.peer.id)?.recycle;assert.ok(initial?.phase==='awaiting_partner');
  const {revision,noticeId,since}=initial.basis.decision;
  for(let minute=0;minute<30;minute++){
    f.timeOutObservation(minute%8===7?undefined:'census');
    if(minute===10||minute===20)f.reopenControl(true);
    now+=60000;await f.advanceStable();
    assert.deepEqual(f.notices('decision').map(notice=>notice.id),[noticeId]);
    assert.deepEqual(f.delivery.peek(f.pair.id,f.sender.id).filter(notice=>notice.kind==='codex_recycle_held:'+f.peer.id),[]);
    assert.equal(f.effects.stops,0);
  }
  f.timeOutObservation(undefined);now+=60000;await f.advanceStable();
  const restored=f.recovery.get(f.peer.id)?.recycle;assert.ok(restored?.phase==='awaiting_partner');
  assert.equal(restored.basis.decision.revision,revision);assert.equal(restored.basis.decision.since,since);
  assert.deepEqual(emitted,[noticeId]);assert.deepEqual(f.effects,{stops:0,launches:0,subscriptions:0});
  f.timeOutObservation('census');
  for(let i=0;i<6;i++){now+=60000;await f.advanceStable();}
  f.timeOutObservation(undefined);f.setWork({...work,activeTurnIds:['next-root-turn']});
  now+=60000;await f.advanceStable();now+=60000;await f.advanceStable();
  const changed=f.recovery.get(f.peer.id)?.recycle;assert.ok(changed?.phase==='awaiting_partner');
  assert.notEqual(changed.basis.decision.revision,revision);assert.equal(changed.basis.decision.since,since);
  assert.equal(emitted.length,2);assert.equal(f.effects.stops,0);
});

for(const mode of ['progressing','stalled','unknown','without_turn'] as const)test('进程变化只在活动轮次继续推进时不重复提醒，证据批准仍逐版核验：'+mode,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const work:CodexRecycleWork={activeTurnIds:mode==='without_turn'?[]:['active'],progress:mode==='without_turn'?'progressing':mode,
    ...(mode==='progressing'?{lastProgressAt:now}:{}),roles:['host'],unresolved:[]};
  const f=recycleFixture(t,work);f.store.accept(f.pair,f.sender,'等待中的来信','roles-held');await f.advanceStable();
  const incident=f.recovery.get(f.peer.id)!,initial=incident.recycle;assert.ok(initial?.phase==='awaiting_partner');
  const first=initial.basis.decision,notice=f.notices('decision')[0]!;
  assert.ok(f.delivery.prepare(f.pair.id,f.sender.id,notice.id,f.pair.id));f.delivery.outcome(f.pair.id,f.sender.id,notice.id,'submitted');
  const approval={incidentId:incident.id,evidenceRevision:first.revision,reason:'只能同意此前核验的证据。'};
  for(let change=0;change<3;change++){
    now+=5001;f.setWork({...work,lastProgressAt:mode==='progressing'?now:undefined,roles:['host','tool-'+change]});
    f.reopenControl(true);await f.advanceStable();
    const current=f.recovery.get(f.peer.id)?.recycle;assert.ok(current?.phase==='awaiting_partner');
    assert.notEqual(current.basis.decision.revision,first.revision);assert.equal(current.basis.decision.since,first.since);
    const notices=f.notices('decision');assert.equal(notices.length,mode==='progressing'?0:1);
    if(notices[0]){
      assert.ok(notices[0].message.includes(current.basis.decision.revision));
      assert.ok(f.delivery.prepare(f.pair.id,f.sender.id,notices[0].id,f.pair.id));f.delivery.outcome(f.pair.id,f.sender.id,notices[0].id,'submitted');
    }
    await f.control.advance(f.peer,approval);assert.deepEqual(f.effects,{stops:0,launches:0,subscriptions:0});
  }
  if(mode==='progressing'){
    now+=5001;f.setWork({...work,progress:'stalled',roles:['host','tool-2']});await f.advanceStable();
    const current=f.recovery.get(f.peer.id)?.recycle;assert.ok(current?.phase==='awaiting_partner');
    assert.equal(f.notices('decision').length,1,'进度停滞是新事实，必须重新提醒');
    assert.ok(f.notices('decision')[0]!.message.includes(current.basis.decision.revision));
  }
});

for(const outcome of ['unadmitted','submitted','unknown','rejected'] as const)test('消息积压再次出现时沿用同一提醒，只有准入前已取消的提醒恢复首次投递：'+outcome,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:['active'],progress:'stalled',lastProgressAt:now-20*60000,roles:[],unresolved:[]},true);
  const held=f.store.accept(f.pair,f.sender,'先前等待的来信','first-held');await f.advanceStable();
  const initial=f.recovery.get(f.peer.id)?.recycle;assert.ok(initial?.phase==='awaiting_partner');
  const {revision,noticeId,since}=initial.basis.decision;
  const legacy=f.recovery.get(f.peer.id)!;delete legacy.recyclePublication;f.store.setSetting('managedRecovery:'+f.peer.id,legacy);
  if(outcome==='submitted'){
    assert.ok(f.delivery.prepare(f.pair.id,f.sender.id,noticeId,f.pair.id));f.delivery.outcome(f.pair.id,f.sender.id,noticeId,'submitted');
  }else if(outcome==='unknown')f.delivery.outcome(f.pair.id,f.sender.id,noticeId,'unknown','原生结果未知');
  else if(outcome==='rejected')f.delivery.outcome(f.pair.id,f.sender.id,noticeId,'denied','原生拒绝');
  f.store.transition(held.id,'contextObserved');now+=60000;await f.advanceStable();
  assert.equal(f.recovery.get(f.peer.id)?.recycle,undefined);assert.deepEqual(f.notices('decision'),[]);
  const later=f.store.accept(f.pair,f.sender,'后来等待的来信','later-held');f.reopenControl(true);now+=60000;await f.advanceStable();
  const returned=f.recovery.get(f.peer.id)?.recycle;assert.ok(returned?.phase==='awaiting_partner');
  assert.equal(returned.basis.decision.revision,revision);assert.equal(returned.basis.decision.noticeId,noticeId);assert.equal(returned.basis.decision.since,since);
  assert.deepEqual(f.notices('decision').map(notice=>notice.id),outcome==='unadmitted'?[noticeId]:[]);
  if(outcome==='unadmitted'){
    assert.ok(f.delivery.prepare(f.pair.id,f.sender.id,noticeId,f.pair.id));f.delivery.outcome(f.pair.id,f.sender.id,noticeId,'submitted');
    f.store.transition(later.id,'contextObserved');now+=60000;await f.advanceStable();
    f.store.accept(f.pair,f.sender,'下一条等待来信','third-held');f.reopenControl(true);now+=60000;await f.advanceStable();
    assert.deepEqual(f.notices('decision'),[],'首次实际准入后，后续积压不能再重发同一事实');
  }
  assert.deepEqual(f.effects,{stops:0,launches:0,subscriptions:0});
});

test('排队确认超过时限即使当前读取恢复也已作废，同一份忙碌证据须重新确认',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const work:CodexRecycleWork={activeTurnIds:['active'],progress:'stalled',roles:[],unresolved:[]};
  const f=recycleFixture(t,work);f.store.accept(f.pair,f.sender,'等待恢复的消息','held');
  await f.control.advance(f.peer);now+=5000;await f.control.advance(f.peer);
  const incident=f.recovery.get(f.peer.id)!,decision=incident.recycle;
  assert.ok(decision?.phase==='awaiting_partner');
  const approval={incidentId:incident.id,evidenceRevision:decision.basis.decision.revision,reason:'此前已核对。'};
  assert.ok(f.delivery.prepare(f.pair.id,f.sender.id,decision.basis.decision.noticeId,f.pair.id));
  f.delivery.outcome(f.pair.id,f.sender.id,decision.basis.decision.noticeId,'submitted');
  f.timeOutObservation('throw');await f.control.advance(f.peer,approval);f.reopenControl();
  const engine=(f.control as unknown as {engine:CodexRecycle}).engine;
  const advance=engine.advance.bind(engine);
  t.mock.method(engine,'advance',async(...args:Parameters<CodexRecycle['advance']>)=>{
    await advance(...args);
    throw Error('回收状态刚提交时协调器退出');
  });
  now+=300000;f.timeOutObservation(undefined);
  await assert.rejects(f.control.advance(f.peer),/回收状态刚提交时协调器退出/);
  f.reopenControl();
  const exhausted=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(exhausted?.phase==='held'&&!exhausted.basis?.acceptance);
  assert.match(exhausted.reason,/已持续约 5 分钟/);
  assert.equal(f.control.fenced(f.peer.id),false);assert.equal(f.effects.stops,0);
  assert.deepEqual(f.notices('decision'),[]);
  const pending=()=>f.delivery.peek(f.pair.id,f.sender.id);
  const lapsed=pending()[0]!;assert.equal(pending().length,1);assert.match(lapsed.message,/lapsed/);
  assert.ok(lapsed.message.includes(approval.evidenceRevision));
  for(let i=0;i<2;i++){
    now+=30000;await f.control.advance(f.peer);assert.equal(f.effects.stops,0);
  }
  const next=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(next?.phase==='awaiting_partner');assert.notEqual(next.basis.decision.revision,approval.evidenceRevision);
  assert.deepEqual(pending().flatMap(notice=>notice.componentIds??[notice.id]).sort(),[lapsed.id,next.basis.decision.noticeId].sort());
  await f.control.advance(f.peer,approval);assert.equal(f.effects.stops,0);
  await f.control.advance(f.peer,{...approval,evidenceRevision:next.basis.decision.revision});assert.equal(f.effects.stops,1);
});

for(const timing of ['candidate','observe','holder','signal','retire','archive'] as const)
test('原配对资格只能核销已发出的操作，不能向新范围启动或发通知 '+timing,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  const {store,peer,sender,pair}=f,third=store.register(registration('agy','new-member'));
  const promote=()=>store.rooms.promotePair(pair.id,third.id,store.rooms.room(pair.id)!.revision);
  if(timing==='candidate')promote();
  if(timing==='observe')f.observeHook(promote);
  if(timing==='holder')f.holderHook(promote);
  if(timing==='signal'){f.setStopPending(true);f.signalHook(promote);}
  if(timing==='retire')f.retireHook(promote);
  if(timing==='archive')f.holderHook(()=>{store.unpair(pair.id);store.restorePair(pair.id);});
  await f.control.advance(peer);
  assert.equal(store.setting('codexRecycleCandidate:'+peer.id),undefined);
  const submitted=timing==='signal'||timing==='retire';
  assert.equal(f.control.fenced(peer.id),submitted);
  f.reopenControl(true);
  now+=5000;await f.control.advance(peer);
  if(timing==='signal'){
    assert.equal(f.control.fenced(peer.id),true);
    now+=15000;await f.control.advance(peer);
    assert.equal(f.recovery.get(peer.id)?.state,'closed');
  }
  if(!submitted)assert.equal(f.control.fenced(peer.id),false);
  assert.deepEqual(f.effects,{stops:submitted?1:0,launches:0,subscriptions:0});
  for(const recipient of [sender,third]){
    assert.deepEqual(f.delivery.peek(pair.id,recipient.id).filter(n=>n.kind?.includes('codex_recycle_')),[]);
    assert.deepEqual(recycleFeedback(store,recipient.id),[]);
  }
});

for(const mode of ['rejoin','legacy','switch','rewind','rewindLive'] as const)test('清单暂缺后重新核验原确认，失效后不能沿用旧版本 '+mode,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:['active'],progress:'stalled',roles:[],unresolved:[]},false,mode==='rejoin');
  await f.advanceStable();
  const incident=f.recovery.get(f.peer.id)!,decision=incident.recycle;
  assert.ok(decision?.phase==='awaiting_partner');
  const origin=f.agy??f.sender;
  const approval={incidentId:incident.id,evidenceRevision:decision.basis.decision.revision,reason:'已确认原工作',by:'partner' as const,
    requester:{memberId:origin.id,sessionId:origin.sessionId!,membershipId:f.store.cooperationFor(origin.id)!.membershipId}};
  f.timeOutObservation('census');await f.control.advance(f.peer,approval);
  now+=900000;await f.control.advance(f.peer);
  const saved=f.recovery.get(f.peer.id)!;
  assert.ok(saved.recycle?.phase==='awaiting_partner'&&saved.recycle.basis.acceptance);
  if(mode==='legacy'){
    delete saved.recycle.basis.acceptance.requester;f.store.setSetting('managedRecovery:'+f.peer.id,saved);
  }
  if(mode!=='rewindLive')f.reopenControl(true);
  f.timeOutObservation(undefined);
  if(mode==='switch')f.store.updatePeer(origin.id,{sessionId:'另一会话'});
  if(mode==='rewind'||mode==='rewindLive')now-=500;
  await f.control.advance(f.peer);
  if(mode==='switch')f.store.updatePeer(origin.id,{sessionId:origin.sessionId});
  if(mode==='rejoin')f.holderHook(()=>{
    f.store.rooms.leave(f.pair.id,origin.id);f.store.rooms.join(f.pair.id,origin.id);
  });
  for(let i=0;i<3;i++){now+=30000;await f.control.advance(f.peer);}
  const next=f.recovery.get(f.peer.id)!.recycle;
  assert.ok(next?.phase==='awaiting_partner');
  assert.equal(next.basis.acceptance,undefined);
  assert.notEqual(next.basis.decision.revision,approval.evidenceRevision);
  assert.equal(f.effects.stops,0);
});

test('排队确认期间工作变为空闲，重新核验后自动恢复且不发送新的确认通知',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const work:CodexRecycleWork={activeTurnIds:['active'],progress:'stalled',roles:[],unresolved:[]};
  const f=recycleFixture(t,work);
  await f.control.advance(f.peer);now+=5000;await f.control.advance(f.peer);
  const incident=f.recovery.get(f.peer.id)!,decision=incident.recycle;
  assert.ok(decision?.phase==='awaiting_partner');
  const approval={incidentId:incident.id,evidenceRevision:decision.basis.decision.revision,reason:'此前已核对。'};
  f.timeOutObservation('return');await f.control.advance(f.peer,approval);
  f.timeOutObservation(undefined);f.setWork({...work,activeTurnIds:[],progress:'idle'});
  now+=10000;await f.control.advance(f.peer);assert.equal(f.effects.stops,0);
  now+=5000;await f.control.advance(f.peer);
  assert.equal(f.effects.stops,1);assert.deepEqual(f.notices('decision'),[]);
  const stage=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(stage?.phase==='ready'&&!stage.attempt.acceptance);
});

test('停止信号提交前最后的进程核验超过确认时限时，保留原进程并使确认作废',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:['active'],progress:'stalled',roles:[],unresolved:[]});
  await f.control.advance(f.peer);now+=5000;await f.control.advance(f.peer);
  const incident=f.recovery.get(f.peer.id)!,decision=incident.recycle;
  assert.ok(decision?.phase==='awaiting_partner');
  const approval={incidentId:incident.id,evidenceRevision:decision.basis.decision.revision,reason:'此前已核对。'};
  f.timeOutObservation('return');await f.control.advance(f.peer,approval);
  f.timeOutObservation(undefined);now+=10000;await f.control.advance(f.peer);
  now+=5000;f.holderHook(()=>{now+=300000;});await f.control.advance(f.peer);
  const stage=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(stage?.phase==='held'&&!stage.paused&&stage.observationGap?.lapsedRevision===approval.evidenceRevision);
  assert.equal(f.control.fenced(f.peer.id),false);assert.equal(f.recovery.lastRecycle(f.peer.id),undefined);
  assert.deepEqual(f.effects,{stops:0,launches:0,subscriptions:0});
});

test('停止后失去托管权限只结算一次原发件人仍需核对的投递',async t=>{
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  const message=f.store.accept(f.pair,f.sender,'尚未确认送达的原消息','unknown');
  assert.ok(f.store.claim(message.id));f.store.transition(message.id,'unknown');
  f.retireHook(()=>f.setDraining(true));await f.control.advance(f.peer);
  f.store.setSetting('managedSessionConflict:'+f.peer.id,{sessionId:'other'});
  f.control.reconcileAuthority(f.peer);f.control.reconcileAuthority(f.peer);
  const feedback=recycleFeedback(f.store,f.sender.id);
  assert.equal(feedback.length,1);
  assert.match(feedback[0]!.toast!.line!,/恢复已停止/);
  assert.deepEqual(feedback[0]!.uncertain,[{id:message.id,attempts:1}]);
  f.store.transition(message.id,'contextObserved');
  assert.deepEqual(recycleFeedback(f.store,f.sender.id),[]);
});

test('协调器交接在旧进程退出后暂停，恢复后沿用原尝试启动并重新接入',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  f.retireHook(()=>f.setDraining(true));await f.control.advance(f.peer);
  const paused=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(paused?.phase==='held'&&paused.paused?.phase==='stopped'&&paused.suspend==='broker_restarting');
  assert.deepEqual(f.effects,{stops:1,launches:0,subscriptions:0});
  now+=60000;f.retireHook();f.setDraining(false);await f.control.advance(f.peer);
  const ready=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(ready?.phase==='ready'&&ready.finalized&&ready.attempt.id===paused.paused.attempt.id);
  assert.deepEqual(f.effects,{stops:1,launches:1,subscriptions:1});
});

for(const leftover of [undefined,2])test(`${leftover===undefined?'无法确认':'已经核对'}剩余进程数量时，状态和通知使用同一证据`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  const reason='原后台还有未核验结束的监督进程或后代，暂停恢复同一会话。';
  const cleanupProcesses=leftover?[{pid:200,procStart:'generation-200'},{pid:300,procStart:'generation-300'}]:undefined;
  f.retireHook(()=>{throw Object.assign(new BridgeError('codex_recycle_old_holder',reason),{leftover,cleanupProcesses});});
  await f.control.advance(f.peer);
  const status=f.control.summary(f.peer,f.recovery.get(f.peer.id)!) as {status_text:string};
  assert.match(status.status_text,leftover===undefined?/程序可能还在跑，还没确认清理干净/:/2 个程序还在跑、认不出归属/);
  const step=recycleCleanupUserStep(cleanupProcesses);
  assert.ok(status.status_text.endsWith(step));
  assert.doesNotMatch(step,/nxbridge doctor|结束它们/);
  if(cleanupProcesses)assert.match(step,/PID 200.*generation-200.*PID 300.*generation-300/);
  now+=299999;await f.control.advance(f.peer);
  assert.equal(f.delivery.peek(f.pair.id,f.sender.id).some(n=>n.kind?.startsWith('codex_recycle_held:')),false);
  now+=5001;await f.control.advance(f.peer);
  const notices=f.delivery.peek(f.pair.id,f.sender.id).filter(notice=>notice.kind?.startsWith('codex_recycle_held:'));
  assert.equal(notices.length,1);
  assert.equal(notices[0]!.wake,false);assert.equal(notices[0]!.wakeWhenIdle,undefined);
  assert.match(notices[0]!.message,leftover===undefined?/processes it started may still be running \(not confirmed gone\)/:/2 processes it started are still running and unattested/);
  assert.ok(notices[0]!.message.includes(step));
  assert.deepEqual(f.effects,{stops:1,launches:0,subscriptions:0});
  const old=f.recovery.get(f.peer.id)!,stage=old.recycle;
  assert.ok(stage?.phase==='held'&&stage.paused?.phase==='stopped');

  delete stage.paused.drainUntil;f.store.setSetting('managedRecovery:'+f.peer.id,old);f.store.deactivate(f.peer.id);
  f.retireHook();f.reopenControl(true);await f.control.advance(f.peer);
  assert.equal(f.recovery.get(f.peer.id)?.recycle?.phase,'ready');
  assert.equal(f.delivery.peek(f.pair.id,f.sender.id).some(notice=>notice.kind?.startsWith('codex_recycle_held:')),false);
  assert.deepEqual(f.effects,{stops:1,launches:1,subscriptions:1});
});

test('普通接续从长输出之前找回持久回执，只通知一次仍未确认的原消息',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  const input=f.store.accept(f.pair,f.sender,'结果不明的原任务','uncertain');
  f.store.claim(input.id);f.store.transition(input.id,'unknown');
  const arrived=f.store.accept(f.pair,f.sender,'持久历史能证明已送达的原任务','arrived');
  f.store.claim(arrived.id);f.store.transition(arrived.id,'unknown');
  f.loseAck();assert.equal(await f.control.advance(f.peer),false);
  const handed=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(handed?.phase==='handback'&&handed.attempt.ledger.uncertain[0]?.id===input.id);
  assert.equal(f.store.endpoint(f.peer.id)?.runtimeId,f.fresh.runtimeId);
  assert.deepEqual(f.store.setting<{profileSource:unknown}>('managedLaunchProof:'+f.peer.id)?.profileSource,{kind:'captured',sessionId:'replacement-launch-window'});
  assert.equal(f.control.fenced(f.peer.id),false);assert.deepEqual(f.notices('result'),[]);
  const timestamp=new Date(now).toISOString();
  const later=JSON.stringify({timestamp,type:'event_msg',payload:{type:'agent_reasoning',text:'x'.repeat(1024)}})+'\n';
  writeFileSync(f.rollout,[
    {type:'session_meta',payload:{id:f.peer.sessionId}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'receipt-turn'}},
    {type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:'receipt-call'}},
    {type:'response_item',payload:{type:'function_call_output',call_id:'receipt-call',output:JSON.stringify({messages:[{message_id:arrived.id}]})}},
  ].map(row=>JSON.stringify({timestamp,...row})).join('\n')+'\n'+later.repeat(9500)+'{"type":','utf8');
  now+=5001;f.installBaseSubscription();await f.control.advance(f.store.peer(f.peer.id));
  now+=5001;await f.control.advance(f.store.peer(f.peer.id));
  const result=f.notices('result');assert.equal(result.length,1);assert.deepEqual(result[0]?.affectedMessageIds,[input.id]);
  assert.equal(f.store.message(input.id).state,'unknown');
  assert.equal(f.store.message(arrived.id).state,'contextObserved');
  assert.deepEqual(f.effects,{stops:1,launches:1,subscriptions:0});
});

test('普通接续在原替代代次退出后启用另一代次，按原尝试完成结果',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  f.loseAck();await f.control.advance(f.peer);
  const handback=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(handback?.phase==='handback');
  const prior=f.store.endpoint(f.peer.id)!,runtimeId=randomUUID();
  f.store.deactivate(f.peer.id,prior.epoch);
  f.store.saveEndpoint({...prior,runtimeId,epoch:runtimeId,pid:333,procStart:'ordinary-replacement',address:'ws://127.0.0.1:12347'});
  f.installBaseSubscription();
  now+=5001;await f.control.advance(f.store.peer(f.peer.id));
  assert.equal(f.recovery.get(f.peer.id)?.recycle?.phase,'handback');
  f.exitFirstReplacement();
  now+=5001;await f.control.advance(f.store.peer(f.peer.id));
  const ready=f.recovery.get(f.peer.id)?.recycle;
  assert.ok(ready?.phase==='ready'&&ready.fresh.runtimeId===runtimeId&&ready.attempt.id===handback.attempt.id);
  assert.equal(f.notices('result').length,1);
  assert.deepEqual(f.effects,{stops:1,launches:1,subscriptions:0});
});

for(const change of ['接管','关闭','解除配对'] as const)test(`已完成的回收遇到${change}时不改写成功结果`,async t=>{
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  await f.control.advance(f.peer);
  const results=()=>f.store.events().filter(row=>row.type==='codex.recycle.ready'),before=results();
  assert.equal(before.length,1);assert.equal(f.notices('result').length,1);
  assert.deepEqual(recycleFeedback(f.store,f.sender.id),[],'自动恢复且无需处理时不弹窗');
  if(change==='接管')f.store.updatePeer(f.peer.id,{owner:'user'});
  if(change==='关闭')f.store.updatePeer(f.peer.id,{enabled:false});
  if(change==='解除配对')f.store.unpair(f.pair.id);
  f.control.reconcileAuthority(f.store.peer(f.peer.id));
  assert.equal(f.recovery.get(f.peer.id)?.state,'closed');
  assert.deepEqual(results(),before);
  assert.equal(f.delivery.peek(f.pair.id,f.sender.id).some(notice=>notice.kind?.startsWith('codex_recycle_authority_lost:')),false);
});

for(const {reason,by,work} of [
  {reason:'仅观测到未知进程',by:'partner',work:{activeTurnIds:[],progress:'unknown',roles:['conhost.exe'],unresolved:[]}},
  {reason:'原生工作证据缺失',by:'user',work:{activeTurnIds:[],progress:'unknown',roles:[],unresolved:['native_work_unavailable']}},
] satisfies {reason:string;by:'partner'|'user';work:CodexRecycleWork}[])test(`${reason}时，决策和结果都保留工作状态的不确定性`,async t=>{
  const beforeWork=by==='partner'?{...work,activeTurnIds:['prior-active'],roles:[]}:work;
  const {store,peer,sender,pair,recovery,delivery,control,effects,setWork,notices,advanceStable}=recycleFixture(t,beforeWork);
  await advanceStable();
  if(by==='partner'){
    const before=recovery.get(peer.id)!;
    assert.ok(before.recycle?.phase==='awaiting_partner');
    const stale={incidentId:before.id,evidenceRevision:before.recycle.basis.decision.revision,reason:'同意中断先前确认的活动轮次。'};
    setWork(work);
    await advanceStable(stale);
    const explanation=control.acceptanceText(peer,before,stale);
    assert.ok(explanation);
    assert.match(explanation,/not applied:.*no active turn seen/i);
    assert.doesNotMatch(explanation,/a different turn is running/i);
  }
  const incident=recovery.get(peer.id)!,decision=incident.recycle;
  assert.ok(decision?.phase==='awaiting_partner');
  const offer=notices('decision')[0];
  assert.ok(offer);
  assert.match(offer.message,/no active turn seen.*may cut/i);
  assert.doesNotMatch(offer.message,/cuts the running turn|nothing running is lost/i);
  const status=control.summary(peer,incident) as {status_text:string};
  assert.match(status.status_text,/没法确认它已经停下/);
  assert.equal(effects.stops,0);
  const busySender=by==='user';
  store.updatePeer(sender.id,{state:busySender?'busy':'ready'});
  await control.advance(peer,{incidentId:incident.id,evidenceRevision:decision.basis.decision.revision,by,reason:'同意可能损失未核验的工作。',
    ...(by==='partner'?{requester:{memberId:sender.id,sessionId:sender.sessionId!,membershipId:store.cooperationFor(sender.id)!.membershipId}}:{})});
  assert.equal(recovery.get(peer.id)?.recycle?.phase,'ready');
  const result=notices('result')[0];
  assert.ok(result);
  assert.doesNotMatch(result.message,/Its running turn was cut|nothing was cut|Cut work still needed/i);
  assert.match(result.message,/No active turn seen, but unconfirmed work may have been cut/);
  const userLine=(store.events().find(row=>row.type==='codex.recycle.ready')?.data as {userLine?:string})?.userLine;
  assert.ok(userLine);
  assert.doesNotMatch(userLine,/那一轮中断了|当时没在干活|程序在跑/);
  assert.match(userLine,/如果当时还有工作在跑，可能被一起中断了/);
  assert.deepEqual(recycleFeedback(store,sender.id).map(row=>row.toast?.line),by==='user'?[userLine]:[]);
  assert.equal(result.wake,!busySender);
  assert.notEqual(result.consumesNoticeCredit,false);
  assert.deepEqual(result.affectedMessageIds,[]);
  if(busySender){
    store.updatePeer(sender.id,{state:'ready'});
    delivery.promoteIdleNotices(pair.id,sender.id);delivery.promoteIdleNotices(pair.id,sender.id);
    assert.deepEqual(notices('result').map(notice=>({id:notice.id,wake:notice.wake})),[{id:result.id,wake:true}]);
  }
  assert.deepEqual(effects,{stops:1,launches:1,subscriptions:1});
});

test('确认空闲时自动恢复只告知；确认轮次中断时即使没有未确认消息也唤醒空闲发送方',async t=>{
  const idle=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  await idle.control.advance(idle.peer);
  assert.equal(idle.recovery.get(idle.peer.id)?.recycle?.phase,'ready');
  assert.equal(idle.notices('decision').length,0);
  const passive=idle.notices('result')[0];
  assert.ok(passive);
  assert.equal(passive.wake,false);
  assert.equal(passive.consumesNoticeCredit,false);
  assert.match(passive.message,/It was idle; nothing was cut/);

  const active=recycleFixture(t,{activeTurnIds:['observed'],progress:'unknown',roles:[],unresolved:[]});
  await active.advanceStable();
  const incident=active.recovery.get(active.peer.id)!,decision=incident.recycle;
  assert.ok(decision?.phase==='awaiting_partner');
  assert.match(active.notices('decision')[0]!.message,/running turn/);
  await active.control.advance(active.peer,{incidentId:incident.id,evidenceRevision:decision.basis.decision.revision,reason:'同意中断已确认的活动轮次。'});
  const wake=active.notices('result')[0];
  assert.ok(wake);
  assert.equal(wake.wake,true);
  assert.deepEqual(wake.affectedMessageIds,[]);
  assert.match(wake.message,/running turn was cut/);
});

test('订阅丢失时有积压但工作持续推进，跳过回收并撤销旧提醒',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const work:CodexRecycleWork={activeTurnIds:['turn'],progress:'unknown',lastProgressAt:now,roles:[],unresolved:[]};
  const f=recycleFixture(t,work,'busy_unleased');
  f.reopenControl(true);
  f.store.accept(f.pair,f.sender,'等待自动接回','held');
  await f.advanceStable();
  assert.equal(f.recovery.get(f.peer.id),undefined);
  now+=14*60000;await f.advanceStable();
  assert.equal(f.notices('decision').length,0);
  now+=61000;await f.advanceStable();
  const incident=f.recovery.get(f.peer.id)!;
  assert.ok(incident.recycle?.phase==='awaiting_partner');
  assert.equal(f.notices('decision').length,1);
  f.setWork({...work,lastProgressAt:now});
  const acceptance={incidentId:incident.id,evidenceRevision:incident.recycle.basis.decision.revision,reason:'过时的回收意见'};
  let resumed=false;
  await f.control.advance(f.peer,acceptance,()=>{resumed=true;});
  assert.match(f.control.acceptanceText(f.peer,incident,acceptance,resumed)!,/progress/);
  assert.equal(f.notices('decision').length,0);
  assert.equal(f.recovery.get(f.peer.id)?.recycle,undefined);
  assert.equal(f.effects.stops,0);
});

test('普通重连时只有活动轮次和安全待投递消息同时存在才提供回收选项',async t=>{
  const uncertain:CodexRecycleWork={activeTurnIds:[],progress:'unknown',roles:['tool'],unresolved:[]};
  const active:CodexRecycleWork={activeTurnIds:['turn'],progress:'stalled',roles:[],unresolved:[]};
  const unobserved=recycleFixture(t,uncertain,true);
  unobserved.store.accept(unobserved.pair,unobserved.sender,'安全待投递消息','held');
  assert.equal(await unobserved.control.advance(unobserved.peer),false);
  assert.equal(unobserved.notices('decision').length,0);
  assert.equal(unobserved.recovery.get(unobserved.peer.id),undefined);

  const {store,peer,sender,pair,recovery,control,effects,notices,advanceStable}=recycleFixture(t,active,true);
  const unknown=store.accept(pair,sender,'送达结果不明','unknown');
  store.claim(unknown.id);store.transition(unknown.id,'unknown');
  const held=store.accept(pair,sender,'安全待投递消息','held');
  await advanceStable();
  const incident=recovery.get(peer.id)!;
  assert.ok(incident.recycle?.phase==='awaiting_partner');
  assert.equal(notices('decision').length,1);
  store.transition(held.id,'contextObserved');
  const acceptance={incidentId:incident.id,evidenceRevision:incident.recycle.basis.decision.revision,reason:'同意回收。'};
  assert.equal(await control.advance(peer,acceptance),false);
  assert.equal(recovery.get(peer.id)?.recycle,undefined);
  assert.equal(recovery.lastRecycle(peer.id),undefined);
  assert.equal(notices('decision').length,0);
  assert.match(control.acceptanceText(peer,incident,acceptance)??'',/No recycle was performed/);
  assert.deepEqual(effects,{stops:0,launches:0,subscriptions:0});
  assert.equal(store.message(unknown.id).state,'unknown');
});

for(const opened of [false,true])for(const loss of ['停用后恢复','换组后恢复','短暂暂停'] as const)
test(`卸载取证期间${loss}不沿用旧资格或创建等待事故：${opened}`,async t=>{
  const f=recycleFixture(t,{activeTurnIds:['work'],progress:'stalled',roles:[],unresolved:[]},true);
  const key='codexRecycleCandidate:'+f.peer.id;
  f.store.accept(f.pair,f.sender,'安全待投递消息','held');
  if(opened){await f.control.advance(f.peer);f.reopenControl();}
  const original=f.recovery.get(f.peer.id);
  assert.equal(original?.recycle?.phase,opened?'observing':undefined);

  f.observeHook(()=>{
    if(loss==='停用后恢复')throw new BridgeError('member_disabled','成员已停用');
    if(loss==='换组后恢复')throw new RuntimeRecoveryHold('session_changed','房间成员资格已改变');
    throw Object.assign(new BridgeError('incident_changed','配对已暂停'),{suspend:'pair_paused'});
  });
  await f.control.advance(f.peer);
  const current=f.recovery.get(f.peer.id);
  assert.equal(current?.id,original?.id);
  assert.equal(current?.detached===true,opened&&loss!=='短暂暂停');
  assert.equal(current?.recycle?.phase,original?.recycle?.phase);
  assert.equal(!!f.store.setting(key),loss==='短暂暂停');
  assert.deepEqual(f.effects,{stops:0,launches:0,subscriptions:0});
});

test('旧候选取证期间换代并撤权时保留新一代的候选',async t=>{
  const f=recycleFixture(t,{activeTurnIds:['work'],progress:'stalled',roles:[],unresolved:[]},true);
  f.observeHook(()=>{
    f.installReplacement(true);
    assert.equal(f.control.noteHold(f.peer,f.hold),true);
    throw new BridgeError('member_disabled','原成员已停用');
  });
  await f.control.advance(f.peer);
  assert.equal(f.recovery.get(f.peer.id),undefined);
  assert.equal(f.store.setting<{runtimeId:string}>('codexRecycleCandidate:'+f.peer.id)?.runtimeId,f.fresh.runtimeId);
});

for(const opened of [false,true])test(`卸载取证期间失去接管权限后不会重新开启回收事故：${opened}`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const work:CodexRecycleWork={activeTurnIds:['work'],progress:'stalled',roles:[],unresolved:[]};
  const f=recycleFixture(t,work,true),key='codexRecycleCandidate:'+f.peer.id;
  f.store.accept(f.pair,f.sender,'安全待投递消息','held');
  if(opened)await f.control.advance(f.peer);
  const original=f.recovery.get(f.peer.id)?.id;
  let probes=0;
  f.observeHook(()=>{
    probes++;
    assert.equal(f.control.pending(),true);
    f.store.updatePeer(f.peer.id,{owner:'user'});
  });
  for(let tick=0;tick<15;tick++){
    now+=5001;
    if(tick===5)f.reopenControl(true);
    assert.equal(await f.control.advance(f.peer),false);
  }
  assert.equal(probes,1);
  assert.equal(f.control.pending(),false);
  assert.equal(f.store.setting(key),undefined);
  assert.equal(f.recovery.get(f.peer.id)?.id,original);
  assert.equal(f.recovery.get(f.peer.id)?.state,opened?'closed':undefined);
  assert.equal(f.delivery.peek(f.pair.id,f.sender.id).filter(notice=>notice.kind==='codex_recycle_authority_lost:'+f.peer.id).length,opened?1:0);
  assert.deepEqual(f.effects,{stops:0,launches:0,subscriptions:0});
});

test('回收结清允许已送达记录被留存清理，保留传输结果不明的原消息',async t=>{
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  const delivered=f.store.accept(f.pair,f.sender,'已完成后可清理','delivered');
  const unknown=f.store.accept(f.pair,f.sender,'传输结果不明','uncertain');
  f.store.claim(unknown.id);f.store.transition(unknown.id,'unknown');
  f.signalHook(()=>{
    const stop=f.recovery.get(f.peer.id)?.recycle;
    assert.equal(stop?.phase,'stop_requested');
    assert.equal(stop.signal,'possibly_submitted');
    assert.equal(stop.attempt.interruptScope,codexInputScope(f.store,f.peer,f.store.endpoint(f.peer.id)!));
    f.store.transition(delivered.id,'contextObserved');
    f.store.maintain({maxMessages:0});
    assert.throws(()=>f.store.message(delivered.id),{code:'message_missing'});
  });
  await f.control.advance(f.peer);
  const ready=f.recovery.get(f.peer.id)?.recycle;
  assert.equal(ready?.phase,'ready');
  assert.ok(ready.finalized);
  assert.deepEqual(ready.attempt.ledger.held,[delivered.id]);
  assert.equal(f.store.getMessage(delivered.id),undefined);
  assert.deepEqual(f.store.messagesFor(f.pair.id).map(message=>[message.id,message.state]),[[unknown.id,'unknown']]);
  assert.deepEqual(f.notices('result')[0]?.affectedMessageIds,[unknown.id]);
  assert.deepEqual(f.effects,{stops:1,launches:1,subscriptions:1});
});

test('候选原代次在首次取证前已退出时让普通恢复接手',async t=>{
  const f=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  f.exitBeforeObserve();
  assert.equal(await f.control.advance(f.peer),false);
  const incident=f.recovery.get(f.peer.id)!;
  assert.equal(incident.recycle,undefined);assert.equal(f.recovery.due(incident),true);
  assert.equal(f.recovery.lastRecycle(f.peer.id),undefined);
  assert.deepEqual(f.effects,{stops:0,launches:0,subscriptions:0});
});

test('原生卸载超期后仍使用当前未知工作证据，后续轮询保留有效的回收选项',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const {peer,recovery,control,effects,setWork,notices}=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]},true);
  for(let tick=0;tick<13;tick++){
    assert.equal(await control.advance(peer),false);
    assert.equal(recovery.get(peer.id),undefined,'空闲观察轮询期间没有回收事故');
    now+=5001;
  }
  setWork({activeTurnIds:[],progress:'unknown',roles:['tool'],unresolved:[]});
  await control.advance(peer);
  now+=5001;
  await control.advance(peer);
  const first=recovery.get(peer.id)!;
  assert.ok(first.recycle?.phase==='awaiting_partner');
  assert.equal(first.recycle.trigger,'loaded_unleased_expired');
  assert.match(notices('decision')[0]!.message,/didn't unload when expected/);
  now+=5001;
  await control.advance(peer);
  const next=recovery.get(peer.id)!;
  assert.ok(next.recycle?.phase==='awaiting_partner');
  assert.equal(next.recycle.basis.decision.revision,first.recycle.basis.decision.revision);
  assert.equal(notices('decision').length,1);
  const offer=control.summary(peer,next)!;
  assert.equal(offer.action,'recycle');assert.equal(offer.target_member_id,peer.id);
  assert.equal(offer.incident_id,next.id);assert.equal(offer.evidence_revision,next.recycle.basis.decision.revision);
  await control.advance(peer,{incidentId:offer.incident_id!,evidenceRevision:offer.evidence_revision!,reason:'接受可能中断未确认的工作。'});
  assert.equal(recovery.get(peer.id)?.recycle?.phase,'ready');
  assert.deepEqual(effects,{stops:1,launches:1,subscriptions:1});
});

test('预检时原生权限要求人工处理，释放打开窗口所需的生命周期栅栏',async t=>{
  const {store,peer,recovery,control,effects,observeHook,advanceStable}=recycleFixture(t,{activeTurnIds:['work'],progress:'stalled',roles:[],unresolved:[]});
  await advanceStable();
  const incident=recovery.get(peer.id)!;
  assert.ok(incident.recycle?.phase==='awaiting_partner');
  const acceptance={incidentId:incident.id,evidenceRevision:incident.recycle.basis.decision.revision,reason:'同意回收。'};
  observeHook(()=>{
    if(recovery.get(peer.id)?.recycle?.phase==='preflight')store.updatePeer(peer.id,{state:'needsHuman'});
  });
  assert.equal(await control.advance(peer,acceptance),true);
  assert.equal(control.fenced(peer.id),false);
  assert.doesNotThrow(()=>control.requireUnfenced(peer.id));
  assert.equal(recovery.lastRecycle(peer.id),undefined);
  assert.deepEqual(effects,{stops:0,launches:0,subscriptions:0});
});

test('停止意图登记后出现人工审批，不消耗额度并允许打开窗口',async t=>{
  const {store,peer,recovery,control,effects,holderHook}=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  holderHook(()=>{
    const stage=recovery.get(peer.id)?.recycle;
    assert.ok(stage?.phase==='stop_requested'&&stage.signal==='unsubmitted');
    store.updatePeer(peer.id,{state:'needsHuman'});
  });
  await control.advance(peer);
  const incident=recovery.get(peer.id)!;
  const stage=incident.recycle;
  assert.ok(stage?.phase==='observing');
  assert.equal(control.fenced(peer.id),false);
  assert.doesNotThrow(()=>control.requireUnfenced(peer.id));
  assert.equal(recovery.lastRecycle(peer.id),undefined);
  assert.deepEqual(effects,{stops:0,launches:0,subscriptions:0});
});

test('停止信号可能已经提交时暂停，人工审批结束后只核对旧代次',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const {store,peer,recovery,control,effects,signalHook}=recycleFixture(t,{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]});
  signalHook(()=>{
    store.updatePeer(peer.id,{state:'needsHuman'});
    throw new Error('原生停止结果不明');
  });
  await control.advance(peer);
  assert.throws(()=>control.requireUnfenced(peer.id),{code:'restart_in_progress'});
  now+=15000;
  await control.advance(store.peer(peer.id));
  assert.throws(()=>control.requireUnfenced(peer.id),{code:'restart_in_progress'});
  now+=5001;store.updatePeer(peer.id,{state:'ready'});await control.advance(store.peer(peer.id));
  assert.doesNotThrow(()=>control.requireUnfenced(peer.id));
  const stage=recovery.get(peer.id)?.recycle;
  assert.ok(stage?.phase==='held'&&stage.code==='codex_recycle_stop_deadline');
  assert.match(stage.reason,/原进程仍在运行/);
  assert.equal(recovery.lastRecycle(peer.id),now-20001);
  assert.deepEqual(effects,{stops:1,launches:0,subscriptions:0});
});
