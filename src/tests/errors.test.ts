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
import {claudeSendError,modelToolError} from '../integration/mcp/model-error.js';

test('九类上下文冲突只合并模型出口，未证实回滚时不承诺未写入',async()=>{
  const mod=await import(new URL('../../plugins/claude/hooks/errors.js',import.meta.url).href);
  const codes=['selection_expired','session_changed','stale_context','context_changed','room_changed',
    'room_membership_changed','topic_changed','room_claim_changed','room_route_changed'];
  for(const code of codes){
    const error=new DeliveryError(code,'内部原因');
    const result=modelToolError(error);
    assert.equal(modelError(error).code,code);
    assert.equal(result.code,'context_changed');assert.equal(result.uncertain,true);
    assert.match(result.message,/may have partly applied/);
    assert.equal(mod.modelMessage(error),result.message);
  }
  const rolledBack=Object.assign(new DeliveryError('room_claim_changed','已回滚'),{operation:'room.pickup',phase:'enqueue'});
  const safe=modelToolError(rolledBack);
  assert.equal(safe.uncertain,false);assert.match(safe.message,/nothing was done/);
  assert.equal(mod.modelMessage(mod.processError(JSON.stringify(rolledBack))),safe.message);
  const uncertain=Object.assign(rolledBack,{uncertain:true});
  assert.match(modelToolError(uncertain,{requestId:'request-9'}).message,/Check request request-9/);
  assert.match(mod.modelMessage(uncertain),/may have partly applied/);
  assert.match(modelToolError(new BridgeError('session_changed','发送前'),{}).message,/nothing was done/);
  assert.equal(modelToolError(new BridgeError('topic_closed','已关闭')).code,'topic_closed');
});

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
  assert.equal(modelError(new BridgeError('unmapped','原始错误')).message,'unmapped: 原始错误');
  assert.doesNotMatch(modelError(new BridgeError('unmapped','Authorization: Bearer sk-secret-token-9999')).message,/sk-secret-token-9999/);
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

test('W2c 错误映射覆盖 recovery_unsupported、agy 开关提示与 broker_upgrade_pending 普通终端提示',()=>{
  const rec=modelError(new BridgeError('recovery_unsupported','Gemini 的连接由 nxbridge 自动恢复'));
  assert.match(rec.message,/action=preview.*Retry once only if offered.*incident_id and reason.*No recycle/);
  assert.doesNotMatch(rec.message,/unmapped nxbridge error/);
  const enable=modelError(new BridgeError('member_enable_human_required','需人工开启'));
  assert.match(enable.message,/user_requested=true.*nxbridge on <claude\|codex\|agy> --member/);
  const upgrade=modelError(new BridgeError('broker_upgrade_pending','升级尚未完成'));
  assert.doesNotMatch(upgrade.message,/AI may run nxbridge update|repair/);
  assert.match(upgrade.message,/ordinary terminal outside Claude\/Codex/);
  assert.match(upgrade.status_text?.zh??'',/普通终端窗口里重新运行 nxbridge update。$/);
  assert.doesNotMatch(upgrade.status_text?.zh??'',/repair/);
  assert.doesNotMatch(upgrade.status_text?.en??'',/repair/);
});

test('Phase 1: ZodError 转为单行中文参数提示（兼容 Zod 4 values），config 事故内联原因',async()=>{
  const {z}=await import('zod');
  const {describeError}=await import('../shared/errors.js');
  const {faultCause}=await import('../broker/health/runtime-incidents.js');
  let zodErr:unknown;
  try{z.enum(['claude','codex']).parse('gemini');}catch(err){zodErr=err;}
  const text=describeError(zodErr);
  assert.equal(text,'参数无效：只能是 claude / codex。');

  const zodText=(schema:z.ZodType,value:unknown)=>{try{schema.parse(value);}catch(err){return describeError(err);}return '';};
  assert.equal(zodText(z.object({target:z.string()}).strict(),{}),'参数无效：target 必须填写。');
  assert.equal(zodText(z.object({target:z.string()}).strict(),{target:1}),'参数无效：target 类型不对。');
  assert.equal(zodText(z.object({reason:z.string().min(1)}).strict(),{reason:''}),'参数无效：reason 不能为空。');
  assert.equal(zodText(z.object({reason:z.string().max(5)}).strict(),{reason:'123456'}),'参数无效：reason 最多 5 个字符。');
  assert.equal(zodText(z.object({id:z.string().uuid()}).strict(),{id:'x'}),'参数无效：id 格式不对。');
  assert.equal(zodText(z.object({}).strict(),{extra:1}),'参数无效：不认识的参数 extra。');
  assert.equal(zodText(z.string().refine(()=>false,'需要完整的确认行。'),'x'),'参数无效：需要完整的确认行。');
  assert.doesNotMatch(zodText(z.object({n:z.number().int().max(3)}).strict(),{n:9}),/[A-Za-z]{4,}/);
  assert.ok(!text.includes('\n'),`ZodError 不应输出多行 JSON：${text}`);
  const cfg=faultCause(new BridgeError('invalid_config','hosts.codex.binary 指向的文件不存在'));
  assert.match(cfg.action.text,/hosts\.codex\.binary.*修复后会自动重试/);
  assert.doesNotMatch(cfg.action.text,/nxbridge doctor/);
});

