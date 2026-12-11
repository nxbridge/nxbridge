import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyPromptReceipt} from '../hosts/agy/contracts.js';
import {AgyRpcError} from '../hosts/agy/stdio.js';
import {mergeWindowsEnvironment,type WindowsEnvironment} from '../process/environment.js';
import {processOwnershipEnvironment} from '../process/owned-processes.js';
import {overrideEnvironment} from './support/environment.js';
import {temporaryDirectory} from './support/temporary.js';

const nativeFixture=String.raw`
import {createInterface} from 'node:readline';
import {readFileSync} from 'node:fs';
import path from 'node:path';
const home=process.platform==='win32'?process.env.USERPROFILE:process.env.HOME;
const settings=JSON.parse(readFileSync(path.join(home,'.gemini','antigravity-cli','settings.json'),'utf8'));
const credential=process.env.GOOGLE_APPLICATION_CREDENTIALS;
const ready=settings.auth?.type==='gemini-api-key'?
  process.env.GEMINI_API_KEY==='test-credential':
  (settings.auth?.type==='agent-platform'||process.env.AGY_ADC_AUTH==='true')&&
  (process.env.GOOGLE_CLOUD_PROJECT??settings.gcp?.project)==='fixture-project'&&
  (process.env.GOOGLE_CLOUD_LOCATION??settings.gcp?.location)==='fixture-region'&&
  !!credential&&JSON.parse(readFileSync(credential,'utf8')).project_id==='fixture-project';
const sessionId='api-session';
createInterface({input:process.stdin}).on('line',line=>{
  const request=JSON.parse(line),reply=result=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\n'),
    error=(code,data,message)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code,data,message}})+'\n');
  if(request.method==='initialize'){
    reply({protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true},sessionCapabilities:{close:{}}}});
  }else if(request.method==='session/new'){
    if(!ready){error(-32000,undefined,'Authentication required');return;}
    reply({sessionId,configOptions:[{type:'select',id:'model',currentValue:'native-api-model',options:[{value:'native-api-model',name:'Test Model'}]}]});
  }else if(request.method==='session/prompt'&&request.params.sessionId===sessionId&&
    request.params.prompt.some(item=>item.type==='text'&&item.text==='auth error')){
    error(-32000,{error:{code:400,details:[{reason:'API_KEY_INVALID'}]}});
  }else if(request.method==='session/prompt'&&request.params.sessionId===sessionId&&
    request.params.prompt.some(item=>item.type==='text'&&item.text==='quota error')){
    error(-32000,{error:{code:403,errors:[{reason:'userRateLimitExceeded'}]}});
  }else if(request.method==='session/prompt'&&request.params.sessionId===sessionId&&
    request.params.prompt.some(item=>item.type==='text'&&item.text==='fixture text')&&
    request.params.prompt.some(item=>item.type==='image'&&item.mimeType==='image/png'&&item.data==='AQ==')){
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}})+'\n');
    reply({stopReason:'end_turn'});
  }else if(request.method==='session/close'&&request.params.sessionId===sessionId)reply({});
  else error(-32602,{});
});
`;

function accountFixture(home:string,settings:object){
  const cwd=path.join(home,'workspace'),nativeHome=path.join(home,'native-home');
  const nativeSettings=path.join(nativeHome,'.gemini','antigravity-cli');
  mkdirSync(cwd);mkdirSync(nativeSettings,{recursive:true});
  writeFileSync(path.join(cwd,'acp'),nativeFixture,'utf8');
  writeFileSync(path.join(nativeSettings,'settings.json'),JSON.stringify(settings),'utf8');
  return{cwd,nativeHome,credential:path.join(nativeHome,'credentials.json')};
}

