import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { writeFileSync,appendFileSync } from 'node:fs';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { catchUpCodexHistory, readCodexHistory } from '../hosts/codex/codex-history.js';
import { readCodexTurnEvidence } from '../hosts/codex/codex-turn-evidence.js';
import { temporary } from './support/temporary.js';

test('真实轮换即使大小、时间和取整文件编号相同，也不能沿用旧回执、轮次和检查点',async t=>{
  const dir=temporary(t),file=path.join(dir,'current.jsonl'),next=path.join(dir,'next.jsonl'),sessionId='rotated',time=new Date('2026-11-26T00:00:00Z');
  const rollout=(prefix:string)=>[
    {type:'session_meta',payload:{id:sessionId}},
    {timestamp:time.toISOString(),type:'event_msg',payload:{type:'task_started',turn_id:prefix+'-turn'}},
    {type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:prefix+'-call'}},
    {type:'response_item',payload:{type:'function_call_output',call_id:prefix+'-call',output:{messages:[{message_id:prefix+'-msg'}]}}},
    {timestamp:time.toISOString(),type:'event_msg',payload:{type:'task_complete',turn_id:prefix+'-turn'}},
  ].map(row=>JSON.stringify(row)).join('\n')+'\n{"type":';
  for(const [name,prefix] of [[file,'old'],[next,'new']] as const){writeFileSync(name,rollout(prefix));fs.utimesSync(name,time,time);}
  const {statSync,fstatSync}=fs,{open}=promises;
  const a=statSync(file,{bigint:true}),b=statSync(next,{bigint:true});
  assert.notEqual(a.ino,b.ino);assert.equal(a.size,b.size);assert.equal(a.mtimeNs,b.mtimeNs);
  let oldInode=11n,newInode=12n,beginRead:(()=>void)|undefined,resumeRead:Promise<void>|undefined;
  const alias=(value:fs.BigIntStats|fs.Stats|undefined)=>{
    if(!value)return;
    const candidates=[[a.ino,oldInode],[b.ino,newInode]] as const;
    const inode=candidates.find(([id])=>typeof value.ino==='bigint'?id===value.ino:Number(id)===value.ino)?.[1];
    return inode===undefined?value:Object.assign(value,{ino:typeof value.ino==='bigint'?inode:Number(inode)});
  };
  const statMock=t.mock.method(fs,'statSync',((file:fs.PathLike,options?:fs.StatOptions)=>alias(statSync(file,options))) as typeof fs.statSync);
  const fstatMock=t.mock.method(fs,'fstatSync',((fd:number,options?:fs.StatOptions)=>alias(fstatSync(fd,options))) as typeof fs.fstatSync);
  const openMock=t.mock.method(promises,'open',async(file:fs.PathLike,flags?:string|number,mode?:fs.Mode)=>{
    const handle=await open(file,flags,mode),stat=handle.stat.bind(handle),read=handle.read.bind(handle);
    handle.stat=(async (options?:fs.StatOptions)=>alias(await stat(options))) as typeof handle.stat;
    handle.read=(async (...args:unknown[])=>{
      if(beginRead){const notify=beginRead,wait=resumeRead;beginRead=undefined;notify();await wait;}
      return Reflect.apply(read,handle,args);
    }) as typeof handle.read;
    return handle;
  });
  syncBuiltinESMExports();
  try{
    const initial=await readCodexHistory(file,sessionId),safe=initial.cursor!;
    assert.ok(safe);
    const legacy={dev:safe.dev,ino:safe.ino,offset:safe.offset};
    assert.equal((await readCodexHistory(file,sessionId,{cursor:legacy})).status,'supported');
    oldInode=2n**63n;newInode=oldInode+1n;
    assert.equal(fs.statSync(file).ino,fs.statSync(next).ino);
    const old=await readCodexHistory(file,sessionId,{checkpoint:true});
    assert.deepEqual(old.receipts.map(value=>value.messageId),['old-msg']);
    const saved=JSON.parse(JSON.stringify(old.checkpoint!)) as NonNullable<typeof old.checkpoint>;
    assert.equal(saved.cursor.exactIno,oldInode.toString());
    const rounded={dev:saved.cursor.dev,ino:saved.cursor.ino,offset:saved.cursor.offset};
    assert.equal((await readCodexHistory(file,sessionId,{cursor:rounded})).status,'unavailable');
    assert.equal((await readCodexTurnEvidence(file,sessionId)).latestTurnId,'old-turn');

    let entered!:()=>void,release!:()=>void;
    const seen=new Promise<void>(resolve=>{entered=resolve;});
    const resume=new Promise<void>(resolve=>{release=resolve;});
    const later=new Date(time.getTime()+1000);
    fs.utimesSync(file,later,later);fs.utimesSync(next,later,later);
    beginRead=entered;resumeRead=resume;
    const oldTurn=readCodexTurnEvidence(file,sessionId);
    try{
      await Promise.race([seen,oldTurn.then(()=>assert.fail('未开始读取已打开的旧文件'))]);
      const oldHistory=readCodexHistory(file,sessionId);
      fs.renameSync(file,path.join(dir,'previous.jsonl'));fs.renameSync(next,file);
      const newTurn=readCodexTurnEvidence(file,sessionId);
      release();
      const refreshed=await readCodexHistory(file,sessionId);
      assert.deepEqual(refreshed.receipts.map(value=>value.messageId),['new-msg']);
      assert.deepEqual((await oldHistory).receipts,[]);
      assert.equal((await oldTurn).status,'unavailable');
      assert.equal((await newTurn).latestTurnId,'new-turn');
    }finally{release();await oldTurn;}
    assert.equal((await readCodexHistory(file,sessionId,{checkpoint:true,resume:saved})).status,'unavailable');
  }finally{statMock.mock.restore();fstatMock.mock.restore();openMock.mock.restore();syncBuiltinESMExports();}
});

