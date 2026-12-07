import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexDirectDelivery } from '../hosts/codex/codex-direct.js';
import { CodexAdapter, threadRegistration } from '../hosts/codex/adapter.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {RpcClient} from '../ipc/rpc.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { fixture } from './support/broker-fixture.js';
import { temporary } from './support/temporary.js';
import path from 'node:path';
import {writeFileSync,appendFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';

test('429 失败后的 systemError 仍可注入新消息并续跑；回执和正文均只有一次',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!,message=f.store.accept(pair,f.c,'失败后新来信','after-429');
  const read=f.codex.injectionState.bind(f.codex);
  f.codex.injectionState=async(...args)=>{const value=await read(...args);return{...value,thread:{...value.thread,status:{type:'systemError'},turns:[{id:'failed-429',status:'failed',error:{message:'exceeded retry limit, last status: 429 Too Many Requests'}}]}};};
  const delivery=new CodexDirectDelivery(f.store,f.codex),run=()=>delivery.deliver(f.x,endpoint,f.store.pending(f.x.id),async m=>JSON.stringify({messages:[{message_id:m.id,message:m.body}]}),()=>true,receipt=>f.store.transition(receipt.messageId,'contextObserved','已验证原生记录'));
  assert.equal(threadRegistration((await f.codex.injectionState(f.x,endpoint)).thread,endpoint.address)?.state,'ready');
  await run();await run();assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.store.message(message.id).attempts,1);assert.equal(f.codex.injected.length,1);assert.equal(f.codex.woken.length,1);
});

test('完成通知注入前明确失败才释放预约，成功回执后绑定唯一续跑轮次',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!,notice={...f.store.accept(pair,f.c,'完成状态事实','notice-fixture'),notice:true};
  const delivery=new CodexDirectDelivery(f.store,f.codex),notSubmitted:string[]=[],observed:string[]=[],continued:string[]=[];
  let offered=true;
  const run=()=>delivery.deliver(f.x,endpoint,offered?[notice]:[],async m=>JSON.stringify({messages:[],notices:[{notice_id:m.id,message:m.body}]}),()=>true,
    receipt=>observed.push(receipt.messageId),()=>true,turnId=>continued.push(turnId),id=>notSubmitted.push(id));
  f.codex.fail=new DeliveryError('not-written','隔离的提交前失败',false);await assert.rejects(run(),{code:'not-written'});
  assert.deepEqual(notSubmitted,[notice.id]);assert.deepEqual(observed,[]);assert.deepEqual(continued,[]);
  f.codex.fail=undefined;await run();offered=false;await run();assert.deepEqual(observed,[notice.id]);assert.deepEqual(continued,['injection-turn-1']);
  assert.equal(f.codex.injected.length,1);assert.equal(f.codex.woken.length,1);
});

test('批次后项明确未提交时，先前已注入的消息仍立即核对并续跑',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!;
  const messages=['first','second'].map(id=>f.store.accept(pair,f.c,id,id)),inject=f.codex.inject.bind(f.codex);
  let attempts=0;f.codex.inject=async(...args)=>{if(++attempts===2)throw new DeliveryError('before_second','第二项未提交');return inject(...args);};
  const delivery=new CodexDirectDelivery(f.store,f.codex);
  await assert.rejects(delivery.deliver(f.x,endpoint,messages,async m=>JSON.stringify({messages:[{message_id:m.id,message:m.body}]}),()=>true,
    receipt=>f.store.transition(receipt.messageId,'contextObserved')),{code:'before_second'});
  assert.equal(f.store.message(messages[0]!.id).state,'contextObserved');assert.equal(f.store.message(messages[1]!.id).state,'accepted');
  assert.equal(f.codex.continuations.length,1);assert.equal(f.codex.injected.length,1);
});

