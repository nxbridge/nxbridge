import type {ModelFamily} from './model-family.js';

export const MEMBER_RULE_HEADER_PREFIX='nxbridge rules rev ';

export function memberRulesHeader(revision:string):string{
  return`${MEMBER_RULE_HEADER_PREFIX}${revision}: the rules below replace all earlier nxbridge partner/room rules in this session\n`;
}

export function memberFamilyReplacementNotice(family:ModelFamily,section:string):string{
  return section?`nxbridge: your model family is now ${family}; the section below replaces your earlier family section\n`+section:
    `nxbridge: your model family is now ${family}; your earlier family section no longer applies (no replacement)`;
}
