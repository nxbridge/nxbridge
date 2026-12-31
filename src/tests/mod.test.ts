import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdirSync, readFileSync } from 'node:fs';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import { spawnSync } from 'node:child_process';
import { RUNTIME_NOTICE_SUMMARY } from '../broker/health/runtime-notice-delivery.js';
import { fixture } from './support/broker-fixture.js';
import {writeHosting} from '../broker/recovery/session-hosting.js';
import {RuntimeRecoveryHold} from '../shared/errors.js';
import {hookRefreshRetryLimitMessage} from '../hosts/codex/codex-hook-text.js';
import {mod as executeMod, type ModExecution} from '../integration/mod/mod-control.js';
import {errorLine} from '../integration/mcp/model-error.js';
import {composerAuthority} from './support/composer.js';
import {registration} from './support/registration.js';
import {processIdentity} from '../process/process.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {claudePermissionClass,claudePermissionModes} from '../hosts/claude/claude-inbound.js';
import {hook} from '../integration/hooks/hook-control.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {reloadAction, reloadStatusView, MOD_RELOAD_SETTLE_MS, MOD_RELOAD_STABLE_MS} from '../integration/mod/mod-reload.js';
import {MOD_REVISION} from '../mod-revision.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import {temporary,temporaryAlias} from './support/temporary.js';
import {assertRegisteredToolSchemas} from './support/tool-schemas.js';
import {modQuestionControlSchema} from '../integration/mcp/question-control-protocol.js';
import {modContextSchema} from '../integration/mod/mod-protocol.js';
import {harness,questionInputs} from './support/mod-harness.js';


const sentQuestionSchema=modQuestionControlSchema.extend(modContextSchema.shape).strict();
test.afterEach(()=>{for(const input of questionInputs.splice(0))sentQuestionSchema.parse(input);});

const stopEvent=(prompt_id:string,stop_hook_active=false)=>({session_id:'session',prompt_id,stop_hook_active,background_tasks:[],session_crons:[]});

test('Claude Mod 实际注册的工具参数声明完整类型和数组元素',async()=>{
  const h=await harness();
  await h.run('session.start',{});
  assert.deepEqual(h.tools.map(tool=>tool.name).sort(),['answer_question','ask_user','checkpoint','choose_partner','config',
    'partner_profile','read_messages','recover_partner','reload_plugins','select_partner','set_enabled']);
  assertRegisteredToolSchemas(h.tools,'Claude Mod');
});

test('Mod 同轮 Stop 拦截保留忙碌，退款按继续片段的动作判定',async()=>{
  for(const continuation of ['静默','发送','服务端工具']){
    const h=await harness();await h.run('session.start',{});
    h.response('turn-stop-check',async()=>{
      await h.run('turn.complete',{turnId:'native'});
      return{block:'核实仍有可做的工作',intervention_id:'stop-credit'};
    });
    await h.run('turn.start',{turnId:'native'});
    await h.run('tool.call',{tool:'Bash',tool_use_id:'previous'});
    assert.deepEqual(await h.run('classic.Stop',stopEvent('prompt')), {block:'核实仍有可做的工作'});
    await h.snapshot();
    assert.equal(h.calls.at(-1).nativeBackground.tasks,undefined);
    assert.equal(h.calls.some(c=>c.operation==='state'&&c.state==='ready'),false);
    assert.equal(h.calls.some(c=>c.operation==='turn-completed'),false);
    if(continuation==='发送')await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'结果',tool_use_id:'send'});
    if(continuation==='服务端工具'){
      const step=h.run('turn.step',{turnId:'native',model:'native'},async function*(){
        yield{type:'content_block_start',content_block:{type:'server_tool_use',name:'web_search',id:'server'}};
      });
      for await(const _ of step){}
    }
    await h.run('classic.Stop',stopEvent('prompt',true));
    await h.run('turn.complete',{turnId:'native'});
    const done=h.calls.filter(c=>c.operation==='turn-completed');
    assert.equal(done.length,1);assert.equal(done[0].turn_id,'native');
    assert.deepEqual(done[0].interventions,[{id:'stop-credit',inert:continuation==='静默'}]);
    assert.equal(done[0].stats.actions,continuation==='静默'?1:2);
    assert.equal(done[0].stats.workTools,continuation==='服务端工具'?2:1);
    assert.deepEqual(done[0].background,{tasks:0,crons:0});
    assert.deepEqual(h.calls.filter(c=>c.operation==='turn-stop-check').map(c=>c.stop_hook_active),[false,true]);
  }
});

test('Mod 并行工作在进度汇报后才返回时，完成事实仍标记后续工作',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'parallel'});
  let release!:()=>void,started!:()=>void;
  const ready=new Promise<void>(resolve=>{started=resolve;}),pending=new Promise<void>(resolve=>{release=resolve;});
  const work=h.run('tool.call',{tool:'Read',tool_use_id:'parallel-read'},async()=>{started();await pending;return{result:'文件内容'};});
  await ready;t.mock.timers.tick(10);
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'进度',tool_use_id:'parallel-send'});
  const reportedAt=Date.now();t.mock.timers.tick(10);release();await work;
  await h.run('classic.Stop',stopEvent('parallel'));await h.run('turn.complete',{turnId:'parallel'});
  const completed=h.calls.find(c=>c.operation==='turn-completed');assert.ok(completed);assert.ok(completed.stats.lastWorkAt>reportedAt);
  assert.equal(completed.stats.workTools,1);
});

const stepTools=(tools:[string,string][])=>async function*(){for(const [i,[id,name]] of tools.entries())yield{kind:'tool',index:i,id,name};};
async function runStep(h:any,turnId:string,index:number,tools:[string,string][]){for await(const _ of h.run('turn.step',{turnId,index,model:'native'},stepTools(tools))){}}
async function finishTurn(h:any,turnId:string){await h.run('classic.Stop',stopEvent(turnId));await h.run('turn.complete',{turnId});return h.calls.findLast((c:any)=>c.operation==='turn-completed'&&c.turn_id===turnId)?.stats;}
const peerRow=(text:string,uuid:string)=>[{origin:{kind:'peer'},uuid},async()=>({uuid,message:{role:'user',content:[{type:'text',text}]}})] as const;

test('Mod 完成事实按根轮模型步骤给出发信回执、最后工作步骤和本轮房间消息编号',async()=>{
  const h=await harness();await h.run('session.start',{});
  const wake='[nxbridge message_id=aaa-111 from "Codex" to "me"]\n任务';

  await h.run('turn.start',{turnId:'before',text:'本人任务'});await finishTurn(h,'before');
  await h.run('prompt.submit',{origin:{kind:'peer'},text:wake});
  await h.run('session.append',...peerRow(wake,'wake'));
  await h.run('turn.start',{turnId:'steps',text:wake});
  await runStep(h,'steps',0,[['read-0','Read'],['send-0','SendMessage']]);
  await h.run('tool.call',{tool:'Read',tool_use_id:'read-0'});
  h.response('send',{message_id:'ack-1',status:'sent',persisted:true});
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'收到',tool_use_id:'send-0'});
  await h.run('session.append',...peerRow('[nxbridge system_notice source=runtime notice_id=n:1]\n通知','notice'));
  await h.run('session.append',...peerRow('<cross-session-message from="x">\n[nxbridge message_id=bbb-222 from "Gemini" to "me"]\n补充\n</cross-session-message>','mid'));

  await h.run('session.append',{origin:{kind:'peer'},uuid:'queued'},async()=>({uuid:'queued',message:{role:'user',type:'attachment',content:[{type:'text',text:'[nxbridge message_id=ccc-333 from "Codex" to "me"]\n排队'}]}}));
  await runStep(h,'steps',1,[['edit-1','Edit'],['list-1','ListAgents']]);
  await h.run('tool.call',{tool:'Edit',tool_use_id:'edit-1'});await h.run('tool.call',{tool:'ListAgents',tool_use_id:'list-1'});

  await h.run('tool.call',{tool:'Bash',agentId:'child',tool_use_id:'child-bash'});
  h.error('send',{code:'not_member',message:'没有这个成员',uncertain:false});
  await runStep(h,'steps',2,[['rejected','SendMessage'],['search-2','ToolSearch'],['read-msgs','mcp__nxbridge__read_messages']]);
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'再说一句',tool_use_id:'rejected'});
  await h.run('tool.call',{tool:'ToolSearch',tool_use_id:'search-2'});

  h.response('read-messages',{room_id:'room',messages:[{id:'ddd-444'}]});
  await h.run('tool.call',{tool:'mcp__nxbridge__read_messages',message_ids:['ddd-444'],tool_use_id:'read-msgs'});
  const stats=await finishTurn(h,'steps');
  assert.deepEqual(stats.sends,[{message_id:'ack-1',step:0}]);
  assert.equal(stats.lastWorkStep,1);
  assert.deepEqual(stats.roomMessageIds,['aaa-111','bbb-222','ccc-333','ddd-444']);

  await h.run('prompt.submit',{origin:{kind:'user'},text:'[nxbridge message_id=eee-555 from "Codex" to "me"]\n贴的'});
  await h.run('turn.start',{turnId:'quiet',text:'[nxbridge message_id=eee-555 from "Codex" to "me"]\n贴的'});
  const quiet=await finishTurn(h,'quiet');
  assert.deepEqual([quiet.sends,quiet.roomMessageIds,quiet.lastWorkStep],[[],[],undefined]);
});

test('Mod 步骤、回执或消息头说不清时整项省略，不给部分顺序',async()=>{
  const cases:[string,(h:any)=>Promise<void>,boolean[]][]=[
    ['无步骤的工作',async h=>{await h.run('tool.call',{tool:'Bash',tool_use_id:'unmapped'});},[false,false,true]],
    ['结果不明的发信',async h=>{
      await runStep(h,'t',1,[['s','SendMessage']]);h.error('send',{code:'broker_unavailable',message:'后台断开',uncertain:true});
      await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'结果',tool_use_id:'s'});},[false,true,true]],
    ['重放的旧回执',async h=>{
      await runStep(h,'t',1,[['again','SendMessage']]);h.response('send',{message_id:'old-1',status:'sent',persisted:true,reused:true});
      await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'结果',tool_use_id:'again'});},[false,true,true]],
    ['读消息结果读不懂',async h=>{
      await runStep(h,'t',1,[['recv','mcp__plugin_nxbridge_bridge__receive_messages']]);
      await h.run('tool.call',{tool:'mcp__plugin_nxbridge_bridge__receive_messages',tool_use_id:'recv'},async()=>({result:[{type:'text',text:'不是 JSON'}]}));},[true,true,false]],
    ['子代理代发',async h=>{
      h.response('send',{message_id:'child-1',status:'sent',persisted:true});
      await h.run('tool.call',{tool:'SendMessage',agentId:'child',to:'nxbridge:codex',message:'结果',tool_use_id:'child-send'});},[false,true,true]],
    ['备用发信暂扣',async h=>{
      await runStep(h,'t',1,[['fb','mcp__plugin_nxbridge_bridge__send_message']]);
      await h.run('tool.call',{tool:'mcp__plugin_nxbridge_bridge__send_message',tool_use_id:'fb'},async()=>({result:[{type:'text',text:JSON.stringify({send_outcome:'held'})}]}));},[false,true,true]],
    ['备用发信钩子出错',async h=>{
      await runStep(h,'t',1,[['fb','mcp__plugin_nxbridge_bridge__send_message']]);
      await h.run('tool.call',{tool:'mcp__plugin_nxbridge_bridge__send_message',tool_use_id:'fb'},async()=>{throw new Error('宿主中断');}).catch(()=>{});},[false,true,true]],
    ['超长编号',async h=>{await h.run('session.append',...peerRow(`[nxbridge batch count=2 message_ids=a1,${'n'.repeat(140)}]\n[nxbridge message_id=a1 from "Codex" to "me"]\n正文`,'long'));},[true,true,false]],
    ['根步骤缺编号',async h=>{
      for await(const _ of h.run('turn.step',{turnId:'t',model:'native'},async function*(){yield{type:'content_block_start',content_block:{type:'server_tool_use',name:'web_search',id:'srv'}};})){}},[false,false,true]],
    ['头解析失败',async h=>{await h.run('session.append',...peerRow('[nxbridge batch count=3 message_ids=a1,b2]\n[nxbridge message_id=a1 from "Codex" to "me"]\n正文','bad'));},[true,true,false]],
  ];
  for(const [name,act,expected] of cases){
    const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'t',text:'本人任务'});
    await runStep(h,'t',0,[['work','Read']]);await h.run('tool.call',{tool:'Read',tool_use_id:'work'});
    await act(h);
    const stats=await finishTurn(h,'t');
    assert.deepEqual(['sends' in stats,'lastWorkStep' in stats,'roomMessageIds' in stats],expected,name);
  }

  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'fallback',text:'本人任务'});
  await runStep(h,'fallback',2,[['fb','mcp__plugin_nxbridge_bridge__send_message']]);
  await h.run('tool.call',{tool:'mcp__plugin_nxbridge_bridge__send_message',tool_use_id:'fb'},async()=>({result:[{type:'text',text:JSON.stringify({send_outcome:'accepted',message_id:'fb-1',persisted:true})}]}));
  assert.deepEqual((await finishTurn(h,'fallback')).sends,[{message_id:'fb-1',step:2}]);
});

test('Mod 继续片段的 Stop 立即确认已应用提示，后台任务未归零时也不等待完成事实',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'native'});
  h.response('turn-stop-check',(input:any)=>input.stop_hook_active?{}:{block:'继续一次',intervention_id:'applied'});
  assert.ok((await h.run('classic.Stop',stopEvent('first'))).block);
  await h.run('classic.Stop',{...stopEvent('continued',true),background_tasks:[{id:'still-running'}],session_crons:[{id:'cron'}]});
  const confirmations=h.calls.filter(c=>c.operation==='turn-stop-check'&&c.stop_hook_active);
  assert.equal(confirmations.length,1);assert.equal(confirmations[0].turn_id,'native');assert.deepEqual(confirmations[0].background,{tasks:1,crons:1});
  await h.run('turn.complete',{turnId:'native'});assert.equal(h.calls.some(c=>c.operation==='turn-completed'),false);
});

test('Mod 已应用提示的确认失败或下游 Stop 抛错后，空闲监测仍重报同一原生事实直到确认',async()=>{
  for(const failure of ['确认失败','下游抛错']){
    const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'native'});
    let confirmations=0;
    h.response('turn-stop-check',(input:any)=>{
      if(!input.stop_hook_active)return{block:'继续一次',intervention_id:'applied'};
      confirmations++;assert.equal(input.deadline_at,undefined);
      if(failure==='确认失败'&&confirmations===1)throw Error('确认链路暂时断开');
      return{confirmed:true};
    });
    await h.run('classic.Stop',stopEvent('first'));
    const continued={...stopEvent('continued',true),background_tasks:[{id:'job'}],session_crons:[{id:'cron'}]};
    if(failure==='下游抛错')await assert.rejects(h.run('classic.Stop',continued,async()=>{throw Error('下游停止失败');}));
    else await h.run('classic.Stop',continued);
    await h.run('turn.complete',{turnId:'native'});assert.equal(h.calls.some(c=>c.operation==='turn-completed'),false);
    const before=confirmations;await h.tick();assert.equal(confirmations,before+1);await h.tick();assert.equal(confirmations,before+1,'确认之后不继续轮询同一回执');
  }
});

test('Mod 只结合同轮成功完成与未被拦截的明确空闲 Stop',async()=>{
  for(const scenario of ['先完成','先停止','下游拦截','下游阻止','后台任务','中断','后台不可用','旧轮回执']){
    const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'native'});
    const stream=h.run('turn.step',{turnId:'native',model:'native'},async function*(){yield{kind:'text',text:'结束'};});
    for await(const _ of stream){}
    const complete=(isAborted=false)=>h.run('turn.complete',{turnId:'native',isAborted});
    const stop=stopEvent('prompt');
    if(scenario==='先完成'){
      await complete();
      assert.equal(h.calls.filter(c=>c.operation==='state').at(-1)?.state,'ready');
      assert.equal(h.calls.some(c=>c.operation==='turn-completed'),false,'原生完成可以更新状态，Stop 缺席时不能证明后台工作已结束');
    }
    if(scenario==='后台任务')stop.background_tasks.push({id:'job'} as never);
    if(scenario==='后台不可用')h.error('turn-stop-check',{code:'unreachable'});
    if(scenario==='旧轮回执'){
      h.response('turn-stop-check',async()=>{await h.run('turn.start',{turnId:'new'});return{block:'过期',intervention_id:'expired'};});
    }
    const downstream=scenario==='下游拦截'?{block:'原生拦截'}:scenario==='下游阻止'?{preventContinuation:'原生阻止'}:{};
    assert.deepEqual(await h.run('classic.Stop',stop,async()=>{
      if(scenario==='下游拦截')await complete();
      return downstream;
    }),downstream);
    if(!['先完成','下游拦截'].includes(scenario))await complete(scenario==='中断');
    const completed=h.calls.filter(c=>c.operation==='turn-completed');
    assert.equal(completed.length,['先完成','先停止','后台不可用'].includes(scenario)?1:0,scenario);
    if(['下游拦截','旧轮回执'].includes(scenario)){
      assert.equal(h.calls.some(c=>c.operation==='state'&&c.state==='ready'),false,scenario);
      assert.equal(h.calls.filter(c=>c.operation==='turn-stop-check').length,scenario==='旧轮回执'?1:0,scenario);
    }
    if(scenario==='下游阻止')assert.equal(h.calls.filter(c=>c.operation==='state').at(-1)?.state,'ready');
  }
});

test('Mod 已进入的 Stop 暂缓报空闲，宿主 Stop 异常退出后由原生完成收尾',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'native'});
  const original=Error('下游 Stop 处理失败');
  await assert.rejects(()=>h.run('classic.Stop',stopEvent('current'),async()=>{
    await h.run('turn.complete',{turnId:'native'});
    assert.equal(h.calls.some(c=>c.operation==='state'&&c.state==='ready'),false);
    throw original;
  }),error=>error===original);
  const ready=h.calls.filter(c=>c.operation==='state').at(-1);
  assert.equal(ready?.state,'ready');assert.equal(ready?.nativeBackground.tasks,undefined);
  assert.equal(h.calls.some(c=>c.operation==='turn-completed'),false);
});

test('Mod 阻止停止后 API 失败不等待下一个 Stop，不确认干预或后台归零',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'failed'});
  h.response('turn-stop-check',{block:'继续一次',intervention_id:'provisional'});
  assert.ok((await h.run('classic.Stop',stopEvent('first'))).block);
  await h.run('classic.StopFailure',{session_id:'session',error:'invalid_request',error_details:'400 请求失败'});
  await h.run('turn.complete',{turnId:'failed',isAborted:false});
  const terminal=h.calls.filter(c=>c.operation==='state').at(-1);
  assert.equal(terminal?.state,'ready');assert.equal(terminal?.nativeHealth.state,'failed');
  assert.equal(terminal?.nativeHealth.completion,'failed');assert.equal(terminal?.nativeBackground.tasks,undefined);
  assert.equal(h.calls.some(c=>c.operation==='turn-completed'),false);
});

test('Mod 同轮干预后未收到第二次 Stop，原生终态仍结束忙碌但不确认干预',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'terminal'});
  h.response('turn-stop-check',{block:'继续一次',intervention_id:'proposed'});
  assert.ok((await h.run('classic.Stop',stopEvent('first'))).block);
  assert.equal(h.calls.some(c=>c.operation==='state'&&c.state==='ready'),false);
  await h.run('turn.complete',{turnId:'terminal',isAborted:false});
  const terminal=h.calls.filter(c=>c.operation==='state').at(-1);
  assert.equal(terminal?.state,'ready');assert.equal(terminal?.nativeBackground.tasks,undefined);
  assert.equal(h.calls.some(c=>c.operation==='turn-completed'),false);
});

test('Mod Stop 接受宿主复用提示编号，只确认已继续的干预且超时回应不阻塞',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2000000});
  const h=await harness();await h.run('session.start',{});
  await h.run('turn.start',{turnId:'first'});
  await h.run('classic.Stop',stopEvent('reused'));await h.run('turn.complete',{turnId:'first'});
  await h.run('turn.start',{turnId:'timely'});
  h.response('turn-stop-check',{block:'继续一次',intervention_id:'applied'});
  assert.ok((await h.run('classic.Stop',stopEvent('reused'))).block);
  await h.run('classic.Stop',stopEvent('changed',true));await h.run('turn.complete',{turnId:'timely'});
  assert.deepEqual(h.calls.find(c=>c.operation==='turn-completed'&&c.turn_id==='timely')?.interventions,[{id:'applied',inert:true}]);
  await h.run('turn.start',{turnId:'late'});
  h.response('turn-stop-check',(input:any)=>{assert.equal(input.deadline_at,2001500);t.mock.timers.tick(1500);return{block:'过期',intervention_id:'expired'};});
  assert.deepEqual(await h.run('classic.Stop',stopEvent('late')),{});await h.run('turn.complete',{turnId:'late'});
  assert.deepEqual(h.calls.find(c=>c.operation==='turn-completed'&&c.turn_id==='late')?.interventions,[]);
});

test('Mod 已知无适用配对跳过停止查询，协作工具仍计动作但不计干活',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('status',{paired:false});await h.tick();
  await h.run('turn.start',{turnId:'unpaired'});
  await h.run('classic.Stop',stopEvent('first'));await h.run('turn.complete',{turnId:'unpaired'});
  assert.equal(h.calls.some(c=>c.operation==='turn-stop-check'),false);
  h.response('status',{paired:true,completion_guard:{state:'not_applicable'}});await h.tick();
  await h.run('turn.start',{turnId:'same-role'});
  await h.run('classic.Stop',stopEvent('same'));await h.run('turn.complete',{turnId:'same-role'});
  assert.equal(h.calls.some(c=>c.operation==='turn-stop-check'),false);
  h.response('status',{paired:true});await h.tick();
  await h.run('turn.start',{turnId:'paired'});
  for(const tool of ['ListAgents','mcp__plugin_nxbridge_bridge__receive_messages','mcp__plugin_nxbridge_codex__receive_messages','ToolSearch','sleep'])await h.run('tool.call',{tool,tool_use_id:tool});
  await h.run('classic.Stop',stopEvent('second'));
  const stats=h.calls.find(c=>c.operation==='turn-stop-check')?.stats;
  assert.equal(stats?.actions,5);assert.equal(stats?.workTools,2);
});

test('Mod 仅在原生明确丢弃完成提醒时回报未提交，允许后台沿用原编号重试',async()=>{
  for(const knownDrop of [true,false]){
    const h=await harness({deferPrompts:true});await h.run('session.start',{});
    const id='background-completed:fixture',notice={id,source:'background_completed',wake:true,message:'后台已做完一轮',interventionId:id};
    h.response('monitor',{notices:[notice]});await h.tick();
    h.response('prompt',knownDrop?{drop:'原生暂时拒绝'}:{context:[]});
    await h.consumePrompt();
    const ack=h.calls.find(c=>c.operation==='monitor-ack');
    assert.equal(ack?.notice_id,id);
    assert.equal(ack?.state,knownDrop?'not_submitted':'unknown');

    await h.tick();
    assert.deepEqual(h.calls.filter(c=>c.operation==='monitor-enqueue').map(c=>c.notice_id),knownDrop?[id,id]:[id]);
  }
});

test('Mod 真人补额绑定一条已接受的原生输入及其首次开启的根轮次',async()=>{
  const h=await harness();await h.run('session.start',{});
  const submit=(kind:string,text:string)=>h.run('prompt.submit',{origin:{kind},text});
  const start=(turnId:string,text:string)=>h.run('turn.start',{turnId,text});
  await submit('composer','取消的关联');await start('different','别的轮次');await start('replay','取消的关联');
  await submit('composer','相同正文');await submit('peer','相同正文');await start('peer','相同正文');
  await submit('bridge','远程输入');await start('bridge','远程输入');
  h.response('config-model',{value:true});
  await submit('sdk','普通 SDK');await start('script','普通 SDK');
  h.response('surfaces',['vscode']);
  await submit('sdk','原生界面');await start('ide','原生界面');
  await h.run('prompt.submit',{origin:{kind:'composer'},text:'原生输入框'},async(e:any)=>{
    await start('console',e.text);return{text:e.text};
  });
  const strict=h.calls.filter(c=>c.operation==='prompt'&&c.human_turn_id&&!c.sdk_user_prompt).map(c=>[c.human_origin,c.human_turn_id]);
  assert.deepEqual(strict,[['vscode','ide'],['composer','console']]);

  assert.deepEqual(h.calls.filter(c=>c.operation==='prompt'&&c.sdk_user_prompt).map(c=>[c.human_origin,c.human_turn_id]),[[undefined,'script']]);
});

test('Mod 空闲监测重报同一完成事实，收到重复确认前保留原生证据',async()=>{
  const h=await harness();await h.run('session.start',{});
  let stored:any;
  h.response('turn-completed',(input:any)=>{
    const payload={turn_id:input.turn_id,completed_at:input.completed_at,stats:input.stats,background:input.background,interventions:input.interventions};
    if(!stored){stored=payload;throw Error('后台已入库，回执连接中断');}
    assert.deepEqual(payload,stored,'重试复用同一事实与轮次时间');
    return{recorded:true,duplicate:true};
  });
  h.response('status',{paired:true,self:{id:'claude'},partner:{state:'ready'},integrationIssues:[{code:'mod_stale',peerId:'claude'}],integrationAction:{kind:'reload_plugins',attemptId:'completion-retry-reload',targetRevision:'current',outcomes:true}});
  h.response('reload-attempt',{recorded:true});
  await h.run('turn.start',{turnId:'retry'});
  await h.run('classic.Stop',stopEvent('native'));
  await h.run('turn.complete',{turnId:'retry'});
  const calls=()=>h.calls.filter(c=>c.operation==='turn-completed');
  assert.equal(calls().length,1);assert.deepEqual(h.commandRuns,[]);
  h.response('monitor',()=>{throw Error('监测连接也暂时中断');});
  await h.tick();assert.equal(calls().length,1);assert.deepEqual(h.commandRuns,[]);
  assert.match(h.logs.at(-1)!,/^nxbridge monitor loop: .*监测连接也暂时中断/);
  h.response('monitor',{notices:[]});
  await h.tick();assert.equal(calls().length,2);assert.deepEqual(h.commandRuns,[{command:'reload-plugins'}]);
  await h.tick();assert.equal(calls().length,2);assert.equal(h.prompts.length,0,'只重报事实，未唤醒模型');
});

test('新版插件已确认过期时，在原生安全结束后不等待明确失败的完成回执',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('status',{paired:true,self:{id:'claude'},integrationIssues:[{code:'mod_stale',peerId:'claude'}],
    integrationAction:{kind:'reload_plugins',outcomes:true,attemptId:'receipt-reload',targetRevision:'new'}});
  h.response('reload-attempt',{recorded:true});
  h.error('turn-completed',{code:'stale_context',message:'完成回执不可用'});
  await h.tick();
  await h.run('turn.start',{turnId:'receipt-reload'});
  assert.deepEqual(h.commandRuns,[]);
  await h.run('classic.Stop',stopEvent('receipt-reload'));
  await h.run('turn.complete',{turnId:'receipt-reload'});
  assert.equal(h.calls.filter(c=>c.operation==='state').at(-1)?.state,'ready');
  assert.equal(h.calls.filter(c=>c.operation==='turn-completed').length,1,'完成回执确实发出，但后台没有确认');
  assert.deepEqual(h.commandRuns,[{command:'reload-plugins'}]);
});

test('重载结果回报带上本窗口能否手动重载：明确不可用报 false，执行或要求 --force 报 true，其余结果不报',async()=>{
  for(const [text,expected] of [["/reload-plugins isn't available in this session.",false],['Reloaded: 1 plugin',true],['Skipped /reload-plugins: busy',undefined]] as const){
    const h=await harness();await h.run('session.start',{});
    h.response('status',{paired:true,self:{id:'claude'},integrationIssues:[{code:'mod_stale',peerId:'claude'}],
      integrationAction:{kind:'reload_plugins',outcomes:true,attemptId:'cap-'+String(expected),targetRevision:'new'}});
    h.response('reload-attempt',{recorded:true});h.response('reload-plugins',{text});
    await h.tick();
    await h.run('turn.start',{turnId:'cap'});await h.run('classic.Stop',stopEvent('cap'));await h.run('turn.complete',{turnId:'cap'});
    assert.deepEqual(h.commandRuns,[{command:'reload-plugins'}],text);
    const reports=h.calls.filter((c:any)=>c.operation==='reload-attempt');
    assert.ok(reports.length>0,text);
    assert.equal(reports.at(-1).manual_reload,expected,text);

    assert.equal(reports[0].manual_reload,reports.length>1?undefined:expected,text);
  }
});

test('新版重载领取后，最终核对遇到根轮、子轮或会话结束时不派发命令',async()=>{
  for(const boundary of ['root','child','end']){
    const h=await harness();await h.run('session.start',{});
    h.response('status',{paired:true,self:{id:'claude'},integrationIssues:[{code:'mod_stale',peerId:'claude'}],
      integrationAction:{kind:'reload_plugins',outcomes:true,attemptId:'boundary-'+boundary,targetRevision:'new'}});
    let release!:()=>void,nativeEvent:Promise<unknown>|undefined;
    const running=new Promise<void>(resolve=>{release=resolve;});
    h.response('reload-attempt',(input:any)=>{
      if(input.update.kind==='reserve'){
        const original=h.$.session.id;
        h.$.session.id=()=>{
          h.$.session.id=async()=>{h.$.session.id=original;await running;return original();};
          nativeEvent=boundary==='end'?h.run('session.end',{sessionId:'session',reason:'resume'}):
            h.run('turn.start',{turnId:'new-native-turn',...(boundary==='child'?{agentId:'child'}:{})});
          return original();
        };
      }
      return{recorded:true};
    });
    await h.tick();
    try{
      await h.run('turn.start',{turnId:'original'});
      await h.run('classic.Stop',stopEvent('original'));
      await h.run('turn.complete',{turnId:'original'});
      assert.ok(nativeEvent);
      assert.deepEqual(h.commandRuns,[],boundary);
      assert.deepEqual(h.calls.filter(c=>c.operation==='reload-attempt').map(c=>c.update.kind),['waiting','reserve','deferred']);
    }finally{release();await nativeEvent;}
  }
});

test('Claude Mod 重载允许独立任务，仍等后台子代理或未核验的任务结束',async()=>{
  for(const scenario of ['独立任务','后台子代理','子代理加工作流','未知任务','缺少数组','实际子代理'] as const){
    const h=await harness();await h.run('session.start',{});
    h.response('status',{paired:true,self:{id:'claude'},integrationIssues:[{code:'mod_stale',peerId:'claude'}],
      integrationAction:{kind:'reload_plugins',outcomes:true,attemptId:'native-workload',targetRevision:'new'}});
    h.response('reload-attempt',{recorded:true});
    const task=(type:string)=>({id:type,type,status:'running',description:'测试'});
    const background_tasks=scenario==='独立任务'?['shell','monitor','MCP task'].map(task):scenario==='后台子代理'?[task('subagent')]:
      scenario==='子代理加工作流'?[task('subagent'),task('workflow')]:scenario==='未知任务'?[task('dream')]:scenario==='缺少数组'?undefined:[];
    const session_crons=scenario==='独立任务'?[{id:'cron',schedule:'* * * * *',recurring:true,prompt:'测试'}]:[];
    if(scenario==='实际子代理')h.$.agent.list=async()=>[{id:'child',kind:'local_agent',taskStatus:'running'}];
    await h.tick();
    await h.run('turn.start',{turnId:'supported-background'});
    await h.run('classic.Stop',{...stopEvent('supported-background'),background_tasks,session_crons});
    await h.run('turn.complete',{turnId:'supported-background'});
    assert.equal(h.commandRuns.length,scenario==='独立任务'?1:0,scenario);
    const updated=h.calls.filter(c=>c.operation==='reload-attempt').at(-1)?.update;
    if(scenario==='独立任务'){
      assert.equal(updated.kind,'executed');
      assert.equal(h.calls.some(c=>c.operation==='turn-completed'),false,'有独立任务时只允许 Mod 重载，根轮事实不结算');
    }else{
      assert.equal(updated.kind,'blocked');
      assert.equal(h.calls.some(c=>c.operation==='reload-attempt'&&c.update.kind==='reserve'),false,'未核实空闲时不消耗原生 Stop');
      assert.equal(updated.blocker,scenario==='后台子代理'||scenario==='实际子代理'?'subagent':scenario==='子代理加工作流'?'workflow':'unknown');
      if(scenario==='实际子代理'){
        h.$.agent.list=async()=>[];
        await h.tick();
        assert.equal(h.commandRuns.length,1,'后台子代理结束后沿用同一原生 Stop');
      }
      if(scenario==='子代理加工作流'||scenario==='未知任务'){await h.tick();assert.deepEqual(h.commandRuns,[]);}
    }
  }
});

test('Claude 原生子代理结束或暂停后按原 Stop 继续重载，未识别状态仍等待',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('status',{paired:true,self:{id:'claude'},integrationIssues:[{code:'mod_stale',peerId:'claude'}],
    integrationAction:{kind:'reload_plugins',outcomes:true,attemptId:'live-agent',targetRevision:'new'}});
  h.response('reload-attempt',{recorded:true});
  let taskStatus='pending';
  h.$.agent.list=async()=>[{id:'future',kind:'future_agent',taskStatus:'completed'},{id:'child',kind:'local_agent',taskStatus}];
  await h.tick();
  await h.run('turn.start',{turnId:'agent-background'});
  await h.run('classic.Stop',{...stopEvent('agent-background'),background_tasks:[{id:'child',type:'subagent',status:'running',description:'后台子代理'}]});
  await h.run('turn.complete',{turnId:'agent-background'});
  taskStatus='running';await h.tick();await h.tick();
  assert.deepEqual(h.commandRuns,[]);
  assert.equal(h.calls.filter(c=>c.operation==='reload-attempt'&&c.update.kind==='blocked').length,1);
  taskStatus='cancelled';await h.tick();assert.deepEqual(h.commandRuns,[],'未知状态不能让出空闲许可');
  taskStatus='paused';await h.tick();
  assert.deepEqual(h.commandRuns,[{command:'reload-plugins'}]);
  assert.equal(h.calls.some(c=>c.operation==='turn-completed'),false,'子代理活动过的根轮不提升为已经结算');
});

test('Mod 真人提示在提交回执前已完成，仍使用根轮次实际开始时间',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2000000});
  const h=await harness();await h.run('session.start',{});
  await h.run('prompt.submit',{origin:{kind:'composer'},text:'新任务'},async(e:any)=>{
    t.mock.timers.tick(100);
    await h.run('turn.start',{turnId:'started',text:e.text});
    t.mock.timers.tick(800);
    await h.run('classic.Stop',stopEvent('prompt'));
    await h.run('turn.complete',{turnId:'started'});
    assert.equal(h.calls.some(c=>c.operation==='prompt'),false);
    t.mock.timers.tick(100);
    return{text:e.text};
  });
  const stop=h.calls.find(c=>c.operation==='turn-stop-check');
  const prompt=h.calls.find(c=>c.operation==='prompt');
  assert.equal(prompt.human_origin,'composer');
  assert.equal(prompt.human_turn_id,'started');
  assert.equal(prompt.human_input_at,2000100);
  assert.equal(prompt.human_input_at,stop.stats.startedAt);
  assert.equal(h.calls.at(-1).state,'ready');
});

test('Mod 只认领实际开启根轮次的通知，涵盖合并批次和原生接收顺序',async()=>{
  for(const scenario of ['正常','先启动','拒绝','混合','轮中','被动']){
    const h=await harness({deferPrompts:true,startNoticeBeforeReceipt:scenario==='先启动',...(scenario==='轮中'?{noticeTurnId:'active'}:{})});
    await h.run('session.start',{});
    h.response('monitor',{notices:[{id:'notice',source:'runtime_monitor',message:'提示正文',wake:scenario!=='被动',interventionIds:['one','two']}]});
    await h.tick();
    if(scenario==='拒绝')h.response('prompt',{drop:'原生拒绝'});
    if(scenario==='混合')await h.run('prompt.submit',{origin:{kind:'composer'},text:'混合输入'});
    if(scenario!=='被动')await h.consumePrompt();
    if(scenario!=='先启动')await h.run('turn.start',{turnId:'wake',text:h.prompts.at(-1)?.text});
    await h.run('classic.Stop',stopEvent('root'));
    await h.run('turn.complete',{turnId:'wake'});
    assert.deepEqual(h.calls.find(c=>c.operation==='turn-completed')?.interventions,['正常','先启动'].includes(scenario)?[{id:'one',inert:true},{id:'two',inert:true}]:[],scenario);
  }
});

test('Mod Stop 只报告经原生追加确认的搭档根轮次',async()=>{
  for(const scenario of ['确认','伪装','轮中','未追加']){
    const h=await harness();await h.run('session.start',{});
    const origin={kind:scenario==='伪装'?'composer':'peer'};
    const text='[nxbridge message_id=abc-def]\n搭档任务';
    await h.run('prompt.submit',{origin,text,...(scenario==='轮中'?{turnId:'previous'}:{})});
    if(scenario!=='未追加')await h.run('session.append',{origin,uuid:'row'},async()=>({uuid:'row',message:{role:'user',content:[{type:'text',text}]}}));
    await h.run('turn.start',{turnId:'native',text});
    await h.run('classic.Stop',stopEvent('prompt'));
    const stats=h.calls.find(c=>c.operation==='turn-stop-check').stats;
    assert.equal(stats.partnerDriven,scenario==='确认'?true:undefined,scenario);
    assert.deepEqual(stats.partnerMessageIds,scenario==='确认'?['abc-def']:undefined,scenario);
  }
});

test('Mod 原生轮次和工具提供进展快照，状态心跳不产生新进展，旧轮次不改写新轮',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2000000});
  const h=await harness();await h.run('session.start',{});
  await h.run('tool.call',{tool:'mcp__claude__receive_messages',tool_use_id:'poll'},async()=>({result:'收件结果'}));
  await h.snapshot();
  assert.equal(h.calls.at(-1).nativeHealth.deliveryTurn,undefined);
  await h.run('turn.start',{turnId:'current'});
  assert.equal(h.calls.at(-1).nativeHealth.turnId,'current');assert.equal(h.calls.at(-1).nativeHealth.source,'native-mod');
  t.mock.timers.tick(1000);
  await h.run('tool.call',{tool:'Bash',tool_use_id:'native-tool'},async()=>{
    await h.snapshot();
    assert.deepEqual(h.calls.at(-1).nativeHealth.tools,['native-tool']);return{result:'工具完成'};
  });
  await h.snapshot();const at=h.calls.at(-1).nativeHealth.lastProgressAt;
  t.mock.timers.tick(1000);await h.snapshot();assert.equal(h.calls.at(-1).nativeHealth.lastProgressAt,at);
  assert.deepEqual(h.calls.at(-1).nativeHealth.deliveryTurn,{kind:'working',at});
  await h.run('turn.start',{turnId:'next'});await h.run('turn.complete',{turnId:'current'});
  await h.snapshot();assert.equal(h.calls.at(-1).nativeHealth.turnId,'next');assert.equal(h.calls.at(-1).nativeHealth.state,'running');
});

test('Mod 模型增量是真实进展，重试和心跳不刷新进展，原生失败原样传递',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2000000});
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'stream'});
  const nativeError=new Error('原生请求失败');
  const step=h.run('turn.step',{model:'native'},async function*(){
    t.mock.timers.tick(1000);yield{kind:'text',index:0,text:'真实增量'};
    t.mock.timers.tick(1000);yield{type:'system',subtype:'api_retry'};
  });
  for await(const _ of step){}
  await h.snapshot();let snapshot=h.calls.at(-1).nativeHealth;
  assert.equal(snapshot.lastProgressAt,2001000);assert.equal(snapshot.lastEventAt,2002000);assert.equal(snapshot.state,'networkRetrying');
  assert.deepEqual(snapshot.deliveryTurn,{kind:'working',at:2001000});
  const failing=h.run('turn.step',{model:'native'},async function*(){throw nativeError;});
  await assert.rejects(async()=>{for await(const _ of failing){}},error=>error===nativeError);
  await h.run('turn.complete',{turnId:'stream'});await h.snapshot();snapshot=h.calls.at(-1).nativeHealth;
  assert.equal(snapshot.state,'failed');assert.match(snapshot.error,/原生请求失败/);
  assert.equal(snapshot.deliveryTurn,undefined);
});

test('Mod 原生审核决定恢复仍在执行的工具，迟到决定不能修改下一轮',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2000000});
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'permission'});
  const snapshot=async()=>{await h.tick();return h.calls.findLast(c=>c.operation==='status').nativeHealth;};
  await h.run('tool.call',{tool:'Bash',tool_use_id:'approval-tool'},async()=>{
    const states=()=>h.calls.filter(c=>c.operation==='state').map(c=>c.state);
    await h.run('classic.PermissionRequest',{session_id:'session',tool_name:'Bash'});
    assert.equal((await snapshot()).state,'needsHuman');

    assert.equal(states().at(-1),'needsHuman');
    t.mock.timers.tick(1000);
    await h.run('telemetry.log',{to:'collector',event:'tool_decision',attributes:{tool_use_id:'other',decision:'accept'}});
    assert.equal((await snapshot()).state,'needsHuman');assert.equal(states().at(-1),'needsHuman');
    await h.run('telemetry.log',{to:'collector',event:'tool_decision',attributes:{tool_use_id:'approval-tool',decision:'accept',source:'user_temporary'}});
    const running=await snapshot();assert.equal(running.state,'running');assert.deepEqual(running.tools,['approval-tool']);

    const answered=states().length;assert.equal(states().at(-1),'busy');
    await h.run('telemetry.log',{to:'collector',event:'tool_decision',attributes:{tool_use_id:'approval-tool',decision:'accept',source:'user_temporary'}});assert.equal(states().length,answered);
    assert.equal(running.lastProgressAt,2001000,'批准后执行的工具必须恢复实际进展');
    await h.run('turn.start',{turnId:'next-permission'});t.mock.timers.tick(1000);
    await h.run('telemetry.log',{to:'collector',event:'tool_decision',attributes:{tool_use_id:'approval-tool',decision:'reject'}});
    assert.equal((await snapshot()).lastProgressAt,2001000);

    await h.run('classic.PermissionRequest',{session_id:'session',tool_name:'Bash'});const waiting=states().length;assert.equal(states().at(-1),'needsHuman');
    await h.run('telemetry.log',{to:'collector',event:'tool_decision',attributes:{tool_use_id:'approval-tool',decision:'accept',source:'user_temporary'}});assert.equal(states().length,waiting);
    return{result:'执行完成'};
  });
  assert.equal((await snapshot()).turnId,'next-permission');
});

test('Mod 只把当前等待的 Agent 及嵌套代理的真实输出计入根进展',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2000000});
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'delegate-root'});
  const snapshot=async()=>{await h.snapshot();return h.calls.at(-1).nativeHealth;};
  const childStep=async(agentId:string)=>{for await(const _ of h.run('turn.step',{agentId,turnId:'child-turn',model:'native'},async function*(){yield{kind:'thinking',index:0,text:'真实子代理输出'};})){};};
  await h.run('tool.call',{tool:'Agent',tool_use_id:'root-delegation',prompt:'执行任务'},async()=>{
    await h.run('agent.spawn',{tool_use_id:'root-delegation',prompt:'执行任务'},async()=>({agentId:'working-child'}));
    t.mock.timers.tick(1000);await childStep('unrelated-child');assert.equal((await snapshot()).lastProgressAt,2000000);
    await childStep('working-child');assert.equal((await snapshot()).lastProgressAt,2001000);
    assert.deepEqual((await snapshot()).tools,['root-delegation']);
    await h.run('tool.call',{agentId:'working-child',tool:'Agent',tool_use_id:'nested-delegation',prompt:'嵌套任务'},async()=>{
      await h.run('agent.spawn',{parentAgentId:'working-child',tool_use_id:'nested-delegation',prompt:'嵌套任务'},async()=>({agentId:'nested-child'}));
      t.mock.timers.tick(1000);await childStep('nested-child');assert.equal((await snapshot()).lastProgressAt,2002000);return{result:'嵌套完成'};
    });
    return{result:'根委派完成'};
  });
  t.mock.timers.tick(1000);await childStep('working-child');assert.equal((await snapshot()).lastProgressAt,2002000,'已不等待的后台代理不计入根进展');
  await h.run('turn.start',{turnId:'new-root'});t.mock.timers.tick(1000);await childStep('nested-child');assert.equal((await snapshot()).lastProgressAt,2003000,'新轮次隔离旧代理');
  h.session('other-session');await h.run('turn.start',{turnId:'other-root'});t.mock.timers.tick(1000);await childStep('working-child');assert.equal((await snapshot()).lastProgressAt,2004000,'新对话隔离旧代理');
});

test('只有原生用户来源记录新输入，通知及子代理输入不重新开启空闲工作阶段',async()=>{
  const h=await harness();await h.run('session.start',{});h.calls.length=0;
  for(const origin of ['peer','peer-send-message','plugin'])await h.run('prompt.submit',{origin:{kind:origin},text:'[nxbridge system_notice source=idle_unanswered notice_id=notice]\n系统事实'},async(e:any)=>e);
  await h.run('prompt.submit',{origin:{kind:'composer'},agentId:'child',text:'子代理输入'},async(e:any)=>e);
  assert.equal(h.calls.filter(c=>c.operation==='prompt').length,0);

  await h.run('prompt.submit',{origin:{kind:'sdk'},text:'脚本输入'},async(e:any)=>e);await h.run('turn.start',{turnId:'script',text:'脚本输入'});
  assert.equal(h.calls.filter(c=>c.operation==='prompt').length,0);
  for(const origin of ['composer','bridge']){
    await h.run('prompt.submit',{origin:{kind:origin},text:'真正的用户输入'},async(e:any)=>e);
    await h.run('turn.start',{turnId:origin,text:'真正的用户输入'});
  }

  h.response('surfaces',['desktop']);
  await h.run('prompt.submit',{origin:{kind:'sdk'},text:'桌面端用户输入'},async(e:any)=>e);
  await h.run('turn.start',{turnId:'desktop',text:'桌面端用户输入'});
  assert.equal(h.calls.filter(c=>c.operation==='prompt').length,3);
});

test('Mod 忙时提交等实际新轮次开始才恢复，旧中断不能把完整新轮次留在暂停',async t=>{
  const {store,broker,c}=fixture(t),h=await harness();h.session(c.sessionId!);await h.run('session.start',{});
  const actor={host:'claude',sessionId:c.sessionId!,callId:'native-lifecycle'};
  h.response('state',(input:any)=>broker.dispatch('peer.state',{actor,state:input.state}));
  h.response('prompt',()=>broker.dispatch('peer.prompt',{actor}));
  await h.run('turn.start',{turnId:'old',text:'旧任务'});
  await h.run('prompt.submit',{origin:{kind:'composer'},turnId:'old',text:'新任务'});
  assert.equal(h.calls.filter(call=>call.operation==='prompt').length,0,'排队提交不能提前恢复');
  await h.run('turn.complete',{turnId:'old',isAborted:true});assert.equal(store.peer(c.id).state,'paused');
  await h.run('classic.Stop',{session_id:c.sessionId,background_tasks:[],session_crons:[]});
  await h.run('turn.start',{turnId:'new',text:'新任务'});assert.equal(store.peer(c.id).state,'busy');
  await h.run('turn.complete',{turnId:'new',isAborted:false});assert.equal(store.peer(c.id).state,'ready');

  await h.run('turn.complete',{turnId:'old',isAborted:true});assert.equal(store.peer(c.id).state,'ready');
  assert.equal(h.calls.filter(call=>call.operation==='prompt').length,1);
});

test('Mod 拒收或失败的用户提交不留下恢复资格，搭档及子代理不能借后续轮次恢复',async()=>{
  for(const rejected of ['drop','throw']){
    const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'old'});
    const submission=()=>h.run('prompt.submit',{origin:{kind:'composer'},turnId:'old',text:'未进入的任务'},async()=>{if(rejected==='throw')throw Error('原生拒绝');return{drop:'已消费，未开始任务'};});
    if(rejected==='throw')await assert.rejects(submission(),/原生拒绝/);else await submission();
    await h.run('turn.complete',{turnId:'old',isAborted:true});
    for(const input of [{origin:{kind:'peer'},text:'未进入的任务'},{origin:{kind:'composer'},agentId:'child',text:'未进入的任务'}])await h.run('prompt.submit',input);
    await h.run('turn.start',{turnId:'partner',text:'未进入的任务'});
    assert.equal(h.calls.filter(call=>call.operation==='prompt').length,0);
  }
});

test('Mod 使用原生接收后的改写文本匹配排队输入，多个输入及上下文边界彼此独立',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'old'});
  await h.run('prompt.submit',{origin:{kind:'composer'},turnId:'old',text:'原文'},async()=>({text:'原生改写'}));
  await h.run('prompt.submit',{origin:{kind:'bridge'},turnId:'old',text:'第二条'});
  await h.run('turn.complete',{turnId:'old',isAborted:true});
  await h.run('turn.start',{agentId:'child',turnId:'child-turn',text:'原生改写'});
  await h.run('turn.start',{turnId:'partner',text:'搭档消息'});assert.equal(h.calls.filter(call=>call.operation==='prompt').length,0);
  await h.run('turn.start',{turnId:'first',text:'原生改写'});await h.run('turn.complete',{turnId:'first',isAborted:true});
  await h.run('turn.start',{turnId:'second',text:'第二条'});assert.equal(h.calls.filter(call=>call.operation==='prompt').length,2);
  await h.run('prompt.submit',{origin:{kind:'composer'},turnId:'second',text:'清除前的任务'});
  await h.run('session.end',{reason:'clear'});h.session('new-session');await h.run('turn.start',{turnId:'other',text:'清除前的任务'});
  assert.equal(h.calls.filter(call=>call.operation==='prompt').length,2);
});

test('Mod 原生新轮次先于提交回调返回时，按最新完成或中断状态结算恢复',async()=>{
  for(const isAborted of [false,true]){
    const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'old'});
    await h.run('prompt.submit',{origin:{kind:'composer'},turnId:'old',text:'原文'},async()=>{
      await h.run('turn.complete',{turnId:'old',isAborted:true});
      await h.run('turn.start',{turnId:'new',text:'原生改写'});
      await h.run('turn.complete',{turnId:'new',isAborted});
      return{text:'原生改写'};
    });
    assert.equal(h.calls.filter(call=>call.operation==='prompt').length,1);
    assert.equal(h.calls.findLast(call=>call.operation==='state').state,isAborted?'paused':'ready');
  }
});

test('Mod 原生合并排队输入后结算同批资格，命令封套匹配已接收的用户命令',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'old'});
  for(const text of ['第一条','第二条'])await h.run('prompt.submit',{origin:{kind:'composer'},turnId:'old',text});
  await h.run('turn.complete',{turnId:'old',isAborted:true});
  await h.run('turn.start',{turnId:'batch',text:'第二条'});await h.run('turn.complete',{turnId:'batch',isAborted:true});
  await h.run('prompt.submit',{origin:{kind:'peer'},text:'第一条'});await h.run('turn.start',{turnId:'partner',text:'第一条'});
  assert.equal(h.calls.filter(call=>call.operation==='prompt').length,1,'已被合并消费的输入不能给搭档轮次留下恢复资格');
  await h.run('prompt.submit',{origin:{kind:'composer'},command:{name:'plugin:command'},text:'/plugin:command'});
  await h.run('turn.complete',{turnId:'partner',isAborted:true});
  await h.run('turn.start',{turnId:'command',text:'<command-message>plugin:command</command-message>\n<command-name>/plugin:command</command-name>'});
  assert.equal(h.calls.filter(call=>call.operation==='prompt').length,2);
});

test('Mod 已开始的旧状态回执先于用户恢复发送，失败也不阻断恢复',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'old'});
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),blocked=new Promise<void>(resolve=>{release=resolve;});
  h.response('state',async(input:any)=>{if(input.state==='paused'){entered();await blocked;throw Error('旧回执断线');}return{};});
  const old=h.run('turn.complete',{turnId:'old',isAborted:true});await started;
  const user=h.run('prompt.submit',{origin:{kind:'composer'},text:'新输入'},async(e:any)=>{void h.run('turn.start',{turnId:'new',text:e.text});return{text:e.text};});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(h.calls.some(call=>call.operation==='prompt'),false,'旧回执仍未结束，恢复不能越过它');
  release();await Promise.all([old,user]);assert.equal(h.calls.filter(call=>call.operation==='prompt').length,1);
});

test('Mod 空闲提交先返回时不借上一轮的中断状态重新暂停',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'previous'});
  await h.run('turn.complete',{turnId:'previous',isAborted:true});
  h.calls.length=0;
  await h.run('prompt.submit',{origin:{kind:'composer'},text:'下一轮'});
  assert.equal(h.calls.some(call=>call.operation==='prompt'),false);
  assert.equal(h.calls.some(call=>call.operation==='state'&&call.state==='paused'),false);
  await h.run('turn.start',{turnId:'next',text:'下一轮'});await h.run('turn.complete',{turnId:'next'});
  assert.equal(h.calls.at(-1).state,'ready');
});

test('Mod 压缩保留调用方说明、原生句柄与计费信息，只对已安装的当前根追加一次事实',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('recovery',{text:'nxbridge recovery facts rev 2 approved facts',sessionId:'session'});
  const original={messages:[{role:'assistant',text:'原生摘要',toolUses:[],handle:'native'},{role:'user',text:'nxbridge recovery facts rev 1 old',toolUses:[]},{role:'user',text:'〔nxbridge 压缩后自动附上的恢复信息，供 AI 接续工作，你无需处理〕\nnxbridge recovery facts rev 1 newer',toolUses:[]}],tokensBefore:200,tokensAfter:20,usage:{input_tokens:10,output_tokens:2}};
  let input:any;
  const result=await h.run('session.compact',{trigger:'auto',instructions:'调用方说明',messages:[]},async(e:any)=>{input=e;return original;});
  assert.match(input.instructions,/^调用方说明\n\nnxbridge: keep member tasks\/decisions/);
  assert.equal(result.messages.length,2);assert.equal(result.messages[0],original.messages[0]);assert.equal(result.messages[1].role,'user');assert.match(result.messages[1].text,/^〔nxbridge 压缩后自动附上的恢复信息，供 AI 接续工作，用户无需处理〕\nnxbridge recovery facts rev 2 /);
  assert.equal(result.usage,original.usage);assert.equal(result.tokensAfter,20);assert.equal(h.prompts.length+h.appends.length,0);
  const before=h.calls.filter(c=>c.operation==='recovery').length;
  for(const event of [{trigger:'precompute'},{trigger:'auto',agentId:'child'}])assert.equal(await h.run('session.compact',{...event,messages:[]},async()=>original),original);
  const skipped={skip:'原生拒绝'};assert.equal(await h.run('session.compact',{trigger:'manual',messages:[]},async()=>skipped),skipped);
  assert.equal(h.calls.filter(c=>c.operation==='recovery').length,before);
  assert.equal(await h.run('session.compact',{trigger:'auto',messages:[]},async()=>{h.session('new');return original;}),original);
  assert.equal(h.calls.filter(c=>c.operation==='recovery').length,before);
});

test('Mod 通知队列只含信号，条件在最终消费前恢复时不进入历史也不唤醒模型',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'resolved',wake:true,source:'pair_anomaly'}]});h.response('monitor-prepare',{notices:[]});
  await h.tick();assert.equal(h.prompts.length,0);assert.equal(h.appends.length,0);
  assert.equal(h.calls.filter(c=>c.operation==='monitor-prepare').length,1);assert.equal(h.calls.filter(c=>c.operation==='monitor-ack').length,0);
});

test('同一空闲提醒在消费前因临时门槛撤销，恢复后沿用原编号且提交后不重排',async()=>{
  const h=await harness({deferPrompts:true});await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'temporarily-cancelled',wake:true,source:'idle_unanswered'}]});h.response('monitor-prepare',{notices:[]});
  await h.tick();assert.equal((await h.consumePrompt()).drop,'nxbridge：这条提醒送达前问题已消失，已自动丢弃，无需处理');assert.equal(h.prompts.length,0);
  h.response('monitor',{notices:[]});await h.tick();assert.equal(h.calls.filter(c=>c.operation==='monitor-enqueue').length,1);
  h.response('monitor',{notices:[{id:'temporarily-cancelled',wake:true,source:'idle_unanswered'}]});h.response('monitor-prepare',{notices:[{id:'temporarily-cancelled',wake:true,source:'idle_unanswered',message:'仍有未关联回复的任务'}]});
  await h.tick();await h.consumePrompt();await h.tick();
  assert.equal(h.calls.filter(c=>c.operation==='monitor-enqueue').length,2);assert.equal(h.prompts.length,1);assert.match(h.prompts[0].context.join('\n'),/仍有未关联回复的任务/);
});

test('只限空闲送达的提醒：空闲边界才声明 ready_boundary；回合中到达或忙时入队被推迟都不报失败，之后沿用原编号重送',async()=>{
  const notice={id:'background-completed:fixture',wake:true,readyOnly:true,source:'background_completed'};

  const idle=await harness({deferPrompts:true});await idle.run('session.start',{});
  idle.response('monitor',{notices:[notice]});idle.response('monitor-prepare',{notices:[{...notice,message:'Codex 结束一轮的转发'}]});
  await idle.tick();await idle.consumePrompt();
  assert.equal(idle.calls.find(c=>c.operation==='monitor-prepare')?.ready_boundary,true);
  assert.equal(idle.prompts.length,1);assert.match(idle.prompts[0].context.join('\n'),/Codex 结束一轮的转发/);

  const busy=await harness({deferPrompts:true,noticeTurnId:'turn-1'});await busy.run('session.start',{});
  busy.response('monitor',{notices:[notice]});busy.response('monitor-prepare',{notices:[],deferred:true});
  await busy.tick();assert.equal((await busy.consumePrompt()).drop,'nxbridge：这条提醒暂时不送，条件满足时再送，无需处理');
  assert.equal(busy.calls.find(c=>c.operation==='monitor-prepare')?.ready_boundary,undefined);
  assert.equal(busy.calls.filter(c=>c.operation==='monitor-ack').length,0);assert.equal(busy.prompts.length,0);
  await busy.tick();assert.equal(busy.calls.filter(c=>c.operation==='monitor-enqueue').length,2);
  assert.ok(!busy.statuses.some((s:any)=>/运行时通知/.test(String(s))),'推迟不是失败，不进状态栏');

  const refused=await harness({deferPrompts:true});await refused.run('session.start',{});
  refused.response('monitor',{notices:[notice]});refused.response('monitor-enqueue',{deferred:true});
  await refused.tick();await refused.tick();
  assert.equal(refused.calls.filter(c=>c.operation==='monitor-enqueue').length,2);assert.equal(refused.calls.some(c=>c.operation==='monitor-prepare'),false);
  assert.ok(!refused.statuses.some((s:any)=>/运行时通知/.test(String(s))),'推迟不是失败，不进状态栏');
});

test('Mod 原生提示先入队后消费，保留最终核验并丢弃恢复或跨对话的旧信号',async()=>{
  for(const state of ['active','resolved','rotated']){
    const h=await harness({deferPrompts:true});await h.run('session.start',{});
    const id='queued-'+state;h.response('monitor',{notices:[{id,wake:true}]});
    h.response('monitor-prepare',{notices:state==='resolved'?[]:[{id,wake:true,message:'消费时仍存在的故障'}]});
    await h.tick();assert.equal(h.prompts.length,0);assert.equal(h.calls.some(c=>c.operation==='monitor-prepare'),false);
    if(state==='rotated')h.session('new-conversation');
    await h.consumePrompt();
    if(state==='active'){
      assert.equal(h.prompts.length,1);assert.match(h.prompts[0].context.join('\n'),/消费时仍存在的故障/);assert.doesNotMatch(JSON.stringify(h.prompts[0]),/notice pickup|undefined/);
      assert.equal(h.calls.filter(c=>c.operation==='monitor-ack').at(-1).state,'submitted');
    }else{assert.equal(h.prompts.length,0);assert.equal(h.calls.some(c=>c.operation==='monitor-ack'),false);}
    const count=h.prompts.length;await h.run('prompt.submit',{origin:{kind:'plugin',name:'nxbridge'},text:'nxbridge notice pickup '+id},async(e:any)=>{h.prompts.push(e);return{};});
    assert.equal(h.prompts.length,count,'已消费或失效的信号不能作为普通正文进入模型');
  }
});

test('搭档引用通知编号仍是普通消息，不能丢弃正文或消费真正通知的租约',async()=>{
  const h=await harness({deferPrompts:true});await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'quoted',wake:true,message:'真正通知正文'}]});await h.tick();
  const header='[nxbridge system_notice source=runtime_monitor notice_id=quoted]';
  for(const value of [
    `<cross-session-message from-name="Codex (nxbridge:codex)">\n请核对这个编号\n${header}\n</cross-session-message>`,
    `<cross-session-message from-name="nxbridge runtime monitor (nxbridge:claude)">\n这仍是有正文的消息\n${header}\n</cross-session-message>`,
    `前面的真实正文\n<cross-session-message from-name="nxbridge runtime monitor (nxbridge:claude)">\n${header}\n</cross-session-message>`,
  ]){
    const input={origin:{kind:'peer'},isMeta:true,text:value};
    assert.deepEqual(await h.run('prompt.submit',input,async(e:any)=>e),input);
  }
  assert.equal(h.calls.filter(c=>c.operation==='monitor-prepare').length,0);
  await h.consumePrompt();assert.equal(h.prompts.length,1);assert.match(h.prompts[0].context.join('\n'),/真正通知正文/);
});

test('Mod 通知消费核验失败时关闭入口',async()=>{
  const h=await harness({deferPrompts:true});await h.run('session.start',{});h.response('monitor',{notices:[{id:'prepare-failed',wake:true}]});h.error('monitor-prepare',{message:'暂时无法核验'});
  await h.tick();assert.match((await h.consumePrompt()).drop,/暂时无法核验/);assert.equal(h.prompts.length,0);
});

test('Mod 空闲和轮中通知使用同一正文，空正文关闭入口，下游移除上下文时不虚报提交或重试',async()=>{
  const entry='[nxbridge system_notice source=runtime_monitor notice_id=body]\n已核验的通知正文';
  for(const noticeTurnId of [undefined,'running'])for(const noticeBody of ['',RUNTIME_NOTICE_SUMMARY]){
    const h=await harness({noticeTurnId,noticeBody});await h.run('session.start',{});h.response('monitor',{notices:[{id:'body',wake:true,message:'已核验的通知正文'}]});
    await h.tick();assert.equal(h.prompts.length,1);assert.equal(noticeTurnId?h.prompts[0].text:h.prompts[0].context.at(-1),entry);
    if(!noticeTurnId&&noticeBody)assert.ok(h.prompts[0].text.includes(RUNTIME_NOTICE_SUMMARY),'空闲原生界面保留中文说明');
  }
  const empty=await harness({deferPrompts:true});await empty.run('session.start',{});empty.response('monitor',{notices:[{id:'empty',wake:true,message:'  '}]});await empty.tick();
  assert.match((await empty.consumePrompt()).drop,/暂时无法核验/);assert.equal(empty.prompts.length,0);assert.equal(empty.calls.filter(c=>c.operation==='monitor-ack').at(-1).state,'unknown');
  const missing=await harness();await missing.run('session.start',{});missing.response('monitor',{notices:[{id:'missing',wake:true,message:'实际正文'}]});missing.response('prompt',{text:'下游未返回附加上下文'});
  await missing.tick();await missing.tick();assert.equal(missing.calls.filter(c=>c.operation==='monitor-ack').at(-1).state,'unknown');assert.match(missing.statuses.at(-1)!,/通知未确认.*上下文回执/);assert.equal(missing.calls.filter(c=>c.operation==='monitor-enqueue').length,1);
});

test('Mod 从原生主会话读取实际模式，缺字段的经典事件不抹除可核实的权限，组房前重新读取',async()=>{
  const h=await harness(),session_id='room-permissions';h.session(session_id);
  let mode='bypassPermissions';
  Object.assign(h.$,{state:{get:async(ref:unknown)=>{
    assert.deepEqual(ref,{plugin:'engine',key:'mode'});
    if(!mode)throw Error('宿主未提供权限状态');
    return {value:mode};
  }}});
  h.response('tool-check',{decision:'allow'});
  await h.run('session.start',{});
  assert.equal(h.calls.findLast(c=>c.operation==='register')?.nativePermission.mode,mode);
  const before=h.calls.length;
  for(const event of ['SessionStart','UserPromptSubmit','PreToolUse','Stop'])
    await h.run('classic.'+event,{session_id});
  assert.equal(h.calls.slice(before).filter(c=>c.operation==='register').length,0);
  await h.snapshot();assert.equal(h.calls.at(-1).nativePermission.mode,'bypassPermissions');
  mode='plan';
  await h.run('state.set',{plugin:'engine',key:'mode',value:mode});
  assert.equal(h.calls.findLast(c=>c.operation==='register')?.nativePermission.mode,'plan');

  mode='bypassPermissions';await h.snapshot('send');
  assert.equal(h.calls.at(-1).nativePermission.mode,mode);
  mode='';await h.snapshot('send');
  assert.equal(h.calls.at(-1).nativePermission.mode,'unknown','引擎读取失败时不得沿用上一次的全部放行');
  mode='bypassPermissions';await h.snapshot('send');
  mode='';await h.run('session.start',{});await h.snapshot('send');
  assert.equal(h.calls.at(-1).nativePermission.mode,'unknown','插件重载也必须重新核实');
  mode='default';h.response('tool-check',{decision:'ask'});
  h.response('formation-commit',{status:'committed'});await h.snapshot('formation-commit');
  assert.equal(h.calls.at(-1).nativePermission.mode,mode);
  assert.equal(h.calls.at(-1).nativeDecision.bash,'ask');
  mode='';await h.run('classic.PreToolUse',{session_id});await h.snapshot();
  assert.equal(h.calls.at(-1).nativePermission.mode,'unknown');
});

test('Mod 读取引擎期间收到的原生权限收紧不能被迟到的放行结果覆盖',async()=>{
  const h=await harness(),session_id='mode-change';h.session(session_id);
  await h.run('session.start',{});
  let read!:()=>void,finish!:()=>void;
  const reading=new Promise<void>(r=>read=r),pending=new Promise<void>(r=>finish=r);
  Object.assign(h.$,{state:{get:async()=>{read();await pending;return {value:'bypassPermissions'};}}});
  const waiting=h.run('classic.PreToolUse',{session_id});await reading;
  await h.run('classic.UserPromptSubmit',{session_id,permission_mode:'default'});
  finish();await waiting;await h.snapshot();
  assert.equal(h.calls.at(-1).nativePermission.mode,'default');

  const reads:((value:{value:string})=>void)[]=[];
  Object.assign(h.$,{state:{get:()=>new Promise(resolve=>reads.push(resolve))}});
  const change=()=>h.run('state.set',{plugin:'engine',key:'mode'});
  const first=change(),second=change();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads.length,2);
  reads[0]!({value:'bypassPermissions'});await first;
  reads[1]!({value:'plan'});await second;await h.snapshot();
  assert.equal(h.calls.at(-1).nativePermission.mode,'plan');
  await h.run('classic.UserPromptSubmit',{session_id,permission_mode:'bypassPermissions'});
  const sends=[h.snapshot('send'),h.snapshot('send')];
  await new Promise(resolve=>setImmediate(resolve));
  reads[2]!({value:'default'});await new Promise(resolve=>setImmediate(resolve));
  reads[3]!({value:'default'});await Promise.all(sends);
  assert.deepEqual(h.calls.filter(c=>c.operation==='send').map(c=>c.nativePermission.mode),['default','default']);
});

test('Mod 原生经典事件只观察本根实际权限，无法核实和轮转时不沿用旧模式；只在模式变化时登记一次，不额外启动进程',async()=>{
  const h=await harness();await h.run('session.start',{});const before=h.calls.length;
  const native={session_id:'session',permission_mode:'default'};

  assert.deepEqual(await h.run('classic.UserPromptSubmit',native,async(e:any)=>e),native);assert.ok(h.calls.length-before<=1);assert.ok(h.calls.slice(before).every(c=>c.operation==='register'));
  const settled=h.calls.length;await h.run('classic.UserPromptSubmit',native,async(e:any)=>e);assert.equal(h.calls.length,settled);
  await h.snapshot();assert.equal(h.calls.at(-1).nativePermission.mode,'default');assert.ok(h.calls.at(-1).nativePermission.observedAt>0);
  await h.run('classic.PreToolUse',{session_id:'old',permission_mode:'bypassPermissions'});
  await h.run('classic.PreToolUse',{...native,agent_id:'child',permission_mode:'bypassPermissions'});
  await h.snapshot();assert.equal(h.calls.at(-1).nativePermission.mode,'default');
  await h.run('classic.Stop',{session_id:'session',permission_mode:'bypassPermissions'});
  await h.snapshot();assert.equal(h.calls.at(-1).nativePermission.mode,'bypassPermissions');
  await h.run('classic.PreToolUse',{session_id:'session'});await h.snapshot();assert.equal(h.calls.at(-1).nativePermission.mode,'unknown');
  h.session('new');await h.snapshot();assert.equal(h.calls.at(-1).nativePermission,undefined);
});

test('Mod 原生历史路径与界面观察只绑定当前根会话，未知不能当无人值守',async()=>{
  const h=await harness();h.session('session-facts');await h.run('session.start',{isInteractive:true});
  await h.run('classic.SessionStart',{session_id:'session-facts',transcript_path:'/native/session-facts.jsonl'});
  await h.snapshot();
  assert.deepEqual(h.calls.at(-1).nativeSession,{interactive:true,userSurface:'composer',transcriptPath:'/native/session-facts.jsonl'});
  await h.run('classic.PreToolUse',{session_id:'session-facts',agent_id:'child',transcript_path:'/native/child.jsonl'});
  await h.snapshot();assert.equal(h.calls.at(-1).nativeSession.transcriptPath,'/native/session-facts.jsonl');
  h.session('fresh-facts');await h.snapshot();assert.deepEqual(h.calls.at(-1).nativeSession,{interactive:true,userSurface:'composer'});
  await h.run('session.start',{isInteractive:false});assert.deepEqual(h.calls.at(-1).nativeSession,{interactive:false});
  await h.run('session.start',{});assert.deepEqual(h.calls.at(-1).nativeSession,{interactive:false});
});

test('Mod 运行时监测标识不能作为收件人，不转交原生发信或创建配对',async()=>{
  const h=await harness();let native=0;
  for(const to of ['nxbridge runtime monitor','nxbridge runtime monitor (nxbridge:claude)','nxbridge:claude']){
    const result=await h.run('tool.call',{tool:'SendMessage',to,message:'不要回信'},async()=>{native++;return{};});
    assert.equal(result.result.success,false);assert.match(result.result.message,/not a recipient/);
  }
  assert.equal(native,0);assert.equal(h.calls.some(c=>['send','selection-get','selection-commit'].includes(c.operation)),false);
});

test('Mod 拦下 nxbridge: 开头的笔误地址并给出正确地址，大小写和空格差异按搭档地址处理，其他地址交回原生',async()=>{
  const h=await harness();let native=0;const passthrough=async()=>{native++;return{};};
  for(const to of ['nxbridge:colex','NXBRIDGE:codexx','nxbridge :codex2']){
    const result=await h.run('tool.call',{tool:'SendMessage',to,message:'正文'},passthrough);
    assert.equal(result.result.success,false);assert.match(result.result.message,/partner address is nxbridge:codex/);assert.match(result.result.display,/nxbridge:codex/);
  }
  assert.equal(native,0);assert.equal(h.calls.some(c=>c.operation==='send'),false);
  await h.run('tool.call',{tool:'SendMessage',to:' NXBridge:Codex ',message:'正文',tool_use_id:'case-send'},passthrough);
  assert.equal(native,0);assert.equal(h.calls.filter(c=>c.operation==='send').length,1);
  await h.run('tool.call',{tool:'SendMessage',to:'researcher',message:'正文'},passthrough);assert.equal(native,1);
});

test('Mod 状态查询等待交接时，独立通知继续且状态查询不重复启动',async()=>{
  const h=await harness();await h.run('session.start',{});
  let entered!:()=>void,finish!:()=>void;
  const ready=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>finish=resolve);
  h.response('status',async()=>{entered();await gate;return{paired:true,partner:{state:'ready'}};});
  const pending=h.tick();await ready;
  try{
    h.response('monitor',{notices:[{id:'independent',wake:true,source:'runtime_monitor',message:'broker endpoint unavailable'}]});
    await h.tick();await h.tick();
    assert.equal(h.prompts.length,1);assert.match(h.prompts[0].context.join('\n'),/broker endpoint unavailable/);
    assert.equal(h.calls.filter(c=>c.operation==='status').length,1);
    assert.equal(h.calls.filter(c=>c.operation==='monitor-ack').at(-1).state,'submitted');
  }finally{finish();await pending;}
});

test('Mod 同步建议只进入当前根工具结果，保留原结果和上下文且不唤醒',async t=>{
  let now=1000000;t.mock.method(Date,'now',()=>now);
  const h=await harness();await h.run('session.start',{});h.response('tip-sync',{tip:'同步提示'});
  const result=await h.run('tool.call',{tool:'Bash'},async()=>{now+=31*60000;return{result:'原结果',context:['原上下文']};});
  assert.deepEqual(result,{result:'原结果',context:['原上下文','同步提示']});
  const count=h.calls.filter(c=>c.operation==='tip-sync').length;
  await h.run('tool.call',{tool:'Bash'},async()=>({result:'继续'}));assert.equal(h.calls.filter(c=>c.operation==='tip-sync').length,count);
  now+=60000;await h.run('tool.call',{tool:'Bash',agentId:'child'},async()=>({result:'子代理'}));
  await h.run('tool.call',{tool:'Bash'},async()=>({deny:'拒绝'}));assert.equal(h.calls.filter(c=>c.operation==='tip-sync').length,count);
  await h.run('tool.call',{tool:'Bash'},async()=>{h.session('fresh');await h.run('tool.call',{tool:'Bash'},async()=>({result:'新对话'}));return{result:'迟到旧结果'};});
  assert.equal(h.calls.filter(c=>c.operation==='tip-sync').length,count);assert.equal(h.prompts.length,0);assert.equal(h.appends.length,0);
});

test('Mod 旧轮完成保留原上下文，新轮状态和发送轮次不被旧回调覆盖',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'old'});
  h.session('new-context');await h.run('turn.start',{turnId:'new'});h.calls.length=0;
  await h.run('turn.complete',{turnId:'old',isAborted:true});
  assert.equal(h.calls.find(c=>c.operation==='state').sessionId,'session');assert.equal(h.calls.find(c=>c.operation==='cancel_turn').sessionId,'session');
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'新任务',tool_use_id:'new-send'});
  assert.equal(h.calls.at(-1).sessionId,'new-context');assert.equal(h.calls.at(-1).turnId,'new');
  const count=h.calls.length;await h.run('turn.complete',{turnId:'unknown-old',isAborted:true});assert.equal(h.calls.length,count);
});

test('Mod 未收到子代理开始事件时，完成仍沿用其原始启动上下文',async()=>{
  const h=await harness();await h.run('session.start',{});
  await h.run('agent.spawn',{prompt:'子任务',tool_use_id:'spawn'},async()=>({agentId:'child'}));
  h.session('new-context');await h.run('turn.start',{turnId:'new'});h.calls.length=0;
  await h.run('turn.complete',{agentId:'child',turnId:'nested-unseen',answer:'子任务完成',isAborted:false});
  const captured=h.calls.find(c=>c.operation==='ref-capture');assert.ok(captured);assert.equal(captured.sessionId,'session');assert.equal(captured.text,'子任务完成');

  h.calls.length=0;await h.run('turn.complete',{agentId:'child',turnId:'continued-unseen',answer:'继续后的答案',isAborted:false});
  const again=h.calls.find(c=>c.operation==='ref-capture');assert.ok(again);assert.equal(again.sessionId,'session');assert.equal(again.text,'继续后的答案');
});

test('Mod 回答表单异步完成沿用原窗口租约和表单租约，不借新上下文提交',async()=>{
  const h=await harness();await h.run('session.start',{});
  let entered!:()=>void,answer!: (value:any)=>void;const started=new Promise<void>(resolve=>entered=resolve),pending=new Promise(resolve=>answer=resolve);
  h.response('answer',{status:'awaiting_user',questions:[{question:'问题',header:'选择'}],form_lease:'old-form'});
  h.nativeResult(()=>{entered();return pending;});
  const work=h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'q',action:'ask_user',tool_use_id:'old-answer'});
  await started;h.session('new-context');await h.snapshot();
  answer({result:{answers:{问题:'原生答案'}}});await work;
  const submitted=h.calls.find(c=>c.operation==='answer_user');assert.equal(submitted.sessionId,'session');assert.equal(submitted.form_lease,'old-form');
  assert.equal(h.calls.filter(c=>c.operation==='state').at(-1).sessionId,'session');
});

test('Mod 对话切换通知不唤醒、绝不直接写入对话：留到根会话下一个工具结果边界随上下文附上，回执去重',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'rotation',source:'context_rotation',wake:false,message:'partner context changed'}]});
  await h.tick();await h.tick();assert.equal(h.prompts.length,0);assert.equal(h.appends.length,0);
  assert.equal(h.calls.some(c=>c.operation==='monitor-prepare'||c.operation==='monitor-ack'),false,'留在插件里时不取正文、不回报');

  const child=await h.run('tool.call',{tool:'Bash',tool_use_id:'c1',agentId:'child'},async()=>({result:{}}));assert.equal(child.context,undefined);
  const result=await h.run('tool.call',{tool:'Bash',tool_use_id:'t1'},async()=>({result:{}}));
  assert.match(result.context.join('\n'),/source=context_rotation[\s\S]*partner context changed/);
  assert.equal(h.calls.filter(c=>c.operation==='monitor-ack').at(-1).state,'submitted');
  await h.tick();const again=await h.run('tool.call',{tool:'Bash',tool_use_id:'t2'},async()=>({result:{}}));assert.equal(again.context,undefined,'同一提醒只附上一次');
  assert.equal(h.appends.length,0);
});

test('Mod 未确认的唤醒只补报原结果，旧协议和已切换的会话不补报',async()=>{
  for(const mode of ['原会话','无尝试编号','换会话']){
    const h=await harness({deferPrompts:true});await h.run('session.start',{});
    const notice={id:'wake',wake:true,message:'只提交一次',attemptId:mode==='无尝试编号'?undefined:'首次尝试'};
    h.response('monitor',{notices:[notice]});
    h.response('prompt',{context:[]});
    h.response('monitor-ack',()=>{throw Error('回执结果不明');});
    await h.tick('monitor');await h.consumePrompt();
    h.response('monitor',{notices:[]});h.response('monitor-ack',{recorded:true});
    if(mode==='换会话')h.session('另一会话');
    await h.tick('monitor');await h.tick('monitor');
    const receipts=h.calls.filter(call=>call.operation==='monitor-ack');
    assert.equal(receipts.length,mode==='原会话'?2:1,mode);
    for(const request of receipts){
      assert.equal(request.attempt_id,notice.attemptId);assert.equal(request.state,'unknown');
      assert.equal(request.error,'通知正文未出现在宿主上下文回执中');
    }
    assert.equal(h.prompts.length,1);
    assert.equal(h.calls.filter(call=>call.operation==='monitor-prepare').length,1);
  }
});

test('Mod 明确丢弃房间输入后退回原批次，重新领取时只附当前正文',async()=>{
  const h=await harness();await h.run('session.start',{});
  const notice={id:'room-info',source:'broker_degraded',wake:false,recheckOnDrop:true,attemptId:'first',message:'旧批次'};
  h.response('monitor',{notices:[notice]});h.response('monitor-ack',{recorded:true});await h.tick();
  const prompt={origin:{kind:'composer'},text:'hi'};
  await h.run('prompt.submit',prompt,async()=>({drop:'host refused'}));
  const receipt=h.calls.find(c=>c.operation==='monitor-ack');
  assert.equal(receipt?.attempt_id,'first');assert.equal(receipt?.state,'not_submitted');
  const tool=()=>h.run('tool.call',{tool:'Bash',tool_use_id:'safe'},async()=>({result:{}}));
  assert.equal((await tool()).context,undefined);
  h.response('monitor',{notices:[{...notice,attemptId:'second',message:'重新核验'}]});
  await h.tick();
  const body=(await tool()).context.join('\n');
  assert.match(body,/重新核验/);assert.doesNotMatch(body,/旧批次/);
  assert.deepEqual(h.calls.filter(c=>c.operation==='monitor-ack').map(c=>[c.attempt_id,c.state]),
    [['first','not_submitted'],['second','submitted']]);
});

test('Mod 留在插件里的提醒随下一次输入提交附上；输入被丢弃时放回，已解决的不附',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'info',source:'pair_anomaly',wake:false,message:'info for next prompt'}]});await h.tick();
  const echo=async(input:any)=>({text:input.text,context:input.context,origin:input.origin});
  const dropped=await h.run('prompt.submit',{origin:{kind:'composer'},text:'hi'},async()=>({drop:'host refused'}));assert.equal(dropped.drop,'host refused');
  assert.equal(h.calls.some(c=>c.operation==='monitor-ack'),false,'被丢弃的输入不算送达');
  const submitted=await h.run('prompt.submit',{origin:{kind:'composer'},text:'hi again'},echo);
  assert.match(submitted.context.join('\n'),/info for next prompt/);assert.equal(h.calls.filter(c=>c.operation==='monitor-ack').at(-1).state,'submitted');

  assert.equal(h.calls.filter(c=>c.operation==='monitor-prepare').length,1);
  const r=await harness();await r.run('session.start',{});
  r.response('monitor',{notices:[{id:'gone',source:'pair_anomaly',wake:false,message:'stale'}]});await r.tick();r.response('monitor-prepare',{notices:[]});
  const plain=await r.run('prompt.submit',{origin:{kind:'peer'},text:'partner msg'},echo);assert.equal(plain.context,undefined);
  assert.equal(r.calls.some(c=>c.operation==='monitor-ack'),false);assert.equal(r.appends.length,0);
});

test('Mod 协调器断线：本地监测给出的 broker_outage 唤醒走原生 inbox，未获准入的窗口只附加不唤醒',async()=>{
  const w=await harness({deferPrompts:true});await w.run('session.start',{});
  w.response('monitor',{notices:[{id:'outage-1',source:'broker_outage',kind:'broker_outage',epoch:'e1',incidentId:'e1',since:1,wake:true,message:'coordinator unreachable; run nxbridge doctor once'}]});
  await w.tick();assert.equal(w.calls.filter(c=>c.operation==='monitor-enqueue').length,1);
  await w.consumePrompt();assert.equal(w.prompts.length,1);assert.match(w.prompts[0].context.join('\n'),/source=broker_outage[\s\S]*nxbridge doctor/);
  const p=await harness();await p.run('session.start',{});
  p.response('monitor',{notices:[{id:'outage-2',source:'broker_outage',kind:'broker_outage',epoch:'e1',wake:false,message:'coordinator unreachable; another window handles it'}]});
  await p.tick();assert.equal(p.calls.some(c=>c.operation==='monitor-enqueue'),false);assert.equal(p.prompts.length,0);assert.equal(p.appends.length,0);
  assert.match((await p.run('tool.call',{tool:'Bash',tool_use_id:'p1'},async()=>({result:{}}))).context.join('\n'),/another window handles it/);

  const r=await harness();await r.run('session.start',{});
  assert.equal((await r.run('prompt.submit',{origin:{kind:'plugin',name:'nxbridge'},text:'nxbridge notice pickup broker-outage:e2'})).drop,'nxbridge：这条提醒送达前问题已消失，已自动丢弃，无需处理');
  const ack=r.calls.filter(c=>c.operation==='monitor-ack').at(-1);assert.equal(ack.notice_id,'broker-outage:e2');assert.equal(ack.state,'denied');assert.equal(ack.error,'outage_definitive_not_delivered');

  const c=await harness({deferPrompts:true});await c.run('session.start',{});
  const sig=(at:number)=>({notices:[{id:'broker-outage:e4',source:'broker_outage',kind:'broker_outage',epoch:'e4',wake:true,claimedBy:{at},message:'task'}]});
  c.response('monitor',sig(1));await c.tick();c.response('monitor',sig(1));await c.tick();
  assert.equal(c.calls.filter(x=>x.operation==='monitor-enqueue').length,1);
  c.response('monitor',sig(2));await c.tick();assert.equal(c.calls.filter(x=>x.operation==='monitor-enqueue').length,2);

  const q=await harness({deferPrompts:true});await q.run('session.start',{});
  q.response('monitor',{notices:[{id:'broker-outage:e3',source:'broker_outage',kind:'broker_outage',epoch:'e3',wake:true,message:'task'}]});
  await q.tick();q.response('monitor-prepare',{notices:[]});
  assert.equal((await q.consumePrompt()).drop,'nxbridge：这条提醒送达前问题已消失，已自动丢弃，无需处理');
  const qa=q.calls.filter(c=>c.operation==='monitor-ack').at(-1);assert.equal(qa.notice_id,'broker-outage:e3');assert.equal(qa.error,'outage_definitive_not_delivered');
  const before=r.calls.filter(c=>c.operation==='monitor-ack').length;await r.run('prompt.submit',{origin:{kind:'plugin',name:'nxbridge'},text:'nxbridge notice pickup plain-1'});assert.equal(r.calls.filter(c=>c.operation==='monitor-ack').length,before);
});

const roomOutageSignal=(wake=true,epoch=randomUUID())=>({source:'broker_outage',kind:'broker_outage',epoch,wake,
  id:'broker-outage:'+epoch+':'+(wake?randomUUID():'passive')});

const outageReleases=(calls:any[])=>calls.filter(c=>c.operation==='monitor-ack'&&
  (c.outage_stage!==undefined||c.error==='outage_definitive_not_delivered')).map(c=>[c.notice_id,c.state,c.error,c.outage_stage]);

test('Mod 房间断线在入队和领取正文前分别回传最新接收策略，后台暂缓时退回原尝试',async()=>{
  for(const [phase,policy] of [['enqueue','hold'],['prepare','refuse'],['prepare','unknown']] as const){
    const h=await harness({deferPrompts:true}),notice=roomOutageSignal();await h.run('session.start',{});
    h.response('monitor',()=>{
      h.response('settings',{user:{crossSessionInbound:phase==='enqueue'?policy:'accept'}});
      return{notices:[notice]};
    });
    h.response('monitor-'+phase,{deferred:true,notices:[]});
    await h.tick('monitor');
    if(phase==='prepare'){
      if(policy==='unknown')h.$.settings.read=async()=>{throw Error('暂时读不到设置');};
      else h.response('settings',{project:{crossSessionInbound:policy}});
      assert.ok((await h.consumePrompt()).drop);
    }
    const policies=h.calls.filter(c=>['monitor-enqueue','monitor-prepare'].includes(c.operation)).map(c=>c.nativeInbound?.policy);
    assert.deepEqual(policies,phase==='enqueue'?[policy]:['accept',policy]);
    assert.deepEqual(outageReleases(h.calls),[[notice.id,'denied','outage_definitive_not_delivered',phase==='enqueue'?'reserved':'enqueued']]);
    assert.equal(h.prompts.length,0);
  }
});

test('Mod 房间断线入队或领取失败，只在明确未提交时退回原尝试',async()=>{
  for(const phase of ['enqueue','prepare'])for(const failure of ['存储繁忙','辅助程序未启动','结果不明']){
    const h=await harness({deferPrompts:true}),notice=roomOutageSignal();await h.run('session.start',{});
    h.response('monitor',{notices:[notice]});
    const uncertain=failure==='结果不明';
    if(failure==='辅助程序未启动')h.response('monitor-'+phase,()=>{throw Error('nxbridge: $.process.run(node) failed to start: ENOENT');});
    else h.error('monitor-'+phase,{code:'storage_busy',phase,uncertain,message:'存储繁忙'});
    await h.tick('monitor');
    if(phase==='prepare')assert.ok((await h.consumePrompt()).drop);
    assert.equal(h.calls.filter(c=>c.operation==='monitor-'+phase).length,1);
    assert.deepEqual(outageReleases(h.calls),uncertain?[]:[[notice.id,'denied','outage_definitive_not_delivered',phase==='enqueue'?'reserved':'enqueued']]);
    assert.equal(h.prompts.length,0);
  }
});

test('Mod 同次断线重新认领后只退旧标记，领取新正文后切换会话或宿主丢弃输入均不退',async()=>{
  for(const outcome of ['宿主丢弃输入','切换会话']){
    const h=await harness({deferPrompts:true}),old=roomOutageSignal();
    const current={...roomOutageSignal(true,old.epoch),message:'当前断线任务'};
    await h.run('session.start',{});
    h.response('monitor',{notices:[old]});await h.tick('monitor');

    h.response('monitor',{notices:[current]});await h.tick('monitor');
    assert.ok((await h.consumePrompt()).drop);
    if(outcome==='切换会话'){
      h.response('monitor-prepare',()=>{h.session('new-session');return{notices:[current]};});
      assert.ok((await h.consumePrompt()).drop);
      assert.ok(h.calls.some(c=>c.operation==='monitor-prepare'&&c.notice_id===current.id));
      assert.equal(h.prompts.length,0);
    }else{
      h.response('prompt',{drop:outcome});
      assert.equal((await h.consumePrompt()).drop,outcome);
      assert.equal(h.prompts.length,1);
      assert.match(h.prompts[0].context.join('\n'),/当前断线任务/);
    }
    assert.deepEqual(outageReleases(h.calls),[[old.id,'denied','outage_definitive_not_delivered','enqueued']]);
  }
});

async function passiveRoomOutage(){
  const h=await harness({deferPrompts:true}),old=roomOutageSignal(false);
  const context={sessionId:randomUUID(),binding:{key:'window',epoch:'epoch'}};
  h.session(context.sessionId);
  h.response('context-start',{context,turnScope:'original',value:{registered:true,owner:'user'}});
  h.response('settings',{user:{crossSessionInbound:'accept'}});

  h.response('tool-check',new Error('无权限判定'));
  await h.run('session.start',{});
  h.response('monitor',{notices:[{...old,message:'其他窗口正在处理'}]});await h.tick('monitor');
  const drop=async(inFlight?:()=>Promise<void>)=>{
    let attached='';
    await h.run('prompt.submit',{origin:{kind:'composer'},text:'继续'},async(e:any)=>{
      attached=e.context.join('\n');

      await inFlight?.();
      return{drop:'宿主丢弃输入'};
    });
    assert.match(attached,/其他窗口正在处理/);
  };
  return{h,old,context,drop};
}

test('Mod 房间断线的被动正文被宿主丢弃后，恢复、重新认领或离房重入都不再附上旧说明',async()=>{
  for(const [change,inFlight] of [['恢复',false],['认领',false],['恢复',true],['认领',true],['重入',false],['暂缓',false],['仍有效',false]] as const){
    const {h,old,context,drop}=await passiveRoomOutage();
    const replace=async()=>{
      if(change==='仍有效')return;
      if(change==='暂缓'){h.response('settings',{user:{crossSessionInbound:'hold'}});return;}
      if(change==='重入'){

        h.response('monitor',{notices:[]});
        h.response('status',{context,turnScope:'rejoined',value:{paired:true}});await h.snapshot();
        return;
      }
      const next=change==='恢复'?{...old,id:'broker-recovered:'+old.epoch,phase:'recovery',message:'连接已恢复'}:
        {...roomOutageSignal(true,old.epoch),message:'本窗口负责修复'};
      h.response('monitor',{notices:[next]});await h.tick('monitor');
    };
    await drop(inFlight?replace:undefined);
    if(!inFlight)await replace();
    const result=change==='认领'?await h.consumePrompt():
      await h.run('tool.call',{tool:'Bash',tool_use_id:'safe'},async()=>({result:{},context:['原有上下文']}));
    const body=result.context.join('\n');
    assert.match(body,change==='恢复'?/连接已恢复/:change==='认领'?/本窗口负责修复/:/原有上下文/);
    if(change==='仍有效'){
      assert.match(body,/其他窗口正在处理/);
      assert.equal(h.calls.filter(c=>c.operation==='monitor-prepare').length,1);
    }else assert.doesNotMatch(body,/其他窗口正在处理/);
  }
});

test('Mod 被动断线正文被明确丢弃后，接收策略从 accept 改回 default 时只凭已知权限模式重附',async()=>{

  const source=readFileSync(path.join(PACKAGE_ROOT,'plugins/claude/hooks/notices.js'),'utf8');
  const list=/\boutagePermissionModes\s*=\s*new Set\(\s*\[([^\]]*)\]/.exec(source);
  assert.ok(list);
  const modes=new Set(Array.from(list[1]!.matchAll(/['"]([^'"]+)['"]/g),match=>match[1]!));
  assert.deepEqual(modes,new Set(claudePermissionModes.keys()));
  for(const mode of [undefined,'unknown','futureMode',...modes]){
    const allowed=claudePermissionClass(mode)!=='unknown';
    const {h,context,drop}=await passiveRoomOutage();
    await drop();
    h.response('settings',{});
    if(mode!==undefined)await h.run('classic.PreToolUse',{session_id:context.sessionId,permission_mode:mode});
    const boundary=async(id:string)=>{
      const result=await h.run('tool.call',{tool:'Bash',tool_use_id:id},async()=>({result:{},context:['原有上下文']}));
      return result.context.join('\n');
    };
    const body=await boundary('safe');
    assert.match(body,/原有上下文/);
    assert.equal(body.includes('其他窗口正在处理'),allowed,mode??'缺少权限模式');

    h.response('settings',{user:{crossSessionInbound:'accept'}});
    assert.doesNotMatch(await boundary('later'),/其他窗口正在处理/);
    assert.deepEqual(h.calls.filter(c=>c.operation==='monitor-prepare'||c.operation==='monitor-enqueue')
      .map(c=>[c.operation,c.nativeInbound?.policy]),[['monitor-prepare','accept']]);
    assert.equal(h.prompts.length,0);
  }
});

test('Mod 提醒缺省不唤醒：留到安全边界附上不开回合；排队唤醒在消费时已降为告知也不开回合；仍需处理才唤醒',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'info',source:'pair_anomaly',message:'broker restarted; 2 unknown kept'}]});
  await h.tick();assert.equal(h.prompts.length,0);assert.equal(h.calls.some(c=>c.operation==='monitor-enqueue'),false);
  assert.equal(h.appends.length,0);assert.match((await h.run('tool.call',{tool:'Bash',tool_use_id:'h1'},async()=>({result:{}}))).context.join('\n'),/broker restarted/);
  const d=await harness({deferPrompts:true});await d.run('session.start',{});
  d.response('monitor',{notices:[{id:'mixed',source:'pair_anomaly',wake:true,message:'reply owed + info'}]});
  await d.tick();assert.equal(d.calls.filter(c=>c.operation==='monitor-enqueue').length,1);
  d.response('monitor-prepare',{notices:[{id:'mixed',source:'pair_anomaly',wake:false,message:'info only now'}]});
  assert.equal((await d.consumePrompt()).drop,'nxbridge：这条提醒只需告知，会在下次对话时附上，未打扰 AI');
  assert.equal(d.prompts.length,0);assert.equal(d.appends.length,0);
  assert.match((await d.run('tool.call',{tool:'Bash',tool_use_id:'d1'},async()=>({result:{}}))).context.join('\n'),/info only now/);
  assert.equal(d.calls.filter(c=>c.operation==='monitor-ack').at(-1).state,'submitted');
  assert.equal(d.calls.filter(c=>c.operation==='monitor-prepare').length,1,'降为告知时已领取的正文留着直接附上，不再领取');
  const w=await harness({deferPrompts:true});await w.run('session.start',{});
  w.response('monitor',{notices:[{id:'act',source:'pair_anomaly',wake:true,message:'reply owed'}]});
  await w.tick();await w.consumePrompt();assert.equal(w.prompts.length,1);assert.equal(w.appends.length,0);assert.match(w.prompts[0].context.join('\n'),/reply owed/);
});

test('Mod 原生结束事件的清空和恢复原因跨越即时或延迟的会话 ID 切换',async()=>{
  for(const reason of ['clear','resume'])for(const delayed of [false,true]){
    const h=await harness(),old='old-'+reason+'-'+delayed,fresh='new-'+reason+'-'+delayed;
    await h.run('session.start',{});h.session(old);await h.snapshot('register');h.calls.length=0;
    await h.run('session.end',{sessionId:old,reason},async()=>{if(!delayed)h.session(fresh);return{sessionId:old};});
    assert.equal(h.calls.find(c=>c.operation==='context-end').reason,reason==='clear'?'reset':'switch');
    if(delayed){h.session(fresh);await Promise.all([h.tick('monitor'),h.tick('status')]);}
    const registration=h.calls.find(c=>c.sessionId===fresh&&c.operation==='context-start');
    assert.ok(registration);assert.equal(registration.contextReason,reason==='clear'?'reset':'switch');
  }
});

test('Mod 结束回调前已捕获后继会话仍登记一次，时钟不重开已经结束的会话',async()=>{
  const h=await harness();await h.run('session.start',{});h.calls.length=0;
  await h.run('session.end',{sessionId:'session',reason:'resume'},async()=>{
    await Promise.all([h.tick('monitor'),h.tick('status')]);
    assert.equal(h.calls.some(c=>c.operation==='context-start'),false);
    h.session('successor');
    await h.run('classic.SessionStart',{session_id:'successor',permission_mode:'default'});
    return{};
  });
  const starts=()=>h.calls.filter(c=>c.operation==='context-start');
  assert.deepEqual(starts().map(c=>[c.sessionId,c.contextReason]),[['successor','switch']]);
  await h.tick();assert.equal(starts().length,1);
});

test('Mod 迟到的旧结束事件不关闭新上下文，也不污染其后的未知轮转原因',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.session('current-context');await h.snapshot('register');h.calls.length=0;
  await h.run('session.end',{sessionId:'session',reason:'clear'},async()=>{h.session('later-context');return{};});
  assert.equal(h.calls.some(c=>c.operation==='context-end'),false);
  assert.equal(h.calls.some(c=>c.operation==='context-start'),false);
  await h.snapshot('register');
  assert.equal(h.calls.find(c=>c.operation==='register').contextReason,undefined);
});

test('Mod 结束调用延迟时先保留原生原因，新上下文登记失败后仍能重试',async()=>{
  const h=await harness();await h.run('session.start',{});
  let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),pending=new Promise<void>(resolve=>release=resolve);
  h.response('context-end',async()=>{entered();await pending;return{};});
  const work=h.run('session.end',{sessionId:'session',reason:'resume'});await started;
  h.session('delayed-new-context');h.error('register',{code:'disconnected',message:'暂时断连'});
  await assert.rejects(h.snapshot('register'),{code:'disconnected'});
  h.error('register',undefined);await h.snapshot('register');
  const registrations=h.calls.filter(c=>c.operation==='register'&&c.sessionId==='delayed-new-context');
  assert.equal(registrations.length,2);assert.ok(registrations.every(c=>c.contextReason==='switch'&&c.contextStart));
  release();await work;
  h.session('another-context');await h.snapshot('register');
  assert.equal(h.calls.filter(c=>c.operation==='register').at(-1).contextReason,undefined);
});

test('Mod 原生选择完成保留原发送，配对码已提交时不再提交选择或询问搭档',async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  h.response('send',{status:'selection_required',selection_id:'choice',pairing_code:'1234',expires_at:Date.now()+600000,candidates:[{key:'a',label:'窗口甲',description:'空闲'},{key:'b',label:'窗口乙',description:'忙碌'}],allowed_actions:['choose','create','cancel']});
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'窗口甲'}}}));
  h.response('selection-get',{status:'paired',message_id:'original',message:'paired via code in target window'});
  const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'原始正文',tool_use_id:'draft'});
  assert.equal(result.result.success,true);assert.match(result.result.message,/via code/);assert.equal(h.nativeCalls.length,1);
  assert.equal(h.calls.filter(c=>c.operation==='send').length,1);assert.equal(h.calls.some(c=>['selection-commit','create'].includes(c.operation)),false);
});

test('配对时两边权限模式不同：选择框、配对码和换绑结果都当场说明 Codex 回信会被拦下，并让 Claude 转告',async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  const guide={state:'class_mismatch',receiver_class:'prompting',sender_class:'bypass'};
  h.response('send',{status:'selection_required',selection_id:'one',expires_at:Date.now()+600000,candidates:[{key:'a',label:'窗口甲',description:'空闲'}],allowed_actions:['choose','create','cancel']});
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'现有窗口「窗口甲」'}}}));
  h.response('selection-get',{status:'pending'});h.response('selection-commit',{status:'paired',partner_name:'窗口甲',message_id:'m1',message:'saved; queued',permission_guidance:guide});
  const sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'p1'});
  assert.match(sent.result.message,/tell user now: Codex replies to this window are held for user approval.*expire, never delivered.*run Codex without full-access mode/);
  assert.match(sent.result.display,/注意：Codex 是全部放行模式、本窗口不是，Codex 的消息会被拦下等你审核/);
  assert.match(h.toasts.at(-1)!,/^注意：Codex 是全部放行模式/);
  h.response('surfaces',['desktop']);h.response('pair-code-commit',{requester_name:'窗口乙',permission_guidance:{...guide,receiver_class:'bypass'}});
  assert.match((await h.run('command.run',{command:'nxbridge',args:'pair 1234',origin:{kind:'sdk'}})).text,/^已与 Codex 窗口「窗口乙」配对。注意：本窗口是全部放行类.*Shift\+Tab/);
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'现有窗口「窗口甲」'}}}));
  h.response('pair-code',{status:'selection_required',selection_id:'c',expires_at:Date.now()+600000,candidates:[{key:'a',label:'窗口甲',description:'空闲'}],allowed_actions:['choose','create','cancel']});
  h.response('selection-commit',{status:'paired',partner_name:'窗口甲',permission_guidance:{state:'refused'}});
  assert.match((await h.run('command.run',{command:'nxbridge',args:'pair',origin:{kind:'composer'}})).text,/^已与 Codex「窗口甲」配对。注意：本窗口设置为拒收其他会话的消息.*在 \/config 里修改接收设置/);

  h.response('selection-commit',{status:'paired',partner_name:'窗口甲',permission_guidance:{state:'refused',policy_source:'policy'}});
  assert.match((await h.run('command.run',{command:'nxbridge',args:'pair',origin:{kind:'composer'}})).text,/拒收其他会话的消息.*组织的托管策略，只有管理员能改/);
  h.response('selection-commit',{status:'paired',partner_name:'窗口甲',permission_guidance:{state:'refused',policy_source:'project'}});
  assert.match((await h.run('command.run',{command:'nxbridge',args:'pair',origin:{kind:'composer'}})).text,/\.claude\/settings\.json.*crossSessionInbound/);
  assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__choose_partner',input:{}})).result,/paired with "窗口甲"; tell user now: Codex replies to this window are refused/);

  h.response('selection-commit',{status:'paired',partner_name:'窗口甲'});
  assert.equal((await h.run('command.run',{command:'nxbridge',args:'pair',origin:{kind:'composer'}})).text,'已与 Codex「窗口甲」配对。');
});

test('状态栏按 delivery_admission 说明被拦下和已作废的消息：作废只在最近一次后 30 分钟内显示',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10_000_000});
  const h=await harness();await h.run('session.start',{});
  const base={paired:true,self:{id:'me',state:'ready'},partner:{state:'ready'},integrationIssues:[],permission_guidance:{state:'class_mismatch',receiver_class:'prompting'}};
  h.response('status',{...base,delivery_admission:{inbound:{held:2,expired:0,refused:0,unknown:0},outbound:{held:0,expired:0,refused:0,unknown:0},approval_required:true}});
  await h.tick();assert.equal(h.statuses.at(-1),'Codex 发来的 2 条消息在等你审核：在审核框里放行，约 5 分钟不处理会作废。以后不想被拦下：让 Codex 不用全部放行模式运行');
  h.response('status',{...base,delivery_admission:{inbound:{held:0,expired:3,refused:0,unknown:2,latest_at:Date.now()-60_000},outbound:{held:0,expired:0,refused:0,unknown:0},approval_required:true}});
  await h.tick();assert.match(h.statuses.at(-1)!,/^Codex 发来的 3 条消息没被放行，已作废、没有送达（已告诉 Codex）。以后不想被拦下/);
  t.mock.timers.tick(30*60_000);await h.tick();
  assert.match(h.statuses.at(-1)!,/^Codex 是全部放行模式、本窗口不是/,'超过 30 分钟只留一般的权限提醒');
  h.response('status',{...base,permission_guidance:undefined,delivery_admission:{inbound:{held:0,expired:0,refused:0,unknown:0},outbound:{held:0,expired:1,refused:0,unknown:0,latest_at:Date.now()},approval_required:false}});
  await h.tick();assert.equal(h.statuses.at(-1),'你发给 Codex 的 1 条消息被拒收或过期，没有送达');
});

test('Mod 唯一已打开候选也先问：点名该窗口，可新建或暂不配对，选择后才提交',async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  h.response('send',{status:'selection_required',selection_id:'one',expires_at:Date.now()+600000,candidates:[{key:'a',label:'窗口甲',description:'空闲'}],allowed_actions:['choose','create','cancel']});
  let asked:any;h.nativeResult((input:any)=>{asked=input.questions[0];return{result:{answers:{[asked.question]:'暂不配对'}}};});
  h.response('selection-get',{status:'pending'});h.response('selection-commit',{status:'selection_declined',message:'nothing sent'});
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'one-send'});
  assert.match(asked.question,/已经开着一个还没配对的 Codex 窗口（窗口甲），要和它配对吗/);
  assert.deepEqual(asked.options.map((o:any)=>o.label),['现有窗口「窗口甲」','新建后台 Codex','暂不配对']);
  assert.equal(h.calls.find(c=>c.operation==='selection-commit')?.action,'cancel');
});

test('非交互待选结果交给模型时时间只到秒，key 和代次原样',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('send',{status:'selection_required',selection_id:'plain',expires_at:Date.parse('2026-12-07T07:45:53.999Z'),candidates:[{key:'k.1',generation:'134410862921703901',label:'窗口甲',description:'空闲',observed_at:Date.parse('2026-12-07T07:35:53.082Z'),activity_at:null,opened_at:'2026-12-07T07:30:01.500Z'}],pair_lost:{pair_id:'old',at:Date.parse('2026-12-07T07:00:00.700Z'),replacement:{state:'uncertain',member_id:'m',next_at:Number.MAX_SAFE_INTEGER}},allowed_actions:['choose','cancel']});
  const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'plain-send'});
  const shown=JSON.parse(result.result.message);
  assert.equal(shown.expires_at,'2026-12-07T07:45:53Z','截断不进位');assert.equal(shown.candidates[0].observed_at,'2026-12-07T07:35:53Z');assert.equal(shown.candidates[0].opened_at,'2026-12-07T07:30:01Z');assert.equal(shown.candidates[0].activity_at,null);
  assert.equal(shown.candidates[0].key,'k.1');assert.equal(shown.candidates[0].generation,'134410862921703901');
  assert.equal(shown.pair_lost.at,'2026-12-07T07:00:00Z');assert.equal(shown.pair_lost.replacement.next_at,Number.MAX_SAFE_INTEGER,'无法表示的时间原样保留');
});

test('Mod 选择框只选大类：多个现有窗口交给 AI 在对话里问用户，消息暂存不提交',async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  h.response('send',{status:'selection_required',selection_id:'many',pairing_code:'4321',expires_at:Date.now()+570000,candidates:[{key:'a',label:'窗口甲',description:'空闲'},{key:'b',label:'窗口乙',description:'忙碌'}],allowed_actions:['choose','create','cancel']});
  let asked:any;h.nativeResult((input:any)=>{asked=input.questions[0];return{result:{answers:{[asked.question]:'现有窗口（2 个）'}}};});
  h.response('selection-get',{status:'pending'});
  const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'many-send'});
  assert.deepEqual(asked.options.map((o:any)=>o.label),['现有窗口（2 个）','新建后台 Codex','暂不配对']);assert.doesNotMatch(JSON.stringify(asked.options),/窗口甲/);assert.match(asked.question,/2 个还没配对.*也可以在要配对的那个 Codex 窗口里输入 nxbridge pair 4321（9 分钟内有效）/);
  assert.equal(result.result.success,false);assert.match(result.result.message,/ask user which one.*select_partner.*selection_id=many.*never pick yourself.*nxbridge pair 4321.*"key":"a","name":"窗口甲"/);assert.match(result.result.message,/valid ~9 min/,'剩余分钟向下取整');
  assert.equal(result.result.display,'等你告诉 Claude 要配哪个 Codex 窗口');assert.equal(h.calls.some(c=>c.operation==='selection-commit'),false);
});

test('Mod 没有可选搭档且禁止新建时，命令和工具都跳过表单并保留配对码',async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  h.response('pair-code',{status:'selection_required',selection_id:'code-only',pairing_code:'4321',expires_at:Date.now()+600000,candidates:[],allowed_actions:['choose','cancel']});
  const human=await h.run('command.run',{command:'nxbridge',args:'pair',origin:{kind:'composer'}});
  assert.match(human.text,/没有可以配对的 Codex 窗口，当前配置也禁止新建后台搭档。.*nxbridge pair 4321/);
  const tool=await h.run('tool.call',{tool:'mcp__nxbridge__choose_partner',input:{}});
  assert.match(tool.result,/no selectable Codex partner.*current configuration disables creating a background partner.*nxbridge pair 4321/);
  assert.equal(h.nativeCalls.length,0);
  assert.ok(!h.calls.some(c=>['selection-commit','state'].includes(c.operation)));
});

test('Mod 没有可选搭档也没有配对码时结束选择，并说明如何继续',async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  h.response('pair-code',{status:'selection_required',selection_id:'no-code',expires_at:Date.now()+600000,candidates:[],allowed_actions:['choose','cancel']});
  h.response('selection-commit',{status:'selection_declined'});
  const human=await h.run('command.run',{command:'nxbridge',args:'pair',origin:{kind:'composer'}});
  assert.match(human.text,/没有可以配对的 Codex 窗口，当前配置也禁止新建后台搭档。.*打开要配对的 Codex 窗口/);
  assert.equal(h.nativeCalls.length,0);
  assert.deepEqual(h.calls.filter(c=>c.operation==='selection-commit').map(c=>[c.selection_id,c.action]),[['no-code','cancel']]);
});

test('Mod 发信无候选且只能用配对码时保留原始草稿',async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  h.response('send',{status:'selection_required',selection_id:'draft-code',pairing_code:'4321',expires_at:Date.now()+600000,candidates:[],allowed_actions:['choose','cancel']});
  const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'原始正文',tool_use_id:'draft-code'});
  assert.equal(result.result.success,false);
  assert.match(result.result.message,/not sent.*current configuration disables creating a background partner.*nxbridge pair 4321.*original message.*do not resend/);
  assert.match(result.result.display,/没有可以配对的 Codex 窗口，当前配置也禁止新建后台搭档。.*nxbridge pair 4321/);
  assert.deepEqual(h.calls.filter(c=>c.operation==='send').map(c=>c.message),['原始正文']);
  assert.equal(h.nativeCalls.length,0);
  assert.ok(!h.calls.some(c=>['selection-commit','state'].includes(c.operation)));
});

test('Mod /nxbridge pair 与 choose_partner：已配对时可换绑、解除或保持，结果分开说明作废和可能已读的旧消息',async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  const change={status:'selection_required',mode:'change',selection_id:'chg',expires_at:Date.now()+600000,current_partner:{name:'旧会话',owner:'user',state:'ready'},candidates:[{key:'a',label:'窗口甲',description:'空闲'}],allowed_actions:['choose','create','unpair','cancel']};
  h.response('pair-code',change);h.response('selection-get',{status:'pending'});
  let asked:any;h.nativeResult((input:any)=>{asked=input.questions[0];return{result:{answers:{[asked.question]:'解除配对'}}};});
  h.response('selection-commit',{status:'unpaired',cancelled_message_ids:['m1'],uncertain_message_ids:['m2','m3']});
  const text=(await h.run('command.run',{command:'nxbridge',args:'pair',origin:{kind:'composer'}})).text;
  assert.match(asked.question,/当前搭档：Codex「旧会话」（你开的窗口·空闲）/);
  assert.deepEqual(asked.options.map((o:any)=>o.label),['现有窗口「窗口甲」','新建后台 Codex','解除配对','保持不变']);
  assert.equal(h.calls.find(c=>c.operation==='selection-commit').action,'unpair');
  assert.equal(text,'已解除配对，之后再发信时会再问你。有 1 条消息还没送到旧搭档，已作废，需要时 Claude 会重发给新搭档。另有 2 条可能已被旧搭档看到，不会重发。');
  assert.equal(h.calls.some(c=>c.operation==='state'),false);
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'现有窗口「窗口甲」'}}}));
  h.response('selection-commit',{status:'paired',partner_name:'窗口甲',cancelled_message_ids:['m1']});
  const tool=await h.run('tool.call',{tool:'mcp__nxbridge__choose_partner',input:{}});
  assert.match(tool.result,/paired with "窗口甲"; cancelled_message_ids=m1 \(never delivered/);
  assert.equal(h.calls.filter(c=>c.operation==='selection-commit').at(-1).key,'a');

  assert.match((await h.run('command.run',{command:'nxbridge',args:'pair 1234',origin:{kind:'sdk'}})).text,/你本人在这个 Claude 窗口的输入框里提交/);
  assert.match((await h.run('command.run',{command:'nxbridge',args:'room',origin:{kind:'sdk'}})).text,/Codex 窗口的输入框里输入 nxbridge room/);
  assert.deepEqual([h.calls.at(-1).operation,h.calls.at(-1).command,h.calls.at(-1).origin],['human-refused','pair','sdk']);assert.ok(!JSON.stringify(h.calls.at(-1)).includes('1234'));
  h.response('surfaces',['desktop']);h.response('pair-code-commit',{requester_name:'窗口乙'});
  assert.equal((await h.run('command.run',{command:'nxbridge',args:'pair 1234',origin:{kind:'sdk'}})).text,'已与 Codex 窗口「窗口乙」配对。');
  assert.deepEqual([h.calls.at(-1).operation,h.calls.at(-1).code,h.calls.at(-1).origin],['pair-code-commit','1234','composer']);
  h.response('surfaces',[]);
  assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__choose_partner',input:{},agentId:'sub'})).deny,/root session only/);
});

for(const restored of [false,true])test('Mod 换绑已提交但后台启动待确认时向模型和用户如实报告：'+restored,async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  h.response('pair-code',{status:'selection_required',mode:'change',selection_id:'pending-start',expires_at:Date.now()+600000,current_partner:{name:'旧搭档'},candidates:[{key:'target',label:'原会话',...(restored?{owner:'nxbridge',former_partner:true}:{})}],allowed_actions:['choose','cancel']});
  h.response('selection-get',{status:'pending'});
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:input.questions[0].options[0].label}}}));
  h.response('selection-commit',{status:'launch_precondition',pair_id:'new-pair',partner_name:'原会话',...(restored?{restored_previous_partner:true}:{}),launch_precondition:{code:'plugin_unavailable',message:'等待原会话登记。'}});
  const human=(await h.run('command.run',{command:'nxbridge',args:'pair',origin:{kind:'composer'}})).text;
  assert.match(human,restored?/已接回之前的后台 Codex「原会话」/:/已与 Codex「原会话」配对/);
  assert.match(human,/等待原会话登记。配对已保留，不用重新选择/);assert.doesNotMatch(human,/配对没有改变/);
  const model=(await h.run('tool.call',{tool:'mcp__nxbridge__choose_partner',input:{}})).result;
  assert.match(model,/paired with "原会话"; bg start pending: 等待原会话登记; pairing kept, do not re-pick/);assert.doesNotMatch(model,/unchanged/);
});

for(const mode of ['previous','merged','lost'] as const)test('Mod 历史后台候选按类别确认，丢失记录不混淆原搭档：'+mode,async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  const history=[{key:'history-a',member_id:'history-a',owner:'nxbridge',former_partner:true,label:'历史甲'},{key:'history-b',member_id:'history-b',owner:'nxbridge',former_partner:true,label:'历史乙'}];
  const candidates=mode==='previous'?history:mode==='merged'?[{key:'live',member_id:'live',label:'运行窗口'},...history]:[...history,{key:'lost',member_id:'actual-lost',label:'丢失搭档',former_partner:true,restore_state:'resumable'}];
  h.response('send',{status:'selection_required',selection_id:'history',expires_at:Date.now()+600000,candidates,allowed_actions:['choose','create','unpair','cancel'],...(mode==='merged'?{mode:'change',current_partner:{name:'当前'}}:{}),...(mode==='lost'?{reason:'pair_lost',pair_lost:{partner_id:'actual-lost',partner_name:'丢失搭档',restore_state:'resumable'}}:{})});
  let asked:any;h.nativeResult((input:any)=>{asked=input.questions[0];assert.ok(asked.options.length<=4);if(mode==='lost')assert.equal(asked.options[0].label,'恢复原搭档「丢失搭档」');const selected=asked.options.find((option:any)=>option.label.includes('之前的后台'));assert.ok(selected);return{result:{answers:{[asked.question]:selected.label}}};});
  h.response('selection-get',{status:'pending'});
  const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'保留草稿',tool_use_id:'history-send'});
  assert.ok(!h.calls.some(call=>call.operation==='selection-commit'));assert.match(result.result.message,/"key":"history-a".*"prev":true/);assert.match(result.result.message,/"key":"history-b"/);
  if(mode==='merged')assert.match(result.result.message,/"key":"live"/);
  if(mode==='lost')assert.doesNotMatch(result.result.message,/"key":"lost"/);
});

test('Mod 非全部放行模式：权限提醒按两端类别给一步操作，等审批点出 nxbridge open codex，新窗口提示先输入一句',async()=>{
  const h=await harness();await h.run('session.start',{});
  const guide={state:'class_mismatch',sender_class:'prompting',receiver_class:'bypass',receiver_host:'claude',message:'native will hold: classes differ'};
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready'},permission_guidance:guide,integrationIssues:[]});await h.tick();
  assert.match(h.statuses.at(-1)!,/本窗口是全部放行类.*Codex 是需确认类.*审核框放行.*Shift\+Tab/);
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready'},permission_guidance:{...guide,sender_class:'bypass',receiver_class:'prompting'},integrationIssues:[]});await h.tick();
  assert.match(h.statuses.at(-1)!,/Codex 是全部放行模式、本窗口不是/);
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready'},permission_guidance:{...guide,state:'held'},integrationIssues:[]});await h.tick();
  assert.match(h.statuses.at(-1)!,/被本窗口拦下等你审核.*约 5 分钟.*确认作废后会告诉 Codex，不会自动重发/);
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready'},integrationIssues:[]});await h.tick();
  assert.equal(h.statuses.at(-1),undefined);
  const human={state:'needs_human',reason:'native_approval',host:'codex',member_id:'m',session_id:'t',name:'后台搭档',pending:1,open_command:'nxbridge open codex --member m',message:'x'};
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'needsHuman',delivery_wait:human},integrationIssues:[]});await h.tick();
  assert.match(h.statuses.at(-1)!,/Codex「后台搭档」在等你批准操作.*nxbridge open codex --member m.*不会自动批准/);
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'needsHuman',delivery_wait:{...human,reason:'native_input'}},integrationIssues:[]});await h.tick();
  assert.match(h.statuses.at(-1)!,/Codex「后台搭档」在等你回答问题.*nxbridge open codex --member m/);
  const first={...human,state:'waiting_native_input',reason:'awaiting_first_prompt',name:'新窗口',open_command:undefined};
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready',delivery_wait:first},integrationIssues:[]});await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 窗口「新窗口」还没开始对话，有 1 条消息在等：先在那个窗口输入一句，消息随后送达');
  h.response('send',{status:'waiting_native_input',message_id:'p1',message:'saved',delivery_wait:first});
  const fresh=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'p1'});
  assert.equal(fresh.result.success,true);assert.match(fresh.result.message,/no conversation yet.*type once.*not a permission issue.*do not resend.*p1/);
  assert.equal(fresh.result.display,'消息已保存：Codex 窗口「新窗口」还没开始对话，先在那个窗口输入一句后送达');
  h.response('send',{status:'queued',message_id:'p1q',message:'saved',delivery_wait:first});
  const freshQueued=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'p1q'});
  assert.equal(freshQueued.result.display,'消息已保存：Codex 窗口「新窗口」还没开始对话，先在那个窗口输入一句后送达');
  h.response('send',{status:'paused',delivery_state:'accepted',message_id:'p2',message:'saved',delivery_wait:human});
  const wait=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'p2'});
  assert.equal(wait.result.success,false);assert.match(wait.result.message,/waits for user approval.*nxbridge open codex.*--member m.*never auto-approved.*do not resend.*p2/);
  assert.equal(wait.result.display,'消息已保存：Codex「后台搭档」在等你批准操作，在项目目录终端运行 nxbridge open codex --member m 处理');

  h.response('send',{status:'paused',delivery_state:'accepted',message_id:'p3',message:'saved',delivery_wait:{...human,reason:'native_input'}});
  const asked=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'p3'});
  assert.match(asked.result.message,/waits for user answer to its question.*nxbridge open codex --member m/);assert.equal(asked.result.display,'消息已保存：Codex「后台搭档」在等你回答问题，在项目目录终端运行 nxbridge open codex --member m 处理');
  h.response('send',{status:'queued',message_id:'p3',message:'saved',permission_guidance:guide,native_issue:{kind:'sandbox_denied',turn_id:'u',tool:'shell',exit_code:1,message:'write blocked',at:1}});
  const queued=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'p3'});
  assert.equal(queued.result.success,true);assert.equal(queued.result.message,'saved; message_id=p3\npermission: class_mismatch - native will hold: classes differ\ncodex native issue: sandbox_denied tool=shell - write blocked');

  h.response('send',{status:'queued',message_id:'p4',message:'saved',native_issue:{kind:'tool_failed',turn_id:'u',tool:'commandExecution',exit_code:1,at:1},notes:[{incidentId:'i1',text:'delivery to codex retrying 3min'},{text:''},{text:'b'},{text:'c'},{text:'d'}]});
  const plain=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'p4'});
  assert.equal(plain.result.message,'saved; message_id=p4\ndelivery to codex retrying 3min\nb\nc');
});

test('Mod 发信以 [reply] 开头：去掉标记并登记需要回复；不写不登记；只有标记时不发送',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('send',{status:'queued',message_id:'r1',message:'saved'});
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'  [Reply]  请检查 X 并回复',tool_use_id:'r1'});
  let sent=h.calls.filter(c=>c.operation==='send').at(-1);assert.equal(sent.message,'请检查 X 并回复');assert.equal(sent.reply_expected,true);
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'完成汇报 [reply] 不在开头',tool_use_id:'r2'});
  sent=h.calls.filter(c=>c.operation==='send').at(-1);assert.equal(sent.message,'完成汇报 [reply] 不在开头');assert.equal('reply_expected' in sent,false);
  const before=h.calls.filter(c=>c.operation==='send').length;
  const empty=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'[reply] ',tool_use_id:'r3'});
  assert.equal(empty.result.success,false);assert.equal(h.calls.filter(c=>c.operation==='send').length,before);
});

test('Mod 状态栏显示后台归并的事故说明（用户动手的优先）；第 0–2 档提醒不进模型',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready'},integrationIssues:[],incidents:[
    {id:'a',state:'observing',attempts:3,userText:'发给 Codex 的消息暂时送不出去，正在自动重试'},
    {id:'b',state:'blocked',attempts:1,userText:'Codex 需要你重新信任 hooks：在 Codex 窗口输入 /hooks',action:{owner:'user',text:'/hooks'}}]});
  await h.tick();assert.equal(h.statuses.at(-1),'Codex 需要你重新信任 hooks：在 Codex 窗口输入 /hooks');

  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready'},integrationIssues:[],incidents:[{id:'c',state:'blocked',attempts:1,userText:'原生宿主需要用户确认信任或权限。',action:{owner:'user',text:'在原生窗口完成当前信任或权限提示。'}}]});
  await h.tick();assert.equal(h.statuses.at(-1),'原生宿主需要用户确认信任或权限；你需要：在原生窗口完成当前信任或权限提示。');
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready'},integrationIssues:[],incidents:[{id:'a',state:'observing',attempts:3,userText:'发给 Codex 的消息暂时送不出去，正在自动重试'}]});
  await h.tick();assert.equal(h.statuses.at(-1),'发给 Codex 的消息暂时送不出去，正在自动重试（已重试 3 次）');
  const m=await harness({deferPrompts:true});await m.run('session.start',{});
  m.response('monitor',{notices:[{id:'t1',tier:1,wake:false,message:'ui only'},{id:'t2',tier:2,wake:true,message:'pull only'}]});
  await m.tick();await m.run('tool.call',{tool:'Bash',tool_use_id:'x'},async()=>({result:{}}));
  assert.equal(m.calls.some(c=>['monitor-enqueue','monitor-prepare','monitor-ack'].includes(c.operation)),false);
});

const cacheWarning='This reload changes MCP tools (test) — your next message will re-read the whole conversation instead of using the cache. Run /reload-plugins --force to apply.';
const remoteRefusal="/reload-plugins isn't available over a remote connection in this session.";
const turnHeld=new Error('called from a classic.Stop hook, it would wait on the turn this hook is holding; run it from a later event (turn.complete)');
const policyRefused={text:'Skipped the scheduled /reload-plugins, because it may not run on its own.'};
const leftAsText=new Error('nxbridge: $.command.run: the command left the queue as text for the model; it did not run');

for(const scenario of ['宿主拒绝本轮重载','缓存提示','远程拒绝','结果未明','自动调用策略拒绝','命令被留作模型文本'] as const)
test('Mod 与后台按宿主实际结果处理自动重载：'+scenario,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const h=await harness(),f=fixture(t),peer=f.store.peer(f.c.id);
  f.store.saveEndpoint({...f.store.endpoint(peer.id)!,questionSupport:true});
  h.session('version-reload-'+scenario);
  await h.run('session.start',{});
  f.broker.pairAnomalies.integration(peer,{mod:true,modRevision:'f'.repeat(16)});
  t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
  const evidence=()=>f.broker.pairAnomalies.modStale(peer)?.evidence;
  let leaseProtocol=false;
  h.response('status',()=>{
    const projection=reloadStatusView(f.store,peer,evidence(),MOD_REVISION,true),action=projection.integrationAction;
    if(action)leaseProtocol='leaseProtocol' in action&&action.leaseProtocol===1;
    return{paired:true,self:{id:peer.id},partner:{state:'ready'},
      integrationIssues:evidence()?[{code:'mod_stale',peerId:peer.id}]:[],...projection};
  });
  const {key,epoch}=f.store.bindings.current(peer.id)!;
  let reports=0;
  h.response('reload-attempt',(input:any)=>f.broker.dispatch('mod.reload.attempt',{actor:{host:'claude',sessionId:peer.sessionId,callId:'reload-'+(++reports),binding:{key,epoch}},
    attempt_id:input.attempt_id,target_revision:input.target_revision,update:input.update,
    ...(input.manual_reload!==undefined?{manual_reload:input.manual_reload}:{}),...(input.mod_revision?{mod_revision:input.mod_revision}:{})}));
  const reloads=()=>h.calls.filter(call=>call.operation==='reload-attempt').map(call=>call.update.kind);
  const expected=(kind:string)=>['waiting','blocked','reserve',...(leaseProtocol?['invoke']:[]),kind];

  const lastReport=()=>h.calls.filter((call:any)=>call.operation==='reload-attempt').at(-1);
  const finish=async(id:string,background_tasks:unknown[]=[])=>{
    t.mock.timers.tick(10);
    await h.run('turn.start',{turnId:id});await h.run('classic.Stop',{...stopEvent(id),session_id:'version-reload-'+scenario,background_tasks});
    await h.run('turn.complete',{turnId:id});
  };
  h.response('reload-plugins',scenario==='宿主拒绝本轮重载'?turnHeld:scenario==='缓存提示'?{text:cacheWarning}:scenario==='远程拒绝'?{text:remoteRefusal}:
    scenario==='自动调用策略拒绝'?policyRefused:scenario==='命令被留作模型文本'?leftAsText:{});
  await h.tick();assert.deepEqual(reloads(),['waiting']);assert.equal(h.commandRuns.length,0,'上线空闲未知，不能先运行命令');
  await finish('后台任务仍在',[{id:'job'}]);assert.equal(h.commandRuns.length,0);
  await finish('第一次空闲');assert.equal(h.commandRuns.length,1);
  await h.tick();await h.tick();assert.equal(h.commandRuns.length,1,'同一份空闲证据不重复派发');
  if(scenario==='远程拒绝'){
    assert.deepEqual(reloads(),expected('unavailable'));
    assert.equal(leaseProtocol,true);assert.ok(lastReport().update.lease_id);assert.equal(lastReport().manual_reload,false);
    assert.match(h.statuses.at(-1)!,/这个 Claude 会话不支持插件自动重载，新版插件会在会话下次启动时加载/);
    assert.doesNotMatch(h.statuses.at(-1)!,/远程/);
    assert.equal(reloadAction(f.store,peer.id,evidence(),MOD_REVISION),undefined);
    await finish('远程会话下一轮');assert.equal(h.commandRuns.length,1);
    return;
  }
  if(scenario==='自动调用策略拒绝'){
    assert.equal(reloads().at(-1),'auto_refused');
    await finish('只等另一个触发点');
    assert.equal(h.commandRuns.length,1,'不会再从同一触发点派发被策略拒绝的命令');
    h.response('reload-plugins',{text:"Skipped /reload-plugins because this message can't start it."});
    await h.tick();assert.equal(h.commandRuns.length,2);
    await h.tick();assert.match(h.statuses.at(-1)!,/不允许插件.*空闲时输入 \/reload-plugins/);
    await finish('不再重复尝试');await h.tick();assert.equal(h.commandRuns.length,2);
    return;
  }
  if(scenario==='命令被留作模型文本'){
    assert.deepEqual(reloads(),expected('manual_required'));
    assert.match(h.statuses.at(-1)!,/不允许插件.*空闲时输入 \/reload-plugins/);
    await finish('不重放文本');await h.tick();assert.equal(h.commandRuns.length,1);
    return;
  }
  if(scenario==='结果未明'){
    assert.doesNotMatch(h.statuses.at(-1)??'',/新版插件/);

    for(let elapsed=0;elapsed<QUIET_MS;elapsed+=15_000){
      t.mock.timers.tick(15_000);
      f.broker.pairAnomalies.integration(peer,{mod:true,modRevision:'f'.repeat(16)});
    }
    await h.tick();
    assert.equal(reloadStatusView(f.store,peer,evidence(),MOD_REVISION,false).integrationReloadOutcome?.kind,'unknown');
    assert.doesNotMatch(h.statuses.at(-1)??'',/新版插件|reload-plugins/);
    await finish('第二次空闲');await finish('第三次空闲');await finish('第四次空闲');await h.tick();
    assert.equal(h.commandRuns.length,3,'未知结果只消耗不同的原生空闲边界');
    assert.equal(reloads().filter(kind=>kind==='unknown').length,3);
    assert.match(h.statuses.at(-1)!,/连续 3 次没能确认插件已重载.*\/reload-plugins.*下次启动时加载新版插件/);
    assert.doesNotMatch(h.statuses.at(-1)!,/claude --resume/,'重载失败不证明原窗口已退出');
    return;
  }
  assert.equal(reloads().at(-1),scenario==='缓存提示'?'force_required':'deferred');
  h.response('reload-plugins',{text:'Reloaded: 1 plugin\n'+cacheWarning});
  await finish('下一次空闲');
  assert.deepEqual(h.commandRuns,[{command:'reload-plugins'},scenario==='缓存提示'?{command:'reload-plugins',args:'--force'}:{command:'reload-plugins'}]);
  assert.equal(reloads().at(-1),'executed');
  assert.equal(lastReport().manual_reload,true);if(leaseProtocol)assert.ok(lastReport().update.lease_id);
  const executedAt=Date.now();
  await finish('又一轮空闲');assert.equal(h.commandRuns.length,2);
  t.mock.timers.tick(executedAt+MOD_RELOAD_SETTLE_MS-Date.now()-1);
  f.broker.pairAnomalies.integration(peer,{mod:true,modRevision:'f'.repeat(16)});
  await h.tick();assert.doesNotMatch(h.statuses.at(-1)??'',/插件已重载|nxbridge update/);
  t.mock.timers.tick(1);
  await h.tick();assert.match(h.statuses.at(-1)!,/插件已重载，但本窗口仍在用旧版；/);
  f.broker.pairAnomalies.integration(peer,{mod:true,modRevision:MOD_REVISION});
  await h.tick();assert.doesNotMatch(h.statuses.at(-1)??'',/插件重载/);
});

test('Claude 原生命令不可用的裸错误和带 SDK 前缀错误均立即停止自动重载',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  for(const reason of ['no command named /reload-plugins in this session','/reload-plugins runs in the attached session']){
    for(const prefix of ['', 'nxbridge: $.command.run: ']){
      const h=await harness();await h.run('session.start',{});
      h.response('status',{paired:true,self:{id:'claude'},integrationIssues:[{code:'mod_stale',peerId:'claude'}],
        integrationAction:{kind:'reload_plugins',outcomes:true,attemptId:'native-command',targetRevision:'new'}});
      h.response('reload-attempt',{recorded:true});
      h.response('reload-plugins',new Error(prefix+reason));
      await h.tick();
      for(const turnId of ['first','next']){
        t.mock.timers.tick(10);
        await h.run('turn.start',{turnId});await h.run('classic.Stop',stopEvent(turnId));await h.run('turn.complete',{turnId});
      }
      assert.equal(h.commandRuns.length,1,prefix+reason);
      assert.equal(h.calls.filter(c=>c.operation==='reload-attempt').at(-1)?.update.kind,'unavailable');
    }
  }
});

test('Mod 状态栏显示可用的后台 Claude 更新提示，缺失时继续显示其他集成问题',async()=>{
  const h=await harness();await h.run('session.start',{});
  const set=(issues:any[],outcome?:unknown)=>h.response('status',{paired:true,self:{id:'claude',state:'ready'},partner:{state:'ready'},
    integrationIssues:issues,integrationReloadOutcome:outcome});
  const first={code:'claude_mod_restart',peerId:'first',human_message:'正在核验第一个后台 Claude 的新连接。'};
  const own={code:'claude_mod_restart',peerId:'claude',human_message:'正在核验本窗口的新连接。'};
  const stale={code:'mod_stale',peerId:'claude'};
  set([first,own,stale]);await h.tick();assert.equal(h.statuses.at(-1),own.human_message);
  set([{...own,human_message:' '},first]);await h.tick();assert.equal(h.statuses.at(-1),first.human_message);
  set([{...own,human_message:' '},{...first,human_message:undefined},stale,{code:'hooks_blocked'}]);
  await h.tick();assert.match(h.statuses.at(-1)!,/hook 执行失败/,'没有新字段的旧状态不能挡住可用提示');
  const pending={kind:'pending',human_message:'协调器给出的新版加载提示。'};
  set([stale],pending);await h.tick();assert.equal(h.statuses.at(-1),pending.human_message);
  const issue={state:'class_mismatch',receiver_class:'bypass'};
  const terminal={kind:'unavailable',human_message:'协调器的重载终态。'};
  for(const [outcome,expected] of [[pending,/模型服务暂时不可用/],[terminal,/重载终态/]] as const){
    h.response('status',{paired:true,self:{id:'claude'},partner:{state:'busy',health:{state:'networkRetrying',
      modelRequest:{state:'retrying',kind:'http',statusCode:503,at:Date.now(),source:'native-log',blocking:true}}},
      permission_guidance:issue,integrationIssues:[stale],integrationReloadOutcome:outcome});
    await h.tick();assert.match(h.statuses.at(-1)!,expected);
  }
  h.response('status',{paired:true,self:{id:'claude'},partner:{state:'needsHuman'},integrationIssues:[stale],
    integrationReloadOutcome:{kind:'unavailable',human_message:'协调器的重载结果。'}});
  await h.tick();assert.match(h.statuses.at(-1)!,/等待人工处理/);
  set([{...own,model_message:'Broker verified the active restart.'}],pending);
  assert.equal((await h.run('tool.call',{tool:'mcp__nxbridge__reload_plugins'})).result,'not scheduled: Broker verified the active restart.');
});

test('Mod 托管后台收到终态时没有已确认的重启阶段，也不会要求用户重开会话',async()=>{
  for(const owner of ['nxbridge','user']){
    const h=await harness();
    for(const operation of ['context-start','register'])h.response(operation,{registered:true,owner});
    await h.run('session.start',{});
    h.response('status',{paired:true,self:{id:'claude'},integrationIssues:[{code:'mod_stale',peerId:'claude'}],
      integrationReloadOutcome:{kind:'unconfirmed_limit',legacy:true,model_message:'Tell the user: reopen this Claude session.'}});
    const {result}=await h.run('tool.call',{tool:'mcp__nxbridge__reload_plugins'});
    if(owner==='nxbridge'){
      assert.match(result,/managed by nxbridge/);assert.doesNotMatch(result,/reopen|resume/i);
    }else assert.match(result,/Tell the user: reopen/);
  }
});

test('Mod 原样呈现旧上下文拒绝，不夹带引用修复或替代发信建议',async()=>{
  const h=await harness();await h.run('session.start',{});
  const model_message='Claude is reconnecting. This call did not run.';
  for(const operation of ['ref-expand','user','answer','create'])
    h.error(operation,{code:'stale_context',message:'原生切换中',model_message,recoverable:true,uncertain:false});
  assert.deepEqual(await h.run('agent.spawn',{prompt:'请展开 nxref:test'}),{deny:model_message});
  for(const tool of ['mcp__nxbridge__ask_user','mcp__nxbridge__answer_question','AskUserQuestion'])
    assert.deepEqual(await h.run('tool.call',{tool,questions:[],request_id:'q',tool_use_id:'old-'+tool}),{deny:model_message});
  assert.equal(h.prompts.length,0);
});

test('Mod 在识别状态协议的后台等待版本动作，手动登记不会绕开后台结算',async()=>{
  const h=await harness();await h.run('session.start',{});
  const stale={paired:true,self:{id:'claude'},integrationIssues:[{code:'mod_stale',peerId:'claude'}],integrationReloadOutcome:{kind:'pending'}};
  h.response('status',stale);
  await h.run('turn.start',{turnId:'scheduled-mod-update'});
  assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__reload_plugins'})).result,/^scheduled/);
  await h.run('classic.Stop',stopEvent('scheduled-mod-update'));await h.run('turn.complete',{turnId:'scheduled-mod-update'});
  assert.deepEqual(h.commandRuns,[]);
  h.response('status',{...stale,integrationAction:{kind:'reload_plugins',outcomes:true,attemptId:'broker-offer',targetRevision:'new'}});
  h.response('reload-attempt',{recorded:true});
  await h.tick();
  assert.deepEqual(h.commandRuns,[{command:'reload-plugins'}]);
  assert.deepEqual(h.calls.filter(c=>c.operation==='reload-attempt').map(c=>c.update.kind),['reserve','executed']);
});

test('空闲压缩后同一轮可以加载不同版本，同版换预约不能重放，也不为此唤醒模型',async()=>{
  const h=await harness();await h.run('session.start',{});
  const offer=(targetRevision:string,attemptId=targetRevision)=>h.response('status',{paired:true,self:{id:'claude'},
    integrationAction:{kind:'reload_plugins',outcomes:true,attemptId,targetRevision}});
  h.response('reload-attempt',{recorded:true});
  offer('first');
  await h.run('session.compact',{trigger:'manual'},async()=>({messages:[]}));
  await h.tick();assert.equal(h.commandRuns.length,0,'压缩本身不能证明空闲');
  await h.run('turn.start',{turnId:'original'});
  await h.run('classic.Stop',stopEvent('original'));
  await h.run('turn.complete',{turnId:'original'});
  assert.equal(h.commandRuns.length,1);
  offer('first','another-attempt');await h.tick();assert.equal(h.commandRuns.length,1);
  offer('second');
  await h.run('session.compact',{trigger:'manual'},async()=>{
    await h.tick();assert.equal(h.commandRuns.length,1,'压缩进行中不重载');
    return{messages:[]};
  });
  await h.tick();await h.tick();
  assert.equal(h.commandRuns.length,2);
  assert.deepEqual(h.calls.filter(c=>c.operation==='reload-attempt'&&c.update.kind==='reserve').map(c=>c.attempt_id),['first','second']);
  assert.equal(h.calls.filter(c=>c.operation==='turn-completed').length,1);
  assert.deepEqual(h.prompts,[]);
});

test('Mod 新版动作到达后，上一版晚归的重载结果不阻止新版重载',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const h=await harness();await h.run('session.start',{});
  const status=(revision:string)=>({paired:true,self:{id:'claude'},partner:{state:'ready'},integrationIssues:[{code:'mod_stale',peerId:'claude'}],
    integrationAction:{kind:'reload_plugins',outcomes:true,attemptId:revision,targetRevision:revision}});
  h.response('status',status('旧动作'));h.response('reload-attempt',{recorded:true});
  await h.tick();
  h.response('reload-plugins',async()=>{
    h.response('status',status('新动作'));
    await h.tick();
    return{text:'Reloaded: 1 plugin'};
  });
  for(const turnId of ['上一轮','下一轮']){
    t.mock.timers.tick(10);
    await h.run('turn.start',{turnId});await h.run('classic.Stop',stopEvent(turnId));await h.run('turn.complete',{turnId});
  }
  assert.deepEqual(h.calls.filter(c=>c.operation==='reload-attempt'&&c.update.kind==='executed').map(c=>c.attempt_id),['旧动作','新动作']);
});

test('Claude 返回原会话后经原生 Stop 和空闲时钟接管，只在下一个有效根上下文提示重发',async t=>{
  const h=await harness(),f=fixture(t),home=f.broker.home,configHome=path.join(temporaryAlias(t),'rotate-context');
  mkdirSync(configHome);
  const native=await processIdentity(process.pid),first='native-rotation-a',second='native-rotation-b',inbox='/tmp/inbox';
  const base=Date.now();let now=base+100;t.mock.method(Date,'now',()=>now);
  const peer=f.store.register(registration('claude',first,{endpoint:{mode:'claude-inbox',address:inbox,epoch:'rotate-context',pid:native.pid,procStart:native.startedAt,configHome}}));
  f.broker.adapters.agy=new AgyAdapter(home,{},async()=>{throw new Error('夹具不得启动原生后台');});
  f.broker.installRoomSupport();f.store.pair(peer.id,f.x.id);
  const request:ModExecution['request']=async<T>(method:string,params:unknown)=>f.broker.dispatch(method,params) as Promise<T>;
  const execution:ModExecution={home,configHome,identity:{record:{sessionId:first,cwd:peer.cwd,procStart:native.startedAt},pid:native.pid,native},request};
  const classicStart=(sessionId:string)=>hook('claude',{hook_event_name:'SessionStart',session_id:sessionId,source:'resume'},()=>{},
    {home,startedAt:now,claude:{identity:{...execution.identity,record:{...execution.identity.record,sessionId}},address:inbox,configHome},call:request});
  const installProof=async(sessionId:string)=>{
    execution.identity.record.sessionId=sessionId;
    const authority=await composerAuthority(f.broker,{host:'claude',sessionId,callId:'rotate-'+sessionId});
    h.response('control-open',{credential:authority.composer_credential,composer:true});
    return authority.actor;
  };
  await installProof(first);
  h.session(first);
  h.response('monitor',{notices:[]});
  h.response('session-model','claude-sonnet-4-6');
  const runProcess=h.$.process.run;
  h.$.process.run=async(...args)=>{
    try{return await runProcess(...args);}catch(error){return{exitCode:1,stderr:errorLine(error)};}
  };
  for(const op of ['context-start','register','status','status-human','state','turn-stop-check','turn-completed','context-recovery-check','send'])
    h.response(op,(input:unknown)=>executeMod(input,execution));
  await h.run('session.start',{});
  const initial=f.store.bindings.current(peer.id)!;
  now=base+200;assert.equal(f.store.endBoundContext(initial,'switch',now),true);
  now=base+210;await classicStart(second);await installProof(second);h.session(second);await h.snapshot();
  const intermediate=f.store.bindings.current(peer.id)!;
  assert.equal(intermediate.sessionId,second);
  now=base+300;h.session(first);
  const control=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);
  const returning=await control.captureContext(h.$);
  now=base+310;assert.equal(f.store.endBoundContext(intermediate,'switch',now),true);
  now+=120_010;await classicStart(first);const current=await installProof(first);
  const attempt=()=>h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'只在模型明确重发时入队',tool_use_id:'native-refusal'});
  now+=10;await h.run('turn.start',{turnId:'return-to-a'});
  const refused=await attempt();
  assert.equal(refused.result.message,'This call did not run. nxbridge tries to reconnect after a clean turn ends. Resend only after reconnection if still needed.');
  assert.equal(f.store.messageByCall(peer.id,first+':native-refusal'),undefined);
  await h.tick();assert.equal(h.calls.some(call=>call.operation==='context-recovery-check'),false);
  const userText='本窗口的连接尚未恢复。Claude 正常结束一轮后，nxbridge 会在确认空闲时尝试重连。消息保留原状态。';
  assert.deepEqual(await h.run('command.run',{command:'nxbridge',args:''}),{text:userText});
  await h.run('classic.Stop',{...stopEvent('return-to-a'),session_id:first});
  now+=10;await h.run('turn.complete',{turnId:'return-to-a'});
  h.error('status',{code:'stale_context',message:'隔离夹具模拟缺少恢复证据',user_text:'这次无法核验会话。'});
  await h.tick();assert.equal(h.calls.some(call=>call.operation==='context-recovery-check'),false);
  assert.equal(h.statuses.at(-1),'这次无法核验会话。');
  h.error('status',undefined);
  now+=10;await h.tick();
  assert.equal((await h.snapshot()).self.id,peer.id);
  const recovered=h.calls.findLast(call=>call.operation==='context-start'&&call.recovery_boundary);
  assert.deepEqual(recovered.binding,current.binding);
  assert.ok(recovered.boundary_started_at>base+300);
  assert.equal(h.calls.find(call=>call.operation==='send')?.boundary_started_at,base+300);
  await assert.rejects(control.call(h.$,'state',{context:returning,state:'busy'}),{code:'stale_context'});
  assert.equal(f.store.messageByCall(peer.id,first+':native-refusal'),undefined);
  const note='nxbridge: connection restored; calls refused in the previous turn did not run — resend them if still needed.';
  assert.equal(h.prompts.length,0,'恢复不能创建模型轮次');
  const submit=(drop=false)=>h.run('prompt.submit',{text:'自然发生的下一次输入',origin:{kind:'composer'}},
    async(input:any)=>drop?{drop:'宿主丢弃',context:input.context}:{text:input.text,context:input.context});
  assert.ok((await submit(true)).context.includes(note));
  assert.ok((await submit()).context.includes(note));
  assert.equal((await submit()).context?.includes(note)??false,false);
  const sent=await attempt();
  assert.equal(sent.result.success,true);
  assert.ok(f.store.messageByCall(peer.id,first+':native-refusal'));
});

for(const mode of ['nxbridge','user','root','child','end','late-end','lost-reply','root-before-adoption','prompt-inflight','old-needs-human','new-needs-human','background-workflow','background-subagent'] as const)
test('Claude 核验空闲后以新的本地上下文登记：'+mode,async t=>{
  const h=await harness(),f=fixture(t),home=f.broker.home,configHome=path.join(temporaryAlias(t),'recover-context');
  let taskStatus='running';
  if(mode==='background-subagent')h.$.agent.list=async()=>[{id:'child',kind:'local_agent',taskStatus}];

  mkdirSync(configHome);
  const native=await processIdentity(process.pid),sessionId='recover-context-'+mode,inbox='/tmp/inbox';
  h.session(sessionId);
  f.broker.adapters.agy=new AgyAdapter(home,{},async()=>{throw new Error('夹具不得启动原生后台');});
  f.broker.installRoomSupport();
  const base=Date.now();let now=base+100;t.mock.method(Date,'now',()=>now);
  const peer=f.store.register(registration('claude',sessionId,{endpoint:{mode:'claude-inbox',address:inbox,epoch:'recover-context',pid:native.pid,procStart:native.startedAt,configHome}}));
  f.store.updatePeer(peer.id,{owner:mode==='user'?'user':'nxbridge'});f.store.pair(peer.id,f.x.id);
  const original=f.store.bindings.current(peer.id)!,authority=await composerAuthority(f.broker,{host:'claude',sessionId,callId:'recover-context'});
  const record={sessionId,cwd:peer.cwd,procStart:native.startedAt};
  const request:ModExecution['request']=async<T>(method:string,params:unknown)=>f.broker.dispatch(method,params) as Promise<T>;
  const execution:ModExecution={home,configHome,identity:{record,pid:native.pid,native},request};
  const execute=(input:any)=>executeMod(input,execution);
  h.response('session-model','claude-sonnet-4-6');
  h.response('control-open',{credential:authority.composer_credential,composer:true});
  for(const operation of ['register','status','state','turn-stop-check','turn-completed','observe'])h.response(operation,execute);
  const classicStart=(at:number)=>hook('claude',{hook_event_name:'SessionStart',session_id:sessionId,source:'resume'},()=>{},
    {home,startedAt:at,claude:{identity:execution.identity,address:inbox,configHome},call:request});
  const stageEnd=()=>f.broker.dispatch('context.end',{actor:authority.actor,reason:'switch'});
  h.response('context-end',stageEnd);
  let resumeBoundary:(()=>void)|undefined,startingBoundary:Promise<unknown>|undefined;
  let resumePrompt:(()=>void)|undefined,promptSubmitting:Promise<unknown>|undefined;
  h.response('context-recovery-check',async(input:any)=>{
    const result=await execute(input) as {binding?:unknown};
    if(result.binding&&!startingBoundary&&['root','child','end'].includes(mode)){
      const nativeId=h.$.session.id;
      const waitForNative=new Promise<void>(resolve=>{resumeBoundary=resolve;});
      h.$.session.id=async()=>{h.$.session.id=nativeId;await waitForNative;return nativeId();};
      startingBoundary=mode==='end'?h.run('session.end',{sessionId,reason:'resume'}):
        h.run('turn.start',{turnId:'concurrent-native-turn',...(mode==='child'?{agentId:'child'}:{})});
    }
    return result;
  });
  let first=true,interrupted=false;
  h.response('context-start',async(input:any)=>{
    if(first){
      first=false;assert.equal(input.boundary_started_at,base+200);
      now=base+300;assert.deepEqual(await stageEnd(),{ended:true});
      now=base+330;await classicStart(base+320);
    }else if(input.recovery_boundary&&!interrupted){
      interrupted=true;
      if(mode==='late-end'){

        assert.equal(f.store.endBoundContext(f.store.bindings.current(peer.id)!,'switch',base+415),true);
      }
      if(mode==='lost-reply'){
        await execute(input);throw new Error('登记应答丢失');
      }
      if(mode==='root-before-adoption'){
        const value=await execute(input),nativeId=h.$.session.id;
        h.$.session.id=()=>{
          h.$.session.id=nativeId;
          const session=nativeId();

          void session.then(()=>queueMicrotask(()=>{
            startingBoundary=h.run('turn.start',{turnId:'concurrent-native-turn'});
          }));
          return session;
        };
        return value;
      }
    }
    return execute(input);
  });
  now=base+200;await h.run('session.start',{});
  const firstBoundary=f.store.bindings.current(peer.id)!;
  assert.equal(firstBoundary.key,original.key);
  assert.equal(firstBoundary.epoch,original.epoch);
  assert.equal(firstBoundary.contextEndAt,base+300);
  assert.equal(firstBoundary.contextRecoveryStartedAt,base+320);
  assert.equal(firstBoundary.transitioning,false);
  await assert.rejects(h.snapshot(),{code:'stale_context'});
  await h.tick();assert.equal(h.calls.some(c=>c.operation==='context-recovery-check'),false);
  const pair=f.store.pairFor(peer.id)!,wake=f.store.accept(pair,f.x,'经典入口重新登记后唤醒','recovery-wake');
  await f.broker.pump();
  assert.ok(f.claude.delivered.some(message=>message.id===wake.id));
  if(mode==='old-needs-human')await f.broker.dispatch('peer.state',{actor:authority.actor,state:'needsHuman'});
  now=base+400;await h.run('turn.start',{turnId:'native-recovery-turn'});
  await h.tick();assert.equal(h.calls.some(c=>c.operation==='context-recovery-check'),false);
  assert.equal(h.statuses.at(-1),'本窗口的连接尚未恢复。Claude 正常结束一轮后，nxbridge 会在确认空闲时尝试重连。消息保留原状态。');
  const background_tasks=mode==='nxbridge'?[{id:'shell-job',type:'shell',status:'running',description:'独立任务'}]:
    mode==='background-workflow'?[{id:'workflow',type:'workflow',status:'pending',description:'后台工作流'}]:
    mode==='background-subagent'?[{id:'child',type:'subagent',status:'running',description:'后台子代理'}]:[];
  await h.run('classic.Stop',{...stopEvent('native-recovery-prompt'),session_id:sessionId,background_tasks});
  now=base+410;await h.run('turn.complete',{turnId:'native-recovery-turn'});
  now=base+420;
  if(mode==='new-needs-human')await f.broker.dispatch('peer.state',{actor:authority.actor,state:'needsHuman'});
  if(mode==='prompt-inflight'){
    let entered!:()=>void;
    const ready=new Promise<void>(resolve=>{entered=resolve;}),pending=new Promise<void>(resolve=>{resumePrompt=resolve;});
    promptSubmitting=h.run('prompt.submit',{text:'下一轮本人输入',origin:{kind:'composer'}},async()=>{entered();await pending;return{drop:'隔离夹具取消输入'};});
    await ready;
  }
  try{await h.tick();}finally{resumeBoundary?.();await startingBoundary;resumePrompt?.();await promptSubmitting;}
  if(mode==='background-workflow'){
    assert.match(h.statuses.at(-1)!,/恢复本窗口的连接.*等后台工作流结束/);
    assert.equal(h.calls.filter(c=>c.operation==='context-recovery-check').at(-1)?.blocker,'workflow');
    assert.equal(h.calls.some(c=>c.operation==='context-start'&&c.recovery_boundary),false);
  }
  if(mode==='background-subagent'){
    assert.match(h.statuses.at(-1)!,/恢复本窗口的连接.*后台子代理/);
    const count=h.calls.filter(c=>c.operation==='context-recovery-check').length;
    assert.equal(count,1);
    await h.tick();assert.equal(h.calls.filter(c=>c.operation==='context-recovery-check').length,count,'继续等同一个子代理时不启动新的检查进程');
    assert.equal(h.calls.some(c=>c.operation==='context-start'&&c.recovery_boundary),false);
    await assert.rejects(h.snapshot(),{code:'stale_context'});
    taskStatus='completed';await h.tick();
  }
  if(!['nxbridge','user','old-needs-human','background-subagent'].includes(mode)){
    await assert.rejects(h.snapshot(),{code:'stale_context'});
    if(mode==='new-needs-human')await f.broker.dispatch('peer.state',{actor:authority.actor,state:'ready'});
    if(mode==='end'||mode==='late-end'){
      assert.equal(f.store.bindings.current(peer.id)?.transitioning,true,'没有后继启动时不得接管');
      now=base+430;await classicStart(now);
    }
    now=base+440;
    const rootAlreadyStarted=mode==='root'||mode==='root-before-adoption';
    const turnId=rootAlreadyStarted?'concurrent-native-turn':'next-native-turn';
    if(mode==='child')await h.run('turn.complete',{agentId:'child',turnId:'concurrent-native-turn'});
    if(!rootAlreadyStarted)await h.run('turn.start',{turnId});
    await h.run('classic.Stop',{...stopEvent('next-native-recovery'),session_id:sessionId});
    now=base+450;await h.run('turn.complete',{turnId});
    now=base+460;await h.tick();
  }
  assert.deepEqual(h.commandRuns,[],'同文件的原生插件重载不会产生新的登记对象');
  if(mode==='nxbridge')assert.equal(h.calls.some(c=>c.operation==='turn-completed'),false,'独立任务不影响局部重新登记，仍阻止本轮结算');
  assert.equal((await h.snapshot()).self.id,peer.id);
  assert.equal(f.store.bindings.current(peer.id)?.transitioning,false);
  if(mode==='old-needs-human')assert.equal(f.store.peer(peer.id).state,'ready','已完成的原生轮次应清理更早的等待本人状态');
  const stale=h.calls.find(c=>c.operation==='context-start'&&c.boundary_started_at===base+200)!;
  await assert.rejects(execute({...stale,operation:'state',state:'busy'}),{code:'stale_context'});
  const fresh=h.calls.findLast(c=>c.operation==='context-start'&&c.recovery_boundary)!;
  assert.deepEqual(fresh.binding,authority.actor.binding);
  assert.ok(fresh.boundary_started_at>stale.boundary_started_at);
  const current=h.calls.findLast(c=>c.operation==='status'&&c.contextStart===false&&c.binding?.epoch===original.epoch)!;
  const incoming=f.store.accept(pair,f.x,'重新登记后到达的来信','recovery-incoming');
  await execute({...current,operation:'observe',message_id:incoming.id,state:'contextObserved'});
  assert.equal(f.store.message(incoming.id).state,'contextObserved');
  await execute({...current,operation:'send',callId:'recovery-reply',message:'重新登记后正常回复',in_reply_to:incoming.id});
  assert.equal(f.store.messageByCall(peer.id,sessionId+':recovery-reply')?.inReplyTo,incoming.id);
  assert.notEqual(f.store.message(wake.id).state,'contextObserved','不能把恢复前未经核验的原文补报为已读');
});

test('托管 Claude 的会话核对只在当前租约和静默期后的相关状态页提示',async t=>{
  const {broker,store,x}=fixture(t),sessionId='legacy-managed-claude',home=broker.home,native=await processIdentity(process.pid);
  broker.adapters.agy=new AgyAdapter(home,{},async()=>{throw new Error('隔离夹具不启动 AGY');});broker.installRoomSupport();
  const endpoint={mode:'claude-inbox' as const,address:'/tmp/legacy-managed-claude',epoch:'managed-claude',pid:native.pid,procStart:native.startedAt,configHome:home};
  const peer=store.register(registration('claude',sessionId,{name:'隔离后台',endpoint}));
  store.updatePeer(peer.id,{owner:'nxbridge'});
  const nativeBinding=store.bindings.current(peer.id)!,{contextStartFloorAt:_floor,...legacy}=nativeBinding;
  const boundary=Date.now();store.bindings.save({...legacy,lifecycleBoundaryAt:boundary});
  const actor={host:'claude' as const,sessionId,callId:'legacy-managed',binding:{key:legacy.key,epoch:legacy.epoch}};
  const proof=await composerAuthority(broker,actor);
  const registrationInput={...registration('claude',sessionId,{endpoint:{...endpoint,modRevision:MOD_REVISION}}),contextStart:true,boundaryStartedAt:boundary-1,
    mod_operation:'status',contextRecoveryCredential:proof.composer_credential};
  const line='nxbridge 暂时确认不了后台 Claude「隔离后台」现在用的是哪个会话，正在自动核对，消息都留着。';
  const pair=store.pair(peer.id,x.id),partner={host:'codex' as const,sessionId:x.sessionId!,callId:'partner-status'};
  const pairStep='nxbridge unpair --member '+peer.id,roomStep='nxbridge room leave --room '+pair.id+' --member '+peer.id;
  const realNow=Date.now;
  let elapsed=0;
  t.mock.method(Date,'now',()=>realNow()+elapsed);
  const verify=async(step:string)=>{
    await assert.rejects(broker.dispatch('register',registrationInput),{code:'stale_context',user_text:line});
    const status=async()=>formatStatus(await broker.dispatch('status',{actor:partner}));
    const global=async()=>formatGlobalStatus(await broker.dispatch('status',{}));
    assert.ok(!(await status()).includes(step));
    assert.ok(!(await global()).includes(step));
    elapsed=QUIET_MS;
    try{
      for(const view of [await status(),await global()]){
        assert.ok(view.includes(step),view);
        assert.ok(!view.includes(sessionId));
      }
    }finally{elapsed=0;}
  };
  await verify(pairStep);
  const other=store.register(registration('codex','separate-member'));
  elapsed=QUIET_MS;
  assert.ok(!formatStatus(await broker.dispatch('status',{actor:{host:'codex',sessionId:other.sessionId,callId:'separate'}})).includes(pairStep));
  elapsed=0;
  store.rooms.promotePair(pair.id,other.id,store.rooms.room(pair.id)!.revision);
  await verify(roomStep);
  await broker.dispatch('register',{...registrationInput,boundaryStartedAt:Date.now()});
  elapsed=QUIET_MS;
  assert.ok(!formatGlobalStatus(await broker.dispatch('status',{})).includes(roomStep));
});

test('共用 daemon 的窗口可能已关：取件提示带上重新打开同一会话的命令，等待人工也不指向 nxbridge open codex',async()=>{
  const h=await harness();await h.run('session.start',{});
  const wait={state:'waiting_native_input',host:'codex',member_id:'x',session_id:'thread-1',name:'旧会话',pending:1,resume_command:'codex resume thread-1',message:'saved'};
  h.response('send',{status:'waiting_native_input',message_id:'m1',message:'saved',delivery_wait:wait});
  const sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'r1'});
  assert.match(sent.result.message,/nxbridge pickup.*if that window is closed, user first runs "codex resume thread-1".*do not resend/);
  assert.equal(sent.result.display,'消息已保存但未送达：到 Codex 窗口「旧会话」输入 nxbridge pickup 即可取件（窗口已关的话，先在项目目录的终端运行 codex resume thread-1 重新打开）');
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready',delivery_mode:'daemon-pull',delivery_wait:wait},integrationIssues:[]});await h.tick();
  assert.match(h.statuses.at(-1)!,/nxbridge pickup 即可取件（窗口已关的话，先在项目目录的终端运行 codex resume thread-1 重新打开）$/);
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'needsHuman',delivery_mode:'daemon-pull',delivery_wait:{...wait,state:'needs_human'}},integrationIssues:[]});await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 窗口「旧会话」在等你处理（如需批准操作；窗口已关的话在项目目录的终端运行 codex resume thread-1 重新打开那个会话，不会自动批准）');
  assert.doesNotMatch(h.statuses.at(-1)!,/nxbridge open codex/);
});

test('Mod 共用 daemon 只拉不推：发送结果和状态栏点名窗口、明说未送达，忙时说明下次交互取件',async()=>{
  const h=await harness();await h.run('session.start',{});
  const wait={state:'waiting_native_input',host:'codex',member_id:'x',session_id:'thread-1',name:'旧会话',pending:2,message:'not delivered'};
  h.response('send',{status:'waiting_native_input',delivery_state:'accepted',read_confirmed:false,message_id:'m1',message:'saved',delivery_wait:wait});
  const idle=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'d1'});
  assert.equal(idle.result.success,true);assert.match(idle.result.message,/NOT delivered.*"旧会话".*thread-1.*user types.*tell user.*nxbridge pickup.*do not resend.*m1/);
  assert.equal(idle.result.display,'消息已保存但未送达：到 Codex 窗口「旧会话」输入 nxbridge pickup 即可取件');
  h.response('send',{status:'waiting_native_interaction',message_id:'m2',delivery_wait:{...wait,state:'waiting_native_interaction'}});
  const busy=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'d2'});
  assert.match(busy.result.display,/Codex 窗口「旧会话」正在工作，下次调用工具或这一轮结束时会取走，不需要你操作/);

  h.response('send',{status:'queued',message_id:'m3',message:'saved',delivery_wait:{...wait,state:'context_changing',reason:'native_context_changed',pending:1}});
  const changed=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'d3'});
  assert.equal(changed.result.success,true);assert.match(changed.result.message,/NOT delivered.*newer conversation.*"旧会话".*thread-1.*nxbridge pair.*do not resend.*m3/);
  assert.equal(changed.result.display,'消息已保存但未送达：这个项目开了新的 Codex 对话，原会话「旧会话」暂不唤醒');
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready',delivery_mode:'daemon-pull',delivery_wait:{...wait,state:'context_changing',reason:'native_context_changed',pending:1}},integrationIssues:[]});await h.tick();
  assert.match(h.statuses.at(-1)!,/有 1 条消息还没送到 Codex 会话「旧会话」.*新的 Codex 对话.*nxbridge pair/);

  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready',delivery_mode:'daemon-pull',delivery_wait:{...wait,state:'context_changing',pending:1}},integrationIssues:[]});await h.tick();
  assert.equal(h.statuses.at(-1),'有 1 条消息在等 Codex 会话「旧会话」完成上下文核验后取件');
  h.response('send',{status:'queued',message_id:'m4',message:'saved',delivery_wait:{...wait,state:'context_changing',pending:1}});
  const verifying=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'d4'});
  assert.doesNotMatch(verifying.result.display,/新的 Codex 对话/);
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready',delivery_mode:'daemon-pull',delivery_wait:wait},integrationIssues:[{code:'contract_inactive',peerId:'x'}]});await h.tick();
  assert.equal(h.statuses.at(-1),'有 2 条消息还没送到 Codex 窗口「旧会话」：这个会话现在不能自动唤醒，到那个窗口输入 nxbridge pickup 即可取件');
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready',delivery_mode:'daemon-pull',delivery_wait:{...wait,pending:0}},integrationIssues:[]});await h.tick();
  assert.equal(h.statuses.at(-1),undefined);
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'needsHuman',delivery_wait:{...wait,state:'needs_human',pending:0}},integrationIssues:[]});await h.tick();
  assert.match(h.statuses.at(-1)!,/Codex 窗口「旧会话」在等你处理.*重新打开那个会话.*不会自动批准/);
});

test('Mod 时钟独立通知空闲根，保留系统标签，去重重试回执并诚实显示宿主拒绝',async()=>{
  const h=await harness({deferPrompts:true});await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'notice-1',wake:true,message:'broker endpoint unavailable'}]});await h.tick();
  assert.equal(h.prompts.length,0);await h.consumePrompt();
  assert.equal(h.prompts.length,1);assert.match(h.prompts[0].text,/system_notice source=runtime_monitor notice_id=notice-1/);assert.equal(h.prompts[0].agentId,undefined);
  assert.equal(h.calls.find(c=>c.operation==='monitor-ack').state,'submitted');
  await h.tick();assert.equal(h.prompts.length,1);
  h.response('monitor',{notices:[{id:'notice-2',wake:true,message:'new incident'}]});h.response('prompt',{drop:'policy denied'});await h.tick();
  await h.consumePrompt();
  assert.equal(h.calls.filter(c=>c.operation==='monitor-ack').at(-1).state,'denied');assert.match(h.statuses.at(-1)!,/通知被宿主策略拒绝.*policy denied/);
  h.response('monitor',{});await h.tick();assert.match(h.statuses.at(-1)!,/通知被宿主策略拒绝/);
  h.response('monitor',{notices:[]});await h.tick();assert.doesNotMatch(h.statuses.at(-1)??'',/通知被宿主策略拒绝/);
});

test('Mod 重新加载后尚未观测到权限模式时，运行时通知等观测到模式再送，不报失败、不丢弃、不反复启动入队进程',async()=>{
  const h=await harness({deferPrompts:true});await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'notice-wait',wake:true,message:'broker endpoint unavailable'}]});
  h.error('monitor-enqueue',{code:'permission_unknown',message:'尚未获得发送方实际权限类别，不能猜测 Claude 入站权限。'});
  await h.tick();await h.tick();
  assert.equal(h.calls.filter(c=>c.operation==='monitor-enqueue').length,1);
  assert.ok(!h.statuses.some(text=>/运行时通知/.test(text??'')));

  await h.run('classic.UserPromptSubmit',{session_id:'session'},async(e:any)=>e);await h.tick();await h.tick();
  await new Promise(resolve=>setTimeout(resolve,2));
  await h.run('classic.UserPromptSubmit',{session_id:'session',permission_mode:'futureMode'},async(e:any)=>e);await h.tick();await h.tick();
  assert.equal(h.calls.filter(c=>c.operation==='monitor-enqueue').length,2);
  h.error('monitor-enqueue',undefined);await new Promise(resolve=>setTimeout(resolve,2));await h.run('classic.UserPromptSubmit',{session_id:'session',permission_mode:'bypassPermissions'},async(e:any)=>e);
  await h.tick();assert.equal(h.calls.filter(c=>c.operation==='monitor-enqueue').length,3);await h.consumePrompt();
  assert.match(h.prompts.at(-1).text,/notice_id=notice-wait/);assert.equal(h.calls.filter(c=>c.operation==='monitor-ack').at(-1).state,'submitted');
});

test('Mod 发信显示已持久化但投递受阻，unknown 不显示成功或引导重发',async()=>{
  const h=await harness();
  for(const status of ['blocked','unknown','unverified','paused','held','refused','expired']){
    h.response('send',{message_id:'saved',status,delivery_state:status==='blocked'?'accepted':status,message:status==='unknown'?'submission outcome unknown; NEVER automatically replayed':'saved; delivery '+status});
    const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'任务',tool_use_id:'send-'+status});
    assert.equal(result.result.success,false);assert.match(result.result.message,/persisted=true/);assert.match(result.result.message,/do not resend/);
  }
  for(const [status,message,display]of[['queued','handed to nxbridge; it delivers + reports problems itself (routine, not user news)','消息已保存并排队，未确认已读'],['observed','native context/reply evidence confirmed','已确认原生上下文或回信']]){
    h.response('send',{message_id:'saved',status,message});const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'任务',tool_use_id:'truth-'+status});
    assert.equal(result.result.success,true);assert.equal(result.result.message,message+'; message_id=saved');assert.equal(result.result.display,display);
  }
});

test('Mod 发信提示置于投递结果之后，Agent 提示只附结果上下文，传递原文和原生轮次',async()=>{
  const h=await harness();await h.run('turn.start',{turnId:'native-turn'});
  h.response('send',{message_id:'saved',status:'blocked',delivery_state:'accepted',message:'saved; delivery blocked',tip:'nxbridge tip: mechanical suspicion'});
  const body='正文'.repeat(1200),sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:body,tool_use_id:'long'});
  assert.match(sent.result.message,/^saved; delivery blocked[^\n]*\nnxbridge tip:/);assert.equal(sent.result.success,false);
  assert.equal(h.calls.at(-1).message,body);assert.equal(h.calls.at(-1).turnId,'native-turn');
  h.response('tip-agent',{tip:'nxbridge tip: nxref:agent:finished'});
  const native={ref:42,result:{agentId:'new'},context:['原生结果上下文']},original={tool:'Agent',prompt:body,model:'haiku',effort:'high',tool_use_id:'agent'};
  const result=await h.run('tool.call',original,async(input:any)=>{assert.deepEqual(input,original);return native;});
  assert.equal(result.ref,42);assert.equal(result.result,native.result);assert.deepEqual(result.context,['原生结果上下文','nxbridge tip: nxref:agent:finished']);
  assert.equal(h.calls.at(-1).text,body);assert.equal(h.calls.at(-1).turnId,'native-turn');
  h.error('tip-agent',{message:'建议不可用'});assert.equal(await h.run('tool.call',original,async()=>native),native);
});

test('Mod 只接管搭档发信，使用宿主 tool_use_id，失败不再执行原生发送',async()=>{
  const h=await harness();let native=0;const next=async()=>{native++;return{native:true};};
  assert.deepEqual(await h.run('tool.call',{tool:'SendMessage',to:'another',message:'A'},next),{native:true});
  const sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'B',tool_use_id:'call-42',agentId:'child'},next);
  assert.equal(sent.result.success,true);assert.equal(h.calls[0].callId,'call-42');assert.deepEqual(h.calls[0].agents.map((agent:any)=>agent.id),['child']);
  assert.match(sent.result.message,/message_id=saved-message$/);assert.doesNotMatch(sent.result.message,/status=|undefined/);
  h.fail();const failed=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'C',tool_use_id:'call-43'},next);
  assert.equal(failed.result.success,false);assert.equal(native,1);
  assert.equal(failed.result.display,'发送结果未确认：消息可能已经送出，不会自动重发。');
  h.fail({code:'ref_missing',model_message:'nxref not found'});
  assert.equal((await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'D'},next)).result.display,'未发送');
});

test('Mod 发信自动关联本对话最新进入上下文的搭档消息，子代理和新对话不沿用',async()=>{
  const h=await harness(),next=async()=>({native:true});
  await h.run('session.start',{});
  const append=(id:string)=>h.run('session.append',{origin:{kind:'peer'}},async()=>({message:{role:'user',content:[{type:'text',text:`[nxbridge message_id=${id}]正文`}]}}));
  const send=async(extra:any={})=>{await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id:'s'+Math.random(),...extra},next);return h.calls.filter(c=>c.operation==='send').at(-1);};
  assert.equal((await send()).auto_reply_to,undefined);
  await append('aaaa-0001');assert.equal((await send()).auto_reply_to,'aaaa-0001');
  assert.equal((await send()).auto_reply_to,undefined);
  await append('bbbb-0002');await append('cccc-0003');assert.equal((await send()).auto_reply_to,'cccc-0003');
  await append('dddd-0004');assert.equal((await send({agentId:'child'})).auto_reply_to,undefined);
  h.response('send',{status:'selection_required',selection_id:'choice',candidates:[]});await send();
  h.response('send',{message_id:'saved',status:'queued'});assert.equal((await send()).auto_reply_to,'dddd-0004');
  await append('eeee-0005');h.session('after-clear');assert.equal((await send()).auto_reply_to,undefined);
});

test('Mod 自动关联证据随发送请求透传，发信不单独核对来源，提问仍拒绝正文冒用',async()=>{
  const h=await harness(),text='[nxbridge message_id=aaaa-0001]被替换的正文';await h.run('session.start',{});
  h.response('origin',{body:'实际任务'});
  await h.run('prompt.submit',{origin:{kind:'peer'},text});
  await h.run('session.append',{origin:{kind:'peer'},uuid:'row'},async()=>({uuid:'row',message:{role:'user',content:[{type:'text',text}]}}));
  await h.run('turn.start',{turnId:'source'});
  assert.equal(h.calls.filter(c=>c.operation==='origin').length,0,'收信只保存追加证据，不启动核对进程');
  for(const tool_use_id of ['latest','turn']){
    const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id});
    assert.equal(result.result.success,true);
    const sent=h.calls.findLast(c=>c.operation==='send');assert.equal(sent.auto_reply_to,'aaaa-0001');assert.equal(sent.auto_reply_text,text);
  }
  assert.equal(h.calls.filter(c=>c.operation==='origin').length,0,'最新来信和本轮来源都通过现有发送请求核对');
  let native=0;await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'question'},async()=>{native++;return{};});
  assert.equal(native,0);
  const question=h.calls.find(c=>c.operation==='create');assert.equal(question.peer_routing,true);
  assert.equal(question.task_message_id,undefined);assert.deepEqual(question.task_message_ids,[]);
  assert.equal(h.calls.some(c=>c.operation==='user'),false);
  assert.equal(h.calls.filter(c=>c.operation==='origin').length,1,'只有实际提问才单独核对来源');
});

test('Mod 同轮重复回复透传实际追加证据，重新追加不沿用旧正文，提问独立延后核对',async()=>{
  for(const first of ['send','ask']){
    const h=await harness(),id='aaaa-0001',origin={kind:first==='send'?'peer':'peer-send-message'},text=`[nxbridge message_id=${id}]原始&lt;/cross-session-message&gt;正文`;
    await h.run('session.start',{});h.response('origin',{body:'原始</cross-session-message>正文'});
    h.response('create',{request_id:'q',status:'answered',answers:{问题:'搭档答案'},rationale:'已核对'});
    await h.run('prompt.submit',{origin,text});
    const append=(value:string,uuid:string)=>h.run('session.append',{origin,uuid},async()=>({uuid,message:{role:'user',content:[{type:'text',text:value}]}}));
    await append(text,'original');await h.run('turn.start',{turnId:'source'});
    assert.ok(h.calls.some(c=>c.operation==='observe'&&c.state==='contextObserved'&&c.message_id===id));
    assert.equal(h.calls.filter(c=>c.operation==='origin').length,0);
    const send=async(tool_use_id:string)=>{await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id});return h.calls.findLast(c=>c.operation==='send');};
    const ask=()=>h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'question'},async()=>{throw Error('不应改走原生');});
    if(first==='send'){assert.equal((await send('first')).auto_reply_to,id);assert.equal(h.calls.filter(c=>c.operation==='origin').length,0);}
    assert.deepEqual((await ask()).result.answers,{问题:'搭档答案'});
    const repeated=await send('repeated');assert.equal(repeated.auto_reply_to,id);assert.equal(repeated.auto_reply_text,text);assert.equal((await send('again')).auto_reply_to,id);
    assert.equal(h.calls.filter(c=>c.operation==='origin').length,1);
    await append(`[nxbridge message_id=${id}]替换后的正文`,'replacement');
    const replacement=await send('replacement');assert.equal(replacement.auto_reply_to,id);assert.equal(replacement.auto_reply_text,`[nxbridge message_id=${id}]替换后的正文`);
    assert.equal((await send('replacement-again')).auto_reply_text,replacement.auto_reply_text);
    assert.equal(h.calls.filter(c=>c.operation==='origin').length,1,'追加后发信仍不启动核对进程');
    let native=0;await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'replacement-question'},async()=>{native++;return{};});assert.equal(native,0);
    assert.equal(h.calls.filter(c=>c.operation==='origin').length,2,'同编号的新追加不能继承旧正文的证明');
    await h.run('prompt.submit',{origin:{kind:'composer'},text:'用户新任务'});await h.run('turn.start',{turnId:'human'});
    assert.equal((await send('human')).auto_reply_to,undefined);
  }
});

test('Mod 发信不等待另一次提问正在进行的来源核对',async()=>{
  const h=await harness(),text='[nxbridge message_id=aaaa-0001]实际任务';await h.run('session.start',{});
  await h.run('prompt.submit',{origin:{kind:'peer'},text});
  await h.run('session.append',{origin:{kind:'peer'},uuid:'row'},async()=>({uuid:'row',message:{role:'user',content:[{type:'text',text}]}}));
  await h.run('turn.start',{turnId:'source'});
  let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
  h.response('origin',async()=>{entered();await gate;return{body:'实际任务'};});
  h.response('create',{request_id:'q',status:'answered',answers:{问题:'搭档答案'},rationale:'已核对'});
  const asking=h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'ask'},async()=>{throw Error('不应改走原生');});
  await started;
  const sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id:'send'});
  assert.equal(h.calls.filter(c=>c.operation==='origin').length,1);release();
  const asked=await asking;
  assert.equal(sent.result.success,true);assert.deepEqual(asked.result.answers,{问题:'搭档答案'});
  assert.equal(h.calls.findLast(c=>c.operation==='send').auto_reply_to,'aaaa-0001');
  assert.equal(h.calls.filter(c=>c.operation==='origin').length,1);
});

test('Mod 发送等待期间切换会话后不继续旧配对选择，新会话不继承来源',async()=>{
  for(const receipt of [{status:'selection_required',selection_id:'old-choice',candidates:[]},
    {message_id:'old-saved'},{status:'sent',persisted:true,message_id:'room-saved',model_text:'旧房间回执'}]){
    const h=await harness(),text='[nxbridge message_id=aaaa-0001]实际任务';await h.run('session.start',{});
    await h.run('prompt.submit',{origin:{kind:'peer'},text});
    await h.run('session.append',{origin:{kind:'peer'},uuid:'row'},async()=>({uuid:'row',message:{role:'user',content:[{type:'text',text}]}}));
    await h.run('turn.start',{turnId:'source'});
    h.response('send',async()=>{h.session('fresh');return receipt;});
    const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'旧回复',tool_use_id:'old'});
    assert.equal(result.result.success,!!receipt.message_id);assert.match(result.result.message,/previous conversation/);
    if(receipt.message_id)assert.ok(result.result.message.includes(receipt.message_id));
    assert.equal(h.calls.find(c=>c.operation==='send').sessionId,'session');assert.equal(h.calls.filter(c=>c.operation==='selection-resolve').length,0);
    h.response('send',{message_id:'new-saved'});await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'新消息',tool_use_id:'new'});
    const sent=h.calls.findLast(c=>c.operation==='send');assert.equal(sent.sessionId,'fresh');assert.equal(sent.auto_reply_to,undefined);
    assert.equal(h.calls.filter(c=>c.operation==='origin').length,0);
  }
});

test('Mod 发送等待期间进入的新来信仍关联下一次回复，并发完成顺序不回退关联进度',async()=>{
  for(const concurrent of [false,true]){
    const h=await harness();await h.run('session.start',{});
    const append=(id:string)=>h.run('session.append',{origin:{kind:'peer'}},async()=>({message:{role:'user',content:[{type:'text',text:`[nxbridge message_id=${id}]正文`}]}}));
    const send=(tool_use_id:string)=>h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id});
    await append('aaaa-0001');
    let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
    h.response('send',async(input:any)=>{if(input.callId==='first'){entered();await gate;}return{message_id:'saved-'+input.callId};});
    const first=send('first');await started;await append('bbbb-0002');
    if(concurrent)await send('second');release();await first;
    if(!concurrent)await send('second');
    assert.equal(h.calls.find(c=>c.operation==='send'&&c.callId==='first').auto_reply_to,'aaaa-0001');
    assert.equal(h.calls.find(c=>c.operation==='send'&&c.callId==='second').auto_reply_to,'bbbb-0002');
    await send('third');assert.equal(h.calls.findLast(c=>c.operation==='send').auto_reply_to,undefined);
    assert.equal(h.calls.filter(c=>c.operation==='origin').length,0);
  }
});

test('Mod 上报加载时的插件版本，状态栏按集成问题给出用户操作',async()=>{
  const h=await harness();h.response('files',{'/plugin/.claude-plugin/plugin.json':JSON.stringify({version:'9.9.9'})});
  await h.run('session.start',{});assert.ok(h.calls.length>0&&h.calls.every(c=>c.mod_version==='9.9.9'));
  h.response('files',{'/plugin/.claude-plugin/plugin.json':JSON.stringify({version:'10.0.0'})});h.calls.length=0;
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'磁盘已更新但未重新加载',tool_use_id:'v'},async()=>({}));
  assert.equal(h.calls.find(c=>c.operation==='send').mod_version,'9.9.9');
  const status=(issues:unknown[])=>({paired:true,paused:false,self:{state:'ready'},partner:{state:'busy'},integrationIssues:issues});
  h.response('status',status(['hooks_missing']));await h.tick();assert.match(h.statuses.at(-1)!,/hooks 似乎没有生效.*\/hooks/);
  h.response('status',status(['hooks_timeout']));await h.tick();assert.equal(h.statuses.at(-1),'Codex 的 nxbridge hook 多次超时（可能机器负载高），消息可能延迟');
  h.response('status',{...status([]),partner:{state:'paused'}});await h.tick();assert.equal(h.statuses.at(-1),'Codex 窗口被你中断了，消息在等待（在该窗口继续后送达）');

  h.response('status',{...status([]),partner:{state:'paused',owner:'nxbridge',pause_reason:'restart_incomplete'}});await h.tick();assert.match(h.statuses.at(-1)!,/后台 Codex 的重启没有完整完成.*nxbridge status/);
  const tier={status:'applied',delivery_held:false,tier_notice:{message:'服务档位：要求 ultrafast，Codex 未报告实际档位'}};
  h.response('status',{...status([]),partner:{state:'ready',owner:'nxbridge',partner_profile:tier}});await h.tick();assert.equal(h.statuses.at(-1),tier.tier_notice.message);
  const savedTier={...tier,tier_notice:{...tier.tier_notice,saved:'ultrafast'}};
  h.response('status',{...status([]),partner:{state:'ready',owner:'nxbridge',partner_profile:savedTier}});await h.tick();assert.notEqual(h.statuses.at(-1),tier.tier_notice.message);
  const projected={...status([]),partner:{state:'ready',owner:'nxbridge',partner_profile:tier}};
  for(const empty of [{status_bar:{}},{problems:[]}]){
    h.response('status',{...projected,...empty});await h.tick();assert.notEqual(h.statuses.at(-1),tier.tier_notice.message);
  }
  h.response('status',{...projected,status_bar:{info:'新档位提示'}});await h.tick();assert.equal(h.statuses.at(-1),'新档位提示');
  h.response('status',{...projected,status_bar:{user:'请先处理审批',info:'新档位提示'}});await h.tick();assert.equal(h.statuses.at(-1),'请先处理审批');
  h.response('status',{...status([]),partner:{state:'paused',owner:'nxbridge',partner_profile:tier,pause_reason:'restart_incomplete',pause_detail:{code:'service_tier_mismatch',saved:'standard',live:'fast'}}});await h.tick();assert.match(h.statuses.at(-1)!,/服务档位和原来对不上（原来 standard，现在 fast）.*已暂停投递，消息已保留/);
  h.response('status',{...status([]),partner:{state:'paused',owner:'nxbridge',pause_reason:'restart_incomplete',pause_detail:{code:'service_tier_unverified'}}});await h.tick();assert.match(h.statuses.at(-1)!,/没能确认服务档位和原来一致.*已暂停投递/);
  h.response('status',{...status([]),partner:{state:'paused',owner:'nxbridge'}});await h.tick();assert.equal(h.statuses.at(-1),'后台 Codex 已暂停，消息已保留（运行 nxbridge status 查看原因）');
  h.response('status',{...status([]),partner:{state:'paused',owner:'user'}});await h.tick();assert.equal(h.statuses.at(-1),'Codex 窗口暂停了，消息在等待（在该窗口继续后送达）');
  h.response('status',{...status([]),partner:{state:'paused',owner:'user',pause_reason:'interrupted'}});await h.tick();assert.equal(h.statuses.at(-1),'Codex 窗口被你中断了，消息在等待（在该窗口继续后送达）');
  h.response('status',status([{code:'hooks_missing'},{code:'hooks_blocked'}]));await h.tick();assert.match(h.statuses.at(-1)!,/hook 执行失败.*doctor/);
  h.response('status',status([{code:'hooks_blocked'},{code:'hooks_trust_required'}]));await h.tick();assert.match(h.statuses.at(-1)!,/需要重新信任.*\/hooks/);
  h.response('status',status([{code:'hooks_blocked'},{code:'hooks_restart_required'}]));await h.tick();assert.match(h.statuses.at(-1)!,/已信任新版 hooks.*nxbridge.*空闲.*自动按原会话重启.*自己开的.*退出后恢复原会话/);

  h.response('status',status([{code:'hooks_restart_required',peerId:'codex-peer',owner:'nxbridge'}]));await h.tick();
  assert.match(h.statuses.at(-1)!,/后台 Codex 会话还在用旧版：nxbridge 会在它空闲时自动按原会话重启/);assert.doesNotMatch(h.statuses.at(-1)!,/你开的|自己开的/);
  h.response('status',status([{code:'hooks_restart_required',peerId:'codex-peer',owner:'user'}]));await h.tick();
  assert.match(h.statuses.at(-1)!,/你开的这个 Codex 窗口还在用旧版.*按原会话 ID 恢复/);assert.doesNotMatch(h.statuses.at(-1)!,/Claude 会/);
  h.response('status',status([{code:'hooks_restart_required',peerId:'a',owner:'user'},{code:'hooks_restart_required',peerId:'b',owner:'nxbridge'}]));await h.tick();
  assert.match(h.statuses.at(-1)!,/nxbridge 后台的 Codex 会在空闲时自动按原会话重启.*自己开的/);

  h.response('status',status([{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'waiting_idle'}]));await h.tick();assert.match(h.statuses.at(-1)!,/后台 Codex 空闲后，nxbridge 会自动按原会话重启它/);assert.doesNotMatch(h.statuses.at(-1)!,/信任/);
  h.response('status',status([{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'held',exit_command:'nxbridge unpair --member codex-peer'}]));await h.tick();assert.match(h.statuses.at(-1)!,/暂时还不能按原来的设置恢复，已暂停投递；原因修好后会自动恢复，不想等可运行 nxbridge unpair --member codex-peer 解除配对（会作废还没发出的消息/);
  h.response('status',status([{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'held',retry_command:'nxbridge restart codex --member codex-peer'}]));await h.tick();assert.match(h.statuses.at(-1)!,/自动重启没能确认完成.*nxbridge restart codex --member codex-peer/);
  const exhausted={code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'held',error_code:'hooks_refresh_retry_limit',
    retry_command:'nxbridge restart codex --member codex-peer'};
  const retryLimit=hookRefreshRetryLimitMessage(exhausted.retry_command,true);
  h.response('status',status([{...exhausted,human_message:retryLimit}]));await h.tick();assert.equal(h.statuses.at(-1),retryLimit);
  h.response('status',status([exhausted]));await h.tick();assert.match(h.statuses.at(-1)!,/自动刷新几次都没成功，已停止自动重试；原来的版本仍在运行.*\/nxbridge/);
  assert.doesNotMatch(h.statuses.at(-1)!,/暂停给它投递/);
  h.response('status',status([{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'blocked',blocker:{pid:4242,image:'node.exe'},retry_command:'nxbridge restart codex --member codex-peer'}]));await h.tick();assert.match(h.statuses.at(-1)!,/要等进程 4242 退出才能自动重启，退出后会自己重试；一直不退出、可以停掉的话.*--member codex-peer（这个进程可能会被一并结束）/);
  h.response('status',status([{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'blocked',retry_command:'nxbridge restart codex --member codex-peer'}]));await h.tick();assert.match(h.statuses.at(-1)!,/没法确认后台 Codex 能安全重启.*--member codex-peer/);
  h.response('status',status([{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'blocked',work_blocker:{kind:'child_terminal',thread_id:'t1',child_peer:'c1',process_id:'opaque-proc-1',first_observed_at:1,verdict:'unverified'}}]));await h.tick();assert.match(h.statuses.at(-1)!,/要等子代理的后台终端任务结束才能自动重启（Codex 记录它还没结束），nxbridge 不会去结束它/);assert.doesNotMatch(h.statuses.at(-1)!,/opaque-proc-1|进程/);
  h.response('status',status([{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'blocked',work_blocker:{kind:'queue',thread_id:'t1',first_observed_at:1,verdict:'unverified'}}]));await h.tick();assert.match(h.statuses.at(-1)!,/没法确认后台 Codex 能安全重启/);
  h.response('status',status([{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'bootstrap_required',retry_command:'nxbridge bootstrap'}]));await h.tick();assert.match(h.statuses.at(-1)!,/独立后台还没启动：在普通 PowerShell 运行一次 nxbridge bootstrap/);
  h.response('status',status([{scope:'config',code:'hooks_refresh_unavailable',reason:'attempts_invalid',file:'/d'}]));await h.tick();assert.match(h.statuses.at(-1)!,/自动重启记录损坏，已暂停给相关后台投递.*\/nxbridge/);
  h.response('status',status([{scope:'config',code:'hooks_refresh_unavailable',reason:'records_invalid',file:'/d'}]));await h.tick();assert.match(h.statuses.at(-1)!,/刷新记录读不了.*投递不受影响/);
  h.response('status',status([{code:'mcp_cleanup_incomplete',peerId:'codex-peer',processes:[{pid:11},{pid:12}]}]));await h.tick();assert.match(h.statuses.at(-1)!,/旧的 MCP 服务进程 11、12 退出尚未确认（可能还在运行；不影响投递/);
  h.response('status',status([{code:'mcp_cleanup_incomplete',peerId:'codex-peer',processes:[{pid:11}]},{code:'hooks_blocked'}]));await h.tick();assert.match(h.statuses.at(-1)!,/hook 执行失败/);
  h.response('status',status([{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'service_outdated',retry_command:'nxbridge bootstrap'}]));await h.tick();assert.match(h.statuses.at(-1)!,/后台服务还是旧版本.*：在 AI 工具之外的普通终端运行一次 nxbridge bootstrap 让新版接手/);

  h.response('status',status([{code:'hooks_restart_required',peerId:'codex-peer',owner:'user',session_id:'s-9',resume_command:"CODEX_HOME='/cfg' codex resume s-9"}]));await h.tick();assert.match(h.statuses.at(-1)!,/运行 CODEX_HOME='\/cfg' codex resume s-9 恢复/);
  h.response('status',status([{scope:'config',code:'hooks_trust_required',config_home:'/cfg',user_windows:[{name:'甲',session_id:'s-1'}]}]));await h.tick();assert.match(h.statuses.at(-1)!,/配置目录 \/cfg.*信任后你开的 1 个 Codex 窗口要逐个退出再恢复原会话/);

  const stale=(windows:any[])=>({scope:'config',code:'hooks_restart_required',owner:'user',config_home:'/cfg',trust:'trusted',user_windows:windows});
  h.response('status',status([stale([{name:'甲',certainty:'confirmed',recovery:'resume_window',resume_command:'codex resume s-1'}])]));await h.tick();assert.match(h.statuses.at(-1)!,/你开的 Codex 窗口「甲」还在用旧版 hooks，会一直报 plugin contents changed：等它空闲后退出，再在项目目录的终端运行 codex resume s-1 恢复/);
  h.response('status',status([stale([{name:'甲',certainty:'possible',recovery:'resume_window'}])]));await h.tick();assert.match(h.statuses.at(-1)!,/「甲」可能还在用旧版 hooks（没报 plugin contents changed 就不用管）/);
  h.response('status',status([stale([{name:'甲',certainty:'confirmed',recovery:'resume_window'},{name:'乙',certainty:'possible',recovery:'reload_backend_then_resume'}])]));await h.tick();assert.match(h.statuses.at(-1)!,/你开的 2 个 Codex 窗口还在用旧版 hooks，会一直报 plugin contents changed（其中 1 个只是可能）：要逐个退出再恢复（各自的办法见 \/nxbridge）/);
  h.response('status',status([stale([{name:'甲',certainty:'confirmed',recovery:'resume_window'}]),{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'held'}]));await h.tick();assert.match(h.statuses.at(-1)!,/自动重启没能确认完成/);
  h.response('status',status([{scope:'config',code:'hooks_refresh_unavailable',owner:'user',reason:'user_records_invalid',file:'/u'},{code:'hooks_refresh_pending',peerId:'codex-peer',owner:'nxbridge',state:'waiting_idle'}]));await h.tick();assert.match(h.statuses.at(-1)!,/后台 Codex 空闲后/);
  h.response('status',status([{scope:'config',code:'hooks_refresh_unavailable',owner:'user',reason:'user_records_invalid',file:'/u'}]));await h.tick();assert.match(h.statuses.at(-1)!,/记录你自己旧 Codex 窗口的文件有部分读不了，旧窗口清单可能不全（不影响后台和投递/);
  h.response('status',status([{scope:'config',code:'hooks_refresh_unavailable',owner:'user',reason:'user_records_quarantined',file:'/q'}]));await h.tick();assert.match(h.statuses.at(-1)!,/读不了的旧窗口记录已另存.*确认不需要后删掉即可/);
  h.response('status',status([{scope:'config',code:'hooks_refresh_unavailable',owner:'user',reason:'user_records_busy',file:'/u'}]));await h.tick();assert.match(h.statuses.at(-1)!,/文件被占用较久，旧窗口清单暂时没法更新/);
  h.response('status',status([{code:'hooks_blocked'},{code:'mod_missing',peerId:'self',message:'后台说明'}]));await h.tick();assert.match(h.statuses.at(-1)!,/插件未登记或无响应/);
  h.response('status',status([{code:'hooks_blocked'},{code:'mod_stale',human_message:'协调器给出的新版加载提示。'}]));await h.tick();assert.match(h.statuses.at(-1)!,/hook 执行失败/);
  h.response('status',{...status(['mod_stale']),partner:{state:'needsHuman'}});await h.tick();assert.match(h.statuses.at(-1)!,/等待人工处理/);

  h.response('status',{...status([{code:'launch_failed',peerId:'codex-peer'}]),partner:{state:'needsHuman'}});await h.tick();assert.match(h.statuses.at(-1)!,/后台搭档启动失败.*\/nxbridge/);
  h.response('status',{...status(['launch_failed']),partner:{state:'offline'}});await h.tick();assert.match(h.statuses.at(-1)!,/后台搭档启动失败/);

  h.response('status',{...status([{code:'launch_failed',peerId:'c',message:'后台 codex 启动失败：项目目录没被信任；修复原因后运行 nxbridge open codex --member c 重试',retry_command:'nxbridge open codex --member c'}]),partner:{state:'offline'}});await h.tick();
  assert.equal(h.statuses.at(-1),'后台 codex 启动失败：项目目录没被信任；修复原因后运行 nxbridge open codex --member c 重试');
  h.response('status',{...status([{code:'launch_failed',peerId:'c',message:'x'.repeat(300),retry_command:'nxbridge open codex --member c'}]),partner:{state:'offline'}});await h.tick();
  assert.equal(h.statuses.at(-1),'后台搭档启动失败，消息已保留：修复原因后运行 nxbridge open codex --member c 重试（原因见 /nxbridge）');
  h.response('status',status([{code:'hooks_trust_required',peerId:'c',config_home:'D:\\codex-b'}]));await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 的 nxbridge hooks 需要重新信任（新开一个使用配置目录 D:\\codex-b 的 Codex 窗口，在 /hooks 里信任 nxbridge；已经开着的窗口里信任可能无效）');
  h.response('status',status([{code:'unknown_future_issue'}]));await h.tick();assert.equal(h.statuses.at(-1),undefined);
  h.response('status',{...status([{code:'contract_inactive',peerId:'codex-peer'}]),self:{id:'me',state:'ready'}});await h.tick();assert.match(h.statuses.at(-1)!,/还没加载新版规则.*重启/);
  h.response('status',{...status([{code:'contract_inactive',peerId:'codex-peer',owner:'nxbridge'}]),self:{id:'me',state:'ready'}});await h.tick();
  assert.match(h.statuses.at(-1)!,/还没加载新版规则.*后台 Codex 会由 Claude 择机自动重启/);assert.doesNotMatch(h.statuses.at(-1)!,/你开的/);
  h.response('status',{...status([{code:'contract_inactive',peerId:'codex-peer',owner:'user'}]),self:{id:'me',state:'ready'}});await h.tick();
  assert.match(h.statuses.at(-1)!,/还没加载新版规则.*你开的这个 Codex 窗口.*按原会话 ID 恢复/);assert.doesNotMatch(h.statuses.at(-1)!,/Claude/);

  h.response('status',{...status([{code:'hooks_restart_required',peerId:'codex-peer',owner:'user',session_id:'s-1',name:'甲',resume_command:'codex resume s-1'}]),self:{id:'me',state:'ready'}});await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 已信任新版 hooks，但你开的这个 Codex 窗口「甲」还在用旧版：等它空闲后退出，再在项目目录的终端运行 codex resume s-1 恢复');
  h.response('status',{...status([{code:'hooks_restart_required',peerId:'codex-peer',owner:'user',session_id:'s-1',name:'甲'}]),self:{id:'me',state:'ready'}});await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 已信任新版 hooks，但你开的这个 Codex 窗口「甲」还在用旧版：等它空闲后退出，再用这个窗口原来的 Codex 配置目录按会话 ID s-1 恢复');
  h.response('status',{...status([{code:'contract_inactive',peerId:'codex-peer',owner:'user',name:'乙'}]),partner:{state:'busy',delivery_mode:'daemon-direct'},self:{id:'me',state:'ready'}});await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 还没加载新版规则，暂时检测不到“停下未回复”：在你开的那个 Codex 窗口「乙」里继续对话即可生效，不用重开或恢复');
  h.response('status',{...status([{code:'contract_inactive',peerId:'me'}]),self:{id:'me',state:'ready'}});await h.tick();assert.equal(h.statuses.at(-1),undefined);

  h.response('status',status([{code:'subagent_completion_held',peerId:'codex-peer',owner:'nxbridge'}]));await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 的子代理已做完，尚未确认后台 Codex 接着处理（运行 /nxbridge 查看原因）');
  h.response('status',status([{code:'subagent_completion_held',peerId:'codex-peer',owner:'user',session_id:'s-2',name:'丙'}]));await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 的子代理已做完，尚未确认你开的 Codex 窗口「丙」接着处理：到那个窗口看一眼，没动就说一句继续，不用重跑子代理');
  h.response('status',status([{code:'subagent_completion_held'}]));await h.tick();assert.match(h.statuses.at(-1)!,/尚未确认主线程接着处理/);
  const fresh=await harness();await fresh.run('session.start',{});assert.ok(fresh.calls.every(c=>c.mod_version===undefined));
});

test('Mod 托管后台掉线自动恢复：状态栏按阶段说明进度和一步操作，ListAgents 给模型结构化事实',async()=>{
  const h=await harness(),original={result:{listing:'原生列表'}};await h.run('session.start',{});
  const base={incident_id:'inc-1',attempts_max:3,held:2,uncertain:0};
  const show=async(recovery:any,self?:any)=>{h.response('status',{paired:true,self:{state:'ready',...(self?{recovery:self}:{})},partner:{state:'offline',recovery},integrationIssues:[{code:'launch_failed'}]});await h.tick();return h.statuses.at(-1);};
  assert.equal(await show({...base,state:'recovering',attempts_used:2}),'后台 Codex 掉线了，正在按原会话自动恢复（第 2/3 次），2 条消息在等');
  assert.equal(await show({...base,state:'blocked',attempts_used:0,precondition:'workspace_untrusted',user_step:'codex -C /work/sub2api'}),'后台 Codex 掉线了，暂时无法自动恢复：项目目录还没被信任（codex -C /work/sub2api）；条件满足后会自动接着恢复，消息已保留');
  assert.match(await show({...base,state:'blocked',precondition:'future_code'}) as string,/暂时无法自动恢复：启动条件不满足；/);
  assert.match(await show({...base,state:'blocked',precondition:'session_conflict'}) as string,/暂时无法自动恢复：同一会话正开在别处，需要先选用哪一个；/);

  assert.equal(await show({...base,state:'blocked',precondition:'owned_subscription_waiting_idle'}),'后台 Codex 和 nxbridge 的连接还没接上：它正忙着原来的工作，空闲后会自动接上，消息已保留');
  assert.equal(await show({...base,state:'blocked',precondition:'owned_subscription_waiting',uncertain:1}),'后台 Codex 和 nxbridge 的连接还没接上，会自动重新接上，消息已保留；1 条消息结果不明，不会自动重发');
  assert.match(await show({...base,state:'blocked',precondition:'takeover_unverified'}) as string,/^后台 Codex 的会话正开在一个没法确认是 nxbridge 打开的窗口里，那个窗口关掉后会自动接回，消息已保留$/);

  assert.equal(await show({...base,state:'blocked',precondition:'session_busy'}),'后台 Codex 正忙着原来的工作，空闲后会自动恢复，消息已保留');
  assert.equal(await show({...base,state:'blocked',precondition:'runtime_workload_active'}),'后台 Codex 还有工作在跑，做完后会自动恢复，消息已保留');

  assert.equal(await show({...base,state:'blocked',precondition:'trust_required',user_step:'在使用配置目录 D:/c 的 Codex 窗口里运行 /hooks，信任 nxbridge 的 hooks'}),
    '后台 Codex 掉线了，暂时无法自动恢复：Codex 里的 nxbridge hooks 需要重新信任（在使用配置目录 D:/c 的 Codex 窗口里运行 /hooks，信任 nxbridge 的 hooks）；条件满足后会自动接着恢复，消息已保留');

  assert.equal(await show({...base,state:'blocked',precondition:'restart_profile_pending_tail'}),'后台 Codex 的会话记录正在写入，写完后会自动再核对，消息已保留');
  assert.equal(await show({...base,state:'blocked',precondition:'history_read_unverified',user_step:'不应显示'}),'后台 Codex 的会话记录暂时读不全，稍后会自动再核对，消息已保留');
  assert.match(await show({...base,state:'blocked',precondition:'claude_session_unverified'}) as string,/会话登记暂时核对不了，稍后会自动再核对，消息已保留$/);
  assert.match(await show({...base,state:'blocked',precondition:'claude_child_unverified',user_step:'运行 nxbridge doctor 查看详情'}) as string,/暂时无法自动恢复：托管 Claude 的运行记录核对不了（运行 nxbridge doctor 查看详情）/);
  assert.equal(await show({...base,state:'blocked',precondition:'owned_cold_resume_unconfirmed',user_step:'运行 nxbridge doctor 查看详情'}),'后台 Codex 掉线了，暂时无法自动恢复：上次重新接回原会话没能确认成功（运行 nxbridge doctor 查看详情）；条件满足后会自动接着恢复，消息已保留');
  assert.equal(await show({...base,state:'exhausted',attempts_used:3,uncertain:1}),'后台 Codex 自动恢复 3 次都没成功，消息已保留：运行 nxbridge doctor 查看详情（Claude 也可能写明理由再试一次）；1 条消息结果不明，不会自动重发');
  assert.equal(await show({...base,state:'exhausted',attempts_used:3,extra_used:true,user_step:'运行 nxbridge open codex'}),'后台 Codex 自动恢复 3 次都没成功，消息已保留：运行 nxbridge open codex');
  assert.match(await show({...base,state:'unknown'}) as string,/上一次恢复结果不明，正在核对；核对清楚前不会再启动，避免同一会话同时运行两份/);
  const recovered={...base,state:'ready',held:1,uncertain:1};
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready',recovery:recovered}});await h.tick();
  assert.equal(h.statuses.at(-1),undefined,'自动恢复后不把收件箱统计当成需要用户处理的消息');
  assert.match((await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,/managed recovery ready incident inc-1/);
  assert.equal(await show({...base,state:'ready',adopted:true,held:0}),'已把你打开的 Codex 窗口接回原配对，同一会话继续；关掉这个窗口后自动交还后台（可用 /nxbridge pair 换绑或解除）');

  assert.equal(await show(undefined),'后台搭档启动失败，消息已保留（运行 /nxbridge 查看原因和重试命令）');
  h.response('status',{paired:true,self:{state:'ready',recovery:{...base,state:'ready',adopted:true}},partner:{state:'ready',recovery:recovered},integrationIssues:[]});await h.tick();
  assert.equal(h.statuses.at(-1),'本窗口已接回原配对，同一会话继续（可用 /nxbridge pair 换绑或解除）');
  h.response('status',{paired:true,pair_id:'p',self:{state:'ready',member_id:'m',session_id:'s'},partner:{state:'offline',recovery:{...base,state:'exhausted',attempts_used:3,extra_used:true,precondition:'launch_proxy_unavailable',user_step:'nxbridge open codex'}},integrationIssues:[]});
  const listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.match(listing,/managed recovery exhausted 3\/3\+1 \(launch_proxy_unavailable\), user step `nxbridge open codex` incident inc-1\. send via SendMessage/);
});

test('Mod 旧配对的搭档原会话记录找不到时，ListAgents 不写可发信的搭档行和托管恢复，改用后台给这位搭档的说明',async()=>{
  const h=await harness(),original={result:{listing:'原生列表'}};
  await h.run('session.start',{});
  const note='Codex "后台 Codex" has no original session history on this machine. Work is kept. nxbridge will reconnect if the record returns to its original location. It will not replace the session automatically. If no longer needed, run nxbridge unpair --member x1 (or ask the AI to) to remove it.';
  const partner={member_id:'x1',state:'offline',history_unavailable:true,hosting:{state:'blocked'},recovery:{incident_id:'inc-1',state:'blocked',precondition:'history_missing',attempts_used:0,attempts_max:3}};

  const problems=[{code:'history_unavailable',owner:'user',zh:'中文',en:note,member_id:'x1'},{code:'history_unavailable',owner:'user',zh:'别人',en:'other member text',member_id:'y9'},{code:'history_check',owner:'auto',zh:'核对',en:'checking text',member_id:'x1',quiet:true}];
  h.response('status',{paired:true,pair_id:'p',self:{state:'ready',member_id:'m',session_id:'s'},partner,problems,integrationIssues:[]});
  let listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.ok(listing.includes('codex peer nxbridge:codex: '+note),listing);
  assert.doesNotMatch(listing,/send via SendMessage|managed recovery|state offline|other member text|checking text/);

  h.response('status',{paired:true,pair_id:'p',self:{state:'ready',member_id:'m',session_id:'s'},partner,integrationIssues:[]});
  listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.match(listing,/codex peer nxbridge:codex: original session history missing on this machine; messages kept; reconnects automatically if the record returns to its original location; not replaced automatically/);
  assert.doesNotMatch(listing,/send via SendMessage|managed recovery/);

  h.response('status',{paired:true,pair_id:'p',self:{state:'ready',member_id:'m',session_id:'s'},partner:{state:'ready'},integrationIssues:[]});
  assert.match((await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,/codex peer: nxbridge:codex, state ready.*send via SendMessage/);
});

test('Mod 配对被意外解除时状态栏和 ListAgents 陈述原因与恢复方式，不再声称首次发信自动配对',async()=>{
  const h=await harness(),original={result:{listing:'原生列表'}};
  const lost={pair_id:'old-pair',partner_id:'codex-1',partner_name:'后台 Codex',partner_host:'codex',reason:'broker_shutdown',actor:'test cleanup pid 7',at:Date.UTC(2026,10,3,8,29,11),restore_state:'resumable',restore_command:'nxbridge pair --restore old-pair'};
  await h.run('session.start',{});
  h.response('status',{paired:false,pair_lost:lost});await h.tick();
  assert.equal(h.statuses.at(-1),'与 Codex 的配对被意外解除（后台服务被关停），下次发信时可选择恢复原搭档');
  const listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.match(listing,/former pair old-pair \(后台 Codex\) ended involuntarily: broker_shutdown by test cleanup pid 7 at 2026-11-03T08:29:11Z; restore resumable via `nxbridge pair --restore old-pair`/);
  assert.doesNotMatch(listing,/pairs on demand/);
  h.response('status',{paired:false,pair_lost:{...lost,reason:'future_reason',restore_state:'gone'}});await h.tick();
  assert.equal(h.statuses.at(-1),'与 Codex 的配对被意外解除（原因未知），原会话已不存在，下次发信可新建搭档');

  const deleted={...lost,reason:'session_deleted',restore_state:'gone'};
  h.response('status',{paired:false,pair_lost:{...deleted,held_message_ids:['a','b']}});await h.tick();
  assert.equal(h.statuses.at(-1),'与 Codex 的配对被意外解除（原搭档的会话记录已被删除），原会话记录不在了，下次发信可新建搭档；原搭档留下的 2 条未读消息已保留');
  h.response('status',{paired:false,pair_lost:{...deleted,replacement:{state:'uncertain',member_id:'n',next_at:0,error:'x'}}});await h.tick();
  assert.equal(h.statuses.at(-1),'与 Codex 的配对被意外解除（原搭档的会话记录已被删除），原会话记录不在了；自动新建的搭档结果不明，正在等它登记确认，不会再建第二个');
  h.response('status',{paired:false,pair_lost:{...deleted,replacement:{state:'failed',member_id:'n',next_at:Number.MAX_SAFE_INTEGER,error:'x',terminal:true}}});await h.tick();
  assert.match(h.statuses.at(-1)!,/下次发信可新建搭档；自动新建多次没成功，已停止$/);
  h.response('status',{paired:false,pair_lost:{...deleted,replacement_suppressed:true}});await h.tick();assert.match(h.statuses.at(-1)!,/；已按你的选择不自动新建$/);
  h.response('status',{paired:false,pair_lost:{...deleted,restore_state:'resumable'}});await h.tick();assert.match(h.statuses.at(-1)!,/原会话记录已找回，下次发信时可选择恢复$/);
  h.response('status',{paired:true,paused:false,self:{state:'ready'},partner:{state:'ready'}});await h.tick();assert.equal(h.statuses.at(-1),undefined);
  h.response('status',{paired:false});assert.match((await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,/pairs on demand/);
});

test('后台支持组房间时，ListAgents 对还没组房间的窗口提示发给 nxbridge:all 组房间，旧后台仍提示 nxbridge:codex',async()=>{
  const original={result:{listing:'原生列表'}};
  const h=await harness();h.response('context-start',FORMATION_CAPS);await h.run('session.start',{isInteractive:true});
  h.response('status',{paired:false});
  const listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.ok(listing.includes('first SendMessage to nxbridge:all forms a room w/ every enabled member host'));
  assert.match(listing,/user picks when candidate sessions exist; otherwise usually a new background member/);
  assert.match(listing,/no room for this window yet/);
  assert.doesNotMatch(listing,/nxbridge:codex pairs on demand/);
  const legacy=await harness();legacy.response('context-start',{registered:true,owner:'user'});await legacy.run('session.start',{isInteractive:true});
  legacy.response('status',{paired:false});
  assert.match((await legacy.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,/first SendMessage to nxbridge:codex pairs on demand/);
});

test('Mod 意外断开后的选择：原搭档排第一可恢复，已不存在则不提供，新建说明没有原上下文，可暂不配对',async()=>{
  const lost={pair_id:'old-pair',partner_id:'original-codex',partner_name:'后台 Codex',reason:'identity_mismatch',restore_state:'resumable'};
  const selection=(former:any)=>({status:'selection_required',reason:'pair_lost',pair_lost:{...lost,restore_state:former.restore_state},selection_id:'lost',expires_at:Date.now()+600000,candidates:[{key:'other',member_id:'other-window',label:'窗口乙',description:'空闲'},{key:'former',member_id:lost.partner_id,label:'后台 Codex',former_partner:true,...former}],allowed_actions:['choose','create','cancel']});
  const pick=async(former:any,choose:(labels:string[])=>string)=>{
    const h=await harness();await h.run('session.start',{isInteractive:true});h.response('send',selection(former));
    let asked:any;h.nativeResult((input:any)=>{asked=input.questions[0];return{result:{answers:{[asked.question]:choose(asked.options.map((o:any)=>o.label))}}};});
    h.response('selection-get',{status:'pending'});h.response('selection-commit',{status:'queued',message_id:'m'});
    const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'lost-send'});
    return{asked,commit:h.calls.find(c=>c.operation==='selection-commit'),result};
  };
  const restored=await pick({restore_state:'resumable'},labels=>labels[0]!);
  assert.match(restored.asked.question,/与 Codex「后台 Codex」的配对被意外解除（会话身份与记录不符）。要怎么处理？/);
  assert.deepEqual(restored.asked.options.map((o:any)=>o.label),['恢复原搭档「后台 Codex」','其他现有窗口「窗口乙」','新建后台 Codex','暂不配对']);
  assert.match(restored.asked.options[2].description,/看不到原搭档之前的上下文/);
  assert.equal(restored.commit.action,'choose');assert.equal(restored.commit.key,'former');assert.equal(restored.result.result.success,true);
  const gone=await pick({restore_state:'gone'},labels=>labels.at(-1)!);
  assert.match(gone.asked.question,/原来的会话已不存在，无法恢复/);assert.ok(!gone.asked.options.some((o:any)=>/恢复原搭档/.test(o.label)));
  assert.equal(gone.commit.action,'cancel');assert.equal('key' in gone.commit,false);
  const created=await pick({restore_state:'unverified'},()=>'新建后台 Codex');
  assert.match(created.asked.options[0].description,/无法确认它是否还在/);assert.equal(created.commit.action,'create');
});

test('后台订阅等待通过真实发送及状态结果进入 Mod，不误报关窗或要求托管选择',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);
  const peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});
  writeHosting(f.store,peer,{verified:true});
  f.codex.attachFailure=new RuntimeRecoveryHold('owned_subscription_waiting','等待原线程接回');
  const actor={host:'claude' as const,sessionId:f.c.sessionId!,callId:'mod-owned-wait'};
  const response=await f.broker.dispatch('send',{actor,message:'恢复后继续'});
  const status=f.broker.status(actor) as any;
  assert.equal(status.partner.hosting.phase,'background');
  const h=await harness();h.response('send',response);h.response('status',status);
  await h.run('session.start',{});await h.tick();
  const sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'恢复后继续',tool_use_id:'owned-wait'});
  assert.equal(sent.result.success,true);
  assert.doesNotMatch(sent.result.message,/NOT delivered: hosting|next send asks user|window_closed/);
  assert.ok(h.calls.some(call=>call.operation==='status'));
  assert.doesNotMatch(h.statuses.filter(Boolean).join('\n'),/窗口已关闭/);
  assert.ok(!h.calls.some(call=>call.operation==='selection-commit'));
});

test('Mod 会话托管转移：窗口关闭时配对保留，四选一由用户决定，关掉选择框只是这次不选；状态栏和 ListAgents 说明阶段与收紧的权限',async()=>{
  const hosting={preference:'user',phase:'window_closed',name:'长期会话',pair_id:'p',member_id:'cx',session_id:'01a1',cwd:'/work/app',wake_capable:false,held_unsent:2,uncertain:0};
  const selection={status:'selection_required',reason:'hosting',selection_id:'host',message_id:'m-1',expires_at:Date.now()+600000,current_pair_id:'p',hosting,candidates:[],allowed_actions:['adopt','wait','create','unpair','cancel']};
  const pick=async(choose:(labels:string[])=>string|undefined,commit:any)=>{
    const h=await harness();await h.run('session.start',{isInteractive:true});h.response('send',selection);
    let asked:any;h.nativeResult((input:any)=>{asked=input.questions[0];const label=choose(asked.options.map((o:any)=>o.label));return{result:{answers:label?{[asked.question]:label}:{}}};});
    h.response('selection-get',{status:'pending'});h.response('selection-commit',commit);
    const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'host-send'});
    return{asked,commit:h.calls.find(c=>c.operation==='selection-commit'),result};
  };
  const adopted=await pick(labels=>labels[0],{status:'paired',message_id:'m-1',hosting:{...hosting,preference:'bg',phase:'adopting'}});
  assert.equal(adopted.asked.question,'Codex 会话「长期会话」的窗口已关闭，有 2 条消息在等它。要怎么处理？');
  assert.deepEqual(adopted.asked.options.map((o:any)=>o.label),['在后台继续原会话','等我重新打开窗口','新建后台 Codex','解除配对']);
  assert.match(adopted.asked.options[0].description,/保留上下文和配对；以后关掉窗口也自动转到后台/);
  assert.equal(adopted.commit.action,'adopt');
  assert.equal(adopted.result.result.success,true);assert.match(adopted.result.result.display,/正在把 Codex 会话「长期会话」转到后台（同一会话、同一配对），2 条消息在等/);
  assert.match(adopted.result.result.message,/NOT delivered: hosting pref=bg phase=adopting/);assert.match(adopted.result.result.message,/message_id=m-1/);

  const waited=await pick(()=>undefined,{status:'held',message_id:'m-1',hosting});
  assert.equal(waited.commit.action,'cancel');
  const chosen=await pick(labels=>labels[1],{status:'held',message_id:'m-1',hosting});assert.equal(chosen.commit.action,'wait');assert.match(waited.result.result.display,/窗口已关闭，2 条消息在等：重新打开这个会话后送达/);

  const h=await harness(),original={result:{listing:'原生列表'}};await h.run('session.start',{});h.response('send',selection);
  const plain=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'正文',tool_use_id:'host-plain'});
  assert.match(plain.result.message,/ask user: continue original session in bg \/ wait for window \/ new partner \/ unpair; commit user's answer via select_partner selection_id=host action=adopt\|wait\|create\|unpair; never choose yourself/);
  assert.ok(!h.calls.some(c=>c.operation==='selection-commit'));
  const show=async(value:any)=>{h.response('status',{paired:true,self:{state:'ready'},partner:{state:value.phase==='background'?'ready':'offline',hosting:value},integrationIssues:[]});await h.tick();return h.statuses.at(-1);};
  assert.equal(await show({...hosting,phase:'awaiting_window',user_step:'codex resume 01a1'}),'后台已停，等你在自己的窗口打开 Codex 会话「长期会话」，2 条消息在等（codex resume 01a1）；打开后要在窗口里有操作才会取消息');
  assert.equal(await show({...hosting,preference:'bg',phase:'verifying',held_unsent:1}),'后台 Codex 会话「长期会话」刚重新拉起，正在核对权限，核对完再投递，1 条消息在等');
  assert.equal(await show({...hosting,preference:'bg',phase:'background',verifying:true,held_unsent:0}),'后台 Codex 会话「长期会话」刚重新拉起，正在核对权限，核对完再投递');
  assert.equal(await show({...hosting,phase:'blocked',reason:'policy_verification_failed'}),'Codex 会话「长期会话」暂时转不过去：恢复后的权限和原会话对不上；消息已保留');
  assert.equal(await show({...hosting,phase:'blocked',reason:'history_read_unverified'}),'Codex 会话「长期会话」暂时转不过去：原会话记录暂时读不全，稍后会自动再核对；消息已保留');
  assert.match(await show({...hosting,phase:'blocked',reason:'restart_profile_pending_tail'}) as string,/暂时转不过去：原会话记录正在写入，写完后会自动再核对/);
  assert.equal(await show({...hosting,phase:'blocked',reason:'future_code',holder:{mode:'app-server',pid:42}}),'Codex 会话「长期会话」暂时转不过去：条件不满足（占着它的是 app-server 42）；消息已保留');
  assert.equal(await show({...hosting,preference:'bg',phase:'background',held_unsent:0,policy:{source:'conservative',unknown:['filesystem','network']}}),'读不到这个会话原来的权限，后台先不给文件和网络权限；要放宽请按 Codex 正常方式设置');
  assert.equal(await show({...hosting,preference:'bg',phase:'background',held_unsent:0,policy:{source:'persisted',unknown:[],narrowed:[{rule:'a'},{rule:'b'}]}}),'后台 Codex 的权限比原会话更严：2 条权限规则没法原样恢复，已改成更严格的；要放宽请按 Codex 正常方式设置');
  assert.equal(await show({...hosting,preference:'bg',phase:'background',held_unsent:0,policy:{source:'persisted'}}),undefined);
  assert.equal(await show({...hosting,preference:'bg',phase:'foreground',reason:'holder_active',held_unsent:0}),'已记下：关掉 Codex 窗口后，会话「长期会话」在后台接着跑');
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'offline',hosting},integrationIssues:[]});
  const listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.match(listing,/hosting pref=user phase=window_closed, session 01a1, cwd \/work\/app, no wake \(picks up only on user input in that window\), 2 held, next send asks user: continue in bg \/ wait for window \/ new \/ unpair \(never adopt yourself\)/);
});

test('Mod 只凭原生审核结论记下“自动模式不可用”的事实和相关设置，随回执上报，不看工具文字也不改决定',async()=>{
  const h=await harness();await h.run('session.start',{});
  const denial='Auto mode is unavailable: its safety check does not run for this session, so Agent was not run.';
  const lastFacts=async()=>{await h.snapshot();return h.calls.at(-1).nativeAutoMode;};

  const decision=(attributes:any)=>h.run('telemetry.log',{to:'collector',event:'tool_decision',attributes:{decision:'reject',source:'config',tool_name:'Agent',tool_use_id:'t3',tool_source:'builtin',classifier_verdict:'unavailable',permission_mode:'auto','session.id':'session',...attributes}},async(e:any)=>e);

  assert.equal(await lastFacts(),undefined);

  await h.run('classic.PreToolUse',{session_id:'session',permission_mode:'auto'});
  const native={ref:1,result:'Error: '+denial,text:denial,isError:true};
  assert.deepEqual(await h.run('tool.call',{tool:'Agent',tool_use_id:'t0'},async()=>native),native);
  await h.run('tool.call',{tool:'Bash',tool_use_id:'t1'},async()=>({deny:denial}));

  await decision({classifier_verdict:'block'});await decision({decision:'accept'});await decision({permission_mode:'default'});await decision({'session.id':'other'});await decision({classifier_verdict:undefined});
  assert.equal(await lastFacts(),undefined);
  await decision({});await decision({tool_name:'Bash',tool_use_id:'t4',agent_id:'child'});

  const busy=h.calls.filter(c=>c.operation==='state'&&c.state==='busy');
  assert.equal(busy.length,1);assert.equal(busy[0].nativeAutoMode.unavailable.toolUseId,'t3');
  const facts=await lastFacts();
  assert.deepEqual(facts,{unavailable:{at:facts.unavailable.at,tool:'Agent',toolUseId:'t3'},observedAt:facts.unavailable.at});assert.ok(facts.observedAt>0);

  await h.run('turn.start',{turnId:'turn-1'});
  await h.run('classic.Stop',{session_id:'session',permission_mode:'auto',agent_id:'child',background_tasks:[{id:'x'},{id:'y'},{id:'z'}]});
  await h.run('classic.Stop',{session_id:'session',permission_mode:'auto',background_tasks:[{id:'b1',type:'shell',status:'running',description:'build'}],session_crons:[]});
  await h.run('turn.complete',{turnId:'turn-1'});
  const ready=h.calls.filter(c=>c.operation==='state').at(-1);
  assert.equal(ready.state,'ready');assert.equal(ready.nativeAutoMode.unavailable.toolUseId,'t3');assert.equal(ready.nativeBackground.tasks,1);assert.equal(ready.nativeBackground.crons,0);
  assert.ok(!JSON.stringify(ready.nativeBackground).includes('build'));

  const states=()=>h.calls.filter(c=>c.operation==='state');
  await h.run('turn.start',{turnId:'turn-2'});const before=states().length;

  const busy2=states().at(-1);assert.equal(busy2.state,'busy');assert.deepEqual(Object.keys(busy2.nativeBackground),['observedAt']);assert.ok(busy2.nativeBackground.observedAt>=ready.nativeBackground.observedAt);
  await h.run('classic.Stop',{session_id:'session',permission_mode:'auto',background_tasks:[],session_crons:[]});assert.equal(states().length,before);
  await h.run('turn.complete',{turnId:'turn-2'});assert.equal(states().length,before+1);assert.equal(states().at(-1).nativeBackground.tasks,0);
  await h.run('classic.Stop',{session_id:'session',permission_mode:'auto',background_tasks:[{id:'late'},{id:'late2'}],session_crons:[{id:'c'}]});
  assert.equal(states().length,before+2);assert.equal(states().at(-1).state,'ready');assert.equal(states().at(-1).nativeBackground.tasks,2);assert.equal(states().at(-1).nativeBackground.crons,1);

  const show=async(value:any)=>{h.response('status',{paired:true,self:{state:'ready',claude_auto_mode:value},partner:{state:'ready'},integrationIssues:[]});await h.tick();return h.statuses.at(-1);};
  assert.equal(await show({phase:'pending',session_id:'session'}),'自动模式在这个会话里用不了（安全检查过不去）：等这一轮和后台任务都结束，nxbridge 会换成手动模式的副本接着跑（保留对话历史，配对不变）');
  for(const phase of ['stopping','launching','binding'])assert.equal(await show({phase}),'正在换成手动模式的副本接着跑（保留对话历史，配对不变），换好后这个会话不再收消息');
  assert.equal(await show({phase:'unknown',error:'副本没登记上'}),'换成手动模式的副本结果不明（副本没登记上），不会自动重试；消息已保留，可运行 nxbridge open claude 在前台处理');
  assert.equal(await show({phase:'blocked',error:'有定时任务在跑'}),'自动模式在这个会话里用不了，nxbridge 没有自动换成手动模式（有定时任务在跑）；消息照常投递，需要安全检查的操作仍会被拒，可运行 nxbridge open claude 处理');
  const exit='消息已保留。运行 nxbridge unpair --member 123 解除配对。';
  assert.equal(await show({phase:'unknown',status_text:{zh:exit,en:'Unpair'}}),exit);
  assert.equal(await show({phase:'unknown',status_text:{zh:'  '}}),'换成手动模式的副本结果不明，不会自动重试；消息已保留，可运行 nxbridge open claude 在前台处理');
  assert.equal(await show({phase:'ready',old_session_id:'session',session_id:'copy'}),undefined);
  h.session('new');assert.equal((await lastFacts()),undefined);

  const child=await harness();await child.run('session.start',{});
  await child.run('telemetry.log',{to:'collector',event:'tool_decision',attributes:{decision:'reject',tool_name:'Bash',tool_use_id:'c1',agent_id:'child',classifier_verdict:'unavailable',permission_mode:'auto','session.id':'session'}},async(e:any)=>e);
  await child.snapshot();
  const childFacts=child.calls.at(-1).nativeAutoMode;assert.equal(childFacts.unavailable.agent,true);assert.ok(childFacts.observedAt>0);
});

test('Mod 按官方优先级计算跨会话接收设置：managed 优先，project/local 只能更严格，无法识别的取值至少扣下',async()=>{
  const {inboundDecision}=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href),effectiveInbound=(values:Record<string,unknown>)=>inboundDecision(values).policy;
  assert.equal(effectiveInbound({}),'default');
  assert.equal(effectiveInbound({user:'accept'}),'accept');
  assert.equal(effectiveInbound({user:'accept',project:'hold'}),'hold');
  assert.equal(effectiveInbound({user:'refuse',local:'accept'}),'refuse');
  assert.equal(effectiveInbound({flag:'accept',user:'refuse'}),'accept');
  assert.equal(effectiveInbound({policy:'accept',user:'refuse'}),'accept');
  assert.equal(effectiveInbound({policy:'bogus'}),'refuse');
  assert.equal(effectiveInbound({user:'bogus'}),'hold');
  assert.equal(effectiveInbound({user:'accept',local:'bogus'}),'hold');
  assert.equal(effectiveInbound({project:'accept'}),'default');
  assert.equal(effectiveInbound({project:'hold'}),'hold');
});

test('Mod 跨会话接收设置带出决定来源，用于解释启动时的 accept 为什么没生效',async()=>{
  const {inboundDecision}=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);
  assert.deepEqual(inboundDecision({}),{policy:'default',source:'default'});
  assert.deepEqual(inboundDecision({flag:'accept',user:'hold'}),{policy:'accept',source:'flag'});
  assert.deepEqual(inboundDecision({flag:'accept',project:'hold'}),{policy:'hold',source:'project'});
  assert.deepEqual(inboundDecision({policy:'hold',flag:'accept'}),{policy:'hold',source:'policy'});
  assert.deepEqual(inboundDecision({flag:'accept',local:'refuse'}),{policy:'refuse',source:'local'});
  assert.deepEqual(inboundDecision({flag:'accept',user:'bogus'}),{policy:'hold',source:'invalid'});
  assert.deepEqual(inboundDecision({flag:'accept',project:'bogus'}),{policy:'hold',source:'invalid'});
  assert.deepEqual(inboundDecision({policy:'bogus'}),{policy:'refuse',source:'invalid'});
});

test('Mod 收到搭档来信时按实际模式和接收设置如实上报“需要用户审核”，不当作已进入上下文',async()=>{
  const run=async(settings:any,mode:string,fromMode:string)=>{
    const h=await harness();h.response('settings',settings);await h.run('session.start',{});
    await h.run('classic.UserPromptSubmit',{session_id:'session',permission_mode:mode},async(e:any)=>e);
    await h.run('session.receive',{origin:{kind:'peer'},text:`<cross-session-message from-name="nxbridge:codex" from-mode="${fromMode}">\n[nxbridge message_id=aaaa-0001]\n正文\n</cross-session-message>`},async(e:any)=>e);
    const observe=h.calls.find(c=>c.operation==='observe');
    return{observe,inbound:observe.nativeInbound};
  };
  const held=await run({},'auto','bypass');
  assert.equal(held.observe.state,'observed');assert.equal(held.observe.admission,'approval_required');assert.equal(held.inbound.policy,'default');
  assert.equal((await run({},'bypassPermissions','bypass')).observe.admission,undefined);
  assert.equal((await run({},'plan','bypass')).observe.admission,undefined);
  assert.equal((await run({},'bypassPermissions','prompting')).observe.admission,'approval_required');
  assert.equal((await run({user:{crossSessionInbound:'accept'}},'auto','bypass')).observe.admission,undefined);
  const explicit=await run({user:{crossSessionInbound:'hold'}},'bypassPermissions','bypass');assert.equal(explicit.observe.admission,'approval_required');assert.equal(explicit.inbound.policy,'hold');
});

test('Mod 回执失败不再静默：连续三次提示用户，最近错误随下一次调用报给后台，送达后不再重复',async()=>{
  const h=await harness();await h.run('session.start',{});
  const receive=(id:string)=>h.run('session.receive',{origin:{kind:'peer'},text:`[nxbridge message_id=${id}]正文`},async(e:any)=>e);
  const observes=()=>h.calls.filter(c=>c.operation==='observe');
  h.error('observe',{code:'receipt_unavailable',message:'回执暂时无法提交'});
  await receive('aaaa-0001');await receive('aaaa-0002');
  assert.ok(!h.statuses.some(text=>/回执连续失败/.test(text??'')));
  assert.equal(observes()[0].mod_diagnostics,undefined);assert.equal(observes()[1].mod_diagnostics.consecutive,1);
  await receive('aaaa-0003');assert.match(h.statuses.at(-1)!,/消息回执连续失败.*搭档可能以为你没看到.*保留原状态/);
  assert.doesNotMatch(h.statuses.at(-1)!,/重试|进度见/);

  assert.equal((await h.run('tool.call',{tool:'Read',agentId:'child'},async()=>({result:'ok'}))).context,undefined);
  const told=await h.run('tool.call',{tool:'Read'},async()=>({result:'ok'}));assert.match(told.context.join('\n'),/receipts failed 3\+ times.*Do not resend/);
  assert.ok(!(await h.run('tool.call',{tool:'Read'},async()=>({result:'ok'}))).context?.some((t:string)=>/receipts failed/.test(t)));

  const before=h.calls.length;h.response('status',{paired:true,paused:false,self:{id:'claude',state:'ready'},partner:{state:'ready'},integrationIssues:[]});
  assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__reload_plugins'})).result,/^not needed/);
  await h.run('turn.start',{turnId:'no-version-change'});await h.run('classic.Stop',stopEvent('no-version-change'));await h.run('turn.complete',{turnId:'no-version-change'});
  assert.deepEqual(h.commandRuns,[]);
  await h.tick();
  const carried=h.calls.slice(before).filter(c=>c.mod_diagnostics);assert.equal(carried.length,1);
  assert.equal(carried[0].mod_diagnostics.consecutive,3);assert.equal(carried[0].mod_diagnostics.last_error.op,'observe');assert.equal(carried[0].mod_diagnostics.last_error.code,'receipt_unavailable');assert.equal(typeof carried[0].mod_diagnostics.last_error.at,'number');
  h.error('observe',undefined);await receive('aaaa-0004');assert.equal(observes()[3].mod_diagnostics,undefined);
  await h.tick();assert.equal(h.statuses.at(-1),undefined);
});

test('未带专用说明的会话过期回执使用通用连接提示并优先于回执警告',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.error('observe',{code:'stale_context',message:'窗口绑定已变化'});
  for(const id of ['aaaa-1001','aaaa-1002','aaaa-1003'])await h.run('session.receive',{origin:{kind:'peer'},text:`[nxbridge message_id=${id}]正文`},async(e:any)=>e);
  assert.match(h.statuses.at(-1)!,/暂时无法确认本窗口当前的会话.*消息保留原状态/);
  assert.doesNotMatch(h.statuses.at(-1)!,/窗口绑定已变化|消息回执连续失败/);
});

test('宿主程序运行中被更新（host_update_unverified）：首次失败即提示重开窗口，告诉模型一次，不登记 reload_plugins',async()=>{
  const h=await harness();await h.run('session.start',{});
  const receive=(id:string)=>h.run('session.receive',{origin:{kind:'peer'},text:`[nxbridge message_id=${id}]正文`},async(e:any)=>e);
  h.error('observe',{code:'host_update_unverified',message:'宿主已更新'});
  await receive('bbbb-0001');assert.match(h.statuses.at(-1)!,/运行期间已更新.*重新打开本窗口.*\/resume.*重新加载插件无效/);
  const told=await h.run('tool.call',{tool:'Read'},async()=>({result:'ok'}));assert.match(told.context.join('\n'),/updated while this window ran.*don't call reload_plugins.*reopen/);
  assert.ok(!(await h.run('tool.call',{tool:'Read'},async()=>({result:'ok'}))).context?.some((t:string)=>/updated while/.test(t)));
  await receive('bbbb-0002');await receive('bbbb-0003');
  assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__reload_plugins'})).result,/^not scheduled: Claude app was updated/);
  await h.run('turn.complete',{});assert.equal(h.commandRuns.length,0);
  h.error('observe',undefined);await receive('bbbb-0004');
  h.response('status',{paired:true,paused:false,self:{state:'ready'},partner:{state:'ready'}});await h.tick();
  assert.match(h.statuses.at(-1)!,/重新打开本窗口/);
  h.session('new-session');await h.tick();assert.equal(h.statuses.at(-1),undefined);
});

test('reload_plugins 只在本窗口 Mod 过期时登记，本轮正常结束后执行一次，中断轮次和子代理不执行',async()=>{
  const h=await harness();await h.run('session.start',{});
  const tool=(e:any={})=>h.run('tool.call',{tool:'mcp__nxbridge__reload_plugins',...e});
  h.response('status',{paired:true,self:{id:'me'},integrationIssues:[{peerId:'codex',code:'mod_stale'}]});
  assert.match((await tool()).result,/^not needed/);
  assert.match((await tool({agentId:'child'})).deny,/root session only/);
  h.response('status',{paired:true,self:{id:'me'},integrationIssues:[{peerId:'me',code:'mod_stale'}]});
  await h.run('turn.start',{turnId:'aborted'});
  assert.match((await tool()).result,/^scheduled/);assert.match((await tool()).result,/^already scheduled/);
  assert.equal(h.commandRuns.length,0,'工具调用中不能直接重新加载');
  await h.run('turn.complete',{agentId:'child',turnId:'c'});await h.run('turn.complete',{turnId:'aborted',isAborted:true});
  assert.equal(h.commandRuns.length,0);
  await h.run('turn.start',{turnId:'clean'});await h.run('classic.Stop',stopEvent('clean'));await h.run('turn.complete',{turnId:'clean'});
  await h.run('turn.complete',{turnId:'clean'});
  assert.deepEqual(h.commandRuns,[{command:'reload-plugins'}]);
  assert.match((await tool()).result,/^not scheduled: Tell the user: reopen this Claude session/);
  h.response('status',{paired:true,self:{id:'me'},integrationIssues:[]});
  assert.match((await tool()).result,/^not needed/);
});

test('手动登记的重新加载没有开始时保留请求，直到新边界实际运行或宿主拒绝',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const h=await harness();await h.run('session.start',{});
  const stale={paired:true,self:{id:'me',state:'ready'},partner:{state:'ready'},integrationIssues:[{peerId:'me',code:'mod_stale'}]};
  h.response('status',stale);
  const tool=()=>h.run('tool.call',{tool:'mcp__nxbridge__reload_plugins'});
  await h.run('turn.start',{turnId:'first'});
  assert.match((await tool()).result,/^scheduled/);
  h.response('reload-plugins',turnHeld);
  await h.run('classic.Stop',stopEvent('first'));await h.run('turn.complete',{turnId:'first'});
  assert.equal(h.commandRuns.length,1);
  assert.match((await tool()).result,/^already scheduled/);
  h.response('reload-plugins',{text:remoteRefusal});
  t.mock.timers.tick(10);
  await h.run('turn.start',{turnId:'next'});await h.run('classic.Stop',stopEvent('next'));await h.run('turn.complete',{turnId:'next'});
  await h.tick();assert.equal(h.commandRuns.length,2);
  assert.doesNotMatch(h.statuses.at(-1)??'',/远程会话/,'旧协调器未提供结果文案，不在状态栏合成');
  assert.match((await tool()).result,/^not scheduled: Tell the user: reopen this Claude session/);

  h.response('status',{...stale,integrationIssues:[]});await h.tick();assert.doesNotMatch(String(h.statuses.at(-1)),/重新加载/);
  assert.match((await tool()).result,/^not needed/);
});

test('Mod 压缩后按编号重读配对消息：只读转发给后台，仅限根会话，失败如实拒绝',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('read-messages',{messages:[{message_id:'a',from:'codex',text:'任务'}],unavailable:['b']});
  const result=await h.run('tool.call',{tool:'mcp__nxbridge__read_messages',message_ids:['a','b'],tool_use_id:'reread'});
  assert.deepEqual(JSON.parse(result.result),{messages:[{message_id:'a',from:'codex',text:'任务'}],unavailable:['b']});
  const sent=h.calls.find(c=>c.operation==='read-messages');assert.deepEqual(sent.message_ids,['a','b']);assert.equal(sent.callId,'reread');
  assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__read_messages',message_ids:['a'],agentId:'child'})).deny,/root session only/);
  h.error('read-messages',{code:'ref_missing',model_message:'msg not in your pairs'});
  assert.equal((await h.run('tool.call',{tool:'mcp__nxbridge__read_messages',message_ids:['x']})).deny,'msg not in your pairs');
  assert.equal(h.calls.filter(c=>c.operation==='read-messages').length,2);
});

test('Mod ListAgents 保留原列表并让宿主重绘增加的搭档',async()=>{
  const h=await harness(),original={ref:17,text:'原生列表',metadata:{source:'native'},result:{listing:'原生列表',native_field:'保留'},context:['原生上下文']};
  const result=await h.run('tool.call',{tool:'ListAgents'},async()=>original);
  assert.match(result.result.listing,/^原生列表\ncodex peer:/);assert.equal(result.ref,undefined);assert.deepEqual(result.context,original.context);
  assert.equal(result.text,original.text);assert.equal(result.metadata,original.metadata);assert.equal(result.result.native_field,original.result.native_field);
  h.response('status',{paired:true,paused:true,partner:{state:'ready'}});assert.match((await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,/, pair paused/);
  h.fail();const unavailable=await h.run('tool.call',{tool:'ListAgents'},async()=>original);
  assert.equal(unavailable.result.listing,'原生列表\nmember status unavailable');assert.equal(unavailable.ref,undefined);assert.equal(unavailable.text,original.text);
  assert.equal(unavailable.metadata,original.metadata);assert.equal(unavailable.result.native_field,original.result.native_field);assert.deepEqual(unavailable.context,original.context);
  assert.equal(h.toasts.at(-1),'成员状态暂时读不到');
});

test('ListAgents 只在根会话有可显示的列表时领取供应商恢复摘要',async()=>{
  const h=await harness(),original={result:{listing:'本机列表'}},missing={result:{}};
  h.response('status',(input:any)=>({paired:true,partner:{state:'ready'},notes:input.provider_notes?[{text:'供应商已恢复'}]:[]}));
  const child=await h.run('tool.call',{tool:'ListAgents',agentId:'child'},async()=>original);
  assert.match(child.result.listing,/^本机列表\ncodex peer:/);
  assert.doesNotMatch(child.result.listing,/供应商已恢复/);
  assert.equal(await h.run('tool.call',{tool:'ListAgents'},async()=>missing),missing);
  const root=await h.run('tool.call',{tool:'ListAgents'},async()=>original);
  assert.match(root.result.listing,/\n供应商已恢复$/);
  const requests=h.calls.filter(row=>row.operation==='status');
  assert.deepEqual(requests.map(row=>row.model_view),[true,true,true]);
  assert.deepEqual(requests.map(row=>Object.hasOwn(row,'provider_notes')),[false,false,true]);
  assert.equal(requests[2].provider_notes,true);
});

test('Mod 仅为显式请求摘要的根会话模型直读转发 provider_notes',async t=>{
  const home=temporary(t),native={pid:process.pid,parentPid:process.ppid,name:'claude',startedAt:'2026-01-01T00:00:00.000Z'};
  const record={sessionId:'session',cwd:home,procStart:native.startedAt};
  const execution:ModExecution={home,configHome:home,identity:{pid:native.pid,record,native},
    request:async<T>(method:string,params:unknown)=>(method==='status'?params:{}) as T};
  const status=async(extra:Record<string,unknown>)=>{
    const reply=await executeMod({operation:'status',sessionId:record.sessionId,inbox:'test-inbox',contextStart:false,model_view:true,...extra},execution) as {value:Record<string,unknown>};
    return reply.value;
  };
  const legacy=await status({});
  assert.equal(legacy.model_view,true);
  assert.equal(Object.hasOwn(legacy,'provider_notes'),false);
  for(const extra of [{agentId:'child'},{via:'child'},{heartbeat:true},{model_view:false}]){
    assert.equal(Object.hasOwn(await status({provider_notes:true,...extra}),'provider_notes'),false,JSON.stringify(extra));
  }
  assert.equal((await status({provider_notes:true})).provider_notes,true);
});

test('ListAgents 原样显示后台给模型的 Gemini 纳入说明',async()=>{
  const h=await harness(),original={result:{listing:'本机列表'}};
  const status_text={en:'Waiting for rule adoption.',zh:'等待规则采纳。'};
  h.response('status',{paired:true,partner:{state:'ready'},agy_enrollment:{state:'waiting_rules',status_text}});
  const listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.equal(listing.split('\n').at(-1),status_text.en);
  assert.ok(!listing.includes(status_text.zh));
});

test('ListAgents 原样附加协调器给当前发件人的英语摘要',async()=>{
  const h=await harness(),original={result:{listing:'本机列表'}},status_text={en:'Sent messages pending · Codex 2 queued',zh:'发件待处理'};
  h.response('status',{paired:true,partner:{state:'ready'},outbound:{status_text}});
  const listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.equal(listing.split('\n').at(-1),status_text.en);
  assert.ok(!listing.includes(status_text.zh));
});

test('Mod 不把 held 的 receive 观察当成已读，只对实际入库内容报告上下文',async()=>{
  const h=await harness(),text='[nxbridge message_id=1234-abcd]正文';
  await h.run('session.receive',{origin:{kind:'peer'},text},async()=>({consumed:'held'}));
  assert.equal(h.calls[0].state,'observed');
  await h.run('session.append',{origin:{kind:'peer'},message:{role:'user',content:[{type:'text',text}]}},async()=>({message:{role:'user',content:[]}}));assert.equal(h.calls.length,1);
  await h.run('session.append',{origin:{kind:'peer'}},async()=>({message:{role:'user',content:[{type:'text',text}]}}));assert.equal(h.calls[1].state,'contextObserved');
});


test('Mod 给原生“好久没汇报”提醒补上设置里的语言，原句保留，其他注入不动',async()=>{
  const h=await harness(),native='The user hasn\'t heard from you in a while — say in a few words what you\'re doing, then continue.';
  const remind=(extra:any={},answer:(input:any)=>any=input=>({text:input.text}))=>h.run('prompt.attachment',{type:'silent_turn_reminder',text:native,origin:{kind:'engine'},...extra},async(input:any)=>answer(input));
  const before=h.calls.length;
  h.response('settings',{merged:{language:' 简体中文 '}});
  assert.equal((await remind()).text,`${native} Use user lang as their prompt ask; default 简体中文.`);

  h.response('settings',{merged:{language:'japanese'}});assert.match((await remind()).text,/; default japanese\.$/);
  for(const merged of [{},{language:'  '},{language:3}]){h.response('settings',{merged});assert.equal((await remind()).text,`${native} Use user lang as their prompt ask.`);}

  h.response('settings',{merged:{language:'简体中文'}});
  assert.equal((await remind({agentId:'child'})).text,native);
  assert.equal((await h.run('prompt.attachment',{type:'todo_reminder',text:'todo',origin:{kind:'engine'}},async(input:any)=>({text:input.text}))).text,'todo');
  assert.equal((await remind({},()=>({text:null}))).text,null);
  assert.equal(h.calls.length,before);
});

test('Mod 主线程中断标暂停，子代理结束不改变主线程状态',async()=>{
  const h=await harness();await h.run('turn.complete',{isAborted:true});assert.equal(h.calls.find(c=>c.operation==='state').state,'paused');assert.ok(h.calls.some(c=>c.operation==='cancel_turn'));
  const count=h.calls.length;await h.run('turn.complete',{isAborted:false,agentId:'child'});assert.equal(h.calls.length,count);
});

test('Mod 仅本窗口真实用户提交恢复暂停，状态栏区分本地和配对暂停',async()=>{
  const h=await harness();await h.run('session.start',{});h.calls.length=0;
  for(const e of [{origin:{kind:'peer'}},{origin:{kind:'peer-send-message'}},{origin:{kind:'composer'},agentId:'child'},{origin:{kind:'unknown'}}])await h.run('prompt.submit',e);
  assert.equal(h.calls.some(c=>c.operation==='prompt'),false);
  await h.run('prompt.submit',{origin:{kind:'composer'},turnId:'previous',text:'用户新任务'});assert.equal(h.calls.some(c=>c.operation==='prompt'),false);
  await h.run('turn.start',{turnId:'new-user',text:'用户新任务'});assert.equal(h.calls.filter(c=>c.operation==='prompt').length,1);
  await h.run('prompt.submit',{origin:{kind:'bridge'},text:'桥接输入'});await h.run('turn.start',{turnId:'bridge-user',text:'桥接输入'});assert.equal(h.calls.filter(c=>c.operation==='prompt').length,2);
  h.response('status',{paired:true,paused:false,self:{state:'paused'},partner:{state:'ready'}});await h.tick();assert.equal(h.statuses.at(-1),'本窗口已暂停（中断后，发消息即恢复）');
  h.response('status',{paired:true,paused:true,self:{state:'paused'},partner:{state:'ready'}});await h.tick();assert.match(h.statuses.at(-1)!,/配对已暂停.*nxbridge resume/);

  h.response('status',{paired:true,paused:false,self:{state:'ready'},partner:{state:'busy'}});await h.tick();assert.equal(h.statuses.at(-1),undefined);
  h.response('status',{paired:true,paused:false,self:{state:'ready'},partner:{state:'needsHuman'}});await h.tick();assert.equal(h.statuses.at(-1),'Codex 等待人工处理（到 Codex 窗口查看）');
  h.response('status',{paired:true,paused:false,self:{state:'ready'},partner:{state:'offline'}});
  for(let i=0;i<7;i++){await h.tick();assert.equal(h.statuses.at(-1),undefined);}
  await h.tick();assert.match(h.statuses.at(-1)!,/Codex 离线超过 2 分钟/);
  h.response('status',{paired:false});await h.tick();assert.equal(h.statuses.at(-1),undefined);
  h.fail();await h.tick();assert.equal(h.statuses.at(-1),undefined);await h.tick();assert.match(h.statuses.at(-1)!,/获取不到 nxbridge 状态，后台服务可能停了：持续 2 分钟会自动请一个 AI 处理/);
  assert.ok(h.statuses.every(s=>s===undefined||!s.startsWith('nxbridge · ')));
});

test('SDK 提示按当前配置恢复暂停，不能扩大配置、开关或配对命令的人工权限',async()=>{
  const h=await harness();await h.run('session.start',{});h.calls.length=0;
  const submit=async(text:string)=>{await h.run('prompt.submit',{origin:{kind:'sdk'},text});await h.run('turn.start',{turnId:text,text});};
  h.response('config-model',{value:false});await submit('默认关闭');assert.equal(h.calls.filter(c=>c.operation==='prompt').length,0);
  h.response('config-model',{value:true});await submit('SDK 界面任务');assert.equal(h.calls.filter(c=>c.operation==='prompt').length,1);
  const sdkPrompt=h.calls.find(c=>c.operation==='prompt');
  assert.equal(sdkPrompt.sdk_user_prompt,true);assert.equal(sdkPrompt.human_turn_id,'SDK 界面任务');assert.equal(typeof sdkPrompt.human_input_at,'number');
  assert.equal(sdkPrompt.human_origin,undefined,'SDK 输入不冒充输入框来源');assert.equal(sdkPrompt.composer_credential,undefined,'SDK 输入不带本人输入凭据');
  const queries=h.calls.filter(c=>c.operation==='config-model');assert.ok(queries.every(c=>c.input.action==='get'&&c.input.key==='hosts.claude.sdk_user_prompt'));
  h.response('config-model',{value:false});await submit('关闭后输入');assert.equal(h.calls.filter(c=>c.operation==='prompt').length,1,'不沿用此前开启的缓存');
  h.response('config-model',{value:true});h.calls.length=0;
  for(const event of [{origin:{kind:'sdk'},agentId:'child'},{origin:{kind:'peer'}},{origin:{kind:'plugin'}},{origin:{kind:'model'}},{}])await h.run('prompt.submit',{...event,text:'不能恢复'});
  await h.run('turn.start',{turnId:'ignored',text:'不能恢复'});assert.equal(h.calls.some(c=>['prompt','config-model'].includes(c.operation)),false);
  h.calls.length=0;
  for(const args of ['config confirm 0123456789abcdef','on codex','pair 1234'])assert.match((await h.run('command.run',{command:'nxbridge',args,origin:{kind:'sdk'}})).text,/第三方界面.*sdk_user_prompt 只放开普通输入/);
  assert.deepEqual(h.calls.map(c=>[c.operation,c.command]),[['human-refused','config'],['human-refused','switch'],['human-refused','pair']]);
});

test('SDK 输入与开轮正文不一致时只恢复暂停，不报本轮输入来源',async()=>{
  const h=await harness();await h.run('session.start',{});h.calls.length=0;h.response('config-model',{value:true});
  await h.run('prompt.submit',{origin:{kind:'sdk'},text:'提交的正文'});await h.run('turn.start',{turnId:'other',text:'另一段正文'});
  assert.equal(h.calls.some(c=>c.operation==='prompt'&&(c.sdk_user_prompt!==undefined||c.human_turn_id!==undefined)),false);
});

test('SDK 策略读取失败、类型不符或读取期间换对话均不恢复暂停',async()=>{
  for(const mode of ['failure','type','session']){
    const h=await harness();await h.run('session.start',{});h.calls.length=0;
    if(mode==='failure')h.error('config-model',{message:'读取失败'});
    else h.response('config-model',()=>{if(mode==='session')h.session('new-session');return{value:mode==='type'?'true':true};});
    await h.run('prompt.submit',{origin:{kind:'sdk'},text:'旧输入'});await h.run('turn.start',{turnId:'new-turn',text:'旧输入'});
    assert.equal(h.calls.some(c=>c.operation==='prompt'),false,mode);
  }
});

test('Mod 配置命令只接受根输入框来源，模型接口不提供确认',async()=>{
  const h=await harness();await h.run('session.start',{});h.calls.length=0;

  const refused=[{origin:{kind:'model'}},{origin:{kind:'bridge'}},{origin:{kind:'peer'}},{origin:{kind:'plugin'}},{origin:{kind:'composer'},agentId:'child'},{origin:{kind:'sdk'}},{origin:{kind:'sdk'},surfaces:['mobile']},{origin:{kind:'sdk'},surfaces:['desktop'],agentId:'child'},{}];
  for(const {surfaces,...event} of refused as any[]){
    h.response('surfaces',surfaces??[]);
    const result=await h.run('command.run',{command:'nxbridge',args:'config confirm 0123456789abcdef',...event});assert.match(result.text,/你本人在这个 Claude 窗口的输入框里提交.*也可以运行 nxbridge config/);
  }
  assert.ok(h.calls.every(c=>c.operation==='human-refused'&&c.command==='config'&&!JSON.stringify(c).includes('0123456789abcdef')));
  assert.deepEqual(h.calls.map(c=>[c.origin,c.surfaces]),[['model',[]],['bridge',[]],['peer',[]],['plugin',[]],['composer',[]],['sdk',[]],['sdk',['mobile']],['sdk',['desktop']],['none',[]]]);

  h.calls.length=0;h.error('human-refused','broker down');assert.match((await h.run('command.run',{command:'nxbridge',args:'config pending',origin:{kind:'peer'}})).text,/输入框里提交/);

  for(const surface of ['desktop','vscode']){
    h.response('surfaces',[surface]);h.response('config',{proposal_id:'p'});
    assert.match((await h.run('command.run',{command:'nxbridge',args:'config pending',origin:{kind:'sdk'}})).text,/proposal_id/);assert.deepEqual([h.calls.at(-1).operation,h.calls.at(-1).origin,h.calls.at(-1).args],['config','composer','pending']);
  }
  h.response('surfaces',[]);
  h.response('config',{changed:true});assert.match((await h.run('command.run',{command:'nxbridge',args:'config set collaboration.implicit never',origin:{kind:'composer'}})).text,/changed/);assert.equal(h.calls.at(-1).origin,'composer');assert.equal(h.calls.at(-1).args,'set collaboration.implicit never');
  await h.run('tool.call',{tool:'mcp__nxbridge__config',action:'set',key:'collaboration.implicit',value:'never',tool_use_id:'proposal'});assert.equal(h.calls.at(-1).operation,'config-model');assert.deepEqual(h.calls.at(-1).input,{action:'set',key:'collaboration.implicit',value:'never'});
  const before=h.calls.length;assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__config',action:'list',agentId:'child'})).deny,/root session/);assert.equal(h.calls.length,before);
});

test('Mod 接管成员来源问题，返回成员答案和来源，超时或转交后不自行弹表单',async()=>{
  const h=await harness(),id='1234-abcd',text='[nxbridge message_id='+id+']正文';
  h.response('origin',{body:'正文'});h.response('create',{request_id:'q-test',status:'pending'});
  await h.run('prompt.submit',{origin:{kind:'peer'},text});await h.run('session.append',{origin:{kind:'peer'},uuid:'row'},async()=>({uuid:'row',message:{role:'user',content:[{type:'text',text}]}}));await h.run('turn.start',{turnId:'turn'});
  h.waitResult({request_id:'q-test',status:'answered',answers:{问题:'答案'},rationale:'理由'});
  let native=0;const next=async()=>{native++;return{ref:9,result:{answers:{问题:'用户'}}};};
  const result=await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'call'},next);
  assert.equal(native,0);assert.deepEqual(result.result.answers,{问题:'答案'});assert.match(result.context[0],/answered by a member, not the user.*rationale/);
  h.waitResult({request_id:'q-test',status:'answered',answers:{问题:'用户定的'},source:{kind:'user_via_native',host:'codex'}});
  const byUser=await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'call-user'},next);
  assert.equal(native,0);assert.deepEqual(byUser.result.answers,{问题:'用户定的'});assert.match(byUser.context[0],/^answered by the user in their window; request q-test$/,'成员转给用户后由用户答的，照实写成用户的回答');
  h.waitResult({status:'awaiting_user',user_routed:true});const forwarded=await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'next'},next);
  assert.equal(native,0);assert.deepEqual(forwarded.result,{questions:[],answers:{}});
  assert.equal(JSON.parse(forwarded.context[0]).user_routed,true);
  h.waitResult({status:'timed_out'});const timedOut=await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'late'},next);
  assert.deepEqual(timedOut.result,{questions:[],answers:{}});assert.equal(JSON.parse(timedOut.context[0]).status,'timed_out');
  assert.equal(h.calls.filter(c=>c.operation==='origin').length,1,'同轮来源只在实际提问时核对一次');
  assert.equal(h.calls.some(c=>c.operation==='user'),false);
  h.error('create',{code:'unknown_method',message:'旧协调器不支持成员路由'});
  const failed=await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'old-broker'},next);
  assert.match(failed.deny,/SendMessage with \[reply\]/);
  assert.equal(native,0);assert.equal(h.calls.some(c=>c.operation==='user'||c.operation==='cancel'),false);
});

test('Mod 没有本轮交办来源时交由协调器选择答题成员，协调器拒绝后也不弹原生表单',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'without-giver'});
  h.response('create',{request_id:'q-default',status:'pending'});
  h.waitResult({request_id:'q-default',status:'answered',answers:{问题:'成员答案'},rationale:'成员理由'});
  let native=0;
  const ask=(tool_use_id:string)=>h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id},async()=>{native++;return{};});
  const answered=await ask('default-peer');
  assert.deepEqual(answered.result.answers,{问题:'成员答案'});
  assert.match(answered.context[0],/answered by a member, not the user/);
  const created=h.calls.find(c=>c.operation==='create');
  assert.equal(created.peer_routing,true);assert.equal(created.turn_id,'without-giver');
  assert.equal(created.task_message_id,undefined);assert.equal(created.task_message_ids,undefined);
  h.error('create',{code:'room_respondent_required',message:'须指定答题成员'});
  assert.equal((await ask('no-default')).deny,"not asked: can't tell who gave this task. For engineering, use SendMessage with [reply] to ask the named responsible member. For a decision only the user can make, use ask_user.");
  assert.equal(native,0);assert.ok(!h.calls.some(c=>c.operation==='user'));
});

test('本窗口关了 nxbridge 时，提问照旧原生，不经后台转发',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('switch',{enabled:false,disabled:true,code:'member_disabled',message:'off'});
  await h.run('command.run',{command:'nxbridge',args:'off',origin:{kind:'composer'}});
  h.error('user',{code:'member_disabled',message:'off'});
  let native=0;await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'off-ask'},async()=>{native++;return{result:{answers:{问题:'用户'}}};});
  assert.equal(native,1);assert.equal(h.calls.some(c=>c.operation==='user'),false);
});

test('Claude 重提和撤回使用新协议，旧后台拒绝时不重试为普通提问',async()=>{
  const h=await harness();await h.run('session.start',{});
  await h.run('turn.start',{turnId:'back'});
  const ask=(args:object)=>h.run('tool.call',{tool:'mcp__nxbridge__ask_user',replaces_request_id:'old',...args});
  assert.match((await ask({tool_use_id:'empty',replaces_request_id:undefined})).deny,/Questions required/);
  assert.match((await ask({tool_use_id:'missing'})).deny,/updated questions/);
  assert.match((await ask({tool_use_id:'both',withdraw:true,questions:[]})).deny,/Omit questions/);
  h.response('user',{request_id:'old',status:'timed_out',withdrawn:true});
  const result=await ask({tool_use_id:'withdraw',withdraw:true});
  assert.equal(JSON.parse(result.result).withdrawn,true);
  const input=h.calls.find(c=>c.operation==='user');
  assert.equal(input.version,2);assert.equal(input.replaces_request_id,'old');
  assert.equal(input.withdraw,true);assert.equal(input.questions,undefined);
  h.error('user',{code:'invalid_arguments',message:'旧版后台'});
  const failure=await ask({tool_use_id:'replace',questions:[{header:'选择',question:'问题',options:[{label:'甲'},{label:'乙'}],multiSelect:false}]});
  assert.match(failure.deny,/new question instead/);
  assert.equal(h.calls.filter(c=>c.operation==='user').length,2);
  assert.deepEqual(h.nativeCalls,[]);
});

test('SDK 本轮证明按完整证明路由提问，但声明不能弹表单，也不在本地直接提问',async()=>{
  const questions=[{header:'选择',question:'问题',options:[{label:'甲'},{label:'乙'}],multiSelect:false}];
  for(const [kind,expected] of [['sdk',false],['composer',true]] as const){
    const h=await harness();
    h.response('context-start',{registered:true,owner:'user',...ROOM_CAPS});
    await h.run('session.start',{});
    h.response('config-model',{value:true});
    await h.run('prompt.submit',{origin:{kind},text:'本轮输入'});
    await h.run('turn.start',{turnId:'本轮',text:'本轮输入'});
    h.response('user',{request_id:'q-'+kind,status:'held',reason:'window_form_unavailable'});
    await h.run('tool.call',{tool:'mcp__nxbridge__ask_user',tool_use_id:'ask-'+kind,questions});
    await h.run('tool.call',{tool:'AskUserQuestion',tool_use_id:'native-'+kind,questions});
    const inputs=h.calls.filter(c=>c.operation==='user');
    assert.equal(inputs.length,2,kind);
    assert.ok(inputs.every(c=>c.form_supported===expected),kind);
    if(kind==='sdk')assert.deepEqual(h.nativeCalls,[],'SDK 界面不在本地直接弹原生提问');
  }
});

test('Claude 内联表单跨过八秒交接仍提交同一回答，仅在明确拒收时重试',async t=>{
  for(const mode of ['恢复','过期','未知']){
    const h=await harness();
    h.response('context-start',{registered:true,owner:'user',...ROOM_CAPS});
    await h.run('session.start',{});
    await h.run('prompt.submit',{origin:{kind:'composer'},text:'我的输入'});
    await h.run('turn.start',{turnId:'原轮次',text:'我的输入'});
    const items=[{id:'choice',header:'任务',question:'问题',options:[{label:'甲'},{label:'乙'}],multiSelect:false,isOther:true}];
    const expires_at=Date.now()+(mode==='过期'?5000:60000);
    h.response('user',{request_id:'inline',status:'awaiting_user',inline_form:{lease:'original',expires_at,question_items:items}});
    h.nativeResult({result:{answers:{问题:'乙'},annotations:{问题:{notes:'原批注'}}}});
    h.response('user_submit',{request_id:'inline',status:'answered',answers:{问题:'乙'}});
    const run=h.$.process.run,sleep=h.$.clock.sleep,waits:number[]=[];
    t.mock.method(h.$.clock,'sleep',async(ms:number,options:{signal:AbortSignal})=>{
      if(options)return sleep(ms,options);
      waits.push(ms);
    });
    t.mock.method(h.$.process,'run',async(...args:Parameters<typeof run>)=>{
      const result=await run(...args);
      if(JSON.parse(args[1]!.stdin!).operation!=='user_submit'||waits.length>=3)return result;
      return{exitCode:1,stderr:JSON.stringify(mode==='未知'?{code:'disconnected',uncertain:true}:{code:'native_request_reattaching'})};
    });
    const result=await h.run('tool.call',{tool:'AskUserQuestion',questions:items,tool_use_id:'inline-'+mode});
    const attempts=h.calls.filter(c=>c.operation==='user_submit');
    assert.equal(h.nativeCalls.length,1);
    assert.equal(attempts.length,mode==='恢复'?4:mode==='过期'?2:1);
    for(const [index,attempt] of attempts.entries()){
      assert.deepEqual([attempt.lease,attempt.lease_expires_at,attempt.retry,attempt.content,attempt.annotations],
        ['original',expires_at,index>0,{choice:'乙'},{问题:{notes:'原批注'}}]);
    }
    if(mode==='恢复'){
      assert.deepEqual(waits,[2000,4000,8000]);
      assert.deepEqual(result.result.answers,{问题:'乙'});
      assert.deepEqual(h.toasts,[]);
    }else{
      const receipt=JSON.parse(result.context[0]);
      assert.deepEqual(receipt.user_answers,{问题:'乙'});
      assert.deepEqual(receipt.user_annotations,{问题:{notes:'原批注'}});
      assert.equal(receipt.applied,mode==='过期'?false:undefined);
      assert.match(receipt.next_step,mode==='过期'?/did not take effect/:/not confirmed/);
      assert.equal(h.toasts.length,1);
      assert.match(h.toasts[0]!,mode==='过期'?/已过期/:/没能确认/);
    }
  }
});

test('Claude 显式用户问题转交后台时立即返回，持有当前原生租约时才弹表单',async()=>{
  const h=await harness();await h.run('session.start',{});
  await h.run('turn.start',{turnId:'t'});
  const items=[{id:'q1',header:'任务',question:'问题',options:[{label:'甲',description:'一',preview:'预览'},{label:'乙',description:'二'}],multiSelect:true,isOther:true}];
  const ask=(tool_use_id:string)=>h.run('tool.call',{tool:'mcp__nxbridge__ask_user',questions:items,tool_use_id});
  h.response('user',{request_id:'u1',status:'pending',forwarding_member_id:'m1'});
  const routed=await ask('ask1');
  assert.deepEqual(JSON.parse(routed.result),{request_id:'u1',status:'pending',forwarding_member_id:'m1'});
  assert.deepEqual(h.nativeCalls,[]);
  const call=h.calls.find(c=>c.operation==='user');
  assert.equal(call.version,1);assert.equal(call.callId,'ask1:user');assert.equal(call.turn_id,'t');
  h.response('user',{request_id:'u2',status:'needs_user',reason:'user_window_unavailable'});
  assert.equal(JSON.parse((await ask('ask2')).result).reason,'user_window_unavailable');
  assert.deepEqual(h.nativeCalls,[]);
  h.response('user',{native_allowed:true});
  assert.match((await ask('legacy')).deny,/unavailable/);
  h.response('user',{request_id:'u3',status:'awaiting_user',inline_form:{lease:'l',expires_at:Date.now()+60_000,
    question_items:items,question_intro:'Claude需要你决定：任务'}});
  h.nativeResult((e:any)=>({result:{answers:{[e.questions[0].question]:'Seattle, WA'},annotations:{[e.questions[0].question]:{notes:'用户批注'}}}}));
  h.response('user_submit',{request_id:'u3',status:'answered',answers:{问题:'Seattle, WA'},source:{kind:'user_via_native',host:'claude'}});
  const answered=await ask('ask3');
  assert.equal(JSON.parse(answered.result).status,'answered');
  assert.equal(h.nativeCalls.length,1);
  const submit=h.calls.find(c=>c.operation==='user_submit');
  assert.deepEqual(submit.content,{q1:'Seattle, WA'});assert.equal(submit.lease,'l');assert.equal(submit.turn_id,'t');
  assert.deepEqual(submit.annotations,{问题:{notes:'用户批注'}});
  assert.match((h.nativeCalls[0] as any).questions[0].question,/需要你决定：任务/);
  assert.equal((h.nativeCalls[0] as any).questions[0].options[0].preview,'预览');
  assert.ok(!h.tools.some(tool=>tool.name==='ask_member'));
});

test('Claude 内联问题弹不出表单时把原因交给后台：格式表达不了，或宿主没把表单交给原生问答工具；只在后台声明接受时发送，用户关闭或打断不带原因',async()=>{
  const h=await harness();await h.run('session.start',{});
  await h.run('turn.start',{turnId:'t'});
  const items=[{id:'q1',header:'任务',question:'问题',options:[{label:'甲',description:'一'},{label:'乙',description:'二'}],multiSelect:false,isOther:true}];
  const ask=(tool_use_id:string,signal?:AbortSignal)=>h.run('tool.call',{tool:'mcp__nxbridge__ask_user',questions:items,tool_use_id},undefined,signal);

  const inline=(id:string,question_items:unknown,supported=true)=>h.response('user',{request_id:id,status:'awaiting_user',
    inline_form:{lease:'l-'+id,expires_at:Date.now()+60_000,question_items,question_intro:'Claude需要你决定：任务',...(supported?{reason_supported:true}:{})}});
  const submitted=(id:string)=>h.calls.find(c=>c.operation==='user_submit'&&c.request_id===id);

  inline('shape',[{...items[0],isOther:false}]);h.response('user_submit',{request_id:'shape',status:'cancelled'});
  assert.equal(JSON.parse((await ask('a-shape')).result).reason,'form_shape_unsupported');
  assert.equal(submitted('shape').action,'cancel');assert.equal(submitted('shape').reason,'form_shape_unsupported');

  inline('shape-old',[{...items[0],isOther:false}],false);h.response('user_submit',{request_id:'shape-old',status:'cancelled',reason:'native_form_interrupted'});
  assert.equal(JSON.parse((await ask('a-shape-old')).result).reason,'form_shape_unsupported');
  assert.equal(submitted('shape-old').action,'cancel');assert.equal('reason' in submitted('shape-old'),false);

  inline('window',items);h.uiDirect('甲');
  h.response('user_submit',{request_id:'window',status:'cancelled',reason:'window_form_unavailable',message:'后台说明'});
  assert.deepEqual(JSON.parse((await ask('a-window')).result),{request_id:'window',status:'cancelled',reason:'window_form_unavailable',message:'后台说明'});
  assert.equal(submitted('window').action,'cancel');assert.equal(submitted('window').reason,'window_form_unavailable');
  inline('window-old',items,false);h.response('user_submit',{request_id:'window-old',status:'cancelled',reason:'native_form_interrupted'});
  assert.equal(JSON.parse((await ask('a-window-old')).result).reason,'window_form_unavailable');
  assert.equal(submitted('window-old').action,'cancel');assert.equal('reason' in submitted('window-old'),false);
  assert.equal(h.nativeCalls.length,0);

  h.uiDirect(undefined);h.uiFailure(Error('宿主表单出错'));h.nativeResult(()=>{throw Error('表单失败');});inline('failed',items);
  h.response('user_submit',{request_id:'failed',status:'cancelled'});
  assert.equal(JSON.parse((await ask('a-failed')).result).reason,undefined);
  assert.equal(submitted('failed').action,'cancel');assert.equal('reason' in submitted('failed'),false);
  h.uiFailure(undefined as any);h.nativeResult({result:{answers:{}}});inline('closed',items);
  h.response('user_submit',{request_id:'closed',status:'cancelled'});
  await ask('a-closed');
  assert.equal(submitted('closed').action,'cancel');assert.equal('reason' in submitted('closed'),false);

  inline('aborted',[{...items[0],isOther:false}]);h.response('user_submit',{request_id:'aborted',status:'cancelled'});
  await ask('a-aborted',AbortSignal.abort());
  assert.equal(submitted('aborted').action,'cancel');assert.equal('reason' in submitted('aborted'),false);

  const hostText='Error: InputValidationError: Only an option\'s label and description are shown here, not previews.';
  for(const [id,failure] of [['rejected',Error('nxbridge: $.ui.ask: no answer')],['rejected-empty',undefined]] as const){
    h.uiFailure(failure as any);h.nativeResult({ref:1,isError:true,result:hostText,text:hostText});
    inline(id,[{...items[0],options:[{label:'甲',description:'一',preview:'预览'},{label:'乙',description:'二'}]}]);
    h.response('user_submit',{request_id:id,status:'cancelled',reason:'form_shape_unsupported'});
    assert.deepEqual(await ask('a-'+id),{deny:hostText});
    assert.equal(submitted(id).action,'cancel');assert.equal(submitted(id).reason,'form_shape_unsupported');
  }

  h.uiFailure(Error('dismissed'));h.nativeResult({ref:1,isError:true,result:'The user declined to answer',text:'The user declined to answer'});inline('declined',items);
  h.response('user_submit',{request_id:'declined',status:'cancelled'});
  assert.equal(JSON.parse((await ask('a-declined')).result).status,'cancelled');
  assert.equal(submitted('declined').action,'cancel');assert.equal('reason' in submitted('declined'),false);
});

test('额度窗口读数只在宿主推来变化时记下测量时间，随原生进展交给后台，新一轮沿用不刷新；额度或账单类失败保留原始类别',async t=>{
  t.mock.timers.enable({apis:['Date'],now:3_000_000});
  const h=await harness();await h.run('session.start',{});
  await h.run('turn.start',{turnId:'q1'});
  const health=async()=>{await h.snapshot();return h.calls.at(-1).nativeHealth;};
  const windows=[{kind:'five_hour',percentUsed:100,resetsAt:'2026-12-11T05:00:00.000Z'},{kind:'seven_day',percentUsed:42.5}];

  await h.run('session.measure',{context:{},rateLimits:windows,changed:['context']});
  assert.equal(Object.hasOwn(await health(),'claudeRateLimits'),false);
  await h.run('session.measure',{context:{},rateLimits:[...windows,{kind:'',percentUsed:1},{kind:'spend_limit',percentUsed:'x'},{kind:'seven_day',percentUsed:-1},{kind:'gateway',percentUsed:5,resetsAt:'不是时间'}],changed:['rateLimits','context']});
  const measured={at:3_000_000,windows:[{type:'five_hour',percentUsed:100,resetsAt:'2026-12-11T05:00:00.000Z'},{type:'seven_day',percentUsed:42.5},{type:'gateway',percentUsed:5}]};
  assert.deepEqual((await health()).claudeRateLimits,measured);
  assert.ok(modContextSchema.shape.nativeHealth.safeParse(await health()).success,'过滤后的宿主读数符合所有入口共用的健康协议');

  t.mock.timers.tick(60_000);
  await h.run('turn.start',{turnId:'q2'});
  const next=await health();assert.equal(next.turnId,'q2');assert.deepEqual(next.claudeRateLimits,measured);

  await h.run('classic.StopFailure',{session_id:'session',error:'rate_limit',error_details:'5-hour limit reached'});
  await h.run('turn.complete',{turnId:'q2',isAborted:false});
  const failed=h.calls.filter((c:any)=>c.operation==='state').at(-1)?.nativeHealth;
  assert.equal(failed.providerFailureKind,'rate_limit');assert.equal(failed.error,'5-hour limit reached');assert.deepEqual(failed.claudeRateLimits,measured);

  t.mock.timers.tick(1000);
  await h.run('session.measure',{context:{},rateLimits:[],changed:['rateLimits']});
  assert.deepEqual((await health()).claudeRateLimits,{at:3_061_000,windows:[]});
  await h.run('turn.start',{turnId:'q3'});
  await h.run('classic.StopFailure',{session_id:'session',error:'server_error'});
  await h.run('turn.complete',{turnId:'q3',isAborted:false});
  assert.equal(Object.hasOwn(h.calls.filter((c:any)=>c.operation==='state').at(-1)?.nativeHealth??{},'providerFailureKind'),false);
});

test('额度测量不污染问答上下文：首轮之前缓存，用户和成员提问及流式等待沿用原测量时间，换会话后隔离',async t=>{
  t.mock.timers.enable({apis:['Date'],now:4_000_000});
  const control=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);
  for(const source of ['用户','成员']){
    const h=await harness(),at=Date.now(),firstQuestion=questionInputs.length;
    h.response('context-start',{owner:'user',paired:true});h.response('register',{owner:'user',paired:true});
    await h.run('session.start',{});
    const context=await control.captureContext(h.$);
    await h.run('session.measure',{rateLimits:[{kind:'five_hour',percentUsed:73.5}],changed:['rateLimits']});
    assert.equal(context.nativeHealth,undefined,'轮次外的额度测量不能伪造工作进展');
    assert.deepEqual(modContextSchema.strict().parse(context),context,'缓存不能成为问答入口不认识的顶层字段');
    const measured={at,windows:[{type:'five_hour',percentUsed:73.5}]};
    t.mock.timers.tick(1000);
    const text=source==='用户'?'用户任务':'[nxbridge message_id=1234-abcd]成员任务';
    await h.run('prompt.submit',{origin:{kind:source==='用户'?'composer':'peer'},text});
    if(source==='成员')await h.run('session.append',{origin:{kind:'peer'}},async()=>({uuid:'source-row',message:{role:'user',content:text}}));
    await h.run('turn.start',{turnId:'measured-question',text});
    const progressAt=context.nativeHealth.lastProgressAt,eventAt=context.nativeHealth.lastEventAt;
    t.mock.timers.tick(1000);
    await h.run('session.measure',{rateLimits:[{kind:'five_hour',percentUsed:1}],changed:['context']});
    await h.snapshot();
    assert.deepEqual(h.calls.at(-1).nativeHealth.claudeRateLimits,measured);
    assert.equal(context.nativeHealth.lastProgressAt,progressAt);assert.equal(context.nativeHealth.lastEventAt,eventAt);
    h.response('origin',{message_id:'1234-abcd',body:'成员任务'});
    h.response('create',{request_id:'measured-request',status:'pending'});
    h.waitResult({request_id:'measured-request',status:'answered',answers:{问题:'成员答案'},rationale:'理由'});
    h.response('user',{request_id:'measured-request',status:'awaiting_user',inline_form:{lease:'measured-lease',expires_at:Date.now()+5000,
      question_items:[{id:'q1',question:'问题',header:'决定',options:[{label:'甲',description:'一'},{label:'乙',description:'二'}],isOther:true,multiSelect:false}]}});
    h.response('user_submit',{request_id:'measured-request',status:'answered',answers:{问题:'用户答案'}});h.nativeResult({result:{answers:{问题:'甲'}}});
    const result=await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'measured-call'});
    assert.equal(result.deny,undefined);assert.deepEqual(result.result.answers,{问题:source==='用户'?'用户答案':'成员答案'});
    assert.equal(h.nativeCalls.length,source==='用户'?1:0,'用户来源保留原生表单，成员来源保持成员路由');
    const requests=questionInputs.slice(firstQuestion) as any[];
    assert.deepEqual(requests.map(input=>input.operation),source==='用户'?['user','user_submit']:['origin','create','wait']);
    for(const input of requests){
      assert.equal(Object.hasOwn(input,'claudeRateLimits'),false);
      assert.deepEqual(input.nativeHealth.claudeRateLimits,measured);
    }
    await h.run('turn.complete',{turnId:'measured-question',isAborted:true});
    assert.ok((questionInputs.slice(firstQuestion) as any[]).some(input=>input.operation==='cancel_turn'));
    h.session('fresh');await h.run('turn.start',{turnId:'fresh-turn'});await h.snapshot();
    assert.equal(Object.hasOwn(h.calls.at(-1).nativeHealth,'claudeRateLimits'),false,'不同会话不能继承旧额度缓存');
  }
});

test('已加载旧上下文在提问前迁移额度缓存，恢复的健康读数在下一轮保留原时间，未知字段仍拒绝',async t=>{
  t.mock.timers.enable({apis:['Date'],now:5_000_000});
  const control=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);
  for(const legacyNewer of [true,false]){
    const h=await harness();h.response('context-start',{owner:'user',paired:true});h.response('register',{owner:'user',paired:true});
    await h.run('session.start',{});await h.run('prompt.submit',{origin:{kind:'composer'},text:'用户任务'});await h.run('turn.start',{turnId:'old-context',text:'用户任务'});
    const context=await control.captureContext(h.$),firstQuestion=questionInputs.length;
    const canonical={at:4_990_000,windows:[{type:'five_hour',percentUsed:52}]};
    const legacy={at:legacyNewer?4_995_000:4_980_000,windows:[{type:'five_hour',percentUsed:73}]};

    context.nativeHealth.claudeRateLimits=canonical;context.claudeRateLimits=legacy;
    h.response('user',{request_id:'legacy-request',status:'answered',answers:{问题:'用户答案'}});
    const answered=await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'legacy-question'},async()=>({result:{answers:{问题:'用户答案'}}}));
    assert.deepEqual(answered.result.answers,{问题:'用户答案'});
    const request=questionInputs[firstQuestion] as any,expected=legacyNewer?legacy:canonical;
    assert.equal(request.operation,'user');assert.equal(Object.hasOwn(request,'claudeRateLimits'),false);assert.equal(Object.hasOwn(context,'claudeRateLimits'),false);
    assert.deepEqual(request.nativeHealth.claudeRateLimits,expected);
    t.mock.timers.tick(1000);await h.run('turn.start',{turnId:'after-upgrade'});await h.snapshot();
    assert.deepEqual(h.calls.at(-1).nativeHealth.claudeRateLimits,expected);
  }

  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'restored'});
  const context=await control.captureContext(h.$),measured={at:4_900_000,windows:[]};
  context.nativeHealth.claudeRateLimits=measured;
  await h.run('turn.start',{turnId:'restored-next'});await h.snapshot();assert.deepEqual(h.calls.at(-1).nativeHealth.claudeRateLimits,measured);
  context.unrecognizedField='仍须拒绝';control.protocolContext(context);
  assert.equal(context.unrecognizedField,'仍须拒绝');assert.equal(modContextSchema.strict().safeParse(context).success,false);
  delete context.unrecognizedField;
});

test('恢复和沿用的额度窗口统一过滤负读数，首轮旧缓存、健康快照和本地缓存均保留测量时间及其他字段',async t=>{
  t.mock.timers.enable({apis:['Date'],now:6_000_000});
  const control=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);
  for(const source of ['首轮旧缓存','健康快照','本地缓存']){
    const h=await harness();await h.run('session.start',{});
    const context=await control.captureContext(h.$),at=5_990_000;
    const valid={type:'five_hour',percentUsed:42.5,foreignWindow:'保留'};
    const reading={at,foreignReading:'保留',windows:[{type:'five_hour',percentUsed:-1},{...valid,resetsAt:'无效时间'},{type:'',percentUsed:20}]};
    context.nativePermission={mode:'default',observedAt:at};
    if(source==='首轮旧缓存'){
      context.claudeRateLimits=reading;assert.equal(context.nativeHealth,undefined);
    }else{
      await h.run('turn.start',{turnId:'seed'});
      if(source==='健康快照')context.nativeHealth.claudeRateLimits=reading;
      else{
        await h.run('session.measure',{changed:['rateLimits'],rateLimits:[{kind:'five_hour',percentUsed:1}]});
        Object.assign(context.nativeHealth.claudeRateLimits,reading);delete context.nativeHealth;
      }
    }
    await h.run('turn.start',{turnId:'restored'});await h.snapshot();
    const expected={at,foreignReading:'保留',windows:[valid]};
    assert.deepEqual(h.calls.at(-1).nativeHealth.claudeRateLimits,expected,source);
    assert.deepEqual(context.nativePermission,{mode:'default',observedAt:at});
    h.response('answer',{request_id:'restored-question',status:'answered'});
    const result=await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'restored-question',answers:{问题:'答案'},rationale:'理由',tool_use_id:'restored-answer'});
    assert.equal(JSON.parse(result.result).status,'answered');
    assert.deepEqual(h.calls.findLast(c=>c.operation==='answer').nativeHealth.claudeRateLimits,expected);
    t.mock.timers.tick(1000);await h.run('turn.start',{turnId:'carried'});await h.snapshot();
    assert.deepEqual(h.calls.at(-1).nativeHealth.claudeRateLimits,expected,'后续轮次继续沿用清理后的原时间');
  }
});

test('旧内存 Mod 的报文经兼容入口完成 MCP 提问、答题及成员流式等待，负额度窗口不改变来源或表单租约',async()=>{
  for(const source of ['MCP 用户','成员','成员答复','用户代答']){
    const h=await harness(),operations:string[]=[],canonical={at:Date.now(),windows:[{type:'five_hour',percentUsed:42}]};
    h.response('context-start',{owner:'user',paired:true});h.response('register',{owner:'user',paired:true});
    await h.run('session.start',{});await h.run('session.measure',{changed:['rateLimits'],rateLimits:[{kind:'five_hour',percentUsed:42}]});
    const adapt=(text:string)=>{
      const current=JSON.parse(text);sentQuestionSchema.parse(current);

      const legacy={...current,claudeRateLimits:{at:canonical.at+100,windows:[{type:'five_hour',percentUsed:99}]},
        nativeHealth:{...current.nativeHealth,claudeRateLimits:{...current.nativeHealth.claudeRateLimits,windows:[...current.nativeHealth.claudeRateLimits.windows,{type:'five_hour',percentUsed:-1}]}}};
      assert.equal(sentQuestionSchema.safeParse(legacy).success,false);
      const parsed=modQuestionControlSchema.parse(JSON.parse(JSON.stringify(legacy)));
      assert.deepEqual(parsed,current);assert.deepEqual(parsed.nativeHealth?.claudeRateLimits?.windows,canonical.windows);
      operations.push(parsed.operation);return JSON.stringify(parsed);
    };
    const processRun=h.$.process.run,processSpawn=h.$.process.spawn;
    h.$.process.run=(args,options)=>processRun(args,args.at(-1)==='question-control'?{...options,stdin:adapt(options!.stdin!)}:options);
    h.$.process.spawn=async function*(options){return yield* processSpawn({...options,input:adapt(options.input)});};
    const text=source==='成员'?'[nxbridge message_id=1234-abcd]成员任务':'用户任务';
    await h.run('prompt.submit',{origin:{kind:source==='成员'?'peer':'composer'},text});
    if(source==='成员')await h.run('session.append',{origin:{kind:'peer'}},async()=>({uuid:'old-row',message:{role:'user',content:text}}));
    await h.run('turn.start',{turnId:'old-wire',text});
    const questions=[{id:'q1',question:'问题',header:'决定',options:[{label:'甲',description:'一'},{label:'乙',description:'二'}],isOther:true,multiSelect:false}];
    h.response('user',{request_id:'old-user',status:'awaiting_user',inline_form:{lease:'old-lease',expires_at:Date.now()+5000,question_items:questions}});
    h.response('user_submit',{request_id:'old-user',status:'answered',answers:{问题:'用户答案'}});h.nativeResult({result:{answers:{问题:'甲'}}});
    h.response('origin',{message_id:'1234-abcd',body:'成员任务'});h.response('create',{request_id:'old-peer',status:'pending'});
    h.waitResult({request_id:'old-peer',status:'answered',answers:{问题:'成员答案'},rationale:'成员理由'});
    if(source==='成员答复'||source==='用户代答'){
      h.response('answer',source==='成员答复'?{request_id:'old-question',status:'answered'}:{request_id:'old-question',status:'awaiting_user',form_lease:'old-answer-lease',questions});
      h.response('answer_user',{request_id:'old-question',status:'answered'});
      const result=await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'old-question',action:source==='成员答复'?'answer':'needs_user',
        ...(source==='成员答复'?{answers:{问题:'成员答案'}}:{}),rationale:'成员理由',tool_use_id:'old-answer'});
      assert.equal(result.deny,undefined);const receipt=JSON.parse(result.result);assert.equal(receipt.status,'answered');
      assert.equal(h.nativeCalls.length,source==='成员答复'?0:1);
      const answer=h.calls.findLast(c=>c.operation==='answer');assert.equal(answer.turn_id,'old-wire');assert.equal(answer.input.request_id,'old-question');
      if(source==='用户代答'){
        assert.deepEqual(receipt.user_answers,{问题:'甲'});
        const submitted=h.calls.findLast(c=>c.operation==='answer_user');assert.equal(submitted.form_lease,'old-answer-lease');assert.equal(submitted.callId,'old-answer:user');
        assert.deepEqual(submitted.input.answers,{问题:'甲'});
      }else assert.deepEqual(answer.input.answers,{问题:'成员答案'});
      assert.deepEqual(operations,source==='成员答复'?['answer']:['answer','answer_user']);continue;
    }
    const result=await h.run('tool.call',{tool:source==='MCP 用户'?'mcp__nxbridge__ask_user':'AskUserQuestion',questions,tool_use_id:'old-call'});
    assert.equal(result.deny,undefined);
    if(source==='MCP 用户'){assert.equal(JSON.parse(result.result).status,'answered');assert.equal(h.nativeCalls.length,1);}
    else{assert.deepEqual(result.result.answers,{问题:'成员答案'});assert.equal(h.nativeCalls.length,0);assert.match(result.context[0],/answered by a member/);}
    assert.deepEqual(operations,source==='MCP 用户'?['user','user_submit']:['origin','create','wait']);
  }
});

test('Mod 延后核对仍拒绝正文冒用，来源核对期间换对话、轮次或追加正文时不弹出旧问题',async()=>{
  for(const change of ['body','session','turn','append']){
    const h=await harness(),text='[nxbridge message_id=1234-abcd]实际正文';await h.run('session.start',{});
    await h.run('prompt.submit',{origin:{kind:'peer'},text});
    await h.run('session.append',{origin:{kind:'peer'},uuid:'row'},async()=>({uuid:'row',message:{role:'user',content:[{type:'text',text}]}}));
    await h.run('turn.start',{turnId:'original'});
    assert.equal(h.calls.some(c=>c.operation==='origin'),false);
    h.response('origin',async()=>{
      if(change==='session')h.session('fresh');
      if(change==='turn')await h.run('turn.start',{turnId:'fresh'});
      if(change==='append')await h.run('session.append',{origin:{kind:'peer'},uuid:'replacement'},async()=>({uuid:'replacement',message:{role:'user',content:[{type:'text',text:'[nxbridge message_id=1234-abcd]改写后的正文'}]}}));
      return{body:change==='body'?'另一个任务':'实际正文'};
    });
    let native=0;const result=await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'source'},async()=>{native++;return{result:{answers:{问题:'用户'}}};});
    assert.equal(native,0);
    const created=h.calls.find(c=>c.operation==='create');
    if(change==='body'){assert.equal(created.task_message_id,undefined);assert.deepEqual(created.task_message_ids,[]);}
    else{assert.equal(created,undefined);assert.match(result.deny,/origin context changed/);}
  }
});

test('Mod 内建提问需要本轮用户证据，子代理不能弹根表单；答题保留原生 schema',async()=>{
  const h=await harness();h.response('register',{owner:'user',paired:true});h.response('context-start',{owner:'user',paired:true});await h.run('session.start',{});
  await h.run('prompt.submit',{origin:{kind:'composer'},text:'用户任务'});await h.run('turn.start',{turnId:'human',text:'用户任务'});
  h.response('user',{request_id:'q-held',status:'needs_user',reason:'native_form_unavailable'});
  let native=0;const held=await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'root-question'},async()=>{native++;return{result:{answers:{问题:'用户'}}};});
  assert.deepEqual(held.result,{questions:[],answers:{}});
  assert.deepEqual(JSON.parse(held.context[0]),{request_id:'q-held',status:'needs_user',reason:'native_form_unavailable'});
  const child=await h.run('tool.call',{tool:'AskUserQuestion',agentId:'child',questions:[]},async()=>{native++;return{};});
  assert.match(child.deny,/root session/);
  assert.equal(native,0);assert.ok(!h.calls.some(c=>c.operation==='create'));assert.ok(!h.calls.some(c=>c.question_diagnostics),'用户自己的提问不上报来源诊断');
  const user=h.calls.filter(c=>c.operation==='user');assert.equal(user.length,1);assert.equal(user[0].turn_id,'human');
  h.response('answer',{request_id:'q',status:'answered',expires_at:'2026-12-07T07:35:53.982Z'});
  const answered=await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'q',answers:{问题:'答案'},rationale:'理由',tool_use_id:'answer'});
  assert.equal(JSON.parse(answered.result).status,'answered');assert.equal(JSON.parse(answered.result).expires_at,'2026-12-07T07:35:53Z','给模型的期限只到秒，截断不进位');assert.equal(h.calls.at(-1).callId,'answer');
});

test('未组队的 Claude 保留本人根轮次的内建表单，后续未核验轮次不能借用资格',async()=>{
  const h=await harness();
  h.response('register',{owner:'user',paired:false});h.response('context-start',{owner:'user',paired:false});
  h.error('user',{code:'not_paired',message:'未加入房间'});
  await h.run('session.start',{});
  await h.run('prompt.submit',{origin:{kind:'composer'},text:'用户任务'});await h.run('turn.start',{turnId:'human',text:'用户任务'});
  let native=0;
  const invoke=(tool_use_id:string)=>h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id},async()=>{native++;return{};});
  await invoke('verified');assert.equal(native,1);
  await h.run('turn.start',{turnId:'unverified',text:'后台唤醒'});
  h.error('create',{code:'room_respondent_required',message:'须指定答题成员'});
  const held=await invoke('unverified');assert.equal(native,1);assert.match(held.deny,/SendMessage with \[reply\]/);
  assert.equal(h.calls.filter(c=>c.operation==='user').length,1);
});

for(const kind of ['command','bridge','fold'])test('用户窗口保留原生提问且不增加人工额度：'+kind,async()=>{
  const h=await harness();
  h.response('register',{owner:'user'});h.response('context-start',{owner:'user'});
  await h.run('session.start',{});
  const turnId='local',text=kind==='command'?'/review':'用户补充',origin={kind:kind==='bridge'?'bridge':'composer'};
  if(kind==='fold')await h.run('turn.start',{turnId,text:'上一项'});
  await h.run('prompt.submit',{origin,text,...(kind==='command'?{command:{name:'review'}}:kind==='fold'?{turnId}:{})});
  if(kind==='fold')await h.run('session.append',{origin,door:'delivery'},async()=>({message:{type:'attachment',role:'user',
    name:'queued_command',content:[{type:'text',text:'while you were working:\n'+text+'\n\nThis is how Claude Code surfaces'}]}}));
  else await h.run('turn.start',{turnId,text:kind==='command'?'<command-name>/review</command-name>':text});
  let native=0;
  await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'ask'},async()=>{native++;return{};});
  assert.equal(native,1);assert.ok(!h.calls.some(c=>c.operation==='create'||c.human_turn_id));
});

test('问题提交时后台刚关闭，沿用关闭回执',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('user',{disabled:true,code:'member_disabled'});
  const result=await h.run('tool.call',{tool:'mcp__nxbridge__ask_user',questions:[],tool_use_id:'disabled'});
  assert.equal(JSON.parse(result.result).disabled,true);
});

test('Mod 升级用保存的问题原生提问，经内部入口回填，重试不再弹表单',async()=>{
  const h=await harness();await h.run('session.start',{});
  const original=[{question:'问题',header:'决定',options:[{label:'甲',description:'一'},{label:'乙',description:'二'}],multiSelect:false}];
  h.response('answer',{request_id:'q',status:'awaiting_user',questions:original});h.response('answer_user',{request_id:'q',status:'answered'});
  const result=await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'q',action:'ask_user',tool_use_id:'upgrade'});
  assert.equal(JSON.parse(result.result).status,'answered');assert.deepEqual(JSON.parse(result.result).user_answers,{问题:'用户'});assert.deepEqual(h.nativeCalls,[{tool:'AskUserQuestion',questions:original}]);assert.equal(h.calls.at(-1).operation,'answer_user');assert.equal(h.calls.at(-1).callId,'upgrade:user');
  h.response('answer',{request_id:'q',status:'awaiting_user',replayed:true});await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'q',action:'ask_user',tool_use_id:'upgrade'});assert.equal(h.nativeCalls.length,1);
  assert.equal(h.calls.find(c=>c.operation==='answer').turn_id,undefined,'轮次外不编造轮次');
  await h.run('turn.start',{turnId:'asking'});
  await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'q2',action:'ask_user',tool_use_id:'in-turn'});
  assert.equal(h.calls.findLast(c=>c.operation==='answer').turn_id,'asking','升级为用户表单时带上当前根轮次，后台只按这一轮取消');
});

test('Mod 展开子代理 prompt，保留 model/effort，失败拒绝启动',async()=>{
  const h=await harness(),input={prompt:'任务 nxref:msg:source',model:'haiku',effort:0,tool_use_id:'spawn',parentAgentId:'child'};
  h.response('ref-expand',{text:'任务 完整正文'});let received:any,count=0;
  await h.run('agent.spawn',input,async(e:any)=>{count++;received=e;return{agentId:'new'};});
  assert.deepEqual(received,{...input,prompt:'任务 完整正文'});assert.equal(h.calls.at(-1).operation,'ref-expand');
  h.fail();assert.match((await h.run('agent.spawn',input,async()=>{count++;})).deny,/^nxref not expanded: .*; fix ref or inline text$/);assert.equal(count,1);
});

test('Mod 继续已有子代理时拒绝实际引用改写，空引用和无引用原样通过',async()=>{
  const h=await harness(),reason='nxref is not expanded when continuing an existing subagent; resend with the needed text inline';
  const input={prompt:'任务 nxref:msg:source',resume:'existing',model:'haiku',effort:0,tool_use_id:'continue',parentAgentId:'parent'};
  h.response('ref-expand',{text:'任务 完整正文'});let count=0;
  const denied=await h.run('agent.spawn',input,async()=>{count++;return{agentId:'existing'};});
  assert.equal(denied.deny,reason);assert.equal(count,0);
  let received:any;
  const plain={...input,prompt:'继续任务'};
  await h.run('agent.spawn',plain,async(e:any)=>{count++;received=e;return{agentId:'existing'};});
  assert.equal(received,plain);assert.equal(count,1);
  const mention={...input,prompt:'说明 nxref: 的用途'};
  h.response('ref-expand',{text:mention.prompt});
  await h.run('agent.spawn',mention,async(e:any)=>{count++;received=e;return{agentId:'existing'};});
  assert.equal(received,mention);assert.equal(count,2);
});

for(const type of [{workflow:'workflow-id'},{isTeammate:true},{fork:true,tool_use_id:''},{}])
test('Mod 非继续运行的子代理仍展开引用并保留原生类型：'+JSON.stringify(type),async()=>{
  const h=await harness(),input={prompt:'任务 nxref:msg:source',model:'haiku',effort:0,tool_use_id:'spawn',...type};
  h.response('ref-expand',{text:'任务 完整正文'});let received:any;
  await h.run('agent.spawn',input,async(e:any)=>{received=e;return{agentId:'new'};});
  assert.deepEqual(received,{...input,prompt:'任务 完整正文'});
});

test('Mod 原生表单保留多题、预览和批注，ui.ask 字符串解析失败不丢失已提交答案',async()=>{
  const h=await harness();await h.run('session.start',{});
  const questions=[{question:'多选？',header:'选择',multiSelect:true,options:[{label:'甲',description:'说明甲',preview:'原始预览'},{label:'乙',description:'说明乙'}]},{question:'补充？',header:'补充',multiSelect:false,options:[{label:'是',description:'确认'},{label:'否',description:'拒绝'}]}];
  const native={answers:{'多选？':'甲, 乙','补充？':'是'},annotations:{'多选？':{notes:'原生批注'}}};
  h.response('answer',{request_id:'multi',status:'awaiting_user',questions});h.response('answer_user',{request_id:'multi',status:'answered'});h.nativeResult({result:native});h.uiFailure(Error('宿主字符串解析失败'));
  const result=await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'multi',action:'ask_user',tool_use_id:'multi-answer'});
  assert.deepEqual(h.nativeCalls,[{tool:'AskUserQuestion',questions}]);
  assert.deepEqual(JSON.parse(result.result).user_answers,native.answers);assert.deepEqual(JSON.parse(result.result).user_annotations,native.annotations);
  assert.equal(h.calls.some(call=>call.operation==='create'),false);
});

test('Mod 表单失败释放升级，提交失败保留用户答案，已提交但回执丢失返回终态',async()=>{
  for(const scenario of ['incomplete','incomplete-cancel-failed','throw','submit-failed','ack-lost','upgrade-ack-lost']){
    const h=await harness();await h.run('session.start',{});
    h.response('answer',{request_id:'q',status:'awaiting_user',form_lease:'local-form-lease',questions:[{question:'问题',header:'决定',options:[{label:'甲',description:'一'},{label:'乙',description:'二'}],multiSelect:false}]});h.response('cancel',{request_id:'q',status:'cancelled'});
    const native={result:{answers:{问题:'用户完整答案'},annotations:{问题:{备注:'原文'}}}};
    h.nativeResult(scenario.startsWith('incomplete')?{result:{}}:scenario==='throw'?Error('表单失败'):native);
    if(scenario==='incomplete-cancel-failed')h.error('cancel',{code:'disconnected',message:'connection lost',uncertain:true});
    if(['submit-failed','ack-lost'].includes(scenario))h.error('answer_user',{code:'timeout',message:'confirmation timeout',uncertain:true});
    if(scenario==='ack-lost')h.response('get',{request_id:'q',status:'answered',answers:{q:{answers:['用户完整答案']}},source:{kind:'user_via_claude'}});
    if(scenario==='submit-failed')h.response('get',{request_id:'q',status:'awaiting_user'});
    if(scenario==='upgrade-ack-lost')h.error('answer',{code:'timeout',message:'confirmation timeout',uncertain:true});
    const result=await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'q',action:'ask_user',tool_use_id:'upgrade'});
    assert.equal(h.calls.some(call=>call.operation==='cancel'),scenario.startsWith('incomplete')||scenario==='throw');
    assert.equal(h.calls.some(call=>call.operation==='get'),['submit-failed','ack-lost'].includes(scenario));
    if(scenario==='ack-lost'){
      const receipt=JSON.parse(result.result);assert.equal(receipt.status,'answered');assert.deepEqual(receipt.user_answers,native.result.answers);assert.deepEqual(receipt.user_annotations,native.result.annotations);
    }else{
      if(scenario==='upgrade-ack-lost')assert.match(result.deny,/not confirmed.*question_id=q.*call_id=upgrade/);
      else{
        const receipt=JSON.parse(result.result);
        assert.equal(receipt.request_id,'q');
        if(scenario==='incomplete-cancel-failed'){assert.equal(receipt.status,'awaiting_user');assert.match(receipt.next_step,/native form returned no full answers/);assert.equal(receipt.confirmation_unavailable,true);}
        else if(scenario==='submit-failed'){assert.equal(receipt.confirmation_unavailable,true);assert.equal(receipt.form_lease,undefined);}
        else assert.equal(receipt.status,'cancelled');
        if(scenario==='submit-failed'){assert.deepEqual(receipt.user_answers,native.result.answers);assert.deepEqual(receipt.user_annotations,native.result.annotations);}
      }
    }
    if(scenario==='upgrade-ack-lost')assert.equal(h.nativeCalls.length,0);
  }
  const h=await harness();await h.run('session.start',{});h.error('answer',{code:'awaiting_user',message:'native user answer pending'});
  await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'q',action:'ask_user',tool_use_id:'other'});
  assert.equal(h.calls.some(c=>c.operation==='cancel'),false,'确定拒绝的重复升级不能取消正在进行的表单');
});

test('Mod 状态命令只返回简短人类文本，共用模型兜底',async()=>{
  const h=await harness();h.response('status-human',{text:'nxbridge：已配对\n搭档：就绪'});
  assert.deepEqual(await h.run('command.run',{command:'nxbridge'}),{text:'nxbridge：已配对\n搭档：就绪'});assert.equal(h.calls.at(-1).operation,'status-human');
  const errors=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/errors.js')).href);
  const {MODEL_ERROR_FALLBACK,referenceDeny}=await import('../integration/mcp/model-output.js');
  assert.equal(errors.modelMessage(Error('未映射错误')),MODEL_ERROR_FALLBACK);assert.equal(errors.referenceDeny('reason'),referenceDeny('reason'));
});

test('后台出错时 Mod 读 stderr 最后一个 JSON 行，前面的运行时警告不影响 code、phase 与 uncertain',async()=>{
  const errors=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/errors.js')).href);
  const line=JSON.stringify({code:'storage_busy',message:'存储忙',model_message:'busy',uncertain:false,phase:'prepare'});
  const parsed=errors.processError('(node:1) ExperimentalWarning: x\r\n'+line+'\r\n','failed');
  assert.deepEqual({code:parsed.code,model_message:parsed.model_message,uncertain:parsed.uncertain,phase:parsed.phase,message:parsed.message},{code:'storage_busy',model_message:'busy',uncertain:false,phase:'prepare',message:'存储忙'});
  const raw=errors.processError('崩溃了','failed');assert.equal(raw.message,'崩溃了');assert.equal(raw.uncertain,true);assert.equal(raw.code,undefined);
});
test('真实问答控制入口显式输出模型错误字段，Mod 保留原因而不读取人类 message',async()=>{
  const child=spawnSync(process.execPath,['--no-warnings',path.join(PACKAGE_ROOT,'dist','question-control.js')],{input:JSON.stringify({operation:'invalid'}),encoding:'utf8',windowsHide:true});
  assert.equal(child.status,1);const detail=JSON.parse(child.stderr.trim());assert.equal(detail.code,'invalid_arguments');assert.equal(typeof detail.message,'string');assert.match(detail.model_message,/operation:/);assert.doesNotMatch(detail.model_message,/\p{Script=Han}/u);
  const h=await harness();await h.run('session.start',{});h.error('answer',{...detail,message:'不能将人类中文错误作为模型提示'});
  const result=await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'q',answers:{问题:'答案'},rationale:'理由',tool_use_id:'answer'});
  assert.ok(result.deny.endsWith(detail.model_message));assert.doesNotMatch(result.deny,/不能将人类中文错误/);
});

test('真实问答辅助程序忽略未知字段和伪造身份，始终要求原生身份',()=>{
  const entry=path.join(PACKAGE_ROOT,'dist','question-control.js'),legacy={operation:'user',version:1,sessionId:'unregistered-legacy-window',inbox:'legacy-inbox',
    turn_id:'legacy-turn',questions:[{question:'旧窗口的问题'}],claudeRateLimits:{at:1,windows:[]},
    nativeHealth:{turnId:'legacy-turn',state:'running',lastProgressAt:1,lastEventAt:1,tools:[],claudeRateLimits:{at:1,windows:[{type:'five_hour',percentUsed:-1}]}}};
  const invoke=(input:unknown)=>{
    const child=spawnSync(process.execPath,['--no-warnings',entry],{input:JSON.stringify(input),encoding:'utf8',windowsHide:true});
    assert.equal(child.status,1);return JSON.parse(child.stderr.trim());
  };
  const accepted=invoke(legacy);
  assert.notEqual(accepted.code,'invalid_arguments','已知旧缓存应通过协议适配，继续执行原有原生身份核验');
  assert.ok(['claude_identity_missing','claude_session_unverified','process_identity_unknown'].includes(accepted.code),accepted.code);
  for(const extra of [{unexpected:'未知字段'},{actor:{host:'claude'},composer_credential:'forged'}]){
    assert.equal(invoke({...legacy,...extra}).code,accepted.code);
  }
});

test('Mod 根模型状态去重，数字零保留，子代理 step 不污染；只捕获完成的最终答案',async()=>{
  const h=await harness();await h.run('session.start',{});h.calls.length=0;
  const drain=async(e:any)=>{for await(const _ of h.run('turn.step',e,async function*(){yield{type:'test'};})){};};
  await drain({model:'opus',effort:0});await drain({model:'opus',effort:0});await drain({model:'haiku',agentId:'child',effort:'low'});
  assert.equal(h.calls.length,1);assert.equal(h.calls[0].effort,0);
  await drain({model:'opus-next'});assert.equal(h.calls.at(-1).effort,null);
  h.response('messages',[{role:'assistant',text:'中间',toolUses:[{}]},{role:'assistant',text:'最终答案',toolUses:[]}]);
  await h.run('turn.complete',{agentId:'child',isAborted:false});assert.equal(h.calls.at(-1).operation,'ref-capture');assert.equal(h.calls.at(-1).text,'最终答案');
  const count=h.calls.length;await h.run('turn.complete',{agentId:'child',isAborted:true});assert.equal(h.calls.length,count);
});

test('Mod 开关：本窗口关闭后不登记、不注入、不发信，只保留开关和状态；模型按用户要求可开可关',async()=>{
  const h=await harness();h.response('session-model','claude-sonnet-4-6');await h.run('session.start',{});

  h.response('switch',{member_id:'codex-peer',enabled:true,message:'已开启'});
  assert.equal((await h.run('tool.call',{tool:'mcp__nxbridge__set_enabled',target_member_id:'codex-peer',enabled:true,user_requested:true})).result,'已开启');
  assert.deepEqual([h.calls.at(-1).operation,h.calls.at(-1).target_member_id,h.calls.at(-1).enabled,h.calls.at(-1).user_requested,h.calls.at(-1).origin],['switch','codex-peer',true,true,undefined]);
  let count=h.calls.length;
  for(const input of [{target:'partner',enabled:false},{target:'partner',enabled:false,user_requested:false},{target:'other',enabled:false,user_requested:true},{target:'partner',enabled:'false',user_requested:true}])assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__set_enabled',...input})).deny,/need target/);
  assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__set_enabled',target:'partner',enabled:false,user_requested:true,agentId:'child'})).deny,/root session/);assert.equal(h.calls.length,count);
  h.response('switch',{member_id:'codex-peer',enabled:false,message:'已关闭'});
  assert.equal((await h.run('tool.call',{tool:'mcp__nxbridge__set_enabled',target:'partner',enabled:false,user_requested:true})).result,'已关闭');
  assert.deepEqual([h.calls.at(-1).operation,h.calls.at(-1).target,h.calls.at(-1).enabled,h.calls.at(-1).user_requested,h.calls.at(-1).origin],['switch','partner',false,true,undefined]);

  h.response('status',{paired:true,paused:false,self:{state:'ready'},partner:{state:'ready',enabled:false}});await h.tick();assert.match(h.statuses.at(-1)!,/Codex 的 nxbridge 已关闭.*\/nxbridge on codex/);

  assert.match((await h.run('command.run',{command:'nxbridge',args:'on codex'})).text,/你本人在这个 Claude 窗口的输入框里提交.*nxbridge on codex/);
  assert.deepEqual([h.calls.at(-1).operation,h.calls.at(-1).command,h.calls.at(-1).origin],['human-refused','switch','none']);
  h.response('switch',{member_id:'codex-peer',enabled:true,message:'已开启'});
  assert.equal((await h.run('command.run',{command:'nxbridge',args:'on codex',origin:{kind:'composer'}})).text,'已开启');
  assert.deepEqual([h.calls.at(-1).operation,h.calls.at(-1).target,h.calls.at(-1).enabled,h.calls.at(-1).origin],['switch','partner',true,'composer']);
  for(const action of ['off','on']){
    await h.run('command.run',{command:'nxbridge',args:action+' gemini',origin:{kind:'composer'}});
    const call=h.calls.at(-1);
    assert.deepEqual([call.operation,call.host,call.enabled,call.origin],['switch','agy',action==='on','composer']);
  }

  h.response('surfaces',['vscode']);
  assert.equal((await h.run('command.run',{command:'nxbridge',args:'on codex',origin:{kind:'sdk'}})).text,'已开启');
  assert.deepEqual([h.calls.at(-1).operation,h.calls.at(-1).origin],['switch','composer']);
  h.response('surfaces',[]);

  h.response('switch',{member_id:'self',enabled:false,message:'本窗口已关闭'});
  await h.run('command.run',{command:'nxbridge',args:'off',origin:{kind:'composer'}});
  count=h.calls.length;
  const sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'任务',tool_use_id:'off'});assert.equal(sent.result.success,false);assert.match(sent.result.display,/已关闭/);
  assert.deepEqual((await ruleBlock(h)).blocks,[]);assert.equal((await ruleInput(h)).context,undefined);
  assert.equal((await h.run('prompt.attachment',{type:'silent_turn_reminder',text:'原句',origin:{kind:'engine'}},async(input:any)=>({text:input.text}))).text,'原句');
  await h.run('turn.start',{turnId:'off-turn'});await h.run('turn.complete',{turnId:'off-turn',isAborted:false});
  assert.equal(h.calls.length,count);
  h.response('status',{paired:true,disabled:true,code:'member_disabled',enabled:false});await h.tick();assert.match(h.statuses.at(-1)!,/本窗口的 nxbridge 已关闭.*\/nxbridge on/);

  h.response('switch',{member_id:'self',enabled:true,message:'本窗口已开启'});
  assert.equal((await h.run('command.run',{command:'nxbridge',args:'on',origin:{kind:'composer'}})).text,'本窗口已开启');
  count=h.calls.length;assert.ok((await ruleBlock(h)).blocks.length);assert.equal(h.calls.length,count);
  await h.snapshot();assert.equal(h.calls.at(-1).neutral_rules_capability,undefined);
});

test('Mod 状态栏：模型服务挡住 Codex 时只说原因和最近一次时间，先于派生的等待和集成提示，不给中断或恢复命令',async()=>{
  const h=await harness();await h.run('session.start',{});
  const at=Date.parse('2026-11-09T07:28:00Z'),clock=new Date(at).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'});
  const health=(modelRequest:any)=>({paired:true,self:{state:'ready'},partner:{state:'busy',health:{state:'silent',turnId:'t',lastProgressAt:at-60000,tools:[],modelRequest},delivery_wait:{state:'waiting_native_interaction',message:'等待'}},integrationIssues:['hooks_missing']});
  h.response('status',health({state:'retrying',kind:'http',statusCode:503,at,source:'native-log',blocking:true}));await h.tick();
  const line=h.statuses.at(-1)!;assert.match(line,/模型服务暂时不可用（返回 503）.*正在自动重试.*最近一次/);assert.ok(line.includes(clock));assert.doesNotMatch(line,/recover|中断|nxbridge status|原因未知/);
  h.response('status',health({state:'retrying',kind:'auth',statusCode:401,at,source:'native-log',blocking:true}));await h.tick();assert.match(h.statuses.at(-1)!,/拒绝了登录凭据.*检查 Codex 的登录或密钥/);
  h.response('status',health({state:'failed',kind:'quota',statusCode:429,at,source:'native-log',blocking:true}));await h.tick();assert.match(h.statuses.at(-1)!,/这一轮已停止：模型服务限流或额度不足/);

  h.response('status',health({state:'failed',kind:'http',statusCode:503,at,source:'native-log',blocking:false}));await h.tick();assert.doesNotMatch(h.statuses.at(-1)??'',/模型服务/);
});

test('Mod 状态栏：Codex 这一轮失败时写出模型服务给的原因，原生重试用尽时说明已重试到上限',async()=>{
  const h=await harness();await h.run('session.start',{});
  const at=Date.parse('2026-11-10T08:53:38Z'),failed=(health:object)=>({paired:true,self:{state:'ready'},partner:{state:'ready',health:{state:'failed',turnId:'t',lastProgressAt:at-1000,tools:[],...health}}});
  h.response('status',failed({error:'exceeded retry limit, last status: 429 Too Many Requests',modelRequest:{state:'failed',kind:'quota',statusCode:429,at,source:'native-log',blocking:false}}));await h.tick();
  assert.match(h.statuses.at(-1)!,/^Codex 这一轮失败：模型服务限流或额度不足（返回 429），已重试到上限，最近一次 .*（运行 nxbridge status 查看）$/);
  h.response('status',failed({error:'context window exceeded'}));await h.tick();assert.equal(h.statuses.at(-1),'Codex 这一轮执行失败（运行 nxbridge status 查看）');

  const rejected=JSON.stringify({type:'error',status:400,error:{type:'invalid_request_error',message:"The 'gpt-6.1-sol' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again."}});
  for(const modelRequest of [{state:'succeeded',kind:'http',statusCode:200,at,source:'native-log'},{state:'failed',kind:'http',statusCode:400,at,source:'native-log'}]){
    h.response('status',failed({error:rejected,modelRequest}));await h.tick();
    assert.equal(h.statuses.at(-1),'Codex 这一轮失败：模型服务返回 400，说当前模型要求更新版本的 Codex；持续出现就需要升级 Codex 或换用其他模型（运行 nxbridge status 查看）');
  }
  h.response('status',failed({error:JSON.stringify({type:'error',status:400,error:{type:'invalid_request_error',message:'bad field'}})}));await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 这一轮失败：模型服务拒绝了请求（返回 400）（运行 nxbridge status 查看）');
});


function noticeLedger(h:Awaited<ReturnType<typeof harness>>){
  const notices:any[]=[],pending=()=>notices.filter(n=>!n.admitted&&n.eligible!==false);
  h.response('monitor',()=>{const list=pending();return{notices:list.length?[{id:list[0].id,source:list[0].source,tier:list.some(n=>n.wake)?4:3,wake:list.some(n=>n.wake===true)}]:[]};});
  h.response('monitor-prepare',(input:any)=>{
    const anchor=pending().find(n=>n.id===input.notice_id);if(!anchor)return{notices:[]};
    const batch=[anchor,...pending().filter(n=>n!==anchor)];for(const n of batch)Object.assign(n,{admitted:true,batch:anchor.id,state:'unknown'});
    return{notices:[{id:anchor.id,source:anchor.source,wake:batch.some(n=>n.wake===true),message:batch.map(n=>n.message).join('\n'),componentIds:batch.map(n=>n.id)}]};
  });
  h.response('monitor-ack',(input:any)=>{const batch=notices.find(n=>n.id===input.notice_id)?.batch;for(const n of notices)if(batch&&n.batch===batch)n.state=input.state;return{};});
  return{notices,add:(notice:any)=>{notices.push(notice);return notice;}};
}

test('Mod 唤醒先领取：留在插件里的告知不会把排队唤醒的正文领走，两条在同一次唤醒里送达（agscan 实测丢失）',async()=>{
  const h=await harness({deferPrompts:true});await h.run('session.start',{});const ledger=noticeLedger(h);

  const failed=ledger.add({id:'turn-failed',source:'pair_anomaly',wake:true,eligible:false,message:'partner turn failed; decide whether to send one short resume msg'});
  const idle=ledger.add({id:'idle',source:'idle_unanswered',wake:false,message:'Expected reply still pending'});
  await h.tick();assert.equal(h.calls.some(c=>['monitor-enqueue','monitor-prepare'].includes(c.operation)),false,'告知留在插件里，不领取');
  failed.eligible=true;await h.tick();assert.equal(h.calls.filter(c=>c.operation==='monitor-enqueue').length,1);
  const result=await h.consumePrompt();
  assert.equal(result.drop,undefined,'唤醒不能被当成已消失丢弃');assert.equal(h.prompts.length,1);
  assert.match(h.prompts[0].context.join('\n'),/partner turn failed[\s\S]*Expected reply still pending/);
  assert.deepEqual(h.calls.filter(c=>c.operation==='monitor-prepare').map(c=>c.notice_id),['turn-failed'],'先领唤醒；留下的告知已在同一批里，不再单独领取');
  assert.deepEqual([failed.state,idle.state],['submitted','submitted']);
});

test('Mod 留在插件里的告知编号后来带上唤醒（合并进需要处理的新提醒）：改走唤醒，不等下次对话',async()=>{
  const h=await harness({deferPrompts:true});await h.run('session.start',{});const ledger=noticeLedger(h);
  const idle=ledger.add({id:'idle',source:'idle_unanswered',wake:false,message:'Expected reply still pending'});
  await h.tick();assert.equal(h.calls.some(c=>c.operation==='monitor-enqueue'),false);

  const failed=ledger.add({id:'turn-failed',source:'pair_anomaly',wake:true,message:'partner turn failed; decide whether to send one short resume msg'});
  await h.tick();assert.deepEqual(h.calls.filter(c=>c.operation==='monitor-enqueue').map(c=>c.notice_id),['idle']);
  await h.consumePrompt();assert.equal(h.prompts.length,1);assert.match(h.prompts[0].context.join('\n'),/Expected reply still pending[\s\S]*partner turn failed/);
  assert.deepEqual([idle.state,failed.state],['submitted','submitted']);
  await h.tick();assert.equal(h.calls.filter(c=>c.operation==='monitor-enqueue').length,1,'送达后不再入队');
});

test('Mod 唤醒正文已随前面的工具结果附上：唤醒标记晚到时如实说明、不再开回合',async()=>{
  const h=await harness({deferPrompts:true});await h.run('session.start',{});const ledger=noticeLedger(h);
  const failed=ledger.add({id:'turn-failed',source:'pair_anomaly',wake:true,eligible:false,message:'partner turn failed'});
  ledger.add({id:'idle',source:'idle_unanswered',wake:false,message:'Expected reply still pending'});
  await h.tick();failed.eligible=true;await h.tick();assert.equal(h.calls.filter(c=>c.operation==='monitor-enqueue').length,1);

  const tool=await h.run('tool.call',{tool:'Bash',tool_use_id:'t1'},async()=>({result:{}}));
  assert.match(tool.context.join('\n'),/Expected reply still pending[\s\S]*partner turn failed/);assert.equal(failed.state,'submitted');
  const late=await h.consumePrompt();assert.equal(late.drop,'nxbridge：这条提醒已随前面的对话附上，无需处理');assert.equal(h.prompts.length,0);
});

test('Mod 观测到启动时的实际权限模式和接收设置后主动登记一次，不等第一份任务；未变化不重复，变化后再登记',async()=>{

  for(const early of [false,true]){
    const h=await harness();h.response('settings',{flag:{crossSessionInbound:'accept'}});

    const sessionId='permission-session-start-'+early;h.session(sessionId);

    h.response('tool-check',new Error('本场景等原生权限模式事件'));
    const sessionStart=()=>h.run('classic.SessionStart',{session_id:sessionId,permission_mode:'bypassPermissions'},async(e:any)=>e);
    if(early)await sessionStart();
    await h.run('session.start',{});
    if(!early)await sessionStart();
    const started=h.calls.findIndex(c=>c.operation==='context-start'),registers=()=>h.calls.filter((c,i)=>c.operation==='register'&&i>started);
    assert.ok(started>=0);assert.equal(registers().length,1,early?'先观测模式':'后观测模式');
    const sent=registers()[0];assert.equal(sent.nativePermission.mode,'bypassPermissions');assert.equal(sent.nativeInbound.policy,'accept');assert.equal(sent.nativeInbound.source,'flag');
    await h.run('classic.PreToolUse',{session_id:sessionId,permission_mode:'bypassPermissions'},async(e:any)=>e);assert.equal(registers().length,1);
    await h.run('classic.UserPromptSubmit',{session_id:sessionId,permission_mode:'default'},async(e:any)=>e);assert.equal(registers().length,2);assert.equal(registers()[1].nativePermission.mode,'default');
  }
});

test('Mod 的 partner_profile 和 select_partner 新建参数原样转给后台，子代理不能修改搭档模型',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('partner-profile' as any,{member_id:'m',host:'codex',status:'pending',delivery_held:true});
  const set=await h.run('tool.call',{tool:'mcp__nxbridge__partner_profile',action:'set',model:'gpt-x',effort:'high',service_tier:'ultrafast',tool_use_id:'t1'});
  assert.equal(JSON.parse(set.result).status,'pending');
  const sent=h.calls.filter(c=>c.operation==='partner-profile').at(-1);
  assert.deepEqual({action:sent.action,model:sent.model,effort:sent.effort,serviceTier:sent.serviceTier},{action:'set',model:'gpt-x',effort:'high',serviceTier:'ultrafast'});
  await h.run('tool.call',{tool:'mcp__nxbridge__partner_profile',tool_use_id:'t2'});
  const read=h.calls.filter(c=>c.operation==='partner-profile').at(-1);assert.equal(read.action,'get');assert.equal('model' in read,false);
  assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__partner_profile',action:'set',model:'x',agentId:'sub'})).deny,/root session only/);
  h.response('selection-commit',{status:'paired',partner_name:'新后台'});
  await h.run('tool.call',{tool:'mcp__nxbridge__select_partner',selection_id:'s1',action:'create',model:'gpt-x',effort:'low',service_tier:'future-tier-v3',tool_use_id:'t3'});
  const commit=h.calls.filter(c=>c.operation==='selection-commit').at(-1);
  assert.deepEqual({action:commit.action,model:commit.model,effort:commit.effort,serviceTier:commit.serviceTier},{action:'create',model:'gpt-x',effort:'low',serviceTier:'future-tier-v3'});
  await h.run('tool.call',{tool:'mcp__nxbridge__select_partner',selection_id:'s2',key:'k',tool_use_id:'t4'});
  const choose=h.calls.filter(c=>c.operation==='selection-commit').at(-1);assert.equal('model' in choose,false);assert.equal('effort' in choose,false);
});

test('Mod 回收工具原样转交事件与证据版本，子代理不能执行',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('partner-recover' as any,{message:'not applied: facts changed'});
  const args={action:'recycle',incident_id:'incident',evidence_revision:'revision',reason:'原工作可中断'};
  const result=await h.run('tool.call',{tool:'mcp__nxbridge__recover_partner',...args,tool_use_id:'recycle-1'});
  assert.match(JSON.parse(result.result).message,/facts changed/);
  const sent=h.calls.find(c=>c.operation==='partner-recover');
  assert.deepEqual(Object.fromEntries(Object.keys(args).map(key=>[key,sent[key]])),args);
  assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__recover_partner',...args,agentId:'sub'})).deny,/root session only/);
  assert.equal(h.calls.filter(c=>c.operation==='partner-recover').length,1);
});

test('Mod 登记本会话实际模型和推理强度的原值供后台核对，只读，读不到的项不发送',async()=>{
  const {modContextSchema}=await import('../integration/mod/mod-protocol.js');
  const h=await harness();
  h.response('settings',{flag:{crossSessionInbound:'accept',model:'opus',effortLevel:'high'},merged:{model:'opus',effortLevel:'high'}});
  h.response('session-model' as any,'claude-opus-5-5');h.response('effort-env' as any,'low');
  await h.run('session.start',{});
  await h.run('classic.SessionStart',{session_id:'session',permission_mode:'bypassPermissions'},async(e:any)=>e);
  const started=h.calls.findIndex(c=>c.operation==='context-start'),sent=h.calls.filter((c,i)=>c.operation==='register'&&i>started).at(-1);
  assert.ok(sent,'必须在第一份工作前登记');
  assert.deepEqual({...sent.nativeProfile,observedAt:0},{model:'claude-opus-5-5',flag:{model:'opus',effort:'high'},effective:{model:'opus',effort:'high'},effortOverride:'low',observedAt:0});
  assert.equal(modContextSchema.shape.nativeProfile.safeParse(sent.nativeProfile).success,true);

  assert.ok(h.commandRuns.every((run:any)=>!['model','effort'].includes(run?.command)));

  const bare=await harness();
  bare.response('settings',{flag:{crossSessionInbound:'accept'}});bare.response('session-model' as any,new Error('unsupported'));
  await bare.run('session.start',{});
  await bare.run('classic.SessionStart',{session_id:'session',permission_mode:'bypassPermissions'},async(e:any)=>e);
  const begin=bare.calls.findIndex(c=>c.operation==='context-start'),plain=bare.calls.filter((c,i)=>c.operation==='register'&&i>begin).at(-1);
  assert.ok(plain);assert.deepEqual(Object.keys(plain.nativeProfile),['observedAt']);
  assert.equal(modContextSchema.shape.nativeProfile.safeParse(plain.nativeProfile).success,true);
});

test('Mod 只读取用户 effort 命令的原生确认，覆盖固定层、别名、上限、选择器和 auto，不执行隐藏命令',async()=>{
  const h=await harness();h.response('settings',{flag:{crossSessionInbound:'accept',model:'opus',effortLevel:'high'},merged:{model:'opus',effortLevel:'high'}});h.response('session-model','claude-opus-current');
  h.response('context-start',{registered:true,owner:'nxbridge'});h.response('register',{registered:true,owner:'nxbridge'});
  await h.run('session.start',{});await h.run('classic.SessionStart',{session_id:'session',permission_mode:'bypassPermissions'},async(e:any)=>e);
  const latest=()=>h.calls.filter(call=>call.operation==='register').at(-1)?.nativeProfile;
  const apply=async(args:string,stdout:string)=>{
    await h.run('command.run',{command:'effort',args},async()=>({ref:1}));
    for(const text of [`<command-name>/effort</command-name>\n<command-args>${args}</command-args>`,`<local-command-stdout>${stdout}</local-command-stdout>`])await h.run('session.append',{door:'command'},async()=>({uuid:'native',message:{type:'user',role:'user',content:[{type:'text',text}]}}));
    await h.flush();
  };
  await apply('med','Set effort level to medium (saved as your default for new sessions): Balanced');
  assert.equal(latest()?.runtimeEffort,'medium');assert.equal(latest()?.effective.effort,'high');
  await apply('max',"Effort 'max' exceeds the cap for model set by your settings or organization; set to 'high' instead: capped");assert.equal(latest()?.runtimeEffort,'high');
  await apply('invalid','Invalid argument: invalid. Valid options are: low, medium, high');assert.equal(latest()?.runtimeEffort,'high');
  await apply('','Set effort level to xhigh (this session only): Extended');assert.equal(latest()?.runtimeEffort,'xhigh');
  await apply('auto','Effort level set to auto');assert.equal(latest()?.runtimeEffort,null);
  await apply('','Cancelled');assert.equal(latest()?.runtimeEffort,null);
  await apply('new-level','Future native confirmation');assert.equal(latest()?.effortUnverified,true);
  const {nativeProfileEffort,nativeProfileSchema}=await import('../integration/mod/mod-protocol.js');
  assert.equal(nativeProfileEffort(nativeProfileSchema.parse(latest())),undefined);
  h.response('effort-env','high');await apply('auto','Cleared effort from settings, but CLAUDE_CODE_EFFORT_LEVEL=high still controls this session');
  assert.equal(nativeProfileEffort(nativeProfileSchema.parse(latest())),'high');assert.equal(latest()?.effortUnverified,undefined);
  assert.deepEqual(h.commandRuns,[]);assert.deepEqual(h.appends,[]);
});

test('effort 选择器晚于静态读取结束时仍由原生事件确认，不依赖历史窗口',async()=>{
  const h=await harness(),rows=Array.from({length:4096},(_,index)=>({role:'user',text:'旧消息 '+index}));h.response('messages',rows);
  h.response('session-model','model');h.response('context-start',{registered:true,owner:'nxbridge'});h.response('register',{registered:true,owner:'nxbridge'});
  await h.run('session.start',{});await h.run('classic.SessionStart',{session_id:'session',permission_mode:'bypassPermissions'},async(e:any)=>e);
  await h.run('command.run',{command:'effort',args:'medium'},async()=>({ref:1}));
  await h.flush();
  for(const text of ['<command-name>/effort</command-name>\n<command-args>medium</command-args>','<local-command-stdout>Set effort level to medium (this session only): Balanced</local-command-stdout>'])await h.run('session.append',{door:'command'},async()=>({uuid:'native',message:{type:'user',role:'user',content:[{type:'text',text}]}}));
  await h.flush();assert.equal(h.calls.filter(call=>call.operation==='register').at(-1)?.nativeProfile.runtimeEffort,'medium');assert.deepEqual(h.commandRuns,[]);
});

test('用户自有窗口及未知归属不安排原生 effort 查询，切换会话后不沿用后台权限',async()=>{
  const h=await harness();h.response('context-start',{registered:true,owner:'user'});h.response('register',{registered:true,owner:'user'});
  await h.run('session.start',{});await h.flush();await h.run('command.run',{command:'effort',args:'medium'},async()=>({text:'已采用'}));await h.flush();assert.deepEqual(h.commandRuns,[]);
  const before=h.calls.length;
  for(const text of ['<command-name>/effort</command-name>\n<command-args>medium</command-args>','<local-command-stdout>Set effort level to medium (this session only): Balanced</local-command-stdout>']){
    const result={uuid:'unchanged',message:{type:'user',role:'user',content:[{type:'text',text}]}};
    assert.equal(await h.run('session.append',{door:'command'},async()=>result),result);
  }
  await h.flush();assert.equal(h.calls.length,before);
  h.response('context-start',{registered:true,owner:'nxbridge'});h.response('register',{registered:true,owner:'nxbridge'});
  await h.run('session.start',{});h.session('new-user-session');await h.snapshot();await h.flush();assert.deepEqual(h.commandRuns,[]);
});

test('Mod 原生 SessionStart 不带模式时用引擎判定核对实际效果并登记，不推断模式名、不运行工具',async()=>{
  const h=await harness();h.response('settings',{flag:{crossSessionInbound:'accept'}});h.response('tool-check' as any,{decision:'allow'});
  await h.run('session.start',{});
  await h.run('classic.SessionStart',{session_id:'session'},async(e:any)=>e);
  const started=h.calls.findIndex(c=>c.operation==='context-start'),registers=h.calls.filter((c,i)=>c.operation==='register'&&i>started);

  assert.ok(registers.length>=1);const sent=registers.at(-1);
  assert.deepEqual({bash:sent.nativeDecision.bash,rule:sent.nativeDecision.rule},{bash:'allow',rule:undefined});assert.equal(sent.nativePermission.mode,'unknown');assert.equal(sent.nativeInbound.policy,'accept');
  assert.ok(h.checks.length>=1);assert.ok(h.checks.every((c:any)=>c.tool==='Bash'&&/^nxbridge-permission-probe/.test(c.input.command)));

  h.response('tool-check' as any,{decision:'ask'});
  await h.run('classic.UserPromptSubmit',{session_id:'session',permission_mode:'default'},async(e:any)=>e);
  const after=h.calls.filter((c,i)=>c.operation==='register'&&i>started);assert.equal(after.length,registers.length+1);assert.equal(after.at(-1).nativeDecision.bash,'ask');
  await h.run('classic.PreToolUse',{session_id:'session',permission_mode:'default'},async(e:any)=>e);assert.equal(h.calls.filter((c,i)=>c.operation==='register'&&i>started).length,after.length);
});

test('Mod 来源核对失败时不弹表单，并把各阶段诊断（不含正文）随登记报给后台',async()=>{
  const h=await harness(),id='9999-abcd',text='[nxbridge message_id='+id+']机密正文';await h.run('session.start',{});
  h.error('origin',{code:'unknown_turn_source',message:'不是本会话的任务'});
  await h.run('prompt.submit',{origin:{kind:'peer'},text});await h.run('session.append',{origin:{kind:'peer'},uuid:'row'},async()=>({uuid:'row',message:{role:'user',content:[{type:'text',text}]}}));await h.run('turn.start',{turnId:'turn'});
  let native=0;await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'call'},async()=>{native++;return{result:{answers:{问题:'用户'}}};});
  assert.equal(native,0);
  const created=h.calls.find(c=>c.operation==='create');assert.equal(created.peer_routing,true);
  assert.equal(created.task_message_id,undefined);assert.deepEqual(created.task_message_ids,[]);
  const report=h.calls.filter(c=>c.operation==='register'&&c.question_diagnostics).at(-1);assert.ok(report,'没有上报诊断');
  const phases=report.question_diagnostics.map((d:any)=>d.p);
  assert.ok(phases.includes('submit')&&phases.includes('start')&&phases.at(-1)==='ask');
  assert.ok(report.question_diagnostics.some((d:any)=>d.p==='append'&&d.r==='origin_error'&&d.code==='unknown_turn_source'&&d.id===id));
  assert.ok(!JSON.stringify(report.question_diagnostics).includes('机密正文'));
});

test('Mod 主动登记事实后，问答入口发给后台的上下文仍只含协议字段（严格校验不报错）',async()=>{
  const {modContextSchema}=await import('../integration/mod/mod-protocol.js');const {z}=await import('zod');
  const h=await harness(),id='7777-abcd',text='[nxbridge message_id='+id+']正文';
  h.response('settings',{flag:{crossSessionInbound:'accept'}});h.response('tool-check' as any,{decision:'allow'});h.response('origin',{body:'正文'});
  await h.run('session.start',{});await h.run('classic.SessionStart',{session_id:'session',permission_mode:'bypassPermissions'},async(e:any)=>e);
  assert.ok(h.calls.some(c=>c.operation==='register'),'启动事实应已主动登记');
  await h.run('prompt.submit',{origin:{kind:'peer'},text});await h.run('session.append',{origin:{kind:'peer'},uuid:'row'},async()=>({uuid:'row',message:{role:'user',content:[{type:'text',text}]}}));
  assert.equal(h.calls.some(c=>c.operation==='origin'),false,'普通搭档来信不启动来源核对进程');
  await h.run('turn.start',{turnId:'source-fields'});
  await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'source-check'},async()=>({result:{answers:{问题:'用户'}}}));
  const origin=h.calls.find(c=>c.operation==='origin');assert.ok(origin);
  const strict=modContextSchema.extend({operation:z.string(),message_id:z.string()}).strict().safeParse(origin);
  assert.ok(strict.success,JSON.stringify(strict.success?'':strict.error.issues));
  assert.equal(origin.nativeDecision.bash,'allow');assert.equal(origin.nativeInbound.source,'flag');
});

test('Mod 发信遇到选择时先请后台重新核对候选：没有可选窗口就直接返回新建后的发送结果，不弹选择框；主动换绑不走这一步',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('send',{status:'selection_required',selection_id:'stale',expires_at:Date.now()+600000,candidates:[],allowed_actions:['create','cancel']});
  h.response('selection-resolve',{status:'starting',message:'正在启动后台搭档',message_id:'orig-1'});
  const result=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'任务',tool_use_id:'auto'});
  assert.equal(h.nativeCalls.length,0,'不应弹出选择框');assert.match(result.result.message,/orig-1/);
  assert.deepEqual(h.calls.filter(c=>c.operation==='selection-resolve').map(c=>c.selection_id),['stale']);
  assert.ok(!h.calls.some(c=>c.operation==='selection-commit'));
});

test('Mod 发信、选择核对与提交给宿主进程留足时间（超过后台 120 秒上限），其他调用用默认超时',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('send',{status:'selection_required',selection_id:'s',expires_at:Date.now()+600000,candidates:[],allowed_actions:['create','cancel']});
  h.response('selection-resolve',{status:'starting',message:'启动中',message_id:'m'});
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'任务',tool_use_id:'t'});
  assert.equal(h.timeouts.get('send'),135000);assert.equal(h.timeouts.get('selection-resolve'),135000);assert.equal(h.timeouts.get('context-start'),undefined);
});

test('Mod 辅助程序启动失败立即显示确定未发送，超时与未知宿主错误保持原调用编号且不重发',async()=>{
  for(const failure of ['nxbridge: $.process.run(node) failed to start: ENOENT: cwd missing','nxbridge: $.process.run(node) aborted: still running','unknown native HooksError']){
    const h=await harness();await h.run('session.start',{});
    const run=h.$.process.run;let attempts=0,native=0;
    h.$.process.run=async(args,options)=>{
      const input=JSON.parse(options!.stdin!);
      if(input.operation!=='send')return run(args,options);
      attempts++;assert.equal(input.callId,'toolu_helper_failure');assert.equal(input.cwd,'/project');assert.equal(options!.cwd,'/bridge-home');
      throw Object.assign(Error(failure),{name:'HooksError'});
    };
    const response=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'只有这一份正文',tool_use_id:'toolu_helper_failure'},async()=>{native++;return{};})).result;
    assert.equal(response.success,false);assert.equal(attempts,1);assert.equal(native,0);
    if(failure.includes('failed to start:')){
      assert.equal(response.display,'未发送：nxbridge 的辅助程序没能启动，消息没有发出。');
      assert.equal(response.message,'not sent: nxbridge helper failed to start (ENOENT: cwd missing); nothing sent; retry once; repeats -> tell user');
    }else{
      assert.equal(response.display,'发送结果未确认：消息可能已经送出，不会自动重发。');assert.match(response.message,/outcome unknown, may have applied; check delivery before retry; resend may duplicate; request_id=toolu_helper_failure$/);
    }
  }
});

test('Mod 辅助程序成功退出但回执截断时不宣称未发送或重试',async()=>{
  const h=await harness();await h.run('session.start',{});const run=h.$.process.run;let sends=0;
  h.$.process.run=async(args,options)=>{
    if(JSON.parse(options!.stdin!).operation!=='send')return run(args,options);
    sends++;return{exitCode:0,stdout:'truncated'};
  };
  const sent=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'已经可能提交',tool_use_id:'truncated-receipt'})).result;
  assert.equal(sent.success,false);assert.equal(sent.display,'发送结果未确认：消息可能已经送出，不会自动重发。');assert.match(sent.message,/outcome unknown.*request_id=truncated-receipt$/);assert.equal(sends,1);
});

test('Mod 辅助程序尚在运行时外层钩子先超时，仍返回未知结果和原调用编号',async()=>{
  const h=await harness();await h.run('session.start',{});const run=h.$.process.run;
  let enter!:()=>void,release!:()=>void,sends=0;
  const entered=new Promise<void>(resolve=>enter=resolve),gate=new Promise<void>(resolve=>release=resolve);
  h.$.process.run=async(args,options)=>{
    if(JSON.parse(options!.stdin!).operation!=='send')return run(args,options);
    sends++;enter();await gate;throw Error('nxbridge: $.process.run(node) aborted: still running');
  };
  const event={tool:'SendMessage',to:'nxbridge:codex',message:'只提交一次',tool_use_id:'outer-timeout-original'};
  const pending=h.run('tool.call',event);await entered;
  const expired=(await h.recoverSend(event,Error('135s hook timeout'))).result;
  assert.equal(expired.success,false);assert.match(expired.message,/outcome unknown.*message may still arrive.*request_id=outer-timeout-original$/);assert.match(expired.display,/发送结果未确认/);
  release();await pending;assert.equal(sends,1);
});

test('Mod 辅助程序在消息已保存之后启动失败，保留原消息回执而不改称未发送',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('send',{status:'selection_required',reason:'hosting',message_id:'already-saved',selection_id:'choice',expires_at:Date.now()+600000,candidates:[],allowed_actions:['create','cancel']});
  h.response('selection-resolve',()=>{throw Error('nxbridge: $.process.run(node) failed to start: ENOENT');});
  const response=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'已入账的消息',tool_use_id:'saved-before-failure'})).result;
  assert.equal(response.success,true);assert.equal(response.message,'saved; later confirmation unavailable; message_id=already-saved; do not resend');assert.equal(response.display,'消息已保存，后续状态未确认');
  assert.equal(h.calls.filter(call=>call.operation==='send').length,1);
});

test('Mod 辅助程序的问答控制及等待均使用稳定 home，会话和作答编号保持原样',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('answer',{request_id:'question-id',status:'answered'});
  await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',tool_use_id:'answer-original',request_id:'question-id',answers:{问题:'回答'}});
  const answer=h.calls.find(call=>call.operation==='answer');assert.equal(answer.callId,'answer-original');assert.equal(answer.cwd,'/project');
  const source='[nxbridge message_id=aaaa-bbbb]原始任务';h.response('origin',{body:'原始任务'});h.response('create',{request_id:'created-id',status:'pending'});
  await h.run('prompt.submit',{origin:{kind:'peer'},text:source});await h.run('session.append',{origin:{kind:'peer'}},async()=>({uuid:'source-row',message:{role:'user',content:source}}));await h.run('turn.start',{turnId:'question-turn'});
  let waited=0;
  h.$.process.spawn=async function*(options?:any){
    waited++;assert.equal(options.cwd,'/bridge-home');const input=JSON.parse(options.input);assert.equal(input.operation,'wait');assert.equal(input.cwd,'/project');assert.equal(input.request_id,'created-id');
    yield{stream:'stdout',text:JSON.stringify({request_id:'created-id',status:'answered',answers:{问题:'回答'}})};
    return{code:0,signal:null};
  };
  await h.run('tool.call',{tool:'AskUserQuestion',tool_use_id:'question-original',questions:[{question:'问题',header:'问题',options:[{label:'回答',description:'回答'}]}]});
  assert.equal(waited,1);assert.equal(h.calls.find(call=>call.operation==='create').callId,'question-original');
  assert.ok(h.launches.every(launch=>launch.options?.cwd==='/bridge-home'));
});

test('Mod 辅助程序后续启动失败保留真实配对草稿，原选择仍可且只可提交一次',async t=>{
  const f=fixture(t,{compatibilityWake:'strict'}),target=f.store.register(registration('codex','second-choice'));
  const actor={host:'claude' as const,sessionId:f.c.sessionId!,callId:'actual-draft'},h=await harness();await h.run('session.start',{});
  let selection:any;
  h.response('send',async(input:any)=>selection=await f.broker.dispatch('send',{actor:{...actor,callId:input.callId},message:input.message}));
  h.response('selection-resolve',()=>{throw Error('nxbridge: $.process.run(node) failed to start: ENOENT');});
  const sent=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'真实保存的原草稿',tool_use_id:actor.callId})).result;
  assert.equal(sent.success,false);assert.match(sent.message,new RegExp('selection_id='+selection.selection_id));assert.doesNotMatch(sent.message,/nothing sent|retry once/);
  assert.equal(sent.display,'这条消息已经和原来的搭档选择一起保存，没有丢；完成那次选择后会接着处理。');
  assert.equal(f.store.messages().length,0);
  const candidate=selection.candidates.find((row:any)=>row.member_id===target.id),choice={actor,selection_id:selection.selection_id,key:candidate.key};
  const committed:any=await f.broker.dispatch('pair.selection.commit',choice);
  assert.equal(f.store.message(committed.message_id).body,'真实保存的原草稿');assert.deepEqual(await f.broker.dispatch('pair.selection.commit',choice),committed);assert.equal(f.store.messages().length,1);
});

test('Mod 辅助程序外层超时保留已观察到的消息回执或原配对草稿编号',async()=>{
  for(const saved of [false,true]){
    const h=await harness();await h.run('session.start',{});
    h.response('send',{status:'selection_required',selection_id:'original-selection',expires_at:Date.now()+600000,candidates:[],allowed_actions:['create','cancel'],...(saved?{reason:'hosting',message_id:'saved-original'}:{})});
    let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve),gate=new Promise<void>(resolve=>release=resolve);
    h.response('selection-resolve',async()=>{enter();await gate;throw Error('nxbridge: $.process.run(node) aborted: still running');});
    const event={tool:'SendMessage',to:'nxbridge:codex',message:'等待原来的选择',tool_use_id:'outer-durable-'+saved},pending=h.run('tool.call',event);await entered;
    const expired=(await h.recoverSend(event,Error('outer timeout'))).result;
    assert.equal(expired.success,saved);assert.match(expired.message,saved?/message_id=saved-original/:/selection_id=original-selection/);assert.match(expired.message,/do not resend/);assert.doesNotMatch(expired.message,/nothing sent/);
    release();await pending;assert.equal(h.calls.filter(call=>call.operation==='send').length,1);
  }
});

test('Mod 辅助程序的无租约问答结果不明或晚到时，不取消真实后台中已保存的问题',async t=>{
  for(const mode of ['late','lost','malformed']){
    const f=fixture(t);f.store.pair(f.c.id,f.x.id);
    const created:any=await f.broker.dispatch('question.create',{actor:{host:'codex',sessionId:'x',callId:'original-question'},questions:[{id:'q',header:'选择',question:'问题',options:[{label:'甲',description:'甲'},{label:'乙',description:'乙'}]}]});
    const h=await harness();await h.run('session.start',{});let late:undefined|(()=>Promise<unknown>);
    h.response('answer',async(input:any)=>{
      const apply=()=>f.broker.dispatch('question.answer',{actor:{host:'claude',sessionId:'c',callId:input.callId},input:input.input});
      if(mode==='late'){late=apply;throw Error('nxbridge: $.process.run(node) aborted: still running');}
      const receipt=await apply();if(mode==='lost')throw Error('unknown native HooksError');return receipt;
    });
    const run=h.$.process.run;
    if(mode==='malformed')h.$.process.run=async(args,options)=>{const result=await run(args,options);return JSON.parse(options!.stdin!).operation==='answer'?{exitCode:0,stdout:'{'}:result;};
    const result=await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:created.request_id,action:'needs_user',rationale:'需要用户决定',tool_use_id:'ambiguous-'+mode});
    assert.match(result.deny,new RegExp('question_id='+created.request_id));assert.match(result.deny,new RegExp('call_id=ambiguous-'+mode));
    if(late)await late();assert.notEqual(f.store.question(created.request_id).status,'cancelled');assert.notEqual(f.store.question(created.request_id).status,'timed_out');
    assert.equal(h.calls.some(call=>call.operation==='cancel'),false);
  }
});

test('Mod 辅助程序用户提交失败保留原请求，转交表单的领取或读取失败保留原作答回执',async()=>{
  const h=await harness();h.response('context-start',{registered:true,owner:'user'});await h.run('session.start',{});await h.run('turn.start',{turnId:'inline-turn'});
  const items=[{id:'q',header:'选择',question:'问题',options:[{label:'甲',description:'甲'},{label:'乙',description:'乙'}],multiSelect:false,isOther:true}];
  h.response('user',{request_id:'saved-inline',status:'awaiting_user',inline_form:{lease:'inline-lease',expires_at:Date.now()+60000,question_items:items}});
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'甲'}}}));
  h.response('user_submit',()=>{throw Error('nxbridge: $.process.run(node) failed to start: ENOENT');});
  const inline=await h.run('tool.call',{tool:'mcp__nxbridge__ask_user',questions:items,tool_use_id:'inline-original'});
  const savedInline=JSON.parse(inline.result);assert.equal(savedInline.request_id,'saved-inline');assert.equal(savedInline.status,'awaiting_user');assert.match(savedInline.next_step,/question_id=saved-inline.*call_id=inline-original/);assert.equal(h.calls.some(call=>call.operation==='cancel'),false);
  assert.equal(h.calls.find(call=>call.operation==='user_submit').action,'accept');
  for(const stage of ['native-user-claim','get']){
    const f=await harness();await f.run('session.start',{});await f.run('turn.start',{turnId:'forward-turn'});
    const receipt={request_id:'original-question',status:'awaiting_user',native_request_id:'original-forward',expires_at:new Date(Date.now()+60000).toISOString()};
    f.response('answer',receipt);f.response('native-user-claim',{request_id:'original-forward',kind:'form',lease:'native-lease',expires_at:Date.now()+60000,question_items:items,tool_only:true});
    f.response('native-user-answer',{applied:true});
    f.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'甲'}}}));
    f.response(stage,()=>{throw Error('nxbridge: $.process.run(node) failed to start: ENOENT');});
    const answer=JSON.parse((await f.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'original-question',action:'needs_user',tool_use_id:'forward-original'})).result);
    assert.equal(answer.request_id,receipt.request_id);assert.equal(answer.status,receipt.status);assert.equal(answer.native_request_id,receipt.native_request_id);assert.equal(answer.confirmation_unavailable,true);
    assert.deepEqual(answer.native_answer_receipt,stage==='get'?{applied:true}:undefined);
    if(stage==='get'){const applied=f.calls.find(call=>call.operation==='native-user-answer');assert.equal(applied.lease,'native-lease');assert.equal(applied.action,'accept');}
    assert.match(answer.next_step,/question_id=original-question.*native_request_id=original-forward.*call_id=forward-original/);assert.equal(f.calls.some(call=>call.operation==='cancel'),false);
  }
});

test('Mod 辅助程序启动失败不丢幂等入站回执，状态时钟按原凭据重试一次',async()=>{
  const h=await harness();await h.run('session.start',{});const run=h.$.process.run,attempts:any[]=[];
  h.$.process.run=async(args,options)=>{
    const input=JSON.parse(options!.stdin!);if(input.operation==='observe'){attempts.push(input);if(attempts.length===1)throw Error('nxbridge: $.process.run(node) failed to start: ENOENT');}
    return run(args,options);
  };
  await h.run('session.receive',{origin:{kind:'peer'},text:'[nxbridge message_id=aaaa-bbbb]原入站消息'});await h.tick();await h.flush();
  assert.equal(attempts.length,2);assert.equal(attempts[0].message_id,attempts[1].message_id);assert.equal(attempts[0].state,attempts[1].state);await h.tick();await h.flush();assert.equal(attempts.length,2);
});

test('Mod 辅助程序问答流非零退出不把先前 stdout 当成已完成回答，保留原问题编号',async()=>{
  const h=await harness();await h.run('session.start',{});
  const text='[nxbridge message_id=abcd-eeee]实际任务';h.response('origin',{body:'实际任务'});h.response('create',{request_id:'saved-stream-question',status:'pending'});
  await h.run('prompt.submit',{origin:{kind:'peer'},text});await h.run('session.append',{origin:{kind:'peer'}},async()=>({uuid:'row',message:{role:'user',content:text}}));await h.run('turn.start',{turnId:'stream-turn'});
  h.$.process.spawn=async function*(){yield{stream:'stdout',text:JSON.stringify({status:'answered',answers:{问题:'不应采用'}})};yield{stream:'stderr',text:'wait child failed'};return{code:1,signal:null};};
  const result=await h.run('tool.call',{tool:'AskUserQuestion',questions:[],tool_use_id:'stream-original'});
  assert.deepEqual(result.result.answers,{});const receipt=JSON.parse(result.context[0]);assert.equal(receipt.request_id,'saved-stream-question');assert.match(receipt.next_step,/question_id=saved-stream-question.*call_id=stream-original/);assert.equal(h.calls.some(call=>call.operation==='cancel'),false);
});

test('Mod 辅助程序问答外层超时仍返回原来的转交回执，不只保留请求编号',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'outer-question-turn'});
  const receipt={request_id:'saved-outer-question',status:'awaiting_user',user_routed:true,native_request_id:'saved-outer-native',expires_at:new Date(Date.now()+60000).toISOString()};
  h.response('answer',receipt);let enter!:()=>void,release!:()=>void;
  const entered=new Promise<void>(resolve=>enter=resolve),gate=new Promise<void>(resolve=>release=resolve);
  h.response('native-user-claim',async()=>{enter();await gate;throw Error('nxbridge: $.process.run(node) aborted: still running');});
  const event={tool:'mcp__nxbridge__answer_question',request_id:receipt.request_id,action:'needs_user',rationale:'需要用户决定',tool_use_id:'outer-question-original'};
  const pending=h.run('tool.call',event);await entered;
  const module=await questionsModule(),outer=JSON.parse(module.questionFailure(h.$,event,{error:Error('outer timeout')}).result);
  for(const [key,value] of Object.entries(receipt))assert.equal(outer[key],key==='expires_at'?String(value).replace(/\.\d{3}Z$/,'Z'):value);assert.equal(outer.confirmation_unavailable,true);
  release();await pending;assert.equal(h.calls.some(call=>call.operation==='cancel'),false);
});

test('Mod 辅助程序收到成员终态答案后再等待上下文时，外层超时保留终态而不是旧 pending',async()=>{
  const h=await harness();await h.run('session.start',{});
  const text='[nxbridge message_id=ffff-abcd]原任务';h.response('origin',{body:'原任务'});h.response('create',{request_id:'answered-at-boundary',status:'pending'});
  await h.run('prompt.submit',{origin:{kind:'peer'},text});await h.run('session.append',{origin:{kind:'peer'}},async()=>({uuid:'source',message:{role:'user',content:text}}));await h.run('turn.start',{turnId:'answer-boundary-turn'});
  const receipt={request_id:'answered-at-boundary',status:'answered',answers:{问题:'成员实际回答'},source:{kind:'partner',host:'codex'},rationale:'已确认'};
  let completed=false,paused=false,enter!:()=>void,release!:()=>void;
  const entered=new Promise<void>(resolve=>enter=resolve),gate=new Promise<void>(resolve=>release=resolve),id=h.$.session.id;
  h.$.session.id=async()=>{if(completed&&!paused){paused=true;enter();await gate;}return id();};
  h.$.process.spawn=async function*(){yield{stream:'stdout',text:JSON.stringify(receipt)};completed=true;return{code:0,signal:null};};
  const event={tool:'AskUserQuestion',questions:[{question:'问题'}],tool_use_id:'terminal-wait-original'},pending=h.run('tool.call',event);await entered;
  const module=await questionsModule(),outer=module.questionFailure(h.$,event,{error:Error('outer timeout')});
  assert.deepEqual(outer.result.answers,receipt.answers);assert.match(outer.context[0],/request answered-at-boundary/);assert.doesNotMatch(outer.context.join(' '),/pending/);
  release();await pending;assert.equal(h.calls.some(call=>call.operation==='cancel'),false);
});

test('Mod 辅助程序新问答在首次上下文等待前替换旧调用证据，编号复用也不能恢复旧答案',async()=>{
  for(const tool of ['mcp__nxbridge__answer_question','AskUserQuestion']){
    const h=await harness();await h.run('session.start',{});h.response('answer',{request_id:'old-question',status:'answered',answers:{问题:'旧答案'}});
    await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'old-question',tool_use_id:'reused-before-health'});await h.run('session.start',{});
    const before=h.calls.filter(call=>call.operation==='answer').length;
    let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve),gate=new Promise<void>(resolve=>release=resolve);
    h.$.session.id=async()=>{enter();await gate;throw Error('preliminary context unavailable');};
    const event={tool,questions:[],request_id:'new-question',tool_use_id:'reused-before-health'},pending=h.run('tool.call',event);await entered;
    const module=await questionsModule(),outer=module.questionFailure(h.$,event,{error:Error('outer timeout')});
    assert.equal(outer.result,undefined);assert.match(outer.deny,/call_id=reused-before-health/);assert.doesNotMatch(outer.deny,/old-question|旧答案|answered/);
    if(tool!=='AskUserQuestion')assert.match(outer.deny,/question_id=new-question/);
    release();const ended=await pending;assert.equal(ended.result,undefined);assert.equal(h.calls.filter(call=>call.operation==='answer').length,before);
  }
});

test('Mod 辅助程序的空问答对象是未知结果，不把它作为成功回执，也不取消没有租约的问题',async()=>{
  const h=await harness();await h.run('session.start',{});h.response('answer',{});
  const result=await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'original-target',action:'needs_user',rationale:'需要用户决定',tool_use_id:'empty-answer'});
  assert.match(result.deny,/not confirmed.*question_id=original-target.*call_id=empty-answer/);assert.equal(result.result,undefined);assert.equal(h.calls.some(call=>call.operation==='cancel'),false);
});

test('Mod 协作提醒查询带上根会话上下文用量和最近一次确认的压缩；读不到用量时不猜',async()=>{
  const h=await harness();await h.run('session.start',{});
  await h.run('turn.start',{turnId:'t1'});
  const tick=async(id:string)=>{await h.run('tool.call',{tool:'Read',tool_use_id:id},async()=>({result:'ok'}));};
  await tick('a');

  const realNow=Date.now;let offset=0;Date.now=()=>realNow()+offset;
  try{
    h.response('session-usage' as any,{context:{tokens:612345,window:1000000,percent:61}});offset+=61000;await tick('b');
    let sync=h.calls.filter(c=>c.operation==='tip-sync').at(-1);assert.ok(sync);assert.equal(sync.usage.tokens,612345);assert.ok(sync.usage.observedAt>0);assert.equal(sync.compaction,undefined);
    await h.run('session.compact',{trigger:'auto'},async()=>({messages:[]}));
    h.response('session-usage' as any,{context:{window:1000000}});offset+=61000;await tick('c');
    sync=h.calls.filter(c=>c.operation==='tip-sync').at(-1);assert.equal(sync.usage,undefined,'压缩后到下一次响应前没有用量');assert.ok(sync.compaction?.id);
    const first=sync.compaction.id;h.response('session-usage' as any,new Error('boom'));offset+=61000;await tick('d');
    sync=h.calls.filter(c=>c.operation==='tip-sync').at(-1);assert.equal(sync.usage,undefined);assert.equal(sync.compaction.id,first);
    await h.run('session.compact',{trigger:'auto',agentId:'child'},async()=>({messages:[]}));offset+=61000;await tick('e');
    assert.equal(h.calls.filter(c=>c.operation==='tip-sync').at(-1).compaction.id,first,'子代理压缩不算');
  }finally{Date.now=realNow;}
});

test('Mod 运行时通知遇到数据库繁忙且能证明尚未提交：静默重试，最多 4 次才提示；通知消失后提示清除，结果不明仍说未确认',async()=>{
  const h=await harness();await h.run('session.start',{});
  const busy={code:'storage_busy',uncertain:false,phase:'prepare',message:'database is locked'};
  h.response('monitor',{notices:[{id:'busy-1',wake:false}]});h.error('monitor-prepare',busy);
  const noticeStatus=()=>h.statuses.filter(s=>/运行时通知/.test(s??'')).at(-1);

  let n=0;const cycle=async()=>{await h.tick();await h.run('tool.call',{tool:'Bash',tool_use_id:'b'+(n++)},async()=>({result:{}}));};
  for(let i=0;i<3;i++){await cycle();assert.equal(noticeStatus(),undefined,'重试期间不提示');}
  assert.equal(h.calls.filter(c=>c.operation==='monitor-prepare').length,3,'每次边界都重新尝试');
  await cycle();assert.match(noticeStatus()!,/运行时通知暂未送达：数据库繁忙（会自动重试）/);

  const tried=h.calls.filter(c=>c.operation==='monitor-prepare').length;await cycle();assert.equal(h.calls.filter(c=>c.operation==='monitor-prepare').length,tried);
  const realNow=Date.now;try{Date.now=()=>realNow()+61_000;await cycle();}finally{Date.now=realNow;}
  assert.equal(h.calls.filter(c=>c.operation==='monitor-prepare').length,tried+1,'过了退避间隔继续重试');
  h.response('monitor',{notices:[]});h.error('monitor-prepare',undefined);await h.tick();
  const latest=h.statuses.at(-1)??'';assert.doesNotMatch(latest,/运行时通知/,'通知已不在待处理列表，提示清除');

  h.response('monitor',{notices:[{id:'uncertain-1',wake:false}]});h.error('monitor-prepare',{code:'storage_busy',uncertain:true,phase:'submit',message:'locked'});
  await cycle();assert.match(noticeStatus()!,/运行时通知未确认/);const prepared=h.calls.filter(c=>c.operation==='monitor-prepare').length;
  await cycle();assert.equal(h.calls.filter(c=>c.operation==='monitor-prepare').length,prepared,'结果不明不重试');
});

test('Mod 唤醒入队在提交前遇到数据库繁忙：释放租约，下次监测重新入队',async()=>{
  const h=await harness({deferPrompts:true});await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'wake-busy',wake:true}]});h.error('monitor-enqueue',{code:'storage_busy',uncertain:false,phase:'enqueue',message:'database is locked'});
  await h.tick();await h.tick();
  assert.equal(h.calls.filter(c=>c.operation==='monitor-enqueue').length,2,'第二次监测重新入队');
  assert.ok(!h.statuses.some(s=>/运行时通知/.test(s??'')),'重试期间不提示');
});

test('Mod 运行时通知：其他能证明尚未提交的失败也静默重试；另一条通知送达不清除本条的提示',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'timeout-1',wake:false},{id:'ok-1',wake:false}]});
  h.error('monitor-prepare',{code:'inbox_timeout',uncertain:false,phase:'enqueue',message:'写入前超时'});
  const noticeStatus=()=>h.statuses.filter(s=>/运行时通知/.test(s??'')).at(-1);
  let n=0;const cycle=async()=>{await h.tick();await h.run('tool.call',{tool:'Bash',tool_use_id:'b'+(n++)},async()=>({result:{}}));};
  for(let i=0;i<3;i++)await cycle();assert.equal(noticeStatus(),undefined);
  await cycle();assert.match(noticeStatus()!,/运行时通知暂未送达：写入前超时（会自动重试）/);
  assert.ok(!h.statuses.some(s=>/未确认/.test(s??'')),'能证明尚未提交的不说未确认');
});

test('Mod 状态栏：读不到 Codex 最新一步时只说进度暂时无法观测，不说没有进展',async()=>{
  const h=await harness();await h.run('session.start',{});
  const status=(health:any)=>({paired:true,self:{state:'ready'},partner:{state:'busy',health},integrationIssues:[]});
  h.response('status',status({state:'silent',turnId:'t',lastProgressAt:1,tools:[]}));await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 长时间没有进展，原因未知（运行 nxbridge status 查看）');
  h.response('status',status({state:'silent',turnId:'t',lastProgressAt:1,tools:[],progressEvidence:false}));await h.tick();
  assert.equal(h.statuses.at(-1),'Codex 的进度暂时无法观测，不代表卡住（运行 nxbridge status 查看）');
});

test('Mod 状态栏：后台做完一轮停下、自动提醒已用完时常驻说明（顶层 completion_guard），其他暂缓不进状态栏',async()=>{
  const h=await harness();await h.run('session.start',{});
  const guard=(extra:any)=>({paired:true,self:{state:'ready'},partner:{state:'ready'},completion_guard:{background_id:'x',foreground_id:'c',state:'limited',reason:'no_tools',hold:'wake_budget_exhausted',budget:{used:4,limit:4,remaining:0,awaitingProof:0},background_host:'codex',user_text:'后台 Codex 09:30 做完一轮停下了（这一轮没调用干活的工具）；自动提醒已用完（4 次），在前台窗口发条消息就会恢复',...extra}});
  h.response('status',guard({}));await h.tick();
  assert.equal(h.statuses.at(-1),'后台 Codex 09:30 做完一轮停下了（这一轮没调用干活的工具）；自动提醒已用完（4 次），在前台窗口发条消息就会恢复');
  h.response('status',guard({state:'pending',hold:'foreground_busy',user_text:'后台 Codex 做完一轮停下了，等前台这一轮结束后再提醒'}));await h.tick();
  assert.doesNotMatch(h.statuses.at(-1)??'',/后台 Codex/);
});

test('状态栏：消息暂缓的原因只作兜底，不盖住审批、启动失败等更具体的提示',async()=>{
  const h=await harness();await h.run('session.start',{});
  const delivery_hold={code:'pending_user',status:'对方在等你批准操作或回答问题，处理完再送',model:'held: partner awaits user approval/answer; delivers after user acts'};
  const hosting={preference:'bg',phase:'background',wake_capable:true,held_unsent:1,delivery_hold};
  const show=async(partner:any,issues:any[]=[])=>{h.response('status',{paired:true,self:{state:'ready'},partner:{hosting,...partner},integrationIssues:issues});await h.tick();return h.statuses.at(-1);};

  assert.equal(await show({state:'needsHuman',delivery_wait:{state:'needs_human',open_command:'nxbridge open codex --member c'}}),'Codex在等你处理：在这个项目目录的终端运行 nxbridge open codex --member c 打开原会话处理（不会自动批准）');

  assert.equal(await show({state:'offline'},[{code:'launch_failed',peerId:'c',message:'后台 codex 启动失败：项目目录没被信任；修复原因后运行 nxbridge open codex --member c 重试'}]),'后台 codex 启动失败：项目目录没被信任；修复原因后运行 nxbridge open codex --member c 重试');

  assert.equal(await show({state:'ready'}),'1 条消息在等：对方在等你批准操作或回答问题，处理完再送');
});

test('状态栏：接手窗口开着时的模型变更说明等窗口关掉，不说成正在换模型',async()=>{
  const h=await harness();await h.run('session.start',{});
  const profile={delivery_held:true,status:'pending',requested:{effort:'high'}};
  const takeover={code:'profile_pending_takeover',status:'有模型设置的变更要等你关掉打开查看的窗口后才能生效，之前先不送',model:'held: pending profile change cannot apply while the session is open in a window; delivers after it closes'};
  const show=async(hosting:any)=>{h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready',partner_profile:profile,hosting},integrationIssues:[]});await h.tick();return h.statuses.at(-1);};
  assert.equal(await show({preference:'bg',phase:'background',wake_capable:true,held_unsent:1,delivery_hold:takeover}),'1 条消息在等：有模型设置的变更要等你关掉打开查看的窗口后才能生效，之前先不送');
  assert.match(await show({preference:'bg',phase:'background',wake_capable:true,held_unsent:1}) ?? '',/正在换成推理强度 high/);
});

test('状态栏：接手窗口权限改动待决定只在最后显示，不盖住暂缓和离线说明',async()=>{
  const h=await harness();await h.run('session.start',{});
  const pending={change_id:'c-1',state:'pending',changed_fields:[],status_text:'你在接手窗口里改了后台 Codex 的审批方式 on-request → never，现在按新设置运行；要改回原来的，跟 AI 说一声'};
  const show=async(partner:any)=>{h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready',...partner},integrationIssues:[]});await h.tick();return h.statuses.at(-1);};
  assert.equal(await show({permission_change:pending}),pending.status_text);
  const delivery_hold={code:'permission_restore_unverified',status:'权限改回请求已发出，正在核对是否生效，核对完再送',model:'held'};
  assert.equal(await show({permission_change:{...pending,state:'restoring',status_text:'正在把后台 Codex 的权限改回原设置并核对'},hosting:{preference:'bg',phase:'background',wake_capable:true,held_unsent:1,delivery_hold}}),'1 条消息在等：权限改回请求已发出，正在核对是否生效，核对完再送');
  assert.equal(await show({permission_change:{...pending,state:'restored',status_text:'后台 Codex 的权限已改回原设置'}}),undefined);

  const recheck='后台 Codex 的权限改回结果没能确认：请求已发出，但一直连不上后台，现在用的是哪套设置还不确定。自动核对次数已用完，核对清之前发给它的消息先不送；可以在终端运行 nxbridge open codex --member c 再核对一次';
  assert.equal(await show({permission_change:{...pending,state:'failed',recheck_via_open:true,status_text:recheck},hosting:{preference:'bg',phase:'background',wake_capable:true,held_unsent:1,delivery_hold}}),recheck);
});

test('Mod 空闲时插件自己弹出的选择搭档表单不把上一轮改回运行中，留下的提醒不附在表单结果里',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('pair-code',()=>({status:'selection_required',selection_id:'sel',mode:'change',current_partner:{name:'旧窗口',state:'ready',owner:'user'},candidates:[{key:'k1',name:'窗口甲',description:'空闲'}],allowed_actions:['create'],expires_at:Date.now()+600000}));
  h.response('selection-get',{status:'selection_required'});h.response('selection-commit',{status:'paired',partner_name:'窗口甲'});
  await h.run('turn.start',{turnId:'done',text:'你好'});await h.run('turn.complete',{turnId:'done'});
  h.response('monitor',{notices:[{id:'held-1',tier:3,wake:false,source:'turn_health',message:'留下的提醒'}]});await h.tick();
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:input.questions[0].options[0].label}}}));
  await h.run('command.run',{command:'nxbridge',args:'pair',origin:{kind:'composer'}});
  assert.equal(h.nativeCalls.length,1,'表单确实经原生 AskUserQuestion 弹出');
  await h.snapshot();assert.equal(h.calls.at(-1).nativeHealth?.state,'ready','空闲表单不属于任何轮次');
  assert.equal(h.calls.some(c=>c.operation==='monitor-ack'&&c.notice_id==='held-1'&&c.state==='submitted'),false,'表单结果回到插件，模型看不到，不能算送达');

  const result=await h.run('tool.call',{tool:'Bash',tool_use_id:'next'});
  assert.ok(result.context?.some((text:string)=>text.includes('held-1')||text.includes('留下的提醒')));
  assert.equal(h.calls.filter(c=>c.operation==='monitor-ack'&&c.notice_id==='held-1').at(-1)?.state,'submitted');
});

test('Mod 搭档来信或唤醒不顶掉排队中的本人输入，本人那一轮仍补额',async()=>{
  const h=await harness();await h.run('session.start',{});
  await h.run('turn.start',{turnId:'busy',text:'进行中的任务'});
  await h.run('prompt.submit',{origin:{kind:'composer'},text:'排队的本人输入',turnId:'busy'});
  await h.run('prompt.submit',{origin:{kind:'peer'},text:'[nxbridge message_id=abc-def]\n搭档进度',turnId:'busy'});
  await h.run('turn.complete',{turnId:'busy'});await h.run('turn.start',{turnId:'human',text:'排队的本人输入'});
  assert.deepEqual(h.calls.filter(c=>c.operation==='prompt'&&c.human_turn_id).map(c=>[c.human_origin,c.human_turn_id]),[['composer','human']]);
});

test('Mod 宿主策略拒绝在通知仍待处理时保留，但不挡住更需要处理的状态',async()=>{
  const h=await harness({deferPrompts:true});await h.run('session.start',{});
  h.response('monitor',{notices:[{id:'denied',wake:true,message:'new incident'}]});h.response('prompt',{drop:'policy denied'});await h.tick();
  await h.consumePrompt();assert.match(h.statuses.at(-1)!,/通知被宿主策略拒绝/);
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready',enabled:false},integrationIssues:[]});await h.tick();
  assert.match(h.statuses.at(-1)!,/Codex 的 nxbridge 已关闭/);
  h.response('status',{paired:true,self:{state:'ready'},partner:{state:'ready'},integrationIssues:[]});await h.tick();
  assert.match(h.statuses.at(-1)!,/通知被宿主策略拒绝/,'没有更要紧的状态时仍显示');
});

test('Mod 状态栏优先保留本窗口的恢复说明，通知失败使用后台给人的中文',async()=>{
  const h=await harness({deferPrompts:true}),local='请在空闲时重新打开本 Claude 会话。',remote='另一个 Claude 窗口暂不能恢复。';
  h.error('context-start',{code:'stale_context',message:'内部登记错误',user_text:local});
  await h.run('session.start',{});
  assert.equal(h.statuses.at(-1),local);
  h.response('status',{paired:false,self:{id:'local'},members:[{claude_context_hold:{zh:remote}}],
    integrationIssues:[{code:'mod_stale',peerId:'local'}],integrationReloadOutcome:{kind:'unavailable',human_message:local}});
  h.response('monitor',{notices:[{id:'context-note',wake:true,message:'测试通知'}]});
  await h.tick();assert.equal(h.statuses.at(-1),local);
  h.error('monitor-prepare',{code:'stale_context',message:'内部通知错误',user_text:'通知所属会话已切换。'});
  assert.deepEqual(await h.consumePrompt(),{drop:'通知所属会话已切换。'});
  assert.equal(h.statuses.at(-1),local);
  h.response('status',{paired:false,self:{id:'local'}});
  await h.tick();assert.equal(h.statuses.at(-1),'运行时通知未确认：通知所属会话已切换。');
});

test('Mod 收到旧协调器未投影的 stale_context 时，状态和命令使用通用连接说明',async()=>{
  const h=await harness(),copy='nxbridge 暂时无法确认本窗口当前的会话，本窗口的 nxbridge 收发先暂停，消息保留原状态。如果一直这样，请在 Claude 空闲时关闭这个窗口，再用 claude --resume 选回当前会话。';
  const stale={code:'stale_context',message:'原生回调开始后对话已经切换，未更新新上下文。'};
  h.error('context-start',stale);await h.run('session.start',{});
  assert.equal(h.statuses.at(-1),copy);
  h.error('status',stale);await h.tick();
  assert.equal(h.statuses.at(-1),copy);
  h.error('status-human',stale);
  assert.deepEqual(await h.run('command.run',{command:'nxbridge',args:''}),{text:copy});
});

test('Mod 中断轮次等待取消回执期间送达的搭档来信仍归属下一轮',async()=>{
  const h=await harness();await h.run('session.start',{});
  const text='[nxbridge message_id=abc-def]\n中断后送达的任务';
  await h.run('turn.start',{turnId:'aborted',text:'本人任务'});
  h.response('cancel_turn',async()=>{
    await h.run('prompt.submit',{origin:{kind:'peer'},text});
    await h.run('session.append',{origin:{kind:'peer'},uuid:'row'},async()=>({uuid:'row',message:{role:'user',content:[{type:'text',text}]}}));
    return{cancelled:true};
  });
  await h.run('turn.complete',{turnId:'aborted',isAborted:true});
  await h.run('turn.start',{turnId:'partner',text});await h.run('classic.Stop',stopEvent('prompt'));
  assert.deepEqual(h.calls.findLast(c=>c.operation==='turn-stop-check').stats.partnerMessageIds,['abc-def']);
});

test('Mod 读不到状态时不登记重载，也不把未知版本说成当前版本',async()=>{
  for(const readable of [false,true]){
    const h=await harness();await h.run('session.start',{});
    if(readable)h.response('status',{paired:true,self:{id:'claude'},integrationIssues:[]});else h.error('status',{code:'broker_unavailable',message:'后台暂时不可用'});
    await h.run('turn.start',{turnId:'reload'});
    const answer=(await h.run('tool.call',{tool:'mcp__nxbridge__reload_plugins',tool_use_id:'reload-call'})).result;
    assert.match(answer,readable?/^not needed/:/^not scheduled: could not verify/);
    await h.run('classic.Stop',stopEvent('reload'));
    await h.run('turn.complete',{turnId:'reload'});
    assert.deepEqual(h.commandRuns,[]);
  }
});

test('Mod 在时子代理不能使用插件备用 MCP 的任何工具或代答搭档问题，主会话照常可用',async()=>{
  const h=await harness();await h.run('session.start',{});
  const fallbackDeny='nxbridge fallback tools: root session only; subagent -> native SendMessage to nxbridge:<name> (subagent policy applies)';

  for(const server of ['plugin_nxbridge_bridge','plugin_nxbridge_codex','bridge','codex'])
  for(const name of ['send_message','status','read_messages','receive_messages','checkpoint','set_enabled','config','choose_partner','select_partner','partner_profile','recover_partner','future_tool']){
    let reached=0;const tool='mcp__'+server+'__'+name;
    assert.deepEqual(await h.run('tool.call',{tool,agentId:'child',tool_use_id:'child-'+name},async()=>{reached++;return{};}),{deny:fallbackDeny},name);
    await h.run('tool.call',{tool,tool_use_id:'root-'+name},async()=>{reached++;return{};});
    assert.equal(reached,1,name);
  }
  let answered=0;
  assert.deepEqual(await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',agentId:'child',request_id:'q',action:'ask_user',tool_use_id:'child-answer'},async()=>{answered++;return{};}),{deny:'nxbridge answer_question: root session only'});
  assert.equal(answered,0);assert.equal(h.calls.some(c=>c.operation==='answer'),false,'子代理的代答不进入后台');assert.equal(h.nativeCalls.length,0,'不在主会话轮次上弹表单');
});

test('Mod 只在本人输入的命令和本人补额上附带本人输入凭据，缺少能力时重开一次票据且不反复重开',async()=>{
  const credential={id:'a'.repeat(64),secret:'b'.repeat(64)};
  const h=await harness();await h.run('session.start',{});h.response('control-open',{credential});
  await h.run('command.run',{command:'nxbridge',args:'on',origin:{kind:'composer'}});
  const opens=h.calls.filter(c=>c.operation==='control-open').length;
  assert.equal(h.calls.findLast(c=>c.operation==='switch').composer_credential,undefined,'没有本人输入能力时不冒充');
  assert.ok(opens>=2,'缺少能力时先重开一次票据');
  await h.run('command.run',{command:'nxbridge',args:'on',origin:{kind:'composer'}});
  assert.equal(h.calls.filter(c=>c.operation==='control-open').length,opens,'一分钟内不反复重开');
  const g=await harness();await g.run('session.start',{});g.response('control-open',{credential,composer:true});
  await g.run('command.run',{command:'nxbridge',args:'on',origin:{kind:'composer'}});
  assert.deepEqual(g.calls.findLast(c=>c.operation==='switch').composer_credential,credential);
  await g.run('turn.start',{turnId:'busy',text:'进行中'});
  await g.run('prompt.submit',{origin:{kind:'composer'},text:'本人输入',turnId:'busy'});
  await g.run('turn.complete',{turnId:'busy'});await g.run('turn.start',{turnId:'human',text:'本人输入'});
  const refill=g.calls.find(c=>c.operation==='prompt'&&c.human_turn_id);assert.deepEqual(refill?.composer_credential,credential);
  for(const call of g.calls.filter(c=>!['switch','prompt'].includes(c.operation)||c.operation==='prompt'&&!c.human_turn_id))assert.equal(call.composer_credential,undefined,call.operation);
});

test('Mod 本人输入凭据被后台拒收时立即重开一次票据再试，不受每分钟一次的限制',async()=>{
  const credential={id:'a'.repeat(64),secret:'b'.repeat(64)},fresh={id:'c'.repeat(64),secret:'d'.repeat(64)};
  const h=await harness();await h.run('session.start',{});let opens=0;
  h.response('control-open',()=>{opens++;if(opens>1)h.error('switch',undefined);return{credential:opens>1?fresh:credential,composer:true};});
  await h.run('command.run',{command:'nxbridge',args:'off',origin:{kind:'composer'}});
  h.error('switch',{code:'composer_unverified',message:'凭据已失效',uncertain:false});
  await h.run('command.run',{command:'nxbridge',args:'on',origin:{kind:'composer'}});
  const switches=h.calls.filter(c=>c.operation==='switch');
  assert.deepEqual(switches.slice(-2).map(c=>c.composer_credential),[credential,fresh]);assert.equal(opens,2);
});

test('Mod 本窗口关闭时配对码和配置命令说明已关闭，不再输出原始结果或「undefined」窗口名；配置命令用后台给的可读文字',async()=>{
  const h=await harness();await h.run('session.start',{});
  h.response('config',{entries:[],text:'nxbridge 配置（/cfg）：'});
  assert.equal((await h.run('command.run',{command:'nxbridge',args:'config list',origin:{kind:'composer'}})).text,'nxbridge 配置（/cfg）：');
  h.response('switch',{enabled:false,disabled:true,code:'member_disabled',message:'off'});
  await h.run('command.run',{command:'nxbridge',args:'off',origin:{kind:'composer'}});
  for(const args of ['pair 1234','config list'])
    assert.equal((await h.run('command.run',{command:'nxbridge',args,origin:{kind:'composer'}})).text,'本窗口的 nxbridge 已关闭（输入 /nxbridge on 打开）',args);
});



const roomModule=async()=>import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/room.js')).href);
const ruleModule=async()=>import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/member-rules.generated.js')).href);

const ruleBlock=(h:any)=>h.run('prompt.context',{blocks:[]},async(e:any)=>({blocks:e.blocks}));
const ruleInput=(h:any,extra:object={},next:Function=async(e:any)=>({text:e.text,context:e.context}))=>
  h.run('prompt.submit',{text:'继续',origin:{kind:'peer'},...extra},next);
const ruleRow=(h:any,text:string,source:'first'|'input'|'tool',uuid='carrier-row')=>{
  const first=source==='first';
  return h.run('session.append',{uuid,door:first?'attachment':'hook-context',origin:first?{kind:'engine'}:{kind:'plugin',event:source==='tool'?'tool.call':'prompt.submit'}},
    async()=>({uuid,message:{role:'user',content:[{type:'text',text:'<system-reminder>\n'+text+'\n</system-reminder>'}]}}));
};
const ruleStep=async(h:any,turnId:string,model='claude-sonnet-4-6',extra:object={})=>{
  for await(const _ of h.run('turn.step',{turnId,index:0,model,messageCount:12,...extra},async function*(){yield{kind:'text',text:'完成'};})){}
};
const ruleRows=(text:string)=>[{role:'user',content:[{type:'text',text:'<system-reminder>\n'+text+'\n</system-reminder>'}]}];

test('中立规则只用当前根请求的精确原生行确认，重载核对保留的正文行',async()=>{
  const {CLAUDE_RULES,RULES_HEADER,MEMBER_RULES_REVISION}=await ruleModule(),store=new Map<string,unknown>();
  const h=await harness({store}),full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude;
  h.response('session-model','claude-sonnet-4-6');
  await h.run('session.start',{});
  const native=[{name:'native',text:'原生正文'}],before=h.calls.length;
  const composed=await h.run('prompt.context',{blocks:native},async()=>({blocks:native}));
  assert.deepEqual(composed.blocks,[...native,{name:'nxbridge:member-rules',text:full}]);
  assert.equal(h.calls.length,before);
  assert.equal((await ruleInput(h)).context,undefined,'首个原生上下文和提交不会各附一份');
  await h.run('turn.start',{turnId:'first'});
  await ruleRow(h,full,'first');
  h.response('messages',ruleRows(full+' '));
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,undefined,'只有行保存还未证明根请求的上下文');
  await ruleStep(h,'first',undefined,{agentId:'sub'});
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,undefined);
  h.response('messages',ruleRows(full.replace('replace','omit')));
  await ruleStep(h,'first');
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,undefined,'被中途改写的全文不能确认');
  h.response('messages',ruleRows(full));
  await ruleStep(h,'first');
  const confirmed=h.calls.findLast(c=>c.operation==='register');
  assert.equal(confirmed.neutral_rules_revision,MEMBER_RULES_REVISION);
  assert.equal(confirmed.neutral_rules_capability,1);
  assert.equal(h.appends.length,0);

  const resumed=await harness({store});
  resumed.response('session-model',new Error('重载时暂时读不到型号'));
  resumed.response('messages',(args:any)=>args?.after==='carrier-row'?[]:[...ruleRows(full),{role:'assistant'}]);
  await resumed.run('session.start',{});
  assert.equal(resumed.calls.find(c=>c.operation==='context-start').neutral_rules_revision,MEMBER_RULES_REVISION);
  assert.equal((await ruleInput(resumed)).context,undefined);
  resumed.session('clear');
  await resumed.snapshot();
  assert.equal(resumed.calls.at(-1).neutral_rules_capability,undefined);

  const rewound=await harness({store});
  rewound.response('session-model','claude-sonnet-4-6');
  rewound.response('messages',(args:any)=>args?.after?{deny:'已重绕'}:[{role:'assistant'}]);
  await rewound.run('session.start',{});
  assert.equal(rewound.calls.find(c=>c.operation==='context-start').neutral_rules_capability,undefined);
  assert.deepEqual((await ruleInput(rewound)).context,[full]);
});

test('新对话型号尚未解析时先附通用全文，解析出实际系列后才确认相应规则',async()=>{
  const h=await harness(),{CLAUDE_RULES,FAMILY_NOTICE,FAMILY_SECTIONS,MEMBER_RULES_REVISION,RULES_HEADER}=await ruleModule();
  h.response('session-model','default');
  await h.run('session.start',{});
  const generic=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.unknown;
  assert.equal((await ruleBlock(h)).blocks[0].text,generic);
  await h.run('turn.start',{turnId:'first'});
  await ruleRow(h,generic,'first');
  h.response('messages',ruleRows(generic));
  await ruleStep(h,'first','claude-sonnet-4-6');
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,undefined);
  assert.deepEqual((await ruleInput(h)).context,[FAMILY_NOTICE('claude',FAMILY_SECTIONS.claude)]);
});

test('旧对话规则在下一次自然空闲提交一次送达，忙轮、拒绝和并发不重复',async()=>{
  const h=await harness(),{CLAUDE_RULES,RULES_HEADER,MEMBER_RULES_REVISION}=await ruleModule();
  const full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude;
  h.response('session-model','claude-sonnet-4-6');
  h.response('messages',[{role:'assistant',text:'升级前的回复'}]);
  await h.run('session.start',{});
  assert.deepEqual((await ruleBlock(h)).blocks,[]);
  assert.equal((await ruleInput(h,{turnId:'busy'})).context,undefined);
  assert.equal((await ruleInput(h,{},async()=>({drop:'拒绝'}))).drop,'拒绝');
  let release!:()=>void,entered!:()=>void;
  const start=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
  const pending=ruleInput(h,{},async(e:any)=>{entered();await gate;return{text:e.text,context:e.context};});
  await start;
  assert.equal((await ruleInput(h)).context,undefined,'同时到达的提交不能再次附正文');
  release();
  assert.deepEqual((await pending).context,[full]);
  await ruleRow(h,full,'input');
  await h.run('turn.start',{turnId:'idle'});
  h.response('messages',ruleRows(full));
  await ruleStep(h,'idle');
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_capability,1);
  assert.equal((await ruleInput(h)).context,undefined);
  assert.equal(h.appends.length,0);
});

test('规则已写入但轮次提前中止时核对保留的行，行丢失才重送',async()=>{
  for(const kept of [true,false]){
    const h=await harness();
    h.response('session-model','claude-sonnet-4-6');
    h.response('messages',(args:any)=>args?.after?(kept?[]:{deny:'已撤回'}):[{role:'assistant'}]);
    await h.run('session.start',{});
    const full=(await ruleInput(h)).context[0];
    await ruleRow(h,full,'input');
    await h.run('turn.start',{turnId:'canceled'});
    await h.run('turn.complete',{turnId:'canceled',isAborted:true});
    await h.snapshot();
    assert.equal(h.calls.at(-1).neutral_rules_capability,undefined);
    assert.deepEqual((await ruleInput(h)).context,kept?undefined:[full]);
    if(!kept)await ruleRow(h,full,'input','replacement-row');
    await h.run('turn.start',{turnId:'next'});
    h.response('messages',ruleRows(full));
    await ruleStep(h,'next');
    assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_capability,1);
  }
});

test('已确认规则遇到真实家族变化和压缩会撤回资格，模型读取失败不假造变化',async()=>{
  const h=await harness(),{FAMILY_NOTICE,FAMILY_SECTIONS,MEMBER_RULES_REVISION,RULES_HEADER,CLAUDE_RULES}=await ruleModule();
  h.response('session-model','claude-sonnet-4-6');
  await h.run('session.start',{});
  const first=(await ruleBlock(h)).blocks[0].text;
  await h.run('turn.start',{turnId:'first'});
  await ruleRow(h,first,'first');
  h.response('messages',ruleRows(first));
  await ruleStep(h,'first');
  for(const failed of [new Error('模型查询失败'),'default']){
    h.response('session-model',failed);
    await h.run('command.run',{command:'model'});
    await h.tick();await h.flush();
    await h.snapshot();
    assert.equal(h.calls.at(-1).neutral_rules_revision,MEMBER_RULES_REVISION);
  }
  h.response('session-model','custom-gateway-model-v1');
  await h.run('command.run',{command:'model'});
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_capability,undefined);
  const notice=FAMILY_NOTICE('unknown',FAMILY_SECTIONS.unknown);
  assert.deepEqual((await ruleInput(h)).context,[notice]);
  await ruleRow(h,notice,'input','family-row');
  await h.run('turn.start',{turnId:'second'});
  h.response('messages',ruleRows(notice));
  await ruleStep(h,'second','custom-gateway-model-v1');
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_revision,MEMBER_RULES_REVISION);
  await h.run('session.compact',{trigger:'precompute'},async()=>({messages:[]}));
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_revision,MEMBER_RULES_REVISION);
  await h.run('session.compact',{trigger:'manual'},async()=>({messages:[]}));
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_capability,undefined);
  const after=(await ruleBlock(h)).blocks[0].text;
  assert.equal(after,RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.unknown);
  assert.equal((await ruleInput(h)).context,undefined);
});

test('压缩保留尾部规则时核对保留正文，只补被删掉的家族替换',async()=>{
  for(const keptFamily of [true,false]){
    const h=await harness(),{FAMILY_NOTICE,FAMILY_SECTIONS}=await ruleModule();
    h.response('session-model','claude-sonnet-4-6');
    await h.run('session.start',{});
    const full=(await ruleBlock(h)).blocks[0].text;
    await h.run('turn.start',{turnId:'full'});
    await ruleRow(h,full,'first','full-row');
    h.response('messages',ruleRows(full));
    await ruleStep(h,'full');
    h.response('session-model','gpt-5.4');
    const family=FAMILY_NOTICE('gpt',FAMILY_SECTIONS.gpt);
    assert.deepEqual((await ruleInput(h)).context,[family]);
    await ruleRow(h,family,'input','family-row');
    await h.run('turn.start',{turnId:'family'});
    h.response('messages',[...ruleRows(full),...ruleRows(family)]);
    await ruleStep(h,'family','gpt-5.4');
    await h.run('session.compact',{trigger:'auto'},async()=>({messages:[]}));
    assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_capability,undefined);
    h.response('messages',(args:any)=>args?.after?
      args.after==='full-row'||keptFamily?[]:{deny:'压缩删除了原家族提醒'}:
      keptFamily?[...ruleRows(full),...ruleRows(family)]:ruleRows(full));
    assert.deepEqual((await ruleBlock(h)).blocks,[]);
    assert.deepEqual((await ruleInput(h)).context,keptFamily?undefined:[family]);
    if(!keptFamily){
      await ruleRow(h,family,'input','new-family-row');
      h.response('messages',(args:any)=>args?.after?
        args.after==='family-row'?{deny:'已删除'}:[]:[...ruleRows(full),...ruleRows(family)]);
    }
    await h.run('turn.start',{turnId:'compacted'});
    await ruleStep(h,'compacted','gpt-5.4');
    assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_capability,1);
  }
});

test('不受支持的原生版本只登记缺口，所有规则入口都不会注入',async()=>{
  const h=await harness();
  h.response('session-version','2.1.329');
  h.response('session-model','claude-sonnet-4-6');
  await h.run('session.start',{});
  const registered=h.calls.find(c=>c.operation==='context-start');
  assert.deepEqual(registered.neutral_rules_gap,{code:'unsupported_engine',version:'2.1.329'});
  assert.equal(registered.neutral_rules_capability,undefined);
  assert.deepEqual((await ruleBlock(h)).blocks,[]);
  assert.equal((await ruleInput(h)).context,undefined);
  await h.run('turn.start',{turnId:'old-host'});
  await ruleStep(h,'old-host');
  assert.equal(h.calls.some(c=>c.neutral_rules_capability===1),false);
});

test('开发版按原生上报的基础版本判断规则支持',async()=>{
  for(const [minor,supported] of [[329,false],[332,true]]){
    const h=await harness();
    h.response('session-version',{version:`2.1.${minor}-dev.20261208.sha-test`,base:`2.1.${minor}-dev`});
    h.response('session-model','claude-sonnet-4-6');
    await h.run('session.start',{});
    assert.equal((await ruleBlock(h)).blocks.length,supported?1:0);
    const start=h.calls.find(c=>c.operation==='context-start');
    assert.equal(start.neutral_rules_gap?.code,supported?undefined:'unsupported_engine');
  }
});

test('恢复或分叉没有缓存时从原生归属核对署名正文，单纯引用不算规则采纳',async()=>{
  const {RULES_HEADER,MEMBER_RULES_REVISION,CLAUDE_RULES}=await ruleModule(),full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude;
  for(const authored of [true,false]){
    const h=await harness();
    h.session('fork');
    h.response('session-model','claude-sonnet-4-6');
    h.response('messages',(args:any)=>args?.after==='inherited'?[]:[...ruleRows(full),{role:'assistant',uuid:'tail'}]);
    h.response('files',{'/current-transcript.jsonl':JSON.stringify(authored?
      {type:'attachment',uuid:'inherited',attachment:{type:'context_sections',sections:[{name:'nxbridge:member-rules',text:full}]}}:
      {type:'user',uuid:'inherited',message:{role:'user',content:full}})+'\n'});
    await h.run('session.start',{});
    const start=h.calls.find(c=>c.operation==='context-start');
    assert.equal(start.neutral_rules_capability,authored?1:undefined);
    assert.equal(start.neutral_rules_gap?.code,authored?undefined:'delivery_unverified');
    assert.deepEqual((await ruleBlock(h)).blocks,[]);
    assert.deepEqual((await ruleInput(h)).context,authored?undefined:[full]);
    if(!authored){
      await h.run('turn.start',{turnId:'verified'});
      await ruleStep(h,'verified');
      assert.equal(h.calls.findLast(c=>c.operation==='context-start').neutral_rules_capability,undefined);
      assert.equal(h.calls.some(c=>c.neutral_rules_capability===1),false,'重新提交本身也不能确认');
      await h.run('turn.complete',{turnId:'verified'});
      h.response('messages',(args:any)=>args?.after==='fresh-rules'?[]:ruleRows(full));
      const sent=await ruleInput(h);
      assert.deepEqual(sent.context,[full]);
      await ruleRow(h,full,'input','fresh-rules');
      await h.run('turn.start',{turnId:'retry-native'});
      await ruleStep(h,'retry-native');
      assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_revision,MEMBER_RULES_REVISION);
    }
  }
});

const ruleDiskPath='/current-transcript.jsonl';
const diskRuleSection=(uuid:string,text:string,extra:object={})=>JSON.stringify({type:'attachment',uuid,...extra,
  attachment:{type:'context_sections',sections:[{name:'nxbridge:member-rules',text}]}});

test('大日志分批找到中间跨 UTF-8 块的全文并确认其后的家族提醒',async()=>{
  const h=await harness(),{CLAUDE_RULES,FAMILY_NOTICE,FAMILY_SECTIONS,MEMBER_RULES_REVISION,RULES_HEADER}=await ruleModule();
  const full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude,family=FAMILY_NOTICE('gpt',FAMILY_SECTIONS.gpt);
  h.session('copied');
  h.response('session-model','gpt-5.4');
  const fromChain=new Set(['full','family']);
  h.response('messages',(args:any)=>args?.after?(fromChain.has(args.after)?[]:{deny:'已回退'}):[...ruleRows(full),...ruleRows(family)]);
  const range=2*1024*1024,size=278*range+17;
  const fullRow=Buffer.from('\n'+diskRuleSection('full',full,{hostMetadata:'中文🙂'})+'\r\n');
  const familyRow=Buffer.from('\n'+JSON.stringify({type:'attachment',uuid:'family',attachment:{type:'hook_additional_context',hookName:'prompt.submit',content:[family]}})+'\n');
  const removedRow=Buffer.from('\n'+diskRuleSection('rewound',full)+'\n');
  const entries=[{at:size-146*range-fullRow.indexOf('中')-1,bytes:fullRow},
    {at:size-3*range,bytes:removedRow},{at:size-familyRow.length-32,bytes:familyRow}];
  const read=h.$.fs.read;
  let reads=0;
  h.$.fs.stat=async()=>({size,mtimeMs:1});
  h.$.fs.read=async(file,options)=>{
    if(file!==ruleDiskPath)return read(file,options);
    assert.equal(options?.as,'bytes');
    const {offset=0,length=0}=options!;
    assert.ok(length>0&&length<=range);
    reads++;
    const bytes=Buffer.alloc(length,32);
    const end=offset+length;

    for(const entry of entries){
      const from=Math.max(offset,entry.at),to=Math.min(end,entry.at+entry.bytes.length);
      if(from<to)entry.bytes.copy(bytes,from-offset,from-entry.at,to-entry.at);
    }
    return{base64:bytes.toString('base64')};
  };
  await h.run('session.start',{});
  assert.equal(reads,1,'启动事件只检查尾部一个块');
  assert.equal(h.calls.find(c=>c.operation==='context-start').neutral_rules_capability,undefined);
  assert.equal((await ruleInput(h)).context,undefined,'扫描进行中保留现有规则');
  for(let batch=0;batch<42&&!h.calls.some(c=>c.neutral_rules_capability===1);batch++)await h.flush();
  assert.ok(reads>=147&&reads<160,'越过中间记录后停止，不扫描开头剩余数据');
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_revision,MEMBER_RULES_REVISION);
  assert.equal((await ruleInput(h)).context,undefined);
});

test('续开的载体最后一行写完后，正常轮次结束时从增长部分恢复',async()=>{
  const h=await harness(),{CLAUDE_RULES,MEMBER_RULES_REVISION,RULES_HEADER}=await ruleModule();
  const full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude,line=diskRuleSection('copied',full);
  h.response('session-model','claude-sonnet-4-6');
  h.response('messages',(args:any)=>args?.after==='copied'?[]:ruleRows(full));
  h.response('files',{[ruleDiskPath]:line.slice(0,-4)});
  await h.run('session.start',{});
  assert.equal(h.calls.find(c=>c.operation==='context-start').neutral_rules_gap?.code,'delivery_unverified');
  await h.run('turn.start',{turnId:'finishing-copy'});
  await ruleStep(h,'finishing-copy');
  h.response('files',{[ruleDiskPath]:line+'\n'});
  await h.run('turn.complete',{turnId:'finishing-copy'});
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_revision,MEMBER_RULES_REVISION);
  assert.equal((await ruleInput(h)).context,undefined);
});

test('扫描期间替换的记录必须从当前文件重新核对，旧载体不能发布资格',async()=>{
  const h=await harness(),{CLAUDE_RULES,MEMBER_RULES_REVISION,RULES_HEADER}=await ruleModule();
  const full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude;
  const old=diskRuleSection('before',full)+'\n',current=diskRuleSection('after-',full)+'\n';
  assert.equal(Buffer.byteLength(old),Buffer.byteLength(current));
  h.response('session-model','claude-sonnet-4-6');
  h.response('messages',(args:any)=>args?.after?[]:ruleRows(full));
  h.response('files',{[ruleDiskPath]:old});
  const read=h.$.fs.read,stat=h.$.fs.stat;
  let mtimeMs=1;
  h.$.fs.stat=async(file)=>({...await stat(file),mtimeMs});
  h.$.fs.read=async(file,options)=>{
    const result=await read(file,options);
    if(file===ruleDiskPath&&mtimeMs===1){
      h.response('files',{[ruleDiskPath]:current});
      mtimeMs=2;
    }
    return result;
  };
  await h.run('session.start',{});
  assert.equal(h.calls.find(c=>c.operation==='context-start').neutral_rules_capability,undefined);
  await h.flush();
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_revision,MEMBER_RULES_REVISION);
  h.response('messages',(args:any)=>args?.after==='before'?{deny:'旧文件行'}:args?.after?[]:ruleRows(full));
  assert.equal((await ruleInput(h)).context,undefined,'登记使用的是新文件行');
});

test('原生定时器被拒绝时，正常根轮次仍会开启补送路径',async()=>{
  const h=await harness(),{CLAUDE_RULES,MEMBER_RULES_REVISION,RULES_HEADER}=await ruleModule();
  const full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude;
  h.response('session-model','claude-sonnet-4-6');
  h.response('messages',(args:any)=>args?.after==='fresh'?[]:ruleRows(full));
  h.response('files',{[ruleDiskPath]:' '.repeat(3*1024*1024)});
  h.$.clock.after=()=>({cancel(){}});
  await h.run('session.start',{});
  assert.equal((await ruleInput(h)).context,undefined);
  await h.run('turn.start',{turnId:'waiting'});
  await ruleStep(h,'waiting');
  await h.run('turn.complete',{turnId:'waiting'});
  assert.deepEqual((await ruleInput(h)).context,[full]);
  await ruleRow(h,full,'input','fresh');
  await h.run('turn.start',{turnId:'recovered'});
  await ruleStep(h,'recovered');
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_revision,MEMBER_RULES_REVISION);
});

test('切换会话或压缩时丢弃前一代尚未完成的磁盘检查',async()=>{
  const {CLAUDE_RULES,MEMBER_RULES_REVISION,RULES_HEADER}=await ruleModule();
  const full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude;
  for(const compact of [false,true]){
    const h=await harness(),read=h.$.fs.read;
    let reads=0;
    h.$.fs.read=async(file,options)=>{if(file===ruleDiskPath)reads++;return read(file,options);};
    h.response('session-model','claude-sonnet-4-6');
    h.response('messages',(args:any)=>args?.after?[]:ruleRows(full));
    h.response('files',{[ruleDiskPath]:diskRuleSection('old-generation',full)+'\n'+' '.repeat(3*1024*1024)});
    await h.run('session.start',{});
    assert.equal(reads,1);
    h.response('messages',[]);
    if(compact)await h.run('session.compact',{trigger:'manual'},async()=>({messages:[]}));
    else{h.session('new-generation');await h.snapshot();}
    await h.flush();
    assert.equal(reads,1,'旧定时器不会继续扫描');
    assert.equal(h.calls.some(c=>c.neutral_rules_capability===1),false);
    assert.equal((await ruleBlock(h)).blocks[0].text,full);
  }
});

test('磁盘不可读及旧失败缓存不会阻拦安全载体补送，仍需当前原生回执',async()=>{
  const {CLAUDE_RULES,MEMBER_RULES_REVISION,RULES_HEADER}=await ruleModule();
  const full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude;
  for(const revision of ['mr:previous-fixture',MEMBER_RULES_REVISION]){
    const store=new Map<string,unknown>([['member-rule-adoption:session',{revision,failed:'claude',retried:true,retryFamily:'claude'}]]);
    const h=await harness({store});
    h.response('session-model','claude-sonnet-4-6');
    h.response('messages',(args:any)=>args?.after==='local' ? [] : ruleRows(full));
    h.$.fs.stat=async()=>{throw Error('原生文件读取被拒绝');};
    await h.run('session.start',{});
    assert.equal(h.calls.find(c=>c.operation==='context-start').neutral_rules_gap?.code,'delivery_unverified');
    assert.deepEqual((await ruleInput(h)).context,[full]);
    await ruleRow(h,full,'input','local');
    assert.equal(h.calls.some(c=>c.neutral_rules_capability===1),false);
    await h.run('turn.start',{turnId:'recovery'});
    await ruleStep(h,'recovery');
    assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_revision,MEMBER_RULES_REVISION);
  }
});

test('API 只返回最近的 4096 行时继续用安全载体恢复',async()=>{
  const h=await harness(),{CLAUDE_RULES,MEMBER_RULES_REVISION,RULES_HEADER}=await ruleModule();
  const full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude;
  h.response('session-model','claude-sonnet-4-6');
  h.response('messages',Array.from({length:4096},(_,index)=>({role:'assistant',uuid:`history-${index}`})));
  await h.run('session.start',{});
  assert.equal(h.calls.find(c=>c.operation==='context-start').neutral_rules_capability,undefined);
  assert.deepEqual((await ruleInput(h)).context,[full]);
  await ruleRow(h,full,'input','new-full');
  h.response('messages',(args:any)=>args?.after==='new-full'?[]:ruleRows(full));
  await h.run('turn.start',{turnId:'full-window'});
  await ruleStep(h,'full-window');
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_revision,MEMBER_RULES_REVISION);
});

test('实际已解析模型优先于同一别名，旧对话回退会发现已删除的家族节',async()=>{
  const h=await harness(),{FAMILY_NOTICE,FAMILY_SECTIONS}=await ruleModule();
  h.response('session-model','gateway-selection');
  await h.run('session.start',{});
  const full=(await ruleBlock(h)).blocks[0].text;
  await ruleRow(h,full,'first','full-row');
  await h.run('turn.start',{turnId:'first'});
  h.response('messages',ruleRows(full));
  await ruleStep(h,'first','gpt-5.4');
  const gpt=FAMILY_NOTICE('gpt',FAMILY_SECTIONS.gpt);
  assert.deepEqual((await ruleInput(h)).context,[gpt]);
  await ruleRow(h,gpt,'input','family-row');
  await h.run('turn.start',{turnId:'second'});
  h.response('messages',(args:any)=>args?.after?[]:[...ruleRows(full),...ruleRows(gpt)]);
  await ruleStep(h,'second','gpt-5.4');
  await h.tick();await h.flush();
  assert.equal((await ruleInput(h)).context,undefined);
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,1);

  h.response('messages',(args:any)=>args?.after==='family-row'?{deny:'原生回退'}:args?.after?[]:ruleRows(full));
  assert.deepEqual((await ruleInput(h)).context,[gpt]);
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,undefined);
});

test('未进入原生请求的规则只在核对历史后重试一次，许可的提示命令也能携带',async()=>{
  const store=new Map<string,unknown>(),h=await harness({store});
  h.response('session-model','claude-sonnet-4-6');
  h.response('messages',[{role:'assistant',uuid:'old-row'}]);
  await h.run('session.start',{});
  const promptCommand={name:'test-plugin:proof',args:''};
  const sent=await ruleInput(h,{command:promptCommand});
  assert.equal(sent.context.length,1);
  await h.run('turn.start',{turnId:'one'});
  await ruleStep(h,'one');
  assert.equal((await ruleInput(h)).context,undefined,'原生轮次未结束时保留认领');
  await h.run('turn.complete',{turnId:'one'});
  assert.deepEqual((await ruleInput(h)).context,sent.context);
  await h.run('turn.start',{turnId:'retry'});
  await ruleStep(h,'retry');
  await h.run('turn.complete',{turnId:'retry'});
  for(const turnId of ['two','three']){
    assert.equal((await ruleInput(h)).context,undefined);
    await h.run('turn.start',{turnId});
    await ruleStep(h,turnId);
  }
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,undefined);
  assert.equal(h.calls.at(-1).neutral_rules_gap?.code,'delivery_unverified');
  const reloaded=await harness({store});
  reloaded.response('session-model','claude-sonnet-4-6');
  reloaded.response('messages',[{role:'assistant',uuid:'old-row'}]);
  await reloaded.run('session.start',{});
  assert.equal(reloaded.calls.find(c=>c.operation==='context-start').neutral_rules_gap?.code,'delivery_unverified');
  assert.equal((await ruleInput(reloaded)).context,undefined,'重载不重置已经用完的机会');
});

test('宿主一时读不到规则证据保留认领，下一请求确认同一行',async()=>{
  const h=await harness();
  h.response('session-model','claude-sonnet-4-6');
  await h.run('session.start',{});
  const full=(await ruleBlock(h)).blocks[0].text;
  await ruleRow(h,full,'first','same-row');
  await h.run('turn.start',{turnId:'main'});
  h.response('messages',new Error('宿主接口暂不可用'));
  await ruleStep(h,'main');
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,undefined);
  h.response('messages',(args:any)=>args?.after==='same-row'?[]:ruleRows(full));
  assert.equal((await ruleInput(h)).context,undefined);
  await ruleStep(h,'main','claude-sonnet-4-6',{index:1});
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_capability,1);
});

test('重载时暂未返回本会话的载体行，根请求到达后仍核对原认领',async()=>{
  const {CLAUDE_RULES,MEMBER_RULES_REVISION,RULES_HEADER}=await ruleModule();
  const full=RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.claude;
  const store=new Map<string,unknown>([['member-rule-adoption:session',{
    revision:MEMBER_RULES_REVISION,carrierState:1,retried:true,retryFamily:'claude',
    pending:{uuid:'recorded',source:'input',kind:'full',family:'claude'}
  }]]);
  const h=await harness({store});
  h.response('session-model','claude-sonnet-4-6');
  h.response('messages',(args:any)=>args?.after?{deny:'原生载体行仍在安装'}:ruleRows(full));
  await h.run('session.start',{});
  assert.equal(h.calls.find(c=>c.operation==='context-start').neutral_rules_capability,undefined);
  assert.equal((await ruleInput(h)).context,undefined);
  h.response('messages',(args:any)=>args?.after==='recorded'?[]:ruleRows(full));
  await h.run('turn.start',{turnId:'after-reload'});
  await ruleStep(h,'after-reload');
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_revision,MEMBER_RULES_REVISION);
});

test('已保存的规则行连续两次没进入请求就报告缺口，不继续全量读取或重发',async()=>{
  const h=await harness();
  h.response('session-model','claude-sonnet-4-6');
  await h.run('session.start',{});
  const full=(await ruleBlock(h)).blocks[0].text;
  await ruleRow(h,full,'first','saved-row');
  await h.run('turn.start',{turnId:'main'});
  let reads=0;
  h.response('messages',(args:any)=>{if(args?.as==='api')reads++;return[];});
  await ruleStep(h,'main');
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_gap,undefined);
  await ruleStep(h,'main','claude-sonnet-4-6',{index:1});
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,undefined);
  assert.equal(h.calls.at(-1).neutral_rules_gap?.code,'delivery_unverified');
  for(let index=2;index<7;index++)await ruleStep(h,'main','claude-sonnet-4-6',{index});
  await h.run('turn.complete',{turnId:'main'});
  assert.equal((await ruleInput(h)).context,undefined);
  assert.equal(reads,2);
});

test('首个压缩后请求暂时读不到历史，下一请求重新核验并恢复资格',async()=>{
  const h=await harness();
  h.response('session-model','claude-sonnet-4-6');
  await h.run('session.start',{});
  const full=(await ruleBlock(h)).blocks[0].text;
  await ruleRow(h,full,'first','kept-row');
  await h.run('turn.start',{turnId:'main'});
  h.response('messages',(args:any)=>args?.after?[]:ruleRows(full));
  await ruleStep(h,'main');
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_capability,1);
  await h.run('session.compact',{trigger:'auto'},async()=>({messages:[]}));
  h.response('messages',new Error('压缩中的宿主接口暂时不可用'));
  await ruleStep(h,'main','claude-sonnet-4-6',{index:1});
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,undefined);
  assert.equal(h.calls.at(-1).neutral_rules_gap?.code,'delivery_unverified');
  h.response('messages',(args:any)=>args?.after?[]:ruleRows(full));
  await ruleStep(h,'main','claude-sonnet-4-6',{index:2});
  const registered=h.calls.findLast(c=>c.operation==='register');
  assert.equal(registered.neutral_rules_capability,1);
  assert.equal(registered.neutral_rules_gap,undefined);
});

test('宿主暂停的旧提交还在等待结果时，另一轮结束不重复认领规则',async()=>{
  const h=await harness();
  h.response('session-model','claude-sonnet-4-6');
  h.response('messages',[{role:'assistant',uuid:'original'}]);
  await h.run('session.start',{});
  let signal!:()=>void, release!:()=>void;
  const started=new Promise<void>(resolve=>signal=resolve), hold=new Promise<void>(resolve=>release=resolve);
  const waiting=ruleInput(h,{},async(e:any)=>{signal();await hold;return{text:e.text,context:e.context};});
  await started;
  await h.run('turn.start',{turnId:'other'});
  await ruleStep(h,'other');
  await h.run('turn.complete',{turnId:'other'});
  assert.equal((await ruleInput(h)).context,undefined);
  release();
  assert.equal((await waiting).context.length,1);
});

test('新对话用原生渲染提供的已解析模型，忽略测量、队友和默认占位符',async()=>{
  const h=await harness(),{CLAUDE_RULES,RULES_HEADER,MEMBER_RULES_REVISION}=await ruleModule();
  h.response('session-model','default');
  await h.run('session.start',{});
  for(const traits of [['analysis'],['teammate']])await h.run('prompt.compose',{traits,model:'gemini-3-pro'},async()=>({sections:[]}));
  const sections=[{id:'stock',scope:'session',text:'原生段落'}];
  assert.deepEqual(await h.run('prompt.compose',{traits:['print'],model:'gpt-5.4'},async()=>({sections})),{sections});
  assert.equal((await ruleBlock(h)).blocks[0].text,RULES_HEADER(MEMBER_RULES_REVISION)+CLAUDE_RULES.gpt);
});

test('自动压缩丢掉规则后，只有同一根轮次的原生工具结果可重新附全文',async()=>{
  const h=await harness();
  h.response('session-model','claude-sonnet-4-6');
  await h.run('session.start',{});
  const full=(await ruleBlock(h)).blocks[0].text;
  await h.run('turn.start',{turnId:'main'});
  await ruleRow(h,full,'first','first-carrier');
  h.response('messages',ruleRows(full));
  await ruleStep(h,'main');
  await h.run('session.compact',{trigger:'auto'},async()=>({messages:[]}));
  assert.deepEqual((await ruleBlock(h)).blocks,[],'压缩的前置组装仍能看到即将被替换的旧链');
  h.response('messages',(args:any)=>args?.after==='new-carrier'?[]:args?.after?{deny:'压缩删除原行'}:[{role:'assistant'}]);
  await ruleStep(h,'main','claude-sonnet-4-6',{index:1});
  await h.snapshot();
  assert.equal(h.calls.at(-1).neutral_rules_capability,undefined,'真实的压缩后请求必须重查当前链');
  const toolResult=async()=>({result:'原生结果'});
  const sub=await h.run('tool.call',{tool:'Read',tool_use_id:'sub-tool',agentId:'child'},toolResult);
  assert.equal(sub.context,undefined);
  const denied=await h.run('tool.call',{tool:'Read',tool_use_id:'denied-tool'},async()=>({deny:'工具被宿主拒绝'}));
  assert.equal(denied.context,undefined);
  const stop=new AbortController();
  h.response('session-model',()=>{stop.abort();return'claude-sonnet-4-6';});
  const aborted=await h.run('tool.call',{tool:'Read',tool_use_id:'canceled-tool'},toolResult,stop.signal);
  assert.equal(aborted.context,undefined);
  h.response('session-model','claude-sonnet-4-6');
  const root=await h.run('tool.call',{tool:'Read',tool_use_id:'root-tool'},toolResult);
  assert.deepEqual(root,{result:'原生结果',context:[full]});
  const parallel=await h.run('tool.call',{tool:'Read',tool_use_id:'another-root-tool'},toolResult);
  assert.equal(parallel.context,undefined);
  await ruleRow(h,full,'tool','new-carrier');
  h.response('messages',(args:any)=>args?.after==='new-carrier'?[]:args?.after?{deny:'压缩删除原行'}:ruleRows(full));
  await ruleStep(h,'main','claude-sonnet-4-6',{index:2});
  assert.equal(h.calls.findLast(c=>c.operation==='register').neutral_rules_capability,1);
});
const questionsModule=async()=>import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/questions.js')).href);
const ROOM_CAPS={capabilities:{room:true,images:true}};
const roomMembers=(...labels:string[])=>({room_id:'room-1',roster_revision:labels.length,members:[{member_id:'self',host:'claude',label:'claude'},...labels.map(label=>({member_id:label+'-id',host:label==='codex'?'codex':'agy',label}))],lines:labels.filter(label=>label!=='codex').map(label=>`room member: nxbridge:${label}, state ready`)});
const pairedStatus=(extra:object={})=>({paired:true,pair_id:'p',self:{member_id:'self',session_id:'session'},partner:{member_id:'codex-id',state:'ready'},...extra});

async function roomHarness(options:{store?:Map<string,unknown>;caps?:object|undefined}={}){
  const h=await harness({store:options.store});
  h.response('context-start',{registered:true,owner:'user',...('caps' in options?options.caps:ROOM_CAPS)});
  h.response('status',pairedStatus());
  await h.run('session.start',{});
  return h;
}

test('房间地址和正文标记只做词法解析：原样交出名字、列表和 #后缀，标记只认开头连续一串',async()=>{
  const {parseAddress,parseMarkers,roomSendFields}=await roomModule();
  assert.equal(parseAddress('codex'),undefined);
  assert.deepEqual(parseAddress(' NXBridge : Codex '),{raw:'NXBridge : Codex',to:['Codex'],legacy:true});
  assert.deepEqual(parseAddress('nxbridge:gemini'),{raw:'nxbridge:gemini',to:['gemini'],legacy:false});
  assert.deepEqual(parseAddress('nxbridge: Gemini , codex ,#ab12'),{raw:'nxbridge: Gemini , codex ,#ab12',to:['Gemini','codex'],inReplyTo:'ab12',legacy:false});
  assert.deepEqual(parseAddress('nxbridge:codex#ab12'),{raw:'nxbridge:codex#ab12',to:['codex'],inReplyTo:'ab12',legacy:false});
  assert.deepEqual(parseAddress('nxbridge:ALL# 9f3e '),{raw:'nxbridge:ALL# 9f3e',to:'all',inReplyTo:'9f3e',legacy:false});
  assert.deepEqual(parseAddress('nxbridge:op'),{raw:'nxbridge:op',to:'op',legacy:false});

  assert.deepEqual(parseAddress('nxbridge:all,nobody#a,b').to,['all','nobody']);assert.equal(parseAddress('nxbridge:all,nobody#a,b').inReplyTo,'a,b');
  assert.deepEqual(parseAddress('nxbridge:codex#'),{raw:'nxbridge:codex#',to:['codex'],legacy:true});
  for(const raw of ['nxbridge:','nxbridge: , ','nxbridge:#ab'])assert.equal(parseAddress(raw).invalid,true,raw);
  const caps={room:true,images:true};
  assert.deepEqual(parseMarkers(' [Reply] [close][IMG:r-1] [img:r2]\n正文 [img:r3] [close]',caps),{message:'正文 [img:r3] [close]',reply:true,close:true,images:['r-1','r2']});
  assert.deepEqual(parseMarkers('请看 [reply] 这里',caps),{message:'请看 [reply] 这里',reply:false,close:false,images:[]});
  assert.deepEqual(parseMarkers('  正文',caps),{message:'  正文',reply:false,close:false,images:[]});
  assert.deepEqual(parseMarkers('[img:bad ref] x',caps).message,'[img:bad ref] x');
  assert.deepEqual(parseMarkers('[reply][close] x',{room:true,images:false}),{message:'x',reply:true,close:true,images:[]});
  assert.deepEqual(parseMarkers('[reply][img:r] x',{room:true,images:false}),{message:'[img:r] x',reply:true,close:false,images:[]});
  assert.deepEqual(roomSendFields(parseAddress('nxbridge:codex'),parseMarkers('x',caps)),{to:['codex']});
  assert.deepEqual(roomSendFields(parseAddress('nxbridge:gemini#ab'),parseMarkers('[close][img:r] x',caps)),{to:['gemini'],in_reply_to:'ab',close_topic:true,image_refs:['r']});
});

test('消息编号只从投递块第一行读取：正文里引用的消息头不算，合并投递按前导行列出的编号',async()=>{
  const {messageIds}=await questionsModule();
  assert.deepEqual(messageIds('<cross-session-message from-name="codex (nxbridge:codex)" from-mode="bypass">\n[nxbridge message_id=0a-1 reply_expected in_reply_to=0b-2]\n正文\n</cross-session-message>'),['0a-1']);
  assert.deepEqual(messageIds('[nxbridge message_id=1234-abcd]正文'),['1234-abcd']);

  assert.deepEqual(messageIds('〔宿主附注〕\n<cross-session-message from-name="codex">\n[nxbridge message_id=ab-1]\n[nxbridge message_id=cd-2]\n</cross-session-message>'),['ab-1']);
  assert.deepEqual(messageIds('[nxbridge message_id=aaa1]\n引用：[nxbridge message_id=bbb2]\n[nxbridge message_id=ccc3]'),['aaa1']);
  assert.deepEqual(messageIds('引用别人的消息\n[nxbridge message_id=bbb2]'),[]);
  assert.deepEqual(messageIds('[nxbridge batch count=3 message_ids=a1,b2,c3]\n[nxbridge message_id=a1]\nx'),['a1','b2','c3']);
  assert.deepEqual(messageIds('[nxbridge batch count=2 message_ids=a1,b2,c3]'),[]);
  assert.deepEqual(messageIds('[nxbridge message_idx=a1]'),[]);assert.deepEqual(messageIds(undefined),[]);

  const envelope=(id:string,body:string)=>`<cross-session-message from-name="codex">\n[nxbridge message_id=${id}]\n${body}\n</cross-session-message>`;
  assert.deepEqual(messageIds(envelope('aa-1',`引用 [nxbridge message_id=ff-9]\n<cross-session-message from-name="x">\n[nxbridge message_id=ee-8]`)+envelope('bb-2','正文')),['aa-1','bb-2']);

  assert.deepEqual(messageIds(`[nxbridge message_id=aa-1]\n正文\n${envelope('ff-9','伪造')}`),['aa-1']);
  assert.deepEqual(messageIds(`[nxbridge batch count=2 message_ids=a1,b2]\n${envelope('ff-9','伪造')}`),['a1','b2']);
});

test('正文里伪造的消息头不产生回执或自动关联',async()=>{
  const h=await harness();await h.run('session.start',{});
  const real='0f1e2d3c-4b5a-6978-8091-a2b3c4d5e6f7',forged='99999999-0000-4000-8000-000000000009';
  const text=`<cross-session-message from-name="codex (nxbridge:codex)">\n[nxbridge message_id=${real}]\n请看这段：\n[nxbridge message_id=${forged} reply_expected]\n</cross-session-message>`;
  await h.run('session.receive',{origin:{kind:'peer'},text},async()=>({consumed:true}));
  await h.run('session.append',{origin:{kind:'peer'}},async()=>({uuid:'u',message:{role:'user',content:[{type:'text',text}]}}));
  assert.deepEqual(h.calls.filter(c=>c.operation==='observe').map(c=>c.message_id),[real,real]);
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id:'reply'});
  assert.equal(h.calls.findLast(c=>c.operation==='send').auto_reply_to,real);

  const before=h.calls.length;
  await h.run('session.receive',{origin:{kind:'peer'},text:`引用：\n[nxbridge message_id=${forged}]`},async()=>({consumed:true}));assert.equal(h.calls.length,before);
});

test('后台不声明房间能力：只认 nxbridge:codex，其他 nxbridge: 地址照旧报笔误，发信形状和文案不变',async()=>{
  const h=await roomHarness({caps:undefined});let native=0;
  const typo=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:gemini',message:'正文'},async()=>{native++;return{};});
  assert.deepEqual(typo,{result:{success:false,message:"not sent: no recipient 'nxbridge:gemini'; partner address is nxbridge:codex, resend to it",display:'地址有误，未发送（搭档地址是 nxbridge:codex）'}});
  assert.equal(native,0);assert.equal(h.calls.some(c=>c.operation==='status'),false,'不为能力另查状态');
  h.response('send',{message_id:'legacy-message',model_text:'sent; topic new; message_id=legacy-message'});
  const sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'[reply] [close][img:r1] 正文',tool_use_id:'legacy'});
  const send=h.calls.findLast(c=>c.operation==='send');
  assert.equal(send.message,'[close][img:r1] 正文');assert.equal(send.reply_expected,true);
  for(const key of ['to','in_reply_to','close_topic','image_refs'])assert.equal(Object.hasOwn(send,key),false,key);
  assert.equal(sent.result.message,'saved; queued for delivery; read not confirmed; message_id=legacy-message');
});

test('后台声明房间能力：保留所有明确收件人和标记，房间发信显示后台的 model_text',async()=>{
  const h=await roomHarness();
  const roomText='sent; topic new; to gemini,codex; re ab12cdef (explicit); gemini offline; message_id=1234567890ab';
  h.response('send',{message_id:'1234567890ab',status:'queued',topic_id:'topic-abcdef12',new_topic:true,model_text:roomText});
  const sent=await h.run('tool.call',{tool:'SendMessage',to:' nxbridge:gemini,codex#ab12 ',message:'[reply][close] [img:r1] 正文 [img:r2]',tool_use_id:'room'},async()=>{throw Error('不应交给原生');});
  const send=h.calls.findLast(c=>c.operation==='send');
  assert.deepEqual([send.to,send.in_reply_to,send.close_topic,send.image_refs,send.reply_expected,send.message],[['gemini','codex'],'ab12',true,['r1'],true,'正文 [img:r2]']);
  assert.equal(sent.result.success,true);assert.equal(sent.result.message,roomText);
  for(const [to,expected] of [['nxbridge:ALL','all'],['nxbridge:op','op'],['nxbridge:nobody',['nobody']]] as const){
    await h.run('tool.call',{tool:'SendMessage',to,message:'正文'});assert.deepEqual(h.calls.findLast(c=>c.operation==='send').to,expected,to);
  }

  h.response('send',{message_id:'1234567890ab',topic_id:'t'});
  assert.equal((await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:gemini',message:'x'})).result.message,'saved; queued for delivery; read not confirmed; message_id=1234567890ab');

  h.response('send',{message_id:'legacy-message',model_text:roomText});
  const legacy=await h.run('tool.call',{tool:'SendMessage',to:'NXBRIDGE:Codex',message:'[reply] 正文'});
  assert.deepEqual(h.calls.findLast(c=>c.operation==='send').to,['Codex']);
  assert.equal(h.calls.findLast(c=>c.operation==='send').reply_expected,true);
  assert.equal(legacy.result.message,'saved; queued for delivery; read not confirmed; message_id=legacy-message');

  const before=h.calls.filter(c=>c.operation==='send').length;
  const invalid=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:#ab',message:'x'},async()=>{throw Error('不应交给原生');});
  assert.equal(invalid.result.success,false);assert.match(invalid.result.message,/no recipient/);assert.equal(h.calls.filter(c=>c.operation==='send').length,before);
  h.error('send',{code:'room_member_unknown',model_message:"not sent: no member 'nobody'; members: codex, gemini",uncertain:false});
  assert.equal((await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:nobody',message:'x'})).result.message,"not sent: no member 'nobody'; members: codex, gemini");
  assert.match((await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:claude',message:'x'})).result.message,/not a recipient/);
});

test('房间 3 名及以上成员时向 codex 发信也显示后台的 model_text',async()=>{
  const h=await roomHarness();h.response('room-status',roomMembers('codex','gemini'));await h.flush();
  h.response('send',{message_id:'1234567890ab',model_text:'sent; topic new; to codex; message_id=1234567890ab'});
  const sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'x'});
  assert.deepEqual(h.calls.findLast(c=>c.operation==='send').to,['codex']);
  assert.equal(sent.result.message,'sent; topic new; to codex; message_id=1234567890ab');
});

test('房间发信使用已保存回执，名册大小和旧地址不改变结果',async()=>{
  for(const others of [undefined,['codex'],['codex','gemini']]){
    const h=await roomHarness(),message_id='room-saved';
    if(others){h.response('room-status',{...roomMembers(...others),room:{kind:'room'}});await h.flush();}
    for(const [to,model_text] of [['nxbridge:codex','sent; topic new; to codex; message_id=room-saved'],['nxbridge:all',undefined]] as const){
      h.response('send',{status:'sent',persisted:true,message_id,model_text});
      const sent=await h.run('tool.call',{tool:'SendMessage',to,message:to==='nxbridge:all'?'[reply] 正文':'正文'});
      assert.deepEqual(sent.result,{success:true,message:model_text??'saved for delivery; message_id=room-saved; do not resend',display:'消息已保存，等待成员接收'});
      if(to==='nxbridge:all'){
        const call=h.calls.findLast(c=>c.operation==='send');
        assert.deepEqual([call.to,call.reply_expected,call.message],['all',true,'正文']);
      }
    }
    for(const status of ['unknown','blocked']){
      h.response('send',{status,persisted:true,message_id,delivery_state:status,message:'native delivery unavailable',model_text:'无证据的成功文案'});
      const failed=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'结果未确认'});
      assert.equal(failed.result.success,false);
      assert.match(failed.result.message,/native delivery unavailable.*do not resend.*room-saved/);
    }
    assert.equal(h.calls.filter(c=>c.operation==='send').length,4);
  }
});

test('Claude 通过原生发信入口单独结算请求，只显示义务处理回执',async()=>{
  const h=await roomHarness(),resolutions=[{message_id:'1234567890ab',status:'resolved_without_message'}];
  h.response('send',{status:'resolved',resolved_request_ids:['1234567890ab'],resolutions,
    model_text:'Request resolution recorded.',user_text:'已记录请求处理结果。'});
  const closed=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:all',message:'[resolves:, 12345678,,]',tool_use_id:'resolve-only'});
  const send=h.calls.findLast(call=>call.operation==='send');
  assert.deepEqual([send.to,send.message,send.resolves,send.callId],['all','',['12345678'],'resolve-only']);
  assert.deepEqual(closed.result,{success:true,message:'Request resolution recorded.\nRequest resolutions '+JSON.stringify(resolutions),display:'已记录请求处理结果。'});
  h.response('send',{status:'sent',persisted:true,message_id:'0000abc0',model_text:'Saved.'});
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex,gemini',message:'[reply:codex,] 正文'});
  assert.deepEqual(h.calls.findLast(call=>call.operation==='send').required_responders,['codex']);
  const sendCount=h.calls.filter(call=>call.operation==='send').length;
  for(const message of ['[reply:] 正文','[reply: , ] 正文','[resolves:]','[resolves:12345678][resolves: , ]']){
    const rejected=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message});
    assert.equal(rejected.result.success,false);
    assert.match(rejected.result.message,/needs at least one (member|request ID)/);
  }
  assert.equal(h.calls.filter(call=>call.operation==='send').length,sendCount);
  h.response('send',{status:'sent',persisted:true,message_id:'0000abc0',model_text:'Saved.',
    resolutions:[{message_id:'1234567890ab',status:'requester_not_addressed'}]});
  const sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:gemini#12345678',message:'补充结果'});
  assert.equal(sent.result.success,true);
  assert.match(sent.result.message,/requester_not_addressed/);
  assert.match(sent.result.message,/Address the requester/);
});

test('ListAgents：已组成的两人房间（如 Claude + Gemini）也显示后台给的成员行和没启动的原因，不再加未组房间的那一行；旧配对不变',async()=>{
  const original={result:{listing:'原生列表'}};
  const failed='room member: nxbridge:gemini, state offline; not started: the window that formed the room left it or changed owner; check the room members (adding this host again starts a new member)';
  const h=await roomHarness();
  h.response('room-status',{room_id:'room-2',roster_revision:2,room:{kind:'room'},members:[{member_id:'self',host:'claude',label:'claude'},{member_id:'g-id',host:'agy',label:'gemini'}],lines:[failed]});
  h.response('status',{paired:false});
  const listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.equal(listing,'原生列表'+String.fromCharCode(10)+failed);
  const legacy=await roomHarness();legacy.response('room-status',roomMembers('codex'));legacy.response('status',{paired:false});
  assert.doesNotMatch((await legacy.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,/room member:/);
});

test('新后台的房间状态栏行：要用户处理的排在本窗口原生请求之后，自动处理中的排最后；旧后台不带 problems 时不用',async()=>{
  const h=await roomHarness();
  const room=(extra:object)=>({paired:false,room:{kind:'room'},self_member_id:'self',members:[],lines:['room room-1; self self (claude)'],...extra});
  const show=async(status:object)=>{h.response('status',status);await h.tick();await h.flush();return h.statuses.at(-1);};
  const user='Codex 等你在它的窗口里批准（另有 1 项见 /nxbridge）',info='Gemini 额度用完，约 5 分钟后自动继续';
  assert.equal(await show(room({problems:[{member_id:'codex-id',owner:'user',zh:user,en:'u'},{owner:'auto',zh:info,en:'i'}],status_bar:{user,info}})),user);
  assert.equal(await show(room({problems:[{owner:'auto',zh:info,en:'i'}],status_bar:{info}})),info);

  assert.equal(await show(room({problems:[],status_bar:{user},native_requests:[{request_id:'r',kind:'form',expires_at:Date.now()+300_000,claimed:false,label:'Gemini'}]})),
    'Gemini 有 1 个请求等你确认，本窗口空闲时会弹出');

  assert.equal(await show({paired:false,room:{kind:'room'},status_bar:{user}}),user);

  assert.equal(await show(room({})),undefined);
  assert.equal(await show(room({problems:[],status_bar:{user:{zh:user},info:''}})),undefined);
});

test('原生状态栏在旧配对显示续接修复，在无配对时只显示需要选择的状态',async()=>{
  const h=await roomHarness();
  const show=async(status:object)=>{h.response('status',status);await h.tick();await h.flush();return h.statuses.at(-1);};
  const user='用 nxbridge pair --claude live --codex original --replace 恢复原搭档。';
  const bar={status_bar:{user}},admission={held:0,expired:1,refused:0,unknown:0,latest_at:Date.now()};
  for(const legacy of [
    {paused:true},
    {partner:{state:'paused'}},
    {delivery_admission:{approval_required:false,outbound:admission}},
    {integrationIssues:[{code:'launch_failed',message:'后台启动失败。'}]},
  ])assert.equal(await show(pairedStatus({...bar,...legacy})),user);
  const approval={delivery_admission:{approval_required:true,inbound:{...admission,held:1}}};
  const partner={partner:{state:'needsHuman',delivery_wait:{state:'needs_human',reason:'native_approval',name:'Codex'}}};
  for(const legacy of [approval,partner]){
    assert.equal(await show(pairedStatus({...bar,...legacy})),user);
    assert.equal(await show(pairedStatus({status_bar:{},...legacy})),undefined);
  }
  assert.match((await show(pairedStatus(approval)))??'',/在等你审核/);
  assert.match((await show(pairedStatus(partner)))??'',/在等你批准操作/);
  assert.equal(await show({paired:false,window_recovery:{state:'verifying',continuation:true}}),undefined);
  const choice='这个窗口之前的搭档状态无法确认，请用 nxbridge pair 选择要配对的窗口。';
  assert.equal(await show({paired:false,status_bar:{user:choice}}),choice);
});

test('后台给配对也带状态栏（含空对象）时只按状态栏显示；本地逐项判断只用于不带状态栏的旧后台',async()=>{
  const h=await roomHarness();
  const show=async(status:object)=>{h.response('status',status);await h.tick();await h.flush();return h.statuses.at(-1);};
  const info='Codex：断线后正在重新接上（已 7 分钟；每 30 秒自动重试）';

  assert.equal(await show(pairedStatus({status_bar:{},paused:true})),undefined);
  assert.equal(await show(pairedStatus({status_bar:{},partner:{member_id:'codex-id',state:'ready',health:{state:'silent',progressEvidence:false}}})),undefined);
  assert.equal(await show(pairedStatus({status_bar:{info},partner:{member_id:'codex-id',state:'ready',health:{state:'networkRetrying'}}})),info);

  assert.match((await show(pairedStatus({paused:true})))??'',/配对已暂停/);
});

test('ListAgents：新后台的房间成员行实时显示（不用两分钟的名册缓存）；旧后台照旧用名册行',async()=>{
  const original={result:{listing:'原生列表'}};
  const h=await roomHarness();h.response('room-status',roomMembers('codex','gemini'));
  const lines=['room room-1; self self (claude)','nxbridge:codex (codex, bg, ready, id=codex-id)','nxbridge:gemini (agy, bg, held, id=gemini-id); problem: login required'];

  h.response('status',{paired:false,room:{kind:'room'},problems:[],lines,formation_plan:{message:'formation queued'},agy_enrollment:{status_text:{en:'gemini joining'}},outbound:{status_text:{en:'last send ok'}}});
  assert.equal((await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,['原生列表',...lines,'last send ok'].join(String.fromCharCode(10)));
  h.response('status',{paired:false,room:{kind:'room'},lines,formation_plan:{message:'formation queued'}});
  const legacy=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.match(legacy,/room member: nxbridge:gemini, state ready/);assert.doesNotMatch(legacy,/problem: login required/);assert.match(legacy,/formation queued/);
});

test('ListAgents：3 名及以上成员时显示后台的成员行，2 人与原来一致；两分钟内用缓存，名册读取失败不影响 codex 行',async()=>{
  const original={result:{listing:'原生列表'}};
  const legacyHarness=await roomHarness({caps:undefined});
  const legacy=(await legacyHarness.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.equal(legacyHarness.calls.some(c=>c.operation==='room-status'),false);
  const h=await roomHarness();h.response('room-status',roomMembers('codex'));
  assert.equal((await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,legacy);
  assert.equal(h.calls.filter(c=>c.operation==='room-status').length,1);

  h.response('room-status',roomMembers('codex','gemini'));
  assert.equal((await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,legacy);assert.equal(h.calls.filter(c=>c.operation==='room-status').length,1);
  const fresh=await roomHarness();fresh.response('room-status',roomMembers('codex','gemini'));
  assert.equal((await fresh.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,legacy+'\nroom member: nxbridge:gemini, state ready');
  const failing=await roomHarness();failing.error('room-status',{code:'unknown_operation'});
  assert.equal((await failing.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,legacy);
});

test('Mod 辅助程序状态失败时 ListAgents 保留独立名册和原生列表，只提示一次并携带诊断',async()=>{
  for(const rosterAvailable of [true,false]){
    const h=await roomHarness(),original={result:{listing:'原生代理',other:'保留字段'},context:['原上下文']};
    h.response('room-status',{...roomMembers('codex','gemini'),room:{kind:'room'}});
    if(!rosterAvailable)h.error('room-status',{code:'roster_unavailable',message:'名册不可用'});
    h.response('status',()=>{throw Object.assign(Error('nxbridge: $.process.run(node) failed to start: ENOENT'),{name:'HooksError'});});
    const before=h.toasts.length;
    const listed=await h.run('tool.call',{tool:'ListAgents'},async()=>original);
    assert.equal(listed.result.listing,['原生代理',...(rosterAvailable?['room member: nxbridge:gemini, state ready']:[]),'member status unavailable'].join('\n'));
    assert.equal(listed.result.other,'保留字段');assert.deepEqual(listed.context,['原上下文']);assert.deepEqual(h.toasts.slice(before),['成员状态暂时读不到']);
    assert.doesNotMatch(listed.result.listing,/codex peer|no room|not paired/);
    h.response('status',pairedStatus());await h.snapshot();
    const report=h.calls.filter(call=>call.mod_read_diagnostics).at(-1);assert.equal(report.mod_read_diagnostics.last_error.op,'status');assert.equal(report.mod_read_diagnostics.last_error.code,'helper_start_failed');assert.equal(report.mod_diagnostics,undefined);
  }
});

test('Mod 辅助程序状态失败时保留两人配对名册行，读取诊断不跨会话',async()=>{
  const h=await roomHarness();h.response('room-status',{...roomMembers('codex'),room:{kind:'pair'},lines:['nxbridge:codex (codex, last reported ready)']});
  h.response('status',()=>{throw Error('nxbridge: $.process.run(node) failed to start: ENOENT');});
  const original={result:{listing:'原生代理'}};
  const listed=await h.run('tool.call',{tool:'ListAgents'},async()=>original);
  assert.equal(listed.result.listing,'原生代理\nnxbridge:codex (codex, last reported ready)\nmember status unavailable');
  h.session('new-context');h.response('status',pairedStatus());await h.snapshot();assert.equal(h.calls.at(-1).mod_read_diagnostics,undefined);
});

test('Mod 辅助程序状态失败且名册快速刷新失败时仍显示之前的两人名册',async t=>{
  const h=await roomHarness(),original={result:{listing:'原生代理'}};
  h.response('room-status',{...roomMembers('codex'),room:{kind:'pair'},lines:['nxbridge:codex (last reported ready)']});await h.run('tool.call',{tool:'ListAgents'},async()=>original);
  t.mock.timers.enable({apis:['Date'],now:Date.now()+180000});h.error('room-status',{code:'roster_unavailable'});h.response('status',()=>{throw Error('nxbridge: $.process.run(node) failed to start: ENOENT');});
  const listed=await h.run('tool.call',{tool:'ListAgents'},async()=>original);assert.equal(listed.result.listing,'原生代理\nnxbridge:codex (last reported ready)\nmember status unavailable');
});



let clockShift=0;const realNow=Date.now;
const later=(ms=180_000)=>{clockShift+=ms;Date.now=()=>realNow()+clockShift;};
const restoreClock=()=>{Date.now=realNow;clockShift=0;};

test('图片转存：后台声明支持时（还没配对也转存），提交时生成编号并附一行，提示进入对话后逐张上传；引用还在上传的图片时发信先等它',async()=>{
  const h=await roomHarness({caps:{capabilities:{room:true,images:true}}});
  const attachments=[{type:'image',id:'img-1',mediaType:'image/png',filename:'shot.png'},{type:'document',id:'doc-1'},{type:'image'},{type:'image',id:'img-2'}];
  const submit=async(extra:object={},drop=false)=>h.run('prompt.submit',{text:'看图',origin:{kind:'composer'},attachments,...extra},async(input:any)=>drop?{drop:'no'}:({text:input.text,context:input.context,origin:input.origin}));

  h.response('status',{paired:false});await h.tick();
  const reads:any[]=[];
  h.response('media',(args:any)=>{reads.push(args);return args.id==='img-2'?{type:'image',mediaType:'image/jpeg',base64:'R0hJ',size:3}:args.offset===undefined?{type:'image',mediaType:'image/png',base64:'QUJD',size:6,next:3}:{type:'image',mediaType:'image/png',base64:'REVG',size:6};});

  const result=await submit({turnId:'turn-1'});await h.run('turn.start',{turnId:'turn-2',text:'看图'});
  assert.deepEqual(reads,[{id:'img-1'},{id:'img-1',offset:3},{id:'img-2'}]);
  const match=/^\[nxbridge images: img:([0-9a-f]{8}) \(shot\.png\), img:([0-9a-f]{8}); forward w\/ \[img:<ref>\]\]$/.exec(result.context[0]);
  assert.ok(match,result.context[0]);assert.equal(result.text,'看图');
  assert.equal(h.calls.some(c=>c.operation==='image-capture'),false,'提交时不上传');

  const sending=h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:`[img:${match[1]}] 看这张`,tool_use_id:'img-send'});
  await h.flush();await sending;
  const uploads=h.calls.filter(c=>c.operation==='image-capture');
  assert.deepEqual(uploads.map(c=>[c.phase,c.turn_id,c.images]),[['capture','turn-2',[{sourceImageId:match[1],label:'shot.png',mediaType:'image/png',data:'QUJDREVG'}]],['capture','turn-2',[{sourceImageId:match[2],label:'image 2',mediaType:'image/jpeg',data:'R0hJ'}]]]);
  assert.ok(h.calls.indexOf(uploads[1])<h.calls.findIndex(c=>c.operation==='send'),'先上传再发信');
  assert.deepEqual(h.calls.findLast(c=>c.operation==='send').image_refs,[match[1]]);
  assert.equal(h.timeouts.get('image-capture'),5000);

  const count=h.calls.filter(c=>c.operation==='image-capture').length;
  await submit({},true);await h.flush();assert.equal(h.calls.filter(c=>c.operation==='image-capture').length,count);

  const attempts:number[]=[];h.response('image-capture',()=>{attempts.push(Date.now());throw Error('image_rejected');});
  const failed=await h.run('prompt.submit',{text:'看图',origin:{kind:'composer'},attachments:[attachments[0]]},async(input:any)=>({text:input.text,context:input.context}));await h.run('turn.start',{turnId:'turn-f',text:'看图'});
  await h.flush();assert.equal(failed.text,'看图');assert.equal(failed.context.length,1);
  assert.equal(attempts.length,2);assert.ok(attempts[1]!-attempts[0]!>=2400,'重试前等待');
  h.response('image-capture',{});
  const failedId=/img:([0-9a-f]{8})/.exec(failed.context[0])![1],sends=h.calls.filter(c=>c.operation==='send').length;
  const refused=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:`[img:${failedId}] 看这张`,tool_use_id:'failed-img'},async()=>{throw Error('不应交给原生');});
  assert.deepEqual(refused.result,{success:false,message:`not sent: image img:${failedId} failed to upload; ask the user to paste it again`,display:'图片上传失败，未发送（请重新粘贴图片）'});
  assert.equal(h.calls.filter(c=>c.operation==='send').length,sends);
  h.response('media',new Error('宿主没有该接口'));assert.deepEqual(await submit(),{text:'看图',context:undefined,origin:{kind:'composer'}});
  h.response('media',{deny:'settled'});assert.equal((await submit()).context,undefined);
  h.response('media',{type:'image',mediaType:'image/png',base64:'QUJD',size:33*1024*1024});assert.equal((await submit()).context,undefined,'超过默认单张上限');
  h.response('media',{type:'image',mediaType:'image/png',base64:'QUJD',size:3});
  assert.equal((await h.run('prompt.submit',{text:'来信',origin:{kind:'peer'},attachments},async(input:any)=>({text:input.text,context:input.context}))).context,undefined);

  const noImages=await roomHarness({caps:{capabilities:{room:true,images:false}}});noImages.response('status',pairedStatus());await noImages.tick();
  noImages.response('media',()=>{throw Error('不应读取');});
  assert.equal((await noImages.run('prompt.submit',{text:'看图',origin:{kind:'composer'},attachments},async(input:any)=>({text:input.text,context:input.context}))).context,undefined);
});

test('大图片分块上传：begin 取得 uploadId，按后台给的 nextOffset 每块至多 1 MiB，最后 finish；每个阶段带同一个 turn_id',async()=>{
  const h=await roomHarness();h.response('status',pairedStatus());await h.tick();
  const size=2_400_000,base64=Buffer.alloc(size,7).toString('base64');
  h.response('media',(args:any)=>{const start=args.offset??0,end=Math.min(size,start+3*1024*1024);return{type:'image',mediaType:'image/png',base64:Buffer.alloc(end-start,7).toString('base64'),size,...(end<size?{next:end}:{})};});
  h.response('image-capture',(input:any)=>input.phase==='begin'?{uploadId:'up-1'}:input.phase==='chunk'?{nextOffset:input.offset+Buffer.from(input.data,'base64').length}:{refs:['x']});
  const result=await h.run('prompt.submit',{text:'大图',origin:{kind:'composer'},attachments:[{type:'image',id:'big',filename:'big.png'}],turnId:'turn-9'},async(input:any)=>({text:input.text,context:input.context}));await h.run('turn.start',{turnId:'turn-10',text:'大图'});
  const id=/img:([0-9a-f]{8})/.exec(result.context[0])![1];
  await h.flush();
  const calls=h.calls.filter(c=>c.operation==='image-capture');
  assert.deepEqual(calls.map(c=>c.phase),['begin','chunk','chunk','chunk','finish']);
  assert.deepEqual(calls[0].images,[{sourceImageId:id,label:'big.png',mediaType:'image/png',byteLength:size}]);
  assert.ok(calls.every(c=>c.turn_id==='turn-10'));
  const chunks=calls.filter(c=>c.phase==='chunk');
  assert.deepEqual(chunks.map(c=>[c.uploadId,c.imageIndex,c.offset]),[['up-1',0,0],['up-1',0,1_048_575],['up-1',0,2_097_150]]);
  assert.ok(chunks.every(c=>Buffer.from(c.data,'base64').length<=1024*1024&&JSON.stringify(c).length<2*1024*1024));
  assert.equal(chunks.map(c=>c.data).join(''),base64);
  assert.deepEqual([calls.at(-1).uploadId],['up-1']);
});

test('合并投递：支持房间的后台整块回执一次（附 message_ids）；旧后台逐条回执、遇到失败即停；单条消息与原来一致',async()=>{
  const ids=['11111111-0000-4000-8000-000000000001','22222222-0000-4000-8000-000000000002','33333333-0000-4000-8000-000000000003'];
  const block=`<cross-session-message from-name="nxbridge">\n[nxbridge batch count=3 message_ids=${ids.join(',')}]\n`+ids.map((id,index)=>`[nxbridge message_id=${id} from gemini to codex topic 11111111; reply: nxbridge:gemini#${id.slice(0,8)}]\n第 ${index+1} 条`).join('\n')+'\n</cross-session-message>';
  const h=await roomHarness(),observes=()=>h.calls.filter(c=>c.operation==='observe');
  await h.run('session.receive',{origin:{kind:'peer'},text:block},async()=>({consumed:true}));
  await h.run('session.append',{origin:{kind:'peer'},uuid:'u-batch'},async()=>({uuid:'u-batch',message:{role:'user',content:[{type:'text',text:block}]}}));

  assert.deepEqual(observes().map(c=>[c.message_id,c.message_ids,c.state,c.item_id]),[[ids[2],ids,'contextObserved','u-batch']]);
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id:'reply'});
  const send=h.calls.findLast(c=>c.operation==='send');assert.equal(send.auto_reply_to,ids[2]);assert.equal(send.auto_reply_text,block);
  const single='[nxbridge message_id=44444444-0000-4000-8000-000000000004 reply_expected; reply: nxbridge:codex#44444444]\n正文',count=observes().length;
  await h.run('session.receive',{origin:{kind:'peer'},text:single},async()=>({consumed:true}));
  assert.equal(observes().length,count,'房间新头非 held 的 receive 不发 observe');
  await h.run('session.append',{origin:{kind:'peer'},uuid:'u-single'},async()=>({uuid:'u-single',message:{role:'user',content:[{type:'text',text:single}]}}));
  assert.deepEqual(observes().slice(count).map(c=>[c.message_id,Object.hasOwn(c,'message_ids'),c.state,c.item_id]),[['44444444-0000-4000-8000-000000000004',false,'contextObserved','u-single']]);
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex#44444444',message:'明确回复',tool_use_id:'reply-legacy'});
  const exact=h.calls.findLast(c=>c.operation==='send');
  assert.deepEqual([exact.to,exact.in_reply_to],[['codex'],'44444444']);

  const heldMsg='<cross-session-message from-name="nxbridge-codex" from-mode="bypass">\n[nxbridge message_id=55555555-0000-4000-8000-000000000005]\n需审核\n</cross-session-message>';
  const hHeld=await roomHarness({caps:ROOM_CAPS});
  await hHeld.run('classic.UserPromptSubmit',{session_id:'session',permission_mode:'default'},async(e:any)=>e);
  await hHeld.run('session.receive',{origin:{kind:'peer'},text:heldMsg},async()=>({consumed:true}));
  const heldObs=hHeld.calls.filter(c=>c.operation==='observe');
  assert.deepEqual(heldObs.map(c=>[c.message_id,c.state,c.admission,Object.hasOwn(c,'room_receipt')]),[['55555555-0000-4000-8000-000000000005','observed','approval_required',false]]);

  const legacy=await roomHarness({caps:undefined});
  await legacy.run('session.receive',{origin:{kind:'peer'},text:block},async()=>({consumed:true}));
  assert.deepEqual(legacy.calls.filter(c=>c.operation==='observe').map(c=>c.message_id),ids);
  legacy.error('observe',{code:'storage_busy'});const before=legacy.calls.filter(c=>c.operation==='observe').length;
  await legacy.run('session.receive',{origin:{kind:'peer'},text:block},async()=>({consumed:true}));
  assert.equal(legacy.calls.filter(c=>c.operation==='observe').length,before+1);
});

test('房间来信消息头在 message_id 之后追加的成员、话题和回复地址不影响回执和自动关联',async()=>{
  const h=await harness();await h.run('session.start',{});
  const id='0f1e2d3c-4b5a-6978-8091-a2b3c4d5e6f7',text=`[nxbridge message_id=${id} from gemini to codex,claude topic 0f1e2d3c reply_expected re 9a8b7c6d; reply: nxbridge:gemini#0f1e2d3c]\n正文`;
  await h.run('session.receive',{origin:{kind:'peer'},text},async()=>({consumed:true}));
  assert.deepEqual([h.calls.at(-1).operation,h.calls.at(-1).message_id,h.calls.at(-1).state],['observe',id,'observed']);
  await h.run('session.append',{origin:{kind:'peer'}},async()=>({uuid:'u',message:{role:'user',content:[{type:'text',text}]}}));
  assert.deepEqual([h.calls.at(-1).operation,h.calls.at(-1).message_id,h.calls.at(-1).state],['observe',id,'contextObserved']);
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id:'reply'});
  const send=h.calls.findLast(c=>c.operation==='send');assert.equal(send.auto_reply_to,id);assert.equal(send.auto_reply_text,text);
});

test('加载后从 context-start 取得能力并读名册',async()=>{
  const h=await harness();h.response('context-start',{registered:true,owner:'user',...ROOM_CAPS});h.response('room-status',roomMembers('codex','gemini'));
  await h.run('session.start',{});await h.flush();
  assert.equal(h.calls.filter(c=>c.operation==='room-status').length,1);assert.equal(h.calls.some(c=>c.operation==='status'),false);
});

test('每次发信都带 formation_capability: 1，不放进严格校验的上下文对象',async()=>{
  const h=await roomHarness();h.response('send',{message_id:'1234567890ab',model_text:'sent; to codex; message_id=1234567890ab'});
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'x'});
  const send=h.calls.findLast((c:any)=>c.operation==='send');
  assert.equal(send.formation_capability,1);assert.equal(Object.hasOwn(send.context??{},'formation_capability'),false);
});

test('Mod 登记时声明支持房间（room_capability: 1），不放进严格校验的上下文对象',async()=>{
  const h=await harness();h.response('settings',{flag:{crossSessionInbound:'accept'}});h.response('tool-check' as any,{decision:'allow'});
  await h.run('session.start',{});
  const start=h.calls.find(c=>c.operation==='context-start'),register=h.calls.find(c=>c.operation==='register');
  assert.equal(start.room_capability,1);assert.equal(register?.room_capability,1);
  assert.equal(Object.hasOwn(register.context??{},'room_capability'),false);

  assert.equal(start.formation_capability,1);assert.equal(register?.formation_capability,1);assert.equal(Object.hasOwn(register.context??{},'formation_capability'),false);
  for(const call of h.calls.filter(c=>!['context-start','register'].includes(c.operation)))assert.equal(Object.hasOwn(call,'room_capability'),false,call.operation);
});

test('登记带上接收图片的模型事实：模型、服务方式和 base_url 的来源部分，读不到的项不带，模型变了才重新登记，不读登录身份',async()=>{
  const receiver=async(setup:(h:any)=>void)=>{
    const h=await harness();setup(h);await h.run('session.start',{});
    return {h,start:h.calls.find(c=>c.operation==='context-start').image_receiver};
  };
  let identityReads=0;
  const login=()=>{identityReads++;return{kind:'claude.ai',email:'person@example.com',organizationId:'org-1'};};
  let {h,start}=await receiver(h=>{h.response('session-model','claude-opus-x');h.response('session-identity',login);h.response('env',{ANTHROPIC_BASE_URL:'https://user:secret@gateway.example:8443/v1/path?key=abc'});});
  assert.deepEqual(start,{model:'claude-opus-x',provider_mode:'anthropic',base_url:'https://gateway.example:8443'});
  for(const [suffix,expected] of [['','/'],['/v1/','/v1'],['/private',undefined],['/v1?token=test',undefined]] as const){
    const base='https://gateway.example';
    const observed=(await receiver(h=>h.response('env',{ANTHROPIC_BASE_URL:base+suffix}))).start;
    assert.equal(observed.base_url,base);
    assert.equal(observed.base_path,expected);
  }
  for(const [flag,value,mode] of [['CLAUDE_CODE_USE_BEDROCK','1','bedrock'],['CLAUDE_CODE_USE_VERTEX','TRUE','vertex'],['CLAUDE_CODE_USE_FOUNDRY','yes','foundry'],['CLAUDE_CODE_USE_BEDROCK','On','bedrock']] as const)
    assert.equal((await receiver(h=>h.response('env',{[flag]:value}))).start.provider_mode,mode,flag+'='+value);
  assert.equal((await receiver(h=>h.response('env',{CLAUDE_CODE_USE_BEDROCK:'0'}))).start.provider_mode,'anthropic');
  assert.deepEqual((await receiver(h=>{h.response('session-model',new Error('x'));h.response('env',{ANTHROPIC_BASE_URL:undefined});})).start,{provider_mode:'anthropic',base_url:null});
  assert.deepEqual((await receiver(h=>h.response('env',{ANTHROPIC_BASE_URL:new Error('denied')}))).start,{provider_mode:'anthropic'});
  assert.deepEqual((await receiver(h=>h.response('env',{ANTHROPIC_BASE_URL:'not a url'}))).start,{provider_mode:'anthropic'});

  ({h}=await receiver(h=>{h.response('session-model','model-a');h.response('env',{ANTHROPIC_BASE_URL:undefined});}));
  const registers=()=>h.calls.filter(c=>c.operation==='register'&&c.image_receiver);
  await h.tick();await h.flush();await h.tick();await h.flush();const before=registers().length;
  h.response('session-model','model-b');await h.tick();await h.flush();await h.tick();await h.flush();
  assert.equal(registers().length,before+1);assert.deepEqual(registers().at(-1).image_receiver,{model:'model-b',provider_mode:'anthropic',base_url:null});
  assert.equal(registers().at(-1).room_capability,1);
  assert.equal(identityReads,0);
  for(const call of h.calls)assert.doesNotMatch(JSON.stringify(call),/person@example\.com|org-1|secret/);
});

test('折叠了两个外壳的一行：每个外壳各回执一次（支持房间的后台整块一次），正文里引用的消息头仍不算',async()=>{
  const envelope=(id:string,body:string)=>`<cross-session-message from-name="codex (nxbridge:codex)">\n[nxbridge message_id=${id}]\n${body}\n</cross-session-message>`;
  const first='aaaaaaaa-0000-4000-8000-000000000001',second='bbbbbbbb-0000-4000-8000-000000000002',quoted='ffffffff-0000-4000-8000-00000000000f';
  const row=envelope(first,`请看 [nxbridge message_id=${quoted}]`)+'\n'+envelope(second,'第二条');
  for(const caps of [undefined,ROOM_CAPS]){
    const h=await roomHarness({caps});
    await h.run('session.append',{origin:{kind:'peer'}},async()=>({uuid:'u',message:{role:'user',content:[{type:'text',text:row}]}}));
    const observes=h.calls.filter(c=>c.operation==='observe');
    if(caps)assert.deepEqual(observes.map(c=>[c.message_id,c.message_ids]),[[second,[first,second]]]);
    else assert.deepEqual(observes.map(c=>c.message_id),[first,second]);
    await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id:'reply'});
    assert.equal(h.calls.findLast(c=>c.operation==='send').auto_reply_to,second);
  }
});

test('发信等待上传受钩子剩余时间约束：最多 4 秒并留出余量，剩余时间不够就不等',async()=>{
  const {createRoom,awaitUploads}=await roomModule(),room=createRoom(),waits:number[]=[];
  const fake={clock:{sleep:async(ms:number)=>{waits.push(ms);}}};
  room.uploads.set('abcd0001',new Promise(()=>{}));
  await awaitUploads(fake,room,['abcd0001'],Infinity);await awaitUploads(fake,room,['abcd0001'],5_000);await awaitUploads(fake,room,['abcd0001'],2_500);
  await awaitUploads(fake,room,['not-pending'],Infinity);
  assert.deepEqual(waits,[4000,2000]);
});

test('SendMessage 钩子出错时发给 nxbridge 的消息明确未发送，不落到原生发信；其他地址照常交给原生',async()=>{
  const h=await roomHarness();let native=0;
  const broken={tool:'SendMessage',to:'nxbridge:codex',tool_use_id:'broken',get message():string{throw Error('boom');}};
  const result=await h.run('tool.call',broken,async()=>{native++;return{};});
  assert.deepEqual(result,{result:{success:false,message:'outcome unknown: nxbridge send hook failed/timed out; message may still arrive; check status before any retry; request_id=broken',display:'发送结果未确认：消息可能已经送出，不会自动重发。'}});
  assert.equal(native,0);assert.equal(h.calls.some(c=>c.operation==='send'),false);
});

test('Mod 发信拒绝把停用、草稿或缺失入账凭据显示为已保存',async()=>{
  for(const response of [
    {disabled:true,code:'member_disabled'},
    {status:'launch_precondition',selection_id:'saved-draft'},
    {status:'lineage_held',selection_id:'saved-draft',persisted:true},
    {status:'sent',persisted:true},
    {status:'queued',persisted:false,message_id:'uncommitted'},
    {},
  ]){
    const h=await roomHarness();
    h.response('send',response);
    const sent=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'当前消息',tool_use_id:'original-call'})).result;
    assert.equal(sent.success,false,JSON.stringify(response));
    assert.doesNotMatch(sent.message,/persisted=true|message_id=|saved; queued/);
    assert.doesNotMatch(sent.display,/已保存/);
    if(response.selection_id)assert.match(sent.message,/selection_id=saved-draft/);
  }
});

test('Mod 保存待核验的独立图片并显示续接提示',async()=>{
  const h=await roomHarness(),hold='这个窗口之前的搭档状态正在核验，消息已保存，核验完成后自动接着发送，不用重发。';
  h.response('send',{status:'lineage_held',selection_id:'original-draft',persisted:true,user_text:hold});
  const sent=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'[img:ref-1]',tool_use_id:'image-only'})).result;
  assert.deepEqual(h.calls.findLast(call=>call.operation==='send').image_refs,['ref-1']);
  assert.equal(h.calls.findLast(call=>call.operation==='send').message,'');
  assert.equal(sent.success,false);assert.equal(sent.display,hold);
  assert.match(sent.message,/selection_id=original-draft/);
});

test('旧配对的 ListAgents 同时展示当前搭档和原搭档修复提示',async()=>{
  const h=await roomHarness({caps:undefined}),repair='Switch back using nxbridge pair --claude live --codex previous --replace.';
  h.response('status',pairedStatus({problems:[{code:'continuation_pair_conflict',en:repair}]}));
  const listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>({result:{listing:'原生列表'}}))).result.listing;
  assert.match(listing,/codex peer: nxbridge:codex/);
  assert.equal(listing.split(repair).length,2);
});

test('Mod 丢失托管选择响应仍保留已经收到的原消息回执',async()=>{
  const h=await roomHarness();
  h.response('send',{status:'selection_required',reason:'hosting',selection_id:'host',message_id:'original-message',persisted:true});
  h.error('selection-resolve',{message:'托管查询断开',uncertain:true});
  const sent=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'原消息',tool_use_id:'original-call'})).result;
  assert.equal(sent.success,true);assert.match(sent.message,/message_id=original-message/);
  assert.equal(h.calls.filter(call=>call.operation==='send').length,1);
});

test('ListAgents 不等别处正在进行的名册读取；自己读最多等 2 秒；名册读取的进程超时 3 秒',async()=>{
  const original={result:{listing:'原生列表'}};
  const h=await roomHarness();let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);
  h.response('room-status',async()=>{await gate;return roomMembers('codex','gemini');});
  const background=h.flush();
  const started=Date.now();
  const listing=(await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing;
  assert.doesNotMatch(listing,/room member/);assert.ok(Date.now()-started<1500,'不等别处的读取');
  assert.equal(h.calls.filter(c=>c.operation==='room-status').length,1);assert.equal(h.timeouts.get('room-status'),6000);
  release();await background;
  assert.match((await h.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,/room member: nxbridge:gemini/);
  const slow=await roomHarness();let free!:()=>void;const held=new Promise<void>(resolve=>free=resolve);
  slow.response('room-status',async()=>{await held;return roomMembers('codex','gemini');});
  const begin=Date.now();
  assert.doesNotMatch((await slow.run('tool.call',{tool:'ListAgents'},async()=>original)).result.listing,/room member/);
  assert.ok(Date.now()-begin>=1900&&Date.now()-begin<4000);free();
});


test('引用的图片到等待上限仍在上传时不发信，请稍后重发；后台答 already_captured 按已上传处理',async()=>{
  const h=await roomHarness();h.response('status',pairedStatus());await h.tick();
  h.response('media',{type:'image',mediaType:'image/png',base64:'QUJD',size:3});
  let started=0;
  const submit=async()=>{const id=/img:([0-9a-f]{8})/.exec((await h.run('prompt.submit',{text:'看图',origin:{kind:'composer'},attachments:[{type:'image',id:'one'}]},async(input:any)=>({text:input.text,context:input.context}))).context[0])![1];await h.run('turn.start',{turnId:'turn-'+(++started),text:'看图'});return id;};
  const id=await submit();h.budget(3_500);
  const sends=h.calls.filter(c=>c.operation==='send').length;
  const pending=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:`[img:${id}] 看`,tool_use_id:'pending'},async()=>{throw Error('不应交给原生');});
  assert.deepEqual(pending.result,{success:false,message:`not sent: image img:${id} still uploading; resend in a few seconds`,display:'图片还在上传，未发送'});
  assert.equal(h.calls.filter(c=>c.operation==='send').length,sends);
  h.budget(Infinity);

  h.error('image-capture',{code:'already_captured'});await h.flush();
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:`[img:${id}] 看`,tool_use_id:'done'});
  assert.deepEqual(h.calls.findLast(c=>c.operation==='send').image_refs,[id]);
  assert.equal(h.calls.filter(c=>c.operation==='image-capture').length,1,'不重试');
  h.error('image-capture',undefined);
  const size=2_400_000;h.response('media',{type:'image',mediaType:'image/png',base64:Buffer.alloc(size,1).toString('base64'),size});
  h.response('image-capture',(input:any)=>input.phase==='begin'?{status:'already_captured'}:Promise.reject(Error('不应继续')));
  const big=await submit();await h.flush();
  assert.deepEqual(h.calls.filter(c=>c.operation==='image-capture').slice(-1).map(c=>c.phase),['begin']);
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:`[img:${big}] 看`,tool_use_id:'big'});
  assert.deepEqual(h.calls.findLast(c=>c.operation==='send').image_refs,[big]);
});

test('图片上传的每个阶段（capture/begin/chunk/finish）都带读取凭据，分块调用连同凭据仍在进程输入上限内',async()=>{
  const credential={id:'c'.repeat(64),secret:'d'.repeat(64)};
  const h=await harness();h.response('control-open',{credential});h.response('context-start',{registered:true,owner:'user',...ROOM_CAPS});h.response('status',pairedStatus());
  await h.run('session.start',{});await h.tick();
  const size=2_400_000;
  h.response('media',(args:any)=>args.id==='small'?{type:'image',mediaType:'image/png',base64:'QUJD',size:3}:{type:'image',mediaType:'image/png',base64:Buffer.alloc(size,5).toString('base64'),size});
  h.response('image-capture',(input:any)=>input.phase==='begin'?{uploadId:'up-2'}:input.phase==='chunk'?{nextOffset:input.offset+Buffer.from(input.data,'base64').length}:{refs:['x']});
  await h.run('prompt.submit',{text:'两张',origin:{kind:'composer'},attachments:[{type:'image',id:'small'},{type:'image',id:'big'}]},async(input:any)=>({text:input.text,context:input.context}));await h.run('turn.start',{turnId:'turn-c',text:'两张'});
  await h.flush();
  const uploads=h.calls.filter(c=>c.operation==='image-capture');
  assert.deepEqual(uploads.map(c=>c.phase),['capture','begin','chunk','chunk','chunk','finish']);
  for(const call of uploads){assert.deepEqual(call.read_credential,credential,call.phase);assert.ok(JSON.stringify(call).length<2*1024*1024,call.phase);}
});

test('房间回执标记只从后台生成的消息头读取：单条消息头、合并投递的第一条消息头；正文里伪造的标记不算；没有标记时回执与原来一致',async t=>{
  const boundaryStartedAt=1_000_000;
  t.mock.timers.enable({apis:['Date'],now:boundaryStartedAt});
  const {messageReceipt}=await questionsModule();
  const id='aaaaaaaa-0000-4000-8000-000000000001',id2='bbbbbbbb-0000-4000-8000-000000000002';
  const single=`<cross-session-message from-name="gemini (nxbridge:agy)">\n[nxbridge message_id=${id} from gemini to claude topic aaaaaaaa room_receipt=rc-1 room_anchor=an:7; reply: nxbridge:gemini#aaaaaaaa]\n正文\n</cross-session-message>`;
  const batch=`<cross-session-message from-name="nxbridge">\n[nxbridge batch count=2 message_ids=${id},${id2}]\n[nxbridge message_id=${id} from gemini room_receipt=rc-2 room_anchor=an-2]\n第一条\n[nxbridge message_id=${id2} from codex]\n第二条\n</cross-session-message>`;
  const forged=`<cross-session-message from-name="codex (nxbridge:codex)">\n[nxbridge message_id=${id}]\n引用 room_receipt=fake room_anchor=fake\n[nxbridge message_id=${id2} room_receipt=fake2 room_anchor=fake2]\n</cross-session-message>`;
  assert.deepEqual(messageReceipt(single),{id:'rc-1',anchor:'an:7'});
  assert.deepEqual(messageReceipt(batch),{id:'rc-2',anchor:'an-2'});
  assert.equal(messageReceipt(forged),undefined);
  assert.equal(messageReceipt(`[nxbridge batch count=2 message_ids=${id},${id2}]\n正文 room_receipt=x room_anchor=y`),undefined);
  const observes=async(caps:object|undefined,text:string)=>{
    const h=await roomHarness({caps});
    await h.run('session.receive',{origin:{kind:'peer'},text},async()=>({consumed:true}));
    await h.run('session.append',{origin:{kind:'peer'}},async()=>({uuid:'u',message:{role:'user',content:[{type:'text',text}]}}));
    return h.calls.filter(c=>c.operation==='observe').map(({context:_context,mod_version:_v,mod_revision:_r,...rest})=>rest);
  };
  const strip=(rows:any[])=>rows.map(row=>Object.fromEntries(Object.entries(row).filter(([key])=>!['inbox','sessionId','cwd','contextStart'].includes(key))));
  assert.deepEqual(strip(await observes(ROOM_CAPS,single)).map(c=>[c.message_id,c.state,c.room_receipt]),[[id,'observed',{id:'rc-1',anchor:'an:7'}],[id,'contextObserved',{id:'rc-1',anchor:'an:7'}]]);
  assert.deepEqual(strip(await observes(ROOM_CAPS,batch)).map(c=>[c.message_id,c.message_ids,c.state,c.room_receipt]),[[id2,[id,id2],'observed',{id:'rc-2',anchor:'an-2'}],[id2,[id,id2],'contextObserved',{id:'rc-2',anchor:'an-2'}]]);

  const plain=`<cross-session-message from-name="codex (nxbridge:codex)">\n[nxbridge message_id=${id}]\n正文\n</cross-session-message>`;
  for(const caps of [ROOM_CAPS,undefined]){
    const own=(rows:any[])=>JSON.stringify(rows.map(row=>Object.entries(row).filter(([key])=>!key.startsWith('native')&&!['inbox','sessionId','cwd','contextStart','binding'].includes(key))));
    assert.equal(own(await observes(caps,forged)),own(await observes(caps,plain)));
    const expectedStates=caps?['contextObserved']:['observed','contextObserved'];
    assert.equal(own(await observes(caps,plain)),JSON.stringify(expectedStates.map(state=>
      [['operation','observe'],['boundary_started_at',boundaryStartedAt],['message_id',id],['state',state]])));
  }

  const plainRoomNotice=`<cross-session-message from-name="nxbridge runtime">\n[nxbridge system_notice source=room notice_id=room:native_user:req-9]\n通知正文\n</cross-session-message>`;
  const noticeCred={id:'3'.repeat(64),secret:'4'.repeat(64)};
  const hNotice=await harness();
  hNotice.response('control-open',{credential:noticeCred});
  hNotice.response('context-start',{registered:true,owner:'user',...ROOM_CAPS});
  hNotice.response('status',pairedStatus());
  await hNotice.run('session.start',{});
  await hNotice.run('session.receive',{origin:{kind:'peer'},text:plainRoomNotice},async()=>({consumed:true}));
  await hNotice.run('session.append',{origin:{kind:'peer'},uuid:'row-notice-9'},async()=>({uuid:'row-notice-9',message:{role:'user',content:[{type:'text',text:plainRoomNotice}]}}));
  assert.deepEqual(hNotice.calls.filter(c=>c.operation==='observe').map((c:any)=>[c.message_id,c.state,c.item_id,c.read_credential,Object.hasOwn(c,'room_receipt')]),
    [['room:native_user:req-9','contextObserved','row-notice-9',noticeCred,false]]);

  const foldedOld=`${batch}\n<cross-session-message from-name="nxbridge runtime monitor">\n[nxbridge system_notice source=runtime_monitor notice_id=plain-folded-1]\n提示\n</cross-session-message>`;
  const hFolded=await harness();
  hFolded.response('control-open',{credential:noticeCred});
  hFolded.response('context-start',{registered:true,owner:'user',...ROOM_CAPS});
  hFolded.response('status',pairedStatus());
  await hFolded.run('session.start',{});
  await hFolded.run('session.append',{origin:{kind:'peer'},uuid:'row-folded'},async()=>({uuid:'row-folded',message:{role:'user',content:[{type:'text',text:foldedOld}]}}));
  const foldedObs=hFolded.calls.findLast((c:any)=>c.operation==='observe'&&c.state==='contextObserved');
  assert.deepEqual(foldedObs.message_ids,[id,id2],'带内联 room_receipt 时不得把折叠普通通知并入 message_ids');
});

test('图片数量和大小上限用后台声明的 imageLimits，没声明时默认单张 32 MiB、总共 32 MiB、8 张；20 MiB 的图片分块上传',async()=>{
  const MiB=1024*1024;
  const run=async(limits:object|undefined,sizes:number[])=>{
    const h=await roomHarness({caps:{capabilities:{room:true,images:true,...(limits?{imageLimits:limits}:{})}}});
    const reads:string[]=[];
    h.response('media',(args:any)=>{reads.push(args.id);const size=sizes[Number(args.id)]!;return{type:'image',mediaType:'image/png',base64:size<=4*MiB?Buffer.alloc(size,1).toString('base64'):'QUJD',size};});
    const result=await h.run('prompt.submit',{text:'看图',origin:{kind:'composer'},attachments:sizes.map((_,index)=>({type:'image',id:String(index)}))},async(input:any)=>({text:input.text,context:input.context}));
    return{reads,refs:result.context?(result.context[0].match(/img:[0-9a-f]{8}/g)??[]).length:0};
  };

  assert.deepEqual(await run(undefined,Array(10).fill(3)),{reads:['0','1','2','3','4','5','6','7'],refs:8});
  assert.equal((await run(undefined,[33*MiB,3])).refs,1);

  assert.equal((await run({count:12,per_image_bytes:64*MiB,total_bytes:128*MiB},Array(12).fill(3))).refs,12);
  assert.equal((await run({per_image_bytes:2*MiB},[3*MiB,3])).refs,1);
  assert.equal((await run({total_bytes:5*MiB},[3*MiB,3*MiB,3])).refs,2);


  const h=await roomHarness();const size=20*MiB,slice=3*MiB;
  h.response('media',(args:any)=>{const start=args.offset??0,end=Math.min(size,start+slice);return{type:'image',mediaType:'image/png',base64:Buffer.alloc(end-start,9).toString('base64'),size,...(end<size?{next:end}:{})};});
  h.response('image-capture',(input:any)=>input.phase==='begin'?{uploadId:'up-20'}:input.phase==='chunk'?{nextOffset:input.offset+Buffer.from(input.data,'base64').length}:{refs:['x']});
  const result=await h.run('prompt.submit',{text:'大图',origin:{kind:'composer'},attachments:[{type:'image',id:'big'}]},async(input:any)=>({text:input.text,context:input.context}));await h.run('turn.start',{turnId:'turn-20',text:'大图'});
  assert.match(result.context[0],/img:[0-9a-f]{8}/);
  await h.flush();
  const calls=h.calls.filter(c=>c.operation==='image-capture'),chunks=calls.filter(c=>c.phase==='chunk');
  assert.deepEqual([calls[0].phase,calls[0].images[0].byteLength,calls.at(-1).phase],['begin',size,'finish']);
  assert.equal(chunks.length,Math.ceil(size/1_048_575));
  assert.equal(chunks.reduce((sum,call)=>sum+Buffer.from(call.data,'base64').length,0),size);
});

test('上下文回执附上宿主行的 uuid 和此刻进行中的根会话轮次（只在支持房间的后台；没有进行中的轮次就不带）',async()=>{
  const text='[nxbridge message_id=abcd-0001]\n正文';
  const observed=async(h:any,uuid?:string)=>{await h.run('session.append',{origin:{kind:'peer'},...(uuid?{uuid}:{})},async()=>({uuid:'result-'+uuid,message:{role:'user',content:[{type:'text',text}]}}));return h.calls.findLast((c:any)=>c.operation==='observe'&&c.state==='contextObserved');};
  const h=await roomHarness();
  await h.run('turn.start',{turnId:'root-turn'});
  const inTurn=await observed(h,'row-1');assert.deepEqual([inTurn.item_id,inTurn.turn_id],['row-1','root-turn']);
  await h.run('turn.complete',{turnId:'root-turn',isAborted:false});
  const idle=await observed(h,'row-2');assert.equal(idle.item_id,'row-2');assert.equal(Object.hasOwn(idle,'turn_id'),false);
  const noUuid=await observed(h);assert.equal(Object.hasOwn(noUuid,'item_id'),false);
  const legacy=await roomHarness({caps:undefined});await legacy.run('turn.start',{turnId:'legacy-turn'});
  const old=await observed(legacy,'row-3');for(const key of ['item_id','turn_id'])assert.equal(Object.hasOwn(old,key),false,key);
});

test('贴图绑定到这次输入实际开启的那一轮：轮次在提交返回后或返回前开始都能绑定；忙时排队的输入不用正在进行的那一轮；提交被丢弃时丢掉字节',async()=>{
  const media={type:'image',mediaType:'image/png',base64:'QUJD',size:3};
  const captures=(h:any)=>h.calls.filter((c:any)=>c.operation==='image-capture');
  const paste=(h:any,text:string,extra:object={},next?:Function)=>h.run('prompt.submit',{text,origin:{kind:'composer'},attachments:[{type:'image',id:'p'}],...extra},next??(async(input:any)=>({text:input.text,context:input.context})));

  let h=await roomHarness();h.response('media',media);
  await paste(h,'图一');await h.flush();assert.equal(captures(h).length,0,'轮次开始前不上传');
  await h.run('turn.start',{turnId:'T1',text:'图一'});await h.flush();
  assert.deepEqual(captures(h).map((c:any)=>[c.phase,c.turn_id]),[['capture','T1']]);

  h=await roomHarness();h.response('media',media);
  await paste(h,'图二',{},async(input:any)=>{await h.run('turn.start',{turnId:'T2',text:'图二'});return{text:input.text,context:input.context};});
  await h.flush();assert.deepEqual(captures(h).map((c:any)=>c.turn_id),['T2']);

  h=await roomHarness();h.response('media',media);
  await h.run('turn.start',{turnId:'BUSY',text:'先前的问题'});
  await paste(h,'图三',{turnId:'BUSY'});await h.flush();assert.equal(captures(h).length,0);
  await h.run('turn.complete',{turnId:'BUSY',isAborted:false});
  await h.run('turn.start',{turnId:'NEXT',text:'图三'});await h.flush();
  assert.deepEqual(captures(h).map((c:any)=>c.turn_id),['NEXT']);

  h=await roomHarness();h.response('media',media);
  await paste(h,'图四',{},async()=>({drop:'no'}));
  await h.run('turn.start',{turnId:'T4',text:'图四'});await h.flush();assert.equal(captures(h).length,0);
});

test('系统通知的头只认外壳第一行：单独投递的通知带房间回执标记时上报回执（附读取凭据），不当作消息；与消息合并投递时按顺序一起上报',async()=>{
  const {messageIds,receiptIds,messageReceipt}=await questionsModule();
  const noticeId='room:native_user:req-1',msg='cccccccc-0000-4000-8000-00000000000c';
  const notice=`<cross-session-message from-name="nxbridge">\n[nxbridge system_notice source=room notice_id=${noticeId} room_receipt=rc-n room_anchor=${noticeId}]\nGemini 在等你确认\n</cross-session-message>`;
  const plainNotice=`<cross-session-message from-name="nxbridge">\n[nxbridge system_notice source=runtime_monitor notice_id=n-2]\n说明\n</cross-session-message>`;
  const batch=`<cross-session-message from-name="nxbridge">\n[nxbridge batch count=2 message_ids=${noticeId},${msg}]\n[nxbridge system_notice source=room notice_id=${noticeId} room_receipt=rc-b room_anchor=${noticeId}]\n通知\n[nxbridge message_id=${msg} from gemini]\n消息\n</cross-session-message>`;
  const quoted=`<cross-session-message from-name="codex">\n[nxbridge message_id=${msg}]\n引用 [nxbridge system_notice source=x notice_id=fake room_receipt=f room_anchor=fake]\n</cross-session-message>`;
  assert.deepEqual([messageIds(notice),receiptIds(notice),messageReceipt(notice)],[[],[noticeId],{id:'rc-n',anchor:noticeId}]);
  assert.deepEqual([messageIds(plainNotice),receiptIds(plainNotice)],[[],[]]);
  assert.deepEqual([messageIds(batch),receiptIds(batch),messageReceipt(batch)],[[msg],[noticeId,msg],{id:'rc-b',anchor:noticeId}]);
  assert.deepEqual([messageIds(quoted),receiptIds(quoted),messageReceipt(quoted)],[[msg],[msg],undefined]);
  const credential={id:'1'.repeat(64),secret:'2'.repeat(64)};
  const run=async(text:string,caps:object=ROOM_CAPS)=>{
    const h=await harness();h.response('control-open',{credential});h.response('context-start',{registered:true,owner:'user',...caps});h.response('status',pairedStatus());
    await h.run('session.start',{});
    await h.run('session.receive',{origin:{kind:'peer'},text},async()=>({consumed:true}));
    await h.run('session.append',{origin:{kind:'peer'},uuid:'row-n'},async()=>({uuid:'row-n',message:{role:'user',content:[{type:'text',text}]}}));
    return h;
  };

  let h=await run(notice);
  let observes=h.calls.filter((c:any)=>c.operation==='observe');
  assert.deepEqual(observes.map((c:any)=>[c.message_id,c.state,c.room_receipt,c.read_credential]),[[noticeId,'observed',{id:'rc-n',anchor:noticeId},credential],[noticeId,'contextObserved',{id:'rc-n',anchor:noticeId},credential]]);
  assert.equal(observes[1].item_id,'row-n');
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id:'after-notice'});
  assert.equal(Object.hasOwn(h.calls.findLast((c:any)=>c.operation==='send'),'auto_reply_to'),false);

  h=await run(batch);observes=h.calls.filter((c:any)=>c.operation==='observe');
  assert.deepEqual(observes.map((c:any)=>[c.message_id,c.message_ids,c.room_receipt?.id,!!c.read_credential]),[[msg,[noticeId,msg],'rc-b',true],[msg,[noticeId,msg],'rc-b',true]]);
  await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'回复',tool_use_id:'after-batch'});
  assert.equal(h.calls.findLast((c:any)=>c.operation==='send').auto_reply_to,msg);

  h=await run(plainNotice,{});assert.equal(h.calls.some((c:any)=>c.operation==='observe'),false);
  h=await run(quoted,{});
  for(const call of h.calls.filter((c:any)=>c.operation==='observe'))for(const key of ['read_credential','room_receipt','message_ids','item_id'])assert.equal(Object.hasOwn(call,key),false,key);
});


const nativeRequest=(id:string,kind='permission',extra:object={})=>({request_id:id,kind,expires_at:Date.now()+300_000,claimed:false,label:'Gemini',...extra});
async function nativeHarness(requests:any[]|undefined,{interactive=true}:{interactive?:boolean}={}){
  const credential={id:'e'.repeat(64),secret:'f'.repeat(64)};
  const h=await harness();h.response('control-open',{credential,composer:true});h.response('context-start',{registered:true,owner:'user',...ROOM_CAPS});
  h.response('status',pairedStatus(requests?{native_requests:requests}:{}));
  await h.run('session.start',interactive?{isInteractive:true}:{});
  return{h,credential};
}
const popTick=async(h:any)=>{await h.tick();await h.flush();};
const nativeOps=(h:any)=>h.calls.filter((c:any)=>c.operation.startsWith('native-user-'));

test('需要完整 Claude 表单的问题被动提示，在转交工具中领取同一租约并提交整份答案',async()=>{
  const expires_at=new Date(Date.now()+60_000).toISOString(),{h,credential}=await nativeHarness([nativeRequest('saved-form','form',{tool_only:true})]);
  const items=[{id:'q1',header:'第一题',question:'城市？',options:[{label:'甲',description:'说明',preview:'预览'},{label:'乙',description:'说明'}],multiSelect:true,isOther:true},
    {id:'q2',header:'第二题',question:'确认？',options:[{label:'是',description:''},{label:'否',description:''}],multiSelect:false,isOther:true}];
  h.response('answer',{request_id:'saved-question',status:'awaiting_user',native_request_id:'saved-form',expires_at});
  h.response('native-user-claim',{kind:'form',lease:'lease',expires_at:Date.parse(expires_at),question_items:items,
    question_intro:'Gemini需要你决定：第一题',tool_only:true});
  h.response('get',{request_id:'saved-question',status:'answered'});
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'Seattle, WA','确认？':'是'},
    annotations:{[input.questions[0].question]:{notes:'备注'}}}}));
  await popTick(h);
  assert.equal(h.statuses.at(-1),'有问题需要你决定，已保存。在这个窗口里发一句话（比如“继续”），就会弹出完整的问题。');
  assert.deepEqual(nativeOps(h),[]);
  h.response('register',{registered:true,owner:'user',...ROOM_CAPS});
  await h.snapshot('register');
  h.response('native-user-status',{forwarded_forms:['saved-question']});
  const echo=(input:any)=>input;
  const memberPrompt=await h.run('prompt.submit',{origin:{kind:'peer'},text:'搭档来信'},echo);
  assert.equal(memberPrompt.context,undefined);
  const humanPrompt=await h.run('prompt.submit',{origin:{kind:'composer'},text:'继续'},echo);
  assert.equal(humanPrompt.context.filter((note:string)=>note.includes('answer_question(request_id: saved-question')).length,1);
  assert.equal(h.calls.filter((call:any)=>call.operation==='native-user-status').length,1);
  await h.run('turn.start',{turnId:'forwarder-turn'});
  const result=await h.run('tool.call',{tool:'mcp__nxbridge__answer_question',request_id:'saved-question',tool_use_id:'forward',
    action:'needs_user',rationale:'需要用户决定。'});
  assert.deepEqual(JSON.parse(result.result),{request_id:'saved-question',status:'answered'});
  const [claimed,answered]=nativeOps(h).filter((call:any)=>call.operation!=='native-user-status');
  assert.equal(claimed.request_id,'saved-form');assert.equal(answered.request_id,claimed.request_id);assert.equal(answered.lease,'lease');
  assert.deepEqual(answered.content,{q1:'Seattle, WA',q2:'是'});
  assert.deepEqual(answered.annotations,{'城市？':{notes:'备注'}});
  assert.deepEqual(answered.read_credential,credential);
  assert.equal(h.nativeCalls[0].questions[0].options[0].preview,'预览');
});

test('空闲的 Claude 单题直接使用原生界面可表达的文字，Other 的逗号不拆分',async()=>{
  const {h}=await nativeHarness([nativeRequest('single','form')]),expires_at=Date.now()+60_000;
  const items=[{id:'place',header:'城市',question:'选择城市？',options:[{label:'甲',description:''},{label:'乙',description:''}],multiSelect:true,isOther:true}];
  h.response('native-user-claim',{kind:'form',lease:'single-lease',expires_at,question_items:items,tool_only:false});
  h.$.ui.ask=async(question,options)=>{
    assert.equal(question,'选择城市？');assert.deepEqual(options.options,['甲','乙']);assert.equal(options.multiSelect,true);
    return'Seattle, WA';
  };
  await popTick(h);
  assert.deepEqual(nativeOps(h).at(-1).content,{place:'Seattle, WA'});
});

test('提交后释放弹窗供下一个请求使用，已保存的决定不再显示或重弹',async()=>{
  const {h}=await nativeHarness([nativeRequest('a'),nativeRequest('b')]);
  h.response('native-user-claim',({request_id}:any)=>({request_id,lease:'lease-'+request_id,kind:'permission',
    expires_at:Date.now()+60000,options:[{id:'yes',label:'允许'}]}));
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'允许'}}}));
  let release!:()=>void,started!:()=>void;
  const waiting=new Promise<void>(resolve=>{started=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
  h.response('native-user-answer',async({request_id}:any)=>{
    if(request_id==='b')return{applied:true};
    started();await gate;
    return{saved:true,user_text:'已保存你的选择，「Gemini」恢复后会自动提交。'};
  });
  const first=popTick(h);
  try{
    await waiting;
    await popTick(h);
    assert.equal(h.statuses.at(-1),'Gemini 有 1 个请求等你确认，本窗口空闲时会弹出');
    assert.deepEqual(nativeOps(h).filter((op:any)=>op.operation==='native-user-claim').map((op:any)=>op.request_id),['a','b']);
  }finally{release();}
  await first;
  await popTick(h);
  assert.equal(h.nativeCalls.length,2);
  assert.doesNotMatch(h.statuses.at(-1)??'',/会弹出/);
  assert.deepEqual(h.toasts,['已保存你的选择，「Gemini」恢复后会自动提交']);
});

test('单个原生反馈确认失败不妨碍同轮其他反馈和状态更新',async()=>{
  const {h}=await nativeHarness([]);
  h.response('status',pairedStatus({native_feedback:['unavailable','ready'],native_requests:[nativeRequest('pending')]}));
  h.response('native-user-status',({feedback_id}:any)=>{
    if(feedback_id==='unavailable')throw Error('暂时无法读取');
    return{user_text:'原来的请求已经作废，你的选择没有生效。'};
  });
  await h.tick('status');
  assert.deepEqual(nativeOps(h).map((op:any)=>op.feedback_id),['unavailable','ready']);
  assert.deepEqual(h.toasts,['原来的请求已经作废，你的选择没有生效']);
  assert.match(h.statuses.at(-1)!,/1 个请求/);
});

test('房间成员的权限请求：只在本窗口空闲时弹出，状态栏提示；选的选项原样作为 accept 回答（拒绝类选项也是），带本人输入凭据；模型看不到',async()=>{
  const {h,credential}=await nativeHarness([nativeRequest('req-1')]);
  h.response('native-user-claim',{request_id:'req-1',lease:'lease-1',kind:'permission',expires_at:Date.now()+300_000,title:'运行 npm test',message:'Gemini 想执行：npm test',
    requested_schema:{type:'object',properties:{option:{type:'string',enum:['opt-a','opt-r'],enumNames:['允许一次 (allow_once)','拒绝 (reject_once)']}},required:['option'],additionalProperties:false},
    options:[{id:'opt-a',label:'允许一次',kind:'allow_once'},{id:'opt-r',label:'拒绝',kind:'reject_once'}]});
  h.response('native-user-answer',{applied:true});

  await h.run('turn.start',{turnId:'busy'});await popTick(h);
  assert.equal(h.statuses.at(-1),'Gemini 有 1 个请求等你确认，本窗口空闲时会弹出');assert.equal(nativeOps(h).length,0);
  await h.run('turn.complete',{turnId:'busy',isAborted:false});
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'拒绝'}}}));
  await popTick(h);
  const asked=h.nativeCalls.at(-1).questions[0];
  assert.equal(asked.question,'Gemini 请求你确认\n运行 npm test\nGemini 想执行：npm test');
  assert.deepEqual(asked.options.map((o:any)=>[o.label,o.description]),[['允许一次',''],['拒绝',''],['都不选（取消这一步）','Gemini 这一步不会执行']]);
  assert.deepEqual(nativeOps(h).map((c:any)=>[c.operation,c.request_id,c.lease,c.action,c.content]),[['native-user-claim','req-1',undefined,undefined,undefined],['native-user-answer','req-1','lease-1','accept',{option:'opt-r'}]]);
  for(const call of nativeOps(h))assert.deepEqual(call.read_credential,credential);
  assert.equal(h.prompts.length,0);assert.deepEqual(h.appends,[]);

  const other=await nativeHarness([nativeRequest('req-2')]);
  other.h.response('native-user-claim',{request_id:'req-2',lease:'lease-2',kind:'permission',expires_at:Date.now()+300_000,message:'m',requested_schema:{type:'object',properties:{option:{type:'string',enum:['x'],enumNames:['允许 (allow_once)']}},required:['option']}});
  other.h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'都不选（取消这一步）'}}}));
  await popTick(other.h);
  assert.deepEqual(other.h.nativeCalls.at(-1).questions[0].options.map((o:any)=>o.label),['允许 (allow_once)','都不选（取消这一步）']);
  assert.equal(nativeOps(other.h).at(-1).action,'decline');assert.equal(Object.hasOwn(nativeOps(other.h).at(-1),'content'),false);
});

test('用户已提交但请求已结束：只提示一次没有生效（优先后台原因），不重弹；后台还在接回时静默重交同一选择，到期才提示',async()=>{
  const claim=(id:string,expires:number)=>({request_id:id,lease:'lease-'+id,kind:'permission',expires_at:expires,message:'m',
    options:[{id:'a',label:'允许一次',kind:'allow_once'}]});
  const answer=(h:any)=>h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'允许一次'}}}));

  const left=await nativeHarness([nativeRequest('left')]);
  left.h.response('native-user-claim',claim('left',Date.now()+300_000));answer(left.h);
  left.h.error('native-user-answer',{code:'native_request_expired',user_text:'成员已离开房间，这个待批准的操作已取消，你的选择没有生效。'});
  await popTick(left.h);
  assert.deepEqual(left.h.toasts,['成员已离开房间，这个待批准的操作已取消，你的选择没有生效']);
  assert.equal(nativeOps(left.h).filter((c:any)=>c.operation==='native-user-answer').length,1);

  const old=await nativeHarness([nativeRequest('old')]);
  old.h.response('native-user-claim',claim('old',Date.now()+300_000));answer(old.h);
  old.h.error('native-user-answer',{code:'native_request_claimed'});
  await popTick(old.h);
  assert.deepEqual(old.h.toasts,['这个请求已经结束（已在别处处理或已过期），你的选择没有生效']);

  const back=await nativeHarness([nativeRequest('back')]);
  back.h.response('native-user-claim',claim('back',Date.now()+3_500));answer(back.h);
  back.h.error('native-user-answer',{code:'native_request_reattaching'});
  await popTick(back.h);
  const answers=nativeOps(back.h).filter((c:any)=>c.operation==='native-user-answer');
  assert.ok(answers.length>=2);
  for(const call of answers)assert.deepEqual([call.lease,call.action,call.content],['lease-back','accept',{option:'a'}]);
  assert.equal(back.h.nativeCalls.length,1);
  assert.deepEqual(back.h.toasts,['这个待批准的操作已过期，你的选择没有生效']);
  const unknown=await nativeHarness([nativeRequest('unknown')]);
  unknown.h.response('native-user-claim',claim('unknown',Date.now()+300_000));answer(unknown.h);
  unknown.h.error('native-user-answer',{code:'disconnected',uncertain:true});
  await popTick(unknown.h);
  assert.match(unknown.h.toasts[0]!,/没能确认你的选择是否生效/);
  assert.deepEqual(nativeOps(unknown.h).map((call:any)=>call.operation),['native-user-claim','native-user-answer']);
  for(const [code,expected] of [
    ['invalid_answer','你的回答没有生效'],
    ['native_request_claimed','这个请求已经结束（已在别处处理或已过期），你的回答没有生效'],
    ['timeout','没能确认你的回答是否生效（提交时连接中断）。如果「Gemini」之后再次请求，照常回答即可'],
  ]){
    const {h}=await nativeHarness([nativeRequest('form','form')]);
    h.response('native-user-claim',{request_id:'form',lease:'form-lease',kind:'form',expires_at:Date.now()+300_000,requested_schema:{type:'object',properties:{}}});
    h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'提交'}}}));
    h.error('native-user-answer',{code});
    await popTick(h);
    assert.deepEqual(h.toasts,[expected]);
    assert.equal(nativeOps(h).filter((call:any)=>call.operation==='native-user-answer').length,1);
  }

  const quiet=await nativeHarness([nativeRequest('quiet')]);
  quiet.h.response('native-user-claim',claim('quiet',Date.now()+300_000));
  quiet.h.nativeResult(()=>({result:{}}));
  quiet.h.error('native-user-release',{code:'native_request_reattaching'});
  await popTick(quiet.h);
  assert.deepEqual(quiet.h.toasts,[]);
});

test('同名权限按显示文字区分，取消文字始终表示拒绝',async()=>{
  const {h}=await nativeHarness([nativeRequest('repeated')]);
  h.response('native-user-claim',{request_id:'repeated',lease:'lease',kind:'permission',expires_at:Date.now()+300_000,
    options:[{id:'a',label:'同名'},{id:'b',label:'同名'},{id:'c',label:'都不选（取消这一步）'}]});
  h.nativeResult((input:any)=>({result:{answers:{[input.questions[0].question]:'同名 #2'}}}));
  await popTick(h);
  assert.deepEqual(h.nativeCalls.at(-1).questions[0].options.map((o:any)=>o.label),['同名','同名 #2','都不选（取消这一步） #2','都不选（取消这一步）']);
  assert.deepEqual(nativeOps(h).at(-1).content,{option:'b'});
});

test('房间成员的表单请求：按字段填写后提交为 accept，选“拒绝”为 decline，必填项没填不回答',async()=>{
  const schema={type:'object',properties:{name:{type:'string',title:'名字'},count:{type:'integer',title:'数量'},ok:{type:'boolean',title:'同意'}},required:['name'],additionalProperties:false};
  const run=async(pick:(q:any[])=>Record<string,string>)=>{
    const {h}=await nativeHarness([nativeRequest('form-1','form')]);
    h.response('native-user-claim',{request_id:'form-1',lease:'lease-f',kind:'form',expires_at:Date.now()+300_000,title:'补充信息',message:'请填写',requested_schema:schema});
    h.nativeResult((input:any)=>({result:{answers:pick(input.questions)}}));
    await popTick(h);return{h,questions:h.nativeCalls.at(-1).questions,last:nativeOps(h).at(-1)};
  };
  const filled=await run(q=>({[q[0].question]:'小明',[q[1].question]:'3',[q[2].question]:'是',[q[3].question]:'提交'}));
  assert.equal(filled.questions[0].question,'Gemini 需要你填写\n补充信息\n请填写\n名字（必填）');
  assert.equal(filled.questions[3].question,'提交给 Gemini？');
  assert.deepEqual(filled.questions[3].options,[{label:'提交',description:'把上面填写的内容交给 Gemini'},{label:'拒绝',description:'不填写，Gemini 会收到“已拒绝”'}]);
  assert.deepEqual([filled.last.operation,filled.last.action,filled.last.content],['native-user-answer','accept',{name:'小明',count:3,ok:true}]);
  const declined=await run(q=>({[q[3].question]:'拒绝'}));
  assert.deepEqual([declined.last.operation,declined.last.action],['native-user-answer','decline']);
  const missing=await run(q=>({[q[0].question]:'留空',[q[3].question]:'提交'}));
  assert.equal(missing.last.operation,'native-user-release');
});

test('关闭或超时的表单放回请求，同一请求 10 分钟内不再弹出；已结束或已被处理的请求安静跳过；旧后台和非交互窗口什么都不变',async()=>{
  try{
    const {h}=await nativeHarness([nativeRequest('req-3')]);
    h.response('native-user-claim',{request_id:'req-3',lease:'lease-3',kind:'permission',expires_at:Date.now()+300_000,message:'m',options:[{id:'a',label:'允许',kind:'allow_once'},{id:'r',label:'拒绝',kind:'reject_once'}]});
    h.nativeResult({deny:'dismissed'});
    await popTick(h);
    assert.deepEqual(nativeOps(h).map((c:any)=>[c.operation,c.lease]),[['native-user-claim',undefined],['native-user-release','lease-3']]);
    await popTick(h);assert.equal(nativeOps(h).length,2,'2 分钟内不再弹出');
    assert.equal(h.statuses.at(-1),'Gemini 有 1 个请求等你确认（你关掉了表单，5 分钟后到期，到期按“取消”处理）');
    later(2*60_000+1000);await popTick(h);
    assert.equal(nativeOps(h).filter((c:any)=>c.operation==='native-user-claim').length,2,'约 2 分钟后再弹');
    assert.equal(h.statuses.at(-1),'Gemini 有 1 个请求等你确认（你关掉了表单，3 分钟后到期，到期按“取消”处理）');

    later(4*60_000);await popTick(h);
    assert.equal(nativeOps(h).filter((c:any)=>c.operation==='native-user-claim').length,2);assert.equal(h.statuses.at(-1),undefined);
  }finally{restoreClock();}

  const timed=await nativeHarness([nativeRequest('req-4')]);
  timed.h.response('native-user-claim',{request_id:'req-4',lease:'lease-4',kind:'permission',expires_at:Date.now()+2_200,message:'m',options:[{id:'a',label:'允许',kind:'allow_once'},{id:'r',label:'拒绝',kind:'reject_once'}]});
  timed.h.nativeResult(()=>new Promise(()=>{}));
  await popTick(timed.h);
  assert.deepEqual(nativeOps(timed.h).map((c:any)=>c.operation),['native-user-claim','native-user-release']);

  const claimed=await nativeHarness([nativeRequest('req-5')]);claimed.h.error('native-user-claim',{code:'native_request_claimed',uncertain:false});
  await popTick(claimed.h);assert.equal(claimed.h.nativeCalls.length,0);assert.equal(nativeOps(claimed.h).length,1);
  await popTick(claimed.h);assert.equal(nativeOps(claimed.h).length,1);

  const stale=await nativeHarness([nativeRequest('req-6',undefined,{claimed:true}),nativeRequest('req-7',undefined,{expires_at:Date.now()-1})]);
  await popTick(stale.h);assert.equal(nativeOps(stale.h).length,0);assert.equal(stale.h.statuses.at(-1),'Gemini 有 1 个请求等你确认，本窗口空闲时会弹出');

  const legacy=await nativeHarness(undefined);await popTick(legacy.h);assert.equal(nativeOps(legacy.h).length,0);assert.equal(legacy.h.statuses.at(-1),undefined);
  const headless=await nativeHarness([nativeRequest('req-8')],{interactive:false});await popTick(headless.h);assert.equal(nativeOps(headless.h).length,0);
});

test('宿主拒收图片：根会话 StopFailure 的最后一行是 400/415/422 且说的是图片时，只报状态码（保留轮次编号）；其他错误、非开头、子代理都不报',async()=>{
  const fail=async(text:string|undefined,extra:object={})=>{
    const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'img-turn'});
    await h.run('classic.StopFailure',{session_id:'session',error:'unknown',...(text!==undefined?{last_assistant_message:text}:{}),...extra});
    await h.run('turn.complete',{turnId:'img-turn',isAborted:false});
    return h.calls.filter((c:any)=>c.operation==='state').at(-1)?.nativeHealth;
  };
  for(const [status,text] of [[400,'API Error: 400 fixture image format is unsupported'],[415,'API Error: 415 fixture image format is unsupported'],[422,'API Error: 422: input_image must be a PNG or JPEG']] as const){
    const health=await fail(text);
    assert.deepEqual(health.imageRejection,{status},text);assert.equal(health.turnId,'img-turn');assert.equal(health.state,'failed');
    assert.doesNotMatch(JSON.stringify(health),/fixture|PNG/);
  }
  for(const text of ['API Error: 400 prompt is too long','API Error: 500 image processing is unsupported','引用 API Error: 400 image format is unsupported',' API Error: 400 image is invalid','API Error: 4001 image invalid',undefined]){
    const health=await fail(text as any);assert.equal(Object.hasOwn(health??{},'imageRejection'),false,String(text));
  }
  const child=await fail('API Error: 400 image format is unsupported',{agent_id:'child'});
  assert.equal(Object.hasOwn(child??{},'imageRejection'),false);
});

test('read_messages 常驻且说明简短；带本轮编号和点名的图片，后台给出的文字和图片块原样作为原生结果，普通结果照旧是 JSON 文字；子代理仍被拒',async()=>{
  const h=await harness();
  await h.run('session.start',{});await h.run('turn.start',{turnId:'read-turn'});
  const blocks=[{type:'text',text:'[nxbridge message_id=a] 看图'},{type:'image',source:{type:'base64',media_type:'image/png',data:'QUJD'}}];
  h.response('read-messages',{result:blocks});
  const withImage=await h.run('tool.call',{tool:'mcp__nxbridge__read_messages',message_ids:['a'],image_refs:['ab12cd34'],tool_use_id:'img-read'});
  assert.deepEqual(withImage.result,blocks);
  const sent=h.calls.findLast((c:any)=>c.operation==='read-messages');
  assert.deepEqual([sent.message_ids,sent.image_refs,sent.turnId,sent.callId],[['a'],['ab12cd34'],'read-turn','img-read']);
  h.response('read-messages',{messages:[{message_id:'a',from:'codex',text:'任务'}]});
  const plain=await h.run('tool.call',{tool:'mcp__nxbridge__read_messages',message_ids:['a'],tool_use_id:'plain-read'});
  assert.equal(plain.result,JSON.stringify({messages:[{message_id:'a',from:'codex',text:'任务'}]}));
  assert.equal(Object.hasOwn(h.calls.findLast((c:any)=>c.operation==='read-messages'),'image_refs'),false);
  assert.match((await h.run('tool.call',{tool:'mcp__nxbridge__read_messages',message_ids:['a'],image_refs:['x'],agentId:'child'})).deny,/root session only/);
  const spec=h.tools.find((item:any)=>item.name==='read_messages');
  assert.equal(spec.isDeferred,false);assert.ok(spec.description.length<=160,spec.description);
  assert.deepEqual(spec.inputSchema.properties.image_refs,{type:'array',items:{type:'string'},maxItems:8});
});

test('根会话启动时把确有人在提示符前（isInteractive）随登记的上下文报给后台',async()=>{
  const h=await harness();await h.run('session.start',{isInteractive:true});
  assert.deepEqual(h.calls.find((c:any)=>c.operation==='context-start').nativeSession,{interactive:true,userSurface:'composer'});
  const other=await harness();other.session('headless');await other.run('session.start',{});
  assert.deepEqual(other.calls.find((c:any)=>c.operation==='context-start').nativeSession,{interactive:false});
});

test('原生用户界面输入补齐窗口证据，普通 SDK 放行和搭档来信不能冒充用户窗口',async()=>{
  for(const [origin,surfaces,agentId,expected] of [
    ['composer',[],undefined,'composer'],['sdk',['desktop'],undefined,'desktop'],['sdk',['vscode'],undefined,'vscode'],
    ['sdk',[],undefined,undefined],['peer',[],undefined,undefined],['bridge',[],undefined,undefined],['composer',[],'child',undefined],
  ] as const){
    const h=await harness();await h.run('session.start',{});
    h.response('surfaces',[...surfaces]);h.response('config-model',{value:true});
    await h.run('prompt.submit',{text:'继续处理',origin:{kind:origin},...(agentId?{agentId}:{})},async(input:any)=>({text:input.text}));
    await h.snapshot();assert.equal(h.calls.at(-1).nativeSession?.userSurface,expected,origin+':'+surfaces.join(','));
    assert.equal(h.calls.at(-1).nativeSession?.interactive,false,'界面来源不能擅自打开 Mod 的弹窗门槛');
  }
});

test('轮中输入被并入当前轮（宿主追加本人的 queued_command 附件行）时贴图绑定到当前轮；排队等下一轮的照旧绑定下一轮；没有可信证据时编号保持未就绪',async()=>{
  const media={type:'image',mediaType:'image/png',base64:'QUJD',size:3};
  const captures=(h:any)=>h.calls.filter((c:any)=>c.operation==='image-capture');
  const paste=async(h:any,text:string,extra:object={})=>/img:([0-9a-f]{8})/.exec((await h.run('prompt.submit',{text,origin:{kind:'composer'},attachments:[{type:'image',id:'p'}],...extra},async(input:any)=>({text:input.text,context:input.context}))).context[0])![1];

  const reminder=(text:string)=>`<system-reminder>\nThe user sent a new message while you were working:\n${text}\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a new turn.\n</system-reminder>`;
  const attach=(h:any,text:string,origin:object={kind:'composer'},door='delivery',name='queued_command',wrap=true)=>h.run('session.append',{door,origin,uuid:'row-'+text},async()=>({uuid:'row-'+text,message:{type:'attachment',role:'user',name,content:[{type:'text',text:wrap?reminder(text):text}]}}));

  let h=await roomHarness();h.response('media',media);
  await h.run('turn.start',{turnId:'BUSY',text:'先前的问题'});
  await paste(h,'[Image #1] 图五',{turnId:'BUSY'});
  await attach(h,'[Image #1] 图五',{kind:'plugin',name:'x'});await attach(h,'[Image #1] 图五',{kind:'engine'});await attach(h,'[Image #1] 图五',{kind:'composer'},'queue');
  await attach(h,'[Image #1] 图五',{kind:'composer'},'delivery','date');await attach(h,'[Image #1] 图五 还有别的话');await attach(h,'图五');
  await h.flush();assert.equal(captures(h).length,0,'插件、引擎来源、queue 记录、别的附件名、原文不同的行都不算');
  await attach(h,'[Image #1] 图五');await h.flush();
  assert.deepEqual(captures(h).map((c:any)=>[c.phase,c.turn_id]),[['capture','BUSY']]);

  h=await roomHarness();h.response('media',media);
  await h.run('turn.start',{turnId:'BUSY',text:'先前的问题'});
  await paste(h,'图六',{turnId:'BUSY'});await h.run('turn.complete',{turnId:'BUSY',isAborted:false});
  await attach(h,'图六');await h.flush();assert.equal(captures(h).length,0,'没有进行中的轮次时附件行不算并入');
  await h.run('turn.start',{turnId:'NEXT',text:'图六'});await h.flush();
  assert.deepEqual(captures(h).map((c:any)=>c.turn_id),['NEXT']);

  h=await roomHarness();h.response('media',media);
  await h.run('turn.start',{turnId:'BUSY',text:'先前的问题'});
  const first=await paste(h,'第一张',{turnId:'BUSY'});
  h.budget(3_500);
  const waiting=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:`[img:${first}] 看`,tool_use_id:'unbound'},async()=>{throw Error('不应交给原生');});
  assert.equal(waiting.result.message,`not sent: image img:${first} still uploading; resend in a few seconds`);
  h.budget(Infinity);
  for(const text of ['二','三','四','五'])await paste(h,text,{turnId:'BUSY'});
  const evicted=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:`[img:${first}] 看`,tool_use_id:'evicted'},async()=>{throw Error('不应交给原生');});
  assert.equal(evicted.result.message,`not sent: image img:${first} failed to upload; ask the user to paste it again`);
  assert.equal(captures(h).length,0);
});

for(const change of ['接收前升房','排队后升房','排队后下界推进'])test('忙时贴图'+change+'，并入只结算图片，不能恢复投递',async()=>{
  const h=await harness(),context={sessionId:'session',binding:{key:'window',epoch:'epoch'}};
  const origin={kind:'composer'},turnId='BUSY',text='[Image #1] 这张';
  h.response('context-start',{context,turnScope:'pair',value:{registered:true,owner:'user',...ROOM_CAPS}});
  h.response('native-user-status',{context,turnScope:'pair',value:{requests:[]}});
  h.response('media',{type:'image',mediaType:'image/png',base64:'QUJD',size:3});
  await h.run('session.start',{});
  await h.run('turn.start',{turnId,text:'先前的问题'});
  const expired=change==='排队后下界推进';
  h.response('status',{context,...(expired?{turnScope:'pair',turnFloor:1}:{turnScope:'room'}),value:pairedStatus()});
  const submitted=await h.run('prompt.submit',{origin,text,turnId,attachments:[{type:'image',id:'p'}]},async(input:any)=>{
    if(change==='接收前升房')await h.snapshot();
    return{text:input.text,context:input.context};
  });
  const ref=/img:([0-9a-f]{8})/.exec(submitted.context[0])![1];
  if(change!=='接收前升房')await h.snapshot();
  await h.run('session.append',{door:'delivery',origin,message:{type:'attachment',name:'queued_command',content:[{type:'text',text:'追加：'+text}]}});
  await h.flush();
  assert.deepEqual(h.calls.filter(c=>c.operation==='image-capture').map(c=>[c.turn_id,c.images[0].sourceImageId]),expired?[]:[[turnId,ref]]);
  assert.equal(h.calls.some(c=>c.operation==='prompt'),false);
  if(expired){
    h.budget(3000);
    const sent=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:`[img:${ref}] 看`,tool_use_id:'expired'});
    assert.equal(sent.result.message,`not sent: image img:${ref} failed to upload; ask the user to paste it again`);
  }
});

test('并入证据：attachment 门同样接受；取不出原文时退回包含比对',async()=>{
  const h=await roomHarness();h.response('media',{type:'image',mediaType:'image/png',base64:'QUJD',size:3});
  await h.run('turn.start',{turnId:'BUSY',text:'先前的问题'});
  await h.run('prompt.submit',{text:'[Image #1] 另一种',origin:{kind:'composer'},attachments:[{type:'image',id:'p'}],turnId:'BUSY'},async(input:any)=>({text:input.text,context:input.context}));
  await h.run('session.append',{door:'attachment',origin:{kind:'composer'},uuid:'row-x'},async()=>({uuid:'row-x',message:{type:'attachment',role:'user',name:'queued_command',content:[{type:'text',text:'用户追加：[Image #1] 另一种'}]}}));
  await h.flush();
  assert.deepEqual(h.calls.filter((c:any)=>c.operation==='image-capture').map((c:any)=>c.turn_id),['BUSY']);
});

test('并入证据只认在当前轮进行中提交的输入：较早轮次留下的待定贴图不会被之后某一轮的附件行绑走',async()=>{
  const reminder=(text:string)=>`<system-reminder>\nThe user sent a new message while you were working:\n${text}\n\nThis is how Claude Code surfaces messages the user sends mid-turn.\n</system-reminder>`;
  const h=await roomHarness();h.response('media',{type:'image',mediaType:'image/png',base64:'QUJD',size:3});
  await h.run('turn.start',{turnId:'OLD',text:'先前的问题'});
  await h.run('prompt.submit',{text:'[Image #1] 旧的',origin:{kind:'composer'},attachments:[{type:'image',id:'p'}],turnId:'OLD'},async(input:any)=>({text:input.text,context:input.context}));
  await h.run('turn.complete',{turnId:'OLD',isAborted:false});
  await h.run('turn.start',{turnId:'LATER',text:'另一个问题'});
  await h.run('session.append',{door:'delivery',origin:{kind:'composer'},uuid:'row-late'},async()=>({uuid:'row-late',message:{type:'attachment',role:'user',name:'queued_command',content:[{type:'text',text:reminder('[Image #1] 旧的')}]}}));
  await h.flush();
  assert.equal(h.calls.some((c:any)=>c.operation==='image-capture'),false);
});

test('并入证据也接受桌面端、VS Code 界面上本人的 sdk 输入（与本人输入的判定相同）；没有这类界面的 sdk 输入不算',async()=>{
  const reminder=(text:string)=>`<system-reminder>\nThe user sent a new message while you were working:\n${text}\n\nThis is how Claude Code surfaces messages the user sends mid-turn.\n</system-reminder>`;
  const run=async(surfaces:string[])=>{
    const h=await roomHarness();h.response('media',{type:'image',mediaType:'image/png',base64:'QUJD',size:3});h.response('surfaces',surfaces);h.response('config-model',{value:true});
    await h.run('turn.start',{turnId:'BUSY',text:'先前的问题'});
    const submitted=await h.run('prompt.submit',{text:'[Image #1] 桌面端',origin:{kind:'sdk'},attachments:[{type:'image',id:'p'}],turnId:'BUSY'},async(input:any)=>({text:input.text,context:input.context}));
    assert.match(submitted.context[0],/img:[0-9a-f]{8}/,'贴图已读出');
    await h.run('session.append',{door:'delivery',origin:{kind:'sdk'},uuid:'row-sdk'},async()=>({uuid:'row-sdk',message:{type:'attachment',role:'user',name:'queued_command',content:[{type:'text',text:reminder('[Image #1] 桌面端')}]}}));
    await h.flush();
    return h.calls.filter((c:any)=>c.operation==='image-capture').map((c:any)=>c.turn_id);
  };
  assert.deepEqual(await run(['desktop']),['BUSY']);
  assert.deepEqual(await run(['vscode']),['BUSY']);

  assert.deepEqual(await run([]),[]);
});

test('这里显示不了的表单带原因放回，由后台改走通知/工具，本窗口不再弹也不再提示',async()=>{
  const fields=Object.fromEntries(['a','b','c','d'].map(key=>[key,{type:'string',title:key}]));
  const {h}=await nativeHarness([nativeRequest('form-x','form'),nativeRequest('req-y',undefined,{expires_at:Date.now()+90_000,claimed:true})]);
  h.response('native-user-claim',{request_id:'form-x',lease:'lease-x',kind:'form',expires_at:Date.now()+300_000,message:'m',requested_schema:{type:'object',properties:fields}});
  await popTick(h);
  assert.deepEqual(nativeOps(h).map((c:any)=>[c.operation,c.lease,c.reason]),[['native-user-claim',undefined,undefined],['native-user-release','lease-x','unrenderable']]);
  assert.equal(h.nativeCalls.length,0,'不弹表单');
  await h.tick();assert.equal(h.statuses.at(-1),'Gemini 有 1 个请求等你确认，本窗口空闲时会弹出');
  try{later(3*60_000);await popTick(h);assert.equal(nativeOps(h).length,2,'不再弹出');}finally{restoreClock();}
});

test('宿主按输入校验拒收弹出的表单时带原因放回，不当成用户关掉、不在 2 分钟后反复重弹',async()=>{
  const {h}=await nativeHarness([nativeRequest('req-v')]);
  h.response('native-user-claim',{request_id:'req-v',lease:'lease-v',kind:'permission',expires_at:Date.now()+300_000,message:'m',options:[{id:'a',label:'允许',kind:'allow_once'},{id:'r',label:'拒绝',kind:'reject_once'}]});
  const hostText='Error: InputValidationError: this form is not accepted here';
  h.nativeResult({ref:1,isError:true,result:hostText,text:hostText});h.uiFailure(Error('nxbridge: $.ui.ask: no answer'));
  await popTick(h);
  assert.deepEqual(nativeOps(h).map((c:any)=>[c.operation,c.lease,c.reason]),[['native-user-claim',undefined,undefined],['native-user-release','lease-v','unrenderable']]);
  try{later(3*60_000);await popTick(h);assert.equal(nativeOps(h).length,2,'不再弹出');}finally{restoreClock();}
});

test('后台标了 native_form_required 的请求（已改走原生 MCP 表单）不弹也不计入状态栏，重新加载后（内存里没有记录）同样如此',async()=>{
  const {h}=await nativeHarness([nativeRequest('form-z','form',{native_form_required:true}),nativeRequest('req-w')]);
  h.response('native-user-claim',async(input:any)=>{if(input.request_id==='form-z')throw Error('不应领取');return{request_id:'req-w',lease:'lease-w',kind:'permission',expires_at:Date.now()+300_000,message:'m',options:[{id:'a',label:'允许',kind:'allow_once'},{id:'r',label:'拒绝',kind:'reject_once'}]};});
  h.nativeResult({deny:'dismissed'});
  await popTick(h);
  assert.deepEqual(nativeOps(h).map((c:any)=>[c.operation,c.request_id]),[['native-user-claim','req-w'],['native-user-release','req-w']]);
  await h.tick();assert.equal(h.statuses.at(-1),'Gemini 有 1 个请求等你确认（你关掉了表单，5 分钟后到期，到期按“取消”处理）');

  const only=await nativeHarness([nativeRequest('form-z','form',{native_form_required:true})]);
  await popTick(only.h);await only.h.tick();
  assert.equal(nativeOps(only.h).length,0);assert.equal(only.h.statuses.at(-1),undefined);
});

test('发信失败时后台给了中文原因就显示“未发送：<原因>”，没有就照旧；没有成员名时用“房间成员”',async()=>{
  const h=await roomHarness();
  h.error('send',{code:'room_member_unknown',model_message:"not sent: no member 'gemni'; members: codex, gemini; fix to + resend",user_text:'房间里没有名叫“gemni”的成员。当前成员：codex、gemini。',uncertain:false});
  const failed=await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:gemni',message:'x'});
  assert.deepEqual(failed.result,{success:false,message:"not sent: no member 'gemni'; members: codex, gemini; fix to + resend",display:'未发送：房间里没有名叫“gemni”的成员。当前成员：codex、gemini。'});
  h.error('send',{code:'room_member_unknown',model_message:'m',uncertain:false});
  assert.equal((await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:gemni',message:'x'})).result.display,'未发送');
  h.error('send',{code:'x',model_message:'m',user_text:'原因',uncertain:true});
  assert.equal((await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:gemni',message:'x'})).result.display,'发送结果未确认：消息可能已经送出，不会自动重发。');
  const {nativeRequestsText,createNativeUser}=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/native-user.js')).href);
  const state=createNativeUser();state.requests=[{request_id:'r',kind:'form',expires_at:Date.now()+300_000,claimed:false}];
  assert.equal(nativeRequestsText(state),'房间成员 有 1 个请求等你确认，本窗口空闲时会弹出');

  const {observeNativeRequests}=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/native-user.js')).href);
  observeNativeRequests(state,{expired_question_notices:'无效'});
  assert.equal(nativeRequestsText(state),undefined);
  observeNativeRequests(state,{expired_question_notices:['问题一已过期。',null,'问题二已过期。']});
  assert.equal(nativeRequestsText(state),'问题一已过期；问题二已过期');
  const expires_at=new Date(Date.now()+60_000).toISOString(),saved='有问题需要你决定，已保存。在这个窗口里发一句话（比如“继续”），就会弹出完整的问题。';
  const routingText=(user_routing:object)=>{const view=createNativeUser();
    observeNativeRequests(view,{self_member_id:'self',questions:[{user_routing:{member_id:'self',tool_only:true,...user_routing},expires_at}]});return nativeRequestsText(view);};
  assert.equal(routingText({state:'routed'}),saved);
  assert.equal(routingText({state:'held',reason:'native_form_interrupted',same_window:true}),saved);
  assert.equal(routingText({state:'held',reason:'window_form_unavailable',surface:'claude'}),undefined);
  assert.equal(routingText({state:'routed',member_id:'other'}),undefined);
  assert.equal(routingText({state:'routed',tool_only:false}),undefined);

  const {CLAUDE_RULES}=await ruleModule(),routing=CLAUDE_RULES.claude;
  assert.match(routing,/rare nxbridge tools \(config, checkpoint, choose_partner, select_partner, set_enabled, reload_plugins, partner_profile, recover_partner\) are deferred -> load via ToolSearch when needed/);
});

test('回执超时或传输失败时下一次状态时钟原样重试一次；后台明确拒绝不重试；重试队列有上限、过期丢弃',async()=>{
  const text='[nxbridge message_id=abcd-0101]\n正文';
  const append=(h:any,uuid:string,body=text)=>h.run('session.append',{origin:{kind:'peer'},uuid},async()=>({uuid,message:{role:'user',content:[{type:'text',text:body}]}}));
  const observes=(h:any)=>h.calls.filter((c:any)=>c.operation==='observe');

  let h=await roomHarness();await h.run('turn.start',{turnId:'T'});
  let fail=true;h.response('observe',()=>{if(fail)throw Error('timed out');return{recorded:true};});
  await append(h,'row-1');assert.equal(observes(h).length,1);
  fail=false;await h.tick();await h.flush();
  const [first,retry]=observes(h);
  assert.equal(observes(h).length,2);
  for(const key of ['message_id','state','item_id','turn_id'])assert.deepEqual(retry[key],first[key],key);
  assert.deepEqual([retry.item_id,retry.turn_id],['row-1','T']);
  await h.tick();await h.flush();assert.equal(observes(h).length,2,'只重试一次');

  h=await roomHarness();h.response('observe',()=>{throw Error('timed out');});
  await append(h,'row-2');await h.tick();await h.flush();await h.tick();await h.flush();assert.equal(observes(h).length,2);

  h=await roomHarness();h.error('observe',{code:'receipt_target',uncertain:false});
  await append(h,'row-3');await h.tick();await h.flush();assert.equal(observes(h).length,1);

  h=await roomHarness();fail=true;h.response('observe',()=>{if(fail)throw Error('transport');return{recorded:true};});
  for(let index=0;index<40;index++)await append(h,'row-b'+index,`[nxbridge message_id=abcd-${String(index).padStart(4,'0')}]\n正文`);
  fail=false;await h.tick();await h.flush();
  const retried=observes(h).slice(40);assert.equal(retried.length,32);assert.equal(retried[0].message_id,'abcd-0008');
  h=await roomHarness();fail=true;h.response('observe',()=>{if(fail)throw Error('transport');return{recorded:true};});await append(h,'row-old');fail=false;
  try{later(11*60_000);await h.tick();await h.flush();assert.equal(observes(h).length,1,'超过 10 分钟不再重试');}finally{restoreClock();}
});

test('名册里出现新成员时给用户一个提示（每个窗口每个成员一次）；本次加载第一次读到的已有成员不提示，重新加载后不重复',async()=>{
  const store=new Map<string,unknown>();
  const roster=(...labels:string[])=>({room_id:'room-j',roster_revision:labels.length,members:[{member_id:'self',host:'claude',label:'claude'},...labels.map(label=>({member_id:label.toLowerCase()+'-id',host:'x',label}))],lines:[]});
  const refresh=async(h:any)=>{later();await h.tick();await h.flush();};
  try{
    let h=await roomHarness({store});h.response('room-status',roster('Codex','Gemini'));await h.flush();
    assert.deepEqual(h.toasts,[],'第一次读到的已有成员不提示');
    h.response('room-status',roster('Codex','Gemini','Qwen'));await refresh(h);
    assert.deepEqual(h.toasts,['Qwen 已加入这个房间']);
    await refresh(h);assert.deepEqual(h.toasts,['Qwen 已加入这个房间'],'不重复');

    h=await roomHarness({store});h.response('room-status',roster('Codex','Gemini','Qwen'));await h.flush();assert.deepEqual(h.toasts,[]);
    h=await roomHarness({store});h.response('room-status',roster('Codex','Gemini','Qwen','Kimi'));await h.flush();assert.deepEqual(h.toasts,['Kimi 已加入这个房间']);

    h=await roomHarness({store});h.session('other-window');h.response('room-status',roster('Codex','Gemini','Qwen','Kimi'));await h.flush();assert.deepEqual(h.toasts,[]);

    h=await roomHarness({store:new Map()});h.response('room-status',{...roster(),members:[{member_id:'self',host:'claude',label:'claude'}]});await h.flush();
    h.response('room-status',roster('Codex'));await refresh(h);assert.deepEqual(h.toasts,[]);
    assert.ok([...store.keys()].some(key=>key.startsWith('room-member:session:room-j:')));
  }finally{restoreClock();}
});

test('正在运行的 2 人配对窗口被升为 3 人房间时提示新成员一次；第一次就读到 3 人的窗口不提示',async()=>{
  const pair={room_id:'pair-1',roster_revision:1,members:[{member_id:'self',host:'claude',label:'claude'},{member_id:'codex-id',host:'codex',label:'Codex'}],lines:[]};
  const promoted={...pair,roster_revision:2,members:[...pair.members,{member_id:'gemini-id',host:'agy',label:'Gemini'}]};
  try{
    const h=await roomHarness({store:new Map()});h.response('room-status',pair);await h.flush();
    assert.equal(h.calls.filter((c:any)=>c.operation==='room-status').length,1,'2 人配对也读名册');
    assert.deepEqual(h.toasts,[]);
    h.response('room-status',promoted);later();await h.tick();await h.flush();
    assert.deepEqual(h.toasts,['Gemini 已加入这个房间']);
    later();await h.tick();await h.flush();assert.deepEqual(h.toasts,['Gemini 已加入这个房间']);
    const fresh=await roomHarness({store:new Map()});fresh.response('room-status',promoted);await fresh.flush();
    assert.deepEqual(fresh.toasts,[]);

    const bare=await roomHarness({store:new Map()});bare.response('room-status',{...pair,room_id:undefined});await bare.flush();
    bare.response('room-status',{...promoted,room_id:'room-new'});later();await bare.tick();await bare.flush();
    assert.deepEqual(bare.toasts,['Gemini 已加入这个房间']);
  }finally{restoreClock();}
});

test('成员加入记录封顶清理，旧规则锁定分批退役',async()=>{
  const store=new Map<string,unknown>(),now=Date.now();
  for(let index=0;index<1000;index++)store.set('room-latch:old-'+index,{on:false,at:now-24*3600_000+index});
  for(let index=0;index<3000;index++)store.set(`room-member:s-${index}:room:m`,{at:now-1000+index/10});
  const h=await roomHarness({store});h.response('room-status',roomMembers('codex','gemini'));await h.flush();
  await h.flush();
  const count=(prefix:string)=>[...store.keys()].filter(key=>key.startsWith(prefix)).length;
  assert.equal(count('room-latch:'),872);
  assert.equal(count('room-member:'),2048);
  assert.equal(store.has('room-member:s-0:room:m'),false,'先删最早的成员记录');
});


const formationModule=async()=>import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/formation.js')).href);
const NOW=Date.now();
const candidate=(key:string,kind:string,name:string,extra:Record<string,unknown>={})=>({key,kind,facts:{name,owner:kind==='attach'?'user':'nxbridge',...extra}});
const formationPlan=(slots:any[],extra:Record<string,unknown>={})=>({plan_id:'plan',version:1,expires_at:NOW+600000,status:'pending',slots:[{slot_id:'self',host:'claude',mode:'self',candidates:[]},...slots],...extra});
const codexSlot={slot_id:'codex',host:'codex',mode:'choose',requested_profile:{model:'gpt-5.5',effort:'high'},candidates:[candidate('c-old','attach','旧窗口',{cwd:'C:\\work\\old',last_active_at:NOW-3*3600_000}),candidate('c-new','attach','新窗口',{cwd:"/home/example1/proj",last_active_at:NOW-5*60_000}),candidate('c-bg','new','新建')]};
const agySlot={slot_id:'agy',host:'agy',mode:'choose',candidates:[candidate('g-prev','restore','老双子',{last_active_at:NOW-2*86400_000}),candidate('g-new','new','新建')]};
const formationReceipt=(extra:Record<string,unknown>={})=>({plan_id:'plan',version:1,status:'committed',room_id:'room',draft_sent:true,draft_message_id:'m1',members:[{slot_id:'self',name:'甲',host:'claude',kind:'self',activation:'live'},{slot_id:'codex',name:'新窗口',host:'codex',kind:'attach',activation:'live'},{slot_id:'agy',name:'双子',host:'agy',kind:'new',activation:'starting'}],...extra});

const FORMATION_CAPS={registered:true,owner:'user',capabilities:{room:true,images:true,formation:1}};
async function formationHarness(plan:any,interactive=true){
  const h=await harness();h.response('context-start',FORMATION_CAPS);await h.run('session.start',{isInteractive:interactive});
  h.response('formation-form',(input:any)=>({plan_id:input.plan_id,version:input.version,lease_id:'lease-'+input.version,expires_at:NOW+600000,plan}));
  h.response('formation-get',plan);
  h.response('formation-refresh',plan);
  h.response('formation-commit',(input:any)=>formationReceipt({version:input.version}));
  h.response('formation-cancel',{status:'cancelled'});
  h.response('formation-release',{status:'pending'});
  return h;
}

test('Mod 辅助程序的组房间后续失败保留原草稿或之前的计划，不把后续启动失败当作整条消息未发送',async()=>{
  for(const previous of [false,true]){
    const plan=formationPlan([codexSlot]),h=await formationHarness(plan);
    h.response('send',{status:'formation_required',plan,...(previous?{pending_plan:true,pending_draft:true}:{})});
    h.response('formation-form',()=>{throw Error('nxbridge: $.process.run(node) failed to start: ENOENT');});
    const result=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'当前消息',tool_use_id:'formation-original'})).result;
    assert.equal(result.success,false);assert.match(result.message,/plan_id=plan.*original room plan.*do not resend/);assert.doesNotMatch(result.message,/nothing sent|retry once/);
    assert.equal(result.display,previous?'这条消息没有发出，也没有存下来：之前的组队计划还没完成。要接着组队，在输入框输入 /nxbridge room。':'这条消息已经随原来的组队计划保存，没有丢。要接着组队，在输入框输入 /nxbridge room。');
    assert.equal(h.calls.some(call=>call.operation==='formation-cancel'),false);
  }
});

test('Mod 辅助程序组队表单放回保留原草稿，迟到取消或放回拿到提交回执时按实际回执返回',async()=>{
  for(const mode of ['release-pending','release-committed','cancel-committed']){
    const plan=formationPlan([codexSlot]),h=await formationHarness(plan);h.response('send',{status:'formation_required',plan});
    if(mode.startsWith('release'))h.uiDirect(Error('native form unavailable'));
    else h.nativeResult(answering((question:any)=>question.options.at(-1).label));
    const committed={...plan,status:'committed',receipt:formationReceipt()};
    h.response('formation-release',mode==='release-pending'?plan:committed);h.response('formation-cancel',committed);
    const sent=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'原草稿',tool_use_id:'settle-'+mode})).result;
    if(mode==='release-pending'){
      assert.equal(sent.success,false);assert.match(sent.message,/Ask in chat.*Do not resend.*plan_id=plan/);assert.doesNotMatch(sent.message,/next send asks again/);assert.match(sent.display,/组房间计划先留着/);
    }else{assert.equal(sent.success,true);assert.match(sent.message,/m1/);assert.doesNotMatch(sent.message,/not sent|cancelled/);}
  }
});
const answering=(pick:(question:any)=>string|undefined)=>(input:any)=>({result:{answers:Object.fromEntries(input.questions.map((q:any)=>[q.question,pick(q)]).filter(([,a]:any)=>a!==undefined))}});
const ops=(h:any,prefix='formation-')=>h.calls.filter((c:any)=>c.operation.startsWith(prefix)).map((c:any)=>c.operation);

test('组房间表单只问要选的槽位，按槽位顺序；已有候选按最近活动在前、取消在最后，不预选，文案按约定',async()=>{
  const {formationQuestions}=await formationModule();
  const plan=formationPlan([codexSlot,{slot_id:'auto',host:'agy',mode:'auto_create',candidates:[candidate('x','new','新建')]},{...agySlot,slot_id:'agy2'}]);
  const questions=formationQuestions(plan,NOW);
  assert.deepEqual(questions.map((q:any)=>q.slot_id),['codex','agy2']);
  assert.deepEqual(questions.map((q:any)=>[q.header,q.question]),[['Codex','这个房间里的 Codex 用哪个？'],['Gemini','这个房间里的 Gemini 用哪个？']]);
  assert.deepEqual(questions[0].options.map((o:any)=>[o.label,o.description,o.key]),[
    ['已打开的窗口「新窗口」','proj · 最近活动 5 分钟前','c-new'],['已打开的窗口「旧窗口」','old · 最近活动 3 小时前','c-old'],
    ['新建后台 Codex','由 nxbridge 在后台新开一个 Codex（gpt-5.5，high），看不到之前的上下文','c-bg'],['这次先不组房间','什么都不会改；之后发信时会再问你',undefined]]);
  assert.deepEqual(questions[1].options.map((o:any)=>[o.label,o.description]),[['接回之前的后台 Gemini「老双子」','接着它原来的会话，保留之前的上下文 · 上次活动 2 天前'],['新建后台 Gemini','由 nxbridge 在后台新开一个 Gemini，看不到之前的上下文'],['这次先不组房间','什么都不会改；之后发信时会再问你']]);
  for(const q of questions)for(const o of q.options)assert.deepEqual(Object.keys(o).sort(),o.cancel?['cancel','description','label']:['description','key','label']);
});

test('组房间候选超过 3 个：列出最近 2 个加新建和取消，题目说明总数和可直接输入名字；同名候选与单一候选也能显示',async()=>{
  const {formationQuestions,resolveAnswer}=await formationModule();
  const many={slot_id:'codex',host:'codex',mode:'choose',candidates:[...[1,2,3,4,5].map(i=>candidate('k'+i,'attach','窗口'+i,{last_active_at:NOW-i*60_000})),candidate('k-new','new','新建')]};
  const [q]=formationQuestions(formationPlan([many]),NOW);
  assert.equal(q.options.length,4);assert.deepEqual(q.options.map((o:any)=>o.key),['k1','k2','k-new',undefined]);
  assert.equal(q.question,'这个房间里的 Codex 用哪个？共有 5 个可选，下面列出最近活动的 2 个；要用别的，直接输入它的名字。');
  assert.deepEqual(resolveAnswer(q,'窗口5'),{key:'k5'});assert.deepEqual(resolveAnswer(q,' 「窗口4」 '),{key:'k4'});
  assert.deepEqual(resolveAnswer(q,'窗口9'),{unmatched:'窗口9'});assert.deepEqual(resolveAnswer(q,''),{missing:true});
  const twins={slot_id:'codex',host:'codex',mode:'choose',candidates:[candidate('a','attach','同名'),candidate('b','attach','同名')]};
  const [t]=formationQuestions(formationPlan([twins]),NOW);
  assert.deepEqual(t.options.map((o:any)=>o.label),['已打开的窗口「同名」','已打开的窗口「同名」 #2','这次先不组房间']);
  assert.deepEqual(resolveAnswer(t,'同名'),{unmatched:'同名'},'同名多个不猜');
  const [single]=formationQuestions(formationPlan([{slot_id:'codex',host:'codex',mode:'choose',candidates:[candidate('only','attach','唯一')]}]),NOW);
  assert.deepEqual(single.options.map((o:any)=>o.label),['已打开的窗口「唯一」','这次先不组房间']);
  assert.deepEqual(resolveAnswer(single,'这次先不组房间'),{cancel:true});
});

test('组房间：后台说本窗口弹不出选择框时照它的说明给出终端命令或原表单，不试着弹表单、不提交',async()=>{
  const command='nxbridge room form --member m1 --plan plan';
  const cases=[
    [{terminal_command:command,status_text:{zh:'当前窗口无法显示成员选择表单。请在你能看到并输入的终端窗口里运行 '+command+'，继续确认这份计划。',en:'This window cannot show the member picker. The user can continue the same plan in a terminal window they can see and type in with `'+command+'`.'}},command],
    [{status_text:{zh:'这份计划的选择表单已经打开。请在原表单中确认成员。',en:'A form for this plan is already open. The user can confirm the members there.'}},'原表单'],
  ] as const;
  for(const [extra,expected] of cases){
    const plan=formationPlan([codexSlot],{reason_code:'formation_form_unavailable',...extra}),h=await formationHarness(plan),{formationSend}=await formationModule();
    const result=await formationSend(h.$,{status:'formation_required',plan},{interactive:true});
    assert.equal(h.nativeCalls.length,0);
    assert.equal(ops(h).some((op:string)=>['formation-form','formation-commit'].includes(op)),false);
    assert.equal(result.success,false);
    assert.ok(result.display.includes(expected),result.display);assert.ok(result.display.includes(extra.status_text.zh));
    assert.ok(result.message.includes(extra.status_text.en),result.message);assert.match(result.message,/only the user picks; do not resend/);
  }
});

test('第三方 SDK 无界面窗口：首信保存草稿只给后台的终端接续说明，choose_partner 带 plan_id 接续同一计划，不弹表单、不退回旧配对、不叫用户在本窗口输入命令',async()=>{
  const command='nxbridge room form --member m1 --plan plan';
  const text={zh:'当前窗口无法显示成员选择表单。请在你能看到并输入的终端窗口里运行 '+command+'，继续确认这份计划。',en:'This window cannot show the member picker. The user can continue the same plan in a terminal window they can see and type in with `'+command+'`.'};
  const plan=formationPlan([codexSlot],{reason_code:'formation_form_unavailable',terminal_command:command,status_text:text,draft_pending:true});
  const h=await formationHarness(plan,false);
  h.response('surfaces',[]);
  await h.run('prompt.submit',{origin:{kind:'sdk'},text:'第三方界面输入'},async(e:any)=>e);await h.run('turn.start',{turnId:'sdk',text:'第三方界面输入'});
  h.response('send',{status:'formation_required',plan});
  const sent=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'当前消息',tool_use_id:'sdk-first'})).result;
  assert.equal(sent.success,false);
  assert.equal(sent.display,'这条消息已经随原来的组队计划保存，没有丢。'+text.zh);
  assert.match(sent.message,/plan_id=plan; This window cannot show the member picker.*terminal window.*only the user picks; do not resend/);
  assert.equal(sent.message.split(command).length,2);
  const reopened=(await h.run('tool.call',{tool:'mcp__nxbridge__choose_partner',tool_use_id:'sdk-reopen',plan_id:'plan'})).result;
  assert.match(reopened,/^room not formed: This window cannot show the member picker/);assert.ok(reopened.includes(command),reopened);
  for(const value of [sent.display,sent.message,reopened])assert.doesNotMatch(value,/\/nxbridge|nxbridge pair/);
  assert.equal(h.nativeCalls.length,0);
  assert.equal(ops(h).some((op:string)=>['formation-form','formation-commit','formation-prepare','formation-refresh'].includes(op)),false);
  assert.equal(h.calls.some((c:any)=>/^(?:selection|pair)/.test(c.operation)),false);
  const reads=h.calls.filter((c:any)=>['formation-get','formation-refresh'].includes(c.operation));
  assert.ok(reads.length>0);assert.ok(reads.every((c:any)=>c.formation_form===false),JSON.stringify(reads.map((c:any)=>c.formation_form)));
  const {formationText,formationModel}=await formationModule();

  for(const status of ['changed','no_user']){
    assert.match(formationText({status}),/让 AI 重新打开这份组队计划/);assert.doesNotMatch(formationText({status}),/\/nxbridge/);
    assert.match(formationModel({status}),/refused; reopen the plan with choose_partner/);
  }
});

test('无界面窗口显式管理排队或受阻的计划：后台给了终端命令时附上可选的保留、取消或重新核对入口，不弹表单；发信不附',async()=>{
  const {formationOpenCall}=await formationModule();
  const command='nxbridge room form --member m1 --plan plan';
  for(const status of ['queued','blocked'] as const){
    const plan=formationPlan([codexSlot],{status,reason_code:'waiting_rules',reason_member:'Codex',terminal_command:command});
    const h=await formationHarness(plan,false);
    h.response('surfaces',[]);
    await h.run('prompt.submit',{origin:{kind:'sdk'},text:'第三方界面输入'},async(e:any)=>e);await h.run('turn.start',{turnId:'sdk-'+status,text:'第三方界面输入'});
    const managed=(await h.run('tool.call',{tool:'mcp__nxbridge__choose_partner',tool_use_id:'manage-'+status,plan_id:'plan'})).result;
    assert.ok(managed.endsWith("; optional: the user can keep, cancel or re-check this plan in a terminal window they can see and type in with `"+command+"`"),managed);
    assert.match(managed,status==='queued'?/^room plan saved \(waiting_rules\)/:/^room plan blocked \(waiting_rules\)/);
    assert.equal(h.nativeCalls.length,0);
    assert.equal(ops(h).some((op:string)=>['formation-form','formation-cancel','formation-commit','formation-release'].includes(op)),false);
    h.response('send',{status:'formation_required',plan});
    const sent=(await h.run('tool.call',{tool:'SendMessage',to:'nxbridge:codex',message:'当前消息',tool_use_id:'send-'+status})).result;
    assert.doesNotMatch(sent.message+sent.display,/optional|终端窗口/);
  }

  for(const terminal of [command,undefined]){
    const plan=formationPlan([codexSlot],{status:'queued',reason_code:'waiting_rules',reason_member:'Codex',form_unavailable:true,...(terminal?{terminal_command:terminal}:{})});
    const h=await formationHarness(plan);
    const managed=(await formationOpenCall(h.$,{tool:'mcp__nxbridge__choose_partner',tool_use_id:'t',plan_id:'plan'},async()=>({}),true)).result;
    assert.equal(managed.includes('optional:'),!!terminal,managed);
    assert.equal(h.nativeCalls.length,0);assert.equal(ops(h).includes('formation-form'),false);
  }
  const {formationText}=await formationModule();
  assert.ok(formationText({status:'queued',plan:formationPlan([codexSlot],{status:'queued',reason_code:'waiting_rules',reason_member:'Codex'}),terminal:command}).endsWith('如需保留、取消或重新核对这份计划，可在你能看到并输入的终端窗口里运行 '+command+'。'));
});

test('组房间按本窗口实际能否弹表单判断：SDK 窗口弹出过表单就照常弹；偶发没弹出只管到用户下一次输入',async()=>{
  const control=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);

  let plan=formationPlan([codexSlot]);let h=await formationHarness(plan,false);
  h.response('surfaces',[]);
  await h.run('prompt.submit',{origin:{kind:'sdk'},text:'第三方界面输入'},async(e:any)=>e);await h.run('turn.start',{turnId:'sdk',text:'第三方界面输入'});
  control.observeFormOutcome(true);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  const opened=(await h.run('tool.call',{tool:'mcp__nxbridge__choose_partner',tool_use_id:'reopen',plan_id:'plan'})).result;
  assert.equal(h.nativeCalls.length,1);assert.match(opened,/^room formed/);

  control.observeFormOutcome(false);
  assert.equal(control.formsShown(),false);assert.equal(control.windowCapabilities().formation_form,false);
  await h.run('prompt.submit',{origin:{kind:'sdk'},text:'再输入一次'},async(e:any)=>e);await h.run('turn.start',{turnId:'sdk-2',text:'再输入一次'});
  assert.equal(control.formsShown(),true);assert.equal(control.windowCapabilities().formation_form,true);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  await h.run('tool.call',{tool:'mcp__nxbridge__choose_partner',tool_use_id:'reopen-2',plan_id:'plan'});
  assert.equal(h.nativeCalls.length,2);

  await h.run('session.start',{isInteractive:false});assert.equal(control.formsShown(),false);assert.equal(control.windowCapabilities().formation_form,undefined);

  plan=formationPlan([codexSlot]);h=await formationHarness(plan);
  control.observeFormOutcome(false);
  const form=()=>{const read=h.calls.filter((c:any)=>c.operation==='formation-get').at(-1);return read?.formation_form;};
  await control.call(h.$,'formation-get',{plan_id:'plan',context:await control.captureContext(h.$)});assert.equal(form(),false);
  await h.run('prompt.submit',{origin:{kind:'composer'},text:'用户再输入'},async(e:any)=>e);
  await control.call(h.$,'formation-get',{plan_id:'plan',context:await control.captureContext(h.$)});assert.equal(form(),true);
});

test('组房间：一个表单问完直接提交，表单开着时标记等待人工，结束后恢复忙碌；结果给人中文一行、给模型英文一行',async()=>{
  const plan=formationPlan([codexSlot,agySlot]),h=await formationHarness(plan),{formationSend}=await formationModule();
  h.nativeResult(answering((q:any)=>q.options[q.header==='Codex'?0:1].label));
  const result=await formationSend(h.$,{status:'formation_required',plan},{interactive:true});
  assert.equal(h.nativeCalls.length,1);assert.equal(h.nativeCalls[0].questions.length,2);
  const commit=h.calls.find((c:any)=>c.operation==='formation-commit');
  assert.deepEqual([commit.plan_id,commit.version,commit.lease_id,commit.selections],['plan',1,'lease-1',{codex:'c-new',agy:'g-new'}]);
  const states=h.calls.filter((c:any)=>c.operation==='state').map((c:any)=>c.state);
  assert.deepEqual(states.slice(-2),['needsHuman','busy']);
  assert.equal(result.success,true);
  assert.equal(result.display,'已组成房间：Claude（本窗口）、Codex「新窗口」（已打开的窗口）、Gemini（新建，启动中）。你的消息已保存，等待成员接收。');
  assert.equal(result.message,'room formed: 甲 (claude, you), 新窗口 (codex, attached; live), 双子 (gemini, new; starting); your message m1 saved for delivery');
  assert.equal(ops(h).includes('formation-cancel'),false);

  const {FORMATION}=await formationModule();
  assert.equal(h.timeouts.get(FORMATION.ops.commit),135_000);assert.equal(h.timeouts.get(FORMATION.ops.form),undefined);
});

test('组房间：只在明确选择跳过时取消，未作答保留草稿和接续入口',async()=>{
  for(const mode of ['关掉','超时','打不开','再次关掉','跳过']){
    const plan=formationPlan([codexSlot]),h=await formationHarness(plan),{formationSend}=await formationModule();
    if(mode==='再次关掉')h.response('formation-release',{...plan,terminal_command:'nxbridge room form --member self --plan plan'});
    if(mode==='跳过')h.nativeResult(answering(()=> '这次先不组房间'));
    else if(mode.endsWith('关掉'))h.nativeResult({result:{answers:{}}});
    else if(mode==='打不开')h.nativeResult(()=>{throw Error('表单不可用');});
    else{h.response('formation-form',(input:any)=>({plan_id:'plan',version:input.version,lease_id:'lease',expires_at:Date.now()+3500,plan}));h.nativeResult(()=>new Promise(()=>{}));}
    const result=await formationSend(h.$,{status:'formation_required',plan},{interactive:true});
    const op=mode==='跳过'?'formation-cancel':'formation-release';
    assert.deepEqual(ops(h),['formation-form','formation-get',op],mode);
    assert.deepEqual(h.calls.filter((c:any)=>c.operation===op).map((c:any)=>[c.plan_id,c.lease_id]),[['plan',mode==='超时'?'lease':'lease-1']]);
    assert.equal(result.success,false);
    if(mode==='跳过'){
      assert.equal(result.display,'原来的组队流程已经结束，这条消息已跟着处理，不用重发。');
      assert.equal(result.message,'original message draft was saved; original continuation closed; plan_id=plan; check its result; do not resend');
    }else{
      assert.equal(h.calls.find((c:any)=>c.operation===op).unanswered,true);
      if(mode==='再次关掉'){
        assert.match(result.message,/terminal window they can see and type in.*--plan plan/);
        assert.match(result.display,/能看到并输入的终端窗口.*--plan plan/);
      }else{
        assert.match(result.display,/组房间计划先留着/);
        assert.match(result.message,/Ask in chat.*Do not resend/);
      }
    }
  }
});

test('组房间：输入的名字对不上就带提示再问一次，仍对不上就放回；对上未列出的候选直接提交',async()=>{
  const many={slot_id:'codex',host:'codex',mode:'choose',candidates:[...[1,2,3,4].map(i=>candidate('k'+i,'attach','窗口'+i,{last_active_at:NOW-i*60_000})),candidate('k-new','new','新建')]};
  const plan=formationPlan([many,agySlot]);
  let h=await formationHarness(plan);const {formRoom,formationText}=await formationModule();
  let round=0;
  h.nativeResult((input:any)=>{round++;return answering((q:any)=>q.header==='Codex'?(round===1?'窗口九':'窗口4'):q.options[0].label)(input);});
  let outcome=await formRoom(h.$,plan,{interactive:true});
  assert.equal(h.nativeCalls.length,2);
  assert.deepEqual(h.nativeCalls[1].questions.map((q:any)=>q.question),['没找到「窗口九」。这个房间里的 Codex 用哪个？共有 4 个可选，下面列出最近活动的 2 个；要用别的，直接输入它的名字。'],'只重问没对上的槽位');
  assert.deepEqual(h.calls.find((c:any)=>c.operation==='formation-commit').selections,{codex:'k4',agy:'g-prev'});
  assert.equal(outcome.status,'committed');
  h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.header==='Codex'?'谁也不是':q.options[0].label));
  outcome=await formRoom(h.$,plan,{interactive:true});
  assert.equal(h.nativeCalls.length,2);assert.equal(outcome.status,'released');
  assert.equal(ops(h).includes('formation-commit'),false);assert.equal(ops(h).at(-1),'formation-release');
  assert.match(formationText(outcome),/没收到你的选择/);
});

test('组房间：计划已变或缺了选择时让后台刷新候选再重问一次，已过期只读回现状；再失败就如实放弃并放回租约',async()=>{
  const plan=formationPlan([codexSlot]),{formRoom,formationText,formationModel}=await formationModule();
  for(const code of ['formation_expired','formation_choice_required','formation_changed']){
    const h=await formationHarness(plan),expired=code==='formation_expired';
    h.nativeResult(answering((q:any)=>q.options[0].label));
    h.error('formation-commit',{code,message:'需要重选'});

    let reads=0;h.response('formation-get',()=>{reads++;return expired&&reads===2?{...plan,version:2}:plan;});
    h.response('formation-refresh',{...plan,version:2});
    h.response('formation-form',(input:any)=>{if(input.version===2)h.error('formation-commit',undefined);return{plan_id:'plan',version:input.version,lease_id:'lease-'+input.version,expires_at:NOW+600000,plan:{...plan,version:input.version}};});
    const outcome=await formRoom(h.$,plan,{interactive:true});
    assert.equal(outcome.status,'committed',code);assert.equal(h.nativeCalls.length,2);
    const forms=h.calls.filter((c:any)=>c.operation==='formation-form').map((c:any)=>c.version);
    assert.deepEqual(forms,[1,2]);assert.equal(h.calls.filter((c:any)=>c.operation==='formation-commit').at(-1).lease_id,'lease-2');
    assert.deepEqual(h.calls.filter((c:any)=>c.operation==='formation-release').map((c:any)=>c.lease_id),['lease-1'],'重领前先放回旧租约');
    assert.equal(ops(h).includes('formation-cancel'),false);
    assert.deepEqual(h.calls.filter((c:any)=>c.operation==='formation-refresh').map((c:any)=>[c.plan_id,c.version]),expired?[]:[['plan',1]],code);
  }

  {
    const h=await formationHarness(plan);
    h.nativeResult(answering((q:any)=>q.options[0].label));
    h.error('formation-form',{code:'formation_changed'});
    h.response('formation-refresh',()=>{h.error('formation-form',undefined);return{...plan,version:3};});
    h.response('formation-form',(input:any)=>({plan_id:'plan',version:input.version,lease_id:'lease-'+input.version,expires_at:NOW+600000,plan:{...plan,version:input.version}}));
    assert.equal((await formRoom(h.$,plan,{interactive:true})).status,'committed');
    assert.deepEqual(ops(h).slice(0,3),['formation-form','formation-refresh','formation-form']);
    assert.equal(h.calls.find((c:any)=>c.operation==='formation-commit').version,3);
  }
  const h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  h.error('formation-commit',{code:'formation_changed',message:'计划已变'});
  const outcome=await formRoom(h.$,plan,{interactive:true});
  assert.equal(outcome.status,'changed');assert.equal(h.nativeCalls.length,2);assert.equal(ops(h).at(-1),'formation-release');assert.equal(ops(h).includes('formation-cancel'),false);
  assert.equal(formationText(outcome,{draft:true}),'你选择的时候可选的成员有了变化，这次没有组成房间，原来那条消息还保留着。要接着组队，在输入框输入 /nxbridge room。');
  assert.equal(formationModel(outcome,{draft:true}),'room not formed: members changed while the form was open; user continues the original room plan via /nxbridge room; do not resend');
});

test('组房间：有不可用或无候选的槽位时不弹表单、不提交，说明是哪个成员和原因',async()=>{
  const plan=formationPlan([codexSlot,{slot_id:'agy',host:'agy',mode:'unavailable',reason_code:'inventory_unverified',candidates:[]}]),h=await formationHarness(plan),{formationSend,formRoom}=await formationModule();
  const result=await formationSend(h.$,{status:'formation_required',plan},{interactive:true});
  assert.equal(h.nativeCalls.length,0);assert.deepEqual(ops(h),[]);
  assert.equal(result.success,false);
  assert.equal(result.display,'这条消息已经随原来的组队计划保存，没有丢。要接着组队，在输入框输入 /nxbridge room。 组队暂缓。Gemini 暂时加不进来（还没查清有哪些可用的会话）。');
  assert.match(result.message,/plan_id=plan.*do not resend; room formation pending: gemini unavailable \(inventory_unverified\)/);
  const empty=await formRoom(h.$,formationPlan([{slot_id:'codex',host:'codex',mode:'choose',candidates:[]}]),{interactive:true});
  assert.deepEqual(empty,{status:'blocked',slots:[{slot_id:'codex',host:'codex',reason_code:'no_candidates'}]});

  h.response('formation-form',{plan_id:'plan',version:1,lease_id:'late',expires_at:NOW+600000,plan});
  const late=await formRoom(h.$,formationPlan([codexSlot]),{interactive:true});
  assert.equal(late.status,'blocked');assert.equal(h.nativeCalls.length,0);assert.deepEqual(ops(h).slice(-2),['formation-form','formation-release']);
});

test('组房间：扩员结果列出组成后的全体成员，已在房间里的成员按实际名字和在线情况写',async()=>{
  const {formationText,receiptModel}=await formationModule(),receipt=formationReceipt({members:[{slot_id:'self',name:'甲',host:'claude',kind:'self',activation:'live'},
    {member_id:'c',name:'Codex',host:'codex',kind:'retained',activation:'live'},{member_id:'b',name:'乙',host:'claude',kind:'retained',activation:'queued'},
    {slot_id:'agy',name:'Gemini',host:'agy',kind:'new',activation:'starting'}]});
  assert.equal(formationText({status:'committed',receipt},{draft:true}),'已组成房间：Claude（本窗口）、Codex（已在房间里）、Claude「乙」（已在房间里，消息先排队）、Gemini（新建，启动中）。你的消息已保存，等待成员接收。');
  assert.equal(receiptModel(receipt,{draft:true}),'room formed: 甲 (claude, you), Codex (codex, retained; live), 乙 (claude, retained; queued), Gemini (gemini, new; starting); your message m1 saved for delivery');
});

test('组房间：全部自动新建时不弹表单；已提交的计划直接给结果；待定但无可选槽位时领取后直接提交',async()=>{
  const {formRoom,formationText}=await formationModule(),receipt=formationReceipt({members:[{slot_id:'self',name:'甲',host:'claude',kind:'self',activation:'live'},{slot_id:'codex',name:'乙',host:'codex',kind:'new',activation:'queued'},{slot_id:'agy',name:'丙',host:'agy',kind:'restore',activation:'unavailable',reason:'登录过期'}]});
  let h=await formationHarness(formationPlan([]));
  let outcome=await formRoom(h.$,formationPlan([],{status:'committed',receipt}),{interactive:true});
  assert.equal(h.nativeCalls.length,0);assert.deepEqual(ops(h),[]);
  assert.equal(formationText(outcome,{draft:true}),'已组成房间：Claude（本窗口）、Codex（新建，暂时离线，消息先排队）、Gemini（暂时加不进来：登录过期）。你的消息已保存，等待成员接收。');
  const auto=formationPlan([{slot_id:'codex',host:'codex',mode:'auto_create',candidates:[candidate('n','new','新建')]}]);
  h=await formationHarness(auto);
  outcome=await formRoom(h.$,auto,{interactive:false});
  assert.equal(outcome.status,'committed');assert.equal(h.nativeCalls.length,0);
  assert.deepEqual(ops(h),['formation-form','formation-commit']);assert.deepEqual(h.calls.at(-1).selections,{});
  assert.equal(h.calls.some((c:any)=>c.operation==='state'&&c.state==='needsHuman'),false);
});

test('组房间：子代理拒绝、无人可问不弹表单；表单开着时别的窗口已组成或已领走表单时以后台为准',async()=>{
  const plan=formationPlan([codexSlot]),{formRoom,formationSend,formationModel}=await formationModule();
  let h=await formationHarness(plan);
  const sub=await formationSend(h.$,{status:'formation_required',plan},{interactive:true,agentId:'child'});
  assert.equal(sub.success,false);assert.match(sub.message,/plan_id=plan.*do not resend; room form: root session only$/);
  assert.equal(formationModel(await formRoom(h.$,plan,{interactive:false}),{draft:true}),"room not formed: needs user's pick in a native form, no interactive user here; message not sent; tell user to type /nxbridge room");
  assert.deepEqual(ops(h),[]);assert.equal(h.nativeCalls.length,0);
  h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  h.response('formation-get',{...plan,status:'committed',receipt:formationReceipt()});
  const other=await formRoom(h.$,plan,{interactive:true});
  assert.equal(other.status,'committed');assert.equal(ops(h).some((op:string)=>op==='formation-commit'||op==='formation-cancel'),false);
  h=await formationHarness(plan);
  h.error('formation-form',{code:'formation_form_claimed',message:'表单已被领取'});
  assert.deepEqual(await formRoom(h.$,plan,{interactive:true}),{status:'held'});assert.equal(h.nativeCalls.length,0);
});

test('组房间：查询不到结果或原计划仍待定时保留提交的不确定性',async()=>{
  const plan=formationPlan([codexSlot]),{formRoom,formationText,formationModel}=await formationModule();
  let h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  let gets=0;h.response('formation-get',()=>{gets++;if(gets>1)throw Error('断连');return plan;});
  h.error('formation-commit',{message:'后台超时',model_message:'backend timeout',uncertain:true});
  let outcome=await formRoom(h.$,plan,{interactive:true});
  assert.equal(outcome.status,'failed');assert.equal(outcome.uncertain,true);
  assert.equal(formationText(outcome,{draft:true}),'没能完成组房间：后台超时。结果不确定，可以用 /nxbridge 查看状态。');
  assert.equal(formationModel(outcome,{draft:true}),'room form failed: backend timeout; outcome uncertain; check status and do not resend while the original may still commit');
  h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  h.error('formation-commit',{message:'结果未确认',model_message:'commit unconfirmed',uncertain:true});
  outcome=await formRoom(h.$,plan,{interactive:true});
  assert.equal(outcome.uncertain,true);
  assert.equal(ops(h).filter((op:string)=>op==='formation-commit').length,1);
  assert.equal(ops(h).includes('formation-release'),false);
});

test('组房间：后台不认识新操作时 /nxbridge pair 和 choose_partner 退回旧的配对选择；带配对码或非本人输入仍走旧命令',async()=>{
  const {formationCommand,formationOpenCall}=await formationModule();
  const h=await harness();h.response('context-start',FORMATION_CAPS);await h.run('session.start',{isInteractive:true});
  h.error('formation-prepare',{code:'unknown_mod_operation',message:'不支持的 Mod 操作。'});
  h.response('pair-code',{status:'unpaired'});
  const text=await formationCommand(h.$,{args:'pair',origin:{kind:'composer'}});
  assert.equal(text.text,'已解除配对，之后再发信时会再问你。');
  assert.deepEqual(h.calls.filter((c:any)=>['formation-prepare','pair-code'].includes(c.operation)).map((c:any)=>c.operation),['formation-prepare','pair-code']);
  assert.equal((await formationCommand(h.$,{args:'room',origin:{kind:'composer'}})).text,text.text);
  const opened=await formationOpenCall(h.$,{tool:'mcp__nxbridge__choose_partner',tool_use_id:'t'},async()=>({}),true);
  assert.equal(opened.result,'unpaired');
  assert.deepEqual(await formationOpenCall(h.$,{tool:'mcp__nxbridge__choose_partner',agentId:'child'},async()=>({}),true),{deny:'choose_partner: root session only'});
  const before=h.calls.filter((c:any)=>c.operation==='formation-prepare').length;
  h.response('pair-code-commit',{requester_name:'窗口甲'});
  assert.match((await formationCommand(h.$,{args:'pair 1234',origin:{kind:'composer'}})).text,/已与 Codex 窗口「窗口甲」配对/);
  assert.match((await formationCommand(h.$,{args:'room 1234',origin:{kind:'composer'}})).text,/用法：\/nxbridge room/);
  assert.match((await formationCommand(h.$,{args:'room',origin:{kind:'plugin'}})).text,/本人/);
  assert.match((await formationCommand(h.$,{args:'pair',origin:{kind:'plugin'}})).text,/本人/);
  assert.equal(h.calls.filter((c:any)=>c.operation==='formation-prepare').length,before,'配对码和非本人输入不准备组房间');
});

for(const args of ['room','pair'])test('组房间：本人输入 /nxbridge '+args+' 打开组房间表单并给出中文结果',async()=>{
  const plan=formationPlan([codexSlot]),h=await formationHarness(plan);
  h.response('formation-prepare',plan);
  h.nativeResult(answering((q:any)=>q.options[2].label));
  h.response('formation-commit',formationReceipt({draft_sent:false,draft_message_id:undefined,members:[{slot_id:'self',name:'甲',host:'claude',kind:'self',activation:'live'},{slot_id:'codex',name:'丁',host:'codex',kind:'new',activation:'starting'}]}));
  const result=await h.run('command.run',{command:'nxbridge',args,origin:{kind:'composer'}});
  assert.equal(result.text,'已组成房间：Claude（本窗口）、Codex（新建，启动中）。');
  assert.deepEqual(h.calls.find((c:any)=>c.operation==='formation-commit').selections,{codex:'c-bg'});
  assert.equal(h.calls.some((c:any)=>c.operation==='state'&&c.state==='needsHuman'),false,'命令不在模型轮次里');
});

test('组房间：不可用原因按后台代码译成中文，不认识的给出代码',async()=>{
  const {formationText}=await formationModule();
  const codes={waiting_rules:'还在等成员换上新规则',room_promotion_pending:'还在等之前的消息确认送达，原来的配对照常可用',inventory_unverified:'还没查清有哪些可用的会话',creation_disabled:'当前配置不允许新建后台成员',formation_unavailable:'暂时没法组房间',host_specific:'原因代码 host_specific'};
  for(const [code,text] of Object.entries(codes))assert.ok(formationText({status:'blocked',slots:[{slot_id:'agy',host:'agy',reason_code:code}]}).startsWith(`组队暂缓。Gemini 暂时加不进来（${text}）。`),code);
});

test('组队排队不重开表单，旧稿保留并如实说明后来的消息',async()=>{
  const queued=formationPlan([codexSlot],{status:'queued',reason_code:'waiting_rules',draft_pending:true});
  const h=await formationHarness(queued),{formationSend}=await formationModule();
  const first=await formationSend(h.$,{status:'formation_required',plan:queued},{interactive:true});
  assert.equal(first.success,false);assert.match(first.message,/automatically.*no user action needed.*original draft/);
  const second=await formationSend(h.$,{status:'formation_required',plan:queued,pending_draft:true},{interactive:true});
  assert.equal(second.success,false);assert.match(second.message,/latest message was not sent or queued/);
  assert.equal(h.nativeCalls.length,0);assert.deepEqual(ops(h),[]);
});

test('组队排队：新 Mod 以原生表单取消原计划，能力声明来自实际加载的页面',async()=>{
  const queued=formationPlan([codexSlot],{status:'queued',reason_code:'waiting_rules',reason_member:'Codex'});
  const h=await formationHarness(queued),{observeFormation,formationOpenCall}=await formationModule();
  const schema=h.tools.find((tool:any)=>tool.name==='choose_partner').inputSchema;
  assert.deepEqual(schema.properties.mode.enum,['form','grow']);assert.equal(schema.properties.plan_id.type,'string');
  observeFormation({capabilities:{formation:1,formation_queue:true}},true);
  try{
    h.nativeResult(answering((q:any)=>{
      assert.match(q.question,/已排队：等Codex换上新规则后自动完成，无需操作。/);
      return '取消计划';
    }));
    const result=await formationOpenCall(h.$,{plan_id:'plan'},async()=>({}),true);
    assert.match(result.result,/user cancelled/);
    assert.deepEqual(ops(h),['formation-get','formation-form','formation-cancel']);
    assert.equal(h.calls.find((call:any)=>call.operation==='formation-cancel').formation_capability,2);
  }finally{observeFormation(FORMATION_CAPS,true);}
});

for(const choice of ['保留计划','取消计划','重新核对成员'])test(`组队排队的原生表单遇到后台已经提交时返回回执：${choice}`,async()=>{
  const queued=formationPlan([codexSlot],{status:'queued',reason_code:'waiting_rules'});
  const h=await formationHarness(queued),{formationOpenCall}=await formationModule();
  const operation=choice==='保留计划'?'formation-release':'formation-cancel';
  h.nativeResult(answering(()=>choice));
  h.response(operation,{...queued,status:'committed',receipt:formationReceipt()});
  const result=await formationOpenCall(h.$,{plan_id:'plan'},async()=>({}),true);
  assert.match(result.result,/room formed/);
  assert.deepEqual(ops(h),['formation-get','formation-form',operation]);
});

test('组房间：已在房间里时只读列出成员，不弹表单也不提供换人或离开',async()=>{
  const h=await formationHarness(formationPlan([])),{formationCommand,formationOpenCall}=await formationModule();
  h.response('formation-prepare',{status:'formation_current',room_id:'room-7',members:[{name:'甲',host:'claude',kind:'self'},{name:'乙',host:'codex',kind:'attach'},{name:'丙',host:'agy',kind:'new'},{name:'丁',host:'codex'}]});
  assert.equal((await formationCommand(h.$,{args:'pair',origin:{kind:'composer'}})).text,'已在房间里：Claude（本窗口）、Codex「乙」（已打开的窗口）、Gemini（新建）、Codex「丁」。');
  assert.equal((await formationOpenCall(h.$,{tool:'mcp__nxbridge__choose_partner',tool_use_id:'t'},async()=>({}),true)).result,'already in room room-7: 甲 (claude), 乙 (codex), 丙 (gemini), 丁 (codex)');
  assert.equal(h.nativeCalls.length,0);assert.deepEqual(ops(h),['formation-prepare','formation-prepare']);
});

test('组房间：后台在 context-start 声明支持就不必试探；已知不支持时直接走旧的配对选择，不再调用组房间操作',async()=>{
  const {formationCommand,formationOpenCall,observeFormation,formationSupport}=await formationModule();
  try{
    observeFormation({capabilities:{room:true,formation:1}},true);assert.equal(formationSupport(),true);
    observeFormation({capabilities:{room:true}},false);assert.equal(formationSupport(),false);
    observeFormation({},false);assert.equal(formationSupport(),false,'非权威结果没有能力字段时不改');
    observeFormation({capabilities:{formation:1}},true);observeFormation({},true);assert.equal(formationSupport(),false,'权威结果没有能力字段 = 旧后台');
    const h=await harness();await h.run('session.start',{isInteractive:true});
    observeFormation({capabilities:{room:true}},true);
    h.response('pair-code',{status:'unpaired'});
    assert.equal((await formationCommand(h.$,{args:'pair',origin:{kind:'composer'}})).text,'已解除配对，之后再发信时会再问你。');
    assert.equal((await formationOpenCall(h.$,{tool:'mcp__nxbridge__choose_partner',tool_use_id:'t'},async()=>({}),true)).result,'unpaired');
    assert.deepEqual(ops(h),[]);
  }finally{observeFormation({capabilities:{formation:1}},true);}
});

test('组房间：之前的消息还在等组房间时，表单先说明这次的新消息没发出也没排队，结果只说之前那条，发信一律不算成功',async()=>{
  const plan=formationPlan([codexSlot]),{formationSend,formationText,formationModel}=await formationModule();
  const send=async(h:any)=>formationSend(h.$,{status:'formation_required',plan,pending_draft:true,reason_code:'formation_pending'},{interactive:true});
  const prefix='你之前有一条消息还在等组房间，这条新消息没有发出，也没有排队。选好后发出的是之前那条。';
  let h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  let result=await send(h);
  assert.equal(h.nativeCalls[0].questions[0].question,prefix+'这个房间里的 Codex 用哪个？');
  assert.equal(result.success,false);
  assert.equal(result.display,'已组成房间：Claude（本窗口）、Codex「新窗口」（已打开的窗口）、Gemini（新建，启动中）。你之前那条消息已保存，等待成员接收；这次的新消息没有发出，需要的话请再发一次。');
  assert.equal(result.message,'room formed: 甲 (claude, you), 新窗口 (codex, attached; live), 双子 (gemini, new; starting); your EARLIER pending message m1 was saved for delivery; THIS message was not sent or queued: resend it if still needed');

  h=await formationHarness(plan);let round=0;
  h.nativeResult((input:any)=>{round++;return answering((q:any)=>round===1?'没有这个':q.options[0].label)(input);});
  await send(h);assert.equal(h.nativeCalls[1].questions[0].question,prefix+'没找到「没有这个」。这个房间里的 Codex 用哪个？');
  h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  h.response('formation-commit',formationReceipt({draft_sent:false}));
  result=await send(h);
  assert.equal(result.success,false);
  assert.match(result.display,/。你之前那条消息已保存，还没有发出；这次的新消息没有发出。$/);
  assert.match(result.message,/; your EARLIER pending message m1 saved, not sent yet; THIS message was not sent or queued: resend it if still needed$/);
  h=await formationHarness(plan);h.nativeResult({result:{answers:{}}});
  result=await send(h);
  assert.equal(result.success,false);
  assert.equal(result.display,'没收到你的选择，组房间计划先留着（10 分钟内有效）。这次的新消息未发送，也未排队。可在输入框输入 /nxbridge room 重新打开。');
  assert.match(result.message,/Ask in chat.*this message was not sent or queued/);
  const suffix='; an earlier message still awaits room formation; this message was not sent or queued';
  const cases:[any,string,string][]=[
    [{status:'released'},'没收到你的选择，组房间计划先留着（10 分钟内有效）。这次的新消息未发送，也未排队。可在输入框输入 /nxbridge room 重新打开。','No choice received. Ask in chat whether to reopen this plan once with choose_partner. Only the user may pick in the form. Do not resend.'],
    [{status:'blocked',slots:[{slot_id:'agy',host:'agy',reason_code:'waiting_rules'}]},'组队暂缓。Gemini 暂时加不进来（还在等成员换上新规则），之前那条消息仍在等组房间，这次的新消息没有发出。','room formation pending: gemini unavailable (waiting_rules); report the pending condition if relevant'],
    [{status:'changed'},'你选择的时候可选的成员有了变化，这次没有组成房间，原来那条消息还保留着。要接着组队，在输入框输入 /nxbridge room。','room not formed: members changed while the form was open; user continues the original room plan via /nxbridge room; do not resend'],
    [{status:'held'},'另一个窗口正开着这次组房间的选择框，请到那边选；之前那条消息仍在等组房间，这次的新消息没有发出。','room not formed: another window has this room form open; user picks there'],
    [{status:'closed',plan_status:'expired'},'这次组房间已经结束（已过期），之前那条消息仍在等组房间，这次的新消息没有发出；再发一次会重新问你。','room not formed: plan expired; resend to be asked again'],
    [{status:'failed',error:{message:'后台出错',model_message:'backend error'},uncertain:false},'没能完成组房间：后台出错。之前那条消息仍在等组房间，这次的新消息没有发出。','room form failed: backend error; tell user'],
    [{status:'failed',error:{message:'后台超时',model_message:'backend timeout'},uncertain:true},'没能完成组房间：后台超时。结果不确定，可以用 /nxbridge 查看状态；这次的新消息没有发出。','room form failed: backend timeout; outcome uncertain; check status and do not resend while the original may still commit'],
  ];
  for(const [outcome,zh,en] of cases){
    assert.equal(formationText(outcome,{draft:true,pending:true}),zh,outcome.status);
    assert.equal(formationModel(outcome,{draft:true,pending:true}),en+suffix,outcome.status);
  }

  assert.equal(formationText({status:'changed'},{draft:true}),'你选择的时候可选的成员有了变化，这次没有组成房间，原来那条消息还保留着。要接着组队，在输入框输入 /nxbridge room。');
});

test('组房间：主动打开时计划里还有之前待发的消息，第一题前说明选好后会发出它',async()=>{
  const plan={...formationPlan([codexSlot]),pending_draft:true},h=await formationHarness(plan),{formationCommand}=await formationModule();
  h.response('formation-prepare',plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  const result=await formationCommand(h.$,{args:'pair',origin:{kind:'composer'}});
  assert.equal(h.nativeCalls[0].questions[0].question,'之前有一条消息还在等组房间，选好后会发出它。这个房间里的 Codex 用哪个？');
  assert.match(result.text,/^已组成房间：.*你的消息已保存，等待成员接收。$/);
});

test('新发信遇旧自动计划时不重放，领取时才失去候选也只归还租约',async()=>{
  const {formationSend}=await formationModule(),auto=formationPlan([]);
  for(const plan of [auto,formationPlan([codexSlot])]){
    const h=await formationHarness(auto);
    const result=await formationSend(h.$,{status:'formation_required',plan,pending_draft:true},{interactive:true});
    assert.deepEqual(ops(h),plan===auto?[]:['formation-form','formation-release']);
    assert.equal(result.success,false);assert.match(result.message,/this new message was not sent or queued/);
  }
});

test('原生选择后明确拒绝草稿时保留拒绝原因和草稿归属，不误报提交结果未知',async()=>{
  const {formationSend}=await formationModule(),plan=formationPlan([codexSlot]);
  for(const previous of [false,true]){
    const h=await formationHarness(plan);
    h.nativeResult(answering((q:any)=>q.options[0].label));
    h.error('formation-commit',{code:'formation_draft_rejected',uncertain:false,user_text:'草稿未提交。已保留成员选择。',model_message:'The draft was rejected. Selections retained.'});
    const result=await formationSend(h.$,{status:'formation_required',plan,pending_draft:previous},{interactive:true});
    assert.equal(result.success,false);assert.match(result.message,/draft was rejected/);
    assert.equal(result.display,'草稿未提交。已保留成员选择。'+(previous?'这次的新消息未发送，也未排队。':''));
    assert.equal(ops(h).at(-1),'formation-commit');
  }
});

test('明确接续无选项的旧自动计划时先刷新，读取到回执不重复提交',async()=>{
  const {formationOpenCall}=await formationModule(),plan=formationPlan([]),h=await formationHarness(plan);
  h.response('formation-refresh',{...plan,status:'committed',receipt:formationReceipt()});
  await formationOpenCall(h.$,{tool:'mcp__nxbridge__choose_partner',tool_use_id:'resume',plan_id:plan.plan_id},async()=>({}),true);
  assert.deepEqual(ops(h),['formation-get','formation-refresh']);assert.equal(h.nativeCalls.length,0);
});

test('组房间：choose_partner 的 profiles 按宿主转成 requested_profiles 交给准备，新建项显示要求的模型；没给就不带，旧选择框不用它',async()=>{
  const {formationOpenCall,requestedProfiles}=await formationModule();
  const slot={...codexSlot,requested_profile:{model:'gpt-x',effort:'xhigh',serviceTier:'fast'}},plan=formationPlan([slot]),h=await formationHarness(plan);
  const spec=h.tools.find((tool:any)=>tool.name==='choose_partner');
  assert.equal(spec.description,"open the native room-forming form for the user: per enabled member host, an existing/restorable session or a new background member; in a room already: shows members + adds missing enabled hosts (no replace/leave here; to remove a member on user request, run `nxbridge room leave --room <id> --member <id>` — ids in status); older backends: legacy partner picker. use when user asks to form a room or add members; you never pick, user does. profiles: only from user's words, per host {model?, effort?, service_tier?} for a new background member");
  assert.deepEqual(Object.keys(spec.inputSchema.properties.profiles.properties),['claude','codex','agy']);
  assert.equal(spec.inputSchema.properties.profiles.additionalProperties,false);assert.equal(spec.inputSchema.properties.profiles.properties.codex.additionalProperties,false);
  assert.match(h.tools.find((tool:any)=>tool.name==='select_partner').description,/^legacy pair picker only \(room forms commit themselves; never use for them\): commit user's explicit partner choice only/);
  h.response('formation-prepare',plan);
  h.nativeResult(answering((q:any)=>q.options[2].label));
  await formationOpenCall(h.$,{tool:'mcp__nxbridge__choose_partner',tool_use_id:'t',profiles:{codex:{model:'gpt-x',effort:'xhigh',service_tier:'fast'},agy:{effort:2}}},async()=>({}),true);
  const prepare=h.calls.filter((c:any)=>c.operation==='formation-prepare');
  assert.deepEqual(prepare[0].requested_profiles,{codex:{model:'gpt-x',effort:'xhigh',serviceTier:'fast'},agy:{effort:2}});
  assert.equal(h.nativeCalls[0].questions[0].options[2].label,'新建后台 Codex');
  assert.equal(h.nativeCalls[0].questions[0].options[2].description,'由 nxbridge 在后台新开一个 Codex（gpt-x，xhigh），看不到之前的上下文');
  await formationOpenCall(h.$,{tool:'mcp__nxbridge__choose_partner',tool_use_id:'t2'},async()=>({}),true);
  assert.equal(Object.hasOwn(h.calls.filter((c:any)=>c.operation==='formation-prepare')[1],'requested_profiles'),false);
  assert.equal(requestedProfiles({codex:{}}),undefined);

  h.error('formation-prepare',{code:'unknown_mod_operation'});h.response('pair-code',{status:'unpaired'});
  assert.equal((await formationOpenCall(h.$,{tool:'mcp__nxbridge__choose_partner',tool_use_id:'t3',profiles:{codex:{model:'gpt-x'}}},async()=>({}),true)).result,'unpaired');
  assert.equal(Object.hasOwn(h.calls.filter((c:any)=>c.operation==='pair-code').at(-1),'requested_profiles'),false);
});

test('组房间：之前的待定计划没带消息时，只说这次的新消息没发出也没排队，不提之前的消息；主动打开时不加说明',async()=>{
  const plan=formationPlan([codexSlot]),{formationSend,formationText,formationModel,formationCommand}=await formationModule();
  const send=async(h:any)=>formationSend(h.$,{status:'formation_required',plan,pending_plan:true,reason_code:'formation_pending'},{interactive:true});
  let h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  h.response('formation-commit',formationReceipt({draft_sent:false,draft_message_id:undefined}));
  let result=await send(h);
  assert.equal(h.nativeCalls[0].questions[0].question,'之前已经有一次组房间在等你选，这条新消息没有发出，也没有排队。选好后会组成房间，但不会发出任何消息。这个房间里的 Codex 用哪个？');
  assert.equal(result.success,false);
  assert.equal(result.display,'原来的组队流程已经结束，这条消息没有发出。');
  assert.equal(result.message,'original room plan was saved; original continuation closed; plan_id=plan; check its result; do not resend; this new message was not sent or queued');
  h=await formationHarness(plan);h.nativeResult({result:{answers:{}}});
  result=await send(h);
  assert.equal(result.success,false);
  assert.equal(result.display,'没收到你的选择，组房间计划先留着（10 分钟内有效）。这次的新消息未发送，也未排队。可在输入框输入 /nxbridge room 重新打开。');
  assert.match(result.message,/Ask in chat.*this message was not sent or queued/);
  const suffix='; an earlier room plan is pending; this message was not sent or queued';
  const cases:[any,string,string][]=[
    [{status:'released'},'没收到你的选择，组房间计划先留着（10 分钟内有效）。这次的新消息未发送，也未排队。可在输入框输入 /nxbridge room 重新打开。','No choice received. Ask in chat whether to reopen this plan once with choose_partner. Only the user may pick in the form. Do not resend.'],
    [{status:'blocked',slots:[{slot_id:'agy',host:'agy',reason_code:'waiting_rules'}]},'组队暂缓。Gemini 暂时加不进来（还在等成员换上新规则），这次的新消息没有发出。','room formation pending: gemini unavailable (waiting_rules); report the pending condition if relevant'],
    [{status:'changed'},'你选择的时候可选的成员有了变化，这次没有组成房间。要接着组队，在输入框输入 /nxbridge room。','room not formed: members changed while the form was open; user continues the original room plan via /nxbridge room; do not resend'],
    [{status:'held'},'另一个窗口正开着这次组房间的选择框，请到那边选；这次的新消息没有发出。','room not formed: another window has this room form open; user picks there'],
    [{status:'closed',plan_status:'cancelled'},'这次组房间已经结束（已取消），这次的新消息没有发出；再发一次会重新问你。','room not formed: plan cancelled; resend to be asked again'],
    [{status:'no_user'},'组房间需要你在选择框里选，但这里没有可交互的界面。要接着组队，在输入框输入 /nxbridge room。这次的新消息没有发出。',"room not formed: needs user's pick in a native form, no interactive user here; tell user to type /nxbridge room"],
    [{status:'failed',error:{message:'后台出错',model_message:'backend error'},uncertain:false},'没能完成组房间：后台出错。这次的新消息没有发出。','room form failed: backend error; tell user'],
    [{status:'failed',error:{message:'后台超时',model_message:'backend timeout'},uncertain:true},'没能完成组房间：后台超时。结果不确定，可以用 /nxbridge 查看状态；这次的新消息没有发出。','room form failed: backend timeout; outcome uncertain; check status and do not resend while the original may still commit'],
  ];
  for(const [outcome,zh,en] of cases){
    const text=formationText(outcome,{draft:true,pending:'plan'});
    assert.equal(text,zh,outcome.status);assert.equal(text.includes('之前'),false,outcome.status);
    assert.equal(formationModel(outcome,{draft:true,pending:'plan'}),en+suffix,outcome.status);
  }

  h=await formationHarness(plan);
  h.response('formation-prepare',{...plan,pending_plan:true});
  h.nativeResult(answering((q:any)=>q.options[0].label));
  await formationCommand(h.$,{args:'pair',origin:{kind:'composer'}});
  assert.equal(h.nativeCalls[0].questions[0].question,'这个房间里的 Codex 用哪个？');
});

test('组房间：提交时租约已被更新的表单换掉，说明选择没生效、到最新的表单里选，不放回别人的租约',async()=>{
  const plan=formationPlan([codexSlot]),{formRoom,formationText,formationModel,formationSend}=await formationModule();
  let h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  h.error('formation-commit',{code:'formation_lease_changed',message:'租约已换'});
  const outcome=await formRoom(h.$,plan,{interactive:true});
  assert.deepEqual(outcome,{status:'replaced'});
  assert.deepEqual(ops(h),['formation-form','formation-get','formation-commit']);
  assert.equal(formationText(outcome,{draft:true}),'这个组房间的选择框已经在别处重新打开，这里的选择没有生效，消息没有发出；请在最新打开的那个选择框里选。');
  assert.equal(formationModel(outcome,{draft:true}),'room form replaced by a newer one (another window or a reopen); this choice was not applied; message not sent; user picks in the newest form');
  assert.equal(formationText(outcome),'这个组房间的选择框已经在别处重新打开，这里的选择没有生效；请在最新打开的那个选择框里选。');
  h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  h.error('formation-commit',{code:'formation_lease_changed',message:'租约已换'});
  const result=await formationSend(h.$,{status:'formation_required',plan,pending_draft:true},{interactive:true});
  assert.equal(result.success,false);
  assert.equal(result.display,'这条消息没有发出，也没有存下来：之前的组队计划还没完成。要接着组队，在输入框输入 /nxbridge room。 这个组房间的选择框已经在别处重新打开，这里的选择没有生效；请在最新打开的那个选择框里选。');
  assert.match(result.message,/plan_id=plan.*this new message was not sent or queued.*room form replaced by a newer one.*user picks in the newest form/);
});

test('组房间：计划整体被挡住时不领取表单，说明原因；成员关闭也能按槽位说明',async()=>{
  const {formRoom,formationText,formationModel}=await formationModule();
  const reasons={waiting_rules:'成员还在确认协作规则',member_disabled:'有成员的 nxbridge 已关闭',formation_unavailable:'暂时没法组房间',something_new:'原因代码 something_new'};
  for(const [code,text] of Object.entries(reasons)){
    const plan=formationPlan([codexSlot],{reason_code:code}),h=await formationHarness(plan);
    const outcome=await formRoom(h.$,plan,{interactive:true});
    assert.deepEqual(outcome,{status:'blocked',plan_reason:code,slots:[]},code);
    assert.deepEqual(ops(h),[],code);assert.equal(h.nativeCalls.length,0);
    assert.equal(formationText(outcome,{draft:true}),`组队暂缓。${text}，消息没有发出。`);
    assert.equal(formationModel(outcome,{draft:true}),`room formation pending: ${code}; message not sent`+(code==='waiting_rules'?'; report the pending condition if relevant':''));
  }

  const plan=formationPlan([codexSlot]),h=await formationHarness(plan);
  h.response('formation-form',{plan_id:'plan',version:1,lease_id:'late',expires_at:NOW+600000,plan:{...plan,reason_code:'waiting_rules'}});
  assert.equal((await formRoom(h.$,plan,{interactive:true})).plan_reason,'waiting_rules');
  assert.deepEqual(ops(h),['formation-form','formation-release']);assert.equal(h.nativeCalls.length,0);
  assert.equal(formationText({status:'blocked',slots:[{slot_id:'codex',host:'codex',reason_code:'member_disabled'}]}),'组队暂缓。Codex 暂时加不进来（已在设置里关闭）。');
});

test('组房间：领取时后台说不用选，读回现状；已组成就给结果，否则按成员情况变了处理',async()=>{
  const plan=formationPlan([codexSlot]),{formRoom}=await formationModule();
  let h=await formationHarness(plan);
  h.error('formation-form',{code:'formation_choice_not_required'});
  h.response('formation-get',{...plan,status:'committed',receipt:formationReceipt()});
  let outcome=await formRoom(h.$,plan,{interactive:true});
  assert.equal(outcome.status,'committed');assert.equal(outcome.receipt.room_id,'room');
  assert.deepEqual(ops(h),['formation-form','formation-get']);assert.equal(h.nativeCalls.length,0);
  h=await formationHarness(plan);
  h.error('formation-form',{code:'formation_choice_not_required'});
  outcome=await formRoom(h.$,plan,{interactive:true});
  assert.deepEqual(outcome,{status:'changed'});assert.deepEqual(ops(h),['formation-form','formation-get']);
});

test('组房间：还没换上新规则的窗口照样可选并说明；提交时被拒就刷新后带说明重问一次，再被拒就放回租约并说明',async()=>{
  const {formationQuestions,formRoom,formationText,formationModel,formationSend}=await formationModule();
  const stale={...codexSlot,candidates:[candidate('c-stale','attach','乙',{cwd:'/w/proj',last_active_at:NOW-60_000,rules_ready:false}),...codexSlot.candidates]};
  const plan=formationPlan([stale]);
  const [q]=formationQuestions(plan,NOW);
  assert.equal(q.options[0].label,'已打开的窗口「乙」');
  assert.equal(q.options[0].description,'proj · 最近活动 1 分钟前 · 尚未确认收到协作规则');
  const notReady={code:'formation_candidate_not_ready',message:'候选未就绪',user_text:'Codex「乙」尚未换上新规则'};

  let h=await formationHarness(plan);let round=0;
  h.nativeResult((input:any)=>{round++;return answering((q:any)=>q.options[round===1?0:1].label)(input);});
  h.error('formation-commit',notReady);
  let reads=0;
  h.response('formation-get',()=>{if(++reads===1)return plan;h.error('formation-commit',undefined);return{...plan,version:2};});
  h.response('formation-form',(input:any)=>({plan_id:'plan',version:input.version,lease_id:'lease-'+input.version,expires_at:NOW+600000,plan:{...plan,version:input.version}}));
  const result=await formationSend(h.$,{status:'formation_required',plan,pending_draft:true},{interactive:true});
  assert.equal(h.nativeCalls.length,2);
  assert.equal(h.nativeCalls[1].questions[0].question,'刚才选的Codex「乙」尚未换上新规则，这次组不成房间，请换一个。你之前有一条消息还在等组房间，这条新消息没有发出，也没有排队。选好后发出的是之前那条。这个房间里的 Codex 用哪个？共有 3 个可选，下面列出最近活动的 2 个；要用别的，直接输入它的名字。');
  assert.deepEqual(h.calls.filter((c:any)=>c.operation==='formation-commit').map((c:any)=>[c.version,c.selections.codex]),[[1,'c-stale'],[2,'c-new']]);
  assert.equal(ops(h).includes('formation-refresh'),false);
  assert.equal(result.success,false);
  assert.deepEqual(h.calls.filter((c:any)=>c.operation==='formation-release').map((c:any)=>c.lease_id),['lease-1']);
  assert.match(result.display,/^已组成房间：/);

  h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  h.error('formation-commit',notReady);
  h.response('formation-refresh',{...plan,version:2});
  h.response('formation-form',(input:any)=>({plan_id:'plan',version:input.version,lease_id:'lease-'+input.version,expires_at:NOW+600000,plan:{...plan,version:input.version}}));
  const outcome=await formRoom(h.$,plan,{interactive:true});
  assert.deepEqual(outcome,{status:'not_ready',user_text:'Codex「乙」尚未换上新规则'});
  assert.deepEqual(h.calls.filter((c:any)=>c.operation==='formation-refresh').map((c:any)=>c.version),[1]);
  assert.equal(h.nativeCalls.length,2);
  assert.deepEqual(h.calls.filter((c:any)=>c.operation==='formation-release').map((c:any)=>c.lease_id),['lease-1','lease-2']);
  assert.equal(ops(h).includes('formation-cancel'),false);
  assert.equal(formationText(outcome,{draft:true}),'组队暂缓。Codex「乙」尚未换上新规则，消息没有发出。');
  assert.equal(formationModel(outcome,{draft:true}),'room not formed: a chosen session lacks current rules; message not sent; plan kept; user may pick another option');
  assert.equal(formationModel(outcome,{draft:true,pending:'draft'}),'room not formed: a chosen session lacks current rules; plan kept; user may pick another option; an earlier message still awaits room formation; this message was not sent or queued');
  assert.equal(formationText(outcome,{draft:true,pending:'draft'}),'组队暂缓。Codex「乙」尚未换上新规则，之前那条消息仍在等组房间，这次的新消息没有发出。');

  h=await formationHarness(plan);
  h.nativeResult(answering((q:any)=>q.options[0].label));
  h.error('formation-commit',notReady);h.error('formation-refresh',{code:'boom',message:'刷新失败'});
  assert.equal((await formRoom(h.$,plan,{interactive:true})).status,'not_ready');
  assert.equal(h.nativeCalls.length,1);assert.deepEqual(h.calls.filter((c:any)=>c.operation==='formation-release').map((c:any)=>c.lease_id),['lease-1']);
});

test('组房间：有槽位受阻时按槽位点名说明，忽略计划上的原因；新增槽位原因按宿主写',async()=>{
  const {formRoom,formationText}=await formationModule();
  const plan=formationPlan([codexSlot,{slot_id:'agy',host:'agy',mode:'unavailable',reason_code:'workspace_untrusted',candidates:[]}],{reason_code:'workspace_untrusted'}),h=await formationHarness(plan);
  const outcome=await formRoom(h.$,plan,{interactive:true});
  assert.deepEqual(outcome,{status:'blocked',slots:[{slot_id:'agy',host:'agy',reason_code:'workspace_untrusted'}]});
  assert.deepEqual(ops(h),[]);
  assert.match(formationText(outcome),/^组队暂缓。Gemini 暂时加不进来（这个文件夹在 Gemini 里还没设为信任）。/);
  const slot=(host:string,reason_code:string)=>formationText({status:'blocked',slots:[{slot_id:host,host,reason_code}]});
  assert.match(slot('codex','invalid_config'),/^组队暂缓。Codex 暂时加不进来（nxbridge 配置有误（可运行 nxbridge doctor 查看））。/);
  assert.match(slot('agy','host_disabled'),/^组队暂缓。Gemini 暂时加不进来（已在配置里关闭（hosts\.agy\.enabled=false））。/);
  assert.match(slot('claude','host_disabled'),/hosts\.claude\.enabled=false/);

  assert.equal((await formRoom(h.$,formationPlan([codexSlot],{reason_code:'waiting_rules'}),{interactive:true})).plan_reason,'waiting_rules');
});

test('组房间：后台抛出 formation_unavailable 时 /nxbridge pair 和 choose_partner 退回旧选择框；计划上带这个原因时只说明受阻，不退回',async()=>{
  const {formationCommand,formationOpenCall,formationSend}=await formationModule();
  let h=await harness();await h.run('session.start',{isInteractive:true});
  h.error('formation-prepare',{code:'formation_unavailable',message:'组房间服务不可用'});
  h.response('pair-code',{status:'unpaired'});
  assert.equal((await formationCommand(h.$,{args:'pair',origin:{kind:'composer'}})).text,'已解除配对，之后再发信时会再问你。');
  assert.equal((await formationOpenCall(h.$,{tool:'mcp__nxbridge__choose_partner',tool_use_id:'t'},async()=>({}),true)).result,'unpaired');

  const plan=formationPlan([codexSlot]);h=await formationHarness(plan);
  h.error('formation-form',{code:'formation_unavailable',message:'组房间服务不可用'});
  const sent=await formationSend(h.$,{status:'formation_required',plan},{interactive:true});
  assert.equal(sent.display,'这条消息已经随原来的组队计划保存，没有丢。要接着组队，在输入框输入 /nxbridge room。 后台不支持组房间。');assert.equal(h.calls.some((c:any)=>c.operation==='pair-code'),false);

  h=await formationHarness(plan);
  h.response('formation-prepare',formationPlan([codexSlot],{reason_code:'formation_unavailable'}));
  assert.match((await formationCommand(h.$,{args:'pair',origin:{kind:'composer'}})).text,/^组队暂缓。暂时没法组房间。/);
  assert.equal(h.calls.some((c:any)=>c.operation==='pair-code'),false);
});

test('后台以 host_disabled 拒绝且宿主是 Claude 时本窗口按关闭处理并说明改配置；其他宿主或没给宿主只是普通错误；成员关闭不变',async()=>{
  const control=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);
  const member='本窗口的 nxbridge 已关闭（输入 /nxbridge on 打开）',hostText='nxbridge 已在配置里对 Claude 关闭（hosts.claude.enabled=false）；改回 true 后恢复。';
  for(const host of ['codex',undefined]){
    const h=await harness();await h.run('session.start',{});
    h.error('config-model',{code:'host_disabled',...(host?{host}:{}),message:'宿主已关闭',model_message:'host disabled'});
    await assert.rejects(h.snapshot('config-model'),(error:any)=>error.code==='host_disabled'&&error.model_message==='host disabled');
    assert.equal(control.isOff(),false,String(host));assert.equal(control.OFF_TEXT,member);
  }
  const h=await harness();await h.run('session.start',{});
  h.error('config-model',{code:'host_disabled',host:'claude',message:'宿主已关闭',model_message:'host disabled'});
  await assert.rejects(h.snapshot('config-model'),(error:any)=>error.host==='claude'&&error.model_message==='host disabled');
  assert.equal(control.isOff(),true);assert.equal(control.OFF_TEXT,hostText);
  const before=h.calls.length;
  assert.deepEqual(await h.snapshot('tip-sync'),{enabled:false,disabled:true,code:'host_disabled',host:'claude'});
  assert.equal(h.calls.length,before,'关闭期间不再启动后台进程');

  h.response('status',{paired:false});await h.snapshot('status');
  assert.equal(control.isOff(),false);assert.equal(control.OFF_TEXT,member);

  h.response('status',{enabled:false,disabled:true,code:'member_disabled'});await h.snapshot('status');
  assert.equal(control.isOff(),true);assert.equal(control.OFF_TEXT,member);
  assert.deepEqual(await h.snapshot('tip-sync'),{enabled:false,disabled:true,code:'member_disabled'});
  await h.run('session.start',{});assert.equal(control.isOff(),false);
});

test('步骤 4 兼容 Claude 2.1.337+：字符串 message.content、origin.msg_id 回执令牌及启动期 room.caps 未就绪前的房间封套',async()=>{
  const h=await harness();
  const cred={id:'a'.repeat(64),secret:'b'.repeat(64)};
  h.response('control-open',{credential:cred});

  let releaseStart!:((value:unknown)=>void);
  h.response('context-start',()=>new Promise(resolve=>{releaseStart=resolve;}));
  const starting=h.run('session.start',{});
  await new Promise(r=>setTimeout(r,20));
  const rowUuid='11111111-2222-4333-8444-555555555555',tokenId='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const wire='<cross-session-message from-name="nxbridge-codex" from-mode="prompting">\n[nxbridge message_id=42e9921d from "Codex" to "Claude" topic fb42f1c6]\n正文\n</cross-session-message>';

  await h.run('session.receive',{origin:{kind:'peer'},text:wire});
  assert.equal(h.calls.some((c:any)=>c.operation==='observe'),false,'启动期房间封套在非拦截 receive 阶段不得发无回执 observe');

  const queued={type:'attachment',name:'queued_command',role:'user',content:wire};
  await h.run('session.append',{door:'delivery',origin:{kind:'peer'},uuid:rowUuid,message:queued},()=>({
    uuid:rowUuid,origin:{kind:'peer',msg_id:tokenId},message:queued,
  }));
  const folded={type:'user',role:'user',content:wire};
  await h.run('session.append',{door:'queue',origin:{kind:'engine'},uuid:rowUuid,message:folded},()=>({
    uuid:rowUuid,message:folded,
  }));
  assert.equal(h.calls.some((c:any)=>c.operation==='observe'),false,'排队附件及其引擎投影都不能抢在实际请求前结算');

  await h.run('session.append',{origin:{kind:'peer'},uuid:rowUuid},()=>({
    uuid:rowUuid,
    origin:{kind:'peer',msg_id:tokenId},
    message:{role:'user',content:`Another Claude session sent a message:\n${wire}\n`},
  }));
  const obs=h.calls.find((c:any)=>c.operation==='observe');
  assert.ok(obs,'字符串 content 的房间追加必须触发 observe');
  assert.equal(obs.state,'contextObserved');
  assert.equal(obs.message_id,'42e9921d');
  assert.equal(obs.item_id,rowUuid);
  assert.equal(obs.receipt_token,tokenId);
  assert.deepEqual(obs.read_credential,cred,'启动期房间封套必须附带 read_credential');
  releaseStart({registered:true,owner:'user',...ROOM_CAPS});
  await starting;
});
