import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import type {Actor,Peer} from '../types.js';
import type {RoomDelivery,RoomMessage,RoomReplyResolution} from '../shared/room-model.js';
import type {RoomSendRequest} from '../broker/rooms/coordinator.js';
import {shortRoomMessageId} from '../broker/rooms/message-ids.js';
import {PendingProjectionGate,roomPendingProjection} from '../broker/rooms/pending-projection.js';
import {receivedRoomMessage,roomHeader} from '../broker/rooms/presentation.js';
import {modelToolResult} from '../integration/mcp/model-output.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

interface PendingFrame {
  page:{total:number;addressed:number;op:number;items:{id:string;addressed:boolean;op:boolean;reply:boolean}[]};
  mcp:'full'|'unchanged'|'empty';
}

function setup(t:TestContext,legacy=false){
  const {broker,store,c:author,x:a}=fixture(t),rooms=broker.enableRooms(),ledger=store.rooms;
  const b=store.register(registration('agy','b')),pair=legacy?store.pair(author.id,a.id):undefined;
  const roomId=pair?.id??ledger.create([author.id,a.id,b.id]).id;
  let serial=0;
  const actor=(peer:Peer):Actor=>({host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,
    binding:store.bindings.current(peer.id),callId:'pending-'+(++serial)});
  const send=(to:string|string[],options:Partial<RoomSendRequest>={})=>
    rooms.send({actor:actor(author),to,message:'房间原件',...options}).message;
  const read=(message:RoomMessage)=>assert.ok(ledger.transition(ledger.deliveryFor(message.id,a.id)!,'contextObserved'));
  const withdraw=(message:RoomMessage)=>rooms.resolveOnly({actor:actor(author),message:'',resolves:[message.id]});
  const gate=new PendingProjectionGate(),scope=[a.id,a.sessionId,store.bindings.current(a.id)?.epoch??'',''].join('\0');
  function observe(){
    const page=roomPendingProjection(store,a);
    if(!page)gate.reset();
    const output=modelToolResult('send_message',{status:'sent',model_text:'已发送',deliveries:[],
      ...(page?{unread_pending:gate.apply(scope,page)}:{})}) as {unread_pending?:unknown};
    return{page,mcp:output.unread_pending};
  }
  return{store,ledger,rooms,author,a,b,pair,roomId,actor,send,read,withdraw,observe};
}

