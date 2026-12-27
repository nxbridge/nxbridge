import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {appendFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {CodexTurnRecovery} from '../broker/recovery/codex-turn-recovery.js';
import type {CodexTurnStatuses} from '../broker/recovery/codex-turn-status.js';
import {turnTarget} from '../broker/recovery/codex-turn-target.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {RpcClient,type RpcMessage} from '../ipc/rpc.js';
import {CodexModelRequests} from '../hosts/codex/codex-model-request.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {FakeAdapter} from './support/fake-adapter.js';

type View={phase:string;stops:number;starts:number};
const error503={message:'service unavailable',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:503}}};
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));


function setup(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:1800000000000});
  let restored:Broker|undefined;

  t.after(async()=>{await restored?.stop();});
  const f=fixture(t),{store,c,x}=f;
  store.pair(c.id,x.id);
  const root=store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const endpoint={...store.endpoint(x.id)!,configHome:f.broker.home};
  store.saveEndpoint(endpoint);
  const id='retry-child',file=path.join(f.broker.home,'child.jsonl');
  const child=store.register(registration('codex',id,{kind:'subagent',parentId:root.sessionId!,state:'busy',
    endpoint:{...endpoint,epoch:id,configHome:undefined}}));
  const thread={id,cwd:child.cwd,parentThreadId:root.sessionId!,path:file,status:{type:'active',activeFlags:[] as string[]}};
  const item={id:'item',type:'agentMessage',text:'已有工作',status:'completed'};
  let turn:{id:string;status:string;error?:unknown}={id:'original',status:'inProgress'};
  const append=(payload:object,type='response_item')=>appendFileSync(file,JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n','utf8');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id}})+'\n','utf8');
  const opened=()=>append({type:'task_started',turn_id:turn.id},'event_msg');
  opened();
  let broker=f.broker;
  const services=()=>broker as unknown as {turnRecovery:CodexTurnRecovery;turnStatuses:CodexTurnStatuses};
  const status=()=>services().turnStatuses.forMember(root)?.[0];
  const run=()=>store.setting<{phase:string;resumeAt?:number;submittedTurn?:string}>('codexTurnRun:'+child.id);
  const writes:RpcMessage[]=[];
  const counts=()=>({stops:writes.filter(m=>m.method==='turn/interrupt').length,starts:writes.filter(m=>m.method==='turn/start').length});
  const hooks:{beforeStart?:()=>void;beforeInterrupt?:()=>void;beforeRead?:()=>void}={};
  let rpc:RpcClient,holdRead=false,readHeld:RpcMessage|undefined;
  function connect(adapter:FakeAdapter){
    rpc=new RpcClient(msg=>{
      const {method,params}=msg;
      if(method==='thread/loaded/list')return reply(msg,{data:[id,root.sessionId]});
      assert.equal(params.threadId,id);
      if(method==='thread/read'){
        hooks.beforeRead?.();
        if(holdRead){readHeld=msg;return;}
        return reply(msg,{thread:structuredClone(thread)});
      }
      if(method==='thread/turns/list')return reply(msg,{data:[{...turn,items:[]}]});
      if(method==='thread/items/list')return reply(msg,{data:[{turnId:turn.id,item:{...item}}]});
      assert.ok(method==='turn/start'||method==='turn/interrupt');
      writes.push(msg);
    },()=>{});
    const request=rpc.request.bind(rpc);
    t.mock.method(rpc,'request',(...args:Parameters<RpcClient['request']>)=>{
      if(args[0]==='turn/start')hooks.beforeStart?.();
      if(args[0]==='turn/interrupt')hooks.beforeInterrupt?.();
      return request(...args);
    });
    t.mock.method(adapter,'connect',async()=>rpc);
  }
  function reply(message:RpcMessage,result:unknown){rpc.receive({id:message.id,result});}
  connect(f.codex);
  t.after(()=>rpc.disconnected());
  const notify=(method:string,params:object)=>broker.health.observe(endpoint.address,{method,params:{threadId:id,turnId:turn.id,...params}});
  const retry=(error:unknown=error503)=>notify('error',{willRetry:true,error});
  const patrol=()=>services().turnRecovery.patrol();
  const target=()=>turnTarget(store,store.peer(child.id));
  const preview=()=>services().turnRecovery.preview(target());
  const explicit=()=>services().turnRecovery.explicit(target(),'original','request','恢复指定子轮次');
  const advance=(ms:number)=>t.mock.timers.tick(ms);
  const wait=async(condition:()=>boolean)=>{
    const deadline=performance.now()+3000;
    while(!condition()){
      assert.ok(performance.now()<deadline,'等待原生请求超时 '+JSON.stringify({run:run(),row:status(),...counts()}));
      await tick();
    }
  };
  const interruptAck=async()=>{
    holdRead=true;
    reply(writes.at(-1)!,{});
    await wait(()=>!!readHeld);
    assert.equal(run()?.phase,'confirming');
  };
  const ack=()=>reply(writes.at(-1)!,{});
  const end=(state:string,error?:unknown)=>{
    turn={id:turn.id,status:state,error};thread.status.type='idle';
  };
  const idle=()=>{
    end('interrupted');holdRead=false;
    if(readHeld){reply(readHeld,{thread:structuredClone(thread)});readHeld=undefined;}
  };
  function active(id:string){
    turn={id,status:'inProgress'};thread.status.type='active';opened();
  }
  const accepted=()=>{
    active('next-'+counts().starts);
    reply(writes.at(-1)!,{turn});
    notify('turn/started',{turn});
  };
  const notSent=()=>rpc.receive({id:writes.at(-1)!.id,error:{code:-32600,message:'当前没有接收请求'}});
  const disconnect=()=>{rpc.disconnected();readHeld=undefined;holdRead=false;};
  const restart=()=>{
    const codex=new FakeAdapter();
    broker=new Broker(store,{...DEFAULT_CONFIG,implicit:'never'},{codex,claude:new FakeAdapter()} as unknown as Adapters,f.broker.home);
    restored=broker;
    connect(codex);
  };
  return{store,child,root,id,thread,item,counts,run,hooks,append,endpoint,notify,retry,patrol,preview,explicit,advance,wait,active,notSent,
    broker:()=>broker,
    ack,interruptAck,end,idle,accepted,disconnect,restart,status,home:f.broker.home};
}

