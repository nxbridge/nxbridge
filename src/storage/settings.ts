import type { DatabaseSync } from 'node:sqlite';
import { statement } from './sql-statements.js';

export const STORAGE_SCHEMA_MARKER='schema:storage-20261205';

export const startupRecoveryFamilies=[
  'hosting','managedRuntimeConflict','managedSessionConflict','managedRecovery','managedAdopted',
  'managedLaunchProof','legacyTakeoverNeedsUser','takeover','takeoverPermission','codexIdentity',
  'pairLoss','sessionHistory','sessionDeleted','deletedReplacement','implicitPartner','nativeContinuation','continuationRepair',
] as const;
export const memberMapKeys=['windowRecoveryPending','processRetirements','legacyTakeoverMigration:v2'] as const;
const peerFamilies=[
  ...startupRecoveryFamilies,
  'agyRoomStatus','checkpoint','claudeAutoFallback','claudeHealth','claudeReceiptFloor','claudeTurnStart','codexDirect','codexFailedRecovery',
  'codexHistoryCompatibility','codexHistoryRepair','codexMcpCleanup','codexRecoveryFence',
  'codexRecycleAt','codexRecycleCandidate','codexRecycleDeliveredTurn','codexRecycleUserLine','codexTranscript',
  'codexWake','communicationTips','communicationTurn','completionWakeBudget','cooperation','cooperationUnpaired',
  'daemonContinuity','embeddedWake','functionalDelivery','healthNoticeAdmission','hookCallFailure','idleNotice',
  'integration','legacyTakeoverReturned','managedLaunchSourceReported','memberRuleDelivery','memberRulesAdoption','modReceiptDiagnostic','modReadDiagnostic','modReload','ownedClaudePolicy','pairChange','pairIssues',
  'partnerProfile','pendingHintTurn','providerRecovery','providerPause','providerPauseProof','providerPauseBypass','providerPauseFailure','groupHealthFacts',
  'questionHumanTurn','recoveryRevision','replyContract','roomFormationActivation','runtimeIncident',
  'subagentCompletions','transportMigration','turnEndFact','turnEndForeground','turnEndIntervention',
  'turnEndOrigins','turnEndStop','roomDeliveryStatus','roomCodexWake','roomBatchHookBoundary',
] as const;
const cachedPeerFamilies=['receive','ref:agent','subagentCompletionSeen'] as const;
const pairFamilies=['brokerDegraded','daemonWakeConsent','turnHealthIncident','explicitPairChoice'] as const;
export const explicitPairChoiceKey=(pairId:string)=>'explicitPairChoice:'+pairId;
const pairMemberFamilies=['turnHealthDelivery'] as const;
const messageFamilies=['agyOrigin','claudeApproval','communicationTip:message','syncTip:message','ref:message','roomBatch','roomLegacyDelivery','roomReply'] as const;
const legacyMessageAliases=['communicationTip:message','syncTip:message'] as const;
const agedFamilies=['codexRecovery','roomReplyCall'] as const;
const hookAttemptsKey='codexHookRestarts',hookArchiveFamily=hookAttemptsKey+'.invalid';
const processFamilies=['codexForegroundEnd','daemonNativeContext','providerRetries'] as const;
const retiredForwardingFamilies=['codexFinalForward','codexFinalForwardStreak'] as const;
export const AGY_PROMPT_BATCH_CUTOFF_KEY='agyPromptBatchCutoff';
const globalKeys=[
  ...memberMapKeys,STORAGE_SCHEMA_MARKER,'codexForegroundWindows',hookAttemptsKey,'lastHook',
  'ownedProcessMigrationComplete','ownedProcessMigrationSnapshot','questionContinuity','turnEndUpgrade:1',
  AGY_PROMPT_BATCH_CUTOFF_KEY,
] as const;

const nullIsAbsent=new Set<string>(globalKeys);
const ownedPrefixes=[
  ...peerFamilies,...cachedPeerFamilies,...pairFamilies,...pairMemberFamilies,...messageFamilies,
  ...agedFamilies,...processFamilies,...retiredForwardingFamilies,hookArchiveFamily,'ownedNative','hookContext','pendingCodex','recoveryLaunches','roomReceipt','syncTip',
].map(family=>family+':');
const isTombstone=(key:string)=>nullIsAbsent.has(key)||ownedPrefixes.some(prefix=>key.startsWith(prefix));

export const familyRange=(family:string):[string,string]=>[family+':',family+';'];

