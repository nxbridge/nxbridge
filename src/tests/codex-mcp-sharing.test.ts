import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {BrokerSession} from '../ipc/ipc.js';
import {RpcClient,type RpcMessage} from '../ipc/rpc.js';
import {serveMcp} from '../integration/mcp/server.js';
import {temporary} from './support/temporary.js';

const prefix='io.modelcontextprotocol/';
const capability='codex/connection-lease';
const meta=(threadId:string,lease=threadId)=>({
  threadId,sessionId:threadId,callId:'call-'+threadId,'codex/connectionLease':lease,
  [prefix+'protocolVersion']:'2026-07-28',[prefix+'clientInfo']:{name:'codex-mcp-client',version:'1'},
  [prefix+'clientCapabilities']:{extensions:{[capability]:{}},elicitation:{form:{}}},
});
const question={name:'ask',arguments:{audience:'user',questions:[{id:'choice',header:'选择',question:'请选择'}]}};

async function sharedCodex(t:TestContext,leases=true){
  const home=temporary(t),rpc=new RpcClient(()=>{},()=>{}),connection=new BrokerSession(home,async()=>rpc);
  const calls:{method:string;params:any}[]=[];
  t.mock.method(connection,'request',async(method:string,params:any,options?:{beforeSend?:()=>void})=>{
    options?.beforeSend?.();
    calls.push({method,params});
    if(method==='mcp.register')return{id:params.sessionId,kind:params.sessionId==='child'?'subagent':'root'};
    if(method==='status')return{self_member_id:params.actor.memberId};
    if(method==='question.user')return{request_id:params.actor.memberId,status:'awaiting_user',inline_form:{
      lease:'broker-lease',expires_at:Date.now()+30000,message:'请选择',
      requested_schema:{type:'object',properties:{choice:{type:'string',enum:['甲','乙']}},required:['choice']}}};
    if(method==='question.user.submit')return{status:'answered',request_id:params.request_id};
    if(method==='hook.client.mcp')return{output:{},receipt:params.thread_id};
    return{};
  });
  const [client,wire]=InMemoryTransport.createLinkedPair();
  const server=await serveMcp('codex',{connection,transport:wire,codexRuntime:Promise.resolve({
    pid:process.pid,procStart:'shared',appServer:true,managedDaemon:false})});
  t.after(async()=>{await server.close();rpc.close();});
  const pending=new Map<number,(m:RpcMessage)=>void>(),unexpected:RpcMessage[]=[];
  let sequence=0;
  client.onmessage=message=>{
    const id='id'in message?message.id:undefined;
    const resolve=typeof id==='number'?pending.get(id):undefined;
    if(!resolve){unexpected.push(message);return;}
    pending.delete(id as number);resolve(message);
  };
  await client.start();
  const request=(method:string,params:Record<string,unknown>)=>new Promise<RpcMessage>((resolve,reject)=>{
    const id=sequence++;
    pending.set(id,resolve);
    void client.send({jsonrpc:'2.0',id,method,params}).catch(reject);
  });
  const discover=await request('server/discover',{_meta:leases?meta(''):{...meta(''),[prefix+'clientCapabilities']:{}}});
  assert.deepEqual(discover.result.supportedVersions,['2026-07-28']);
  assert.equal(!!discover.result.capabilities.extensions?.[capability],leases);
  const catalog=await request('tools/list',{_meta:meta('')});
  assert.equal(catalog.result.resultType,'complete');
  assert.ok(catalog.result.tools.some((tool:{name:string})=>tool.name==='status'));
  const open=async(leaseId:string)=>assert.equal((await request('codex/connection/open',{leaseId})).result.resultType,'complete');
  const release=(leaseId:string)=>request('codex/connection/release',{leaseId});
  const call=(thread:string,params:object,lease=thread)=>request('tools/call',{_meta:meta(thread,lease),...params});
  return{calls,call,open,release,unexpected,client};
}

