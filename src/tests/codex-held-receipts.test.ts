import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {modelTraces} from './support/model-traces.js';
import {directScope} from '../hosts/codex/codex-direct.js';
import {assertCodexWorkIdle,assertNoPendingCodexWork} from '../hosts/codex/codex-runtime-work.js';
import type {CodexRefreshDelivery} from '../broker/lifecycle/codex-refresh-delivery.js';
import {RpcClient} from '../ipc/rpc.js';
import {BridgeError,RuntimeRecoveryHold} from '../shared/errors.js';
import {saveRoomBatch} from '../broker/rooms/runtime.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {codexWakeScope} from '../hosts/codex/codex-wake.js';
import {managedMarker} from '../install/installation.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import type {CodexRestartOptions,CodexThread} from '../hosts/codex/adapter.js';
import type {Endpoint,Peer} from '../types.js';

function setup(t:TestContext){
  const f=fixture(t),thirdInput=registration('codex','third');
  const third=f.store.register({...thirdInput,endpoint:{...thirdInput.endpoint,address:'unix://third',epoch:'third'}});
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  const room=f.store.rooms.create([f.c.id,f.x.id,third.id]);
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  f.broker.installRoomSupport();
  const claim=(callId:string,target=f.x)=>{
    const message=f.store.rooms.accept({roomId:room.id,senderId:f.c.id,expectedRevision:f.store.rooms.room(room.id)!.revision,
      callId,body:'待核验原文 '+callId,addressees:[{peerId:target.id,replyRequired:false}]}).message;
    const copy=f.store.rooms.deliveryFor(message.id,target.id)!,endpoint=f.store.endpoint(target.id)!,token={id:randomUUID(),anchor:message.id};
    assert.ok(f.store.rooms.claim(copy,endpoint.epoch,copy.attempts));
    saveRoomBatch(f.store,{membershipId:copy.membershipId,sessionId:target.sessionId!,epoch:endpoint.epoch,transport:'codex'},token,
      [{id:message.id,claim:{attempts:1,epoch:endpoint.epoch}}]);
    return{message,token,copy:()=>f.store.rooms.deliveryFor(message.id,target.id)!};
  };
  const history=(sessionId:string,packets:ReturnType<typeof claim>[]=[]):CodexThread=>{
    const file=path.join(f.broker.home,sessionId+'.jsonl');
    const rows:unknown[]=[{type:'session_meta',payload:{id:sessionId}}];
    for(const packet of packets)rows.push(
      {type:'response_item',payload:{type:'function_call',namespace:'claude',name:'receive_messages',call_id:packet.message.id}},
      {type:'response_item',payload:{type:'function_call_output',call_id:packet.message.id,output:JSON.stringify({room_receipt:packet.token,messages:[{message_id:packet.message.id}]})}});
    writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
    return{id:sessionId,cwd:f.x.cwd,path:file,turns:[]};
  };
  return{...f,room,third,claim,history};
}

