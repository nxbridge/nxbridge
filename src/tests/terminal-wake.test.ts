import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { temporary } from './support/temporary.js';
import {HEALTH_WAKE_NOTICE} from '../types.js';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {Takeovers} from '../broker/recovery/takeover.js';

const recipients=[['embedded','后台'],['websocket','后台'],['unix','后台'],['websocket','用户窗口'],['websocket','接管窗口']] as const;
for(const [mode,recipient] of recipients)test(`${mode}：Claude 终态失败，Codex ${recipient}${recipient==='后台'?'被唤醒':'正常取件'}且只消费一次`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});const f=fixture(t),input=registration('codex','terminal-'+mode);
  input.endpoint={...input.endpoint,mode:mode==='embedded'?'embedded':'app-server',address:mode==='unix'?'unix://terminal-test':mode==='websocket'?'ws://terminal-test':'',configHome:temporary(t)};
  const initial=f.store.register(input),x=recipient==='用户窗口'?initial:f.store.updatePeer(initial.id,{owner:'nxbridge'});
  const wake=recipient==='后台',pair=f.store.pair(f.c.id,x.id);
  if(recipient==='接管窗口'){
    const takeovers=new Takeovers(f.store),lease=takeovers.begin(x,f.store.endpoint(x.id));
    takeovers.claim(x.id,lease.id,{pid:process.pid,procStart:'接管窗口代次'});
  }
  const failed={turnId:'failed-turn',state:'failed' as const,completion:'failed',lastProgressAt:Date.now(),lastEventAt:Date.now(),tools:[],error:'模型重试已经耗尽'};
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeHealth:failed});
  let queued=0;(f.broker as any).wakeSignals={signal:async()=>{queued++;return null;},consumed:()=>{}};
  (f.broker as any).runtimeHealth.refreshNoticeConditions(pair,'terminal-test');
  assert.equal(f.broker.deliveryHealth.peek(pair.id,x.id).some(n=>n.kind?.endsWith(':turn_failed')),false,'给原生新轮次和正常投递保留稳定期');
  t.mock.timers.tick(31000);(f.broker as any).runtimeHealth.refreshNoticeConditions(pair,'terminal-test');
  const notice=f.broker.deliveryHealth.peek(pair.id,x.id).find(n=>n.kind?.endsWith(':turn_failed'))!;
  assert.ok(notice);assert.equal(notice.tier,wake?4:3);assert.equal(notice.wake,wake);
  await(f.broker as any).runtimeHealth.checkDeliveryHealth();
  assert.equal(queued+f.codex.woken.length,wake?1:0);
  const binding=f.store.bindings.current(x.id),actor={host:'codex' as const,sessionId:x.sessionId!,callId:'notice-pickup',...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  if(mode==='unix'){
    assert.match(f.codex.injectedNotices[0]!.body,/failed-turn/);
  }else{
    const pickup=mode==='embedded'?await f.broker.dispatch('hook',{session_id:x.sessionId,actor,hook_event_name:'UserPromptSubmit',prompt:HEALTH_WAKE_NOTICE}):await f.broker.dispatch('receive',actor);
    assert.match(JSON.stringify(pickup),/failed-turn/);
    if(mode==='embedded')assert.match((pickup as any).hookSpecificOutput.additionalContext,/source=pair_anomaly/);
    else{
      const receipt={content:[{type:'text',text:JSON.stringify(pickup)}]};
      await f.broker.dispatch('hook',{session_id:x.sessionId,actor:{...actor,callId:'receipt'},hook_event_name:'PostToolUse',tool_name:'claude.receive_messages',tool_response:receipt});
    }
    await f.broker.dispatch('hook',{session_id:x.sessionId,actor,hook_event_name:'Stop'});
  }
  const recorded=f.store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(pair.id,x.id))!.notices.find(n=>n.id===notice.id)!;
  assert.equal(recorded.admitted,true);assert.equal(f.broker.deliveryHealth.get(pair.id,x.id,notice.id),undefined);
  assert.equal(f.broker.deliveryHealth.due(pair.id,x.id),false);
  assert.equal(f.store.peer(x.id).state,'ready','验证去重前收件方已经空闲，不能靠忙碌门槛阻止重复唤醒');
  t.mock.timers.tick(600001);(f.broker as any).runtimeHealth.refreshNoticeConditions(pair,'terminal-repeat');await(f.broker as any).runtimeHealth.checkDeliveryHealth();
  assert.equal(queued+f.codex.woken.length,wake?1:0,'同一失败即使跨过同类限频也不会再次唤醒');
  const repeated=await f.broker.dispatch('receive',{...actor,callId:'notice-repeat'});
  assert.doesNotMatch(JSON.stringify(repeated),/failed-turn/);
  assert.equal(f.store.messages().length,0,'系统事实不写入搭档发信账本');
});
