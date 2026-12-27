import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Store } from '../storage/store.js';
import {initializeRoomSchema,repairRoomSchema} from '../storage/schema-rooms.js';
import { References } from '../broker/delivery/references.js';
import {DEFAULT_RETENTION} from '../config/defaults.js';
import {loadConfig} from '../config/load.js';
import {readConfiguration,runtimeConfiguration} from '../config/configuration.js';
import { rotateLog } from '../storage/logs.js';
import { fixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { temporaryDirectory } from './support/temporary.js';

test('旧健康告警正文指纹分批移除，不改其他诊断与消息，重复维护幂等',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id),message=store.accept(pair,c,'正常通信正文保留','privacy-retention');
  for(let index=0;index<19;index++)store.event('health.alert',{id:index,health:{state:'silent',fingerprint:'旧正文',error:'诊断保留'}});
  const remaining=()=>store.events(0,100).filter(event=>event.type==='health.alert'&&(event.data as any).health.fingerprint!==undefined).length;
  store.maintain();assert.equal(remaining(),11);store.maintain();assert.equal(remaining(),3);store.maintain();assert.equal(remaining(),0);
  const clean=store.events(0,100);store.maintain();assert.deepEqual(store.events(0,100),clean);
  assert.equal(store.message(message.id).body,'正常通信正文保留');
  assert.ok(clean.filter(event=>event.type==='health.alert').every(event=>(event.data as any).health.error==='诊断保留'));
});

test('历史按年龄和数量裁剪，保护待处理状态、回复祖先及其快照',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id),refs=new References(store);
  const old=store.accept(pair,c,'旧终态','old');store.transition(old.id,'responded');
  const parent=store.accept(pair,c,'祖先','parent');store.transition(parent.id,'contextObserved');
  const reply=store.accept(pair,x,'回复','reply',parent.id);store.transition(reply.id,'responded');
  const pending=store.accept(pair,c,'等待中的 nxref:agent:a','pending',reply.id);refs.snapshot(pending,'不能丢失的正文');
  const uncertain=store.accept(pair,c,'未知结果','unknown');store.claim(uncertain.id);store.transition(uncertain.id,'unknown');
  store.setSetting('receive:'+x.id+':unknown',{messages:[{message_id:uncertain.id,message:'未知结果'}]});
  const held=store.accept(pair,c,'等待准许','held');store.transition(held.id,'held');
  for(let i=0;i<10;i++)store.event('fixture',{i});
  const now=Date.now()+2000;
  store.maintain({historyMaxAgeMs:1000,eventMaxAgeMs:1000,maxEvents:3,maxMessages:1,referenceMaxAgeMs:1,maxReferences:1,maxReferenceBytes:1},now);
  assert.throws(()=>store.message(old.id),/不存在/);
  for(const m of [parent,reply,pending,uncertain,held])assert.equal(store.message(m.id).id,m.id);
  assert.equal(refs.message(store.message(pending.id)),'不能丢失的正文');assert.equal(store.events(0,100).length,0);
  assert.ok(store.setting('receive:'+x.id+':unknown'));
  for(let i=0;i<10;i++)store.event('recent',{i});store.maintain({maxEvents:3},Date.now());assert.equal(store.events(0,100).length,3);
});

test('活跃问答及来源通知不受历史配额影响',async t=>{
  const {store,broker,c,x}=fixture(t);store.pair(c.id,x.id);
  const created:any=await broker.dispatch('question.create',{actor:{host:'codex',sessionId:'x',callId:'question'},questions:[{id:'q',header:'选择',question:'选哪个？',options:[{label:'甲',description:'一'},{label:'乙',description:'二'}]}]});
  await broker.pump();const question=store.question(created.request_id),message=store.message(question.messageId);
  store.maintain({historyMaxAgeMs:1,maxMessages:1,maxQuestions:1},Date.now()+2000);
  assert.equal(store.question(question.id).status,'pending');assert.equal(store.message(message.id).id,message.id);
});

