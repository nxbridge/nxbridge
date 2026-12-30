import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {atomicJson} from '../shared/files.js';
import {acquireBrokerOwner} from '../ipc/broker-owner.js';
import {test,type TestContext} from 'node:test';
import {mod,type ModExecution} from '../integration/mod/mod-control.js';
import {MOD_RELOAD_SETTLE_MS,MOD_RELOAD_STABLE_MS,reloadCommand,type ReloadAction} from '../integration/mod/mod-reload.js';
import {reloadRecord} from '../integration/mod/mod-reload-ledger.js';
import {VERSION} from '../version.js';
import {fixture} from './support/broker-fixture.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';

async function connect(t:TestContext,oldBroker=false){
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=fixture(t),{c,x,broker,store}=f,pair=store.pair(c.id,x.id);
  Object.assign(broker.adapters,{agy:new AgyAdapter(broker.home,{},async()=>{throw Error('此测试不启动后台');})});
  broker.installRoomSupport();
  const endpoint=store.endpoint(c.id)!,native={pid:endpoint.pid!,parentPid:1,name:'claude',startedAt:endpoint.procStart!};
  const calls:string[]=[],record={sessionId:c.sessionId!,cwd:c.cwd,procStart:native.startedAt};
  const execution:ModExecution={home:broker.home,configHome:broker.home,identity:{pid:native.pid,native,record},
    request:(async(method:string,params:unknown)=>{
      calls.push(method);
      if(oldBroker&&method==='register')return {binding:store.bindings.current(c.id)};
      return broker.dispatch(method,params);
    }) as ModExecution['request']};
  const input={sessionId:c.sessionId,cwd:c.cwd,inbox:endpoint.address,contextStart:false,
    mod_version:VERSION,mod_revision:'0000000000000000',room_capability:1};
  const invoke=async(operation:string,params:object={})=>(await mod({...input,operation,...params},execution) as {value:any}).value;
  const hello=await invoke('register');
  assert.equal(hello.compactProtocol,oldBroker?undefined:1);
  const binding=hello.binding;
  assert.ok(binding);
  const compact=(phase:'enter'|'finish',id:string,extra:object={})=>invoke('compact',{binding,phase,compact_id:id,...extra});
  const clock=()=>store.setting<{compaction:string}>('cooperation:'+c.id)?.compaction;
  const status=()=>invoke('status',{heartbeat:true,binding});
  async function offer(){
    t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
    const action:ReloadAction=(await status()).integrationAction;
    assert.equal(action?.leaseProtocol,1);
    const completed_at=Date.now();
    return (kind:string,lease_id?:string,extra:object={})=>invoke('reload-attempt',{binding,attempt_id:action.attemptId,
      target_revision:action.targetRevision,update:{kind,completed_at,lease_id,...(kind==='reserve'?{lease_protocol:1}:{})},...extra});
  }
  return {...f,pair,compact,clock,offer,record,calls,status,binding,invoke,execution,input};
}

test('旧协调器未宣告压缩能力时不调用新入口',async t=>{
  const f=await connect(t,true);
  assert.deepEqual(await f.compact('enter','old'),{});
  assert.ok(!f.calls.includes('mod.compact'));
});

test('整套安装停用后不再申请压缩，仍可归还已获准的原编号',async t=>{
  const {compact,execution,input,binding,calls}=await connect(t);
  assert.ok((await compact('enter','started')).granted);
  atomicJson(path.join(execution.home,'setup-state.json'),{disabled:true});
  calls.length=0;
  const entry={...input,binding,operation:'compact',phase:'enter',compact_id:'another'};
  assert.deepEqual(await mod(entry,execution),{disabled:true});
  assert.deepEqual(await mod({...input,binding,operation:'recovery'},execution),{disabled:true});
  assert.deepEqual(calls,[]);
  assert.ok((await compact('finish','started')).recorded);
  assert.deepEqual(calls,['mod.compact']);
});

test('压缩登记只接入已有协调器，管道或套接字失联时区分离线、交接和回执中断',async t=>{
  const {execution,input,binding}=await connect(t);
  const entry={...input,binding,operation:'compact',phase:'enter',compact_id:'test'};
  for(const code of ['ENOENT','ECONNREFUSED','disconnected']){
    execution.request=async(method,_params,options)=>{
      assert.equal(method,'register');assert.equal(options?.start,false);
      throw Object.assign(Error('登记不可用'),{code});
    };
    await assert.rejects(mod(entry,execution),{code:code==='disconnected'?code:'broker_unavailable'});
    const owner=await acquireBrokerOwner(execution.home,{pid:process.pid,startedAt:'test'});
    try{await assert.rejects(mod(entry,execution),{code:code==='disconnected'?code:'handoff_retry'});}
    finally{owner.release();}
  }
});

