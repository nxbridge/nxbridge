import {embeddedSource} from "../shared/embedded-source.js";
import type {DatabaseSync} from 'node:sqlite';
import {BridgeError} from '../shared/errors.js';
import {clearLegacyOwnership,initializeSchema} from './schema.js';
import {observedRows,rollbackSqlite,statement} from './sql-statements.js';
import {writeSetting} from './settings.js';
import {ROOM_SCHEMA_VERSION} from '../shared/room-schema-version.js';

const marker='roomSchemaMigrated';
const roomReplyClosureIndex=`CREATE INDEX IF NOT EXISTS room_reply_closure
  ON room_messages(room_id,in_reply_to,sender_membership_id,topic_id) WHERE intent='close'`;
const roomReceiptPendingIndex=`CREATE INDEX IF NOT EXISTS room_receipt_pending
  ON message_recipients(membership_id,message_id) WHERE state IN ('sending','runtimeQueued','held','unknown')`;

const roomReplyDutyIndex=`CREATE INDEX IF NOT EXISTS room_reply_duty
  ON message_recipients(state,reply_required,replied_at,eligibility,peer_id,room_id,message_id,membership_id)
  WHERE reply_required=1 AND replied_at IS NULL AND eligibility='ready' AND state='contextObserved'`;

export const roomOutboundCandidate=`eligibility='deferred' OR state IN ('accepted','sending','runtimeQueued','held','unknown')
  OR (state='contextObserved' AND reply_required=1 AND replied_at IS NULL)`;

export const endpointMayBeActive="CASE WHEN json_valid(data) THEN json_extract(data,'$.active')<>0 ELSE 1 END";
const endpointActiveIndex=`CREATE INDEX IF NOT EXISTS endpoint_active ON endpoints(peer_id,epoch) WHERE ${endpointMayBeActive}`;

export const daemonCandidate="CASE WHEN json_valid(data) THEN json_type(data,'$.daemon') IS NOT NULL ELSE 1 END";
export const pendingContextCandidate="CASE WHEN json_valid(data) THEN json_type(data,'$.pendingContext') IS NOT NULL ELSE 1 END";
export const codexWindowCandidate=`NOT json_valid(data) OR instr(data,'\\u') OR
  (instr(data,'"codex"') AND instr(data,'"user"') AND (instr(data,'"root"') OR instr(data,'"fork"')))`;

export const uncertainEndpointPeer=`CASE WHEN json_valid(data) THEN
  json_extract(data,'$.peerId') IS NOT peer_id OR instr(data,'\\u') OR data GLOB '*"peerId"*"peerId"*' ELSE 1 END`;

export const hookEndpointHome=`instr(data,'"configHome"')`;
export const uncertainPeerId=`CASE WHEN json_valid(data) THEN
  json_extract(data,'$.id') IS NOT id OR instr(data,'\\u00') OR data GLOB '*"id"*"id"*' ELSE 1 END`;

export const runtimeAddress=`CASE WHEN NOT json_valid(data) OR instr(data,'\\u00') THEN 0
  WHEN data GLOB '*"address"*"address"*' AND json_type(json_remove(data,'$.address'),'$.address') IS NOT NULL THEN 0
  ELSE json_extract(data,'$.address') END`;

const runtimeConflicts=['mode','pid','procStart','runtimeId'].map(key=>
  `WHEN json_extract(data,'$.${key}') NOT IN (0,'',?) AND json_type(json_remove(data,'$.${key}'),'$.${key}') IS NULL THEN 0`).join('\n');
export const appServerCandidate=`${runtimeAddress} IN (?,0) AND CASE WHEN ${runtimeAddress}=0 THEN 1
  ${runtimeConflicts} ELSE 1 END`;

export const uncertainPeerSession=`CASE WHEN json_valid(data) THEN
  json_extract(data,'$.host') IS NOT host OR json_extract(data,'$.sessionId') IS NOT session_id
  OR instr(data,'\\u00') OR data GLOB '*"sessionId"*"sessionId"*' OR data GLOB '*"host"*"host"*' ELSE 1 END`;
const routeIndexes=`
  CREATE INDEX IF NOT EXISTS endpoint_runtime_address ON endpoints(${runtimeAddress});
  CREATE INDEX IF NOT EXISTS endpoint_daemon ON endpoints(peer_id) WHERE ${daemonCandidate};
  CREATE INDEX IF NOT EXISTS endpoint_pending_context ON endpoints(peer_id) WHERE ${pendingContextCandidate};
  CREATE INDEX IF NOT EXISTS endpoint_uncertain_peer ON endpoints(peer_id) WHERE ${uncertainEndpointPeer};
  CREATE INDEX IF NOT EXISTS endpoint_hook_home ON endpoints(peer_id) WHERE ${hookEndpointHome};
  CREATE INDEX IF NOT EXISTS peer_uncertain_session ON peers(id) WHERE ${uncertainPeerSession};
  CREATE INDEX IF NOT EXISTS peer_uncertain_id ON peers(id) WHERE ${uncertainPeerId};
  CREATE INDEX IF NOT EXISTS peer_codex_window ON peers(id) WHERE ${codexWindowCandidate};`;

