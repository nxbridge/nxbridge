import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {RoomInstructions,type MemberRulesComposer} from '../broker/rooms/instructions.js';
import {RoomEngineAdmission} from '../broker/rooms/engine-admission.js';
import type {ModelFamily} from '../shared/model-family.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {Peer} from '../types.js';
import {hook,type HookExecution} from '../integration/hooks/hook-control.js';
import {codexSessionAnchor} from '../integration/hooks/hook-output.js';
import {temporary} from './support/temporary.js';
import {MEMBER_RULES,composeMemberRules,familySection} from '../integration/member-rules.js';
import {memberRulesHeader} from '../shared/member-rule-text.js';
import {memberRulesPullFingerprint,type MemberRulesPull} from '../shared/member-rule-pull.js';
import {modelStatus} from '../integration/mcp/model-output.js';
import {generationFormat,processIdentity} from '../process/process.js';

function composer():MemberRulesComposer{
  return{MEMBER_RULES_REVISION:'mr:fixture-1',composeMemberRules:(host,family)=>`shared rules; host=${host}; family=${family}`,
    familySection:family=>family==='unknown'?'':`family section: ${family}`};
}

function setup(t:TestContext){
  const f=fixture(t),copy=composer(),rules=new RoomInstructions(f.store,copy);
  const pair=f.store.pair(f.c.id,f.x.id);
  f.store.observeRuntimeModel(f.x,'gpt-6.2-sol');
  for(const peer of [f.c,f.x])f.store.saveEndpoint({...f.store.endpoint(peer.id)!,roomCapability:1,
    neutralRulesCapability:1,neutralRulesRevision:copy.MEMBER_RULES_REVISION});
  return{...f,pair,copy,rules};
}

function full(rules:RoomInstructions,peer:Peer,startedAt=Date.now()){
  rules.codexBoundary(peer,startedAt);
  return rules.prepareCodex(peer,'SessionStart',startedAt,startedAt+10000,200000)!;
}
function confirmFull(f:ReturnType<typeof setup>){f.rules.confirmCodex(full(f.rules,f.x).delivery);}

test('无启动回执的 Codex 从状态首项取规则，整份结果经同轮采样后才采用',async t=>{
  const f=setup(t),home=f.broker.home,actor={host:'codex',memberId:f.x.id,sessionId:f.x.sessionId,callId:'pull-rules'};
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  f.broker.installRoomSupport(MEMBER_RULES);
  f.store.rooms.join(f.pair.id,f.store.register(registration('codex','third')).id);
  const hint=await f.broker.dispatch('hook',{hook_event_name:'PostToolUse',session_id:f.x.sessionId,actor,
    context_key:process.pid+':test:'+f.x.sessionId,nxbridge_rule_output_started_at:Date.now()}) as {
      hookSpecificOutput?:{additionalContext:string};nxbridge_member_rules?:unknown};
  assert.equal(hint.nxbridge_member_rules,undefined);
  const context=hint.hookSpecificOutput?.additionalContext??'';
  assert.match(context,/call claude.status \+ read member_rules in full/);
  assert.ok(Buffer.byteLength(context)<=2500);
  const status=()=>f.broker.dispatch('status',{actor,model_view:true}) as Promise<{member_rules?:MemberRulesPull;room_id?:string}>;
  const delivery=()=>f.store.rawSetting('memberRuleDelivery:'+f.x.id),initial=delivery();
  for(const input of [{actor},{actor:{...actor,memberId:undefined},model_view:true}]){
    const result=await f.broker.dispatch('status',input) as {member_rules?:unknown};
    assert.equal(result.member_rules,undefined);
    assert.equal(delivery(),initial,'诊断和代查不能登记规则取件');
  }
  await assert.rejects(f.broker.dispatch('status',{actor:{...actor,via:'child'},model_view:true}),{code:'subagent_denied'});
  assert.equal(delivery(),initial);
  const first=await status(),packet=first.member_rules!;
  assert.notEqual(delivery(),initial);
  assert.equal(Object.keys(first)[0],'member_rules');
  assert.equal(first.room_id,f.pair.id);
  assert.equal(packet.model_family,'gpt');
  assert.equal(packet.text,memberRulesHeader(MEMBER_RULES.MEMBER_RULES_REVISION)+composeMemberRules('codex','gpt'));
  assert.equal(readFileSync(packet.path,'utf8'),packet.text);
  assert.ok(context.includes(JSON.stringify(packet.path)));
  assert.deepEqual((await status()).member_rules,packet);
  assert.equal((await f.broker.dispatch('status',{actor}) as {member_rules?:unknown}).member_rules,undefined);

  const file=path.join(home,'rule-pull.jsonl'),timestamp=new Date().toISOString(),turnId='pull-rules-turn';
  const record=(type:string,payload:unknown,metadata?:unknown)=>JSON.stringify({timestamp,type,payload,metadata})+'\n';
  const item=(payload:unknown,history_sequence:number,sampled_through_sequence?:number)=>
    record('response_item',payload,{history_sequence,sampled_through_sequence});
  const tool=(call_id:string,namespace='mcp__claude')=>({type:'function_call',call_id,name:'status',namespace});
  const output=(call_id:string,result:MemberRulesPull)=>({type:'function_call_output',call_id,
    output:[{type:'input_text',text:'Wall time: 0.0001 seconds\nOutput:'},{type:'input_text',text:JSON.stringify({member_rules:result})}]});
  writeFileSync(file,record('session_meta',{id:f.x.sessionId})+record('event_msg',{type:'task_started',turn_id:turnId})+
    item(tool('wrong-tool','mcp__other'),1)+item(output('wrong-tool',packet),2)+
    item(tool('partial'),3)+item(output('partial',{...packet,text:packet.text.slice(0,-1)}),4)+item({type:'reasoning'},5,4)+
    item(tool('complete'),6)+item(output('complete',packet),7),'utf8');
  f.store.setSetting('codexTranscript:'+f.x.id,{sessionId:f.x.sessionId,file});
  assert.deepEqual((await status()).member_rules,packet);
  appendFileSync(file,item({type:'reasoning',internal_chat_message_metadata_passthrough:{turn_id:'different-turn'}},8,7));
  assert.deepEqual((await status()).member_rules,packet);
  appendFileSync(file,item({type:'reasoning',internal_chat_message_metadata_passthrough:{turn_id:turnId}},9,8));
  assert.equal((await status()).member_rules,undefined);
  assert.equal(f.store.endpoint(f.x.id)?.neutralRulesRevision,packet.revision);
  assert.equal((await status()).member_rules,undefined);
  f.store.observeRuntimeModel(f.x,'claude-opus-5-5');
  const changed=(await status()).member_rules!;
  assert.equal(changed.model_family,'claude');
  assert.notEqual(changed.receipt_id,packet.receipt_id);
  assert.equal(readFileSync(changed.path,'utf8'),changed.text);
  f.store.updatePeer(f.x.id,{enabled:false});
  const disabled=delivery();
  assert.equal((await status()).member_rules,undefined);
  assert.equal(delivery(),disabled);
});

