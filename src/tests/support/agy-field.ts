import {embeddedSource} from "../../shared/embedded-source.js";
import assert from 'node:assert/strict';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import type {TestContext} from 'node:test';
import {Broker,type Adapters} from '../../broker/coordinator.js';
import {AgyAdapter} from '../../hosts/agy/adapter.js';
import type {AgyOpenInput} from '../../hosts/agy/contracts.js';
import {openAgyStdio,type AgyStdio} from '../../hosts/agy/stdio.js';
import type {AgyRoomRuntime,AgyRoomStatus} from '../../broker/rooms/agy-runtime.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';
import {Store} from '../../storage/store.js';
import type {BridgeConfig} from '../../types.js';
import {registration} from './registration.js';
import {FakeAdapter} from './fake-adapter.js';
import {temporaryDirectory} from './temporary.js';

const source=                                 embeddedSource("javascript", `
import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
const [log,control]=process.argv.slice(2),sid='saved-field-session';
const children=[];
const keep=child=>{children.push(child);return child;};
let model='gemini-a',promptId;
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const options=()=>[{id:'model',category:'model',type:'select',currentValue:model,options:[{value:'gemini-a',name:'A'},{value:'gemini-b',name:'B'}]},
  {id:'thought_level',category:'thought_level',type:'select',currentValue:'high',options:[{value:'high',name:'High'}]}];
const update=(sessionUpdate,fields)=>send({method:'session/update',params:{sessionId:sid,update:{sessionUpdate,...fields}}});
let step=0,opening;
function transcript(row){
  const root=path.join(process.env.HOME,'.gemini','antigravity-cli','brain',sid,'.system_generated','logs');
  mkdirSync(root,{recursive:true});appendFileSync(path.join(root,'transcript.jsonl'),JSON.stringify({step_index:++step,...row})+'\\n');
}
createInterface({input:process.stdin}).on('close',()=>{for(const child of children)child.stdin?.end();}).on('line',line=>{
  const req=JSON.parse(line),reply=result=>send({id:req.id,result}),mode=JSON.parse(readFileSync(control,'utf8')).mode;
  appendFileSync(log,JSON.stringify({method:req.method,params:req.params,id:req.id,result:req.result,pid:process.pid})+'\\n');
  if(req.method==='_launchOptions')return reply({args:process.argv.slice(4),fixture:process.env.AGY_FIXTURE});
  if(req.method==='initialize'&&mode==='wait-init')return;
  if(req.method==='initialize'){reply({protocolVersion:1,...(mode==='authenticated'?{authenticated:true}:{}),
    agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{},...(mode==='no-close'?{}:{close:{}})}}});return;}
  if(['session/new','session/resume','session/load'].includes(req.method)){
    if(mode==='controlled'){opening=req.id;return;}
    if(mode==='auth-after-new'){process.stderr.write('Authentication required\\n');process.exit(7);}
    if(mode==='login-open'){send({id:req.id,error:{code:-32000,data:{authMethods:[{id:'oauth'}]}}});return;}
    if(mode==='auth-open'||mode==='spend-open'){
      send({id:req.id,error:{code:-32000,data:{status:mode==='auth-open'?'UNAUTHENTICATED':'INSUFFICIENT_QUOTA'}}});return;
    }
    if(mode==='missing-session'&&req.method!=='session/new'){send({id:req.id,error:{code:-32602}});return;}
    reply({sessionId:sid,configOptions:options()});return;
  }
  if(req.method==='_answer'){
    if(req.params.login)send({id:opening,error:{code:-32000,data:{status:'UNAUTHENTICATED'}}});
    else if(req.params.reject)send({id:opening,error:{code:-32602}});
    else{
      const frame=JSON.stringify({jsonrpc:'2.0',id:opening,result:{sessionId:sid,configOptions:options()}});
      process.stdout.write(frame+'\\n'+(req.params.disconnect?'!\\n':''));
    }
    return;
  }
  if(req.method==='session/set_config_option'){
    if(mode==='profile-lost')return;
    if(mode==='profile-reject'){send({id:req.id,error:{code:-32602}});return;}
    if(req.params.configId==='model')model=req.params.value;
    reply({configOptions:options()});return;
  }
  if(req.method==='session/prompt'){
    promptId=req.id;
    if(mode==='stale-tool'){
      update('tool_call',{toolCallId:'orphan',status:'in_progress'});reply({stopReason:'unverified'});return;
    }
    if(mode==='login-turn'){send({id:req.id,error:{code:-32000,data:{authMethods:[{id:'oauth'}]}}});return;}
    if(mode==='busy'||mode==='no-close'||mode==='controlled')return;
    const texts=req.params.prompt.filter(block=>block.type==='text').map(block=>block.text),content=texts.join('\\n');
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
    if(mode==='late-tool-503'||mode==='late-tool-no-output')update('tool_call_update',{toolCallId:'tool',status:'completed'});
    if(mode==='fresh-tool-503')update('tool_call',{toolCallId:'next',status:'completed'});
    const unavailable=['provider503','late-tool-503','fresh-tool-503'].includes(mode);
    if(unavailable||['model404','generic404','permission','auth-turn','spend-turn','partial-rpc','partial-auth','partial-spend'].includes(mode)){
      const status=unavailable?503:mode==='permission'?403:['auth-turn','partial-auth'].includes(mode)?401:['spend-turn','partial-spend'].includes(mode)?429:404;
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

      const nested=keep(spawn(process.execPath,process.argv.slice(1),{stdio:['pipe','pipe','ignore'],windowsHide:true}));
      nested.stdout.once('data',chunk=>reply(JSON.parse(chunk.toString()).result));
      nested.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'_hook',params:{kind:'direct'}})+'\\n');return;
    }
    const command=process.platform==='win32'?'cmd':process.env.FIELD_HOOK_NODE;
    const args=process.platform==='win32'?['/s','/c','.\\\\hook.cmd']:[path.join(agents,'hook.mjs')];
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
`);