test('真实 Codex 注入在订阅准备失败时保留消息，已发出注入后断线才标记未知',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!,message=f.store.accept(pair,f.c,'投递仍待确认','wire-evidence');
  const adapter=new CodexAdapter(DEFAULT_CONFIG,temporary(t));t.after(()=>adapter.close());
  let preparation:Error|undefined,sends=0;
  const rpc=new RpcClient(()=>{sends++;queueMicrotask(()=>rpc.disconnected());},()=>{});t.after(()=>rpc.close());
  t.mock.method(adapter as any,'attachThread',async()=>{if(preparation)throw preparation;return rpc;});
  const direct=new CodexDirectDelivery(f.store,{inject:adapter.inject.bind(adapter),continueInjected:adapter.continueInjected.bind(adapter),injectionState:f.codex.injectionState.bind(f.codex)});
  const run=()=>direct.deliver(f.x,endpoint,[message],async()=>JSON.stringify({messages:[{message_id:message.id}]}),()=>true,()=>{});
  for(const error of [new BridgeError('attach_prepare','订阅前失败'),new DeliveryError('resume_unknown','订阅恢复结果未知',true)]){
    preparation=error;
    await assert.rejects(run(),{code:error.code,phase:'prepare',uncertain:false});
    assert.equal(f.store.message(message.id).state,'accepted');
    assert.equal(direct.status(f.x.id)?.attempts.length,0);
    assert.equal(sends,0);
  }
  preparation=undefined;
  await run();
  assert.equal(f.store.message(message.id).state,'unknown');
  assert.equal(direct.status(f.x.id)?.attempts.length,1);
  assert.equal(sends,1);
});

test('原生续跑在轮次来源准备失败时明确未提交，成功包缺少轮次时保留未知',async t=>{
  const f=fixture(t),adapter=new CodexAdapter(DEFAULT_CONFIG,temporary(t)),endpoint=f.store.endpoint(f.x.id)!;
  t.after(()=>adapter.close());
  let sends=0;
  const rpc=new RpcClient(message=>{sends++;queueMicrotask(()=>rpc.receive({id:message.id,result:{}}));},()=>{});t.after(()=>rpc.close());
  t.mock.method(adapter as any,'attachThread',async()=>rpc);
  (adapter as any).turnOrigin=async()=>{throw new BridgeError('origin_prepare','无法记录轮次来源');};
  await assert.rejects(adapter.continueInjected(f.x,endpoint),{code:'origin_prepare',uncertain:false});
  assert.equal(sends,0);
  (adapter as any).turnOrigin=undefined;
  await assert.rejects(adapter.continueInjected(f.x,endpoint),{code:'turn_result_unknown',uncertain:true});
  assert.equal(sends,1);
});

test('注入等待轮次已经翻页时，只有完整持久历史和该轮结束证据才释放原编号',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),home=temporary(t),file=path.join(home,'waiting.jsonl'),endpoint=f.store.endpoint(f.x.id)!;
  const adapter=new CodexAdapter(DEFAULT_CONFIG,home);t.after(()=>adapter.close());
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:f.x.sessionId}})+'\n','utf8');
  let listed=0,found=false;
  const rpc=new RpcClient(({id,method,params})=>queueMicrotask(()=>{
    const result=method==='thread/read'?{thread:{id:f.x.sessionId,cwd:home,path:file,status:{type:'idle'}}}:params.cursor
      ?{data:found?[{id:'waiting-turn',status:'interrupted'}]:[]}:{data:[{id:'later-turn',status:'completed'}],nextCursor:'older'};
    if(params.cursor)listed++;
    rpc.receive({id,result});
  }),()=>{});t.after(()=>rpc.close());
  adapter.connect=async()=>rpc;
  const {history}=await adapter.injectionState(f.x,endpoint);
  assert.ok(history.cursor);
  const message=f.store.accept(pair,f.c,'原编号','waiting');f.store.claim(message.id);f.store.transition(message.id,'unknown');
  const attempt={id:message.id,callId:'nxbridge-'+message.id,waitingTurn:'waiting-turn',at:Date.now()-4000,historyCursor:history.cursor};
  const setting='codexDirect:'+f.x.id,reservation={scope:JSON.stringify([pair.id,JSON.stringify([f.x.sessionId,endpoint.epoch])]),attempts:[attempt]};
  f.store.setSetting(setting,reservation);
  const direct=new CodexDirectDelivery(f.store,adapter),run=()=>direct.deliver(f.x,endpoint,[],async()=>undefined,()=>true,()=>{});
  await run();
  assert.equal(f.store.message(message.id).state,'unknown');
  assert.equal(direct.status(f.x.id)?.attempts[0]?.waitingTurn,'waiting-turn');
  found=true;f.store.setSetting(setting,reservation);
  await run();
  assert.equal(listed,2);
  assert.equal(f.store.message(message.id).state,'accepted');
  assert.equal(direct.status(f.x.id)?.attempts.length,0);
});

