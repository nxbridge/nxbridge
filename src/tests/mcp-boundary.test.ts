import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { serveMcp } from '../integration/mcp/server.js';
import { agyMcpLaunch, agyMcpServer, type AgyMcpIdentity } from '../integration/mcp/agy-session.js';
import { BrokerSession, listenBroker } from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import { RpcClient } from '../ipc/rpc.js';
import {atomicJson} from '../shared/files.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {generationFormat,processIdentity} from '../process/process.js';
import {CLI_PATH, PACKAGE_ROOT} from '../shared/package-location.js';
import type { Peer } from '../types.js';
import {CLAUDE_PARTNER_INSTRUCTIONS,CODEX_MCP_INSTRUCTIONS} from '../integration/instructions.js';
import { temporary } from './support/temporary.js';
import { assertRegisteredToolSchemas } from './support/tool-schemas.js';

function pause(){
  let resume!:()=>void,enter!:()=>void;
  const released=new Promise<void>(resolve=>{resume=resolve;});
  const entered=new Promise<void>(resolve=>{enter=resolve;});
  return{entered,resume,wait:()=>{enter();return released;}};
}
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
interface StartupControl {
  identity?:Promise<void>;
  beforeInitialize?:Promise<void>;
  connect?:()=>Promise<void>;
  beforeSend?:(method:string)=>void;
  request?:(method:string,beforeSend?:()=>void)=>Promise<void>|void;
}
async function mcp(t:TestContext,kind:Peer['kind'],options:{host?:'claude'|'codex';disabled?:boolean|'thread';enabled?:boolean;hookReceipt?:boolean;room?:boolean;pingTimeout?:boolean;toolError?:BridgeError;sendResult?:unknown;selectionError?:BridgeError;foreground?:boolean;form?:boolean;questionReceipt?:unknown;startup?:StartupControl}={}){
  const home=temporary(t),before={NXBRIDGE_HOME:process.env.NXBRIDGE_HOME,CODEX_HOME:process.env.CODEX_HOME,CLAUDE_CODE_MESSAGING_SOCKET:process.env.CLAUDE_CODE_MESSAGING_SOCKET};
  process.env.NXBRIDGE_HOME=home;process.env.CODEX_HOME=path.join(home,'codex');
  if(options.host==='claude')process.env.CLAUDE_CODE_MESSAGING_SOCKET=path.join(home,'test-inbox');
  t.after(()=>{for(const [key,value]of Object.entries(before))if(value===undefined)delete process.env[key];else process.env[key]=value;});
  const runtime={pid:process.pid,procStart:'boundary-native',appServer:!options.foreground,managedDaemon:false};
  if(options.disabled)atomicJson(path.join(home,'member-control.json'),{members:[{peerId:'root-member',host:'codex',sessionId:'root',windows:[{pid:runtime.pid,procStart:runtime.procStart,threadScoped:options.disabled==='thread'}]}]});
  const calls:{method:string;params:any}[]=[],connection=new BrokerSession(home),rpc=new RpcClient(()=>{},()=>{});
  let observed=()=>{};
  const initialized=options.foreground?new Promise<void>(resolve=>{observed=resolve;}):undefined;
  const connect=t.mock.method(connection,'connect',async()=>{if(options.startup?.connect)await options.startup.connect();return rpc;});
  t.mock.method(connection,'request',async(method:string,params:any,rpcOptions?:{beforeSend?:()=>void})=>{
    options.startup?.beforeSend?.(method);
    rpcOptions?.beforeSend?.();
    calls.push({method,params});
    if(options.startup?.request)await options.startup.request(method,rpcOptions?.beforeSend);
    if(method==='window.pending'&&typeof params.mcpForm==='boolean')observed();
    if(method==='mcp.register'||method==='register')return{id:'registered-member',kind,enabled:options.enabled??true};
    if(method==='ping'&&options.pingTimeout&&calls.filter(call=>call.method==='ping').length===1)throw new BridgeError('timeout','暂未响应');
    if(method==='ping'&&options.room)return{capabilities:{room:true,images:true}};
    if(method==='send'){
      if(options.toolError)throw options.toolError;
      return Object.hasOwn(options,'sendResult')?options.sendResult:{status:'queued',persisted:true,message_id:'accepted-message'};
    }
    if(method==='pair.selection.resolve'&&options.selectionError)throw options.selectionError;
    if(method==='question.user'){
      if(options.toolError)throw options.toolError;
      return options.questionReceipt;
    }
    if(method==='question.user.submit')return{request_id:params.request_id,status:'answered'};
    if(method==='hook.client.mcp')return{output:{hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'隐藏 hook 输出'}},...(options.hookReceipt?{receipt:'receipt-after-send'}:{})};
    return{ok:true};
  });
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  const claudeRuntime=async()=>({pid:process.pid,record:{sessionId:'root',cwd:home,procStart:runtime.procStart},
    native:{pid:process.pid,parentPid:process.ppid,name:'claude',startedAt:runtime.procStart}});
  const codexRuntime=options.startup?.identity?.then(()=>runtime)??Promise.resolve(runtime);
  const server=await serveMcp(options.host??'codex',{connection,transport:serverTransport,codexRuntime,claudeRuntime}),client=new Client({name:'boundary-test',version:'1'},{capabilities:options.form?{elicitation:{form:{}}}:{}});
  t.after(async()=>{await client.close();await server.close();rpc.close();});
  await options.startup?.beforeInitialize;
  await client.connect(clientTransport);
  if(!options.startup)await initialized;
  return{client,calls,connection,connect,initialized};
}

