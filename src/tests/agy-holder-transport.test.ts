import assert from 'node:assert/strict';
import type {ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import net,{type Socket} from 'node:net';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyAdapterCustody} from '../hosts/agy/adapter-custody.js';
import type {Runtime} from '../hosts/agy/adapter-runtime.js';
import type {AgyCustodyPort,AgyCustodySnapshot,AgyRoute} from '../hosts/agy/contracts.js';
import {serveAgyHolder} from '../hosts/agy/holder-transport.js';
import {terminalResults} from '../hosts/agy/holder-archive.js';
import {connectAgyHolder,type AgyHolderWire,type AgyWire,type AgyWireEvent} from '../hosts/agy/holder-wire.js';
import {scopeKey} from '../hosts/agy/runtime-record.js';
import {AGY_MAX_FRAME,AgyRpcError,AgyStdio,type AgyInbound} from '../hosts/agy/stdio.js';
import {DeliveryError} from '../shared/errors.js';
import type {Endpoint,Peer} from '../types.js';
import {temporary} from './support/temporary.js';

function signal<T=void>(){
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(ok=>{resolve=ok;});
  return{promise,resolve};
}
const sessionId='test-session';
const frame=(value:object)=>JSON.stringify({jsonrpc:'2.0',...value})+'\n';
const update=(sessionUpdate:string,fields:object={})=>({method:'session/update',params:{sessionId,update:{sessionUpdate,...fields}}});

async function fixture(t:TestContext,idleMs=10000,uninstallCheckMs?:number){
  const home=temporary(t),generation=randomUUID(),broker={pid:1,startedAt:'broker',generation:randomUUID()};
  mkdirSync(path.join(home,'run'),{mode:0o700});
  const descriptor={home,generation,token:randomUUID(),buildId:'current',scope:{roomId:'R',memberId:'M',membershipId:'A'},
    holder:{pid:2,startedAt:'holder'},native:{pid:3,startedAt:'native'}};
  const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
  const child=Object.assign(new EventEmitter(),{pid:3,stdin,stdout,stderr}) as unknown as ChildProcess;
  const stopped=signal(),closed=signal();
  const wire=new AgyStdio(child,async()=>{stopped.resolve();},'bypass',true);
  const writes:Record<string,unknown>[]=[];
  stdin.on('data',chunk=>writes.push(JSON.parse(chunk.toString())));
  const server=await serveAgyHolder({...descriptor,wire,idleMs,uninstallCheckMs,authorize:owner=>owner.generation===broker.generation,
    onClosed:closed.resolve});
  t.after(()=>server.close());
  const connect=(settings:Partial<Parameters<typeof connectAgyHolder>[0]>={})=>connectAgyHolder({...descriptor,broker,...settings});
  const send=(...values:object[])=>{stdout.write(values.map(frame).join(''));};
  const open=async(wire:AgyWire)=>{
    const call=wire.request('session/new',{});
    await call.written;
    send({id:writes.at(-1)!.id,result:{sessionId,models:{currentModelId:'gemini-test'}}});
    await call.response;
  };
  return{broker,descriptor,wire,connect,send,open,writes,stopped,closed,stdout};
}

test('持有端连接超时不等待底层关闭，下一次握手在旧连接释放后完成',async t=>{
  const f=await fixture(t),stalled=new net.Socket();
  t.mock.method(stalled,'destroy',()=>stalled);
  t.mock.method(net,'createConnection').mock.mockImplementationOnce(()=>stalled);
  await assert.rejects(f.connect({timeout:20}),{code:'agy_holder_detached'});
  const waiting=f.connect();
  stalled.emit('close');
  const wire=await waiting;
  assert.equal(wire.closed,false);
  activate(wire);
  await wire.close();
});

function activate(wire:AgyHolderWire){
  const events:AgyWireEvent[]=[],detached=signal<Error>();
  wire.activate({onEvent:event=>{events.push(event);return wire.confirm(event.seq);},onDetached:detached.resolve});
  return{events,detached};
}

for(const blocked of ['队首等待确认','管道等待排空','持有端尚未分配编号'] as const)
test(blocked+'时撤权，旧模型设置不写入且普通命令可复用原编号',async t=>{
  const f=await fixture(t),wire=await f.connect(),head=signal<number>();
  wire.activate({onEvent:event=>event.kind==='inbound'?head.resolve(event.seq):wire.confirm(event.seq),onDetached:()=>{}});
  await f.open(wire);
  assert.equal((await wire.query(2)).state,'not_received');
  let release:()=>Promise<unknown>;
  if(blocked==='管道等待排空'){

    const {socket}=wire as unknown as {socket:Socket};
    socket.cork();
    const probe=wire.verifyIdle('x'.repeat(socket.writableHighWaterMark));
    assert.ok(socket.writableNeedDrain);
    release=()=>{socket.uncork();return probe;};
  }else{
    f.send(update('usage_update'));

    if(blocked==='队首等待确认')await head.promise;
    release=async()=>wire.confirm(await head.promise);
  }
  let revoked=false;
  const checks:boolean[]=[];
  const call=wire.request('session/set_model',{sessionId,modelId:'old'},undefined,undefined,undefined,()=>{
    checks.push(revoked);
    if(revoked)throw new DeliveryError('session_changed','原成员资格已撤销。');
  });
  const drained=wire.accepted();
  if(blocked==='持有端尚未分配编号'){
    await head.promise;
    assert.equal((await wire.query(2)).state,'unverified');
  }
  revoked=true;
  await release();
  const failure={code:'session_changed',uncertain:false};
  await Promise.all([assert.rejects(call.written,failure),assert.rejects(call.response,failure),drained]);
  assert.deepEqual(checks,blocked==='持有端尚未分配编号'?[false,true]:[true]);
  assert.equal(wire.nextId,2);
  assert.equal((await wire.query(2)).state,'not_received');
  const ordinary=wire.request('session/prompt',{sessionId,prompt:[]});
  await ordinary.written;
  assert.deepEqual(f.writes.slice(1),[{jsonrpc:'2.0',id:2,method:'session/prompt',params:{sessionId,prompt:[]}}]);
  f.send({id:2,result:{stopReason:'end_turn'}});
  await ordinary.response;
  await wire.close();
});

