import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../storage/store.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {registration} from './support/registration.js';
import {fixture} from './support/broker-fixture.js';
import {minimalDisambiguatingPrefixes} from '../shared/message-ids.js';
import {resolvePairMessageId,resolveRoomMessageId,shortRoomMessageId} from '../broker/rooms/message-ids.js';
import {readMessages} from '../broker/delivery/message-history.js';
import {References} from '../broker/delivery/references.js';
import {Recovery} from '../broker/recovery/recovery.js';
import {modelRoomError} from '../integration/mcp/room-error.js';

function insertRoomMessage(store:Store,roomId:string,senderId:string,id:string,body:string){
  const room=store.rooms.room(roomId)!;
  const recipients=store.rooms.members(roomId).filter(m=>m.peerId!==senderId).map(m=>({peerId:m.peerId,replyRequired:false}));
  const saved=store.rooms.accept({roomId,expectedRevision:room.revision,senderId,callId:'call-'+id,body,contentType:'text',attachments:[],
    intent:'message',broadcast:room.kind==='room',addressees:recipients,replySource:'explicit'});
  const db=(store as unknown as {db:{exec(sql:string):void;prepare(sql:string):{run(...args:unknown[]):void}}}).db;
  db.exec('PRAGMA foreign_keys=OFF');
  try{
    db.prepare('UPDATE message_recipients SET message_id=? WHERE message_id=?').run(id,saved.message.id);
    db.prepare('UPDATE room_messages SET id=? WHERE id=?').run(id,saved.message.id);
  }finally{db.exec('PRAGMA foreign_keys=ON');}
}

test('最短可区分前缀在碰撞时自动延长直至唯一',()=>{
  assert.deepEqual(minimalDisambiguatingPrefixes(['abcd1234-1111-4000-8000-000000000001','abcd1234-2222-4000-8000-000000000002']),[
    'abcd1234-1','abcd1234-2',
  ]);
  assert.deepEqual(minimalDisambiguatingPrefixes(['11111111-aaaa','22222222-bbbb']),['11111111','22222222']);
});

test('房间前缀解析：展示最短唯一前缀，歧义返回候选，read_messages 不泄露未发布消息',()=>{
  const store=new Store(':memory:');
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),g=store.register(registration('agy','g'));
  const room=store.rooms.create([c.id,x.id,g.id]);
  const a='deadbeef-1111-4000-8000-000000000001',b='deadbeef-2222-4000-8000-000000000002',u='cafebabe-3333-4000-8000-000000000003';
  insertRoomMessage(store,room.id,c.id,a,'消息甲');
  insertRoomMessage(store,room.id,c.id,b,'消息乙');
  insertRoomMessage(store,room.id,c.id,u,'消息丙');

  assert.equal(shortRoomMessageId(store,room.id,u),'cafebabe');
  assert.equal(shortRoomMessageId(store,room.id,a),'deadbeef-1');
  assert.equal(shortRoomMessageId(store,room.id,b),'deadbeef-2');

  const unique=resolveRoomMessageId(store,room.id,'cafebabe');
  assert.equal(unique.status,'ok');assert.equal(unique.message.id,u);
  const ambiguous=resolveRoomMessageId(store,room.id,'deadbeef');
  assert.equal(ambiguous.status,'ambiguous');
  assert.deepEqual(ambiguous.candidates,['deadbeef-1','deadbeef-2']);


  const db=(store as unknown as {db:{prepare(sql:string):{run(...args:unknown[]):void}}}).db;
  db.prepare(`UPDATE message_recipients SET eligibility='deferred' WHERE message_id=? AND peer_id=?`).run(b,x.id);
  const mx=store.rooms.membership(room.id,x.id)!;
  const visibleOnly=resolveRoomMessageId(store,room.id,'deadbeef',m=>!!store.rooms.recoveryMessage(room.id,mx.id,m.id));
  assert.equal(visibleOnly.status,'ok');assert.equal(visibleOnly.message.id,a);
  store.close();
});

