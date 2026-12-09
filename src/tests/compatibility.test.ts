import test from 'node:test';
import assert from 'node:assert/strict';
import { platformCompatibility, versionCompatibility, requireCodexVersion } from '../install/compatibility.js';
import { claudeBackgroundMode } from '../hosts/claude/claude-capability.js';
import {ownedSocketDirectory} from '../shared/local-paths.js';

test('版本按数字比较，Codex 最低为 0.164，Claude 保留能力预检',()=>{
  for(const version of ['codex-cli 0.99.0','codex-cli 0.163.9','unknown'])assert.throws(()=>requireCodexVersion(version),{code:'codex_version'});
  for(const version of ['codex-cli 0.164.0','codex-cli 0.166.0','codex-cli 0.200.0'])assert.doesNotThrow(()=>requireCodexVersion(version));
  assert.equal(versionCompatibility('codex','codex-cli 0.99.0').status,'older-than-tested');
  assert.equal(versionCompatibility('codex','codex-cli 0.164.0').status,'tested');
  assert.equal(versionCompatibility('codex','codex-cli 0.165.0').status,'untested');
  assert.equal(versionCompatibility('codex','codex-cli 0.200.0').status,'untested');
  assert.equal(versionCompatibility('claude','2.1.99 (Claude Code)').status,'older-than-tested');
  assert.equal(versionCompatibility('claude','2.1.316 (Claude Code)').status,'tested');
  assert.equal(versionCompatibility('claude','unknown').status,'unrecognized');
  assert.match(versionCompatibility('claude','2.0.1 (Claude Code)').notice,/不会仅因版本号拒绝/);
});

test('macOS 明确未验收，原生后台不可用时不能启用 Linux 子进程模式',()=>{
  assert.equal(platformCompatibility('darwin').accepted,false);assert.match(platformCompatibility('darwin').notice,/尚未完成实机验收/);
  assert.equal(claudeBackgroundMode({available:false},'darwin'),'unsupported');assert.equal(claudeBackgroundMode({available:false},'linux'),'child');
});

test('Claude 规则载体版本缺口只给说明，不拒绝旧通信；开发版使用基础版本',()=>{
  assert.match(versionCompatibility('claude','2.1.329 (Claude Code)').notice,/已有的房间照常通信.*不会组新房间/);
  assert.match(versionCompatibility('claude','unknown').notice,/读不到可识别的 Claude Code 版本/);
  for(const [reported,status] of [['2.1.332 (Claude Code)','tested'],['2.1.337 (Claude Code)','tested'],['2.1.337-dev (Claude Code)','untested']] as const){
    const result=versionCompatibility('claude',reported);
    assert.doesNotMatch(result.notice,/无法确认 Claude 已收到成员规则/);
    assert.equal(result.status,status);
  }
});

test('macOS 长 HOME、中文路径和长 TMPDIR 均为实际最长 socket 文件名保留空间',()=>{
  const ownerHome="/Users/example1";
  for(const home of [ownerHome+'/.nxbridge','/Users/'+'用户'.repeat(30)+'/.nxbridge']){
    const directory=ownedSocketDirectory(home,'/var/folders/xx/'+'y'.repeat(70)+'/T','darwin',ownerHome);
    for(const file of ['broker.sock','cc-0123456789abcdef.sock','codex-mvxg9dea.sock'])assert.ok(Buffer.byteLength(directory+'/'+file)<100);
    if(home.includes('用户'))assert.ok(directory.startsWith(ownerHome+'/.nxb-'),directory);
  }
});
