import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {AGY_PROVIDER_REVIEW,providerPauseFor} from '../broker/rooms/agy-provider-state.js';
import type {AgyRoomPorts} from '../broker/rooms/agy-runtime.js';
import type {AgyOpenInput,AgyOpenResult,AgyPromptInput,AgyPromptReceipt,AgyRoute} from '../hosts/agy/contracts.js';
import {pinAgyTranscriptRoot} from '../hosts/agy/hook-bundle.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {classifyAgyProviderError} from '../hosts/agy/stdio.js';
import {fixture,restartFixture,until} from './support/agy-field.js';
import {modelTraces} from './support/model-traces.js';
import {temporaryAlias} from './support/temporary.js';

type View={attempts:number;delayMs:number;first:string;second:string;hints:number;prompts:number};
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));


for(const [name,trace] of modelTraces<View>('agyProviderRecovery'))test('Gemini 服务恢复回放 '+name,async t=>{
  const f=fixture(t),{adapter,runtime,room,store,target,broker,home}=f,id=target.id;
  const scope={memberId:id,roomId:room.id,membershipId:store.rooms.membership(room.id,id)!.id};
  const sessionId='saved-field-session',generation='provider-generation',route={...scope,sessionId,generation};
  const original={version:1 as const,scope,generation,cwd:home,sessionId,executable:process.execPath,ownerMode:'acp' as const,
    phase:'closed' as const,process:{pid:2_000_000_000,startedAt:'1'}};
  const records=new AgyRuntimeRecords(home),transcriptRoot=pinAgyTranscriptRoot(temporaryAlias(t));
  const port=runtime as unknown as {ports:AgyRoomPorts;jobs:Map<string,Promise<void>>};
  const job=()=>port.jobs.get(room.id),ledger=broker.providerPauses.ledger;
  const slot:{answer?:(receipt:AgyPromptReceipt)=>void}={},prompts:AgyPromptInput[]=[];
  let now=1_800_000_000_000;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(broker,'pump',async()=>{});
  t.mock.method(port.ports,'wake',()=>{});
  port.ports.prepareProfile=async()=>{};
  t.mock.method(adapter,'ownedProcess',()=>({...original.process,executable:process.execPath,contained:true}));
  t.mock.method(adapter,'reconnectReady',()=>true);
  t.mock.method(adapter,'needsReplacement',()=>false);
  t.mock.method(adapter,'contextRecoveryNeeded',()=>undefined);
  t.mock.method(adapter,'activateOwned',()=>{});
  t.mock.method(adapter,'turnProgress',()=>undefined);
  t.mock.method(adapter,'compactIdle',async()=>undefined);
  t.mock.method(adapter,'disconnectOwned',async(current:AgyRoute)=>{
    await runtime.events.generationClosed?.({...current,ownerMode:'acp',process:original.process});
  });
  t.mock.method(adapter,'openOwned',async(input:AgyOpenInput):Promise<AgyOpenResult>=>{
    input.authorize?.();
    assert.equal(input.intent,'resume');assert.equal(input.expectedSessionId,sessionId);
    records.set({...original,phase:'ready'});
    return{route,state:'ready',permission:'bypass',transcriptRoot,
      capabilities:{protocolVersion:1,images:false,loadSession:true,resumeSession:true,closeSession:true}};
  });
  t.mock.method(adapter,'sendOwned',async(current:AgyRoute,input:AgyPromptInput)=>{
    assert.equal(await input.beforeSubmit(),true);
    prompts.push(input);
    runtime.events.stateChanged!(current,'busy');
    const receipt=await new Promise<AgyPromptReceipt>(resolve=>{slot.answer=resolve;});
    await input.receipt(receipt);
    runtime.events.stateChanged!(current,'ready');
    return receipt;
  });
  records.set(original);
  store.updatePeer(id,{sessionId});
  now++;
  const first=f.send();
  let second:ReturnType<typeof f.send>|undefined;
  const poll=async()=>{
    runtime.poll();
    const limit=performance.now()+3000;
    while(job()&&!slot.answer&&performance.now()<limit)await tick();
    assert.ok(!job()||slot.answer,'未能提交原生请求');
  };
  const finish=async(receipt:AgyPromptReceipt)=>{
    assert.ok(slot.answer,'不存在等待回执的原生请求');
    slot.answer(receipt);delete slot.answer;await job();
  };
  try{
    for(const [i,{event,state}] of trace.entries()){
      const why=name+' #'+i+' '+event;
      if(event==='start'||event==='poll')await poll();
      else if(event==='before'||event==='due')now=ledger.member(id)!.resumeAt!-(event==='before'?1:0);
      else if(event==='preparationDue'){
        const status=runtime.status(room.id);
        assert.ok(status?.preparation&&status.providerReviewPending&&status.nextAt&&status.nextAt>now,why);
        now=status.nextAt;
      }
      else if(event==='tick')now++;
      else if(event==='paused'||event==='ready')store.rooms.setPaused(room.id,event==='paused');
      else if(event==='off'){store.updatePeer(id,{enabled:false});await poll();}
      else if(event==='enqueue')second=f.send();
      else if(event==='legacy'){
        const key='agyRoomStatus:'+id;
        store.setSetting(key,{...store.setting<Record<string,unknown>>(key),providerReview:undefined});
        ledger.setMember(id,{...ledger.member(id)!,resumeAt:undefined});
      }else if(event==='success')await finish({state:'observed',stopReason:'end_turn',producedOutput:true});
      else if(event==='unknown')await finish({state:'unknown',code:'agy_unconfirmed',retryReady:true});
      else if(event==='notSent')await finish({state:'not_submitted',code:'agy_not_received'});
      else{
        assert.ok(['permission','timeout','partial','partial503','verified503','retry503','partial404'].includes(event),why);
        if(event==='verified503'){
          const dir=path.join(transcriptRoot.rawRoot,'brain',sessionId,'.system_generated','logs');
          mkdirSync(dir,{recursive:true});
          const content=prompts.at(-1)!.content.map(block=>block.type==='text'?block.text:'').join('\n');
          writeFileSync(path.join(dir,'transcript.jsonl'),JSON.stringify({step_index:1,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content})+'\n');
        }
        const code=event==='permission'?'agy_permission_denied':'agy_provider_error';
        const httpStatus=event==='permission'?403:event==='timeout'?504:event==='partial'?undefined:event==='partial404'?404:503;
        await finish({state:'unknown',code,retryReady:true,producedOutput:event.startsWith('partial'),
          providerError:{code,httpStatus}});
      }
      const pause=ledger.member(id);
      const actual:View={attempts:pause?.attempts??0,delayMs:pause?pause.resumeAt===undefined?-1:pause.resumeAt-pause.observedAt:0,
        first:store.rooms.deliveryFor(first.id,id)!.state,second:second?store.rooms.deliveryFor(second.id,id)!.state:'',
        prompts:prompts.length,hints:prompts.filter(prompt=>JSON.stringify(prompt.content).includes(AGY_PROVIDER_REVIEW)).length};
      assert.deepEqual(actual,state,why);
      assert.equal(store.rooms.deliveryFor(first.id,id)!.attempts,1,why);
    }
    for(const prompt of prompts.slice(1)){
      assert.doesNotMatch(JSON.stringify(prompt.content),/任务 1/);
      if(!second||!prompt.origin){
        assert.equal(prompt.noticeOnly,true);assert.equal(prompt.origin,undefined);
        assert.doesNotMatch(JSON.stringify(prompt.content),/prompt_batch/);
      }else assert.equal(prompt.origin.messageId,second.id);
    }
  }finally{
    if(slot.answer)await finish({state:'unknown',code:'agy_disconnected'});
  }
});