for(const form of [false,true])test('MCP 初始化后不等模型调用就上报前台窗口表单能力：'+form,async t=>{
  const pending=pause();
  const f=await mcp(t,'root',{foreground:true,form,startup:{beforeInitialize:pending.entered,
    request:method=>{if(method==='window.pending')return pending.wait();}}});
  assert.equal(f.calls.length,1,'握手不得并发覆盖首轮登记');
  pending.resume();await f.initialized;
  const registrations=f.calls.filter(call=>call.method==='window.pending');
  assert.equal(registrations.length,2);
  assert.equal(registrations[0]?.params.window.generationFormat,generationFormat);
  assert.equal(registrations[0]?.params.bridge.generationFormat,generationFormat);
  assert.equal(registrations[0]?.params.mcpForm,undefined,'初始化前不能把未知能力当作不支持');
  assert.equal(registrations[0]?.params.roomCapability,undefined);
  assert.equal(registrations.at(-1)?.params.mcpForm,form);
  assert.equal(registrations.at(-1)?.params.roomCapability,1);
  assert.equal(f.calls.some(call=>call.method==='mcp.register'),false,'不需要模型调用或会话登记才上报能力');
});

const roomSendArgs={message:'转发截图',to:['王工','nxbridge:agy'],in_reply_to:'74e8ab12',close_topic:true,image_refs:['#1']};
const roomSendMeta={threadId:'root',sessionId:'root','x-codex-turn-metadata':{turn_id:'native-turn'}};
const statusCall={name:'status',arguments:{},_meta:roomSendMeta};
const hiddenHook={name:'nxbridge_hook',arguments:{session_id:'root',hook_event_name:'PostToolUse'},_meta:roomSendMeta};
const sendCall={name:'send_message',arguments:{message:'首轮消息'},_meta:roomSendMeta};

test('停用安装的旧连接不轮询或上报自动 hook 错误，显式调用仍能诊断，重新启用后立即接收新事件',async t=>{
  let disabled=true;
  const f=await mcp(t,'root',{foreground:true,startup:{connect:async()=>{
    if(disabled)throw new BridgeError('uninstalled','安装已停用');
  }}});
  t.mock.timers.enable({apis:['setTimeout']});
  const reply=await f.client.callTool(hiddenHook);
  assert.notEqual(reply.isError,true);
  assert.deepEqual(reply.content,[{type:'text',text:'{}'}]);
  const status=await f.client.callTool(statusCall);
  assert.equal(status.isError,true);assert.match(JSON.stringify(status),/uninstalled/);
  const count=f.connect.mock.callCount();
  t.mock.timers.tick(30000);await flush();
  assert.equal(f.connect.mock.callCount(),count);
  assert.equal(f.calls.length,0);
  disabled=false;
  assert.notEqual((await f.client.callTool(hiddenHook)).isError,true);
  assert.deepEqual(f.calls.map(c=>c.method),['window.pending','hook.client.mcp']);
});

