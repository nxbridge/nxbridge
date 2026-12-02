import test from 'node:test';
import assert from 'node:assert/strict';
import {readMcpCleanup,recordMcpCleanup,refreshMcpCleanup} from '../broker/health/mcp-cleanup.js';
import {processIdentity} from '../process/process.js';
import {fixture} from './support/broker-fixture.js';

test('遗留 MCP 诊断只核对记录的进程代次，退出后清除，存活或不同会话不触碰',async t=>{
  const f=fixture(t),identity=await processIdentity(process.pid),live={pid:identity.pid,procStart:identity.startedAt,image:identity.image};
  recordMcpCleanup(f.store,f.x,[live,{...live,procStart:'过期的代次'}]);
  assert.equal(await refreshMcpCleanup(f.store,f.x),true);assert.deepEqual(readMcpCleanup(f.store,f.x)?.survivors,[live]);
  recordMcpCleanup(f.store,f.x,[]);assert.deepEqual(readMcpCleanup(f.store,f.x)?.survivors,[live]);
  const before=readMcpCleanup(f.store,f.x);assert.equal(await refreshMcpCleanup(f.store,f.x),false);assert.deepEqual(readMcpCleanup(f.store,f.x),before);
  assert.equal(readMcpCleanup(f.store,{...f.x,sessionId:'别的会话'}),undefined);
  const g=fixture(t);recordMcpCleanup(g.store,g.x,[{...live,procStart:'过期的代次'}]);await refreshMcpCleanup(g.store,g.x);assert.equal(readMcpCleanup(g.store,g.x),undefined);
});

test('只读清理查询不能覆盖等待期间新重启写入的回执，交接中止不写旧数据',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),identity=await processIdentity(process.pid),live={pid:identity.pid,procStart:identity.startedAt};
  recordMcpCleanup(f.store,f.x,[{...live,procStart:'旧代次'}]);const pending=refreshMcpCleanup(f.store,f.x);
  recordMcpCleanup(f.store,f.x,[live]);await pending;assert.ok(readMcpCleanup(f.store,f.x)?.survivors.some(process=>process.procStart===live.procStart));
  await refreshMcpCleanup(f.store,f.x);assert.deepEqual(readMcpCleanup(f.store,f.x)?.survivors,[live]);
  recordMcpCleanup(f.store,f.x,[{...live,procStart:'旧代次'}]);const before=readMcpCleanup(f.store,f.x),abort=new AbortController(),cancelled=refreshMcpCleanup(f.store,f.x,abort.signal);abort.abort();
  assert.equal(await cancelled,false);assert.deepEqual(readMcpCleanup(f.store,f.x),before);
});

test('遗留诊断随成员与会话生命周期清理，等待中的旧进程查询不能把它写回',async t=>{
  const f=fixture(t),identity=await processIdentity(process.pid),live={pid:identity.pid,procStart:identity.startedAt},key='codexMcpCleanup:'+f.x.id;
  recordMcpCleanup(f.store,f.x,[live]);
  const pending=refreshMcpCleanup(f.store,f.x);f.store.updatePeer(f.x.id,{sessionId:'新的会话'});
  assert.equal(await pending,true);f.store.maintain();assert.equal(f.store.rawSetting(key),undefined);
  recordMcpCleanup(f.store,f.store.peer(f.x.id),[live]);f.store.maintain();assert.ok(f.store.rawSetting(key));
  f.store.updatePeer(f.x.id,{sessionId:'再次切换'});f.store.maintain();assert.equal(f.store.rawSetting(key),undefined);
  f.store.setSetting('codexMcpCleanup:已删除成员',{version:1,sessionId:'旧会话',at:1,survivors:[live]});
  f.store.maintain();assert.equal(f.store.rawSetting('codexMcpCleanup:已删除成员'),undefined);
});
