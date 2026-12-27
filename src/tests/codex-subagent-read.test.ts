import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { captureCodexSubagentReadFloor, codexSubagentDurable, codexSubagentProofCurrent, readCodexSubagentContinuation,
  type CodexSubagentCheckpoint, type CodexSubagentReadCandidate, type CodexSubagentReadOptions } from '../hosts/codex/codex-subagent-read.js';
import {readCodexRolloutHeader,withRolloutSync} from '../hosts/codex/codex-rollout.js';
import { modelTraces } from './support/model-traces.js';
import { temporary } from './support/temporary.js';

const sessionId='parent-session',parentTurn='parent-turn',agentId='child-session',agentPath='/root/child';
const meta={type:'session_meta',payload:{id:sessionId}};
const event=(type:string,turn_id=parentTurn)=>({type:'event_msg',payload:{type,turn_id}});
const v1=(reference=agentId)=>({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:`<subagent_notification>\n${JSON.stringify({agent_path:reference,status:{completed:'子代理结果'}})}\n</subagent_notification>`}],internal_chat_message_metadata_passthrough:{content_item_kinds:['multi_agent.subagent_notification']}}});
const v2Meta={type:'inter_agent_communication_metadata',payload:{trigger_turn:false}};
const v2=(history_sequence:number)=>({type:'response_item',metadata:{history_sequence},payload:{type:'agent_message',author:agentPath,recipient:'/root',content:[{type:'input_text',text:`Message Type: FINAL_ANSWER\nTask name: /root\nSender: ${agentPath}\nPayload:\n子代理结果`}]}});
const output=(sampled_through_sequence?:number)=>({type:'response_item',metadata:{sampled_through_sequence},payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'父会话输出'}]}});
const nativeCompleted=(childTurnId:string,thread_id=sessionId,agent_thread_id=agentId,agent_path=agentPath)=>({type:'event_msg',payload:{type:'item_completed',thread_id,turn_id:'initiating-parent-turn',item:{type:'SubAgentActivity',kind:'completed',id:`subagent-completed-${childTurnId}`,agent_thread_id,agent_path}}});
const nativeResult=(historySequence:number,turn_id=parentTurn,text='子代理结果',author=agentPath)=>{
  const row=v2(historySequence);
  return{...row,payload:{...row.payload,author,content:[{type:'input_text',text:`Message Type: FINAL_ANSWER\nTask name: /root\nSender: ${author}\nPayload:\n${text}`}],internal_chat_message_metadata_passthrough:{turn_id,content_item_metadata:[{provenance:{type:'tool',namespace:'collaboration'}}]}}};
};
const sampled=(sampled_through_sequence:number,turnId=parentTurn,type='reasoning')=>({type:'response_item',metadata:{sampled_through_sequence,retained_source:{id:{turn_id:turnId}}},payload:{type}});

async function untilScanned(read:()=>ReturnType<typeof readCodexSubagentContinuation>){
  let proof=await read();
  for(let attempt=0;proof.scanning&&attempt<100;attempt++)proof=await read();
  return proof;
}

function fixture(t:TestContext){
  const directory=temporary(t),file=path.join(directory,'parent.jsonl');
  writeFileSync(file,'','utf8');
  const append=(...rows:unknown[])=>appendFileSync(file,rows.map(row=>JSON.stringify(row)+'\n').join(''),'utf8');
  append(meta,event('task_started'));
  const completion=(childTurnId='child-turn',withPath=false):CodexSubagentReadCandidate=>{
    const floor=captureCodexSubagentReadFloor(file,sessionId);
    assert.ok(floor);
    return{key:childTurnId,agentId,childTurnId,floor,...(withPath?{agentPath}:{})};
  };
  const batch=(...pending:CodexSubagentReadCandidate[])=>readCodexSubagentContinuation(file,sessionId,pending);
  const continuation=(...pending:CodexSubagentReadCandidate[])=>untilScanned(()=>batch(...pending));
  const inTurn=async(turnId:string,...pending:CodexSubagentReadCandidate[])=>{
    const proof=await continuation(...pending);
    return proof.openTurnId===turnId?[...proof.legacy??[]].filter(([,match])=>match.turnId===turnId).map(([key])=>key):[];
  };
  const read=(...pending:CodexSubagentReadCandidate[])=>inTurn(parentTurn,...pending);
  const readSampled=async(...pending:CodexSubagentReadCandidate[])=>[...(await continuation(...pending)).read];
  return{file,append,completion,read,readSampled,continuation,batch,inTurn};
}

interface ChildReadFrame {
  phase:string;open:boolean;sameTurn:boolean;continued:boolean;unchecked:boolean;hint:'none'|'possible'|'current'|'other';
}
for(const [name,frames] of modelTraces<ChildReadFrame>('childRead'))test('Quint 子代理原生结果逐帧核验 '+name,async t=>{
  for(const incremental of [true,false]){
    const f=fixture(t),child=f.completion('child-turn',true),pending=[child];
    let turn=parentTurn,last=parentTurn,sequence=90;
    for(const [index,{event:step,state}] of frames.entries()){
      switch(step){
        case 'init':break;
        case 'append':f.append(event('token_count',turn));break;
        case 'completed':f.append(nativeCompleted(child.childTurnId));break;
        case 'wrongIdentity':f.append(nativeCompleted(child.childTurnId,sessionId,'other-child'));break;
        case 'beforeFloor':f.append(nativeCompleted(child.childTurnId));pending[0]=f.completion(child.childTurnId,true);break;
        case 'conflict':pending.push({...child,key:'other-key'});f.append(nativeCompleted(child.childTurnId));break;
        case 'final':case 'duplicate':f.append(v2Meta,nativeResult(++sequence,turn));break;
        case 'foreignFinal':f.append(v2Meta,nativeResult(++sequence,'other-turn'));break;
        case 'tool':f.append(event('mcp_tool_call_begin',turn));break;
        case 'older':f.append(sampled(sequence-1,turn));break;
        case 'sample':f.append(sampled(sequence,turn));break;
        case 'lateSample':f.append(sampled(sequence,last));break;
        case 'end':case 'abort':last=turn;f.append(event(step==='end'?'task_complete':'turn_aborted',turn));break;
        case 'begin':turn='parent-'+index;f.append(event('task_started',turn));break;
        case 'compact':f.append({type:'compacted'});break;
        case 'gap':appendFileSync(f.file,'{缺口}\n','utf8');break;
        case 'rollback':f.append(event('thread_rolled_back',turn));break;
        case 'offered':f.append({type:'response_item',payload:{type:'message',role:'developer',content:[{type:'input_text',text:'[nxbridge own_subagents_completed]'}]}});break;
        default:assert.fail(step);
      }
      if(!incremental&&index<frames.length-1)continue;
      const proof=await f.continuation(...pending),where=[incremental?'追加':'冷读',index,step].join(' ');
      assert.ok(codexSubagentProofCurrent(proof,f.file),where);
      assert.equal(proof.openTurnId,state.open?(state.hint==='other'?last:turn):undefined,where);
      assert.equal(proof.unchecked?.has(child.key)??false,state.unchecked,where);
      assert.equal(codexSubagentDurable(proof,child.key),['read','pending','compacted'].includes(state.phase),where);
      assert.deepEqual(proof.read,new Set(state.phase==='read'?[child.key]:[]),where);

      const prior=frames[index-1]?.state;
      const continued=step==='tool'&&prior?prior.continued||prior.sameTurn:state.continued;
      assert.deepEqual(proof.continued,new Set(continued?[child.key]:[]),where);
    }
  }
});

