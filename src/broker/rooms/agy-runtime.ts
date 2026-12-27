import {roomMemberName} from './presentation.js';
import {agyTranscriptFile,storedAgyTranscript,type AgyReceiptSource} from './agy-receipt-source.js';
import {agyHookDeadlines,selectAgyBatch} from './agy-midturn.js';
import {recordTipOmission,type TipOmission} from './completion-tip.js';
import {recordClosedAgyGeneration} from './agy-closure.js';
import type {AgyResumeRejection} from './agy-history.js';
import {startupRouteStatus} from '../startup-routes.js';
import {applyStatusVisibility} from '../../shared/status-visibility.js';
import {recoveryExit,type RecoveryExit} from '../../shared/recovery-exit.js';
import {AgyRoomCustody,restoreAgyCursor,restoreAgyPrompt,type AgyPromptCommand,type AgyRoomCheckpoint} from './agy-custody.js';
import {agyRecoveryFailure,agyRecoveryText,type AgyRecoveryFailure} from './agy-recovery-status.js';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {RoomWakeAdmission,type RoomWakeGrant} from './wake-admission.js';
import {roomNoticeTurn} from '../health/room-notice-turn.js';
import {agyProviderScope,forgetRoomProvider,recordRoomProvider} from '../recovery/room-provider.js';
import {payloadWakeWork} from './wake-policy.js';
import {isDeepStrictEqual} from 'node:util';
import type {
  AgyHostOps,AgyMemberScope,AgyNativeDecision,AgyNativeRequest,AgyNativeReplyInput,AgyOpenResult,AgyPromptContent,AgyPromptReceipt,
  AgyReadyState,AgyRecoveryBlock,AgyRoute,AgyRuntimeEvents,AgyStdioMcpServer,AgyTranscriptRoot,AgyTurnProgress,AgyOpeningHolder,AgyStopSubmission,
} from '../../hosts/agy/contracts.js';
import type {RoomReceiptToken} from '../../hosts/host-contract.js';
import {scopeKey} from '../../hosts/agy/runtime-record.js';
import {pruneTerminalResults,terminalResults} from '../../hosts/agy/holder-archive.js';
import {AGY_HOOK_NODE_ENV,createAgyLaunchHookBundle,createTranscriptCursor,initTranscriptCursorAtEnd,isAgyTranscriptCursorUnchanged,matchesExecutableImage,matchesOfficialHookArgs,matchesOfficialHookImage,matchesOfficialHookShell,readAgyTranscriptChunk,removeAgyLaunchHookBundle,resolveSafeAgyTranscriptPath,scanAgyTranscriptBatches,scanAgyTranscriptBatchesAsync,type AgyLaunchHookBundle,type AgyTranscriptBatchKind,type AgyTranscriptCursor} from '../../hosts/agy/hook-bundle.js';
import {batchKey,claimRoomBatch,failRoomBatch,matchesOrderedIds,observeRoomBatch,readVerifiedRoomBatch,sameAttempt,saveRoomBatch,withdrawRoomBatch,type BatchReceipt,type RoomBatchTarget} from './batch-receipt.js';
import {processAncestors,processArguments} from '../../process/process.js';
import {processStartWallClock} from '../../process/process-wall-time.js';
import {BridgeError} from '../../shared/errors.js';
import {hookBudget,remainingTime} from '../../shared/time-budget.js';
import type {ImageAdmissionRejection} from '../../shared/image-admission.js';
import {IMAGE_LIMITS} from '../../media/contracts.js';
import {runtimeNoticeText,type RuntimeNotice} from '../health/contracts.js';
import type {RetainedNoticeAttempts} from '../health/delivery.js';
import type {DeliveryTurnEvidence,TurnHealth} from '../health/turn-health.js';
import type {Room,RoomDelivery,RoomMember,RoomMessage} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {RoomPendingActivity} from '../../storage/rooms.js';
import type {Actor,BridgeConfig,Endpoint,Peer,PeerState} from '../../types.js';
import {memberEnabled} from '../member-control.js';
import type {Takeover} from '../recovery/takeover.js';
import {authorizeAgyForegroundResume,finishAgyForegroundResume} from '../recovery/agy-resume.js';
import {agyLaunch,agyLaunchFingerprint,sameAgyLaunch} from '../../hosts/agy/launch.js';
import {launchEntryFacts} from '../../shared/launch-entry.js';
import {launchEnvironment} from '../../hosts/launch-env.js';
import {AgyRpcError,classifyAgyProviderError} from '../../hosts/agy/stdio.js';
import {hasAgyAcpArguments} from '../../hosts/agy/acp-host.js';
import {AGY_PROVIDER_REVIEW,agyAuthPending,agyAuthRetryDelay,agyFailurePause,agyLegacyTransientPause,agyPauseBlocks,
  agyReconfigurationPending,agyRetryAt,agyRecoverySince,agyTransientProviderFailure,providerPauseWaiting,
  type AgyProviderReview,type AgyTurnFailure,type ProviderPause} from './agy-provider-state.js';
import {ProviderPauses,resetPause} from '../health/provider-pause.js';
import {agyOutsideBucket,agyUsageReset} from '../../hosts/provider-reset-signals.js';
import {hostEnabled} from '../../config/host-enabled.js';
import {agyStatusText,nativeRequestWithdrawal} from '../../integration/room-copy.js';
import {memberToolName} from './member-facts.js';
import {recommendedProfile} from '../profiles/frozen-profile.js';
import {nativeRequestReattaching,type NativeAnswer} from './native-user.js';
import {AgyUserRequests,type AgyNativeUserPort,type AgyUserOrigin} from './agy-user-requests.js';
import {agyOpeningStatus,agyStatusKey as statusKey,hasAgyReceipt,hasRecreation,recreation,restoreAgyReceipt,saveRecreation,stageAgyReceipt,type AgyRecreation} from './agy-receipt.js';
import type {MemberRuleAdoption,MemberRuleDelivery} from './instructions.js';
import {detachedFormationLaunch,finishFormationActivation,formationActivation,recordFormationFailure,updateFormationActivation,verifyFormationActivationOrigin,
  verifyFormationActivationTarget} from './formation-activation.js';

export type {AgyNativeUserPort,AgyUserOrigin} from './agy-user-requests.js';

export interface AgyRoomOriginal {message:RoomMessage;delivery:RoomDelivery}
export interface AgyRoomRender {content:readonly AgyPromptContent[];count:number;selected?:readonly AgyRoomOriginal[];imageScope?:string;imageCurrent?:()=>boolean;rules?:MemberRuleAdoption;contextRecovery?:true;tipOmission?:TipOmission}
export interface AgyMidturnRender {text:string;count:number;selected?:readonly AgyRoomOriginal[];shortIds:string[];tipOmission?:TipOmission}
export interface AgyHookEventInput {
  token:string;
  event:'PreInvocation';
  conversation_id:string;
  invocation_num?:number;
  initial_num_steps?:number;
  transcript_path?:string;
  hook_pid:number;
  started_at:number;
  monotonic_start_ms?:number;
}
export interface AgyRoomPorts {
  home?:string;
  custody?:AgyRoomCustody;
  wakeAdmission?:RoomWakeAdmission;
  historyMissing?(peer:Peer):boolean;
  syncTip?(peer:Peer):string|undefined;
  usage?(peer:Peer,tokens:number):void;
  compacted?(peer:Peer,id:string):void;
  pluginRevision?():string|undefined;
  profileSource?(peer:Peer):AgyTurnFailure['profileSource'];
  modelObserved?(peer:Peer,model:string|undefined):void;
  modelSelectionProtected?(peer:Peer):boolean;
  profilePending?(peer:Peer):boolean;
  prepareProfile?(peer:Peer):Promise<void>;
  registered?(open:AgyOpenResult,peer:Peer):void;
  rulesSubmitting?(route:AgyRoute,rules:MemberRuleAdoption):MemberRuleDelivery|undefined;
  rulesSettled?(route:AgyRoute,rules:MemberRuleDelivery|undefined,observed:boolean):void;
  completed?(route:AgyRoute,turnId?:string,work?:{roomMessageIds:string[];promptStep:number;lastWorkStep:number;mcpSteps:number[]}):void;
  midturnObserved?(route:AgyRoute,turnId:string,ids:readonly string[]):void;
  prepareWorkNotice?(peer:Peer,maxBytes:number):RuntimeNotice|undefined;
  wakeNotice?(peer:Peer,maxBytes:number,admit:boolean):RuntimeNotice|undefined;
  quotaUsage?(peer:Peer,image?:string):Promise<unknown>;
  pauses?:ProviderPauses;
  pauseChanged?():void;
  workNoticeOutcome?(peer:Peer,id:string,state:'pending'|'submitted'|'unknown',roomId:string,attemptId?:string):void;
  wakeWork(work:readonly RoomPendingActivity[]):readonly RoomPendingActivity[];

  render(open:AgyOpenResult,originals:readonly AgyRoomOriginal[],contextRecovery?:true,batchId?:string,review?:string):Promise<AgyRoomRender>;
  renderMidturn?(open:AgyOpenResult,originals:readonly AgyRoomOriginal[],batchId:string):AgyMidturnRender|undefined;
  hookConfig?():{entry:string;home:string;node?:string}|undefined;
  imageRejected?(route:AgyRoute,scopes:readonly string[],rejection:ImageAdmissionRejection):void;
  wake():void;
  authorizeOrigin?(message:RoomMessage,actor:Actor):AgyUserOrigin|undefined;
  nativeUser?:AgyNativeUserPort;
  mcpServers?(scope:AgyMemberScope,token:string):readonly AgyStdioMcpServer[];
  deliveryHeld?(message:RoomMessage,delivery:RoomDelivery,code:string,recoveryPossible?:true,failure?:AgyTurnFailure):void;
  recoveryBlocked?(senderId:string,route:AgyRoute,code:AgyRecoveryBlock,retryId?:string):void;
}

type StoredAgyFailure=AgyTurnFailure&{resumeRejection?:AgyResumeRejection|null;openSince?:number};
const visibleFailure=({resumeRejection:_,openSince:__,...failure}:StoredAgyFailure):AgyTurnFailure=>failure;

export interface StoredAgyRoomStatus {
  state:AgyReadyState|'starting'|'disabled';
  code?:string;
  nextAt?:number;
  failures?:number;
  recoveryPossible?:true;
  preparation?:true;
  turnFailure?:StoredAgyFailure;
  providerReview?:AgyProviderReview;

  openingGeneration?:string;

  preparingGeneration?:string;

  receivedSid?:true;
  rearmRequest?:{sessionId:string|null;emptyGeneration?:string};

  since?:number|null;
  memberId:string;
  membershipId:string;
}
export interface AgyRoomStatus extends Omit<StoredAgyRoomStatus,'since'|'providerReview'|'turnFailure'> {
  turnFailure?:AgyTurnFailure;
  providerReviewPending?:true;
  heldTools?:{count:number;lastAt:number;stale:boolean};
  canRearm?:boolean;
  exit?:RecoveryExit;
  toolActivity?:Live['counters']&{generation:string};
  retryIncidentId?:string;
  since?:number;
  providerPause?:ProviderPause;
  rearmPending?:true;
  profileSource?:AgyTurnFailure['profileSource'];
  profilePending?:true;
  recommendedModel?:string;
  modelSelectionProtected?:true;
  progress?:AgyTurnProgress;
  status_text?:{zh:string;en:string};
}
const agyConditionActive=(status:StoredAgyRoomStatus):boolean=>
  status.state!=='disabled'&&(!!status.rearmRequest||status.state==='starting'||status.state==='held'||
    status.state==='offline'&&(!!status.code||status.since!==undefined)||
    status.state==='ready'&&!!status.code&&(status.nextAt!==undefined||status.preparation===true));
export interface AgyActiveDeliveryCopy {
  readonly messageId:string;
  readonly topicId?:string;
  readonly attempts:number;
  readonly epoch:string;
}
export interface AgyActiveDelivery {
  readonly roomId:string;
  readonly membershipId:string;
  readonly sessionId:string;
  readonly generation:string;
  readonly startedAt:number;
  readonly progress?:AgyTurnProgress;
  readonly initialClaims:readonly AgyActiveDeliveryCopy[];
  readonly midturnOffered:readonly AgyActiveDeliveryCopy[];
  readonly midturnObserved:readonly AgyActiveDeliveryCopy[];
}
interface MidturnBatch {
  readonly kind?:'pickup';
  readonly notices?:readonly string[];
  readonly token:RoomReceiptToken;
  readonly messageIds:readonly string[];
  readonly claims:readonly AgyActiveDeliveryCopy[];
  readonly expectedStepIndex:number;
  settled:boolean;
  observed:boolean;
}
const MAX_HOOK_INVOCATION_STEP=64;
const pickupSteps=(unsettled:readonly MidturnBatch[])=>new Map(unsettled.flatMap(batch=>
  batch.kind==='pickup'?[[batch.token.id,{step:batch.expectedStepIndex,messages:batch.messageIds,notices:batch.notices}] as const]:[]));
export interface Live {
  heldCheckedAt?:number;
  evidence?:'evidence'|'departed';
  retireSince?:number;
  counters:{listed:number;verified:number;rejected:number;acpUpdates:number};
  pluginRevision?:string;
  opened:AgyOpenResult;
  token:string;
  hookToken?:string;
  hookBundle?:AgyLaunchHookBundle;
  transcriptCursor:AgyTranscriptCursor;
  reportedHookFaults:Set<string>;
  compacting?:true;
  resetting?:Promise<boolean>;
  recoveryBlock?:{code:AgyRecoveryBlock;notified:boolean};
  active?:{
    originMessageId:string;
    submittedAt?:number;
    minStepIndex:number;
    lastInvocationNum:number;
    pendingJumpInvNum?:number;
    jumpReported?:boolean;
    initialClaims:AgyActiveDeliveryCopy[];
    promptToken?:RoomReceiptToken;
    providerReview?:AgyProviderReview;
    providerBoundary?:string|null;
    providerScope?:string;
    reviewRevoked?:true;
    promptCursor:AgyTranscriptCursor;
    confirmedMessageIds:string[];
    pendingMidturnMessageIds:string[];
    imageScopes:Set<string>;
    roomActivity?:true;
    extraOriginalRead?:true;
    midturnBatches:Map<string,MidturnBatch>;
    transcriptPath?:string;
  };
  completedAt?:number;
  launchKey?:string;
  pendingLaunchRecycle?:true;
}
type OriginResolution={kind:'none'}|{kind:'stale'}|{kind:'unique';origin:AgyUserOrigin}|{kind:'ambiguous';origins:AgyUserOrigin[]};
const originKeyOf=(origin:AgyUserOrigin)=>[origin.peerId,origin.membershipId??'',origin.sessionId,origin.endpointEpoch,origin.bindingEpoch??''].join('\0');
interface Member {room:Room;member:RoomMember;peer:Peer;scope:AgyMemberScope}
type DeliveryClaim=RoomDelivery;
const gate=()=>new BridgeError('agy_room_changed','AGY 房间成员、配置或上下文已改变。');
const claimChanged=()=>new BridgeError('agy_claim_changed','房间投递领取已改变。');
const roomState:Record<AgyRoomStatus['state'],PeerState>={
  starting:'starting',disabled:'offline',offline:'offline',held:'unknown',busy:'busy',waiting_user:'needsHuman',ready:'ready'
};
const codeOf=(error:unknown)=>error instanceof BridgeError?error.code:'agy_unavailable';
const permanentHold=new Set(['agy_previous_unresolved','agy_open_conflict','agy_session_unverified','agy_sid_unsaved','agy_sid_memory',
  'agy_protocol_version','agy_resume_unsupported']);
const sameRoute=(a:AgyRoute,b:AgyRoute)=>scopeKey(a)===scopeKey(b)&&a.generation===b.generation&&a.sessionId===b.sessionId;

export const agyExecutable=(config:BridgeConfig,home?:string):string=>agyLaunch(config,home).executable;





export class AgyRoomRuntime {
  private readonly live=new Map<string,Live>();
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly openings=new Map<string,AbortController>();
  private readonly lostReceipts=new Map<string,{id:string;holder:AgyOpeningHolder}>();
  private readonly openingCounters=new Map<string,Live['counters']>();
  private nextPluginCheck=0;
  private readonly closes=new Map<string,Promise<boolean>>();
  private readonly userRequests:AgyUserRequests;
  private readonly custody?:AgyRoomCustody;
  private readonly attaching=new Map<string,Promise<void>>();
  private readonly retries=new Map<string,{after:number;failure?:AgyRecoveryFailure}>();
  private readonly disconnected=new Map<string,number>();
  private readonly resting=new Set<string>();
  private stopping=false;
  private draining=false;
  private readonly pauses:ProviderPauses;
  private quotaCheckedAt=-Infinity;
  private quotaUsageInFlight=false;
  readonly events:AgyRuntimeEvents;
  private readonly wakeAdmission:RoomWakeAdmission;

  constructor(private readonly store:Store,private readonly config:BridgeConfig,private readonly adapter:AgyHostOps,
    private readonly ports:AgyRoomPorts){
    this.wakeAdmission=ports.wakeAdmission??new RoomWakeAdmission(store,undefined,()=>config);
    this.custody=ports.custody;
    if(ports.home&&this.custody)store.faults.sync('agy_results_cleanup',()=>
      pruneTerminalResults(ports.home!,generation=>this.custody!.has(generation)));
    this.pauses=ports.pauses??new ProviderPauses(store);
    if(!ports.pauses)this.pauses.migrateAgy();
    this.userRequests=new AgyUserRequests(store,ports.nativeUser,config.questionTimeoutMs??600000,
      route=>!!this.current(route),route=>!!this.current(route,!this.custody),(...args)=>this.answerNative(...args),
      (route,code)=>{const current=this.current(route);if(current)this.setStatus(current,'waiting_user',{code});},ports.home,route=>this.detachApprovalRoute(route));
    this.events={
      custody:this.custody&&{
        current:()=>this.custody!.current(),
        save:snapshot=>this.custody!.save(snapshot),
        recovered:(scope,generation)=>this.recovered(scope,generation),
        detached:(scope,generation,error)=>this.detached(scope,generation,error),
        retired:(scope,generation)=>this.retireCheckpoint(scope,generation),
      },
      contextUsage:(route,tokens)=>{
        const current=this.current(route,true);
        if(current&&this.live.get(route.roomId)?.active)this.ports.usage?.(current.peer,tokens);
      },
      generationClosed:route=>recordClosedAgyGeneration(this.store,route),
      toolActivity:route=>{
        const entry=this.live.get(route.roomId);
        if(entry&&sameRoute(route,entry.opened.route))entry.counters.acpUpdates++;
      },
      stateChanged:(route,state)=>this.nativeState(route,state),
      providerInvalidated:route=>{
        const entry=this.live.get(route.roomId);
        if(!entry||entry.evidence==='departed'||!sameRoute(entry.opened.route,route))return;

        this.store.transaction(()=>{
          if(entry.active?.providerScope){
            delete entry.active.providerScope;
            this.custody?.update(route,entry.active);
          }
          if(this.find(route)?.peer.sessionId===route.sessionId&&this.store.activeEndpoints(route.memberId)
            .some(endpoint=>endpoint.mode==='agy-acp'&&endpoint.runtimeId===route.generation))
            forgetRoomProvider(this.store,route.memberId);
        });
      },
      profileObserved:(route,profile)=>{
        const current=this.current(route);
        if(!current)return;
        const peer=this.store.updatePeer(current.peer.id,{model:profile.model,effort:profile.effort});
        this.ports.modelObserved?.(peer,profile.model);
        this.launchInputsChanged();
      },
      profileOptionsObserved:(route,shape)=>{
        if(this.find(route))this.store.event('agy.profile.options',{memberId:route.memberId,membershipId:route.membershipId,...shape});
      },
      nativeRequest:request=>this.nativeRequest(request),
      nativeRequestClosed:(route,key)=>this.userRequests.close(route,key),
      diagnostic:()=>this.store.event('agy.native.diagnostic',{}),
    };
  }

  recoveryStatus(ids?:readonly string[]){
    if(!this.custody||this.stopping)return [];
    const now=Date.now();
    const rows:ReturnType<typeof startupRouteStatus>[]=[];
    for(const [generation,scope] of this.custody.scopes()){
      const {memberId,roomId}=scope;
      if(this.resting.has(generation)||ids&&!ids.includes(memberId))continue;
      const entry=this.live.get(roomId);
      const retiring=entry?.opened.route.generation===generation?entry.retireSince:undefined;
      if(retiring===undefined&&!this.disconnected.has(generation))continue;
      const row=this.custody.read(generation),since=row?.disconnectedAt??retiring;
      if(!row||since===undefined)continue;
      const member=this.find(scope);
      const ended=retiring!==undefined||this.originalEnded(scope,row.host.sessionId);
      if(!ended&&(!member||!this.enabled(member)||member.room.paused||this.store.setting('takeover:'+memberId)))continue;
      const failure=this.retries.get(generation)?.failure;
      if(!ended&&!failure){
        rows.push(startupRouteStatus(memberId,'claiming',since,now));
        continue;
      }

      const peer=!failure&&row.host.prompt&&(member?.peer??this.store.getPeer(memberId));
      const name=peer&&roomMemberName(peer);
      const exit=!ended&&member?recoveryExit({...member.room,membershipId:member.member.id},memberId):undefined;
      const copy=failure?agyRecoveryText(failure,!!row.host.holder?.pid,exit):name?
        {zh:`正在等「${name}」这一轮结束，其他成员不受影响。`,en:`Waiting for ${name} to finish this turn. Other members are unaffected.`,memberNamed:true}:
        {zh:'正在等待旧会话结束，其他成员不受影响。',en:'Waiting for the old session to end. Other members are unaffected.'};
      const status_text=applyStatusVisibility(copy,{since},now);
      rows.push({memberId,phase:'claiming',since,reason:copy.zh,quiet:status_text.quiet,status_text});
    }
    return rows;
  }

