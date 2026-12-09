import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyNativeRequest, AgyOpenInput, AgyPromptInput, AgyPromptReceipt, AgyRoute, AgyRuntimeEvents} from '../hosts/agy/contracts.js';
import {AgyStdio,openAgyStdio} from '../hosts/agy/stdio.js';
import {encodePeerMessage} from '../hosts/claude/claude-inbox.js';
import {inboundAdmission} from '../hosts/claude/claude-inbound.js';
import type {Endpoint, Message, Peer, PermissionClass} from '../types.js';
import {processIdentity} from '../process/process.js';
import {Store} from '../storage/store.js';
import {deliveryHealthKey,roomNoticeScope,type RuntimeNotice} from '../broker/health/contracts.js';
import {DeliveryHealth,STALE_DELIVERY_AGE_MS} from '../broker/health/delivery.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {SILENCE_MS} from '../broker/health/turn-health.js';
import {AgyRoomRuntime,type AgyRoomPorts} from '../broker/rooms/agy-runtime.js';
import {randomUUID} from 'node:crypto';
import {agyTaskContext} from '../broker/rooms/agy-context.js';
import {formationActivation,reserveFormationActivation} from '../broker/rooms/formation-activation.js';
import {PartnerProfiles} from '../broker/profiles/partner-profile.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {RoomDelivery,RoomMessage} from '../shared/room-model.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {DeliveryError} from '../shared/errors.js';
import {registration} from './support/registration.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {fixture as brokerFixture} from './support/broker-fixture.js';
import {temporaryDirectory} from './support/temporary.js';

const fakeAgent = String.raw`
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
const [log, mode] = process.argv.slice(1);
const id = 'saved-agy-session';
const configOptions = [
  {type:'select', id:'model', category:'model', currentValue:'gemini-a', options:[{value:'gemini-a',name:'Gemini A'},{value:'gemini-b',name:'Gemini B'}]},
  {type:'select', id:'thought_level', category:'thought_level', currentValue:'low', options:[{value:'low',name:'Low'},{value:'high',name:'High'}]},
];
if(['recommended-profile','recommended-dynamic-effort'].includes(mode))configOptions[0].options.push({value:'gemini-4-neon',name:'Gemini 4 Neon'});
if(mode==='recommended-options-unavailable')configOptions.splice(1,1);
if(mode==='cancel-second') {
  configOptions[0].currentValue='gemini-2.5-pro';
  configOptions[0].options=[{value:'gemini-2.5-pro',name:'Gemini'},{value:'gpt-6.2-sol',name:'GPT'}];
}
let promptCount=0;
let promptId;
let closeId;
let bridge;
const send = data => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...data})+'\n');
const finish = stopReason => send({id:promptId,result:{stopReason}});
const inbound = (requestId,method,params) => send({id:requestId,method,params:{sessionId:id,...params}});
const nativePermission=(requestId,sessionId=id)=>inbound(requestId,'session/request_permission',{
  sessionId,toolCall:{toolCallId:'startup-option',title:'打开时确认'},options:[{optionId:'once',name:'仅本次允许',kind:'allow_once'}],
});
const nativeForm=requestId=>({id:requestId,method:'elicitation/create',params:{
  sessionId:id,mode:'form',message:'打开时填写',requestedSchema:{type:'object',properties:{value:{type:'string'}},required:['value']},
}});
const update=(sessionUpdate,fields)=>({method:'session/update',params:{sessionId:id,update:{sessionUpdate,...fields}}});
const batch=(...frames)=>process.stdout.write(frames.map(data=>JSON.stringify({jsonrpc:'2.0',...data})+'\n').join(''));
const compactMenu=()=>update('available_commands_update',{availableCommands:mode==='compact-unadvertised'?[]:
  mode==='compact-duplicate'?[{name:'compact'},{name:'compact',description:'Workspace routine'}]:[{name:'compact',description:''}]});
createInterface({input:process.stdin}).on('close',()=>bridge?.stdin.end()).on('line', line => {
  const request = JSON.parse(line);
  appendFileSync(log, JSON.stringify(request)+'\n');
  const reply = result => send({id:request.id,result});
  switch(request.method) {
    case 'initialize':
      reply({protocolVersion:mode==='v2'?2:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:mode!=='text'},
        sessionCapabilities:{...(['load-lost','load-only','load-activity','opening-load'].includes(mode)?{}:{resume:{}}),
          ...(mode==='invalid-stop-no-close'?{}:{close:{}})}}});
      break;
    case 'session/new':
      if(mode==='opening-failure'){
        nativePermission('opening-permission');
        send({id:request.id,error:{code:-32000,data:{status:'UNAUTHENTICATED'}}});
        break;
      }
      if(mode==='opening-new'){
        nativePermission('opening-wrong','unrelated-session');
        inbound('opening-unsupported','not/supported',{});
        nativePermission('opening-permission');
        batch({id:request.id,result:{sessionId:id,configOptions}},nativeForm('opening-form'));
        break;
      }
      if (mode==='create-lost') process.exit(1);
      if (mode==='quota-open') {send({id:request.id,error:{code:-32000,data:{status:'RESOURCE_EXHAUSTED'}}});break;}
      if (mode==='auth-open') {send({id:request.id,error:{code:-32000,data:{status:'UNAUTHENTICATED'}}});break;}
      if (request.params.mcpServers?.length) {
        bridge=spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore'],windowsHide:true});
        appendFileSync(log,JSON.stringify({mockBridgePid:bridge.pid})+'\n');
      }
      if(mode.startsWith('compact-'))send(compactMenu());
      reply({sessionId:id,configOptions});
      break;
    case 'session/resume':
    case 'session/load':
      if (request.params.sessionId!==id) process.exit(2);
      if (mode==='load-lost') process.exit(1);
      if(mode==='opening-load'||mode==='opening-resume'){
        nativePermission('opening-permission');
        batch({id:request.id,result:{sessionId:id,configOptions}},nativeForm('opening-form'));
        break;
      }
      if(mode==='load-activity'){
        batch(update('tool_call',{toolCallId:'historical',status:'in_progress'}),
          {id:request.id,result:{sessionId:id,configOptions}},update('tool_call',{toolCallId:'live',status:'in_progress'}));
        break;
      }
      if(mode.startsWith('compact-'))send(compactMenu());
      reply({sessionId:id,configOptions});
      break;
    case 'session/prompt':
      promptId=request.id;
      promptCount++;
      if(mode==='passive-progress')break;
      if(mode.startsWith('compact-')){
        if(request.params.prompt[0]?.text==='/compact'){
          if(mode==='compact-permission'){nativePermission('compact-permission');break;}
          if(mode==='compact-unknown'){finish('future');break;}
          batch(update('usage_update',{used:720000,size:1000000}),{id:promptId,result:{stopReason:'end_turn'}});
          break;
        }
        const usage=update('usage_update',{used:promptCount===1?500000:15000,size:mode==='compact-model-small'?400000:1000000});
        if(mode==='compact-stale')batch({id:promptId,result:{stopReason:'end_turn'}},usage);
        else{
          send(usage);
          if(mode==='compact-tool-active')send(update('tool_call',{toolCallId:'unfinished',status:'in_progress'}));
          if(mode==='compact-withdrawn')send(update('available_commands_update',{availableCommands:[]}));
          finish('end_turn');
        }
        break;
      }
      if (mode==='prompt-lost') process.exit(1);
      if (mode==='quota-prompt'||['quota-first','quota-then-invalid'].includes(mode)&&promptCount===1||mode==='quota-with-tool') {
        if(mode==='quota-with-tool')send(update('tool_call',{toolCallId:'still-running',status:'in_progress'}));
        send({id:request.id,error:{code:-32000,data:{status:'RESOURCE_EXHAUSTED'}}});break;
      }
      if(mode==='quota-then-invalid'){finish('future');break;}
      if(mode==='auth-prompt'){send({id:request.id,error:{code:-32000,data:{status:'UNAUTHENTICATED'}}});break;}
      if(mode==='session-absent'){send({id:request.id,error:{code:-32002,data:{sessionId:id}}});break;}
      if(mode==='bare-server-error'){send({id:request.id,error:{code:-32000,message:'UNAUTHENTICATED / RESOURCE_EXHAUSTED'}});break;}
      if (mode==='image-rejected') {send({id:request.id,error:{code:-32000,data:{error:{code:415,message:'private: image format unsupported'}}}});break;}
      if(mode==='missing-method'){send({id:request.id,error:{code:-32601}});break;}
      if(mode==='invalid-params'||mode==='invalid-first'&&promptCount===1||mode==='invalid-with-update'){
        if(mode==='invalid-with-update')send(update('agent_message_chunk',{content:{type:'text',text:'observed activity'}}));
        send({id:request.id,error:{code:-32602,data:{status:400,message:'invalid image parameter'}}});break;
      }
      if (mode==='refusal') {finish('refusal');break;}
      if (mode==='cancelled'||mode==='cancel-second'&&promptCount===2) {finish('cancelled');break;}
      if (mode.startsWith('invalid-stop')&&(mode!=='invalid-stop-after-first'||promptCount>1)) {
        if(mode==='invalid-stop-active')send(update('tool_call',{toolCallId:'still-running',status:'in_progress'}));
        if(mode==='invalid-stop-private')inbound('permission','session/request_permission',{
          toolCall:{toolCallId:'private-option',title:'测试确认'},options:[{optionId:'once',name:'仅本次允许',kind:'allow_once'}],
        });
        finish('future');break;
      }
      if (mode==='native') inbound('permission','session/request_permission',{
        toolCall:{toolCallId:'tool',title:'测试命令'},
        options:[{optionId:'once',name:'仅本次允许',kind:'allow_once'},{optionId:'deny',name:'拒绝',kind:'reject_once'}],
      });
      else if (mode==='background'||mode==='background-exits'&&promptCount===1) {
        batch({id:promptId,result:{stopReason:'end_turn'}},update('tool_call',{toolCallId:'background'}),
          update('tool_call_update',{toolCallId:'unrelated',status:'completed'}),
          update('tool_call_update',{toolCallId:'background',status:null,title:'display patch'}));
      } else if (mode==='trailing-updates') {
        batch({id:promptId,result:{stopReason:'end_turn'}},update('agent_thought_chunk',{content:{type:'text',text:'late display'}}),
          update('tool_call',{toolCallId:'terminal',status:'completed'}),
          update('tool_call_update',{toolCallId:'terminal',status:'failed'}));
      } else finish('end_turn');
      break;
    case 'session/cancel':
      if(mode!=='native') finish('cancelled');
      break;
    case '_fixture/progress': {
      const chunk={content:{type:'text',text:'private-chunk'}};
      switch(request.params.phase){
        case 'ignored':
          send({method:'session/update',params:{sessionId:'other-session',update:{sessionUpdate:'agent_message_chunk',...chunk}}});
          send(update('usage_update',{used:100,size:200}));
          break;
        case 'thinking': send(update('agent_thought_chunk',chunk));break;
        case 'tool':
          send(update('tool_call',{toolCallId:'private-tool-id',title:'private-title',status:'in_progress',
            rawInput:{command:'private-args'},locations:[{path:'private-file'}]}));
          break;
        case 'tool_pending':
          send(update('tool_call',{toolCallId:'private-tool-id',status:'pending'}));break;
        case 'tool_running':
          send(update('tool_call_update',{toolCallId:'private-tool-id',status:'in_progress'}));break;
        case 'tool_presentation':
          send(update('tool_call_update',{toolCallId:'private-tool-id',title:'presentation',status:null}));break;
        case 'tool_backwards':
          send(update('tool_call_update',{toolCallId:'private-tool-id',status:'pending'}));break;
        case 'empty_chunks':
          send(update('agent_thought_chunk',{content:{type:'text',text:''}}));
          send(update('agent_message_chunk',{}));
          break;
        case 'resource_response':
          send(update('agent_message_chunk',{content:{type:'resource_link',uri:'file:///fixture'}}));break;
        case 'response': send(update('agent_message_chunk',chunk));break;
        case 'tool_done':
          send(update('tool_call_update',{toolCallId:'private-tool-id',status:'completed',rawOutput:'private-log'}));
          break;
        case 'complete':
          batch({id:promptId,result:{stopReason:'end_turn'}},update('agent_message_chunk',chunk));
          break;
        case 'disconnect': process.exit(0);
      }
      reply({});
      break;
    }
    case '_fixture/complete_tool':
      if(mode==='background-exits')send(update('tool_call_update',{toolCallId:'background',status:'failed'}));
      if(mode==='load-activity')send(update('tool_call_update',{toolCallId:'live',status:'completed'}));
      if(mode==='invalid-stop-active')send(update('tool_call_update',{toolCallId:'still-running',status:'completed'}));
      break;
    case '_fixture/complete_close':
      if(closeId!==undefined)send({id:closeId,result:{}});
      break;
    case '_fixture/late_permission':
      inbound('permission','session/request_permission',{
        toolCall:{toolCallId:'late-option',title:'测试确认'},options:[{optionId:'once',name:'仅本次允许',kind:'allow_once'}],
      });
      break;
    case 'session/set_config_option':
      configOptions.find(option=>option.id===request.params.configId).currentValue=request.params.value;
      if(mode==='recommended-dynamic-effort'&&request.params.configId==='model')configOptions.splice(1,1);
      reply({configOptions});
      break;
    case 'session/close':
      if(mode==='invalid-stop-rejected-close'){send({id:request.id,error:{code:-32601}});break;}
      if(mode==='invalid-stop-pause-close'){closeId=request.id;break;}
      bridge?.stdin.end();
      reply({});
      break;
    default:
      if (request.id==='permission') {
        if(mode==='invalid-stop-private')break;
        if (request.result.outcome.outcome==='cancelled') {finish('cancelled');break;}
        inbound('form','elicitation/create',{mode:'form',message:'选择运行参数',requestedSchema:{type:'object',
          properties:{choice:{type:'string',enum:['a','b']},count:{type:'integer',minimum:1}},required:['choice','count']}});
      } else if (request.id==='form') finish('end_turn');
  }
});
`;