test('协调器启动退避时隐藏 hook 安静跳过，普通工具保留原因，恢复后只提交新事件',async t=>{
  let failure='broker_start_backoff';
  const f=await mcp(t,'root',{foreground:true,hookReceipt:true,startup:{connect:async()=>{
    if(failure)throw new BridgeError(failure,'协调器尚未启动');
  }}});
  t.mock.timers.enable({apis:['setTimeout']});
  const quiet=async()=>{
    const reply=await f.client.callTool(hiddenHook);
    assert.notEqual(reply.isError,true);
    assert.deepEqual(reply.content,[{type:'text',text:'{}'}]);
  };
  await quiet();
  const calls=f.connect.mock.callCount();
  await quiet();
  assert.equal(f.connect.mock.callCount(),calls,'退避期间不逐个工具尝试重连');
  const status=await f.client.callTool(statusCall);
  assert.equal(status.isError,true);assert.match(JSON.stringify(status),/broker_start_backoff/);
  failure='bootstrap_required';
  t.mock.timers.tick(5000);await flush();
  await quiet();
  const bootstrap=await f.client.callTool(statusCall);
  assert.equal(bootstrap.isError,true);assert.match(JSON.stringify(bootstrap),/nxbridge bootstrap/);
  failure='broker_legacy_unverified';
  t.mock.timers.tick(5000);await flush();
  await quiet();
  const send=await f.client.callTool(sendCall);
  assert.equal(send.isError,true);assert.match(JSON.stringify(send),/broker_legacy_unverified/);
  assert.equal(f.calls.length,0);
  failure='';
  t.mock.timers.tick(5000);await f.initialized;await flush();
  assert.deepEqual(f.calls.map(call=>call.method),['window.pending','ping']);
  const reply=await f.client.callTool({...hiddenHook,arguments:{...hiddenHook.arguments,tool_use_id:'new'}});
  assert.notEqual(reply.isError,true);await flush();
  assert.deepEqual(f.calls.slice(2).map(call=>call.method),['hook.client.mcp','hook.client.ack']);
  assert.equal(f.calls[2]?.params.input.tool_use_id,'new');
  assert.equal(f.calls[3]?.params.receipt,'receipt-after-send');
});

for(const phase of ['beforeSend','request','token'] as const)test('窗口登记只静默未提交的启动失败：'+phase,async t=>{
  const fail=(method:string)=>{if(method==='window.pending')throw new BridgeError('broker_start_failed','协调器启动失败');};
  const startup=phase==='token'?{connect:async()=>{throw new BridgeError('ipc_token_invalid','IPC 凭据无效');}}:{[phase]:fail};
  const f=await mcp(t,'root',{foreground:true,startup});
  const reply=await f.client.callTool(hiddenHook);
  if(phase==='beforeSend'){
    assert.notEqual(reply.isError,true);
    assert.deepEqual(reply.content,[{type:'text',text:'{}'}]);
  }else{
    assert.equal(reply.isError,true);
    assert.match(JSON.stringify(reply),phase==='token'?/ipc_token_invalid/:/broker_start_failed/);
  }
  assert.equal(f.calls.some(call=>call.method==='hook.client.mcp'||call.method==='hook.client.ack'),false);
});

for(const phase of ['connect','window.pending'])test('隐藏 hook 只静默建连截止，保留已发登记的未知结果：'+phase,async t=>{
  const gate=pause();
  const f=await mcp(t,'root',{foreground:true,startup:{beforeInitialize:gate.entered,
    connect:phase==='connect'?gate.wait:undefined,request:method=>{if(method===phase)return gate.wait();}}});
  t.mock.timers.enable({apis:['setTimeout']});
  const call=f.client.callTool(hiddenHook);
  await flush();t.mock.timers.tick(9000);await flush();
  const reply=await call;
  if(phase==='connect'){
    assert.notEqual(reply.isError,true);
    assert.deepEqual(reply.content,[{type:'text',text:'{}'}]);
  }else{
    assert.equal(reply.isError,true);assert.match(JSON.stringify(reply),/timeout/);
  }
  gate.resume();await f.initialized;await flush();
  assert.equal(f.calls.some(call=>call.method==='hook.client.mcp'||call.method==='hook.client.ack'),false);
});

