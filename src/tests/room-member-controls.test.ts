import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {managedRecoveryKey,type ManagedIncident} from '../broker/recovery/managed-recovery.js';
import {hostingRecord,writeHosting} from '../broker/recovery/session-hosting.js';
import type {Actor,Peer} from '../types.js';

const actor=(peer:Peer):Actor=>({host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId:'成员操作'});

for(const hosts of [['claude','codex'],['claude','agy'],['codex','agy'],['claude','codex','agy']] as const){
  test(`${hosts.join('、')}房间按成员定位设置和恢复，旧别名只能选唯一成员`,async t=>{
    const {store,broker,c,x}=fixture(t);
    const agyInput=registration('agy','g');
    agyInput.endpoint={...agyInput.endpoint,mode:'agy-acp',runtimeId:'agy-gen'};
    const agy=store.register(agyInput);
    const byHost={claude:c,codex:x,agy},members=hosts.map(host=>byHost[host]);
    const room=store.rooms.create(members.map(peer=>peer.id));
    for(const caller of members){
      const alternatives=members.filter(peer=>peer.id!==caller.id);
      if(alternatives.length>1){
        for(const method of ['partner.profile','partner.recover'])
          await assert.rejects(broker.dispatch(method,{actor:actor(caller)}),{code:'target_required'});
        await assert.rejects(broker.dispatch('member.switch',{actor:actor(caller),target:'partner',enabled:false,user_requested:true}),{code:'target_required'});
      }
      for(const target of alternatives){
        const selector={actor:actor(caller),...(alternatives.length>1?{target_member_id:target.id}:{})};
        const profile=await broker.dispatch('partner.profile',selector);
        assert.equal((profile as {member_id:string}).member_id,target.id);
        const recovery=await broker.dispatch('partner.recover',selector);
        assert.equal((recovery as {member_id:string}).member_id,target.id);
        if(target.host==='agy')await assert.rejects(broker.dispatch('partner.recover',{...selector,action:'retry'}),{code:'recovery_unsupported'});
      }
      assert.equal(store.cooperationFor(caller.id)?.id,room.id);
    }
  });
}

test('目标宿主相同仍按成员 ID 区分，旧事件及托管记录受成员代次约束',async t=>{
  const {store,broker,c,x}=fixture(t);
  const other=store.register(registration('codex','另一 Codex'));
  const outside=store.register(registration('codex','房间外 Codex'));
  const room=store.rooms.create([c.id,x.id,other.id]);
  const old=store.cooperationFor(other.id)!;
  const incident:ManagedIncident={version:1,id:'原事件',peerId:other.id,pairId:room.id,membershipId:old.membershipId,host:'codex',
    sessionId:other.sessionId!,configHome:'',openedAt:0,updatedAt:0,state:'exhausted',proof:{},attempts:[],nextAt:0,noticeId:'原通知'};
  store.setSetting(managedRecoveryKey(other.id),incident);
  writeHosting(store,other,{background:false});
  const selector={actor:actor(x),target_member_id:other.id};
  assert.equal((await broker.dispatch('partner.profile',{...selector,host:'codex'}) as {member_id:string}).member_id,other.id);
  await assert.rejects(broker.dispatch('partner.profile',{...selector,target_member_id:outside.id}),{code:'invalid_target'});
  await assert.rejects(broker.dispatch('partner.profile',{...selector,action:'set',model:'不会请求的模型'}),{code:'process_owned_by_user'});
  await assert.rejects(broker.dispatch('hosting.status',{pair_id:room.id}),{code:'target_required'});
  const hosted=await broker.dispatch('hosting.status',{target_member_id:other.id});
  assert.equal((hosted as {hosting:{member_id:string}}).hosting.member_id,other.id);
  assert.equal((await broker.dispatch('partner.recover',selector) as {incident:{id:string}}).incident.id,incident.id);
  const switched=await broker.dispatch('member.switch',{...selector,enabled:false,user_requested:true}) as {member_id:string;message:string};
  assert.equal(switched.member_id,other.id);
  assert.match(switched.message,/^Codex「.*」的 nxbridge 已关闭/);
  assert.equal(store.peer(other.id).enabled,false);
  assert.equal(store.peer(x.id).enabled,true);
  await assert.rejects(broker.dispatch('member.switch',{...selector,enabled:true,user_requested:true}),err=>{
    assert.equal((err as {code?:string}).code,'member_enable_human_required');
    assert.match(String(err),/agy/);
    return true;
  });
  store.updatePeer(other.id,{enabled:true});
  store.rooms.setPaused(room.id,true);
  await assert.rejects(broker.dispatch('partner.recover',selector),err=>{
    assert.equal((err as {code?:string}).code,'paused');
    assert.match(String(err),new RegExp(`nxbridge room resume --room ${room.id}`));

    assert.equal((err as {user_text?:string}).user_text,`房间已暂停，消息已保留。在独立终端运行 nxbridge room resume --room ${room.id} 恢复。`);
    return true;
  });
  store.rooms.setPaused(room.id,false);
  store.rooms.leave(room.id,other.id);
  store.rooms.join(room.id,other.id);
  assert.equal(hostingRecord(store,other),undefined);
  await assert.rejects(broker.dispatch('partner.recover',{...selector,incident_id:incident.id}),{code:'incident_changed'});
});
