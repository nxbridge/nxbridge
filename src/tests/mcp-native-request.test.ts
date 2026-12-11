import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {ElicitRequestSchema, type ElicitRequest, type ElicitResult} from '@modelcontextprotocol/sdk/types.js';
import {serveMcp} from '../integration/mcp/server.js';
import {BrokerSession} from '../ipc/ipc.js';
import {RpcClient} from '../ipc/rpc.js';
import {temporary} from './support/temporary.js';
import {BridgeError} from '../shared/errors.js';
import {resolveInlineQuestion} from '../integration/mcp/native-request.js';

const requestId='room-native-request',meta={threadId:'root',sessionId:'root'},message='后台成员请求权限';
const schema={type:'object',properties:{option:{type:'string',enum:['allow','reject'],enumNames:['允许','拒绝']}},required:['option']};
type FormHandler=(request:ElicitRequest)=>Promise<ElicitResult>|ElicitResult;

for(const reason of ['form_shape_unsupported','window_form_unavailable'] as const)test('内联表单不可显示时向原租约记录准确原因：'+reason,async()=>{
  const calls:{method:string;params:Record<string,unknown>}[]=[],invalid=reason==='form_shape_unsupported';
  const result=await resolveInlineQuestion({getClientCapabilities:()=>invalid?{elicitation:{form:{}}}:undefined,
    elicitInput:async()=>assert.fail('不可显示的表单不能请求用户输入')},
  {request_id:'inline-question',inline_form:{lease:'original-lease',expires_at:Date.now()+10000,message:'用户决定',reason_supported:true,requested_schema:invalid?{type:'array'}:schema}},
  async<T>(method:string,params:Record<string,unknown>)=>{calls.push({method,params});return{status:'cancelled'} as T;},
  {signal:new AbortController().signal});
  assert.deepEqual(calls,[{method:'question.user.submit',params:{request_id:'inline-question',lease:'original-lease',action:'cancel',reason}}]);
  assert.equal((result as {reason:string}).reason,reason);
});

test('新版 MCP 取消旧协调器的内联租约时省略不支持的原因字段，模型仍得到文字提问指引',async()=>{
  let submitted:Record<string,unknown>|undefined;
  const result=await resolveInlineQuestion({getClientCapabilities:()=>undefined,elicitInput:async()=>assert.fail('此窗口没有表单能力')},
    {request_id:'old-inline',inline_form:{lease:'old-lease',expires_at:Date.now()+10000,message:'用户决定',requested_schema:schema}},
    async<T>(method:string,params:Record<string,unknown>)=>{assert.equal(method,'question.user.submit');submitted=params;return{status:'cancelled'} as T;},
    {signal:new AbortController().signal}) as {reason:string;model_text:string};
  assert.deepEqual(submitted,{request_id:'old-inline',lease:'old-lease',action:'cancel'});
  assert.equal(result.reason,'window_form_unavailable');assert.match(result.model_text,/plain text/);
});

async function fixture(t:TestContext,handler?:FormHandler,remaining=10000,requestedSchema:unknown=schema){
  const home=temporary(t),previous=process.env.NXBRIDGE_HOME;
  process.env.NXBRIDGE_HOME=home;
  t.after(()=>{if(previous===undefined)delete process.env.NXBRIDGE_HOME;else process.env.NXBRIDGE_HOME=previous;});
  const connection=new BrokerSession(home),transportRpc=new RpcClient(()=>{},()=>{}),calls:{method:string;params:any}[]=[],registrations:any[]=[];
  let grant=0;
  t.mock.method(connection,'connect',async()=>transportRpc);
  t.mock.method(connection,'request',async(method:string,params:any)=>{
    if(method==='mcp.register'){registrations.push(params);return{id:'member',kind:'root'};}
    if(method==='launch.capture')return{};

    if(method==='messages.pending-hint')return{};
    calls.push({method,params});
    if(method==='native-user.claim'){
      if(params.request_id!==requestId)throw new BridgeError('native_request_expired','原生请求已经结束。');
      return{request_id:requestId,lease:'lease-'+ ++grant,kind:requestedSchema===schema?'permission':'form',
        expires_at:Date.now()+remaining,message,requested_schema:requestedSchema};
    }
    if(method==='native-user.answer')return{applied:true};
    if(method==='native-user.release')return{pending:true};
    throw Error('未知夹具方法 '+method);
  });
  const [local,remote]=InMemoryTransport.createLinkedPair();
  const server=await serveMcp('codex',{connection,transport:remote,codexRuntime:Promise.resolve({pid:process.pid,procStart:'fixture',appServer:true,managedDaemon:false})});
  const client=new Client({name:'native-form-test',version:'1'},{capabilities:handler?{elicitation:{form:{}}}:{}});
  if(handler)client.setRequestHandler(ElicitRequestSchema,handler);
  t.after(async()=>{await client.close();await server.close();transportRpc.close();});
  await client.connect(local);
  const invoke=(args:Record<string,unknown>={request_id:requestId})=>client.callTool({name:'resolve_native_request',arguments:args,_meta:meta});
  const read=async()=>{
    const result=await invoke() as {isError?:boolean;content:{text:string}[]};
    assert.notEqual(result.isError,true);
    return JSON.parse(result.content[0]!.text);
  };
  return{client,calls,registrations,invoke,read};
}

