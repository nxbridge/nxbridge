import test from 'node:test';
import assert from 'node:assert/strict';
import {mod} from '../integration/mod/mod-control.js';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fixture as brokerFixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { formatQuestion } from '../integration/mcp/presentation.js';
import { ASK_TOOL, codexView, claudeView, questionResult } from '../integration/mcp/questions.js';
import {QUESTION_ROUTING_INSTRUCTIONS} from '../integration/instructions.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {QUESTION_POLL_HOLD_MS} from '../shared/question-poll-budget.js';

const cx={host:'codex' as const,sessionId:'x',callId:'ask'},cc={host:'claude' as const,sessionId:'c',callId:'answer'};
const questions=[{id:'format',header:'格式',question:'输出哪种格式？',options:[{label:'摘要 (Recommended)',description:'结论'},{label:'完整, 详细',description:'过程'}]}];
const claudeQuestions=Array.from({length:4},(_,i)=>({header:'第'+i+'题',question:'问题'+i,options:[{label:'甲, 乙',description:'组合',preview:'中文预览'},{label:'丙',description:'单项'}],multiSelect:true}));

function fixture(...args:Parameters<typeof brokerFixture>){
  const f=brokerFixture(...args),endpoint=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...endpoint,nativeSession:{interactive:true}});
  return f;
}

test('两成员提问核对显式回答方，不把错误地址静默交给当前搭档',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);
  const outside=f.store.register(registration('claude','房间外会话'));
  for(const to of [outside.id,'all','op'])await assert.rejects(f.broker.dispatch('question.create',{actor:cx,to,questions}),{code:'unknown_room_member'});
  await assert.rejects(f.broker.dispatch('question.create',{actor:cx,to:f.x.id,questions}),{code:'room_respondent_required'});
  assert.equal(f.store.questions().length,0);
  const made=await f.broker.dispatch('question.create',{actor:cx,to:f.c.id,questions}) as {request_id:string};
  assert.equal(f.store.question(made.request_id).to,f.c.id);
  assert.equal((await f.broker.dispatch('question.create',{actor:cx,to:f.c.name,questions}) as {request_id:string}).request_id,made.request_id);
});

test('问题通知按秒展示，控制结果和实际截止时间保留毫秒',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-07T08:00:00.982Z')});
  const {broker,store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const created=broker.questions.create(pair,x,cx,{questions}),id=String(created.request_id),question=store.question(id);
  assert.equal(created.expires_at,'2026-12-07T08:10:00.982Z');
  assert.equal(JSON.parse(store.message(question.messageId).body).expires_at,'2026-12-07T08:10:00Z');
  assert.deepEqual(broker.questions.create(pair,x,cx,{questions}),created);
  assert.equal(store.messages().length,1);
  const result=await broker.dispatch('question.answer',{actor:cc,input:{request_id:id,answers:{'输出哪种格式？':'摘要 (Recommended)'},rationale:'只需要结论。'}}) as any;
  assert.equal(result.expires_at,created.expires_at);
  assert.equal(store.question(id).expiresAt,Date.parse(String(created.expires_at)));
  const notification=store.messages().find(message=>message.inReplyTo===question.messageId)!;
  assert.equal(JSON.parse(notification.body).expires_at,'2026-12-07T08:10:00Z');
});

test('旧协调器已保存的同一上下文重投沿用原正文，新上下文才使用秒级格式',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-07T08:00:00.982Z')});
  const {broker,store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const created=broker.questions.create(pair,x,cx,{questions}),question=store.question(String(created.request_id));
  const rotation={id:'rotation',peerId:c.id,pairId:pair.id,oldSessionId:c.sessionId!,sessionId:c.sessionId!,oldEpoch:'before',epoch:'same',reason:'reset' as const,at:Date.now(),unanswered:[],uncertain:[]};
  const legacyBody=JSON.stringify({type:'nxbridge.question',request_id:question.id,questions:question.items,expires_at:created.expires_at,instruction:'legacy question instructions'});
  store.transition(question.messageId,'expired','旧协调器已切换上下文');
  const legacy=store.accept(pair,x,legacyBody,'question-reoffer:'+question.id+':same');
  question.messageId=legacy.id;question.respondentEpoch='same';store.saveQuestion(question);
  broker.questions.rotate(rotation);
  assert.equal(store.question(question.id).messageId,legacy.id);
  assert.equal(store.message(legacy.id).body,legacyBody);
  broker.questions.rotate({...rotation,id:'next-rotation',epoch:'next'});
  const next=store.message(store.question(question.id).messageId);
  assert.notEqual(next.id,legacy.id);
  assert.equal(JSON.parse(next.body).expires_at,'2026-12-07T08:10:00Z');
  assert.equal(store.question(question.id).expiresAt,Date.parse(String(created.expires_at)));
});