test('同一会话换代后，旧未结束轮次和旧规则取件不能阻止新代次首次取全文',async t=>{
  const f=setup(t),home=f.broker.home,actor={host:'codex',memberId:f.x.id,sessionId:f.x.sessionId,callId:'rules-after-restart'};
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(home,{},async()=>{throw Error('此夹具不启动原生后台。');})});
  f.broker.installRoomSupport(MEMBER_RULES);
  const endpoint=f.store.endpoint(f.x.id)!;
  await f.broker.dispatch('hook',{hook_event_name:'PostToolUse',session_id:f.x.sessionId,actor,
    context_key:endpoint.pid+':'+endpoint.procStart+':'+f.x.sessionId,nxbridge_rule_output_started_at:Date.now()});
  const status=()=>f.broker.dispatch('status',{actor,model_view:true}) as Promise<{member_rules?:MemberRulesPull}>;
  const previous=(await status()).member_rules!;assert.ok(previous.receipt_id);
  const file=path.join(home,'old-open-rules.jsonl'),turnId='old-native-turn',timestamp=new Date().toISOString();
  writeFileSync(file,[
    {type:'session_meta',payload:{id:f.x.sessionId}},
    {type:'event_msg',timestamp,payload:{type:'task_started',turn_id:turnId}},
    {type:'response_item',timestamp,metadata:{client_authored:false},payload:{type:'function_call',call_id:'old-status',name:'status',
      internal_chat_message_metadata_passthrough:{turn_id:turnId}}},
  ].map(value=>JSON.stringify(value)).join('\n')+'\n','utf8');
  f.store.setSetting('codexTranscript:'+f.x.id,{sessionId:f.x.sessionId,file});
  f.store.deactivate(f.x.id,endpoint.epoch);
  f.store.saveEndpoint({...endpoint,epoch:'新端点代次',native:undefined,pid:endpoint.pid!+1,procStart:'后继进程',
    neutralRulesCapability:undefined,neutralRulesRevision:undefined});
  const fresh=(await status()).member_rules!;
  assert.equal(fresh.text,previous.text);assert.ok(fresh.receipt_id);assert.notEqual(fresh.receipt_id,previous.receipt_id);
  assert.equal(f.store.endpoint(f.x.id)?.neutralRulesRevision,undefined);
});

test('状态超过默认原生输出容量时保留整份规则文件，未发出的包不登记回执',t=>{
  const f=setup(t),copy=composer(),home=f.broker.home,rules=new RoomInstructions(f.store,copy,()=> 'gpt',home);
  copy.composeMemberRules=()=> '界'.repeat(12000);
  const source=rules.codexPull(f.x,{})!;
  assert.deepEqual(Object.keys(source),['revision','model_family','path','reason']);
  assert.match(readFileSync(source.path,'utf8'),/界{12000}$/u);
  assert.equal(rules.hasCodexPull(f.x),false);
  assert.equal(rules.adopted(f.x),false);
  copy.MEMBER_RULES_REVISION='mr:fixture-2';
  copy.composeMemberRules=()=> '共享规则';
  const next=rules.codexPull(f.x,{pending:'界'.repeat(12000)})!;
  assert.equal('receipt_id'in next,false);
  rules.pruneCodexPullFiles(Date.now()+1000);
  assert.throws(()=>readFileSync(source.path),{code:'ENOENT'});
  assert.equal(readFileSync(next.path,'utf8'),memberRulesHeader(copy.MEMBER_RULES_REVISION)+'共享规则');
});

test('完整规则优先于过长的模型状态，保留用户待办并在真实采用后恢复完整状态',t=>{
  const f=setup(t),rules=new RoomInstructions(f.store,MEMBER_RULES,()=> 'gpt',f.broker.home);
  const endpoint=f.store.endpoint(f.x.id)!;
  rules.observeCodexCarrier(f.x,`${endpoint.pid}:${endpoint.procStart}:${f.x.sessionId}`);
  const problem={owner:'user',member_id:f.c.id,en:'Run the supplied repair command.'},request={request_id:'user-form',kind:'permission'};
  const full={room_id:f.pair.id,roster_revision:1,self_member_id:f.x.id,members:[{history:'x'.repeat(40000)}],
    problems:[problem,{owner:'auto',en:'Pending.'}],native_requests:[request]};
  const result=rules.codexStatus(f.x,full),packet=result.member_rules as MemberRulesPull;
  assert.equal(packet.text,memberRulesHeader(MEMBER_RULES.MEMBER_RULES_REVISION)+composeMemberRules('codex','gpt'));
  assert.deepEqual(result.problems,[problem]);assert.deepEqual(result.native_requests,[request]);
  assert.equal(result.room_id,full.room_id);assert.equal(result.roster_revision,full.roster_revision);
  assert.equal(result.self_member_id,full.self_member_id);
  assert.match(String(result.notice),/Read the rules, then call status again/);
  assert.equal(rules.adopted(f.x),false,'返回全文不等于已经进入原生模型上下文');
  assert.ok(Buffer.byteLength(JSON.stringify({type:'input_text',text:JSON.stringify(result)}))<=36000);
  assert.equal(full.members[0]!.history.length,40000,'缩短模型输出不能修改原始状态');
  rules.confirmCodexPull(f.x,[{id:packet.receipt_id,fingerprint:memberRulesPullFingerprint(packet)}]);
  assert.equal(rules.adopted(f.x),true);
  assert.deepEqual(rules.codexStatus(f.x,full),full);
});