test('冷启动按未确认消息时间有界回看尾部，仍要求同会话唯一有序调用对',async t=>{
  const file=path.join(temporary(t),'recent.jsonl'),base=Date.parse('2026-11-10T00:00:00Z'),row=(n:number,payload:unknown,type='response_item')=>({timestamp:new Date(base+n).toISOString(),type,payload});
  const call=(id:string)=>({type:'function_call',name:'receive_messages',namespace:'claude',call_id:id}),output=(id:string)=>({type:'function_call_output',call_id:id,output:JSON.stringify({messages:[{message_id:id}]})});
  writeFileSync(file,[row(0,{id:'recent'},'session_meta'),row(1,call('old')),row(2,output('old')),row(3,{type:'task_started',turn_id:'anchored'},'event_msg'),row(4,call('new')),row(5,{type:'reasoning'}),row(6,output('new')),row(7,output('orphan'))].map(value=>JSON.stringify(value)).join('\n')+'\n','utf8');
  assert.deepEqual((await readCodexHistory(file,'recent',{tail:true})).receipts,[]);
  const recent=await readCodexHistory(file,'recent',{since:base+6});assert.equal(recent.status,'supported');assert.deepEqual(recent.receipts.map(receipt=>[receipt.messageId,receipt.turnId]),[['new','anchored']]);
  appendFileSync(file,JSON.stringify(row(8,call('new')))+'\n','utf8');assert.deepEqual((await readCodexHistory(file,'recent',{since:base+6})).receipts,[],'重复调用不能证明唯一进入上下文');
  assert.equal((await readCodexHistory(file,'other',{since:base+4})).status,'unsupported');
});

test('冷启动回看分批越过大行，核验随后追加的完整回执',async t=>{
  const file=path.join(temporary(t),'recent-large.jsonl'),meta={type:'session_meta',payload:{id:'recent-large'}},call=(id:string)=>({type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:id}}),output=(id:string)=>({type:'response_item',payload:{type:'function_call_output',call_id:id,output:JSON.stringify({messages:[{message_id:id}]})}});
  writeFileSync(file,[meta,call('outside'),output('outside'),call('partial'),{type:'event_msg',payload:{type:'agent_message',message:'x'.repeat(10*1024*1024)}},output('partial'),call('inside'),output('inside')].map(value=>JSON.stringify(value)).join('\n')+'\n','utf8');
  const first=await readCodexHistory(file,'recent-large',{since:0});assert.equal(first.status,'supported');assert.equal(first.complete,false);
  assert.deepEqual(first.receipts,[]);assert.ok(first.bytesRead!<=8*1024*1024);
  let result=first;
  for(let i=0;i<12&&!result.complete;i++){
    result=await readCodexHistory(file,'recent-large',{since:0});assert.ok(result.bytesRead!<=8*1024*1024);
  }
  assert.equal(result.complete,true);assert.deepEqual(result.receipts.map(receipt=>receipt.messageId),['outside','partial','inside']);
  assert.equal((await readCodexHistory(file,'recent-large',{since:0})).bytesRead,0,'相同时间边界继续增量读取，不反复回看历史');
});

