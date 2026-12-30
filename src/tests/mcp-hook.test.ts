import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { McpHook } from '../integration/hooks/mcp-hook.js';
import { codexHookContext } from '../hosts/codex/codex-hook-context.js';
import { borrowHookFile, closeHookFiles, readCodexRolloutHeader } from '../hosts/codex/codex-rollout.js';
import { temporary } from './support/temporary.js';
import { DeliveryError } from '../shared/errors.js';
import {codexToolOutputReceipts,readCodexHistory} from '../hosts/codex/codex-history.js';
import {commandHookStart,hookClockMs,hookDeadline} from '../shared/time-budget.js';
import {mcpHookClientSchema} from '../broker/requests/contracts.js';
import {readBytesByFamily} from '../shared/workload.js';
import {readSessionProfile} from '../hosts/codex/codex-session-profile.js';

test('连接与重试时双向校时，MCP hook 保留事件时刻，共用单调截止并正常确认',async t=>{
  const started=Date.now(),receipts=new Map<string|number,string>();
  let wall=started,attempt=0,origin:number|undefined;
  t.mock.method(Date,'now',()=>wall);
  const hook=new McpHook({connect:async()=>{wall-=60000;},request:async(_method:string,raw:unknown)=>{
    const params=mcpHookClientSchema.parse(raw);
    assert.equal(params.started_at,started);
    assert.ok(params.elapsed_ms!==null&&params.elapsed_ms>=0&&params.elapsed_ms<9000);
    assert.ok(params.monotonic_start_ms!==undefined);
    origin??=params.monotonic_start_ms;
    assert.equal(params.monotonic_start_ms,origin);
    const left=hookDeadline(params.started_at,9000,origin)-performance.now();
    assert.ok(left>0&&left<=9000);
    if(++attempt===1){wall=started+60000;throw new DeliveryError('starting','尚未提交',false);}
    assert.ok(params.elapsed_ms>0&&left<9000);
    return{output:{ok:true},receipt:'receipt'};
  }} as any);
  t.after(()=>hook.close());
  assert.deepEqual(await hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},1,receipts),{ok:true});
  assert.equal(attempt,2);assert.equal(receipts.get(1),'receipt');
});

test('命令 hook 扣除继承的启动开销，时钟回拨不会重置已耗尽预算，未来起点仍受原截止约束',t=>{
  const start=performance.timeOrigin-2000,now=Date.now();
  const clock=t.mock.method(Date,'now',()=>now-60000);
  assert.ok(hookDeadline(start,1000,commandHookStart(start))<performance.now());
  clock.mock.mockImplementation(()=>now+60000);
  assert.ok(hookDeadline(now,1000,hookClockMs()+60000)<performance.now());
  assert.ok(hookDeadline(now,1000)<performance.now());
});

test('取图 hook 仅扣自家图片数据，保留有序文字、身份和房间回执，完整 IPC 未超限才提交',async t=>{
  const calls:any[]=[],hook=new McpHook({connect:async()=>{},request:async(_method:string,input:unknown)=>{
    calls.push(input);return{output:{}};
  }} as any);
  t.after(()=>hook.close());
  const event={session_id:'root',hook_event_name:'PostToolUse',turn_id:'turn',tool_use_id:'call',tool_name:'mcp__nxbridge__read_messages'};
  const packet={messages:[{message_id:'message'}],room_receipt:{id:'token',anchor:'message'}};
  const data=Buffer.alloc(5*1024*1024).toString('base64');
  const response=(data:string,extra={})=>({content:[{type:'text',text:JSON.stringify(packet)},
    {type:'image',mimeType:'image/png',data,...extra},{type:'text',text:JSON.stringify({notices:[{notice_id:'notice'}]})}]});
  const run=(input:unknown,threadId='root')=>hook.run(input,{threadId},1,new Map());
  for(const tool_name of ['mcp__nxbridge__read_messages','claude.receive_messages']){
    await run({...event,tool_name,tool_response:response(data)});
    const sent=calls.at(-1);
    assert.equal(sent.image_hook_projection,1);
    assert.deepEqual(sent.input,{...event,tool_name,tool_response:response('')});
    assert.deepEqual(codexToolOutputReceipts(sent.input.tool_response),[
      {messageId:'message',roomReceipt:packet.room_receipt},{messageId:'notice'}]);
  }
  const request={...event,tool_response:response(data)};
  const padding=8*1024*1024-Buffer.byteLength(JSON.stringify({...request,pad:''}));
  const exact={...request,pad:'x'.repeat(padding)};
  await run(exact);
  const reject={code:'input_too_large'};
  await assert.rejects(run({...exact,pad:exact.pad+'x'}),reject);
  await assert.rejects(run({...request,tool_name:'mcp__foreign__read_messages'}),reject);
  await assert.rejects(run({...request,tool_namespace:'foreign'}),reject);
  await assert.rejects(run(request,'child'),reject);
  await assert.rejects(run({...event,tool_response:response('A'.repeat(8*1024*1024))}),reject);
  await assert.rejects(run({...event,tool_response:response(data,{annotation:'字'.repeat(700000)})}),reject);

  const room=2*1024*1024-Buffer.byteLength(JSON.stringify({...event,tool_response:response(''),other:''}));
  await assert.rejects(run({...request,other:'x'.repeat(room)}),reject);
  assert.equal(calls.length,3);
  await run(event);
  assert.deepEqual(calls.at(-1).input,event);
});

