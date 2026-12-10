import {embeddedSource} from "../shared/embedded-source.js";
import type { DatabaseSync } from 'node:sqlite';
import type { Endpoint, Peer, RetentionConfig } from '../types.js';
import { liveProcess } from '../process/process.js';
import { statement } from './sql-statements.js';
import {openRoomReply} from './room-reply-facts.js';
import { forgetPeerRecovery } from '../broker/recovery/peer-recovery-state.js';
import { familyRange, implicitPartnerMayHaveStarted, implicitPartnerReferences, pruneSettings, replacementMayHaveStarted, replacementReferences, submittedFormationPeers } from './settings.js';


const terminal="('runtimeQueued','contextObserved','responded','refused','expired')";
const referenceRange=familyRange('ref'),receiveRange=familyRange('receive');

export function pruneHistory(db:DatabaseSync,policy:RetentionConfig,now:number,peers:Peer[],endpoints:Endpoint[],retiringPeers:string[]|undefined,rooms=false):void{
  const cutoff=now-policy.historyMaxAgeMs;
  const messageTable=rooms?'room_messages':'messages',roomTable=rooms?'rooms':'pairs',roomColumn=rooms?'room_id':'pair_id';
  const disabled="SELECT id FROM peers WHERE CASE WHEN json_valid(data) THEN json_extract(data,'$.enabled')=0 END";
  const protectedDeliveries=rooms?`SELECT m.id FROM room_messages m WHERE EXISTS(
    SELECT 1 FROM message_recipients d WHERE d.message_id=m.id AND d.eligibility<>'cancelled' AND d.state NOT IN ${terminal})
    UNION SELECT m.id FROM room_messages m JOIN rooms r ON r.id=m.room_id AND r.archived=0
      JOIN message_recipients d ON d.message_id=m.id AND d.updated_at>=?
      JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
      JOIN settings policy ON policy.key='roomReply:'||m.id AND CASE WHEN json_valid(policy.value) THEN json_extract(policy.value,'$.policy') IS NOT NULL END
      WHERE ${openRoomReply}
    UNION SELECT id FROM room_messages WHERE sender_id IN (${disabled})
    UNION SELECT message_id FROM message_recipients WHERE peer_id IN (${disabled})`
    :`SELECT id FROM messages WHERE state NOT IN ${terminal}
      UNION SELECT id FROM messages WHERE sender IN (${disabled}) OR recipient IN (${disabled})`;
  const terminalMessages=rooms?`SELECT m.id,COALESCE(MAX(d.updated_at),m.created_at) AS updated_at FROM room_messages m
    LEFT JOIN message_recipients d ON d.message_id=m.id
    GROUP BY m.accepted_order HAVING MAX(CASE WHEN d.eligibility<>'cancelled' AND d.state NOT IN ${terminal} THEN 1 ELSE 0 END)=0
    ORDER BY updated_at DESC,m.accepted_order DESC LIMIT ?`
    :`SELECT id,updated_at FROM messages WHERE state IN ${terminal} ORDER BY updated_at DESC,rowid DESC LIMIT ?`;
  const referencedPeers=rooms?`SELECT peer_id AS id FROM room_members UNION SELECT origin_peer_id FROM image_assets`
    :'SELECT claude AS id FROM pairs UNION SELECT codex FROM pairs UNION SELECT sender FROM messages UNION SELECT recipient FROM messages';
  const activePeers=rooms?`SELECT m.peer_id FROM room_members m JOIN rooms r ON r.id=m.room_id WHERE m.left_at IS NULL AND r.archived=0`
    :'SELECT claude FROM pairs WHERE archived=0 UNION SELECT codex FROM pairs WHERE archived=0';
  statement(db,                          embeddedSource("sql", `DELETE FROM questions WHERE status NOT IN ('pending','awaiting_user') AND
    (expires_at<? OR id NOT IN (SELECT id FROM questions WHERE status NOT IN ('pending','awaiting_user') ORDER BY expires_at DESC,rowid DESC LIMIT ?))`)).run(cutoff,policy.maxQuestions);


  db.exec(                          embeddedSource("sql", `CREATE TEMP TABLE IF NOT EXISTS protected_messages(id TEXT PRIMARY KEY); DELETE FROM protected_messages;
    CREATE TEMP TABLE IF NOT EXISTS retained_messages(id TEXT PRIMARY KEY); DELETE FROM retained_messages`));
  statement(db,                          embeddedSource("sql", `WITH RECURSIVE protected(id) AS (
    ${protectedDeliveries}
    UNION SELECT CASE WHEN json_valid(data) THEN json_extract(data,'$.messageId') END FROM questions
    UNION SELECT m.in_reply_to FROM ${messageTable} m JOIN protected p ON m.id=p.id WHERE m.in_reply_to IS NOT NULL
  ) INSERT INTO protected_messages SELECT id FROM protected WHERE id IS NOT NULL`)).run(...(rooms?[cutoff]:[]));
  statement(db,                          embeddedSource("sql", `INSERT INTO retained_messages SELECT id FROM protected_messages
    UNION SELECT id FROM (${terminalMessages}) WHERE updated_at>=?`)).run(policy.maxMessages,cutoff);

  db.exec(                          embeddedSource("sql", `UPDATE ${messageTable} SET original_reply_to=COALESCE(original_reply_to,in_reply_to),in_reply_to=NULL
    WHERE id IN (SELECT id FROM retained_messages) AND in_reply_to IS NOT NULL AND in_reply_to NOT IN (SELECT id FROM retained_messages);
    DELETE FROM ${messageTable} WHERE id NOT IN (SELECT id FROM retained_messages)`));

  const protectedRefs=new Set(statement(db,                          embeddedSource("sql", `SELECT 'ref:message:'||id AS key FROM protected_messages
    UNION SELECT s.key FROM settings s,json_each(CASE WHEN json_valid(s.value) THEN s.value ELSE '{}' END,'$.messages') j
      WHERE s.key>=? AND s.key<? AND EXISTS (SELECT 1 FROM ${messageTable} m WHERE m.id=CASE WHEN j.type='object' THEN json_extract(j.value,'$.message_id') END
        AND m.id IN (SELECT id FROM protected_messages))`)).all(...receiveRange).map(r=>r.key as string));
  const refs=statement(db,                          embeddedSource("sql", `SELECT key,updated_at,length(CAST(value AS BLOB)) AS bytes FROM settings WHERE (key>=? AND key<?) OR (key>=? AND key<?) ORDER BY updated_at DESC,rowid DESC`)).all(...referenceRange,...receiveRange);
  let count=0,bytes=0;
  for(const r of refs)if(protectedRefs.has(r.key as string)){count++;bytes+=Number(r.bytes);}
  const remove=statement(db,                          embeddedSource("sql", `DELETE FROM settings WHERE key=?`));
  for(const r of refs){
    const key=r.key as string;if(protectedRefs.has(key))continue;
    const orphan=key.startsWith('ref:message:')&&!statement(db,'SELECT 1 FROM '+messageTable+' WHERE id=?').get(key.slice('ref:message:'.length));
    if(orphan||Number(r.updated_at)<now-policy.referenceMaxAgeMs||count>=policy.maxReferences||bytes+Number(r.bytes)>policy.maxReferenceBytes)remove.run(key);
    else{count++;bytes+=Number(r.bytes);}
  }
  const submittedFormation=rooms?`AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.key GLOB 'roomFormationActivation:*'
    AND CASE WHEN json_valid(s.value) THEN json_extract(s.value,'$.kind')='new' AND json_extract(s.value,'$.state')='submitted'
      AND json_extract(s.value,'$.roomId')=${roomTable}.id END)`:'';
  statement(db,                          embeddedSource("sql", `DELETE FROM ${roomTable} WHERE archived=1 AND NOT EXISTS (SELECT 1 FROM ${messageTable} WHERE ${roomColumn}=${roomTable}.id)
    AND NOT EXISTS (SELECT 1 FROM questions WHERE pair_id=${roomTable}.id)
    ${submittedFormation}
    AND (COALESCE(archived_at,created_at)<? OR id NOT IN (SELECT id FROM ${roomTable} WHERE archived=1 ORDER BY COALESCE(archived_at,created_at) DESC,rowid DESC LIMIT ?))`)).run(cutoff,policy.maxArchivedPairs);
  if(rooms)statement(db,`DELETE FROM work_topics WHERE last_activity_at<? AND
    NOT EXISTS(SELECT 1 FROM room_messages WHERE topic_id=work_topics.id)`).run(cutoff);

  const idleCutoff=now-policy.peerMaxIdleMs;
  const referenced=new Set(statement(db,                          embeddedSource("sql", `${referencedPeers}
    UNION SELECT CASE WHEN json_valid(data) THEN json_extract(data,'$.from') END FROM questions UNION SELECT CASE WHEN json_valid(data) THEN json_extract(data,'$.to') END FROM questions`)).all().map(r=>r.id as string));
  const byPeer=new Map(peers.map(peer=>[peer.id,peer])),bySession=new Map<string,Peer>();
  for(const peer of peers)if(peer.sessionId&&!bySession.has(peer.sessionId))bySession.set(peer.sessionId,peer);
  const active=new Map<string,Endpoint[]>(),last=new Map<string,Endpoint>(),livePids=new Map<number,boolean>();
  const live=(pid:number)=>{let alive=livePids.get(pid);if(alive===undefined){alive=liveProcess(pid);livePids.set(pid,alive);}return alive;};
  for(const endpoint of endpoints){
    last.set(endpoint.peerId,endpoint);
    if(endpoint.active){const list=active.get(endpoint.peerId)??[];list.push(endpoint);active.set(endpoint.peerId,list);}
  }
  const dead=new Set<string>();

  if(retiringPeers){
    for(const id of retiringPeers)referenced.add(id);
    for(const id of submittedFormationPeers(db))referenced.add(id);
    for(const {sourceId,reservation} of implicitPartnerReferences(db))if(implicitPartnerMayHaveStarted(reservation)){
      referenced.add(sourceId);referenced.add(reservation.peerId);
    }
    for(const {claim} of replacementReferences(db))if(replacementMayHaveStarted(claim))referenced.add(claim.memberId);
    for(const row of statement(db,'SELECT peer_id FROM endpoints WHERE NOT json_valid(data)').all())referenced.add(String(row.peer_id));
    for(const peer of peers)if(peer.enabled!==false&&peer.updatedAt<idleCutoff&&!referenced.has(peer.id)&&
      !active.get(peer.id)?.some(endpoint=>endpoint.pid?live(endpoint.pid):peer.state!=='offline'))dead.add(peer.id);
  }

  for(const peer of peers)if(!dead.has(peer.id)){
    if(peer.rootPeerId)dead.delete(peer.rootPeerId);
    let parent=peer.parentId;const seen=new Set<string>();
    while(parent&&!seen.has(parent)){seen.add(parent);const root=byPeer.get(parent)??bySession.get(parent);if(!root)break;dead.delete(root.id);parent=root.parentId;}
  }
  for(const peer of peers)if(dead.has(peer.id)){
    forgetPeerRecovery(db,peer.id);
    statement(db,'DELETE FROM endpoints WHERE peer_id=?').run(peer.id);
    statement(db,'DELETE FROM peers WHERE id=?').run(peer.id);
  }
  for(const ep of endpoints){
    if(dead.has(ep.peerId)||ep.seenAt>=idleCutoff)continue;
    if(ep!==last.get(ep.peerId)&&(!ep.active||(ep.pid&&!live(ep.pid))))statement(db,'DELETE FROM endpoints WHERE peer_id=? AND epoch=?').run(ep.peerId,ep.epoch);
  }
  const foregroundEnds=new Set<string>(),nativeGenerations=new Set<string>(),endpointAddresses=new Set<string>();
  for(const ep of endpoints){
    const peer=byPeer.get(ep.peerId);if(!peer||dead.has(ep.peerId))continue;
    if(ep.active&&peer.sessionId)foregroundEnds.add(ep.address+'|'+peer.sessionId);
    if(ep.active||ep===last.get(ep.peerId)){
      endpointAddresses.add(ep.address);
      if(ep.pid&&ep.procStart)nativeGenerations.add(JSON.stringify([ep.pid,ep.procStart]));
    }
  }
  pruneSettings(db,{now,cutoff,idleCutoff,foregroundEnds,nativeGenerations,endpointAddresses},rooms);
  statement(db,                          embeddedSource("sql", `DELETE FROM events WHERE created_at<? OR seq NOT IN (SELECT seq FROM events ORDER BY seq DESC LIMIT ?)`)).run(now-policy.eventMaxAgeMs,policy.maxEvents);

  db.exec(                          embeddedSource("sql", `UPDATE events SET data=json_remove(data,'$.health.fingerprint') WHERE seq IN
    (SELECT seq FROM events WHERE type='health.alert' AND CASE WHEN json_valid(data) THEN json_type(data,'$.health.fingerprint') IS NOT NULL END ORDER BY seq LIMIT 8)`));
  statement(db,                          embeddedSource("sql", `DELETE FROM context_notices WHERE CASE WHEN json_valid(data) THEN json_extract(data,'$.at')<? END OR id NOT IN (SELECT id FROM context_notices ORDER BY rowid DESC LIMIT ?)`)).run(cutoff,policy.maxEvents);
  statement(db,                          embeddedSource("sql", `DELETE FROM session_lineage WHERE peer_id NOT IN (${activePeers})
    AND NOT EXISTS (SELECT 1 FROM window_bindings WHERE active=1 AND peer_id=session_lineage.peer_id
      AND session_lineage.epoch=CASE WHEN json_valid(data) THEN json_extract(data,'$.epoch') END)
    AND (observed_at<? OR rowid NOT IN (SELECT rowid FROM session_lineage ORDER BY observed_at DESC,rowid DESC LIMIT ?))`)).run(cutoff,policy.maxReferences);
  statement(db,                          embeddedSource("sql", `DELETE FROM window_bindings WHERE active=0 AND CASE WHEN json_valid(data) THEN json_extract(data,'$.observedAt')<? END`)).run(idleCutoff);
}
