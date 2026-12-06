import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {writeFileSync} from 'node:fs';
import {open,type FileHandle} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {readCodexRolloutHeader,withRolloutSync} from '../hosts/codex/codex-rollout.js';
import {temporary} from './support/temporary.js';

const header=(id:string)=>JSON.stringify({type:'session_meta',payload:{id}})+'\n';

test('未完整发布的首条身份短暂重读，新快照完整后才能采用',async t=>{
  const file=path.join(temporary(t),'header.jsonl');writeFileSync(file,'{"type":"session_meta"','utf8');
  const publishing=setTimeout(()=>writeFileSync(file,header('root'),'utf8'),10);t.after(()=>clearTimeout(publishing));
  assert.equal((await readCodexRolloutHeader(file,'root',performance.now()+200))?.meta.id,'root');
  writeFileSync(file,'{"type":','utf8');
  assert.equal(await readCodexRolloutHeader(file,'root',performance.now()+20),undefined);
});

test('完整的异会话身份立即拒绝，已耗尽的读取期限不再重新打开文件',async t=>{
  const file=path.join(temporary(t),'identity.jsonl');writeFileSync(file,header('other'),'utf8');
  const handle=await open(file,'r'),original=handle.read;await handle.close();
  let reads=0,clock=0,expire=false;
  t.mock.method(Object.getPrototypeOf(handle),'read',async function(this:FileHandle,...args:unknown[]){
    reads++;const result=await Reflect.apply(original,this,args);if(expire)clock=2;return result;
  });
  assert.equal(await readCodexRolloutHeader(file,'root'),undefined);assert.equal(reads,1);
  writeFileSync(file,'{"type":','utf8');reads=0;expire=true;
  t.mock.method(performance,'now',()=>clock);
  assert.equal(await readCodexRolloutHeader(file,'root',1),undefined);assert.equal(reads,1);
});

test('同步证据读取只在不完整快照后立即重开一次，不把半行当成身份',t=>{
  const file=path.join(temporary(t),'sync-header.jsonl');writeFileSync(file,'{"type":','utf8');
  const original=fs.readSync;let published=false,proofs=0;
  t.mock.method(fs,'readSync',function(...args:unknown[]){
    const count=Reflect.apply(original,fs,args);
    if(!published){published=true;writeFileSync(file,header('root'),'utf8');}
    return count;
  });
  syncBuiltinESMExports();t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  assert.equal(withRolloutSync(file,'root',(_fd,_stat,value)=>{proofs++;return value.meta.id;}),'root');
  assert.equal(proofs,1);
});