test('协调器启动时只重试明确未提交的 hook，成功后按原回执确认',async t=>{
  let submissions=0;
  const connection={connect:async()=>{},request:async()=>{if(++submissions===1)throw new DeliveryError('starting','协调器正在恢复',false);return{output:{ok:true},receipt:'receipt'};}};
  const hook=new McpHook(connection as any,1000),receipts=new Map<string|number,string>();t.after(()=>hook.close());
  assert.deepEqual(await hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},1,receipts),{ok:true});
  assert.equal(submissions,2);assert.equal(receipts.get(1),'receipt');
});

test('协调器持续启动时有界等待后返回空结果，后续新 hook 仍可提交',async t=>{
  let starting=true,submissions=0;
  const connection={connect:async()=>{},request:async()=>{submissions++;if(starting)throw new DeliveryError('starting','协调器正在恢复',false);return{output:{ok:true}};}};
  const hook=new McpHook(connection as any,1000),receipts=new Map<string|number,string>(),input={session_id:'root',hook_event_name:'PostToolUse'};t.after(()=>hook.close());
  assert.deepEqual(await hook.run(input,{threadId:'root'},1,receipts),{});assert.equal(submissions,3);assert.equal(receipts.size,0);
  starting=false;assert.deepEqual(await hook.run(input,{threadId:'root'},2,receipts),{ok:true});assert.equal(submissions,4);
});

test('启动响应不确定时原样报错，剩余预算不够时不排入迟到的重试',async t=>{
  let submissions=0;
  const connection={connect:async()=>{},request:async()=>{submissions++;throw new DeliveryError('starting','结果不明',true);}};
  const hook=new McpHook(connection as any,1000),receipts=new Map<string|number,string>(),input={session_id:'root',hook_event_name:'PostToolUse'};t.after(()=>hook.close());
  await assert.rejects(hook.run(input,{threadId:'root'},1,receipts),{code:'starting',uncertain:true});assert.equal(submissions,1);
  connection.request=async()=>{submissions++;throw new DeliveryError('starting','明确未提交',false);};
  const short=new McpHook(connection as any,50);t.after(()=>short.close());
  assert.deepEqual(await short.run(input,{threadId:'root'},2,receipts),{});
  await new Promise(resolve=>setTimeout(resolve,120));assert.equal(submissions,2);assert.equal(receipts.size,0);
});

test('启动重试等待期间原生取消，不再提交后续请求',async t=>{
  let submissions=0;
  const cancelled=new AbortController(),connection={connect:async()=>{},request:async()=>{submissions++;setTimeout(()=>cancelled.abort(),10).unref();throw new DeliveryError('starting','明确未提交',false);}};
  const hook=new McpHook(connection as any,1000),receipts=new Map<string|number,string>();t.after(()=>hook.close());
  await assert.rejects(hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},1,receipts,cancelled.signal),{code:'cancelled'});
  await new Promise(resolve=>setTimeout(resolve,120));assert.equal(submissions,1);assert.equal(receipts.size,0);
});

test('MCP hook 每次核验当前 rollout，fork 独立且子代理不继承根身份',async t=>{
  const transcript=path.join(temporary(t),'rollout.jsonl'),input={session_id:'thread',hook_event_name:'PostToolUse',transcript_path:transcript};
  for(const extra of [{},{forked_from_id:'parent'},{parent_thread_id:'parent'},{source:{subagent:{thread_spawn:{parent_thread_id:'parent'}}}}]){
    writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id:'thread',...extra}})+'\n','utf8');
    const result=await codexHookContext(input,'thread',false);
    assert.equal(result.agent_id,'parent_thread_id'in extra||'source'in extra?'thread':undefined);
  }
  writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id:'foreign'}})+'\n','utf8');
  await assert.rejects(codexHookContext(input,'thread',true),{code:'unverified_identity'});
  await assert.rejects(codexHookContext({...input,transcript_path:null},'thread',false),{code:'unverified_identity'});
  assert.equal((await codexHookContext({...input,transcript_path:null},'thread',true)).agent_id,undefined);
  writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id:'child',parent_thread_id:'thread',source:{subagent:{thread_spawn:{parent_thread_id:'thread'}}}}})+'\n','utf8');
  assert.equal((await codexHookContext(input,'child',false)).agent_id,'child','原生子代理事件的 session_id 保留根线程');
  writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id:'child'}})+'\n','utf8');
  await assert.rejects(codexHookContext(input,'child',false),{code:'unverified_identity'});
});

