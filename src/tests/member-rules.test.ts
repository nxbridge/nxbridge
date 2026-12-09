import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {MEMBER_RULES,MEMBER_RULES_REVISION,SHARED_CORE,SHARED_PROFILES,composeMemberRules,familySection,hostSection} from '../integration/member-rules.js';
import {HOSTS} from '../shared/host-metadata.js';
import type {ModelFamily} from '../shared/model-family.js';


const LABELS={claude:'claude models',gpt:'gpt models',gemini:'gemini models',unknown:'model family unknown'} satisfies Record<ModelFamily,string>;
const FAMILIES=Object.keys(LABELS) as ModelFamily[];

test('每个模型系列一节都以本系列标题起始；未知系列用通用自身工作规范、不带 you 行；Gemini 同一套，理解用简短版、代码带它自己的标签，并加 you 行',()=>{
  for(const family of FAMILIES)
    assert.ok(familySection(family).startsWith(`family section (${LABELS[family]}; a family change replaces this whole block):\n`),family);
  const [,...unknown]=familySection('unknown').split('\n'),[,...gemini]=familySection('gemini').split('\n'),[,...claude]=familySection('claude').split('\n');
  assert.ok(unknown.length>0);
  assert.ok(!unknown.some(line=>line.startsWith('you (')));
  assert.equal(gemini.at(-1)!.startsWith('you (gemini models) MUST: '),true);
  const own=gemini.slice(0,-1);
  assert.equal(own.length,unknown.length);
  own.forEach((line,i)=>{
    if(line.startsWith('reading')){assert.equal(line,claude.find(l=>l.startsWith('reading')));assert.notEqual(line,unknown[i]);return;}
    if(line.startsWith('code (gemini tends to assume edge cases away -> ')){assert.equal(line.slice(line.indexOf('):')+1),unknown[i]!.slice('code'.length));return;}
    assert.equal(line,unknown[i]);
  });
});

test('每个宿主 × 模型系列的组合都以固定开头起始、没有占位或空行，并按共享核心、画像、系列、宿主拼成',()=>{
  for(const host of HOSTS)for(const family of FAMILIES){
    const text=composeMemberRules(host,family),label=host+' + '+family;
    assert.ok(text.startsWith('nxbridge (rules below = defaults'),label);
    assert.doesNotMatch(text,/\[SLOT|pending\]/,label);
    assert.ok(!text.includes('\n\n'),label);
    assert.equal(text,[SHARED_CORE,SHARED_PROFILES,familySection(family),hostSection(host)].join('\n'),label);
  }
});

test('规则版本号等于全部组合文字的新哈希，改字后按失败信息更新',()=>{
  const matrix=HOSTS.map(host=>FAMILIES.map(family=>composeMemberRules(host,family)));
  const fresh='mr:'+createHash('sha256').update(JSON.stringify(matrix)).digest('hex').slice(0,12);
  assert.equal(MEMBER_RULES_REVISION,fresh,'规则文字已变：把 MEMBER_RULES_REVISION 改为 '+fresh);
  assert.equal(MEMBER_RULES.MEMBER_RULES_REVISION,MEMBER_RULES_REVISION);
});