export interface ImplicitPartnerReservation {peerId:string;sessionId:string|null;callId?:string;creationPending?:boolean;creationRuntimeId?:string}
const implicitPartnerFamily='implicitPartner';
export const implicitPartnerKey=(sourceId:string)=>implicitPartnerFamily+':'+sourceId;
const formationActivationFamily='roomFormationActivation';
export const formationActivationKey=(peerId:string)=>formationActivationFamily+':'+peerId;
export function submittedFormationPeers(db:DatabaseSync):string[]{
  return statement(db,`SELECT key,value FROM settings WHERE key>=? AND key<?
    AND CASE WHEN json_valid(value) THEN json_extract(value,'$.kind')='new' AND json_extract(value,'$.state')='submitted' END`)
    .all(...familyRange(formationActivationFamily)).flatMap(row=>{
      const activation=JSON.parse(String(row.value)) as {source?:{peerId?:string};originScope?:string};

      let source:unknown=activation.source?.peerId;
      if(!source&&activation.originScope)try{source=JSON.parse(activation.originScope)?.[0];}catch{}
      return [String(row.key).slice(formationActivationFamily.length+1),...(typeof source==='string'?[source]:[])];
    });
}

export const implicitPartnerMayHaveStarted=(value:ImplicitPartnerReservation)=>value.creationPending!==false;
export function implicitPartnerReplacement(reservation:ImplicitPartnerReservation,replacement:ReplacementReference|undefined){
  return replacement?.memberId===reservation.peerId&&replacement.sessionId===reservation.sessionId?replacement:undefined;
}
export function implicitPartnerReferences(db:DatabaseSync):{sourceId:string;reservation:ImplicitPartnerReservation}[]{
  return statement(db,`SELECT s.key,s.value,r.value AS replacement FROM settings s
    LEFT JOIN settings r ON r.key='deletedReplacement:'||substr(s.key,?)
    WHERE s.key>=? AND s.key<?`).all(implicitPartnerFamily.length+2,...familyRange(implicitPartnerFamily)).flatMap(row=>{
    let reservation:ImplicitPartnerReservation;
    try{reservation=JSON.parse(String(row.value));}catch{return[];}
    if(reservation?.creationPending===undefined&&typeof row.replacement==='string')try{
      const replacement=implicitPartnerReplacement(reservation,JSON.parse(row.replacement));
      if(replacement)reservation={...reservation,creationPending:replacementMayHaveStarted(replacement)};
    }catch{}
    return typeof reservation?.peerId==='string'?[{sourceId:String(row.key).slice(implicitPartnerFamily.length+1),reservation}]:[];
  });
}

interface ReplacementReference{memberId:string;sessionId?:string|null;state?:unknown;creationPending?:unknown}
export function replacementMayHaveStarted(value:Pick<ReplacementReference,'state'|'creationPending'>):boolean{
  return value.state!=='ready'&&(value.creationPending===true||value.state==='uncertain');
}

export function replacementReferences(db:DatabaseSync):{key:string;claim:ReplacementReference}[]{
  return statement(db,'SELECT key,value FROM settings WHERE key>=? AND key<?').all(...familyRange('deletedReplacement')).flatMap(row=>{
    let claim:ReplacementReference;
    try{claim=JSON.parse(String(row.value));}catch{return [];}
    return typeof claim?.memberId==='string'?[{key:String(row.key),claim}]:[];
  });
}

export function deleteSetting(db:DatabaseSync,key:string):void{statement(db,'DELETE FROM settings WHERE key=?').run(key);}

export function writeSetting(db:DatabaseSync,key:string,value:unknown):void{
  if(value===null&&isTombstone(key)){deleteSetting(db,key);return;}
  statement(db,'INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at').run(key,JSON.stringify(value),Date.now());
}

export function deletePeerSettings(db:DatabaseSync,id:string):void{
  statement(db,'DELETE FROM settings WHERE key IN ('+peerFamilies.map(()=>'?').join(',')+')').run(...peerFamilies.map(family=>family+':'+id));
  deleteSetting(db,'syncTip:'+id);
  for(const family of cachedPeerFamilies)statement(db,'DELETE FROM settings WHERE key>=? AND key<?').run(...familyRange(family+':'+id));
}

export function retireForwardingSettings(db:DatabaseSync):void{
  for(const family of retiredForwardingFamilies)statement(db,'DELETE FROM settings WHERE key>=? AND key<?').run(...familyRange(family));
}

interface SettingOwners{
  cutoff:number;idleCutoff:number;now:number;
  foregroundEnds:ReadonlySet<string>;
  nativeGenerations:ReadonlySet<string>;
  endpointAddresses:ReadonlySet<string>;
}

