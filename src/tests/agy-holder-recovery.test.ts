import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import type {Socket} from 'node:net';
import test from 'node:test';
import {setImmediate as flush} from 'node:timers/promises';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {AgyAdapterCustody} from '../hosts/agy/adapter-custody.js';
import type {Runtime} from '../hosts/agy/adapter-runtime.js';
import type {AgyCustodySnapshot,AgyPromptReceipt} from '../hosts/agy/contracts.js';
import {agyHolderBuild} from '../hosts/agy/holder-process.js';
import type {AgyHolderOperation} from '../hosts/agy/holder-transport-channel.js';
import {AgyHolderWire} from '../hosts/agy/holder-wire.js';
import {AgyRuntimeRecords,scopeKey} from '../hosts/agy/runtime-record.js';
import {AgyRpcError} from '../hosts/agy/stdio.js';
import {modelTraces} from './support/model-traces.js';
import {temporary} from './support/temporary.js';

interface Replay {reports:number;missing:boolean;attached:boolean;prefix:boolean;more:boolean;recovered:boolean}
const generation='同一代',scope={roomId:'r',memberId:'m',membershipId:'a'};


function transport(issued:number,lastCommand=0,sessionId?:string,{lease,ack}={lease:2,ack:0}){
  const sent:{rpc:number;operation:AgyHolderOperation}[]=[];
  const socket=Object.assign(new EventEmitter(),{write:(line:string)=>sent.push(JSON.parse(line)),destroy:()=>{}});
  const wire=new AgyHolderWire(socket as unknown as Socket,{generation,lease,attached:true,closed:false,access:'control',
    issued,ack,lastCommand,permissions:0,pending:0,writing:0,backpressured:false,requests:[],inFlight:[],
    sessionId,nativeNextId:lastCommand+1,buildId:agyHolderBuild(),tools:[],idleProof:true,permission:'bypass',contained:true},1,1000);
  const answer=async(op:AgyHolderOperation['op'],value:unknown)=>{
    const request=sent.shift();
    assert.ok(request);
    assert.equal(request.operation.op,op);
    if(request.operation.op==='confirm'&&value===true)ack=request.operation.seq;
    wire.receive({type:'answer',rpc:request.rpc,value});
    await flush();
    return request.operation;
  };
  return{wire,answer,sent,get ack(){return ack;}};
}

function attach(issued=1,cursor={lease:2,ack:0},checkpoint?:AgyCustodySnapshot){
  const channel=transport(issued,0,undefined,cursor),{wire,answer}=channel;
  const runtime={record:{scope,generation},native:new Map(),contextPreferences:{},options:[]} as unknown as Runtime;
  let reports=0,settled=0,seq=cursor.ack;
  const custody=new AgyAdapterCustody(wire,runtime,{
    current:()=>true,save:value=>{checkpoint=value;},recovered:()=>{reports++;},detached:()=>{},retired:()=>{},
  },()=>{},()=>{},checkpoint);
  custody.verifyAbsent(1,async()=>{settled++;});
  custody.activate();
  const push=async(exit=false)=>{
    wire.receive({type:'event',event:{generation,seq:++seq,...(exit?{kind:'exit',commands:[],closedRequests:[],value:{}}:
      {kind:'inbound',value:{inbound:{method:'session/update',params:{}}}})}});
    await flush();
  };
  return{wire,custody,push,answer,get reports(){return reports;},get settled(){return settled;},
    get handoff(){return [Math.max(seq,issued),{lease:cursor.lease+1,ack:channel.ack},checkpoint] as const;}};
}

for(const [name,frames] of modelTraces<Replay>('holderRecovery'))test('续接事件前缀与缺号核验 '+name,async t=>{
  let f=attach(),previous:ReturnType<typeof attach>|undefined;
  t.after(()=>f.custody.detach());
  let pending=false,more=false;
  for(const {event,state} of frames){
    if(event==='reattach'){

      f=attach(...f.handoff);pending=f.wire.prefixConfirmed;
    }
    if(event==='event')more=true;
    if(event==='confirm'||event==='closed'&&!state.missing){
      if(pending)await f.answer('query',{state:event==='closed'?'closed':'unverified'});
      await f.push(event==='closed');
      assert.equal(f.reports,event==='closed'?0:state.reports);
      await f.answer('confirm',true);
      pending=state.missing;more=state.more;
    }else if(event==='query'&&state.attached){
      await f.answer('query',{state:more?'unverified':'not_received'});
      pending=false;
    }else if(event==='detach'){previous=f;f.custody.detach();}
    else if(event==='stale'){
      await previous!.answer('query',{state:'not_received'});
      assert.equal(previous!.settled,0);
      assert.equal(previous!.reports,0);
    }
    assert.equal(f.custody.detached,!state.attached,event);
    assert.equal(f.wire.prefixConfirmed,!state.prefix,event);
    assert.equal(f.custody.settlingAbsent,state.missing,event);
    assert.equal(f.reports>0,state.recovered,event);
    assert.equal(f.reports,state.reports,event);
    assert.equal(f.settled,Number(!state.missing),event);
  }
});