test('Gemini 就绪空闲时巡检不读取重连记录或生成展示进度，查看状态仍取实时进度',async t=>{
  const f=fixture(t);
  await f.start();
  await until(()=>f.runtime.handoffReady());
  t.mock.method(f.broker,'pump',async()=>{});
  const session=t.mock.method(f.adapter,'ownedSession'),progress=t.mock.method(f.adapter,'turnProgress');
  f.runtime.poll();
  assert.equal(session.mock.callCount(),0);
  assert.equal(progress.mock.callCount(),0);
  assert.equal(f.status().state,'ready');
  assert.equal(progress.mock.callCount(),1);
});

test('Gemini 迟到的工具终态不能证明新轮次送达或触发核对，单帧新调用仍可核对',async t=>{
  const f=fixture(t,'tool-only'),delivery=(id:string)=>f.store.rooms.deliveryFor(id,f.target.id)!;
  const first=await f.start();
  assert.equal(delivery(first.id).state,'contextObserved');
  f.setMode('late-tool-no-output');
  const empty=await f.start();
  assert.equal(delivery(empty.id).state,'unknown');
  assert.equal(delivery(empty.id).error,'agy_turn_no_output');

  f.setMode('late-tool-503');
  const late=await f.start();
  assert.equal(delivery(late.id).state,'unknown');
  assert.equal(f.status().turnFailure?.httpStatus,503);
  assert.equal(f.status().turnFailure?.partial,false);
  assert.equal(f.status().providerReviewPending,undefined);
  f.setMode('fresh-tool-503');f.due();
  const fresh=await f.start();
  assert.equal(delivery(fresh.id).state,'unknown');
  assert.equal(f.status().turnFailure?.partial,true);
  assert.equal(f.status().providerReviewPending,true);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,4);
});

