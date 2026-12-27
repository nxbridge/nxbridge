import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {runtimeFor,saveManagedRuntime,writeExistingRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {completedContainer} from './unknown-container-fixture.js';

interface State {ticket:string;mail:string;phase:string}

function deferred<T=void>(){
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return{promise,resolve};
}

for(const [name,frames] of modelTraces<State>('pairCreation'))
test('配对创建退出核验逐帧对照 Quint '+name,async t=>{
  const {broker,store,c,codex}=fixture(t),home=broker.home,manager=lifecycle(broker);
  const peer=store.placeholder('codex',c.cwd),id=peer.id,pair=store.pair(c.id,id);
  const runtimeId=randomUUID(),endpoint='ws://127.0.0.1:43177',native=new CodexAdapter(broker.config,home);
  t.after(()=>native.close());
  const read=()=>runtimeFor(home,{id:runtimeId});
  let now=Date.now(),due=0,message='',checks=0;
  t.mock.method(Date,'now',()=>now);
  let entered=deferred(),result=deferred<string>(),work:Promise<boolean>|undefined,other='';
  const ready=deferred(),submit=deferred(),create=codex.create.bind(codex);
  codex.create=async(...args)=>{ready.resolve();await submit.promise;return create(...args);};
  const release:CodexAdapter['releaseRuntime']=async(...args)=>{
    checks++;
    const options=args[3];
    assert.equal(options?.exitedOnly,true);
    assert.equal(options.runtimeId,runtimeId);
    entered.resolve();
    if(await result.promise==='hold')return'退出尚未确认';

    return native.releaseRuntime(...args);
  };
  t.mock.method(codex,'releaseRuntime',release);
  const implicitKey='implicitPartner:'+c.id;
  if(frames.some(frame=>frame.event==='bound')){

    const reconcile=manager.reconcileUnregisteredCreation.bind(manager);
    t.mock.method(manager,'reconcileUnregisteredCreation',async(...args:Parameters<typeof reconcile>)=>{
      checks++;entered.resolve();
      if(await result.promise==='exit')await completedContainer(home,id,runtimeId);
      return reconcile(...args);
    });
  }
  for(const {event,state} of frames){
    switch(event){
      case 'init':continue;
      case 'bound':case 'unproved':
        message=store.accept(pair,c,'保留原任务',name).id;
        store.setSetting(implicitKey,{peerId:id,sessionId:c.sessionId,creationPending:true,
          ...(event==='bound'?{creationRuntimeId:runtimeId}:{})});
        break;
      case 'failed':case 'crashed':case 'registeredId':case 'unknownDelivery':case 'missing':case 'unsubmitted':{
        message=store.accept(pair,c,'保留原任务',name).id;
        if(name==='permission')store.updatePeer(c.id,{permission:'bypass'});
        if(event==='registeredId'){
          other=store.accept(pair,c,'结果待核实',name+'-unknown').id;
          assert.ok(store.claim(other));store.transition(other,'unknown');
        }
        if(event==='unknownDelivery'){assert.ok(store.claim(message));store.transition(message,'unknown');}
        if(event!=='crashed')store.updatePeer(id,{state:'offline',launchFailure:{at:now,code:'disconnected',message:'创建中断',
          ...(event==='unsubmitted'?{unsubmittedPairId:pair.id}:{})}});
        if(event!=='missing')saveManagedRuntime(home,{id:runtimeId,peerId:id,kind:'owned',owner:managedMarker(home),
          endpoint,dedicated:true,state:'failed',launchSettled:true,createdAt:now,
          ...(event==='registeredId'?{sessionId:'saved'}:event==='unsubmitted'?{}:{unregisteredCreation:{attempt:randomUUID(),cwd:c.cwd}})});
        break;
      }
      case 'patrol':{
        const before=checks,pending=store.pendingCount(id)>0;
        if(pending)assert.equal(manager.queuedRecoveryDue(id),state.phase==='checking'||state.ticket==='unproved'&&now>=due,event);
        entered=deferred();result=deferred<string>();
        work=manager.schedulePairedRecovery(id,pending);
        await Promise.race([entered.promise,work]);
        assert.equal(checks-before,Number(state.phase==='checking'));
        if(state.phase==='checking')assert.equal(manager.isRestoring(id),true);
        if(state.phase!=='checking')work=undefined;
        break;
      }
      case 'pause':store.setPaused(true,pair.id);break;
      case 'disable':store.updatePeer(c.id,{enabled:false});break;
      case 'replace':{
        const record=read()!;record.value.unregisteredCreation!.attempt=randomUUID();writeExistingRuntime(record);break;
      }
      case 'attach':store.saveEndpoint({peerId:id,mode:'app-server',epoch:'新登记',address:endpoint,pid:null,procStart:null,active:true,seenAt:now});break;
      case 'unpair':store.unpair(pair.id);break;
      case 'withdraw':assert.ok(store.claim(message));store.transition(message,'unknown');break;
      case 'tighten':store.updatePeer(c.id,{permission:'prompting'});break;
      case 'submit':submit.resolve();await work;work=undefined;break;
      case 'hold':case 'exit':
        result.resolve(event);
        if(state.phase==='confirmed'){await Promise.race([ready.promise,work]);assert.ok(work);}
        else{
          if(await Promise.race([work!.then(()=>false),ready.promise.then(()=>true)])){
            submit.resolve();assert.fail('没有有效退出证明或待发任务，不能创建后台');
          }
          work=undefined;
        }
        break;
      case 'elapsed':now=due;break;
      default:assert.fail(event);
    }
    const current=store.peer(id),complete=['confirmed','launched','cleared','cancelled'].includes(state.phase);
    assert.equal(Boolean(current.sessionId),state.phase==='launched',event);
    assert.equal(codex.created.length,Number(state.phase==='launched'),event);
    assert.equal(!!read(),!['missing','bound','unproved'].includes(state.ticket)&&!complete,event);
    if(state.ticket==='bound'||state.ticket==='unproved'){
      assert.equal(!!store.setting<{creationPending:boolean}>(implicitKey)?.creationPending,!complete,event);
      if(state.phase==='waiting')assert.equal(current.launchFailure?.code,'creation_evidence_missing');
    }
    assert.equal(store.message(message).state,state.mail,event);
    if(other)assert.equal(store.message(other).state,'unknown');
    if(state.phase==='waiting'){
      assert.equal(manager.queuedRecoveryDue(id,at=>{due=at;}),false);
      assert.ok(due>now&&due<=now+600_000);
    }
    if(complete)assert.equal(current.launchFailure,undefined);
    else if(!['crashed','bound','unproved'].includes(state.ticket)&&state.phase!=='waiting')assert.equal(current.launchFailure?.code,'disconnected');
  }
});
