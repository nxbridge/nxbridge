import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {MEMBER_RULES_REVISION,composeMemberRules,familySection} from '../integration/member-rules.js';
import {MEMBER_RULE_HEADER_PREFIX,memberFamilyReplacementNotice,memberRulesHeader} from '../shared/member-rule-text.js';
import {classifyModelFamily,type ModelFamily} from '../shared/model-family.js';
import {CLAUDE_RULE_CARRIER_MIN_VERSION} from '../shared/host-metadata.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';


const FAMILIES=Object.keys({claude:1,gpt:1,gemini:1,unknown:1} satisfies Record<ModelFamily,1>) as ModelFamily[];

test('Claude Mod 的生成副本逐字等于组合器输出：各系列组合、系列一节、规则版本、规则标题与系列替换通知、模型系列分类',async()=>{
  const copy=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/member-rules.generated.js')).href);
  assert.equal(copy.MEMBER_RULES_REVISION,MEMBER_RULES_REVISION);
  assert.equal(copy.CLAUDE_RULE_CARRIER_MIN_VERSION,CLAUDE_RULE_CARRIER_MIN_VERSION);
  assert.deepEqual(Object.keys(copy.CLAUDE_RULES),FAMILIES);assert.deepEqual(Object.keys(copy.FAMILY_SECTIONS),FAMILIES);
  for(const family of FAMILIES){
    assert.equal(copy.CLAUDE_RULES[family],composeMemberRules('claude',family),family);
    assert.equal(copy.FAMILY_SECTIONS[family],familySection(family),family);
    assert.equal(copy.FAMILY_NOTICE(family,copy.FAMILY_SECTIONS[family]),memberFamilyReplacementNotice(family,familySection(family)),family);
  }

  assert.equal(copy.MEMBER_RULE_HEADER_PREFIX,MEMBER_RULE_HEADER_PREFIX);
  for(const revision of [MEMBER_RULES_REVISION,'mr:000000000000'])assert.equal(copy.RULES_HEADER(revision),memberRulesHeader(revision),revision);
  assert.ok(copy.RULES_HEADER(MEMBER_RULES_REVISION).startsWith(MEMBER_RULE_HEADER_PREFIX+MEMBER_RULES_REVISION));
  assert.equal(copy.FAMILY_NOTICE('unknown',''),memberFamilyReplacementNotice('unknown',''));

  const models=['opus','opus[1m]','claude-fable-5-2','claude-opus-5-5[1m]','sonnet[200k]','opusplan','global.anthropic.claude-fable-5-2-v1:0',
    'gpt-6.2-sol','gemini-3-pro','default','my-gateway-model','',' ',null,undefined];
  for(const model of models)assert.equal(copy.classifyModelFamily(model),classifyModelFamily(model),String(model));
  assert.deepEqual(['opus','opus[1m]','claude-fable-5-2'].map(model=>copy.classifyModelFamily(model)),['claude','claude','claude']);
});

test('无 hook/Mod 时读的技能 rules.md 逐字等于各宿主的未知系列组合，以无 Mod 哨兵开头',()=>{
  for(const host of ['claude','codex'] as const){
    const text=readFileSync(path.join(PACKAGE_ROOT,`plugins/${host}/skills/partner/references/rules.md`),'utf8');
    assert.equal(text,composeMemberRules(host,'unknown')+'\n',host);
    assert.ok(text.startsWith('nxbridge (rules below = defaults'),host);
  }
});