test('MCP 原生权限表单只接收用户结果，模型传入答案时既不开表单也不领取',async t=>{
  const seen:ElicitRequest[]=[];
  const f=await fixture(t,request=>{seen.push(request);return{action:'accept',content:{option:'reject'}};});
  const tool=(await f.client.listTools()).tools.find(tool=>tool.name==='resolve_native_request');
  assert.deepEqual(Object.keys(tool?.inputSchema.properties??{}),['request_id']);
  const fake=await f.invoke({request_id:requestId,action:'accept',content:{option:'allow'}});
  assert.equal(fake.isError,true);assert.equal(f.calls.length,0);assert.equal(seen.length,0);
  assert.deepEqual(await f.read(),{applied:true});
  assert.equal(f.registrations.at(-1)?.endpoint.mcpForm,true);
  assert.equal(seen[0]?.params.mode,'form');
  assert.equal(seen[0]?.params.message,message);
  assert.deepEqual(seen[0]?.params.mode==='form'&&seen[0].params.requestedSchema,schema);
  assert.deepEqual(f.calls.map(call=>call.method),['native-user.claim','native-user.answer']);
  assert.deepEqual(f.calls[1]?.params,{actor:f.calls[0]?.params.actor,request_id:requestId,lease:'lease-1',action:'accept',content:{option:'reject'}});
  assert.equal(f.calls[0]?.params.actor.memberId,'member');
});

test('MCP 原生表单保留用户选择的布尔值、数值和多选字段',async t=>{
  const form={type:'object',properties:{ready:{type:'boolean'},count:{type:'integer',minimum:0},
    tags:{type:'array',items:{type:'string',enum:['甲','乙']}}},required:['ready','count','tags']};
  const content={ready:false,count:0,tags:['乙']};
  const f=await fixture(t,request=>{
    assert.equal(request.params.mode,'form');
    assert.deepEqual(request.params.mode==='form'&&request.params.requestedSchema,form);
    return{action:'accept',content};
  },10000,form);
  assert.deepEqual(await f.read(),{applied:true});
  assert.deepEqual(f.calls[1]?.params.content,content);
});

for(const action of ['cancel','decline'] as const)test('MCP 表单返回 '+action+' 时仅释放租约',async t=>{
  const f=await fixture(t,()=>({action}));
  const pending=await f.read();
  assert.equal(pending.status,'pending');assert.equal(pending.reason,'form_dismissed');
  assert.deepEqual(f.calls.map(call=>call.method),['native-user.claim','native-user.release']);
  assert.deepEqual(f.calls[1]?.params,{actor:f.calls[0]?.params.actor,request_id:requestId,lease:'lease-1'});
});

test('MCP 过期的显示尝试释放租约，稍后的答复不能成为下一次表单的答案',async t=>{
  let finish:(result:ElicitResult)=>void=()=>{};
  let count=0;
  const f=await fixture(t,()=>++count===1?new Promise(resolve=>{finish=resolve;}):{action:'accept',content:{option:'reject'}},220);
  const pending=await f.read();
  assert.equal(pending.status,'pending');assert.equal(pending.reason,'form_timed_out');
  finish({action:'accept',content:{option:'allow'}});
  assert.deepEqual(await f.read(),{applied:true});
  assert.deepEqual(f.calls.map(call=>call.method),['native-user.claim','native-user.release','native-user.claim','native-user.answer']);
  assert.equal(f.calls[3]?.params.lease,'lease-2');
  assert.deepEqual(f.calls[3]?.params.content,{option:'reject'});
});

test('不支持原生表单的 MCP 客户端不会占用请求的显示租约',async t=>{
  const f=await fixture(t);
  const pending=await f.read();
  assert.equal(pending.status,'pending');assert.equal(pending.reason,'window_form_unavailable');
  assert.equal(f.registrations.at(-1)?.endpoint.mcpForm,false);
  assert.equal(f.calls.length,0);
});

test('请求在模型打开表单前已结束时，说明无需操作并且不显示表单',async t=>{
  const f=await fixture(t,()=>assert.fail('已经结束的请求不应再显示'));
  const result=await f.invoke({request_id:'ended'}) as {isError?:boolean;content:{text:string}[]};
  assert.notEqual(result.isError,true);
  const value=JSON.parse(result.content[0]!.text);
  assert.equal(value.status,'expired');assert.match(value.message,/already ended.*nothing to do/);
  assert.deepEqual(f.calls.map(call=>call.method),['native-user.claim']);
});
