import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {readCompleteJsonl} from './support/jsonl.js';
import {temporary} from './support/temporary.js';

test('实时 JSONL 在换行提交后才暴露记录，保留已经完成的前缀',t=>{
  const file=path.join(temporary(t),'events.jsonl');
  assert.deepEqual(readCompleteJsonl(file),[]);
  writeFileSync(file,'','utf8');assert.deepEqual(readCompleteJsonl(file),[]);
  writeFileSync(file,'{"event":"中文"}','utf8');assert.deepEqual(readCompleteJsonl(file),[]);
  appendFileSync(file,'\r\n{"event":','utf8');assert.deepEqual(readCompleteJsonl(file),[{event:'中文'}]);
  appendFileSync(file,'"第二条"}\n{"event":"待提交"}','utf8');
  assert.deepEqual(readCompleteJsonl(file),[{event:'中文'},{event:'第二条'}]);
  appendFileSync(file,'\n','utf8');
  assert.deepEqual(readCompleteJsonl(file),[{event:'中文'},{event:'第二条'},{event:'待提交'}]);
});

test('实时 JSONL 的完整坏行不能被后面的未完成行掩盖',t=>{
  const file=path.join(temporary(t),'events.jsonl');
  for(const text of ['\n',' \r\n','{"bad":}\n','{"ok":true}\n{"bad":}\n{"pending":']){
    writeFileSync(file,text,'utf8');assert.throws(()=>readCompleteJsonl(file),SyntaxError);
  }
});

test('实时 JSONL 不把读取错误当成尚未发布',t=>{
  assert.throws(()=>readCompleteJsonl(temporary(t)));
});