test('活动房间欠答超过数量配额仍可读取，但受历史保留年龄限制',t=>{
  const {store,broker,c,x}=fixture(t),rooms=broker.enableRooms();
  const ledger=store.rooms,room=ledger.create([c.id,x.id]),binding=store.bindings.current(c.id)!;
  const send=(callId:string,reply_expected:boolean)=>rooms.send({
    actor:{host:'claude',memberId:c.id,sessionId:c.sessionId!,callId,binding:{key:binding.key,epoch:binding.epoch}},
    to:x.id,message:callId,reply_expected,
  }).message;
  const request=send('需要答复',true),old=send('早期普通消息',false),recent=send('近期普通消息',false);
  const at=Date.now();
  for(const [index,message] of [request,old,recent].entries())
    ledger.transition(ledger.deliveryFor(message.id,x.id)!,'contextObserved',{now:at+index});
  store.maintain({maxMessages:1,historyMaxAgeMs:100},at+50);
  assert.deepEqual(ledger.owedReplies(room.id,x.id,[c.id]),[request.id]);
  assert.equal(ledger.message(old.id),undefined);
  assert.ok(ledger.message(recent.id));
  store.maintain({maxMessages:1,historyMaxAgeMs:100},at+101);
  assert.equal(ledger.message(request.id),undefined);
  assert.ok(ledger.message(recent.id));
});

test('修补既有房间账本后，删除消息按外键定位待删除副本和待解除的答复引用',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  initializeRoomSchema(db);
  repairRoomSchema(db);
  const plan=db.prepare('EXPLAIN QUERY PLAN DELETE FROM room_messages WHERE id=?').all('过期消息').map(row=>row.detail).join('\n');
  assert.match(plan,/SEARCH message_recipients .*\((?:message_id=\? AND room_id=\?|room_id=\? AND message_id=\?)\)/);
  assert.match(plan,/SEARCH message_recipients .*\(reply_message_id=\?\)/);
  assert.doesNotMatch(plan,/SCAN message_recipients/);
});

test('终态答复先于原请求过期时清除答复副本，保留已答时间和其他收件人的待发副本',t=>{
  const {store,c,x}=fixture(t),other=store.register(registration('codex','other'));
  const ledger=store.rooms,room=ledger.create([c.id,x.id,other.id]),scope={roomId:room.id,expectedRevision:room.revision};
  const request=ledger.accept({...scope,senderId:c.id,callId:'request',body:'请分别答复',
    addressees:[x,other].map(peer=>({peerId:peer.id,replyRequired:true}))}).message;
  ledger.transition(ledger.deliveryFor(request.id,x.id)!,'contextObserved');
  const reply=ledger.accept({...scope,senderId:x.id,callId:'answer',body:'已完成',inReplyTo:request.id,
    addressees:[{peerId:c.id,replyRequired:false}]});
  for(const copy of reply.deliveries)ledger.transition(copy,'contextObserved');
  const answered=ledger.deliveryFor(request.id,x.id)!,pending=ledger.deliveryFor(request.id,other.id)!;
  assert.equal(answered.replyMessageId,reply.message.id);
  assert.equal(answered.repliedAt,reply.message.createdAt);
  assert.equal(pending.state,'accepted');
  store.maintain({historyMaxAgeMs:1},Date.now()+1000);
  assert.deepEqual(ledger.message(request.id),request);
  assert.deepEqual(ledger.deliveryFor(request.id,x.id),{...answered,replyMessageId:null});
  assert.deepEqual(ledger.deliveryFor(request.id,other.id),pending);
  assert.equal(ledger.message(reply.message.id),undefined);
  assert.deepEqual(ledger.deliveries(reply.message.id),[]);
  const db=(store as any).db as DatabaseSync;
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('一个不可解析的问答记录不阻止裁剪无关终态正文，待处理消息仍受保护',async t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const old=store.accept(pair,c,'应当过期的正文','old-unrelated');store.transition(old.id,'responded');
  const pending=store.accept(pair,c,'仍需投递的正文','pending-protected');
  const created:any=await broker.dispatch('question.create',{actor:{host:'codex',sessionId:'x',callId:'broken-question'},questions:[{id:'q',header:'输入',question:'请输入内容'}]});
  (store as any).db.prepare('UPDATE questions SET data=? WHERE id=?').run('{invalid',created.request_id);
  assert.throws(()=>store.question(created.request_id),{code:'record_invalid'});
  store.maintain({historyMaxAgeMs:1,maxMessages:1},Date.now()+2000);
  assert.throws(()=>store.message(old.id),{code:'message_missing'});assert.equal(store.message(pending.id).body,'仍需投递的正文');
});

test('损坏的引用快照不回退到原始正文，其他引用和事件回执仍可查找',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id),refs=new References(store),sql=(store as any).db as DatabaseSync;
  const corrupt=store.accept(pair,c,'含私有引用的原始消息','snapshot-damaged'),valid=store.accept(pair,c,'正常引用消息','snapshot-valid');
  refs.snapshot(corrupt,'失效的展开正文');refs.snapshot(valid,'正常展开正文');refs.capture(c,'broken','失效子代理');refs.capture(c,'valid','正常子代理');
  const damage=sql.prepare("UPDATE settings SET value='{bad' WHERE key=?");damage.run('ref:message:'+corrupt.id);
  assert.equal(damage.run(store.agentReferences.keys(c).get('broken')!).changes,1);
  assert.deepEqual(store.referenceCandidates(c.id,pair.id),[{kind:'msg',id:valid.id,text:'正常展开正文'},{kind:'agent',id:'valid',text:'正常子代理'}]);
  const evidence='Codex native，thread='+x.sessionId+'，turn=turn，item=match';
  store.transition(valid.id,'contextObserved',evidence);store.transition(valid.id,'responded');
  sql.prepare("INSERT INTO events(created_at,type,data) VALUES(?,'message.state','{bad')").run(Date.now());
  assert.equal(store.codexNativeReceipt(valid.id,x.sessionId!,'match'),true);
});

