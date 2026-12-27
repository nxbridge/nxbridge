import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { statement } from '../storage/sql-statements.js';
import {storeWork} from '../shared/workload.js';
import { fixture } from './support/broker-fixture.js';
import { IdleNotices } from '../broker/health/idle-notices.js';
import { PairAnomalies } from '../broker/pairing/pair-anomalies.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {emptyDeliveryCounts} from '../broker/health/contracts.js';
import {endpointMayBeActive,repairRoomSchema} from '../storage/schema-rooms.js';
import { VERSION } from '../version.js';

test('调用计数只出现在本机全局诊断，不带消息原文或调用参数',async t=>{
  const {broker,store,c,x}=fixture(t);
  store.pair(c.id,x.id);
  const actor={host:c.host,sessionId:c.sessionId!,callId:'不可出现在计数器的调用编号'};
  const scoped=await broker.dispatch('status',{actor,heartbeat:true}) as any;
  assert.equal(scoped.capabilities?.brokerTraffic,undefined);
  await broker.dispatch('messages.pending-hint',actor);
  const global=()=>(broker.status() as any).capabilities.brokerTraffic;
  const before=global();
  assert.deepEqual(before.members,[{peerId:c.id,counts:{heartbeat:1,hint:1}}]);
  assert.equal(before.rolloutCache.budgetBytes,128*1024*1024);
  assert.ok(before.memoryBytes.rss>0&&before.memoryBytes.heapUsed>0);
  assert.ok(!JSON.stringify(before).includes(actor.callId));
  await broker.dispatch('messages.pending-hint',actor);
  assert.equal(global().totals.hint,2);
  assert.equal(before.totals.hint,1);
});

test('活动端点索引忽略旧停用代次并保留历史、绑定优先级和兼容行',t=>{
  const {store,c,x}=fixture(t),db=(store as unknown as {db:DatabaseSync}).db;
  const prepare=db.prepare.bind(db);
  let allActiveQuery:string|undefined;
  t.mock.method(db,'prepare',(sql:string)=>{
    if(sql.includes(endpointMayBeActive)&&!sql.includes('peer_id=?'))allActiveQuery=sql;
    return prepare(sql);
  });
  const codex=store.endpoint(x.id)!,claude=store.endpoint(c.id)!;
  const insert=db.prepare('INSERT INTO endpoints(peer_id,epoch,data) VALUES(?,?,?)');
  for(let n=0;n<22;n++){
    const epoch='旧代次-'+n;insert.run(x.id,epoch,JSON.stringify({...codex,epoch,active:false}));
  }
  const samples=[undefined,null,0,false,'',1,'旧版真值'];
  for(const [n,active] of samples.entries()){
    const epoch='兼容代次-'+n;insert.run(x.id,epoch,JSON.stringify({...codex,epoch,mode:'embedded',active}));
  }
  insert.run(x.id,'坏端点','{损坏');
  const active=store.activeEndpoints(x.id),expected=store.endpoints(x.id).filter(endpoint=>endpoint.active);
  assert.deepEqual(active,expected);
  assert.deepEqual(active.map(endpoint=>endpoint.epoch).sort(),[codex.epoch,'兼容代次-5','兼容代次-6'].sort());
  assert.deepEqual(store.activeEndpoints(),store.endpoints().filter(endpoint=>endpoint.active));
  assert.ok(store.faults.status().some(row=>row.stage.includes('坏端点')));
  assert.equal(store.endpoint(x.id)?.epoch,codex.epoch,'直接端点优先于旧兼容端点');
  store.saveEndpoint({...codex,epoch:'第二个直接端点'});
  assert.throws(()=>store.endpoint(x.id),{code:'ambiguous_endpoint'});
  store.deactivate(x.id,'第二个直接端点');
  assert.equal(store.endpoint(x.id)?.epoch,codex.epoch);
  assert.ok(store.bindings.current(c.id));
  store.saveEndpoint({...claude,epoch:'同窗口后台',mode:'app-server'});
  assert.equal(store.endpoint(c.id)?.epoch,claude.epoch,'原生用户绑定保留前台端点');

  const allActive=store.endpoints().filter(endpoint=>endpoint.active);
  assert.deepEqual(store.activeEndpoints(),allActive,'跨成员端点按全局登记顺序返回');
  const peerQuery='SELECT * FROM endpoints WHERE '+endpointMayBeActive+' AND peer_id=? ORDER BY epoch';
  const plan=(sql:string,...bindings:string[])=>prepare('EXPLAIN QUERY PLAN '+sql).all(...bindings).map(row=>row.detail).join('\n');
  const assertIndexed=()=>{
    assert.ok(allActiveQuery);
    assert.match(plan(peerQuery,x.id),/SEARCH endpoints USING INDEX endpoint_active/);
    assert.match(plan(allActiveQuery),/SCAN endpoints USING INDEX endpoint_active/);
  };
  assertIndexed();
  db.exec('DROP INDEX endpoint_active');
  assert.deepEqual(store.activeEndpoints(x.id),active,'旧账本未修复索引时仍返回相同端点');
  assert.deepEqual(store.activeEndpoints(),allActive);
  repairRoomSchema(db);repairRoomSchema(db);
  assertIndexed();
  store.deactivate(x.id);
  assert.deepEqual(store.activeEndpoints(x.id),[]);
  assert.equal(store.endpoints(x.id).length,31,'停用保留旧代次及其完整信息');
});

