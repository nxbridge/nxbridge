import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs,{appendFileSync,copyFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {hasAgyAcpArguments} from '../hosts/agy/acp-host.js';
import type {AgyPromptReceipt,AgyRuntimeEvents} from '../hosts/agy/contracts.js';
import {AgyRuntimeRecords,agyCommandKey} from '../hosts/agy/runtime-record.js';
import {AgyRpcError,classifyAgyProviderError} from '../hosts/agy/stdio.js';
import {createTranscriptCursor,initTranscriptCursorAtEnd,pinAgyTranscriptRoot,scanAgyTranscriptBatchesAsync} from '../hosts/agy/hook-bundle.js';
import {sessionProfileOptions} from '../hosts/agy/protocol.js';
import type {Peer} from '../types.js';
import {temporaryDirectory} from './support/temporary.js';
import {processIdentity} from '../process/process.js';
import {currentWindowScope,prepareWindowScope} from '../process/window-scope.js';

const fakeAcp=String.raw`
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const [log,mode]=process.argv.slice(2),sessionId='field-saved-session';
let model='model-a';
const options=()=>[{id:'model',type:'select',category:'model',currentValue:model,options:[{value:'model-a',name:'A'},{value:'model-b',name:'B'}]}];
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n');
const update=(sessionUpdate,fields)=>send({method:'session/update',params:{sessionId,update:{sessionUpdate,...fields}}});
createInterface({input:process.stdin}).on('line',line=>{
  const request=JSON.parse(line),reply=result=>send({id:request.id,result});
  appendFileSync(log,JSON.stringify(request)+'\n');
  if(request.method==='initialize'){
    if(mode==='stderr-auth'){process.stderr.write('private-credential\nAuthentication required\n');process.exit(7);}
    reply({protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{},close:{}}}});
  }else if(['session/new','session/resume','session/load'].includes(request.method)){
    if(mode==='auth'){send({id:request.id,error:{code:-32000,message:'Authentication required'}});return;}
    if(mode==='missing'){send({id:request.id,error:{code:-32602}});return;}
    if(mode==='lost')process.exit(1);
    if(mode==='resume-option-update'){
      model='model-b';update('config_option_update',{configOptions:options()});reply({sessionId});return;
    }
    reply({sessionId,models:{currentModelId:model,availableModels:[{modelId:'model-a',name:'A'},{modelId:'model-b',name:'B'}]},...(mode==='legacy'?{}:{configOptions:options()})});
  }else if(request.method==='session/prompt'){
    const text=request.params.prompt[0].text;
    if(text==='model-change'){
      model='model-b';update('config_option_update',{configOptions:options()});
      update('agent_message_chunk',{content:{type:'text',text:'ok'}});
    }else if(text==='tool')update('tool_call',{toolCallId:'work',status:'completed'});
    else if(text==='thinking')update('agent_thought_chunk',{content:{type:'text',text:'private-thought'}});
    else if(text==='rpc404'||text==='rpcmodel404'||text==='rpc503'||text==='tool-error'||text==='partial-error'){
      if(text==='tool-error')update('tool_call',{toolCallId:'work',status:'in_progress'});
      if(text==='partial-error')update('agent_message_chunk',{content:{type:'text',text:'partial'}});
      send({id:request.id,error:{code:-32000,data:{error:{code:text==='rpc503'?503:404,status:text==='rpc503'?'UNAVAILABLE':'NOT_FOUND',
        message:text==='rpcmodel404'?'models/'+model+' is not found':'endpoint unavailable'}}}});return;
    }else if(text==='text')update('agent_message_chunk',{content:{type:'text',text:'ok'}});
    reply({stopReason:'end_turn'});
  }else if(request.method==='session/set_config_option'){
    if(mode==='legacy'){send({id:request.id,error:{code:-32601}});return;}
    model=request.params.value;reply({configOptions:options()});
  }else if(request.method==='session/set_model'){
    model=request.params.modelId;reply({});
  }else if(request.method==='session/close')reply({});
});
`;

function fixture(t:TestContext,events:AgyRuntimeEvents={}){
  const temp=temporaryDirectory(),home=temp.directory,script=path.join(home,'fake-acp.mjs'),log=path.join(home,'requests.jsonl');
  writeFileSync(script,fakeAcp,'utf8');
  const adapter=new AgyAdapter(home,events);
  t.after(async()=>{adapter.close();await temp.cleanup();});
  const input={scope:{roomId:'room',memberId:'member',membershipId:'membership'},intent:'create' as const,
    cwd:home,executable:process.execPath,prefix:[script,log,'ok'],customLaunch:true,
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_DATA_DIR:path.join(home,'native')}};
  const requests=()=>readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line) as {method:string;params:Record<string,unknown>});
  return{temp,home,script,log,adapter,input,requests};
}