  recoverableClaims(notices?:RetainedNoticeAttempts){
    return this.custody?.recoverableClaims(route=>this.controls(route,route.sessionId)&&
      this.store.getPeer(route.memberId)?.sessionId===route.sessionId,Date.now(),notices);
  }


  recoverHolders():void{
    if(!this.custody||this.draining||this.stopping)return;
    for(const [generation,scope] of this.custody.scopes()){
      const {roomId}=scope;
      const attached=this.live.get(roomId)?.opened.route.generation===generation;
      if(attached&&!this.disconnected.has(generation)||this.openings.has(roomId)||this.closes.has(roomId))continue;
      if(this.resting.has(generation)){
        const member=this.find(scope);
        if(member&&(member.room.paused||!this.enabled(member)))continue;
        this.resting.delete(generation);
      }
      const deadline=this.disconnected.get(generation)??this.custody.disconnected(generation);
      this.disconnected.set(generation,deadline);
      if(deadline<=Date.now()){
        this.expireAttempt(generation);
        this.disconnected.set(generation,Infinity);
      }
      if(attached||this.attaching.has(generation)||(this.retries.get(generation)?.after??0)>Date.now()||this.jobs.has(roomId))continue;
      const row=this.custody.read(generation);if(!row)continue;
      const work=this.restoreHolder(row).catch(error=>{
        if(!this.stopping&&this.custody?.has(generation)){
          if(row.host.sessionId)this.userRequests.detach({...scope,sessionId:row.host.sessionId,generation});
          this.retryReattach(scope,generation,error);
        }
      }).finally(()=>this.attaching.delete(generation));
      this.attaching.set(generation,work);
    }
  }

  private retryReattach(scope:AgyMemberScope,generation:string,error:unknown):void{
    this.retries.set(generation,{after:Date.now()+5000,failure:agyRecoveryFailure(error)});
    this.store.faults.failed('agy_reattach:'+scope.memberId,error);
  }

  private controls(scope:AgyMemberScope,sessionId?:string):boolean{
    const member=this.find(scope);
    return !!member&&this.enabled(member)&&!member.room.paused&&!this.store.setting('takeover:'+scope.memberId)&&
      (!member.peer.sessionId||member.peer.sessionId===sessionId);
  }


  private departed(scope:AgyMemberScope):boolean{
    const original=this.store.rooms.members(scope.roomId,true).find(row=>row.id===scope.membershipId&&row.peerId===scope.memberId);
    return !!original&&(original.leftAt!==null||!!this.store.rooms.room(scope.roomId)?.archived);
  }

  private originalEnded(scope:AgyMemberScope,sessionId?:string){
    const session=this.find(scope)?.peer.sessionId;
    if(session)return sessionId&&session!==sessionId?'session_changed':undefined;
    return this.departed(scope)?'departed':undefined;
  }

  private holderAccess(scope:AgyMemberScope,sessionId?:string,expected?:string|null){
    if(this.controls(scope,sessionId??expected??undefined))return 'control';

    return this.originalEnded(scope,sessionId)?'departed':'evidence';
  }

  private async restoreHolder(row:AgyRoomCheckpoint):Promise<void>{
    const {host,launch}=row,{generation,scope}=host,{roomId,memberId}=scope;
    const restored=this.custody!.restore(row);
    if(!restored)throw gate();
    const {command}=restored;
    const access=this.holderAccess(scope,host.sessionId,launch.expectedSession);
    const route=host.sessionId?{...scope,generation,sessionId:host.sessionId}:undefined;
    if(access==='departed')this.userRequests.depart(scope,generation,this.departed(scope)?undefined:host.sessionId);
    let entry:Live|undefined;
    const replies=route?this.userRequests.replies(route):[];
    const receipt=async(receipt:AgyPromptReceipt)=>{
      if(this.holdersDetached||!entry||this.live.get(roomId)!==entry||!command||receipt.state==='submitted')return;
      const active=entry.active,notice=command.noticeId?{id:command.noticeId,attemptId:command.noticeAttemptId}:undefined;
      if(active){
        const claims=this.exactClaims(command);
        await this.settle(entry,active,command.route,claims,receipt,command.rules,notice,command.commandId);
        entry.active=undefined;
      }else if(notice)this.settleNotice(entry,notice,receipt,command.commandId);
    };
    const opened=await this.adapter.reattachOwned!(host,{access,commandId:command?.commandId,origin:command?.origin,replies,receipt});
    if(this.stopping||!this.custody!.has(generation)){
      if(opened)this.adapter.detachOwned?.(scope);
      return;
    }
    if(!opened){

      let results:ReturnType<typeof terminalResults>;
      if(this.ports.home)try{results=terminalResults(this.ports.home,host);}
      catch{

        this.store.event('agy.archive_unverified',{generation,memberId});
      }
      if(results?.sessionId&&!host.sessionId&&this.adapter.ownedSession(scope)!==results.sessionId){
        const holder=this.adapter.emptyHolder?.(scope,false);
        if(holder?.generation!==generation||!this.adapter.restoreReceipt)throw gate();
        this.adapter.restoreReceipt({...holder,sessionId:results.sessionId});
      }
      for(const reply of replies){
        if(this.holdersDetached)return;
        await reply.receipt(results?.reply(reply.commandId,reply.requestKey)??{state:'unknown',code:'agy_disconnected'});
      }
      if(this.holdersDetached)return;
      if(command&&route){
        if(this.live.has(roomId)||!host.capabilities)throw gate();
        const transcriptRoot=this.adapter.ownedTranscriptRoot?.(scope);
        entry={...launch,opened:{route,capabilities:host.capabilities,permission:'unknown',state:'offline',transcriptRoot},
          active:restoreAgyPrompt(command),evidence:access==='control'?undefined:access,
          counters:{listed:0,verified:0,rejected:0,acpUpdates:0},transcriptCursor:restoreAgyCursor(command),reportedHookFaults:new Set()};
        this.live.set(roomId,entry);
        try{await receipt(results?.prompt(command.commandId)??{state:'unknown',code:'agy_disconnected'});}
        finally{if(this.live.get(roomId)===entry)this.live.delete(roomId);}
      }
      if(this.holdersDetached)return;
      this.retireCheckpoint(scope,generation);
      if(results)this.store.afterCommit('agy_results_consumed',results.remove);
      return;
    }
    if(scopeKey(opened.route)!==scopeKey(scope)||opened.route.generation!==generation||
      host.sessionId&&opened.route.sessionId!==host.sessionId||this.live.has(roomId)||
      access!==this.holderAccess(scope,opened.route.sessionId)){
      this.adapter.detachOwned?.(scope);throw gate();
    }
    entry={...launch,opened,active:command&&restoreAgyPrompt(command),evidence:access==='control'?undefined:access,
      retireSince:access==='departed'?row.disconnectedAt??Date.now():undefined,
      counters:{listed:0,verified:0,rejected:0,acpUpdates:0},transcriptCursor:restoreAgyCursor(command),reportedHookFaults:new Set()};
    this.live.set(roomId,entry);

    const retry=this.retries.get(generation);
    if(retry)delete retry.failure;
    try{
      if(access==='control')this.store.transaction(()=>{
        const member=this.find(scope)!;
        if(hasAgyReceipt(this.store,scope))restoreAgyReceipt(this.store,this.adapter,scope);
        if(!member.peer.sessionId){
          if(launch.expectedSession||this.adapter.ownedSession(scope)!==opened.route.sessionId)throw gate();
          this.store.updatePeer(memberId,{sessionId:opened.route.sessionId,permission:opened.permission});
        }
        const activation=formationActivation(this.store,memberId);
        if(activation?.state==='submitted'&&activation.creationRuntimeId===generation){
          verifyFormationActivationTarget(this.store,memberId,activation);
          finishFormationActivation(this.store,memberId,activation);
        }
        this.ports.registered?.(opened,this.store.peer(memberId));
        finishAgyForegroundResume(this.store,opened.route);

        const prior=this.storedStatus(scope);
        const waiting=prior?.preparation&&prior.nextAt!==undefined&&prior.nextAt>Date.now();
        this.setStatus(member,opened.state,{openingGeneration:undefined,preparingGeneration:undefined,
          ...(prior?.state==='starting'&&prior.turnFailure?.phase==='open'?{turnFailure:undefined}:{}),
          ...(waiting?{preparation:true,code:prior.code,nextAt:prior.nextAt,failures:prior.failures}:{}),
          ...(opened.state==='held'?{code:this.heldCode(opened.route)}:{})});
      });
      this.adapter.activateOwned(opened.route);
      this.ports.wake();
    }catch(error){
      this.live.delete(roomId);this.adapter.detachOwned?.(scope);throw error;
    }
  }

  private exactClaims(command:AgyPromptCommand,includeMidturn=false):RoomDelivery[]{
    const {route}=command;
    const copies=command.active?.initialClaims.slice()??[];
    if(includeMidturn)for(const batch of command.active?.midturnBatches??[])if(!batch.settled)copies.push(...batch.claims);
    return copies.flatMap(copy=>{
      const delivery=this.store.rooms.delivery({messageId:copy.messageId,membershipId:route.membershipId});
      return delivery&&delivery.epoch===route.generation&&delivery.attempts===copy.attempts&&copy.epoch===route.generation&&
        delivery.peerId===route.memberId&&delivery.roomId===route.roomId?[delivery]:[];
    });
  }


  private expireAttempt(generation:string):void{
    const command=this.custody!.expirable(generation);
    if(!command)return;
    this.store.transaction(()=>{
      for(const claim of this.exactClaims(command,true)){
        const saved=claim.state==='sending'?this.store.rooms.transition(claim,'unknown',{expected:claim,error:'agy_holder_disconnected'}):claim;
        if(saved?.state==='unknown'&&this.controls(command.route,command.route.sessionId)){
          const message=this.store.rooms.message(claim.messageId);
          if(message)this.ports.deliveryHeld?.(message,saved,'agy_disconnected');
        }
      }
      const notice=this.custody!.notice(command);
      if(command.grant&&(!command.noticeId||notice))this.wakeAdmission.settleRecovered(command.route.memberId,command.grant,false);

      const peer=notice?.submissionOpen&&this.store.getPeer(command.route.memberId);
      if(notice&&peer)this.ports.workNoticeOutcome?.(peer,notice.id,'unknown',command.route.roomId,command.noticeAttemptId);
      this.custody!.expire(command);
    });
  }

  private retireCheckpoint(scope:AgyMemberScope,generation:string):void{
    if(!this.custody?.current()||!this.custody.has(generation))return;
    const row=this.custody.read(generation);
    if(!row||scopeKey(row.host.scope)!==scopeKey(scope))return;
    this.store.transaction(()=>{
      this.expireAttempt(generation);
      this.userRequests.retire(scope,generation);
      this.custody!.retire(generation);
      this.store.rooms.recordSettlement(scope.membershipId);
    });
    this.disconnected.delete(generation);
    this.store.faults.recovered('agy_reattach:'+scope.memberId);
    this.resting.delete(generation);
    this.retries.delete(generation);
    const live=this.live.get(scope.roomId);
    if(live?.opened.route.generation===generation)this.live.delete(scope.roomId);
    if(row.launch.hookBundle)removeAgyLaunchHookBundle(row.launch.hookBundle);
  }


  private recovered(scope:AgyMemberScope,generation:string):void{
    if(!this.disconnected.has(generation))return;
    this.custody!.connected(generation);
    this.disconnected.delete(generation);
    this.retries.delete(generation);
    this.store.faults.recovered('agy_reattach:'+scope.memberId);
    this.ports.wake();
  }

  private detached(scope:AgyMemberScope,generation:string,error?:unknown):void{
    const entry=this.live.get(scope.roomId);
    if(entry?.opened.route.generation===generation){
      this.userRequests.detach(entry.opened.route);
      this.live.delete(scope.roomId);
    }
    if(!this.stopping&&this.custody?.has(generation)){
      this.disconnected.set(generation,this.custody.disconnected(generation));
      if(error)this.retryReattach(scope,generation,error);
      this.ports.wake();
    }
  }


  detachHolders():void{
    if(!this.custody)return;
    this.stopping=true;this.custody.seal();
    for(const work of this.openings.values())work.abort();
    for(const [,scope] of this.custody.scopes())this.adapter.detachOwned?.(scope);
    this.userRequests.cancelAll();
  }

  get holdersDetached():boolean{return !!this.custody&&!this.custody.current();}

  rememberOrigin(message:RoomMessage,actor:Actor):void{
    this.userRequests.remember(message,actor,this.ports.authorizeOrigin?.(message,actor));
  }

  private resolveActiveOrigin(roomId:string,active:NonNullable<Live['active']>):OriginResolution{
    const distinctAll=new Map<string,AgyUserOrigin>();
    const distinctLive=new Map<string,AgyUserOrigin>();
    let hasStale=false;
    for(const id of active.confirmedMessageIds){
      const state=this.userRequests.originState({id,roomId});
      if(state.kind==='absent')continue;
      const key=originKeyOf(state.origin);
      distinctAll.set(key,state.origin);
      if(state.kind==='live')distinctLive.set(key,state.origin);
      else hasStale=true;
    }

    let hasPendingStale=false;
    for(const id of active.pendingMidturnMessageIds){
      const state=this.userRequests.originState({id,roomId});
      if(state.kind==='absent')continue;
      const key=originKeyOf(state.origin);
      if(state.kind==='stale'){
        hasPendingStale=true;
        distinctAll.set(key,state.origin);
        hasStale=true;
      }else if(distinctAll.size>0&&!distinctAll.has(key)){
        distinctAll.set(key,state.origin);
        distinctLive.set(key,state.origin);
      }
    }
    if(distinctAll.size>1)return{kind:'ambiguous',origins:[...distinctAll.values()]};
    if(!distinctAll.size)return{kind:'none'};
    if(hasStale||hasPendingStale||distinctLive.size!==1)return{kind:'stale'};
    return{kind:'unique',origin:distinctLive.values().next().value!};
  }

  private submittedPrompt(peerId:string,allowPaused=false){
    const room=this.store.cooperationFor(peerId),entry=room&&this.live.get(room.id);
    if(!room||!entry)return;
    const {route}=entry.opened,{active}=entry,submittedAt=active?.submittedAt;
    if(!active||submittedAt===undefined||route.memberId!==peerId||route.membershipId!==room.membershipId||!this.current(route,allowPaused))return;
    const endpoint=this.store.endpoint(peerId);
    if(endpoint&&endpoint.runtimeId!==route.generation||this.adapter.promptInProgress&&!this.adapter.promptInProgress(route,active.originMessageId))return;
    return{entry,route,active,submittedAt};
  }

  activeTaskProvenance(peerId:string):{messageIds:readonly string[];user:OriginResolution}|undefined{
    const current=this.submittedPrompt(peerId);
    if(current)return{messageIds:current.active.confirmedMessageIds.slice(),user:this.resolveActiveOrigin(current.route.roomId,current.active)};
  }


  noteHistoryRead(peer:Peer,membershipId:string,messages:readonly {id:string;deliveries:readonly RoomDelivery[]}[]):void{
    const current=this.submittedPrompt(peer.id);
    if(!current||current.route.sessionId!==peer.sessionId||current.route.membershipId!==membershipId)return;
    const {route,active}=current;
    if(active.extraOriginalRead||!messages.some(({id,deliveries})=>!active.confirmedMessageIds.includes(id)&&
      !active.pendingMidturnMessageIds.includes(id)&&deliveries.some(copy=>copy.membershipId===membershipId)))return;
    this.custody?.update(route,{...active,extraOriginalRead:true});
    this.store.afterCommit('agy_history_read',()=>{active.extraOriginalRead=true;});
  }


  pickup(peer:Peer,token:RoomReceiptToken,step:number,claim:(promptId:string)=>readonly {id:string;claim:{attempts:number;epoch:string|null}}[],notices:readonly string[]=[]):void{
    const prompt=this.submittedPrompt(peer.id);
    if(this.draining||!prompt?.active.promptToken||prompt.route.sessionId!==peer.sessionId)throw gate();
    const {route,active}=prompt;
    const claims=claim(prompt.active.promptToken.id);
    if(claims.some(item=>item.claim.epoch!==route.generation))throw gate();
    const copies=claims.map(({id,claim})=>{
      const topicId=this.store.rooms.message(id)?.topicId;
      return{messageId:id,attempts:claim.attempts,epoch:route.generation,...(topicId?{topicId}:{})};
    });
    this.addMidturn(prompt.entry,active,{kind:'pickup',token,messageIds:copies.map(item=>item.messageId),
      notices,claims:copies,expectedStepIndex:step,settled:false,observed:false});
  }

  private addMidturn(live:Live,active:NonNullable<Live['active']>,batch:MidturnBatch):void{
    const {route,transcriptRoot}=live.opened;
    const midturnBatches=new Map(active.midturnBatches).set(batch.token.id,batch);
    const pendingMidturnMessageIds=[...active.pendingMidturnMessageIds,...batch.messageIds];
    this.custody?.update(route,{...active,midturnBatches,pendingMidturnMessageIds});
    this.store.afterCommit('agy_pickup',()=>{
      const unsettled=[...active.midturnBatches.values()].some(item=>!item.settled);
      active.midturnBatches.set(batch.token.id,batch);
      active.pendingMidturnMessageIds.push(...batch.messageIds);
      this.userRequests.sweep();

      const candidate=!unsettled&&this.transcriptCandidate(active,route,transcriptRoot);
      if(candidate)initTranscriptCursorAtEnd(candidate,route.sessionId,live.transcriptCursor,transcriptRoot,{force:true});
    });
  }


  activeDelivery(peerId:string):AgyActiveDelivery|undefined{
    const current=this.submittedPrompt(peerId,true);
    if(!current)return;
    const {route,active,submittedAt}=current;
    const progress=this.adapter.turnProgress(route);
    const midturnOffered:AgyActiveDeliveryCopy[]=[];
    const midturnObserved:AgyActiveDeliveryCopy[]=[];
    for(const batch of active.midturnBatches.values()){
      if(batch.observed){
        for(const copy of batch.claims)midturnObserved.push({...copy});
      }else if(!batch.settled){
        for(const copy of batch.claims)midturnOffered.push({...copy});
      }
    }
    return{
      roomId:route.roomId,
      membershipId:route.membershipId,
      sessionId:route.sessionId,
      generation:route.generation,
      startedAt:submittedAt,
      ...(progress?{progress:{...progress}}:{}),
      initialClaims:active.initialClaims.map(copy=>({...copy})),
      midturnOffered,
      midturnObserved,
    };
  }
  handoffReady(waiting?:Set<string>):boolean{

    if(this.custody&&[...this.live.values()].every(entry=>this.custody!.has(entry.opened.route.generation))){

      const launching=[...this.openings.keys()].filter(room=>!this.custody!.ownsRoom(room));
      for(const room of launching)waiting?.add('agy_opening:'+room);
      return !launching.length;
    }
    let ready=!this.jobs.size&&!this.closes.size;
    for(const entry of this.live.values()){
      const state=entry.opened.state;
      if(state==='ready'||state==='offline')continue;
      ready=false;
      waiting?.add('agy_'+state+':'+entry.opened.route.memberId);
    }
    if(waiting){
      const memberId=(roomId:string)=>this.live.get(roomId)?.opened.route.memberId??
        this.store.rooms.members(roomId).find(member=>this.store.getPeer(member.peerId)?.host==='agy')?.peerId;
      for(const id of this.jobs.keys())waiting.add('agy_job:'+(memberId(id)??'opening'));
      for(const id of this.closes.keys())waiting.add('agy_close:'+(memberId(id)??'closing'));
    }
    return ready;
  }

  handoffTurn(peerId:string):boolean{
    return !!this.submittedPrompt(peerId,true);
  }


  routeUsage(route:AgyRoute):'pending'|'live'|undefined{
    const entry=this.live.get(route.roomId);
    if(entry&&!sameRoute(entry.opened.route,route))return;
    if(this.jobs.has(route.roomId)||this.closes.has(route.roomId))return 'pending';
    if(entry)return entry.active?'pending':'live';
  }

  drain(paused:boolean):void{this.draining=paused;if(!paused)this.ports.wake();}

  private findLive(kind:'mcp'|'hook',token:string):Live|undefined{
    if(!token)return;
    return[...this.live.values()].find(value=>(kind==='mcp'?value.token:value.hookToken)===token);
  }

  private cleanupHookBundle(entry:Live):void{
    const bundle=entry.hookBundle;
    if(!bundle||this.custody?.has(entry.opened.route.generation))return;
    entry.hookBundle=undefined;
    removeAgyLaunchHookBundle(bundle);
  }

