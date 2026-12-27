import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {projectStatus} from '../broker/health/status-projection.js';
import type {AgyRoomPorts,AgyRoomStatus,Live} from '../broker/rooms/agy-runtime.js';
import type {AgyTurnFailure} from '../broker/rooms/agy-provider-state.js';
import type {AgyOpenInput,AgyOpenResult,AgyPromptInput,AgyPromptReceipt,AgyRoute} from '../hosts/agy/contracts.js';
import {selectAgy,type AgyLaunch} from '../hosts/agy/launch.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {pinAgyTranscriptRoot} from '../hosts/agy/hook-bundle.js';
import {AgyRpcError} from '../hosts/agy/stdio.js';
import {BridgeError} from '../shared/errors.js';
import {LaunchEntryError} from '../shared/launch-entry.js';
import {formationActivationKey} from '../storage/settings.js';
import {fixture} from './support/agy-field.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryAlias} from './support/temporary.js';

interface View {
  status:string;code:string;problem:string;owner:string;visible:boolean;retry:boolean;incident:boolean;
  first:string;second:string;notice:string;secondNotice:string;prompts:number;checks:number;since:number;
  phase:string;spent:boolean;probe:string;
}

const elapsed:Record<string,number>={ms:1,fiveSec:5000,minute:60000,before:299999,quiet:300000,slow:900000};
const login=()=>new AgyRpcError(-32000,{authMethods:[{id:'oauth'}]});
const unavailable=()=>new BridgeError('agy_unavailable','隔离入口不可用');
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
const base=1_800_000_000_000;
const sessionId='saved-field-session';