async function profileFixture(t:TestContext,save:AgyCustodyPort['save'],prior?:{
  f:Awaited<ReturnType<typeof fixture>>;snapshot:AgyCustodySnapshot;access?:'evidence';
}){
  const f=prior?.f??await fixture(t),wire=await f.connect({access:prior?.access}),ready=signal(),snapshot=prior?.snapshot;
  const {home,scope,generation}=f.descriptor;
  const peer:Peer={id:scope.memberId,sessionId,host:'agy',cwd:home,name:'Gemini',kind:'root',parentId:null,
    owner:'nxbridge',state:'ready',permission:'bypass',updatedAt:1};
  const endpoint:Endpoint={peerId:peer.id,active:true,mode:'agy-acp',address:'agy:'+generation,
    epoch:generation,runtimeId:generation,pid:null,procStart:null,seenAt:1};
  const invalidated:AgyRoute[]=[],published:AgyRoute[]=[];
  const adapter=new AgyAdapter(home,{profileObserved:route=>{published.push(route);ready.resolve();},providerInvalidated:route=>invalidated.push(route)},
    async()=>assert.fail('不启动真实宿主'));
  const runtime:Runtime={
    record:{version:1,scope,generation,cwd:home,executable:process.execPath,sessionId,ownerMode:'acp',phase:'ready'},
    wire,transcriptRoot:{rawRoot:home,realRoot:home},contextPreferences:{settingsFile:home,override:undefined},
    state:'ready',native:new Map(),options:snapshot?[...snapshot.options]:[],profileStale:!!snapshot,
    profileOptionsKnown:snapshot?.profileOptionsKnown,modelUnverified:snapshot?.modelUnverified,
    enabled:wire.snapshot.access==='control',closing:false,configuring:false,cancelling:false,
    promptSent:false,opening:false,activeRoute:true,replaying:false,idleProof:true,backgroundTools:new Map(),completedTools:new Set(),
  };
  const owner=adapter as unknown as {
    runtimes:Map<string,Runtime>;bindWire(runtime:Runtime):void;
    custody(runtime:Runtime,wire:AgyHolderWire,port:AgyCustodyPort,snapshot?:AgyCustodySnapshot):AgyAdapterCustody;
  };
  owner.runtimes.set(scopeKey(scope),runtime);owner.bindWire(runtime);
  runtime.custody=owner.custody(runtime,wire,{current:()=>true,detached:()=>{},retired:()=>{},save},snapshot);
  runtime.custody.activate();
  t.after(()=>adapter.close());
  if(!snapshot)await f.open(wire);
  return {f,wire,adapter,peer,endpoint,ready,invalidated,published};
}

for(const [change,code,choice] of [['成员资格撤销','session_changed','b'],['同名选项换值','agy_profile_busy','c']] as const)
test('持有端要求先确认新事件时'+change+'，适配器不能重发旧设置或误报写入不明',async t=>{
  let injected=false,revoked=false;
  const {f,adapter,peer,endpoint,ready,invalidated}=await profileFixture(t,()=>{if(injected&&code==='session_changed')revoked=true;});
  const catalog=(value:string,currentValue='a')=>({configOptions:[{type:'select',category:'model',id:'model',currentValue,
    options:[{value:'a',name:'Model A'},{value,name:'Model B'}]}]});
  f.send(update('config_option_update',catalog('b')));
  await ready.promise;
  f.wire.child.stdin!.on('data',(chunk:Buffer)=>{
    const {id,params}=JSON.parse(chunk.toString());
    f.send({id,result:catalog(params.value,params.value)});
  });

  const attempts:string[]=[];
  const set=(guard:()=>void)=>adapter.setProfile(peer,endpoint,{model:'Model B'},guard,{
    beforeSubmit:()=>{attempts.push('申请');},unsubmitted:()=>{attempts.push('未占号');},
  });
  await assert.rejects(set(()=>{
    if(revoked)throw new DeliveryError('session_changed','原成员资格已撤销。');
    if(injected)return;
    injected=true;
    f.send(code==='session_changed'?update('usage_update'):update('config_option_update',catalog(choice)));
  }),{code,uncertain:false});
  assert.deepEqual(attempts,['申请','未占号']);
  assert.deepEqual(f.writes.map(row=>row.method),['session/new']);
  assert.equal(adapter.readProfile(peer,endpoint)?.model,'a');
  assert.equal(invalidated.length,0);
  assert.equal((await set(()=>{})).model,choice);
  assert.equal(invalidated.length,1);
  assert.deepEqual(attempts,['申请','未占号','申请']);
  assert.deepEqual(f.writes.slice(1),[{jsonrpc:'2.0',id:2,method:'session/set_config_option',params:{sessionId,configId:'model',value:choice}}]);
});

test('持有端已受理的设置在回执前失联，接班者只接回原结果',async t=>{
  const f=await fixture(t),first=await f.connect();
  activate(first);await f.open(first);
  let revoked=false;
  const call=first.request('session/set_config_option',{sessionId,configId:'model',value:'b'},undefined,undefined,undefined,()=>{
    if(revoked)throw new DeliveryError('session_changed','原成员资格已撤销。');
  });
  await call.written;
  revoked=true;
  first.detach();
  await assert.rejects(call.response,{code:'agy_holder_detached',uncertain:true});
  const next=await f.connect();
  assert.equal(next.nextId,3);
  assert.equal((await next.query(2)).state,'submitted');
  const resumed=next.resume(2);
  activate(next);
  const result={configOptions:[]};
  f.send({id:2,result});
  assert.deepEqual(await resumed.response,result);
  assert.deepEqual(f.writes.map(row=>row.method),['session/new','session/set_config_option']);
  await next.close();
});