test('代表性长历史的空闲监控只读取元数据，保留未回复和正文边界',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),body='历史正文'.repeat(4096),large='长正文'.repeat(29126);
  let protectedId='',originalId='';
  f.store.transaction(()=>{
    for(let n=0;n<1024;n++){
      const message=f.store.accept(pair,n%2?f.c:f.x,n===0||n===1022?large:body,'history-'+n);
      f.store.transition(message.id,'contextObserved','原生上下文证据');
      if(n===0)originalId=message.id;
    }
    const pending=f.store.accept(pair,f.c,'尚未答复的近期任务','protected');protectedId=pending.id;
    f.store.transition(pending.id,'contextObserved','原生上下文证据');
    const replay=f.store.accept(pair,f.x,large,'replay');f.store.transition(replay.id,'contextObserved','原生上下文证据');
  });
  assert.ok(f.store.seenUnansweredFacts(pair.id,f.x.id).some(message=>message.id===protectedId));
  const facts=f.store.deliveryIssueFacts(pair.id,f.x.id);assert.ok(facts.every(message=>!('body'in message)));

  t.mock.method(f.store,'messagesFor',()=>{throw Error('健康监控不能物化全历史正文');});
  const notices=new DeliveryHealth(f.store),idle=new IdleNotices(f.store,notices),anomalies=new PairAnomalies(f.store,notices,VERSION);
  t.mock.timers.tick(180000);
  const cpu=process.cpuUsage(),began=performance.now();
  for(let n=0;n<50;n++){idle.observe(pair,f.store.peer(f.x.id),2);anomalies.observe(pair,f.store.peer(f.x.id));}
  const used=process.cpuUsage(cpu);
  assert.equal(f.store.message(protectedId).body,'尚未答复的近期任务');assert.equal(f.store.message(originalId).body,large);
  t.diagnostic(JSON.stringify({historyRows:1026,largeBodyBytes:Buffer.byteLength(large),sweeps:50,wallMs:performance.now()-began,cpuMs:(used.user+used.system)/1000,fullHistoryBodyReads:0,scope:'isolated repeated idle/anomaly observers; SQLite retains full bodies; no model or OS process query'}));
});