for(const [scenario,steps] of modelTraces<PendingFrame>('roomPending'))
test('房间待读、收件提示和 MCP 摘要对照 Quint 轨迹 '+scenario,t=>{
  const {store,ledger,rooms,author,a,b,pair,roomId,actor,send,read,withdraw,observe}=setup(t,steps[1]!.event.startsWith('legacy'));
  const originals=new Map<string,{message:RoomMessage;copy:RoomDelivery}>();
  function keep(id:string,message:RoomMessage){
    originals.set(id,{message,copy:ledger.deliveryFor(message.id,a.id)!});
  }
  const task=()=>originals.get('task')!.message;
  let resolution:RoomReplyResolution|undefined;
  for(const {event,state} of steps){

    switch(event){
      case'init':case'peek':break;
      case'duplicate':case'unique':store.updatePeer(b.id,{name:event==='duplicate'?author.name:b.name});break;
      case'namespace':store.saveEndpoint({...store.endpoint(a.id)!,mcpNamespace:'nxbridge'});break;
      case'legacy':case'legacyTopic':{
        assert.ok(pair);
        const original=store.accept(pair,author,'旧配对任务',author.sessionId+':start',undefined,undefined,'explicit',true);
        ledger.adoptPair(roomId,ledger.room(roomId)!.revision);
        ledger.join(roomId,b.id);
        keep('task',ledger.message(original.id)!);
        if(event==='legacyTopic')read(send(a.id,{in_reply_to:original.id,message:'继续旧件'}));
        break;
      }
      case'any':case'named':case'namedA':case'namedB':{
        const required=event==='any'?undefined:event==='named'?[a.id,b.id]:[event==='namedA'?a.id:b.id];
        keep('task',send([a.id,b.id],{reply_expected:true,required_responders:required}));
        break;
      }
      case'mixed':
        keep('cc1',send(b.id));keep('task',send(a.id,{reply_expected:true}));keep('op',send('op'));
        keep('cc2',send(b.id));keep('note',send(a.id));keep('other',send(a.id,{reply_expected:true}));keep('cc3',send(b.id));
        break;
      case'deferred':{
        const first=send(b.id);read(first);
        keep('task',send(b.id,{in_reply_to:first.id}));
        assert.equal(ledger.deliveryFor(task().id,a.id)?.eligibility,'deferred');
        break;
      }
      case'release':assert.equal(rooms.follow(actor(a),task().topicId!).released[0]?.messageId,task().id);break;
      case'claim':assert.ok(ledger.claim(ledger.deliveryFor(task().id,a.id)!,'领取'));break;
      case'read':read(task());break;
      case'withdraw':withdraw(task());resolution='withdrawn';break;
      case'bookA':
        rooms.resolveOnly({actor:actor(a),message:'',resolves:[task().id]});
        resolution='resolved_without_message';break;
      case'resolveB':
        read(rooms.send({actor:actor(b),message:'已核验',to:author.id,resolves:[task().id]}).message);
        if(steps[1]!.event==='any')resolution='satisfied_by_peer';
        break;
      case'linkA':
        rooms.send({actor:actor(a),message:'核验完毕',in_reply_to:task().id});
        resolution='answered';break;
      case'close':case'reopen':read(send('all',{in_reply_to:task().id,close_topic:event==='close'}));break;
      case'pause':case'resume':ledger.setPaused(roomId,event==='pause');break;
      case'authorLeft':ledger.leave(roomId,author.id);break;
      case'authorRejoin':ledger.join(roomId,author.id);break;
      case'rejoinA':ledger.leave(roomId,a.id);ledger.join(roomId,a.id);break;
      case'fresh':keep('fresh',send(a.id,{reply_expected:true}));break;
      default:assert.fail('未知事件 '+event);
    }

    const before=[...originals.values()].map(({copy})=>ledger.delivery(copy));
    const {page,mcp}=observe(),{total,addressed,op,items}=state.page;
    if(event==='duplicate'||event==='unique')assert.equal(page?.items[0]?.from,event==='duplicate'?author.id:author.name);
    if(event==='namespace')assert.match(page!.hint,/nxbridge\.receive_messages/);
    assert.equal(ledger.hasPending(a.id,true),total>0,event);
    const counts={total,addressed,...(op?{operator:op}:{})};
    assert.deepEqual(page&&{total:page.total,addressed:page.addressed,op:page.operator??0,
      items:page.items.map(item=>({id:item.id,addressed:!!item.addressed,op:item.intent==='operator',reply:!!item.reply_expected}))},
      total?{...state.page,items:items.map(item=>({...item,id:shortRoomMessageId(store,roomId,originals.get(item.id)!.message.id)}))}:undefined,event);
    assert.deepEqual(mcp,state.mcp==='full'?page:state.mcp==='empty'?undefined:{...counts,unchanged:true},event);

    const history=rooms.read(actor(a)).messages,owed=ledger.owedReplies(roomId,a.id,[author.id]);
    for(const [id,{message,copy}] of originals){
      const label:string=event+' / '+id;
      const entry=history.find(row=>row.id===message.id);
      const expected=items.find(item=>item.id===id)?.reply??owed.includes(message.id);
      const settled=id==='task'?resolution:undefined;
      if(entry){
        const saved=entry.deliveries.find(row=>row.membershipId===copy.membershipId)!;
        assert.equal(saved.replyRequired,copy.replyRequired,label);
        assert.equal(saved.replyResolution,settled,label);
      }else assert.notEqual(ledger.delivery(copy)?.eligibility,'ready',label);

      const header=roomHeader(store,message,copy),received=receivedRoomMessage(store,message,copy);
      const policy=expected?ledger.replyPolicy(message.id):undefined;
      assert.equal(/ reply_expected(?:=any)?(?:[ ;]|\])/.test(header),expected,label);
      assert.equal(header.includes(' reply_expected=any'),policy==='any',label);
      assert.equal(received.reply_expected,expected?true:undefined,label);
      assert.equal(received.reply_policy,policy,label);
      assert.equal(received.reply_resolution,settled,label);
    }
    assert.deepEqual([...originals.values()].map(({copy})=>ledger.delivery(copy)),before,'查看摘要不领取或改写原件 '+event);
  }
});

test('第六件撤回不刷新同会话的前五件，移入展示范围时没有回复要求',t=>{
  const {a,send,read,withdraw,observe}=setup(t);
  const notes=Array.from({length:5},()=>send(a.id)),hidden=send(a.id,{reply_expected:true});
  const first=observe();
  assert.equal(first.page?.items.length,5);
  withdraw(hidden);
  assert.deepEqual(observe().mcp,{total:6,addressed:6,unchanged:true});
  read(notes[0]!);
  const {page,mcp}=observe(),last=page!.items.at(-1)!;
  assert.deepEqual(mcp,page);
  assert.ok(hidden.id.startsWith(last.id));
  assert.equal(last.reply_expected,undefined);
});

test('待读摘要同一页只查一次名单，广播与用户转达无需查收件人明细',t=>{
  const {store,ledger,a,send}=setup(t);
  const messages=['all','op','all'].map(to=>send(to));
  const roster=t.mock.method(ledger,'members');
  const page=roomPendingProjection(store,a);
  assert.equal(page?.items.length,messages.length);
  assert.equal(roster.mock.callCount(),1);
  const details=t.mock.method(ledger,'deliveries');
  for(const message of messages){
    const delivery=ledger.deliveryFor(message.id,a.id)!;
    const to=message.intent==='operator'?'op':'all';
    assert.equal(receivedRoomMessage(store,message,delivery).to,to);
    assert.ok(roomHeader(store,message,delivery).includes(' to "'+to+'"'));
  }
  assert.equal(details.mock.callCount(),0);
});