for(const partner of [false,true])for(const preflight of [false,true])test('房间重启补证 sending，unknown 保留可见且支持重复刷新：'+partner+'/'+preflight,async t=>{
  const f=setup(t),positive=f.claim('positive'),absent=f.claim('absent');
  f.store.rooms.transition(absent.copy(),'unknown');
  const before=absent.copy(),thread=f.history('x',[positive]),selector={peer_id:f.x.id,target_member_id:f.x.id,...(partner?{partner:true,actor:{host:'claude' as const,sessionId:'c',callId:'restart'}}:{})};

  t.mock.method(f.codex,'reconcile',async()=>[{messageId:positive.message.id,roomReceipt:positive.token,itemId:'output',turnId:'turn'}]);
  if(preflight)await f.broker.dispatch('codex.restart.target',selector);
  let stops=0;
  (f.codex as any).restart=async(peer:Peer,endpoint:Endpoint,guard:(stage?:'prepare')=>void,options:CodexRestartOptions)=>{
    guard('prepare');
    if(!stops){assert.throws(guard,{code:'delivery_unsettled'});await options.verifyDelivery!(thread);}
    guard();stops++;
    f.store.adopt(peer.id,registration('codex','x',{state:'ready',endpoint:{...endpoint,epoch:'replacement-'+stops,address:'unix://replacement-'+stops}}));
    return{oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol'}};
  };
  assert.equal((await f.broker.dispatch('codex.restart',selector) as any).restarted,true);
  assert.equal(positive.copy().state,'contextObserved');assert.deepEqual(absent.copy(),before);
  const retained=f.store.rooms.retainedUnknownFacts(before.membershipId,'x');
  assert.deepEqual(retained,{ids:[absent.message.id],total:1});
  assert.equal(f.store.restartUnsettled(f.x.id),undefined);
  assert.equal((await f.broker.dispatch('codex.restart',selector) as any).restarted,true);
  assert.equal(stops,2);assert.deepEqual(absent.copy(),before);assert.equal(f.codex.delivered.length,0);
  assert.equal(f.store.rooms.claim(before,'late-attempt',before.attempts),false);
  f.store.rooms.transition(before,'runtimeQueued');
  assert.equal(f.store.restartUnsettled(f.x.id)?.id,absent.message.id);
});

for(const childProof of [false,true])test('房间根进程只凭同次原生子线程证明放行未知副本：'+childProof,async t=>{
  const f=setup(t),root=f.store.peer(f.x.id),endpoint=f.store.endpoint(root.id)!;
  const child=f.store.register(registration('codex','child',{kind:'subagent',parentId:'x',state:'ready',endpoint:{...endpoint,epoch:'child',runtimeId:endpoint.runtimeId}}));
  t.mock.method(f.codex,'observe',async()=>{});
  f.store.rooms.join(f.room.id,child.id);
  const packet=f.claim('child-unknown',child);f.store.rooms.transition(packet.copy(),'unknown');
  const positive=f.claim('child-sending',child);
  t.mock.method(f.codex,'reconcile',async(peer:Peer)=>peer.id===child.id?[{messageId:positive.message.id,roomReceipt:positive.token,itemId:'child-output',turnId:'child-turn'}]:[]);
  const before=packet.copy(),rootThread=f.history('x'),childThread=f.history('child');let stopped=0;
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:(stage?:'prepare')=>void,options:CodexRestartOptions)=>{
    guard('prepare');assert.throws(guard,{code:'delivery_unsettled'});
    assert.deepEqual(options.deliveryChildren,['child']);
    await options.verifyDelivery!(rootThread,childProof?[childThread]:[]);guard();stopped++;
    return{oldPid:1,pid:2,resumed:{model:'gpt-6.1-sol'}};
  };
  if(childProof){
    assert.equal((await f.broker.dispatch('codex.restart',{peer_id:root.id}) as any).restarted,true);
    assert.equal(stopped,1);assert.equal(f.store.subagentRestartUnsettled(child.id),undefined);
  }else{await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:root.id}),{code:'delivery_unsettled'});assert.equal(stopped,0);}
  assert.deepEqual(packet.copy(),before);assert.equal(f.codex.delivered.length,0);
  assert.equal(positive.copy().state,'contextObserved');
});

test('子线程核验期间出现新的未知投递时保留根唤醒预约',async t=>{
  const f=setup(t),root=f.store.peer(f.x.id),endpoint=f.store.endpoint(root.id)!;
  const child=f.store.register(registration('codex','child',{kind:'subagent',parentId:'x',state:'ready',endpoint:{...endpoint,epoch:'child'}}));
  t.mock.method(f.codex,'observe',async()=>{});
  f.store.rooms.join(f.room.id,child.id);
  const arrive=(id:string)=>{
    const packet=f.claim(id,child);f.store.rooms.transition(packet.copy(),'unknown');
    const copy=f.store.rooms.deliveryFor(packet.message.id,root.id)!;
    assert.ok(f.store.rooms.claim(copy,endpoint.epoch,0));
    f.store.rooms.transition(f.store.rooms.deliveryFor(packet.message.id,root.id)!,'contextObserved');
    return packet;
  };
  const first=arrive('first');
  const key='codexWake:'+root.id,wake={scope:codexWakeScope(root,endpoint,f.store.cooperationFor(root.id)!),anchor:'wake',attempts:1,at:1};
  f.store.setSetting(key,wake);
  let verified=false;
  t.mock.method(f.broker as any,'verifyCodexRestartHistory',async()=>{
    arrive('late');
    verified=true;return new Set([first.message.id]);
  });
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:()=>void,options:CodexRestartOptions)=>{
    await options.verifyDelivery!(f.history('x'),[f.history('child')]);guard();
  };
  await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:root.id}),{code:'delivery_unsettled'});
  assert.ok(verified);assert.deepEqual(f.store.setting(key),wake);
});