test('V1 只确认本轮原生匹配结果之后的父会话输出',async t=>{
  const f=fixture(t),pending=f.completion();
  f.append(output(),v1('other-child'),output(),v1());
  assert.deepEqual(await f.read(pending),[]);
  f.append(output());
  assert.deepEqual(await f.read(pending),[pending.key]);
  assert.deepEqual(await f.inTurn('other-turn',pending),[]);
  f.append(event('task_complete'));
  assert.deepEqual(await f.read(pending),[]);
});

test('父线程空闲期间的结果在下一轮模型输出后得到确认，回滚则撤销证明',async t=>{
  const f=fixture(t),pending=f.completion();
  f.append(event('task_complete'),v1());
  assert.deepEqual(await f.read(pending),[]);
  f.append(event('task_started'),output());
  assert.deepEqual(await f.read(pending),[pending.key]);
  f.append(event('thread_rolled_back'),event('task_started'),output());
  assert.deepEqual(await f.read(pending),[]);
});

test('V2 使用采样边界区分旧请求输出和结果进入上下文后的输出',async t=>{
  const f=fixture(t),pending=f.completion('child-turn',true);
  f.append(v2(91),output(91));
  assert.deepEqual(await f.read(pending),[]);
  f.append(v2Meta,v2(94),output(93),event('token_count'));
  assert.deepEqual(await f.read(pending),[]);
  f.append(output(94));
  assert.deepEqual(await f.read(pending),[pending.key]);
});

test('父会话最后一步之后的子代理结果，以及同一子代理先前轮次的结果均不确认',async t=>{
  const f=fixture(t),first=f.completion();
  f.append(v1(),output());
  assert.deepEqual(await f.read(first),[first.key]);
  const later=f.completion('child-followup');
  assert.deepEqual(await f.read(later),[]);
  f.append(v1(),event('token_count'));
  assert.deepEqual(await f.read(later),[]);
  f.append(output());
  assert.deepEqual(await f.read(later),[later.key]);
  assert.deepEqual(await f.read(first,later),[]);
});

test('同名非原生通知、重复原生通知和压缩输出不能证明模型读取',async t=>{
  const f=fixture(t),pending=f.completion();
  const plain=v1();
  f.append({...plain,payload:{...plain.payload,internal_chat_message_metadata_passthrough:undefined}},output());
  assert.deepEqual(await f.read(pending),[]);
  f.append(v1(),{...output(),metadata:{compaction_output:true}});
  assert.deepEqual(await f.read(pending),[]);
  f.append(v1(),output());
  assert.deepEqual(await f.read(pending),[]);
});

test('跨过旧尾窗仍能确认子结果，轮换和损坏记录撤销旧证据',async t=>{
  const f=fixture(t),pending=f.completion();
  assert.equal(captureCodexSubagentReadFloor(f.file,'unverified-session'),undefined);
  f.append(v1(),output(),{type:'response_item',payload:{type:'function_call_output',output:'a'.repeat(5*1024*1024)}});
  assert.deepEqual(await f.read(pending),[pending.key]);
  renameSync(f.file,f.file+'.old');
  f.append(meta,event('task_started'));
  const rotated=f.completion();
  f.append(v1(),output());
  assert.deepEqual(await f.read(pending),[]);
  assert.deepEqual(await f.read(rotated),[rotated.key]);
  appendFileSync(f.file,'{无效记录}\n','utf8');
  assert.deepEqual(await f.read(rotated),[]);
});

test('长会话头、空白和损坏行不会抹掉缺口后重新建立的子代理读取证明',async t=>{
  const f=fixture(t),head={...meta,payload:{...meta.payload,base_instructions:'很长的指令😀'.repeat(12000)}};
  writeFileSync(f.file,' \r\n'+JSON.stringify(head)+'\r\n');f.append(event('task_started'));
  const before=f.completion('before');f.append(v1(),output());
  appendFileSync(f.file,'\t\r\n');assert.deepEqual(await f.read(before),[before.key]);
  appendFileSync(f.file,'{缺口}\r\n');f.append(event('task_started'));
  const after=f.completion('after');f.append(v1(),output());
  assert.deepEqual(await f.read(before,after),[after.key]);
});

test('长轮次可分别确认同一子代理的两次完成',async t=>{
  const f=fixture(t),expired=f.completion('expired');
  f.append(nativeCompleted(expired.childTurnId),v2Meta,nativeResult(1),sampled(1));
  const padding=JSON.stringify({type:'response_item',payload:{type:'reasoning',text:'a'.repeat(1024*1024)}})+'\n';
  for(let i=0;i<33;i++)appendFileSync(f.file,padding,'utf8');
  const first=f.completion('first',true);
  f.append(nativeCompleted(first.childTurnId),v2Meta,nativeResult(91,parentTurn,'一'.repeat(100_000)),sampled(91));
  const second=f.completion('second',true);
  f.append(nativeCompleted(second.childTurnId),v2Meta,nativeResult(94),sampled(93,parentTurn,'function_call'));
  const batch=await f.batch(expired,first,second);
  assert.equal(batch.scanning,true);assert.deepEqual(batch.read,new Set());
  assert.deepEqual(await f.readSampled(expired,first,second),[expired.key,first.key]);
  f.append(sampled(94,parentTurn,'function_call'));
  assert.deepEqual(await f.readSampled(expired,first,second),[expired.key,first.key,second.key]);
  const inferred=await f.continuation(expired,first,second);
  assert.deepEqual(inferred,{verified:true,read:new Set([expired.key,first.key,second.key]),continued:new Set([expired.key,first.key,second.key]),openTurnId:parentTurn});
  assert.deepEqual(await f.continuation(),{verified:true,read:new Set(),continued:new Set(),openTurnId:parentTurn});
  f.append(event('task_complete'),sampled(94));
  assert.deepEqual(await f.continuation(first,second),{verified:true,read:new Set([first.key,second.key]),continued:new Set(),closedTurnId:parentTurn});
  assert.equal((await f.continuation()).openTurnId,undefined);
});