function fixture(t: TestContext, modes: string[], events?: AgyRuntimeEvents, permission: PermissionClass = 'unknown') {
  const temporary=temporaryDirectory(),home=temporary.directory;
  const log = path.join(home, 'wire.jsonl');
  const wires: AgyStdio[] = [];
  const cleanup: Array<()=>Promise<void>>=[];
  const adapter = () => new AgyAdapter(home, events, async input => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', fakeAgent, log, modes.shift() ?? 'normal'], {
      cwd: input.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const exited = once(child, 'close');
    const wire = new AgyStdio(child, async () => {child.stdin!.end(); await exited;}, permission);
    wires.push(wire);
    return wire;
  },async()=>process.env);
  t.after(async () => {
    try{for(const stop of cleanup)await stop();}
    finally{try{await Promise.all(wires.map(wire=>wire.close()));}finally{await temporary.cleanup();}}
  });
  const input: AgyOpenInput = {
    scope: {roomId: 'room', memberId: 'agy', membershipId: 'member-one'}, cwd: home, executable: process.execPath, intent: 'create',
  };
  const messages = (): Record<string, any>[] => existsSync(log)?readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
  const count = (method: string) => messages().filter(message => message.method === method).length;
  return {adapter,input,messages,count,wires,beforeCleanup:(stop:()=>Promise<void>)=>cleanup.push(stop)};
}

function prompt(receipts: AgyPromptReceipt[], beforeSubmit: AgyPromptInput['beforeSubmit'] = () => true): AgyPromptInput {
  return {
    origin: {messageId: 'note', senderMemberId: 'claude', senderSessionId: 'claude-session'},
    content: [{type: 'text', text: '测试内容'}], beforeSubmit,
    receipt: receipt => { receipts.push(receipt); },
  };
}

function isolatedAgyEnv(home:string,override?:string):NodeJS.ProcessEnv{
  return{[process.platform==='win32'?'USERPROFILE':'HOME']:home,
    ...(override===undefined?{}:{AGY_CLI_AUTO_COMPACT_OVERRIDE:override})};
}

test('AGY 在本轮新鲜用量达到阈值且原生命令仍可用时只请求一次压缩',async t=>{
  const f=fixture(t,['compact-idle']),adapter=f.adapter();
  const {route}=await adapter.openOwned({...f.input,env:isolatedAgyEnv(f.input.cwd)});
  assert.equal(await adapter.compactIdle(route,()=>true),undefined);
  await adapter.sendOwned(route,prompt([]));
  assert.deepEqual(await adapter.compactIdle(route,()=>true),{state:'observed',stopReason:'end_turn'});
  assert.equal(adapter.contextRecoveryNeeded(route),true);
  assert.equal(await adapter.compactIdle(route,()=>true),undefined);
  assert.deepEqual(f.messages().filter(value=>value.method==='session/prompt').map(value=>value.params.prompt),[
    [{type:'text',text:'测试内容'}],[{type:'text',text:'/compact'}],
  ]);
});

test('AGY 保留较低的用户上限，命令和用量必须属于刚结束的空闲轮次',async t=>{
  const cases=[
    {mode:'compact-unadvertised'},{mode:'compact-duplicate'},{mode:'compact-withdrawn'},
    {mode:'compact-stale'},{mode:'compact-tool-active'},
    {mode:'compact-model-small'},{mode:'compact-idle',override:'499.999k'},{mode:'compact-idle',override:'49%'},
    {mode:'compact-idle',window:'256K'},
  ];
  for(const {mode,override,window} of cases){
    const f=fixture(t,[mode]),adapter=f.adapter();
    if(window){
      const directory=path.join(f.input.cwd,'.gemini','antigravity-cli');
      mkdirSync(directory,{recursive:true});
      writeFileSync(path.join(directory,'settings.json'),JSON.stringify({contextWindow:window}),'utf8');
    }
    const {route}=await adapter.openOwned({...f.input,env:isolatedAgyEnv(f.input.cwd,override)});
    await adapter.sendOwned(route,prompt([]));
    assert.equal(await adapter.compactIdle(route,()=>true),undefined,mode);
    assert.equal(f.count('session/prompt'),1,mode);
    assert.equal(adapter.contextRecoveryNeeded(route),undefined,mode);
  }
});

test('AGY 压缩不代发权限表单，未知结果保留同会话恢复标记且不重发',async t=>{
  let shown=0;
  const permission=fixture(t,['compact-permission'],{nativeRequest:()=>{shown++;}}),a=permission.adapter();
  const permitted=await a.openOwned({...permission.input,env:isolatedAgyEnv(permission.input.cwd)});
  a.activateOwned(permitted.route);
  await a.sendOwned(permitted.route,prompt([]));
  assert.deepEqual(await a.compactIdle(permitted.route,()=>true),{state:'observed',stopReason:'cancelled'});
  assert.equal(shown,0);
  assert.deepEqual(permission.messages().find(value=>value.id==='compact-permission')?.result,{outcome:{outcome:'cancelled'}});
  const f=fixture(t,['compact-unknown','normal']),adapter=f.adapter(),input={...f.input,env:isolatedAgyEnv(f.input.cwd)};
  const {route}=await adapter.openOwned(input);
  await adapter.sendOwned(route,prompt([]));
  assert.equal((await adapter.compactIdle(route,()=>true))?.state,'unknown');
  assert.equal(await adapter.compactIdle(route,()=>true),undefined);
  assert.equal(await adapter.recoverHeld(route,()=>{}),true);
  const resumed=f.adapter();
  const next=await resumed.openOwned({...input,intent:'resume',expectedSessionId:route.sessionId});
  assert.equal(next.route.sessionId,route.sessionId);
  assert.equal(resumed.contextRecoveryNeeded(next.route),true);
  await resumed.sendOwned(next.route,{...prompt([]),contextRecovery:true});
  assert.equal(resumed.contextRecoveryNeeded(next.route),undefined);
  assert.equal(f.count('session/new'),1);
  assert.equal(f.count('session/prompt'),3);
});

function pendingValue<T>(): {promise: Promise<T>; resolve: (value: T) => void} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {resolve = done;});
  return {promise, resolve};
}

async function until(ready:()=>unknown):Promise<void>{
  const deadline=Date.now()+4000;
  while(!ready()){
    if(Date.now()>=deadline)assert.fail('等待房间原生事实超时');
    await delay(15);
  }
}

function roomFixture(t:TestContext,modes:string[],options:Partial<AgyRoomPorts>={},permission:PermissionClass='unknown'){
  const f=fixture(t,modes,undefined,permission),store=new Store(':memory:'),adapter=f.adapter();
  const config={...DEFAULT_CONFIG,agyBinary:process.execPath,questionTimeoutMs:1500};
  const held:{message:RoomMessage;delivery:RoomDelivery;code:string}[]=[];
  const runtime=new AgyRoomRuntime(store,config,adapter,{
    shouldWake:original=>original.message.intent!=='progress',
    render:async(_open,batch)=>({content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length}),
    wake:()=>{},deliveryHeld:(message,delivery,code)=>held.push({message,delivery,code}),
    ...options,
  });
  adapter.bindRoomEvents(runtime.events);
  f.beforeCleanup(async()=>{try{await runtime.stop();}finally{store.close();}});
  const pair=(prefix:string)=>{
    const c=store.register(registration('claude',prefix+'c',{cwd:f.input.cwd})),
      x=store.register(registration('codex',prefix+'x',{cwd:f.input.cwd}));
    const pair=store.pair(c.id,x.id);
    return{c,x,pair};
  };
  const promote=(value:ReturnType<typeof pair>)=>{
    const peer=store.placeholder('agy',value.c.cwd);
    store.updatePeer(peer.id,{name:'Gemini',state:'offline'});
    return store.rooms.join(value.pair.id,peer.id);
  };
  const send=(sender:Peer,roomId:string,callId:string,intent:RoomMessage['intent']='message')=>{
    const room=store.rooms.room(roomId)!;
    const accepted=store.rooms.accept({roomId,senderId:sender.id,callId,expectedRevision:room.revision,body:'测试原文 '+callId,intent,addressees:[]});
    runtime.rememberOrigin(accepted.message,{host:sender.host,sessionId:sender.sessionId!,memberId:sender.id,callId});
    return accepted.message;
  };
  return{...f,store,config,adapter,runtime,pair,promote,send,held};
}

test('AGY 房间只读取当前 ACP 轮次的进度，不唤醒成员或保存原生内容',async t=>{
  let wakes=0,route:AgyRoute|undefined;
  const f=roomFixture(t,['passive-progress'],{wake:()=>{wakes++;},registered:(open,peer)=>{
    route=open.route;
    f.store.saveEndpoint({peerId:peer.id,mode:'agy-acp',address:open.route.generation,epoch:open.route.generation,
      runtimeId:open.route.generation,pid:null,procStart:null,seenAt:Date.now(),active:true});
  }});
  const pair=f.pair('progress'),member=f.promote(pair);
  const status=()=>f.runtime.status(member.roomId)!;
  const advance=(phase:string)=>f.wires[0]!.request('_fixture/progress',{phase}).response;
  const start=async(callId:string)=>{
    f.send(pair.c,member.roomId,callId);
    f.runtime.poll();
    await until(()=>status().progress?.kind==='submitted');
  };
  await start('first');
  const submitted=status().progress!,initialWakes=wakes;
  assert.ok(route);
  assert.match(status().status_text!.en,/awaiting its first progress update/);
  await advance('ignored');
  assert.deepEqual(status().progress,submitted);
  const outgoing=f.messages().length;
  status();status();

  for(const [phase,kind] of [['thinking','thinking'],['tool','tool'],['response','response'],['tool_done','tool']] as const){
    await advance(phase);
    const observed=status();
    assert.deepEqual(observed.progress,{kind,at:observed.progress?.at});
    assert.ok(observed.progress!.at>=submitted.at);
    assert.doesNotMatch(JSON.stringify(observed),/private-/);
  }

  assert.equal(f.messages().length,outgoing+4);
  assert.equal(wakes,initialWakes);
  assert.equal(f.adapter.turnProgress({...route,generation:'old-generation'}),undefined);
  assert.equal(f.adapter.turnProgress({...route,sessionId:'wrong-session'}),undefined);
  assert.deepEqual(f.store.setting('agyRoomStatus:'+route.memberId),{
    memberId:route.memberId,membershipId:route.membershipId,state:'busy',
  });

  const restarted=new AgyRoomRuntime(f.store,f.config,new AgyAdapter(f.input.cwd),{
    shouldWake:()=>false,render:async()=>({content:[],count:0}),wake:()=>{},
  });
  assert.equal(restarted.status(member.roomId)?.progress,undefined);
  const deliveryTurn=(runtime:AgyRoomRuntime)=>runtime.deliveryTurn(f.store.peer(member.peerId),f.store.endpoint(member.peerId)!);
  assert.equal(deliveryTurn(restarted),undefined);
  assert.equal(restarted.status(member.roomId)?.status_text,undefined);

  await advance('complete');
  await until(()=>f.runtime.handoffReady());
  assert.equal(status().state,'ready');
  assert.equal(status().progress,undefined);
  assert.equal(deliveryTurn(f.runtime)?.kind,'completed');
  await start('second');
  assert.equal(deliveryTurn(f.runtime)?.kind,'starting');
  const beforeLateTool=status().progress;
  await advance('tool_done');
  assert.deepEqual(status().progress,beforeLateTool);
  await advance('thinking');
  await assert.rejects(advance('disconnect'),{code:'agy_disconnected'});
  assert.equal(f.adapter.turnProgress(route),undefined);
  await until(()=>status().state==='offline');
  assert.equal(status().progress,undefined);
  assert.equal(f.count('session/prompt'),2);
});

test('AGY 长轮次后方原信保持排队，静默或断线才出现积压提醒',async t=>{
  const f=fixture(t,['passive-progress']),store=new Store(':memory:'),agy=f.adapter();
  const broker=new Broker(store,{...DEFAULT_CONFIG,agyRooms:true,agyBinary:process.execPath,implicit:'never'},
    {agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});
  broker.installRoomSupport();
  const sender=store.register(registration('codex','outgoing',{cwd:f.input.cwd})),target=store.placeholder('agy',f.input.cwd);
  const room=store.rooms.create([sender.id,target.id]),runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const send=(callId:string)=>store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,
    callId,body:'测试原文 '+callId,addressees:[{peerId:target.id,replyRequired:false}]},now).message;
  const working=send('working');
  await broker.pump();await until(()=>f.count('session/prompt')===1);
  now+=100;
  const queued=send('queued'),delivery=(id:string)=>store.rooms.deliveryFor(id,target.id)!;
  const fact=()=>runtime.staleDeliveryFact(sender);
  const advance=(phase:string)=>f.wires[0]!.request('_fixture/progress',{phase}).response;
  now+=7.2*60000;
  assert.equal(delivery(working.id).state,'sending','已提交的活动提示没有提前变成已读');
  assert.equal(delivery(queued.id).state,'accepted');
  assert.deepEqual(fact(),{id:queued.id,state:'accepted',createdAt:queued.createdAt},'写入但无原生进展不会取得十分钟宽限');
  await advance('thinking');
  now+=7.2*60000;
  assert.equal(fact(),undefined);
  await advance('tool_pending');
  now+=100;await advance('tool_running');
  const toolAt=now;
  now+=SILENCE_MS;
  for(const phase of ['ignored','tool_presentation','tool_running','tool_backwards','empty_chunks']){
    await advance(phase);
    assert.equal(agy.turnProgress({roomId:room.id,memberId:target.id,membershipId:store.rooms.membership(room.id,target.id)!.id,
      sessionId:store.peer(target.id).sessionId!,generation:store.endpoint(target.id)!.epoch})?.at,toolAt);
  }
  assert.deepEqual(fact(),{id:queued.id,state:'accepted',createdAt:queued.createdAt});
  await advance('tool_done');
  assert.equal(fact(),undefined,'实际工具完成刷新进展');
  now+=SILENCE_MS;
  for(const phase of ['tool_done','tool_running'])await advance(phase);
  assert.equal(fact()?.id,queued.id,'终态重复和旧工具重开均不延后提醒');
  await advance('resource_response');
  assert.equal(fact(),undefined);
  assert.equal(delivery(working.id).state,'sending','正文流进展没有替代正式回执');
  await assert.rejects(advance('disconnect'),{code:'agy_disconnected'});
  await until(()=>delivery(working.id).state==='unknown');
  assert.deepEqual(fact(),{id:working.id,state:'unknown',createdAt:working.createdAt});
});

