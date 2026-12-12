import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Store} from '../storage/store.js';
import type {ImageAsset} from '../shared/room-model.js';
import {ROOM_SCHEMA_MANIFEST_ENTRY} from '../shared/room-schema-version.js';
import {installedBrokerEntry,stageRuntime} from '../install/runtime-install.js';
import {managedMarker} from '../install/installation.js';
import {atomicJson} from '../shared/files.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

test('原生写入前取消领取只恢复精确代次，不消耗尝试，也不能撤回已读原文',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const members=['a','b','c'].map(name=>store.register(registration('codex',name)));
  const room=store.rooms.create(members.map(member=>member.id)),sender=members[0]!,receiver=members[1]!;
  const message=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'cancel',body:'原文',
    addressees:[{peerId:receiver.id,replyRequired:false}]}).message;
  const key={messageId:message.id,membershipId:store.rooms.membership(room.id,receiver.id)!.id};
  store.rooms.claim(key,'previous',0);
  store.rooms.transition(key,'accepted',{evidence:'上一次的证据',error:'上一次的诊断'});
  const before=store.rooms.delivery(key)!;
  assert.equal(store.rooms.claim(key,'current',before.attempts),true);
  const expected={epoch:'current',attempts:before.attempts+1};
  assert.equal(store.rooms.cancelClaim(key,{...expected,epoch:'other'},before),false);
  assert.equal(store.rooms.cancelClaim(key,{...expected,attempts:expected.attempts+1},before),false);
  assert.equal(store.rooms.cancelClaim(key,expected,before),true);
  assert.deepEqual(store.rooms.delivery(key),before);
  assert.equal(store.rooms.cancelClaim(key,expected,before),false);
  store.rooms.claim(key,'current',before.attempts);
  store.rooms.transition(key,'contextObserved',{expected});
  assert.equal(store.rooms.cancelClaim(key,expected,before),false);
  assert.equal(store.rooms.delivery(key)?.state,'contextObserved');
});

