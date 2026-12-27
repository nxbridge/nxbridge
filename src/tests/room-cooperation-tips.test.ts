import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

const minute=60000;
interface State {running:boolean;gap:number;count:number;seen:number;pending:boolean;baseline:boolean;measured:boolean}
interface Clock {running:boolean;work:number;tip?:number;contact:number;count:number;seenBands:number[];pendingBand?:number;baselinePending?:boolean;usage?:{tokens:number}}
function setup(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),{broker}=f;
  const tips=broker.communicationTips,coop=tips.cooperation;
  const work=(peer:Peer,n:number)=>{
    for(let i=0;i<n;i++){t.mock.timers.tick(minute);coop.observe(peer);}
  };
  return{...f,tips,coop,work};
}
for(const [scenario,steps] of modelTraces<State>('cooperationTips'))
test('房间协作时钟与 Quint 一致 '+scenario,t=>{
  const {store,c,x,work,coop,tips}=setup(t);
  const room=store.rooms.create([c.id,x.id]);
  store.updatePeer(c.id,{state:'ready'});store.updatePeer(x.id,{state:'busy'});
  const send=(sender:Peer,recipient:Peer)=>store.rooms.accept({roomId:room.id,senderId:sender.id,callId:'同步',
    expectedRevision:store.rooms.room(room.id)!.revision,body:'进度',addressees:[{peerId:recipient.id,replyRequired:false}]});
  let offline=false,prior=steps[0]!.state;
  for(const {event,state} of steps){
    switch(event){
      case'init':break;
      case'work5':if(offline)t.mock.timers.tick(5*minute);else work(x,5);break;
      case'sleep':t.mock.timers.tick(5*minute);coop.observe(x);break;
      case'pause':store.rooms.setPaused(room.id,true);coop.changed(x);break;
      case'restart':offline=true;coop.restarted();break;
      case'ready':offline=false;store.rooms.setPaused(room.id,false);coop.changed(x);break;
      case'received':store.rooms.transition(send(c,x).deliveries[0]!,'contextObserved');break;
      case'retry':assert.ok(send(c,x).reused);break;
      case'sent':send(x,c);break;
      case'membership':store.rooms.leave(room.id,x.id);store.rooms.join(room.id,x.id);coop.changed(x);break;
      case'session':

        assert.equal(store.updatePeer(x.id,{sessionId:'下一会话'}).state,'ready');
        store.updatePeer(x.id,{state:'busy'});break;
      case'compact':case'duplicateCompact':coop.compacted(x,'原生压缩');break;
      case'usageBelow':case'usage400':case'usage600':case'usage850':
        coop.usage(x,{at:Date.now(),tokens:event==='usageBelow'?200000:Number(event.slice(5))*1000});break;
      case'low':case'medium':case'high':case'max':case'xhigh':{
        store.updatePeer(x.id,{effort:event});
        const text=tips.syncTip(x,30);
        assert.equal(!!text,state.gap<prior.gap,event);
        if(text){assert.doesNotMatch(text,/no partner yet|pairs on demand/);assert.equal(text.includes('long context'),prior.pending&&!state.pending);}
        break;
      }
      default:assert.fail(event);
    }
    const clock=store.setting<Clock>('cooperation:'+x.id)!;
    const seen=Math.max(0,...clock.seenBands)/1000;
    assert.deepEqual({running:clock.running,gap:Math.min(30,(clock.work-Math.max(clock.tip??0,clock.contact))/minute),
      count:clock.count,seen,pending:!!clock.pendingBand,baseline:!!clock.baselinePending,
      measured:clock.usage?clock.usage.tokens>=seen*1000:seen===0&&!clock.baselinePending},state,event);
    prior=state;
  }
});

test('待答只暂停当前参与问答的成员，退出重入后旧问题不能再阻塞协作',t=>{
  const {store,c,x,coop,work,tips}=setup(t),room=store.rooms.create([x.id,c.id]);
  store.updatePeer(c.id,{state:'ready'});store.updatePeer(x.id,{state:'busy',effort:'low'});
  const question=store.rooms.accept({roomId:room.id,senderId:x.id,expectedRevision:room.revision,callId:'问答',
    body:'请确认',addressees:[{peerId:c.id,replyRequired:false}]}).message;
  store.saveQuestion({id:'待答',pairId:room.id,from:x.id,to:c.id,format:'codex',actorKey:'问答',status:'pending',
    createdAt:Date.now(),expiresAt:Date.now()+60*minute,messageId:question.id,items:[],original:[]});
  work(x,20);assert.equal(tips.syncTip(x,30),undefined);
  store.rooms.leave(room.id,c.id);store.rooms.join(room.id,c.id);coop.changed(c);
  work(x,15);assert.match(tips.syncTip(x,30)!,/no contact 15m/);
});