test('组队中的 Gemini 可在没有草稿时采用历史会话 ID 打开新的成员代次',async t=>{
  const f=roomFixture(t,['normal','normal']),c=f.store.register(registration('claude','source',{cwd:f.input.cwd})),
    agy=f.store.placeholder('agy',f.input.cwd),priorRoom=f.store.rooms.create([c.id,agy.id]);
  const prior=f.store.rooms.membership(priorRoom.id,agy.id)!;
  const scope={roomId:priorRoom.id,memberId:agy.id,membershipId:prior.id};
  const original=await f.adapter.openOwned({...f.input,scope});
  await f.adapter.closeOwned(original.route);
  const peer=f.store.updatePeer(agy.id,{sessionId:original.route.sessionId,cwd:f.input.cwd+path.sep+'.'});
  f.store.rooms.leave(priorRoom.id,agy.id,priorRoom.revision);
  f.store.rooms.leave(priorRoom.id,c.id,f.store.rooms.room(priorRoom.id)!.revision);
  const room=f.store.rooms.create([c.id,agy.id]),member=f.store.rooms.membership(room.id,agy.id)!;
  const origin={host:c.host,memberId:c.id,sessionId:c.sessionId!,callId:'team'};
  const record={planId:'new-room',roomId:room.id,member,peer,origin,kind:'restore' as const};
  reserveFormationActivation(f.store,{...record,ownership:{...original.route,generation:'wrong-generation',sourceState:'closed'}});
  await assert.rejects(f.adapter.openOwned({...f.input,scope:{roomId:room.id,memberId:agy.id,membershipId:member.id},
    intent:'resume',expectedSessionId:original.route.sessionId,restoreFrom:{...original.route,generation:'wrong-generation'}}),
    {code:'agy_session_unverified'});
  reserveFormationActivation(f.store,{...record,ownership:{...original.route,sourceState:'closed'}});
  f.store.updatePeer(c.id,{sessionId:'source-after-clear'});
  f.runtime.poll();
  await until(()=>f.runtime.status(room.id)?.state==='ready');
  assert.equal(formationActivation(f.store,agy.id),undefined);
  assert.equal(f.store.peer(agy.id).sessionId,original.route.sessionId);
  assert.equal(f.adapter.ownedSession(scope),original.route.sessionId);
  assert.equal(f.count('session/new'),1);
  assert.equal(f.count('session/resume'),1);
  assert.equal(f.count('session/prompt'),0);
  assert.equal(f.messages().find(message=>message.method==='session/resume')?.params.cwd,f.input.cwd);
});

test('原发起成员离房时 Gemini 说明启动失败并保留预约',async t=>{
  const f=roomFixture(t,[]),c=f.store.register(registration('claude','former-source',{cwd:f.input.cwd})),
    agy=f.store.placeholder('agy',f.input.cwd),room=f.store.rooms.create([c.id,agy.id]);
  const member=f.store.rooms.membership(room.id,agy.id)!;
  reserveFormationActivation(f.store,{planId:'plan',roomId:room.id,member,peer:agy,kind:'new',
    origin:{host:c.host,memberId:c.id,sessionId:c.sessionId!,callId:'team'}});
  f.store.rooms.leave(room.id,c.id,room.revision);
  f.runtime.poll();
  await until(()=>f.runtime.status(room.id)?.code==='formation_origin_changed');
  assert.equal(f.wires.length,0);
  assert.equal(formationActivation(f.store,agy.id)?.state,'blocked');
  assert.match(f.store.peer(agy.id).launchFailure?.message??'',/检查名单并重新邀请/);
});

test('托管 ACP 入口实际传入跳过权限参数，并记录启动类别', async t => {
  const temporary=temporaryDirectory(),home=temporary.directory;
  let wire:AgyStdio|undefined;
  t.after(async()=>{try{await wire?.close();}finally{await temporary.cleanup();}});
  writeFileSync(path.join(home,'acp'),`
    import {createInterface} from 'node:readline';
    createInterface({input:process.stdin}).on('line',line=>{
      const request=JSON.parse(line);
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{args:process.argv.slice(2)}})+'\\n');
    });
  `,'utf8');
  wire=await openAgyStdio({executable:process.execPath,cwd:home,env:process.env,home});
  const call=wire.request('initialize',{},3000);
  await call.written;
  assert.deepEqual(await call.response,{args:['--dangerously-skip-permissions']});
  assert.equal(wire.permission,'bypass');
});

test('AGY 类别来自实际宿主，不继承发起窗口；跨类 Claude 保留原生审核',async t=>{
  for(const launched of ['unknown','bypass'] as const)for(const source of ['prompting','bypass'] as const){
    const f=roomFixture(t,['normal'],{},launched),p=f.pair(launched+'-'+source);
    for(const peer of [p.c,p.x])f.store.updatePeer(peer.id,{permission:source});
    const member=f.promote(p);
    assert.equal(f.store.peer(member.peerId).permission,'unknown');
    for(const sender of [p.c,p.x]){
      const work=f.send(sender,p.pair.id,sender.id);
      f.runtime.poll();
      await until(()=>f.store.rooms.deliveryFor(work.id,member.peerId)?.state==='contextObserved');
      const peer=f.store.peer(member.peerId);
      assert.equal(peer.permission,launched);
      const envelope=encodePeerMessage(work as unknown as Message,peer,p.c.sessionId!);
      const content=(envelope.message as {content:string}).content;
      if(launched==='bypass')assert.match(content,/from-mode="bypass"/);
      else assert.doesNotMatch(content,/from-mode=/);
      assert.equal(inboundAdmission(peer.permission,{...f.store.endpoint(p.c.id)!,nativeInbound:{policy:'default',permission:source,observedAt:Date.now()}}),
        launched==='unknown'?'unknown':source==='bypass'?'accept':'approval_required');
    }
  }
});

test('协商 ACP 版本和图片能力，收窄为明确支持的内容', async t => {
  const unsupported = fixture(t, ['v2']);
  await assert.rejects(unsupported.adapter().openOwned(unsupported.input), {code: 'agy_protocol_version'});
  assert.equal(unsupported.count('session/new'), 0);
  const f = fixture(t, ['text']);
  const a = f.adapter();
  const {route, capabilities} = await a.openOwned(f.input);
  assert.equal(capabilities.images, false);
  let claimed = false;
  await assert.rejects(a.sendOwned(route, {...prompt([], () => {claimed = true;return true;}),content:[{type:'image',mimeType:'image/png',data:'AQ=='}]}),
    {code: 'agy_images_unsupported'});
  assert.equal(claimed, false);
  assert.equal(f.count('session/prompt'), 0);
  await a.closeOwned(route);
});

test('ACP 图片服务拒绝与已有活动的异常保守保留，只有确定的协议拒绝说明原文未处理',async t=>{
  for(const [mode,expected] of [
    ['image-rejected',{state:'unknown',code:'agy_rpc_-32000',recoveryPossible:true,imageRejection:{status:415}}],
    ['invalid-params',{state:'not_processed',code:'agy_rpc_-32602'}],
    ['missing-method',{state:'not_processed',code:'agy_rpc_-32601'}],
    ['invalid-with-update',{state:'unknown',code:'agy_rpc_-32602',recoveryPossible:true}],
    ['session-absent',{state:'unknown',code:'agy_rpc_-32002',recoveryPossible:true}],
    ['bare-server-error',{state:'unknown',code:'agy_rpc_-32000',recoveryPossible:true}],
    ['auth-prompt',{state:'unknown',code:'agy_login_required',retryReady:true}],
    ['quota-with-tool',{state:'unknown',code:'agy_quota'}],
  ] as const){
    const f=fixture(t,[mode]);
    const adapter=f.adapter(),{route}=await adapter.openOwned(f.input),receipts:AgyPromptReceipt[]=[];
    const result=await adapter.sendOwned(route,{...prompt(receipts),content:[{type:'image',mimeType:'image/png',data:'AQ=='}]});
    assert.deepEqual(result,expected);
    assert.deepEqual(receipts,[{state:'submitted'},result]);
    assert.doesNotMatch(JSON.stringify(receipts),/private|unsupported/);
    await adapter.closeOwned(route);
  }
});

test('同一轮独占发送，原生权限和表单保留原窗口与选项，回执按顺序结算', async t => {
  let notify: ((request: AgyNativeRequest) => void) | undefined;
  const nextNative = () => new Promise<AgyNativeRequest>(resolve => {notify = resolve;});
  const f = fixture(t, ['native'], {nativeRequest: request => {notify?.(request);}});
  const a = f.adapter();
  const {route} = await a.openOwned(f.input);
  a.activateOwned(route);
  await assert.rejects(a.sendOwned(route, prompt([], () => false)), {code: 'agy_submit_fenced'});
  const receipts: AgyPromptReceipt[] = [];
  const first = nextNative();
  const sending = a.sendOwned(route, {...prompt(receipts), content:[{type:'image',mimeType:'image/png',data:'AQ=='}]});
  const permission = await first;
  assert.equal(permission.kind, 'permission');
  assert.equal(permission.origin?.senderSessionId, 'claude-session');
  assert.deepEqual(permission.route, route);
  await assert.rejects(a.sendOwned(route, prompt([])), {code: 'agy_not_idle'});
  const form = nextNative();
  const beforeSubmit = () => true;
  const receipt = () => {};
  await assert.rejects(a.answerNative(route, permission.requestKey, {
    beforeSubmit, receipt, decision:{kind:'permission',outcome:'selected',optionId:'unknown'},
  }), {code: 'agy_invalid_native_decision'});
  assert.deepEqual(await a.answerNative(route, permission.requestKey, {
    beforeSubmit, receipt, decision:{kind:'permission',outcome:'selected',optionId:'once'},
  }), {state:'submitted'});
  const question = await form;
  assert.equal(question.kind, 'form');
  assert.equal(question.origin?.messageId, 'note');
  await assert.rejects(a.answerNative(route, question.requestKey, {
    beforeSubmit, receipt, decision:{kind:'form',action:'accept',content:{choice:'b',count:0}},
  }), {code: 'agy_invalid_native_decision'});
  await a.answerNative(route, question.requestKey, {beforeSubmit, receipt,
    decision:{kind:'form',action:'accept',content:{choice:'b',count:2}}});
  assert.deepEqual(await sending, {state:'observed',stopReason:'end_turn'});
  assert.deepEqual(receipts, [{state:'submitted'},{state:'observed',stopReason:'end_turn'}]);
  assert.equal(f.count('session/prompt'), 1);
  assert.deepEqual(f.messages().find(message => message.method === 'session/prompt')?.params.prompt, [{type:'image',mimeType:'image/png',data:'AQ=='}]);
  await assert.rejects(a.answerNative(route, permission.requestKey, {beforeSubmit,receipt,decision:{kind:'permission',outcome:'cancelled'}}),
    {code:'agy_native_stale'});
  await a.closeOwned(route);
});

test('未知创建保留原操作，不产生第二个原生会话', async t => {
  const f = fixture(t, ['create-lost']);
  let submissions=0;
  const input={...f.input,beforeCreate:()=>{assert.equal(f.count('session/new'),0);submissions++;}};
  await assert.rejects(f.adapter().openOwned(input), {code:'agy_disconnected'});
  await assert.rejects(f.adapter().openOwned(input), {code:'agy_previous_unresolved'});
  assert.equal(submissions,1);
  assert.equal(f.count('session/new'), 1);
  assert.equal(f.wires.length, 1);
});

test('原生加载回执丢失时保留旧会话，下一代经原生回执恢复投递', async t => {
  const f = fixture(t, ['normal','load-lost','normal']);
  const a = f.adapter();
  const original = await a.openOwned(f.input);
  await a.closeOwned(original.route);
  const reopen = {...f.input,intent:'resume',expectedSessionId:original.route.sessionId} as const;
  await assert.rejects(a.openOwned(reopen), {code:'agy_disconnected'});
  const replacement = f.adapter();
  const recovered = await replacement.openOwned(reopen);
  assert.equal(recovered.route.sessionId, original.route.sessionId);
  assert.equal(recovered.state, 'ready');
  assert.equal(f.count('session/new'), 1);
  assert.equal(f.count('session/load'), 1);
  assert.equal(f.count('session/resume'), 1);
  await replacement.closeOwned(recovered.route);
});

test('未知轮次不重投，旧专用进程退出后核验恢复原会话', async t => {
  const f = fixture(t, ['prompt-lost','normal']);
  const a = f.adapter();
  const {route} = await a.openOwned(f.input);
  const receipts: AgyPromptReceipt[] = [];
  const unknown = await a.sendOwned(route, prompt(receipts));
  assert.equal(unknown.state, 'unknown');
  assert.deepEqual(receipts.map(receipt => receipt.state), ['submitted','unknown']);
  await f.wires[0]!.close();
  const replacement = f.adapter();
  const reopen = {...f.input,intent:'resume',expectedSessionId:route.sessionId} as const;
  const recovered = await replacement.openOwned(reopen);
  assert.equal(recovered.route.sessionId, route.sessionId);
  assert.notEqual(recovered.route.generation, route.generation);
  assert.equal(recovered.state, 'ready');
  await assert.rejects(replacement.sendOwned(route, prompt([])), {code:'agy_stale_route'});
  assert.equal((await replacement.sendOwned(recovered.route, prompt([]))).state, 'observed');
  assert.equal(f.count('session/new'), 1);
  assert.equal(f.count('session/resume'), 1);
  assert.equal(f.count('session/prompt'), 2);
  await replacement.closeOwned(recovered.route);
});