test('超过读取预算的普通大行跨块跳过，仍能核验其后的成对回执',async t=>{
  const file=path.join(temporary(t),'huge-line.jsonl'),meta={type:'session_meta',payload:{id:'huge'}};
  writeFileSync(file,JSON.stringify(meta)+'\n'+JSON.stringify({type:'event_msg',payload:{type:'agent_message',message:'x'.repeat(10*1024*1024)}})+'\n','utf8');
  const first=await readCodexHistory(file,'huge');assert.equal(first.status,'supported');assert.equal(first.complete,false);assert.ok(first.bytesRead!<=8*1024*1024);
  appendFileSync(file,JSON.stringify({type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:'nxbridge-expected'}})+'\n'+JSON.stringify({type:'response_item',payload:{type:'function_call_output',call_id:'nxbridge-expected',output:JSON.stringify({messages:[{message_id:'expected'}]})}})+'\n','utf8');
  let result=first;for(let i=0;i<40&&!result.complete;i++)result=await readCodexHistory(file,'huge');
  assert.equal(result.status,'supported');assert.equal(result.complete,true);assert.equal(result.receipts[0]?.messageId,'expected');
});

test('超大普通工具输出可跳过，超大 nxbridge 回执不能证明缺席',async t=>{
  for(const own of [false,true]){
    const file=path.join(temporary(t),'tool.jsonl'),id=own?'nxbridge-own':'shell';
    writeFileSync(file,[{type:'session_meta',payload:{id:'tool'}},{type:'response_item',payload:{type:'function_call',call_id:id,name:own?'receive_messages':'exec_command',namespace:own?'claude':'functions'}},{type:'response_item',payload:{type:'function_call_output',call_id:id,output:'x'.repeat(3*1024*1024)}}].map(v=>JSON.stringify(v)).join('\n')+'\n','utf8');
    let result=await readCodexHistory(file,'tool');for(let i=0;i<20&&!result.complete&&result.status==='supported';i++)result=await readCodexHistory(file,'tool');
    assert.equal(result.status,own?'unsupported':'supported');assert.equal(result.complete,!own);
  }
});

test('超大回执的尾行在补上换行前保持待写，完整后才报告超出格式预算',async t=>{
  const file=path.join(temporary(t),'live-overflow.jsonl'),id='live-overflow';
  const meta={type:'session_meta',payload:{id}},output={type:'response_item',payload:{type:'function_call_output',call_id:'nxbridge-own',output:'x'.repeat(5*1024*1024)}};
  writeFileSync(file,JSON.stringify(meta)+'\n'+JSON.stringify(output));
  const preview=await readCodexHistory(file,id,{since:0});assert.equal(preview.complete,false);assert.deepEqual(preview.receipts,[]);
  let result=await readCodexHistory(file,id);
  for(let i=0;i<20&&result.bytesRead;i++)result=await readCodexHistory(file,id);
  assert.equal(result.status,'supported');assert.equal(result.complete,false);
  appendFileSync(file,'\n');
  assert.equal((await readCodexHistory(file,id)).status,'unsupported');
});

test('超大回执行的外部嵌套字段不能充当工具结果归属',async t=>{
  const file=path.join(temporary(t),'large-output.jsonl'),id='nested-metadata';
  const call={type:'response_item',payload:{type:'function_call',call_id:'ordinary',name:'exec_command'}};
  const output={payload:{type:'function_call_output'},type:'response_item',metadata:{call_id:'ordinary',text:'x'.repeat(3*1024*1024)}};
  writeFileSync(file,[{type:'session_meta',payload:{id}},call,output].map(v=>JSON.stringify(v)).join('\n')+'\n');
  let evidence=await readCodexHistory(file,id);
  for(let i=0;i<20&&!evidence.complete&&evidence.status==='supported';i++)evidence=await readCodexHistory(file,id);
  assert.equal(evidence.status,'unsupported');assert.equal(evidence.complete,false);
});

test('超大普通行仍核验跨块 UTF-8，完整坏行不能证明回执缺席',async t=>{
  const file=path.join(temporary(t),'large-utf8.jsonl'),id='large-utf8';
  const header=JSON.stringify({type:'session_meta',payload:{id}})+'\n';
  const padding=JSON.stringify({type:'event_msg',payload:{type:'agent_message',message:'甲😀'.repeat(400_000)}});
  const scan=async()=>{
    let evidence=await readCodexHistory(file,id);
    for(let i=0;i<20&&evidence.status==='supported'&&!evidence.complete;i++)evidence=await readCodexHistory(file,id);
    return evidence;
  };
  writeFileSync(file,header+padding+'\n');assert.equal((await scan()).complete,true);
  appendFileSync(file,Buffer.concat([Buffer.from(padding.slice(0,-3)),Buffer.from([0xc3,0x22,0x7d,0x7d,10])]));
  assert.equal((await scan()).status,'unavailable');
});

