import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {NativeRoomUser} from '../broker/rooms/native-user.js';
import type {AgyNativeRequest} from '../hosts/agy/contracts.js';
import type {Actor} from '../types.js';
import {fixture} from './support/broker-fixture.js';

function setup(t:TestContext){
  const {store,c,x}=fixture(t),agy=store.placeholder('agy',c.cwd),room=store.rooms.create([c.id,x.id,agy.id]);
  const binding=store.bindings.current(c.id)!,endpoint=store.endpoint(c.id)!;
  const actor:Actor={host:'claude',sessionId:c.sessionId!,callId:'native-form',binding:{key:binding.key,epoch:binding.epoch}};
  const origin={peerId:c.id,sessionId:actor.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:binding.epoch};
  const announced:string[]=[],native=new NativeRoomUser(store,(_origin,id)=>announced.push(id));
  t.after(()=>native.close());
  const scope={route:{roomId:room.id,memberId:agy.id,membershipId:store.rooms.membership(room.id,agy.id)!.id,
    generation:'agy-process',sessionId:'agy-session'},requestKey:'native-request',origin:null};
  const permission:AgyNativeRequest={...scope,kind:'permission',toolCall:{title:'更新文件'},options:[
    {optionId:'once',name:'允许一次',kind:'allow_once'},
    {optionId:'always',name:'始终允许',kind:'allow_always'},
    {optionId:'deny',name:'拒绝一次',kind:'reject_once'},
    {optionId:'never',name:'始终拒绝',kind:'reject_always'},
  ]};
  const present=(request:AgyNativeRequest=permission,expiresAt=Date.now()+120_000,abort=new AbortController())=>{
    const previous=announced.length;
    const result=native.present({request,origin,expiresAt,signal:abort.signal});
    return{id:announced[previous]!,result,abort};
  };
  return{store,c,x,room,actor,origin,endpoint,binding,native,present,scope};
}

