import {type Pair,type Peer} from '../../types.js';
import type {HostRuntimeProbe} from '../../hosts/host-contract.js';
import type {IncidentLayer,CauseClass,IncidentAction,IncidentStatus} from './runtime-incidents.js';
export interface RuntimeAvailability extends HostRuntimeProbe {resourceEvidence?:string;incident?:IncidentStatus;functionalSuccessAt?:number}
export interface DeliveryCounts {accepted:number;sending:number;runtimeQueued:number;held:number;unknown:number}
export const emptyDeliveryCounts=():DeliveryCounts=>({accepted:0,sending:0,runtimeQueued:0,held:0,unknown:0});
export const unsettledCount=(counts:DeliveryCounts)=>Object.values(counts).reduce((a,b)=>a+b,0);
export interface RuntimeNotice {id:string;message:string;tier?:0|1|2|3|4;layer?:IncidentLayer;causeClass?:CauseClass;affectedMessageIds?:string[];action?:IncidentAction;state:'pending'|'sending'|'submitted'|'denied'|'unknown';claimedAt?:number;error?:string;source?:'context_rotation'|'idle_unanswered'|'pair_anomaly'|'turn_health'|'pair_lost'|'pair_changed'|'managed_recovery'|'claude_auto_mode'|'broker_outage'|'broker_degraded'|'background_completed'|'takeover_permission_change'|'takeover_permission_result';epoch?:string;since?:number;claimedBy?:(import('../broker-outage.js').OutageClaimant&{at?:number});wake?:boolean;readyOnly?:boolean;scope?:string;incidentId?:string;phase?:'alert'|'recovery';admitted?:boolean;revision?:number;kind?:string;severity?:number;batchId?:string;componentIds?:string[];interventionId?:string;interventionIds?:string[];retryBeforeSubmit?:true;completionRetry?:{edge:string;offers:number;at:number};issueKey?:string;factKey?:string;asOf?:number;recovery?:import('../recovery/managed-recovery.js').RecoveryNotice}
export interface RuntimeNotice {wakeWhenIdle?:true;wakeComponentIds?:string[];consumesNoticeCredit?:false;reportedTo?:string[];recipientSessionId?:string;subjectSession?:{id:string;sessionId:string};retainUntilReconciled?:true}
export interface HealthStorage {
  setting<T>(key:string):T|undefined;
  setSetting(key:string,value:unknown):void;
  transaction<T>(work:()=>T):T;
  event(type:string,data:unknown):void;
  getPeer?(id:string):Peer|undefined;
  deliveryDependencySince?(pairId:string,recipientId:string):number|undefined;
}
export const deliveryHealthKey=(pairId:string,senderId:string)=>`turnHealthDelivery:${pairId}:${senderId}`;
export const noticeScope=(pair:Pair,sender:Peer,partner:Peer,senderEpoch?:string,partnerEpoch?:string)=>JSON.stringify([pair.id,sender.id,sender.sessionId,senderEpoch,partner.id,partner.sessionId,partnerEpoch]);
export const roomNoticeScope=(roomId:string|undefined,membershipId:string|null|undefined,sender:Peer,endpointEpoch?:string,bindingEpoch?:string)=>
  JSON.stringify([roomId,membershipId,sender.id,sender.sessionId,endpointEpoch,bindingEpoch]);
export function runtimeNoticeText(notice:RuntimeNotice):string{return`[nxbridge system_notice source=${notice.source??'runtime_monitor'} notice_id=${notice.id}]\n${notice.message}`;}
