import {embeddedSource} from "../shared/embedded-source.js";
import { assertSqliteTransaction, observedJson, observedRows, requireSqliteTransaction, rollbackSqlite, sqliteText, statement, trackObservedWrites, withSqliteObservation } from './sql-statements.js';
import {messageFactColumns as factColumns,roomFactColumns,expectedReplyRows,deliveryIssueRows} from '../broker/delivery/delivery-facts.js';
import {RoomFormationPlans} from './room-formation-plans.js';
import {AgentReferences} from './agent-references.js';
import {unsettledBatchRows} from './room-batch-index.js';
import type { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { pairLossKey, recordPairLoss, type PairLossCause } from '../broker/pairing/pair-loss.js';
import {BridgeError,RegistrationRace} from '../shared/errors.js';
import {MESSAGE_ID_PREFIX_RE,SHORT_MESSAGE_ID_MIN,ambiguousMessageError,minimalDisambiguatingPrefixes} from '../shared/message-ids.js';
import {legacyManagedPeerName} from '../shared/host-metadata.js';
import {legacyMessageText,validateMessageText,type MessageContent} from '../shared/message-content.js';
import type {CodexNativeWorkBlocker} from '../shared/codex-native-work.js';
import {DEFAULT_RETENTION} from '../config/defaults.js';
import {codexUserWindow,pairMemberIds,partnerOf,resolveRoomRecipient,type Actor,type ContextChangeReason,type ContextRotation,type RetentionConfig,type DeliveryState,type Endpoint,type Host,type Message,type Pair,type Peer,type RegisterInput,type SessionBinding} from '../types.js';
import { pruneHistory } from './retention.js';
import {forgetRecycleFeedback,reconcileRecycleFeedback} from './recycle-feedback.js';
import {waitingQuestion,waitingQuestionSql} from './question-state.js';
import { checkPermissionRegistration, membershipRepairCandidates, permissionWritePending, reconcileMembershipEffects, renewAdoptedWindow, revokeAgyTurn, revokeWindowTransfer, windowHoldsAcquisition } from './membership-effects.js';
import {claudeLaunchObservations} from './claude-launch-facts.js';
import {registeredActivity} from './member-session.js';
import {messageIdPrefix} from './message-id-prefix.js';
import {changeModOwner,ModPulses,registerMod,type ModObservation} from './mod-observation.js';
import {sameDirectory} from '../shared/files.js';
import {registeredNeutralRules} from '../shared/member-rule-capability.js';
import {aboveClaudeTurnFloor,acceptNativeHealth,nextClaudeTurnFloor} from '../shared/claude-turn.js';
import { liveProcess,pidPresence } from '../process/process.js';
import type { PartnerQuestion } from '../integration/mcp/questions.js';
import { runtimeProfile } from '../broker/profiles/runtime-profile.js';
import {emptyDeliveryCounts,type DeliveryCounts} from '../broker/health/contracts.js';
import { initializeSchema, RECONCILABLE_MESSAGE_STATES } from './schema.js';
import {activePairRow,activePairRows,appServerCandidate,codexWindowCandidate,daemonCandidate,endpointMayBeActive,hookEndpointHome,initializeRoomSchema,ledgerVersion,pairRoomDispatchSource,pairRoomMessageColumns,patrolCandidate,patrolState,pendingContextCandidate,repairRoomSchema,runtimeAddress,uncertainEndpointPeer,uncertainPeerId,uncertainPeerSession} from './schema-rooms.js';
import {ROOM_SCHEMA_VERSION} from '../shared/room-schema-version.js';
import {canTransitionDelivery,RoomLedger,type OutstandingDeliveryFact} from './rooms.js';
import {pastDeliveryJoin,visibleDelivery} from './room-past-delivery.js';
import {MediaLedger} from './media.js';
import {PASSIVE_ROOM_COPY_SQL,type CooperationMembership,type RoomAttachment,type RoomDelivery} from '../shared/room-model.js';
import {openRoomReply} from './room-reply-facts.js';
import { claudeRecoveryBoundary, claudeRecoveryWorkChanged, hookContextMatches, registrationWindow, SessionBindings, windowKey } from '../integration/hooks/session-bindings.js';
import { PairSelections } from '../broker/pairing/pair-selection.js';
import { memberEnabled } from '../broker/member-control.js';
import {effectReader,reconcileHealthMembership,runtimeTarget,selectActiveEndpoint,type DeliveryScope} from './effect-scope.js';
import type { NativeApproval } from '../hosts/claude/claude-inbound.js';
import { codexEvidenceContext, observeCodexPermission } from '../hosts/codex/codex-permission.js';
import { forgetPeerRecovery, repairPeerRecovery } from '../broker/recovery/peer-recovery-state.js';
import { FaultBoundary } from '../broker/fault-boundary.js';
import { deleteSetting, familyRange, retireForwardingSettings, writeSetting } from './settings.js';
import {roomBusyKey} from './room-busy.js';
import {claudeAutoKey,clearContextHold,recordManualCopyMode,resumeCurrent,revokeResumes,type ClaudeAutoFallback} from './claude-resume-state.js';
import {processRetirementsKey,type RetirementRecord} from './process-retirements.js';

type Row = Record<string, unknown>;

function registerClaudeForm(endpoint:Endpoint,previous?:Endpoint){
  const bridge=endpoint.bridge,old=previous?.bridge;
  delete endpoint.mcpFormEpoch;
  if(!bridge){endpoint.mcpForm??=previous?.mcpForm;return;}
  const same=bridge.pid===old?.pid&&bridge.procStart===old.procStart;
  if(previous?.active&&old&&!same){
    const older=/^\d+$/.test(bridge.procStart)&&/^\d+$/.test(old.procStart)?
      BigInt(bridge.procStart)<BigInt(old.procStart):
      process.platform==='darwin'&&Date.parse(bridge.procStart+' UTC')<Date.parse(old.procStart+' UTC');
    if(older&&pidPresence(old.pid)!=='dead'){
      endpoint.bridge=old;
      endpoint.mcpForm=previous.mcpForm;
      endpoint.mcpFormEpoch=previous.mcpFormEpoch;
      return;
    }
  }
  if(same)endpoint.mcpForm??=previous?.mcpForm;
  if(endpoint.mcpForm)endpoint.mcpFormEpoch=(same&&previous?.active&&previous.mcpFormEpoch)||randomUUID();
}
export type MessageFacts=Pick<Message,'id'|'pairId'|'from'|'to'|'state'|'createdAt'|'updatedAt'|'inReplyTo'|'replyExpected'>&{claudeRefusal?:true};
export type PendingMessageFacts=Pick<Message,'id'|'pairId'|'to'|'attempts'>;
interface ClaudeActivityLedger {
  watches:{refresh:{sessionId:string}}[];
  pending?:{stop?:{manual?:unknown}};
  turn?:string;
}

export function claudeTurnWindow(sessionId:string,endpoint:Endpoint){
  const native=endpoint.native??endpoint;
  if(endpoint.pendingContext||!native.pid||!native.procStart)return;
  return JSON.stringify([sessionId,native.pid,native.procStart,endpoint.bindingEpoch]);
}
export type PairClaim=Pick<RoomDelivery,'attempts'|'epoch'>&{nativeUuid?:string};
interface AcceptedRefresh {sessionId:string;membershipId:string;copies:Record<string,PairClaim&{updatedAt:number}>}
interface StoredRotation extends ContextRotation {subjectMembershipId?:string;recipientSession?:string|null;recipientEpoch?:string|null}
interface CodexResumeMismatch {sessionId:string;at:number;kind:'pair'|'room'|'past'}
interface PendingCodex {peerId:string;proposedSessionId?:string;confirmed?:boolean}
const differentProposal=(pending:PendingCodex,sessionId:string)=>!pending.confirmed&&!!pending.proposedSessionId&&pending.proposedSessionId!==sessionId;
export type PairAttempt=PairClaim&Pick<Message,'id'|'pairId'|'from'|'to'|'state'|'createdAt'|'updatedAt'>;
const attemptFields='id,pair_id AS pairId,sender AS "from",recipient AS "to",attempts,delivery_epoch AS epoch,state,created_at AS createdAt,updated_at AS updatedAt';
const factsFrom=(row:Row):MessageFacts=>({id:row.id as string,pairId:row.pair_id as string,from:row.sender as string,to:row.recipient as string,state:row.state as Message['state'],createdAt:row.created_at as number,updatedAt:row.updated_at as number,inReplyTo:(row.original_reply_to??row.in_reply_to) as string|null,replyExpected:row.reply_expected===1});
const pairFrom = (row: Row): Pair => ({ id: row.id as string, claude: row.claude as string, codex: row.codex as string, paused: !!row.paused, archived: !!row.archived, createdAt: row.created_at as number });
const messageColumns=['id','pair_id','sender','recipient','in_reply_to','original_reply_to','reply_source','reply_expected','via','call_id','state','created_at','updated_at','evidence','error','attempts'];
const bodyProjection=(prefix:string)=>messageColumns.map(column=>prefix+column).concat('CAST('+prefix+'body AS BLOB) AS body').join(',');
const messageFields=bodyProjection(''),joinedMessageFields=bodyProjection('m.');
const pairRoomFilter=" CROSS JOIN rooms r ON r.id=d.room_id AND r.kind='pair'";

const roomDeliverySource=' FROM message_recipients d CROSS JOIN room_messages m ON m.id=d.message_id';
const pairRoomPendingSource=' FROM (SELECT '+pairRoomMessageColumns+',m.body,d.eligibility'+roomDeliverySource+
  ' CROSS JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL) m'+
  " WHERE m.state='accepted' AND m.eligibility='ready' AND EXISTS"+
  ' (SELECT 1 FROM pairs p WHERE p.id=m.pair_id AND p.archived=0 AND p.paused=0)';
const legacyPendingSource=" FROM messages m JOIN pairs p ON p.id=m.pair_id AND p.archived=0 AND p.paused=0 WHERE m.state='accepted'";
const unsettledStates=Object.keys(emptyDeliveryCounts()),unsettledParameters=unsettledStates.map(()=>'?').join(',');

const messageFrom = (r: Row): Message => ({ id:r.id as string,pairId:r.pair_id as string,from:r.sender as string,to:r.recipient as string,body:sqliteText(r.body),inReplyTo:(r.original_reply_to??r.in_reply_to) as string|null,...(r.reply_source?{replySource:r.reply_source as Message['replySource']}:{}),replyExpected:r.reply_expected===1,via:r.via as string|null,callId:r.call_id as string,state:r.state as DeliveryState,createdAt:r.created_at as number,updatedAt:r.updated_at as number,evidence:r.evidence as string|null,error:r.error as string|null,attempts:r.attempts as number });

const membershipRepairBusy=(error:unknown)=>(((error as {errcode?:number})?.errcode??0)&255)===5;

const conditionRoute=(e:Endpoint)=>JSON.stringify([e.mode,e.address,e.daemon?.address,e.bindingEpoch,e.runtimeId,e.pid,e.procStart,
  e.native?.pid,e.native?.procStart,e.nativePermission?.permission,e.nativeInbound?.permission,e.nativeInbound?.policy]);
function openDatabase(filename:string):DatabaseSync{
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

  return new DatabaseSync(filename,{timeout:0,enableForeignKeyConstraints:true});
}

export class Store {
  readonly modPulses=new ModPulses(this);
  readonly faults=new FaultBoundary((type,data)=>this.event(type,data));
  private db: DatabaseSync;
  private readonly roomLedger?:RoomLedger;
  private readonly mediaLedger?:MediaLedger;
  private transactionSequence=0;
  private pendingMembershipRepair?:string[];
  private committedEffects?:{stage:string;run:()=>void}[];
  private hookContextWarnings=new Map<string,Set<string>>();
  readonly bindings: SessionBindings;
  readonly agentReferences:AgentReferences;
  readonly selections: PairSelections;
  readonly roomFormationPlans:RoomFormationPlans;
  applyRotation?: (rotation: ContextRotation) => void;
  applyPeerMerge?:(from:Peer,to:Peer)=>void;
  applyContextEnd?: (peerId:string) => void;
  onRotation?: (rotation: ContextRotation) => void;
  onContextEnd?: (peerId:string) => void;
  onCooperationChange?: (peerIds:string[]) => void;
  onConditionChange?:(peerId:string)=>void;
  onRoomAccepted?:RoomLedger['onAccepted'];
  onRoomDelivery?:RoomLedger['onDelivery'];
  onDeliveryChange?:(peerId:string)=>void;
  onModWindowChange?:(peerId:string)=>void;
  onClaudeActivity?:(peerId:string)=>void;
  windowAcquisitionError?:(peerId:string)=>BridgeError|undefined;
  acquireWindow?:(peerId:string,operation:'join'|'switch')=>boolean;
  windowIdentityChanged?:(peerId:string)=>void;
  archivedWindowConflict?:(peerId:string,sessionId:string,configHome?:string)=>boolean;
  onPeerReady?: (peer:Peer) => void;
  prepareDaemonChildRebind?:(previous:Peer,input:RegisterInput,root:SessionBinding)=>void;
  onPendingRoomExit?:(peer:Peer,roomId:string,membershipId:string)=>void;
  onDeliveryObserved?: (message:Message,effect:DeliveryScope) => void;

  static openBroker(filename:string):Store{
    const db=openDatabase(filename);
    try{

      db.exec('PRAGMA synchronous=FULL; PRAGMA cache_size=-32768; PRAGMA temp_store=MEMORY; PRAGMA journal_size_limit=4194304');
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
          (id,previous)=>this.recordDeliveryTransition(this.message(id),previous),id=>this.assertAcquirable(id),id=>this.activeDeliveryEpochs(id),
          copy=>this.expirePairClaim(copy.messageId,copy),id=>{
            const target=runtimeTarget(this,id);
            if(target&&!target.changing&&target.peer.enabled!==false&&target.peer.sessionId)return target.scope;
          });

        this.roomLedger.onAccepted=(message,copies)=>{
          if(this.onRoomAccepted)this.afterCommit('room_accepted',()=>this.onRoomAccepted?.(message,copies));
          if(this.onDeliveryChange)for(const copy of copies)if(copy.eligibility==='ready')this.deliveryChanged(copy.peerId);
        };
        this.roomLedger.onDelivery=(copy,previous,effect)=>{
          const first=effect&&this.firstDeliveryProof(copy.messageId,copy.membershipId,copy.attempts,previous,copy.state,true);
          if(this.onRoomDelivery)this.afterCommit('room_delivery',()=>this.onRoomDelivery?.(copy,previous,first?effect:undefined));
          if(previous==='accepted'||copy.state==='accepted')this.deliveryChanged(copy.peerId);
        };
        this.roomLedger.onQueueChange=id=>this.deliveryChanged(id);
        this.roomLedger.onPause=id=>revokeWindowTransfer(this,id);
        this.roomLedger.onMembershipChange=id=>{
          if(!this.cooperationFor(id)){
            deleteSetting(this.db,roomBusyKey(id));

            if(this.getPeer(id)?.host==='codex')this.rotateHookBoundary(id);
          }
          this.reconcileMembershipEffects(id);
          this.conditionChanged(id);
        };
      }
      trackObservedWrites(this.db,!!this.roomLedger);
      this.bindings = new SessionBindings(this.db,!!this.roomLedger,id=>this.deliveryChanged(id));
      this.agentReferences=new AgentReferences(this.db,this,windowKey);
      this.selections = new PairSelections(this.db,this);
      this.roomFormationPlans=new RoomFormationPlans(this.db);
      if(repair)repairPeerRecovery(this.db,work=>this.transaction(work));
      if(repair&&this.roomLedger){
        const candidates=membershipRepairCandidates(this.db);
        if(candidates.length){
          this.pendingMembershipRepair=candidates;

          try{this.transaction(()=>{},true);}
          catch(error){if(!membershipRepairBusy(error))throw error;}
        }
      }
    } catch(error) { this.db.close(); throw error; }
  }
  get rooms():RoomLedger{
    if(!this.roomLedger)throw new BridgeError('schema_outdated','当前账本尚未升级到房间版本。');
    return this.roomLedger;
  }
  pairReplyFacts(message:Pick<Message,'id'|'to'>){return this.roomLedger?.pairReplyFacts(message.id,message.to);}
  roomForMessage(id:string){
    if(!this.roomLedger)return;
    const row=statement(this.db,'SELECT room_id FROM room_messages WHERE id=?').get(id);
    return row&&this.roomLedger.room(String(row.room_id));
  }
  private activeDeliveryEpochs(peerId:string){

    const active=new Set<string>(),proven=new Set<string>(),binding=this.bindings.current(peerId);
    if(binding)active.add(binding.epoch);
    const changing=binding&&(binding.transitioning||binding.sessionId!==this.getPeer(peerId)?.sessionId);
    for(const endpoint of this.activeEndpoints(peerId)){
      active.add(endpoint.epoch);
      if(endpoint.bindingEpoch)active.add(endpoint.bindingEpoch);
      if(changing||endpoint.pendingContext||endpoint.bindingEpoch!==binding?.epoch)continue;
      proven.add(endpoint.epoch);
      if(binding)proven.add(binding.epoch);
    }
    return{active,proven};
  }
  private legacyDeliveryContext(copy:RoomDelivery,requireRetired:boolean){
    if(!copy.epoch)return;
    if(!requireRetired)return this.pairOrigin(copy.messageId,copy.peerId,copy);
    if(this.setting<NativeApproval>('claudeApproval:'+copy.messageId))return;
    const original=this.bindings.context(copy.peerId,copy.epoch);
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
      runtimeOwner.id!==peer.id&&current?.kind!=='subagent'||!peer.sessionId||current?.sessionId!==peer.sessionId||
      (room.kind==='pair'?room.paused:!memberEnabled(this,current)))return;
    this.transaction(()=>{
      for(const [id,proof] of verified){
        const copy=this.roomLedger!.deliveryFor(id,peer.id);

        if(room.kind==='pair'){
          const attempt=this.pairAttempt(id);
          if(!attempt||!this.participantsEnabled(attempt.from,attempt.to))continue;
        }

        if(copy?.roomId===room.id&&copy.membershipId===room.membershipId&&copy.state==='unknown'&&copy.attempts===proof.attempts&&copy.updatedAt===proof.updatedAt&&
          (room.kind!=='pair'||copy.epoch===null||this.pairOrigin(id,peer.id,copy)?.sessionId===peer.sessionId))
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
  patrolClosedDeliveries(replay:(candidateIds:readonly string[])=>void):void{
    const rooms=this.roomLedger;
    if(!rooms)return;
    this.faults.sync('delivery_closure',()=>{
      const {files,successors}=rooms.closureCandidates();
      replay(files);
      for(const peerId of successors)this.faults.sync('delivery_successor:'+peerId,()=>
        this.transaction(()=>rooms.reconcilePastDeliveries({peerId,state:'patrol'})));
    });
    this.faults.sync('delivery_deadline',()=>rooms.expireClosedClaims());
  }
  activeGroupIds():string[]{return this.roomLedger?.activeGroups().map(room=>room.id)??[];}
  private reconcileMembershipEffects(peerId:string):void{
    reconcileMembershipEffects(this,peerId);
    const peer=this.getPeer(peerId);
    if(peer)revokeResumes(this,peer);
    reconcileHealthMembership(this,peerId);
    reconcileRecycleFeedback(this,peerId);
  }
  departedBackground(peer:Peer):boolean{
    return peer.owner==='nxbridge'&&(peer.kind==='root'||peer.kind==='fork')&&!this.cooperationFor(peer.id)&&
      (this.roomLedger?.hasPreviousMembership(peer.id)??this.hasPairHistory(peer.id));
  }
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
  private decode<T>(kind:string,id:string,raw:string,row?:Row|null,include?:(value:Readonly<T>)=>boolean):T|undefined{
    const stage='record:'+kind+':'+id;
    try{const value=row===undefined?JSON.parse(raw) as T:observedJson<T>(this.db,row,raw,include);this.faults.recovered(stage);return value;}

    catch(error){this.faults.failedOnce(stage,error);return;}
  }
  private readPeer(row:Row,include?:(value:Readonly<Peer>)=>boolean,cache=true):Peer|undefined{
    const raw=String(row.data),peer=this.decode<Peer>('peer',String(row.id),raw,cache?row:null,include);
    if(!peer)return;

    return raw.startsWith('{"enabled":')?peer:{enabled:true,...peer};
  }
  private readQuestions(rows:Row[],cache=false):PartnerQuestion[]{return rows.flatMap(row=>{const q=this.decode<PartnerQuestion>('question',String(row.id),String(row.data),cache?row:null);return q?[q]:[];});}

  withObservation<T>(fn:()=>T):T{return withSqliteObservation(this.db,fn);}

  readSnapshot<T>(read:(db:DatabaseSync)=>T):T{
    if(this.db.isTransaction)return read(this.db);
    this.db.exec('BEGIN');
    try{
      const value=read(this.db);
      this.db.exec('COMMIT');
      return value;
    }catch(error){rollbackSqlite(this.db);throw error;}
  }
  transaction<T>(fn: () => T,deferred=false): T {
    const nested=this.committedEffects!==undefined;
    if(nested)assertSqliteTransaction(this.db);
    const savepoint=nested?'nxbridge_'+(++this.transactionSequence):undefined;
    this.db.exec(savepoint?'SAVEPOINT '+savepoint:deferred?'BEGIN':'BEGIN IMMEDIATE');
    if(!nested)requireSqliteTransaction(this.db,true);
    const effects=this.committedEffects??=([]),start=effects.length;
    let value:T;
    const repair=!nested&&this.pendingMembershipRepair;
    try {
      value=this.withObservation(()=>{
        if(repair)for(const id of repair)this.reconcileMembershipEffects(id);
        return fn();
      });
      assertSqliteTransaction(this.db);this.db.exec(savepoint?'RELEASE '+savepoint:'COMMIT');
      if(repair)this.pendingMembershipRepair=undefined;
    }
    catch(error) { effects.length=start;rollbackSqlite(this.db,savepoint);throw error; }
    finally{if(!nested){this.committedEffects=undefined;requireSqliteTransaction(this.db,false);}}
    if(!nested)for(const effect of effects)this.runCommittedEffect(effect.stage,effect.run);
    return value;
  }

  async prepareMemberships(checkWriter:()=>void):Promise<void>{
    if(!this.pendingMembershipRepair)return;
    const deadline=performance.now()+2000;
    while(this.pendingMembershipRepair&&performance.now()<deadline){
      await new Promise(resolve=>setTimeout(resolve,50));
      checkWriter();
      try{this.transaction(()=>{});}
      catch(error){if(!membershipRepairBusy(error))throw error;}
    }
  }
  afterCommit(stage:string,run:()=>void):void{
    if(this.committedEffects)this.committedEffects.push({stage,run});
    else this.runCommittedEffect(stage,run);
  }
  deliveryChanged(peerId:string):void{
    if(!this.onDeliveryChange)return;

    const stage='delivery_change:'+peerId;
    if(this.committedEffects?.at(-1)?.stage!==stage)this.afterCommit(stage,()=>this.onDeliveryChange?.(peerId));
  }
  private conditionChanged(peerId:string):void{
    if(this.onConditionChange)this.afterCommit('condition_change:'+peerId,()=>this.onConditionChange?.(peerId));
  }
  private runCommittedEffect(stage:string,run:()=>void):void{

    try{run();}catch(error){this.faults.failed('after_commit:'+stage,error);}
  }
  questions(active=false):PartnerQuestion[]{return this.readQuestions(active?
    observedRows(this.db,'activeQuestions',()=>statement(this.db,"SELECT id,data FROM questions WHERE status IN ('pending','awaiting_user') ORDER BY rowid").all()):
    statement(this.db,'SELECT id,data FROM questions ORDER BY rowid DESC LIMIT 100').all(),active);}
  private waitingQuestionRows(){
    return observedRows(this.db,'waitingQuestions',()=>statement(this.db,`SELECT id,data FROM questions q WHERE ${waitingQuestionSql} ORDER BY rowid`).all());
  }
  hasWaitingQuestions():boolean{return this.waitingQuestionRows().length>0;}
  waitingQuestions():PartnerQuestion[]{return this.readQuestions(this.waitingQuestionRows(),true);}
  userQuestions():PartnerQuestion[]{return this.readQuestions(statement(this.db,`SELECT id,data FROM questions
    WHERE status IN ('pending','awaiting_user','needs_user') AND CASE WHEN json_valid(data)
    THEN json_extract(data,'$.userRouting') IS NOT NULL END ORDER BY rowid`).all());}
  pendingQuestionsInRoom(roomId:string,includeFallback=false):PartnerQuestion[]{
    const condition=includeFallback?"q.status IN ('pending','awaiting_user','needs_user')":waitingQuestionSql;
    return this.readQuestions(statement(this.db,`SELECT id,data FROM questions q WHERE pair_id=? AND ${condition} ORDER BY rowid`).all(roomId));
  }
  timedOutUserQuestions(roomId:string,returningPeer?:string):PartnerQuestion[]{

    return this.readQuestions(statement(this.db,`SELECT id,data FROM (
      SELECT id,data FROM questions WHERE pair_id=? AND status='timed_out'
      AND CASE WHEN json_valid(data) THEN json_extract(data,'$.returnEligible')=1
        AND json_extract(data,'$.lateUserAnswer') IS NULL AND json_extract(data,'$.withdrawnAt') IS NULL
        AND json_extract(data,'$.replacementId') IS NULL END ORDER BY rowid DESC LIMIT 16
      ) WHERE ? IS NULL OR (json_extract(data,'$.returnedAt') IS NULL AND json_extract(data,'$.replaces') IS NULL
        AND coalesce(json_extract(data,'$.userRouting.origin.peerId'),json_extract(data,'$.userOrigin.peerId'))=?)`)
      .all(roomId,returningPeer??null,returningPeer??null));
  }
  private readQuestion(row:Row):PartnerQuestion{
    const question=this.decode<PartnerQuestion>('question',String(row.id),String(row.data));
    if(!question)throw new BridgeError('record_invalid','问题记录无法解析：'+row.id);
    return question;
  }
  questionByForm(requestId:string):PartnerQuestion|undefined{
    const row=statement(this.db,`SELECT id,data FROM questions WHERE CASE WHEN json_valid(data)
      THEN json_extract(data,'$.claimedForm.requestId')=? END`).get(requestId);
    return row?this.readQuestion(row):undefined;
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
      const existing=statement(this.db,`SELECT q.pair_id,q.actor_key,f.peer_id AS sender,t.peer_id AS recipient,
        q.from_membership_id,q.to_membership_id,${waitingQuestionSql} AS waiting
        FROM questions q LEFT JOIN room_members f ON f.id=q.from_membership_id LEFT JOIN room_members t ON t.id=q.to_membership_id WHERE q.id=?`).get(q.id);
      if(existing){
        if(existing.pair_id!==q.pairId||existing.actor_key!==q.actorKey||
          existing.sender!=null&&existing.sender!==q.from||existing.recipient!=null&&existing.recipient!==q.to)
          throw new BridgeError('question_changed','问题的原始会话或请求已发生变化。');
        statement(this.db,'UPDATE questions SET status=?,data=? WHERE id=?').run(q.status,data,q.id);

        if(existing.waiting&&!waitingQuestion(q)){
          const from=existing.from_membership_id,to=existing.to_membership_id;
          if(typeof from==='string')this.roomLedger.recordSettlement(from);
          if(typeof to==='string'&&to!==from)this.roomLedger.recordSettlement(to);
        }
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

  warnAgyReceipt(data:{batchId:string;reason:string}):void{
    const type='agy.receipt.rejected';
    if(!statement(this.db,"SELECT 1 FROM events WHERE type=? AND CASE WHEN json_valid(data) THEN json_extract(data,'$.batchId')=? AND json_extract(data,'$.reason')=? END LIMIT 1").get(type,data.batchId,data.reason))
      this.event(type,data);
  }
  restartRequest(requestId:string):{type:string;brokerPid?:number;brokerGeneration?:string;peerId?:string;sessionId?:string;hooksRefresh?:boolean;expectedRuntime?:unknown;response?:unknown;error?:{code:string;message:string;uncertain?:boolean;restartPhase?:'before_stop';restartMaintenanceResumeSubmitted?:true;restartBlocker?:{pid:number;procStart:string;image?:string};nativeWorkBlocker?:CodexNativeWorkBlocker}}|undefined{
    const row=statement(this.db,"SELECT type,data FROM events WHERE type IN ('codex.restart.requested','codex.restart.result') AND json_valid(data) AND json_extract(data,'$.requestId')=? ORDER BY seq DESC LIMIT 1").get(requestId);
    return row?{...JSON.parse(row.data as string),type:row.type}:undefined;
  }
  events(after = 0, limit = 100): Row[] { return statement(this.db,'SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(after,limit).flatMap(row=>{const data=this.decode('event',String(row.seq),String(row.data));return data===undefined?[]:[{...row,data}];}); }

  withdrawnNativeRequest(requestId:string,peerId:string):{kind:'permission'|'form';sessionChanged:boolean}|undefined{
    const row=statement(this.db,`SELECT json_extract(data,'$.kind') AS kind,json_extract(data,'$.sessionChanged') AS sessionChanged FROM events WHERE type='agy.native_user.withdrawn'
      AND CASE WHEN json_valid(data) THEN json_extract(data,'$.requestId')=? AND json_extract(data,'$.peerId')=? END
      ORDER BY seq DESC LIMIT 1`).get(requestId,peerId);
    if(row?.kind==='permission'||row?.kind==='form')return {kind:row.kind,sessionChanged:row.sessionChanged===1};
  }

  codexNativeReceipt(messageId:string,sessionId:string,itemId:string):boolean{
    const matches=(evidence:unknown)=>typeof evidence==='string'&&evidence.startsWith('Codex ')&&evidence.includes(`，thread=${sessionId}，turn=`)&&evidence.endsWith(`，item=${itemId}`);
    if(matches(this.message(messageId).evidence))return true;
    return statement(this.db,"SELECT json_extract(data,'$.evidence') AS evidence FROM events WHERE type='message.state' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.messageId')=? AND json_extract(data,'$.state')='contextObserved' END").all(messageId).some(row=>matches(row.evidence));
  }
  private externalSetting(key:string):boolean{

    return !this.committedEffects&&/^(?:turnHealthDelivery|healthNoticeAdmission|pairChange|pairLoss|managedRecovery):/.test(key);
  }
  private settingRow(key:string,external=this.externalSetting(key)){
    const read=()=>statement(this.db,'SELECT value FROM settings WHERE key=?').get(key);
    return external?read():observedRows(this.db,'setting:'+key,read);
  }
  rawSetting(key:string):string|undefined{return this.settingRow(key)?.value as string|undefined;}
  settingUpdatedAt(key:string):number|undefined{
    return statement(this.db,'SELECT updated_at FROM settings WHERE key=?').get(key)?.updated_at as number|undefined;
  }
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
  setting<T>(key:string):T|undefined{
    const external=this.externalSetting(key),row=this.settingRow(key,external);if(!row)return;
    try{return observedJson<T>(this.db,external?null:row,row.value as string);}
    catch{throw new BridgeError('record_invalid','状态记录无法解析：'+key);}
  }
  roomBatches<T>(membershipId:string,transport:'codex'|'claude'|'agy',unsettledOnly=false,pendingNoticeIds?:readonly string[]):{anchor:string;batch:T}[]{
    const rows=unsettledOnly&&this.roomLedger?unsettledBatchRows(this.db,membershipId,transport,pendingNoticeIds):
      statement(this.db,`SELECT s.key,member.value FROM settings s JOIN json_each(s.value) member
      WHERE s.key>='roomBatch:' AND s.key<'roomBatch;' AND member.key=? AND json_extract(member.value,'$.transport')=?`)
      .all(membershipId,transport);
    return rows.map(row=>({anchor:String(row.key).slice('roomBatch:'.length),batch:JSON.parse(String(row.value)) as T}));
  }
  codexRoomBatches<T>(membershipId:string,unsettledOnly=false):T[]{
    return this.roomBatches<T>(membershipId,'codex',unsettledOnly).map(entry=>entry.batch);
  }
  private deliveryGateChanged(key:string):void{
    if(key.startsWith('codexMcpCleanup:'))this.conditionChanged(key.slice('codexMcpCleanup:'.length));

    if(this.onModWindowChange&&(key.startsWith('turnHealthDelivery:')||key.startsWith('modReloadRestart:')||key.startsWith('modDetached:')))
      this.onModWindowChange(key.slice(key.lastIndexOf(':')+1));

    if(!this.onDeliveryChange)return;
    const id=/^(?:codexIdentity|codexIdentityConsent|managedSessionConflict|managedRuntimeConflict|hosting|takeover|takeoverAsserted|takeoverPermission|providerPause|claudeContextHold|claudeContextResume|claudeAutoFallback|claudeResumeCustody):(.+)$/.exec(key)?.[1];
    if(id)this.deliveryChanged(id);
  }
  setSetting(key:string,value:unknown):void{writeSetting(this.db,key,value);this.deliveryGateChanged(key);}
  deleteSetting(key:string):void{deleteSetting(this.db,key);this.deliveryGateChanged(key);}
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
      THEN json_extract(value,'$.committed')=1 AND json_extract(value,'$.phase') NOT IN ('ready','waiting','stopped') END
      UNION SELECT substr(key,length('modDetached:')+1) FROM settings
      WHERE key>='modDetached:' AND key<'modDetached;' AND value<>'null'`)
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
      this.roomLedger?.reconcilePastDeliveries();
      this.agentReferences.migrateLegacy();
      pruneHistory(this.db,{...DEFAULT_RETENTION,...policy},now,this.peers(),this.endpoints(),members,!!this.roomLedger);
    });
  }
  checkpoint():void{this.db.exec(                          embeddedSource("sql", `PRAGMA wal_checkpoint(PASSIVE)`));}

  peers(include?:(value:Readonly<Peer>)=>boolean):Peer[]{return this.selectPeers(include);}
  private selectPeers(include?:(value:Readonly<Peer>)=>boolean):Peer[]{
    const rows=observedRows(this.db,'peers',()=>statement(this.db,'SELECT id,data FROM peers ORDER BY rowid').all());
    return rows.flatMap(row=>{const peer=this.readPeer(row,include);return peer?[peer]:[];});
  }
  patrolPeers(state:'busy'|'paused'):Peer[]{
    const rows=statement(this.db,`SELECT id,data FROM peers WHERE ${patrolCandidate} AND ${patrolState} IN (?,'invalid') ORDER BY rowid`).all(state);
    return rows.flatMap(row=>{const peer=this.readPeer(row,undefined,false);return peer?.state===state?[peer]:[];});
  }
  getPeer(id:string):Peer|undefined{
    const row=observedRows(this.db,'peer:'+id,()=>statement(this.db,'SELECT id,data FROM peers WHERE id=?').get(id));
    return row?this.readPeer(row):undefined;
  }
  hasPeer(id:string):boolean{return !!statement(this.db,'SELECT 1 FROM peers WHERE id=?').get(id);}
  peer(id: string): Peer { const peer=this.getPeer(id);if(!peer)throw new BridgeError('peer_missing','会话不存在。');return peer; }
  peersForSession(host:Host,sessionId:string):Peer[]{

    return statement(this.db,`SELECT id,data FROM peers WHERE rowid IN (
      SELECT rowid FROM peers WHERE host=? AND session_id=?
      UNION ALL SELECT rowid FROM peers WHERE ${uncertainPeerSession}
    ) ORDER BY rowid`).all(host,sessionId).flatMap(row=>{
      const peer=this.readPeer(row,undefined,false);return peer?.host===host&&peer.sessionId===sessionId?[peer]:[];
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

  private migrateLegacyAgentReferences(...peerIds:string[]):void{
    const probe=statement(this.db,'SELECT 1 FROM settings WHERE key>=? AND key<? LIMIT 1');
    if(peerIds.some(id=>probe.get(...familyRange('ref:agent:'+id))))this.agentReferences.migrateLegacy();
  }
  savePeer(peer: Peer): Peer {return this.writePeer(peer);}
  private writePeer(peer:Peer,merged?:Peer):Peer{
    const previous=this.getPeer(peer.id);

    const changed=previous&&(previous.owner!==peer.owner||previous.sessionId!==peer.sessionId);
    if(peer.host==='codex'&&(changed||peer.state==='offline'&&previous?.state!=='offline'))
      this.deleteSetting('codexResumeMismatch:'+peer.id);
    if(changed||previous&&previous.enabled!==false&&peer.enabled===false){
      if(!this.db.isTransaction)return this.transaction(()=>this.savePeer(peer));
      if(changed){

        if(previous.owner!==peer.owner||previous.sessionId){
          delete peer.codexLaunchRestriction;
          this.deleteSetting('partnerProfile:'+peer.id);
          this.deleteSetting('partnerProfileEvidence:'+peer.id);
        }
        this.windowIdentityChanged?.(peer.id);
        if(previous.host==='claude')revokeResumes(this,previous,true);
        forgetRecycleFeedback(this,previous);
      }
      this.rotateHookBoundary(peer.id);
      if(peer.host==='codex')this.deleteSetting('codexInput:'+peer.id);
    }
    if(previous?.sessionId&&previous.sessionId!==peer.sessionId){
      if(!this.db.isTransaction)return this.transaction(()=>this.savePeer(peer));

      if(!merged){
        this.migrateLegacyAgentReferences(peer.id);
        delete peer.activityAt;
        if(peer.state==='busy'||peer.state==='needsHuman'||peer.state==='paused')peer.state='ready';
      }
      this.deleteSetting('takeoverResumed:'+peer.id);
      if(peer.host==='agy')this.deleteSetting('agyForegroundResume:'+peer.id);

      if(peer.host==='claude'&&previous.owner===peer.owner)changeModOwner(this,peer.id);
    }
    if(peer.host==='claude'&&previous&&(previous.owner!==peer.owner||
      peer.owner==='nxbridge'&&previous.state==='offline'&&peer.state!=='offline')){
      if(!this.db.isTransaction)return this.transaction(()=>this.savePeer(peer));
      if(previous.owner!==peer.owner)changeModOwner(this,peer.id);

      const key='integration:'+peer.id,value=this.setting<ModObservation>(key);
      if(value?.modSeenAt!==undefined)this.setSetting(key,{...value,modContinuousSince:Date.now()});
    }
    if(peer.host==='agy'&&previous&&(peer.state==='paused'&&previous.state!=='paused'||peer.enabled===false&&previous.enabled!==false)){
      if(!this.db.isTransaction)return this.transaction(()=>this.savePeer(peer));
      revokeWindowTransfer(this,peer.id);
    }
    if(peer.host==='agy'&&previous&&(previous.state==='busy'&&peer.state!=='busy'||previous.sessionId!==peer.sessionId||
      previous.owner!==peer.owner||peer.enabled===false&&previous.enabled!==false)){
      if(!this.db.isTransaction)return this.transaction(()=>this.savePeer(peer));

      if(previous.sessionId!==peer.sessionId||peer.state!=='busy'&&(previous.state==='busy'||previous.owner!==peer.owner))
        this.deleteSetting('agyForegroundTurn:'+peer.id);
      else revokeAgyTurn(this,peer.id);
    }

    if(previous?.pauseReason&&previous.sessionId===peer.sessionId&&peer.state==='offline'&&
      (previous.pauseReason==='interrupted'||peer.owner==='nxbridge')){

      if(peer.owner==='nxbridge')peer.state='paused';
      peer.pauseReason=previous.pauseReason;
    }
    if(peer.state!=='paused'&&!(peer.state==='offline'&&peer.pauseReason==='interrupted')||previous&&!merged&&previous.sessionId!==peer.sessionId)delete peer.pauseReason;

    const source=merged??previous;
    peer.stateSince=source?.state===peer.state&&source.sessionId===peer.sessionId?source.stateSince??Date.now():Date.now();
    const activity=peer.host==='claude'&&previous&&(changed||peer.state!==previous.state||peer.enabled!==previous.enabled)&&
      this.rawSetting('modDetached:'+peer.id);
    const changedIdentity=previous&&(previous.sessionId!==peer.sessionId||previous.enabled!==peer.enabled||previous.owner!==peer.owner);
    const followup=previous&&(changedIdentity||previous.owner==='nxbridge'&&previous.state==='ready'&&peer.state!=='ready')
      ?this.roomLedger?.cooperationFor(peer.id):undefined;
    const endedWait=previous&&peer.state==='ready'&&previous.state!=='ready'&&this.rawSetting(roomBusyKey(peer.id));
    if((activity||endedWait||followup?.kind==='room')&&!this.db.isTransaction)return this.transaction(()=>this.writePeer(peer,merged));
    if(endedWait)deleteSetting(this.db,roomBusyKey(peer.id));
    if(followup?.kind==='room'&&followup.membershipId){
      if(changedIdentity)this.rooms.followups.changed(followup.id,followup.membershipId);
      else this.rooms.followups.started(followup.id,peer.id);
    }
    statement(this.db,'INSERT INTO peers(id,host,session_id,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET host=excluded.host,session_id=excluded.session_id,data=excluded.data').run(peer.id,peer.host,peer.sessionId,JSON.stringify(peer));
    if(activity)this.claudeActivity(peer,undefined,previous?.sessionId);
    if(previous&&(previous.state!==peer.state||previous.sessionId!==peer.sessionId||previous.enabled!==peer.enabled)){
      if(previous.enabled===false&&peer.enabled!==false)this.recoverPairDeliveries(peer.id);
      if(this.onCooperationChange)this.afterCommit('cooperation',()=>this.onCooperationChange?.([peer.id]));
      if(this.onPeerReady&&peer.state==='ready'&&(previous.state!=='ready'||previous.sessionId!==peer.sessionId))this.afterCommit('peer_ready',()=>this.onPeerReady?.(peer));
    }else if(previous){
      if(previous.owner!==peer.owner||previous.permission!==peer.permission)this.conditionChanged(peer.id);
      if(peer.host==='codex'&&(previous.owner!==peer.owner||previous.pauseReason!==peer.pauseReason))this.deliveryChanged(peer.id);
    }
    return peer;
  }
  updatePeer(id: string, patch: Partial<Peer>): Peer { const previous=this.peer(id),peer=this.savePeer({...previous,...patch,id,updatedAt:Date.now()});if(peer.state!==previous.state)this.event('peer.state',{peerId:id,state:peer.state});return peer; }

  register(input: RegisterInput, reopen?: {peerId:string;previousKey:string}): Peer {
    return this.transaction(()=>this.registerContext(input,reopen));
  }
  codexResumeMismatch(id:string,now:number){
    const saved=this.setting<CodexResumeMismatch>('codexResumeMismatch:'+id);
    if(saved&&now-saved.at<86_400_000&&this.getPeer(id)?.sessionId===saved.sessionId)
      return {kind:saved.kind,at:saved.at};
  }

  private retirePendingCodex(peer:Peer,endpoint:Endpoint):CodexResumeMismatch['kind']{
    if(peer.enabled===false)throw new BridgeError('member_disabled','该 Codex 窗口的 nxbridge 已关闭。');
    const group=this.cooperationFor(peer.id);
    if(group?.kind==='pair'){

      for(const message of this.recycleDeliveryFacts(group.id,peer.id))if(message.state==='accepted')
        this.transition(message.id,'held','启动参数中的对话与原生实际对话不同，原配对已解除，消息保留待人工选择。');
      this.unpair(group.id,{reason:'identity_mismatch',actor:'native registration'});
    }else if(group){
      const left=this.rooms.leave(group.id,peer.id);
      if(left)this.onPendingRoomExit?.(peer,group.id,left.id);
    }
    this.selections.invalidate(peer.id);
    this.deactivate(peer.id,endpoint.epoch);
    this.updatePeer(peer.id,{state:'offline'});
    return group?.kind??'past';
  }
  private registerContext(input:RegisterInput,reopen?:{peerId:string;previousKey:string},adoption?:{id:string;merged?:Peer}):Peer {
    const window=registrationWindow(input),binding=window?this.bindings.get(windowKey(window)):undefined;
    const expected=input.expectedBinding&&this.bindings.get(input.expectedBinding.key);
    if(input.expectedBinding){
      const native=window??registrationWindow({...input,kind:'root'});
      if(!expected?.active||expected.host!==input.host||expected.epoch!==input.expectedBinding.epoch||!native||expected.key!==windowKey(native))
        throw new BridgeError('stale_context','原操作所属上下文已经改变。');
      if(input.kind==='subagent'){
        const parents=input.parentId?this.peersForSession(input.host,input.parentId).filter(p=>p.id===expected.peerId||
          p.rootBinding?.key===expected.key&&p.rootBinding.epoch===expected.epoch):[];
        if(!parents.length||input.endpoint.daemon&&(expected.transitioning||parents.length!==1||parents[0]!.enabled===false||
          !this.endpoint(parents[0]!.id)?.active))throw new BridgeError('stale_context','子线程所属的父线程已改变。');
      }else if(expected.sessionId!==input.sessionId)throw new BridgeError('stale_context','原操作所属上下文已经改变。');
    }
    const recovery=input.expectedContextRecovery;
    if(recovery){
      const boundary=binding&&claudeRecoveryBoundary(binding),peer=binding&&this.getPeer(binding.peerId);
      if(input.kind!=='root'||!input.contextStart||!input.expectedBinding||!boundary||!peer||boundary.floorAt!==recovery.floorAt||
        boundary.endedAt!==recovery.endedAt||boundary.startedAt!==recovery.startedAt||recovery.completedAt<boundary.startedAt||
        recovery.completedAt>Date.now()||(input.boundaryStartedAt??-1)<recovery.completedAt||claudeRecoveryWorkChanged(peer,recovery.completedAt))
        throw new BridgeError('stale_context','原操作所属上下文已经改变。');
    }
    if(binding?.active&&input.boundaryStartedAt!==undefined&&!this.bindings.acceptsBoundary(binding,input.sessionId,input.boundaryStartedAt,input.contextStart))throw new RegistrationRace('stale_context','原生回调开始后对话已经切换，未更新新上下文。');
    let previous=adoption?this.peer(adoption.id):binding?.active?this.peer(binding.peerId):undefined;

    const codexRegistrationAt=window&&input.host==='codex'&&!input.endpoint.daemon&&input.boundaryStartedAt!==undefined?
      Math.min(Date.now(),input.boundaryStartedAt):undefined;
    if(codexRegistrationAt!==undefined&&binding?.active&&!binding.transitioning&&binding.sessionId===input.sessionId&&
      previous?.id===binding.peerId&&codexRegistrationAt<(binding.codexRegistrationAt??0)){

      if(adoption?.merged)throw new RegistrationRace('stale_context','原生窗口已有更新的登记，未合并过期快照。');
      if(previous.sessionId===input.sessionId&&previous.owner==='user')return previous;
    }
    let pendingCapabilities:Pick<Endpoint,'mcpForm'|'roomCapability'|'mcpNamespace'>|undefined;
    let mismatch:CodexResumeMismatch|undefined;
    const pending=window?this.setting<PendingCodex>('pendingCodex:'+windowKey(window)):undefined;
    if(pending&&input.host==='codex'){
      const candidate=this.peer(pending.peerId);
      const pendingEndpoint=this.endpoints(candidate.id).find(e=>e.active&&e.pendingContext&&e.pid===window!.pid&&e.procStart===window!.procStart);
      if(pendingEndpoint){
        pendingCapabilities=pendingEndpoint;
        if(differentProposal(pending,input.sessionId)){
          if(previous?.id===candidate.id)throw new RegistrationRace('context_changed','原生会话与待接续成员的身份不一致。');
          const kind=this.retirePendingCodex(candidate,pendingEndpoint);
          mismatch={sessionId:input.sessionId,at:Date.now(),kind};
        }else previous=candidate;
      }
    }
    if(!previous&&reopen){
      const old=this.bindings.current(reopen.peerId);
      if(!window||old?.key!==reopen.previousKey||this.bindings.reopen(window,input.sessionId)?.peerId!==reopen.peerId)throw new BridgeError('context_changed','恢复期间窗口身份改变，请重试。');
      previous=this.peer(reopen.peerId);
    }
    let rebound=false;
    if(!previous&&input.host==='codex'&&input.kind==='subagent'&&input.endpoint.daemon){

      const peers=this.peersForSession(input.host,input.sessionId);
      if(peers.length>1)throw new BridgeError('ambiguous_context','同一子线程有多个登记，无法确定原成员，暂不恢复。');
      previous=peers[0];
      if(previous){
        const native=expected?undefined:registrationWindow({...input,kind:'root'}),root=expected??(native&&this.bindings.get(windowKey(native)));
        if(!root?.active||root.transitioning||previous.kind!=='subagent'||previous.owner!=='user'||previous.enabled===false||
          previous.parentId!==input.parentId||previous.rootPeerId!==root.peerId||!previous.rootBinding)
          throw new BridgeError('stale_context','共享子线程的归属已变化，未替换原登记。');
        if(previous.rootBinding.key!==root.key||previous.rootBinding.epoch!==root.epoch){
          if(!expected||!this.prepareDaemonChildRebind)throw new BridgeError('stale_context','需要重新核对共享子线程及所属窗口。');
          this.prepareDaemonChildRebind(previous,input,expected);
          this.rotateHookBoundary(previous.id);
          this.deleteSetting('codexInput:'+previous.id);
          rebound=true;
        }
      }
    }else if(!previous){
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
    if(previous&&previous.sessionId!==input.sessionId&&this.archivedWindowConflict?.(previous.id,input.sessionId,input.endpoint.configHome))
      throw new BridgeError('foreground_active','原会话还有其他窗口在使用，暂时不能切回。');
    if(previous&&!adoption){
      if(previous.sessionId!==input.sessionId&&windowHoldsAcquisition(this,previous.id,true)){
        if(!this.explicitSwitch(previous.id,input))
          throw this.windowAcquisitionError?.(previous.id)??new BridgeError('foreground_active','原接管窗口仍待核验，未切换成员会话。');
        previous=this.peer(previous.id);
      }
      checkPermissionRegistration(this,previous,input,binding);
    }
    const retirement=previous&&window?this.claudeRetirement(previous.id):undefined;
    if(retirement?.settled&&!retirement.preserveLease)
      throw new BridgeError('stale_context','原生后台预约已经结束，旧观察不能重新打开窗口租约。');
    const firstEndpoint=previous?.owner==='nxbridge'&&!this.endpoints(previous.id).length;
    const opening=!!reopen||firstEndpoint||!!adoption&&previous?.state==='starting';
    const peer:Peer={...previous,id:previous?.id ?? randomUUID(),host:input.host,sessionId:input.sessionId,cwd:input.cwd,
      name:input.name ?? previous?.name ?? input.host,kind:input.kind ?? previous?.kind ?? 'root',parentId:input.parentId ?? previous?.parentId ?? null,
      owner:previous?.owner ?? 'user',...registeredActivity(previous,input,opening,adoption?.merged),
      permission:input.permission&&input.permission!=='unknown'?input.permission:rebound?'unknown':previous?.permission??'unknown',...runtimeProfile(previous??{},input),updatedAt:Date.now()};
    if(peer.kind==='subagent'&&expected&&input.endpoint.daemon){
      peer.rootPeerId=expected.peerId;peer.rootBinding={key:expected.key,epoch:expected.epoch};
    }else if(peer.kind==='subagent'&&peer.parentId){
      const native=registrationWindow({...input,kind:'root'}),root=native?this.bindings.get(windowKey(native)):undefined;
      const parents=this.peersForSession(input.host,peer.parentId).filter(p=>root?p.id===root.peerId||p.rootBinding?.key===root.key:this.endpoints(p.id).some(e=>e.address===input.endpoint.address));
      if(parents.length===1){const parent=parents[0]!,origin=parent.rootBinding??this.bindings.current(parent.id);peer.rootPeerId=parent.rootPeerId??parent.id;if(origin)peer.rootBinding={key:origin.key,epoch:origin.epoch};}
    }
    const launch=peer.host==='claude'&&peer.owner==='nxbridge'?
      this.setting<{sessionId:string|null;verified?:boolean;failure?:Peer['launchFailure']}>('ownedClaudePolicy:'+peer.id):undefined;
    const verifying=launch?.sessionId===input.sessionId&&!launch.verified;
    if(!verifying||!launch.failure)delete peer.launchFailure;
    this.writePeer(peer,adoption?.merged);
    if(pendingCapabilities){
      this.setSetting('pendingCodex:'+windowKey(window!),{peerId:peer.id,confirmed:true});
      if(mismatch)this.setSetting('codexResumeMismatch:'+peer.id,mismatch);
    }
    let current=binding;
    if(window){
      if(!binding?.active||binding.sessionId!==input.sessionId){

        if(previous?.sessionId===input.sessionId&&!adoption?.merged)this.migrateLegacyAgentReferences(peer.id);

        const reason=input.contextReason&&input.contextReason!=='unknown'?input.contextReason:binding?.active?binding.transitionReason??'unknown':'unknown';

        const knownClaude=binding?.active&&input.host==='claude'&&this.bindings.known(binding.peerId,input.sessionId);
        const contextStartFloorAt=knownClaude?Math.max(binding.activatedAt??0,binding.lifecycleBoundaryAt??0):0;
        const startAt=knownClaude&&input.contextStart&&input.boundaryStartedAt!==undefined?Math.min(input.boundaryStartedAt,Date.now()):undefined;
        const successor=startAt!==undefined?{startedAt:startAt,endedAt:binding?.transitioning?binding.contextEndAt:undefined}:undefined;
        current=this.bindings.activate(window,peer.id,input.sessionId,reason,contextStartFloorAt,successor,codexRegistrationAt);
        if(binding?.active&&binding.sessionId!==input.sessionId){
          this.rotateContext(peer.id,binding,reason);
        }
        for(const ep of this.endpoints(peer.id))if(ep.active&&ep.mode!=='app-server')this.deactivate(peer.id,ep.epoch);
      }else{

        const now=Date.now(),transitioning=input.host==='claude'&&binding.transitioning&&!input.contextStart;
        const startAt=input.host==='claude'&&input.contextStart?Math.min(input.boundaryStartedAt??now,now):undefined;
        current=this.bindings.renew({...binding,observedAt:now,transitioning,transitionReason:input.contextStart?undefined:binding.transitionReason,
          ...(codexRegistrationAt===undefined?{}:{codexRegistrationAt:Math.max(binding.codexRegistrationAt??0,codexRegistrationAt)}),

          ...(startAt===undefined?{}:{lifecycleBoundaryAt:Math.max(binding.lifecycleBoundaryAt??0,startAt),
            contextFirstStartedAt:binding.transitioning?startAt:Math.min(binding.contextFirstStartedAt??binding.lifecycleBoundaryAt??startAt,startAt),
            contextStartFloorAt:binding.contextStartFloorAt??binding.lifecycleBoundaryAt??0,
            ...(binding.contextRecoveryStartedAt===undefined&&(binding.contextEndAt!==undefined||
              binding.lifecycleBoundaryAt===undefined&&(binding.contextStartFloorAt??0)>0)?{contextRecoveryStartedAt:startAt}:{})})},window);
      }
    }

    if(input.host==='claude'&&input.contextStart&&(current?.epoch!==binding?.epoch||input.expectedContextRecovery||
      !!input.endpoint.modRevision&&input.boundaryStartedAt!==undefined&&
      input.boundaryStartedAt>=Math.max(binding?.contextStartFloorAt??0,binding?.contextEndAt??0))&&
      this.setting('claudeContextHold:'+peer.id))clearContextHold(this,peer.id);
    for(const old of this.endpoints(peer.id))if(old.active&&old.pid&&(!liveProcess(old.pid)||(old.pid===input.endpoint.pid&&old.mode===input.endpoint.mode&&old.epoch!==input.endpoint.epoch)))this.deactivate(peer.id,old.epoch);

    const oldEndpoint=rebound?undefined:this.endpoints(peer.id).find(e=>e.epoch===input.endpoint.epoch);

    const sameNative=!!input.endpoint.pid&&!!input.endpoint.procStart&&oldEndpoint?.pid===input.endpoint.pid&&oldEndpoint.procStart===input.endpoint.procStart;

    if(!current&&input.host==='claude'&&!input.endpoint.configHome&&previous?.sessionId===input.sessionId&&
      (input.endpoint.mode==='embedded'||input.endpoint.mode==='claude-inbox'&&sameNative&&
        oldEndpoint?.mode==='claude-inbox'&&oldEndpoint.address===input.endpoint.address&&oldEndpoint.bindingEpoch)){
      const active=this.bindings.current(peer.id);
      if(active&&!active.transitioning&&active.sessionId===input.sessionId&&
        (input.endpoint.mode==='embedded'||active.epoch===oldEndpoint?.bindingEpoch)&&
        active.pid===input.endpoint.pid&&active.procStart===input.endpoint.procStart)current=active;
    }
    const sameSession=previous?.sessionId===input.sessionId;
    const sameLease=sameNative&&oldEndpoint?.bindingEpoch===current?.epoch;
    const sameModContext=sameLease&&sameSession;

    const capabilitySession=sameSession||!!adoption?.merged&&input.host==='claude'&&!!current;
    const sameCapabilities=sameLease&&capabilitySession;
    const priorSupport=sameCapabilities||input.host!=='claude'?oldEndpoint?.questionSupport:undefined;
    const questionSupport=priorSupport===true?true:input.endpoint.questionSupport??priorSupport;

    const claudeOrigin=peer.host==='claude'&&peer.owner==='user'&&peer.kind==='root';
    const observed=verifying||claudeOrigin?claudeLaunchObservations(sameModContext?oldEndpoint:undefined,input.endpoint,verifying):undefined;
    const nativePermission=observed?observed.nativePermission:input.endpoint.nativePermission??(sameNative?oldEndpoint?.nativePermission:undefined);
    if(claudeOrigin){
      const permission=nativePermission?.permission??(sameModContext?peer.permission:input.permission??'unknown');
      if(peer.permission!==permission){peer.permission=permission;this.writePeer(peer);}
    }
    const inbound=observed?observed.nativeInbound:input.endpoint.nativeInbound??(sameNative?oldEndpoint?.nativeInbound:undefined);

    const inboundPermission=nativePermission?.permission??inbound?.permission??(!verifying&&(claudeOrigin?sameModContext:sameNative)?oldEndpoint?.nativeInbound?.permission:undefined);

    const userSurface=sameNative&&input.host!=='agy'?oldEndpoint?.nativeSession?.userSurface??(oldEndpoint?.nativeSession?.interactive===true?'composer':undefined):undefined;
    const nativeSession={...(sameModContext?oldEndpoint?.nativeSession:{}),...input.endpoint.nativeSession,
      ...(input.endpoint.nativeSession?.userSurface===undefined&&userSurface?{userSurface}:{})};
    const nativeDecision=observed?observed.nativeDecision:input.endpoint.nativeDecision??(sameNative&&previous?.sessionId===input.sessionId?oldEndpoint?.nativeDecision:undefined);
    const nativeAutoMode=input.endpoint.nativeAutoMode??(sameModContext?oldEndpoint?.nativeAutoMode:undefined);
    const nativeProfile=input.endpoint.nativeProfile??(sameModContext?oldEndpoint?.nativeProfile:undefined);
    const endpoint: Endpoint={...input.endpoint,...(current?{bindingEpoch:current.epoch}:{}),...(oldEndpoint?.native?{native:oldEndpoint.native}:{}),...(oldEndpoint?.bridge?{bridge:oldEndpoint.bridge}:{}),...(input.endpoint.native?{native:input.endpoint.native}:{}),...(input.endpoint.bridge?{bridge:input.endpoint.bridge}:{}),...(questionSupport!==undefined?{questionSupport}:{}),...(nativePermission?{nativePermission}:{}),...(inbound?{nativeInbound:{...inbound,...(inboundPermission?{permission:inboundPermission}:{})}}:{}),peerId:peer.id,seenAt:Date.now(),active:true};
    let acceptedMod=false;
    if(peer.host==='claude'){
      if(input.endpoint.questionSupport||input.endpoint.modVersion||input.endpoint.modRevision)
        acceptedMod=registerMod(this,peer,endpoint,sameCapabilities?oldEndpoint:undefined);
      else if(sameCapabilities){
        endpoint.modVersion=oldEndpoint?.modVersion;
        endpoint.modRevision=oldEndpoint?.modRevision;
      }
    }
    if(window&&current?.configHomeExplicit!==undefined&&endpoint.configHomeExplicit===undefined){
      endpoint.configHome=current.configHome;
      endpoint.configHomeExplicit=current.configHomeExplicit;
    }
    if(nativeSession&&Object.keys(nativeSession).length)endpoint.nativeSession=nativeSession;
    const sameRuntime=!!(endpoint.runtimeId||endpoint.pid&&endpoint.procStart)
      &&oldEndpoint?.bindingEpoch===current?.epoch
      &&oldEndpoint?.mode===endpoint.mode&&oldEndpoint.address===endpoint.address&&oldEndpoint.pid===endpoint.pid
      &&oldEndpoint.procStart===endpoint.procStart&&oldEndpoint.runtimeId===endpoint.runtimeId;
    const sameRuntimeContext=sameRuntime&&sameSession;


    delete endpoint.manualReload;
    if(peer.host==='claude'&&(peer.kind==='root'||peer.kind==='fork')&&endpoint.mode==='claude-inbox'&&current?.active&&!current.transitioning&&
      current.sessionId===peer.sessionId&&current.pid===endpoint.pid&&current.procStart===endpoint.procStart){
      const prior=sameRuntime&&capabilitySession&&oldEndpoint.active&&oldEndpoint.modRevision===endpoint.modRevision?oldEndpoint.manualReload:undefined;
      const manual=acceptedMod?input.endpoint.manualReload??prior:prior;
      if(manual!==undefined)endpoint.manualReload=manual;
    }
    Object.assign(endpoint,registeredNeutralRules(input.endpoint,sameRuntime&&capabilitySession?oldEndpoint:undefined,
      input.memberRulesProducer===true||input.host==='claude'&&input.endpoint.questionSupport===true));
    const observedModel=input.model===undefined?input.endpoint.imageReceiver?.model??input.endpoint.nativeProfile?.model:input.model;
    const observedAt=input.boundaryStartedAt??Date.now();
    if(observedModel!==undefined&&(!sameRuntimeContext||(oldEndpoint.modelObservation?.observedAt??0)<=observedAt))
      endpoint.modelObservation={sessionId:input.sessionId,model:observedModel||null,observedAt};
    else if(sameRuntimeContext)endpoint.modelObservation=oldEndpoint.modelObservation;
    if(sameRuntimeContext&&!endpoint.managedSessionId)endpoint.managedSessionId=oldEndpoint.managedSessionId;
    if(sameCapabilities){
      endpoint.mcpNamespace??=oldEndpoint?.mcpNamespace;
      if(input.host!=='claude')endpoint.mcpForm??=oldEndpoint?.mcpForm;
      endpoint.processKind=input.endpoint.processKind??oldEndpoint?.processKind;
      endpoint.roomCapability=input.endpoint.roomCapability??oldEndpoint?.roomCapability;
      endpoint.imageReceiver=input.endpoint.imageReceiver??oldEndpoint?.imageReceiver;
    }
    if(pendingCapabilities){
      endpoint.mcpNamespace??=pendingCapabilities.mcpNamespace;
      endpoint.mcpForm??=pendingCapabilities.mcpForm;
      endpoint.roomCapability??=pendingCapabilities.roomCapability;
    }
    if(input.host==='claude')registerClaudeForm(endpoint,sameCapabilities?oldEndpoint:undefined);


    if(endpoint.daemon&&sameNative&&oldEndpoint?.bindingEpoch===current?.epoch)endpoint.daemon={...oldEndpoint.daemon,...endpoint.daemon};
    if(input.host==='codex'){
      const sameContext=sameNative&&previous?.sessionId===input.sessionId&&oldEndpoint?.bindingEpoch===current?.epoch;
      const legacy=sameContext&&(oldEndpoint.codexPermission??oldEndpoint.daemon),prior=sameContext?(oldEndpoint.codexPermissionObservation??(legacy?{value:legacy,source:'prior-native-registration',context:codexEvidenceContext(input.sessionId,endpoint),observedAt:oldEndpoint.seenAt}:undefined)):undefined;
      const evidence=input.endpoint.codexPermission??(input.endpoint.daemon?{sandbox:input.endpoint.daemon.sandbox,approval:input.endpoint.daemon.approval,autoReview:input.endpoint.daemon.autoReview}:{});
      Object.assign(endpoint,observeCodexPermission(endpoint,input.sessionId,evidence,'native-registration',prior));
      if(!endpoint.codexPermissionObservation){delete endpoint.codexPermission;delete endpoint.codexPermissionObservation;}
    }
    const sameHealthContext=capabilitySession&&(oldEndpoint?.nativeHealth?.turnSeq!==undefined?sameLease:
      oldEndpoint?.bindingEpoch===current?.epoch||oldEndpoint?.nativeHealth?.turnId===endpoint.nativeHealth?.turnId);
    const previousHealth=sameNative&&sameHealthContext?oldEndpoint?.nativeHealth:undefined;
    if(sameCapabilities&&oldEndpoint?.claudeTurnFloor!==undefined)endpoint.claudeTurnFloor=oldEndpoint.claudeTurnFloor;
    const staleHealth=endpoint.nativeHealth&&!acceptNativeHealth(previousHealth,endpoint.nativeHealth,endpoint.claudeTurnFloor,true);
    if(!endpoint.nativeHealth||staleHealth)endpoint.nativeHealth=previousHealth;
    if(previousHealth?.turnSeq!==undefined&&endpoint.nativeHealth?.turnSeq===undefined)
      endpoint.claudeTurnFloor=Math.max(endpoint.claudeTurnFloor??0,previousHealth.turnSeq);
    if(sameCapabilities&&oldEndpoint?.claudeTurnSettled!==undefined&&oldEndpoint.claudeTurnSettled===endpoint.nativeHealth?.turnSeq)
      endpoint.claudeTurnSettled=oldEndpoint.claudeTurnSettled;
    if(nativeAutoMode)endpoint.nativeAutoMode=nativeAutoMode;
    if(nativeProfile)endpoint.nativeProfile=nativeProfile;
    if(nativeDecision)endpoint.nativeDecision=nativeDecision;

    const incoming=input.endpoint.nativeHealth;
    const staleBackground=staleHealth&&incoming&&(incoming.turnSeq!==undefined||incoming.turnFloor!==undefined)&&
      (!aboveClaudeTurnFloor(incoming,endpoint.claudeTurnFloor)||!incoming.terminal||
        incoming.turnSeq!==previousHealth?.turnSeq||incoming.turnId!==previousHealth?.turnId);
    if(staleBackground)delete endpoint.nativeBackground;
    if(!endpoint.nativeBackground&&sameCapabilities&&oldEndpoint?.nativeBackground)endpoint.nativeBackground=oldEndpoint.nativeBackground;
    if(peer.host==='codex'&&peer.kind==='subagent'&&input.state==='offline')endpoint.active=false;
    this.saveEndpoint(endpoint);

    const reportedMode=input.endpoint.nativePermission?.mode&&nativePermission?.mode;
    if(peer.host==='claude'&&peer.owner==='nxbridge'&&endpoint.mode==='claude-inbox'&&reportedMode&&
      reportedMode!=='unknown'&&(!sameRuntimeContext||reportedMode!==oldEndpoint?.nativePermission?.mode)){
      const copy=this.setting<ClaudeAutoFallback>(claudeAutoKey(peer.id));
      if(copy?.group_kind==='room'&&copy.session_id===peer.sessionId&&resumeCurrent(this,peer,copy))
        recordManualCopyMode(this,peer.id,copy,reportedMode);
    }
    if(previous)renewAdoptedWindow(this,peer,endpoint);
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
      const put=statement(this.db,'INSERT INTO context_notices(id,pair_id,recipient,recipient_membership_id,data) VALUES(?,?,?,?,?)');
      for(const recipient of this.roomLedger.members(room.id))if(recipient.peerId!==peerId){
        const data:StoredRotation={...rotation,subjectMembershipId:member!.id,recipientSession:this.peer(recipient.peerId).sessionId,
          recipientEpoch:this.bindings.current(recipient.peerId)?.epoch??null};
        put.run(rotation.id,room.id,recipient.peerId,recipient.id,JSON.stringify(data));
      }
    }else if(!rotation.continuation&&pair)statement(this.db,'INSERT INTO context_notices(id,pair_id,recipient,data) VALUES(?,?,?,?)').run(rotation.id,pair.id,partnerOf(pair,peerId),JSON.stringify(rotation));
    if(this.onRotation)this.afterCommit('context_rotated',()=>this.onRotation?.(rotation));
  }
  private claudeActivity(peer:Peer,endpoint?:Endpoint,previousSession?:string|null):void{
    const {id,sessionId}=peer,key='modDetached:'+id,ledger=this.setting<ClaudeActivityLedger>(key);
    if(!ledger)return;
    const pending=ledger.pending&&this.setting<{sessionId:string}>('modReloadRestart:'+id)?.sessionId;
    const active=!!sessionId&&(pending===sessionId||ledger.watches.some(w=>w.refresh.sessionId===sessionId));

    const stop=ledger.pending?.stop;
    let changed=false;
    if(stop?.manual!==undefined&&pending&&(pending===sessionId||pending===previousSession)){
      delete stop.manual;changed=true;
    }

    if(active){
      const writer=endpoint?
        endpoint.active&&endpoint.nativeHealth&&!['ready','failed'].includes(endpoint.nativeHealth.state)&&endpoint:
        (peer.state==='busy'||peer.state==='needsHuman')&&selectActiveEndpoint(this.activeEndpoints(id),peer.owner==='user');
      const turn=writer&&claudeTurnWindow(sessionId,writer);
      if(turn&&ledger.turn!==turn){ledger.turn=turn;changed=true;}
    }
    if(changed)this.setSetting(key,ledger);
    if(active&&this.onClaudeActivity)this.afterCommit('claude_activity',()=>{
      if(this.getPeer(id)?.sessionId===sessionId)this.onClaudeActivity?.(id);
    });
  }
  private changedClaudeEndpoint(endpoint:Endpoint,prior:Endpoint|undefined):boolean{
    const activity=(ep:Endpoint)=>JSON.stringify([ep.active,ep.bindingEpoch,ep.pid,ep.procStart,ep.native,
      ep.nativeHealth?.turnId,ep.nativeHealth?.turnSeq,ep.nativeHealth?.state,ep.nativeHealth?.lastEventAt,
      ep.nativeBackground?.tasks,ep.nativeBackground?.crons]);
    return !prior||activity(prior)!==activity(endpoint);
  }
  saveEndpoint(endpoint: Endpoint): void {


    const {deliveryRevision:_,...data}=endpoint;
    const watch=endpoint.mode==='claude-inbox'&&this.rawSetting('modDetached:'+endpoint.peerId);
    const previous=this.onConditionChange||watch?this.readEndpoints(
      statement(this.db,'SELECT * FROM endpoints WHERE peer_id=? AND epoch=?').all(endpoint.peerId,endpoint.epoch),undefined,false)[0]:undefined;
    const activity=watch&&this.changedClaudeEndpoint(endpoint,previous);
    if(activity&&!this.db.isTransaction)return this.transaction(()=>this.saveEndpoint(endpoint));
    statement(this.db,`INSERT INTO endpoints(peer_id,epoch,data) VALUES(?,?,?) ON CONFLICT(peer_id,epoch) DO UPDATE SET data=CASE
      WHEN NOT json_valid(endpoints.data) THEN excluded.data
      WHEN json_extract(endpoints.data,'$.active','$.mode','$.address','$.daemon.address','$.bindingEpoch')
          IS NOT json_extract(excluded.data,'$.active','$.mode','$.address','$.daemon.address','$.bindingEpoch')
        THEN json_set(excluded.data,'$.deliveryRevision',hex(randomblob(16)))
      WHEN json_extract(endpoints.data,'$.deliveryRevision') IS NOT NULL
        THEN json_set(excluded.data,'$.deliveryRevision',json_extract(endpoints.data,'$.deliveryRevision'))
      ELSE excluded.data END`).run(endpoint.peerId,endpoint.epoch,JSON.stringify(data));
    if(this.onConditionChange&&(endpoint.active?!previous?.active||conditionRoute(previous)!==conditionRoute(endpoint):previous?.active))
      this.conditionChanged(endpoint.peerId);
    if(endpoint.mode==='app-server'||endpoint.mode==='embedded')this.deliveryChanged(endpoint.peerId);
    else if(endpoint.mode==='claude-inbox')this.onModWindowChange?.(endpoint.peerId);
    if(activity){
      const peer=this.getPeer(endpoint.peerId);
      if(peer)this.claudeActivity(peer,endpoint);
    }
  }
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
  private readEndpoints(rows:Row[],include?:(value:Readonly<Endpoint>)=>boolean,cache=true):Endpoint[]{return rows.flatMap(row=>{
    const endpoint=this.decode<Endpoint>('endpoint',row.peer_id+':'+row.epoch,String(row.data),cache?row:null,include);return endpoint?[endpoint]:[];
  });}
  private endpointRows(peerId?:string){
    return observedRows(this.db,peerId?'endpoints:'+peerId:'endpoints',()=>peerId?
      statement(this.db,'SELECT * FROM endpoints WHERE peer_id=?').all(peerId):statement(this.db,'SELECT * FROM endpoints').all());
  }

  endpoints(peerId?:string,include?:(value:Readonly<Endpoint>)=>boolean):Endpoint[]{
    return this.readEndpoints(this.endpointRows(peerId),include);
  }

  codexSubscriptionRoutes(addresses:ReadonlySet<string>,includeActive=true){

    if(this.faults.hasPrefix('record:endpoint:')||this.faults.hasPrefix('record:peer:'))return this.codexPatrolRoutes('window');

    const active=includeActive?`SELECT rowid FROM endpoints WHERE ${endpointMayBeActive} UNION ALL `:'';
    const rows=statement(this.db,`SELECT * FROM endpoints WHERE rowid IN (
      ${active}SELECT rowid FROM endpoints WHERE ${runtimeAddress} IN (SELECT value FROM json_each(?))
    ) ORDER BY rowid`).all(JSON.stringify([0,...addresses]));
    const endpoints=this.readEndpoints(rows,endpoint=>endpoint?.mode==='app-server'&&!endpoint.daemon&&
      (includeActive&&!!endpoint.active||addresses.has(endpoint.address)),false);

    const ids=new Set(endpoints.map(endpoint=>endpoint.peerId));
    const peers:Peer[]=[];
    if(ids.size)for(const row of statement(this.db,`SELECT id,data FROM peers WHERE rowid IN (
      SELECT rowid FROM peers WHERE id IN (SELECT value FROM json_each(?))
      UNION ALL SELECT rowid FROM peers WHERE ${uncertainPeerId}
    ) ORDER BY rowid`).all(JSON.stringify([...ids]))){
      const peer=this.readPeer(row,p=>!!p?.sessionId&&ids.has(p.id)&&codexUserWindow(p),false);
      if(peer)peers.push(peer);
    }
    return{peers,endpoints};
  }

  appServerCandidates(runtime:Endpoint):Endpoint[]{
    const rows=statement(this.db,`SELECT * FROM endpoints WHERE ${appServerCandidate} ORDER BY +rowid`)
      .all(runtime.address,'app-server',runtime.pid||null,runtime.procStart||null,runtime.runtimeId||null);
    return this.readEndpoints(rows,undefined,false);
  }

  codexUserHookRoutes(){
    const bindings=this.bindings.all();

    if(this.faults.hasPrefix('record:peer:')||this.faults.hasPrefix('record:endpoint:'))
      return{...this.codexPatrolRoutes('window'),bindings};
    const ids=new Set(bindings.filter(binding=>binding.host==='codex').map(binding=>binding.peerId));
    const configured=(endpoint:Readonly<Endpoint>)=>!!endpoint?.configHome;

    const key=(row:Row)=>JSON.stringify([row.peer_id,row.epoch]),unusual=new Map<string,Endpoint[]>();
    for(const row of observedRows(this.db,'hookUncertainEndpoints',()=>statement(this.db,
      `SELECT * FROM endpoints WHERE ${uncertainEndpointPeer}`).all())){
      const decoded=this.readEndpoints([row],configured);
      if(decoded[0])ids.add(decoded[0].peerId);
      unusual.set(key(row),decoded);
    }

    const windows=observedRows(this.db,'hookWindows',()=>statement(this.db,`
      SELECT id,data FROM peers WHERE rowid IN (
        SELECT rowid FROM peers WHERE (${codexWindowCandidate}) AND id IN (
          SELECT peer_id FROM endpoints WHERE ${hookEndpointHome}
          UNION ALL SELECT value FROM json_each(?)
        )
        UNION ALL SELECT rowid FROM peers WHERE ${uncertainPeerId}
      ) ORDER BY rowid`).all(JSON.stringify([...ids])));
    const peers=windows.flatMap(row=>{
      const peer=this.readPeer(row,p=>!!p?.sessionId&&codexUserWindow(p));
      return peer?[peer]:[];
    });

    const rows=observedRows(this.db,'hookEndpoints',()=>statement(this.db,`
      SELECT * FROM endpoints WHERE rowid IN (
        SELECT rowid FROM endpoints WHERE peer_id IN (SELECT value FROM json_each(?)) AND ${hookEndpointHome}
        UNION ALL SELECT rowid FROM endpoints WHERE ${uncertainEndpointPeer}
      ) ORDER BY rowid`).all(JSON.stringify(peers.map(peer=>peer.id))));
    const endpoints=unusual.size?rows.flatMap(row=>unusual.get(key(row))??this.readEndpoints([row],configured)):this.readEndpoints(rows,configured);
    for(const endpoint of endpoints)ids.add(endpoint.peerId);
    return{peers:peers.filter(peer=>ids.has(peer.id)),endpoints,bindings};
  }

  codexPatrolRoutes(kind:'daemon'|'window'){

    const recheck=this.faults.hasPrefix('record:endpoint:');
    if(kind==='daemon'){
      const rows=recheck?this.endpointRows():observedRows(this.db,'daemonEndpoints',()=>
        statement(this.db,`SELECT * FROM endpoints WHERE ${daemonCandidate} ORDER BY +rowid`).all());
      return{peers:[],endpoints:this.readEndpoints(rows,endpoint=>!!endpoint?.daemon)};
    }
    const window=(peer:Readonly<Peer>)=>!!peer?.sessionId&&codexUserWindow(peer);
    const peers=this.faults.hasPrefix('record:peer:')?this.selectPeers(window):
      observedRows(this.db,'windowPeers',()=>statement(this.db,`SELECT id,data FROM peers WHERE ${codexWindowCandidate} ORDER BY +rowid`).all())
        .flatMap(row=>{const peer=this.readPeer(row,window);return peer?[peer]:[];});
    const ids=new Set(peers.map(peer=>peer.id));

    const rows=recheck?this.endpointRows():observedRows(this.db,'windowEndpoints',()=>statement(this.db,`
      SELECT * FROM endpoints WHERE rowid IN (
        SELECT rowid FROM endpoints WHERE peer_id IN (SELECT value FROM json_each(?))
        UNION ALL SELECT rowid FROM endpoints WHERE ${uncertainEndpointPeer}
      ) ORDER BY rowid`).all(JSON.stringify([...ids])));
    return{peers,endpoints:this.readEndpoints(rows,endpoint=>ids.has(endpoint?.peerId))};
  }
  pendingContextEndpoints():Endpoint[]{
    if(this.faults.hasPrefix('record:endpoint:'))return this.activeEndpoints().filter(endpoint=>endpoint.pendingContext);
    const rows=statement(this.db,`SELECT * FROM endpoints WHERE ${pendingContextCandidate} ORDER BY +rowid`).all();
    return this.readEndpoints(rows,endpoint=>!!endpoint?.active&&!!endpoint.pendingContext,false);
  }
  activeEndpoints(peerId?:string):Endpoint[]{
    const sql='SELECT * FROM endpoints WHERE '+endpointMayBeActive;

    const rows=observedRows(this.db,peerId?'activeEndpoints:'+peerId:'activeEndpoints',()=>peerId?
      statement(this.db,sql+' AND peer_id=? ORDER BY epoch').all(peerId):statement(this.db,sql+' ORDER BY +rowid').all());
    return this.readEndpoints(rows).filter(endpoint=>endpoint.active);
  }
  endpoint(peerId: string): Endpoint | undefined {
    const foreground=!!this.bindings.current(peerId)&&this.peer(peerId).owner==='user';
    const endpoint=selectActiveEndpoint(this.activeEndpoints(peerId),foreground);
    if(endpoint===null)throw new BridgeError('ambiguous_endpoint',foreground?'同一窗口有多个存活端点，请重新加载插件。':'同一会话有多个存活端点，请先明确选择。');
    return endpoint;
  }
  deactivate(peerId: string, epoch?: string): void { for(const ep of this.activeEndpoints(peerId))if(!epoch||ep.epoch===epoch)this.saveEndpoint({...ep,active:false}); }
  placeholder(host: Host, cwd: string, name=legacyManagedPeerName(host)): Peer { return this.savePeer({id:randomUUID(),host,sessionId:null,cwd,name,kind:'root',parentId:null,owner:'nxbridge',state:'starting',permission:'unknown',updatedAt:Date.now()}); }
  adopt(id: string, input: RegisterInput, provisionalId?:string,options:{continuation?:true}={}): Peer {
    return this.transaction(()=>{
      const target=this.peer(id);
      this.assertAcquirable(id,target.sessionId===input.sessionId?'register':'switch');
      if(target.host!==input.host)throw new BridgeError('invalid_adoption','接续成员的宿主不一致。');
      const window=registrationWindow(input),binding=window&&this.bindings.get(windowKey(window));
      checkPermissionRegistration(this,target,input,binding);

      if(window&&input.host==='codex'&&!binding?.active){
        const pending=this.setting<PendingCodex>('pendingCodex:'+windowKey(window));
        if(pending&&!pending.confirmed){
          if(provisionalId&&pending.peerId!==provisionalId)throw new RegistrationRace('context_changed','核验期间临时窗口已改变。');

          if(differentProposal(pending,input.sessionId))return this.registerContext(input,undefined,{id});
          provisionalId=pending.peerId;
        }
      }
      const existing=provisionalId?this.peer(provisionalId):binding?.active?this.peer(binding.peerId):this.peersForSession(input.host,input.sessionId).find(p=>p.id!==id&&!this.bindings.current(p.id)&&this.endpoints(p.id).some(e=>e.epoch===input.endpoint.epoch&&e.address===input.endpoint.address));
      let merged:Peer|undefined;
      if(existing && existing.id!==id){
        this.assertAcquirable(existing.id,'merge');
        if(permissionWritePending(this,existing.id))throw new BridgeError('restore_unconfirmed','临时窗口仍有未核实的权限写入，未合并成员。');
        const sameNative=window?this.endpoints(existing.id).some(e=>e.pid===window.pid&&e.procStart===window.procStart&&e.configHome&&windowKey({...window,configHome:e.configHome})===windowKey(window)):input.endpoint.mode==='app-server'&&input.endpoint.pid&&input.endpoint.procStart&&input.endpoint.configHome&&!this.bindings.current(existing.id)&&existing.sessionId===input.sessionId&&this.endpoints(existing.id).some(e=>e.mode==='app-server'&&e.address===input.endpoint.address&&e.epoch===input.endpoint.epoch&&e.pid===input.endpoint.pid&&e.procStart===input.endpoint.procStart&&e.configHome&&sameDirectory(e.configHome,input.endpoint.configHome!));
        if(provisionalId&&(existing.host!==input.host||!sameNative))throw new BridgeError('context_changed','临时成员不属于本次核验的原生窗口。');
        if(this.hasPairHistory(existing.id))throw new BridgeError('peer_already_paired','恢复发现的会话已参与其他配对，不能收养。');
        this.migrateLegacyAgentReferences(id,existing.id);

        for(const old of this.bindings.all())if(old.peerId===id&&old.active&&old.key!==binding?.key)this.bindings.save({...old,active:false});
        this.selections.rebind(existing.id,id,options.continuation?{sessionId:input.sessionId,epoch:binding?.epoch,cooperation:this.cooperationFor(id)}:undefined);
        if(binding?.sessionId===input.sessionId)this.mediaLedger?.rebindOrigin(existing.id,id,input.sessionId,binding.epoch);
        const currentWindow=binding?.active&&binding.peerId===existing.id&&binding.sessionId===input.sessionId;
        if(existing.sessionId===input.sessionId&&(currentWindow||!window&&sameNative)){
          merged=existing;
          if(input.host==='claude'&&currentWindow)this.modPulses.adopt(existing,id,binding.epoch,input.endpoint);
        }
        for(const endpoint of this.endpoints(existing.id))this.saveEndpoint({...endpoint,peerId:id});
        for(const current of this.bindings.all())if(current.peerId===existing.id)this.bindings.save({...current,peerId:id});
        statement(this.db,'UPDATE session_lineage SET peer_id=? WHERE peer_id=?').run(id,existing.id);
        for(const child of this.peers())if(child.rootPeerId===existing.id)this.updatePeer(child.id,{rootPeerId:id});
        this.applyPeerMerge?.(existing,target);
        forgetPeerRecovery(this.db,existing.id,id);
        statement(this.db,'DELETE FROM endpoints WHERE peer_id=?').run(existing.id);

        const retainedMedia=this.mediaLedger&&statement(this.db,'SELECT 1 FROM image_assets WHERE origin_peer_id=? LIMIT 1').get(existing.id);
        if(retainedMedia)this.updatePeer(existing.id,{state:'offline',sessionId:null});
        else statement(this.db,'DELETE FROM peers WHERE id=?').run(existing.id);
        if(window){const key='pendingCodex:'+windowKey(window),pending=this.setting<Record<string,unknown>>(key);if(pending)this.setSetting(key,{...pending,peerId:id,confirmed:true});}
      }

      return this.registerContext(input,undefined,{id,merged});
    });
  }
  pairs():Pair[]{return activePairRows(this.db,!!this.roomLedger).map(pairFrom);}

  pairedUserSessions():Readonly<Partial<Record<Host,string>>>{
    return observedRows(this.db,'pairedUserSessions',()=>{
      const pairs=activePairRows(this.db,!!this.roomLedger),sessions:Record<string,string>={};
      if(pairs.length===1)for(const host of ['codex','claude'] as const){
        const peer=this.getPeer(pairs[0]![host] as string);
        if(peer?.owner==='user'&&peer.sessionId)sessions[host]=peer.sessionId;
      }
      return Object.freeze(sessions);
    });
  }
  pairHistory(peerId:string):Pair[]{return statement(this.db,'SELECT * FROM pairs WHERE claude=? OR codex=? ORDER BY created_at DESC,rowid DESC').all(peerId,peerId).map(pairFrom);}
  pairById(id:string):Pair|undefined{const r=statement(this.db,'SELECT * FROM pairs WHERE id=?').get(id);return r?pairFrom(r):undefined;}
  pairFor(peerId:string):Pair|undefined{const r=activePairRow(this.db,peerId,!!this.roomLedger);return r?pairFrom(r):undefined;}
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
      if(!this.roomLedger)for(const id of [claude,codex])this.assertAcquirable(id);
      if(old.length&&!replace)throw new BridgeError('pair_exists','所选窗口已有搭档；替换必须由人显式指定 --replace。');
      for(const p of old)this.archivePair(p);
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
  private rotateHookBoundary(id:string){
    this.setSetting('memberHookBoundary:'+id,{id:randomUUID(),at:Date.now()});
  }
  private archivePair(pair:Pair):void{
    const {id}=pair,now=Date.now(),enabled=this.participantsEnabled(pair.claude,pair.codex);
    if(this.roomLedger)this.roomLedger.archive(id,now,!enabled);
    else{
      statement(this.db,'UPDATE pairs SET archived=1,archived_at=? WHERE id=?').run(now,id);
      this.rotateHookBoundary(pair.codex);
      reconcileRecycleFeedback(this,pair.claude);
      if(enabled)statement(this.db,"UPDATE messages SET state='unknown',updated_at=? WHERE pair_id=? AND state='sending'").run(now,id);
    }
  }
  archiveRoomsForCleanup():void{
    for(const pair of this.pairs())this.unpair(pair.id);
    if(this.roomLedger)for(const room of this.roomLedger.list())this.roomLedger.archive(room.id);
  }
  unpair(selector?:string,cause?:PairLossCause): Pair | undefined { return this.transaction(()=>{
    const pair=this.currentPair(selector);if(!pair)return;

    if(cause&&cause.reason!=='identity_mismatch'&&pairMemberIds(pair).some(id=>this.peer(id).enabled===false))return pair;
    this.archivePair(pair);
    if(cause)recordPairLoss(this,pair,cause);
    else for(const id of pairMemberIds(pair)){this.setSetting(pairLossKey(id),null);this.setSetting('cooperationUnpaired:'+id,true);}
    this.event('pair.archived',{pairId:pair.id,...(cause?{cause}:{})},pairMemberIds(pair));
    return pair;
  }); }
  restorePair(id:string):Pair{
    return this.transaction(()=>{
      const pair=this.pairById(id);if(!pair)throw new BridgeError('pair_restore_unavailable','原配对不存在。');
      if(!pair.archived)return pair;
      const members=pairMemberIds(pair);
      if(members.some(id=>this.cooperationFor(id)))throw new BridgeError('pair_exists','原成员已有其他搭档，不能恢复旧配对。');
      if(!this.roomLedger)for(const member of members)this.assertAcquirable(member);
      if(this.roomLedger)this.roomLedger.restore(id);
      else statement(this.db,'UPDATE pairs SET archived=0,archived_at=NULL WHERE id=?').run(id);
      for(const member of members){this.setSetting(pairLossKey(member),null);this.selections.invalidate(member);}
      this.event('pair.restored',{pairId:id},members);return{...pair,archived:false};
    });
  }
  claudeRetirement(id:string){
    return this.setting<Record<string,RetirementRecord>>(processRetirementsKey)?.[id]?.claudeNative;
  }
  private explicitSwitch(id:string,input:RegisterInput){
    return input.contextStart&&input.contextReason==='switch'&&input.kind!=='subagent'&&this.acquireWindow?.(id,'switch');
  }
  private assertAcquirable(id:string,operation:'join'|'register'|'switch'|'merge'='join'):void{

    if(operation!=='register'&&windowHoldsAcquisition(this,id,operation==='switch')&&
      !(operation==='join'&&this.acquireWindow?.(id,'join')))
      throw this.windowAcquisitionError?.(id)??new BridgeError('foreground_active','原接管窗口仍待确认关闭，暂时不能加入其他房间、恢复配对或切换会话。');
    if(((operation==='join'||operation==='merge')&&(this.setting('claudeReplacementStage:'+id)||this.setting('claudeReplacementCustody:'+id)))||
      this.setting('claudeReplacementRetire:'+id))
      throw new BridgeError('peer_releasing','后台 Claude 正在更换，暂时不能加入房间或接续其他成员。');
    if((operation==='join'||operation==='merge')&&(this.setting('roomDeletionStage:'+id)||this.setting('roomDeletionCustody:'+id)))
      throw new BridgeError('peer_releasing','房间替代会话仍在核验，暂时不能加入其他房间或接续其他成员。');
    if(this.claudeRetirement(id))throw new BridgeError('peer_releasing','Claude 原生后台仍在退役，等待核验原会话后再接续。');
  }
  candidateWindows(host:Host,cwd:string):Peer[]{
    return this.peers(peer=>peer?.host===host&&peer.enabled!==false&&peer.state!=='offline'&&['root','fork'].includes(peer.kind))
      .filter(peer=>!this.cooperationFor(peer.id)&&!this.setting('takeover:'+peer.id)&&!this.claudeRetirement(peer.id)&&
      !this.setting('claudeReplacementStage:'+peer.id)&&!this.setting('claudeReplacementRetire:'+peer.id)&&!this.setting('claudeReplacementCustody:'+peer.id)&&
      !this.setting('roomDeletionStage:'+peer.id)&&!this.setting('roomDeletionCustody:'+peer.id)&&
      sameDirectory(peer.cwd,cwd)&&(host!=='agy'||this.endpoint(peer.id)?.nativeSession?.interactive===true)&&
      (peer.sessionId||this.endpoint(peer.id)?.pendingContext));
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
      if(binding.host==='claude'){

        const endpoint=this.endpoint(peer.id);
        if(endpoint?.bindingEpoch===binding.epoch)
          this.saveEndpoint({...endpoint,claudeTurnFloor:nextClaudeTurnFloor(endpoint)});
      }
      const now=Date.now(),endedAt=Math.min(startedAt,now);
      this.bindings.save({...binding,transitioning:true,transitionReason:reason!=='unknown'?reason:binding.transitionReason??reason,observedAt:now,
        ...(binding.host==='claude'?{lifecycleBoundaryAt:endedAt,contextStartFloorAt:endedAt,contextEndAt:endedAt,
          contextFirstStartedAt:undefined,contextRecoveryStartedAt:undefined}:{})});
    }
    this.selections.invalidate(peer.id);if(!preserveQuestions)this.applyContextEnd?.(peer.id);
    if(this.onContextEnd)this.afterCommit('context_ended',()=>this.onContextEnd?.(peer.id));
    return true;
  }
  private activeContextNoticeFilter(peerId:string):{sql:string;id:string;roomId?:string}|undefined{
    if(!this.roomLedger)return{sql:'recipient=?',id:peerId};
    const member=this.roomLedger.cooperationFor(peerId);
    return member?.membershipId!=null?{sql:'recipient_membership_id=?',id:member.membershipId,roomId:member.id}:undefined;
  }
  contextNotices(peerId:string):ContextRotation[]{
    const route=this.activeContextNoticeFilter(peerId);if(!route)return[];
    const roomId=route.roomId??this.pairFor(peerId)?.id;if(!roomId)return[];
    const rows=statement(this.db,'SELECT id,data FROM context_notices WHERE '+route.sql+' AND pair_id=? AND acknowledged=0 ORDER BY rowid').all(route.id,roomId);
    return rows.flatMap(row=>{
      const notice=this.decode<StoredRotation>('context_notice',String(row.id),String(row.data));
      if(!notice)return[];
      if(this.roomLedger){

        const subject=this.roomLedger.membership(roomId,notice.peerId);
        if(!subject||(notice.subjectMembershipId?subject.id!==notice.subjectMembershipId:
          !this.roomLedger.legacyMembershipCurrent(notice.peerId,this.cooperationFor(notice.peerId),notice.at,roomId)))return[];
        if(notice.recipientSession!==undefined&&(notice.recipientSession!==this.peer(peerId).sessionId||
          notice.recipientEpoch!==(this.bindings.current(peerId)?.epoch??null)))return[];
      }
      return[notice];
    });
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
    return this.pairMessageIdPageStartingWith(pairIds,peerId,prefix,undefined,limit).map(row=>row.id);
  }
  pairMessageIdPageStartingWith(pairIds:readonly string[],peerId:string,prefix:string,cursor:{createdAt:number;id:string}|undefined,limit:number):{id:string;createdAt:number}[]{
    if(!pairIds.length||!prefix)return[];
    const match=messageIdPrefix(prefix);

    const scope=!this.roomLedger&&match.range?'+pair_id':'pair_id';
    const rows=statement(this.db,`SELECT id,created_at FROM messages WHERE ${scope} IN (SELECT value FROM json_each(?))
      AND ? IN (sender,recipient) AND ${match.sql}
      ${cursor?'AND (created_at<? OR (created_at=? AND id<?))':''} ORDER BY created_at DESC,id DESC LIMIT ?`)
      .all(JSON.stringify(pairIds),peerId,...match.params,...(cursor?[cursor.createdAt,cursor.createdAt,cursor.id]:[]),limit);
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
    if(this.roomLedger)return statement(this.db,`SELECT ${columns==='id'?'m.id':roomFactColumns}
      FROM room_messages m CROSS JOIN message_recipients d ON d.message_id=m.id ${pairRoomFilter}
      WHERE m.room_id=? AND +d.peer_id=? AND +d.state='contextObserved' AND d.updated_at>=?
        AND m.accepted_order>COALESCE((SELECT prev.accepted_order FROM room_messages prev
          WHERE prev.room_id=? AND prev.sender_id=? ORDER BY prev.accepted_order DESC LIMIT 1),0)
        ${contract?' AND NOT(d.updated_at=? AND m.id IN (SELECT value FROM json_each(?)))':''}
      ORDER BY m.accepted_order DESC LIMIT 3`).all(pairId,peerId,since,pairId,peerId,...(contract?[contract.at,JSON.stringify(contract.boundary)]:[]));
    const boundary=contract?' AND NOT(updated_at=? AND id IN (SELECT value FROM json_each(?)))':'';
    return statement(this.db,'SELECT '+columns+" FROM messages WHERE pair_id=? AND recipient=? AND state='contextObserved' AND updated_at>=? AND rowid>COALESCE((SELECT rowid FROM messages WHERE pair_id=? AND sender=? ORDER BY rowid DESC LIMIT 1),0)"+boundary+' ORDER BY rowid DESC LIMIT 3').all(pairId,peerId,since,pairId,peerId,...(contract?[contract.at,JSON.stringify(contract.boundary)]:[]));
  }
  expectedReplyFacts(pairId:string,peerId:string,since=0,limit=3):MessageFacts[]{
    const contract=this.setting<{at:number;boundary:string[]}>('replyContract:'+peerId);if(!contract)return[];
    return expectedReplyRows(this.db,pairId,peerId,since,contract,limit,!!this.roomLedger).map(factsFrom);
  }
  deliveryIssueFacts(pairId:string,recipient:string):MessageFacts[]{
    const member=this.cooperationFor(recipient);

    if(member?.id===pairId&&member.kind==='room'&&member.membershipId)return statement(this.db,
      'SELECT '+roomFactColumns+",d.state='refused' AND d.error IN ('claude_inbox_refused','claude_inbox_expired') AS claude_refusal"+roomDeliverySource+pastDeliveryJoin+
      " JOIN room_members sender ON sender.id=m.sender_membership_id AND sender.left_at IS NULL"+
      " WHERE d.membership_id=? AND d.eligibility='ready' AND NOT ("+PASSIVE_ROOM_COPY_SQL+") AND d.state IN ('accepted','sending','runtimeQueued','held','unknown','refused','expired') AND (d.state IN ('accepted','sending','runtimeQueued','held') OR "+
      "m.accepted_order>COALESCE((SELECT MAX(history.accepted_order) FROM room_messages history CROSS JOIN message_recipients seen ON history.id=seen.message_id WHERE history.room_id=? AND seen.membership_id=? AND seen.state IN ('contextObserved','responded')),0))"+
      ' AND past.key IS NULL ORDER BY m.accepted_order').all(member.membershipId,pairId,member.membershipId)
      .map(row=>row.claude_refusal?{...factsFrom(row),claudeRefusal:true}:factsFrom(row));
    return deliveryIssueRows(this.db,pairId,recipient,!!this.roomLedger).map(factsFrom);
  }

  roomHealthReplies(roomId:string,memberId:string):{sender:string;recipient:string;since:number}[]{
    return statement(this.db,`SELECT m.sender_id AS sender,d.peer_id AS recipient,min(d.updated_at) AS since
      FROM message_recipients d JOIN room_messages m ON m.id=d.message_id
      JOIN room_members recipient ON recipient.id=d.membership_id AND recipient.left_at IS NULL
      WHERE d.room_id=? AND d.state='contextObserved' AND ${openRoomReply}
        AND (d.peer_id=? OR m.sender_id=?) GROUP BY m.sender_id,d.peer_id`).all(roomId,memberId,memberId)
      .map(row=>({sender:row.sender as string,recipient:row.recipient as string,since:Number(row.since)}));
  }
  roomLastContact(roomId:string,senderId:string,recipientId:string):number|undefined{

    return statement(this.db,`SELECT m.created_at FROM room_messages m
      CROSS JOIN message_recipients d ON d.message_id=m.id AND d.eligibility='ready'
      WHERE m.room_id=?
        AND m.sender_membership_id=(SELECT id FROM room_members WHERE room_id=? AND peer_id=? AND left_at IS NULL)
        AND d.membership_id=(SELECT id FROM room_members WHERE room_id=? AND peer_id=? AND left_at IS NULL)
        AND NOT (${PASSIVE_ROOM_COPY_SQL})
      ORDER BY m.accepted_order DESC LIMIT 1`).get(roomId,roomId,senderId,roomId,recipientId)?.created_at as number|undefined;
  }
  recycleDeliveryFacts(pairId:string,recipient:string){
    const member=this.cooperationFor(recipient);
    if(member?.id!==pairId)return [];
    const fact=(row:Row)=>({...factsFrom(row),attempts:Number(row.attempts)});
    if(member.kind==='room'&&member.membershipId)return statement(this.db,
      'SELECT '+roomFactColumns+',d.attempts'+roomDeliverySource+
      " WHERE d.membership_id=? AND (d.eligibility='ready' OR d.state IN ('sending','runtimeQueued','unknown')) AND d.state IN ('accepted','held','sending','runtimeQueued','unknown') ORDER BY m.accepted_order"
    ).all(member.membershipId).map(fact);
    const sql=this.roomLedger?'SELECT '+roomFactColumns+',d.attempts'+pairRoomDispatchSource+
      " WHERE d.room_id=? AND d.peer_id=? AND d.state IN ('accepted','held','sending','runtimeQueued','unknown') ORDER BY m.accepted_order":
      'SELECT '+factColumns+",attempts FROM messages WHERE pair_id=? AND recipient=? AND state IN ('accepted','held','sending','runtimeQueued','unknown') ORDER BY rowid";
    return statement(this.db,sql).all(pairId,recipient).map(fact);
  }
  lastMessageFacts(pairId:string,sender:string):MessageFacts|undefined{
    const sql=this.roomLedger?'SELECT '+roomFactColumns+' FROM room_messages m CROSS JOIN message_recipients d ON d.message_id=m.id'+
      pairRoomFilter+' WHERE m.room_id=? AND m.sender_id=? ORDER BY m.accepted_order DESC LIMIT 1':
      'SELECT '+factColumns+' FROM messages WHERE pair_id=? AND sender=? ORDER BY rowid DESC LIMIT 1';
    const row=statement(this.db,sql).get(pairId,sender);
    return row?factsFrom(row):undefined;
  }
  hasQueuedMessages(pairId:string,recipient:string):boolean{
    const sql=this.roomLedger?'SELECT 1 FROM message_recipients d'+pairRoomFilter+
      " WHERE d.room_id=? AND d.peer_id=? AND d.state IN ('accepted','sending','runtimeQueued') LIMIT 1":
      "SELECT 1 FROM messages WHERE pair_id=? AND recipient=? AND state IN ('accepted','sending','runtimeQueued') LIMIT 1";
    return !!statement(this.db,sql).get(pairId,recipient);
  }
  adoptReplyContract(peerId:string,source:'mcp'|'mod'):void{
    if(this.setting('replyContract:'+peerId))return;
    this.transaction(()=>{
      const key='replyContract:'+peerId;if(this.setting(key))return;
      this.peer(peerId);const at=Date.now();

      const boundary=statement(this.db,this.roomLedger?'SELECT d.message_id AS id FROM message_recipients d'+pairRoomFilter+
        " WHERE d.peer_id=? AND d.state='contextObserved' AND d.updated_at=?":
        "SELECT id FROM messages WHERE recipient=? AND state='contextObserved' AND updated_at=?").all(peerId,at).map(row=>row.id as string);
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
    const sql=this.roomLedger?'SELECT '+(body?pairRoomMessageColumns+',CAST(m.body AS BLOB) AS body':roomFactColumns)+pairRoomDispatchSource+
      " WHERE d.room_id=? AND d.peer_id=? AND d.state='contextObserved' AND d.updated_at>=? ORDER BY m.accepted_order":
      'SELECT '+(body?messageFields:factColumns)+" FROM messages WHERE pair_id=? AND recipient=? AND state='contextObserved' AND updated_at>=? ORDER BY rowid";
    return statement(this.db,sql).all(pairId,peerId,Math.max(since,contract.at)).filter(row=>row.updated_at!==contract.at||!boundary.has(row.id as string));
  }
  referenceCandidates(peer:Peer|string,pairId?:string,membershipId?:string):{kind:'msg'|'agent';id:string;text:string}[]{
    return [...this.iterateReferenceCandidates(peer,pairId,membershipId)];
  }

  *iterateReferenceCandidates(peer:Peer|string,pairId?:string,membershipId?:string){
    const selector=this.roomLedger?{table:'room_messages',key:'room_id'}:{table:'messages',key:'pair_id'};
    const visibility=this.roomLedger&&membershipId
      ?" AND (m.sender_membership_id=? OR EXISTS(SELECT 1 FROM message_recipients d WHERE d.message_id=m.id AND d.membership_id=? AND d.eligibility='ready'))"
      :'';
    const messages=pairId?statement(this.db,`SELECT m.id,CAST(CASE WHEN s.key IS NULL THEN m.body ELSE json_extract(s.value,'$') END AS BLOB) AS text
      FROM ${selector.table} m LEFT JOIN settings s ON s.key='ref:message:'||m.id
      WHERE m.${selector.key}=?${visibility} AND CASE WHEN s.key IS NULL THEN m.snapshot_required=0 WHEN json_valid(s.value) THEN json_type(s.value,'$')='text' END
      ORDER BY m.rowid DESC LIMIT 128`).iterate(pairId,...(visibility?[membershipId!,membershipId!]:[])):[];
    const agents:{kind:'agent';id:string;text:string}[]=[],values=new Map<string,unknown>();
    for(const [id,key] of this.agentReferences.keys(peer)){
      if(!key)continue;
      if(!values.has(key)){
        if(values.size>=128)break;
        const raw=this.rawSetting(key);
        values.set(key,raw===undefined?undefined:this.decode<unknown>('agent_reference',key,raw));
      }
      const text=values.get(key);
      if(typeof text==='string')agents.push({kind:'agent',id,text});
      if(agents.length>=128)break;
    }
    for(const row of messages)yield{kind:'msg' as const,id:row.id as string,text:sqliteText(row.text)};
    yield* agents;
  }
  deliveryCounts(pairId:string,senderId:string,scope:'all'|'active'='all'):DeliveryCounts{
    const counts=emptyDeliveryCounts(),rows=this.roomLedger?
      statement(this.db,'SELECT d.state,count(*) AS count'+pairRoomDispatchSource+
        ' WHERE d.room_id=? AND m.sender_id=? AND d.state IN ('+unsettledParameters+')'+(scope==='active'?' AND '+visibleDelivery:'')+' GROUP BY d.state')
        .all(pairId,senderId,...unsettledStates):
      statement(this.db,'SELECT state,count(*) AS count FROM messages WHERE pair_id=? AND sender=? GROUP BY state').all(pairId,senderId);
    for(const r of rows)if(Object.hasOwn(counts,r.state as string))counts[r.state as keyof DeliveryCounts]=Number(r.count);
    return counts;
  }
  oldestOutgoing(peerId:string,cutoff:number,available?:(peer:Peer)=>boolean,queuedBehindTurn?:(peer:Peer)=>boolean,includeRecipient=false):OutstandingDeliveryFact|undefined{
    const scope=this.cooperationFor(peerId);
    if(!scope||scope.paused)return;
    const recipients=this.cooperationMembers(scope.id).flatMap(id=>{
      const peer=id===peerId?undefined:this.getPeer(id);
      return peer&&peer.enabled!==false&&!['paused','needsHuman'].includes(peer.state)&&available?.(peer)!==false
        ?[[id,!queuedBehindTurn?.(peer)] as const]:[];
    });
    if(!recipients.length)return;
    if(scope.membershipId)return this.roomLedger?.oldestOutgoing(scope.id,scope.membershipId,cutoff,Object.fromEntries(recipients),includeRecipient);
    const [recipient,queueEligible]=recipients[0]!;
    const row=statement(this.db,`SELECT id,state,created_at AS createdAt FROM messages
      WHERE pair_id=? AND sender=? AND recipient=? AND (state='unknown' OR state='accepted' AND ?) AND created_at<=?
      ORDER BY created_at,rowid LIMIT 1`).get(scope.id,peerId,recipient,Number(queueEligible),cutoff) as OutstandingDeliveryFact|undefined;
    return row&&{...row};
  }

  hasReadyDelivery(peerId:string,member:CooperationMembership):boolean{
    return !!(member.membershipId
      ?statement(this.db,"SELECT 1 FROM message_recipients WHERE peer_id=? AND state='accepted' AND eligibility='ready' AND room_id=? AND membership_id=? LIMIT 1")
        .get(peerId,member.id,member.membershipId)
      :statement(this.db,"SELECT 1 FROM messages WHERE pair_id=? AND recipient=? AND state='accepted' LIMIT 1").get(member.id,peerId));
  }

  hasSendingDelivery(peerId:string,member:CooperationMembership):boolean{
    return !!(member.membershipId
      ?statement(this.db,"SELECT 1 FROM message_recipients d WHERE d.peer_id=? AND d.state='sending' AND d.room_id=? AND d.membership_id=? AND "+visibleDelivery+" LIMIT 1")
        .get(peerId,member.id,member.membershipId)
      :statement(this.db,"SELECT 1 FROM messages WHERE pair_id=? AND recipient=? AND state='sending' LIMIT 1").get(member.id,peerId));
  }
  readyCodexRecipients():string[]{

    const sql=this.roomLedger?`SELECT m.peer_id AS id FROM rooms r CROSS JOIN room_members m ON m.room_id=r.id AND m.left_at IS NULL
      CROSS JOIN peers p ON p.id=m.peer_id AND p.host='codex' WHERE r.archived=0 AND EXISTS (
        SELECT 1 FROM message_recipients d WHERE d.peer_id=m.peer_id AND d.state='accepted'
        AND d.eligibility='ready' AND d.room_id=r.id AND d.membership_id=m.id)`:
      "SELECT p.codex AS id FROM pairs p WHERE p.archived=0 AND EXISTS (SELECT 1 FROM messages m WHERE m.pair_id=p.id AND m.recipient=p.codex AND m.state='accepted')";
    return statement(this.db,sql).all().map(row=>String(row.id));
  }
  incomingDeliveryCounts(peerId:string,accepted:'all'|'ready'='all'):DeliveryCounts{
    const member=this.cooperationFor(peerId);
    if(!member)return emptyDeliveryCounts();
    if(!member.membershipId){
      const pair=this.pairFor(peerId);
      return pair?this.deliveryCounts(pair.id,peerId===pair.claude?pair.codex:pair.claude):emptyDeliveryCounts();
    }
    const counts=emptyDeliveryCounts();
    const filter=accepted==='ready'?" AND (d.state<>'accepted' OR d.eligibility='ready')":"";

    const rows=statement(this.db,'SELECT d.state,count(*) AS count FROM message_recipients d WHERE d.room_id=? AND d.peer_id=? AND d.membership_id=? AND d.state IN ('+unsettledParameters+') AND '+visibleDelivery+filter+' GROUP BY d.state')
      .all(member.id,peerId,member.membershipId,...unsettledStates);
    for(const row of rows)counts[row.state as keyof DeliveryCounts]=Number(row.count);
    return counts;
  }
  pairPendingCount(pairId:string):number{
    const sql=this.roomLedger?'SELECT count(*) AS count FROM message_recipients d'+pairRoomFilter+
      " WHERE d.room_id=? AND d.state IN ('accepted','sending','runtimeQueued','held','unknown') AND "+visibleDelivery:
      "SELECT count(*) AS count FROM messages WHERE pair_id=? AND state IN ('accepted','sending','runtimeQueued','held','unknown')";
    return Number(statement(this.db,sql).get(pairId)!.count);
  }
  deliveryAdmissionCounts(pairId:string,senderId:string):{held:number;expired:number;refused:number;unknown:number;latest_at?:number}{
    const sql=this.roomLedger?'SELECT d.state,count(*) AS count,max(d.updated_at) AS latest'+pairRoomDispatchSource+
      " WHERE d.room_id=? AND m.sender_id=? AND d.state IN ('held','expired','refused','unknown') AND "+visibleDelivery+" GROUP BY d.state":
      "SELECT state,count(*) AS count,max(updated_at) AS latest FROM messages WHERE pair_id=? AND sender=? AND state IN ('held','expired','refused','unknown') GROUP BY state";
    const counts={held:0,expired:0,refused:0,unknown:0},rows=statement(this.db,sql).all(pairId,senderId);let latest:number|undefined;
    for(const row of rows){const state=row.state as keyof typeof counts;counts[state]=Number(row.count);if(state==='expired'||state==='refused')latest=Math.max(latest??0,Number(row.latest));}
    return{...counts,...(latest===undefined?{}:{latest_at:latest})};
  }
  deliveryDependencySince(pairId:string,recipientId:string):number|undefined{

    const times=[...this.deliveryIssueFacts(pairId,recipientId).filter(message=>['accepted','sending','runtimeQueued','held','unknown'].includes(message.state)).map(message=>message.createdAt),...this.expectedReplyFacts(pairId,recipientId).map(message=>message.updatedAt)];
    return times.length?Math.min(...times):undefined;
  }
  uncertain(): Message[] {return statement(this.db,'SELECT '+messageFields+" FROM messages WHERE state='unknown' ORDER BY rowid").all().map(messageFrom);}
  reconcilable(peerId:string|undefined,attempts:true):PairAttempt[];
  reconcilable(peerId?:string):{id:string;to:string}[];
  reconcilable(peerId?:string,attempts=false):{id:string;to:string}[]{

    const roomFields=attempts?'d.message_id AS id,d.room_id AS pairId,m.sender_id AS "from",d.peer_id AS "to",d.attempts,d.delivery_epoch AS epoch,d.state,m.created_at AS createdAt,d.updated_at AS updatedAt':
      'd.message_id AS id,d.peer_id AS recipient';
    const sql=this.roomLedger?'SELECT '+roomFields+pairRoomDispatchSource+
      ' WHERE d.state IN '+RECONCILABLE_MESSAGE_STATES+(peerId?' AND d.peer_id=?':'')+' ORDER BY m.accepted_order':
      'SELECT '+(attempts?attemptFields:'id,recipient')+' FROM messages WHERE state IN '+RECONCILABLE_MESSAGE_STATES+(peerId?' AND recipient=?':'')+' ORDER BY rowid';
    const rows=statement(this.db,sql).all(...(peerId?[peerId]:[]));
    return attempts?rows as PairAttempt[]:rows.map(r=>({id:r.id as string,to:r.recipient as string}));
  }
  recoverEmbeddedReceipts():void{
    this.transaction(()=>{for(const row of statement(this.db,"SELECT id,sender,recipient FROM messages WHERE state='runtimeQueued' AND evidence=? AND recipient IN (SELECT id FROM peers WHERE host='codex')").all('宿主 PostToolUse 确认取件工具完成'))if(memberEnabled(this,this.peer(row.sender as string))&&memberEnabled(this,this.peer(row.recipient as string)))this.transition(row.id as string,'contextObserved','历史宿主 PostToolUse 回执确认取件输出进入上下文；修正旧版 queued 状态');});
  }
  acceptRefreshCopies(peer:Peer,membershipId:string,copies:readonly PairAttempt[]):void{
    if(!copies.length)return;
    const key='codexRefreshAccepted:'+peer.id,old=this.setting<AcceptedRefresh>(key);
    const kept=old?.sessionId===peer.sessionId&&old.membershipId===membershipId?old.copies:{};

    const pending=Object.fromEntries(Object.entries(kept).filter(([id])=>this.rooms.delivery({messageId:id,membershipId})?.state==='unknown'));
    for(const {id,attempts,epoch,updatedAt} of copies){
      const copy=this.rooms.delivery({messageId:id,membershipId});
      if(copy?.state==='unknown'&&copy.attempts===attempts&&copy.epoch===epoch&&copy.updatedAt===updatedAt)
        pending[id]={attempts,epoch,updatedAt};
    }
    this.setSetting(key,{sessionId:peer.sessionId,membershipId,copies:pending});
  }
  refreshSources(membershipId:string,ids:string[],ranges:{after:number;through:number}[]){
    return statement(this.db,'SELECT m.id,m.sender_id AS peerId,m.sender_membership_id AS membershipId'+roomDeliverySource+
      ' WHERE d.membership_id=? AND (d.message_id IN (SELECT value FROM json_each(?)) OR EXISTS '+
      "(SELECT 1 FROM json_each(?) r WHERE m.accepted_order>json_extract(r.value,'$.after') AND m.accepted_order<=json_extract(r.value,'$.through'))) ORDER BY m.id")
      .all(membershipId,JSON.stringify(ids),JSON.stringify(ranges)) as {id:string;peerId:string;membershipId:string}[];
  }

  refreshCopies(peer:Peer):PairAttempt[]{
    const member=this.cooperationFor(peer.id);
    if(!member)return[];
    const states="('sending','runtimeQueued','held','unknown')";

    const child=peer.kind==='subagent'?1:0;
    if(!this.roomLedger)return statement(this.db,'SELECT '+attemptFields+
      ' FROM messages WHERE pair_id=? AND recipient=? AND (state IN '+states+" OR state='accepted' AND (attempts>0 OR ?))").all(member.id,peer.id,child) as PairAttempt[];
    if(!member.membershipId)throw new BridgeError('delivery_unsettled','当前收件资格无法核实，未停止原会话。');
    const rows=statement(this.db,'SELECT d.message_id AS id,d.room_id AS pairId,m.sender_id AS "from",d.peer_id AS "to",d.attempts,d.delivery_epoch AS epoch,d.state,m.created_at AS createdAt,d.updated_at AS updatedAt'+
      roomDeliverySource+' WHERE d.membership_id=? AND (d.state IN '+states+" OR d.state='accepted' AND (d.attempts>0 OR ?))").all(member.membershipId,child) as PairAttempt[];

    const accepted=rows.some(row=>row.state==='unknown')?this.setting<AcceptedRefresh>('codexRefreshAccepted:'+peer.id):undefined;
    const retired=accepted&&accepted.sessionId===peer.sessionId&&accepted.membershipId===member.membershipId?accepted.copies:undefined;
    return rows.filter(row=>{
      if(row.state!=='unknown')return true;
      const prior=retired?.[row.id];
      if(prior&&prior.attempts===row.attempts&&prior.epoch===row.epoch&&prior.updatedAt===row.updatedAt)return false;
      const copy=this.rooms.delivery({messageId:row.id,membershipId:member.membershipId!});
      return !copy||!this.rooms.isRetiredUnknown(copy,peer.sessionId);
    });
  }
  restartUnsettled(peerId:string,absent?:ReadonlySet<string>,options:{verifiedUnknown?:ReadonlyMap<string,{attempts:number;updatedAt:number}>;checkUnknown?:boolean}={}):{id:string;state:string}|undefined{
    const member=this.cooperationFor(peerId);
    if(!member)return;
    return this.memberRestartUnsettled(member,peerId,options.verifiedUnknown,options.checkUnknown!==false,false,absent);
  }
  subagentRestartUnsettled(peerId:string,options:{verifiedUnknown?:ReadonlyMap<string,{attempts:number;updatedAt:number}>;checkUnknown?:boolean}={}):{id:string;state:string}|undefined{
    return this.restartUnsettled(peerId,undefined,options)??this.pendingFacts(peerId).map(message=>({id:message.id,state:'accepted'}))[0]??
      (this.cooperationFor(peerId)?.kind==='room'?this.rooms.pendingGroupActivity(peerId,{includePaused:true}).map(({message})=>({id:message.id,state:'accepted'}))[0]:undefined);
  }
  partnerRestartUnsettled(pairId:string,recipientId:string,verifiedUnknown?:ReadonlyMap<string,{attempts:number;updatedAt:number}>,checkUnknown=true):{id:string;state:string}|undefined{
    const member=this.cooperationFor(recipientId);
    if(member?.id!==pairId)return;
    return this.memberRestartUnsettled(member,recipientId,verifiedUnknown,checkUnknown,true);
  }
  private memberRestartUnsettled(member:CooperationMembership,peerId:string,verifiedUnknown:ReadonlyMap<string,{attempts:number;updatedAt:number}>|undefined,
    checkUnknown:boolean,includeClaimed:boolean,absent?:ReadonlySet<string>):{id:string;state:string}|undefined{
    const {membershipId}=member;
    const where=" AND (state IN ('sending','runtimeQueued','held','unknown')"+(includeClaimed?" OR (state='accepted' AND attempts>0)":'')+')';
    const rows=membershipId?
      statement(this.db,'SELECT message_id AS id,state,attempts,updated_at FROM message_recipients WHERE membership_id=?'+where).all(membershipId):
      statement(this.db,'SELECT id,state,attempts,updated_at FROM messages WHERE pair_id=? AND recipient=?'+where).all(member.id,peerId);
    const unsettled=rows.find(row=>{
      if(absent?.has(String(row.id))&&['unknown','runtimeQueued'].includes(String(row.state)))return false;
      if(row.state!=='unknown')return true;
      const copy=membershipId&&this.rooms.delivery({messageId:String(row.id),membershipId});
      if(copy&&this.rooms.isRetiredUnknown(copy,this.getPeer(peerId)?.sessionId??null))return false;
      if(!checkUnknown)return false;
      const proof=verifiedUnknown?.get(String(row.id));
      return !proof||proof.attempts!==row.attempts||proof.updatedAt!==row.updated_at;
    });
    return unsettled?{id:String(unsettled.id),state:String(unsettled.state)}:undefined;
  }
  private get pendingPairSource():string{
    return this.roomLedger?pairRoomPendingSource:legacyPendingSource;
  }
  hasPendingPairMessage(peerId:string):boolean{
    return !!statement(this.db,'SELECT 1'+this.pendingPairSource+' AND m.recipient=? LIMIT 1').get(peerId);
  }
  pending(peerId?: string): Message[] {return statement(this.db,'SELECT '+joinedMessageFields+this.pendingPairSource+(peerId?' AND m.recipient=?':'')+' ORDER BY m.rowid').all(...(peerId?[peerId]:[])).map(messageFrom);}
  pendingFacts(peerId?:string):PendingMessageFacts[]{return statement(this.db,'SELECT m.id,m.pair_id,m.recipient,m.attempts'+this.pendingPairSource+(peerId?' AND m.recipient=?':'')+' ORDER BY m.rowid').all(...(peerId?[peerId]:[])).map(row=>({id:row.id as string,pairId:row.pair_id as string,to:row.recipient as string,attempts:row.attempts as number}));}
  pendingRecipients():string[]{return statement(this.db,'SELECT DISTINCT m.recipient'+this.pendingPairSource).all().map(row=>row.recipient as string);}
  firstPendingId(peerId:string,after=0):string|undefined{return statement(this.db,'SELECT m.id'+this.pendingPairSource+' AND m.recipient=? AND m.rowid>? ORDER BY m.rowid LIMIT 1').get(peerId,after)?.id as string|undefined;}
  unsettledWakeMessages(peerId:string,member:CooperationMembership,anchor:string,after:number,through?:number,maintenance=false):boolean{
    const args=through===undefined?[anchor]:[after,through];

    if(this.roomLedger){
      if(!member.membershipId)return true;
      const range=through===undefined?'d.message_id=?':'m.accepted_order>? AND m.accepted_order<=?';
      return !!statement(this.db,'SELECT 1 FROM message_recipients d JOIN room_messages m ON m.id=d.message_id'+
        ' WHERE d.membership_id=? AND '+range+' AND d.state IN ('+unsettledParameters+')'+
        (maintenance?" AND (d.state!='accepted' OR d.attempts>0)":'')+' LIMIT 1')
        .get(member.membershipId,...args,...unsettledStates);
    }
    const range=through===undefined?'id=?':'rowid>? AND rowid<=?';
    return !!statement(this.db,'SELECT 1 FROM messages WHERE pair_id=? AND recipient=? AND '+range+
      ' AND state IN ('+unsettledParameters+')'+(maintenance?" AND (state!='accepted' OR attempts>0)":'')+' LIMIT 1').get(member.id,peerId,...args,...unsettledStates);
  }
  hasPendingInRange(peerId:string,after:number,through:number):boolean{
    return !!statement(this.db,'SELECT 1'+this.pendingPairSource+' AND m.recipient=? AND m.rowid>? AND m.rowid<=? LIMIT 1').get(peerId,after,through);
  }
  lastPendingOrder(peerId:string,at?:number):number{
    const sql='SELECT max(m.rowid) AS last'+this.pendingPairSource+' AND m.recipient=?';
    const row=at===undefined?statement(this.db,sql).get(peerId):statement(this.db,sql+' AND m.created_at<=?').get(peerId,at);
    return Number(row?.last??0);
  }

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
  unsettledDeliveryFacts(pairId:string,senderId:string):{id:string;state:string}[]{
    const sql=this.roomLedger?'SELECT m.id,d.state'+pairRoomDispatchSource+
      " WHERE d.room_id=? AND m.sender_id=? AND d.state IN ('accepted','sending','runtimeQueued','held','unknown') AND "+visibleDelivery+" ORDER BY m.id":
      "SELECT id,state FROM messages WHERE pair_id=? AND sender=? AND state IN ('accepted','sending','runtimeQueued','held','unknown') ORDER BY id";
    return statement(this.db,sql).all(pairId,senderId).map(row=>({id:row.id as string,state:row.state as string}));
  }

  pairAttempt(id:string,expected?:PairClaim):PairAttempt|undefined{
    const row=statement(this.db,'SELECT '+attemptFields+' FROM messages WHERE id=?').get(id) as PairAttempt|undefined;
    if(!expected||row?.attempts===expected.attempts&&row.epoch===expected.epoch)return row;
  }
  pairOrigin(id:string,peerId:string,expected:PairClaim):{sessionId:string;configHome?:string}|undefined{
    if(!expected.epoch)return;
    const binding=this.bindings.context(peerId,expected.epoch);
    if(binding)return binding;

    const origin=this.setting<PairClaim&{sessionId:string;configHome?:string}>('pairDelivery:'+id);
    if(origin?.sessionId&&origin.attempts===expected.attempts&&origin.epoch===expected.epoch)return origin;
  }
  pairEnvelopeMessage(uuid:string):Message|undefined{
    const original=this.getMessage(uuid);
    if(original)return original.attempts===1?original:undefined;

    const family='pairEnvelope';
    const row=statement(this.db,'SELECT key FROM settings WHERE key>=? AND key<? AND value=?')
      .get(...familyRange(family),JSON.stringify(uuid));
    if(row)return this.getMessage(String(row.key).slice(family.length+1));
  }
  private participantsEnabled(from:string,to:string):boolean{
    return memberEnabled(this,this.peer(from))&&memberEnabled(this,this.peer(to));
  }
  claim(id:string):boolean{return !!this.claimPair(id);}
  claimPair(id:string,attempts?:number,endpoint?:Endpoint):PairClaim|false{
    if(!this.committedEffects)return this.transaction(()=>this.claimPair(id,attempts,endpoint));
    const row=this.pairAttempt(id);
    if(!row||row.state!=='accepted'||attempts!==undefined&&row.attempts!==attempts||!this.participantsEnabled(row.from,row.to))return false;
    const binding=this.bindings.current(row.to),route=endpoint??(!binding?this.endpoint(row.to):undefined),recipient=this.peer(row.to);
    const epoch=binding?.epoch??route?.epoch??null;
    if(binding?.transitioning||endpoint&&(endpoint.peerId!==row.to||!endpoint.active||endpoint.pendingContext||
      !recipient.sessionId||binding&&binding.sessionId!==recipient.sessionId||
      endpoint.bindingEpoch!==binding?.epoch||!endpoint.epoch||!epoch))return false;
    if(this.roomLedger){
      const delivery=this.roomLedger.deliveryFor(id,row.to);
      if(!delivery||!this.roomLedger.claim(delivery,epoch,row.attempts))return false;
    }else if(!statement(this.db,`UPDATE messages SET state='sending',delivery_epoch=?,attempts=attempts+1,updated_at=?
      WHERE id=? AND state='accepted' AND attempts=? AND EXISTS(SELECT 1 FROM pairs WHERE id=messages.pair_id AND paused=0 AND archived=0)`)
      .run(epoch,Date.now(),id,row.attempts).changes)return false;
    if(!this.roomLedger)this.deliveryChanged(row.to);
    const claim:PairClaim={attempts:row.attempts+1,epoch};

    this.setSetting('pairDelivery:'+id,{...claim,effect:effectReader(this,row.pairId,row.to).delivery(row.from),
      ...(!binding&&recipient.sessionId&&route?{sessionId:recipient.sessionId,configHome:route.configHome}:{})});
    if(recipient.host==='claude'&&claim.attempts>1){
      claim.nativeUuid=randomUUID();this.setSetting('pairEnvelope:'+id,claim.nativeUuid);
    }
    return claim;
  }
  retireQueuedDelivery(proof:PairAttempt,evidence:string):PairAttempt|undefined{
    if(!this.committedEffects)return this.transaction(()=>this.retireQueuedDelivery(proof,evidence));

    const {id}=proof,row=this.pairAttempt(id,proof);
    if(!row||row.state!==proof.state||row.updatedAt!==proof.updatedAt||!this.participantsEnabled(row.from,row.to))return;
    if(row.state==='unknown')return row;
    if(row.state!=='runtimeQueued')return;
    const [table,column]=this.roomLedger?['message_recipients','message_id']:['messages','id'];
    const updatedAt=Date.now();
    statement(this.db,"UPDATE "+table+" SET state='unknown',evidence=?,error=NULL,updated_at=? WHERE "+column+"=?").run(evidence,updatedAt,id);

    if(this.roomLedger)deleteSetting(this.db,'roomPastDelivery:'+id);
    this.event('message.state',{messageId:id,state:'unknown',evidence},[row.from,row.to]);
    return{...row,state:'unknown',updatedAt};
  }
  transition(id: string,state: DeliveryState,evidence?: string,error?: string): void {
    const message=this.message(id);
    if(message.state==='unknown'&&state==='accepted')return;
    this.changeDelivery(message,state,evidence,error);
  }

  retryPair(id:string):void{
    const message=this.message(id),pair=this.pairFor(message.to);
    if(message.state!=='unknown')throw new BridgeError('not_uncertain','仅允许人工重试 unknown 消息。');
    if(pair?.id!==message.pairId||pair.paused||!this.participantsEnabled(message.from,message.to))
      throw new BridgeError('pair_unavailable','原配对已归档、暂停或关闭，无法重试该消息。');
    this.changeDelivery(message,'accepted','用户显式要求重试，目标可能已经收到原消息');
  }
  readPairMessage(id:string,recipient:string,evidence:string):void{
    const message=this.getMessage(id);
    if(message?.to!==recipient)return;
    const current=this.pairFor(recipient)?.id===message.pairId&&memberEnabled(this,this.peer(message.from));
    this.changeDelivery(message,'contextObserved',evidence,undefined,undefined,current);
  }
  observePairContext(message:Message,expected:PairClaim,evidence:string,currentContext:boolean):boolean{
    return this.changeDelivery(message,'contextObserved',evidence,undefined,expected,currentContext);
  }
  settlePairAttempt(id:string,expected:PairClaim,result:DeliveryState|'dropped',evidence?:string,error?:string):boolean{
    if(!this.committedEffects)return this.transaction(()=>this.settlePairAttempt(id,expected,result,evidence,error));
    const row=this.pairAttempt(id,expected);
    if(!row||row.state==='accepted'||result!=='accepted'&&!this.participantsEnabled(row.from,row.to))return false;
    if(row.state==='sending'&&(result==='accepted'||result==='dropped')){
      const deadline=this.roomLedger?.closedDeadline(id);
      if(deadline!==undefined&&deadline<=Date.now()){this.expirePairClaim(id,expected);return false;}
    }
    if(result==='dropped'){
      const pair=this.pairFor(row.to),endpoint=this.endpoint(row.to);
      if(!expected.epoch||!endpoint||expected.epoch!==(endpoint.bindingEpoch??endpoint.epoch)||
        pair?.id!==row.pairId||pair.paused||!['sending','unknown'].includes(row.state)||
        this.pairOrigin(id,row.to,expected)?.sessionId!==this.peer(row.to).sessionId)return false;
    }else if(result!=='contextObserved'&&row.state!=='sending'&&
      !(row.state==='unknown'&&['held','runtimeQueued','refused'].includes(result)))return false;
    return this.changeDelivery(this.message(id),result==='dropped'?'accepted':result,evidence,error,expected);
  }
  acknowledgePairQueue(message:Message,expected:PairClaim,evidence:string):boolean{
    return this.changeDelivery(message,'runtimeQueued',evidence,undefined,expected);
  }
  private changeDelivery(message:Message,state:DeliveryState,evidence?:string,error?:string,expected?:PairClaim,currentContext=true):boolean{
    const {id,state:before}=message;

    if(!canTransitionDelivery(before,state))return false;
    const clearPast=this.roomLedger&&state!=='unknown'&&(before==='sending'||before==='unknown');
    if((clearPast||state==='runtimeQueued'&&expected)&&!this.committedEffects)return this.transaction(()=>this.changeDelivery(message,state,evidence,error,expected,currentContext));
    const [table,column]=this.roomLedger?['message_recipients','message_id']:['messages','id'],now=Date.now();
    const changed=statement(this.db,'UPDATE '+table+' SET state=?,evidence=?,error=?,updated_at=? WHERE '+column+'=? AND state=?'+
      (expected?' AND attempts=? AND delivery_epoch IS ?':'')).run(state,evidence??null,error??null,now,id,before,
        ...(expected?[expected.attempts,expected.epoch]:[]));
    if(!changed.changes)return false;

    if(clearPast){
      deleteSetting(this.db,'roomPastDelivery:'+id);
      if(before==='unknown'){
        const [copy]=this.rooms.deliveries(id);
        if(copy)this.rooms.clearUnknownProofs(copy);
      }
    }
    this.recordDeliveryTransition({...message,state,updatedAt:now,evidence:evidence??null,error:error??null},before,expected,currentContext);
    return true;
  }


  private firstDeliveryProof(id:string,recipient:string,attempts:number,before:DeliveryState,state:DeliveryState,verifiedQueue:boolean):boolean{
    const queued=state==='runtimeQueued'&&verifiedQueue;
    if(!queued&&state!=='contextObserved'&&!(state==='responded'&&before==='runtimeQueued'))return false;
    if(!queued&&(before==='sending'||!attempts))return true;
    const key='deliveryCredit:'+id,credits=this.setting<Record<string,number>>(key);
    if(credits?.[recipient]===attempts)return false;
    if(queued)this.setSetting(key,{...credits,[recipient]:attempts});
    return true;
  }
  private recordDeliveryTransition(message:Message,previous:DeliveryState,expected?:PairClaim,currentContext=true):void{
    const {id:messageId,state,evidence,error}=message;
    if(state==='contextObserved'||state==='unknown')this.roomLedger?.reconcilePastDeliveries({peerId:message.to,messageId,state});
    this.event('message.state',{messageId,state,evidence:evidence??undefined,error:error??undefined},[message.from,message.to]);
    if(!currentContext||!this.firstDeliveryProof(messageId,message.to,message.attempts,previous,state,!!expected)||!this.onDeliveryObserved)return;

    const origin=message.attempts?this.setting<PairClaim&{effect?:DeliveryScope}>('pairDelivery:'+messageId):undefined;
    const effect=message.attempts?origin?.attempts===message.attempts&&this.pairAttempt(messageId,origin)?origin.effect:undefined:
      effectReader(this,message.pairId,message.to).delivery(message.from);
    if(effect)this.afterCommit('delivery_observed',()=>this.onDeliveryObserved?.(message,effect));
  }

  interruptedDeliverySnapshot():{pairs:readonly Pair[];sending:ReadonlyMap<string,number>}{
    const pairs=this.pairs(),sending=new Map(pairs.flatMap(pair=>[pair.codex,pair.claude].map(id=>[id,this.deliveryCounts(pair.id,id).sending] as const)));
    return{pairs,sending};
  }
  recover(retained?:Parameters<RoomLedger['recoverRoomDeliveries']>[1]): void {
    this.roomLedger?.recoverRoomDeliveries(Date.now(),retained);
    if(this.roomLedger)this.transaction(()=>this.roomLedger!.reconcilePastDeliveries());
    this.recoverPairDeliveries();
  }
  private expirePairClaim(id:string,claim:PairClaim):void{
    this.transaction(()=>{
      const row=this.pairAttempt(id,claim);
      if(row?.state==='sending'&&this.participantsEnabled(row.from,row.to))
        this.transition(id,'unknown',undefined,'原端点关闭后未收到提交结果，需要核对原生历史');
    });
  }
  private recoverPairDeliveries(enabledPeer?:string):void{

    const rows=statement(this.db,"SELECT id,sender,recipient FROM messages WHERE state='sending'"+
      (enabledPeer?` AND EXISTS(SELECT 1 FROM peers p WHERE p.id IN (messages.sender,messages.recipient)
        AND (p.id=? OR CASE WHEN json_valid(p.data) THEN json_extract(p.data,'$.rootPeerId')=? END))`:''))
      .all(...(enabledPeer?[enabledPeer,enabledPeer]:[]));
    for(const row of rows)this.faults.sync('message_recover:'+row.id,()=>this.transaction(()=>{
      if(this.participantsEnabled(row.sender as string,row.recipient as string))
        this.transition(row.id as string,'unknown',undefined,'提交确认中断，需要核对目标历史');
    }));
  }
}