test('原生事件复制量不随停用端点增加，已登记但来源不明的线程不能当作新线程',t=>{
  const {store,codex,broker,c,x}=fixture(t),sender=store.endpoint(x.id)!;
  store.pair(c.id,x.id);
  t.mock.method(broker.providerPauses,'codexAccountPeers',()=>[x.id]);
  const accounts=t.mock.method(broker.providerPauses,'observeCodexAccount');
  const emit=(threadId=x.sessionId!,address=sender.address)=>{
    broker.health.forget(address);
    codex.emit('native',{address,sender,message:{method:'hook/completed',params:{threadId,turnId:'本轮',run:{source:'user'}}}});
    return broker.health.get(address,threadId)?.turnId;
  };
  const copies=()=>{
    const before=storeWork.copyJson;
    assert.equal(emit(),'本轮');
    for(const method of ['account/updated','account/rateLimits/updated'])
      codex.emit('native',{address:sender.address,message:{method,params:{authMode:'apikey'}}});
    return storeWork.copyJson-before;
  };
  const baseline=copies();
  for(let i=0;i<16;i++)store.saveEndpoint({...sender,epoch:'停用-'+i,active:false});
  assert.equal(copies(),baseline);
  assert.deepEqual(accounts.mock.calls.map(call=>call.arguments[2].map(row=>row.endpoint.epoch)),Array(4).fill([sender.epoch]));
  const sessions=t.mock.method(store,'peersForSession');
  assert.equal(emit('尚未登记'),'本轮');
  assert.equal(emit(x.sessionId!,'unix://另一地址'),undefined);
  assert.equal(sessions.mock.callCount(),2);

  const db=(store as unknown as {db:DatabaseSync}).db;
  db.prepare('INSERT INTO endpoints(peer_id,epoch,data) VALUES(?,?,?)').run(x.id,'旧记录',
    JSON.stringify({...sender,epoch:'旧记录'}).replace('{','{"active":false,'));
  assert.equal(emit(),undefined);
});

test('状态事件只选一次活动端点，异址歧义和旧代次不能改写现任状态',t=>{
  const {store,codex,x}=fixture(t),sender=store.endpoint(x.id)!;
  store.updatePeer(x.id,{state:'ready'});
  const active=t.mock.method(store,'activeEndpoints');
  const pause=(route=sender)=>codex.emit('state',x.sessionId,'paused',sender.address,route);
  pause({...sender,epoch:'旧代次'});
  assert.equal(active.mock.callCount(),1);
  assert.equal(store.peer(x.id).state,'ready');
  store.saveEndpoint({...sender,epoch:'另一端点',address:'unix://另一地址'});
  pause();assert.equal(store.peer(x.id).state,'ready');
  store.deactivate(x.id,'另一端点');
  pause();assert.equal(store.peer(x.id).state,'paused');
});