async function continuing(f:ReturnType<typeof setup>){
  const pending=f.explicit();
  await f.wait(()=>f.counts().stops===1);await f.interruptAck();f.idle();
  await f.wait(()=>f.counts().starts===1);
  return{pending};
}


for(const [name,trace] of modelTraces<View>('codexTurnRecovery'))test('Codex 轮次恢复回放 '+name,async t=>{
  const f=setup(t);
  let pending:Promise<unknown>|undefined;
  for(const {event,state} of trace){
    switch(event){
      case 'begin': await f.preview();break;
      case 'retry':
        if(f.status())f.advance(30000);
        f.retry();
        if(!f.counts().stops&&!f.status())await f.patrol();
        break;
      case 'early':f.advance(299000);break;
      case 'minute':f.advance(60000);break;
      case 'read':await f.preview();break;
      case 'progress':f.notify('item/agentMessage/delta',{delta:'有新进展'});break;
      case 'approval':
        f.thread.status.activeFlags=['waitingOnApproval'];
        assert.match((await f.preview()).message,/审批/);break;
      case 'release':f.thread.status.activeFlags=[];break;
      case 'tool':
        Object.assign(f.item,{id:'wait',type:'collabAgentToolCall',status:'inProgress'});
        assert.match((await f.preview()).message,/work may still be running/i);break;
      case 'auto':
        if(state.phase==='interrupting'){
          pending=f.patrol();await f.wait(()=>f.counts().stops===1);
        }else await f.patrol();
        break;
      case 'explicit':
        if(state.phase==='interrupting'){
          pending=f.explicit();await f.wait(()=>f.counts().stops===1);
        }else await assert.rejects(f.explicit(),error=>['turn_waiting','recovery_already_requested','turn_changed'].includes((error as Error&{code:string}).code));
        break;
      case 'ack':await f.interruptAck();break;
      case 'uncertain':
        f.disconnect();await assert.rejects(pending!,{uncertain:true});pending=undefined;break;
      case 'restart':
        f.disconnect();await pending;pending=undefined;f.restart();
        if(state.phase==='uncertain')await f.patrol();
        break;
      case 'newParent':
        f.thread.parentThreadId='replacement';f.store.updatePeer(f.child.id,{parentId:'replacement'});break;
      case 'idleInterrupted':f.idle();break;
      case 'cooldown':f.advance(900000);break;
      case 'start':
        if(state.phase==='starting'){
          pending??=f.patrol();await f.wait(()=>f.counts().starts===state.starts);
        }else{
          await pending;pending=undefined;await f.patrol();
        }
        break;
      case 'accepted':f.accepted();await pending;pending=undefined;break;
      case 'notSent':f.notSent();await pending;pending=undefined;break;
      case 'failed503':f.end('failed',error503);f.advance(30000);await f.patrol();break;
      case 'done':f.end('completed');f.advance(30000);await f.patrol();break;
      default:assert.fail('没有对应的生产操作 '+event);
    }
    assert.deepEqual(f.counts(),{stops:state.stops,starts:state.starts},event);
    const run=f.run();
    if(state.phase==='busy')assert.equal(run?.phase,state.starts?'running':undefined,event);
    else if(state.phase==='stopped'){
      if(event==='done')assert.equal(run,undefined);
      else assert.equal(f.store.peersForSession('codex',f.thread.parentThreadId).length,0);
    }else if(state.phase==='pending'){

      assert.equal(f.thread.status.type,'idle');
      assert.ok(run?.phase==='confirming'||run?.phase==='backoff'&&run.resumeAt!<=Date.now());
    }else assert.equal(run?.phase,state.phase,event);
  }
  if(name==='automatic')assert.equal(f.status()?.state,'native_retry');
});

