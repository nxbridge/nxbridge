import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { codexRestartSourceId, completeRestartProfile, exitedRestartProfileSource, pendingCodexRestartSource, pendingRestartVerification, prepareRestartProfile, stoppedCodexRestartSource } from '../hosts/codex/codex-restart-profile.js';
import { CodexAdapter } from '../hosts/codex/adapter.js';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { readSessionProfile, resumeSession, snapshotLiveSession, verifyResumedSession, requireExactRestartProfile, readLiveServiceTier, verifyRestartProfileCurrent, verifyCodexResumeAck, readAppliedSessionSettings, planCodexResume, sandboxCandidate, type SessionProfile } from '../hosts/codex/codex-session-profile.js';
import {ROLLOUT_HEADER_BYTES} from '../hosts/codex/codex-rollout.js';
import { removeManagedRuntime, runtimeFor, saveManagedRuntime, type ManagedRuntime } from '../hosts/managed-runtimes.js';
import { managedMarker } from '../install/installation.js';
import type { RpcClient } from '../ipc/rpc.js';
import { processIdentity } from '../process/process.js';
import { rememberOwnedChild, releaseOwnedProcess } from '../process/owned-processes.js';
import { BridgeError } from '../shared/errors.js';
import type {Endpoint,Peer} from '../types.js';
import { temporary } from './support/temporary.js';

const permission={type:'managed',file_system:{type:'restricted',entries:[{path:{type:'special',value:{kind:'root'}},access:'read'}]},network:'restricted'};
const settings={model:'fixture-model',reasoningEffort:'high',serviceTier:'fast',permissionProfile:permission,approvalPolicy:'on-request',approvalsReviewer:'user',cwd:process.cwd()};
const snapshot=(sessionId:string):SessionProfile=>({sessionId,offset:0,settingsOffset:0,verified:true,complete:true,meta:{},settings,
  live:{activePermissionProfile:{id:'nxbridge_fixture'},...settings},livePermissionConfig:{'permissions.nxbridge_fixture':{filesystem:{':root':'read'},network:{enabled:false}}}});
const row=(type:string,payload:object)=>JSON.stringify({type,payload})+'\n';
const persisted={permission_profile:permission,model:settings.model,reasoning_effort:settings.reasoningEffort,service_tier:'priority',approval_policy:settings.approvalPolicy,approvals_reviewer:settings.approvalsReviewer,cwd:settings.cwd};
const update=(sessionId:string,threadSettings:object)=>row('event_msg',{type:'thread_settings_applied',thread_id:sessionId,thread_settings:threadSettings});

test('精确恢复接纳原生明确记录的无推理强度，缺少该字段仍不可核验',()=>{
  const base=snapshot('reasoning-null');
  const original={...base,settings:{...base.settings,reasoningEffort:null},live:{...base.live,reasoningEffort:null}};
  requireExactRestartProfile(original);
  const {args}=planCodexResume(original.sessionId,original,settings.cwd,{exact:true});
  assert.equal(args.model,settings.model);assert.equal(Object.hasOwn(args.config as object,'model_reasoning_effort'),false);
  const missing={...original,settings:{...original.settings,reasoningEffort:undefined}};
  assert.throws(()=>planCodexResume(original.sessionId,missing,settings.cwd,{exact:true}),{code:'owned_profile_unverified'});
});

test('原生 workspaceWrite 比较规范化后的工作目录，附加写根保留原路径',t=>{
  const original=snapshot('normalized-roots'),cwd=temporary(t),other=path.join(cwd,'other');
  const same=process.platform==='win32'?cwd.toUpperCase():cwd+path.sep+'.';
  const entry=(folder:string)=>({path:{type:'path',path:folder},access:'write'});
  const permissionProfile={...permission,file_system:{...permission.file_system,entries:[...permission.file_system.entries,entry(same),entry(other)]}};
  const candidate=sandboxCandidate({...original,settings:{...original.settings,cwd,permissionProfile}});
  assert.equal(candidate.type,'workspaceWrite');assert.deepEqual(candidate.writableRoots,[other]);
});

