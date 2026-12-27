import {embeddedSource} from "../shared/embedded-source.js";
import type { DatabaseSync } from 'node:sqlite';
import type { Endpoint, Peer, RetentionConfig } from '../types.js';
import { liveProcess } from '../process/process.js';
import { statement } from './sql-statements.js';
import {linkedPickupReply,openRoomReply} from './room-reply-facts.js';
import {visibleDelivery} from './room-past-delivery.js';
import { forgetPeerRecovery } from '../broker/recovery/peer-recovery-state.js';
import { familyRange, implicitPartnerMayHaveStarted, implicitPartnerReferences, pruneSettings, replacementMayHaveStarted, replacementReferences } from './settings.js';
import {pruneMemberships,retainNativeMemberships} from './membership-retention.js';
import {waitingQuestionSql} from './question-state.js';

const terminal="('contextObserved','responded','refused','expired')";
const referenceRange=familyRange('ref'),receiveRange=familyRange('receive');




function retainPendingCopies(db:DatabaseSync,cutoff:number):void{
  db.exec(                          embeddedSource("sql", `CREATE TEMP TABLE IF NOT EXISTS pending_copies(
    message_id TEXT,membership_id TEXT,state TEXT,PRIMARY KEY(message_id,membership_id)) WITHOUT ROWID;
    DELETE FROM pending_copies`));
  statement(db,                          embeddedSource("sql", `INSERT INTO pending_copies
    SELECT d.message_id,d.membership_id,d.state FROM message_recipients d
    JOIN room_members member ON member.id=d.membership_id
    WHERE d.state NOT IN ${terminal} AND (
      d.state IN ('held','runtimeQueued') OR
      (member.left_at IS NULL AND d.eligibility<>'cancelled') OR
      (member.left_at IS NOT NULL AND max(member.left_at,d.updated_at)>=?) OR
      (d.state='unknown' AND d.eligibility='ready' AND d.attempts>0 AND EXISTS (
        SELECT 1 FROM settings a
        JOIN room_messages m ON m.id=d.message_id
        JOIN peers recipient ON recipient.id=d.peer_id AND recipient.host='claude'
        WHERE a.key='claudeApproval:'||d.message_id
          AND CASE WHEN json_valid(a.value) THEN CASE WHEN json_valid(a.value->>'scope') THEN
            json_type(a.value,'$.receivedAt')='integer' AND a.value->>'receivedAt'>=d.updated_at
            AND json_type(a.value,'$.noticeIds')='array' AND json_type(a.value,'$.scope')='text'
            AND json_array_length(a.value->>'scope')=7
            AND json_extract(a.value->>'scope','$[0]')=d.room_id
            AND json_extract(a.value->>'scope','$[1]')=m.sender_id
            AND json_extract(a.value->>'scope','$[4]')=d.peer_id
            AND json_extract(a.value->>'scope','$[5]')=COALESCE((SELECT session_id FROM session_lineage
              WHERE peer_id=d.peer_id AND epoch=d.delivery_epoch),recipient.session_id)
            AND json_extract(a.value->>'scope','$[6]')=d.delivery_epoch END END
      )))`)).run(cutoff);
}


function expireUnknownNotices(db:DatabaseSync,cutoff:number):void{
  const rows=statement(db,`SELECT key,value,updated_at FROM settings WHERE key>=? AND key<? AND EXISTS (
    SELECT 1 FROM json_each(CASE WHEN json_valid(settings.value) THEN settings.value END,'$.notices') n
    WHERE n.type='object' AND json_extract(n.value,'$.state')='unknown'
      AND COALESCE(json_extract(n.value,'$.claimedAt'),settings.updated_at)<?)`).all(...familyRange('turnHealthDelivery'),cutoff);
  const save=statement(db,'UPDATE settings SET value=? WHERE key=?');
  for(const row of rows){
    const ledger=JSON.parse(String(row.value));
    if(!Array.isArray(ledger?.notices))continue;
    const notices=ledger.notices.filter((n:{state?:string;claimedAt?:number;submissionOpen?:boolean;retainUntilReconciled?:boolean})=>
      n?.state!=='unknown'||n.submissionOpen||n.retainUntilReconciled||(n.claimedAt??Number(row.updated_at))>=cutoff);
    if(notices.length!==ledger.notices.length)save.run(JSON.stringify({...ledger,notices}),String(row.key));
  }
}