export const patrolState="CASE WHEN json_valid(data) THEN json_extract(data,'$.state') ELSE 'invalid' END";
export const patrolCandidate=`${patrolState} IN ('busy','paused','invalid')`;
const patrolIndex=`CREATE INDEX IF NOT EXISTS peer_patrol ON peers(${patrolState}) WHERE ${patrolCandidate}`;
export const pairRoomMessageColumns=`m.accepted_order AS rowid,m.id,m.room_id AS pair_id,m.sender_id AS sender,
  d.peer_id AS recipient,m.in_reply_to,m.original_reply_to,m.reply_source,d.reply_required AS reply_expected,
  m.via,m.call_id,d.state,m.created_at,d.updated_at,d.evidence,d.error,d.attempts,d.delivery_epoch,m.snapshot_required`;
export const pairRoomDispatchSource=` FROM message_recipients d CROSS JOIN room_messages m ON m.id=d.message_id
  CROSS JOIN rooms r ON r.id=d.room_id AND r.kind='pair'`;
const pairMembers=` CROSS JOIN room_members c ON c.room_id=r.id AND c.left_at IS NULL
  JOIN peers pc ON pc.id=c.peer_id AND pc.host='claude'
  CROSS JOIN room_members x ON x.room_id=r.id AND x.left_at IS NULL
  JOIN peers px ON px.id=x.peer_id AND px.host='codex'`;
const pairFields='SELECT r.id,c.peer_id AS claude,x.peer_id AS codex,r.paused,r.archived,r.created_at';
const activePairs=pairFields+` FROM rooms r ${pairMembers} WHERE r.archived=0 AND r.kind='pair'`;

export function activePairRows(db:DatabaseSync,rooms:boolean){
  return observedRows(db,'pairs',()=>statement(db,rooms?activePairs+' ORDER BY r.created_at,r.rowid':
    'SELECT * FROM pairs WHERE archived=0 ORDER BY created_at,rowid').all());
}

export function activePairRow(db:DatabaseSync,peerId:string,rooms:boolean){

  return observedRows(db,'pairFor:'+peerId,()=>rooms?
    statement(db,pairFields+` FROM room_members self CROSS JOIN rooms r ON r.id=self.room_id ${pairMembers}
      WHERE self.peer_id=? AND self.left_at IS NULL AND r.archived=0 AND r.kind='pair'
        AND (c.id=self.id OR x.id=self.id)`).get(peerId):
    statement(db,'SELECT * FROM pairs WHERE archived=0 AND (claude=? OR codex=?)').get(peerId,peerId));
}

export function repairRoomSchema(db:DatabaseSync):void{
  clearLegacyOwnership(db);

  db.exec('CREATE INDEX IF NOT EXISTS room_recipient_state ON message_recipients(state,room_id,message_id)');
  db.exec(roomReplyClosureIndex);
  db.exec(roomReceiptPendingIndex);
  db.exec(roomReplyDutyIndex);
  db.exec(`CREATE INDEX IF NOT EXISTS room_outbound_candidate ON message_recipients(message_id) WHERE ${roomOutboundCandidate}`);
  db.exec(endpointActiveIndex);
  db.exec(routeIndexes);
  db.exec(patrolIndex);

  db.exec(                          embeddedSource("sql", `
    CREATE INDEX IF NOT EXISTS active_rooms ON rooms(archived,kind,created_at);
    CREATE INDEX IF NOT EXISTS room_sender_order ON room_messages(room_id,sender_membership_id,accepted_order DESC);
    CREATE INDEX IF NOT EXISTS room_message_reply ON room_messages(room_id,in_reply_to);
    CREATE INDEX IF NOT EXISTS recipient_by_message ON message_recipients(message_id,room_id);
    CREATE INDEX IF NOT EXISTS recipient_reply_message ON message_recipients(reply_message_id) WHERE reply_message_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS room_delivery_issue ON message_recipients(membership_id,message_id)
      WHERE state IN ('accepted','sending','runtimeQueued','held','unknown','refused','expired');
    CREATE INDEX IF NOT EXISTS questions_room ON questions(pair_id);
    CREATE INDEX IF NOT EXISTS lineage_peer_session ON session_lineage(peer_id,session_id);
  `));
}

