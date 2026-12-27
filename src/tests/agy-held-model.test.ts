import assert from 'node:assert/strict';
import test from 'node:test';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {recoveredRuntime} from '../hosts/agy/adapter-holder.js';
import type {Runtime} from '../hosts/agy/adapter-runtime.js';
import type {AgyRoute,AgyCustodySnapshot,AgyPromptReceipt} from '../hosts/agy/contracts.js';
import type {AgyHolderWire,AgyWireSnapshot} from '../hosts/agy/holder-wire.js';
import type {AgyInbound} from '../hosts/agy/stdio.js';
import {AgyRuntimeRecords,encodeTranscriptRoot,scopeKey,type AgyRuntimeRecord} from '../hosts/agy/runtime-record.js';
import {pinAgyTranscriptRoot} from '../hosts/agy/hook-bundle.js';
import {agyToolsStatus,restoreAgyTools,updateAgyTool} from '../hosts/agy/background-tools.js';
import {agyStatusText} from '../integration/room-copy.js';
import {providerPauseWaiting,type ProviderPause} from '../broker/rooms/agy-provider-state.js';
import {DeliveryError} from '../shared/errors.js';
import {modelTraces} from './support/model-traces.js';
import {temporary} from './support/temporary.js';

type View={stage:string;tools:number;budget:number;commands:number;stops:number;opens:number;incident:boolean;rearm:boolean;step:string;code:string};
type Pending={method:string;answer:(value:unknown)=>void;fail:()=>void};
const sent={text:'隔离消息',type:'text'} as const;
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));