test('并发读取只推进完整记录，坏行不覆盖设置，活写入者的多字节尾行等待补完',async t=>{
  const file=path.join(temporary(t),'live.jsonl'),id='tail',prefix=row('session_meta',{id})+update(id,persisted);
  writeFileSync(file,prefix);
  const baseline=await readSessionProfile(file,id,{trackWork:true});
  const stable=row('event_msg',{type:'agent_message',message:'记录完成'}),next=Buffer.from(update(id,{...persisted,model:'新模型'}));
  const split=next.indexOf(Buffer.from('新'))+1;
  appendFileSync(file,Buffer.concat([Buffer.from(stable),next.subarray(0,split)]));
  const reads=await Promise.all(Array.from({length:12},()=>readSessionProfile(file,id,{trackWork:true})));
  for(const partial of reads){
    assert.equal(partial.offset,Buffer.byteLength(prefix+stable));assert.equal(partial.pendingTail,true);
    assert.equal(partial.settings.model,persisted.model);
  }
  await assert.rejects(verifyRestartProfileCurrent(baseline,{current:reads[0]}),{code:'restart_profile_pending_tail'});
  appendFileSync(file,next.subarray(split));const complete=await readSessionProfile(file,id,{trackWork:true});
  assert.equal(complete.offset,Buffer.byteLength(prefix+stable)+next.length);assert.equal(complete.pendingTail,undefined);
  assert.equal(complete.settings.model,'新模型');
  const broken='{"type":"turn_context","payload":';
  appendFileSync(file,broken+'\n{"type":');const corrupted=await readSessionProfile(file,id,{trackWork:true});
  assert.equal(corrupted.pendingTail,true);
  assert.equal(corrupted.settingsOffset,complete.settingsOffset);
  assert.deepEqual(corrupted.recoveredHistory,{fragments:1,bytes:Buffer.byteLength(broken)});
  await assert.rejects(verifyRestartProfileCurrent(complete,{current:corrupted}),{code:'restart_profile_pending_tail'});
});

test('交接核验等待原线程补完普通输出，不误丢原配置，也不重发原生恢复',async t=>{
  const directory=temporary(t),id='handoff-tail',file=path.join(directory,'history.jsonl');
  const saved={...persisted,permission_profile:{type:'disabled'},model_provider_id:'fixture',cwd:directory,runtime_workspace_roots:[directory],active_permission_profile:null};
  writeFileSync(file,row('session_meta',{id})+update(id,saved),'utf8');
  const original=await readSessionProfile(file,id),ack={thread:{id,path:file,status:{type:'active'}},model:settings.model,modelProvider:'fixture',reasoningEffort:settings.reasoningEffort,
    serviceTier:'priority',approvalPolicy:settings.approvalPolicy,approvalsReviewer:settings.approvalsReviewer,cwd:directory,runtimeWorkspaceRoots:[directory],activePermissionProfile:null};
  const output=row('response_item',{type:'function_call_output',call_id:'active-tool',output:'正在追加的原生输出'});
  const finishTail=()=>{appendFileSync(file,output.slice(0,-2),'utf8');return setTimeout(()=>appendFileSync(file,output.slice(-2),'utf8'),60);};
  let timer=finishTail();t.after(()=>clearTimeout(timer));
  assert.equal((await readSessionProfile(file,id)).pendingTail,true);
  await verifyRestartProfileCurrent(original,{exact:true});
  timer=finishTail();
  await verifyCodexResumeAck(original,ack,{cwd:directory});
  appendFileSync(file,update(id,{...saved,model:'changed-model'}),'utf8');
  await assert.rejects(verifyRestartProfileCurrent(original,{exact:true}),{code:'restart_profile_changed'});
  await assert.rejects(verifyCodexResumeAck(original,ack,{cwd:directory}),{code:'restart_profile_changed'});
});

test('持久设置读取不等待错误身份或坏档案，半条历史仍受五秒预算约束',async t=>{
  const directory=temporary(t),id='proof-budget',file=path.join(directory,'history.jsonl');
  writeFileSync(file,row('session_meta',{id:'foreign'})+update(id,persisted),'utf8');
  await assert.rejects(readAppliedSessionSettings(file,id),{code:'policy_verification_failed'});
  writeFileSync(file,'not-json\n','utf8');
  await assert.rejects(readAppliedSessionSettings(file,id),{code:'policy_verification_failed'});
  writeFileSync(file,row('session_meta',{id})+update(id,persisted),'utf8');
  const original=await readSessionProfile(file,id);
  appendFileSync(file,'{"type":"response_item","payload":','utf8');
  const began=performance.now();
  await assert.rejects(verifyRestartProfileCurrent(original,{exact:true}),{code:'restart_profile_pending_tail'});
  assert.ok(performance.now()-began>=4900);
  assert.ok(performance.now()-began<7000,'半条历史不能无限等待');
});

