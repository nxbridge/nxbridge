import assert from 'node:assert/strict';
import type {DatabaseSync} from 'node:sqlite';
import test,{type TestContext} from 'node:test';
import {Store} from '../storage/store.js';
import {observedRows,statement} from '../storage/sql-statements.js';
import {ledgerVersion,repairRoomSchema} from '../storage/schema-rooms.js';
import {BrokerPerf} from '../broker/health/broker-perf.js';
import {storeWork} from '../shared/workload.js';
import {codexRuntimeEndpoint} from '../hosts/codex/codex-lineage.js';
import {codexUserWindow} from '../types.js';
import {registration} from './support/registration.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {IdleNotices} from '../broker/health/idle-notices.js';
import {GroupHealthNotices} from '../broker/health/group-health-notices.js';
import {PairAnomalies} from '../broker/pairing/pair-anomalies.js';
import {claimRoomBatch,observeRoomBatch,type BatchReceipt} from '../broker/rooms/runtime.js';
import {MOD_REVISION} from '../mod-revision.js';
import {emptyDeliveryCounts} from '../broker/health/contracts.js';

function setup(t:TestContext,legacy=false){
  const store=legacy?Store.openLegacyFixture(':memory:'):Store.openBroker(':memory:');
  t.after(()=>store.close());
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),pair=store.pair(c.id,x.id);
  const db=(store as unknown as {db:DatabaseSync}).db;
  return{store,c,x,pair,db};
}

test('巡检按当前状态取成员，改行、回滚和坏记录不会污染下一次忙碌或暂停观察',t=>{
  const {store,c,x,db}=setup(t);
  const past=store.placeholder('codex',c.cwd);
  store.updatePeer(past.id,{state:'offline'});
  store.updatePeer(c.id,{state:'busy'});store.updatePeer(x.id,{state:'paused'});
  const ids=(state:'paused'|'busy')=>store.patrolPeers(state).map(peer=>peer.id);
  assert.deepEqual(ids('paused'),[x.id]);assert.deepEqual(ids('busy'),[c.id]);
  assert.throws(()=>store.transaction(()=>{
    store.updatePeer(c.id,{state:'offline'});
    assert.deepEqual(ids('busy'),[]);
    throw Error('回滚');
  }),/回滚/);
  const damage=db.prepare("UPDATE peers SET data='{' WHERE id=?");
  damage.run(past.id);
  assert.deepEqual(ids('busy'),[c.id]);assert.deepEqual(ids('paused'),[x.id]);
  assert.ok(store.faults.status().some(row=>row.stage==='record:peer:'+past.id));
  store.updatePeer(x.id,{state:'ready'});
  assert.deepEqual(ids('paused'),[]);
});

test('巡检保留历史共享端点和用户窗口，不共享可变快照，改归属及修复坏行立即生效',t=>{
  const {store,x,db}=setup(t),route=store.endpoint(x.id)!;
  const window=()=>store.codexPatrolRoutes('window'),daemon=()=>store.codexPatrolRoutes('daemon').endpoints;
  store.updatePeer(x.id,{owner:'user',kind:'fork'});
  store.saveEndpoint({...route,active:false,daemon:{address:'known'}});
  store.withObservation(()=>{
    assert.deepEqual(window().peers.map(p=>p.id),[x.id]);
    const first=window().endpoints;
    assert.equal(first.length,1);first[0]!.daemon!.address='未保存';
    assert.equal(daemon()[0]!.daemon?.address,'known');
    store.updatePeer(x.id,{kind:'subagent'});
    assert.deepEqual(window(),{peers:[],endpoints:[]});
    assert.equal(daemon()[0]?.active,false);
    const stage='record:endpoint:'+x.id+':'+route.epoch;
    db.prepare("UPDATE endpoints SET data='{' WHERE peer_id=?").run(x.id);
    assert.deepEqual(daemon(),[]);
    assert.ok(store.faults.status().some(row=>row.stage===stage));
    store.saveEndpoint(route);
    assert.deepEqual(daemon(),[]);
    assert.ok(!store.faults.status().some(row=>row.stage===stage));
    store.updatePeer(x.id,{kind:'root'});
    assert.deepEqual(window().endpoints,[route]);
  });
});

