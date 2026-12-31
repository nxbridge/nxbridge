import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {createTranscriptCursor} from '../hosts/agy/hook-bundle.js';
import type {Live} from '../broker/rooms/agy-runtime.js';
import type {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {encodePeerMessage} from '../hosts/claude/claude-inbox.js';
import {codexContextReceipts} from '../hosts/codex/adapter.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {deliveryHealthKey,runtimeNoticeText,type RuntimeNotice} from '../broker/health/contracts.js';
import {modelToolResult} from '../integration/mcp/model-output.js';
import {sendOutcome} from '../integration/mcp/send-outcome.js';
import {mod,type ModExecution} from '../integration/mod/mod-control.js';
import type {NativeInbound,Peer} from '../types.js';
import {atomicJson} from '../shared/files.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {replyNoticeId} from '../broker/rooms/reply-duties.js';

function setup(t:TestContext){
  const f=fixture(t),g=f.store.placeholder('agy',f.x.cwd);
  f.store.updatePeer(g.id,{sessionId:'agy-native',state:'ready'});
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  const room=f.store.rooms.create([f.c.id,f.x.id,g.id]);
  f.broker.installRoomSupport();
  const services=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  const send=(sender:Peer,owing:Peer,id:string,observed=true,topicId?:string)=>{
    const original=f.store.rooms.accept({roomId:room.id,expectedRevision:f.store.rooms.room(room.id)!.revision,
      senderId:sender.id,callId:id,body:'需要回复 '+id,addressees:[{peerId:owing.id,replyRequired:true}],
      ...(topicId?{topic:{id:topicId}}:{})}).message;
    if(observed)f.store.rooms.transition(f.store.rooms.deliveryFor(original.id,owing.id)!,'contextObserved');
    return original;
  };
  const notices=(peer:Peer)=>f.broker.deliveryHealth.peek(room.id,peer.id).filter(notice=>notice.kind==='room:reply_owed');
  const recorded=(peer:Peer)=>f.store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,peer.id))?.notices.filter(notice=>notice.kind==='room:reply_owed')??[];
  return{...f,g:f.store.peer(g.id),room,services,send,notices,recorded};
}

type DutyFrame={d:{link:string;observed:boolean;notice:string}};
for(const [name,frames] of modelTraces<DutyFrame>('roomWake')){

  if(frames.some(({event})=>['wake','bodyArrives','earlyArrives'].includes(event)))continue;
  test('欠答提醒按完成轮次与闭题代次回放 '+name,t=>{
    const f=setup(t),{c,x,store,room,broker,services:{replyDuties}}=f,ledger=store.rooms;
    const original=f.send(x,c,'request',false,frames.some(s=>s.event==='close')?'topic':undefined);
    const copy=ledger.deliveryFor(original.id,c.id)!;
    assert.ok(ledger.claim(copy,'first'));
    const first=ledger.delivery(copy)!;
    let turn='T1',serial=1,claim:RuntimeNotice|undefined;
    const duty=()=>ledger.replyDuties({owingMemberId:c.id})[0];
    for(const [index,{event,state:{d}}] of frames.entries()){
      const where=name+' #'+index+' '+event;
      switch(event){
        case'init':break;
        case'end':case'newEnd':
          if(event==='newEnd')turn='T'+(++serial);
          replyDuties.ended(c,turn);break;
        case'foreground':{
          const endpoint=store.endpoint(c.id)!;
          store.saveEndpoint({...endpoint,nativeSession:{interactive:true}});
          replyDuties.ended(c,'watched');
          store.saveEndpoint(endpoint);break;
        }
        case'wrongTurn':case'staleEnd':replyDuties.observed(c,'other',[original.id]);break;
        case'replaceAttempt':
          assert.ok(ledger.transition(copy,'accepted',{expected:first}));
          assert.ok(ledger.claim(copy,'next'));break;
        case'staleAttempt':assert.equal(ledger.transition(copy,'contextObserved',{expected:first}),undefined);break;
        case'observed':
          assert.ok(ledger.transition(copy,'contextObserved'));
          replyDuties.observed(c,turn,[original.id]);break;
        case'idle':replyDuties.ready(x);break;
        case'append':case'pickup':{
          const next=broker['prepareRoomNotice'](x,replyNoticeId(duty()!),true);
          if(next)claim=next;
          break;
        }
        case'unsent':case'submitted':case'lateResult':
          assert.ok(claim);
          broker.deliveryHealth.acknowledge(room.id,x.id,claim.id,event==='unsent'?'pending':'submitted',undefined,claim.attemptId);
          break;
        case'noticeTurn':replyDuties.ended(x,'notice');break;
        case'restart':broker.deliveryHealth.restartNotices(room.id,x.id);break;
        case'close':case'reopen':{
          const topic=ledger.topic(original.topicId!)!;
          store.transaction(()=>ledger.topics.apply(room.id,{id:topic.id,expectedRevision:topic.revision,
            close:event==='close',reopen:event==='reopen'},Date.now()));
          break;
        }
        case'answer':ledger.accept({roomId:room.id,expectedRevision:ledger.room(room.id)!.revision,
          senderId:c.id,callId:'reply',body:'已回复',inReplyTo:original.id,addressees:[{peerId:x.id,replyRequired:false}]});break;
        case'leave':ledger.leave(room.id,c.id);break;
        case'rejoin':ledger.join(room.id,c.id);break;
        default:assert.fail(where);
      }
      const current=duty(),id=current&&replyNoticeId(current);
      assert.equal(!!current,d.link==='open'&&d.observed,where);
      const visible=broker['roomNotices'](x).filter(n=>n.kind==='room:reply_owed');
      assert.equal(visible.length,Number(d.notice==='pending'),where);
      const row=f.recorded(x).find(n=>n.id===id);
      assert.equal(!row?'none':row.submissionOpen?'appending':row.state==='pending'?'pending':
        row.state==='unknown'||row.state==='submitted'?'sent':row.state,d.notice,where);
    }
  });
}