test('只采信父轮次内有原生来源的结果和模型采样',async t=>{
  const f=fixture(t),wrongTurn=f.completion('wrong-turn',true);
  f.append(nativeCompleted(wrongTurn.childTurnId),v2Meta,nativeResult(91,'other-turn'),sampled(91));
  assert.deepEqual(await f.readSampled(wrongTurn),[]);
  const pending=f.completion('verified');
  f.append(nativeCompleted(pending.childTurnId),nativeResult(92),v2Meta,v2(93),v2Meta,nativeResult(94,parentTurn,'Agent errored: other turn'),v2Meta,nativeResult(95),sampled(95,'other-turn'),sampled(95,parentTurn,'function_call_output'),sampled(94));
  assert.deepEqual(await f.readSampled(wrongTurn,pending),[]);
  const model=output(95);
  f.append({...model,payload:{...model.payload,internal_chat_message_metadata_passthrough:{turn_id:parentTurn}}});
  assert.deepEqual(await f.readSampled(wrongTurn,pending),[pending.key]);
});

test('原生完成事件必须与保存的文件位置、子轮次和身份一致',async t=>{
  const f=fixture(t),pending=f.completion('exact',true);
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),sampled(91));
  const wrongPosition={...pending,floor:{...pending.floor,offset:pending.floor.offset+1}};
  const wrongIdentity={...pending,agentId:'other-agent'};
  const wrongPath={...pending,agentPath:'/root/other'};
  const wrongTurn={...pending,childTurnId:'other-turn'};
  for(const candidate of [wrongPosition,wrongIdentity,wrongPath,wrongTurn])assert.deepEqual(await f.readSampled(candidate),[]);
  assert.deepEqual(await f.readSampled(pending,wrongTurn),[pending.key]);
  assert.deepEqual(await f.readSampled(pending,{...pending,key:'conflicting-key'}),[]);
  assert.deepEqual(await f.readSampled(pending),[pending.key]);
  const legacy={...pending,floor:{...pending.floor,exactIno:undefined}};
  const legacyProof=await f.continuation(legacy);
  assert.deepEqual(legacyProof.read,new Set(Number.isSafeInteger(legacy.floor.ino)?[legacy.key]:[]));
  assert.deepEqual(legacyProof.continued,new Set());
  const later=f.completion('later');
  f.append(nativeCompleted(later.childTurnId),v2Meta,nativeResult(92),sampled(92));
  assert.deepEqual(await f.readSampled(wrongPosition,later),[later.key]);
  const delayed=f.completion('delayed');
  f.append(event('token_count'),nativeCompleted(delayed.childTurnId),v2Meta,nativeResult(94),sampled(94));
  assert.deepEqual(await f.readSampled(delayed),[delayed.key]);
  const wrongSession=f.completion('wrong-session');
  f.append(nativeCompleted(wrongSession.childTurnId,'other-session'),v2Meta,nativeResult(95),sampled(95));
  assert.deepEqual(await f.readSampled(wrongSession),[]);
});

test('完成前后的下界、回滚和重复完成按子轮次身份核验，作者路径变化也撤销已有证明',async t=>{
  for(const warm of [true,false]){
    const f=fixture(t);
    f.append(event('thread_rolled_back'),event('turn_started'));
    const pending=f.completion('same-child',true);
    f.append(event('token_count'),nativeCompleted(pending.childTurnId));
    const after=f.completion(pending.childTurnId,true);
    f.append(v2Meta,nativeResult(91),sampled(91,parentTurn,'function_call'));
    if(warm){
      const tooLate=await f.continuation(after);
      assert.equal(codexSubagentDurable(tooLate,after.key),false);
      assert.equal(tooLate.read.size+tooLate.continued.size,0);
      const proof=await f.continuation(pending);
      assert.equal(codexSubagentDurable(proof,pending.key),true);
      assert.ok(proof.read.has(pending.key)&&proof.continued.has(pending.key));
    }
    const other='/root/moved';
    f.append(nativeCompleted(pending.childTurnId,sessionId,agentId,other),v2Meta,nativeResult(92,parentTurn,'新路径',other),sampled(92,parentTurn,'function_call'));
    const duplicate=await f.continuation(pending);
    assert.equal(codexSubagentDurable(duplicate,pending.key),false);
    assert.deepEqual(duplicate,{verified:true,read:new Set(),continued:new Set(),openTurnId:parentTurn});
  }
});

test('首次完成早于下界，切换候选后出现同一子轮次的重复完成也不能归给新候选',async t=>{
  const f=fixture(t),previous=f.completion('another');
  f.append(nativeCompleted('same-child'),v2Meta,nativeResult(91));
  await f.continuation(previous);
  const moved='/root/moved',next={...f.completion('same-child'),agentPath:moved};
  f.append(nativeCompleted(next.childTurnId,sessionId,agentId,moved),v2Meta,nativeResult(92,parentTurn,'再次出现',moved),sampled(92,parentTurn,'function_call'));
  const proof=await f.continuation(next);
  assert.equal(codexSubagentDurable(proof,next.key),false);
  assert.deepEqual(proof,{verified:true,read:new Set(),continued:new Set(),openTurnId:parentTurn});
});

test('文件变化、未完整的尾行和版本不明的旧位置不能提供当前落盘证明',async t=>{
  const f=fixture(t),pending=f.completion();
  f.append(nativeCompleted(pending.childTurnId),v2Meta,{...nativeResult(91),metadata:{client_authored:false,history_sequence:91,sampled_through_sequence:90}});
  const legacy=await f.continuation({...pending,floor:{...pending.floor,seam:undefined}});
  assert.equal(codexSubagentDurable(legacy,pending.key),false);
  const proof=await f.continuation(pending);
  assert.equal(codexSubagentDurable(proof,pending.key),true);
  assert.equal(codexSubagentProofCurrent(proof,f.file),true);
  assert.equal(codexSubagentProofCurrent({...proof},f.file),false);
  assert.equal(codexSubagentProofCurrent(proof,undefined),false);
  appendFileSync(f.file,JSON.stringify(event('task_complete')),'utf8');
  assert.equal(codexSubagentProofCurrent(proof,f.file),false);
  const partial=await f.continuation(pending);
  assert.equal(codexSubagentProofCurrent(partial,f.file),false);
  assert.equal(codexSubagentDurable(partial,pending.key),false);
  appendFileSync(f.file,'\n','utf8');
  const current=await f.continuation(pending);
  assert.equal(codexSubagentProofCurrent(current,f.file),true);
  assert.equal(codexSubagentDurable(current,pending.key),true);
  renameSync(f.file,f.file+'.old');
  assert.equal(codexSubagentProofCurrent(current,f.file),false);
  assert.equal(codexSubagentProofCurrent(current,f.file+'.old'),false);
  f.append(meta,event('task_started'));
  assert.equal(codexSubagentProofCurrent(current,f.file),false);
});

