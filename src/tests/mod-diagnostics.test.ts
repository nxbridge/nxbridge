import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import {mod} from '../integration/mod/mod-control.js';
import {VERSION} from '../version.js';
import {MOD_REVISION} from '../mod-revision.js';
import {modDiagnosticsSchema,modReadDiagnosticsSchema} from '../broker/requests/contracts.js';

test('回执与状态拒绝均记录原因；失效租约仍能带回诊断，不能执行原操作',async t=>{
  const {store,broker,x}=fixture(t),input=registration('claude','diagnostic-root',{endpoint:{mode:'claude-inbox',address:'inbox',epoch:'diag',pid:123,procStart:'generation',configHome:path.resolve('/diag')}});
  const peer=await broker.dispatch('register',input) as any,binding=peer.binding,actor={host:'claude',sessionId:peer.sessionId,callId:'diagnostic',binding:{...binding,epoch:'stale'}};
  const pair=store.pair(peer.id,x.id),message=store.accept(pair,x,'回执失败时不可谎称已读','incoming');
  const diagnostic={consecutive:3,last_error:{op:'observe',code:'stale_context',at:100}};
  await assert.rejects(broker.dispatch('register',{...input,expectedBinding:actor.binding,mod_operation:'observe',mod_diagnostics:diagnostic}),{code:'stale_context'});
  for(const [method,payload]of [['observe',{message_id:message.id,state:'contextObserved'}],['peer.state',{state:'busy'}]] as const)await assert.rejects(broker.dispatch(method,{actor,...payload}),{code:'stale_context'});
  assert.equal(store.message(message.id).state,'accepted');assert.equal(store.peer(peer.id).state,'ready');
  const rejected=store.events(0,1000).filter(e=>e.type==='mod.rpc.rejected');
  assert.deepEqual(rejected.map(e=>(e.data as any).method),['register','observe','peer.state']);
  assert.ok(rejected.every(e=>(e.data as any).code==='stale_context'&&(e.data as any).peerId===peer.id));
  const saved=store.setting<any>('modReceiptDiagnostic:'+peer.id);assert.deepEqual(saved.diagnostic,diagnostic);assert.deepEqual(saved.binding,binding);assert.equal(saved.reportedBinding.epoch,'stale');
  await broker.dispatch('register',{...input,mod_operation:'state',mod_diagnostics:diagnostic});
  assert.equal(store.events(0,1000).filter(e=>e.type==='mod.receipt.failure').length,1,'同一客户端失败记录在重试中只记一次');
  await broker.dispatch('observe',{actor:{...actor,binding},message_id:message.id,state:'contextObserved'});assert.equal(store.message(message.id).state,'contextObserved');
  const trace=[{p:'append',at:200,id:message.id,r:'origin_error',code:'stale_context'},{p:'ask',at:201,source:false}];
  await broker.dispatch('register',{...input,question_diagnostics:trace});
  const source=store.events(0,1000).find(e=>e.type==='mod.question_source')?.data as any;
  assert.equal(source.peerId,peer.id);assert.deepEqual(source.trace,trace);
  await broker.dispatch('register',{...input,question_diagnostics:[{...trace[0],body:'不得保存正文'}]});
  assert.equal(store.events(0,1000).filter(e=>e.type==='mod.question_source').length,1);
});

test('Mod 辅助程序的读取诊断经过真实入口独立存储并展示，不触发回执失败告警',async t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id),endpoint=store.endpoint(c.id)!;
  const diagnostic={last_error:{op:'status',code:'helper_start_failed',at:Date.now()}};
  assert.equal(modReadDiagnosticsSchema.safeParse(diagnostic).success,true);assert.equal(modDiagnosticsSchema.safeParse({consecutive:1,...diagnostic}).success,false);
  const native={pid:endpoint.pid!,parentPid:1,name:'claude',startedAt:endpoint.procStart!};
  const execution={home:broker.home,configHome:broker.home,identity:{pid:native.pid,native,record:{sessionId:c.sessionId!,cwd:c.cwd,procStart:native.startedAt}},request:((method:string,params:unknown)=>broker.dispatch(method,params)) as any};
  const input={operation:'status',sessionId:c.sessionId,inbox:endpoint.address,cwd:c.cwd,mod_version:VERSION,mod_revision:MOD_REVISION,mod_read_diagnostics:diagnostic};
  await mod(input,execution);await mod(input,execution);
  assert.deepEqual(store.setting<any>('modReadDiagnostic:'+c.id).diagnostic,diagnostic);assert.equal(store.setting('modReceiptDiagnostic:'+c.id),undefined);
  assert.equal(store.events(0,1000).filter(event=>event.type==='mod.read.failure').length,1);assert.equal(store.events(0,1000).filter(event=>event.type==='mod.receipt.failure').length,0);
  broker.pairAnomalies.observe(pair,store.peer(c.id));assert.equal(broker.deliveryHealth.hasPending(pair.id,x.id),false);
  const status=broker.status({host:'claude',sessionId:c.sessionId!,callId:'read-diagnostic-view'}) as any;
  assert.deepEqual(status.mod_read_diagnostics[0].diagnostic,diagnostic);assert.deepEqual(status.integrationIssues,[]);
});
