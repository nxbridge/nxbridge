import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { serveMcp } from '../integration/mcp/server.js';
import { agyMcpLaunch, agyMcpServer, type AgyMcpIdentity } from '../integration/mcp/agy-session.js';
import { BrokerSession, listenBroker } from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import { RpcClient } from '../ipc/rpc.js';
import {atomicJson} from '../shared/files.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {processIdentity} from '../process/process.js';
import {CLI_PATH, PACKAGE_ROOT} from '../shared/package-location.js';
import type { Host, Peer } from '../types.js';
import {CLAUDE_PARTNER_INSTRUCTIONS,CODEX_MCP_INSTRUCTIONS} from '../integration/instructions.js';
import { temporary } from './support/temporary.js';
import { assertRegisteredToolSchemas } from './support/tool-schemas.js';

async function mcp(t:TestContext,kind:Peer['kind'],options:{host?:'claude'|'codex';disabled?:boolean;enabled?:boolean;hookReceipt?:boolean;room?:boolean;toolError?:BridgeError;sendResult?:unknown;selectionError?:BridgeError;foreground?:boolean;form?:boolean;questionReceipt?:unknown}={}){
  const home=temporary(t),before={NXBRIDGE_HOME:process.env.NXBRIDGE_HOME,CODEX_HOME:process.env.CODEX_HOME};
  process.env.NXBRIDGE_HOME=home;process.env.CODEX_HOME=path.join(home,'codex');
  t.after(()=>{for(const [key,value]of Object.entries(before))if(value===undefined)delete process.env[key];else process.env[key]=value;});
  const runtime={pid:process.pid,procStart:'boundary-native',appServer:!options.foreground,managedDaemon:false};
  if(options.disabled)atomicJson(path.join(home,'member-control.json'),{members:[{peerId:'root-member',host:'codex',sessionId:'root',windows:[{pid:runtime.pid,procStart:runtime.procStart,threadScoped:false}]}]});
  const calls:{method:string;params:any}[]=[],connection=new BrokerSession(home),rpc=new RpcClient(()=>{},()=>{});
  let observed=()=>{};
  const initialized=options.foreground?new Promise<void>(resolve=>{observed=resolve;}):undefined;
  t.mock.method(connection,'connect',async()=>rpc);
  t.mock.method(connection,'request',async(method:string,params:any)=>{
    calls.push({method,params});
    if(method==='window.pending'&&typeof params.mcpForm==='boolean')observed();
    if(method==='mcp.register')return{id:'registered-member',kind,enabled:options.enabled??true};
    if(method==='ping'&&options.room)return{capabilities:{room:true,images:true}};
    if(method==='send'){
      if(options.toolError)throw options.toolError;
      return Object.hasOwn(options,'sendResult')?options.sendResult:{status:'queued',persisted:true,message_id:'accepted-message'};
    }
    if(method==='pair.selection.resolve'&&options.selectionError)throw options.selectionError;
    if(method==='question.user')return options.questionReceipt;
    if(method==='question.user.submit')return{request_id:params.request_id,status:'answered'};
    if(method==='hook.client.mcp')return{output:{hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'隐藏 hook 输出'}},...(options.hookReceipt?{receipt:'receipt-after-send'}:{})};
    return{ok:true};
  });
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  const server=await serveMcp(options.host??'codex',{connection,transport:serverTransport,codexRuntime:Promise.resolve(runtime)}),client=new Client({name:'boundary-test',version:'1'},{capabilities:options.form?{elicitation:{form:{}}}:{}});
  t.after(async()=>{await client.close();await server.close();rpc.close();});
  await client.connect(clientTransport);
  await initialized;
  return{client,calls};
}

for(const form of [false,true])test('MCP 初始化后不等模型调用就上报前台窗口表单能力：'+form,async t=>{
  const f=await mcp(t,'root',{foreground:true,form});
  const registrations=f.calls.filter(call=>call.method==='window.pending');
  assert.equal(registrations[0]?.params.mcpForm,undefined,'初始化前不能把未知能力当作不支持');
  assert.equal(registrations.at(-1)?.params.mcpForm,form);
  assert.equal(f.calls.some(call=>call.method==='mcp.register'),false,'不需要模型调用或会话登记才上报能力');
});

const roomSendArgs={message:'转发截图',to:['王工','nxbridge:agy'],in_reply_to:'74e8ab12',close_topic:true,image_refs:['#1']};
const roomSendMeta={threadId:'root',sessionId:'root','x-codex-turn-metadata':{turn_id:'native-turn'}};

