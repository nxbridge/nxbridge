import assert from 'node:assert/strict';
import {chmodSync,copyFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {runAgyHook} from '../integration/hooks/agy-hook.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {processIdentity} from '../process/process.js';
import type {AgyOpenInput} from '../hosts/agy/contracts.js';
import {openAgyStdio,type AgyStdio} from '../hosts/agy/stdio.js';
import type {AgyRoomRuntime,AgyRoomStatus} from '../broker/rooms/agy-runtime.js';
import {providerPauseFor,type AgyTurnFailure} from '../broker/rooms/agy-provider-state.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {recommendedProfile} from '../broker/profiles/frozen-profile.js';
import {formatStatus,formatGlobalStatus} from '../integration/mcp/presentation.js';
import {Store} from '../storage/store.js';
import type {BridgeConfig} from '../types.js';
import {registration} from './support/registration.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {temporaryDirectory} from './support/temporary.js';

const source=String.raw`
import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
const [log,control]=process.argv.slice(2),sid='saved-field-session';
const children=[];
const keep=child=>{children.push(child);return child;};
let model='gemini-a',promptId;
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n');
const options=()=>[{id:'model',category:'model',type:'select',currentValue:model,options:[{value:'gemini-a',name:'A'},{value:'gemini-b',name:'B'}]},
  {id:'thought_level',category:'thought_level',type:'select',currentValue:'high',options:[{value:'high',name:'High'}]}];
const update=(sessionUpdate,fields)=>send({method:'session/update',params:{sessionId:sid,update:{sessionUpdate,...fields}}});
let step=0;
function transcript(row){
  const root=path.join(process.env.HOME,'.gemini','antigravity-cli','brain',sid,'.system_generated','logs');
  mkdirSync(root,{recursive:true});appendFileSync(path.join(root,'transcript.jsonl'),JSON.stringify({step_index:++step,...row})+'\n');
}
createInterface({input:process.stdin}).on('close',()=>{for(const child of children)child.stdin?.end();}).on('line',line=>{
  const req=JSON.parse(line),reply=result=>send({id:req.id,result}),mode=JSON.parse(readFileSync(control,'utf8')).mode;
  appendFileSync(log,JSON.stringify({method:req.method,params:req.params,id:req.id,result:req.result,pid:process.pid})+'\n');
  if(req.method==='initialize'){reply({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{},...(mode==='no-close'?{}:{close:{}})}}});return;}
  if(['session/new','session/resume','session/load'].includes(req.method)){
    if(mode==='auth-after-new'){process.stderr.write('Authentication required\n');process.exit(7);}
    if(mode==='auth-open'||mode==='spend-open'){
      send({id:req.id,error:{code:-32000,data:{status:mode==='auth-open'?'UNAUTHENTICATED':'INSUFFICIENT_QUOTA'}}});return;
    }
    if(mode==='missing-session'&&req.method!=='session/new'){send({id:req.id,error:{code:-32602}});return;}
    reply({sessionId:sid,configOptions:options()});return;
  }
  if(req.method==='session/set_config_option'){
    if(mode==='profile-lost')return;
    if(mode==='profile-reject'){send({id:req.id,error:{code:-32602}});return;}
    if(req.params.configId==='model')model=req.params.value;
    reply({configOptions:options()});return;
  }
  if(req.method==='session/prompt'){
    promptId=req.id;
    if(mode==='busy'||mode==='no-close')return;
    const texts=req.params.prompt.filter(block=>block.type==='text').map(block=>block.text),content=texts.join('\n');
    if(mode==='notice-permissions'&&content.includes('group-health:')){
      send({id:'notice-permission',method:'session/request_permission',params:{sessionId:sid,
        toolCall:{toolCallId:'notice-tool',title:'尝试申请',status:'pending'},options:[{optionId:'allow',kind:'allow_once',name:'Allow'},{optionId:'reject',kind:'reject_once',name:'Reject'}]}});
      send({id:'notice-form',method:'elicitation/create',params:{sessionId:sid,mode:'form',message:'尝试询问',
        requestedSchema:{type:'object',properties:{value:{type:'string'}}}}});
      return;
    }
    if(mode.startsWith('proof-'))transcript({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content});
    if(mode==='refusal'){reply({stopReason:'refusal'});return;}
    if(mode==='invalid-stop'){reply({stopReason:'future'});return;}
    if(['partial-rpc','partial-auth','partial-spend'].includes(mode))update('agent_message_chunk',{content:{type:'text',text:'partial'}});
    if(['model404','generic404','provider503','permission','auth-turn','spend-turn','partial-rpc','partial-auth','partial-spend'].includes(mode)){
      const status=mode==='provider503'?503:mode==='permission'?403:['auth-turn','partial-auth'].includes(mode)?401:['spend-turn','partial-spend'].includes(mode)?429:404;
      send({id:req.id,error:{code:-32000,data:{error:{code:status,status:status===401?'UNAUTHENTICATED':['spend-turn','partial-spend'].includes(mode)?'INSUFFICIENT_QUOTA':
        status===503?'UNAVAILABLE':status===403?'PERMISSION_DENIED':'NOT_FOUND',message:mode==='model404'?'models/'+model+' is not found':'endpoint failed'}}}});return;
    }
    if(mode.includes('partial'))update('agent_message_chunk',{content:{type:'text',text:'partial'}});
    if(mode.includes('error')||mode.includes('recovered')){
      transcript({type:'PLANNER_RESPONSE',source:'MODEL',status:'ERROR',error:'intermediate failure'});
      transcript({type:'ERROR_MESSAGE',source:'SYSTEM',status:'DONE',error:JSON.stringify({error:{code:503,status:'UNAVAILABLE'}})});
      if(mode.includes('recovered'))transcript({type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',tool_calls:[{id:'successful-tool'}]});
      else transcript({type:'SYSTEM_MESSAGE',source:'SYSTEM',status:'DONE',content:'trailing housekeeping'});
    }
    if(mode==='model-update'){
      model='gemini-b';update('config_option_update',{configOptions:options()});
    }
    if(mode==='tool-only')update('tool_call',{toolCallId:'tool',status:'completed'});
    else if(!mode.includes('no-output')&&!mode.includes('error')&&!mode.includes('recovered'))update('agent_message_chunk',{content:{type:'text',text:'completed'}});
    reply({stopReason:'end_turn'});return;
  }
  if(!req.method&&req.id==='notice-form'){
    update('agent_message_chunk',{content:{type:'text',text:'received'}});
    send({id:promptId,result:{stopReason:'end_turn'}});return;
  }
  if(req.method==='session/close'){
    if(mode==='close-fail'){send({id:req.id,error:{code:-32601}});return;}
    reply({});return;
  }
  if(req.method==='_finish'){
    if(req.params.error==='model404'){
      send({id:promptId,error:{code:-32000,data:{error:{code:404,status:'NOT_FOUND',message:'models/'+model+' is not found'}}}});reply({});return;
    }
    if(mode==='reply-error')transcript({type:'ERROR_MESSAGE',source:'SYSTEM',status:'DONE',error:JSON.stringify({error:{code:503,status:'UNAVAILABLE'}})});
    else update('agent_message_chunk',{content:{type:'text',text:'completed later'}});
    send({id:promptId,result:{stopReason:'end_turn'}});reply({});return;
  }
  if(req.method==='_hook'){
    const dir=process.argv[process.argv.indexOf('--add-dir')+1],agents=path.join(dir,'.agents');
    if(req.params.kind==='nested'){
      // 完整继承真正 ACP 的启动参数和 bundle，先于真正宿主的首次钩子。
      const nested=keep(spawn(process.execPath,process.argv.slice(1),{stdio:['pipe','pipe','ignore'],windowsHide:true}));
      nested.stdout.once('data',chunk=>reply(JSON.parse(chunk.toString()).result));
      nested.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'_hook',params:{kind:'direct'}})+'\n');return;
    }
    const command=process.platform==='win32'?'cmd':process.env.FIELD_HOOK_NODE;
    const args=process.platform==='win32'?['/s','/c','.\\hook.cmd']:[path.join(agents,'hook.mjs')];
    if(req.params.kind==='tool'){
      const code='const {spawn}=require("node:child_process");const c=spawn('+JSON.stringify(command)+','+JSON.stringify(args)+
        ',{cwd:'+JSON.stringify(agents)+',stdio:["pipe","pipe","ignore"],windowsHide:true});c.stdout.pipe(process.stdout);process.stdin.on("end",()=>c.stdin.end());process.stdin.resume();';
      const child=keep(spawn(process.env.FIELD_HOOK_NODE,['-e',code],{stdio:['pipe','pipe','ignore'],windowsHide:true}));
      child.stdout.once('data',chunk=>reply({pid:Number(chunk.toString().trim())}));return;
    }
    const child=keep(spawn(command,args,{cwd:agents,stdio:['pipe','pipe','ignore'],windowsHide:true}));
    child.stdout.once('data',chunk=>reply({pid:Number(chunk.toString().trim())}));return;
  }
});
`;

async function until(condition:()=>boolean,timeout=6000):Promise<void>{
  const deadline=Date.now()+timeout;
  while(!condition()){if(Date.now()>deadline)assert.fail('等待隔离 ACP 条件超时');await delay(10);}
}

function fixture(t:TestContext,mode='ok',persisted=false){
  const temp=temporaryDirectory(),home=temp.directory,log=path.join(home,'rpc.jsonl'),control=path.join(home,'control.json'),script=path.join(home,'acp.mjs');
  writeFileSync(script,source,'utf8');writeFileSync(control,JSON.stringify({mode}),'utf8');
  const store=new Store(persisted?path.join(home,'fixture.db'):':memory:'),wires:AgyStdio[]=[];
  const adapter=new AgyAdapter(home,{},async input=>{const wire=await openAgyStdio(input);wires.push(wire);return wire;});
  const config:BridgeConfig={...DEFAULT_CONFIG,implicit:'never',agyRooms:true,agyBinary:process.execPath,agyCommand:[process.execPath,script,log,control],
    partnerProfiles:{agy:{source:'host'}}};
  const originalOpen=adapter.openOwned.bind(adapter);
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>originalOpen({...input,env:{...process.env,HOME:home,USERPROFILE:home,FIELD_HOOK_NODE:process.execPath}}));
  const broker=new Broker(store,config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,home);
  const brokers=[broker];
  const rules={MEMBER_RULES_REVISION:'mr:agy-field',composeMemberRules:()=> 'isolated AGY rules',familySection:()=>''};
  broker.installRoomSupport(rules);
  const sender=store.register(registration('codex','source',{cwd:home})),target=store.placeholder('agy',home),room=store.rooms.create([sender.id,target.id]);
  broker.profiles.initialize(store.peer(target.id));
  const services=(broker as unknown as {roomServices:{agy:AgyRoomRuntime;instructions:import('../broker/rooms/instructions.js').RoomInstructions}}).roomServices;
  const runtime=services.agy;
  const setMode=(next:string)=>writeFileSync(control,JSON.stringify({mode:next}),'utf8');
  const messages=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line) as {
    method:string;params:Record<string,unknown>;pid:number;id?:string;result?:unknown}):[];
  let number=0;
  const send=()=>store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,senderId:sender.id,callId:'message-'+(++number),body:'任务 '+number,
    addressees:[{peerId:target.id,replyRequired:true}]}).message;
  const status=()=>runtime.status(room.id)!;
  const start=async()=>{const message=send();await broker.pump();await until(()=>{
    const state=store.rooms.deliveryFor(message.id,target.id)?.state;return state!=='accepted'&&state!=='sending'&&state!=='runtimeQueued'&&!!status()?.turnFailure||state==='contextObserved'&&status()?.state==='ready';
  });return message;};
  const due=()=>{const key='agyRoomStatus:'+target.id,current=store.setting<AgyRoomStatus>(key)!,pause=broker.providerPauses.ledger.member(target.id);
    store.setSetting(key,{...current,nextAt:Date.now()-1});
    if(pause)broker.providerPauses.ledger.setMember(target.id,{...pause,resumeAt:Date.now()-1});
  };
  const selector=()=>({actor:{host:'codex' as const,sessionId:sender.sessionId!,memberId:sender.id,callId:'profile-'+(++number)},target_member_id:target.id});
  t.after(async()=>{try{for(const active of brokers.slice().reverse())await active.stop();}finally{store.close();await temp.cleanup();}});
  return{temp,home,script,log,control,store,adapter,broker,brokers,config,sender,target,room,runtime,instructions:services.instructions,rules,setMode,messages,send,start,status,due,selector,wires};
}