test('Gemini 无新来信时核对原会话，核对本身再遇服务错误后跨重启继续退避',async t=>{
  const f=fixture(t,'partial-error',true),first=await f.start();
  await until(()=>f.runtime.handoffReady());
  const original=f.store.rooms.deliveryFor(first.id,f.target.id),sid=f.store.peer(f.target.id).sessionId;
  const prompts=()=>f.messages().filter(row=>row.method==='session/prompt');
  assert.equal(original?.state,'contextObserved');
  assert.equal(f.status().providerReviewPending,true);
  f.setMode('proof-error');f.due();await f.broker.pump();
  await until(()=>f.status().providerPause?.attempts===2&&f.runtime.handoffReady());
  const pause=f.status().providerPause!;
  assert.equal(pause.resumeAt,pause.observedAt+300000);
  assert.equal(f.status().providerReviewPending,true);
  assert.equal(f.status().turnFailure?.partial,false);
  f.setMode('ok');
  const {runtime,broker}=await restartFixture(t,f),status=()=>runtime.status(f.room.id)!;
  await broker.pump();
  assert.deepEqual(status().providerPause,pause);
  assert.equal(prompts().length,2);
  f.due();await broker.pump();
  await until(()=>!status().providerPause&&runtime.handoffReady());
  assert.equal(status().providerReviewPending,undefined);
  assert.equal(f.store.peer(f.target.id).sessionId,sid);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  assert.equal(prompts().length,3);
  for(const {params} of prompts().slice(1)){
    assert.equal(params.sessionId,sid);
    const content=JSON.stringify(params.prompt);
    assert.ok(content.includes(AGY_PROVIDER_REVIEW));
    assert.doesNotMatch(content,/任务 1|prompt_batch/);
  }
  assert.deepEqual(f.store.rooms.deliveryFor(first.id,f.target.id),original);
});

test('Gemini 明确未提交时退回核对资格并等待，准备中到达的任务优先合批',async t=>{
  const f=fixture(t,'partial-error'),first=await f.start();
  await until(()=>f.runtime.handoffReady());
  const send=f.adapter.sendOwned.bind(f.adapter);
  let attempts=0,newMessage:ReturnType<typeof f.send>|undefined;
  t.mock.method(f.adapter,'sendOwned',async(route:AgyRoute,input:AgyPromptInput)=>{
    if(++attempts===1){
      assert.equal(await input.beforeSubmit(),true);
      const rejected={state:'not_submitted' as const,code:'agy_not_received'};
      await input.receipt(rejected);
      return rejected;
    }
    if(attempts===2)newMessage=f.send();
    return send(route,input);
  });
  f.setMode('ok');f.due();await f.broker.pump();await until(()=>attempts===1&&f.runtime.handoffReady());
  assert.ok(f.status().nextAt!>Date.now());
  assert.equal(f.status().providerReviewPending,true);
  await f.broker.pump();assert.equal(attempts,1);
  f.due();await f.broker.pump();await until(()=>!!newMessage&&f.runtime.handoffReady());
  await f.broker.pump();
  await until(()=>f.store.rooms.deliveryFor(newMessage!.id,f.target.id)?.state==='contextObserved');
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
  const prompts=f.messages().filter(row=>row.method==='session/prompt');
  assert.equal(prompts.length,2);
  const body=JSON.stringify(prompts[1]!.params.prompt);
  assert.ok(body.includes(AGY_PROVIDER_REVIEW));assert.match(body,/任务 2/);assert.doesNotMatch(body,/任务 1/);
});