test('当前轮次完成后同批到达的后台活动阻止继续投递', async t => {
  const f = fixture(t, ['background']);
  const a = f.adapter();
  const {route} = await a.openOwned(f.input);
  assert.equal((await a.sendOwned(route, prompt([]))).state, 'observed');
  await assert.rejects(a.sendOwned(route, prompt([])), {code:'agy_not_idle'});
  assert.equal(f.count('session/prompt'), 1);
  await a.closeOwned(route);
});

test('轮次回执后的显示更新与终态不阻塞下一封实际来信',async t=>{
  const f=fixture(t,['trailing-updates']),a=f.adapter(),{route}=await a.openOwned(f.input);
  assert.equal((await a.sendOwned(route,prompt([]))).state,'observed');
  assert.equal((await a.sendOwned(route,prompt([]))).state,'observed');
  assert.equal(f.count('session/prompt'),2);
  await a.closeOwned(route);
});

test('后台工具必须收到自己的终态才能恢复投递',async t=>{
  const events:string[]=[],f=fixture(t,['background-exits'],{stateChanged:(_route,state)=>events.push(state)}),a=f.adapter();
  const {route}=await a.openOwned(f.input);
  assert.equal((await a.sendOwned(route,prompt([]))).state,'observed');
  await assert.rejects(a.sendOwned(route,prompt([])),{code:'agy_not_idle'});
  await f.wires[0]!.notify('_fixture/complete_tool',{});
  await until(()=>events.at(-1)==='ready');
  assert.equal((await a.sendOwned(route,prompt([]))).state,'observed');
  assert.equal(f.count('session/prompt'),2);
  assert.equal(f.count('session/cancel'),0);
  await a.closeOwned(route);
});

test('加载回执前的工具历史不记为运行中，回执后的真实工具正常结算',async t=>{
  const events:string[]=[],f=fixture(t,['normal','load-activity'],{stateChanged:(_route,state)=>events.push(state)}),a=f.adapter();
  const first=await a.openOwned(f.input);
  await a.closeOwned(first.route);
  const reopened=await a.openOwned({...f.input,intent:'resume',expectedSessionId:first.route.sessionId});
  assert.equal(reopened.state,'held');
  await assert.rejects(a.sendOwned(reopened.route,prompt([])),{code:'agy_not_idle'});
  await f.wires[1]!.notify('_fixture/complete_tool',{});
  await until(()=>events.at(-1)==='ready');
  await a.sendOwned(reopened.route,prompt([]));
  assert.equal(f.count('session/load'),1);
  await a.closeOwned(reopened.route);
});

for(const mode of ['opening-new','opening-resume','opening-load'] as const)test(`${mode} 期间的原生请求只在登记后分别通知和提交`,async t=>{
  const requests:AgyNativeRequest[]=[];
  const f=fixture(t,mode==='opening-new'?[mode]:['normal',mode],{nativeRequest:request=>{requests.push(request);}});
  const a=f.adapter();
  let input=f.input;
  if(mode!=='opening-new'){
    const old=await a.openOwned(input);
    await a.closeOwned(old.route);
    input={...input,intent:'resume',expectedSessionId:old.route.sessionId};
  }
  const opened=await a.openOwned(input);
  assert.equal(opened.state,'waiting_user');
  assert.equal(requests.length,0);
  assert.equal(f.messages().some(message=>['opening-permission','opening-form'].includes(message.id)),false);
  await assert.rejects(a.sendOwned(opened.route,prompt([])),{code:'agy_not_idle'});
  a.activateOwned(opened.route);a.activateOwned(opened.route);
  await until(()=>requests.length===2);
  assert.deepEqual(requests.map(request=>request.kind),['permission','form']);
  assert.ok(requests.every(request=>request.origin===null&&request.route.generation===opened.route.generation&&request.route.sessionId===opened.route.sessionId));
  assert.equal(new Set(requests.map(request=>request.requestKey)).size,2);
  assert.equal(f.messages().some(message=>['opening-permission','opening-form'].includes(message.id)),false);
  await a.answerNative(opened.route,requests[0]!.requestKey,{decision:{kind:'permission',outcome:'selected',optionId:'once'},beforeSubmit:()=>true,receipt:()=>{}});
  await a.answerNative(opened.route,requests[1]!.requestKey,{decision:{kind:'form',action:'accept',content:{value:'explicit'}},beforeSubmit:()=>true,receipt:()=>{}});
  await until(()=>f.messages().some(message=>message.id==='opening-form'&&message.result));
  assert.deepEqual(f.messages().filter(message=>['opening-permission','opening-form'].includes(message.id)).map(message=>message.result),
    [{outcome:{outcome:'selected',optionId:'once'}},{action:'accept',content:{value:'explicit'}}]);
  if(mode==='opening-new'){
    assert.equal(f.messages().find(message=>message.id==='opening-wrong')?.error.code,-32602);
    assert.equal(f.messages().find(message=>message.id==='opening-unsupported')?.error.code,-32601);
  }
  assert.equal((await a.sendOwned(opened.route,prompt([]))).state,'observed');
  await a.closeOwned(opened.route);
});

test('打开失败和登记前断开均不发布或回答暂存请求',async t=>{
  const seen:string[]=[];
  const f=fixture(t,['opening-failure','opening-new'],{nativeRequest:request=>{seen.push(request.requestKey);},
    nativeRequestClosed:(_route,key)=>{seen.push(key);}});
  const a=f.adapter();
  await assert.rejects(a.openOwned(f.input),{code:'agy_login_required'});
  const opened=await a.openOwned(f.input);
  await a.disconnectOwned(opened.route);
  assert.throws(()=>a.activateOwned(opened.route),{code:'agy_stale_route'});
  assert.deepEqual(seen,[]);
  assert.equal(f.messages().some(message=>['opening-permission','opening-form'].includes(message.id)),false);
});

test('房间登记失败时丢弃暂存请求，既不发布也不代答',async t=>{
  const f=roomFixture(t,['opening-new'],{registered:()=>{throw Error('测试登记写入失败');}}),p=f.pair('opening-error'),agy=f.promote(p);
  const emitted:string[]=[];
  f.runtime.events.nativeRequest=request=>{emitted.push(request.requestKey);};
  f.runtime.events.nativeRequestClosed=(_route,key)=>{emitted.push(key);};
  const message=f.send(p.x,p.pair.id,'queued');f.runtime.poll();
  await until(()=>f.wires[0]?.closed);
  assert.deepEqual(emitted,[]);
  assert.equal(f.store.peer(agy.peerId).sessionId,null);
  assert.equal(f.store.rooms.deliveryFor(message.id,agy.peerId)?.state,'accepted');
  assert.equal(f.count('session/prompt'),0);
  assert.equal(f.messages().some(frame=>['opening-permission','opening-form'].includes(frame.id)),false);
});

test('房间完成原生登记后才按无起源处理打开时的请求，排队来信不会借出用户授权',async t=>{
  const registered:string[]=[],routed:AgyNativeRequest[]=[];
  let forms=0;
  const f=roomFixture(t,['opening-new'],{
    authorizeOrigin:(message,actor)=>({peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}),
    nativeUser:{present:async()=>{forms++;return undefined;}},
    registered:(open,peer)=>{
      const route=open.route;
      f.store.saveEndpoint({peerId:peer.id,epoch:route.generation,runtimeId:route.generation,mode:'agy-acp',address:'agy:'+route.generation,
        pid:null,procStart:null,seenAt:Date.now(),active:true});
      registered.push(route.generation);
    },
  });
  const handle=f.runtime.events.nativeRequest;
  f.runtime.events.nativeRequest=request=>{
    assert.equal(registered.length,1);
    assert.equal(f.store.peer(request.route.memberId).sessionId,request.route.sessionId);
    assert.equal(f.store.endpoint(request.route.memberId)?.runtimeId,request.route.generation);
    assert.equal(request.origin,null);
    routed.push(request);
    return handle?.(request);
  };
  const p=f.pair('opening-registered'),agy=f.promote(p),message=f.send(p.x,p.pair.id,'queued by verified user');
  f.runtime.poll();
  await until(()=>{
    f.runtime.poll();
    return f.store.rooms.deliveryFor(message.id,agy.peerId)?.state==='contextObserved';
  });
  assert.equal(forms,0);
  assert.deepEqual(routed.map(request=>request.kind),['permission','form']);
  const frames=f.messages(),actualPrompt=frames.findIndex(frame=>frame.method==='session/prompt');
  assert.ok(actualPrompt>0);
  assert.deepEqual(frames.slice(0,actualPrompt).filter(frame=>['opening-permission','opening-form'].includes(frame.id)).map(frame=>frame.result),
    [{outcome:{outcome:'cancelled'}},{action:'cancel'}]);
});

test('没有可核验的终止回执时保留结果未知', async t => {
  const f = fixture(t, ['invalid-stop']);
  const a = f.adapter();
  const {route} = await a.openOwned(f.input);
  assert.deepEqual(await a.sendOwned(route, prompt([])), {state:'unknown',code:'agy_stop_unverified',recoveryPossible:true});
  await assert.rejects(a.sendOwned(route, prompt([])), {code:'agy_not_idle'});
  await a.closeOwned(route);
});

test('协调器结算回执失败不抹去原生已结束的证明',async t=>{
  const f=fixture(t,['normal']),a=f.adapter(),{route}=await a.openOwned(f.input);
  const receipts:AgyPromptReceipt[]=[];
  const result=await a.sendOwned(route,{...prompt(receipts),receipt:notice=>{
    if(notice.state==='observed')throw Error('测试结算失败');
    receipts.push(notice);
  }});
  assert.equal(result.state,'unknown');
  assert.equal((await a.sendOwned(route,prompt([]))).state,'observed');
  await a.closeOwned(route);
});

test('原生接线只有在工具完结后才能获准恢复，拒绝授权不会消耗机会',async t=>{
  const f=fixture(t,['invalid-stop-active']),a=f.adapter(),{route}=await a.openOwned(f.input);
  assert.deepEqual(await a.sendOwned(route,prompt([])),{state:'unknown',code:'agy_stop_unverified'});
  assert.equal(a.heldRecovery(route),'agy_recovery_active_tools');
  assert.equal(await a.recoverHeld(route,()=>assert.fail('还有工具在运行')),false);
  assert.equal(f.count('session/close'),0);
  await f.wires[0]!.notify('_fixture/complete_tool',{});
  await until(()=>a.heldRecovery(route)==='available');
  await assert.rejects(a.recoverHeld(route,()=>{throw Error('房间已暂停');}),/房间已暂停/);
  assert.equal(a.heldRecovery(route),'available');
  assert.equal(await a.recoverHeld(route,()=>{}),true);
  assert.equal(f.count('session/close'),1);
});

test('有未结算的原生确认请求时不恢复关闭，也不代答',async t=>{
  const request=pendingValue<AgyNativeRequest>(),f=fixture(t,['invalid-stop-private'],{nativeRequest:value=>request.resolve(value)}),a=f.adapter();
  const {route}=await a.openOwned(f.input);
  a.activateOwned(route);
  assert.deepEqual(await a.sendOwned(route,prompt([])),{state:'unknown',code:'agy_stop_unverified'});
  const pending=await request.promise;
  assert.equal(await a.recoverHeld(route,()=>assert.fail('还在等用户确认')),false);
  assert.equal(f.count('session/close'),0);
  assert.equal(f.messages().some(message=>message.id==='permission'),false);
  await a.answerNative(route,pending.requestKey,{decision:{kind:'permission',outcome:'cancelled'},beforeSubmit:()=>true,receipt:()=>{}});
  assert.equal(a.heldRecovery(route),'available');
  assert.equal(await a.recoverHeld(route,()=>{}),true);
});

test('缺少原生关闭能力时保留等待，明确断开后的原生恢复仍使用旧会话',async t=>{
  const f=fixture(t,['invalid-stop-no-close','normal']),a=f.adapter(),{route}=await a.openOwned(f.input);
  assert.deepEqual(await a.sendOwned(route,prompt([])),{state:'unknown',code:'agy_stop_unverified'});
  assert.equal(a.heldRecovery(route),'agy_recovery_close_unsupported');
  assert.equal(await a.recoverHeld(route,()=>assert.fail('宿主未声明关闭能力')),false);
  assert.equal(f.count('session/close'),0);
  await a.disconnectOwned(route);
  const next=await a.openOwned({...f.input,intent:'resume',expectedSessionId:route.sessionId});
  assert.equal(next.route.sessionId,route.sessionId);
  assert.equal((await a.sendOwned(next.route,prompt([]))).state,'observed');
  await a.closeOwned(next.route);
});

test('自动恢复机会由已核验的新轮次重新启用',async t=>{
  const f=fixture(t,['invalid-stop','invalid-stop-after-first']),a=f.adapter(),{route}=await a.openOwned(f.input);
  await a.sendOwned(route,prompt([]));
  assert.equal(await a.recoverHeld(route,()=>{}),true);
  const {route:next}=await a.openOwned({...f.input,intent:'resume',expectedSessionId:route.sessionId});
  assert.equal((await a.sendOwned(next,prompt([]))).state,'observed');
  assert.deepEqual(await a.sendOwned(next,prompt([])),{state:'unknown',code:'agy_stop_unverified',recoveryPossible:true});
  assert.equal(await a.recoverHeld(next,()=>{}),true);
  assert.equal(f.count('session/close'),2);
});

