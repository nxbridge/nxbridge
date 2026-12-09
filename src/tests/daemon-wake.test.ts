import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fixture } from './support/broker-fixture.js';
import { temporary } from './support/temporary.js';
import { CodexDaemons, daemonRegistration, type DaemonDomain } from '../hosts/codex/codex-daemon.js';
import { authorizeDaemonWake, authorizeRoomDaemonWake, daemonContextChanged, daemonWakeAuthorized, observeDaemonContext } from '../hosts/codex/daemon-wake.js';
import { processIdentity } from '../process/process.js';
import { normalizedHome } from '../integration/hooks/session-bindings.js';
import { daemonDelivery } from '../broker/delivery/delivery-guidance.js';
import type { CodexThread } from '../hosts/codex/adapter.js';
import { HEALTH_WAKE_NOTICE } from '../types.js';
import { registration } from './support/registration.js';

test('守护进程的旧授权只保留原位升级时的 Codex 成员代次',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),oldScope=f.store.rooms.room(pair.id)!;
  const third=f.store.register(registration('codex','new-daemon-room-member'));
  const room=f.store.rooms.promotePair(pair.id,third.id,oldScope.revision);
  const key='daemonWakeConsent:'+room.id;
  for(const consent of [{source:'selection'},{source:'selection',memberId:f.x.id,membershipId:f.store.cooperationFor(f.x.id)?.membershipId}]){
    f.store.setSetting(key,consent);
    assert.equal(daemonWakeAuthorized(f.store,room,f.x),true);
    assert.equal(daemonWakeAuthorized(f.store,room,third),false);
  }
  f.store.rooms.leave(room.id,f.x.id,room.revision);
  f.store.rooms.join(room.id,f.x.id,f.store.rooms.room(room.id)!.revision);
  assert.equal(daemonWakeAuthorized(f.store,room,f.x),false);
  f.store.setSetting(key,{source:'selection'});
  assert.equal(daemonWakeAuthorized(f.store,room,f.x),false);
});

test('组队明确选择的 daemon 窗口仅允许对应的成员代次，多个成员授权互不覆盖',t=>{
  const f=fixture(t),domain={configHome:f.broker.home,pid:process.pid,procStart:'fixture-generation',address:'unix://formation-daemon'};
  const register=(id:string)=>f.store.register(daemonRegistration({id,cwd:f.c.cwd,source:'cli',status:{type:'idle'}},domain));
  const first=register('first-selected'),second=register('second-selected'),room=f.store.rooms.create([f.c.id,first.id,second.id]);
  authorizeRoomDaemonWake(f.store,first);
  assert.equal(daemonWakeAuthorized(f.store,room,first),true);
  assert.equal(daemonWakeAuthorized(f.store,room,second),false);
  authorizeRoomDaemonWake(f.store,second);
  assert.equal(daemonWakeAuthorized(f.store,room,first),true);
  assert.equal(daemonWakeAuthorized(f.store,room,second),true);
  f.store.rooms.leave(room.id,first.id,room.revision);
  f.store.rooms.join(room.id,first.id,f.store.rooms.room(room.id)!.revision);
  assert.equal(daemonWakeAuthorized(f.store,room,first),false);
  assert.equal(daemonWakeAuthorized(f.store,room,second),true);
});