for(const [name,trace] of modelTraces<View>('agyRuntime'))test('Gemini 房间生产回放 '+name,async t=>{
  const initial=trace[0]!.event,f=fixture(t,'ok',false,initial.startsWith('claude')?'claude':'codex');
  const {room,target,store,runtime,adapter,broker,home}=f,id=target.id,key='agyRoomStatus:'+id;
  const scope={memberId:id,roomId:room.id,membershipId:store.rooms.membership(room.id,id)!.id};
  const record=new AgyRuntimeRecords(home),ledger=broker.providerPauses.ledger;
  const port=runtime as unknown as {
    ports:AgyRoomPorts;live:Map<string,Live>;jobs:Map<string,Promise<void>>;
    find(member:typeof scope):unknown;selectLaunch():AgyLaunch;
    failed(member:unknown,code:string,state:'offline',recovery:undefined,failure:AgyTurnFailure):void;
    setStatus(member:unknown,state:AgyRoomStatus['state'],extra?:Partial<AgyRoomStatus>):void;
    jobFailed(member:unknown,error:unknown,expected?:Live):void;
  };
  const current=()=>port.find(scope),job=()=>port.jobs.get(room.id);
  const status=f.status,stored=()=>store.setting<AgyRoomStatus>(key)!;
  const original={version:1 as const,scope,generation:'original',cwd:home,executable:process.execPath,ownerMode:'acp' as const,
    phase:'closed' as const,process:{pid:2_000_000_000,startedAt:'1'}};
  let now=base,gens=0,prompts=0,checks=0,probe='',fault='',signedIn=true,installed=true;
  let launching=false,openingReject:((reason:unknown)=>void)|undefined;
  let prompt:AgyPromptInput|undefined,submit:(()=>void)|undefined,answer:((receipt:AgyPromptReceipt)=>void)|undefined;
  const messages:ReturnType<typeof f.send>[]=[];
  const deliveries=(index:number)=>messages[index]&&store.rooms.deliveryFor(messages[index]!.id,id);
  const noticeId=(index:number)=>'agy:'+messages[index]?.id+':'+scope.membershipId+':1';

  const submitted=new Set<string>();
  const notice=(index:number)=>messages[index]&&broker.deliveryHealth.currentNoticeState(room.id,messages[index]!.senderId,noticeId(index))||
    (submitted.has(noticeId(index))?'submitted':'');
  const secondary=store.register(registration(f.sender.host==='codex'?'claude':'codex','other',{cwd:home}));
  store.rooms.join(room.id,secondary.id);
  t.mock.method(Date,'now',()=>now);

  t.mock.method(broker,'pump',async()=>{});
  t.mock.method(port.ports,'wake',()=>{});
  t.mock.method(adapter,'ownedProcess',()=>({...original.process,executable:process.execPath,contained:true}));
  port.ports.prepareProfile=async()=>{if(fault==='prepareProfile')throw Error('暂时无法读取配置');};
  port.ports.quotaUsage=undefined;
  const render=port.ports.render.bind(port.ports);
  t.mock.method(port.ports,'render',async(...args:Parameters<typeof render>)=>{
    if(fault==='render')throw Error('隔离渲染失败');
    return render(...args);
  });
  const launch=selectAgy(f.config,{HOME:home,USERPROFILE:home},home);
  t.mock.method(port,'selectLaunch',()=>{
    if(!installed||fault==='selectLaunch')throw unavailable();
    return launch;
  });
  t.mock.method(adapter,'reconnectReady',()=>true);
  t.mock.method(adapter,'activateOwned',()=>{});
  t.mock.method(adapter,'disconnectOwned',async(route:AgyRoute)=>{
    await runtime.events.generationClosed?.({...route,ownerMode:'acp',process:original.process});
  });
  t.mock.method(adapter,'contextRecoveryNeeded',()=>undefined);
  t.mock.method(adapter,'compactIdle',async()=>undefined);
  t.mock.method(adapter,'needsReplacement',()=>false);
  t.mock.method(adapter,'turnProgress',()=>undefined);
  const transcriptRoot=pinAgyTranscriptRoot(temporaryAlias(t));
  const verifyLogin=async(input:AgyOpenInput)=>{
    input.authorize?.();
    if(!signedIn)throw status().turnFailure?.authNeedsLogin?login():new AgyRpcError(-32000,{status:'UNAUTHENTICATED'});
  };
  t.mock.method(adapter,'checkLoginOwned',async(input:AgyOpenInput)=>{await verifyLogin(input);return true;});
  t.mock.method(adapter,'openOwned',async(input:AgyOpenInput):Promise<AgyOpenResult>=>{
    input.authorize?.();
    const generation='generation-'+(++gens);
    if(launching){
      assert.equal(input.intent,'create');
      input.beforeCreate!(generation);
      record.set({...original,generation,phase:'opening',emptyRetryUsed:true});
      return new Promise((_,reject)=>{openingReject=reject;});
    }
    if(record.get(scope)?.emptyRetryUsed)throw new BridgeError('agy_empty_retry_used','补建机会已用完');
    assert.equal(input.intent,'resume');
    assert.equal(input.expectedSessionId,sessionId);
    await verifyLogin(input);
    record.set({...original,generation,phase:'ready',sessionId});
    return{route:{...scope,generation,sessionId},state:'ready',permission:'bypass',transcriptRoot,
      capabilities:{protocolVersion:1,images:false,loadSession:true,resumeSession:true,closeSession:true}};
  });
  t.mock.method(adapter,'sendOwned',async(route:AgyRoute,input:AgyPromptInput)=>{
    prompt=input;

    await new Promise<void>(ready=>{submit=ready;});
    assert.equal(await input.beforeSubmit(),true);
    prompts++;
    runtime.events.stateChanged!(route,'busy');
    const receipt=await new Promise<AgyPromptReceipt>(done=>{answer=done;});
    await input.receipt(receipt);
    runtime.events.stateChanged!(route,'ready');
    return receipt;
  });
  const previousRoute={...scope,sessionId,generation:'superseded'};
  t.after(()=>{
    openingReject?.(new BridgeError('agy_room_changed','隔离房间已结束'));
    answer?.({state:'unknown',code:'agy_disconnected'});
    submit?.();
  });
  if(initial.endsWith('Live')){
    record.set({...original,sessionId});
    store.updatePeer(id,{sessionId});
    runtime.poll();await job();
  }
  for(const [i,{event,state}] of trace.entries()){
    const why=name+' #'+i+' '+event;
    if(elapsed[event])now+=elapsed[event]!;
    else if(event==='due')now=Math.max(now,status().providerPause?.resumeAt??now);
    else if(event==='first'||event==='second'){
      messages.push(event==='second'&&name==='secondSender'?store.rooms.accept({roomId:room.id,
        expectedRevision:store.rooms.room(room.id)!.revision,senderId:secondary.id,callId:'other',body:'第二条',
        addressees:[{peerId:id,replyRequired:true}]}).message:f.send());
    }else if(event==='send'){
      if(!runtime.deliveryPaused(id)){
        runtime.poll();
        const until=performance.now()+3000;
        while(job()&&!submit&&performance.now()<until)await tick();
        assert.ok(submit,why+' 还未交给宿主，当前故障 '+status().code);
        submit();submit=undefined;
        while(job()&&!answer&&performance.now()<until)await tick();
        assert.ok(answer,why+' 无法认领');
      }
    }else if(['success','cancel','noOutput','refuse','proofRefusal','loginTurn','temporaryAuth','permission','quota'].includes(event)){
      assert.ok(answer,why);
      if(event==='proofRefusal'){
        const dir=path.join(transcriptRoot.rawRoot,'brain',sessionId,'.system_generated','logs');
        mkdirSync(dir,{recursive:true});
        const content=prompt!.content.map(block=>block.type==='text'?block.text:'').join('\n');
        writeFileSync(path.join(dir,'transcript.jsonl'),JSON.stringify({step_index:1,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content})+'\n');
      }
      if(event==='success'||event==='noOutput')answer({state:'observed',stopReason:'end_turn',producedOutput:event==='success'});
      else if(event==='cancel')answer({state:'observed',stopReason:'cancelled'});
      else if(event==='refuse'||event==='proofRefusal')answer({state:'observed',stopReason:'refusal'});
      else{
        const server=event==='loginTurn'?login():new AgyRpcError(-32000,
          {status:event==='quota'?'RESOURCE_EXHAUSTED':event==='permission'?'PERMISSION_DENIED':'UNAUTHENTICATED'});
        if(server.code==='agy_login_required')signedIn=false;
        answer({state:'unknown',code:server.code,providerError:server.providerError,retryReady:true});
      }
      answer=undefined;await job();
    }else if(event==='submitRetry'){
      if(!messages.length)store.setSetting(formationActivationKey(id),{kind:'new',planId:'plan',state:'pending',
        roomId:room.id,membershipId:scope.membershipId,sessionId:null,source:{peerId:f.sender.id,
          membershipId:store.rooms.membership(room.id,f.sender.id)!.id},permission:'prompting'});
      launching=true;runtime.poll();await tick();assert.ok(openingReject,why);
    }else if(event==='emptyUsed'&&!record.get(scope)?.emptyRetryUsed){
      record.set({...original,emptyRetryUsed:true});
      store.setSetting(key,{...stored(),openingGeneration:original.generation});
    }else if(event==='providerOpen'||event==='loginOpen'){
      signedIn=event!=='loginOpen';
      const error=signedIn?new AgyRpcError(-32000,{status:'UNAVAILABLE'}):login();
      if(openingReject){openingReject(error);openingReject=undefined;launching=false;await job();}
      else port.failed(current(),error.code,'offline',undefined,{...error.providerError,code:error.code,phase:'open',partial:false,at:now});
    }else if(event==='configuredMissing'||event==='agy_unavailable'||event==='agy_previous_unresolved'||event==='agy_plugin_disabled'){
      if(event==='configuredMissing'||event==='agy_unavailable')installed=false;
      const error=event==='configuredMissing'?new LaunchEntryError('agy_unavailable',{key:'hosts.agy.command',value:'missing'}):new BridgeError(event,event);
      port.jobFailed(current(),error);
    }else if(event==='agy_empty_retry_used'&&!runtime.deliveryPaused(id)){
      store.setSetting(key,{...stored(),nextAt:undefined});runtime.poll();await job();
    }else if(['selectLaunch','prepareProfile','render','retryHeld'].includes(event)){
      fault=event;
      if(event==='retryHeld')port.jobFailed(current(),new BridgeError('agy_disconnected','准备失败'),port.live.get(room.id));
      else{runtime.poll();await job();}
      fault='';
    }else if(event==='poll'){
      const prior=job(),pause=status().providerPause;
      runtime.poll();
      if(!prior&&job()&&(pause?.kind==='auth_required'||status().turnFailure?.code==='agy_unavailable')){
        checks++;probe=pause?.kind==='auth_required'?'auth':'entry';
      }
    }else if(event==='checked'||event==='reopen'){
      if(event==='reopen')runtime.poll();
      const until=performance.now()+3000;
      while(job()&&!submit&&performance.now()<until)await tick();
      probe='';
    }else if(event==='oldFailure'||event==='lateCheck'){
      runtime.events.stateChanged!(previousRoute,'offline');
    }else if(event==='signedIn')signedIn=true;
    else if(event==='installed')installed=true;
    else if(event==='disabled'||event==='enabled'){
      store.updatePeer(id,{enabled:event==='enabled'});
      if(event==='disabled')runtime.poll();
    }else if(event==='pause'||event==='resume')store.rooms.setPaused(room.id,event==='pause');
    else if(event==='native'){port.setStatus(current(),'waiting_user');probe='';}
    else if(event==='clearGuard')port.setStatus(current(),'held',{code:status().turnFailure?.code});
    else if(event==='disconnect'||event==='reboot'){
      const live=port.live.get(room.id);
      if(live)await adapter.disconnectOwned(live.opened.route);
      port.live.delete(room.id);
      port.setStatus(current(),'offline',{code:status().code});
    }else if(event==='legacyOffline')store.setSetting(key,{...stored(),state:'offline',code:undefined,nextAt:undefined,since:undefined});
    else if(event==='legacyRetry')store.setSetting(key,{...scope,state:'offline',code:'agy_disconnected',nextAt:now+5000,since:now});
    else if(event==='legacyAuth')ledger.setMember(id,{...status().providerPause!,resumeAt:undefined});
    else if(event==='released')ledger.releaseMember(id,now);
    else if(event==='newModel'){store.updatePeer(id,{model:'gemini-b'});runtime.launchInputsChanged();}
    else if(event==='retry'||event==='on'){
      const incident=status().retryIncidentId;
      if(event==='on')runtime.resumeDelivery(id);
      else if(incident)runtime.retryHeld(room.id,incident,f.sender.id,'确认重新打开');
      else assert.throws(()=>runtime.retryHeld(room.id,'stale',f.sender.id,'旧事故'),{code:'incident_changed'});
      if(status().rearmPending){runtime.poll();await job();}
    }else if(event==='senderLeft')store.rooms.leave(room.id,f.sender.id);
    else if(event==='senderAck'||event==='secondAck'){
      const index=event==='senderAck'?0:1;
      const settled=broker.deliveryHealth.outcome(room.id,messages[index]!.senderId,noticeId(index),'submitted');
      for(const row of settled)if(row.state==='submitted')submitted.add(row.id);
    }else if(event==='restart'||event==='upgrade'||event==='handoff'){
      broker.deliveryHealth.restartNotices(room.id,f.sender.id);
      assert.equal(ledger.member(id)?.kind,status().providerPause?.kind,why);
    }
    const s=status(),projection=projectStatus({members:[{member_id:id,name:'Gemini',host:'agy',address:'agy',state:'ready',enabled:true}],agy:s},now);
    const problem=s.state==='disabled'?undefined:projection.problems[0];
    const since=s.code==='agy_login_required'?s.providerPause?.authSince??s.providerPause?.observedAt:
      s.code==='agy_refusal'?s.turnFailure?.at:s.since;
    assert.equal(s.state==='starting'?'busy':s.state,state.status,why+' 状态');
    if(s.state!=='disabled'&&s.state!=='waiting_user')assert.equal(s.code??'',state.code,why+' 故障');
    assert.equal(problem?s.code??s.turnFailure?.code??'':'',state.problem,why+' 问题');
    assert.equal(problem?.owner??'',state.owner,why+' 处理方');
    assert.equal(!!problem&&!problem.quiet,state.visible,why+' 可见性');
    assert.equal(!!problem&&problem.owner==='auto'&&s.providerPause?.kind!=='auth_required'&&!!s.nextAt,state.retry,why+' 重试');
    assert.equal(!!s.retryIncidentId,state.incident,why+' 恢复机会');
    assert.equal(!!record.get(scope)?.emptyRetryUsed,state.spent,why+' 已用额度');
    assert.equal(s.turnFailure?.phase??'',state.phase,why+' 故障位置');
    if(state.problem)assert.equal(since===undefined?-1:since-base,state.since,why+' 故障起点');
    assert.equal(prompts,state.prompts,why+' 原生提交');
    assert.equal(checks,state.checks,why+' 回查次数');
    assert.equal(probe,state.probe,why+' 回查');
    assert.equal(deliveries(0)?.state??'',state.first,why+' 第一条原文');
    assert.equal(deliveries(1)?.state??'',state.second,why+' 第二条原文');
    assert.equal(notice(0),state.notice,why+' 首条通知');
    assert.equal(notice(1),state.secondNotice,why+' 第二条通知');
  }
});