test('Gemini 原会话跨本地 ACP 和前台交接，存活窗口不允许另起后台',async t=>{
  const f=fixture(t),{adapter,input}=f,records=new AgyRuntimeRecords(f.home);
  const opened=await adapter.openOwned(input),{route}=opened;
  adapter.activateOwned(route);
  assert.equal(await adapter.previousProcessState(input.scope),'alive');
  await adapter.closeOwned(route,{handoff:true});
  const closed=records.get(input.scope)!;
  assert.equal(closed.phase,'held');
  assert.equal(await adapter.previousProcessState(input.scope),'dead');
  const native=await processIdentity(process.pid);
  records.set({...closed,ownerMode:'foreground',generation:'tui',phase:'active',
    process:{pid:native.pid,startedAt:native.startedAt,generationFormat:native.generationFormat}});
  const resume={...input,intent:'resume' as const,expectedSessionId:route.sessionId};
  await assert.rejects(adapter.openOwned(resume),{code:'agy_previous_unresolved'});
  records.set({...records.get(input.scope)!,process:closed.process});
  const resumed=await adapter.openOwned(resume);
  assert.equal(resumed.route.sessionId,route.sessionId);
  assert.equal(records.get(input.scope)?.ownerMode,'acp');
  assert.deepEqual(f.requests().map(value=>value.method),['initialize','session/new','session/close','initialize','session/resume']);
  await adapter.closeOwned(resumed.route);
});

test('AGY 错误按结构化状态分类，普通 404 不冒充模型不存在',()=>{
  const cases:[unknown,string][]=[
    [{error:{code:404,status:'NOT_FOUND',message:'models/model-a is not found'}},'agy_model_not_found'],
    [{error:{code:404,status:'NOT_FOUND',message:'model model-a is unavailable'}},'agy_model_not_found'],
    [{error:{code:404,status:'NOT_FOUND',message:'model model-b is not found'}},'agy_provider_error'],
    [{error:{code:404,status:'NOT_FOUND',message:'endpoint not found'}},'agy_provider_error'],
    [{error:{code:404,status:'NOT_FOUND',message:'project not found while requesting model model-a'}},'agy_provider_error'],
    [{error:{code:404,status:'NOT_FOUND',message:'route for models/model-a not found'}},'agy_provider_error'],
    [{error:{status:'MODEL_NOT_FOUND',model:'model-b'}},'agy_model_not_found'],
    [{error:{code:403,status:'PERMISSION_DENIED'}},'agy_permission_denied'],
    [{error:{code:503,status:'UNAVAILABLE'}},'agy_provider_error'],
    [{error:{code:429,status:'RESOURCE_EXHAUSTED'}},'agy_quota'],
    [{error:{code:429,status:'INSUFFICIENT_QUOTA'}},'agy_spend_cap'],
    [{error:{status:'GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED'}},'agy_spend_cap'],
    [{error:{code:401,status:'UNAUTHENTICATED'}},'agy_login_required'],
  ];
  for(const [data,code] of cases){
    const classified=classifyAgyProviderError({rpcCode:-32000,data,message:'private-credential',activeModel:'model-a'});
    assert.equal(classified?.code,code);
    assert.doesNotMatch(JSON.stringify(classified),/private-credential/);
  }
  assert.equal(classifyAgyProviderError({message:'404 model model-a is not found',activeModel:'model-a'}),undefined);
  assert.equal(classifyAgyProviderError({rpcCode:-32602,data:{status:404}}),undefined);
  assert.deepEqual(classifyAgyProviderError({rpcCode:-32000,data:{error:{code:504,status:'DEADLINE_EXCEEDED'}}}),
    {code:'agy_provider_error',httpStatus:504,upstreamStatus:'DEADLINE_EXCEEDED'});
  assert.deepEqual(classifyAgyProviderError({rpcCode:-32000,data:{error:{code:404,status:'sk_private_credentials',model:'credential-in-model',message:'project missing'}}}),
    {code:'agy_provider_error',httpStatus:404});
  assert.equal(classifyAgyProviderError({rpcCode:-32000,data:{error:{status:'MODEL_NOT_FOUND',model:'credential-in-model'}},activeModel:'model-a'})?.model,'model-a');
  assert.equal(classifyAgyProviderError({message:JSON.stringify({error:{code:404,message:'models/model-a is not found'}}),activeModel:'model-a'})?.code,'agy_model_not_found');
  assert.equal(new AgyRpcError(-32000,{statusCode:403},'Authentication required').code,'agy_permission_denied');
  assert.deepEqual(new AgyRpcError(-32000,{error:{code:415,message:'Unsupported image format'}}).imageRejection,{status:415});
});

