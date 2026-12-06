import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{appendFileSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {assertSessionProfileAvailable,planCodexResume,readAppliedSessionSettings,readSessionProfile,settleSessionProfile,verifyRestartProfileCurrent,waitForSessionProfile} from '../hosts/codex/codex-session-profile.js';
import {BridgeError,RuntimeRecoveryHold} from '../shared/errors.js';
import {planExactCodexRecycle} from '../hosts/codex/codex-recycle.js';
import {isCodexRecycleTransientObservation} from '../broker/recovery/codex-recycle.js';
import {temporary} from './support/temporary.js';

const row=(type:string,payload:object)=>JSON.stringify({type,payload})+'\n';
const history=(id:string,model='fixture')=>row('session_meta',{id})+row('turn_context',{model,permission_profile:{type:'disabled'}});
const multiChunkHistory=(id:string,records=512)=>history(id)+row('response_item',{type:'message',content:'x'.repeat(8192)}).repeat(records);

test('冷扫描的昂贵围栏调用次数不随历史块数增长，完整缓存仍不重读正文',async t=>{
  const directory=temporary(t),read=fs.read;let reads=0;
  t.mock.method(fs,'read',((...args:any[])=>{reads++;return Reflect.apply(read,fs,args);}) as typeof read);syncBuiltinESMExports();
  try{
    const guardCounts:number[]=[];
    for(const records of [16,512]){
      const id='guard-count-'+records,file=path.join(directory,id+'.jsonl');writeFileSync(file,multiChunkHistory(id,records),'utf8');let guards=0;reads=0;
      const options={guard:()=>{guards++;}},profile=await readSessionProfile(file,id,options);
      assert.equal(profile.complete,true);assert.equal(profile.verified,true);
      assert.ok(reads>(records===512?32:1));assert.ok(guards<=4);guardCounts.push(guards);
      guards=0;reads=0;assert.equal((await readSessionProfile(file,id,options)).offset,profile.offset);
      assert.equal(reads,0);assert.ok(guards<=3);
    }
    assert.equal(guardCounts[0],guardCounts[1]);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

for(const interruption of ['signal','deadline'] as const)test('多块冷扫描只用廉价检查及时响应'+interruption,async t=>{
  const id='bounded-'+interruption,file=path.join(temporary(t),id+'.jsonl');writeFileSync(file,multiChunkHistory(id),'utf8');
  const read=fs.read,controller=new AbortController(),reason=new BridgeError('session_changed','扫描期间已取消');let reads=0,guards=0,deadline=Infinity;
  t.mock.method(fs,'read',((...args:any[])=>{
    const callback=args.pop(),index=++reads;return Reflect.apply(read,fs,[...args,(...result:any[])=>{
      if(index!==6){callback(...result);return;}
      if(interruption==='signal'){controller.abort(reason);callback(...result);}
      else setTimeout(()=>callback(...result),Math.max(1,deadline-performance.now()+5));
    }]);
  }) as typeof read);syncBuiltinESMExports();
  try{
    deadline=performance.now()+300;
    const pending=readSessionProfile(file,id,{guard:()=>{guards++;},...(interruption==='signal'?{signal:controller.signal}:{deadline})});
    await assert.rejects(pending,interruption==='signal'?(error:unknown)=>error===reason:{code:'timeout'});
    assert.ok(reads>1&&reads<=6);assert.ok(guards<=2);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
  assert.equal((await readSessionProfile(file,id)).verified,true);
});

test('扫描期间归属变化在缓存及结果采用前拒绝，不把被拒绝快照放进缓存',async t=>{
  const id='guard-admission',file=path.join(temporary(t),id+'.jsonl');writeFileSync(file,multiChunkHistory(id),'utf8');
  const read=fs.read,reason=new BridgeError('session_changed','快照归属已失效');let reads=0,current=true,revoke=true,guards=0;
  const guard=()=>{guards++;if(!current)throw reason;};
  t.mock.method(fs,'read',((...args:any[])=>{
    const callback=args.pop();return Reflect.apply(read,fs,[...args,(...result:any[])=>{if(++reads===6&&revoke)current=false;callback(...result);}]);
  }) as typeof read);syncBuiltinESMExports();
  try{
    await assert.rejects(readSessionProfile(file,id,{guard}),error=>error===reason);
    assert.ok(reads>32);assert.ok(guards<=4);
    current=true;revoke=false;const before=reads;
    assert.equal((await readSessionProfile(file,id,{guard})).verified,true);assert.ok(reads-before>32);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('已有空历史等待首条记录发布，超时仍保留待写入分类',async t=>{
  const file=path.join(temporary(t),'empty.jsonl'),id='empty';writeFileSync(file,'','utf8');
  const empty=await readSessionProfile(file,id);
  assert.equal(empty.verified,false);assert.equal(empty.complete,false);assert.equal(empty.pendingTail,true);
  assert.throws(()=>planExactCodexRecycle(empty,process.cwd()),{code:'restart_profile_pending_tail'});
  const expired=await settleSessionProfile(()=>readSessionProfile(file,id),performance.now()+40);
  assert.equal(expired.pendingTail,true);
  const timer=setTimeout(()=>writeFileSync(file,history(id),'utf8'),40);t.after(()=>clearTimeout(timer));
  const complete=await readAppliedSessionSettings(file,id);
  assert.equal(complete.verified,true);assert.equal(complete.complete,true);assert.equal(complete.pendingTail,undefined);
});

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

test('只有已确认发布者的缺失文件才补读，真正缺失和没有路径均立即拒绝',async t=>{
  const directory=temporary(t),file=path.join(directory,'publishing.jsonl'),id='publishing';
  assert.equal((await readSessionProfile(file,id)).readFailure,'missing');
  const timer=setTimeout(()=>writeFileSync(file,history(id),'utf8'),40);t.after(()=>clearTimeout(timer));
  const complete=await waitForSessionProfile(file,id,undefined,{missing:true,deadline:performance.now()+1000});
  assert.equal(complete.verified,true);assert.equal(complete.complete,true);
  for(const filename of [path.join(directory,'absent.jsonl'),undefined,'']){
    let reads=0;
    const absent=await settleSessionProfile(()=>{reads++;return readSessionProfile(filename,id);},performance.now()+5000,undefined,{missing:!filename});
    assert.equal(absent.readFailure,'missing');assert.equal(absent.verified,false);assert.equal(reads,1);
    assert.throws(()=>assertSessionProfileAvailable(absent),{code:'profile_unavailable'});
    assert.throws(()=>planExactCodexRecycle(absent,directory),error=>error instanceof RuntimeRecoveryHold&&error.code==='owned_profile_unverified');
    await assert.rejects(readAppliedSessionSettings(filename,id),{code:'policy_verification_failed'});
    await assert.rejects(verifyRestartProfileCurrent({...complete,file:filename}),{code:'restart_profile_unverified'});
  }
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

test('读取权限或 I/O 失败立即沿用拒绝，不能归入自动重试的临时观察',async t=>{
  const file=path.join(temporary(t),'unavailable.jsonl'),id='unavailable';writeFileSync(file,history(id),'utf8');
  const open=fs.openSync;let attempts=0;
  t.mock.method(fs,'openSync',((name:fs.PathLike,...args:any[])=>{
    if(name===file){attempts++;throw Object.assign(Error('不能进入诊断的原始内容'),{code:'EACCES'});}
    return Reflect.apply(open,fs,[name,...args]);
  }) as typeof open);syncBuiltinESMExports();
  try{
    const profile=await settleSessionProfile(()=>readSessionProfile(file,id),performance.now()+1000);
    assert.equal(profile.readFailure,'unavailable');assert.equal(attempts,1);
    for(const [validate,code] of [[()=>assertSessionProfileAvailable(profile),'profile_unavailable'],[()=>planCodexResume(id,profile,process.cwd(),{exact:true}),'owned_profile_unverified'],[()=>planExactCodexRecycle(profile,process.cwd()),'owned_profile_unverified']] as const)
      assert.throws(validate,error=>{assert.equal((error as {code:string}).code,code);assert.equal(String(error).includes('不能进入诊断的原始内容'),false);assert.equal(isCodexRecycleTransientObservation(code),false);return true;});
    await assert.rejects(readAppliedSessionSettings(file,id),{code:'policy_verification_failed'});
    await assert.rejects(verifyRestartProfileCurrent(profile),{code:'restart_profile_unverified'});
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
  assert.equal((await readSessionProfile(file,id)).verified,true);
});

test('配置核验沿用调用方短期限及取消，取消原因不会变成历史读取错误',async t=>{
  const file=path.join(temporary(t),'cancel.jsonl'),id='cancel';writeFileSync(file,history(id)+'{','utf8');
  await assert.rejects(readAppliedSessionSettings(file,id,undefined,{deadline:performance.now()+60}),{code:'timeout'});
  const controller=new AbortController(),reason=new BridgeError('handoff_cancelled','交接已经撤销');
  const timer=setTimeout(()=>controller.abort(reason),40);t.after(()=>clearTimeout(timer));
  const start=performance.now();
  await assert.rejects(readAppliedSessionSettings(file,id,undefined,{signal:controller.signal}),error=>error===reason);
  assert.ok(performance.now()-start<1500);
  let cancelled=false;const cancel=setTimeout(()=>{cancelled=true;},40);t.after(()=>clearTimeout(cancel));
  await assert.rejects(readAppliedSessionSettings(file,id,undefined,{guard:()=>{if(cancelled)throw reason;}}),error=>error===reason);
});

test('扫描中的取消直接传播，独立读不会污染其他读取的缓存',async t=>{
  const file=path.join(temporary(t),'cancel-scan.jsonl'),id='cancel-scan';writeFileSync(file,history(id),'utf8');
  const read=fs.read,controller=new AbortController(),reason=new BridgeError('session_changed','读取时会话已改变');let cancelled=false;
  t.mock.method(fs,'read',((...args:any[])=>{
    const callback=args.pop();return Reflect.apply(read,fs,[...args,(...result:any[])=>{
      if(!cancelled){cancelled=true;controller.abort(reason);}callback(...result);
    }]);
  }) as typeof read);syncBuiltinESMExports();
  try{await assert.rejects(readSessionProfile(file,id,{signal:controller.signal}),error=>error===reason);}
  finally{t.mock.restoreAll();syncBuiltinESMExports();}
  assert.equal((await readSessionProfile(file,id)).verified,true);
});

test('有预算的并发读取不等旧扫描，较旧快照不能覆盖已提交的新缓存',async t=>{
  const file=path.join(temporary(t),'concurrent.jsonl'),id='concurrent';writeFileSync(file,history(id),'utf8');
  const read=fs.read;let release:()=>void=()=>{},entered:()=>void=()=>{},blocked=false,reads=0;
  const firstRead=new Promise<void>(resolve=>{entered=resolve;});
  t.mock.method(fs,'read',((...args:any[])=>{
    reads++;const callback=args.pop();return Reflect.apply(read,fs,[...args,(...result:any[])=>{
      if(!blocked){blocked=true;release=()=>callback(...result);entered();}else callback(...result);
    }]);
  }) as typeof read);syncBuiltinESMExports();
  const older=readSessionProfile(file,id);
  try{
    await firstRead;
    assert.equal((await readSessionProfile(file,id,{deadline:performance.now()+1000})).verified,true);
    appendFileSync(file,row('turn_context',{model:'newer'}),'utf8');
    assert.equal((await readSessionProfile(file,id,{deadline:performance.now()+1000})).settings.model,'newer');
    release();assert.equal((await older).complete,false);
    const before=reads;assert.equal((await readSessionProfile(file,id)).settings.model,'newer');assert.equal(reads,before);
  }finally{release();await older;t.mock.restoreAll();syncBuiltinESMExports();}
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
