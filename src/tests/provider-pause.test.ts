import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../storage/store.js';
import type {RpcClient} from '../ipc/rpc.js';
import {ProviderPauses,providerPauseWaiting,resetPause} from '../broker/health/provider-pause.js';
import {ProviderPauseRuntime} from '../broker/health/provider-pause-runtime.js';
import {agyUsageReset,claudeMeasureHealthy,claudeTextReset,codexHealthy,codexRates,codexReset,parseProviderClock} from '../hosts/provider-reset-signals.js';
import {ClaudeStreamHealth} from '../hosts/claude/claude-stream.js';
import {classifyAgyProviderError} from '../hosts/agy/stdio.js';
import {registration} from './support/registration.js';

const NOW=Date.UTC(2026,11,11,7),WEEK=7*86400000;
const usageError={codexErrorInfo:'usageLimitExceeded',message:"You've hit your usage limit. Try again later."};
const quota=(primary=100,secondary=100)=>({limitId:'codex',
  primary:{windowDurationMins:10080,usedPercent:primary,resetsAt:(NOW+WEEK)/1000},
  secondary:{windowDurationMins:300,usedPercent:secondary,resetsAt:(NOW+7200000)/1000}});

test('重置时钟区分真实窗口、时间精度及有限的旧窗口重试',()=>{
  const reset=codexReset(usageError,codexRates(quota()),NOW)!;
  assert.equal(reset.resetsAt,NOW+WEEK);
  assert.equal(reset.windowLabel,'weekly');
  const first=resetPause(reset,NOW,'scope','turn1',undefined,1000)!;
  assert.equal(first.resumeAt,NOW+WEEK+31000);
  const expired=first.resumeAt!;
  assert.equal(providerPauseWaiting(first,expired),false);
  assert.equal(resetPause(reset,NOW,'scope','turn1',first),undefined);
  const retry=resetPause(reset,expired,'scope','turn2',first)!;
  assert.equal(retry.resumeAt,expired+60000);
  const retry2=resetPause(reset,retry.resumeAt!,'scope','turn3',retry)!;
  assert.equal(retry2.resumeAt,retry.resumeAt!+180000);
  assert.equal(resetPause(reset,retry2.resumeAt!,'scope','turn4',retry2)?.released,true);
  assert.equal(resetPause(reset,expired,'scope','unrelated'),undefined);
  const minute=claudeTextReset("You've hit your session limit · resets 5pm (Asia/Shanghai)",NOW)!;
  assert.equal(minute.resetsAt,Date.UTC(2026,11,11,9));
  assert.equal(resetPause(minute,NOW,'scope','turn',undefined,0)?.resumeAt,minute.resetsAt+90000);
  assert.equal(claudeTextReset("You've hit your session limit · resets 3pm (Asia/Shanghai)",NOW),undefined);
  assert.equal(parseProviderClock('Nov 1st, 2026 1:30 AM',Date.UTC(2026,10,1),'America/New_York'),undefined);
  assert.equal(parseProviderClock('Mar 8th, 2026 2:30 AM',Date.UTC(2026,2,8),'America/New_York'),undefined);
  assert.equal(codexReset({...usageError,message:'Quota exceeded. Check your plan and billing details.'},codexRates(quota()),NOW),undefined);
  assert.equal(codexReset({...usageError,codexErrorInfo:'rateLimitExceeded'},codexRates(quota()),NOW),undefined);
});

test('Claude 仅在相符终态采用结构化配额，稀疏 Mod 信息不证明全部恢复',()=>{
  const signals=new ClaudeStreamHealth(()=>NOW);
  const frame={type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'seven_day',resetsAt:(NOW+WEEK)/1000}};
  signals.observe(frame);
  signals.observe({type:'result',is_error:true,terminal_reason:'blocking_limit'});
  assert.equal(signals.get()?.providerReset,undefined);
  assert.match(signals.get()?.error??'',/上下文/);
  signals.observe(frame);
  signals.observe({type:'result',is_error:true,terminal_reason:'api_error',api_error_status:429});
  const reset=signals.get()?.providerReset;
  assert.equal(reset?.resetsAt,NOW+WEEK);
  assert.equal(claudeMeasureHealthy([],reset!.windows!),false);
  assert.equal(claudeMeasureHealthy([{type:'seven_day',percentUsed:null}],reset!.windows!),false);
  assert.equal(claudeMeasureHealthy([{type:'seven_day',percentUsed:40}],reset!.windows!),true);
  signals.observe({...frame,rate_limit_info:{...frame.rate_limit_info,dailyCapPaused:true}});
  signals.observe({type:'result',is_error:true,terminal_reason:'api_error',api_error_status:429});
  assert.equal(signals.get()?.providerResetDisqualified,true);
});