test('AGY 配置项优先于旧 models 生效模型，缺少配置项时仍保留模型',()=>{
  assert.equal(sessionProfileOptions({models:{currentModelId:'legacy-model',availableModels:[{modelId:'legacy-model',name:'Legacy'}]}})[0]?.current,'legacy-model');
  assert.deepEqual(sessionProfileOptions({models:{currentModelId:3}}),[]);
  const options=sessionProfileOptions({configOptions:[{id:'m',category:'model',type:'select',currentValue:'configured',options:[]}],models:{currentModelId:'legacy'}});
  assert.equal(options.length,1);assert.equal(options[0]?.current,'configured');
});

test('AGY 启动命令前缀实际传入原生进程，配置更新同时报告生效模型',async t=>{
  const observed:unknown[]=[],f=fixture(t,{profileObserved:(_route,profile)=>observed.push(profile)});
  const {route}=await f.adapter.openOwned(f.input);f.adapter.activateOwned(route);
  assert.deepEqual(observed,[{model:'model-a',effort:undefined}]);
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer;
  assert.equal(f.adapter.modelProfile(peer).model,'model-a');
  for(const [text,producedOutput] of [['model-change',true],['thinking',false],['tool',true],['no-output',false]] as const){
    const receipt=await f.adapter.sendOwned(route,{origin:{messageId:text,senderMemberId:'s',senderSessionId:'ss'},
      content:[{type:'text',text}],beforeSubmit:()=>true,receipt:()=>{}});
    assert.deepEqual(receipt,{state:'observed',stopReason:'end_turn',producedOutput,...(text==='model-change'?{modelResponse:true}:{})});
  }
  assert.equal(f.adapter.modelProfile(peer).model,'model-b');
  assert.deepEqual(observed.at(-1),{model:'model-b',effort:undefined});
  const record=new AgyRuntimeRecords(f.home).get(f.input.scope)!;
  assert.equal(record.launchKey,agyCommandKey(f.input));
  assert.doesNotMatch(JSON.stringify(record),/fake-acp\.mjs|requests\.jsonl/);
  assert.equal(f.requests().filter(request=>request.method==='session/new').length,1);
  await f.adapter.closeOwned(route);
});