test('协调器在取件后冷启动，按实际持久调用对补证旧 unknown，不重投也不误结算无回执消息',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),home=temporary(t),file=path.join(home,'cold-receipt.jsonl'),message=f.store.accept(pair,f.c,'重启前已取件','cold-receipt'),unseen=f.store.accept(pair,f.c,'没有原生回执','no-receipt');
  for(const value of [message,unseen]){f.store.claim(value.id);f.store.transition(value.id,'unknown');}
  const row=(payload:unknown,type='response_item')=>({timestamp:new Date().toISOString(),type,payload});writeFileSync(file,[row({id:f.x.sessionId},'session_meta'),row({type:'function_call',name:'receive_messages',namespace:'claude',call_id:'native-receive'}),row({type:'function_call_output',call_id:'native-receive',output:JSON.stringify({messages:[{message_id:message.id}]})})].map(value=>JSON.stringify(value)).join('\n')+'\n','utf8');
  const adapter=new CodexAdapter(DEFAULT_CONFIG,home);t.after(()=>adapter.close());adapter.connect=async()=>({request:async(method:string)=>method==='thread/read'?{thread:{id:f.x.sessionId,path:file,status:{type:'idle'}}}:{data:[]}}) as any;f.codex.reconcile=adapter.reconcile.bind(adapter);
  await f.broker.reconcile(f.x.id);await f.broker.reconcile(f.x.id);assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.store.message(message.id).attempts,1);assert.equal(f.store.message(unseen.id).state,'unknown');assert.equal(f.codex.injected.length,0);assert.equal(f.codex.woken.length,0);
});

test('首次注入前没有历史游标时按提交时间找到新落盘调用对，清除预约并只续跑一次',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),home=temporary(t),file=path.join(home,'first-materialized.jsonl'),endpoint=f.store.endpoint(f.x.id)!,message=f.store.accept(pair,f.c,'新线程的第一条来信','first-materialized');
  const adapter=new CodexAdapter(DEFAULT_CONFIG,home);t.after(()=>adapter.close());adapter.connect=async()=>({request:async(method:string)=>method==='thread/read'?{thread:{id:f.x.sessionId,path:file,status:{type:'idle'}}}:{data:[]}}) as any;
  let injected=0,continued=0;adapter.inject=async(_peer,_endpoint,callId,output)=>{injected++;const row=(payload:unknown,type='response_item')=>({timestamp:new Date().toISOString(),type,payload});writeFileSync(file,[row({id:f.x.sessionId},'session_meta'),row({type:'function_call',name:'receive_messages',namespace:'claude',call_id:callId}),row({type:'function_call_output',call_id:callId,output})].map(value=>JSON.stringify(value)).join('\n')+'\n','utf8');};adapter.continueInjected=async()=>{continued++;return'first-turn';};
  const delivery=new CodexDirectDelivery(f.store,adapter),run=()=>delivery.deliver(f.x,endpoint,f.store.pending(f.x.id),async m=>JSON.stringify({messages:[{message_id:m.id,message:m.body}]}),()=>true,receipt=>f.store.transition(receipt.messageId,'contextObserved'));
  await run();await run();assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.store.message(message.id).attempts,1);assert.equal(injected,1);assert.equal(continued,1);assert.equal(delivery.status(f.x.id)?.attempts.length,0);assert.equal(delivery.pending(f.x.id),false);
});

