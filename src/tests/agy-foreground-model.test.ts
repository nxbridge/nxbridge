import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,renameSync,symlinkSync,unlinkSync,utimesSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {deliveryHealthKey,roomNoticeScope,type RuntimeNotice} from '../broker/health/contracts.js';
import {admitAgyHook,AgyForegroundPatrol,captureAgyStop,type AgyHookTicket} from '../broker/rooms/agy-foreground-turn.js';
import {batchKey,claimRoomBatch,readVerifiedRoomBatch,saveRoomBatch,type BatchReceipt} from '../broker/rooms/batch-receipt.js';
import {RoomRuntime,type RoomRuntimePorts} from '../broker/rooms/runtime.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {pinAgyTranscriptRoot,resolveSafeAgyTranscriptPath} from '../hosts/agy/hook-bundle.js';
import {agyPickupReceipt} from '../hosts/agy/pickup-receipt.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {PatrolReads} from '../hosts/codex/codex-patrol-reads.js';
import {hookBudget} from '../shared/time-budget.js';
import {effectReader} from '../storage/effect-scope.js';
import type {Actor,Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryAlias} from './support/temporary.js';

interface View {
  source:string;reading:boolean;pass:boolean;fault:boolean;copy:string;notice:string;proven:number;
  busy:boolean;wakeVisible:boolean;batch:number;authorized:boolean;checkWindow:boolean;
}

