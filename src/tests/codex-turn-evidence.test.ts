import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,renameSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {readCodexRoomHookEvidence,readCodexTurnEvidence} from '../hosts/codex/codex-turn-evidence.js';
import {RolloutProjectionReader} from '../hosts/codex/codex-rollout-projection.js';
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

test('只以本轮原生模型输出判定采样能力，残缺水位和生命周期边界保持未核验',async t=>{
  const f=fixture(t),turn='sampling-turn';
  const response=(n:number,metadata:unknown,turnId=turn,type='function_call')=>row(n,{
    type,name:'lookup',call_id:'call-'+n,internal_chat_message_metadata_passthrough:{turn_id:turnId},
  },'response_item',metadata);
  f.append(start(1,turn),response(2,{client_authored:false},turn,'function_call_output'),response(3,{client_authored:true}),
    response(4,{client_authored:false,history_sequence:4}),response(5,{client_authored:false,history_sequence:5,sampled_through_sequence:'4'}),
    response(6,{client_authored:false,history_sequence:6,sampled_through_sequence:6}),response(7,{client_authored:false},'unrelated'),
    response(8,null),response(9,[]),response(10,undefined),response(11,{}),response(12,{client_authored:'true'}),
    response(13,{client_authored:'false',history_sequence:13,sampled_through_sequence:12}));
  assert.equal((await f.read()).modelSampling,undefined);
  f.append(response(14,{client_authored:false}));
  assert.equal((await f.read()).modelSampling,'absent');
  f.append(response(15,{history_sequence:15,sampled_through_sequence:14}));
  assert.equal((await f.read()).modelSampling,'present');
  f.append(row(16,{},'compacted'));
  assert.equal((await f.read()).modelSampling,undefined);
  f.append(response(17,{history_sequence:17,sampled_through_sequence:16,client_authored:false}),end(18,turn),start(19,'next'));
  assert.equal((await f.read()).modelSampling,undefined);
  f.append(response(20,{client_authored:false},'next'));
  assert.equal((await f.read()).modelSampling,'absent');
  f.append(event(21,'thread_rolled_back','next',{num_turns:1}));
  assert.equal((await f.read()).modelSampling,undefined);
});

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
  const tokens=new Map([[late.token.id,'late'],[early.token.id,'early'],[randomUUID(),'next-0']]);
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
  const reversed=new Map([...tokens].reverse()),done=await readCodexRoomHookEvidence(f.file,session,reversed);
  assert.equal(done.caughtUp,true);
  assert.deepEqual(done.roomHooks.map(frame=>[frame.token,frame.roomId,frame.turnId,frame.fingerprint,frame.messageIds,frame.carrier,frame.sampledThroughSequence]),[
    [early.token,early.roomId,'early',early.fingerprint,early.messageIds,'mcp',2],
    [late.token,late.roomId,'late',late.fingerprint,late.messageIds,'command',92],
  ]);
  assert.equal((await readCodexRoomHookEvidence(f.file,session,tokens)).bytesRead,0);
  assert.deepEqual((await readCodexRoomHookEvidence(f.file,session,new Map([[other.token.id,'early']]))).roomHooks.map(frame=>frame.token),[other.token]);
});

test('全量钩子核对跨批持有候选，但完整行与同轮采样前不确认回执',async t=>{
  const f=fixture(t),early=hookRows(2,'active'),tokens=new Map([[early.token.id,'active']]);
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
  assert.equal(fresh.snapshotComplete,true);
  assert.equal(fresh.caughtUp,false);
  assert.deepEqual(fresh.roomHooks,[]);
});

test('全量钩子核对区分目标轮次前后的损坏，并保留独立后续终态',async t=>{
  for(const gap of ['{"broken":\n',Buffer.from([0xc3,10]),JSON.stringify(row(2,{type:'message',role:'developer',text:'x'.repeat(4*1024*1024)}))+'\n']){
    const f=fixture(t),old=hookRows(2,'old'),proof=hookRows(4,'new'),tokens=new Map([[old.token.id,'old'],[proof.token.id,'new']]);
    f.append(start(1,'old'),old.hook);
    appendFileSync(f.file,gap,'utf8');
    f.append(start(3,'new'),proof.hook,proof.sample(5),end(6,'new'));
    const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
    let evidence=await read();
    for(let i=0;i<20&&evidence.bytesRead;i++)evidence=await read();
    assert.equal(evidence.status,'supported');
    assert.equal(evidence.snapshotComplete,true);
    assert.equal(evidence.bytesRead,0);
    assert.equal(evidence.caughtUp,false);
    assert.match(evidence.reason??'',/损坏|边界/);
    assert.deepEqual(evidence.roomHooks.map(frame=>frame.token),[proof.token]);
    assert.deepEqual(evidence.covered,[proof.token.id]);
    assert.deepEqual(evidence.historical,[old.token.id]);
  }
});