test('模型已经生效，强度申请未占号时撤权，保留模型写入凭据且不重发强度',async t=>{
  let injected=false,revoked=false;
  const {f,wire,adapter,peer,endpoint,ready}=await profileFixture(t,()=>{if(injected)revoked=true;});
  const catalog=(model:string,effort:string)=>({configOptions:[
    {type:'select',category:'model',id:'model',currentValue:model,options:[{value:'a',name:'Model A'},{value:'b',name:'Model B'}]},
    {type:'select',category:'thought_level',id:'effort',currentValue:effort,options:[{value:'low',name:'Low'},{value:'high',name:'High'}]},
  ]});
  f.send(update('config_option_update',catalog('a','low')));
  await ready.promise;
  f.wire.child.stdin!.on('data',(chunk:Buffer)=>{
    const {id,params}=JSON.parse(chunk.toString());
    f.send({id,result:params.configId==='model'?catalog(params.value,'low'):catalog('b',params.value)});
  });
  const attempts:string[]=[];
  await assert.rejects(adapter.setProfile(peer,endpoint,{model:'Model B',effort:'High'},()=>{
    if(revoked)throw new DeliveryError('session_changed','原成员资格已撤销。');
  },{
    beforeSubmit:()=>{
      attempts.push('申请');

      if(attempts.length===2){injected=true;f.send(update('usage_update'));}
    },
    unsubmitted:()=>{attempts.push('未占号');},
  }),{code:'session_changed',uncertain:true});
  assert.deepEqual(attempts,['申请','申请']);
  assert.equal(wire.nextId,3);
  assert.equal((await wire.query(3)).state,'not_received');
  assert.deepEqual(f.writes.slice(1),[{jsonrpc:'2.0',id:2,method:'session/set_config_option',params:{sessionId,configId:'model',value:'b'}}]);
  assert.deepEqual(adapter.readProfile(peer,endpoint),{model:'b',effort:'low'});
});

const modelCatalog=(currentValue:string)=>({configOptions:[{type:'select',category:'model',id:'model',currentValue,
  options:[{value:'a',name:'Model A'},{value:'b',name:'Model B'}]}]});

test('空模型回执确认前保留不确定性，只读接管期间仍可撤销旧证明',async t=>{
  let snapshot!:AgyCustodySnapshot;
  const first=await profileFixture(t,value=>{snapshot=value;}),{f,peer,endpoint}=first;
  f.send(update('config_option_update',modelCatalog('a')));
  await first.ready.promise;
  f.wire.child.stdin!.once('data',(chunk:Buffer)=>f.send({id:JSON.parse(chunk.toString()).id,result:{}}));
  await assert.rejects(first.adapter.setProfile(peer,endpoint,{model:'b'},()=>{}),{code:'agy_profile_unverified'});
  assert.equal((await first.wire.query(2)).state,'released');
  assert.equal(first.invalidated.length,1);
  assert.equal(snapshot.modelUnverified,true);
  first.wire.detach();
  const done=signal(),last=snapshot.ack+4;
  const next=await profileFixture(t,value=>{if(value.ack===last)done.resolve();},{f,snapshot,access:'evidence'});
  assert.equal(next.adapter.modelProfile(peer).model,'a');
  assert.equal(next.adapter.modelProfile(peer,'provider').model,undefined);
  f.send(...['a','b','b','a'].map(model=>update('config_option_update',modelCatalog(model))));
  await done.promise;
  const route={...f.descriptor.scope,generation:f.descriptor.generation,sessionId};
  assert.deepEqual(next.invalidated,[route,route]);
  assert.deepEqual(next.published,[]);
  assert.equal(next.adapter.modelProfile(peer,'provider').model,'a');
  assert.equal(next.adapter.readProfile(peer,endpoint),undefined);
});

for(const allocated of [false,true])
test('原生退出发生在模型设置占号'+(allocated?'后':'前')+'，只有明确未受理时撤销一次提交凭据',async t=>{
  const {f,adapter,peer,endpoint,ready}=await profileFixture(t,()=>{});
  f.send(update('config_option_update',modelCatalog('a')));
  await ready.promise;
  const attempts:string[]=[];

  if(allocated)f.wire.child.stdin!.once('data',()=>f.wire.disconnect());
  await assert.rejects(adapter.setProfile(peer,endpoint,{model:'Model B'},()=>{},{
    beforeSubmit:()=>{attempts.push('申请');if(!allocated)f.wire.disconnect();},
    unsubmitted:()=>{attempts.push('未占号');},
  }),allocated?{code:'agy_disconnected',uncertain:true}:{code:'agy_profile_busy',uncertain:false});
  await f.closed.promise;
  assert.deepEqual(attempts,allocated?['申请']:['申请','未占号']);
  assert.deepEqual(f.writes.slice(1).map(row=>row.method),allocated?['session/set_config_option']:[]);
});