  private async waitForHolder(generation:string,timeout:number):Promise<void>{
    this.recoverHolders();
    const work=this.attaching.get(generation);
    if(!work)return;
    let timer:NodeJS.Timeout|undefined;
    try{await Promise.race([work,new Promise<void>(resolve=>{timer=setTimeout(resolve,timeout);})]);}
    finally{clearTimeout(timer);}
  }

  private detachApprovalRoute(route:AgyRoute){
    const entry=this.live.get(route.roomId);
    if(entry&&sameRoute(entry.opened.route,route)&&!entry.evidence&&this.custody?.has(route.generation))
      this.adapter.detachOwned?.(route);
  }

  private suspendedApproval(peerId:string,id:string,release=false){
    if(!this.custody||this.stopping||this.draining&&!release)return;
    const row=this.userRequests.byId(id,peerId);
    if(!row||row.withdrawn||row.reservation||row.decision)return;
    const {route}=row,host=this.custody.read(route.generation)?.host,member=this.find(route);
    if(!host||host.generation!==route.generation||scopeKey(host.scope)!==scopeKey(route)||host.sessionId!==route.sessionId||
      !member||member.peer.sessionId!==route.sessionId)return;
    const controlled=this.controls(route,route.sessionId);
    if(controlled&&!release)return;

    return{row,member,detach:()=>{if(!controlled)this.detachApprovalRoute(route);}};
  }

  releaseSuspendedApproval(peerId:string,actor:Actor,id:string,lease:string,reason?:'unrenderable'){
    const suspended=this.suspendedApproval(peerId,id,true);
    if(!suspended)return;
    this.userRequests.releaseSuspended(suspended.row,actor,{request_id:id,lease},reason);
    suspended.detach();
    return{pending:true};
  }


  saveSuspendedApproval(peerId:string,actor:Actor,answer:NativeAnswer,source:'mod'|'mcp'){
    const suspended=this.suspendedApproval(peerId,answer.request_id);
    if(!suspended)return;
    const {row,member}=suspended;
    this.userRequests.saveSuspended(row,actor,answer,source);
    suspended.detach();
    const what=row.kind==='permission'?'选择':'回答',label=roomMemberName(member.peer);
    return{applied:false,saved:true,user_text:`已保存你的${what}，「${label}」恢复后会自动提交。`,
      message:'Saved for the original request. It will be submitted automatically on resume if still valid. Do not ask again.'};
  }


  async reconnectApproval(peerId:string,id:string,lease?:string):Promise<void>{
    if(!this.custody)return;
    const pending=()=>{
      const row=this.userRequests.byId(id,peerId);
      if(lease&&row?.decision==='user')throw Object.assign(new BridgeError('native_request_submitted',
        '已收到这个请求的回答，正在核对结果。'),{uncertain:true,model_message:'Answer already received. Do not submit it again.'});
      const reason=row&&(row.withdrawn||this.originalEnded(row.route,row.route.sessionId));
      const withdrawn=row&&reason?{kind:row.kind,sessionChanged:reason==='session_changed'}:
        !row&&lease?this.store.withdrawnNativeRequest(id,peerId):undefined;
      if(withdrawn){
        const {zh,en}=nativeRequestWithdrawal(withdrawn.kind,!!lease,withdrawn.sessionChanged);
        throw Object.assign(new BridgeError('native_request_expired',zh),{user_text:zh,model_message:en});
      }
      if(!row||row.decision||row.reservation||lease&&row.lease?.id!==lease)return;
      const until=lease?row.lease!.expiresAt:row.expiresAt;
      if(until>Date.now()&&this.custody!.has(row.route.generation)){
        if(!this.controls(row.route,row.route.sessionId))throw nativeRequestReattaching();
        return{generation:row.route.generation,until};
      }
    };
    const original=pending();
    if(!original)return;
    await this.waitForHolder(original.generation,Math.min(1500,original.until-Date.now()));
    if(this.stopping||this.draining)throw nativeRequestReattaching();

    if(!this.ports.nativeUser?.hasRequest?.(id)&&pending()?.generation===original.generation)
      throw nativeRequestReattaching();
  }

  private async reconnectChild(kind:'mcp'|'hook',token:string,timeout:number):Promise<void>{
    if(!token||!this.custody||this.stopping||this.draining)return;
    for(const [generation] of this.custody.scopes()){
      const launch=this.custody.read(generation)?.launch;
      if(!launch||(kind==='hook'?launch.hookToken:launch.token)!==token)continue;
      return this.waitForHolder(generation,timeout);
    }
  }

  private async verifyOwnedChild(kind:'mcp'|'hook',token:string,childPid:number,childProcStart?:string,allowPaused=false,deadline?:number){
    if(kind==='mcp'&&!this.findLive(kind,token))await this.reconnectChild(kind,token,10000);
    const live=this.findLive(kind,token);
    if(!live||!allowPaused&&live.compacting)throw gate();
    const route=live.opened.route,member=this.current(route,allowPaused);
    if(!member)throw gate();
    const owned=this.adapter.ownedProcess(route);
    if(!owned)throw gate();
    const hookLimit=hookBudget('agy','PreInvocation').request;
    const ancestryTimeout=kind==='hook'?remainingTime(deadline,hookLimit):10000;
    const chain=await processAncestors(childPid,kind==='hook'&&!owned.customLaunch?6:24,ancestryTimeout);
    const ownedIdx=chain.findIndex((value,index)=>index>=1&&value.pid===owned.pid&&value.startedAt===owned.startedAt);
    const rejectProvenance=(reason:string,message:string):never=>{
      const err=new BridgeError('agy_mcp_unverified',message);
      if(kind==='hook'){
        const faultKey='provenance:'+reason;
        if(!live.reportedHookFaults.has(faultKey)){
          live.reportedHookFaults.add(faultKey);
          this.store.faults.failedOnce('agy_hook_provenance:'+route.generation+':'+reason,err);
          this.store.event('agy.hook.provenance_rejected',{roomId:route.roomId,memberId:route.memberId,generation:route.generation,reason,ownedIdx});
        }
      }
      throw err;
    };
    if(chain[0]?.pid!==childPid||(childProcStart!==undefined&&chain[0]?.startedAt!==childProcStart)||ownedIdx<1)
      rejectProvenance('ancestry','AGY 工具窗口不属于已核验的原生房间进程。');
    if(kind==='hook'){
      const bundle=live.hookBundle;
      if(!bundle)rejectProvenance('bundle_missing','AGY 钩子缺少启动归属证明。');


      if(!matchesOfficialHookImage(chain[0]?.image,bundle!))
        rejectProvenance('image','AGY 钩子进程映像不符合已配置的 runtime Node。');

      const agyIdx=owned.customLaunch?(process.platform==='win32'||/^(?:ba|z|da)?sh$/i.test(path.basename(chain[1]?.image??''))?2:1):
        owned.contained?ownedIdx-1:ownedIdx;
      const validDepth=process.platform==='win32'?agyIdx===2:(agyIdx===1||agyIdx===2);
      if(!validDepth)rejectProvenance('depth','AGY 钩子进程层级不符合原生钩子启动路径。');
      if(!owned.customLaunch&&owned.contained&&!matchesExecutableImage(chain[agyIdx]?.image,owned.executable))
        rejectProvenance('host_image','AGY 钩子宿主进程映像不符合已配置的原生程序。');
      const hasShell=agyIdx===2;
      const argTimeout=remainingTime(deadline,hookLimit);
      const [hookArgs,shellArgs,hostArgs]=await Promise.all([
        processArguments(chain[0]!,argTimeout),
        hasShell?processArguments(chain[1]!,argTimeout):Promise.resolve(undefined),
        owned.customLaunch?processArguments(chain[agyIdx]!,argTimeout):Promise.resolve(undefined),
      ]);
      if(!matchesOfficialHookArgs(hookArgs,bundle!))
        rejectProvenance('hook_argv','AGY 钩子进程参数不符合官方钩子入口。');
      if(hasShell&&(!shellArgs||!matchesOfficialHookShell(chain[1]!,shellArgs,bundle!)))
        rejectProvenance('shell_argv','AGY 钩子父进程不符合原生钩子启动外壳。');
      if(owned.customLaunch){
        const host=chain[agyIdx],pin=owned.pinnedAcpHost;
        if(!host||!matchesExecutableImage(host.image,owned.expectedNativeImage))
          rejectProvenance('wrapper_host_unverified','无法独立核验自定义启动程序的 AGY 钩子来源。');
        const validArgs=hostArgs&&hasAgyAcpArguments(hostArgs,[bundle!.dir]);
        if(!validArgs)rejectProvenance('host_argv','AGY 钩子宿主参数不符合本次 ACP 启动。');
        if(pin){
          if(host!.pid!==pin.pid||host!.startedAt!==pin.startedAt||!matchesExecutableImage(host!.image,pin.image))
            rejectProvenance('host_gen_mismatch','AGY 钩子不属于启动前固定的原生进程代次。');
        }else if(!owned.contained||agyIdx!==ownedIdx-1)
          rejectProvenance('wrapper_host_unverified','自定义启动程序的 AGY 来源尚未核验，消息将在轮次边界投递。');
      }
    }
    const current=this.current(route,allowPaused);
    if(!current||this.live.get(route.roomId)!==live||!allowPaused&&live.compacting)throw gate();
    const osStartMs=kind==='hook'&&chain[0]?.startedAt?(await processStartWallClock())(chain[0].startedAt):undefined;
    return{live,route,current,osStartMs};
  }

  mcpListed(token:string):void{
    const counters=this.openingCounters.get(token)??this.findLive('mcp',token)?.counters;
    if(counters)counters.listed++;
  }


  async mcpIdentity(token:string,bridgePid:number,bridgeProcStart:string){
    const {live,route,current}=await this.verifyOwnedChild('mcp',token,bridgePid,bridgeProcStart,false).catch(error=>{
      const counters=this.openingCounters.get(token)??this.findLive('mcp',token)?.counters;
      if(counters)counters.rejected++;
      throw error;
    });
    live.counters.verified++;
    return{peer:current.peer,actor:{host:'agy',memberId:current.peer.id,sessionId:route.sessionId,callId:randomUUID()} satisfies Actor,
      route,capabilities:live.opened.capabilities};
  }

  private batchTarget(route:AgyRoute,agyKind?:AgyTranscriptBatchKind):RoomBatchTarget{
    return{membershipId:route.membershipId,sessionId:route.sessionId,epoch:route.generation,transport:'agy',...(agyKind?{agyKind}:{})};
  }


  activePromptIds(peerId:string):ReadonlySet<string>|undefined{
    const room=this.store.cooperationFor(peerId),live=room&&this.live.get(room.id);
    if(!live||live.opened.route.memberId!==peerId||live.opened.route.membershipId!==room.membershipId)return;
    const active=live.active;
    if(!active||active.submittedAt===undefined||!active.initialClaims.length)return;
    if(this.adapter.promptInProgress&&!this.adapter.promptInProgress(live.opened.route,active.originMessageId))return;
    return new Set(active.initialClaims.map(copy=>copy.messageId));
  }


  transcriptSource(peer:Peer,membershipId:string):AgyReceiptSource|undefined{
    const room=this.store.cooperationFor(peer.id),fresh=this.store.getPeer(peer.id);
    if(room?.kind!=='room'||room.membershipId!==membershipId||!peer.sessionId||fresh?.host!=='agy'||
      fresh.sessionId!==peer.sessionId||!memberEnabled(this.store,fresh))return;
    const live=this.live.get(room.id);
    if(live){
      const {route,transcriptRoot:root}=live.opened;
      if(route.roomId!==room.id||route.memberId!==peer.id||route.membershipId!==membershipId||route.sessionId!==peer.sessionId)return;
      const generation=route.generation,activePath=live.active?.transcriptPath;
      const file=activePath??(root?agyTranscriptFile(root,peer.sessionId):undefined);
      if(!file)return;
      return{origin:'live',file,root,activePromptIds:this.activePromptIds(peer.id),
        current:()=>this.live.get(room.id)===live&&live.opened.route.generation===generation&&
          live.opened.transcriptRoot===root&&live.active?.transcriptPath===activePath};
    }
    const scope={roomId:room.id,memberId:peer.id,membershipId};
    try{return storedAgyTranscript(this.store,fresh,scope,this.adapter,this.ports.home,()=>!this.live.has(room.id));}
    catch{return;}
  }

  private transcriptCandidate(active:NonNullable<Live['active']>,route:AgyRoute,transcriptRoot?:AgyTranscriptRoot):string|undefined{
    if(active.transcriptPath)return active.transcriptPath;
    if(!transcriptRoot)return;
    return path.join(transcriptRoot.realRoot,'brain',route.sessionId,'.system_generated','logs','transcript.jsonl');
  }

  private historyOnly(live:Live):true|undefined{
    return live.evidence?true:this.custody?.command(live.opened.route.generation)?.expired;
  }

  private async tryVerifyPromptFromTranscript(live:Live,active:NonNullable<Live['active']>,route:AgyRoute,notice?:Pick<RuntimeNotice,'id'|'attemptId'>,alreadyScanned=false):Promise<boolean>{
    const token=active.promptToken;
    if(!token)return false;
    const transcriptRoot=live.opened.transcriptRoot;
    const candidate=this.transcriptCandidate(active,route,transcriptRoot);
    if(!candidate)return false;
    const cursor=active.promptCursor??(active.promptCursor=createTranscriptCursor());
    const scanned=alreadyScanned?cursor.batches:await scanAgyTranscriptBatchesAsync(candidate,route.sessionId,cursor,transcriptRoot);
    if(this.custody&&(this.holdersDetached||this.live.get(route.roomId)!==live))return false;
    const hit=scanned.get(token.id);
    if(!hit||hit.kind!=='prompt')return false;
    const target=this.batchTarget(route,'prompt'),evidence='AGY prompt transcript verified at turn end';
    return this.store.transaction(()=>{
      let proved=false;
      if(this.current(route,'receipt'))proved=observeRoomBatch(this.store,target,token,hit.shortIds,evidence,undefined,this.historyOnly(live));
      else{

        const batch=readVerifiedRoomBatch(this.store,target,token,{orderedIds:hit.shortIds});
        for(const {id,claim} of batch?.claims??[]){
          if(claim.epoch===route.generation&&this.store.rooms.transition({messageId:id,membershipId:route.membershipId},
            'contextObserved',{expected:claim,evidence,historyOnly:true}))proved=true;
        }
      }
      const pending=notice&&this.custody?.command(route.generation);
      if(proved&&notice&&(!this.custody||pending?.noticeId===notice.id&&pending.noticeAttemptId===notice.attemptId&&this.custody.notice(pending))){
        const noticePeer=this.store.getPeer(route.memberId);
        if(noticePeer)this.ports.workNoticeOutcome?.(noticePeer,notice.id,'submitted',route.roomId,notice.attemptId);
      }
      return proved;
    });
  }

  private settleObservedMidturnFromTranscript(live:Live,active:NonNullable<Live['active']>,route:AgyRoute):void{
    const transcriptRoot=live.opened.transcriptRoot;
    const candidate=this.transcriptCandidate(active,route,transcriptRoot);
    if(!candidate)return;
    const unsettled=[...active.midturnBatches.values()].filter(batch=>!batch.settled);
    if(!unsettled.length)return;

    live.transcriptCursor.pickupSteps=pickupSteps(unsettled);
    const scanned=scanAgyTranscriptBatches(candidate,route.sessionId,live.transcriptCursor,transcriptRoot);
    const verified=unsettled.flatMap(batch=>{
      const hit=scanned.get(batch.token.id);
      const target=this.batchTarget(route,batch.kind??'midturn');
      if(!hit||(hit.kind??'midturn')!==target.agyKind||hit.stepIndex<batch.expectedStepIndex)return[];
      if(!readVerifiedRoomBatch(this.store,target,batch.token,{orderedIds:hit.shortIds}))return[];
      return[{batch,hit,target}];
    });
    if(!verified.length)return;
    const committed:MidturnBatch[]=[];
    this.store.transaction(()=>{
      const historyOnly=this.historyOnly(live);
      for(const {batch,hit,target} of verified){
        if(observeRoomBatch(this.store,target,batch.token,hit.shortIds,'AGY PreInvocation transcript step '+hit.stepIndex,undefined,historyOnly)){
          committed.push(batch);
        }
      }
    });

    for(const batch of committed){
      batch.settled=true;
      batch.observed=true;
      const confirmedSet=new Set(batch.messageIds);
      active.pendingMidturnMessageIds=active.pendingMidturnMessageIds.filter(id=>!confirmedSet.has(id));
      for(const id of batch.messageIds){
        if(!active.confirmedMessageIds.includes(id))active.confirmedMessageIds.push(id);
      }
    }
    if(committed.length)this.userRequests.sweep();
  }


  async hookEvent(input:AgyHookEventInput,connected?:()=>boolean):Promise<{inject_text?:string}>{

    if(connected?.()===false)return{};
    const deadlines=agyHookDeadlines(input);
    if(!this.findLive('hook',input.token)){
      const timeout=Math.floor(deadlines.claim-performance.now());
      if(timeout<=0)return{};
      await this.reconnectChild('hook',input.token,timeout);
    }
    const preLive=this.findLive('hook',input.token);
    if(!preLive)throw gate();
    if(preLive.opened.route.sessionId!==input.conversation_id)throw gate();
    const initialActive=preLive.active;
    if(!initialActive)return{};
    const hasUnsettledAtEntry=[...initialActive.midturnBatches.values()].some(b=>!b.settled);
    const probeDeadline=hasUnsettledAtEntry?deadlines.request:deadlines.claim;
    if(performance.now()>=probeDeadline)return{};
    let verifiedChild:Awaited<ReturnType<AgyRoomRuntime['verifyOwnedChild']>>;
    try{
      verifiedChild=await this.verifyOwnedChild('hook',input.token,input.hook_pid,undefined,true,probeDeadline);
    }catch(error){
      if(error instanceof BridgeError&&(error.code==='timeout'||
        (performance.now()>=probeDeadline&&(error.code==='process_census_incomplete'||error.code==='process_identity_unknown'))))return{};
      throw error;
    }
    const {live,route,osStartMs}=verifiedChild;
    if(route.sessionId!==input.conversation_id)throw gate();
    if(live!==preLive||live.active!==initialActive||connected?.()===false)return{};
    if(initialActive.submittedAt===undefined||input.started_at<initialActive.submittedAt)return{};

    if(osStartMs===undefined||osStartMs<initialActive.submittedAt)return{};
    if(this.adapter.promptInProgress&&!this.adapter.promptInProgress(route,initialActive.originMessageId))return{};
    const invNum=input.invocation_num??0;
    if(input.event!=='PreInvocation'||!Number.isSafeInteger(invNum)||invNum<1)return{};

    if(invNum<=initialActive.lastInvocationNum){
      const err=new BridgeError('agy_hook_invocation_reused','同一提示的 PreInvocation 序号不能重复使用。');
      if(!live.reportedHookFaults.has('reused')){
        live.reportedHookFaults.add('reused');
        this.store.faults.failedOnce('agy_hook_invocation_reused:'+route.generation,err);
        this.store.event('agy.hook.invocation_reused',{roomId:route.roomId,memberId:route.memberId,generation:route.generation,invocationNum:invNum});
      }
      throw err;
    }

    if(invNum>initialActive.lastInvocationNum+MAX_HOOK_INVOCATION_STEP){
      if(!initialActive.jumpReported){
        initialActive.jumpReported=true;
        const err=new BridgeError('agy_hook_invocation_jump','PreInvocation 序号跨步超出允许窗口。');
        this.store.faults.failedOnce('agy_hook_invocation_jump:'+route.generation,err);
        this.store.event('agy.hook.invocation_jump',{roomId:route.roomId,memberId:route.memberId,generation:route.generation,invocationNum:invNum,lastInvocationNum:initialActive.lastInvocationNum});
      }
      const pendingJump=initialActive.pendingJumpInvNum;
      if(pendingJump!==undefined&&invNum>pendingJump&&invNum<=pendingJump+MAX_HOOK_INVOCATION_STEP){
        initialActive.pendingJumpInvNum=undefined;
        initialActive.lastInvocationNum=invNum;
      }else{
        initialActive.pendingJumpInvNum=invNum<Number.MAX_SAFE_INTEGER-MAX_HOOK_INVOCATION_STEP?invNum:undefined;
        this.custody?.update(route,initialActive);
        return{};
      }
    }else{
      initialActive.pendingJumpInvNum=undefined;
      initialActive.lastInvocationNum=invNum;
    }
    const claimDeadline=deadlines.verifiedClaim(osStartMs);
    if(input.initial_num_steps!==undefined&&input.initial_num_steps>initialActive.minStepIndex){
      initialActive.minStepIndex=input.initial_num_steps;
    }

    if(!initialActive.transcriptPath&&input.transcript_path){
      const safe=resolveSafeAgyTranscriptPath(input.transcript_path,route.sessionId,live.opened.transcriptRoot);
      if(safe)initialActive.transcriptPath=safe;
    }
    this.settleObservedMidturnFromTranscript(live,initialActive,route);
    this.custody?.update(route,initialActive);
    if(this.draining||live.compacting||!this.ports.renderMidturn)return{};
    if(performance.now()>=claimDeadline)return{};
    const member=this.current(route);
    if(!member)return{};
    const pending=this.pending(member);
    if(!this.ports.wakeWork(pending).length){
      const tip=this.ports.syncTip?.(member.peer);
      return tip?{inject_text:tip}:{};
    }
    let batch=selectAgyBatch(this.store,pending);
    if(!batch.length)return{};
    const batchId=randomUUID();
    let rendered=this.ports.renderMidturn(live.opened,batch,batchId);
    if(rendered&&!rendered.selected&&rendered.count<batch.length&&batch.slice(rendered.count).some(original=>original.message.intent==='operator')){
      const operators=batch.filter(original=>original.message.intent==='operator');
      if(operators.length){
        batch=operators;
        rendered=this.ports.renderMidturn(live.opened,batch,batchId);
      }
    }
    if(!rendered||!Number.isInteger(rendered.count)||rendered.count<1||rendered.count>batch.length||!rendered.text)return{};
    const selected=rendered.selected??batch.slice(0,rendered.count);
    if(!selected.length)return{};

    if(live.active!==initialActive||connected?.()===false||performance.now()>=claimDeadline)return{};
    if(this.adapter.promptInProgress&&!this.adapter.promptInProgress(route,initialActive.originMessageId))return{};
    const token:RoomReceiptToken={id:batchId,anchor:selected[0]!.message.id};
    try{
      this.store.transaction(()=>{
        const claimed=claimRoomBatch(this.store,{...this.batchTarget(route,'midturn'),agyStep:initialActive.minStepIndex,
          agyPromptId:initialActive.promptToken?.id},selected.map(original=>original.delivery),token);
        const copies=claimed.map(({id,claim},index)=>{
          const topicId=selected[index]!.message.topicId;
          return{messageId:id,...(topicId?{topicId}:{}),attempts:claim.attempts,epoch:route.generation};
        });
        this.addMidturn(live,initialActive,{token,messageIds:copies.map(copy=>copy.messageId),claims:copies,
          expectedStepIndex:Math.max(initialActive.minStepIndex,input.initial_num_steps??0),settled:false,observed:false});
      });
    }catch(error){
      if(error instanceof BridgeError&&(error.code==='room_claim_changed'||error.code==='agy_claim_changed'))return{};
      throw error;
    }
    recordTipOmission(this.store,rendered.tipOmission);
    return{inject_text:rendered.text};
  }