test('旧协调器的终态回执在重试、取消和启动恢复后沿用原通知，不再按同一键重新提交',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-07T08:00:00.982Z')});
  const {broker,store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const made=broker.questions.create(pair,x,cx,{questions}),q=store.question(String(made.request_id));
  const input={request_id:q.id,action:'answer' as const,answers:{'输出哪种格式？':'摘要 (Recommended)'},rationale:'旧协调器已经作答。'};
  q.status='answered';q.answers={format:{answers:['摘要 (Recommended)']}};q.rationale=input.rationale;q.source={kind:'partner',host:'claude'};
  const receipt=questionResult(q),legacyBody=JSON.stringify({type:'nxbridge.question_result',...receipt});
  q.submissions={[JSON.stringify([cc.sessionId,null,cc.callId])]:{input,receipt}};
  const legacy=store.transaction(()=>{store.saveQuestion(q);return store.accept(pair,c,legacyBody,'question-result:'+q.id,q.messageId);});
  const count=store.messages().length;
  broker.questions.recover();
  assert.deepEqual(await broker.dispatch('question.answer',{actor:cc,input}),receipt);
  assert.deepEqual(await broker.dispatch('question.cancel',{actor:cx,request_id:q.id}),receipt);
  assert.deepEqual(broker.questions.create(pair,x,cx,{questions}),receipt);
  await assert.rejects(broker.dispatch('question.answer',{actor:{...cc,callId:'late'},input}),{code:'question_expired'});
  assert.equal(store.messages().length,count);assert.equal(store.message(legacy.id).body,legacyBody);
});

test('成员关闭后到期的问题保留正常长轮询，重新开启后按原期限结算',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const created=broker.questions.create(store.currentPair()!,x,cx,{questions}),id=created.request_id as string;
  store.updatePeer(c.id,{enabled:false});t.mock.timers.tick(600001);
  let finished=false;const waiting=broker.questions.wait(x,id).then(value=>{finished=true;return value;});
  t.mock.timers.tick(QUESTION_POLL_HOLD_MS-1);await Promise.resolve();assert.equal(finished,false);
  t.mock.timers.tick(1);assert.equal((await waiting).status,'pending');
  assert.equal(store.question(id).status,'pending');
  store.updatePeer(c.id,{enabled:true});assert.equal((await broker.questions.wait(x,id)).status,'timed_out');
});

test('转回用户的旧问题在原截止时间结束路由，不推断答案或重复通知',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});const f=fixture(t);f.store.pair(f.c.id,f.x.id);
  const created=await f.broker.dispatch('question.create',{actor:cx,questions:[{id:'text',header:'文本',question:'用户输入什么？'}]}) as any;
  await f.broker.dispatch('question.answer',{actor:cc,input:{request_id:created.request_id,action:'ask_user'}});
  assert.equal(f.store.question(created.request_id).status,'needs_user');const count=f.store.messages().length;
  t.mock.timers.tick(600001);f.broker.questions.sweep();f.broker.questions.sweep();
  const ended=f.store.question(created.request_id);assert.equal(ended.status,'timed_out');assert.equal(ended.terminalReason,'user_routing_timed_out');assert.equal(ended.answers,undefined);assert.equal(f.store.messages().length,count);assert.equal(f.store.pairFor(f.x.id)?.paused,false);
});

test('Codex 提交立即返回 pending，控制答案保持 label、来源与一次性通知',async t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const created:any=await broker.dispatch('question.create',{actor:cx,questions});
  assert.equal(created.status,'pending');assert.equal(Date.parse(created.expires_at)-store.question(created.request_id).createdAt,600000);
  const q=store.question(created.request_id);assert.equal(q.items[0]?.isOther,true);
  const answer={request_id:q.id,answers:{'输出哪种格式？':'摘要 (Recommended)'},rationale:'只需要结论。'};
  const result=await broker.dispatch('question.answer',{actor:cc,input:answer});
  assert.equal(store.question(q.id).status,'answered');assert.deepEqual(store.question(q.id).source,{kind:'partner',host:'claude'});
  assert.deepEqual(await broker.dispatch('question.answer',{actor:cc,input:answer}),result);
  const notices=store.messages().filter(m=>m.inReplyTo===q.messageId);assert.equal(notices.length,1);
  const data=JSON.parse(notices[0]!.body);assert.deepEqual(data.answers,{format:{answers:['摘要 (Recommended)']}});assert.equal(data.rationale,answer.rationale);
  await assert.rejects(broker.dispatch('question.answer',{actor:{...cc,callId:'late'},input:answer}),/已经结束/);
  assert.ok(ASK_TOOL.description.includes(QUESTION_ROUTING_INSTRUCTIONS));
});