for(const replay of [false,true])for(const echoed of [false,true])
test('接管时旧设置'+(replay?'仍在重放前缀':'仍在执行')+'，终态'+(echoed?'带':'不带')+'目录，终态前的通知不能确认设置',async t=>{
  let snapshot!:AgyCustodySnapshot;
  const first=await profileFixture(t,value=>{snapshot=value;}),{f}=first;
  f.send(update('config_option_update',modelCatalog('a')));
  await first.ready.promise;
  const params={sessionId,configId:'model',value:'b'};
  const old=first.wire.request('session/set_config_option',params);
  await old.written;
  assert.equal((await first.wire.query(2)).state,'submitted');
  first.wire.detach();
  await assert.rejects(old.response,{code:'agy_holder_detached',uncertain:true});

  const interim=update('config_option_update',modelCatalog('a')),terminal={id:2,result:echoed?modelCatalog('b'):{}};
  if(replay)f.send(interim,terminal);
  const seen=signal(),finished=signal<AgyCustodySnapshot>(),fresh=signal();
  const {adapter,wire,peer,endpoint,invalidated}=await profileFixture(t,value=>{
    const {ack}=value;
    if(ack===snapshot.ack+1)seen.resolve();
    if(ack===snapshot.ack+2)finished.resolve(value);
    if(ack===snapshot.ack+3)fresh.resolve();
  },{f,snapshot});
  assert.equal(wire.snapshot.inFlight.some(item=>item.kind==='request'&&item.id===2),!replay);

  f.wire.child.stdin!.on('data',(chunk:Buffer)=>{
    const {id,params}=JSON.parse(chunk.toString());
    f.send({id,result:modelCatalog(params.value)});
  });
  const blocked=async()=>{
    assert.equal(adapter.readProfile(peer,endpoint),undefined);
    await assert.rejects(adapter.setProfile(peer,endpoint,{model:'Model B'},()=>{}),{code:'agy_profile_busy'});
  };
  if(!replay)f.send(interim);
  await seen.promise;
  await blocked();
  if(!replay)assert.equal(adapter.modelProfile(peer,'provider').model,undefined);
  if(!replay)f.send(terminal);
  const saved=await finished.promise;
  assert.equal((await wire.query(2)).state,'released');
  assert.equal(invalidated.length,1);
  if(!echoed){
    assert.equal(saved.modelUnverified,true);
    assert.equal(adapter.modelProfile(peer).model,'a');
    assert.equal(adapter.modelProfile(peer,'provider').model,undefined);
    await blocked();
    f.send(update('config_option_update',modelCatalog('b')));
    await fresh.promise;
  }
  assert.equal((await wire.query(3)).state,'not_received');
  assert.equal(adapter.readProfile(peer,endpoint)?.model,'b');
  assert.equal(adapter.modelProfile(peer,'provider').model,'b');
  assert.equal((await adapter.setProfile(peer,endpoint,{model:'Model A'},()=>{})).model,'a');
  assert.deepEqual(f.writes.slice(1),[
    {jsonrpc:'2.0',id:2,method:'session/set_config_option',params},
    {jsonrpc:'2.0',id:3,method:'session/set_config_option',params:{...params,value:'a'}},
  ]);
});

test('仅原成员资格、进程代次和现任协调器可接管，旧连接不再有权确认',async t=>{
  const f=await fixture(t),first=await f.connect();
  assert.equal(first.child.pid,3);
  assert.equal(first.permission,'bypass');
  assert.equal(first.contained,true);
  const arrived=signal<number>(),detached=signal();
  first.activate({onEvent:event=>arrived.resolve(event.seq),onDetached:()=>detached.resolve()});
  const call=first.request('initialize',{});
  const seq=await arrived.promise;
  await assert.rejects(f.connect({token:'wrong'}));
  await assert.rejects(f.connect({native:{...f.descriptor.native,startedAt:'other'}}));
  await assert.rejects(f.connect({scope:{...f.descriptor.scope,membershipId:'B'}}));
  await assert.rejects(f.connect({broker:{...f.broker,generation:'other'}}));
  assert.equal(first.closed,false);
  const next=await f.connect();
  await detached.promise;
  await assert.rejects(call.response,{code:'agy_holder_detached'});
  await assert.rejects(first.confirm(seq));
  assert.equal(next.snapshot.lease,2);
  assert.equal(next.snapshot.ack,0);
  assert.equal(next.snapshot.issued,seq);
  const resumed=next.resume(1),{events}=activate(next);
  f.send({id:1,result:{protocolVersion:1}});
  assert.deepEqual(await resumed.response,{protocolVersion:1});
  assert.deepEqual(events.map(item=>item.seq),[seq,seq+1]);
  assert.equal(f.writes.length,1);
  await next.close();
});

test('转交的关闭请求写后失联，持有端仅凭原会话肯定回执收尾一次',async t=>{
  const f=await fixture(t),wire=await f.connect();
  activate(wire);await f.open(wire);
  const prompt=wire.request('session/prompt',{sessionId,prompt:[]});
  await prompt.written;
  const call=wire.request('session/close',{sessionId},undefined,undefined,true);
  await call.written;
  wire.detach();
  await assert.rejects(call.response,{code:'agy_holder_detached'});
  await assert.rejects(prompt.response,{code:'agy_holder_detached'});
  const next=await f.connect({access:'evidence'});
  assert.equal((await next.query(3)).state,'submitted');
  const events:AgyWireEvent[]=[],ended=signal();
  next.activate({onDetached:()=>{},onEvent:async event=>{
    events.push(event);await next.confirm(event.seq);
    if(event.kind==='exit')ended.resolve();
  }});
  f.send({id:3,result:{}},{id:2,result:{stopReason:'cancelled'}});
  await Promise.all([f.stopped.promise,ended.promise]);
  assert.deepEqual(events.slice(-3).map(event=>event.kind==='result'?event.command.id:event.kind),[3,2,'exit']);
  assert.deepEqual(f.writes.slice(2),[{jsonrpc:'2.0',id:3,method:'session/close',params:{sessionId}}]);
  next.detach();
});

