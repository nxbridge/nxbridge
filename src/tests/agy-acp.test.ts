import {embeddedSource} from "../shared/embedded-source.js";
import assert from 'node:assert/strict';
import {ProviderPauses} from '../broker/health/provider-pause.js';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {appendFileSync,existsSync,mkdirSync,readFileSync,realpathSync,rmdirSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import type {AgyNativeRequest, AgyOpenInput, AgyPromptInput, AgyPromptReceipt, AgyRoute, AgyRuntimeEvents} from '../hosts/agy/contracts.js';
import {AgyStdio,openAgyStdio} from '../hosts/agy/stdio.js';
import {AGY_HOOK_CLAIM_RESERVE_MS,AGY_HOOK_ENTRY_ENV,AGY_HOOK_NODE_ENV,AGY_HOOK_TOKEN_ENV,createAgyLaunchHookBundle,createTranscriptCursor,findVerifiedAgyMidturnBatches,pinAgyTranscriptRoot,prependWindowsSystem32,removeAgyLaunchHookBundle,resolveSafeAgyTranscriptPath,scanAgyTranscriptBatches} from '../hosts/agy/hook-bundle.js';
import {AgyUserRequests} from '../broker/rooms/agy-user-requests.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {runAgyHook} from '../integration/hooks/agy-hook.js';
import {encodePeerMessage} from '../hosts/claude/claude-inbox.js';
import {inboundAdmission} from '../hosts/claude/claude-inbound.js';
import type {Endpoint, Message, ModelProfile, Peer, PermissionClass} from '../types.js';
import {processIdentity} from '../process/process.js';
import {processStartWallClock} from '../process/process-wall-time.js';
import {hookBudget,hookClockMs} from '../shared/time-budget.js';
import {Store} from '../storage/store.js';
import {memberStamp} from '../storage/effect-scope.js';
import {deliveryHealthKey,roomNoticeScope,type RuntimeNotice} from '../broker/health/contracts.js';
import {DeliveryHealth,STALE_DELIVERY_AGE_MS} from '../broker/health/delivery.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {SILENCE_MS} from '../broker/health/turn-health.js';
import {AgyRoomRuntime,type AgyRoomPorts,type Live} from '../broker/rooms/agy-runtime.js';
import {RoomRuntime,claimRoomBatch,saveRoomBatch,type BatchReceipt} from '../broker/rooms/runtime.js';
import {RoomWakeAdmission} from '../broker/rooms/wake-admission.js';
import {roomWakeWork} from '../broker/rooms/wake-policy.js';
import {RoomServices} from '../broker/rooms/services.js';
import {IMAGE_LIMITS} from '../media/contracts.js';
import {AGY_PROMPT_BATCH_CUTOFF_KEY} from '../storage/settings.js';
import {randomUUID} from 'node:crypto';
import {agyTaskContext} from '../broker/rooms/agy-context.js';
import {formationActivation,reserveFormationActivation} from '../broker/rooms/formation-activation.js';
import {PartnerProfiles} from '../broker/profiles/partner-profile.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {RoomDelivery,RoomMessage} from '../shared/room-model.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {registration} from './support/registration.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {fixture as brokerFixture} from './support/broker-fixture.js';
import {temporaryDirectory} from './support/temporary.js';

const fakeAgent =                                  embeddedSource("javascript", `
import {createInterface} from 'node:readline';
import {appendFileSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
const [log, mode, addDir] = process.argv.slice(2);
const id = 'saved-agy-session';
const configOptions = [
  {type:'select', id:'model', category:'model', currentValue:'gemini-a', options:[{value:'gemini-a',name:'Gemini A'},{value:'gemini-b',name:'Gemini B'}]},
  {type:'select', id:'thought_level', category:'thought_level', currentValue:'low', options:[{value:'low',name:'Low'},{value:'high',name:'High'}]},
];
if(['recommended-profile','recommended-dynamic-effort'].includes(mode))configOptions[0].options.push({value:'gemini-4-neon',name:'Gemini 4 Neon'});
if(mode==='recommended-options-unavailable')configOptions.splice(1,1);
if(mode==='future-options')for(const option of configOptions)option.type='future-select';
if(mode==='current-only')configOptions[0].options=[];
if(mode==='full-label')configOptions[0].options.push({value:'complete',name:'Gemini B (High)'});
if(mode==='duplicate-label')configOptions[1].options.push({value:'another',name:'High'});
if(mode==='unknown-effort')configOptions[1].options=[];
if(mode==='display-labels')configOptions[0].options.push(...[
  'Bearer private','sk-hidden','https://u:p@example.test','token=private','换\\n行','反\\u202e转','名称 '.repeat(32)+'长',
  'Shared','SHARED','中文模型 (高)','Gemini 3.1 Pro (Preview)','C++','Flash Lite','Overflow',
].map((name,index)=>({value:'internal-'+index,name})));
if(mode==='empty-options')configOptions.length=0;
if(mode==='partial-options')configOptions[0].options.push({futureValue:'gemini-c'});
const profileReply=()=>mode==='snake-options'?{config_options:configOptions.map(({currentValue,...option})=>({...option,current_value:currentValue}))}:{configOptions};
if(mode==='cancel-second') {
  configOptions[0].currentValue='gemini-2.5-pro';
  configOptions[0].options=[{value:'gemini-2.5-pro',name:'Gemini'},{value:'gpt-6.2-sol',name:'GPT'}];
}
let promptCount=0;
let promptId;
let closeId;
let bridge;
const hookChildren=[];
const killHooks=()=>{
  for(const item of hookChildren){
    try{item.h.stdin?.end();}catch{}
    try{if(item.childPid)process.kill(item.childPid);}catch{}
    try{item.h.kill();}catch{}
    try{item.h.stdout?.destroy();}catch{}
  }
  hookChildren.length=0;
};
const cleanupAll=()=>{
  try{bridge?.stdin.end();}catch{}
  killHooks();
};
process.on('exit',cleanupAll);
const send = data => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...data})+'\\n');
const finish = stopReason => {
  if(stopReason==='end_turn')send(update('agent_message_chunk',{content:{type:'text',text:'fixture completed'}}));
  send({id:promptId,result:{stopReason}});
};
const inbound = (requestId,method,params) => send({id:requestId,method,params:{sessionId:id,...params}});
const nativePermission=(requestId,sessionId=id)=>inbound(requestId,'session/request_permission',{
  sessionId,toolCall:{toolCallId:'startup-option',title:'打开时确认'},options:[{optionId:'once',name:'仅本次允许',kind:'allow_once'}],
});
const nativeForm=requestId=>({id:requestId,method:'elicitation/create',params:{
  sessionId:id,mode:'form',message:'打开时填写',requestedSchema:{type:'object',properties:{value:{type:'string'}},required:['value']},
}});
const update=(sessionUpdate,fields)=>({method:'session/update',params:{sessionId:id,update:{sessionUpdate,...fields}}});
const batch=(...frames)=>process.stdout.write(frames.map(data=>JSON.stringify({jsonrpc:'2.0',...data})+'\\n').join(''));
const compactMenu=()=>update('available_commands_update',{availableCommands:mode==='compact-unadvertised'?[]:
  mode==='compact-duplicate'?[{name:'compact'},{name:'compact',description:'Workspace routine'}]:[{name:'compact',description:''}]});
createInterface({input:process.stdin}).on('close',cleanupAll).on('line', line => {
  const request = JSON.parse(line);
  appendFileSync(log, JSON.stringify(request)+'\\n');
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
        appendFileSync(log,JSON.stringify({mockBridgePid:bridge.pid})+'\\n');
      }
      if(mode.startsWith('compact-'))send(compactMenu());
      reply({sessionId:id,...profileReply()});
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
      reply({sessionId:id,...profileReply()});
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
      if (mode==='native'||mode==='native-continue-after-cancel') inbound('permission','session/request_permission',{
        toolCall:{toolCallId:'tool',title:'测试命令'},
        options:[{optionId:'once',name:'仅本次允许',kind:'allow_once'},{optionId:'deny',name:'拒绝',kind:'reject_once'}],
      });
      else if (mode==='background'||mode==='background-exits'&&promptCount===1) {
        send(update('agent_message_chunk',{content:{type:'text',text:'fixture completed'}}));
        batch({id:promptId,result:{stopReason:'end_turn'}},update('tool_call',{toolCallId:'background'}),
          update('tool_call_update',{toolCallId:'unrelated',status:'completed'}),
          update('tool_call_update',{toolCallId:'background',status:null,title:'display patch'}));
      } else if (mode==='trailing-updates') {
        send(update('agent_message_chunk',{content:{type:'text',text:'fixture completed'}}));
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
          send(update('agent_message_chunk',chunk));
          batch({id:promptId,result:{stopReason:'end_turn'}},update('agent_message_chunk',chunk));
          break;
        case 'empty_complete': send({id:promptId,result:{stopReason:'end_turn'}});break;
        case 'truncated': finish('max_tokens');break;
        case 'disconnect': process.exit(0);
      }
      reply({});
      break;
    }
    case '_fixture/spawn_hook':{
      const spawnMode=request.params?.mode??'official';
      const killLater=(h,childPid)=>{
        hookChildren.push({h,childPid});
      };
      if(spawnMode==='kill'){
        killHooks();
        reply({});
        break;
      }
      if(spawnMode==='tool_direct'){
        const h=spawn(process.execPath,['-e','process.stdin.resume();setTimeout(()=>process.exit(0),15000);'],{stdio:['pipe','ignore','ignore'],windowsHide:true});
        killLater(h,h.pid);
        reply({pid:h.pid});
        break;
      }
      const waitPid=(h)=>{
        let buf='',done=false;
        const finish=(res)=>{if(done)return;done=true;reply(res);};
        h.stdout.on('data',chunk=>{
          buf+=chunk.toString();
          const nl=buf.indexOf('\\n');
          if(nl>=0){
            const pid=Number(buf.slice(0,nl).trim());
            killLater(h,pid);
            finish({pid});
          }
        });
        h.on('exit',code=>{finish({error:'spawn_exit_'+code});});
      };
      if(spawnMode==='tool_shell'){
        const script='console.log(process.pid);process.stdin.resume();setTimeout(()=>process.exit(0),15000);';
        const h=process.platform==='win32'
          ?spawn('cmd',['/s','/c','""%NXBRIDGE_AGY_HOOK_NODE%" -e "'+script+'""'],{env:process.env,stdio:['pipe','pipe','ignore'],windowsHide:true,windowsVerbatimArguments:true})
          :spawn('/bin/sh',['-c',JSON.stringify(process.execPath)+' -e '+JSON.stringify(script)],{stdio:['pipe','pipe','ignore']});
        waitPid(h);
        break;
      }
      const agentsDir=path.join(addDir,'.agents');
      const hooksJson=JSON.parse(readFileSync(path.join(agentsDir,'hooks.json'),'utf8'));
      const cmd=hooksJson['nxbridge-midturn'].PreInvocation[0].command;
      if(spawnMode==='tool_nested'){

        const inner=process.platform==='win32'
          ?'const {spawn}=require("node:child_process");const c=spawn("cmd",["/s","/c",'+JSON.stringify(cmd)+'],{cwd:'+JSON.stringify(agentsDir)+',stdio:["pipe","pipe","ignore"],windowsHide:true});c.stdout.pipe(process.stdout);process.stdin.resume();setTimeout(()=>process.exit(0),15000);process.stdin.on("end",()=>{try{c.kill();}catch{}process.exit(0);});'
          :'const {spawn}=require("node:child_process");const c=spawn("/bin/sh",["-c",'+JSON.stringify(cmd)+'],{cwd:'+JSON.stringify(agentsDir)+',stdio:["pipe","pipe","ignore"]});c.stdout.pipe(process.stdout);process.stdin.resume();setTimeout(()=>process.exit(0),15000);process.stdin.on("end",()=>{try{c.kill();}catch{}process.exit(0);});';
        const outer='const {spawn}=require("node:child_process");const c=spawn(process.execPath,["-e",'+JSON.stringify(inner)+'],{stdio:["pipe","pipe","ignore"],windowsHide:true});c.stdout.pipe(process.stdout);process.stdin.resume();setTimeout(()=>process.exit(0),15000);process.stdin.on("end",()=>{try{c.stdin.end();}catch{}try{c.kill();}catch{}process.exit(0);});';
        const h=spawn(process.execPath,['-e',outer],{stdio:['pipe','pipe','ignore'],windowsHide:true});
        waitPid(h);
        break;
      }
      if(spawnMode==='tool_deep'){

        const runner=process.platform==='win32'
          ?'const {spawn}=require("node:child_process");const c=spawn("cmd",["/s","/c",'+JSON.stringify(cmd)+'],{cwd:'+JSON.stringify(agentsDir)+',stdio:["pipe","pipe","ignore"],windowsHide:true});c.stdout.pipe(process.stdout);process.stdin.resume();setTimeout(()=>process.exit(0),15000);process.stdin.on("end",()=>{try{c.kill();}catch{}process.exit(0);});'
          :'const {spawn}=require("node:child_process");const c=spawn("/bin/sh",["-c",'+JSON.stringify(cmd)+'],{cwd:'+JSON.stringify(agentsDir)+',stdio:["pipe","pipe","ignore"]});c.stdout.pipe(process.stdout);process.stdin.resume();setTimeout(()=>process.exit(0),15000);process.stdin.on("end",()=>{try{c.kill();}catch{}process.exit(0);});';
        const h=spawn(process.execPath,['-e',runner],{stdio:['pipe','pipe','ignore'],windowsHide:true});
        waitPid(h);
        break;
      }
      const h=process.platform==='win32'
        ?spawn('cmd',['/s','/c',cmd],{cwd:agentsDir,env:process.env,stdio:['pipe','pipe','ignore'],windowsHide:true})
        :spawn('/bin/sh',['-c',cmd],{cwd:agentsDir,env:process.env,stdio:['pipe','pipe','ignore']});
      waitPid(h);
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
    case '_fixture/catalog':
      for(const option of configOptions)option.type='select';
      configOptions[1].options.push({value:'xhigh',name:'XHigh'});
      send(update('config_option_update',{configOptions}));
      reply({});
      break;
    case 'session/set_config_option':
      if(mode==='reject-profile'){send({id:request.id,error:{code:-32602,message:'rejected'}});break;}
      configOptions.find(option=>option.id===request.params.configId).currentValue=request.params.value;
      if(mode==='recommended-dynamic-effort'&&request.params.configId==='model')configOptions.splice(1,1);
      if(mode==='dynamic-unknown-effort'&&request.params.configId==='model')configOptions[1].options=[];
      if(mode==='no-model-echo'&&request.params.value==='gemini-b'){reply({});break;}
      if(mode==='empty-profile-reply'){reply({configOptions:[]});break;}
      reply(profileReply());
      break;
    case 'session/close':
      if(mode==='invalid-stop-rejected-close'){send({id:request.id,error:{code:-32601}});break;}
      if(mode==='invalid-stop-pause-close'){closeId=request.id;break;}
      cleanupAll();
      reply({});
      break;
    default:
      if (request.id==='permission') {
        if(mode==='invalid-stop-private')break;
        if (request.result.outcome.outcome==='cancelled') {finish(mode==='native-continue-after-cancel'?'end_turn':'cancelled');break;}
        inbound('form','elicitation/create',{mode:'form',message:'选择运行参数',requestedSchema:{type:'object',
          properties:{choice:{type:'string',enum:['a','b']},count:{type:'integer',minimum:1}},required:['choice','count']}});
      } else if (request.id==='form') finish('end_turn');
  }
});
process.stdin.on('end',cleanupAll);
process.stdin.on('close',cleanupAll);
`);

function readLaunchHookToken(addDir:string):string{
  const launchId=path.basename(addDir);
  const tokenFile=path.join(path.dirname(path.dirname(addDir)),'tokens',launchId+'.json');
  return (JSON.parse(readFileSync(tokenFile,'utf8')) as {token:string}).token;
}

function createHookEntryStub(dir:string):string{
  const entry=path.join(dir,'test-hook-entry.mjs');
  writeFileSync(entry,'process.stdout.write(String(process.pid)+"\\n");process.stdin.resume();const t=setTimeout(()=>process.exit(0),15000);process.stdin.on("end",()=>{clearTimeout(t);process.exit(0);});\n');
  return entry;
}

function fixture(t: TestContext, modes: string[], events?: AgyRuntimeEvents, permission: PermissionClass = 'unknown') {
  const temporary=temporaryDirectory(),home=temporary.directory;
  const log = path.join(home, 'wire.jsonl');

  const script = path.join(home, 'acp.mjs');
  writeFileSync(script, fakeAgent, 'utf8');
  const wires: AgyStdio[] = [];
  const launchInputs: {cwd:string;env:NodeJS.ProcessEnv;addDirs?:readonly string[]}[] = [];
  const cleanup: Array<()=>Promise<void>>=[];

  class FixtureAdapter extends AgyAdapter {
    override openOwned(input:AgyOpenInput){
      return super.openOwned({...input,env:input.env??isolatedAgyEnv(home)});
    }
  }
  const adapter = () => new FixtureAdapter(home, events, async input => {
    launchInputs.push({cwd:input.cwd,env:input.env,addDirs:input.addDirs});

    const overridden=new Set(Object.keys(input.env??{}).map(key=>process.platform==='win32'?key.toUpperCase():key));
    const childEnv=prependWindowsSystem32({...Object.fromEntries(Object.entries(process.env).filter(([key])=>!overridden.has(process.platform==='win32'?key.toUpperCase():key))),...input.env});
    const child = spawn(process.execPath, [script, log, modes.shift() ?? 'normal', input.addDirs?.[0] ?? ''], {
      cwd: input.cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const exited = once(child, 'close');
    const wire = new AgyStdio(child, async () => {child.stdin!.end(); await exited;}, permission);
    wires.push(wire);
    return wire;
  });
  t.after(async () => {
    try{for(const stop of cleanup)await stop();}
    finally{try{await Promise.all(wires.map(wire=>wire.close()));}finally{await temporary.cleanup();}}
  });
  const input: AgyOpenInput = {
    scope: {roomId: 'room', memberId: 'agy', membershipId: 'member-one'}, cwd: home, executable: process.execPath, intent: 'create',
  };
  const messages = (): Record<string, any>[] => existsSync(log)?readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
  const count = (method: string) => messages().filter(message => message.method === method).length;
  return {adapter,input,messages,count,wires,launchInputs,beforeCleanup:(stop:()=>Promise<void>)=>cleanup.push(stop)};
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
  const usage:number[]=[];
  adapter.bindRoomEvents({contextUsage:(_route,tokens)=>usage.push(tokens)});
  const {route}=await adapter.openOwned({...f.input,env:isolatedAgyEnv(f.input.cwd)});
  assert.equal(await adapter.compactIdle(route,()=>true),undefined);
  await adapter.sendOwned(route,prompt([]));
  assert.deepEqual(await adapter.compactIdle(route,()=>true),{state:'observed',stopReason:'end_turn',producedOutput:false});
  assert.equal(adapter.contextRecoveryNeeded(route),true);
  assert.deepEqual(usage,[500000],'仅有普通工作提示提供当前上下文用量');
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
  assert.deepEqual(await a.compactIdle(permitted.route,()=>true),{state:'observed',stopReason:'cancelled',producedOutput:false});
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

  const deadline=performance.now()+4000;
  while(!ready()){
    if(performance.now()>=deadline)assert.fail('等待房间原生事实超时');
    await delay(15);
  }
}

function roomFixture(t:TestContext,modes:string[],options:Partial<AgyRoomPorts>={},permission:PermissionClass='unknown'){
  const f=fixture(t,modes,undefined,permission),store=new Store(':memory:'),adapter=f.adapter();
  const config={...DEFAULT_CONFIG,agyBinary:process.execPath,questionTimeoutMs:1500};
  const held:{message:RoomMessage;delivery:RoomDelivery;code:string}[]=[];
  const runtime=new AgyRoomRuntime(store,config,adapter,{
    wakeWork:work=>work.filter(original=>original.message.intent!=='progress'),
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
  const send=(sender:Peer,roomId:string,callId:string,intent:RoomMessage['intent']='message',extra:{inReplyTo?:string}={})=>{
    const room=store.rooms.room(roomId)!;

    const addressees=intent==='message'?store.rooms.members(roomId).filter(m=>store.peer(m.peerId).host==='agy')
      .map(({peerId})=>({peerId,replyRequired:false})):[];
    const accepted=store.rooms.accept({roomId,senderId:sender.id,callId,expectedRevision:room.revision,body:'测试原文 '+callId,intent,addressees,...(extra.inReplyTo?{inReplyTo:extra.inReplyTo}:{})});
    runtime.rememberOrigin(accepted.message,{host:sender.host,sessionId:sender.sessionId!,memberId:sender.id,callId});
    return accepted.message;
  };
  return{...f,store,config,adapter,runtime,pair,promote,send,held};
}

test('状态起点在 Gemini 重复放行期间保留，旧等待不补时间',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const f=roomFixture(t,[]),membership=f.promote(f.pair('visibility'));
  const {peerId:memberId,id:membershipId,roomId}=membership,key='agyRoomStatus:'+memberId;
  f.store.updatePeer(memberId,{sessionId:'现有会话'});
  f.runtime.resumeDelivery(memberId);
  assert.equal(f.runtime.status(roomId)?.since,1000);
  t.mock.timers.tick(180_000);
  f.runtime.resumeDelivery(memberId);
  assert.equal(f.runtime.status(roomId)?.since,1000);
  f.store.setSetting(key,{state:'held',memberId,membershipId,code:'agy_recovery_resetting'});
  f.runtime.resumeDelivery(memberId);
  assert.equal(f.runtime.status(roomId)?.since,undefined);
  f.store.updatePeer(memberId,{enabled:false});
  f.runtime.poll();
  assert.equal(f.runtime.status(roomId)?.since,undefined);
  f.store.updatePeer(memberId,{enabled:true});
  f.runtime.resumeDelivery(memberId);
  assert.equal(f.runtime.status(roomId)?.since,181_000);
});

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
    wakeWork:()=>[],render:async()=>({content:[],count:0}),wake:()=>{},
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
    ['image-rejected',{state:'unknown',code:'agy_rpc_-32000',producedOutput:false,recoveryPossible:true,imageRejection:{status:415}}],
    ['invalid-params',{state:'not_processed',code:'agy_rpc_-32602'}],
    ['missing-method',{state:'not_processed',code:'agy_rpc_-32601'}],
    ['invalid-with-update',{state:'unknown',code:'agy_rpc_-32602',producedOutput:true,recoveryPossible:true}],
    ['session-absent',{state:'unknown',code:'agy_rpc_-32002',producedOutput:false,recoveryPossible:true}],
    ['bare-server-error',{state:'unknown',code:'agy_rpc_-32000',producedOutput:false,recoveryPossible:true}],
    ['auth-prompt',{state:'unknown',code:'agy_login_required',producedOutput:false,retryReady:true,providerError:{code:'agy_login_required',upstreamStatus:'UNAUTHENTICATED',model:'gemini-a'}}],
    ['quota-with-tool',{state:'unknown',code:'agy_quota',producedOutput:true,providerError:{code:'agy_quota',upstreamStatus:'RESOURCE_EXHAUSTED',model:'gemini-a'}}],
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
  assert.deepEqual(await sending, {state:'observed',stopReason:'end_turn',producedOutput:true,modelResponse:true});
  assert.deepEqual(receipts, [{state:'submitted'},{state:'observed',stopReason:'end_turn',producedOutput:true,modelResponse:true}]);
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
  assert.deepEqual(await a.sendOwned(route, prompt([])), {state:'unknown',code:'agy_stop_unverified',producedOutput:false,recoveryPossible:true});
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

test('Gemini 关闭回调失败时，恢复先重放持久存根，提交前不启动新进程',async t=>{
  const closed:string[]=[];
  let blocked=true;
  const f=fixture(t,['normal'],{generationClosed:route=>{
    closed.push(route.generation);
    if(blocked)throw Error('隔离关闭提交失败');
  }});
  const first=f.adapter(),{route}=await first.openOwned(f.input),records=new AgyRuntimeRecords(first.home);
  await first.closeOwned(route);
  const second=f.adapter(),resume=()=>second.openOwned({...f.input,intent:'resume',expectedSessionId:route.sessionId});
  await assert.rejects(resume(),/隔离关闭提交失败/);
  assert.equal(f.wires.length,1);
  assert.equal(records.get(route)?.generation,route.generation);
  assert.equal(records.get(route)?.phase,'closed');
  blocked=false;
  const next=await resume();
  assert.notEqual(next.route.generation,route.generation);
  assert.deepEqual(closed,[route.generation,route.generation,route.generation]);
  await second.closeOwned(next.route);
});

test('原生接线只有在工具完结后才能获准恢复，拒绝授权不会消耗机会',async t=>{
  const closed:string[]=[];
  const f=fixture(t,['invalid-stop-active'],{generationClosed:route=>closed.push(route.generation)}),a=f.adapter(),{route}=await a.openOwned(f.input);
  assert.deepEqual(await a.sendOwned(route,prompt([])),{state:'unknown',code:'agy_stop_unverified',producedOutput:true});
  assert.equal(a.heldRecovery(route),'agy_recovery_active_tools');
  assert.equal(await a.recoverHeld(route,()=>assert.fail('还有工具在运行')),false);
  assert.equal(f.count('session/close'),0);
  await f.wires[0]!.notify('_fixture/complete_tool',{});
  await until(()=>a.heldRecovery(route)==='available');
  await assert.rejects(a.recoverHeld(route,()=>{throw Error('房间已暂停');}),/房间已暂停/);
  assert.equal(a.heldRecovery(route),'available');
  assert.deepEqual(closed,[]);
  assert.equal(await a.recoverHeld(route,()=>{}),true);
  assert.deepEqual(closed,[route.generation]);
  assert.equal(f.count('session/close'),1);
});

test('有未结算的原生确认请求时不恢复关闭，也不代答',async t=>{
  const request=pendingValue<AgyNativeRequest>(),f=fixture(t,['invalid-stop-private'],{nativeRequest:value=>request.resolve(value)}),a=f.adapter();
  const {route}=await a.openOwned(f.input);
  a.activateOwned(route);
  assert.deepEqual(await a.sendOwned(route,prompt([])),{state:'unknown',code:'agy_stop_unverified',producedOutput:false});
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
  assert.deepEqual(await a.sendOwned(route,prompt([])),{state:'unknown',code:'agy_stop_unverified',producedOutput:false});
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
  assert.deepEqual(await a.sendOwned(next,prompt([])),{state:'unknown',code:'agy_stop_unverified',producedOutput:false,recoveryPossible:true});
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
  assert.deepEqual(await a.sendOwned(route,prompt([])),{state:'unknown',code:'agy_quota',retryReady:true,producedOutput:false,
    providerError:{code:'agy_quota',upstreamStatus:'RESOURCE_EXHAUSTED',model:'gemini-a'}});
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
  assert.deepEqual(await sending, {state:'observed',stopReason:'cancelled',producedOutput:false});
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

for(const source of ['config','explicit'] as const)test(`Gemini 未提供${source==='config'?'配置指定':'明确选定'}的模型时报告失败，按宿主实际设置继续投递`,async t=>{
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
  assert.equal(broker.profiles.view(store.peer(target.id)).delivery_held,false);
  assert.equal(broker.profiles.intent(store.peer(target.id))!.error!.code,'agy_profile_unsupported');
  await until(()=>f.count('session/prompt')===1);
  assert.notEqual(store.rooms.deliveryFor(original.id,target.id)?.state,'accepted');
  assert.equal(store.peer(target.id).model,'gemini-a');assert.equal(f.count('session/new'),1);
  assert.equal(f.count('session/set_config_option'),0);
  const second=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'explicit-second',body:'继续使用当前模型',
    addressees:[{peerId:target.id,replyRequired:false}]}).message;
  await broker.pump();await until(()=>store.rooms.deliveryFor(second.id,target.id)?.state==='contextObserved');
  assert.equal(store.peer(target.id).model,'gemini-a');assert.equal(f.count('session/new'),1);
});

for(const mode of ['future-options','empty-options','partial-options'] as const)test('无法识别或未完整列出的模型目录只显示未知并继续投递：'+mode,async t=>{
  const f=fixture(t,[mode]),store=new Store(':memory:'),agy=f.adapter();
  const broker=new Broker(store,{...DEFAULT_CONFIG,agyBinary:process.execPath,implicit:'never'},
    {agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});broker.installRoomSupport();
  const sender=store.register(registration('codex','future-options',{cwd:f.input.cwd})),target=store.placeholder('agy',f.input.cwd),room=store.rooms.create([sender.id,target.id]);
  broker.profiles.set(target,{model:'gemini-c'});
  const message=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'future-options',body:'目录未知也继续收信',
    addressees:[{peerId:target.id,replyRequired:false}]}).message;
  await broker.pump();await until(()=>store.rooms.deliveryFor(message.id,target.id)?.state==='contextObserved');
  assert.equal(broker.profiles.view(store.peer(target.id)).status,'unknown');
  assert.equal(broker.profiles.view(store.peer(target.id)).delivery_held,false);
  assert.equal(broker.profiles.view(store.peer(target.id)).verification_pending,false);
  assert.equal(broker.profiles.needsReconciliation(store.peer(target.id),broker.profiles.intent(store.peer(target.id))!),false);
  assert.notEqual(broker.profiles.intent(store.peer(target.id))?.error?.code,'agy_profile_unsupported');
  const copy=store.rooms.deliveryFor(message.id,target.id);
  const next=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'unknown-second',body:'继续原会话',
    addressees:[{peerId:target.id,replyRequired:false}]}).message;
  await broker.pump();await until(()=>store.rooms.deliveryFor(next.id,target.id)?.state==='contextObserved');
  assert.equal(broker.profiles.view(store.peer(target.id)).status,'unknown');
  assert.deepEqual(store.rooms.deliveryFor(message.id,target.id),copy);assert.equal(f.count('session/set_config_option'),0);
  assert.equal(store.events().filter(event=>event.type==='partner.profile.failed').length,0);
  assert.equal(f.count('session/new'),1);
  assert.equal(store.events().filter(event=>event.type==='agy.profile.options').length,1);
});