  private async settleUnverifiedMidturn(live:Live,active:NonNullable<Live['active']>,route:AgyRoute):Promise<void>{
    const unsettled=[...active.midturnBatches.values()].filter(batch=>!batch.settled);
    if(!unsettled.length)return;

    const transcriptRoot=live.opened.transcriptRoot;
    const candidate=this.transcriptCandidate(active,route,transcriptRoot);
    live.transcriptCursor.pickupSteps=pickupSteps(unsettled);
    const scanned=candidate
      ?await scanAgyTranscriptBatchesAsync(candidate,route.sessionId,live.transcriptCursor,transcriptRoot)
      :undefined;
    if(this.custody&&(this.holdersDetached||this.live.get(route.roomId)!==live))return;
    const outcomes=unsettled.map(batch=>{
      const target=this.batchTarget(route,batch.kind??'midturn');
      const hit=scanned?.get(batch.token.id);
      const verified=!!hit&&(hit.kind??'midturn')===target.agyKind&&hit.stepIndex>=batch.expectedStepIndex&&!!readVerifiedRoomBatch(this.store,target,batch.token,{orderedIds:hit.shortIds});
      return{batch,hit,verified,target};
    });
    this.store.transaction(()=>{
      const historyOnly=this.historyOnly(live);
      for(const {batch,hit,verified,target} of outcomes){
        if(verified&&hit){
          const observed:string[]=[];
          if(observeRoomBatch(this.store,target,batch.token,hit.shortIds,'AGY PreInvocation transcript verified at turn end',observed,historyOnly)){
            batch.observed=true;
            if(!historyOnly&&active.promptToken&&this.current(route,true))this.ports.midturnObserved?.(route,active.promptToken.id,observed);
          }
        }else{
          const failed=failRoomBatch(this.store,target,batch.token,'agy_midturn_unconfirmed',historyOnly);
          if(failed!==undefined){
            if(historyOnly||!this.current(route))continue;
            for(const saved of failed){
              const message=this.store.rooms.message(saved.messageId);
              if(message)this.ports.deliveryHeld?.(message,saved,'agy_midturn_unconfirmed');
            }
          }else{

            this.store.faults.failed('agy_midturn_receipt_missing:'+batch.token.id,
              new BridgeError('agy_midturn_receipt_missing','轮中持久回执不可读，按未知保守结算。'));
            for(const claim of batch.claims){
              const key={messageId:claim.messageId,membershipId:route.membershipId};
              const copy=this.store.rooms.delivery(key);
              if((copy?.state!=='sending'&&copy?.state!=='runtimeQueued')||copy.epoch!==route.generation||copy.attempts!==claim.attempts)continue;
              const saved=this.store.rooms.transition(key,'unknown',{
                expected:{attempts:claim.attempts,epoch:route.generation},
                error:'agy_midturn_unconfirmed',historyOnly,
              });
              if(saved&&!historyOnly&&this.current(route)){
                const message=this.store.rooms.message(saved.messageId);
                if(message)this.ports.deliveryHeld?.(message,saved,'agy_midturn_unconfirmed');
              }
            }
          }
        }
      }
    });
    for(const {batch} of outcomes)batch.settled=true;
  }

  private heldCode(route:AgyRoute){
    const held=this.adapter.heldRecovery(route);
    return held==='available'?'agy_stop_unverified':held??'agy_idle_unverified';
  }

  private recoveryBusy(member:Member,entry?:Live,extra=false,ownReset?:Promise<boolean>){
    const id=member.peer.id,command=entry&&this.custody?.command(entry.opened.route.generation);

    return !!(entry?.evidence||entry?.active||entry?.compacting||entry?.resetting&&entry.resetting!==ownReset||command&&!command.committed||
      this.store.restartUnsettled(id,undefined,{checkUnknown:extra})||this.store.questions(true).some(q=>q.from===id||q.to===id));
  }

  private retryIncident(route:AgyRoute):string|undefined{
    const entry=this.live.get(route.roomId),member=this.current(route);
    if(!member||!entry||this.draining||this.recoveryBusy(member,entry,true)||
      this.closes.has(route.roomId)||!this.adapter.canRetryHeld?.(route))return;
    const status=this.store.setting<StoredAgyRoomStatus>(statusKey(member.peer.id));
    if(status?.membershipId!==route.membershipId||status.code!=='agy_recovery_already_used'||status.rearmRequest||
      agyPauseBlocks(this.pauses.member(route.memberId)))return;
    return route.generation;
  }

  private unbound(member:Member,legacy=false):boolean{
    const {peer,scope}=member,activation=formationActivation(this.store,peer.id);
    return peer.sessionId===null&&(legacy||!agyOpeningStatus(this.store,scope)?.receivedSid)&&!hasAgyReceipt(this.store,scope)&&
      !this.store.bindings.current(peer.id)&&
      (!activation||activation.kind==='new'&&!activation.ownership&&!activation.sessionId&&activation.state!=='blocked')&&
      !detachedFormationLaunch(this.store,peer.id)&&!this.store.rooms.hasSubmittedWork(scope.roomId,scope.membershipId)&&
      !this.store.rooms.leftMemberships(peer.id).some(old=>{
        const prior={roomId:old.roomId,memberId:peer.id,membershipId:old.id};
        return hasAgyReceipt(this.store,prior)||this.adapter.ownedSession(prior);
      });
  }

  private mayRecreate(member:Member,permit?:AgyRecreation):boolean{
    const {peer,scope,room}=member,caller=permit&&this.store.getPeer(permit.caller.id);
    const recovery=this.store.setting<{state:string}>('managedRecovery:'+peer.id);
    return !this.draining&&this.enabled(member)&&!room.paused&&!this.live.has(room.id)&&!this.closes.has(room.id)&&
      !this.store.setting('takeover:'+peer.id)&&(!recovery||recovery.state==='closed')&&
      !agyPauseBlocks(this.pauses.member(peer.id))&&!this.store.restartUnsettled(peer.id)&&
      !this.store.questions(true).some(q=>q.from===peer.id||q.to===peer.id)&&
      !this.store.setting<StoredAgyRoomStatus>(statusKey(peer.id))?.rearmRequest&&
      (!permit||!!caller&&hostEnabled(this.config,caller.host)&&memberEnabled(this.store,caller)&&caller.sessionId===permit.caller.sessionId&&
        this.store.rooms.membership(room.id,caller.id)?.id===permit.caller.membershipId)&&
      isDeepStrictEqual(recreation(this.store,scope),permit)&&this.unbound(member,true);
  }

  private lostIncident(member:Member,status:StoredAgyRoomStatus){
    const offer=this.lostReceipts.get(member.room.id);
    if(!offer||!status.receivedSid||status.openingGeneration!==offer.holder.generation||this.jobs.has(member.room.id))return;
    try{
      if(this.mayRecreate(member)&&isDeepStrictEqual(this.adapter.emptyHolder?.(member.scope,false),offer.holder))return offer;
    }catch(error){if(!(error instanceof BridgeError))throw error;}
    this.lostReceipts.delete(member.room.id);
  }


  private async lostReceipt(member:Member,generation:string|undefined,permit:AgyRecreation|undefined):Promise<void>{
    const {scope,room}=member;
    this.lostReceipts.delete(room.id);
    const hold=()=>this.setStatus(member,'held',{code:'agy_sid_lost',nextAt:Date.now()+30000});
    const current=()=>this.adapter.emptyHolder?.(scope,false)??(permit?this.adapter.emptyHolder?.(scope,true):undefined);
    if(!generation||!this.mayRecreate(member,permit)||permit&&permit.state!=='pending')return hold();
    const before=current();
    if(before&&before.generation!==generation)return hold();

    const dead=await this.adapter.previousProcessState(scope)==='dead';
    member=this.requireWork(scope);
    const holder=current(),status=agyOpeningStatus(this.store,scope),activation=formationActivation(this.store,scope.memberId);
    if(!dead||!holder||holder.generation!==generation||before&&!isDeepStrictEqual(before,holder)||
      permit&&!isDeepStrictEqual(permit.holder,holder)||status?.openingGeneration!==generation||!status.receivedSid||
      activation?.creationRuntimeId&&activation.creationRuntimeId!==generation||!this.mayRecreate(member,permit))return hold();
    if(!permit){
      this.lostReceipts.set(room.id,{holder,id:randomUUID()});
      this.setStatus(member,'held',{code:'agy_sid_lost',turnFailure:undefined});return;
    }

    try{
      if(!this.adapter.emptyHolder?.(scope,true)&&!this.adapter.closeEmptyHolder?.(holder))return hold();
      this.store.transaction(()=>{
        if(!isDeepStrictEqual(this.adapter.emptyHolder?.(scope,true),holder)||!this.mayRecreate(member,permit))throw gate();
        saveRecreation(this.store,scope,{...permit,state:'armed'});
        this.store.setSetting(statusKey(scope.memberId),{...status,receivedSid:undefined});
        this.setStatus(member,'offline',{code:'agy_recreating',turnFailure:undefined,providerPause:undefined});
      });
    }catch(error){
      if(error instanceof BridgeError)throw error;
      throw new BridgeError('agy_previous_unresolved','暂时没法保存重新创建 Gemini 的核对结果，先不重建。');
    }
    this.ports.wake();
  }

  private emptyIncident(member:Member,status:StoredAgyRoomStatus):string|undefined{
    const {scope,peer,room}=member;
    if(this.draining||!this.enabled(member)||room.paused||this.jobs.has(room.id)||this.closes.has(room.id)||status.rearmRequest||
      agyPauseBlocks(this.pauses.member(peer.id))||this.recoveryBusy(member,undefined,true))return;
    try{
      const generation=this.adapter.exhaustedOpening?.(scope);
      if(generation===status.openingGeneration&&this.unbound(member))return generation;
    }catch(error){if(!(error instanceof BridgeError))throw error;}
  }

  retryHeld(roomId:string,incidentId:string,callerId:string,reason:string):void{
    const entry=this.live.get(roomId),route=entry?.opened.route;
    if(!route){
      const status=this.status(roomId);
      if(!status||status.retryIncidentId!==incidentId)throw new BridgeError('incident_changed','Gemini 的恢复条件已改变。');
      const member=this.requireWork({roomId,memberId:status.memberId,membershipId:status.membershipId});
      this.store.transaction(()=>{
        if(status.code==='agy_sid_lost'){
          const offer=this.lostReceipts.get(roomId),caller=this.store.peer(callerId);
          const membership=this.store.rooms.membership(roomId,callerId);
          if(!offer||offer.id!==incidentId||!membership||!memberEnabled(this.store,caller))throw gate();
          saveRecreation(this.store,member.scope,{state:'pending',holder:offer.holder,
            caller:{id:callerId,sessionId:caller.sessionId,membershipId:membership.id}});
          this.setStatus(member,'held',{code:'agy_recreating'});
          this.lostReceipts.delete(roomId);
        }else this.setStatus(member,'held',{code:'agy_empty_retry_used',rearmRequest:{sessionId:null,emptyGeneration:incidentId}});
        this.store.event('agy.recovery.requested',{memberId:member.peer.id,incidentId,callerId,reason});
      });
      this.ports.wake();return;
    }
    if(this.jobs.has(roomId)||this.retryIncident(route)!==incidentId)throw new BridgeError('incident_changed','Gemini 的恢复条件已改变。');
    this.store.event('agy.recovery.requested',{memberId:route.memberId,incidentId,callerId,reason});

    const job=this.run({roomId,memberId:route.memberId,membershipId:route.membershipId},false,true,incidentId).catch(error=>{
      const fresh=this.find(route);
      if(fresh&&this.jobs.get(roomId)===job)this.jobFailed(fresh,error,entry);
    }).finally(()=>{if(this.jobs.get(roomId)===job)this.jobs.delete(roomId);});
    this.jobs.set(roomId,job);
  }

  private ownedMember(roomId:string){
    for(const member of this.store.rooms.members(roomId)){
      const peer=this.store.getPeer(member.peerId);
      if(peer?.host==='agy'&&peer.owner==='nxbridge')
        return{member,peer,scope:{roomId,memberId:peer.id,membershipId:member.id}};
    }
  }

  private storedStatus(scope:Pick<AgyMemberScope,'memberId'|'membershipId'>){
    const status=this.store.setting<StoredAgyRoomStatus>(statusKey(scope.memberId));
    return status?.membershipId===scope.membershipId?status:undefined;
  }


  failureHealth(memberId:string,membershipId:string):TurnHealth|undefined{
    const failure=this.storedStatus({memberId,membershipId})?.turnFailure;
    if(!failure||this.store.setting('takeover:'+memberId))return;
    return{state:'failed',completion:'failed',turnId:failure.turnId??String(failure.openSince??failure.at),
      ...(failure.phase==='open'?{openingFailure:true}:{}),
      lastEventAt:failure.at,lastProgressAt:failure.at,tools:[],error:failure.code};
  }

  status(roomId:string,viewer?:Peer):AgyRoomStatus|undefined{
    const member=this.ownedMember(roomId);
    if(member&&!this.store.setting('takeover:'+member.peer.id))return this.statusFor(member,{viewer});
  }


  private statusFor({scope,peer}:Pick<Member,'scope'|'peer'>,presentation?:{viewer?:Peer}):AgyRoomStatus{
    const {roomId}=scope,matching=this.storedStatus(scope);
    const pause=this.pauses.member(peer.id);
    const entry=this.live.get(roomId),route=entry?.opened.route;
    const current:AgyRoomStatus=matching?this.statusWithPause(matching,pause,peer.sessionId):
      {state:hostEnabled(this.config,'agy')?'offline':'disabled',memberId:scope.memberId,membershipId:scope.membershipId};
    if(!entry&&current.state==='disabled'&&(current.openingGeneration&&!current.receivedSid||current.turnFailure?.code==='agy_unavailable')&&
      memberEnabled(this.store,peer)&&hostEnabled(this.config,'agy')){
      current.code=agyAuthPending(pause)||current.turnFailure?.code==='agy_unavailable'?current.turnFailure?.code:'agy_previous_unresolved';
      current.state=current.code==='agy_unavailable'&&!agyPauseBlocks(pause)?'offline':'held';
    }
    if(current.state==='held'&&pause&&!agyPauseBlocks(pause)&&current.code===current.turnFailure?.code&&
      !current.rearmRequest&&!current.recoveryPossible)current.state=entry?.opened.state??'offline';
    if(!entry&&current.openingGeneration&&!current.receivedSid&&!current.rearmRequest&&current.state!=='starting'&&
      current.state!=='disabled'&&current.code!=='agy_empty_retry_used'){

      let spent=false;
      try{spent=this.adapter.exhaustedOpening?.(scope)===current.openingGeneration;}
      catch(error){if(!(error instanceof BridgeError))throw error;}
      if(spent){
        current.state='held';
        if(!this.jobs.has(roomId)&&pause&&!agyPauseBlocks(pause)&&pause.observedAt===current.turnFailure?.at&&
          current.code===current.turnFailure?.code&&current.turnFailure?.phase==='open'&&
          ['agy_provider_error','agy_quota','agy_permission_denied','agy_spend_cap','agy_model_not_found'].includes(current.code!)){
          current.code='agy_empty_retry_used';
          current.since=pause.releasedAt??pause.resumeAt??pause.observedAt;
          delete current.nextAt;
        }
      }
    }
    if(entry?.evidence&&route&&this.originalEnded(route,route.sessionId)){
      current.state='held';
      current.code='agy_idle_unverified';
    }
    if(entry&&route&&scopeKey(route)===scopeKey(scope)){
      if(presentation)current.toolActivity={generation:route.generation,...entry.counters};
      if(entry.opened.state==='held'&&!entry.evidence){
        const tools=this.adapter.heldTools?.(route);
        if(tools)current.heldTools=tools;
        if(presentation)current.canRearm=this.adapter.rearmReady?.(route)??this.reconnectReady(entry);
      }
    }
    if(presentation&&route&&current.code==='agy_recovery_already_used'&&!this.jobs.has(roomId))current.retryIncidentId=this.retryIncident(route);
    if(!entry&&current.code==='agy_empty_retry_used'){
      const target=this.find(scope);
      if(target)current.retryIncidentId=this.emptyIncident(target,current);
    }
    if(!entry&&current.code==='agy_sid_lost'){
      const target=this.find(scope);
      if(target)current.retryIncidentId=this.lostIncident(target,current)?.id;
    }
    const blocked=presentation&&(current.code==='agy_previous_unresolved'||current.code==='agy_recovery_close_unverified'||
      current.code==='agy_recovery_active_tools'||current.code==='agy_idle_unverified');
    const target=blocked||current.preparation||current.nextAt&&!peer.sessionId?this.find(scope):undefined;
    const pending=target&&(current.providerReviewPending||this.ports.wakeWork(this.pending(target)).length>0);
    if(target&&!pending&&!current.rearmRequest&&!current.receivedSid&&!formationActivation(this.store,target.peer.id)&&
      (!target.peer.sessionId||current.preparation))delete current.nextAt;
    if(current.preparation&&!pending){
      delete current.preparation;
      delete current.code;
      delete current.since;
    }
    if(!presentation)return current;
    const cooperation=blocked&&pending&&this.store.cooperationFor(peer.id);
    if(cooperation&&cooperation.id===roomId)current.exit=recoveryExit(cooperation,peer.id);
    const progress=route&&scopeKey(route)===scopeKey(scope)&&this.current(route,true)
      ?this.adapter.turnProgress(route):undefined;
    const request=current.rearmRequest;
    const rearmPending=current.code==='agy_recreating'||request&&request.sessionId===peer.sessionId&&
      (request.sessionId||request.emptyGeneration&&request.emptyGeneration===current.openingGeneration)?true:undefined;
    const profileSource=this.profileSource(peer),profilePending=this.ports.profilePending?.(peer)?true:undefined;
    const modelSelectionProtected=this.ports.modelSelectionProtected?.(peer)?true:undefined;
    const recommendedModel=recommendedProfile('agy').model;
    const facts={...current,rearmPending,profileSource,profilePending,modelSelectionProtected,progress,now:Date.now(),member:roomMemberName(peer),recommendedModel};
    const idleRetry=current.state==='offline'&&matching?.nextAt!==undefined&&!current.nextAt&&
      !current.turnFailure&&!current.rearmRequest&&!peer.sessionId&&!permanentHold.has(current.code??'');
    const status_text=idleRetry?undefined:agyStatusText(facts,memberToolName(this.store,presentation.viewer,'partner_profile'));
    return{...current,recommendedModel,profileSource,...(modelSelectionProtected?{modelSelectionProtected}:{}),...(profilePending?{profilePending}:{}),...(rearmPending?{rearmPending}:{}),...(progress?{progress}:{}),...(status_text?{status_text}:{})};
  }