test('普通关闭、其他会话的回执或拒绝都不触发持有端自行断流',async t=>{
  const f=await fixture(t),wire=await f.connect();
  activate(wire);await f.open(wire);
  const ordinary=wire.request('session/close',{sessionId});
  await ordinary.written;f.send({id:2,result:{}});
  await ordinary.response;
  const other=wire.request('session/close',{sessionId},undefined,undefined,true);
  await other.written;f.send({id:3,result:{sessionId:'其他会话'}});
  await other.response;
  const failure=wire.request('session/close',{sessionId},undefined,undefined,true);
  await failure.written;f.send({id:4,error:{code:-32602,message:'拒绝'}});
  await assert.rejects(failure.response,AgyRpcError);
  assert.equal(f.wire.closed,false);
  await wire.close();
});

test('断联审批不拒绝，换租后以原始到达时间和序号答复且只写一次',async t=>{
  const f=await fixture(t,25),first=await f.connect();
  activate(first);await f.open(first);
  const prompt=first.request('session/prompt',{sessionId,prompt:[]});
  await prompt.written;
  first.detach();
  await assert.rejects(prompt.response,{code:'agy_holder_detached'});
  const since=Date.now();
  f.send({id:'r',method:'session/request_permission',params:{sessionId}});
  await delay(60);
  assert.equal(f.wire.closed,false);
  assert.equal(f.writes.length,2);
  const second=await f.connect();
  const request=second.snapshot.requests[0]!;
  assert.ok(request.receivedAt>=since);
  assert.equal(request.nativeId,'r');
  const resumed=second.resume(2),answered=signal<AgyInbound>();
  second.onInbound=message=>{
    void second.respond(message.id!,{outcome:'ok'},message.requestSeq).then(()=>answered.resolve(message));
  };
  activate(second);
  const seen=await answered.promise;
  assert.equal(seen.receivedAt,request.receivedAt);
  assert.equal(seen.requestSeq,request.seq);
  await assert.rejects(second.respond('r',{},request.seq));
  f.send({id:2,result:{stopReason:'end_turn'}});
  assert.deepEqual(await resumed.response,{stopReason:'end_turn'});
  assert.deepEqual(f.writes[2],{jsonrpc:'2.0',id:'r',result:{outcome:'ok'}});
  assert.equal(f.writes.length,3);
  second.detach();
  await f.closed.promise;
});

test('模型活动合并为证据，同一批终态后的新工具阻止退役，分类错误不携带上游原文',async t=>{
  const f=await fixture(t),wire=await f.connect(),{events}=activate(wire);
  await f.open(wire);
  const turn=wire.request('session/prompt',{sessionId,prompt:[]});
  await turn.written;
  f.send(update('agent_message_chunk',{content:{type:'text',text:'secret-text'}}),
    {id:2,result:{stopReason:'end_turn'}},update('tool_call',{toolCallId:'live'}));
  await turn.response;
  assert.equal(await wire.retire(),false);
  const next=await f.connect();
  const at=next.snapshot.tools[0]?.at;
  assert.ok(at&&at<=Date.now());
  assert.deepEqual(next.snapshot.tools,[{id:'live',state:'pending',at}]);
  assert.ok(events.some(row=>row.kind==='result'&&row.command.id===2&&row.command.producedOutput&&row.command.modelResponse));
  assert.doesNotMatch(JSON.stringify(events),/secret-text/);
  const finished=signal();
  next.onInbound=message=>{
    if(JSON.stringify(message).includes('completed'))finished.resolve();
  };
  const current=activate(next);
  f.send(update('tool_call_update',{toolCallId:'live',status:'completed'}));
  await finished.promise;
  const failed=next.request('session/prompt',{sessionId,prompt:[]});
  await failed.written;
  f.send({id:3,error:{code:-32000,data:{error:{status:'NOT_FOUND',message:'models/gemini-test is not found. secret-upstream'}}}});
  await assert.rejects(failed.response,(error:AgyRpcError)=>{
    assert.ok(error instanceof AgyRpcError);
    assert.equal(error.providerErrorFor('gemini-test')?.code,'agy_model_not_found');
    assert.equal(error.providerErrorFor('other')?.code,'agy_provider_error');
    return true;
  });
  assert.doesNotMatch(JSON.stringify(current.events),/secret-upstream/);
  assert.equal(await next.retire(),true);
});

test('持有端不把上一轮的工具终态补丁计为本轮产出，保留单帧调用和实际工具进度',async t=>{
  const f=await fixture(t),wire=await f.connect(),{events}=activate(wire);
  await f.open(wire);
  for(const [updates,produced] of [
    [[update('agent_message_chunk',{content:{type:'text',text:'  \n'}})],true],
    [[update('agent_message_chunk',{content:{type:'resource',resource:{text:'附件'}}})],true],
    [[update('tool_call',{toolCallId:'first',status:'completed'})],true],
    [[update('tool_call_update',{toolCallId:'first',status:'completed'})],false],
    [[update('tool_call_update',{toolCallId:'next',status:'in_progress'}),
      update('tool_call_update',{toolCallId:'next',status:'completed'})],true],
  ] as const){
    const turn=wire.request('session/prompt',{sessionId,prompt:[]});
    await turn.written;
    f.send(...updates,{id:f.writes.at(-1)!.id,result:{stopReason:'end_turn'}});
    await turn.response;
    const event=events.at(-1)!;
    assert.ok(event.kind==='result');
    assert.equal(event.command.activity,true);
    assert.equal(event.command.producedOutput,produced);
    assert.equal(event.command.modelResponse,undefined);
  }
  await wire.close();
});

