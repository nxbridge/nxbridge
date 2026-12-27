import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import type {PartnerProfileCoordination} from '../broker/profiles/coordination.js';
import {hostingRecord,type SessionTransfers} from '../broker/recovery/session-hosting.js';
import {recordManagedAdoption,Takeovers} from '../broker/recovery/takeover.js';
import {originalHolders} from '../broker/recovery/takeover-custody.js';
import type {PermissionState} from '../broker/recovery/takeover-permission-state.js';
import type {CodexAdapter} from '../hosts/codex/adapter.js';
import {managedRegistration} from '../hosts/managed-registration.js';
import type {WindowObservation,WindowProcess} from '../hosts/takeover-window.js';
import {sameWindowProcess} from '../hosts/window-evidence.js';
import {generationFormat} from '../process/process.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {claimDirectWindow} from './support/takeover-direct.js';
import {historicalMembership} from './support/takeover-membership.js';

interface Custody {
  mode:string;seat:string;enabled:boolean;paused:boolean;phase:string;owner:string;marker:string;target:string;
  asserted:boolean;releasePending:boolean;history:boolean;offline:boolean;follow:string;writer:string;
}


function barrier(){
  let entered!:()=>void,resume!:()=>void;
  const reached=new Promise<void>(resolve=>entered=resolve),wait=new Promise<void>(resolve=>resume=resolve);
  return{reached,resume,pause:()=>{entered();return wait;}};
}

async function setup(t:TestContext,{mode,seat}:Pick<Custody,'mode'|'seat'>){
  const {broker,store,c,x,codex}=fixture(t,{agyRooms:true}),home=broker.home;
  const {takeovers,transfers,profileCoordination}=broker as unknown as {
    takeovers:Takeovers;transfers:SessionTransfers;profileCoordination:PartnerProfileCoordination;
  };
  const target=mode==='agy'?store.placeholder('agy',home):mode==='claudeAdopted'?c:x;
  const peer=store.updatePeer(target.id,{sessionId:target.sessionId??randomUUID(),owner:'nxbridge',state:'ready'});
  const {id}=peer,sessionId=peer.sessionId!,partner=id===c.id?x:c;

  const pair=seat==='pair'&&mode!=='agy';
  const group=pair?store.pair(c.id,x.id):store.rooms.create([partner.id,id]);
  const foreground={pid:51001,procStart:'前台原代次',generationFormat};
  const input=registration(peer.host,sessionId,{cwd:peer.cwd,endpoint:{
    mode:mode==='agy'?'agy-foreground':peer.host==='claude'?'claude-inbox':'embedded',
    address:'前台',epoch:randomUUID(),configHome:home,...foreground,nativeSession:{interactive:true},
  }});
  const prior=store.endpoint(id);
  if(mode==='remote'){
    const background={...prior!,runtimeId:randomUUID(),pid:51002,procStart:'常驻后台',configHome:home};
    store.saveEndpoint(background);
    claimDirectWindow(store,takeovers,takeovers.begin(peer,background),foreground);
  }else if(mode==='agy'){
    const lease=takeovers.begin(peer,undefined,undefined,undefined,undefined,undefined,{configHome:home});
    takeovers.readyAgy(lease);
    claimDirectWindow(store,takeovers,lease,foreground);
    t.mock.method(takeovers as any,'ancestors',async()=>[
      {pid:foreground.pid,startedAt:foreground.procStart,parentPid:1,name:'agy'},
    ]);
    assert.equal((await takeovers.registration(input))?.id,id);
  }else{
    store.deactivate(id);
    store.updatePeer(id,{owner:'user'});
    const adopted=store.adopt(id,input);
    recordManagedAdoption(store,adopted,input,prior);
  }
  const lease=takeovers.get(id)!,endpoint=store.endpoint(id)!;
  const {message}=store.rooms.accept({roomId:group.id,expectedRevision:store.rooms.room(group.id)!.revision,
    senderId:partner.id,callId:randomUUID(),body:'原代次已提交',addressees:[{peerId:id,replyRequired:true}]});
  const copy=store.rooms.deliveryFor(message.id,id)!;
  assert.equal(copy.membershipId,lease.membershipId);

  const queued=t.mock.method(broker.profiles,'foregroundReturned');
  const returned=t.mock.method(profileCoordination,'returned');
  const read=barrier();
  Object.assign(codex,{readProfile:async()=>{await read.pause();return{model:'旧后台的迟到读数'};}});
  return{broker,store,takeovers,transfers,queued,returned,read,lease,copy,peer,partner,group,pair,id,endpoint,foreground,input};
}

