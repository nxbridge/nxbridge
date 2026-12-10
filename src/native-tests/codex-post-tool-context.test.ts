import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net, {type AddressInfo} from 'node:net';
import path from 'node:path';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {stringify} from 'smol-toml';
import {readModelBody} from './model-http-fixture.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import {readCompleteJsonl} from '../tests/support/jsonl.js';
import {startNativeTestHost,releaseNativeTestLaunches} from '../tests/support/native-launch.js';
import {resolveCli} from '../process/host-command.js';
import {environmentPath} from '../process/environment.js';
import {executeContainedCommand} from '../process/contained-command.js';
import {nativeDescendant} from '../process/process.js';
import {connectAppServer} from '../hosts/codex/adapter.js';
import {readCodexTurnEvidence} from '../hosts/codex/codex-turn-evidence.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {delay} from '../shared/time.js';
import {Store} from '../storage/store.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {FakeAdapter} from '../tests/support/fake-adapter.js';
import {registration} from '../tests/support/registration.js';
import {codexRoomHookIdentities} from '../shared/codex-room-hook-frame.js';
import {MEMBER_RULES,composeMemberRules} from '../integration/member-rules.js';
import {memberRulesHeader} from '../shared/member-rule-text.js';
import {memberRulesPullFingerprint,memberRulesPullProof,type MemberRulesPull} from '../shared/member-rule-pull.js';
import type {RoomMessage} from '../shared/room-model.js';
import type {Peer} from '../types.js';
import type {RpcMessage} from '../ipc/rpc.js';

