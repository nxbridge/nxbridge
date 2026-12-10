import {createHash} from 'node:crypto';
import type {ModelFamily} from './model-family.js';

export interface MemberRulesFile {
  revision:string;
  model_family:ModelFamily;
  path:string;
}

export interface MemberRulesPull extends MemberRulesFile {
  receipt_id:string;
  text:string;
}

export interface MemberRulesPullProof {id:string;fingerprint:string}

export function memberRulesPullFingerprint({revision,model_family,text,path,receipt_id}:MemberRulesPull):string{
  return createHash('sha256').update(JSON.stringify([revision,model_family,text,path,receipt_id])).digest('hex');
}


export function memberRulesPullProof(output:unknown):MemberRulesPullProof|undefined{
  const blocks=Array.isArray(output)?output:[{type:'input_text',
    text:typeof output==='string'?output.replace(/^Wall time: [0-9.]+ seconds\nOutput:\n/,''):output}];
  for(const block of blocks){
    if(block?.type!=='input_text'||typeof block.text!=='string'||!block.text.startsWith('{"member_rules":'))continue;
    try{
      const rule=JSON.parse(block.text)?.member_rules;
      if(typeof rule?.revision==='string'&&typeof rule.model_family==='string'&&typeof rule.text==='string'&&
        typeof rule.path==='string'&&typeof rule.receipt_id==='string')return{id:rule.receipt_id,fingerprint:memberRulesPullFingerprint(rule)};
    }catch{                  }
  }
}