test('路由巡检走部分索引和成员主键，旧账本缺索引及修复后保持登记顺序',t=>{
  const {store,c,x,db}=setup(t),prepare=db.prepare.bind(db),route=store.endpoint(x.id)!;
  const second=store.register(registration('codex','second'));
  store.updatePeer(second.id,{owner:'user',enabled:false,kind:'fork'});
  store.saveEndpoint({...route,epoch:'历史',active:false,daemon:{address:'known'},pendingContext:true});
  store.saveEndpoint({...route,epoch:'等待',pendingContext:true});
  store.saveEndpoint({...route,peerId:second.id,epoch:'另一窗口',pendingContext:true});
  for(let i=0;i<30;i++)store.saveEndpoint({...route,peerId:c.id,epoch:'无关-'+i});
  const all=store.endpoints(),peers=store.peers().filter(p=>p.sessionId&&codexUserWindow(p));
  const plans:string[]=[];
  t.mock.method(db,'prepare',(sql:string)=>{
    if(/SELECT .* FROM (endpoints|peers) WHERE/.test(sql))
      plans.push(...prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>String(row.detail)));
    return prepare(sql);
  });
  const check=()=>{
    assert.deepEqual(store.codexPatrolRoutes('window'),{peers,endpoints:all.filter(e=>peers.some(p=>p.id===e.peerId))});
    assert.deepEqual(store.codexPatrolRoutes('daemon').endpoints,all.filter(e=>e.daemon));
    assert.deepEqual(store.pendingContextEndpoints(),all.filter(e=>e.active&&e.pendingContext));
  };
  check();
  const plan=plans.join('\n');
  for(const index of ['peer_codex_window','endpoint_uncertain_peer','endpoint_daemon','endpoint_pending_context'])
    assert.match(plan,new RegExp('USING (?:COVERING )?INDEX '+index));
  assert.match(plan,/SEARCH endpoints USING .*\(peer_id=\?\)/);
  db.exec('DROP INDEX peer_codex_window; DROP INDEX endpoint_daemon; DROP INDEX endpoint_pending_context; DROP INDEX endpoint_uncertain_peer');
  check();
  repairRoomSchema(db);repairRoomSchema(db);
  check();
});

test('订阅巡检按活动端点和连接地址取并集，历史窗口增加不扩大候选和解码量',t=>{
  const {store,x,db}=setup(t),prepare=db.prepare.bind(db),active=store.endpoint(x.id)!;
  const prior={...active,epoch:'旧代次',active:false,address:'unix://旧连接|地址'};
  store.saveEndpoint(prior);
  const addresses=new Set([active.address,prior.address]);
  let sql='';
  t.mock.method(db,'prepare',(query:string)=>{
    if(query.includes('UNION ALL SELECT rowid FROM endpoints'))sql=query;
    return prepare(query);
  });
  const poll=()=>{
    const before=storeWork.jsonParse;
    const {peers,endpoints}=store.codexSubscriptionRoutes(addresses);
    return{members:peers.map(p=>p.id),epochs:endpoints.map(e=>e.epoch),decoded:storeWork.jsonParse-before};
  };
  const initial=poll();
  assert.deepEqual(initial.members,[x.id]);
  assert.deepEqual(initial.epochs,[active.epoch,prior.epoch]);
  assert.ok(initial.decoded<=4,'两个活动端点、一个旧连接及一个窗口成员');
  store.transaction(()=>{
    for(let i=0;i<512;i++){
      const id='历史-'+i;
      store.savePeer({...x,id,sessionId:id,state:'offline'});
      store.saveEndpoint({...prior,peerId:id,address:'unix://'+id});
    }
  });
  assert.deepEqual(poll(),initial);
  const before=storeWork.jsonParse;
  const copies=storeWork.copyJson;
  const scoped=store.withObservation(()=>store.codexSubscriptionRoutes(new Set([prior.address]),false));
  assert.equal(storeWork.copyJson,copies,'按连接地址临时查询的行无需写入观察缓存再复制');
  assert.deepEqual(scoped.endpoints.map(ep=>ep.epoch),[prior.epoch]);
  assert.deepEqual(scoped.peers.map(p=>p.id),[x.id]);
  assert.equal(storeWork.jsonParse-before,2,'明确退出只解码同址旧端点与成员');
  assert.ok(sql);
  const plan=prepare('EXPLAIN QUERY PLAN '+sql).all(JSON.stringify([0,...addresses])).map(row=>row.detail).join('\n');
  assert.match(plan,/SEARCH endpoints USING INTEGER PRIMARY KEY/);
  assert.match(plan,/SCAN endpoints USING (?:COVERING )?INDEX endpoint_active/);
  assert.match(plan,/SEARCH endpoints USING (?:COVERING )?INDEX endpoint_runtime_address/);
  assert.doesNotMatch(plan,/SCAN endpoints(?! USING (?:COVERING )?INDEX endpoint_active)/);
});

