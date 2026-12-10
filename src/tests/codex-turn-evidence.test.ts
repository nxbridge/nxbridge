import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,renameSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {readCodexRoomHookEvidence,readCodexTurnEvidence} from '../hosts/codex/codex-turn-evidence.js';
import {temporary} from './support/temporary.js';
import {codexRoomHookFingerprint,codexRoomHookFrame} from '../shared/codex-room-hook-frame.js';

const session='native-session',base=Date.parse('2026-11-23T12:00:00.000Z');
const row=(n:number,payload:unknown,type='response_item',metadata?:unknown)=>({timestamp:new Date(base+n).toISOString(),type,payload,metadata});
const event=(n:number,type:string,turn_id:string,extra:object={})=>row(n,{type,turn_id,...extra},'event_msg');
const start=(n:number,turnId:string,trigger?:string)=>event(n,'task_started',turnId,{turn_attribution:{turn_id:turnId,turn_trigger:trigger}});
const end=(n:number,turn_id:string,extra:object={})=>event(n,'task_complete',turn_id,extra);
const item=(n:number,turnId:string,value:object)=>event(n,'item_completed',turnId,{thread_id:session,item:value});
const nativeInput=(n:number,turnId:string,client_id?:string)=>item(n,turnId,{type:'UserMessage',id:`user-${n}`,client_id});
const rawInput=(n:number,turnId:string,content_item_kinds=['user.text'])=>row(n,{type:'message',role:'user',content:[{type:'input_text',text:'同样的原生输入'}],internal_chat_message_metadata_passthrough:{turn_id:turnId,content_item_kinds}});
const answer=(n:number,turnId:string,text='最终回复')=>item(n,turnId,{type:'AgentMessage',phase:'final_answer',id:`answer-${n}`,content:[{type:'Text',text}]});

function fixture(t:TestContext,sessionId=session){
  const file=path.join(temporary(t),'history.jsonl');
  const meta={type:'session_meta',payload:{id:sessionId}};
  writeFileSync(file,JSON.stringify(meta)+'\n','utf8');
  const append=(...rows:unknown[])=>appendFileSync(file,rows.map(value=>JSON.stringify(value)+'\n').join(''),'utf8');
  const read=()=>readCodexTurnEvidence(file,sessionId);
  return{file,meta,append,read};
}

test('PostToolUse 原文只由后续同轮采样证明，普通工具正文、压缩及回滚不能冒充',async t=>{
  const f=fixture(t),turn='hook-native-turn',anchor=randomUUID(),token={id:randomUUID(),anchor};
  const frame=codexRoomHookFrame({room_id:randomUUID(),room_receipt:token,
    messages:[{message_id:anchor}]});
  const carrier=(n:number,turn_id=turn,provenance:object={type:'tool'},kind='hooks.additional_context',metadata:object={})=>row(n,{
    type:'message',role:'developer',id:'hook-item',content:[{type:'input_text',text:'本地通知\n\n'+frame}],
    internal_chat_message_metadata_passthrough:{turn_id,content_item_kinds:[kind],content_item_metadata:[{provenance}]},
  },'response_item',{history_sequence:n,sampled_through_sequence:1,...metadata});
  const sample=(n:number,sampled:number,turn_id=turn,type='function_call')=>row(n,{
    type,name:'lookup',call_id:'call-'+n,internal_chat_message_metadata_passthrough:{turn_id},
  },'response_item',{history_sequence:n,sampled_through_sequence:sampled});

  f.append(start(1,turn),sample(3,1),carrier(4,turn,{type:'tool'},'tool.result'),carrier(5,turn,{type:'user'}),
    carrier(6,turn,{type:'tool'},'hooks.additional_context',{client_authored:true}),sample(8,7));
  assert.equal((await f.read()).roomHooks,undefined);
  f.append(carrier(9),sample(10,8),sample(11,10,'other'),row(12,{type:'function_call_output',output:frame},'response_item',
    {history_sequence:12,sampled_through_sequence:11}));
  assert.equal((await f.read()).roomHooks,undefined);
  f.append(row(13,{},'compacted'),sample(15,14));
  assert.equal((await f.read()).roomHooks,undefined);
  f.append(carrier(16),sample(18,17,turn,'tool_search_call'));
  const proved=(await f.read()).roomHooks;
  assert.equal(proved?.length,1);
  assert.deepEqual(proved?.map(proof=>[proof.token,proof.fingerprint,proof.turnId,proof.carrier,proof.historySequence,proof.sampledThroughSequence]),
    [[token,codexRoomHookFingerprint(frame),turn,'mcp',16,17]]);
  f.append(row(19,{},'compacted'),end(20,turn));
  assert.deepEqual((await f.read()).roomHooks,proved);
  f.append(event(21,'thread_rolled_back',turn));
  assert.equal((await f.read()).roomHooks,undefined);
});

