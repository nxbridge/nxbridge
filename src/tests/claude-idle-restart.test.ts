import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setImmediate as turn} from 'node:timers/promises';
import {managedRecoveryKey,type ManagedIncident} from '../broker/recovery/managed-recovery.js';
import {CLAUDE_POLICY_OFFER_MS,type OwnedClaudePolicy} from '../broker/lifecycle/claude-launch-policy.js';
import {formationActivationKey} from '../storage/settings.js';
import {saveNativeOwnership} from '../process/owned-native.js';
import {atomicJson} from '../shared/files.js';
import type {Endpoint,Peer} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

interface Ticket {incident_id:string;evidence_revision:string}
interface Result {incident?:Ticket&{state?:string};message?:string}
function setup(t:TestContext){
  const base=fixture(t),{store,broker,x,claude}=base,home=broker.home,life=lifecycle(broker),sessionId=randomUUID();
  const input=registration('claude',sessionId,{state:'ready'});
  input.endpoint={...input.endpoint,epoch:randomUUID(),configHome:home,procStart:'idle-fixture'};
  const peer=store.updatePeer(store.register(input).id,{owner:'nxbridge'}),id=peer.id;
  const room=store.rooms.create([x.id,id]),member=store.rooms.membership(room.id,id)!;
  const ep=()=>store.endpoint(id)!,endpoint=ep(),source={peerId:x.id,membershipId:store.rooms.membership(room.id,x.id)!.id,sessionId:x.sessionId};
  const record=path.join(home,'sessions',endpoint.pid+'.json'),project=path.join(home,'projects','fixture');
  const native={pid:endpoint.pid!,procStart:endpoint.procStart!,sessionId,unwatched:true,status:'idle',kind:'bg'};
  atomicJson(record,native);mkdirSync(project,{recursive:true});
  const history=path.join(project,sessionId+'.jsonl');
  const empty=()=>writeFileSync(history,JSON.stringify({type:'custom-title',sessionId,customTitle:'空闲验证'})+'\n','utf8');
  const launchId=randomUUID(),handle='idle-handle';
  saveNativeOwnership({version:1,id:launchId,home,peerId:id,configHome:home,phase:'bound',createdAt:Date.now(),sessionId,handle,
    native:{pid:endpoint.pid!,startedAt:endpoint.procStart!}});
  const key='ownedClaudePolicy:'+id,policy=()=>store.setting<OwnedClaudePolicy>(key)!;
  const reservation=randomUUID(),context=JSON.stringify([endpoint.pid,endpoint.procStart,endpoint.bindingEpoch]);
  store.setSetting(formationActivationKey(id),{planId:'plan',kind:'new',state:'submitted',membershipId:member.id,sessionId:null,
    source,permission:'prompting',roomId:room.id,creationRuntimeId:launchId,policyReservation:reservation});
  store.setSetting(key,{reservation,sessionId,context,endpointEpoch:endpoint.epoch,inboundAccept:true,creationRuntimeId:launchId,
    failure:{at:Date.now(),code:'claude_policy_unverified',message:'等待设置'}});
  const age=()=>store.setSetting(key,{...policy(),failure:{...policy().failure,at:Date.now()-CLAUDE_POLICY_OFFER_MS}});
  const patch=(fields:Partial<Endpoint>)=>store.saveEndpoint({...ep(),...fields});
  const snapshot=()=>patch({nativeHealth:{turnId:'end',state:'ready',tools:[],lastEventAt:1,lastProgressAt:1},
    nativeBackground:{tasks:0,crons:0,observedAt:2}});
  const copy=store.rooms.accept({roomId:room.id,senderId:x.id,callId:'queued',body:'待处理',expectedRevision:room.revision,
    addressees:[{peerId:id,replyRequired:false}]}).deliveries[0]!;
  const actor={host:x.host,memberId:x.id,sessionId:x.sessionId!,callId:'recover'};
  const request=(action:string,ticket?:Ticket)=>broker.dispatch('partner.recover',{actor,target_member_id:id,action,...ticket,reason:'启动核验超时'}) as Promise<Result>;
  const preview=async()=>request('preview'),retry=(ticket?:Ticket)=>request('retry',ticket);
  const incident=()=>store.setting<ManagedIncident>(managedRecoveryKey(id));
  const hooks={before:()=>{},after:()=>{},skip:false};
  const discover=claude.discover.bind(claude);
  claude.discover=async sid=>{
    const resumed=(await discover(sid))!;
    return {...resumed,endpoint:{...resumed.endpoint,configHome:home,procStart:'successor',epoch:randomUUID()}};
  };
  Object.assign(claude,{
    inspectIdleRestart:async()=>{},preflightRestart:async()=>{},assertIdleWorkload:async()=>{},
    release:async(target:Peer,check:(a:unknown)=>Promise<()=>void>)=>{
      if(hooks.skip)return;
      const commit=await check({status:'idle',pid:endpoint.pid,id:handle});
      hooks.before();commit();claude.released.push(target);hooks.after();
    },
  });
  return {...base,peer,native,record,ep,copy,policy,incident,hooks,life,preview,retry,age,patch,history,empty,snapshot};
}