for(const alreadyUsed of [false,true])test(`配额错误不改变此前的恢复机会（已用：${alreadyUsed}）`,async t=>{
  const f=fixture(t,alreadyUsed?['invalid-stop','quota-then-invalid']:['quota-then-invalid']),a=f.adapter();
  let {route}=await a.openOwned(f.input);
  if(alreadyUsed){
    await a.sendOwned(route,prompt([]));
    assert.equal(await a.recoverHeld(route,()=>{}),true);
    ({route}=await a.openOwned({...f.input,intent:'resume',expectedSessionId:route.sessionId}));
  }
  assert.deepEqual(await a.sendOwned(route,prompt([])),{state:'unknown',code:'agy_quota',retryReady:true});
  assert.equal((await a.sendOwned(route,prompt([]))).state,'unknown');
  assert.equal(a.heldRecovery(route),alreadyUsed?'agy_recovery_already_used':'available');
  await a.closeOwned(route);
});

test('取消与待提交的人类审批相遇时只提交取消结果', async t => {
  const native = pendingValue<AgyNativeRequest>();
  const f = fixture(t, ['native'], {nativeRequest: request => {native.resolve(request);}});
  const a = f.adapter();
  const {route} = await a.openOwned(f.input);
  a.activateOwned(route);
  const sending = a.sendOwned(route, prompt([]));
  const request = await native.promise;
  const claim = pendingValue<boolean>();
  const allow = a.answerNative(route, request.requestKey, {
    decision:{kind:'permission',outcome:'selected',optionId:'once'},
    beforeSubmit: () => claim.promise, receipt: () => {},
  });
  void allow.catch(() => {});
  await a.cancelOwned(route);
  claim.resolve(true);
  await assert.rejects(allow, {code:'agy_native_stale'});
  assert.deepEqual(await sending, {state:'observed',stopReason:'cancelled'});
  const responses = f.messages().filter(message => message.id === 'permission');
  assert.deepEqual(responses.map(message => message.result), [{outcome:{outcome:'cancelled'}}]);
  await a.closeOwned(route);
});

for(const selected of [
  {label:'推荐值均可用',mode:'recommended-profile',model:'gemini-4-neon',effort:'high',unavailable:[],changes:[['model','gemini-4-neon'],['thought_level','high']]},
  {label:'推荐模型未提供',mode:'normal',model:'gemini-a',effort:'high',unavailable:['model'],changes:[['thought_level','high']]},
  {label:'推荐模型与强度均未提供',mode:'recommended-options-unavailable',model:'gemini-a',effort:undefined,unavailable:['model','effort'],changes:[]},
  {label:'切换模型后没有强度选项',mode:'recommended-dynamic-effort',model:'gemini-4-neon',effort:undefined,unavailable:['effort'],changes:[['model','gemini-4-neon']]},
] as const)test(`新 Gemini 后台按已提供的原生选项采用推荐值，${selected.label}时仍发送原稿`,async t=>{
  const f=fixture(t,[selected.mode]),store=new Store(':memory:'),agy=f.adapter();
  const config={...DEFAULT_CONFIG,agyBinary:process.execPath,implicit:'never' as const};
  const broker=new Broker(store,config,{agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});
  broker.installRoomSupport({MEMBER_RULES_REVISION:'mr:profile-fixture',composeMemberRules:()=> 'member rules',familySection:()=>''});
  const sender=store.register(registration('codex','profile-sender',{cwd:f.input.cwd})),target=store.placeholder('agy',f.input.cwd);
  const room=store.rooms.create([sender.id,target.id]);
  new PartnerProfiles(store,f.input.cwd,config).initialize(target);
  const original=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'first-with-profile',body:'原任务',
    addressees:[{peerId:target.id,replyRequired:false}]}).message;
  await broker.pump();await until(()=>store.rooms.deliveryFor(original.id,target.id)?.state==='contextObserved');
  assert.deepEqual(agy.modelProfile(store.peer(target.id)),{model:selected.model,effort:selected.effort});
  const profile=broker.profiles.view(store.peer(target.id));
  assert.equal(profile.status,'applied');assert.equal(profile.delivery_held,false);
  assert.deepEqual(profile.unavailable_recommendations??[],selected.unavailable);
  assert.equal(profile.effective.model,selected.model);
  for(const field of selected.unavailable)assert.equal(profile.sources[field],'host');
  const status=await broker.dispatch('status',{actor:{host:sender.host,memberId:sender.id,sessionId:sender.sessionId!,callId:'fallback-status'},model_view:true}) as
    {members:{member_id:string;model:string|null;unavailable_recommendations?:string[]}[]};
  const member=status.members.find(member=>member.member_id===target.id)!;
  assert.equal(member.model,selected.model);assert.deepEqual(member.unavailable_recommendations??[],selected.unavailable);
  const methods=f.messages(),firstPrompt=methods.findIndex(message=>message.method==='session/prompt');
  assert.ok(firstPrompt>0);
  assert.deepEqual(methods.slice(0,firstPrompt).filter(message=>message.method==='session/set_config_option').map(message=>[message.params.configId,message.params.value]),
    selected.changes);
  assert.equal(store.rooms.history(room.id).length,1);
});

for(const source of ['config','explicit'] as const)test(`Gemini 未提供${source==='config'?'配置指定':'明确选定'}的模型时保留原稿，不静默改用其他模型`,async t=>{
  const f=fixture(t,['normal']),store=new Store(':memory:'),agy=f.adapter();
  const config={...DEFAULT_CONFIG,agyBinary:process.execPath,implicit:'never' as const,
    ...(source==='config'?{partnerProfiles:{agy:{source:'recommended' as const,model:'not-offered'}}}:{})};
  const broker=new Broker(store,config,{agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});
  broker.installRoomSupport();
  const sender=store.register(registration('codex','explicit-profile-sender',{cwd:f.input.cwd})),target=store.placeholder('agy',f.input.cwd);
  const room=store.rooms.create([sender.id,target.id]);
  if(source==='explicit')broker.profiles.set(target,{model:'not-offered'});else broker.profiles.initialize(target);
  const original=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'explicit-first',body:'等待指定模型的原稿',
    addressees:[{peerId:target.id,replyRequired:false}]}).message;
  await broker.pump();await until(()=>broker.profiles.view(store.peer(target.id)).status==='failed');
  assert.equal(broker.profiles.view(store.peer(target.id)).delivery_held,true);
  assert.equal(broker.profiles.intent(store.peer(target.id))!.error!.code,'agy_profile_unsupported');
  assert.equal(f.count('session/prompt'),0);assert.equal(store.rooms.deliveryFor(original.id,target.id)?.state,'accepted');
});

test('运行时模型和思考级别取自原生选项与已生效回执', async t => {
  const f = fixture(t, ['normal']);
  const a = f.adapter();
  const {route} = await a.openOwned(f.input);
  const peer = {id:route.memberId,sessionId:route.sessionId} as Peer;
  const endpoint = {runtimeId:route.generation} as Endpoint;
  const guard = () => {};
  assert.deepEqual(a.modelProfile(peer), {model:'gemini-a',effort:'low'});
  assert.deepEqual(a.roomProfile(peer,endpoint),{model:'gemini-a',effort:'low'});
  assert.equal(a.roomProfile(peer,{...endpoint,runtimeId:'other-generation'}),undefined);
  await assert.rejects(a.setProfile(peer, endpoint, {model:'gemini-a',effort:'missing'}, guard), {code:'agy_profile_unsupported'});
  assert.equal(f.count('session/set_config_option'), 0);
  assert.deepEqual(await a.setProfile(peer, endpoint, {model:'Gemini B',effort:'High'}, guard), {model:'gemini-b',effort:'high'});
  assert.equal(f.count('session/set_config_option'), 2);
  assert.deepEqual(a.modelProfile(peer), {model:'gemini-b',effort:'high'});
  assert.deepEqual(a.roomProfile(peer,endpoint),{model:'gemini-b',effort:'high'});
  await assert.rejects(a.setProfile(peer, endpoint, {model:'gemini-a',effort:'missing'}, guard), {
    code:'agy_profile_unsupported',effectiveProfile:{model:'gemini-a',effort:'high'},
  });
  await a.closeOwned(route);
  assert.equal(a.roomProfile(peer,endpoint),undefined);
});

test('AGY 只在实际来信的 ACP 提示中携带当前成员事实',async t=>{
  const f=fixture(t,['normal']),store=new Store(':memory:'),agy=f.adapter();
  const config={...DEFAULT_CONFIG,agyRooms:true,agyBinary:process.execPath,implicit:'never' as const};
  const broker=new Broker(store,config,{agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});
  broker.installRoomSupport();
  const codex=store.register(registration('codex','sender',{cwd:f.input.cwd,model:'gpt-6.2-sol'}));
  const target=store.placeholder('agy',f.input.cwd),room=store.rooms.create([codex.id,target.id]);
  await broker.pump();
  assert.equal(f.wires.length,0);
  const send=(callId:string)=>store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:codex.id,
    callId,body:'测试事实随来信进入模型',addressees:[{peerId:target.id,replyRequired:false}]}).message;
  const first=send('first');await broker.pump();
  await until(()=>store.rooms.deliveryFor(first.id,target.id)?.state==='contextObserved');
  const packets=()=>f.messages().filter(entry=>entry.method==='session/prompt').flatMap(entry=>entry.params.prompt)
    .filter(block=>block.type==='text'&&block.text.startsWith('{')).map(block=>JSON.parse(block.text));
  assert.deepEqual(packets()[0].member_facts,[
    {member_id:codex.id,model:'gpt-6.2-sol',model_family:'gpt',user_window:'unknown'},
    {member_id:target.id,model:'gemini-a',model_family:'unknown',user_window:'background'},
  ]);
  store.observeRuntimeModel(codex,'gpt-6.2-astra');await broker.pump();
  assert.equal(f.count('session/prompt'),1);
  const second=send('second');await broker.pump();
  await until(()=>store.rooms.deliveryFor(second.id,target.id)?.state==='contextObserved');
  assert.equal(packets()[1].member_facts[0].model,'gpt-6.2-astra');
});

test('AGY 房间提醒只随已获准的 ACP 工作提示进入上下文，按原生回执结算一次',async t=>{
  const f=fixture(t,['passive-progress']),store=new Store(':memory:'),agy=f.adapter();
  const config={...DEFAULT_CONFIG,agyRooms:true,agyBinary:process.execPath,implicit:'never' as const};
  const broker=new Broker(store,config,{agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});
  broker.installRoomSupport();
  const codex=store.register(registration('codex','worker',{cwd:f.input.cwd})),target=store.placeholder('agy',f.input.cwd);
  const room=store.rooms.create([codex.id,target.id]),member=store.rooms.membership(room.id,target.id)!;
  const send=(callId:string)=>store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:codex.id,
    callId,body:'工作 '+callId,addressees:[{peerId:target.id,replyRequired:false}]}).message;
  const complete=()=>f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  const opened=send('open');
  await broker.pump();await until(()=>f.count('session/prompt')===1);
  await complete();await until(()=>store.rooms.deliveryFor(opened.id,target.id)?.state==='contextObserved');
  const peer=store.peer(target.id),scope=roomNoticeScope(room.id,member.id,peer,store.endpoint(peer.id)?.epoch,store.bindings.current(peer.id)?.epoch);
  const replied=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:peer.id,callId:'awaiting-reply',
    body:'请答复',addressees:[{peerId:codex.id,replyRequired:true}]}).message;
  const repliedCopy=store.rooms.deliveryFor(replied.id,codex.id)!;
  assert.ok(store.rooms.transition(repliedCopy,'contextObserved'));
  const health=new DeliveryHealth(store),active=[
    {id:'reply-owed:'+repliedCopy.membershipId+':'+replied.id,kind:'room:reply_owed'},
    {id:'delivery-held',kind:'room:delivery_terminal'},
    {id:'recovery-blocked',kind:'room:delivery_terminal'},
  ];
  for(const notice of active)health.enqueue(room.id,peer.id,{...notice,message:'既有提醒 '+notice.id,
    state:'pending',tier:4,scope,consumesNoticeCredit:false});
  const cutoff=Date.now()-STALE_DELIVERY_AGE_MS,old=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,
    senderId:peer.id,callId:'old-outgoing',body:'禁止重带的发件原文',addressees:[{peerId:codex.id,replyRequired:false}]},cutoff-1).message;
  const copy=store.rooms.deliveryFor(old.id,codex.id)!;
  assert.ok(store.rooms.claim(copy,null,0));
  assert.ok(store.rooms.transition(copy,'unknown'));
  const overdueId='stale-delivery:'+old.id,ids=[...active.map(notice=>notice.id),overdueId];
  health.reconcileStaleDelivery(room.id,peer.id,scope,store.oldestOutgoing(peer.id,cutoff));
  await broker.pump();
  assert.equal(f.count('session/prompt'),1);
  for(const id of ids)assert.equal(health.noticeState(room.id,peer.id,id),'pending');
  const work=send('attach');
  await broker.pump();await until(()=>f.count('session/prompt')===2);
  const texts=()=>f.messages().filter(frame=>frame.method==='session/prompt').at(-1)!.params.prompt
    .filter((block:{type:string})=>block.type==='text').map((block:{text:string})=>block.text).join('\n');
  for(const notice of active)assert.ok(texts().includes('既有提醒 '+notice.id));
  assert.ok(texts().includes(old.id));assert.doesNotMatch(texts(),/禁止重带的发件原文/);
  for(const id of ids)assert.equal(health.noticeState(room.id,peer.id,id),'unknown');
  await complete();
  await until(()=>store.rooms.deliveryFor(work.id,target.id)?.state==='contextObserved');
  for(const id of ids)assert.equal(health.noticeState(room.id,peer.id,id),'submitted');
  const next=send('next');
  await broker.pump();await until(()=>f.count('session/prompt')===3);
  assert.doesNotMatch(texts(),/既有提醒|stale-delivery:/);
  await complete();
  await until(()=>store.rooms.deliveryFor(next.id,target.id)?.state==='contextObserved');
  assert.equal(store.rooms.deliveryFor(old.id,codex.id)?.attempts,1);
});