test('同一 daemon 路线的空闲证据立即重开复查，迟到的忙碌结果与旧路线脉冲均不覆盖当前证据',async t=>{
  const f=fixture(t),native=await processIdentity(process.pid);
  const domain:DaemonDomain={configHome:temporary(t),pid:process.pid,procStart:native.startedAt,address:'unix://ready-pulse-daemon'};
  mkdirSync(path.join(domain.configHome,'app-server-daemon'));
  writeFileSync(path.join(domain.configHome,'app-server-daemon/daemon.pid'),JSON.stringify({pid:process.pid}),'utf8');
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {daemons}=f.broker as unknown as {daemons:CodexDaemons};
  const idle:CodexThread={id:'ready-pulse',cwd:f.c.cwd,source:'cli',status:{type:'idle'}};
  const peer=f.store.register(daemonRegistration(idle,domain)),endpoint=f.store.endpoint(peer.id)!,pair=f.store.pair(f.c.id,peer.id);
  authorizeDaemonWake(f.store,pair,'selection');
  let read=async():Promise<CodexThread>=>({...idle,status:{type:'notLoaded'}});
  let reads=0;
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string)=>{
    assert.equal(method,'thread/read');reads++;return{thread:await read()};
  }};
  (daemons as unknown as {clients:Map<string,unknown>}).clients.set(normalizedHome(domain.configHome),{...domain,rpc,at:Date.now(),revision:0,threads:[idle]});
  assert.equal(await daemons.wakeReady(peer,endpoint),false);
  assert.equal(daemons.wakeMayAdvance(peer,endpoint),false);
  daemons.nativeReady(peer,{...endpoint,procStart:'old-generation'});
  assert.equal(daemons.wakeMayAdvance(peer,endpoint),false,'相同地址的旧代次不能清除当前退避');
  t.mock.timers.tick(4999);assert.equal(daemons.wakeMayAdvance(peer,endpoint),false);
  t.mock.timers.tick(1);assert.equal(daemons.wakeMayAdvance(peer,endpoint),true);
  assert.equal(await daemons.wakeReady(peer,endpoint),false);
  const readyEdge=()=>{f.store.updatePeer(peer.id,{state:'busy'});f.store.updatePeer(peer.id,{state:'ready'});};
  readyEdge();
  assert.equal(daemons.wakeMayAdvance(peer,endpoint),true);
  assert.equal(daemons.canWake(peer,endpoint),false,'状态脉冲只重开核验，不授予投递许可');
  assert.equal(reads,2);

  let enter!:()=>void,finish!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),pending=new Promise<void>(resolve=>{finish=resolve;});
  read=async()=>{enter();await pending;return {...idle,status:{type:'active'}};};
  const stale=daemons.wakeReady(peer,endpoint);
  try{
    await entered;
    assert.equal(daemons.wakeMayAdvance(peer,endpoint),false,'软等待期间不重复安排相同路线');
    readyEdge();
    assert.equal(daemons.wakeMayAdvance(peer,endpoint),true,'同一时钟刻度出现的新空闲证据也可重开复查');
  }finally{finish();}
  assert.equal(await stale,false);
  assert.equal(f.store.peer(peer.id).state,'ready');
  assert.equal(daemons.wakeMayAdvance(peer,endpoint),true);
  assert.equal(daemons.canWake(peer,endpoint),false);
  read=async()=>idle;
  assert.equal(await daemons.wakeReady(peer,endpoint),true);
  assert.equal(daemons.canWake(peer,endpoint),true);
});

