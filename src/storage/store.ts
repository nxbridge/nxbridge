import {embeddedSource} from "../shared/embedded-source.js";
import { assertSqliteTransaction, requireSqliteTransaction, rollbackSqlite, statement } from './sql-statements.js';
import {messageFactColumns as factColumns,expectedReplyRows,deliveryIssueRows} from '../broker/delivery/delivery-facts.js';
import {RoomFormationPlans} from './room-formation-plans.js';
import type { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { pairLossKey, recordPairLoss, type PairLossCause } from '../broker/pairing/pair-loss.js';
import {BridgeError} from '../shared/errors.js';
import {MESSAGE_ID_PREFIX_RE,SHORT_MESSAGE_ID_MIN,ambiguousMessageError,minimalDisambiguatingPrefixes} from '../shared/message-ids.js';
import {legacyManagedPeerName} from '../shared/host-metadata.js';
import {legacyMessageText,validateMessageText,type MessageContent} from '../shared/message-content.js';
import type {CodexNativeWorkBlocker} from '../shared/codex-native-work.js';
import {DEFAULT_RETENTION} from '../config/defaults.js';
import {pairMemberIds,partnerOf,resolveRoomRecipient,type Actor,type ContextChangeReason,type ContextRotation,type RetentionConfig,type DeliveryState,type Endpoint,type Host,type Message,type Pair,type Peer,type RegisterInput,type SessionBinding} from '../types.js';
import { pruneHistory } from './retention.js';
import {sameDirectory} from '../shared/files.js';
import {registeredNeutralRules} from '../shared/member-rule-capability.js';
import { liveProcess } from '../process/process.js';
import type { PartnerQuestion } from '../integration/mcp/questions.js';
import { runtimeProfile } from '../broker/profiles/runtime-profile.js';
import {emptyDeliveryCounts,type DeliveryCounts} from '../broker/health/contracts.js';
import { initializeSchema, RECONCILABLE_MESSAGE_STATES } from './schema.js';
import {endpointMayBeActive,initializeRoomSchema,ledgerVersion,pairRoomMessageColumns,repairRoomSchema} from './schema-rooms.js';
import {ROOM_SCHEMA_VERSION} from '../shared/room-schema-version.js';
import {canTransitionDelivery,RoomLedger,type OutstandingDeliveryFact} from './rooms.js';
import {MediaLedger} from './media.js';
import type {CooperationMembership,RoomAttachment,RoomDelivery} from '../shared/room-model.js';
import { claudeRecoveryBoundary, claudeRecoveryWorkChanged, hookContextMatches, registrationWindow, SessionBindings, windowKey } from '../integration/hooks/session-bindings.js';
import { PairSelections } from '../broker/pairing/pair-selection.js';
import { memberEnabled } from '../broker/member-control.js';
import type { NativeApproval } from '../hosts/claude/claude-inbound.js';
import { codexEvidenceContext, observeCodexPermission } from '../hosts/codex/codex-permission.js';
import { forgetPeerRecovery, repairPeerRecovery } from '../broker/recovery/peer-recovery-state.js';
import { FaultBoundary } from '../broker/fault-boundary.js';
import { deleteSetting, familyRange, retireForwardingSettings, writeSetting } from './settings.js';
import {processRetirementsKey,type RetirementRecord} from './process-retirements.js';

type Row = Record<string, unknown>;
export type MessageFacts=Pick<Message,'id'|'pairId'|'from'|'to'|'state'|'createdAt'|'updatedAt'|'inReplyTo'|'replyExpected'>;
export type PendingMessageFacts=Pick<Message,'id'|'pairId'|'to'|'attempts'>;
const factsFrom=(row:Row):MessageFacts=>({id:row.id as string,pairId:row.pair_id as string,from:row.sender as string,to:row.recipient as string,state:row.state as Message['state'],createdAt:row.created_at as number,updatedAt:row.updated_at as number,inReplyTo:(row.original_reply_to??row.in_reply_to) as string|null,replyExpected:row.reply_expected===1});
const pairFrom = (row: Row): Pair => ({ id: row.id as string, claude: row.claude as string, codex: row.codex as string, paused: !!row.paused, archived: !!row.archived, createdAt: row.created_at as number });
const messageColumns=['id','pair_id','sender','recipient','in_reply_to','original_reply_to','reply_source','reply_expected','via','call_id','state','created_at','updated_at','evidence','error','attempts'];
const bodyProjection=(prefix:string)=>messageColumns.map(column=>prefix+column).concat('CAST('+prefix+'body AS BLOB) AS body').join(',');
const messageFields=bodyProjection(''),joinedMessageFields=bodyProjection('m.');
const pairRoomFilter=" CROSS JOIN rooms r ON r.id=d.room_id AND r.kind='pair'";

const roomDeliverySource=' FROM message_recipients d CROSS JOIN room_messages m ON m.id=d.message_id';
const pairRoomDispatchSource=roomDeliverySource+pairRoomFilter;
const pairRoomPendingSource=' FROM (SELECT '+pairRoomMessageColumns+',m.body,d.eligibility'+roomDeliverySource+
  ' CROSS JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL) m'+
  " WHERE m.state='accepted' AND m.eligibility='ready' AND EXISTS"+
  ' (SELECT 1 FROM pairs p WHERE p.id=m.pair_id AND p.archived=0 AND p.paused=0)';
const legacyPendingSource=" FROM messages m JOIN pairs p ON p.id=m.pair_id AND p.archived=0 AND p.paused=0 WHERE m.state='accepted'";
const unsettledStates=Object.keys(emptyDeliveryCounts()),unsettledParameters=unsettledStates.map(()=>'?').join(',');

const sqliteText=(value:unknown):string=>{const bytes=value as Uint8Array;return Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength).toString('utf8');};
const messageFrom = (r: Row): Message => ({ id:r.id as string,pairId:r.pair_id as string,from:r.sender as string,to:r.recipient as string,body:sqliteText(r.body),inReplyTo:(r.original_reply_to??r.in_reply_to) as string|null,...(r.reply_source?{replySource:r.reply_source as Message['replySource']}:{}),replyExpected:r.reply_expected===1,via:r.via as string|null,callId:r.call_id as string,state:r.state as DeliveryState,createdAt:r.created_at as number,updatedAt:r.updated_at as number,evidence:r.evidence as string|null,error:r.error as string|null,attempts:r.attempts as number });

function openDatabase(filename:string):DatabaseSync{
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

  return new DatabaseSync(filename,{timeout:0,enableForeignKeyConstraints:true});
}

export class Store {
  readonly faults=new FaultBoundary((type,data)=>this.event(type,data));
  private db: DatabaseSync;
  private readonly roomLedger?:RoomLedger;
  private readonly mediaLedger?:MediaLedger;
  private transactionSequence=0;
  private committedEffects?:{stage:string;run:()=>void}[];
  private hookContextWarnings=new Map<string,Set<string>>();
  readonly bindings: SessionBindings;
  readonly selections: PairSelections;
  readonly roomFormationPlans:RoomFormationPlans;
  applyRotation?: (rotation: ContextRotation) => void;
  applyContextEnd?: (peerId:string) => void;
  onRotation?: (rotation: ContextRotation) => void;
  onContextEnd?: (peerId:string) => void;
  onCooperationChange?: (peerIds:string[]) => void;
  onPeerReady?: (peer:Peer) => void;
  onDeliveryObserved?: (message:Message) => void;