test('Claude 四题、多选、preview 完整转发，Codex 回答不拆逗号',async t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const message:any=broker.send({actor:cx,message:'这是搭档任务'});
  const created:any=await broker.dispatch('question.create',{actor:{...cc,callId:'ask'},questions:claudeQuestions,task_message_id:message.message_id,turn_id:'turn',tool_use_id:'call'});
  const q=store.question(created.request_id);assert.equal(q.items.length,4);assert.equal(q.items[3]!.options![0]!.preview,'中文预览');assert.equal(q.items[3]!.multiSelect,true);
  assert.equal(codexView(q)[0]!.options![0]!.preview,'中文预览');assert.equal(codexView(q)[0]!.multiSelect,true);
  const status:any=await broker.dispatch('status',{actor:cx,model_view:true});
  assert.equal(status.questions[0].role,'respondent');assert.equal(status.questions[0].questions[0].multiSelect,true);assert.equal(status.questions[0].questions[0].options[0].preview,'中文预览');
  const answers=Object.fromEntries(q.items.map(item=>[item.id,{answers:['甲, 乙','丙']}]));
  const waiting=broker.dispatch('question.wait',{actor:cc,request_id:q.id});
  await broker.dispatch('question.answer',{actor:{...cx,callId:'answer'},input:{request_id:q.id,questions:codexView(q),answers,rationale:'选择两项。'}});
  const result:any=await waiting;assert.equal(result.status,'answered');assert.equal(result.answers['问题3'],'甲, 乙, 丙');assert.deepEqual(store.question(q.id).answers?.q4?.answers,['甲, 乙','丙']);
  assert.match(formatQuestion(store.question(q.id)),/中文预览/);
});

test('挂起时拒绝反问、错误回答方、缺题和伪造用户来源',async t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const created:any=await broker.dispatch('question.create',{actor:cx,questions});
  const q=store.question(created.request_id);
  await assert.rejects(broker.dispatch('question.create',{actor:{...cx,callId:'second'},questions}),/先用 answer_question/);
  await assert.rejects(broker.dispatch('question.answer',{actor:cx,input:{request_id:q.id,answers:{},rationale:'x'}}),/只有本次回答方/);
  await assert.rejects(broker.dispatch('question.answer',{actor:cc,input:{request_id:q.id,answers:{},rationale:'x'}}),/完整覆盖/);
  await assert.rejects(broker.dispatch('question.answer_user',{actor:cc,input:{request_id:q.id,answers:{'输出哪种格式？':'摘要'},rationale:'x'}}),{code:'obsolete_form'});
  await assert.rejects(broker.dispatch('question.answer',{actor:cc,input:{request_id:q.id,answers:{'输出哪种格式？':'摘要'},source:'user',rationale:'x'}}));
  assert.equal(store.question(q.id).status,'pending');
});

test('可选问题回显不阻断答案，题目与选项仍使用保存的快照',async t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const made:any=await broker.dispatch('question.create',{actor:cx,questions:[{...questions[0]!,isOther:false}]});
  const q=store.question(made.request_id),echo=[{question:'回显中的其他问题',options:[]}];
  await assert.rejects(broker.dispatch('question.answer',{actor:cc,input:{request_id:q.id,questions:echo,answers:{'回显中的其他问题':'摘要 (Recommended)'},rationale:'x'}}),{code:'incomplete_answer'});
  await assert.rejects(broker.dispatch('question.answer',{actor:cc,input:{request_id:q.id,questions:echo,answers:{'输出哪种格式？':'回显中的选项'},rationale:'x'}}),{code:'invalid_choice'});
  const answer={request_id:q.id,questions:echo,answers:{'输出哪种格式？':'摘要 (Recommended)'},rationale:'根据原始问题回答。'};
  const result:any=await broker.dispatch('question.answer',{actor:cc,input:answer});
  assert.equal(result.status,'answered');assert.deepEqual(store.question(q.id).answers,{format:{answers:['摘要 (Recommended)']}});
  const count=store.messages().length;
  assert.deepEqual(await broker.dispatch('question.answer',{actor:cc,input:{...answer,questions:[]}}),result);assert.equal(store.messages().length,count);
  const saved=store.question(q.id),submission=Object.values(saved.submissions!)[0]!;
  submission.input={...submission.input as object,questions:q.items};store.saveQuestion(saved);
  assert.deepEqual(await broker.dispatch('question.answer',{actor:cc,input:{...answer,questions:[]}}),result);assert.equal(store.messages().length,count);
});