test('长会话头可从任意旧读入口核验，原位重写使已保存的接缝失效',async t=>{
  const file=path.join(temporary(t),'long-head.jsonl'),id='long-head';
  const line=(type:string,payload:object)=>JSON.stringify({type,payload})+'\r\n';
  const header=' \r\n'+line('session_meta',{id,base_instructions:'原生指令😀'.repeat(12000)});
  writeFileSync(file,header+line('event_msg',{type:'task_started',turn_id:'old'}));
  const old=await readCodexHistory(file,id,{tail:true});assert.equal(old.complete,true);assert.ok(old.cursor?.seam);
  writeFileSync(file,header+line('event_msg',{type:'task_started',turn_id:'new-and-longer'}));
  const resumed=await readCodexHistory(file,id,{cursor:old.cursor});assert.equal(resumed.status,'unavailable');
  assert.equal((await readCodexHistory(file,id,{tail:true})).complete,true);
});

test('按时间补证跨越旧回执后的长输出，轮换或同文件重写后从新历史核验',async t=>{
  const file=path.join(temporary(t),'since-reopen.jsonl'),id='since-reopen',since=Date.parse('2026-11-26T10:00:00Z');
  const write=(label:string,filler:number)=>{
    const rows=[
      {type:'session_meta',payload:{id}},
      {type:'event_msg',payload:{type:'task_started',turn_id:label}},
      {type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:label}},
      {type:'response_item',payload:{type:'function_call_output',call_id:label,output:JSON.stringify({messages:[{message_id:label}]})}},
      {type:'event_msg',payload:{type:'task_started',turn_id:'same-clock-turn'}},
    ].map(row=>JSON.stringify({timestamp:new Date(since).toISOString(),...row})).join('\n')+'\n';
    const line=JSON.stringify({type:'event_msg',payload:{type:'agent_reasoning',text:label+'x'.repeat(1024)}})+'\n';
    writeFileSync(file,rows+line.repeat(filler),'utf8');
  };
  write('first',4800);
  assert.deepEqual((await catchUpCodexHistory(file,id,since)).receipts.map(item=>item.messageId),['first']);
  assert.equal((await readCodexHistory(file,id,{since})).bytesRead,0);
  write('rewritten',5300);
  assert.deepEqual((await catchUpCodexHistory(file,id,since)).receipts.map(item=>item.messageId),['rewritten']);
  fs.renameSync(file,file+'.old');write('rotated',6000);
  assert.deepEqual((await catchUpCodexHistory(file,id,since)).receipts.map(item=>item.messageId),['rotated']);
});