test('活动轮次、等待标记或未知状态保留原消息，并去重记录等待原因供 status 和模型读取',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!,message=f.store.accept(pair,f.c,'先等原生状态','native-wait');
  const read=f.codex.injectionState.bind(f.codex);let type='systemError',flags:string[]=[],running=true;
  f.codex.injectionState=async(...args)=>{const value=await read(...args);return{...value,thread:{...value.thread,status:{type,activeFlags:flags},turns:[{id:'native-turn',status:running?'inProgress':'failed'}]}};};
  const delivery=(f.broker as any).codexDirect as CodexDirectDelivery,run=()=>delivery.deliver(f.x,endpoint,f.store.pending(f.x.id),async m=>JSON.stringify({messages:[{message_id:m.id,message:m.body}]}),()=>true,receipt=>f.store.transition(receipt.messageId,'contextObserved'));
  for(const scenario of [{type:'systemError',flags:[],running:true,state:'busy'},{type:'idle',flags:[],running:true,state:'busy'},{type:'systemError',flags:['waitingOnApproval'],running:false,state:'needsHuman'},{type:'systemError',flags:['waitingOnUserInput'],running:false,state:'needsHuman'},{type:'systemError',flags:['futureFlag'],running:false,state:'unknown'},{type:'futureStatus',flags:[],running:false,state:'unknown'},{type:'active',flags:[],running:false,state:'busy'}]){
    t.mock.timers.tick(10000);
    ({type,flags,running}=scenario);assert.equal(threadRegistration((await f.codex.injectionState(f.x,endpoint)).thread,endpoint.address)?.state,scenario.state);
    await run();await run();assert.equal(f.store.message(message.id).state,'accepted');assert.equal(f.store.message(message.id).attempts,0);
    const view=(f.broker.status() as any).peers.find((peer:any)=>peer.id===f.x.id).delivery_wait;assert.equal(view.reason,'native_thread_state');assert.equal(view.native_status,type);assert.match(view.message,/消息保留/);
  }
  assert.equal(f.store.events(0,1000).filter(event=>event.type==='codex.delivery.wait').length,7);assert.equal(f.codex.injected.length,0);assert.equal(f.codex.woken.length,0);
  type='systemError';flags=[];running=false;
  assert.equal(delivery.ready(f.x,endpoint,pair.id,true),false);
  delivery.nativeReady(f.x,{...endpoint,epoch:'old-epoch'},pair.id);
  assert.equal(delivery.ready(f.x,endpoint,pair.id,true),false);
  delivery.nativeReady(f.x,endpoint,pair.id);
  assert.equal(delivery.ready(f.x,endpoint,pair.id,true),true);
  await run();assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(delivery.status(f.x.id)?.wait,undefined);assert.equal(f.store.events(0,1000).filter(event=>event.type==='codex.delivery.resumed').length,1);
  assert.equal((f.broker.status() as any).peers.find((peer:any)=>peer.id===f.x.id).delivery_wait,undefined);
});

test('批次只有已预约的通知时按原生核验间隔读取',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!;
  const notice={...f.store.accept(pair,f.c,'已预约通知','duplicate-notice'),notice:true};
  const key='codexDirect:'+f.x.id,scope=JSON.stringify([pair.id,JSON.stringify([f.x.sessionId,endpoint.epoch])]);
  f.store.setSetting(key,{scope,attempts:[{id:notice.id,callId:'nxbridge-'+notice.id,at:Date.now(),notice:true}]});
  const direct=new CodexDirectDelivery(f.store,f.codex),read=t.mock.method(f.codex,'injectionState');
  const deliver=()=>direct.deliver(f.x,endpoint,[notice],async()=>assert.fail('已预约通知不能重复注入'),()=>true,()=>{});
  await deliver();await deliver();assert.equal(read.mock.callCount(),1);
  t.mock.timers.tick(10000);await deliver();assert.equal(read.mock.callCount(),2);
});