test('缺口前已闭合的目标只能请求独立终态核验，缺口不产生采样或缺席证明',async t=>{
  const f=fixture(t),proof=hookRows(2,'target'),tokens=new Map([[proof.token.id,'target']]);
  const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
  f.append(start(1,'target'),proof.hook,proof.sample(3),end(4,'target'),
    start(5,'last'),event(6,'turn_aborted','last'));
  appendFileSync(f.file,'{"broken":\n{"partial":','utf8');
  const partial=await read();
  assert.equal(partial.snapshotComplete,false);
  assert.equal(partial.tailGap,undefined);
  appendFileSync(f.file,'\n','utf8');
  const gap=await read();
  assert.equal(gap.snapshotComplete,true);
  assert.deepEqual(gap.tailGap,{terminal:{turnId:'last',status:'interrupted'},closed:[proof.token.id]});
  assert.deepEqual([gap.covered,gap.historical,gap.roomHooks],[[],[],[]]);
  f.append(proof.sample(7));
  assert.equal((await read()).tailGap,undefined,'迟到的同目标采样撤销缺口前闭合候选');
});

test('原生终态候选必须对应缺口前的完整轮次，后续同线程开始和回滚撤销候选',async t=>{
  for(const action of ['open','bare-terminal','rollback','foreign'] as const){
    const f=fixture(t),turn='target',token=randomUUID(),tokens=new Map([[token,turn]]);
    const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
    f.append(start(1,turn));
    if(action!=='bare-terminal')f.append(end(2,turn));
    appendFileSync(f.file,'{"broken":\n','utf8');
    if(action==='bare-terminal')f.append(end(2,turn));
    else if(action==='open')f.append(start(3,'pending'));
    else if(action==='rollback')f.append(event(3,'thread_rolled_back',turn,{num_turns:1}));
    else f.append(event(3,'task_started','other',{thread_id:'another-session'}));
    const result=await read();
    assert.deepEqual(result.covered,[]);
    assert.deepEqual(result.historical,[]);
    assert.deepEqual(result.tailGap,action==='foreign'?{terminal:{turnId:turn,status:'completed'},closed:[token]}:undefined);
  }
});

test('迟到的原生工作条目撤销目标缺口补证，后续独立闭合不能恢复旧候选',async t=>{
  t.mock.method(performance,'now',()=>0);
  for(const shape of ['item_completed','item_started','agent_message','agent_reasoning','unscoped','unseen-turn','oversize','foreign','token_count'] as const){
    const f=fixture(t),target='first',token=randomUUID(),tokens=new Map([[token,target]]);
    const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
    f.append(start(1,target),item(2,target,{type:'UserMessage',id:'active-item'}),end(3,target));
    appendFileSync(f.file,'{"broken":\n','utf8');
    const eventType=shape==='unscoped'||shape==='unseen-turn'||shape==='oversize'||shape==='foreign'?'item_completed':shape;
    f.append(event(4,eventType,shape==='unseen-turn'?'missing-start':target,{...(shape==='unscoped'?{turn_id:undefined}:{}),
      thread_id:shape==='foreign'?'foreign-session':session,item:{type:'UserMessage',content:shape==='oversize'?'x'.repeat(4*1024*1024):'迟到的工作'},
    }));
    const valid=shape==='foreign'||shape==='token_count';
    assert.equal(!!(await read()).tailGap,valid,shape);
    f.append(start(5,'later'),end(6,'later'));
    appendFileSync(f.file,'{"broken":\n','utf8');
    const result=await read();
    assert.deepEqual(result.tailGap,valid?{terminal:{turnId:'later',status:'completed'},closed:[token]}:undefined,shape);
    assert.deepEqual(result.covered,[]);
  }
});