test('当前所有模型系列的完整规则和待办均能放进一次原生状态回执',t=>{
  const f=setup(t);
  for(const family of ['claude','gpt','gemini','unknown'] as ModelFamily[]){
    const rules=new RoomInstructions(f.store,MEMBER_RULES,()=>family,f.broker.home);
    const endpoint=f.store.endpoint(f.x.id)!;
    rules.observeCodexCarrier(f.x,`${endpoint.pid}:${endpoint.procStart}:${f.x.sessionId}`);
    const scope={room_id:f.pair.id,roster_revision:1,self_member_id:f.x.id};
    const result=rules.codexStatus(f.x,{...scope,members:[{history:'x'.repeat(40000)}],
      problems:[{owner:'user',en:'A user decision is waiting.'}]});
    const packet=result.member_rules as MemberRulesPull;
    assert.equal(packet.text,memberRulesHeader(MEMBER_RULES.MEMBER_RULES_REVISION)+composeMemberRules('codex',family),family);
    for(const key of Object.keys(scope) as (keyof typeof scope)[])assert.equal(result[key],scope[key],family);
    assert.ok(Buffer.byteLength(JSON.stringify({type:'input_text',text:JSON.stringify(result)}))<=36000,family);
    assert.equal(rules.adopted(f.x),false,family);
    const legacy=rules.codexStatus(f.x,{pair_id:f.pair.id,members:[{history:'x'.repeat(40000)}]});
    assert.equal(legacy.pair_id,f.pair.id,family);
    assert.ok(Buffer.byteLength(JSON.stringify({type:'input_text',text:JSON.stringify(legacy)}))<=36000,family);
  }
});

test('用户待办也超出预算时保留原状态，不能声称已经附上全文',t=>{
  const f=setup(t),rules=new RoomInstructions(f.store,MEMBER_RULES,()=> 'gpt',f.broker.home);
  const endpoint=f.store.endpoint(f.x.id)!;
  const original={room_id:f.pair.id,members:[{member_id:f.x.id}],notice:'Original status.',
    problems:[{owner:'user',en:'x'.repeat(40000)}],pair_lost:{restore_command:'nxbridge pair --restore original'}};
  const result=rules.codexStatus(f.x,original),packet=result.member_rules as {reason:string};
  assert.equal(packet.reason,'tool_output_budget');
  const {member_rules:_rules,...status}=result;
  assert.deepEqual(status,original);
  assert.equal(rules.hasCodexPull(f.x),false);
  assert.equal(rules.needsCodexSampling(f.x),false);
  rules.observeCodexCarrier(f.x,`${endpoint.pid}:${endpoint.procStart}:${f.x.sessionId}`);
  assert.equal(rules.needsCodexSampling(f.x),true);
  rules.observeCodexSampling(f.x,endpoint,'absent');
  assert.equal(rules.needsCodexSampling(f.x),false);
  assert.equal(rules.codexNeedsSessionStart(f.x),true);
});

test('无原生钩子的 Codex 首次取全文，后续保留可在压缩后重读的指引，规则仍未采用',t=>{
  const f=setup(t);let family:ModelFamily='gpt';
  const rules=new RoomInstructions(f.store,f.copy,()=>family,f.broker.home);
  const packet=rules.codexPull(f.x,{}) as MemberRulesPull;
  assert.equal(packet.text,memberRulesHeader(f.copy.MEMBER_RULES_REVISION)+f.copy.composeMemberRules('codex','gpt'));
  rules.confirmCodexPull(f.x,[{id:packet.receipt_id,fingerprint:memberRulesPullFingerprint(packet)}]);
  assert.equal(rules.adopted(f.x),false);
  const reference=rules.codexPull(f.x,{})!;
  assert.equal('text'in reference,false);assert.equal('receipt_id'in reference,false);
  assert.equal('reason'in reference&&reference.reason,'hookless_reference');
  assert.equal(reference.path,packet.path);
  assert.match('instruction'in reference?reference.instruction!:'',new RegExp('nxbridge rules rev '+packet.revision));
  assert.match('instruction'in reference?reference.instruction!:'',/after compaction.*in full now/);
  assert.equal(rules.adopted(f.x),false);
  family='claude';assert.equal((rules.codexPull(f.x,{}) as MemberRulesPull).model_family,'claude');
  f.copy.MEMBER_RULES_REVISION='mr:fixture-2';
  assert.ok((rules.codexPull(f.x,{}) as MemberRulesPull).text);
  const endpoint=f.store.endpoint(f.x.id)!;
  rules.observeCodexCarrier(f.x,`${endpoint.pid}:${endpoint.procStart}:${f.x.sessionId}`);
  assert.ok((rules.codexPull(f.x,{}) as MemberRulesPull).text,'有真实钩子载体后继续发完整包，不能沿用仅引用模式');
});

test('没有状态取件时按原生上下文节流规则指引，超预算不消耗提示间隔',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),copy=composer(),rules=new RoomInstructions(f.store,copy,()=> 'gpt',f.broker.home);
  const hint=(budget=2500)=>rules.codexPullHint(f.x,'PostToolUse',budget);
  assert.equal(hint(1),undefined);
  assert.match(hint()!,/call claude\.status/);
  assert.equal(hint(),undefined);
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,mcpNamespace:'nxbridge'});
  t.mock.timers.tick(10001);
  assert.match(hint()!,/call nxbridge\.status/);
  assert.equal(hint(),undefined);
  copy.MEMBER_RULES_REVISION='mr:fixture-2';
  assert.match(hint()!,/fixture-2-gpt\.md/);
});