test('回收补证无法及时定位早先轮次时，尾部正向回执仍可用但不能证明缺席',async t=>{
  const file=path.join(temporary(t),'suffix-receipt.jsonl'),id='suffix-receipt';
  const append=(rows:unknown[])=>appendFileSync(file,rows.map(value=>JSON.stringify(value)+'\n').join(''),'utf8');
  const since=Date.parse('2026-11-26T10:05:00Z'),token={id:'one',anchor:'received'},later={id:'two',anchor:'received'};
  append([{type:'session_meta',payload:{id}},{type:'event_msg',payload:{type:'task_started',turn_id:'old'},timestamp:'2026-11-26T10:00:00Z'},
    {type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:'outside'}},
    {type:'response_item',payload:{type:'function_call_output',call_id:'outside',output:{messages:[{message_id:'outside-budget'}]}}},
    {type:'response_item',payload:{type:'function_call',name:'send_message',namespace:'claude',call_id:'conflict'}}]);
  const text='a'.repeat(1024*1024);
  for(let chunk=0;chunk<34;chunk++)append([{type:'event_msg',payload:{type:'agent_reasoning',text}}]);
  append([
    {type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'mcp__claude',call_id:'latest'}},
    {type:'response_item',payload:{type:'function_call_output',call_id:'latest',name:'receive_messages',namespace:'claude',output:[
      {type:'input_text',text:JSON.stringify({room_receipt:token,messages:[{message_id:'received'}],notices:[{notice_id:'notice'}]})},
      {type:'input_text',text:JSON.stringify({room_receipt:later,messages:[{message_id:'received'}]})},
      {type:'input_text',text:JSON.stringify({messages:[{message_id:'received'}]})},
    ]}},
    {type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:'conflict'}},
    {type:'response_item',payload:{type:'function_call_output',call_id:'conflict',output:{messages:[{message_id:'duplicate-call'}]}}},
  ]);
  const pairs=(result:Awaited<ReturnType<typeof catchUpCodexHistory>>)=>result.receipts.map(value=>[value.messageId,value.roomReceipt]);
  const recent=[['received',token],['notice',token],['received',later],['received',undefined]];

  t.mock.method(performance,'now',()=>0);
  try{
    const result=await catchUpCodexHistory(file,id,since);
    assert.deepEqual(pairs(result),[...recent,['duplicate-call',undefined]]);
    assert.equal(result.complete,false);assert.equal(result.cursor,undefined);
    const middle=await catchUpCodexHistory(file,id,since);
    assert.equal(middle.complete,false);assert.ok(middle.cursor);
    assert.deepEqual(pairs(middle),[['outside-budget',undefined],...recent]);
    appendFileSync(file,'{"type":','utf8');
    const overlapping=await catchUpCodexHistory(file,id,since);
    assert.equal(overlapping.complete,false);
    assert.deepEqual(pairs(overlapping),[['outside-budget',undefined],...recent]);
    appendFileSync(file,'"event_msg","payload":{"type":"task_completed"}}\n','utf8');
    const complete=await catchUpCodexHistory(file,id,since);
    assert.equal(complete.complete,true);
    assert.deepEqual(pairs(complete),[['outside-budget',undefined],...recent]);
  }finally{t.mock.restoreAll();}
});

test('持久回执接受 Claude 工具的原生命名空间并拒绝不符的显式结果',async t=>{
  const dir=temporary(t),id='tool-namespaces',meta={type:'session_meta',payload:{id}},callId='call';
  const cases=[
    ['receive_messages','mcp__claude','mcp__claude__receive_messages',undefined,true],
    ['mcp__claude__read_messages',undefined,'read_messages','mcp__claude',true],
    ['receive_messages','claude',undefined,'mcp__claude',true],
    ['receive_messages','other',undefined,undefined,false],
    ['mcp__claude__receive_messages','other',undefined,undefined,false],
    ['receive_messages','claude','receive_messages','other',false],
    ['receive_messages','claude',undefined,'other',false],
    ['receive_messages','mcp__claude','read_messages','claude',false],
    ['read_messages','claude','mcp__other__read_messages',undefined,false],
  ] as const;
  for(const [index,[name,namespace,outputName,outputNamespace,valid]] of cases.entries()){
    const file=path.join(dir,String(index)+'.jsonl');
    const rows=[meta,{type:'response_item',payload:{type:'function_call',call_id:callId,name,namespace}},
      {type:'response_item',payload:{type:'function_call_output',call_id:callId,name:outputName,namespace:outputNamespace,output:{messages:[{message_id:'native'}]}}}];
    writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
    const evidence=await readCodexHistory(file,id);
    assert.equal(evidence.complete,true,String(index));
    assert.deepEqual(evidence.receipts.map(receipt=>receipt.messageId),valid?['native']:[],String(index));
  }
});

test('旧版修复扫描检查点保留跨批调用配对，缓存被释放后仍可继续验证',async t=>{
  const dir=temporary(t),file=path.join(dir,'repair.jsonl'),meta={type:'session_meta',payload:{id:'repair'}},call={type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:'nxbridge-repair'}};
  writeFileSync(file,[meta,call,{type:'event_msg',payload:{type:'agent_message',message:'x'.repeat(10*1024*1024)}}].map(v=>JSON.stringify(v)).join('\n')+'\n','utf8');
  const first=await readCodexHistory(file,'repair',{checkpoint:true});assert.equal(first.complete,false);assert.ok(first.checkpoint);
  for(let i=0;i<17;i++){const other=path.join(dir,'evict-'+i);writeFileSync(other,JSON.stringify({type:'session_meta',payload:{id:String(i)}})+'\n');await readCodexHistory(other,String(i));}
  appendFileSync(file,JSON.stringify({type:'response_item',payload:{type:'function_call_output',call_id:'nxbridge-repair',output:JSON.stringify({messages:[{message_id:'repaired'}]})}})+'\n','utf8');
  let result=await readCodexHistory(file,'repair',{checkpoint:true,resume:first.checkpoint});for(let i=0;i<30&&!result.complete;i++)result=await readCodexHistory(file,'repair',{checkpoint:true,resume:result.checkpoint});
  assert.equal(result.complete,true);assert.equal(result.receipts[0]?.messageId,'repaired');assert.equal(result.checkpoint,undefined);
});