test('缺少父轮次终态编号、损坏的子完成身份和无效事件都截断取证',async t=>{
  const completed=nativeCompleted('test').payload;
  for(const payload of [{type:'turn_aborted'},{type:'task_complete',turn_id:null},{type:'turn_complete',turn_id:' '},
    {type:42},{type:'item_completed'}, {...completed,item:{...completed.item,id:'subagent-completed-'}},
    {...completed,item:{...completed.item,agent_path:''}},{...completed,item:{...completed.item,agent_thread_id:0}}]){
    const f=fixture(t),pending=f.completion();
    f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),{type:'event_msg',payload},sampled(91,parentTurn,'function_call'));
    const proof=await f.continuation(pending);
    assert.ok(proof.unchecked?.has(pending.key));
    assert.equal(codexSubagentDurable(proof,pending.key),false);
    assert.equal(proof.read.size+proof.continued.size,0);
  }
});

test('未打开父轮次、来源缺失或序号无效的结果不能建立落盘和采样证明',async t=>{
  const final=nativeResult(91);
  for(const row of [nativeResult(0),nativeResult(91,''),nativeResult(91,parentTurn,'   '),nativeResult(91,parentTurn,'Agent shut down.'),
    {...final,metadata:{}},{...final,metadata:{history_sequence:'91'}},{...final,metadata:{history_sequence:Number.MAX_SAFE_INTEGER+1}},
    {...final,metadata:{history_sequence:91,compaction_output:true}},{...final,metadata:{history_sequence:91,client_authored:true}},
    {...final,payload:{...final.payload,internal_chat_message_metadata_passthrough:{turn_id:parentTurn}}}]){
    const f=fixture(t),pending=f.completion();
    f.append(nativeCompleted(pending.childTurnId),v2Meta,row,sampled(91,parentTurn,'function_call'));
    const proof=await f.continuation(pending);
    assert.equal(codexSubagentDurable(proof,pending.key),false);
    assert.equal(proof.read.size+proof.continued.size,0);
  }
  const f=fixture(t),pending=f.completion();
  f.append(nativeCompleted(pending.childTurnId),event('task_complete'),v2Meta,final,event('task_started','next'),sampled(91,'next','function_call'));
  assert.equal(codexSubagentDurable(await f.continuation(pending),pending.key),false);
  assert.deepEqual(await f.readSampled(pending),[]);
});

test('本轮和后续轮次只接受当前原生模型的有效采样，超大行适用同样的规则',async t=>{
  const large='A'.repeat(4*1024*1024);
  for(const padding of ['',large]){
    const f=fixture(t),pending=f.completion('sample',true);
    const call=sampled(91,parentTurn,'function_call');
    const record=(extra:object)=>({padding,...call,metadata:{...call.metadata,...extra}});
    f.append({...nativeCompleted(pending.childTurnId),padding},v2Meta,nativeResult(91),
      record({client_authored:true}),record({history_sequence:91}),record({history_sequence:'92'}),
      record({history_sequence:null}),record({compaction_output:true}));
    if(!padding)f.append(record({client_authored:'false'}),record({history_sequence:-1}),record({history_sequence:Number.MAX_SAFE_INTEGER+1}),
      {...call,payload:{...call.payload,internal_chat_message_metadata_passthrough:{turn_id:'earlier'}}});
    const proof=await f.continuation(pending);
    assert.equal(codexSubagentDurable(proof,pending.key),true);
    assert.deepEqual(proof,{verified:true,read:new Set(),continued:new Set(),openTurnId:parentTurn});
    f.append(event('turn_aborted'),event('turn_started','next'),record({history_sequence:92}),sampled(90,'next'));
    assert.deepEqual(await f.readSampled(pending),[]);
    const next=sampled(91,'next','function_call');
    f.append({padding,...next,metadata:{...next.metadata,history_sequence:93,client_authored:false}});
    assert.deepEqual(await f.continuation(pending),{verified:true,read:new Set([pending.key]),continued:new Set(),openTurnId:'next'});
  }
});

test('迟到、重复或乱序的结果不能证明下一次同名完成已采样',async t=>{
  const f=fixture(t),first=f.completion('first');
  f.append(nativeCompleted(first.childTurnId),v2Meta,nativeResult(91),sampled(91));
  assert.deepEqual(await f.readSampled(first),[first.key]);
  const second=f.completion('second');
  f.append(nativeCompleted(second.childTurnId),v2Meta,nativeResult(91),sampled(91));
  assert.deepEqual(await f.readSampled(first,second),[first.key]);
  const third=f.completion('third');
  f.append(nativeCompleted(third.childTurnId),v2Meta,nativeResult(94),sampled(94));
  assert.deepEqual(await f.readSampled(first,second,third),[first.key]);
});

test('相邻两次完成之间缺少结果时不会把迟到消息归给后一轮',async t=>{
  const f=fixture(t),first=f.completion('first');
  f.append(nativeCompleted(first.childTurnId));
  const second=f.completion('second');
  f.append(nativeCompleted(second.childTurnId),v2Meta,nativeResult(94),sampled(94));
  assert.deepEqual(await f.readSampled(first,second),[]);
  assert.deepEqual(await f.readSampled(first),[]);
});

test('只有新完成项待办时，冷读也不会把跨父轮次迟到的旧作者结果归给新完成',async t=>{
  const f=fixture(t);
  f.append(nativeCompleted('previous-child'),event('task_complete'),event('task_started','next-parent'));
  const next=f.completion('next-child',true);
  f.append(nativeCompleted(next.childTurnId),v2Meta,v2(119),output(119),v2Meta,nativeResult(120,'next-parent'),sampled(120,'next-parent'));
  assert.deepEqual(await f.readSampled(next),[]);
  assert.deepEqual(await f.inTurn('next-parent',next),[]);
});