test('完整行和超大行对缺失、损坏及确切外部线程归属使用同一缺口规则',async t=>{
  t.mock.method(performance,'now',()=>0);
  for(const size of [16,4*1024*1024])for(const thread_id of [undefined,null,'','  ',{id:'foreign'},'another-thread']){
    const f=fixture(t),target='target',token=randomUUID(),tokens=new Map([[token,target]]);
    f.append(start(1,target),end(2,target));
    appendFileSync(f.file,'{"broken":\n','utf8');
    f.append(event(3,'item_completed',target,{thread_id,item:{type:'UserMessage',content:'x'.repeat(size)}}));
    const result=await readCodexRoomHookEvidence(f.file,session,tokens);
    assert.deepEqual(result.tailGap,thread_id==='another-thread'?{terminal:{turnId:target,status:'completed'},closed:[token]}:undefined,
      JSON.stringify({size,thread_id}));
    assert.deepEqual(result.covered,[]);
  }
});

test('超大 UTF-8 损坏跨批消耗一行，只有后续独立轮次能恢复核验',async t=>{
  const f=fixture(t),target='target',proof=hookRows(4,target),tokens=new Map([[proof.token.id,target]]);
  const huge=Buffer.concat([Buffer.from('{"type":"event_msg","payload":{"type":"agent_reasoning","text":"'),
    Buffer.alloc(9*1024*1024,120),Buffer.from([0xc3]),Buffer.from('"}}\n')]);
  appendFileSync(f.file,huge);
  f.append(start(3,target),proof.hook,proof.sample(5),end(6,target));
  t.mock.method(performance,'now',()=>0);
  const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
  const first=await read();
  assert.equal(first.bytesRead,8*1024*1024);
  assert.equal(first.snapshotComplete,false);
  const next=await read();
  assert.equal(next.caughtUp,true);
  assert.ok(next.bytesRead>0&&next.bytesRead<huge.length);
  assert.deepEqual(next.roomHooks.map(frame=>frame.token),[proof.token]);
  assert.equal((await read()).bytesRead,0);
  const ordinary=fixture(t);
  appendFileSync(ordinary.file,Buffer.concat([huge.subarray(0,5*1024*1024),huge.subarray(-5)]));
  assert.equal((await ordinary.read()).status,'unavailable','普通轮次读取仍拒绝窗口内损坏的 UTF-8');
});

test('见证按原生轮次编号独立维护，重复不能复活缺口前的轮次或清除其他有效见证',async t=>{
  const f=fixture(t),token=randomUUID(),target='target',tokens=new Map([[token,target]]);
  const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
  f.append(start(1,'old1'),end(2,'old1'),start(3,'old2'),end(4,'old2'),start(5,target));
  appendFileSync(f.file,'{"bad":\n','utf8');
  f.append(start(6,'old1'),end(7,'old1'));
  assert.deepEqual((await read()).historical,[]);
  f.append(start(8,'fresh1'),end(9,'fresh1'),start(10,'fresh2'),end(11,'fresh2'));
  assert.deepEqual((await read()).historical,[token]);
  f.append(start(12,'fresh2'),end(13,'fresh2'));
  assert.deepEqual((await read()).historical,[token]);
  f.append(start(14,'fresh1'),end(15,'fresh1'));
  assert.deepEqual((await read()).historical,[]);
});

test('末轮的超大用户消息、已知普通条目和压缩保留轮次边界，压缩只撤销未采样候选',async t=>{
  const f=fixture(t),target='last',before=hookRows(4,target),after=hookRows(8,target);
  const tokens=new Map([[before.token.id,target],[after.token.id,target]]);
  const body='x'.repeat(4*1024*1024);
  f.append(start(1,target),event(2,'user_message',target,{message:body}),
    row(3,{type:'message',role:'user',content:[{type:'input_text',text:body}],
      internal_chat_message_metadata_passthrough:{turn_id:target}}),before.hook,
    row(6,{message:body},'compacted'),before.sample(7),after.hook,after.sample(9),end(10,target));
  t.mock.method(performance,'now',()=>0);
  const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
  let result=await read();
  while(!result.snapshotComplete&&result.bytesRead)result=await read();
  assert.equal(result.caughtUp,true);
  assert.deepEqual(new Set(result.covered),new Set(tokens.keys()));
  assert.deepEqual(result.historical,[]);
  assert.deepEqual(result.roomHooks.map(frame=>frame.token),[after.token]);
  const ordinary=await f.read();
  assert.equal(ordinary.latestTurnEnd?.turnId,target);
  assert.deepEqual(ordinary.turns,[],'普通尾部读取仍不凭超大正文重建完整轮次');
});

