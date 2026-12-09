import type {ModelFamily} from './model-family.js';
import {randomUUID} from 'node:crypto';
import type {Endpoint,Host} from '../types.js';
export const MEMBER_RULE_GAP_CODES=['unsupported_engine','delivery_unverified'] as const;
export interface MemberRulesGap {code:typeof MEMBER_RULE_GAP_CODES[number];version?:string}

export interface MemberRulesComposer {
  MEMBER_RULES_REVISION:string;
  composeMemberRules(host:Host,family:ModelFamily):string;
  familySection(family:ModelFamily):string;
}

export function neutralRuleCapability(revision:string|undefined){
  return revision?{neutralRulesCapability:1 as const,neutralRulesRevision:revision}:{};
}

type RuleFields=Pick<Endpoint,'neutralRulesCapability'|'neutralRulesRevision'|'neutralRulesSource'|'neutralRulesEpoch'|'neutralRulesGap'|'bridge'>;


export function registeredNeutralRules(incoming:RuleFields,previous:RuleFields|undefined,producer:boolean):Partial<RuleFields>{
  const gap=producer?incoming.neutralRulesGap:undefined;
  const revision=!gap&&incoming.neutralRulesCapability===1?incoming.neutralRulesRevision:undefined;
  const bridgeChanged=producer&&!!incoming.bridge&&!!previous?.bridge&&
    (incoming.bridge.pid!==previous.bridge.pid||incoming.bridge.procStart!==previous.bridge.procStart);
  const priorRevision=previous?.neutralRulesRevision;

  const retain=!gap&&!revision&&!bridgeChanged&&(!producer||previous?.neutralRulesSource==='hook');
  return {
    neutralRulesCapability:revision?1:retain?previous?.neutralRulesCapability:undefined,
    neutralRulesRevision:revision??(retain?priorRevision:undefined),
    neutralRulesSource:revision?'producer':retain?previous?.neutralRulesSource:undefined,
    neutralRulesGap:revision?undefined:producer?gap:previous?.neutralRulesGap,
    neutralRulesEpoch:previous&&(bridgeChanged&&!revision||priorRevision&&revision!==priorRevision&&!retain)
      ?randomUUID():previous?.neutralRulesEpoch,
  };
}