test('只在原写入者退出后读取无换行尾部；追加黏连坏行不冒充权限生效',async t=>{
  const directory=temporary(t),id='abandoned';
  const prefix=row('session_meta',{id})+update(id,persisted),offset=Buffer.byteLength(prefix);
  for(const [name,tail] of [['zeroes',Buffer.alloc(2032)],['policy',Buffer.from('{"type":"turn_context","payload":{"approval_policy":')],['output',Buffer.from('{"type":"response_item","payload":{"output":"半条')]] as const){
    const file=path.join(directory,name+'.jsonl');
    writeFileSync(file,Buffer.concat([Buffer.from(prefix),tail]));
    const [active,abandoned]=await Promise.all([readSessionProfile(file,id),readSessionProfile(file,id,{abandonedTail:true})]);
    assert.equal(active.pendingTail,true);assert.equal(active.offset,offset);
    assert.equal(abandoned.complete,true);assert.equal(abandoned.verified,true);assert.equal(abandoned.offset,offset+tail.length);
    assert.equal(abandoned.settingsOffset,offset);assert.equal(abandoned.settings.approvalPolicy,persisted.approval_policy);
    assert.deepEqual(abandoned.recoveredHistory,{fragments:1,bytes:tail.length});
    const glued=update(id,{...persisted,approval_policy:'never'});appendFileSync(file,glued);
    for(const after of [await readSessionProfile(file,id),await readSessionProfile(file,id,{abandonedTail:true})]){
      assert.equal(after.complete,true);assert.equal(after.settingsOffset,offset);
      assert.equal(after.settings.approvalPolicy,persisted.approval_policy);
      assert.deepEqual(after.recoveredHistory,{fragments:1,bytes:tail.length+Buffer.byteLength(glued)-1});
    }
    appendFileSync(file,update(id,persisted));const confirmed=await readSessionProfile(file,id);
    assert.equal(confirmed.settingsOffset,fs.statSync(file).size);assert.ok(confirmed.settingsOffset!>abandoned.offset);
  }
  assert.deepEqual(fs.readdirSync(directory).sort(),['output.jsonl','policy.jsonl','zeroes.jsonl']);
});

test('写入已结束时接纳完整无换行对象；坏 UTF-8 不能变成有效设置',async t=>{
  const file=path.join(temporary(t),'native-eof.jsonl'),id='intact',prefix=row('session_meta',{id})+update(id,persisted);
  const tail=update(id,{...persisted,model:'终态'}).trimEnd();
  writeFileSync(file,prefix+tail);
  assert.equal((await readSessionProfile(file,id)).settings.model,persisted.model);
  const intact=await readSessionProfile(file,id,{abandonedTail:true});
  assert.equal(intact.settings.model,'终态');assert.equal(intact.settingsOffset,Buffer.byteLength(prefix+tail));assert.equal(intact.recoveredHistory,undefined);
  writeFileSync(file,Buffer.concat([Buffer.from(prefix+'{"type":"turn_context","payload":{"model":"'),Buffer.from([0xc3]),Buffer.from('"}}')]));
  assert.equal((await readSessionProfile(file,id)).pendingTail,true);
  assert.equal((await readSessionProfile(file,id,{abandonedTail:true})).verified,false);
  appendFileSync(file,'\n');assert.equal((await readSessionProfile(file,id)).verified,false);
});

test('已超出首条记录预算的文件不再等待追加，原位替换后重新核验身份',async t=>{
  const file=path.join(temporary(t),'long-head.jsonl'),id='long-head',head=row('session_meta',{id,instructions:'x'.repeat(ROLLOUT_HEADER_BYTES)});
  writeFileSync(file,head.slice(0,ROLLOUT_HEADER_BYTES));
  assert.equal((await readSessionProfile(file,id)).pendingTail,true);
  appendFileSync(file,head.slice(ROLLOUT_HEADER_BYTES,ROLLOUT_HEADER_BYTES+1));
  for(const tail of ['',head.slice(ROLLOUT_HEADER_BYTES+1)+update(id,persisted)]){
    appendFileSync(file,tail);
    const profile=await readSessionProfile(file,id);
    assert.equal(profile.verified,false);assert.equal(profile.pendingTail,undefined);
  }
  writeFileSync(file,row('session_meta',{id})+update(id,persisted));
  assert.equal((await readSessionProfile(file,id)).verified,true);
});

test('原写入者退出后明确报告截断的 UTF-8，保留会话历史和消息',async t=>{
  const home=temporary(t),sessions=path.join(home,'sessions'),id='truncated-utf8',file=path.join(sessions,id+'.jsonl');
  mkdirSync(sessions);
  const partial=Buffer.from(update(id,{...persisted,model:'新模型'}));
  const bytes=Buffer.concat([Buffer.from(row('session_meta',{id})+update(id,persisted)),partial.subarray(0,partial.indexOf(Buffer.from('新'))+1)]);
  writeFileSync(file,bytes);
  assert.equal((await readSessionProfile(file,id)).pendingTail,true);
  const adapter=new CodexAdapter({...DEFAULT_CONFIG,codexHome:home},home);t.after(()=>adapter.close());
  await assert.rejects(adapter.interruptedHistory({owner:'nxbridge',id:'test-peer',sessionId:id} as Peer,{configHome:home},()=>{}),{code:'history_invalid_utf8'});
  assert.deepEqual(fs.readFileSync(file),bytes);
});