test('连续原生文本增量不查询成员 SQL，轮次与 hook 完成仍更新集成证据',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),address=f.store.endpoint(f.x.id)!.address;
  const peerReads=t.mock.method(f.store,'peers',f.store.peers.bind(f.store)),endpointReads=t.mock.method(f.store,'endpoints',f.store.endpoints.bind(f.store));
  const sessionReads=t.mock.method(f.store,'peersForSession',f.store.peersForSession.bind(f.store));
  const emit=(method:string,params:Record<string,unknown>={})=>f.codex.emit('native',{address,message:{method,params:{threadId:f.x.sessionId,turnId:'resource-turn',...params}}});
  const cpu=process.cpuUsage(),began=performance.now();
  for(let n=0;n<10000;n++)emit('item/agentMessage/delta',{delta:'继续'});
  const used=process.cpuUsage(cpu);
  assert.equal(peerReads.mock.callCount(),0);assert.equal(endpointReads.mock.callCount(),0);assert.equal(sessionReads.mock.callCount(),0);
  emit('turn/started',{turn:{id:'resource-turn'}});assert.ok(sessionReads.mock.callCount()>0);
  const key='integration:'+f.x.id;assert.equal(f.store.setting<any>(key).turnsWithoutHook,1);
  emit('hook/completed',{run:{source:'plugin',sourcePath:'nxbridge/hooks',status:'completed'}});
  assert.equal(f.store.setting<any>(key).turnsWithoutHook,0);assert.equal(f.store.currentPair()!.id,pair.id);
  emit('hook/completed',{run:{source:'plugin',sourcePath:'nxbridge/hooks',status:'failed',eventName:'postToolUse',startedAt:1000,completedAt:4000,durationMs:3000,entries:[{kind:'error',text:'hook timed out after 3s'},{kind:'stdout',text:'不应保存的命令正文'}]}});
  for(const text of ['invalid JSON EPIPE 同一会话的下一次失败 token=不可见','closed ECONNRESET'])
    emit('hook/completed',{run:{source:'plugin',sourcePath:'nxbridge/hooks',status:'failed',eventName:'postToolUse',entries:[{kind:'error',text}]}});
  assert.doesNotMatch(JSON.stringify([f.store.setting(key),f.broker.status()]),/localErrorShape|EPIPE|ECONNRESET|不可见|同一会话的下一次失败/);
  for(let i=0;i<2;i++)emit('hook/completed',{run:{source:'plugin',sourcePath:'nxbridge/hooks',status:'failed',eventName:'postToolUse',durationMs:3000,entries:[{kind:'error',text:'command failed: 私有命令 exit status '+(126+i)}]}});
  const failed=f.store.events(0,1000).filter(row=>row.type==='hook.native.failed');assert.equal(failed.length,3);
  const {epoch,runtimeId}=f.store.endpoint(f.x.id)!;
  assert.deepEqual(failed[0]!.data,{peerId:f.x.id,sessionId:f.x.sessionId,turnId:'resource-turn',event:'postToolUse',startedAt:1000,completedAt:4000,durationMs:3000,code:'hook_native_failed',cause:'host_timeout',epoch,...(runtimeId?{runtimeId}:{}),detail:'hook timed out after 3s'});
  assert.deepEqual(failed.map(row=>(row.data as {cause:string}).cause),['host_timeout','unknown','execution_failed']);
  assert.deepEqual(failed.map(row=>(row.data as {localErrorShape?:unknown}).localErrorShape),[
    undefined,{sampledErrors:1,keywords:['invalid','json'],errno:'EPIPE'},{sampledErrors:1,keywords:[],exitStatus:126}
  ]);
  const events=await f.broker.dispatch('events',{}) as {type:string}[];
  assert.equal(events.filter(row=>row.type==='hook.native.failed').length,3);
  assert.doesNotMatch(JSON.stringify(events),/localErrorShape|EPIPE|不可见/);
  const timing=f.broker.pairAnomalies.hookTimings(f.x)!;
  assert.equal(timing.failure?.count,2);assert.equal(timing.failure?.cause,'execution_failed');
  assert.ok(timing.failure!.lastAt>=timing.failure!.firstAt);
  assert.doesNotMatch(JSON.stringify([failed,f.store.setting(key),f.broker.status()]),/私有命令|不应保存|同一会话的下一次失败|不可见/);
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,runtimeId:'replacement'});
  const evidence=f.broker.pairAnomalies.evidence(f.x);
  assert.equal(evidence.nativeHookFailure,undefined);assert.equal(evidence.hookTimeouts,undefined);assert.equal(evidence.hookError,undefined);
  t.diagnostic(JSON.stringify({nativeDeltas:10000,deltaPeerQueries:0,deltaEndpointQueries:0,wallMs:performance.now()-began,cpuMs:(used.user+used.system)/1000,scope:'native progress remains observed; lifecycle/hook evidence still resolves current member'}));
});

test('队列元数据计数保留暂停、归档、收件人和状态过滤，避免复制长正文',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),body='长'.repeat(87380);
  for(let index=0;index<32;index++)f.store.accept(pair,index%2?f.c:f.x,body,'queue-'+index);
  const check=()=>{for(const id of [undefined,f.c.id,f.x.id]){
    const count=f.store.pending(id).length;
    assert.equal(f.store.pendingCount(id),count);
    if(id)assert.equal(f.store.hasPendingPairMessage(id),count>0);
  }};
  check();const message=f.store.pending(f.x.id)[0]!;f.store.claim(message.id);check();
  const started=performance.now();for(let index=0;index<50;index++)f.store.pending();const fullMs=performance.now()-started;
  const began=performance.now();for(let index=0;index<50;index++)f.store.pendingCount();const countMs=performance.now()-began;
  f.store.setPaused(true,pair.id);check();assert.equal(f.store.pendingCount(),0);
  f.store.setPaused(false,pair.id);check();assert.equal(f.store.pendingCount(),31);
  f.store.unpair(pair.id);check();assert.equal(f.store.pendingCount(),0);
  t.diagnostic(JSON.stringify({queueRows:32,bodyBytes:Buffer.byteLength(body),iterations:50,fullBodyMs:fullMs,metadataCountMs:countMs,scope:'same paused/archive/state/recipient filters; isolated SQLite read cost only'}));
});