function retainRoomBatches(db:DatabaseSync,cutoff:number):void{


  if(!statement(db,`SELECT 1 FROM room_messages WHERE id NOT IN (SELECT id FROM retained_messages)
    UNION ALL SELECT 1 FROM settings WHERE key>=? AND key<? AND substr(key,11) NOT IN (SELECT id FROM retained_messages)
    UNION ALL SELECT 1 FROM room_messages WHERE in_reply_to IS NOT NULL AND in_reply_to NOT IN (SELECT id FROM retained_messages)
    LIMIT 1`).get(...familyRange('roomBatch')))return;
  statement(db,                          embeddedSource("sql", `WITH batches AS (
    SELECT substr(records.key,11) AS anchor,b.key AS member,b.value AS batch
    FROM settings records CROSS JOIN json_each(CASE WHEN json_valid(records.value) THEN records.value END) b
    WHERE records.key>=? AND records.key<? AND b.type='object'
  ), pending AS MATERIALIZED (
    SELECT anchor,batch FROM batches b WHERE EXISTS (
      SELECT 1 FROM json_each(b.batch,'$.claims') c CROSS JOIN message_recipients d
        ON d.message_id=json_extract(c.value,'$.id') AND d.membership_id=b.member
      JOIN pending_copies p ON p.message_id=d.message_id AND p.membership_id=d.membership_id
      WHERE c.type='object' AND d.eligibility='ready' AND d.state IN ('sending','runtimeQueued','held','unknown')
        AND d.attempts=json_extract(c.value,'$.claim.attempts') AND d.delivery_epoch=json_extract(c.value,'$.claim.epoch')
    ) OR (json_array_length(b.batch,'$.notices')>0 AND EXISTS (
      SELECT 1 FROM room_members m JOIN settings s ON s.key='turnHealthDelivery:'||m.room_id||':'||m.peer_id,
        json_each(CASE WHEN json_valid(s.value) THEN s.value END,'$.notices') n
      WHERE m.id=b.member AND n.type='object' AND json_extract(n.value,'$.admitted')=1
        AND (json_extract(n.value,'$.submissionOpen')=1 OR COALESCE(json_extract(n.value,'$.claimedAt'),s.updated_at)>=?)
        AND json_extract(n.value,'$.state')='unknown'
        AND json_extract(n.value,'$.id') IN (SELECT value FROM json_each(b.batch,'$.notices'))
        AND NOT EXISTS (SELECT 1 FROM json_each(b.batch,'$.observedNotices') seen WHERE seen.value=json_extract(n.value,'$.id'))
    ))
  ) INSERT OR IGNORE INTO retained_messages SELECT anchor FROM pending
    UNION ALL SELECT json_extract(c.value,'$.id') FROM pending p,json_each(p.batch,'$.claims') c
      WHERE c.type='object' AND json_type(c.value,'$.id')='text'`)).run(...familyRange('roomBatch'),cutoff);
}