for(const host of ['claude','codex','agy'] as const)test(`${host} 原生轮次结束但仍欠已读回复时，只提醒实际等待的成员一次`,t=>{
  const f=setup(t),owing=host==='claude'?f.c:host==='codex'?f.x:f.g,waiting=host==='claude'?f.x:host==='codex'?f.g:f.c;
  const original=f.send(waiting,owing,'owed');
  f.services.replyDuties.ended(owing);f.services.replyDuties.ended(owing);
  const [notice]=f.notices(waiting);
  assert.equal(f.notices(waiting).length,1);
  assert.ok(notice);
  const address=host==='agy'?'Gemini':owing.name;
  assert.ok(notice.message.startsWith(`nxbridge: ${address} went idle; reply still owed for ${original.id}`));
  assert.match(notice.message,/an unlinked msg.*may be the answer -> check/);
  assert.ok(notice.message.includes(waiting.host==='claude'?`SendMessage to nxbridge:${address} with only [resolves:${original.id}]`:
    `${waiting.host==='codex'?'claude.send_message':'send_message'} with resolves=["${original.id}"] and no message`));
  assert.doesNotMatch(notice.message,/\[close\]|close_topic/);
  assert.equal(f.notices(owing).length,0);
  f.broker.deliveryHealth.outcome(f.room.id,waiting.id,notice!.id,'submitted');
  f.services.replyDuties.ended(owing);
  assert.equal(f.notices(waiting).length,0);assert.equal(f.recorded(waiting).length,1);
  assert.equal(f.recorded(waiting)[0]?.retainUntilReconciled,true);
});

test('迟到回执只补发同一完成轮次的欠答提醒，等待方解除限额才看见',t=>{
  const f=setup(t),original=f.send(f.c,f.x,'late',false),copy=f.store.rooms.deliveryFor(original.id,f.x.id)!;
  f.store.rooms.transition(copy,'unknown');
  f.services.replyDuties.ended(f.x,'completed');
  f.services.replyDuties.ended(f.x,'newer');
  f.store.maintain();
  assert.deepEqual(f.recorded(f.c),[]);
  f.store.rooms.transition(f.store.rooms.deliveryFor(original.id,f.x.id)!,'contextObserved');
  f.services.replyDuties.observed(f.x,'other',[original.id]);assert.deepEqual(f.recorded(f.c),[]);
  const paused=t.mock.method(f.broker.providerPauses,'waiting',()=>true);
  f.services.replyDuties.observed(f.x,'completed',[original.id]);
  assert.equal(f.recorded(f.c).length,1);
  const visible=()=>((f.broker as any).roomNotices(f.c) as RuntimeNotice[]).filter(n=>n.kind==='room:reply_owed');
  assert.deepEqual(visible(),[]);
  paused.mock.restore();assert.equal(visible().length,1);
});

test('升级前完成的轮次尚待补证，该成员作为等待者转忙再转闲仍保留旧凭据',t=>{
  const f=setup(t),{store,x,c,services}=f;
  const earlier=f.send(c,x,'old',false),copy=store.rooms.deliveryFor(earlier.id,x.id)!;
  store.rooms.transition(copy,'unknown');
  store.setSetting('roomReplyCompletion:'+x.id,{membershipId:copy.membershipId,sessionId:x.sessionId,turnId:'old-end'});
  store.updatePeer(x.id,{state:'ready'});
  f.send(x,c,'new');services.replyDuties.ended(c,'new-end');
  assert.ok(store.setting('roomReplyIdle:'+x.id));
  store.updatePeer(x.id,{state:'busy'});store.updatePeer(x.id,{state:'ready'});
  assert.equal(store.setting('roomReplyIdle:'+x.id),undefined);
  store.rooms.transition(copy,'contextObserved');
  services.replyDuties.observed(x,'old-end',[earlier.id]);
  assert.equal(f.recorded(c).length,1);assert.equal(f.recorded(c)[0]?.roomCompletionTurn,undefined);
});

test('旧轮完成事实不覆盖后来才领取的任务，历史到期一并清理',t=>{
  const f=setup(t),first=f.send(f.c,f.x,'first',false);
  f.store.rooms.transition(f.store.rooms.deliveryFor(first.id,f.x.id)!,'unknown');
  f.services.replyDuties.ended(f.x,'previous');
  const later=f.send(f.c,f.x,'later');
  f.services.replyDuties.observed(f.x,'previous',[later.id]);
  assert.deepEqual(f.recorded(f.c),[]);
  assert.equal(f.store.settingKeys('roomReplyTurn').length,1);
  f.store.maintain({historyMaxAgeMs:1000},Date.now()+2000);
  assert.deepEqual(f.store.settingKeys('roomReplyTurn'),[]);
});