for(const legacy of [false,true])test(`第 ${legacy?5:6} 版账本按待处理状态取件对账，按配对读取正文保持行号顺序`,t=>{
  const {store,c,x}=fixture(t,{},undefined,legacy),pair=store.pair(c.id,x.id),db=(store as any).db as DatabaseSync;
  const first=store.accept(pair,c,'第一条','plan-1'),second=store.accept(pair,x,'第二条','plan-2'),third=store.accept(pair,c,'第三条','plan-3');
  store.transition(first.id,'runtimeQueued');store.transition(second.id,'unknown');
  const prepare=db.prepare.bind(db),observed:string[]=[];
  t.mock.method(db,'prepare',(sql:string)=>{observed.push(sql);return prepare(sql);});
  const plan=(operation:()=>unknown,args:string[]=[])=>{
    observed.length=0;const value=operation();assert.equal(observed.length,1);
    const sql=observed[0]!;
    return {value,details:prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail).join('\n')};
  };
  const pending=plan(()=>store.pendingFacts()),recipients=plan(()=>store.pendingRecipients()),reconcile=plan(()=>store.reconcilable());
  const targeted=plan(()=>store.pendingFacts(x.id),[x.id]);
  assert.deepEqual(pending.value,[{id:third.id,pairId:pair.id,to:x.id,attempts:0}]);
  assert.deepEqual(targeted.value,pending.value);
  assert.deepEqual(recipients.value,[x.id]);assert.deepEqual(reconcile.value,[{id:first.id,to:x.id},{id:second.id,to:c.id}]);
  for(const result of [pending,recipients,reconcile,targeted])assert.match(result.details,/SEARCH .*(?:\(| AND )state=\?(?:\)| AND )/);
  const history=plan(()=>store.messagesFor(pair.id).map(message=>message.id),[pair.id]);
  assert.deepEqual(history.value,[first.id,second.id,third.id]);assert.match(history.details,/SEARCH .*\((?:pair_id|room_id)=\?\)/);
  assert.doesNotMatch(history.details,/TEMP B-TREE FOR ORDER BY/);
  const counts=plan(()=>store.deliveryCounts(pair.id,c.id),[pair.id,c.id,...(legacy?[]:Object.keys(emptyDeliveryCounts()))]);
  assert.deepEqual(counts.value,{...emptyDeliveryCounts(),accepted:1,runtimeQueued:1});
  assert.match(counts.details,legacy?/COVERING INDEX .*\(pair_id=\? AND sender=\?\)/:/COVERING INDEX .*\(state=\? AND room_id=\?\)/);
  assert.doesNotMatch(counts.details,/TEMP B-TREE FOR GROUP BY/);
});

test('多种查询与维护交错后继续复用热语句',t=>{
  const {store}=fixture(t),db=(store as any).db as DatabaseSync,sql='SELECT data FROM peers WHERE id=?',hot=statement(db,sql);
  for(let index=0;index<140;index++)statement(db,'SELECT '+index);
  store.maintain();
  assert.equal(statement(db,sql),hot);
});

test('更换成员按状态和所属房间查双向积压，允许未领取时仍保留重试和欠答',t=>{
  const {store,c,x}=fixture(t),ledger=store.rooms,room=ledger.create([c.id,x.id]),db=(store as any).db as DatabaseSync;
  const peer=store.placeholder('codex',x.cwd),other=ledger.create([peer.id]);
  const outsider=ledger.membership(other.id,peer.id)!.id;
  const {message}=ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId:'任务',body:'请回复',
    addressees:[{peerId:x.id,replyRequired:true}]});
  const copy=ledger.deliveryFor(message.id,x.id)!;
  const prepare=db.prepare.bind(db),queries:string[]=[];
  t.mock.method(db,'prepare',(sql:string)=>{queries.push(sql);return prepare(sql);});
  const work=(id:string)=>[ledger.hasReplacementWork(id),ledger.hasReplacementWork(id,true)];
  assert.deepEqual(work(outsider),[false,false]);
  assert.deepEqual(work(message.senderMembershipId),[true,false]);
  assert.deepEqual(work(copy.membershipId),[true,false]);
  const plan=queries.flatMap(sql=>prepare('EXPLAIN QUERY PLAN '+sql).all(...Array.from(sql.matchAll(/\?/g),()=>null)))
    .map(row=>row.detail).join('\n');
  assert.match(plan,/SEARCH .* USING (?:COVERING )?INDEX room_recipient_state \(state=\? AND room_id=\?/);
  assert.doesNotMatch(plan,/room_recipient_state \(state=\?\)/);
  assert.match(plan,/SEARCH .* USING (?:COVERING )?INDEX room_reply_duty\b/);
  assert.ok(ledger.claim(copy,'本轮'));
  assert.ok(ledger.transition(copy,'accepted'));
  assert.deepEqual(work(copy.membershipId),[true,true]);
  assert.ok(ledger.transition(copy,'contextObserved'));
  assert.deepEqual(work(message.senderMembershipId),[true,true]);
  assert.deepEqual(work(outsider),[false,false]);
});

