import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import test from 'node:test';
import {currentRecoveryScope,ManagedRecovery,managedRecoveryKey,recoveryAttemptUnsettled} from '../broker/recovery/managed-recovery.js';
import {saveNativeOwnership,type NativeOwnership} from '../process/owned-native.js';
import {claudeChild,claudeChildFile,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {currentLinuxBootId} from '../process/owned-processes.js';
import {currentCreationBoot} from '../process/creation-boot.js';
import {atomicJson} from '../shared/files.js';
import {currentWindowScope,prepareWindowScope,type WindowScope} from '../process/window-scope.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

test('协调器启动时只核销已确认重启前的原生意图，原会话和额度保留',async t=>{

  const boot=await currentCreationBoot();
  if(!boot)await prepareWindowScope();
  const scope=boot?.domain==='wsl2'?{...boot,distro:process.env.WSL_DISTRO_NAME}:boot??currentWindowScope();
  const {store,c,x,broker,claude}=fixture(t),members=lifecycle(broker),engine=broker.managedRecovery;
  const room=store.rooms.create([c.id,x.id]);
  store.deactivate(c.id);
  const peer=store.updatePeer(c.id,{owner:'nxbridge',state:'offline',launchFailure:{at:Date.now(),code:'claude_start_pending',message:'待核验'}});
  const intent:NativeOwnership={version:1,id:randomUUID(),home:broker.home,peerId:c.id,phase:'intent',
    sessionId:peer.sessionId!,configHome:broker.home,launchScope:scope,createdAt:Date.now()-31000};
  const incident=engine.observe(peer,store.cooperationFor(c.id)!,store.endpoints(c.id)[0]);
  engine.claim(incident);
  saveNativeOwnership({...intent,launchScope:undefined});
  await members.reconcileMembersAtStartup(id=>store.endpoint(id));
  assert.equal(engine.get(c.id)?.preconditionCode,'claude_release_unresolved');
  assert.equal(engine.due(engine.get(c.id)!),false);
  assert.equal(store.peer(c.id).launchFailure?.code,'claude_release_unresolved');
  assert.equal(claude.created.length,0);
  if(!intent.launchScope)return;
  saveNativeOwnership(evidence(intent,'priorBoot'));
  if(!currentWindowScope()){
    await members.reconcileMembersAtStartup(id=>store.endpoint(id));
    assert.equal(engine.get(c.id)?.preconditionCode,'claude_release_unresolved');
    await t.waitFor(()=>assert.ok(currentWindowScope()),{timeout:5000});
  }
  await members.reconcileMembersAtStartup(id=>store.endpoint(id));
  const result=engine.get(c.id)!;
  assert.equal(result.id,incident.id);assert.equal(result.pairId,room.id);
  assert.equal(result.state,'pending');assert.equal(result.attempts[0]?.state,'failed');
  assert.equal(engine.due(result),true);
  assert.equal(store.peer(c.id).launchFailure,undefined);assert.equal(store.peer(c.id).sessionId,peer.sessionId);
  assert.equal(claude.created.length,0);
});

test('房间没有新消息时也核销同一 worker 放行前中断的预约，不另起进程',{skip:process.platform!=='linux'},async t=>{
  const {store,c,x,broker,claude}=fixture(t),members=lifecycle(broker),engine=broker.managedRecovery;
  store.rooms.create([c.id,x.id]);store.deactivate(c.id);
  const peer=store.updatePeer(c.id,{owner:'nxbridge',state:'offline'}),launchId=randomUUID();
  const incident=engine.observe(peer,store.cooperationFor(c.id)!,store.endpoints(c.id)[0]);
  engine.claim(incident);engine.bindWorker(incident,launchId);
  assert.throws(()=>engine.bindWorker(incident,randomUUID()),{code:'incident_changed'});
  engine.settled(incident,new Error('等待登记'),true);
  const child:ClaudeChildRecord={version:1,peerId:c.id,sessionId:peer.sessionId!,cwd:peer.cwd,address:'unused',hasSession:true,
    phase:'starting',bootId:currentLinuxBootId(),launchId,workerStart:{stage:'reserved'},updatedAt:Date.now()};
  const file=claudeChildFile(broker.home,c.id);
  mkdirSync(dirname(file),{recursive:true});
  atomicJson(file,{...child,launchId:randomUUID()});
  await members.schedulePairedRecovery(c.id,false);
  assert.equal(claudeChild(broker.home,c.id)?.phase,'starting');assert.equal(engine.get(c.id)?.state,'unknown');
  atomicJson(file,child);
  await members.schedulePairedRecovery(c.id,false);
  assert.ok(claudeChild(broker.home,c.id)?.hostUnsubmitted);
  assert.equal(engine.get(c.id)?.attempts.at(-1)?.state,'failed');
  assert.equal(engine.get(c.id)?.state,'pending');
  assert.equal(claude.created.length,0);assert.equal(claude.ensured,0);
});

interface Frame {
  now:number;member:boolean;incident:number;opened:number;phase:string;retained:boolean;
  parked:boolean;mod:boolean;notice:boolean;authorized:boolean;manual:boolean;recycle:string;
  attempt:string;automatic:number;extra:boolean;history:number[];due:number;slowUntil:number;
}

function evidence(intent:NativeOwnership,event:string):NativeOwnership{
  const current=intent.launchScope!;
  const prior:WindowScope=current.domain==='windows'?{...current,uptime:current.uptime!+3600}:{...current,bootId:randomUUID()};
  switch(event){
    case'sameBoot':return intent;
    case'otherMachine':return{...intent,launchScope:{...prior,machine:'a'.repeat(64)}};
    case'otherDomain':return{...intent,launchScope:{...prior,domain:prior.domain==='linux'?'darwin':'linux',bootId:randomUUID()}};
    case'noEvidence':return{...intent,launchScope:undefined};
    case'lateBoot':return{...intent,id:randomUUID(),launchScope:prior};
    case'priorBoot':return{...intent,launchScope:prior};
    default:assert.fail(event);
  }
}


for(const [name,frames] of modelTraces<Frame>('managedRecovery')){
  if(frames[1]?.event==='stall')continue;
  for(const route of name==='stability'?['换代','同代换址','同代重连']:[''])
  test('Quint 托管恢复逐帧核验 '+name+route,async t=>{
    if(name==='boot'){
      await prepareWindowScope();
      if(!currentWindowScope()){t.skip('当前主机无法核对开机标识');return;}
    }
    let now=frames[0]!.state.now*1000;
    t.mock.method(Date,'now',()=>now);
    t.mock.method(performance,'now',()=>now);
    const {broker,store,c,x,claude}=fixture(t),members=lifecycle(broker);
    const peer=store.updatePeer(name==='rotation'?x.id:c.id,{owner:'nxbridge',state:'ready'}),id=peer.id;
    const initial=name==='room'?store.rooms.create([c.id,x.id]):store.pair(c.id,x.id);
    let engine=broker.managedRecovery,intent:NativeOwnership,late:ReturnType<ManagedRecovery['stabilityProbe']>;
    const observe=()=>engine.observe(store.peer(id),store.cooperationFor(id)!,store.endpoint(id));
    const incidentIds:string[]=[],noticeIds:string[]=[];
    const ordinal=(ids:string[],key:string)=>{const at=ids.indexOf(key);return at<0?ids.push(key):at+1;};
    observe();
    for(const [index,{event,state}] of frames.entries()){
      const where=name+'/'+index+'/'+event,before=engine.get(id)!;
      now=state.now*1000;
      switch(event){
        case'init':case'tick':case'fast':case'delay':case'slow':case'hour':case'gap':break;
        case'auto':
          if(state.attempt==='claimed')engine.claim(before);
          else{
            const code=state.phase==='unknown'?'recovery_uncertain':state.phase==='pending'?'recovery_backoff':
              state.due>state.slowUntil?'recovery_rate_limited':'recovery_exhausted';
            assert.throws(()=>engine.claim(before),{code},where);
          }
          break;
        case'user':{
          const authorization=engine.authorize(id,randomUUID());assert.ok(authorization);
          assert.equal(engine.claim(before,undefined,authorization).user,true);break;
        }
        case'extra':assert.equal(engine.claimRetry(before,'搭档已核验原入口',before.id).extra,true);break;
        case'fail':engine.settled(before,new Error('原生启动失败'));break;
        case'lost':engine.settled(before,new DeliveryError('timeout','启动回执未知',true),true);break;
        case'attached':engine.settled(before);break;
        case'exit':engine.exited(before);break;
        case'absent':engine.absent(before);break;
        case'outage':observe();break;
        case'restart':engine=new ManagedRecovery(store);observe();break;
        case'park':{
          const code='workspace_untrusted';
          engine.blocked(before,new BridgeError(code,'工程未信任'),{code,fingerprint:'旧输入'});
          const saved=engine.publishNotice(before,value=>({incident_id:value.id,partner:peer.name,happened:'启动未完成',
            nxbridge_did:'保留原会话',msgs:{held:0,uncertain:0},wake:false}));
          assert.ok(saved);
          store.setSetting(managedRecoveryKey(id),{...saved,ownedModRefreshProjection:true,noticeAdmitted:true,wakeAdmitted:true});
          break;
        }
        case'legacyPair':
          store.unpair(initial.id);
          store.rooms.create([id,store.register(registration('claude','新搭档')).id]);

          store.setSetting(managedRecoveryKey(id),{...before,membershipId:undefined,groupKind:undefined});
          observe();break;
        case'observeRecycle':
          engine.updateRecycle(before,undefined,{phase:'observing',trigger:'native_thread_wedged',step:randomUUID()});break;
        case'leave':
          store.rooms.leave(before.pairId,id);
          assert.equal(members.recoveryStatus(peer),undefined);
          assert.equal(engine.due(before),false);assert.throws(()=>engine.claim(before),{code:'incident_changed'});break;
        case'rejoin':
          if(store.cooperationFor(id)){
            store.rooms.leave(before.pairId,id);
            const member=store.rooms.join(before.pairId,id);
            assert.notEqual(member.id,before.membershipId);
          }else store.restorePair(initial.id);
          observe();break;
        case'promotion':{
          store.rooms.adoptPair(before.pairId,store.rooms.room(before.pairId)!.revision);
          const promoted=observe();
          assert.equal(promoted.membershipId,before.membershipId);
          assert.equal(promoted.attempts.at(-1)?.id,before.attempts.at(-1)?.id);
          engine.absent(before);
          assert.throws(()=>engine.claimRetry(promoted,'尝试接续'),{code:'recovery_uncertain'});
          const authorization=engine.authorize(id,randomUUID());assert.ok(authorization);
          assert.throws(()=>engine.claim(promoted,undefined,authorization),{code:'recovery_uncertain'});
          break;
        }
        case'route':{
          const endpoint=store.endpoint(id)!;
          late=engine.stabilityProbe(peer,store.cooperationFor(id)!,endpoint,before);assert.ok(late);
          if(route!=='同代换址')store.deactivate(id);
          store.saveEndpoint({...endpoint,epoch:route==='换代'?randomUUID():endpoint.epoch,
            address:route==='同代换址'?'另一条收件路径':endpoint.address});
          break;
        }
        case'oldMiss':assert.ok(late);late(false);break;
        case'pair':case'roomWin':
          assert.equal(await members.schedulePairedRecovery(id,false),true,where);break;
        case'intent':
          intent={version:1,id:randomUUID(),home:broker.home,peerId:id,configHome:broker.home,phase:'intent',
            createdAt:now-31_000,sessionId:peer.sessionId!,launchScope:currentWindowScope()};
          saveNativeOwnership(intent);
          engine.blocked(before,new DeliveryError('claude_release_unresolved','未收到启动回执',true),undefined,intent.id);
          break;
        case'sameBoot':case'otherMachine':case'otherDomain':case'noEvidence':case'lateBoot':case'priorBoot':{
          const binding=evidence(intent!,event);
          saveNativeOwnership(binding);
          if(event==='lateBoot'){

            const stale={...binding,id:intent!.id};
            assert.throws(()=>engine.retireNativeIntent(before,stale),{code:'process_record_changed'});
            assert.deepEqual(engine.get(id),before);
          }
          assert.equal(engine.retireNativeIntent(before,binding),!state.manual,where);break;
        }
        default:assert.fail(event);
      }
      const value=engine.get(id)!,attempt=value.attempts.at(-1);
      assert.deepEqual([ordinal(incidentIds,value.id),ordinal(noticeIds,value.noticeId),value.openedAt,value.state,
        currentRecoveryScope(value,store.cooperationFor(id)),!!value.detached,value.recycle?.phase??''],
        [state.incident,state.incident,state.opened*1000,state.phase,state.member,state.retained,state.recycle],where);
      assert.deepEqual([!!value.launchPark,!!value.ownedModRefreshProjection,!!value.notice,!!value.noticeAdmitted,!!value.wakeAdmitted,
        !!value.userAuthorization,value.preconditionCode==='claude_release_unresolved'],
        [state.parked,state.mod,state.notice,state.notice,state.notice,state.authorized,state.manual],where);
      const key='recoveryLaunches:'+JSON.stringify([process.platform,peer.host,value.configHome,peer.sessionId]);
      assert.deepEqual(store.setting<number[]>(key)??[],state.history.map(at=>at*1000),where);
      assert.deepEqual([value.attempts.filter(a=>!a.user&&!a.extra).length,value.attempts.filter(a=>a.extra).length,
        recoveryAttemptUnsettled(value)?attempt?.state:''],[state.automatic,Number(state.extra),state.attempt],where);
      if(state.parked||state.manual)assert.equal(engine.due(value),false,where);
      else assert.equal(value.nextAt,state.due*1000,where);
    }
    assert.deepEqual([claude.woken.length,claude.released.length],[0,0]);
  });
}