test('原生已确认当前模型时，目录没有可选列表也无需再次切换或报告不支持',async t=>{
  const f=fixture(t,['current-only']),adapter=f.adapter(),{route}=await adapter.openOwned(f.input);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer,endpoint={runtimeId:route.generation} as Endpoint;
  assert.equal((await adapter.setProfile(peer,endpoint,{model:'gemini-a'},()=>{})).model,'gemini-a');
  assert.equal(f.count('session/set_config_option'),0);await adapter.closeOwned(route);
});

test('Gemini 选项只列可唯一选回的安全显示名，隐藏凭据、控制字符、超长项和内部编号',async t=>{
  const f=fixture(t,['display-labels']),adapter=f.adapter(),{route}=await adapter.openOwned(f.input);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer,endpoint={runtimeId:route.generation} as Endpoint;
  try{
    assert.deepEqual(adapter.profileChoices(peer,endpoint,{model:'Missing'}),{
      model:['Gemini A','Gemini B','中文模型 (高)','Gemini 3.1 Pro (Preview)','C++','Flash Lite'],effort:['Low','High'],issue:'missing',
    });
  }finally{await adapter.closeOwned(route);}
});

test('Gemini 未核实的旧读数不能免去下一次明确设置，完整回执到达后再确认',async t=>{
  const invalidated:AgyRoute[]=[],f=fixture(t,['no-model-echo'],{providerInvalidated:route=>invalidated.push(route)});
  const adapter=f.adapter(),{route}=await adapter.openOwned(f.input);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer,endpoint={runtimeId:route.generation} as Endpoint;
  try{
    adapter.activateOwned(route);
    await assert.rejects(adapter.setProfile(peer,endpoint,{model:'gemini-b'},()=>{}),{code:'agy_profile_unverified',uncertain:true});
    assert.deepEqual(invalidated,[route]);
    assert.deepEqual(adapter.modelProfile(peer),{model:'gemini-a',effort:'low'});
    assert.deepEqual(adapter.modelProfile(peer,'provider'),{effort:'low'});
    assert.equal(adapter.readProfile(peer,endpoint),undefined);
    assert.equal(adapter.profileChoices(peer,endpoint,{}),undefined);
    await adapter.setProfile(peer,endpoint,{model:'gemini-a'},()=>{});
    assert.equal(f.count('session/set_config_option'),2);
    assert.equal(adapter.readProfile(peer,endpoint)?.model,'gemini-a');
    assert.equal(adapter.modelProfile(peer,'provider').model,'gemini-a');
    assert.deepEqual(invalidated,[route]);
  }finally{await adapter.closeOwned(route);}
});

for(const [mode,missing,request,canonical] of [
  ['unknown-effort','effort',{model:'Gemini B'},{model:'gemini-b'}],
  ['current-only','model',{effort:'High'},{effort:'high'}],
] as const)test('Gemini 单项设置按可核实的显示名保存原生值，涉及未知目录时整次等待：'+missing,async t=>{
  const {f,adapter,broker,store,agy,route,selector,sync}=await profileFixture(t,mode);
  const peer=store.peer(agy.id),endpoint=store.endpoint(peer.id)!;
  try{
    const choice={model:'Gemini B',effort:'high'},previous={model:'gemini-a',effort:'low'};
    for(const optionalRecommendations of [[],[missing]] as const){
      assert.equal(adapter.profilePlan(peer,endpoint,choice,false,optionalRecommendations),undefined);
      await assert.rejects(adapter.setProfile(peer,endpoint,choice,()=>{},{optionalRecommendations,
        beforeSubmit:()=>assert.fail('预检尚未通过')}),{code:'agy_profile_unverified',uncertain:true,phase:'prepare',catalogMiss:true});
    }
    assert.equal(f.count('session/set_config_option'),0);
    assert.deepEqual(adapter.readProfile(peer,endpoint),previous);
    assert.deepEqual(adapter.profilePlan(peer,endpoint,request)?.resolved,canonical);
    await broker.dispatch('partner.profile',{...selector,action:'set',...request});
    await sync();
    const intent=broker.profiles.intent(store.peer(agy.id))!;
    assert.equal(intent.status,'applied');
    assert.deepEqual(intent.requested,request);
    assert.deepEqual(intent.resolved,canonical);
    assert.equal(intent.warnings,undefined);
    assert.deepEqual(adapter.readProfile(peer,endpoint),{...previous,...canonical});
    assert.equal(f.count('session/set_config_option'),1);
  }finally{await adapter.closeOwned(route);}
});

for(const mode of ['recommended-dynamic-effort','dynamic-unknown-effort'])test('Gemini 切换模型后强度目录才改变，保留部分生效证据且不再补交：'+mode,async t=>{
  const f=fixture(t,[mode]),adapter=f.adapter(),{route}=await adapter.openOwned(f.input);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer,endpoint={runtimeId:route.generation} as Endpoint;
  try{
    const choice={model:'Gemini B (High)',effort:'low'},optionalRecommendations=['effort'] as const;
    assert.deepEqual(adapter.profilePlan(peer,endpoint,choice,false,optionalRecommendations)?.combined,{model:'gemini-b',effort:'high'});
    await assert.rejects(adapter.setProfile(peer,endpoint,choice,()=>{},{optionalRecommendations}),(error:unknown)=>{
      assert.ok(error instanceof DeliveryError);
      assert.ok('catalogMiss' in error&&error.catalogMiss===false);
      assert.equal('phase' in error,false);
      if(mode==='recommended-dynamic-effort'){
        assert.equal(error.code,'agy_profile_unsupported');
        assert.ok('effectiveProfile' in error);
        assert.deepEqual(error.effectiveProfile,{model:'gemini-b',effort:undefined});
      }else{
        assert.equal(error.code,'agy_profile_unverified');
        assert.ok('lastObservedProfile' in error);
        assert.deepEqual(error.lastObservedProfile,{model:'gemini-b',effort:'low'});
      }
      return true;
    });
    assert.equal(f.count('session/set_config_option'),1);
  }finally{await adapter.closeOwned(route);}
});

test('snake_case 模型目录及设置回执沿用同会话，成功核对实际模型',async t=>{
  const f=fixture(t,['snake-options']),adapter=f.adapter(),{route}=await adapter.openOwned(f.input);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer,endpoint={runtimeId:route.generation} as Endpoint;
  assert.equal(adapter.modelProfile(peer).model,'gemini-a');
  assert.equal((await adapter.setProfile(peer,endpoint,{model:'gemini-b'},()=>{})).model,'gemini-b');
  assert.equal(f.count('session/set_config_option'),1);assert.equal(f.count('session/new'),1);await adapter.closeOwned(route);
});

test('模型设置的空目录回执保持未核实，不冒充明确失败或阻止同会话后续轮次',async t=>{
  const f=fixture(t,['empty-profile-reply']),adapter=f.adapter(),{route}=await adapter.openOwned(f.input);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer,endpoint={runtimeId:route.generation} as Endpoint;
  await assert.rejects(adapter.setProfile(peer,endpoint,{model:'gemini-b'},()=>{}),
    (error:unknown)=>error instanceof DeliveryError&&error.code==='agy_profile_unverified'&&error.uncertain);
  assert.equal((await adapter.sendOwned(route,prompt([]))).state,'observed');
  assert.equal(f.count('session/new'),1);await adapter.closeOwned(route);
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
  assert.deepEqual(a.readProfile(peer,endpoint),{model:'gemini-a',effort:'low'});
  assert.equal(a.readProfile(peer,{...endpoint,active:false}),undefined);
  assert.equal(a.readProfile(peer,{...endpoint,runtimeId:'other-generation'}),undefined);
  assert.equal(a.roomProfile(peer,{...endpoint,runtimeId:'other-generation'}),undefined);
  let writes=0;
  const submit={beforeSubmit:()=>{writes++;}};
  await assert.rejects(a.setProfile(peer, endpoint, {model:'gemini-a',effort:'missing'}, guard,submit), {code:'agy_profile_unsupported'});
  assert.equal(f.count('session/set_config_option'), 0);
  assert.equal(writes,0);
  const choice={model:'Gemini B',effort:'High'};
  assert.deepEqual(a.profilePlan(peer,endpoint,choice)?.resolved,{model:'gemini-b',effort:'high'});
  await assert.rejects(a.setProfile(peer,endpoint,choice,guard,{beforeSubmit:()=>{throw new BridgeError('session_changed','已换代');}}),
    {code:'session_changed'});
  assert.equal(f.count('session/set_config_option'),0);
  assert.deepEqual(await a.setProfile(peer,endpoint,choice,guard,submit),{model:'gemini-b',effort:'high'});
  await a.setProfile(peer,endpoint,choice,guard,submit);
  assert.equal(writes,2);
  assert.equal(f.count('session/set_config_option'), 2);
  assert.deepEqual(a.modelProfile(peer), {model:'gemini-b',effort:'high'});
  assert.deepEqual(a.roomProfile(peer,endpoint),{model:'gemini-b',effort:'high'});
  await assert.rejects(a.setProfile(peer, endpoint, {model:'gemini-a',effort:'missing'}, guard,submit), {
    code:'agy_profile_unsupported',catalogMiss:true,
  });
  assert.equal(writes,2);
  assert.equal(f.count('session/set_config_option'),2);
  assert.deepEqual(a.readProfile(peer,endpoint),{model:'gemini-b',effort:'high'});
  await a.closeOwned(route);
  assert.equal(a.roomProfile(peer,endpoint),undefined);
});

test('Gemini 分步写入时逐项登记，第二步失去提交资格后只回读第一步的实际结果',async t=>{
  const f=fixture(t,['normal']),adapter=f.adapter(),{route}=await adapter.openOwned(f.input);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer,endpoint={runtimeId:route.generation} as Endpoint;
  let steps=0;
  try{
    await assert.rejects(adapter.setProfile(peer,endpoint,{model:'gemini-b',effort:'high'},()=>{},{
      beforeSubmit:()=>{if(++steps===2)throw new BridgeError('session_changed','原设置已失效');},
    }),{code:'session_changed',uncertain:true});
    assert.equal(steps,2);
    assert.deepEqual(f.messages().filter(m=>m.method==='session/set_config_option').map(m=>m.params.configId),['model']);
    assert.deepEqual(adapter.readProfile(peer,endpoint),{model:'gemini-b',effort:'low'});
  }finally{await adapter.closeOwned(route);}
});

for(const mode of ['normal','reject-profile'])test('Gemini 提交后撤权，迟到的设置回执不能改写成员或继续写强度：'+mode,async t=>{
  const observed:ModelProfile[]=[],invalidated:AgyRoute[]=[];
  const f=fixture(t,[mode],{profileObserved:(_route,profile)=>observed.push(profile),providerInvalidated:route=>invalidated.push(route)});
  const adapter=f.adapter(),{route}=await adapter.openOwned(f.input);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer,endpoint={runtimeId:route.generation} as Endpoint;
  const prior={model:'gemini-a',effort:'low'};
  let current=true;
  try{
    adapter.activateOwned(route);
    assert.deepEqual(observed,[prior]);
    const pending=adapter.setProfile(peer,endpoint,{model:'gemini-b',effort:'high'},()=>{
      if(!current)throw new BridgeError('session_changed','原成员已离房');
    });
    current=false;
    await assert.rejects(pending,{code:'session_changed',uncertain:true});
    assert.equal(f.count('session/set_config_option'),1);
    assert.deepEqual(observed,[prior]);
    assert.deepEqual(invalidated,mode==='normal'?[route]:[]);
    assert.deepEqual(adapter.readProfile(peer,endpoint),mode==='normal'?{model:'gemini-b',effort:'low'}:prior);
  }finally{await adapter.closeOwned(route);}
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

test('AGY 渲染截断时只登记实发旁观件，静默前缀不会阻塞后到的有效积压',async t=>{
  const f:ReturnType<typeof roomFixture>=roomFixture(t,['normal'],{
    wakeWork:work=>roomWakeWork(f.store,work),
    registered:(open,peer)=>f.store.saveEndpoint({peerId:peer.id,mode:'agy-acp',address:open.route.generation,
      epoch:open.route.generation,runtimeId:open.route.generation,pid:null,procStart:null,seenAt:Date.now(),active:true}),
    render:async(_open,batch)=>({content:[{type:'text',text:batch[0]!.message.body}],count:1,selected:batch.slice(0,1)}),
  });
  const p=f.pair('passive-prefix'),g=f.promote(p),{store,runtime}=f;
  const delivery=(message:RoomMessage)=>store.rooms.deliveryFor(message.id,g.peerId)!;
  const open=f.send(p.x,p.pair.id,'open');
  runtime.poll();await until(()=>delivery(open).state==='contextObserved'&&runtime.handoffReady());
  const send=(callId:string,quiet=false)=>store.rooms.accept({roomId:g.roomId,
    expectedRevision:store.rooms.room(g.roomId)!.revision,senderId:p.x.id,callId,body:callId,
    ...(quiet?{intent:'progress' as const}:{}),addressees:[{peerId:quiet?g.peerId:p.c.id,replyRequired:false}]}).message;
  const quiet=send('silent',true),batch=Array.from({length:7},(_,i)=>send('passive-'+i));
  runtime.poll();await until(()=>delivery(batch[0]!).state==='contextObserved'&&runtime.handoffReady());
  assert.equal(delivery(quiet).attempts,0);
  const coverage=store.setting<{pending:number[];batch:number[]}>('roomPassiveWake:'+g.peerId)!;
  assert.deepEqual([...coverage.pending,...coverage.batch],[batch[0]!.order]);
  assert.ok(batch.slice(1).every(message=>delivery(message).attempts===0));
  send('next');
  runtime.poll();await until(()=>delivery(batch[1]!).state==='contextObserved'&&runtime.handoffReady());
  assert.equal(f.count('session/prompt'),3);

  let rejected=false;
  t.mock.method(f.adapter,'sendOwned',async(_route:AgyRoute,input:AgyPromptInput)=>{
    assert.ok(await input.beforeSubmit());
    await input.receipt({state:'submitted'});
    const result={state:'not_processed' as const,code:'agy_rpc_-32602'};
    await input.receipt(result);rejected=true;return result;
  });
  send('retry');
  runtime.poll();await until(()=>rejected&&runtime.handoffReady());
  assert.equal(delivery(batch[2]!).state,'accepted');
  assert.equal(store.setting('roomPassiveWake:'+g.peerId),undefined);
});

test('AGY 等待者只在同一次空闲中用共享额度提交一次完成提醒，旁听积压单独计量',async t=>{
  const f=fixture(t,['normal']),store=new Store(':memory:'),agy=f.adapter();
  const broker=new Broker(store,{...DEFAULT_CONFIG,agyRooms:true,agyBinary:process.execPath,implicit:'never'},
    {agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});
  broker.installRoomSupport();
  const services=(broker as unknown as {roomServices:RoomServices}).roomServices;
  const x=store.register(registration('codex','worker',{cwd:f.input.cwd})),c=store.register(registration('claude','other',{cwd:f.input.cwd}));
  const g=store.placeholder('agy',f.input.cwd),room=store.rooms.create([x.id,c.id,g.id]);
  const send=(senderId:string,peerId:string,callId:string,replyRequired=false)=>store.rooms.accept({
    roomId:room.id,expectedRevision:room.revision,senderId,callId,body:callId,addressees:[{peerId,replyRequired}]}).message;
  const initial=send(x.id,g.id,'open');
  const idle=()=>store.peer(g.id).state==='ready'&&services.agy.handoffReady();
  services.agy.poll();await until(()=>store.rooms.deliveryFor(initial.id,g.id)?.state==='contextObserved'&&idle());
  const request=send(g.id,x.id,'answer',true);
  store.rooms.transition(store.rooms.deliveryFor(request.id,x.id)!,'contextObserved');
  services.replyDuties.ended(x,'completed');services.agy.poll();
  await until(()=>f.count('session/prompt')===2&&idle());
  assert.match(JSON.stringify(f.messages().filter(frame=>frame.method==='session/prompt')[1]),/reply still owed/);
  assert.equal(broker.turnEnds.roomBudget.status(room.id).used,1);
  services.replyDuties.ended(x,'completed');services.agy.poll();
  for(let i=0;i<7;i++)send(x.id,c.id,'passive-'+i);
  services.agy.poll();await until(()=>f.count('session/prompt')===3&&idle());
  assert.equal(broker.turnEnds.roomBudget.status(room.id).used,1);
  assert.ok(store.setting('roomPassiveWake:'+g.id));
});

function agyReplyFixture(t:TestContext,mode='passive-progress'){
  const f=fixture(t,[mode]),store=new Store(':memory:'),agy=f.adapter();
  const broker=new Broker(store,{...DEFAULT_CONFIG,agyRooms:true,agyBinary:process.execPath,implicit:'never'},
    {agy,claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,f.input.cwd);
  f.beforeCleanup(async()=>{try{await broker.stop();}finally{store.close();}});
  broker.installRoomSupport();
  const sender=store.register(registration('codex','waiting',{cwd:f.input.cwd})),target=store.placeholder('agy',f.input.cwd);
  const room=store.rooms.create([sender.id,target.id]);
  const services=(broker as unknown as {roomServices:RoomServices}).roomServices;
  const send=(callId:string)=>store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId,
    body:callId,addressees:[{peerId:target.id,replyRequired:true}]}).message;
  const notices=()=>store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,sender.id))?.notices.filter(n=>n.kind==='room:reply_owed')??[];
  return{f,store,broker,services,sender,target,room,send,notices};
}

test('AGY 原生轮次结束后仍欠回复，通知原发件人一次且保留已核验原文',async t=>{
  const {f,store,broker,target,send,notices}=agyReplyFixture(t,'normal');
  const original=send('请给出结论');
  await broker.pump();
  await until(()=>store.rooms.deliveryFor(original.id,target.id)?.state==='contextObserved');
  assert.equal(notices().length,1);assert.match(notices()[0]!.message,new RegExp(original.id));
  await broker.pump();assert.equal(notices().length,1);assert.equal(f.count('session/prompt'),1);
});