function hookRows(n:number,turnId:string,tokenId=randomUUID(),source:object={type:'tool'}){
  const anchor=randomUUID(),token={id:tokenId,anchor},roomId=randomUUID(),messageIds=[anchor,randomUUID()];
  const frame=codexRoomHookFrame({room_id:roomId,room_receipt:token,messages:messageIds.map(message_id=>({message_id}))});
  const hook=row(n,{type:'message',role:'developer',id:'hook-'+n,content:[{type:'input_text',text:frame}],
    internal_chat_message_metadata_passthrough:{turn_id:turnId,content_item_kinds:['hooks.additional_context'],content_item_metadata:[{provenance:source}]}},
  'response_item',{history_sequence:n});
  const sample=(seq:number,sampled=n,scope=turnId)=>row(seq,{type:'reasoning',internal_chat_message_metadata_passthrough:{turn_id:scope}},
    'response_item',{history_sequence:seq,sampled_through_sequence:sampled});
  return{hook,sample,token,roomId,messageIds,fingerprint:codexRoomHookFingerprint(frame)};
}

test('全量钩子核对越过尾部窗口并保留已采样的领件，轮次和压缩不影响已核验回执',async t=>{
  const f=fixture(t),early=hookRows(2,'early'),other=hookRows(4,'early'),late=hookRows(92,'late',undefined,{type:'harness',hook:true});
  const tokens=new Set([late.token.id,early.token.id,randomUUID()]);
  f.append(start(1,'early'),early.hook,early.sample(3),other.hook,other.sample(5),end(6,'early'));
  const pad=JSON.stringify(row(8,{type:'function_call_output',output:'x'.repeat(128*1024)}))+'\n';
  appendFileSync(f.file,pad.repeat(72),'utf8');
  for(let i=0;i<10;i++)f.append(start(10+2*i,'next-'+i),end(11+2*i,'next-'+i));
  f.append(row(90,{},'compacted'),start(91,'late'),late.hook,late.sample(93),end(94,'late'));
  t.mock.method(performance,'now',()=>0);

  const tail=await f.read();
  assert.equal(tail.caughtUp,true);
  assert.deepEqual(tail.roomHooks?.map(frame=>frame.token),[late.token]);
  const first=await readCodexRoomHookEvidence(f.file,session,tokens);
  assert.equal(first.caughtUp,false);
  assert.equal(first.bytesRead,8*1024*1024);
  assert.deepEqual(first.roomHooks.map(frame=>frame.token),[early.token]);
  const reversed=new Set([...tokens].reverse()),done=await readCodexRoomHookEvidence(f.file,session,reversed);
  assert.equal(done.caughtUp,true);
  assert.deepEqual(done.roomHooks.map(frame=>[frame.token,frame.roomId,frame.turnId,frame.fingerprint,frame.messageIds,frame.carrier,frame.sampledThroughSequence]),[
    [early.token,early.roomId,'early',early.fingerprint,early.messageIds,'mcp',2],
    [late.token,late.roomId,'late',late.fingerprint,late.messageIds,'command',92],
  ]);
  assert.equal((await readCodexRoomHookEvidence(f.file,session,tokens)).bytesRead,0);
  assert.deepEqual((await readCodexRoomHookEvidence(f.file,session,new Set([other.token.id]))).roomHooks.map(frame=>frame.token),[other.token]);
});