test('共享 daemon 仅向显式授权且已加载空闲的原线程注入续跑，不订阅、不恢复、不排队',async t=>{
  const f=fixture(t),native=await processIdentity(process.pid),domain:DaemonDomain={configHome:temporary(t),pid:process.pid,procStart:native.startedAt,address:'unix://wake-fixture'},calls:{method:string;params:any}[]=[];
  mkdirSync(path.join(domain.configHome,'app-server-daemon'));writeFileSync(path.join(domain.configHome,'app-server-daemon/daemon.pid'),JSON.stringify({pid:process.pid}),'utf8');
  let thread:CodexThread={id:'wake',cwd:f.c.cwd,source:'cli',status:{type:'idle'}},duringRead:(()=>void)|undefined;
  const client=new CodexDaemons(f.store,f.broker.config,domain.configHome,async input=>f.store.register(input));t.after(()=>client.close());
  await client.applySnapshot(domain,[thread]);const peer=f.store.find('codex','wake')!,endpoint=f.store.endpoint(peer.id)!,pair=f.store.pair(f.c.id,peer.id);
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string,params:any)=>{calls.push({method,params});if(method==='thread/read'){duringRead?.();return{thread};}if(method==='thread/loaded/list')return{data:[thread.id]};if(method==='turn/start')return{turn:{id:'started'}};return{};}};
  (client as any).clients.set(normalizedHome(domain.configHome),{...domain,rpc,at:0,revision:0,threads:[thread]});
  assert.equal(daemonWakeAuthorized(f.store,pair),false);assert.equal(await client.wakeReady(peer,endpoint),false);
  await assert.rejects(client.inject(peer,endpoint,'blocked','{}'),{code:'daemon_wake_unavailable',uncertain:false});
  authorizeDaemonWake(f.store,pair,'selection');assert.equal(await client.wakeReady(peer,endpoint),true);assert.equal(client.canWake(peer,endpoint),true);
  f.store.endContext({host:'codex',memberId:peer.id,sessionId:peer.sessionId!,callId:'closed'});
  assert.equal(f.store.bindings.current(peer.id)?.transitioning,true);
  await client.applySnapshot(domain,[thread]);assert.equal(f.store.bindings.current(peer.id)?.transitioning,false,'同一明确配对的原线程恢复加载后自动收敛');
  f.store.endContext({host:'codex',memberId:peer.id,sessionId:peer.sessionId!,callId:'new'},'reset');await client.applySnapshot(domain,[thread]);assert.equal(f.store.bindings.current(peer.id)?.transitioning,true,'/new 的过渡不能被仍加载的旧线程解除');
  await client.applySnapshot(domain,[{...thread,status:{type:'active'}}]);await client.applySnapshot(domain,[thread]);assert.equal(f.store.bindings.current(peer.id)?.transitioning,true,'被动状态更新也不能解除 /new 过渡');
  f.store.register(daemonRegistration(thread,domain));
  assert.equal(f.store.bindings.current(peer.id)?.transitionReason,'reset','普通登记不能消费仍待后继会话使用的原因');
  f.store.register({...daemonRegistration(thread,domain),contextStart:true});
  assert.equal(f.store.bindings.current(peer.id)?.transitionReason,undefined,'完成的旧过渡原因不能污染下一次关闭');
  const output=JSON.stringify({messages:[{message_id:'one',message:'唯一正文'}]});await client.inject(peer,endpoint,'nxbridge-one',output);assert.equal(await client.continueInjected(peer,endpoint),'started');
  assert.deepEqual(calls.filter(value=>value.method==='turn/start').map(value=>value.params),[{threadId:peer.sessionId,input:[]}]);
  assert.equal(calls.find(value=>value.method==='thread/inject_items')!.params.items[1].output,output);
  assert.ok(calls.every(value=>['thread/read','thread/inject_items','turn/start'].includes(value.method)),'唤醒只查询目标，不能等待无关线程的完整扫描');
  const mutations=()=>calls.filter(value=>['turn/start','thread/inject_items'].includes(value.method)).length,before=mutations();
  thread={...thread,status:{type:'notLoaded'}};
  assert.equal(await client.wakeReady(peer,endpoint),false,'原线程卸载后不能沿用上一轮证据');await assert.rejects(client.continueInjected(peer,endpoint),{uncertain:false});
  thread={...thread,status:{type:'idle'}};
  const replacement={...thread,id:'new-visible-root'};
  await client.applySnapshot(domain,[thread,replacement]);assert.equal(daemonContextChanged(f.store,peer,endpoint),true);
  assert.equal(await client.wakeReady(peer,endpoint),false);await assert.rejects(client.inject(peer,endpoint,'old-after-new','{}'),{uncertain:false});
  const changed=daemonDelivery(peer,endpoint,1,false,false,false,true);assert.equal(changed.delivery_wait?.state,'context_changing');assert.match(changed.delivery_wait!.message,/新对话.*nxbridge pair.*不会自动转发/);
  client.nativeInteraction(peer);assert.equal(daemonContextChanged(f.store,peer,endpoint),false);assert.equal(await client.wakeReady(peer,endpoint),true);
  observeDaemonContext(f.store,{...peer,sessionId:'another-visible-root'},endpoint);assert.equal(daemonContextChanged(f.store,peer,endpoint),true);
  authorizeDaemonWake(f.store,pair,'terminal');assert.equal(daemonContextChanged(f.store,peer,endpoint),false);
  observeDaemonContext(f.store,{...peer,sessionId:'other-project',cwd:path.resolve('/different-project')},endpoint);assert.equal(daemonContextChanged(f.store,peer,endpoint),false);
  duringRead=()=>observeDaemonContext(f.store,{...peer,sessionId:'changed-during-read'},endpoint);
  await assert.rejects(client.inject(peer,endpoint,'late-context','{}'),{uncertain:false});duringRead=undefined;client.nativeInteraction(peer);
  for(const block of [()=>f.store.setPaused(true,pair.id),()=>f.store.updatePeer(peer.id,{enabled:false}),()=>f.store.updatePeer(f.c.id,{enabled:false}),()=>f.store.updatePeer(peer.id,{state:'paused'}),()=>f.store.saveEndpoint({...endpoint,pendingContext:true})]){
    f.store.setPaused(false,pair.id);f.store.updatePeer(peer.id,{state:'ready',enabled:true});f.store.updatePeer(f.c.id,{enabled:true});f.store.saveEndpoint(endpoint);block();
    await assert.rejects(client.inject(peer,endpoint,'blocked','{}'),{uncertain:false});
  }
  f.store.updatePeer(peer.id,{state:'ready'});f.store.saveEndpoint(endpoint);
  thread={...thread,status:{type:'active',activeFlags:['waitingOnApproval']}};
  assert.equal(await client.wakeReady(peer,endpoint),false);assert.equal(f.store.peer(peer.id).state,'needsHuman');
  const guidance=daemonDelivery(f.store.peer(peer.id),endpoint,0);assert.equal(guidance.delivery_wait?.state,'needs_human');assert.match(guidance.delivery_wait!.message,/会话 wake.*不会自动批准.*codex resume wake/);
  assert.equal(daemonDelivery(f.store.peer(peer.id),endpoint,0,false,false,false,true).delivery_wait?.state,'needs_human','新对话证据不能遮住原会话仍在等待审批的事实');
  f.store.updatePeer(peer.id,{state:'ready'});thread={...thread,status:{type:'idle'}};duringRead=()=>f.store.unpair(pair.id);
  await assert.rejects(client.inject(peer,endpoint,'late','{}'),{uncertain:false});assert.equal(mutations(),before,'校验期间配对改变不得落入原生写入');
});