test('AGY 只为可证实的模型组取最长耗尽窗口，并读取结构化相对延迟',()=>{
  const usage={command:{data:{groups:[
    {name:'Gemini Models',description:'Gemini 3 Pro, Gemini 3 Flash',buckets:[
      {id:'gemini-5h',window:'5h',remaining_fraction:0,reset_time:new Date(NOW+600000).toISOString()},
      {id:'gemini-weekly',window:'weekly',remaining_fraction:0,reset_time:new Date(NOW+WEEK).toISOString()}]},
    {name:'Claude and GPT models',models:['claude-sonnet-4-6'],buckets:[{id:'3p-5h',remaining_fraction:0.75}]},
  ]}}};
  const result=agyUsageReset(usage,'gemini-3-pro',NOW);
  assert.equal(result?.reset.resetsAt,NOW+WEEK);
  assert.deepEqual(result?.alternativeModels,['claude-sonnet-4-6']);
  assert.equal(agyUsageReset(usage,'gemini-unknown',NOW),undefined);
  assert.equal(agyUsageReset(usage,'claude-sonnet-4-6',NOW),undefined);
  assert.equal(classifyAgyProviderError({rpcCode:-32000,data:{status:'RESOURCE_EXHAUSTED',
    details:[{'@type':'type.googleapis.com/google.rpc.RetryInfo',retryDelay:'2.5s'}]}})?.retryAfterMs,2500);
});

test('AGY 暂停原子迁移后仅由共用账本保存，同一个暂停跨重建生效',()=>{
  const store=new Store(':memory:');
  try{
    const sender=store.register(registration('codex','migration-source')),agy=store.placeholder('agy',sender.cwd);
    const room=store.rooms.create([sender.id,agy.id]),membership=store.rooms.membership(room.id,agy.id)!;
    store.setSetting('agyRoomStatus:'+agy.id,{state:'held',memberId:agy.id,membershipId:membership.id,
      providerPause:{kind:'quota',observedAt:NOW,resumeAt:NOW+WEEK,configFingerprint:'old',attempts:1}});
    const first=new ProviderPauses(store);first.migrateAgy();
    assert.equal(store.setting<{providerPause?:unknown}>('agyRoomStatus:'+agy.id)?.providerPause,undefined);
    const second=new ProviderPauses(store);second.migrateAgy();
    assert.deepEqual(second.member(agy.id),first.member(agy.id));
    assert.equal(providerPauseWaiting(second.member(agy.id),NOW+WEEK-1),true);
    assert.equal(providerPauseWaiting(second.member(agy.id),NOW+WEEK),false);
  }finally{store.close();}
});

function codexFixture(){
  const store=new Store(':memory:');
  let now=NOW;
  const proofs=new Map<string,string|null>();
  let readAccount:((address:string)=>void|Promise<void>)|undefined;
  const runtime=new ProviderPauseRuntime(store,async address=>({
    request:async(method:string)=>{
      if(method==='config/read')return{config:{model_provider:'openai'}};
      if(method==='account/read')await readAccount?.(address);
      const id=proofs.get(address);
      if(method==='account/read')return{account:{type:'chatgpt',accountId:id}};
      return{accountId:id};
    },
  } as unknown as RpcClient),()=>{},()=>now);
  const make=(name:string,account:string|null)=>{
    const input=registration('codex',name,{state:'ready'});input.endpoint.address='test:'+name;input.endpoint.configHome='same-home';
    const peer=store.register(input),assistant=store.register(registration('claude','claude-'+name,{state:'ready'}));
    store.rooms.create([peer.id,assistant.id]);proofs.set(input.endpoint.address,account);
    return{peer,endpoint:store.endpoint(peer.id)!};
  };
  const observe=(target:ReturnType<typeof make>,rates:unknown)=>{
    runtime.observeCodexAccount(target.endpoint.address,{method:'account/rateLimits/updated',params:{rateLimits:rates}},[target]);
  };
  const settle=async()=>{
    for(let i=0;i<100&&runtime.pending;i++)await delay(10);
    assert.equal(runtime.pending,false);
  };
  return{store,runtime,proofs,make,observe,settle,advance:(ms:number)=>now+=ms,
    onAccountRead:(read:typeof readAccount)=>{readAccount=read;}};
}