test('受控 Claude 原生升级之后才能标用户来源，无选项题明确交回用户路径',async t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const created:any=await broker.dispatch('question.create',{actor:cx,questions});
  const receipt:any=await broker.dispatch('question.answer',{actor:cc,input:{request_id:created.request_id,action:'ask_user'}});
  assert.equal(receipt.status,'awaiting_user');assert.deepEqual(receipt.questions,claudeView(store.question(created.request_id)));
  assert.equal((await broker.dispatch('question.answer',{actor:cc,input:{request_id:created.request_id,action:'ask_user'}}) as any).replayed,true);
  await assert.rejects(broker.dispatch('question.answer',{actor:{...cc,callId:'repeat-upgrade'},input:{request_id:created.request_id,action:'ask_user'}}),/不能重复弹表单/);
  await assert.rejects(broker.dispatch('question.answer',{actor:{...cc,callId:'model'},input:{request_id:created.request_id,answers:{'输出哪种格式？':'摘要'},rationale:'x'}}),/正在等待/);
  const user:any=await broker.dispatch('question.answer_user',{actor:{...cc,callId:'user'},form_lease:receipt.form_lease,input:{request_id:created.request_id,answers:{'输出哪种格式？':'完整, 详细'},rationale:'用户原生回答。'}});
  assert.deepEqual(user.answers,{format:{answers:['完整, 详细']}});assert.equal(user.source.kind,'user_via_claude');
  const replay:any=await broker.dispatch('question.answer',{actor:cc,input:{request_id:created.request_id,action:'ask_user'}});
  assert.equal(replay.status,'answered');assert.deepEqual(replay.answers,user.answers);assert.equal(replay.replayed,true);
  assert.equal(store.question(created.request_id).source?.kind,'user_via_claude');
  const free:any=await broker.dispatch('question.create',{actor:{...cx,callId:'free'},questions:[{id:'text',header:'说明',question:'补充什么？'}]});
  const fallback:any=await broker.dispatch('question.answer',{actor:cc,input:{request_id:free.request_id,action:'ask_user'}});assert.equal(fallback.status,'needs_user');
  assert.match(fallback.message,/2-4 options/);
});

test('问答入口复用 Mod 的完整原生观察与轮次上下文',async t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const created:any=await broker.dispatch('question.create',{actor:cx,questions}),endpoint=store.endpoint(c.id)!;
  const record={sessionId:c.sessionId!,cwd:c.cwd,procStart:endpoint.procStart!},native={pid:endpoint.pid!,parentPid:1,name:'claude',startedAt:endpoint.procStart!};
  const facts={nativeAutoMode:{observedAt:1,unavailable:{at:1,tool:'Agent'}},nativeBackground:{tasks:1,crons:2,observedAt:2},nativeHealth:{turnId:'form-turn',state:'ready',tools:[],lastEventAt:3,lastProgressAt:3},nativeSession:{transcriptPath:'fixture-transcript',interactive:true}};
  const response:any=await mod({operation:'question-answer',sessionId:c.sessionId,inbox:endpoint.address,contextStart:false,turnId:'form-turn',...facts,input:{request_id:created.request_id,action:'ask_user'}},{home:broker.home,configHome:broker.home,identity:{pid:native.pid,record,native},request:((method:string,params:unknown)=>broker.dispatch(method,params)) as any});
  assert.equal(response.value.status,'awaiting_user');assert.equal(store.question(created.request_id).formTurnId,'form-turn');
  const current=store.endpoint(c.id)!;assert.deepEqual(current.nativeAutoMode,facts.nativeAutoMode);assert.deepEqual(current.nativeBackground,facts.nativeBackground);assert.deepEqual(current.nativeSession,facts.nativeSession);assert.deepEqual(current.nativeHealth,{...facts.nativeHealth,source:'native-mod'});
});