test('首行长度仅控制预读，原地改写后按实际身份和完整行核验',async t=>{
  const file=path.join(temporary(t),'rollout.jsonl');
  t.after(closeHookFiles);
  const input={session_id:'root',hook_event_name:'PostToolUse',transcript_path:file};
  const check=()=>codexHookContext(input,'root',false);
  const replace=(id:string,size:number)=>writeFileSync(file,
    JSON.stringify({type:'session_meta',payload:{id,base_instructions:'文'.repeat(size)}})+'\n'+'{}\n'.repeat(24000));
  replace('root',100);
  await check();
  const before=readBytesByFamily.codexHeader;
  await check();
  assert.ok(readBytesByFamily.codexHeader-before<=32*1024);
  replace('root',35000);
  const [,history,profile]=await Promise.all([check(),readCodexHistory(file,'root'),readSessionProfile(file,'root')]);
  assert.equal(history.status,'supported');
  assert.equal(profile.verified,true);
  replace('fake',100);
  await assert.rejects(check(),{code:'unverified_identity'});
});

test('Windows 连续 hook 复用读句柄，轮换时重新核验且不打断并发读者',{skip:process.platform!=='win32'},async t=>{
  const file=path.join(temporary(t),'rollout.jsonl');
  t.after(closeHookFiles);
  const input={session_id:'root',hook_event_name:'PostToolUse',transcript_path:file};
  const header=(id:string)=>JSON.stringify({type:'session_meta',payload:{id}})+'\n';
  writeFileSync(file,header('root'));
  const opening=readCodexRolloutHeader(file,'root',Infinity,true);
  closeHookFiles();
  assert.ok(await opening);
  assert.equal(borrowHookFile(file),undefined,'清池前已开始的首次读取不能重新登记句柄');
  await codexHookContext(input,'root',false);
  const first=borrowHookFile(file);assert.ok(first);
  try{
    appendFileSync(file,'{}\n');
    await codexHookContext(input,'root',false);
    const next=borrowHookFile(file);assert.ok(next);
    try{assert.equal(next.handle,first.handle);}finally{next.release();}
    renameSync(file,file+'.old');
    writeFileSync(file,header('foreign'));
    await assert.rejects(codexHookContext(input,'root',true),{code:'unverified_identity'});
    assert.equal(borrowHookFile(file),undefined);
    assert.ok((await first.handle.stat()).isFile());
  }finally{first.release();}
  assert.equal(first.handle.fd,-1);
});

test('MCP hook 提交后总截止先到，结果标为未知且迟到回执不生效',async t=>{
  let finish!:(reply:unknown)=>void;
  const hook=new McpHook({connect:async()=>{},request:async(_method:string,_params:unknown,options:{beforeSend:()=>void})=>{
    options.beforeSend();
    return new Promise(resolve=>{finish=resolve;});
  }} as any,40);
  t.after(()=>hook.close());
  const receipts=new Map<string|number,string>();
  await assert.rejects(hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},1,receipts),
    {code:'timeout',uncertain:true});
  finish({receipt:'late'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(receipts.size,0);
});

test('MCP hook 截止覆盖连接，迟到连接不提交；故障后不重复等待或重放',async t=>{
  let release!:()=>void,calls=0;
  const connection={connect:()=>new Promise<void>(resolve=>{release=resolve;}),request:async()=>{calls++;return{output:{}};}};
  const hook=new McpHook(connection as any,25),receipts=new Map<string|number,string>(),input={session_id:'root',hook_event_name:'PostToolUse'};t.after(()=>hook.close());
  await assert.rejects(hook.run({...input,hook_event_name:'UserPromptSubmit'},{threadId:'root'},1,receipts),{code:'unverified_identity'});
  assert.deepEqual(await hook.run(input,{threadId:'root'},1,receipts),{});
  release();await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,0);
  assert.deepEqual(await hook.run(input,{threadId:'root'},2,receipts),{});assert.equal(calls,0);
});