test('Codex 显式用户问题通过本连接弹表单，后台回执直接返回且租约不进入模型结果',async t=>{
  const inline_form={lease:'inline-lease',expires_at:Date.now()+60_000,message:'请选择',requested_schema:{type:'object',
    properties:{choice:{type:'string',enum:['甲','乙']}},required:['choice'],additionalProperties:false}};
  const input={audience:'user',questions:[{id:'choice',header:'任务',question:'请选择'}]};
  const f=await mcp(t,'root',{form:true,questionReceipt:{request_id:'q-user',status:'awaiting_user',inline_form}});
  let shown=0;
  f.client.setRequestHandler(ElicitRequestSchema,request=>{shown++;assert.equal(request.params.message,'请选择');return{action:'accept',content:{choice:'乙'}};});
  const result=await f.client.callTool({name:'ask',arguments:input,_meta:roomSendMeta});
  assert.equal(shown,1);
  assert.doesNotMatch(JSON.stringify(result),/inline-lease/);
  const created=f.calls.find(call=>call.method==='question.user')?.params;
  assert.equal(created.version,1);assert.equal(created.form_supported,true);assert.equal(created.actor.turnId,'native-turn');
  assert.deepEqual(f.calls.find(call=>call.method==='question.user.submit')?.params.content,{choice:'乙'});
  assert.equal(f.calls.some(call=>call.method==='question.create'),false);
});

test('真实 MCP 错误只带模型说明，中文界面原因不进入模型结果',async t=>{
  const toolError=Object.assign(new BridgeError('unknown_room_member','房间中没有这个成员'),
    {model_message:"not sent: no member 'missing'; fix to + resend",user_text:'房间中没有这个成员'});
  const f=await mcp(t,'root',{room:true,toolError});
  const result=await f.client.callTool({name:'send_message',arguments:{message:'保留用户原文',to:'missing'},_meta:roomSendMeta}) as {isError?:boolean;content:{text:string}[]};
  assert.equal(result.isError,true);
  const text=result.content[0]!.text,value=JSON.parse(text);
  assert.equal(value.user_text,undefined);assert.equal(value.message,toolError.model_message);
  assert.doesNotMatch(text,/\p{Script=Han}/u);
  assert.equal(f.calls.find(call=>call.method==='send')?.params.message,'保留用户原文');
});

test('真实 MCP 协议阻止向旧协调器发送会失去目标的信件',async t=>{
  const old=await mcp(t,'root');
  const refused=await old.client.callTool({name:'send_message',arguments:roomSendArgs,_meta:roomSendMeta});
  assert.equal(refused.isError,true);
  assert.equal(old.calls.some(call=>call.method==='send'),false);
  const legacy=await old.client.callTool({name:'send_message',arguments:{message:'旧配对信件'},_meta:roomSendMeta});
  assert.notEqual(legacy.isError,true);
});

test('真实 MCP 协议保留 Codex 房间参数和可信原生轮次',async t=>{
  const current=await mcp(t,'root',{room:true});
  const reply=await current.client.callTool({name:'send_message',arguments:roomSendArgs,_meta:roomSendMeta});
  assert.notEqual(reply.isError,true);
  const registered=current.calls.find(call=>call.method==='mcp.register');
  assert.equal(registered?.params.endpoint.roomCapability,1);
  assert.equal(registered?.params.endpoint.neutralRulesCapability,undefined);
  const sent=current.calls.find(call=>call.method==='send');
  assert.ok(sent);
  const {actor,...raw}=sent.params;
  assert.equal(actor.memberId,'registered-member');
  assert.equal(actor.turnId,'native-turn');
  assert.equal(actor.formationCapability,1);
  assert.deepEqual(raw,roomSendArgs);
});

test('MCP 结算请求可省略正文，工具回执保留调用编号和具体结算结果',async t=>{
  const resolutions=[{message_id:'1234567890ab',status:'withdrawn'}];
  const f=await mcp(t,'root',{room:true,sendResult:{status:'resolved',resolved_request_ids:['1234567890ab'],
    resolutions,model_text:'Request resolution recorded.',user_text:'已记录请求处理结果。'}});
  const result=await f.client.callTool({name:'send_message',arguments:{resolves:['12345678']},_meta:roomSendMeta}) as {isError?:boolean;content:{text:string}[]};
  const call=f.calls.find(item=>item.method==='send')!;
  assert.deepEqual([call.params.message,call.params.resolves],['',['12345678']]);
  assert.notEqual(result.isError,true);
  const {ok:_pendingHint,...receipt}=JSON.parse(result.content[0]!.text);
  assert.deepEqual(receipt,{status:'resolved',send_outcome:'resolved',request_id:call.params.actor.callId,
    resolved_request_ids:['1234567890ab'],resolutions,model_text:'Request resolution recorded.'});
});