  private statusWithPause({since,providerReview,turnFailure,...status}:StoredAgyRoomStatus,providerPause:ProviderPause|undefined,sessionId:Peer['sessionId']):AgyRoomStatus{
    return{...status,...(typeof since==='number'&&Number.isFinite(since)?{since}:{}),
      ...(turnFailure?{turnFailure:visibleFailure(turnFailure)}:{}),
      ...(this.reviewCurrent(providerReview,status.memberId,sessionId)?{providerReviewPending:true}:{}),
      providerPause,nextAt:agyRetryAt(status.nextAt,providerPause)};
  }

  deliveryTurn(peer:Peer,endpoint:Endpoint):DeliveryTurnEvidence|undefined{
    const member=this.store.cooperationFor(peer.id),entry=member&&this.live.get(member.id);
    if(!entry)return;
    const route=entry.opened.route;
    if(route.memberId!==peer.id||!this.current(route))return;
    if(!endpoint?.active||endpoint.mode!=='agy-acp'||endpoint.runtimeId!==route.generation||endpoint.epoch!==route.generation)return;

    const progress=this.adapter.turnProgress(route);
    if(progress)return{kind:progress.kind==='submitted'?'starting':'working',at:progress.at};
    if(entry.completedAt!==undefined)return{kind:'completed',at:entry.completedAt};
  }

  private setStatus(member:Member,state:AgyRoomStatus['state'],extra:Pick<AgyRoomStatus,'code'|'nextAt'|'failures'|'recoveryPossible'|'turnFailure'|'providerPause'|'rearmRequest'|'openingGeneration'|'preparingGeneration'|'preparation'>&Pick<StoredAgyRoomStatus,'providerReview'>={},continueRecovery=false):void{
    const previous=this.store.setting<StoredAgyRoomStatus>(statusKey(member.peer.id));
    const {providerPause:nextPause,...facts}=extra,priorPause=this.pauses.member(member.peer.id);
    const keepFailure=state!=='disabled'||agyAuthPending(priorPause)||
      previous?.membershipId===member.member.id&&previous.turnFailure?.code==='agy_unavailable';
    const replacePause=Object.hasOwn(extra,'providerPause')||!keepFailure;
    const pause=replacePause?nextPause:priorPause;
    const retained=keepFailure&&previous?.membershipId===member.member.id?
      {turnFailure:previous.turnFailure,rearmRequest:previous.rearmRequest}:{};
    const opening=previous?.membershipId===member.member.id&&previous.openingGeneration?
      {openingGeneration:previous.openingGeneration,preparingGeneration:previous.preparingGeneration}:{};
    const value:StoredAgyRoomStatus={state,memberId:member.peer.id,membershipId:member.member.id,...opening,...retained,...facts};

    const priorFailure=previous?.membershipId===member.member.id&&previous.turnFailure;
    if(extra.turnFailure?.phase==='open'&&priorFailure&&priorFailure.phase==='open'&&priorFailure.code===extra.turnFailure.code)
      value.turnFailure={...extra.turnFailure,openSince:priorFailure.openSince??priorFailure.at};
    if(state!=='disabled'&&previous?.membershipId===member.member.id&&this.reviewCurrent(previous.providerReview,member.peer.id,member.peer.sessionId))
      value.providerReview??=previous.providerReview;
    if(value.openingGeneration&&previous?.membershipId===member.member.id&&previous.receivedSid)
      value.receivedSid=true;
    if(agyPauseBlocks(pause)&&(state==='ready'||state==='offline')){
      value.state='held';value.code??=value.turnFailure?.code??previous?.code;
    }
    const priorActive=previous?.membershipId===member.member.id&&agyConditionActive(previous);
    if(agyConditionActive(value)||continueRecovery&&priorActive)
      value.since=agyRecoverySince(priorActive?previous:undefined,value.code);
    else if(state==='disabled'&&value.openingGeneration)value.since=previous?.since??Date.now();
    const pauseChanged=replacePause&&!isDeepStrictEqual(priorPause,pause);
    if(!pauseChanged&&isDeepStrictEqual(previous,value))return;
    this.store.transaction(()=>{
      if(state==='disabled')this.revokeInFlightReview(member.scope);
      if(pauseChanged)this.pauses.setMember(member.peer.id,pause);
      this.store.setSetting(statusKey(member.peer.id),value);
      const prior=this.store.getPeer(member.peer.id);
      if(prior&&prior.state!==roomState[value.state])this.store.updatePeer(member.peer.id,{state:roomState[value.state]});
      if(value.code!==previous?.code&&value.code)this.store.event('agy.room.status',{roomId:member.room.id,...value,providerReview:undefined,
        turnFailure:value.turnFailure&&visibleFailure(value.turnFailure)},
        this.store.rooms.members(member.room.id).map(current=>current.peerId));
    });
    if(pauseChanged)this.ports.pauseChanged?.();
  }


  launchInputsChanged():void{
    for(const room of this.store.rooms.activeGroups()){
      const owned=this.ownedMember(room.id);
      if(!owned)continue;
      const member={room,...owned};
      if(!hostEnabled(this.config,'agy'))this.yieldProviderReview(member.scope);
      const status=this.storedStatus(member.scope),entry=this.live.get(room.id);
      const pause=status&&!this.store.setting('takeover:'+member.peer.id)?this.pauses.member(member.peer.id):undefined;
      if(status&&pause&&(pause.reset?
        !sameAgyLaunch(pause.launchKey,this.pauseLaunch(member.scope))||agyOutsideBucket(member.peer.model,pause.reset.alternativeModels):
        pause.configFingerprint!==agyLaunchFingerprint(this.config,member.peer))){
        if(agyAuthPending(pause)||status.turnFailure?.code==='agy_unavailable'){

          if(pause.configFingerprint!==agyLaunchFingerprint(this.config,{...member.peer,model:pause.model}))
            this.setStatus(member,'held',{code:status.code,providerPause:{...pause,resumeAt:Date.now()}});
        }
        else this.setStatus(member,entry?.opened.state??'offline',{providerPause:undefined,turnFailure:undefined});
      }
      if(entry){
        try{if(!sameAgyLaunch(entry.launchKey,this.selectLaunch(member.scope)))entry.pendingLaunchRecycle=true;}
        catch(error){this.jobFailed(member,error,entry);continue;}
        if(!entry.evidence&&entry.pendingLaunchRecycle&&entry.opened.state==='ready'&&!entry.active&&!entry.compacting&&this.reconnectReady(entry))
          void this.close(room.id,entry,true);
      }
    }
    this.ports.wake();
  }

  deliveryPaused(peerId:string):boolean{
    if(!agyPauseBlocks(this.pauses.member(peerId)))return false;
    const cooperation=this.store.cooperationFor(peerId);
    return !!cooperation?.membershipId&&!this.store.setting('takeover:'+peerId)&&
      !!this.storedStatus({memberId:peerId,membershipId:cooperation.membershipId});
  }

  profileReady(peerId:string,profileOwner?:()=>void):boolean{
    const room=this.store.cooperationFor(peerId),entry=room&&this.live.get(room.id);
    return !!entry&&entry.opened.route.memberId===peerId&&!this.disconnected.has(entry.opened.route.generation)&&!!this.current(entry.opened.route)&&
      entry.opened.state==='ready'&&!entry.active&&!entry.compacting&&this.reconnectReady(entry,profileOwner);
  }

  resumeDelivery(peerId:string):void{
    const room=this.store.cooperationFor(peerId),membership=room?.kind==='room'&&this.store.rooms.membership(room.id,peerId);
    if(!room||!membership)return;
    const member=this.find({roomId:room.id,memberId:peerId,membershipId:membership.id});
    if(member){
      const status=this.status(room.id),sessionId=member.peer.sessionId,emptyGeneration=!sessionId&&status?.code==='agy_empty_retry_used'&&status.retryIncidentId;
      if(agyAuthPending(status?.providerPause)||status?.turnFailure?.code==='agy_unavailable'||!sessionId&&!emptyGeneration){
        this.ports.wake();return;
      }
      const rearmRequest=sessionId?{sessionId}:emptyGeneration&&status?.openingGeneration===emptyGeneration&&this.unbound(member)?
        {sessionId:null,emptyGeneration}:undefined;
      const entry=this.live.get(room.id);
      const code=entry?.opened.state==='held'?this.heldCode(entry.opened.route):emptyGeneration?'agy_empty_retry_used':undefined;
      this.setStatus(member,entry?.opened.state??(emptyGeneration?'held':'offline'),{code,turnFailure:undefined,providerPause:undefined,rearmRequest});
    }
    this.ports.wake();
  }

  noteRoomActivity(peerId:string):void{
    const prompt=this.submittedPrompt(peerId);
    if(prompt&&!prompt.active.roomActivity){
      prompt.active.roomActivity=true;
      this.custody?.update(prompt.route,prompt.active);
    }
  }

  private reconnectReady(entry:Live,profileOwner?:()=>void):boolean{
    return this.adapter.reconnectReady?.(entry.opened.route,profileOwner)??entry.opened.state==='ready';
  }

  private async rearm(member:Member,entry:Live|undefined):Promise<void>{
    const pending=this.status(member.room.id)?.rearmRequest;
    if(!pending)return;
    let operation:Promise<boolean>|undefined;
    const authorize=()=>{
      const fresh=this.requireWork(member.scope);
      if(fresh.peer.sessionId!==pending.sessionId||this.recoveryBusy(fresh,entry,false,operation)||
        agyAuthPending(this.pauses.member(member.peer.id))||!isDeepStrictEqual(this.status(member.room.id)?.rearmRequest,pending)||
        pending.emptyGeneration&&!this.unbound(fresh))throw gate();
    };

    if(pending.sessionId!==member.peer.sessionId||!pending.sessionId&&(!pending.emptyGeneration||
      this.adapter.exhaustedOpening?.(member.scope)!==pending.emptyGeneration||!this.unbound(member))){
      this.setStatus(member,entry?.opened.state??'offline',{rearmRequest:undefined});return;
    }
    if(this.recoveryBusy(member,entry)||entry&&!(this.adapter.rearmReady?.(entry.opened.route)??this.reconnectReady(entry)))return;
    if(!this.adapter.rearmOwned)return;
    operation=this.adapter.rearmOwned(member.scope,authorize,pending.sessionId??undefined,pending.emptyGeneration);
    if(entry)entry.resetting=operation;
    try{
      if(await operation){
        authorize();
        const fresh=this.find(member.scope)!;
        this.setStatus(fresh,'offline',{rearmRequest:undefined,turnFailure:undefined,providerPause:undefined});
      }else{
        const fresh=this.find(member.scope);
        if(fresh&&this.enabled(fresh)&&fresh.peer.sessionId===pending.sessionId&&
          isDeepStrictEqual(this.status(member.room.id)?.rearmRequest,pending))
          this.setStatus(fresh,'held',{code:entry&&this.live.get(member.room.id)===entry?
          this.heldCode(entry.opened.route):'agy_previous_unresolved',nextAt:Date.now()+30000});
      }
    }finally{if(entry)delete entry.resetting;}
  }

  private find(scope:AgyMemberScope):Member|undefined{
    const peer=this.store.getPeer(scope.memberId),room=this.store.rooms.room(scope.roomId);
    if(!peer||peer.host!=='agy'||peer.owner!=='nxbridge'||room?.kind!=='room'||room.archived)return;
    const member=this.store.rooms.membership(room.id,peer.id);
    if(member?.id===scope.membershipId)return{room,member,peer,scope};
  }

  private enabled(member:Member):boolean{
    return !this.stopping&&hostEnabled(this.config,'agy')&&memberEnabled(this.store,member.peer);
  }

  private requireWork(scope:AgyMemberScope):Member{
    const member=this.find(scope);
    if(this.draining||!member||member.room.paused||!this.enabled(member)||this.store.setting('takeover:'+scope.memberId))throw gate();
    return member;
  }

  private current(route:AgyRoute,allowPaused:boolean|'receipt'=false):Member|undefined{
    const live=this.live.get(route.roomId),member=this.find(route);

    const pausedReceipt=allowPaused==='receipt'&&live?.evidence==='evidence'&&member?.room.paused;
    if(live&&(!live.evidence||pausedReceipt)&&sameRoute(live.opened.route,route)&&member&&this.enabled(member)&&(allowPaused||!member.room.paused)&&member.peer.sessionId===route.sessionId&&
      !this.store.setting('takeover:'+route.memberId))return member;
  }


  private providerBoundary(id:string){
    return this.store.setting<{id:string;at:number}>('memberHookBoundary:'+id);
  }

  private reviewCurrent(review:AgyProviderReview|undefined,id:string,sessionId:Peer['sessionId']):boolean{
    return !!review&&review.sessionId===sessionId&&review.boundary===(this.providerBoundary(id)?.id??null);
  }

  private providerReview(member:Member):AgyProviderReview|undefined{
    const status=this.storedStatus(member.scope);
    if(status&&this.reviewCurrent(status.providerReview,member.peer.id,member.peer.sessionId))
      return status.providerReview;
  }


  private takeProviderReview(member:Member,review:AgyProviderReview):void{
    const key=statusKey(member.peer.id),status=this.store.setting<StoredAgyRoomStatus>(key);
    if(status?.membershipId!==member.member.id||member.peer.sessionId!==review.sessionId||
      !isDeepStrictEqual(status.providerReview,review)||status.rearmRequest)throw claimChanged();
    this.store.setSetting(key,{...status,providerReview:undefined});
  }

  private revokeInFlightReview(scope:AgyMemberScope):void{
    const entry=this.live.get(scope.roomId);
    if(entry?.active&&entry.opened.route.membershipId===scope.membershipId)entry.active.reviewRevoked=true;
    this.custody?.revokeReview(scope);
  }


  private yieldProviderReview(scope:AgyMemberScope):void{
    this.revokeInFlightReview(scope);
    const key=statusKey(scope.memberId),status=this.store.setting<StoredAgyRoomStatus>(key);
    if(status?.membershipId!==scope.membershipId)return;
    const legacy=status.turnFailure?.partial&&agyLegacyTransientPause(status.turnFailure,this.pauses.member(scope.memberId));
    if(!status.providerReview&&!legacy)return;
    this.store.transaction(()=>{
      if(status.providerReview)this.store.setSetting(key,{...status,providerReview:undefined});
      if(legacy)this.pauses.setMember(scope.memberId,legacy);
    });
    if(legacy)this.ports.pauseChanged?.();
  }


  async closeForTakeover(route:AgyRoute,interrupt:boolean,guard:(submission?:AgyStopSubmission)=>void):Promise<void>{
    const {roomId}=route,entry=this.live.get(roomId),job=this.jobs.get(roomId);
    if(this.draining||this.stopping||this.openings.has(roomId)||this.closes.has(roomId)||entry?.resetting||
      entry&&!sameRoute(entry.opened.route,route)||!entry&&job)throw gate();
    if(!entry){

      guard();
      this.yieldProviderReview(route);
      return;
    }
    if(entry.evidence)throw gate();
    if(!entry.opened.capabilities.closeSession)throw new BridgeError('agy_close_unsupported','当前 AGY 连接未协商原生会话关闭。');
    const busy=job||entry.active||entry.compacting||entry.opened.state!=='ready'||!this.reconnectReady(entry);
    if(busy&&!interrupt)throw new BridgeError('native_work_pending','Gemini 仍有任务在运行。要中断并切到前台，请使用 nxbridge open agy --interrupt。');
    const close=async()=>{
      guard();
      if(interrupt&&this.adapter.promptInProgress?.(route)){
        await this.adapter.cancelOwned(route);
        guard();
      }

      await this.adapter.closeOwned(route,{handoff:true,beforeSubmit:guard});
      this.yieldProviderReview(route);
      if(this.live.get(roomId)===entry){
        this.live.delete(roomId);
        this.cleanupHookBundle(entry);
      }
      await job;
      return true;
    };
    const closing=Promise.resolve().then(close);
    this.closes.set(roomId,closing);
    try{await closing;}finally{this.closes.delete(roomId);}
  }