export function ledgerVersion(db:DatabaseSync):number{
  const version=Number(db.prepare(                          embeddedSource("sql", `PRAGMA user_version`)).get()?.user_version??0);
  if(version>ROOM_SCHEMA_VERSION)throw new BridgeError('schema_newer','数据库来自较新版本，请使用相应版本，不能直接降级。');
  return version;
}


export function initializeRoomSchema(db:DatabaseSync):void{
  if(ledgerVersion(db)===ROOM_SCHEMA_VERSION)return;

  if(db.prepare('PRAGMA page_count').get()?.page_count===0)db.exec('PRAGMA auto_vacuum=INCREMENTAL');
  initializeSchema(db);
  db.exec(                          embeddedSource("sql", `PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE`));
  try{
    if(ledgerVersion(db)!==ROOM_SCHEMA_VERSION){
      createRooms(db);
      migratePairs(db);
      if(db.prepare(                          embeddedSource("sql", `PRAGMA foreign_key_check`)).get())
        throw new BridgeError('migration_relations','数据库关系不完整，迁移已回滚，请保留原数据库检查。');
      writeSetting(db,marker,true);
      db.exec('PRAGMA user_version='+ROOM_SCHEMA_VERSION);
    }
    db.exec(                          embeddedSource("sql", `COMMIT`));
  }catch(error){rollbackSqlite(db);throw error;}
  finally{db.exec(                          embeddedSource("sql", `PRAGMA foreign_keys=ON`));}
}