test('Codex 只跨核验同一账户的成员暂停，健康证明覆盖所有窗口且原账户不受换模影响',async()=>{
  const {store,runtime,proofs,make,observe,settle,advance}=codexFixture();
  try{
    const main=make('main','acct-one'),same=make('same','acct-one'),other=make('other','acct-two'),unknown=make('unknown',null);
    observe(main,quota());
    runtime.observeCodex(main.peer,main.endpoint,{id:'failed',status:'failed',error:usageError});
    await settle();
    assert.equal(runtime.effective(main.peer)?.scope,'account');
    assert.equal(runtime.waiting(same.peer),true);
    assert.equal(runtime.waiting(other.peer),false);
    assert.equal(runtime.waiting(unknown.peer),false);
    assert.equal(runtime.waiting(store.updatePeer(same.peer.id,{model:'gpt-other'})),true);
    advance(1000);
    observe(same,{limitId:'codex',primary:{windowDurationMins:10080,usedPercent:10},secondary:null});
    assert.equal(runtime.waiting(main.peer),true);
    assert.equal(codexHealthy(codexRates({primary:{usedPercent:10}}),runtime.effective(main.peer)!.reset!,NOW+1000),false);
    observe(other,quota(10,10));
    assert.equal(runtime.waiting(main.peer),true);
    proofs.set(same.endpoint.address,'acct-two');
    runtime.observeCodexAccount(same.endpoint.address,{method:'account/updated',
      params:{authMode:'chatgpt',accountId:'acct-two',planType:'pro'}},[same]);
    assert.equal(runtime.waiting(same.peer),false);
    assert.equal(runtime.waiting(main.peer),true);
    observe(main,quota(10,10));
    assert.equal(runtime.waiting(main.peer),false);
    assert.equal(runtime.failureCovered(main.peer,'failed'),true);
    assert.equal(runtime.waiting(same.peer),false);
    observe(unknown,quota());
    const replacement={...unknown.endpoint,procStart:'replacement-native-generation'};
    store.saveEndpoint(replacement);
    runtime.observeCodex(unknown.peer,replacement,{id:'replacement-failed',status:'failed',error:usageError});
    await settle();
    assert.equal(runtime.waiting(unknown.peer),false);
  }finally{runtime.stop();store.close();}
});

test('Codex 同账户成功解除共享暂停，模型桶要求同轮原生模型，并保留每个失败来源',async()=>{
  const {store,runtime,make,observe,settle,advance,proofs}=codexFixture();
  try{
    const a=make('a','acct-one'),b=make('b','acct-one'),other=make('other','acct-two');
    const fail=(target:typeof a,id:string)=>runtime.observeCodex(target.peer,target.endpoint,{id,status:'failed',error:usageError});
    observe(a,quota());fail(a,'account-a');await settle();
    const account=runtime.effective(a.peer)!.accountKey!;
    advance(1000);
    observe(b,quota());fail(b,'account-b');await settle();
    assert.equal(runtime.ledger.account(account)?.failureTurnId,'account-b');
    assert.equal(runtime.failureCovered(a.peer,'account-a'),true);
    advance(1000);
    const model='gpt-bucket',bucketMember={...a,peer:store.updatePeer(a.peer.id,{model})};
    observe(bucketMember,{limitId:'gpt-bucket-id',normalModelSlug:model,
      primary:{windowDurationMins:10080,usedPercent:100,resetsAt:(NOW+2*WEEK)/1000}});
    fail(bucketMember,'bucket-a');await settle();
    assert.ok(runtime.ledger.account(account,model));
    const startedAt=advance(2000);
    const complete=(target:typeof a,id:string,time:number)=>runtime.observeCodex(target.peer,store.endpoint(target.peer.id)!,
      {id,status:'completed',startedAt:startedAt/1000,completedAt:time/1000});
    complete(other,'unrelated-complete',advance(1000));
    assert.equal(runtime.ledger.account(account)?.released,undefined);
    complete(b,'same-account-no-bucket',advance(1000));
    assert.equal(runtime.ledger.account(account)?.released,true);
    assert.equal(runtime.ledger.account(account,model)?.released,undefined);
    store.observeRuntimeModel(b.peer,'gpt-other',advance(1000));
    complete(b,'other-bucket',advance(1000));
    assert.equal(runtime.ledger.account(account,model)?.released,undefined);
    store.observeRuntimeModel(b.peer,model,advance(1000));
    complete(b,'same-bucket',advance(1000));
    assert.equal(runtime.ledger.account(account,model)?.released,true);
    assert.equal(runtime.failureCovered(a.peer,'account-a'),true);
    proofs.set(a.endpoint.address,'acct-new');
    runtime.observeCodexAccount(a.endpoint.address,{method:'account/updated',params:{authMode:'chatgpt',accountId:'acct-new'}},[a]);
    await settle();
    observe(a,quota());fail(a,'account-a');await settle();
    assert.equal(runtime.waiting(a.peer),false);
    assert.equal(runtime.failureCovered(a.peer,'account-a'),true);
  }finally{runtime.stop();store.close();}
});