test('MCP 保留已保存答复的结算结果及改正收件人的提示',async t=>{
  const resolutions=[{message_id:'1234567890ab',status:'requester_not_addressed'}];
  const f=await mcp(t,'root',{room:true,sendResult:{status:'sent',persisted:true,message_id:'saved-reply',resolutions}});
  const result=await f.client.callTool({name:'send_message',arguments:{message:'已处理',in_reply_to:'12345678',to:'other'},_meta:roomSendMeta}) as {isError?:boolean;content:{text:string}[]};
  const receipt=JSON.parse(result.content[0]!.text);
  assert.notEqual(result.isError,true);
  assert.equal(receipt.send_outcome,'accepted');
  assert.equal(receipt.message_id,'saved-reply');
  assert.deepEqual(receipt.resolutions,resolutions);
  assert.match(receipt.reply_hint,/Address the requester/);
});

test('MCP 发信只凭当前消息回执确认入账，断线时保留原调用编号',async t=>{
  for(const scenario of [
    {label:'入账',options:{},outcome:'accepted',error:false,persisted:true},
    {label:'旧窗口停用',options:{disabled:true},outcome:'rejected',error:true,persisted:false},
    {label:'协调器登记停用',options:{enabled:false},outcome:'rejected',error:true,persisted:false},
    {label:'原消息仍是草稿',options:{sendResult:{status:'lineage_held',selection_id:'saved-draft',persisted:true}},outcome:'held',error:false,persisted:false},
    {label:'没有消息编号的回执',options:{sendResult:{status:'sent',persisted:true}},outcome:'unknown',error:true},
    {label:'确认途中断开',options:{toolError:new DeliveryError('disconnected','回执途中断开',true)},outcome:'unknown',error:true},
  ])await t.test(scenario.label,async t=>{
    const f=await mcp(t,'root',scenario.options);
    const result=await f.client.callTool({name:'send_message',arguments:{message:'原消息'},_meta:{...roomSendMeta,callId:'original-call'}}) as {isError?:boolean;content:{text:string}[]};
    const value=JSON.parse(result.content[0]!.text);
    assert.equal(Boolean(result.isError),scenario.error);assert.equal(value.send_outcome,scenario.outcome);
    assert.equal(value.persisted,scenario.persisted);
    assert.equal(value.message_id,scenario.outcome==='accepted'?'accepted-message':undefined);
    const sends=f.calls.filter(call=>call.method==='send');
    assert.equal(sends.length,scenario.outcome==='rejected'?0:1);
    if(sends.length)assert.equal(value.request_id,sends[0]!.params.actor.callId);
    if(scenario.outcome==='unknown')assert.equal(value.uncertain,true);
  });
});

test('MCP 已收到原消息回执，随后丢失托管选择响应仍确认原消息入账',async t=>{
  const f=await mcp(t,'root',{
    sendResult:{status:'selection_required',reason:'hosting',selection_id:'hosting-choice',persisted:true,message_id:'original-message'},
    selectionError:new DeliveryError('disconnected','托管查询断开',true),
  });
  const result=await f.client.callTool({name:'send_message',arguments:{message:'原消息'},_meta:roomSendMeta}) as {isError?:boolean;content:{text:string}[]};
  const value=JSON.parse(result.content[0]!.text);
  assert.equal(result.isError,undefined);assert.equal(value.send_outcome,'accepted');
  assert.equal(value.message_id,'original-message');assert.equal(value.selection_id,'hosting-choice');
  assert.equal(value.selection_error,'disconnected');
  assert.equal(f.calls.filter(call=>call.method==='send').length,1);
});

test('Codex MCP 只给规则指引，不能用指引宣称采用中立规则',async t=>{
  const f=await mcp(t,'root');
  assert.equal(f.client.getServerVersion()?.name,'claude');
  assert.equal(f.client.getInstructions(),CODEX_MCP_INSTRUCTIONS);
  assert.ok(f.client.getInstructions()!.length<1000);
  await f.client.callTool({name:'status',arguments:{},_meta:roomSendMeta});
  const endpoint=f.calls.find(call=>call.method==='mcp.register')?.params.endpoint;
  assert.equal(endpoint?.neutralRulesCapability,undefined);
  assert.equal(endpoint?.neutralRulesRevision,undefined);
});

test('Claude MCP 只给短指引，不重复 Mod 的全文或宣称采用规则',async t=>{
  const f=await mcp(t,'root',{host:'claude'});
  assert.equal(f.client.getInstructions(),CLAUDE_PARTNER_INSTRUCTIONS);
  assert.ok(f.client.getInstructions()!.length<1000);
  assert.ok(f.calls.filter(call=>call.method==='register'||call.method==='mcp.register')
    .every(call=>call.params.endpoint.neutralRulesCapability===undefined));
});

