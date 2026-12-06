import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {appendFileSync,writeFileSync} from 'node:fs';
import {readCodexHistory} from '../hosts/codex/codex-history.js';
import {BridgeError} from '../shared/errors.js';
import type {CodexThread} from '../hosts/codex/adapter.js';
import {fixture} from './support/broker-fixture.js';
import {temporary} from './support/temporary.js';

test('重启补证遇到未完整首行或缓存半行时等待发布，未知消息仍不重发',async t=>{
  for(const cut of ['header','output']){
    const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),found=f.store.accept(pair,f.c,'已有调用结果','receipt-'+cut),unknown=f.store.accept(pair,f.c,'仍然未知','unknown-'+cut);
    f.store.claim(found.id);f.store.claim(unknown.id);f.store.recover();
    const file=path.join(temporary(t),'history.jsonl'),full=[
      {type:'session_meta',payload:{id:f.x.sessionId}},
      {type:'event_msg',payload:{type:'task_started',turn_id:'receipt-turn'}},
      {type:'response_item',payload:{type:'function_call',name:'receive_messages',namespace:'claude',call_id:'receipt-call'}},
      {type:'response_item',payload:{type:'function_call_output',call_id:'receipt-call',output:{messages:[{message_id:found.id}]}}},
    ].map(value=>JSON.stringify(value)).join('\n')+'\n';
    const offset=cut==='header'?8:full.length-1;writeFileSync(file,full.slice(0,offset),'utf8');
    const initial=await readCodexHistory(file,f.x.sessionId!,{checkpoint:true});assert.equal(initial.pending,true);
    assert.equal(initial.status,cut==='header'?'unavailable':'supported','半写首行不是格式不兼容，不能提示用户修复');
    const cached=await readCodexHistory(file,f.x.sessionId!,{checkpoint:true});
    if(cut==='output')assert.equal(cached.bytesRead,0);
    const publishing=setTimeout(()=>appendFileSync(file,full.slice(offset),'utf8'),10);t.after(()=>clearTimeout(publishing));
    const verifier=f.broker as unknown as {verifyCodexRestartHistory(peer:typeof f.x,thread:CodexThread,guard:()=>void):Promise<Set<string>>};
    const absent=await verifier.verifyCodexRestartHistory(f.x,{id:f.x.sessionId!,cwd:'',path:file},()=>{});
    assert.equal(f.store.message(found.id).state,'contextObserved');assert.equal(absent.has(found.id),false);
    assert.equal(absent.has(unknown.id),true);assert.equal(f.store.message(unknown.id).state,'unknown');
    assert.equal(f.store.message(found.id).attempts,1);assert.equal(f.store.message(unknown.id).attempts,1);
    assert.equal(f.codex.woken.length,0);assert.equal(f.codex.injected.length,0);assert.equal(f.codex.created.length,0);
  }
});

test('历史半行一直未发布则保留未知，等待期间会话变化立即撤销补证',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),message=f.store.accept(pair,f.c,'未能确认','held');
  f.store.claim(message.id);f.store.recover();
  const file=path.join(temporary(t),'pending-history.jsonl');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:f.x.sessionId}})+'\n{"type":','utf8');
  const verifier=f.broker as unknown as {verifyCodexRestartHistory(peer:typeof f.x,thread:CodexThread,guard:()=>void):Promise<Set<string>>},thread={id:f.x.sessionId!,cwd:'',path:file};
  await assert.rejects(verifier.verifyCodexRestartHistory(f.x,thread,()=>{}),{code:'history_read_unverified'});
  let changed=false;const changing=setTimeout(()=>{changed=true;},10);t.after(()=>clearTimeout(changing));
  await assert.rejects(verifier.verifyCodexRestartHistory(f.x,thread,()=>{if(changed)throw new BridgeError('session_changed','隔离会话已切换');}),{code:'session_changed'});
  assert.equal(f.store.message(message.id).state,'unknown');assert.equal(f.store.message(message.id).attempts,1);
  assert.equal(f.codex.woken.length,0);assert.equal(f.codex.injected.length,0);assert.equal(f.codex.created.length,0);
});