test('恢复摘要只计同次退役，兼容旧单条记录，超过展示上限的损坏证明仍须报告',t=>{
  const {claim,store}=setup(t),rooms=store.rooms;
  const copies=['旧版','无证明','过代','新版'].map(id=>{
    const item=claim(id);
    rooms.transition(item.copy(),'unknown');
    return item.copy();
  });
  const first=copies[0]!,stale=copies[2]!,last=copies[3]!,member=first.membershipId;
  const proof={membershipId:member,sessionId:'x',attempts:first.attempts,epoch:first.epoch,updatedAt:first.updatedAt,retired:true};
  store.setSetting('roomLegacyDelivery:'+first.messageId,proof);
  store.setSetting('roomLegacyDelivery:'+stale.messageId,{[member]:{...proof,updatedAt:stale.updatedAt,attempts:stale.attempts+1}});
  rooms.recordVerifiedRetirement(last,{sessionId:'x'});
  assert.deepEqual(rooms.retainedUnknownFacts(member,'x',1),{ids:[first.messageId],total:2});
  assert.deepEqual(rooms.retainedUnknownFacts(member,'x',0),{ids:[],total:2});
  assert.deepEqual(rooms.retainedUnknownFacts(member,null),{ids:[],total:0});
  const key='roomLegacyDelivery:'+last.messageId;
  store.setSetting(key,[]);
  assert.throws(()=>rooms.retainedUnknownFacts(member,'x',1),{code:'record_invalid'});
  store.deleteSetting(key);
  assert.deepEqual(rooms.retainedUnknownFacts(member,'x'),{ids:[first.messageId],total:1});
});

test('同一广播的退役事实按成员代次隔离，恢复事实只列有界编号且不含正文',async t=>{
  const f=setup(t),first=f.claim('retained-first');f.store.rooms.transition(first.copy(),'unknown');
  const copy=first.copy(),original=f.store.peer(f.x.id);
  f.store.updatePeer(f.x.id,{enabled:false});
  f.store.recordLegacyCodexRetirement(original,f.store.endpoint(f.x.id)!,new Map([[copy.messageId,copy]]));
  assert.equal(f.store.rooms.isRetiredUnknown(copy,original.sessionId!),false);
  f.store.updatePeer(f.x.id,{enabled:true});
  f.store.recordLegacyCodexRetirement(original,f.store.endpoint(f.x.id)!,new Map([[copy.messageId,copy]]));
  const other=f.store.rooms.deliveryFor(first.message.id,f.third.id)!;
  assert.ok(f.store.rooms.claim(other,'third',0));
  f.store.rooms.transition(other,'unknown');
  const otherCopy=f.store.rooms.deliveryFor(first.message.id,f.third.id)!;
  f.store.updatePeer(f.third.id,{owner:'nxbridge'});
  f.store.recordLegacyCodexRetirement(f.store.peer(f.third.id),f.store.endpoint(f.third.id)!,new Map([[otherCopy.messageId,otherCopy]]));
  assert.equal(f.store.rooms.retainedUnknownFacts(otherCopy.membershipId,'third').total,1);
  assert.equal(f.store.rooms.retainedUnknownFacts(copy.membershipId,'x').total,1);
  assert.equal(f.store.rooms.retainedUnknownFacts(copy.membershipId,'other-session').total,0);
  const facts=f.broker.recovery.facts({host:'codex',sessionId:original.sessionId!,callId:'retained-facts'})!.text;
  assert.match(facts,/retained unknown.*not replayed/);assert.ok(facts.includes(first.message.id.slice(0,8)));assert.ok(!facts.includes(first.message.body));
  f.store.rooms.leave(f.room.id,f.x.id);const member=f.store.rooms.join(f.room.id,f.x.id);
  assert.deepEqual(f.store.rooms.retainedUnknownFacts(member.id,'x'),{ids:[],total:0});
});