for(const room of [false,true])test((room?'房间':'配对')+'写入、重载和压缩互斥，旧未知回执允许原窗口重载且仍可结算',async t=>{
  const {store,c,x,pair,broker,compact,offer,clock,claude,status}=await connect(t);
  if(room)store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
  const report=await offer();
  const queue=(body:string)=>store.rooms.accept({roomId:pair.id,expectedRevision:store.rooms.room(pair.id)!.revision,
    senderId:x.id,callId:randomUUID(),body,addressees:[{peerId:c.id,replyRequired:false}]}).deliveries[0]!;
  const copy=queue('原文');
  assert.equal((await status()).integrationAction,undefined);
  assert.ok(store.rooms.claim(copy,store.endpoint(c.id)!.epoch));
  assert.equal((await status()).integrationAction,undefined);
  assert.equal((await compact('enter','blocked')).granted,false);
  assert.equal((await report('reserve')).recorded,false);
  assert.ok(store.rooms.transition(copy,'unknown'));
  assert.equal((await compact('enter','active')).granted,true);
  assert.equal((await report('reserve')).recorded,false);
  const marker={id:'active',at:Date.now()};
  await compact('finish','active',{compaction:marker});
  assert.equal(clock(),'active');
  assert.ok((await status()).integrationAction);
  const {leaseId}=await report('reserve');assert.ok(leaseId);
  assert.equal((await compact('enter','race')).granted,false);
  assert.equal((await report('invoke',leaseId)).recorded,true);
  const next=queue('待投递');
  await broker.pump();
  assert.equal(store.rooms.delivery(next)?.state,'accepted');
  assert.equal(claude.delivered.length,0);
  await report('executed',leaseId);
  assert.equal(store.rooms.delivery(copy)?.state,'unknown');
  assert.equal(store.rooms.delivery(copy)?.attempts,1);
  assert.ok(store.rooms.transition(copy,'contextObserved'));
  assert.equal((await compact('enter','later')).granted,true);
  await compact('finish','active',{compaction:marker});
  assert.equal((await compact('enter','other')).granted,false);
  await broker.pump();assert.equal(claude.delivered.length,0);
  await compact('finish','later');
  await broker.pump();
  assert.deepEqual(claude.delivered.map(m=>m.id),[next.messageId]);
  assert.equal(store.rooms.delivery(next)?.attempts,1);
});

test('登记回执丢失、停用或原生会话改变后可归还压缩占用，不登记旧会话或重置后继',async t=>{
  const {compact,store,c,calls,record,clock}=await connect(t);
  const id=randomUUID();
  assert.ok((await compact('enter',id)).granted);
  const end={binding:undefined,compaction:{id,at:Date.now()}};
  const original=record.procStart;
  record.procStart='其他进程';
  await assert.rejects(compact('finish',id,end),{code:'stale_context'});
  record.procStart=original;
  assert.ok(store.setting('modCompact:'+c.id));
  store.updatePeer(c.id,{enabled:false});record.sessionId='后继';
  calls.length=0;
  assert.ok((await compact('finish',id,end)).recorded);
  assert.deepEqual(calls,['mod.compact']);
  assert.ok(!store.setting('modCompact:'+c.id));assert.equal(clock(),undefined);
  assert.equal(store.peer(c.id).sessionId,c.sessionId);
});

test('离线压缩结果可按原绑定补记，重复与迟到回执不覆盖较新的上下文',async t=>{
  const {compact,clock}=await connect(t);
  const at=Date.now(),install=(id:string,time:number)=>compact('finish',id,{compaction:{id,at:time}});
  await install('offline',at);assert.equal(clock(),'offline');
  t.mock.timers.tick(1);
  await install('fresh',at+1);await install('offline',at);
  assert.equal(clock(),'fresh');
});

for(const manual_reload of [false,true])test('空闲回执只更新原窗口的手动重载能力：'+manual_reload,async t=>{
  const {offer,store,c,calls}=await connect(t);
  const report=await offer(),{leaseId}=await report('reserve');
  assert.ok((await report('invoke',leaseId)).recorded);
  const kind=manual_reload?'force_required':'unavailable';
  await assert.rejects(report(kind,leaseId,{manual_reload,agentId:'child'}),{code:'subagent_denied'});
  await assert.rejects(report(kind,leaseId,{manual_reload,attempt_id:randomUUID()}),{code:'reload_attempt_stale'});
  assert.equal(store.endpoint(c.id)?.manualReload,undefined);
  calls.length=0;
  assert.ok((await report(kind,leaseId,{manual_reload})).recorded);
  assert.deepEqual(calls,['mod.reload.attempt']);
  assert.equal(store.endpoint(c.id)?.manualReload,manual_reload);
});

test('同一个窗口换过插件后旧修订只归还命令，不覆盖后继能力',async t=>{
  const {offer,store,c}=await connect(t);
  const report=await offer(),{leaseId}=await report('reserve');
  await report('invoke',leaseId);
  store.saveEndpoint({...store.endpoint(c.id)!,modRevision:'f'.repeat(16),manualReload:true});
  assert.ok((await report('unavailable',leaseId,{manual_reload:false})).recorded);
  assert.equal(store.endpoint(c.id)?.manualReload,true);
  assert.equal(reloadCommand(store,c.id),undefined);
});

test('停用且会话切换后，旧重载回执只解除原进程占用，不改写已到期结果',async t=>{
  const {offer,store,c,record,calls}=await connect(t);
  const report=await offer(),{leaseId}=await report('reserve');
  assert.ok((await report('invoke',leaseId)).recorded);
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);
  store.updatePeer(c.id,{enabled:false});record.sessionId='第二会话';
  const proc=record.procStart;
  record.procStart='新代次';
  await assert.rejects(report('executed',leaseId),{code:'stale_context'});
  assert.equal(reloadCommand(store,c.id)?.leaseId,leaseId);
  record.procStart=proc;calls.length=0;
  assert.ok((await report('executed',leaseId,{manual_reload:true})).recorded);
  assert.equal(store.endpoint(c.id)?.manualReload,undefined);
  assert.deepEqual(calls,['mod.reload.attempt']);
  assert.equal(reloadCommand(store,c.id),undefined);
  assert.equal(reloadRecord(store,c.id,Date.now())?.progress?.kind,'unknown');
  assert.equal(store.peer(c.id).sessionId,c.sessionId);
});