test('欠答及发件状态按原文精确定位关闭记录，保留关闭人和话题边界',t=>{
  const {store,c,x}=fixture(t),ledger=store.rooms,room=ledger.create([c.id,x.id]),db=(store as any).db as DatabaseSync;
  const member=ledger.membership(room.id,c.id)!;
  const task=(callId:string)=>{
    const message=ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId,body:'任务',
      addressees:[{peerId:x.id,replyRequired:true}]}).message;
    ledger.transition(ledger.deliveryFor(message.id,x.id)!,'contextObserved');
    return message;
  };
  const closed=task('closed'),other=task('open');
  ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId:'close-own',body:'结束',
    inReplyTo:closed.id,intent:'close',topic:{id:'closed-topic',close:true},addressees:[{peerId:x.id,replyRequired:false}]});
  ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,callId:'close-foreign',body:'结束',
    inReplyTo:other.id,intent:'close',resolves:[],topic:{id:'other-topic',close:true},addressees:[{peerId:c.id,replyRequired:false}]});
  const prepare=db.prepare.bind(db),queries:string[]=[];
  t.mock.method(db,'prepare',(sql:string)=>{queries.push(sql);return prepare(sql);});
  assert.deepEqual(ledger.replyDuties({owingMemberId:x.id}).map(duty=>duty.messageId),[other.id]);
  assert.deepEqual(ledger.replyDuties({waitingMemberId:c.id}).map(duty=>duty.messageId),[other.id]);
  assert.deepEqual(ledger.replyDuties({}).map(duty=>duty.messageId),[other.id]);
  const outbound=ledger.outboundFacts(room.id,member.id);
  assert.deepEqual(outbound.totals.filter(entry=>entry.bucket==='awaiting_reply'),[{peerId:x.id,bucket:'awaiting_reply',count:1}]);
  const closureQueries=queries.filter(sql=>sql.includes('FROM room_messages closure'));
  assert.equal(closureQueries.length,4);
  let classifiedPlan='';
  for(const sql of closureQueries){
    const bindings=Array.from(sql.matchAll(/\?/g),()=>null);
    const rows=prepare('EXPLAIN QUERY PLAN '+sql).all(...bindings);
    const plan=rows.map(row=>row.detail).join('\n');
    assert.match(plan,/SEARCH closure USING COVERING INDEX room_reply_closure \(room_id=\? AND in_reply_to=\? AND sender_membership_id=\?\)/);
    if(sql.includes("AND r.kind='room' AND d.state='contextObserved'")&&!sql.includes('d.peer_id=?'))
      assert.match(plan,/SEARCH d USING (?:COVERING )?INDEX room_reply_duty/);

    const classified=rows.find(row=>row.detail==='MATERIALIZE classified');
    if(classified){
      classifiedPlan=rows.filter(row=>row.parent===classified.id).map(row=>row.detail).join('\n');
      assert.match(plan,/SEARCH reply USING (?:COVERING )?INDEX room_message_reply \(room_id=\? AND in_reply_to=\?/);
    }
  }
  assert.match(classifiedPlan,/(?:SEARCH|SCAN) d USING (?:COVERING )?INDEX room_outbound_candidate\b/);
});