test('无采样水位时保留全文文件，规则采用仍依赖启动回执，后继运行时代次可重新取全文',t=>{
  const f=setup(t),rules=new RoomInstructions(f.store,f.copy,()=> 'gpt',f.broker.home);
  const endpoint=f.store.endpoint(f.x.id)!;
  rules.observeCodexCarrier(f.x,`${endpoint.pid}:${endpoint.procStart}:${f.x.sessionId}`);
  const packet=rules.codexPull(f.x,{}) as MemberRulesPull;
  assert.ok(packet.receipt_id);assert.equal(rules.hasCodexPull(f.x),true);
  rules.observeCodexSampling(f.x,endpoint,'absent');
  const sessions=new Map([[f.x.id,f.x.sessionId]]);
  rules.prune(sessions,f.store.endpoints());
  assert.equal(rules.hasCodexPull(f.x),false);
  assert.equal(rules.codexPullHint(f.x,'PostToolUse',2500),undefined);
  assert.equal(rules.naturalRuleCarrier(f.x),undefined);
  assert.equal(rules.codexNeedsSessionStart(f.x),true);
  const reference=rules.codexPull(f.x,{})!;
  assert.equal('reason'in reference&&reference.reason,'sampling_unavailable');
  assert.equal('receipt_id'in reference,false);assert.equal(reference.path,packet.path);
  assert.equal('owner'in reference&&reference.owner,'user');
  assert.equal('reason_code'in reference&&reference.reason_code,'rules_codex_session_start_required');
  assert.match('status_text'in reference&&reference.status_text?.en||'',/codex --cd .* resume x to resume the same session \(history kept\)/);
  rules.confirmCodexPull(f.x,[{id:packet.receipt_id,fingerprint:memberRulesPullFingerprint(packet)}]);
  assert.equal(rules.adopted(f.x),false);
  rules.confirmCodex(full(rules,f.x).delivery);
  assert.equal(rules.adopted(f.x),true);
  assert.equal(rules.codexNeedsSessionStart(f.x),false);
  f.store.deactivate(f.x.id,endpoint.epoch);
  const next={...endpoint,epoch:'后继端点',pid:endpoint.pid!+1,procStart:'后继进程代次',
    neutralRulesCapability:undefined,neutralRulesRevision:undefined};
  f.store.saveEndpoint(next);
  rules.prune(sessions,f.store.endpoints());
  assert.equal((rules as unknown as {codexSampling:Map<string,unknown>}).codexSampling.size,0);
  rules.observeCodexSampling(f.x,endpoint,'absent');
  rules.observeCodexSampling(f.x,next,'present');
  assert.equal(rules.codexNeedsSessionStart(f.x),false);
  const nextPacket=rules.codexPull(f.x,{}) as MemberRulesPull;
  assert.equal(nextPacket.text,packet.text);assert.ok(nextPacket.receipt_id);
});

test('Codex 当前代次的自然规则载体与全文回执分开核验',t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.x.id)!;
  f.store.saveEndpoint({...endpoint,neutralRulesCapability:undefined,neutralRulesRevision:undefined});
  const key=(pid:number)=>`${pid}:${endpoint.procStart}:${f.x.sessionId}`;
  f.rules.observeCodexCarrier(f.x,key(endpoint.pid!+1));
  assert.equal(f.rules.naturalRuleCarrier(f.x),undefined);
  f.rules.observeCodexCarrier(f.x,key(endpoint.pid!));
  assert.equal(f.rules.naturalRuleCarrier(f.x)?.epoch,endpoint.epoch);
  assert.equal(f.rules.adopted(f.x),false);
  f.store.saveEndpoint({...endpoint,neutralRulesCapability:undefined,neutralRulesRevision:undefined,runtimeId:'other-generation'});
  assert.equal(f.rules.naturalRuleCarrier(f.x),undefined);
});

test('中立规则按实际家族升级旧会话，旧锁定不能抑制，成员增减也不重复全文',t=>{
  const f=setup(t);
  f.store.setSetting('codexRoomInstructions:'+f.x.id,{session:f.x.sessionId,members:[]});
  const began=Date.now(),inTurn=(at=began+1)=>f.rules.prepareCodex(f.x,'PostToolUse',at,at+10000,2500);
  assert.equal(inTurn(),undefined);
  const start=full(f.rules,f.x,began);
  assert.match(start.text,/replace all earlier nxbridge partner\/room rules.*\nshared rules; host=codex; family=gpt/);
  assert.equal(f.rules.adopted(f.x),false);
  f.rules.confirmCodex(start.delivery);
  assert.equal(f.rules.adopted(f.x),true);
  assert.equal(inTurn(),undefined);
  const y=f.store.register(registration('codex','third'));
  f.store.rooms.join(f.pair.id,y.id);
  assert.equal(inTurn(),undefined);
  f.store.rooms.leave(f.pair.id,y.id);
  assert.equal(inTurn(),undefined);
  const compact=full(f.rules,f.x,began+2);
  assert.match(compact.text,/replace all earlier/);
  assert.equal(f.rules.adopted(f.x),false);
  f.rules.confirmCodex(start.delivery);
  assert.equal(f.rules.adopted(f.x),false);
  f.rules.confirmCodex(compact.delivery);
  assert.equal(f.rules.adopted(f.x),true);
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,runtimeId:'different-native-context'});
  assert.equal(f.rules.adopted(f.x),false);
  assert.match(full(f.rules,f.x,began+3).text,/replace all earlier/);
});