test('房间中误判的后台定期复查，等待期间出现原生审批或接管时不解除',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),id=f.peer.id;
  f.store.setSetting(formationActivationKey(id),null);
  f.store.setSetting('ownedClaudePolicy:'+id,{...f.policy(),verified:true,failure:undefined});
  f.patch({managedSessionId:f.peer.sessionId!});
  f.store.updatePeer(id,{state:'needsHuman'});
  let probes=0;
  Object.assign(f.claude,{nativeInboxIdle:async()=>{
    probes++;
    if(probes===1)f.patch({nativeHealth:{turnId:'审批',state:'needsHuman',tools:[],lastEventAt:1,lastProgressAt:1}});
    if(probes===2)atomicJson(f.record,{...f.native,unwatched:false});
    return true;
  }});
  const patrol=async()=>{
    assert.ok(await f.life.schedulePairedRecovery(id,false));
    return f.store.peer(id).state;
  };
  assert.equal(await patrol(),'needsHuman');
  t.mock.timers.tick(30000);
  assert.equal(await patrol(),'needsHuman');assert.equal(probes,1);
  f.snapshot();
  assert.equal(await patrol(),'needsHuman');assert.equal(probes,2);
  atomicJson(f.record,f.native);
  assert.equal(await patrol(),'needsHuman');assert.equal(probes,2);
  t.mock.timers.tick(30000);
  assert.equal(await patrol(),'ready');assert.equal(probes,3);
  assert.equal(f.claude.released.length,0);
});