function createRooms(db:DatabaseSync):void{
  db.exec(                          embeddedSource("sql", `
    CREATE TABLE rooms(id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('pair','room')),
      paused INTEGER NOT NULL DEFAULT 0,archived INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,
      archived_at INTEGER,revision INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE room_members(id TEXT PRIMARY KEY,room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      peer_id TEXT NOT NULL REFERENCES peers(id),joined_at INTEGER NOT NULL,left_at INTEGER,
      legacy_role TEXT CHECK(legacy_role IN ('claude','codex')),
      UNIQUE(room_id,id),UNIQUE(room_id,id,peer_id));
    CREATE UNIQUE INDEX live_room_incarnation ON room_members(room_id,peer_id) WHERE left_at IS NULL;
    CREATE UNIQUE INDEX promoted_pair_member ON room_members(room_id,legacy_role) WHERE legacy_role IS NOT NULL;
    CREATE INDEX room_member_history ON room_members(peer_id,room_id);
    CREATE TABLE work_topics(id TEXT PRIMARY KEY,room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,last_activity_at INTEGER NOT NULL,closed_at INTEGER,revision INTEGER NOT NULL DEFAULT 1,
      next_release_at INTEGER,first_order INTEGER,UNIQUE(room_id,id));
    CREATE INDEX topic_release_due ON work_topics(next_release_at) WHERE next_release_at IS NOT NULL;
    CREATE TABLE room_messages(accepted_order INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,sender_id TEXT NOT NULL,
      sender_membership_id TEXT NOT NULL,body TEXT NOT NULL,content_type TEXT NOT NULL DEFAULT 'text' CHECK(content_type IN ('text','text_images')),
      intent TEXT NOT NULL DEFAULT 'message' CHECK(intent IN ('message','progress','close','operator')),broadcast INTEGER NOT NULL DEFAULT 0,
      topic_id TEXT,in_reply_to TEXT,original_reply_to TEXT,reply_source TEXT,via TEXT,
      actor_scope TEXT NOT NULL DEFAULT '',call_id TEXT NOT NULL,request_key TEXT,created_at INTEGER NOT NULL,snapshot_required INTEGER NOT NULL DEFAULT 0,
      UNIQUE(room_id,id),UNIQUE(sender_id,actor_scope,call_id),
      FOREIGN KEY(room_id,sender_membership_id,sender_id) REFERENCES room_members(room_id,id,peer_id),
      FOREIGN KEY(room_id,topic_id) REFERENCES work_topics(room_id,id),
      FOREIGN KEY(room_id,in_reply_to) REFERENCES room_messages(room_id,id));
    CREATE INDEX room_message_order ON room_messages(room_id,accepted_order);
    CREATE INDEX room_message_topic_order ON room_messages(topic_id,accepted_order) WHERE topic_id IS NOT NULL;
    ${roomReplyClosureIndex};
    CREATE TABLE image_assets(id TEXT PRIMARY KEY,origin_peer_id TEXT NOT NULL REFERENCES peers(id),
      source_session_id TEXT NOT NULL,source_epoch TEXT,source_turn_id TEXT NOT NULL,source_image_id TEXT NOT NULL,label TEXT NOT NULL,
      mime_type TEXT NOT NULL,byte_length INTEGER NOT NULL CHECK(byte_length>0),width INTEGER NOT NULL CHECK(width>0),
      height INTEGER NOT NULL CHECK(height>0),variant TEXT NOT NULL CHECK(variant IN ('original','host_prepared')),
      created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL);
    CREATE UNIQUE INDEX captured_image_origin ON image_assets(origin_peer_id,source_session_id,COALESCE(source_epoch,''),source_turn_id,source_image_id);
    CREATE INDEX image_expiry ON image_assets(expires_at);
    CREATE TABLE room_message_attachments(message_id TEXT NOT NULL REFERENCES room_messages(id) ON DELETE CASCADE,
      asset_id TEXT NOT NULL REFERENCES image_assets(id),ordinal INTEGER NOT NULL,PRIMARY KEY(message_id,ordinal));
    CREATE INDEX image_message_references ON room_message_attachments(asset_id,message_id);
    CREATE TABLE message_recipients(message_id TEXT NOT NULL,room_id TEXT NOT NULL,membership_id TEXT NOT NULL,
      peer_id TEXT NOT NULL,addressed INTEGER NOT NULL,reply_required INTEGER NOT NULL CHECK(reply_required=0 OR addressed=1),
      replied_at INTEGER,reply_message_id TEXT REFERENCES room_messages(id) ON DELETE SET NULL,
      state TEXT NOT NULL,eligibility TEXT NOT NULL DEFAULT 'ready' CHECK(eligibility IN ('ready','deferred','cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0,delivery_epoch TEXT,evidence TEXT,error TEXT,updated_at INTEGER NOT NULL,
      PRIMARY KEY(message_id,membership_id),
      FOREIGN KEY(room_id,message_id) REFERENCES room_messages(room_id,id) ON DELETE CASCADE,
      FOREIGN KEY(room_id,membership_id,peer_id) REFERENCES room_members(room_id,id,peer_id));
    CREATE INDEX recipient_dispatch ON message_recipients(peer_id,state,eligibility,room_id);
    CREATE INDEX room_delivery_recipient ON message_recipients(room_id,peer_id,state);
    CREATE INDEX member_delivery_history ON message_recipients(membership_id,message_id);
    ${roomReceiptPendingIndex};
    ${roomReplyDutyIndex};
    ${endpointActiveIndex};
    ${routeIndexes}
    ${patrolIndex};
    CREATE TABLE topic_participants(topic_id TEXT NOT NULL,room_id TEXT NOT NULL,membership_id TEXT NOT NULL,
      joined_at INTEGER NOT NULL,PRIMARY KEY(topic_id,membership_id),
      FOREIGN KEY(room_id,topic_id) REFERENCES work_topics(room_id,id) ON DELETE CASCADE,
      FOREIGN KEY(room_id,membership_id) REFERENCES room_members(room_id,id) ON DELETE CASCADE);
    CREATE TABLE topic_release_watermarks(topic_id TEXT NOT NULL,room_id TEXT NOT NULL,membership_id TEXT NOT NULL,
      through_order INTEGER NOT NULL,PRIMARY KEY(topic_id,membership_id),
      FOREIGN KEY(room_id,topic_id) REFERENCES work_topics(room_id,id) ON DELETE CASCADE,
      FOREIGN KEY(room_id,membership_id) REFERENCES room_members(room_id,id) ON DELETE CASCADE);
    CREATE TABLE room_questions(id TEXT PRIMARY KEY,pair_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      actor_key TEXT NOT NULL UNIQUE,status TEXT NOT NULL,expires_at INTEGER NOT NULL,data TEXT NOT NULL,
      from_membership_id TEXT,to_membership_id TEXT,
      FOREIGN KEY(pair_id,from_membership_id) REFERENCES room_members(room_id,id),
      FOREIGN KEY(pair_id,to_membership_id) REFERENCES room_members(room_id,id));
    CREATE TABLE room_context_notices(id TEXT NOT NULL,pair_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      recipient TEXT NOT NULL,recipient_membership_id TEXT NOT NULL,data TEXT NOT NULL,acknowledged INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(id,recipient_membership_id),
      FOREIGN KEY(pair_id,recipient_membership_id,recipient) REFERENCES room_members(room_id,id,peer_id));
  `));
}