for(const mode of ['adopted','claudeAdopted'])for(const reason of ['unknown','switch'] as const)
  test('临时接管收到结束通知后只按原代次的退出证据归还托管权 '+mode+' '+reason,async t=>{
    const {broker,store,takeovers,id,lease,queued}=await setup(t,{mode,seat:'room'});
    const binding=store.bindings.current(id)!;
    assert.ok(store.endBoundContext(binding,reason,Date.now()+1));
    assert.equal(originalHolders(store,lease,store.peer(id)),false);
    let dead=false;
    t.mock.method(takeovers as any,'probe',async(rows:WindowProcess[])=>rows.map(row=>dead&&row.pid===binding.pid?'dead':'alive'));
    assert.equal(await lifecycle(broker).returnTakeover(id,lease.id),false);
    assert.equal(store.peer(id).owner,'user');
    dead=true;
    assert.equal(await lifecycle(broker).returnTakeover(id,lease.id),true);
    const returned=reason==='unknown';
    assert.equal(store.peer(id).owner,returned?'nxbridge':'user');
    assert.equal(queued.mock.callCount(),Number(returned));
    assert.equal(!!store.setting('managedAdopted:'+id),!returned);
    assert.equal(takeovers.get(id),undefined);
  });


function existingWriter(f:Awaited<ReturnType<typeof setup>>){
  const {broker,store,lease,id}=f,service=broker['takeoverPermissions'],original=lease.adopted!.endpoint!;
  const key='takeoverPermission:'+id,sessionId=lease.sessionId,at=lease.startedAt;
  const before={sessionId,file:'history.jsonl',offset:20,cwd:broker.home,roots:[broker.home],
    policy:{approval:'never',reviewer:'user',active:null,sandbox:{type:'managed'}}};
  const prior={...before,offset:10,policy:{...before.policy,approval:'on-request'}};
  store.setSetting(key,{sessionId,inFlight:{
    choice:{id:randomUUID(),state:'restoring',original:prior,final:before,at,firstSeenAt:at},
    intent:{at,before,writer:{pid:original.pid!,procStart:original.procStart!,runtimeId:'original',connection:'first'}},
  }} satisfies PermissionState);
  let generation=1,dead=false,ordering=false,guardOrder:(()=>void)|undefined,read=before;
  function hasOrder(){
    if(!guardOrder)return false;
    try{guardOrder();return true;}catch{return false;}
  }
  const flight=()=>store.setting<PermissionState>(key)?.inFlight;
  const probe:CodexAdapter['probeTakeoverPermission']=async(_peer,_endpoint,_before,guard,_submit,readOnly,intent,ordered)=>{
    guard();
    assert.ok(readOnly&&intent?.enqueued);
    if(ordering||hasOrder()){ordered!();guardOrder=guard;}
    return read;
  };
  Object.assign(f.broker.adapters.codex,{takeoverProbeGeneration:()=>String(generation),
    takeoverWriterExited:async()=>dead,probeTakeoverPermission:probe});
  return{
    async apply(event:string){
      switch(event){
        case'enqueued':{
          const state=store.setting<PermissionState>(key)!;
          state.inFlight!.intent.enqueued=true;store.setSetting(key,state);break;
        }
        case'reconnect':store.saveEndpoint(original);store.updatePeer(id,{state:'ready'});break;
        case'newConnection':generation++;break;
        case'wrongWriter':case'writerExited':
          dead=event==='writerExited';await service.synchronize(id);break;
        case'ordered':case'oldRead':case'freshRead':
          read=event==='freshRead'?{...prior,offset:30}:before;
          ordering=event==='ordered';
          await service.prepareOpen(id);
          break;
        default:assert.fail('未回放的权限写入事件 '+event);
      }
    },
    check(state:Custody,where:string){
      assert.equal(service.blocksControl(id),state.writer!=='clear',where);
      assert.equal(!!flight()?.intent.enqueued,['enqueued','durableOrder'].includes(state.writer),where);
      assert.equal(hasOrder(),state.writer==='durableOrder',where);
    },
  };
}

