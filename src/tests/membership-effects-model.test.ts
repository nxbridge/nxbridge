import test from 'node:test';
import assert from 'node:assert/strict';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {modelTraces} from './support/model-traces.js';

interface EffectState {
  subject:'same'|'changed'|'left';recipient:'same'|'changed'|'left';
  paused:boolean;disabled:boolean;attempted:boolean;
  notice:'ready'|'prepared'|'sent'|'unknown'|'observed'|'cancelled';
}

for(const [name,frames] of modelTraces<EffectState>('membershipEffects'))test('通知资格回放 '+name,t=>{
  const {store,c,x}=fixture(t),other=store.register(registration('codex','other'));
  const group=store.rooms.create([c.id,x.id,other.id]).id,id='effect';
  const key=deliveryHealthKey(group,x.id),original=(peer:string)=>store.rooms.membership(group,peer)?.id;
  const subject=original(c.id),recipient=original(x.id);
  const member=(peer:string,first:string|undefined)=>{
    const current=original(peer);
    return !current?'left':current===first?'same':'changed';
  };
  let health=new DeliveryHealth(store),attempt:string|undefined,previous:string|undefined;
  const entry=()=>store.setting<{notices:RuntimeNotice[]}>(key)?.notices.find(n=>n.id===id);
  const actual=():EffectState=>{
    const saved=entry(),state=health.noticeState(group,x.id,id);
    assert.ok(saved&&state);
    return{subject:member(c.id,subject),recipient:member(x.id,recipient),paused:store.rooms.room(group)!.paused,
      disabled:store.peer(x.id).enabled===false,attempted:!!saved.attempts,
      notice:state==='pending'?'ready':state==='sending'?'prepared':state==='submitted'?'observed':
        state==='denied'?'cancelled':saved.submissionOpen?'sent':'unknown'};
  };
  const commit=()=>{
    const notice=health.prepare(group,x.id,id);
    if(notice){assert.ok(notice.attemptId);previous=attempt;attempt=notice.attemptId;}
  };
  for(const [step,{event,state}] of frames.entries()){
    switch(event){
      case'init':health.enqueue(group,x.id,{id,subjectId:c.id,kind:'room:delivery_terminal',tier:4,
        state:'pending',wake:true,message:'等待原成员处理',consumesNoticeCredit:false});break;
      case'queue':health.take(group,x.id);break;
      case'commit':commit();break;
      case'pause':case'resume':store.rooms.setPaused(group,event==='pause');break;
      case'disable':case'enable':store.updatePeer(x.id,{enabled:event==='enable'});break;
      case'leaveSubject':store.rooms.leave(group,c.id);break;
      case'leaveRecipient':store.rooms.leave(group,x.id);break;
      case'replaceSubject':case'replaceRecipient':case'unrelated':{
        const peer=event==='replaceSubject'?c:event==='replaceRecipient'?x:other;
        store.rooms.leave(group,peer.id);store.rooms.join(group,peer.id);break;
      }
      case'archive':store.rooms.archive(group);break;
      case'restart':health=new DeliveryHealth(store);health.restartNotices(group,x.id);break;
      case'rollback':
        assert.throws(()=>store.transaction(()=>{
          health.prepare(group,x.id,id);store.rooms.leave(group,c.id);throw Error('撤销事务');
        }),/撤销事务/);break;
      case'lost':case'receipt':case'unsent':
        health.acknowledge(group,x.id,id,event==='lost'?'unknown':event==='receipt'?'submitted':'pending',undefined,attempt);break;
      case'staleReceipt':case'staleUnsent':
        health.acknowledge(group,x.id,id,event==='staleReceipt'?'submitted':'pending',undefined,previous??'更早的尝试');break;
      default:assert.fail('未处理的 Quint 事件 '+event);
    }
    assert.deepEqual(actual(),state,step+' '+event);
    if(state.notice==='cancelled'||state.paused||state.disabled){
      assert.deepEqual(health.peek(group,x.id),[]);
      assert.equal(health.recordedCanWake(group,x.id,id),false);
    }
  }
});