test('AGY 主提示和轮中两个取件回执共用一次完成唤醒，迟到证明精确归属原轮次',async t=>{
  const {f,store,broker,services,sender,target,room,send,notices}=agyReplyFixture(t);
  const first=send('首件');
  services.agy.poll();await until(()=>f.count('session/prompt')===1);
  const peer=store.peer(target.id),sessionId=peer.sessionId!;
  const pickup=(step:number)=>services.runtime.received({host:'agy',memberId:peer.id,sessionId,callId:'trajectory:'+step},peer);
  const logs=path.join(f.input.cwd,'.gemini','antigravity-cli','brain',sessionId,'.system_generated','logs');
  mkdirSync(logs,{recursive:true});
  const transcript=path.join(logs,'transcript.jsonl');
  appendFileSync(transcript,JSON.stringify({step_index:2,content:'此前的记录'})+'\n');
  const start=statSync(transcript).size,second=send('轮中'),early=pickup(4);
  const cursor=(services.agy as unknown as {live:Map<string,Live>}).live.get(room.id)!.transcriptCursor;
  assert.equal(cursor.offset,start,'首次工具取件不回扫历史');
  const evidence=(step_index:number,packet:typeof early)=>appendFileSync(transcript,
    JSON.stringify({step_index,type:'GENERIC',source:'MODEL',status:'DONE',content:JSON.stringify(packet)})+'\n');
  evidence(4,early);
  const third=send('迟到'),late=pickup(6);
  assert.ok('room_receipt'in early&&early.room_receipt&&'room_receipt'in late&&late.room_receipt);
  assert.equal(cursor.offset,start,'连续工具取件不可跳过尚未结算的首个回执');
  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>services.agy.handoffReady());
  assert.deepEqual([first,second,third].map(m=>store.rooms.deliveryFor(m.id,target.id)?.state),['contextObserved','contextObserved','unknown']);
  const [initial,midturn]=notices();
  assert.ok(initial?.roomCompletionTurn);assert.equal(midturn?.roomCompletionTurn,initial.roomCompletionTurn);
  const admission=new RoomWakeAdmission(store,broker.turnEnds.roomBudget);
  const grant=admission.reserve(sender,[initial.id]);assert.ok(grant);grant.sent?.();
  evidence(5,late);
  await services.runtime.reconcile(peer);assert.equal(notices().length,2);
  evidence(6,late);
  await services.runtime.reconcile(peer);
  assert.equal(notices().length,3);assert.equal(notices()[2]?.roomCompletionTurn,initial.roomCompletionTurn);
  assert.equal(admission.reserve(sender,[midturn!.id,notices()[2]!.id]),undefined);
  assert.equal(broker.turnEnds.roomBudget.status(room.id).used,1);
});

test('AGY 后台空终态不解锁房间通知，带原件的工作轮正常结束后下一轮才能附带提醒',async t=>{
  const {f,store,broker,services,target,room,send}=agyReplyFixture(t),health=broker.deliveryHealth,notice='background-retry';
  const work=async(name:string,phase='complete')=>{
    const count=f.count('session/prompt'),original=send(name);
    services.agy.poll();await until(()=>f.count('session/prompt')===count+1);
    await f.wires[0]!.request('_fixture/progress',{phase}).response;
    await until(()=>services.agy.handoffReady());
    assert.equal(store.rooms.deliveryFor(original.id,target.id)?.state,phase==='empty_complete'?'unknown':'contextObserved');
    return JSON.stringify(f.messages().filter(frame=>frame.method==='session/prompt')[count]!.params.prompt);
  };
  await work('建立会话');
  const scope=broker['roomNoticeScope'](store.peer(target.id)),hold=()=>health.retryHold(room.id,target.id,notice);
  health.enqueue(room.id,target.id,{id:notice,scope,kind:'room:delivery_terminal',message:'后台被动提醒',
    state:'pending',tier:3,wake:false,consumesNoticeCredit:false});
  for(let i=0;i<2;i++){
    const offer=health.prepare(room.id,target.id,notice,scope)!;
    health.acknowledge(room.id,target.id,notice,'pending',undefined,offer.attemptId);
  }
  assert.equal(hold(),'notice_retry_held');
  await work('没有输出','empty_complete');
  assert.equal(hold(),'notice_retry_held');
  assert.doesNotMatch(await work('处理原件'),/后台被动提醒/);
  assert.equal(hold(),undefined);
  assert.match(await work('下一封来信'),/后台被动提醒/);
  assert.equal(health.noticeState(room.id,target.id,notice),'submitted');
});

test('AGY 空轮次与达到令牌上限的终态不触发历史欠答通知',async t=>{
  const {f,store,services,target,send}=agyReplyFixture(t);
  const old=send('历史待答');
  store.rooms.transition(store.rooms.deliveryFor(old.id,target.id)!,'contextObserved');
  for(const [index,phase] of ['empty_complete','truncated'].entries()){
    send(phase);services.agy.poll();await until(()=>f.count('session/prompt')===index+1);
    await f.wires[0]!.request('_fixture/progress',{phase}).response;
    await until(()=>services.agy.handoffReady());
    assert.deepEqual(store.settingKeys('roomReplyTurn'),[]);
  }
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
  const clock=()=>store.setting<{baselinePending?:boolean;usage?:{tokens:number}}>('cooperation:'+member.id);
  await until(()=>clock()?.baselinePending===true);
  const current=path.join(path.dirname(f.input.cwd),'AGY-CURRENT.md'),sessionId=store.peer(member.id).sessionId!;
  await broker.dispatch('checkpoint',{actor:{host:'agy',memberId:member.id,sessionId,callId:'checkpoint'},input:{action:'set',path:current}});
  await work('压缩后的新任务');
  assert.equal(clock()?.usage?.tokens,15000);
  assert.equal(clock()?.baselinePending,undefined);
  await work('已恢复的后续任务');
  const prompts=f.messages().filter(value=>value.method==='session/prompt').map(value=>value.params.prompt);
  assert.equal(prompts.length,4);
  assert.deepEqual(prompts[1],[{type:'text',text:'/compact'}]);
  const recovery=prompts[2][0].text;
  assert.match(recovery,/AGY FULL RULES/);
  assert.ok(recovery.includes(JSON.stringify(current)));
  assert.ok(recovery.includes(first.id.slice(0,8)));
  assert.doesNotMatch(JSON.stringify(prompts[2]),/首次原文不可重发/);
  assert.doesNotMatch(JSON.stringify(prompts[3]),/AGY FULL RULES|nxbridge recovery facts/);
  assert.equal(store.rooms.deliveryFor(first.id,member.id)?.attempts,1);
  assert.equal(f.count('session/new'),1);
});

for(const mode of ['normal','duplicate-label','full-label'])test('组合设置优先使用完整标签，歧义、冲突和未列出的强度均不提交：'+mode,async t=>{
  const f=fixture(t,[mode]),adapter=f.adapter(),{route}=await adapter.openOwned(f.input);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer,endpoint={runtimeId:route.generation} as Endpoint;
  const apply=(model:string,effort?:string)=>adapter.setProfile(peer,endpoint,{model,effort},()=>{});
  try{
    await assert.rejects(apply('Gemini B (Missing)'),{code:'agy_profile_unsupported'});
    if(mode==='normal')await assert.rejects(apply('Gemini B (High)','low'),{code:'agy_profile_unsupported'});
    assert.equal(f.count('session/set_config_option'),0);
    if(mode==='duplicate-label'){
      await assert.rejects(apply('Gemini B','High'),{code:'agy_profile_unsupported',catalogMiss:true});
      await assert.rejects(apply('Gemini B (High)'),{code:'agy_profile_unsupported'});
      assert.equal(f.count('session/set_config_option'),0);
    }else assert.deepEqual(await apply('Gemini B (High)'),mode==='normal'?{model:'gemini-b',effort:'high'}:{model:'complete',effort:'low'});
  }finally{await adapter.closeOwned(route);}
});

async function profileFixture(t:TestContext,mode:string){
  const f=fixture(t,[mode]),adapter=f.adapter(),{broker,store,x}=brokerFixture(t);
  Object.assign((broker as unknown as {adapters:object}).adapters,{agy:adapter});
  const agy=store.placeholder('agy',f.input.cwd),room=store.rooms.create([x.id,agy.id]);
  const member=store.rooms.membership(room.id,agy.id)!;
  const {route}=await adapter.openOwned({...f.input,scope:{roomId:room.id,memberId:agy.id,membershipId:member.id}});
  store.updatePeer(agy.id,{sessionId:route.sessionId,state:'ready'});
  store.saveEndpoint({peerId:agy.id,mode:'agy-acp',epoch:route.generation,runtimeId:route.generation,address:'agy:'+route.generation,
    pid:null,procStart:null,seenAt:Date.now(),active:true});
  const selector={actor:{host:'codex' as const,sessionId:x.sessionId!,callId:'更改成员设置'},target_member_id:agy.id};
  const sync=()=> (broker as unknown as {syncPartnerProfile(id:string):Promise<void>}).syncPartnerProfile(agy.id);
  return{f,adapter,broker,store,agy,route,selector,sync};
}

for(const mode of ['normal','future-options','reject-profile','empty-profile-reply'])test('只在设置未提交且目录匹配后补交一次：'+mode,async t=>{
  const {f,adapter,broker,store,agy,route,selector,sync}=await profileFixture(t,mode);
  const key='partnerProfile:'+agy.id,peer=()=>store.peer(agy.id),intent=()=>broker.profiles.intent(peer())!;
  const catalog=async()=>{await f.wires[0]!.request('_fixture/catalog',{}).response;};
  try{
    if(mode==='normal'){
      store.setSetting(key,{requested:{model:'Gemini B (XHigh)'},sessionId:route.sessionId,source:'explicit',status:'failed',at:1,failedAt:2,
        error:{code:'agy_profile_unsupported',message:'AGY 当前会话未提供所请求的模型设置。'},blocked:false});
      await sync();
      const notice=broker.profiles.view(peer());
      assert.match(notice.failure_text!.zh,/Gemini B .*XHigh.*没有对应的选项.*可选模型.*Gemini B.*推理强度 Low \/ High/);
      assert.match(notice.failure_text!.en,/No matching option.*Gemini B.*Low \/ High/);
      assert.equal(notice.failed_at,2);await sync();assert.equal(intent().failedAt,notice.failed_at);
    }else{
      await broker.dispatch('partner.profile',{...selector,action:'set',model:mode==='future-options'?'Gemini B (XHigh)':'gemini-b'});
      assert.equal(intent().status,mode==='reject-profile'?'failed':'unknown');
    }
    const writes=f.count('session/set_config_option');
    await catalog();await sync();await sync();
    if(mode==='reject-profile'||mode==='empty-profile-reply'){
      assert.equal(writes,1);assert.equal(f.count('session/set_config_option'),writes);
    }else{
      assert.equal(writes,0);assert.equal(f.count('session/set_config_option'),2);
      assert.equal(intent().status,'applied');assert.deepEqual(intent().requested,{model:'gemini-b',effort:'xhigh'});
      assert.equal(intent().sources?.effort,'explicit');
      await broker.dispatch('partner.profile',{...selector,action:'set',effort:'low'});
      assert.equal(peer().effort,'low');assert.equal(peer().model,'gemini-b');
    }
  }finally{await adapter.closeOwned(route);}
});

test('Codex 通过成员设置操作核验同一个 AGY 会话的生效设置',async t=>{
  const {f,adapter,broker,agy,route,selector}=await profileFixture(t,'normal');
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
    assert.equal(failed.delivery_held,false);

    assert.deepEqual(failed.effective,{model:'gemini-b',effort:'high'});
    assert.equal(f.count('session/set_config_option'),2);
    const next=await broker.dispatch('partner.profile',{...selector,action:'set',model:'Gemini B (Low)'}) as typeof result;
    assert.deepEqual(next.effective,{model:'gemini-b',effort:'low'});
  }finally{await adapter.closeOwned(route);}
});

test('Gemini 规则快照在领取时已失效，原文仍只投递一次且不伪造采用回执',async t=>{
  let attempts=0,settled=0;
  const f=roomFixture(t,['normal'],{
    render:async({route},batch)=>({content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length,
      rules:{memberId:route.memberId,sessionId:route.sessionId,context:route.generation,revision:'mr:old',family:'unknown'}}),
    rulesSubmitting:()=>{attempts++;return undefined;},
    rulesSettled:(_route,delivery,observed)=>{assert.equal(delivery,undefined);if(observed)settled++;},
  });
  const pair=f.pair('rules-gap'),agy=f.promote(pair),work=f.send(pair.c,pair.pair.id,'work');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(work.id,agy.peerId)?.state==='contextObserved');
  f.runtime.poll();
  assert.equal(attempts,1);assert.equal(settled,1);assert.equal(f.count('session/prompt'),1);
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

test('同批内按正序合批；超批上限存在用户转达时先按 FIFO 交付全部转达再回旧任务',async t=>{
  const contexts:ReturnType<typeof agyTaskContext>[]=[],batches:string[][]=[];
  let store!:Store;
  const f=roomFixture(t,['normal'],{
    authorizeOrigin:(message,actor)=>({peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}),
    render:async(open,batch)=>{
      contexts.push(agyTaskContext(store,open.route,batch));batches.push(batch.map(item=>item.message.id));
      return{content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length};
    },
  });
  store=f.store;
  const pair=f.pair('fifo-batch'),agy=f.promote(pair);
  const older=f.send(pair.x,pair.pair.id,'old-work'),op1=f.send(pair.c,pair.pair.id,'op-1','operator'),op2=f.send(pair.c,pair.pair.id,'op-2','operator');
  f.runtime.poll();
  await until(()=>store.rooms.deliveryFor(op2.id,agy.peerId)?.state==='contextObserved');
  assert.deepEqual(batches,[[older.id,op1.id,op2.id]]);
  for(const message of [older,op1,op2])assert.equal(store.rooms.deliveryFor(message.id,agy.peerId)?.attempts,1);
  assert.equal(f.count('session/prompt'),1);


  const backlog=Array.from({length:16},(_,i)=>f.send(pair.x,pair.pair.id,'bulk-'+i));
  const lateOp1=f.send(pair.c,pair.pair.id,'late-op-1','operator');
  const lateOp2=f.send(pair.c,pair.pair.id,'late-op-2','operator');
  f.runtime.poll();
  await until(()=>store.rooms.deliveryFor(lateOp2.id,agy.peerId)?.state==='contextObserved');
  assert.deepEqual(batches[1],[lateOp1.id,lateOp2.id]);
  assert.equal(store.rooms.deliveryFor(backlog[0]!.id,agy.peerId)?.attempts,0);
  f.runtime.poll();
  await until(()=>store.rooms.deliveryFor(backlog[15]!.id,agy.peerId)?.state==='contextObserved');
  assert.deepEqual(batches[2],backlog.map(m=>m.id));
  assert.equal(contexts[2]!.newerThan,backlog[0]!.id.slice(0,8));
  assert.equal(contexts[2]!.observed.some(message=>message.message_id===lateOp2.id.slice(0,8)&&message.intent==='operator'),true);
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

test('不同用户来源的消息按正序同批投递；字节截断未带入的同话题新任务仍只给定位不预领',async t=>{
  const contexts:ReturnType<typeof agyTaskContext>[]=[],batches:string[][]=[];
  let store!:Store;
  let limitToOne=false;
  const f=roomFixture(t,['normal'],{
    authorizeOrigin:(message,actor)=>({peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}),
    render:async(open,batch)=>{
      const selected=limitToOne?batch.slice(0,1):batch;
      contexts.push(agyTaskContext(store,open.route,selected));batches.push(selected.map(item=>item.message.id));
      return{content:selected.map(item=>({type:'text',text:item.message.body})),count:selected.length};
    },
  });store=f.store;
  const pair=f.pair('pending'),agy=f.promote(pair),first=f.send(pair.x,pair.pair.id,'first');
  const newer=store.rooms.accept({roomId:pair.pair.id,expectedRevision:store.rooms.room(pair.pair.id)!.revision,
    senderId:pair.c.id,callId:'newer',body:'独立用户任务',inReplyTo:first.id,topic:{id:randomUUID()},addressees:[]}).message;
  f.runtime.rememberOrigin(newer,{host:pair.c.host,sessionId:pair.c.sessionId!,memberId:pair.c.id,callId:'newer'});
  f.runtime.poll();await until(()=>store.rooms.deliveryFor(newer.id,agy.peerId)?.state==='contextObserved');
  assert.deepEqual(batches,[[first.id,newer.id]]);


  limitToOne=true;
  const third=f.send(pair.x,pair.pair.id,'third');
  const fourth=store.rooms.accept({roomId:pair.pair.id,expectedRevision:store.rooms.room(pair.pair.id)!.revision,
    senderId:pair.c.id,callId:'fourth',body:'被截断的后续任务',inReplyTo:third.id,topic:{id:randomUUID()},addressees:[]}).message;
  f.runtime.poll();await until(()=>store.rooms.deliveryFor(third.id,agy.peerId)?.state==='contextObserved');
  assert.deepEqual(batches[1],[third.id]);
  assert.match(contexts[1]!.line!,new RegExp(fourth.id.slice(0,8)));
  assert.doesNotMatch(JSON.stringify(contexts[1]),/被截断的后续任务/);
  assert.equal(store.rooms.deliveryFor(fourth.id,agy.peerId)?.state,'accepted');
  assert.equal(store.rooms.deliveryFor(fourth.id,agy.peerId)?.attempts,0);
});

test('异步渲染期间到达的用户转达中止旧渲染，下一轮按正序一并交付且无退避',async t=>{
  const entered=pendingValue<true>(),release=pendingValue<true>();let calls=0;
  const batches:string[][]=[];
  const f=roomFixture(t,['normal'],{render:async(_open,batch)=>{
    if(++calls===1){entered.resolve(true);await release.promise;}
    batches.push(batch.map(item=>item.message.id));
    return{content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length};
  }}),pair=f.pair('render-op'),agy=f.promote(pair),old=f.send(pair.x,pair.pair.id,'old');
  f.runtime.poll();await entered.promise;
  const latest=f.send(pair.c,pair.pair.id,'current','operator');release.resolve(true);
  await until(()=>f.runtime.handoffReady());
  assert.equal(f.count('session/prompt'),0);assert.equal(f.runtime.status(pair.pair.id)?.nextAt,undefined);
  assert.equal(f.store.rooms.deliveryFor(old.id,agy.peerId)?.attempts,0);
  f.runtime.poll();await until(()=>f.store.rooms.deliveryFor(latest.id,agy.peerId)?.state==='contextObserved');
  assert.deepEqual(batches[batches.length-1],[old.id,latest.id]);
  assert.equal(f.store.rooms.deliveryFor(old.id,agy.peerId)?.state,'contextObserved');
  assert.equal(f.store.rooms.deliveryFor(old.id,agy.peerId)?.attempts,1);
  assert.equal(f.count('session/prompt'),1);
});

test('H3 按消息来源在请求时核验唯一活动用户窗口；多活动用户窗口歧义时报告并取消，不误弹且普通投递继续',async t=>{
  const shown:Parameters<NonNullable<AgyRoomPorts['nativeUser']>['present']>[0][]=[];
  const f=roomFixture(t,['native','native','native-continue-after-cancel'],{
    authorizeOrigin:(message,actor)=>message.senderId===actor.memberId&&actor.host==='claude'
      ?{peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}
      :actor.host==='codex'&&message.body.includes('fg-codex')
        ?{peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}:undefined,
    nativeUser:{present:async input=>{
      shown.push(input);
      return input.request.kind==='permission'
        ?{kind:'permission',outcome:'selected',optionId:'once'}
        :{kind:'form',action:'accept',content:{choice:'a',count:1}};
    }},
  });

  const a=f.pair('single-live'),agyA=f.promote(a);
  const bgMsg=f.send(a.x,a.pair.id,'bg-codex-task');
  const fgMsg=f.send(a.c,a.pair.id,'fg-claude-task');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(bgMsg.id,agyA.peerId)?.state==='contextObserved'&&
    f.store.rooms.deliveryFor(fgMsg.id,agyA.peerId)?.state==='contextObserved');
  assert.equal(shown.length,2);
  assert.equal(shown.every(entry=>entry.origin.peerId===a.c.id),true);


  const b=f.pair('multi-live'),agyB=f.promote(b);
  const win1=f.send(b.x,b.pair.id,'fg-codex-win1');
  const win2=f.send(b.c,b.pair.id,'fg-claude-win2');
  f.runtime.poll();
  await until(()=>f.messages().some(m=>m.id==='permission'&&m.result?.outcome?.outcome==='cancelled')&&
    f.store.rooms.deliveryFor(win1.id,agyB.peerId)?.state==='unknown'&&
    f.store.rooms.deliveryFor(win2.id,agyB.peerId)?.state==='unknown'&&
    f.runtime.handoffReady());
  assert.equal(shown.length,2,'多活动用户窗口歧义时绝不能向任一窗口误弹确认框');
  assert.equal(f.runtime.activeTaskProvenance(agyB.peerId),undefined,'已结束的歧义轮次不再提供任务来源');
  assert.equal(f.store.rooms.deliveryFor(win1.id,agyB.peerId)?.attempts,1);
  assert.equal(f.store.rooms.deliveryFor(win2.id,agyB.peerId)?.attempts,1);
  assert.ok(f.store.events(0).some(ev=>ev.type==='agy.native_user.ambiguous'));

  const nextB=f.send(b.c,b.pair.id,'ordinary-after-ambiguous');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(nextB.id,agyB.peerId)?.state==='contextObserved');
  assert.equal(shown.slice(2).every(entry=>entry.origin.peerId===b.c.id),true);


  const shownBeforeC=shown.length;
  const c=f.pair('multi-live-continue'),agyC=f.promote(c);
  const cWin1=f.send(c.x,c.pair.id,'fg-codex-c1');
  const cWin2=f.send(c.c,c.pair.id,'fg-claude-c2');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(cWin1.id,agyC.peerId)?.state==='contextObserved'&&
    f.store.rooms.deliveryFor(cWin2.id,agyC.peerId)?.state==='contextObserved');
  assert.equal(shown.length,shownBeforeC,'歧义权限已取消，绝不误弹确认框');
  assert.equal(f.store.rooms.deliveryFor(cWin1.id,agyC.peerId)?.attempts,1);
  assert.equal(f.store.rooms.deliveryFor(cWin2.id,agyC.peerId)?.attempts,1);
  assert.ok(f.store.events(0).some(ev=>ev.type==='agy.native_user.ambiguous'&&(ev.data as {roomId?:string})?.roomId===c.pair.id));
});