for(const subscribed of [false,true])for(const pending of [false,true])test('巡检只为待投递工作重接缺少订阅的活动端点：'+subscribed+'/'+pending,async t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.x.id)!;
  const mail=pending?f.store.rooms.accept({roomId:f.room.id,senderId:f.c.id,expectedRevision:f.store.rooms.room(f.room.id)!.revision,
    callId:'pending-reconnect',body:'实际待投递工作',addressees:[{peerId:f.x.id,replyRequired:false}]}).message:undefined;
  saveManagedRuntime(f.broker.home,{id:randomUUID(),peerId:f.x.id,sessionId:'x',owner:managedMarker(f.broker.home),kind:'owned',
    state:'ready',endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:Date.now()});
  let subscribedNow=subscribed;t.mock.method(f.codex,'hasSubscription',()=>subscribedNow);
  const attach=f.codex.attach.bind(f.codex);
  t.mock.method(f.codex,'attach',async(peer:Peer,target:Endpoint)=>{const result=await attach(peer,target);subscribedNow=true;return result;});
  let ingress=0;t.mock.method(f.broker as any,'restoreOwnedCodexIngress',async()=>{ingress++;});
  for(let pass=0;pass<3;pass++)await (f.broker as any).restoreOwnedCodexRoutes();
  const expected=!subscribed&&pending?1:0;
  assert.equal(ingress,expected);assert.equal(f.codex.attached.length,expected);
  if(mail&&expected){
    await (f.broker as any).roomServices.runtime.jobs.get(f.x.id);
    assert.equal(f.store.rooms.deliveryFor(mail.id,f.x.id)?.attempts,1);
    assert.equal(f.codex.injected.length,1);
  }
  assert.equal(f.codex.created.length,0);assert.equal(f.codex.ensured,0);
});

test('启动后的普通恢复不能因为单条旁观积压而冷恢复房间成员',async t=>{
  const f=setup(t),id=f.x.id,endpoint=f.store.endpoint(id)!;
  saveManagedRuntime(f.broker.home,{id:randomUUID(),peerId:id,sessionId:'x',owner:managedMarker(f.broker.home),kind:'owned',
    state:'ready',endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:Date.now()});
  const packet=f.store.rooms.accept({roomId:f.room.id,senderId:f.c.id,expectedRevision:f.store.rooms.room(f.room.id)!.revision,
    callId:'passive',body:'旁观内容',addressees:[{peerId:f.third.id,replyRequired:false}]}).message;
  let checked=0,resumed=0;
  f.codex.hasSubscription=()=>false;
  Object.assign(f.codex,{attach:async(_peer:Peer,_target:Endpoint,options:{beforeColdResume:()=>void})=>{
    checked++;options.beforeColdResume();resumed++;
  }});
  const route=f.broker as any;
  await route.restoreOwnedCodexRoutes([id],'startup');
  await route.memberLifecycle.schedulePairedRecovery(id,true);
  assert.equal(checked,1);assert.equal(resumed,0);assert.equal(route.memberLifecycle.retryPending(id),false);
  assert.equal(f.store.rooms.deliveryFor(packet.id,id)?.attempts,0);
});

for(const hook of [false,true])test('当前会话的完整历史不能证明另一会话的房间尝试缺席：'+hook,async t=>{
  const f=setup(t),packet=f.claim('previous-context');f.store.rooms.transition(packet.copy(),'unknown');
  if(hook)saveRoomBatch(f.store,{membershipId:packet.copy().membershipId,sessionId:'x',epoch:packet.copy().epoch!,transport:'codex'},packet.token,
    [{id:packet.message.id,claim:{attempts:1,epoch:packet.copy().epoch!}}],[],{turnId:'old-turn',toolUseId:'old-tool',carrier:'mcp',fingerprint:'issued-old-frame'});
  const before=packet.copy();f.store.updatePeer(f.x.id,{sessionId:'next-context'});
  const thread=f.history('next-context');let stopped=0;
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:(stage?:'prepare')=>void,options:CodexRestartOptions)=>{
    guard('prepare');await options.verifyDelivery!(thread);guard();stopped++;
  };
  await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:f.x.id}),{code:'delivery_unsettled'});
  assert.equal(stopped,0);assert.deepEqual(packet.copy(),before);assert.equal(f.codex.delivered.length,0);
});