export async function until(condition:()=>boolean,timeout=6000):Promise<void>{
  const deadline=Date.now()+timeout;
  while(!condition()){if(Date.now()>deadline)assert.fail('等待隔离 ACP 条件超时');await delay(10);}
}

export function fixture(t:TestContext,mode='ok',persisted=false,host:'codex'|'claude'='codex'){
  const temp=temporaryDirectory(),home=temp.directory,log=path.join(home,'rpc.jsonl'),control=path.join(home,'control.json'),script=path.join(home,'acp.mjs');
  writeFileSync(script,source,'utf8');writeFileSync(control,JSON.stringify({mode}),'utf8');
  const store=new Store(persisted?path.join(home,'fixture.db'):':memory:'),wires:AgyStdio[]=[];
  const adapter=new AgyAdapter(home,{},async input=>{const wire=await openAgyStdio(input);wires.push(wire);return wire;});
  const config:BridgeConfig={...DEFAULT_CONFIG,implicit:'never',agyRooms:true,agyBinary:process.execPath,agyCommand:[process.execPath,script,log,control],
    partnerProfiles:{agy:{source:'host'}}};
  const originalOpen=adapter.openOwned.bind(adapter);
  const check=adapter.checkLoginOwned.bind(adapter);
  const env={...process.env,HOME:home,USERPROFILE:home,FIELD_HOOK_NODE:process.execPath};
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>originalOpen({...input,env}));
  t.mock.method(adapter,'checkLoginOwned',(input:AgyOpenInput)=>check({...input,env}));
  const broker=new Broker(store,config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,home);
  const brokers=[broker];
  const rules={MEMBER_RULES_REVISION:'mr:agy-field',composeMemberRules:()=> 'isolated AGY rules',familySection:()=>''};
  broker.installRoomSupport(rules);
  const sender=store.register(registration(host,'source',{cwd:home})),target=store.placeholder('agy',home),room=store.rooms.create([sender.id,target.id]);
  broker.profiles.initialize(store.peer(target.id));
  const services=(broker as unknown as {roomServices:{agy:AgyRoomRuntime;instructions:import('../../broker/rooms/instructions.js').RoomInstructions}}).roomServices;
  const runtime=services.agy;
  const setMode=(next:string)=>writeFileSync(control,JSON.stringify({mode:next}),'utf8');
  const messages=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line) as {
    method:string;params:Record<string,unknown>;pid:number;id?:string;result?:unknown}):[];
  let number=0;
  const send=()=>store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,senderId:sender.id,callId:'message-'+(++number),body:'任务 '+number,
    addressees:[{peerId:target.id,replyRequired:true}]}).message;
  const status=()=>runtime.status(room.id)!;
  const start=async()=>{const message=send();await broker.pump();await until(()=>{
    const state=store.rooms.deliveryFor(message.id,target.id)?.state;return state!=='accepted'&&state!=='sending'&&state!=='runtimeQueued'&&!!status()?.turnFailure
      ||(state==='contextObserved'||state==='unknown')&&status()?.state==='ready'&&!status()?.turnFailure;
  });return message;};
  const due=()=>{const key='agyRoomStatus:'+target.id,current=store.setting<AgyRoomStatus>(key)!,pause=broker.providerPauses.ledger.member(target.id);
    store.setSetting(key,{...current,nextAt:Date.now()-1});
    if(pause)broker.providerPauses.ledger.setMember(target.id,{...pause,resumeAt:Date.now()-1});
  };
  const selector=()=>({actor:{host,sessionId:sender.sessionId!,memberId:sender.id,callId:'profile-'+(++number)},target_member_id:target.id});
  t.after(async()=>{try{for(const active of brokers.slice().reverse())await active.stop();}finally{store.close();await temp.cleanup();}});
  return{temp,home,script,log,control,store,adapter,broker,brokers,config,sender,target,room,runtime,instructions:services.instructions,rules,setMode,messages,send,start,status,due,selector,wires};
}

export async function restartFixture(t:TestContext,f:ReturnType<typeof fixture>){
  await f.brokers.at(-1)!.stop();
  const adapter=new AgyAdapter(f.home,{},async input=>{const wire=await openAgyStdio(input);f.wires.push(wire);return wire;});
  const open=adapter.openOwned.bind(adapter);
  const check=adapter.checkLoginOwned.bind(adapter);
  const env={...process.env,HOME:f.home,USERPROFILE:f.home};
  t.mock.method(adapter,'openOwned',(input:AgyOpenInput)=>open({...input,env}));
  t.mock.method(adapter,'checkLoginOwned',(input:AgyOpenInput)=>check({...input,env}));
  const broker=new Broker(f.store,f.config,{agy:adapter,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.home);
  broker.installRoomSupport(f.rules);f.brokers.push(broker);
  const runtime=(broker as unknown as {roomServices:{agy:AgyRoomRuntime}}).roomServices.agy;
  return{broker,runtime,adapter};
}