for(const legacy of [false,true])test(`第 ${legacy?5:6} 版审批巡检先找键范围，再读对应消息`,t=>{
  const {store,c,x}=fixture(t,{},undefined,legacy),pair=store.pair(c.id,x.id),db=(store as any).db as DatabaseSync;
  const body='需要批准\0的正文',message=store.accept(pair,x,body,'approval'),other=store.accept(pair,x,'其他消息','null-approval');
  const approval={receivedAt:Date.now(),durationVerified:true,scope:'fixture',noticeIds:[]};
  store.setSetting('unrelatedApproval:'+message.id,approval);
  store.setSetting('claudeApproval:missing-message',approval);
  store.setSetting('claudeApproval:'+other.id,null);
  const prepare=db.prepare.bind(db),queries:string[]=[];
  t.mock.method(db,'prepare',(sql:string)=>{queries.push(sql);return prepare(sql);});
  assert.deepEqual(store.inboundApprovals(),[]);
  const sql=queries.find(sql=>sql.includes('s.value AS approval'));assert.ok(sql);
  const plan=prepare('EXPLAIN QUERY PLAN '+sql).all('claudeApproval:'.length+1,'claudeApproval:','claudeApproval;')
    .map(row=>row.detail).join('\n');
  assert.match(plan,/^SEARCH s USING INDEX .*\(key>\? AND key<\?\)/);
  assert.doesNotMatch(plan,/\bSCAN (?:m|d|room_messages|message_recipients)\b/);
  store.setSetting('claudeApproval:'+message.id,approval);
  assert.deepEqual(store.inboundApprovals(),[{message,approval}]);
});

test('房间投递异常只从当前收件代次计算一次已读水位',t=>{
  const {store,c,x}=fixture(t),ledger=store.rooms,room=ledger.create([c.id,x.id]),db=(store as any).db as DatabaseSync;
  const member=ledger.membership(room.id,x.id)!;
  const send=(senderId:string,recipient:string,callId:string,state:'unknown'|'runtimeQueued'|'contextObserved')=>{
    const message=ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId,callId,body:'投递',
      addressees:[{peerId:recipient,replyRequired:false}]}).message;
    ledger.transition(ledger.deliveryFor(message.id,recipient)!,state);
    return message;
  };
  const expired=send(c.id,x.id,'old-unknown','unknown');
  const queued=send(c.id,x.id,'still-queued','runtimeQueued');
  send(c.id,x.id,'seen','contextObserved');
  const recent=send(c.id,x.id,'recent-unknown','unknown');
  send(x.id,c.id,'reverse','contextObserved');
  const prepare=db.prepare.bind(db),queries:string[]=[];
  t.mock.method(db,'prepare',(sql:string)=>{queries.push(sql);return prepare(sql);});
  assert.deepEqual(store.deliveryIssueFacts(room.id,x.id).map(message=>message.id),[queued.id,recent.id]);
  assert.equal(ledger.deliveryFor(expired.id,x.id)?.state,'unknown');
  const sql=queries.find(sql=>sql.includes('SELECT MAX(history.accepted_order)'));assert.ok(sql);
  const plan=prepare('EXPLAIN QUERY PLAN '+sql).all(member.id,room.id,member.id).map(row=>row.detail).join('\n');
  assert.match(plan,/room_message_order/);
  assert.equal(store.roomLastContact(room.id,c.id,x.id),recent.createdAt);
  const contact=queries.find(sql=>sql.includes('SELECT m.created_at FROM room_messages m'));assert.ok(contact);
  const contactPlan=prepare('EXPLAIN QUERY PLAN '+contact).all(room.id,room.id,c.id,room.id,x.id).map(row=>row.detail).join('\n');
  assert.match(contactPlan,/room_sender_order/);
  assert.doesNotMatch(contactPlan,/TEMP B-TREE/);
  assert.match(plan,/SCALAR SUBQUERY/);
  assert.doesNotMatch(plan,/CORRELATED SCALAR SUBQUERY/);
  assert.equal(ledger.unsettledSince(member.id),Math.min(expired.createdAt,queued.createdAt,recent.createdAt));
  assert.equal(ledger.hasUnsettled(member.id),true);
  assert.equal(ledger.hasUnsettled(ledger.membership(room.id,c.id)!.id),false);
  assert.equal(ledger.unsettledSince(ledger.membership(room.id,c.id)!.id),undefined);
  const receiptQuery=queries.find(sql=>sql.includes('min(m.created_at) AS since'));assert.ok(receiptQuery);
  assert.match(prepare('EXPLAIN QUERY PLAN '+receiptQuery).all(member.id).map(row=>row.detail).join('\n'),/SEARCH d USING (?:COVERING )?INDEX room_receipt_pending/);
});