test('损坏的退役账本与缓存项只隔离对应记录，不阻塞正常历史清理',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id),sql=(store as any).db as DatabaseSync;
  const pending=store.accept(pair,c,'待处理正文','safe-pending'),expired=store.accept(pair,c,'旧正文','safe-expired');
  store.transition(expired.id,'responded');
  store.setSetting('roomBatch:'+pending.id,{original:{id:'new'}});
  store.setSetting('roomReceipt:old',{anchor:pending.id,membershipId:'original'});
  const receipt=sql.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,0)');
  receipt.run('roomReceipt:broken','{bad');
  receipt.run('roomReceipt:new',`{"anchor":"missing","anchor":"${pending.id}","membershipId":"original"}`);
  store.setSetting('receive:'+x.id+':mixed',{messages:['broken item',{message_id:pending.id}]});
  store.setSetting('processRetirements',{});sql.prepare("UPDATE settings SET value='{bad' WHERE key='processRetirements'").run();
  store.event('health.alert',{valid:true});sql.prepare("UPDATE events SET data='{bad' WHERE type='health.alert'").run();
  const dead=store.register(registration('codex','damaged-retirement'));
  store.deactivate(dead.id);store.updatePeer(dead.id,{state:'offline'});
  store.maintain({historyMaxAgeMs:1,peerMaxIdleMs:1,maxReferences:1,maxReferenceBytes:1},Date.now()+1000);
  assert.equal(store.getPeer(dead.id)?.id,dead.id);
  assert.equal(store.message(pending.id).state,'accepted');
  assert.throws(()=>store.message(expired.id),{code:'message_missing'});
  assert.ok(store.rawSetting('receive:'+x.id+':mixed'));
  assert.ok(store.rawSetting('roomReceipt:new'));
  assert.equal(store.rawSetting('roomReceipt:old'),undefined);
  assert.equal(store.rawSetting('roomReceipt:broken'),undefined);
  assert.equal(store.rawSetting('processRetirements'),'{bad');
  assert.ok(store.faults.status().some(row=>row.stage==='retention:process_retirements'));
  store.deleteSetting('processRetirements');store.maintain({peerMaxIdleMs:1},Date.now()+1000);
  assert.equal(store.getPeer(dead.id),undefined);
});

