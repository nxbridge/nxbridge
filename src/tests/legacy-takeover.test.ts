import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture } from './support/broker-fixture.js';
import { temporary } from './support/temporary.js';
import { captureLegacyTakeovers, returnLegacyTakeover } from '../broker/recovery/legacy-takeover.js';
import { saveManagedRuntime } from '../hosts/managed-runtimes.js';
import { managedMarker } from '../install/installation.js';
import { legacyOwnedSocketDirectory } from '../shared/local-paths.js';

function previousRuntime(f:ReturnType<typeof fixture>,home:string,owner:'peer'|'wrapper'|'pruned'){
  const runtimeId=randomUUID(),pid=2147483647,procStart='old';

  const address='unix://'+path.join(legacyOwnedSocketDirectory(home),'cx-0000000000000000.sock');
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,address,pid,procStart,configHome:home,runtimeId});
  if(owner!=='pruned')saveManagedRuntime(home,{id:runtimeId,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:address,pid,procStart,configHome:home,createdAt:1,...(owner==='peer'?{peerId:f.x.id}:{})});
  f.store.pair(f.c.id,f.x.id);
}

for(const owned of [false,true])test(`旧接管迁移${owned?'只接续原成员的私有启动':'不认领普通 wrapper 的共享前台运行时'}`,async t=>{
  const f=fixture(t),home=temporary(t);previousRuntime(f,home,owned?'peer':'wrapper');
  const returned=await returnLegacyTakeover(f.store,home,f.x,async values=>values.map(()=>'dead'));
  assert.equal(returned,owned);assert.equal(f.store.peer(f.x.id).owner,owned?'nxbridge':'user');
});

test('迁移候选只保存一次；升级后新建的用户记录不会被后续扫描认领',async t=>{
  const f=fixture(t),home=temporary(t);captureLegacyTakeovers(f.store,home);previousRuntime(f,home,'peer');
  let probes=0;assert.equal(await returnLegacyTakeover(f.store,home,f.x,async()=>{probes++;return['dead'];}),false);assert.equal(probes,0);assert.equal(f.store.peer(f.x.id).owner,'user');
});

test('进程探测期间登记过用户窗口，绑定停用后仍不能按旧归属接管',async t=>{
  const f=fixture(t),home=temporary(t);previousRuntime(f,home,'peer');
  assert.equal(captureLegacyTakeovers(f.store,home)[f.x.id]?.eligible,true);
  const original=f.store.endpoint(f.x.id);
  const returned=await returnLegacyTakeover(f.store,home,f.x,async values=>{
    await Promise.resolve();
    const binding=f.store.bindings.activate({host:'codex',configHome:home,pid:12345,procStart:'新窗口代次'},f.x.id,f.x.sessionId!,'探测期间登记');
    f.store.bindings.save({...binding,active:false});
    return values.map(()=>'dead');
  });
  assert.equal(returned,false);
  assert.equal(f.store.peer(f.x.id).owner,'user');
  assert.deepEqual(f.store.endpoint(f.x.id),original);
  assert.equal(f.store.bindings.all().find(binding=>binding.peerId===f.x.id)?.active,false);
});

test('旧记录已清理归属证据时只在证明退出后提示，重新存活清除阻塞，不认领用户进程',async t=>{
  t.mock.timers.enable({apis:['Date']});
  const f=fixture(t),home=temporary(t);previousRuntime(f,home,'pruned');
  let state:'alive'|'dead'='alive';const probe=async(values:unknown[])=>values.map(()=>state);
  assert.equal(await returnLegacyTakeover(f.store,home,f.x,probe),false);assert.equal(f.store.setting('legacyTakeoverNeedsUser:'+f.x.id),undefined);
  t.mock.timers.tick(30000);state='dead';
  assert.equal(await returnLegacyTakeover(f.store,home,f.x,probe),false);assert.ok(f.store.setting('legacyTakeoverNeedsUser:'+f.x.id));assert.equal(f.store.peer(f.x.id).owner,'user');
  t.mock.timers.tick(30000);state='alive';await returnLegacyTakeover(f.store,home,f.x,probe);assert.equal(f.store.setting('legacyTakeoverNeedsUser:'+f.x.id),undefined);
});