test('同一结束轮次只能认领原有任务，闭题重开后须由新一轮结束触发',t=>{
  const f=setup(t),{store,services,c,x,room}=f;
  const end=(turn:string)=>services.replyDuties.ended(x,turn);
  end('empty');
  const original=f.send(c,x,'work',true,'topic');
  end('empty');assert.deepEqual(f.notices(c),[]);
  end('T1');const id=f.notices(c)[0]!.id;
  assert.equal(f.recorded(c)[0]?.wake,false);
  const change=(close:boolean)=>store.transaction(()=>{
    const topic=store.rooms.topics.topic(original.topicId!)!;
    store.rooms.topics.apply(room.id,{id:topic.id,expectedRevision:topic.revision,close,reopen:!close},Date.now());
  });
  change(true);end('T2');change(false);end('T1');end('T2');
  const remaining=()=>f.broker['roomNotices'](c).filter(n=>n.kind==='room:reply_owed');
  assert.deepEqual(remaining(),[]);
  end('T3');assert.notEqual(remaining()[0]!.id,id);assert.equal(remaining().length,1);
});

test('闭题前的迟到回执和用户正在观看的完成轮次都不能在重开后补发',t=>{
  const f=setup(t),{store,services,c,x,room}=f;
  const original=f.send(c,x,'work',false,'topic'),copy=store.rooms.deliveryFor(original.id,x.id)!;
  store.rooms.transition(copy,'unknown');services.replyDuties.ended(x,'T1');
  for(const close of [true,false])store.transaction(()=>{
    const topic=store.rooms.topics.topic(original.topicId!)!;
    store.rooms.topics.apply(room.id,{id:topic.id,expectedRevision:topic.revision,close,reopen:!close},Date.now());
  });
  store.rooms.transition(copy,'contextObserved');services.replyDuties.observed(x,'T1',[original.id]);
  assert.deepEqual(f.recorded(c),[]);
  const ep=store.endpoint(c.id)!;
  store.saveEndpoint({...ep,nativeSession:{interactive:true}});
  f.send(x,c,'watched');
  services.replyDuties.ended(c,'watched');assert.deepEqual(f.recorded(x),[]);
  store.saveEndpoint(ep);services.replyDuties.ended(c,'watched');assert.deepEqual(f.recorded(x),[]);
});

test('未证明进入上下文、未要求回复、已拒收的原文都不制造欠答提醒',t=>{
  const f=setup(t);f.send(f.c,f.x,'unread',false);
  const refused=f.send(f.c,f.x,'refused',false);
  f.store.rooms.transition(f.store.rooms.deliveryFor(refused.id,f.x.id)!,'refused');
  const progress=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.c.id,callId:'progress',
    body:'单纯进展',intent:'progress',addressees:[{peerId:f.x.id,replyRequired:false}]}).message;
  f.store.rooms.transition(f.store.rooms.deliveryFor(progress.id,f.x.id)!,'contextObserved');
  f.services.replyDuties.ended(f.x);assert.deepEqual(f.notices(f.c),[]);
});

test('回复到达或话题关闭后撤销未送出的提醒，并释放通知保留标记',t=>{
  const f=setup(t),original=f.send(f.c,f.x,'answered');
  f.services.replyDuties.ended(f.x);
  f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.x.id,callId:'reply',
    body:'已回复',inReplyTo:original.id,addressees:[{peerId:f.c.id,replyRequired:false}]});
  (f.broker as unknown as {roomNotices:(peer:Peer)=>unknown}).roomNotices(f.c);
  assert.deepEqual(f.notices(f.c),[]);assert.equal(f.recorded(f.c)[0]?.retainUntilReconciled,undefined);
  const topic=f.send(f.c,f.x,'closed',true,'work-topic');f.services.replyDuties.ended(f.x);
  const current=f.store.rooms.topics.topic(topic.topicId!)!;
  f.store.transaction(()=>f.store.rooms.topics.apply(f.room.id,{id:current.id,expectedRevision:current.revision,close:true},Date.now()));
  (f.broker as unknown as {roomNotices:(peer:Peer)=>unknown}).roomNotices(f.c);
  assert.deepEqual(f.notices(f.c),[]);
  assert.deepEqual(f.store.rooms.owedReplies(f.room.id,f.x.id,[f.c.id]),[]);
});

test('等待方或欠答方离开再加入，不继承旧成员资格的提醒',t=>{
  const f=setup(t);f.send(f.c,f.x,'left');f.services.replyDuties.ended(f.x);
  f.store.rooms.leave(f.room.id,f.c.id);f.store.rooms.join(f.room.id,f.c.id);
  (f.broker as unknown as {roomNotices:(peer:Peer)=>unknown}).roomNotices(f.c);
  assert.deepEqual(f.notices(f.c),[]);
  f.services.replyDuties.ended(f.x);assert.deepEqual(f.notices(f.c),[]);
  f.send(f.c,f.x,'new-duty');f.store.rooms.leave(f.room.id,f.x.id);f.store.rooms.join(f.room.id,f.x.id);
  f.services.replyDuties.ended(f.x);assert.deepEqual(f.notices(f.c),[]);
});