test('成员、配对及消息的设置跟随原对象清理，活动状态和未知键保留',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id),message=store.accept(pair,c,'正文','retention-family');
  store.transition(message.id,'responded');
  const old=store.register(registration('claude','obsolete-owner'));
  store.deactivate(old.id);store.updatePeer(old.id,{state:'offline'});
  const retired=['modReload:'+old.id,'runtimeIncident:'+old.id,'subagentCompletions:'+old.id,'subagentCompletionSeen:'+old.id+':scope:child','providerRecovery:'+old.id,'receive:'+old.id+':binding:call'];
  const other=['modReload:'+c.id,'runtimeIncident:'+x.id,'subagentCompletionSeen:'+x.id+':scope:child','daemonWakeConsent:'+pair.id,'turnHealthDelivery:'+pair.id+':'+x.id,'custom:'+old.id];
  for(const family of ['claudeContextHold','modReloadRestart','roomImageExposure','roomImageRejections','roomImageLog']){
    retired.push(family+':'+old.id);other.push(family+':'+c.id);
  }
  for(const key of [...retired,...other])store.setSetting(key,{present:true});
  store.setSetting('claudeApproval:'+message.id,{present:true});
  store.setSetting('takeover:'+c.id,{present:true});store.setSetting('takeover:'+c.id,null);
  assert.equal(store.rawSetting('takeover:'+c.id),undefined);
  store.setSetting('custom-null',null);
  const sql=(store as any).db as DatabaseSync;
  sql.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,'null',0)").run('embeddedWake:'+x.id);
  store.maintain({historyMaxAgeMs:1,peerMaxIdleMs:1},Date.now()+1000);
  for(const key of [...retired,'claudeApproval:'+message.id,'embeddedWake:'+x.id])assert.equal(store.rawSetting(key),undefined,key);
  for(const key of other)assert.deepEqual(store.setting(key),{present:true},key);
  assert.equal(store.rawSetting('custom-null'),'null');
  store.unpair(pair.id);store.maintain({historyMaxAgeMs:1},Date.now()+1000);
  assert.equal(store.pairById(pair.id),undefined);assert.equal(store.rawSetting('daemonWakeConsent:'+pair.id),undefined);
  assert.equal(store.rawSetting('turnHealthDelivery:'+pair.id+':'+x.id),undefined);
});

test('持续终态回复链仍受数量限制，原始回复 ID 与调用幂等保留',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id);let previous:string|undefined;
  const rows=[];
  for(let i=0;i<20;i++){
    const sender=i%2===0?c:x,m=store.accept(pair,sender,'回复 '+i,'chain-'+i,previous);store.transition(m.id,'contextObserved');
    rows.push({m,sender,previous});previous=m.id;
  }
  store.maintain({maxMessages:2});assert.equal(store.messages(100).length,2);
  const survivor=rows.at(-2)!;assert.equal(store.message(survivor.m.id).inReplyTo,survivor.previous);
  assert.throws(()=>store.message(survivor.previous!),/不存在/);
  assert.equal(store.accept(pair,survivor.sender,survivor.m.body,survivor.m.callId,survivor.previous).id,survivor.m.id);
});

test('nxref 和取件缓存共享数量/字节/年龄额度；终态快照过期后拒绝原始引用',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id),refs=new References(store);
  refs.capture(c,'a','甲'.repeat(20));refs.capture(c,'b','乙'.repeat(20));refs.capture(c,'c','丙'.repeat(20));
  store.maintain({maxReferences:2,maxReferenceBytes:200});
  assert.deepEqual(store.referenceCandidates(c.id).map(row=>row.id),['c','b']);
  const m=store.accept(pair,c,'nxref:agent:a','snapshot');refs.snapshot(m,'正确正文');store.transition(m.id,'runtimeQueued');
  store.setSetting('receive:'+x.id+':old',{messages:[{message_id:m.id,message:'缓存正文'}]});
  store.maintain({maxReferences:1,maxReferenceBytes:1});
  assert.throws(()=>refs.message(store.message(m.id)),/快照已过期/);assert.equal(store.setting('receive:'+x.id+':old'),undefined);
  refs.capture(c,'new','新答案');store.maintain({referenceMaxAgeMs:1},Date.now()+10);assert.deepEqual(store.referenceCandidates(c.id),[]);
});

