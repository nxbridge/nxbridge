import assert from 'node:assert/strict';
import {existsSync,lstatSync,mkdirSync,readFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {AgyApprovals,approvalKey,type AgyApproval} from '../broker/rooms/agy-approvals.js';
import {AgyRoomCustody} from '../broker/rooms/agy-custody.js';
import {AgyRoomRuntime} from '../broker/rooms/agy-runtime.js';
import {AgyUserRequests} from '../broker/rooms/agy-user-requests.js';
import {NativeRoomUser} from '../broker/rooms/native-user.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyNativeDecision,AgyNativeReplyReceipt,AgyNativeRequest,AgyOpenResult} from '../hosts/agy/contracts.js';
import {createTranscriptCursor} from '../hosts/agy/hook-bundle.js';
import {BridgeError} from '../shared/errors.js';
import {Store} from '../storage/store.js';
import type {Actor} from '../types.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';
import {modelTraces} from './support/model-traces.js';
import {formCallError,reattaching,retryFormSubmission} from '../shared/native-submission.js';

type Answer=ConstructorParameters<typeof AgyUserRequests>[5];
interface Submitted {
  decision:AgyNativeDecision;
  receipt:(value:AgyNativeReplyReceipt)=>Promise<void>;
}
const expired={code:'native_request_expired'};
const timeout=120_000;

function setup(t:TestContext,answer?:Answer){
  const temp=temporaryDirectory(),home=temp.directory,file=path.join(home,'nxbridge.db');
  mkdirSync(path.join(home,'run'),{mode:0o700});
  let store=new Store(file),current:ReturnType<typeof attach>;
  const release=()=>{current?.user.close();current?.requests.cancelAll();store.close();};
  t.after(async()=>{try{release();}finally{await temp.cleanup();}});
  const claude=registration('claude','caller');
  claude.endpoint.configHome=home;
  const c=store.register(claude),x=store.register(registration('codex','other'));
  const member=store.placeholder('agy',home),room=store.rooms.create([c.id,x.id,member.id]);
  const binding=store.bindings.current(c.id)!,endpoint=store.endpoint(c.id)!;
  const actor:Actor={host:'claude',sessionId:c.sessionId!,callId:'native-form',binding:{key:binding.key,epoch:binding.epoch}};
  const origin={peerId:c.id,sessionId:actor.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:binding.epoch,
    membershipId:store.rooms.membership(room.id,c.id)!.id};
  const route={roomId:room.id,memberId:member.id,membershipId:store.rooms.membership(room.id,member.id)!.id,
    generation:'native',sessionId:'original'};
  const request:AgyNativeRequest={route,requestKey:'native/7',requestSeq:7,receivedAt:Date.now()-8000,
    origin:{messageId:'message',senderMemberId:c.id,senderSessionId:actor.sessionId},kind:'form',message:'私有问题',
    requestedSchema:{type:'object',properties:{value:{type:'string'}},required:['value']}};
  const key=approvalKey(route,request.requestKey),announced:string[]=[],ended:string[]=[],sent:Submitted[]=[];
  const attach=(duration=timeout)=>{
    const user=new NativeRoomUser(store,(_origin,id)=>announced.push(id),(_origin,id)=>ended.push(id));
    const requests=new AgyUserRequests(store,user,duration,()=>true,()=>true,answer??(async(_request,decision,before,receipt)=>{
      if(!before(11))throw new Error('提交编号未获授权');
      sent.push({decision,receipt});
    }),()=>{},home);
    return {user,requests};
  };
  current=attach();
  const restart=(duration=timeout)=>{
    release();
    store=new Store(file);current=attach(duration);
  };
  return {home,actor,c,x,origin,route,request,announced,ended,sent,key,restart,
    get user(){return current.user;},get requests(){return current.requests;},get store(){return store;},
    row:()=>store.setting<AgyApproval>(key),decisionFile:(id:string)=>path.join(home,'run','agy-decision-'+id+'.json')};
}

type Dismissal={route:string;stage:string;lease:string;snapshot:string};
for(const [name,frames] of modelTraces<Dismissal>('nativeDismissal')){
  if(frames[0]?.event!=='popup')continue;
  test('接回原生路由后关窗逐帧核对展示和账本租约 '+name,async t=>{
    const f=setup(t),{actor,c,origin,route}=f,{roomId,memberId,generation,sessionId}=route;
    f.store.updatePeer(memberId,{sessionId,state:'ready'});
    const {message}=f.store.rooms.accept({roomId,expectedRevision:f.store.rooms.room(roomId)!.revision,
      senderId:c.id,callId:'prompt',body:'等待确认',addressees:[{peerId:memberId,replyRequired:false}]});
    f.requests.remember(message,actor,origin);
    const request={...f.request,origin:{...f.request.origin!,messageId:message.id}};
    await f.requests.open(request,origin);
    const id=f.announced[0]!,original=f.user.claim(actor,id).lease;
    f.restart();
    const {store,user}=f,custody=new AgyRoomCustody(store),adapter=new AgyAdapter(f.home);
    custody.begin(route,{token:'test',launchKey:'test'});
    custody.save({scope:route,generation,sessionId,ack:0,requests:[],options:[]});
    custody.end(route);
    custody.reserve({route,commandId:1,origin:request.origin},{
      originMessageId:message.id,minStepIndex:0,lastInvocationNum:0,initialClaims:[],promptCursor:createTranscriptCursor(),
      confirmedMessageIds:[message.id],pendingMidturnMessageIds:[],imageScopes:new Set(),midturnBatches:new Map(),
    });
    const runtime=new AgyRoomRuntime(store,DEFAULT_CONFIG,adapter,{
      custody,nativeUser:user,wake:()=>{},wakeWork:work=>work,render:async()=>assert.fail('接回原轮次不能重发原文'),
    });
    t.mock.method(adapter,'reattachOwned',async():Promise<AgyOpenResult>=>({route,state:'waiting_user',permission:'bypass',
      capabilities:{protocolVersion:1,images:false,loadSession:true,resumeSession:true,closeSession:true}}));
    const activated=t.mock.method(adapter,'activateOwned',()=>{});
    const detached=t.mock.method(adapter,'detachOwned',()=>runtime.events.custody!.detached(route,generation));
    const registration=t.mock.method(AgyApprovals.prototype,'register');
    const release=(lease:string)=>runtime.releaseSuspendedApproval(c.id,actor,id,lease,'unrenderable');
    const leaseState=(lease?:string)=>!lease?'free':lease===original?'original':'fresh';
    try{
      runtime.recoverHolders();
      await nextTurn();
      assert.equal(activated.mock.callCount(),1);
      let presentation:void|Promise<void>=undefined,fresh:string|undefined;
      for(const {event,state} of frames){
        switch(event){
          case 'pause':store.rooms.setPaused(roomId,true);break;
          case 'stale':assert.throws(()=>release('stale'),expired);break;
          case 'register':presentation=runtime.events.nativeRequest!(request);break;
          case 'show':await presentation;break;
          case 'dismiss':
            if(user.hasRequest(id))assert.throws(()=>user.release(actor,id,original),expired);
            else assert.deepEqual(release(original),{pending:true});
            break;
          case 'claim':fresh=user.claim(actor,id).lease;assert.notEqual(fresh,original);break;
        }
        const captured=registration.mock.calls[0]?.result,shown=user.snapshot(c.id).find(item=>item.request_id===id);
        const row=f.row()!;
        assert.equal(row.decision,undefined);
        if(shown)assert.equal(shown.native_form_required,true);
        if(fresh)assert.equal(row.lease?.id,fresh);
        assert.deepEqual({
          route:detached.mock.callCount()?'detached':store.rooms.room(roomId)!.paused?'paused':'control',
          stage:shown?'shown':captured?'registered':'waiting',lease:leaseState(row.lease?.id),
          snapshot:shown?(shown.claimed?leaseState(fresh??original):'free'):captured?leaseState(captured.lease?.id):'none',
        },state,event);
      }
      assert.equal(detached.mock.callCount(),Number(frames.at(-1)!.state.route==='detached'));
    }finally{runtime.detachHolders();adapter.close();}
  });
}

type Submission={phase:string;choice:string;cut:string;alert:string};
for(const [name,frames] of modelTraces<Submission>('nativeSubmission'))test('原生答复逐帧核对 '+name,async t=>{
  const f=setup(t),{actor,origin,request,route}=f;
  await f.requests.open(request,origin);
  const id=f.announced[0]!,claim=f.user.claim(actor,id);
  const clock=Date.now(),end=clock+5000;
  let now=clock,phase='open',choice='none',cut='live',alert='none',attempts=0;
  t.mock.method(Date,'now',()=>now);
  const dismiss=()=>{f.user.release(actor,id,claim.lease);phase='released';};
  const input=()=>({request_id:id,lease:claim.lease,action:choice as 'accept'|'decline',
    ...(choice==='accept'?{content:name==='invalid'?{foreign:1}:{value:'保存的回答'}}:{})});
  let result:Promise<void>|undefined,complete:((error?:BridgeError)=>void)|undefined;
  const start=()=>{
    result=retryFormSubmission(async()=>{
      attempts++;
      phase='pending';
      await new Promise<void>((resolve,reject)=>{complete=error=>error?reject(error):resolve();});
    },end,()=>new BridgeError('expired','原租约到期')).catch((error:BridgeError)=>{
      if(['disconnected','timeout'].includes(error.code)){phase='unknown';alert='unknown';}
      else{phase='ended';alert='notApplied';}
    });
  };
  for(const {event,state} of frames){
    if(!['accepted','released','unknown','ended'].includes(phase))switch(event){
      case'init':break;
      case'accept':case'decline':choice=event;phase='ready';break;
      case'dismiss':dismiss();break;
      case'abort':if(phase==='open')dismiss();break;
      case'pingFailed':case'registerBlocked':
        assert.ok(reattaching(formCallError('native-user.answer',new BridgeError(event==='pingFailed'?'broker_upgrade_pending':'timeout','未提交'),true)));
        break;
      case'send':
        if(!result)start();
        else{for(let i=0;phase!=='pending'&&i<100;i++)await new Promise(resolve=>setTimeout(resolve,10));}
        break;
      case'reattaching':case'disconnected':case'timeout':case'rejected':{
        const error=formCallError('native-user.answer',new BridgeError(event==='reattaching'?'handoff_retry':event,'提交回执'),false);
        complete!(error as BridgeError);
        if(reattaching(error)&&now<end)phase='ready';else await result;
        break;
      }
      case'accepted':
        f.user.answer(actor,input());
        complete!();await result;phase='accepted';break;
      case'leaseEnd':
        now=end;
        if(phase==='pending')cut='elapsed';
        else if(phase==='ready'){await result;}
        break;
      case'saved':
        if(cut!=='revoked'){
          f.store.rooms.setPaused(route.roomId,true);
          f.requests.saveSuspended(f.row()!,actor,input(),'mod');
          assert.equal(f.row()?.decision,'user');
          assert.equal(f.row()?.lease,undefined);
          f.restart();
          phase='saved';
        }else{assert.equal(f.row()?.decision,'cancel');phase='ended';alert='notApplied';}
        complete!();await result;
        break;
      case'resume':f.store.rooms.setPaused(route.roomId,false);phase='resuming';break;
      case'suspended':f.store.rooms.setPaused(route.roomId,true);f.restart();phase='saved';break;
      case'reserve':case'invalid':
        await f.requests.open(request,origin);
        assert.equal(f.sent.length,1);
        assert.equal(f.sent[0]!.decision.kind,'form');
        phase=event==='reserve'?'accepted':'ended';
        if(event==='invalid')alert='notApplied';
        break;
      case'requestEnd':
        now=claim.expires_at;
        f.requests.sweep();
        if(phase==='pending'){cut='revoked';break;}
        phase='ended';alert='notApplied';break;
      case'withdraw':f.requests.depart(route,route.generation);phase='ended';alert='notApplied';break;
      case'changed':await f.requests.open(request,undefined);phase='ended';alert='notApplied';break;
      default:assert.fail('未回放的原生提交事件 '+event);
    }
    assert.deepEqual({phase,choice,cut,alert},state,event);
    if(phase==='saved'||phase==='resuming')assert.equal(f.sent.length,0);
    if(phase==='unknown')assert.equal(attempts,1);
  }
  if(f.row()?.savedBy&&alert==='notApplied'){
    f.restart();f.requests.sweep();
    assert.deepEqual(f.user.feedback(f.x.id),{});
    assert.deepEqual(f.user.feedback(f.c.id),{native_feedback:[id]});
    assert.match(f.user.takeFeedback(f.c.id,id)!,name==='invalid'?/保存的回答不符合这个问题的要求/:/没有生效/);
    f.restart();assert.deepEqual(f.user.feedback(f.c.id),{});
    assert.equal(f.user.takeFeedback(f.c.id,id),undefined);
    assert.ok(f.sent.every(item=>item.decision.kind==='form'&&item.decision.action==='cancel'));
  }
});

test('交接保留同一窗口、请求编号、领取租约和绝对期限，末次决定在界面返回前已保存',async t=>{
  const f=setup(t),{request,origin,route,actor}=f;
  await f.requests.open(request,origin);
  const id=f.announced[0]!,claim=f.user.claim(actor,id),expiresAt=request.receivedAt!+timeout;
  assert.equal(claim.expires_at,expiresAt);
  await f.requests.open(request,origin);
  assert.deepEqual(f.announced,[id]);

  const other={...request,requestKey:'native/8',requestSeq:8};
  await f.requests.open(other,origin);
  assert.equal(f.user.snapshot(f.c.id).length,2);
  f.requests.close(route,other.requestKey);
  f.restart(timeout*2);
  assert.equal(f.sent.length,0);
  assert.deepEqual(f.ended,[f.announced[1]]);
  await f.requests.open(request,origin);
  assert.equal(f.announced.at(-1),id);
  assert.equal(f.user.snapshot(f.c.id)[0]?.expires_at,expiresAt);
  assert.throws(()=>f.user.claim(actor,id),{code:'native_request_claimed'});
  assert.throws(()=>f.user.release({...actor,sessionId:f.x.sessionId!},id,claim.lease),expired);
  const content={value:'私有答案'};
  f.user.answer(actor,{request_id:id,lease:claim.lease,action:'accept',content});
  const file=f.decisionFile(id);
  assert.equal(f.row()?.decision,'user');
  assert.equal(f.row()?.reservation,undefined);
  assert.ok(readFileSync(file,'utf8').includes(content.value));
  if(process.platform!=='win32')assert.equal(lstatSync(file).mode&0o077,0);
  assert.doesNotMatch(JSON.stringify([f.store.events(),f.row()]),/私有问题|私有答案/);
  f.restart();
  await f.requests.open(request,origin);
  assert.equal(f.user.snapshot(f.c.id).length,0);
  assert.deepEqual(f.sent.map(s=>s.decision),[{kind:'form',action:'accept',content}]);
  assert.equal(f.row()?.reservation?.commandId,11);
  f.restart();
  const [reply]=f.requests.replies(route);
  assert.equal(reply?.commandId,11);
  assert.equal(reply?.requestKey,request.requestKey);
  await f.sent[0]!.receipt({state:'submitted'});
  await f.requests.open(request,origin);
  assert.equal(f.sent.length,1);
  await reply!.receipt({state:'not_submitted',code:'agy_not_received'});
  await f.requests.open(request,origin);
  assert.deepEqual(f.sent.map(s=>s.decision),[f.sent[0]!.decision,f.sent[0]!.decision]);
  await reply!.receipt({state:'submitted'});
  assert.ok(f.row()?.reservation);
  await f.sent[1]!.receipt({state:'submitted'});
  assert.equal(f.row(),undefined);
  assert.equal(existsSync(file),false);
});

test('已过原始期限的断联审批只取消一次，新窗口和重入成员不能沿用旧授权',async t=>{
  const f=setup(t),{request,origin,route,actor}=f;
  await f.requests.open(request,origin);
  const id=f.announced[0]!,lease=f.user.claim(actor,id).lease;
  f.user.release(actor,id,lease,'unrenderable');
  f.restart();
  await f.requests.open(request,origin);
  assert.equal(f.user.snapshot(f.c.id)[0]?.native_form_required,true);
  const renewed=f.user.claim(actor,id);
  assert.notEqual(renewed.lease,lease);
  assert.throws(()=>f.user.answer(actor,{request_id:id,lease,action:'decline'}),expired);
  f.requests.detach(route);
  f.store.rooms.leave(route.roomId,f.c.id);
  const joined=f.store.rooms.join(route.roomId,f.c.id);
  await f.requests.open(request,{...origin,membershipId:joined.id});
  assert.equal(f.user.snapshot(f.c.id).length,0);
  assert.deepEqual(f.sent.map(s=>s.decision),[{kind:'form',action:'cancel'}]);
  await f.sent[0]!.receipt({state:'submitted'});
  const late={...request,requestKey:'native/9',requestSeq:9,receivedAt:Date.now()-timeout};
  await f.requests.open(late,{...origin,membershipId:joined.id});
  await f.requests.open(late,{...origin,membershipId:joined.id});
  assert.equal(f.sent.length,2);
  assert.deepEqual(f.sent[1]!.decision,{kind:'form',action:'cancel'});
  await f.sent[1]!.receipt({state:'unknown',code:'agy_disconnected'});
  assert.deepEqual(f.requests.replies(route),[]);
});

test('占号后连线中断只追索原命令，不发第二次答复；已证实退出只清理原代审批',async t=>{
  let attempts=0;
  const f=setup(t,async(_request,_decision,before)=>{
    if(before(12))attempts++;
    throw new BridgeError('agy_holder_detached','含敏感信息的测试异常');
  });
  const {request,origin,route,actor}=f;
  await f.requests.open(request,origin);
  const id=f.announced[0]!,claim=f.user.claim(actor,id);
  f.user.answer(actor,{request_id:id,lease:claim.lease,action:'decline'});
  await nextTurn();
  assert.equal(attempts,1);
  assert.doesNotMatch(JSON.stringify(f.store.events()),/含敏感信息/);
  f.restart();
  const [reply]=f.requests.replies(route);
  assert.equal(reply?.commandId,12);
  await f.requests.open(request,origin);
  assert.equal(attempts,1);
  assert.deepEqual(f.announced,[id]);
  f.requests.retire({...route,membershipId:'new'},route.generation);
  f.requests.retire(route,'different');
  assert.ok(existsSync(f.decisionFile(id)));
  f.requests.retire(route,route.generation);
  assert.equal(existsSync(f.decisionFile(id)),false);
  await reply!.receipt({state:'not_submitted',code:'agy_not_received'});
  assert.equal(f.row(),undefined);
});

test('离房和提示终态均不删除正在写入的用户答复，只有原回执能结清',async t=>{
  const f=setup(t),{request,origin,route,actor}=f;
  await f.requests.open(request,origin);
  const id=f.announced[0]!,{lease}=f.user.claim(actor,id);
  f.user.answer(actor,{request_id:id,lease,action:'accept',content:{value:'已提交'}});
  await nextTurn();
  f.requests.depart(route,route.generation);
  f.requests.withdraw(request,()=>true);
  f.requests.close(route,request.requestKey);
  assert.equal(f.row()?.reservation?.commandId,11);
  assert.equal(f.store.withdrawnNativeRequest(id,origin.peerId),undefined);
  assert.equal(f.sent.length,1);
  assert.ok(existsSync(f.decisionFile(id)));
  await f.sent[0]!.receipt({state:'submitted'});
  assert.equal(f.row(),undefined);
  assert.equal(existsSync(f.decisionFile(id)),false);
});

test('已证实未受理的答复在离房后改为撤回，重连不重弹或重复通知',async t=>{
  const f=setup(t),{request,origin,route,actor}=f;
  await f.requests.open(request,origin);
  const id=f.announced[0]!,{lease}=f.user.claim(actor,id);
  f.user.answer(actor,{request_id:id,lease,action:'accept',content:{value:'未送达'}});
  await nextTurn();
  f.restart();
  f.requests.depart(route,route.generation);
  await f.requests.replies(route)[0]!.receipt({state:'not_submitted',code:'agy_not_received'});
  f.requests.withdraw(request,()=>true);
  f.requests.depart(route,route.generation);
  assert.deepEqual(f.sent[1]?.decision,{kind:'form',action:'cancel'});
  assert.deepEqual(f.store.withdrawnNativeRequest(id,origin.peerId),{kind:'form',sessionChanged:false});
  assert.equal(f.store.withdrawnNativeRequest(id,f.x.id),undefined);
  assert.deepEqual(f.announced,[id]);
  assert.equal(existsSync(f.decisionFile(id)),false);
  await f.sent[1]!.receipt({state:'submitted'});
  assert.equal(f.row(),undefined);
  assert.equal(f.store.events().filter(event=>event.type==='agy.native_user.withdrawn').length,1);
});

test('排队中撤销窗口授权只允许取消，事务回滚不泄漏表单或提前关闭已提交审批',async t=>{
  let allow=true,resume!:()=>void;
  const gate=new Promise<void>(resolve=>{resume=resolve;}),sent:AgyNativeDecision[]=[];
  const f=setup(t,async(_request,decision,before,receipt)=>{
    await gate;
    if(!before(3))throw new BridgeError('agy_native_stale','已失去提交资格');
    sent.push(decision);
    await receipt({state:'submitted'});
  });
  const {request,origin,route,actor}=f;
  const open=()=>f.requests.open(request,origin,undefined,()=>allow);
  assert.throws(()=>f.store.transaction(()=>{void open();throw Error('回滚');}),/回滚/);
  await nextTurn();
  assert.equal(f.row(),undefined);
  assert.deepEqual(f.announced,[]);
  await open();
  const id=f.announced[0]!;
  assert.throws(()=>f.store.transaction(()=>{f.user.claim(actor,id);throw Error('回滚');}),/回滚/);
  const claim=f.user.claim(actor,id);
  assert.throws(()=>f.store.transaction(()=>{f.requests.close(route,request.requestKey);throw Error('回滚');}),/回滚/);
  assert.throws(()=>f.store.transaction(()=>{
    f.user.answer(actor,{request_id:id,lease:claim.lease,action:'decline'});
    throw Error('回滚');
  }),/回滚/);
  assert.equal(f.row()?.decision,undefined);
  f.user.answer(actor,{request_id:id,lease:claim.lease,action:'accept',content:{value:'不可重发'}});
  await nextTurn();
  assert.equal(f.row()?.decision,'user');
  allow=false;resume();
  await nextTurn();
  assert.deepEqual(sent,[{kind:'form',action:'cancel'}]);
  assert.equal(f.row(),undefined);
  assert.equal(existsSync(f.decisionFile(id)),false);
});
