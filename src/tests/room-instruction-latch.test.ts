import assert from 'node:assert/strict';
import test from 'node:test';
import {RoomInstructions} from '../broker/rooms/instructions.js';
import {AGY_ROOM_INSTRUCTIONS,CODEX_ROOM_INSTRUCTIONS} from '../integration/room-instructions.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

test('Codex 在加入多人上下文时锁定规则，压缩和新成员加入会重新附带',t=>{
  const f=fixture(t),rules=new RoomInstructions(f.store);
  f.store.pair(f.c.id,f.x.id);
  assert.equal(rules.codex(f.x,'SessionStart'),undefined);
  const y=f.store.register(registration('codex','y')),pair=f.store.pairFor(f.x.id)!,room=f.store.rooms.promotePair(pair.id,y.id,f.store.rooms.room(pair.id)!.revision);
  assert.equal(rules.codex(f.x,'PostToolUse'),CODEX_ROOM_INSTRUCTIONS);
  assert.equal(rules.codex(f.x,'PostToolUse'),undefined);
  assert.equal(rules.codex(f.x,'SessionStart'),CODEX_ROOM_INSTRUCTIONS);
  assert.equal(rules.codex(f.x,'UserPromptSubmit'),undefined);
  const z=f.store.register(registration('codex','z'));f.store.rooms.join(room.id,z.id);
  assert.equal(rules.codex(f.x,'PostToolUse'),CODEX_ROOM_INSTRUCTIONS);
  assert.equal(rules.codex(f.x,'PostToolUse'),undefined);
  f.store.rooms.leave(room.id,z.id);
  assert.equal(rules.codex(f.x,'PostToolUse'),undefined);
  f.store.rooms.leave(room.id,y.id);
  assert.equal(rules.codex(f.x,'SessionStart'),undefined);
});

test('Gemini 只有同一原生会话的提示确认后才锁定全文，重新加入不能继承旧锁定',t=>{
  const f=fixture(t),rules=new RoomInstructions(f.store),g=f.store.placeholder('agy',f.x.cwd);
  f.store.updatePeer(g.id,{sessionId:'native-gemini'});
  const room=f.store.rooms.create([f.c.id,f.x.id,g.id]);
  const route={roomId:room.id,memberId:g.id,membershipId:f.store.rooms.membership(room.id,g.id)!.id,generation:'first',sessionId:'native-gemini'};
  assert.equal(rules.prepareAgy(route)?.text,AGY_ROOM_INSTRUCTIONS);
  assert.equal(rules.prepareAgy(route)?.text,AGY_ROOM_INSTRUCTIONS);
  rules.settleAgy({...route,sessionId:'different'},undefined,true);
  assert.equal(rules.prepareAgy(route)?.text,AGY_ROOM_INSTRUCTIONS);
  rules.settleAgy(route,undefined,true);
  assert.equal(rules.prepareAgy({...route,generation:'restarted'})?.text,undefined);
  f.store.rooms.leave(room.id,g.id);f.store.rooms.join(room.id,g.id);
  const rejoined={...route,membershipId:f.store.rooms.membership(room.id,g.id)!.id};
  rules.settleAgy(route,undefined,true);
  assert.equal(rules.prepareAgy(rejoined)?.text,AGY_ROOM_INSTRUCTIONS);
});