test('零次续跑因准入变化延后，原生就绪可提前解除核验间隔',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!;
  const key='codexDirect:'+f.x.id,scope=JSON.stringify([pair.id,JSON.stringify([f.x.sessionId,endpoint.epoch])]);
  f.store.setSetting(key,{scope,attempts:[],continuation:{anchor:'nxbridge-test',notice:false,attempts:0,at:0}});
  const direct=new CodexDirectDelivery(f.store,f.codex),nativeRead=f.codex.injectionState.bind(f.codex);
  let guarded=false,reads=0;
  t.mock.method(f.codex,'injectionState',async(...args:Parameters<typeof nativeRead>)=>{
    if(++reads===1)direct.nativeReady(f.x,endpoint,pair.id);
    return nativeRead(...args);
  });
  const deliver=()=>direct.deliver(f.x,endpoint,[],async()=>undefined,()=>guarded,()=>{});
  await deliver();assert.equal(direct.ready(f.x,endpoint,pair.id,false),true);
  await deliver();await deliver();assert.equal(reads,2);
  assert.equal(direct.status(f.x.id)?.continuation?.attempts,0);
  direct.nativeReady(f.x,{...endpoint,epoch:'另一代次'},pair.id);
  assert.equal(direct.ready(f.x,endpoint,pair.id,false),false);
  direct.nativeReady(f.x,endpoint,pair.id);guarded=true;
  await deliver();assert.equal(reads,3);assert.equal(f.codex.continuations.length,1);
});

for(const authenticated of [false,true])test('回环端点只有托管认证证明才使用本机注入与持久历史：'+authenticated,async t=>{
  const f=fixture(t),home=f.broker.home,pair=f.store.pair(f.c.id,f.x.id),endpoint={...f.store.endpoint(f.x.id)!,address:'ws://127.0.0.1:12345'},history=path.join(home,'history.jsonl');
  f.store.saveEndpoint(endpoint);
  saveManagedRuntime(home,{id:randomUUID(),owner:managedMarker(home),kind:'owned',state:'ready',endpoint:endpoint.address,createdAt:Date.now(),authenticatedLoopback:authenticated});
  const message=f.store.accept(pair,f.c,'回环正文','loopback');await f.broker.pump();
  assert.equal(f.store.message(message.id).state,authenticated?'contextObserved':'accepted');assert.equal(f.codex.injected.length,authenticated?1:0);assert.equal(f.codex.woken.length,1);
  writeFileSync(history,[{type:'session_meta',payload:{id:f.x.sessionId}},{type:'response_item',payload:{type:'function_call',call_id:'proof',name:'receive_messages',namespace:'claude',arguments:'{}'}},{type:'response_item',payload:{type:'function_call_output',call_id:'proof',output:JSON.stringify({messages:[{message_id:message.id}]})}}].map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
  const adapter=new CodexAdapter(DEFAULT_CONFIG,home);t.after(()=>adapter.close());
  adapter.attach=adapter.connect=async()=>({request:async()=>({thread:{id:f.x.sessionId,path:history,status:{type:'idle'},turns:[]}})}) as any;
  assert.equal((await adapter.injectionState(f.x,endpoint)).history.status,authenticated?'supported':'unavailable');
  assert.deepEqual((await adapter.reconcile(f.x,endpoint)).map(receipt=>receipt.messageId),[],'常规核验从尾部建立增量边界');
  appendFileSync(history,[{type:'response_item',payload:{type:'function_call',call_id:'new-proof',name:'receive_messages',namespace:'claude',arguments:'{}'}},{type:'response_item',payload:{type:'function_call_output',call_id:'new-proof',output:JSON.stringify({messages:[{message_id:message.id}]})}}].map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
  assert.deepEqual((await adapter.reconcile(f.x,endpoint)).map(receipt=>receipt.messageId),authenticated?[message.id]:[]);
});

test('正文持久化与续跑分别记账；续跑失败及协调器重启均只重试启动',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),message=f.store.accept(pair,f.c,'原文','call'),endpoint=f.store.endpoint(f.x.id)!;
  let starts=0;f.codex.continueInjected=async()=>{starts++;if(starts===1)throw new DeliveryError('rpc_error','已确认未启动',false);return'turn';};
  const run=(delivery:CodexDirectDelivery)=>delivery.deliver(f.x,endpoint,f.store.pending(f.x.id),async m=>JSON.stringify({messages:[{message_id:m.id,message:m.body}]}),()=>true,receipt=>f.store.transition(receipt.messageId,'contextObserved','已验证原生记录'));
  await run(new CodexDirectDelivery(f.store,f.codex));assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.codex.delivered.length,1);assert.equal(starts,1);
  t.mock.timers.tick(30000);await run(new CodexDirectDelivery(f.store,f.codex));assert.equal(starts,2);assert.equal(f.codex.delivered.length,1);
});