const stopWindow=hookBudget('agy','Stop').hostSeconds*1000;
function setup(t:TestContext,kind:string){
  const {store,broker,claude,c,x}=fixture(t),home=broker.home;
  broker.adapters.agy=new AgyAdapter(home,{},async()=>{throw Error('不启动真实宿主');});
  broker.installRoomSupport();
  const services=broker['roomServices']!,{agy}=services;

  const files=new AgyRuntimeRecords(home),root=pinAgyTranscriptRoot(temporaryAlias(t));
  const fileFor=(sid:string)=>{
    const file=path.join(root.rawRoot,'brain',sid,'.system_generated','logs','transcript.jsonl');
    mkdirSync(path.dirname(file),{recursive:true});
    writeFileSync(file,'');
    const verified=resolveSafeAgyTranscriptPath(file,sid,root);
    assert.ok(verified);
    return verified;
  };
  const session=randomUUID(),epoch=randomUUID();
  let file=fileFor(session);
  const {id}=store.register(registration('agy',session,{cwd:home,state:'ready',endpoint:{mode:'agy-foreground',
    epoch,address:'agy:'+epoch,pid:process.pid,procStart:'fake',runtimeId:epoch,configHome:root.rawRoot,
    nativeSession:{interactive:true,transcriptPath:file}}}));
  const peer=()=>store.peer(id),binding=()=>store.bindings.current(id)!,endpoint=()=>store.endpoint(id)!;
  let room=store.rooms.create([c.id,x.id,id]);
  const scope=()=>({roomId:room.id,memberId:id,membershipId:store.rooms.membership(room.id,id)?.id??''});
  const actor=(viewer:Peer):Actor=>({host:viewer.host,memberId:viewer.id,sessionId:viewer.sessionId!,callId:randomUUID(),
    ...(viewer.id===id?{binding:{key:binding().key,epoch:binding().epoch}}:{})});
  const target=()=>({membershipId:scope().membershipId,epoch:endpoint()?.epoch??epoch,sessionId:peer().sessionId!,
    transport:'agy' as const,agyKind:kind==='prompt'?'prompt' as const:'pickup' as const,agyStep:4});
  const stage='room_receipts:'+id;
  store.faults.failed(stage,Error('等待核验'));
  const ledger=()=>deliveryHealthKey(room.id,id);
  const notices=()=>store.setting<{notices:RuntimeNotice[]}>(ledger())?.notices??[];
  const saveNotices=(value:RuntimeNotice[])=>store.setSetting(ledger(),{notices:value});
  const noticeIds:string[]=kind==='notice'||kind==='mixed'?[randomUUID(),randomUUID()]:[];
  const send=()=>{
    const senderId=store.cooperationMembers(room.id).find(mid=>mid!==id)!;
    const {message}=store.rooms.accept({roomId:room.id,senderId,callId:randomUUID(),body:'房间原文',
      expectedRevision:store.rooms.room(room.id)!.revision,addressees:[{peerId:id,replyRequired:false}]});
    return message.id;
  };
  const newCopies=()=>kind==='notice'?[]:[send(),send()];
  let messages=newCopies(),memberId=scope().membershipId,active=kind==='prompt';
  const copies=()=>messages.map(messageId=>store.rooms.delivery({messageId,membershipId:memberId})!);
  const tokens:{id:string;anchor:string}[]=[];
  const token=()=>tokens.at(-1)!;
  const issued=()=>store.setting<Record<string,BatchReceipt>>(batchKey(token().anchor))?.[memberId];
  const authorized=()=>{
    if(peer().enabled===false||!scope().membershipId)return false;
    const batch=readVerifiedRoomBatch(store,target(),token(),{durable:true});
    return !!batch&&batch.claims.every(({id,claim})=>{
      const copy=store.rooms.delivery({messageId:id,membershipId:scope().membershipId});
      return copy?.epoch===claim.epoch&&copy.attempts===claim.attempts;
    })&&noticeIds.every(nid=>notices().some(n=>n.id===nid&&n.attemptId===batch.noticeAttempts?.[nid]));
  };

  const unrelated:{messageId:string;membershipId:string}[]=[];
  const background=()=>{
    const mid=send(),copy=store.rooms.deliveryFor(mid,id)!;
    claimRoomBatch(store,target(),[copy],{id:randomUUID(),anchor:mid});
    store.rooms.transition(copy,'unknown');unrelated.push({messageId:mid,membershipId:copy.membershipId});
  };

  const inject=(state:'accepted'|'sending')=>store.readSnapshot(db=>{
    for(const mid of messages)db.prepare('UPDATE message_recipients SET state=? WHERE membership_id=? AND message_id=?').run(state,memberId,mid);
  });
  const issue=(reason:'first'|'retry'|'newNotice'|'reissue')=>{
    if(reason==='retry'&&(!messages.length||!authorized())||reason==='newNotice'&&(!noticeIds.length||!authorized()))return;
    if(reason==='reissue'){
      memberId=scope().membershipId;
      messages=newCopies();
    }
    if(reason==='retry')inject('accepted');
    const prior=notices(),previous=tokens.length?issued():undefined;
    const admitted=noticeIds.map((nid):RuntimeNotice=>({id:nid,batchId:nid,message:'通知',state:'unknown',admitted:true,
      attempts:(prior.find(n=>n.id===nid)?.attempts??0)+1,attemptId:randomUUID(),effect:effectReader(store,room.id,id).capture()}));
    if(reason!=='retry'&&admitted.length)saveNotices([...prior.filter(n=>!noticeIds.includes(n.id)),...admitted]);
    const noticeAttempts=Object.fromEntries(notices().filter(n=>noticeIds.includes(n.id)).map(n=>[n.id,n.attemptId!]));
    tokens.push({id:randomUUID(),anchor:messages[0]??noticeIds[0]!});
    const destination={...target(),noticeAttempts};
    if(reason==='newNotice')saveRoomBatch(store,destination,token(),previous!.claims,noticeIds);
    else{
      claimRoomBatch(store,destination,copies(),token(),noticeIds);
      if(!active)for(const copy of copies())store.rooms.transition(copy,'unknown');
    }
  };
  issue('first');

  let tool='MCP_TOOL',layout='singleLine';
  const write=(change='complete')=>{
    const packet={room_receipt:change==='oldToken'?tokens.at(-2):token(),status:'received',room_id:room.id,
      messages:messages.map(message_id=>({message_id,message:'原文'})),notices:noticeIds.map(notice_id=>({notice_id,message:'通知'}))};
    if(change==='wrongOrder')packet.messages.reverse();
    const json=JSON.stringify(packet,null,layout==='pretty'?2:undefined);
    const header='Created At: 1970-01-01T01:00:00+01:00\nCompleted At: 1970-01-01T01:00:01+01:00\n';
    const content=kind==='prompt'?JSON.stringify({room_id:room.id,prompt_batch:token().id,messages:packet.messages}):
      change==='nested'?'{"history":[\n'+json+'\n]}':
      layout==='savedFile'?header+'The output was large and was saved to: file:///tmp/output':
      layout==='viewFile'?header+'Showing lines 1-1 of 1\n1: '+json:
      layout==='timestamped'?header+json:
      layout==='textBlocks'?[{type:'text',text:json.slice(0,31)},{type:'text',text:json.slice(31)}]:json;
    const row=JSON.stringify({type:kind==='prompt'?'USER_INPUT':tool,source:kind==='prompt'?'USER_EXPLICIT':'MODEL',
      status:'DONE',step_index:change==='laterStep'?5:4,content});
    writeFileSync(file,(change==='truncated'?row.slice(0,-2)+'\n'+row.slice(-2):row)+'\n');
  };
  write();
  const reads=new PatrolReads();
  let limited=false,scans=0;
  const ports:RoomRuntimePorts={
    allowed:()=>true,recover:async()=>{},body:message=>message.body,codexDirectCapable:()=>false,
    codexTransport:()=>{throw Error('不应调用 Codex');},wakeCodex:async()=>false,wake:()=>{},
    agyTranscript:(p,mid)=>agy.transcriptSource(p,mid),agyActivePromptIds:()=>active?new Set(messages):undefined,
    pendingNoticeReceipts:(rid,pid)=>broker.deliveryHealth.pendingNoticeReceipts(rid,pid),
    noticeOutcome:(p,nid,state,rid,attempt)=>{broker.deliveryHealth.acknowledge(rid,p.id,nid,state,undefined,attempt);},
    patrolReads:reads,
  };
  t.mock.method(reads,'claim',(bytes:number)=>{scans++;return limited?0:bytes;});
  let proven=0;
  const create=()=>{
    const runtime=new RoomRuntime(store,claude,ports),observe=runtime.observed.bind(runtime);
    t.mock.method(runtime,'observed',(...args:Parameters<typeof observe>)=>{
      const ok=observe(...args);
      if(ok)proven++;
      return ok;
    });
    return runtime;
  };
  let runtime=create();
  t.after(()=>runtime.stop());
  const patrol=new AgyForegroundPatrol(),budget=new PatrolReads();
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let clock=process.hrtime.bigint();
  t.mock.method(process.hrtime,'bigint',()=>clock);
  const tick=(ms:number)=>{clock+=BigInt(ms)*1000000n;t.mock.timers.tick(ms);};
  let step=5;
  const hook=(event:'Stop'|'PreInvocation'|'PostInvocation')=>({
    peer:peer(),endpoint:endpoint(),actor:actor(peer()),transcriptRoot:root,claimDeadline:performance.now()+1000,
    input:{event,conversation_id:peer().sessionId!,hook_pid:process.pid,started_at:Date.now(),cwd:home,
      transcript_path:file,initial_num_steps:step,invocation_num:0},
  });

  t.mock.method(services.runtime,'reconcile',async()=>false);
  const wake=()=>{
    const effect=effectReader(store,room.id,id).capture(x.id)!;
    const at=roomNoticeScope(room.id,scope().membershipId,peer(),endpoint().epoch,binding().epoch);
    const notice:RuntimeNotice={id:'terminal',state:'pending',message:'等待',scope:at,effect,source:'pair_anomaly',
      kind:'room:health:turn_failed',tier:4,factKey:'failed',waitingOnFailure:true,subjectSession:{id:x.id,sessionId:x.sessionId!}};
    saveNotices([...notices().filter(n=>n.id!==notice.id),notice]);
    store.setSetting('groupHealthFacts:'+x.id,{groupId:room.id,scope:effect.subject,issues:[],
      notices:[{id:notice.id,target:id,scope:at,fact:notice.factKey}]});
  };
  let viewer:Peer|undefined;
  const problems=()=>{
    const current=viewer??peer();
    if(current.enabled===false)return [];
    const view=broker.status(actor(current)) as {problems?:{code?:string;zh:string}[]};
    return view.problems??[];
  };
  const source=()=>agy.transcriptSource(peer(),scope().membershipId);
  const savedEndpoint=endpoint();
  let ticket:AgyHookTicket|undefined,alias:string|undefined;
  let pending:Promise<boolean>|undefined,pass=false,anchorOnly=false;
  const view=():View=>{
    const warnings=problems();
    const states=new Set(copies().map(n=>n.state));
    if(states.size>1)assert.fail('同一批次只结算了部分原文');
    const observed=issued()?.observedNotices??[];
    if(observed.length>0)assert.deepEqual(observed,noticeIds);
    return{source:source()?.origin??'',reading:!!pending,pass,fault:store.faults.hasPrefix(stage),
      copy:copies()[0]?.state??'',notice:noticeIds.length?observed.length?'observed':'unknown':'',
      proven,busy:peer().state==='busy',
      wakeVisible:warnings.some(p=>p.zh.includes('Gemini 前台')),batch:tokens.length,authorized:authorized(),
      checkWindow:warnings.some(p=>p.code==='agy_foreground_unverified')};
  };
  const run=async(trace:ReturnType<typeof modelTraces<View>>[number][1],name:string)=>{
    for(const [i,{event,state}] of trace.entries()){
      const why=name+' #'+i+' '+event;
      switch(event){
        case'message':case'prompt':case'notice':case'mixed':break;
        case'live':{

          const live=agy['live'] as Map<string,unknown>;
          live.set(room.id,{opened:{route:{...scope(),generation:epoch,sessionId:session},transcriptRoot:root}});
          t.after(()=>{live.clear();});
          break;
        }
        case'active':inject('sending');active=true;pass=false;break;
        case'release':for(const copy of copies())store.rooms.transition(copy,'unknown');active=false;pass=false;break;
        case'start':{
          const before=scans;
          limited=trace[i+1]?.event==='limited';
          const read=runtime.reconcile(peer());

          await Promise.resolve();
          if(scans!==before){
            pending=read;pass=false;
            if(anchorOnly){
              const hit=runtime['agyCursors'].get(id)!.cursor.batches.get(token().id)!;
              hit.shortIds=[token().anchor];
            }
          }else pass=await read;
          break;
        }
        case'apply':case'limited':
          if(pending){pass=await pending;pending=undefined;}
          break;
        case'batchError':{
          const fault=t.mock.method(store,'roomBatches',()=>{throw Error('批次查询中断');});
          runtime['agyCursors'].clear();
          pass=await runtime.reconcile(peer());
          assert.equal(fault.mock.callCount(),1);fault.mock.restore();break;
        }
        case'anchorOnly':anchorOnly=true;break;
        case'wholeIds':anchorOnly=false;layout='pretty';write();pass=false;break;
        case'newNotice':case'retry':case'reissue':{
          const before=tokens.length;
          issue(event);if(tokens.length!==before)pass=false;
          break;
        }
        case'oldToken':case'complete':case'nested':case'truncated':case'wrongOrder':case'laterStep':write(event);pass=false;break;
        case'GENERIC':case'CALL_MCP_TOOL':tool=event;write();pass=false;break;
        case'textBlocks':case'pretty':case'timestamped':case'savedFile':case'viewFile':layout=event;write();pass=false;break;
        case'restart':
          await runtime.stop();runtime=create();pass=false;break;
        case'missing':store.deactivate(id,endpoint().epoch);break;
        case'foreground':if(!endpoint())store.saveEndpoint(savedEndpoint);break;
        case'badRecord':{
          const record=files.foreground(scope(),peer(),endpoint(),root);
          files.set({...record,generation:''});break;
        }
        case'absent':unlinkSync(files['file'](scope()));break;
        case'symlink':{
          const logs=path.dirname(file);alias=logs+'-real';
          renameSync(logs,alias);symlinkSync(alias,logs,process.platform==='win32'?'junction':'dir');break;
        }
        case'disk':{
          const logs=path.dirname(file);
          unlinkSync(logs);renameSync(alias!,logs);files.foreground(scope(),peer(),endpoint(),root);break;
        }
        case'rebind':{
          const epoch=randomUUID();
          store.bindings.save({...binding(),epoch});store.saveEndpoint({...endpoint(),bindingEpoch:epoch});break;
        }
        case'generation':{
          const ep=endpoint(),epoch=randomUUID();
          store.deactivate(id,ep.epoch);store.saveEndpoint({...ep,epoch,runtimeId:epoch,address:'agy:'+epoch});
          if(notices().some(n=>n.id==='terminal'))wake();
          break;
        }
        case'switch':{
          const sessionId=randomUUID();
          file=fileFor(sessionId);
          store.updatePeer(id,{sessionId});store.bindings.save({...binding(),sessionId});
          store.saveEndpoint({...endpoint(),nativeSession:{interactive:true,transcriptPath:file}});
          background();pass=false;break;
        }
        case'move':{
          store.rooms.leave(room.id,id);
          const a=store.register(registration('codex','another')),b=store.register(registration('codex','new'));
          room=store.rooms.create([id,a.id,b.id]);background();pass=false;break;
        }
        case'leave':store.rooms.leave(room.id,id);pass=false;break;
        case'rejoin':store.rooms.join(room.id,id);background();pass=false;break;
        case'disable':case'enable':store.updatePeer(id,{enabled:event==='enable'});pass=false;break;
        case'wake':wake();break;
        case'roomPeer':viewer=x;break;
        case'outside':viewer=store.register(registration('codex','outside'));break;
        case'pause':store.rooms.setPaused(room.id,true);break;
        case'pre':step++;assert.ok(admitAgyHook(store,hook('PreInvocation')));break;
        case'sameStep':admitAgyHook(store,hook('PreInvocation'));break;
        case'rotateTranscript':
          renameSync(file,file+'.'+i);
          write();pass=false;break;
        case'captureStop':ticket=captureAgyStop(store,peer().sessionId!);assert.ok(ticket);break;
        case'stop':await services.agyForeground.hookEvent({...hook('Stop'),ticket:ticket!});break;
        case'post':{
          const context=hook('PostInvocation');
          await services.agyForeground.hookEvent({...context,ticket:admitAgyHook(store,context)!});break;
        }
        case'silence':tick(stopWindow);break;
        case'nativeEnd':appendFileSync(file,JSON.stringify({step_index:step,type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',content:'完成'})+'\n');break;
        case'patrol':patrol.probe(store,id,budget);break;
        case'budget':tick(stopWindow);break;
        case'fiveMinutes':tick(300000);break;
        default:assert.fail('未识别事件 '+event);
      }
      assert.deepEqual(view(),state,why);
      for(const copy of unrelated)assert.equal(store.rooms.delivery(copy)?.state,'unknown',why);
    }
  };
  return{run,store,peer,scope,source,runtime,endpoint,binding,room,file,root,files,write,copies,
    token,issued,notices,saveNotices,noticeIds,stage,scans:()=>scans};
}

for(const [name,trace] of modelTraces<View>('agyForeground'))test('Gemini 前台回执与轮次逐帧回放 '+name,async t=>{
  await setup(t,trace[0]!.event).run(trace,name);
});

test('Gemini 前台回退只采信唯一、同进程和同配置目录的当前绑定，坏记录不得降级',t=>{
  const f=setup(t,'message'),ep=f.endpoint(),binding=f.binding(),{store}=f;
  assert.equal(f.source()?.origin,'endpoint');
  for(const change of [{pid:ep.pid!+1},{procStart:'旧进程'},{mode:'agy-acp' as const},{configHome:path.dirname(f.root.rawRoot)},
    {bindingEpoch:randomUUID()},{pendingContext:true as const},{nativeSession:{transcriptPath:path.join(f.root.rawRoot,'transcript.jsonl')}}]){
    store.saveEndpoint({...ep,...change});assert.equal(f.source(),undefined);
  }
  store.saveEndpoint(ep);
  const other=randomUUID();
  store.saveEndpoint({...ep,epoch:other});assert.equal(f.source(),undefined);
  store.deactivate(ep.peerId,other);
  for(const change of [{active:false},{sessionId:randomUUID()},{transitioning:true}]){
    store.bindings.save({...binding,...change});assert.equal(f.source(),undefined);
  }
  store.bindings.save(binding);
  const record=f.files.foreground(f.scope(),f.peer(),ep,f.root);
  f.files.set({...record,sessionId:randomUUID()});assert.equal(f.source(),undefined);
  f.files.set({...record,transcriptRoot:{...record.transcriptRoot!,ino:'1'}});
  assert.equal(f.source(),undefined);
});

test('Gemini 回执读取期间替换来源或等长重写都会丢弃命中，静止负证据不重复读取',async t=>{
  const f=setup(t,'message'),read=()=>f.runtime.reconcile(f.peer());
  const first=read();await Promise.resolve();
  const disk=f.files.foreground(f.scope(),f.peer(),f.endpoint(),f.root);
  assert.equal(await first,false);
  assert.equal(f.copies()[0]!.state,'unknown');
  const second=read();await Promise.resolve();
  f.write('wrongOrder');utimesSync(f.file,11111,11111);
  assert.equal(await second,false);
  assert.equal(f.store.faults.hasPrefix(f.stage),true);
  assert.equal(await read(),true);assert.equal(f.copies()[0]!.state,'unknown');
  const before=f.scans();
  assert.equal(await read(),true);assert.equal(f.scans(),before);
  f.files.set({...disk,generation:randomUUID()});
  assert.equal(await read(),true);assert.ok(f.scans()>before);
  f.write();utimesSync(f.file,22222,22222);
  assert.equal(await read(),true);assert.equal(f.copies()[0]!.state,'contextObserved');
});

for(const mode of ['current','legacy','legacyRetry','newAttempt'] as const)
  test('Gemini 混合回执独立核对通知与正文 '+mode,async t=>{
    const f=setup(t,'mixed'),retry=mode==='newAttempt'||mode==='legacyRetry';
    const key=batchKey(f.token().anchor),old=f.issued()!;
    if(mode==='legacy'||mode==='legacyRetry')
      f.store.setSetting(key,{[f.scope().membershipId]:{...old,noticeAttempts:undefined}});
    if(retry)f.saveNotices(f.notices().map(n=>({...n,attemptId:randomUUID(),attempts:2})));
    assert.equal(await f.runtime.reconcile(f.peer()),true);
    assert.ok(f.copies().every(copy=>copy.state==='contextObserved'));
    assert.deepEqual(f.issued()?.observedNotices??[],retry?[]:f.noticeIds);
    assert.ok(f.notices().every(n=>n.state===(retry?'unknown':'submitted')));
  });

test('Gemini 暂停期间可补证已递送的纯通知，禁用时不能核验',async t=>{
  const f=setup(t,'notice'),{store}=f;
  store.updatePeer(f.peer().id,{enabled:false});
  assert.equal(await f.runtime.reconcile(f.peer()),false);
  store.updatePeer(f.peer().id,{enabled:true});store.rooms.setPaused(f.room.id,true);
  assert.equal(await f.runtime.reconcile(f.peer()),true);
  assert.deepEqual(f.issued()?.observedNotices,f.noticeIds);
});

test('Gemini 只接受完整的顶层领取包，拒绝嵌套、历史、错误文本块及额外通知',()=>{
  const steps=new Map([['token',{step:4,messages:['m'],notices:['n']}]]);
  const packet={status:'received',room_receipt:{id:'token',anchor:'m'},
    messages:[{message_id:'m',message:'原文'}],notices:[{notice_id:'n',message:'通知'}]};
  const text=JSON.stringify(packet);
  for(const content of [JSON.stringify({toolInput:packet}),JSON.stringify({history:[packet]},null,2),
    text+'\n'+text,[{type:'text',text},{type:'image',text:''}],JSON.stringify({...packet,status:'held'}),
    JSON.stringify({...packet,notices:[...packet.notices,{notice_id:'n2',message:'多余'}]}),
    JSON.stringify({...packet,notices:[{notice_id:'n'}]}),JSON.stringify({...packet,messages:[{message_id:'m',message:1}]})])
    assert.equal(agyPickupReceipt(content,4,steps),undefined);
});

test('Gemini 读取后绑定指向其他会话时不得提交，恢复后可以重新核验',async t=>{
  const f=setup(t,'message'),binding=f.binding(),read=f.runtime.reconcile(f.peer());
  await Promise.resolve();
  f.store.bindings.save({...binding,sessionId:randomUUID()});
  assert.equal(await read,false);
  assert.equal(f.copies()[0]!.state,'unknown');
  f.store.bindings.save(binding);
  assert.equal(await f.runtime.reconcile(f.peer()),true);
  assert.equal(f.copies()[0]!.state,'contextObserved');
});
