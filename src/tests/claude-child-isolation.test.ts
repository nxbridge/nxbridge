import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {claudeChildFile,findClaudeChild,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {atomicJson} from '../shared/files.js';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

const record=(home:string,peerId:string,sessionId:string):ClaudeChildRecord=>({version:1,peerId,sessionId,cwd:home,address:'isolated-control',phase:'starting',hasSession:true,updatedAt:Date.now()});

test('目录扫描按成员隔离坏 JSON、版本和读取错误，指定自有成员仍保留未知',t=>{
  const home=temporary(t),good=record(home,'good-member','good-session'),bad=record(home,'bad-member','bad-session');mkdirSync(path.join(home,'run'));
  const goodFile=claudeChildFile(home,good.peerId),badFile=claudeChildFile(home,bad.peerId);atomicJson(goodFile,good);
  for(const bytes of ['', '{"private":"不能进入诊断的正文',JSON.stringify({...bad,version:2}),JSON.stringify({...bad,peerId:'other-member'})]){
    writeFileSync(badFile,bytes,'utf8');
    assert.deepEqual(findClaudeChild(home,good.sessionId),good);assert.deepEqual(findClaudeChild(home,good.sessionId,[good.peerId]),good);
    assert.equal(findClaudeChild(home,bad.sessionId),undefined);
    assert.throws(()=>findClaudeChild(home,bad.sessionId,[bad.peerId]),{code:'claude_child_unverified'});
    assert.equal(readFileSync(badFile,'utf8'),bytes);
  }
  atomicJson(badFile,bad);const read=fs.readFileSync;
  t.mock.method(fs,'readFileSync',((file:fs.PathOrFileDescriptor,...args:any[])=>{
    if(file===badFile)throw Object.assign(Error('权限拒绝'),{code:'EACCES'});
    return Reflect.apply(read,fs,[file,...args]);
  }) as typeof read);syncBuiltinESMExports();
  try{
    assert.deepEqual(findClaudeChild(home,good.sessionId,[good.peerId]),good);
    assert.throws(()=>findClaudeChild(home,bad.sessionId,[bad.peerId]),{code:'claude_child_unverified'});
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('两个完整托管记录仍保持会话歧义，不能靠已知成员或坏旁观文件放宽认领',t=>{
  const home=temporary(t),first=record(home,'first','shared'),second=record(home,'second','shared');mkdirSync(path.join(home,'run'));
  atomicJson(claudeChildFile(home,first.peerId),first);atomicJson(claudeChildFile(home,second.peerId),second);
  writeFileSync(claudeChildFile(home,'unrelated'),'','utf8');
  for(const members of [[],[first.peerId],[first.peerId,second.peerId]])assert.throws(()=>findClaudeChild(home,'shared',members),{code:'ambiguous_endpoint'});
});

test('目录读取期间新出现的自有未知记录也必须核验，不能套用之前的缺失观察',t=>{
  const home=temporary(t),directory=path.join(home,'run'),file=claudeChildFile(home,'starting-member');mkdirSync(directory);
  const list=fs.readdirSync;let published=false;
  t.mock.method(fs,'readdirSync',((folder:fs.PathLike,...args:any[])=>{
    if(folder===directory&&!published){published=true;writeFileSync(file,'','utf8');}
    return Reflect.apply(list,fs,[folder,...args]);
  }) as typeof list);syncBuiltinESMExports();
  try{assert.throws(()=>findClaudeChild(home,'starting-session',['starting-member']),{code:'claude_child_unverified'});assert.equal(published,true);}
  finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('Linux 登记跳过其他成员的坏托管记录，同历史的其他原生窗口也不阻塞当前窗口',{skip:process.platform!=='linux'},async t=>{
  const {store,broker,c}=fixture(t),home=broker.home;mkdirSync(path.join(home,'run'),{recursive:true});
  const input=registration('claude',c.sessionId!,{endpoint:store.endpoint(c.id)!}),other=store.register({...input,endpoint:{...input.endpoint,pid:process.pid+1,procStart:'other-generation',address:'other-inbox',epoch:'other-window'}});
  assert.notEqual(other.id,c.id);
  const badFile=claudeChildFile(home,other.id);writeFileSync(badFile,'{"private":"其他成员的坏记录','utf8');
  const result=await broker.dispatch('register',input) as Peer;
  assert.equal(result.id,c.id);assert.equal(store.peer(other.id).sessionId,c.sessionId);assert.equal(readFileSync(badFile,'utf8'),'{"private":"其他成员的坏记录');
});

test('Linux 当前成员或已知启动意图的坏托管记录仍阻止登记覆盖',{skip:process.platform!=='linux'},async t=>{
  const {store,broker,c}=fixture(t),home=broker.home;mkdirSync(path.join(home,'run'),{recursive:true});
  const ownFile=claudeChildFile(home,c.id);writeFileSync(ownFile,'','utf8');
  await assert.rejects(broker.dispatch('register',registration('claude',c.sessionId!,{endpoint:store.endpoint(c.id)!})),{code:'claude_child_unverified'});
  assert.equal(store.peer(c.id).sessionId,c.sessionId);assert.equal(readFileSync(ownFile,'utf8'),'');
  const starting=store.placeholder('claude',home),startingFile=claudeChildFile(home,starting.id);writeFileSync(startingFile,'{"version":','utf8');
  await assert.rejects(broker.dispatch('register',registration('claude','new-native',{ownedLaunch:{peerId:starting.id,launchId:randomUUID()},endpoint:{mode:'claude-inbox',address:'new-inbox',epoch:'new-native',pid:process.pid+2,procStart:'new-generation',configHome:home}})),{code:'claude_child_unverified'});
  assert.equal(store.peer(starting.id).sessionId,null);assert.equal(readFileSync(startingFile,'utf8'),'{"version":');
});