test('持有端在同一租约和水位核对工具超时，新进度或审批先到时不能中断',async t=>{
  const f=await fixture(t),wire=await f.connect(),{events}=activate(wire);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await f.open(wire);
  const drained=async()=>{
    const end=performance.now()+3000;
    while(!wire.quiet&&performance.now()<end)await delay(1);
    assert.ok(wire.quiet);
  };
  const advance=async()=>{
    const count=events.length;
    f.send(update('tool_call_update',{toolCallId:'long',status:'in_progress'}));
    const end=performance.now()+3000;
    while(events.length===count&&performance.now()<end)await delay(1);
    assert.ok(events.length>count);
    await drained();
  };
  await drained();
  assert.equal(await wire.verifyIdle(sessionId),true);
  assert.equal(await wire.verifyIdle('旧会话'),false);
  await advance();
  assert.equal(await wire.verifyIdle(sessionId),false);
  now+=600000;
  await advance();
  await assert.rejects(wire.rearm(sessionId),{code:'agy_not_received'});
  now+=600000;
  const rearm=wire.rearm(sessionId);
  f.send({id:'approval',method:'session/request_permission',params:{sessionId}});
  await assert.rejects(rearm,{code:'agy_not_received'});
  assert.equal(wire.closed,false);
  assert.deepEqual(f.writes.map(item=>item.method),['session/new']);
  const next=await f.connect();
  activate(next);
  assert.equal(next.snapshot.requests.length,1);
  await assert.rejects(next.rearm(sessionId),{code:'agy_not_received'});
  await next.respond('approval',{outcome:{outcome:'cancelled'}});
  const end=performance.now()+3000;
  while(!next.quiet&&performance.now()<end)await delay(1);
  assert.ok(next.quiet);
  await next.rearm(sessionId);
  await f.closed.promise;
  assert.equal(f.writes.filter(item=>item.method==='session/close').length,0);
});

test('按原生帧字节上限双向传递，超长出站消息在占号前同步拒绝',async t=>{
  const f=await fixture(t),wire=await f.connect({timeout:20000});
  activate(wire);
  const method='initialize',bytes=AGY_MAX_FRAME-Buffer.byteLength(frame({id:1,method,params:''}));
  const payload='x'.repeat(bytes);
  assert.throws(()=>wire.request(method,payload+'!'),{code:'agy_frame_limit'});
  assert.equal(wire.nextId,1);
  const call=wire.request(method,payload);
  await call.written;
  assert.equal((f.writes[0]!.params as string).length,bytes);
  const size=AGY_MAX_FRAME-Buffer.byteLength(frame({id:1,result:''}))+1;
  f.send({id:1,result:'y'.repeat(size)});
  assert.equal((await call.response as string).length,size);
  await wire.close();
});

test('取证只读，已确认但未答复的审批在内存可查，恢复时不重放终态命令',async t=>{
  const f=await fixture(t),first=await f.connect();
  activate(first);await f.open(first);
  const turn=first.request('session/prompt',{sessionId,prompt:[]});
  await turn.written;
  const seen=signal<AgyInbound>();
  first.onInbound=seen.resolve;
  f.send({id:7,method:'session/request_permission',params:{sessionId}});
  const inbound=await seen.promise;
  assert.equal((await first.query(2)).state,'submitted');
  const next=await f.connect({access:'evidence'});
  const retired=signal(),ended=signal();
  next.activate({
    onEvent:event=>next.confirm(event.seq).then(()=>{if(event.kind==='result')ended.resolve();}),
    onDetached:()=>retired.resolve(),
  });
  assert.equal(next.snapshot.ack,inbound.requestSeq);
  assert.deepEqual(await next.inbound(inbound.requestSeq!),inbound);
  await assert.rejects(next.respond(7,{},inbound.requestSeq),{code:'agy_holder_fenced'});
  assert.equal(await next.retire(),false);
  await assert.rejects(next.close(),{code:'agy_holder_fenced'});
  f.send({id:2,result:{stopReason:'cancelled'}});
  await ended.promise;
  const final=await f.connect();
  await retired.promise;
  activate(final);
  assert.equal(await final.inbound(inbound.requestSeq!),undefined);
  assert.equal((await final.query(2)).state,'released');
  await final.close();
});

test('取证租约只能在末条回执确认之后退役空闲容器，不能关闭原生会话',async t=>{
  const f=await fixture(t),first=await f.connect();
  activate(first);await f.open(first);
  const next=await f.connect({access:'evidence'}),seen=signal<number>();
  next.activate({onEvent:event=>seen.resolve(event.seq),onDetached:()=>{}});
  f.send(update('tool_call',{toolCallId:'done',status:'completed'}));
  const seq=await seen.promise;
  assert.equal(await next.retire(),false);
  await assert.rejects(next.close(),{code:'agy_holder_fenced'});

  const [,retired]=await Promise.all([next.confirm(seq),next.retire()]);
  assert.equal(retired,true);
  assert.deepEqual(f.writes.map(item=>item.method),['session/new']);
});

test('只有原生退出触发断流；close 等待已落库的退出事件确认',async t=>{
  const f=await fixture(t),wire=await f.connect(),closing=signal<Promise<void>>(),seen=signal<number>();
  wire.onDisconnect=()=>closing.resolve(wire.close());
  wire.activate({
    onEvent:event=>event.kind==='exit'?seen.resolve(event.seq):wire.confirm(event.seq),
    onDetached:()=>assert.fail('原生断流不能被降级为控制断开'),
  });
  const request=wire.request('initialize',{});
  await request.written;
  f.stdout.end();
  const seq=await seen.promise;
  await assert.rejects(request.response,{code:'agy_disconnected'});
  const result=await wire.query(1);
  assert.ok(result.state==='unknown'&&result.event.kind==='exit');
  await wire.confirm(seq);
  await closing.promise;
  await f.closed.promise;
});

