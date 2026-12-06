import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{mkdirSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {assertClaudeSession} from '../hosts/claude/claude-session.js';
import {temporary} from './support/temporary.js';

test('通知事务遇到半条登记只保留未知，明确换会话或进程代次才报告切换',t=>{
  const home=temporary(t),native={pid:42,procStart:'native-generation'},file=path.join(home,'sessions','42.json'),record={sessionId:'current',procStart:native.procStart};
  mkdirSync(path.dirname(file));
  for(const content of ['{"private":"不能进入诊断的正文',JSON.stringify(null),JSON.stringify({sessionId:'current'})]){
    writeFileSync(file,content,'utf8');
    assert.throws(()=>assertClaudeSession(home,'current',native),error=>{assert.equal((error as {code:string}).code,'claude_session_unverified');assert.equal(String(error).includes('不能进入诊断的正文'),false);return true;});
  }
  for(const changed of [{...record,sessionId:'new-session'},{...record,procStart:'new-generation'}]){
    writeFileSync(file,JSON.stringify(changed),'utf8');assert.throws(()=>assertClaudeSession(home,'current',native),{code:'session_changed'});
  }
  writeFileSync(file,JSON.stringify(record),'utf8');assert.doesNotThrow(()=>assertClaudeSession(home,'current',native));
  const read=fs.readFileSync;let reads=0;
  t.mock.method(fs,'readFileSync',((name:fs.PathOrFileDescriptor,...args:any[])=>name===file&&++reads===1?'{"sessionId":':Reflect.apply(read,fs,[name,...args])) as typeof read);syncBuiltinESMExports();
  try{assert.doesNotThrow(()=>assertClaudeSession(home,'current',native));assert.equal(reads,2);}
  finally{t.mock.restoreAll();syncBuiltinESMExports();}
});