test('Gemini 停用后不自动恢复，交给用户后旧提示不会在同一会话再次触发',async t=>{
  const f=fixture(t,'partial-error'),first=await f.start();
  await until(()=>f.runtime.handoffReady());
  const key='takeover:'+f.target.id;
  f.store.setSetting(key,{peerId:f.target.id,sessionId:f.store.peer(f.target.id).sessionId});
  f.runtime.poll();
  f.store.deleteSetting(key);f.due();f.runtime.poll();
  assert.equal(f.status().providerReviewPending,undefined);
  f.store.updatePeer(f.target.id,{enabled:false});f.runtime.poll();
  await until(()=>f.runtime.handoffReady());
  assert.equal(f.store.peer(f.target.id).enabled,false);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.equal(f.store.rooms.deliveryFor(first.id,f.target.id)?.attempts,1);
});

test('Gemini 原生日志的状态名和 HTTP 拒绝保留硬失败，未知正文不作为结构化状态透出',()=>{
  for(const [message,code,kind] of [
    ['PERMISSION_DENIED','agy_permission_denied','provider_error'],
    ['HTTP 403 Forbidden','agy_permission_denied','provider_error'],
    ['INVALID_ARGUMENT','agy_provider_error','provider_error'],
    ['HTTP/1.1 400 Bad Request','agy_provider_error','provider_error'],
    ['RESOURCE_EXHAUSTED','agy_quota','quota'],
    ['INSUFFICIENT_QUOTA: private details','agy_spend_cap','spend_cap'],
    ['MODEL_NOT_FOUND','agy_model_not_found','model_unavailable'],
  ] as const){
    const cause=classifyAgyProviderError({message});
    assert.equal(cause?.code,code,message);
    assert.doesNotMatch(JSON.stringify(cause),/private details/);
    const pause=providerPauseFor({...cause!,partial:true,phase:'turn',at:100},'current');
    assert.equal(pause?.kind,kind,message);assert.equal(pause?.resumeAt,undefined,message);
  }
  assert.equal(classifyAgyProviderError({message:'unrelated text HTTP 403 Forbidden'}),undefined);
  assert.equal(classifyAgyProviderError({message:'HTTP 503 Service Unavailable'})?.httpStatus,503);
});

for(const change of ['member','session','host'] as const)
test('Gemini 两次巡检间撤销并恢复同名会话不能复活旧核对提示 '+change,async t=>{
  const f=fixture(t,'partial-error'),first=await f.start(),id=f.target.id;
  await until(()=>f.runtime.handoffReady());
  assert.equal(f.status().providerReviewPending,true);
  const at=Date.now(),clock=t.mock.method(Date,'now',()=>at);
  f.runtime.drain(true);
  try{
    if(change==='member'){
      f.store.updatePeer(id,{enabled:false});f.store.updatePeer(id,{enabled:true});
    }else if(change==='session'){
      const sid=f.store.peer(id).sessionId;
      f.store.updatePeer(id,{sessionId:'other'});f.store.updatePeer(id,{sessionId:sid});
    }else{
      const enabled=f.config.enabledHosts;
      f.config.enabledHosts={...enabled,agy:false};f.runtime.launchInputsChanged();
      f.config.enabledHosts=enabled;f.runtime.launchInputsChanged();
    }
    assert.equal(f.status().providerReviewPending,undefined);
    if(change==='member')f.runtime.resumeDelivery(id);
    assert.equal(f.status().providerReviewPending,undefined);
  }finally{clock.mock.restore();f.runtime.drain(false);}
  f.setMode('ok');f.due();f.runtime.poll();await until(()=>f.runtime.handoffReady());
  f.runtime.poll();await until(()=>f.runtime.handoffReady());
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.equal(f.store.rooms.deliveryFor(first.id,id)?.attempts,1);
});