for(const legacy of [true,false])test(`${legacy?'旧':'当前'}账本订阅巡检保留转义与重复地址、实际归属以及坏行修复`,t=>{
  const {store,c,x,db}=setup(t,legacy),route=store.endpoint(x.id)!;
  const insert=db.prepare('INSERT INTO endpoints(peer_id,epoch,data) VALUES(?,?,?)');
  const raw=(epoch:string)=>JSON.stringify({...route,epoch,active:false});
  insert.run(c.id,'重复地址',raw('重复地址').replace('{','{"address":"其他地址",'));
  insert.run(x.id,'转义地址',raw('转义地址').replace('"address"','"addr\\u0065ss"'));
  const read=()=>store.codexSubscriptionRoutes(new Set([route.address])).endpoints.map(ep=>ep.epoch);
  const expected=store.codexPatrolRoutes('window').endpoints.map(ep=>ep.epoch);
  assert.deepEqual(read(),expected);
  const old=store.placeholder('codex',x.cwd);
  db.prepare('UPDATE peers SET data=? WHERE id=?').run(JSON.stringify({...x,sessionId:'旧会话'}),old.id);
  const scoped=store.codexSubscriptionRoutes(new Set([route.address]),false);
  assert.deepEqual(scoped.endpoints.map(ep=>ep.epoch),expected);
  assert.deepEqual(scoped.peers,store.codexPatrolRoutes('window').peers,'错列成员按实际归属和原登记顺序参与覆盖');
  const damaged=()=>store.faults.status().some(row=>row.stage==='record:endpoint:'+x.id+':坏行');
  insert.run(x.id,'坏行','{');
  assert.deepEqual(read(),expected);assert.ok(damaged());
  store.saveEndpoint({...route,epoch:'坏行',active:false,address:'unix://已停用'});
  read();assert.ok(!damaged(),'修复后即使不再命中任何候选也要解除故障');
  assert.deepEqual(read(),expected);
});

test('进程等待按地址查询，保留同代失活端点且不解码其他地址和旧进程',t=>{
  const {store,x,db}=setup(t),runtime={...store.endpoint(x.id)!,runtimeId:'当前代次'};
  const version=ledgerVersion(db);
  db.exec('DROP INDEX endpoint_runtime_address');
  store.saveEndpoint(runtime);
  const inactive={...runtime,active:false};
  store.saveEndpoint({...inactive,epoch:'已停用'});
  store.saveEndpoint({...inactive,epoch:'旧版缺少代次',pid:null,procStart:null,runtimeId:undefined});
  for(let i=0;i<4096;i++){
    const address='unix://other-'+i;
    store.saveEndpoint({...inactive,epoch:'其他地址-'+i,address,daemon:{address}});
  }
  for(let i=0;i<16;i++){
    store.saveEndpoint({...inactive,epoch:'其他进程-'+i,pid:process.pid+1});
    store.saveEndpoint({...inactive,epoch:'启动时间不同-'+i,procStart:'旧进程'});
    store.saveEndpoint({...inactive,epoch:'运行时不同-'+i,runtimeId:'旧代次'});
  }
  const prepare=db.prepare.bind(db);
  let sql='';
  t.mock.method(db,'prepare',(query:string)=>{
    if(query.startsWith('SELECT * FROM endpoints WHERE'))sql=query;
    return prepare(query);
  });
  const read=(indexed:boolean)=>(indexed?store.appServerCandidates(runtime):store.endpoints()).filter(ep=>codexRuntimeEndpoint(ep,runtime));
  const expected=read(false);
  assert.deepEqual(read(true),expected,'旧账本尚未补建索引时结果一致');
  const start=performance.now();
  repairRoomSchema(db);
  const repairMs=performance.now()-start;
  repairRoomSchema(db);
  assert.equal(ledgerVersion(db),version);
  assert.deepEqual(read(false),expected,'旧版查询仍能读取原端点');
  assert.deepEqual(read(true),expected);
  const plan=prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>row.detail).join('\n');
  assert.match(plan,/SEARCH endpoints USING INDEX endpoint_runtime_address/);
  const iterations=16;
  const measure=(indexed:boolean)=>{
    const perf=new BrokerPerf(),started=performance.now();
    for(let i=0;i<iterations;i++)read(indexed);
    const ms=performance.now()-started,snapshot=perf.snapshot();
    assert.ok('totals'in snapshot&&snapshot.totals);
    const {store:{jsonParse,endpointsScans},readBytesByFamily}=snapshot.totals;
    return{ms,jsonParse,endpointsScans,readBytes:Object.values(readBytesByFamily).reduce((sum,n)=>sum+n,0)};
  };
  const before=measure(false),after=measure(true);
  t.diagnostic(JSON.stringify({version,repairMs,plan,iterations,before,after}));
  assert.equal(after.jsonParse,3*iterations);
  assert.equal(after.endpointsScans,0);
});