test('H5 --add-dir 专用 PreInvocation 钩子目录、条件 System32 置顶与轮中原文双阶段回执结算',async t=>{
  const tmp=temporaryDirectory();
  mkdirSync(path.join(tmp.directory,'bin'),{recursive:true});
  writeFileSync(path.join(tmp.directory,'bin','runtime.json'),JSON.stringify({node:process.execPath}));
  const stubEntry=createHookEntryStub(tmp.directory);
  const winBundle=createAgyLaunchHookBundle(tmp.directory,{token:'win-tok-1',entry:stubEntry,platform:'win32'});
  const winHooks=JSON.parse(readFileSync(path.join(winBundle.agentsDir,'hooks.json'),'utf8')) as Record<string,Record<string,unknown>>;
  assert.deepEqual(Object.keys(winHooks['nxbridge-midturn']!),['PreInvocation'],'只注册 PreInvocation，避免 PostInvocation/Stop 每步起进程');
  assert.equal((winHooks['nxbridge-midturn']!.PreInvocation as {command:string}[])[0]!.command,'.\\hook.cmd');
  assert.equal(readFileSync(path.join(winBundle.agentsDir,'hook.cmd'),'utf8'),'@echo off\r\nif not defined NXBRIDGE_AGY_HOOK_NODE (echo {}& exit /b 0)\r\n"%NXBRIDGE_AGY_HOOK_NODE%" "%~dp0hook.mjs"\r\n','N4 & N4-a: hook.cmd 字节静态、未定义 node 时优雅返回 {}');
  assert.equal(winBundle.tokenFile.startsWith(winBundle.dir+path.sep),false,'令牌文件必须位于 --add-dir 之外');
  if(process.platform!=='win32')assert.equal(statSync(winBundle.tokenFile).mode&0o777,0o600,'POSIX 令牌文件权限必须为 0600');
  const posixTmp=temporaryDirectory();
  t.after(()=>posixTmp.cleanup());
  const posixBundle=createAgyLaunchHookBundle(posixTmp.directory,{token:'posix-tok-1',entry:stubEntry,node:'/opt/nvm/node-24/bin/node',platform:'linux'});
  const posixHooks=JSON.parse(readFileSync(path.join(posixBundle.agentsDir,'hooks.json'),'utf8')) as Record<string,Record<string,unknown>>;
  assert.deepEqual(Object.keys(posixHooks['nxbridge-midturn']!),['PreInvocation']);
  assert.match((posixHooks['nxbridge-midturn']!.PreInvocation as {command:string}[])[0]!.command,/^'\/opt\/nvm\/node-24\/bin\/node' '.*hook\.mjs'$/);
  const hookScript=readFileSync(winBundle.hookMjs,'utf8');
  assert.doesNotMatch(hookScript,/NXBRIDGE_HOME=|NXBRIDGE_AGY_HOOK_TOKEN|win-tok-1|sk-/i,'hook.mjs 既不含密钥也不从父进程 env 读令牌');
  assert.match(hookScript,/NXBRIDGE_HOOK_STARTED_AT/);
  removeAgyLaunchHookBundle(winBundle);
  assert.equal(existsSync(winBundle.tokenFile),false,'清理启动包时删除独立令牌文件');
  assert.equal(existsSync(winBundle.dir),false,'清理启动包时删除单次启动目录');


  const cleanDir=path.join(tmp.directory,'clean-bin'),shadowDir=path.join(tmp.directory,'shadow-bin');
  mkdirSync(cleanDir,{recursive:true});mkdirSync(shadowDir,{recursive:true});
  writeFileSync(path.join(shadowDir,'cmd.cmd'),'@echo off\r\n');
  const cleanEnv={Path:`${cleanDir};C:\\Windows\\System32`,SystemRoot:'C:\\Windows'};
  assert.deepEqual(prependWindowsSystem32(cleanEnv,'win32'),cleanEnv,'无遮蔽时保持原 PATH');
  const shadowedEnv=prependWindowsSystem32({Path:`${shadowDir};C:\\Windows\\System32`,SystemRoot:'C:\\Windows'},'win32');
  assert.equal(shadowedEnv.Path?.startsWith('C:\\Windows\\System32;'),true);
  assert.equal(Object.keys(shadowedEnv).filter(k=>k.toLowerCase()==='path').length,1);
  assert.deepEqual(prependWindowsSystem32(shadowedEnv,'win32'),shadowedEnv);

  let mcpToken:string|undefined,openedRoute:AgyRoute|undefined;
  const f=roomFixture(t,['passive-progress'],{
    registered:({route},peer)=>{
      openedRoute=route;

      const native=f.adapter.ownedProcess(route)!;
      f.store.saveEndpoint({peerId:peer.id,mode:'agy-acp',address:'agy:'+route.generation,epoch:route.generation,
        runtimeId:route.generation,pid:native.pid,procStart:native.startedAt,seenAt:Date.now(),active:true,roomCapability:1});
    },
    hookConfig:()=>({entry:stubEntry,home:tmp.directory}),
    mcpServers:(_scope,secret)=>{mcpToken=secret;return[{name:'nxbridge',command:process.execPath,args:[],env:[]}];},

    render:async(_open,batch)=>{
      await delay(1100);
      return{content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length};
    },
    renderMidturn:(open,originals,batchId)=>{
      const shortIds=originals.map(o=>o.message.id.slice(0,8));
      return{
        text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,midturn:true,
          messages:originals.map((o,i)=>({message_id:shortIds[i],message:o.message.body}))}),
        count:originals.length,selected:originals,shortIds,
      };
    },
  });
  const openH5=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>openH5({...input,env:isolatedAgyEnv(tmp.directory)}));
  t.after(()=>tmp.cleanup());
  const p=f.pair('midturn'),agy=f.promote(p);
  const first=f.send(p.x,p.pair.id,'first-turn');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1&&!!f.messages().find(m=>m.mockBridgePid));
  const bridgePid=f.messages().find(m=>m.mockBridgePid)!.mockBridgePid as number;
  const bridgeIdentity=await processIdentity(bridgePid);
  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const launchEnv=f.launchInputs[0]!.env;
  const launchAddDir=f.launchInputs[0]!.addDirs![0]!;
  const hookToken=readLaunchHookToken(launchAddDir);
  if(process.platform==='win32')assert.equal(launchEnv[AGY_HOOK_NODE_ENV],process.execPath,'N4: Windows 仅传非涉密 node 绝对路径');

  assert.equal(launchEnv[AGY_HOOK_TOKEN_ENV],undefined,'父 agy 进程 env 不得携带 hookToken');
  assert.equal(launchEnv[AGY_HOOK_ENTRY_ENV],undefined,'父 agy 进程 env 不得携带 hookEntry');
  assert.ok(hookToken&&mcpToken&&hookToken!==mcpToken,'hook-only 令牌必须与成员 MCP 令牌隔离');
  assert.equal(Object.values(launchEnv).includes(hookToken),false,'父 agy 进程 env 不得暴露 hookToken');
  assert.equal(Object.values(launchEnv).includes(mcpToken),false,'父 agy 进程 env 不得暴露成员 MCP 令牌');
  await assert.rejects(f.runtime.mcpIdentity(hookToken,bridgePid,bridgeIdentity.startedAt),{code:'agy_room_changed'});
  await assert.rejects(f.runtime.hookEvent({token:mcpToken,event:'PreInvocation',conversation_id:sessionId,
    hook_pid:bridgePid,started_at:Date.now()}),{code:'agy_room_changed'});

  const transcriptRoot=path.join(tmp.directory,'.gemini','antigravity-cli');
  const logsDir=path.join(transcriptRoot,'brain',sessionId,'.system_generated','logs');
  mkdirSync(logsDir,{recursive:true});
  const transcriptPath=path.join(logsDir,'transcript.jsonl');
  const fullPath=path.join(logsDir,'transcript_full.jsonl');


  const foreignPath=path.join(tmp.directory,'other-conv','transcript_full.jsonl');
  mkdirSync(path.dirname(foreignPath),{recursive:true});
  writeFileSync(foreignPath,'');
  assert.equal(resolveSafeAgyTranscriptPath(foreignPath,sessionId,transcriptRoot),undefined);
  const spoofRootPath=path.join(tmp.directory,'spoof','brain',sessionId,'.system_generated','logs','transcript_full.jsonl');
  mkdirSync(path.dirname(spoofRootPath),{recursive:true});
  writeFileSync(spoofRootPath,'');
  assert.equal(resolveSafeAgyTranscriptPath(spoofRootPath,sessionId,transcriptRoot),undefined,'越出已核验应用数据根目录的伪造路径必须拒绝');


  const mid1=f.send(p.c,p.pair.id,'urgent-stop-midturn');
  await delay(15);
  await assert.rejects(f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:3,transcript_path:transcriptPath,hook_pid:bridgePid,started_at:Date.now()}),{code:'agy_mcp_unverified'});
  const toolDirectPid=((await f.wires[0]!.request('_fixture/spawn_hook',{mode:'tool_direct'}).response) as {pid:number}).pid;
  await assert.rejects(f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:3,transcript_path:transcriptPath,hook_pid:toolDirectPid,started_at:Date.now()}),{code:'agy_mcp_unverified'},
    '非官方 hook 入口的直接工具子进程必须拒绝');
  const toolShellPid=((await f.wires[0]!.request('_fixture/spawn_hook',{mode:'tool_shell'}).response) as {pid:number}).pid;
  await assert.rejects(f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:3,transcript_path:transcriptPath,hook_pid:toolShellPid,started_at:Date.now()}),{code:'agy_mcp_unverified'},
    '经普通命令外壳派生的工具子进程必须拒绝');
  const toolDeepPid=((await f.wires[0]!.request('_fixture/spawn_hook',{mode:'tool_nested'}).response) as {pid:number}).pid;
  await assert.rejects(f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:3,transcript_path:transcriptPath,hook_pid:toolDeepPid,started_at:Date.now()}),{code:'agy_mcp_unverified'},
    '深层工具子进程套壳调用官方钩子命令（depth 3）必须拒绝');
  await assert.rejects(f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:3,transcript_path:transcriptPath,hook_pid:toolDeepPid,started_at:Date.now()}),{code:'agy_mcp_unverified'},
    '重复的深层拒绝也必须阻断');

  const provReasons=f.store.events(0)
    .filter(ev=>ev.type==='agy.hook.provenance_rejected')
    .map(ev=>(ev.data as {reason?:string}).reason);
  assert.equal(provReasons.filter(r=>r==='depth').length,1,'同代次同原因 provenance_rejected 只能发一次');
  assert.equal(provReasons.filter(r=>r==='hook_argv').length,1,'hook_argv 来源拒绝也必须上报且去重');
  assert.equal(f.store.rooms.deliveryFor(mid1.id,agy.peerId)?.state,'accepted');

  const spawnFreshHook=async()=>{
    await f.wires[0]!.request('_fixture/spawn_hook',{mode:'kill'}).response;
    return((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  };
  const childPid=await spawnFreshHook();



  const effect={
    subjectId:p.c.id,
    subject:memberStamp(p.c,f.store.cooperationFor(p.c.id),undefined,f.store.endpoint(p.c.id)),
    recipient:memberStamp(f.store.peer(agy.peerId),f.store.cooperationFor(agy.peerId),undefined,f.store.endpoint(agy.peerId)),
  };
  const preOut=await runAgyHook(JSON.stringify({
    hookEventName:'PreInvocation',conversationId:sessionId,invocationNum:1,initialNumSteps:3,transcriptPath,
  }),{
    env:{[AGY_HOOK_TOKEN_ENV]:hookToken,NXBRIDGE_HOME:tmp.directory},
    pid:childPid,
    startedAt:Date.now(),
    call:async(_m,params)=>f.runtime.hookEvent(params as Parameters<AgyRoomRuntime['hookEvent']>[0]),
  });
  const injected=JSON.parse(preOut) as {injectSteps?:{systemMessage?:{systemMessage?:string}}[]};
  const injectedText=injected.injectSteps?.[0]?.systemMessage?.systemMessage??'';
  assert.match(injectedText,/urgent-stop-midturn/);
  const batchId=(JSON.parse(injectedText) as {midturn_batch:string}).midturn_batch;
  assert.equal(f.store.rooms.deliveryFor(mid1.id,agy.peerId)?.state,'sending');
  assert.equal(f.store.rooms.deliveryFor(mid1.id,agy.peerId)?.attempts,1);

  const dupCandidate=f.send(p.x,p.pair.id,'dup-invocation-check');
  await assert.rejects(f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:3,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()}),
    {code:'agy_hook_invocation_reused'},'同一提示内重复的 invocation_num 必须拒绝并记录故障');
  assert.ok(f.store.events(0).some(ev=>ev.type==='agy.hook.invocation_reused'));
  const hugeInvRes=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:Number.MAX_SAFE_INTEGER,initial_num_steps:3,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.deepEqual(hugeInvRes,{},'R2-d: 超大 invocation_num 必须拒绝且不得推进 lastInvocationNum 阻断后续真钩子');
  const secondJumpRes=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:900,initial_num_steps:3,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.deepEqual(secondJumpRes,{},'单次非常规跨步必须丢弃');

  assert.equal(f.store.events(0).filter(ev=>ev.type==='agy.hook.invocation_jump').length,1);
  assert.ok(f.store.faults.status().some(item=>item.stage==='agy_hook_invocation_jump:'+openedRoute!.generation));
  assert.equal(f.store.rooms.deliveryFor(dupCandidate.id,agy.peerId)?.state,'accepted');
  f.store.rooms.transition(f.store.rooms.deliveryFor(dupCandidate.id,agy.peerId)!,'contextObserved');

  const prompt=f.store.setting<Record<string,BatchReceipt>>('roomBatch:'+first.id)?.[agy.id];
  assert.equal(prompt?.agyKind,'prompt');
  assert.ok(prompt.id&&prompt.id!==batchId);
  const savedBatch=f.store.setting<Record<string,BatchReceipt>>('roomBatch:'+mid1.id);
  assert.deepEqual(savedBatch?.[agy.id],{
    id:batchId,
    epoch:openedRoute!.generation,
    sessionId,
    transport:'agy',
    agyStep:3,
    agyPromptId:prompt.id,
    claims:[{id:mid1.id,claim:{attempts:1,epoch:openedRoute!.generation},effect}],
  });


  writeFileSync(fullPath,
    JSON.stringify({step_index:3,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',content:injectedText})+'\n'+
    JSON.stringify({step_index:4,source:'MODEL',type:'PLANNER_RESPONSE',status:'DONE',content:injectedText})+'\n'+
    JSON.stringify({step_index:5,source:'MODEL',type:'GENERIC',status:'DONE',content:injectedText})+'\n'+
    JSON.stringify({step_index:5,source:'MODEL',type:'SYSTEM_MESSAGE',status:'DONE',content:injectedText})+'\n');
  assert.deepEqual(findVerifiedAgyMidturnBatches(transcriptPath,sessionId,transcriptRoot),[]);


  const fullRow=JSON.stringify({step_index:6,source:'SYSTEM_SDK',type:'SYSTEM_MESSAGE',status:'DONE',content:injectedText})+'\n';
  const splitIdx=fullRow.indexOf('}',Math.floor(fullRow.length/2))+1;
  appendFileSync(fullPath,fullRow.slice(0,splitIdx));
  await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,invocation_num:2,
    initial_num_steps:7,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.equal(f.store.rooms.deliveryFor(mid1.id,agy.peerId)?.state,'sending','半行未补齐时不提前结算');
  appendFileSync(fullPath,fullRow.slice(splitIdx));
  f.store.setSetting('roomBatch:'+mid1.id,{[agy.id]:{...savedBatch![agy.id]!,epoch:'stale-generation'}});
  await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,invocation_num:3,
    initial_num_steps:7,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.equal(f.store.rooms.deliveryFor(mid1.id,agy.peerId)?.state,'sending','generation 不匹配时拒绝结算');
  f.store.setSetting('roomBatch:'+mid1.id,savedBatch!);


  f.runtime.drain(true);
  const mid2=f.send(p.x,p.pair.id,'queued-during-drain');
  const drainPre=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,invocation_num:4,
    initial_num_steps:7,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.deepEqual(drainPre,{});
  assert.equal(f.store.rooms.deliveryFor(mid1.id,agy.peerId)?.state,'contextObserved');
  assert.equal(f.store.rooms.deliveryFor(mid2.id,agy.peerId)?.state,'accepted');


  f.runtime.drain(false);

  await delay(hookBudget('agy','PreInvocation').request);
  const claim2=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,invocation_num:5,
    initial_num_steps:8,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.ok(claim2.inject_text);
  assert.equal(f.store.rooms.deliveryFor(mid2.id,agy.peerId)?.state,'sending');


  const mid3=f.send(p.x,p.pair.id,'after-64-gap');
  const gapFirst=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,invocation_num:100,
    initial_num_steps:8,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.deepEqual(gapFirst,{},'超过 64 步的首次跨步先保守丢弃');
  assert.equal(f.store.rooms.deliveryFor(mid3.id,agy.peerId)?.state,'accepted');
  const gapSecond=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,invocation_num:101,
    initial_num_steps:8,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.match(gapSecond.inject_text??'',/after-64-gap/,'连续第二次已核验调用必须重锚水位并恢复投递');
  assert.equal(f.store.rooms.deliveryFor(mid3.id,agy.peerId)?.state,'sending');
  assert.equal(f.store.events(0).filter(ev=>ev.type==='agy.hook.invocation_jump').length,1,'同轮连续跨步不重复刷事件');
  appendFileSync(fullPath,JSON.stringify({step_index:9,source:'SYSTEM_SDK',type:'SYSTEM_MESSAGE',status:'DONE',content:gapSecond.inject_text})+'\n');


  await assert.rejects(f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    hook_pid:process.pid,started_at:Date.now()}),{code:'agy_mcp_unverified'});
  await assert.rejects(f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:'wrong-conv',
    hook_pid:childPid,started_at:Date.now()}),{code:'agy_room_changed'});


  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='contextObserved'&&f.runtime.handoffReady());
  assert.equal(f.store.rooms.deliveryFor(mid1.id,agy.peerId)?.state,'contextObserved');
  assert.equal(f.store.rooms.deliveryFor(mid1.id,agy.peerId)?.attempts,1);
  assert.equal(f.store.rooms.deliveryFor(mid2.id,agy.peerId)?.state,'unknown');
  assert.equal(f.store.rooms.deliveryFor(mid3.id,agy.peerId)?.state,'contextObserved');
  assert.equal(f.held.some(notice=>notice.message.id===mid2.id&&notice.code==='agy_midturn_unconfirmed'),true);
  f.runtime.poll();
  assert.equal(f.count('session/prompt'),1,'已结算的 mid1 和未确认的 mid2 都不应触发第二次 ACP prompt');
  assert.ok(batchId.length>0);

  const launchId=path.basename(launchAddDir);
  const tokenFile=path.join(path.dirname(path.dirname(launchAddDir)),'tokens',launchId+'.json');
  assert.equal(existsSync(tokenFile),true);
  await f.runtime.stop();
  assert.equal(existsSync(tokenFile),false,'关闭 AGY 路由后删除独立令牌文件');
  assert.equal(existsSync(launchAddDir),false,'关闭 AGY 路由后删除本次 --add-dir 启动目录');
});

test('F1 回归：超过 16 条待投递用户转达或大转达超预算截断时不活锁，依次按正序交付完毕',async t=>{

  const batches17:string[][]=[];
  const f1=roomFixture(t,['normal'],{
    render:async(_open,originals)=>{
      batches17.push(originals.map(o=>o.message.id));
      return{content:originals.map(o=>({type:'text',text:o.message.body})),count:originals.length,selected:originals};
    },
  });
  const p1=f1.pair('op17'),agy1=f1.promote(p1);
  const ops17=Array.from({length:17},(_,i)=>f1.send(p1.c,p1.pair.id,'op-'+i,'operator'));
  f1.runtime.poll();
  await until(()=>f1.store.rooms.deliveryFor(ops17[15]!.id,agy1.peerId)?.state==='contextObserved'&&f1.runtime.handoffReady());
  f1.runtime.poll();
  await until(()=>f1.store.rooms.deliveryFor(ops17[16]!.id,agy1.peerId)?.state==='contextObserved');
  assert.equal(batches17[0]!.length,16);
  assert.deepEqual(batches17[1],[ops17[16]!.id]);


  const batchesTrunc:string[][]=[];
  const f2=roomFixture(t,['normal'],{
    render:async(_open,originals)=>{
      const pick=originals.slice(0,1);
      batchesTrunc.push(pick.map(o=>o.message.id));
      return{content:[{type:'text',text:pick[0]!.message.body}],count:1,selected:pick};
    },
  });
  const p2=f2.pair('op-trunc'),agy2=f2.promote(p2);
  const opA=f2.send(p2.c,p2.pair.id,'big-op-1','operator');
  const opB=f2.send(p2.c,p2.pair.id,'big-op-2','operator');
  f2.runtime.poll();
  await until(()=>f2.store.rooms.deliveryFor(opA.id,agy2.peerId)?.state==='contextObserved'&&f2.runtime.handoffReady());
  f2.runtime.poll();
  await until(()=>f2.store.rooms.deliveryFor(opB.id,agy2.peerId)?.state==='contextObserved');
  assert.deepEqual(batchesTrunc,[[opA.id],[opB.id]]);
});

test('AGY 子会话重连扣除已用预算，旧客户端的未来时刻不能延长等待，过期钩子不重连',async t=>{
  const {runtime}=roomFixture(t,[]),waits:number[]=[];
  t.mock.method(runtime as any,'reconnectChild',async(_kind:string,_token:string,timeout:number)=>{waits.push(timeout);});
  const hook={token:'missing',event:'PreInvocation' as const,conversation_id:'root',hook_pid:1,invocation_num:1};
  const now=Date.now(),limit=hookBudget('agy').request-AGY_HOOK_CLAIM_RESERVE_MS;
  await assert.rejects(runtime.hookEvent({...hook,started_at:now+60000}),{code:'agy_room_changed'});
  await assert.rejects(runtime.hookEvent({...hook,started_at:now-60000,monotonic_start_ms:hookClockMs()-500}),{code:'agy_room_changed'});
  assert.ok(waits[0]!>0&&waits[0]!<=limit);
  assert.ok(waits[1]!>0&&waits[1]!<=limit-500);
  assert.deepEqual(await runtime.hookEvent({...hook,started_at:now+60000,monotonic_start_ms:hookClockMs()-limit}),{});
  assert.equal(waits.length,2);
});

test('F2 回归：真实 IPC 慢钩子耗尽预算时不扣下消息；认领前窗口迟到钩子不抢占主通道原文',async t=>{

  const tmp=temporaryDirectory();
  await ensureHome(tmp.directory);
  const stubEntry=createHookEntryStub(tmp.directory);
  const f=roomFixture(t,['passive-progress'],{
    hookConfig:()=>({entry:stubEntry,home:tmp.directory}),
    mcpServers:()=>[{name:'nxbridge',command:process.execPath,args:[],env:[]}],
    renderMidturn:(open,originals,batchId)=>{
      const shortIds=originals.map(o=>o.message.id.slice(0,8));
      return{text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,midturn:true,
        messages:originals.map((o,i)=>({message_id:shortIds[i],message:o.message.body}))}),count:originals.length,selected:originals,shortIds};
    },
  });
  t.after(()=>tmp.cleanup());
  const p=f.pair('slow-ipc'),agy=f.promote(p);
  const first=f.send(p.x,p.pair.id,'turn-1');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1&&!!f.messages().find(m=>m.mockBridgePid));
  const token=readLaunchHookToken(f.launchInputs[0]!.addDirs![0]!);
  const childPid=((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const mid=f.send(p.c,p.pair.id,'must-not-lose');

  const server=await listenBroker(tmp.directory,async(method,params,socket)=>{
    if(method==='agy.hook.event')return f.runtime.hookEvent(params as Parameters<AgyRoomRuntime['hookEvent']>[0],()=>!socket.destroyed&&socket.writable);
    throw new Error('unexpected '+method);
  });
  t.after(()=>server.close());

  const out=await runAgyHook(JSON.stringify({
    hookEventName:'PreInvocation',conversationId:sessionId,invocationNum:1,initialNumSteps:2,
  }),{
    env:{[AGY_HOOK_TOKEN_ENV]:token!,NXBRIDGE_HOME:tmp.directory},
    pid:childPid,
    startedAt:Date.now()-3400,
  });
  assert.equal(out,'{}');
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.state,'accepted','超时预算已耗尽时不得认领导致丢信');
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.attempts,0);


  const freshHookPid=((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  const posRes=await f.runtime.hookEvent({token:token!,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:2,hook_pid:freshHookPid,started_at:Date.now()});
  assert.ok(posRes.inject_text,'T-a 正向对照：同一 freshHookPid 无延迟时正常领取');
  const mid2=f.send(p.c,p.pair.id,'must-not-lose-slow');
  const origVerifySlow=(f.runtime as unknown as {verifyOwnedChild:(...a:unknown[])=>Promise<unknown>}).verifyOwnedChild.bind(f.runtime);
  let slowOnce=true;
  t.mock.method(f.runtime as unknown as {verifyOwnedChild:(...a:unknown[])=>Promise<unknown>},'verifyOwnedChild',async(...args:unknown[])=>{
    if(slowOnce){slowOnce=false;await delay(3300);}
    return origVerifySlow(...args);
  });
  const slowBrokerRes=await f.runtime.hookEvent({token:token!,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:2,initial_num_steps:3,hook_pid:freshHookPid,started_at:Date.now()});
  assert.deepEqual(slowBrokerRes,{},'协调器到达后变慢越过 3.2s 预算时不得扣下消息');
  assert.equal(f.store.rooms.deliveryFor(mid2.id,agy.peerId)?.state,'accepted');
  assert.equal(f.store.rooms.deliveryFor(mid2.id,agy.peerId)?.attempts,0);


  const osStartedAt=(await processStartWallClock())((await processIdentity(freshHookPid)).startedAt);
  assert.notEqual(osStartedAt,undefined,'负向对照必须取得真实钩子进程的 OS 启动时刻');
  await delay(Math.max(0,osStartedAt!+hookBudget('agy','PreInvocation').request-Date.now()));
  const refreshedStartRes=await f.runtime.hookEvent({token:token!,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:3,initial_num_steps:3,hook_pid:freshHookPid,started_at:Date.now()});
  assert.deepEqual(refreshedStartRes,{},'刷新 started_at 不能重置已过期官方钩子的 OS 认领时限');
  assert.equal(f.store.rooms.deliveryFor(mid2.id,agy.peerId)?.state,'accepted');
  assert.equal(f.store.rooms.deliveryFor(mid2.id,agy.peerId)?.attempts,0);

  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='contextObserved'&&f.runtime.handoffReady());


  const midClaim=pendingValue<true>(),releaseBeforeSubmit=pendingValue<true>();
  const origSend=f.adapter.sendOwned.bind(f.adapter);
  let hookedOnce=false;
  t.mock.method(f.adapter,'sendOwned',async(route:AgyRoute,input:AgyPromptInput)=>{
    if(!hookedOnce){
      hookedOnce=true;
      const wrapped={...input,beforeSubmit:async()=>{
        midClaim.resolve(true);
        await releaseBeforeSubmit.promise;
        return input.beforeSubmit();
      }};
      return origSend(route,wrapped);
    }
    return origSend(route,input);
  });
  f.runtime.poll();
  await midClaim.promise;
  assert.equal(f.runtime.activeTaskProvenance(agy.peerId),undefined,'准备中的原生请求不能证明当前任务来源');
  assert.equal(f.adapter.promptInProgress(f.store.cooperationFor(agy.peerId)?{roomId:p.pair.id,memberId:agy.peerId,membershipId:agy.id,sessionId,generation:(f.runtime as any).live.get(p.pair.id).opened.route.generation}:null as any),false);
  const lateRes=await f.runtime.hookEvent({token:token!,event:'PreInvocation',conversation_id:sessionId,invocation_num:1,
    initial_num_steps:2,hook_pid:childPid,started_at:Date.now()});
  assert.deepEqual(lateRes,{},'主通道尚未真正提交 prompt 时钩子不得抢领');
  assert.equal(f.store.rooms.deliveryFor(mid2.id,agy.peerId)?.state,'accepted');
  releaseBeforeSubmit.resolve(true);
  await until(()=>f.store.rooms.deliveryFor(mid2.id,agy.peerId)?.state==='sending');
  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(mid2.id,agy.peerId)?.state==='contextObserved');
  assert.equal(f.runtime.status(p.pair.id)?.code,undefined,'主通道未因竞态触发 agy_submit_fenced');
});

