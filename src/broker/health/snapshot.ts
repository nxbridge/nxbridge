import {embeddedSource} from "../../shared/embedded-source.js";
import path from 'node:path';
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import type {DatabaseSync} from 'node:sqlite';
import {BridgeError} from '../../shared/errors.js';
import {partnerOf,type Actor,type Endpoint,type Host,type Pair,type Peer,type SessionBinding} from '../../types.js';
import {assertClaudeSession} from '../../hosts/claude/claude-session.js';
import {pairLossKey,type PairLoss} from '../pairing/pair-loss.js';
import {pairChangeKey,type PairChange} from '../pairing/pair-changes.js';
import {storageError} from '../../storage/storage-errors.js';
import { writeSetting } from '../../storage/settings.js';
import { assertSqliteTransaction, requireSqliteTransaction, rollbackSqlite, statement } from '../../storage/sql-statements.js';
import {expectedReplyRows,deliveryIssueRows} from '../delivery/delivery-facts.js';
import {type DeliveryCounts,emptyDeliveryCounts,type HealthStorage,noticeScope,roomNoticeScope,type RuntimeNotice} from './contracts.js';
import {DeliveryHealth} from './delivery.js';
import {observedClaudeImageEvidence} from '../rooms/image-evidence.js';
import {imagePauseKey,imageRejections,imageWakePaused,type ImageReceiverPauses} from '../rooms/image-pauses.js';
export interface HealthSnapshot {pair:Pair;sender:Peer;partner:Peer;senderEndpoint?:Endpoint;endpoint?:Endpoint;scope:string;binding?:Actor['binding'];loss?:PairLoss;change?:PairChange;imageWakePaused?:boolean}
export interface RoomHealthSnapshot {roomId:string;membershipId:string;sender:Peer;senderEndpoint:Endpoint;scope:string;binding:NonNullable<Actor['binding']>}
interface HealthDeliverySnapshot extends HealthSnapshot {counts:DeliveryCounts;dependencySince?:number}
function assertSnapshotSession(value:Pick<HealthSnapshot,'sender'|'senderEndpoint'>):void{
  if(value.sender.host!=='claude')return;
  const endpoint=value.senderEndpoint,native=endpoint?.native??endpoint;
  if(!native?.pid||!native.procStart)throw new BridgeError('session_changed','Claude 原生窗口身份无法核验，未消费通知。');
  assertClaudeSession(endpoint!.configHome,value.sender.sessionId!,{pid:native.pid,procStart:native.procStart});
}
function snapshotSender(db:DatabaseSync,host:Host,sessionId:string,native?:{pid:number;procStart:string}):Peer|undefined{
  const rows=db.prepare(                          embeddedSource("sql", `SELECT data FROM peers WHERE host=? AND session_id=?`)).all(host,sessionId).filter(row=>{
    if(!native)return true;
    const peer=JSON.parse(row.data as string) as Peer;
    return db.prepare(                          embeddedSource("sql", `SELECT data FROM endpoints WHERE peer_id=?`)).all(peer.id).some(r=>{const e=JSON.parse(r.data as string) as Endpoint,p=e.native??e;return p.pid===native.pid&&p.procStart===native.procStart;});
  });
  if(rows.length===1)return JSON.parse(rows[0]!.data as string) as Peer;
}
function snapshotBinding(db:DatabaseSync,id:string):SessionBinding|undefined{
  const row=statement(db,'SELECT data FROM window_bindings WHERE peer_id=? AND active=1').get(id);
  return row?JSON.parse(row.data as string) as SessionBinding:undefined;
}
function snapshotRoute(db:DatabaseSync,id:string,foreground:boolean):Endpoint|undefined{
  const endpoints=statement(db,'SELECT data FROM endpoints WHERE peer_id=? ORDER BY rowid').all(id).map(r=>JSON.parse(r.data as string) as Endpoint);
  const active=endpoints.filter(e=>e.active);
  const direct=active.filter(e=>foreground?e.mode!=='app-server':e.mode!=='embedded'),selected=direct.length?direct:foreground?[]:active;
  if(selected.length>1)return;
  return selected[0]??endpoints.at(-1);
}
function snapshot(db:DatabaseSync,sender:Peer,sessionId:string,contextKey?:string):HealthSnapshot|undefined{
  let pairRow=db.prepare(                          embeddedSource("sql", `SELECT * FROM pairs WHERE archived=0 AND (claude=? OR codex=?)`)).get(sender.id,sender.id),loss:PairLoss|undefined;
  const changeRow=db.prepare(                          embeddedSource("sql", `SELECT value FROM settings WHERE key=?`)).get(pairChangeKey(sender.id)),change=changeRow?JSON.parse(changeRow.value as string) as PairChange|null:undefined;
  if(!pairRow){
    const record=db.prepare(                          embeddedSource("sql", `SELECT value FROM settings WHERE key=?`)).get(pairLossKey(sender.id));loss=record?JSON.parse(record.value as string)??undefined:undefined;
    const previous=loss?.session_id===sender.sessionId?loss:change?.session_id===sender.sessionId?change:undefined;if(!previous)return;
    pairRow=db.prepare(                          embeddedSource("sql", `SELECT * FROM pairs WHERE id=? AND archived=1 AND (claude=? OR codex=?)`)).get(previous.pair_id,sender.id,sender.id);
  }
  if(!pairRow||pairRow.paused&&!pairRow.archived||!['root','fork'].includes(sender.kind))return;
  if(contextKey){const key=db.prepare(                          embeddedSource("sql", `SELECT value FROM settings WHERE key=?`)).get('hookContext:'+contextKey);if(!key||JSON.parse(key.value as string)!==sessionId)return;}
  const pair:Pair={id:pairRow.id as string,claude:pairRow.claude as string,codex:pairRow.codex as string,paused:false,archived:!!pairRow.archived,createdAt:Number(pairRow.created_at)};
  const partnerRow=db.prepare(                          embeddedSource("sql", `SELECT data FROM peers WHERE id=?`)).get(partnerOf(pair,sender.id));if(!partnerRow)return;
  const partner=JSON.parse(partnerRow.data as string) as Peer;
  const binding=snapshotBinding(db,sender.id),partnerBinding=snapshotBinding(db,partner.id);
  if(loss&&(loss.binding?.key!==binding?.key||loss.binding?.epoch!==binding?.epoch||partner.id!==loss.partner_id))return;
  const validChange=change?.session_id===sender.sessionId&&change.binding?.key===binding?.key&&change.binding?.epoch===binding?.epoch?change:undefined;
  return{pair,sender,partner,senderEndpoint:snapshotRoute(db,sender.id,!!binding),endpoint:snapshotRoute(db,partner.id,!!partnerBinding),
    scope:noticeScope(pair,sender,partner,binding?.epoch,partnerBinding?.epoch),...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{}),...(loss?{loss}:{}),...(validChange?{change:validChange}:{})};
}
function roomMembership(db:DatabaseSync,senderId:string):{roomId:string;membershipId:string}|undefined{
  if(!statement(db,"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_members'").get())return;
  const row=statement(db,`SELECT m.room_id,m.id FROM room_members m JOIN rooms r ON r.id=m.room_id
    WHERE m.peer_id=? AND m.left_at IS NULL AND r.kind='room' AND r.archived=0`).get(senderId);
  return row?{roomId:row.room_id as string,membershipId:row.id as string}:undefined;
}
function roomSnapshot(db:DatabaseSync,sender:Peer,room:{roomId:string;membershipId:string},sessionId:string,
  native:{pid:number;procStart:string},expected?:Actor['binding']):RoomHealthSnapshot|undefined{
  if(!['root','fork'].includes(sender.kind)||sender.enabled===false)return;
  const binding=snapshotBinding(db,sender.id);
  if(!binding?.active||binding.transitioning||binding.sessionId!==sessionId||binding.pid!==native.pid||binding.procStart!==native.procStart||
      expected&&(binding.key!==expected.key||binding.epoch!==expected.epoch))return;
  const senderEndpoint=snapshotRoute(db,sender.id,true),recorded=senderEndpoint?.native??senderEndpoint;
  if(!senderEndpoint?.active||senderEndpoint.pendingContext||recorded?.pid!==native.pid||recorded.procStart!==native.procStart)return;
  const scope=roomNoticeScope(room.roomId,room.membershipId,sender,senderEndpoint.epoch,binding.epoch);
  const value={...room,sender,senderEndpoint,scope,binding:{key:binding.key,epoch:binding.epoch}};
  assertSnapshotSession(value);
  return value;
}

