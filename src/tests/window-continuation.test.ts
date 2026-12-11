import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {WindowRecovery} from '../broker/recovery/window-recovery.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {ClaudeLineage,claudeForkParent} from '../hosts/claude/claude-lineage.js';
import {type Actor,type RegisterInput} from '../types.js';
import type {Store} from '../storage/store.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

const first='11111111-1111-4111-8111-111111111111';
const second='22222222-2222-4222-8222-222222222222';
const third='33333333-3333-4333-8333-333333333333';
const forkArgs=(old:string,next:string)=>['claude','--session-id',next,'--fork-session','--resume',old];
function setup(t:Parameters<typeof fixture>[0]){
  const f=fixture(t,{implicit:'on-demand'}),home=temporary(t);
  const folder=path.join(home,'projects','test-project');
  mkdirSync(folder,{recursive:true});
  const files=(sessionId:string)=>path.join(folder,sessionId+'.jsonl');
  const input=(sessionId:string,pid:number,host:'claude'|'codex'='claude'):RegisterInput=>registration(host,sessionId,{
    endpoint:{mode:host==='claude'?'claude-inbox':'embedded',epoch:host+':'+pid,address:'test-'+pid,pid,
      procStart:'generation-'+pid,configHome:home,nativeSession:{transcriptPath:files(sessionId)}}
  });
  const states=new Map<number,'alive'|'dead'|'unknown'>([[10,'dead'],[20,'alive'],[30,'alive']]);
  const argv=new Map<string,string[]>();
  const recover=()=>new WindowRecovery(f.store,async requests=>requests.map(req=>states.get(req.pid)??'unknown'),
    undefined,undefined,undefined,new ClaudeLineage(async request=>argv.get(request.sessionId)??['claude']));
  return{...f,home,files,input,recover,states,argv};
}

function actor(store:Store,id:string,callId='call'):Actor{
  const peer=store.peer(id),binding=store.bindings.current(id)!;
  return{host:peer.host,sessionId:peer.sessionId!,memberId:id,callId,binding:{key:binding.key,epoch:binding.epoch}};
}

for(const evidence of ['argv','transcript','both','neither'] as const)test('Claude 会话续接证据 '+evidence,async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),original=actor(f.store,old.id),pair=f.store.pair(old.id,f.x.id);
  if(evidence!=='neither')writeFileSync(f.files(first),[
    JSON.stringify({type:'user',sessionId:first}),
    ...(evidence==='transcript'||evidence==='both'?[JSON.stringify({type:'continued-in',continuedInSessionId:second})]:[]),
  ].join('\n')+'\n','utf8');
  if(evidence==='argv'||evidence==='both')f.argv.set(second,forkArgs(f.files(first),second));
  const recovery=f.recover(),next=await recovery.register(f.input(second,20));
  if(evidence==='neither'){
    assert.notEqual(next.id,old.id);assert.equal(next.kind,'root');
    assert.equal(f.store.cooperationFor(next.id),undefined);
  }else{
    assert.equal(next.id,old.id);assert.equal(next.kind,'fork');assert.equal(next.parentId,first);
    assert.throws(()=>f.store.resolve(original),{code:'stale_context'});
    await assert.rejects(recovery.register(f.input(first,10)),{code:'stale_context'});
  }
  assert.equal(f.store.cooperationFor(old.id)?.id,pair.id);
});

test('Claude 从其他 home 的同名日志分叉时保留原成员并阻止自动配对',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),pair=f.store.pair(old.id,f.x.id);
  const foreign=path.join(temporary(t),first+'.jsonl');
  writeFileSync(f.files(first),JSON.stringify({type:'user',sessionId:first})+'\n','utf8');
  writeFileSync(foreign,JSON.stringify({type:'user',sessionId:first})+'\n','utf8');
  f.argv.set(second,forkArgs(foreign,second));
  const recovery=f.recover(),next=await recovery.register(f.input(second,20));
  assert.notEqual(next.id,old.id);
  assert.throws(()=>recovery.assertUnbound(next),{code:'lineage_choice'});
  assert.equal(f.store.cooperationFor(old.id)?.id,pair.id);
});

test('Claude 自有后台的新会话被识别为后继，原启动预约不会跨会话转交',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),pair=f.store.pair(old.id,f.x.id);
  f.store.updatePeer(old.id,{owner:'nxbridge'});
  f.argv.set(second,forkArgs(first,second));
  const recovery=f.recover(),next=await recovery.register(f.input(second,20));
  assert.notEqual(next.id,old.id);assert.equal(next.parentId,first);
  assert.equal(f.store.peer(old.id).owner,'nxbridge');
  assert.throws(()=>recovery.assertUnbound(next),{code:'lineage_choice'});
  assert.equal(f.store.cooperationFor(old.id)?.id,pair.id);
  const draft=recovery.hold({actor:actor(f.store,next.id),message:'等待选择已有的搭档'},DEFAULT_CONFIG) as {reason:string};
  assert.equal(draft.reason,'lineage_choice');assert.equal(f.codex.created.length,0);
});