test('全量钩子核对跨批持有候选，但完整行与同轮采样前不确认回执',async t=>{
  const f=fixture(t),early=hookRows(2,'active'),tokens=new Set([early.token.id]);
  f.append(start(1,'active'),early.hook,early.sample(3,2,'foreign'),early.sample(4,1));
  const pad=JSON.stringify(row(5,{type:'function_call_output',output:'x'.repeat(128*1024)}))+'\n';
  appendFileSync(f.file,pad.repeat(72),'utf8');
  const sampling=JSON.stringify(early.sample(6));
  const offset=sampling.length-10;
  appendFileSync(f.file,sampling.slice(0,offset),'utf8');
  t.mock.method(performance,'now',()=>0);
  const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
  const first=await read(),partial=await read();
  assert.equal(first.caughtUp,false);
  assert.equal(partial.caughtUp,false);
  assert.deepEqual(partial.roomHooks,[]);
  appendFileSync(f.file,sampling.slice(offset)+'\n','utf8');
  f.append(end(7,'active'));
  const complete=await read();
  assert.equal(complete.caughtUp,true);
  assert.deepEqual(complete.roomHooks.map(frame=>frame.token),[early.token]);
  assert.equal((await readCodexRoomHookEvidence(f.file,session,tokens,()=>false)).status,'unavailable');
  renameSync(f.file,f.file+'.old');f.append(f.meta,start(8,'replacement'),end(9,'replacement'));
  const fresh=await read();
  assert.equal(fresh.caughtUp,true);
  assert.deepEqual(fresh.roomHooks,[]);
});

test('全量钩子核对在损坏和未知超大记录后保持缺席未知',async t=>{
  for(const gap of ['{"broken":\n',JSON.stringify(row(2,{type:'message',role:'developer',text:'x'.repeat(4*1024*1024)}))+'\n']){
    const f=fixture(t),proof=hookRows(4,'new'),tokens=new Set([proof.token.id]);
    appendFileSync(f.file,gap,'utf8');
    f.append(start(3,'new'),proof.hook,proof.sample(5),end(6,'new'));
    const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
    let evidence=await read();
    for(let i=0;i<20&&evidence.bytesRead;i++)evidence=await read();
    assert.equal(evidence.status,'supported');
    assert.equal(evidence.bytesRead,0);
    assert.equal(evidence.caughtUp,false);
    assert.match(evidence.reason??'',/损坏|边界/);
    assert.deepEqual(evidence.roomHooks.map(frame=>frame.token),[proof.token]);
  }
});

test('全量钩子核对撤销被中止轮次的回执，并限制同一令牌占用的空间',async t=>{
  const f=fixture(t),abort=hookRows(2,'aborted'),retained=hookRows(6,'kept'),other=hookRows(40,'other');
  f.append(start(1,'aborted'),abort.hook,abort.sample(3),event(4,'turn_aborted','aborted'),
    start(5,'kept'),retained.hook,retained.sample(7),end(8,'kept'));
  const tokens=new Set([abort.token.id,retained.token.id,other.token.id]);
  const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
  const before=await read();
  assert.equal(before.caughtUp,true);
  assert.deepEqual(before.roomHooks.map(frame=>frame.token),[retained.token]);

  f.append(start(9,'variants'));
  for(let i=10;i<36;i+=2){
    const variant=hookRows(i,'variants',retained.token.id);
    f.append(variant.hook,variant.sample(i+1));
  }
  f.append(end(36,'variants'),start(39,'other'),other.hook,other.sample(41),end(42,'other'));
  const limited=await read();
  assert.equal(limited.caughtUp,false);
  assert.match(limited.reason??'',/变体/);
  assert.equal(limited.roomHooks.filter(frame=>frame.token.id===retained.token.id).length,8);
  assert.ok(limited.roomHooks.some(frame=>frame.token.id===other.token.id));
});