type Frame={phase:string;ticket:string;submitted:boolean;proof:string;policy:string;overdue:boolean};
for(const [name,frames] of modelTraces<Frame>('claudeIdleRestart'))test('启动待核实，空闲重启轨迹 '+name,async t=>{
  const f=setup(t),{store,peer,claude,ep}=f;
  let now=performance.now(),issuedAt=now;
  if(frames.some(frame=>frame.event==='expire'))t.mock.method(performance,'now',()=>now);
  let ticket:Ticket|undefined,ongoing:Promise<Result|Error>|undefined;
  let commit:()=>void=()=>assert.fail('未进入原生停止边界'),finish:()=>void=()=>{},fail:()=>void=()=>{};
  const waitForSubmit=()=>{
    const gate=new Promise<void>((resolve,reject)=>{finish=resolve;fail=()=>reject(Error('停止结果未知'));});
    Object.assign(claude,{release:async(target:Peer,check:(a:unknown)=>Promise<()=>void>)=>{
      const submit=await check({status:'idle',pid:ep().pid,id:'idle-handle'});
      commit=()=>{try{submit();claude.released.push(target);}catch(error){fail();throw error;}};
      await gate;
    }});
  };
  for(const {event,state} of frames){
    switch(event){
      case 'init':break;
      case 'age':f.age();break;
      case 'empty':f.empty();break;
      case 'snapshot':f.snapshot();break;
      case 'preview':{
        if(state.phase==='retired'){await assert.rejects(f.preview(),{code:'member_disabled'});break;}
        const view=await f.preview();
        assert.equal(!!view.incident?.evidence_revision,state.ticket!=='none',view.message??name);
        issuedAt=now;ticket=view.incident;break;
      }
      case 'beforeExpiry':case 'expire':
        now=issuedAt+(event==='expire'?60_000:59_999);
        assert.equal(f.life.claudePolicyRestartEligible(peer),state.ticket==='offered');
        break;
      case 'retry':
        if(state.ticket==='checking'){
          waitForSubmit();ongoing=f.retry(ticket).catch(error=>error);await turn();
        }else if(state.phase==='unknown'||state.phase==='ready')await f.retry(ticket);
        else if(ticket)await assert.rejects(f.retry(ticket),{code:state.phase==='retired'?'member_disabled':'incident_changed'});
        break;
      case 'commit':
        if(state.phase==='claimed'){commit();assert.equal(f.incident()?.attempts[0]?.state,'claimed');}
        else if(ongoing){assert.throws(commit);await ongoing;ongoing=undefined;}
        break;
      case 'work':
        assert.ok(store.rooms.claim(f.copy,ep().epoch));store.rooms.transition(f.copy,'contextObserved');break;
      case 'busy':f.patch({nativeBackground:{tasks:1,crons:0,observedAt:10}});break;
      case 'refresh':f.patch({nativeBackground:{tasks:0,crons:0,observedAt:3}});break;
      case 'grant':f.patch({nativeDecision:{bash:'allow',observedAt:1},nativeInbound:{policy:'accept',source:'flag',observedAt:1}});break;
      case 'deny':f.patch({nativeDecision:{bash:'deny',observedAt:1}});break;
      case 'change':store.updatePeer(peer.id,{enabled:false});break;
      case 'stale':await assert.rejects(f.retry({incident_id:'idle:'+f.policy().reservation,evidence_revision:'stale'}),{code:'incident_changed'});break;
      case 'crash':fail();await ongoing;break;
      case 'lost':
        if(state.phase==='open')atomicJson(f.record,{...f.native,unwatched:false});
        else claude.fail=Error('原生启动结果未知');
        break;
      case 'stopped':{

        const binding=store.bindings.current(peer.id)!;
        store.endBoundContext(binding,'unknown',Date.now()+1,{preserveQuestions:true});
        break;
      }
      case 'resume':
        if(state.phase==='unknown')finish();
        break;
      case 'ready':finish();await ongoing;break;
      default:assert.fail(event);
    }
    if(event==='empty')atomicJson(f.record,f.native);
    assert.equal(claude.released.length,['open','retired'].includes(state.phase)?0:1,event);
    assert.equal(!!f.policy().idleRestart,claude.released.length===1,event);
  }
  finish();await ongoing;
  const phase=frames.at(-1)!.state.phase;
  if(phase==='unknown')assert.equal(f.incident()?.state,'unknown');
  if(phase==='ready'){
    assert.equal(f.incident()?.state,'ready',f.incident()?.error);assert.equal(f.policy().verified,true);
    assert.equal(claude.woken.length,1);assert.equal(claude.woken[0]!.sessionId,peer.sessionId);
    assert.equal(store.setting(formationActivationKey(peer.id)),undefined);
  }else assert.equal(claude.woken.length,0);
  assert.equal(claude.created.length,0);
});

test('没有同一空历史或明确空闲进程时不提供动作，缺少停止提交也不能唤醒',async t=>{
  const f=setup(t);f.age();
  for(const data of ['{','{}\n',JSON.stringify({type:'user',sessionId:f.peer.sessionId})+'\n']){
    writeFileSync(f.history,data,'utf8');assert.equal((await f.preview()).incident,null);
  }
  f.empty();atomicJson(f.record,{...f.native,status:'busy'});assert.equal((await f.preview()).incident,null);
  atomicJson(f.record,f.native);
  const ticket=(await f.preview()).incident;assert.ok(ticket);
  f.hooks.skip=true;await assert.rejects(f.retry(ticket),{code:'incident_changed'});
  assert.equal(f.incident(),undefined);assert.equal(f.claude.woken.length,0);
});