test('轮换后大小和修改时间相同，精确文件编号仍使旧权限快照失效',async t=>{
  const dir=temporary(t),file=path.join(dir,'current.jsonl'),replacement=path.join(dir,'next.jsonl'),id='rotated';
  const time=new Date('2026-11-26T00:00:00.000Z');
  for(const [name,model] of [[file,'first'],[replacement,'other']] as const){
    writeFileSync(name,row('session_meta',{id})+update(id,{...persisted,model}));
    fs.utimesSync(name,time,time);
  }
  const {statSync,fstatSync}=fs;
  const old=statSync(file,{bigint:true}),fresh=statSync(replacement,{bigint:true});
  assert.notEqual(old.ino,fresh.ino);assert.equal(old.size,fresh.size);assert.equal(old.mtimeNs,fresh.mtimeNs);

  const aliases=[[old.ino,2n**63n],[fresh.ino,2n**63n+1n]] as const;
  const aliased=(stat:fs.Stats|fs.BigIntStats)=>{
    const alias=aliases.find(([inode])=>typeof stat.ino==='bigint'?inode===stat.ino:Number(inode)===stat.ino)?.[1];
    if(alias!==undefined)Object.assign(stat,{ino:typeof stat.ino==='bigint'?alias:Number(alias)});
    return stat;
  };
  const mockStat=t.mock.method(fs,'statSync',((name:fs.PathLike,options?:fs.StatOptions)=>{
    const stat=statSync(name,options);return stat&&aliased(stat);
  }) as typeof fs.statSync);
  const mockFstat=t.mock.method(fs,'fstatSync',((fd:number,options?:fs.StatOptions)=>aliased(fstatSync(fd,options))) as typeof fs.fstatSync);
  syncBuiltinESMExports();
  try{
    assert.equal(fs.statSync(file).ino,fs.statSync(replacement).ino);
    const baseline=await readSessionProfile(file,id);
    assert.equal(baseline.settings.model,'first');
    const pending=readSessionProfile(file,id);
    fs.renameSync(file,path.join(dir,'previous.jsonl'));fs.renameSync(replacement,file);
    const actual=await readSessionProfile(file,id);
    assert.equal((await pending).settings.model,'first');assert.equal(actual.settings.model,'other');
    const persistedProfile:SessionProfile=JSON.parse(JSON.stringify(actual));
    assert.deepEqual(persistedProfile.settings,actual.settings);
    assert.equal(persistedProfile.meta.id,id);
    await assert.rejects(verifyRestartProfileCurrent(baseline,{exact:true,current:actual}),{code:'restart_profile_changed'});
  }finally{mockStat.mock.restore();mockFstat.mock.restore();syncBuiltinESMExports();}
});

test('旧 Codex 账本移除后仍核验原代次、恢复原权限并在替代代次核验后结清',async t=>{
  const home=temporary(t),peerId=randomUUID(),sessionId=randomUUID();
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
  const owner=await rememberOwnedChild(home,child,'host-control');assert.ok(owner);t.after(()=>releaseOwnedProcess(owner));
  const current=owner.identity;
  const source:ManagedRuntime={id:randomUUID(),peerId,sessionId,configHome:home,owner:managedMarker(home),kind:'owned',state:'ready',
    endpoint:'unix://old.sock',pid:current.pid,procStart:current.startedAt,createdAt:1};
  const file=path.join(home,'session.jsonl');
  writeFileSync(file,row('session_meta',{id:sessionId})+update(sessionId,persisted),'utf8');
  const {live,livePermissionConfig}=snapshot(sessionId),original={...await readSessionProfile(file,sessionId),live,livePermissionConfig};
  assert.throws(()=>prepareRestartProfile(home,source,{...original,live:{...live,reasoningEffort:'low'}}),{code:'restart_profile_unverified'});
  assert.throws(()=>prepareRestartProfile(home,source,{...original,live:undefined}),{code:'restart_profile_unverified'});
  const preserve=prepareRestartProfile(home,source,original);
  assert.equal(await pendingRestartVerification(home,peerId,sessionId,home),undefined,'停止授权取消前不会写入快照');
  preserve();
  await assert.rejects(pendingRestartVerification(home,peerId,sessionId,home),{code:'runtime_launch_unconfirmed'});
  assert.equal(await pendingRestartVerification(home,peerId,randomUUID(),home),undefined);
  await assert.rejects(pendingRestartVerification(home,peerId,sessionId,temporary(t)),{code:'original_home_changed'});
  await releaseOwnedProcess(owner);saveManagedRuntime(home,source);prepareRestartProfile(home,source,original)();
  removeManagedRuntime(runtimeFor(home,{id:source.id})!);
  const expected={sessionId,profile:JSON.parse(JSON.stringify(original)),restartSourceId:source.id};
  const restored=await pendingRestartVerification(home,peerId,sessionId,home);
  assert.deepEqual(restored,expected);
  completeRestartProfile(home,{...source,sessionVerification:restored});
  assert.deepEqual(await pendingRestartVerification(home,peerId,sessionId,home),expected,'旧代次不能结清自己的配置快照');
  const replacement={...source,id:randomUUID(),endpoint:'unix://new.sock',sessionVerification:restored};
  saveManagedRuntime(home,replacement);
  const ready=runtimeFor(home,{id:replacement.id})!.value;
  assert.deepEqual(ready.sessionVerification,expected);
  const calls:{method:string;params:any}[]=[];
  const rpc={request:async(method:string,params:unknown)=>{
    calls.push({method,params});
    if(method==='thread/settings/update')appendFileSync(file,update(sessionId,persisted),'utf8');
    return{thread:{id:sessionId,path:file},...live,serviceTier:'priority'};
  }} as unknown as RpcClient;
  await resumeSession(rpc,sessionId,{profile:ready.sessionVerification!.profile,cwd:home});
  assert.equal(calls[0]?.method,'thread/resume');
  assert.equal(calls[0]?.params.threadId,sessionId);
  assert.equal(calls[0]?.params.permissions,'nxbridge_fixture');
  assert.deepEqual(calls[0]?.params.config,{...livePermissionConfig,model_reasoning_effort:settings.reasoningEffort});
  assert.equal(calls[0]?.params.model,settings.model);
  assert.equal(calls[0]?.params.serviceTier,'priority');
  assert.deepEqual(await pendingRestartVerification(home,peerId,sessionId,home),expected,'替代线程写入配置后再次中断，仍可恢复原始快照');
  completeRestartProfile(home,ready);
  assert.equal(await pendingRestartVerification(home,peerId,sessionId,home),undefined);
  assert.deepEqual(runtimeFor(home,{id:replacement.id})!.value.sessionVerification,expected,'清除替代记录中的核验字段前仍可接续');

  prepareRestartProfile(home,source,original)();
  saveManagedRuntime(home,{...replacement,state:'failed'});
  const adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  const generation={runtimeId:replacement.id,endpoint:replacement.endpoint,pid:replacement.pid!,procStart:replacement.procStart!,bootId:replacement.bootId};
  try{
    adapter.finalizeRecycle(peerId,sessionId,{...generation,procStart:'另一代次'},source.id);
    adapter.finalizeRecycle(peerId,sessionId,generation,'另一轮回收');
    assert.deepEqual(await pendingRestartVerification(home,peerId,sessionId,home),expected);
    adapter.finalizeRecycle(peerId,sessionId,generation,source.id);
    assert.equal(await pendingRestartVerification(home,peerId,sessionId,home),undefined);
    const finalized=runtimeFor(home,{id:replacement.id})!.value;
    assert.equal(finalized.sessionVerification,undefined);assert.equal(finalized.state,'failed');
  }finally{adapter.close();}
});

