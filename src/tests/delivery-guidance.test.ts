import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture } from './support/broker-fixture.js';
import { daemonDelivery } from '../broker/delivery/delivery-guidance.js';
import { formatStatus, providerStatusText } from '../integration/mcp/presentation.js';
import {restartPauseStatus} from '../hosts/codex/codex-hook-text.js';
import { providerCause } from '../shared/provider-cause.js';
import { MOD_REVISION } from '../mod-revision.js';

test('用户提交旧式配对草稿后，后续配对检查失败仍返回原消息回执',async t=>{
  const {store,broker,c}=fixture(t);
  const actor={host:'claude' as const,sessionId:'c',callId:'selection-draft'};
  const selection=await broker.dispatch('send',{actor,message:'确认搭档后入账'}) as {selection_id:string;candidates:{key:string}[]};
  const params={actor,selection_id:selection.selection_id};
  await assert.rejects(broker.dispatch('pair.selection.commit',{...params,key:'失效候选'}),{code:'selection_expired'});
  assert.equal(store.messages().length,0);
  t.mock.method(broker as unknown as {finalizeSelection:()=>Promise<void>},'finalizeSelection',async()=>{throw new Error('提交后的核验失败');});
  const saved=await broker.dispatch('pair.selection.commit',{...params,key:selection.candidates[0]!.key}) as Record<string,unknown>;
  const original=store.messageByCall(c.id,'c:selection-draft');
  assert.ok(original);assert.equal(saved.message_id,original.id);assert.equal(saved.persisted,true);assert.equal(saved.status,'paired');
  assert.equal(store.messages().length,1);
});

test('共享 daemon 的发送、状态和选择回执明确等待目标窗口原生输入，取件后提示消失',async t=>{
  const {store,broker,c,x}=fixture(t,{compatibilityWake:'strict'});
  store.saveEndpoint({...store.endpoint(x.id)!,mode:'embedded',configHome:path.resolve('/isolated-codex'),daemon:{address:'unix://test-daemon'}});
  const actor={host:'claude' as const,sessionId:'c',callId:'first'},selection=await broker.dispatch('send',{actor,message:'等待明确选择的任务'}) as any;
  assert.equal(selection.status,'selection_required');assert.equal(selection.candidates[0].delivery_mode,'daemon-pull');assert.match(selection.candidates[0].description,/输入.*消息.*取件/);
  const committed=await broker.dispatch('pair.selection.commit',{actor,selection_id:selection.selection_id,key:selection.candidates[0].key}) as any;
  assert.equal(committed.status,'paired');assert.equal(committed.delivery_wait.state,'waiting_native_input');assert.equal(committed.delivery_wait.session_id,'x');assert.match(committed.message,/尚未确认进入 Codex 上下文/);
  const sent=await broker.dispatch('send',{actor:{...actor,callId:'second'},message:'追加任务'}) as any;
  assert.equal(sent.status,'waiting_native_input');assert.equal(sent.delivery_state,'accepted');assert.equal(sent.read_confirmed,false);assert.equal(sent.delivery_wait.pending,2);assert.match(sent.message,/Codex 窗口「x」.*会话 x/);assert.match(sent.message,/nxbridge pickup/);assert.match(sent.message,/codex resume x/);assert.doesNotMatch(sent.message,/--no-daemon/);
  store.setPaused(true,committed.pair_id);
  const paused=await broker.dispatch('send',{actor:{...actor,callId:'while-paused'},message:'配对暂停时保存的任务'}) as any;
  assert.ok(paused.delivery_wait,JSON.stringify(paused));assert.equal(paused.delivery_wait.state,'paused');assert.match(paused.delivery_wait.message,/配对已暂停.*恢复配对/);
  store.setPaused(false,committed.pair_id);
  const full=await broker.dispatch('status',{actor}) as any,small=await broker.dispatch('status',{actor,model_view:true}) as any;
  const endpoint=store.endpoint(c.id)!,binding=store.bindings.activate({host:'claude',configHome:path.resolve('/isolated-claude'),pid:endpoint.pid!,procStart:endpoint.procStart!},c.id,'c','test');
  store.saveEndpoint({...endpoint,bindingEpoch:binding.epoch,modRevision:MOD_REVISION});
  const mod=await (broker as any).modRead({...actor,binding:{key:binding.key,epoch:binding.epoch}},'status',{sessionId:'c',native:{pid:endpoint.pid,procStart:endpoint.procStart},revision:MOD_REVISION},endpoint.epoch);
  for(const value of [full,small,mod]){assert.equal(value.partner.delivery_mode,'daemon-pull');assert.equal(value.partner.delivery_wait.state,'waiting_native_input');assert.equal(value.partner.delivery_wait.pending,3);}
  assert.match(formatStatus(full),/在Codex 窗口.*nxbridge pickup/);
  const received=broker.receive({host:'codex',sessionId:'x',callId:'pickup'}) as any;assert.equal(received.messages.length,3);
  for(const message of received.messages)store.transition(message.message_id,'contextObserved','测试原生上下文回执');
  assert.equal((broker.status(actor) as any).partner.delivery_wait,undefined);
});