test('进程等待保留重复键、转义键及缺少进程身份的记录，坏行单独诊断',t=>{
  const {store,x,db}=setup(t),runtime={...store.endpoint(x.id)!,runtimeId:'当前代次'};
  const insert=db.prepare('INSERT INTO endpoints(peer_id,epoch,data) VALUES(?,?,?)');
  const raw=(epoch:string)=>JSON.stringify({...runtime,epoch,active:false});
  insert.run(x.id,'重复地址',raw('重复地址').replace('{','{"address":"其他地址",'));
  insert.run(x.id,'转义键',raw('转义键').replace('"address"','"addr\\u0065ss"'));
  insert.run(x.id,'重复代次',raw('重复代次').replace('{','{"mode":"embedded","pid":-1,"procStart":"旧进程","runtimeId":"旧代次",'));
  insert.run(x.id,'坏行','{');
  const matching=()=>store.appServerCandidates(runtime).filter(ep=>codexRuntimeEndpoint(ep,runtime));
  const damaged=()=>store.faults.status().some(row=>row.stage==='record:endpoint:'+x.id+':坏行');
  assert.deepEqual(matching().map(ep=>ep.epoch),[runtime.epoch,'重复地址','转义键','重复代次']);
  assert.ok(damaged());
  store.saveEndpoint({...runtime,epoch:'坏行',active:false});
  assert.equal(matching().at(-1)?.epoch,'坏行');
  assert.ok(!damaged());
  const legacy={...runtime,pid:null,procStart:null,runtimeId:undefined};
  store.saveEndpoint({...runtime,epoch:'不同进程',active:false,pid:process.pid+1,procStart:'其他',runtimeId:'其他'});
  assert.deepEqual(store.appServerCandidates(legacy).filter(ep=>codexRuntimeEndpoint(ep,legacy)),
    store.endpoints().filter(ep=>codexRuntimeEndpoint(ep,legacy)));
});

for(const legacy of [true,false])test(`${legacy?'旧':'当前'}账本保留列与记录不符、转义键和旧式真值，回滚后重新核对`,t=>{
  const {store,c,x,db}=setup(t),route=store.endpoint(x.id)!;
  const insert=db.prepare('INSERT INTO endpoints(peer_id,epoch,data) VALUES(?,?,?)');
  const old=JSON.stringify({...route,epoch:'重复键',pendingContext:'旧真值',daemon:{address:'known'}})
    .replace('{','{"peerId":"other","pendingContext":false,"daemon":null,');
  insert.run(c.id,'重复键',old);
  insert.run(c.id,'转义键',JSON.stringify({...route,epoch:'转义键',pendingContext:1,daemon:true})
    .replace('"daemon"','"da\\u0065mon"').replace('"pendingContext"','"p\\u0065ndingContext"'));
  const peer=db.prepare('UPDATE peers SET data=? WHERE id=?');
  peer.run(JSON.stringify({...x,owner:'user',kind:'fork'}).replace('"codex"','"co\\u0064ex"'),x.id);
  const window=()=>store.codexPatrolRoutes('window');
  store.withObservation(()=>{
    const expected=store.endpoints().filter(e=>e.peerId===x.id);
    assert.deepEqual(window().endpoints,expected);
    assert.deepEqual(store.codexPatrolRoutes('daemon').endpoints,expected.filter(e=>e.daemon));
    assert.deepEqual(store.pendingContextEndpoints(),expected.filter(e=>e.pendingContext));
    assert.throws(()=>store.transaction(()=>{
      store.updatePeer(x.id,{sessionId:null});
      assert.deepEqual(window(),{peers:[],endpoints:[]});
      db.exec("DELETE FROM endpoints WHERE epoch IN ('重复键','转义键')");
      assert.deepEqual(store.pendingContextEndpoints(),[]);
      assert.deepEqual(store.codexPatrolRoutes('daemon').endpoints,[]);
      throw Error('撤销');
    }),/撤销/);
    assert.deepEqual(window().endpoints,expected);
    assert.equal(store.pendingContextEndpoints().length,2);
    peer.run('{',x.id);assert.deepEqual(window(),{peers:[],endpoints:[]});
    const fault=()=>store.faults.status().some(row=>row.stage==='record:peer:'+x.id);
    assert.ok(fault());
    peer.run(JSON.stringify({...x,owner:'nxbridge'}),x.id);
    assert.deepEqual(window(),{peers:[],endpoints:[]});assert.ok(!fault());
  });
});