test('Claude 多代续接保留房间及草稿，只有一个后继存活才发送',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),old=f.store.register(f.input(first,10)),room=f.store.rooms.create([old.id,f.x.id,f.store.placeholder('agy',old.cwd).id]);
  f.broker.enableRooms();
  const originalMembership=f.store.cooperationFor(old.id)?.membershipId;
  f.argv.set(second,forkArgs(first,second));f.argv.set(third,forkArgs(second,third));
  const recovery=f.recover();f.states.set(10,'alive');
  const middle=await recovery.register(f.input(second,20));assert.notEqual(middle.id,old.id);
  const next=await recovery.register(f.input(third,30));assert.notEqual(next.id,old.id);
  const held=recovery.hold({actor:actor(f.store,next.id),message:'续接后只发送到原房间'},DEFAULT_CONFIG) as any;
  assert.equal(held.status,'lineage_held');
  assert.deepEqual(recovery.status(next.id),{state:'verifying',continuation:true,proofDeadline:held.proof_deadline});
  assert.throws(()=>recovery.assertUnbound(next),{code:'lineage_unverified'});
  f.states.set(10,'dead');t.mock.timers.tick(5000);
  await recovery.retry(()=>assert.fail('两个后继窗口仍存活'));
  assert.equal(recovery.status(next.id)?.state,'verifying');
  f.states.set(20,'dead');t.mock.timers.tick(5000);
  let sends=0;
  const send=(message:any)=>{
    sends++;
    assert.equal(f.store.resolve(message.actor)?.id,old.id);
    assert.equal(f.store.cooperationFor(old.id)?.membershipId,originalMembership);
    return (f.broker as unknown as {acceptRecoveredDraft(input:typeof message):unknown}).acceptRecoveredDraft(message);
  };
  const restarted=f.recover();await restarted.retry(send);await restarted.retry(send);
  assert.equal(sends,1);assert.equal(f.store.peer(old.id).sessionId,third);
  assert.equal(f.store.cooperationFor(old.id)?.id,room.id);
  assert.equal(restarted.status(old.id),undefined);
  assert.equal(f.codex.created.length,0);assert.equal(f.store.getPeer(next.id),undefined);
  const messages=f.store.rooms.history(room.id);
  assert.equal(messages.filter(message=>message.body==='续接后只发送到原房间').length,1);
});

test('旧版本错误配对保留现有消息并给出同一个明确替换命令',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),live=f.store.register(f.input(second,20));
  const original=f.store.pair(old.id,f.x.id),blank=f.store.placeholder('codex',old.cwd),later=f.store.pair(live.id,blank.id);
  const draft=f.store.accept(later,live,'后建配对中的消息','later-message');
  f.argv.set(second,forkArgs(first,second));
  const recovery=f.recover();assert.equal((await recovery.register(f.input(second,20))).id,live.id);
  const command='nxbridge pair --claude '+live.id+' --codex '+f.x.id+' --replace',expected={repair_command:command,
    previous_member:old.id,current_member:live.id,original_partner:f.x.id};
  for(const id of [old.id,live.id,f.x.id]){
    assert.deepEqual(recovery.continuationRepair(id),expected);
    assert.throws(()=>recovery.assertNoContinuationConflict(id),{code:'continuation_pair_conflict',...expected});
  }
  assert.equal(f.store.pairFor(live.id)?.id,later.id);
  assert.equal(f.store.pairFor(old.id)?.id,original.id);
  assert.equal(f.store.message(draft.id).body,'后建配对中的消息');
  f.store.pair(live.id,f.x.id,true);
  assert.equal(recovery.continuationRepair(live.id),undefined);
  assert.equal(f.store.pairById(later.id)?.archived,true);
  assert.ok(f.store.getPeer(blank.id));assert.equal(f.store.message(draft.id).pairId,later.id);
});

test('磁盘父链尚未读完时保存的草稿只在已核验续接后恢复',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),old=f.store.register(f.input(first,10)),pair=f.store.pair(old.id,f.x.id);
  const lineage=new ClaudeLineage(async()=>['claude']);let pending=true;
  t.mock.method(lineage,'observe',async()=>pending?{parents:[],pending:true}:{parents:[first]});
  const recovery=new WindowRecovery(f.store,async identities=>identities.map(({pid})=>f.states.get(pid)??'unknown'),
    undefined,undefined,undefined,lineage);
  const successor=await recovery.register(f.input(second,20));
  const receipt=recovery.hold({actor:actor(f.store,successor.id),message:'核验完才发给原搭档'},DEFAULT_CONFIG) as {status:string};
  assert.equal(receipt.status,'lineage_held');
  pending=false;t.mock.timers.tick(5000);
  const send=(input:Parameters<WindowRecovery['hold']>[0])=>f.broker.send(input,false);
  await recovery.retry(send);await recovery.retry(send);
  assert.equal(f.store.messages().length,1);
  assert.equal(f.store.messages()[0]?.pairId,pair.id);
});