test('停止预约中断后原代继续使用不同配置，保留会话并拒绝覆盖',async t=>{
  const home=temporary(t),peerId=randomUUID(),sessionId=randomUUID(),current=await processIdentity(process.pid),file=path.join(home,'session.jsonl');
  const source:ManagedRuntime={id:randomUUID(),peerId,sessionId,configHome:home,owner:managedMarker(home),kind:'owned',state:'ready',
    endpoint:'unix://fixture.sock',pid:current.pid,procStart:current.startedAt+'-old',createdAt:1};
  writeFileSync(file,row('session_meta',{id:sessionId})+update(sessionId,persisted),'utf8');
  const {live,livePermissionConfig}=snapshot(sessionId);
  prepareRestartProfile(home,source,{...await readSessionProfile(file,sessionId),live,livePermissionConfig})();
  appendFileSync(file,update(sessionId,{...persisted,model:'next-fixture-model'}),'utf8');
  await assert.rejects(pendingRestartVerification(home,peerId,sessionId,home),{code:'restart_profile_changed'});
});

test('替代后台退出留下半条历史时，冷恢复继续使用原重启档案',async t=>{
  const home=temporary(t),id=randomUUID(),sessionId=randomUUID(),native=await processIdentity(process.pid);
  const peer:Peer={id,host:'codex',sessionId,cwd:home,name:'隔离会话',kind:'root',parentId:null,owner:'nxbridge',state:'offline',permission:'prompting',updatedAt:1};
  const source:ManagedRuntime={id:randomUUID(),peerId:id,sessionId,configHome:home,owner:managedMarker(home),kind:'owned',state:'ready',
    endpoint:'unix://old.sock',pid:native.pid,procStart:native.startedAt+'-retired',createdAt:1};
  const endpoint:Endpoint={peerId:id,configHome:home,address:source.endpoint,epoch:source.id,runtimeId:source.id,mode:'app-server',
    pid:source.pid!,procStart:source.procStart!,seenAt:1,active:false};
  const directory=path.join(home,'sessions'),file=path.join(directory,sessionId+'.jsonl');mkdirSync(directory);
  writeFileSync(file,row('session_meta',{id:sessionId})+update(sessionId,persisted));
  const {live,livePermissionConfig}=snapshot(sessionId),original={...await readSessionProfile(file,sessionId),live,livePermissionConfig};
  prepareRestartProfile(home,source,original)();
  const first=await pendingRestartVerification(home,id,sessionId,home);
  assert.ok(first);
  const replacement={...source,id:randomUUID(),endpoint:'unix://replacement.sock',sessionVerification:first};
  saveManagedRuntime(home,replacement);
  appendFileSync(file,Buffer.alloc(2032));
  const before=fs.readFileSync(file);
  await assert.rejects(pendingRestartVerification(home,id,sessionId,home),{code:'restart_profile_pending_tail'});

  const adapter=new CodexAdapter(DEFAULT_CONFIG,home);t.after(()=>adapter.close());
  const readCurrent=()=>adapter.interruptedHistory(peer,endpoint,()=>{});
  const current=await readCurrent();assert.ok(current);
  assert.equal(current.settingsOffset,original.settingsOffset);assert.ok(current.offset>original.offset);
  assert.deepEqual(await pendingRestartVerification(home,id,sessionId,home,undefined,{readCurrent}),first);
  await verifyRestartProfileCurrent(first.profile,{current});
  await assert.rejects(verifyRestartProfileCurrent(first.profile,{current:{...current,file:path.join(home,'different.jsonl')}}),{code:'restart_profile_unverified'});
  await assert.rejects(verifyRestartProfileCurrent(first.profile,{current:{...current,settingsOffset:0}}),{code:'restart_profile_unverified'});
  assert.deepEqual(fs.readFileSync(file),before);
  const liveUnknown={...replacement,id:randomUUID(),endpoint:'unix://unknown.sock',pid:undefined,procStart:undefined,state:'starting' as const};
  saveManagedRuntime(home,liveUnknown);
  await assert.rejects(pendingRestartVerification(home,id,sessionId,home,undefined,{readCurrent}),{code:'history_writer_unverified'});
});