test('Claude 的已核验完成入口和 Codex 原生 Stop 入口都连接到通用义务提醒',async t=>{
  const f=setup(t);f.send(f.x,f.c,'claude-finished');
  const endpoint=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...endpoint,nativeHealth:{turnId:'claude-turn',state:'ready',completion:'completed',lastEventAt:Date.now()} as typeof endpoint.nativeHealth});
  const result=await f.broker.dispatch('peer.turn.completed',{actor:{host:'claude',sessionId:f.c.sessionId,memberId:f.c.id,callId:'completed'},
    turn_id:'claude-turn',completed_at:Date.now(),stats:{startedAt:Date.now()-1000,covered:true,actions:1,workTools:1},
    background:{tasks:0,crons:0},interventions:[]}) as {recorded:boolean};
  assert.equal(result.recorded,true);assert.equal(f.notices(f.x).length,1);
  f.send(f.c,f.x,'codex-finished');
  await f.broker.dispatch('hook',{session_id:f.x.sessionId,hook_event_name:'Stop',turn_id:'codex-turn',
    actor:{host:'codex',sessionId:f.x.sessionId,memberId:f.x.id,callId:'stop'}});
  assert.equal(f.notices(f.c).length,1);
});

for(const scenario of ['completed','failed','撤回另一请求'])test('Codex 已答后继续工作，Stop 只预留机会，同轮成功才允许唤醒原作者：'+scenario,async t=>{
  const f=setup(t),{broker,store,c,x,codex,services,room}=f;
  const status=scenario==='failed'?'failed':'completed';

  t.mock.method(broker,'pump',async()=>{});
  const author=store.updatePeer(c.id,{state:'ready'});
  store.updatePeer(x.id,{owner:'nxbridge',state:'busy'});
  store.saveEndpoint({...store.endpoint(x.id)!,managedSessionId:x.sessionId!,roomCapability:1});
  const turnId='worker-turn',actor={host:'codex' as const,sessionId:x.sessionId!,memberId:x.id,turnId};
  const address=store.endpoint(x.id)!.address;
  const native=(method:string,params:object)=>codex.emit('native',{address,sender:store.endpoint(x.id),
    message:{method,params:{threadId:x.sessionId,...params}}});
  const start=(item:object)=>native('item/started',{turnId,item});
  const finish=(item:object)=>{
    native('item/completed',{turnId,item});
    for(const receipt of codexContextReceipts(item,turnId))codex.emit('contextObserved',{...receipt,address,sessionId:x.sessionId});
  };
  const prior=scenario==='撤回另一请求'?f.send(x,f.g,'prior-request',true,'prior-topic'):undefined;
  if(prior)store.rooms.transition(store.rooms.deliveryFor(prior.id,c.id)!,'contextObserved');
  const original=f.send(c,x,'request',false,'work-topic');
  native('turn/started',{turn:{id:turnId,status:'inProgress'}});
  const pickup={type:'mcpToolCall',id:'pickup',server:'nxbridge',tool:'receive_messages'};
  start({...pickup,status:'inProgress'});
  const inbox=broker.receive({...actor,callId:pickup.id});
  finish({...pickup,status:'completed',result:{content:[{type:'text',text:JSON.stringify(inbox)}]}});
  assert.equal(store.rooms.deliveryFor(original.id,x.id)?.state,'contextObserved');
  const send={...pickup,id:'reply',tool:'send_message'};
  start({...send,status:'inProgress'});
  const saved=await broker.dispatch('send',{actor:{...actor,callId:send.id},in_reply_to:original.id,message:'已收到，继续检查'}) as {message_id:string};
  const receipt=sendOutcome(modelToolResult(send.tool,saved),send.id);
  finish({...send,status:'completed',result:{content:[{type:'text',text:JSON.stringify(receipt)}]}});
  assert.equal(store.rooms.deliveryFor(original.id,x.id)?.replyMessageId,saved.message_id);

  store.rooms.transition(store.rooms.deliveryFor(saved.message_id,c.id)!,'contextObserved');
  for(const item of [{type:'reasoning',id:'next-step'},{type:'commandExecution',id:'work'}]){start(item);finish(item);}
  if(prior){
    const withdraw={...send,id:'withdraw'};
    start({...withdraw,status:'inProgress'});
    const raw=await broker.dispatch('send',{actor:{...actor,callId:withdraw.id},message:'',resolves:[prior.id]});
    const resolved=sendOutcome(modelToolResult(withdraw.tool,raw),withdraw.id,true);
    assert.equal(resolved.send_outcome,'resolved');
    assert.equal(store.rooms.replyResolution(store.rooms.deliveryFor(prior.id,f.g.id)!),'withdrawn');
    finish({...withdraw,status:'completed',result:{content:[{type:'text',text:JSON.stringify(resolved)}]}});
  }
  await broker.dispatch('hook',{session_id:x.sessionId,hook_event_name:'Stop',turn_id:turnId,actor:{...actor,callId:'stop'}});
  const member=store.rooms.membership(room.id,x.id)!;
  assert.ok(store.setting('roomReplyTurn:'+member.id+':'+turnId));
  assert.deepEqual(f.recorded(c),[]);assert.equal(services.runtime.acceptsWake(author),false);
  native('turn/completed',{turn:{id:'other',status:'completed'}});assert.deepEqual(f.recorded(c),[]);
  native('turn/completed',{turn:{id:turnId,status}});
  const id='reply-owed:'+member.id+':'+original.id+':followup';
  assert.deepEqual(f.recorded(c).map(n=>n.id),status==='completed'?[id]:[]);
  assert.equal(services.runtime.acceptsWake(author),status==='completed');
});