test('Gemini 先列出房间工具，每次调用按实际进程和原生房间代次核验',async t=>{
  const home=temporary(t),scope={roomId:'room',memberId:'gemini',membershipId:'member-generation'};
  const serverOptions=agyMcpServer('test-entry',home,scope,'isolated-launch-token','test-node');
  assert.equal(serverOptions.name,'nxbridge');
  assert.deepEqual(serverOptions.args,['test-entry','mcp','--host','agy']);
  const launch=agyMcpLaunch(Object.fromEntries(serverOptions.env.map(({name,value})=>[name,value])));
  const route={...scope,sessionId:'native-session',generation:'native-generation'};
  const identity:AgyMcpIdentity={route,peer:{id:scope.memberId,sessionId:route.sessionId,host:'agy'} as Peer,
    actor:{host:'agy',memberId:scope.memberId,sessionId:route.sessionId,callId:'verified-call'}};
  const calls:{method:string;params:any}[]=[],connection=new BrokerSession(home),rpc=new RpcClient(()=>{},()=>{});
  let active=false,switched=false;
  const wire=[{type:'text',text:'信件'}, {type:'image',mimeType:'image/png',data:'aW1hZ2U='}];
  t.mock.method(connection,'connect',async()=>rpc);
  t.mock.method(connection,'request',async(method:string,params:any)=>{
    calls.push({method,params});
    if(method==='agy.mcp.identity'){
      if(!active)throw new BridgeError('agy_mcp_unverified','会话尚未确认');
      return switched?{...identity,route:{...route,membershipId:'replacement'}}:identity;
    }
    if(method==='ping')return{capabilities:{room:true,images:true}};
    if(method==='receive'||method==='messages.read')return{mcp_content:wire};
    if(method==='status')return{room:{id:scope.roomId,kind:'room'},capabilities:{room:true,images:true},self_member_id:scope.memberId};
    return{persisted:true,message_id:'agy-accepted'};
  });
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  const server=await serveMcp('agy',{connection,transport:serverTransport,agyLaunch:launch}),client=new Client({name:'agy-boundary-test',version:'1'});
  t.after(async()=>{await client.close();await server.close();rpc.close();});
  await client.connect(clientTransport);
  assert.equal(client.getServerVersion()?.name,'nxbridge');
  const tools=(await client.listTools()).tools;
  assert.deepEqual(tools.map(tool=>tool.name).sort(),['answer_question','ask','checkpoint','partner_profile','read_messages','receive_messages','recover_partner','send_message','set_enabled','status']);
  assert.equal(tools.find(tool=>tool.name==='receive_messages')?.annotations?.readOnlyHint,true);
  assert.equal(calls.length,0);
  const inactive=await client.callTool({name:'status',arguments:{}});
  assert.equal(inactive.isError,true);
  assert.deepEqual(calls.map(call=>call.method),['agy.mcp.identity']);
  const bridge=await processIdentity(process.pid);
  assert.deepEqual(calls[0]!.params,{token:launch?.token,bridge_pid:bridge.pid,bridge_proc_start:bridge.startedAt});
  active=true;
  const invoke=(name:string,args:Record<string,unknown>={})=>client.callTool({name,arguments:args,_meta:{memberId:'fake-member',token:'fake-token'}});
  for(const name of ['choose_partner','config','nxbridge_hook']){
    const rejected=await invoke(name) as {isError?:boolean;content:{text:string}[]};
    assert.equal(rejected.isError,true);
    assert.match(rejected.content[0]!.text,/uses room tools only/);
    assert.doesNotMatch(rejected.content[0]!.text,/\p{Script=Han}|unknown partner/u);
  }
  const status=await invoke('status');
  assert.notEqual(status.isError,true);
  assert.deepEqual(calls.find(call=>call.method==='status')?.params,{actor:identity.actor,model_view:true});
  const checkpoint={action:'set',path:path.join(home,'CURRENT.md')};
  assert.notEqual((await invoke('checkpoint',checkpoint)).isError,true);
  assert.deepEqual(calls.find(call=>call.method==='checkpoint')?.params,{actor:identity.actor,input:checkpoint});
  await invoke('send_message',{message:'待回复',to:'王工',reply_expected:true});
  assert.deepEqual(calls.find(call=>call.method==='send')?.params,{actor:identity.actor,message:'待回复',to:'王工',reply_expected:true});
  for(const {tool,method,args} of [
    {tool:'partner_profile',method:'partner.profile',args:{action:'get'}},
    {tool:'recover_partner',method:'partner.recover',args:{action:'preview'}},
    {tool:'set_enabled',method:'member.switch',args:{enabled:false,user_requested:true}},
  ]){
    const input={...args,target_member_id:'另一个房间成员'};
    assert.notEqual((await invoke(tool,input)).isError,true);
    assert.deepEqual(calls.find(call=>call.method===method)?.params,{actor:identity.actor,...input});
  }
  const ask={to:'王工',questions:[{id:'q',header:'标题',question:'是否完成？'}]};
  assert.notEqual((await invoke('ask',{questions:ask.questions})).isError,true);
  assert.notEqual((await invoke('ask',ask)).isError,true);
  const asks=calls.filter(call=>call.method==='question.peer');
  assert.equal(asks.length,2);
  assert.equal(asks[0]?.params.to,undefined);
  assert.equal(asks[1]?.params.to,ask.to);
  assert.notEqual((await invoke('ask',{audience:'user',questions:ask.questions})).isError,true);
  const human=calls.find(call=>call.method==='question.user')?.params;
  assert.equal(human.form_supported,false);
  assert.equal(human.version,1);
  assert.equal(calls.some(call=>call.method==='question.user.submit'),false);
  const escalation={request_id:'request',action:'needs_user',rationale:'需要人处理'};
  assert.notEqual((await invoke('answer_question',escalation)).isError,true);
  assert.deepEqual(calls.filter(call=>call.method==='question.answer').at(-1)?.params,{actor:identity.actor,input:escalation});
  const answer={request_id:'request',answers:{q:{answers:['已完成']}},rationale:'已核对运行结果'};
  assert.notEqual((await invoke('answer_question',answer)).isError,true);
  assert.deepEqual(calls.filter(call=>call.method==='question.answer').at(-1)?.params,{actor:identity.actor,input:{...answer,action:'answer'}});
  const read={message_ids:['9f7e'],image_refs:['09b7ba10-3884-4b67-8476-f859b447413e']};
  for(const result of [await invoke('read_messages',read),await invoke('receive_messages')]){
    assert.deepEqual(result.content,wire);
    assert.equal(Object.hasOwn(result,'structuredContent'),false);
  }
  assert.deepEqual(calls.find(call=>call.method==='messages.read')?.params,{actor:identity.actor,...read,result_format:'mcp'});
  assert.deepEqual(calls.find(call=>call.method==='receive')?.params,{...identity.actor,result_format:'mcp'});
  switched=true;
  const before=calls.length;
  assert.equal((await invoke('send_message',{message:'不得跨代次发送'})).isError,true);
  assert.equal((await invoke('checkpoint',checkpoint)).isError,true);
  assert.deepEqual(calls.slice(before).map(call=>call.method),['agy.mcp.identity','agy.mcp.identity']);
});