for(const alive of [true,false])test('再次停止未结清的替代后台，保留原设置并核验最新停止代次：'+alive,async t=>{
  const home=temporary(t),peerId=randomUUID(),sessionId=randomUUID(),native=await processIdentity(process.pid),file=path.join(home,'session.jsonl');
  writeFileSync(file,row('session_meta',{id:sessionId})+update(sessionId,persisted));
  const {live,livePermissionConfig}=snapshot(sessionId),profile={...await readSessionProfile(file,sessionId),live,livePermissionConfig};
  const source:ManagedRuntime={id:randomUUID(),peerId,sessionId,configHome:home,owner:managedMarker(home),kind:'owned',state:'ready',
    endpoint:'unix://original.sock',pid:native.pid,procStart:native.startedAt+'-original',createdAt:1};
  prepareRestartProfile(home,source,profile)();
  const verification=await pendingRestartVerification(home,peerId,sessionId,home);assert.ok(verification);
  const replacement:ManagedRuntime={...source,id:randomUUID(),endpoint:'unix://replacement.sock',procStart:native.startedAt+(alive?'':'-replacement'),sessionVerification:verification};
  assert.throws(()=>prepareRestartProfile(home,{...replacement,sessionVerification:undefined},profile)(),{code:'restart_profile_unverified'});
  saveManagedRuntime(home,{...replacement,procStart:replacement.procStart+'-different-generation'});
  assert.throws(()=>prepareRestartProfile(home,{...replacement,sessionVerification:undefined},profile)(),{code:'restart_profile_unverified'});
  saveManagedRuntime(home,replacement);
  prepareRestartProfile(home,{...replacement,sessionVerification:undefined},profile)();
  assert.throws(()=>prepareRestartProfile(home,replacement,{...profile,settings:{...profile.settings,model:'changed'},live:{...profile.live,model:'changed'}})(),{code:'restart_profile_changed'});
  prepareRestartProfile(home,replacement,profile)();
  assert.equal(codexRestartSourceId(home,peerId,sessionId),source.id);
  const route={runtimeId:replacement.id,pid:replacement.pid,procStart:replacement.procStart,configHome:home};
  assert.equal(pendingCodexRestartSource(home,peerId,sessionId,route),true);
  assert.equal(pendingCodexRestartSource(home,peerId,sessionId,{...route,runtimeId:source.id,procStart:source.procStart}),false);
  assert.equal(await stoppedCodexRestartSource(home,peerId,sessionId,{...route,runtimeId:source.id,procStart:source.procStart}),true);
  assert.equal(await stoppedCodexRestartSource(home,peerId,sessionId,route),!alive);
  assert.deepEqual(await exitedRestartProfileSource(home,peerId,sessionId),alive?undefined:route);
  if(alive)await assert.rejects(pendingRestartVerification(home,peerId,sessionId,home),{code:'runtime_launch_unconfirmed'});
  else assert.deepEqual(await pendingRestartVerification(home,peerId,sessionId,home),verification);
  assert.deepEqual(await pendingRestartVerification(home,peerId,sessionId,home,undefined,{source:route}),verification);

  prepareRestartProfile(home,{...replacement,sessionVerification:undefined},profile)();
  completeRestartProfile(home,replacement);assert.equal(codexRestartSourceId(home,peerId,sessionId),source.id);
  completeRestartProfile(home,{...replacement,id:randomUUID()});
  assert.equal(await pendingRestartVerification(home,peerId,sessionId,home),undefined);
});