test('未订阅子代理按根配置读取同代原生日志，重复读不计重试，隐藏工具阻止自动中断',async t=>{
  const f=setup(t),db=new DatabaseSync(path.join(f.home,'logs_2.sqlite'));
  try{
    db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
    const insert=db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,0,?,?)');
    const record=()=>insert.run(f.id,'codex_http_client::client',Date.now()/1000,'pid:'+f.endpoint.pid+':test',
      'turn{turn.id=original}:model_client.stream_responses_api{api.path="/responses"}: Request completed method=POST url=http://local/responses status=503 Service');
    await f.preview();f.advance(30000);record();await f.patrol();
    assert.equal(f.status()?.state,'observing');
    f.advance(300000);await f.patrol();assert.equal(f.counts().stops,0);
    f.append({type:'function_call',name:'run',call_id:'tool'});
    f.advance(30000);record();await f.patrol();
    assert.equal(f.counts().stops,0);assert.equal(f.status(),undefined);
    f.append({type:'function_call_output',call_id:'tool',output:'已完成'});
    f.advance(30000);record();await f.patrol();
    assert.equal(f.status()?.state,'observing');
    f.advance(300000);record();
    const work=f.patrol();await f.wait(()=>f.counts().stops===1);
    await f.interruptAck();f.idle();await f.wait(()=>f.counts().starts===1);
    f.accepted();await work;
    assert.equal(f.run()?.submittedTurn,'next-1');
  }finally{db.close();}
});

test('终态与重启后的首次快照晚于同轮网络错误，仍能按日志退避并只续跑一次',async t=>{
  const f=setup(t),{pending}=await continuing(f);
  f.accepted();await pending;
  const db=new DatabaseSync(path.join(f.home,'logs_2.sqlite'));
  try{
    db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
    db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,0,?,?)')
      .run(f.id,'codex_http_client::client',Date.now()/1000,'pid:'+f.endpoint.pid+':test',
        'turn{turn.id=next-1}:model_client.stream_responses_api{api.path="/responses"}: Request failed is_connect=true');
    f.advance(30000);f.end('failed',{codexErrorInfo:{responseTooManyFailedAttempts:{}}});await f.patrol();
    assert.equal(f.run()?.phase,'backoff');
    f.disconnect();f.restart();f.advance(900000);
    const next=f.patrol();await f.wait(()=>f.counts().starts===2);f.accepted();await next;
    assert.equal(f.run()?.submittedTurn,'next-2');
    assert.deepEqual(f.counts(),{stops:1,starts:2});
  }finally{db.close();}
});