test('只有协调器升级现有账本，配对历史、原始字节、回执和旧查询在升级后保留',t=>{
  const temp=temporaryDirectory(),file=path.join(temp.directory,'nxbridge.db'),legacy=Store.openLegacyFixture(file);
  let database:DatabaseSync|undefined,current:Store|undefined;
  t.after(async()=>{legacy.close();current?.close();database?.close();await temp.cleanup();});
  const c=legacy.register(registration('claude','c')),x=legacy.register(registration('codex','x'));
  const child=legacy.register(registration('codex','child',{kind:'subagent',parentId:'x'}));
  const old=legacy.pair(c.id,x.id);
  const archivedMessage=legacy.accept(old,c,'归档消息','archive');
  legacy.unpair(old.id);
  const pair=legacy.pair(c.id,x.id);
  const message=legacy.accept(pair,x,'原始\0正文','legacy-call',undefined,'child',undefined,true);
  const legacyChild=legacy.accept(pair,c,'原生子代理等待中的旧投递','child-legacy');
  legacy.claim(message.id);
  legacy.transition(message.id,'unknown','legacy evidence','legacy error');
  const expectedMessage=legacy.message(message.id);
  legacy.setSetting('ref:message:'+message.id,'冻结引用');
  legacy.close();
  const db=database=new DatabaseSync(file);
  db.prepare('UPDATE messages SET recipient=? WHERE id=?').run(child.id,legacyChild.id);
  db.prepare('INSERT INTO context_notices(id,pair_id,recipient,data,acknowledged) VALUES(?,?,?,?,?)')
    .run('notice',pair.id,c.id,'{}',2);
  db.prepare('INSERT INTO questions(id,pair_id,actor_key,status,expires_at,data) VALUES(?,?,?,?,?,?)')
    .run('question',pair.id,'native-call','pending',5000,JSON.stringify({id:'question',from:c.id,to:x.id,messageId:message.id}));
  const version=()=>db.prepare('PRAGMA user_version').get()!.user_version;
  const bytes=()=>db.prepare('SELECT hex(CAST(body AS BLOB)) AS body FROM messages WHERE id=?').get(message.id)!.body;
  const before=bytes();
  const maintenance=Store.openMaintenance(file);
  assert.equal(maintenance.message(message.id).state,'unknown');
  maintenance.close();
  assert.equal(version(),5);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='rooms'").get(),undefined);
  const defaultCache=db.prepare('PRAGMA cache_size').get()!.cache_size;
  const store=current=Store.openBroker(file);
  const brokerDb=(store as unknown as {db:DatabaseSync}).db;
  assert.equal(brokerDb.prepare('PRAGMA cache_size').get()!.cache_size,-8192);
  assert.equal(db.prepare('PRAGMA cache_size').get()!.cache_size,defaultCache);
  assert.equal(version(),6);assert.equal(bytes(),before);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='room_reply_closure'").get());
  assert.deepEqual(store.pairById(old.id),{...old,archived:true});
  assert.deepEqual(store.pairFor(x.id),pair);
  assert.equal(store.message(archivedMessage.id).body,archivedMessage.body);
  assert.deepEqual(store.message(message.id),expectedMessage);
  assert.equal(store.accept(pair,x,message.body,message.callId,undefined,'child',undefined,true).id,message.id);
  assert.equal(store.setting('ref:message:'+message.id),'冻结引用');
  assert.equal(db.prepare("SELECT acknowledged FROM context_notices WHERE id='notice'").get()!.acknowledged,2);
  assert.equal(db.prepare("SELECT to_membership_id FROM questions WHERE id='question'").get()!.to_membership_id,store.rooms.membership(pair.id,x.id)!.id);
  assert.equal(store.rooms.members(pair.id).length,2);
  assert.ok(store.rooms.members(pair.id,true).find(m=>m.peerId===child.id)?.leftAt);
  assert.equal(store.message(legacyChild.id).to,child.id);assert.equal(store.claim(legacyChild.id),false);
  assert.deepEqual(store.pendingFacts(),[]);
  assert.deepEqual(store.reconcilable(),[{id:message.id,to:c.id}]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.throws(()=>Store.openLegacyFixture(file),{code:'schema_newer'});
});

test('写入升级标记失败时回滚整个第 6 版变更，可继续使用旧账本并再次升级',t=>{
  const temp=temporaryDirectory(),file=path.join(temp.directory,'nxbridge.db'),legacy=Store.openLegacyFixture(file);
  let database:DatabaseSync|undefined,current:Store|undefined;
  t.after(async()=>{legacy.close();current?.close();database?.close();await temp.cleanup();});
  const c=legacy.register(registration('claude','c')),x=legacy.register(registration('codex','x')),pair=legacy.pair(c.id,x.id);
  const before=legacy.accept(pair,c,'提交前原文','one');legacy.close();
  const db=database=new DatabaseSync(file);
  db.exec("CREATE TRIGGER interrupt_room_migration BEFORE INSERT ON settings WHEN NEW.key='roomSchemaMigrated' BEGIN SELECT RAISE(ABORT,'fixture stops migration'); END");
  assert.throws(()=>Store.openBroker(file),/fixture stops migration/);
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version,5);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='room_messages'").get(),undefined);
  assert.equal(db.prepare('SELECT body FROM messages WHERE id=?').get(before.id)!.body,before.body);
  const resumed=Store.openLegacyFixture(file);
  const after=resumed.accept(pair,x,'旧协调器仍可写入','two');resumed.close();
  db.exec('DROP TRIGGER interrupt_room_migration');
  Store.openBroker(file).close();
  db.exec('DROP INDEX room_recipient_state; DROP INDEX room_reply_closure');
  const cleanupOnly=Store.openMaintenance(file);
  assert.deepEqual(cleanupOnly.messagesFor(pair.id).map(m=>m.id),[before.id,after.id]);cleanupOnly.close();
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='room_recipient_state'").get(),undefined);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='room_reply_closure'").get(),undefined);
  const reopened=current=Store.openBroker(file);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='room_recipient_state'").get());
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='room_reply_closure'").get());
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version,6);
  assert.equal(reopened.setting('roomSchemaMigrated'),true);
  assert.deepEqual(reopened.messagesFor(pair.id).map(m=>m.id),[before.id,after.id]);
});