test('旧代次迁移只在已取得订阅的迁移路径允许保存重启档案',async t=>{
  const home=temporary(t),peerId=randomUUID(),sessionId=randomUUID(),native=await processIdentity(process.pid),file=path.join(home,'session.jsonl');
  writeFileSync(file,row('session_meta',{id:sessionId})+update(sessionId,persisted));
  const {live,livePermissionConfig}=snapshot(sessionId),profile={...await readSessionProfile(file,sessionId),live,livePermissionConfig};
  const legacy:ManagedRuntime={id:randomUUID(),peerId,sessionId,configHome:home,owner:managedMarker(home),kind:'legacy',state:'ready',
    endpoint:'unix://legacy.sock',pid:native.pid,procStart:native.startedAt+'-retired',createdAt:1};
  assert.throws(()=>prepareRestartProfile(home,legacy,profile),{code:'restart_profile_unverified'});
  prepareRestartProfile(home,legacy,profile,{legacy:true})();
  assert.equal((await pendingRestartVerification(home,peerId,sessionId,home))?.restartSourceId,legacy.id);
});

test('中断后核验要求原生命名权限身份及生效配置同时一致',async t=>{
  const home=temporary(t),sessionId=randomUUID(),file=path.join(home,'session.jsonl'),original={...snapshot(sessionId),file};
  const persist=(permissionProfile:unknown)=>writeFileSync(file,[
    {type:'session_meta',payload:{id:sessionId}},
    {type:'event_msg',payload:{type:'thread_settings_applied',thread_id:sessionId,thread_settings:{permission_profile:permissionProfile}}},
  ].map(line=>JSON.stringify(line)).join('\n')+'\n','utf8');
  const client=(id:string,serviceTier='fast')=>({request:async()=>({thread:{id:sessionId,path:file},...settings,serviceTier,activePermissionProfile:{id}})}) as unknown as RpcClient;
  persist(permission);
  assert.equal((await verifyResumedSession(client('nxbridge_fixture'),sessionId,original)).resumed.model,settings.model);
  await assert.rejects(verifyResumedSession(client('other-profile'),sessionId,original),{code:'policy_verification_failed'});
  await assert.rejects(verifyResumedSession(client('nxbridge_fixture','flex'),sessionId,original),{code:'profile_verification_failed',pauseDetail:{code:'service_tier_mismatch',saved:'fast',live:'flex'}});
});

test('暖连接的中断核验缺少精确档位时不发任何恢复或设置请求',async()=>{
  const id=randomUUID(),saved=snapshot(id);
  const incomplete={...saved,settings:{...saved.settings,serviceTier:undefined},live:{...saved.live,serviceTier:undefined}};
  const rpc={request:async()=>assert.fail('宿主默认档位可能已改变')} as unknown as RpcClient;
  await assert.rejects(verifyResumedSession(rpc,id,incomplete),{code:'owned_profile_unverified',phase:'prepare'});
});

test('原生接口投影为 null 的档位，用同轮新落盘原值核验；不同值和缺失字段不能借旧合并值通过',async t=>{
  for(const actualTier of ['opaque-tier-a','other-opaque',undefined]){
    const home=temporary(t),sessionId=randomUUID(),file=path.join(home,'tier.jsonl');
    writeFileSync(file,row('session_meta',{id:sessionId})+update(sessionId,{...persisted,service_tier:'opaque-tier-a'}),'utf8');
    const original=await readSessionProfile(file,sessionId),calls:{method:string;params:any}[]=[];
    const rpc={request:async(method:string,params:any)=>{
      calls.push({method,params});
      if(method==='thread/settings/update'){
        assert.equal(Object.hasOwn(params,'serviceTier'),false,'证明前不能先写期望档位');
        const {service_tier:_,...base}=persisted;
        appendFileSync(file,update(sessionId,{...base,...(actualTier===undefined?{}:{service_tier:actualTier})}),'utf8');
      }
      return{thread:{id:sessionId,path:file},...settings,serviceTier:null,activePermissionProfile:{id:'nxbridge_fixture'}};
    }} as unknown as RpcClient;
    if(actualTier==='opaque-tier-a'){
      const result=await resumeSession(rpc,sessionId,{profile:original,cwd:home});
      assert.equal(result.profile.settings.serviceTier,'opaque-tier-a');assert.ok(result.profile.appliedServiceTier!.offset>original.offset);
    }else{
      await assert.rejects(resumeSession(rpc,sessionId,{profile:original,cwd:home}),{code:'profile_verification_failed',pauseDetail:{code:actualTier===undefined?'service_tier_unverified':'service_tier_mismatch',saved:'opaque-tier-a',...(actualTier===undefined?{}:{live:actualTier})}});
      if(actualTier===undefined)assert.equal((await readSessionProfile(file,sessionId)).settings.serviceTier,undefined,'完整设置不带档位时丢弃过时的合并值');
    }
    assert.equal(calls[0]?.params.serviceTier,'opaque-tier-a');
  }
});