test('实际模型切换只替换当前家族，未知家族清除旧节，文字版本变化替换全文',t=>{
  const f=setup(t);confirmFull(f);
  const update=(byteBudget=2500)=>f.rules.prepareCodex(f.x,'PostToolUse',Date.now(),Date.now()+10000,byteBudget);
  f.store.observeRuntimeModel(f.x,'claude-opus-5-5');
  const switched=update()!;
  assert.match(switched.text,/family is now claude.*\nfamily section: claude/);
  assert.doesNotMatch(switched.text,/shared rules|section: gpt/);
  assert.equal(update(),undefined);
  f.rules.confirmCodex(switched.delivery);
  assert.equal(update(),undefined);
  f.store.observeRuntimeModel(f.x,null);
  const unknown=update()!;
  assert.equal(unknown.text,'nxbridge: your model family is now unknown; your earlier family section no longer applies (no replacement)');
  f.rules.confirmCodex(unknown.delivery);
  f.copy.MEMBER_RULES_REVISION='mr:fixture-2';
  assert.equal(update(),undefined);
  assert.match(full(f.rules,f.x,Date.now()+1).text,/rev mr:fixture-2.*\nshared rules; host=codex; family=unknown/);
});

test('迟到的原生回调不能把家族换回更旧的模型',t=>{
  const f=setup(t),startedAt=Date.now();confirmFull(f);
  assert.equal(f.store.observeRuntimeModel(f.x,'claude-opus-5-5',startedAt+1),true);
  assert.equal(f.store.observeRuntimeModel(f.x,'gpt-6.2-sol',startedAt),false);
  assert.match(f.rules.prepareCodex(f.x,'PostToolUse',startedAt+1,startedAt+10000,2500)!.text,/family is now claude/);
});

test('丢失轮中回执、重新加载协调器且家族切回后，显式覆盖可能写出的家族',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t);confirmFull(f);
  const update=(rules:RoomInstructions)=>rules.prepareCodex(f.x,'PostToolUse',Date.now(),Date.now()+10000,2500);
  f.store.observeRuntimeModel(f.x,'claude-opus-5-5');
  const lost=update(f.rules)!;
  f.store.observeRuntimeModel(f.x,'gpt-6.2-sol');
  assert.equal(update(f.rules),undefined);
  assert.equal(f.rules.adopted(f.x),false);
  t.mock.timers.tick(10001);
  const restarted=new RoomInstructions(f.store,f.copy),correction=update(restarted)!;
  assert.match(correction.text,/family is now gpt.*\nfamily section: gpt/);
  restarted.confirmCodex(lost.delivery);
  assert.equal(restarted.adopted(f.x),false);
  restarted.confirmCodex(correction.delivery);
  assert.equal(restarted.adopted(f.x),true);
});

test('未知系列首个会话开始就带通用自身规范，轮中未知替换同样受大小限制',t=>{
  const f=setup(t),rules=new RoomInstructions(f.store,MEMBER_RULES);
  f.store.observeRuntimeModel(f.x,null);
  const first=full(rules,f.x);assert.ok(first.text.includes(familySection('unknown')));
  rules.confirmCodex(first.delivery);
  assert.equal(rules.adopted(f.x),true);
  f.store.observeRuntimeModel(f.x,'claude-fable-5-2');
  const known=rules.prepareCodex(f.x,'PostToolUse',Date.now(),Date.now()+10000,2500)!;
  assert.ok(known.text.includes(familySection('claude')));rules.confirmCodex(known.delivery);
  f.store.observeRuntimeModel(f.x,null);
  const unknown=rules.prepareCodex(f.x,'PostToolUse',Date.now(),Date.now()+10000,2500)!;
  assert.ok(Buffer.byteLength(unknown.text)<=2500);
  assert.match(unknown.text,/model family is now unknown;.*loads at your next session start/);
  rules.confirmCodex(unknown.delivery);assert.equal(rules.adopted(f.x),false);
  const compact=full(rules,f.x,Date.now()+1);assert.ok(compact.text.includes(familySection('unknown')));
  rules.confirmCodex(compact.delivery);assert.equal(rules.adopted(f.x),true);
});

test('轮中放不下长家族节时先撤销旧节，直到自然会话开始才确认全文',t=>{
  const f=setup(t);confirmFull(f);
  const longSection='长家族节'.repeat(2000);
  f.copy.familySection=()=>longSection;
  f.copy.composeMemberRules=(_host,family)=>family==='claude'?longSection:'共享规则';
  f.store.observeRuntimeModel(f.x,'claude-opus-5-5');
  const update=(byteBudget:number)=>f.rules.prepareCodex(f.x,'UserPromptSubmit',Date.now(),Date.now()+10000,byteBudget);
  assert.equal(update(10),undefined);
  const removal=update(2500)!;
  assert.equal(removal.text,'nxbridge: your model family is now claude; your earlier family section no longer applies; the new one loads at your next session start (meanwhile follow the shared rules)');
  f.rules.confirmCodex(removal.delivery);
  assert.equal(f.rules.adopted(f.x),false);
  assert.equal(update(2500),undefined);
  const start=full(f.rules,f.x,Date.now()+1);
  assert.ok(start.text.endsWith(longSection));
  f.rules.confirmCodex(start.delivery);
  assert.equal(f.rules.adopted(f.x),true);
});

test('原生辅助登记保留同一生产者的规则资格，旧版或不同生产进程撤销旧证据',t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.x.id)!,bridge={pid:process.pid,procStart:'mcp-one'};
  const mcp=(revision?:string,procStart=bridge.procStart)=>f.store.register(registration('codex',f.x.sessionId!,{
    memberRulesProducer:true,endpoint:{...endpoint,bridge:{...bridge,procStart},neutralRulesCapability:revision?1:undefined,neutralRulesRevision:revision},
  }));
  mcp(f.copy.MEMBER_RULES_REVISION);
  confirmFull(f);
  f.store.register(registration('codex',f.x.sessionId!));
  assert.equal(f.rules.adopted(f.x),true);
  mcp();
  assert.equal(f.store.endpoint(f.x.id)?.neutralRulesCapability,undefined);
  assert.equal(f.rules.adopted(f.x),false);
  mcp(f.copy.MEMBER_RULES_REVISION);
  assert.equal(f.rules.adopted(f.x),false);
  const pending=full(f.rules,f.x,Date.now()+1);
  mcp(undefined,'mcp-two');
  f.rules.confirmCodex(pending.delivery);
  assert.equal(f.store.endpoint(f.x.id)?.neutralRulesCapability,undefined);
});