test('Codex 无账号 ID 的计划更新持续保持门禁，较新账号观察在单飞读取后接续',async()=>{
  const {store,runtime,make,observe,settle,advance,onAccountRead}=codexFixture();
  try{
    const target=make('refresh','acct-one');
    observe(target,quota());
    runtime.observeCodex(target.peer,target.endpoint,{id:'failed',status:'failed',error:usageError});
    await settle();
    let unblock!:()=>void,began!:()=>void,reads=0;
    const gate=new Promise<void>(resolve=>{unblock=resolve;}),entered=new Promise<void>(resolve=>{began=resolve;});
    onAccountRead(async()=>{if(++reads===1){began();await gate;}});
    const updated=(planType:string)=>runtime.observeCodexAccount(target.endpoint.address,
      {method:'account/updated',params:{authMode:'chatgpt',planType}},[target]);
    advance(1000);updated('plus');await entered;
    assert.equal(runtime.waiting(target.peer),true);
    advance(1000);updated('pro');
    assert.equal(runtime.waiting(target.peer),true);
    observe(target,quota(15,15));
    assert.equal(runtime.waiting(target.peer),true);
    unblock();await settle();
    assert.equal(reads,2);
    assert.equal(runtime.waiting(target.peer),true);
    advance(1000);observe(target,quota(15,15));
    assert.equal(runtime.waiting(target.peer),false);
  }finally{runtime.stop();store.close();}
});

test('Codex 重复开启保留已放行的账户暂停，核验同一账户后也不会恢复原门禁',async()=>{
  const {store,runtime,make,observe,settle,advance,onAccountRead}=codexFixture();
  try{
    const source=make('source','acct-one'),target=make('target','acct-one');
    observe(source,quota());
    runtime.observeCodex(source.peer,source.endpoint,{id:'quota',status:'failed',error:usageError});
    await settle();
    assert.equal(runtime.waiting(target.peer),true);
    runtime.rearm(target.peer);
    assert.equal(runtime.waiting(target.peer),false);
    runtime.rearm(target.peer);
    assert.equal(runtime.waiting(target.peer),false);
    let unblock!:()=>void,began!:()=>void;
    const gate=new Promise<void>(resolve=>{unblock=resolve;}),entered=new Promise<void>(resolve=>{began=resolve;});
    onAccountRead(async address=>{if(address===target.endpoint.address){began();await gate;}});
    advance(1000);
    runtime.observeCodexAccount(target.endpoint.address,{method:'account/updated',
      params:{authMode:'chatgpt',planType:'pro'}},[target]);
    await entered;
    runtime.rearm(target.peer);
    assert.equal(runtime.waiting(target.peer),false);
    unblock();await settle();
    assert.equal(runtime.waiting(target.peer),false);
    assert.equal(runtime.waiting(source.peer),true);
    advance(1000);
    const model='gpt-bucket',bucketSource={...source,peer:store.updatePeer(source.peer.id,{model})};
    observe(bucketSource,{limitId:'gpt-bucket-id',normalModelSlug:model,
      primary:{windowDurationMins:10080,usedPercent:100,resetsAt:(NOW+2*WEEK)/1000}});
    runtime.observeCodex(bucketSource.peer,bucketSource.endpoint,{id:'model-quota',status:'failed',error:usageError});
    await settle();
    assert.equal(runtime.effective(target.peer)?.reset?.bucketKey,model);
    runtime.rearm(target.peer);
    assert.equal(runtime.waiting(target.peer),false);
    assert.equal(store.setting<string[]>('providerPauseBypass:'+target.peer.id)?.length,2);
  }finally{runtime.stop();store.close();}
});

