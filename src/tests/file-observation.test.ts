import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { settleFileRead, readJsonAfterWrite } from '../shared/file-observation.js';
import { atomicJson } from '../shared/files.js';
import { temporary } from './support/temporary.js';

test('完整文件观察只读取一次，不进入等待路径',async()=>{
  let reads=0;
  assert.equal(await settleFileRead(()=>{reads++;return'完整';},()=>false,performance.now()+1000),'完整');
  assert.equal(reads,1);
});

test('有界观察在读取前及两次补读之间响应取消和调用方围栏',async t=>{
  const controller=new AbortController(),reason=Error('调用已取消');controller.abort(reason);let reads=0;
  await assert.rejects(settleFileRead(()=>{reads++;return false;},()=>true,performance.now()+5000,{signal:controller.signal}),error=>error===reason);
  assert.equal(reads,0);
  let cancelled=false;const timer=setTimeout(()=>{cancelled=true;},40);t.after(()=>clearTimeout(timer));
  const start=performance.now();
  await assert.rejects(settleFileRead(()=>false,()=>true,performance.now()+5000,{guard:()=>{if(cancelled)throw reason;}}),error=>error===reason);
  assert.ok(performance.now()-start<1500);
});

test('外部宿主的半截 JSON 补完后按同一文件重新确认',async t=>{
  const filename=path.join(temporary(t),'native.json');

  writeFileSync(filename,'{"sessionId":','utf8');
  const repair=setTimeout(()=>atomicJson(filename,{sessionId:'原会话'}),20);t.after(()=>clearTimeout(repair));
  assert.deepEqual(await readJsonAfterWrite(filename,performance.now()+1000),{sessionId:'原会话'});
});

test('未补完的证据在期限后交还原结果，不改写错误分类',async t=>{
  let reads=0;
  const observation=await settleFileRead(()=>{reads++;return{pending:true};},value=>value.pending,performance.now()+40);
  assert.equal(observation.pending,true);assert.ok(reads>=1);
  const filename=path.join(temporary(t),'invalid.json');writeFileSync(filename,'{','utf8');
  await assert.rejects(readJsonAfterWrite(filename,performance.now()+40),SyntaxError);
});

test('只有已知仍在发布的缺失文件才等待，普通缺失立即保留 ENOENT',async t=>{
  const filename=path.join(temporary(t),'native.json');
  await assert.rejects(readJsonAfterWrite(filename,performance.now()+1000),{code:'ENOENT'});
  const publish=setTimeout(()=>atomicJson(filename,{pid:123}),20);t.after(()=>clearTimeout(publish));
  assert.deepEqual(await readJsonAfterWrite(filename,performance.now()+1000,{missing:true}),{pid:123});
  let reads=0;const denied=Object.assign(new Error('无权读取'),{code:'EACCES'});
  await assert.rejects(settleFileRead(()=>{reads++;throw denied;},()=>true,performance.now()+1000),error=>error===denied);
  assert.equal(reads,1);
});