test('原生提交编号保留同轮的后续用户输入，原生子通知不成为用户输入',async t=>{
  const f=fixture(t);
  f.append(start(1,'rpc','opaque-lease'),rawInput(2,'rpc'),nativeInput(3,'rpc','bridge-input'),rawInput(4,'rpc',['multi_agent.subagent_notification']),
    rawInput(5,'rpc'),nativeInput(6,'rpc','composer-input'),answer(7,'rpc'),end(8,'rpc'),
    start(9,'queue','queue'),rawInput(10,'queue'),event(11,'user_message','queue',{client_id:'queue-input'}),answer(12,'queue'),end(13,'queue'),
    start(14,'uncertain','opaque-lease'),rawInput(15,'uncertain'),answer(16,'uncertain'),end(17,'uncertain'));
  const evidence=await f.read();
  assert.deepEqual(evidence.turns.map(turn=>[turn.trigger,turn.userInputs]),[
    ['opaque-lease',['bridge-input','composer-input']],['queue',['queue-input']],['opaque-lease',[null]],
  ]);
});

test('发信回执和普通说明不当作发信后的原生工作',async t=>{
  const f=fixture(t);
  f.append(start(1,'send'),row(2,{type:'custom_tool_call',name:'exec',call_id:'exec'}),row(3,{type:'custom_tool_call_output',call_id:'exec'}),
    row(4,{type:'function_call',name:'mcp__claude__send_message',call_id:'send'}),
    item(6,'send',{type:'McpToolCall',server:'claude',tool:'send_message'}),row(7,{type:'function_call_output',call_id:'send'}),
    row(8,{type:'function_call_output',call_id:'unknown'}),row(9,{type:'message',role:'assistant',phase:'commentary'}),answer(10,'send'),end(11,'send'));
  assert.equal((await f.read()).turns[0]?.lastWorkAt,base+3);
  f.append(start(12,'child'),item(13,'older',{type:'SubAgentActivity',kind:'completed',agent_thread_id:'child'}),end(14,'child'));
  assert.equal((await f.read()).turns[1]?.lastWorkAt,base+13);
});

test('旧版与新版子代理最终结果须有原生来源，不能只凭通知文案',async t=>{
  const f=fixture(t),agentPath='/root/worker';
  const legacy={type:'message',role:'user',content:[{type:'input_text',text:`<subagent_notification>\n${JSON.stringify({agent_path:agentPath,status:{completed:'结果'}})}\n</subagent_notification>`}]};
  const modern={type:'agent_message',author:agentPath,recipient:'/root',content:[{type:'input_text',text:`Message Type: FINAL_ANSWER\nTask name: /root\nSender: ${agentPath}\nPayload:\n结果`}]};
  const metadata=(n:number,trigger_turn=false)=>row(n,{trigger_turn},'inter_agent_communication_metadata');
  f.append(start(1,'legacy-child'),row(2,{...legacy,internal_chat_message_metadata_passthrough:{content_item_kinds:['multi_agent.subagent_notification']}}),end(3,'legacy-child'),
    start(4,'unknown-child'),row(5,legacy),row(6,modern),metadata(7,true),row(8,modern),
    metadata(9),row(10,{...modern,recipient:'/unrelated'}),end(11,'unknown-child'),start(12,'modern-child'),metadata(13));
  const partial=await f.read();
  assert.equal(partial.turns[0]?.lastWorkAt,base+2);
  assert.equal(partial.turns[1]?.lastWorkAt,undefined);
  f.append(row(14,modern),end(15,'modern-child'));
  assert.equal((await f.read()).turns[2]?.lastWorkAt,base+14);
});