  poll():void{
    if(this.stopping)return;
    this.recoverHolders();
    this.userRequests.sweep();
    for(const [id,{holder}] of this.lostReceipts)if(!this.find(holder))this.lostReceipts.delete(id);
    let revision:string|undefined;
    if(this.live.size&&this.ports.pluginRevision&&performance.now()>=this.nextPluginCheck){
      this.nextPluginCheck=performance.now()+5000;
      revision=this.ports.pluginRevision();
    }
    for(const [roomId,entry] of this.live){
      const route=entry.opened.route,member=this.find(route);
      if(this.attaching.has(route.generation))continue;
      if(entry.evidence){
        if(entry.evidence!==this.holderAccess(route,route.sessionId))
          this.adapter.detachOwned?.(route);
        else if(!this.disconnected.has(route.generation)&&this.reconnectReady(entry)&&!entry.active){
          if(entry.evidence==='departed')void this.close(roomId,entry,true);
          else if(member&&(member.room.paused||!this.enabled(member))){

            const stopping=this.store.setting<Takeover>('takeover:'+route.memberId)?.agy?.stopping;
            if(stopping?.command&&sameRoute(stopping,route))continue;
            this.resting.add(route.generation);
            this.adapter.detachOwned?.(route);
          }
        }
        continue;
      }
      if(this.custody?.has(route.generation)&&!this.closes.has(roomId)&&(!member||!this.enabled(member)||member.room.paused||
        member.peer.sessionId!==route.sessionId||this.store.setting('takeover:'+route.memberId))){
        const ended=this.originalEnded(route,route.sessionId);
        if(ended)this.userRequests.depart(route,route.generation,ended==='session_changed'?route.sessionId:undefined);
        this.adapter.detachOwned?.(route);
        continue;
      }
      if(!member||!this.enabled(member))this.close(roomId,entry);
      else if(this.adapter.needsReplacement?.(entry.opened.route))entry.pendingLaunchRecycle=true;
      else if(revision!==undefined&&entry.pluginRevision!==revision&&entry.opened.state==='ready'&&
        !entry.active&&!entry.compacting&&!entry.resetting&&!this.jobs.has(roomId)&&this.reconnectReady(entry))
        entry.pendingLaunchRecycle=true;
    }
    if(this.draining)return;
    for(const room of this.store.rooms.activeGroups()){
      const owned=this.ownedMember(room.id);
      if(!owned)continue;
      const {scope,member}=owned;
      if(this.store.setting('takeover:'+member.peerId)){
        this.yieldProviderReview(scope);
        continue;
      }
      const current={room,...owned};
      if(!this.enabled(current)){this.setStatus(current,'disabled',{code:hostEnabled(this.config,'agy')?'member_disabled':'host_disabled'});continue;}
      if(room.paused||this.jobs.has(room.id)||this.closes.has(room.id))continue;
      const entry=this.live.get(room.id);

      if(entry?.evidence||entry&&(this.attaching.has(entry.opened.route.generation)||this.disconnected.has(entry.opened.route.generation))||
        !entry&&this.custody?.ownsRoom(room.id))continue;
      let status:AgyRoomStatus|undefined=this.statusFor(current);
      const refreshStatus=()=>{
        current.peer=this.store.peer(member.peerId);
        return this.statusFor(current);
      };
      if(status?.turnFailure?.code==='agy_turn_no_output'&&status.providerPause?.kind==='unconfirmed'){
        this.setStatus(current,entry?.opened.state??'offline',{turnFailure:undefined,providerPause:undefined});
        status=refreshStatus();
      }
      const legacy=agyLegacyTransientPause(status?.turnFailure,status?.providerPause);
      if(status&&legacy){
        const turnId=legacy.failureTurnId,sessionId=current.peer.sessionId;
        const boundary=this.providerBoundary(current.peer.id);

        const review=sessionId&&turnId&&this.store.roomBatches<BatchReceipt>(member.id,'agy').some(({batch,anchor})=>
          batch.id===turnId&&batch.sessionId===sessionId&&batch.agyKind==='prompt'&&
          (!boundary||boundary.at<Math.min(legacy.observedAt,this.store.settingUpdatedAt(batchKey(anchor))??0)))?
          {sessionId,turnId,boundary:boundary?.id??null}:undefined;
        this.setStatus(current,status.state,{code:status.code,failures:status.failures,providerPause:legacy,
          ...(review?{providerReview:review}:{})});
        status=refreshStatus();
      }

      if(status?.providerPause?.kind==='auth_required'&&!status.providerPause.released&&status.providerPause.resumeAt===undefined){
        const pause=status.providerPause;
        this.setStatus(current,status.state,{code:status.code,failures:status.failures,providerPause:{...pause,
          resumeAt:pause.observedAt+agyAuthRetryDelay(pause.attempts,status.turnFailure?.authNeedsLogin)}});
        status=refreshStatus();
      }
      if(status?.state==='disabled'){
        this.setStatus(current,entry?.opened.state??'offline');
        status=refreshStatus();
      }
      const auth=agyAuthPending(status?.providerPause);
      const unavailable=status?.turnFailure?.phase==='open'&&status.turnFailure.code==='agy_unavailable';

      if(status?.providerPause&&!auth&&!unavailable&&!providerPauseWaiting(status.providerPause)&&
        status.code===status.turnFailure?.code&&!status.recoveryPossible&&!status.rearmRequest&&
        this.store.setting<StoredAgyRoomStatus>(statusKey(current.peer.id))?.state==='held'){
        this.setStatus(current,entry?.opened.state??'offline');
        status=refreshStatus();
      }
      if(status?.rearmRequest){
        if(status.nextAt!==undefined&&status.nextAt>Date.now())continue;
        const job=this.rearm(current,entry).catch(error=>this.store.faults.failed('agy_manual_rearm:'+current.peer.id,error))
          .finally(()=>{if(this.jobs.get(room.id)===job)this.jobs.delete(room.id);});
        this.jobs.set(room.id,job);continue;
      }
      if(!auth&&status?.code==='agy_empty_retry_used'&&status.openingGeneration){
        if(status.retryIncidentId)continue;
        try{if(this.adapter.exhaustedOpening?.(scope)===status.openingGeneration)continue;}
        catch(error){this.failed(current,codeOf(error),'offline',undefined,undefined,'open');continue;}
      }
      if(status?.code==='agy_sid_lost'&&status.retryIncidentId||status?.code==='agy_recreation_used')continue;

      if(agyReconfigurationPending(status?.turnFailure,status?.providerPause))continue;
      const configureOnly=!auth&&providerPauseWaiting(status?.providerPause)&&!entry&&!!current.peer.sessionId&&this.ports.profilePending?.(current.peer)===true;
      if(providerPauseWaiting(status?.providerPause)&&!configureOnly)continue;

      if(!entry&&!configureOnly&&!auth&&current.peer.sessionId&&this.ports.historyMissing?.(current.peer))continue;
      if(entry?.pendingLaunchRecycle&&entry.opened.state!=='held'){
        if(!entry.active&&!entry.compacting&&this.reconnectReady(entry))void this.close(room.id,entry,true);
        continue;
      }
      const recovery=entry?.opened.state==='held'?this.adapter.heldRecovery(entry.opened.route):undefined;
      if(entry&&entry.opened.state==='held'&&this.adapter.verifyHeldIdle&&this.custody?.has(entry.opened.route.generation)&&
        (status?.heldTools?.stale||!recovery&&status?.since!==undefined&&Date.now()-status.since>=600000)&&
        performance.now()-(entry.heldCheckedAt??-Infinity)>=60000&&!this.recoveryBusy(current,entry)){
        entry.heldCheckedAt=performance.now();
        const route=entry.opened.route;
        const job=this.adapter.verifyHeldIdle(route,()=>!!this.current(route)&&!this.recoveryBusy(current,entry)&&!this.draining)
          .then(()=>{}).catch(error=>this.store.faults.failed('agy_held_idle:'+room.id,error))
          .finally(()=>{if(this.jobs.get(room.id)===job)this.jobs.delete(room.id);});
        this.jobs.set(room.id,job);
        continue;
      }
      if(entry&&recovery&&recovery!=='available'){
        if(status?.code!==recovery||!entry.recoveryBlock?.notified)this.store.faults.sync('agy_room_recovery:'+room.id,()=>
          this.recordRecoveryBlock(current,entry,recovery));
        continue;
      }
      if(entry?.opened.state==='held'&&(entry.recoveryBlock?.code==='agy_recovery_active_tools'||
        status?.code==='agy_recovery_active_tools'||!recovery&&!entry.active&&!entry.compacting&&
          !status?.providerPause&&status?.code!=='agy_idle_unverified')){
        delete entry.recoveryBlock;
        this.setStatus(current,'held',{code:this.heldCode(entry.opened.route),failures:status?.failures,
          recoveryPossible:recovery==='available'?true:undefined});
      }
      if((auth||recovery==='available')&&(this.recoveryBusy(current,entry)||entry&&!this.reconnectReady(entry)))continue;
      if(entry&&entry.opened.state!=='ready'&&recovery!=='available'||
        status?.nextAt!==undefined&&status.nextAt>Date.now())continue;
      const activation=formationActivation(this.store,current.peer.id);
      if(activation?.state==='blocked')continue;
      const reconnectOnly=(!entry||recovery==='available'||auth)&&!!current.peer.sessionId&&this.adapter.ownedSession(scope)===current.peer.sessionId;
      const notice=entry?.opened.state==='ready'&&!entry.active&&!entry.compacting&&current.peer.state==='ready'&&
        this.ports.wakeNotice?.(current.peer,IMAGE_LIMITS.textBytes,false);
      const receipt=status?.receivedSid||status?.openingGeneration&&hasRecreation(this.store,scope);
      const idle=!receipt&&!activation&&!configureOnly&&!reconnectOnly&&!notice&&!status?.providerReviewPending&&!this.ports.wakeWork(this.pending(current)).length;
      if(idle&&!entry&&!current.peer.sessionId&&status?.code==='agy_previous_unresolved'&&!auth){

        const due=this.store.setting<StoredAgyRoomStatus>(statusKey(current.peer.id))?.nextAt;
        if(due&&due>Date.now())continue;
      }else if(idle&&!auth&&!unavailable){
        if(status&&(status.preparation||!status.nextAt&&status.code&&!status.providerPause&&status.turnFailure?.code!==status.code&&
          (status.state==='offline'||status.state==='ready')))this.setStatus(current,entry?.opened.state??'offline');
        continue;
      }

      let expected=entry;
      const job=Promise.resolve().then(async()=>{
        if(this.jobs.get(room.id)!==job||this.live.get(room.id)!==entry)return;
        if(auth&&entry?.opened.state==='ready'){

          const member=this.requireWork(scope);
          if(!reconnectOnly||this.recoveryBusy(member,entry)||!this.reconnectReady(entry))return;
          this.selectLaunch(scope);
          if(!await this.close(room.id,entry,true,()=>{
            const target=this.current(entry.opened.route);
            return !!target&&!this.draining&&!this.recoveryBusy(target,entry)&&
              isDeepStrictEqual(this.pauses.member(scope.memberId),status?.providerPause);
          }))return;
          expected=undefined;
        }
        const fresh=this.requireWork(scope);
        if(fresh.peer.sessionId!==current.peer.sessionId||this.jobs.get(room.id)!==job||this.live.get(room.id)!==expected||
          auth&&!isDeepStrictEqual(this.pauses.member(scope.memberId),status?.providerPause))return;
        if(idle&&!auth&&unavailable&&!status?.openingGeneration){
          this.selectLaunch(scope);
          this.setStatus(fresh,entry?.opened.state??'offline',{turnFailure:undefined,providerPause:undefined});
          return;
        }
        await this.run(scope,configureOnly,reconnectOnly,undefined,idle);
      }).catch(error=>{
        if(this.stopping||this.jobs.get(room.id)!==job||codeOf(error)==='agy_holder_detached')return;
        const fresh=this.find(scope);
        if(fresh&&this.enabled(fresh)&&fresh.peer.sessionId===current.peer.sessionId&&
          (!auth||isDeepStrictEqual(this.pauses.member(scope.memberId),status?.providerPause))){
          const code=codeOf(error);
          if(activation&&code.startsWith('formation_'))recordFormationFailure(this.store,fresh.peer,activation,error);
          this.jobFailed(fresh,error,expected);
        }
      }).finally(()=>{if(this.jobs.get(room.id)===job)this.jobs.delete(room.id);});
      this.jobs.set(room.id,job);
    }
  }

  private pending(member:Member):RoomPendingActivity[]{
    return this.store.rooms.pendingGroupActivity(member.peer.id).filter(original=>original.delivery.membershipId===member.member.id);
  }

  private selectLaunch(scope:AgyMemberScope,config=this.config){

    const prior=config.agyCommand||config.agyBinary?undefined:this.adapter.ownedExecutable?.(scope);
    return agyLaunch(config,this.ports.home,prior);
  }

  private pauseLaunch(scope:AgyMemberScope){try{return this.selectLaunch(scope);}catch{return undefined;}}

  private jobFailed(member:Member,error:unknown,expected?:Live){
    const live=this.live.get(member.room.id),code=codeOf(error);
    if(!this.enabled(member)||this.store.setting('takeover:'+member.peer.id)||code==='agy_room_changed'||code==='agy_claim_changed'||
      code==='agy_holder_detached'||live!==expected)return;
    if(live&&!this.current(live.opened.route,true))return;
    if(live&&!agyAuthPending(this.pauses.member(member.peer.id))){

      if(live.active||live.opened.state!=='ready')return;
      const {failures}=this.backoff(member,code);
      this.setStatus(member,live.opened.state,{code,failures,preparation:true,nextAt:Date.now()+5000});
      return;
    }
    this.failed(member,code,live?.opened.state??'offline',undefined,
      {code,...launchEntryFacts(error),model:member.peer.model,profileSource:this.profileSource(member.peer),partial:false,phase:'open',at:Date.now()});
  }

  private failed(member:Member,code:string,state:AgyRoomStatus['state']='offline',recoveryPossible?:true,failure?:AgyTurnFailure,phase?:AgyTurnFailure['phase'],providerReview?:AgyProviderReview):void{
    if(code==='agy_room_changed'||code==='agy_claim_changed')return;
    if(code==='agy_sid_unsaved'&&!hasAgyReceipt(this.store,member.scope)){

      const submitted=agyOpeningStatus(this.store,member.scope);
      if(submitted?.openingGeneration&&!submitted.receivedSid)this.store.setSetting(statusKey(member.peer.id),{...submitted,receivedSid:true});
      code='agy_sid_memory';
    }
    const {failures,delay}=this.backoff(member,code);
    const turnFailure:StoredAgyFailure=failure??{code,model:member.peer.model,profileSource:this.profileSource(member.peer),partial:false,...(phase?{phase}:{}),at:Date.now()};
    if(turnFailure.phase==='open'&&(code==='agy_open_unverified'||code==='agy_session_not_found_after_reconfig'))
      turnFailure.resumeRejection??=null;
    const prior=this.pauses.member(member.peer.id);
    if((code==='agy_login_required'||agyAuthPending(prior))&&(this.config.agyCommand||this.config.agyBinary||Object.keys(this.config.agyEnv??{}).length))
      turnFailure.customLogin=true;
    const providerPause=agyFailurePause(turnFailure,agyLaunchFingerprint(this.config,member.peer),prior,
      agyAuthPending(prior)?this.store.setting<StoredAgyRoomStatus>(statusKey(member.peer.id))?.turnFailure:undefined);

    const sameWindow=code==='agy_quota'&&prior?.reset&&sameAgyLaunch(prior.launchKey,this.pauseLaunch(member.scope))&&
      !agyOutsideBucket(member.peer.model,prior.reset.alternativeModels)?prior.reset:undefined;
    const retained=sameWindow&&resetPause(sameWindow,turnFailure.at,providerPause!.configFingerprint,turnFailure.turnId??String(turnFailure.at),prior);
    const next=retained?{...retained,model:member.peer.model,launchKey:prior?.launchKey}:providerPause;
    const unresolved=code==='agy_previous_unresolved'||code==='agy_recovery_close_unverified';
    this.setStatus(member,unresolved?'held':state,{code,nextAt:next||code==='agy_refusal'?undefined:state!=='held'||recoveryPossible?Date.now()+delay:undefined,
      failures,recoveryPossible,...(providerReview?{providerReview}:{}),...(next||failure||phase?{turnFailure,providerPause:next}:{} )});
    if(code==='agy_quota'&&next?.kind==='quota')this.enrichQuota(member,next);
  }

  private enrichQuota(member:Member,prior:ProviderPause):void{
    const now=Date.now(),launch=this.pauseLaunch(member.scope),launchKey=launch?.launchKey,model=member.peer.model;
    if(!this.ports.quotaUsage||!model||!launchKey||this.quotaUsageInFlight||now-this.quotaCheckedAt<300000)return;
    this.quotaCheckedAt=now;
    this.quotaUsageInFlight=true;
    void this.ports.quotaUsage(member.peer,launch?.expectedNativeImage).then(value=>{
      if(this.stopping||this.draining)return;
      const fresh=this.find(member.scope),current=this.pauses.member(member.peer.id);
      if(!fresh||fresh.room.paused||!this.enabled(fresh)||fresh.peer.sessionId!==member.peer.sessionId||fresh.peer.model!==model||
        launchKey!==this.pauseLaunch(member.scope)?.launchKey||current?.observedAt!==prior.observedAt||current.released)return;
      const observed=agyUsageReset(value,model,Date.now());
      if(!observed||observed.reset.resetsAt<=Date.now()||prior.reset&&observed.reset.resetsAt<=prior.reset.resetsAt)return;
      const reset={...observed.reset,alternativeModels:observed.alternativeModels},pause=resetPause(reset,prior.observedAt,
        prior.configFingerprint,prior.failureTurnId??String(prior.observedAt));
      const live=this.live.get(member.room.id);
      if(pause)this.setStatus(fresh,live?.active?live.opened.state:'held',{code:'agy_quota',failures:this.storedStatus(fresh.scope)?.failures,
        providerPause:{...pause,model,launchKey}});
    }).catch(()=>{}).finally(()=>{this.quotaUsageInFlight=false;});
  }

  private backoff(member:Member,code:string):{failures:number;delay:number}{
    const failures=Math.min(6,(this.storedStatus(member.scope)?.failures??0)+1);
    const delay=permanentHold.has(code)?300000:code==='agy_quota'?120000:code==='agy_login_required'||code==='agy_unavailable'?30000:
      Math.min(120000,5000*2**(failures-1));
    return{failures,delay};
  }

  private profileSource(peer:Peer):AgyTurnFailure['profileSource']{
    return this.ports.profileSource?.(peer);
  }

  private settleNotice(entry:Live,notice:Pick<RuntimeNotice,'id'|'attemptId'>,receipt:AgyPromptReceipt,commandId?:number,grant?:RoomWakeGrant):void{
    const {route}=entry.opened,{id,attemptId}=notice;
    if(receipt.state==='submitted'||this.holdersDetached||this.live.get(route.roomId)!==entry)return;
    this.store.transaction(()=>{
      const command=commandId!==undefined?this.custody?.commit(route,commandId):undefined;
      if(commandId!==undefined&&!command)return;
      const anchor=command&&this.custody!.notice(command);
      if(command&&!anchor)return;
      if(command?.expired||command&&!anchor?.submissionOpen){

        const peer=this.store.getPeer(route.memberId);
        if(peer&&receipt.state==='observed'&&receipt.stopReason!=='cancelled'&&receipt.stopReason!=='refusal')
          this.ports.workNoticeOutcome?.(peer,id,'submitted',route.roomId,attemptId);
        return;
      }
      const current=this.current(route,true);
      const unsent=receipt.state==='not_submitted'||receipt.state==='not_processed';
      if(command?.grant)this.wakeAdmission.settleRecovered(route.memberId,command.grant,unsent&&!!current);
      else if(unsent)grant?.unsent?.();else grant?.sent?.();
      const peer=current?.peer??this.store.getPeer(route.memberId);
      if(peer)this.ports.workNoticeOutcome?.(peer,id,unsent?'pending':
        receipt.state==='observed'&&receipt.stopReason!=='cancelled'&&receipt.stopReason!=='refusal'?'submitted':'unknown',route.roomId,attemptId);
      if(!current)return;
      if(receipt.state==='unknown'&&receipt.providerError){
        const cause=receipt.providerError;
        this.failed(current,cause.code,entry.opened.state,undefined,{...cause,model:current.peer.model,
          partial:receipt.producedOutput===true,at:Date.now(),phase:'turn',turnId:id});
      }
    });
  }

  private async runWakeNotice(member:Member,entry:Live):Promise<void>{
    const route=entry.opened.route,content:AgyPromptContent[]=[];
    let notice:RuntimeNotice|undefined,commandId:number|undefined,grant:RoomWakeGrant|undefined;
    const finish=(receipt:AgyPromptReceipt)=>{
      if(!notice||receipt.state==='submitted')return;
      this.settleNotice(entry,notice,receipt,commandId,grant);
      notice=undefined;
    };
    if(!this.ports.wakeNotice?.(member.peer,IMAGE_LIMITS.textBytes,false))return;
    try{
      await this.adapter.sendOwned(route,{noticeOnly:true,content,beforeSubmit:id=>{
        const current=this.current(route);
        if(this.draining||!current||current.peer.state!=='ready'||entry.active||entry.compacting||
          this.deliveryPaused(current.peer.id)||this.ports.wakeWork(this.pending(current)).length)return false;
        return this.store.transaction(()=>{
          notice=this.ports.wakeNotice?.(current.peer,IMAGE_LIMITS.textBytes,true);
          if(!notice)return false;
          grant=this.wakeAdmission.admit(current.peer,[],[notice]);
          if(!grant){finish({state:'not_submitted',code:'agy_submit_fenced'});return false;}
          commandId=id;
          if(id!==undefined)this.custody!.reserve({route,commandId:id,noticeId:notice.id,noticeAttemptId:notice.attemptId,grant:grant.reservation});
          content.push({type:'text',text:runtimeNoticeText(notice)});
          return true;
        });
      },receipt:finish});
    }catch(error){
      if(codeOf(error)==='agy_holder_detached')return;
    }
    finish({state:'unknown',code:'agy_unconfirmed'});
  }

