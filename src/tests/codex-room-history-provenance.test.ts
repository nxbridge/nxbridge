import assert from 'node:assert/strict';
import test from 'node:test';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {codexContextReceipts} from '../hosts/codex/adapter.js';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

test('运行中恢复观察只结算持久回执，当前原生工具回调才能确定房间交办人',async t=>{
  const f=fixture(t),third=f.store.register(registration('claude','third'));
  f.broker.adapters.agy=new AgyAdapter(f.broker.home,{},async()=>{throw Error('本夹具不启动原生模型');});
  f.broker.installRoomSupport();
  const room=f.store.rooms.create([f.c.id,f.x.id,third.id]);
  const endpoint={...f.store.endpoint(f.x.id)!,runtimeId:'current-runtime'};
  f.store.saveEndpoint(endpoint);
  const actor={host:'codex' as const,memberId:f.x.id,sessionId:f.x.sessionId!,turnId:'current-turn'};
  const {runtimeHealth}=f.broker as unknown as {runtimeHealth:{waitForIdle():Promise<void>}};
  const questions=[{id:'choice',header:'选择',question:'如何继续？',options:[{label:'甲',description:'第一种'},{label:'乙',description:'第二种'}]}];
  const ask=(callId:string)=>f.broker.dispatch('question.peer',{actor:{...actor,callId},questions}) as Promise<{request_id:string}>;
  const copy=(id:string)=>f.store.rooms.deliveryFor(id,f.x.id)!;
  const pickup=(sender:Peer,callId:string)=>{
    const {message}=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,
      callId,body:'需要回复的工作',addressees:[{peerId:f.x.id,replyRequired:true}]});
    const item={type:'functionCallOutput',id:callId,namespace:'claude',name:'receive_messages',
      output:JSON.stringify(f.broker.receive({...actor,callId}))};
    const receipts=codexContextReceipts(item,actor.turnId);
    assert.deepEqual(receipts.map(receipt=>receipt.messageId),[message.id]);
    assert.equal(copy(message.id).state,'sending');
    return{message,item,receipt:{...receipts[0]!,callId}};
  };
  const first=pickup(f.c,'disk');
  const initial=await f.codex.injectionState(f.x,endpoint);
  let snapshot={thread:{...initial.thread,status:{type:'active'},turns:[{id:actor.turnId,status:'inProgress',items:[] as (typeof first.item)[]}]},
    history:{...initial.history,receipts:[first.receipt]}};
  t.mock.method(f.codex,'observeActive',async()=>{});
  const read=t.mock.method(f.codex,'injectionState',async()=>snapshot);
  const refresh=async()=>{
    f.codex.emit('state',actor.sessionId,'busy',endpoint.address);
    await runtimeHealth.waitForIdle();
  };
  f.codex.emit('native',{address:endpoint.address,message:{method:'turn/started',params:{threadId:actor.sessionId,turn:{id:actor.turnId}}}});
  f.codex.emit('turnOriginObserved',f.x.id,actor.turnId,'partner');
  const native={...first.receipt,address:endpoint.address,sessionId:actor.sessionId};
  f.codex.emit('contextObserved',{...native,runtime:{runtimeId:'retired-runtime',pid:endpoint.pid,procStart:endpoint.procStart}});
  assert.equal(copy(first.message.id).state,'sending');

  await refresh();
  assert.equal(copy(first.message.id).state,'contextObserved');
  await assert.rejects(ask('history-only'),{code:'room_respondent_required'});

  f.codex.emit('contextObserved',{...native,runtime:{runtimeId:endpoint.runtimeId,pid:endpoint.pid,procStart:endpoint.procStart}});
  const later=pickup(third,'snapshot');
  snapshot={...snapshot,thread:{...snapshot.thread,turns:[{id:actor.turnId,status:'inProgress',items:[later.item]}]}};
  await refresh();
  assert.equal(read.mock.callCount(),2);
  assert.equal(copy(later.message.id).state,'contextObserved');
  const question=f.store.question((await ask('native-and-history')).request_id);
  assert.equal(question.to,f.c.id);
  assert.equal(question.taskMessageId,first.message.id);
});
