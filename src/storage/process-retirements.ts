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
export interface NativeRetirementRef {readonly peerId:string;readonly launchId:string;readonly sessionId:string}
export interface NativeRetirementNote extends NativeRetirementRef {readonly index:number}
export const processRetirementsKey='processRetirements';


export function unresolvedShutdownNotes(notes:string[],metadata:unknown,settled:readonly NativeRetirementRef[]|undefined):string[]{
  if(!settled?.length||!Array.isArray(metadata))return notes;
  const seen=new Set<number>(),drop=new Set<number>();
  for(const item of metadata){
    if(!item||typeof item!=='object'||!Number.isSafeInteger(item.index)||item.index<0||item.index>=notes.length)continue;
    const {index,peerId,launchId,sessionId}=item as NativeRetirementNote;
    if(seen.has(index)){drop.delete(index);continue;}
    seen.add(index);
    if([peerId,launchId,sessionId].every(value=>typeof value==='string'&&value.length>0)&&
      settled.some(value=>value.peerId===peerId&&value.launchId===launchId&&value.sessionId===sessionId))drop.add(index);
  }
  return notes.filter((_,index)=>!drop.has(index));
}
export function retirementRoute(ep:Endpoint):string{
  return JSON.stringify([ep.epoch,ep.bindingEpoch,ep.pid,ep.procStart,ep.address,ep.mode,ep.configHome]);
}