test('完成唤醒复用共享 daemon 的当前空闲授权，队列最后复核不重连',async t=>{
  const f=fixture(t),native=await processIdentity(process.pid),domain:DaemonDomain={configHome:temporary(t),pid:process.pid,procStart:native.startedAt,address:'unix://completion-daemon'},calls:{method:string;params:any}[]=[];
  mkdirSync(path.join(domain.configHome,'app-server-daemon'));writeFileSync(path.join(domain.configHome,'app-server-daemon/daemon.pid'),JSON.stringify({pid:process.pid}),'utf8');
  let thread:CodexThread={id:'parent',cwd:f.c.cwd,source:'cli',status:{type:'idle'}};
  const client=new CodexDaemons(f.store,f.broker.config,domain.configHome,async input=>f.store.register(input));t.after(()=>client.close());
  await client.applySnapshot(domain,[thread]);const peer=f.store.find('codex','parent')!,endpoint=f.store.endpoint(peer.id)!,pair=f.store.pair(f.c.id,peer.id);
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string,params:any)=>{calls.push({method,params});if(method==='thread/read')return{thread};if(method==='turn/start')return{turn:{id:'completion-turn'}};throw Error('不得重连或恢复：'+method);}};
  const clients=(client as any).clients as Map<string,unknown>;clients.set(normalizedHome(domain.configHome),{...domain,rpc,at:Date.now(),revision:0,threads:[thread]});
  assert.equal(await client.queueWakeReady(peer,endpoint),false);
  authorizeDaemonWake(f.store,pair,'selection');assert.equal(await client.queueWakeReady(peer,endpoint),true);
  assert.equal(await client.wake(peer,endpoint,async()=>true),'completion-turn');
  assert.deepEqual(calls.filter(call=>call.method==='turn/start').map(call=>call.params),[{threadId:'parent',input:[{type:'text',text:HEALTH_WAKE_NOTICE}]}]);
  await assert.rejects(client.wake(peer,endpoint,async()=>{f.store.setPaused(true,pair.id);return true;}),{code:'daemon_wake_unavailable',uncertain:false});
  f.store.setPaused(false,pair.id);thread={...thread,status:{type:'active',activeFlags:['waitingForApproval']}};
  assert.equal(await client.queueWakeReady(peer,endpoint),false);assert.equal(f.store.peer(peer.id).state,'needsHuman');
  f.store.updatePeer(peer.id,{state:'ready'});clients.delete(normalizedHome(domain.configHome));const before=calls.length;
  assert.equal(await client.queueWakeReady(peer,endpoint),false);assert.equal(calls.length,before,'不能启动 daemon version 或恢复连接');
});