test('旧配对与归档配对支持前缀回读、nxref 展开、回复关联与歧义候选提示',()=>{
  const store=new Store(':memory:');
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x'));
  const firstPair=store.pair(c.id,x.id);
  const m1=store.accept(firstPair,x,'第一封归档任务','c1');
  const m2=store.accept(firstPair,c,'按短前缀回复并引用 nxref:msg:'+m1.id.slice(0,8),'c2',m1.id.slice(0,8));
  assert.equal(m2.inReplyTo,m1.id);

  assert.equal(store.accept(firstPair,c,'按短前缀回复并引用 nxref:msg:'+m1.id.slice(0,8),'c2',m1.id.slice(0,8)).id,m2.id);
  const refs=new References(store);
  assert.match(refs.expand(c,'参考 nxref:msg:'+m1.id.slice(0,8)),/第一封归档任务/);


  store.unpair(firstPair.id);
  const secondPair=store.pair(c.id,x.id);
  const m3=store.accept(secondPair,x,'新配对消息','c3');
  const history=readMessages(store,c,{message_ids:[m1.id.slice(0,8),m3.id.slice(0,8)]});
  assert.deepEqual(history.unavailable,[]);
  assert.deepEqual(history.messages.map(m=>m.message_id),[m1.id,m3.id]);


  const p1='feedface-1111-4000-8000-000000000001',p2='feedface-2222-4000-8000-000000000002';
  insertRoomMessage(store,secondPair.id,x.id,p1,'冲突甲');
  insertRoomMessage(store,secondPair.id,x.id,p2,'冲突乙');
  assert.throws(()=>refs.expand(c,'引用 nxref:msg:feedface'),(err:unknown)=>{
    const mapped=modelRoomError(err,()=>false);
    assert.equal(mapped.code,'ambiguous_ref');
    assert.match(mapped.message,/feedface-1/);assert.match(mapped.message,/feedface-2/);
    return true;
  });
  assert.throws(()=>readMessages(store,c,{message_ids:['feedface']}),(err:unknown)=>{
    const mapped=modelRoomError(err,()=>false);
    assert.equal(mapped.code,'ambiguous_reply');
    assert.match(mapped.message,/feedface-1/);assert.match(mapped.message,/feedface-2/);
    return true;
  });
  const pairResolved=resolvePairMessageId(store,[secondPair.id],c.id,'feedface-1');
  assert.equal(pairResolved.status,'ok');assert.equal(pairResolved.message.id,p1);
  store.close();
});

test('recovery.facts、question.origin、question.create 与 Claude auto_reply_to 均接受唯一前缀',async t=>{
  const f=fixture(t);
  const pair=f.store.pair(f.c.id,f.x.id);
  const task=f.store.accept(pair,f.x,'需要确认的后台任务','task-1');
  const short=task.id.slice(0,8);


  const binding=f.store.bindings.current(f.c.id);
  const recovery=new Recovery(f.store);
  const digest=recovery.facts({host:'claude',sessionId:'c',callId:'rec-1',...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})},{includeMessages:true,messageIds:[short]});
  assert.ok(digest);
  assert.match(digest.text,/需要确认的后台任务/);


  const origin=await f.broker.dispatch('question.origin',{actor:{host:'claude',sessionId:'c',callId:'q-orig'},message_id:short}) as {message_id:string;body:string};
  assert.equal(origin.message_id,task.id);
  assert.equal(origin.body,'需要确认的后台任务');
  const created=await f.broker.dispatch('question.create',{
    actor:{host:'claude',sessionId:'c',callId:'q-create'},
    task_message_id:short,
    questions:[{question:'选哪个？',header:'选择',options:[{label:'甲',description:'一'},{label:'乙',description:'二'}],multiSelect:false}],
  }) as {request_id:string;status:string};
  assert.equal(created.status,'pending');


  const reply=await f.broker.dispatch('send',{
    actor:{host:'claude',sessionId:'c',callId:'auto-1'},
    message:'处理完成',
    auto_reply_to:short,
    auto_reply_text:'[nxbridge message_id='+short+']\n需要确认的后台任务',
  }) as {message_id:string};
  assert.equal(f.store.message(reply.message_id).inReplyTo,task.id);
});

test('超过 6 条冲突时，歧义候选仍按整张作用域账本核验唯一性',()=>{
  const store=new Store(':memory:');
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),g=store.register(registration('agy','g'));
  const room=store.rooms.create([c.id,x.id,g.id]);

  const ids=[
    'deadbeef-1aaa-4000-8000-000000000001',
    'deadbeef-2aaa-4000-8000-000000000002',
    'deadbeef-2bbb-4000-8000-000000000003',
    'deadbeef-2ccc-4000-8000-000000000004',
    'deadbeef-2ddd-4000-8000-000000000005',
    'deadbeef-2eee-4000-8000-000000000006',
    'deadbeef-2fff-4000-8000-000000000007',
    'deadbeef-1bbb-4000-8000-000000000008',
  ];
  for(const [index,id] of ids.entries())insertRoomMessage(store,room.id,c.id,id,'消息 '+index);
  const ambiguous=resolveRoomMessageId(store,room.id,'deadbeef');
  assert.equal(ambiguous.status,'ambiguous');
  for(const candidate of ambiguous.candidates){
    const check=resolveRoomMessageId(store,room.id,candidate);
    assert.equal(check.status,'ok',`候选前缀 ${candidate} 必须在整张账本内唯一`);
  }
  assert.ok(ambiguous.candidates.includes('deadbeef-1a'),'不能给出仍与第 8 条冲突的 deadbeef-1');
  store.close();
});