test('同一房间内重新加入的成员资格不能发送旧资格的草稿',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),old=f.store.register(f.input(first,10)),room=f.store.rooms.create([old.id,f.x.id,f.store.placeholder('agy',old.cwd).id]);
  const membership=f.store.cooperationFor(old.id)?.membershipId;
  f.states.set(10,'alive');f.argv.set(second,forkArgs(first,second));
  const recovery=f.recover(),next=await recovery.register(f.input(second,20));
  recovery.hold({actor:actor(f.store,next.id),message:'旧资格授权的草稿'},DEFAULT_CONFIG);
  f.store.rooms.leave(room.id,old.id);
  f.store.rooms.join(room.id,old.id);
  assert.notEqual(f.store.cooperationFor(old.id)?.membershipId,membership);
  f.states.set(10,'dead');t.mock.timers.tick(5000);
  await recovery.retry(()=>assert.fail('成员资格发生变化'));
  assert.equal(f.store.peer(old.id).sessionId,second);
  assert.equal(f.store.rooms.history(room.id).length,0);
});

test('非 daemon Codex 只使用当前 rollout 根元数据的 forked_from_id',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10,'codex')),pair=f.store.pair(f.c.id,old.id);
  const folder=path.join(f.home,'sessions');mkdirSync(folder);
  const file=path.join(folder,'rollout-example-'+second+'.jsonl');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:second,forked_from_id:first}})+'\n'+
    JSON.stringify({type:'session_meta',payload:{id:first,forked_from_id:third}})+'\n','utf8');
  const input=f.input(second,20,'codex');input.endpoint.nativeSession={transcriptPath:file};
  const next=await f.recover().register(input);
  assert.equal(next.id,old.id);assert.equal(next.parentId,first);
  assert.equal(f.store.cooperationFor(old.id)?.id,pair.id);
});

test('Claude 同 ID 恢复可识别已结束绑定，命令解析忽略提示正文',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),pair=f.store.pair(old.id,f.x.id);
  const binding=f.store.bindings.current(old.id)!;
  f.store.bindings.save({...binding,active:false});f.store.deactivate(old.id);
  assert.equal((await f.recover().register(f.input(first,20))).id,old.id);
  assert.equal(f.store.cooperationFor(old.id)?.id,pair.id);
  assert.equal(claudeForkParent(['claude','--',...forkArgs(first,second)],second),undefined);
  assert.equal(claudeForkParent(forkArgs(first,second),third),undefined);
  assert.equal(claudeForkParent(['claude','--fork-session','--resume',first],second),undefined);
});

test('已核验续接保留协作状态文件及待答问题并隔离旧租约',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),pair=f.store.pair(old.id,f.x.id),bound=actor(f.store,old.id);
  const questions=(f.broker as unknown as {questions:import('../integration/mcp/questions.js').Questions}).questions;
  const recovery=(f.broker as unknown as {recovery:import('../broker/recovery/recovery.js').Recovery}).recovery;
  const checkpoint=path.resolve(f.home,'state.md');
  recovery.checkpoint(bound,{action:'set',path:checkpoint});
  const question=questions.create(pair,old,bound,{questions:[{question:'使用哪个选项？',header:'选项',multiSelect:false,
    options:[{label:'甲',description:'选项甲'},{label:'乙',description:'选项乙'}]}]});
  const pending=f.store.questions(true)[0]!,binding=f.store.bindings.current(old.id)!;
  f.store.endBoundContext(binding,'unknown',Date.now(),{preserveQuestions:true});
  assert.equal(f.store.questions(true)[0]?.id,pending.id);
  f.argv.set(second,forkArgs(first,second));
  const continued=new Set<string>(),broker=f.broker as unknown as {startupContinuingQuestions?:Set<string>};
  broker.startupContinuingQuestions=continued;
  try{await f.recover().register(f.input(second,20));}
  finally{broker.startupContinuingQuestions=undefined;}
  questions.recoverAfterStart(continued);
  const now=actor(f.store,old.id),after=f.store.questions(true)[0]!;
  assert.equal(after.id,question.request_id);assert.equal(after.originEpoch,now.binding?.epoch);
  assert.equal(after.expiresAt,pending.expiresAt);assert.equal(recovery.checkpoint(now,{action:'get'}).path,checkpoint);
  assert.throws(()=>recovery.checkpoint(bound,{action:'get'}),{code:'stale_context'});
});
