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
import {codexToolOutputReceipts} from '../hosts/codex/codex-history.js';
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

test('原生 Codex 采样房间原文与普通取件后，向当前任务交办成员提问',{timeout:60000},async t=>{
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
  const brokerCalls:{method:string;params:any;result?:any;error?:unknown}[]=[];
  let failedAskRollout:unknown,observeRollout:(()=>unknown)|undefined;
  const server=await listenBroker(home,async(method,params,socket)=>{
    const context={connected:()=>!socket.destroyed};
    if(!['hook.client.mcp','receive','question.peer'].includes(method))return broker.dispatch(method,params,context);
    const request:typeof brokerCalls[number]={method,params};
    brokerCalls.push(request);
    try{return request.result=await broker.dispatch(method,params,context);}
    catch(error){
      request.error={code:(error as {code?:string}).code,message:String(error)};
      if(method==='question.peer'&&request.params?.actor?.callId==='ask-after-frame')failedAskRollout=observeRollout?.();
      throw error;
    }
  });
  let peer:Peer|undefined,originals:RoomMessage[]=[],pickedUp:RoomMessage[]=[],issued:MemberRulesPull|undefined;
  let queuePickup:()=>RoomMessage[];
  const callsFile=path.join(root,'mcp-input.jsonl'),fixture=path.join(root,'mcp.mjs');

  writeFileSync(fixture,`
import {appendFileSync} from 'node:fs';
import {StdioServerTransport} from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js'))};
import {BrokerSession,connectBroker} from ${JSON.stringify(new URL('../ipc/ipc.js',import.meta.url).href)};
import {serveMcp} from ${JSON.stringify(new URL('../integration/mcp/server.js',import.meta.url).href)};
const home=${JSON.stringify(home)},transport=new StdioServerTransport();
const start=transport.start.bind(transport);
transport.start=()=>{
  const receive=transport.onmessage;
  transport.onmessage=(request,extra)=>{
    if(request.method==='tools/call')appendFileSync(${JSON.stringify(callsFile)},JSON.stringify(request.params)+'\\n');
    receive(request,extra);
  };
  return start();
};
const server=await serveMcp('codex',{connection:new BrokerSession(home,()=>connectBroker(home)),transport});
process.stdin.once('end',()=>void server.close());
`,'utf8');
  const questions=[{id:'format',header:'格式',question:'原文按哪种格式提交？',
    options:[{label:'摘要',description:'只提交结论'},{label:'全文',description:'提交完整正文'}]}];
  const modelCalls=[
    ['status','probe-call'], ['ask','ask-after-frame'], undefined,
    ['receive_messages','ordinary-receive'], ['ask','ask-after-receive'], undefined,
    ['ask','ask-without-current-task'], undefined,
  ] as const;
  const requests:any[][]=[],events:RpcMessage[]=[],errors:string[]=[];
  let explicitTarget:string|undefined,preformationRequest:number|undefined,samplingMetadata=false,statesOnFirstSample:(string|undefined)[]=[];
  const model=http.createServer(async(req,res)=>{
    try{
      const raw=await readModelBody(req);
      if(!req.url?.endsWith('/responses')){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[]}');return;}
      const body=JSON.parse(raw.toString('utf8'));
      requests.push(body.input);
      if(requests.length===4)pickedUp=queuePickup();

      if(requests.length===2){
        statesOnFirstSample=originals.map(original=>store.rooms.deliveryFor(original.id,peer!.id)?.state);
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
      const call=preformationRequest!==undefined?(requests.length===preformationRequest?['status','before-formation-status'] as const:undefined):
        modelCalls[requests.length-1]??(explicitTarget&&requests.length===modelCalls.length+1?['ask','ask-explicit'] as const:undefined);
      const item=call?(()=>{
        const [name,callId]=call,tool=tools.find((tool:any)=>tool.name===name||tool.name===`mcp__claude__${name}`);
        assert.ok(tool,`模型目录缺少 MCP 工具 ${name}：`+JSON.stringify(tools.map((candidate:any)=>[candidate.type,candidate.namespace,candidate.name])));
        return{type:'function_call',id:'fc-'+id,call_id:callId,name:tool.name,
          ...(tool.namespace?{namespace:tool.namespace}:{}),arguments:JSON.stringify(name==='ask'?{questions,...(callId==='ask-explicit'?{to:explicitTarget}:{})}:{})};
      })():{type:'message',id:'msg-'+id,role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text:'隔离探针完成'}]};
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
  const installedHooks=JSON.parse(readFileSync(new URL('../../plugins/codex/hooks/hooks.json',import.meta.url),'utf8')).hooks;
  const hooks={PostToolUse:installedHooks.PostToolUse};
  writeFileSync(path.join(codexHome,'hooks.json'),JSON.stringify({hooks}),'utf8');
  const configFile=path.join(codexHome,'config.toml');
  writeFileSync(configFile,stringify({model:modelName,model_provider:'post_tool_local',tool_output_token_limit:toolOutputTokens,
    approval_policy:'never',sandbox_mode:'read-only',web_search:'disabled',check_for_update_on_startup:false,
    projects:{[root]:{trust_level:'trusted'}},features:{hooks:true,apps:false,remote_plugin:false,
      code_mode:{enabled:false,direct_only_tool_namespaces:['claude']}},
    mcp_servers:{claude:{command:process.execPath,args:[fixture],env:{HOME:root,USERPROFILE:root,CODEX_HOME:codexHome}}},
    model_providers:{post_tool_local:{name:'隔离验收',base_url:'http://127.0.0.1:'+(model.address() as AddressInfo).port+'/v1',
      wire_api:'responses',requires_openai_auth:false,request_max_retries:0,stream_max_retries:0}},
  }),'utf8');
  const executable=resolveCli('codex',config.codexBinary),launch={executable,configHome:codexHome,cwd:root,env};
  const version=(await executeContainedCommand(executable.command,[...executable.prefix,'--version'],
    {home,cwd:root,env,timeout:5000,maxBuffer:8192})).stdout.trim();
  const {child,record}=await startNativeTestHost(launch,['--no-daemon','--dangerously-bypass-hook-trust','app-server','--listen',address],{home,stdio:['ignore','ignore','pipe']});
  child.stderr!.setEncoding('utf8').on('data',chunk=>errors.push(chunk));
  let connectionError:string|undefined;
  for(let index=0;index<60;index++){
    try{rpc=await connectAppServer(address,config,undefined,home);break;}
    catch(error){connectionError=String(error);await delay(100);}
  }
  assert.ok(rpc,JSON.stringify({version,connectionError,exitCode:child.exitCode,errors}));
  const listed=(await rpc.request('hooks/list',{cwds:[root]})).data.flatMap((entry:any)=>entry.hooks??[]);
  assert.equal(listed.length,1,JSON.stringify(listed));
  await rpc.request('config/batchWrite',{edits:[{keyPath:'hooks.state',value:Object.fromEntries(listed.map((hook:any)=>[hook.key,{enabled:true,trusted_hash:hook.currentHash}])),
    mergeStrategy:'replace'}],filePath:configFile,reloadUserConfig:true},{mutation:true});
  const trusted=(await rpc.request('hooks/list',{cwds:[root]})).data.flatMap((entry:any)=>entry.hooks??[]);
  rpc.on('notification',event=>{events.push(event);codex.emit('native',{address,message:event});});
  const {thread}=await rpc.request('thread/start',{cwd:root,approvalPolicy:'never',sandbox:'read-only',config:{bypass_hook_trust:true}});
  observeRollout=()=>{
    try{

      return readCompleteJsonl(thread.path).filter(row=>row.type==='response_item').map(({payload:p,metadata:m})=>{
        const native=p?.internal_chat_message_metadata_passthrough;
        return{type:p?.type,role:p?.role,itemIdPresent:typeof p?.id==='string',callId:p?.call_id,
          turnId:native?.turn_id,historySequence:m?.history_sequence,sampledThroughSequence:m?.sampled_through_sequence,
          clientAuthored:m?.client_authored,kinds:native?.content_item_kinds,
          sources:native?.content_item_metadata?.map(({provenance}:any)=>({type:provenance?.type,hook:provenance?.hook})),
          hasRoomFrame:p?.role==='developer'&&p.content?.some((part:any)=>typeof part.text==='string'&&[...codexRoomHookIdentities(part.text)].length>0)};
      });
    }catch(error){return{readError:(error as Error).name};}
  };
  const mcp=await rpc.request('mcpServerStatus/list',{threadId:thread.id,limit:100});
  const tools=mcp.data.find((server:any)=>server.name==='claude')?.tools;
  assert.ok(tools?.status&&tools?.ask&&tools?.receive_messages,JSON.stringify({version,errors,mcp:mcp.data}));
  const nativeProcess=await nativeDescendant(child.pid!,'codex',0,undefined,record);
  peer=store.register(registration('codex',thread.id,{cwd:root,endpoint:{mode:'app-server',address,epoch:'native-post-tool',
    pid:nativeProcess.pid,procStart:nativeProcess.startedAt,configHome:codexHome,processKind:'app-server',nativeSession:{transcriptPath:thread.path}}}));
  store.observeRuntimeModel(peer,modelName);
  const sender=store.register(registration('claude','post-tool-sender',{cwd:root}));
  const other=store.register(registration('claude','receive-sender',{cwd:root}));
  const room=store.rooms.create([peer.id,sender.id,other.id]);
  const accept=(giver:Peer,callId:string,body:string,replyRequired:boolean)=>store.rooms.accept({roomId:room.id,senderId:giver.id,
    expectedRevision:room.revision,callId,body,addressees:[{peerId:peer!.id,replyRequired}]}).message;
  originals=[accept(sender,'frame-task',bodies[0]!,true),accept(other,'frame-fyi',bodies[1]!,false)];

  queuePickup=()=>samplingMetadata?
    [accept(other,'receive-task','普通取件的工程任务',true),accept(sender,'receive-fyi','普通取件的知会',false)]:originals;
  const runTurn=async(text:string,threadId=thread.id)=>{
    const {turn}=await rpc!.request('turn/start',{threadId,input:[{type:'text',text}]});
    const deadline=Date.now()+15000;
    for(;;){
      const completed=events.find(event=>event.method==='turn/completed'&&event.params?.turn?.id===turn.id);
      if(completed){assert.equal(completed.params.turn.status,'completed',JSON.stringify({version,errors,turn:completed.params.turn}));return turn.id as string;}
      assert.ok(Date.now()<deadline,JSON.stringify({version,errors,events:events.map(event=>event.method),requests:requests.length}));
      await delay(30);
    }
  };
  const frameTurn=await runTurn('隔离的原生工具边界验收');
  const frameRows=readCompleteJsonl(thread.path);

  samplingMetadata=frameRows.some(row=>row.type==='response_item'&&
    (row.metadata?.history_sequence!==undefined||row.metadata?.sampled_through_sequence!==undefined));
  assert.deepEqual(statesOnFirstSample,originals.map(()=>samplingMetadata?'unknown':'accepted'));

  const firstAsk=brokerCalls.find(call=>call.method==='question.peer');
  const request_id=firstAsk?.result?.request_id;
  if(samplingMetadata&&typeof request_id!=='string'){
    const evidence=await readCodexTurnEvidence(thread.path,thread.id);
    assert.fail(JSON.stringify({version,error:firstAsk?.error,failedAskRollout,completedRollout:observeRollout(),
      evidence:{status:evidence.status,caughtUp:evidence.caughtUp,latestTurnId:evidence.latestTurnId,
        openTurnId:evidence.openTurnId,bytesRead:evidence.bytesRead,roomHookCount:evidence.roomHooks?.length,reason:evidence.reason}}));
  }
  const answer=async(respondent:Peer,requestId:string,callId:string)=>{
    const result=await broker.dispatch('question.answer',{actor:{host:respondent.host,memberId:respondent.id,sessionId:respondent.sessionId,callId},
      input:{request_id:requestId,answers:{[questions[0]!.question]:'全文'},rationale:'保留原文。'}}) as {status:string};
    assert.equal(result.status,'answered');
  };
  if(samplingMetadata)await answer(sender,request_id,'answer-frame');
  else{
    assert.equal((firstAsk?.error as {code?:string}|undefined)?.code,'room_respondent_required',JSON.stringify({version,failedAskRollout,completedRollout:observeRollout()}));
    assert.equal(request_id,undefined);
    assert.equal(store.questions().length,0);
    assert.ok(originals.every(original=>store.rooms.deliveryFor(original.id,peer!.id)?.state==='accepted'));
  }
  const receiveTurn=await runTurn('读取本轮新的房间任务');
  const emptyTurn=await runTurn('检查后续轮次的提问对象');
  const inputs=readCompleteJsonl(callsFile);
  const hookInputs=inputs.filter(input=>input.name==='nxbridge_hook');
  const runs=events.filter(event=>event.method==='hook/completed').map(event=>event.params?.run);
  const diagnostic=JSON.stringify({version,errors,listed,trusted,requests:requests.length,
    runs:runs.map(run=>({id:run?.id,event:run?.eventName,status:run?.status})),
    inputs:inputs.map(input=>({name:input.name,meta:input._meta,session:input.arguments?.session_id,turn:input.arguments?.turn_id,tool:input.arguments?.tool_use_id})),
    turns:events.filter(event=>event.method==='turn/completed').map(event=>({status:event.params?.turn?.status,error:event.params?.turn?.error}))});
  const statusHook=hookInputs.find(input=>input.arguments?.tool_use_id==='probe-call');
  assert.equal(statusHook?.arguments?.session_id,thread.id,diagnostic);
  assert.equal(statusHook?.arguments?.turn_id,frameTurn,diagnostic);
  assert.equal(statusHook?._meta?.threadId,thread.id,diagnostic);
  assert.equal(requests.length,modelCalls.length,diagnostic);
  assert.ok(issued,JSON.stringify({condition:'状态规则未完整到达模型请求',errors}));
  assert.ok(!requests[0]?.some(item=>JSON.stringify(item).includes(originals[0]!.id)),diagnostic);
  const developerText=requests[1]?.filter(item=>item.type==='message'&&item.role==='developer')
    .flatMap(item=>item.content??[]).filter(part=>part.type==='input_text').map(part=>String(part.text))??[];
  const frame=developerText.find(value=>[...codexRoomHookIdentities(value)].length);
  const pointer=developerText.find(value=>value.includes('2 more room messages not shown')&&value.includes('call receive_messages.'));
  const [identity]=frame?[...codexRoomHookIdentities(frame)]:[];
  if(samplingMetadata){
    assert.ok(frame,diagnostic);
    assert.deepEqual(identity?.messageIds,originals.map(original=>original.id));
    assert.ok(bodies.every(body=>frame.includes(JSON.stringify(body))));
  }else{
    assert.equal(frame,undefined,diagnostic);assert.ok(pointer,diagnostic);
    assert.ok(bodies.every(body=>developerText.every(value=>!value.includes(JSON.stringify(body)))));
  }
  assert.ok(runs.some(run=>run?.eventName==='postToolUse'&&run.status==='completed'&&
    run.id?.endsWith(':probe-call')&&run.entries?.some((entry:any)=>entry.kind==='context'&&entry.text===(samplingMetadata?frame:pointer))),diagnostic);
  const outputOf=(index:number,callId:string)=>requests[index]?.find(item=>item.type==='function_call_output'&&item.call_id===callId)?.output;
  const memberAsks=inputs.filter(input=>input.name==='ask');
  const questionsOnWire=brokerCalls.filter(call=>call.method==='question.peer');
  const askResult=(index:number,callId:string)=>{
    const output=outputOf(index,callId),text=Array.isArray(output)?output.find(part=>typeof part?.text==='string'&&part.text.startsWith('{'))?.text:output;
    assert.equal(typeof text,'string',JSON.stringify({callId,output,questionResults:questionsOnWire.map(({result,error})=>({result,error})),
      nativeOutputs:requests[index]?.filter(item=>String(item.call_id).startsWith('ask-'))}));
    return JSON.parse(text);
  };
  const routedQuestion=(index:number,callId:string)=>{
    const result=askResult(index,callId),brokerCall=brokerCalls.find(call=>call.method==='question.peer'&&call.params.actor.callId===callId);
    assert.equal(typeof result.request_id,'string',JSON.stringify({callId,result,brokerError:brokerCall?.error}));
    assert.equal(result.request_id,brokerCall?.result?.request_id);
    return store.question(result.request_id);
  };
  assert.equal(memberAsks.length,3,diagnostic);
  assert.deepEqual(questionsOnWire.map(call=>[call.params.actor.memberId,call.params.actor.sessionId,call.params.actor.turnId]),
    [frameTurn,receiveTurn,emptyTurn].map(turnId=>[peer!.id,thread.id,turnId]),diagnostic);
  for(const [index,input] of memberAsks.entries()){
    assert.equal(input._meta?.threadId,thread.id,diagnostic);
    assert.equal(input._meta?.turnId??input._meta?.['x-codex-turn-metadata']?.turn_id,questionsOnWire[index]?.params.actor.turnId,diagnostic);
    assert.equal(input._meta?.callId,questionsOnWire[index]?.params.actor.callId,diagnostic);
    assert.deepEqual(input.arguments,{questions});
  }
  const postStatus=brokerCalls.findIndex(call=>call.method==='hook.client.mcp'&&call.params.input?.tool_use_id==='probe-call');
  assert.ok(postStatus>=0,diagnostic);
  assert.equal(brokerCalls[postStatus+1],questionsOnWire[0],'采样后的第一次原生回调就是成员提问');
  const frameQuestion=samplingMetadata?routedQuestion(2,'ask-after-frame'):undefined;
  if(frameQuestion){
    assert.equal(frameQuestion.to,sender.id);
    assert.equal(frameQuestion.taskMessageId,originals[0]!.id);
  }else assert.equal(askResult(2,'ask-after-frame').code,'room_respondent_required',diagnostic);
  const receiveHook=hookInputs.find(input=>input.arguments?.tool_use_id==='ordinary-receive');
  assert.equal(receiveHook?._meta?.threadId,thread.id,diagnostic);
  assert.equal(receiveHook?.arguments?.turn_id,receiveTurn,diagnostic);
  const postReceive=brokerCalls.findIndex(call=>call.method==='hook.client.mcp'&&call.params.input?.tool_use_id==='ordinary-receive');
  assert.ok(postReceive>0,diagnostic);
  const receiveCall=brokerCalls[postReceive-1];
  assert.equal(receiveCall?.method,'receive',diagnostic);
  assert.equal(receiveCall?.params.turnId,receiveTurn,diagnostic);
  assert.equal(receiveCall?.params.sessionId,thread.id,diagnostic);
  assert.equal(receiveCall?.params.callId,'ordinary-receive',diagnostic);
  assert.equal(brokerCalls[postReceive+1],questionsOnWire[1],diagnostic);
  const callbackReceipts=codexToolOutputReceipts(brokerCalls[postReceive]!.params.input.tool_response);
  const pickupIds=pickedUp.map(message=>message.id);
  assert.deepEqual(callbackReceipts.map(receipt=>receipt.messageId).filter(id=>pickupIds.includes(id)),pickupIds,diagnostic);
  assert.ok(callbackReceipts[0]?.roomReceipt?.id&&callbackReceipts.every(receipt=>
    receipt.roomReceipt?.id===callbackReceipts[0]!.roomReceipt!.id&&receipt.roomReceipt?.anchor===callbackReceipts[0]!.messageId),diagnostic);
  assert.deepEqual(callbackReceipts,codexToolOutputReceipts(outputOf(4,'ordinary-receive')),diagnostic);
  const receiveQuestion=routedQuestion(5,'ask-after-receive');
  const pickupGiver=samplingMetadata?other:sender;
  assert.equal(receiveQuestion.to,pickupGiver.id);
  assert.equal(receiveQuestion.taskMessageId,pickedUp[0]!.id);
  assert.equal(askResult(7,'ask-without-current-task').code,'room_respondent_required',diagnostic);
  assert.equal(store.questions().length,samplingMetadata?2:1);
  const deadline=Date.now()+5000;
  let rows=readCompleteJsonl(thread.path);
  while(!rows.some(row=>row.type==='response_item'&&row.payload?.role==='assistant'&&row.payload.phase==='final_answer')){
    assert.ok(Date.now()<deadline,JSON.stringify({condition:'原生模型响应未写入会话历史',errors,version}));
    await delay(30);
    rows=readCompleteJsonl(thread.path);
  }
  const index=rows.findIndex(row=>row.type==='response_item'&&row.payload?.role==='developer'&&
    row.payload.content?.some((part:any)=>part.type==='input_text'&&part.text===(samplingMetadata?frame:pointer)));
  assert.ok(index>=0,diagnostic);
  const row=rows[index]!,native=row.payload.internal_chat_message_metadata_passthrough;
  const part=row.payload.content.findIndex((value:any)=>value.text===(samplingMetadata?frame:pointer));
  assert.equal(native?.turn_id,frameTurn);
  assert.equal(native?.content_item_kinds?.[part],'hooks.additional_context');
  const provenance=native?.content_item_metadata?.[part]?.provenance;
  assert.deepEqual(provenance,{type:'tool'});
  if(!samplingMetadata){
    assert.ok(!rows.some(value=>value.type==='response_item'&&
      (value.metadata?.history_sequence!==undefined||value.metadata?.sampled_through_sequence!==undefined)),diagnostic);
    const evidence=await readCodexTurnEvidence(thread.path,thread.id);
    assert.deepEqual(evidence.roomHooks??[],[]);
    assert.ok(pickedUp.every(original=>{const delivery=store.rooms.deliveryFor(original.id,peer!.id);return delivery?.state==='contextObserved'&&delivery.attempts===1;}),diagnostic);
    assert.equal(store.endpoint(peer.id)?.neutralRulesRevision,undefined);
    const ruleStatus=await broker.dispatch('status',{actor:{host:'codex',memberId:peer.id,sessionId:thread.id,callId:'check-file-rules'},model_view:true}) as
      {member_rules?:{reason?:string;receipt_id?:string;path?:string}};
    assert.equal(ruleStatus.member_rules?.reason,'sampling_unavailable',diagnostic);
    assert.equal(ruleStatus.member_rules?.receipt_id,undefined);
    assert.ok(ruleStatus.member_rules?.path);assert.equal(readFileSync(ruleStatus.member_rules.path,'utf8'),issued.text);
    await answer(pickupGiver,receiveQuestion.id,'answer-receive');
    explicitTarget=sender.id;
    const explicitTurn=await runTurn('没有原生采样凭证时明确指定问题对象');
    const explicit=routedQuestion(modelCalls.length+1,'ask-explicit');
    assert.equal(explicit.to,sender.id);
    assert.equal(explicit.taskMessageId,undefined);
    const explicitCall=brokerCalls.find(call=>call.params.actor?.callId==='ask-explicit');
    assert.equal(explicitCall?.params.actor.turnId,explicitTurn);
    assert.equal(requests.length,modelCalls.length+2);
    assert.ok(originals.every(original=>store.rooms.deliveryFor(original.id,peer!.id)?.state==='contextObserved'));

    const {thread:unpairedThread}=await rpc.request('thread/start',{cwd:root,approvalPolicy:'never',sandbox:'read-only',config:{bypass_hook_trust:true}});
    const unpaired=store.register(registration('codex',unpairedThread.id,{cwd:root,endpoint:{mode:'app-server',address,epoch:'native-before-formation',
      pid:nativeProcess.pid,procStart:nativeProcess.startedAt,configHome:codexHome,processKind:'app-server',nativeSession:{transcriptPath:unpairedThread.path}}}));
    assert.equal(store.cooperationFor(unpaired.id),undefined);
    const unpairedMcp=await rpc.request('mcpServerStatus/list',{threadId:unpairedThread.id,limit:100});
    assert.ok(unpairedMcp.data.find((server:any)=>server.name==='claude')?.tools?.status);
    const statusSnapshot=broker.status.bind(broker);
    let fillStatusBudget=true;
    t.mock.method(broker,'status',(actor?:Parameters<Broker['status']>[0],options?:Parameters<Broker['status']>[1])=>{
      const status=statusSnapshot(actor,options) as Record<string,unknown>;
      return fillStatusBudget&&actor?.sessionId===unpairedThread.id
        ?{...status,problems:[{owner:'user',zh:'需要用户处理。',en:'x'.repeat(40000)}]}:status;
    });
    preformationRequest=requests.length+1;
    await runTurn('核验组队前的规则载体',unpairedThread.id);
    const coldStatus=requests[preformationRequest]?.find(item=>item.type==='function_call_output'&&item.call_id==='before-formation-status');
    assert.match(JSON.stringify(coldStatus?.output??null),/tool_output_budget/);
    assert.equal(memberRulesPullProof(coldStatus?.output),undefined);
    fillStatusBudget=false;
    const nextStatus=await broker.dispatch('status',{actor:{host:'codex',memberId:unpaired.id,sessionId:unpairedThread.id,callId:'check-preformation-rules'},
      model_view:true}) as {member_rules?:{reason?:string;reason_code?:string;owner?:string;status_text?:{zh:string;en:string}}};
    assert.equal(nextStatus.member_rules?.reason,'sampling_unavailable');
    assert.equal(nextStatus.member_rules?.reason_code,'rules_codex_session_start_required');
    assert.equal(nextStatus.member_rules?.owner,'user');
    assert.ok(nextStatus.member_rules?.status_text?.en.includes(`resume ${unpairedThread.id}`));
    assert.equal(store.cooperationFor(unpaired.id),undefined);
    t.diagnostic(JSON.stringify({version,samplingMetadata:false,implicitAsk:'room_respondent_required',explicitRespondent:explicit.to,
      ordinaryReceipt:true,preformationFileOnlyRuleCarrier:true,realModelCalls:0,modelRequests:requests.length}));
    return;
  }
  assert.ok(frameQuestion);
  assert.ok(Number.isSafeInteger(row.metadata?.history_sequence));
  const samples=rows.slice(index+1).filter(next=>next.type==='response_item'&&next.payload?.role==='assistant');
  const fact={version,modelRequests:requests.length,realModelCalls:0,rulesBytes:Buffer.byteLength(issued.text),
    rulesPacketBytes:Buffer.byteLength(JSON.stringify({member_rules:issued})),toolOutputTokens,eligibilityCapBytes:36000,
    provenance,historySequence:row.metadata.history_sequence,
    frameMetadata:row.metadata,sample:samples.map(next=>({metadata:next.metadata,scope:next.payload.internal_chat_message_metadata_passthrough?.turn_id})),
    frameQuestion:{turn:frameTurn,respondent:frameQuestion.to,task:frameQuestion.taskMessageId},
    receiveQuestion:{turn:receiveTurn,respondent:receiveQuestion.to,task:receiveQuestion.taskMessageId},emptyTurn};
  t.diagnostic(JSON.stringify(fact));
  assert.ok(samples.some(next=>next.payload.internal_chat_message_metadata_passthrough?.turn_id===frameTurn&&
    next.metadata?.sampled_through_sequence>=row.metadata.history_sequence),JSON.stringify(fact));

  const evidence=await readCodexTurnEvidence(thread.path,thread.id);
  assert.deepEqual(evidence.roomHooks?.map(hook=>[hook.turnId,hook.fingerprint]),[[frameTurn,identity?.fingerprint]]);
  const status=await broker.dispatch('status',{actor:{host:'codex',memberId:peer.id,sessionId:thread.id,callId:'check-rule-adoption'},
    model_view:true}) as {member_rules?:MemberRulesPull};
  assert.ok(!status.member_rules,JSON.stringify({fact,
    tools:rows.filter(value=>value.type==='response_item'&&['function_call','function_call_output'].includes(value.payload?.type))
      .map(value=>({type:value.payload.type,name:value.payload.name,namespace:value.payload.namespace,call:value.payload.call_id,
        outputTypes:Array.isArray(value.payload.output)?value.payload.output.map((part:any)=>part.type):typeof value.payload.output,metadata:value.metadata})),
    memberRules:evidence.memberRules}));
  assert.equal(store.endpoint(peer.id)?.neutralRulesRevision,MEMBER_RULES.MEMBER_RULES_REVISION);
  const delivered=[...originals,...pickedUp];
  while(!delivered.every(original=>store.rooms.deliveryFor(original.id,peer!.id)?.state==='contextObserved')){
    assert.ok(Date.now()<deadline,'已采样的房间原文未通过持久证据结算；'+JSON.stringify(evidence.roomHooks));
    await delay(30);
  }
  assert.ok(delivered.every(original=>store.rooms.deliveryFor(original.id,peer!.id)?.attempts===1));
});