test('AGY 404 和 503 保留结果未知及错误事实，允许已空闲连接换模型',async t=>{
  const f=fixture(t),{route}=await f.adapter.openOwned(f.input);f.adapter.activateOwned(route);
  for(const [text,code,status] of [['rpc404','agy_provider_error',404],['rpcmodel404','agy_model_not_found',404],['rpc503','agy_provider_error',503],['partial-error','agy_provider_error',404]] as const){
    const receipt=await f.adapter.sendOwned(route,{origin:{messageId:text,senderMemberId:'s',senderSessionId:'ss'},
      content:[{type:'text',text}],beforeSubmit:()=>true,receipt:()=>{}});
    assert.equal(receipt.state,'unknown');
    if(receipt.state!=='unknown')assert.fail('错误轮次不能成为正常回执');
    assert.equal(receipt.code,code);assert.equal(receipt.retryReady,true);
    assert.equal(receipt.producedOutput,text==='partial-error');
    assert.equal(receipt.providerError?.httpStatus,status);assert.equal(receipt.providerError?.model,'model-a');
  }
  const peer={id:route.memberId,sessionId:route.sessionId} as Peer;
  assert.equal((await f.adapter.setProfile(peer,{runtimeId:route.generation} as never,{model:'model-b'},()=>{})).model,'model-b');
  await f.adapter.closeOwned(route);
});

test('AGY 上游错误不能把仍在运行的工具视为空闲',async t=>{
  const f=fixture(t),{route}=await f.adapter.openOwned(f.input);f.adapter.activateOwned(route);
  const receipt=await f.adapter.sendOwned(route,{origin:{messageId:'tool-error',senderMemberId:'s',senderSessionId:'ss'},
    content:[{type:'text',text:'tool-error'}],beforeSubmit:()=>true,receipt:()=>{}});
  assert.equal(receipt.state,'unknown');
  assert.equal(receipt.state==='unknown'&&receipt.retryReady,undefined);
  await assert.rejects(f.adapter.setProfile({id:route.memberId,sessionId:route.sessionId} as Peer,{runtimeId:route.generation} as never,{model:'model-b'},()=>{}),{code:'agy_profile_busy'});
  await f.adapter.disconnectOwned(route);
});

test('AGY stderr 认证失败只报告安全原因，修正启动命令后可创建',async t=>{
  const f=fixture(t);
  await assert.rejects(f.adapter.openOwned({...f.input,prefix:[f.script,f.log,'stderr-auth']}),(error:unknown)=>{
    assert.equal((error as AgyRpcError).code,'agy_login_required');
    assert.equal(error instanceof AgyRpcError,false,'stderr 诊断不是 JSON-RPC 回执');
    assert.doesNotMatch(String(error),/private-credential/);return true;
  });
  const opened=await f.adapter.openOwned(f.input);
  assert.equal(opened.route.sessionId,'field-saved-session');
  await f.adapter.closeOwned(opened.route);
});

test('AGY 明确认证拒绝后更换命令不会形成永久冲突',async t=>{
  const f=fixture(t);
  await assert.rejects(f.adapter.openOwned({...f.input,prefix:[f.script,f.log,'auth']}),{code:'agy_login_required'});
  const opened=await f.adapter.openOwned(f.input);
  await f.adapter.closeOwned(opened.route);
});

test('AGY 更换已关闭会话的启动命令时恢复原 SID，找不到原会话也不另建',async t=>{
  const f=fixture(t),first=await f.adapter.openOwned(f.input);await f.adapter.closeOwned(first.route);
  const resume={...f.input,intent:'resume' as const,expectedSessionId:first.route.sessionId,prefix:[f.script,f.log,'legacy']};
  const second=await f.adapter.openOwned(resume);f.adapter.activateOwned(second.route);
  assert.equal(second.route.sessionId,first.route.sessionId);
  assert.equal(f.adapter.modelProfile({id:second.route.memberId,sessionId:second.route.sessionId} as Peer).model,'model-a');
  assert.equal((await f.adapter.setProfile({id:second.route.memberId,sessionId:second.route.sessionId} as Peer,
    {runtimeId:second.route.generation} as never,{model:'model-b'},()=>{})).model,'model-b');
  assert.equal(f.requests().at(-1)?.method,'session/set_model');
  await f.adapter.closeOwned(second.route);
  const third=await f.adapter.openOwned({...resume,prefix:[f.script,f.log,'resume-option-update']});
  assert.equal(third.route.sessionId,first.route.sessionId);
  assert.equal(f.adapter.modelProfile({id:third.route.memberId,sessionId:third.route.sessionId} as Peer).model,'model-b');
  await f.adapter.closeOwned(third.route);
  await assert.rejects(f.adapter.openOwned({...resume,prefix:[f.script,f.log,'missing']}),{code:'agy_session_not_found_after_reconfig'});
  assert.equal(f.requests().filter(request=>request.method==='session/new').length,1);
});