test('终态投影尚未追上续跑轮次时保留确切提交，后到的同轮服务失败进入退避',async t=>{
  const f=setup(t),{pending}=await continuing(f);
  f.accepted();await pending;
  f.end('interrupted');await f.patrol();
  assert.equal(f.run()?.submittedTurn,'next-1');
  f.advance(30000);f.end('failed',error503);await f.patrol();
  assert.equal(f.status()?.state,'backoff');
  assert.deepEqual(f.counts(),{stops:1,starts:1});
});

test('同编号续跑先投影为已中断，再恢复活动和 503 时只保留原生重试',async t=>{
  const f=setup(t),{pending}=await continuing(f);
  const since=Date.now();
  f.accepted();await pending;
  f.end('interrupted');await f.patrol();
  f.advance(30000);f.active('next-1');await f.patrol();
  f.advance(30000);f.retry();await f.patrol();
  assert.equal(f.status()?.state,'native_retry');
  assert.equal(f.status()?.since,since);
  f.advance(300000);f.retry();await f.patrol();
  assert.equal(f.status()?.state,'native_retry');
  assert.deepEqual(f.counts(),{stops:1,starts:1});
});

test('再次提交后读到刚刚失败的前驱仍保留新回执，不重发也不遗失后续退避',async t=>{
  const f=setup(t),{pending}=await continuing(f);
  f.accepted();await pending;
  f.end('failed',error503);await f.patrol();f.advance(900000);
  const again=f.patrol();await f.wait(()=>f.counts().starts===2);f.accepted();await again;
  f.active('next-1');f.end('failed',error503);f.advance(30000);await f.patrol();
  assert.equal(f.run()?.submittedTurn,'next-2');
  f.active('next-2');f.end('failed',error503);f.advance(30000);await f.patrol();
  assert.equal(f.status()?.state,'backoff');
  assert.deepEqual(f.counts(),{stops:1,starts:2});
});

test('中断确认前收到新轮通知，旧轮空闲概要不得覆盖该通知',async t=>{
  const f=setup(t),pending=f.explicit();
  await f.wait(()=>f.counts().stops===1);
  f.notify('turn/started',{turnId:'other',turn:{id:'other',status:'inProgress'}});
  f.idle();f.ack();
  assert.partialDeepStrictEqual(await pending,{state:'stopped'});
  assert.deepEqual(f.counts(),{stops:1,starts:0});
});

test('重启后未订阅线程凭只读后继轮解除未知状态，同轮维持禁止重发',async t=>{
  const f=setup(t),pending=f.explicit();
  await f.wait(()=>f.counts().stops===1);
  f.idle();
  f.disconnect();await assert.rejects(pending,{uncertain:true});
  f.restart();await f.patrol();
  assert.equal(f.status()?.state,'uncertain');
  f.active('other');f.advance(30000);await f.patrol();
  assert.equal(f.run(),undefined);
  assert.deepEqual(f.counts(),{stops:1,starts:0});
});

test('中断结果未知后读到原轮已完成，解除观察且不重发',async t=>{
  const f=setup(t),pending=f.explicit();
  await f.wait(()=>f.counts().stops===1);
  f.disconnect();await assert.rejects(pending,{uncertain:true});
  f.restart();f.end('completed');await f.patrol();
  assert.equal(f.run(),undefined);assert.equal(f.status(),undefined);
  assert.deepEqual(f.counts(),{stops:1,starts:0});
});

test('未订阅的子线程在健康快照后换轮、退避中换轮，均在下次巡检接纳新事实',async t=>{
  const f=setup(t);
  await f.preview();
  f.active('another');f.advance(30000);await f.patrol();
  assert.equal(f.broker().health.get(f.endpoint.address,f.id)?.turnId,'another');
  f.active('original');await f.preview();
  const {pending}=await continuing(f);
  f.accepted();await pending;f.end('failed',error503);f.advance(30000);await f.patrol();
  assert.equal(f.status()?.state,'backoff');
  f.active('new-work');f.advance(30000);await f.patrol();
  assert.equal(f.run(),undefined);assert.equal(f.status(),undefined);
  assert.deepEqual(f.counts(),{stops:1,starts:1});
});