test('AGY 原生轮次结束后仍欠回复，通知原发件人一次且保留已核验原文',async t=>{
  const f=fixture(t,['normal']),store=new Store(':memory:'),agy=f.adapter();
  const broker=new Broker(store,{...DEFAULT_CONFIG,agyRooms:true,agyBinary:process.execPath,implicit:'never'},
    {agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});
  broker.installRoomSupport();
  const sender=store.register(registration('codex','waiting',{cwd:f.input.cwd})),target=store.placeholder('agy',f.input.cwd);
  const room=store.rooms.create([sender.id,target.id]);
  const original=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'owed-native',
    body:'请给出结论',addressees:[{peerId:target.id,replyRequired:true}]}).message;
  await broker.pump();
  await until(()=>store.rooms.deliveryFor(original.id,target.id)?.state==='contextObserved');
  const notices=()=>store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,sender.id))?.notices.filter(notice=>notice.kind==='room:reply_owed')??[];
  assert.equal(notices().length,1);assert.match(notices()[0]!.message,new RegExp(original.id));
  await broker.pump();assert.equal(notices().length,1);assert.equal(f.count('session/prompt'),1);
});

test('AGY 的家族节可能已随取消轮次写入，切回原家族后下一封实际来信显式覆盖',async t=>{
  const f=fixture(t,['cancel-second']),store=new Store(':memory:'),agy=f.adapter();
  const config={...DEFAULT_CONFIG,agyRooms:true,agyBinary:process.execPath,implicit:'never' as const};
  const broker=new Broker(store,config,{agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});
  broker.installRoomSupport({MEMBER_RULES_REVISION:'mr:wire-fixture',composeMemberRules:(_host,family)=>'shared; family='+family,
    familySection:family=>'family section='+family});
  const codex=store.register(registration('codex','sender',{cwd:f.input.cwd})),target=store.placeholder('agy',f.input.cwd);
  const room=store.rooms.create([codex.id,target.id]);
  const work=async(callId:string,state:RoomDelivery['state'])=>{
    const original=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:codex.id,callId,body:callId,
      addressees:[{peerId:target.id,replyRequired:false}]}).message;
    await broker.pump();
    await until(()=>store.rooms.deliveryFor(original.id,target.id)?.state===state);
    return original;
  };
  const switchModel=async(model:string)=>{await agy.setProfile(store.peer(target.id),store.endpoint(target.id)!,{model},()=>{});};
  await work('first work','contextObserved');
  await switchModel('gpt-6.2-sol');
  const cancelled=await work('cancelled work','unknown');
  await switchModel('gemini-2.5-pro');
  await broker.pump();
  assert.equal(f.count('session/prompt'),2);
  await work('next work','contextObserved');
  const prompts=f.messages().filter(entry=>entry.method==='session/prompt').map(entry=>entry.params.prompt);
  assert.equal(prompts.length,3);
  assert.match(prompts[0][0].text,/shared; family=gemini/);
  assert.match(prompts[1][0].text,/family section=gpt/);
  assert.match(prompts[2][0].text,/family section=gemini/);
  assert.equal(store.rooms.deliveryFor(cancelled.id,target.id)?.state,'unknown');
  assert.doesNotMatch(JSON.stringify(prompts[2]),/cancelled work/);
});

test('AGY 压缩和原文独立，下一封工作提示补回全文、CURRENT 和可重读的信件 ID',async t=>{
  const f=fixture(t,['compact-idle']),store=new Store(':memory:'),agy=f.adapter();
  const open=agy.openOwned.bind(agy);
  t.mock.method(agy,'openOwned',(input:AgyOpenInput)=>open({...input,env:isolatedAgyEnv(f.input.cwd)}));
  const config={...DEFAULT_CONFIG,agyRooms:true,agyBinary:process.execPath,implicit:'never' as const};
  const broker=new Broker(store,config,{agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});
  broker.installRoomSupport({MEMBER_RULES_REVISION:'mr:compact',composeMemberRules:()=> 'AGY FULL RULES',familySection:()=>''});
  const sender=store.register(registration('codex','sender',{cwd:f.input.cwd})),member=store.placeholder('agy',f.input.cwd);
  const room=store.rooms.create([sender.id,member.id]);
  const work=async(body:string)=>{
    const original=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:body,body,
      addressees:[{peerId:member.id,replyRequired:false}]}).message;
    await broker.pump();
    await until(()=>store.rooms.deliveryFor(original.id,member.id)?.state==='contextObserved');
    return original;
  };
  const first=await work('首次原文不可重发');
  await until(()=>f.count('session/prompt')===2&&store.setting<{state:string}>('agyRoomStatus:'+member.id)?.state==='ready');
  const current=path.join(path.dirname(f.input.cwd),'AGY-CURRENT.md'),sessionId=store.peer(member.id).sessionId!;
  await broker.dispatch('checkpoint',{actor:{host:'agy',memberId:member.id,sessionId,callId:'checkpoint'},input:{action:'set',path:current}});
  await work('压缩后的新任务');
  await work('已恢复的后续任务');
  const prompts=f.messages().filter(value=>value.method==='session/prompt').map(value=>value.params.prompt);
  assert.equal(prompts.length,4);
  assert.deepEqual(prompts[1],[{type:'text',text:'/compact'}]);
  const recovery=prompts[2][0].text;
  assert.match(recovery,/AGY FULL RULES/);
  assert.ok(recovery.includes(JSON.stringify(current)));
  assert.ok(recovery.includes(first.id));
  assert.doesNotMatch(JSON.stringify(prompts[2]),/首次原文不可重发/);
  assert.doesNotMatch(JSON.stringify(prompts[3]),/AGY FULL RULES|nxbridge recovery facts/);
  assert.equal(store.rooms.deliveryFor(first.id,member.id)?.attempts,1);
  assert.equal(f.count('session/new'),1);
});

test('Codex 通过成员设置操作核验同一个 AGY 会话的生效设置',async t=>{
  const f=fixture(t,['normal']),adapter=f.adapter(),{broker,store,x}=brokerFixture(t);
  Object.assign((broker as unknown as {adapters:object}).adapters,{agy:adapter});
  const agy=store.placeholder('agy',f.input.cwd),room=store.rooms.create([x.id,agy.id]);
  const member=store.rooms.membership(room.id,agy.id)!;
  const {route}=await adapter.openOwned({...f.input,scope:{roomId:room.id,memberId:agy.id,membershipId:member.id}});
  store.updatePeer(agy.id,{sessionId:route.sessionId,state:'ready'});
  store.saveEndpoint({peerId:agy.id,mode:'agy-acp',epoch:route.generation,runtimeId:route.generation,address:'agy:'+route.generation,
    pid:null,procStart:null,seenAt:Date.now(),active:true});
  const selector={actor:{host:'codex' as const,sessionId:x.sessionId!,callId:'更改成员设置'},target_member_id:agy.id};
  try{
    const result=await broker.dispatch('partner.profile',{...selector,action:'set',model:'Gemini B',effort:'High'}) as {
      status:string;delivery_held:boolean;effective:{model:string;effort:string};member_id:string;session_id:string;
    };
    assert.equal(result.member_id,agy.id);
    assert.equal(result.session_id,route.sessionId);
    assert.equal(result.status,'applied');
    assert.equal(result.delivery_held,false);
    assert.deepEqual(result.effective,{model:'gemini-b',effort:'high'});
    assert.equal(f.count('session/set_config_option'),2);
    const failed=await broker.dispatch('partner.profile',{...selector,action:'set',model:'gemini-a',effort:'没有此选项'}) as typeof result;
    assert.equal(failed.status,'failed');
    assert.equal(failed.delivery_held,true);
    assert.deepEqual(failed.effective,{model:'gemini-a',effort:'high'});
  }finally{await adapter.closeOwned(route);}
});

test('已就绪的旧配对保持原名单，明确加入 Gemini 后只用新的可唤醒原文启动',async t=>{
  const f=roomFixture(t,['normal']),p=f.pair('first');
  const old=f.store.accept(p.pair,p.x,'旧双人消息','old');
  for(const peer of [p.x,p.c])f.store.saveEndpoint({...f.store.endpoint(peer.id)!,roomCapability:1,neutralRulesCapability:1});
  for(let i=0;i<3;i++)f.runtime.poll();
  assert.equal(f.store.rooms.room(p.pair.id)?.kind,'pair');
  assert.equal(f.store.rooms.members(p.pair.id).length,2);
  const agy=f.promote(p);
  assert.ok(agy);assert.equal(f.wires.length,0);
  assert.deepEqual(f.store.rooms.deliveryFor(old.id,agy.peerId),undefined);
  const quiet=f.send(p.x,p.pair.id,'quiet','progress');
  f.runtime.poll();assert.equal(f.wires.length,0);
  const work=f.send(p.x,p.pair.id,'work');
  for(let i=0;i<5;i++)f.runtime.poll();
  assert.equal(f.store.rooms.members(p.pair.id).length,3);
  await until(()=>f.store.rooms.deliveryFor(work.id,agy.peerId)?.state==='contextObserved');
  assert.equal(f.store.rooms.deliveryFor(quiet.id,agy.peerId)?.state,'contextObserved');
  assert.equal(f.wires.length,1);assert.equal(f.count('session/prompt'),1);
  const prompt=f.messages().find(message=>message.method==='session/prompt')!;
  assert.deepEqual(prompt.params.prompt.map((item:{text:string})=>item.text),[quiet.body,work.body]);
  f.config.agyRooms=false;f.runtime.poll();
  await until(()=>f.wires[0]!.closed);
  assert.equal(f.store.rooms.membership(p.pair.id,agy.peerId)?.id,agy.id);
  assert.equal(f.runtime.status(p.pair.id)?.state,'disabled');
});

test('最新用户转达先投递，旧任务只复述已观察的新状态，原文各自只领取一次',async t=>{
  const contexts:ReturnType<typeof agyTaskContext>[]=[],origins:string[]=[];
  let store!:Store;
  const f=roomFixture(t,['normal'],{
    authorizeOrigin:(message,actor)=>({peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}),
    render:async(open,batch)=>{
      contexts.push(agyTaskContext(store,open.route,batch));origins.push(batch[0]!.message.senderId);
      return{content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length};
    },
  });
  store=f.store;
  const pair=f.pair('latest'),agy=f.promote(pair),older=f.send(pair.x,pair.pair.id,'old-work'),
    latest=f.send(pair.c,pair.pair.id,'latest-user-state','operator');
  f.runtime.poll();
  await until(()=>store.rooms.deliveryFor(latest.id,agy.peerId)?.state==='contextObserved');
  assert.equal(store.rooms.deliveryFor(older.id,agy.peerId)?.attempts,0);
  assert.equal(store.rooms.deliveryFor(older.id,agy.peerId)?.state,'accepted');
  f.runtime.poll();
  await until(()=>store.rooms.deliveryFor(older.id,agy.peerId)?.state==='contextObserved');
  assert.deepEqual(origins,[pair.c.id,pair.x.id]);
  assert.deepEqual(contexts[0]!.observed,[]);
  assert.equal(contexts[1]!.newerThan,older.id.slice(0,8));
  assert.deepEqual(contexts[1]!.observed.map(message=>message.message_id),[latest.id.slice(0,8)]);
  assert.equal(contexts[1]!.observed[0]!.intent,'operator');
  for(const message of [older,latest])assert.equal(store.rooms.deliveryFor(message.id,agy.peerId)?.attempts,1);
  assert.equal(f.count('session/prompt'),2);
});

test('较新的同话题记录不会挤掉最新用户转达，历史上下文不生成新领件',async t=>{
  const f=roomFixture(t,[]),pair=f.pair('context-cap'),agy=f.promote(pair),first=f.send(pair.x,pair.pair.id,'old');
  const op=f.send(pair.c,pair.pair.id,'new-op','operator');
  const topic=randomUUID();
  const newer=[op,...Array.from({length:5},(_,index)=>f.store.rooms.accept({roomId:pair.pair.id,
    expectedRevision:f.store.rooms.room(pair.pair.id)!.revision,senderId:pair.c.id,callId:'follow-'+index,
    body:'后续状态 '+index,inReplyTo:first.id,topic:{id:topic,expectedRevision:f.store.rooms.topics.topic(topic)?.revision},addressees:[]}).message)];
  for(const message of newer){
    const copy=f.store.rooms.deliveryFor(message.id,agy.peerId)!;
    assert.equal(f.store.rooms.claim(copy,'observed-context',copy.attempts),true);
    f.store.rooms.transition(copy,'contextObserved');
  }
  const route={roomId:pair.pair.id,memberId:agy.peerId,membershipId:agy.id,generation:'context',sessionId:'context'};
  const context=agyTaskContext(f.store,route,[{message:first,delivery:f.store.rooms.deliveryFor(first.id,agy.peerId)!}]);
  assert.equal(context.observed.length,4);assert.equal(context.operator,op.id.slice(0,8));
  assert.ok(context.observed.some(message=>message.message_id===op.id.slice(0,8)));
  assert.deepEqual(context.observed.map(message=>message.message_id),[op,...newer.slice(-3)].map(message=>message.id.slice(0,8)));
  assert.equal(f.store.rooms.deliveryFor(first.id,agy.peerId)?.attempts,0);
  assert.equal(f.wires.length,0);
});

test('不同用户来源的新任务只给待处理定位，不预读正文或提前领取',async t=>{
  const contexts:ReturnType<typeof agyTaskContext>[]=[],batches:string[][]=[];
  let store!:Store;
  const f=roomFixture(t,['normal'],{
    authorizeOrigin:(message,actor)=>({peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}),
    render:async(open,batch)=>{
      contexts.push(agyTaskContext(store,open.route,batch));batches.push(batch.map(item=>item.message.id));
      return{content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length};
    },
  });store=f.store;
  const pair=f.pair('pending'),agy=f.promote(pair),first=f.send(pair.x,pair.pair.id,'first');
  const newer=store.rooms.accept({roomId:pair.pair.id,expectedRevision:store.rooms.room(pair.pair.id)!.revision,
    senderId:pair.c.id,callId:'newer',body:'独立用户任务',inReplyTo:first.id,topic:{id:randomUUID()},addressees:[]}).message;
  f.runtime.rememberOrigin(newer,{host:pair.c.host,sessionId:pair.c.sessionId!,memberId:pair.c.id,callId:'newer'});
  f.runtime.poll();await until(()=>store.rooms.deliveryFor(first.id,agy.peerId)?.state==='contextObserved');
  assert.deepEqual(batches,[[first.id]]);
  assert.deepEqual(contexts[0]!.observed,[]);
  assert.match(contexts[0]!.line!,new RegExp(newer.id.slice(0,8)));
  assert.doesNotMatch(JSON.stringify(contexts),/独立用户任务/);
  assert.equal(store.rooms.deliveryFor(newer.id,agy.peerId)?.state,'accepted');
  assert.equal(store.rooms.deliveryFor(newer.id,agy.peerId)?.attempts,0);
});