test('超过 64 条碰撞且带过滤条件时，房间与配对前缀解析均分页扫全作用域',()=>{
  const store=new Store(':memory:');
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),g=store.register(registration('agy','g'));
  const room=store.rooms.create([c.id,x.id,g.id]);
  const db=(store as unknown as {db:{exec(sql:string):void;prepare(sql:string):{run(...args:unknown[]):void}}}).db;
  const mx=store.rooms.membership(room.id,x.id)!;
  const visible=(m:{id:string})=>!!store.rooms.recoveryMessage(room.id,mx.id,m.id);

  const first='deadbeef-1aaa-4000-8000-000000000001';
  const last='deadbeef-1bbb-4000-8000-000000000070';
  insertRoomMessage(store,room.id,c.id,first,'首条');
  for(let i=2;i<=69;i++){
    const id=`deadbeef-2${String(i).padStart(3,'0')}-4000-8000-0000000000${String(i).padStart(2,'0')}`;
    insertRoomMessage(store,room.id,c.id,id,'隐藏 '+i);
    db.prepare(`UPDATE message_recipients SET eligibility='deferred' WHERE message_id=? AND peer_id=?`).run(id,x.id);
  }
  insertRoomMessage(store,room.id,c.id,last,'末条');


  const bothVisible=resolveRoomMessageId(store,room.id,'deadbeef',visible);
  assert.equal(bothVisible.status,'ambiguous');
  assert.deepEqual(bothVisible.candidates,['deadbeef-1a','deadbeef-1b']);
  assert.equal(shortRoomMessageId(store,room.id,first,8,visible),'deadbeef-1a');
  for(const candidate of bothVisible.candidates){
    assert.equal(resolveRoomMessageId(store,room.id,candidate,visible).status,'ok');
  }


  db.prepare(`UPDATE message_recipients SET eligibility='deferred' WHERE message_id=? AND peer_id=?`).run(first,x.id);
  const onlyLast=resolveRoomMessageId(store,room.id,'deadbeef',visible);
  assert.equal(onlyLast.status,'ok');
  assert.equal(onlyLast.message.id,last);


  const pC=store.register(registration('claude','pc')),pX=store.register(registration('codex','px'));
  const pair=store.pair(pC.id,pX.id);
  const pairIds:string[]=[];
  for(let i=1;i<=70;i++){
    const id=i===1
      ?'feedface-1aaa-4000-8000-000000000001'
      :i===70
        ?'feedface-1bbb-4000-8000-000000000070'
        :`feedface-2${String(i).padStart(3,'0')}-4000-8000-0000000000${String(i).padStart(2,'0')}`;
    const saved=store.accept(pair,pX,`配对消息 ${i}`,'pc-'+i);
    db.exec('PRAGMA foreign_keys=OFF');
    try{
      db.prepare('UPDATE message_recipients SET message_id=? WHERE message_id=?').run(id,saved.id);
      db.prepare('UPDATE room_messages SET id=? WHERE id=?').run(id,saved.id);
    }finally{db.exec('PRAGMA foreign_keys=ON');}
    pairIds.push(id);
  }
  const keepBoth=(m:{id:string})=>m.id===pairIds[0]||m.id===pairIds[69];
  const pairAmb=resolvePairMessageId(store,[pair.id],pC.id,'feedface',keepBoth);
  assert.equal(pairAmb.status,'ambiguous');
  assert.deepEqual([...pairAmb.candidates].sort(),['feedface-1a','feedface-1b']);
  for(const candidate of pairAmb.candidates){
    assert.equal(resolvePairMessageId(store,[pair.id],pC.id,candidate,keepBoth).status,'ok');
  }
  const onlyFirst=(m:{id:string})=>m.id===pairIds[0];
  const pairOne=resolvePairMessageId(store,[pair.id],pC.id,'feedface',onlyFirst);
  assert.equal(pairOne.status,'ok');
  assert.equal(pairOne.message.id,pairIds[0]);
  store.close();
});