test('接班时没有旧事件，新事件抢在缺号证明前到达也只确认一次',async t=>{
  const f=attach(0);t.after(()=>f.custody.detach());
  await f.push();
  await f.answer('query',{state:'unverified'});
  assert.equal(f.reports,0);
  await f.answer('confirm',true);
  await f.answer('query',{state:'not_received'});
  assert.equal(f.reports,1);
  assert.equal(f.settled,1);
});

for(const [prior,outcome] of [[undefined,'空终态'],[1,'服务失败'],[undefined,'协议拒绝'],[1,'本轮工具'],[undefined,'命令产出']] as const)
test('持有端受理前先确认'+(prior?'旧命令':'无归属')+'事件，原命令只结算一次并核对'+outcome,async t=>{
  const home=temporary(t),sessionId='原会话',route={...scope,generation,sessionId};
  const {wire,answer,sent}=transport(0,1,sessionId);
  const receipts:AgyPromptReceipt[]=[],usage:number[]=[];
  let tools=0,seq=0;
  const adapter=new AgyAdapter(home,{toolActivity:()=>{tools++;},contextUsage:(_,used)=>{usage.push(used);}});
  const runtime:Runtime={
    record:{version:1,scope,generation,cwd:home,executable:process.execPath,sessionId,ownerMode:'acp',phase:'ready'},
    wire,transcriptRoot:{rawRoot:home,realRoot:home},contextPreferences:{settingsFile:home,override:undefined},
    state:'ready',native:new Map(),options:[],enabled:true,closing:false,configuring:false,cancelling:false,
    promptSent:false,opening:false,activeRoute:true,replaying:false,idleProof:true,backgroundTools:new Map(),completedTools:new Set(),
  };
  new AgyRuntimeRecords(home).set(runtime.record);
  const owner=adapter as unknown as {runtimes:Map<string,Runtime>;bindWire(runtime:Runtime):void};
  owner.runtimes.set(scopeKey(scope),runtime);owner.bindWire(runtime);
  runtime.custody=new AgyAdapterCustody(wire,runtime,{
    current:()=>true,save:()=>{},detached:()=>{},retired:()=>{},
  },()=>{},()=>{});
  runtime.custody.activate();
  t.after(()=>adapter.close());
  const send=async(event:object)=>{
    wire.receive({type:'event',event:{generation,seq:++seq,...event}});
    await flush();
  };
  const update=(promptId:number|undefined,update:object)=>send({kind:'inbound',promptId,
    value:{inbound:{method:'session/update',params:{sessionId,update}}}});
  const turn=adapter.sendOwned(route,{content:[{type:'text',text:'新消息'}],
    origin:{messageId:'m2',senderMemberId:'sender',senderSessionId:'s'},
    beforeSubmit:()=>true,receipt:value=>{receipts.push(value);}});
  await flush();

  await update(prior,{sessionUpdate:'tool_call',toolCallId:'old',status:prior?'in_progress':'completed'});
  const first=await answer('submit',prior?3:2);
  await answer('confirm',true);
  if(prior){
    await update(prior,{sessionUpdate:'tool_call_update',toolCallId:'old',status:'completed'});
    await answer('confirm',true);
  }
  await update(prior,{sessionUpdate:'usage_update',used:10,size:100});
  await answer('confirm',true);
  assert.ok(first.op==='submit'&&first.id===2);
  assert.deepEqual(await answer('submit','accepted'),first);
  assert.ok(runtime.completedTools.has('old'));
  assert.equal(adapter.turnProgress(route)?.kind,'submitted');
  assert.equal(runtime.turnProducedOutput,false);
  const command={id:2,kind:'prompt',state:'submitted',activity:false,producedOutput:false};
  wire.receive({type:'progress',flight:{...command,id:1,activity:true,producedOutput:true,modelResponse:true}});
  assert.equal(runtime.turnModelResponse,undefined);
  await send({kind:'written',command});
  await answer('confirm',true);
  const fresh=outcome==='本轮工具',producedOutput=fresh||outcome==='命令产出';
  if(fresh){
    await update(2,{sessionUpdate:'tool_call',toolCallId:'new',status:'completed'});
    await answer('confirm',true);
    await update(2,{sessionUpdate:'usage_update',used:20,size:100});
    await answer('confirm',true);
    assert.equal(runtime.turnProducedOutput,true);
  }
  assert.equal(tools,Number(fresh));
  assert.deepEqual(usage,fresh?[20]:[]);
  const error=outcome==='服务失败'?new AgyRpcError(-32000,{statusCode:503}):outcome==='协议拒绝'?new AgyRpcError(-32602):undefined;
  await send({kind:outcome==='服务失败'?'unknown':'result',command:{...command,activity:producedOutput,producedOutput},
    closedRequests:[],value:error?{error:{code:error.code,uncertain:error.uncertain,rpc:error.classified()}}:{result:{stopReason:'end_turn'}}});
  const receipt=await turn;
  await answer('confirm',true);
  if(error){
    assert.ok(receipt.state==='unknown');
    assert.equal(receipt.code,error.code);
  }else{
    assert.ok(receipt.state==='observed');
    assert.equal(receipt.stopReason,'end_turn');
  }
  assert.equal(receipt.producedOutput,producedOutput);
  assert.equal('modelResponse' in receipt,false);
  assert.deepEqual(receipts,[{state:'submitted'},receipt]);
  assert.deepEqual(sent,[]);
});