test('异步渲染期间到达的用户转达先于旧任务，旧渲染不认领或退避',async t=>{
  const entered=pendingValue<true>(),release=pendingValue<true>();let calls=0;
  const f=roomFixture(t,['normal'],{render:async(_open,batch)=>{
    if(++calls===1){entered.resolve(true);await release.promise;}
    return{content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length};
  }}),pair=f.pair('render-op'),agy=f.promote(pair),old=f.send(pair.x,pair.pair.id,'old');
  f.runtime.poll();await entered.promise;
  const latest=f.send(pair.c,pair.pair.id,'current','operator');release.resolve(true);
  await until(()=>f.runtime.handoffReady());
  assert.equal(f.count('session/prompt'),0);assert.equal(f.runtime.status(pair.pair.id)?.nextAt,undefined);
  assert.equal(f.store.rooms.deliveryFor(old.id,agy.peerId)?.attempts,0);
  f.runtime.poll();await until(()=>f.store.rooms.deliveryFor(latest.id,agy.peerId)?.state==='contextObserved');
  assert.equal(f.store.rooms.deliveryFor(old.id,agy.peerId)?.attempts,0);
  assert.equal(f.count('session/prompt'),1);
});

test('异步渲染期间开始排空不会产生投递失败或退避，解除后原任务立即可领',async t=>{
  const entered=pendingValue<true>(),release=pendingValue<true>();let calls=0;
  const f=roomFixture(t,['normal'],{render:async(_open,batch)=>{
    if(++calls===1){entered.resolve(true);await release.promise;}
    return{content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length};
  }}),pair=f.pair('render-drain'),agy=f.promote(pair),work=f.send(pair.x,pair.pair.id,'work');
  f.runtime.poll();await entered.promise;
  f.runtime.drain(true);release.resolve(true);
  await until(()=>f.runtime.handoffReady());
  assert.equal(f.count('session/prompt'),0);
  assert.equal(f.runtime.status(pair.pair.id)?.code,undefined);
  assert.equal(f.runtime.status(pair.pair.id)?.nextAt,undefined);
  assert.equal(f.store.rooms.deliveryFor(work.id,agy.peerId)?.attempts,0);
  f.runtime.drain(false);f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(work.id,agy.peerId)?.state==='contextObserved');
  assert.equal(f.count('session/prompt'),1);
});

test('排空期间保留当前原生用户答复，新任务保持待领，解除后继续原会话',async t=>{
  const shown=pendingValue<Parameters<NonNullable<AgyRoomPorts['nativeUser']>['present']>[0]>(),
    decision=pendingValue<{kind:'permission';outcome:'selected';optionId:string}>();
  const f=roomFixture(t,['native'],{
    authorizeOrigin:(message,actor)=>({peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}),
    nativeUser:{present:input=>{shown.resolve(input);return decision.promise;}},
  }),pair=f.pair('drain'),agy=f.promote(pair),first=f.send(pair.x,pair.pair.id,'active');
  f.runtime.poll();await shown.promise;
  const sessionId=f.store.peer(agy.peerId).sessionId;
  f.runtime.drain(true);
  const next=f.send(pair.x,pair.pair.id,'queued');f.runtime.poll();
  assert.equal(f.runtime.handoffReady(),false);
  decision.resolve({kind:'permission',outcome:'selected',optionId:'once'});
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='contextObserved');
  await until(()=>f.runtime.handoffReady());
  assert.equal(f.count('session/prompt'),1);
  assert.equal(f.store.rooms.deliveryFor(next.id,agy.peerId)?.state,'accepted');
  f.runtime.drain(false);f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(next.id,agy.peerId)?.state==='contextObserved');
  assert.equal(f.store.peer(agy.peerId).sessionId,sessionId);
  assert.equal(f.count('session/prompt'),2);
});

test('原生权限停在发起用户窗口时，另一房间继续投递；旧窗口的决定不会提交',async t=>{
  const shown=pendingValue<Parameters<NonNullable<AgyRoomPorts['nativeUser']>['present']>[0]>();
  const decision=pendingValue<{kind:'permission';outcome:'selected';optionId:string}>();
  const ports:Partial<AgyRoomPorts>={
    authorizeOrigin:(message,actor)=>({peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}),
    nativeUser:{present:input=>{shown.resolve(input);return decision.promise;}},
  };
  const f=roomFixture(t,['native','normal'],ports),a=f.pair('a'),agyA=f.promote(a);
  const workA=f.send(a.x,a.pair.id,'task-a');f.runtime.poll();
  const waiting=await shown.promise;
  assert.equal(waiting.origin.peerId,a.x.id);
  assert.equal(waiting.request.origin?.messageId,workA.id);
  assert.deepEqual(f.runtime.userOrigin(agyA.peerId),waiting.origin);
  assert.equal(f.runtime.userOrigin(a.x.id),undefined);
  assert.equal(f.runtime.status(a.pair.id)?.state,'waiting_user');
  assert.equal(f.runtime.handoffReady(),false);
  const b=f.pair('b'),agyB=f.promote(b),workB=f.send(b.x,b.pair.id,'task-b');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(workB.id,agyB.peerId)?.state==='contextObserved');
  assert.equal(f.store.rooms.deliveryFor(workA.id,agyA.peerId)?.state,'sending');
  const endpoint=f.store.endpoint(a.x.id)!;
  f.store.deactivate(a.x.id,endpoint.epoch);
  f.store.saveEndpoint({...endpoint,epoch:'new-window'});
  f.runtime.poll();
  decision.resolve({kind:'permission',outcome:'selected',optionId:'once'});
  await until(()=>f.store.rooms.deliveryFor(workA.id,agyA.peerId)?.state==='unknown');
  assert.equal(waiting.signal.aborted,true);
  assert.deepEqual(f.messages().filter(message=>message.id==='permission').map(message=>message.result),
    [{outcome:{outcome:'cancelled'}}]);
});

test('Gemini 原生取消只标记结果未知并通知发信者，不确认规则或自动重投',async t=>{
  let confirmed=0;
  const f=roomFixture(t,['cancelled'],{rulesSettled:(_route,_rules,observed)=>{if(observed)confirmed++;}}),pair=f.pair('cancel'),agy=f.promote(pair);
  const message=f.send(pair.x,pair.pair.id,'cancelled');f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(message.id,agy.peerId)?.state==='unknown');
  assert.equal(confirmed,0);
  assert.deepEqual(f.held.map(notice=>({id:notice.message.id,code:notice.code})),[{id:message.id,code:'agy_cancelled'}]);
  f.runtime.poll();await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(f.count('session/prompt'),1);
});

test('实际新来信才自动恢复一次，跨代次没有已核验的新轮次就不再次关闭',async t=>{
  const notices:unknown[]=[];
  const f=roomFixture(t,['invalid-stop','invalid-stop'],{recoveryBlocked:(sender,_route,code)=>notices.push({sender,code})});
  const p=f.pair('recover'),agy=f.promote(p);
  const due=()=>f.store.setSetting('agyRoomStatus:'+agy.peerId,{...f.runtime.status(p.pair.id),nextAt:0});
  const uncertain=f.send(p.x,p.pair.id,'uncertain');f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(uncertain.id,agy.peerId)?.state==='unknown');
  const sessionId=f.store.peer(agy.peerId).sessionId;
  assert.equal(f.runtime.status(p.pair.id)?.recoveryPossible,true);
  due();f.runtime.poll();
  const progress=f.send(p.x,p.pair.id,'progress','progress');f.runtime.poll();
  assert.equal(f.count('session/close'),0);
  assert.equal(f.store.rooms.deliveryFor(progress.id,agy.peerId)?.state,'accepted');
  const next=f.send(p.x,p.pair.id,'next');
  f.runtime.poll();f.runtime.poll();f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(next.id,agy.peerId)?.state==='unknown');
  const waiting=f.send(p.c,p.pair.id,'still queued');due();f.runtime.poll();f.runtime.poll();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.store.peer(agy.peerId).sessionId,sessionId);
  assert.equal(f.store.rooms.deliveryFor(uncertain.id,agy.peerId)?.state,'unknown');
  assert.equal(f.store.rooms.deliveryFor(waiting.id,agy.peerId)?.state,'accepted');
  assert.equal(f.runtime.status(p.pair.id)?.recoveryPossible,undefined);
  assert.equal(f.runtime.status(p.pair.id)?.nextAt,undefined);
  assert.deepEqual(notices,[{sender:p.c.id,code:'agy_recovery_already_used'}]);
  assert.equal(f.count('session/new'),1);
  assert.equal(f.count('session/resume'),1);
  assert.equal(f.count('session/close'),1);
  const prompts=f.messages().filter(message=>message.method==='session/prompt');
  assert.equal(prompts.length,2);
  assert.doesNotMatch(JSON.stringify(prompts[1]),/测试原文 uncertain/);
});

test('等待新来信时没有关闭能力，只通知一次并等待可信的恢复',async t=>{
  const notices:unknown[]=[];
  const f=roomFixture(t,['invalid-stop-no-close','normal'],{recoveryBlocked:(sender,_route,code)=>notices.push({sender,code})});
  const p=f.pair('unsupported'),agy=f.promote(p);
  const uncertain=f.send(p.x,p.pair.id,'uncertain');f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(uncertain.id,agy.peerId)?.state==='unknown');
  const sessionId=f.store.peer(agy.peerId).sessionId,next=f.send(p.c,p.pair.id,'next');
  f.runtime.poll();f.runtime.poll();
  assert.equal(f.runtime.status(p.pair.id)?.code,'agy_recovery_close_unsupported');
  assert.equal(f.runtime.status(p.pair.id)?.nextAt,undefined);
  assert.deepEqual(notices,[{sender:p.c.id,code:'agy_recovery_close_unsupported'}]);
  assert.equal(f.count('session/close'),0);
  assert.equal(f.store.rooms.deliveryFor(next.id,agy.peerId)?.state,'accepted');
  f.store.updatePeer(agy.peerId,{enabled:false});f.runtime.poll();
  await until(()=>f.wires[0]!.closed);
  f.store.updatePeer(agy.peerId,{enabled:true});
  await until(()=>{
    f.runtime.poll();
    return f.store.rooms.deliveryFor(next.id,agy.peerId)?.state==='contextObserved';
  });
  assert.equal(f.store.peer(agy.peerId).sessionId,sessionId);
  assert.equal(f.store.rooms.deliveryFor(uncertain.id,agy.peerId)?.state,'unknown');
  assert.equal(f.count('session/resume'),1);
  assert.equal(notices.length,1);
});

test('明确拒绝恢复关闭时保留现有连接和新来信，只通知一个当前成员一次',async t=>{
  const notices:string[]=[],f=roomFixture(t,['invalid-stop-rejected-close'],{recoveryBlocked:sender=>notices.push(sender)});
  const p=f.pair('reset-fails'),agy=f.promote(p),uncertain=f.send(p.x,p.pair.id,'original');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(uncertain.id,agy.peerId)?.state==='unknown');
  f.store.setSetting('agyRoomStatus:'+agy.peerId,{...f.runtime.status(p.pair.id),nextAt:0});
  const next=f.send(p.c,p.pair.id,'next');f.send(p.x,p.pair.id,'also queued');f.runtime.poll();
  await until(()=>f.runtime.status(p.pair.id)?.code==='agy_recovery_close_unverified');
  for(let n=0;n<4;n++)f.runtime.poll();
  await new Promise(resolve=>setImmediate(resolve));
  const status=f.runtime.status(p.pair.id);
  assert.equal(status?.state,'held');
  assert.equal(status?.nextAt,undefined);
  assert.deepEqual(notices,[p.c.id]);
  assert.equal(f.wires[0]!.closed,false);
  assert.equal(f.store.rooms.deliveryFor(next.id,agy.peerId)?.state,'accepted');
  assert.equal(f.count('session/close'),1);
  assert.equal(f.count('session/prompt'),1);
  f.store.rooms.leave(p.pair.id,p.c.id);
  await f.wires[0]!.notify('_fixture/late_permission',{});
  await until(()=>f.messages().some(message=>message.id==='permission'&&message.result)&&
    f.runtime.status(p.pair.id)?.code==='agy_recovery_close_unverified');
  f.runtime.poll();
  assert.deepEqual(notices,[p.c.id]);
});

test('恢复关闭期间暂停房间，关闭回执不启动后继会话，恢复房间后才投递',async t=>{
  const f=roomFixture(t,['invalid-stop-pause-close','normal']),p=f.pair('pause-reset'),agy=f.promote(p);
  const original=f.send(p.x,p.pair.id,'unknown');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(original.id,agy.peerId)?.state==='unknown');
  f.store.setSetting('agyRoomStatus:'+agy.peerId,{...f.runtime.status(p.pair.id),nextAt:0});
  const next=f.send(p.c,p.pair.id,'new');f.runtime.poll();
  await until(()=>f.count('session/close')===1);
  assert.equal(f.runtime.status(p.pair.id)?.code,'agy_recovery_resetting');
  f.store.rooms.setPaused(p.pair.id,true);f.runtime.poll();
  await f.wires[0]!.notify('_fixture/complete_close',{});
  await until(()=>f.runtime.status(p.pair.id)?.state==='offline');
  assert.equal(f.wires.length,1);
  assert.equal(f.store.rooms.deliveryFor(next.id,agy.peerId)?.state,'accepted');
  f.store.rooms.setPaused(p.pair.id,false);
  await until(()=>{
    f.runtime.poll();
    return f.store.rooms.deliveryFor(next.id,agy.peerId)?.state==='contextObserved';
  });
  assert.equal(f.count('session/resume'),1);
  assert.equal(f.store.rooms.deliveryFor(original.id,agy.peerId)?.state,'unknown');
});