test('daemon 取件提示区分忙碌、暂停、人工等待、上下文切换和离线，不要求重开活跃窗口',async t=>{
  const {store,broker,c,x}=fixture(t,{compatibilityWake:'strict'});store.pair(c.id,x.id);
  const endpoint={...store.endpoint(x.id)!,mode:'embedded' as const,daemon:{address:'unix://test-daemon'}};store.saveEndpoint(endpoint);
  const actor={host:'claude',sessionId:'c',callId:'busy'};store.updatePeer(x.id,{state:'busy'});
  const sent=await broker.dispatch('send',{actor,message:'忙碌线程的任务'}) as any;
  assert.equal(sent.status,'waiting_native_interaction');assert.match(sent.message,/工具调用后取件/);
  for(const [state,expected] of [['ready','waiting_native_input'],['busy','waiting_native_interaction'],['paused','paused'],['needsHuman','needs_human'],['offline','offline']] as const){
    const guidance=daemonDelivery({...x,state},endpoint,1);assert.equal(guidance.delivery_wait?.state,expected);
    assert.match(guidance.delivery_wait!.message,/如原窗口已关闭.*codex resume x.*同一会话.*nxbridge pickup/);
    if(state==='needsHuman')assert.match(guidance.delivery_wait!.message,/不会自动批准/);
    assert.doesNotMatch(guidance.delivery_wait!.message,/重启/);
  }
  assert.equal(daemonDelivery(x,endpoint,1,true).delivery_wait?.state,'context_changing');
  assert.deepEqual(daemonDelivery(x,endpoint,0),{delivery_mode:'daemon-pull'});
  assert.deepEqual(daemonDelivery(x,store.endpoint(c.id),1),{});
});

test('status 文本：模型服务挡住 Codex 时显示原因而不是原因未知，不给恢复命令',()=>{
  const at=Date.parse('2026-11-09T07:28:00Z');
  const partner=(blocking:boolean)=>({id:'x',host:'codex',name:'Codex',state:'busy',health:{state:'silent',turnId:'t',lastProgressAt:at-600000,tools:[],modelRequest:{state:'retrying',kind:'http',statusCode:503,at,source:'native-log',blocking}}});
  const text=formatStatus({paired:true,self:{id:'c',host:'claude',name:'Claude',state:'ready'},partner:partner(true),pending:0,questions:0});
  assert.match(text,/模型服务暂时不可用（返回 503），正在自动重试/);assert.doesNotMatch(text,/原因未知|recover/);
  assert.match(formatStatus({paired:true,self:{id:'c',host:'claude',name:'Claude',state:'ready'},partner:partner(false),pending:0,questions:0}),/原因未知/);
});