test('同步观察在零写入事务中复用行，直接 SQL、保存点回滚和成员变化立即失效',t=>{
  const {store,c,x,pair,db}=setup(t);
  assert.equal(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum,2);
  store.setSetting('sample',{nested:[{v:1}]});
  const read=()=>store.setting<{nested:{v:number}[]}>('sample')!.nested[0]!;
  const settings=t.mock.method(statement(db,'SELECT value FROM settings WHERE key=?'),'get');
  const all=t.mock.method(statement(db,'SELECT id,data FROM peers ORDER BY rowid'),'all');
  const update=db.prepare("UPDATE settings SET value=json_set(value,'$.nested[0].v',?) WHERE key='sample'");
  store.withObservation(()=>{
    read().v=0;store.peers()[0]!.name='未保存';
    store.transaction(()=>{
      assert.equal(read().v,1);
      assert.equal(store.peers()[0]!.name,c.name);
      db.exec("UPDATE settings SET value='false' WHERE key='absent'");
    });
    assert.equal(read().v,1);
    assert.equal(store.peers()[0]!.name,c.name);
    assert.equal(settings.mock.callCount(),1);assert.equal(all.mock.callCount(),1);
    update.run(2);
    assert.equal(read().v,2);
    store.setSetting('key\0tail',1);assert.equal(store.setting('key\0tail'),1);
    store.setSetting('key\0tail',2);assert.equal(store.setting('key\0tail'),2);
    store.transaction(()=>{
      assert.throws(()=>store.transaction(()=>{update.run(3);assert.equal(read().v,3);throw Error('回滚');}),/回滚/);
      assert.equal(read().v,2);
    });
    store.pairs()[0]!.paused=true;
    assert.deepEqual(store.pairFor(x.id),pair);
    assert.equal(store.cooperationFor(c.id)?.paused,false);
    store.setPaused(true,pair.id);
    assert.equal(store.pairs()[0]!.paused,true);
    assert.equal(store.pairFor(x.id)?.paused,true);
    assert.equal(store.cooperationFor(c.id)?.paused,true);
  });
});

test('单个成员更新保留其他成员的行、空结果和配对，修改过的集合立即重读',t=>{
  const {store,c,x,pair,db}=setup(t);
  store.withObservation(()=>{
    store.peer(x.id);store.endpoints(x.id);store.activeEndpoints(x.id);store.bindings.current(x.id);
    store.setting('missing');store.pairFor(x.id);store.cooperationFor(x.id);store.pairs();
    store.peers();store.activeEndpoints();store.bindings.all();store.questions(true);
  });
  store.updatePeer(c.id,{name:'更新'});
  store.deactivate(c.id);
  store.bindings.activate({host:'claude',configHome:c.cwd,pid:process.pid,procStart:'test'},c.id,c.sessionId!,'test');
  db.prepare(`INSERT INTO questions(id,pair_id,actor_key,status,expires_at,data) VALUES('q',?,'a','pending',1,'{"id":"q"}')`).run(pair.id);
  store.withObservation(()=>{
    for(const key of ['peer:'+x.id,'endpoints:'+x.id,'activeEndpoints:'+x.id,'binding:'+x.id,'setting:missing','pairFor:'+x.id,'cooperationFor:'+x.id,'pairs'])
      observedRows(db,key,()=>assert.fail('不应重读 '+key));
    assert.equal(store.peers().find(p=>p.id===c.id)?.name,'更新');
    assert.deepEqual(store.activeEndpoints().map(e=>e.peerId),[x.id]);
    assert.equal(store.bindings.all()[0]?.peerId,c.id);
    assert.equal(store.questions(true)[0]?.id,'q');
  });
});