test('只处理完整记录，重复结果撤销当前完成的采样证明',async t=>{
  const f=fixture(t),pending=f.completion();
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91));
  appendFileSync(f.file,JSON.stringify(sampled(91)),'utf8');
  assert.deepEqual(await f.readSampled(pending),[]);
  appendFileSync(f.file,'\n','utf8');
  assert.deepEqual(await f.readSampled(pending),[pending.key]);
  f.append(v2Meta,nativeResult(92),sampled(92));
  assert.deepEqual(await f.readSampled(pending),[]);
});

test('压缩前已完成的采样保留，回滚和轮换使原文件证明失效',async t=>{
  const f=fixture(t),first=f.completion('first',true);
  f.append(nativeCompleted(first.childTurnId),v2Meta,nativeResult(91),sampled(91));
  const second=f.completion('second');
  f.append(nativeCompleted(second.childTurnId),v2Meta,nativeResult(94),{type:'compacted'},sampled(94));
  assert.deepEqual(await f.readSampled(first,second),[first.key]);
  f.append(event('thread_rolled_back'),sampled(95));
  assert.deepEqual(await f.readSampled(first,second),[]);
  renameSync(f.file,f.file+'.old');
  f.append(meta,event('task_started'));
  const rotated=f.completion('first',true);
  f.append(nativeCompleted(rotated.childTurnId),v2Meta,nativeResult(91),sampled(91));
  const sameRoundedInode={...first,floor:{...first.floor,ino:rotated.floor.ino}};
  assert.deepEqual(await f.readSampled(sameRoundedInode),[]);
  assert.deepEqual((await f.continuation(sameRoundedInode)).continued,new Set());
  assert.deepEqual(await f.read(sameRoundedInode),[]);
  assert.deepEqual(await f.readSampled(rotated),[rotated.key]);
  assert.deepEqual(await f.read(rotated),[]);
});

test('只有唯一原生结果之后的同轮 MCP 调用能独立确认继续工作',async t=>{
  const f=fixture(t),pending=f.completion('continued');
  f.append(nativeCompleted(pending.childTurnId));
  assert.deepEqual(await f.continuation(pending),{verified:true,read:new Set(),continued:new Set(),openTurnId:parentTurn});
  f.append(event('mcp_tool_call_begin'));
  assert.deepEqual((await f.continuation(pending)).continued,new Set());
  f.append(v2Meta,nativeResult(91));
  f.append(event('mcp_tool_call_begin','unrelated-turn'));
  assert.deepEqual((await f.continuation(pending)).continued,new Set());
  f.append({type:'event_msg',payload:{type:'mcp_tool_call_begin',thread_id:'other-session',turn_id:parentTurn}});
  assert.deepEqual((await f.continuation(pending)).continued,new Set());
  const at='2026-11-26T10:31:55.000Z';
  f.append({...event('mcp_tool_call_begin'),timestamp:at});
  assert.deepEqual(await f.continuation(pending),{verified:true,read:new Set(),continued:new Set([pending.key]),openTurnId:parentTurn,lastProgressAt:Date.parse(at)});
  appendFileSync(f.file,JSON.stringify(event('thread_rolled_back')),'utf8');
  assert.deepEqual(await f.continuation(pending),{verified:false,unchecked:new Set([pending.key]),read:new Set(),continued:new Set()});
  appendFileSync(f.file,'\n','utf8');
  f.append(event('mcp_tool_call_begin'),sampled(95));
  assert.deepEqual(await f.continuation(pending),{verified:true,read:new Set(),continued:new Set()});
  f.append(event('turn_started','next-turn'));
  assert.deepEqual(await f.continuation(pending),{verified:true,read:new Set(),continued:new Set(),openTurnId:'next-turn'});
});

test('中断后的迟到采样保持未确认，下一轮有效采样仍能确认原结果',async t=>{
  const f=fixture(t),pending=f.completion('late');
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),event('turn_aborted'),sampled(91));
  assert.deepEqual(await f.continuation(pending),{verified:true,read:new Set(),continued:new Set(),closedTurnId:parentTurn});
  f.append(event('turn_started','next-turn'),sampled(92,'next-turn'));
  assert.deepEqual(await f.continuation(pending),{verified:true,read:new Set([pending.key]),continued:new Set(),openTurnId:'next-turn'});
});

test('迟到的旧父轮次终态不影响当前子结果的冷读和追加取证',async t=>{
  for(const warm of [false,true]){
    const f=fixture(t);
    if(warm)assert.equal((await f.continuation()).openTurnId,parentTurn);
    f.append(event('task_complete','earlier-parent'));
    const pending=f.completion();
    f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),event('turn_aborted','earlier-parent'),sampled(91));
    assert.deepEqual(await f.readSampled(pending),[pending.key]);
  }
});

test('最后一轮的推理和最终答复可证明采样但不能证明继续工作',async t=>{
  const f=fixture(t),pending=f.completion(),at='2026-11-26T10:31:55.000Z';
  const final=output(91);
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),sampled(90),
    {...final,timestamp:at,payload:{...final.payload,phase:'final_answer',internal_chat_message_metadata_passthrough:{turn_id:parentTurn}}});
  assert.deepEqual(await f.continuation(pending),{verified:true,read:new Set([pending.key]),continued:new Set(),openTurnId:parentTurn,lastProgressAt:Date.parse(at)});
  f.append(event('task_complete'));
  assert.deepEqual(await f.continuation(pending),{verified:true,read:new Set([pending.key]),continued:new Set(),closedTurnId:parentTurn});
});

async function readPositions(t:TestContext,filename:string,beforeRead?:(position:number,length:number)=>void):Promise<number[]>{
  const file=await open(filename,'r');
  const type=Object.getPrototypeOf(file) as Pick<typeof file,'read'>;
  const read=type.read as (this:typeof file,buffer:Buffer,offset:number,length:number,position:number)=>Promise<unknown>;await file.close();
  const positions:number[]=[];
  t.mock.method(type,'read',function(this:typeof file,buffer:Buffer,offset:number,length:number,position:number){
    positions.push(position);beforeRead?.(position,length);return read.call(this,buffer,offset,length,position);
  });
  return positions;
}

const freshReader=(suffix:string):Promise<typeof import('../hosts/codex/codex-subagent-read.js')>=>
  import('../hosts/codex/codex-subagent-read.js?'+suffix);
const largeHistory=(file:string)=>appendFileSync(file,(JSON.stringify({...event('token_count'),padding:'x'.repeat(32*1024)})+'\n').repeat(270),'utf8');
function checkpointScan(){
  const saved:CodexSubagentCheckpoint[]=[],requests:number[]=[],headers:number[]=[];
  let loads=0;
  const options:CodexSubagentReadOptions={
    checkpoint:()=>{loads++;return saved.at(-1);},
    save:value=>saved.push(JSON.parse(JSON.stringify(value))),
    patrol:{claim:(bytes,key)=>{
      (key==='header:'+sessionId?headers:requests).push(bytes);
      return Math.min(bytes,1024*1024);
    }},
  };
  return{saved,requests,headers,options,loads:()=>loads};
}