for(const source of ['Gemini API key','ADC 环境','ADC 设置'] as const)test(`非订阅 AGY 按原生环境启动并接收文字和图片（${source}）`,async t=>{
  const temporary=temporaryDirectory(),home=temporary.directory,adc=source!=='Gemini API key';
  const {cwd,nativeHome,credential}=accountFixture(home,source==='ADC 设置'?
    {auth:{type:'agent-platform'},gcp:{project:'fixture-project',location:'fixture-region'}}:
    adc?{}:{auth:{type:'gemini-api-key'}});
  if(adc)writeFileSync(credential,JSON.stringify({project_id:'fixture-project'}),'utf8');
  const env:NodeJS.ProcessEnv={...process.env,HOME:nativeHome,USERPROFILE:nativeHome,GEMINI_API_KEY:undefined,
    AGY_ADC_AUTH:undefined,GOOGLE_CLOUD_PROJECT:undefined,GOOGLE_CLOUD_LOCATION:undefined,GOOGLE_APPLICATION_CREDENTIALS:undefined,
    GOOGLE_GEMINI_BASE_URL:undefined,GOOGLE_VERTEX_BASE_URL:undefined};
  if(adc){
    env.GOOGLE_APPLICATION_CREDENTIALS=credential;
    if(source==='ADC 环境'){
      env.AGY_ADC_AUTH='true';env.GOOGLE_CLOUD_PROJECT='fixture-project';env.GOOGLE_CLOUD_LOCATION='fixture-region';
    }
    if(source==='ADC 设置')env.GOOGLE_VERTEX_BASE_URL='https://gateway.example.test';
  }
  const adapter=new AgyAdapter(home,{},undefined,async()=>assert.fail('显式环境不应读取持久环境'));
  t.after(async()=>{try{await adapter.close();}finally{await temporary.cleanup();}});
  const open={scope:{roomId:'room',memberId:'member',membershipId:'generation'},intent:'create' as const,cwd,executable:process.execPath,env};
  if(!adc){
    await assert.rejects(adapter.openOwned(open),{code:'agy_login_required'});
    env.GEMINI_API_KEY='test-credential';
  }
  const {route,capabilities,configuredBaseUrl}=await adapter.openOwned(open);
  assert.equal(capabilities.images,true);
  assert.equal(configuredBaseUrl,source==='ADC 设置'?'https://gateway.example.test':undefined);
  adapter.activateOwned(route);
  const receipts:AgyPromptReceipt[]=[];
  assert.deepEqual(await adapter.sendOwned(route,{
    origin:{messageId:'draft',senderMemberId:'sender',senderSessionId:'original'},
    content:[{type:'text',text:'fixture text'},{type:'image',mimeType:'image/png',data:'AQ=='}],
    beforeSubmit:()=>true,receipt:value=>{receipts.push(value);},
  }),{state:'observed',stopReason:'end_turn',producedOutput:true});
  assert.deepEqual(receipts,[{state:'submitted'},{state:'observed',stopReason:'end_turn',producedOutput:true}]);
  receipts.length=0;
  const refused={state:'unknown',code:adc?'agy_quota':'agy_login_required',retryReady:true,producedOutput:false,
    providerError:{code:adc?'agy_quota':'agy_login_required',httpStatus:adc?403:400,
      upstreamStatus:adc?'USER_RATE_LIMIT_EXCEEDED':'API_KEY_INVALID',model:'native-api-model'}} as const;
  assert.deepEqual(await adapter.sendOwned(route,{
    origin:{messageId:'pending-receipt',senderMemberId:'sender',senderSessionId:'original'},
    content:[{type:'text',text:adc?'quota error':'auth error'}],beforeSubmit:()=>true,receipt:value=>{receipts.push(value);},
  }),refused);
  assert.deepEqual(receipts,[{state:'submitted'},refused]);
  await adapter.closeOwned(route);
});

