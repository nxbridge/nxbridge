import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {composeMemberRules} from '../integration/member-rules.js';
import {AGY_ROOM_INSTRUCTIONS,CODEX_ROOM_INSTRUCTIONS} from '../integration/room-instructions.js';

test('没有规则组装器时的 Codex/Gemini 后备文字就是成员规则的完整组合，不另存一份',()=>{
  assert.equal(CODEX_ROOM_INSTRUCTIONS,composeMemberRules('codex','unknown'));
  assert.equal(AGY_ROOM_INSTRUCTIONS,composeMemberRules('agy','unknown'));
  for(const text of [CODEX_ROOM_INSTRUCTIONS,AGY_ROOM_INSTRUCTIONS])assert.doesNotMatch(text,/\p{Script=Han}/u);
});


test('Claude 的 room.js 不内嵌房间规则',()=>{
  const claudeRoom=readFileSync(new URL('../../plugins/claude/hooks/room.js',import.meta.url),'utf8');
  assert.equal(claudeRoom.includes('- disagreement:'),false);
});