for(const [name,frames] of modelTraces<Custody>('takeoverCustody')){
  const initial=frames[0]!.state;
  if(initial.mode==='child')continue;
  test('接管退出与原资格结算 '+name,async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.now()});
    const f=await setup(t,initial),writer=initial.writer==='clear'?undefined:existingWriter(f);
    const {broker,store,takeovers,transfers,queued,returned,read,lease,copy,peer,partner,group,pair,id,endpoint,foreground,input}=f;
    const current=()=>store.peer(id),held=()=>takeovers.get(id);
    function uncertain(){
      assert.ok(store.rooms.claim(copy,endpoint.epoch));
      assert.ok(store.rooms.transition(copy,'unknown'));
    }
    if(!frames.some(frame=>frame.event==='asserted'))uncertain();
    const settle=()=>lifecycle(broker).returnTakeover(id,lease.id);
    const marker='managedAdopted:'+id,foreign=randomUUID();
    let proof:ReturnType<typeof barrier>|undefined,work:Promise<boolean>|undefined;
    let releaseCheck:ReturnType<typeof barrier>|undefined,late:Promise<unknown>|undefined;
    let native:WindowProcess|undefined=foreground,assertedAt:number|undefined;
    t.mock.method(transfers as any,'observe',async():Promise<WindowObservation>=>{
      if(releaseCheck)await releaseCheck.pause();
      return{verdict:'active',native,backendDead:false,reason:'missing'};
    });
    t.mock.method(takeovers as any,'probe',async(rows:WindowProcess[])=>{
      const evidence=rows.map(row=>row.pid===foreground.pid&&row.procStart===foreground.procStart?
        proof?'dead':native?'alive':'unknown':row.pid===endpoint.pid&&row.procStart===endpoint.procStart?'alive':'unknown');
      if(proof)await proof.pause();
      return evidence;
    });
    let successor:string|undefined,binding:string|undefined;
    for(const {event,state} of frames){
      const where=name+' / '+event;
      switch(event){
        case'init':break;
        case'leave':store.rooms.leave(group.id,id);break;
        case'join':assert.throws(()=>store.rooms.join(group.id,id),{code:'foreground_active'});break;
        case'archive':store.rooms.archive(group.id);break;
        case'unpair':if(pair)store.unpair(group.id);else store.rooms.archive(group.id);break;
        case'restore':
          if(held())assert.throws(()=>store.restorePair(group.id),{code:'foreground_active'});
          else store.restorePair(group.id);
          break;
        case'upgradeRejoined':
          historicalMembership(store,id,()=>store.rooms.create([partner.id,id]));
          break;
        case'disabled':case'enabled':store.updatePeer(id,{enabled:event==='enabled'});break;
        case'paused':case'resumed':store.rooms.setPaused(group.id,event==='paused');break;
        case'backgroundRegister':{
          const old=lease.adopted!.endpoint!,launchId=randomUUID();
          const background=registration('claude',lease.sessionId,{endpoint:old});
          assert.equal(await managedRegistration(store,broker.home,background,()=>({
            version:1,id:launchId,home:broker.home,peerId:id,sessionId:lease.sessionId,phase:'bound',
            configHome:broker.home,createdAt:1,native:{pid:old.pid!,startedAt:old.procStart!},
          })),undefined);
          assert.equal(store.endpoint(id)?.epoch,endpoint.epoch);
          break;
        }
        case'newBinding':
          binding=store.bindings.activate({host:peer.host,configHome:broker.home,...foreground},id,lease.sessionId,'新绑定').epoch;
          break;
        case'markerReplaced':store.setSetting(marker,{leaseId:foreign,sessionId:lease.sessionId,at:Date.now()});break;
        case'successor':
          successor=randomUUID();
          if(lease.adopted)store.deactivate(id,endpoint.epoch);
          store.saveEndpoint({...endpoint,epoch:lease.adopted?successor:endpoint.epoch,runtimeId:successor,
            pid:51003,procStart:'后继代次',bindingEpoch:undefined,seenAt:Date.now()+1});
          break;
        case'switch':{
          const next=registration('codex','后继会话',{endpoint:{...input.endpoint,epoch:randomUUID()}});
          if(state.target==='switch'){
            assert.equal(store.adopt(id,next).sessionId,next.sessionId);
            binding=store.bindings.current(id)!.epoch;
          }else assert.throws(()=>store.adopt(id,next),{code:'foreground_active'});
          break;
        }
        case'wrapperOnly':native=undefined;break;
        case'nativeBound':{
          native=foreground;
          if(state.asserted){

            t.mock.method(takeovers as any,'verify',async(_lease:unknown,_host:unknown,candidate:WindowProcess)=>
              sameWindowProcess(candidate,foreground)?candidate:undefined);
            assert.equal(await settle(),false);
            assert.ok(sameWindowProcess(held()?.verifiedNative,foreground));
          }
          if(state.seat==='rejoined'){
            const binding=store.bindings.current(id),active=store.activeEndpoints(id);
            await assert.rejects(takeovers.registration(input),{code:'session_changed'});
            assert.ok(held()?.window?.natives.some(row=>row.pid===foreground.pid&&row.procStart===foreground.procStart));
            assert.deepEqual(store.bindings.current(id),binding);
            assert.deepEqual(store.activeEndpoints(id),active);
            break;
          }
          const registered=await takeovers.registration(input);
          if(initial.mode==='agy')assert.equal(registered?.id,id);
          else assert.equal(registered,undefined);
          break;
        }
        case'staleRelease':case'release':{
          if(late){assert.ok(releaseCheck);releaseCheck.resume();await assert.rejects(late,{code:'session_changed'});break;}
          const release=transfers.release(current());
          if(state.releasePending)assert.equal((await release as {status:string}).status,'held');
          else if(state.owner==='released')assert.equal((await release as {status:string}).status,'paired');
          else await assert.rejects(release,{code:state.paused?'session_changed':writer&&state.writer!=='clear'?'restore_unconfirmed':'holder_unknown'});
          break;
        }
        case'crash':{

          const restarted=new Takeovers(store,async rows=>rows.map(()=>'unknown'),undefined,undefined,undefined,undefined,broker.home);
          assert.equal(await restarted.returned(id,lease.id),false);
          assert.equal(held()?.verifiedNative,undefined);
          native=undefined;
          break;
        }
        case'staleProof':assert.equal(await lifecycle(broker).returnTakeover(id,randomUUID()),false);break;
        case'wrongLease':
          t.mock.timers.tick(3600000);
          assert.equal(await settle(),false);
          await assert.rejects(takeovers.confirmClosed(id,randomUUID(),()=>assert.fail('错误令牌不能进入授权')), {code:'takeover_confirmation_unavailable'});
          break;
        case'asserted':{
          if(writer){
            t.mock.timers.tick(3600000);
            assert.equal(takeovers.wait(id)?.token,undefined);
            await assert.rejects(takeovers.confirmClosed(id,held()!.wait!.token!,()=>assert.fail(where)),{code:'takeover_confirmation_unavailable'});
            uncertain();break;
          }
          const token=takeovers.wait(id)?.token;assert.ok(token);

          releaseCheck=barrier();
          late=transfers.release(current());
          assert.equal(await Promise.race([releaseCheck.reached.then(()=>true),late.then(()=>false)]),true,'转交必须等待原生核验');
          assertedAt=Date.now();
          const result=await broker.dispatch('open.confirm-closed',{peer_id:id,lease_token:token}) as {confirmed:true};
          assert.equal(result.confirmed,true);
          uncertain();
          assert.equal(held()?.verifiedNative,undefined);
          t.mock.timers.tick(1);
          break;
        }
        case'patrol':
          assert.equal(await settle(),false);
          assert.equal(held()?.verifiedNative,undefined);
          break;
        case'verified':
          if(writer){
            releaseCheck=barrier();late=transfers.release(current());
            assert.ok(await Promise.race([releaseCheck.reached.then(()=>true),late.then(()=>false)]),where);
          }
          proof=barrier();work=settle();
          if(held())assert.equal(await Promise.race([proof.reached.then(()=>true),work.then(()=>false)]),true,'未核验原进程 '+where);
          break;
        case'commit':{
          assert.ok(proof&&work);
          proof.resume();
          const result=await Promise.race([work,read.reached.then(()=>'reading' as const)]);
          assert.equal(result,initial.mode==='remote'&&state.follow==='queued'?'reading':state.phase!=='active',where);
          assert.equal(queued.mock.callCount(),state.follow==='queued'?1:0,where);
          if(state.history&&(state.seat==='rejoined'||!store.cooperationFor(id)))
            assert.ok(store.setting('membershipSettled:'+copy.membershipId),where);
          proof=undefined;break;
        }
        case'followUp':
          read.resume();
          assert.equal(await work,true);
          assert.notEqual(broker.profiles.requested(current()).model,'旧后台的迟到读数');
          assert.equal(returned.mock.callCount(),state.follow==='applied'||successor&&initial.mode==='remote'?1:0,where);
          break;
        default:
          assert.ok(writer,'未回放的接管资格事件 '+where);
          await writer.apply(event);
          if(event==='writerExited')native=undefined;
      }
      writer?.check(state,where);
      const membership=store.cooperationFor(id),member=current();
      if(['left','archived','unpaired'].includes(state.seat))assert.equal(membership,undefined,where);
      else if(state.seat==='rejoined'){assert.ok(membership);assert.notEqual(membership.membershipId,lease.membershipId,where);}
      else assert.equal(membership?.membershipId,lease.membershipId,where);
      assert.equal(member.enabled!==false,state.enabled,where);
      assert.equal(!!membership?.paused,state.paused,where);
      assert.equal(member.sessionId,state.target==='switch'?'后继会话':lease.sessionId,where);
      assert.equal(member.owner,state.owner==='managed'?'nxbridge':'user',where);
      if(member.sessionId===lease.sessionId)assert.equal(!!hostingRecord(store,member)?.released,state.owner==='released',where);
      assert.equal(store.setting<{leaseId:string}>(marker)?.leaseId,state.marker==='own'?lease.id:state.marker==='foreign'?foreign:undefined,where);
      assert.equal(member.state==='offline',state.offline,where);
      assert.equal(held()?.id,['active','proven'].includes(state.phase)?lease.id:undefined,where);
      assert.equal(!!held()?.agy?.release,state.releasePending,where);
      assert.equal(held()?.assertedAt,state.asserted?assertedAt:undefined,where);
      if(state.asserted){
        assert.equal(takeovers.wait(id)?.token,undefined,where);
        assert.equal(store.endpoint(id)?.epoch,endpoint.epoch,where);
        assert.equal(store.setting('roomPastDelivery:'+copy.messageId),undefined,where);
        assert.equal(queued.mock.callCount(),0,where);
      }
      assert.equal(store.setting('takeoverAsserted:'+id),undefined,where);
      assert.equal(store.events().filter(row=>row.type==='takeover.returned').length,state.history?1:0,where);
      if(successor)assert.equal(store.endpoint(id)?.runtimeId,successor,where);
      if(binding)assert.equal(store.bindings.current(id)?.epoch,binding,where);
    }

    const past=store.setting<Record<string,unknown>>('roomPastDelivery:'+copy.messageId);
    assert.equal(!!past?.[copy.membershipId],frames.at(-1)!.state.history&&initial.mode!=='remote');
    assert.equal(store.rooms.delivery(copy)?.state,'unknown');
  });
}