test('超大无关数值和嵌套跨读取批次，仍核验真正的同轮采样和目标终态',async t=>{
  const f=fixture(t),target='target',proof=hookRows(2,target),tokens=new Map([[proof.token.id,target]]);
  f.append(start(1,target),proof.hook);
  const levels=48000;
  appendFileSync(f.file,'{"type":"response_item","payload":{"output":'+
    '[{"unknown":'.repeat(levels)+'-12.34e+'+'5'.repeat(9*1024*1024)+'}]'.repeat(levels)+
    ',"type":"function_call_output"},"metadata":{"client_authored":false}}\n','utf8');
  f.append(proof.sample(3),end(4,target));
  t.mock.method(performance,'now',()=>0);
  const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
  const first=await read();
  assert.equal(first.bytesRead,8*1024*1024);
  assert.equal(first.snapshotComplete,false);
  const result=await read();
  assert.equal(result.caughtUp,true);
  assert.deepEqual(result.covered,[proof.token.id]);
  assert.deepEqual(result.roomHooks.map(frame=>frame.token),[proof.token]);
});

test('超大行投影跨块核验数字、文字和深层容器的完整语法',()=>{
  const open='{"type":"response_item","payload":{"other":'+ '[{"k":'.repeat(90);
  const close='}]'.repeat(90)+',"type":"function_call_output"}}';
  const read=(text:string)=>{
    const reader=new RolloutProjectionReader();
    for(const char of text)reader.push(Buffer.from(char));
    return reader.finish();
  };
  const fraction='7'.repeat(500);
  const valid='[-0,0.1,-9.'+fraction+'E-04,1e0,true,false,null,"\\u0041"]';
  assert.deepEqual(read(open+valid+close),{type:'response_item',payloadType:'function_call_output'});
  for(const broken of ['00','-00','-','1.','1e','1e+','+1','1e+1e+2',fraction+'x','true0','nulk','[1,]','{"a":false,}','"\\x00"']){
    assert.equal(read(open+broken+close),undefined,broken);
  }
  assert.equal(read(open+valid+close.slice(0,-1)),undefined);
  assert.equal(read(open+valid+close.replace('}]','}}')),undefined);
  assert.equal(read('{"type":"response_item","payload":{"type":"reasoning","ty\\u0070e":"function_call_output"}}'),undefined);
  assert.equal(read('{"type":"response_item","payload":{"type":"function_call_output"},"metadata":{"client_authored":null}}'),undefined);
  assert.deepEqual(read('{"timestamp":"2026-01-01T00:00:00.000Z","payload":{"call_id":"call-1",'+
    '"internal_chat_message_metadata_passthrough":{"turn_id":"turn-1","content_item_kinds":[]}},'+
    '"metadata":{"retained_source":{"id":{"turn_id":"turn-2"}},"sampled_through_sequence":37}}'),
  {timestamp:'2026-01-01T00:00:00.000Z',callId:'call-1',turnId:'turn-1',hasContentItemKinds:true,retainedTurnId:'turn-2',sampledSequence:37});
  assert.deepEqual(read('{"metadata":{"sampled_through_sequence":9007199254740993}}'),{});
  assert.deepEqual(read('{"type":"response_item","metadata":{"retained_source":null,"sampled_through_sequence":1,"sampled_through_sequence":2}}'),
    {type:'response_item'});
});

for(const shape of ['bad-time','oversize','oversize-broken'] as const)test('迟到采样先核对归属与完整结构再处理时间和体积：'+shape,async t=>{
  const f=fixture(t),target='target',proof=hookRows(2,target),tokens=new Map([[proof.token.id,target]]);
  const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
  f.append(start(1,target),proof.hook,proof.sample(3),end(4,target),start(5,'later'),end(6,'later'));
  const first=await read();
  assert.deepEqual(first.covered,[proof.token.id]);
  assert.deepEqual(first.historical,[proof.token.id]);
  const item=shape==='bad-time'?{...proof.sample(7),timestamp:'invalid'}:row(7,{
    type:shape==='oversize-broken'?'function_call_output':'reasoning',content:'x'.repeat(4*1024*1024),
    internal_chat_message_metadata_passthrough:{turn_id:target},
  });
  let text=JSON.stringify(item);
  if(shape==='oversize')text=text.replace('"turn_id":"target"','"turn_id":"tar\\u0067et"');
  if(shape==='oversize-broken')text=text.slice(0,-1)+',"bad":]}';
  appendFileSync(f.file,text+'\n','utf8');
  let result=await read();
  while(!result.snapshotComplete&&result.bytesRead)result=await read();
  assert.equal(result.snapshotComplete,true);
  assert.deepEqual(result.covered,[]);
  assert.deepEqual(result.historical,[]);
  assert.deepEqual(result.roomHooks,[]);
});

