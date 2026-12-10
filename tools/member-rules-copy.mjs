import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

const workspace=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');




const RULES_SOURCE='src/integration/member-rules.ts',FAMILY_SOURCE='src/shared/model-family.ts',TEXT_SOURCE='src/shared/member-rule-text.ts',HOST_SOURCE='src/shared/host-metadata.ts';
export const MEMBER_RULES_SOURCES=[RULES_SOURCE,FAMILY_SOURCE,TEXT_SOURCE,HOST_SOURCE];
export const MOD_RULES_FILE='plugins/claude/hooks/member-rules.generated.js';
export const SKILL_RULES_FILES={claude:'plugins/claude/skills/partner/references/rules.md'};
export const FROZEN_CODEX_RULES_FILE='plugins/codex/skills/partner/references/rules.md';
export const FROZEN_CODEX_RULES_SHA256='5646f1a6d70923ca164b20a0be31041ae593f9bc80c364fcaca7a8e1d7e7216e';


function transpile(root,relative){
  const source=readFileSync(path.join(root,relative),'utf8').replaceAll('\r\n','\n');
  const code=ts.transpileModule(source,{fileName:relative,compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022,removeComments:true}}).outputText.replaceAll('\r\n','\n');
  if(/^\s*import\b/m.test(code))throw Error(relative+' 转译后仍有运行时 import；生成器只能直接执行没有运行时依赖的模块，请调整生成器');
  return {source,code};
}
const evaluate=code=>import('data:text/javascript;base64,'+Buffer.from(code,'utf8').toString('base64'));

function modelFamilies(source){
  const ast=ts.createSourceFile(FAMILY_SOURCE,source,ts.ScriptTarget.Latest,true);
  const alias=ast.statements.find(node=>ts.isTypeAliasDeclaration(node)&&node.name.text==='ModelFamily');
  const families=alias&&ts.isUnionTypeNode(alias.type)?alias.type.types.map(node=>ts.isLiteralTypeNode(node)&&ts.isStringLiteral(node.literal)?node.literal.text:undefined):[];
  if(!families.length||families.includes(undefined))throw Error(FAMILY_SOURCE+' 的 ModelFamily 不再是字符串字面量联合，请调整生成器');
  return families;
}


export async function loadMemberRules(root=workspace){
  const rules=transpile(root,RULES_SOURCE),family=transpile(root,FAMILY_SOURCE),text=transpile(root,TEXT_SOURCE),host=await evaluate(transpile(root,HOST_SOURCE).code);
  const carrierMinVersion=host.CLAUDE_RULE_CARRIER_MIN_VERSION;
  if(typeof carrierMinVersion!=='string'||!/^\d+\.\d+\.\d+$/.test(carrierMinVersion))throw Error(HOST_SOURCE+' 的 CLAUDE_RULE_CARRIER_MIN_VERSION 不是 x.y.z 版本字符串，请调整生成器');
  return {rules:await evaluate(rules.code),classifier:await evaluate(family.code),text:await evaluate(text.code),
    classifierCode:family.code,textCode:text.code,families:modelFamilies(family.source),carrierMinVersion};
}




function modCopy({rules,classifierCode,textCode,families,carrierMinVersion}){
  const key=JSON.stringify,sections=Object.fromEntries(families.map(family=>[family,rules.familySection(family)]));
  const parts=families.map(family=>{
    const text=rules.composeMemberRules('claude',family),section=sections[family],at=section?text.indexOf(section):-1;
    if(at<0)throw Error('claude 宿主的 '+family+' 组合里找不到该系列一节，请调整生成器');
    return [text.slice(0,at),text.slice(at+section.length)];
  });
  if(parts.some(([before,after])=>before!==parts[0][0]||after!==parts[0][1]))throw Error('claude 宿主各模型系列的组合除系列一节外不再相同，请调整生成器');
  const object=(name,value)=>['export const '+name+'={',...families.map((family,index)=>'  '+key(family)+':'+value(family)+(index<families.length-1?',':'')),'};'];
  return [
    'export const MEMBER_RULES_REVISION='+key(rules.MEMBER_RULES_REVISION)+';',
    'export const CLAUDE_RULE_CARRIER_MIN_VERSION='+key(carrierMinVersion)+';',
    ...object('FAMILY_SECTIONS',family=>key(sections[family])),
    'const RULES_BEFORE='+key(parts[0][0])+',RULES_AFTER='+key(parts[0][1])+';',
    ...object('CLAUDE_RULES',family=>'RULES_BEFORE+FAMILY_SECTIONS['+key(family)+']+RULES_AFTER'),
    classifierCode.trim(),
    textCode.trim(),
    'export const RULES_HEADER=memberRulesHeader,FAMILY_NOTICE=memberFamilyReplacementNotice;',
  ].join('\n')+'\n';
}


export async function memberRulesFiles(root=workspace){
  const loaded=await loadMemberRules(root);
  return {
    [MOD_RULES_FILE]:modCopy(loaded),
    ...Object.fromEntries(Object.entries(SKILL_RULES_FILES).map(([host,relative])=>[relative,loaded.rules.composeMemberRules(host,'unknown')+'\n'])),
  };
}

export async function synchronizeMemberRules(root=workspace,{check=false}={}){
  const frozen=path.join(root,FROZEN_CODEX_RULES_FILE);
  if(!existsSync(frozen)||createHash('sha256').update(readFileSync(frozen)).digest('hex')!==FROZEN_CODEX_RULES_SHA256)
    throw Error('Codex 静态规则副本必须保留 P0 原始字节：'+FROZEN_CODEX_RULES_FILE);
  const files=await memberRulesFiles(root);
  for(const [relative,text] of Object.entries(files)){
    const filename=path.join(root,relative);
    if(existsSync(filename)&&readFileSync(filename,'utf8')===text)continue;
    if(check)throw Error('成员规则生成副本未同步，请重新构建：'+relative);
    mkdirSync(path.dirname(filename),{recursive:true});
    writeFileSync(filename,text,'utf8');
  }
  return Object.keys(files);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
  await synchronizeMemberRules(workspace,{check:process.argv.includes('--check')}).catch(error=>{process.stderr.write(error.message+'\n');process.exitCode=1;});