test('Gemini 发出请求后同毫秒停启，原回执只结算历史，不能新建核对资格',async t=>{
  const f=fixture(t),id=f.target.id;
  t.mock.method(f.adapter,'sendOwned',async(route:AgyRoute,input:AgyPromptInput)=>{
    const at=Date.now(),clock=t.mock.method(Date,'now',()=>at);
    try{
      assert.equal(await input.beforeSubmit(),true);
      f.runtime.events.stateChanged!(route,'busy');
      f.store.updatePeer(id,{enabled:false});f.store.updatePeer(id,{enabled:true});
      const receipt:AgyPromptReceipt={state:'unknown',code:'agy_provider_error',producedOutput:true,
        providerError:{code:'agy_provider_error',httpStatus:503},retryReady:true};
      await input.receipt(receipt);
      f.runtime.events.stateChanged!(route,'ready');
      return receipt;
    }finally{clock.mock.restore();}
  });
  const first=await f.start();
  assert.equal(f.store.rooms.deliveryFor(first.id,id)?.state,'unknown');
  assert.equal(f.status().providerReviewPending,undefined);
  assert.equal(f.status().providerPause,undefined);
});

for(const mode of ['error','no-output','proof-error','ok'])
test('Gemini 停用期间收到原生结束回执，只按本轮证据结算原件 '+mode,async t=>{
  const f=fixture(t,mode),id=f.target.id,send=f.adapter.sendOwned.bind(f.adapter);
  t.mock.method(f.broker,'pump',async()=>{});
  const compact=t.mock.method(f.adapter,'compactIdle',async()=>undefined);
  const {ports}=f.runtime as unknown as {ports:AgyRoomPorts};
  let completed=0,finished=false;
  ports.completed=()=>{completed++;};
  t.mock.method(f.adapter,'sendOwned',(route:AgyRoute,input:AgyPromptInput)=>send(route,{...input,receipt:async receipt=>{
    if(receipt.state!=='observed')return input.receipt(receipt);
    f.store.updatePeer(id,{enabled:false});

    const pending=input.receipt(receipt),duringRead=mode==='error'||mode==='ok';
    if(duringRead)f.store.updatePeer(id,{enabled:true});
    await pending;
    if(!duringRead)f.store.updatePeer(id,{enabled:true});
    finished=true;
  }}));
  const message=f.send();
  f.runtime.poll();await until(()=>finished&&f.runtime.handoffReady());
  const copy=f.store.rooms.deliveryFor(message.id,id)!;
  assert.equal(copy.state,mode==='ok'||mode==='proof-error'?'contextObserved':'unknown');
  if(mode==='error'||mode==='no-output')assert.equal(copy.error,mode==='error'?'agy_provider_error':'agy_turn_no_output');
  assert.equal(copy.attempts,1);
  assert.equal(completed,mode==='ok'?1:0);assert.equal(compact.mock.calls.length,0);
  assert.equal(f.status().providerPause,undefined);assert.equal(f.status().providerReviewPending,undefined);
});

test('Gemini 临时暂停到期时即使没有新原件也恢复就绪并提交已排队的提醒',async t=>{
  const f=fixture(t,'provider503'),id=f.target.id,first=await f.start();
  await until(()=>f.runtime.handoffReady());
  t.mock.method(f.broker,'pump',async()=>{});
  const {ports}=f.runtime as unknown as {ports:AgyRoomPorts};
  let admitted=false,outcome:string|undefined;
  ports.wakeNotice=(peer,_limit,admit)=>{
    if(admitted)return;
    assert.equal(peer.state,'ready');
    admitted=admit;
    return{id:'group-health:waiting',message:'到期提醒',wake:true,state:'pending'};
  };
  ports.workNoticeOutcome=(_peer,_id,state)=>{outcome=state;};
  f.runtime.poll();
  assert.equal(f.store.peer(id).state,'unknown');assert.equal(admitted,false);
  f.setMode('ok');f.due();
  assert.equal(f.status().state,'ready');
  f.runtime.poll();await until(()=>!!outcome&&f.runtime.handoffReady());
  assert.equal(outcome,'submitted');assert.equal(f.store.peer(id).state,'ready');
  assert.equal(f.status().providerPause?.attempts,1);
  const prompts=f.messages().filter(row=>row.method==='session/prompt');
  assert.equal(prompts.length,2);
  assert.match(JSON.stringify(prompts[1]!.params.prompt),/到期提醒/);
  assert.doesNotMatch(JSON.stringify(prompts[1]!.params.prompt),/任务 1|prompt_batch/);
  assert.equal(f.store.rooms.deliveryFor(first.id,id)?.attempts,1);
});