test('Codex 立即发现完整清单，普通工具和隐藏 hook 共等身份及前台登记，断线重登保留能力',async t=>{
  const identity=pause(),pending=pause(),events:unknown[]=[],verified=channel('nxbridge.mcp.codex.identity');
  const onIdentity=(value:unknown)=>{events.push(value);};
  verified.subscribe(onIdentity);t.after(()=>{verified.unsubscribe(onIdentity);});
  const f=await mcp(t,'root',{foreground:true,form:true,startup:{identity:identity.wait(),
    request:method=>{if(method==='window.pending')return pending.wait();}}});
  let changes=0;
  f.client.setNotificationHandler(ToolListChangedNotificationSchema,()=>{changes++;});
  const early=await f.client.listTools();
  assert.ok(early.tools.some(tool=>tool.name==='send_message'));
  assert.equal(f.client.getServerCapabilities()?.tools?.listChanged,undefined);
  const status=f.client.callTool(statusCall),hook=f.client.callTool(hiddenHook);
  await flush();
  assert.equal(events.length,0);assert.equal(f.connect.mock.callCount(),0);assert.equal(f.calls.length,0);
  identity.resume();await pending.entered;
  assert.deepEqual(events,[undefined]);assert.deepEqual(f.calls.map(call=>call.method),['window.pending']);
  assert.equal(f.calls[0]?.params.mcpForm,true);assert.equal(f.calls[0]?.params.roomCapability,1);
  assert.deepEqual(await f.client.listTools(),early);
  pending.resume();
  for(const reply of await Promise.all([status,hook]))assert.notEqual(reply.isError,true);
  for(const name of ['window.pending','mcp.register','status','hook.client.mcp'])assert.equal(f.calls.filter(call=>call.method===name).length,1,name);
  const endpoint=f.calls.find(call=>call.method==='mcp.register')!.params.endpoint;
  assert.equal(endpoint.generationFormat,generationFormat);
  assert.equal(endpoint.bridge.generationFormat,generationFormat);
  t.mock.timers.enable({apis:['setTimeout']});
  f.connection.emit('disconnected');t.mock.timers.tick(1000);await flush();
  const windows=f.calls.filter(call=>call.method==='window.pending');
  assert.equal(windows.length,2);assert.deepEqual(windows[1]?.params,windows[0]?.params);
  assert.deepEqual(await f.client.listTools(),early);assert.equal(changes,0);assert.deepEqual(events,[undefined]);
});

test('Codex 延迟核验后发现本机已关闭，首轮调用与隐藏 hook 不得连接',async t=>{
  const identity=pause();
  const f=await mcp(t,'root',{foreground:true,disabled:true,startup:{identity:identity.wait()}});
  assert.ok((await f.client.listTools()).tools.length);
  const send=f.client.callTool(sendCall),hook=f.client.callTool(hiddenHook);
  await flush();identity.resume();
  assert.match(JSON.stringify(await send),/member_disabled/);
  assert.deepEqual((await hook).content,[{type:'text',text:'{}'}]);
  assert.equal(f.connect.mock.callCount(),0);assert.deepEqual(f.calls,[]);
});

test('前台登记途中断线，旧连接的成功结果不得放行工具，恢复后只登记新连接',async t=>{
  const identity=pause(),pending=pause();
  const f=await mcp(t,'root',{foreground:true,startup:{identity:identity.wait(),
    request:method=>{if(method==='window.pending')return pending.wait();}}});
  t.mock.timers.enable({apis:['setTimeout']});
  const send=f.client.callTool(sendCall),hook=f.client.callTool(hiddenHook);
  await flush();identity.resume();await pending.entered;
  f.connection.emit('disconnected');pending.resume();
  for(const reply of await Promise.all([send,hook])){
    assert.ok(reply.isError);assert.match(JSON.stringify(reply),/disconnected/);
  }
  assert.deepEqual(f.calls.map(call=>call.method),['window.pending']);
  t.mock.timers.tick(1000);await flush();
  assert.deepEqual(f.calls.map(call=>call.method),['window.pending','window.pending']);
  assert.equal(f.calls[1]?.params.mcpForm,false);assert.equal(f.calls[1]?.params.roomCapability,1);
  assert.notEqual((await f.client.callTool(statusCall)).isError,true);
  assert.ok(f.calls.some(call=>call.method==='status'));
  assert.equal(f.calls.some(call=>call.method==='send'||call.method==='hook.client.mcp'),false,'断线请求不重放');
});