test('Claude 命令辅助登记保留 Mod 资格，Mod 自身降级不会继承旧字段',t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.c.id)!;
  const registered=(mod:boolean)=>f.store.register(registration('claude',f.c.sessionId!,{
    endpoint:{...endpoint,bridge:{pid:process.pid,procStart:mod?'old-bridge':'new-fallback-bridge'},
      questionSupport:mod||undefined,neutralRulesCapability:undefined,neutralRulesRevision:undefined},
  }));
  assert.equal(f.rules.adopted(f.c),true);
  registered(false);
  assert.equal(f.rules.adopted(f.c),true);
  registered(true);
  assert.equal(f.rules.adopted(f.c),false);
});

test('Mod 规则缺口撤回资格，辅助登记保留原因，健康生产者清除缺口',t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.c.id)!,gap={code:'unsupported_engine' as const,version:'2.1.329'};
  const producer=(neutralRulesGap:typeof gap|undefined)=>f.store.register(registration('claude',f.c.sessionId!,{
    memberRulesProducer:true,endpoint:{...endpoint,neutralRulesCapability:1,neutralRulesRevision:f.copy.MEMBER_RULES_REVISION,neutralRulesGap},
  }));
  producer(gap);
  assert.equal(f.store.endpoint(f.c.id)?.neutralRulesCapability,undefined);
  assert.equal(f.rules.adopted(f.c),false);
  f.store.register(registration('claude',f.c.sessionId!,{endpoint:{...endpoint,neutralRulesCapability:undefined,neutralRulesRevision:undefined}}));
  assert.deepEqual(f.store.endpoint(f.c.id)?.neutralRulesGap,gap);
  const binding=f.store.bindings.current(f.c.id),actor={host:'claude' as const,sessionId:f.c.sessionId!,memberId:f.c.id,callId:'gap-status',...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  const status=f.broker.status(actor) as any;
  assert.deepEqual(status.self.rules_gap,gap);
  assert.deepEqual((modelStatus(status).self as any).rules_gap,gap);
  f.broker.enableRooms();
  assert.deepEqual(f.broker.roomCoordinator!.memberViews(f.pair.id).find(member=>member.member_id===f.c.id)?.rules_gap,gap);
  producer(undefined);
  assert.equal(f.store.endpoint(f.c.id)?.neutralRulesGap,undefined);
  assert.equal(f.rules.adopted(f.c),true);
});

test('会话开始的全文回执可采用中立规则，同一旧 MCP 正常登记不抹掉证据',t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.x.id)!;
  const oldMcp=(procStart:string)=>f.store.register(registration('codex',f.x.sessionId!,{
    memberRulesProducer:true,endpoint:{...endpoint,neutralRulesCapability:undefined,neutralRulesRevision:undefined,
      bridge:{pid:process.pid,procStart}},
  }));
  oldMcp('unchanged');
  assert.equal(f.rules.adopted(f.x),false);
  confirmFull(f);
  assert.equal(f.store.endpoint(f.x.id)?.neutralRulesSource,'hook');
  oldMcp('unchanged');
  assert.equal(f.rules.adopted(f.x),true);
  oldMcp('old-replacement');
  assert.equal(f.rules.adopted(f.x),false);
});

test('命令 hook 只在实际输出保留完整规则时交付回执，并剥离内部回执字段',async t=>{
  const home=temporary(t),calls:string[]=[],text='nxbridge rules rev test: rules\n完整规则';
  let ack:(()=>Promise<void>)|undefined;
  let otherContext='';
  const execution:HookExecution={home,configHome:home,runtime:{pid:process.pid,procStart:'native',appServer:true,managedDaemon:false},
    call:(async(method:string)=>{
      calls.push(method);
      if(method==='hook')return{nxbridge_member_rules:{text,receipt:'server-receipt'},
        hookSpecificOutput:{additionalContext:otherContext}};
      return{};
    }) as HookExecution['call']};
  const run=async(event:string)=>hook('codex',{hook_event_name:event,session_id:'thread'},value=>{ack=value;},execution) as
    Promise<{nxbridge_member_rules?:unknown;hookSpecificOutput:{additionalContext:string}}>;
  const compact=await run('SessionStart');
  assert.equal(compact.nxbridge_member_rules,undefined);
  assert.deepEqual(codexSessionAnchor({hook_event_name:'SessionStart',source:'compact'},compact),compact);
  assert.equal(compact.hookSpecificOutput.additionalContext,text);
  assert.deepEqual(calls,['hook']);
  await ack!();
  assert.deepEqual(calls,['hook','hook.client.ack']);
  ack=undefined;otherContext='x'.repeat(2500);
  const crowded=await run('PostToolUse');
  assert.equal(crowded.hookSpecificOutput.additionalContext,otherContext);
  assert.equal(crowded.nxbridge_member_rules,undefined);
  assert.equal(ack,undefined);
});