test('原生权限请求只有原窗口能领取，关闭表单后可重领并提交确切的拒绝选项',async t=>{
  const f=setup(t);
  f.store.updatePeer(f.scope.route.memberId,{name:'审阅成员'});
  const request=f.present();
  assert.deepEqual(f.native.status(f.x.id),[]);
  for(const actor of [{...f.actor,via:'child'},{...f.actor,binding:undefined},
    {host:'codex' as const,sessionId:f.x.sessionId!,callId:'other'}])
    assert.throws(()=>f.native.claim(actor,request.id),{code:'native_request_expired'});

  const claim=f.native.claim(f.actor,request.id);
  assert.equal(claim.kind,'permission');
  assert.equal('title'in claim,false);
  assert.equal(claim.label,'审阅成员');
  assert.match(claim.message,/审阅成员/);
  assert.doesNotMatch(claim.message,/\{"title"/);
  assert.match(claim.message,/更新文件/);
  assert.deepEqual(claim.options,[{id:'once',label:'允许一次',kind:'allow_once'},{id:'always',label:'始终允许',kind:'allow_always'},
    {id:'deny',label:'拒绝一次',kind:'reject_once'},{id:'never',label:'始终拒绝',kind:'reject_always'}]);
  const schema=claim.requested_schema as {properties:{option:{enum:string[];enumNames:string[]}}};
  assert.deepEqual(schema.properties.option.enum,['once','always','deny','never']);
  assert.deepEqual(schema.properties.option.enumNames,['允许一次（允许这一次）','始终允许（以后都允许）','拒绝一次（这次不允许）','始终拒绝（以后都不允许）']);
  assert.equal(f.native.status(f.c.id)[0]?.claimed,true);
  assert.throws(()=>f.native.claim(f.actor,request.id),{code:'native_request_claimed'});
  const base={action:'accept' as const,request_id:request.id,lease:claim.lease};
  assert.throws(()=>f.native.answer(f.actor,{...base,content:{option:'拒绝一次'}}),{code:'agy_invalid_native_decision'});
  assert.throws(()=>f.native.answer(f.actor,{...base,content:{option:'deny',another:'once'}}),{code:'invalid_choice'});
  assert.throws(()=>f.native.answer(f.actor,{...base,action:'cancel'}),{code:'invalid_answer'});
  assert.deepEqual(f.native.release(f.actor,request.id,claim.lease),{pending:true});
  assert.equal(f.native.status(f.c.id)[0]?.claimed,false);

  const reopened=f.native.claim(f.actor,request.id);
  assert.notEqual(reopened.lease,claim.lease);
  assert.throws(()=>f.native.answer(f.actor,{...base,content:{option:'always'}}),{code:'native_request_expired'});
  assert.deepEqual(f.native.answer(f.actor,{...base,lease:reopened.lease,content:{option:'deny'}}),{applied:true});
  assert.deepEqual(await request.result,{kind:'permission',outcome:'selected',optionId:'deny'});
  assert.deepEqual(f.native.status(f.c.id),[]);
  assert.throws(()=>f.native.release(f.actor,request.id,reopened.lease),{code:'native_request_expired'});
});

test('界面无法渲染时保留原请求并转为原生表单，重新领取不会自动作答',async t=>{
  const f=setup(t),request=f.present(),first=f.native.claim(f.actor,request.id);
  f.native.release(f.actor,request.id,first.lease,'unrenderable');
  assert.equal(f.native.status(f.c.id)[0]?.native_form_required,true);
  assert.equal(f.native.status(f.c.id)[0]?.claimed,false);
  const next=f.native.claim(f.actor,request.id);
  assert.notEqual(next.lease,first.lease);
  f.native.answer(f.actor,{request_id:request.id,lease:next.lease,action:'accept',content:{option:'deny'}});
  assert.deepEqual(await request.result,{kind:'permission',outcome:'selected',optionId:'deny'});
});

test('原生表单校验字符串格式和基本字段，无效输入保留同一租约',async t=>{
  const f=setup(t);
  const properties={email:{type:'string',format:'email'},uri:{type:'string',format:'uri'},date:{type:'string',format:'date'},
    time:{type:'string',format:'date-time'},count:{type:'integer',minimum:1},enabled:{type:'boolean'},
    tags:{type:'array',items:{type:'string',enum:['a','b']}}};
  const requestedSchema={type:'object',properties,required:Object.keys(properties)};
  const request=f.present({...f.scope,kind:'form',message:'填写运行参数',requestedSchema});
  const claim=f.native.claim(f.actor,request.id);
  assert.equal(claim.kind,'form');
  assert.equal('title'in claim,false);
  assert.equal('options'in claim,false);
  assert.deepEqual(claim.requested_schema,requestedSchema);
  const fields={email:'test@example.org',uri:'urn:isbn:0451450523',date:'2024-02-29',time:'2024-02-29T16:15:00+08:00',
    count:2,enabled:false,tags:['b','a']};
  const answer=(content:Record<string,unknown>)=>f.native.answer(f.actor,{request_id:request.id,lease:claim.lease,action:'accept',content});
  for(const invalid of [{email:'missing-address'}, {uri:'example.org/path'}, {date:'2023-02-29'}, {time:'2024-02-29T16:15:00'},
    {count:0}, {tags:['unknown']}, {extra:'unexpected'}])
    assert.throws(()=>answer({...fields,...invalid}),{code:'agy_invalid_native_decision'});
  assert.throws(()=>answer({}),{code:'agy_invalid_native_decision'});
  assert.equal(f.native.status(f.c.id)[0]?.claimed,true);
  assert.deepEqual(answer(fields),{applied:true});
  assert.deepEqual(await request.result,{kind:'form',action:'accept',content:fields});
});

test('丢失界面可在租约到期后重新领取，原生请求到期或断线后不能作答',async t=>{
  const f=setup(t),base=Date.now();let elapsed=0;
  t.mock.method(Date,'now',()=>base+elapsed);
  const request=f.present(),claim=f.native.claim(f.actor,request.id);
  elapsed=claim.expires_at-base;
  assert.equal(f.native.status(f.c.id)[0]?.claimed,false);
  assert.throws(()=>f.native.answer(f.actor,{request_id:request.id,lease:claim.lease,action:'accept',content:{option:'once'}}),
    {code:'native_request_expired'});
  assert.deepEqual(f.native.release(f.actor,request.id,claim.lease),{pending:true});
  const renewed=f.native.claim(f.actor,request.id);
  assert.notEqual(renewed.lease,claim.lease);
  assert.throws(()=>f.native.release(f.actor,request.id,claim.lease),{code:'native_request_expired'});
  elapsed=120_000;
  assert.throws(()=>f.native.answer(f.actor,{request_id:request.id,lease:renewed.lease,action:'accept',content:{option:'once'}}),
    {code:'native_request_expired'});
  assert.equal(await request.result,undefined);

  const disconnected=f.present();
  const lease=f.native.claim(f.actor,disconnected.id).lease;
  disconnected.abort.abort();
  assert.equal(await disconnected.result,undefined);
  assert.throws(()=>f.native.release(f.actor,disconnected.id,lease),{code:'native_request_expired'});
  assert.deepEqual(f.native.status(f.c.id),[]);
  const expiredBeforePresent=f.present(undefined,Date.now());
  assert.equal(expiredBeforePresent.id,undefined);
  assert.equal(await expiredBeforePresent.result,undefined);
});

test('房间暂停、成员重新加入和原生端点换代撤销表单',async t=>{
  const f=setup(t);
  const paused=f.present();
  f.native.claim(f.actor,paused.id);
  f.store.rooms.setPaused(f.room.id,true);
  assert.deepEqual(f.native.status(f.c.id),[]);
  assert.equal(await paused.result,undefined);
  f.store.rooms.setPaused(f.room.id,false);

  const previous=f.present();
  f.store.rooms.leave(f.room.id,f.c.id);
  f.store.rooms.join(f.room.id,f.c.id);
  assert.throws(()=>f.native.claim(f.actor,previous.id),{code:'native_request_expired'});
  assert.equal(await previous.result,undefined);

  const rotated=f.present(),lease=f.native.claim(f.actor,rotated.id).lease;
  f.store.deactivate(f.c.id);
  f.store.saveEndpoint({...f.endpoint,epoch:'reconnected',active:true});
  assert.throws(()=>f.native.answer(f.actor,{request_id:rotated.id,lease,action:'accept',content:{option:'once'}}),
    {code:'native_request_expired'});
  assert.equal(await rotated.result,undefined);
});