test('关闭先于退出事件到达，旧回执仍占队首时等有序确认再回收',async t=>{
  const f=await fixture(t),wire=await f.connect(),seen=signal<number>(),exit=signal<number>();
  wire.activate({onEvent:event=>(event.kind==='exit'?exit:seen).resolve(event.seq),onDetached:()=>{}});
  const call=wire.request('initialize',{});
  const seq=await seen.promise;
  f.wire.disconnect();
  const closing=wire.close();
  assert.equal(wire.close(),closing);

  assert.equal((await wire.query(1)).state,'unknown');
  await wire.confirm(seq);
  const last=await exit.promise;
  await assert.rejects(call.response,{code:'agy_disconnected'});
  await wire.confirm(last);
  await closing;
  await f.closed.promise;
});

test('主动中断先提交在途终态，退出待确认时换租只撤销旧关闭者',async t=>{
  const f=await fixture(t),first=await f.connect(),result=signal<number>(),exit=signal<number>(),lost=signal();
  first.activate({onEvent:event=>{
    if(event.kind==='result'&&event.command.kind==='prompt')return result.resolve(event.seq);
    if(event.kind==='exit')return exit.resolve(event.seq);
    return first.confirm(event.seq);
  },onDetached:()=>lost.resolve()});
  await f.open(first);
  const turn=first.request('session/prompt',{sessionId,prompt:[]});
  await turn.written;
  f.send({id:2,result:{stopReason:'end_turn'}});
  const seq=await result.promise;
  const closing=assert.rejects(first.close(),{code:'agy_holder_detached'});
  assert.deepEqual(await turn.response,{stopReason:'end_turn'});
  assert.equal((await first.query(2)).state,'terminal');
  await first.confirm(seq);
  const last=await exit.promise;
  await f.stopped.promise;
  const next=await f.connect({access:'evidence'});
  await Promise.all([lost.promise,closing]);
  assert.equal(next.snapshot.ack,seq);
  assert.equal(next.snapshot.issued,last);
  const done=signal();
  next.activate({onEvent:async event=>{await next.confirm(event.seq);done.resolve();},onDetached:()=>{}});
  await done.promise;
  assert.ok(await next.retire());
});

test('首条命令之前关闭未激活的连接，持有端不会永久等待退出确认',async t=>{
  const f=await fixture(t),wire=await f.connect();
  await assert.rejects(wire.close());
  assert.equal(wire.detached,true);
  await f.closed.promise;
});

test('卸载归档后容器关闭失败，连接结束不能清掉重试', {timeout:12000},async t=>{
  const f=await fixture(t,50,30),first=await f.connect();
  activate(first);await f.open(first);
  const wire=f.wire,close=wire.close.bind(wire),failed=signal();
  let closed=false;
  t.mock.method(wire,'close',async()=>{
    if(!closed){closed=true;failed.resolve();throw Error('容器暂时占用');}
    return close();
  });
  writeFileSync(path.join(f.descriptor.home,'setup-state.json'),JSON.stringify({disabled:true}));
  await failed.promise;
  assert.ok(existsSync(path.join(f.descriptor.home,'run','agy-results-'+f.descriptor.generation+'.json')));
  first.detach();
  await f.closed.promise;
});

test('卸载检查前已完成的轮次按原资格、会话和命令号交存未确认的结果',async t=>{
  const f=await fixture(t,25,100),first=await f.connect(),{home,generation,scope}=f.descriptor;
  const {events}=activate(first);
  await f.open(first);
  const turn=first.request('session/prompt',{sessionId,prompt:[{type:'text',text:'private-input'}]});
  await turn.written;
  const ack=events.at(-1)!.seq;
  await first.query(2);
  first.detach();
  await delay(60);
  assert.equal(f.wire.closed,false);
  f.send(update('agent_message_chunk',{content:{type:'text',text:'private-text'}}),
    {id:2,result:{stopReason:'end_turn',extra:'private-result'}});
  writeFileSync(path.join(home,'setup-state.json'),JSON.stringify({disabled:true}));
  await f.closed.promise;
  const file=path.join(home,'run','agy-results-'+generation+'.json');
  assert.doesNotMatch(readFileSync(file,'utf8'),/private-|令牌|token/);
  const snapshot={generation,scope,sessionId,ack,options:[],requests:[]};
  assert.throws(()=>terminalResults(home,{...snapshot,sessionId:'other'}));
  assert.throws(()=>terminalResults(home,{...snapshot,scope:{...scope,membershipId:'other'}}));
  const saved=terminalResults(home,snapshot)!;
  assert.deepEqual(saved.prompt(2),{state:'observed',stopReason:'end_turn',producedOutput:true,modelResponse:true});
  assert.equal(saved.prompt(3).state,'not_submitted');
  assert.equal(saved.prompt(4).state,'unknown');
  const old=JSON.parse(readFileSync(file,'utf8'));
  delete old.prompts[0].modelResponse;
  writeFileSync(file,JSON.stringify(old));
  assert.deepEqual(terminalResults(home,snapshot)!.prompt(2),{state:'observed',stopReason:'end_turn',producedOutput:true});
  saved.remove();
  assert.equal(existsSync(file),false);
});

test('卸载核验与空闲期独立，缺文件、损坏或普通断联不打断原生审批',async t=>{
  const f=await fixture(t,10000,20),first=await f.connect();
  const {events}=activate(first);await f.open(first);
  const call=first.request('session/prompt',{sessionId,prompt:[]});
  await call.written;
  f.send({id:'wait',method:'session/request_permission',params:{sessionId}});
  const {home,scope,generation}=f.descriptor,file=path.join(home,'setup-state.json');
  assert.equal((await first.query(2)).state,'submitted');
  for(const value of ['{','{"disabled":"false"}','{"disabled":false}']){
    writeFileSync(file,value);await delay(45);assert.equal(f.wire.closed,false);
  }
  const ended=assert.rejects(call.response);
  writeFileSync(file,'{"disabled":true}');
  await Promise.all([ended,f.stopped.promise,f.closed.promise]);
  const results=terminalResults(home,{generation,scope,sessionId,ack:events.at(-1)!.seq,options:[],requests:[]})!;
  assert.equal(results.prompt(2).state,'unknown');
  results.remove();
});