test('独立 App Server 只凭已核验的原生身份使用规则载体，首轮回执确认全文',async t=>{
  const f=fixture(t),home=f.broker.home,session_id='external-owned';
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  f.broker.installRoomSupport(MEMBER_RULES);
  const address='unix://'+path.join(home,'external.sock');
  const registrationInput=registration('codex',session_id,{endpoint:{mode:'app-server',address,epoch:address,configHome:home,pid:null,procStart:null}});
  const peer=f.store.adopt(f.store.placeholder('codex',home).id,registrationInput);
  assert.equal(peer.owner,'nxbridge');
  const transcriptPath=path.join(home,session_id+'.jsonl');
  const identity=await processIdentity(process.pid);
  const native={pid:identity.pid,procStart:identity.startedAt,appServer:true,managedDaemon:false,appServerListener:address};
  const broker=f.broker as unknown as {observeCodexAppServerStart(input:Record<string,unknown>,sessionId:string,configHome:string,identity:typeof native,deadline:number):Promise<void>};
  let linked=true;
  Object.assign(f.codex,{verifyHookThread:async(listener:string,sessionId:string,configHome:string,transcript:string)=>{
    if(listener===address&&sessionId===session_id&&configHome===home&&transcript===transcriptPath)return()=>linked;
  }});
  const input={session_id,hook_event_name:'SessionStart',transcript_path:transcriptPath};
  const observe=(hookInput:Record<string,unknown>=input,origin=native)=>broker.observeCodexAppServerStart(hookInput,session_id,home,origin,performance.now()+3000);
  await observe(input,{...native,appServerListener:'unix://other-server'});
  await observe({...input,transcript_path:path.join(home,'other',session_id+'.jsonl')});
  assert.equal(f.store.endpoint(peer.id)?.native,undefined);


  const previous=spawn(process.execPath,['-e','process.stdin.resume()'],{windowsHide:true});
  const exited=once(previous,'exit'),prior=await processIdentity(previous.pid!).finally(()=>previous.stdin.end());
  await exited;
  const old={pid:prior.pid,procStart:prior.startedAt},endpoint=f.store.endpoint(peer.id)!;
  f.store.saveEndpoint({...endpoint,native:old,bridge:old});
  f.store.deactivate(peer.id);
  assert.equal(f.store.register(registrationInput).id,peer.id);
  assert.deepEqual(f.store.endpoint(peer.id)?.native,old);
  linked=false;await observe();assert.deepEqual(f.store.endpoint(peer.id)?.native,old);
  linked=true;await observe();
  assert.deepEqual(f.store.endpoint(peer.id)?.native,{pid:native.pid,procStart:native.procStart,generationFormat});
  assert.equal(f.store.endpoint(peer.id)?.bridge,undefined);
  const calls:string[]=[];
  const run=async(hook_event_name:string)=>{
    const input={session_id,hook_event_name,source:'startup',model:'gpt-5.1-codex',transcript_path:transcriptPath};
    let ack:(()=>Promise<void>)|undefined;
    const execution:HookExecution={home,configHome:home,runtime:native,startedAt:Date.now(),
      call:(async(method:string,params:unknown)=>{calls.push(method);return f.broker.dispatch(method,params);}) as HookExecution['call']};
    const result=await hook('codex',input,value=>{ack=value;},execution);
    return{output:codexSessionAnchor(input,result),ack};
  };

  assert.equal(f.store.bindings.current(peer.id),undefined);
  const first=await run('SessionStart');
  assert.deepEqual(first.output,{hookSpecificOutput:{hookEventName:'SessionStart',
    additionalContext:memberRulesHeader(MEMBER_RULES.MEMBER_RULES_REVISION)+composeMemberRules('codex','gpt')}});
  assert.equal(f.store.endpoint(peer.id)?.neutralRulesRevision,undefined);
  const current=f.store.endpoint(peer.id)!;
  assert.equal(current.pid,null);assert.equal(current.procStart,null);
  const instructions=(f.broker as unknown as {roomServices:{instructions:RoomInstructions}}).roomServices.instructions;
  assert.equal(instructions.naturalRuleCarrier(f.store.peer(peer.id))?.epoch,current.epoch);
  assert.equal(instructions.adopted(f.store.peer(peer.id)),false);
  await first.ack!();
  assert.equal(f.store.endpoint(peer.id)?.neutralRulesRevision,MEMBER_RULES.MEMBER_RULES_REVISION);
  const next=await run('UserPromptSubmit');
  assert.deepEqual(next,{output:{},ack:undefined});
  assert.deepEqual(calls,['hook','hook.client.ack','hook']);
});

test('ACP 只确认实际发送的规则快照，途中模型变化和旧代次不能借回执提前采用新节',t=>{
  const f=fixture(t),g=f.store.placeholder('agy',f.x.cwd),copy=composer();
  let family:ModelFamily='gemini';
  const rules=new RoomInstructions(f.store,copy,()=>family),room=f.store.rooms.create([f.x.id,g.id]);
  f.store.updatePeer(g.id,{sessionId:'agy-session',state:'ready'});
  const route={roomId:room.id,memberId:g.id,membershipId:f.store.rooms.membership(room.id,g.id)!.id,generation:'agy-generation',sessionId:'agy-session'};
  const endpoint={peerId:g.id,mode:'agy-acp' as const,address:'agy:'+route.generation,epoch:route.generation,runtimeId:route.generation,
    pid:null,procStart:null,seenAt:Date.now(),active:true,neutralRulesCapability:1 as const,neutralRulesRevision:copy.MEMBER_RULES_REVISION};
  f.store.saveEndpoint(endpoint);
  f.store.setSetting('agyRoomInstructions:v1:'+JSON.stringify([room.id,route.membershipId,route.sessionId]),true);
  const first=rules.prepareAgy(route)!;
  assert.match(first.text,/host=agy; family=gemini/);
  assert.deepEqual(rules.prepareAgy(route),first);
  const firstDelivery=rules.submitAgy(route,first.adoption!)!;
  family='claude';
  rules.settleAgy({...route,generation:'stale'},firstDelivery,true);
  assert.match(rules.prepareAgy(route)!.text,/replace all earlier/);
  rules.settleAgy(route,firstDelivery,true);
  const next=rules.prepareAgy(route)!;
  assert.equal(next.text,'nxbridge: your model family is now claude; the section below replaces your earlier family section\nfamily section: claude');
  assert.equal(rules.adopted(f.store.peer(g.id)),false);
  const nextDelivery=rules.submitAgy(route,next.adoption!)!;
  rules.settleAgy(route,nextDelivery,true);
  assert.equal(rules.prepareAgy(route),undefined);
  assert.equal(rules.adopted(f.store.peer(g.id)),true);
  family='unknown';
  const unknown=rules.prepareAgy(route)!;
  const unknownDelivery=rules.submitAgy(route,unknown.adoption!)!;

  rules.settleAgy(route,unknownDelivery,false);
  family='claude';
  assert.equal(rules.prepareAgy(route),undefined);
  family='unknown';
  const possiblySent=rules.submitAgy(route,unknown.adoption!)!;
  family='claude';
  const replacement=rules.prepareAgy(route)!;
  assert.match(replacement.text,/family is now claude/);
  const replacementDelivery=rules.submitAgy(route,replacement.adoption!)!;
  rules.settleAgy(route,replacementDelivery,false);
  assert.match(rules.prepareAgy(route)!.text,/family is now claude/);
  f.store.rooms.leave(room.id,g.id);f.store.rooms.join(room.id,g.id);
  rules.settleAgy(route,possiblySent,true);
  family='unknown';
  assert.deepEqual(rules.prepareAgy({...route,membershipId:f.store.rooms.membership(room.id,g.id)!.id}),unknown);
});