test('question.create 与 question.origin 严格校验 task_message_id 前缀，拒绝歧义与不存在来源',async t=>{
  const f=fixture(t,{agyRooms:true});
  f.broker.adapters.agy=new AgyAdapter(f.broker.home,{},async()=>{throw Error('本夹具不启动原生模型');});
  f.broker.installRoomSupport();
  const g=f.store.register(registration('agy','g'));
  const room=f.store.rooms.create([f.c.id,f.x.id,g.id]);
  const a='abcd1234-1111-4000-8000-000000000001',b='abcd1234-2222-4000-8000-000000000002';
  insertRoomMessage(f.store,room.id,f.c.id,a,'房间任务甲');
  insertRoomMessage(f.store,room.id,f.c.id,b,'房间任务乙');

  const xBinding=f.store.bindings.current(f.x.id);
  const cBinding=f.store.bindings.current(f.c.id);
  const xActor=(callId:string)=>({host:'codex' as const,sessionId:'x',callId,...(xBinding?{binding:{key:xBinding.key,epoch:xBinding.epoch}}:{})});
  const cActor=(callId:string)=>({host:'claude' as const,sessionId:'c',callId,...(cBinding?{binding:{key:cBinding.key,epoch:cBinding.epoch}}:{})});
  const qs=[{id:'q1',header:'选择',question:'用哪一种？',options:[{label:'甲',description:'一'},{label:'乙',description:'二'}],isOther:false}];
  const cQs=[{question:'用哪一种？',header:'选择',options:[{label:'甲',description:'一'},{label:'乙',description:'二'}],multiSelect:false}];


  await assert.rejects(f.broker.dispatch('question.create',{actor:xActor('amb-no-to'),task_message_id:'abcd1234',questions:qs}),(err:unknown)=>{
    const mapped=modelRoomError(err,()=>true);
    assert.equal(mapped.code,'ambiguous_reply');
    assert.match(mapped.message,/abcd1234-1/);assert.match(mapped.message,/abcd1234-2/);
    return true;
  });

  await assert.rejects(f.broker.dispatch('question.create',{actor:xActor('amb-with-to'),to:f.c.id,task_message_id:'abcd1234',questions:qs}),{code:'ambiguous_reply'});
  await assert.rejects(f.broker.dispatch('question.create',{actor:xActor('missing-with-to'),to:f.c.id,task_message_id:'99999999',questions:qs}),{code:'unknown_turn_source'});
  assert.equal(f.store.questions(true).length,0);


  const ok=await f.broker.dispatch('question.create',{actor:xActor('ok-prefix'),task_message_id:'abcd1234-1',questions:qs}) as {request_id:string;status:string};
  assert.equal(ok.status,'pending');
  assert.equal(f.store.question(ok.request_id).taskMessageId,a);


  const d1='bcde5678-1111-4000-8000-000000000001',d2='bcde5678-2222-4000-8000-000000000002';
  insertRoomMessage(f.store,room.id,f.x.id,d1,'给 Claude 的任务甲');
  insertRoomMessage(f.store,room.id,f.x.id,d2,'给 Claude 的任务乙');
  await assert.rejects(f.broker.dispatch('question.origin',{actor:cActor('c-orig-amb'),message_id:'bcde5678'}),(err:unknown)=>{
    const mapped=modelRoomError(err,()=>true);
    assert.equal(mapped.code,'ambiguous_reply');
    assert.match(mapped.message,/bcde5678-1/);assert.match(mapped.message,/bcde5678-2/);
    return true;
  });
  await assert.rejects(f.broker.dispatch('question.create',{actor:cActor('c-create-amb'),task_message_id:'bcde5678',questions:cQs}),{code:'ambiguous_reply'});


  const f2=fixture(t);
  const pair=f2.store.pair(f2.c.id,f2.x.id);
  const p1='cdef9012-1111-4000-8000-000000000001',p2='cdef9012-2222-4000-8000-000000000002';
  const db2=(f2.store as unknown as {db:{exec(sql:string):void;prepare(sql:string):{run(...args:unknown[]):void}}}).db;
  for(const [idx,id] of [p1,p2].entries()){
    const saved=f2.store.accept(pair,f2.c,'配对任务 '+idx,'pair-task-'+idx);
    db2.exec('PRAGMA foreign_keys=OFF');
    try{
      db2.prepare('UPDATE message_recipients SET message_id=? WHERE message_id=?').run(id,saved.id);
      db2.prepare('UPDATE room_messages SET id=? WHERE id=?').run(id,saved.id);
    }finally{db2.exec('PRAGMA foreign_keys=ON');}
  }
  const x2Actor=(callId:string)=>({host:'codex' as const,sessionId:'x',callId});
  await assert.rejects(f2.broker.dispatch('question.create',{actor:x2Actor('pair-amb'),task_message_id:'cdef9012',questions:qs}),{code:'ambiguous_reply'});
  await assert.rejects(f2.broker.dispatch('question.create',{actor:x2Actor('pair-missing'),task_message_id:'99999999',questions:qs}),{code:'unknown_turn_source'});
  assert.equal(f2.store.questions(true).length,0);
  const pairOk=await f2.broker.dispatch('question.create',{actor:x2Actor('pair-ok'),task_message_id:'cdef9012-1',questions:qs}) as {request_id:string};
  assert.equal(f2.store.question(pairOk.request_id).taskMessageId,p1);
});


