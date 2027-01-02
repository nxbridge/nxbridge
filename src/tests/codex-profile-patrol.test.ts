import assert from 'node:assert/strict';
import fs,{appendFileSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {readHealthProfile,readPatrolProfile,readSessionProfile} from '../hosts/codex/codex-session-profile.js';
import {PatrolReads} from '../hosts/codex/codex-patrol-reads.js';
import {readBytesByFamily} from '../shared/workload.js';
import {ReverseRolloutFrames,type RolloutFrame} from '../hosts/codex/codex-rollout.js';
import {fixtureHardLink,temporary} from './support/temporary.js';

const id='thread',chunk=64*1024,reads={claim:(bytes:number)=>Math.min(bytes,chunk)};
const row=(type:string,payload:object,at=1000)=>JSON.stringify({type,payload,timestamp:new Date(at).toISOString()})+'\n';
const header=row('session_meta',{id,cwd:'private-directory'});
const settings=row('turn_context',{model:'private-model',reasoning_effort:'high',approval_policy:'never',approvals_reviewer:'user',
  permission_profile:{type:'disabled'},runtime_workspace_roots:['private-directory']});
const padding=row('response_item',{type:'message',text:'private-text'.repeat(400)}).repeat(200);
const message=(text:string)=>row('response_item',{type:'message',text});
const block=message('x'.repeat(256*1024-Buffer.byteLength(message(''))));
const compact=row('compacted',{replacement_history:[]},2000);
const terminal=row('event_msg',{type:'task_complete',turn_id:'active'},3000);
const usage=row('event_msg',{type:'token_count',info:{last_token_usage:{input_tokens:1200}}},3100);

test('完整健康巡检按字节续读跨批首行和追加，只在追到末尾后发布权限、用量与轮次',async t=>{
  const file=path.join(temporary(t),'bounded.jsonl');
  const start=row('session_meta',{id,cwd:'目录'.repeat(15000)})+settings+terminal+padding;
  writeFileSync(file,start);
  const read=fs.read;let bytes=0;
  t.mock.method(performance,'now',()=>0);
  t.mock.method(fs,'read',((...args:any[])=>{bytes+=args[3];return Reflect.apply(read,fs,args);}) as typeof read);
  syncBuiltinESMExports();
  try{
    const check=async()=>{
      bytes=0;
      const result=await readHealthProfile(file,id,()=>undefined,reads);
      assert.ok(bytes<=chunk+512,'每批只能额外核验接缝');
      if(result?.deferred)assert.deepEqual(result,{deferred:true});
      return result;
    };
    for(let i=0;i<3;i++)assert.ok((await check())?.deferred);
    appendFileSync(file,row('turn_context',{model:'next',approval_policy:'on-request'})+compact+usage+
      row('event_msg',{type:'task_started',turn_id:'new'},4000));
    let result=await check();
    for(let i=0;i<20&&result?.deferred;i++)result=await check();
    assert.ok(result?.verifiedCheckpoint);
    assert.equal(result.verifiedSettings?.approvalPolicy,'on-request');
    assert.equal(result.verifiedSettings?.approvalsReviewer,'user');
    assert.deepEqual(result.runtime,{model:'next',effort:'high'});
    assert.equal(result.turn?.id,'new');assert.equal(result.usage?.inputTokens,1200);
    bytes=0;await readHealthProfile(file,id,()=>undefined);assert.equal(bytes,0);
    appendFileSync(file,terminal);
    assert.equal((await readHealthProfile(file,id,()=>undefined))?.turn?.state,'ready');
    assert.ok(bytes<1024,'主动取证复用完整快照，只读新增尾部');
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('续读时旧末尾未变但已读边界被改写，主动核验与巡检并发也不能沿用旧权限',async t=>{
  const file=path.join(temporary(t),'rewrite.jsonl');
  const original=row('turn_context',{approval_policy:'on-failure'});
  const prefix=header+message('x'.repeat(chunk-Buffer.byteLength(header+message('')+original)))+original;
  assert.equal(Buffer.byteLength(prefix),chunk);
  writeFileSync(file,prefix+padding);
  assert.deepEqual(await readHealthProfile(file,id,()=>undefined,reads),{deferred:true});
  writeFileSync(file,prefix.replace('on-failure','on-request')+padding+terminal);
  const [partial,active]=await Promise.all([
    readHealthProfile(file,id,()=>undefined,reads),readHealthProfile(file,id,()=>undefined),
  ]);
  assert.deepEqual(partial,{deferred:true});
  assert.equal(active?.verifiedSettings?.approvalPolicy,'on-request');
  assert.equal(active?.turn?.state,'ready');assert.ok(active?.verifiedCheckpoint);
});

test('普通钩子撞上分批巡检时，冷扫描保留限额，已有完整基线的追加立即读完',async t=>{
  const file=path.join(temporary(t),'overlap.jsonl');
  writeFileSync(file,header+padding+settings);
  const overlap=()=>Promise.all([
    readHealthProfile(file,id,()=>undefined,reads),
    readHealthProfile(file,id,()=>undefined,{claim:()=>assert.fail('并发钩子不能重复领额度')},'cold'),
  ]);
  assert.deepEqual(await overlap(),[{deferred:true},{deferred:true}]);
  assert.ok((await readHealthProfile(file,id,()=>undefined))?.verifiedSettings);
  appendFileSync(file,block+terminal);
  const [patrol,hook]=await overlap();
  assert.deepEqual(patrol,{deferred:true});
  assert.equal(hook?.turn?.state,'ready');
  assert.equal(hook?.verifiedSettings?.approvalPolicy,'never');
});

test('普通钩子从内存或持久索引遇到大段追加时分批追赶，并发钩子不能重复抢读或发布旧权限',async t=>{
  t.mock.method(performance,'now',()=>0);
  const home=temporary(t),file=path.join(home,'current.jsonl'),reopened=path.join(home,'reopened.jsonl');
  writeFileSync(file,header+padding+settings);
  fixtureHardLink(file,reopened);
  const saved=(await readHealthProfile(file,id,()=>undefined))!.verifiedCheckpoint;
  assert.ok(saved);
  const load=()=>saved;
  const update=row('turn_context',{approval_policy:'on-request',model:'new'});
  appendFileSync(file,block.repeat(9)+update+terminal);
  for(const name of [file,reopened]){
    const patrol=new PatrolReads(),mib=1024*1024;
    const hook=()=>readHealthProfile(name,id,load,patrol,'cold');
    const before=readBytesByFamily.codexHealthProfile;
    assert.deepEqual(await Promise.all([hook(),hook()]),[{deferred:true},{deferred:true}]);
    const replay=name===reopened?chunk+Buffer.byteLength(settings)+1:0;
    assert.ok(readBytesByFamily.codexHealthProfile-before<=mib+replay+512,'单批只读一个份额、重放索引所需的首块与设置行，以及接缝');
    assert.deepEqual(await readHealthProfile(name,id,load,patrol),{deferred:true});
    const result=await readHealthProfile(name,id,load,patrol);
    assert.equal(result?.verifiedSettings?.approvalPolicy,'on-request');
    assert.equal(result?.runtime?.model,'new');
    assert.equal(result?.turn?.state,'ready');
    assert.equal(result?.verifiedCheckpoint?.position.offset,fs.statSync(name).size);
  }
});

test('已换行的损坏 UTF-8 不得发布健康证据，同一版本不重扫，修复后重新核验',async t=>{
  t.mock.method(performance,'now',()=>0);
  const file=path.join(temporary(t),'damaged.jsonl');
  writeFileSync(file,header+padding+settings);
  const saved=(await readHealthProfile(file,id,()=>undefined))!.verifiedCheckpoint;
  const hook=()=>readHealthProfile(file,id,()=>saved,new PatrolReads(),'cold');
  appendFileSync(file,Buffer.concat([Buffer.from(block),Buffer.from([0xe4,0xb8,10]),Buffer.from(terminal)]));
  assert.equal(await hook(),undefined);
  const before=readBytesByFamily.codexHealthProfile;
  assert.equal(await hook(),undefined);
  assert.equal(readBytesByFamily.codexHealthProfile,before);
  assert.equal((await readSessionProfile(file,id)).invalidUtf8,true);
  writeFileSync(file,header+padding+settings.replace('never','on-request')+terminal);
  assert.equal((await hook())?.verifiedSettings?.approvalPolicy,'on-request');
});

test('巡检恢复健康索引也扣额度，短缺时保留索引并在下一轮优先重放',async t=>{
  const home=temporary(t),file=path.join(home,'source.jsonl'),again=path.join(home,'warm.jsonl');
  writeFileSync(file,header+padding+settings);
  fixtureHardLink(file,again);
  const first=await readHealthProfile(file,id,()=>undefined);
  assert.ok(first?.verifiedCheckpoint);
  let now=0;t.mock.method(performance,'now',()=>now);
  const patrol=new PatrolReads(),window=6*1024*1024;
  patrol.claim(window-chunk-128);
  const check=()=>readHealthProfile(again,id,()=>first.verifiedCheckpoint,patrol);
  assert.deepEqual(await check(),{deferred:true});
  now+=5000;
  assert.ok(patrol.claim(window)<window-chunk,'其他读者须留出完整重放所需的额度');
  const warm=await check();
  assert.deepEqual(warm?.verifiedSettings,first.verifiedSettings);
  assert.equal(warm?.verifiedCheckpoint,undefined);
});

test('启动从已验证来源重建实际设置，微量正文追加不写索引，来源变化立即更新',async t=>{
  const home=temporary(t),file=path.join(home,'original.jsonl'),again=path.join(home,'again.jsonl');
  const context=row('turn_context',{model:'first',approval_policy:'on-request',sandbox_policy:{type:'dangerFullAccess'}});
  const applied=row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:{
    model:'private-model',approval_policy:'never',permission_profile:{type:'managed'},cwd:'private-directory',runtime_workspace_roots:[],approvals_reviewer:'user'}});
  writeFileSync(file,header+context+padding+applied+compact+usage+terminal);
  fixtureHardLink(file,again);
  const first=await readHealthProfile(file,id,()=>undefined);
  assert.ok(first?.verifiedCheckpoint);assert.equal(first.verifiedSettings?.sandbox,undefined);
  const encoded=JSON.stringify(first.verifiedCheckpoint);
  assert.doesNotMatch(encoded,/private|approval|never|sandbox|managed|turn_context|\.jsonl/);
  const read=fs.read;let bytes=0;
  t.mock.method(fs,'read',((...args:any[])=>{bytes+=args[3];return Reflect.apply(read,fs,args);}) as typeof read);
  syncBuiltinESMExports();
  try{
    const warm=await readHealthProfile(again,id,()=>JSON.parse(encoded));
    assert.deepEqual(warm?.verifiedSettings,first.verifiedSettings);assert.deepEqual(warm?.usage,first.usage);
    assert.equal(warm?.turn?.state,'ready');assert.equal(warm?.verifiedCheckpoint,undefined);
    assert.ok(bytes<2*chunk);
    appendFileSync(again,row('response_item',{type:'message',text:'无变化'}));
    const unchanged=await readHealthProfile(again,id,()=>assert.fail('热缓存不查账本'));
    assert.equal(unchanged?.verifiedCheckpoint,undefined);
    appendFileSync(again,row('turn_context',{approval_policy:'on-request',effort:'medium'})+row('compacted',{},5000));
    const changed=await readHealthProfile(file,id,()=>JSON.parse(encoded));
    assert.ok(changed?.verifiedCheckpoint);assert.equal(changed.verifiedSettings?.approvalPolicy,'on-request');
    assert.equal(changed.usage,undefined);assert.equal(changed.runtime?.effort,'medium');
    assert.ok(bytes<3*chunk);
    bytes=0;
    const full=await readSessionProfile(again,id);
    assert.ok(bytes>padding.length&&full.complete&&full.verified);
    assert.deepEqual(full.settings,changed.verifiedSettings);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('启动索引从上次验证位置累计正文增长，满 1 MiB 且尾行完整后推进，重启跳过已读正文',async t=>{
  const home=temporary(t),file=path.join(home,'source.jsonl'),again=path.join(home,'again.jsonl'),warm=path.join(home,'warm.jsonl');
  writeFileSync(file,header+settings+padding+terminal);
  fixtureHardLink(file,again);fixtureHardLink(file,warm);
  const first=await readHealthProfile(file,id,()=>undefined);
  assert.ok(first?.verifiedCheckpoint);
  for(const name of [file,again,again]){
    appendFileSync(file,block);
    const partial=await readHealthProfile(name,id,()=>first.verifiedCheckpoint);
    assert.deepEqual(partial?.verifiedSettings,first.verifiedSettings);
    assert.equal(partial?.verifiedCheckpoint,undefined);
  }
  appendFileSync(file,block+message('半行').trimEnd());
  assert.equal(await readHealthProfile(again,id,()=>undefined),undefined);
  appendFileSync(file,'\n');
  const advanced=await readHealthProfile(again,id,()=>undefined);
  assert.ok(advanced?.verifiedCheckpoint);
  assert.equal(advanced.verifiedCheckpoint.position.offset,fs.statSync(file).size);
  assert.deepEqual(advanced.verifiedCheckpoint.records,first.verifiedCheckpoint.records);
  appendFileSync(file,message('微量追加'));
  const unchanged=await readHealthProfile(again,id,()=>undefined);
  assert.ok(unchanged);assert.equal(unchanged.verifiedCheckpoint,undefined);
  const read=fs.read;let bytes=0;
  t.mock.method(fs,'read',((...args:any[])=>{bytes+=args[3];return Reflect.apply(read,fs,args);}) as typeof read);
  syncBuiltinESMExports();
  try{
    const restored=await readHealthProfile(warm,id,()=>advanced.verifiedCheckpoint);
    assert.deepEqual(restored?.verifiedSettings,first.verifiedSettings);
    assert.equal(restored?.verifiedCheckpoint,undefined);
    assert.ok(bytes<2*chunk);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('截断或轮换后启动索引从新文件的已验证末尾重新累计',async t=>{
  const home=temporary(t),file=path.join(home,'source.jsonl');
  const history=header+settings+padding+terminal,truncated=history.replace('never','on-request');
  writeFileSync(file,history+block);
  const first=await readHealthProfile(file,id,()=>undefined);
  assert.ok(first?.verifiedCheckpoint);
  writeFileSync(file,truncated);
  const shorter=await readHealthProfile(file,id,()=>first.verifiedCheckpoint);
  assert.ok(shorter?.verifiedCheckpoint);
  assert.equal(shorter.verifiedSettings?.approvalPolicy,'on-request');
  assert.equal(shorter.verifiedCheckpoint.position.offset,fs.statSync(file).size);
  fs.renameSync(file,path.join(home,'old.jsonl'));

  writeFileSync(file,truncated.replace('private-model','rotated-model')+block);
  const rotated=await readHealthProfile(file,id,()=>shorter.verifiedCheckpoint);
  assert.ok(rotated?.verifiedCheckpoint);
  assert.equal(rotated.verifiedSettings?.model,'rotated-model');
  assert.equal(rotated.verifiedCheckpoint.position.offset,fs.statSync(file).size);
  appendFileSync(file,block.repeat(3));
  const pending=await readHealthProfile(file,id,()=>undefined);
  assert.ok(pending);assert.equal(pending.verifiedCheckpoint,undefined);
  appendFileSync(file,block);
  const next=await readHealthProfile(file,id,()=>undefined);
  assert.equal(next?.verifiedCheckpoint?.position.offset,rotated.verifiedCheckpoint.position.offset+1024*1024);
});

test('启动索引损坏或原位置被改写时全读，尾行未完成时不发布权限',async t=>{
  const home=temporary(t),file=path.join(home,'source.jsonl');
  const history=header+padding+settings+terminal;
  writeFileSync(file,history);
  const cold=await readHealthProfile(file,id,()=>undefined);
  assert.ok(cold?.verifiedCheckpoint);
  for(const [i,mutate] of [(v:any)=>v.records.pop(),(v:any)=>v.version=0,(v:any)=>v.position.exactIno='0'].entries()){
    const copy=path.join(home,'retry-'+i+'.jsonl');fixtureHardLink(file,copy);
    const saved=structuredClone(cold.verifiedCheckpoint);mutate(saved);
    const result=await readHealthProfile(copy,id,()=>saved);
    assert.ok(result?.verifiedCheckpoint);assert.deepEqual(result.verifiedSettings,cold.verifiedSettings);
  }
  const moved=path.join(home,'moved.jsonl');fixtureHardLink(file,moved);
  writeFileSync(file,history.replace('never','on-request')+usage);
  const next=await readHealthProfile(moved,id,()=>cold.verifiedCheckpoint);
  assert.equal(next?.verifiedSettings?.approvalPolicy,'on-request');
  appendFileSync(file,settings.trimEnd());
  assert.equal(await readHealthProfile(moved,id,()=>next?.verifiedCheckpoint),undefined);
  appendFileSync(file,'\n');
  assert.equal((await readHealthProfile(moved,id,()=>undefined))?.verifiedSettings?.approvalPolicy,'never');
});

test('逆序扫描消费已读的最后一块，时限到达后只在下一次继续，不重新读首行',async t=>{
  let now=0,calls=0;
  t.mock.method(performance,'now',()=>now);
  const bytes=Buffer.from('a\nb\nc\n'),frames=new ReverseRolloutFrames(0,bytes.length),lines:string[]=[];
  const read=async()=>{calls++;now++;return bytes;};
  const accept=(frame:RolloutFrame)=>{if(frame.kind==='line')lines.push(frame.bytes.toString());};
  const budget={bytes:bytes.length,deadline:1};
  await frames.scan(read,budget,accept);
  assert.equal(budget.bytes,0);assert.deepEqual(lines,[]);
  await frames.scan(read,{bytes:0,deadline:2},accept);
  assert.deepEqual(lines,['c','b','a']);assert.equal(frames.done,true);assert.equal(calls,1);
});

test('大历史巡检在最小额度内先接纳终态，重启后从检查点继续补证，不能污染完整读取',async t=>{
  const home=temporary(t),file=path.join(home,'original.jsonl'),reopened=path.join(home,'reopened.jsonl');
  const history=header+settings+compact+padding+terminal+usage;
  writeFileSync(file,history,'utf8');
  fixtureHardLink(file,reopened);
  t.mock.method(performance,'now',()=>0);
  const read=fs.read;let bytes=0;
  t.mock.method(fs,'read',((...args:any[])=>{bytes+=args[3];return Reflect.apply(read,fs,args);}) as typeof read);
  syncBuiltinESMExports();
  try{
    const first=await readPatrolProfile(file,id,reads);
    assert.equal(first?.turn?.state,'ready');
    assert.equal(first?.runtime,undefined);assert.equal(first?.usage,undefined);
    assert.ok(first?.checkpoint&&bytes<=2*chunk+256);
    const saved=JSON.parse(JSON.stringify(first.checkpoint));
    let profile=await readPatrolProfile(reopened,id,reads,()=>saved);
    assert.ok(profile?.checkpoint&&profile.checkpoint.floor<saved.floor);
    for(let i=0;i<50&&!profile?.runtime;i++)profile=await readPatrolProfile(reopened,id,reads);
    assert.deepEqual(profile?.runtime,{model:'private-model',effort:'high'});
    assert.equal(profile?.turn?.id,'active');assert.equal(profile?.usage?.inputTokens,1200);
    assert.ok(profile&&!('verifiedSettings' in profile));
    assert.ok(profile?.checkpoint);
    assert.doesNotMatch(JSON.stringify(profile.checkpoint),/private|approval|sandbox|disabled|active|turn_context|\.jsonl/);
    bytes=0;
    assert.equal((await readPatrolProfile(reopened,id,reads))?.checkpoint,undefined);
    assert.equal(bytes,0,'已核验的空闲版本无需重新读取历史');
    const full=await readSessionProfile(reopened,id);
    assert.ok(full.verified&&full.complete&&bytes>=Buffer.byteLength(history));
    assert.deepEqual(full.settings.runtimeWorkspaceRoots,['private-directory']);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('尾部追加立即取代旧终态和用量，半行、损坏和换库不能复用旧证明',async t=>{
  const file=path.join(temporary(t),'patrol.jsonl');
  writeFileSync(file,header+padding+settings+compact+terminal+usage,'utf8');
  const profile=await readPatrolProfile(file,id,reads);
  assert.ok(profile?.checkpoint);
  assert.equal(profile.turn?.state,'ready');
  appendFileSync(file,row('event_msg',{type:'task_started',turn_id:'next'},4000)+
    row('compacted',{},4100),'utf8');
  const next=await readPatrolProfile(file,id,reads);
  assert.equal(next?.usage,undefined);
  assert.equal(next?.turn?.state,'running');assert.equal(next?.turn?.id,'next');
  appendFileSync(file,row('event_msg',{type:'turn_aborted',turn_id:'next'},4200).trimEnd(),'utf8');
  assert.equal(await readPatrolProfile(file,id,reads),undefined);
  appendFileSync(file,'\n','utf8');
  assert.equal((await readPatrolProfile(file,id,reads))?.turn?.state,'paused');
  appendFileSync(file,'{"type":"event_msg"\n','utf8');
  assert.equal((await readPatrolProfile(file,id,reads))?.turn,undefined);
  writeFileSync(file,row('session_meta',{id:'other'})+padding+terminal,'utf8');
  assert.equal(await readPatrolProfile(file,id,reads,()=>profile.checkpoint),undefined);
});

test('没有压缩记录时，持续大段追加和重启仍能补齐会话开头的设置并验证最新用量',async t=>{
  t.mock.method(performance,'now',()=>0);
  const home=temporary(t),file=path.join(home,'active.jsonl'),reopened=path.join(home,'reopened.jsonl');
  const quota={claim:(bytes:number)=>Math.min(bytes,4*chunk)};
  const batch=row('response_item',{type:'message',text:'x'.repeat(3900)}).repeat(24);
  assert.ok(batch.length>chunk);
  writeFileSync(file,header+settings+padding+usage,'utf8');
  fixtureHardLink(file,reopened);
  let profile=await readPatrolProfile(file,id,quota);
  assert.ok(profile?.checkpoint);assert.equal(profile.runtime,undefined);
  for(let i=1;i<=12;i++){
    const previous=profile.checkpoint;
    appendFileSync(file,batch+row('event_msg',{type:'token_count',info:{last_token_usage:{input_tokens:i}}},4000+i),'utf8');
    profile=await readPatrolProfile(i<3?file:reopened,id,quota,()=>previous);
    assert.ok(profile?.checkpoint&&profile.checkpoint.floor<=previous.floor);
    assert.equal(profile.checkpoint.position.offset,fs.statSync(file).size);
  }
  assert.equal(profile.checkpoint.floor,Buffer.byteLength(header));
  assert.deepEqual(profile.runtime,{model:'private-model',effort:'high'});
  assert.equal(profile.usage?.inputTokens,12);
});

test('超额追加仅保存完整行进度，零配额和跨重启的半行都不会发布已过期的事实',async t=>{
  t.mock.method(performance,'now',()=>0);
  const home=temporary(t),file=path.join(home,'growth.jsonl'),reopened=path.join(home,'reopened.jsonl');
  writeFileSync(file,header+padding+settings+compact+terminal+usage,'utf8');
  fixtureHardLink(file,reopened);
  const first=await readPatrolProfile(file,id,reads);
  assert.ok(first?.checkpoint&&first.usage&&first.runtime);
  appendFileSync(file,row('turn_context',{model:'next-model',effort:'low',cwd:'secret'.repeat(16000)})+padding+
    row('event_msg',{type:'task_started',turn_id:'next'},4000),'utf8');
  const read=fs.read;let bytes=0,granted=0;
  const limit={claim:(n:number)=>{const value=Math.min(n,chunk);granted+=value;return value;}};
  t.mock.method(fs,'read',((...args:any[])=>{bytes+=args[3];return Reflect.apply(read,fs,args);}) as typeof read);
  syncBuiltinESMExports();
  try{
    assert.equal(await readPatrolProfile(file,id,{claim:()=>0}),undefined);
    assert.ok(bytes<=256,'无额度时只允许核对接缝');
    assert.equal(await readPatrolProfile(file,id,limit),undefined,'未读完整的设置行不能代替前次证明');
    const partial=await readPatrolProfile(file,id,limit);
    assert.ok(partial?.checkpoint&&partial.checkpoint.position.offset>first.checkpoint.position.offset);
    assert.ok(partial.checkpoint.position.offset<fs.statSync(file).size);
    assert.equal(partial.turn,undefined);assert.equal(partial.runtime,undefined);assert.equal(partial.usage,undefined);
    assert.doesNotMatch(JSON.stringify(partial.checkpoint),/secret|private|next-model|turn_context|jsonl/);
    appendFileSync(file,row('event_msg',{type:'token_count',info:{last_token_usage:{input_tokens:73}}},4100),'utf8');
    const saved=JSON.parse(JSON.stringify(partial.checkpoint));
    const floor=saved.position.offset;
    let profile;
    for(let i=0;i<30;i++){
      bytes=granted=0;
      profile=await readPatrolProfile(reopened,id,limit,()=>saved);
      assert.ok(bytes<=granted+1024,'恢复大设置行和追赶追加记录须共同遵守读取额度');
      if(profile?.checkpoint)assert.ok(profile.checkpoint.position.offset>floor);
      if(profile?.runtime)break;
      assert.equal(profile?.turn,undefined);
    }
    assert.deepEqual(profile?.runtime,{model:'next-model',effort:'low'});
    assert.equal(profile?.turn?.id,'next');assert.equal(profile?.usage?.inputTokens,73);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});