test('混合取件缓存只要仍包含受保护的实际消息，就不受引用配额裁剪',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const pending=store.accept(pair,c,'待处理正文','cache-pending');
  const expired=store.accept(pair,c,'已完成正文','cache-expired');store.transition(expired.id,'responded');
  const mixed='receive:'+x.id+':mixed',finished='receive:'+x.id+':finished',missing='receive:'+x.id+':missing';
  store.setSetting(mixed,{messages:[{message_id:expired.id},{message_id:pending.id},{message_id:pending.id},{message_id:'absent'}]});
  store.setSetting(finished,{messages:[{message_id:expired.id}]});store.setSetting(missing,{messages:[{message_id:'absent'}]});
  const db=(store as any).db as DatabaseSync,prepare=db.prepare.bind(db),queries:string[]=[];
  t.mock.method(db,'prepare',(sql:string)=>{queries.push(sql);return prepare(sql);});
  store.maintain({historyMaxAgeMs:1,maxReferences:1,maxReferenceBytes:1},Date.now()+2000);
  assert.ok(store.setting(mixed));assert.equal(store.setting(finished),undefined);assert.equal(store.setting(missing),undefined);
  assert.equal(store.message(pending.id).body,'待处理正文');assert.throws(()=>store.message(expired.id),{code:'message_missing'});
  for(const [fragment,args] of [['$.messages',['receive:','receive;']],['octet_length(value)',['ref:','ref;','receive:','receive;']]] as const){
    const sql=queries.find(text=>text.includes(fragment));assert.ok(sql);
    const details=prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail).join('\n');
    assert.match(details,/SEARCH (?:s|settings) USING INDEX .*\(key>\? AND key<\?\)/);
  }
});

test('无待保护消息时取件仍按字节计费，事件按未裁剪前的序号名次和年龄独立过期',t=>{
  const {store}=fixture(t),db=(store as any).db as DatabaseSync,now=Date.now();
  const key='receive:多字节',value={messages:[{message:'中文😀'}]},bytes=Buffer.byteLength(JSON.stringify(value));
  store.setSetting(key,value);
  db.exec('DELETE FROM events');
  const insert=db.prepare("INSERT INTO events(seq,created_at,type,data) VALUES(?,?,'test','{}')");
  for(const seq of [1,3,8,19])insert.run(seq,seq===8?0:now);
  store.maintain({maxEvents:3,eventMaxAgeMs:1000,maxReferenceBytes:bytes},now);
  assert.deepEqual(store.events().map(row=>row.seq),[3,19]);
  assert.deepEqual(store.setting(key),value);
  store.maintain({maxReferenceBytes:bytes-1},now);
  assert.equal(store.setting(key),undefined);
});

test('消息提示缓存按完整消息键保留，清除已过期、缺失、后缀或前缀大小写不同的孤儿键',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id),pending=store.accept(pair,c,'待处理正文','tip-pending');
  const expired=store.accept(pair,c,'已完成正文','tip-expired');store.transition(expired.id,'responded');
  const retained=[],removed=[];
  for(const prefix of ['communicationTip:message:','syncTip:message:']){
    retained.push(prefix+pending.id);
    removed.push(prefix+expired.id,prefix+'absent',prefix+pending.id+':extra',prefix.toUpperCase()+pending.id);
  }
  const unrelated='custom:communicationTip:message:absent';retained.push(unrelated);
  for(const key of [...retained,...removed])store.setSetting(key,{present:true});
  store.maintain({historyMaxAgeMs:1},Date.now()+2000);
  for(const key of retained)assert.deepEqual(store.setting(key),{present:true},key);
  for(const key of removed)assert.equal(store.setting(key),undefined,key);
});