test('AI-guidance part 1: 可达错误码映射、仅 BridgeError 保原文、真实 status 透出 retire_command、房间拒绝 select_partner 与文案一致',async t=>{
  const {AI_GUIDANCE_TEXT_TABLE}=await import('../integration/mcp/model-error.js');
  const {PARTNER_PROFILE_TOOL}=await import('../broker/profiles/partner-profile.js');
  const {SETUP_HELP}=await import('../install/setup-arguments.js');
  const {HELP_BODY}=await import('../app/help.js');
  const {roomControlMember}=await import('../broker/member-control-target.js');
  const {Store}=await import('../storage/store.js');
  const {fixture}=await import('./support/broker-fixture.js');
  const {registration}=await import('./support/registration.js');
  const {readFileSync}=await import('node:fs');
  const modErrorsUrl=new URL('../../plugins/claude/hooks/errors.js',import.meta.url).href;
  const modErrors=await import(modErrorsUrl) as {modelMessage:(error:unknown)=>string;MODEL_ERROR_FALLBACK:string};


  for(const code of ['target_required','invalid_target','target_mismatch','profile_change_unsupported','incident_changed','restart_in_progress','foreground_active','user_terminal_required','open_unsupported','no_member_match','recovery_unsupported']){
    const mapped=modelError(new BridgeError(code,'中文详情'));
    assert.doesNotMatch(mapped.message,/unmapped nxbridge error/,code);
    assert.doesNotMatch(mapped.message,/[\u4e00-\u9fff]/,code);
  }
  assert.match(modelError(new BridgeError('target_required','多个成员')).message,/target_member_id/);
  assert.match(modelError(new BridgeError('broker_start_pending','启动竞争')).message,/broker.*nxbridge repair/i);
  assert.match(modelError(new BridgeError('restart_in_progress','成员重启')).message,/member/i);
  assert.match(modelError(new BridgeError('profile_change_unsupported','不支持')).message,/low\/medium\/high\/xhigh/);
  assert.doesNotMatch(modelError(new BridgeError('profile_change_unsupported','不支持')).message,/open claude/);
  assert.match(modelError(new BridgeError('user_terminal_required','交互终端')).message,/interactive terminal/);

  const osErr=Object.assign(new Error("ENOENT: no such file or directory, open 'C:\\Users\\example1\\file.txt'"),{code:'ENOENT'});
  assert.equal(modelError(osErr).message,MODEL_ERROR_FALLBACK);
  assert.equal(modelError(new BridgeError('socket_address_occupied','/tmp/secret.sock occupied')).message,MODEL_ERROR_FALLBACK);
  assert.equal(modelError(new BridgeError('ipc_token_invalid',"C:\\Users\\example1\\token invalid")).message,MODEL_ERROR_FALLBACK);

  assert.equal(modErrors.modelMessage(Object.assign(new Error("open /Users/example1/sock failed"),{code:'ENOENT'})),'call failed (ENOENT); tell user (originating window)');
  assert.equal(modErrors.modelMessage(new Error('无代码异常')),modErrors.MODEL_ERROR_FALLBACK);


  const store=new Store(':memory:');
  try{
    const c=store.register(registration('claude','c-only'));
    const x=store.register(registration('codex','x-only'));
    const room=store.rooms.create([c.id,x.id]);
    store.rooms.leave(room.id,x.id);
    let caught:unknown;
    try{roomControlMember(store,c,{},{otherOnly:true});}catch(error){caught=error;}
    assert.equal((caught as BridgeError)?.code,'no_member_match');
    const detail=modelRoomError(caught,()=>true);
    assert.doesNotMatch(detail.message,/pair-only command/);
    assert.match(detail.message,/no matching operable member/);
  }finally{store.close();}


  const disabled=modelError(new BridgeError('host_disabled','已关闭'));
  assert.match(disabled.message,/Claude\/Codex can propose.*\/nxbridge config pending.*confirm <code>/);
  assert.match(disabled.message,/nxbridge config set hosts\.<host>\.enabled true/);


  for(const [key,val] of Object.entries(AI_GUIDANCE_TEXT_TABLE)){
    const text=typeof val==='function'?(key==='agyNoProgressStalled'?(val as any)('Gemini',15):(val as any)('Gemini','agy')):val;
    assert.doesNotMatch(text,/[\u4e00-\u9fff]/,`AI_GUIDANCE_TEXT_TABLE.${key} 必须为英文`);
  }
  assert.match(AI_GUIDANCE_TEXT_TABLE.mcpChoosePartnerFallback,/nxbridge room form\|grow --member <id>/);
  assert.doesNotMatch(AI_GUIDANCE_TEXT_TABLE.mcpChoosePartnerFallback,/room invite/);
  assert.doesNotMatch(PARTNER_PROFILE_TOOL.description,/open claude/);
  assert.match(PARTNER_PROFILE_TOOL.description,/claude native bg: live change unsupported -> set profile when creating a new bg member \(Claude child effort is passed to its native host\)/);
  const pairingSrc=readFileSync(new URL('../../plugins/claude/hooks/pairing.js',import.meta.url),'utf8');
  assert.ok(pairingSrc.includes(AI_GUIDANCE_TEXT_TABLE.modChoosePartner),'pairing.js OPEN_SPEC 应与 AI_GUIDANCE_TEXT_TABLE.modChoosePartner 一致');
  assert.ok(pairingSrc.includes(AI_GUIDANCE_TEXT_TABLE.modSelectPartner),'pairing.js SPEC 应与 AI_GUIDANCE_TEXT_TABLE.modSelectPartner 一致');
  assert.ok(pairingSrc.includes(AI_GUIDANCE_TEXT_TABLE.modPartnerProfile),'pairing.js PROFILE_SPEC 应与 AI_GUIDANCE_TEXT_TABLE.modPartnerProfile 一致');


  const f=fixture(t);
  f.broker.enableRooms();
  const c1=f.store.register(registration('claude','c-r1'));
  const x1=f.store.register(registration('codex','x-r1'));
  const g1=f.store.register(registration('agy','g-r1'));
  const c2=f.store.register(registration('claude','c-r2'));
  const x2=f.store.register(registration('codex','x-r2'));
  f.store.updatePeer(x1.id,{owner:'nxbridge'});
  f.store.updatePeer(x2.id,{owner:'nxbridge'});
  const room1=f.store.rooms.create([c1.id,x1.id,g1.id]);
  const room2=f.store.rooms.create([c2.id,x2.id]);
  f.store.rooms.leave(room1.id,x1.id);
  f.store.rooms.leave(room2.id,x2.id);
  f.store.setSetting('processRetirements',{
    [x1.id]:{attempts:3,nextAt:Number.MAX_SAFE_INTEGER},
    [x2.id]:{attempts:3,nextAt:Number.MAX_SAFE_INTEGER},
  });
  const actorC1={host:'claude' as const,sessionId:'c-r1',memberId:c1.id,callId:'call-status'};
  const realModelStatus=await f.broker.dispatch('status',{actor:actorC1,model_view:true}) as any;
  assert.deepEqual(realModelStatus.retirements,[{member_id:x1.id,exhausted:true,retire_command:`nxbridge retire --member ${x1.id}`}]);

  await assert.rejects(f.broker.dispatch('pair.selection.commit',{actor:{...actorC1,callId:'call-sel'},selection_id:'sel-1',action:'cancel'}),error=>{
    assert.equal((error as BridgeError).code,'room_select_partner');
    assert.match((error as {model_message?:string}).model_message??'',/select_partner is pair-only/);
    assert.ok(((error as {model_message?:string}).model_message??'').includes(room1.id));
    assert.match((error as {user_text?:string}).user_text??'',/choose_partner.*nxbridge room --help/);
    return true;
  });

  f.store.updatePeer(c1.id,{owner:'nxbridge'});
  const profileOrigin=f.store.register(registration('codex','profile-origin'));
  f.store.rooms.join(room1.id,profileOrigin.id);
  await assert.rejects(f.broker.dispatch('partner.profile',{host:'claude',peer_id:c1.id,action:'set',model:'next'}),error=>{
    assert.equal((error as BridgeError).code,'profile_change_unsupported');
    assert.ok(((error as {model_message?:string}).model_message??'').includes(c1.id));
    assert.doesNotMatch((error as {model_message?:string}).model_message??'',/open claude/);
    const text=(error as {model_message?:string}).model_message??'';
    assert.ok(text.includes(`room leave --room ${room1.id} --member ${c1.id}`));
    assert.ok(text.includes(`retire --member ${c1.id}`));assert.ok(text.includes(`room grow --member ${profileOrigin.id} --model claude=<model>`));
    assert.match(text,/NEW session without the old context/);
    return true;
  });


  assert.match(HELP_BODY,/已离开房间或解除配对的后台成员 ID/);
  assert.match(SETUP_HELP,/--from <publish 目录>.*不会联网下载/);
  assert.match(SETUP_HELP,/不带 --from 直接运行 update/);
});