function deliverySnapshot(db:DatabaseSync,value:HealthSnapshot):HealthDeliverySnapshot{
  const counts=emptyDeliveryCounts();
  for(const r of db.prepare(                          embeddedSource("sql", `SELECT state,count(*) AS count FROM messages WHERE pair_id=? AND sender=? GROUP BY state`)).all(value.pair.id,value.sender.id))if(Object.hasOwn(counts,r.state as string))counts[r.state as keyof DeliveryCounts]=Number(r.count);
  const dependencyTimes=[...deliveryIssueRows(db,value.pair.id,value.partner.id).filter(row=>['accepted','sending','runtimeQueued','held','unknown'].includes(row.state as string)).map(row=>Number(row.created_at)),...expectedReplyRows(db,value.pair.id,value.partner.id).map(row=>Number(row.updated_at))];
  return{...value,counts,...(dependencyTimes.length?{dependencySince:Math.min(...dependencyTimes)}:{})};
}
function openHealthDatabase(home:string,readOnly:boolean):DatabaseSync|undefined{
  const filename=path.join(home,'nxbridge.db');if(!existsSync(filename))return;
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  try{return new DatabaseSync(filename,{readOnly,timeout:0});}
  catch(error){throw storageError(error,'health.open','prepare');}
}
function beginHealthWrite(db:DatabaseSync,operation:string):void{
  try{db.exec(                          embeddedSource("sql", `BEGIN IMMEDIATE`));}
  catch(error){throw storageError(error,operation,'prepare');}
}
function readSnapshot<T>(home:string,read:(db:DatabaseSync)=>T):T|undefined{
  const db=openHealthDatabase(home,true);if(!db)return;
  try{
    db.exec(                          embeddedSource("sql", `BEGIN`));
    const value=read(db);
    db.exec(                          embeddedSource("sql", `COMMIT`));
    return value;
  }catch(error){throw storageError(error,'health.read');}finally{rollbackSqlite(db);db.close();}
}
export function readHealthSnapshot(home:string,host:Host,sessionId:string,contextKey?:string,native?:{pid:number;procStart:string},checkImageWake=false):HealthSnapshot|undefined{
  return readSnapshot(home,db=>{
    const sender=snapshotSender(db,host,sessionId,native),value=sender&&snapshot(db,sender,sessionId,contextKey);
    if(checkImageWake&&value?.senderEndpoint&&host==='claude'){
      const evidence=observedClaudeImageEvidence(value.sender,value.senderEndpoint,'claude-mod');
      if(evidence){
        const row=statement(db,'SELECT value FROM settings WHERE key=?').get(imagePauseKey(value.sender));
        const pauses=row?JSON.parse(row.value as string) as ImageReceiverPauses:undefined;
        if(imageWakePaused(imageRejections(value.sender,pauses),evidence))value.imageWakePaused=true;
      }
    }
    return value;
  });
}
export function readMonitorSnapshot(home:string,host:Host,sessionId:string,native:{pid:number;procStart:string},
  contextKey?:string,binding?:Actor['binding']):HealthSnapshot|RoomHealthSnapshot|undefined{
  return readSnapshot(home,db=>{
    const sender=snapshotSender(db,host,sessionId,native);if(!sender)return;
    const room=host==='claude'?roomMembership(db,sender.id):undefined;
    return room?roomSnapshot(db,sender,room,sessionId,native,binding):snapshot(db,sender,sessionId,contextKey);
  });
}
function healthStorage(db:DatabaseSync,value?:HealthDeliverySnapshot):HealthStorage{
  return{transaction:fn=>fn(),getPeer:id=>{const row=statement(db,'SELECT data FROM peers WHERE id=?').get(id);return row?JSON.parse(row.data as string) as Peer:undefined;},
    ...(value?{deliveryDependencySince:(pairId:string,recipient:string)=>pairId===value.pair.id&&recipient===value.partner.id?value.dependencySince:undefined}:{}),
    setting:<V>(key:string)=>{const r=statement(db,'SELECT value FROM settings WHERE key=?').get(key);return r?JSON.parse(r.value as string) as V:undefined;},
    setSetting:(key,value)=>writeSetting(db,key,value),event:(type,data)=>{statement(db,'INSERT INTO events(created_at,type,data) VALUES(?,?,?)').run(Date.now(),type,JSON.stringify(data));}};
}

