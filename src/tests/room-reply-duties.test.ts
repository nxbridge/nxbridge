import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {encodePeerMessage} from '../hosts/claude/claude-inbox.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {mod,type ModExecution} from '../integration/mod/mod-control.js';
import type {NativeInbound,Peer} from '../types.js';
import {atomicJson} from '../shared/files.js';
import {fixture} from './support/broker-fixture.js';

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

    await delay(5);
    record.sessionId='successor';
    await mod({operation:'register',sessionId:record.sessionId,inbox:address,mod_version:'fixture'},execution);
    const current=f.store.endpoint(f.c.id)!;
    assert.equal(current.nativeInbound?.policy,'accept');
    assert.equal(current.nativeInbound?.observedAt,policyObservedAt);
    assert.notEqual(f.store.bindings.current(f.c.id)?.epoch,previousBinding.epoch);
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