for(const host of ['codex','claude','agy'] as const)
test('任意房间的'+host+'根会话只在其他成员可用时计时，短配置仍有十五分钟下限',t=>{
  const {store,broker,x,c,tips,coop,work}=setup(t);
  const agy=store.register(registration('agy','g')),peer=({codex:x,claude:c,agy})[host];
  const [available,other]=[x,c,agy].filter(member=>member!==peer) as [Peer,Peer];
  const room=store.rooms.create([peer.id,available.id,other.id]);
  store.updatePeer(other.id,{state:'busy'});store.updatePeer(available.id,{state:'offline'});
  store.updatePeer(peer.id,{state:'busy',effort:'low'});
  broker.config.syncTipMinutes=2;
  const tip=()=>tips.syncTip(peer,broker.config.syncTipMinutes);
  work(peer,31);assert.equal(tip(),undefined);
  store.updatePeer(available.id,{state:'ready'});
  work(peer,8);
  const bystander=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:other.id,
    callId:'旁听',body:'其他人的工作',addressees:[{peerId:available.id,replyRequired:false}]});
  const copy=bystander.deliveries.find(row=>row.peerId===peer.id)!;
  store.rooms.transition(copy,'contextObserved');
  coop.usage(peer,{at:Date.now(),tokens:450000});
  work(peer,6);assert.equal(tip(),undefined);
  work(peer,1);assert.match(tip()!,/no contact 15m, long context/);
  broker.config.syncTipMinutes=0;work(peer,30);assert.equal(tip(),undefined);
});

function busyRoom(t:TestContext){
  const {store,broker,c,x,tips,coop,work}=setup(t),rooms=broker.enableRooms();
  const y=store.register(registration('codex','y',{state:'ready'})),room=store.rooms.create([c.id,x.id,y.id]);
  store.updatePeer(c.id,{state:'ready'});
  const worker=store.updatePeer(x.id,{state:'busy',effort:'low'});
  const actor=(peer:Peer,callId:string)=>({host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,
    binding:store.bindings.current(peer.id)});
  const request=(peer:Peer,id:string)=>rooms.send({actor:actor(peer,id),to:x.id,message:'请核验 '+id,reply_expected:true}).message.id;
  const read=(...ids:string[])=>{
    for(const id of ids)assert.ok(store.rooms.transition(store.rooms.deliveryFor(id,x.id)!,'contextObserved'));
  };
  const advance=(minutes:number,ms=0)=>{
    work(worker,minutes);
    if(ms){t.mock.timers.tick(ms);coop.observe(worker);}
  };
  const tip=()=>tips.syncTip(worker,broker.config.syncTipMinutes);
  const refresh=()=>broker['runtimeHealth'].refreshRoomNotices();
  const notice=(peer:Peer)=>broker.deliveryHealth.peek(room.id,peer.id,false,
    n=>n.kind==='room:health:'+x.id+':busy_unanswered')[0]?.message;
  return{store,rooms,c,y,worker,actor,request,read,advance,tip,refresh,notice,coop};
}

test('按委派人列出已到期的请求，同一毫秒内在同步提示之后才读到的请求从下次提示起算',t=>{
  const {rooms,c,y,actor,request,read,advance,tip,refresh,notice}=busyRoom(t);
  const first=request(c,'甲'),second=request(c,'乙'),other=request(y,'丙'),late=request(c,'丁');
  read(first,second,other);
  advance(15);assert.ok(tip());
  read(late);
  advance(15);assert.ok(tip());refresh();
  const a=notice(c),b=notice(y);
  assert.ok(a&&b);
  assert.ok(a.includes(first+' ~30 min ago')&&b.includes(other+' ~30 min ago'));
  assert.ok(a.includes(first)&&a.includes(second)&&!a.includes(other)&&!a.includes(late));
  assert.ok(b.includes(other)&&![first,second,late].some(id=>b.includes(id)));
  rooms.resolveOnly({actor:actor(c,'撤回前两项'),message:'',resolves:[first,second]});
  refresh();assert.equal(notice(c),undefined);
  advance(15);refresh();
  assert.ok(notice(c)?.includes(late));
});

test('未定向的进度只供旁听，点名只结束该委派人的等待，明确全发才结束所有等待',t=>{
  const {rooms,c,y,worker,actor,request,read,advance,tip,refresh,notice}=busyRoom(t);
  const first=request(c,'甲'),other=request(y,'乙');
  read(first,other);
  advance(15);assert.ok(tip());
  advance(5);rooms.send({actor:actor(worker,'旁听'),intent:'progress',message:'继续核验'});
  advance(5);rooms.send({actor:actor(worker,'点名'),intent:'progress',to:y.id,message:'已核验一项'});
  advance(5);refresh();
  assert.ok(notice(c)?.includes(first));assert.equal(notice(y),undefined);
  rooms.send({actor:actor(worker,'全发'),intent:'progress',to:'all',message:'进度同步'});
  refresh();assert.equal(notice(c),undefined);
});

test('纯长上下文提示不启动欠答计时，静默提示后的周期按当前 high 强度满二十五分钟',t=>{
  const {store,c,worker,request,read,advance,tip,refresh,notice,coop}=busyRoom(t);
  store.updatePeer(worker.id,{effort:'xhigh'});
  const id=request(c,'核验');
  read(id);
  advance(15);coop.usage(worker,{at:Date.now(),tokens:450000});
  assert.match(tip()!,/long context/);
  advance(30);refresh();assert.equal(notice(c),undefined);
  assert.ok(tip());
  store.updatePeer(worker.id,{effort:'high'});
  advance(24,minute-1);refresh();assert.equal(notice(c),undefined);
  advance(0,1);refresh();assert.ok(notice(c)?.includes(id));
});
