import assert from 'node:assert/strict';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {MEMBER_RULES_SOURCES as SOURCES,MOD_RULES_FILE,SKILL_RULES_FILES,FROZEN_CODEX_RULES_FILE,loadMemberRules,memberRulesFiles,synchronizeMemberRules} from './member-rules-copy.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const OUTPUTS=[MOD_RULES_FILE,...Object.values(SKILL_RULES_FILES)];

test('Claude 生成副本与当前规则源码一致，Codex 静态副本保留 P0 原始字节',async()=>{
  assert.deepEqual(await synchronizeMemberRules(root,{check:true}),OUTPUTS);
  const {rules}=await loadMemberRules(root);
  for(const [host,relative] of Object.entries(SKILL_RULES_FILES))
    assert.equal(readFileSync(path.join(root,relative),'utf8'),rules.composeMemberRules(host,'unknown')+'\n',relative);
});

test('--check 发现生成文件或规则源码的任何改动；重新生成后恢复一致，输出逐字节稳定',async t=>{
  const scratch=mkdtempSync(path.join(os.tmpdir(),'nxbridge-member-rules-'));
  t.after(()=>rmSync(scratch,{recursive:true,force:true}));
  for(const relative of SOURCES){mkdirSync(path.dirname(path.join(scratch,relative)),{recursive:true});copyFileSync(path.join(root,relative),path.join(scratch,relative));}
  const frozen=path.join(scratch,FROZEN_CODEX_RULES_FILE),originalFrozen=readFileSync(path.join(root,FROZEN_CODEX_RULES_FILE));
  mkdirSync(path.dirname(frozen),{recursive:true});copyFileSync(path.join(root,FROZEN_CODEX_RULES_FILE),frozen);
  await assert.rejects(synchronizeMemberRules(scratch,{check:true}),/成员规则生成副本未同步/);
  assert.deepEqual(await synchronizeMemberRules(scratch),OUTPUTS);
  for(const relative of OUTPUTS)assert.equal(readFileSync(path.join(scratch,relative),'utf8'),readFileSync(path.join(root,relative),'utf8'),relative);
  assert.deepEqual(await memberRulesFiles(scratch),await memberRulesFiles(scratch));
  for(const relative of OUTPUTS){
    const filename=path.join(scratch,relative),original=readFileSync(filename,'utf8');
    writeFileSync(filename,original.replace('\n','\r\n'),'utf8');
    await assert.rejects(synchronizeMemberRules(scratch,{check:true}),{message:'成员规则生成副本未同步，请重新构建：'+relative});
    writeFileSync(filename,original,'utf8');
  }
  const rulesSource=path.join(scratch,SOURCES[0]);
  writeFileSync(rulesSource,readFileSync(rulesSource,'utf8').replace('talk often (short msgs, not rare)','talk often'),'utf8');
  await assert.rejects(synchronizeMemberRules(scratch,{check:true}),/成员规则生成副本未同步/);
  await synchronizeMemberRules(scratch);
  await synchronizeMemberRules(scratch,{check:true});
  for(const relative of OUTPUTS)assert.doesNotMatch(readFileSync(path.join(scratch,relative),'utf8'),/talk often \(short msgs/,relative);
  assert.deepEqual(readFileSync(frozen),originalFrozen);
  writeFileSync(frozen,Buffer.concat([originalFrozen,Buffer.from('\n')]));
  await assert.rejects(synchronizeMemberRules(scratch),/Codex 静态规则副本必须保留 P0 原始字节/);
  await assert.rejects(synchronizeMemberRules(scratch,{check:true}),/Codex 静态规则副本必须保留 P0 原始字节/);
  writeFileSync(frozen,originalFrozen);

  const textSource=path.join(scratch,SOURCES[2]),skills=Object.values(SKILL_RULES_FILES).map(relative=>readFileSync(path.join(scratch,relative),'utf8'));
  writeFileSync(textSource,readFileSync(textSource,'utf8').replace("'nxbridge rules rev '","'nxbridge rules revision '"),'utf8');
  await assert.rejects(synchronizeMemberRules(scratch,{check:true}),{message:'成员规则生成副本未同步，请重新构建：'+MOD_RULES_FILE});
  await synchronizeMemberRules(scratch);
  assert.match(readFileSync(path.join(scratch,MOD_RULES_FILE),'utf8'),/'nxbridge rules revision '/);
  assert.deepEqual(Object.values(SKILL_RULES_FILES).map(relative=>readFileSync(path.join(scratch,relative),'utf8')),skills);

  const hostSource=path.join(scratch,SOURCES[3]),hostText=readFileSync(hostSource,'utf8');
  writeFileSync(hostSource,hostText.replace(/CLAUDE_RULE_CARRIER_MIN_VERSION='[^']*'/,"CLAUDE_RULE_CARRIER_MIN_VERSION='9.9.9'"),'utf8');
  await assert.rejects(synchronizeMemberRules(scratch,{check:true}),{message:'成员规则生成副本未同步，请重新构建：'+MOD_RULES_FILE});
  await synchronizeMemberRules(scratch);
  assert.match(readFileSync(path.join(scratch,MOD_RULES_FILE),'utf8'),/CLAUDE_RULE_CARRIER_MIN_VERSION="9\.9\.9"/);
  assert.deepEqual(Object.values(SKILL_RULES_FILES).map(relative=>readFileSync(path.join(scratch,relative),'utf8')),skills);
  writeFileSync(hostSource,hostText.replace(/CLAUDE_RULE_CARRIER_MIN_VERSION='[^']*'/,"CLAUDE_RULE_CARRIER_MIN_VERSION='latest'"),'utf8');
  await assert.rejects(synchronizeMemberRules(scratch),/CLAUDE_RULE_CARRIER_MIN_VERSION 不是 x\.y\.z/);
});