test('Codex 开启保留原账户暂停的放行，但同一重置时间的新退避仍须放行',async()=>{
  const {store,runtime,make,observe,settle,advance}=codexFixture();
  try{
    const source=make('source','acct-one'),target=make('target','acct-one');
    const fail=(id:string)=>{
      observe(source,quota());
      runtime.observeCodex(source.peer,source.endpoint,{id,status:'failed',error:usageError});
    };
    fail('quota');await settle();
    const first=runtime.effective(source.peer)!;
    runtime.rearm(target.peer);
    assert.equal(runtime.waiting(target.peer),false);
    advance(first.resumeAt!-NOW+1000);
    fail('later-quota');await settle();
    const next=runtime.effective(target.peer)!;
    assert.equal(next.reset?.resetsAt,first.reset?.resetsAt);
    assert.ok(next.observedAt>first.observedAt);
    runtime.rearm(target.peer);
    runtime.rearm(target.peer);
    assert.equal(runtime.waiting(target.peer),false);
    assert.equal(runtime.waiting(source.peer),true);
    assert.equal(store.setting<string[]>('providerPauseBypass:'+target.peer.id)?.length,1);
  }finally{runtime.stop();store.close();}
});

test('Codex 待核验账号可以延续原有暂停，其间不能加入旧账号的新暂停',async()=>{
  const {store,runtime,make,observe,settle,advance,onAccountRead,proofs}=codexFixture();
  try{
    const main=make('main','acct-one'),switching=make('switching','acct-one');
    observe(main,quota());
    runtime.observeCodex(main.peer,main.endpoint,{id:'first',status:'failed',error:usageError});
    await settle();
    advance(1000);observe(main,quota(10,10));
    assert.equal(runtime.waiting(switching.peer),false);
    let unblock!:()=>void,began!:()=>void;
    const gate=new Promise<void>(resolve=>{unblock=resolve;}),entered=new Promise<void>(resolve=>{began=resolve;});
    onAccountRead(async address=>{if(address===switching.endpoint.address){began();await gate;}});
    advance(1000);
    runtime.observeCodexAccount(switching.endpoint.address,{method:'account/updated',
      params:{authMode:'chatgpt',planType:'pro'}},[switching]);
    await entered;
    observe(main,{...quota(),primary:{windowDurationMins:10080,usedPercent:100,resetsAt:(NOW+2*WEEK)/1000}});
    runtime.observeCodex(main.peer,main.endpoint,{id:'new-account-hold',status:'failed',error:usageError});
    for(let i=0;i<100&&!runtime.waiting(main.peer);i++)await delay(10);
    for(let i=0;i<100&&runtime.verifying(main.peer);i++)await delay(10);
    assert.equal(runtime.waiting(main.peer),true);
    assert.equal(runtime.waiting(switching.peer),false);
    proofs.set(switching.endpoint.address,null);unblock();await settle();
    assert.equal(runtime.waiting(main.peer),true);
    assert.equal(runtime.waiting(switching.peer),false);
  }finally{runtime.stop();store.close();}
});

test('Codex 模型拒绝只有分钟文本时，其他窗口的用量快照不能把它扩张到账户',async()=>{
  const {store,runtime,make,settle,observe}=codexFixture();
  try{
    const target=make('minute','acct-one'),same=make('other-model','acct-one');
    const deadline=new Date(NOW+86400000),clock=new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',year:'numeric',
      hour:'numeric',minute:'2-digit',hour12:true}),parts=Object.fromEntries(clock.formatToParts(deadline).map(part=>[part.type,part.value]));
    const time=`${parts.month} ${parts.day}, ${parts.year} ${parts.hour}:${parts.minute} ${parts.dayPeriod}`;
    observe(target,quota());
    runtime.observeCodex(target.peer,target.endpoint,{id:'minute-failure',status:'failed',
      error:{...usageError,message:"You've hit your usage limit for GPT. Switch to another model now, or try again at "+time+'.'}});
    await settle();
    assert.equal(runtime.effective(target.peer)?.scope,'member');
    assert.equal(runtime.waiting(same.peer),false);
  }finally{runtime.stop();store.close();}
});