test('状态读取复用原生预览，协调器收到忙碌信号立即撤销，执行仍检查会话记录',async t=>{
  const f=setup(t);f.age();f.empty();
  const offer=(await f.preview()).incident;assert.ok(offer);
  writeFileSync(f.history,JSON.stringify({type:'user',sessionId:f.peer.sessionId})+'\n','utf8');
  const recovery=()=>f.life.ownedClaudeLaunchFailure(f.store.peer(f.peer.id))?.claude?.recovery;
  assert.equal(recovery(),'eligible');
  await assert.rejects(f.retry(offer),{code:'incident_changed'});
  assert.equal(f.claude.released.length,0);
  f.patch({nativeBackground:{tasks:1,crons:0,observedAt:9}});
  assert.notEqual(recovery(),'eligible');
});

test('空闲重启在原生命令提交前核验新证据，重叠的申请只能提交一次',async t=>{
  const f=setup(t);f.age();f.snapshot();
  let offer=(await f.preview()).incident;assert.ok(offer);
  f.hooks.before=()=>f.patch({nativeDecision:{bash:'deny',observedAt:3}});
  await assert.rejects(f.retry(offer),{code:'incident_changed'});
  assert.equal(f.incident(),undefined);assert.equal(f.claude.released.length,0);
  f.hooks.before=()=>{};f.patch({nativeDecision:undefined});
  offer=(await f.preview()).incident;assert.ok(offer);
  await Promise.allSettled([f.retry(offer),f.retry(offer)]);
  assert.equal(f.claude.released.length,1);assert.equal(f.incident()?.attempts.length,1);
});

for(const update of ['offline','deactivated','busy','denied','grant','other','work','switch','rebound'] as const)
  test('停止提交后核对原代次和工作，退出通知与恢复交错 '+update,async t=>{
    const f=setup(t),{peer,store,claude}=f;f.age();f.snapshot();
    const offer=(await f.preview()).incident;assert.ok(offer);
    f.hooks.after=()=>{
      if(update==='denied')f.patch({nativeDecision:{bash:'deny',observedAt:3}});
      if(update==='grant')f.patch({nativePermission:{permission:'bypass',mode:'bypassPermissions',observedAt:3},
        nativeInbound:{policy:'accept',source:'flag',observedAt:3}});
      if(update==='work')assert.ok(store.rooms.claim(f.copy,f.ep().epoch));
      if(update==='switch')store.endBoundContext(store.bindings.current(peer.id)!,'switch',Date.now()+1);
      if(update==='rebound')store.bindings.save({...store.bindings.current(peer.id)!,epoch:randomUUID()});
      const endpoint=f.ep();
      if(update!=='offline')store.deactivate(peer.id,endpoint.epoch);
      if(update==='other')store.saveEndpoint({...endpoint,epoch:randomUUID()});
      store.updatePeer(peer.id,{state:update==='busy'?'busy':'offline'});
    };
    await f.retry(offer);
    const resumed=update==='offline'||update==='deactivated';
    assert.equal(f.incident()?.state,resumed?'ready':'unknown',f.incident()?.error);
    assert.deepEqual(claude.woken.map(p=>p.sessionId),resumed?[peer.sessionId]:[]);
    assert.equal(claude.released.length,1);
    assert.equal(claude.created.length,0);
  });

test('原会话已接回但新进程明确拒绝权限，保留具体阻塞原因且不重复重启',async t=>{
  const f=setup(t),{claude}=f;f.age();f.snapshot();
  const offer=(await f.preview()).incident;assert.ok(offer);
  const discover=claude.discover.bind(claude);
  claude.discover=async sid=>{
    const input=(await discover(sid))!;
    return {...input,endpoint:{...input.endpoint,nativeDecision:{bash:'deny',observedAt:Date.now()}}};
  };
  await f.retry(offer);await f.retry(offer);
  assert.equal(f.incident()?.state,'blocked');
  assert.equal(f.incident()?.preconditionCode,'claude_bypass_disabled');
  assert.equal(claude.released.length,1);assert.equal(claude.woken.length,1);
  assert.equal(f.ep().procStart,'successor');
});