test('模型服务原因移到共用模块后，状态里的中文一字不变；英文逐项对应',()=>{

  const before=(r:any)=>{
    const code=r.statusCode?`返回 ${r.statusCode}`:'';
    return r.kind==='auth'?`模型服务拒绝了登录凭据（${code||'认证失败'}）`:r.kind==='quota'?`模型服务限流或额度不足（${code||'限流'}）`:r.kind==='timeout'?'模型服务请求超时':r.kind==='network'?'连不上模型服务':r.kind==='request'?'模型请求失败':r.statusCode>=500?`模型服务暂时不可用（${code}）`:`模型服务拒绝了请求（${code||'请求失败'}）`;
  };
  const at=Date.parse('2026-11-09T07:28:00Z'),clock=new Date(at).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'});
  for(const kind of [undefined,'auth','quota','timeout','network','request','http','other'])for(const statusCode of [undefined,0,null,401,403,404,429,499,500,503,'503']){
    const r={kind,statusCode} as any;
    assert.equal(providerCause(r).zh,before(r),JSON.stringify(r));
    for(const state of ['retrying','failed']){
      const next=kind==='auth'?'需要你检查 Codex 的登录或密钥':'等服务恢复，或到供应商那边查看';
      assert.equal(providerStatusText({modelRequest:{...r,state,at,blocking:true}}),state==='failed'?`这一轮已停止：${before(r)}，最近一次 ${clock}；${next}`:`在等模型服务：${before(r)}，正在自动重试，最近一次 ${clock}；${next}`);
    }
  }
  const table:[Parameters<typeof providerCause>[0],string,string][]=[
    [{kind:'auth'},'模型服务拒绝了登录凭据（认证失败）','model service rejected the credentials (auth failed)'],
    [{kind:'auth',statusCode:401},'模型服务拒绝了登录凭据（返回 401）','model service rejected the credentials (401)'],
    [{kind:'quota'},'模型服务限流或额度不足（限流）','model service rate-limited or out of quota (rate limit)'],
    [{kind:'quota',statusCode:429},'模型服务限流或额度不足（返回 429）','model service rate-limited or out of quota (429)'],
    [{kind:'timeout'},'模型服务请求超时','model service request timed out'],
    [{kind:'network'},'连不上模型服务',"can't reach the model service"],
    [{kind:'request',statusCode:500},'模型请求失败','model request failed'],
    [{kind:'http',statusCode:503},'模型服务暂时不可用（返回 503）','model service temporarily unavailable (503)'],
    [{statusCode:404},'模型服务拒绝了请求（返回 404）','model service refused the request (404)'],
    [{},'模型服务拒绝了请求（请求失败）','model service refused the request (request failed)'],
  ];
  for(const [input,zh,en] of table)assert.deepEqual(providerCause(input),{zh,en},JSON.stringify(input));
});

test('status 文本：子代理已做完但没法确认主线程接着处理时写出原因，不说成没处理',()=>{
  const partner=(childCompletions?:any)=>({id:'x',host:'codex',name:'Codex',state:'ready',...(childCompletions?{childCompletions}:{})});
  const text=formatStatus({paired:true,self:{id:'c',host:'claude',name:'Claude',state:'ready'},partner:partner({unconfirmed:1,needsWake:1,awaitingContext:1,batchId:'b',hold:{batchId:'b',reason:'唤醒次数已用完，自动尝试已停止'}}),pending:0,questions:0});
  assert.match(text,/子代理已做完，尚未确认主线程接着处理：唤醒次数已用完，自动尝试已停止/);assert.doesNotMatch(text,/未读|没人/);
  assert.doesNotMatch(formatStatus({paired:true,self:{id:'c',host:'claude',name:'Claude',state:'ready'},partner:partner({unconfirmed:1,needsWake:0,awaitingContext:1,hold:null}),pending:0,questions:0}),/子代理/);

  const observing=formatStatus({paired:true,self:{id:'c',host:'claude',name:'Claude',state:'ready'},partner:partner({unconfirmed:2,needsWake:1,awaitingContext:1,batchId:'b',hold:{batchId:'b',reason:'当前原生会话不可达或尚未核验',observing:true}}),pending:0,questions:0});
  assert.match(observing,/子代理已做完，正在核对主线程有没有接着处理（当前原生会话不可达或尚未核验），不用操作/);assert.doesNotMatch(observing,/说一句继续|尚未确认主线程/);
});

