import assert from 'node:assert/strict';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test,{type TestContext} from 'node:test';
import {BrokerPerf} from '../broker/health/broker-perf.js';
import {codexUserHookCandidates} from '../hosts/codex/codex-user-hook-generations.js';
import {Store} from '../storage/store.js';
import type {Endpoint,Peer,SessionBinding} from '../types.js';
import {temporary} from './support/temporary.js';

function setup(t:TestContext,legacy=false){
  const store=legacy?Store.openLegacyFixture(':memory:'):Store.openBroker(':memory:');
  t.after(()=>store.close());
  return{store,db:(store as unknown as {db:DatabaseSync}).db};
}
const window=(id:string,patch:Partial<Peer>={}):Peer=>({
  id,host:'codex',name:id,sessionId:id,cwd:process.cwd(),owner:'user',kind:'root',parentId:null,
  permission:'unknown',state:'offline',updatedAt:1,...patch,
});
const route=(peerId:string,pid:number,patch:Partial<Endpoint>={}):Endpoint=>({
  peerId,epoch:String(pid),pid,procStart:String(pid),configHome:'.',mode:'embedded',address:'',active:false,seenAt:1,...patch,
});
const binding=(peerId:string,pid:number):SessionBinding=>({
  peerId,host:'codex',key:String(pid),epoch:String(pid),pid,procStart:String(pid),configHome:'.',
  sessionId:'原会话'+pid,active:false,transitioning:false,observedAt:1,
});
function candidates(store:Store){
  return store.withObservation(()=>{
    const {peers,endpoints,bindings}=store.codexUserHookRoutes();
    return codexUserHookCandidates(peers,endpoints,bindings);
  });
}
function compare(store:Store){
  const expected=codexUserHookCandidates(store.peers(),store.endpoints(),store.bindings.all());
  assert.deepEqual(candidates(store),expected);
  return expected;
}

test('用户 hooks 保留离线分叉、失活绑定和共享进程，按原登记顺序合并身份和窗口元数据',t=>{
  const {store}=setup(t);
  for(const peer of [window('甲'),window('乙',{kind:'fork',enabled:false}),window('丙'),
    window('托管',{owner:'nxbridge'}),window('子任务',{kind:'subagent'}),window('缺会话',{sessionId:null})])store.savePeer(peer);
  store.bindings.save(binding('丙',11));
  store.bindings.save(binding('甲',12));
  store.saveEndpoint(route('乙',13,{mode:'app-server',pid:null,procStart:null,native:{pid:13,procStart:'13'}}));
  store.saveEndpoint(route('甲',12,{daemon:{address:'共享'},native:{pid:99,procStart:'99'}}));
  store.saveEndpoint(route('甲',14,{active:true}));
  store.saveEndpoint(route('乙',15,{pid:null,procStart:null}));
  for(const id of ['托管','子任务','缺会话'])store.saveEndpoint(route(id,16));
  assert.deepEqual(compare(store).map(row=>[row.peerId,row.sessionId,row.mode]),[
    ['丙','原会话11','embedded'],['甲','原会话12','daemon'],['乙','乙','app-server'],['甲','甲','embedded'],
  ]);
  store.withObservation(()=>{
    const rows=store.codexUserHookRoutes();
    assert.ok(rows.endpoints.some(ep=>ep.epoch==='15'),'只登记配置目录也交给身份生成器判定');
    rows.peers[0]!.name='未保存';rows.endpoints[0]!.native!.pid=30;
    compare(store);
    store.saveEndpoint(route('乙',15,{active:false}));
    store.updatePeer('乙',{name:'改名',cwd:'另一个项目'});
    assert.equal(compare(store).at(-1)?.name,'改名');
    store.bindings.save({...binding('丙',11),sessionId:'切换会话'});
    assert.equal(compare(store)[0]?.sessionId,'切换会话');
    assert.throws(()=>store.transaction(()=>{
      store.updatePeer('乙',{owner:'nxbridge'});
      store.saveEndpoint(route('甲',14,{configHome:undefined}));
      assert.deepEqual(compare(store).map(row=>row.pid),[11,12]);
      throw Error('撤销');
    }),/撤销/);
    assert.deepEqual(compare(store).map(row=>row.pid),[11,12,13,14,15]);
  });
});