for(const [name,frames] of modelTraces<{stopped:boolean;proof:string}>('refreshDelivery'))test('Quint 维护投递核验 '+name,async t=>{
  const f=setup(t),peer=f.store.peer(f.x.id),endpoint=f.store.endpoint(peer.id)!,thread=f.history(peer.sessionId!);
  const member=f.store.cooperationFor(peer.id)!,scope=codexWakeScope(peer,endpoint,member);
  const direct='codexDirect:'+peer.id,wake='codexWake:'+peer.id,child='subagentCompletions:'+peer.id;
  const old={...endpoint,epoch:'previous',active:false,pid:2147483647,procStart:'1',managedSessionId:peer.sessionId!};
  let gate:CodexRefreshDelivery=(f.broker as any).refreshDelivery();
  let packet:ReturnType<typeof f.claim>|undefined,queued=false,active=false,submitting=false;
  const rpc=new RpcClient(message=>queueMicrotask(()=>rpc.receive({id:message.id,result:{
    data:queued&&message.method==='thread/queue/list'?[{id:'input'}]:[]}})),()=>{});
  t.after(()=>rpc.close());
  const delivery=()=>gate.guard(peer,false);
  let queuedId:string|undefined;
  const preserved=()=>{
    if(!queuedId)return;
    const copy=f.store.rooms.deliveryFor(queuedId,peer.id)!;
    assert.equal(copy.state,'accepted');assert.equal(copy.attempts,0);assert.equal(copy.eligibility,'ready');
  };
  for(const {event,state} of frames){
    switch(event){
      case'init':case'oldResult':case'timeout':case'quiet':case'recheck':case'reopen':break;
      case'orphanWake':case'priorWake':
        if(event==='priorWake')f.store.saveEndpoint(old);
        f.store.setSetting(wake,{scope:codexWakeScope(peer,old,member),anchor:'msg',turnId:'turn',attempts:1,at:1});
        break;
      case'probe':
        await assert.rejects(gate.verify(peer,endpoint,thread,undefined,delivery),error=>
          error instanceof BridgeError&&error.code==='delivery_unsettled'&&(error instanceof RuntimeRecoveryHold)===(state.proof==='retry'));
        break;
      case'priorExit':{
        const proof=await (f.broker as any).priorWakeProof(peer,endpoint,true);
        assert.ok(proof);
        gate=(f.broker as any).refreshDelivery(proof);
        await gate.verify(peer,endpoint,thread,undefined,delivery);
        break;
      }
      case'unsent':
        queuedId=f.store.rooms.accept({roomId:member.id,senderId:f.c.id,expectedRevision:f.store.rooms.room(member.id)!.revision,
          body:name,callId:name,addressees:[{peerId:f.third.id,replyRequired:false}]}).message.id;
        preserved();assert.equal(f.store.refreshCopies(peer).length,0);
        assert.equal(f.store.refreshCopies({...peer,kind:'subagent'}).length,1);break;
      case'attempted':
        packet=f.claim(name);assert.ok(f.store.rooms.transition(packet.copy(),'accepted'));
        assert.equal(packet.copy().attempts,1);break;
      case'park':{
        const value=f.store.setting<object>(direct)!;
        f.store.setSetting(direct,{...value,attempts:[],parked:[packet!.message.id]});break;
      }
      case'sending':case'held':case'unknown':case'prior':case'direct':case'partial':{
        packet??=f.claim(name);
        const {message,token,copy}=packet;
        if(event==='sending')break;
        f.store.rooms.transition(copy(),event==='held'?'held':'unknown');
        if(event==='prior')saveRoomBatch(f.store,{membershipId:member.membershipId!,sessionId:'prior',epoch:endpoint.epoch,transport:'codex'},
          token,[{id:message.id,claim:{attempts:1,epoch:endpoint.epoch}}]);
        if(event==='partial')appendFileSync(thread.path!,JSON.stringify({type:'response_item',payload:{
          type:'function_call',namespace:'claude',name:'receive_messages',call_id:'nxbridge-room-'+token.id}})+'\n','utf8');
        if(event==='direct'||event==='partial')f.store.setSetting(direct,{
          scope:JSON.stringify([directScope(member.id,member.membershipId!),JSON.stringify([peer.sessionId,endpoint.epoch])]),
          attempts:[{id:message.id,roomReceipt:token,callId:'nxbridge-room-'+token.id,expected:{attempts:1,epoch:endpoint.epoch}}]});
        break;
      }
      case'hidden':(f.store.rooms as any).markPastDelivery(packet!.copy());break;
      case'archivedHeld':f.store.rooms.leave(member.id,peer.id);break;
      case'retired':f.store.rooms.recordVerifiedRetirement(packet!.copy(),{sessionId:thread.id});break;
      case'changed':{
        if(packet){

          assert.ok(f.store.rooms.transition(packet.copy(),'contextObserved'));
          packet=f.claim(name+'-new');
          assert.ok(f.store.rooms.transition(packet.copy(),'unknown'));
        }else f.store.setSetting(wake,{scope,anchor:'msg',turnId:'later',attempts:2,at:2});
        break;
      }
      case'receipt':case'continuation':
        if(event==='receipt')f.store.rooms.transition(packet!.copy(),'contextObserved');

        f.store.setSetting(direct,{scope:JSON.stringify([directScope(member.id,member.membershipId!),JSON.stringify([peer.sessionId,endpoint.epoch])]),
          attempts:[],continuation:{at:0,anchor:'msg',attempts:0}});break;
      case'continued':(f.broker as any).codexDirect.continued(peer,endpoint,'new');break;
      case'childCopy':f.store.setSetting(child,{scope,pending:[{key:'child',offered:true,notified:true}]});break;
      case'none':f.store.setSetting(child,null);f.store.setSetting(wake,null);break;
      case'queue':queued=true;break;
      case'active':queued=false;active=true;break;
      case'submitting':submitting=true;(f.broker as any).codexWakeWork.set(peer.id,Promise.resolve());break;
      case'idle':submitting=false;active=false;(f.broker as any).codexWakeWork.delete(peer.id);break;
      case'wake':case'retryWake':case'uncertainWake':
        f.store.setSetting(wake,{scope,anchor:'msg',at:1,attempts:event==='wake'?1:3,...(event==='retryWake'?{error:'reply lost',exhausted:true}:{}),
          ...(event==='uncertainWake'?{error:'timeout'}:{turnId:'turn'})});break;
      case'terminal':case'history':case'priorAbsent':{
        const loaded=new Set([thread.id,...(event==='priorAbsent'?[]:['prior'])]);
        const verify=async()=>{
          delivery();
          await gate.verify(peer,endpoint,{...thread,turns:[{id:'turn',status:'interrupted',items:[]}]},loaded,delivery);
        };
        if(submitting||state.proof==='none'||state.proof==='parked')await assert.rejects(verify,{code:'delivery_unsettled'});
        else await verify();
        break;
      }
      case'stop':{
        const stop=async()=>{
          assertCodexWorkIdle({...thread,status:{type:active?'active':'idle'}});
          await assertNoPendingCodexWork(rpc,thread.id);
          gate.guard(peer,true);
        };
        if(state.stopped)await stop();
        else await assert.rejects(stop,{code:active?'session_busy':'delivery_unsettled'});
        preserved();break;
      }
      default:assert.fail(event);
    }
  }
  assert.equal(f.codex.delivered.length,0);
});