export function pruneSettings(db:DatabaseSync,owners:SettingOwners,rooms=false):void{
  for(const {key} of statement(db,"SELECT key FROM settings WHERE value='null'").all())if(isTombstone(String(key)))deleteSetting(db,String(key));
  const roomTable=rooms?'rooms':'pairs';
  for(const [table,families] of [['peers',peerFamilies],[roomTable,pairFamilies],[rooms?'room_messages':'messages',messageFamilies]] as const){
    const remove=statement(db,'DELETE FROM settings WHERE key>=? AND key<? AND NOT EXISTS (SELECT 1 FROM '+table+' WHERE id=substr(settings.key,?))');
    for(const family of families)remove.run(...familyRange(family),family.length+2);
  }

  for(const {key,value} of statement(db,'SELECT key,value FROM settings WHERE key>=? AND key<?').all(...familyRange('roomReceipt'))){
    const tokenId=String(key).slice('roomReceipt:'.length);
    let entry:{anchor?:unknown;membershipId?:unknown}|undefined;
    try{entry=JSON.parse(String(value)) as {anchor?:unknown;membershipId?:unknown};}catch{}
    const anchor=typeof entry?.anchor==='string'?entry.anchor:undefined;
    const membershipId=typeof entry?.membershipId==='string'?entry.membershipId:undefined;
    const rawBatch=anchor?statement(db,'SELECT value FROM settings WHERE key=?').get('roomBatch:'+anchor)?.value:undefined;
    let live=false;
    if(typeof rawBatch==='string'&&membershipId){
      try{live=(JSON.parse(rawBatch) as Record<string,{id?:unknown}>)[membershipId]?.id===tokenId;}catch{}
    }
    if(!live)deleteSetting(db,String(key));
  }
  statement(db,`DELETE FROM settings WHERE key>=? AND key<? AND key NOT GLOB 'syncTip:message:*'
    AND NOT EXISTS (SELECT 1 FROM peers WHERE id=substr(settings.key,?))`).run(...familyRange('syncTip'),'syncTip:'.length+1);


  for(const family of pairMemberFamilies)statement(db,`DELETE FROM settings WHERE key>=? AND key<?
    AND NOT EXISTS (SELECT 1 FROM ${roomTable} WHERE id=substr(settings.key,?,instr(substr(settings.key,?),':')-1))
    OR key>=? AND key<? AND updated_at<? AND NOT EXISTS (SELECT 1 FROM ${roomTable} WHERE archived=0 AND id=substr(settings.key,?,instr(substr(settings.key,?),':')-1))`)
    .run(...familyRange(family),family.length+2,family.length+2,...familyRange(family),owners.cutoff,family.length+2,family.length+2);
  for(const family of legacyMessageAliases)statement(db,'DELETE FROM settings WHERE key LIKE ? AND substr(key,1,?)<>?').run(family+':%',family.length+1,family+':');
  for(const family of agedFamilies)statement(db,'DELETE FROM settings WHERE key>=? AND key<? AND updated_at<?').run(...familyRange(family),owners.cutoff);

  const archive=statement(db,"SELECT CASE WHEN json_valid(value) THEN json_extract(value,'$.invalidKey') END AS archive FROM settings WHERE key=?").get(hookAttemptsKey)?.archive;
  statement(db,'DELETE FROM settings WHERE key>=? AND key<? AND updated_at<? AND key<>?').run(...familyRange(hookArchiveFamily),owners.cutoff,typeof archive==='string'?archive:'');

  statement(db,'DELETE FROM settings WHERE key>=? AND key<? AND updated_at<?').run(...familyRange('recoveryLaunches'),owners.now-3600000);
  for(const [family,live,since] of [
    ['codexForegroundEnd',owners.foregroundEnds,owners.now],
    ['providerRetries',owners.endpointAddresses,owners.idleCutoff],
  ] as const)for(const {key} of statement(db,'SELECT key FROM settings WHERE key>=? AND key<? AND updated_at<=?').all(...familyRange(family),since)){
    const name=String(key);if(!live.has(name.slice(family.length+1)))deleteSetting(db,name);
  }

  for(const {key,scope} of statement(db,`SELECT key,substr(key,?) AS scope FROM settings WHERE key>=? AND key<? AND updated_at<?`)
    .all('daemonNativeContext:'.length+1,...familyRange('daemonNativeContext'),owners.idleCutoff)){
    let parts:unknown;
    try{
      parts=JSON.parse(String(scope));
    }catch{continue;}
    if(Array.isArray(parts)&&parts.length===4&&!owners.nativeGenerations.has(JSON.stringify([parts[1],parts[2]])))deleteSetting(db,String(key));
  }
  statement(db,`DELETE FROM settings WHERE key>=? AND key<? AND updated_at<?
    AND json_valid(value) AND NOT EXISTS (SELECT 1 FROM peers WHERE session_id=CASE WHEN json_valid(settings.value) THEN json_extract(settings.value,'$') END)`).run(...familyRange('hookContext'),owners.idleCutoff);
  statement(db,`DELETE FROM settings WHERE key>=? AND key<? AND json_valid(value)
    AND NOT EXISTS (SELECT 1 FROM peers WHERE id=substr(settings.key,?) AND session_id=CASE WHEN json_valid(settings.value) THEN json_extract(settings.value,'$.sessionId') END)`).run(...familyRange('codexMcpCleanup'),'codexMcpCleanup:'.length+1);
  retireForwardingSettings(db);
}