for(const name of ['receive_messages','mcp__claude__receive_messages','read_messages','mcp__claude__read_messages'])test('持久历史仅认可同一线程内完整、唯一、有序的 '+name+' 调用与结果',async t=>{
  const file=path.join(temporary(t),'history.jsonl'),meta={type:'session_meta',payload:{id:'thread'}},call={type:'response_item',payload:{type:'function_call',call_id:'call',name:'receive_messages',namespace:'claude',arguments:'{}'}},output={type:'response_item',payload:{type:'function_call_output',call_id:'call',output:JSON.stringify({messages:[{message_id:'message',message:'原文'}]})}};
  let sequence=0;const read=async(rows:unknown[],id='thread')=>{const filename=file+sequence++;writeFileSync(filename,rows.map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');return readCodexHistory(filename,id);};
  call.payload.name=name;
  const good=await read([meta,call,output]);assert.equal(good.status,'supported');assert.deepEqual(good.receipts.map(item=>[item.callId,item.messageId]),[['call','message']]);
  for(const rows of [[meta,call],[meta,output],[meta,output,call],[meta,call,call,output],[meta,call,output,output],[meta,{...call,payload:{...call.payload,name:'send_message'}},output],[meta,call,{...output,payload:{...output.payload,call_id:'other'}}]])assert.equal((await read(rows)).receipts.length,0);
  assert.equal((await read([meta,call,output],'other')).status,'unsupported');
  writeFileSync(file,[meta,call,output].map(row=>JSON.stringify(row)).join('\n')+'\n{"type":','utf8');const partial=await readCodexHistory(file,'thread');assert.equal(partial.status,'supported');assert.equal(partial.complete,false);assert.equal(partial.receipts.length,1);
  writeFileSync(file,JSON.stringify(meta)+'\n{"type":\n'+JSON.stringify(call)+'\n','utf8');
  const damaged=await readCodexHistory(file,'thread');assert.equal(damaged.status,'supported');assert.equal(damaged.complete,false);
});

test('原生坏行整条跳过，保留独立回执，缺口不能证明消息未提交或跨进程跳过',async t=>{
  const file=path.join(temporary(t),'damaged-receipts.jsonl'),id='damaged-receipts';
  const line=(type:string,payload:object)=>JSON.stringify({type,payload})+'\n';
  const call=(call_id:string)=>line('response_item',{type:'function_call',call_id,name:'receive_messages',namespace:'claude'});
  const result=(call_id:string)=>line('response_item',{type:'function_call_output',call_id,output:JSON.stringify({messages:[{message_id:call_id}]})});
  writeFileSync(file,line('session_meta',{id})+call('before')+result('before')+call('cross'));
  await readCodexHistory(file,id,{checkpoint:true});
  appendFileSync(file,Buffer.concat([Buffer.alloc(2032),Buffer.from(call('glued')+result('glued')+result('cross')+call('after')+result('after'))]));
  const repaired=await readCodexHistory(file,id,{checkpoint:true});
  assert.equal(repaired.status,'supported');assert.equal(repaired.complete,false);assert.equal(repaired.checkpoint,undefined);
  assert.deepEqual(repaired.receipts.map(receipt=>receipt.messageId),['before','after']);
  assert.equal(repaired.cursor?.offset,fs.statSync(file).size);
  const fresh=await readCodexHistory(file,id,{tail:true});appendFileSync(file,call('new')+result('new'));
  const later=await readCodexHistory(file,id,{cursor:fresh.cursor});
  assert.equal(later.complete,true);assert.deepEqual(later.receipts.map(receipt=>receipt.messageId),['new']);
  appendFileSync(file,Buffer.from([0xc3,10]));
  assert.equal((await readCodexHistory(file,id)).status,'unavailable');
});

test('大历史只读取新增完整行；部分尾行不抹掉已验证回执，也不能证明调用缺席',async t=>{
  const file=path.join(temporary(t),'large.jsonl'),meta=JSON.stringify({type:'session_meta',payload:{id:'large'}})+'\n',text=JSON.stringify({type:'response_item',payload:{type:'message',content:'中'.repeat(6000)}})+'\n';
  writeFileSync(file,meta+text.repeat(1024),'utf8');const cold=performance.now();await readCodexHistory(file,'large');const coldMs=performance.now()-cold,warm=performance.now();for(let i=0;i<50;i++)await readCodexHistory(file,'large');const warmMs=performance.now()-warm;
  const call={type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:'appended'}},output={type:'response_item',payload:{type:'function_call_output',call_id:'appended',output:[{type:'input_text',text:'Wall time: 4.0690 seconds\nOutput:'},{type:'input_text',text:JSON.stringify({messages:[{message_id:'once'}]})}]}};
  appendFileSync(file,JSON.stringify(call)+'\n'+JSON.stringify(output)+'\n{"type":','utf8');const partial=await readCodexHistory(file,'large');assert.equal(partial.complete,false);assert.equal(partial.receipts[0]?.messageId,'once');
  appendFileSync(file,'"event_msg","payload":{"type":"task_started","turn_id":"next"}}\n','utf8');const finished=await readCodexHistory(file,'large');assert.equal(finished.complete,true);assert.equal(finished.receipts.length,1);
  t.diagnostic(JSON.stringify({bytes:Buffer.byteLength(meta+text.repeat(1024)),coldMs,warm50Ms:warmMs}));
});

test('普通输出按旧版解码结果保留检查点，跨块与缓存释放不改变调用或回执',async t=>{

  const legacyMessages=(output:any):any[]=>{
    if(typeof output==='string'){try{return legacyMessages(JSON.parse(output));}catch{return[];}}
    if(Array.isArray(output))return output.filter(item=>item?.type==='text'||item?.type==='input_text').flatMap(item=>legacyMessages(item.text));
    if(!output||typeof output!=='object')return[];
    if(Array.isArray(output.messages)||Array.isArray(output.notices))return[...(output.messages??[]),...(output.notices??[]).map((notice:any)=>({message_id:notice?.notice_id}))];
    return Array.isArray(output.content)?output.content.filter((item:any)=>item?.type==='text').flatMap((item:any)=>legacyMessages(item.text)):[];
  };
  const dir=temporary(t),file=path.join(dir,'ordinary-checkpoint.jsonl'),sessionId='ordinary-checkpoint',turnId='ordinary-turn';
  const rows:any[]=[{type:'session_meta',payload:{id:sessionId}},{type:'event_msg',payload:{type:'task_started',turn_id:turnId}}];
  const calls=new Map<string,{count:number;receive:boolean;turnId:string;tool?:'receive_messages'}>(),outputs=new Map<string,{count:number;ids:string[];itemId:string;afterCall:boolean}>(),receipts:any[]=[];
  const call=(id:string,receive:boolean,name?:string)=>{
    rows.push({type:'response_item',payload:{type:'function_call',call_id:id,name:name??(receive?'receive_messages':'exec_command'),namespace:receive?'claude':'functions'}});
    calls.set(id,{count:(calls.get(id)?.count??0)+1,receive,turnId,...(receive?{tool:'receive_messages' as const}:{})});
  };
  const output=(id:string,value:unknown,extra:Record<string,unknown>={},valid=true)=>{
    rows.push({type:'response_item',payload:{type:'function_call_output',call_id:id,output:value,...extra}});
    const ids=valid?legacyMessages(value).flatMap(message=>typeof message?.message_id==='string'&&message.message_id?[message.message_id]:[]):[];
    outputs.set(id,{count:(outputs.get(id)?.count??0)+1,ids,itemId:typeof extra.id==='string'?extra.id:id,afterCall:calls.has(id)});
    return ids;
  };
  const nested={messages:[{message_id:'message-a'},{message_id:''},{message_id:23},{message_id:'message-a'}],notices:[{notice_id:'notice-b'}]};
  const values:unknown[]=[
    'Wall time: 1.2 seconds\nOutput:\n{"messages":[{"message_id":"plain-text-only"}]}',
    '', ' \r\n\t', '42', 'false', 'null', '{broken', '[broken', '"unterminated',
    JSON.stringify(nested),JSON.stringify(JSON.stringify(nested)),JSON.stringify('ordinary text'),
    '\uFEFF'+JSON.stringify(nested),
    [{type:'input_text',text:'Chunk ID: ordinary'},{type:'text',text:JSON.stringify(nested)},{type:'image',text:JSON.stringify(nested)}],
    {content:[{type:'text',text:JSON.stringify([{type:'text',text:JSON.stringify(nested)}])},{type:'input_text',text:JSON.stringify(nested)}]},
    JSON.stringify({messages:{invalid:true},notices:[]}),null,23,
  ];
  for(const [index,value] of values.entries())for(const kind of ['ordinary','receive','unknown','duplicate'] as const){
    const id=kind+'-'+index;
    if(kind!=='unknown')call(id,kind==='receive');
    if(kind==='duplicate')call(id,false);
    const itemId='item-'+id,ids=output(id,value,{id:itemId});
    if(kind==='receive')for(const messageId of ids)receipts.push({messageId,turnId,itemId,callId:id});
  }
  call('wrong-name',false);output('wrong-name',JSON.stringify(nested),{name:'exec_command'},false);
  call('wrong-namespace',false);output('wrong-namespace',JSON.stringify(nested),{namespace:'functions'},false);
  call('receive-name-other-namespace',false,'receive_messages');output('receive-name-other-namespace',JSON.stringify(nested));
  output('out-of-order',JSON.stringify(nested));call('out-of-order',true);
  call('repeated-output',true);output('repeated-output','ordinary text');output('repeated-output',JSON.stringify(nested));
  call('receive-across',true);call('ordinary-across',false);call('plain-across',false);
  const before={turnId,calls:[...calls],outputs:[...outputs]},expectedBefore=structuredClone(before),prefix=rows.map(row=>JSON.stringify(row)).join('\n')+'\n';

  writeFileSync(file,prefix+JSON.stringify({type:'event_msg',payload:{type:'agent_message',message:'x'.repeat(10*1024*1024)+JSON.stringify(nested)}})+'\n','utf8');
  const first=await readCodexHistory(file,sessionId,{checkpoint:true});assert.equal(first.status,'supported');assert.equal(first.complete,false);assert.ok(first.checkpoint);
  const state=(checkpoint:NonNullable<typeof first.checkpoint>)=>({turnId:checkpoint.turnId,calls:checkpoint.calls,outputs:checkpoint.outputs});
  assert.deepEqual(state(first.checkpoint),expectedBefore);assert.deepEqual(first.receipts,receipts);
  for(let index=0;index<17;index++){
    const other=path.join(dir,'eviction-'+index);writeFileSync(other,JSON.stringify({type:'session_meta',payload:{id:'eviction-'+index}})+'\n','utf8');await readCodexHistory(other,'eviction-'+index);
  }
  const suffixStart=rows.length,acrossValue=[{type:'input_text',text:'Wall time: 0.2 seconds'},{type:'text',text:JSON.stringify(nested)}];
  for(const messageId of output('receive-across',acrossValue))receipts.push({messageId,turnId,itemId:'receive-across',callId:'receive-across'});
  output('ordinary-across',JSON.stringify(nested));output('plain-across','Process exited with code 0\nOutput:\nordinary text');

  rows.push({type:'response_item',payload:{type:'function_call_output',output:JSON.stringify(nested)}});
  call('out-of-order',false);output('out-of-order','ordinary late output');
  appendFileSync(file,rows.slice(suffixStart).map(row=>JSON.stringify(row)).join('\n')+'\n{"type":','utf8');
  let result=await readCodexHistory(file,sessionId,{checkpoint:true,resume:first.checkpoint});
  for(let index=0;index<30&&result.status==='supported'&&result.cursor!.offset<Buffer.byteLength(prefix)+10*1024*1024;index++){
    assert.ok(result.checkpoint);assert.deepEqual(state(result.checkpoint),expectedBefore);
    result=await readCodexHistory(file,sessionId,{checkpoint:true,resume:result.checkpoint});
  }
  assert.equal(result.status,'supported');assert.equal(result.complete,false);assert.ok(result.checkpoint);
  assert.deepEqual(state(result.checkpoint),{turnId,calls:[...calls],outputs:[...outputs]});assert.deepEqual(result.receipts,receipts);
  const expectedCalls=[...new Set([...calls.keys(),...outputs.keys()])];assert.deepEqual(result.calls,expectedCalls);
  appendFileSync(file,'"event_msg","payload":{"type":"task_started","turn_id":"next-turn"}}\n','utf8');
  const finished=await readCodexHistory(file,sessionId,{checkpoint:true,resume:result.checkpoint});
  assert.equal(finished.complete,true);assert.equal(finished.checkpoint,undefined);assert.deepEqual(finished.receipts,receipts);assert.deepEqual(finished.calls,expectedCalls);
});