test('后续完整轮次不能掩盖已经确认之后的回滚、原轮次重复开始或跨轮采样',async t=>{
  const f=fixture(t),target='target',proof=hookRows(2,target),tokens=new Map([[proof.token.id,target]]);
  const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
  f.append(start(1,'unrelated-orphan'),start(1,target),proof.hook,proof.sample(3),end(4,target),
    start(5,'unrelated-open'),row(6,{type:'message',role:'developer',text:'x'.repeat(4*1024*1024)}));
  let first=await read();
  while(!first.snapshotComplete&&first.bytesRead)first=await read();
  assert.deepEqual(first.covered,[proof.token.id]);
  assert.deepEqual(first.roomHooks.map(frame=>frame.token),[proof.token]);
  f.append(end(7,'unrelated-open'));
  assert.deepEqual((await read()).historical,[],'未知超大条目不能提供闭合见证');
  f.append(start(7,'clean-witness'),end(8,'clean-witness'));
  assert.deepEqual((await read()).historical,[proof.token.id]);
  f.append(proof.sample(9));
  const late=await read();
  assert.deepEqual(late.covered,[]);
  assert.deepEqual(late.historical,[]);
  assert.deepEqual(late.roomHooks,[]);
  f.append(start(10,target),end(11,target));
  assert.deepEqual((await read()).historical,[]);
  f.append(start(12,'fresh'),end(13,'fresh'));
  assert.deepEqual((await read()).historical,[proof.token.id]);
  f.append(start(14,'fresh'),end(15,'fresh'));
  assert.deepEqual((await read()).historical,[],'重复的后续轮次不能充作闭合见证');
  f.append(start(16,'another'),end(17,'another'));
  assert.deepEqual((await read()).historical,[proof.token.id]);
  f.append(event(18,'thread_rolled_back','another',{num_turns:1}));
  const rolled=await read();
  assert.equal(rolled.snapshotComplete,true);
  assert.deepEqual(rolled.historical,[]);
  assert.deepEqual(rolled.roomHooks,[]);
});

test('全量钩子核对撤销被中止轮次的回执，并限制同一令牌占用的空间',async t=>{
  const f=fixture(t),abort=hookRows(2,'aborted'),retained=hookRows(6,'kept'),variants=hookRows(10,'variants'),other=hookRows(40,'other');
  f.append(start(1,'aborted'),abort.hook,abort.sample(3),event(4,'turn_aborted','aborted'),
    start(5,'kept'),retained.hook,retained.sample(7),end(8,'kept'));
  const tokens=new Map([[abort.token.id,'aborted'],[retained.token.id,'kept']]);
  const read=()=>readCodexRoomHookEvidence(f.file,session,tokens);
  const before=await read();
  assert.equal(before.caughtUp,true);
  assert.deepEqual(before.roomHooks.map(frame=>frame.token),[retained.token]);

  f.append(start(9,'variants'));
  for(let i=10;i<36;i+=2){
    const variant=hookRows(i,'variants',variants.token.id);
    f.append(variant.hook,variant.sample(i+1));
  }
  f.append(end(36,'variants'),start(39,'other'),other.hook,other.sample(41),end(42,'other'));
  const limited=await readCodexRoomHookEvidence(f.file,session,new Map([...tokens,[variants.token.id,'variants'],[other.token.id,'other']]));
  assert.equal(limited.caughtUp,false);
  assert.match(limited.reason??'',/变体/);
  assert.equal(limited.roomHooks.filter(frame=>frame.token.id===variants.token.id).length,8);
  assert.ok(!limited.covered.includes(variants.token.id)&&limited.historical.includes(variants.token.id));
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