test('AGY 不确定的创建和不同工作目录不会被新命令覆盖',async t=>{
  const f=fixture(t),records=new AgyRuntimeRecords(f.home);
  const saved={version:1 as const,scope:f.input.scope,generation:'unknown',cwd:f.home,executable:process.execPath,phase:'opening' as const};
  records.set(saved);
  await assert.rejects(f.adapter.openOwned(f.input),{code:'agy_previous_unresolved'});
  assert.deepEqual(records.get(f.input.scope),saved);
  records.set({...saved,phase:'closed',sessionId:'old',cwd:path.join(f.home,'other')});
  await assert.rejects(f.adapter.openOwned({...f.input,intent:'resume',expectedSessionId:'old'}),{code:'agy_open_conflict'});
});

test('Linux 重启换设备后只恢复相同目录的原会话，握手失败也能继续恢复',{skip:process.platform!=='linux'},async t=>{
  const f=fixture(t),records=new AgyRuntimeRecords(f.home),{scope}=f.input;
  const root=path.join(f.home,'.gemini','antigravity-cli');
  mkdirSync(root,{recursive:true});
  const first=await f.adapter.openOwned(f.input);
  await f.adapter.closeOwned(first.route);
  const old=records.get(scope)!,pin=old.transcriptRoot!;
  if(!pin.birthtimeNs||!pin.boot?.bootId){t.skip('系统不能提供目录创建时间或启动代次');return;}
  const previous={...pin,dev:String(BigInt(pin.dev!)+1n)};
  const rebooted={...previous,boot:{...pin.boot,bootId:randomUUID()}};
  const resume={...f.input,intent:'resume' as const,expectedSessionId:first.route.sessionId};
  for(const transcriptRoot of [previous,{...rebooted,ino:'0'},{...rebooted,birthtimeNs:'1'},
    {...rebooted,boot:{...rebooted.boot,machine:'0'.repeat(64)}}]){
    records.set({...old,transcriptRoot});
    await assert.rejects(f.adapter.openOwned(resume),{code:'agy_open_conflict'});
  }
  records.set({...old,transcriptRoot:rebooted});
  await assert.rejects(f.adapter.openOwned({...resume,prefix:[f.script,f.log,'stderr-auth']}),{code:'agy_login_required'});
  assert.deepEqual(records.get(scope)?.transcriptRoot,pin);
  const opened=await f.adapter.openOwned(resume);
  assert.equal(opened.route.sessionId,first.route.sessionId);
  assert.deepEqual(f.requests().filter(x=>['session/resume','session/new'].includes(x.method)).map(x=>x.method),['session/new','session/resume']);
  await f.adapter.closeOwned(opened.route);
});