export function updateHealthSnapshot<T>(home:string,host:Host,sessionId:string,contextKey:string|undefined,work:(health:DeliveryHealth,value:HealthDeliverySnapshot,storage:HealthStorage)=>T,native?:{pid:number;procStart:string}):T|undefined{
  const db=openHealthDatabase(home,false);if(!db)return;
  try{
    beginHealthWrite(db,'health.update');requireSqliteTransaction(db,true);
    const sender=snapshotSender(db,host,sessionId,native),current=sender&&snapshot(db,sender,sessionId,contextKey);
    if(!current)return;assertSnapshotSession(current);const value=deliverySnapshot(db,current);
    const storage=healthStorage(db,value);
    const result=work(new DeliveryHealth(storage),value,storage);assertSqliteTransaction(db);db.exec(                          embeddedSource("sql", `COMMIT`));return result;
  }catch(error){throw storageError(error,'health.update');}finally{rollbackSqlite(db);db.close();}
}


export function acknowledgeRoomHealthNotice(home:string,sessionId:string,native:{pid:number;procStart:string},binding:NonNullable<Actor['binding']>,
  id:string,state:RuntimeNotice['state'],error?:string):boolean{
  const db=openHealthDatabase(home,false);if(!db)return false;
  try{
    beginHealthWrite(db,'health.room_ack');requireSqliteTransaction(db,true);
    const sender=snapshotSender(db,'claude',sessionId,native),room=sender&&roomMembership(db,sender.id);
    const current=sender&&room&&roomSnapshot(db,sender,room,sessionId,native,binding);
    if(!current)return false;
    const rotation=state==='submitted'&&!!statement(db,`UPDATE context_notices SET acknowledged=1
      WHERE id=? AND pair_id=? AND recipient_membership_id=? AND acknowledged=2`).run(id,current.roomId,current.membershipId).changes;
    const result=rotation||new DeliveryHealth(healthStorage(db)).acknowledgePassiveRoomNotice(current.roomId,current.sender.id,current.scope,id,state,error);
    assertSqliteTransaction(db);db.exec(                          embeddedSource("sql", `COMMIT`));return result;
  }catch(error){throw storageError(error,'health.room_ack');}finally{rollbackSqlite(db);db.close();}
}

export function acknowledgeContextSnapshot(home:string,host:Host,sessionId:string,native:{pid:number;procStart:string},id:string,contextKey?:string):void{
  const db=openHealthDatabase(home,false);if(!db)return;
  try{
    beginHealthWrite(db,'health.ack');const sender=snapshotSender(db,host,sessionId,native),value=sender&&snapshot(db,sender,sessionId,contextKey);
    const recorded=value?.senderEndpoint?.native??value?.senderEndpoint;
    if(value&&recorded?.pid===native.pid&&recorded.procStart===native.procStart){assertSnapshotSession(value);db.prepare(                          embeddedSource("sql", `UPDATE context_notices SET acknowledged=1 WHERE id=? AND recipient=? AND pair_id=?`)).run(id,value.sender.id,value.pair.id);}
    db.exec(                          embeddedSource("sql", `COMMIT`));
  }catch(error){throw storageError(error,'health.ack');}finally{rollbackSqlite(db);db.close();}
}