test('端点换成员和窗口换键撤销新旧查询，REPLACE 也撤销由活动成员唯一索引删除的窗口',t=>{
  const {store,c,x,db}=setup(t);
  const original=store.bindings.activate({host:'claude',configHome:c.cwd,pid:process.pid,procStart:'test'},c.id,c.sessionId!,'test');
  const counts=()=>[c.id,x.id].map(id=>[store.endpoints(id).length,store.activeEndpoints(id).length]);
  store.withObservation(()=>{
    assert.deepEqual(counts(),[[1,1],[1,1]]);
    db.prepare("UPDATE endpoints SET peer_id=?,data=json_set(data,'$.peerId',?) WHERE peer_id=? RETURNING epoch").all(x.id,x.id,c.id);
    assert.deepEqual(counts(),[[0,0],[2,2]]);
    assert.equal(store.bindings.get(original.key)?.peerId,c.id);
    assert.equal(store.bindings.current(c.id)?.key,original.key);
    const next={...original,key:'新窗口'};
    assert.equal(store.bindings.get(next.key),undefined);
    db.prepare('REPLACE INTO window_bindings(key,peer_id,active,data) VALUES(?,?,1,?)').run(next.key,c.id,JSON.stringify(next));
    assert.equal(store.bindings.get(original.key),undefined);
    assert.equal(store.bindings.get(next.key)?.peerId,c.id);
    assert.equal(store.bindings.current(c.id)?.key,next.key);
    const moved={...next,key:'窗口\0尾',peerId:x.id};
    assert.equal(store.bindings.get(moved.key),undefined);
    assert.equal(store.bindings.current(x.id),undefined);
    db.prepare('UPDATE window_bindings SET key=?,peer_id=?,data=? WHERE key=?').run(moved.key,x.id,JSON.stringify(moved),next.key);
    assert.equal(store.bindings.get(next.key),undefined);
    assert.equal(store.bindings.get(moved.key)?.peerId,x.id);
    assert.equal(store.bindings.current(c.id),undefined);
    assert.equal(store.bindings.current(x.id)?.key,moved.key);
  });
});

test('配对双方都依赖宿主和房间成员，保存点回滚与级联删除后无残留',t=>{
  const {store,c,x,pair,db}=setup(t),y=store.register(registration('codex','y'));
  store.transaction(()=>{
    assert.deepEqual(store.pairs(),[pair]);assert.deepEqual(store.pairFor(x.id),pair);
    const host=db.prepare('UPDATE peers SET host=? WHERE id=?');
    host.run('codex',c.id);
    assert.deepEqual(store.pairs(),[]);assert.equal(store.pairFor(x.id),undefined);
    host.run('claude',c.id);
    assert.deepEqual(store.pairFor(c.id),pair);assert.deepEqual(store.pairFor(x.id),pair);
    assert.equal(store.cooperationFor(x.id)?.id,pair.id);assert.equal(store.cooperationFor(y.id),undefined);
    assert.throws(()=>store.transaction(()=>{
      assert.deepEqual(store.activeGroupMembers(),[]);
      db.prepare("UPDATE rooms SET kind='room' WHERE id=?").run(pair.id);
      assert.deepEqual(new Set(store.activeGroupMembers()),new Set([x.id,c.id]));
      db.prepare('UPDATE room_members SET peer_id=? WHERE peer_id=?').run(y.id,x.id);
      assert.deepEqual(new Set(store.activeGroupMembers()),new Set([y.id,c.id]));
      db.prepare("UPDATE rooms SET kind='pair' WHERE id=?").run(pair.id);
      assert.equal(store.pairFor(c.id)?.codex,y.id);assert.equal(store.pairFor(x.id),undefined);
      assert.equal(store.cooperationFor(x.id),undefined);assert.equal(store.cooperationFor(y.id)?.id,pair.id);
      throw Error('撤销换人');
    }),/撤销换人/);
    assert.deepEqual(store.activeGroupMembers(),[]);
    assert.deepEqual(store.pairs(),[pair]);assert.deepEqual(store.pairFor(c.id),pair);
    assert.equal(store.cooperationFor(x.id)?.id,pair.id);assert.equal(store.cooperationFor(y.id),undefined);
    db.prepare('DELETE FROM rooms WHERE id=?').run(pair.id);
    assert.deepEqual(store.pairs(),[]);assert.equal(store.pairFor(c.id),undefined);assert.equal(store.cooperationFor(x.id),undefined);
  });
});