test('WSL 旧版归属只迁移启动前已存在的原会话，解除启动隔离保留证据',{skip:process.platform!=='linux'},async t=>{
  await prepareWindowScope();
  if(currentWindowScope()?.domain!=='wsl2'){t.skip('只在 WSL2 根盘上迁移旧版记录');return;}
  const f=fixture(t),records=new AgyRuntimeRecords(f.home),{scope}=f.input,sid=randomUUID();
  const root=path.join(f.home,'.gemini','antigravity-cli');
  mkdirSync(path.join(root,'brain',sid),{recursive:true});
  mkdirSync(path.join(root,'conversations'));
  writeFileSync(path.join(root,'conversations',sid+'.db'),'');
  const pin=pinAgyTranscriptRoot(root);
  if(!pin.birthtimeNs||pin.dev!==fs.statSync('/',{bigint:true}).dev){t.skip('临时目录缺少 WSL 根盘证据');return;}
  const processId={pid:2_000_000_000,startedAt:'1'};
  const record={version:1 as const,ownerMode:'acp' as const,scope,generation:'old',sessionId:sid,phase:'closed' as const,
    cwd:f.home,executable:process.execPath,process:processId,startFence:{generation:'pending',process:processId},
    transcriptRoot:{rawRoot:root,realRoot:root,dev:String(pin.dev+1n),ino:String(pin.ino)}};
  records.set(record);
  assert.equal(records.matchTranscriptRoot(record,pin),undefined,'同一次启动期间不能忽略设备号');

  const read=fs.readFileSync;
  const boot=t.mock.method(fs,'readFileSync',((name:fs.PathOrFileDescriptor,...args:any[])=>
    name==='/proc/stat'?'btime '+(Math.floor(Date.now()/1000)+1):Reflect.apply(read,fs,[name,...args])) as typeof read);
  syncBuiltinESMExports();
  try{
    assert.equal(records.matchTranscriptRoot({...record,sessionId:randomUUID()},pin),undefined);
    assert.equal(records.matchTranscriptRoot(record,pin),'remounted');
    assert.equal(await f.adapter.previousProcessState(scope),'dead');
  }finally{boot.mock.restore();syncBuiltinESMExports();}
  const migrated=records.get(scope)!;
  assert.equal(migrated.startFence,undefined);
  assert.equal(migrated.sessionId,sid);
  assert.equal(migrated.transcriptRoot?.boot?.bootId,currentWindowScope()?.bootId);
  assert.equal(records.matchTranscriptRoot(migrated,pin),'same');
});

test('AGY 创建回执同步落盘失败立即拒绝打开，收尾保留原 SID，后续只恢复',async t=>{
  const f=fixture(t),records=(f.adapter as unknown as {records:AgyRuntimeRecords}).records,save=records.set.bind(records);
  let fail=true;
  t.mock.method(records,'set',(record:Parameters<AgyRuntimeRecords['set']>[0])=>{
    if(fail&&record.sessionId&&record.phase==='opening'){fail=false;throw Error('隔离创建回执故障');}
    save(record);
  });
  await assert.rejects(f.adapter.openOwned(f.input),/隔离创建回执故障/);
  const sid=records.get(f.input.scope)?.sessionId;
  assert.equal(sid,'field-saved-session');
  await assert.rejects(f.adapter.openOwned({...f.input,authorizeEmptyRetry:()=>{}}),{code:'agy_session_unverified'});
  const resumed=await f.adapter.openOwned({...f.input,intent:'resume',expectedSessionId:sid});
  assert.equal(resumed.route.sessionId,sid);
  assert.deepEqual(f.requests().map(row=>row.method),['initialize','session/new','initialize','session/resume']);
  await f.adapter.closeOwned(resumed.route);
});

test('AGY 用户恢复写账本失败不改变连接门禁，存储恢复后仍可沿原会话重新启用',async t=>{
  const f=fixture(t),opened=await f.adapter.openOwned(f.input);f.adapter.activateOwned(opened.route);
  const records=(f.adapter as unknown as {records:AgyRuntimeRecords}).records,save=records.set.bind(records),before=records.get(f.input.scope);
  let fail=true;
  t.mock.method(records,'set',(record:Parameters<AgyRuntimeRecords['set']>[0])=>{
    if(fail&&record.phase==='held'){fail=false;throw new Error('隔离账本写入故障');}
    save(record);
  });
  await assert.rejects(f.adapter.rearmOwned(f.input.scope,()=>{},opened.route.sessionId),/隔离账本写入故障/);
  assert.equal(f.adapter.reconnectReady(opened.route),true);assert.deepEqual(records.get(f.input.scope),before);
  assert.equal(await f.adapter.rearmOwned(f.input.scope,()=>{},opened.route.sessionId),true);
  assert.equal(records.get(f.input.scope)?.recoveryUsed,undefined);
  const resumed=await f.adapter.openOwned({...f.input,intent:'resume',expectedSessionId:opened.route.sessionId});
  assert.equal(resumed.route.sessionId,opened.route.sessionId);assert.equal(f.requests().filter(request=>request.method==='session/new').length,1);
  await f.adapter.closeOwned(resumed.route);
});