for(const [label,entry] of [['CLI',CLI_PATH],['stdio',path.join(PACKAGE_ROOT,'dist','mcp-entry.js')]] as const)
  test('Gemini '+label+' 入口使用启动凭证接通真实协调器传输',async t=>{
    const home=temporary(t),scope={roomId:'room',memberId:'agy-member',membershipId:'room-generation'};
    const token='isolated-stdio-token';
    await ensureHome(home);
    const ids:number[]=[],sessionId='native-session',actor={host:'agy',memberId:scope.memberId,sessionId,callId:'assigned-call'};
    const backend=await listenBroker(home,async(method,params)=>{
      if(method==='ping')return{runtime:{buildId:'mcp-test'},capabilities:{room:true,images:true}};
      if(method==='agy.mcp.identity'){
        const proof=params as {token:string;bridge_pid:number;bridge_proc_start:string};
        const actual=await processIdentity(proof.bridge_pid);
        assert.equal(actual.parentPid,process.pid);
        assert.equal(proof.bridge_proc_start,actual.startedAt);
        assert.equal(proof.token,token);
        ids.push(actual.pid);
        return{actor,peer:{id:actor.memberId,host:'agy',sessionId},route:{...scope,sessionId,generation:'native-process'}};
      }
      if(method==='messages.pending-hint')return{};
      if(method==='question.peer'){
        assert.equal((params as any).actor.memberId,scope.memberId);assert.equal((params as any).to,'Claude');
        return{request_id:'peer-q',status:'pending'};
      }
      if(method==='question.user'){
        assert.equal((params as any).actor.memberId,scope.memberId);assert.equal((params as any).version,1);
        assert.equal((params as any).form_supported,false);
        return{request_id:'user-q',status:'pending',forwarding_member_id:'claude'};
      }
      assert.equal(method,'status');assert.deepEqual(params,{actor,model_view:true});
      return{capabilities:{room:true,images:true},self_member_id:actor.memberId};
    });
    const launch=agyMcpServer(entry,home,scope,token),env=Object.fromEntries(Object.entries(process.env).filter((entry):entry is [string,string]=>entry[1]!==undefined));
    const transport=new StdioClientTransport({command:launch.command,args:[...launch.args],
      env:{...env,...Object.fromEntries(launch.env.map(({name,value})=>[name,value]))},stderr:'pipe'});
    const client=new Client({name:'agy-stdio-test',version:'1'});
    try{
      await client.connect(transport);
      assert.ok((await client.listTools()).tools.some(tool=>tool.name==='checkpoint'));
      assert.equal(ids.length,0);
      const result=await client.callTool({name:'status',arguments:{}});
      assert.notEqual(result.isError,true);
      assert.equal(ids.length,1);
      assert.notEqual(ids[0],process.pid);
      const questions=[{id:'choice',header:'范围',question:'用户选择哪个范围？'}];
      assert.notEqual((await client.callTool({name:'ask',arguments:{to:'Claude',questions}})).isError,true);
      const routed=await client.callTool({name:'ask',arguments:{audience:'user',questions}}) as {isError?:boolean;content:{text:string}[]};
      assert.equal(JSON.parse(routed.content[0]!.text).forwarding_member_id,'claude');
      assert.equal(ids.length,3,'每次 stdio 工具调用重新核验运行身份');
    }finally{await client.close();await backend.close();}
  });

