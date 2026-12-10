import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { listenBroker, connectBroker, brokerCall } from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import { codexIdentity } from '../integration/mcp/server.js';
import { modelError, MODEL_ERROR_FALLBACK } from '../integration/mcp/model-output.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import { RpcClient } from '../ipc/rpc.js';
import { temporary } from './support/temporary.js';
import {roomErrorText} from '../integration/room-copy.js';
import {modelRoomError} from '../integration/mcp/room-error.js';
import {claudeSendError} from '../integration/mcp/model-error.js';

test('回复错误区分 MCP 参数和 Claude 原生发信标记，保留传输反馈',()=>{
  for(const [code,mcp,claude] of [
    ['reply_body_required',/message with resolves or in_reply_to/,/nxbridge:<sender>#<id>.*\[resolves:<id>\]/],
    ['reply_recipient_required',/resolves in to/,/\[resolves:<id>\].*SendMessage address/],
    ['legacy_reply_use_resolves',/resolves without message/,/only \[resolves:<id>\] to nxbridge:/],
    ['resolution_address_reference',/Omit in_reply_to/,/without #id in the address/],
    ['required_responders_not_addressed',/required_responders.* in to/,/\[reply:<members>\].*SendMessage address/],
  ] as const){
    const error=new DeliveryError(code,'发送参数需要修改。',false);
    const api=modelError(error);
    assert.match(api.message,mcp);
    Object.assign(error,{model_message:api.message});
    const native=modelError(claudeSendError(error));
    assert.match(native.message,claude);
    assert.equal(native.code,code);
    assert.equal(native.uncertain,false);
    assert.equal(native.user_text,error.message);
  }
});

test('协调器持锁但持续未响应时给 AI 明确的本地修复路径，保持本次未提交',()=>{
  const result=modelError(new DeliveryError('broker_busy','原协调器未响应'));
  assert.equal(result.uncertain,false);assert.match(result.message,/this call not submitted/);
  assert.match(result.status_text!.en,/nxbridge repair/);assert.match(result.status_text!.zh,/AI/);
});

test('Zod 直接与 IPC 往返保留字段路径，身份缺失不归类为用户参数错误',async t=>{
  const schema=z.object({questions:z.array(z.object({id:z.string()}))}),input={questions:[{id:1}]};
  const checked=schema.safeParse(input);assert.equal(checked.success,false);if(checked.success)return;
  const direct=modelError(checked.error);assert.equal(direct.code,'invalid_arguments');assert.match(direct.message,/questions\.0\.id:/);assert.doesNotMatch(direct.message,/\n/);
  const home=temporary(t);await ensureHome(home);
  const server=await listenBroker(home,async()=>schema.parse(input));
  const client=await connectBroker(home);
  try{
    await assert.rejects(client.request('validate'),error=>{
      const remote=modelError(error);assert.equal(remote.code,direct.code);assert.equal(remote.message,direct.message);assert.equal(remote.uncertain,false);return true;
    });
  }finally{client.close();await server.close();}
  for(const meta of [{},{threadId:''},{threadId:1}])assert.throws(()=>codexIdentity(meta),error=>error instanceof BridgeError&&error.code==='unverified_identity');
});

test('RPC 断连、同步写失败和超时保留写入不确定性，已关闭连接可安全重试',async()=>{
  for(const mode of ['disconnect','throw','timeout'] as const){
    const rpc=new RpcClient(()=>{if(mode==='throw')throw Error('写入失败');},()=>{});
    const write=rpc.request('send',{}, {mutation:true,timeout:5}),read=rpc.request('status',{}, {timeout:5});
    if(mode==='disconnect')rpc.disconnected();
    await Promise.all([assert.rejects(write,error=>error instanceof DeliveryError&&error.uncertain),assert.rejects(read,error=>error instanceof DeliveryError&&!error.uncertain)]);rpc.close();
    await assert.rejects(rpc.request('send',{}, {mutation:true}),error=>error instanceof DeliveryError&&!error.uncertain);
  }
  for(const code of ['timeout','disconnected']){
    assert.match(modelError(new DeliveryError(code,'原文',true)).message,/outcome unknown.*resend may duplicate/);
    assert.match(modelError(new DeliveryError(code,'原文',false)).message,/no unconfirmed write; retry ok/);
  }
  assert.equal(modelError(new Error('原始错误')).message,MODEL_ERROR_FALLBACK);
  assert.equal(modelError(new BridgeError('unmapped','原始错误')).message,MODEL_ERROR_FALLBACK);
});

test('成功回执的同步观察早于后续通知和 Promise 续体，失败与迟到回执不冒充成功',async t=>{
  const order:string[]=[],rpc=new RpcClient(()=>{},()=>{});t.after(()=>rpc.close());
  rpc.on('notification',()=>order.push('notification'));
  const response=rpc.request('resume',{}, {onResponse:()=>{order.push('response');}}).then(()=>order.push('continuation'));
  rpc.receive({id:1,result:{}});rpc.receive({method:'unloaded'});
  assert.deepEqual(order,['response','notification']);await response;
  assert.deepEqual(order,['response','notification','continuation']);
  const failed=rpc.request('failed',{}, {onResponse:()=>assert.fail('错误回执不能触发成功观察')});
  rpc.receive({id:2,error:{code:'failed',message:'原生拒绝'}});await assert.rejects(failed,{code:'failed'});
  const late=rpc.request('late',{}, {timeout:5,onResponse:()=>assert.fail('迟到回执不能触发当前成功观察')});
  await assert.rejects(late,{code:'timeout'});rpc.receive({id:3,result:{}});
  const fault=new Error('观察失败'),observed=rpc.request('observed',{}, {onResponse:()=>{throw fault;}});
  rpc.receive({id:4,result:{}});await assert.rejects(observed,error=>error===fault);
});

test('成员关闭错误在直接与 IPC 路径均保留确切人工开启命令，模型提示保持英文',async t=>{
  const enable_command='nxbridge on codex --member disabled-member',error=Object.assign(new BridgeError('member_disabled','成员已关闭；用户可亲自执行 '+enable_command),{enable_command});
  const direct=modelError(error);assert.equal(direct.enable_command,enable_command);assert.ok(direct.message.includes(enable_command));assert.doesNotMatch(direct.message,/[\u4e00-\u9fff]|<host>|<id>/);
  const home=temporary(t);await ensureHome(home);const server=await listenBroker(home,async()=>{throw error;}),client=await connectBroker(home);
  try{await assert.rejects(client.request('send'),remote=>{const output=modelError(remote);assert.equal(output.message,direct.message);assert.equal(output.enable_command,enable_command);return true;});}
  finally{client.close();await server.close();}
});

test('hook 启动入口的 ping 共享总截止，不在已用完的预算后启动协调器',async t=>{
  const home=temporary(t);await ensureHome(home);const server=await listenBroker(home,async()=>new Promise(()=>{}));
  try{const began=performance.now();await assert.rejects(brokerCall('ping',{}, {home,deadline:performance.now()+100}),{code:'timeout'});assert.ok(performance.now()-began<1000);}finally{await server.close();}
});

test('房间的报错语境和中文原因跨 RPC 保留，原配对仍用配对提示',async t=>{
  const pair=modelError(new BridgeError('paused','已暂停'));
  assert.equal(pair.message,'pair paused');assert.equal(pair.user_text,undefined);
  const paused=modelRoomError(new BridgeError('paused','已暂停'),()=>true);
  assert.equal(modelRoomError(new BridgeError('storage_busy','存储不可读'),()=>assert.fail('存储故障不能再读账本')).code,'storage_busy');
  assert.match(modelRoomError(new BridgeError('room_required','两人配对不能结案')).message,/only in an already formed room/);
  assert.match(modelRoomError(new BridgeError('image_text_limit','配对图片正文太长')).message,/text too long.*images/);
  assert.equal(modelRoomError(new BridgeError('room_missing','旧配对记录丢失')).user_text,undefined);
  const params={name:'missing',members:['Claude (c)','Gemini (g)']};
  const member=Object.assign(new BridgeError('unknown_room_member','原始诊断'),{room_params:params});
  const expected=roomErrorText('unknown_room_member',params)!;
  const home=temporary(t);await ensureHome(home);
  const server=await listenBroker(home,async method=>{
    if(method==='paused')throw Object.assign(new BridgeError('paused','已暂停'),{model_message:paused.message,user_text:paused.user_text});
    const detail=modelRoomError(member);
    throw Object.assign(member,{model_message:detail.message,user_text:detail.user_text});
  }),client=await connectBroker(home);
  try{
    await assert.rejects(client.request('paused'),error=>{
      const result=modelError(error);assert.equal(result.message,paused.message);assert.equal(result.user_text,paused.user_text);return true;
    });
    await assert.rejects(client.request('member'),error=>{
      const result=modelError(error);assert.equal(result.message,expected.model);assert.equal(result.user_text,expected.user);
      assert.doesNotMatch(result.user_text!,/^未发送/);return true;
    });
  }finally{client.close();await server.close();}
});