test('通知续跑尚未成功时确认新来信，旧通知撤销也不丢新来信续跑',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!,notice={...f.store.accept(pair,f.c,'旧通知','continuation-notice'),notice:true};
  let allowNotice=true,starts=0;const causes:unknown[]=[];
  f.codex.continueInjected=async(_peer,_endpoint,cause?:unknown)=>{causes.push(cause);if(++starts===1)throw new DeliveryError('not-started','首次未启动',false);return'partner-turn';};
  const delivery=new CodexDirectDelivery(f.store,f.codex),run=(messages:typeof notice[])=>delivery.deliver(f.x,endpoint,messages,async message=>JSON.stringify(message.notice?{notices:[{notice_id:message.id,message:message.body}]}:{messages:[{message_id:message.id,message:message.body}]}),()=>true,receipt=>f.store.transition(receipt.messageId,'contextObserved'),()=>allowNotice);
  await run([notice]);
  const message=f.store.accept(pair,f.c,'实际来信','continuation-message');await run([message as typeof notice]);
  assert.equal(causes.at(-1),'partner');
  allowNotice=false;t.mock.timers.tick(30000);await run([]);
  assert.deepEqual(causes,['notice','partner']);assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(delivery.status(f.x.id)?.continuation,undefined);
});

test('真实协调器胶水保留纯通知续跑来源',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!,notice={...f.store.accept(pair,f.c,'系统通知','glue-notice'),notice:true};
  const direct=(f.broker as any).codexDirect as CodexDirectDelivery;
  await direct.deliver(f.x,endpoint,[notice],async message=>JSON.stringify({notices:[{notice_id:message.id,message:message.body}]}),()=>true,()=>{});
  assert.deepEqual(f.codex.continuations,[{peerId:f.x.id,cause:'notice'}]);
});

test('耗尽且结果未知的通知续跑改为真实来信后仍先核验旧提交，再给新来信完整预算',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!,message=f.store.accept(pair,f.c,'新的真实任务','after-exhausted-notice');
  f.store.setSetting('codexDirect:'+f.x.id,{scope:JSON.stringify([pair.id,JSON.stringify([f.x.sessionId,endpoint.epoch])]),attempts:[],continuation:{anchor:'nxbridge-retired-notice',notice:true,attempts:3,at:Date.now(),uncertain:true}});
  const direct=(f.broker as any).codexDirect as CodexDirectDelivery;
  const run=(messages:typeof message[])=>direct.deliver(f.x,endpoint,messages,async m=>JSON.stringify({messages:[{message_id:m.id,message:m.body}]}),()=>true,receipt=>f.store.transition(receipt.messageId,'contextObserved'));
  await run([message]);assert.equal(direct.status(f.x.id)?.continuation?.notice,false);assert.equal(direct.status(f.x.id)?.continuation?.attempts,0);
  assert.equal(direct.status(f.x.id)?.continuation?.uncertain,true);assert.equal(f.codex.continuations.length,0);
  assert.equal(direct.ready(f.x,endpoint,pair.id,false),false,'结果未知期间不能因新来信重置 attempts 而反复读取历史');
  t.mock.timers.tick(30001);await run([]);
  assert.deepEqual(f.codex.continuations,[{peerId:f.x.id,cause:'partner'}]);assert.equal(direct.status(f.x.id)?.continuation,undefined);assert.equal(f.codex.injected.length,1);
});