test('共享连接按原生线程核验工具身份，卸载子代理不影响根会话和剩余回执',async t=>{
  const {calls,call,open,release,unexpected}=await sharedCodex(t);
  await Promise.all(['root','child'].map(open));
  const status={name:'status',arguments:{}};
  const [root,child,hook]=await Promise.all([call('root',status),call('child',status),
    call('child',{name:'nxbridge_hook',arguments:{session_id:'root',hook_event_name:'PostToolUse'}})]);
  assert.equal(JSON.parse(root.result.content[0].text).self_member_id,'root');
  assert.match(child.result.content[0].text,/subagent_denied/);
  assert.equal(hook.result.content[0].text,'{}');
  assert.deepEqual(calls.filter(c=>c.method==='hook.client.ack').map(c=>c.params.receipt),['child']);
  await release('child');
  assert.equal((await call('child',status)).error?.code,-32602);
  assert.equal((await call('root',status)).result.resultType,'complete');
  assert.deepEqual(calls.filter(c=>c.method==='status').map(c=>c.params.actor.memberId),['root','root']);
  assert.equal(calls.filter(c=>c.method==='launch.capture').length,1);
  await release('root');await open('root');
  await call('root',status);
  assert.equal(calls.filter(c=>c.method==='launch.capture').length,2,'新租约须重新登记启动环境');
  assert.deepEqual(unexpected,[]);
});

test('没有租约扩展的连接按每次调用的表单能力处理，普通回包不能代答',async t=>{
  const {calls,call,client,unexpected}=await sharedCodex(t,false);
  const info={...meta('root'),'codex/connectionLease':undefined};
  const disabled=await call('root',{...question,_meta:{...info,[prefix+'clientCapabilities']:{}}});
  assert.equal(JSON.parse(disabled.result.content[0].text).reason,'window_form_unavailable');
  const active=await call('root',{...question,_meta:info});
  assert.equal(active.result.resultType,'input_required');

  await client.send({jsonrpc:'2.0',id:active.id!,method:'tools/call',params:{_meta:info,name:'status',arguments:{}}});
  await client.send({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:active.id!}});
  await client.send({jsonrpc:'2.0',id:0,result:{action:'accept',content:{choice:'甲'}}});
  const key=Object.keys(active.result.inputRequests)[0]!;
  const completed=await call('root',{...question,_meta:info,requestState:active.result.requestState,
    inputResponses:{[key]:{action:'accept',content:{choice:'乙'}}}});
  assert.equal(completed.result.resultType,'complete');
  const submits=calls.filter(c=>c.method==='question.user.submit').map(c=>c.params);
  assert.deepEqual(submits.map(p=>[p.action,p.content]),[['cancel',undefined],['accept',{choice:'乙'}]]);
  assert.ok(!calls.some(c=>c.method==='status'));
  assert.deepEqual(unexpected,[]);
});

test('交错的原生表单只允许原调用续接一次，拒绝串线、重放及已卸载的会话',async t=>{
  const {calls,call,open,release,unexpected}=await sharedCodex(t);
  await Promise.all(['first','second'].map(open));
  const [first,second]=await Promise.all(['first','second'].map(id=>call(id,question)));
  assert.equal(first!.result.resultType,'input_required');
  const formKey=(reply:RpcMessage)=>Object.keys(reply.result.inputRequests)[0]!;
  assert.equal(first!.result.inputRequests[formKey(first!)].method,'elicitation/create');
  assert.notEqual(formKey(first!),formKey(second!));
  assert.doesNotMatch(JSON.stringify(first),/broker-lease/);
  const answer=(reply:RpcMessage)=>({...question,requestState:reply.result.requestState,
    inputResponses:{[formKey(reply)]:{action:'accept',content:{choice:'乙'}}}});
  const next=answer(first!);
  assert.equal((await call('second',next)).error?.code,-32602);
  assert.equal((await call('first',next,'second')).error?.code,-32602);
  assert.equal((await call('first',{...next,_meta:{...meta('first'),'x-codex-turn-metadata':{turn_id:'另一轮'}}})).error?.code,-32602);
  assert.equal((await call('first',{...next,arguments:{}})).error?.code,-32602);
  assert.equal((await call('first',{...next,inputResponses:answer(second!).inputResponses})).error?.code,-32602);
  await release('second');
  await open('second');
  assert.equal((await call('second',answer(second!))).error?.code,-32602);
  const result=await call('first',next);
  assert.equal(JSON.parse(result.result.content[0].text).status,'answered');
  assert.equal((await call('first',next)).error?.code,-32602);
  assert.equal(calls.filter(c=>c.method==='question.user').length,2);
  const submissions=calls.filter(c=>c.method==='question.user.submit').map(c=>c.params);
  assert.deepEqual(submissions.map(p=>[p.request_id,p.action,p.content]),[['second','cancel',undefined],['first','accept',{choice:'乙'}]]);
  assert.deepEqual(unexpected,[]);
});
