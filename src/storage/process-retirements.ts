import type {Endpoint,SessionBinding} from '../types.js';

export interface ClaudeNativeReservation {
  launchId:string;handle:string;sessionId:string;configHome:string;bootId?:string;
  native?:{pid:number;startedAt:string};
}
export interface ClaudeNativeRetirement {
  reservation:ClaudeNativeReservation;
  memberSessionId:string;
  lease?:Pick<SessionBinding,'key'|'epoch'|'sessionId'|'pid'|'procStart'|'configHome'>;
  routes:string[];
  preserveLease?:true;
  stopAcknowledged?:true;
  detachedMod?:true;
  settled?:{native?:ClaudeNativeReservation['native'];recordIds:string[]};
}
export interface RetirementRecord {attempts:number;nextAt:number;error?:string;code?:string;claudeNative?:ClaudeNativeRetirement}
export const processRetirementsKey='processRetirements';
export function retirementRoute(ep:Endpoint):string{
  return JSON.stringify([ep.epoch,ep.bindingEpoch,ep.pid,ep.procStart,ep.address,ep.mode,ep.configHome]);
}