test('归档空配对和长期离线死会话被回收，当前配对与活进程保留',t=>{
  const temp=temporaryDirectory(),home=temp.directory,filename=path.join(home,'history.db'),store=new Store(filename);t.after(async()=>{store.close();await temp.cleanup();});
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),archived=store.pair(c.id,x.id);store.unpair();
  store.deactivate(c.id);store.updatePeer(c.id,{state:'offline'});
  const live=store.register(registration('claude','live')),current=store.pair(live.id,x.id);
  const dead=store.register(registration('codex','dead'));store.deactivate(dead.id);store.updatePeer(dead.id,{state:'offline'});
  store.setSetting('codexFinalForward:'+dead.id,{final:'应随死会话清理的最终回复'});
  store.setSetting('codexFinalForwardStreak:'+archived.id,{used:2});store.setSetting('codexFinalForwardStreak:'+current.id,{used:1});
  store.setSetting('windowRecoveryPending',{[dead.id]:{peerId:dead.id},[live.id]:{peerId:live.id}});
  store.setSetting('managedSessionConflict:'+live.id,{memberId:dead.id});store.setSetting('managedSessionConflict:'+dead.id,{memberId:c.id});
  const later=Date.now()+2000;store.maintain({historyMaxAgeMs:1000,peerMaxIdleMs:1000},later);
  assert.equal(store.currentPair()?.id,current.id);assert.equal(store.peer(live.id).id,live.id);assert.equal(store.peer(x.id).id,x.id);
  assert.throws(()=>store.peer(dead.id),/不存在/);assert.throws(()=>store.peer(c.id),/不存在/);
  assert.equal(store.setting('codexFinalForward:'+dead.id),undefined);assert.equal(store.setting('codexFinalForwardStreak:'+archived.id),undefined);
  assert.equal(store.setting('codexFinalForwardStreak:'+current.id),undefined,'旧转发账本即使仍配对也应删除');
  assert.deepEqual(store.setting('windowRecoveryPending'),{[live.id]:{peerId:live.id}});assert.equal(store.setting('managedSessionConflict:'+live.id),undefined);assert.equal(store.setting('managedSessionConflict:'+dead.id),undefined);
});

test('旧数据库迁移保留引用，配置只合并默认值，轮转保留指定备份',t=>{
  assert.equal(DEFAULT_RETENTION.maxReferences,1024);assert.equal(DEFAULT_RETENTION.maxReferenceBytes,128*1024*1024);assert.equal(DEFAULT_RETENTION.logMaxBytes,8*1024*1024);assert.equal(DEFAULT_RETENTION.logBackups,2);
  const temp=temporaryDirectory(),home=temp.directory,filename=path.join(home,'legacy.db');
  const db=new DatabaseSync(filename);db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)');db.prepare('INSERT INTO settings VALUES(?,?)').run('ref:agent:legacy:a',JSON.stringify('旧答案'));db.close();
  const store=Store.openBroker(filename);t.after(async()=>{store.close();await temp.cleanup();});assert.equal(store.setting('ref:agent:legacy:a'),'旧答案');store.maintain();assert.equal(store.setting('ref:agent:legacy:a'),'旧答案');
  const configFile=path.join(home,'config.json'),raw=JSON.stringify({retention:{maxEvents:42}});writeFileSync(configFile,raw,'utf8');
  assert.equal(loadConfig(home).retention?.maxEvents,42);assert.equal(loadConfig(home).retention?.maxReferenceBytes,DEFAULT_RETENTION.maxReferenceBytes);assert.equal(readFileSync(configFile,'utf8'),raw);
  assert.equal(loadConfig(home).retention?.maxReferences,1024);assert.equal(loadConfig(home).retention?.logMaxBytes,8*1024*1024);
  writeFileSync(configFile,JSON.stringify({retention:{maxReferences:19,maxReferenceBytes:1024,logMaxBytes:2048}}),'utf8');
  const overridden=loadConfig(home).retention!;assert.equal(overridden.maxReferences,19);assert.equal(overridden.maxReferenceBytes,1024);assert.equal(overridden.logMaxBytes,2048);
  writeFileSync(configFile,JSON.stringify({retention:{logBackups:0}}),'utf8');assert.equal(loadConfig(home).retention?.logBackups,0);
  writeFileSync(configFile,JSON.stringify({retention:{maxEvents:42,logBackups:-1}}),'utf8');
  assert.throws(()=>readConfiguration(home),/retention\.log_backups/);
  const fallback=runtimeConfiguration(home);
  assert.match(fallback.problem!.zh,/config\.json.*retention\.log_backups/);
  assert.equal(fallback.fallback,'valid-fields');
  assert.equal(fallback.config.retention?.maxEvents,42);
  assert.equal(loadConfig(home).retention?.logBackups,DEFAULT_RETENTION.logBackups);
  const log=path.join(home,'broker.log');
  for(const text of ['第一代','第二代','第三代']){writeFileSync(log,text,'utf8');assert.equal(rotateLog(log,1,2),true);}
  assert.equal(readFileSync(log+'.1','utf8'),'第三代');assert.equal(readFileSync(log+'.2','utf8'),'第二代');assert.equal(existsSync(log+'.3'),false);
});