test('Mod 的表单取消入口把渲染失败原因原样交给协调器',async t=>{
  const {broker,store,c}=fixture(t),endpoint=store.endpoint(c.id)!;
  const record={sessionId:c.sessionId!,cwd:c.cwd,procStart:endpoint.procStart!},
    native={pid:endpoint.pid!,parentPid:1,name:'claude',startedAt:endpoint.procStart!};
  for(const reason of ['form_shape_unsupported','window_form_unavailable']){
    const calls:Record<string,unknown>[]=[];
    await mod({operation:'question-user_submit',sessionId:c.sessionId,inbox:endpoint.address,contextStart:false,
      request_id:'inline-question',lease:'original-lease',action:'cancel',reason},
    {home:broker.home,configHome:broker.home,identity:{pid:native.pid,record,native},request:(async(method:string,params:any)=>{
      if(method==='question.user.submit'){calls.push(params);return{status:'cancelled',reason};}
      return broker.dispatch(method,params);
    }) as any});
    assert.equal(calls.length,1);assert.equal(calls[0]!.reason,reason);assert.equal(calls[0]!.lease,'original-lease');
  }
});

test('取消轮次只结束该轮发起的问题或持有同轮、同租约的原生表单',async t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const created:any=await broker.dispatch('question.create',{actor:cx,questions,turn_id:'origin-turn'});
  const form:any=await broker.dispatch('question.answer',{actor:{...cc,turnId:'form-turn'},input:{request_id:created.request_id,action:'ask_user'}});
  for(const input of [{turn_id:'old-turn'},{form_lease:'old-lease'},{}]){
    await broker.dispatch('question.cancel_turn',{actor:cc,...input});assert.equal(store.question(created.request_id).status,'awaiting_user');
  }
  await broker.dispatch('question.cancel_turn',{actor:cc,turn_id:'form-turn'});assert.equal(store.question(created.request_id).status,'cancelled');
  const next:any=await broker.dispatch('question.create',{actor:{...cx,callId:'next-question'},questions,turn_id:'next-origin'});
  const nextForm:any=await broker.dispatch('question.answer',{actor:{...cc,callId:'next-form',turnId:'next-form-turn'},input:{request_id:next.request_id,action:'ask_user'}});
  await broker.dispatch('question.cancel_turn',{actor:cc,form_lease:form.form_lease});assert.equal(store.question(next.request_id).status,'awaiting_user');
  await broker.dispatch('question.cancel_turn',{actor:cx,turn_id:'origin-turn'});assert.equal(store.question(next.request_id).status,'awaiting_user');
  await broker.dispatch('question.cancel_turn',{actor:cc,form_lease:nextForm.form_lease});assert.equal(store.question(next.request_id).status,'cancelled');
  const last:any=await broker.dispatch('question.create',{actor:{...cx,callId:'last-question'},questions,turn_id:'last-origin'});
  await broker.dispatch('question.cancel_turn',{actor:cx,turn_id:'last-origin'});assert.equal(store.question(last.request_id).status,'cancelled');
});

test('无 Mod 立即结束提问，同代次已观测答题支持不被 MCP 覆盖，新代次重新探测',async t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const endpoint=store.endpoint(c.id)!;
  const register=(support:boolean,epoch=endpoint.epoch)=>store.register(registration('claude','c',{endpoint:{...endpoint,epoch,questionSupport:support}}));
  register(false);
  const absent:any=await broker.dispatch('question.create',{actor:cx,questions});assert.equal(absent.status,'needs_user');assert.equal(store.questions(true).length,0);assert.equal(store.question(absent.request_id).fallback,'mod_unavailable');
  assert.match(absent.message,/answer tool unavailable.*reload\/enable/);assert.doesNotMatch(absent.message,/2-4 options/);
  const status:any=await broker.dispatch('status',{actor:cx,model_view:true});assert.equal(status.questions[0].status,'needs_user');assert.equal(status.questions[0].questions,undefined);
  store.register(registration('claude','c',{endpoint}));assert.equal(store.endpoint(c.id)!.questionSupport,false);
  register(true);register(false);assert.equal(store.endpoint(c.id)!.questionSupport,true);
  const pending:any=await broker.dispatch('question.create',{actor:{...cx,callId:'supported'},questions});assert.equal(pending.status,'pending');
  await broker.dispatch('question.cancel',{actor:cx,request_id:pending.request_id});
  register(false,'next-process');assert.equal(store.endpoint(c.id)!.questionSupport,false);
  const restarted:any=await broker.dispatch('question.create',{actor:{...cx,callId:'unsupported-new'},questions});assert.equal(restarted.status,'needs_user');
});