  private async run(scope:AgyMemberScope,configureOnly=false,reconnectOnly=false,extraIncident?:string,idle=false):Promise<void>{
    let member=this.requireWork(scope),entry=this.live.get(scope.roomId);
    const expectedSession=member.peer.sessionId;
    const activation=formationActivation(this.store,scope.memberId),source=activation?.ownership;
    const authorize=()=>{
      const current=this.requireWork(scope);
      if(current.peer.sessionId!==expectedSession||reconnectOnly&&(!expectedSession||this.adapter.ownedSession(scope)!==expectedSession))throw gate();
      if(configureOnly&&!this.ports.profilePending?.(current.peer))throw gate();
      if(activation){
        verifyFormationActivationTarget(this.store,scope.memberId,activation);
        verifyFormationActivationOrigin(this.store,this.config,activation);
      }
      return current;
    };
    if(configureOnly&&(!member.peer.sessionId||this.adapter.ownedSession(scope)!==member.peer.sessionId)){
      this.setStatus(member,'held',{code:'agy_previous_unresolved',nextAt:Date.now()+300000});return;
    }
    if(entry?.opened.state==='ready'&&!configureOnly&&!this.ports.wakeWork(this.pending(member)).length&&!this.providerReview(member)){
      await this.runWakeNotice(member,entry);return;
    }
    if(entry?.opened.state==='held'){
      const held=entry,route=held.opened.route;
      const recovery=this.adapter.recoverHeld(route,()=>{
        const current=this.current(route);
        if(extraIncident&&this.retryIncident(route)!==extraIncident)throw gate();
        const pause=this.pauses.member(route.memberId);
        if(!current||this.recoveryBusy(current,held)||providerPauseWaiting(pause)||agyAuthPending(pause)&&!reconnectOnly||
          !reconnectOnly&&!this.ports.wakeWork(this.pending(current)).length&&!this.providerReview(current))throw gate();
        this.setStatus(current,'held',{code:'agy_recovery_resetting',failures:this.status(scope.roomId)?.failures});
      },!!extraIncident);
      held.resetting=recovery;
      try{
        if(!await recovery||this.closes.has(scope.roomId)){
          const current=this.current(route);
          if(current&&this.status(scope.roomId)?.code==='agy_recovery_resetting')
            this.setStatus(current,held.opened.state,{code:held.opened.state==='held'?this.heldCode(route):undefined});
          return;
        }
        entry=undefined;
        const current=this.find(scope);
        if(!current||!this.enabled(current))return;
        this.setStatus(current,'offline',{},true);
        if(current.room.paused)return;
      }catch(error){
        const current=this.find(scope);
        if(current&&this.enabled(current)&&codeOf(error)!=='agy_room_changed'){
          if(this.live.get(scope.roomId)===held){
            this.recordRecoveryBlock(current,held,'agy_recovery_close_unverified');
          }else this.failed(current,'agy_disconnected');
        }
        return;
      }finally{delete held.resetting;}
    }
    if(!entry){
      const prior=this.status(scope.roomId);
      const observed=this.adapter.openingGeneration?.(scope);
      const generation=prior?.preparingGeneration&&prior.preparingGeneration===observed?
        observed:prior?.openingGeneration??activation?.creationRuntimeId??observed;

      const previous=new Map([...this.store.rooms.members(scope.roomId,true),...this.store.rooms.leftMemberships(scope.memberId)].map(old=>[old.id,old]));

      const localProbe=idle&&!expectedSession&&!agyAuthPending(prior?.providerPause)&&!this.adapter.exhaustedOpening?.(scope);
      for(const old of previous.values()){
        if(old.id===scope.membershipId?!localProbe:this.store.getPeer(old.peerId)?.host!=='agy')continue;
        const state=await this.adapter.previousProcessState({roomId:old.roomId,memberId:old.peerId,membershipId:old.id});
        if(state==='alive'||state==='unknown')throw new BridgeError('agy_previous_unresolved','先前的 AGY 房间进程仍待核验。');
      }
      member=this.requireWork(scope);

      if(!extraIncident&&!activation&&!configureOnly&&!agyAuthPending(prior?.providerPause)&&
        !prior?.receivedSid&&expectedSession&&this.ports.historyMissing?.(member.peer))return;
      if(!idle&&!activation&&!configureOnly&&!reconnectOnly&&!prior?.receivedSid&&!hasRecreation(this.store,scope)&&
        !this.ports.wakeWork(this.pending(member)).length&&!this.providerReview(member))return;
      authorize();
      const token=randomUUID(),abort=new AbortController();
      const counters={listed:0,verified:0,rejected:0,acpUpdates:0};
      const pluginRevision=this.ports.pluginRevision?.();
      let hookToken:string|undefined;
      let hookBundle:AgyLaunchHookBundle|undefined;
      const sessionId=restoreAgyReceipt(this.store,this.adapter,scope)??source?.sessionId;
      const permit=recreation(this.store,scope);
      const receipt=agyOpeningStatus(this.store,scope);
      if(!sessionId&&receipt?.receivedSid)return this.lostReceipt(member,receipt.openingGeneration,permit);
      const guardPermit=(current:Member)=>{
        if(permit&&(permit.state!=='armed'||agyOpeningStatus(this.store,scope)?.receivedSid||!this.mayRecreate(current,permit)))
          throw new BridgeError('agy_previous_unresolved','重新创建 Gemini 的条件变了，先不重建。');
      };
      if(permit){
        guardPermit(member);
        if(generation===permit.holder.generation){
          if(await this.adapter.previousProcessState(scope)!=='dead'||
            !isDeepStrictEqual(this.adapter.emptyHolder?.(scope,true),permit.holder))
            throw new BridgeError('agy_previous_unresolved','还没确认 Gemini 原来的进程已经退出，先不重建。');
          member=authorize();guardPermit(member);
        }
      }
      if(!sessionId&&(!this.unbound(member)||activation?.state==='submitted'&&!generation||
        generation!==this.adapter.openingGeneration?.(scope)))
        throw new BridgeError('agy_previous_unresolved','未能核实这个成员的原 Gemini 会话，请从组队入口核对原成员。');
      if(sessionId&&expectedSession&&expectedSession!==sessionId)throw new BridgeError('agy_session_unverified','Gemini 原会话与成员登记不一致。');
      const authorizeEmptyRetry=(previousGeneration:string)=>{
        const current=authorize();
        guardPermit(current);
        if(previousGeneration!==generation||!permit&&!this.unbound(current))
          throw new BridgeError('agy_previous_unresolved','Gemini 原有创建归属或投递状态已改变。');
        return current;
      };
      const auth=agyAuthPending(prior?.providerPause);
      if(!auth)this.setStatus(member,'starting',{code:prior?.code,failures:prior?.failures});
      this.openings.set(scope.roomId,abort);
      this.openingCounters.set(token,counters);
      let opened:AgyOpenResult;
      let resumeRejection:AgyResumeRejection|undefined;
      let foregroundResume:(()=>void)|undefined;
      let launch:ReturnType<typeof agyLaunch>;
      try{
        const config={...this.config};
        launch=this.selectLaunch(source??scope,config);
        const exhausted=!sessionId&&generation&&this.adapter.exhaustedOpening?.(scope)===generation;
        if(!sessionId&&(auth&&(idle||exhausted)||idle&&!exhausted)){
          if(auth){
            if(!this.adapter.checkLoginOwned)throw new BridgeError('agy_login_required','Gemini 的登录状态还没确认。');
            const guard=()=>{
              const current=authorize();
              if(this.recoveryBusy(current)||!this.unbound(current)||this.openings.get(scope.roomId)!==abort||
                this.status(scope.roomId)?.state==='waiting_user'||generation&&this.adapter.openingGeneration?.(scope)!==generation||
                !isDeepStrictEqual(prior?.providerPause,this.pauses.member(scope.memberId)))throw gate();
            };
            const confirmed=await this.adapter.checkLoginOwned({scope,cwd:member.peer.cwd,...launch,configureEnvironment:base=>launchEnvironment('agy',config,base),
              intent:'create',authorize:guard,signal:abort.signal,authorizeEmptyRetry});
            guard();

            if(!confirmed)throw new BridgeError('agy_login_required','还没确认 Gemini 登录成功。');
          }
          if(exhausted){
            if(this.adapter.exhaustedOpening?.(scope)!==generation)throw gate();
            this.setStatus(member,'held',{code:'agy_empty_retry_used',openingGeneration:generation,
              turnFailure:undefined,providerPause:undefined});
          }else this.setStatus(member,'offline',{turnFailure:undefined,providerPause:undefined});
          return;
        }
        const hook=this.ports.hookConfig?.();
        hookToken=hook?randomUUID():undefined;
        hookBundle=hook&&hookToken?createAgyLaunchHookBundle(hook.home,{token:hookToken,entry:hook.entry,node:hook.node}):undefined;
        this.custody?.begin(scope,{token,hookToken,hookBundle,pluginRevision,launchKey:launch.launchKey,expectedSession});
        opened=await this.adapter.openOwned({scope,cwd:member.peer.cwd,...launch,matchesLegacyKey:launch.matchesLegacyKey,
          configureEnvironment:base=>launchEnvironment('agy',config,base),
          intent:sessionId?'resume':'create',expectedSessionId:sessionId??undefined,
          resumeRejected:({sessionId,generation,process,transcriptRoot})=>{
            if(expectedSession&&sessionId===expectedSession&&!activation&&!auth)
              resumeRejection={sessionId,generation,process,transcriptRoot};
          },
          authorizeForegroundResume:record=>foregroundResume=authorizeAgyForegroundResume(this.store,record),
          ...(source?{restoreFrom:source}:{}),

          ...(hookBundle?{addDirs:[hookBundle.dir],...(process.platform==='win32'?{extraEnv:{[AGY_HOOK_NODE_ENV]:hookBundle.node}}:{})}:{}),
          mcpServers:this.ports.mcpServers?.(scope,token),authorize,signal:abort.signal,
          ...(permit?{recreate:permit.holder,consumeRecreation:()=>this.store.transaction(()=>{
            guardPermit(authorize());
            saveRecreation(this.store,scope,undefined);
          })}:{}),
          authorizeEmptyRetry,
          prepareCreate:(previousGeneration,preparingGeneration)=>this.store.transaction(()=>{
            const current=authorizeEmptyRetry(previousGeneration);

            if(activation?.state==='submitted'&&activation.creationRuntimeId!==previousGeneration&&
              !updateFormationActivation(this.store,scope.memberId,activation,'submitted',undefined,previousGeneration))throw gate();
            this.setStatus(current,'starting',{failures:prior?.failures,openingGeneration:previousGeneration,preparingGeneration});
          }),
          beforeCreate:openingGeneration=>this.store.transaction(()=>{
            const current=authorize();
            guardPermit(current);
            if(!permit&&!this.unbound(current))throw new BridgeError('agy_previous_unresolved','这个 Gemini 成员已经接上了会话或接过任务，不能重新创建。');
            if(activation&&!updateFormationActivation(this.store,scope.memberId,activation,'submitted',undefined,openingGeneration))throw gate();
            this.setStatus(current,'starting',{failures:prior?.failures,openingGeneration,preparingGeneration:undefined});
          }),
          stageReceipt:receipt=>stageAgyReceipt(this.store,receipt)});
      }catch(error){
        if(hookBundle&&(!this.custody||this.custody.current()&&!this.custody.launchIds().has(hookBundle.launchId)))
          removeAgyLaunchHookBundle(hookBundle);
        if(this.stopping||this.openings.get(scope.roomId)!==abort||codeOf(error)==='agy_holder_detached')return;
        const current=this.find(scope);
        if(current&&this.enabled(current)&&current.peer.sessionId===expectedSession&&!this.store.setting('takeover:'+scope.memberId)&&
          (!auth||isDeepStrictEqual(prior?.providerPause,this.pauses.member(scope.memberId)))){
          const cause=error instanceof AgyRpcError?error.providerErrorFor(current.peer.model):undefined;
          const code=cause?.code??codeOf(error),failure:StoredAgyFailure={...cause,code,...launchEntryFacts(error),
            model:cause?.model??current.peer.model,profileSource:this.profileSource(current.peer),partial:false,
            phase:auth&&code==='agy_login_required'?prior?.turnFailure?.phase??'open':'open',at:Date.now()};
          if(resumeRejection)failure.resumeRejection=resumeRejection;
          if(activation&&code.startsWith('formation_'))recordFormationFailure(this.store,current.peer,activation,error);
          if((code==='agy_empty_retry_used'||code==='agy_recreation_used')&&!auth){
            this.setStatus(current,'held',{code,openingGeneration:generation,turnFailure:undefined,providerPause:undefined});
          }else if(configureOnly){
            const {failures,delay}=this.backoff(current,code);

            this.setStatus(current,'offline',{code,failures,nextAt:Date.now()+delay});
          }else this.failed(current,code,'offline',undefined,failure);
        }
        return;
      }finally{
        if(this.openings.get(scope.roomId)===abort){this.custody?.end(scope);this.openings.delete(scope.roomId);}
        this.openingCounters.delete(token);
      }
      if(this.stopping)return;
      entry={opened,token,counters,pluginRevision,hookToken,hookBundle,transcriptCursor:createTranscriptCursor(),reportedHookFaults:new Set(),launchKey:launch.launchKey};
      this.live.set(scope.roomId,entry);
      try{
        this.store.transaction(()=>{
          member=this.requireWork(scope);
          foregroundResume?.();
          if(member.peer.sessionId!==expectedSession||this.adapter.openingGeneration&&
            (this.adapter.openingGeneration(scope)!==opened.route.generation||this.adapter.ownedSession(scope)!==opened.route.sessionId))throw gate();
          if(activation)verifyFormationActivationTarget(this.store,scope.memberId,activation);
          if(scopeKey(opened.route)!==scopeKey(scope)||sessionId&&sessionId!==opened.route.sessionId)throw gate();
          this.store.updatePeer(member.peer.id,{sessionId:opened.route.sessionId,permission:opened.permission,
            ...(activation?{launchFailure:undefined}:{})});
          this.ports.registered?.(opened,this.store.peer(member.peer.id));
          finishAgyForegroundResume(this.store,opened.route);
          const previous=this.status(scope.roomId),recoveredOpen=previous?.turnFailure?.phase==='open'||agyAuthPending(previous?.providerPause);
          if(auth&&(this.recoveryBusy(member,entry)||previous?.state==='waiting_user'||
            !isDeepStrictEqual(prior?.providerPause,previous?.providerPause)))throw gate();
          this.setStatus(member,opened.state,{openingGeneration:undefined,preparingGeneration:undefined,...(opened.state==='held'?{code:this.heldCode(opened.route)}:{}),
            ...(recoveredOpen&&(!auth||opened.state==='ready')?{turnFailure:undefined,providerPause:undefined}:{})});
          if(activation)finishFormationActivation(this.store,member.peer.id,activation);
        });
        if(!this.current(opened.route))throw gate();
        this.adapter.activateOwned(opened.route);
      }catch(error){
        await this.close(scope.roomId,entry);
        throw error;
      }
    }
    try{await this.prepareAndDeliver(member,entry,configureOnly);}
    catch(error){this.jobFailed(member,error,entry);}
  }

  private async prepareAndDeliver(member:Member,entry:Live,configureOnly:boolean):Promise<void>{
    const {scope}=member;
    const providerBoundary=this.providerBoundary(scope.memberId)?.id??null;
    if(!sameAgyLaunch(entry.launchKey,this.selectLaunch(scope))||this.adapter.needsReplacement?.(entry.opened.route)){
      entry.pendingLaunchRecycle=true;
      if(this.reconnectReady(entry))void this.close(scope.roomId,entry,true);
      return;
    }
    if(entry.opened.state!=='ready')return;
    try{await this.ports.prepareProfile?.(this.store.peer(member.peer.id));}
    catch(error){throw error instanceof BridgeError?error:new BridgeError('agy_profile_unapplied','Gemini 的模型设置暂未就绪。');}
    if(configureOnly)return;
    const pending=this.pending(member),triggers=this.ports.wakeWork(pending);
    let review=this.providerReview(member);
    const standalone=!triggers.length;
    if(standalone&&!review||review&&!this.reconnectReady(entry))return;
    if(review&&this.recoveryBusy(member,entry)){

      if(!triggers.length||!this.store.questions(true).some(q=>q.to===member.peer.id&&q.status==='pending'&&
        q.pairId===scope.roomId&&triggers.some(item=>item.message.id===q.messageId)))return;
      review=undefined;
    }

    const preRenderOperatorIds=new Set(pending.filter(original=>original.message.intent==='operator').map(original=>original.message.id));
    let batch=standalone?[]:selectAgyBatch(this.store,pending);
    if(!standalone&&!batch.length)return;
    const {opened}=entry,route=opened.route,promptBatchId=randomUUID();
    const render=async(items:readonly AgyRoomOriginal[])=>{
      let result;
      try{result=await this.ports.render(opened,items,this.adapter.contextRecoveryNeeded(route),standalone?undefined:promptBatchId,
        review?AGY_PROVIDER_REVIEW:undefined);}
      catch(error){throw error instanceof BridgeError?error:new BridgeError('agy_render_unavailable','Gemini 消息暂时无法准备。');}
      if(!Number.isInteger(result.count)||result.count<(standalone?0:1)||result.count>items.length||!result.content.length)
        throw new BridgeError('agy_render_unavailable','AGY 原文暂无法以当前宿主能力完整投递。');
      return result;
    };
    let rendered=await render(batch);

    if(!rendered.selected&&rendered.count<batch.length&&batch.slice(rendered.count).some(original=>original.message.intent==='operator')){
      const operators=batch.filter(original=>original.message.intent==='operator');
      if(operators.length){
        batch=operators;
        rendered=await render(batch);
      }
    }

    if(!standalone&&!payloadWakeWork(triggers,rendered.selected??batch.slice(0,rendered.count)).length){
      const start=pending.findIndex(row=>row.message.id===triggers[0]!.message.id);
      if(start<1)return;
      batch=selectAgyBatch(this.store,pending.slice(start));
      rendered=await render(batch);
    }
    const {content,count,imageScope,rules,contextRecovery}=rendered;
    const selected=rendered.selected??batch.slice(0,count),first=selected[0];
    if(this.draining||this.stopping||this.live.get(route.roomId)!==entry)return;

    const arrivedOperator=this.pending(member).some(original=>original.message.intent==='operator'&&!preRenderOperatorIds.has(original.message.id));
    if(arrivedOperator){
      this.ports.wake();return;
    }
    let claims:DeliveryClaim[]=[];
    let rulesDelivery:MemberRuleDelivery|undefined;
    let notice:RuntimeNotice|undefined;
    let grant:RoomWakeGrant|undefined;
    const prompt=[...content],noticeBudget=IMAGE_LIMITS.textBytes-content.reduce((bytes,block)=>bytes+(block.type==='text'?Buffer.byteLength(block.text):0),0);
    const imageScopes=new Set(imageScope?[imageScope]:[]);
    let compact=false;
    let preparationFenced=false;
    const firstOrigin=first&&this.userRequests.origin(first.message);
    const origin=first&&{messageId:first.message.id,senderMemberId:first.message.senderId,
      senderSessionId:firstOrigin?.sessionId??this.store.getPeer(first.message.senderId)?.sessionId??''};
    let commandId:number|undefined;
    const promptToken:RoomReceiptToken|undefined=first&&{id:promptBatchId,anchor:first.message.id};
    const promptCursor=createTranscriptCursor({trackTurnSteps:true});
    const activeState:NonNullable<Live['active']>={
      originMessageId:first?.message.id??promptBatchId,
      providerReview:review,
      providerBoundary,
      minStepIndex:0,
      lastInvocationNum:0,
      initialClaims:[],
      promptToken,
      promptCursor,
      confirmedMessageIds:selected.map(original=>original.message.id),
      pendingMidturnMessageIds:[],
      imageScopes,
      midturnBatches:new Map(),
    };
    const preCandidate=this.transcriptCandidate(activeState,route,entry.opened.transcriptRoot);
    if(preCandidate)initTranscriptCursorAtEnd(preCandidate,route.sessionId,promptCursor,entry.opened.transcriptRoot,{force:true});
    entry.active=activeState;
    let settled=false;
    try{
      await this.adapter.sendOwned(route,{
        ...(origin?{origin}:{noticeOnly:true as const}),content:prompt,contextRecovery,
        beforeSubmit:id=>{
          if(this.draining||(this.providerBoundary(route.memberId)?.id??null)!==providerBoundary){preparationFenced=true;return false;}
          const current=this.current(route);
          if(!current||this.deliveryPaused(current.peer.id))return false;

          if(rendered.imageCurrent&&!rendered.imageCurrent()){preparationFenced=true;return false;}
          const candidate=this.transcriptCandidate(activeState,route,entry.opened.transcriptRoot);
          if(candidate)initTranscriptCursorAtEnd(candidate,route.sessionId,activeState.promptCursor,entry.opened.transcriptRoot);
          try{
            claims=this.store.transaction(()=>{
              const work=this.ports.wakeWork(this.pending(current));

              if(standalone&&work.length||review&&this.recoveryBusy(current)){preparationFenced=true;throw claimChanged();}
              if(review)this.takeProviderReview(current,review);
              grant=this.wakeAdmission.admit(current.peer,payloadWakeWork(work,selected),standalone&&review?
                [{id:'agy-provider:'+review.turnId,message:AGY_PROVIDER_REVIEW,state:'pending',wake:true}]:[]);
              if(!grant){preparationFenced=true;throw claimChanged();}
              const claimed=selected.map(({delivery})=>{
                if(!this.store.rooms.claim(delivery,route.generation,delivery.attempts))throw claimChanged();
                return {...delivery,attempts:delivery.attempts+1,epoch:route.generation};
              });

              if(rules)rulesDelivery=this.ports.rulesSubmitting?.(route,rules);

              if(promptToken&&noticeBudget>0)notice=this.ports.prepareWorkNotice?.(current.peer,noticeBudget);
              if(notice)prompt.unshift({type:'text',text:runtimeNoticeText(notice)});
              if(promptToken)saveRoomBatch(this.store,{...this.batchTarget(route,'prompt'),noticeAttempts:notice?.attemptId?{[notice.id]:notice.attemptId}:undefined},promptToken,
                claimed.map(delivery=>({id:delivery.messageId,claim:{attempts:delivery.attempts,epoch:delivery.epoch!}})),
                notice?[notice.id]:[]);
              if(promptToken)roomNoticeTurn(this.store,current.peer,promptToken.id,{kind:'start'});
              activeState.initialClaims=selected.map(({message},index)=>({
                messageId:message.id,...(message.topicId?{topicId:message.topicId}:{}),
                attempts:claimed[index]!.attempts,epoch:route.generation,
              }));
              activeState.submittedAt=Date.now();
              if(current.peer.model&&this.adapter.modelProfile(current.peer,'provider').model===current.peer.model)
                activeState.providerScope=agyProviderScope(this.store,current.peer,route.generation);
              commandId=id;
              if(id!==undefined)this.custody!.reserve({route,commandId:id,origin,noticeId:notice?.id,noticeAttemptId:notice?.attemptId,
                rules:rulesDelivery,grant:grant.reservation},activeState);
              recordTipOmission(this.store,rendered.tipOmission);
              return claimed;
            });
            delete entry.completedAt;
            return true;
          }catch(error){
            if(error instanceof BridgeError&&error.code==='agy_claim_changed'){
              if(review)preparationFenced=true;
              return false;
            }
            throw error;
          }
        },
        receipt:async receipt=>{
          compact=await this.settle(entry,activeState,route,claims,receipt,rulesDelivery,notice,commandId,grant);
          if(receipt.state!=='submitted')settled=true;
        },
      });
      if(this.stopping||this.live.get(route.roomId)!==entry)return;
    }catch(error){
      if(this.stopping||settled||codeOf(error)==='agy_holder_detached')return;
      await this.settleUnverifiedMidturn(entry,activeState,route);
      if(preparationFenced&&codeOf(error)==='agy_submit_fenced')return;
      const hasUnsettledInitial=claims.some(claim=>{
        const state=this.store.rooms.delivery(claim)?.state;
        return state==='sending'||state==='runtimeQueued';
      });
      if(hasUnsettledInitial)await this.tryVerifyPromptFromTranscript(entry,activeState,route,notice);

      this.store.transaction(()=>{for(const claim of claims){
        const latest=this.store.rooms.delivery(claim);
        if(latest?.state==='sending'||latest?.state==='runtimeQueued')
          this.store.rooms.transition(claim,'unknown',{expected:claim,error:codeOf(error)});
      }});
      const fresh=this.current(route);
      if(fresh&&!activeState.reviewRevoked&&providerBoundary===(this.providerBoundary(route.memberId)?.id??null))
        this.failed(fresh,codeOf(error),entry.opened.state,undefined,undefined,'turn');
    }finally{
      entry.active=undefined;
      if(!this.stopping&&entry.pendingLaunchRecycle&&entry.opened.state==='ready'&&this.live.get(route.roomId)===entry&&this.reconnectReady(entry))
        void this.close(scope.roomId,entry,true);
    }
    if(compact)await this.compactIdle(route,providerBoundary);
  }

  private async compactIdle(route:AgyRoute,providerBoundary:string|null):Promise<void>{
    const entry=this.live.get(route.roomId);
    if(!entry||!sameRoute(entry.opened.route,route))return;
    try{
      const result=await this.adapter.compactIdle(route,()=>{
        const member=this.current(route);
          if(this.draining||!member||providerBoundary!==(this.providerBoundary(route.memberId)?.id??null))return false;
        entry.compacting=true;
        return true;
      });
      if(result?.state==='observed'&&result.stopReason==='end_turn'){
        const current=this.current(route,true);
        if(current)this.ports.compacted?.(current.peer,randomUUID());
      }
      if(result)this.store.event('agy.compaction.outcome',{...route,state:result.state==='observed'?'returned':result.state,
        ...('stopReason'in result?{stopReason:result.stopReason}:'code'in result?{code:result.code}:{})});
    }catch(error){
      if(!this.stopping&&codeOf(error)!=='agy_holder_detached')this.store.event('agy.compaction.outcome',{...route,code:codeOf(error)});
    }
    finally{entry.compacting=undefined;}
  }