test('只有原资格结束才能回收响应缺少原因的旧代，消息保持未知',async t=>{
  const f=await fixture(t),first=await f.connect();
  activate(first);await f.open(first);
  const call=first.request('session/prompt',{sessionId,prompt:[]});
  await call.written;
  f.send({id:2,result:{}});
  await call.response;
  await first.query(2);
  assert.equal(await first.retire(sessionId),false);
  first.detach();
  const next=await f.connect({access:'evidence'});activate(next);
  assert.equal(await next.retire(),false);
  assert.equal(await next.retire('另一会话'),false);
  assert.equal(await next.retire(sessionId),true);
  await f.closed.promise;
});

test('原生请求阻止新提示时不换租，不跳号，答复后原连接可继续',async t=>{
  const f=await fixture(t),first=await f.connect();
  activate(first);await f.open(first);
  const inbound=signal<AgyInbound>();
  first.onInbound=inbound.resolve;
  f.send({id:'r',method:'session/request_permission',params:{sessionId}});
  const request=await inbound.promise;
  const turn=first.request('session/prompt',{sessionId,prompt:[]});
  await assert.rejects(turn.response,{code:'agy_not_received'});
  assert.equal(first.nextId,2);
  await first.respond('r',{},request.requestSeq);
  assert.equal(first.nextId,3);
  assert.ok(await first.retire());
});

test('原生带着未完成工具断流，取证方确认末帧后仍能退役',async t=>{
  const f=await fixture(t),first=await f.connect();
  activate(first);await f.open(first);
  const turn=first.request('session/prompt',{sessionId,prompt:[]});
  await turn.written;
  first.detach();
  f.send(update('tool_call',{toolCallId:'pending'}));
  f.wire.disconnect();
  const next=await f.connect({access:'evidence'}),done=signal();
  assert.equal(next.snapshot.idleProof,false);
  assert.equal(next.snapshot.tools.length,1);
  next.activate({onEvent:async event=>{
    await next.confirm(event.seq);
    if(event.kind==='exit')done.resolve();
  },onDetached:()=>{}});
  await done.promise;
  assert.equal(await next.retire(),true);
  await f.closed.promise;
});

test('离房租约只允许撤回本次请求，后续请求逐条撤回，提示保持运行',async t=>{
  const f=await fixture(t),first=await f.connect();
  activate(first);await f.open(first);
  await first.request('session/prompt',{sessionId,prompt:[]}).written;
  first.detach();
  f.send({id:'ask',method:'session/request_permission',params:{sessionId}});
  const next=await f.connect({access:'departed'}),prompt=next.resume(2);
  const seen=signal<AgyInbound>(),again=signal<AgyInbound>();
  next.onInbound=message=>(message.method==='elicitation/create'?again:seen).resolve(message);
  activate(next);
  const seq=(await seen.promise).requestSeq!;
  await assert.rejects(next.respond('ask',{outcome:'allow'},seq),{code:'agy_holder_fenced'});
  assert.throws(()=>next.request('session/close',{sessionId}),{code:'agy_holder_fenced'});
  await next.withdraw(seq);
  await assert.rejects(f.connect());
  f.send({id:'ask',method:'elicitation/create',params:{sessionId}});
  const second=(await again.promise).requestSeq!;
  assert.ok(second>seq);
  await next.withdraw(second);
  assert.deepEqual(f.writes.slice(2),[
    {jsonrpc:'2.0',id:'ask',result:{outcome:{outcome:'cancelled'}}},
    {jsonrpc:'2.0',id:'ask',result:{action:'cancel'}},
  ]);
  assert.equal(await next.retire(),false);
  f.send({id:2,result:{stopReason:'end_turn'}});
  await prompt.response;
  assert.equal(await next.retire(),true);
});

test('失联时已被同一提示终态关闭的表单只补确认，不再展示',async t=>{
  const f=await fixture(t),first=await f.connect();
  activate(first);await f.open(first);
  await first.request('session/prompt',{sessionId,prompt:[]}).written;
  first.detach();
  f.send({id:'old',method:'elicitation/create',params:{sessionId}},{id:2,result:{stopReason:'end_turn'}});
  const next=await f.connect(),call=next.resume(2),published:AgyInbound[]=[];
  next.onInbound=message=>published.push(message);
  const {events}=activate(next);
  await call.response;
  assert.ok(events.some(event=>event.kind==='inbound'));
  assert.deepEqual(published,[]);
  assert.equal(await next.retire(),true);
});

test('积压仅暂停本代 stdout；消费完整前缀后继续读取',async t=>{
  const f=await fixture(t),wire=await f.connect(),gate=signal<number>(),drained=signal();
  const events:number[]=[];
  wire.activate({
    onEvent:event=>{
      events.push(event.seq);
      if(event.seq===1){gate.resolve(event.seq);return;}
      return wire.confirm(event.seq).then(()=>{if(event.seq===70)drained.resolve();});
    },
    onDetached:()=>{},
  });
  f.send(...Array.from({length:70},(_,id)=>({id,method:'test',params:{sessionId}})));
  await gate.promise;
  assert.ok(f.stdout.isPaused());
  await assert.rejects(wire.confirm(2),{code:'agy_holder_fenced'});
  await wire.confirm(1);
  await drained.promise;
  assert.equal(f.stdout.isPaused(),false);
  assert.deepEqual(events,Array.from({length:70},(_,index)=>index+1));
  await wire.close();
});