test('房间调用只留下输出时，内存预约已消失也不能为批次中任一领取证明缺席',async t=>{
  const f=setup(t),a=f.claim('a'),b=f.claim('b'),ep=f.store.endpoint(f.x.id)!;
  for(const packet of [a,b])assert.ok(f.store.rooms.transition(packet.copy(),'unknown'));
  saveRoomBatch(f.store,{membershipId:a.copy().membershipId,sessionId:'x',epoch:ep.epoch,transport:'codex'},a.token,
    [a,b].map(p=>({id:p.message.id,claim:{attempts:1,epoch:ep.epoch}})));
  const thread=f.history('x');
  appendFileSync(thread.path!,JSON.stringify({type:'response_item',payload:{
    type:'function_call_output',output:'{}',call_id:'nxbridge-room-'+a.token.id}})+'\n','utf8');
  const peer=f.store.peer(f.x.id),copies=new Map(f.store.refreshCopies(peer).map(copy=>[copy.id,copy]));
  const absent=await (f.broker as any).verifyCodexRestartHistory(peer,thread,()=>{},undefined,undefined,copies);
  const retire=await (f.broker as any).verifyCodexRestartHistory(peer,thread,()=>{});
  for(const packet of [a,b]){
    assert.equal(absent.has(packet.message.id),false);
    assert.equal(retire.has(packet.message.id),true);
    assert.equal(packet.copy().state,'unknown');
  }
});

test('维护不能用空历史核销无原资格的消息，或让旧房间尝试覆盖新回执',async t=>{
  const f=setup(t),packet=f.claim('unattributed'),peer=f.store.peer(f.x.id);
  f.store.rooms.transition(packet.copy(),'unknown');
  f.store.setSetting('roomBatch:'+packet.message.id,null);
  const gate:CodexRefreshDelivery=(f.broker as any).refreshDelivery();
  await assert.rejects(gate.verify(peer,f.store.endpoint(peer.id)!,f.history('x'),new Set(['x']),()=>{}),{code:'delivery_unsettled'});
  assert.throws(()=>gate.guard(peer,true),{code:'delivery_unsettled'});
  assert.equal(packet.copy().state,'unknown');
});