function retainRoomLinks(db:DatabaseSync,now:number):void{
  statement(db,`INSERT INTO settings(key,value,updated_at)
    SELECT DISTINCT 'roomRetry:'||m.id,json_object(d.membership_id,'answered'),?
    FROM room_messages reply CROSS JOIN room_messages m ON m.id=reply.in_reply_to
      JOIN message_recipients d ON d.message_id=m.id AND d.membership_id=reply.sender_membership_id
    WHERE reply.in_reply_to IS NOT NULL AND reply.id NOT IN (SELECT id FROM retained_messages) AND m.id IN (SELECT id FROM retained_messages)
      AND d.addressed=1 AND d.eligibility='ready' AND d.state NOT IN ('responded','contextObserved','expired')
      AND ${linkedPickupReply}
    ON CONFLICT(key) DO UPDATE SET value=json_patch(settings.value,excluded.value),updated_at=excluded.updated_at`).run(now);
  statement(db,`INSERT INTO settings(key,value,updated_at)
    SELECT 'roomDirectClosure:'||m.id,json_quote(c.topic_id),?
    FROM room_messages c JOIN room_messages m ON m.id=c.in_reply_to
    WHERE c.intent='close' AND c.topic_id IS NOT NULL AND m.topic_id IS NULL AND c.sender_membership_id=m.sender_membership_id
      AND c.id NOT IN (SELECT id FROM retained_messages) AND m.id IN (SELECT id FROM retained_messages)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(now);
}


const expiredQuestion=`NOT ${waitingQuestionSql} AND
  (expires_at<? OR id NOT IN (SELECT id FROM questions q WHERE NOT ${waitingQuestionSql}
    ORDER BY expires_at DESC,rowid DESC LIMIT ?))`;


export function prepareRetainedMessages(db:DatabaseSync,rooms:boolean,cutoff:number,policy:RetentionConfig,beforeQuestionPruning=false){
  const messageTable=rooms?'room_messages':'messages';
  const questionFilter=beforeQuestionPruning?` WHERE NOT (${expiredQuestion})`:'';
  const disabled="SELECT id FROM peers WHERE CASE WHEN json_valid(data) THEN json_extract(data,'$.enabled')=0 END";
  const protectedDeliveries=rooms?`SELECT message_id FROM pending_copies WHERE state<>'runtimeQueued'
    UNION SELECT m.id FROM message_recipients d CROSS JOIN room_messages m ON m.id=d.message_id
      JOIN rooms r ON r.id=m.room_id AND r.archived=0
      JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
      WHERE d.updated_at>=? AND ${openRoomReply}
    UNION SELECT m.id FROM room_messages m JOIN room_members sender ON sender.id=m.sender_membership_id
      WHERE sender.left_at IS NULL AND m.sender_id IN (${disabled})
    UNION SELECT d.message_id FROM message_recipients d JOIN room_members recipient ON recipient.id=d.membership_id
      WHERE recipient.left_at IS NULL AND d.peer_id IN (${disabled})`
    :`SELECT id FROM messages WHERE state NOT IN ${terminal} AND state<>'runtimeQueued'
      UNION SELECT id FROM messages WHERE sender IN (${disabled}) OR recipient IN (${disabled})`;
  const queued=rooms?"SELECT message_id FROM pending_copies WHERE state='runtimeQueued'":"SELECT id FROM messages WHERE state='runtimeQueued'";
  const terminalMessages=rooms?`SELECT m.id,COALESCE(MAX(d.updated_at),m.created_at) AS updated_at FROM room_messages m
    LEFT JOIN message_recipients d ON d.message_id=m.id
    WHERE NOT EXISTS (SELECT 1 FROM pending_copies p WHERE p.message_id=m.id)
    GROUP BY m.accepted_order
    ORDER BY updated_at DESC,m.accepted_order DESC LIMIT ?`
    :`SELECT id,updated_at FROM messages WHERE state IN ${terminal} ORDER BY updated_at DESC,rowid DESC LIMIT ?`;


  db.exec(                          embeddedSource("sql", `CREATE TEMP TABLE IF NOT EXISTS protected_messages(id TEXT PRIMARY KEY); DELETE FROM protected_messages;
    CREATE TEMP TABLE IF NOT EXISTS retained_messages(id TEXT PRIMARY KEY); DELETE FROM retained_messages`));
  if(rooms)retainPendingCopies(db,cutoff);
  const nativePeers=rooms?retainNativeMemberships(db,cutoff):[];
  statement(db,                          embeddedSource("sql", `WITH RECURSIVE protected(id) AS (
    ${protectedDeliveries}
    UNION SELECT CASE WHEN json_valid(data) THEN json_extract(data,'$.messageId') END FROM questions q${questionFilter}
    UNION SELECT m.in_reply_to FROM ${messageTable} m JOIN protected p ON m.id=p.id WHERE m.in_reply_to IS NOT NULL
  ) INSERT INTO protected_messages SELECT id FROM protected WHERE id IS NOT NULL`))
    .run(...(rooms?[cutoff]:[]),...(beforeQuestionPruning?[cutoff,policy.maxQuestions]:[]));

  statement(db,                          embeddedSource("sql", `WITH RECURSIVE queued(id) AS (
    ${queued}
    UNION SELECT m.in_reply_to FROM ${messageTable} m JOIN queued q ON m.id=q.id WHERE m.in_reply_to IS NOT NULL
  ) INSERT INTO retained_messages SELECT id FROM protected_messages
    UNION SELECT id FROM queued
    UNION SELECT id FROM (${terminalMessages}) WHERE updated_at>=?`)).run(policy.maxMessages,cutoff);
  if(rooms)retainRoomBatches(db,cutoff);
  return nativePeers;
}

export function pruneHistory(db:DatabaseSync,policy:RetentionConfig,now:number,peers:Peer[],endpoints:Endpoint[],retiringPeers:string[]|undefined,rooms=false):void{
  const cutoff=now-policy.historyMaxAgeMs;
  const messageTable=rooms?'room_messages':'messages';
  const referencedPeers=rooms?`SELECT peer_id AS id FROM room_members UNION SELECT origin_peer_id FROM image_assets`
    :'SELECT claude AS id FROM pairs UNION SELECT codex FROM pairs UNION SELECT sender FROM messages UNION SELECT recipient FROM messages';
  const activePeers=rooms?`SELECT m.peer_id FROM room_members m JOIN rooms r ON r.id=m.room_id WHERE m.left_at IS NULL AND r.archived=0`
    :'SELECT claude FROM pairs WHERE archived=0 UNION SELECT codex FROM pairs WHERE archived=0';
  statement(db,`DELETE FROM questions AS q WHERE ${expiredQuestion}`).run(cutoff,policy.maxQuestions);
  expireUnknownNotices(db,cutoff);
  const nativePeers=prepareRetainedMessages(db,rooms,cutoff,policy);
  if(rooms)retainRoomLinks(db,now);

  db.exec(                          embeddedSource("sql", `UPDATE ${messageTable} SET original_reply_to=COALESCE(original_reply_to,in_reply_to),in_reply_to=NULL
    WHERE id IN (SELECT id FROM retained_messages) AND in_reply_to IS NOT NULL AND in_reply_to NOT IN (SELECT id FROM retained_messages);
    DELETE FROM ${messageTable} WHERE id NOT IN (SELECT id FROM retained_messages)`));

  const protectedRefs=new Set(statement(db,                          embeddedSource("sql", `SELECT 'ref:message:'||id AS key FROM protected_messages
    UNION SELECT s.key FROM settings s,json_each(CASE WHEN json_valid(s.value) THEN s.value ELSE '{}' END,'$.messages') j
      WHERE EXISTS (SELECT 1 FROM protected_messages) AND s.key>=? AND s.key<? AND EXISTS (SELECT 1 FROM ${messageTable} m WHERE m.id=CASE WHEN j.type='object' THEN json_extract(j.value,'$.message_id') END
        AND m.id IN (SELECT id FROM protected_messages))`)).all(...receiveRange).map(r=>r.key as string));
  const refs=statement(db,                          embeddedSource("sql", `SELECT key,updated_at,octet_length(value) AS bytes FROM settings WHERE (key>=? AND key<?) OR (key>=? AND key<?) ORDER BY updated_at DESC,rowid DESC`)).all(...referenceRange,...receiveRange);
  let count=0,bytes=0;
  for(const r of refs)if(protectedRefs.has(r.key as string)){count++;bytes+=Number(r.bytes);}
  const remove=statement(db,                          embeddedSource("sql", `DELETE FROM settings WHERE key=?`));
  for(const r of refs){
    const key=r.key as string;if(protectedRefs.has(key))continue;
    const orphan=key.startsWith('ref:message:')&&!statement(db,'SELECT 1 FROM '+messageTable+' WHERE id=?').get(key.slice('ref:message:'.length));
    if(orphan||Number(r.updated_at)<now-policy.referenceMaxAgeMs||count>=policy.maxReferences||bytes+Number(r.bytes)>policy.maxReferenceBytes)remove.run(key);
    else{count++;bytes+=Number(r.bytes);}
  }
  statement(db,                          embeddedSource("sql", `DELETE FROM context_notices WHERE CASE WHEN json_valid(data) THEN json_extract(data,'$.at')<? END OR id NOT IN (SELECT id FROM context_notices ORDER BY rowid DESC LIMIT ?)`)).run(cutoff,policy.maxEvents);
  if(rooms)pruneMemberships(db,cutoff,policy.maxArchivedPairs);
  else statement(db,                          embeddedSource("sql", `DELETE FROM pairs WHERE archived=1 AND NOT EXISTS (SELECT 1 FROM messages WHERE pair_id=pairs.id)
    AND NOT EXISTS (SELECT 1 FROM questions WHERE pair_id=pairs.id)
    AND (COALESCE(archived_at,created_at)<? OR id NOT IN (SELECT id FROM pairs WHERE archived=1 ORDER BY COALESCE(archived_at,created_at) DESC,rowid DESC LIMIT ?))`)).run(cutoff,policy.maxArchivedPairs);
  if(rooms)statement(db,`DELETE FROM work_topics WHERE last_activity_at<? AND
    NOT EXISTS(SELECT 1 FROM room_messages WHERE topic_id=work_topics.id)
    AND json_quote(id) NOT IN (SELECT value FROM settings WHERE key>=? AND key<?)`)
    .run(cutoff,...familyRange('roomDirectClosure'));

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
    for(const id of nativePeers)referenced.add(id);
    for(const row of statement(db,"SELECT key FROM settings WHERE key GLOB 'claudeReplacementStage:*' OR key GLOB 'claudeReplacementRetire:*' OR key GLOB 'claudeReplacementCustody:*'").all())
      referenced.add(String(row.key).split(':')[1]!);
    for(const {sourceId,reservation} of implicitPartnerReferences(db))if(implicitPartnerMayHaveStarted(reservation)){
      referenced.add(sourceId);referenced.add(reservation.peerId);
    }
    for(const {claim} of replacementReferences(db))if(replacementMayHaveStarted(claim))referenced.add(claim.memberId);
    for(const row of statement(db,"SELECT key FROM settings WHERE key GLOB 'roomDeletionStage:*' OR key GLOB 'roomDeletionCustody:*'").all())
      referenced.add(String(row.key).split(':')[1]!);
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

  const outstanding=new Map<string,Set<string>>();
  for(const ep of endpoints){
    if(dead.has(ep.peerId)||ep.seenAt>=idleCutoff||ep===last.get(ep.peerId)||ep.active&&(!ep.pid||live(ep.pid)))continue;
    const native=ep.native??ep;
    if(rooms&&native.pid&&native.procStart){
      let epochs=outstanding.get(ep.peerId);
      if(!epochs){
        const pending=statement(db,`SELECT DISTINCT d.delivery_epoch FROM message_recipients d
          JOIN room_members member ON member.id=d.membership_id AND member.left_at IS NULL
          WHERE d.peer_id=? AND d.state IN ('sending','unknown') AND d.eligibility='ready'
          AND d.delivery_epoch IS NOT NULL AND ${visibleDelivery}`).all(ep.peerId);
        epochs=new Set(pending.map(row=>row.delivery_epoch as string));
        outstanding.set(ep.peerId,epochs);
      }
      if(epochs.has(ep.epoch)||ep.bindingEpoch&&epochs.has(ep.bindingEpoch))continue;
    }
    statement(db,'DELETE FROM endpoints WHERE peer_id=? AND epoch=?').run(ep.peerId,ep.epoch);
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

  statement(db,                          embeddedSource("sql", `DELETE FROM events WHERE created_at<? OR seq<=(
    SELECT seq FROM events WHERE ?>=0 ORDER BY seq DESC LIMIT 1 OFFSET ?)`)).run(now-policy.eventMaxAgeMs,policy.maxEvents,policy.maxEvents);

  db.exec(                          embeddedSource("sql", `UPDATE events SET data=json_remove(data,'$.health.fingerprint') WHERE seq IN
    (SELECT seq FROM events WHERE type='health.alert' AND CASE WHEN json_valid(data) THEN json_type(data,'$.health.fingerprint') IS NOT NULL END ORDER BY seq LIMIT 8)`));

  const origins=rooms?`SELECT l.rowid FROM pending_copies p JOIN message_recipients d USING(message_id,membership_id)
    JOIN session_lineage l ON l.peer_id=d.peer_id AND l.epoch=d.delivery_epoch WHERE p.state<>'accepted'`:
    `SELECT l.rowid FROM messages d JOIN session_lineage l ON l.peer_id=d.recipient AND l.epoch=d.delivery_epoch
      WHERE d.state NOT IN ${terminal} AND d.state<>'accepted'`;
  statement(db,                          embeddedSource("sql", `DELETE FROM session_lineage WHERE peer_id NOT IN (${activePeers})
    AND rowid NOT IN (${origins})
    AND NOT EXISTS (SELECT 1 FROM window_bindings WHERE active=1 AND peer_id=session_lineage.peer_id
      AND session_lineage.epoch=CASE WHEN json_valid(data) THEN json_extract(data,'$.epoch') END)
    AND (observed_at<? OR rowid NOT IN (SELECT rowid FROM session_lineage ORDER BY observed_at DESC,rowid DESC LIMIT ?))`)).run(cutoff,policy.maxReferences);
  statement(db,                          embeddedSource("sql", `DELETE FROM window_bindings WHERE active=0 AND CASE WHEN json_valid(data) THEN json_extract(data,'$.observedAt')<? END`)).run(idleCutoff);
}