test('F3/F5/F11 回归：超过 32 个轮中批次全部正常增量结算，事务失败不误标已结算',async t=>{
  const tmp=temporaryDirectory();
  const stubEntry=createHookEntryStub(tmp.directory);
  const f=roomFixture(t,['passive-progress'],{
    hookConfig:()=>({entry:stubEntry,home:tmp.directory}),
    mcpServers:()=>[{name:'nxbridge',command:process.execPath,args:[],env:[]}],
    renderMidturn:(open,originals,batchId)=>{
      const shortIds=originals.map(o=>o.message.id.slice(0,8));
      return{text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,midturn:true,
        messages:originals.map((o,i)=>({message_id:shortIds[i],message:o.message.body}))}),count:originals.length,selected:originals,shortIds};
    },
  });
  const openMany=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>openMany({...input,env:isolatedAgyEnv(tmp.directory)}));
  t.after(()=>tmp.cleanup());
  const p=f.pair('many-batches'),agy=f.promote(p);
  const first=f.send(p.x,p.pair.id,'initial');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1&&!!f.messages().find(m=>m.mockBridgePid));
  const token=readLaunchHookToken(f.launchInputs[0]!.addDirs![0]!);
  const spawnFreshHook=async()=>{
    await f.wires[0]!.request('_fixture/spawn_hook',{mode:'kill'}).response;
    return((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  };
  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const logsDir=path.join(tmp.directory,'.gemini','antigravity-cli','brain',sessionId,'.system_generated','logs');
  mkdirSync(logsDir,{recursive:true});
  const transcriptPath=path.join(logsDir,'transcript.jsonl');
  const fullPath=path.join(logsDir,'transcript_full.jsonl');
  writeFileSync(fullPath,'');

  const mids:RoomMessage[]=[];
  for(let i=0;i<35;i++){
    const msg=f.send(p.c,p.pair.id,'batch-'+i);
    mids.push(msg);
    const step=i+2;
    const res=await f.runtime.hookEvent({token:token!,event:'PreInvocation',conversation_id:sessionId,
      invocation_num:i+1,initial_num_steps:step,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
    assert.ok(res.inject_text,'第 '+(i+1)+' 批应正常领取，不受 32 上限阻断');
    appendFileSync(fullPath,JSON.stringify({step_index:step,source:'SYSTEM_SDK',type:'SYSTEM_MESSAGE',status:'DONE',content:res.inject_text})+'\n');
  }

  const origTx=f.store.transaction.bind(f.store);
  let failOnce=true;
  t.mock.method(f.store,'transaction',<T>(fn:()=>T)=>{
    if(failOnce){failOnce=false;throw new Error('simulated storage_busy');}
    return origTx(fn);
  });
  await assert.rejects(f.runtime.hookEvent({token:token!,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:36,initial_num_steps:40,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()}),/simulated storage_busy/);
  assert.equal(f.store.rooms.deliveryFor(mids[34]!.id,agy.peerId)?.state,'sending','事务回滚后保持 sending');
  await f.runtime.hookEvent({token:token!,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:37,initial_num_steps:41,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  for(const msg of mids)assert.equal(f.store.rooms.deliveryFor(msg.id,agy.peerId)?.state,'contextObserved');
  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='contextObserved');
});

test('F7 & F14 回归：首条超 64 KiB 大消息不阻塞轮中后续消息与转达；ACP 转达回退只渲染图片一次',async t=>{
  const bf=brokerFixture(t);
  const agyAdapter=new AgyAdapter(bf.broker.home,{},async()=>{throw new Error('no-spawn');});
  const services=new RoomServices(bf.store,bf.broker.config,{...bf.broker.adapters,agy:agyAdapter} as unknown as Adapters,bf.broker.home,{
    allowed:()=>true,recover:async()=>{},body:m=>m.body,codexDirectCapable:()=>false,codexTransport:()=>({} as never),wakeCodex:async()=>false,
    wakeWork:work=>work,wake:()=>{},authorizeOrigin:()=>undefined,userRequest:()=>{},userRequestEnded:()=>{},deliveryHeld:()=>{},
  });
  const g=bf.store.register(registration('agy','g-big',{name:'Gemini',state:'ready'}));
  const room=bf.store.rooms.create([bf.c.id,bf.x.id,g.id]);
  const open={route:{roomId:room.id,memberId:g.id,membershipId:bf.store.rooms.membership(room.id,g.id)!.id,sessionId:'g-big',generation:'gen-1'},
    capabilities:{protocolVersion:1 as const,images:false,loadSession:true,resumeSession:true,closeSession:true},state:'ready' as const,permission:'bypass' as const};
  const ports=(services.agy as unknown as {ports:AgyRoomPorts}).ports;


  const huge=bf.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:bf.x.id,callId:'huge',body:'A'.repeat(70000),addressees:[{peerId:g.id,replyRequired:false}]});
  const withImage=bf.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:bf.x.id,callId:'with-img',body:'see attached',addressees:[{peerId:g.id,replyRequired:false}]});
  const withImageOriginal={message:{...withImage.message,attachments:[{ref:'img-1',assetId:'asset-1',mimeType:'image/png',byteLength:10,width:1,height:1,label:'img'}]},delivery:withImage.deliveries.find(d=>d.peerId===g.id)!};
  const small=bf.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:bf.x.id,callId:'small',body:'short update',addressees:[{peerId:g.id,replyRequired:false}]});
  const op=bf.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:bf.c.id,callId:'op-small',intent:'operator',broadcast:true,body:'urgent op',addressees:[]});
  const hugeOp=bf.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:bf.c.id,callId:'op-huge',intent:'operator',broadcast:true,body:'H'.repeat(70000),addressees:[]});
  const toOrig=(r:typeof huge)=>({message:r.message,delivery:r.deliveries.find(d=>d.peerId===g.id)!});
  assert.equal(ports.renderMidturn!(open,[toOrig(huge),toOrig(small)],randomUUID()),undefined,'超大普通队头后只有普通消息时必须留给主 ACP 保持 FIFO');
  assert.equal(ports.renderMidturn!(open,[withImageOriginal,toOrig(small)],randomUUID()),undefined,'带图片队头阻止普通消息抢跑，留给主 ACP 渲染真实图片');
  const midOpJump=ports.renderMidturn!(open,[toOrig(huge),withImageOriginal,toOrig(small),toOrig(op)],randomUUID());
  assert.ok(midOpJump);
  assert.deepEqual(midOpJump.selected?.map(o=>o.message.id),[op.message.id],'队头非转达时仅允许可装入的用户转达越过，普通消息不越队');
  assert.equal((JSON.parse(midOpJump.text) as {authority?:string}).authority,'member_messages_only_no_tool_approval','轮中 systemMessage 显式标注不授予工具批准');
  assert.equal(ports.renderMidturn!(open,[toOrig(hugeOp),toOrig(op)],randomUUID()),undefined,'超大用户转达在队头时，后续转达不得越过它抢跑');


  bf.store.deactivate(g.id);
  bf.store.saveEndpoint({peerId:g.id,mode:'agy-acp',address:'agy:gen-1',epoch:'gen-1',runtimeId:'gen-1',pid:null,procStart:null,seenAt:Date.now(),active:true,roomCapability:1});
  let imageRenderCalls=0;
  const origRender=services.images.render.bind(services.images);
  t.mock.method(services.images,'render',async(...args:Parameters<typeof origRender>)=>{imageRenderCalls++;return origRender(...args);});
  const big1=bf.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:bf.x.id,callId:'acp-big1',body:'B'.repeat(160000),addressees:[{peerId:g.id,replyRequired:false}]});
  const big2=bf.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:bf.x.id,callId:'acp-big2',body:'C'.repeat(120000),addressees:[{peerId:g.id,replyRequired:false}]});
  const lateOp=bf.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:bf.c.id,callId:'acp-op',intent:'operator',broadcast:true,body:'override op',addressees:[]});
  const acpOriginals=[big1,big2,lateOp].map(r=>({message:r.message,delivery:r.deliveries.find(d=>d.peerId===g.id)!}));
  const rendered=await ports.render(open,acpOriginals);
  assert.equal(imageRenderCalls,1,'转达重排在进入图片渲染前完成，images.render 只调用一次');
  assert.deepEqual(rendered.selected?.map(o=>o.message.id),[lateOp.message.id]);
});

test('Blocker 1 回归：失效捕获来源不坍缩为另一存活窗口；未确认轮中不授新权；轮中冲突立即中止已打开的用户表单',async t=>{
  const tmp=temporaryDirectory();
  const stubEntry=createHookEntryStub(tmp.directory);
  const shown:Parameters<NonNullable<AgyRoomPorts['nativeUser']>['present']>[0][]=[];
  let pendingDecision:ReturnType<typeof pendingValue<{kind:'permission';outcome:'selected';optionId:string}>>|undefined;
  const f=roomFixture(t,['native','passive-progress','passive-progress'],{
    hookConfig:()=>({entry:stubEntry,home:tmp.directory}),
    mcpServers:()=>[{name:'nxbridge',command:process.execPath,args:[],env:[]}],
    renderMidturn:(open,originals,batchId)=>{
      const shortIds=originals.map(o=>o.message.id.slice(0,8));
      return{text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,midturn:true,
        messages:originals.map((o,i)=>({message_id:shortIds[i],message:o.message.body}))}),count:originals.length,selected:originals,shortIds};
    },
    authorizeOrigin:(message,actor)=>actor.host==='claude'
      ?{peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}
      :message.body.includes('fg-codex')
        ?{peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}:undefined,
    nativeUser:{present:async input=>{
      shown.push(input);
      if(pendingDecision)return pendingDecision.promise;
      return{kind:'permission',outcome:'selected',optionId:'once'};
    }},
  });
  const openOrig=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>openOrig({...input,env:isolatedAgyEnv(tmp.directory)}));
  t.after(()=>tmp.cleanup());


  const a=f.pair('stale-collapse'),agyA=f.promote(a);
  const msgA=f.send(a.c,a.pair.id,'fg-claude-a');
  const msgB=f.send(a.x,a.pair.id,'fg-codex-b');
  const epB=f.store.endpoint(a.x.id)!;
  f.store.deactivate(a.x.id,epB.epoch);
  f.store.saveEndpoint({...epB,epoch:'rotated-window-b'});
  f.runtime.poll();
  await until(()=>f.messages().some(m=>m.id==='permission'&&m.result?.outcome?.outcome==='cancelled')&&
    f.store.rooms.deliveryFor(msgA.id,agyA.peerId)?.state==='unknown'&&
    f.store.rooms.deliveryFor(msgB.id,agyA.peerId)?.state==='unknown'&&
    f.runtime.handoffReady());
  assert.equal(shown.length,0,'B 失效后混合批次仍为歧义，不得坍缩路由给 A');
  assert.equal(f.runtime.activeTaskProvenance(agyA.peerId),undefined,'已结束的歧义轮次不再提供任务来源');
  assert.ok(f.store.events(0).some(ev=>ev.type==='agy.native_user.ambiguous'&&(ev.data as {roomId?:string})?.roomId===a.pair.id));


  const b=f.pair('midturn-grant'),agyB=f.promote(b);
  f.send(b.x,b.pair.id,'bg-only-start');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===2&&f.messages().filter(m=>m.mockBridgePid).length>=2);
  const childPidB=((await f.wires[1]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  const hookTokenB=readLaunchHookToken(f.launchInputs[1]!.addDirs![0]!);
  const sessionIdB=f.store.peer(agyB.peerId).sessionId!;
  const logsDirB=path.join(tmp.directory,'.gemini','antigravity-cli','brain',sessionIdB,'.system_generated','logs');
  mkdirSync(logsDirB,{recursive:true});
  const transcriptB=path.join(logsDirB,'transcript.jsonl');
  const fullPathB=path.join(logsDirB,'transcript_full.jsonl');
  assert.equal(f.runtime.activeTaskProvenance(agyB.peerId)?.user.kind,'none');
  f.send(b.c,b.pair.id,'fg-claude-mid');
  const claimedB=await f.runtime.hookEvent({token:hookTokenB,event:'PreInvocation',conversation_id:sessionIdB,
    invocation_num:1,initial_num_steps:2,transcript_path:transcriptB,hook_pid:childPidB,started_at:Date.now()});
  assert.ok(claimedB.inject_text);
  assert.equal(f.runtime.activeTaskProvenance(agyB.peerId)?.user.kind,'none','未确认落盘的轮中消息不得提前授予用户来源权限');
  writeFileSync(fullPathB,JSON.stringify({step_index:2,source:'SYSTEM_SDK',type:'SYSTEM_MESSAGE',status:'DONE',content:claimedB.inject_text})+'\n');
  await f.runtime.hookEvent({token:hookTokenB,event:'PreInvocation',conversation_id:sessionIdB,
    invocation_num:2,initial_num_steps:3,transcript_path:transcriptB,hook_pid:childPidB,started_at:Date.now()});
  const confirmed=f.runtime.activeTaskProvenance(agyB.peerId)?.user;
  assert.equal(confirmed?.kind==='unique'&&confirmed.origin.peerId,b.c.id,'落盘确认后才进入已确认来源集合');
  await f.wires[1]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.runtime.status(b.pair.id)?.state==='ready'&&f.runtime.handoffReady());


  pendingDecision=pendingValue();
  const c=f.pair('midturn-abort-form'),agyC=f.promote(c);
  f.send(c.c,c.pair.id,'fg-claude-initial');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===3&&f.messages().filter(m=>m.mockBridgePid).length>=3);
  const childPidC=((await f.wires[2]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  const hookTokenC=readLaunchHookToken(f.launchInputs[2]!.addDirs![0]!);
  const sessionIdC=f.store.peer(agyC.peerId).sessionId!;
  await f.wires[2]!.notify('_fixture/late_permission',{});
  await until(()=>shown.length===1);
  assert.equal(shown[0]!.signal.aborted,false);
  f.send(c.x,c.pair.id,'fg-codex-conflict');
  const conflictClaim=await f.runtime.hookEvent({token:hookTokenC,event:'PreInvocation',conversation_id:sessionIdC,
    invocation_num:1,initial_num_steps:2,hook_pid:childPidC,started_at:Date.now()});
  assert.ok(conflictClaim.inject_text);
  assert.equal(shown[0]!.signal.aborted,true,'轮中引入不同用户来源时立即中止敞开的用户确认表单');
  pendingDecision.resolve({kind:'permission',outcome:'selected',optionId:'once'});
  await until(()=>f.messages().filter(m=>m.id==='permission').length>=2);
  assert.deepEqual(f.messages().filter(m=>m.id==='permission').at(-1)!.result,{outcome:{outcome:'cancelled'}},'来源集合改变后绝不提交旧窗口批准');
  await f.wires[2]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.runtime.status(c.pair.id)?.state==='ready'&&f.runtime.handoffReady());
});

test('Blocker 2 回归：旧提示 A 的迟到或跨异步核验回调绝不跨入新提示 B 领取消息',async t=>{
  const tmp=temporaryDirectory();
  const stubEntry=createHookEntryStub(tmp.directory);
  const f=roomFixture(t,['passive-progress'],{
    hookConfig:()=>({entry:stubEntry,home:tmp.directory}),
    mcpServers:()=>[{name:'nxbridge',command:process.execPath,args:[],env:[]}],
    renderMidturn:(open,originals,batchId)=>{
      const shortIds=originals.map(o=>o.message.id.slice(0,8));
      return{text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,midturn:true,
        messages:originals.map((o,i)=>({message_id:shortIds[i],message:o.message.body}))}),count:originals.length,selected:originals,shortIds};
    },
  });
  t.after(()=>tmp.cleanup());
  const p=f.pair('cross-prompt'),agy=f.promote(p);
  const promptA=f.send(p.x,p.pair.id,'prompt-A');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1&&!!f.messages().find(m=>m.mockBridgePid));
  const childPid=((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  const hookToken=readLaunchHookToken(f.launchInputs[0]!.addDirs![0]!);
  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const startedDuringA=Date.now();


  const verifyEntered=pendingValue<true>(),releaseVerify=pendingValue<true>();
  const origVerify=(f.runtime as unknown as {verifyOwnedChild:(...a:unknown[])=>Promise<unknown>}).verifyOwnedChild.bind(f.runtime);
  let interceptOnce=true;
  t.mock.method(f.runtime as unknown as {verifyOwnedChild:(...a:unknown[])=>Promise<unknown>},'verifyOwnedChild',async(...args:unknown[])=>{
    const res=await origVerify(...args);
    if(interceptOnce){
      interceptOnce=false;
      verifyEntered.resolve(true);
      await releaseVerify.promise;
    }
    return res;
  });
  const delayedFromA=f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:2,hook_pid:childPid,started_at:startedDuringA});
  await verifyEntered.promise;


  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(promptA.id,agy.peerId)?.state==='contextObserved'&&f.runtime.status(p.pair.id)?.state==='ready'&&f.runtime.handoffReady());
  await delay(10);
  const promptB=f.send(p.x,p.pair.id,'prompt-B');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===2&&f.store.rooms.deliveryFor(promptB.id,agy.peerId)?.state==='sending');
  const msgForB=f.send(p.c,p.pair.id,'must-stay-for-B');

  releaseVerify.resolve(true);
  assert.deepEqual(await delayedFromA,{},'跨提示 A->B 的异步回调不得领取提示 B 的消息');
  assert.equal(f.store.rooms.deliveryFor(msgForB.id,agy.peerId)?.state,'accepted');
  assert.equal(f.store.rooms.deliveryFor(msgForB.id,agy.peerId)?.attempts,0);


  const lateAfterB=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:2,hook_pid:childPid,started_at:startedDuringA});
  assert.deepEqual(lateAfterB,{},'早于提示 B 提交时刻启动的旧回调不得领取提示 B 的消息');
  assert.equal(f.store.rooms.deliveryFor(msgForB.id,agy.peerId)?.state,'accepted');

  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(promptB.id,agy.peerId)?.state==='contextObserved');
});

test('Blocker 3 & Finding 4 回归：transcript 替换或截断清空旧证据，且取消轮次仍独立结算已落盘轮中正文',async t=>{
  const tmp=temporaryDirectory();
  const stubEntry=createHookEntryStub(tmp.directory);
  const f=roomFixture(t,['passive-progress'],{
    hookConfig:()=>({entry:stubEntry,home:tmp.directory}),
    mcpServers:()=>[{name:'nxbridge',command:process.execPath,args:[],env:[]}],
    renderMidturn:(open,originals,batchId)=>{
      const shortIds=originals.map(o=>o.message.id.slice(0,8));
      return{text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,midturn:true,
        messages:originals.map((o,i)=>({message_id:shortIds[i],message:o.message.body}))}),count:originals.length,selected:originals,shortIds};
    },
  });
  const openOrig=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>openOrig({...input,env:isolatedAgyEnv(tmp.directory)}));
  t.after(()=>tmp.cleanup());

  const p=f.pair('cancel-reconcile'),agy=f.promote(p);
  const first=f.send(p.x,p.pair.id,'initial-turn');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1&&!!f.messages().find(m=>m.mockBridgePid));
  const hookToken=readLaunchHookToken(f.launchInputs[0]!.addDirs![0]!);
  const spawnFreshHook=async()=>{
    await f.wires[0]!.request('_fixture/spawn_hook',{mode:'kill'}).response;
    return((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  };
  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const transcriptRoot=path.join(tmp.directory,'.gemini','antigravity-cli');
  const logsDir=path.join(transcriptRoot,'brain',sessionId,'.system_generated','logs');
  mkdirSync(logsDir,{recursive:true});
  const transcriptPath=path.join(logsDir,'transcript.jsonl');
  const fullPath=path.join(logsDir,'transcript_full.jsonl');


  const probeBatch=randomUUID();
  const probeLine=JSON.stringify({step_index:2,source:'SYSTEM_SDK',type:'SYSTEM_MESSAGE',status:'DONE',
    content:JSON.stringify({midturn_batch:probeBatch,messages:[{message_id:'abcdef12'}]})})+'\n';
  writeFileSync(fullPath,probeLine);
  const cursor=createTranscriptCursor();
  assert.equal(scanAgyTranscriptBatches(transcriptPath,sessionId,cursor,transcriptRoot).has(probeBatch),true);

  writeFileSync(fullPath,'');
  assert.equal(scanAgyTranscriptBatches(transcriptPath,sessionId,cursor,transcriptRoot).has(probeBatch),false,'文件截断后必须清空旧证据');

  writeFileSync(fullPath,probeLine);
  assert.equal(scanAgyTranscriptBatches(transcriptPath,sessionId,cursor,transcriptRoot).has(probeBatch),true);
  unlinkSync(fullPath);
  writeFileSync(fullPath,'{"step_index":0,"type":"USER_INPUT","source":"USER_EXPLICIT","content":"fresh"}\n');
  assert.equal(scanAgyTranscriptBatches(transcriptPath,sessionId,cursor,transcriptRoot).has(probeBatch),false,'文件替换后必须清空旧证据');

  const padLine=JSON.stringify({step_index:1,type:'GENERIC',source:'MODEL',status:'DONE',content:'P'.repeat(65536)})+'\n';
  writeFileSync(fullPath,padLine.repeat(150));


  const midOk=f.send(p.c,p.pair.id,'mid-observed-before-cancel');
  const claimOk=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:3,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.ok(claimOk.inject_text);
  const midMissing=f.send(p.x,p.pair.id,'mid-missing-before-cancel');
  const claimMissing=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:2,initial_num_steps:4,transcript_path:path.join(tmp.directory,'evil','brain',sessionId,'.system_generated','logs','transcript.jsonl'),
    hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.ok(claimMissing.inject_text);
  const midReceiptLost=f.send(p.c,p.pair.id,'mid-receipt-lost-before-cancel');
  const claimLost=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:3,initial_num_steps:5,transcript_path:transcriptPath,hook_pid:await spawnFreshHook(),started_at:Date.now()});
  assert.ok(claimLost.inject_text);

  f.store.deleteSetting('roomBatch:'+midReceiptLost.id);

  appendFileSync(fullPath,JSON.stringify({step_index:3,source:'SYSTEM_SDK',type:'SYSTEM_MESSAGE',status:'DONE',content:claimOk.inject_text})+'\n');
  const route=(f.runtime as unknown as {live:Map<string,{opened:{route:AgyRoute}}>}).live.get(p.pair.id)!.opened.route;
  await f.adapter.cancelOwned(route);
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='unknown'&&f.runtime.handoffReady());
  assert.equal(f.store.rooms.deliveryFor(midOk.id,agy.peerId)?.state,'contextObserved','即使超过 9 MiB 且 ACP 轮次取消，已落盘的轮中正文仍按正向证据独立结算');
  assert.equal(f.store.rooms.deliveryFor(midMissing.id,agy.peerId)?.state,'unknown','缺正向证据的轮中批次结算为 unknown 且不重放');
  assert.equal(f.store.rooms.deliveryFor(midReceiptLost.id,agy.peerId)?.state,'unknown','R3: 持久回执缺失时仍保守收口为 unknown，不卡在 sending');
  assert.equal(f.held.some(notice=>notice.message.id===midMissing.id&&notice.code==='agy_midturn_unconfirmed'),true);
  assert.equal(f.held.some(notice=>notice.message.id===midReceiptLost.id&&notice.code==='agy_midturn_unconfirmed'),true);
});