test('N2 升级不等待规则回执，仍须结算运行中旧预约，保留成员、消息和回复编号',t=>{
  const f=setup(t),before=f.store.rooms.members(f.pair.id);
  const message=f.store.rooms.accept({roomId:f.pair.id,expectedRevision:f.store.rooms.room(f.pair.id)!.revision,senderId:f.c.id,
    callId:'before-adoption',body:'升级前的原文',addressees:[{peerId:f.x.id,replyRequired:true}]}).message;
  let settled=false;
  const admission=new RoomEngineAdmission(f.store,f.rules,()=>settled);
  assert.deepEqual(admission.poll(),[]);
  confirmFull(f);
  assert.deepEqual(admission.poll(),[]);
  settled=true;
  const [adopted]=admission.poll();
  assert.equal(adopted?.id,f.pair.id);assert.equal(adopted.kind,'room');
  assert.deepEqual(f.store.rooms.members(f.pair.id),before);
  assert.deepEqual(f.store.rooms.message(message.id),message);
  assert.equal(f.store.pairFor(f.x.id),undefined);
  assert.equal(f.store.legacyPairFor(f.x.id)?.id,f.pair.id);
  assert.deepEqual(admission.poll(),[]);
  const reply=f.store.rooms.accept({roomId:f.pair.id,expectedRevision:adopted.revision,senderId:f.x.id,callId:'after-adoption',
    body:'保留原回复关联',inReplyTo:message.id,addressees:[{peerId:f.c.id,replyRequired:false}]}).message;
  assert.equal(reply.inReplyTo,message.id);
});

for(const state of ['sending','runtimeQueued','held','unknown'] as const)test(`旧提交状态 ${state} 结算前保留旧路径，原生证明到达后才升级`,t=>{
  const f=setup(t),room=f.store.rooms.room(f.pair.id)!;
  confirmFull(f);
  const original=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.c.id,callId:'native-pending',
    body:'旧原生投递',addressees:[{peerId:f.x.id,replyRequired:false}]}).message;
  const copy=f.store.rooms.deliveryFor(original.id,f.x.id)!;
  assert.ok(f.store.claimPair(original.id,0,f.store.endpoint(f.x.id)));
  if(state!=='sending')assert.ok(f.store.rooms.transition(copy,state));
  assert.equal(f.store.rooms.delivery(copy)?.state,state);
  const admission=new RoomEngineAdmission(f.store,f.rules,()=>true);
  assert.deepEqual(admission.poll(),[]);
  assert.equal(f.store.pairFor(f.x.id)?.id,room.id);
  f.store.rooms.transition(copy,'contextObserved');
  assert.equal(admission.poll()[0]?.id,room.id);
  assert.equal(f.store.rooms.deliveryFor(original.id,f.x.id)?.state,'contextObserved');
});

test('升级必须确认房间能力，无须两端规则版本一致',t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.c.id)!;
  confirmFull(f);
  const admission=new RoomEngineAdmission(f.store,f.rules,()=>true);
  f.store.saveEndpoint({...endpoint,roomCapability:undefined});
  assert.deepEqual(admission.poll(),[]);
  assert.equal(f.store.pairFor(f.x.id)?.id,f.pair.id);
  f.store.saveEndpoint({...endpoint,neutralRulesCapability:undefined,neutralRulesRevision:'older-client'});
  assert.equal(f.rules.adopted(f.c),false);
  assert.equal(admission.poll()[0]?.id,f.pair.id);
});

test('协调器在旧执行路径空闲后自动采用中立双人引擎，无需重建成员',async t=>{
  const f=setup(t);
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  f.broker.installRoomSupport(f.copy);
  const invoke=(event:string,startedAt:number)=>f.broker.dispatch('hook',{
    hook_event_name:event,session_id:f.x.sessionId,actor:{host:'codex',memberId:f.x.id,sessionId:f.x.sessionId,callId:'rule-hook'},
    context_key:process.pid+':test:'+f.x.sessionId,source:'compact',nxbridge_rule_output_started_at:startedAt,
  }) as Promise<{nxbridge_member_rules?:{text:string;receipt:string}}>;
  const before=Date.now();
  assert.equal((await invoke('PostToolUse',before)).nxbridge_member_rules,undefined);
  const lost=(await invoke('SessionStart',before)).nxbridge_member_rules!;
  assert.match(lost.text,/replace all earlier/);
  assert.equal(f.rules.adopted(f.x),false);
  const streamed=(await invoke('SessionStart',before+1)).nxbridge_member_rules!;
  await f.broker.dispatch('hook.client.ack',{receipt:lost.receipt});
  assert.equal(f.rules.adopted(f.x),false);
  await f.broker.dispatch('hook.client.ack',{receipt:streamed.receipt});
  assert.equal(f.rules.adopted(f.x),true);
  await f.broker.pump();
  assert.equal(f.store.rooms.room(f.pair.id)?.kind,'room');
  assert.equal(f.store.cooperationFor(f.x.id)?.id,f.pair.id);
  assert.equal(f.store.cooperationFor(f.c.id)?.id,f.pair.id);
});