test('AGY 轮次日志区分终止错误、后续恢复与工具输出完成，重锚后不继承旧证据',async t=>{
  const temp=temporaryDirectory();t.after(()=>temp.cleanup());
  const logs=path.join(temp.directory,'brain','session','.system_generated','logs');mkdirSync(logs,{recursive:true});
  const file=path.join(logs,'transcript.jsonl');writeFileSync(file,'','utf8');
  const root=pinAgyTranscriptRoot(temp.directory),cursor=createTranscriptCursor({trackTurnSteps:true});
  initTranscriptCursorAtEnd(file,'session',cursor,root);
  const append=async(...rows:unknown[])=>{appendFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');await scanAgyTranscriptBatchesAsync(file,'session',cursor,root);};
  await append({step_index:1,type:'USER_INPUT',source:'USER',content:'task'},
    {step_index:2,type:'ERROR_MESSAGE',source:'SYSTEM',status:'DONE',error:'provider failed'},
    {step_index:3,type:'SYSTEM_MESSAGE',source:'SYSTEM',content:'after-error'});
  assert.deepEqual(cursor.turnSteps,{lastError:{stepIndex:2,error:'provider failed'}});
  await append({step_index:4,type:'PLANNER_RESPONSE',source:'MODEL',status:'ERROR',error:'retry failed'},
    {step_index:5,type:'ERROR_MESSAGE',source:'SYSTEM',status:'DONE',error:'last failure'},
    {step_index:6,type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',tool_calls:[{id:'tool'}]});
  assert.deepEqual(cursor.turnSteps,{lastError:{stepIndex:5,error:'last failure'},firstSuccessStep:6,lastSuccessStep:6});
  await append({step_index:7,type:'ERROR_MESSAGE',source:'USER',error:'echo'},
    {step_index:8,type:'PLANNER_RESPONSE',source:'TOOL',status:'DONE'});
  assert.equal(cursor.turnSteps?.lastSuccessStep,6);
  initTranscriptCursorAtEnd(file,'session',cursor,root,{force:true});assert.equal(cursor.turnSteps,undefined);
  await append({step_index:9,type:'ERROR_MESSAGE',source:'SYSTEM',error:'new failure'});
  assert.deepEqual(cursor.turnSteps,{lastError:{stepIndex:9,error:'new failure'}});
});

test('AGY 只按本轮原生规划分组核对成功工具，重扫、并行和正文回显不推进工作步骤',async t=>{
  const temp=temporaryDirectory();t.after(()=>temp.cleanup());
  const logs=path.join(temp.directory,'brain','session','.system_generated','logs');mkdirSync(logs,{recursive:true});
  const file=path.join(logs,'transcript.jsonl'),root=pinAgyTranscriptRoot(temp.directory);
  const id='00000000-0000-4000-8000-000000000001';
  const input={type:'USER_INPUT',source:'USER_EXPLICIT',content:JSON.stringify({room_id:'room',prompt_batch:id,messages:[{message_id:'12345678'}]})};
  const plan=(...names:string[])=>({type:'PLANNER_RESPONSE',tool_calls:names.map(name=>({name,args:{name:'run_command'}}))});
  const tool={type:'GENERIC',content:'{"tool_calls":[{"name":"run_command"}]}'};
  const scan=async(...rows:object[])=>{
    writeFileSync(file,rows.map((row,i)=>JSON.stringify({step_index:i+1,status:'DONE',source:'MODEL',...row})).join('\n')+'\n','utf8');
    const cursor=createTranscriptCursor({trackTurnSteps:true});cursor.workPromptId=id;
    await scanAgyTranscriptBatchesAsync(file,'session',cursor,root);
    return cursor.turnSteps?.work;
  };
  const same=await scan({...input,content:'历史输入'},plan('call_mcp_tool'),tool,plan('write_file'),tool,
    input,plan('call_mcp_tool','run_command'),tool,tool,plan('send_message','manage_members','unknown'),tool,tool,tool);
  assert.deepEqual([same?.promptStep,same?.mcpSteps,same?.lastWorkStep],[6,[8],7]);
  const failed=await scan(input,plan('call_mcp_tool','edit_file'),tool,{...tool,status:'ERROR'},plan('unknown'),tool);
  assert.deepEqual(failed?.mcpSteps,[3]);assert.equal(failed?.lastWorkStep,undefined);
  const running={...tool,status:'RUNNING'},system={type:'SYSTEM_MESSAGE',source:'SYSTEM_SDK'};

  const updates=await scan(input,plan('call_mcp_tool'),running,{...tool,step_index:3},{...system,step_index:4},
    {...plan('call_mcp_tool','edit_file'),step_index:5},{...tool,step_index:6},{...running,step_index:7},{...tool,step_index:7});
  assert.deepEqual([updates?.mcpSteps,updates?.lastWorkStep],[[3,6],5]);
  const valid=[input,plan('call_mcp_tool'),tool,plan('read_file'),tool];
  assert.equal((await scan(...valid,plan('edit_file'),running))?.pending.length,1);
  for(const tail of [[input],[{...input,content:'下一轮'}],[tool],[plan('run_command'),{...tool,source:'TOOL'}],
    [plan('edit_file'),running,tool],[plan('read_file'),system,tool],[{...tool,step_index:5}],
    [plan('search_web'),{...tool,step_index:8}],[plan('read_file'),plan()]]){
    assert.equal(await scan(...valid,...tail),null);
  }
  const many=Array.from({length:17},()=>'call_mcp_tool');
  const bounded=await scan(input,plan(...many),...many.map(()=>tool),plan('invoke_subagent'),tool);
  assert.deepEqual(bounded?.mcpSteps,Array.from({length:16},(_,i)=>i+4));assert.equal(bounded?.lastWorkStep,20);
});

test('AGY 包装器身份不明确时不接受首次钩子作为宿主证明',async t=>{
  assert.equal(hasAgyAcpArguments(['agy','acp','--add-dir','/bundle'],['/bundle']),true);
  assert.equal(hasAgyAcpArguments(['agy','acp','--add-dir','/other'],['/bundle']),false);
  assert.equal(hasAgyAcpArguments(['agy','acp','--add-dir=/bundle'],['/bundle']),false);
  const f=fixture(t),opened=await f.adapter.openOwned(f.input);
  assert.equal(f.adapter.ownedProcess(opened.route)?.customLaunch,true);
  assert.equal(f.adapter.ownedProcess(opened.route)?.pinnedAcpHost,undefined);
  await f.adapter.closeOwned(opened.route);
});

test('POSIX 在提示开始前固定实际 ACP 宿主，后续轮次不改写证明',{skip:process.platform==='win32'},async t=>{
  const f=fixture(t),executable=path.join(f.home,'agy'),bundle=path.join(f.home,'bundle');
  copyFileSync(process.execPath,executable);
  const opened=await f.adapter.openOwned({...f.input,executable,expectedNativeImage:executable,addDirs:[bundle]});
  f.adapter.activateOwned(opened.route);
  const before=f.adapter.ownedProcess(opened.route)?.pinnedAcpHost;
  assert.ok(before);assert.equal(before.image,executable);
  const receipts:AgyPromptReceipt[]=[];
  await f.adapter.sendOwned(opened.route,{origin:{messageId:'text',senderMemberId:'s',senderSessionId:'ss'},content:[{type:'text',text:'text'}],
    beforeSubmit:()=>true,receipt:receipt=>{receipts.push(receipt);}});
  assert.deepEqual(f.adapter.ownedProcess(opened.route)?.pinnedAcpHost,before);
  assert.deepEqual(receipts.at(-1),{state:'observed',stopReason:'end_turn',producedOutput:true,modelResponse:true});
  await f.adapter.closeOwned(opened.route);
});