for(const type of ['gemini-api-key','agent-platform'])test(`Windows 新 AGY 进程采用更新后的持久环境（${type}）`,{skip:process.platform!=='win32'},async t=>{
  const temporary=temporaryDirectory(),home=temporary.directory;
  const {cwd,nativeHome,credential}=accountFixture(home,{auth:{type}});
  writeFileSync(credential,JSON.stringify({project_id:'fixture-project'}),'utf8');
  const auth:Record<string,string>=type==='gemini-api-key'?{GEMINI_API_KEY:'test-credential'}:
    {GOOGLE_APPLICATION_CREDENTIALS:credential,GOOGLE_CLOUD_PROJECT:'fixture-project',GOOGLE_CLOUD_LOCATION:'fixture-region'};
  const restoreEnvironment=overrideEnvironment(auth);
  const registry:WindowsEnvironment={machine:{PATH:process.env.PATH??''},user:{HOME:nativeHome,USERPROFILE:nativeHome}};
  let reads=0;
  const adapter=new AgyAdapter(home,{},undefined,async(requestedHome)=>{
    reads++;
    assert.equal(requestedHome,home);
    return{...mergeWindowsEnvironment(registry,process.env),...processOwnershipEnvironment(),NXBRIDGE_HOME:requestedHome};
  });
  t.after(async()=>{restoreEnvironment();try{await adapter.close();}finally{await temporary.cleanup();}});
  const open={scope:{roomId:'room',memberId:'member',membershipId:'generation'},intent:'create' as const,cwd,executable:process.execPath};

  await assert.rejects(adapter.openOwned(open),{code:'agy_login_required'});
  registry.user={...registry.user,...auth};
  const opened=await adapter.openOwned(open);
  registry.user={HOME:nativeHome,USERPROFILE:nativeHome};
  assert.deepEqual((await adapter.openOwned(open)).route,opened.route);
  assert.equal(reads,2);
  await adapter.closeOwned(opened.route);
});

test('非 Windows 的新 AGY 进程沿用协调器继承的环境',{skip:process.platform==='win32'},async t=>{
  const temporary=temporaryDirectory(),home=temporary.directory;
  const {cwd,nativeHome}=accountFixture(home,{auth:{type:'gemini-api-key'}});
  const restoreEnvironment=overrideEnvironment({HOME:nativeHome,GEMINI_API_KEY:'test-credential'});
  const adapter=new AgyAdapter(home,{},undefined,async()=>assert.fail('非 Windows 不应读取持久环境'));
  t.after(async()=>{restoreEnvironment();try{await adapter.close();}finally{await temporary.cleanup();}});
  const opened=await adapter.openOwned({scope:{roomId:'room',memberId:'member',membershipId:'generation'},intent:'create',cwd,executable:process.execPath});
  assert.ok(opened.route.sessionId);
  await adapter.closeOwned(opened.route);
});

test('原生凭据和限额诊断遵循协议及上游状态，并保留结果未知',()=>{
  const cases=[
    {rpc:-32000,data:{error:{code:400,details:[{reason:'API_KEY_INVALID'}]}},code:'agy_login_required'},
    {rpc:-32000,data:{error:{code:403,status:'PERMISSION_DENIED',details:[{reason:'RATE_LIMIT_EXCEEDED'}]}},code:'agy_quota'},
    {rpc:-32000,data:{error:{code:403,errors:[{reason:'userRateLimitExceeded'}]}},code:'agy_quota'},
    {rpc:-32000,data:{error:{code:429}},code:'agy_quota'},
    {rpc:-32000,data:{error:{status:'UNAUTHENTICATED'}},code:'agy_login_required'},
    {rpc:-32000,data:{authMethods:[{id:'native-credentials'}]},code:'agy_login_required'},
    {rpc:-32000,data:{error:{code:403,status:'PERMISSION_DENIED',details:[{reason:'SERVICE_DISABLED'}]}},code:'agy_permission_denied'},
    {rpc:-32000,data:{error:{code:400,status:'INVALID_ARGUMENT'}},code:'agy_rpc_-32000'},
    {rpc:-32602,data:{status:401},code:'agy_rpc_-32602'},
    {rpc:-32002,data:{status:'UNAUTHENTICATED'},code:'agy_rpc_-32002'},
  ];
  for(const {rpc,data,code} of cases){
    const error=new AgyRpcError(rpc,data,'test-credential UNAUTHENTICATED');
    assert.equal(error.code,code);
    assert.equal(error.uncertain,true);
    assert.doesNotMatch(error.message,/test-credential/);
  }
  assert.equal(new AgyRpcError(-32000,{statusCode:429}).message,'AGY 额度暂时用完了。');
  assert.equal(new AgyRpcError(-32000,{statusCode:401}).message,'AGY 需要登录或可用的凭据。');
  assert.equal(new AgyRpcError(-32000,{statusCode:403},'Authentication required').code,'agy_permission_denied');
});
