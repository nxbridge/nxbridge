import {embeddedSource} from "../../shared/embedded-source.js";
import type { DatabaseSync } from 'node:sqlite';
import { deletePeerSettings, implicitPartnerKey, implicitPartnerMayHaveStarted, implicitPartnerReferences,
  memberMapKeys, replacementMayHaveStarted, replacementReferences, startupRecoveryFamilies } from '../../storage/settings.js';

const recoveryPrefixes=startupRecoveryFamilies.map(family=>family+':');


export function forgetPeerRecovery(db:DatabaseSync,peerId:string,replacement?:string):void{
  const memberPath='$.'+JSON.stringify(peerId);
  const removeMember=db.prepare(                          embeddedSource("sql", `UPDATE settings SET value=json_remove(value,?) WHERE key=?
    AND CASE WHEN json_valid(value) THEN json_type(value,?) IS NOT NULL END`));
  for(const key of memberMapKeys)removeMember.run(memberPath,key,memberPath);
  db.prepare(                          embeddedSource("sql", `DELETE FROM settings WHERE key GLOB 'managedSessionConflict:*' AND CASE WHEN json_valid(value) THEN json_extract(value,'$.memberId')=? END`)).run(peerId);
  deletePeerSettings(db,peerId);
  const pending=db.prepare(                          embeddedSource("sql", `SELECT key FROM settings WHERE key GLOB 'pendingCodex:*'
    AND CASE WHEN json_valid(value) THEN json_extract(value,'$.peerId')=? END`)).all(peerId);
  for(const row of pending)if(replacement)db.prepare(                          embeddedSource("sql", `UPDATE settings SET value=json_set(value,'$.peerId',?) WHERE key=?`)).run(replacement,row.key as string);
  else db.prepare(                          embeddedSource("sql", `DELETE FROM settings WHERE key=?`)).run(row.key as string);
  for(const {sourceId,reservation} of implicitPartnerReferences(db))if(reservation.peerId===peerId){
    const key=implicitPartnerKey(sourceId);
    if(replacement)db.prepare(                          embeddedSource("sql", `UPDATE settings SET value=json_set(value,'$.peerId',?) WHERE key=?`)).run(replacement,key);
    else if(!implicitPartnerMayHaveStarted(reservation))db.prepare(                          embeddedSource("sql", `DELETE FROM settings WHERE key=?`)).run(key);
  }
  for(const {key,claim} of replacementReferences(db))if(claim.memberId===peerId){
    if(replacement&&claim.state!=='ready')db.prepare(                          embeddedSource("sql", `UPDATE settings SET value=json_set(value,'$.memberId',?) WHERE key=?`)).run(replacement,key);
    else if(!replacementMayHaveStarted(claim))db.prepare(                          embeddedSource("sql", `DELETE FROM settings WHERE key=?`)).run(key);
  }

  db.prepare(                          embeddedSource("sql", `UPDATE settings SET value=json_set(value,'$.partner_missing',json('true')) WHERE key GLOB 'pairLoss:*' AND CASE WHEN json_valid(value) THEN json_extract(value,'$.partner_id')=? END`)).run(peerId);
}


export function repairPeerRecovery(db:DatabaseSync,transaction:(apply:()=>void)=>void):void{
  if(!planPeerRecoveryRepairs(db).length)return;

  transaction(()=>{for(const apply of planPeerRecoveryRepairs(db))apply();});
}

function planPeerRecoveryRepairs(db:DatabaseSync):(()=>void)[]{
  const repairs:(()=>void)[]=[];
  const peers=new Set(db.prepare(                          embeddedSource("sql", `SELECT id FROM peers`)).all().map(row=>String(row.id)));
  if(db.prepare(                          embeddedSource("sql", `SELECT 1 FROM endpoints WHERE NOT EXISTS(SELECT 1 FROM peers WHERE peers.id=endpoints.peer_id) LIMIT 1`)).get())
    repairs.push(()=>{db.prepare(                          embeddedSource("sql", `DELETE FROM endpoints WHERE NOT EXISTS(SELECT 1 FROM peers WHERE peers.id=endpoints.peer_id)`)).run();});

  const prefixes=[...recoveryPrefixes,'pendingCodex:'];
  const rows=db.prepare('SELECT key,value FROM settings WHERE key IN ('+memberMapKeys.map(()=>'?').join(',')+') OR '+prefixes.map(()=> 'key GLOB ?').join(' OR ')).all(...memberMapKeys,...prefixes.map(prefix=>prefix+'*'));
  const remove=(key:string)=>repairs.push(()=>{db.prepare(                          embeddedSource("sql", `DELETE FROM settings WHERE key=?`)).run(key);});
  for(const row of rows){
    const key=String(row.key),raw=String(row.value),prefix=recoveryPrefixes.find(prefix=>key.startsWith(prefix));
    let value:any;try{value=JSON.parse(raw);}catch{continue;}
    if(!value||typeof value!=='object'||Array.isArray(value))continue;
    if(prefix){
      if(!peers.has(key.slice(prefix.length))||prefix==='managedSessionConflict:'&&!peers.has(value.memberId)||
        prefix==='implicitPartner:'&&!peers.has(value.peerId)&&!implicitPartnerMayHaveStarted(value)||
        prefix==='deletedReplacement:'&&typeof value.memberId==='string'&&!peers.has(value.memberId)&&!replacementMayHaveStarted(value)){remove(key);continue;}
      if(prefix==='pairLoss:'&&!peers.has(value.partner_id)&&value.partner_missing!==true)repairs.push(()=>{db.prepare(                          embeddedSource("sql", `UPDATE settings SET value=json_set(value,'$.partner_missing',json('true')) WHERE key=?`)).run(key);});
    }else if(key.startsWith('pendingCodex:')){if(!peers.has(value.peerId))remove(key);}
    else{
      let changed=false;
      for(const id of Object.keys(value))if(!peers.has(id)){delete value[id];changed=true;}
      if(changed)repairs.push(()=>{db.prepare(                          embeddedSource("sql", `UPDATE settings SET value=? WHERE key=?`)).run(JSON.stringify(value),key);});
    }
  }
  return repairs;
}