test('dc8af812 回归 1：继承失效 agyOrigin 不丢弃也不被重入成员覆盖；延迟展示前复核授权',async t=>{
  const tmp=temporaryDirectory();
  t.after(()=>tmp.cleanup());
  const shown:Parameters<NonNullable<AgyRoomPorts['nativeUser']>['present']>[0][]=[];
  const f=roomFixture(t,['native','native'],{
    authorizeOrigin:(message,actor)=>{
      const inherited=message.inReplyTo?f.store.setting<{peerId:string;sessionId:string;endpointEpoch:string;bindingEpoch?:string;membershipId?:string}>('agyOrigin:'+message.inReplyTo):undefined;
      if(inherited)return{...inherited,membershipId:inherited.membershipId??''};
      return{peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId};
    },
    nativeUser:{present:async input=>{shown.push(input);return{kind:'permission',outcome:'selected',optionId:'once'};}},
  });



  const a=f.pair('rejoin-no-revive'),agyA=f.promote(a);
  const oldMemId=f.store.rooms.membership(a.pair.id,a.c.id)!.id;
  const m1=f.send(a.c,a.pair.id,'m1-from-old-membership');
  f.store.rooms.transition(f.store.rooms.deliveryFor(m1.id,agyA.peerId)!,'contextObserved');
  f.store.rooms.leave(a.pair.id,a.c.id);
  const rejoined=f.store.rooms.join(a.pair.id,a.c.id);
  assert.notEqual(rejoined.id,oldMemId);
  const m2=f.send(a.x,a.pair.id,'m2-reply-to-old','message',{inReplyTo:m1.id});
  const savedM2=f.store.setting<{membershipId?:string}>('agyOrigin:'+m2.id);
  assert.equal(savedM2?.membershipId,oldMemId,'继承快照不得用重入后的新 membershipId 覆盖');
  f.runtime.poll();
  await until(()=>f.messages().some(m=>m.id==='permission'&&m.result?.outcome?.outcome==='cancelled'));
  assert.equal(shown.length,0,'重入成员不得通过继承的旧 membershipId 复活权限');


  const b=f.pair('inherited-stale-no-collapse'),agyB=f.promote(b);
  const bm1=f.send(b.c,b.pair.id,'bm1-stale-later');
  f.store.rooms.transition(f.store.rooms.deliveryFor(bm1.id,agyB.peerId)!,'contextObserved');
  const epC=f.store.endpoint(b.c.id)!;
  f.store.deactivate(b.c.id,epC.epoch);
  f.store.saveEndpoint({...epC,epoch:'rotated-c-epoch'});
  const bm2=f.send(b.x,b.pair.id,'bm2-inherits-stale-c','message',{inReplyTo:bm1.id});
  assert.ok(f.store.setting('agyOrigin:'+bm2.id),'失效的继承快照必须持久化保留，不得静默丢弃');
  f.send(b.x,b.pair.id,'bm3-live-x');
  f.runtime.poll();
  await until(()=>f.messages().filter(m=>m.id==='permission'&&m.result?.outcome?.outcome==='cancelled').length>=2);
  assert.equal(shown.length,0,'混合批次 [失效继承 C, 存活 X] 不得坍缩路由给 X');


  let authorized=true;
  let presentCalls=0;
  const answers:AgyNativeRequest[]=[];
  const route:AgyRoute={roomId:b.pair.id,memberId:agyB.peerId,membershipId:agyB.id,generation:'g-defer',sessionId:'s-defer'};
  const origin={peerId:b.x.id,sessionId:b.x.sessionId!,endpointEpoch:b.x.sessionId!,membershipId:f.store.rooms.membership(b.pair.id,b.x.id)!.id};
  const ur=new AgyUserRequests(
    f.store,
    {present:async()=>{presentCalls++;return{kind:'permission',outcome:'selected',optionId:'once'};}},
    10_000,
    ()=>true,
    ()=>true,
    async(req,decision)=>{answers.push(req);assert.deepEqual(decision,{kind:'permission',outcome:'cancelled'});},
    ()=>{},
  );
  const openPromise=ur.open({
    route,requestKey:'rk-defer',origin:{messageId:'m',senderMemberId:b.x.id,senderSessionId:b.x.sessionId!},
    kind:'permission',toolCall:{toolCallId:'tc',title:'t'},options:[{optionId:'once',name:'允许',kind:'allow_once'}],
  },origin,'agy_native_user_unavailable',()=>authorized);

  authorized=false;
  await openPromise;
  assert.equal(presentCalls,0,'延迟展示微任务执行前授权已失效，不得调用 port.present');
  assert.equal(answers.length,1);
});

test('dc8af812 回归 2：transcript 规范根目录约束允许启动期根别名，拒绝子目录符号链接逃逸与别名改指',t=>{
  const tmp=temporaryDirectory();
  t.after(()=>tmp.cleanup());
  const dirLinkType=process.platform==='win32'?'junction':'dir';
  const sessionId='conv-canonical-1';
  const realRoot=path.join(tmp.directory,'real-appdata');
  const aliasRoot=path.join(tmp.directory,'alias-appdata');
  const externalAlias=path.join(tmp.directory,'external-alias');
  const evilRoot=path.join(tmp.directory,'evil-appdata');
  const logsDir=path.join(realRoot,'brain',sessionId,'.system_generated','logs');
  mkdirSync(logsDir,{recursive:true});
  mkdirSync(path.join(evilRoot,'brain',sessionId,'.system_generated','logs'),{recursive:true});
  const realFull=path.join(logsDir,'transcript_full.jsonl');
  const evilFull=path.join(evilRoot,'brain',sessionId,'.system_generated','logs','transcript_full.jsonl');
  writeFileSync(realFull,'{"step_index":1,"type":"SYSTEM_MESSAGE","source":"SYSTEM_SDK","content":"ok"}\n');
  writeFileSync(evilFull,'{"step_index":1,"type":"SYSTEM_MESSAGE","source":"SYSTEM_SDK","content":"evil"}\n');
  symlinkSync(realRoot,aliasRoot,dirLinkType);
  symlinkSync(realRoot,externalAlias,dirLinkType);


  const pin=pinAgyTranscriptRoot(aliasRoot);
  const viaAlias=path.join(aliasRoot,'brain',sessionId,'.system_generated','logs','transcript.jsonl');
  const resolved=resolveSafeAgyTranscriptPath(viaAlias,sessionId,pin);
  assert.ok(resolved,'启动期捕获的合法根别名必须放行');
  assert.equal(resolved!.toLowerCase(),realpathSync.native(realFull).toLowerCase(),'返回规范真实路径');


  const viaExternal=path.join(externalAlias,'brain',sessionId,'.system_generated','logs','transcript.jsonl');
  assert.equal(resolveSafeAgyTranscriptPath(viaExternal,sessionId,pin),undefined,'非启动期根别名必须拒绝');


  if(process.platform==='win32')rmdirSync(aliasRoot);
  else unlinkSync(aliasRoot);
  symlinkSync(evilRoot,aliasRoot,dirLinkType);
  assert.equal(resolveSafeAgyTranscriptPath(viaAlias,sessionId,pin),undefined,'启动后改指的根别名必须拒绝');


  const escapeRoot=path.join(tmp.directory,'escape-appdata');
  mkdirSync(escapeRoot,{recursive:true});
  const escapePin=pinAgyTranscriptRoot(escapeRoot);
  symlinkSync(path.join(evilRoot,'brain'),path.join(escapeRoot,'brain'),dirLinkType);
  const escapePath=path.join(escapeRoot,'brain',sessionId,'.system_generated','logs','transcript.jsonl');
  assert.equal(resolveSafeAgyTranscriptPath(escapePath,sessionId,escapePin),undefined,'brain 符号链接逃逸必须拒绝');
});

test('1dc8f187 回归：OS 启动时刻缺失失败关闭、Linux btime 跳变即时重算、短暂打开失败不归零游标',async t=>{

  let simulatedBtime=1_700_000_000;
  const readStat=()=>`cpu 0 0\nbtime ${simulatedBtime}\n`;
  const clock1=await processStartWallClock({platform:'linux',readStat,ticksPerSecond:100});
  const t1=clock1('500')!;
  simulatedBtime+=3600;
  const clock2=await processStartWallClock({platform:'linux',readStat,ticksPerSecond:100});
  const t2=clock2('500')!;
  assert.equal(t2-t1,3_600_000,'R2-c: btime 跳变后无需重启即可反映最新墙钟');
  const badClock=await processStartWallClock({platform:'linux',readStat:()=>'no-btime',ticksPerSecond:100});
  assert.equal(badClock('500'),undefined);


  const tmp=temporaryDirectory();
  const sessionId='conv-n1a-1';
  const root=path.join(tmp.directory,'.gemini','antigravity-cli');
  const logsDir=path.join(root,'brain',sessionId,'.system_generated','logs');
  mkdirSync(logsDir,{recursive:true});
  const fullPath=path.join(logsDir,'transcript_full.jsonl');
  const line1=JSON.stringify({step_index:1,type:'GENERIC',source:'MODEL',content:'A'.repeat(200)})+'\n';
  writeFileSync(fullPath,line1);
  const cursor=createTranscriptCursor();
  scanAgyTranscriptBatches(fullPath,sessionId,cursor,root);
  const savedOffset=cursor.offset;
  assert.ok(savedOffset>0);

  scanAgyTranscriptBatches(path.join(tmp.directory,'missing','transcript.jsonl'),sessionId,cursor,root);
  assert.equal(cursor.offset,savedOffset,'N1-a: 短暂失败不得将游标重置回 0');


  const stubEntry=createHookEntryStub(tmp.directory);
  const f=roomFixture(t,['passive-progress'],{
    hookConfig:()=>({entry:stubEntry,home:tmp.directory}),
    mcpServers:()=>[{name:'nxbridge',command:process.execPath,args:[],env:[]}],
    renderMidturn:(open,originals,batchId)=>{
      const shortIds=originals.map(o=>o.message.id.slice(0,8));
      return{text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,midturn:true,
        messages:originals.map((o,i)=>({message_id:shortIds[i],message:o.message.body}))}),count:originals.length,selected:originals,shortIds};
    },
  });
  t.after(()=>tmp.cleanup());
  const p=f.pair('r2a-closed'),agy=f.promote(p);
  const first=f.send(p.x,p.pair.id,'r2a-turn');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1&&!!f.messages().find(m=>m.mockBridgePid));
  const hookToken=readLaunchHookToken(f.launchInputs[0]!.addDirs![0]!);
  const hookPid=((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  const sid=f.store.peer(agy.peerId).sessionId!;
  const pendingMsg=f.send(p.c,p.pair.id,'must-not-claim-without-os-time');
  const origVerify=(f.runtime as unknown as {verifyOwnedChild:(...a:unknown[])=>Promise<Record<string,unknown>>}).verifyOwnedChild.bind(f.runtime);
  t.mock.method(f.runtime as unknown as {verifyOwnedChild:(...a:unknown[])=>Promise<Record<string,unknown>>},'verifyOwnedChild',async(...args:unknown[])=>{
    const res=await origVerify(...args);
    return{...res,osStartMs:undefined};
  });
  const res=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sid,
    invocation_num:1,initial_num_steps:2,hook_pid:hookPid,started_at:Date.now()});
  assert.deepEqual(res,{},'R2-a: osStartMs 缺失时必须失败关闭，不得退回调用方自报 started_at');
  assert.equal(f.store.rooms.deliveryFor(pendingMsg.id,agy.peerId)?.state,'accepted');
  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='contextObserved');
});

test('d61f754f activeDelivery：只读返回精确成员/会话/代次与逐副本 attempts/epoch，区分提交/进展/落盘观察并在终态与换绑清零',async t=>{
  const tmp=temporaryDirectory();
  const stubEntry=createHookEntryStub(tmp.directory);
  let openedRoute:AgyRoute|undefined;
  const f=roomFixture(t,['passive-progress'],{
    registered:open=>{openedRoute=open.route;},
    hookConfig:()=>({entry:stubEntry,home:tmp.directory}),
    mcpServers:()=>[{name:'nxbridge',command:process.execPath,args:[],env:[]}],
    renderMidturn:(open,originals,batchId)=>{
      const shortIds=originals.map(o=>o.message.id.slice(0,8));
      return{text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,midturn:true,
        messages:originals.map((o,i)=>({message_id:shortIds[i],message:o.message.body}))}),count:originals.length,selected:originals,shortIds};
    },
  });
  const openOrig=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>openOrig({...input,env:isolatedAgyEnv(tmp.directory)}));
  t.after(()=>tmp.cleanup());

  const p=f.pair('active-delivery'),agy=f.promote(p);
  assert.equal(f.runtime.activeDelivery(agy.peerId),undefined,'空闲未打开时返回 undefined');
  const first=f.send(p.x,p.pair.id,'initial-work');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1&&!!f.wires[0]);
  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const generation=openedRoute!.generation;


  const snap1=f.runtime.activeDelivery(agy.peerId);
  assert.ok(snap1);
  assert.equal(snap1.roomId,p.pair.id);
  assert.equal(snap1.membershipId,agy.id);
  assert.equal(snap1.sessionId,sessionId);
  assert.equal(snap1.generation,generation);
  assert.equal(typeof snap1.startedAt,'number');
  assert.equal(snap1.progress?.kind,'submitted');
  assert.deepEqual(snap1.initialClaims,[{messageId:first.id,...(first.topicId?{topicId:first.topicId}:{}),attempts:1,epoch:generation}]);
  assert.deepEqual(snap1.midturnOffered,[]);
  assert.deepEqual(snap1.midturnObserved,[]);


  await f.wires[0]!.request('_fixture/progress',{phase:'tool'}).response;
  await until(()=>f.runtime.activeDelivery(agy.peerId)?.progress?.kind==='tool');
  assert.ok(f.runtime.status(p.pair.id)!.toolActivity!.acpUpdates>0);


  const hookToken=readLaunchHookToken(f.launchInputs[0]!.addDirs![0]!);
  const logsDir=path.join(tmp.directory,'.gemini','antigravity-cli','brain',sessionId,'.system_generated','logs');
  mkdirSync(logsDir,{recursive:true});
  const transcriptPath=path.join(logsDir,'transcript.jsonl');
  const fullPath=path.join(logsDir,'transcript_full.jsonl');
  writeFileSync(fullPath,'');
  const roomState=f.store.rooms.room(p.pair.id)!;
  const mid=f.store.rooms.accept({roomId:p.pair.id,expectedRevision:roomState.revision,senderId:p.c.id,callId:'midturn-item',topic:{id:randomUUID()},body:'测试原文 midturn-item',addressees:[{peerId:agy.peerId,replyRequired:false}]}).message;
  assert.ok(mid.topicId,'带话题的房间消息必须保留 topicId');
  const hookPid1=((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  const claimed=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:2,transcript_path:transcriptPath,hook_pid:hookPid1,started_at:Date.now()});
  assert.ok(claimed.inject_text);
  const snapOffered=f.runtime.activeDelivery(agy.peerId);
  assert.deepEqual(snapOffered?.midturnOffered,[{messageId:mid.id,topicId:mid.topicId,attempts:1,epoch:generation}]);
  assert.deepEqual(snapOffered?.midturnObserved,[]);

  appendFileSync(fullPath,JSON.stringify({step_index:2,source:'SYSTEM_SDK',type:'SYSTEM_MESSAGE',status:'DONE',content:claimed.inject_text})+'\n');
  await f.wires[0]!.request('_fixture/spawn_hook',{mode:'kill'}).response;
  const hookPid2=((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:2,initial_num_steps:3,transcript_path:transcriptPath,hook_pid:hookPid2,started_at:Date.now()});
  const snapObserved=f.runtime.activeDelivery(agy.peerId);
  assert.deepEqual(snapObserved?.midturnOffered,[]);
  assert.deepEqual(snapObserved?.midturnObserved,[{messageId:mid.id,topicId:mid.topicId,attempts:1,epoch:generation}]);
  assert.deepEqual(f.runtime.activeTaskProvenance(agy.peerId)?.messageIds,[first.id,mid.id]);
  const closedPrompt=t.mock.method(f.adapter,'promptInProgress',()=>false);
  assert.equal(f.runtime.activeTaskProvenance(agy.peerId),undefined,'原生请求结束后，即使仍在收尾，也不能证明当前任务来源');
  closedPrompt.mock.restore();


  const savedEp=f.store.endpoint(agy.peerId);
  f.store.saveEndpoint({peerId:agy.peerId,mode:'agy-acp',address:'agy:other-gen',epoch:'other-gen',runtimeId:'other-gen',pid:null,procStart:null,seenAt:Date.now(),active:true,roomCapability:1});
  assert.equal(f.runtime.activeDelivery(agy.peerId),undefined,'端点换代后不得泄漏旧活动归属');
  if(savedEp)f.store.saveEndpoint(savedEp);
  else f.store.deactivate(agy.peerId);
  assert.ok(f.runtime.activeDelivery(agy.peerId),'恢复原代次后仍可读');


  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='contextObserved'&&f.runtime.handoffReady());
  assert.equal(f.runtime.activeDelivery(agy.peerId),undefined,'终态后必须清零归属');
});

test('容器监督进程托管 AGY（contained=true）时，钩子深度按 ownedIdx-1 核验并校验宿主进程映像',async t=>{
  const tmp=temporaryDirectory();
  await ensureHome(tmp.directory);
  const stubEntry=createHookEntryStub(tmp.directory);
  const f=roomFixture(t,['passive-progress'],{
    hookConfig:()=>({entry:stubEntry,home:tmp.directory}),
    renderMidturn:(open,originals,batchId)=>({
      text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,messages:originals.map(o=>o.message.body)}),
      count:originals.length,selected:originals,shortIds:originals.map(o=>o.message.id.slice(0,8)),
    }),
  });
  t.after(()=>tmp.cleanup());
  const p=f.pair('contained-hook'),agy=f.promote(p);
  const first=f.send(p.x,p.pair.id,'initial-work');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1&&!!f.wires[0]);
  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const hookToken=readLaunchHookToken(f.launchInputs[0]!.addDirs![0]!);
  const mid=f.send(p.c,p.pair.id,'contained-midturn');
  const origOwned=f.adapter.ownedProcess.bind(f.adapter);

  const containedPid=((await f.wires[0]!.request('_fixture/spawn_hook',{mode:'tool_deep'}).response) as {pid:number}).pid;

  await assert.rejects(f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:1,hook_pid:containedPid,started_at:Date.now()}),{code:'agy_mcp_unverified'});

  f.adapter.ownedProcess=route=>{
    const base=origOwned(route);
    return base?{...base,contained:true,executable:path.join(tmp.directory,'not-agy.exe')}:undefined;
  };
  await assert.rejects(f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:1,hook_pid:containedPid,started_at:Date.now()}),{code:'agy_mcp_unverified'});
  assert.ok(f.store.events(0).some(ev=>ev.type==='agy.hook.provenance_rejected'&&(ev.data as {reason?:string}).reason==='host_image'));

  f.adapter.ownedProcess=route=>{
    const base=origOwned(route);
    return base?{...base,contained:true,executable:process.execPath}:undefined;
  };
  const res=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,
    invocation_num:1,initial_num_steps:1,hook_pid:containedPid,started_at:Date.now()});
  assert.match(res.inject_text??'',/contained-midturn/);
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.state,'sending');
  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='contextObserved'&&f.runtime.handoffReady());
});

