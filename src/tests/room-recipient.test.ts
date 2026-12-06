import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveRoomRecipient,type RoomView} from '../types.js';

test('多成员收件人按成员身份选择，允许第三宿主和同宿主成员',()=>{
  const claude='claude-1',codex='codex-1',thirdHostA='test-host-1',thirdHostB='test-host-2';
  const room:RoomView=[claude,codex,thirdHostA,thirdHostB];
  assert.equal(resolveRoomRecipient(room,claude,thirdHostA),thirdHostA);
  assert.equal(resolveRoomRecipient(room,thirdHostA,thirdHostB),thirdHostB);
  assert.equal(resolveRoomRecipient(room,thirdHostA),undefined);
  assert.equal(resolveRoomRecipient(room,thirdHostA,thirdHostA),undefined);
  assert.equal(resolveRoomRecipient(room,thirdHostA,'outsider'),undefined);
  assert.equal(resolveRoomRecipient(room,'outsider',thirdHostB),undefined);
});
