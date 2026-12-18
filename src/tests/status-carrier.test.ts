import test from 'node:test';
import assert from 'node:assert/strict';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {carrierStatus} from '../broker/health/status-carrier.js';
import {carrierProbe,closedCarrier,closeVerifiedEndpoint,recordCarrierExit} from '../broker/lifecycle/closed-generation.js';
import {fixture} from './support/broker-fixture.js';

test('工作巡检在无退出记录时不重复读取子进程或端点，确认退出后仍核实工作并在重连时清除',t=>{
  const {broker,store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const member=store.cooperationFor(c.id)!,endpoint=store.endpoint(c.id)!;
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const child=t.mock.method(runtime,'observedClaudeChild'),route=t.mock.method(store,'endpoint');
  runtime.workChanged(c.id);
  assert.equal(child.mock.callCount(),0);
  assert.equal(route.mock.callCount(),0);
  store.accept(pair,x,'待处理的消息','work');
  closeVerifiedEndpoint(store,member.membershipId,endpoint,c.sessionId);
  child.mock.resetCalls();
  runtime.workChanged(c.id);
  assert.ok(child.mock.callCount()>0);
  assert.ok(store.setting<{exit?:unknown}>('conditionWork:'+c.id)?.exit);
  store.saveEndpoint({...endpoint,active:true});
  runtime.workChanged(c.id);
  assert.equal(store.rawSetting('conditionWork:'+c.id),undefined);
});

test('原生退出证据只对最后关闭的代次生效，工作到达和结清都按当前账本判断',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const member=store.cooperationFor(x.id)!,endpoint=store.endpoint(x.id)!;
  const read=(more=false)=>carrierStatus(store,store.peer(x.id),member,()=>more);
  store.deactivate(x.id,endpoint.epoch);
  assert.equal(read(),undefined,'断线不是退出证明');
  recordCarrierExit(store,x,{...endpoint,procStart:null},member);
  assert.equal(read(),undefined);
  closeVerifiedEndpoint(store,member.membershipId,endpoint,x.sessionId);
  const closed=read();
  assert.ok(closed);assert.equal(closed.work,false);assert.equal(closed.resume,undefined);
  const pending=store.accept(pair,c,'待核对的消息','carrier');
  assert.equal(read()?.pending,1);assert.equal(read()?.work,true);assert.match(read()!.resume!,/codex resume x/);
  store.claim(pending.id);assert.equal(read()?.work,true);
  store.transition(pending.id,'contextObserved');
  assert.equal(read()?.work,false);assert.equal(read(true)?.work,true,'非消息的在途工作不能遗漏');
  assert.equal(read()?.at,closed.at);
  store.saveEndpoint({...endpoint,active:true});assert.equal(read(),undefined);
  store.deactivate(x.id,endpoint.epoch);assert.equal(read(),undefined,'同一端点复活后再断开，不能沿用原证明');
});

test('换持有者、升级为房间、离开后再加入都隔离旧探测与已落盘的退出证明',t=>{
  const {store,broker,c,x}=fixture(t);broker.enableRooms();
  const pair=store.pair(c.id,x.id),member=store.cooperationFor(x.id)!,endpoint=store.endpoint(x.id)!;
  const probe=carrierProbe(x,endpoint,member);
  assert.ok(probe(x,endpoint,member));assert.ok(!probe({...x,sessionId:'next'},endpoint,member));
  assert.ok(!probe(x,{...endpoint,procStart:'later'},member));
  closeVerifiedEndpoint(store,member.membershipId,endpoint,x.sessionId);
  assert.ok(closedCarrier(store,x,member));
  const other=store.updatePeer(store.placeholder('codex',x.cwd,'另一持有者').id,{sessionId:x.sessionId});
  store.saveEndpoint({...endpoint,peerId:other.id,epoch:'later',active:true});
  assert.equal(closedCarrier(store,x,member),undefined);
  store.deactivate(other.id);
  const third=store.placeholder('agy',x.cwd,'第三位');
  store.rooms.promotePair(pair.id,third.id,store.rooms.room(pair.id)!.revision);
  const room=store.cooperationFor(x.id)!;
  assert.ok(!probe(x,endpoint,room));assert.equal(closedCarrier(store,x,room),undefined);
  store.rooms.leave(room.id,x.id);store.rooms.join(room.id,x.id);
  const joined=store.cooperationFor(x.id)!;
  assert.notEqual(joined.membershipId,room.membershipId);
  assert.ok(!carrierProbe(x,endpoint,room)(x,endpoint,joined));
  assert.equal(closedCarrier(store,x,joined),undefined);
});