test('AGY 渲染期间唯一主动原件已被读走，旁观副本不得借此启动或进入故障退避',async t=>{
  const entered=pendingValue<true>(),release=pendingValue<true>();
  const f=roomFixture(t,['normal'],{render:async(_open,batch)=>{
    entered.resolve(true);await release.promise;
    return{content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length};
  }}),p=f.pair('render-lost'),agy=f.promote(p);
  const work=f.send(p.x,p.pair.id,'任务');
  const passive=f.store.rooms.accept({roomId:p.pair.id,expectedRevision:f.store.rooms.room(p.pair.id)!.revision,
    senderId:p.x.id,callId:'旁观',body:'旁观',addressees:[{peerId:p.c.id,replyRequired:false}]}).message;
  f.runtime.poll();await entered.promise;
  f.store.rooms.transition(f.store.rooms.deliveryFor(work.id,agy.peerId)!,'contextObserved');
  release.resolve(true);await until(()=>f.runtime.handoffReady());
  assert.equal(f.count('session/prompt'),0);assert.equal(f.runtime.status(p.pair.id)?.code,undefined);
  assert.equal(f.store.rooms.deliveryFor(passive.id,agy.peerId)?.attempts,0);
  const next=f.send(p.x,p.pair.id,'新任务');f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(next.id,agy.peerId)?.state==='contextObserved');
  assert.equal(f.store.rooms.deliveryFor(passive.id,agy.peerId)?.state,'contextObserved');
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

test('AGY 在提交前撤销图片授权，下一次渲染以引用交付且不产生退避',async t=>{
  let guarded=false;
  const f=roomFixture(t,['normal'],{render:async(_open,batch)=>({
    content:batch.map(item=>({type:'text' as const,text:item.message.body})),count:batch.length,
    ...(!guarded?{imageScope:'first-model',imageCurrent:()=>{guarded=true;return false;}}:{}),
  })}),pair=f.pair('image-revoked'),agy=f.promote(pair),work=f.send(pair.x,pair.pair.id,'work');
  f.runtime.poll();
  await until(()=>guarded&&f.runtime.handoffReady());
  assert.equal(f.count('session/prompt'),0);
  assert.equal(f.runtime.status(pair.pair.id)?.nextAt,undefined);
  assert.equal(f.store.rooms.deliveryFor(work.id,agy.peerId)?.attempts,0);
  f.runtime.poll();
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
  assert.deepEqual(f.runtime.activeTaskProvenance(agyA.peerId),{messageIds:[workA.id],user:{kind:'unique',origin:waiting.origin}});
  assert.equal(f.runtime.activeTaskProvenance(a.x.id),undefined);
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

test('可核验的原会话无需新来信也自动恢复一次，跨代次没有新终态就不再次关闭',async t=>{
  const notices:unknown[]=[];
  const f=roomFixture(t,['invalid-stop','invalid-stop'],{recoveryBlocked:(sender,_route,code)=>notices.push({sender,code})});
  const p=f.pair('recover'),agy=f.promote(p);
  const due=()=>f.store.setSetting('agyRoomStatus:'+agy.peerId,{...f.runtime.status(p.pair.id),nextAt:0});
  const uncertain=f.send(p.x,p.pair.id,'uncertain');f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(uncertain.id,agy.peerId)?.state==='unknown');
  const sessionId=f.store.peer(agy.peerId).sessionId;
  assert.equal(f.runtime.status(p.pair.id)?.recoveryPossible,true);
  due();f.runtime.poll();
  await until(()=>f.count('session/resume')===1&&f.runtime.handoffReady());
  assert.equal(f.count('session/prompt'),1,'维护恢复不主动发起新轮次');
  const progress=f.send(p.x,p.pair.id,'progress','progress');f.runtime.poll();
  assert.equal(f.count('session/close'),1);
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

test('Gemini 仅在原文核验后允许一次额外恢复，换代后没有新终态仍不能再次申请',async t=>{
  const f=roomFixture(t,['invalid-stop','invalid-stop','invalid-stop']),p=f.pair('extra'),agy=f.promote(p);
  const roomId=p.pair.id,id=agy.peerId;
  const status=()=>f.runtime.status(roomId)!;
  const due=()=>f.store.setSetting('agyRoomStatus:'+id,{...status(),nextAt:0});
  const verify=(message:RoomMessage)=>f.store.rooms.transition(f.store.rooms.deliveryFor(message.id,id)!,'contextObserved');
  const first=f.send(p.x,roomId,'first');f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(first.id,id)?.state==='unknown'&&status().recoveryPossible===true);
  verify(first);due();f.runtime.poll();
  await until(()=>f.runtime.handoffReady()&&f.count('session/resume')===1);
  const second=f.send(p.x,roomId,'second');f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(second.id,id)?.state==='unknown');
  const waiting=f.send(p.x,roomId,'waiting');due();f.runtime.poll();
  assert.equal(status().retryIncidentId,undefined);
  verify(second);
  const incident=status().retryIncidentId!;
  assert.ok(incident);
  const retry=(key:string)=>f.runtime.retryHeld(roomId,key,p.x.id,'继续同一会话');
  assert.throws(()=>retry('old'),{code:'incident_changed'});
  retry(incident);assert.throws(()=>retry(incident),{code:'incident_changed'});
  await until(()=>f.store.rooms.deliveryFor(waiting.id,id)?.state==='unknown');
  verify(waiting);f.send(p.x,roomId,'more');due();f.runtime.poll();
  assert.equal(status().code,'agy_recovery_already_used');
  assert.equal(status().retryIncidentId,undefined);
  assert.equal(f.count('session/close'),2);assert.equal(f.count('session/resume'),2);
  assert.equal(f.count('session/new'),1);assert.equal(f.count('session/prompt'),3);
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

test('模型设置没有原生回执时保留独立空闲证据，新消息和晚到权限请求沿原会话处理',async t=>{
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
  assert.equal(f.adapter.roomProfile(f.store.peer(agy.peerId),endpoint!)?.model,undefined);
  const next=f.send(p.c,p.pair.id,'waiting');f.runtime.poll();f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(next.id,agy.peerId)?.state==='contextObserved'&&f.runtime.status(p.pair.id)?.state==='ready');
  assert.deepEqual(notices,[]);
  assert.equal(f.count('session/close'),0);
  await wire.notify('_fixture/late_permission',{});
  await until(()=>f.messages().some(frame=>frame.id==='permission'&&frame.result));
  f.runtime.poll();
  assert.equal(f.runtime.status(p.pair.id)?.state,'ready');assert.deepEqual(notices,[]);
  assert.equal(f.store.rooms.deliveryFor(first.id,agy.peerId)?.attempts,1);assert.equal(f.count('session/prompt'),2);
  assert.equal(f.count('session/new'),1);assert.equal(f.count('session/close'),0);
});

for(const provider of [false,true])test(provider?'配额拒绝后同一连接按退避处理新来信，不重投未知原文':'明确协议拒绝后按退避安全重试原文，不消耗会话重置机会',async t=>{
  const f=roomFixture(t,[provider?'quota-first':'invalid-first']),p=f.pair('provider-retry'),agy=f.promote(p),first=f.send(p.x,p.pair.id,'first');
  const began=Date.now();f.runtime.poll();
  await until(()=>!!f.runtime.status(p.pair.id)?.nextAt);
  const status=f.runtime.status(p.pair.id)!;
  assert.equal(status.state,provider?'held':'ready');
  assert.equal(status.code,provider?'agy_quota':'agy_rpc_-32602');
  assert.ok(status.nextAt!>=began+(provider?120000:5000));
  assert.match(status.status_text!.en,/auto-retry/);
  assert.equal(f.store.rooms.deliveryFor(first.id,agy.peerId)?.state,provider?'unknown':'accepted');
  assert.equal(!!f.store.setting('roomBatch:'+first.id),provider,'明确未处理时撤销本次令牌，未知时保留历史补证');
  assert.equal(f.held.length,provider?1:0);
  const work=provider?f.send(p.c,p.pair.id,'new work'):first;
  f.runtime.poll();
  assert.equal(f.count('session/prompt'),1);
  const {providerPause,...runtimeStatus}=status;
  if(providerPause)new ProviderPauses(f.store).setMember(agy.peerId,{...providerPause,resumeAt:0});
  else f.store.setSetting('agyRoomStatus:'+agy.peerId,{...runtimeStatus,nextAt:0});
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

test('Gemini 插件变化只在空闲时恢复原会话，工具计数按代次隔离',async t=>{
  let revision='旧',firstToken='';
  const f=roomFixture(t,['normal','normal'],{
    pluginRevision:()=>revision,
    mcpServers:(_scope,secret)=>{
      firstToken||=secret;
      f.runtime.mcpListed(secret);
      return[];
    },
  }),p=f.pair('refresh'),agy=f.promote(p),work=f.send(p.x,p.pair.id,'refresh');
  const counters=()=>f.runtime.status(p.pair.id)?.toolActivity;
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(work.id,agy.peerId)?.state==='contextObserved'&&f.runtime.handoffReady());
  const first=counters()!,session=f.store.peer(agy.peerId).sessionId;
  assert.equal(first.listed,1);
  revision='新';
  await until(()=>{f.runtime.poll();return f.count('session/resume')===1&&f.runtime.handoffReady();});
  f.runtime.mcpListed(firstToken);
  assert.notEqual(counters()?.generation,first.generation);
  assert.equal(counters()?.listed,1);
  assert.equal(f.store.peer(agy.peerId).sessionId,session);
  assert.equal(f.count('session/new'),1);
  assert.equal(f.count('session/prompt'),1);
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
  assert.deepEqual(f.runtime.status(p.pair.id)?.toolActivity,{generation:verified.route.generation,listed:0,verified:1,rejected:2,acpUpdates:0});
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
        wakeWork:work=>work,wake:()=>{},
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
      expectedRevision:store.rooms.room(room.id)!.revision,body:'保留原文 '+callId,addressees:[{peerId:gemini.id,replyRequired:false}]}).message;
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

test('PreInvocation 客户端在认领前已断连时不认领原文也不推进序号，且 2.2s 慢校验在 3.5s 预算内可完整返回',async t=>{
  const tmp=temporaryDirectory();
  await ensureHome(tmp.directory);
  const f=roomFixture(t,['passive-progress'],{
    hookConfig:()=>({entry:createHookEntryStub(tmp.directory),home:tmp.directory}),
    renderMidturn:(open,originals,batchId)=>{
      const shortIds=originals.map(o=>o.message.id.slice(0,8));
      return{
        text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,midturn:true,
          messages:originals.map((o,i)=>({message_id:shortIds[i],message:o.message.body}))}),
        count:originals.length,selected:originals,shortIds,
      };
    },
  });
  t.after(()=>tmp.cleanup());
  const openOrig=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>openOrig({...input,env:isolatedAgyEnv(tmp.directory)}));
  const p=f.pair('disconnect-guard'),agy=f.promote(p);
  const first=f.send(p.x,p.pair.id,'first-turn');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1&&f.runtime.status(p.pair.id)?.state==='busy');
  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const hookToken=readLaunchHookToken(f.launchInputs[0]!.addDirs![0]!)!;
  const childPid=((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  const transcriptRoot=path.join(tmp.directory,'.gemini','antigravity-cli');
  const transcriptPath=path.join(transcriptRoot,'brain',sessionId,'.system_generated','logs','transcript.jsonl');
  mkdirSync(path.dirname(transcriptPath),{recursive:true});
  writeFileSync(transcriptPath,'');
  const fullPath=path.join(path.dirname(transcriptPath),'transcript_full.jsonl');
  writeFileSync(fullPath,'');

  const mid=f.send(p.x,p.pair.id,'midturn-after-disconnect');

  const atEntry=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,invocation_num:1,
    initial_num_steps:1,transcript_path:transcriptPath,hook_pid:childPid,started_at:Date.now()},()=>false);
  assert.deepEqual(atEntry,{});
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.state,'accepted');
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.attempts,0);


  let checks=0;
  const midFlight=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,invocation_num:1,
    initial_num_steps:1,transcript_path:transcriptPath,hook_pid:childPid,started_at:Date.now()},()=>++checks===1);
  assert.deepEqual(midFlight,{});
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.state,'accepted');
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.attempts,0);



  const server=await listenBroker(tmp.directory,async(method,params,socket)=>{
    if(method==='agy.hook.event')return f.runtime.hookEvent(params as Parameters<AgyRoomRuntime['hookEvent']>[0],()=>!socket.destroyed&&socket.writable);
    throw new Error('unexpected '+method);
  });
  t.after(()=>server.close());
  const origVerify=(f.runtime as unknown as {verifyOwnedChild:(...a:unknown[])=>Promise<unknown>}).verifyOwnedChild.bind(f.runtime);
  let delayOnce=true;
  t.mock.method(f.runtime as unknown as {verifyOwnedChild:(...a:unknown[])=>Promise<unknown>},'verifyOwnedChild',async(...args:unknown[])=>{
    const t0=performance.now();
    const res=await origVerify(...args);
    if(delayOnce){
      delayOnce=false;
      const pad=2200-(performance.now()-t0);
      if(pad>0)await delay(pad);
    }
    return res;
  });

  const freshHookPid=((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  const claimed=await runAgyHook(JSON.stringify({
    hookEventName:'PreInvocation',conversationId:sessionId,invocationNum:1,initialNumSteps:1,transcriptPath,
  }),{
    env:{[AGY_HOOK_TOKEN_ENV]:hookToken,NXBRIDGE_HOME:tmp.directory},
    pid:freshHookPid,
    startedAt:Date.now(),
  });
  assert.match(claimed,/midturn-after-disconnect/,'客户端等待预算必须覆盖 3.2s 服务端认领上限，不能在 2s 提前断连');
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.state,'sending');
  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(first.id,agy.peerId)?.state==='contextObserved'&&f.runtime.handoffReady());
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.state,'unknown');
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.error,'agy_midturn_unconfirmed');
});