test('大历史按巡检额度续读，重建后恢复完整行边界，已读项移除后的新下界只需读后缀',async t=>{
  const f=fixture(t),s=checkpointScan(),secret='不能复制到检查点的结果正文';
  const first={...f.completion('first',true),extra:secret};
  f.append(nativeCompleted(first.childTurnId),v2Meta);
  const boundary=statSync(f.file).size;

  f.append(nativeResult(91,parentTurn,secret+'x'.repeat(1100*1024)),sampled(91,parentTurn,'function_call'));
  const pending=f.completion('pending',true);
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(94),event('turn_aborted'));
  const legacy={...f.completion('legacy'),agentId:'legacy-agent'};
  f.append(v1(legacy.agentId));largeHistory(f.file);
  f.append(event('turn_started','next'),sampled(94,'next'),output());
  const targets=[first,pending,legacy];
  const batch=await readCodexSubagentContinuation(f.file,sessionId,targets,s.options);
  assert.equal(batch.scanning,true);
  assert.equal(codexSubagentDurable(batch,first.key),false);
  assert.equal(s.saved[0]?.complete,false);
  assert.equal(s.saved[0]?.offset,boundary);
  assert.deepEqual(s.headers,[64*1024]);
  assert.equal(s.requests.length,1);
  const partial=await freshReader('partial'),cold=await freshReader('cold'),next=await freshReader('next');
  const scanned:number[]=[];
  await readPositions(t,f.file,(position,length)=>{if(position&&length>128)scanned.push(position);});
  const read=()=>partial.readCodexSubagentContinuation(f.file,sessionId,targets,s.options);
  let proof=await read();
  assert.equal(scanned[0],boundary);
  for(let i=0;proof.scanning&&i<80;i++){
    assert.equal(proof.verified,false);
    assert.equal(partial.codexSubagentDurable(proof,first.key),false);
    proof=await read();
  }
  assert.deepEqual(proof.read,new Set([first.key,pending.key]));
  assert.equal(proof.legacy?.get(legacy.key)?.turnId,'next');
  assert.deepEqual(proof.continued,new Set());
  const eof=s.saved.at(-1)!;
  assert.equal(eof.complete,true);assert.equal(eof.offset,statSync(f.file).size);
  assert.ok(s.saved.length<=3);
  assert.equal(JSON.stringify(s.saved).includes(secret),false);
  assert.equal(s.loads(),2);
  assert.deepEqual(s.headers,[64*1024,64*1024],'首次扫描和重建各核验一次会话头，热游标不重复申请额度');
  scanned.length=s.requests.length=s.headers.length=0;
  const alias=process.platform==='win32'?path.toNamespacedPath(f.file):f.file;
  const restored=await cold.readCodexSubagentContinuation(alias,sessionId,targets,s.options);
  assert.deepEqual(restored,proof);
  assert.ok(cold.codexSubagentDurable(restored,pending.key)&&cold.codexSubagentProofCurrent(restored,f.file));
  assert.deepEqual(scanned,[]);assert.deepEqual(s.requests,[]);assert.deepEqual(s.headers,[64*1024]);
  const later=f.completion('later',true);
  f.append(nativeCompleted(later.childTurnId),v2Meta,nativeResult(96,'next'),sampled(96,'next'));
  const appended=await next.readCodexSubagentContinuation(f.file,sessionId,[later],s.options);
  assert.deepEqual(appended.read,new Set([later.key]));
  assert.deepEqual(scanned,[eof.offset]);
  assert.deepEqual(s.requests,[statSync(f.file).size-eof.offset]);
  assert.deepEqual(s.headers,[64*1024,64*1024]);
  assert.equal(s.saved.at(-1),eof,'小追加不反复写入检查点');
  f.append(nativeCompleted(later.childTurnId,sessionId,agentId,'/root/moved'));
  const duplicate=await next.readCodexSubagentContinuation(f.file,sessionId,[later],s.options);
  assert.equal(duplicate.read.size,0);
  assert.equal(next.codexSubagentDurable(duplicate,later.key),false);
});

test('冷恢复保留作者区间、重复完成和未采样序号，不能借后续同名结果消除歧义',async t=>{
  const f=fixture(t),s=checkpointScan(),first=f.completion('first');
  f.append(nativeCompleted(first.childTurnId),v2Meta,nativeResult(91));
  const delayed=f.completion('delayed');
  f.append(nativeCompleted(delayed.childTurnId));largeHistory(f.file);
  const targets=[first,delayed];
  const read=()=>readCodexSubagentContinuation(f.file,sessionId,targets,s.options);
  assert.ok((await untilScanned(read)).verified);
  assert.ok(s.saved.at(-1)?.complete);
  const cold=await freshReader('pending'),changed=await freshReader('changed');
  const fromDisk:CodexSubagentReadOptions={checkpoint:s.options.checkpoint,patrol:s.options.patrol};
  f.append(event('mcp_tool_call_begin'),sampled(91));
  const proof=await cold.readCodexSubagentContinuation(f.file,sessionId,targets,fromDisk);
  assert.ok(proof.read.has(first.key)&&proof.continued.has(first.key));
  f.append(nativeCompleted(delayed.childTurnId,sessionId,agentId,'/root/other'),v2Meta,nativeResult(92),sampled(92));
  const duplicate=await cold.readCodexSubagentContinuation(f.file,sessionId,targets,fromDisk);
  assert.deepEqual(duplicate.read,new Set([first.key]));
  assert.equal(cold.codexSubagentDurable(duplicate,delayed.key),false);
  const later=f.completion('later');
  f.append(nativeCompleted(later.childTurnId),v2Meta,nativeResult(93),sampled(93));
  assert.equal((await changed.readCodexSubagentContinuation(f.file,sessionId,[later],fromDisk)).read.size,0);
  f.append(event('thread_rolled_back'),event('turn_started'),sampled(94));
  const rolled=await cold.readCodexSubagentContinuation(f.file,sessionId,targets,fromDisk);
  assert.equal(rolled.read.size,0);assert.equal(cold.codexSubagentDurable(rolled,first.key),false);
});