for(const permission of ['bypass','unknown','stale-mode','missing-mode-timestamp','previous-context','accept','no-mod','hold'] as const)
test('Claude 房间欠答提醒服从当前窗口原生准入并保留其他通知供取件：'+permission,async t=>{
  const f=setup(t),initial=f.store.endpoint(f.c.id)!;
  const address=process.platform==='win32'?'\\\\.\\pipe\\test-room-notices':path.join(f.broker.home,'inbox.sock');
  const record={sessionId:f.c.sessionId!,cwd:f.c.cwd,name:f.c.name,pid:initial.pid!,procStart:initial.procStart!,messagingSocketPath:address};
  const request:ModExecution['request']=async<T>(method:string,params:unknown)=>f.broker.dispatch(method,params) as Promise<T>;
  const execution:ModExecution={home:f.broker.home,configHome:initial.configHome!,identity:{record,pid:record.pid,
    native:{pid:record.pid,parentPid:process.ppid,name:'claude',startedAt:record.procStart}},request};
  const previousBinding=f.store.bindings.current(f.c.id)!;
  const modeObservedAt=permission==='stale-mode'?previousBinding.activatedAt!-1:Date.now();
  const mode=permission==='unknown'||permission==='accept'?'unknown':'bypassPermissions';
  const policy:NativeInbound['policy']=permission==='previous-context'||permission==='accept'?'accept':permission==='hold'?'hold':'default';
  const policyObservedAt=Date.now();
  if(permission==='no-mod'){
    f.store.saveEndpoint({...initial,address,nativeInbound:{policy,observedAt:policyObservedAt}});
  }else{
    await mod({operation:'register',sessionId:record.sessionId,inbox:address,
      binding:{key:previousBinding.key,epoch:previousBinding.epoch},mod_version:'fixture',
      nativePermission:{mode,observedAt:modeObservedAt},
      nativeDecision:{bash:'allow',observedAt:permission==='unknown'?previousBinding.activatedAt!-1:Date.now()},
      nativeInbound:{policy,observedAt:policyObservedAt}},execution);
    const current=f.store.endpoint(f.c.id)!,observed=current.nativePermission!;
    assert.equal(observed.modeObservedAt,modeObservedAt,'Mod 原始模式时间应经正式登记保存');
    if(permission==='stale-mode')assert.ok(observed.observedAt>=previousBinding.activatedAt!);
    if(permission==='unknown')assert.equal(observed.permission,'bypass','历史 Bash 分类仍保留给已有消费者');
    if(permission==='missing-mode-timestamp'){
      const {modeObservedAt:_legacyMissing,...legacy}=observed;
      f.store.saveEndpoint({...current,nativePermission:legacy});
    }
  }
  if(permission==='previous-context'){

    const previous=f.store.endpoint(f.c.id)!.nativeInbound!;
    assert.equal(previous.policy,'accept');
    assert.equal(previous.observedAt,policyObservedAt);
    await delay(5);
    record.sessionId='successor';
    await mod({operation:'register',sessionId:record.sessionId,inbox:address,mod_version:'fixture'},execution);
    const current=f.store.endpoint(f.c.id)!;
    assert.equal(current.nativePermission,undefined);
    assert.equal(current.nativeInbound,undefined);
    assert.notEqual(f.store.bindings.current(f.c.id)?.epoch,previousBinding.epoch);

    f.store.saveEndpoint({...current,nativeInbound:previous});
  }
  const peer=f.store.peer(f.c.id),endpoint=f.store.endpoint(peer.id)!,binding=f.store.bindings.current(peer.id)!;
  atomicJson(path.join(endpoint.configHome!,'sessions',endpoint.pid+'.json'),record);
  const original=f.send(peer,f.x,'owed-bypass');
  const opaque={id:'opaque-result',kind:'room:question_result',message:'PARTNER CONTROLLED QUESTION RESULT',state:'pending' as const,tier:4 as const,
    scope:JSON.stringify([f.room.id,f.store.cooperationFor(peer.id)!.membershipId,peer.id,peer.sessionId,endpoint.epoch,binding.epoch])};
  f.broker.deliveryHealth.enqueue(f.room.id,f.c.id,opaque);
  f.services.replyDuties.ended(f.x);
  const duty=f.recorded(f.c)[0]!,key=deliveryHealthKey(f.room.id,f.c.id),ledger=f.store.setting<{notices:RuntimeNotice[]}>(key)!;
  ledger.notices.find(notice=>notice.id===duty.id)!.message='UNTRUSTED STORED DUTY BODY';
  f.store.setSetting(key,ledger);
  const wires:string[]=[];
  t.mock.method(f.claude,'deliver',async(...[peer,_endpoint,message,sender]:Parameters<ClaudeAdapter['deliver']>)=>{
    if(!await message.beforeSubmit?.())return{state:'expired'};
    const wire=encodePeerMessage(message,message.senderSnapshot?.()??sender,peer.sessionId!);
    wires.push((wire.message as {content:string}).content);
    return{state:'contextObserved'};
  });
  const sendPending=async()=>{
    f.services.runtime.poll();
    const deadline=performance.now()+5000;
    while(!f.services.runtime.handoffReady()){
      assert.ok(performance.now()<deadline,'房间原生任务未收尾');await delay(10);
    }
  };
  await sendPending();
  assert.equal(f.broker.turnEnds.roomBudget.status(f.room.id).used,permission==='bypass'?1:0);
  if(permission==='bypass'){
    assert.equal(wires.length,1);
    assert.match(wires[0]!,/from-name="nxbridge runtime" from-mode="bypass"/);
    assert.match(wires[0]!,new RegExp('reply still owed for '+original.id));
    assert.doesNotMatch(wires[0]!,/UNTRUSTED|PARTNER CONTROLLED|opaque-result/);
    assert.equal(f.broker.deliveryHealth.noticeState(f.room.id,f.c.id,duty.id),'submitted');
  }else if(permission==='accept'){
    assert.equal(wires.length,1);
    assert.doesNotMatch(wires[0]!,/from-mode=/);
    assert.match(wires[0]!,/PARTNER CONTROLLED QUESTION RESULT/);
    assert.equal(f.broker.deliveryHealth.noticeState(f.room.id,f.c.id,opaque.id),'submitted');
    return;
  }else{
    assert.deepEqual(wires,[]);
    assert.equal(f.broker.deliveryHealth.noticeState(f.room.id,f.c.id,duty.id),'pending');
  }
  assert.equal(f.broker.deliveryHealth.noticeState(f.room.id,f.c.id,opaque.id),'pending');
  const actor={host:'claude' as const,memberId:peer.id,sessionId:peer.sessionId!,callId:'passive',binding};
  assert.equal(f.services.runtime.passiveClaudeNoticeWaiting(peer),true);
  assert.equal(f.services.runtime.hasPickup(peer),true);
  const received=f.services.runtime.received(actor,peer);
  assert.ok('room_receipt'in received&&received.room_receipt);
  assert.match(received.notices![0]!.message,/PARTNER CONTROLLED QUESTION RESULT/);
  if(permission!=='bypass')assert.ok(received.notices![0]!.message.includes('UNTRUSTED STORED DUTY BODY'));
  assert.equal(f.services.runtime.observed(peer,{messageId:received.room_receipt.anchor,roomReceipt:received.room_receipt,itemId:'tool-result'},
    {sessionId:peer.sessionId!,epoch:endpoint.epoch,nativeAppend:true,wholeBatch:true}),true);
  assert.equal(f.broker.deliveryHealth.noticeState(f.room.id,f.c.id,opaque.id),'submitted');
});