function migratePairs(db:DatabaseSync):void{
  db.exec(                          embeddedSource("sql", `
    INSERT INTO rooms(rowid,id,kind,paused,archived,created_at,archived_at)
      SELECT rowid,id,'pair',paused,archived,created_at,archived_at FROM pairs;
    INSERT INTO room_members(id,room_id,peer_id,joined_at)
      SELECT lower(hex(randomblob(16))),id,claude,created_at FROM pairs
      UNION ALL SELECT lower(hex(randomblob(16))),id,codex,created_at FROM pairs;
                                           
    INSERT INTO room_members(id,room_id,peer_id,joined_at,left_at)
      SELECT lower(hex(randomblob(16))),refs.room_id,refs.peer_id,min(refs.at),max(refs.at)
      FROM (SELECT pair_id AS room_id,sender AS peer_id,created_at AS at FROM messages
        UNION ALL SELECT pair_id,recipient,created_at FROM messages
        UNION ALL SELECT n.pair_id,n.recipient,r.created_at FROM context_notices n JOIN rooms r ON r.id=n.pair_id) refs
      WHERE NOT EXISTS (SELECT 1 FROM room_members m WHERE m.room_id=refs.room_id AND m.peer_id=refs.peer_id)
      GROUP BY refs.room_id,refs.peer_id;
    INSERT INTO room_messages(accepted_order,id,room_id,sender_id,sender_membership_id,body,
      in_reply_to,original_reply_to,reply_source,via,call_id,created_at,snapshot_required)
      SELECT m.rowid,m.id,m.pair_id,m.sender,s.id,m.body,m.in_reply_to,m.original_reply_to,m.reply_source,m.via,m.call_id,m.created_at,m.snapshot_required
      FROM messages m LEFT JOIN room_members s ON s.room_id=m.pair_id AND s.peer_id=m.sender;
    INSERT INTO message_recipients(message_id,room_id,membership_id,peer_id,addressed,reply_required,replied_at,
      state,attempts,delivery_epoch,evidence,error,updated_at)
      SELECT m.id,m.pair_id,r.id,m.recipient,1,m.reply_expected,CASE WHEN m.state='responded' THEN m.updated_at END,
        m.state,m.attempts,m.delivery_epoch,m.evidence,m.error,m.updated_at
      FROM messages m LEFT JOIN room_members r ON r.room_id=m.pair_id AND r.peer_id=m.recipient;
    INSERT INTO room_questions(rowid,id,pair_id,actor_key,status,expires_at,data,from_membership_id,to_membership_id)
      SELECT q.rowid,q.id,q.pair_id,q.actor_key,q.status,q.expires_at,q.data,f.id,t.id
      FROM questions q
      LEFT JOIN room_members f ON f.room_id=q.pair_id AND f.peer_id=CASE WHEN json_valid(q.data) THEN json_extract(q.data,'$.from') END
      LEFT JOIN room_members t ON t.room_id=q.pair_id AND t.peer_id=CASE WHEN json_valid(q.data) THEN json_extract(q.data,'$.to') END;
    INSERT INTO room_context_notices(rowid,id,pair_id,recipient,recipient_membership_id,data,acknowledged)
      SELECT n.rowid,n.id,n.pair_id,n.recipient,r.id,n.data,n.acknowledged
      FROM context_notices n LEFT JOIN room_members r ON r.room_id=n.pair_id AND r.peer_id=n.recipient;
    DROP TABLE context_notices; DROP TABLE questions; DROP TABLE messages; DROP TABLE pairs;
    ALTER TABLE room_questions RENAME TO questions;
    ALTER TABLE room_context_notices RENAME TO context_notices;
    CREATE INDEX questions_active ON questions(status,expires_at);
    CREATE INDEX context_notice_pending ON context_notices(pair_id,recipient_membership_id,acknowledged);
    CREATE VIEW pairs AS SELECT r.rowid,r.id,c.peer_id AS claude,x.peer_id AS codex,r.paused,r.archived,r.created_at,r.archived_at
      FROM rooms r JOIN room_members c ON c.room_id=r.id AND c.left_at IS NULL
      JOIN peers pc ON pc.id=c.peer_id AND pc.host='claude'
      JOIN room_members x ON x.room_id=r.id AND x.left_at IS NULL
      JOIN peers px ON px.id=x.peer_id AND px.host='codex'
      WHERE r.kind='pair';
    CREATE VIEW messages AS SELECT ${pairRoomMessageColumns},m.body,
      d.eligibility,CASE WHEN recipient.left_at IS NULL THEN 1 ELSE 0 END AS recipient_current
      FROM room_messages m JOIN rooms r ON r.id=m.room_id AND r.kind='pair'
      JOIN message_recipients d ON d.message_id=m.id JOIN room_members recipient ON recipient.id=d.membership_id;
  `));
}
