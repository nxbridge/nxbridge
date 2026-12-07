import type { DatabaseSync } from 'node:sqlite';
import { statement } from './sql-statements.js';

export const STORAGE_SCHEMA_MARKER='schema:storage-20261205';

export const startupRecoveryFamilies=[
  'hosting','managedRuntimeConflict','managedSessionConflict','managedRecovery','managedAdopted',
  'managedLaunchProof','legacyTakeoverNeedsUser','takeover','takeoverPermission','codexIdentity',
  'pairLoss','sessionHistory','sessionDeleted','deletedReplacement','implicitPartner',
] as const;
export const memberMapKeys=['windowRecoveryPending','processRetirements','legacyTakeoverMigration:v2'] as const;
const peerFamilies=[
  ...startupRecoveryFamilies,
  'checkpoint','claudeAutoFallback','claudeHealth','claudeTurnStart','codexDirect','codexFailedRecovery',
  'codexHistoryCompatibility','codexHistoryRepair','codexMcpCleanup','codexRecoveryFence',
  'codexRecycleAt','codexRecycleCandidate','codexRecycleDeliveredTurn','codexRecycleUserLine','codexTranscript',
  'codexWake','communicationTips','communicationTurn','completionWakeBudget','cooperation','cooperationUnpaired',
  'daemonContinuity','embeddedWake','functionalDelivery','healthNoticeAdmission','hookCallFailure','idleNotice',
  'integration','legacyTakeoverReturned','managedLaunchSourceReported','modReceiptDiagnostic','modReload','ownedClaudePolicy','pairChange','pairIssues',
  'partnerProfile','pendingHintTurn','providerRecovery','recoveryRevision','replyContract','runtimeIncident',
  'subagentCompletions','transportMigration','turnEndFact','turnEndForeground','turnEndIntervention',
  'turnEndOrigins','turnEndStop',
] as const;
const cachedPeerFamilies=['receive','ref:agent','subagentCompletionSeen'] as const;
const pairFamilies=['brokerDegraded','daemonWakeConsent','turnHealthIncident'] as const;
const pairMemberFamilies=['turnHealthDelivery'] as const;
const messageFamilies=['claudeApproval','communicationTip:message','syncTip:message','ref:message'] as const;
const legacyMessageAliases=['communicationTip:message','syncTip:message'] as const;
const agedFamilies=['codexRecovery'] as const;
const hookAttemptsKey='codexHookRestarts',hookArchiveFamily=hookAttemptsKey+'.invalid';
const processFamilies=['codexForegroundEnd','daemonNativeContext','providerRetries'] as const;
const retiredForwardingFamilies=['codexFinalForward','codexFinalForwardStreak'] as const;
const globalKeys=[
  ...memberMapKeys,STORAGE_SCHEMA_MARKER,'codexForegroundWindows',hookAttemptsKey,'lastHook',
  'ownedProcessMigrationComplete','ownedProcessMigrationSnapshot','questionContinuity','turnEndUpgrade:1',
] as const;

const nullIsAbsent=new Set<string>(globalKeys);
const ownedPrefixes=[
  ...peerFamilies,...cachedPeerFamilies,...pairFamilies,...pairMemberFamilies,...messageFamilies,
  ...agedFamilies,...processFamilies,...retiredForwardingFamilies,hookArchiveFamily,'ownedNative','hookContext','pendingCodex','recoveryLaunches','syncTip',
].map(family=>family+':');
const isTombstone=(key:string)=>nullIsAbsent.has(key)||ownedPrefixes.some(prefix=>key.startsWith(prefix));

export const familyRange=(family:string):[string,string]=>[family+':',family+';'];

interface ReplacementReference{memberId:string;state?:unknown;creationPending?:unknown}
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

export function pruneSettings(db:DatabaseSync,owners:SettingOwners):void{
  for(const {key} of statement(db,"SELECT key FROM settings WHERE value='null'").all())if(isTombstone(String(key)))deleteSetting(db,String(key));
  for(const [table,families] of [['peers',peerFamilies],['pairs',pairFamilies],['messages',messageFamilies]] as const){
    const remove=statement(db,'DELETE FROM settings WHERE key>=? AND key<? AND NOT EXISTS (SELECT 1 FROM '+table+' WHERE id=substr(settings.key,?))');
    for(const family of families)remove.run(...familyRange(family),family.length+2);
  }
  statement(db,`DELETE FROM settings WHERE key>=? AND key<? AND key NOT GLOB 'syncTip:message:*'
    AND NOT EXISTS (SELECT 1 FROM peers WHERE id=substr(settings.key,?))`).run(...familyRange('syncTip'),'syncTip:'.length+1);


  for(const family of pairMemberFamilies)statement(db,`DELETE FROM settings WHERE key>=? AND key<?
    AND NOT EXISTS (SELECT 1 FROM pairs WHERE id=substr(settings.key,?,instr(substr(settings.key,?),':')-1))
    OR key>=? AND key<? AND updated_at<? AND NOT EXISTS (SELECT 1 FROM pairs WHERE archived=0 AND id=substr(settings.key,?,instr(substr(settings.key,?),':')-1))`)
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