test('同一文件的版本或接缝改变、原文件轮换、未扫描的早期目标都使旧检查点失效',async t=>{
  const f=fixture(t),s=checkpointScan(),pending=f.completion();
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),sampled(91));largeHistory(f.file);
  const read=()=>readCodexSubagentContinuation(f.file,sessionId,[pending],s.options);
  assert.ok((await untilScanned(read)).verified);
  assert.ok(s.saved.at(-1)?.complete);
  const rescan=async(reason:string,child=pending)=>{
    const fresh=await freshReader(reason);
    const batch=await fresh.readCodexSubagentContinuation(f.file,sessionId,[child],{checkpoint:s.options.checkpoint,patrol:s.options.patrol});
    assert.equal(batch.scanning,true,reason);
    assert.equal(batch.read.size,0,reason);
    assert.equal(fresh.codexSubagentDurable(batch,child.key),false,reason);
  };
  s.saved.push({...s.saved.at(-1)!,records:[]});
  await rescan('missing-intervals');s.saved.pop();
  await rescan('earlier',{...pending,key:'another',childTurnId:'another'});
  utimesSync(f.file,1,1);
  await rescan('version');
  writeFileSync(f.file,'','utf8');
  f.append(meta,event('task_started'),{...event('token_count'),padding:'a'.repeat(4096)});
  largeHistory(f.file);
  await rescan('seam');
  renameSync(f.file,f.file+'.old');
  f.append(meta,event('task_started'),nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),sampled(91));
  largeHistory(f.file);f.append(event('token_count'));
  await rescan('replaced');
});

test('只有活动观察时反向寻找轮次也使用巡检额度，未完成时不发布推断',async t=>{
  const small=fixture(t),f=fixture(t),s=checkpointScan();largeHistory(f.file);
  assert.equal((await readCodexSubagentContinuation(small.file,sessionId,[],checkpointScan().options)).openTurnId,parentTurn);
  const batch=await readCodexSubagentContinuation(f.file,sessionId,[],s.options);
  assert.deepEqual(batch,{verified:false,read:new Set(),continued:new Set(),scanning:true});
  assert.equal(s.requests.length,1);assert.equal(s.loads(),0);assert.equal(s.saved.length,0);
});

test('巡检不能代替并发的直接核验，零额度和新候选都不沿用旧采样',async t=>{
  const f=fixture(t),child=f.completion(),chunk=64*1024,starts:number[]=[],claims:string[]=[];
  t.mock.method(performance,'now',()=>0);
  const patrol=(limit:number)=>readCodexSubagentContinuation(f.file,sessionId,[child],{patrol:{claim:(bytes,key)=>{
    claims.push(key??'');return Math.min(limit,bytes);
  }}});
  const positions=await readPositions(t,f.file,(position,length)=>{if(position&&length>128)starts.push(position);});
  f.append(nativeCompleted(child.childTurnId),v2Meta,nativeResult(91),sampled(91),
    {...event('token_count'),padding:'x'.repeat(3*chunk)});
  assert.deepEqual(await patrol(0),{verified:false,scanning:true,read:new Set(),continued:new Set()});
  assert.deepEqual(positions,[]);
  const [partial,first,second]=await Promise.all([patrol(chunk),f.batch(child),f.batch(child)]);
  assert.equal(partial.scanning,true);
  assert.deepEqual(claims.slice(0,2),['header:'+sessionId,'header:'+sessionId]);
  assert.match(claims[2]!,/^child:/);
  assert.equal(codexSubagentDurable(partial,child.key),false);
  assert.deepEqual(first.read,new Set([child.key]));assert.equal(first,second);
  assert.equal(starts[1]!-starts[0]!,chunk);
  assert.equal(new Set(starts).size,starts.length);
  const next=f.completion('next');
  f.append({...event('token_count'),padding:'x'.repeat(2*chunk)},nativeCompleted(next.childTurnId),v2Meta,nativeResult(93),sampled(93));
  const [denied,renewed,changed]=await Promise.all([patrol(0),f.batch(child),f.batch(next)]);
  assert.deepEqual(denied,{verified:false,scanning:true,read:new Set(),continued:new Set()});
  assert.equal(claims[3],claims[2]);
  assert.equal(codexSubagentDurable(denied,child.key),false);
  assert.deepEqual(renewed.read,new Set([child.key]));
  assert.deepEqual(changed.read,new Set([next.key]));
  assert.equal(codexSubagentDurable(changed,child.key),false);
});

test('会话身份读取允许持续追加，原位重写则不能沿用旧快照',async t=>{
  const f=fixture(t);
  assert.equal(withRolloutSync(f.file,sessionId,(_fd,_stat,header)=>{
    f.append(event('token_count'));return header.meta.id;
  },{allowAppend:true}),sessionId);
  let rewrites=0;
  assert.equal(withRolloutSync(f.file,sessionId,(_fd,_stat,header)=>{

    writeFileSync(f.file,JSON.stringify(meta)+'\n'+JSON.stringify({type:'response_item',payload:{output:'改'.repeat(100*++rewrites)}})+'\n');
    return header.meta.id;
  },{allowAppend:true}),undefined);
  let appends=0;
  await readPositions(t,f.file,position=>{
    if(position===0&&appends<2){appends++;f.append(event('token_count'));}
    else if(position>0&&appends===2){appends++;f.append(event('token_count'));}
  });
  assert.equal((await readCodexRolloutHeader(f.file,sessionId))?.meta.id,sessionId);
  assert.equal(appends,3);
});

test('扫描中追加的回滚先保留待确认项，下次只读取未扫过的后缀',async t=>{
  const f=fixture(t),pending=f.completion();
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),sampled(91,parentTurn,'function_call'));
  const boundary=statSync(f.file).size;
  let appended=false;
  const positions=await readPositions(t,f.file,position=>{
    if(position===0&&!appended){appended=true;f.append(event('thread_rolled_back'),event('task_started','new-parent'));}
  });
  assert.deepEqual(await f.batch(pending),{verified:false,scanning:true,read:new Set(),continued:new Set()});
  assert.ok(appended);positions.length=0;
  assert.deepEqual(await f.continuation(pending),{verified:true,read:new Set(),continued:new Set(),openTurnId:'new-parent'});
  assert.ok(positions.length>0&&positions.every(position=>position>=boundary-128));
});

test('回滚后从该记录末尾计算续读窗口，完整保留下一轮的开始',async t=>{
  const f=fixture(t);
  f.append(event('thread_rolled_back'));
  const boundary=statSync(f.file).size;
  f.append(event('task_started','new-parent'));
  assert.equal((await f.continuation()).openTurnId,'new-parent');
  const padding=Buffer.alloc(32*1024*1024-(statSync(f.file).size-boundary),32);
  for(let i=0;i<padding.length;i+=65536)padding[i]=10;
  padding[padding.length-1]=10;
  appendFileSync(f.file,padding);
  assert.equal((await f.continuation()).openTurnId,'new-parent');
});