test('只保留完成轮次的显式最终回复，回滚和原生失败清除候选',async t=>{
  const f=fixture(t);
  f.append(start(1,'commentary'),row(2,{type:'message',role:'assistant',phase:'commentary',id:'comment',content:[{type:'output_text',text:'说明'}]}),
    end(3,'commentary',{last_agent_message:'说明'}),start(4,'legacy'),
    row(5,{type:'message',role:'assistant',phase:'final_answer',id:'legacy-answer',content:[{type:'output_text',text:'旧历史最终回复'}]}),end(6,'legacy'),
    start(7,'compacted'),row(8,{type:'message',role:'assistant',phase:'final_answer',id:'compaction-answer',content:[{type:'output_text',text:'压缩摘要'}]},'response_item',{compaction_output:true}),end(9,'compacted'),
    start(10,'commentary-after-final'),answer(11,'commentary-after-final'),
    row(12,{type:'message',role:'assistant',phase:'commentary',id:'later-commentary',content:[{type:'output_text',text:'后续说明'}]}),
    end(13,'commentary-after-final',{last_agent_message:'后续说明'}),start(14,'failed'),answer(15,'failed'),end(16,'failed',{error:{message:'失败'}}));
  const initial=await f.read();
  assert.deepEqual(initial.turns.map(turn=>[turn.turnId,turn.final?.text]),[
    ['commentary',undefined],['legacy','旧历史最终回复'],['compacted',undefined],['commentary-after-final','最终回复'],
  ]);
  f.append(event(17,'thread_rolled_back','failed'));
  assert.deepEqual((await f.read()).turns,[]);
  f.append(start(18,'fresh'),answer(19,'fresh'),end(20,'fresh'));
  assert.equal((await f.read()).turns[0]?.turnId,'fresh');
});

test('大文件冷读有界，增量只处理新增完整行且轮换不沿用旧证明',async t=>{
  const f=fixture(t);
  const padding=JSON.stringify(row(1,{type:'function_call_output',output:'x'.repeat(128*1024)}))+'\n';
  appendFileSync(f.file,padding.repeat(72),'utf8');

  f.append(end(3,'outside'),start(4,'inside'),answer(5,'inside'));
  let first=await f.read(),bytes=first.bytesRead;
  for(let i=0;i<20&&!first.caughtUp;i++){first=await f.read();bytes+=first.bytesRead;}
  assert.ok(bytes<=8*1024*1024);
  assert.equal(first.openTurnId,'inside');
  assert.deepEqual(first.turns,[]);
  assert.equal((await f.read()).bytesRead,0);
  const closing=JSON.stringify(end(6,'inside'))+'\n';
  appendFileSync(f.file,closing.slice(0,40),'utf8');
  assert.equal((await f.read()).caughtUp,false);
  appendFileSync(f.file,closing.slice(40),'utf8');
  assert.equal((await f.read()).turns[0]?.final?.text,'最终回复');
  renameSync(f.file,f.file+'.old');f.append({type:'session_meta',payload:{id:'other'}});
  const rotated=await f.read();
  assert.equal(rotated.status,'unsupported');
  assert.deepEqual(rotated.turns,[]);
});

test('超大工具输出保留已核验轮次和答复，超大回滚仍撤销证据',async t=>{
  const f=fixture(t),body='x'.repeat(4*1024*1024);
  f.append(start(1,'tool'),nativeInput(2,'tool','user-tool'),row(3,{type:'function_call',call_id:'large',name:'exec'}),
    row(4,{type:'function_call_output',call_id:'large',output:body}),answer(5,'tool'),end(6,'tool'));
  let evidence=await f.read();
  while(!evidence.caughtUp&&evidence.bytesRead)evidence=await f.read();
  assert.equal(evidence.turns[0]?.final?.text,'最终回复');
  assert.deepEqual(evidence.turns[0]?.userInputs,['user-tool']);
  f.append(event(7,'thread_rolled_back','tool',{extra:body}));
  evidence=await f.read();
  while(!evidence.caughtUp&&evidence.bytesRead)evidence=await f.read();
  assert.deepEqual(evidence.turns,[]);
});

test('会话头超过一个读取块时仍定位轮次，原位截断后增长不能沿用旧轮次',async t=>{
  const f=fixture(t),meta={...f.meta,payload:{...f.meta.payload,base_instructions:'很长的指令😀'.repeat(12000)}};
  const head=' \r\n'+JSON.stringify(meta)+'\r\n';writeFileSync(f.file,head);
  f.append(start(1,'old'),answer(2,'old'),end(3,'old'));
  assert.deepEqual((await f.read()).turns.map(turn=>turn.turnId),['old']);
  writeFileSync(f.file,head);
  f.append(start(4,'new'),answer(5,'new','新正文'.repeat(1000)),end(6,'new'));
  assert.deepEqual((await f.read()).turns.map(turn=>turn.turnId),['new']);
});