for(const legacy of [true,false])test(`${legacy?'旧':'当前'}账本的 hooks 预筛保留转义、重复键和错列，坏行修复后解除诊断`,t=>{
  const {store,db}=setup(t,legacy);
  store.savePeer(window('甲'));store.savePeer(window('乙',{owner:'nxbridge'}));
  const peer=db.prepare('UPDATE peers SET data=? WHERE id=?');
  peer.run(JSON.stringify(window('乙')).replace('"codex"','"co\\u0064ex"'),'甲');
  const insert=db.prepare('INSERT INTO endpoints(peer_id,epoch,data) VALUES(?,?,?)');
  insert.run('乙','1',JSON.stringify(route('乙',1)));
  insert.run('甲','2',JSON.stringify(route('乙',2)).replace('"configHome"','"config\\u0048ome"'));
  insert.run('甲','3',JSON.stringify(route('乙',3)).replace('{','{"peerId":"甲","configHome":null,'));
  assert.deepEqual(compare(store).map(row=>row.pid),[1,2,3]);
  insert.run('甲','4','{');peer.run('{','乙');
  assert.deepEqual(candidates(store).map(row=>row.pid),[1,2,3]);
  const damaged=()=>store.faults.status().map(row=>row.stage).filter(key=>key.startsWith('record:')).sort();
  assert.deepEqual(damaged(),['record:endpoint:甲:4','record:peer:乙']);
  store.saveEndpoint(route('甲',4,{configHome:undefined}));peer.run(JSON.stringify(window('乙',{owner:'nxbridge'})),'乙');
  assert.deepEqual(candidates(store).map(row=>row.pid),[1,2,3]);
  assert.deepEqual(damaged(),[]);
  compare(store);
});

test('另一连接补齐配置目录、变更归属后，下一轮 hooks 立即重取候选',t=>{
  const file=path.join(temporary(t),'hooks.db'),store=Store.openBroker(file);
  try{
    store.savePeer(window('甲'));store.saveEndpoint(route('甲',1,{configHome:undefined}));
    assert.deepEqual(candidates(store),[]);
    const writer=new DatabaseSync(file);
    try{
      writer.prepare('UPDATE endpoints SET data=? WHERE peer_id=?').run(JSON.stringify(route('甲',1)),'甲');
      assert.equal(candidates(store)[0]?.pid,1);
      writer.prepare('UPDATE peers SET data=? WHERE id=?').run(JSON.stringify(window('甲',{owner:'nxbridge'})),'甲');
      assert.deepEqual(candidates(store),[]);
    }finally{writer.close();}
  }finally{store.close();}
});

test('用户 hooks 巡检按索引筛选配置证据，反复观察不解码无关窗口和历史端点',t=>{
  const {store,db}=setup(t);
  store.transaction(()=>{
    for(let i=0;i<1000;i++){
      const id='历史'+i;
      store.savePeer(window(id));
      for(const epoch of ['旧代次','重连'])store.saveEndpoint(route(id,1,{epoch,configHome:undefined,pid:null,procStart:null}));
    }
    store.savePeer(window('窗口'));store.saveEndpoint(route('窗口',17));
  });
  const prepare=db.prepare.bind(db),plans:string[]=[];
  t.mock.method(db,'prepare',(sql:string)=>{
    if(/SELECT .* FROM (endpoints|peers) WHERE/.test(sql))
      plans.push(...prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>String(row.detail)));
    return prepare(sql);
  });
  const decode=t.mock.method(store as unknown as {decode(kind:string):unknown},'decode');
  assert.equal(candidates(store)[0]?.pid,17);
  assert.equal(decode.mock.calls.filter(call=>call.arguments[0]==='endpoint').length,1);
  const plan=plans.join('\n');
  assert.match(plan,/USING (?:COVERING )?INDEX peer_codex_window/);
  assert.match(plan,/USING (?:COVERING )?INDEX endpoint_uncertain_peer/);
  assert.match(plan,/SEARCH endpoints USING .*\(peer_id=\?\)/);
  assert.doesNotMatch(plan,/SCAN (peers|endpoints)$/m);
  const before=decode.mock.callCount(),perf=new BrokerPerf(),iterations=8;
  for(let i=0;i<iterations;i++)assert.equal(candidates(store)[0]?.pid,17);
  const snapshot=perf.snapshot();
  assert.ok('totals' in snapshot&&snapshot.totals);
  assert.equal(snapshot.totals.store.endpointsScans,0);
  assert.equal(snapshot.totals.store.jsonParse,0);
  assert.equal(decode.mock.callCount()-before,iterations*2);
});