for(const phase of ['mcp.register','ping'])test('Codex 在 '+phase+' 等待时重连，旧调用不能向新连接发信',async t=>{
  const gate=pause();
  const f=await mcp(t,'root',{foreground:true,startup:{request:method=>{if(method===phase)return gate.wait();}}});
  const send=f.client.callTool(sendCall);
  await gate.entered;f.connection.emit('disconnected');gate.resume();
  const reply=await send;
  assert.ok(reply.isError);assert.match(JSON.stringify(reply),/disconnected/);
  assert.equal(f.calls.some(call=>call.method==='send'),false);
  const after=f.calls.length;
  assert.notEqual((await f.client.callTool(statusCall)).isError,true);
  assert.deepEqual(f.calls.slice(after,after+2).map(call=>call.method),['window.pending','mcp.register']);
});

test('隐藏 hook 收到启动中后换代，不把旧事件重试到新连接',async t=>{
  const rejected=pause();
  const f=await mcp(t,'root',{foreground:true,startup:{request:async method=>{
    if(method==='hook.client.mcp'){
      await rejected.wait();
      throw new DeliveryError('starting','协调器正在启动',false);
    }
  }}});
  const hook=f.client.callTool(hiddenHook);
  await rejected.entered;rejected.resume();await flush();
  f.connection.emit('disconnected');
  const reply=await hook;
  assert.notEqual(reply.isError,true);
  assert.equal(f.calls.filter(call=>call.method==='hook.client.mcp').length,1);
  assert.equal(f.calls.some(call=>call.method==='hook.client.ack'),false);
});

test('共用 daemon 的关闭投影按工具和隐藏 hook 的本次线程重新检查',async t=>{
  const f=await mcp(t,'root',{disabled:'thread'});
  assert.match(JSON.stringify(await f.client.callTool(sendCall)),/member_disabled/);
  assert.deepEqual((await f.client.callTool(hiddenHook)).content,[{type:'text',text:'{}'}]);
  assert.equal(f.calls.length,0);
  const other={threadId:'other',sessionId:'other'};
  assert.notEqual((await f.client.callTool({...statusCall,_meta:other})).isError,true);
  assert.notEqual((await f.client.callTool({...hiddenHook,_meta:other,arguments:{...hiddenHook.arguments,session_id:'other'}})).isError,true);
  assert.ok(f.calls.some(call=>call.method==='hook.client.mcp'));
});

test('Codex 未通过启动核验时 hook 的总截止仍为九秒，普通工具独立超时，两者都不迟交',async t=>{
  const identity=pause(),f=await mcp(t,'root',{startup:{identity:identity.wait()}});
  t.mock.timers.enable({apis:['setTimeout']});
  const send=f.client.callTool(sendCall),hook=f.client.callTool(hiddenHook);
  const done:string[]=[];
  void hook.then(()=>done.push('hook'));void send.then(()=>done.push('send'));
  await flush();t.mock.timers.tick(8999);await flush();assert.deepEqual(done,[]);
  t.mock.timers.tick(1);await flush();assert.deepEqual(done,['hook']);
  const hookError=await hook;assert.ok(hookError.isError);assert.match(JSON.stringify(hookError),/timeout/);
  t.mock.timers.tick(6000);await flush();assert.deepEqual(done,['hook','send']);
  const sendError=await send;assert.ok(sendError.isError);assert.match(JSON.stringify(sendError),/timeout/);
  assert.equal(f.connect.mock.callCount(),0);
  identity.resume();await flush();
  assert.equal(f.calls.length,0,'迟到的核验只能恢复共享连接，不能重放请求或额外发起探测');
  assert.notEqual((await f.client.callTool(hiddenHook)).isError,true);
  assert.deepEqual(f.calls.map(call=>call.method),['hook.client.mcp']);
});

for(const phase of ['identity','connect','window.pending','mcp.register'] as const)test('Codex 关闭时停止 '+phase+' 的迟到操作',async t=>{
  const gate=pause(),afterHandshake=pause();
  let beforeSend:(()=>void)|undefined;
  const f=await mcp(t,'root',{foreground:true,startup:{
    identity:phase==='identity'?gate.wait():phase==='mcp.register'?afterHandshake.wait():undefined,
    beforeInitialize:phase==='window.pending'?gate.entered:undefined,connect:phase==='connect'?gate.wait:undefined,
    request:(method,guard)=>{if(method===phase){beforeSend=guard;return gate.wait();}},
  }});
  afterHandshake.resume();
  const pending=assert.rejects(f.client.callTool(sendCall),/closed/i);
  await gate.entered;await flush();await f.client.close();await pending;
  if(phase==='window.pending'||phase==='mcp.register'){assert.ok(beforeSend);assert.throws(beforeSend,BridgeError);}
  gate.resume();await flush();
  if(phase==='identity')assert.equal(f.connect.mock.callCount(),0);
  assert.deepEqual(f.calls.map(call=>call.method),phase==='mcp.register'?['window.pending','mcp.register']:phase==='window.pending'?['window.pending']:[]);
});