test('AGY 初始提示落盘证明与执行故障独立结算，取消不发假告警；缺证据仍保留 unknown',async t=>{
  const tmp=temporaryDirectory();
  await ensureHome(tmp.directory);
  const noticeOutcomes:{id:string;state:string}[]=[];
  let writePromptToTranscript=true;
  let lastRenderedPacket='';
  let lastTranscriptRoot:string|undefined;
  const f=roomFixture(t,['bare-server-error','cancelled','bare-server-error'],{
    prepareWorkNotice:()=>({id:'notice-turn-1',message:'work-notice',wake:false,state:'sending'}),
    workNoticeOutcome:(_peer,id,state)=>noticeOutcomes.push({id,state}),
    render:async(open,originals,_recovery,batchId)=>{
      const packet=JSON.stringify({
        room_id:open.route.roomId,
        ...(batchId?{prompt_batch:batchId}:{}),
        messages:originals.map(o=>({
          message_id:o.message.id.slice(0,8),
          from:f.store.peer(o.message.senderId).name,
          message:o.message.body,
        })),
      });
      lastRenderedPacket=packet;
      lastTranscriptRoot=open.transcriptRoot?.realRoot;
      return{content:[{type:'text',text:packet}],count:originals.length,selected:originals};
    },
  });
  const openOrig=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>openOrig({...input,env:isolatedAgyEnv(tmp.directory)}));
  const sendOrig=f.adapter.sendOwned.bind(f.adapter);
  t.mock.method(f.adapter,'sendOwned',(route:AgyRoute,input:AgyPromptInput)=>sendOrig(route,{
    ...input,
    beforeSubmit:async()=>{
      const ok=await input.beforeSubmit();
      if(ok&&writePromptToTranscript&&lastTranscriptRoot){

        const logsDir=path.join(lastTranscriptRoot,'brain',route.sessionId,'.system_generated','logs');
        mkdirSync(logsDir,{recursive:true});
        appendFileSync(path.join(logsDir,'transcript_full.jsonl'),JSON.stringify({
          step_index:10,
          source:'USER_EXPLICIT',
          type:'USER_INPUT',
          status:'DONE',
          content:`<USER_REQUEST>\nnxbridge rules rev mr:test${lastRenderedPacket}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
        })+'\n');
      }
      return ok;
    },
  }));
  t.after(()=>tmp.cleanup());

  const p=f.pair('http2-timeout-converge'),agy=f.promote(p);
  const six=Array.from({length:6},(_,i)=>f.send(p.x,p.pair.id,`incident-msg-${i+1}`));
  f.runtime.poll();
  await until(()=>six.every(m=>f.store.rooms.deliveryFor(m.id,agy.peerId)?.state==='contextObserved')&&f.runtime.status(p.pair.id)?.state==='held');
  assert.equal(f.held.length,6,'已确认进入上下文的原文仍须单独报告执行故障');
  assert.ok(f.held.every(item=>item.delivery.state==='contextObserved'&&item.code==='agy_rpc_-32000'));
  assert.ok(noticeOutcomes.some(item=>item.id==='notice-turn-1'&&item.state==='submitted'),'随该批提交的通知同步结算为 submitted');
  assert.equal(f.runtime.status(p.pair.id)?.state,'held','传输报错仍须如实记录 held，不掩盖连接异常');
  for(const m of six){
    assert.match(f.store.rooms.deliveryFor(m.id,agy.peerId)?.evidence??'',/AGY prompt transcript verified/);
  }


  const pCancel=f.pair('cancelled-converge'),agyCancel=f.promote(pCancel);
  const cancelledMsg=f.send(pCancel.x,pCancel.pair.id,'cancelled-but-persisted');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(cancelledMsg.id,agyCancel.peerId)?.state==='contextObserved'&&f.runtime.status(pCancel.pair.id)?.state==='ready');
  assert.equal(f.held.length,6,'已落盘的取消轮次初始提示不得新增假告警');


  writePromptToTranscript=false;
  const p2=f.pair('http2-timeout-absent'),agy2=f.promote(p2);
  const absent=f.send(p2.x,p2.pair.id,'truly-absent-msg');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(absent.id,agy2.peerId)?.state==='unknown'&&f.runtime.status(p2.pair.id)?.state==='held');
  assert.equal(f.held.some(h=>h.message.id===absent.id),true,'真正缺席的副本仍须保持 unknown 并通知发件人');
});

test('AGY 原生取件在 ACP 轮次内沿用来源隔离，记录确认前不得为提问新增授权',async t=>{
  let packet='';
  const completed:Parameters<NonNullable<AgyRoomPorts['completed']>>[]=[];
  const f=roomFixture(t,['passive-progress'],{
    render:async(open,originals,_recovery,batchId)=>{
      packet=JSON.stringify({prompt_batch:batchId,room_id:open.route.roomId,
        messages:originals.map(({message})=>({message_id:message.id.slice(0,8),message:message.body}))});
      return{content:[{type:'text',text:packet}],count:originals.length};
    },
    completed:(...args)=>{completed.push(args);},
    registered:({route},peer)=>f.store.saveEndpoint({peerId:peer.id,epoch:route.generation,runtimeId:route.generation,mode:'agy-acp',
      active:true,seenAt:Date.now(),address:'agy:'+route.generation,pid:null,procStart:null}),
    authorizeOrigin:(message,actor)=>({peerId:message.senderId,sessionId:actor.sessionId,endpointEpoch:actor.sessionId}),
  });
  const open=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>open({...input,env:isolatedAgyEnv(f.input.cwd)}));
  const runtime=new RoomRuntime(f.store,{deliver:async()=>{throw Error('不应调用 Claude');}},{
    allowed:()=>true,recover:async()=>{},body:message=>message.body,codexDirectCapable:()=>false,
    codexTransport:()=>{throw Error('不应调用 Codex');},wakeCodex:async()=>false,wake:()=>{},
    agyTranscript:(peer,membershipId)=>f.runtime.transcriptSource(peer,membershipId),
    agyAcpPickup:(...args)=>f.runtime.pickup(...args),
  });
  const p=f.pair('pickup'),agy=f.promote(p),initial=f.send(p.c,p.pair.id,'first');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1);
  const peer=f.store.peer(agy.peerId),sessionId=peer.sessionId!;
  const extra=f.send(p.x,p.pair.id,'second');
  f.runtime.noteRoomActivity(peer.id);
  assert.equal(f.runtime.activeTaskProvenance(peer.id)?.user.kind,'unique');
  const actor={host:'agy' as const,memberId:peer.id,sessionId,callId:'trajectory:4'};
  const result=runtime.received(actor,peer);
  assert.ok('room_receipt'in result&&result.room_receipt);
  assert.deepEqual(runtime.received(actor,peer),result);
  const readHistory=(...originals:RoomMessage[])=>f.store.transaction(()=>{
    const rows=originals.map(({id})=>({id,deliveries:f.store.rooms.deliveries(id)}));
    for(const {id} of rows)f.store.rooms.transition({messageId:id,membershipId:agy.id},'contextObserved');
    f.runtime.noteHistoryRead(peer,agy.id,rows);
  });

  readHistory(initial);
  assert.deepEqual(f.runtime.activeTaskProvenance(peer.id)?.messageIds,[initial.id]);
  assert.equal(f.runtime.activeTaskProvenance(peer.id)?.user.kind,'ambiguous');
  const logs=path.join(f.input.cwd,'.gemini','antigravity-cli','brain',sessionId,'.system_generated','logs');
  mkdirSync(logs,{recursive:true});

  const appendTurn=(offset:number,pickup?:unknown)=>appendFileSync(path.join(logs,'transcript.jsonl'),[
    {type:'USER_INPUT',source:'USER_EXPLICIT',content:packet},
    {type:'PLANNER_RESPONSE',tool_calls:[{name:'call_mcp_tool'},{name:'call_mcp_tool'},{name:'run_command'}]},
    {type:'GENERIC'},
    {type:'GENERIC',content:JSON.stringify(pickup)},
    {type:'GENERIC'},
    {type:'PLANNER_RESPONSE',tool_calls:[{name:'read_file'}]},
    {type:'GENERIC'},
    {type:'PLANNER_RESPONSE',tool_calls:[{name:'call_mcp_tool'}]},
    {type:'GENERIC',content:'{"name":"run_command"}'},
    {type:'PLANNER_RESPONSE',content:'最后说明'},
  ].map((row,i)=>JSON.stringify({step_index:offset+i+1,source:'MODEL',status:'DONE',...row})).join('\n')+'\n');
  appendTurn(0,result);
  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.runtime.handoffReady());
  assert.equal(completed[0]?.[1],JSON.parse(packet).prompt_batch);
  assert.deepEqual(completed[0]?.[2],{roomMessageIds:[initial.id,extra.id],promptStep:1,lastWorkStep:6,mcpSteps:[3,4,9]});
  assert.equal(f.store.rooms.deliveryFor(extra.id,peer.id)?.state,'contextObserved');
  assert.equal(f.store.rooms.deliveryFor(extra.id,peer.id)?.attempts,1);
  assert.equal(f.count('session/prompt'),1);

  for(const [index,commit] of [true,false].entries()){
    const task=f.send(p.c,p.pair.id,'history-'+index);
    f.runtime.poll();await until(()=>f.count('session/prompt')===index+2);
    f.runtime.noteRoomActivity(peer.id);
    const before=f.runtime.activeTaskProvenance(peer.id);
    assert.deepEqual(before?.messageIds,[task.id]);
    if(commit)readHistory(task,f.send(p.x,p.pair.id,'other'));
    else{
      assert.throws(()=>f.store.transaction(()=>{readHistory(extra);throw Error('撤销实读');}),/撤销实读/);
      readHistory(task);
    }
    assert.deepEqual(f.runtime.activeTaskProvenance(peer.id),before);
    appendTurn(10*(index+1));
    await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
    await until(()=>f.runtime.handoffReady());
    assert.equal(completed[index+1]?.[1],JSON.parse(packet).prompt_batch);
    assert.deepEqual(completed[index+1]?.[2]?.roomMessageIds,commit?undefined:[task.id]);
  }

  f.send(p.c,p.pair.id,'next');f.runtime.poll();await until(()=>f.count('session/prompt')===4);
  const missing=f.send(p.x,p.pair.id,'unconfirmed');
  f.runtime.noteRoomActivity(peer.id);
  const last=runtime.received({...actor,callId:'trajectory:34'},peer);
  assert.ok('room_receipt'in last&&last.room_receipt);
  appendTurn(30);
  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.runtime.handoffReady());
  assert.equal(f.store.rooms.deliveryFor(missing.id,peer.id)?.state,'unknown');
  assert.equal(completed[3]?.[1],JSON.parse(packet).prompt_batch);
  assert.equal(completed[3]?.[2],undefined);
  await runtime.stop();
});

test('共享 RoomRuntime 对账可跨轮次、离线与重启收敛迟到落盘的 prompt_batch 与 midturn_batch，同时保护在途初始提示且不污染 activeTaskProvenance',async t=>{
  const tmp=temporaryDirectory();
  await ensureHome(tmp.directory);
  const observedNotices:{roomId:string;messageId:string;attempts:number}[]=[];
  let latestPromptPacket:string|undefined;
  const f=roomFixture(t,['passive-progress'],{
    hookConfig:()=>({entry:createHookEntryStub(tmp.directory),home:tmp.directory}),
    render:async(open,originals,_recovery,batchId)=>{
      latestPromptPacket=JSON.stringify({
        room_id:open.route.roomId,
        ...(batchId?{prompt_batch:batchId}:{}),
        messages:originals.map(o=>({
          message_id:o.message.id.slice(0,8),
          from:f.store.peer(o.message.senderId).name,
          message:o.message.body,
        })),
      });
      return{content:[{type:'text',text:latestPromptPacket}],count:originals.length,selected:originals};
    },
    renderMidturn:(open,originals,batchId)=>{
      const shortIds=originals.map(o=>o.message.id.slice(0,8));
      return{
        text:JSON.stringify({midturn_batch:batchId,room_id:open.route.roomId,midturn:true,
          messages:originals.map((o,i)=>({message_id:shortIds[i],message:o.message.body}))}),
        count:originals.length,selected:originals,shortIds,
      };
    },
  });
  const openOrig=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>openOrig({...input,env:isolatedAgyEnv(tmp.directory)}));
  t.after(()=>tmp.cleanup());

  const roomRuntime=new RoomRuntime(f.store,{deliver:async()=>{throw new Error('unused');}},{
    allowed:()=>true,
    recover:async()=>{},
    body:m=>m.body,
    codexDirectCapable:()=>false,
    codexTransport:()=>{throw new Error('unused');},
    wakeCodex:async()=>false,
    wake:()=>{},
    agyTranscript:(peer,membershipId)=>f.runtime.transcriptSource(peer,membershipId),
    agyDeliveryObserved:(roomId,message,delivery)=>observedNotices.push({roomId,messageId:message.id,attempts:delivery.attempts}),
  });
  t.after(()=>roomRuntime.stop());

  const p=f.pair('shared-reconcile'),agy=f.promote(p);
  const initial=f.send(p.c,p.pair.id,'initial-in-flight');
  f.runtime.poll();
  await until(()=>f.count('session/prompt')===1&&f.store.rooms.deliveryFor(initial.id,agy.peerId)?.state==='sending');
  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const transcriptRoot=path.join(tmp.directory,'.gemini','antigravity-cli');
  const logsDir=path.join(transcriptRoot,'brain',sessionId,'.system_generated','logs');
  mkdirSync(logsDir,{recursive:true});
  const fullPath=path.join(logsDir,'transcript_full.jsonl');


  writeFileSync(fullPath,JSON.stringify({
    step_index:1,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',
    content:`<USER_REQUEST>\n${latestPromptPacket}\n</USER_REQUEST>`,
  })+'\n');
  assert.equal(await roomRuntime.reconcile(f.store.peer(agy.peerId)),true);
  assert.equal(f.store.rooms.deliveryFor(initial.id,agy.peerId)?.state,'sending','在途初始提示必须保持 sending 以维护状态投影与拒答语义');



  const hookToken=readLaunchHookToken(f.launchInputs[0]!.addDirs![0]!)!;
  const childPid=((await f.wires[0]!.request('_fixture/spawn_hook',{}).response) as {pid:number}).pid;
  const mid=f.send(p.x,p.pair.id,'delayed-midturn-copy');
  const midClaim=await f.runtime.hookEvent({token:hookToken,event:'PreInvocation',conversation_id:sessionId,invocation_num:1,
    initial_num_steps:2,transcript_path:path.join(logsDir,'transcript.jsonl'),hook_pid:childPid,started_at:Date.now()});
  assert.ok(midClaim.inject_text);

  await f.wires[0]!.request('_fixture/progress',{phase:'complete'}).response;
  await until(()=>f.store.rooms.deliveryFor(initial.id,agy.peerId)?.state==='contextObserved'&&
    f.store.rooms.deliveryFor(mid.id,agy.peerId)?.state==='unknown'&&f.runtime.handoffReady());
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.error,'agy_midturn_unconfirmed');


  const crossPrompt=f.send(p.x,p.pair.id,'cross-kind-prompt');
  const crossMid=f.send(p.x,p.pair.id,'cross-kind-midturn');
  const crossPromptId=randomUUID(),crossMidId=randomUUID();
  const agyPeer=f.store.peer(agy.peerId);
  claimRoomBatch(f.store,{membershipId:agy.id,sessionId,epoch:'old-gen',transport:'agy',agyKind:'prompt'},
    [f.store.rooms.deliveryFor(crossPrompt.id,agy.peerId)!],{id:crossPromptId,anchor:crossPrompt.id});
  f.store.rooms.transition(f.store.rooms.deliveryFor(crossPrompt.id,agy.peerId)!,'unknown',{error:'agy_unconfirmed'});
  claimRoomBatch(f.store,{membershipId:agy.id,sessionId,epoch:'old-gen',transport:'agy',agyKind:'midturn'},
    [f.store.rooms.deliveryFor(crossMid.id,agy.peerId)!],{id:crossMidId,anchor:crossMid.id});
  f.store.rooms.transition(f.store.rooms.deliveryFor(crossMid.id,agy.peerId)!,'unknown',{error:'agy_midturn_unconfirmed'});
  appendFileSync(fullPath,JSON.stringify({
    step_index:2,source:'SYSTEM_SDK',type:'SYSTEM_MESSAGE',status:'DONE',
    content:JSON.stringify({midturn_batch:crossPromptId,messages:[{message_id:crossPrompt.id.slice(0,8)}]}),
  })+'\n');
  appendFileSync(fullPath,JSON.stringify({
    step_index:3,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',
    content:`<USER_REQUEST>\n${JSON.stringify({room_id:p.pair.id,prompt_batch:crossMidId,messages:[{message_id:crossMid.id.slice(0,8)}]})}\n</USER_REQUEST>`,
  })+'\n');


  await f.runtime.stop();
  const restartedAdapter=new AgyAdapter(f.adapter.home);
  const restartedAgy=new AgyRoomRuntime(f.store,{...DEFAULT_CONFIG,agyBinary:process.execPath},restartedAdapter,{
    wakeWork:w=>w,wake:()=>{},render:async(_open,originals)=>({content:originals.map(o=>({type:'text',text:o.message.body})),count:originals.length}),
  });
  t.after(()=>restartedAgy.stop());
  const recovered:{turnId?:string;receiptIds?:readonly string[]}[]=[];
  const restartedRoomRuntime=new RoomRuntime(f.store,{deliver:async()=>{throw new Error('unused');}},{
    allowed:()=>true,recover:async()=>{},body:m=>m.body,codexDirectCapable:()=>false,
    codexTransport:()=>{throw new Error('unused');},wakeCodex:async()=>false,wake:()=>{},
    agyTranscript:(peer,membershipId)=>restartedAgy.transcriptSource(peer,membershipId),
    contextObserved:(_peer,turnId,_taskIds,receiptIds)=>recovered.push({turnId,receiptIds}),
    agyDeliveryObserved:(roomId,message,delivery)=>observedNotices.push({roomId,messageId:message.id,attempts:delivery.attempts}),
  });
  t.after(()=>restartedRoomRuntime.stop());


  appendFileSync(fullPath,JSON.stringify({
    step_index:4,source:'SYSTEM_SDK',type:'SYSTEM_MESSAGE',status:'DONE',content:midClaim.inject_text,
  })+'\n');
  assert.equal(await restartedRoomRuntime.reconcile(agyPeer),true);
  assert.equal(f.store.rooms.deliveryFor(mid.id,agy.peerId)?.state,'contextObserved','重启离线后仍能按持久 transcriptRoot 与 BatchReceipt 收敛迟到轮中副本');
  assert.deepEqual(recovered,[{turnId:JSON.parse(latestPromptPacket!).prompt_batch,receiptIds:[mid.id]}],'补证沿用原生提示的完成轮次');
  assert.ok(observedNotices.some(n=>n.messageId===mid.id),'收敛后触发 agyDeliveryObserved 以便取消待发未确认告警');
  assert.equal(restartedAgy.activeTaskProvenance(agy.peerId),undefined,'历史对账只结算副本，不得伪造或刷新 activeTaskProvenance');
  assert.equal(f.store.rooms.deliveryFor(crossPrompt.id,agy.peerId)?.state,'unknown','SYSTEM_MESSAGE 不得证明 prompt 批次');
  assert.equal(f.store.rooms.deliveryFor(crossMid.id,agy.peerId)?.state,'unknown','USER_INPUT 不得证明 midturn 批次');
});

test('AGY 升级前旧 unknown 初始提示仅在无 roomBatch、早于首次启动截断且 USER_EXPLICIT 外层正文完全匹配时收敛，新格式与缺席副本绝不降级',async t=>{
  const tmp=temporaryDirectory();
  await ensureHome(tmp.directory);
  const f=roomFixture(t,['normal']);
  const openOrig=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>openOrig({...input,env:isolatedAgyEnv(tmp.directory)}));
  t.after(()=>tmp.cleanup());

  const p=f.pair('legacy-bounds'),agy=f.promote(p);
  const boot=f.send(p.x,p.pair.id,'boot-session');
  f.runtime.poll();
  await until(()=>f.store.rooms.deliveryFor(boot.id,agy.peerId)?.state==='contextObserved'&&f.runtime.handoffReady());
  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const transcriptRoot=path.join(tmp.directory,'.gemini','antigravity-cli');
  const logsDir=path.join(transcriptRoot,'brain',sessionId,'.system_generated','logs');
  mkdirSync(logsDir,{recursive:true});
  const fullPath=path.join(logsDir,'transcript_full.jsonl');

  const mkUnknown=(body:string,createdAt:number,options:{error?:string;withBatch?:boolean;leaveAccepted?:boolean}={})=>{
    const msg=f.store.rooms.accept({
      roomId:p.pair.id,senderId:p.x.id,callId:'legacy-'+randomUUID(),
      expectedRevision:f.store.rooms.room(p.pair.id)!.revision,body,addressees:[{peerId:agy.peerId,replyRequired:false}],
    },createdAt).message;
    const delivery=f.store.rooms.deliveryFor(msg.id,agy.peerId)!;
    if(options.leaveAccepted)return msg;
    assert.equal(f.store.rooms.claim(delivery,'legacy-gen',delivery.attempts),true);
    if(options.withBatch){
      saveRoomBatch(f.store,{membershipId:agy.id,sessionId,epoch:'legacy-gen',transport:'agy',agyKind:'prompt'},
        {id:randomUUID(),anchor:msg.id},[{id:msg.id,claim:{attempts:delivery.attempts+1,epoch:'legacy-gen'}}]);
    }
    f.store.rooms.transition({messageId:msg.id,membershipId:agy.id},'unknown',{
      expected:{attempts:delivery.attempts+1,epoch:'legacy-gen'},
      error:options.error??'agy_unconfirmed',
    });
    return msg;
  };

  const cutoff=Date.now()-1000;
  f.store.setSetting(AGY_PROMPT_BATCH_CUTOFF_KEY,cutoff);
  const senderName=f.store.peer(p.x.id).name;

  const okLegacy=mkUnknown('legacy-valid-before-cutoff',cutoff-500);
  const afterCutoff=mkUnknown('after-cutoff-denied',cutoff+500);
  const newFormatLostBatch=mkUnknown('new-format-lost-db-row',cutoff-400);
  const wrongBody=mkUnknown('expected-body-exact',cutoff-300);
  const wrongSource=mkUnknown('echoed-by-model',cutoff-200);
  const midturnErr=mkUnknown('midturn-err-never-legacy',cutoff-150,{error:'agy_midturn_unconfirmed'});
  const hasBatch=mkUnknown('has-batch-never-legacy',cutoff-100,{withBatch:true});
  const trulyAbsent=mkUnknown('never-in-transcript',cutoff-50);
  const stillAccepted=mkUnknown('still-accepted-cas',cutoff-40,{leaveAccepted:true});

  const userInputRow=(step:number,inner:string)=>JSON.stringify({
    step_index:step,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',
    content:`<USER_REQUEST>\n${inner}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
  });
  writeFileSync(fullPath,[

    userInputRow(1,'nxbridge rules rev mr:old'+JSON.stringify({
      room_id:p.pair.id,
      messages:[
        {message_id:okLegacy.id.slice(0,8),from:senderName,message:'legacy-valid-before-cutoff'},
        {message_id:afterCutoff.id.slice(0,8),from:senderName,message:'after-cutoff-denied'},
        {message_id:wrongBody.id.slice(0,8),from:senderName,message:'tampered-body'},
        {message_id:midturnErr.id.slice(0,8),from:senderName,message:'midturn-err-never-legacy'},
        {message_id:hasBatch.id.slice(0,8),from:senderName,message:'has-batch-never-legacy'},
        {message_id:stillAccepted.id.slice(0,8),from:senderName,message:'still-accepted-cas'},
      ],
    })),

    userInputRow(2,JSON.stringify({
      room_id:p.pair.id,prompt_batch:randomUUID(),
      messages:[{message_id:newFormatLostBatch.id.slice(0,8),from:senderName,message:'new-format-lost-db-row'}],
    })),

    JSON.stringify({
      step_index:3,source:'MODEL',type:'PLANNER_RESPONSE',status:'DONE',
      content:`<USER_REQUEST>\n${JSON.stringify({room_id:p.pair.id,messages:[{message_id:wrongSource.id.slice(0,8),from:senderName,message:'echoed-by-model'}]})}\n</USER_REQUEST>`,
    }),
  ].join('\n')+'\n');

  const observed:string[]=[];
  const roomRuntime=new RoomRuntime(f.store,{deliver:async()=>{throw new Error('unused');}},{
    allowed:()=>true,recover:async()=>{},body:m=>m.body,codexDirectCapable:()=>false,
    codexTransport:()=>{throw new Error('unused');},wakeCodex:async()=>false,wake:()=>{},
    agyTranscript:(peer,membershipId)=>f.runtime.transcriptSource(peer,membershipId),
    agyDeliveryObserved:(_roomId,message)=>observed.push(message.id),
  });
  t.after(()=>roomRuntime.stop());

  assert.equal(await roomRuntime.reconcile(f.store.peer(agy.peerId)),true);
  assert.equal(f.store.rooms.deliveryFor(okLegacy.id,agy.peerId)?.state,'contextObserved','满足全部旧路径边界的副本收敛');
  assert.deepEqual(observed,[okLegacy.id]);
  assert.equal(f.store.rooms.deliveryFor(afterCutoff.id,agy.peerId)?.state,'unknown','createdAt>=cutoff 绝不走旧路径');
  assert.equal(f.store.rooms.deliveryFor(newFormatLostBatch.id,agy.peerId)?.state,'unknown','带 prompt_batch 的新包绝不降级走旧路径');
  assert.equal(f.store.rooms.deliveryFor(wrongBody.id,agy.peerId)?.state,'unknown','正文不一致不得收敛');
  assert.equal(f.store.rooms.deliveryFor(wrongSource.id,agy.peerId)?.state,'unknown','非 USER_EXPLICIT 不得收敛');
  assert.equal(f.store.rooms.deliveryFor(midturnErr.id,agy.peerId)?.state,'unknown','agy_midturn_unconfirmed 不走旧初始提示路径');
  assert.equal(f.store.rooms.deliveryFor(hasBatch.id,agy.peerId)?.state,'unknown','已有 roomBatch 的副本不走旧路径');
  assert.equal(f.store.rooms.deliveryFor(trulyAbsent.id,agy.peerId)?.state,'unknown','真正缺席的副本保持 unknown');
  assert.equal(f.store.rooms.deliveryFor(stillAccepted.id,agy.peerId)?.state,'accepted','非 unknown 副本不被旧路径改写');


  assert.equal(await roomRuntime.reconcile(f.store.peer(agy.peerId)),true);
  assert.equal(f.store.rooms.deliveryFor(trulyAbsent.id,agy.peerId)?.state,'unknown');
});

test('review 3f396212 回归：部分 CAS 失败副本在同次 settle 转 unknown 不卡 sending，且稳态巡检在文件与待结算集合未变时跳过 roomBatch DB 扫描与 transcriptSource',async t=>{
  const tmp=temporaryDirectory();
  await ensureHome(tmp.directory);
  let lastPacket='',lastRoot:string|undefined;
  let tamperSecondClaim=false;
  const f=roomFixture(t,['bare-server-error'],{
    render:async(open,originals,_recovery,batchId)=>{
      lastPacket=JSON.stringify({
        room_id:open.route.roomId,
        ...(batchId?{prompt_batch:batchId}:{}),
        messages:originals.map(o=>({message_id:o.message.id.slice(0,8),from:f.store.peer(o.message.senderId).name,message:o.message.body})),
      });
      lastRoot=open.transcriptRoot?.realRoot;
      return{content:[{type:'text',text:lastPacket}],count:originals.length,selected:originals};
    },
  });
  const openOrig=f.adapter.openOwned.bind(f.adapter);
  t.mock.method(f.adapter,'openOwned',(input:AgyOpenInput)=>openOrig({...input,env:isolatedAgyEnv(tmp.directory)}));
  const sendOrig=f.adapter.sendOwned.bind(f.adapter);
  let secondId='';
  t.mock.method(f.adapter,'sendOwned',(route:AgyRoute,input:AgyPromptInput)=>sendOrig(route,{
    ...input,
    beforeSubmit:async()=>{
      const ok=await input.beforeSubmit();
      if(ok&&lastRoot){
        const logsDir=path.join(lastRoot,'brain',route.sessionId,'.system_generated','logs');
        mkdirSync(logsDir,{recursive:true});
        appendFileSync(path.join(logsDir,'transcript_full.jsonl'),JSON.stringify({
          step_index:1,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',
          content:`<USER_REQUEST>\n${lastPacket}\n</USER_REQUEST>`,
        })+'\n');
        if(tamperSecondClaim){

          const batches=f.store.roomBatches<{id:string;claims:{id:string;claim:{attempts:number;epoch:string}}[]}>(route.membershipId,'agy');
          const firstBatch=batches[0]!;
          const raw=f.store.setting<Record<string,{claims:{id:string;claim:{attempts:number;epoch:string}}[]}>>('roomBatch:'+firstBatch.anchor)!;
          const targetClaim=raw[route.membershipId]!.claims.find(c=>c.id===secondId)!;
          targetClaim.claim.attempts=99;
          f.store.setSetting('roomBatch:'+firstBatch.anchor,raw);
        }
      }
      return ok;
    },
  }));
  t.after(()=>tmp.cleanup());


  const p=f.pair('partial-cas-and-gate'),agy=f.promote(p);
  const m1=f.send(p.x,p.pair.id,'msg-1-proven');
  const m2=f.send(p.x,p.pair.id,'msg-2-cas-miss');
  secondId=m2.id;
  tamperSecondClaim=true;
  f.runtime.poll();
  await until(()=>f.runtime.status(p.pair.id)?.state==='held'&&f.store.rooms.deliveryFor(m1.id,agy.peerId)?.state==='contextObserved');
  assert.equal(f.store.rooms.deliveryFor(m2.id,agy.peerId)?.state,'unknown','未通过 CAS 的同批副本必须在同次 settle 结算为 unknown，绝不滞留 sending');
  assert.equal(f.held.some(h=>h.message.id===m2.id),true);
  assert.equal(f.held.find(h=>h.message.id===m1.id)?.delivery.state,'contextObserved','正向副本仅报告执行故障，不降级投递结论');



  const sessionId=f.store.peer(agy.peerId).sessionId!;
  const delayed=f.send(p.x,p.pair.id,'delayed-after-gate');
  const delayedBatchId=randomUUID();
  claimRoomBatch(f.store,{membershipId:agy.id,sessionId,epoch:'gate-gen',transport:'agy',agyKind:'prompt'},
    [f.store.rooms.deliveryFor(delayed.id,agy.peerId)!],{id:delayedBatchId,anchor:delayed.id});
  f.store.rooms.transition(f.store.rooms.deliveryFor(delayed.id,agy.peerId)!,'unknown',{error:'agy_unconfirmed'});

  let dbScanCalls=0,transcriptSourceCalls=0;
  const origRoomBatches=f.store.roomBatches.bind(f.store);
  t.mock.method(f.store,'roomBatches',(...args:Parameters<typeof origRoomBatches>)=>{dbScanCalls++;return origRoomBatches(...args);});
  const roomRuntime=new RoomRuntime(f.store,{deliver:async()=>{throw new Error('unused');}},{
    allowed:()=>true,recover:async()=>{},body:m=>m.body,codexDirectCapable:()=>false,
    codexTransport:()=>{throw new Error('unused');},wakeCodex:async()=>false,wake:()=>{},
    agyActivePromptIds:peerId=>f.runtime.activePromptIds(peerId),
    agyTranscript:(peer,membershipId)=>{transcriptSourceCalls++;return f.runtime.transcriptSource(peer,membershipId);},
  });
  t.after(()=>roomRuntime.stop());

  const agyPeer=f.store.peer(agy.peerId);
  assert.equal(await roomRuntime.reconcile(agyPeer),true);
  assert.equal(dbScanCalls,1);
  assert.equal(transcriptSourceCalls,1);
  assert.equal(f.store.rooms.deliveryFor(delayed.id,agy.peerId)?.state,'unknown');
  const sessions=new Map([[agyPeer.id,agyPeer.sessionId]]);
  f.store.rooms.setPaused(p.pair.id,true);
  roomRuntime.prune(sessions);
  f.store.rooms.setPaused(p.pair.id,false);


  assert.equal(await roomRuntime.reconcile(agyPeer),true);
  assert.equal(await roomRuntime.reconcile(agyPeer),true);
  assert.equal(dbScanCalls,1,'文件与待结算集合未变时必须跳过 roomBatch:* DB 扫描');
  assert.equal(transcriptSourceCalls,1,'文件与待结算集合未变时必须跳过 transcriptSource / readJson');


  const fullPath=path.join(lastRoot!,'brain',sessionId,'.system_generated','logs','transcript_full.jsonl');
  appendFileSync(fullPath,JSON.stringify({
    step_index:2,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',
    content:`<USER_REQUEST>\n${JSON.stringify({room_id:p.pair.id,prompt_batch:delayedBatchId,messages:[{message_id:delayed.id.slice(0,8)}]})}\n</USER_REQUEST>`,
  })+'\n');
  assert.equal(await roomRuntime.reconcile(agyPeer),true);
  assert.equal(f.store.rooms.deliveryFor(delayed.id,agy.peerId)?.state,'contextObserved','文件增长后巡检立即放行并收敛迟到副本');
  assert.equal(dbScanCalls,2);

  const cursors=(roomRuntime as unknown as {agyCursors:Map<string,unknown>}).agyCursors;
  const reading=roomRuntime.reconcile(agyPeer);
  f.store.rooms.leave(p.pair.id,agyPeer.id);
  roomRuntime.prune(sessions);
  assert.equal(cursors.size,1);
  assert.equal(await reading,false);
  roomRuntime.prune(sessions);
  assert.equal(cursors.size,0);
  assert.equal(f.store.rooms.delivery({messageId:m2.id,membershipId:agy.id})?.state,'unknown');
});

test('W2b 必选信封回归：post-cutoff 贴近上限首条保留完整正文与 prompt_batch + roomBatch，传输 unknown 后按精确批次正向收敛',async t=>{
  const f=brokerFixture(t);

  const agy=f.store.updatePeer(f.store.placeholder('agy',f.c.cwd,'Gemini').id,{sessionId:'g-near'});
  const room=f.store.rooms.create([f.c.id,agy.id],{kind:'room'});
  const agyMember=f.store.rooms.membership(room.id,agy.id)!;
  const cutoff=Date.now()-60_000;
  f.store.setSetting(AGY_PROMPT_BATCH_CUTOFF_KEY,cutoff);
  const agyAppData=path.join(f.broker.home,'.gemini','antigravity-cli');
  mkdirSync(agyAppData,{recursive:true});
  const route:AgyRoute={roomId:room.id,memberId:agy.id,membershipId:agyMember.id,generation:'gen-near',sessionId:'g-near'};
  const transcriptRoot=pinAgyTranscriptRoot(agyAppData);
  const prompts:string[]=[];
  let failUnknown=false;
  const fakeAgy={
    bindRoomEvents:()=>{},
    ownedSession:()=>route.sessionId,
    previousProcessState:async()=>'none' as const,
    openOwned:async()=>({route,capabilities:{protocolVersion:1,loadSession:true,resumeSession:false,closeSession:true,images:false},state:'ready' as const,permission:'bypass' as const,transcriptRoot}),
    activateOwned:()=>{},
    ownedProcess:()=>({pid:process.pid,startedAt:'s'}),
    turnProgress:()=>undefined,
    modelProfile:()=>({model:'gemini-4-neon',effort:'medium'}),
    roomProfile:()=>({model:'gemini-4-neon',effort:'medium'}),
    contextRecoveryNeeded:()=>false,
    heldRecovery:()=>undefined,
    sendOwned:async(_r:AgyRoute,input:AgyPromptInput)=>{
      if(!input.beforeSubmit())return{state:'cancelled' as const,stopReason:'cancelled'};
      const packetText=input.content.at(-1)?.type==='text'?(input.content.at(-1) as {text:string}).text:'';
      prompts.push(packetText);
      if(failUnknown){
        await input.receipt({state:'unknown',code:'http2_timeout'});
        return{state:'unknown' as const,code:'http2_timeout'};
      }
      await input.receipt({state:'observed',stopReason:'end_turn',producedOutput:true});
      return{state:'observed' as const,stopReason:'end_turn',producedOutput:true};
    },
    closeOwned:async()=>true,
    disconnectOwned:async()=>{},
    replyNative:async()=>{},
    compactIdle:async()=>false,
    promptInProgress:()=>false,
    transcriptPath:()=>undefined,
  };
  let userWindow:'background'|'here'='background';
  const services=new RoomServices(f.store,{...f.broker.config,agyBinary:process.execPath},{claude:f.claude,codex:f.codex,agy:fakeAgy} as unknown as Adapters,f.broker.home,{
    allowed:()=>true,recover:async()=>{},body:m=>m.body,codexDirectCapable:()=>false,
    codexTransport:()=>{throw new Error('unused');},wakeCodex:async()=>false,wake:()=>{},wakeWork:work=>work,
    authorizeOrigin:()=>undefined,userRequest:()=>{},userRequestEnded:()=>{},deliveryHeld:()=>{},
    memberViews:()=>[
      {member_id:f.c.id,membership_id:f.store.rooms.membership(room.id,f.c.id)!.id,host:'claude',name:'Claude',address:'Claude',reply_syntax:'in_reply_to=<id>',state:'ready',enabled:true,model:'claude-opus-5-5',model_family:'claude',user_window:userWindow},
      {member_id:agy.id,membership_id:agyMember.id,host:'agy',name:'Gemini',address:'Gemini',reply_syntax:'in_reply_to=<id>',state:'ready',enabled:true,model:'gemini-4-neon',model_family:'gemini',user_window:'background'},
    ],
  });
  t.after(()=>services.stop(false));


  const warm=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.c.id,callId:'w1',body:'warmup',
    contentType:'text',attachments:[],intent:'message',broadcast:false,addressees:[{peerId:agy.id,replyRequired:false}],replySource:'explicit'}).message;
  services.agy.poll();
  await until(()=>f.store.rooms.deliveryFor(warm.id,agy.id)?.state==='contextObserved');


  userWindow='here';
  failUnknown=true;
  const nearBody='x'.repeat(IMAGE_LIMITS.textBytes-240);
  const near=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.c.id,callId:'w2',body:nearBody,
    contentType:'text',attachments:[],intent:'message',broadcast:false,addressees:[{peerId:agy.id,replyRequired:false}],replySource:'explicit'}).message;
  assert.ok(near.createdAt>=cutoff,'消息必须位于 post-cutoff 区间，排除旧版 cutoff 兜底');
  services.agy.poll();
  await until(()=>f.store.rooms.deliveryFor(near.id,agy.id)?.state==='unknown');
  assert.equal(prompts.length,2);
  const parsed=JSON.parse(prompts[1]!) as {prompt_batch?:string;member_facts?:unknown;messages:{message:string}[]};
  assert.equal(parsed.member_facts,undefined,'贴近上限时应优先裁掉 member_facts');
  assert.match(parsed.prompt_batch??'',/^[0-9a-f-]{36}$/i,'post-cutoff 贴近上限首条必须保留 prompt_batch');
  assert.equal(parsed.messages[0]?.message,nearBody,'原信正文必须完整保留');
  const persistedBatches=f.store.roomBatches<{id:string;claims:{id:string;claim:{attempts:number;epoch:string}}[]}>(agyMember.id,'agy');
  assert.ok(persistedBatches.some(b=>b.batch.id===parsed.prompt_batch&&b.batch.claims.some(c=>c.id===near.id&&c.claim.attempts===1&&c.claim.epoch===route.generation)),'必须持久化精确 claim+epoch 的 roomBatch 索引');


  const logsDir=path.join(transcriptRoot!.realRoot,'brain','g-near','.system_generated','logs');
  mkdirSync(logsDir,{recursive:true});
  appendFileSync(path.join(logsDir,'transcript_full.jsonl'),JSON.stringify({
    step_index:2,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',
    content:`<USER_REQUEST>\n${prompts[1]!}\n</USER_REQUEST>`,
  })+'\n');
  assert.equal(await services.runtime.reconcile(f.store.peer(agy.id)),true);
  const settled=f.store.rooms.deliveryFor(near.id,agy.id);
  assert.equal(settled?.state,'contextObserved','post-cutoff 贴近上限副本必须在 transcript 落盘后正向收敛');
  assert.equal(settled?.evidence,'原生宿主确认房间原文进入同一会话。','必须通过精确批次 observed 回执收敛');
  assert.ok(!settled?.evidence?.startsWith('AGY legacy USER_INPUT'),'post-cutoff 副本绝不走 legacy USER_INPUT 路径');
  const caches=services as unknown as {agyOpen:Map<string,unknown>;agyPendingFacts:Map<string,string>;agyDeliveredFacts:Map<string,string>};
  const prune=()=>services.prune(new Map([[agy.id,agy.sessionId]]),f.store.endpoints());
  const {agyCursors}=services.runtime as unknown as {agyCursors:Map<string,{cursor:{offset:number;retainBatchIds?:ReadonlySet<string>}}>};
  const position=agyCursors.get(agy.id)!.cursor.offset;
  assert.ok(position>0);
  await until(()=>services.agy.routeUsage(route)==='live');
  prune();
  assert.equal(agyCursors.get(agy.id)?.cursor.offset,position);
  assert.equal(agyCursors.get(agy.id)?.cursor.retainBatchIds,undefined);
  assert.equal(caches.agyOpen.size,1);assert.equal(caches.agyDeliveredFacts.size,1);
  services.agy.events.stateChanged!(route,'offline');
  prune();
  assert.equal(caches.agyOpen.size,0);assert.equal(caches.agyPendingFacts.size,0);assert.equal(caches.agyDeliveredFacts.size,0);
});