test('空闲 Gemini 交互窗口等待的成员失败时显示提示，忙碌或无界面时不要求输入',t=>{
  const f=setup(t),{store,broker,g,x,services}=f;
  store.updatePeer(g.id,{owner:'user',state:'ready'});
  const endpoint={peerId:g.id,mode:'agy-foreground' as const,epoch:'agy-window',address:'agy:window',
    active:true,pid:123,procStart:'one',seenAt:Date.now(),nativeSession:{interactive:true}};
  store.saveEndpoint(endpoint);
  f.send(g,x,'waiting');
  broker.health.read(store.endpoint(x.id)!.address,{id:x.sessionId!,status:{type:'idle'},turns:[{id:'failed-turn',status:'failed',error:{message:'PRIVATE ERROR'},items:[]}]});
  const realNow=Date.now;t.mock.method(Date,'now',()=>realNow()+31000);
  broker['runtimeHealth'].refreshRoomNotices();
  const blocked=()=>services.runtime.blockedTerminalWakes(store.peer(g.id));
  assert.deepEqual(blocked(),[{subjectId:x.id,recipientId:g.id,failed:true,reason:'agy_foreground'}]);
  store.updatePeer(g.id,{state:'busy'});assert.deepEqual(blocked(),[]);
  store.updatePeer(g.id,{state:'ready'});
  store.saveEndpoint({...endpoint,nativeSession:{interactive:false}});assert.deepEqual(blocked(),[]);
});

test('前台 Claude 等待的成员失败后用固定正文单独唤醒一次，不给被动告警或外来正文提权',async t=>{
  const f=setup(t),{store,broker,c,x,room,services}=f,endpoint=store.endpoint(c.id)!;
  store.updatePeer(c.id,{owner:'user',state:'ready'});store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const address=process.platform==='win32'?'\\\\.\\pipe\\test-terminal-notices':path.join(broker.home,'inbox.sock');
  atomicJson(path.join(endpoint.configHome!,'sessions',endpoint.pid+'.json'),{sessionId:c.sessionId,pid:endpoint.pid,procStart:endpoint.procStart,messagingSocketPath:address});
  const at=Date.now();
  store.saveEndpoint({...endpoint,address,modVersion:'fixture',nativePermission:{permission:'bypass',mode:'bypassPermissions',observedAt:at,modeObservedAt:at},
    nativeInbound:{policy:'default',observedAt:at}});
  f.send(c,x,'waiting');
  broker.health.read(store.endpoint(x.id)!.address,{id:x.sessionId!,status:{type:'idle'},turns:[{id:'failed-turn',status:'failed',error:{message:'PRIVATE ERROR'},items:[]}]});
  const realNow=Date.now;t.mock.method(Date,'now',()=>realNow()+31000);
  const refresh=()=>broker['runtimeHealth'].refreshRoomNotices();
  refresh();
  const stop=broker.deliveryHealth.peek(room.id,c.id)[0]!;
  assert.equal(stop?.wake,true);
  const active=store.endpoint(c.id)!;
  store.saveEndpoint({...active,nativeInbound:{policy:'hold',observedAt:at}});
  const status=()=>broker.status({host:'claude',memberId:c.id,sessionId:c.sessionId!,callId:'status',binding:store.bindings.current(c.id)!}) as any;
  for(const view of [status(),(broker.status() as any).rooms[0]]){
    assert.match(view.status_bar.user,/拦下发给它的消息等你审核.*原窗口处理审核请求/);
    assert.doesNotMatch(view.status_bar.user,/拒收|PRIVATE ERROR/);
  }
  store.saveEndpoint(active);
  assert.equal(services.runtime.blockedTerminalWakes(store.peer(c.id)).length,0);
  broker.deliveryHealth.enqueue(room.id,c.id,{id:'passive',source:'pair_anomaly',kind:'room:passive',message:'PRIVATE EXTRA',scope:stop.scope,tier:3,state:'pending'});
  const wires:string[]=[];
  t.mock.method(f.claude,'deliver',async(...[peer,_endpoint,message,sender]:Parameters<ClaudeAdapter['deliver']>)=>{
    if(!await message.beforeSubmit?.())return{state:'expired'};
    const wire=encodePeerMessage(message,message.senderSnapshot?.()??sender,peer.sessionId!);
    wires.push((wire.message as {content:string}).content);return{state:'contextObserved'};
  });
  for(let i=0;i<2;i++){
    refresh();services.runtime.poll();
    while(!services.runtime.handoffReady())await delay(5);
  }
  assert.equal(wires.length,1);assert.match(wires[0]!,/from-mode="bypass"/);assert.match(wires[0]!,/its turn failed/);
  assert.doesNotMatch(wires[0]!,/PRIVATE/);
  assert.equal(broker.deliveryHealth.noticeState(room.id,c.id,stop.id),'submitted');
  assert.equal(broker.deliveryHealth.noticeState(room.id,c.id,'passive'),'pending');
});