test('Gemini 离线接管在两次巡检之间归还，旧会话核对资格不可恢复',async t=>{
  const f=fixture(t,'partial-error',true),id=f.target.id,first=await f.start();
  await until(()=>f.runtime.handoffReady());
  const route={roomId:f.room.id,memberId:id,membershipId:f.store.rooms.membership(f.room.id,id)!.id,
    sessionId:f.store.peer(id).sessionId!,generation:f.store.endpoint(id)!.epoch};
  const {runtime,broker}=await restartFixture(t,f);
  t.mock.method(broker,'pump',async()=>{});
  assert.equal(runtime.status(f.room.id)?.providerReviewPending,true);
  const key='takeover:'+id;
  f.store.setSetting(key,{peerId:id,sessionId:route.sessionId});
  await runtime.closeForTakeover(route,false,()=>{});
  f.store.deleteSetting(key);
  assert.equal(runtime.status(f.room.id)?.providerReviewPending,undefined);
  f.setMode('ok');f.due();runtime.poll();
  await (runtime as unknown as {jobs:Map<string,Promise<void>>}).jobs.get(f.room.id);
  assert.equal(f.messages().filter(row=>row.method==='session/prompt').length,1);
  assert.equal(f.store.rooms.deliveryFor(first.id,id)?.attempts,1);
});

test('Gemini 准备新原件时出现待答申请，合批核对也须在提交前停下',async t=>{
  const f=fixture(t,'partial-error'),id=f.target.id;
  await f.start();await until(()=>f.runtime.handoffReady());
  t.mock.method(f.broker,'pump',async()=>{});
  const next=f.send(),send=f.adapter.sendOwned.bind(f.adapter);
  let calls=0;
  t.mock.method(f.adapter,'sendOwned',async(route:AgyRoute,input:AgyPromptInput)=>{
    if(++calls===1)f.store.saveQuestion({id:'approval',pairId:f.room.id,from:id,to:id,userOnly:true,format:'agy',actorKey:'pending',
      status:'awaiting_user',createdAt:Date.now(),expiresAt:Date.now()+600000,messageId:'',items:[],original:[]});
    return send(route,input);
  });
  f.setMode('ok');f.due();f.runtime.poll();await until(()=>f.runtime.handoffReady());
  f.runtime.poll();await until(()=>f.runtime.handoffReady());
  assert.equal(calls,1);assert.equal(f.store.rooms.deliveryFor(next.id,id)?.state,'accepted');
  assert.equal(f.status().providerReviewPending,true);
  f.store.saveQuestion({...f.store.question('approval'),status:'cancelled'});
  f.runtime.poll();await until(()=>f.runtime.handoffReady());
  assert.equal(f.store.rooms.deliveryFor(next.id,id)?.state,'contextObserved');
  assert.ok(JSON.stringify(f.messages().filter(row=>row.method==='session/prompt').at(-1)?.params.prompt).includes(AGY_PROVIDER_REVIEW));
});

test('Gemini 等待回答的新问题仍能送达，旧工作的核对另待问题结清',async t=>{
  const f=fixture(t,'partial-error'),id=f.target.id;
  await f.start();await until(()=>f.runtime.handoffReady());
  t.mock.method(f.broker,'pump',async()=>{});
  const next=f.send();
  f.store.saveQuestion({id:'inbound',pairId:f.room.id,from:f.sender.id,to:id,format:'codex',actorKey:'question',
    status:'pending',createdAt:Date.now(),expiresAt:Date.now()+600000,messageId:next.id,items:[],original:[]});
  f.setMode('ok');f.due();f.runtime.poll();await until(()=>f.runtime.handoffReady());
  const prompts=()=>f.messages().filter(row=>row.method==='session/prompt');
  assert.equal(f.store.rooms.deliveryFor(next.id,id)?.state,'contextObserved');
  assert.equal(f.status().providerReviewPending,true);
  assert.ok(!JSON.stringify(prompts()[1]!.params.prompt).includes(AGY_PROVIDER_REVIEW));
  f.store.saveQuestion({...f.store.question('inbound'),status:'answered'});
  f.runtime.poll();await until(()=>f.runtime.handoffReady());
  assert.equal(prompts().length,3);
  assert.ok(JSON.stringify(prompts()[2]!.params.prompt).includes(AGY_PROVIDER_REVIEW));
});