for(const scenario of [
  {name:'已核验子线程',kind:'subagent',meta:{threadId:'child',sessionId:'child'},code:'subagent_denied'},
  {name:'已关闭的已核验子线程',kind:'subagent',meta:{threadId:'child',sessionId:'child'},enabled:false,code:'subagent_denied'},
  {name:'原生发现之前的子线程',kind:'unknown',meta:{threadId:'child',sessionId:'root'},code:'subagent_denied'},
  {name:'缺少原生 sessionId',kind:'unknown',meta:{threadId:'unknown'},code:'unverified_identity'},
] as const)test('实际 MCP 所有工具拒绝'+scenario.name,async t=>{
  const {client,calls}=await mcp(t,scenario.kind,'enabled'in scenario?{enabled:scenario.enabled}:{}),tools=await client.listTools();
  for(const tool of tools.tools){
    const result=await client.callTool({name:tool.name,arguments:{},_meta:scenario.meta}) as {isError?:boolean;content:{text:string}[]};
    assert.equal(result.isError,true,tool.name);assert.equal(JSON.parse(result.content[0]!.text).code,scenario.code,tool.name);
  }
  assert.equal(calls.filter(call=>call.method!=='mcp.register').length,0);
});

test('关闭成员的 MCP 状态入口也拒绝共用进程中的子线程',async t=>{
  const {client,calls}=await mcp(t,'root',{disabled:true});
  const result=await client.callTool({name:'status',arguments:{},_meta:{threadId:'child',sessionId:'root'}}) as {isError?:boolean;content:{text:string}[]};
  assert.equal(result.isError,true);assert.equal(JSON.parse(result.content[0]!.text).code,'subagent_denied');assert.deepEqual(calls,[]);
});

test('已核验独立 fork 的 MCP 业务仍使用自己的成员且剔除 via 提示',async t=>{
  const {client,calls}=await mcp(t,'fork');
  const result=await client.callTool({name:'send_message',arguments:{message:'来自独立 fork'},_meta:{threadId:'fork',sessionId:'metadata-parent'}}) as {isError?:boolean};
  assert.notEqual(result.isError,true);
  const sent=calls.find(call=>call.method==='send');assert.ok(sent);assert.equal(sent.params.actor.memberId,'registered-member');assert.equal(sent.params.actor.sessionId,'fork');assert.equal(sent.params.actor.via,undefined);
});

test('隐藏 hook 不出现在模型清单，输出写出后才确认回执且不走模型身份注册',async t=>{
  const {client,calls}=await mcp(t,'root',{hookReceipt:true});
  assert.equal((await client.listTools()).tools.some(tool=>tool.name==='nxbridge_hook'),false);
  const result=await client.callTool({name:'nxbridge_hook',arguments:{session_id:'root',hook_event_name:'PostToolUse'},_meta:{threadId:'root'}}) as {isError?:boolean;content:{text:string}[]};
  assert.notEqual(result.isError,true);assert.equal(JSON.parse(result.content[0]!.text).hookSpecificOutput.additionalContext,'隐藏 hook 输出');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls.map(call=>call.method),['hook.client.mcp','hook.client.ack']);
});

test('各宿主实际 MCP 工具清单声明完整类型，只有 Claude 备用 MCP 的两项搭档工具都支持档位',async t=>{
  const schemaOf=async(host:Host)=>{
    const connection=new BrokerSession(temporary(t)),rpc=new RpcClient(()=>{},()=>{});
    t.mock.method(connection,'connect',async()=>rpc);t.mock.method(connection,'request',async()=>({ok:true}));
    const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
    const server=await serveMcp(host,{connection,transport:serverTransport,codexRuntime:Promise.resolve({pid:process.pid,procStart:'schema',appServer:true,managedDaemon:false})}),client=new Client({name:'schema-test',version:'1'});
    t.after(async()=>{await client.close();await server.close();rpc.close();});
    await client.connect(clientTransport);
    const {tools}=await client.listTools();
    assertRegisteredToolSchemas(tools,host+' MCP',host==='agy');
    return Object.fromEntries(tools.map(tool=>[tool.name,Object.keys(tool.inputSchema.properties??{})]));
  };
  const claude=await schemaOf('claude'),codex=await schemaOf('codex');
  await schemaOf('agy');
  assert.ok(claude.partner_profile!.includes('service_tier'));assert.ok(claude.select_partner!.includes('service_tier'));
  assert.equal(codex.partner_profile?.includes('service_tier')??false,false);
  assert.equal(codex.select_partner?.includes('service_tier')??false,false);
});