test('房间真实故障提醒可唤醒空闲 AGY，原生表单和权限请求无法借此获得用户来源',async t=>{
  const f=fixture(t),first=await f.start();
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'contextObserved');
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  const batches=f.store.settingKeys('roomBatch');
  f.setMode('notice-permissions');
  f.store.updatePeer(f.sender.id,{state:'ready'});
  const endpoint=f.store.endpoint(f.sender.id)!;
  f.broker.health.read(endpoint.address,{id:f.sender.sessionId,status:{type:'idle'},turns:[{
    id:'failed-turn',status:'failed',error:{message:'隔离供应商故障'},items:[]}]});
  const originalNow=Date.now;
  const now=t.mock.method(Date,'now',()=>originalNow()+31000);
  await f.broker.pump();
  const kind='room:health:'+f.sender.id+':turn_failed';
  const failureNotice=()=>f.store.setting<{notices:{kind?:string;state:string}[]}>('turnHealthDelivery:'+f.room.id+':'+f.target.id)?.notices.find(row=>row.kind===kind);
  try{await until(()=>failureNotice()?.state==='submitted');}finally{now.mock.restore();}
  const prompts=f.messages().filter(row=>row.method==='session/prompt');
  assert.equal(prompts.length,2);
  assert.match(JSON.stringify(prompts[1]?.params.prompt),/failed-turn/);
  assert.equal(f.store.settingKeys('agyOrigin').length,0);
  assert.equal(f.store.userQuestions().length,0);
  assert.equal(f.store.rooms.pendingGroupActivity(f.target.id).length,0);
  assert.deepEqual(f.store.settingKeys('roomBatch'),batches);
  const rejected=f.messages().filter(row=>!row.method);
  assert.deepEqual(Object.fromEntries(rejected.map(row=>[row.id,row.result])),
    {'notice-permission':{outcome:{outcome:'cancelled'}},'notice-form':{action:'cancel'}});
});