test('新增完整记录增量读取，重复结果撤销已取得的继续工作证明',async t=>{
  const f=fixture(t),pending=f.completion(),positions=await readPositions(t,f.file);
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),event('mcp_tool_call_begin'));
  assert.deepEqual((await f.continuation(pending)).continued,new Set([pending.key]));
  assert.ok(positions.includes(0));
  positions.length=0;
  assert.deepEqual((await f.continuation(pending)).continued,new Set([pending.key]));
  assert.deepEqual(positions,[]);
  f.append(v2Meta,nativeResult(92),event('mcp_tool_call_begin'));
  assert.deepEqual((await f.continuation(pending)).continued,new Set());
  assert.ok(positions.length>0&&positions.every(position=>position>=pending.floor.offset));
});

test('同一文件截断后增长不会沿用旧的结果和轮次证明',async t=>{
  const f=fixture(t),pending=f.completion();
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),sampled(91,parentTurn,'function_call'));
  assert.deepEqual((await f.continuation(pending)).read,new Set([pending.key]));
  writeFileSync(f.file,'','utf8');
  f.append(meta,event('task_started','replacement'),{type:'response_item',payload:{text:'a'.repeat(2000)}},event('task_complete','replacement'));
  assert.deepEqual(await f.continuation(pending),{verified:true,unchecked:new Set([pending.key]),read:new Set(),continued:new Set(),closedTurnId:'replacement'});
});

test('超过行上限的图像结果不妨碍核验之后的父轮次活动和子结果',async t=>{
  const f=fixture(t),before=f.completion('before-image');
  f.append(nativeCompleted(before.childTurnId),v2Meta,nativeResult(91),sampled(91,parentTurn,'function_call'));
  f.append({type:'response_item',payload:{type:'function_call_output',output:[{type:'input_image',image_url:'data:image/png;base64,'+'A'.repeat(5*1024*1024)}]}});
  f.append({type:'event_msg',payload:{type:'item_completed',thread_id:sessionId,turn_id:parentTurn,
    item:{type:'McpToolCall',id:'tool-output',result:'A'.repeat(5*1024*1024)}}});
  const after={...f.completion('after-image'),agentId:'other-child',agentPath:'/root/other'},at='2026-11-26T10:40:07.000Z';
  f.append(nativeCompleted(after.childTurnId,sessionId,after.agentId,after.agentPath),v2Meta,nativeResult(94,parentTurn,'另一子代理结果',after.agentPath),{...sampled(94,parentTurn,'function_call'),timestamp:at});
  assert.deepEqual(await f.continuation(before,after),{verified:true,read:new Set([before.key,after.key]),
    continued:new Set([before.key,after.key]),openTurnId:parentTurn,lastProgressAt:Date.parse(at)});
});

test('超大行未写完时缓存跳过位置，增量读到换行后才能输出新证据',async t=>{
  const f=fixture(t),pending=f.completion(),positions=await readPositions(t,f.file);
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91));
  appendFileSync(f.file,'{"type":"response_item","payload":{"output":"'+'A'.repeat(5*1024*1024),'utf8');
  const unavailable={verified:false,unchecked:new Set([pending.key]),read:new Set(),continued:new Set()};
  assert.deepEqual(await f.continuation(pending),unavailable);
  assert.ok(positions.includes(0));positions.length=0;
  assert.deepEqual(await f.continuation(pending),unavailable);
  assert.deepEqual(positions,[]);
  for(let part=0;part<2;part++){
    const previousSize=statSync(f.file).size;
    appendFileSync(f.file,'A'.repeat(512*1024),'utf8');
    assert.deepEqual(await f.continuation(pending),unavailable);
    assert.ok(positions.length>0&&positions.every(position=>position>=previousSize-128));positions.length=0;
  }
  appendFileSync(f.file,'"}}\n','utf8');
  f.append(sampled(91,parentTurn,'function_call'));
  assert.deepEqual(await f.continuation(pending),{verified:true,unchecked:new Set([pending.key]),read:new Set(),continued:new Set(),openTurnId:parentTurn});
  assert.ok(positions.length>0&&positions.every(position=>position>5*1024*1024));
});

test('损坏的完整记录断开前后结果关联，后续轮次证据仍可核验',async t=>{
  const f=fixture(t),pending=f.completion();
  f.append(nativeCompleted(pending.childTurnId),v2Meta,nativeResult(91),sampled(91,parentTurn,'function_call'));
  assert.deepEqual((await f.continuation(pending)).read,new Set([pending.key]));
  appendFileSync(f.file,'{"type":"event_msg","payload":{"type":"thread_rolled_back"\n','utf8');
  f.append(sampled(92,parentTurn,'function_call'));
  assert.deepEqual(await f.continuation(pending),{verified:true,unchecked:new Set([pending.key]),read:new Set(),continued:new Set(),openTurnId:parentTurn});
  f.append(event('task_complete'));
  assert.deepEqual(await f.continuation(pending),{verified:true,unchecked:new Set([pending.key]),read:new Set(),continued:new Set(),closedTurnId:parentTurn});
});

test('存在损坏记录时，不能把同一作者迟到的旧结果归给新完成项',async t=>{
  const f=fixture(t),before=f.completion('before-gap');
  f.append(nativeCompleted(before.childTurnId),v2Meta,nativeResult(91),sampled(91,parentTurn,'function_call'));
  appendFileSync(f.file,'{"type":"event_msg"\n','utf8');
  const after=f.completion('after-gap');
  f.append(nativeCompleted(after.childTurnId),v2Meta,nativeResult(92),sampled(92,parentTurn,'function_call'));
  assert.deepEqual(await f.continuation(before,after),{verified:true,unchecked:new Set([before.key]),read:new Set(),continued:new Set(),openTurnId:parentTurn});
});

test('无作者路径的旧完成记录损坏时，按已保存的子代理身份拒绝迟到结果',async t=>{
  const f=fixture(t),before=f.completion('corrupt-completion');
  appendFileSync(f.file,JSON.stringify(nativeCompleted(before.childTurnId)).slice(0,-2)+'\n','utf8');
  const after=f.completion('new-completion');
  assert.equal(before.agentPath,undefined);
  assert.deepEqual(await f.continuation(before,after),{verified:true,unchecked:new Set([before.key]),read:new Set(),continued:new Set()});
  f.append(nativeCompleted(after.childTurnId),v2Meta,nativeResult(107,parentTurn,'迟到的旧结果'),sampled(107,parentTurn,'function_call'));
  assert.deepEqual(await f.continuation(before,after),{verified:true,unchecked:new Set([before.key]),read:new Set(),continued:new Set(),openTurnId:parentTurn});
});