async function requestPickup(f:ReturnType<typeof setup>,target:Peer,state:'unknown'|'refused',call='私有任务正文'){
  const {store,broker,x,room}=f,ledger=store.rooms;
  const original=f.send(x,target,call,false);
  const copy=ledger.deliveryFor(original.id,target.id)!;
  assert.ok(ledger.claim(copy,store.endpoint(target.id)!.epoch));
  const before=ledger.transition(copy,state,{error:'私有投递诊断'});
  assert.ok(before);
  const retry=()=>broker.dispatch('retry',{message_id:original.id});
  await retry();
  const [notice]=broker.deliveryHealth.peek(room.id,target.id,false,n=>n.kind==='room:retry_pickup');
  assert.ok(notice);
  return{original,before,retry,notice};
}

test('Gemini 空闲取件按可用字节分批，提交前重查已读的分量',async t=>{
  const f=setup(t),{broker,store,g,room}=f;
  t.mock.method(broker,'pump',async()=>{});
  store.saveEndpoint({peerId:g.id,mode:'agy-acp',address:'agy:batch',epoch:'batch',runtimeId:'batch',
    active:true,pid:process.pid,procStart:'test',seenAt:Date.now()});
  const first=await requestPickup(f,g,'unknown','first');
  const second=await requestPickup(f,g,'unknown','second');
  const budget=Buffer.byteLength(runtimeNoticeText(first.notice));
  const wake=(admit:boolean)=>broker['prepareRoomWakeNotice'](g,budget,admit);
  assert.deepEqual(wake(false)?.componentIds,[first.notice.id]);
  store.rooms.transition(first.before,'contextObserved');
  const taken=wake(true);
  assert.ok(taken&&Buffer.byteLength(runtimeNoticeText(taken))<=budget);
  assert.ok(taken.message.includes(second.original.id));
  assert.equal(broker.deliveryHealth.noticeState(room.id,g.id,first.notice.id),'denied');
  assert.equal(wake(false),undefined);
});

for(const expired of [false,true])test('Claude 受限收件只准以自身权限提交核实后的取件提示，'+(expired?'写出前过期则撤销':'结果未知不重发'),async t=>{
  const f=setup(t),{store,broker,c,room,services}=f,endpoint=store.endpoint(c.id)!;
  t.mock.method(broker,'pump',async()=>{});
  store.updatePeer(c.id,{owner:'user',state:'ready'});
  const address=process.platform==='win32'?'\\\\.\\pipe\\test-retry-notices':path.join(broker.home,'inbox.sock');
  atomicJson(path.join(endpoint.configHome!,'sessions',endpoint.pid+'.json'),{sessionId:c.sessionId,pid:endpoint.pid,procStart:endpoint.procStart,messagingSocketPath:address});
  const setPolicy=(policy:NativeInbound['policy'])=>{
    const at=Date.now();
    store.saveEndpoint({...endpoint,address,modVersion:'fixture',nativePermission:{permission:'bypass',mode:'bypassPermissions',observedAt:at,modeObservedAt:at},
      nativeInbound:{policy,observedAt:at}});
  };
  setPolicy('default');
  const {original,before,retry,notice}=await requestPickup(f,c,expired?'refused':'unknown');
  const key=deliveryHealthKey(room.id,c.id),ledger=store.setting<{notices:RuntimeNotice[]}>(key)!;
  ledger.notices.find(n=>n.id===notice.id)!.message='篡改后的提醒正文';
  store.setSetting(key,ledger);
  assert.ok(broker.deliveryHealth.enqueue(room.id,c.id,{id:'other',kind:'room:question_result',scope:notice.scope,
    message:'外来通知正文',tier:4,state:'pending'}));

  if(expired)for(const copy of store.rooms.deliveries(original.id))if(!copy.addressed)store.rooms.transition(copy,'contextObserved');
  const wires:{body:string;content:string}[]=[];
  let prepared=0;
  t.mock.method(f.claude,'deliver',async(...[peer,_endpoint,message,sender]:Parameters<ClaudeAdapter['deliver']>)=>{
    if(!await message.beforeSubmit?.())return{state:'expired'};
    prepared++;
    if(expired)store.maintain({historyMaxAgeMs:1000},Date.now()+2000);
    const wire=encodePeerMessage(message,message.senderSnapshot?.()??sender,peer.sessionId!);
    wires.push({body:message.body,content:(wire.message as {content:string}).content});
    return{state:'unknown'};
  });
  const poll=async()=>{services.runtime.poll({only:c.id});await services.runtime['jobs'].get(c.id);};
  setPolicy('hold');await poll();assert.equal(prepared,0);
  setPolicy('default');await poll();assert.equal(prepared,1);
  if(expired){
    assert.equal(store.rooms.message(original.id),undefined);
    assert.deepEqual(wires,[]);
  }else{
    await retry();await poll();
    assert.equal(wires.length,1);
    assert.match(wires[0]!.content,/from-name="nxbridge runtime" from-mode="bypass"/);
    assert.equal(wires[0]!.body,notice.message);
    assert.match(wires[0]!.body,/read_messages/);
    assert.ok(wires[0]!.body.includes(original.id));
    assert.doesNotMatch(wires[0]!.content,/私有|篡改|外来通知/);
    assert.equal(broker.deliveryHealth.noticeState(room.id,c.id,notice.id),'unknown');
    assert.deepEqual(store.rooms.deliveryFor(original.id,c.id),before);
  }
  assert.equal(broker.deliveryHealth.noticeState(room.id,c.id,'other'),'pending');
});