test('AGY 结构化错误不静默就绪，暂停期间新消息保持 accepted，实际模型改变才放行',async t=>{
  const f=fixture(t,'model404'),first=await f.start();
  assert.equal(f.status().turnFailure?.code,'agy_model_not_found');assert.equal(f.status().state,'held');
  assert.equal(f.status().providerPause?.resumeAt,undefined);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'unknown');
  const second=f.send();for(let i=0;i<3;i++)await f.broker.pump();
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.equal(f.store.rooms.deliveryFor(second.id,f.target.id)?.state,'accepted');
  f.setMode('ok');
  const result=await f.broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'}) as {status:string};
  assert.equal(result.status,'applied');await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved'&&f.status().state==='ready');
  assert.equal(f.store.peer(f.target.id).model,'gemini-b');assert.equal(f.status().turnFailure,undefined);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'unknown');
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
});

test('AGY 普通 404 只给一次到期重试，503 保留分级次数，拒答只影响该条消息',async t=>{
  const f=fixture(t,'generic404'),first=await f.start();
  assert.equal(f.status().turnFailure?.code,'agy_provider_error');assert.equal(f.status().turnFailure?.httpStatus,404);
  assert.equal(f.status().providerPause?.attempts,1);assert.ok(f.status().providerPause?.resumeAt);
  const second=f.send();await f.broker.pump();assert.equal(f.store.rooms.deliveryFor(second.id,f.target.id)?.state,'accepted');
  f.due();await f.broker.pump();await until(()=>f.status().providerPause?.attempts===2);
  assert.equal(f.status().providerPause?.resumeAt,undefined);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
  f.setMode('refusal');f.runtime.resumeDelivery(f.target.id);
  const third=f.send();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(third.id,f.target.id)?.state==='refused');
  assert.equal(f.status().turnFailure?.code,'agy_refusal');assert.equal(f.status().providerPause,undefined);
  f.setMode('ok');const fourth=f.send();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(fourth.id,f.target.id)?.state==='contextObserved');
});