test('到期、重启、换配对和取消释放等待，旧问题不再投递',async t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  const create=async(callId:string)=>(await broker.dispatch('question.create',{actor:{...cx,callId},questions}) as any).request_id;
  const expired=await create('expire');const q=store.question(expired);q.expiresAt=Date.now()-1;store.saveQuestion(q);broker.questions.sweep();
  assert.equal(store.question(expired).status,'timed_out');assert.notEqual(store.message(q.messageId).state,'accepted');
  const restarted=await create('restart');broker.questions.recover();assert.equal(store.question(restarted).status,'expired');
  const cancelled=await create('cancel');const waiting=broker.dispatch('question.wait',{actor:cx,request_id:cancelled});await broker.dispatch('question.cancel',{actor:cx,request_id:cancelled});assert.equal((await waiting as any).status,'cancelled');
  const replaced=await create('replace');const other=store.register(registration('claude','other'));await broker.dispatch('pair',{claude:other.id,codex:x.id,replace:true});broker.questions.sweep();assert.equal(store.question(replaced).status,'cancelled');
});

test('嵌套事务中问题和通知一起回滚；重复问题与未知来源不入库',async t=>{
  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);
  assert.throws(()=>store.transaction(()=>{broker.questions.create(store.currentPair()!,x,cx,{questions});throw new Error('回滚');}),/回滚/);
  assert.equal(store.questions().length,0);assert.equal(store.messages().length,0);
  await assert.rejects(broker.dispatch('question.create',{actor:cc,questions:claudeQuestions}),/缺少可核验/);
  await assert.rejects(broker.dispatch('question.create',{actor:cx,questions:[questions[0],questions[0]]}),/不能重复/);
  assert.equal(store.questions().length,0);
});

test('问题仅传一份 canonical，预览和多选保留，双方接受原样回显',async t=>{
  const {store,broker,c,x}=fixture(t);store.pair(c.id,x.id);
  const origin=broker.send({actor:cx,message:'任务'}) as any;
  const made:any=await broker.dispatch('question.create',{actor:cc,questions:claudeQuestions,task_message_id:origin.message_id});
  const q=store.question(made.request_id),notice=JSON.parse(store.message(q.messageId).body);
  assert.deepEqual(notice.questions,q.items);assert.equal(notice.question_details,undefined);assert.equal(notice.questions[0].options[0].preview,'中文预览');assert.equal(notice.questions[0].multiSelect,true);
  await broker.dispatch('question.answer',{actor:cx,input:{request_id:q.id,questions:notice.questions,answers:Object.fromEntries(q.items.map(item=>[item.id,{answers:['丙']} ])),rationale:'原始理由'}});
  const next:any=await broker.dispatch('question.create',{actor:{...cx,callId:'new'},questions});
  const saved=store.question(next.request_id);
  const result:any=await broker.dispatch('question.answer',{actor:{...cc,callId:'echo'},input:{request_id:saved.id,questions:saved.items,answers:{[questions[0]!.question]:'摘要 (Recommended)'},rationale:'原始理由'}});assert.equal(result.status,'answered');
});

test('Claude 来源关联需要宿主 origin 和实际 append，忙时来信不改用户 turn',async()=>{
  const {TurnSources}=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/questions.js')).href);
  const sources=new TurnSources(),id='01234567-abcd';
  sources.submit({origin:{kind:'composer'},text:'用户任务'});sources.start({turnId:'human'});
  sources.submit({origin:{kind:'peer'},turnId:'human',text:'[nxbridge message_id='+id+']'});sources.append(id,'row');assert.equal(sources.source(),undefined);
  sources.clear();sources.submit({origin:{kind:'peer'},text:'[nxbridge message_id='+id+']'});sources.append(id,'row');sources.start({turnId:'partner'});assert.equal(sources.source(),id);assert.equal(sources.source('child'),undefined);
  sources.clear();sources.submit({origin:{kind:'composer'},text:'[nxbridge message_id='+id+']'});sources.append(id,'fake');sources.start({turnId:'fake'});assert.equal(sources.source(),undefined);
  sources.clear();sources.submit({origin:{kind:'peer'},text:'[nxbridge message_id='+id+']'});sources.start({turnId:'before-append'});assert.equal(sources.source(),undefined);sources.append(id,'row');assert.equal(sources.source(),id);
  sources.append(id,undefined);assert.equal(sources.source(),undefined,'后续追加缺少宿主 UUID 时不能沿用旧来源');
});