test('有未结算工具的未知轮次只通知等待，不关闭，工具结束后恢复原会话',async t=>{
  const notices:string[]=[],f=roomFixture(t,['invalid-stop-active','normal'],{recoveryBlocked:(_sender,_route,code)=>notices.push(code)});
  const p=f.pair('tool-block'),agy=f.promote(p),first=f.send(p.x,p.pair.id,'first');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='unknown');
  assert.equal(f.runtime.status(p.pair.id)?.recoveryPossible,undefined);
  const sessionId=f.store.peer(agy.peerId).sessionId,next=f.send(p.c,p.pair.id,'next');
  f.runtime.poll();f.runtime.poll();
  assert.equal(f.runtime.status(p.pair.id)?.code,'agy_recovery_active_tools');
  assert.equal(f.runtime.status(p.pair.id)?.nextAt,undefined);
  assert.deepEqual(notices,['agy_recovery_active_tools']);
  assert.equal(f.count('session/close'),0);
  await f.wires[0]!.notify('_fixture/complete_tool',{});
  await until(()=>{
    f.runtime.poll();
    return f.store.rooms.deliveryFor(next.id,agy.peerId)?.state==='contextObserved';
  });
  assert.equal(f.store.peer(agy.peerId).sessionId,sessionId);
  assert.equal(f.count('session/close'),1);
  assert.equal(f.count('session/resume'),1);
  assert.deepEqual(notices,['agy_recovery_active_tools']);
});

test('模型设置请求没有原生回执时说明等待原因，只通知一次且不自动关闭',async t=>{
  let endpoint:Endpoint|undefined;
  const notices:string[]=[],f=roomFixture(t,['normal'],{
    registered:(open,peer)=>{endpoint={peerId:peer.id,epoch:open.route.generation,mode:'agy-acp',address:'',runtimeId:open.route.generation,
      pid:null,procStart:null,seenAt:Date.now(),active:true};},
    recoveryBlocked:(_sender,_route,code)=>notices.push(code),
  });
  const p=f.pair('conf-timeout'),agy=f.promote(p),first=f.send(p.x,p.pair.id,'first');f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='contextObserved'&&f.runtime.status(p.pair.id)?.state==='ready');
  const wire=f.wires[0]!,request=wire.request.bind(wire);
  t.mock.method(wire,'request',(method:string,params:unknown,timeout?:number,onResponse?:(result:unknown)=>void)=>
    method==='session/set_config_option'?{written:Promise.resolve(),response:Promise.reject(new DeliveryError('agy_rpc_timeout','未收到原生回执',true))}:
      request(method,params,timeout,onResponse));
  await assert.rejects(f.adapter.setProfile(f.store.peer(agy.peerId),endpoint!,{model:'gemini-b'},()=>{}),{code:'agy_rpc_timeout'});
  const next=f.send(p.c,p.pair.id,'waiting');f.runtime.poll();f.runtime.poll();
  assert.equal(f.runtime.status(p.pair.id)?.code,'agy_recovery_config_unverified');
  assert.equal(f.runtime.status(p.pair.id)?.nextAt,undefined);
  assert.deepEqual(notices,['agy_recovery_config_unverified']);
  assert.equal(f.store.rooms.deliveryFor(next.id,agy.peerId)?.state,'accepted');
  assert.equal(f.count('session/close'),0);
  await wire.notify('_fixture/late_permission',{});
  await until(()=>f.messages().some(frame=>frame.id==='permission'&&frame.result)&&
    f.runtime.status(p.pair.id)?.code==='agy_recovery_config_unverified');
  f.runtime.poll();
  assert.deepEqual(notices,['agy_recovery_config_unverified']);
});

for(const provider of [false,true])test(provider?'配额拒绝后同一连接按退避处理新来信，不重投未知原文':'明确协议拒绝后按退避安全重试原文，不消耗会话重置机会',async t=>{
  const f=roomFixture(t,[provider?'quota-first':'invalid-first']),p=f.pair('provider-retry'),agy=f.promote(p),first=f.send(p.x,p.pair.id,'first');
  const began=Date.now();f.runtime.poll();
  await until(()=>!!f.runtime.status(p.pair.id)?.nextAt);
  const status=f.runtime.status(p.pair.id)!;
  assert.equal(status.state,'ready');
  assert.equal(status.code,provider?'agy_quota':'agy_rpc_-32602');
  assert.ok(status.nextAt!>=began+(provider?120000:5000));
  assert.match(status.status_text!.en,/auto-retry/);
  assert.equal(f.store.rooms.deliveryFor(first.id,agy.peerId)?.state,provider?'unknown':'accepted');
  assert.equal(f.held.length,provider?1:0);
  const work=provider?f.send(p.c,p.pair.id,'new work'):first;
  f.runtime.poll();
  assert.equal(f.count('session/prompt'),1);
  f.store.setSetting('agyRoomStatus:'+agy.peerId,{...status,nextAt:0});
  await until(()=>{
    f.runtime.poll();
    return f.store.rooms.deliveryFor(work.id,agy.peerId)?.state==='contextObserved';
  });
  assert.equal(f.wires.length,1);
  assert.equal(f.count('session/prompt'),2);
  assert.equal(f.count('session/close'),0);
  if(provider){
    assert.equal(f.store.rooms.deliveryFor(first.id,agy.peerId)?.state,'unknown');
    assert.doesNotMatch(JSON.stringify(f.messages().filter(frame=>frame.method==='session/prompt')[1]),/测试原文 first/);
  }
});

test('身份拒绝和额度报错分别保留原文，只为已尝试收件人结算一次结果',async t=>{
  const confirmed:string[]=[];
  const f=roomFixture(t,['quota-prompt','refusal','auth-open'],{rulesSettled:(route,_rules,observed)=>{if(observed)confirmed.push(route.roomId);}}),q=f.pair('q'),agyQ=f.promote(q);
  const copyOne=f.send(q.x,q.pair.id,'one'),copyTwo=f.send(q.c,q.pair.id,'two');f.runtime.poll();
  await until(()=>f.held.length===2);
  assert.equal(f.count('session/prompt'),1);
  for(const message of [copyOne,copyTwo]){
    assert.equal(f.store.rooms.deliveryFor(message.id,agyQ.peerId)?.state,'unknown');
    assert.equal(f.held.filter(notice=>notice.message.id===message.id&&notice.code==='agy_quota').length,1);
  }
  const later=f.send(q.x,q.pair.id,'later');f.runtime.poll();
  assert.equal(f.store.rooms.deliveryFor(later.id,agyQ.peerId)?.state,'accepted');
  assert.equal(f.runtime.status(q.pair.id)?.code,'agy_quota');
  const r=f.pair('r'),agyR=f.promote(r),refused=f.send(r.x,r.pair.id,'refused');f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(refused.id,agyR.peerId)?.state==='refused');
  assert.deepEqual(confirmed,[],'拒绝或结果未知不能确认房间规则已进入上下文');
  assert.equal(f.held.filter(notice=>notice.message.id===refused.id).length,1);
  const login=f.pair('l'),agyL=f.promote(login),unsent=f.send(login.x,login.pair.id,'pending');f.runtime.poll();
  await until(()=>f.runtime.status(login.pair.id)?.code==='agy_login_required');
  assert.equal(f.store.rooms.deliveryFor(unsent.id,agyL.peerId)?.attempts,0);
  assert.equal(f.store.rooms.deliveryFor(unsent.id,agyL.peerId)?.state,'accepted');
  f.runtime.poll();assert.equal(f.count('session/prompt'),2);
});

test('AGY MCP 凭证只能由已打开且仍在本次原生进程父链的工具进程使用',async t=>{
  let token:string|undefined;
  const f=roomFixture(t,['normal'],{mcpServers:(_scope,secret)=>{
    token=secret;return[{name:'nxbridge',command:process.execPath,args:[],env:[]}];
  }}),p=f.pair('auth'),agy=f.promote(p),work=f.send(p.x,p.pair.id,'auth');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(work.id,agy.peerId)?.state==='contextObserved');
  const pid=f.messages().find(message=>message.mockBridgePid)!.mockBridgePid as number;
  const identity=await processIdentity(pid);
  const verified=await f.runtime.mcpIdentity(token!,pid,identity.startedAt);
  assert.equal(verified.actor.memberId,agy.peerId);
  assert.equal(verified.route.membershipId,agy.id);
  await assert.rejects(f.runtime.mcpIdentity(token!,pid,'previous-epoch'),{code:'agy_mcp_unverified'});
  await assert.rejects(f.runtime.mcpIdentity('wrong-credential',pid,identity.startedAt),{code:'agy_room_changed'});
  const unrelated=await processIdentity(process.pid);
  await assert.rejects(f.runtime.mcpIdentity(token!,unrelated.pid,unrelated.startedAt),{code:'agy_mcp_unverified'});
  f.store.rooms.leave(p.pair.id,agy.peerId);f.runtime.poll();
  await assert.rejects(f.runtime.mcpIdentity(token!,pid,identity.startedAt),{code:'agy_room_changed'});
});

test('持久领取后到写入 ACP 前切换开关，明确结算未提交，只允许已核验的后续原文启动',async t=>{
  const f=fixture(t,['normal']),adapter=f.adapter(),{route}=await adapter.openOwned(f.input);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer;
  const receipts:AgyPromptReceipt[]=[];
  await assert.rejects(adapter.sendOwned(route,prompt(receipts,()=>{
    adapter.setEnabled(peer,undefined,false);
    return true;
  })),{code:'agy_submit_fenced'});
  assert.deepEqual(receipts,[{state:'not_submitted',code:'agy_submit_fenced'}]);
  assert.equal(f.count('session/prompt'),0);
  adapter.setEnabled(peer,undefined,true);
  await adapter.sendOwned(route,prompt([]));
  assert.equal(f.count('session/prompt'),1);
  await adapter.closeOwned(route);
});

test('原生会话标识已落盘而成员尚未登记时，重启接续该会话，不创建影子会话',async t=>{
  const f=roomFixture(t,['normal','normal']),p=f.pair('resume'),member=f.promote(p);
  const scope={roomId:p.pair.id,memberId:member.peerId,membershipId:member.id};
  const first=await f.adapter.openOwned({...f.input,scope});
  assert.equal(f.store.peer(member.peerId).sessionId,null);
  await f.adapter.closeOwned(first.route);
  const newWork=f.send(p.x,p.pair.id,'resume');f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(newWork.id,member.peerId)?.state==='contextObserved');
  assert.equal(f.store.peer(member.peerId).sessionId,first.route.sessionId);
  assert.equal(f.count('session/new'),1);
  assert.equal(f.count('session/resume'),1);
  assert.equal(f.count('session/prompt'),1);
});

for(const clean of [true,false]){
  test(clean?'协调器干净停止后新进程按同一会话加载并继续投递':'协调器重启后核验加载原会话，新的来信可投递且未知原文不重放',async t=>{
    const f=fixture(t,[clean?'normal':'prompt-lost','load-only']),db=path.join(f.input.cwd,'broker.db');
    const routes:Parameters<AgyRoomPorts['render']>[0]['route'][]=[];
    const boot=()=>{
      const store=Store.openBroker(db),adapter=f.adapter();
      store.recover();
      const runtime=new AgyRoomRuntime(store,{...DEFAULT_CONFIG,agyBinary:process.execPath},adapter,{
        shouldWake:()=>true,wake:()=>{},
        render:async(open,originals)=>{
          routes.push(open.route);
          return{content:originals.map(item=>({type:'text',text:item.message.body})),count:originals.length};
        },
      });
      adapter.bindRoomEvents(runtime.events);
      f.beforeCleanup(async()=>{try{await runtime.stop();}finally{store.close();}});
      return{store,runtime};
    };
    const first=boot(),a=first.store.register(registration('codex','steady-a',{cwd:f.input.cwd})),
      b=first.store.register(registration('codex','steady-b',{cwd:f.input.cwd})),
      c=first.store.register(registration('codex','steady-c',{cwd:f.input.cwd})),
      gemini=first.store.placeholder('agy',f.input.cwd);
    const room=first.store.rooms.create([a.id,b.id,c.id,gemini.id]);
    first.runtime.poll();
    const agy=first.store.rooms.membership(room.id,gemini.id)!;
    assert.equal(first.store.rooms.members(room.id).length,4);
    const send=(store:Store,callId:string)=>store.rooms.accept({roomId:room.id,senderId:a.id,callId,
      expectedRevision:store.rooms.room(room.id)!.revision,body:'保留原文 '+callId,addressees:[]}).message;
    const original=send(first.store,'one');
    first.runtime.poll();
    await until(()=>first.store.rooms.deliveryFor(original.id,agy.peerId)?.state===(clean?'contextObserved':'unknown'));
    await first.runtime.stop();
    first.store.close();
    const second=boot();
    second.runtime.poll();assert.equal(f.wires.length,1);
    const nextAt=second.runtime.status(room.id)?.nextAt;
    if(nextAt!==undefined)await delay(Math.max(0,nextAt-Date.now()+1));
    const next=send(second.store,'two');second.runtime.poll();
    await until(()=>second.store.rooms.deliveryFor(next.id,agy.peerId)?.state==='contextObserved');
    assert.notEqual(routes[1]!.generation,routes[0]!.generation);
    assert.equal(routes[1]!.sessionId,routes[0]!.sessionId);
    assert.equal(second.store.rooms.deliveryFor(original.id,agy.peerId)?.state,clean?'contextObserved':'unknown');
    assert.equal(f.count('session/prompt'),2);
    assert.equal(f.count('session/new'),1);
    assert.equal(f.count('session/load'),1);
  });
}