for(const mode of ['no-output','proof-no-output','proof-error','partial-error','proof-partial-error','proof-recovered','tool-only'] as const)
test(`AGY 原生正文证明与轮次执行健康独立（${mode}）`,async t=>{
  const f=fixture(t,mode),enqueue=t.mock.method(f.broker.deliveryHealth,'enqueue'),message=await f.start(),delivery=f.store.rooms.deliveryFor(message.id,f.target.id)!;
  const healthy=mode==='proof-recovered'||mode==='tool-only';
  assert.equal(delivery.state,mode.startsWith('proof-')||mode.includes('partial')||healthy?'contextObserved':'unknown');
  assert.equal(delivery.attempts,1);
  if(mode.startsWith('proof-'))assert.equal(f.instructions.adopted(f.store.peer(f.target.id)),true,'规则正文的正向回执独立于执行健康');
  if(healthy){assert.equal(f.status().turnFailure,undefined);assert.equal(f.status().state,'ready');}
  else{
    assert.ok(f.status().turnFailure);
    assert.equal(f.status().providerPause?.observedAt,f.status().turnFailure?.at);
    const notices=enqueue.mock.calls.map(call=>call.arguments[2]).filter(notice=>notice.id.startsWith('agy:'+message.id+':'));
    assert.equal(notices.length,1,'执行失败向发信人留下单份持久通知');
    assert.match(notices[0]!.message,/turn failed/);
    if(mode==='proof-no-output')assert.match(notices[0]!.message,/reached its context, but no completed work was verified/);
    if(mode.includes('partial'))assert.match(notices[0]!.message,/stopped partway; work so far kept/);
    if(mode==='proof-error')assert.ok(f.status().providerPause?.resumeAt);else assert.equal(f.status().providerPause?.resumeAt,undefined);
    assert.equal(f.status().turnFailure?.partial,mode.includes('partial'));
    const next=f.send();await f.broker.pump();assert.equal(f.store.rooms.deliveryFor(next.id,f.target.id)?.state,'accepted');
  }
});

test('AGY 暂停到期后的拒答替换旧失败时一并清除旧暂停，后续消息仍可正常投递',async t=>{
  const f=fixture(t,'generic404'),first=await f.start();
  assert.equal(f.status().providerPause?.observedAt,f.status().turnFailure?.at);
  f.due();f.setMode('refusal');const second=f.send();await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='refused');
  assert.equal(f.status().turnFailure?.code,'agy_refusal');assert.equal(f.status().providerPause,undefined);
  f.setMode('ok');const third=f.send();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(third.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'unknown');assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('AGY 恢复预算和暂停等待策略持久有界，不对旧原文自动重放',()=>{
  const failure:AgyTurnFailure={code:'agy_provider_error',httpStatus:503,partial:false,phase:'turn',at:1000};
  let pause=providerPauseFor(failure,'same')!;
  for(const [attempt,delayMs] of [[1,60000],[2,300000],[3,900000],[4,undefined]] as const){
    if(attempt>1)pause=providerPauseFor(failure,'same',pause)!;
    assert.equal(pause.attempts,attempt);assert.equal(pause.resumeAt,delayMs===undefined?undefined:1000+delayMs);
  }
  assert.equal(providerPauseFor({...failure,code:'agy_spend_cap'},'same')?.resumeAt,undefined);
  assert.equal(providerPauseFor({...failure,code:'agy_spend_cap',phase:'open'},'same')?.resumeAt,901000);
  assert.equal(providerPauseFor({...failure,code:'agy_login_required'},'same',pause)?.resumeAt,901000);
  assert.equal(providerPauseFor({...failure,partial:true},'same')?.resumeAt,undefined);
  assert.equal(providerPauseFor({...failure,code:'agy_refusal'},'same'),undefined);
});

for(const layout of ['direct','spawning','exec'] as const)test(`AGY 包装器钩子只接受预先固定的宿主（${layout}）`,{skip:layout==='exec'&&process.platform==='win32'},async t=>{
  const f=fixture(t,'busy'),native=path.join(f.home,process.platform==='win32'?'agy.exe':'agy'),wrapper=path.join(f.home,'wrapper.mjs');
  copyFileSync(process.execPath,native);chmodSync(native,0o755);
  f.config.agyBinary=native;
  if(layout==='spawning'){
    writeFileSync(wrapper,'import {spawn} from "node:child_process";const c=spawn('+JSON.stringify(native)+','+
      JSON.stringify([f.script,f.log,f.control])+'.concat(process.argv.slice(2)),{stdio:"inherit"});c.once("exit",code=>process.exit(code??1));','utf8');
    f.config.agyCommand=[process.execPath,wrapper];
  }else if(layout==='exec'){
    const shell=path.join(f.home,'wrapper.sh'),quote=(text:string)=>"'"+text.replaceAll("'","'\\''")+"'";
    writeFileSync(shell,'#!/bin/sh\nexec '+[native,f.script,f.log,f.control].map(quote).join(' ')+' "$@"\n','utf8');chmodSync(shell,0o755);
    f.config.agyCommand=[shell];
  }else f.config.agyCommand=[native,f.script,f.log,f.control];
  const stub=path.join(f.home,'hook-entry.mjs');
  writeFileSync(stub,'console.log(process.pid);process.stdin.resume();','utf8');
  (f.runtime as unknown as {ports:{hookConfig:()=>unknown}}).ports.hookConfig=()=>({entry:stub,home:f.home,node:process.execPath});
  const first=f.send();await f.broker.pump();await until(()=>f.messages().some(row=>row.method==='session/prompt'));
  const opened=(f.runtime as unknown as {live:Map<string,{opened:{route:import('../hosts/agy/contracts.js').AgyRoute};hookBundle:{tokenFile:string;dir:string}}>} ).live.get(f.room.id)!;
  const token=(JSON.parse(readFileSync(opened.hookBundle.tokenFile,'utf8')) as {token:string}).token;
  const pending=f.send(),wire=f.wires[0]!;
  const input=(pid:number)=>({token,event:'PreInvocation',conversation_id:opened.opened.route.sessionId,invocation_num:1,initial_num_steps:1,hook_pid:pid,started_at:Date.now()});

  for(const kind of ['nested','tool']){
    const child=await wire.request('_hook',{kind}).response as {pid:number};assert.ok(child.pid);
    await assert.rejects(f.broker.dispatch('agy.hook.event',input(child.pid)),{code:'agy_mcp_unverified'});
    assert.equal(f.store.rooms.deliveryFor(pending.id,f.target.id)?.state,'accepted');
    if(kind==='nested'&&process.platform!=='win32')assert.ok(f.store.events(0).some(event=>event.type==='agy.hook.provenance_rejected'&&
      (event.data as {reason?:string}).reason==='host_gen_mismatch'));
  }
  const child=await wire.request('_hook',{kind:'direct'}).response as {pid:number};
  const opaque=layout==='spawning'&&process.platform==='win32';
  if(opaque){
    await assert.rejects(f.broker.dispatch('agy.hook.event',input(child.pid)),{code:'agy_mcp_unverified'});
    assert.equal(f.adapter.ownedProcess(opened.opened.route)?.pinnedAcpHost,undefined);
    const result=await runAgyHook(JSON.stringify({hookEventName:'PreInvocation',conversationId:opened.opened.route.sessionId,invocationNum:1}),
      {token,home:f.home,pid:child.pid,startedAt:Date.now(),call:async(_method,params)=>f.broker.dispatch('agy.hook.event',params) as Promise<{inject_text?:string}>});
    assert.equal(result,'{}','不透明包装器的官方钩子客户端不中断原生轮次');
  }else{
    const delivered=await f.broker.dispatch('agy.hook.event',input(child.pid)) as {inject_text?:string};
    assert.match(delivered.inject_text??'',/任务/);
    if(process.platform!=='win32')assert.ok(f.adapter.ownedProcess(opened.opened.route)?.pinnedAcpHost);
  }
  f.setMode('ok');await wire.request('_finish',{}).response;await until(()=>f.store.rooms.deliveryFor(first.id,f.target.id)?.state==='contextObserved');
  if(opaque){await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(pending.id,f.target.id)?.state==='contextObserved');}
});