  private recordRecoveryBlock(member:Member,entry:Live,code:AgyRecoveryBlock):void{
    const route=entry.opened.route;
    const block=this.store.transaction(()=>{
      const actionable=this.ports.wakeWork(this.pending(member));
      this.setStatus(member,'held',{code,failures:this.status(route.roomId)?.failures});
      const notified=entry.recoveryBlock?.notified??false;
      const pending=!notified&&actionable.find(original=>{
        const {senderId,senderMembershipId}=original.message,sender=this.store.getPeer(senderId);
        return sender&&memberEnabled(this.store,sender)&&this.store.rooms.membership(route.roomId,senderId)?.id===senderMembershipId;
      });
      if(pending)this.ports.recoveryBlocked?.(pending.message.senderId,route,code,
        code==='agy_recovery_already_used'?this.retryIncident(route):undefined);
      return{code,notified:notified||!!pending};
    });
    if(block)entry.recoveryBlock=block;
  }

  exposeImage(route:AgyRoute,scope:string):void{
    const entry=this.live.get(route.roomId);
    if(entry?.active&&sameRoute(entry.opened.route,route)&&this.current(route)&&!entry.active.imageScopes.has(scope)){
      entry.active.imageScopes.add(scope);
      this.custody?.update(route,entry.active);
    }
  }


  private completedWork(route:AgyRoute,active:NonNullable<Live['active']>,issued:BatchReceipt){
    if(active.extraOriginalRead)return;
    const cursor=active.promptCursor,work=cursor.turnSteps?.work,hit=cursor.batches.get(issued.id);
    if(!work||work.pending.length||!work.mcpSteps.length||work.lastWorkStep===undefined||hit?.kind!=='prompt'||hit.stepIndex!==work.promptStep||
      !matchesOrderedIds(issued.claims,hit.shortIds)||issued.claims.length!==active.initialClaims.length)return;
    const ids=new Set<string>();
    const observed=(claim:AgyActiveDeliveryCopy)=>{
      ids.add(claim.messageId);
      if(ids.size>32||claim.epoch!==route.generation)return false;
      const copy=this.store.rooms.delivery({messageId:claim.messageId,membershipId:route.membershipId});
      return copy?.state==='contextObserved'&&copy.eligibility==='ready'&&sameAttempt(copy,claim);
    };
    if(!active.initialClaims.every((claim,index)=>{
      const saved=issued.claims[index]!;
      return saved.id===claim.messageId&&saved.claim.attempts===claim.attempts&&saved.claim.epoch===claim.epoch&&observed(claim);
    }))return;
    for(const batch of active.midturnBatches.values()){
      if(batch.claims.length&&(!batch.observed||!batch.claims.every(observed)))return;
    }
    return{roomMessageIds:[...ids],promptStep:work.promptStep,lastWorkStep:work.lastWorkStep,mcpSteps:work.mcpSteps};
  }

  private providerSignal(peer:Peer,scope:string,turn:string,kind:'failure'|'output'){
    recordRoomProvider(this.store,peer,scope,turn,kind);
  }


  private async settle(live:Live,active:NonNullable<Live['active']>,route:AgyRoute,claims:readonly DeliveryClaim[],
    receipt:AgyPromptReceipt,rules?:MemberRuleDelivery,notice?:Pick<RuntimeNotice,'id'|'attemptId'>,commandId?:number,grant?:RoomWakeGrant):Promise<boolean>{

    if(receipt.state==='submitted')return false;
    let failure:AgyTurnFailure|undefined,noOutput=false;
    const entry=live;
    const detached=()=>commandId!==undefined&&(this.holdersDetached||this.live.get(route.roomId)!==entry);
    if(detached())return false;
    const member=this.current(route,'receipt');

    const nativeFailure=receipt.state==='unknown';
    let transcriptScanned=false,incomplete=false,workFile:string|undefined,providerFile:string|undefined;
    if((claims.length>0||active.providerReview)&&(receipt.state==='unknown'||receipt.state==='observed')){
      const candidate=this.transcriptCandidate(active,route,entry.opened.transcriptRoot);
      if(candidate){
        const cursor=active.promptCursor,{file,dev,ino,offset}=cursor;
        if(active.roomActivity&&receipt.state==='observed'&&receipt.stopReason==='end_turn')cursor.workPromptId=active.promptToken?.id;
        const read=await readAgyTranscriptChunk(candidate,route.sessionId,cursor,entry.opened.transcriptRoot);
        const complete=read===true&&cursor.offset===cursor.size&&!cursor.remainder;
        if(complete&&cursor.turnSteps?.work?.lastWorkStep!==undefined)workFile=candidate;
        if(active.providerScope&&!nativeFailure){

          incomplete=complete?!!file&&(cursor.file!==file||cursor.dev!==dev||cursor.ino!==ino||cursor.offset<offset):
            read!==undefined||!!file;
          if(complete&&!incomplete)providerFile=candidate;
        }
        transcriptScanned=true;
      }
    }
    if(detached())return false;
    const producedWork=(beforeStep=Infinity)=>('producedOutput'in receipt&&!!receipt.producedOutput)||!!active.roomActivity||
      active.promptCursor.turnSteps?.firstSuccessStep!==undefined&&active.promptCursor.turnSteps.firstSuccessStep<beforeStep;

    if(receipt.state==='observed'&&receipt.stopReason==='end_turn'){
      const steps=active.promptCursor.turnSteps,lastError=steps?.lastError;
      if(lastError&&(steps?.lastSuccessStep===undefined||steps.lastSuccessStep<lastError.stepIndex)){
        const peer=member?.peer??this.store.getPeer(route.memberId);
        const model=peer?.sessionId===route.sessionId?peer.model:undefined;
        const cause=classifyAgyProviderError({message:lastError.error,activeModel:model})??{code:'agy_provider_error'};
        failure={...cause,code:cause.code??'agy_provider_error',model:cause.model??model,
          profileSource:member&&this.profileSource(member.peer),
          partial:producedWork(lastError.stepIndex),phase:'turn',at:Date.now()};
      }else if(!producedWork()&&![...active.midturnBatches.values()].some(batch=>batch.observed)){
        noOutput=true;

        this.store.event('agy.turn.no_output',{roomId:route.roomId,memberId:route.memberId,sessionId:route.sessionId});
        receipt={state:'unknown',code:'agy_turn_no_output',retryReady:true};
      }
    }
    if(member&&receipt.state==='unknown'&&!noOutput)failure={...receipt.providerError,code:receipt.code,model:receipt.providerError?.model??member.peer.model,
      profileSource:this.profileSource(member.peer),partial:producedWork(),phase:'turn',at:Date.now()};
    if(member&&receipt.state==='observed'&&receipt.stopReason==='refusal')
      failure={code:'agy_refusal',model:member.peer.model,profileSource:this.profileSource(member.peer),partial:false,phase:'turn',at:Date.now()};
    const providerTurn=active.promptToken?.id??(active.providerReview?active.originMessageId:undefined);
    if(failure)failure.turnId=providerTurn;
    if(failure&&!failure.partial&&receipt.state==='observed'&&receipt.stopReason==='end_turn')
      receipt={state:'unknown',code:failure.code,retryReady:true};
    const safelyRejected=receipt.state==='not_submitted'||receipt.state==='not_processed';
    const needsPromptCheck=claims.length>0&&(receipt.state==='unknown'||receipt.state==='observed'&&['cancelled','refusal'].includes(receipt.stopReason));
    const promptVerified=needsPromptCheck&&await this.tryVerifyPromptFromTranscript(live,active,route,notice,transcriptScanned);
    if(detached())return false;
    await this.settleUnverifiedMidturn(live,active,route);
    if(detached())return false;

    const scannedFile=workFile??providerFile;
    if(scannedFile){
      let unchanged=false;
      try{unchanged=isAgyTranscriptCursorUnchanged(active.promptCursor,{file:scannedFile,root:entry.opened.transcriptRoot},route.sessionId);}
      catch{                     }
      if(!unchanged){workFile=undefined;incomplete=true;}
    }
    return this.store.transaction(()=>{
      const command=commandId!==undefined?this.custody!.commit(route,commandId):undefined;
      if(commandId!==undefined&&!command)return false;
      const boundary=this.providerBoundary(route.memberId);

      const sameBoundary=active.providerBoundary===undefined?
        !boundary||active.submittedAt!==undefined&&boundary.at<active.submittedAt:active.providerBoundary===(boundary?.id??null);
      const providerCurrent=!!member&&sameBoundary&&!active.reviewRevoked&&!command?.reviewRevoked;
      const observed=receipt.state==='observed'&&receipt.stopReason!=='refusal'&&receipt.stopReason!=='cancelled';

      const owner=!command?.expired&&(providerCurrent||observed&&!failure)?this.current(route,'receipt'):undefined;
      const current=owner?.room.paused?undefined:owner;
      const anchor=command&&this.custody!.notice(command);
      const scoped=!command?.noticeId||!!anchor;
      const noticePeer=scoped&&notice&&this.store.getPeer(route.memberId);
      if(receipt.state==='unknown'&&receipt.imageRejection&&current)
        this.ports.imageRejected?.(route,[...active.imageScopes],receipt.imageRejection);

      const refundable=safelyRejected&&!command?.expired&&scoped&&(!command?.noticeId||anchor?.submissionOpen)&&claims.length===active.initialClaims.length&&
        claims.every(claim=>{
          const row=this.store.rooms.delivery(claim);
          return row?.state==='sending'&&row.attempts===claim.attempts&&row.epoch===claim.epoch;
        });
      const withdrawn=refundable&&(active.promptToken?withdrawRoomBatch(this.store,route.membershipId,active.promptToken):!!active.providerReview);
      if(scoped){
        if(command?.grant)this.wakeAdmission.settleRecovered(route.memberId,command.grant,!!withdrawn&&!!current);
        else if(withdrawn)grant?.unsent?.();else grant?.sent?.();
      }
      if(safelyRejected&&!withdrawn){
        for(const claim of claims)if(this.store.rooms.delivery(claim)?.state==='sending')
          this.store.rooms.transition(claim,'unknown',{expected:claim,error:'agy_unconfirmed'});
        if(noticePeer&&notice&&anchor?.submissionOpen)this.ports.workNoticeOutcome?.(noticePeer,notice.id,'unknown',route.roomId,notice.attemptId);
        return false;
      }
      if(current){
        if(safelyRejected)this.ports.rulesSettled?.(route,rules,false);
        else if(promptVerified||observed)
          this.ports.rulesSettled?.(route,rules,true);
      }
      if(notice&&noticePeer&&!promptVerified)this.ports.workNoticeOutcome?.(noticePeer,notice.id,safelyRejected?'pending':
        observed?'submitted':'unknown',route.roomId,notice.attemptId);
      const issued=current&&receipt.state==='observed'&&active.promptToken?
        readVerifiedRoomBatch(this.store,this.batchTarget(route,'prompt'),active.promptToken):undefined;

      if(current&&providerCurrent&&providerTurn&&active.providerScope&&!entry.evidence&&entry.opened.state!=='offline'&&
        entry.active===active&&this.live.get(route.roomId)===entry&&
        active.providerScope===agyProviderScope(this.store,current.peer,route.generation)&&
        this.adapter.modelProfile(current.peer,'provider').model===current.peer.model){
        const scope=active.providerScope;
        if(failure&&agyTransientProviderFailure(failure)&&(nativeFailure||!incomplete))
          this.providerSignal(current.peer,scope,providerTurn,'failure');
        else if(failure)recordRoomProvider(this.store,current.peer,scope,providerTurn,'invalidate');
        else if(receipt.state==='observed'&&receipt.stopReason==='end_turn'&&receipt.modelResponse&&!incomplete&&
          (active.promptToken?issued:active.providerReview))
          this.providerSignal(current.peer,scope,providerTurn,'output');
      }
      if(owner&&failure){


        const review=failure.turnId&&agyTransientProviderFailure(failure)&&
          (active.providerReview||failure.partial||promptVerified)?
          {sessionId:route.sessionId,turnId:failure.turnId,boundary:boundary?.id??null}:undefined;
        this.failed(owner,failure.code,owner.room.paused?'held':entry.opened.state,
          receipt.state==='unknown'?receipt.recoveryPossible:undefined,failure,undefined,review);
      }
      for(const claim of claims){

        const verified=promptVerified&&this.store.rooms.delivery(claim);
        if(verified&&verified.state==='contextObserved'){
          if(owner&&failure){
            const message=this.store.rooms.message(claim.messageId);
            if(message)this.ports.deliveryHeld?.(message,verified,failure.code,undefined,failure);
          }
          continue;
        }
        const state=receipt.state==='not_submitted'||receipt.state==='not_processed'?'accepted':receipt.state==='unknown'?'unknown':
          receipt.stopReason==='refusal'?'refused':receipt.stopReason==='cancelled'?'unknown':'contextObserved';
        const code='code'in receipt?receipt.code:state==='refused'?'agy_refusal':receipt.stopReason==='cancelled'?'agy_cancelled':undefined;
        const effect=issued?.claims.find(item=>item.id===claim.messageId&&item.claim.attempts===claim.attempts&&item.claim.epoch===claim.epoch)?.effect;
        const saved=this.store.rooms.transition(claim,state,{expected:claim,effect,historyOnly:!owner||entry.evidence?true:undefined,evidence:receipt.state==='observed'?'AGY ACP '+receipt.stopReason:undefined,
          error:code});
        if(owner&&saved&&!noOutput&&(state==='refused'||state==='unknown'||failure)){
          const message=this.store.rooms.message(claim.messageId);

          if(message)this.ports.deliveryHeld?.(message,saved,failure?.code??code??'agy_unconfirmed',
            receipt.state==='unknown'?receipt.recoveryPossible:undefined,failure);
        }
      }
      if(!owner||failure)return false;
      if(noOutput||observed){
        if(providerCurrent)this.setStatus(owner,'ready',{turnFailure:undefined,providerPause:undefined});
        if(noOutput)return false;
        entry.completedAt=Date.now();
        if(current){
          const turnId=receipt.state==='observed'&&receipt.stopReason==='end_turn'?active.promptToken?.id:undefined;
          const finished=turnId&&issued&&providerCurrent&&this.live.get(route.roomId)===entry&&entry.active===active&&
            !this.disconnected.has(route.generation)&&entry.opened.state!=='offline';
          if(finished)roomNoticeTurn(this.store,current.peer,turnId,{kind:'end'});
          const work=finished&&workFile?this.completedWork(route,active,issued):undefined;
          this.ports.completed?.(route,turnId,work);
        }
        return !!current&&providerCurrent;
      }else if((receipt.state==='not_submitted'||receipt.state==='not_processed')&&active.providerReview&&
        active.providerReview.boundary===(boundary?.id??null)){

        const {failures,delay}=this.backoff(owner,receipt.code);
        this.setStatus(owner,'ready',{code:receipt.code,preparation:true,failures,nextAt:Date.now()+delay,providerReview:active.providerReview});
      }else if(receipt.state==='unknown'||receipt.state==='not_submitted'||receipt.state==='not_processed')this.failed(owner,receipt.code,
        receipt.state==='unknown'&&!receipt.retryReady?'held':'ready',receipt.state==='unknown'?receipt.recoveryPossible:undefined,undefined,'turn');
      return false;
    });
  }

  private nativeState(route:AgyRoute,state:AgyReadyState):void{
    const entry=this.live.get(route.roomId);
    if(!entry||!sameRoute(entry.opened.route,route))return;
    entry.opened={...entry.opened,state};
    const current=this.current(route);
    if(current){
      if(state==='offline'){if(!entry.resetting&&!this.closes.has(route.roomId))this.failed(current,'agy_disconnected');}
      else if(state==='held')this.setStatus(current,'held',{code:this.heldCode(route)});
      else{
        const previous=this.status(route.roomId);
        if(state==='ready'){
          delete entry.recoveryBlock;

          if(previous?.state!=='ready'||previous.nextAt===undefined)this.setStatus(current,state,
            previous?.code==='agy_refusal'?{code:'agy_refusal'}:{});
        }else this.setStatus(current,state,state==='busy'?{failures:previous?.failures}:{});
      }
    }
    if(state==='offline'){
      this.live.delete(route.roomId);
      this.cleanupHookBundle(entry);
    }
    this.ports.wake();
  }

  private async nativeRequest(request:AgyNativeRequest):Promise<void>{
    const entry=this.live.get(request.route.roomId),active=entry?.active;
    if(entry?.evidence==='departed'&&sameRoute(entry.opened.route,request.route)){
      const {route}=request,ended=this.originalEnded(route,route.sessionId);
      if(!ended)throw gate();
      this.userRequests.withdraw(request,()=>!this.stopping&&this.live.get(route.roomId)===entry&&
        !!this.originalEnded(route,route.sessionId),ended==='session_changed');
      return;
    }
    if(!request.origin||!active||request.origin.messageId!==active.originMessageId){
      await this.userRequests.open(request,undefined);
      return;
    }
    const resolved=this.resolveActiveOrigin(request.route.roomId,active);
    if(resolved.kind==='ambiguous'){
      this.store.event('agy.native_user.ambiguous',{roomId:request.route.roomId,memberId:request.route.memberId,
        requestKey:request.requestKey,peers:resolved.origins.map(origin=>origin.peerId)});
      await this.userRequests.open(request,undefined,'agy_native_user_ambiguous');
      return;
    }
    if(resolved.kind!=='unique'){
      await this.userRequests.open(request,undefined,'agy_native_user_unavailable');
      return;
    }
    const expectedKey=originKeyOf(resolved.origin);
    const authorizeTurn=()=>{
      if(this.live.get(request.route.roomId)?.active!==active)return false;
      const fresh=this.resolveActiveOrigin(request.route.roomId,active);
      return fresh.kind==='unique'&&originKeyOf(fresh.origin)===expectedKey;
    };
    await this.userRequests.open(request,resolved.origin,'agy_native_user_unavailable',authorizeTurn);
  }

  private async answerNative(request:AgyNativeRequest,decision:AgyNativeDecision,authorize:(commandId?:number)=>boolean,
    receipt:AgyNativeReplyInput['receipt']):Promise<void>{
    const outcome=await this.adapter.answerNative(request.route,request.requestKey,{decision,beforeSubmit:authorize,receipt});
    const member=this.current(request.route);
    if(member&&outcome.state==='unknown')this.failed(member,outcome.code,'held');
  }

  private close(roomId:string,entry:Live,replace=false,authorize?:()=>boolean):Promise<boolean>{
    const pending=this.closes.get(roomId);if(pending)return pending;
    const {route}=entry.opened;
    if(replace&&(this.retries.get(route.generation)?.after??0)>Date.now())return Promise.resolve(false);
    const reset=entry.resetting;
    let failure:AgyRecoveryFailure|undefined;
    const closing=Promise.resolve().then(async()=>{
      await reset?.catch(()=>{});
      if(this.live.get(roomId)!==entry)return true;

      if(replace&&!entry.evidence&&(entry.opened.state!=='ready'||!this.reconnectReady(entry)||authorize&&!authorize()))return false;
      if(replace&&this.custody?.has(route.generation)){

        if(entry.evidence){
          if(!this.originalEnded(route,route.sessionId)||entry.active||this.disconnected.has(route.generation))return false;
        }
        const command=this.custody.command(route.generation);
        if(command&&!command.committed)return false;
        return this.adapter.retireOwned!(route,!!entry.evidence);
      }
      if(entry.evidence){
        this.adapter.detachOwned?.(route);
        return true;
      }
      await this.adapter.disconnectOwned(entry.opened.route);
      return true;
    }).then(stopped=>{
      if(stopped&&this.live.get(roomId)===entry)this.live.delete(roomId);
      return stopped;
    },error=>{

      if(codeOf(error)==='agy_stale_route')return true;
      failure=agyRecoveryFailure(error);
      this.store.faults.failed('agy_room_close:'+roomId,error);
      return false;
    }).finally(()=>{
      if(this.live.get(roomId)!==entry)this.cleanupHookBundle(entry);
      else if(replace)this.retries.set(route.generation,{after:Date.now()+5000,failure});
      this.closes.delete(roomId);
      this.ports.wake();
    });
    this.closes.set(roomId,closing);
    return closing;
  }

  async stop(_releaseOwned=false):Promise<void>{
    if(this.holdersDetached)return;
    this.stopping=true;
    for(const work of this.openings.values())work.abort();
    this.userRequests.cancelAll();
    const draining=[...this.live].map(([roomId,entry])=>this.close(roomId,entry));
    const outcomes=await Promise.all(draining);
    await Promise.allSettled(this.jobs.values());
    if(outcomes.some(outcome=>!outcome))throw new BridgeError('agy_stop_unverified','部分 AGY 原生进程的关闭尚未核验，已保留归属记录。');
  }
}