test('MCP hook 提交后断连不重放，正常响应的回执独立确认',async t=>{
  const calls:{method:string;params:any}[]=[];let broken=false;
  const connection={connect:async()=>{},request:async(method:string,params:any,options:{beforeSend?:()=>void})=>{
    options.beforeSend?.();calls.push({method,params});
    if(broken)throw Object.assign(Error('断连'),{code:'disconnected'});
    return{output:{ok:true},receipt:'receipt'};
  }};
  const hook=new McpHook(connection as any),receipts=new Map<string|number,string>();t.after(()=>hook.close());
  assert.deepEqual(await hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},1,receipts,undefined,true),{ok:true});
  assert.equal(calls[0]!.params.mcp_form,true);
  assert.equal(receipts.get(1),'receipt');assert.equal(calls.length,1);assert.equal(calls[0]!.method,'hook.client.mcp');
  hook.acknowledge('receipt');await new Promise(resolve=>setImmediate(resolve));assert.equal(calls[1]!.method,'hook.client.ack');
  broken=true;await assert.rejects(hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},2,receipts),{code:'disconnected'});
  assert.deepEqual(await hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},3,receipts),{});assert.equal(calls.length,3);
});

test('复用连接在提交前中断，内部重连超过截止也不发送过期事件',async t=>{
  let beforeSend!:()=>void;
  const hook=new McpHook({connect:async()=>{},request:async(_method:string,_params:unknown,options:{beforeSend:()=>void})=>{
    beforeSend=options.beforeSend;return new Promise(()=>{});
  }} as any,40);
  t.after(()=>hook.close());
  assert.deepEqual(await hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},1,new Map()),{});
  assert.throws(beforeSend,{code:'timeout'});
});

test('内部重连时只跳过未提交的启动故障，写入后即使错误同名也不冒充成功',async t=>{
  const input={session_id:'root',hook_event_name:'PostToolUse'},receipts=new Map<string|number,string>();
  for(const [code,sent,uncertain] of [['broker_start_failed',false,false],['broker_start_pending',false,false],
    ['bootstrap_required',false,false],['bootstrap_required',true,false],['bootstrap_required',false,true],
    ['uninstalled',false,false],['uninstalled',true,false],['uninstalled',false,true],
    ['broker_legacy_unverified',false,false],['broker_start_backoff',true,false],['broker_start_failed',false,true]] as const){
    const hook=new McpHook({connect:async()=>{},request:async(_method:string,_params:unknown,options:{beforeSend:()=>void})=>{
      if(sent)options.beforeSend();
      throw new DeliveryError(code,'启动失败',uncertain);
    }} as any);
    t.after(()=>hook.close());
    const result=hook.run(input,{threadId:'root'},1,receipts);
    if(sent||uncertain)await assert.rejects(result,{code,uncertain});
    else assert.deepEqual(await result,{});
  }
  assert.equal(receipts.size,0);
});

test('MCP hook 后台探测协调器恢复，只提交新的调用',async t=>{
  let online=false,submissions=0,pings=0;
  const connection={connect:async()=>{if(!online)throw Object.assign(Error('协调器离线'),{code:'ECONNREFUSED'});},
    request:async(method:string,_params:unknown,options:{timeout:number})=>{
      if(method==='ping'){
        pings++;assert.ok(options.timeout>500);
        await new Promise(resolve=>setTimeout(resolve,650));return{};
      }
      submissions++;return{output:{ok:true}};
    }};
  const hook=new McpHook(connection as any),receipts=new Map<string|number,string>(),input={session_id:'root',hook_event_name:'PostToolUse'};t.after(()=>hook.close());
  assert.deepEqual(await hook.run(input,{threadId:'root'},1,receipts),{});
  online=true;
  assert.deepEqual(await hook.run(input,{threadId:'root'},2,receipts),{});
  await new Promise(resolve=>setTimeout(resolve,6000));
  assert.equal(pings,1);assert.equal(submissions,0);
  assert.deepEqual(await hook.run(input,{threadId:'root'},3,receipts),{ok:true});assert.equal(submissions,1);
});

test('交接拒收可静默，权限或身份错误、提交后状态不明均不隐藏',async t=>{
  for(const [code,uncertain,quiet] of [['handoff_retry',false,true],['stopping',false,true],['handoff_retry',true,false],
    ['unverified_identity',false,false],['ipc_token_invalid',false,false],['timeout',true,false]] as const){
    const hook=new McpHook({connect:async()=>{},request:async()=>{throw new DeliveryError(code,'故障',uncertain);}} as any);
    t.after(()=>hook.close());
    const result=hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},1,new Map());
    if(quiet)assert.deepEqual(await result,{});
    else await assert.rejects(result,{code,uncertain});
  }
});