test('AGY 配置更换在繁忙时延后，空闲后以同一 SID 重连，新启动器不偷换会话',async t=>{
  const f=fixture(t,'busy'),first=f.send();await f.broker.pump();await until(()=>f.wires.length===1&&f.messages().some(row=>row.method==='session/prompt'));
  const oldPid=f.messages().find(row=>row.method==='session/prompt')!.pid,sid=f.store.peer(f.target.id).sessionId;
  f.config.agyCommand=[process.execPath,f.script,f.log,f.control,'--new-launch'];f.runtime.launchInputsChanged();
  const second=f.send();await f.broker.pump();assert.equal(f.wires.length,1);
  f.setMode('ok');await f.wires[0]!.request('_finish',{}).response;
  await until(()=>f.store.rooms.deliveryFor(first.id,f.target.id)?.state==='contextObserved');
  await until(()=>f.runtime.handoffReady());await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,sid);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.ok(f.messages().some(row=>row.method==='session/resume'&&row.pid!==oldPid));
});

test('AGY 用户 on 可解除恢复预算门禁，同一会话重连且不重放未知原信',async t=>{
  const f=fixture(t,'invalid-stop'),first=await f.start();
  const membership=f.store.rooms.membership(f.room.id,f.target.id)!,scope={roomId:f.room.id,memberId:f.target.id,membershipId:membership.id};
  const secondUnknown=f.send();f.due();await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(secondUnknown.id,f.target.id)?.state==='unknown');
  const records=new AgyRuntimeRecords(f.home),before=records.get(scope)!;
  assert.equal(before.recoveryUsed,true);
  f.runtime.resumeDelivery(f.target.id);assert.equal(f.status().rearmPending,true);
  f.setMode('ok');const second=f.send();await f.broker.pump();
  await until(()=>!f.status().rearmPending&&f.runtime.handoffReady());await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,before.sessionId);
  assert.equal(records.get(scope)?.recoveryUsed,undefined);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'unknown');
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('AGY 繁忙时的用户 on 持久保存，协调器重启后只恢复原会话',async t=>{
  const f=fixture(t,'busy',true),first=f.send();await f.broker.pump();await until(()=>f.messages().some(row=>row.method==='session/prompt'));
  const sid=f.store.peer(f.target.id).sessionId;f.runtime.resumeDelivery(f.target.id);
  await f.broker.pump();assert.equal(f.status().rearmPending,true);assert.equal(f.wires.length,1);
  await f.broker.stop();f.setMode('ok');
  const adapter=new AgyAdapter(f.home),original=adapter.openOwned.bind(adapter);
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>original({...input,env:{...process.env,HOME:f.home,USERPROFILE:f.home}}));
  const broker=new Broker(f.store,f.config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.home);
  broker.installRoomSupport(f.rules);f.brokers.push(broker);
  const runtime=(broker as unknown as {roomServices:{agy:AgyRoomRuntime}}).roomServices.agy;
  assert.equal(runtime.status(f.room.id)?.rearmPending,true);
  const second=f.send();await broker.pump();await until(()=>!runtime.status(f.room.id)?.rearmPending&&runtime.handoffReady());
  await broker.pump();await until(()=>f.store.rooms.deliveryFor(second.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,sid);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('AGY 提交创建后断流的认证诊断不能伪造原生拒绝，配置和 on 都不另建',async t=>{
  const f=fixture(t,'auth-after-new'),first=f.send();await f.broker.pump();
  await until(()=>f.status()?.turnFailure?.code==='agy_login_required');
  const membership=f.store.rooms.membership(f.room.id,f.target.id)!,scope={roomId:f.room.id,memberId:f.target.id,membershipId:membership.id};
  const record=new AgyRuntimeRecords(f.home).get(scope)!;
  assert.notEqual(record.phase,'closed');assert.equal(record.sessionId,undefined);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'accepted');
  f.setMode('ok');f.config.agyCommand=[...f.config.agyCommand!,'--changed'];f.runtime.launchInputsChanged();
  await f.broker.pump();await until(()=>f.status().code==='agy_previous_unresolved');
  f.runtime.resumeDelivery(f.target.id);await f.broker.pump();await until(()=>f.status().code==='agy_previous_unresolved');
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(new AgyRuntimeRecords(f.home).get(scope)?.generation,record.generation);
});

test('AGY 原生明确认证拒绝慢速放行，外部登录完成后接续未提交原文',async t=>{
  const f=fixture(t,'auth-open'),first=f.send();await f.broker.pump();await until(()=>f.status()?.providerPause?.kind==='auth_required');
  assert.equal(f.status().turnFailure?.phase,'open');assert.equal(f.status().providerPause?.attempts,1);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'accepted');
  f.due();await f.broker.pump();await until(()=>f.status().providerPause?.attempts===2);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,0);
  f.setMode('ok');f.due();await f.broker.pump();await until(()=>f.store.rooms.deliveryFor(first.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.status().providerPause,undefined);
});

