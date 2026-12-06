import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {appendFileSync,statSync,writeFileSync} from 'node:fs';
import {open,type FileHandle} from 'node:fs/promises';
import {durable} from '../hosts/codex/codex-runtime-work.js';
import {temporary} from './support/temporary.js';

const header=JSON.stringify({type:'session_meta',payload:{id:'root'}})+'\n';
const complete=JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'last'}})+'\n';
const padding=(bytes:number)=>{
  const line=JSON.stringify({type:'event_msg',payload:{type:'token_count',padding:'x'.repeat(4096)}})+'\n';
  return line.repeat(Math.ceil(bytes/line.length));
};
const thread=(file:string)=>({id:'root',path:file,cwd:'',turns:[{id:'last',status:'completed'}]});

test('大型持久历史核验只读取有界尾部，结束记录仍完整解析',async t=>{
  const file=path.join(temporary(t),'large-history.jsonl');
  writeFileSync(file,header+padding(32*1024*1024)+complete,'utf8');
  const handle=await open(file,'r'),original=handle.read;await handle.close();
  let bytesRead=0;
  t.mock.method(Object.getPrototypeOf(handle),'read',function(this:FileHandle,...args:unknown[]){
    bytesRead+=args[2] as number;return Reflect.apply(original,this,args);
  });
  await durable(thread(file));
  assert.ok(bytesRead<20*1024*1024,`不应扫描整份 ${statSync(file).size} 字节历史，实际读取 ${bytesRead}`);
});

test('结束事件早于尾窗、跨越首行边界或包含转义 ID 时回到完整读取',async t=>{
  const file=path.join(temporary(t),'fallback-history.jsonl'),before=padding(17*1024*1024);
  const terminal=(characters:number)=>JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'last',padding:'界'.repeat(characters)}})+'\n';
  for(const history of [
    header+complete+before,
    header+before+terminal(512*1024)+padding(15*1024*1024),
    header+before+complete.replace('last','l\\u0061st'),
  ]){
    writeFileSync(file,history,'utf8');await durable(thread(file));
  }
  writeFileSync(file,header+before+terminal(2*1024*1024),'utf8');
  await assert.rejects(durable(thread(file)),{code:'history_not_persisted'});
});

test('尾部的近似结束事件不能替代有效 UTF-8、JSON 和完整末行',async t=>{
  const file=path.join(temporary(t),'unproven-history.jsonl'),before=header+padding(17*1024*1024);
  for(const ending of [complete.replace('task_complete','task_started'),complete.replace('last','another'),complete.replace('}}','}'),complete+'{"type":']){
    writeFileSync(file,before+ending,'utf8');await assert.rejects(durable(thread(file)),{code:'history_not_persisted'});
  }
  writeFileSync(file,Buffer.concat([Buffer.from(before+complete.trimEnd()),Buffer.from([0xff,10])]));
  await assert.rejects(durable(thread(file)),{code:'history_invalid_utf8'});

  writeFileSync(file,Buffer.concat([Buffer.from(header+complete+padding(17*1024*1024)+'last'),Buffer.from([0xff,10])]));
  await durable(thread(file));
});

test('尾部证明读中一次追加会重新核验稳定快照，持续变化时仍拒绝重启',async t=>{
  const file=path.join(temporary(t),'changed-history.jsonl');
  writeFileSync(file,header+padding(17*1024*1024)+complete,'utf8');
  const handle=await open(file,'r'),original=handle.read;await handle.close();let changed=false,repeated=false;
  t.mock.method(Object.getPrototypeOf(handle),'read',async function(this:FileHandle,...args:unknown[]){
    const result=await Reflect.apply(original,this,args);
    if((!changed||repeated)&&typeof args[3]==='number'&&args[3]>0){changed=true;appendFileSync(file,'{}\n','utf8');}
    return result;
  });
  await durable(thread(file));assert.equal(changed,true);repeated=true;
  await assert.rejects(durable(thread(file),performance.now()+100),error=>['history_changed','timeout'].includes((error as {code:string}).code));
});

test('末轮或首行尚未发布完整时只在失败后等待新快照，补齐后保留全部证明条件',async t=>{
  const file=path.join(temporary(t),'publishing-history.jsonl');
  for(const partial of ['{"type":"session_meta"',header,header+complete.trimEnd()]){
    writeFileSync(file,partial,'utf8');
    const publishing=setTimeout(()=>writeFileSync(file,header+complete,'utf8'),10);t.after(()=>clearTimeout(publishing));
    await durable(thread(file),performance.now()+500);
  }
});