test('Codex 备用 MCP 按工具清单拒绝档位字段，合法选择仍交给协调器',async t=>{
  const {client,calls}=await mcp(t,'root'),meta={threadId:'root',sessionId:'root'};
  const select={selection_id:'selection',action:'create',model:'example'};
  for(const {name,args,method} of [
    {name:'select_partner',args:select,method:'pair.selection.commit'},
    {name:'partner_profile',args:{action:'set',model:'example'},method:'partner.profile'},
  ]){
    const rejected=await client.callTool({name,arguments:{...args,service_tier:'opaque-tier'},_meta:meta});
    assert.equal(rejected.isError,true);assert.equal(calls.some(call=>call.method===method),false);
    const accepted=await client.callTool({name,arguments:args,_meta:meta});
    assert.notEqual(accepted.isError,true);assert.equal(calls.filter(call=>call.method===method).length,1);
  }
});

test('MCP 待读投影覆盖所有宿主（含 AGY）与 mcp_content 工具结果，变更门控保留计数底线并在变化/空箱/重绑后恢复明细',async t=>{
  let currentHint:Record<string,unknown>={unread_pending:{total:1,addressed:1,items:[{id:'abcdef12',from:'Claude',addressed:true,age_s:4}],hint:'unread room msgs waiting'}};
  let currentBindingEpoch='bind-1';
  const makeServer=async(host:'codex'|'agy',responses:Record<string,unknown>)=>{
    const home=temporary(t),scope={roomId:'room-1',memberId:'agy-member',membershipId:'gen-1'};
    const agyOpts=agyMcpServer('test-entry',home,scope,'hint-token','test-node');
    const agyLaunch=host==='agy'?agyMcpLaunch(Object.fromEntries(agyOpts.env.map(({name,value})=>[name,value]))):undefined;
    const calls:{method:string;params:any}[]=[],connection=new BrokerSession(home),rpc=new RpcClient(()=>{},()=>{});
    t.mock.method(connection,'connect',async()=>rpc);
    t.mock.method(connection,'request',async(method:string,params:any)=>{
      calls.push({method,params});
      if(method==='agy.mcp.identity')return{route:{...scope,sessionId:'agy-session',generation:'gen-1'},
        peer:{id:scope.memberId,sessionId:'agy-session',host:'agy'} as Peer,
        actor:{host:'agy',memberId:scope.memberId,sessionId:'agy-session',callId:'verified-call'}} satisfies AgyMcpIdentity;
      if(method==='ping')return{capabilities:{room:true,images:true}};
      if(method==='mcp.register')return{id:'registered-member',kind:'root',enabled:true,binding:{epoch:currentBindingEpoch}};
      if(method==='messages.pending-hint')return currentHint;
      if(Object.hasOwn(responses,method))return typeof responses[method]==='function'?(responses[method] as ()=>unknown)():responses[method];
      return{ok:true};
    });
    const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
    const server=await serveMcp(host,{connection,transport:serverTransport,agyLaunch,codexRuntime:Promise.resolve({pid:process.pid,procStart:'hint-test',appServer:true,managedDaemon:false})});
    const client=new Client({name:'hint-test',version:'1'});
    t.after(async()=>{await client.close();await server.close();rpc.close();});
    await client.connect(clientTransport);
    return{client,calls};
  };


  const agyRoomSend={
    persisted:true,message_id:'11111111-1111-4111-8111-111111111111',status:'sent',
    model_text:'sent; topic new; to Claude; message_id=11111111',
    deliveries:[{messageId:'11111111-1111-4111-8111-111111111111',peerId:'c',state:'accepted',attempts:0}],
    tip:'nxbridge tip: cites room msg abcdef12 without a reply link',
    unread_pending:currentHint.unread_pending,
  };
  const agy=await makeServer('agy',{
    status:{room:{id:'room-1',kind:'room'},room_id:'room-1',roster_revision:1,members:[],self_member_id:'agy-member',capabilities:{room:true}},
    'messages.read':{mcp_content:[{type:'text',text:'{"messages":[]}'},{type:'image',data:'AA==',mimeType:'image/png'}]},
    send:()=>({...agyRoomSend,unread_pending:currentHint.unread_pending}),
  });

  const agyStatus=await agy.client.callTool({name:'status',arguments:{}}) as {content:{type:string;text?:string}[]};
  assert.deepEqual(JSON.parse(agyStatus.content[0]!.text!).unread_pending,currentHint.unread_pending);

  currentHint={unread_pending:{total:1,addressed:1,items:[{id:'abcdef12',from:'Claude',addressed:true,age_s:25}],hint:'unread room msgs waiting'}};
  const agyRead=await agy.client.callTool({name:'read_messages',arguments:{message_ids:['abcdef12']}}) as {content:{type:string;text?:string}[]};
  assert.equal(agyRead.content.length,3,'mcp_content 追加待读文本块');
  assert.deepEqual(JSON.parse(agyRead.content[2]!.text!),{unread_pending:{total:1,addressed:1,unchanged:true}});

  const hintCallsBeforeSend=agy.calls.filter(c=>c.method==='messages.pending-hint').length;
  const agySent=await agy.client.callTool({name:'send_message',arguments:{to:'Claude',message:'ok'}}) as {isError?:boolean;content:{text:string}[]};
  assert.notEqual(agySent.isError,true);
  const agySentJson=JSON.parse(agySent.content[0]!.text);
  assert.equal(agySentJson.send_outcome,'accepted');
  assert.equal(agySentJson.persisted,true);
  assert.equal(agySentJson.message_id,agyRoomSend.message_id);
  assert.equal('deliveries' in agySentJson,false);
  assert.deepEqual(agySentJson.unread_pending,{total:1,addressed:1,unchanged:true});
  assert.equal(agy.calls.filter(c=>c.method==='messages.pending-hint').length,hintCallsBeforeSend,'send 已返回 unread_pending 时不重复查询 pending-hint');

  const changedHint={unread_pending:{total:2,addressed:1,operator:1,items:[{id:'abcdef12',from:'Claude',addressed:true,age_s:30},{id:'99999999',from:'Claude',intent:'operator',age_s:1}],hint:'unread room msgs waiting'}};
  currentHint=changedHint;
  const agyChanged=await agy.client.callTool({name:'status',arguments:{}}) as {content:{text:string}[]};
  assert.deepEqual(JSON.parse(agyChanged.content[0]!.text).unread_pending,changedHint.unread_pending);

  const agyChangedRepeat=await agy.client.callTool({name:'status',arguments:{}}) as {content:{text:string}[]};
  assert.deepEqual(JSON.parse(agyChangedRepeat.content[0]!.text).unread_pending,{total:2,addressed:1,operator:1,unchanged:true});

  currentHint={};
  const agyEmpty=await agy.client.callTool({name:'status',arguments:{}}) as {content:{text:string}[]};
  assert.equal('unread_pending' in JSON.parse(agyEmpty.content[0]!.text),false);
  currentHint=changedHint;
  const agyAfterEmpty=await agy.client.callTool({name:'status',arguments:{}}) as {content:{text:string}[]};
  assert.deepEqual(JSON.parse(agyAfterEmpty.content[0]!.text).unread_pending,changedHint.unread_pending);


  const codex=await makeServer('codex',{
    receive:{mcp_content:[{type:'text',text:'{"messages":[]}'}]},
  });
  const codexRecv=await codex.client.callTool({name:'receive_messages',arguments:{},_meta:{threadId:'root',sessionId:'root'}}) as {content:{type:string;text?:string}[]};
  assert.equal(codexRecv.content.length,2);
  assert.deepEqual(JSON.parse(codexRecv.content[1]!.text!),changedHint);
  const codexRecvRepeat=await codex.client.callTool({name:'receive_messages',arguments:{},_meta:{threadId:'root',sessionId:'root'}}) as {content:{type:string;text?:string}[]};
  assert.deepEqual(JSON.parse(codexRecvRepeat.content[1]!.text!),{unread_pending:{total:2,addressed:1,operator:1,unchanged:true}});
  currentBindingEpoch='bind-2';
  const codexBindingRebound=await codex.client.callTool({name:'receive_messages',arguments:{},_meta:{threadId:'root',sessionId:'root'}}) as {content:{type:string;text?:string}[]};
  assert.deepEqual(JSON.parse(codexBindingRebound.content[1]!.text!),changedHint,'binding 重绑后恢复完整待读明细');
  const codexSessionRebound=await codex.client.callTool({name:'receive_messages',arguments:{},_meta:{threadId:'root-2',sessionId:'root-2'}}) as {content:{type:string;text?:string}[]};
  assert.deepEqual(JSON.parse(codexSessionRebound.content[1]!.text!),changedHint,'session 重绑后恢复完整待读明细');
});