for(const [name,trace] of modelTraces<View>('agyHeld'))test('Gemini 持有生产回放 '+name,async t=>{
  const home=temporary(t),records=new AgyRuntimeRecords(home);
  const scope={roomId:'room',memberId:'member',membershipId:'seat'};
  let route:AgyRoute={...scope,generation:'first',sessionId:'existing'};
  const file=()=>records.get(scope)!;
  records.set({version:1,scope,cwd:home,generation:route.generation,executable:process.execPath,sessionId:route.sessionId,ownerMode:'acp',
    phase:'ready',process:{pid:2_000_000_000,startedAt:'1'},transcriptRoot:encodeTranscriptRoot(pinAgyTranscriptRoot(home))});
  let now=1_000_000,commands=0,stops=0,opens=0;
  t.mock.method(Date,'now',()=>now);
  let adapter!:AgyAdapter,runtime!:Runtime,pending:Pending|undefined;
  let childStopped:(()=>void)|undefined,recovery:Promise<boolean>|undefined,turn:Promise<AgyPromptReceipt>|undefined;
  const snapshot=():Partial<AgyWireSnapshot>=>({access:'control',idleProof:runtime?.idleProof??true,
    tools:Array.from(runtime?.backgroundTools??[],([id,tool])=>({id,...tool})),completedTools:[...runtime?.completedTools??[]]});
  function attach(record:AgyRuntimeRecord,state:Partial<AgyWireSnapshot>,recoveryPending?:Runtime['recoveryPending']){
    adapter=new AgyAdapter(home);
    const wire={
      snapshot:state,closed:false,
      request(method:string,_params:unknown,_timeout?:number,onResponse?:(result:unknown)=>void){
        if(method==='session/close')commands++;
        const response=new Promise((resolve,reject)=>{
          pending={method,answer:value=>{onResponse?.(value);resolve(value);},fail:()=>reject(new DeliveryError('agy_rpc_timeout','回执超时',true))};
        });
        return{written:Promise.resolve(),response};
      },
      notify:async()=>{},close:()=>new Promise<void>(resolve=>{childStopped=resolve;}),
    } as unknown as AgyHolderWire;
    const checkpoint={scope,sessionId:route.sessionId,generation:route.generation,recoveryPending,options:[],
      capabilities:{protocolVersion:1,closeSession:true,resumeSession:true,loadSession:true,images:false}} as unknown as AgyCustodySnapshot;
    runtime=recoveredRuntime(record,checkpoint,wire);
    const owner=adapter as unknown as {runtimes:Map<string,Runtime>;bindWire(runtime:Runtime):void;refreshIdle(runtime:Runtime):void};
    owner.runtimes.set(scopeKey(scope),runtime);owner.bindWire(runtime);
    owner.refreshIdle(runtime);adapter.activateOwned(route);
  }
  attach(file(),snapshot());
  const inbound=(id:string,status:string)=>{
    const frame:AgyInbound={method:'session/update',params:{sessionId:route.sessionId,
      update:{sessionUpdate:'tool_call',toolCallId:id,status}}};
    runtime.wire.onInbound!(frame);
  };
  let enabled=true,control=true,detached=false,rearm=false,guard='',check:Promise<boolean>|undefined;
  let prove:(value:boolean)=>void=()=>{};
  let pause:ProviderPause|undefined;
  const claimed=()=>!detached&&enabled&&control&&!guard&&!providerPauseWaiting(pause);
  const canRetry=()=>claimed()&&!rearm&&adapter.canRetryHeld(route);
  for(const [i,{event,state}] of trace.entries()){
    const why=name+' #'+i+' '+event;
    if(event==='before'||event==='ms'||event==='ttl')now+=event==='ms'?1:event==='before'?599999:600000;
    if(event==='clockBack')now=1_000_000;
    if(event==='prompt'||event==='compact'){
      if(event==='compact')runtime.compactOffered=true;
      const input={content:[sent],beforeSubmit:()=>true,receipt:()=>{}};
      turn=event==='prompt'?adapter.sendOwned(route,{...input,origin:{messageId:'one',senderMemberId:'sender',senderSessionId:'sender-sid'}}):
        (adapter as unknown as {runTurn(route:AgyRoute,input:unknown):Promise<AgyPromptReceipt>}).runTurn(route,input);
      await tick();assert.equal(pending?.method,'session/prompt',why);
    }else if(event==='historicalLoad'||event==='historicalResume'){
      runtime.replaying=true;inbound('history','pending');runtime.replaying=false;
    }else if(['running','newTool','toolB','cancelled','cancelB','failed'].includes(event)){
      inbound(event.endsWith('B')?'b':'a',event==='newTool'?'pending':event==='running'||event==='toolB'?'in_progress':
        event==='failed'?'failed':'cancelled');
    }else if(event==='timeout'||event==='noStop'||event==='end'){
      if(event==='timeout')pending!.fail();
      else pending!.answer(event==='end'?{stopReason:'end_turn'}:{});
      const receipt=await turn;turn=undefined;
      assert.equal(receipt?.state,event==='end'?'observed':'unknown',why);
    }else if(event==='on'){
      enabled=true;rearm=file().phase!=='closed';
      if(!rearm){
        assert.equal(await adapter.rearmOwned(scope,()=>assert.ok(control&&enabled),route.sessionId),true,why);
        detached=false;
      }
    }
    else if(event==='takeover'){control=false;rearm=false;}
    else if(event==='off'||event==='restart'||event==='handoff'||event==='upgrade'){
      if(event==='off'){enabled=false;rearm=false;}
      if(event==='upgrade'){pending!.fail();await recovery;recovery=undefined;}
      detached=true;
    }else if(event==='attach'){
      attach(file(),snapshot(),runtime.recoveryPending);detached=false;
    }else if(event==='native'||event==='configuring')guard=event;
    else if(event==='configLost'||event==='clear'){
      if(event==='configLost')runtime.recoveryPending='config_unverified';
      guard='';
    }else if(event==='waiting'||event==='expired'){
      pause={kind:'provider_error',attempts:1,observedAt:now,configFingerprint:'config',resumeAt:event==='expired'?now:now+1};
    }else if((event==='poll'||event==='retry')&&claimed()){
      if(rearm&&adapter.rearmReady(route)){
        recovery=adapter.rearmOwned(scope,()=>assert.ok(claimed()),route.sessionId);
        await tick();if(childStopped)stops++;
      }else if(!rearm&&(event==='poll'||canRetry())){
        recovery=adapter.recoverHeld(route,()=>assert.ok(claimed()),event==='retry').catch(()=>false);
        await tick();
        if(runtime.closing){
          assert.equal(pending?.method,'session/close',why);assert.ok(file().closeUnverified,why);
        }else if(trace.slice(i+1).some(frame=>frame.event==='nativeIdle')){

          if(trace[0]!.event==='holder'){
            const proof=new Promise<boolean>(resolve=>{prove=resolve;});
            runtime.custody={wire:{verifyIdle:()=>proof,quiet:true,snapshot:{guardedRearm:true}},check:()=>{},save:()=>{}} as unknown as Runtime['custody'];
          }
          check=adapter.verifyHeldIdle(route,claimed);
        }
      }
    }else if(event==='closeLost'){pending!.fail();await recovery;recovery=undefined;}
    else if(event==='closeOk'){pending!.answer({});await tick();}
    else if(event==='dead'){
      assert.ok(childStopped,why);childStopped();childStopped=undefined;
      assert.equal(await recovery,true,why);rearm=false;recovery=undefined;
      assert.equal(file().phase,'closed',why);assert.equal(file().closeUnverified,undefined,why);
    }else if(event==='reopen'&&claimed()&&file().phase==='closed'){
      route={...route,generation:'reopen-'+(++opens)};
      records.set({...file(),generation:route.generation,phase:'ready'});
      attach(file(),{access:'control',idleProof:true,tools:[]});
    }else if(event==='nativeIdle'&&check){
      prove(true);
      assert.equal(await check,state.code==='',why);
      runtime.custody=undefined;
    }
    const saved=file(),tools=adapter.heldTools(route);
    assert.equal(Number(!!saved.recoveryUsed)+Number(!!saved.extraRecoveryUsed),state.budget,why);
    assert.equal(commands,state.commands,why);assert.equal(stops,state.stops,why);
    assert.equal(opens,state.opens,why);assert.equal(rearm,state.rearm,why);
    if(saved.phase!=='closed')assert.equal(runtime.backgroundTools.size,state.tools,why);
    assert.equal(canRetry(),state.incident,why);
    if(!detached&&control&&enabled&&state.stage==='live'&&!guard&&!turn){
      const recoveryCode=adapter.heldRecovery(route);
      const code=recoveryCode==='available'?'agy_stop_unverified':recoveryCode??(runtime.state==='held'?'agy_idle_unverified':'');
      assert.equal(code,state.code,why);
      const text=agyStatusText({state:runtime.state,code,now,since:1_000_000,memberId:'member',heldTools:tools,
        canRearm:adapter.rearmReady(route),retryIncidentId:canRetry()?route.generation:undefined,rearmPending:rearm});
      if(state.step==='on')assert.match(text!.zh,/nxbridge on agy/,why);
      if(state.step==='retry')assert.match(text!.en,/recover_partner/,why);
      if(!state.step)assert.doesNotMatch(text?.zh??'',/nxbridge on agy/,why);
    }
  }
});

test('旧持有端缺少工具时间，重复进度和时钟回拨都从可靠的最近一次观察重算',()=>{
  const tools=restoreAgyTools([{id:'one',state:'in_progress'}],1_000_000),done=new Set<string>();
  updateAgyTool(tools,done,{id:'one',state:'in_progress'},undefined,1_500_000);
  assert.equal(agyToolsStatus(tools,1_600_000)?.stale,false);
  assert.equal(agyToolsStatus(tools,100)?.stale,false);
  assert.equal(agyToolsStatus(tools,600099)?.stale,false);
  assert.equal(agyToolsStatus(tools,600100)?.stale,true);
});