test('原配对归档后原号恢复，旧子线程的退避失效，原消息仍可正常领取',async t=>{
  const f=setup(t),{pending}=await continuing(f);
  f.accepted();await pending;f.end('failed',error503);await f.patrol();
  assert.equal(f.run()?.phase,'backoff');
  const pair=f.store.pairFor(f.root.id)!,actor={host:'codex',sessionId:f.root.sessionId!,callId:'restored'};
  const message=f.store.accept(pair,f.store.peer(pair.claude),'仍须交付','retained');
  f.store.transition(message.id,'held','等恢复');
  f.store.unpair(pair.id);f.store.restorePair(pair.id);
  assert.equal(f.status(),undefined);
  f.advance(30000);await f.patrol();
  assert.equal(f.run(),undefined);
  await f.broker().dispatch('messages.read',{actor,message_ids:[message.id]});
  assert.equal(f.store.message(message.id).state,'contextObserved');
  assert.deepEqual(f.counts(),{stops:1,starts:1});
});

test('中断已确认后原配对离开再恢复，旧核验不能提交续跑',async t=>{
  const f=setup(t),pending=f.explicit();
  await f.wait(()=>f.counts().stops===1);await f.interruptAck();
  const {id}=f.store.pairFor(f.root.id)!;
  f.store.unpair(id);f.store.restorePair(id);
  f.idle();
  await assert.rejects(pending,{code:'session_changed'});
  await f.patrol();
  assert.equal(f.run(),undefined);
  assert.deepEqual(f.counts(),{stops:1,starts:0});
});

test('最后一次读取已更正为同轮成功，不再提交',async t=>{
  const f=setup(t),pending=f.explicit();
  await f.wait(()=>f.counts().stops===1);await f.interruptAck();
  f.hooks.beforeRead=()=>f.end('completed');
  f.idle();assert.partialDeepStrictEqual(await pending,{state:'stopped'});
  assert.deepEqual(f.counts(),{stops:1,starts:0});
});

test('原生结束通知先于旧概要到达时，准备续跑的同轮必须仍为已中断',async t=>{
  const f=setup(t),pending=f.explicit();
  await f.wait(()=>f.counts().stops===1);await f.interruptAck();
  f.hooks.beforeStart=()=>f.notify('turn/completed',{turn:{id:'original',status:'completed'}});
  f.idle();assert.partialDeepStrictEqual(await pending,{state:'stopped'});
  assert.deepEqual(f.counts(),{stops:1,starts:0});
});

test('只补结同轮已回执的尾项工具，另一个并行工具仍阻止自动中断',async t=>{
  const f=setup(t);
  Object.assign(f.item,{id:'A',type:'commandExecution',status:'inProgress'});
  f.append({type:'function_call',name:'run',call_id:'A'});await f.preview();
  f.append({type:'function_call',name:'run',call_id:'B'});
  f.append({type:'function_call_output',call_id:'A'});
  Object.assign(f.item,{id:'other',type:'agentMessage',status:'completed'});await f.preview();
  f.advance(300000);f.retry();await f.patrol();
  assert.deepEqual((await f.preview()).health?.tools,['B']);
  f.append({type:'function_call_output',call_id:'B'});f.advance(30000);f.retry();await f.patrol();
  assert.equal(f.status()?.state,'observing');assert.equal(f.counts().stops,0);
});

for(const code of [401,429])test('退避后写入前更正为 HTTP '+code+'，撤销自动提交',async t=>{
  const f=setup(t),{pending}=await continuing(f);
  f.accepted();await pending;
  f.end('failed',error503);await f.patrol();
  assert.equal(f.status()?.state,'backoff');
  let reads=0;
  f.hooks.beforeRead=()=>{if(++reads===2)f.end('failed',{codexErrorInfo:{httpConnectionFailed:{httpStatusCode:code}}});};
  f.advance(900000);await f.patrol();
  assert.equal(reads,2);assert.equal(f.run(),undefined);
  assert.deepEqual(f.counts(),{stops:1,starts:1});
});