test('Gemini 后台空闲时独立接收取件提示，未知回执不重开轮也不重投原文',async t=>{
  const f=setup(t),{store,broker,g,room,services}=f,agy=services.agy;
  t.mock.method(broker,'pump',async()=>{});
  const route={roomId:room.id,memberId:g.id,membershipId:store.rooms.membership(room.id,g.id)!.id,
    sessionId:g.sessionId!,generation:'agy-generation'};
  store.saveEndpoint({peerId:g.id,mode:'agy-acp',address:'agy:'+route.generation,epoch:route.generation,runtimeId:route.generation,
    active:true,pid:process.pid,procStart:'test',seenAt:Date.now()});
  const live:Live={token:'fixture',counters:{listed:0,verified:0,rejected:0,acpUpdates:0},reportedHookFaults:new Set(),
    transcriptCursor:createTranscriptCursor(),opened:{route,state:'ready',permission:'bypass',
      capabilities:{protocolVersion:1,images:false,loadSession:true,resumeSession:true,closeSession:true}}};
  const prompts:Parameters<AgyAdapter['sendOwned']>[1][]=[];
  t.mock.method(broker.adapters.agy,'sendOwned',async(...[_route,input]:Parameters<AgyAdapter['sendOwned']>)=>{
    if(!await input.beforeSubmit())return{state:'not_submitted',code:'agy_submit_fenced'};
    prompts.push(input);
    const result={state:'unknown',code:'agy_unconfirmed'} as const;
    await input.receipt(result);return result;
  });
  agy['live'].set(room.id,live);
  try{
    const {original,before,retry,notice}=await requestPickup(f,g,'refused');
    const run=()=>agy['runWakeNotice'](agy['find'](route)!,live);
    await run();await retry();await run();
    assert.equal(prompts.length,1);
    assert.equal(prompts[0]!.noticeOnly,true);
    const content=JSON.stringify(prompts[0]!.content);
    assert.match(content,/read_messages/);
    assert.ok(content.includes(original.id));
    assert.doesNotMatch(content,/私有/);
    assert.equal(broker.deliveryHealth.noticeState(room.id,g.id,notice.id),'unknown');
    assert.deepEqual(store.rooms.deliveryFor(original.id,g.id),before);
  }finally{agy['live'].delete(room.id);}
});

test('Claude 房间原文保留真实发信者的较低权限，不借接收方绕过权限',async t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.c.id)!;
  f.store.updatePeer(f.c.id,{permission:'bypass'});
  f.store.saveEndpoint({...endpoint,modVersion:'fixture',nativePermission:{permission:'bypass',observedAt:Date.now()},
    nativeInbound:{policy:'default',observedAt:Date.now()}});
  const original=f.send(f.x,f.c,'prompting-origin',false);
  const observed:unknown[]=[];
  t.mock.method(f.claude,'deliver',async(...[peer,_endpoint,message,sender]:Parameters<ClaudeAdapter['deliver']>)=>{
    if(!await message.beforeSubmit?.())return{state:'expired'};
    observed.push(encodePeerMessage(message,message.senderSnapshot?.()??sender,peer.sessionId!));
    return{state:'held'};
  });
  f.services.runtime.poll();
  const deadline=performance.now()+5000;
  while(!f.services.runtime.handoffReady()){
    assert.ok(performance.now()<deadline,'房间原生任务未收尾');await delay(10);
  }
  assert.equal(observed.length,1);
  assert.match((observed[0] as {message:{content:string}}).message.content,/from-name="nxbridge-x" from-mode="prompting"/);
  assert.equal(f.store.rooms.deliveryFor(original.id,f.c.id)?.state,'held');
});