test('实时快照的 null 投影不覆盖同次落盘档位；已加载的中断恢复也能独立核验',async t=>{
  const home=temporary(t),sessionId=randomUUID(),file=path.join(home,'live-tier.jsonl'),calls:{method:string;params:any}[]=[];
  writeFileSync(file,row('session_meta',{id:sessionId})+update(sessionId,{...persisted,service_tier:'opaque-tier-a'}),'utf8');
  const rpc={request:async(method:string,params:any)=>{
    calls.push({method,params});
    if(method==='thread/settings/update'){
      assert.equal(Object.hasOwn(params,'serviceTier'),false);
      appendFileSync(file,update(sessionId,{...persisted,service_tier:'opaque-tier-a'}),'utf8');
    }
    return{thread:{id:sessionId,path:file},...settings,serviceTier:null,activePermissionProfile:{id:'nxbridge_fixture'}};
  }} as unknown as RpcClient;
  const original=await snapshotLiveSession(rpc,sessionId,file);assert.equal(original.live!.serviceTier,null);assert.equal(original.appliedServiceTier!.value,'opaque-tier-a');
  requireExactRestartProfile(original);
  calls.length=0;await resumeSession(rpc,sessionId,{profile:original,cwd:home});assert.equal(calls[0]?.params.serviceTier,'opaque-tier-a');
  calls.length=0;const restored=await verifyResumedSession(rpc,sessionId,original);assert.equal(restored.profile.settings.serviceTier,'opaque-tier-a');
  assert.deepEqual(calls.map(call=>call.method),['thread/resume']);assert.equal(calls[0]?.params.serviceTier,'opaque-tier-a');
  assert.ok(restored.profile.appliedServiceTier!.offset>original.offset);
});

test('旧版实时快照被配置拒绝时只诊断原因，诊断成功也不能用磁盘设置继续重启',async t=>{
  for(const kind of ['diagnosis_failed','diagnosis_passed','other_error'] as const){
    const home=temporary(t),sessionId=randomUUID(),file=path.join(home,'snapshot.jsonl');
    writeFileSync(file,row('session_meta',{id:sessionId})+update(sessionId,persisted));
    const before=fs.readFileSync(file),original=new BridgeError(kind==='other_error'?'timeout':'-32600','原生快照拒绝');
    let requests=0,probes=0;
    const rpc={request:async()=>{requests++;throw original;}} as unknown as RpcClient;
    const verifyResume=async(profile:SessionProfile)=>{
      probes++;assert.equal(profile.sessionId,sessionId);assert.equal(profile.settings.model,settings.model);
      if(kind==='diagnosis_failed')throw new BridgeError('restart_provider_unavailable','原供应商缺失');
    };
    await assert.rejects(snapshotLiveSession(rpc,sessionId,file,verifyResume),error=>{
      if(kind==='diagnosis_failed')assert.equal((error as BridgeError).code,'restart_provider_unavailable');
      else assert.equal(error,original);
      return true;
    });
    assert.equal(requests,1);assert.equal(probes,kind==='other_error'?0:1);assert.deepEqual(fs.readFileSync(file),before);
  }
});

test('旧宿主未回报当前审批策略时无法安全生成档位证明，不提交空设置或改用默认策略',async t=>{
  const home=temporary(t),sessionId=randomUUID(),file=path.join(home,'old-host.jsonl');
  writeFileSync(file,row('session_meta',{id:sessionId})+update(sessionId,{...persisted,service_tier:'opaque-tier-a'}),'utf8');
  const rpc={request:async()=>assert.fail('缺少当前审批策略时不得发送任何设置写入')} as unknown as RpcClient;
  await assert.rejects(readLiveServiceTier(rpc,sessionId,{thread:{id:sessionId,path:file},serviceTier:null}),{code:'profile_unverified'});
  const snapshotRpc={request:async(method:string)=>{assert.equal(method,'thread/resume');return{thread:{id:sessionId,path:file},serviceTier:null};}} as unknown as RpcClient;
  await assert.rejects(snapshotLiveSession(snapshotRpc,sessionId,file),{code:'profile_unavailable'});
});

test('停止前快照的设置补读共享调用方期限，不能再取得独立的五秒预算',async t=>{
  const home=temporary(t),id=randomUUID(),file=path.join(home,'bounded-snapshot.jsonl'),calls:string[]=[];
  writeFileSync(file,row('session_meta',{id})+update(id,persisted),'utf8');
  const rpc={request:async(method:string)=>{
    calls.push(method);
    if(method==='thread/settings/update')appendFileSync(file,'{','utf8');
    return{thread:{id,path:file},...settings};
  }} as unknown as RpcClient;
  const start=performance.now();
  await assert.rejects(snapshotLiveSession(rpc,id,file,undefined,{deadline:performance.now()+100}),{code:'timeout'});
  assert.ok(performance.now()-start<1500);assert.deepEqual(calls,['thread/resume','thread/settings/update']);
});