test('旧账本配对替换时重新读取新旧双方和列表',t=>{
  const {store,c,x,pair,db}=setup(t,true),y=store.register(registration('codex','y'));
  store.withObservation(()=>{
    assert.deepEqual(store.pairs(),[pair]);assert.deepEqual(store.pairFor(c.id),pair);
    assert.deepEqual(store.pairFor(x.id),pair);assert.equal(store.pairFor(y.id),undefined);
    db.prepare("REPLACE INTO pairs(id,claude,codex,created_at) VALUES('new',?,?,1)").run(c.id,y.id);
    assert.equal(store.pairFor(x.id),undefined);assert.equal(store.pairFor(y.id)?.claude,c.id);
    assert.equal(store.pairFor(c.id)?.codex,y.id);assert.deepEqual(store.pairs().map(p=>p.id),['new']);
  });
});

test('大名单跨观察保留近期设置，超限只淘汰旧行，修改和回滚仍立即可见',t=>{
  const {store,db}=setup(t);
  const select=t.mock.method(statement(db,'SELECT value FROM settings WHERE key=?'),'get');
  const recent='entry:8192';
  store.setSetting(recent,'原值');
  store.withObservation(()=>{for(let i=0;i<=8192;i++)store.setting('entry:'+i);});
  select.mock.resetCalls();
  store.withObservation(()=>{
    assert.equal(store.setting(recent),'原值');
    assert.equal(store.setting('entry:1'),undefined);
    assert.equal(select.mock.callCount(),0);
    assert.equal(store.setting('entry:0'),undefined);
    assert.equal(select.mock.callCount(),1);
  });
  assert.throws(()=>store.transaction(()=>{
    store.setSetting(recent,'临时值');assert.equal(store.setting(recent),'临时值');
    throw Error('回滚');
  }),/回滚/);
  assert.equal(store.withObservation(()=>store.setting(recent)),'原值');
});

test('批次反查覆盖已结算锚点后的未知副本，回滚、晚到和重复回执都保留整批凭据',t=>{
  const {store,c,x,pair,db}=setup(t),membershipId=store.rooms.membership(pair.id,x.id)!.id;
  const target={membershipId,transport:'codex' as const,sessionId:x.sessionId!,epoch:'current'};
  const ids=['first','second'].map(id=>store.accept(pair,c,id,id).id),anchor=ids[0]!,token={anchor,id:'receipt'};
  const pending=()=>store.codexRoomBatches<BatchReceipt>(membershipId,true).map(batch=>batch.id);
  const prepare=db.prepare.bind(db);
  let plan='';
  t.mock.method(db,'prepare',(sql:string)=>{
    if(sql.includes('JOIN batch_claims'))plan=prepare('EXPLAIN QUERY PLAN '+sql)
      .all(membershipId,membershipId,target.transport).map(row=>row.detail).join('\n');
    return prepare(sql);
  });
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('roomBatch:broken','{');
  assert.deepEqual(pending(),[]);
  store.setSetting('roomBatch:other',{bad:'invalid',other:{claims:['invalid']},extra:{claims:'invalid'}});
  store.deleteSetting('roomBatch:broken');store.deleteSetting('roomBatch:other');
  assert.match(plan,/SEARCH d USING (?:COVERING )?INDEX room_receipt_pending/);
  assert.match(plan,/SEARCH b USING (?:COVERING )?INDEX claim_batch/);
  assert.match(plan,/SEARCH s USING .*\(key=\?\)/);
  claimRoomBatch(store,target,ids.map(id=>store.rooms.deliveryFor(id,x.id)!),token);
  store.transition(anchor,'contextObserved');
  store.transition(ids[1]!,'unknown');
  assert.deepEqual(pending(),[token.id]);
  assert.throws(()=>store.transaction(()=>{
    store.deleteSetting('roomBatch:'+anchor);
    assert.deepEqual(pending(),[]);
    throw Error('回滚');
  }),/回滚/);
  assert.deepEqual(pending(),[token.id]);
  assert.equal(store.message(ids[1]!).state,'unknown');
  assert.equal(observeRoomBatch(store,target,token,ids,'晚到回执'),true);
  assert.deepEqual(pending(),[]);
  assert.equal(observeRoomBatch(store,target,token,ids,'重复回执'),true);
  assert.equal(store.codexRoomBatches<BatchReceipt>(membershipId)[0]?.id,token.id);
  assert.equal(store.message(ids[1]!).attempts,1);
});