test('第 6 版账本拒绝激活旧运行包，冷启动可以选择仍保留的兼容入口',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,file=path.join(home,'nxbridge.db'),owner=managedMarker(home);
  t.after(()=>temp.cleanup());
  const runtime=(buildId:string,files:Record<string,string>)=>{
    const directory=path.join(home,'runtime',buildId),version='0.1.2';
    mkdirSync(directory,{recursive:true});
    atomicJson(path.join(directory,'.nxbridge-runtime.json'),{owner,buildId});
    atomicJson(path.join(directory,'publish.json'),{owner:'nxbridge-publish-v1',buildId,version,files,dependencies:{}});
    return{buildId,directory,version,entry:path.join(directory,'nxbridge.mjs')};
  };
  const old=runtime('0.1.2-000000000001',{}),next=runtime('0.1.2-000000000002',{[ROOM_SCHEMA_MANIFEST_ENTRY]:'fixture'});
  mkdirSync(path.join(home,'bin'));
  const pointer=path.join(home,'bin','runtime.json');
  atomicJson(pointer,{...old,owner,node:process.execPath,home,previous:next});
  Store.openLegacyFixture(file).close();
  assert.equal(installedBrokerEntry(home).entry,old.entry);
  Store.openBroker(file).close();
  assert.equal(installedBrokerEntry(home).entry,next.entry);
  await assert.rejects(stageRuntime(home,old.directory),{code:'schema_newer'});
  atomicJson(pointer,{...old,owner,node:process.execPath,home});
  assert.throws(()=>installedBrokerEntry(home),{code:'schema_newer'});
});

test('同宿主多人房间独立保留回复、原生结果和释放边界，重新加入不回放旧副本',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const [a,b,c,d]=['a','b','c','d'].map(id=>store.register(registration('codex',id)).id) as [string,string,string,string];
  const ledger=store.rooms,room=ledger.create([a,b,c,d]),members=ledger.members(room.id),topicId=randomUUID();
  const incarnation=(id:string)=>members.find(m=>m.peerId===id)!.id;
  const base={roomId:room.id,senderId:a,expectedRevision:room.revision,addressees:[{peerId:b,replyRequired:true}]};
  const first=ledger.accept({...base,callId:'first',body:'话题开始',topic:{id:topicId,participantMembershipIds:[incarnation(a),incarnation(b)],nextReleaseAt:500}},100);
  assert.equal(first.deliveries.length,3);assert.equal(first.deliveries.filter(x=>x.replyRequired).length,1);
  const firstForC={messageId:first.message.id,membershipId:incarnation(c)};
  assert.equal(ledger.claim(firstForC,'c-epoch',0),true);
  assert.equal(ledger.transition(firstForC,'contextObserved',{expected:{epoch:'old',attempts:1}}),undefined);
  ledger.transition(firstForC,'unknown',{expected:{epoch:'c-epoch',attempts:1},evidence:'待原生核对'});
  const second=ledger.accept({...base,callId:'next',body:'后续原文',
    topic:{id:topicId,expectedRevision:ledger.topic(topicId)!.revision,nextReleaseAt:700},deferredMembershipIds:[incarnation(c),incarnation(d)]},200);
  assert.equal(ledger.pending(c).length,0);
  assert.equal(ledger.accept({...base,callId:'next',body:'后续原文'}).message.id,second.message.id);
  assert.throws(()=>ledger.accept({...base,callId:'next',body:'改动原文'}),{code:'idempotency_conflict'});
  assert.equal(ledger.releaseTopic({topicId,revision:1,throughOrder:second.message.order}),undefined);
  assert.deepEqual(ledger.releaseTopic({topicId,revision:ledger.topic(topicId)!.revision,throughOrder:second.message.order,membershipIds:[incarnation(c)]}),
    [{messageId:second.message.id,membershipId:incarnation(c)}]);
  assert.equal(ledger.topics.throughOrder(topicId,incarnation(c)),second.message.order);
  assert.equal(ledger.delivery(firstForC)?.state,'unknown');
  assert.throws(()=>ledger.accept({...base,callId:'stale',body:'不可提交',expectedRevision:room.revision+1}),{code:'room_membership_changed'});
  const bReply=ledger.accept({...base,senderId:b,callId:'reply',body:'对应回复',addressees:[{peerId:a,replyRequired:false}],
    inReplyTo:first.message.id,topic:{id:topicId,expectedRevision:ledger.topic(topicId)!.revision}},300);
  assert.equal(ledger.delivery({messageId:first.message.id,membershipId:incarnation(b)})?.replyMessageId,bReply.message.id);
  assert.equal(ledger.delivery({messageId:first.message.id,membershipId:incarnation(b)})?.state,'accepted');
  assert.equal(ledger.delivery(firstForC)?.repliedAt,null);
  const questionMessage=ledger.accept({...base,callId:'question',body:'由指定成员处理的问题',
    addressees:[{peerId:d,replyRequired:false}]},310).message;
  const question={id:randomUUID(),pairId:room.id,from:a,to:d,format:'codex' as const,actorKey:'group-question',
    original:[],items:[],createdAt:310,expiresAt:1000,status:'pending' as const,messageId:questionMessage.id};
  store.saveQuestion(question);
  assert.deepEqual(store.questionMemberships(question.id),{roomId:room.id,from:incarnation(a),to:incarnation(d),current:true});
  ledger.leave(room.id,d);
  const nextD=ledger.join(room.id,d);assert.notEqual(nextD.id,incarnation(d));assert.deepEqual(ledger.pending(d),[]);
  assert.equal(store.questionMemberships(question.id)?.current,false);
  assert.throws(()=>store.saveQuestion({...question,to:c}),{code:'question_changed'});
  assert.equal(ledger.delivery({messageId:second.message.id,membershipId:incarnation(d)})?.eligibility,'cancelled');
  assert.equal(store.pairById(room.id),undefined);
  store.maintain({maxMessages:0,historyMaxAgeMs:1},Date.now()+100);
  assert.equal(ledger.delivery(firstForC)?.state,'unknown');
  assert.equal(ledger.message(first.message.id)?.body,'话题开始');
});