test('status 文本：后台做完一轮的状态按对去重，正常汇报和工作中不显示，用完次数写明怎么恢复',()=>{
  const view=(extra:any)=>({background_id:'x',foreground_id:'c',state:'completed',completed_at:Date.UTC(2026,0,5,1,30),reason:'no_tools',budget:{used:1,limit:4,remaining:3,awaitingProof:0},...extra});
  const text=(guard?:any,selfGuard?:any)=>formatStatus({paired:true,self:{id:'c',host:'claude',name:'Claude',state:'ready',...(selfGuard?{completion_guard:selfGuard}:{})},partner:{id:'x',host:'codex',name:'Codex',state:'ready',...(guard?{completion_guard:guard}:{})},pending:0,questions:0});
  const limited=view({state:'limited',hold:'wake_budget_exhausted',budget:{used:4,limit:4,remaining:0,awaitingProof:0}});
  assert.match(text(limited),/后台 Codex .*做完一轮停下了（这一轮没调用干活的工具）；自动提醒已用完（4 次），在前台窗口发条消息就会恢复/);
  assert.equal(text(limited,limited).match(/自动提醒已用完/g)?.length,1,'同一对只写一次');
  assert.match(text(view({state:'pending',hold:'foreground_busy'})),/等前台这一轮结束后再提醒/);
  assert.match(text(view({state:'pending',hold:'native_state_unverified'})),/还没能确认后台 Codex的实际状态/);
  assert.match(text(view({})),/做完一轮停下了（这一轮没调用干活的工具）/);
  assert.match(text(view({state:'limited',user_text:'后端给的文字'})),/后端给的文字/);
  for(const quiet of [view({reason:'reported'}),view({state:'running'}),{state:'not_applicable'},view({state:'pending',hold:'background_busy'})])assert.doesNotMatch(text(quiet),/后台 Codex|后台搭档/);
  assert.doesNotMatch(text(),/后台 Codex|后台搭档/);
});

test('status 文本：后台 Codex 重启没完成时写明原因，服务档位对不上时带上原来和现在的档位',()=>{
  const text=(extra:any)=>formatStatus({paired:true,self:{id:'c',host:'claude',name:'Claude',state:'ready'},partner:{id:'x',host:'codex',name:'Codex',state:'paused',pause_reason:'restart_incomplete',...extra},pending:0,questions:0});
  assert.match(text({pause_detail:{code:'service_tier_mismatch',saved:'standard',live:'fast'}}),/服务档位和原来对不上（原来 standard，现在 fast），为免改用别的档位已暂停投递，消息已保留/);
  assert.match(text({pause_detail:{code:'service_tier_unverified'}}),/没能确认服务档位和原来一致/);
  assert.match(text({}),/后台 Codex 的重启没有完整完成，已暂停投递，消息已保留/);
  const command='nxbridge open codex --member x',blocked=restartPauseStatus({code:'service_tier_mismatch',saved:'standard',live:'fast'},command);
  assert.match(blocked.zh,/原来 standard，现在 fast.*在独立终端运行 nxbridge open codex --member x/);
  assert.match(blocked.en,/was standard, now fast.*nxbridge open codex --member x/);
  assert.doesNotMatch(restartPauseStatus().en,/automatically|nxbridge (?:restart|open)/);
  assert.doesNotMatch(formatStatus({paired:true,self:{id:'c',host:'claude',name:'Claude',state:'ready'},partner:{id:'x',host:'codex',name:'Codex',state:'ready'},pending:0,questions:0}),/重启/);
});

test('读不到最新一步时状态只说进度暂时无法观测，不说没有进展；有进度证据时照旧',()=>{
  const status=(health:any)=>formatStatus({paired:true,self:{id:'c',host:'claude',name:'Claude',state:'busy'},partner:{id:'x',host:'codex',name:'Codex',state:'busy',health},pending:0,questions:0});
  const silent={state:'silent',turnId:'t',lastProgressAt:Date.now()-11*60000,tools:[]};
  assert.match(status(silent),/分钟未见进展，原因未知/);
  const unverified=status({...silent,progressEvidence:false});
  assert.match(unverified,/进度暂时无法观测/);assert.doesNotMatch(unverified,/没有进展|未见进展/);
});

test('子代理完成在核对中（observing）时不产生配对异常提醒；真正卡住时照常提醒',async()=>{
  const {pairIssues}=await import('../broker/pairing/pair-anomalies.js');
  const base:any={pair:{id:'p',claude:'c',codex:'x',paused:false,archived:false,createdAt:1},peer:{id:'x',host:'codex',name:'Codex',state:'busy',enabled:true},now:2000000,version:'v',messages:[],transitioning:false,questionPending:false,integration:{scope:'s',since:1999999}};
  const hold={batchId:'b',reason:'当前原生会话不可达或尚未核验'};
  assert.ok(pairIssues({...base,integration:{...base.integration,subagentHold:hold}}).some((issue:any)=>issue.kind==='subagent_completion_held'));
  assert.equal(pairIssues({...base,integration:{...base.integration,subagentHold:{...hold,observing:true}}}).some((issue:any)=>issue.kind==='subagent_completion_held'),false);
});
