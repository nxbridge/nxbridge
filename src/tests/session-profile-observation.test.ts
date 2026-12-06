import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{appendFileSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {assertSessionProfileAvailable,planCodexResume,readAppliedSessionSettings,readSessionProfile,settleSessionProfile} from '../hosts/codex/codex-session-profile.js';
import {planExactCodexRecycle} from '../hosts/codex/codex-recycle.js';
import {isCodexRecycleTransientObservation} from '../broker/recovery/codex-recycle.js';
import {temporary} from './support/temporary.js';

const row=(type:string,payload:object)=>JSON.stringify({type,payload})+'\n';
const history=(id:string,model='fixture')=>row('session_meta',{id})+row('turn_context',{model,permission_profile:{type:'disabled'}});

test('首条元数据尚未写完时观察仍立即返回，完整设置核验等待同一记录补完',async t=>{
  const file=path.join(temporary(t),'first-header.jsonl'),id='first-header',bytes=history(id),split=bytes.indexOf(id)+3;
  writeFileSync(file,bytes.slice(0,split),'utf8');
  const observation=await readSessionProfile(file,id);
  assert.equal(observation.verified,false);assert.equal(observation.pendingTail,true);
  const timer=setTimeout(()=>appendFileSync(file,bytes.slice(split),'utf8'),60);t.after(()=>clearTimeout(timer));
  const complete=await readAppliedSessionSettings(file,id);
  assert.equal(complete.verified,true);assert.equal(complete.complete,true);assert.equal(complete.settings.model,'fixture');
  assert.equal(complete.offset,Buffer.byteLength(bytes));
});

test('文件刚被替换或首次发布时有界补读，真正缺失仍保留缺失分类',async t=>{
  const directory=temporary(t),file=path.join(directory,'publishing.jsonl'),id='publishing';
  assert.equal((await readSessionProfile(file,id)).readFailure,'missing');
  const timer=setTimeout(()=>writeFileSync(file,history(id),'utf8'),40);t.after(()=>clearTimeout(timer));
  const complete=await settleSessionProfile(()=>readSessionProfile(file,id),performance.now()+1000);
  assert.equal(complete.verified,true);assert.equal(complete.complete,true);
  const absent=await settleSessionProfile(()=>readSessionProfile(path.join(directory,'absent.jsonl'),id),performance.now()+50);
  assert.equal(absent.readFailure,'missing');assert.equal(absent.verified,false);
});

test('读取途中改写历史只保留待复核，不伪装成错误身份或权限改变',async t=>{
  const file=path.join(temporary(t),'changing.jsonl'),id='changing';writeFileSync(file,history(id),'utf8');
  const read=fs.read;let changed=false;
  t.mock.method(fs,'read',((...args:any[])=>{
    const callback=args.pop();
    return Reflect.apply(read,fs,[...args,(error:unknown,count:number,buffer:Buffer)=>{
      if(!changed){changed=true;writeFileSync(file,history(id,'changed-model'),'utf8');}
      callback(error,count,buffer);
    }]);
  }) as typeof read);syncBuiltinESMExports();
  try{
    const partial=await readSessionProfile(file,id);
    assert.equal(partial.readFailure,'changed');assert.equal(partial.verified,false);
    assert.throws(()=>planExactCodexRecycle(partial,process.cwd()),{code:'history_read_unverified'});
    const complete=await settleSessionProfile(()=>readSessionProfile(file,id),performance.now()+1000);
    assert.equal(complete.verified,true);assert.equal(complete.settings.model,'changed-model');
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('读取权限或 I/O 失败立即保留未知且不轮询，恢复流程仍可稍后复核',async t=>{
  const file=path.join(temporary(t),'unavailable.jsonl'),id='unavailable';writeFileSync(file,history(id),'utf8');
  const open=fs.openSync;let attempts=0;
  t.mock.method(fs,'openSync',((name:fs.PathLike,...args:any[])=>{
    if(name===file){attempts++;throw Object.assign(Error('不能进入诊断的原始内容'),{code:'EACCES'});}
    return Reflect.apply(open,fs,[name,...args]);
  }) as typeof open);syncBuiltinESMExports();
  try{
    const profile=await settleSessionProfile(()=>readSessionProfile(file,id),performance.now()+1000);
    assert.equal(profile.readFailure,'unavailable');assert.equal(attempts,1);
    for(const validate of [()=>assertSessionProfileAvailable(profile),()=>planCodexResume(id,profile,process.cwd(),{exact:true}),()=>planExactCodexRecycle(profile,process.cwd())])
      assert.throws(validate,error=>{assert.equal((error as {code:string}).code,'history_read_unverified');assert.equal(String(error).includes('不能进入诊断的原始内容'),false);return true;});
    assert.equal(isCodexRecycleTransientObservation('history_read_unverified'),true);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
  assert.equal((await readSessionProfile(file,id)).verified,true);
});

test('完整的错误身份、坏首行或无效编码均立即沿用原有拒绝，不等待改成其他档案',async t=>{
  const directory=temporary(t),id='invalid';
  for(const [name,bytes] of [['foreign',Buffer.from(history('foreign'))],['json',Buffer.from('not-json\n')],['utf8',Buffer.from([0xc3,10])]] as const){
    const file=path.join(directory,name+'.jsonl');writeFileSync(file,bytes);let reads=0;
    const profile=await settleSessionProfile(()=>{reads++;return readSessionProfile(file,id);},performance.now()+1000);
    assert.equal(reads,1);assert.equal(profile.readFailure,undefined);assert.equal(profile.pendingTail,undefined);assert.equal(profile.verified,false);
    assert.throws(()=>planCodexResume(id,profile,directory,{exact:true}),{code:'owned_profile_unverified'});
  }
});