test('图片引用与消息同时提交，引用顺序参与幂等，最后一条消息过期后才回收资产',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const origin=store.register(registration('codex','origin')),target=store.register(registration('claude','target'));
  const captured=(sourceImageId:string):ImageAsset=>({id:randomUUID(),originPeerId:origin.id,sourceSessionId:'origin',
    sourceTurnId:'native-turn',sourceImageId,label:'隔离图片',mimeType:'image/png',width:10,height:20,byteLength:150,
    variant:'original',createdAt:100,expiresAt:200});
  const first=store.media.add(captured('first')),second=store.media.add(captured('second'));
  assert.deepEqual(store.media.add(captured('first')),first);
  assert.deepEqual(store.media.byOrigin(first),first);
  const room=store.rooms.create([origin.id,target.id]),recipient=store.rooms.membership(room.id,target.id)!;
  const send={roomId:room.id,senderId:origin.id,expectedRevision:room.revision,addressees:[{peerId:target.id,replyRequired:false}],
    body:'',contentType:'text_images' as const,attachments:[{ref:second.id},{ref:first.id}]};
  assert.throws(()=>store.rooms.accept({...send,callId:'invalid',attachments:[{ref:first.id},{ref:'missing'}]},150));
  assert.equal(store.rooms.messageByCall(origin.id,'invalid'),undefined);
  assert.equal(store.media.referenced(first.id),false);
  const original=store.rooms.accept({...send,callId:'image'},150).message;
  const forwarded=store.rooms.accept({...send,callId:'forward',attachments:[{ref:first.id}]},180).message;
  assert.deepEqual(original.attachments,send.attachments);
  assert.deepEqual(store.rooms.accept({...send,callId:'image'},150).message,original);
  assert.throws(()=>store.rooms.accept({...send,callId:'image',attachments:[...send.attachments].reverse()},150),{code:'idempotency_conflict'});
  assert.deepEqual(store.media.unreferencedExpired(250),[]);
  assert.equal(store.media.referenced(first.id,room.id),true);
  assert.equal(store.media.deleteUnreferenced(first.id,250),false);
  store.rooms.transition({messageId:original.id,membershipId:recipient.id},'contextObserved',{now:180});
  store.maintain({maxMessages:0,historyMaxAgeMs:1},250);
  assert.equal(store.rooms.message(original.id),undefined);
  assert.deepEqual(store.media.unreferencedExpired(250).map(a=>a.id),[second.id]);
  assert.equal(store.media.deleteUnreferenced(second.id,199),false);
  assert.equal(store.media.deleteUnreferenced(second.id,250),true);
  store.rooms.transition({messageId:forwarded.id,membershipId:recipient.id},'contextObserved',{now:250});
  store.maintain({maxMessages:0,historyMaxAgeMs:1},260);
  assert.deepEqual(store.media.unreferencedExpired(260).map(a=>a.id),[first.id]);
});