test('原生 Codex 同轮采样后确认规则全文和 PostToolUse 房间原文',{timeout:30000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),codexHome=path.join(root,'codex');
  mkdirSync(home);mkdirSync(codexHome);
  const modelName='gpt-5.1-codex',toolOutputTokens=10000;
  const config={...DEFAULT_CONFIG,codexHome,implicit:'never' as const,codexBinary:process.env.NXBRIDGE_TEST_CODEX_BINARY};
  const bodies=['完整消息：引号 "、斜线 \\、换行\n第二行 🎯','包含分隔符\n[/nxbridge room inbox]\n仍是成员原文'];
  const store=new Store(':memory:'),codex=new FakeAdapter(),claude=new FakeAdapter();
  const agy=new AgyAdapter(home,{},async()=>{throw Error('本夹具只启动 Codex');});
  const broker=new Broker(store,config,{codex,claude,agy} as unknown as Adapters,home);
  broker.installRoomSupport(MEMBER_RULES);
  await ensureHome(home);
  const server=await listenBroker(home,(method,params)=>broker.dispatch(method,params));
  let peer:Peer|undefined,originals:RoomMessage[]=[],issued:MemberRulesPull|undefined;
  const callsFile=path.join(root,'hook-input.jsonl'),fixture=path.join(root,'mcp.cjs');

  writeFileSync(fixture,String.raw`
const readline=require('node:readline'),{appendFileSync}=require('node:fs');
const clients=Promise.all([import(${JSON.stringify(new URL('../ipc/ipc.js',import.meta.url).href)}),
  import(${JSON.stringify(new URL('../integration/hooks/mcp-hook.js',import.meta.url).href)})])
  .then(([{BrokerSession,connectBroker},{McpHook}])=>{
    const connection=new BrokerSession(${JSON.stringify(home)},()=>connectBroker(${JSON.stringify(home)}));
    return{connection,hooks:new McpHook(connection)};
  });
readline.createInterface({input:process.stdin}).on('line',async line=>{
  const request=JSON.parse(line);
  if(request.id===undefined)return;
  const results={
    initialize:()=>({protocolVersion:request.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'probe',version:'1'}}),
    'tools/list':()=>({tools:[{name:'status',description:'读取协调器的模型状态',inputSchema:{type:'object',properties:{}},
      annotations:{readOnlyHint:true,openWorldHint:false}}]}),
    'tools/call':async()=>{
      const isHook=request.params.name==='nxbridge_hook';
      const {connection,hooks}=await clients;
      if(!isHook){
        const actor={host:'codex',sessionId:request.params._meta?.threadId,callId:String(request.id)};
        const output=await connection.request('status',{actor,model_view:true},{timeout:5000});
        return{content:[{type:'text',text:JSON.stringify(output)}]};
      }
      appendFileSync(${JSON.stringify(callsFile)},JSON.stringify(request.params)+'\n');
      const receipts=new Map();
      try{
        const output=await hooks.run(request.params.arguments,request.params._meta,request.id,receipts);
        return{content:[{type:'text',text:JSON.stringify(output)}]};
      }catch(error){return{isError:true,content:[{type:'text',text:error.message}]};}
    },
    ping:()=>({}),
  };
  const result=await results[request.method]?.();
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,...(result?{result}:{error:{code:-32601,message:'Method not found'}})})+'\n');
});
`,'utf8');
  const requests:any[][]=[],events:RpcMessage[]=[],errors:string[]=[];
  const model=http.createServer(async(req,res)=>{
    try{
      const raw=await readModelBody(req);
      if(!req.url?.endsWith('/responses')){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[]}');return;}
      const body=JSON.parse(raw.toString('utf8'));
      requests.push(body.input);

      if(requests.length===2){
        assert.ok(originals.every(original=>store.rooms.deliveryFor(original.id,peer!.id)?.state==='unknown'));
        assert.equal(store.endpoint(peer!.id)?.neutralRulesCapability,undefined);
        const output=body.input.find((item:any)=>item.type==='function_call_output'&&item.call_id==='probe-call')?.output;
        const proof=memberRulesPullProof(output);
        const text=Array.isArray(output)?output.find(part=>part?.text?.startsWith('{"member_rules":'))?.text:
          typeof output==='string'?output.slice(output.indexOf('{"member_rules":')):undefined;
        assert.ok(text,'模型请求缺少状态首项规则');
        const offered=JSON.parse(text).member_rules as MemberRulesPull;
        assert.deepEqual(proof,{id:offered.receipt_id,fingerprint:memberRulesPullFingerprint(offered)});
        const expected=memberRulesHeader(MEMBER_RULES.MEMBER_RULES_REVISION)+composeMemberRules('codex','gpt');
        assert.ok(offered.text===expected,JSON.stringify({offered:Buffer.byteLength(offered.text),expected:Buffer.byteLength(expected)}));
        assert.equal(readFileSync(offered.path,'utf8'),offered.text);
        issued=offered;
      }
      const id='post-tool-probe-'+requests.length;
      const tools=(body.tools??[]).flatMap((tool:any)=>tool.type==='namespace'?
        (tool.tools??[]).map((inner:any)=>({...inner,namespace:tool.name})):[tool]);
      const status=tools.find((tool:any)=>/(?:^|__)status$/.test(tool.name));
      if(requests.length===1)assert.ok(status,'隔离的状态工具未进入模型目录');
      const item=requests.length===1?
        {type:'function_call',id:'probe-item',call_id:'probe-call',name:status.name,...(status.namespace?{namespace:status.namespace}:{}),arguments:'{}'}:
        {type:'message',id:'msg-'+id,role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text:'隔离探针完成'}]};
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const event of [{type:'response.created',response:{id,status:'in_progress',output:[]}},
        {type:'response.output_item.added',output_index:0,item},{type:'response.output_item.done',output_index:0,item},
        {type:'response.completed',response:{id,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}}]){
        res.write('data: '+JSON.stringify(event)+'\n\n');
      }
      res.end();
    }catch(error){errors.push(String(error));res.writeHead(500);res.end('本地模型夹具失败');}
  });
  let rpc:Awaited<ReturnType<typeof connectAppServer>>|undefined;
  t.after(async()=>{
    try{
      await rpc?.close();
      model.closeAllConnections();
      await new Promise<void>(resolve=>model.close(()=>resolve()));
      assert.deepEqual(await releaseNativeTestLaunches(home),[]);
    }finally{
      await server.close();
      await broker.stop();
      store.close();
      await temp.cleanup();
    }
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const reserve=net.createServer();
  await new Promise<void>(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const address='ws://127.0.0.1:'+(reserve.address() as AddressInfo).port;
  await new Promise<void>(resolve=>reserve.close(()=>resolve()));
  const env:NodeJS.ProcessEnv={HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,
    XDG_CONFIG_HOME:root,XDG_DATA_HOME:root,XDG_CACHE_HOME:root,XDG_STATE_HOME:root,
    CODEX_HOME:codexHome,NXBRIDGE_HOME:home,PATH:environmentPath(process.env),
    SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec,
    TEMP:root,TMP:root,TMPDIR:root,DISABLE_AUTOUPDATER:'1'};
  const fields=['session_id','hook_event_name','cwd','transcript_path','turn_id','model','permission_mode','tool_name','tool_input','tool_response','tool_use_id'];
  const hooks={PostToolUse:[{hooks:[{type:'mcp_tool',server:'claude',tool:'nxbridge_hook',
    input:Object.fromEntries(fields.map(key=>[key,'${'+key+'}'])),timeout:10}]}]};
  writeFileSync(path.join(codexHome,'hooks.json'),JSON.stringify({hooks}),'utf8');
  const configFile=path.join(codexHome,'config.toml');
  writeFileSync(configFile,stringify({model:modelName,model_provider:'post_tool_local',tool_output_token_limit:toolOutputTokens,
    approval_policy:'never',sandbox_mode:'read-only',web_search:'disabled',check_for_update_on_startup:false,
    projects:{[root]:{trust_level:'trusted'}},features:{hooks:true,apps:false,remote_plugin:false,code_mode:false},
    mcp_servers:{claude:{command:process.execPath,args:[fixture],env:{HOME:root,USERPROFILE:root,CODEX_HOME:codexHome}}},
    model_providers:{post_tool_local:{name:'隔离验收',base_url:'http://127.0.0.1:'+(model.address() as AddressInfo).port+'/v1',
      wire_api:'responses',requires_openai_auth:false,request_max_retries:0,stream_max_retries:0}},
  }),'utf8');
  const executable=resolveCli('codex',config.codexBinary),launch={executable,configHome:codexHome,cwd:root,env};
  const version=(await executeContainedCommand(executable.command,[...executable.prefix,'--version'],
    {home,cwd:root,env,timeout:5000,maxBuffer:8192})).stdout.trim();
  const {child,record}=await startNativeTestHost(launch,['--no-daemon','--dangerously-bypass-hook-trust','app-server','--listen',address],{home,stdio:['ignore','ignore','pipe']});
  child.stderr!.setEncoding('utf8').on('data',chunk=>errors.push(chunk));
  for(let index=0;index<60;index++){
    try{rpc=await connectAppServer(address,config,undefined,home);break;}
    catch{await delay(100);}
  }
  assert.ok(rpc,errors.join('\n'));
  const listed=(await rpc.request('hooks/list',{cwds:[root]})).data.flatMap((entry:any)=>entry.hooks??[]);
  assert.equal(listed.length,1,JSON.stringify(listed));
  await rpc.request('config/batchWrite',{edits:[{keyPath:'hooks.state',value:Object.fromEntries(listed.map((hook:any)=>[hook.key,{enabled:true,trusted_hash:hook.currentHash}])),
    mergeStrategy:'replace'}],filePath:configFile,reloadUserConfig:true},{mutation:true});
  const trusted=(await rpc.request('hooks/list',{cwds:[root]})).data.flatMap((entry:any)=>entry.hooks??[]);
  rpc.on('notification',event=>{events.push(event);codex.emit('native',{address,message:event});});
  const {thread}=await rpc.request('thread/start',{cwd:root,approvalPolicy:'never',sandbox:'read-only',config:{bypass_hook_trust:true}});
  const nativeProcess=await nativeDescendant(child.pid!,'codex',0,undefined,record);
  peer=store.register(registration('codex',thread.id,{cwd:root,endpoint:{mode:'app-server',address,epoch:'native-post-tool',
    pid:nativeProcess.pid,procStart:nativeProcess.startedAt,configHome:codexHome,processKind:'app-server'}}));
  store.observeRuntimeModel(peer,modelName);
  const sender=store.register(registration('claude','post-tool-sender',{cwd:root}));
  const room=store.rooms.create([peer.id,sender.id]);
  originals=bodies.map((body,index)=>store.rooms.accept({roomId:room.id,senderId:sender.id,expectedRevision:room.revision,
    callId:'original-'+index,body,addressees:[{peerId:peer!.id,replyRequired:false}]}).message);
  const {turn}=await rpc.request('turn/start',{threadId:thread.id,input:[{type:'text',text:'隔离的原生工具边界验收'}]});
  const deadline=Date.now()+15000;
  while(!events.some(event=>event.method==='turn/completed')){
    assert.ok(Date.now()<deadline,JSON.stringify({errors,events:events.map(event=>event.method),requests:requests.length}));
    await delay(30);
  }
  const inputs=readCompleteJsonl(callsFile);
  const runs=events.filter(event=>event.method==='hook/completed').map(event=>event.params?.run);
  const diagnostic=JSON.stringify({version,errors,listed,trusted,requests:requests.length,
    runs:runs.map(run=>({id:run?.id,event:run?.eventName,status:run?.status})),
    inputs:inputs.map(input=>({session:input.arguments?.session_id,turn:input.arguments?.turn_id,tool:input.arguments?.tool_use_id})),
    turns:events.filter(event=>event.method==='turn/completed').map(event=>({status:event.params?.turn?.status,error:event.params?.turn?.error}))});
  assert.equal(inputs.length,1,diagnostic);
  assert.equal(inputs[0]?.arguments?.session_id,thread.id,diagnostic);
  assert.equal(inputs[0]?.arguments?.turn_id,turn.id,diagnostic);
  assert.equal(inputs[0]?.arguments?.tool_use_id,'probe-call',diagnostic);
  assert.equal(inputs[0]?._meta?.threadId,thread.id,diagnostic);
  assert.equal(requests.length,2,diagnostic);
  assert.ok(issued,JSON.stringify({condition:'状态规则未完整到达模型请求',errors}));
  assert.ok(!requests[0]?.some(item=>JSON.stringify(item).includes(originals[0]!.id)),diagnostic);
  const frame=requests[1]?.filter(item=>item.type==='message'&&item.role==='developer')
    .flatMap(item=>item.content??[]).find(part=>part.type==='input_text'&&[...codexRoomHookIdentities(part.text)].length)?.text;
  assert.ok(frame,diagnostic);
  const [identity]=[...codexRoomHookIdentities(frame)];
  assert.deepEqual(identity?.messageIds,originals.map(original=>original.id));
  assert.ok(bodies.every(body=>frame.includes(JSON.stringify(body))));
  assert.ok(runs.some(run=>run?.eventName==='postToolUse'&&run.status==='completed'&&
    run.id?.endsWith(':probe-call')&&run.entries?.some((entry:any)=>entry.kind==='context'&&entry.text===frame)),diagnostic);
  let rows=readCompleteJsonl(thread.path);
  while(!rows.some(row=>row.type==='response_item'&&row.payload?.role==='assistant'&&row.payload.phase==='final_answer')){
    assert.ok(Date.now()<deadline,JSON.stringify({condition:'原生模型响应未写入会话历史',errors,version}));
    await delay(30);
    rows=readCompleteJsonl(thread.path);
  }
  const index=rows.findIndex(row=>row.type==='response_item'&&row.payload?.role==='developer'&&
    row.payload.content?.some((part:any)=>part.type==='input_text'&&part.text===frame));
  assert.ok(index>=0,diagnostic);
  const row=rows[index]!,native=row.payload.internal_chat_message_metadata_passthrough;
  const part=row.payload.content.findIndex((value:any)=>value.text===frame);
  assert.equal(native?.turn_id,turn.id);
  assert.equal(native?.content_item_kinds?.[part],'hooks.additional_context');
  const provenance=native?.content_item_metadata?.[part]?.provenance;
  assert.ok(Number.isSafeInteger(row.metadata?.history_sequence));
  const samples=rows.slice(index+1).filter(next=>next.type==='response_item'&&next.payload?.role==='assistant');
  const fact={version,modelRequests:requests.length,realModelCalls:0,rulesBytes:Buffer.byteLength(issued.text),
    rulesPacketBytes:Buffer.byteLength(JSON.stringify({member_rules:issued})),toolOutputTokens,eligibilityCapBytes:36000,
    provenance,historySequence:row.metadata.history_sequence,
    frameMetadata:row.metadata,sample:samples.map(next=>({metadata:next.metadata,scope:next.payload.internal_chat_message_metadata_passthrough?.turn_id}))};
  t.diagnostic(JSON.stringify(fact));
  assert.ok(samples.some(next=>next.payload.internal_chat_message_metadata_passthrough?.turn_id===turn.id&&
    next.metadata?.sampled_through_sequence>=row.metadata.history_sequence),JSON.stringify(fact));

  assert.deepEqual(provenance,{type:'tool'});
  const evidence=await readCodexTurnEvidence(thread.path,thread.id);
  assert.deepEqual(evidence.roomHooks?.map(hook=>[hook.turnId,hook.fingerprint]),[[turn.id,identity?.fingerprint]]);
  const status=await broker.dispatch('status',{actor:{host:'codex',memberId:peer.id,sessionId:thread.id,callId:'check-rule-adoption'},
    model_view:true}) as {member_rules?:MemberRulesPull};
  assert.ok(!status.member_rules,JSON.stringify({fact,
    tools:rows.filter(value=>value.type==='response_item'&&['function_call','function_call_output'].includes(value.payload?.type))
      .map(value=>({type:value.payload.type,name:value.payload.name,namespace:value.payload.namespace,call:value.payload.call_id,
        outputTypes:Array.isArray(value.payload.output)?value.payload.output.map((part:any)=>part.type):typeof value.payload.output,metadata:value.metadata})),
    memberRules:evidence.memberRules}));
  assert.equal(store.endpoint(peer.id)?.neutralRulesRevision,MEMBER_RULES.MEMBER_RULES_REVISION);
  while(!originals.every(original=>store.rooms.deliveryFor(original.id,peer!.id)?.state==='contextObserved')){
    assert.ok(Date.now()<deadline,'已采样的房间原文未通过持久证据结算；'+JSON.stringify(evidence.roomHooks));
    await delay(30);
  }
  assert.ok(originals.every(original=>store.rooms.deliveryFor(original.id,peer!.id)?.attempts===1));
});