test('暂停中断连续观察，恢复后同一条旧重试不折抵新的五分钟',async t=>{
  const f=setup(t);
  await f.preview();f.retry();await f.patrol();
  const pair=f.store.pairFor(f.root.id)!;
  f.store.setPaused(true,pair.id);f.advance(300000);await f.patrol();
  f.store.setPaused(false,pair.id);f.advance(30000);await f.patrol();
  assert.equal(f.status()?.since,Date.now());
  f.advance(30000);f.retry();await f.patrol();
  assert.equal(f.status()?.state,'observing');assert.equal(f.counts().stops,0);
});

test('上下文耗尽不能用早先的 503 归因为临时失败',async t=>{
  const f=setup(t),{pending}=await continuing(f);
  f.accepted();await pending;
  t.mock.method(CodexModelRequests.prototype,'read',()=>({
    state:'retrying' as const,kind:'http' as const,statusCode:503,at:Date.now(),source:'native-log' as const,
  }));
  f.end('failed',{codexErrorInfo:'contextWindowExceeded'});await f.patrol();
  assert.equal(f.run(),undefined);assert.equal(f.status(),undefined);
});

test('中断确认跨过巡检周期，另一轮巡检不会争用连接或清掉新观察',async t=>{
  const f=setup(t);
  await f.preview();f.retry();await f.patrol();
  f.advance(300000);f.retry();
  const work=f.patrol();await f.wait(()=>f.counts().stops===1);await f.interruptAck();
  f.advance(30000);await f.patrol();assert.equal(f.status()?.state,'confirming');
  f.idle();await f.wait(()=>f.counts().starts===1);f.accepted();await work;
  assert.deepEqual(f.counts(),{stops:1,starts:1});
});

test('续跑被明确拒绝可以稍后再试，成功写入但回执落盘失败不能重发',async t=>{
  const f=setup(t),{pending}=await continuing(f);
  f.notSent();assert.partialDeepStrictEqual(await pending,{state:'pending'});
  assert.equal(f.run()?.phase,'backoff');
  f.advance(900000);const work=f.patrol();await f.wait(()=>f.counts().starts===2);
  const save=f.store.setSetting.bind(f.store);
  const fault=t.mock.method(f.store,'setSetting',(key:string,value:unknown)=>{
    if(key==='codexTurnRun:'+f.child.id&&(value as {phase:string}).phase==='running')throw new Error('落盘失败');
    return save(key,value);
  });
  f.accepted();await work;fault.mock.restore();
  assert.equal(f.run()?.phase,'starting');
  f.disconnect();f.restart();f.active('original');f.idle();await f.patrol();
  assert.equal(f.run()?.phase,'uncertain');
  f.advance(900000);await f.patrol();assert.deepEqual(f.counts(),{stops:1,starts:2});
});

test('准备续跑时已有后继输入，发送前拒绝追加指令',async t=>{
  const f=setup(t),pending=f.explicit();
  await f.wait(()=>f.counts().stops===1);await f.interruptAck();
  f.hooks.beforeStart=()=>f.notify('turn/started',{turnId:'other',turn:{id:'other',status:'inProgress'}});
  f.idle();assert.partialDeepStrictEqual(await pending,{state:'stopped'});
  assert.deepEqual(f.counts(),{stops:1,starts:0});
});

test('重试期间发现审批、额度限制或登录拒绝时不自动中断，显式预览说明下一步',async t=>{
  const f=setup(t);
  for(const [code,reason] of [[401,/登录/],[429,/额度/]] as const){
    f.retry({codexErrorInfo:{httpConnectionFailed:{httpStatusCode:code}}});
    const preview=await f.preview();
    assert.equal(preview.action,null);assert.match(preview.message,reason);
    f.advance(300000);await f.patrol();
  }
  assert.deepEqual(f.counts(),{stops:0,starts:0});
});