for(const terminal of ['interrupted','completed','failed'])test('真实取件先认领时不注入；完整历史确认 '+terminal+' 活动队列丢弃后才补投',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!,message=f.store.accept(pair,f.c,'保持编号','once');
  const delivery=new CodexDirectDelivery(f.store,f.codex),original=f.codex.inject.bind(f.codex),read=f.codex.injectionState.bind(f.codex);let state='idle',attempts=0;
  let complete=false;
  f.codex.injectionState=async(peer,ep)=>{const value=await read(peer,ep);return{...value,history:{...value.history,complete},thread:{...value.thread,status:{type:state==='busy'?'active':state==='failed'?'systemError':'idle'},turns:state==='idle'?[]:[{id:'race-turn',status:state==='busy'?'inProgress':terminal}]}};};
  f.codex.inject=async(...args)=>{attempts++;if(attempts===1){state='busy';return;}await original(...args);};
  const run=()=>delivery.deliver(f.x,endpoint,f.store.pending(f.x.id),async m=>JSON.stringify({messages:[{message_id:m.id,message:m.body}]}),()=>true,receipt=>f.store.transition(receipt.messageId,'contextObserved'));
  await run();assert.equal(f.store.message(message.id).state,'sending');await run();assert.equal(attempts,1);
  for(let i=0;i<4;i++){t.mock.timers.tick(30000);await run();}
  assert.equal(delivery.status(f.x.id)?.attempts.length,1,'长轮次仍在执行时不能用未知结果核验上限遗失补投预约');
  state=terminal;t.mock.timers.tick(10000);await run();assert.equal(attempts,1);assert.equal(f.store.message(message.id).state,'unknown');
  complete=true;t.mock.timers.tick(10000);await run();assert.equal(f.store.message(message.id).state,'accepted');await run();assert.equal(attempts,2);assert.equal(f.store.message(message.id).state,'contextObserved');
  const next=f.store.accept(pair,f.c,'并发取件','pull');
  await delivery.deliver(f.x,endpoint,[next],async m=>{f.store.claim(m.id);f.store.transition(m.id,'unknown','真实工具已领取');return JSON.stringify({messages:[{message_id:m.id}]});},()=>true,()=>{});
  assert.equal(attempts,2);
});

test('超时续跑在同一空闲轮次下限次重试；未知注入核验有上限且不重投正文',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!,message=f.store.accept(pair,f.c,'只注入一次','uncertain');
  let starts=0;f.codex.continueInjected=async()=>{starts++;throw new DeliveryError('timeout','启动结果未知',true);};
  const delivery=new CodexDirectDelivery(f.store,f.codex),run=()=>delivery.deliver(f.x,endpoint,f.store.pending(f.x.id),async m=>JSON.stringify({messages:[{message_id:m.id,message:m.body}]}),()=>true,receipt=>f.store.transition(receipt.messageId,'contextObserved'));
  await run();for(let i=0;i<6;i++){t.mock.timers.tick(30000);await run();}
  assert.equal(starts,3);assert.equal(f.codex.delivered.length,1);assert.equal(f.store.message(message.id).state,'contextObserved');
  assert.equal(delivery.pending(f.x.id),false,'达到上限后不再逐次轮询原生历史');
  await f.broker.dispatch('health.monitor',{actor:{host:'claude',sessionId:f.c.sessionId!,callId:'monitor'}});
  assert.ok((f.broker.status() as any).capabilities.integrationIssues.some((issue:any)=>issue.code==='continuation_failed'));
  const next=f.store.accept(pair,f.c,'结果不明时保留','park');f.codex.inject=async()=>{throw new DeliveryError('timeout','注入结果未知',true);};
  await run();for(let i=0;i<6;i++){t.mock.timers.tick(30000);await run();}
  assert.equal(f.store.message(next.id).state,'unknown');assert.deepEqual(delivery.status(f.x.id)?.parked,[next.id]);assert.equal(delivery.status(f.x.id)?.attempts.length,0);
});

test('新线程基础读取不缓存为已订阅，首次历史落盘后重新 resume',async t=>{
  const f=fixture(t),adapter=new CodexAdapter(DEFAULT_CONFIG,temporary(t)),endpoint=f.store.endpoint(f.x.id)!;t.after(()=>adapter.close());
  let persisted=false,resumes=0;
  const rpc={closed:false,request:async(method:string)=>{
    if(method==='thread/resume'){resumes++;if(!persisted)throw new Error('no rollout found');}
    if(method==='thread/loaded/list')return{data:[f.x.sessionId]};
    return{thread:{id:f.x.sessionId,cwd:f.x.cwd,status:{type:'idle'}}};
  }};
  adapter.connect=async()=>rpc as any;
  await adapter.attach(f.x,endpoint);persisted=true;await adapter.attach(f.x,endpoint);await adapter.attach(f.x,endpoint);
  assert.equal(resumes,2);
});