test('配对查询按方向取已读水位，保留未决事实且不混入多人房间消息',t=>{
  const {store,c,x,pair}=setup(t);
  const send=(call:string,from=c)=>store.accept(pair,from,call,call,undefined,undefined,'explicit',true);
  const old=send('old'),queued=send('queued'),seen=send('seen'),recent=send('recent');
  store.transition(old.id,'unknown');store.transition(queued.id,'runtimeQueued');
  store.transition(seen.id,'contextObserved');store.transition(recent.id,'unknown');
  store.transition(send('reverse',x).id,'contextObserved');
  assert.deepEqual(store.deliveryIssueFacts(pair.id,x.id).map(row=>row.id),[queued.id,recent.id]);
  assert.deepEqual(store.expectedReplyFacts(pair.id,x.id).map(row=>row.id),[seen.id]);
  assert.equal(store.lastMessageFacts(pair.id,c.id)?.id,recent.id);
  assert.equal(store.pairPendingCount(pair.id),3);
  assert.equal(store.deliveryAdmissionCounts(pair.id,c.id).unknown,2);
  const members=['a','b','d'].map(id=>store.register(registration('codex',id)).id);
  const room=store.rooms.create(members);
  store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:members[0]!,body:'群发',callId:'group',
    addressees:[{peerId:members[1]!,replyRequired:false}]});
  assert.equal(store.pairFor(members[0]!),undefined);
  assert.equal(store.lastMessageFacts(room.id,members[0]!),undefined);
  assert.equal(store.pairPendingCount(room.id),0);
  assert.equal(store.hasQueuedMessages(room.id,members[1]!),false);
  assert.deepEqual(store.pairs(),[pair]);
});

test('稳定的配对和健康提醒巡检不申请写锁，条件变化后仍原子更新通知',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,c,x,pair,db}=setup(t),health=new DeliveryHealth(store);
  const anomalies=new PairAnomalies(store,health,'1'),idle=new IdleNotices(store,health),group=new GroupHealthNotices(store,health);
  const notice={id:'notice',state:'pending' as const,kind:'explicit_recovery',message:'待处理'};
  const refresh=()=>{
    anomalies.observe(pair,c);
    idle.observe(pair,x,5);
    group.refresh({id:pair.id,kind:'pair',subject:c,issues:[],peers:()=>[]});
    health.enqueue(pair.id,c.id,notice);
    health.updatePending(pair.id,c.id,notice.id,notice.message);
    health.promoteIdleNotices(pair.id,c.id);
    health.observe(pair,c,x,emptyDeliveryCounts(),{state:'reachable',checked_at:1000000,reasons:[]});
    health.notes(pair.id,c.id,x.id);
  };
  refresh();
  const exec=t.mock.method(db,'exec',db.exec.bind(db));
  for(let i=0;i<3;i++)store.withObservation(refresh);
  assert.equal(exec.mock.calls.some(call=>/^BEGIN IMMEDIATE/i.test(call.arguments[0])),false);
  health.updatePending(pair.id,c.id,notice.id,'已变化');
  assert.equal(health.get(pair.id,c.id,notice.id)?.message,'已变化');
  assert.equal(exec.mock.calls.filter(call=>/^BEGIN IMMEDIATE/i.test(call.arguments[0])).length,1);
});

test('Mod 重复心跳合并写入，回滚不改变最近成功时间，切换修订号立即落盘',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,c}=setup(t),anomalies=new PairAnomalies(store,new DeliveryHealth(store),'0.1.2');
  const report=(revision:string)=>anomalies.integration(c,{mod:true,modVersion:'0.1.2',modRevision:revision});
  const persisted=()=>store.setting<{modSeenAt:number;modRevision:string}>('integration:'+c.id)!;
  report('old');
  t.mock.timers.tick(5000);report('old');
  assert.equal(anomalies.evidence(c).modSeenAt,1005000);
  assert.equal(persisted().modSeenAt,1000000);
  t.mock.timers.tick(5000);
  assert.throws(()=>store.transaction(()=>{report('old');throw Error('回滚');}),/回滚/);
  assert.equal(anomalies.evidence(c).modSeenAt,1005000);
  report(MOD_REVISION);assert.equal(persisted().modRevision,MOD_REVISION);
  t.mock.timers.tick(30000);report(MOD_REVISION);
  assert.equal(persisted().modSeenAt,Date.now());
});