  static openBroker(filename:string):Store{
    const db=openDatabase(filename);
    try{

      db.exec('PRAGMA cache_size=-8192');
      initializeRoomSchema(db);return new Store(db);
    }
    catch(error){if(db.isOpen)db.close();throw error;}
  }
  static openMaintenance(filename:string):Store{return new Store(openDatabase(filename),false);}
  static openLegacyFixture(filename:string):Store{
    const db=openDatabase(filename);
    try{initializeSchema(db);return new Store(db);}
    catch(error){if(db.isOpen)db.close();throw error;}
  }
  constructor(source:string|DatabaseSync,repair=true) {
    this.db = typeof source==='string'?openDatabase(source):source;
    try {
      if(typeof source==='string'&&ledgerVersion(this.db)===0&&
        !statement(this.db,"SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get())initializeRoomSchema(this.db);
      const version=ledgerVersion(this.db);
      if(version<5)throw new BridgeError('schema_outdated','请先由协调器升级账本。');
      if(version===ROOM_SCHEMA_VERSION){
        if(repair)repairRoomSchema(this.db);
        const transaction=<T>(work:()=>T)=>this.transaction(work);
        this.mediaLedger=new MediaLedger(this.db,transaction);
        this.roomLedger=new RoomLedger(this.db,transaction,this.mediaLedger,(copy,requireRetired)=>this.legacyDeliveryContext(copy,requireRetired),
          id=>this.recordDeliveryTransition(this.message(id)),id=>this.assertAcquirable(id));
      }
      this.bindings = new SessionBindings(this.db,!!this.roomLedger);
      this.selections = new PairSelections(this.db,this);
      this.roomFormationPlans=new RoomFormationPlans(this.db);
      if(repair)repairPeerRecovery(this.db,work=>this.transaction(work));
    } catch(error) { this.db.close(); throw error; }
  }
  get rooms():RoomLedger{
    if(!this.roomLedger)throw new BridgeError('schema_outdated','当前账本尚未升级到房间版本。');
    return this.roomLedger;
  }
  pairReplyFacts(message:Pick<Message,'id'|'to'>){return this.roomLedger?.pairReplyFacts(message.id,message.to);}
  private legacyDeliveryContext(copy:RoomDelivery,requireRetired:boolean){
    if(!copy.epoch)return;
    const original=this.bindings.context(copy.peerId,copy.epoch);
    if(!requireRetired)return original;
    if(this.setting<NativeApproval>('claudeApproval:'+copy.messageId))return;
    const peer=this.getPeer(copy.peerId),active=this.bindings.current(copy.peerId);
    if(!active?.active||active.transitioning||active.sessionId!==peer?.sessionId||active.epoch===copy.epoch)return;

    if(original&&original.sessionId!==active.sessionId&&this.endpoints(copy.peerId).some(endpoint=>
      endpoint.active&&!endpoint.pendingContext&&endpoint.bindingEpoch===active.epoch))return original;
  }
  recordLegacyCodexRetirement(peer:Peer,endpoint:Endpoint,verified:ReadonlyMap<string,{attempts:number;updatedAt:number}>,runtimeOwner:Peer=peer):void{
    if(!verified.size)return;
    const room=this.roomLedger?.cooperationFor(peer.id);
    const current=this.getPeer(peer.id),owner=this.getPeer(runtimeOwner.id);

    if(!room?.membershipId||peer.host!=='codex'||owner?.owner!=='nxbridge'||owner.sessionId!==runtimeOwner.sessionId||
      runtimeOwner.id!==peer.id&&current?.kind!=='subagent'||!peer.sessionId||current?.sessionId!==peer.sessionId)return;
    this.transaction(()=>{
      for(const [id,proof] of verified){
        const copy=this.roomLedger!.deliveryFor(id,peer.id);
        if(copy?.roomId===room.id&&copy.membershipId===room.membershipId&&copy.state==='unknown'&&copy.attempts===proof.attempts&&copy.updatedAt===proof.updatedAt)
          this.roomLedger!.recordVerifiedRetirement(copy,{sessionId:peer.sessionId!,configHome:endpoint.configHome});
      }
    });
  }
  get media():MediaLedger{
    if(!this.mediaLedger)throw new BridgeError('schema_outdated','当前账本尚未升级到附件版本。');
    return this.mediaLedger;
  }
  cooperationFor(peerId:string):CooperationMembership|undefined{
    if(this.roomLedger)return this.roomLedger.cooperationFor(peerId);
    const pair=this.pairFor(peerId);
    return pair?{id:pair.id,kind:'pair',paused:pair.paused,membershipId:null}:undefined;
  }
  activeGroupMembers():string[]{return this.roomLedger?.activeGroupMembers()??[];}
  previousRoomMembers(peerId:string){return this.roomLedger?.previousMembers(peerId)??[];}
  cooperationMembers(id:string):string[]{
    if(this.roomLedger)return this.roomLedger.members(id).map(member=>member.peerId);
    const pair=this.pairById(id);
    return pair?[pair.claude,pair.codex]:[];
  }

  legacyPairFor(peerId:string):Pair|undefined{return this.pairFor(peerId)??this.roomLedger?.promotedPairFor(peerId);}
  membershipMatches(peerId:string,expected:CooperationMembership|undefined):boolean{
    const current=this.cooperationFor(peerId);
    return current?.id===expected?.id&&current?.membershipId===expected?.membershipId;
  }
  close(): void { if(this.db.isOpen)this.db.close(); }

  seal():void{this.close();}
  private decode<T>(kind:string,id:string,raw:string):T|undefined{
    const stage='record:'+kind+':'+id;
    try{const value=JSON.parse(raw) as T;this.faults.recovered(stage);return value;}

    catch(error){this.faults.failedOnce(stage,error);return;}
  }
  private readPeer(row:Row):Peer|undefined{
    const peer=this.decode<Peer>('peer',String(row.id),String(row.data));
    return peer?{enabled:true,...peer}:undefined;
  }
  private readQuestions(rows:Row[]):PartnerQuestion[]{return rows.flatMap(row=>{const q=this.decode<PartnerQuestion>('question',String(row.id),String(row.data));return q?[q]:[];});}
  transaction<T>(fn: () => T): T {
    const nested=this.committedEffects!==undefined;
    if(nested)assertSqliteTransaction(this.db);
    const savepoint=nested?'nxbridge_'+(++this.transactionSequence):undefined;
    this.db.exec(savepoint?'SAVEPOINT '+savepoint:'BEGIN IMMEDIATE');
    if(!nested)requireSqliteTransaction(this.db,true);
    const effects=this.committedEffects??=([]),start=effects.length;
    let value:T;
    try { value=fn();assertSqliteTransaction(this.db);this.db.exec(savepoint?'RELEASE '+savepoint:'COMMIT'); }
    catch(error) { effects.length=start;rollbackSqlite(this.db,savepoint);throw error; }
    finally{if(!nested){this.committedEffects=undefined;requireSqliteTransaction(this.db,false);}}
    if(!nested)for(const effect of effects)this.runCommittedEffect(effect.stage,effect.run);
    return value;
  }
  afterCommit(stage:string,run:()=>void):void{
    if(this.committedEffects)this.committedEffects.push({stage,run});
    else this.runCommittedEffect(stage,run);
  }
  private runCommittedEffect(stage:string,run:()=>void):void{

    try{run();}catch(error){this.faults.failed('after_commit:'+stage,error);}
  }
  questions(active=false):PartnerQuestion[]{return this.readQuestions(statement(this.db,active?"SELECT id,data FROM questions WHERE status IN ('pending','awaiting_user') ORDER BY rowid":"SELECT id,data FROM questions ORDER BY rowid DESC LIMIT 100").all());}
  expiredQuestionRoutes():PartnerQuestion[]{return this.readQuestions(statement(this.db,"SELECT id,data FROM questions WHERE status='needs_user' AND expires_at<=? ORDER BY rowid").all(Date.now()));}
  userQuestions():PartnerQuestion[]{return this.readQuestions(statement(this.db,"SELECT id,data FROM questions WHERE status IN ('pending','awaiting_user','needs_user') AND json_extract(data,'$.userRouting') IS NOT NULL ORDER BY rowid").all());}
  pendingQuestionsInRoom(roomId:string):PartnerQuestion[]{return this.readQuestions(statement(this.db,"SELECT id,data FROM questions WHERE pair_id=? AND status IN ('pending','awaiting_user','needs_user') ORDER BY rowid").all(roomId));}
  private readQuestion(row:Row):PartnerQuestion{
    const question=this.decode<PartnerQuestion>('question',String(row.id),String(row.data));
    if(!question)throw new BridgeError('record_invalid','问题记录无法解析：'+row.id);
    return question;
  }
  question(id:string):PartnerQuestion{const row=statement(this.db,'SELECT id,data FROM questions WHERE id=?').get(id);if(!row)throw new BridgeError('question_missing','问题不存在。');return this.readQuestion(row);}
  questionByCall(key:string):PartnerQuestion|undefined{const row=statement(this.db,'SELECT id,data FROM questions WHERE actor_key=?').get(key);return row?this.readQuestion(row):undefined;}
  questionMemberships(id:string):{roomId:string;from:string|null;to:string|null;current:boolean}|undefined{
    if(!this.roomLedger)return undefined;
    const row=statement(this.db,`SELECT q.pair_id,q.from_membership_id,q.to_membership_id,
      r.archived=0 AND f.id IS NOT NULL AND t.id IS NOT NULL AND f.left_at IS NULL AND t.left_at IS NULL AS current
      FROM questions q JOIN rooms r ON r.id=q.pair_id LEFT JOIN room_members f ON f.id=q.from_membership_id
      LEFT JOIN room_members t ON t.id=q.to_membership_id WHERE q.id=?`).get(id);
    return row?{roomId:row.pair_id as string,from:row.from_membership_id as string|null,to:row.to_membership_id as string|null,current:!!row.current}:undefined;
  }
  saveQuestion(q:PartnerQuestion):void{
    const sql=' ON CONFLICT(id) DO UPDATE SET status=excluded.status,data=excluded.data',data=JSON.stringify(q);
    if(this.roomLedger){
      const existing=statement(this.db,`SELECT q.pair_id,q.actor_key,f.peer_id AS sender,t.peer_id AS recipient
        FROM questions q LEFT JOIN room_members f ON f.id=q.from_membership_id LEFT JOIN room_members t ON t.id=q.to_membership_id WHERE q.id=?`).get(q.id);
      if(existing){
        if(existing.pair_id!==q.pairId||existing.actor_key!==q.actorKey||
          existing.sender!=null&&existing.sender!==q.from||existing.recipient!=null&&existing.recipient!==q.to)
          throw new BridgeError('question_changed','问题的原始会话或请求已发生变化。');
        statement(this.db,'UPDATE questions SET status=?,data=? WHERE id=?').run(q.status,data,q.id);
      }else{
        const from=this.roomLedger.membership(q.pairId,q.from),to=this.roomLedger.membership(q.pairId,q.to);
        if(!from||!to||from.id===to.id&&!q.userOnly||this.roomLedger.room(q.pairId)?.archived)throw new BridgeError('room_membership_changed','问题的房间成员已变化。');

        const deferredForward=q.userAudience==='forward'&&!q.messageId&&q.userOrigin?.peerId===q.to&&q.userRouting?.origin?.peerId===q.to&&
          (q.userRouting.resumeOnHuman||q.userRouting.state==='held'||q.userRouting.plainTextRelay);
        if(!q.userOnly&&!deferredForward){
          const notice=this.roomLedger.message(q.messageId),delivery=this.roomLedger.delivery({messageId:q.messageId,membershipId:to.id});
          if(notice?.roomId!==q.pairId||notice.senderMembershipId!==from.id||!delivery?.addressed)
            throw new BridgeError('question_changed','问题通知不属于本次指定的房间成员。');
        }
        statement(this.db,'INSERT INTO questions(id,pair_id,actor_key,status,expires_at,data,from_membership_id,to_membership_id) VALUES(?,?,?,?,?,?,?,?)')
          .run(q.id,q.pairId,q.actorKey,q.status,q.expiresAt,data,from.id,to.id);
      }
    }else statement(this.db,'INSERT INTO questions(id,pair_id,actor_key,status,expires_at,data) VALUES(?,?,?,?,?,?)'+sql).run(q.id,q.pairId,q.actorKey,q.status,q.expiresAt,data);
    this.event('question.state',{request_id:q.id,status:q.status},[q.from,q.to]);
  }
  event(type: string, data: unknown,cooperationIds?:readonly string[]): void {
    statement(this.db,'INSERT INTO events(created_at,type,data) VALUES(?,?,?)').run(Date.now(),type,JSON.stringify(data));

    if(cooperationIds?.length&&this.onCooperationChange){const ids=[...new Set(cooperationIds)];this.afterCommit('cooperation',()=>this.onCooperationChange?.(ids));}
  }
  restartRequest(requestId:string):{type:string;brokerPid?:number;brokerGeneration?:string;peerId?:string;sessionId?:string;hooksRefresh?:boolean;expectedRuntime?:unknown;response?:unknown;error?:{code:string;message:string;uncertain?:boolean;restartPhase?:'before_stop';restartMaintenanceResumeSubmitted?:true;restartBlocker?:{pid:number;procStart:string;image?:string};nativeWorkBlocker?:CodexNativeWorkBlocker}}|undefined{
    const row=statement(this.db,"SELECT type,data FROM events WHERE type IN ('codex.restart.requested','codex.restart.result') AND json_valid(data) AND json_extract(data,'$.requestId')=? ORDER BY seq DESC LIMIT 1").get(requestId);
    return row?{...JSON.parse(row.data as string),type:row.type}:undefined;
  }
  events(after = 0, limit = 100): Row[] { return statement(this.db,'SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(after,limit).flatMap(row=>{const data=this.decode('event',String(row.seq),String(row.data));return data===undefined?[]:[{...row,data}];}); }

  codexNativeReceipt(messageId:string,sessionId:string,itemId:string):boolean{
    const matches=(evidence:unknown)=>typeof evidence==='string'&&evidence.startsWith('Codex ')&&evidence.includes(`，thread=${sessionId}，turn=`)&&evidence.endsWith(`，item=${itemId}`);
    if(matches(this.message(messageId).evidence))return true;
    return statement(this.db,"SELECT json_extract(data,'$.evidence') AS evidence FROM events WHERE type='message.state' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.messageId')=? AND json_extract(data,'$.state')='contextObserved' END").all(messageId).some(row=>matches(row.evidence));
  }
  rawSetting(key:string):string|undefined{return statement(this.db,'SELECT value FROM settings WHERE key=?').get(key)?.value as string|undefined;}
  preserveSetting(key:string,diagnosticKey:string):void{statement(this.db,'INSERT INTO settings(key,value,updated_at) SELECT ?,value,? FROM settings WHERE key=?').run(diagnosticKey,Date.now(),key);}
  unresolvedRestartRequests():{requestId:string;peerId?:string;sessionId?:string;expectedRuntime?:unknown}[]{
    return statement(this.db,"SELECT seq,data FROM events WHERE type='codex.restart.requested' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.hooksRefresh')=1 END").all().flatMap(row=>{
      const value=JSON.parse(row.data as string);if(typeof value?.requestId!=='string')return[];
      const result=this.restartRequest(value.requestId),restarted=(result?.response as {restarted?:boolean}|undefined)?.restarted;
      if(statement(this.db,"SELECT 1 FROM events WHERE type='codex.hooks.verified' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.requestId')=? END LIMIT 1").get(value.requestId))return[];
      if(statement(this.db,"SELECT 1 FROM events WHERE seq>? AND type='codex.restarted' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.peerId')=? AND json_extract(data,'$.sessionId')=? END LIMIT 1").get(row.seq as number,value.peerId??null,value.sessionId??null))return[];
      return result?.type==='codex.restart.result'&&(typeof restarted==='boolean'||result.error?.restartPhase==='before_stop')?[]:[value];
    });
  }
  setting<T>(key: string): T | undefined { const value=this.rawSetting(key);if(value===undefined)return;try{return JSON.parse(value) as T;}catch{throw new BridgeError('record_invalid','状态记录无法解析：'+key);} }
  roomBatches<T>(membershipId:string,transport:'codex'|'claude'|'agy'):{anchor:string;batch:T}[]{
    return statement(this.db,`SELECT s.key,member.value FROM settings s JOIN json_each(s.value) member
      WHERE s.key>='roomBatch:' AND s.key<'roomBatch;' AND member.key=? AND json_extract(member.value,'$.transport')=?`)
      .all(membershipId,transport).map(row=>({anchor:String(row.key).slice('roomBatch:'.length),batch:JSON.parse(String(row.value)) as T}));
  }
  codexRoomBatches<T>(membershipId:string):T[]{
    return this.roomBatches<T>(membershipId,'codex').map(entry=>entry.batch);
  }
  setSetting(key:string,value:unknown):void{writeSetting(this.db,key,value);}
  deleteSetting(key:string):void{deleteSetting(this.db,key);}
  settingKeys(prefix:string):string[]{
    const [lower,upper]=familyRange(prefix);
    return statement(this.db,'SELECT key FROM settings WHERE key>=? AND key<?').all(lower,upper).map(row=>String(row.key));
  }
  ongoingCodexRecycles():string[]{
    return statement(this.db,`SELECT json_extract(value,'$.peerId') AS id FROM settings
      WHERE key>='managedRecovery:' AND key<'managedRecovery;' AND CASE WHEN json_valid(value) THEN json_extract(value,'$.state')<>'closed'
      AND json_extract(value,'$.recycle.phase') IS NOT NULL END`).all().map(row=>String(row.id));
  }
  ownedModRefreshMembers():string[]{
    return statement(this.db,`SELECT substr(key,length('modReloadRestart:')+1) AS id FROM settings
      WHERE key>='modReloadRestart:' AND key<'modReloadRestart;' AND CASE WHEN json_valid(value)
      THEN json_extract(value,'$.committed')=1 AND json_extract(value,'$.phase') NOT IN ('ready','waiting','stopped','stopping') END`)
      .all().map(row=>String(row.id));
  }
  retireFinalForwarding():void { retireForwardingSettings(this.db); }
  warnHookContext(contextKey:string|undefined,sessionId:string,event:string,reason:string,peerId?:string):void{
    const key=contextKey??'session:'+sessionId,signature=JSON.stringify([sessionId,reason,peerId]),seen=this.hookContextWarnings.get(key)??new Set<string>();if(seen.has(signature))return;
    this.event('hook.context.unverified',{sessionId,event,reason,...(contextKey?{context_key:contextKey}:{}),...(peerId?{peerId}:{})});seen.add(signature);this.hookContextWarnings.set(key,seen);
    if(this.hookContextWarnings.size>256)this.hookContextWarnings.delete(this.hookContextWarnings.keys().next().value!);
  }
  requireSnapshot(id:string):void{statement(this.db,'UPDATE '+(this.roomLedger?'room_messages':'messages')+' SET snapshot_required=1 WHERE id=?').run(id);}
  snapshotRequired(id:string):boolean{return statement(this.db,'SELECT snapshot_required FROM '+(this.roomLedger?'room_messages':'messages')+' WHERE id=?').get(id)?.snapshot_required===1;}
  maintain(policy:Partial<RetentionConfig>={},now=Date.now()):void{
    this.transaction(()=>{
      this.selections.maintain();
      const raw=this.rawSetting('processRetirements'),pending=raw===undefined?{}:this.decode<unknown>('setting','processRetirements',raw);
      const members=pending===null?[]:typeof pending==='object'&&!Array.isArray(pending)?Object.keys(pending):undefined;
      if(members===undefined)this.faults.failedOnce('retention:process_retirements',new BridgeError('record_invalid','退役账本无法核验，保留可能仍待退役的成员。'));
      else this.faults.recovered('retention:process_retirements');
      pruneHistory(this.db,{...DEFAULT_RETENTION,...policy},now,this.peers(),this.endpoints(),members,!!this.roomLedger);
    });
  }
  checkpoint():void{this.db.exec(                          embeddedSource("sql", `PRAGMA wal_checkpoint(PASSIVE)`));}
  peers(): Peer[] { return statement(this.db,'SELECT * FROM peers ORDER BY rowid').all().flatMap(row=>{const peer=this.readPeer(row);return peer?[peer]:[];}); }
  getPeer(id:string):Peer|undefined{const row=statement(this.db,'SELECT * FROM peers WHERE id=?').get(id);return row?this.readPeer(row):undefined;}
  hasPeer(id:string):boolean{return !!statement(this.db,'SELECT 1 FROM peers WHERE id=?').get(id);}
  peer(id: string): Peer { const peer=this.getPeer(id);if(!peer)throw new BridgeError('peer_missing','会话不存在。');return peer; }
  peersForSession(host:Host,sessionId:string):Peer[]{

    return statement(this.db,'SELECT * FROM peers WHERE host=? AND session_id=? ORDER BY rowid').all(host,sessionId).flatMap(row=>{
      const peer=this.readPeer(row);return peer?.host===host&&peer.sessionId===sessionId?[peer]:[];
    });
  }
  find(host: Host, sessionId: string, address?:string): Peer | undefined {
    const rows=this.peersForSession(host,sessionId).filter(peer=>!address||this.endpoints(peer.id).some(e=>e.address===address));
    if(rows.length>1)throw new BridgeError('ambiguous_context','同一会话在多个原生窗口中打开，请重新加载插件以核验当前窗口。');
    return rows[0];
  }
  resolve(actor: Actor): Peer | undefined {
    const child=actor.via?this.peersForSession(actor.host,actor.sessionId).find(p=>p.kind==='subagent'&&(!actor.binding||p.rootBinding?.key===actor.binding.key)):undefined;
    if(child?.rootBinding){
      const root=this.bindings.get(child.rootBinding.key);
      if(!root||root.epoch!==child.rootBinding.epoch||actor.binding&&actor.binding.epoch!==root.epoch)throw new BridgeError('stale_context','子代理所属的根对话已改变，旧回调不能发信。');
      this.bindings.validate({...actor,sessionId:root.sessionId,binding:child.rootBinding});return child;
    }
    const binding=this.bindings.validate(actor);
    if(binding){if(actor.memberId&&actor.memberId!==binding.peerId)throw new BridgeError('stale_context','成员与窗口绑定不符。');return this.peer(binding.peerId);}
    const peer=actor.memberId?this.peer(actor.memberId):this.find(actor.host,actor.sessionId),current=peer&&this.bindings.current(peer.id);
    if(peer&&(peer.host!==actor.host||peer.sessionId!==actor.sessionId))throw new BridgeError('stale_context','成员当前对话已改变，原操作失效。');
    if(current?.transitioning)throw new BridgeError('stale_context','窗口正在切换对话，请在新对话开始后重试。');
    if(peer?.rootBinding){const root=this.bindings.get(peer.rootBinding.key);if(!root?.active||root.epoch!==peer.rootBinding.epoch)throw new BridgeError('stale_context','子代理所属的根上下文已经改变。');}
    return peer;
  }
  savePeer(peer: Peer): Peer {
    const previous=this.getPeer(peer.id);
    if(peer.state!=='paused'||previous&&previous.sessionId!==peer.sessionId)delete peer.pauseReason;

    peer.stateSince=previous?.state===peer.state&&previous.sessionId===peer.sessionId?previous.stateSince??Date.now():Date.now();
    statement(this.db,'INSERT INTO peers(id,host,session_id,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET host=excluded.host,session_id=excluded.session_id,data=excluded.data').run(peer.id,peer.host,peer.sessionId,JSON.stringify(peer));
    if(previous&&(previous.state!==peer.state||previous.sessionId!==peer.sessionId||previous.enabled!==peer.enabled)){
      if(this.onCooperationChange)this.afterCommit('cooperation',()=>this.onCooperationChange?.([peer.id]));
      if(this.onPeerReady&&peer.state==='ready'&&(previous.state!=='ready'||previous.sessionId!==peer.sessionId))this.afterCommit('peer_ready',()=>this.onPeerReady?.(peer));
    }
    return peer;
  }
  updatePeer(id: string, patch: Partial<Peer>): Peer { const previous=this.peer(id),peer=this.savePeer({...previous,...patch,id,updatedAt:Date.now()});if(peer.state!==previous.state)this.event('peer.state',{peerId:id,state:peer.state});return peer; }

  register(input: RegisterInput, reopen?: {peerId:string;previousKey:string}): Peer {
    return this.transaction(()=>this.registerContext(input,reopen));
  }
  private registerContext(input:RegisterInput,reopen?:{peerId:string;previousKey:string},adoptId?:string):Peer {
    const window=registrationWindow(input),binding=window?this.bindings.get(windowKey(window)):undefined;
    if(input.expectedBinding){
      const expected=this.bindings.get(input.expectedBinding.key),native=window??registrationWindow({...input,kind:'root'});
      const parent=input.kind==='subagent'&&input.parentId!==undefined?this.peersForSession(input.host,input.parentId).find(p=>p.id===expected?.peerId||p.rootBinding?.key===expected?.key&&p.rootBinding?.epoch===expected?.epoch):undefined;
      if(!expected?.active||expected.host!==input.host||expected.epoch!==input.expectedBinding.epoch||!native||expected.key!==windowKey(native)||(input.kind==='subagent'?!parent:expected.sessionId!==input.sessionId))throw new BridgeError('stale_context','原操作所属上下文已经改变。');
    }
    const recovery=input.expectedContextRecovery;
    if(recovery){
      const boundary=binding&&claudeRecoveryBoundary(binding),peer=binding&&this.getPeer(binding.peerId);
      if(input.kind!=='root'||!input.contextStart||!input.expectedBinding||!boundary||!peer||boundary.floorAt!==recovery.floorAt||
        boundary.endedAt!==recovery.endedAt||boundary.startedAt!==recovery.startedAt||recovery.completedAt<boundary.startedAt||
        recovery.completedAt>Date.now()||(input.boundaryStartedAt??-1)<recovery.completedAt||claudeRecoveryWorkChanged(peer,recovery.completedAt))
        throw new BridgeError('stale_context','原操作所属上下文已经改变。');
    }
    if(binding?.active&&input.boundaryStartedAt!==undefined&&!this.bindings.acceptsBoundary(binding,input.sessionId,input.boundaryStartedAt,input.contextStart))throw new BridgeError('stale_context','原生回调开始后对话已经切换，未更新新上下文。');
    let previous=adoptId?this.peer(adoptId):binding?.active?this.peer(binding.peerId):undefined;
    let pendingMcpForm:boolean|undefined;
    const pending=window?this.setting<{peerId:string;proposedSessionId?:string}>('pendingCodex:'+windowKey(window)):undefined;
    if(pending&&input.host==='codex'){
      const candidate=this.peer(pending.peerId);
      const pendingEndpoint=this.endpoints(candidate.id).find(e=>e.active&&e.pendingContext&&e.pid===window!.pid&&e.procStart===window!.procStart);
      if(pendingEndpoint){
        pendingMcpForm=pendingEndpoint.mcpForm;
        if(pending.proposedSessionId&&pending.proposedSessionId!==input.sessionId){
          const pair=this.pairFor(candidate.id);if(pair){for(const m of this.pending(candidate.id))this.transition(m.id,'held','启动参数中的对话与原生实际对话不同，原配对已解除，消息保留待人工选择。');this.unpair(pair.id,{reason:'identity_mismatch',actor:'native registration'});}
        }
        previous=candidate;this.setSetting('pendingCodex:'+windowKey(window!),{...pending,confirmed:true});
      }
    }
    if(!previous&&reopen){
      const old=this.bindings.current(reopen.peerId);
      if(!window||old?.key!==reopen.previousKey||this.bindings.reopen(window,input.sessionId)?.peerId!==reopen.peerId)throw new BridgeError('context_changed','恢复期间窗口身份改变，请重试。');
      previous=this.peer(reopen.peerId);
    }
    if(!previous){
      const matches=this.peersForSession(input.host,input.sessionId).filter(p=>{
        const appServer=input.endpoint.processKind==='app-server',matchAddress=input.endpoint.mode==='app-server';
        if(!appServer&&!matchAddress)return true;
        if(appServer&&this.bindings.current(p.id))return false;
        const endpoints=this.endpoints(p.id);
        return (!appServer||endpoints.some(e=>{const native=e.native??e;return native.pid===input.endpoint.pid&&native.procStart===input.endpoint.procStart;}))&&
          (!matchAddress||endpoints.some(e=>e.mode==='app-server'&&e.address===input.endpoint.address));
      });

      if(!window){if(matches.length>1)throw new BridgeError('ambiguous_context','会话对应多个窗口，需要重新加载插件。');previous=matches[0];}
      else if(matches.length===1&&!this.bindings.current(matches[0]!.id)&&this.endpoints(matches[0]!.id).some(e=>e.mode!=='app-server'&&e.pid===window.pid&&e.procStart===window.procStart))previous=matches[0];
    }
    if(binding?.active&&binding.sessionId!==input.sessionId&&this.bindings.known(binding.peerId,input.sessionId)&&!input.contextStart)throw new BridgeError('stale_context','旧对话调用已经失效，请从当前原生对话重试。');
    const retirement=previous&&window?this.claudeRetirement(previous.id):undefined;
    if(retirement?.settled&&!retirement.preserveLease)
      throw new BridgeError('stale_context','原生后台预约已经结束，旧观察不能重新打开窗口租约。');
    const firstEndpoint=previous?.owner==='nxbridge'&&!this.endpoints(previous.id).length;
    const peer:Peer={...previous,id:previous?.id ?? randomUUID(),host:input.host,sessionId:input.sessionId,cwd:input.cwd,name:input.name ?? previous?.name ?? input.host,kind:input.kind ?? previous?.kind ?? 'root',parentId:input.parentId ?? previous?.parentId ?? null,owner:previous?.owner ?? 'user',state:reopen?'ready':previous?.state==='paused'?'paused':input.state ?? (previous?.state==='offline'||firstEndpoint?'ready':previous?.state) ?? 'ready',permission:input.permission&&input.permission!=='unknown'?input.permission:previous?.permission??'unknown',...runtimeProfile(previous??{},input),updatedAt:Date.now()};
    if(recovery&&(peer.state==='needsHuman'||peer.state==='busy'))peer.state='ready';
    if(peer.kind==='subagent'&&peer.parentId){
      const native=registrationWindow({...input,kind:'root'}),root=native?this.bindings.get(windowKey(native)):undefined;
      const parents=this.peersForSession(input.host,peer.parentId).filter(p=>root?p.id===root.peerId||p.rootBinding?.key===root.key:this.endpoints(p.id).some(e=>e.address===input.endpoint.address));
      if(parents.length===1){const parent=parents[0]!,origin=parent.rootBinding??this.bindings.current(parent.id);peer.rootPeerId=parent.rootPeerId??parent.id;if(origin)peer.rootBinding={key:origin.key,epoch:origin.epoch};}
    }
    delete peer.launchFailure;
    this.savePeer(peer);
    let current=binding;
    if(window){
      if(!binding?.active||binding.sessionId!==input.sessionId){

        const reason=input.contextReason&&input.contextReason!=='unknown'?input.contextReason:binding?.active?binding.transitionReason??'unknown':'unknown';

        const knownClaude=binding?.active&&input.host==='claude'&&this.bindings.known(binding.peerId,input.sessionId);
        const contextStartFloorAt=knownClaude?Math.max(binding.activatedAt??0,binding.lifecycleBoundaryAt??0):0;
        const startAt=knownClaude&&input.contextStart&&input.boundaryStartedAt!==undefined?Math.min(input.boundaryStartedAt,Date.now()):undefined;
        const successor=startAt!==undefined?{startedAt:startAt,endedAt:binding?.transitioning?binding.contextEndAt:undefined}:undefined;
        current=this.bindings.activate(window,peer.id,input.sessionId,reason,contextStartFloorAt,successor);
        if(binding?.active&&binding.sessionId!==input.sessionId){
          this.rotateContext(peer.id,binding,reason);
        }
        for(const ep of this.endpoints(peer.id))if(ep.active&&ep.mode!=='app-server')this.deactivate(peer.id,ep.epoch);
      }else{

        const now=Date.now(),transitioning=input.host==='claude'&&binding.transitioning&&!input.contextStart;
        const startAt=input.host==='claude'&&input.contextStart?Math.min(input.boundaryStartedAt??now,now):undefined;
        this.bindings.save({...binding,observedAt:now,transitioning,transitionReason:input.contextStart?undefined:binding.transitionReason,

          ...(startAt===undefined?{}:{lifecycleBoundaryAt:Math.max(binding.lifecycleBoundaryAt??0,startAt),
            contextFirstStartedAt:binding.transitioning?startAt:Math.min(binding.contextFirstStartedAt??binding.lifecycleBoundaryAt??startAt,startAt),
            contextStartFloorAt:binding.contextStartFloorAt??binding.lifecycleBoundaryAt??0,
            ...(binding.contextRecoveryStartedAt===undefined&&(binding.contextEndAt!==undefined||
              binding.lifecycleBoundaryAt===undefined&&(binding.contextStartFloorAt??0)>0)?{contextRecoveryStartedAt:startAt}:{})})});
      }
    }

    if(input.host==='claude'&&input.contextStart&&(current?.epoch!==binding?.epoch||input.expectedContextRecovery||
      !!input.endpoint.modRevision&&input.boundaryStartedAt!==undefined&&
      input.boundaryStartedAt>=Math.max(binding?.contextStartFloorAt??0,binding?.contextEndAt??0))&&
      this.setting('claudeContextHold:'+peer.id))this.setSetting('claudeContextHold:'+peer.id,null);
    for(const old of this.endpoints(peer.id))if(old.active&&old.pid&&(!liveProcess(old.pid)||(old.pid===input.endpoint.pid&&old.mode===input.endpoint.mode&&old.epoch!==input.endpoint.epoch)))this.deactivate(peer.id,old.epoch);
    const oldEndpoint=this.endpoints(peer.id).find(e=>e.epoch===input.endpoint.epoch);
    const questionSupport=oldEndpoint?.questionSupport===true?true:input.endpoint.questionSupport??oldEndpoint?.questionSupport;

    const sameNative=!!input.endpoint.pid&&!!input.endpoint.procStart&&oldEndpoint?.pid===input.endpoint.pid&&oldEndpoint.procStart===input.endpoint.procStart;
    const nativePermission=input.endpoint.nativePermission??(sameNative?oldEndpoint?.nativePermission:undefined);
    const inbound=input.endpoint.nativeInbound??(sameNative?oldEndpoint?.nativeInbound:undefined);
    const inboundPermission=nativePermission?.permission??inbound?.permission??(sameNative?oldEndpoint?.nativeInbound?.permission:undefined);
    const sameModContext=sameNative&&previous?.sessionId===input.sessionId&&oldEndpoint?.bindingEpoch===current?.epoch;

    const userSurface=sameNative?oldEndpoint?.nativeSession?.userSurface??(oldEndpoint?.nativeSession?.interactive===true?'composer':undefined):undefined;
    const nativeSession={...(sameModContext?oldEndpoint?.nativeSession:{}),...input.endpoint.nativeSession,
      ...(input.endpoint.nativeSession?.userSurface===undefined&&userSurface?{userSurface}:{})};
    const nativeDecision=input.endpoint.nativeDecision??(sameNative&&previous?.sessionId===input.sessionId?oldEndpoint?.nativeDecision:undefined);
    const nativeAutoMode=input.endpoint.nativeAutoMode??(sameModContext?oldEndpoint?.nativeAutoMode:undefined);
    const nativeProfile=input.endpoint.nativeProfile??(sameModContext?oldEndpoint?.nativeProfile:undefined);
    const modVersion=input.endpoint.modVersion??(sameModContext&&(input.endpoint.modRevision===undefined||input.endpoint.modRevision===oldEndpoint?.modRevision)?oldEndpoint?.modVersion:undefined);
    const modRevision=input.endpoint.modRevision??(sameModContext&&(input.endpoint.modVersion===undefined||input.endpoint.modVersion===oldEndpoint?.modVersion)?oldEndpoint?.modRevision:undefined);
    const endpoint: Endpoint={...input.endpoint,...(current?{bindingEpoch:current.epoch}:{}),...(oldEndpoint?.native?{native:oldEndpoint.native}:{}),...(oldEndpoint?.bridge?{bridge:oldEndpoint.bridge}:{}),...(input.endpoint.native?{native:input.endpoint.native}:{}),...(input.endpoint.bridge?{bridge:input.endpoint.bridge}:{}),...(modVersion?{modVersion}:{}),...(modRevision?{modRevision}:{}),...(questionSupport!==undefined?{questionSupport}:{}),...(nativePermission?{nativePermission}:{}),...(inbound?{nativeInbound:{...inbound,...(inboundPermission?{permission:inboundPermission}:{})}}:{}),peerId:peer.id,seenAt:Date.now(),active:true};
    if(nativeSession&&Object.keys(nativeSession).length)endpoint.nativeSession=nativeSession;
    const sameRuntimeContext=!!(endpoint.runtimeId||endpoint.pid&&endpoint.procStart)
      &&previous?.sessionId===input.sessionId&&oldEndpoint?.bindingEpoch===current?.epoch
      &&oldEndpoint?.mode===endpoint.mode&&oldEndpoint.address===endpoint.address&&oldEndpoint.pid===endpoint.pid
      &&oldEndpoint.procStart===endpoint.procStart&&oldEndpoint.runtimeId===endpoint.runtimeId;
    Object.assign(endpoint,registeredNeutralRules(input.endpoint,sameRuntimeContext?oldEndpoint:undefined,
      input.memberRulesProducer===true||input.host==='claude'&&input.endpoint.questionSupport===true));
    const observedModel=input.model===undefined?input.endpoint.imageReceiver?.model??input.endpoint.nativeProfile?.model:input.model;
    const observedAt=input.boundaryStartedAt??Date.now();
    if(observedModel!==undefined&&(!sameRuntimeContext||(oldEndpoint.modelObservation?.observedAt??0)<=observedAt))
      endpoint.modelObservation={sessionId:input.sessionId,model:observedModel||null,observedAt};
    else if(sameRuntimeContext)endpoint.modelObservation=oldEndpoint.modelObservation;
    if(sameRuntimeContext&&!endpoint.managedSessionId)endpoint.managedSessionId=oldEndpoint.managedSessionId;
    if(sameModContext){
      endpoint.mcpForm=input.endpoint.mcpForm??oldEndpoint?.mcpForm;
      endpoint.processKind=input.endpoint.processKind??oldEndpoint?.processKind;
      endpoint.roomCapability=input.endpoint.roomCapability??oldEndpoint?.roomCapability;
      endpoint.imageReceiver=input.endpoint.imageReceiver??oldEndpoint?.imageReceiver;
    }
    if(input.endpoint.mcpForm===undefined&&pendingMcpForm!==undefined)endpoint.mcpForm=pendingMcpForm;


    if(endpoint.daemon&&sameNative&&oldEndpoint?.bindingEpoch===current?.epoch)endpoint.daemon={...oldEndpoint.daemon,...endpoint.daemon};
    if(input.host==='codex'){
      const sameContext=sameNative&&previous?.sessionId===input.sessionId&&oldEndpoint?.bindingEpoch===current?.epoch;
      const legacy=sameContext&&(oldEndpoint.codexPermission??oldEndpoint.daemon),prior=sameContext?(oldEndpoint.codexPermissionObservation??(legacy?{value:legacy,source:'prior-native-registration',context:codexEvidenceContext(input.sessionId,endpoint),observedAt:oldEndpoint.seenAt}:undefined)):undefined;
      const evidence=input.endpoint.codexPermission??(input.endpoint.daemon?{sandbox:input.endpoint.daemon.sandbox,approval:input.endpoint.daemon.approval,autoReview:input.endpoint.daemon.autoReview}:{});
      Object.assign(endpoint,observeCodexPermission(endpoint,input.sessionId,evidence,'native-registration',prior));
      if(!endpoint.codexPermissionObservation){delete endpoint.codexPermission;delete endpoint.codexPermissionObservation;}
    }
    const sameHealthContext=oldEndpoint?.bindingEpoch===current?.epoch||previous?.sessionId===input.sessionId&&oldEndpoint?.nativeHealth?.turnId===endpoint.nativeHealth?.turnId;
    const previousHealth=sameNative&&sameHealthContext?oldEndpoint?.nativeHealth:undefined;
    if(!endpoint.nativeHealth||previousHealth&&previousHealth.lastEventAt>endpoint.nativeHealth.lastEventAt)endpoint.nativeHealth=previousHealth;
    if(nativeAutoMode)endpoint.nativeAutoMode=nativeAutoMode;
    if(nativeProfile)endpoint.nativeProfile=nativeProfile;
    if(nativeDecision)endpoint.nativeDecision=nativeDecision;
    const nativeBackground=input.endpoint.nativeBackground??(sameModContext?oldEndpoint?.nativeBackground:undefined);
    if(nativeBackground)endpoint.nativeBackground=nativeBackground;
    if(peer.host==='codex'&&peer.kind==='subagent'&&input.state==='offline')endpoint.active=false;
    this.saveEndpoint(endpoint);
    if(input.hookContextKey){
      const key='hookContext:'+input.hookContextKey,prior=this.setting<string>(key);
      if(input.host!=='codex'||!['root','fork'].includes(peer.kind)||!current?.active||current.transitioning||current.sessionId!==input.sessionId||!hookContextMatches(input.hookContextKey,input.sessionId,current)||prior!==undefined&&prior!==input.sessionId)this.warnHookContext(input.hookContextKey,input.sessionId,'registration',prior!==undefined&&prior!==input.sessionId?'mismatch':'invalid_key',peer.id);
      else if(prior===undefined)this.setSetting(key,input.sessionId);
    }
    if(!previous)this.event('peer.registered',{peerId:peer.id,host:peer.host,name:peer.name});
    if(input.replyContract===1)this.adoptReplyContract(peer.id,'mcp');
    return peer;
  }
  rotateContext(peerId:string,before:{sessionId:string;epoch:string},reason:ContextChangeReason,options:{continuation?:true}={}):void{
    this.peer(peerId);const current=this.bindings.current(peerId);if(!current)throw new BridgeError('context_changed','上下文接续缺少当前租约。');
    const pair=this.pairFor(peerId),room=this.roomLedger?.roomFor(peerId),roomId=room?.id??pair?.id;
    const member=room&&this.roomLedger?.membership(room.id,peerId);
    const messages=member?this.roomLedger!.contextDeliveries(member.id,room?.kind==='pair'):
      pair?this.messagesFor(pair.id).filter(m=>m.to===peerId):[];
    const idOf=(m:(typeof messages)[number])=>'id'in m?m.id:m.messageId;
    const unanswered=messages.filter(m=>['runtimeQueued','contextObserved','held'].includes(m.state)).map(idOf);
    const uncertain=messages.filter(m=>['sending','unknown'].includes(m.state)).map(idOf);
    const rotation:ContextRotation={id:randomUUID(),peerId,...(roomId?{pairId:roomId}:{}),oldSessionId:before.sessionId,sessionId:current.sessionId,oldEpoch:before.epoch,epoch:current.epoch,reason,...(options.continuation?{continuation:true}:{}),at:Date.now(),unanswered:pair?unanswered:unanswered.slice(-8),uncertain:pair?uncertain:uncertain.slice(-8)};
    for(const message of messages)if(message.state==='sending'){
      if('id'in message)this.transition(message.id,'unknown','目标对话切换，传输结果待核对');
      else this.roomLedger!.transition(message,'unknown',{evidence:'目标对话切换，传输结果待核对',expected:message});
    }
    this.selections.invalidate(peerId);this.applyRotation?.(rotation);this.event('context.rotated',rotation);
    if(!rotation.continuation&&room&&this.roomLedger){
      const put=statement(this.db,'INSERT INTO context_notices(id,pair_id,recipient,recipient_membership_id,data) VALUES(?,?,?,?,?)'),data=JSON.stringify(rotation);
      for(const recipient of this.roomLedger.members(room.id))if(recipient.peerId!==peerId)put.run(rotation.id,room.id,recipient.peerId,recipient.id,data);
    }else if(!rotation.continuation&&pair)statement(this.db,'INSERT INTO context_notices(id,pair_id,recipient,data) VALUES(?,?,?,?)').run(rotation.id,pair.id,partnerOf(pair,peerId),JSON.stringify(rotation));
    if(this.onRotation)this.afterCommit('context_rotated',()=>this.onRotation?.(rotation));
  }
  saveEndpoint(endpoint: Endpoint): void { statement(this.db,'INSERT INTO endpoints(peer_id,epoch,data) VALUES(?,?,?) ON CONFLICT(peer_id,epoch) DO UPDATE SET data=excluded.data').run(endpoint.peerId,endpoint.epoch,JSON.stringify(endpoint)); }
  observeRuntimeModel(peer:Peer,model:string|null|undefined,observedAt?:number):boolean{
    if(model===undefined||!peer.sessionId)return false;
    const endpoint=this.endpoint(peer.id),previous=endpoint?.modelObservation;
    if(!endpoint)return false;
    if(previous?.sessionId===peer.sessionId){

      if(observedAt!==undefined&&(previous.observedAt??0)>observedAt)return false;
      if(previous.model===(model||null)&&(observedAt===undefined||previous.observedAt===observedAt))return true;
    }
    this.saveEndpoint({...endpoint,modelObservation:{sessionId:peer.sessionId,model:model||null,observedAt:observedAt??Date.now()}});
    return true;
  }
  private readEndpoints(rows:Row[]):Endpoint[]{return rows.flatMap(row=>{
    const endpoint=this.decode<Endpoint>('endpoint',row.peer_id+':'+row.epoch,String(row.data));return endpoint?[endpoint]:[];
  });}
  endpoints(peerId?: string): Endpoint[] {
    return this.readEndpoints(peerId?statement(this.db,'SELECT * FROM endpoints WHERE peer_id=?').all(peerId):statement(this.db,'SELECT * FROM endpoints').all());
  }
  activeEndpoints(peerId?:string):Endpoint[]{
    const sql='SELECT * FROM endpoints WHERE '+endpointMayBeActive;

    const rows=peerId?statement(this.db,sql+' AND peer_id=? ORDER BY epoch').all(peerId):statement(this.db,sql+' ORDER BY +rowid').all();
    return this.readEndpoints(rows).filter(endpoint=>endpoint.active);
  }
  endpoint(peerId: string): Endpoint | undefined {
    const active=this.activeEndpoints(peerId);
    if(this.bindings.current(peerId)&&this.peer(peerId).owner==='user'){
      const foreground=active.filter(e=>e.mode!=='app-server');
      if(foreground.length>1)throw new BridgeError('ambiguous_endpoint','同一窗口有多个存活端点，请重新加载插件。');
      if(foreground.length)return foreground[0];
      return undefined;
    }
    const direct=active.filter(e=>e.mode!=='embedded');
    const candidates=direct.length?direct:active;
    if(candidates.length>1)throw new BridgeError('ambiguous_endpoint','同一会话有多个存活端点，请先明确选择。');
    return candidates[0];
  }
  deactivate(peerId: string, epoch?: string): void { for(const ep of this.activeEndpoints(peerId))if(!epoch||ep.epoch===epoch)this.saveEndpoint({...ep,active:false}); }
  placeholder(host: Host, cwd: string, name=legacyManagedPeerName(host)): Peer { return this.savePeer({id:randomUUID(),host,sessionId:null,cwd,name,kind:'root',parentId:null,owner:'nxbridge',state:'starting',permission:'unknown',updatedAt:Date.now()}); }
  adopt(id: string, input: RegisterInput, provisionalId?:string,options:{continuation?:true}={}): Peer {
    return this.transaction(()=>{
      const target=this.peer(id);
      this.assertAcquirable(id);
      if(target.host!==input.host)throw new BridgeError('invalid_adoption','接续成员的宿主不一致。');
      const window=registrationWindow(input),binding=window&&this.bindings.get(windowKey(window));
      const existing=provisionalId?this.peer(provisionalId):binding?.active?this.peer(binding.peerId):this.peersForSession(input.host,input.sessionId).find(p=>p.id!==id&&!this.bindings.current(p.id)&&this.endpoints(p.id).some(e=>e.epoch===input.endpoint.epoch&&e.address===input.endpoint.address));
      if(existing && existing.id!==id){
        this.assertAcquirable(existing.id);
        const sameNative=window?this.endpoints(existing.id).some(e=>e.pid===window.pid&&e.procStart===window.procStart&&e.configHome&&windowKey({...window,configHome:e.configHome})===windowKey(window)):input.endpoint.mode==='app-server'&&input.endpoint.pid&&input.endpoint.procStart&&input.endpoint.configHome&&!this.bindings.current(existing.id)&&existing.sessionId===input.sessionId&&this.endpoints(existing.id).some(e=>e.mode==='app-server'&&e.address===input.endpoint.address&&e.epoch===input.endpoint.epoch&&e.pid===input.endpoint.pid&&e.procStart===input.endpoint.procStart&&e.configHome&&sameDirectory(e.configHome,input.endpoint.configHome!));
        if(provisionalId&&(existing.host!==input.host||!sameNative))throw new BridgeError('context_changed','临时成员不属于本次核验的原生窗口。');
        if(this.hasPairHistory(existing.id))throw new BridgeError('peer_already_paired','恢复发现的会话已参与其他配对，不能收养。');

        for(const old of this.bindings.all())if(old.peerId===id&&old.active&&old.key!==binding?.key)this.bindings.save({...old,active:false});
        this.selections.rebind(existing.id,id,options.continuation?{sessionId:input.sessionId,epoch:binding?.epoch,cooperation:this.cooperationFor(id)}:undefined);
        if(binding?.sessionId===input.sessionId)this.mediaLedger?.rebindOrigin(existing.id,id,input.sessionId,binding.epoch);
        for(const endpoint of this.endpoints(existing.id))this.saveEndpoint({...endpoint,peerId:id});
        for(const current of this.bindings.all())if(current.peerId===existing.id)this.bindings.save({...current,peerId:id});
        statement(this.db,'UPDATE session_lineage SET peer_id=? WHERE peer_id=?').run(id,existing.id);
        for(const child of this.peers())if(child.rootPeerId===existing.id)this.updatePeer(child.id,{rootPeerId:id});
        forgetPeerRecovery(this.db,existing.id,id);
        statement(this.db,'DELETE FROM endpoints WHERE peer_id=?').run(existing.id);

        const retainedMedia=this.mediaLedger&&statement(this.db,'SELECT 1 FROM image_assets WHERE origin_peer_id=? LIMIT 1').get(existing.id);
        if(retainedMedia)this.updatePeer(existing.id,{state:'offline',sessionId:null});
        else statement(this.db,'DELETE FROM peers WHERE id=?').run(existing.id);
        if(window){const key='pendingCodex:'+windowKey(window),pending=this.setting<Record<string,unknown>>(key);if(pending)this.setSetting(key,{...pending,peerId:id,confirmed:true});}
      }

      if(target.state==='starting'||target.state==='offline')this.updatePeer(id,{state:'ready'});
      return this.registerContext(input,undefined,id);
    });
  }
  pairs():Pair[]{return statement(this.db,'SELECT * FROM pairs WHERE archived=0 ORDER BY created_at,rowid').all().map(pairFrom);}
  pairHistory(peerId:string):Pair[]{return statement(this.db,'SELECT * FROM pairs WHERE claude=? OR codex=? ORDER BY created_at DESC,rowid DESC').all(peerId,peerId).map(pairFrom);}
  pairById(id:string):Pair|undefined{const r=statement(this.db,'SELECT * FROM pairs WHERE id=?').get(id);return r?pairFrom(r):undefined;}
  pairFor(peerId:string):Pair|undefined{const r=statement(this.db,'SELECT * FROM pairs WHERE archived=0 AND (claude=? OR codex=?)').get(peerId,peerId);return r?pairFrom(r):undefined;}
  hasPairHistory(peerId:string):boolean{return this.roomLedger?.hasHistory(peerId)??!!statement(this.db,'SELECT 1 FROM pairs WHERE claude=? OR codex=? LIMIT 1').get(peerId,peerId);}
  currentPair(selector?:string): Pair | undefined {
    if(selector)return this.pairFor(selector)??this.pairs().find(p=>p.id===selector);
    const pairs=this.pairs();if(pairs.length>1)throw new BridgeError('pair_selector_required','有多组配对，请明确指定配对或窗口。');return pairs[0];
  }
  pair(claude: string,codex: string,replace=false): Pair {
    return this.transaction(()=>{
      const c=this.peer(claude),x=this.peer(codex);
      if(c.host!=='claude'||x.host!=='codex'||!['root','fork'].includes(c.kind)||!['root','fork'].includes(x.kind))throw new BridgeError('invalid_pair','只能配对 Claude 与 Codex 的独立主会话。');
      if([claude,codex].some(id=>this.cooperationFor(id)?.kind==='room'))throw new BridgeError('pair_exists','所选窗口已在房间中，请先在房间里调整成员。');
      const old=[...new Map([this.pairFor(claude),this.pairFor(codex)].filter((p):p is Pair=>!!p).map(p=>[p.id,p])).values()];
      if(old.length===1&&old[0]!.claude===claude&&old[0]!.codex===codex)return old[0]!;
      this.assertAcquirable(claude);
      if(old.length&&!replace)throw new BridgeError('pair_exists','所选窗口已有搭档；替换必须由人显式指定 --replace。');
      for(const p of old)this.archivePair(p.id);
      const pair:Pair={id:randomUUID(),claude,codex,paused:false,archived:false,createdAt:Date.now()};
      if(this.roomLedger)this.roomLedger.create([claude,codex],{id:pair.id,kind:'pair',now:pair.createdAt});
      else statement(this.db,'INSERT INTO pairs(id,claude,codex,created_at) VALUES(?,?,?,?)').run(pair.id,claude,codex,pair.createdAt);
      const members=pairMemberIds(pair);
      for(const id of members)this.setSetting(pairLossKey(id),null);
      this.selections.invalidate(claude);this.selections.invalidate(codex);
      this.event('pair.created',pair,members);return pair;
    });
  }
  setPaused(paused: boolean,selector?:string): void {
    const pair=this.currentPair(selector);if(!pair)throw new BridgeError('unpaired','当前没有配对。');
    if(this.roomLedger)this.roomLedger.setPaused(pair.id,paused);
    else statement(this.db,'UPDATE pairs SET paused=? WHERE id=?').run(Number(paused),pair.id);
    this.event(paused?'pair.paused':'pair.resumed',{pairId:pair.id},pairMemberIds(pair));
  }
  private archivePair(id:string):void{
    if(this.roomLedger)this.roomLedger.archive(id);
    else statement(this.db,'UPDATE pairs SET archived=1,archived_at=? WHERE id=?').run(Date.now(),id);
  }
  archiveRoomsForCleanup():void{
    for(const pair of this.pairs())this.unpair(pair.id);
    if(this.roomLedger)for(const room of this.roomLedger.list())this.roomLedger.archive(room.id);
  }
  unpair(selector?:string,cause?:PairLossCause): Pair | undefined { return this.transaction(()=>{const pair=this.currentPair(selector);if(pair&&cause&&pairMemberIds(pair).some(id=>this.peer(id).enabled===false))return pair;if(pair){this.archivePair(pair.id);if(cause)recordPairLoss(this,pair,cause);else for(const id of pairMemberIds(pair)){this.setSetting(pairLossKey(id),null);this.setSetting('cooperationUnpaired:'+id,true);}this.event('pair.archived',{pairId:pair.id,...(cause?{cause}:{})},pairMemberIds(pair));}return pair;}); }
  restorePair(id:string):Pair{
    return this.transaction(()=>{
      const pair=this.pairById(id);if(!pair)throw new BridgeError('pair_restore_unavailable','原配对不存在。');
      if(!pair.archived)return pair;
      const members=pairMemberIds(pair);
      if(members.some(id=>this.cooperationFor(id)))throw new BridgeError('pair_exists','原成员已有其他搭档，不能恢复旧配对。');
      this.assertAcquirable(pair.claude);
      if(this.roomLedger)this.roomLedger.restore(id);
      else statement(this.db,'UPDATE pairs SET archived=0,archived_at=NULL WHERE id=?').run(id);
      for(const member of members){this.setSetting(pairLossKey(member),null);this.selections.invalidate(member);}
      this.event('pair.restored',{pairId:id},members);return{...pair,archived:false};
    });
  }
  claudeRetirement(id:string){
    return this.setting<Record<string,RetirementRecord>>(processRetirementsKey)?.[id]?.claudeNative;
  }
  private assertAcquirable(id:string):void{
    if(this.claudeRetirement(id))throw new BridgeError('peer_releasing','Claude 原生后台仍在退役，等待核验原会话后再接续。');
  }
  candidateWindows(host:Host,cwd:string):Peer[]{
    return this.peers().filter(peer=>peer.enabled!==false&&peer.host===host&&peer.state!=='offline'&&
      ['root','fork'].includes(peer.kind)&&!this.cooperationFor(peer.id)&&!this.claudeRetirement(peer.id)&&
      sameDirectory(peer.cwd,cwd)&&(peer.sessionId||this.endpoint(peer.id)?.pendingContext));
  }
  candidates(host:Host,cwd:string):Peer[]{
    return this.candidateWindows(host,cwd).filter(peer=>['ready','busy','needsHuman','paused'].includes(peer.state)&&
      !this.bindings.current(peer.id)?.transitioning);
  }
  endContext(actor:Actor,reason:ContextChangeReason='unknown'):boolean{return this.transaction(()=>{
    const peer=this.resolve(actor),binding=peer&&this.bindings.current(peer.id);
    if(!peer||peer.sessionId!==actor.sessionId)return false;

    if(peer.host==='claude'&&binding&&!actor.binding)return false;
    return this.stageContextEnd(peer,binding,reason);
  });}

  endBoundContext(expected:SessionBinding,reason:ContextChangeReason,startedAt:number,options:{preserveQuestions?:true}={}):boolean{return this.transaction(()=>{
    const binding=this.bindings.get(expected.key);
    if(!binding?.active||binding.epoch!==expected.epoch||binding.sessionId!==expected.sessionId)return false;
    const peer=this.getPeer(binding.peerId);
    if(!peer||peer.sessionId!==binding.sessionId)return false;
    const boundary=binding.contextFirstStartedAt??binding.lifecycleBoundaryAt;
    const activated=binding.activatedAt??0;
    if(startedAt<activated||boundary!==undefined&&(startedAt<boundary||startedAt===boundary&&!binding.transitioning))return false;
    if(binding.transitioning){
      if(reason!=='unknown'&&(!binding.transitionReason||binding.transitionReason==='unknown'))this.bindings.save({...binding,transitionReason:reason});
      return false;
    }
    return this.stageContextEnd(peer,binding,reason,startedAt,options.preserveQuestions);
  });}
  private stageContextEnd(peer:Peer,binding:SessionBinding|undefined,reason:ContextChangeReason,startedAt=Date.now(),preserveQuestions=false):boolean{
    if(binding){
      const now=Date.now(),endedAt=Math.min(startedAt,now);
      this.bindings.save({...binding,transitioning:true,transitionReason:reason!=='unknown'?reason:binding.transitionReason??reason,observedAt:now,
        ...(binding.host==='claude'?{lifecycleBoundaryAt:endedAt,contextStartFloorAt:endedAt,contextEndAt:endedAt,
          contextFirstStartedAt:undefined,contextRecoveryStartedAt:undefined}:{})});
    }
    this.selections.invalidate(peer.id);if(!preserveQuestions)this.applyContextEnd?.(peer.id);
    if(this.onContextEnd)this.afterCommit('context_ended',()=>this.onContextEnd?.(peer.id));
    return true;
  }
  private activeContextNoticeFilter(peerId:string):{sql:string;id:string}|undefined{
    if(!this.roomLedger)return{sql:'recipient=?',id:peerId};
    const room=this.roomLedger.roomFor(peerId),member=room&&this.roomLedger.membership(room.id,peerId);
    return member?{sql:'recipient_membership_id=?',id:member.id}:undefined;
  }
  contextNotices(peerId:string):ContextRotation[]{
    const route=this.activeContextNoticeFilter(peerId),roomId=this.roomLedger?.roomFor(peerId)?.id??this.pairFor(peerId)?.id;
    return route&&roomId?statement(this.db,'SELECT id,data FROM context_notices WHERE '+route.sql+' AND pair_id=? AND acknowledged=0 ORDER BY rowid').all(route.id,roomId)
      .flatMap(row=>{const notice=this.decode<ContextRotation>('context_notice',String(row.id),String(row.data));return notice?[notice]:[];}):[];
  }
  acknowledgeContextNotice(peerId:string,id:string):void{
    const route=this.activeContextNoticeFilter(peerId);
    if(route)statement(this.db,'UPDATE context_notices SET acknowledged=1 WHERE id=? AND '+route.sql).run(id,route.id);
  }
  admitContextNotice(peerId:string,id:string):boolean{

    const route=this.activeContextNoticeFilter(peerId);
    const changed=!!route&&statement(this.db,'UPDATE context_notices SET acknowledged=2 WHERE id=? AND '+route.sql+' AND acknowledged=0').run(id,route.id).changes>0;
    if(changed)this.event('context.notice.admitted',{noticeId:id,peerId,state:'unknown'});return changed;
  }

  accept(pair: Pair, sender: Peer, content: string|MessageContent, callId: string, inReplyTo?: string, via?: string,replySource:'explicit'|'auto'='explicit',replyExpected=false,attachments:readonly RoomAttachment[]=[],routing?:{broadcast?:boolean;requestKey?:string;intent?:'progress';resolves?:readonly string[];replyPolicy?:'named'}): Message {
    const body=legacyMessageText(content);
    return this.transaction(()=>{
      const previous=statement(this.db,'SELECT '+messageFields+' FROM messages WHERE sender=? AND call_id=?').get(sender.id,callId);
      if(previous){const m=messageFrom(previous),record=this.roomLedger?.message(m.id),saved=record?.attachments??[];
        const sameReply=m.inReplyTo===(inReplyTo??null)||!!m.inReplyTo&&!!inReplyTo&&MESSAGE_ID_PREFIX_RE.test(inReplyTo)&&m.inReplyTo.startsWith(inReplyTo)&&
          (inReplyTo.length>=SHORT_MESSAGE_ID_MIN||this.pairMessageIdsStartingWith([pair.id],sender.id,inReplyTo,2).length===1);
        if(m.pairId!==pair.id||m.body!==body||!sameReply||!!m.replyExpected!==replyExpected
          ||record?.intent==='operator'||record?.intent==='close'
          ||saved.length!==attachments.length||saved.some((attachment,index)=>attachment.ref!==attachments[index]?.ref))throw new BridgeError('idempotency_conflict','同一次工具调用不能改变配对、消息正文、图片或回复约定。');
        if(record)this.roomLedger!.retry(pair.id,record.senderMembershipId,sender.id,callId,'',routing?.requestKey,true);
        return m;
      }
      validateMessageText(body,attachments.length>0);
      const to=resolveRoomRecipient(pairMemberIds(pair),sender.id);
      if(!to)throw new BridgeError('unpaired','当前会话不是已配对成员。');
      if(this.pairFor(sender.id)?.id!==pair.id)throw new BridgeError('unpaired','原配对已解除，不能向旧搭档发送。');
      if(inReplyTo){
        let original=this.getMessage(inReplyTo);
        if(!original&&MESSAGE_ID_PREFIX_RE.test(inReplyTo)){
          const matched=this.pairMessageIdsStartingWith([pair.id],sender.id,inReplyTo,6);
          if(matched.length>1){
            const floor=Math.max(SHORT_MESSAGE_ID_MIN,inReplyTo.length+1);
            const base=minimalDisambiguatingPrefixes(matched,floor);
            const verified=matched.map((id,index)=>{
              for(let len=Math.max(floor,base[index]!.length);len<id.length;len++){
                if(this.pairMessageIdsStartingWith([pair.id],sender.id,id.slice(0,len),2).length<=1)return id.slice(0,len);
              }
              return id;
            });
            throw ambiguousMessageError('ambiguous_reply',inReplyTo,[...new Set(verified)]);
          }
          if(matched.length===1)original=this.getMessage(matched[0]!);
        }
        if(!original||original.pairId!==pair.id||original.from!==to||original.to!==sender.id)throw new BridgeError('invalid_reply','回复关联必须指向当前搭档发来的消息。');
        inReplyTo=original.id;
      }
      const now=Date.now();
      let id:string;
      if(this.roomLedger){
        id=this.roomLedger.accept({roomId:pair.id,senderId:sender.id,body,callId,inReplyTo,via,replySource,attachments,...routing,contentType:attachments.length?'text_images':'text',addressees:[{peerId:to,replyRequired:replyExpected}],
          expectedRevision:this.roomLedger.room(pair.id)!.revision},now).message.id;
      }else{
        if(attachments.length)throw new BridgeError('image_capture_unavailable','当前旧版账本不支持图片附件。');
        id=randomUUID();
        statement(this.db,'INSERT INTO messages(id,pair_id,sender,recipient,body,in_reply_to,via,call_id,state,created_at,updated_at,reply_expected) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,pair.id,sender.id,to,body,inReplyTo??null,via??null,callId,'accepted',now,now,replyExpected?1:0);
        if(inReplyTo)statement(this.db,'UPDATE messages SET reply_source=? WHERE id=?').run(replySource,id);
      }
      if(inReplyTo&&!this.roomLedger&&replySource==='explicit'&&!via){
        const original=this.message(inReplyTo);
        if(original.state==='runtimeQueued'||original.state==='contextObserved')
          this.transition(inReplyTo,'responded',original.evidence??undefined,original.error??undefined);
      }
      this.event('message.accepted',{messageId:id,pairId:pair.id,from:sender.id,to},[sender.id,to]);return this.message(id);
    });
  }
  getMessage(id: string): Message|undefined {const row=statement(this.db,'SELECT '+messageFields+' FROM messages WHERE id=?').get(id);return row?messageFrom(row):undefined;}
  message(id: string): Message {const message=this.getMessage(id);if(!message)throw new BridgeError('message_missing','消息不存在。');return message;}
  pairMessageIdsStartingWith(pairIds:readonly string[],peerId:string,prefix:string,limit=6):string[]{
    if(!pairIds.length||!prefix)return[];
    return statement(this.db,'SELECT id FROM messages WHERE pair_id IN (SELECT value FROM json_each(?)) AND (sender=? OR recipient=?) AND substr(id,1,length(?))=? ORDER BY created_at DESC,id DESC LIMIT ?')
      .all(JSON.stringify(pairIds),peerId,peerId,prefix,prefix,limit).map(row=>row.id as string);
  }
  pairMessageIdPageStartingWith(pairIds:readonly string[],peerId:string,prefix:string,cursor:{createdAt:number;id:string}|undefined,limit:number):{id:string;createdAt:number}[]{
    if(!pairIds.length||!prefix)return[];
    const rows=cursor===undefined
      ?statement(this.db,'SELECT id,created_at FROM messages WHERE pair_id IN (SELECT value FROM json_each(?)) AND (sender=? OR recipient=?) AND substr(id,1,length(?))=? ORDER BY created_at DESC,id DESC LIMIT ?')
        .all(JSON.stringify(pairIds),peerId,peerId,prefix,prefix,limit)
      :statement(this.db,'SELECT id,created_at FROM messages WHERE pair_id IN (SELECT value FROM json_each(?)) AND (sender=? OR recipient=?) AND substr(id,1,length(?))=? AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT ?')
        .all(JSON.stringify(pairIds),peerId,peerId,prefix,prefix,cursor.createdAt,cursor.createdAt,cursor.id,limit);
    return rows.map(row=>({id:row.id as string,createdAt:Number(row.created_at)}));
  }
  messageByCall(sender:string,callId:string):Message|undefined{const r=statement(this.db,'SELECT '+messageFields+' FROM messages WHERE sender=? AND call_id=?').get(sender,callId);return r?messageFrom(r):undefined;}
  messages(limit=100): Message[] {return statement(this.db,'SELECT '+messageFields+' FROM messages ORDER BY rowid DESC LIMIT ?').all(limit).map(messageFrom).reverse();}
  messagesFor(pairId:string):Message[]{
    const sql=this.roomLedger?'SELECT '+pairRoomMessageColumns+',CAST(m.body AS BLOB) AS body FROM room_messages m'+
      ' CROSS JOIN message_recipients d ON d.message_id=m.id'+pairRoomFilter+' WHERE m.room_id=? ORDER BY m.accepted_order':
      'SELECT '+messageFields+' FROM messages WHERE pair_id=? ORDER BY rowid';
    return statement(this.db,sql).all(pairId).map(messageFrom);
  }
  recoveryMessageIds(pairId:string,peerId:string,since=0):string[]{

    return this.sinceLastSendRows(pairId,peerId,since,'id').map(row=>row.id as string);
  }
  seenSinceLastSendFacts(pairId:string,peerId:string,since=0):MessageFacts[]{
    const contract=this.setting<{at:number;boundary:string[]}>('replyContract:'+peerId);if(!contract)return[];
    return this.sinceLastSendRows(pairId,peerId,Math.max(since,contract.at),factColumns,contract).map(factsFrom);
  }
  private sinceLastSendRows(pairId:string,peerId:string,since:number,columns:string,contract?:{at:number;boundary:string[]}):Row[]{
    const boundary=contract?' AND NOT(updated_at=? AND id IN (SELECT value FROM json_each(?)))':'';
    return statement(this.db,'SELECT '+columns+" FROM messages WHERE pair_id=? AND recipient=? AND state='contextObserved' AND updated_at>=? AND rowid>COALESCE((SELECT rowid FROM messages WHERE pair_id=? AND sender=? ORDER BY rowid DESC LIMIT 1),0)"+boundary+' ORDER BY rowid DESC LIMIT 3').all(pairId,peerId,since,pairId,peerId,...(contract?[contract.at,JSON.stringify(contract.boundary)]:[]));
  }
  expectedReplyFacts(pairId:string,peerId:string,since=0,limit=3):MessageFacts[]{
    const contract=this.setting<{at:number;boundary:string[]}>('replyContract:'+peerId);if(!contract)return[];
    return expectedReplyRows(this.db,pairId,peerId,since,contract,limit).map(factsFrom);
  }
  deliveryIssueFacts(pairId:string,recipient:string):MessageFacts[]{
    const member=this.cooperationFor(recipient);

    if(member?.id===pairId&&member.kind==='room'&&member.membershipId)return statement(this.db,
      'SELECT '+pairRoomMessageColumns+roomDeliverySource+
      " WHERE d.membership_id=? AND (d.eligibility='ready' AND d.state IN ('accepted','sending','runtimeQueued','held') OR "+
      "d.state IN ('unknown','refused','expired') AND m.accepted_order>COALESCE((SELECT MAX(history.accepted_order) FROM message_recipients seen JOIN room_messages history ON history.id=seen.message_id WHERE seen.membership_id=? AND seen.state IN ('contextObserved','responded')),0))"+
      ' ORDER BY m.accepted_order').all(member.membershipId,member.membershipId).map(factsFrom);
    return deliveryIssueRows(this.db,pairId,recipient).map(factsFrom);
  }
  recycleDeliveryFacts(pairId:string,recipient:string):MessageFacts[]{
    const member=this.cooperationFor(recipient);
    if(member?.id!==pairId)return [];
    if(member.kind==='room'&&member.membershipId)return statement(this.db,
      'SELECT '+pairRoomMessageColumns+roomDeliverySource+
      " WHERE d.membership_id=? AND (d.eligibility='ready' OR d.state IN ('sending','runtimeQueued','unknown')) AND d.state IN ('accepted','held','sending','runtimeQueued','unknown') ORDER BY m.accepted_order"
    ).all(member.membershipId).map(factsFrom);
    return statement(this.db,'SELECT '+factColumns+" FROM messages WHERE pair_id=? AND recipient=? AND state IN ('accepted','held','sending','runtimeQueued','unknown') ORDER BY rowid").all(pairId,recipient).map(factsFrom);
  }
  lastMessageFacts(pairId:string,sender:string):MessageFacts|undefined{const row=statement(this.db,'SELECT '+factColumns+' FROM messages WHERE pair_id=? AND sender=? ORDER BY rowid DESC LIMIT 1').get(pairId,sender);return row?factsFrom(row):undefined;}
  hasQueuedMessages(pairId:string,recipient:string):boolean{return!!statement(this.db,"SELECT 1 FROM messages WHERE pair_id=? AND recipient=? AND state IN ('accepted','sending','runtimeQueued') LIMIT 1").get(pairId,recipient);}
  adoptReplyContract(peerId:string,source:'mcp'|'mod'):void{
    this.transaction(()=>{
      const key='replyContract:'+peerId;if(this.setting(key))return;
      this.peer(peerId);const at=Date.now();

      const boundary=statement(this.db,"SELECT id FROM messages WHERE recipient=? AND state='contextObserved' AND updated_at=?").all(peerId,at).map(row=>row.id as string);
      this.setSetting(key,{at,boundary,source});this.event('reply.contract.loaded',{peerId,at,source});
    });
  }
  seenUnanswered(pairId:string,peerId:string,since=0):Message[]{
    return this.unansweredRows(pairId,peerId,since,true).map(messageFrom);
  }
  seenUnansweredFacts(pairId:string,peerId:string,since=0):MessageFacts[]{return this.unansweredRows(pairId,peerId,since,false).map(factsFrom);}
  private unansweredRows(pairId:string,peerId:string,since:number,body:boolean):Row[]{
    const contract=this.setting<{at:number;boundary:string[]}>('replyContract:'+peerId);if(!contract)return[];
    const boundary=new Set(contract.boundary);
    return statement(this.db,'SELECT '+(body?messageFields:factColumns)+" FROM messages WHERE pair_id=? AND recipient=? AND state='contextObserved' AND updated_at>=? ORDER BY rowid").all(pairId,peerId,Math.max(since,contract.at)).filter(row=>row.updated_at!==contract.at||!boundary.has(row.id as string));
  }
  referenceCandidates(peerId:string,pairId?:string,membershipId?:string):{kind:'msg'|'agent';id:string;text:string}[]{
    const selector=this.roomLedger?{table:'room_messages',key:'room_id'}:{table:'messages',key:'pair_id'};
    const visibility=this.roomLedger&&membershipId
      ?" AND (m.sender_membership_id=? OR EXISTS(SELECT 1 FROM message_recipients d WHERE d.message_id=m.id AND d.membership_id=? AND d.eligibility='ready'))"
      :'';
    const messages=pairId?statement(this.db,`SELECT m.id,CAST(CASE WHEN s.key IS NULL THEN m.body ELSE json_extract(s.value,'$') END AS BLOB) AS text
      FROM ${selector.table} m LEFT JOIN settings s ON s.key='ref:message:'||m.id
      WHERE m.${selector.key}=?${visibility} AND CASE WHEN s.key IS NULL THEN m.snapshot_required=0 WHEN json_valid(s.value) THEN json_type(s.value,'$')='text' END
      ORDER BY m.rowid DESC LIMIT 128`).all(pairId,...(visibility?[membershipId!,membershipId!]:[])):[];
    const range=familyRange('ref:agent:'+peerId),prefix=range[0],agents=statement(this.db,'SELECT key,value FROM settings WHERE key>=? AND key<? ORDER BY updated_at DESC,rowid DESC LIMIT 128').all(...range);
    return[...messages.map(r=>({kind:'msg' as const,id:r.id as string,text:sqliteText(r.text)})),...agents.flatMap(r=>{const id=String(r.key).slice(prefix.length),text=this.decode<unknown>('agent_reference',String(r.key),String(r.value));return typeof text==='string'?[{kind:'agent' as const,id,text}]:[];})];
  }
  deliveryCounts(pairId:string,senderId:string):DeliveryCounts{
    const counts=emptyDeliveryCounts(),rows=this.roomLedger?
      statement(this.db,'SELECT d.state,count(*) AS count'+pairRoomDispatchSource+
        ' WHERE d.room_id=? AND m.sender_id=? AND d.state IN ('+unsettledParameters+') GROUP BY d.state')
        .all(pairId,senderId,...unsettledStates):
      statement(this.db,'SELECT state,count(*) AS count FROM messages WHERE pair_id=? AND sender=? GROUP BY state').all(pairId,senderId);
    for(const r of rows)if(Object.hasOwn(counts,r.state as string))counts[r.state as keyof DeliveryCounts]=Number(r.count);
    return counts;
  }
  oldestOutgoing(peerId:string,cutoff:number,available?:(peer:Peer)=>boolean,queuedBehindTurn?:(peer:Peer)=>boolean):OutstandingDeliveryFact|undefined{
    const scope=this.cooperationFor(peerId);
    if(!scope||scope.paused)return;
    const recipients=this.cooperationMembers(scope.id).flatMap(id=>{
      const peer=id===peerId?undefined:this.getPeer(id);
      return peer&&peer.enabled!==false&&!['paused','needsHuman'].includes(peer.state)&&available?.(peer)!==false
        ?[[id,!queuedBehindTurn?.(peer)] as const]:[];
    });
    if(!recipients.length)return;
    if(scope.membershipId)return this.roomLedger?.oldestOutgoing(scope.id,scope.membershipId,cutoff,Object.fromEntries(recipients));
    const [recipient,queueEligible]=recipients[0]!;
    const row=statement(this.db,`SELECT id,state,created_at AS createdAt FROM messages
      WHERE pair_id=? AND sender=? AND recipient=? AND (state='unknown' OR state='accepted' AND ?) AND created_at<=?
      ORDER BY created_at,rowid LIMIT 1`).get(scope.id,peerId,recipient,Number(queueEligible),cutoff) as OutstandingDeliveryFact|undefined;
    return row&&{...row};
  }
  incomingDeliveryCounts(peerId:string):DeliveryCounts{
    const member=this.cooperationFor(peerId);
    if(!member)return emptyDeliveryCounts();
    if(!member.membershipId){
      const pair=this.pairFor(peerId);
      return pair?this.deliveryCounts(pair.id,peerId===pair.claude?pair.codex:pair.claude):emptyDeliveryCounts();
    }
    const counts=emptyDeliveryCounts();
    const rows=statement(this.db,'SELECT state,count(*) AS count FROM message_recipients WHERE membership_id=? AND state IN ('+unsettledParameters+') GROUP BY state')
      .all(member.membershipId,...unsettledStates);
    for(const row of rows)counts[row.state as keyof DeliveryCounts]=Number(row.count);
    return counts;
  }
  pairPendingCount(pairId:string):number{
    return Number(statement(this.db,"SELECT count(*) AS count FROM messages WHERE pair_id=? AND state IN ('accepted','sending','runtimeQueued','held','unknown')").get(pairId)!.count);
  }
  deliveryAdmissionCounts(pairId:string,senderId:string):{held:number;expired:number;refused:number;unknown:number;latest_at?:number}{
    const counts={held:0,expired:0,refused:0,unknown:0},rows=statement(this.db,"SELECT state,count(*) AS count,max(updated_at) AS latest FROM messages WHERE pair_id=? AND sender=? AND state IN ('held','expired','refused','unknown') GROUP BY state").all(pairId,senderId);let latest:number|undefined;
    for(const row of rows){const state=row.state as keyof typeof counts;counts[state]=Number(row.count);if(state==='expired'||state==='refused')latest=Math.max(latest??0,Number(row.latest));}
    return{...counts,...(latest===undefined?{}:{latest_at:latest})};
  }
  deliveryDependencySince(pairId:string,recipientId:string):number|undefined{

    const times=[...this.deliveryIssueFacts(pairId,recipientId).filter(message=>['accepted','sending','runtimeQueued','held','unknown'].includes(message.state)).map(message=>message.createdAt),...this.expectedReplyFacts(pairId,recipientId).map(message=>message.updatedAt)];
    return times.length?Math.min(...times):undefined;
  }
  uncertain(): Message[] {return statement(this.db,'SELECT '+messageFields+" FROM messages WHERE state='unknown' ORDER BY rowid").all().map(messageFrom);}
  reconcilable(peerId?:string):{id:string;to:string}[]{
    const sql=this.roomLedger?'SELECT d.message_id AS id,d.peer_id AS recipient'+pairRoomDispatchSource+
      ' WHERE d.state IN '+RECONCILABLE_MESSAGE_STATES+(peerId?' AND d.peer_id=?':'')+' ORDER BY m.accepted_order':
      'SELECT id,recipient FROM messages WHERE state IN '+RECONCILABLE_MESSAGE_STATES+(peerId?' AND recipient=?':'')+' ORDER BY rowid';
    return statement(this.db,sql).all(...(peerId?[peerId]:[])).map(r=>({id:r.id as string,to:r.recipient as string}));
  }
  recoverEmbeddedReceipts():void{
    this.transaction(()=>{for(const row of statement(this.db,"SELECT id,sender,recipient FROM messages WHERE state='runtimeQueued' AND evidence=? AND recipient IN (SELECT id FROM peers WHERE host='codex')").all('宿主 PostToolUse 确认取件工具完成'))if(memberEnabled(this,this.peer(row.sender as string))&&memberEnabled(this,this.peer(row.recipient as string)))this.transition(row.id as string,'contextObserved','历史宿主 PostToolUse 回执确认取件输出进入上下文；修正旧版 queued 状态');});
  }
  restartUnsettled(peerId:string,absent?:ReadonlySet<string>,options:{verifiedUnknown?:ReadonlyMap<string,{attempts:number;updatedAt:number}>;checkUnknown?:boolean}={}):{id:string;state:string}|undefined{
    const member=this.cooperationFor(peerId);
    if(member?.kind==='room'&&member.membershipId)
      return this.roomRestartUnsettled(member.membershipId,options.verifiedUnknown,options.checkUnknown!==false,false,absent);
    const sql="SELECT id,state FROM messages WHERE recipient=? AND state IN ('sending','runtimeQueued','held','unknown')";
    if(!absent?.size&&!options.verifiedUnknown?.size&&options.checkUnknown!==false)return statement(this.db,sql+' LIMIT 1').get(peerId) as {id:string;state:string}|undefined;
    const rows=statement(this.db,sql.replace('SELECT id,state','SELECT id,state,attempts,updated_at')).all(peerId);
    const unsettled=rows.find(row=>{
      if(absent?.has(String(row.id))&&['unknown','runtimeQueued'].includes(String(row.state)))return false;
      if(row.state!=='unknown')return true;
      if(options.checkUnknown===false)return false;
      const proof=options.verifiedUnknown?.get(String(row.id));
      return !proof||proof.attempts!==row.attempts||proof.updatedAt!==row.updated_at;
    });
    return unsettled?{id:String(unsettled.id),state:String(unsettled.state)}:undefined;
  }
  subagentRestartUnsettled(peerId:string,options:{verifiedUnknown?:ReadonlyMap<string,{attempts:number;updatedAt:number}>;checkUnknown?:boolean}={}):{id:string;state:string}|undefined{
    return this.restartUnsettled(peerId,undefined,options)??this.pendingFacts(peerId).map(message=>({id:message.id,state:'accepted'}))[0]??
      (this.cooperationFor(peerId)?.kind==='room'?this.rooms.pendingGroupActivity(peerId,{includePaused:true}).map(({message})=>({id:message.id,state:'accepted'}))[0]:undefined);
  }
  partnerRestartUnsettled(pairId:string,recipientId:string,verifiedUnknown?:ReadonlyMap<string,{attempts:number;updatedAt:number}>,checkUnknown=true):{id:string;state:string}|undefined{
    const member=this.cooperationFor(recipientId);
    if(member?.kind==='room'&&member.id===pairId&&member.membershipId)
      return this.roomRestartUnsettled(member.membershipId,verifiedUnknown,checkUnknown,true);
    const rows=statement(this.db,"SELECT id,state,attempts,updated_at FROM messages WHERE pair_id=? AND recipient=? AND (state IN ('sending','runtimeQueued','held','unknown') OR (state='accepted' AND attempts>0))").all(pairId,recipientId);
    const unsettled=rows.find(row=>{
      if(row.state!=='unknown')return true;
      if(!checkUnknown)return false;
      const proof=verifiedUnknown?.get(String(row.id));
      return !proof||proof.attempts!==row.attempts||proof.updatedAt!==row.updated_at;
    });
    return unsettled?{id:String(unsettled.id),state:String(unsettled.state)}:undefined;
  }
  private roomRestartUnsettled(membershipId:string,verifiedUnknown:ReadonlyMap<string,{attempts:number;updatedAt:number}>|undefined,
    checkUnknown:boolean,includeClaimed:boolean,absent?:ReadonlySet<string>):{id:string;state:string}|undefined{
    const rows=statement(this.db,"SELECT message_id AS id,state,attempts,updated_at FROM message_recipients WHERE membership_id=? AND (state IN ('sending','runtimeQueued','held','unknown')"+
      (includeClaimed?" OR (state='accepted' AND attempts>0 AND eligibility='ready')":'')+')').all(membershipId);
    const unsettled=rows.find(row=>{
      if(absent?.has(String(row.id))&&['unknown','runtimeQueued'].includes(String(row.state)))return false;
      if(row.state!=='unknown')return true;
      const copy=this.rooms.delivery({messageId:String(row.id),membershipId});
      if(copy&&this.rooms.isRetiredUnknown(copy,this.getPeer(copy.peerId)?.sessionId??null))return false;
      if(!checkUnknown)return false;
      const proof=verifiedUnknown?.get(String(row.id));
      return !proof||proof.attempts!==row.attempts||proof.updatedAt!==row.updated_at;
    });
    return unsettled?{id:String(unsettled.id),state:String(unsettled.state)}:undefined;
  }
  private get pendingPairSource():string{
    return this.roomLedger?pairRoomPendingSource:legacyPendingSource;
  }
  pending(peerId?: string): Message[] {return statement(this.db,'SELECT '+joinedMessageFields+this.pendingPairSource+(peerId?' AND m.recipient=?':'')+' ORDER BY m.rowid').all(...(peerId?[peerId]:[])).map(messageFrom);}
  pendingFacts(peerId?:string):PendingMessageFacts[]{return statement(this.db,'SELECT m.id,m.pair_id,m.recipient,m.attempts'+this.pendingPairSource+(peerId?' AND m.recipient=?':'')+' ORDER BY m.rowid').all(...(peerId?[peerId]:[])).map(row=>({id:row.id as string,pairId:row.pair_id as string,to:row.recipient as string,attempts:row.attempts as number}));}
  pendingRecipients():string[]{return statement(this.db,'SELECT DISTINCT m.recipient'+this.pendingPairSource).all().map(row=>row.recipient as string);}
  firstPendingId(peerId:string):string|undefined{return statement(this.db,'SELECT m.id'+this.pendingPairSource+' AND m.recipient=? ORDER BY m.rowid LIMIT 1').get(peerId)?.id as string|undefined;}

  pendingMessage(facts:PendingMessageFacts):Message|undefined{const row=statement(this.db,'SELECT '+joinedMessageFields+this.pendingPairSource+' AND m.id=? AND m.pair_id=? AND m.recipient=? AND m.attempts=?').get(facts.id,facts.pairId,facts.to,facts.attempts);return row?messageFrom(row):undefined;}
  inboundApprovals():{message:Message;approval:NativeApproval}[]{
    const family='claudeApproval',[lower,upper]=familyRange(family);

    return statement(this.db,'SELECT '+joinedMessageFields+`,s.value AS approval FROM settings s
      CROSS JOIN messages m ON m.id=substr(s.key,?) WHERE s.key>=? AND s.key<? AND s.value<>'null'`)
      .all(lower.length+1,lower,upper).flatMap(row=>{
        const approval=this.decode<NativeApproval>('inbound_approval',String(row.id),String(row.approval));
        return approval?[{message:messageFrom(row),approval}]:[];
      });
  }
  pendingCount(peerId?:string):number{return Number(statement(this.db,'SELECT count(*) AS n'+this.pendingPairSource+(peerId?' AND m.recipient=?':'')).get(...(peerId?[peerId]:[]))!.n);}
  unsettledDeliveryFacts(pairId:string,senderId:string):{id:string;state:string}[]{return statement(this.db,"SELECT id,state FROM messages WHERE pair_id=? AND sender=? AND state IN ('accepted','sending','runtimeQueued','held','unknown') ORDER BY id").all(pairId,senderId).map(row=>({id:row.id as string,state:row.state as string}));}
  claim(id:string):boolean{
    const row=statement(this.db,'SELECT recipient FROM messages WHERE id=?').get(id);
    if(!row)throw new BridgeError('message_missing','消息不存在。');
    const peerId=row.recipient as string,binding=this.bindings.current(peerId);
    if(binding?.transitioning)return false;
    if(this.roomLedger){const delivery=this.roomLedger.deliveryFor(id,peerId);return !!delivery&&this.roomLedger.claim(delivery,binding?.epoch??null);}
    return Number(statement(this.db,"UPDATE messages SET state='sending',delivery_epoch=?,attempts=attempts+1,updated_at=? WHERE id=? AND state='accepted'").run(binding?.epoch??null,Date.now(),id).changes)===1;
  }
  retireQueuedDelivery(id:string,evidence:string):void{

    const row=statement(this.db,'SELECT sender,recipient FROM messages WHERE id=?').get(id);
    if(!row)return;
    const [table,column]=this.roomLedger?['message_recipients','message_id']:['messages','id'];
    const changed=statement(this.db,"UPDATE "+table+" SET state='unknown',evidence=?,error=NULL,updated_at=? WHERE "+column+"=? AND state='runtimeQueued'").run(evidence,Date.now(),id).changes;
    if(changed)this.event('message.state',{messageId:id,state:'unknown',evidence},[row.sender as string,row.recipient as string]);
  }
  transition(id: string,state: DeliveryState,evidence?: string,error?: string): void {
    const message=this.message(id),before=message.state;

    if(!canTransitionDelivery(before,state))return;
    const [table,column]=this.roomLedger?['message_recipients','message_id']:['messages','id'],now=Date.now();
    statement(this.db,'UPDATE '+table+' SET state=?,evidence=?,error=?,updated_at=? WHERE '+column+'=?').run(state,evidence??null,error??null,now,id);
    this.recordDeliveryTransition({...message,state,updatedAt:now,evidence:evidence??null,error:error??null});
  }
  private recordDeliveryTransition(message:Message):void{
    const {id:messageId,state,evidence,error}=message;
    this.event('message.state',{messageId,state,evidence:evidence??undefined,error:error??undefined},[message.from,message.to]);
    if(this.onDeliveryObserved&&(state==='contextObserved'||state==='responded'))
      this.afterCommit('delivery_observed',()=>this.onDeliveryObserved?.(message));
  }

  interruptedDeliverySnapshot():{pairs:readonly Pair[];sending:ReadonlyMap<string,number>}{
    const pairs=this.pairs(),sending=new Map(pairs.flatMap(pair=>[pair.codex,pair.claude].map(id=>[id,this.deliveryCounts(pair.id,id).sending] as const)));
    return{pairs,sending};
  }
  recover(): void {
    this.roomLedger?.recoverRoomDeliveries();
    for(const row of statement(this.db,"SELECT id,sender,recipient FROM messages WHERE state='sending'").all())this.faults.sync('message_recover:'+row.id,()=>this.transaction(()=>{if(memberEnabled(this,this.peer(row.sender as string))&&memberEnabled(this,this.peer(row.recipient as string)))this.transition(row.id as string,'unknown',undefined,'协调器在提交确认完成前退出，需要核对目标历史');}));
  }
}