test('AGY 实际模型、强度和来源进入成员事实，明确模型选择不冒充宿主默认',async t=>{
  const f=fixture(t,'model-update');await f.start();
  const status=await f.broker.dispatch('status',{actor:{host:'codex',memberId:f.sender.id,sessionId:f.sender.sessionId,callId:'model-status'},model_view:true}) as {
    members:{member_id:string;model:string|null;effort?:string;model_source?:string}[];lines:string[];
  };
  const member=status.members.find(candidate=>candidate.member_id===f.target.id)!;
  assert.equal(member.model,'gemini-b');assert.equal(member.effort,'high');assert.equal(member.model_source,'host');
  assert.ok(status.lines.some(line=>line.includes('model=gemini-b')&&line.includes('effort=high')));
  f.setMode('ok');await f.broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-a'});
  f.setMode('model404');const next=f.send();await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(next.id,f.target.id)?.state==='unknown');
  assert.equal(f.status().turnFailure?.profileSource,'explicit');
});

test('AGY 繁忙模型的实际来源不借用排队或被拒的新选择，原选择持续受保护',async t=>{
  const f=fixture(t,'busy');

  f.store.setSetting('partnerProfile:'+f.target.id,{requested:{model:'gemini-a',effort:'high'},sources:{model:'recommended',effort:'recommended'},
    source:'defaults',status:'pending',at:1});
  const first=f.send();await f.broker.pump();await until(()=>f.messages().some(row=>row.method==='session/prompt'));
  assert.equal(f.broker.profiles.effectiveModelSource(f.store.peer(f.target.id)),'recommended');
  const selected=await f.broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'}) as {status:string};
  assert.equal(selected.status,'pending');assert.equal(f.store.peer(f.target.id).model,'gemini-a');
  assert.equal(f.broker.profiles.effectiveModelSource(f.store.peer(f.target.id)),'recommended');
  assert.equal(f.broker.profiles.modelSelectionProtected(f.store.peer(f.target.id)),true);
  f.setMode('profile-reject');await f.wires[0]!.request('_finish',{error:'model404'}).response;
  await until(()=>f.status().turnFailure?.code==='agy_model_not_found');
  assert.equal(f.status().turnFailure?.model,'gemini-a');assert.equal(f.status().turnFailure?.profileSource,'recommended');
  await f.broker.pump();await until(()=>f.broker.profiles.intent(f.store.peer(f.target.id))?.status==='failed');
  const current=f.store.peer(f.target.id),intent=f.broker.profiles.intent(current)!;
  assert.equal(current.model,'gemini-a');assert.equal(intent.requested.model,'gemini-b');assert.equal(intent.sources?.model,'explicit');
  assert.equal(f.broker.profiles.modelSelectionProtected(current),true);
  assert.equal(f.status().modelSelectionProtected,true);assert.equal(f.status().profileSource,'recommended');
  assert.match(f.status().status_text!.en,/ask the user which model/);assert.doesNotMatch(f.status().status_text!.en,/you may switch it/);
  const status=await f.broker.dispatch('status',{actor:{host:'codex',memberId:f.sender.id,sessionId:f.sender.sessionId!,callId:'observed-source'},model_view:true}) as {
    members:{member_id:string;model_source?:string}[];
  };
  assert.equal(status.members.find(member=>member.member_id===f.target.id)?.model_source,'recommended');
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.equal(f.messages().filter(row=>row.method==='session/set_config_option'&&row.params.value===recommendedProfile('agy').model).length,0);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

for(const mode of ['partial-auth','partial-spend'] as const)test(`AGY 中途服务拒绝沿真实状态链路显示已做部分与人工放行（${mode}）`,async t=>{
  const f=fixture(t,mode),first=await f.start();
  assert.equal(f.status().turnFailure?.partial,true);assert.equal(f.status().providerPause?.resumeAt,undefined);
  const local=await f.broker.dispatch('status',{actor:{host:'codex',memberId:f.sender.id,sessionId:f.sender.sessionId!,callId:'partial-terminal'}});
  const global=await f.broker.dispatch('status',{});
  for(const text of [formatStatus(local),formatGlobalStatus(global)]){
    assert.match(text,/处理到一半.*已做的部分保留/);assert.match(text,/on agy/);assert.doesNotMatch(text,/会自动继续/);
    if(mode==='partial-auth')assert.match(text,/agy acp --login/);
  }
  assert.match(f.status().status_text!.en,/work so far kept/);assert.doesNotMatch(f.status().status_text!.en,/auto-continues after/);
  const next=f.send();await f.broker.pump();assert.equal(f.store.rooms.deliveryFor(next.id,f.target.id)?.state,'accepted');
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
});

test('AGY 换启动程序后找不到原会话会暂停，绝不转成新建',async t=>{
  const f=fixture(t);await f.start();
  const sid=f.store.peer(f.target.id).sessionId;f.setMode('missing-session');
  f.config.agyCommand=[...f.config.agyCommand!,'--other-account'];f.runtime.launchInputsChanged();
  const pending=f.send();await until(()=>f.runtime.handoffReady());await f.broker.pump();
  await until(()=>f.status().turnFailure?.code==='agy_session_not_found_after_reconfig');
  assert.equal(f.status().providerPause?.resumeAt,undefined);
  assert.equal(f.store.rooms.deliveryFor(pending.id,f.target.id)?.state,'accepted');
  assert.equal(f.store.peer(f.target.id).sessionId,sid);assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
});

test('三个成员的房间同步显示 Claude 与 Codex 的原生失败健康事实',async t=>{
  const f=fixture(t),claude=f.store.register(registration('claude','claude-source',{cwd:f.home}));
  f.store.rooms.join(f.room.id,claude.id);
  const nativeAt=Date.now()-100;
  f.broker.foregroundHealth.observe(claude,'start','claude-failed',undefined,true,undefined,undefined,nativeAt);
  f.broker.foregroundHealth.observe(claude,'failed','claude-failed',undefined,true,undefined,undefined,nativeAt+1);
  f.store.updatePeer(f.sender.id,{state:'busy'});
  const codex=f.broker.adapters.codex as unknown as FakeAdapter;
  t.mock.method(codex,'connect',async()=>({request:async(method:string)=>method==='thread/turns/list'?
    {data:[{id:'codex-failed',status:'failed',error:{message:'provider rejected request'},items:[]}],nextCursor:null}:
    {thread:{id:f.sender.sessionId,cwd:f.home,status:{type:'idle'}}}}));
  const health=(f.broker as unknown as {runtimeHealth:import('../broker/health/coordinator.js').BrokerHealthCoordinator}).runtimeHealth;
  await health.checkTurnHealth();
  const status=await f.broker.dispatch('status',{actor:{host:'claude',memberId:claude.id,sessionId:claude.sessionId,callId:'failed-health'},model_view:true}) as {
    members:{member_id:string;health?:{state:string}}[];lines:string[];problems:{member_id?:string;en:string}[];
  };
  assert.equal(status.members.find(peer=>peer.member_id===claude.id)?.health?.state,'failed');
  assert.equal(status.members.find(peer=>peer.member_id===f.sender.id)?.health?.state,'failed');
  for(const id of [claude.id,f.sender.id]){
    const problem=status.problems.find(problem=>problem.member_id===id&&problem.en.includes('last turn failed'));
    assert.ok(problem);
    assert.ok(status.lines.some(line=>line.endsWith(problem.en)));
  }
});

test('AGY 暂停跨协调器重启保留，离线修改模型先恢复控制连接再投递',async t=>{
  const f=fixture(t,'model404',true),first=await f.start(),pending=f.send(),sid=f.store.peer(f.target.id).sessionId;
  const paused=f.status().providerPause!;await f.broker.stop();
  const adapter=new AgyAdapter(f.home),original=adapter.openOwned.bind(adapter);
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>original({...input,env:{...process.env,HOME:f.home,USERPROFILE:f.home}}));
  const broker=new Broker(f.store,f.config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.home);
  broker.installRoomSupport(f.rules);f.brokers.push(broker);
  const runtime=(broker as unknown as {roomServices:{agy:AgyRoomRuntime}}).roomServices.agy;
  await broker.pump();assert.deepEqual(runtime.status(f.room.id)?.providerPause,paused);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  f.setMode('ok');await broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'});
  await broker.pump();await until(()=>f.store.rooms.deliveryFor(pending.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,sid);assert.equal(f.store.peer(f.target.id).model,'gemini-b');
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'unknown');assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('AGY 真实房间和全局终端状态沿公开事实显示推荐模型与实际成员 ID',async t=>{
  const f=fixture(t,'model404');await f.start();
  const local=await f.broker.dispatch('status',{actor:{host:'codex',memberId:f.sender.id,sessionId:f.sender.sessionId!,callId:'terminal-status'}});
  const global=await f.broker.dispatch('status',{});
  assert.equal(f.status().recommendedModel,recommendedProfile('agy').model);assert.equal(f.status().memberId,f.target.id);
  for(const text of [formatStatus(local),formatGlobalStatus(global)]){
    assert.ok(text.includes('--member '+f.target.id+' --model '+recommendedProfile('agy').model),text);
    assert.doesNotMatch(text,/--model <模型名>/);
  }
});

test('AGY 离线设置控制失败保留原暂停和退避，恢复控制不触发模型请求',async t=>{
  const f=fixture(t,'model404',true);await f.start();const paused=f.status().providerPause!,failure=f.status().turnFailure;await f.broker.stop();
  const adapter=new AgyAdapter(f.home),original=adapter.openOwned.bind(adapter);
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>original({...input,env:{...process.env,HOME:f.home,USERPROFILE:f.home}}));
  const broker=new Broker(f.store,f.config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.home);
  broker.installRoomSupport(f.rules);f.brokers.push(broker);
  const runtime=(broker as unknown as {roomServices:{agy:AgyRoomRuntime}}).roomServices.agy;
  f.setMode('auth-open');await broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'});await broker.pump();
  await until(()=>runtime.status(f.room.id)?.code==='agy_login_required');
  const status=runtime.status(f.room.id)!;assert.deepEqual(status.providerPause,paused);assert.ok(status.nextAt!>Date.now());
  assert.deepEqual(status.turnFailure,failure);assert.equal(status.providerPause?.observedAt,status.turnFailure?.at);
  const resumes=f.messages().filter(row=>row.method==='session/resume').length;
  for(let i=0;i<3;i++)await broker.pump();assert.equal(f.messages().filter(row=>row.method==='session/resume').length,resumes);
  f.setMode('ok');f.store.setSetting('agyRoomStatus:'+f.target.id,{...status,nextAt:0});await broker.pump();
  await until(()=>broker.profiles.view(f.store.peer(f.target.id)).status==='applied');
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1,'设置控制不能用新原信试探模型');
  const pending=f.send();await broker.pump();await until(()=>f.store.rooms.deliveryFor(pending.id,f.target.id)?.state==='contextObserved');
});

test('AGY 离线用户 on 不清除存活或未知进程的恢复额度，也不跨会话继承',async t=>{
  const f=fixture(t),identity=await processIdentity(process.pid),membership=f.store.rooms.membership(f.room.id,f.target.id)!;
  f.store.updatePeer(f.target.id,{sessionId:'saved-offline'});
  const scope={roomId:f.room.id,memberId:f.target.id,membershipId:membership.id},records=new AgyRuntimeRecords(f.home);
  for(const processRecord of [{pid:identity.pid,startedAt:identity.startedAt},{pid:0,startedAt:'unverified'}]){
    const record={version:1 as const,scope,generation:'offline-record',cwd:f.home,executable:process.execPath,phase:'held' as const,
      process:processRecord,sessionId:'saved-offline',recoveryUsed:true as const};
    records.set(record);assert.equal(await f.adapter.rearmOwned(scope,()=>{},'saved-offline'),false);
    assert.deepEqual(records.get(scope),record);
  }
  f.runtime.resumeDelivery(f.target.id);assert.equal(f.status().rearmPending,true);
  f.store.updatePeer(f.target.id,{sessionId:'replacement'});assert.equal(f.status().rearmPending,undefined);
  await f.broker.pump();await until(()=>!f.status().rearmRequest);assert.equal(f.messages().length,0);
});

test('AGY 全局新成员默认值热重载不解除旧成员暂停，原生生效的成员选择才放行',async t=>{
  const f=fixture(t,'model404'),first=await f.start(),pause=f.status().providerPause!;
  f.setMode('ok');
  writeFileSync(path.join(f.home,'config.json'),JSON.stringify({...f.config,
    partnerProfiles:{agy:{source:'recommended',model:'gemini-b',effort:'low'}}}),'utf8');
  await f.broker.dispatch('reload',{});const pending=f.send();
  for(let i=0;i<3;i++)await f.broker.pump();
  assert.equal(f.store.peer(f.target.id).model,'gemini-a');assert.equal(f.store.peer(f.target.id).effort,'high');
  assert.deepEqual(f.status().providerPause,pause);assert.equal(f.status().profilePending,undefined);
  assert.equal(f.store.rooms.deliveryFor(pending.id,f.target.id)?.state,'accepted');
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.equal(f.messages().filter(row=>row.method==='session/set_config_option').length,0);
  await f.broker.dispatch('partner.profile',{...f.selector(),action:'set',model:'gemini-b'});await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(pending.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).model,'gemini-b');assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('AGY 已实际回信再遇原生日志错误时按部分结果暂停，没有 ACP 输出也不定时重试',async t=>{
  const f=fixture(t,'busy'),first=f.send();await f.broker.pump();await until(()=>f.messages().some(row=>row.method==='session/prompt'));
  const reply=await f.broker.dispatch('room.send',{actor:{host:'agy',memberId:f.target.id,sessionId:f.store.peer(f.target.id).sessionId!,callId:'actual-reply'},
    message:'已有部分结果',in_reply_to:first.id,to:f.sender.id}) as {message_id:string};
  assert.ok(f.store.rooms.message(reply.message_id));
  f.setMode('reply-error');await f.wires[0]!.request('_finish',{}).response;
  await until(()=>f.status().turnFailure?.code==='agy_provider_error');
  assert.equal(f.status().turnFailure?.partial,true);assert.equal(f.status().providerPause?.resumeAt,undefined);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.state,'contextObserved');
  const next=f.send();await f.broker.pump();assert.equal(f.store.rooms.deliveryFor(next.id,f.target.id)?.state,'accepted');
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
});

test('AGY 首次登记前的用户 on 和旧空 SID 请求不阻断已落盘会话的重启接回',async t=>{
  let released:(()=>void)|undefined,ready=false;
  t.after(()=>released?.());
  const f=fixture(t,'ok',true),open=f.adapter.openOwned.bind(f.adapter);
  const blocked=new Promise<void>(resolve=>released=resolve);
  t.mock.method(f.adapter,'openOwned',async(input:AgyOpenInput)=>{
    await open(input);ready=true;await blocked;throw new Error('隔离模拟：原生 SID 落盘后登记前退出');
  });
  const first=f.send();await f.broker.pump();await until(()=>ready);
  const member=f.store.rooms.membership(f.room.id,f.target.id)!,scope={roomId:f.room.id,memberId:f.target.id,membershipId:member.id};
  const records=new AgyRuntimeRecords(f.home),saved=records.get(scope)!;
  assert.ok(saved.sessionId);assert.equal(f.store.peer(f.target.id).sessionId,null);
  f.runtime.resumeDelivery(f.target.id);assert.equal(f.status().rearmPending,undefined);assert.equal(f.status().rearmRequest,undefined);
  const atCrash=f.status();
  await f.wires[0]!.close();
  released!();await until(()=>f.runtime.handoffReady());await f.broker.stop();

  records.set({...saved,recoveryUsed:true});
  const {providerPause,...crashState}=atCrash;
  f.store.transaction(()=>{
    f.broker.providerPauses.ledger.setMember(f.target.id,providerPause);
    f.store.setSetting('agyRoomStatus:'+f.target.id,{...crashState,nextAt:0,rearmRequest:{sessionId:null}});
  });
  const adapter=new AgyAdapter(f.home),original=adapter.openOwned.bind(adapter);
  const rearm=t.mock.method(adapter,'rearmOwned',async()=>assert.fail('空 SID 请求不能授权重置恢复预算'));
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>original({...input,env:{...process.env,HOME:f.home,USERPROFILE:f.home}}));
  const broker=new Broker(f.store,f.config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.home);
  broker.installRoomSupport(f.rules);f.brokers.push(broker);
  const runtime=(broker as unknown as {roomServices:{agy:AgyRoomRuntime}}).roomServices.agy;
  await broker.pump();await until(()=>!runtime.status(f.room.id)?.rearmRequest&&runtime.handoffReady());await broker.pump();
  await until(()=>f.store.rooms.deliveryFor(first.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.peer(f.target.id).sessionId,saved.sessionId);assert.equal(rearm.mock.callCount(),0);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);assert.ok(f.messages().some(row=>row.method==='session/resume'));
});