test('首次能力查询超时后重新读取，保留收件人且不转发未知工具字段',async t=>{
  const f=await mcp(t,'root',{room:true,pingTimeout:true});
  await f.client.callTool({name:'send_message',arguments:{message:'原文',to:'Claude',future:true,actor:{host:'fake'}},_meta:roomSendMeta});
  const sends=f.calls.filter(call=>call.method==='send');
  assert.equal(sends.length,1);
  assert.equal(sends[0]!.params.to,'Claude');
  assert.equal(sends[0]!.params.actor.host,'codex');
  assert.equal('future' in sends[0]!.params,false);
});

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

test('MCP 仅对有效的用户重提或撤回启用新协议，旧协调器拒绝时不会重发',async t=>{
  const f=await mcp(t,'root',{questionReceipt:{request_id:'new',status:'pending'}});
  const ask=(args:Record<string,unknown>)=>f.client.callTool({name:'ask',arguments:args,_meta:roomSendMeta});
  const target={audience:'user',replaces_request_id:'old'},questions=[{id:'choice',header:'任务',question:'请选择'}];
  for(const args of [{},target,{...target,questions,withdraw:true},{...target,questions,audience:'peer'},{withdraw:true,audience:'user'}])
    assert.ok((await ask(args)).isError);
  assert.equal(f.calls.some(c=>c.method==='question.user'||c.method==='question.peer'),false);
  await ask({...target,questions});
  await ask({...target,withdraw:true});
  const sent=f.calls.filter(c=>c.method==='question.user').map(c=>c.params);
  assert.deepEqual(sent.map(p=>[p.version,p.replaces_request_id,p.withdraw,!!p.questions]),[[2,'old',undefined,true],[2,'old',true,false]]);
  const old=await mcp(t,'root',{toolError:new BridgeError('invalid_arguments','不支持重提')});
  const refused=await old.client.callTool({name:'ask',arguments:{...target,questions},_meta:roomSendMeta});
  assert.match(JSON.stringify(refused),/new question instead/);
  assert.equal(old.calls.filter(c=>c.method==='question.user').length,1);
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

function useNamespace(t:TestContext,name?:string){
  const before=process.env.NXBRIDGE_MCP_NAMESPACE;
  if(name===undefined)delete process.env.NXBRIDGE_MCP_NAMESPACE;
  else process.env.NXBRIDGE_MCP_NAMESPACE=name;
  t.after(()=>{
    if(before===undefined)delete process.env.NXBRIDGE_MCP_NAMESPACE;
    else process.env.NXBRIDGE_MCP_NAMESPACE=before;
  });
}

test('旧缓存启动新版 MCP 没有声明服务名时沿用旧窗口的名称和取件路由',async t=>{
  useNamespace(t);
  const codex=await mcp(t,'root',{foreground:true});
  assert.equal(codex.client.getServerVersion()?.name,'claude');
  assert.equal(codex.calls.find(call=>call.method==='window.pending')?.params.mcpNamespace,'claude');
});

test('旧版 Codex 后台启动新版 MCP 仍按 claude 登记',async t=>{
  useNamespace(t);
  const daemon=await mcp(t,'root');
  await daemon.client.callTool({name:'status',arguments:{},_meta:roomSendMeta});
  assert.equal(daemon.calls.find(call=>call.method==='mcp.register')?.params.endpoint.mcpNamespace,'claude');
});

test('旧版 Claude 插件未传服务名时沿用 codex',async t=>{
  useNamespace(t);
  const claude=await mcp(t,'root',{host:'claude'});
  assert.equal(claude.client.getServerVersion()?.name,'codex');
});

test('Codex MCP 只给规则指引，不能用指引宣称采用中立规则',async t=>{
  useNamespace(t,'nxbridge');
  const f=await mcp(t,'root');
  assert.equal(f.client.getServerVersion()?.name,'nxbridge');
  assert.equal(f.client.getInstructions(),CODEX_MCP_INSTRUCTIONS);
  assert.ok(f.client.getInstructions()!.length<1000);
  await f.client.callTool({name:'status',arguments:{},_meta:roomSendMeta});
  const endpoint=f.calls.find(call=>call.method==='mcp.register')?.params.endpoint;
  assert.equal(endpoint?.mcpNamespace,'nxbridge');
  assert.equal(endpoint?.neutralRulesCapability,undefined);
  assert.equal(endpoint?.neutralRulesRevision,undefined);
});

test('Claude MCP 只给短指引，不重复 Mod 的全文或宣称采用规则',async t=>{
  useNamespace(t,'bridge');
  const f=await mcp(t,'root',{host:'claude'});
  assert.equal(f.client.getServerVersion()?.name,'bridge');
  assert.equal(f.client.getInstructions(),CLAUDE_PARTNER_INSTRUCTIONS);
  assert.ok(f.client.getInstructions()!.length<1000);
  assert.ok(f.calls.filter(call=>call.method==='register'||call.method==='mcp.register')
    .every(call=>call.params.endpoint.neutralRulesCapability===undefined));
});

test('Gemini 内联服务按启动选项报告工具发现，统计不可用也能列出工具',async t=>{
  const home=temporary(t),scope={roomId:'room',memberId:'member',membershipId:'membership'};
  const options=agyMcpServer('test-entry',home,scope,'isolated-token',process.execPath,true);
  const agyLaunch=agyMcpLaunch(Object.fromEntries(options.env.map(({name,value})=>[name,value])));
  const connection=new BrokerSession(home),rpc=new RpcClient(()=>{},()=>{}),reports:unknown[]=[];
  t.mock.method(connection,'connect',async()=>rpc);
  t.mock.method(connection,'request',async(method:string,params:unknown)=>{
    reports.push({method,params});throw Error('统计不可用');
  });
  const [transport,other]=InMemoryTransport.createLinkedPair();
  const server=await serveMcp('agy',{connection,transport,agyLaunch});
  const client=new Client({name:'discovery',version:'1'});
  t.after(async()=>{await client.close();await server.close();rpc.close();});
  await client.connect(other);
  assert.equal((await client.listTools()).tools.length,10);
  assert.deepEqual(reports,[{method:'agy.mcp.listed',params:{token:'isolated-token'}}]);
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
  assertRegisteredToolSchemas(tools,'agy MCP',true);
  const profile=tools.find(tool=>tool.name==='partner_profile')!;
  assert.ok(Object.hasOwn(profile.inputSchema.properties!,'service_tier'));
  assert.match(profile.description!,/service_tier: codex only/);
  assert.doesNotMatch(profile.description!,/config propose|partner skill/);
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
  assert.deepEqual(calls.find(call=>call.method==='status')?.params,{actor:identity.actor,model_view:true,provider_notes:true});
  const checkpoint={action:'set',path:path.join(home,'CURRENT.md')};
  assert.notEqual((await invoke('checkpoint',checkpoint)).isError,true);
  assert.deepEqual(calls.find(call=>call.method==='checkpoint')?.params,{actor:identity.actor,input:checkpoint});
  await invoke('send_message',{message:'待回复',to:'王工',reply_expected:true});
  assert.deepEqual(calls.find(call=>call.method==='send')?.params,{actor:identity.actor,message:'待回复',to:'王工',reply_expected:true});
  for(const {tool,method,args} of [
    {tool:'partner_profile',method:'partner.profile',args:{action:'get'}},
    {tool:'recover_partner',method:'partner.recover',args:{action:'preview'}},
    {tool:'recover_partner',method:'partner.recover',args:{action:'recover_turn',thread_id:'child',turn_id:'retrying',reason:'持续重试'}},
    {tool:'set_enabled',method:'member.switch',args:{enabled:false,user_requested:true}},
    {tool:'set_enabled',method:'member.switch',args:{enabled:true,user_requested:true}},
  ]){
    const input={...args,target_member_id:'另一个房间成员'};
    assert.notEqual((await invoke(tool,input)).isError,true);
    assert.deepEqual(calls.filter(call=>call.method===method).at(-1)?.params,{actor:identity.actor,...input});
  }
  const ask={to:'王工',questions:[{id:'q',header:'标题',question:'是否完成？'}]};
  assert.notEqual((await invoke('ask',{questions:ask.questions})).isError,true);
  assert.notEqual((await invoke('ask',ask)).isError,true);
  const asks=calls.filter(call=>call.method==='question.peer');
  assert.equal(asks.length,2);
  assert.equal(asks[0]?.params.to,undefined);
  assert.equal(asks[1]?.params.to,ask.to);
  assert.notEqual((await invoke('ask',{audience:'user',...ask})).isError,true);
  const human=calls.find(call=>call.method==='question.user')?.params;
  assert.equal(human.to,undefined);
  assert.equal(human.form_supported,false);
  assert.equal(human.version,1);
  assert.equal(calls.some(call=>call.method==='question.user.submit'),false);
  const escalation={request_id:'request',action:'needs_user',answers:{}};
  assert.notEqual((await invoke('answer_question',{...escalation,metadata:'扩展'})).isError,true);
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
      assert.equal(method,'status');assert.deepEqual(params,{actor,model_view:true,provider_notes:true});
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
  for(const {name} of tools.tools){
    const result=await client.callTool({name,arguments:{},_meta:scenario.meta}) as {isError?:boolean;content:{text:string}[]};
    assert.equal(result.isError,true,name);assert.equal(JSON.parse(result.content[0]!.text).code,scenario.code,name);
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
  assert.equal(calls[0]!.params.room_capability,1);
});

for(const host of ['codex','claude'] as const)test(host+' MCP 工具清单保留 partner 名称，声明完整类型并保留各自的档位支持',async t=>{
  const {client}=await mcp(t,'root',{host});
  const {tools}=await client.listTools();
  assertRegisteredToolSchemas(tools,host+' MCP');
  const common=['checkpoint','choose_partner','config','partner_profile','read_messages','receive_messages','recover_partner',
    'resolve_native_request','select_partner','send_message','set_enabled','status'];
  assert.deepEqual(tools.map(tool=>tool.name).sort(),host==='codex'?['answer_question','ask',...common]:common);
  for(const name of ['partner_profile','select_partner']){
    assert.equal(Object.hasOwn(tools.find(tool=>tool.name===name)!.inputSchema.properties!,'service_tier'),host==='claude');
  }
});

for(const host of ['codex','claude'] as const)test(host+' MCP 的 partner 工具将成员参数交给对应的协调器入口',async t=>{
  const {client,calls}=await mcp(t,'root',{host});
  const meta={...roomSendMeta,callId:'test-call'};
  for(const {name,method,args} of [
    {name:'partner_profile',method:'partner.profile',args:{target_member_id:'m2',action:'set',model:'chosen'}},
    {name:'recover_partner',method:'partner.recover',args:{target_member_id:'m2',action:'preview'}},
    {name:'choose_partner',method:'pair.code',args:{}},
  ] as const){
    const result=await client.callTool({name,arguments:args,_meta:meta});
    assert.notEqual(result.isError,true,name);
    const params=calls.filter(call=>call.method===method).map(call=>call.params);
    assert.equal(params.length,1,method);
    assert.equal(params[0].actor.host,host);
    assert.deepEqual(params[0],{actor:params[0].actor,...args});
  }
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
    'messages.read':{mcp_content:[{type:'text',text:'{"messages":[]}'},{type:'image',mimeType:'image/png',data:'AA=='}],mcp_hint:{pending_inbound:'当前摘要'}},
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
  const queried=codex.calls.filter(c=>c.method==='messages.pending-hint').length;
  const read=await codex.client.callTool({name:'read_messages',arguments:{message_ids:['message']},_meta:{threadId:'root',sessionId:'root'}}) as {content:{type:string;text?:string}[]};
  assert.equal(read.content[1]!.type,'image');
  assert.deepEqual(JSON.parse(read.content[2]!.text!),{pending_inbound:'当前摘要'});
  assert.equal(codex.calls.filter(c=>c.method==='messages.pending-hint').length,queried);
  currentHint={pending_inbound:'\\'.repeat(10*1024)};
  const oversize=await agy.client.callTool({name:'read_messages',arguments:{message_ids:['abc']}}) as {content:{type:string}[]};
  assert.deepEqual(oversize.content.map(item=>item.type),['text','image'],'未读摘要二次转义超过预留字节，只保留原始结果');
});
