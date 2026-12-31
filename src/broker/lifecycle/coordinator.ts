import {lstatSync} from 'node:fs';
import type {Store} from '../../storage/store.js';
import {ClaudeResumeCoordinator,type ResumeRestart,type ResumeLaunch} from './claude-resume.js';
import {physicalHold,resumeCurrent,contextKey,holdKey,custodyFor,custodyKey,type ContextResume} from '../../storage/claude-resume-state.js';
import type {CooperationMembership,RoomDelivery} from '../../shared/room-model.js';
import {pairMemberIds,partnerOf,type BridgeConfig,type Endpoint,type ModelProfile,type Peer,type RegisterInput,type SessionBinding} from '../../types.js';
import type {Adapters} from '../coordinator.js';
import type {ClaudeReleaseGeneration} from '../../hosts/claude/adapter.js';
import type {DeletedSessions} from '../deleted-sessions.js';
import {deletionCustody,deletionStage,roomDeletionHeld,roomDeletionStage,stageReleasable,recordDeletionRelease} from '../rooms/deleted-session-state.js';
import {matchesDeletionLaunch} from '../rooms/deleted-session-native.js';
import type {PartnerProfileCoordination} from '../profiles/coordination.js';
import {custody,recordReplacementRelease,releaseStatus,replacementReleaseId,retirement,stageKey} from '../profiles/claude-replacement-ledger.js';
import type {BrokerHealthCoordinator} from '../health/coordinator.js';
import type {DeliveryHealth} from '../health/delivery.js';
import {roomNoticeScope} from '../health/contracts.js';
import {roomAlias} from '../rooms/presentation.js';
import type {CodexDaemons} from '../../hosts/codex/codex-daemon.js';
import {isCodexIdentityError} from '../../hosts/codex/codex-client-identity.js';
import {effectEndpoint} from '../../storage/effect-scope.js';
import {permissionWritePending} from '../../storage/membership-effects.js';
import {identityHold,type CodexIdentities} from './codex-identity.js';
import {originalHolders,returnRemoteCustody} from '../recovery/takeover-custody.js';
import {detachedArchives,finishDetachedClaude,hasDetachedArchive} from '../recovery/detached-archive.js';
import {DetachedModControl,detachedModConflict} from '../recovery/mod-detached.js';
import type {DetachedModEvidence,DetachedModSubject} from '../recovery/mod-detached-evidence.js';
import {currentWindowScope} from '../../process/window-scope.js';
import {takeoverMembershipMatches,type Takeover,type TakeoverReturn,type TakeoverReturnHint,type Takeovers} from '../recovery/takeover.js';
import type {TakeoverPermissions} from '../recovery/takeover-permission.js';
import {assertedTakeover,hostingRecord,writeHosting,closeHostedWindow,type SessionTransfers} from '../recovery/session-hosting.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import {claudeRecoveryWait,currentRecoveryScope,managedRecoveryKey,memberRetryAvailable,claudeLaunchWaiting,nativeReservationWaiting,recoveryAttemptUnsettled,recoveryPrecondition,recoveryResultUncertain,recoveryUserStep,recoveryExitFor,recycleWaitingStatus,unknownRecoveryUserStep,type ManagedRecovery,type ManagedIncident,type RecoveryAuthorization} from '../recovery/managed-recovery.js';
import {returnLegacyTakeover} from '../recovery/legacy-takeover.js';
import {type ManagedConflict,clearManagedConflict} from '../recovery/managed-conflicts.js';
import {reconcileManagedCodexConflict} from '../../hosts/managed-registration.js';
import {claudeAutoHolds,claudeAutoKey,type ClaudeAutoFallback} from '../../hosts/claude/claude-auto-mode.js';
import {claudeChild,claudeHandoffTarget,childHandoff,claudeChildLaunchCause,reconcileClaudeChildStart,type ClaudeChildRecord,type ClaudeChildLaunchCause,type ClaudeHandoffResult} from '../../hosts/claude/claude-child.js';
import {WorkerRetirementWait} from '../../hosts/claude/worker-start.js';
import {observeClaudeStop,settleClaudeHandback,type ClaudeStopVerdict} from './claude-handback.js';
import {ClaudeStopQuestions,claudeStalled,type ConfirmClaudeStop} from './claude-stop.js';
import type {ClaudeHandoffProbe} from '../../hosts/claude/claude-handoff.js';
import {CLAUDE_UNRESOLVED_LAUNCH_NOTICE} from '../../hosts/claude/claude-capability.js';
import {assertClaudeSession,assertClaudeUnwatched} from '../../hosts/claude/claude-session.js';
import {emptyClaudeHistory} from '../../hosts/claude/idle-history.js';
import {formationActivationKey} from '../../storage/settings.js';
import {ClaudeIdleOffers,idleIncident,idleChanged,type IdleCandidate,type IdleHold,type IdleScope} from './claude-idle-restart.js';
import {closeVerifiedEndpoint,sameNativeEndpoint} from './closed-generation.js';
import {closeAgyForeground} from '../rooms/agy-closure.js';
import {CLAUDE_RESUME_FLAG_HOLD,claudeResumeFlagCopy} from '../../hosts/claude/claude-resume.js';
import {creationEvidenceMissing,isNativeResumeObservation,nativeCreationAbsent,nativeCreationHold,nativeResumeUnsubmitted,nativeOwnership,nativeOwnershipRecords,priorBootIntent,NATIVE_RESUME_HANDBACK,saveNativeOwnership,type NativeOwnership} from '../../process/owned-native.js';
import type {CreationClaim} from '../../hosts/claude/creation-evidence.js';
import {matchesClaudeLaunchAffinity,type ClaudeWorkerSelection} from '../../hosts/claude/launch-affinity.js';
import type {LaunchProfileAffinity} from '../../hosts/launch-profiles.js';
import {ownedProcesses,ownedRecordState,predatesLinuxBoot} from '../../process/owned-processes.js';
import {creationBootChanged,currentCreationBoot} from '../../process/creation-boot.js';
import {probeProcesses,liveProcess} from '../../process/process.js';
import {hasCodexSocketPath} from '../health/probe.js';
import {managedRuntimes,managedRuntimeState,runtimeFor,reconcileManagedRuntimeConflicts,provedManagedSessionLaunch,sameCreationRuntime,type ManagedRuntime} from '../../hosts/managed-runtimes.js';
import {commitCodexLaunchProof} from '../recovery/codex-launch-proof.js';
import {boundCodexRuntime} from '../recovery/duplicate-codex-runtime.js';
import {partnerConfigHome} from '../pairing/pair-restore.js';
import {launchInputFingerprint,parkLaunchFailure,launchReadFailureNeedsRecheck} from '../../hosts/launch-park.js';
import {claudeBypassPrerequisite,launchFailureFacts,isHistoryUnavailable,localClaudePrerequisite,retryableRestartConfigFailure} from '../../hosts/launch-failure.js';
import {CLAUDE_POLICY_WAIT,claudeRootDiagnostic,claudeLaunchGuidance,claudeNativeWaitStep,claudeWorkerStep} from '../../shared/claude-launch-text.js';
import {claudeBypassRootUnsupported} from '../../hosts/claude/claude-autonomy.js';
import {nativeProfileEffort} from '../../integration/mod/mod-protocol.js';
import {memberEnabled,requireMemberEnabled} from '../member-control.js';
import {hostEnabled,requireHostEnabled} from '../../config/host-enabled.js';
import {BridgeError,DeliveryError,RuntimeRecoveryHold,describeError,sessionObservationPending} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import {exitWaitingStep} from '../../shared/recovery-exit.js';
import {delay,displayTimestamp} from '../../shared/time.js';
import {randomUUID} from 'node:crypto';
import {SKIPPED} from '../fault-boundary.js';
import {TransportMigrations,ownedTransportPaths,type TransportMigration} from '../recovery/transport-migration.js';
import type {CodexContextReceipt,CodexCreationScope,CodexRestartOptions} from '../../hosts/codex/adapter.js';
import {CodexRecycleControl} from '../recovery/codex-recycle-control.js';
import { timeCodexRestart, traceCodexRestartReplacement, traceCodexRestartTarget, withCodexRestartTiming } from '../../hosts/codex/codex-restart-timing.js';
import {recycleCensusWait,type CodexRecycleAcceptance} from '../recovery/codex-recycle.js';
import {recycleCensusText} from '../stuck-session-text.js';
import type {OwnedCodexRoute} from '../../hosts/codex/codex-owned-routes.js';
import {codexSocketAlias} from '../../ipc/unix-socket.js';
import {codexDeliveryHoldText} from '../delivery/codex-delivery-hold-text.js';
import type {SessionProfile} from '../../hosts/codex/codex-session-profile.js';
import {codexRestartHold,codexRestartPending,exitedRestartProfileSource,pendingCodexRestartSource} from '../../hosts/codex/codex-restart-profile.js';
import {processRetirementsKey,retirementRoute,type ClaudeNativeReservation,type ClaudeNativeRetirement,type NativeRetirementRef,type RetirementRecord} from '../../storage/process-retirements.js';
import {RETIREMENT_RECHECK_MS,canQueueRetirement,recoverRetirementWait,retirementExited} from '../recovery/retirement-state.js';
import {detachedFormationLaunch,finishDetachedFormationLaunch,finishFormationActivation,formationActivation,formationCreationPermission,formationCreationPolicy,holdRejectedFormationCreation,setFormationLaunchPark,updateFormationActivation,
  verifyFormationActivationOrigin,verifyFormationActivationTarget,type FormationActivation} from '../rooms/formation-activation.js';
import {bindImplicitPartnerCreation,clearImplicitPartner,implicitPartner,implicitPartnerOrigins,implicitPartnerPending,implicitPartnerWork,markImplicitPartnerCreation,resetImplicitPartnerCreation} from '../pairing/implicit-partner.js';
import {implicitPartnerMayHaveStarted} from '../../storage/settings.js';
import {markOwnedCreationAbsent,ownedCreationWasAbsent} from '../../hosts/owned-launch-policy.js';
import {modReloadNeedsRecovery,reloadOutcome,MOD_RELOAD_SETTLE_MS,type ModReloadEvidence} from '../../integration/mod/mod-reload.js';
import {matchesModRefreshMember,matchesModSource,matchModRefreshPermissions,MOD_RESUME_IDENTITY_HOLD,modResumeIdentityText,modOpenStopUnconfirmed,modRefreshPermissions,modRefreshRecoveryReason,modRefreshStatusView,modLaunchUnsettled,modStopUnsettled,ownedModRefresh,pendingOwnedModLaunch,pendingOwnedModStop,writeOwnedModRefresh,type ModStopActuator,type OwnedModRefresh} from '../../integration/mod/owned-mod-refresh.js';
import {claudeModInstallationGeneration,type ClaudeModSyncResult} from '../../install/claude-mod-sync.js';
import {currentMemberEndpoint,memberToolName} from '../rooms/member-facts.js';
import {windowKey} from '../../integration/hooks/session-bindings.js';
import {CLAUDE_POLICY_OFFER_MS,claudeLaunchProof,claudeLaunchSettings,claudePolicyError,claudePolicyFailure,claudePolicyGeneration,type OwnedClaudePolicy} from './claude-launch-policy.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {VERSION} from '../../version.js';

interface PartnerRetry {reason:string;incidentId?:string}
interface PassiveCreation {runtime?:ManagedRuntime;containerId?:string}

interface LifecycleEnvironment {readonly store:Store;readonly config:BridgeConfig;readonly adapters:Adapters;readonly home:string;}
interface LifecycleServices {
  readonly profileCoordination:PartnerProfileCoordination;
  readonly deletedSessions:DeletedSessions;
  readonly takeovers:Takeovers;
  readonly takeoverPermissions:TakeoverPermissions;
  readonly managedRecovery:ManagedRecovery;
  readonly transfers:SessionTransfers;
  readonly runtimeHealth:BrokerHealthCoordinator;
  readonly deliveryHealth:DeliveryHealth;
  readonly daemons:CodexDaemons;
  readonly identities:CodexIdentities;
}
interface LifecycleHooks {
  stopped():boolean;
  confirmClaudeStop:ConfirmClaudeStop;
  producersPaused():boolean;
  startupBlocked?(id:string):boolean;
  nativeTargetBlocked?(id:string):boolean;
  startupRecoveryBlocked?(id:string):boolean;
  restoringRoute?(id:string):boolean;
  restoreStartupRoute?(peer:Peer,endpoint:Endpoint):Promise<void>|undefined;
  beforeStartupResume?(peer:Peer):void;
  restoreCodexIngress?(peer:Peer,endpoint:Endpoint):Promise<void>;
  codexHookHold?(id:string):'restart_in_progress'|'restart_incomplete'|undefined;
  migrateCodexIdentity(peer:Peer,endpoint:Endpoint,error:BridgeError):Promise<void>;
  migrateRoomCodexIdentity?(peer:Peer,endpoint:Endpoint,error:BridgeError,room:CooperationMembership):Promise<void>;
  queuedDelivery(id:string,accepted?:boolean):boolean;
  wakeDelivery(id:string):void;
  restartCodexTransport(peer:Peer,endpoint:Endpoint,options:CodexRestartOptions):Promise<unknown>;
  foldRecycleReceipt?(peer:Peer,receipt:CodexContextReceipt):void;
  roomNoticeScope?(peer:Peer):string;
  creationDeliveryHeld?(delivery:RoomDelivery):void;
  observeRuntimeDuplicates?(snapshot:Awaited<ReturnType<typeof reconcileManagedRuntimeConflicts>>):void;
  modReloadEvidence?(peer:Peer):ModReloadEvidence|undefined;
  modEvidence?(peer:Peer):ModReloadEvidence|undefined;
  modOperationBlocked?(peer:Peer,physicalOnly?:boolean):boolean;
  modOperationRevision?(peer:Peer):number|string;
  modCacheSync?(configHome:string,check:()=>void):Promise<ClaudeModSyncResult>;
  claudeIdentityFailure?(peer:Peer,endpoint:Endpoint):boolean;
}
export type StoredLaunchProof=ManagedIncident['proof']&{sessionId:string;restorePairId?:string};
const CLAUDE_OPEN_WAIT_MS=10000;
const validModUuid=(value:string|undefined)=>!!value&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
function claudeRestoreFields({executable,profileId,profileSource,configHomeExplicit}:LaunchProfileAffinity){
  return{executable,profileId,profileSource,configHomeExplicit};
}
const resultConfigMatches=(proof:LaunchProfileAffinity&{sessionId?:string;configHome?:string}|undefined,value:OwnedModRefresh)=>
  proof?.sessionId===value.sessionId&&matchesClaudeLaunchAffinity(value.affinity,proof,value.workerLaunchId?value:undefined);
const MOD_REFRESH_WORKLOAD_PROOF_MS=5000;
const currentMod=(ep:Endpoint|undefined)=>ep?.modRevision===MOD_REVISION&&(!ep.modVersion||ep.modVersion===VERSION);

export function codexRequester(store:Store,peer:Peer):string|undefined{const pair=store.pairFor(peer.id);return pair?store.peer(pair.claude).sessionId??undefined:undefined;}
function legacyRetirementHost(peer:Peer):boolean{return peer.host==='claude'||peer.host==='codex';}

function recoveryPaused(peer:Peer):boolean{
  return peer.state==='needsHuman'||peer.state==='paused'&&!(peer.host==='codex'&&peer.owner==='nxbridge'&&peer.sessionId&&peer.pauseReason==='restart_incomplete');
}
interface OwnedReleaseResult {notes:string[];nativeRetirement?:NativeRetirementRef}
interface LifecycleReservation {profile:boolean;held?:true;preparation?:Promise<unknown>}
function matchesClaudeLease(binding:SessionBinding|undefined,sessionId:string|null,source:Pick<Endpoint,'bindingEpoch'|'pid'|'procStart'>):binding is SessionBinding{
  return !!binding&&binding.host==='claude'&&binding.sessionId===sessionId&&
    binding.epoch===source.bindingEpoch&&binding.pid===source.pid&&binding.procStart===source.procStart;
}
export {isCodexIdentityError};

const handoffRefused=(error:unknown)=>error instanceof BridgeError&&(error.code==='handoff_retry'||error.code==='handoff_sealed');


export class BrokerLifecycleCoordinator {
  private readonly idleOffers=new ClaudeIdleOffers();
  readonly stopQuestions:ClaudeStopQuestions;
  readonly claudeResume:ClaudeResumeCoordinator;
  private memberRecoveries=new Map<string,{work:Promise<boolean>;membership?:CooperationMembership;next?:{hasPending:boolean}}>();
  private modRefreshPreflights=new Map<string,Promise<boolean>>();
  private restoringMembers=new Set<string>();
  private recoveryDeliveryWaits=new WeakSet<Promise<boolean>>();
  private preparing=new Map<string,Promise<ClaudeChildLaunchCause|void>>();
  private creationChecks=new Map<string,Promise<void>>();
  private claudeWaitChecks=new Map<string,number>();
  private retiring=new Set<string>();
  private readonly retiringAdoptedLeases=new Set<string>();
  private releases=new Map<string,Promise<OwnedReleaseResult>>();
  private retryAt=new Map<string,{until:number;route?:{sessionId:Peer['sessionId'];endpoint:Endpoint}}>();
  private recoveryFailures=new Map<string,number>();
  private recoveryAt=new Map<string,number>();
  private subscriptionHolds=new Map<string,{leaseId:string;code:'takeover_unverified'|'owned_subscription_waiting';reason:string;retryAt:number}>();
  private parkChecks=new Map<string,number>();
  private fastObserving?:Promise<void>;
  private restarting=new Map<string,number>();
  private restartChecks=new Map<string,LifecycleReservation>();
  readonly transportMigrations:TransportMigrations;
  readonly codexRecycle:CodexRecycleControl;
  readonly detachedMod:DetachedModControl;
  constructor(private readonly environment:LifecycleEnvironment,private readonly services:LifecycleServices,private readonly hooks:LifecycleHooks){
    this.detachedMod=new DetachedModControl({
      store:environment.store,home:environment.home,clock:services.runtimeHealth.conditions.clock,enabled:id=>this.enabled(id),
      paused:id=>hooks.stopped()||hooks.producersPaused()||!!hooks.startupBlocked?.(id)||
        this.isPreparing(id)||this.restarting.has(id)||this.isRestartChecking(id)||

        this.releases.has(id)&&!!environment.store.cooperationFor(id),
      wake:id=>hooks.wakeDelivery(id),stop:(...args)=>this.stopDetachedMod(...args),
      background:(id,work)=>this.background('mod_detached_activity:'+id,work),
    });
    this.stopQuestions=new ClaudeStopQuestions(environment.store,environment.home,environment.adapters.claude,{
      confirm:hooks.confirmClaudeStop,
      authorized:(peer,room,callerId)=>this.enabled(callerId)&&this.claudeRestartAuthority(peer,room),
      paused:()=>hooks.stopped()||hooks.producersPaused(),
      busy:id=>this.isPreparing(id)||this.isRestarting(id)||this.isRestartChecking(id)||!!hooks.startupBlocked?.(id),
      reserve:id=>this.beginRestart(id),
      background:(id,work)=>this.background('claude.confirmed_stop:'+id,work),clearDelay:id=>this.clearRetryDelay(id),
    });
    this.claudeResume=new ClaudeResumeCoordinator({
      store:environment.store,home:environment.home,adapter:environment.adapters.claude,engine:services.managedRecovery,
      authorized:(peer,group)=>this.claudeRestartAuthority(peer,group,false,true)&&!this.pendingClaudeStop(peer.id)&&
        !this.pendingClaudeLaunch(peer.id)&&!this.unprovenModResume(peer)&&!this.pendingClaudeHandback(peer.id)&&!this.assertedSession(peer.id),
      busy:id=>this.isPreparing(id)||this.isRestarting(id)||this.isRestartChecking(id)||this.isRetiring(id),
      writing:peer=>!!hooks.modOperationBlocked?.(peer,true),reserve:id=>this.holdRestart(id),
      incident:(peer,group)=>this.recoveryIncident(peer,group),
      restart:(peer,ep,group,task)=>this.restartIdleClaude(peer,ep,group,{
        task,check:task.check,blocked:()=>{},prepared:()=>{},
        commit:actuator=>{
          if(!actuator)throw idleChanged();
          task.commit(actuator.launchId,actuator.kind==='child');
        },resume:task.resume,
      }),
      prepare:(peer,group,contextResume)=>this.prepare(peer,{contextResume},group.kind==='room'?group:undefined),
      verify:async peer=>{
        await this.verifyOwnedClaudeLaunch(peer.id,false);
        await services.profileCoordination.verifyInitial(peer);
        await services.profileCoordination.reconcile(environment.store.peer(peer.id));
      },
      notify:(peer,value)=>this.notifyClaudeAuto(peer,value),
    });
    this.transportMigrations=new TransportMigrations(environment.store);
    this.codexRecycle=new CodexRecycleControl({store:environment.store,home:environment.home,codex:environment.adapters.codex,
      recovery:services.managedRecovery,delivery:services.deliveryHealth,stopped:()=>hooks.stopped()||hooks.producersPaused(),
      scope:(room,peer)=>{const pair=environment.store.pairFor(peer.id);return pair?services.runtimeHealth.noticeScope(pair,peer):hooks.roomNoticeScope?.(peer)??room.id;},
      incident:peer=>this.recoveryIncident(peer),
      noExternalHolder:peer=>this.assertNoLiveSessionHolder(peer),fold:(peer,receipt)=>hooks.foldRecycleReceipt?.(peer,receipt)});
  }
  private enabled(id:string):boolean{const peer=this.environment.store.getPeer(id);return !!peer&&hostEnabled(this.environment.config,peer.host)&&memberEnabled(this.environment.store,peer);}
  private requireEnabled(peer:Peer):void{requireHostEnabled(this.environment.config,peer.host);requireMemberEnabled(this.environment.store,peer);}
  private async pumpStage(stage:string,work:()=>unknown|Promise<unknown>):Promise<boolean>{
    const {store}=this.environment;
    return store.faults.run(stage,()=>store.withObservation(work));
  }
  private background(stage:string,work:()=>unknown|Promise<unknown>):void{
    if(this.hooks.producersPaused())return;
    void this.services.runtimeHealth.trackHealth(this.pumpStage(stage,work));
  }
  get pending():boolean{return !!(this.memberRecoveries.size||this.modRefreshPreflights.size||this.fastObserving||this.preparing.size||this.creationChecks.size||this.restarting.size||this.restartChecks.size||this.releases.size||this.codexRecycle.pending());}
  isPreparing(id:string):boolean{return this.preparing.has(id)||this.creationChecks.has(id);}
  isRestarting(id:string):boolean{
    return this.codexRecycle.fenced(id)||this.otherRestartActive(id);
  }

  takeoverRestartBlocked(peer:Peer):boolean{
    if(peer.host!=='claude')return this.isRestarting(peer.id);
    const refresh=this.ownedModRefresh(peer);
    return this.restarting.has(peer.id)||this.restartChecks.has(peer.id)||!!this.environment.adapters.claude.nativeControls.pendingFor([peer.id])||!!refresh?.committed&&
      (modStopUnsettled(refresh)||modLaunchUnsettled(refresh)||!['ready','failed'].includes(refresh.phase));
  }
  private otherRestartActive(id:string):boolean{
    if(this.restarting.has(id))return true;
    const {store}=this.environment,refresh=store.setting<OwnedModRefresh>('modReloadRestart:'+id);

    if(refresh?.committed&&(modStopUnsettled(refresh)||modLaunchUnsettled(refresh))||detachedModConflict(store,id))return true;
    if(!refresh?.committed||['ready','failed'].includes(refresh.phase))return false;
    const peer=store.getPeer(id);
    return !!peer&&matchesModRefreshMember(refresh,peer,store.cooperationFor(id));
  }
  isRestartChecking(id:string):boolean{return this.restartChecks.has(id);}
  isRetiring(id:string):boolean{return this.retiring.has(id);}
  restartProfileHold(peer:Peer|undefined){
    if(peer?.host==='codex'&&peer.owner==='nxbridge'&&peer.sessionId)return codexRestartHold(this.environment.home,peer.id,peer.sessionId);
  }
  deliveryActivationHold(id:string):'startup_route_pending'|'restart_in_progress'|'restart_incomplete'|'restart_profile_unverified'|'peer_retiring'|'session_conflict'|'permission_restore_unverified'|'takeover_unverified'|'session_history_pending'|undefined{
    if(this.hooks.startupBlocked?.(id))return'startup_route_pending';
    if(roomDeletionHeld(this.environment.store,id)||this.services.deletedSessions.availability.held(id))return'session_history_pending';
    if(assertedTakeover(this.environment.store,id))return'takeover_unverified';
    if(this.services.takeoverPermissions.holdsDelivery(id))return'permission_restore_unverified';
    const hooks=this.hooks.codexHookHold?.(id);
    if(hooks==='restart_in_progress')return hooks;
    if(hooks)return this.restartProfileHold(this.environment.store.getPeer(id))??hooks;
    const launch=this.pendingClaudeLaunch(id);
    if(launch?.code&&['claude_mod_permission_changed','claude_mod_permission_unverified','claude_bypass_disabled','claude_inbound_restricted'].includes(launch.code))
      return'permission_restore_unverified';
    if(this.isRestarting(id))return'restart_in_progress';
    const peer=this.environment.store.getPeer(id);
    if(peer&&claudeAutoHolds(this.environment.store,peer))return'restart_in_progress';
    if(peer&&this.unprovenModResume(peer))return'permission_restore_unverified';
    const refresh=peer&&this.ownedModRefresh(peer);
    if(refresh?.committed&&refresh.phase==='failed'&&!matchesModSource(refresh.source,this.environment.store.endpoint(id))&&
      (!peer||!this.servingPriorMod(peer,refresh)))return'permission_restore_unverified';
    const restart=this.restartProfileHold(peer);if(restart)return restart;
    if(this.isRetiring(id))return'peer_retiring';
    if(this.environment.store.setting('managedSessionConflict:'+id))return'session_conflict';
  }
  blocksDeliveryActivation(id:string):boolean{return !!this.deliveryActivationHold(id);}
  codexSubscriptionHold(id:string):{code:'takeover_unverified'|'owned_subscription_waiting';reason?:string}|undefined{
    const lease=this.services.takeovers.get(id);if(!lease)return;
    const hold=this.subscriptionHolds.get(id);
    return hold?.leaseId===lease.id?{code:hold.code,reason:hold.reason}:{code:'owned_subscription_waiting'};
  }
  isRestoring(id:string):boolean{return this.restoringMembers.has(id);}
  async waitForRestartPreparation(id:string,willAttach=false):Promise<void>{

    const prior=this.restartChecks.get(id)?.preparation,current=this.preparing.get(id);
    for(const work of new Set([prior,current])){
      if(!work)continue;
      try{await work;}
      catch(error){

        if(!willAttach||!(error instanceof RuntimeRecoveryHold)||error.uncertain||error.code!=='owned_subscription_waiting'||
          (error as {recycleEvidence?:string}).recycleEvidence!=='loaded_unleased')throw error;
      }
    }
  }
  recoveryWork(id:string):Promise<boolean>|undefined{return this.memberRecoveries.get(id)?.work;}
  modRefreshWork(id:string):Promise<boolean>|undefined{return this.modRefreshPreflights.get(id);}
  restoringWork(id:string):Promise<boolean>|undefined{
    if(this.isRestoring(id))return this.modRefreshWork(id)??this.recoveryWork(id);
  }
  async waitForRelease(id:string):Promise<void>{await this.releases.get(id);}
  async waitForReleases():Promise<void>{await Promise.allSettled(this.releases.values());}
  beginRestart(id:string):()=>void{
    this.codexRecycle.requireUnfenced(id);
    if(this.restartChecks.has(id)||this.pendingClaudeStop(id)||this.pendingClaudeLaunch(id)||detachedModConflict(this.environment.store,id))throw new BridgeError('restart_in_progress','这个会话正在检查能不能重启，请稍后再试。');
    return this.holdRestart(id);
  }
  async beginClaudeOpen(peer:Peer,membership:CooperationMembership):Promise<()=>void>{
    const {store}=this.environment,until=performance.now()+CLAUDE_OPEN_WAIT_MS;
    while(true){
      const current=store.getPeer(peer.id);
      if(!current||current.owner!==peer.owner||current.sessionId!==peer.sessionId||!store.membershipMatches(peer.id,membership)||this.hooks.stopped())
        throw new BridgeError('session_changed','等待打开期间原会话或成员归属已经改变。');
      this.requireEnabled(current);
      const detached=this.detachedMod.status(current);
      if(detached)throw Object.assign(new BridgeError('claude_open_wait_timeout',detached.status_text.zh),{model_message:detached.status_text.en});
      const stopPending=this.pendingClaudeStop(peer.id);
      const launchPending=this.pendingClaudeLaunch(peer.id);
      if(this.unprovenModResume(current))throw this.modLaunchHold(current,true);
      const owned=(stopPending||launchPending)&&this.ownedModRefresh(current);
      if(owned&&launchPending?.launchOutcomeUnknown)throw this.modLaunchHold(current,true);
      if(!this.isRestarting(peer.id)&&!this.restartChecks.has(peer.id))
        return this.beginRestart(peer.id);
      const remaining=until-performance.now();
      if(remaining<=0){
        if(owned&&launchPending)throw this.modLaunchHold(current,true);
        if(owned&&stopPending){
          const verified=this.modStopForStatus(current,stopPending);
          const text=modOpenStopUnconfirmed(verified);
          throw Object.assign(new BridgeError('claude_open_wait_timeout',text.zh),{model_message:text.en});
        }
        throw new BridgeError('claude_open_wait_timeout','后台 Claude 正在重启或切换前后台，等了 10 秒仍未完成，这次没有打开。请稍后再运行同样的命令。');
      }
      await delay(Math.min(remaining,100));
    }
  }
  private holdRestart(id:string):()=>void{
    this.restarting.set(id,(this.restarting.get(id)??0)+1);let held=true;
    if(this.restarting.get(id)===1)this.environment.store.deliveryChanged(id);
    return()=>{
      if(!held)return;
      held=false;
      const remaining=this.restarting.get(id)!-1;
      if(remaining)this.restarting.set(id,remaining);
      else{this.restarting.delete(id);this.environment.store.deliveryChanged(id);}
    };
  }

  beginProfileChange(id:string):()=>void{return this.reserveLifecycle(id,true).release;}
  prepareRestart(id:string){return this.reserveLifecycle(id,false);}
  private reserveLifecycle(id:string,profile:boolean):{hold:()=>void;release:()=>void}{
    this.codexRecycle.requireUnfenced(id);
    if(this.isRestarting(id)||this.restartChecks.has(id))throw new BridgeError('restart_in_progress','这个会话正在检查能不能重启，请稍后再试。');
    const token:LifecycleReservation={profile,preparation:this.preparing.get(id)};
    this.restartChecks.set(id,token);let releaseHold:(()=>void)|undefined;
    return{
      hold:()=>{
        if(this.restartChecks.get(id)!==token)throw new BridgeError('session_changed','重启前的检查已经取消，原会话没有被停止。');
        this.codexRecycle.requireUnfenced(id);
        if(this.pendingClaudeStop(id)||this.pendingClaudeLaunch(id)||detachedModConflict(this.environment.store,id))throw new BridgeError('restart_in_progress','原后台重启结果仍需核验。');
        if(!releaseHold){
          token.held=true;
          token.preparation=this.preparing.get(id);
          releaseHold=this.holdRestart(id);
        }
      },
      release:()=>{if(this.restartChecks.get(id)!==token)return;this.restartChecks.delete(id);releaseHold?.();},
    };
  }
  async requireOpenAllowed(peer:Peer):Promise<void>{
    if(peer.host==='codex')this.codexRecycle.reconcileAuthority(peer);
    this.assertOpenAllowed(peer);
  }
  assertOpenAllowed(peer:Peer):void{this.codexRecycle.requireUnfenced(peer.id);}
  private pendingClaudeHandback(id:string){
    return detachedArchives(this.environment.store,id).find(row=>row.childCleanup)?.sessionId;
  }
  assertWindowAvailable(peer:Peer):void{
    if(assertedTakeover(this.environment.store,peer.id)||peer.host==='claude'&&this.pendingClaudeHandback(peer.id))
      throw new BridgeError('foreground_active','原会话窗口仍待核验，未打开另一个窗口。');
  }
  retryPending(id:string,recheck?:(at:number)=>void):boolean{
    const retry=this.retryAt.get(id);
    if(!retry||retry.until<=Date.now())return false;
    if(!retry.route){recheck?.(retry.until);return true;}
    const {store}=this.environment,{sessionId,endpoint}=retry.route;
    const peer=store.getPeer(id);
    if(!peer||peer.sessionId!==sessionId)return false;
    const active=effectEndpoint(store,peer,store.bindings.current(id));
    if(active===null)return false;
    const current=active??store.endpoints(id).find(value=>value.epoch===endpoint.epoch);
    if(!current||!sameNativeEndpoint(current,endpoint))return false;
    recheck?.(retry.until);
    return true;
  }
  delayRetry(id:string,delayMs:number,endpoint?:Endpoint):void{

    const route=endpoint?{sessionId:this.environment.store.peer(id).sessionId,endpoint}:undefined;
    this.retryAt.set(id,{until:Date.now()+delayMs,route});
  }
  clearRetryDelay(id:string):void{this.retryAt.delete(id);this.recoveryAt.delete(id);}
  clearBackoff(id:string):void{this.clearRetryDelay(id);this.recoveryFailures.delete(id);}
  launchInputsChanged(id?:string):void{if(id===undefined)this.parkChecks.clear();else this.parkChecks.delete(id);}

  private launchParkHeld(peer:Peer,park:NonNullable<ManagedIncident['launchPark']>,configHome:string,proof:ManagedIncident['proof']):boolean{
    if(claudeRootDiagnostic(park.code)&&claudeBypassRootUnsupported())return true;
    if((this.parkChecks.get(peer.id)??0)>performance.now())return true;
    this.parkChecks.set(peer.id,performance.now()+30000);
    return launchInputFingerprint(this.environment.home,this.environment.config,peer,configHome,proof,park.code)===park.fingerprint;
  }

  async reconcileMembersAtStartup(runtimeEndpoint:(id:string)=>Endpoint|undefined):Promise<void>{
    const {store,adapters,home}=this.environment;
    for(const key of store.settingKeys('detachedArchive')){
      const [,peerId,id]=key.split(':');
      if(peerId&&id)await this.pumpStage('detached_claude:'+id,()=>finishDetachedClaude(store,home,peerId,id));
    }
    for(const peer of store.peers())await this.pumpStage('startup_member:'+peer.id,()=>{
      if(!this.enabled(peer.id))adapters[peer.host].setEnabled?.(peer,runtimeEndpoint(peer.id),false);
      if(peer.host==='codex')this.codexRecycle.reconcileFinishedProfile(peer.id);
      if(peer.host==='claude'){
        this.stopQuestions.restart(peer.id);
        const value=store.setting<OwnedModRefresh>('modReloadRestart:'+peer.id);
        if(value&&!value.committed&&(!matchesModRefreshMember(value,peer,store.cooperationFor(peer.id))||
          this.modPlanSuperseded(peer,value,currentMemberEndpoint(store,peer))))writeOwnedModRefresh(store,peer.id,null);
      }
      this.blockUnresolvedNativeLaunch(peer);
    });
  }

  async reconcileRetirementsAtStartup():Promise<void>{
    const {store,home}=this.environment;
    await this.pumpStage('startup_retirements',()=>{
      const pending=this.retirements();
      const ids=new Set([...ownedProcesses(home).records.map(value=>value.peerId),...nativeOwnershipRecords(home).map(value=>value.peerId),
        ...managedRuntimes(home).map(({value})=>value.peerId)]);
      const peers=store.peers(),retained=new Set(peers.flatMap(source=>{
        const intent=implicitPartner(store,source.id);
        return intent&&source.sessionId&&source.sessionId===intent.sessionId&&
          (store.selections.pending(source.id,source.sessionId)||this.services.deletedSessions.ownsReservation(source.id,intent.peerId))?[intent.peerId]:[];
      }));
      for(const peer of peers)if(ids.has(peer.id)&&!retained.has(peer.id)&&!roomDeletionStage(store,peer.id)&&canQueueRetirement(store,peer))
        pending[peer.id]??={attempts:0,nextAt:0};
      this.reconcileRetirements(pending);
      this.saveRetirements(pending);
    });
  }

  ownedCodexRoute(id:string,purpose?:'recycleRead'):OwnedCodexRoute|undefined{
    if(this.hooks.stopped())return;
    const {store}=this.environment,peer=store.getPeer(id);
    if(!peer?.sessionId||peer.host!=='codex'||peer.owner!=='nxbridge')return;
    const cooperation=store.cooperationFor(id);
    if(!cooperation&&!deletionStage(store,id)||cooperation?.paused||!this.enabled(id)
      ||this.retiring.has(id)||this.codexRecycle.fenced(id,purpose==='recycleRead'?peer:undefined)||store.setting('managedSessionConflict:'+id)
      ||hostingRecord(store,peer)?.released||store.bindings.current(id)?.transitioning)return;
    const endpoint=store.endpoint(id);
    if(endpoint?.mode!=='app-server'||endpoint.daemon||endpoint.pendingContext||!this.services.takeovers.allowsCodexSubscription(peer,endpoint))return;
    return {peer,endpoint};
  }


  roomLaunchHeld(peer:Peer,formation:FormationActivation|null=formationActivation(this.environment.store,peer.id)??null):boolean{
    if(roomDeletionHeld(this.environment.store,peer.id)||this.services.deletedSessions.availability.held(peer.id))return true;
    if(formation?.state==='blocked')return true;

    if(formation?.nextAt&&formation.nextAt>Date.now())return !this.rearmClaudePolicy(peer,formation);
    if(peer.host==='claude'&&formation?.state==='submitted'&&claudePolicyFailure(formation.verificationCode)){
      const room=this.environment.store.cooperationFor(peer.id);
      if(!room||!this.claudeRestartAuthority(peer,room)||this.isRestarting(peer.id)||this.isRestartChecking(peer.id))return true;
    }
    if(peer.host!=='claude')return false;
    const {store}=this.environment,engine=this.services.managedRecovery;
    if(formation){

      if(!formation.launchPark&&formation.state==='pending'&&peer.launchFailure?.code&&claudeRootDiagnostic(peer.launchFailure.code)&&claudeBypassRootUnsupported()){
        const code=peer.launchFailure.code;
        setFormationLaunchPark(store,peer.id,formation,{code,fingerprint:code});return true;
      }
      const park=formation.launchPark;
      if(!park)return false;
      if(this.launchParkHeld(peer,park,park.configHome??'',park.proof??{}))return true;
      setFormationLaunchPark(store,peer.id,formation);
    }else{
      const incident=peer.sessionId&&engine.get(peer.id),room=store.cooperationFor(peer.id);
      if(!room||!incident||incident.state!=='blocked'||!incident.launchPark||!claudeBypassPrerequisite(incident.launchPark.code)||
        incident.sessionId!==peer.sessionId||!currentRecoveryScope(incident,room))return false;
      const park=incident.launchPark;
      if(this.launchParkHeld(peer,park,park.configHome??incident.configHome,park.proof??incident.proof))return true;
      engine.rearm(incident);
    }
    this.parkChecks.delete(peer.id);
    return false;
  }


  async prepareRoomMember(peer:Peer):Promise<void>{
    const {store}=this.environment,current=store.getPeer(peer.id),room=store.cooperationFor(peer.id);
    if(!current||room?.kind!=='room'||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||
      !['claude','codex'].includes(current.host))throw new BridgeError('room_membership_changed','房间后台的成员或原生归属已经变化。');
    const preparing=this.preparing.get(peer.id);
    if(preparing){await preparing;return;}
    peer=current;
    let formation=formationActivation(store,peer.id,room);
    if(formation&&formation.sessionId!==current.sessionId&&!(formation.kind==='new'&&formation.state==='submitted'&&current.sessionId))
      throw new BridgeError('formation_member_changed','组队成员的原生会话已经改变，启动预约已失效。');
    if(!current.sessionId&&formation?.kind!=='new')throw new BridgeError('room_session_required','该成员没有可核验的原会话，未创建替代后台。');
    if(!formation&&!roomDeletionHeld(store,peer.id)&&this.services.deletedSessions.availability.held(peer.id))
      await this.services.deletedSessions.availability.review(peer,undefined,true);
    if(this.roomLaunchHeld(peer,formation??null)){
      const failure=current.launchFailure;
      if(failure?.code&&claudeBypassPrerequisite(failure.code))throw new RuntimeRecoveryHold(failure.code,failure.message);
      throw new RuntimeRecoveryHold('room_recovery_held','组队成员暂时暂停启动，原文已保留。');
    }
    if(this.blockUnresolvedNativeLaunch(current)){
      const incident=this.services.managedRecovery.get(current.id),step=incident&&recoveryUserStep(store,current,incident);
      throw new RuntimeRecoveryHold('claude_release_unresolved',CLAUDE_UNRESOLVED_LAUNCH_NOTICE+(step??''));
    }
    if(room.paused||['paused','needsHuman'].includes(current.state)||this.hooks.producersPaused()||this.isRestarting(peer.id))
      throw new RuntimeRecoveryHold('room_recovery_held','房间成员暂时暂停恢复，原文已保留。');

    if(!formation&&peer.sessionId){
      const prior=this.services.managedRecovery.get(peer.id);
      if(prior?.state==='blocked'&&!prior.launchPark&&!prior.recycle&&prior.preconditionCode&&
        (isHistoryUnavailable(prior.preconditionCode)||prior.preconditionCode==='claude_native_recovery_waiting'||prior.preconditionCode==='claude_mode_pending')&&
        prior.sessionId===peer.sessionId&&currentRecoveryScope(prior,room)&&
        !this.services.managedRecovery.due(prior))
        throw new RuntimeRecoveryHold(prior.preconditionCode,prior.precondition??'原会话历史暂不可用，等待复核。');
    }
    if(!current.sessionId&&formation?.state==='submitted'){
      const reserved=formation;
      await this.reconcileUnregisteredCreation(current,'continue',()=>{
        verifyFormationActivationTarget(store,peer.id,reserved);
        verifyFormationActivationOrigin(store,this.environment.config,reserved);
      });
      formation=formationActivation(store,peer.id,room);
      peer=store.peer(peer.id);
    }
    if(current.host==='codex'&&await this.codexRecycle.advance(current))
      throw new RuntimeRecoveryHold('room_recovery_held','原后台仍在核验回收状态，原文已保留。');
    if(!store.membershipMatches(peer.id,room))throw new BridgeError('room_membership_changed','房间成员已经改变。');
    if(!peer.sessionId){
      const preparing=this.preparing.get(peer.id);
      if(preparing){await preparing;return;}
      peer=store.peer(peer.id);formation=formationActivation(store,peer.id,room);

      if(!peer.sessionId&&(formation?.kind!=='new'||formation.state!=='pending'||(formation.nextAt??0)>Date.now()))
        throw new RuntimeRecoveryHold('room_recovery_held','组队成员暂时暂停启动，原文已保留。');
    }
    try{
      await this.prepare(peer,{formation},room);
      const recovered=this.services.managedRecovery.get(peer.id);
      if(recovered?.state==='ready'&&recovered.attempts.length&&store.membershipMatches(peer.id,room))
        this.publishRecovery(recovered,peer,'restored same session; no task replayed');
    }
    catch(error){
      if(handoffRefused(error)||!store.membershipMatches(peer.id,room))throw error;
      const prerequisite=peer.host==='claude'&&localClaudePrerequisite(error);
      if(formation?.state==='pending'&&prerequisite&&store.peer(peer.id).sessionId===peer.sessionId){
        setFormationLaunchPark(store,peer.id,formation,prerequisite);
        throw error;
      }
      if(!formation&&peer.sessionId&&error instanceof BridgeError&&!(error instanceof RuntimeRecoveryHold)&&
        (isHistoryUnavailable(error.code)||claudeLaunchWaiting(error)||prerequisite)){
        const current=store.peer(peer.id);
        if(current.owner==='nxbridge'&&current.sessionId===peer.sessionId){
          const incident=this.recoveryIncident(current,room);
          this.services.managedRecovery.blocked(incident,error,prerequisite||undefined);
          if(nativeReservationWaiting(error))this.stopQuestions.reoffer(current,incident);
          this.publishRecovery(incident,current,'recovery held: '+describeError(error));
        }
        throw error;
      }
      const incident=this.services.managedRecovery.get(peer.id);
      if(incident&&currentRecoveryScope(incident,room)&&incident.sessionId===peer.sessionId&&(incident.state==='exhausted'||incident.attempts.at(-1)?.state==='claimed')){
        if(incident.state!=='exhausted')this.services.managedRecovery.settled(incident,error,recoveryResultUncertain(error));
        this.publishRecovery(incident,peer,'recovery held: '+describeError(error));
      }
      throw error;
    }
  }

  async reconcileUnregisteredCreation(peer:Peer,mode:'continue'|'retire',authorize:()=>void=()=>{},passive?:PassiveCreation):Promise<void>{
    const {store}=this.environment,cooperation=store.cooperationFor(peer.id);
    const previous=this.creationChecks.get(peer.id)??this.preparing.get(peer.id);
    const original=mode==='continue'?formationActivation(store,peer.id):undefined;

    const work=Promise.resolve(previous).catch(()=>{}).then(()=>{
      if(!store.membershipMatches(peer.id,cooperation))throw new BridgeError('retirement_authority_changed','原预约的成员归属已变化。');
      if(mode==='continue'&&store.getPeer(peer.id)?.sessionId)return;
      if(previous&&original?.state==='submitted'){
        const current=formationActivation(store,peer.id);
        if(current?.planId===original.planId&&current.membershipId===original.membershipId&&current.state==='pending'){
          authorize();return;
        }
        if(current?.planId!==original.planId||current.membershipId!==original.membershipId||current.creationRuntimeId!==original.creationRuntimeId)
          throw new BridgeError('retirement_authority_changed','原组队启动预约已变化。');
      }
      return this.checkUnregisteredCreation(peer,mode,cooperation,authorize,passive);
    }).finally(()=>{if(this.creationChecks.get(peer.id)===work)this.creationChecks.delete(peer.id);});
    this.creationChecks.set(peer.id,work);
    return work;
  }

  private async checkUnregisteredCreation(peer:Peer,mode:'continue'|'retire',cooperation:CooperationMembership|undefined,authorize:()=>void,passive?:PassiveCreation):Promise<void>{
    const {store,home,adapters}=this.environment,id=peer.id;
    const currentFormation=()=>mode==='continue'?formationActivation(store,id):detachedFormationLaunch(store,id);
    const formation=currentFormation();
    const implicit=implicitPartnerOrigins(store,id).filter(({reservation})=>implicitPartnerMayHaveStarted(reservation));
    const replacement=deletionStage(store,id)??deletionCustody(store,id);
    const runtimeIds=new Set([formation?.creationRuntimeId,replacement?.runtimeId,...implicit.map(({reservation})=>reservation.creationRuntimeId)].filter(Boolean));
    const runtimeId=runtimeIds.values().next().value;
    const missing=()=>new RuntimeRecoveryHold('creation_evidence_missing','创建请求可能已提交。缺少可核验的原生归属或退出证据，原任务和预约已保留，暂时无法继续。');
    const guard=()=>{
      const current=store.getPeer(id);
      if(!current||current.owner!=='nxbridge'||current.sessionId||!this.enabled(id)||!store.membershipMatches(id,cooperation)||
        store.bindings.current(id)||(mode==='retire'?this.retirementHeld(id):this.services.takeovers.get(id))||store.setting('managedSessionConflict:'+id)||hostingRecord(store,current)?.released||
        (mode==='retire'?!!cooperation:this.hooks.producersPaused()||cooperation?.paused||this.isRetiring(id)))
        throw new BridgeError('retirement_authority_changed','原预约的成员归属已变化。');
      if(formation){
        const active=currentFormation();
        if(active?.planId!==formation.planId||active.membershipId!==formation.membershipId||active.state!==formation.state||
          active.creationRuntimeId!==formation.creationRuntimeId||JSON.stringify(active.creationBoot)!==JSON.stringify(formation.creationBoot))
          throw new BridgeError('retirement_authority_changed','原组队启动预约已变化。');
      }
      for(const {sourceId,reservation} of implicit){
        const current=implicitPartner(store,sourceId);
        if(current?.peerId!==id||current.sessionId!==reservation.sessionId||current.callId!==reservation.callId||
          current.creationRuntimeId!==reservation.creationRuntimeId||!implicitPartnerMayHaveStarted(current))
          throw new BridgeError('retirement_authority_changed','原搭档启动预约已变化。');
      }
      authorize();
    };
    let exited=false;
    const settled=()=>store.transaction(()=>{
      guard();
      if(formation){
        if(mode==='continue'){
          if(!updateFormationActivation(store,id,formation,'pending'))throw new BridgeError('retirement_authority_changed','原组队启动预约已变化。');
          if(formation.kind==='new'&&formation.state==='submitted')for(const delivery of store.rooms.holdAttemptedDeliveries(formation.membershipId))
            this.hooks.creationDeliveryHeld?.(delivery);
        }else finishDetachedFormationLaunch(store,id,formation);
      }
      for(const {sourceId,reservation} of implicit){
        if(mode==='continue')resetImplicitPartnerCreation(store,sourceId,reservation);
        else clearImplicitPartner(store,sourceId,reservation);
        this.services.deletedSessions.reconcileCreation(sourceId,id,reservation.sessionId);
      }
      const pair=store.pairFor(id);
      if(pair){
        const source=store.peer(partnerOf(pair,id));
        if(!implicit.some(entry=>entry.sourceId===source.id))this.services.deletedSessions.reconcileCreation(source.id,id,source.sessionId);
      }
      store.deactivate(id);store.updatePeer(id,{state:'offline',launchFailure:undefined});
      exited=true;
    });
    guard();
    try{
      if(runtimeIds.size>1)throw missing();
      if(peer.host==='codex'){
        const memberRuntimes=()=>managedRuntimes(home).filter(({value})=>value.peerId===id);
        await reconcileManagedRuntimeConflicts(home,{peerId:id});guard();
        const records=memberRuntimes(),submissions=records.filter(({value})=>value.unregisteredCreation||value.sessionId);
        if(!runtimeId&&(submissions.length>1||!submissions.length&&records.length>1))throw missing();
        const runtime=(runtimeId?records.find(({value})=>value.id===runtimeId):submissions[0]??records[0])?.value;
        if(passive){

          if(passive.runtime){
            const bound=passive.containerId===passive.runtime.id&&!submissions.length;
            if(passive.runtime.kind!=='owned'||!sameCreationRuntime(passive.runtime,runtime)||
              !bound&&(submissions.length!==1||!runtime?.unregisteredCreation?.attempt&&!runtime?.sessionId))throw missing();
          }else if(!passive.containerId||passive.containerId!==runtimeId||records.length)throw missing();
        }
        if(!runtime){

          if(formation?.state==='submitted'&&formation.creationRuntimeId&&formation.creationBoot&&!implicit.length&&!records.length){
            const absent=()=>{
              const owned=ownedProcesses(home);
              return !owned.notes.length&&!owned.records.some(record=>record.proof.launchId===runtimeId||record.peerId===id)&&
                !managedRuntimes(home).some(({value})=>value.id===runtimeId||value.peerId===id);
            };
            if(absent()&&creationBootChanged(formation.creationBoot,await currentCreationBoot())&&absent()){
              settled();return;
            }
          }

          const read=()=>ownedProcesses(home).records.filter(record=>record.proof.launchId===runtimeId);
          if(!runtimeId)throw missing();
          const receipts=read(),containers=receipts.filter(record=>record.role==='codex-runtime'&&record.proof.kind==='spawn'&&
            record.peerId===id&&(record.windowsJob||record.posixGroup));
          if(containers.length!==1||receipts.some(record=>record.releasedToUser||record.peerId&&record.peerId!==id)||
            (await Promise.all(receipts.map(ownedRecordState))).some(state=>state!=='dead'))throw missing();
          if(runtimeFor(home,{peerId:id})||runtimeFor(home,{id:runtimeId})||JSON.stringify(read())!==JSON.stringify(receipts))throw missing();
          settled();return;
        }
        const others=records.filter(({value})=>value.id!==runtime.id);
        if(others.length&&(await Promise.all(others.map(({value})=>managedRuntimeState(home,value)))).some(state=>state!=='dead'))throw missing();
        const snapshot=JSON.stringify(others.map(({value})=>value));
        const referenced=(endpoint:Endpoint)=>endpoint.active&&endpoint.peerId!==id&&
          (endpoint.address===runtime.endpoint||endpoint.runtimeId===runtime.id);
        const verify=(threadId?:string)=>{
          guard();
          const latest=memberRuntimes();
          if(passive?.runtime&&!sameCreationRuntime(passive.runtime,latest.find(({value})=>value.id===runtime.id)?.value))throw missing();
          if(JSON.stringify(latest.filter(({value})=>value.id!==runtime.id).map(({value})=>value))!==snapshot||
            store.endpoints().some(referenced)||threadId&&store.peersForSession('codex',threadId).some(other=>other.id!==id&&
            (store.cooperationFor(other.id)||store.endpoint(other.id))))
            throw new BridgeError('runtime_release_pending','原生后台已被另一个成员或窗口引用。');
        };
        verify();
        const note=await adapters.codex.releaseRuntime(store.endpoints().filter(referenced),runtime.endpoint,[peer],{
          runtimeId:runtime.id,unregistered:{peer,guard:verify,settled},exitedOnly:!!passive||mode==='retire'&&this.retirements()[id]?.nextAt===Number.MAX_SAFE_INTEGER
        });
        if(note||!exited)throw new RuntimeRecoveryHold('session_unverified',note??'原 Codex 运行时代次尚未确认退出。');
      }else if(peer.host==='claude'){
        const binding=nativeOwnership(home,id,{includePreviousBoot:true}),child=claudeChild(home,id);
        if(!binding&&!child)throw missing();
        if(binding&&(binding.peerId!==id||!sameDirectory(home,binding.home)||runtimeId&&runtimeId!==binding.id||binding.releasedToUser))throw missing();
        if(mode==='retire'){
          const release=()=>{
            guard();
            if(child&&(!child.launchId||runtimeId&&child.launchId!==runtimeId||store.endpoint(id)))throw missing();
          };
          await adapters.claude.release(peer,undefined,{guard:release,settled,observeStopOnly:this.retirements()[id]?.nextAt===Number.MAX_SAFE_INTEGER});return;
        }
        const key='ownedClaudePolicy:'+id,policy=store.setting<OwnedClaudePolicy>(key);
        const reservation=binding?.submission?.reservation;
        const authorizeCreation=(claim?:CreationClaim)=>{
          guard();
          if(binding&&child||reservation&&(!policy||policy.reservation!==reservation||policy.sessionId!==null||policy.creationRuntimeId!==binding!.id||
            JSON.stringify(store.setting(key))!==JSON.stringify(policy)||!sameDirectory(store.peer(id).cwd,binding!.submission!.cwd)||
            (formation||implicit.length)&&runtimeId!==binding!.id))throw missing();
          if(!claim)return;

          for(const other of store.peersForSession('claude',claim.sessionId)){
            if(other.id===id)continue;
            const endpoint=store.endpoint(other.id);
            if(!this.enabled(other.id)||store.hasPairHistory(other.id)||store.cooperationFor(other.id)||this.services.takeovers.get(other.id)||
              store.setting('managedSessionConflict:'+other.id)||hostingRecord(store,other)?.released||
              store.claudeRetirement(other.id)||store.bindings.current(other.id)?.transitioning||
              endpoint?.mode!=='claude-inbox'||endpoint.pid!==claim.pid||endpoint.procStart!==claim.startedAt||endpoint.address!==claim.address||
              !endpoint.configHome||!sameDirectory(endpoint.configHome,binding!.configHome))throw missing();
          }
        };
        authorizeCreation();
        if(!binding&&child?.launchId&&policy?.sessionId===null&&policy.creationRuntimeId===child.launchId&&(!runtimeId||runtimeId===child.launchId)){
          const authorized=adapters.claude.nativeControls.observe(id);
          const current=()=>{authorizeCreation();return authorized()&&!store.endpoint(id)&&
            !nativeOwnership(home,id,{includePreviousBoot:true})&&JSON.stringify(store.setting(key))===JSON.stringify(policy);};
          if(child.phase==='starting')await reconcileClaudeChildStart(home,child,current,current);
          const failed=claudeChild(home,id);
          if(failed?.launchId===child.launchId&&failed.sessionId===child.sessionId&&failed.phase==='failed'&&
            failed.hostUnsubmitted&&!failed.workerStart&&!failed.native&&!failed.wrapper&&current()){
            store.transaction(()=>{settled();store.setSetting(key,{...policy,creationRuntimeId:undefined});});
            return;
          }
        }
        if(binding&&nativeCreationAbsent(binding)){
          if(nativeCreationHold(binding))throw creationEvidenceMissing(binding);

          settled();return;
        }
        let registration:RegisterInput|undefined;
        if(binding?.handle)registration=await adapters.claude.manualCopyRegistration(peer,authorizeCreation);
        else if(binding){
          if(reservation&&binding.submission?.inbox){
            try{registration=await adapters.claude.observeCreation(peer,binding,authorizeCreation);}
            catch(error){
              if(error instanceof RuntimeRecoveryHold||error instanceof BridgeError&&['retirement_authority_changed','process_record_changed','member_disabled'].includes(error.code))throw error;

              authorizeCreation();throw creationEvidenceMissing(binding);
            }
          }
          if(!registration)throw creationEvidenceMissing(binding);
        }else if(child?.hasSession)registration=await adapters.claude.discover(child.sessionId,id);
        const endpoint=registration?.endpoint;
        authorizeCreation(binding&&registration&&endpoint?.pid&&endpoint.procStart?{
          sessionId:registration.sessionId,pid:endpoint.pid,startedAt:endpoint.procStart,address:endpoint.address
        }:undefined);
        const identity=nativeOwnership(home,id,{includePreviousBoot:true}),worker=claudeChild(home,id);
        if(binding&&(!identity||identity.id!==binding.id||identity.releasedToUser||worker||
          identity.submission?.reservation!==reservation||binding.handle&&identity.handle!==binding.handle||
          registration&&(identity.phase!=='bound'||identity.sessionId!==registration.sessionId||
            identity.native?.pid!==registration.endpoint.pid||identity.native?.startedAt!==registration.endpoint.procStart)))throw missing();
        if(!binding&&(!worker||worker.workerStart||worker.launchId!==child?.launchId||worker.sessionId!==child?.sessionId||
          runtimeId&&runtimeId!==worker.launchId||policy?.creationRuntimeId&&policy.creationRuntimeId!==worker.launchId||
          registration&&(worker.phase!=='active'||registration.sessionId!==worker.sessionId||!worker.native||
            worker.native.pid!==registration.endpoint.pid||worker.native.startedAt!==registration.endpoint.procStart)))throw missing();
        const ownedWorker=worker?.hasSession&&!worker.foreground&&worker.phase!=='user'&&worker.phase!=='handoff';
        const sessionId=registration?.sessionId??(identity?.phase==='bound'&&!identity.releasedToUser?identity.sessionId:ownedWorker?worker.sessionId:undefined);
        if(!sessionId)throw missing();
        store.transaction(()=>{
          if(policy?.sessionId===null)store.setSetting(key,{...policy,sessionId});
          if(registration)store.adopt(id,registration);
          else store.updatePeer(id,{sessionId,state:'offline',launchFailure:undefined});
        });
      }
    }catch(error){
      const current=store.getPeer(id);
      if(!passive&&error instanceof RuntimeRecoveryHold&&!handoffRefused(error)&&current?.sessionId===null&&current.launchFailure?.code!==error.code&&store.membershipMatches(id,cooperation))
        store.updatePeer(id,{launchFailure:{at:Date.now(),code:error.code,message:error.message}});
      throw error;
    }
  }

  async prepare(peer:Peer,{extraReason,provisional,claimedAttempt,migration,authorization,formation,modRefresh,contextResume,openingClaude,stagedClaude,stagedMember,pairPatrol}:{
    pairPatrol?:()=>boolean;
    stagedClaude?:{permission:Peer['permission'];authorize:()=>void;beforeCreate:(launchId?:string)=>void};
    stagedMember?:{permission:Peer['permission'];authorize:()=>void;beforeSubmit:()=>Promise<void>;beforeCreate:(scope?:CodexCreationScope)=>void;accept:(session:string)=>void};
    extraReason?:PartnerRetry;provisional?:{peerId:string;sessionId:string;authorize?:()=>void;authorizeCreation?:()=>void;beforeCreate?:()=>void;persistDraft?:()=>void};
    claimedAttempt?:string;migration?:TransportMigration;authorization?:RecoveryAuthorization;formation?:FormationActivation;
    modRefresh?:{affinity?:OwnedModRefresh['affinity'];guard:()=>void;claim:(workerLaunchId?:string,selection?:ClaudeWorkerSelection)=>void};
    contextResume?:ResumeLaunch;openingClaude?:true;
  }={},room?:CooperationMembership):Promise<ClaudeChildLaunchCause|void>{
    if(this.hooks.startupBlocked?.(peer.id))throw new RuntimeRecoveryHold('startup_route_pending','原生历史正在补证，尚未启动或唤醒会话。');
    const {store,adapters}=this.environment;
    this.requireEnabled(peer);
    const staged=stagedMember??stagedClaude;
    const checkHistory=()=>{
      if(roomDeletionHeld(store,peer.id)||this.services.deletedSessions.availability.held(peer.id))throw new RuntimeRecoveryHold('session_history_pending','正在核验成员的原生历史，尚未启动。');
    };
    checkHistory();
    const refresh=this.ownedModRefresh(peer);
    const normalRefreshRecovery=refresh&&this.modRefreshRecoveryIncident(peer,refresh);
    if(peer.host==='claude'&&detachedModConflict(store,peer.id))throw new RuntimeRecoveryHold('session_conflict','原会话还有其他写入，正在核对，消息已保留。');
    if(!modRefresh&&(this.pendingClaudeLaunch(peer.id)||this.unprovenModResume(peer)))throw this.modLaunchHold(peer);
    if(this.pendingClaudeStop(peer.id)||refresh?.committed&&refresh.phase!=='ready'&&!modRefresh&&!normalRefreshRecovery&&!(refresh.phase==='failed'&&authorization))
      throw new RuntimeRecoveryHold('claude_mod_restart_pending',(refresh?this.modLaunchStatusView(peer,refresh).status_text?.zh:undefined)??'后台 Claude 插件更新的原生结果仍需核验；nxbridge 会继续核对，原会话和消息保留原状态。');
    const requireAvailable=()=>{
      if(this.services.takeovers.get(peer.id)||peer.host==='claude'&&this.pendingClaudeHandback(peer.id))
        throw new BridgeError('foreground_active','前台接管仍在使用原后台，未启动另一运行时。');
      if(!authorization&&!openingClaude&&this.assertedSession(peer.id))
        throw new RuntimeRecoveryHold('takeover_unverified','已收到关窗声明，原生会话状态尚未核实，未自动启动。');
    };
    requireAvailable();
    this.codexRecycle.requireUnfenced(peer.id);
    try{this.services.profileCoordination.profiles.initialize(peer);}catch(error){if(!modRefresh&&!normalRefreshRecovery)store.updatePeer(peer.id,{state:'offline',launchFailure:{at:Date.now(),...(error instanceof BridgeError?{code:error.code}:{}),message:describeError(error).slice(0,1200)}});throw error;}
    const requireResumeAvailable=(target:Peer)=>{
      if(contextResume){contextResume.guard();return;}
      if(openingClaude&&!physicalHold(store,target))return;
      if(claudeAutoHolds(store,target,!!modRefresh))throw new BridgeError('claude_start_pending','原会话恢复仍需核验，未重复启动。');
    };
    requireResumeAvailable(peer);
    if(hostingRecord(store,peer)?.released)throw new BridgeError('awaiting_window','后台托管已释放，请按平时方式打开原会话；未自动恢复后台。');
    if(store.endpoint(peer.id)?.pendingContext&&peer.owner==='user')return;
    if(staged&&(stagedClaude&&peer.host!=='claude'||peer.host==='agy'||peer.sessionId||store.cooperationFor(peer.id)))throw new BridgeError('session_changed','更换只允许准备独立的新后台。');
    if(this.hooks.stopped()||this.retiring.has(peer.id)||store.claudeRetirement(peer.id)||!(room?store.membershipMatches(peer.id,room):store.pairFor(peer.id))&&!provisional&&!staged)
      throw new BridgeError('peer_releasing','成员已离开当前协作会话，未启动后台进程。');
    const pending=this.preparing.get(peer.id);if(pending)return pending;
    if(peer.host==='codex'){
      const membership=store.cooperationFor(peer.id);
      const {records,states}=await reconcileManagedRuntimeConflicts(this.environment.home,{peerId:peer.id});
      const current=store.peer(peer.id);
      this.requireEnabled(current);this.codexRecycle.requireUnfenced(peer.id);
      if(this.hooks.stopped()||this.retiring.has(peer.id)||this.services.takeovers.get(peer.id)||current.owner!==peer.owner||current.sessionId!==peer.sessionId||!store.membershipMatches(peer.id,membership))
        throw new BridgeError('session_changed','核验后台期间原会话或成员归属已改变。');
      const active=this.preparing.get(peer.id);if(active)return active;
      const bound=boundCodexRuntime(peer,store.endpoints(peer.id),records);
      if(!bound||states.get(bound.keeper.id)!=='alive')runtimeFor(this.environment.home,{peerId:peer.id},records);
    }
    const paired=store.pairFor(peer.id),originId=provisional?.peerId??(paired?partnerOf(paired,peer.id):undefined);
    const implicit=originId&&implicitPartnerWork(store,originId);
    const retained=implicit&&implicit.reservation.peerId===peer.id?implicit:undefined;
    if(retained?.retiring)throw implicitPartnerPending();
    const pendingPair=peer.host==='claude'&&!peer.sessionId&&paired;
    const pendingNative=pendingPair?nativeOwnership(this.environment.home,peer.id,{includePreviousBoot:true}):undefined;
    const submitted=pendingNative?!nativeCreationAbsent(pendingNative):pendingPair&&store.setting<OwnedClaudePolicy>('ownedClaudePolicy:'+peer.id)?.creationRuntimeId;
    if(retained?.awaitingIdentity||this.services.deletedSessions.pendingCreation(peer.id)||submitted){
      if(pairPatrol)return;
      if(!paired||provisional)throw implicitPartnerPending();
      await this.reconcileUnregisteredCreation(peer,'continue');
      const resumed=this.preparing.get(peer.id);if(resumed)return resumed;
      peer=store.peer(peer.id);
    }
    if(peer.host==='codex'&&!peer.sessionId&&(!retained||pairPatrol)&&managedRuntimes(this.environment.home).some(({value})=>value.peerId===peer.id&&(value.unregisteredCreation||value.sessionId))){
      if(pairPatrol)return;
      await this.reconcileUnregisteredCreation(peer,'continue');
      const resumed=this.preparing.get(peer.id);if(resumed)return resumed;
    }

    if(peer.host==='codex'&&peer.owner==='nxbridge'&&peer.sessionId&&this.restartChecks.get(peer.id)?.held)
      throw new RuntimeRecoveryHold('restart_in_progress','原会话正在重启，等待重启完成后再接回。');
    const launch=store.setting<StoredLaunchProof>('managedLaunchProof:'+peer.id);
    const activeRuntime=peer.host==='codex'?store.endpoint(peer.id)?.runtimeId:undefined;
    if(peer.host==='codex'&&(!launch?.runtimeId||launch.sessionId!==peer.sessionId||activeRuntime&&(!launch.profileSource||activeRuntime!==launch.runtimeId)))this.rememberManagedLaunch(peer.id);
    const pairId=paired?.id,sessionId=peer.sessionId;
    let attachingOriginal:Promise<unknown>|undefined;
    let createdSessionId:string|undefined,creationMarked=false;
    const controls=adapters.codex.nativeControls,launchEpoch=controls.epoch;
    let launchClaim:ManagedIncident|undefined,finishLaunch:(()=>void)|undefined;
    const guardScope=()=>{
      if(pairPatrol&&!creationMarked&&!pairPatrol())throw new BridgeError('session_changed','原配对或待发任务已改变，未继续创建后台。');
      if(!creationMarked&&!launchClaim)controls.check(launchEpoch);
      const current=store.peer(peer.id),pair=store.pairFor(peer.id),sourcePair=provisional?store.pairFor(provisional.peerId):undefined;

      const selected=!!provisional&&!!pair&&pair.id===sourcePair?.id&&partnerOf(pair,peer.id)===provisional.peerId;
      if(!selected)provisional?.authorize?.();
      checkHistory();
      staged?.authorize();
      const intent=provisional?implicitPartner(store,provisional.peerId):undefined;
      this.requireEnabled(current);
      this.codexRecycle.requireUnfenced(current.id);
      requireAvailable();
      requireResumeAvailable(current);
      if(extraReason&&this.retryHeld(current))throw new RuntimeRecoveryHold('recovery_held','成员恢复已暂停，未使用启动额度。');
      const reservation=this.restartChecks.get(peer.id),draining=reservation?.held&&attachingOriginal&&reservation.preparation===attachingOriginal;
      if(reservation?.held&&!draining)throw new RuntimeRecoveryHold('restart_in_progress','原会话正在重启，未另行启动。');
      const membershipChanged=room?!store.membershipMatches(peer.id,room)||store.cooperationFor(peer.id)?.paused||
        this.hooks.producersPaused()||this.isRestarting(peer.id)&&!draining&&!claimedAttempt&&!migration&&!modRefresh&&!contextResume&&!openingClaude||recoveryPaused(current):
        !selected&&pair?.id!==pairId||pair?.paused;
      if(this.hooks.stopped()||membershipChanged||!provisional&&current.sessionId!==(createdSessionId??sessionId)||provisional&&(!this.enabled(provisional.peerId)||store.peer(provisional.peerId).sessionId!==provisional.sessionId||!selected&&(intent?.peerId!==peer.id||intent.sessionId!==provisional.sessionId||store.cooperationFor(provisional.peerId)))||current.owner!==peer.owner||this.retiring.has(peer.id)||store.setting('managedSessionConflict:'+peer.id))throw new BridgeError('session_changed','恢复期间成员、归属或会话已经改变，未启动。');
      if(formation){
        verifyFormationActivationTarget(store,peer.id,formation,createdSessionId??sessionId);

        if(!creationMarked)return verifyFormationActivationOrigin(store,this.environment.config,formation);
      }
    };
    const guard=()=>{guardScope();modRefresh?.guard();};
    let launchCause:ClaudeChildLaunchCause|undefined;
    const waitingPolicy=peer.host==='claude'&&peer.owner==='nxbridge'&&peer.sessionId?
      store.setting<OwnedClaudePolicy>('ownedClaudePolicy:'+peer.id):undefined;
    const policyOnly=waitingPolicy?.sessionId===peer.sessionId&&!waitingPolicy.verified&&claudePolicyFailure(waitingPolicy.failure?.code)&&
      !modRefresh&&!contextResume&&!claimedAttempt&&!authorization&&!migration&&!extraReason&&!openingClaude;
    let recovery=peer.owner==='nxbridge'&&peer.sessionId?this.services.managedRecovery.get(peer.id):undefined;
    const beforeLaunch=async(cause?:ClaudeChildLaunchCause,workerLaunchId?:string,begin?:()=>void,selection?:ClaudeWorkerSelection)=>{
      guard();await this.assertNoLiveSessionHolder(peer);guard();
      if(!modRefresh&&(this.pendingClaudeLaunch(peer.id)||this.unprovenModResume(peer)))throw this.modLaunchHold(peer);
      if(!provisional&&peer.owner==='nxbridge'&&peer.sessionId){
        if(hostingRecord(store,peer)?.phase==='adopting')return;
        if(peer.host==='claude'&&detachedModConflict(store,peer.id,peer.sessionId))
          throw new RuntimeRecoveryHold('session_conflict','原会话还有其他写入，正在核对，消息已保留。');

        begin?.();
        if(peer.host==='claude')this.detachedMod.reserveSuccessor(peer,()=>{
          if(workerLaunchId)return workerLaunchId;
          const proof=nativeOwnership(this.environment.home,peer.id);
          if(proof?.phase==='intent'&&proof.sessionId===peer.sessionId)return proof.id;
        });

        if(begin&&(modRefresh||migration||cause==='foreground-handback'||claimedAttempt))
          finishLaunch??=controls.begin({memberId:peer.id,operation:'launch'},launchEpoch);
        if(modRefresh){modRefresh.claim(workerLaunchId,selection);return;}
        if(migration){this.transportMigrations.launchGuard(migration);return;}
        if(cause==='foreground-handback'){launchCause=cause;return;}
        const incident=this.recoveryIncident(peer,room);

        if(claimedAttempt){
          if(incident.state!=='recovering'||incident.attempts.at(-1)?.id!==claimedAttempt)throw new BridgeError('incident_changed','消息连接恢复的启动额度已改变，未重复启动。');
          if(finishLaunch)launchClaim=incident;
        }else{
          if(contextResume)store.transaction(()=>{
            const attempt=this.claimRecovery(incident,extraReason,authorization);
            contextResume.claim(attempt.id,workerLaunchId);
          });
          else{
            this.services.managedRecovery.absent(incident);
            this.claimRecovery(incident,extraReason,authorization);
          }
          launchClaim=incident;
        }
        if(workerLaunchId)this.services.managedRecovery.bindWorker(incident,workerLaunchId);
        recovery=incident;
      }
    };
    const work=(async()=>{

      if(policyOnly){guard();return;}
      if(!peer.sessionId){
        if(room&&formation?.kind!=='new')throw new BridgeError('room_session_required','该房间成员没有可核验的原会话。');
        const source=formation?guardScope():
          provisional?store.peer(provisional.peerId):pairId?store.peer(partnerOf(store.pairFor(peer.id)!,peer.id)):undefined;
        const targetHost=peer.host==='claude'?'claude':'codex';
        const policy=formation&&formationCreationPolicy(store,formation,source!,targetHost);
        const permission=policy?.permission??staged?.permission??source?.permission??'unknown';
        const beforeCreate=(scope?:CodexCreationScope)=>{
          if(staged){
            guard();
            if(stagedMember)stagedMember.beforeCreate(scope);else stagedClaude!.beforeCreate(scope?.runtimeId);
            creationMarked=true;return;
          }

          if(paired&&!provisional&&!formation){
            guard();
            const requester=store.getPeer(partnerOf(paired,peer.id));
            if(!requester||!this.enabled(requester.id))throw new BridgeError('member_disabled','发起成员或宿主已停用，未继续创建后台。');
            if(targetHost==='codex'&&permission==='bypass'&&requester.permission!=='bypass')
              throw new BridgeError('pair_permission_changed','原窗口的权限已收紧，未按旧权限创建后台。');
          }
          provisional?.authorizeCreation?.();
          if(provisional?.beforeCreate){
            store.transaction(()=>{
              provisional.beforeCreate!();
              if(scope&&retained&&originId)bindImplicitPartnerCreation(store,originId,retained.reservation,scope.runtimeId);
            });
            creationMarked=true;return;
          }
          if(formation){
            const latest=guardScope()??verifyFormationActivationOrigin(store,this.environment.config,formation);
            const allowed=formationCreationPermission(store,formation,latest,targetHost);
            if(targetHost==='codex'?permission==='bypass'&&allowed!=='bypass':permission!=='bypass'&&allowed==='bypass')
              throw new BridgeError('formation_permission_changed','组队提交后原生权限已收紧。此次尚未创建后台，将按当前权限重试。');
            if(!creationMarked&&formationActivation(store,peer.id)?.state!=='pending')
              throw new BridgeError('session_unverified','组队创建预约已提交，等待原生会话身份核验。');
            if(!creationMarked)store.transaction(()=>{
              updateFormationActivation(store,peer.id,formation,'submitted',undefined,scope?.runtimeId,scope?.boot);
              if(targetHost==='codex'&&store.peer(peer.id).codexLaunchRestriction!==policy?.restriction)
                store.updatePeer(peer.id,{codexLaunchRestriction:policy?.restriction});
            });
          }else if(!creationMarked){
            if(retained&&originId)store.transaction(()=>{
              guard();
              markImplicitPartnerCreation(store,originId,retained.reservation,scope?.runtimeId);
              if(!store.cooperationFor(originId))provisional?.persistDraft?.();
              this.services.deletedSessions.setSelectedCreation(peer.id,true);
            });
            else this.services.deletedSessions.setSelectedCreation(peer.id,true);
          }
          creationMarked=true;
        };
        guard();if(peer.host==='codex'){
          const submit=stagedMember?async(scope?:CodexCreationScope)=>{await stagedMember.beforeSubmit();beforeCreate(scope);}:beforeCreate;
          const registration=await adapters.codex.create(peer,source?.host==='claude'?source.sessionId??undefined:codexRequester(store,peer),guard,permission,submit,
            formation||stagedMember?{allowBypassFallback:false}:undefined);
          stagedMember?.accept(registration.sessionId);
          if(formation&&store.peer(peer.id).sessionId===registration.sessionId)createdSessionId=registration.sessionId;
          if(formation)guard();
          store.adopt(peer.id,registration);
          createdSessionId=registration.sessionId;
        }
        else{
          const key='ownedClaudePolicy:'+peer.id;
          const previous=nativeOwnership(this.environment.home,peer.id,{includePreviousBoot:true}),prior=previous?.submission?.reservation;
          if(prior&&store.setting<{reservation?:string}>(key)?.reservation!==prior)
            throw new BridgeError('session_changed','原来的启动设置已经变了，没有替换后台或接入其他会话。');
          const reservation=prior??randomUUID();
          store.setSetting(key,{reservation,sessionId:null,inboundAccept:permission!=='bypass'});
          const stamp=(scope?:{runtimeId:string})=>store.transaction(()=>{
            beforeCreate(scope);
            if(scope)store.setSetting(key,{reservation,sessionId:null,inboundAccept:permission!=='bypass',creationRuntimeId:scope.runtimeId});
          });
          const submit=stagedMember?async(scope?:CodexCreationScope)=>{await stagedMember.beforeSubmit();stamp(scope);}:stamp;
          const sessionId=await adapters.claude.create(peer,guard,permission,submit,{reservation,guard:runtimeId=>{
            guard();
            const policy=store.setting<OwnedClaudePolicy>(key);
            if(policy?.reservation!==reservation||policy.sessionId!==null||policy.inboundAccept!==(permission!=='bypass')||
              store.bindings.current(peer.id)||hostingRecord(store,store.peer(peer.id))?.released||
              runtimeId&&(policy.creationRuntimeId!==runtimeId||formation&&formationActivation(store,peer.id)?.creationRuntimeId!==runtimeId||
                retained&&originId&&implicitPartner(store,originId)?.creationRuntimeId!==runtimeId))
              throw new BridgeError('session_changed','启动期间原会话已经变了，没有继续启动，也没有采用晚到的结果。');
          }});
          const policy=store.setting<OwnedClaudePolicy>(key);
          if(policy?.reservation!==reservation)
            throw new BridgeError('session_changed','启动期间原会话已经变了，晚到的启动结果没有采用。');
          stagedMember?.accept(sessionId);
          if(formation&&store.peer(peer.id).sessionId===sessionId)createdSessionId=sessionId;
          if(formation)guard();

          store.transaction(()=>{
            store.setSetting(key,{...policy,sessionId});
            store.updatePeer(peer.id,{sessionId});
          });
          createdSessionId=sessionId;
          for(let i=0;i<50;i++){
            if(i===0||i%10===0){const discovered=await adapters.claude.discover(sessionId,peer.id);if(formation||stagedMember)guard();if(discovered)store.adopt(peer.id,discovered);}
            if(store.endpoint(peer.id))return;
            if(this.hooks.stopped())return;await delay(200);
          }

          const pending=store.setting<OwnedClaudePolicy>(key);
          if(pending?.reservation!==reservation||pending.sessionId!==sessionId)
            throw new BridgeError('session_changed','启动期间原会话已经变了，晚到的启动结果没有采用。');
          await this.verifyOwnedClaudeLaunch(peer.id,false);
        }
      }else if(peer.host==='codex'){
        let readInterruptedHistory:(()=>Promise<SessionProfile|undefined>)|undefined,prepareRoute=guard;
        const attach=async(endpoint:Endpoint)=>{
          try{await adapters.codex.restoreRegisteredRoute(peer,endpoint,()=>({
            verify:hostingRecord(store,peer)?.phase==='adopting'||this.hooks.codexHookHold?.(peer.id)==='restart_incomplete'||peer.pauseReason==='restart_incomplete'||codexRestartPending(this.environment.home,peer.id,sessionId!),
            prepare:prepareRoute,readInterruptedHistory,subscribeLoaded:this.subscriptionRepair(peer),
          }));}
          catch(error){

            attachingOriginal=undefined;
            const runtime=runtimeFor(this.environment.home,{endpoint:endpoint.address})?.value;
            if(error instanceof RuntimeRecoveryHold||!(error instanceof BridgeError)||error.code!=='policy_verification_incomplete'||peer.owner!=='nxbridge'||!runtime?.dedicated||runtime.peerId!==peer.id||runtime.sessionVerification?.sessionId!==peer.sessionId||this.restartChecks.get(peer.id)?.held)throw error;
            await withCodexRestartTiming({kind:'verification_recovery'},timing=>store.event('codex.restart.timing',timing),async()=>{
              traceCodexRestartTarget(peer,endpoint);
              guard();
              const unsettled=room?store.rooms.hasUnsettled(room.membershipId!):(()=>{
                const pair=store.pairFor(peer.id)!,counts=store.deliveryCounts(pair.id,partnerOf(pair,peer.id));
                return counts.unknown+counts.sending+counts.runtimeQueued>0;
              })();
              if(unsettled)throw new BridgeError('delivery_unsettled','权限核验被中断且仍有未结算投递，保留原运行时及消息。');
              const membership=store.cooperationFor(peer.id),native=endpoint.native??endpoint;
              const result=await adapters.codex.restart(peer,endpoint,()=>timeCodexRestart('guard',guard),{verificationRecovery:true,requesterSession:codexRequester(store,peer)});guard();
              traceCodexRestartReplacement(undefined,result.pid);
              store.transaction(()=>{
                const original=store.endpoints(peer.id).find(ep=>sameNativeEndpoint(ep,endpoint));
                if(original&&store.membershipMatches(peer.id,membership)){
                  if(native.pid===result.oldPid&&native.procStart&&runtime.pid===native.pid&&runtime.procStart===native.procStart&&
                    (!endpoint.runtimeId||endpoint.runtimeId===runtime.id))closeVerifiedEndpoint(store,membership?.membershipId,original,peer.sessionId);
                  else store.deactivate(peer.id,original.epoch);
                }
                store.event('codex.verification.restarted',{peerId:peer.id,sessionId:peer.sessionId,oldPid:result.oldPid,pid:result.pid});
              });
            },true);
          }
        };
        const previous=this.ownedCodexRoute(peer.id)?.endpoint??store.endpoints(peer.id).filter(e=>e.mode==='app-server'&&(hostingRecord(store,peer)?.phase!=='adopting'||runtimeFor(this.environment.home,{endpoint:e.address})?.value.peerId===peer.id)).sort((a,b)=>a.seenAt-b.seenAt).at(-1);
        if(previous){
          const membership=store.cooperationFor(peer.id),currentRoute=this.observeCodexRoute(peer,previous,membership);
          if(await adapters.codex.routeExited(peer,previous)){
            const checkMembership=()=>{
              guard();
              if(!store.membershipMatches(peer.id,membership))
                throw new RuntimeRecoveryHold('owned_subscription_waiting','核验退出期间原成员资格已改变，等待重新核验。');
            };
            const checkEndpoint=()=>{
              const active=store.endpoint(peer.id);
              if(active&&!sameNativeEndpoint(active,previous))
                throw new RuntimeRecoveryHold('owned_subscription_waiting','核验退出期间原托管端点已改变，等待重新核验。');
            };
            const historyGuard=()=>{checkMembership();checkEndpoint();};
            prepareRoute=historyGuard;
            readInterruptedHistory=async()=>{
              historyGuard();await this.assertNoLiveSessionHolder(peer);historyGuard();
              return adapters.codex.interruptedHistory(peer,previous,historyGuard);
            };
            checkMembership();
            this.deactivateExitedEndpoint(peer,previous,true);
            checkEndpoint();
          }else try{
            attachingOriginal=this.preparing.get(peer.id);
            if(peer.owner==='nxbridge'&&!previous.active&&!store.endpoint(peer.id)&&this.hooks.restoreCodexIngress){

              guard();
              try{await this.hooks.restoreCodexIngress(peer,previous);}
              catch(error){if(isCodexIdentityError(error))throw error;throw new RuntimeRecoveryHold('owned_subscription_waiting',describeError(error));}
              guard();
              const restored=this.ownedCodexRoute(peer.id)?.endpoint;
              if(restored&&restored.epoch===previous.epoch&&restored.address===previous.address){await attach(restored);return;}
            }
            await attach(previous);return;
          }catch(error){
            if(isCodexIdentityError(error)){
              guard();
              if(!currentRoute())throw error;
              if(!room){await this.hooks.migrateCodexIdentity(peer,previous,error);return;}
              if(this.hooks.migrateRoomCodexIdentity){await this.hooks.migrateRoomCodexIdentity(peer,previous,error,room);return;}
              throw error;
            }
            if(this.restartChecks.get(peer.id)?.held||error instanceof RuntimeRecoveryHold||peer.owner!=='nxbridge')throw error;
          }
        }
        if(!previous&&peer.owner==='nxbridge'){
          const historyGuard=()=>{
            guard();if(store.endpoint(peer.id))throw new RuntimeRecoveryHold('owned_subscription_waiting','核验退出期间出现新的托管端点，等待重新核验。');
          };
          readInterruptedHistory=async()=>{
            const source=await exitedRestartProfileSource(this.environment.home,peer.id,sessionId!);historyGuard();
            if(!source)return;
            await this.assertNoLiveSessionHolder(peer);historyGuard();
            return adapters.codex.interruptedHistory(peer,source,historyGuard);
          };
          prepareRoute=historyGuard;
        }
        if(peer.owner==='nxbridge'){
          const original=previous??store.endpoints(peer.id).sort((a,b)=>b.seenAt-a.seenAt)[0];
          await withCodexRestartTiming({kind:'managed_restore'},timing=>store.event('codex.restart.timing',timing),async()=>{
            traceCodexRestartTarget(peer,original);
            timeCodexRestart('guard',guard);
            const affinity=store.setting<ManagedIncident['proof']&{sessionId:string}>('managedLaunchProof:'+peer.id),proof=affinity?.sessionId===peer.sessionId?affinity:this.services.managedRecovery.get(peer.id)?.proof;
            const address=await timeCodexRestart('start_replacement',()=>adapters.codex.ensureEndpoint(peer.cwd,peer.id,codexRequester(store,peer),sessionId!,partnerConfigHome(store,peer,proof?.configHome??original?.configHome),begin=>beforeLaunch(undefined,undefined,begin),proof,readInterruptedHistory));
            guard();

            const saved=store.setting<StoredLaunchProof>('managedLaunchProof:'+peer.id);
            if(saved?.endpoint!==address||!saved.profileSource){
              const runtime=runtimeFor(this.environment.home,{peerId:peer.id,endpoint:address})?.value;
              if(runtime)commitCodexLaunchProof(store,peer,runtime);
            }
            await timeCodexRestart('restore_replacement',()=>attach({peerId:peer.id,mode:'app-server',address,epoch:address,pid:null,procStart:null,seenAt:Date.now(),active:true}));guard();
            for(const old of store.endpoints(peer.id))if(old.mode==='app-server'&&old.address!==address)store.deactivate(peer.id,old.epoch);
          },true);
        }
      }else if(peer.owner==='nxbridge'){
        const saved=store.setting<ManagedIncident['proof']&{sessionId:string}>('managedLaunchProof:'+peer.id),interrupted=this.transportMigrations.current(peer),affinity=modRefresh?.affinity??(normalRefreshRecovery?refresh.affinity:undefined)??{...(saved?.sessionId===peer.sessionId?saved:{}),configHome:partnerConfigHome(store,peer),...(interrupted?.attempts&&['unknown','restarting'].includes(interrupted.state)?{modelProfile:interrupted.profile}:{})};
        const managed=store.endpoints(peer.id).filter(e=>e.managedSessionId===peer.sessionId).sort((a,b)=>b.seenAt-a.seenAt)[0];
        const policy=store.setting<{sessionId:string}>('ownedClaudePolicy:'+peer.id);
        const scope=store.cooperationFor(peer.id),attempt=recovery?.attempts.at(-1);
        const authorizeWorkerStop=scope&&recovery&&attempt?.workerLaunchId?
          this.workerRecoveryAuthority(peer,scope,recovery):undefined;
        guard();await adapters.claude.wake(peer,managed,undefined,beforeLaunch,{...affinity,ownedAutonomous:policy?.sessionId===peer.sessionId,
          releaseGuard:guard,...(contextResume?{resumeGuard:contextResume.guard}:{}),authorizeWorkerStop,submittedStopId:recovery?.claudeStop==='submitted'?recovery.id:undefined,
          retiredStop:incidentId=>this.services.managedRecovery.retiredClaudeStop(peer.id,incidentId)});guard();
        if(modRefresh||contextResume)return;
        const registration=await adapters.claude.discover(peer.sessionId,peer.id);
        guard();
        if(!registration)throw new BridgeError('plugin_unavailable','恢复的 Claude 尚未发布同一会话的 inbox。');
        store.adopt(peer.id,registration);
      }
    })().then(async()=>{
      if(room)guard();
      if(modRefresh||contextResume)return launchCause;
      await this.verifyOwnedClaudeLaunch(peer.id,!policyOnly);
      if(room)guard();
      const actual=store.peer(peer.id);
      if(actual.host==='codex')this.services.profileCoordination.profiles.observed(actual,actual);
      await this.services.profileCoordination.verifyInitial(actual);
      if(room)guard();
      await this.services.profileCoordination.reconcile(store.peer(peer.id));
      if(formation){guard();finishFormationActivation(store,peer.id,formation);}
      return launchCause;
    });
    this.preparing.set(peer.id,work);let handoffToTakeover=false;
    try{
      const cause=await work;if(contextResume)return cause;
      if(provisional)guard();
      if(retained&&originId&&store.peer(peer.id).sessionId){
        const paired=store.pairFor(peer.id);
        if(paired&&partnerOf(paired,peer.id)===originId)clearImplicitPartner(store,originId,retained.reservation);
      }
      if(peer.host==='codex')this.rememberManagedLaunch(peer.id);
      this.retryAt.delete(peer.id);this.recoveryAt.delete(peer.id);this.recoveryFailures.delete(peer.id);
      if(!migration&&!modRefresh&&!cause&&(recovery?.state==='recovering'||recovery?.state==='blocked'&&recovery.preconditionCode==='claude_mode_pending')&&recovery.sessionId===sessionId&&currentRecoveryScope(recovery,store.cooperationFor(peer.id))&&
        (!room||store.membershipMatches(peer.id,room)))
        this.services.managedRecovery.settled(recovery);
      const saved=store.setting<StoredLaunchProof>('managedLaunchProof:'+peer.id);
      if(saved?.nativeLaunchId&&saved.sessionId===peer.sessionId&&saved.restorePairId&&saved.restorePairId===store.pairFor(peer.id)?.id)store.setSetting('managedLaunchProof:'+peer.id,null);
      if(store.peer(peer.id).launchFailure)store.updatePeer(peer.id,{launchFailure:undefined});
      return cause;
    }
    catch(failure){
      if(pairPatrol&&!creationMarked&&(!pairPatrol()||failure instanceof BridgeError&&failure.code==='pair_permission_changed'))return;
      if(handoffRefused(failure)){

        if(launchClaim&&!this.hooks.stopped())this.services.managedRecovery.settled(launchClaim,failure,true);
        throw failure;
      }
      if(contextResume)throw failure;
      const creationAbsent=ownedCreationWasAbsent(failure);
      if(creationMarked&&creationAbsent&&!store.getPeer(peer.id)?.sessionId)store.transaction(()=>{
        if(staged)return;
        if(formation)holdRejectedFormationCreation(store,peer.id,formation,failure);
        else{
          this.services.deletedSessions.setSelectedCreation(peer.id,false);
          if(retained&&originId)resetImplicitPartnerCreation(store,originId,retained.reservation);
        }
      });
      if(peer.host==='codex'&&failure instanceof BridgeError&&failure.code==='foreground_active'&&this.services.takeovers.get(peer.id)?.kind==='remote')handoffToTakeover=true;
      else{
        if(!modRefresh&&peer.sessionId&&failure instanceof RuntimeRecoveryHold&&store.cooperationFor(peer.id)&&(!room||store.membershipMatches(peer.id,room))){
          if(!migration)this.codexRecycle.noteHold(peer,failure);
          const incident=this.recoveryIncident(peer);
          if(sessionObservationPending(failure.code)&&recoveryAttemptUnsettled(incident))this.services.managedRecovery.settled(incident,failure,true);
          else this.services.managedRecovery.blocked(incident,failure);
          this.publishRecovery(incident,peer,describeError(failure));
          throw failure;
        }
        if(failure instanceof BridgeError&&claudePolicyFailure(failure.code)&&
          store.setting<OwnedClaudePolicy>('ownedClaudePolicy:'+peer.id)?.failure?.code===failure.code)throw failure;
        const error=this.services.profileCoordination.profiles.launchError(store.getPeer(peer.id)??peer,failure);if(!modRefresh&&!normalRefreshRecovery&&peer.owner==='nxbridge'&&this.enabled(peer.id)&&!isCodexIdentityError(error)&&
          !(peer.host==='codex'&&store.getPeer(peer.id)?.state==='paused')&&
          (!room||store.membershipMatches(peer.id,room)&&store.getPeer(peer.id)?.owner==='nxbridge'&&store.getPeer(peer.id)?.sessionId===sessionId&&
            !['paused','needsHuman'].includes(store.peer(peer.id).state))){

          const unsubmittedPairId=peer.host==='codex'&&sessionId===null&&(!creationMarked||creationAbsent)?pairId:undefined;
          store.updatePeer(peer.id,{state:'offline',launchFailure:{at:Date.now(),...launchFailureFacts(error),
            ...(unsubmittedPairId?{unsubmittedPairId}:{}),...(error instanceof BridgeError?{code:error.code}:{}),message:describeError(error).slice(0,1200)}});
          if(error instanceof BridgeError&&error.code==='bootstrap_policy_unsupported'&&store.pairFor(peer.id)){
            const key=(error as BridgeError&{bootstrapProbeKey?:string}).bootstrapProbeKey;
            writeHosting(store,peer,{verifying:false,reason:error.code,userStep:error.message,bootstrapProbeKey:key,nextAt:key?Number.MAX_SAFE_INTEGER:Date.now()+30000});
          }
        }
        throw creationAbsent?markOwnedCreationAbsent(error):error;
      }
    }
    finally{this.preparing.delete(peer.id);finishLaunch?.();}
    if(handoffToTakeover)await this.repairExistingCodexSubscription(store.peer(peer.id));
  }
  ownedClaudeLaunchReady(peer:Peer):boolean{
    if(peer.host!=='claude'||peer.owner!=='nxbridge')return true;
    const expected=this.environment.store.setting<OwnedClaudePolicy>('ownedClaudePolicy:'+peer.id);
    return !expected||expected.verified===true&&(expected.sessionId!==peer.sessionId||
      expected.context===this.ownedClaudeContext(peer.id)&&(!expected.endpointEpoch||expected.endpointEpoch===this.environment.store.endpoint(peer.id)?.epoch));
  }
  private ownedClaudeContext(peerId:string):string{
    const endpoint=this.environment.store.endpoint(peerId);return JSON.stringify([endpoint?.pid,endpoint?.procStart,endpoint?.bindingEpoch]);
  }

  claudeMissingPolicy(peer:Peer):OwnedClaudePolicy|undefined{
    if(peer.host!=='claude'||peer.owner!=='nxbridge'||!peer.sessionId)return;
    const {store}=this.environment,current=store.getPeer(peer.id);
    if(current?.owner!=='nxbridge'||current.sessionId!==peer.sessionId)return;
    const policy=store.setting<OwnedClaudePolicy>('ownedClaudePolicy:'+peer.id);
    if(!policy?.reservation||policy.sessionId!==peer.sessionId||policy.verified||policy.idleRestart||
      policy.failure?.code!=='claude_policy_unverified'||!(Date.now()-policy.failure.at>=CLAUDE_POLICY_OFFER_MS))return;
    const endpoint=currentMemberEndpoint(store,current);
    if(!endpoint?.bindingEpoch||endpoint.epoch!==policy.endpointEpoch||policy.context!==this.ownedClaudeContext(peer.id)||
      this.hooks.claudeIdentityFailure?.(peer,endpoint))return;
    const proof=claudeLaunchProof(policy,endpoint);
    if(proof==='mod'||proof==='permission'||proof==='inbound')return policy;
  }
  private idleWorkPending(peer:Peer,membership:CooperationMembership){
    return !!this.environment.store.partnerRestartUnsettled(membership.id,peer.id)||
      this.services.deliveryHealth.pendingNoticeReceipts(membership.id,peer.id).size>0;
  }

  private idleScope(id:string,insideStop=false):IdleScope|IdleHold{
    const {store,config}=this.environment,peer=store.getPeer(id),membership=store.cooperationFor(id);
    const policy=peer&&this.claudeMissingPolicy(peer),endpoint=peer&&currentMemberEndpoint(store,peer);
    if(!peer||!membership||!policy||!endpoint?.configHome)return 'unverified';
    if(!this.claudeRestartAuthority(peer,membership))return 'held';
    if(this.pendingClaudeStop(id)||this.pendingClaudeLaunch(id)||this.unprovenModResume(peer)||
      this.isPreparing(id)||this.isRestartChecking(id)||!insideStop&&this.isRestarting(id))return 'backoff';
    const activation=store.setting<FormationActivation>(formationActivationKey(id));
    if(activation){
      if(activation.kind!=='new'||activation.state!=='submitted'||activation.launchPark||activation.roomId!==membership.id||
        activation.membershipId!==membership.membershipId||activation.creationRuntimeId!==policy.creationRuntimeId||
        activation.policyReservation&&activation.policyReservation!==policy.reservation)return 'held';
      try{verifyFormationActivationOrigin(store,config,activation);}catch{return 'held';}
    }
    if(this.idleWorkPending(peer,membership))return 'unsettled';
    const health=endpoint.nativeHealth,background=endpoint.nativeBackground;
    const empty=!health||background?.tasks===undefined||background.crons===undefined;
    if(this.claudeRestartHold(peer,endpoint,empty))return 'busy';
    if(empty&&(!activation||!membership.membershipId||store.rooms.hasSubmittedWork(membership.id,membership.membershipId)))return 'unverified';
    const scope=JSON.stringify([membership.id,membership.membershipId,activation?.planId,activation?.source,policy.reservation,
      policy.failure?.at,policy.endpointEpoch,policy.context,policy.inboundAccept,claudeLaunchProof(policy,endpoint),
      endpoint.configHome,endpoint.nativePermission?.mode,endpoint.nativeDecision?.bash,endpoint.nativeInbound?.policy,
      health?.lastEventAt,background?.observedAt,empty]);
    return {membership,activation,policy,endpoint,empty,scope};
  }
  private idleCandidate(id:string,insideStop=false):IdleCandidate|IdleHold{
    const state=this.idleScope(id,insideStop);
    if(typeof state==='string')return state;
    const {endpoint,empty,policy}=state,peer=this.environment.store.peer(id),source=this.claudeOwnedGeneration(peer,endpoint);
    if(source?.kind!=='native'||!source.proof.handle||source.proof.stopReceipt||source.proof.recoveryStop||
      !endpoint.configHome||!sameDirectory(source.proof.configHome,endpoint.configHome))return 'unverified';
    const owner=source.proof;
    if(empty&&policy.creationRuntimeId&&owner.id!==policy.creationRuntimeId)return 'unverified';
    if(!this.services.managedRecovery.canRetryIdle(peer,endpoint.configHome))return 'backoff';
    try{
      const native=assertClaudeUnwatched(endpoint.configHome,peer.sessionId!,{pid:endpoint.pid!,procStart:endpoint.procStart!});
      if(native.status&&native.status!=='idle')return 'busy';
    }catch{return 'attached';}
    const history=empty?emptyClaudeHistory(endpoint.configHome,peer.sessionId!,endpoint.nativeSession?.transcriptPath):undefined;
    if(empty&&!history)return 'history';
    const evidence=JSON.stringify([state.scope,owner.id,owner.handle,owner.configHome,owner.supervisor,owner.bootId,history]);
    return {...state,owner,evidence};
  }
  private inspectIdleClaude(peer:Peer){
    return this.idleOffers.inspect(peer.id,()=>this.idleCandidate(peer.id),
      row=>this.environment.adapters.claude.inspectIdleRestart(peer,row.endpoint,row.owner));
  }
  claudePolicyRestartEligible(peer:Peer):boolean{
    const offer=this.idleOffers.get(peer.id);
    if(!offer?.evidence)return false;
    const row=this.idleScope(peer.id);
    return typeof row!=='string'&&row.scope===offer.scope;
  }
  async idleClaudeRecovery(peer:Peer,request:{action:string;incident_id?:string;evidence_revision?:string;reason?:string},callerCurrent:()=>boolean){
    const {store}=this.environment,id=peer.id,key='ownedClaudePolicy:'+id,policy=store.setting<OwnedClaudePolicy>(key);
    const dedicated=request.incident_id?.startsWith('idle:')||request.action==='retry'&&request.evidence_revision!==undefined;
    if(!policy?.reservation||policy.sessionId!==peer.sessionId||peer.owner!=='nxbridge'||
      request.incident_id&&request.incident_id!==idleIncident(policy)){
      if(dedicated)throw idleChanged();
      return;
    }
    const incident_id=idleIncident(policy);
    if(policy.idleRestart&&(dedicated||!policy.verified)){
      if(dedicated&&request.evidence_revision!==undefined&&request.evidence_revision!==policy.idleRestart.evidenceRevision)throw idleChanged();
      const current=this.services.managedRecovery.get(id);
      const state=policy.verified?'ready':current?.id===policy.idleRestart.incidentId?current.state:'unknown';
      return {member_id:id,incident:{incident_id,state},message:policy.verified?'Launch settings verified.':
        'A restart was already requested. Check status. No repeat restart.'};
    }
    if(!this.claudeMissingPolicy(peer)){
      if(dedicated)throw idleChanged();
      return;
    }
    if(request.action!=='retry'){
      await this.inspectIdleClaude(peer);
      if(!callerCurrent()||!this.claudeMissingPolicy(peer))throw idleChanged();
      const offer=this.idleOffers.get(id),failure=this.ownedClaudeLaunchFailure(store.peer(id));
      if(!offer?.evidence||failure?.claude?.recovery!=='eligible')return {member_id:id,incident:null,
        message:claudeLaunchGuidance('claude_policy_unverified',failure?.claude)?.en};
      return {member_id:id,incident:{incident_id,evidence_revision:offer.revision},
        message:'launch settings unverified 30+ min; member idle, no work in flight. restart once in the same session (context kept): action=retry w/ this incident_id + evidence_revision + reason'};
    }
    const reason=request.reason;
    if(!reason||!request.incident_id||!request.evidence_revision)throw new BridgeError('invalid_arguments','需要先预览并提供本次事件编号、证据版本和重启原因。');
    const check=(insideStop=false)=>{
      const offer=this.idleOffers.get(id);
      if(!offer?.evidence||offer.revision!==request.evidence_revision||!callerCurrent())throw idleChanged();
      const row=this.idleCandidate(id,insideStop);
      if(typeof row==='string'||row.evidence!==offer.evidence)throw idleChanged();
      return row;
    };
    const {membership,endpoint,empty,activation}=check(),engine=this.services.managedRecovery;
    let claim:ManagedIncident|undefined;
    try{
      await this.restartIdleClaude(peer,endpoint,membership,{
        policyRestart:{empty,afterStop:()=>{

          const latest=store.setting<OwnedClaudePolicy>(key),all=store.endpoints(id),last=all.find(ep=>ep.epoch===endpoint.epoch);
          if(!claim||!callerCurrent()||latest?.idleRestart?.incidentId!==claim.id||latest.reservation!==policy.reservation||
            latest.verified||latest.failure?.code!=='claude_policy_unverified'||this.idleWorkPending(peer,membership)||
            empty&&store.rooms.hasSubmittedWork(membership.id,membership.membershipId!)||
            !last||last.pendingContext||last.bindingEpoch!==endpoint.bindingEpoch||last.pid!==endpoint.pid||last.procStart!==endpoint.procStart||
            all.some(ep=>ep.active&&ep!==last)||claudeLaunchSettings(latest,last)!==claudeLaunchSettings(policy,endpoint)||
            this.claudeRestartHold(store.peer(id),last,empty,'stopped'))throw idleChanged();
        }},
        blocked:()=>{throw idleChanged();},prepared:()=>{},check:()=>{check(true);},
        commit:actuator=>{
          if(!actuator||actuator.kind!=='native')throw idleChanged();
          claim=store.transaction(()=>{
            const row=check(true),incident=engine.observe(peer,membership,endpoint);
            const attempt=engine.claimRetry(incident,reason,incident.id);
            store.setSetting(key,{...row.policy,idleRestart:{attemptId:attempt.id,incidentId:incident.id,evidenceRevision:request.evidence_revision!}});
            return incident;
          });
          this.idleOffers.forget(id);
        },
        resume:async()=>{
          try{
            await this.prepare(store.peer(id),{claimedAttempt:claim!.attempts.at(-1)!.id,formation:activation},
              membership.kind==='room'?membership:undefined);
          }catch(error){

            if(!(error instanceof BridgeError)||!claudePolicyFailure(error.code))throw error;
            const current=store.peer(id),adopted=currentMemberEndpoint(store,current),latest=store.setting<OwnedClaudePolicy>(key);
            if(!adopted?.pid||!adopted.procStart||adopted.epoch===endpoint.epoch||
              adopted.pid===endpoint.pid&&adopted.procStart===endpoint.procStart||
              current.sessionId!==peer.sessionId||!store.membershipMatches(id,membership)||
              latest?.idleRestart?.incidentId!==claim!.id||latest.failure?.code!==error.code||
              latest.endpointEpoch!==adopted.epoch||latest.generation!==claudePolicyGeneration(latest,adopted))throw error;
            engine.blocked(claim!,error);
          }
        },
      });
      if(!claim)throw idleChanged();
    }catch(error){
      if(!claim)throw error;
      engine.settled(claim,error,true);
    }
    return {member_id:id,incident:{incident_id},message:'restart requested (same session); outcome pending, check status before acting again; msgs stay queued'};
  }

  rearmClaudePolicy(peer:Peer,activation?:FormationActivation,input?:RegisterInput):boolean{
    if(peer.host!=='claude'||peer.kind!=='root'||peer.owner!=='nxbridge'||!peer.sessionId)return false;
    const {store}=this.environment,key='ownedClaudePolicy:'+peer.id;
    const policy=store.setting<OwnedClaudePolicy>(key);
    if(!policy?.reservation||policy.verified||policy.sessionId!==peer.sessionId||!claudePolicyFailure(policy.failure?.code))return false;
    const entry=activation??formationActivation(store,peer.id);
    if(entry?.kind!=='new'||entry.state!=='submitted'||entry.launchPark||!entry.nextAt||entry.nextAt<=Date.now()||
      entry.nextAt===Number.MAX_SAFE_INTEGER||entry.creationRuntimeId!==policy.creationRuntimeId||
      entry.verificationCode&&!claudePolicyFailure(entry.verificationCode)||entry.policyReservation&&entry.policyReservation!==policy.reservation)return false;
    const current=store.peer(peer.id),ep=currentMemberEndpoint(store,current),binding=store.bindings.current(peer.id);
    if(!ep||!binding||binding.sessionId!==policy.sessionId||claudeLaunchProof(policy,ep)!=='grant')return false;
    const context=this.ownedClaudeContext(peer.id);
    if(policy.context||policy.endpointEpoch){
      if(ep.epoch!==policy.endpointEpoch||policy.context!==context)return false;
    }else if(!this.claudeOwnedGeneration(current,ep))return false;
    if(input&&(input.sessionId!==policy.sessionId||input.host!=='claude'||input.endpoint.epoch!==ep.epoch||
      input.endpoint.pid!==ep.pid||input.endpoint.procStart!==ep.procStart||
      input.expectedBinding&&(input.expectedBinding.key!==binding.key||input.expectedBinding.epoch!==binding.epoch)))return false;
    const generation=claudePolicyGeneration(policy,ep);
    const room=store.cooperationFor(peer.id);
    if(policy.rearmed===generation||room?.kind!=='room'||!this.claudeRestartAuthority(peer,room)||
      this.isPreparing(peer.id)||this.isRestarting(peer.id)||this.isRestartChecking(peer.id)||this.pendingClaudeLaunch(peer.id)||
      this.pendingClaudeStop(peer.id)||current.launchFailure&&!claudePolicyFailure(current.launchFailure.code))return false;
    return store.transaction(()=>{
      const latest=formationActivation(store,peer.id);
      if(latest?.state!==entry.state||latest.nextAt!==entry.nextAt||latest.creationRuntimeId!==entry.creationRuntimeId||
        latest.policyReservation!==entry.policyReservation||latest.verificationCode!==entry.verificationCode||latest.launchPark)return false;
      if(!updateFormationActivation(store,peer.id,entry,'submitted'))return false;
      store.setSetting(key,{...policy,context,endpointEpoch:ep.epoch,generation,rearmed:generation});
      return true;
    });
  }
  ownedClaudeLaunchFailure(peer:Peer):Peer['launchFailure']{
    const {store}=this.environment;
    const value=peer.host==='claude'&&peer.owner==='nxbridge'?store.setting<OwnedClaudePolicy>('ownedClaudePolicy:'+peer.id):undefined;
    if(!value?.failure||value.sessionId!==peer.sessionId||value.verified)return;
    if(peer.launchFailure&&!claudePolicyFailure(peer.launchFailure.code))return peer.launchFailure;
    const endpoint=currentMemberEndpoint(store,peer),failure=value.failure;
    const proof=claudeLaunchProof(value,endpoint);
    if(proof==='denied'||proof==='restricted'){
      const error=claudePolicyError(proof,endpoint);
      return {at:failure.at,code:error.code,message:error.message,...launchFailureFacts(error)};
    }
    if(!endpoint&&failure.code!=='claude_policy_unverified')return failure;

    const missing=proof==='grant'?undefined:endpoint&&this.hooks.claudeIdentityFailure?.(peer,endpoint)?'identity':proof;
    let recovery:IdleHold|'eligible'|undefined;
    if(missing&&Date.now()-failure.at>=CLAUDE_POLICY_OFFER_MS){
      const membership=store.cooperationFor(peer.id);
      recovery=value.idleRestart?'used':membership&&this.idleWorkPending(peer,membership)?'unsettled':
        !endpoint||missing==='identity'?'unverified':this.claudePolicyRestartEligible(peer)?'eligible':
        this.idleOffers.get(peer.id)?.hold??'unverified';
    }
    const alsoInbound=missing==='permission'&&value.inboundAccept&&(!endpoint?.nativeInbound||endpoint.nativeInbound.policy==='unknown');
    return {at:failure.at,code:'claude_policy_unverified',message:CLAUDE_POLICY_WAIT,
      claude:{missing,recovery,...(alsoInbound?{alsoInbound:true}:{})}};
  }
  async verifyOwnedClaudeLaunch(peerId:string,wait=true):Promise<void>{
    const {store}=this.environment;
    const key='ownedClaudePolicy:'+peerId;
    const expected=store.setting<OwnedClaudePolicy>(key);
    if(!expected)return;
    if(expected.sessionId===null){

      const peer=store.peer(peerId),{home}=this.environment;
      const binding=nativeOwnership(home,peerId),worker=binding?undefined:claudeChild(home,peerId);
      const submitted=(binding as NativeOwnership&{submission?:{reservation?:string}}|undefined)?.submission?.reservation;
      const sessionId=binding?.phase==='bound'&&!binding.releasedToUser&&(!submitted||submitted===expected.reservation)?binding.sessionId:
        worker?.hasSession&&worker.phase==='active'?worker.sessionId:undefined;
      if(peer.owner!=='nxbridge'||peer.host!=='claude'||!sessionId||sessionId!==peer.sessionId)
        throw new BridgeError('claude_start_pending','原启动预约正在等待官方会话身份，暂不投递。');
      expected.sessionId=sessionId;
      store.setSetting(key,expected);
    }
    if(expected.sessionId!==store.peer(peerId).sessionId){store.setSetting('ownedClaudePolicy:'+peerId,null);return;}
    if(this.ownedClaudeLaunchReady(store.peer(peerId)))return;
    const until=Date.now()+(wait?10000:0);
    let observed:{context:string;epoch:string}|undefined;
    while(true){
      const peer=store.peer(peerId),latest=store.setting<OwnedClaudePolicy>(key),endpoint=store.endpoint(peerId);
      if(peer.owner!=='nxbridge'||peer.sessionId!==expected.sessionId||latest?.sessionId!==expected.sessionId||
        latest.reservation!==expected.reservation||latest.creationRuntimeId!==expected.creationRuntimeId||latest.inboundAccept!==expected.inboundAccept)
        throw new BridgeError('session_changed','核对权限期间会话已经变了，原任务没有提交。');
      const context=this.ownedClaudeContext(peerId),endpointEpoch=endpoint?.epoch;
      if(endpoint){
        if(observed&&(observed.context!==context||observed.epoch!==endpoint.epoch))
          throw new BridgeError('session_changed','核对期间后台进程或窗口已经变了，等它重新登记后再核对。');
        observed??={context,epoch:endpoint.epoch};
      }
      const generation=endpoint?claudePolicyGeneration(latest,endpoint):latest.generation;
      if(latest.verified&&latest.context===context&&(!latest.endpointEpoch||latest.endpointEpoch===endpointEpoch))return;
      const proof=claudeLaunchProof(latest,endpoint);
      if(proof==='grant'&&endpoint&&currentMemberEndpoint(store,peer)){
        store.setSetting(key,{...latest,verified:true,context,endpointEpoch,generation,failure:undefined});
        if(claudePolicyFailure(peer.launchFailure?.code))store.updatePeer(peerId,{launchFailure:undefined});
        store.event('claude.launch.verified',{peerId,sessionId:peer.sessionId,mode:endpoint.nativePermission?.mode??'unknown',
          decision:endpoint.nativeDecision?.bash,inbound:endpoint.nativeInbound?.policy,inboundSource:endpoint.nativeInbound?.source});
        return;
      }
      if(proof==='denied'||proof==='restricted'||this.hooks.stopped()||Date.now()>=until){
        const error=claudePolicyError(proof==='grant'?'identity':proof,endpoint);
        const continuing=!latest.verified&&(!latest.generation||latest.generation===generation);
        const failure={at:continuing&&latest.failure?latest.failure.at:Date.now(),code:error.code,...launchFailureFacts(error),message:error.message};
        if(!continuing||endpoint&&(latest.context!==context||latest.endpointEpoch!==endpointEpoch||latest.generation!==generation)||
          latest.failure?.code!==error.code||JSON.stringify(latest.failure?.claude)!==JSON.stringify(failure.claude))
          store.setSetting(key,{...latest,verified:false,generation,context:endpoint?context:latest.context,endpointEpoch:endpointEpoch??latest.endpointEpoch,failure});
        throw error;
      }
      await delay(200);
    }
  }
  private retryHeld(peer:Peer):boolean{
    return recoveryPaused(peer)
      ||this.isRestarting(peer.id)||this.retiring.has(peer.id)||this.hooks.producersPaused()||!!formationActivation(this.environment.store,peer.id);
  }
  async recover(peer:Peer,extraReason?:PartnerRetry):Promise<boolean>{
    const {store}=this.environment;
    const membership=store.cooperationFor(peer.id);
    const current=()=>{const target=store.getPeer(peer.id);return target?.sessionId===peer.sessionId&&target?.owner===peer.owner&&store.membershipMatches(peer.id,membership);};
    if(this.hooks.startupBlocked?.(peer.id)||this.assertedSession(peer.id)||this.pendingClaudeStop(peer.id)||this.pendingClaudeLaunch(peer.id)||this.unprovenModResume(peer))return false;
    if(!this.enabled(peer.id)||!membership||membership.paused||peer.host==='agy'||membership.kind==='room'&&formationActivation(store,peer.id,membership))return false;
    if(extraReason&&this.retryHeld(store.peer(peer.id)))return false;
    if(this.codexRecycle.fenced(peer.id))return false;
    if(peer.owner==='user'&&store.setting('legacyTakeoverNeedsUser:'+peer.id))return false;
    if(this.services.deletedSessions.availability.held(peer.id)){
      await this.services.deletedSessions.availability.review(peer,undefined,true);
      if(!current()||this.services.deletedSessions.availability.held(peer.id))return false;
    }
    const hosting=hostingRecord(store,peer);
    const previousIncident=this.services.managedRecovery.get(peer.id);
    const scoped=previousIncident?.sessionId===peer.sessionId&&currentRecoveryScope(previousIncident,membership)?previousIncident:undefined;
    const park=hosting?.launchPark??scoped?.launchPark;
    if(park){
      const retryable=retryableRestartConfigFailure(park.code)||launchReadFailureNeedsRecheck(park.code);
      if(!retryable){
        const proof=park.proof??store.setting<ManagedIncident['proof']>('managedLaunchProof:'+peer.id)??scoped?.proof??{},configHome=park.configHome??hosting?.configHome??scoped?.configHome??'';
        if(this.launchParkHeld(peer,park,configHome,proof))return false;
      }
      if(hosting?.launchPark)writeHosting(store,peer,{launchPark:undefined,bootstrapProbeKey:undefined,reason:undefined,userStep:undefined,nextAt:undefined});
      if(scoped?.launchPark)this.services.managedRecovery.rearm(scoped);
      this.recoveryAt.delete(peer.id);this.retryAt.delete(peer.id);this.parkChecks.delete(peer.id);
      if(!retryable)store.event('recovery.inputs_changed',{peerId:peer.id,code:park.code});
    }
    if(peer.host==='codex'&&hosting?.reason==='bootstrap_policy_unsupported'&&hosting.bootstrapProbeKey){
      const proof=store.setting<ManagedIncident['proof']&{sessionId:string}>('managedLaunchProof:'+peer.id);
      try{const key=this.environment.adapters.codex.bootstrapProbeKey(peer,hosting.configHome,proof);if(key!==hosting.bootstrapProbeKey){writeHosting(store,peer,{reason:undefined,userStep:undefined,bootstrapProbeKey:undefined,nextAt:undefined});this.recoveryAt.delete(peer.id);}}catch{                              }
    }
    if((this.recoveryAt.get(peer.id)??0)>Date.now()||(hostingRecord(store,peer)?.nextAt??0)>Date.now())return false;
    let incident:ManagedIncident|undefined;
    if(peer.owner==='nxbridge'&&peer.sessionId){
      if(previousIncident?.sessionId===peer.sessionId&&previousIncident.state!=='closed')incident=this.recoveryIncident(peer,membership);
      const watching=incident?.recycle?.trigger==='loaded_unleased'&&!this.codexRecycle.fenced(peer.id);
      if(incident&&!watching&&!extraReason&&!this.services.managedRecovery.due(incident)){

        const endpoint=store.endpoint(peer.id);
        if(incident.state!=='blocked'||incident.launchPark||incident.recycle||incident.preconditionCode!=='owned_subscription_waiting'||
          !endpoint||!this.environment.adapters.codex.takeLateSubscriptionSignal?.(peer,endpoint))return false;
      }
    }
    try{
      if(peer.host==='codex'&&hostingRecord(store,peer)?.phase==='adopting'){await this.services.transfers.adopt(peer);return true;}
      if(peer.owner==='nxbridge'){
        const active=store.endpoint(peer.id);
        const issue=active?(await this.services.runtimeHealth.probeRuntime(peer)).deliveryIssue:undefined;
        if(!current()||this.pendingClaudeStop(peer.id)||this.pendingClaudeLaunch(peer.id)||extraReason&&this.retryHeld(store.peer(peer.id)))return false;
        if(peer.host==='claude'&&active&&issue==='claude_inbox_missing'){
          await this.repairClaudeInbox(peer,active,extraReason);
          const restored=store.endpoint(peer.id);return !!restored&&restored.epoch!==active.epoch;
        }
        if(peer.host==='codex'&&active&&issue==='codex_socket_target_missing'){
          await this.restartCodexTransport(peer,active,undefined,extraReason);
          const restored=store.endpoint(peer.id);return !!restored&&restored.epoch!==active.epoch;
        }
        const cause=await this.prepare(peer,{extraReason},membership.kind==='room'?membership:undefined);
        if(store.peer(peer.id).state==='offline'||!store.endpoint(peer.id))throw new BridgeError('recovery_pending','原会话尚未恢复就绪。');
        if(cause==='foreground-handback')return true;
        if(peer.host==='codex'&&this.services.takeovers.get(peer.id)&&!this.environment.adapters.codex.hasSubscription(store.peer(peer.id),store.endpoint(peer.id)!))return false;
      }else{

        const endpoint=store.endpoints(peer.id).filter(e=>e.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0];
        if(!endpoint||this.retryPending(peer.id)&&identityHold(store,peer,endpoint,membership))return false;
        const {identities}=this.services,probe=identities.begin(peer,endpoint,membership);
        if(!probe)return false;
        try{
          await this.environment.adapters.codex.connect(endpoint.address);
          if(!identities.current(probe))return false;
          const route=store.endpoints(peer.id).find(e=>sameNativeEndpoint(e,endpoint));
          if(!route)return false;
          store.saveEndpoint({...route,active:true,seenAt:Date.now()});
          identities.verified(probe);
        }catch(error){
          if(isCodexIdentityError(error)&&identities.hold(probe,error.code,error.message))this.delayRetry(peer.id,30000,endpoint);
          throw error;
        }finally{identities.finish(probe);}
      }
      this.recoveryAt.delete(peer.id);this.recoveryFailures.delete(peer.id);
      if(!current())return false;
      const engine=this.services.managedRecovery;
      if(incident&&currentRecoveryScope(incident,membership)&&incident.state!=='ready')engine.settled(incident);
      const recovered=engine.get(peer.id);
      if(recovered?.state==='ready'&&recovered.sessionId===peer.sessionId&&(!incident||recovered.id===incident.id))
        this.publishRecovery(recovered,peer,'restored same session; no task replayed');
      return true;
    }catch(error){
      if(!current()||handoffRefused(error)||error instanceof RuntimeRecoveryHold||isCodexIdentityError(error))return false;
      if(peer.owner==='nxbridge'&&peer.sessionId)incident=this.recoveryIncident(peer);
      if(incident){
        const refresh=this.ownedModRefresh(peer);
        const failureCause=(error as BridgeError|null)?.code;
        if(refresh&&refresh.failureCause!==failureCause&&this.modRefreshRecoveryIncident(peer,refresh))
          writeOwnedModRefresh(store,peer.id,{...refresh,failureCause});

        if(claudeLaunchWaiting(error))this.services.managedRecovery.blocked(incident,error);
        else if(claudeStalled(incident)&&recoveryResultUncertain(error))
          this.services.managedRecovery.blocked(incident,new BridgeError('claude_native_recovery_waiting',incident.precondition??describeError(error)));
        else if(recoveryPrecondition(error))this.services.managedRecovery.blocked(incident,error,parkLaunchFailure(error,this.environment.home,this.environment.config,peer,incident.configHome,incident.proof));
        else if(!['recovery_backoff','recovery_exhausted','recovery_rate_limited','recovery_not_exhausted'].includes((error as BridgeError).code)){
          const migration=this.transportMigrations.current(peer),interrupted=!!migration&&migration.attempts>0&&['unknown','restarting'].includes(migration.state);
          const unsettled=recoveryAttemptUnsettled(incident)||interrupted;
          if(!unsettled&&sessionObservationPending((error as BridgeError).code))this.services.managedRecovery.blocked(incident,error);
          else this.services.managedRecovery.settled(incident,error,unsettled&&recoveryResultUncertain(error));
        }
        if(nativeReservationWaiting(error))this.stopQuestions.reoffer(peer,incident);
        this.publishRecovery(incident,peer,'recovery held: '+describeError(error));return false;
      }
      const failures=(this.recoveryFailures.get(peer.id)??0)+1,wait=Math.min(60000,1000*2**Math.min(failures-1,6));
      this.recoveryFailures.set(peer.id,failures);this.recoveryAt.set(peer.id,Date.now()+wait);
      store.event('recovery.failed',{peerId:peer.id,retryInMs:wait,error:describeError(error)});return false;
    }
  }
  private claimRecovery(incident:ManagedIncident,retry?:PartnerRetry,authorization?:RecoveryAuthorization){
    const engine=this.services.managedRecovery;
    return retry&&!authorization?engine.claimRetry(incident,retry.reason,retry.incidentId):engine.claim(incident,undefined,authorization);
  }
  private recoveryIncident(peer:Peer,room?:CooperationMembership,captureExit=false,disconnected?:{turnId:string;tools:string[];state:string}):ManagedIncident{
    const {store}=this.environment;
    const pair=room??store.cooperationFor(peer.id);if(!pair)throw new BridgeError('unpaired','成员已离开房间，未恢复。');
    const endpoint=store.endpoints(peer.id).sort((a,b)=>b.seenAt-a.seenAt)[0],native=endpoint?.native??endpoint;
    const saved=store.setting<ManagedIncident['proof']&{sessionId:string}>('managedLaunchProof:'+peer.id);
    let runtime:ManagedRuntime|undefined;
    if(peer.host==='codex'){
      const records=managedRuntimes(this.environment.home).filter(({value})=>value.peerId===peer.id);
      runtime=records.find(({value})=>endpoint?.runtimeId===value.id&&endpoint.address===value.endpoint&&native?.pid===value.pid&&native?.procStart===value.procStart&&(!value.sessionId||value.sessionId===peer.sessionId))?.value;
      if(!runtime&&saved?.sessionId!==peer.sessionId){
        const proved=records.filter(({value})=>provedManagedSessionLaunch(peer.id,peer.sessionId??undefined,value));
        if(proved.length===1)runtime=proved[0]!.value;
      }
    }
    const proof=runtime?{runtimeId:runtime.id,configHome:runtime.configHome,configHomeExplicit:runtime.configHomeExplicit,configHomeKey:runtime.configHomeKey,executable:runtime.executable,version:runtime.version,profileId:runtime.profileId,profileSource:runtime.profileSource}:saved?.sessionId===peer.sessionId?saved:{};
    const incident=this.services.managedRecovery.observe(peer,pair,endpoint,proof);
    if(!currentRecoveryScope(incident,pair))return incident;
    const wasReady=incident.state==='ready';
    if(captureExit)this.services.managedRecovery.exited(incident);
    if(!incident.notice||captureExit){
      const health=disconnected??this.services.runtimeHealth.peerHealth(peer),children=store.peers().filter(child=>child.kind==='subagent'&&['busy','starting','needsHuman','unknown'].includes(child.state)&&(child.rootPeerId===peer.id||child.parentId===peer.sessionId)).map(child=>child.sessionId!).filter(Boolean).slice(0,32);
      const interrupted=health&&!['ready','failed'].includes(health.state)||children.length?
        {turn_id:health?.turnId,tools:health?.tools.slice(0,16)??[],children,effects:'prior tool effects require history inspection; nothing replayed'}:undefined;
      const prior=incident.notice?.interrupted;

      const fresh=interrupted&&(!prior||interrupted.turn_id&&interrupted.turn_id!==prior.turn_id||children.some(id=>!prior.children.includes(id))
        ||wasReady&&!interrupted.turn_id&&!children.length);
      if(!incident.notice||fresh){
        if(incident.notice){incident.noticeId=randomUUID();delete incident.noticeAdmitted;delete incident.wakeAdmitted;}
        incident.notice={incident_id:incident.id,partner:peer.name,happened:'native endpoint unavailable at '+displayTimestamp(captureExit?Date.now():incident.openedAt),nxbridge_did:'read-only reconciliation',msgs:{held:0,uncertain:0},wake:false,...(interrupted?{interrupted}:{})};
        store.setSetting(managedRecoveryKey(peer.id),incident);
      }
    }
    return incident;
  }
  private publishRecovery(incident:ManagedIncident,peer:Peer,did:string):void{
    const {store}=this.environment;
    const membership=store.cooperationFor(peer.id),pair=store.pairFor(peer.id);
    if(!membership||!currentRecoveryScope(incident,membership)||incident.sessionId!==peer.sessionId)return;
    if(incident.preconditionCode==='claude_mode_pending'&&Date.now()-(incident.modeWaitSince??incident.openedAt)<QUIET_MS)return;
    const recipients=store.cooperationMembers(membership.id).filter(id=>id!==peer.id).map(id=>store.peer(id));
    if(!recipients.length)return;
    const kind=(pair?'':'room:')+'managed_recovery:'+peer.id;
    if(isHistoryUnavailable(incident.preconditionCode)&&this.services.deletedSessions.availability.view(store.peer(peer.id))){
      for(const recipient of recipients)this.services.deliveryHealth.cancelKind(membership.id,recipient.id,kind);
      return;
    }
    const retryStep=(tool:string)=>`inspect recovery; request ${tool} action=retry target_member_id=${peer.id} incident_id=${incident.id} reason=<why> once`;
    let bootstrapToClaude=false,retry=false,modelStep:string|undefined;
    const published=this.services.managedRecovery.publishNotice(incident,current=>{
      if(current.recycle&&(current.recycle.phase!=='handback'||current.state==='ready'))return;

      const wait=claudeRecoveryWait(current),target=wait&&store.getPeer(peer.id);
      if(wait&&(wait.quiet||current.claudeStop==='asked'||target?.owner!=='nxbridge'||target.sessionId!==current.sessionId)){
        for(const recipient of recipients)this.services.deliveryHealth.cancelKind(membership.id,recipient.id,kind);
        return;
      }
      bootstrapToClaude=current.state==='blocked'&&current.preconditionCode==='bootstrap_required'&&recipients.length===1&&recipients[0]?.host==='claude';
      const counts=store.incomingDeliveryCounts(peer.id),extra=memberRetryAvailable(store,current),unfinished=current.state==='ready'&&current.attempts.length>0&&!!current.notice?.interrupted;
      const prior={...current.notice!};delete prior.ai_action;delete prior.user_step;
      retry=extra;
      const view=this.publicRecoveryIncident(peer,current),facts={...view,preconditionCode:current.preconditionCode};
      const offer=this.stopQuestions.offer(current);
      if(offer)return{...prior,incident_id:current.id,partner:peer.name,nxbridge_did:'Waiting for the original Claude supervisor',
        msgs:{held:counts.held+counts.accepted,uncertain:counts.unknown+counts.sending+counts.runtimeQueued},
        wake:!current.wakeAdmitted,ai_action:`Stalled for ${offer.minutes} minutes. Request one native user confirmation via recover_partner(action=confirm_stop, target_member_id=${peer.id}, incident_id=${current.id}, evidence_revision=${offer.evidence_revision}). Do not stop it yourself.`};
      const step=recoveryUserStep(store,peer,facts,true,extra);
      modelStep=recoveryUserStep(store,peer,facts,false,extra);
      const progress=wait?'Checking the original background Claude session':
        view===current||current.state==='ready'?did:view.error??view.precondition??'read-only reconciliation';
      return{...prior,incident_id:current.id,partner:peer.name,nxbridge_did:progress,msgs:{held:counts.held+counts.accepted,uncertain:counts.unknown+counts.sending+counts.runtimeQueued},wake:!current.wakeAdmitted&&(extra||unfinished),...(bootstrapToClaude?{ai_action:'attempt nxbridge bootstrap once; it verifies independent launch before handover. If refused, tell the user in the originating window to run nxbridge bootstrap in ordinary PowerShell outside Claude/Codex. Keep pending messages; do not resend.'}:extra?{ai_action:retryStep('recover_partner')}:unfinished?{ai_action:'inspect original history, partial work and unresolved effects; decide whether a NEW authorized check-progress instruction is needed'}:{}),...(step?{user_step:step}:{})};
    });
    if(!published)return;
    if(!published.noticeAdmitted||published.notice.wake)for(const recipient of recipients){

      const payload=retry?{...published.notice,ai_action:retryStep(memberToolName(store,recipient,'recover_partner'))}:published.notice;
      const message='nxbridge runtime notice (not partner task or user approval): '+JSON.stringify({...payload,user_step:modelStep});
      const id=published.noticeId+(published.noticeAdmitted?':action':'');
      this.services.deliveryHealth.cancelKind(membership.id,recipient.id,kind,id);
      this.services.deliveryHealth.enqueue(membership.id,recipient.id,{id,message,subjectId:peer.id,state:'pending',source:'managed_recovery',kind,scope:pair?this.services.runtimeHealth.noticeScope(pair,recipient):this.hooks.roomNoticeScope?.(recipient),incidentId:published.id,recovery:payload,wake:payload.wake,tier:bootstrapToClaude?3:undefined});
    }
  }

  private disconnectedTurns=new Map<string,{membership:CooperationMembership;sessionId:string;endpoint:Endpoint;turnId:string;tools:string[];state:string}>();
  rememberDisconnect(peer:Peer,endpoint:Endpoint,health?:{turnId:string;tools:string[];state:string}):void{
    this.disconnectedTurns.delete(peer.id);
    const membership=this.environment.store.cooperationFor(peer.id);
    if(!membership||!peer.sessionId||!this.canObserveExit(peer,membership))return;
    if(health&&!['ready','failed'].includes(health.state))
      this.disconnectedTurns.set(peer.id,{membership,sessionId:peer.sessionId,endpoint,turnId:health.turnId,tools:health.tools.slice(0,16),state:health.state});
  }
  private deactivateExitedEndpoint(peer:Peer,endpoint:Endpoint,nativeExited=false):void{
    const {store}=this.environment,membership=store.cooperationFor(peer.id);
    const saved=this.disconnectedTurns.get(peer.id),prior=saved?.endpoint;
    store.transaction(()=>{
      const endpoints=store.endpoints(peer.id),original=endpoints.find(ep=>sameNativeEndpoint(ep,endpoint));
      if(!original)return;
      const interrupted=!original.active&&saved&&prior&&saved.sessionId===peer.sessionId&&store.membershipMatches(peer.id,saved.membership)
        &&sameNativeEndpoint(prior,original)?saved:undefined;
      if((original.active||interrupted)&&membership&&!endpoints.some(ep=>ep.active&&ep!==original)&&this.canObserveExit(peer,membership))
        this.recoveryIncident(peer,membership,true,interrupted);
      if(nativeExited)closeVerifiedEndpoint(store,membership?.membershipId,original,peer.sessionId);
      else store.deactivate(peer.id,original.epoch);
    });
    if(prior&&sameNativeEndpoint(prior,endpoint))this.disconnectedTurns.delete(peer.id);
  }
  private canObserveExit(peer:Peer,membership:CooperationMembership):boolean{
    if(peer.host!=='codex'||peer.owner!=='nxbridge'||!peer.sessionId||!['root','fork'].includes(peer.kind)
      ||membership.paused||!this.enabled(peer.id)||['paused','needsHuman'].includes(peer.state)||formationActivation(this.environment.store,peer.id,membership)
      ||this.isRestarting(peer.id)||this.retiring.has(peer.id)||this.services.takeovers.get(peer.id)||this.codexRecycle.fenced(peer.id)
      ||hostingRecord(this.environment.store,peer)?.released||this.hooks.startupBlocked?.(peer.id))return false;
    return true;
  }
  private ownedNativeExitSource(peer:Peer,membership:CooperationMembership|undefined){
    if(peer.host==='agy'&&peer.owner==='user'&&peer.sessionId&&!this.services.takeovers.get(peer.id)){
      const endpoint=this.environment.store.endpoint(peer.id);
      if(endpoint?.mode==='agy-foreground'&&endpoint.active&&endpoint.pid&&endpoint.procStart)
        return{sessionId:peer.sessionId,endpoint,identity:{pid:endpoint.pid,procStart:endpoint.procStart,generationFormat:endpoint.generationFormat}};
    }
    if(!membership||this.preparing.has(peer.id)||!this.canObserveExit(peer,membership)||!peer.sessionId)return;
    const endpoint=this.environment.store.endpoint(peer.id);
    if(!endpoint?.active||endpoint.mode!=='app-server'||endpoint.daemon||endpoint.pendingContext)return;
    const native=endpoint.native??endpoint;
    if(!native.pid||!native.procStart)return;
    return{sessionId:peer.sessionId,endpoint,identity:{pid:native.pid,procStart:native.procStart,generationFormat:native.generationFormat}};
  }
  observeManagedExits():Promise<void>{
    const {store}=this.environment;
    if(this.fastObserving)return this.fastObserving;
    const work=(async()=>{
      if(this.hooks.stopped())return;
      await this.pumpStage('managed_runtime_liveness',async()=>{
        const snapshot=await reconcileManagedRuntimeConflicts(this.environment.home);
        this.hooks.observeRuntimeDuplicates?.(snapshot);
      });
      for(const [id,saved] of this.disconnectedTurns){
        if(store.getPeer(id)?.sessionId!==saved.sessionId||!store.membershipMatches(id,saved.membership)||store.endpoints(id).some(ep=>ep.active))
          this.disconnectedTurns.delete(id);
      }


      for(const key of store.settingKeys('detachedArchive')){
        if(this.hooks.stopped())return;
        const [,peerId,id]=key.split(':');
        if(!peerId||!id||this.hooks.startupBlocked?.(peerId))continue;
        await this.pumpStage('detached_exit:'+id,()=>this.services.takeovers.inspectArchive(peerId,id));
      }
      const activeLeases=store.settingKeys('takeover').flatMap(key=>{
        const lease=store.setting<Takeover>(key);
        return lease&&store.getPeer(lease.peerId)?[lease.peerId]:[];
      });
      const members=[...new Set([...store.pairs().flatMap(pair=>pairMemberIds(pair)),...store.activeGroupMembers(),...activeLeases,
        ...store.bindings.activePeerIds('agy')])];
      const nativeSources:{id:string;membership?:CooperationMembership;endpoint:Endpoint;sessionId:string;identity:{pid:number;procStart:string;generationFormat?:Endpoint['generationFormat']}}[]=[];
      store.withObservation(()=>{
        for(const id of members)store.faults.sync('managed_exit_source:'+id,()=>{
          const peer=store.getPeer(id),membership=store.cooperationFor(id);
          const source=peer&&this.ownedNativeExitSource(peer,membership);
          if(source)nativeSources.push({id,membership,...source});
        });
      });

      const nativeStates=await probeProcesses(nativeSources.map(source=>source.identity));
      const nativeExits=new Map(nativeSources.flatMap((source,index)=>nativeStates[index]==='dead'?[[source.id,source] as const]:[]));
      for(const id of members){
        if(this.hooks.stopped())return;
        await this.pumpStage('managed_exit:'+id,async()=>{
        const lease=this.services.takeovers.get(id);
        if(lease&&!lease.archivedConflict)await this.returnTakeover(id,lease.id);
        const initial=store.peer(id),membership=store.cooperationFor(id),pair=store.pairFor(id);
        if(initial.host==='agy'){
          if(!lease&&initial.owner==='user'){
            const exited=nativeExits.get(id);
            const current=exited&&store.bindings.current(id);
            const binding=exited&&current?.epoch!==exited.endpoint.bindingEpoch&&exited.endpoint.configHome
              ?store.bindings.get(windowKey({host:'agy',configHome:exited.endpoint.configHome,...exited.identity})):current;
            if(exited&&initial.sessionId===exited.sessionId&&store.membershipMatches(id,exited.membership)&&
              binding?.peerId===id&&binding.epoch===exited.endpoint.bindingEpoch&&binding.pid===exited.identity.pid&&binding.procStart===exited.identity.procStart&&
              binding.sessionId===initial.sessionId&&store.endpoints(id).some(ep=>sameNativeEndpoint(ep,exited.endpoint))){
              store.transaction(()=>{
                closeAgyForeground(store,membership?.membershipId,exited.endpoint,exited.sessionId);
                if(initial.state!=='paused'&&(!current||current.epoch===binding.epoch)&&!store.activeEndpoints(id).length)
                  store.updatePeer(id,{state:'offline'});
              });
            }
            if(membership&&this.enabled(id))await this.services.transfers.reconcileOwned(store.peer(id));
          }
          return;
        }
        if(!membership||!this.enabled(id)||!initial.sessionId||!['root','fork'].includes(initial.kind))return;
        if(initial.host==='claude'&&initial.owner==='nxbridge'&&!this.idleOffers.get(id)&&this.claudeMissingPolicy(initial))
          this.background('claude.idle_check:'+id,()=>this.inspectIdleClaude(initial));
        const current=()=>{
          const peer=store.getPeer(id);
          return peer?.sessionId===initial.sessionId&&store.membershipMatches(id,membership)&&this.enabled(id)?peer:undefined;
        };
        let peer:Peer|undefined=initial;
        if(peer.owner==='user')await returnLegacyTakeover(store,this.environment.home,peer);
        if(!(peer=current()))return;
        const legacy=store.setting<{sessionId:string;user_step:string}>('legacyTakeoverNeedsUser:'+id);
        if(legacy?.sessionId===peer.sessionId)for(const recipientId of store.cooperationMembers(membership.id).filter(member=>member!==id)){
          const recipient=store.peer(recipientId);
          this.services.deliveryHealth.enqueue(membership.id,recipientId,{id:'legacy-takeover:'+id,subjectId:id,source:'pair_anomaly',
            kind:(pair?'':'room:')+'legacy_takeover:'+id,state:'pending',
            scope:pair?this.services.runtimeHealth.noticeScope(pair,recipient):this.hooks.roomNoticeScope?.(recipient),
            factKey:JSON.stringify([id,peer.sessionId]),message:`nxbridge runtime notice (not partner task or user approval): earlier takeover ownership cannot be verified; no automatic launch or stop. User: open original ${peer.host} config home in ${peer.cwd} and run ${legacy.user_step}; same-session continuity is preserved when verified.`});
        }
        if(!(peer=current()))return;
        const endpoints=store.endpoints(id),endpoint=endpoints.filter(ep=>ep.active&&!ep.daemon).sort((a,b)=>b.seenAt-a.seenAt)[0];
        const observed=nativeExits.get(id);
        const exited=observed&&peer.sessionId===observed.sessionId&&store.membershipMatches(id,observed.membership)&&
          !this.preparing.has(id)&&this.canObserveExit(peer,membership)&&endpoints.find(ep=>sameNativeEndpoint(ep,observed.endpoint));
        if(exited){
          this.deactivateExitedEndpoint(peer,exited,true);
          if(peer.state!=='paused'&&!endpoints.some(ep=>ep.active&&ep!==exited))store.updatePeer(id,{state:'offline'});
        }else if(endpoint?.pid&&!liveProcess(endpoint.pid)){
          if(peer.host==='codex'&&peer.owner==='user')closeHostedWindow(store,peer,endpoint.epoch);
          else{this.deactivateExitedEndpoint(peer,endpoint);if(peer.state!=='paused')store.updatePeer(id,{state:'offline'});}
        }
        const conflict=store.setting<ManagedConflict>('managedRuntimeConflict:'+id);
        if(conflict&&peer.host==='codex'){
          await reconcileManagedCodexConflict(store,this.environment.home,store.peer(id),(runtime,session)=>this.environment.adapters.codex.inspectThread(runtime,session));
          if(store.setting('managedRuntimeConflict:'+id)&&endpoint?.mode==='app-server'&&await this.environment.adapters.codex.sessionState({...peer,sessionId:conflict.sessionId},endpoint)==='dead')clearManagedConflict(store,id,conflict.runtimeId,conflict.sessionId,conflict);
        }
        if(this.hooks.startupBlocked?.(id))return;
        if(membership.kind==='room'&&peer.host==='codex'&&this.services.takeovers.get(id)&&!this.restoringMembers.has(id)){
          const target=peer;this.background('takeover_subscription:'+id,()=>this.repairExistingCodexSubscription(target));
        }
        await this.services.transfers.reconcileOwned(store.peer(id));
        if(!(peer=current()))return;
        const hosting=hostingRecord(store,peer);
        if(peer.host==='codex'&&hosting?.phase==='releasing'&&(hosting.nextAt??0)<=Date.now()&&!this.services.takeovers.get(id)){this.background('hosting_release:'+id,()=>this.services.transfers.release(store.peer(id)));return;}
        if(membership.kind==='room'&&peer.host==='codex'&&!this.isPreparing(id)&&!this.isRestartChecking(id)&&!this.restarting.has(id)&&!this.retiring.has(id)&&!this.services.takeovers.get(id))
          this.background('codex_recycle:'+id,()=>this.codexRecycle.advance(store.peer(id)));
        if(peer.host==='codex'&&hosting?.background&&!hosting.released&&(hosting.nextAt??0)<=Date.now()&&peer.owner==='user'&&!store.cooperationFor(id)?.paused&&!this.services.takeovers.get(id)&&(this.recoveryAt.get(id)??0)<=Date.now()){
          const state=await this.nativeSessionState(peer),target=current();
          if(state==='dead'&&target?.owner==='user'&&hostingRecord(store,target)?.at===hosting.at&&!this.services.takeovers.get(id))
            this.background('hosting_adopt:'+id,()=>this.services.transfers.adopt(target));
        }
        });
      }
    })().finally(()=>{if(this.fastObserving===work)this.fastObserving=undefined;});this.fastObserving=work;return work;
  }
  recoveryStatus(peer:Peer,explicit=false){
    const {store}=this.environment;
    if(store.setting('managedSessionConflict:'+peer.id)){
      const scope=store.cooperationFor(peer.id),exit=scope?.kind==='room'?recoveryExitFor(store,peer.id):undefined;
      const user_step=exit?'如果不想继续等待，'+exitWaitingStep(exit):scope?.kind==='pair'?'nxbridge pair':undefined;
      return{incident_id:'conflict:'+peer.id,state:'blocked',attempts_used:0,attempts_max:3,precondition:'session_conflict',user_step,held:0,uncertain:0};
    }
    const legacy=store.setting<{sessionId:string;user_step:string}>('legacyTakeoverNeedsUser:'+peer.id);if(legacy?.sessionId===peer.sessionId)return{incident_id:'legacy:'+peer.id,state:'blocked',attempts_used:0,attempts_max:3,precondition:'legacy_takeover_unverified',user_step:legacy.user_step,held:0,uncertain:0};
    const adopted=store.setting<{at:number;sessionId:string}>('managedAdopted:'+peer.id);if(adopted?.sessionId===peer.sessionId&&Date.now()-adopted.at<60000)return{incident_id:'adopted:'+peer.id,state:'ready',attempts_used:0,attempts_max:3,held:0,uncertain:0,adopted:true};
    const value=this.services.managedRecovery.get(peer.id);if(!value||value.sessionId!==peer.sessionId||value.state==='closed')return undefined;
    if(!explicit&&peer.host==='claude'&&physicalHold(store,peer)?.attempt===value.attempts.at(-1)?.id&&value.attempts.length)return;
    const launch=this.pendingClaudeLaunch(peer.id);
    const unproven=this.unprovenModResume(peer);
    if(value.state==='unknown'&&(unproven?.recoveryId===value.id||launch&&!launch.launchOutcomeUnknown&&this.modRefreshRecoveryIncident(peer,launch)?.id===value.id))return undefined;
    const room=store.cooperationFor(peer.id);
    if(!currentRecoveryScope(value,room))return undefined;
    if(value.state==='blocked'&&['owned_subscription_waiting','owned_subscription_waiting_idle'].includes(value.preconditionCode??'')&&['busy','ready'].includes(peer.state)){
      const endpoint=store.endpoint(peer.id),pid=endpoint?.native?.pid??endpoint?.pid;

      if(endpoint?.active&&pid&&Date.now()-value.openedAt<QUIET_MS&&liveProcess(pid))return undefined;
    }
    const counts=store.incomingDeliveryCounts(peer.id);
    const totals={incident_id:value.id,attempts_used:value.attempts.filter(row=>!row.extra&&!row.user).length,
      attempts_max:3,extra_used:value.attempts.some(row=>row.extra),held:(counts?.held??0)+(counts?.accepted??0),
      uncertain:(counts?.unknown??0)+(counts?.sending??0)+(counts?.runtimeQueued??0)};
    const waiting=recycleWaitingStatus(store,value,peer.name,totals.held+totals.uncertain);
    if(waiting)return {...totals,...waiting,state:'blocked',precondition:'codex_recycle_waiting',
      recycle:this.codexRecycle.summary(peer,value,waiting.status_text.zh)};
    const census=recycleCensusWait(value.recycle);
    if(census){

      const open=census.expired&&peer.owner==='nxbridge'&&this.enabled(peer.id)&&!room?.paused&&peer.state!=='paused'&&
        !this.hooks.producersPaused()&&!this.hooks.nativeTargetBlocked?.(peer.id)&&!assertedTakeover(store,peer.id)&&
        !this.isRestarting(peer.id)&&!this.isRestartChecking(peer.id)&&!this.isRetiring(peer.id)&&!this.isPreparing(peer.id);
      const status_text=recycleCensusText(peer,census.expired,open);
      return {...totals,since:census.since,state:'blocked',precondition:open?'codex_recycle_census_expired':'codex_recycle_census',
        quiet:census.quiet,status_text,user_step:open?status_text.zh:undefined,recycle:this.codexRecycle.summary(peer,value,status_text.zh)};
    }
    const view=this.publicRecoveryIncident(peer,value),extra=memberRetryAvailable(store,value);
    const wait=claudeRecoveryWait(value);
    if(wait&&(peer.owner!=='nxbridge'||store.getPeer(peer.id)?.sessionId!==value.sessionId))return;
    const stop=value.claudeStop==='asked'&&!this.stopQuestions.live(value)?undefined:value.claudeStop;
    const quiet=wait?.quiet&&stop!=='asked';
    const visible=!quiet||explicit;
    const status_text=visible&&wait?(wait.code==='claude_child_pending'?
      claudeWorkerStep(peer.name,recoveryExitFor(store,peer.id,value)):claudeNativeWaitStep(stop)):undefined;

    const history=!explicit&&isHistoryUnavailable(value.preconditionCode)&&this.services.deletedSessions.availability.view(peer);
    const userStep=history?undefined:wait?status_text?.zh:recoveryUserStep(store,peer,{...view,preconditionCode:value.preconditionCode},true,extra);
    const since=wait?wait.since:value.preconditionCode==='claude_mode_pending'?value.modeWaitSince??value.openedAt:value.openedAt;
    return{...totals,since,state:value.state==='pending'?'recovering':value.state,next_at:value.nextAt||undefined,precondition:wait?.code??view.preconditionCode,user_step:userStep,
      ...(quiet&&!explicit?{quiet:true}:{}),...(status_text?{status_text}:{}),
      ...(value.state==='exhausted'&&view.error?{error:view.error}:{}),
      ...(extra?{action:'retry' as const,target_member_id:peer.id,ai_action:'Inspect recovery. To try once more use recover_partner action=retry with target_member_id, incident_id and a reason.'}:{}),
      ...(value.recycle?{recycle:this.codexRecycle.summary(peer,value)}:{}),
      ...(visible&&wait?.code==='claude_native_recovery_waiting'?{confirmed_stop:stop??this.stopQuestions.offer(value),
        ...(stop?{ai_action:status_text?.en}:{})}:{})};
  }
  async acceptCodexRecycle(peer:Peer,acceptance:CodexRecycleAcceptance):Promise<string|undefined>{
    if(this.hooks.startupBlocked?.(peer.id))throw new RuntimeRecoveryHold('startup_route_pending','会话正在核对交接记录，暂不回收。');
    if(this.preparing.has(peer.id)||this.restarting.has(peer.id)||this.restartChecks.has(peer.id)||this.retiring.has(peer.id))throw new BridgeError('restart_in_progress','原会话还有一次生命周期操作，暂不回收。');
    const previous=this.services.managedRecovery.get(peer.id);
    let progressResumed=false;
    await this.codexRecycle.advance(peer,acceptance,()=>{progressResumed=true;});
    return this.codexRecycle.acceptanceText(peer,previous,acceptance,progressResumed);
  }
  async nativeSessionState(peer:Peer):Promise<'alive'|'dead'|'unknown'>{
    const all=this.environment.store.endpoints(peer.id).sort((a,b)=>b.seenAt-a.seenAt),active=all.filter(ep=>ep.active),endpoints=active.length?active:all.slice(0,1);if(!endpoints.length)return'dead';
    const states=await Promise.all(endpoints.map(async endpoint=>{
      const native=endpoint.native??endpoint;if(!native.pid||!native.procStart)return'unknown' as const;
      const state=(await probeProcesses([{pid:native.pid,procStart:native.procStart,generationFormat:native.generationFormat}]))[0]??'unknown';
      if(state!=='alive'||peer.host!=='codex')return state;
      if(endpoint.daemon){
        try{const connection=endpoint.configHome?await this.services.daemons.scan(endpoint.configHome,{pid:native.pid,procStart:native.procStart},true):undefined;return connection?connection.threads.some(thread=>thread.id===peer.sessionId)?'alive' as const:'dead' as const:'unknown' as const;}
        catch(error){if(error instanceof BridgeError&&error.code==='daemon_snapshot_changed')return'unknown' as const;throw error;}
      }
      if(endpoint.mode!=='app-server')return state;
      return this.environment.adapters.codex.sessionState?this.environment.adapters.codex.sessionState(peer,endpoint):'unknown' as const;
    }));return states.includes('alive')?'alive':states.every(state=>state==='dead')?'dead':'unknown';
  }
  async assertNoLiveSessionHolder(peer:Peer):Promise<void>{
    const {store}=this.environment;
    if(!peer.sessionId)return;const home=partnerConfigHome(store,peer),homes=[...store.endpoints(peer.id).flatMap(ep=>ep.configHome?[ep.configHome]:[]),...(home?[home]:[])];
    const holders=()=>store.peersForSession(peer.host,peer.sessionId!).filter(other=>other.id!==peer.id&&['root','fork'].includes(other.kind)).flatMap(other=>store.endpoints(other.id).filter(ep=>ep.active&&ep.configHome&&homes.some(home=>sameDirectory(home,ep.configHome!))).map(endpoint=>({peer:other,endpoint})));
    const others=holders(),snapshot=JSON.stringify(others);
    for(const {peer:other} of others)if(await this.nativeSessionState(other)!=='dead')throw new BridgeError('foreground_active','同一配置目录和会话仍由另一成员使用，或其状态待核验，未重复恢复。');

    if(JSON.stringify(holders())!==snapshot)throw new BridgeError('session_changed','核验期间原会话的持有窗口已经改变，请重新选择。');
  }
  private async reconcileClaudeStop(lease:Takeover,probe?:ClaudeHandoffProbe):Promise<ClaudeHandoffResult>{

    const blocked=()=>this.takeoverRestartBlocked(this.environment.store.peer(lease.peerId));
    if(blocked())return'pending';
    const result=await observeClaudeStop(this.environment.home,lease,probe);
    const current=this.services.takeovers.get(lease.peerId);
    return !blocked()&&JSON.stringify(current)===JSON.stringify(lease)?result:'pending';
  }
  resumeClaudeChild(current:Takeover,peer:Peer):void{
    this.settleClaudeChild(current,peer,{foreground:current.foreground},undefined,true);
  }
  private settleClaudeChild(current:Takeover,peer:Peer,exited:{foreground?:Takeover['foreground'];endpoint?:Endpoint},stop?:ClaudeStopVerdict,declared=false):boolean{
    return settleClaudeHandback(this.environment,current,peer,exited.foreground,stop,this.enabled(peer.id),
      (child,adopt)=>this.returnClaudeChild(peer,child,current.handoffId!,current,adopt,declared),declared);
  }
  returnClaudeChild(peer:Peer,child:ClaudeChildRecord,handoffId:string,lease?:Takeover,adopt=true,declared=false):void{
    const {store,home}=this.environment,profiles=this.services.profileCoordination.profiles;
    const target=lease?.claude?.target??claudeHandoffTarget(child,handoffId,true);
    const select=(record:ClaudeChildRecord)=>{
      if(record.sessionId!==child.sessionId||record.phase!==child.phase||record.foreground?.pid!==child.foreground?.pid||
        record.foreground?.startedAt!==child.foreground?.startedAt||record.foreground?.generationFormat!==child.foreground?.generationFormat)
        throw new BridgeError('handoff_changed','Claude 原生交接记录的会话或前台进程已经改变。');

      if(!adopt)return;
      if(store.peer(peer.id).sessionId!==child.sessionId||peer.sessionId!==child.sessionId)throw new BridgeError('session_changed','前台归还记录属于另一个 Claude 会话，未覆盖成员设置。');
      const original=lease?.claude?.foreground;
      const endpoint=original?store.endpoints(peer.id).find(ep=>sameNativeEndpoint(ep,original))??original:store.endpoint(peer.id);
      const profile=endpoint?.nativeProfile;
      const current=profile?.model&&(!lease||profile.observedAt>=lease.startedAt)&&endpoint?.pid===child.foreground?.pid&&endpoint?.procStart===child.foreground?.startedAt?{model:profile.model,...(profile.effortUnverified||profile.runtimeEffort!==undefined||profile.effortOverride!==undefined||profile.effective?.effort!==undefined?{effort:nativeProfileEffort(profile)}:{})}:undefined;
      if(current&&profile?.effortUnverified)store.event('partner.profile.unverified',{peerId:peer.id,sessionId:peer.sessionId,field:'effort',action:'host_default'});
      const before=profiles.intent(peer),membership=store.cooperationFor(peer.id);
      const authority=lease??(membership&&child.foreground?{id:handoffId,peerId:peer.id,pairId:membership.id,membershipId:membership.membershipId,sessionId:child.sessionId,kind:'child' as const,startedAt:profile?.observedAt??child.updatedAt,foreground:{pid:child.foreground.pid,procStart:child.foreground.startedAt}}:undefined);
      if(current&&authority)profiles.adoptObserved(store.peer(peer.id),{...current,...(Object.hasOwn(current,'effort')&&current.effort===undefined?{effort:null}:{})},profile!.observedAt,true,authority);

      const selected=profiles.intent(store.peer(peer.id)),requested=selected&&!selected.reference?selected.requested:{};
      const pending=selected?.status==='pending'&&!selected.submitting;
      return current&&(pending||before&&before.at>profile!.observedAt)?{...current,...requested}:{...requested,...current};
    };
    childHandoff(home,peer.id,'stopped',handoffId,select,target,declared);
  }
  async returnTakeover(peerId:string,leaseId:string,outcome?:TakeoverReturn,hint?:TakeoverReturnHint):Promise<boolean>{
    if(this.hooks.startupBlocked?.(peerId))return false;
    const {store}=this.environment;
    const {takeovers,takeoverPermissions}=this.services,lease=takeovers.get(peerId);
    if(lease?.id!==leaseId)return (await takeovers.inspectArchive(peerId,leaseId,outcome))??!lease;
    if(lease.archivedConflict||this.retiringAdoptedLeases.has(leaseId))return false;
    if(lease.adopted&&!lease.adopted.retirementChecked&&lease.assertedAt===undefined&&store.peer(peerId).host==='codex'&&lease.adopted.endpoint&&
      !permissionWritePending(store,peerId)&&takeoverMembershipMatches(store,lease)&&this.enabled(peerId)&&!store.cooperationFor(peerId)?.paused&&originalHolders(store,lease,store.peer(peerId))){
      const original=lease.adopted.endpoint;
      const references=()=>store.endpoints().filter(ep=>{const peer=store.peer(ep.peerId);return ep.active&&!(ep.mode==='app-server'&&peer.host==='codex'&&peer.kind==='subagent');});
      const guard=()=>{
        if(JSON.stringify(this.services.takeovers.get(peerId))!==JSON.stringify(lease)||permissionWritePending(store,peerId)||!takeoverMembershipMatches(store,lease)||
            !originalHolders(store,lease,store.peer(peerId))||!this.enabled(peerId)||store.cooperationFor(peerId)?.paused||
          references().some(endpoint=>endpoint.address===original.address))
          throw new BridgeError('session_changed','原接管租约、会话或持有者已变化，未释放旧后台。');
      };

      this.retiringAdoptedLeases.add(leaseId);
      try{
        lease.adopted.retirementChecked=true;store.setSetting('takeover:'+peerId,lease);
        const note=await this.environment.adapters.codex.releaseRuntime(references(),original.address,[{...store.peer(peerId),owner:'nxbridge'}],
          {runtimeId:original.runtimeId,guard});
        if(note)store.event('takeover.old_runtime_retained',{peerId,note});
      }catch(error){
        if((error as BridgeError).code!=='session_changed')throw error;
        store.event('takeover.old_runtime_retained',{peerId,note:describeError(error)});
      }finally{this.retiringAdoptedLeases.delete(leaseId);}
    }
    if(lease.claude&&!lease.claude.ready){
      try{
        const stop=await this.reconcileClaudeStop(lease);
        if(stop==='pending'){takeovers.noteWaiting(lease,'stopping');return false;}
        return takeovers.settleUnpublished(lease,()=>this.settleClaudeChild(lease,store.peer(peerId),{},stop));
      }catch(error){
        takeovers.noteWaiting(lease,'settleFailed',error);throw error;
      }
    }
    let follow:Takeover|undefined,released=false;
    const returned=await takeovers.returned(peerId,leaseId,outcome,(current,peer,exited)=>{
      released=peer.host==='codex'&&!!hostingRecord(store,peer)?.released;
      const apply=current.handoffId&&!current.adopted?this.settleClaudeChild(current,peer,exited):
        returnRemoteCustody(store,current,peer,exited.endpoint);
      if(apply&&!takeoverPermissions.blocksControl(peerId)&&exited.foreground)follow=current;
      return !!follow;
    },hint);

    if(typeof outcome==='object'&&takeovers.get(peerId)?.id!==leaseId){
      const archived=await takeovers.inspectArchive(peerId,leaseId,outcome);
      if(archived!==undefined)return archived;
    }
    if(!returned)return false;
    if(lease.agy)return true;
    try{
      if(!follow&&!released)return true;
      const peer=store.peer(peerId);
      if(takeovers.get(peerId)||peer.sessionId!==lease.sessionId||!takeoverMembershipMatches(store,lease)||
        !this.enabled(peerId)||peer.state==='paused'||store.cooperationFor(peerId)?.paused)return true;
      if(released){
        const current=store.endpoint(peerId);
        if(peer.owner!=='user'||!hostingRecord(store,peer)?.released||store.bindings.current(peerId)||
          current&&(!lease.endpoint||!sameNativeEndpoint(current,lease.endpoint)))return true;
        store.transaction(()=>{closeHostedWindow(store,peer);writeHosting(store,peer,{phase:'releasing'});});
        try{await this.services.transfers.release(store.peer(peerId));}catch(error){store.event('hosting.release_pending',{peerId,reason:describeError(error)});}
      }else if(follow&&peer.owner==='nxbridge')await this.services.profileCoordination.returned(peer,follow);
      return true;
    }finally{await takeoverPermissions.synchronize(peerId,true);}
  }
  private notifyClaudeAuto(peer:Peer,value:ClaudeAutoFallback):void{
    const {store}=this.environment;
    if(value.phase!=='ready'||value.notified_phase===value.phase||!resumeCurrent(store,peer,value))return;
    const id=randomUUID();
    if(value.group_kind==='room'){
      const roomId=value.pair_id,sessionId=peer.sessionId;
      if(!sessionId||sessionId!==value.session_id||!value.launch_id)return;
      const alias=roomAlias(store,roomId,peer.id);
      const name=alias===sessionId||alias===value.old_session_id?peer.id:alias;
      const message=`Claude auto mode classifier unavailable for ${name}. nxbridge switched the same member to a Manual copy with history. The ${value.tool} action was denied and did not run. Nothing was replayed. Check progress before sending a new instruction.`;

      for(const member of store.rooms.members(roomId)){
        if(member.peerId===peer.id)continue;
        const recipient=store.peer(member.peerId);
        if(!recipient.sessionId)continue;
        const binding=store.bindings.current(recipient.id),endpoint=effectEndpoint(store,recipient,binding);
        if(endpoint===null)continue;
        this.services.deliveryHealth.enqueue(roomId,recipient.id,{id,message,state:'pending',source:'claude_auto_mode',
          kind:'room:claude_auto_mode:'+peer.id,factKey:value.launch_id,subjectId:peer.id,subjectSession:{id:peer.id,sessionId},
          recipientSessionId:recipient.sessionId,scope:roomNoticeScope(roomId,member.id,recipient,endpoint?.epoch,binding?.epoch),
          tier:3,wake:false,retainUntilReconciled:true});
      }
    }else{
      const pair=store.pairFor(peer.id);if(!pair)return;
      const recipient=store.peer(pair.codex);
      const text=`Claude auto mode classifier unavailable. nxbridge used a Manual copy with history and kept the member and pair. old_session_id=${value.old_session_id}, session_id=${value.session_id}. The ${value.tool} action was denied and did not run. No task or message was replayed. Check progress before sending a new instruction.`;
      this.services.deliveryHealth.enqueue(pair.id,recipient.id,{id,message:'nxbridge runtime notice (not partner task or user approval): '+text,state:'pending',source:'claude_auto_mode',kind:'claude_auto_mode:'+peer.id,factKey:value.old_session_id+':'+value.phase,scope:this.services.runtimeHealth.noticeScope(pair,recipient),wake:true});
    }
    store.setSetting(claudeAutoKey(peer.id),{...value,notice_id:id,notified_phase:value.phase});
  }
  async sweepClaudeAuto(scope?:ReadonlySet<string>):Promise<void>{
    const {store}=this.environment;
    const ids=new Set(store.pairs().filter(p=>!scope||scope.has(p.id)).map(p=>p.claude));
    if(!scope){
      for(const id of store.activeGroupMembers())ids.add(id);
      for(const key of store.settingKeys('claudeResumeCustody'))ids.add(key.slice('claudeResumeCustody:'.length));
    }
    for(const id of ids){
      if(this.hooks.producersPaused())return;
      await this.pumpStage('claude_resume:'+id,async()=>{
        const peer=store.getPeer(id);
        if(peer?.host==='claude')await this.claudeResume.sweep(peer);
      });
    }
  }
  private subscriptionRepair(peer:Peer){
    const {store}=this.environment,membership=store.cooperationFor(peer.id);
    if(peer.owner!=='nxbridge'||!membership)return;
    return {purpose:'repair' as const,authorize:async()=>()=>{
      const route=this.ownedCodexRoute(peer.id);
      if(!route||route.peer.sessionId!==peer.sessionId||!store.membershipMatches(peer.id,membership)
        ||this.hooks.producersPaused()||this.isRestarting(peer.id)||this.restartChecks.get(peer.id)?.held||this.services.takeovers.get(peer.id)||recoveryPaused(route.peer))
        throw new RuntimeRecoveryHold('owned_subscription_waiting','原会话的订阅授权已变化，等待重新核验。');
    }};
  }

  observeCodexRoute(peer:Peer,source:Endpoint,membership=this.environment.store.cooperationFor(peer.id)){
    const {store,adapters,home}=this.environment,id=peer.id;
    const authorized=adapters.codex.nativeControls.observe(id),binding=store.bindings.current(id)?.epoch,lease=this.services.takeovers.get(id)?.id;
    const runtime=()=>peer.owner==='nxbridge'?runtimeFor(home,{endpoint:source.address})?.value:undefined;
    const initial=runtime();
    return (registered=false)=>{
      if(this.hooks.producersPaused()||!authorized())return false;
      const current=store.getPeer(id),member=store.cooperationFor(id),window=store.bindings.current(id);
      if(!current||current.owner!==peer.owner||current.sessionId!==peer.sessionId||!this.enabled(id)||['paused','needsHuman'].includes(current.state)
        ||member?.paused||member?.kind!==membership?.kind||member?.id!==membership?.id||member?.membershipId!==membership?.membershipId
        ||window?.transitioning||window?.epoch!==binding||lease!==this.services.takeovers.get(id)?.id||this.retiring.has(id)
        ||store.setting('managedSessionConflict:'+id))return false;
      const active=effectEndpoint(store,current,window);
      if(active===null)return false;
      const endpoint=active??(!source.active?store.endpoints(id).filter(ep=>ep.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0]:undefined);
      if(!endpoint)return false;
      const live=runtime();
      if(live?.id!==initial?.id||live?.pid!==initial?.pid||live?.procStart!==initial?.procStart||live?.peerId!==initial?.peerId||live?.sessionId!==initial?.sessionId)return false;
      if(sameNativeEndpoint(source,endpoint))return true;
      if(!registered||!live||live.peerId!==id||endpoint.runtimeId!==live.id||source.runtimeId&&source.runtimeId!==live.id)return false;
      const native=endpoint.native??endpoint;
      return endpoint.epoch===source.address&&endpoint.address===source.address&&endpoint.mode==='app-server'&&!endpoint.daemon&&!endpoint.pendingContext
        &&source.bindingEpoch===endpoint.bindingEpoch&&native.pid===live.pid&&native.procStart===live.procStart;
    };
  }
  async repairExistingCodexSubscription(peer:Peer,stillCurrent?:(registered?:boolean)=>boolean):Promise<void|typeof SKIPPED>{
    const {store,adapters}=this.environment,pair=store.pairFor(peer.id),membership=store.cooperationFor(peer.id);
    if(peer.host!=='codex'||peer.owner!=='nxbridge'||!peer.sessionId||!membership||this.preparing.has(peer.id)||this.codexRecycle.fenced(peer.id))return;
    const active=effectEndpoint(store,peer,store.bindings.current(peer.id));
    if(active===null)return SKIPPED;
    const endpoint=active??store.endpoints(peer.id).filter(ep=>ep.mode==='app-server'&&!ep.daemon&&!ep.pendingContext).sort((a,b)=>b.seenAt-a.seenAt)[0];
    if(!endpoint||endpoint.mode!=='app-server'||endpoint.daemon||endpoint.pendingContext)return;

    if(adapters.codex.hasSubscription(peer,endpoint)&&(!stillCurrent||!['offline','unknown'].includes(peer.state))){
      if(this.subscriptionHolds.delete(peer.id))store.deliveryChanged(peer.id);
      return;
    }
    const lease=this.services.takeovers.get(peer.id),previous=this.subscriptionHolds.get(peer.id);
    if(lease&&previous?.leaseId===lease.id&&previous.retryAt>Date.now())return SKIPPED;
    const ownsRoute=stillCurrent??this.observeCodexRoute(peer,endpoint,membership);
    const watch=lease&&this.services.identities.watch(peer,endpoint);
    const guard=()=>{
      const current=store.peer(peer.id),room=store.cooperationFor(peer.id);
      if(!this.services.takeovers.allowsCodexSubscription(current,endpoint))throw new RuntimeRecoveryHold('takeover_unverified',codexDeliveryHoldText('takeover_unverified').status);
      if(this.hooks.producersPaused()||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||!store.membershipMatches(peer.id,membership)||room?.paused
        ||!this.enabled(peer.id)||pair&&!this.enabled(pair.claude)||this.retiring.has(peer.id)||this.restarting.has(peer.id)
        ||store.setting('managedSessionConflict:'+peer.id)||store.bindings.current(peer.id)?.transitioning||hostingRecord(store,current)?.released||this.codexRecycle.fenced(peer.id))
        throw new RuntimeRecoveryHold('owned_subscription_waiting','核对原订阅期间会话或归属已改变，等待重新核验。');
    };
    this.restoringMembers.add(peer.id);
    try{
      guard();

      const beforeColdResume=!lease&&(stillCurrent||this.hooks.startupBlocked?.(peer.id))?
        ()=>this.hooks.beforeStartupResume?.(peer):undefined;
      await adapters.codex.attach(peer,endpoint,{prepare:guard,beforeColdResume,subscribeLoaded:lease?
        {purpose:'takeover',authorize:()=>this.services.takeovers.codexSubscriptionGuard(peer,endpoint)}:this.subscriptionRepair(peer)});
      if(!ownsRoute(true))return SKIPPED;
      guard();
      this.subscriptionHolds.delete(peer.id);
      store.deliveryChanged(peer.id);
    }catch(error){
      if(!ownsRoute()||handoffRefused(error))return SKIPPED;
      if(error instanceof RuntimeRecoveryHold&&error.code==='owned_subscription_idle'){
        if(stillCurrent)throw error;
        return SKIPPED;
      }
      const current=this.services.takeovers.get(peer.id);

      if(current&&error instanceof BridgeError){
        watch?.(error);
        const code=error.code==='takeover_unverified'?'takeover_unverified':'owned_subscription_waiting';
        const reason=describeError(error).slice(0,1200);
        this.subscriptionHolds.set(peer.id,{leaseId:current.id,code,reason,retryAt:Date.now()+5000});
        if(previous?.leaseId!==current.id||previous.code!==code||previous.reason!==reason)store.deliveryChanged(peer.id);
        if(previous?.leaseId!==current.id||previous.code!==code)store.event('codex.subscription.held',{peerId:peer.id,leaseId:current.id,code,reason});
        return SKIPPED;
      }
      this.codexRecycle.noteHold(peer,error);
      if(error instanceof RuntimeRecoveryHold&&error.code==='owned_subscription_waiting'){
        this.delayRetry(peer.id,30000,endpoint);return SKIPPED;
      }
      throw error;
    }
    finally{this.restoringMembers.delete(peer.id);}
  }


  private async reconcileClaudeWait(peer:Peer,membership:CooperationMembership):Promise<void>{
    const {store,adapters}=this.environment,id=peer.id,now=Date.now();
    if((this.claudeWaitChecks.get(id)??0)>now)return;
    const current=()=>{
      const member=store.getPeer(id);
      if(!member?.sessionId||member.owner!=='nxbridge'||member.state!=='needsHuman'||member.stateSince!==peer.stateSince||
        member.sessionId!==peer.sessionId||!store.membershipMatches(id,membership)||store.cooperationFor(id)?.paused||
        !this.enabled(id)||this.hooks.producersPaused()||this.hooks.stopped()||this.isPreparing(id)||this.isRestarting(id)||
        this.isRetiring(id)||this.services.takeovers.get(id)||store.setting('managedSessionConflict:'+id))return;
      const ep=currentMemberEndpoint(store,member),health=ep?.nativeHealth;
      if(ep?.mode!=='claude-inbox'||ep.pendingContext||!ep.pid||!ep.procStart||ep.managedSessionId!==member.sessionId||
        health&&(!['ready','failed'].includes(health.state)||health.humanRequests?.length||health.tools.length)||
        store.questions(true).some(q=>q.to===id||q.from===id))return;
      const source=this.claudeOwnedGeneration(member,ep);
      if(source?.kind!=='native'||!source.proof.handle)return;
      return{ep,proof:source.proof};
    };
    const before=current();if(!before)return;
    this.claudeWaitChecks.set(id,now+30000);
    try{
      if(!await adapters.claude.nativeInboxIdle(peer,before.ep,before.proof))return;
      store.transaction(()=>{
        const live=current();
        if(!live||live.proof.id!==before.proof.id||live.proof.handle!==before.proof.handle||
          !matchesModSource(this.modGeneration(peer,before.ep),live.ep))return;
        assertClaudeUnwatched(live.proof.configHome,peer.sessionId!,{pid:live.ep.pid!,procStart:live.ep.procStart!});
        store.updatePeer(id,{state:'ready'});
      });
    }catch(error){
      if(error instanceof BridgeError&&['session_changed','claude_attachment_unverified'].includes(error.code))return;
      throw error;
    }
  }
  private pairedCreationClaims(id:string,sourceId:string){
    const pending=implicitPartnerWork(this.environment.store,sourceId);
    return{implicit:pending?.awaitingIdentity&&pending.reservation.peerId===id?pending.reservation:undefined,
      replacements:this.services.deletedSessions.pendingCreations(id)};
  }

  private pairedSubmission(id:string,sourceId:string){
    const claims=this.pairedCreationClaims(id,sourceId);

    const runtime=managedRuntimes(this.environment.home).find(({value})=>value.peerId===id&&
      (value.unregisteredCreation||value.sessionId||value.id===claims.implicit?.creationRuntimeId))?.value;
    if(runtime||claims.implicit||claims.replacements.length)return{runtime,claims};
  }


  private async patrolCodexCreation(peer:Peer,membership:CooperationMembership,sourceId:string):Promise<void>{
    const {store,home}=this.environment,id=peer.id,now=Date.now();
    if(this.isPreparing(id)||(this.recoveryAt.get(id)??0)>now||peer.launchFailure?.unsubmittedPairId===membership.id)return;
    const source=store.peer(sourceId);
    const current=()=>{
      const target=store.getPeer(id),pair=store.pairFor(id);
      return !!target&&target.owner==='nxbridge'&&!target.sessionId&&!recoveryPaused(target)&&!!pair&&!pair.paused&&
        store.membershipMatches(id,membership)&&partnerOf(pair,id)===sourceId&&store.getPeer(sourceId)?.sessionId===source.sessionId&&
        this.enabled(sourceId)&&this.enabled(id)&&!this.hooks.stopped()&&!this.hooks.producersPaused()&&!this.hooks.startupBlocked?.(id)&&
        !this.isRetiring(id)&&!this.isRestarting(id)&&!this.isRestartChecking(id)&&!store.activeEndpoints(id).length&&!store.bindings.current(id)&&
        !this.services.takeovers.get(id)&&!store.setting('managedSessionConflict:'+id)&&!hostingRecord(store,target)?.released;
    };
    if(!current())return;
    const ticket=this.pairedSubmission(id,sourceId);
    if(ticket){
      const {runtime,claims}=ticket,due=runtime?runtime.createdAt+300_000:now;
      this.recoveryAt.set(id,due>now?Math.min(due,now+30_000):now+RETIREMENT_RECHECK_MS);
      const stamp=JSON.stringify(claims),sameClaims=()=>JSON.stringify(this.pairedCreationClaims(id,sourceId))===stamp;
      const guard=()=>{
        if(!current()||this.preparing.has(id)||store.peer(id).launchFailure?.at!==peer.launchFailure?.at||!sameClaims())
          throw new BridgeError('retirement_authority_changed','原配对或启动预约已改变。');
      };
      if(claims.implicit&&claims.implicit.sessionId!==source.sessionId||
        claims.replacements.some(claim=>claim.sourceId!==sourceId||claim.sessionId!==source.sessionId))return;
      try{
        await this.reconcileUnregisteredCreation(peer,'continue',guard,{runtime,containerId:claims.implicit?.creationRuntimeId});
      }catch(error){
        if(error instanceof RuntimeRecoveryHold){
          if(!handoffRefused(error)&&!peer.launchFailure&&current()&&!this.isPreparing(id)&&!store.peer(id).launchFailure&&sameClaims()&&
            (runtime?sameCreationRuntime(runtime,runtimeFor(home,{id:runtime.id})?.value):!runtimeFor(home,{peerId:id})))
            store.updatePeer(id,{state:'offline',launchFailure:{at:Date.now(),code:error.code,message:error.message}});
          return;
        }
        if(error instanceof BridgeError&&['retirement_authority_changed','runtime_changed','runtime_release_pending'].includes(error.code))return;
        throw error;
      }
      this.recoveryAt.delete(id);
    }else if(peer.launchFailure){

      this.recoveryAt.set(id,now+RETIREMENT_RECHECK_MS);
      return;
    }
    const pairPatrol=()=>current()&&!store.peer(id).launchFailure&&this.hooks.queuedDelivery(id);
    if(!this.isPreparing(id)&&pairPatrol())await this.prepare(store.peer(id),{pairPatrol});
  }

  private async recoverPairedPeer(id:string,hasPending:boolean,membership:CooperationMembership|undefined):Promise<void|typeof SKIPPED>{
    const {store}=this.environment;
    let peer=store.getPeer(id);
    const pair=store.pairFor(id);
    if(this.hooks.stopped()||!peer)return;
    this.stopQuestions.patrol(id);
    if(peer.host==='claude'){

      const stop=this.pendingClaudeStop(id),launch=this.pendingClaudeLaunch(id);
      const detached=(stop||launch)&&!this.ownedModRefresh(peer);
      const ledger=store.setting('modDetached:'+id);
      if(detached&&!detachedModConflict(store,id)){
        if(stop&&!stop.detached&&stop.stopActuator?.kind!=='child'&&peer.owner==='nxbridge'&&peer.sessionId===stop.sessionId){
          await this.reconcileDetachedClaudeStop(peer);
          if(!this.pendingClaudeStop(id)||!membership||store.claudeRetirement(id)?.detachedMod)return;
        }
        if(launch&&!launch.detached&&peer.owner==='nxbridge'&&peer.sessionId===launch.sessionId){
          await this.reconcileModLaunch(peer);
          if(!this.pendingClaudeLaunch(id))return;
        }
      }
      if(detached||ledger){
        if(this.hooks.stopped()||!store.membershipMatches(id,membership))return;
        const latest=store.getPeer(id);
        if(!latest||await this.detachedMod.patrol(latest,true)||detached||!store.membershipMatches(id,membership))return;
        peer=store.getPeer(id);
        if(!peer||this.hooks.stopped()||this.hooks.producersPaused())return;
      }
    }
    if(this.pendingClaudeLaunch(id)){await this.reconcileModLaunch(peer);return;}
    if(this.unprovenModResume(peer)){await this.reconcileUnprovenModResume(peer);return;}
    if(peer.host==='claude'&&peer.owner==='nxbridge'){
      const refresh=this.ownedModRefresh(peer);
      if(this.modRefreshPreflights.has(id)){
        if(refresh?.committed)return;
      }else if(!refresh?.committed&&currentMemberEndpoint(store,peer)){

        const work=this.pumpStage('claude_mod_refresh:'+id,()=>this.advanceOwnedModRefresh(peer))
          .finally(()=>{if(this.modRefreshPreflights.get(id)===work)this.modRefreshPreflights.delete(id);});
        this.modRefreshPreflights.set(id,work);
      }else if(await this.advanceOwnedModRefresh(peer))return;
    }
    if(claudeAutoHolds(store,peer)||this.blockUnresolvedNativeLaunch(peer))return;
    if(membership?.kind==='room'){
      const formation=formationActivation(store,id,membership);
      if(process.platform==='linux'&&peer.host==='claude'&&peer.owner==='nxbridge'&&!store.endpoint(id)&&
        await this.reconcileRoomWorker(peer,membership,formation))return;
      if(formation)return;
    }
    if(peer.state!=='needsHuman'&&this.claudeWaitChecks.size)this.claudeWaitChecks.delete(id);
    if(membership?.kind==='room'&&peer.host==='claude'){

      if(peer.state==='offline'&&peer.sessionId&&this.claudeRestartAuthority(peer,membership)&&!this.isRestarting(id)){
        const incident=this.services.managedRecovery.get(id);

        if(['claude_native_recovery_waiting','claude_native_retirement_waiting','claude_child_pending','claude_mode_pending'].includes(incident?.preconditionCode??'')||
          incident?.claudeStop==='submitted'&&incident.state!=='closed'&&incident.host==='claude'&&incident.sessionId===peer.sessionId){
          await this.recover(peer);return;
        }
      }
      if(!this.ownedClaudeLaunchReady(peer)&&!this.isPreparing(id)&&peer.sessionId&&currentMemberEndpoint(store,peer)){
        try{await this.verifyOwnedClaudeLaunch(id,false);}
        catch(error){
          if(!(error instanceof BridgeError)||!['claude_start_pending','claude_bypass_disabled','claude_inbound_restricted','claude_policy_unverified','session_changed'].includes(error.code))throw error;
          return;
        }
      }
      if(peer.state==='needsHuman')await this.reconcileClaudeWait(peer,membership);
      else await this.checkRoomClaudeInbox(peer,membership);
      return;
    }
    if(membership&&peer.host==='claude'&&peer.owner==='nxbridge'&&peer.state==='needsHuman')
      return this.reconcileClaudeWait(peer,membership);

    if(peer.host==='codex'&&this.codexRecycle.fenced(id)){
      this.codexRecycle.reconcileAuthority(peer);
      if(await this.codexRecycle.reconcileDetached(peer))return;
      if(this.isPreparing(id)||this.isRestartChecking(id)||this.otherRestartActive(id)||this.retiring.has(id)||
        !membership||membership.paused||!this.enabled(id)||this.hooks.startupBlocked?.(id)||recoveryPaused(peer)||this.services.takeovers.get(id))return;
      await this.codexRecycle.advance(peer);
      return;
    }
    if(!membership||membership.paused||peer.host==='agy'||membership.kind==='room'&&(peer.host!=='codex'||!peer.sessionId)||!this.enabled(id)||claudeAutoHolds(store,peer)||this.retiring.has(id)||this.isRestarting(id)
      ||store.setting('managedSessionConflict:'+id)||hostingRecord(store,peer)?.released||recoveryPaused(peer)){
      if(peer.host==='codex')this.codexRecycle.reconcileAuthority(peer);
      return;
    }
    if(this.services.takeovers.get(id)){
      if(peer.host==='codex'){this.codexRecycle.reconcileAuthority(peer);return this.repairExistingCodexSubscription(peer);}
      return;
    }
    if(this.hooks.startupBlocked?.(id))return this.repairExistingCodexSubscription(peer);
    if(peer.state==='ready'&&pair)this.services.deliveryHealth.promoteIdleNotices(pair.id,id);
    if(peer.host==='codex'){
      if(peer.owner==='nxbridge'&&!this.preparing.has(id)){
        if(await this.codexRecycle.advance(peer))return;
      }else this.codexRecycle.reconcileAuthority(peer);
    }

    const child=process.platform==='linux'&&peer.host==='claude'?claudeChild(this.environment.home,id):undefined;
    if(peer.owner==='nxbridge'&&child&&['handoff','user'].includes(child.phase))return;
    if(peer.owner==='nxbridge')this.transportMigrations.reconcile(id);

    for(const endpoint of store.endpoints(id))if(endpoint.active&&!endpoint.daemon&&!endpoint.pendingContext&&endpoint.pid&&!liveProcess(endpoint.pid))this.deactivateExitedEndpoint(peer,endpoint);
    const endpoint=effectEndpoint(store,peer,store.bindings.current(id));
    if(endpoint===null||endpoint?.pendingContext)return;
    let restore:(()=>Promise<unknown>)|undefined;
    if(peer.owner==='nxbridge'){
      const health=this.services.runtimeHealth,recovery=this.services.managedRecovery;
      const incident=recovery.get(id),stability=endpoint&&incident?recovery.stabilityProbe(peer,membership,endpoint,incident):undefined;
      const failedProbe=endpoint&&health.runtimeProbeDue(peer,endpoint);
      const needsProbe=endpoint&&(peer.host!=='codex'||endpoint.mode!=='app-server'||endpoint.daemon
        ||hasCodexSocketPath(endpoint.address)||!['ready','busy'].includes(peer.state)||failedProbe
        ||!!stability);

      const availability=needsProbe?await health.probeRuntime(peer,!!failedProbe):undefined;
      if(this.hooks.stopped()||this.hooks.producersPaused()||this.pendingClaudeStop(id)||this.pendingClaudeLaunch(id))return;
      if(availability?.deliveryIssue==='claude_inbox_missing'){
        stability?.(false);
        await this.repairClaudeInbox(peer,endpoint!);return;
      }
      if(availability?.deliveryIssue==='codex_socket_target_missing'){
        stability?.(false);
        await this.restartCodexTransport(peer,endpoint!);return;
      }
      if(endpoint&&peer.sessionId){
        const migration=this.observeTransport(peer,endpoint);
        if(migration&&this.transportMigrations.due(migration)){
          if(peer.host==='claude')await this.repairClaudeInbox(peer,endpoint,undefined,migration);
          else await this.restartCodexTransport(peer,endpoint,migration);
          return;
        }
      }
      const ownedRoute=this.ownedCodexRoute(id);
      const restartPending=ownedRoute&&peer.sessionId&&codexRestartPending(this.environment.home,id,peer.sessionId);
      if(ownedRoute&&this.environment.adapters.codex.hasSubscription(peer,ownedRoute.endpoint)
        &&(restartPending||this.hooks.codexHookHold?.(id)==='restart_incomplete'||peer.pauseReason==='restart_incomplete')){
        this.restoringMembers.add(id);
        try{
          const source=ownedRoute.endpoint,native=source.native??source;
          if(restartPending&&pendingCodexRestartSource(this.environment.home,id,peer.sessionId!,{runtimeId:source.runtimeId,pid:native.pid,procStart:native.procStart,configHome:source.configHome})){
            if(!(await this.environment.adapters.codex.hookRestartReadiness(peer,source)).ready)return;
            await this.hooks.restartCodexTransport(peer,source,{beforeStop:()=>this.requireEnabled(store.peer(id))});
          }else await this.recover(peer);
        }finally{this.restoringMembers.delete(id);}
        return;
      }

      if(peer.host==='codex'&&(this.hooks.restoringRoute?.(id)||ownedRoute&&this.retryPending(id)&&identityHold(store,ownedRoute.peer,ownedRoute.endpoint)))return;
      if(ownedRoute&&!restartPending&&this.hooks.codexHookHold?.(id)!=='restart_incomplete'&&peer.pauseReason!=='restart_incomplete'){
        const startup=this.hooks.restoreStartupRoute?.(ownedRoute.peer,ownedRoute.endpoint);
        if(startup)return startup;
      }
      const reconciliation=ownedRoute&&this.environment.adapters.codex.reconcileOwnedRoute?.(ownedRoute,()=>this.recover(ownedRoute.peer));
      if(reconciliation){
        this.restoringMembers.add(id);
        try{await reconciliation;}finally{this.restoringMembers.delete(id);}
        return;
      }

      if(!claudeChildLaunchCause(child)){
        if(!endpoint)recovery.ready(id,false);
        else if(availability)stability?.(availability.state==='reachable');
      }
      if(!peer.sessionId){
        if(peer.host==='codex'&&pair){
          if((hasPending||peer.launchFailure)&&!endpoint)restore=()=>this.patrolCodexCreation(peer,membership,partnerOf(pair,id));
        }else if(hasPending&&!peer.launchFailure)restore=()=>this.prepare(peer);
        else if(peer.host==='claude'&&pair&&!this.isPreparing(id)&&
          (this.recoveryAt.get(id)??0)<=Date.now()&&this.enabled(partnerOf(pair,id))){

          const now=Date.now(),policy=store.setting<OwnedClaudePolicy>('ownedClaudePolicy:'+id);
          this.recoveryAt.set(id,now+30_000);
          if(!peer.launchFailure&&!policy?.creationRuntimeId)return;
          const binding=nativeOwnership(this.environment.home,id,{includePreviousBoot:true});
          if(binding&&!binding.releasedToUser){
            const due=(binding.submission?.submittedAt??binding.createdAt)+300_000;
            this.recoveryAt.set(id,due>now?Math.min(due,now+30_000):now+600_000);
            if(!nativeCreationAbsent(binding)){
              try{await this.reconcileUnregisteredCreation(peer,'continue');}
              catch(error){if(error instanceof RuntimeRecoveryHold)return;throw error;}
              const adopted=store.peer(id);
              if(adopted.sessionId)restore=()=>this.prepare(adopted);
            }else if(hasPending&&!nativeCreationHold(binding))restore=()=>this.prepare(peer);
          }else if(!binding&&child?.launchId&&policy?.creationRuntimeId===child.launchId){
            try{await this.reconcileUnregisteredCreation(peer,'continue');}
            catch(error){if(error instanceof RuntimeRecoveryHold)return;throw error;}
            const adopted=store.peer(id);
            if(adopted.sessionId||hasPending&&!adopted.launchFailure)restore=()=>this.prepare(adopted);
          }else if(!binding&&hasPending&&peer.launchFailure?.code==='claude_mode_pending'&&!policy?.creationRuntimeId)restore=()=>this.prepare(peer);
        }
      }
      else if(!endpoint||peer.state==='offline')restore=()=>this.recover(peer);
    }else if(peer.host==='codex'&&peer.sessionId&&!endpoint)restore=()=>this.recover(peer);
    if(restore){this.restoringMembers.add(id);try{await restore();}finally{this.restoringMembers.delete(id);}}
  }


  private workerRecoveryAuthority(peer:Peer,scope:CooperationMembership,incident:ManagedIncident){
    const {store,adapters,home}=this.environment,id=peer.id,attempt=incident.attempts.at(-1);
    const observed=adapters.claude.nativeControls.observe(id);
    return (expected:ClaudeChildRecord)=>{
      const current=this.services.managedRecovery.get(id),last=current?.attempts.at(-1);
      return observed()&&!!expected.launchId&&expected.sessionId===peer.sessionId&&
        !!current&&current.id===incident.id&&current.sessionId===peer.sessionId&&currentRecoveryScope(current,scope)&&
        current.preconditionCode!=='claude_release_unresolved'&&recoveryAttemptUnsettled(current)&&
        last?.id===attempt?.id&&last?.workerLaunchId===expected.launchId&&
        this.claudeRestartAuthority(peer,scope)&&!store.endpoint(id)&&!store.bindings.current(id)?.transitioning&&
        !nativeOwnership(home,id,{includePreviousBoot:true});
    };
  }

  private async reconcileRoomWorker(peer:Peer,room:CooperationMembership,formation?:FormationActivation):Promise<boolean>{
    const {home,store}=this.environment,id=peer.id,engine=this.services.managedRecovery;
    const pending=formation?.kind==='new'&&formation.state==='submitted'&&!peer.sessionId;
    const incident=pending?undefined:engine.get(id);
    const launchId=pending?formation.creationRuntimeId:incident?.attempts.at(-1)?.workerLaunchId;
    if(!launchId||this.isPreparing(id)||this.isRestarting(id)||this.isRestartChecking(id))return false;
    const child=claudeChild(home,id);
    if(!child||child.launchId!==launchId)return false;
    const recovery=incident&&this.workerRecoveryAuthority(peer,room,incident);
    const observed=pending&&this.environment.adapters.claude.nativeControls.observe(id);
    const current=(expected:ClaudeChildRecord)=>{
      if(this.isPreparing(id)||this.isRestarting(id)||this.isRestartChecking(id))return false;
      if(recovery)return recovery(expected);
      if(!pending||!observed||!observed()||store.endpoint(id)||!this.claudeRestartAuthority(peer,room)||
        nativeOwnership(home,id,{includePreviousBoot:true}))return false;
      const latest=formationActivation(store,id,room);
      if(latest?.state!=='submitted'||latest.creationRuntimeId!==expected.launchId)return false;
      verifyFormationActivationTarget(store,id,formation);
      verifyFormationActivationOrigin(store,this.environment.config,formation);
      return true;
    };
    const failed=child.phase==='starting'?await reconcileClaudeChildStart(home,child,current,current):child;
    if(failed?.phase!=='failed'||!failed.hostUnsubmitted||failed.workerStart||failed.native||failed.wrapper||!current(failed))return false;
    if(pending){
      await this.reconcileUnregisteredCreation(peer,'continue',()=>{
        verifyFormationActivationTarget(store,id,formation);
        verifyFormationActivationOrigin(store,this.environment.config,formation);
      });
    }else{
      const observed=this.recoveryIncident(peer,room);
      if(observed.attempts.at(-1)?.workerLaunchId===failed.launchId)engine.absent(observed);
    }
    return true;
  }

  private blockUnresolvedNativeLaunch(peer:Peer):boolean{
    const {store,home}=this.environment,pair=store.cooperationFor(peer.id);
    if(peer.host!=='claude'||peer.owner!=='nxbridge'||!peer.sessionId||this.preparing.has(peer.id)||this.releases.has(peer.id))return false;
    const prior=this.services.managedRecovery.get(peer.id);
    if(!pair&&!prior?.detached)return false;
    if(!prior&&peer.launchFailure?.code!=='claude_start_pending')return false;
    const binding=nativeOwnership(home,peer.id,{includePreviousBoot:true});
    if(binding&&priorBootIntent(binding)){
      if(binding.sessionId===peer.sessionId&&prior?.preconditionCode==='claude_release_unresolved'){
        if(!this.services.managedRecovery.retireNativeIntent(prior,binding))return true;
        this.recoveryAt.delete(peer.id);
        if(peer.launchFailure?.code==='claude_release_unresolved')
          store.updatePeer(peer.id,{launchFailure:undefined,...(peer.state==='unknown'?{state:'offline' as const}:{})});
      }
      return false;
    }

    if(!pair||binding?.phase!=='intent'||binding.handle||binding.native||nativeResumeUnsubmitted(binding)||binding.sessionId!==peer.sessionId||Date.now()-binding.createdAt<30000)return false;
    if(prior&&prior.state!=='closed'&&currentRecoveryScope(prior,pair)&&prior.sessionId===peer.sessionId&&prior.preconditionCode==='claude_release_unresolved'){
      if(peer.state==='ready')store.updatePeer(peer.id,{state:'unknown'});
      return true;
    }
    const incident=this.recoveryIncident(peer),message=CLAUDE_UNRESOLVED_LAUNCH_NOTICE;
    this.services.managedRecovery.blocked(incident,new DeliveryError('claude_release_unresolved',message,true),undefined,binding.id);
    store.updatePeer(peer.id,{state:'unknown',launchFailure:{at:Date.now(),code:'claude_release_unresolved',message}});
    this.publishRecovery(incident,store.peer(peer.id),'recovery held: '+message);
    return true;
  }

  private observeTransport(peer:Peer,endpoint:Endpoint):TransportMigration|undefined{
    const {home,store}=this.environment,paths=ownedTransportPaths(home,peer,endpoint,()=>({
      child:peer.host==='claude'?claudeChild(home,peer.id):undefined,
      runtime:peer.host==='codex'?runtimeFor(home,{endpoint:endpoint.address})?.value:undefined,
      owners:ownedProcesses(home).records,
    }));
    return this.transportMigrations.observe(peer,store.cooperationFor(peer.id)?.id??'',endpoint,paths);
  }
  transportStatus(peer:Peer):unknown{
    const migration=this.transportMigrations.current(peer);
    const endpoint=this.environment.store.endpoint(peer.id);
    let limitation:unknown;
    if(process.platform==='darwin'&&peer.host==='codex'&&endpoint?.address.startsWith('unix://')){
      try{limitation={code:'native_fixed_directory',path:codexSocketAlias(endpoint.address.slice(7)),reason:'Codex 原生保护 socket 固定在系统临时目录；当前接口不能迁到持久目录。路径丢失后只在核验安全空闲和原连接后恢复同一会话。'};}catch{}
    }
    return migration||limitation?{...(migration?{id:migration.id,state:migration.state,source:migration.source,paths:migration.paths,attempts:migration.attempts,max_attempts:1,code:migration.code,reason:migration.reason,next_at:migration.nextAt,replacement:migration.replacement}:{}),...(limitation?{limitation}:{})}:undefined;
  }
  private async restartCodexTransport(peer:Peer,endpoint:Endpoint,migration?:TransportMigration,extraReason?:PartnerRetry):Promise<void>{
    if(this.hooks.startupBlocked?.(peer.id))return;
    const {store}=this.environment,pair=store.pairFor(peer.id),membership=store.cooperationFor(peer.id);
    if(!membership||membership.paused||peer.owner!=='nxbridge'||!peer.sessionId||this.restarting.has(peer.id)||this.retiring.has(peer.id)||this.services.takeovers.get(peer.id))return;
    const engine=this.services.managedRecovery,incident=migration?undefined:this.recoveryIncident(peer);
    if(!migration&&!extraReason&&!engine.due(incident!))return;
    const hold=(code:string,message:string)=>{
      if(migration)this.transportMigrations.hold(migration,code,message);
      else{engine.blocked(incident!,new BridgeError(code,message));this.publishRecovery(incident!,peer,message);}
    };
    if(peer.state!=='ready'){hold('session_busy','原会话仍在工作，等待安全空闲后处理连接。');return;}
    if(store.restartUnsettled(peer.id)||store.questions(true).some(question=>question.from===peer.id||question.to===peer.id)){hold('delivery_unsettled','原会话还有问题或未结算的消息，未自动停止。');return;}
    const runtime=runtimeFor(this.environment.home,{endpoint:endpoint.address})?.value;
    if(runtime?.kind!=='owned'||runtime.peerId!==peer.id||endpoint.daemon){hold('owner_unverified','该原生连接没有独立的 nxbridge 启动归属，未停止共享后台或用户窗口。');return;}
    const custody=()=>{
      const current=store.peer(peer.id);
      if(this.hooks.stopped()||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||!store.membershipMatches(peer.id,membership)||store.cooperationFor(peer.id)?.paused||!this.enabled(peer.id)||pair&&!this.enabled(pair.claude)||this.services.takeovers.get(peer.id)||this.retiring.has(peer.id)||store.setting('managedSessionConflict:'+peer.id))throw new BridgeError('session_changed','连接处理期间原会话、房间或归属已改变，未继续启动。');
    };
    const beforeStop=()=>{
      custody();const current=store.peer(peer.id),ep=store.endpoint(peer.id);
      if(!ep||ep.epoch!==endpoint.epoch||current.state!=='ready'||store.restartUnsettled(peer.id)||store.questions(true).some(question=>question.from===peer.id||question.to===peer.id))throw new BridgeError('session_busy','原会话在停止前开始工作或连接已改变，已保留原进程。');
    };
    this.restoringMembers.add(peer.id);
    try{
      await this.hooks.restartCodexTransport(peer,endpoint,{
        lostSocketRecovery:!migration,
        beforeStop,
        claimStop:()=>{

          beforeStop();
          if(migration)this.transportMigrations.claim(migration,store.peer(peer.id),store.endpoint(peer.id)!,membership.id);else this.claimRecovery(incident!,extraReason);
        },
        beforeLaunch:async()=>{
          custody();await this.assertNoLiveSessionHolder(peer);custody();
          if(migration){this.transportMigrations.launching(migration);this.transportMigrations.launchGuard(migration);}
          else if(engine.get(peer.id)?.state!=='recovering')throw new BridgeError('incident_changed','原连接恢复预约已改变，未重复启动。');
        },
      });
      const replacement=store.endpoint(peer.id);
      if(migration){if(replacement)this.observeTransport(store.peer(peer.id),replacement);}
      else{engine.settled(incident!);this.publishRecovery(incident!,store.peer(peer.id),'restored same Codex session at verified idle; uncertain messages were not replayed');}
    }catch(error){
      if(handoffRefused(error))return;
      if(migration)this.transportMigrations.failed(migration,error);
      else{
        if(recoveryAttemptUnsettled(incident!)&&(recoveryResultUncertain(error)||(error as BridgeError).code==='restart_incomplete'))engine.settled(incident!,error,true);
        else if(!['recovery_exhausted','recovery_rate_limited','recovery_uncertain','recovery_not_exhausted'].includes((error as BridgeError).code))engine.blocked(incident!,error);
        this.publishRecovery(incident!,store.peer(peer.id),'Codex socket recovery held: '+describeError(error));
      }
    }finally{this.restoringMembers.delete(peer.id);}
  }

  private inboxMissing(address:string):boolean{
    try{lstatSync(address);return false;}catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT';}
  }


  private async checkRoomClaudeInbox(peer:Peer,room:CooperationMembership):Promise<void>{
    if(!peer.sessionId||peer.owner!=='nxbridge'||room.paused)return;
    const {store}=this.environment,endpoint=currentMemberEndpoint(store,peer);
    const {managedRecovery,runtimeHealth}=this.services;
    if(endpoint?.mode!=='claude-inbox'||!endpoint.address){managedRecovery.ready(peer.id,false);return;}
    const incident=managedRecovery.get(peer.id);

    const tracking=incident&&managedRecovery.stabilityProbe(peer,room,endpoint,incident);
    if(!tracking&&(process.platform==='win32'||!this.inboxMissing(endpoint.address)))return;
    const currentRoute=()=>this.claudeRestartAuthority(peer,room)&&!this.isPreparing(peer.id)&&!this.isRestarting(peer.id);
    if(!currentRoute())return;
    const availability=await runtimeHealth.probeRuntime(peer,true);
    if(!currentRoute())return;
    const live=currentMemberEndpoint(store,store.peer(peer.id)),current=managedRecovery.get(peer.id);
    if(live?.epoch!==endpoint.epoch||live.deliveryRevision!==endpoint.deliveryRevision||live.address!==endpoint.address||live.pid!==endpoint.pid||live.procStart!==endpoint.procStart||
      current?.id!==incident?.id||current?.state!==incident?.state||current?.preconditionCode!==incident?.preconditionCode||
      current?.attempts.at(-1)?.id!==incident?.attempts.at(-1)?.id||current&&recoveryAttemptUnsettled(current))return;
    if(availability.deliveryIssue==='claude_inbox_missing'){
      tracking?.(false);
      await this.repairClaudeInbox(peer,endpoint);
    }else tracking?.(availability.state==='reachable'&&!availability.deliveryIssue&&this.ownedClaudeLaunchReady(peer));
  }


  private async repairClaudeInbox(peer:Peer,endpoint:Endpoint,extraReason?:PartnerRetry,migration?:TransportMigration):Promise<void>{
    if(this.hooks.startupBlocked?.(peer.id))return;
    const {store}=this.environment,pair=store.cooperationFor(peer.id),current=store.peer(peer.id);
    if(this.hooks.stopped()||!pair||pair.paused||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||store.endpoint(peer.id)?.epoch!==endpoint.epoch||this.isRestarting(peer.id)||this.retiring.has(peer.id)||this.services.takeovers.get(peer.id))return;
    peer=current;
    const engine=this.services.managedRecovery;
    let incident=migration?undefined:this.recoveryIncident(peer);
    const parked=engine.get(peer.id);
    if(parked?.launchPark&&parked.sessionId===peer.sessionId&&
      (parked.launchPark.code===CLAUDE_RESUME_FLAG_HOLD||claudeBypassPrerequisite(parked.launchPark.code))){
      const park=parked.launchPark;
      if(this.launchParkHeld(peer,park,park.configHome??parked.configHome,park.proof??parked.proof))return;
      engine.rearm(parked);
      this.parkChecks.delete(peer.id);
      if(!migration)incident=engine.get(peer.id);
    }
    if(!migration&&!extraReason&&!engine.due(incident!))return;
    const blocked=(code:string,message:string)=>{
      if(migration)this.transportMigrations.hold(migration,code,message);
      else{engine.blocked(incident!,new BridgeError(code,message));this.publishRecovery(incident!,peer,message);}
    };
    let attemptId:string|undefined,stopSubmitted=false;
    try{
      await this.restartIdleClaude(peer,endpoint,pair,{
        migrateInbox:!!migration,
        check:!migration&&process.platform!=='win32'?()=>{
          if(store.endpoint(peer.id)?.address!==endpoint.address||!this.inboxMissing(endpoint.address))
            throw new BridgeError('session_busy','收件路径已恢复、改变或无法核验，保留当前进程。');
        }:undefined,
        blocked:(code,message)=>{if(migration||!['session_busy','question_pending'].includes(code))blocked(code,message);},
        prepared:profile=>{if(migration&&profile)this.transportMigrations.rememberProfile(migration,profile);},
        commit:()=>{if(migration)this.transportMigrations.claim(migration,store.peer(peer.id),store.endpoint(peer.id)!,pair.id);else attemptId=this.claimRecovery(incident!,extraReason).id;stopSubmitted=true;},
        resume:async()=>{
          const submitted=migration?.attempts?migration:undefined;
          if(submitted)this.transportMigrations.launching(submitted);
          await this.prepare(store.peer(peer.id),{claimedAttempt:attemptId,migration:submitted},pair.kind==='room'?pair:undefined);
          const replacement=store.endpoint(peer.id);if(migration&&replacement)this.observeTransport(store.peer(peer.id),replacement);
          if(!migration){
            const recovered=engine.get(peer.id);
            if(recovered?.state==='ready'&&recovered.id===incident!.id&&recovered.attempts.at(-1)?.id===attemptId)
              this.publishRecovery(recovered,store.peer(peer.id),'restored same session after missing inbox; only safely unsent messages will flush');
          }
        }});
    }catch(error){
      if(!stopSubmitted&&handoffRefused(error))return;
      if(!stopSubmitted&&error instanceof BridgeError&&(error.code===CLAUDE_RESUME_FLAG_HOLD||localClaudePrerequisite(error))){
        const failure=incident??this.recoveryIncident(peer);
        engine.blocked(failure,error,parkLaunchFailure(error,this.environment.home,this.environment.config,peer,failure.configHome,failure.proof));
        if(migration)blocked(error.code,describeError(error));
        else this.publishRecovery(failure,store.peer(peer.id),'message connection recovery held: '+describeError(error));
        return;
      }
      if(!stopSubmitted&&error instanceof BridgeError&&error.code==='session_busy'){
        if(migration)blocked(error.code,describeError(error));
        return;
      }
      if(migration)this.transportMigrations.failed(migration,error);
      else{
        if(!recoveryAttemptUnsettled(incident!)||recoveryPrecondition(error)||['runtime_workload_active','runtime_workload_unverified','session_busy'].includes((error as BridgeError).code))engine.blocked(incident!,error);
        else if(!['recovery_exhausted','recovery_rate_limited','recovery_uncertain'].includes((error as BridgeError).code))engine.settled(incident!,error,recoveryResultUncertain(error));
        this.publishRecovery(incident!,store.peer(peer.id),'message connection recovery held: '+describeError(error));
      }
    }
  }

  claudeReplacementIdle(peer:Peer,endpoint:Endpoint):boolean{
    const {store}=this.environment,membership=store.cooperationFor(peer.id);
    const authorized=membership?this.claudeRestartAuthority(peer,membership):
      !!store.setting(stageKey(peer.id))&&!this.retirementHeld(peer.id)&&!this.retiring.has(peer.id)&&
      !hostingRecord(store,peer)?.released&&!this.services.takeoverPermissions.holdsDelivery(peer.id);
    return authorized&&!this.isPreparing(peer.id)&&
      !this.isRestartChecking(peer.id)&&!this.isRestarting(peer.id)&&!this.pendingClaudeLaunch(peer.id)&&
      !this.pendingClaudeStop(peer.id)&&!this.claudeRestartHold(peer,endpoint);
  }

  private claudeRestartHold(peer:Peer,endpoint:Endpoint,empty=false,phase:'before'|'stopped'|'detached'='before',resuming=false):[code:string,message:string]|undefined{
    const {store}=this.environment;
    const health=endpoint.nativeHealth,background=endpoint.nativeBackground;
    if(peer.state!=='ready'&&!(phase!=='before'&&peer.state==='offline')||
      health&&(!['ready','failed'].includes(health.state)||health.tools.length||health.humanRequests?.length))
      return ['session_busy','等待原会话结束当前工作并发布完整空闲快照。'];
    if(!empty&&(!health||background?.tasks===undefined||background.crons===undefined))
      return ['claude_inbox_idle_unverified','等待 Claude 发布能核验轮次、后台任务和定时任务的完整空闲快照。'];
    if(background?.tasks||background?.crons||background&&health&&background.observedAt<health.lastProgressAt)
      return ['claude_inbox_scheduled_work','等待后台任务、定时任务结束和空闲快照更新。'];
    if(store.restartUnsettled(peer.id))
      return ['claude_inbox_delivery_unsettled','原会话还有未结算的投递；可用 nxbridge status 查看接收情况。'];
    if(this.hooks.modOperationBlocked?.(peer,resuming))
      return ['claude_mod_operation_pending','等待原窗口结束插件重载、上下文压缩或消息提交。'];
    if(store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))
      return ['question_pending','等待原会话的问题结算。'];
    if(store.peers().some(child=>child.kind==='subagent'&&['busy','starting','needsHuman','unknown'].includes(child.state)&&
      (child.rootPeerId===peer.id||child.parentId===peer.sessionId)))
      return ['runtime_workload_active','等待原会话的子代理结束工作。'];
  }

  private claudeRestartAuthority(peer:Peer,pair:CooperationMembership,settlingMod=false,resuming=false):boolean{
    const {store}=this.environment,legacy=store.pairFor(peer.id),current=store.getPeer(peer.id);
    return !!current&&current.owner==='nxbridge'&&current.sessionId===peer.sessionId&&store.membershipMatches(peer.id,pair)&&
      !store.cooperationFor(peer.id)?.paused&&!['paused','needsHuman'].includes(current.state)&&this.enabled(peer.id)&&
      (!legacy||this.enabled(legacy.codex))&&!this.hooks.stopped()&&!this.hooks.producersPaused()&&!this.hooks.startupBlocked?.(peer.id)&&
      !this.services.takeovers.get(peer.id)&&!this.services.takeoverPermissions.holdsDelivery(peer.id)&&!this.retiring.has(peer.id)&&!this.releases.has(peer.id)&&
      (resuming||!claudeAutoHolds(store,current,settlingMod))&&!hostingRecord(store,current)?.released&&
      !store.setting('managedSessionConflict:'+peer.id)&&!detachedModConflict(store,peer.id);
  }

  private modGeneration(peer:Peer,ep:Endpoint):OwnedModRefresh['source']{
    const generationFormat=ep.generationFormat??this.claudeOwnedGeneration(peer,ep)?.proof.native?.generationFormat;
    return {epoch:ep.epoch,bindingEpoch:ep.bindingEpoch,pid:ep.pid!,procStart:ep.procStart!,generationFormat};
  }

  private claudeOwnedGeneration(peer:Peer,endpoint:Endpoint){
    if(!endpoint.pid||!endpoint.procStart)return;
    const surface=endpoint.nativeSession?.userSurface;
    const {home}=this.environment,child=claudeChild(home,peer.id);
    if(child)return !endpoint.nativeSession?.interactive&&!surface&&child.configHome&&child.phase==='active'&&child.sessionId===peer.sessionId&&child.native?.pid===endpoint.pid&&child.native.startedAt===endpoint.procStart&&child.worker
      ?{kind:'child' as const,proof:child}:undefined;

    if(surface!==undefined&&surface!=='composer')return;
    const proof=nativeOwnership(home,peer.id);
    if(proof?.phase==='bound'&&!proof.releasedToUser&&proof.sessionId===peer.sessionId&&proof.native?.pid===endpoint.pid&&proof.native.startedAt===endpoint.procStart)
      return {kind:'native' as const,proof};
  }

  private async restartIdleClaude(peer:Peer,endpoint:Endpoint,pair:CooperationMembership,operation:{
    task?:ResumeRestart;
    policyRestart?:{empty:boolean;afterStop:()=>void};
    migrateInbox?:boolean;
    modRefresh?:true;
    sync?:(configHome:string,check:()=>void)=>Promise<boolean>;
    verifyCache?:()=>boolean;
    blocked:(code:string,message:string)=>void;
    prepared:(profile:ModelProfile|undefined,source:NonNullable<OwnedModRefresh['affinity']>)=>void;
    check?:()=>void;
    retry?:OwnedModRefresh;
    commit:(actuator?:ModStopActuator)=>void;
    resume:(confirmedNative:boolean)=>Promise<void>;
  }):Promise<void>{
    const {store,adapters}=this.environment;
    const canStop=()=>{
      const pending=this.pendingClaudeStop(peer.id),retry=operation.retry;
      if(this.pendingClaudeLaunch(peer.id))return false;
      if(!pending||!retry)return !pending&&!retry;
      return pending.phase==='failed'&&pending.code==='claude_mod_stop_unconfirmed'&&pending.stopActuator!==undefined&&
        (pending.stopAttempts??1)===1&&matchesModSource(pending.source,endpoint)&&JSON.stringify(pending)===JSON.stringify(retry);
    };
    if(!canStop()||!this.claudeRestartAuthority(peer,pair,!!operation.retry,!!operation.task)||this.preparing.has(peer.id)||this.restarting.has(peer.id)||this.restartChecks.has(peer.id))return;
    const blocked=this.claudeRestartHold(store.peer(peer.id),endpoint,operation.policyRestart?.empty,'before',!!operation.task);
    if(blocked){operation.blocked(...blocked);return;}
    const source=this.claudeOwnedGeneration(peer,endpoint),configHome=source?.proof.configHome;
    const matchingConfig=(ep:Endpoint)=>!!configHome&&(ep.configHome?sameDirectory(configHome,ep.configHome):source?.kind==='child');
    if(!source||!configHome||!matchingConfig(endpoint)){
      operation.blocked('claude_inbox_owner_unverified','等待核验原生后台的启动归属，已保留原会话。');return;
    }
    const assertUnwatched=()=>{
      if(source.kind==='native')assertClaudeUnwatched(configHome,source.proof.sessionId!,{pid:endpoint.pid!,procStart:endpoint.procStart!});
    };
    const actuator:ModStopActuator|undefined=source.kind==='native'
      ?source.proof.handle?{kind:'native',launchId:source.proof.id,handle:source.proof.handle}:undefined
      :source.proof.launchId?{kind:'child',launchId:source.proof.launchId,worker:{pid:source.proof.worker!.pid,startedAt:source.proof.worker!.startedAt}}:undefined;
    const retryActuator=operation.retry?.stopActuator;
    if(operation.retry&&(!operation.retry.affinity||!sameDirectory(operation.retry.affinity.configHome,configHome)||
      !actuator||!retryActuator||retryActuator.launchId!==actuator.launchId||
      (actuator.kind==='native'?retryActuator.kind!=='native'||retryActuator.handle!==actuator.handle:
        retryActuator.kind!=='child'||retryActuator.worker.pid!==actuator.worker.pid||retryActuator.worker.startedAt!==actuator.worker.startedAt)))return;
    const guard=()=>{
      if(!this.claudeRestartAuthority(peer,pair,!!operation.retry||!!operation.modRefresh&&!!releaseRestart,!!operation.task))throw new BridgeError('session_changed','操作期间房间、会话或后台归属已改变。');
    };
    const epoch=adapters.claude.nativeControls.epoch,revision=this.hooks.modOperationRevision?.(peer);
    let confirmedNative=false,stopReceipt:ClaudeAutoFallback['receipt'];
    let releaseRestart:(()=>void)|undefined,finishNative:(()=>void)|undefined;
    const idle=()=>{
      guard();operation.check?.();
      if(!canStop())throw new BridgeError('session_busy','原后台停止结果仍需核验，未再次停止。');
      if(!releaseRestart&&(this.preparing.has(peer.id)||this.restarting.has(peer.id)||this.restartChecks.has(peer.id)))
        throw new BridgeError('session_busy','原会话已有另一项操作，未停止。');
      const current=store.peer(peer.id),ep=store.endpoint(peer.id);
      if(!ep||ep.pendingContext&&operation.task?.kind!=='context'||ep.epoch!==endpoint.epoch||ep.bindingEpoch!==endpoint.bindingEpoch||ep.pid!==endpoint.pid||ep.procStart!==endpoint.procStart)
        throw new BridgeError('session_changed','后台连接或原生代次已改变，未停止会话。');
      const held=this.claudeRestartHold(current,ep,operation.policyRestart?.empty,'before',!!operation.task);if(held)throw new BridgeError(...held);
      if(revision!==this.hooks.modOperationRevision?.(current))
        throw new BridgeError('session_busy','预检期间原会话有新活动，等待重新核验空闲状态。');
      const live=this.claudeOwnedGeneration(current,ep);
      if(!matchingConfig(ep)||!live?.proof.configHome||!sameDirectory(live.proof.configHome,configHome)||(source.kind==='child'?live.kind!=='child'||live.proof.launchId!==source.proof.launchId||
        live.proof.worker?.pid!==source.proof.worker!.pid||live.proof.worker?.startedAt!==source.proof.worker!.startedAt:
        live.kind!=='native'||live.proof.id!==source.proof.id||live.proof.handle!==source.proof.handle))
        throw new BridgeError('process_record_changed','操作前原生归属或 worker 已改变，未停止会话。');
    };
    const takeFence=()=>{
      if(releaseRestart)return;
      guard();
      if(this.preparing.has(peer.id)||this.restarting.has(peer.id)||this.restartChecks.has(peer.id))
        throw new BridgeError('session_busy','原会话已有另一项操作，未停止。');
      releaseRestart=this.holdRestart(peer.id);this.restoringMembers.add(peer.id);
    };
    try{
      guard();
      try{assertUnwatched();}
      catch(error){
        if(error instanceof BridgeError&&error.code==='claude_attachment_unverified'){operation.blocked(error.code,error.message);return;}
        throw error;
      }
      if(operation.sync){
        const check=()=>{idle();assertUnwatched();};
        if(!await operation.sync(configHome,check))return;
        check();
      }
      const profile=await adapters.claude.preflightRestart(peer,endpoint,operation.migrateInbox,operation.policyRestart?'restart':undefined);idle();
      operation.prepared(profile,{configHome,...claudeRestoreFields(source.proof),modelProfile:profile});
      this.rememberManagedLaunch(peer.id);
      await adapters.claude.release(peer,async agent=>{
        if(agent.status!=='idle'||agent.pid!==endpoint.pid)throw new BridgeError('session_busy','原生 Claude 并未确认空闲，已保留原会话。');
        const checkedActuator=actuator&&(actuator.kind==='native'?actuator.handle===agent.id:
          actuator.launchId===agent.worker?.launchId&&actuator.worker.pid===agent.worker?.worker?.pid&&
          actuator.worker.startedAt===agent.worker?.worker?.startedAt)?actuator:undefined;
        if((operation.modRefresh||operation.task)&&!checkedActuator)throw new BridgeError('process_record_changed','无法核实原请求的停止执行器，未停止会话。');
        idle();
        const progress=store.endpoint(peer.id)!.nativeHealth?.lastEventAt;
        await adapters.claude.assertIdleWorkload(peer,endpoint);
        const sampled=performance.now();

        return()=>{
          if(operation.verifyCache&&!operation.verifyCache())
            throw new BridgeError('claude_mod_sync_pending','预检期间安装或缓存发生变化，等待重新同步。');


          store.transaction(()=>{
            idle();
            assertUnwatched();
            if(store.endpoint(peer.id)?.nativeHealth?.lastEventAt!==progress||performance.now()-sampled>MOD_REFRESH_WORKLOAD_PROOF_MS)
              throw new BridgeError('session_busy','停止前的工作状态证据已有变化，等待重新核验。');
            takeFence();
            finishNative??=adapters.claude.nativeControls.begin({memberId:peer.id,operation:'restart'},epoch);
            operation.commit(checkedActuator);
          });
        };
      },{guard,retainNativeProof:source.kind==='native',settled:operation.modRefresh||operation.task?receipt=>{
        confirmedNative=!!receipt?.native&&receipt.native.pid===endpoint.pid&&receipt.native.startedAt===endpoint.procStart;
        if(confirmedNative)stopReceipt=receipt;
      }:undefined});

      if(operation.modRefresh&&source.kind==='native'&&!releaseRestart&&!confirmedNative)return;
      if(operation.task&&(!releaseRestart||source.kind==='native'&&!confirmedNative))return;
      takeFence();guard();

      if(!operation.modRefresh)store.transaction(()=>{
        if(operation.policyRestart){
          operation.policyRestart.afterStop();

          const binding=store.bindings.current(peer.id);
          if(!matchesClaudeLease(binding,peer.sessionId,endpoint)||
            binding.transitioning&&binding.transitionReason!=='unknown')throw idleChanged();
        }
        operation.task?.check();
        if(!store.endpoints(peer.id).some(ep=>sameNativeEndpoint(ep,endpoint)))
          throw new BridgeError('session_changed','原生停止期间后台连接已改变，已保留后继窗口。');
        closeVerifiedEndpoint(store,pair.membershipId,endpoint,peer.sessionId);
        if(!store.endpoint(peer.id))store.updatePeer(peer.id,{state:'offline'});
        operation.task?.stopped(stopReceipt);
      });
      await operation.resume(confirmedNative);
    }finally{finishNative?.();if(releaseRestart){releaseRestart();this.restoringMembers.delete(peer.id);}}
  }

  private ownedModRefresh(peer:Peer):OwnedModRefresh|undefined{
    const {store}=this.environment;return ownedModRefresh(store,peer,store.cooperationFor(peer.id));
  }
  private closeModGeneration(peer:Peer,membershipId:CooperationMembership['membershipId'],source:OwnedModRefresh['source']):void{
    const {store}=this.environment;
    const original=store.endpoints(peer.id).find(ep=>ep.mode==='claude-inbox'&&matchesModSource(source,ep));
    if(original)closeVerifiedEndpoint(store,membershipId,original,peer.sessionId);
    if(peer.state!=='paused'&&!store.activeEndpoints(peer.id).length)store.updatePeer(peer.id,{state:'offline'});
  }

  private pendingClaudeStop(id:string):OwnedModRefresh|undefined{
    return pendingOwnedModStop(this.environment.store,id);
  }
  private pendingClaudeLaunch(id:string):OwnedModRefresh|undefined{
    return pendingOwnedModLaunch(this.environment.store,id);
  }
  private unprovenModResume(peer:Peer):OwnedModRefresh|undefined{
    if(peer.host!=='claude'||peer.owner!=='nxbridge')return;
    const value=this.environment.store.setting<OwnedModRefresh>('modReloadRestart:'+peer.id);
    if(value?.sessionId===peer.sessionId&&value.code===MOD_RESUME_IDENTITY_HOLD)return value;
  }

  private async reconcileUnprovenModResume(peer:Peer):Promise<void>{
    const {store,home,config,adapters}=this.environment,id=peer.id,value=this.unprovenModResume(peer),scope=store.cooperationFor(id);
    if(!value||!scope||!this.claudeRestartAuthority(peer,scope)||store.endpoint(id)||(value.retryAt??0)>Date.now())return;
    const readProof=()=>nativeOwnership(home,id,{includePreviousBoot:true});
    const proof=readProof(),incident=this.modRefreshRecoveryIncident(peer,value),park=incident?.launchPark;
    if(!proof?.handle||!isNativeResumeObservation(proof)||proof.sessionId!==peer.sessionId||proof.releasedToUser||
      !resultConfigMatches(proof,value)||!incident||park?.code!==CLAUDE_RESUME_FLAG_HOLD)return;
    const fingerprint=()=>launchInputFingerprint(home,config,peer,proof.configHome,park.proof,park.code);
    const changed=fingerprint();
    if(changed===park.fingerprint)return;
    const receipt=NATIVE_RESUME_HANDBACK+JSON.stringify([incident.id,proof.id,proof.handle,scope.id,scope.membershipId,park.fingerprint,changed]);
    const replay=proof.phase==='failed'&&proof.failure===receipt;
    const engine=this.services.managedRecovery;
    const engineIncidentCurrent=()=>{
      const latest=this.modRefreshRecoveryIncident(peer,value),before=incident.attempts.at(-1),after=latest?.attempts.at(-1);
      return latest?.id===incident.id&&latest.state===incident.state&&latest.configHome===incident.configHome&&
        latest.launchPark?.code===park.code&&latest.launchPark.fingerprint===park.fingerprint&&before?.id===after?.id&&before?.state===after?.state;
    };
    const current=()=>this.claudeRestartAuthority(peer,scope)&&!store.endpoint(id)&&JSON.stringify(this.unprovenModResume(peer))===JSON.stringify(value)&&
      JSON.stringify(readProof())===JSON.stringify(proof)&&engineIncidentCurrent();
    if(!replay){
      const oldProcessGone=predatesLinuxBoot(proof.bootId)||(await probeProcesses([value.source]))[0]==='dead';
      const observation=oldProcessGone?await adapters.claude.observeResumeHandle?.(proof)?.catch(()=>undefined):undefined;
      const noHolder=observation?.originalAbsent&&await this.assertNoLiveSessionHolder(peer).then(()=>true,()=>false);
      if(!current()||fingerprint()!==changed)return;
      if(!noHolder){writeOwnedModRefresh(store,id,{...value,retryAt:Date.now()+30000});return;}

      saveNativeOwnership({...proof,phase:'failed',failure:receipt});
    }else if(!current())return;
    store.transaction(()=>{
      this.closeModGeneration(peer,value.membershipId,value.source);
      engine.rearm(incident);engine.absent(incident);

      const recovery=this.recoveryIncident(store.peer(id),scope);
      if(!recovery.ownedModRefreshProjection)store.setSetting(managedRecoveryKey(id),{...recovery,ownedModRefreshProjection:true});
      writeOwnedModRefresh(store,id,{...value,roomId:scope.id,membershipId:scope.membershipId,recoveryId:recovery.id,
        code:'claude_mod_launch_failed',retryAt:undefined});
    });
  }
  private modLaunchHold(peer:Peer,opening=false):RuntimeRecoveryHold{
    const pending=this.pendingClaudeLaunch(peer.id)??this.unprovenModResume(peer),incident=pending&&this.modRefreshRecoveryIncident(peer,pending);
    if(pending?.launchOutcomeUnknown&&pending.code!==MOD_RESUME_IDENTITY_HOLD){
      return Object.assign(new RuntimeRecoveryHold('claude_mod_restart_pending',this.modUnknownLaunchStep(peer,pending,incident)!),
        {model_message:this.modUnknownLaunchStep(peer,pending,incident,false)});
    }
    const text=pending&&this.modLaunchStatusView(peer,pending.phase==='launching'?{...pending,code:undefined}:pending).status_text;
    const zh=text?.zh??'后台 Claude 正在重启以加载新版插件，重启后接续原会话。';
    const en=text?.en??'Background Claude is restarting in the same session to load the updated plugin.';
    const parked=pending?.code===MOD_RESUME_IDENTITY_HOLD;
    return Object.assign(new RuntimeRecoveryHold('claude_mod_restart_pending',!opening?zh:parked?'这次没有打开。'+zh:zh+'这次没有打开，请稍后再运行同样的命令。'),
      {model_message:!opening?en:parked?'This open request did not open a window. '+en:en+' This open request did not open a window. Tell the user: run the same command again shortly.'});
  }
  private modUnknownLaunchStep(peer:Peer,refresh?:OwnedModRefresh,incident?:ManagedIncident,human=true):string|undefined{
    const {store}=this.environment;
    if(incident?.state==='unknown')return recoveryUserStep(store,peer,incident,human);
    if(refresh){
      const exit=peer.sessionId===refresh.sessionId?recoveryExitFor(store,peer.id,{pairId:refresh.roomId,membershipId:refresh.membershipId}):undefined;
      return unknownRecoveryUserStep(refresh.sessionId,exit,human);
    }
  }

  private modResumeProof(peer:Peer,value:OwnedModRefresh,claimed:boolean){
    const {home}=this.environment;
    const successor=(identity:{pid:number;startedAt:string}|undefined)=>!!identity&&
      (identity.pid!==value.source.pid||identity.startedAt!==value.source.procStart);
    if(!value.workerLaunchId&&(!claimed||validModUuid(value.nativeLaunchId))){
      const proof=nativeOwnership(home,peer.id);
      if(proof&&!proof.releasedToUser&&resultConfigMatches(proof,value)&&(claimed?proof.id===value.nativeLaunchId:proof.phase==='bound'&&successor(proof.native)))
        return {kind:'native' as const,proof};
    }
    if(!value.nativeLaunchId&&(!claimed||validModUuid(value.workerLaunchId))){
      const proof=claudeChild(home,peer.id);
      if(proof&&resultConfigMatches(proof,value)&&(claimed?proof.launchId===value.workerLaunchId:proof.phase==='active'&&!!proof.worker&&successor(proof.native)))
        return {kind:'child' as const,proof};
    }
  }

  private modLaunchStatusView(peer:Peer,value:OwnedModRefresh){
    if(value.code===MOD_RESUME_IDENTITY_HOLD){
      const exit=recoveryExitFor(this.environment.store,peer.id);
      const configured=!!exit&&!!this.environment.config.claudeCommand?.length,park=this.modRefreshRecoveryIncident(peer,value)?.launchPark;
      const status=modResumeIdentityText(configured,!!exit&&!!park?.proof?.executable);
      return {state:value.phase,target_revision:value.targetRevision,since:value.startedAt??value.at,hold_code:value.code,status_text:exit?
        {zh:status.zh+'不想等的话，'+exitWaitingStep(exit),en:status.en+' To stop waiting, '+exitWaitingStep(exit,false)+'.'}:status,
        user_step:undefined,reason:undefined};
    }
    let handle:string|undefined;
    const {store}=this.environment,pair=store.cooperationFor(peer.id);
    if(value.phase==='verifying'&&Date.now()-(value.launchPendingSince??value.at)>=MOD_RELOAD_SETTLE_MS&&
      pair&&this.ownedModRefresh(peer)?.scope===value.scope&&this.claudeRestartAuthority(peer,pair)){
      try{
        const resume=this.modResumeProof(peer,value,!!this.pendingClaudeLaunch(peer.id));
        if(resume?.kind==='native'){
          const {proof}=resume,identity=proof.native;
          if(proof.phase==='bound'&&proof.handle&&identity&&liveProcess(identity.pid)&&
            (identity.pid!==value.source.pid||identity.startedAt!==value.source.procStart)){
            const record=assertClaudeSession(proof.configHome,value.sessionId,{pid:identity.pid,procStart:identity.startedAt});
            if(record.pid===identity.pid&&record.kind==='bg')handle=proof.handle;
          }
        }
      }catch{                          }
    }
    return modRefreshStatusView(value,peer.name,handle);
  }

  private async reconcileModLaunch(peer:Peer,localSpawnAbsent=false,observed?:OwnedModRefresh):Promise<void>{
    const {store,home,config,adapters}=this.environment,id=peer.id,launch=this.pendingClaudeLaunch(id),initial=launch??observed;
    if(launch?.detached)return;
    if(!initial||this.hooks.producersPaused()||!localSpawnAbsent&&(this.isPreparing(id)||this.restarting.has(id)||this.restartChecks.has(id)||!this.enabled(id)))return;
    const current=()=>{
      const member=store.getPeer(id);
      return member?.host==='claude'&&member.owner==='nxbridge'&&member.sessionId===initial.sessionId&&
        !this.hooks.stopped()&&!this.hooks.producersPaused()&&(localSpawnAbsent||this.enabled(id))&&!this.services.takeovers.get(id)&&
        JSON.stringify(launch?this.pendingClaudeLaunch(id):this.ownedModRefresh(member))===JSON.stringify(initial)?member:undefined;
    };
    if(!current())return;
    const sameScope=()=>{const member=current();return member&&this.ownedModRefresh(member);};
    const resume=()=>this.modResumeProof(peer,initial,!!launch);
    const generation=(ep:Endpoint|undefined,member:Peer)=>{
      if(ep?.mode!=='claude-inbox'||!ep.pid||!ep.procStart||ep.pid===initial.source.pid&&ep.procStart===initial.source.procStart)return;
      const proof=this.claudeOwnedGeneration(member,ep),exact=resume();
      if(proof?.kind==='native'&&exact?.kind==='native'&&exact.proof.id===proof.proof.id||
        proof?.kind==='child'&&exact?.kind==='child'&&exact.proof.launchId===proof.proof.launchId)
        return this.modGeneration(member,ep);
    };
    const engine=this.services.managedRecovery;
    const finish=(result:'failed'|'ready'|'old',replacement?:OwnedModRefresh['replacement'])=>{
      const member=current();if(!member)return;
      const scoped=sameScope(),membership=store.cooperationFor(id);
      store.transaction(()=>{
        if(result==='failed'&&replacement){
          this.closeModGeneration(member,initial.membershipId,replacement);
        }
        let incident=this.modRefreshRecoveryIncident(member,initial);
        if(result==='failed'&&scoped&&membership)incident??=this.recoveryIncident(member,membership);
        if(incident?.state==='unknown'){
          if(result==='failed')engine.absent(incident);else engine.settled(incident);
        }
        if(!scoped){writeOwnedModRefresh(store,id,null);return;}
        if(result==='failed'&&incident&&!incident.ownedModRefreshProjection)
          store.setSetting(managedRecoveryKey(id),{...incident,ownedModRefreshProjection:true});
        writeOwnedModRefresh(store,id,{...initial,
          ...(membership?{roomId:membership.id,membershipId:membership.membershipId}:{}),
          phase:result==='ready'?'ready':'failed',at:Date.now(),launchPendingSince:undefined,launchOutcomeUnknown:undefined,
          nativeLaunchId:undefined,workerLaunchId:undefined,workerExecutable:undefined,workerProfile:undefined,
          recoveryId:scoped?incident?.id:undefined,reason:undefined,failureCause:undefined,retryAt:undefined,retries:undefined,
          replacement:result==='failed'?undefined:replacement,servingPriorMod:result==='old'?replacement:undefined,
          failureSource:result==='ready'?undefined:'exited',
          code:result==='failed'?'claude_mod_launch_failed':result==='old'?'claude_mod_update_not_loaded':undefined});
      });
    };
    const update=(patch:Partial<OwnedModRefresh>)=>{
      if(!current())return;
      const next={...initial,...patch};
      if(JSON.stringify(initial)!==JSON.stringify(next))writeOwnedModRefresh(store,id,next);
    };
    const elapsed=Date.now()-(initial.launchPendingSince??initial.at),timedOut=elapsed>=MOD_RELOAD_SETTLE_MS||
      initial.launchOutcomeUnknown===true||initial.nativeLaunchId!==undefined&&!validModUuid(initial.nativeLaunchId)||
      initial.workerLaunchId!==undefined&&!validModUuid(initial.workerLaunchId);
    const lapse=(code='claude_mod_launch_identity_unverified')=>{
      if(!launch)return;
      const member=current();if(!member)return;
      const membership=store.cooperationFor(id),scoped=sameScope();
      store.transaction(()=>{
        const prior=this.modRefreshRecoveryIncident(member,initial);
        const incident=prior??(scoped&&membership?this.recoveryIncident(member,membership):undefined);
        if(incident&&incident.state!=='unknown')engine.settled(incident,new BridgeError(code,'后台 Claude 启动结果尚未确认。'),true);
        if(incident&&!incident.ownedModRefreshProjection)store.setSetting(managedRecoveryKey(id),{...incident,ownedModRefreshProjection:true});
        update({phase:'failed',code,failureSource:'exited',launchOutcomeUnknown:true,recoveryId:incident?.id});
      });
    };


    if(localSpawnAbsent){finish('failed');return;}
    const proof=resume(),exact=proof?.kind==='native'?proof.proof:undefined,child=proof?.kind==='child'?proof.proof:undefined;
    if(launch&&exact?.handle&&(exact.phase==='unproven'||exact.phase==='intent'&&(initial.code==='resume_identity_mismatch'||timedOut))){
      if((initial.retryAt??0)>Date.now())return;
      const observe=()=>adapters.claude.observeResumeHandle?.(exact)?.catch(()=>undefined);
      const observation=exact.phase==='unproven'?undefined:await observe(),member=current();
      const exactCurrent=()=>{const value=resume();return value?.kind==='native'&&JSON.stringify(value.proof)===JSON.stringify(exact);};
      if(!member||!exactCurrent())return;
      if(exact.phase==='unproven'||observation?.differentSession){
        const prior=this.modRefreshRecoveryIncident(member,initial),park=prior?.launchPark;
        const error=new BridgeError(CLAUDE_RESUME_FLAG_HOLD,'');
        const pair=store.cooperationFor(id);
        if(exact.phase==='intent')saveNativeOwnership({...exact,phase:'unproven'});
        store.transaction(()=>{
          const incident=prior??(pair?this.recoveryIncident(member,pair):engine.observe(member,
            {id:initial.roomId,membershipId:initial.membershipId},undefined,initial.affinity));
          if(incident.state!=='unknown')engine.settled(incident,error,true);
          const launchPark=park??parkLaunchFailure(error,home,config,member,exact.configHome,
            {...initial.affinity,executable:exact.executable??initial.affinity?.executable});
          store.setSetting(managedRecoveryKey(id),{...incident,launchPark,ownedModRefreshProjection:true});

          update({phase:'failed',code:MOD_RESUME_IDENTITY_HOLD,launchPendingSince:undefined,launchOutcomeUnknown:undefined,
            nativeLaunchId:undefined,workerLaunchId:undefined,workerExecutable:undefined,workerProfile:undefined,roomId:incident.pairId,membershipId:incident.membershipId??null,
            recoveryId:incident.id,retryAt:undefined,retries:undefined});
        });return;
      }
    }
    const identity=proof?.proof.native;
    let ep=currentMemberEndpoint(store,peer);
    const routed=generation(ep,peer),submittedGeneration=routed??initial.replacement;
    if(child?.phase==='starting'&&!store.endpoint(id)&&sameScope()){
      const observed=adapters.claude.nativeControls.observe(id);
      const claimed=()=>!!current()&&observed()&&!store.endpoint(id)&&!this.isPreparing(id)&&
        !this.isRestartChecking(id)&&!store.bindings.current(id)?.transitioning&&
        !nativeOwnership(home,id,{includePreviousBoot:true});
      const authorized=(expected:ClaudeChildRecord)=>{
        const scope=store.cooperationFor(id);
        return !!scope&&matchesModRefreshMember(initial,peer,scope)&&this.claudeRestartAuthority(peer,scope,true)&&
          !!initial.workerLaunchId&&initial.workerLaunchId===expected.launchId&&expected.sessionId===peer.sessionId;
      };
      const failed=await reconcileClaudeChildStart(home,child,claimed,authorized);
      const latest=resume();
      if(failed?.phase==='failed'&&!failed.workerStart&&claimed()&&latest?.kind==='child'&&latest.proof.launchId===child.launchId&&
        latest.proof.phase==='failed'&&!latest.proof.workerStart){
        finish('failed');return;
      }
    }
    if((exact?.phase==='failed'||child?.phase==='failed'&&!child.workerStart)&&!store.endpoint(id)){
      finish('failed');return;
    }
    let alive=false;
    if(identity&&(identity.pid!==initial.source.pid||identity.startedAt!==initial.source.procStart)){
      const [state]=await probeProcesses([{pid:identity.pid,procStart:identity.startedAt,generationFormat:identity.generationFormat}]);
      const member=current(),latest=resume()?.proof.native;
      if(!member||latest?.pid!==identity.pid||latest.startedAt!==identity.startedAt)return;
      if(state==='dead'){

        if(!sameScope())return;
        const active=store.endpoint(id);
        if(active&&(!submittedGeneration||!matchesModSource(submittedGeneration,active)))return;
        if(submittedGeneration&&(submittedGeneration.pid!==identity.pid||submittedGeneration.procStart!==identity.startedAt))return;
        finish('failed',submittedGeneration);return;
      }
      if(state!=='alive'){if(timedOut)lapse();return;}
      alive=true;
      ep=currentMemberEndpoint(store,member);
    }
    if(!ep&&!store.endpoint(id)&&sameScope()&&(initial.retryAt??0)<=Date.now()&&(exact?.handle||child?.phase==='active')){
      let input;
      try{input=exact?await adapters.claude.discover(initial.sessionId,id,exact.id):child?.registration;}
      catch{                  }
      const member=current();if(!member)return;
      const candidate=input&&{...input.endpoint,peerId:id,seenAt:Date.now(),active:true};
      if(input?.sessionId===initial.sessionId&&candidate&&generation(candidate,member)&&!store.endpoint(id)){
        store.adopt(id,input);
        ep=currentMemberEndpoint(store,store.peer(id));
      }else if(alive||!timedOut||initial.launchOutcomeUnknown){
        const retries=Math.min((initial.retries??0)+1,5);
        update({...(alive?{phase:'verifying' as const,code:'plugin_unavailable',launchOutcomeUnknown:undefined,failureSource:undefined}:{}),
          retryAt:Date.now()+Math.min(60000,5000*2**(retries-1)),retries});return;
      }
    }
    const member=current();if(!member)return;
    const replacement=generation(ep,member);
    if(!ep||!replacement){
      if(alive)update({phase:'verifying',code:'plugin_unavailable',launchOutcomeUnknown:undefined,failureSource:undefined});
      else if(timedOut){
        if(!launch&&!proof&&!ep&&await this.nativeSessionState(member)==='dead'){
          if(current()&&!store.endpoint(id))finish('failed');
        }else lapse();
      }
      return;
    }

    if(initial.workerLaunchId){
      const migration=this.transportMigrations.get(id);
      if(migration?.state==='restarting'||migration?.state==='unknown')this.observeTransport(member,ep);
    }
    const restoredPolicy=(active:Endpoint)=>matchModRefreshPermissions(initial.permissions,modRefreshPermissions(active,!!initial.workerLaunchId));
    const policy=restoredPolicy(ep);
    if(policy==='changed'){
      update({phase:'failed',code:'claude_mod_permission_changed',failureSource:alive?'running':'exited',replacement,launchOutcomeUnknown:undefined});return;
    }
    if(policy==='same'&&!this.ownedClaudeLaunchReady(member)){
      try{await this.verifyOwnedClaudeLaunch(id,false);}
      catch(error){
        const code=(error as BridgeError).code;
        if(['claude_bypass_disabled','claude_inbound_restricted'].includes(code)){
          update({phase:'failed',code,failureSource:alive?'running':'exited',replacement,launchOutcomeUnknown:undefined});return;
        }
      }
    }
    if(policy==='same'&&ep.modRevision&&this.ownedClaudeLaunchReady(member)){
      const healthy=await this.services.runtimeHealth.probeRuntime(member,true).then(value=>value.state==='reachable',()=>false);
      const refreshed=current(),active=refreshed&&currentMemberEndpoint(store,refreshed);
      if(!refreshed||!active||active.address!==ep.address||!generation(active,refreshed)||!matchesModSource(replacement,active))return;
      if(healthy&&active.modRevision&&this.ownedClaudeLaunchReady(refreshed)&&restoredPolicy(active)==='same'){
        const updated=active.modRevision===MOD_REVISION&&(!active.modVersion||active.modVersion===VERSION)||
          initial.targetRevision!==MOD_REVISION&&active.modRevision===initial.targetRevision;
        if(updated||timedOut){finish(updated?'ready':'old',replacement);return;}
      }
    }
    if(!alive&&timedOut){lapse();return;}
    const code=policy==='pending'||!this.ownedClaudeLaunchReady(member)?'claude_mod_permission_unverified':
      !ep.modRevision?'claude_mod_relaunch_unconfirmed':timedOut?'claude_mod_connection_unverified':undefined;
    update({phase:'verifying',replacement,code,launchOutcomeUnknown:undefined,failureSource:undefined});
  }

  private modStopReservation(peer:Peer,pending:OwnedModRefresh):{
    reservation:ClaudeNativeReservation;legacy?:true;source:Endpoint;lease?:ClaudeNativeRetirement['lease'];
  }|undefined{
    const {store,home}=this.environment,id=peer.id;
    const endpoints=store.endpoints(id),binding=store.bindings.current(id);
    const source=endpoints.find(ep=>ep.mode==='claude-inbox'&&matchesModSource(pending.source,ep));
    if(peer.host!=='claude'||peer.owner!=='nxbridge'||peer.sessionId!==pending.sessionId||!source?.configHome||
      (binding?!matchesClaudeLease(binding,pending.sessionId,pending.source)||!sameDirectory(binding.configHome,source.configHome):!!pending.source.bindingEpoch)||
      endpoints.some(ep=>ep.active&&ep!==source)||claudeChild(home,id))return;
    const proof=nativeOwnership(home,id,{includePreviousBoot:true}),actuator=pending.stopActuator;
    const lease=binding&&{key:binding.key,epoch:binding.epoch,sessionId:binding.sessionId,pid:binding.pid,
      procStart:binding.procStart,configHome:binding.configHome};
    const native={pid:pending.source.pid,startedAt:pending.source.procStart};
    if(proof){
      if(proof.phase!=='bound'||proof.releasedToUser||proof.peerId!==id||!sameDirectory(proof.home,home)||
        proof.sessionId!==pending.sessionId||!proof.handle||!sameDirectory(source.configHome,proof.configHome)||
        actuator&&(actuator.kind!=='native'||proof.id!==actuator.launchId||proof.handle!==actuator.handle)||
        pending.stopHandle&&pending.stopHandle!==proof.handle)return;
      return{source,lease,reservation:{launchId:proof.id,handle:proof.handle,sessionId:pending.sessionId,
        configHome:proof.configHome,bootId:proof.bootId,native}};
    }

    if(!pending.committed||actuator?.kind!=='native'||!validModUuid(actuator.launchId)||!validModUuid(pending.sessionId)||
      !/^[0-9a-f-]{8,36}$/i.test(actuator.handle)||!Number.isSafeInteger(native.pid)||native.pid<=0||
      typeof native.startedAt!=='string'||!native.startedAt||
      pending.stopHandle&&pending.stopHandle!==actuator.handle||!pending.affinity?.configHome||
      !sameDirectory(source.configHome,pending.affinity.configHome))return;
    return{source,lease,legacy:true,reservation:{launchId:actuator.launchId,handle:actuator.handle,sessionId:pending.sessionId,
      configHome:pending.affinity.configHome,native}};
  }

  private async stopDetachedMod(peer:Peer,subject:DetachedModSubject,sample:DetachedModEvidence,claim:(idleAt:number,handle?:string)=>boolean,review:boolean){
    const {store,adapters:{claude}}=this.environment,{id}=peer;
    const owned=review&&sample.receipt&&sample.receipt!=='unverified'?sample.receipt:sample.owned;
    if(!owned||!owned.proof.native||!owned.proof.configHome||this.retiring.has(id)||store.cooperationFor(id)?.paused)return;
    const {native,configHome,bootId}=owned.proof,sessionId=subject.refresh.sessionId;
    const generation={peerId:id,sessionId,native,configHome,bootId};
    const expected:ClaudeReleaseGeneration|undefined=owned.kind==='native'?owned.proof.handle&&
      {kind:'native',...generation,launchId:owned.proof.id,handle:owned.proof.handle}||undefined:
      owned.proof.launchId&&owned.proof.worker?{kind:'child',...generation,launchId:owned.proof.launchId,
        address:owned.proof.address,worker:owned.proof.worker,wrapper:owned.proof.wrapper,configHomeExplicit:owned.proof.configHomeExplicit}:undefined;
    const candidates=store.endpoints(id).filter(row=>row.mode==='claude-inbox'&&row.pid===native.pid&&row.procStart===native.startedAt&&
      !row.pendingContext&&(!row.managedSessionId||row.managedSessionId===subject.refresh.sessionId)&&
      !!row.configHome&&sameDirectory(row.configHome,configHome)&&(!row.native||row.native.pid===native.pid&&row.native.procStart===native.startedAt));
    const original=subject.kind==='stop'?subject.refresh.source:subject.refresh.replacement;
    const active=candidates.filter(row=>row.active);
    const ep=active.length===1?active[0]:active.length?undefined:
      candidates.length===1?candidates[0]:original&&candidates.find(row=>matchesModSource(original,row));
    if(!expected||!ep||this.claudeRestartHold(peer,ep,false,'detached'))return;
    const currentControl=claude.nativeControls.observe(id),revision=this.hooks.modOperationRevision?.(peer);

    const target={...peer,sessionId};
    let submitted=false;
    const guard=()=>{
      if(submitted)return;
      const current=store.getPeer(id);
      const binding=store.bindings.current(id),lease=this.services.takeovers.get(id);
      if(!current||!this.enabled(id)||this.hooks.stopped()||this.hooks.producersPaused()||this.isPreparing(id)||
        current.owner==='user'&&binding?.pid===native.pid&&binding.procStart===native.startedAt||
        lease?.foreground?.pid===native.pid&&lease.foreground.procStart===native.startedAt||
        this.restarting.has(id)||this.restartChecks.has(id)||this.retiring.has(id)||this.releases.has(id)||
        this.services.takeoverPermissions.holdsDelivery(id)||this.hooks.nativeTargetBlocked?.(id)||!sample.current()||
        this.claudeRestartHold(current,ep,false,'detached')||revision!==this.hooks.modOperationRevision?.(current)||!currentControl())throw idleChanged();
      if(owned.kind==='native'){
        const registration=assertClaudeUnwatched(configHome,sessionId,{pid:native.pid,procStart:native.startedAt});
        if(registration.status&&registration.status!=='idle')throw idleChanged();
      }
    };
    try{
      guard();
      if(review){
        const handle=await claude.detachedStopHandle(target,expected,guard);
        await claude.assertIdleWorkload(target,ep);
        guard();
        claim(performance.now(),handle);
        return;
      }

      await claude.stopDetachedBackground(target,expected,async()=>{
        guard();
        await claude.assertIdleWorkload(target,ep);
        const idleAt=performance.now();
        return()=>store.transaction(()=>{guard();if(!claim(idleAt))throw idleChanged();submitted=true;});
      },guard);
    }catch(error){

      if(submitted||!(error instanceof BridgeError)||!['incident_changed','session_changed','session_busy',
        'runtime_workload_active','runtime_workload_unverified'].includes(error.code))throw error;
    }
  }

  private async reconcileDetachedClaudeStop(peer:Peer):Promise<boolean>{
    const {store,home}=this.environment,id=peer.id,pending=this.pendingClaudeStop(id);
    if(!pending||this.ownedModRefresh(peer))return false;
    if(pending.detached||peer.owner!=='nxbridge'||peer.sessionId!==pending.sessionId)
      return this.detachedMod.patrol(peer);
    const membership=store.cooperationFor(id);
    if(membership&&this.releases.has(id))return true;
    if(this.restarting.has(id))return true;
    if(pending.stopActuator?.kind==='child')return this.detachedMod.patrol(peer);
    if((await probeProcesses([pending.source]))[0]!=='dead')return true;
    const current=this.pendingClaudeStop(id),member=store.getPeer(id);
    if(!current||JSON.stringify(current)!==JSON.stringify(pending))return !!current;
    if(this.hooks.producersPaused()||member&&this.ownedModRefresh(member)||this.restarting.has(id)||!store.membershipMatches(id,membership)||
      !this.enabled(id)||this.retirementHeld(id))return true;
    if(member?.owner!=='nxbridge'||member.sessionId!==pending.sessionId)return true;
    const proof=nativeOwnership(home,id,{includePreviousBoot:true});
    if(pending.stopActuator?.kind==='native'||pending.stopHandle||!pending.stopActuator&&proof?.phase==='bound'&&!claudeChild(home,id)){
      const saved=store.claudeRetirement(id),observed=!saved&&this.modStopReservation(member,pending);
      const retirement=saved??(observed&&{memberSessionId:pending.sessionId,reservation:observed.reservation,
        lease:observed.lease,routes:[retirementRoute(observed.source)]});
      if(!retirement)return true;
      const {reservation,lease}=retirement;
      if(reservation.sessionId!==pending.sessionId||retirement.memberSessionId!==pending.sessionId||
        reservation.native?.pid!==pending.source.pid||reservation.native.startedAt!==pending.source.procStart||
        lease?.epoch!==pending.source.bindingEpoch||
        pending.affinity&&!sameDirectory(reservation.configHome,pending.affinity.configHome)||
        pending.stopActuator?.kind==='native'&&(reservation.launchId!==pending.stopActuator.launchId||reservation.handle!==pending.stopActuator.handle)||
        pending.stopHandle&&reservation.handle!==pending.stopHandle)return true;
      if(!saved?.detachedMod)this.updateRetirement(id,{claudeNative:{...retirement,detachedMod:true}});
      if(membership){
        const retirement=store.claudeRetirement(id)!;
        const active=this.releases.get(id);
        if(active)return true;
        const work=Promise.resolve().then(async()=>{
          try{
            await this.releaseClaudeNative(member,retirement,()=>{},true,membership);
            return {notes:[]};
          }catch(error){return {notes:[describeError(error)]};}
        }).finally(()=>{if(this.releases.get(id)===work)this.releases.delete(id);});
        this.releases.set(id,work);
        return (await work).notes.length>0;
      }
      return false;
    }
    return this.detachedMod.patrol(member);
  }

  private servingPriorMod(peer:Peer,refresh:OwnedModRefresh):boolean{
    if(refresh.phase!=='failed'||!refresh.servingPriorMod)return false;
    const ep=currentMemberEndpoint(this.environment.store,peer);
    if(!ep||!matchesModSource(refresh.servingPriorMod,ep)||!ep.modRevision||!this.ownedClaudeLaunchReady(peer))return false;
    const proof=this.claudeOwnedGeneration(peer,ep);
    return !!proof?.proof.configHome&&(!refresh.affinity||sameDirectory(refresh.affinity.configHome,proof.proof.configHome))&&
      matchModRefreshPermissions(refresh.permissions,modRefreshPermissions(ep))==='same';
  }

  private modRefreshRecoveryIncident(peer:Peer,refresh:OwnedModRefresh):ManagedIncident|undefined{
    const incident=refresh.recoveryId&&this.services.managedRecovery.get(peer.id);
    if(incident&&incident.id===refresh.recoveryId&&incident.sessionId===refresh.sessionId&&
      incident.pairId===refresh.roomId&&(incident.membershipId??null)===refresh.membershipId)return incident;
  }

  publicRecoveryIncident(peer:Peer,incident:ManagedIncident):ManagedIncident{
    if(incident.preconditionCode===CLAUDE_RESUME_FLAG_HOLD){
      const refresh=this.ownedModRefresh(peer),ep=currentMemberEndpoint(this.environment.store,peer);
      const alive=!!refresh&&!refresh.committed&&!!ep?.pid&&liveProcess(ep.pid)&&matchesModSource(refresh.source,ep);
      const message=claudeResumeFlagCopy(incident.precondition??'',alive).zh;
      return{...incident,launchPark:undefined,precondition:message,error:message};
    }
    const refresh=this.ownedModRefresh(peer)??this.unprovenModResume(peer);
    if(!incident.ownedModRefreshProjection||refresh?.recoveryId!==incident.id||!this.modRefreshRecoveryIncident(peer,refresh))return incident;
    if(incident.state==='unknown'&&(refresh.code===MOD_RESUME_IDENTITY_HOLD||!refresh.launchOutcomeUnknown&&this.pendingClaudeLaunch(peer.id))){
      const projection=this.modLaunchStatusView(peer,refresh);
      const notice=incident.notice?{...incident.notice,user_step:projection.user_step,nxbridge_did:projection.status_text?.zh??incident.notice.nxbridge_did}:undefined;
      return{...incident,state:'blocked',notice,launchPark:undefined,preconditionCode:projection.hold_code,precondition:projection.reason,error:undefined};
    }
    const view=modRefreshRecoveryReason(incident.preconditionCode??(refresh?.recoveryId===incident.id?refresh.failureCause:undefined));
    const userStep=recoveryUserStep(this.environment.store,peer,{...incident,precondition:view.reason});
    const notice=incident.notice?{...incident.notice,user_step:userStep,
      nxbridge_did:['restored same session; no task replayed','read-only reconciliation'].includes(incident.notice.nxbridge_did)?incident.notice.nxbridge_did:view.reason}:undefined;

    return{...incident,notice,launchPark:undefined,
      preconditionCode:incident.preconditionCode?view.code:undefined,
      precondition:incident.precondition?view.reason:undefined,error:incident.error?view.reason:undefined,
      attempts:incident.attempts.map(row=>row.error?{...row,error:modRefreshRecoveryReason().reason}:row)};
  }

  private modStopForStatus(peer:Peer,value:OwnedModRefresh):OwnedModRefresh{
    if(!value.stopHandle||!modStopUnsettled(value))return value;
    const ep=currentMemberEndpoint(this.environment.store,peer),proof=ep&&this.claudeOwnedGeneration(peer,ep);
    return matchesModSource(value.source,ep)&&proof?.kind==='native'&&proof.proof.handle===value.stopHandle&&
      value.stopActuator?.kind==='native'&&proof.proof.id===value.stopActuator.launchId?value:{...value,stopHandle:undefined};
  }

  private modPlanSuperseded(peer:Peer,value:OwnedModRefresh,endpoint:Endpoint|undefined):boolean{

    if(value.committed||!endpoint)return false;
    const evidence=this.hooks.modEvidence?.(peer);
    return !matchesModSource(value.source,endpoint)||currentMod(endpoint)||!!evidence&&evidence.scope!==value.scope;
  }

  modRefreshStatus(peer:Peer){
    if(peer.host!=='claude'||!this.enabled(peer.id))return;
    const detached=this.detachedMod.status(peer);
    if(detached)return detached;
    if(peer.owner!=='nxbridge')return;
    const value=this.ownedModRefresh(peer)??this.unprovenModResume(peer);
    if(!value)return;
    if(value.code===MOD_RESUME_IDENTITY_HOLD)return this.modLaunchStatusView(peer,value);
    if(!value.committed&&this.modPlanSuperseded(peer,value,currentMemberEndpoint(this.environment.store,peer)))return;
    if(value.servingPriorMod&&value.code==='claude_mod_update_not_loaded'&&
      (value.targetRevision!==MOD_REVISION||value.targetVersion&&value.targetVersion!==VERSION))return;
    const incident=this.modRefreshRecoveryIncident(peer,value);
    if(value.launchOutcomeUnknown&&(!incident||!this.ownedModRefresh(peer)||incident.state!=='unknown')){
      const view=modRefreshStatusView(value,peer.name);
      const step=this.modUnknownLaunchStep(peer,value,incident)!;
      return{...view,user_step:step,status_text:{zh:'后台 Claude 的启动结果尚未确认。'+step,
        en:`Background Claude's launch outcome is unconfirmed. ${this.modUnknownLaunchStep(peer,value,incident,false)}`}};
    }
    if(incident&&value.phase!=='ready'&&(value.launchOutcomeUnknown||!this.pendingClaudeLaunch(peer.id))&&
      ![CLAUDE_RESUME_FLAG_HOLD,'claude_mod_permission_changed','claude_mod_permission_unverified','claude_mod_update_not_loaded','claude_bypass_disabled','claude_inbound_restricted'].includes(value.code??''))return;
    if(value.servingPriorMod&&value.code==='claude_mod_update_not_loaded'&&!this.servingPriorMod(peer,value))
      return modRefreshStatusView({...value,code:'claude_mod_permission_unverified',servingPriorMod:undefined},peer.name);
    if(value.phase!=='waiting')return this.modLaunchStatusView(peer,this.modStopForStatus(peer,value));
    const {store}=this.environment,id=peer.id,endpoint=currentMemberEndpoint(store,peer),background=endpoint?.nativeBackground,health=endpoint?.nativeHealth;
    let code=value.code;
    if(store.cooperationFor(id)?.paused||peer.state==='paused')code='claude_mod_paused';
    else if(this.services.takeovers.get(id))code='claude_mod_takeover';
    else if(peer.state==='needsHuman')code='claude_mod_needs_human';
    else if(this.isPreparing(id)||this.restarting.has(id)||this.restartChecks.has(id))code='claude_mod_operation_pending';
    else if(!endpoint||!matchesModSource(value.source,endpoint)||!this.hooks.modReloadEvidence?.(peer))code='claude_mod_connection_unverified';
    else if(code==='claude_inbox_scheduled_work'&&(!background||!health||background.observedAt<health.lastProgressAt||!background.tasks&&!background.crons))
      code='claude_inbox_idle_unverified';
    return modRefreshStatusView({...value,code},peer.name);
  }

  private async advanceOwnedModRefresh(peer:Peer):Promise<boolean>{
    const {store,home,config,adapters}=this.environment,id=peer.id,pair=store.cooperationFor(id);
    if(!pair||!peer.sessionId||!['root','fork'].includes(peer.kind)||this.hooks.producersPaused())return false;
    let value=ownedModRefresh(store,peer,pair);
    if(!value&&(this.pendingClaudeLaunch(id)||this.pendingClaudeStop(id)))return true;
    if(!this.enabled(id))return !!value?.committed;
    const endpoint=currentMemberEndpoint(store,peer);
    const evidence=()=>this.hooks.modReloadEvidence?.(store.peer(id));
    const needsRestart=(stale:ModReloadEvidence|undefined)=>!!stale&&modReloadNeedsRecovery(store,id,stale,MOD_REVISION);
    if(value&&this.modPlanSuperseded(peer,value,endpoint)){
      writeOwnedModRefresh(store,id,null);value=undefined;
    }
    if(value?.phase==='ready'&&endpoint&&!currentMod(endpoint)&&needsRestart(evidence())){
      writeOwnedModRefresh(store,id,null);value=undefined;
    }
    const retrySync=value?.code==='claude_mod_sync_unavailable'&&!value.committed;
    if(value&&retrySync){
      if((value.retryAt??0)>Date.now())return false;
      value={...value,phase:'waiting',at:Date.now(),code:undefined,failureSource:undefined,retryAt:undefined};
      writeOwnedModRefresh(store,id,value);
    }

    if(value?.phase==='waiting'&&value.launchPark){
      const park=value.launchPark;
      if(this.launchParkHeld(peer,park,park.configHome??'',park.proof??{}))return false;
      this.parkChecks.delete(id);
      value={...value,launchPark:undefined,code:undefined,reason:undefined};
      writeOwnedModRefresh(store,id,value);
    }
    const parked=this.services.managedRecovery.get(id),park=parked?.launchPark;
    if(value?.phase==='waiting'&&value.code===CLAUDE_RESUME_FLAG_HOLD&&park?.code===CLAUDE_RESUME_FLAG_HOLD&&parked?.sessionId===peer.sessionId){
      if(this.launchParkHeld(peer,park,park.configHome??parked.configHome,park.proof??parked.proof))return false;
      this.services.managedRecovery.rearm(parked);this.parkChecks.delete(id);
      if(!value.committed&&endpoint&&matchesModSource(value.source,endpoint))this.services.managedRecovery.settled(parked);
    }
    if(!value){
      const stale=evidence();
      if(!endpoint?.pid||!endpoint.procStart||currentMod(endpoint)||!stale||!needsRestart(stale)||this.hooks.modOperationBlocked?.(peer))return false;
      const startedAt=Date.now();
      value={targetRevision:MOD_REVISION,targetVersion:VERSION,sessionId:peer.sessionId,roomId:pair.id,membershipId:pair.membershipId,
        scope:stale.scope,continuousSince:stale.continuousSince,legacy:reloadOutcome(store,id,MOD_REVISION,stale)?.legacy,
        source:this.modGeneration(peer,endpoint),phase:'waiting',at:startedAt,startedAt};
      writeOwnedModRefresh(store,id,value);
    }
    const initial=value;
    const scopeCurrent=()=>{
      if(this.hooks.producersPaused())return false;
      const current=store.getPeer(id),refresh=current&&this.ownedModRefresh(current);
      return !!current&&current.owner==='nxbridge'&&current.sessionId===peer.sessionId&&store.membershipMatches(id,pair)&&
        refresh?.scope===initial.scope&&JSON.stringify(refresh)===JSON.stringify(value);
    };
    const save=(phase:OwnedModRefresh['phase'],patch:Partial<OwnedModRefresh>={})=>{
      if(!scopeCurrent())return false;
      const next={...value!,phase,at:phase===value!.phase?value!.at:Date.now(),code:undefined,reason:undefined,
        ...(phase!==value!.phase?{retryAt:undefined,retries:undefined}:{}),
        failureSource:undefined,failureCause:undefined,...patch};
      if(phase==='launching'&&patch.launchPendingSince!==undefined||phase==='stopping'&&patch.stopPendingSince!==undefined){
        const {clock}=this.services.runtimeHealth.conditions;
        next.operationSince=clock.sample().now;
        clock.save(next.operationSince);
      }else if(phase==='waiting'||phase==='stopped')delete next.operationSince;
      if(JSON.stringify(next)!==JSON.stringify(value))writeOwnedModRefresh(store,id,next);
      value=next;return true;
    };
    const retryLater=(code:string|undefined,reason?:string)=>{
      const retries=Math.min((value!.retries??0)+1,5),retryAt=Date.now()+Math.min(60000,5000*2**(retries-1));
      save(value!.phase,{...value,code,reason,retryAt,retries});
    };
    const fail=(code:string,reason:string|undefined,failureSource?:OwnedModRefresh['failureSource'],failureCause?:string)=>{
      save('failed',{code,reason,failureSource,failureCause,...(code==='claude_mod_sync_unavailable'?{retryAt:Date.now()+60_000}:{})});
      if(scopeCurrent()&&!(retrySync&&code==='claude_mod_sync_unavailable')){
        const view=modRefreshStatusView(value!);
        store.event('claude.mod_restart.failed',{peerId:id,target:value!.targetRevision,code:view.hold_code,reason:view.reason});
      }
    };
    const handToRecovery=(code:string,reason:string|undefined,exited?:OwnedModRefresh['replacement'])=>{
      if(!scopeCurrent())return;

      store.transaction(()=>{
        const current=store.peer(id),previous=exited&&this.modRefreshRecoveryIncident(current,value!);
        if(exited){
          this.closeModGeneration(current,pair.membershipId,exited);
          if(previous?.state==='ready')this.services.managedRecovery.settled(previous,new BridgeError(code,'已接回的 Claude 原生代次已退出。'));
        }
        const associated=this.modRefreshRecoveryIncident(store.peer(id),value!);
        const incident=associated&&associated.state!=='closed'?associated:this.recoveryIncident(store.peer(id),pair);
        if(!incident.ownedModRefreshProjection){
          this.environment.store.setSetting(managedRecoveryKey(id),{...incident,ownedModRefreshProjection:true});
        }
        save('failed',{code,reason,failureSource:'exited',recoveryId:incident.id,
          ...(exited?{replacement:undefined,servingPriorMod:undefined,retryAt:undefined,retries:undefined}:{})});
      });
    };
    const replacementGeneration=(ep:Endpoint|undefined)=>ep?.mode==='claude-inbox'&&ep.pid&&ep.procStart&&
      (ep.pid!==initial.source.pid||ep.procStart!==initial.source.procStart);
    const replacement=(ep:Endpoint|undefined)=>ep?.bindingEpoch&&replacementGeneration(ep);
    const replacementProof=(current:Peer,ep:Endpoint|undefined)=>{
      if(!ep||!replacement(ep))return;
      const proof=this.claudeOwnedGeneration(current,ep);
      if(proof?.proof.configHome&&(!value?.affinity?.configHome||sameDirectory(proof.proof.configHome,value.affinity.configHome)))return proof;
    };
    const replacementPolicy=(current:Peer,ep:Endpoint|undefined)=>{
      if(!ep||!replacementProof(current,ep))return;
      const result=matchModRefreshPermissions(value?.permissions,modRefreshPermissions(ep));
      return result==='same'&&!this.ownedClaudeLaunchReady(current)?'pending':result;
    };
    const ready=()=>{
      const current=store.peer(id),ep=currentMemberEndpoint(store,current);

      const permissions=replacementPolicy(current,ep);
      if(!permissions)return false;
      if(permissions!=='same'){
        if(permissions==='changed'&&value?.code!=='claude_mod_permission_changed')
          fail('claude_mod_permission_changed',undefined,'exited');
        else if(permissions==='pending'&&currentMod(ep)&&value?.phase!=='failed'&&value?.code!=='claude_mod_permission_unverified')
          save('verifying',{code:'claude_mod_permission_unverified',reason:'新连接已加载当前插件，正在核对原会话的权限和入站策略。'});
        return false;
      }
      if(!currentMod(ep)&&!(initial.targetRevision!==MOD_REVISION&&ep?.modRevision===initial.targetRevision))return false;
      return true;
    };
    const canReconcile=()=>scopeCurrent()&&this.claudeRestartAuthority(peer,pair,!!value!.committed);
    const recovery=this.modRefreshRecoveryIncident(peer,value);
    const observeRoomStability=pair.kind==='room'&&recovery?.state==='ready'&&endpoint?
      this.services.managedRecovery.stabilityProbe(peer,pair,endpoint,recovery):undefined;
    let liveReplacement:OwnedModRefresh['replacement'];
    const keepPriorMod=async(ep:Endpoint)=>{
      const alreadyServing=!!value!.servingPriorMod&&matchesModSource(value!.servingPriorMod,ep)&&this.servingPriorMod(peer,value!);
      if(alreadyServing&&!observeRoomStability)return true;
      if(!ep.modRevision||(value!.retryAt??0)>Date.now())return false;
      const serving=this.modGeneration(peer,ep);
      const address=ep.address;
      let reachable=false;
      try{reachable=(await this.services.runtimeHealth.probeRuntime(peer,!alreadyServing)).state==='reachable';}
      catch(error){
        observeRoomStability?.(false);
        if(!alreadyServing&&canReconcile())retryLater(value!.code,describeError(error).slice(0,1200));
        return false;
      }
      if(!canReconcile()){observeRoomStability?.(false);return false;}
      const current=store.peer(id),active=currentMemberEndpoint(store,current);
      const sameRoute=!!active?.modRevision&&active.address===address&&matchesModSource(serving,active)&&replacementPolicy(current,active)==='same';
      observeRoomStability?.(reachable&&sameRoute&&!!liveReplacement&&matchesModSource(liveReplacement,active));
      if(!sameRoute||!reachable){
        if(!alreadyServing)retryLater(value!.code,value!.reason);
        return alreadyServing&&sameRoute;
      }
      const updated=ready();
      if(updated)save('ready',{servingPriorMod:undefined});
      else if(!alreadyServing)save('failed',{code:'claude_mod_update_not_loaded',failureSource:'exited',servingPriorMod:serving,retryAt:undefined,retries:undefined});
      return true;
    };
    const probeLateStop=value.phase==='failed'&&value.code==='claude_mod_stop_unconfirmed';
    const observeLateLaunch=value.phase==='failed'&&value.committed&&!probeLateStop;
    if(value.phase==='ready')return false;
    if(value.committed&&endpoint&&replacementProof(peer,endpoint)&&(!value.replacement||!matchesModSource(value.replacement,endpoint)))
      save(value.phase,{...value,replacement:this.modGeneration(peer,endpoint)});

    const observeStop=()=>{
      if(!canReconcile())
        throw new BridgeError('session_changed','更新插件期间原会话、房间或后台归属已改变。');
    };
    const guard=()=>{
      observeStop();

      if(this.hooks.modOperationBlocked?.(store.peer(id),true))
        throw new BridgeError('claude_mod_operation_pending','等待原窗口结束插件重载、上下文压缩或消息提交。');
    };
    const resume=async()=>{
      await this.prepare(store.peer(id),{modRefresh:{affinity:value!.affinity,guard,claim:(workerLaunchId,selection)=>{
        if(value!.phase!=='stopped')throw new BridgeError('claude_mod_restart_pending','原会话已有未结算的启动请求，等待核验。');
        if(workerLaunchId!==undefined&&(!validModUuid(workerLaunchId)||!selection?.workerExecutable))
          throw new BridgeError('claude_launch_unverified','无法确认本次 worker 的启动编号和入口，未提交启动。');
        const active=store.endpoint(id);
        if(active)throw new BridgeError('session_changed','原会话已重新发布连接，等待核验当前进程。');
        const native=nativeOwnership(home,id);
        const launchPendingSince=Date.now();
        if(!save('launching',{launchPendingSince,stopPendingSince:undefined,backgroundStartedAt:launchPendingSince,actionScope:currentWindowScope(),
          ...(workerLaunchId?{workerLaunchId,...selection}:native?.phase==='intent'&&native.sessionId===peer.sessionId?{nativeLaunchId:native.id}:{})}))
          throw new BridgeError('session_changed','登记启动前原会话或成员资格已改变，未提交启动。');
      }}},pair.kind==='room'?pair:undefined);
      if(!this.pendingClaudeLaunch(id)){

        save('verifying',{code:store.endpoint(id)?undefined:'plugin_unavailable'});
        if(ready())save('ready');
      }
    };
    const stopped=async(confirmedNative=false)=>{
      const state=(await probeProcesses([initial.source]))[0];observeStop();
      if(state!=='dead'){
        const failureSource=state==='alive'?'running':'exit_unverified';
        if(value!.phase!=='failed'&&Date.now()-value!.at>=MOD_RELOAD_SETTLE_MS)fail('claude_mod_stop_unconfirmed',value!.reason,failureSource);
        else if(value!.phase==='failed'&&value!.failureSource!==failureSource)
          save('failed',{code:value!.code,reason:value!.reason,failureSource});
        return false;
      }

      const successor=confirmedNative&&replacementProof(store.peer(id),store.endpoint(id));
      if(value!.stopActuator?.kind==='native'&&!successor){
        const initialReservation=this.modStopReservation(peer,value!);
        if(!initialReservation){
          if(value!.phase!=='failed'&&Date.now()-value!.at>=MOD_RELOAD_SETTLE_MS)
            fail('claude_mod_stop_unconfirmed','缺少原生停止回执所需的配置目录、执行器或原窗口代次。','exit_unverified');
          return false;
        }
        const {reservation,legacy,lease,source}=initialReservation;
        const check=()=>{
          observeStop();
          const fresh=this.modStopReservation(store.peer(id),value!);
          if(!fresh||JSON.stringify(fresh.reservation)!==JSON.stringify(reservation)||fresh.legacy!==legacy||
            JSON.stringify(fresh.lease)!==JSON.stringify(lease)||retirementRoute(fresh.source)!==retirementRoute(source))
            throw new BridgeError('retirement_authority_changed','原生停止回执与当前窗口归属不符，保留后继窗口。');
        };
        let terminal=false;
        try{
          await adapters.claude.release(peer,undefined,{guard:check,observeStopOnly:true,legacyStopObservation:legacy,
            generation:{kind:'native',peerId:id,...reservation},
            settled:receipt=>{terminal=!!receipt;}});
          if(terminal)check();
        }catch(error){
          if(!(error instanceof BridgeError)||!['claude_native_retirement_waiting','process_record_changed','retirement_authority_changed'].includes(error.code))
            throw error;
          terminal=false;
        }
        if(!terminal)return false;
      }
      store.transaction(()=>{
        this.closeModGeneration(peer,pair.membershipId,initial.source);
        save('stopped',{stopPendingSince:undefined});
      });
      return true;
    };
    const retryStopEvidence=(ep:Endpoint|undefined):boolean=>{
      const stale=evidence();
      return !!ep&&!!ep.modRevision&&!currentMod(ep)&&stale?.scope===initial.scope&&needsRestart(stale)&&
        initial.continuousSince!==undefined&&stale.continuousSince===initial.continuousSince&&
        matchesModSource(initial.source,ep)&&matchModRefreshPermissions(value!.permissions,modRefreshPermissions(ep))==='same';
    };
    let cache:Extract<ClaudeModSyncResult,{status:'synced'}>|undefined;
    const sync=async(configHome:string,check:()=>void)=>{
      const result=await this.hooks.modCacheSync?.(configHome,check);
      if(result?.status==='synced'){
        if(!value!.committed||result.generation===value!.cacheGeneration){cache=result;return true;}
        return false;
      }
      check();
      if(value!.committed)retryLater(value!.code,value!.reason);
      else if(result?.status==='unavailable')fail('claude_mod_sync_unavailable',undefined,'not_stopped');
      else retryLater(result?.status==='locked'?'claude_mod_sync_locked':'claude_mod_sync_pending');
      return false;
    };
    const verifyCache=()=>!!cache&&(cache.verify?.()??true);
    try{
      const priorReplacement=value.replacement;
      if(value.committed&&value.phase!=='stopping'&&!probeLateStop){
        if(priorReplacement&&(!endpoint||matchesModSource(priorReplacement,endpoint))){
          if(this.preparing.has(id)||this.restarting.has(id)||this.restartChecks.has(id)||!canReconcile()){observeRoomStability?.(false);return true;}
          const [state]=await probeProcesses([priorReplacement]);
          if(this.preparing.has(id)||this.restarting.has(id)||this.restartChecks.has(id)||!canReconcile()){observeRoomStability?.(false);return true;}
          const fresh=store.endpoint(id);
          if(fresh&&!matchesModSource(priorReplacement,fresh)){observeRoomStability?.(false);return true;}
          if(state==='dead'){
            handToRecovery('claude_mod_launch_failed',value.reason,priorReplacement);return true;
          }
          if(state!=='alive'){observeRoomStability?.(false);return true;}
          liveReplacement=priorReplacement;
        }
        if(ready()){

          save('ready',{servingPriorMod:undefined});return false;
        }
        if(value.servingPriorMod&&this.servingPriorMod(store.peer(id),value)&&needsRestart(evidence())){

          const generation=claudeModInstallationGeneration(home);
          if(value.targetRevision!==MOD_REVISION||value.targetVersion&&value.targetVersion!==VERSION||
            generation&&generation!==value.cacheGeneration){
            writeOwnedModRefresh(store,id,null);return false;
          }
        }
      }
      if(recovery){
        if(this.preparing.has(id)||this.isRestarting(id)||this.restartChecks.has(id)||!canReconcile()){observeRoomStability?.(false);return true;}
        if(endpoint&&replacement(endpoint)){
          const policy=replacementPolicy(peer,endpoint);
          if(policy==='same')return !await keepPriorMod(endpoint);
          observeRoomStability?.(false);
          const code=policy==='changed'?'claude_mod_permission_changed':'claude_mod_permission_unverified';
          if(value.code!==code)save('failed',{code,failureSource:'exited'});
        }else{
          observeRoomStability?.(false);

          if(!this.blockUnresolvedNativeLaunch(peer))await this.recover(peer);
        }
        return true;
      }
      if(value.phase==='failed'&&!probeLateStop&&!observeLateLaunch)return !!value.committed;
      if(this.preparing.has(id)||this.restarting.has(id)||this.restartChecks.has(id)||!canReconcile())return !!value.committed;
      if(!probeLateStop&&(value.retryAt??0)>Date.now())return !!value.committed;
      if(value.phase==='waiting'){
        const stale=evidence();
        if(!endpoint||!matchesModSource(value.source,endpoint))return false;
        if(stale&&stale.scope!==value.scope){writeOwnedModRefresh(store,id,null);return false;}
        if(!stale||!needsRestart(stale))return false;
        if(stale.continuousSince!==value.continuousSince)save('waiting',{...value,continuousSince:stale.continuousSince});
        let affinity:OwnedModRefresh['affinity'];
        let permissions=modRefreshPermissions(endpoint);
        if(!permissions){
          if(value.code!=='claude_mod_permission_unverified')save('waiting',{code:'claude_mod_permission_unverified',reason:'等待原后台发布可核验的原生权限和入站策略。'});
          return false;
        }
        await this.restartIdleClaude(peer,endpoint,pair,{
          modRefresh:true,sync,verifyCache,
          blocked:(code,reason)=>{if(value?.code!==code||value.reason!==reason)save('waiting',{code,reason});},
          check:()=>{const fresh=evidence(),ep=store.endpoint(id);
            if(!scopeCurrent()||fresh?.scope!==initial.scope||fresh.continuousSince!==stale.continuousSince||!needsRestart(fresh)||!ep||currentMod(ep))
              throw new BridgeError('session_changed','当前插件或过期证据已改变，未停止原会话。');
            const observed=modRefreshPermissions(ep);
            if(matchModRefreshPermissions(permissions,observed)!=='same')
              throw new BridgeError('claude_mod_permission_unverified','原生权限或入站策略的证据已变化，等待重新核验。');
            permissions=observed;},
          prepared:(_profile,source)=>{affinity=source;},
          commit:stopActuator=>{
            const proof=this.claudeOwnedGeneration(peer,endpoint);
            const backgroundStartedAt=proof?.kind==='native'?proof.proof.createdAt:ownedProcesses(home).records.find(row=>
              row.role==='claude-worker'&&row.peerId===id&&row.identity.pid===proof?.proof.worker?.pid&&row.identity.startedAt===proof.proof.worker.startedAt)?.createdAt;
            save('stopping',{affinity,permissions,committed:true,stopAttempts:1,stopPendingSince:Date.now(),cacheGeneration:cache!.generation,
              actionScope:currentWindowScope(),backgroundStartedAt,
              stopActuator,stopHandle:stopActuator?.kind==='native'?stopActuator.handle:undefined});
            if(stopActuator?.kind==='child')this.transportMigrations.claimWithChildRefresh(peer,endpoint,pair.id);
          },
          resume:async confirmedNative=>{
            if(!value!.committed)save('stopping',{affinity,permissions,committed:true,stopPendingSince:Date.now(),cacheGeneration:cache!.generation});
            if(!await stopped(confirmedNative))return;
            if(replacement(store.endpoint(id))){
              save('verifying');
              if(ready())save('ready');
            }
            else await resume();
          }
        });
      }else if(value.phase==='stopping'||value.phase==='stopped'||probeLateStop){
        if(value.phase!=='stopped'&&!await stopped()){
          const fresh=currentMemberEndpoint(store,store.peer(id));
          if(value.phase==='failed'&&value.failureSource==='running'&&(value.stopAttempts??1)<2&&fresh&&
            (value.retryAt??0)<=Date.now()&&retryStopEvidence(fresh)){

            await this.restartIdleClaude(peer,fresh,pair,{
              modRefresh:true,sync,verifyCache,blocked:()=>{},prepared:()=>{},retry:value,
              check:()=>{if(!retryStopEvidence(currentMemberEndpoint(store,store.peer(id))))
                throw new BridgeError('session_busy','当前插件、原进程的工作状态或权限已有变化，等待重新核验。');},
              commit:()=>save('stopping',{stopAttempts:2,at:Date.now()}),
              resume:async confirmedNative=>{
                if(!await stopped(confirmedNative))return;
                if(replacement(store.endpoint(id))){save('verifying');if(ready())save('ready');}
                else await resume();
              }
            });
          }
          return true;
        }
        if(replacement(store.endpoint(id))){
          save('verifying');
          if(ready()){save('ready');return false;}
          return true;
        }
        const release=this.holdRestart(id);this.restoringMembers.add(id);
        try{await resume();}finally{release();this.restoringMembers.delete(id);}
      }else{
        if(!endpoint&&value.phase==='verifying'){
          await this.reconcileModLaunch(peer,false,value);return true;
        }
        if(replacement(endpoint)&&currentMod(endpoint)&&!this.ownedClaudeLaunchReady(peer)){
          try{await this.verifyOwnedClaudeLaunch(id,false);}catch(error){
            const code=(error as BridgeError).code;
            if(['claude_bypass_disabled','claude_inbound_restricted'].includes(code)&&replacementProof(store.peer(id),store.endpoint(id))){
              if(value.code!==code)fail(code,undefined,'exited');
              return true;
            }
            if(!observeLateLaunch)save(value.phase,{code,reason:describeError(error).slice(0,1200)});
          }
          if(ready()){save('ready');return false;}
        }
        if(endpoint?.modRevision&&replacementPolicy(peer,endpoint)==='same'&&
          (value.phase==='failed'||Date.now()-value.at>=MOD_RELOAD_SETTLE_MS)&&await keepPriorMod(endpoint))return false;
        if(Date.now()-value.at>=MOD_RELOAD_SETTLE_MS&&this.ownedModRefresh(store.peer(id))?.phase!=='failed'){
          fail('claude_mod_relaunch_unconfirmed',value.reason,'exited',value.code);
        }
      }
    }catch(error){
      if(this.hooks.producersPaused()||handoffRefused(error))return !!value!.committed;
      const code=(error as BridgeError).code??'claude_mod_restart_failed',reason=describeError(error).slice(0,1200);
      const phase=value!.phase;
      const pending=this.pendingClaudeLaunch(id),latest=store.getPeer(id);
      if(phase==='launching'&&ownedCreationWasAbsent(error)&&latest&&JSON.stringify(pending)===JSON.stringify(value)){
        await this.reconcileModLaunch(latest,true);return !!this.pendingClaudeLaunch(id);
      }
      if(!scopeCurrent())return false;
      if(!this.enabled(id)||code==='member_disabled'||code==='host_disabled')return !!value!.committed;
      if(phase==='stopped'&&code==='claude_mod_operation_pending')return true;
      const prerequisite=localClaudePrerequisite(error);
      if(phase==='waiting'&&prerequisite){
        if(this.claudeRestartAuthority(peer,pair))save('waiting',{code,launchPark:prerequisite,retryAt:undefined,retries:undefined});
      }else if(phase==='waiting'&&code===CLAUDE_RESUME_FLAG_HOLD){
        if(this.claudeRestartAuthority(peer,pair)){
          const incident=this.recoveryIncident(peer,pair),parked=parkLaunchFailure(error,home,config,peer,incident.configHome,incident.proof);
          this.services.managedRecovery.blocked(incident,error,parked);
          save('waiting',{code,reason,retryAt:undefined,retries:undefined});
        }
      }else if(phase==='waiting'&&!['session_not_found','claude_idle_stop_unsupported'].includes(code)){
        if(this.claudeRestartAuthority(peer,pair))retryLater(code,reason);
      }else if(phase==='stopping'&&value!.stopActuator?.kind==='child'&&(value!.stopAttempts??1)===1&&error instanceof BridgeError&&code==='session_busy'){
        save('waiting',{committed:undefined,stopAttempts:undefined,stopPendingSince:undefined,stopHandle:undefined,stopActuator:undefined,code,reason});
        retryLater(code,reason);
      }else if(probeLateStop&&phase==='failed')retryLater(value!.code,value!.reason);
      else if(phase==='launching'&&['claude_bypass_disabled','claude_inbound_restricted'].includes(code)&&replacementProof(store.peer(id),store.endpoint(id))){
        fail(code,undefined,'exited');
      }else if(phase==='stopping'||phase==='launching'){
        if(value!.code!==code||value!.reason!==reason)save(phase,{code,reason});
      }else if(code!=='session_changed'||this.claudeRestartAuthority(peer,pair)){
        if(phase==='stopped')handToRecovery(code,reason);
        else fail(code,reason,phase==='waiting'?'not_stopped':phase==='verifying'?'exited':value!.failureSource);
      }
    }
    const latest=this.ownedModRefresh(store.peer(id));
    return !!latest?.committed&&latest.phase!=='ready';
  }

  schedulePairedRecovery(id:string,hasPending:boolean):Promise<boolean>{
    const {store}=this.environment,pending=this.memberRecoveries.get(id);
    if(pending){

      if(!store.membershipMatches(id,pending.membership))pending.next={hasPending:hasPending||!!pending.next?.hasPending};
      return pending.work;
    }
    if(roomDeletionHeld(store,id)||this.services.deletedSessions.availability.held(id))return Promise.resolve(false);
    if(this.hooks.producersPaused()||(this.hooks.startupRecoveryBlocked??this.hooks.startupBlocked)?.(id))return Promise.resolve(false);
    const peer=this.environment.store.getPeer(id);

    if(peer?.host==='codex'&&peer.owner==='nxbridge'&&peer.sessionId&&(peer.pauseReason==='restart_incomplete'||this.hooks.codexHookHold?.(id)==='restart_incomplete'||codexRestartPending(this.environment.home,id,peer.sessionId)))this.restoringMembers.add(id);
    const membership=store.cooperationFor(id);
    const finish=()=>{
      const current=this.memberRecoveries.get(id);
      if(current?.work!==work)return;
      this.memberRecoveries.delete(id);
      if(!this.modRefreshPreflights.has(id))this.restoringMembers.delete(id);
      return current.next;
    };
    const work:Promise<boolean>=this.pumpStage('member_recovery:'+id,()=>this.recoverPairedPeer(id,hasPending,membership)).then(result=>{
      const next=finish();
      return next&&!this.hooks.stopped()?this.schedulePairedRecovery(id,next.hasPending):result;
    },error=>{finish();throw error;});
    this.memberRecoveries.set(id,{work,membership});return work;
  }

  queuedRecoveryDue(id:string,recheck?:(at:number)=>void):boolean{
    const {store}=this.environment;
    if(this.services.deletedSessions.availability.held(id))return false;
    const peer=store.getPeer(id),pair=store.pairFor(id),membership=store.cooperationFor(id);
    if(!peer||!membership||membership.paused||!this.enabled(id)||peer.host==='agy'||membership.kind==='room'&&(peer.host!=='codex'||!peer.sessionId)||pair&&(!this.enabled(pair.claude)||!this.enabled(pair.codex))||['paused','needsHuman'].includes(peer.state)
      ||claudeAutoHolds(store,peer)||store.setting('managedSessionConflict:'+id))return false;

    if(this.memberRecoveries.has(id)||!store.faults.ready('member_recovery:'+id)||this.hooks.startupRecoveryBlocked?.(id)
      ||this.preparing.has(id)||this.isRetiring(id)||this.isRestarting(id)){recheck?.(0);return false;}
    const hosting=hostingRecord(store,peer);
    if(membership.kind==='room'&&formationActivation(store,id,membership)||hosting?.released||hosting?.launchPark||this.services.takeovers.get(id))return false;
    const nextAt=Math.max(this.recoveryAt.get(id)??0,hosting?.nextAt??0);
    if(nextAt>Date.now()){recheck?.(nextAt);return false;}
    const endpoint=store.endpoint(id);
    if(endpoint?.pendingContext)return false;
    if(endpoint&&this.services.runtimeHealth.runtimeProbeDue(peer,endpoint,recheck))return true;
    const incident=this.services.managedRecovery.get(id);
    if(incident&&incident.state!=='closed'&&incident.state!=='ready')return this.services.managedRecovery.due(incident,recheck);
    if(!peer.sessionId){
      if(peer.owner!=='nxbridge'||peer.host==='codex'&&(endpoint||store.bindings.current(id)))return false;
      return !peer.launchFailure||!!pair&&peer.host==='codex'&&peer.launchFailure.unsubmittedPairId!==pair.id&&!!this.pairedSubmission(id,partnerOf(pair,id));
    }
    if(peer.owner==='nxbridge')return !endpoint||peer.state==='offline'
      ||peer.host==='codex'&&endpoint.mode==='app-server'&&!endpoint.daemon&&!this.environment.adapters.codex.hasSubscription(peer,endpoint);
    return peer.host==='codex'&&!endpoint&&!store.setting('legacyTakeoverNeedsUser:'+id);
  }
  deferRecoveryDelivery(id:string,recovery:Promise<boolean>):typeof SKIPPED{
    if(!this.recoveryDeliveryWaits.has(recovery)){
      this.recoveryDeliveryWaits.add(recovery);
      void recovery.then(ready=>{
        this.recoveryDeliveryWaits.delete(recovery);
        if(ready&&!this.hooks.producersPaused())this.hooks.wakeDelivery(id);
      });
    }
    return SKIPPED;
  }
  schedulePairedRecoveries(targets?:ReadonlySet<string>):Map<string,Promise<boolean>>{
    const recoveries=new Map<string,Promise<boolean>>();

    const {store}=this.environment;
    store.faults.sync('member_recovery_schedule',()=>store.withObservation(()=>{

      const {accepted,pairs,room}=store.readSnapshot(()=>({
        accepted:targets?undefined:new Set(store.pendingRecipients()),pairs:store.pairs(),room:store.activeGroupMembers(),
      }));
      for(const pair of pairs)for(const id of pairMemberIds(pair))
        recoveries.set(id,this.schedulePairedRecovery(id,targets?.has(id)??this.hooks.queuedDelivery(id,accepted?.has(id))));
      for(const id of room){
        const peer=store.peer(id);

        if(peer.owner==='nxbridge'&&peer.host==='claude')recoveries.set(id,this.schedulePairedRecovery(id,false));
        else if(peer.owner==='nxbridge'&&peer.host==='codex'&&peer.sessionId)
          recoveries.set(id,this.schedulePairedRecovery(id,targets?.has(id)??this.hooks.queuedDelivery(id,accepted?.has(id))));
      }
      for(const id of store.ongoingCodexRecycles())if(!recoveries.has(id))recoveries.set(id,this.schedulePairedRecovery(id,false));
      for(const id of store.ownedModRefreshMembers())if(!recoveries.has(id)&&(this.pendingClaudeLaunch(id)||this.pendingClaudeStop(id)||this.detachedMod.shouldPatrol(id)))
        recoveries.set(id,this.schedulePairedRecovery(id,false));
      this.stopQuestions.patrolUnscheduled(recoveries);
    }));
    return recoveries;
  }
  private rememberManagedLaunch(id:string):void{
    const peer=this.environment.store.peer(id);if(peer.owner!=='nxbridge'||!peer.sessionId)return;
    if(peer.host==='codex'){
      const records=managedRuntimes(this.environment.home),bound=boundCodexRuntime(peer,this.environment.store.endpoints(id),records);
      const runtime=bound?.keeper??runtimeFor(this.environment.home,{peerId:id},records)?.value;
      if(runtime)commitCodexLaunchProof(this.environment.store,peer,runtime);
      return;
    }
    const proof=nativeOwnership(this.environment.home,id);
    if(proof?.phase!=='bound'||proof.releasedToUser||proof.sessionId!==peer.sessionId)return;
    this.environment.store.setSetting('managedLaunchProof:'+id,{sessionId:peer.sessionId,nativeLaunchId:proof.id,configHome:proof.configHome,...claudeRestoreFields(proof),version:proof.hostVersion});
  }
  retirements():Record<string,RetirementRecord>{return this.environment.store.setting<Record<string,RetirementRecord>>(processRetirementsKey)??{};}
  submittedLaunchPending(id:string):boolean{
    const {store,home}=this.environment,peer=store.getPeer(id);
    return !!store.setting(stageKey(id))||!!store.setting(custody(id))||
      !!detachedFormationLaunch(store,id)||implicitPartnerOrigins(store,id).some(({reservation})=>implicitPartnerMayHaveStarted(reservation))||
      peer?.host==='codex'&&!peer.sessionId&&managedRuntimes(home).some(({value})=>value.peerId===id&&!!(value.unregisteredCreation||value.sessionId));
  }
  private saveRetirements(pending:Record<string,RetirementRecord>):void{this.environment.store.setSetting(processRetirementsKey,pending);}
  private markRetiredOffline(id:string):void{
    const {store}=this.environment;
    if(store.peer(id).state!=='paused')store.updatePeer(id,{state:'offline'});
  }
  assertedSession(id:string,handoffId?:string):string|undefined{
    const {store}=this.environment,assertion=store.setting<{sessionId:string;handoffId?:string}>('takeoverAsserted:'+id);
    if(assertion?.sessionId&&assertion.sessionId===store.getPeer(id)?.sessionId&&
      (!handoffId||!assertion.handoffId||assertion.handoffId===handoffId))return assertion.sessionId;

    if(handoffId)return this.pendingClaudeHandback(id);
  }

  retirementHeld(id:string):boolean{
    return !!this.services.takeovers.get(id)||!!this.assertedSession(id)||hasDetachedArchive(this.environment.store,id);
  }
  private reconcileRetirements(pending:Record<string,RetirementRecord>,ids:readonly string[]=Object.keys(pending)){
    const {store}=this.environment,due:string[]=[];
    let changed=false;
    for(const id of ids){
      const record=pending[id];if(!record)continue;
      if(hasDetachedArchive(store,id)){

        const sessionId=!record.takeoverSessionId&&store.getPeer(id)?.sessionId;
        if(sessionId){pending[id]={...record,takeoverSessionId:sessionId};changed=true;}
        continue;
      }
      const lease=this.services.takeovers.get(id),enabled=this.enabled(id);
      const asserted=lease?undefined:this.assertedSession(id),sessionId=lease?.sessionId??asserted;
      let next=enabled&&!asserted?recoverRetirementWait(record):record;
      if(sessionId&&!next.takeoverSessionId)next={...next,takeoverSessionId:sessionId};
      if(next!==record){pending[id]=next;changed=true;}
      if(!enabled||lease||asserted)continue;

      const peer=store.peer(id);
      if(peer.owner!=='nxbridge'||store.cooperationFor(id)||next.takeoverSessionId&&next.takeoverSessionId!==peer.sessionId){
        if(!next.claudeNative){delete pending[id];changed=true;}
        continue;
      }
      const when=next.nextAt===Number.MAX_SAFE_INTEGER?next.recheckAt??0:next.nextAt;
      if(when<=Date.now()&&legacyRetirementHost(peer))due.push(id);
    }
    return{changed,due};
  }
  cancelRetirements(ids:readonly string[]):void{
    const pending=this.retirements();
    for(const id of ids)if(pending[id]&&!pending[id]?.claudeNative&&this.enabled(id)&&!this.retirementHeld(id))delete pending[id];
    this.saveRetirements(pending);
  }
  resetRetirement(id:string):void{
    if(!this.enabled(id)||this.retirementHeld(id))return;
    this.updateRetirement(id,{attempts:0,nextAt:0,recheckAt:undefined,error:undefined,code:undefined,takeoverSessionId:undefined});
  }
  private updateRetirement(id:string,update:Partial<RetirementRecord>):void{
    const pending=this.retirements();
    pending[id]={attempts:0,nextAt:0,...pending[id],...update};
    this.saveRetirements(pending);
  }
  scheduleDueRetirements():void{
    const pending=this.retirements(),{changed,due}=this.reconcileRetirements(pending);
    if(changed)this.saveRetirements(pending);
    if(due.length)this.background('retirements',()=>this.releaseOwnedByMember(due,undefined,true));
  }
  queueRetirements(ids:string[],pinSession=false):string[]{
    const {store}=this.environment;
    const pending=this.retirements();
    const release=ids.filter(id=>canQueueRetirement(store,store.peer(id)));
    for(const id of release){
      const row=pending[id]??={attempts:0,nextAt:0};

      if(!row.takeoverSessionId&&(pinSession||store.setting(retirement(id))||store.setting(custody(id))))
        row.takeoverSessionId=store.peer(id).sessionId??undefined;
    }
    this.reconcileRetirements(pending,release);
    this.saveRetirements(pending);return release.filter(id=>!!pending[id]);
  }
  async releaseOwned(ids:string[]):Promise<string[]>{
    return(await this.releaseOwnedByMember(ids)).flatMap(({notes})=>notes);
  }
  async releaseOwnedByMember(ids:string[],deadline?:number,scheduled=false):Promise<OwnedReleaseResult[]>{
    const {store}=this.environment;
    return Promise.all([...new Set(ids)].map(id=>{
      const peer=store.getPeer(id);
      if(!peer||!legacyRetirementHost(peer))return {notes:[]};
      const active=this.releases.get(id);if(active)return active;
      const detached=peer.owner==='nxbridge'&&!store.cooperationFor(id),enabled=this.enabled(id),record=this.retirements()[id];
      if(scheduled&&!record)return {notes:[]};
      const replacement=peer.host==='claude'&&detached&&(store.setting(stageKey(id))||store.setting(custody(id))||store.setting(retirement(id)));
      if(replacement){
        const release=releaseStatus(store,id);
        if(release?.receipt){
          if(record&&!record.claudeNative)this.cancelRetirements([id]);
          return {notes:store.activeEndpoints(id).length?['已经收到更换后台的结果，还在核对原来的连接是否已断开。']:[]};
        }
        if(!record&&(!release||release.phase==='checkLaunch'))return {notes:['还在核对新后台是否启动，暂时保留它。']};
      }
      const candidate=deletionCustody(store,id);
      if(deletionStage(store,id)||candidate&&(!stageReleasable(store,candidate)||!matchesDeletionLaunch(store,this.environment.home,candidate)))
        return {notes:[]};
      if(detached&&!record)this.queueRetirements([id]);
      if(!enabled||this.retirementHeld(id)){
        return {notes:detached&&enabled?[peer.name+' 的接管窗口尚未核实退出，已保留后台。']:[]};
      }
      if(record?.takeoverSessionId&&record.takeoverSessionId!==peer.sessionId){
        this.cancelRetirements([id]);return {notes:[]};
      }
      if(peer.host==='claude'&&detached&&!replacement&&!this.preparing.has(id)&&!this.restarting.has(id))
        this.fenceClaudeReservation(peer);
      this.retiring.add(id);
      const work=this.releaseMember(id,deadline,scheduled).finally(()=>{this.retiring.delete(id);this.releases.delete(id);});this.releases.set(id,work);return work;
    }));
  }
  private fenceClaudeReservation(peer:Peer):void{
    const {store,home}=this.environment;
    if(store.claudeRetirement(peer.id))return;
    try{
      const proof=nativeOwnership(home,peer.id,{includePreviousBoot:true});
      if(proof?.sessionId!==peer.sessionId)return;
      const retirement=this.newClaudeRetirement(peer,proof);
      if(retirement)this.updateRetirement(peer.id,{claudeNative:retirement});
    }catch{                          }
  }
  private newClaudeRetirement(peer:Peer,native:NativeOwnership|undefined,priorCopy?:NativeOwnership):ClaudeNativeRetirement|undefined{
    const {store,home}=this.environment,id=peer.id;
    if(!peer.sessionId||native?.phase!=='bound'||native.releasedToUser||native.peerId!==id||!native.handle||!native.sessionId||
      claudeChild(home,id)||!sameDirectory(native.home,home))return;
    const initial=store.bindings.current(id),endpoints=store.endpoints(id);
    const route=initial&&endpoints.find(ep=>ep.mode==='claude-inbox'&&matchesClaudeLease(initial,native.sessionId!,ep));
    const leased=!!(initial&&route&&native.native?.pid===initial.pid&&native.native.startedAt===initial.procStart&&
      sameDirectory(native.configHome,initial.configHome)&&(!route.nativeSession?.userSurface||route.nativeSession.userSurface==='composer'));

    const previousRoute=initial&&endpoints.find(ep=>ep.mode==='claude-inbox'&&matchesClaudeLease(initial,peer.sessionId,ep));
    const abandonedCopy=priorCopy?.phase==='bound'&&!priorCopy.releasedToUser&&priorCopy.id!==native.id&&priorCopy.sessionId===peer.sessionId&&
      !!priorCopy.native&&sameDirectory(priorCopy.configHome,native.configHome);
    const preserveLease=!!(abandonedCopy&&
      initial&&previousRoute&&(!previousRoute.nativeSession?.userSurface||previousRoute.nativeSession.userSurface==='composer')&&
      priorCopy!.native?.pid===initial.pid&&priorCopy!.native.startedAt===initial.procStart&&sameDirectory(priorCopy!.configHome,initial.configHome));
    const routes=endpoints.filter(ep=>ep.active||leased&&ep===route);
    const sourceRoute=(ep:Endpoint)=>!!abandonedCopy&&ep.mode==='claude-inbox'&&!!ep.configHome&&sameDirectory(ep.configHome,priorCopy!.configHome)&&
      ep.pid===priorCopy!.native!.pid&&ep.procStart===priorCopy!.native!.startedAt&&(!ep.nativeSession?.userSurface||ep.nativeSession.userSurface==='composer');
    if(initial&&!leased&&!preserveLease||routes.some(ep=>!sourceRoute(ep)&&
      (ep.mode!=='claude-inbox'||!ep.configHome||!sameDirectory(ep.configHome,native.configHome)||ep.pid!==native.native?.pid||ep.procStart!==native.native?.startedAt)))return;
    const {key,epoch,sessionId,pid,procStart,configHome}=initial??{};
    return{
      memberSessionId:peer.sessionId,reservation:{launchId:native.id,handle:native.handle,sessionId:native.sessionId,
        configHome:native.configHome,bootId:native.bootId,native:native.native},
      ...(key&&epoch&&sessionId&&pid&&procStart&&configHome?{lease:{key,epoch,sessionId,pid,procStart,configHome}}:{}),
      ...(preserveLease?{preserveLease:true}:{}),
      routes:routes.map(retirementRoute),
    };
  }
  private async releaseClaudeNative(peer:Peer,retirement:ClaudeNativeRetirement,finishReservations:()=>void,
    observeStopOnly=false,membership?:CooperationMembership,deadline?:number):Promise<void>{
    const {store,adapters}=this.environment,id=peer.id,{reservation,lease,routes}=retirement;
    const pending=retirement.detachedMod?this.pendingClaudeStop(id):undefined;
    const observation=pending&&!retirement.settled?this.modStopReservation(peer,pending):undefined;
    const changed=()=>new BridgeError('retirement_authority_changed','成员归属已变化，保留后台。');
    const competitors=()=>store.peersForSession('claude',reservation.sessionId).flatMap(other=>other.id===id?[]:
      store.endpoints(other.id).filter(ep=>ep.active&&ep.configHome&&sameDirectory(ep.configHome,reservation.configHome)&&
        !(reservation.sessionId!==retirement.memberSessionId&&!store.cooperationFor(other.id)&&ep.mode==='claude-inbox'&&
          ep.pid===reservation.native?.pid&&ep.procStart===reservation.native?.startedAt)));
    const key=(ep:Endpoint)=>JSON.stringify([ep.peerId,retirementRoute(ep)]);
    const dead=new Set<string>();
    const guard=()=>{
      const member=store.getPeer(id),binding=store.bindings.current(id),record=store.claudeRetirement(id);
      if(retirement.detachedMod&&this.hooks.producersPaused()||JSON.stringify(record)!==JSON.stringify(retirement)||member?.owner!=='nxbridge'||member.sessionId!==retirement.memberSessionId||
        !this.enabled(id)||!store.membershipMatches(id,membership)||this.retirementHeld(id)||hostingRecord(store,member)?.released||
        store.setting('managedSessionConflict:'+id)||this.pendingClaudeLaunch(id)||
        (retirement.detachedMod?JSON.stringify(this.pendingClaudeStop(id))!==JSON.stringify(pending):!observeStopOnly&&this.pendingClaudeStop(id))||
        (retirement.settled&&!retirement.preserveLease||!lease?!!binding:!binding||binding.key!==lease.key||
          !matchesClaudeLease(binding,lease.sessionId,{bindingEpoch:lease.epoch,pid:lease.pid,procStart:lease.procStart})||
          !sameDirectory(binding.configHome,lease.configHome))||
        store.endpoints(id).some(ep=>ep.active&&!routes.includes(retirementRoute(ep))))
        throw changed();
      if(retirement.detachedMod&&!retirement.settled){
        const fresh=pending&&this.modStopReservation(member,pending);
        if(!observation||!fresh||fresh.legacy!==observation.legacy||retirementRoute(fresh.source)!==retirementRoute(observation.source)||
          fresh.reservation.launchId!==reservation.launchId||fresh.reservation.handle!==reservation.handle||
          fresh.reservation.sessionId!==reservation.sessionId||!sameDirectory(fresh.reservation.configHome,reservation.configHome)||
          !fresh.legacy&&fresh.reservation.bootId!==reservation.bootId||
          fresh.reservation.native?.pid!==reservation.native?.pid||fresh.reservation.native?.startedAt!==reservation.native?.startedAt)
          throw new BridgeError('claude_native_retirement_waiting','原生停止回执与当前窗口归属不符，保留预约并等待核验。');
      }
      if(!retirement.settled&&competitors().some(ep=>!dead.has(key(ep))))
        throw new BridgeError('claude_native_retirement_waiting','同一 Claude 会话还有窗口或后台待核验，未停止原预约。');
    };
    if(!retirement.settled){
      const known=competitors().filter((ep):ep is Endpoint&{pid:number;procStart:string}=>!!ep.pid&&!!ep.procStart);
      if(known.length){
        const states=await probeProcesses(known,undefined,deadline);
        for(const [index,ep] of known.entries())if(states[index]==='dead')dead.add(key(ep));
      }
    }
    guard();
    if(!retirement.settled){
      const target={...peer,sessionId:reservation.sessionId};
      await adapters.claude.release(target,undefined,{generation:{kind:'native',peerId:id,...reservation},guard,
        observeStopOnly:observeStopOnly||retirement.stopAcknowledged===true||this.retirements()[id]?.nextAt===Number.MAX_SAFE_INTEGER,deadline,
        legacyStopObservation:observation?.legacy,
        acknowledgeStop:()=>{
          guard();retirement.stopAcknowledged=true;this.updateRetirement(id,{claudeNative:retirement});
        },
        settled:receipt=>{
          if(!receipt)return;
          store.transaction(()=>{
            guard();
            const current=store.bindings.current(id);
            if(current&&!retirement.preserveLease)store.bindings.save({...current,active:false});

            for(const ep of store.endpoints(id)){
              if(!routes.includes(retirementRoute(ep))&&!(observation&&sameNativeEndpoint(ep,observation.source)))continue;
              if(retirement.preserveLease&&matchesClaudeLease(current,retirement.memberSessionId,ep))continue;
              if(reservation.native&&reservation.native.pid===ep.pid&&reservation.native.startedAt===ep.procStart)
                closeVerifiedEndpoint(store,pending?pending.membershipId:membership?.membershipId,ep,reservation.sessionId);
              else if(!reservation.native)store.deactivate(id,ep.epoch);
            }
            if(!store.endpoint(id))this.markRetiredOffline(id);
            finishReservations();
            this.updateRetirement(id,{claudeNative:{...retirement,settled:receipt}});
          });
          retirement.settled=receipt;
        }});
      if(!retirement.settled)throw new BridgeError('claude_native_retirement_waiting','尚未确认 Claude 后台预约和进程已经退出，已保留原窗口租约。');
    }
    const incidentId=adapters.claude.cleanupNativeRetirement(id,reservation,retirement.settled,guard);
    if(incidentId)this.services.managedRecovery.retiredClaudeStop(id,incidentId);
    if(retirement.detachedMod)store.transaction(()=>{
      guard();
      writeOwnedModRefresh(store,id,null);
      if(membership){
        const retirements=this.retirements();delete retirements[id];this.saveRetirements(retirements);
      }
    });
  }
  private async releaseClaudeMember(peer:Peer,submitted:boolean,finishReservations:()=>void,
    onNativeAttempt:(value:NativeRetirementRef)=>void,deadline?:number):Promise<void>{
    const {store,home,adapters}=this.environment,id=peer.id,initial=store.bindings.current(id);
    const auto=store.setting<ClaudeAutoFallback>(claudeAutoKey(id));
    let native=nativeOwnership(home,id,{includePreviousBoot:true});
    const saved=store.claudeRetirement(id);
    const context=store.setting<ContextResume>(contextKey(id));
    const targetId=saved?.reservation.launchId??native?.id;
    const finish=()=>{

      const settled=(value:ClaudeAutoFallback|ContextResume)=>!!targetId&&
        (value.launch_id===targetId||!value.launch_id&&value.stop_id===targetId);
      if(auto&&settled(auto)&&JSON.stringify(store.setting(claudeAutoKey(id)))===JSON.stringify(auto))
        store.setSetting(claudeAutoKey(id),{...auto,phase:'resolved'});
      if(context&&settled(context)&&JSON.stringify(store.setting(contextKey(id)))===JSON.stringify(context)){
        store.deleteSetting(contextKey(id));
        if(store.setting(holdKey(id))===context.hold)store.deleteSetting(holdKey(id));
      }
      const entries=custodyFor(store,id),remaining=entries.filter(entry=>!targetId||entry.launch_id!==targetId&&entry.stop_id!==targetId);
      if(remaining.length!==entries.length){
        if(remaining.length)store.setSetting(custodyKey(id),remaining);else store.deleteSetting(custodyKey(id));
      }
      finishReservations();
    };
    const retire=(retirement:ClaudeNativeRetirement)=>{
      const {launchId,sessionId}=retirement.reservation;
      onNativeAttempt({peerId:id,launchId,sessionId});
      return this.releaseClaudeNative(peer,retirement,finish,retirement.detachedMod===true,undefined,deadline);
    };
    if(saved)return retire(saved);
    const authorityChanged=()=>new BridgeError('retirement_authority_changed','成员归属已变化，保留后台。');

    const routeId=(ep:Endpoint)=>JSON.stringify([ep.epoch,ep.bindingEpoch,ep.pid,ep.procStart,ep.address,ep.mode,ep.configHome]);
    const previousRoutes=new Set(store.endpoints(id).filter(ep=>ep.active).map(routeId));
    const guard=()=>{
      const member=store.getPeer(id),binding=store.bindings.current(id);
      if(member?.owner!=='nxbridge'||member.sessionId!==peer.sessionId||!this.enabled(id)||store.cooperationFor(id)||this.retirementHeld(id)||
        this.pendingClaudeStop(id)||this.pendingClaudeLaunch(id)||hostingRecord(store,member)?.released||store.setting('managedSessionConflict:'+id)||
        binding?.key!==initial?.key||binding?.epoch!==initial?.epoch||binding?.sessionId!==initial?.sessionId||
        store.endpoints(id).some(ep=>ep.active&&!previousRoutes.has(routeId(ep))))
        throw authorityChanged();
    };
    const abandoned=custodyFor(store,id).find(entry=>entry.task==='manual'&&entry.source===peer.sessionId&&entry.launch_id===native?.id);
    const copy=abandoned?{source:abandoned.proof,launch_id:abandoned.launch_id,old_session_id:abandoned.source,session_id:abandoned.target,transferred:false}:auto;
    const replacement=!!(copy?.source&&native&&native.id===copy.launch_id&&native.id!==copy.source.id&&!native.releasedToUser&&
      copy.old_session_id===peer.sessionId&&!copy.transferred&&(!copy.session_id||!native.sessionId||copy.session_id===native.sessionId));
    guard();
    if(replacement&&!native?.sessionId&&native?.handle){await adapters.claude.manualCopyRegistration(peer,guard,copy!.launch_id);guard();native=nativeOwnership(home,id,{includePreviousBoot:true});if(!native||native.id!==copy!.launch_id||native.releasedToUser)throw authorityChanged();}
    const target=replacement&&native?.sessionId?{...peer,sessionId:native.sessionId}:peer;
    const child=claudeChild(home,id);
    const nativeRetirement=target.sessionId===native?.sessionId&&this.newClaudeRetirement(peer,native,replacement?copy?.source:undefined);
    if(nativeRetirement){
      this.updateRetirement(id,{claudeNative:nativeRetirement});
      return retire(nativeRetirement);
    }
    const ownership=child?(child.peerId===id&&!child.foreground&&!['handoff','user'].includes(child.phase)?child:undefined):
      native?.phase==='bound'&&!native.releasedToUser&&native.peerId===id?native:undefined;
    const route=initial&&store.endpoints(id).find(ep=>ep.mode==='claude-inbox'&&matchesClaudeLease(initial,target.sessionId,ep));
    const owned=!!(initial&&route&&ownership?.sessionId===target.sessionId&&ownership.native?.pid===initial.pid&&
      ownership.native.startedAt===initial.procStart&&ownership.configHome&&sameDirectory(ownership.configHome,initial.configHome)&&
      (!route.nativeSession?.userSurface||!child&&route.nativeSession.userSurface==='composer')&&(!child||!route.nativeSession?.interactive));
    let generation:ClaudeReleaseGeneration|undefined;
    const preHost=child&&!initial&&!native&&!store.endpoint(id)&&(child.phase==='starting'||child.hostUnsubmitted)&&
      child.launchId&&child.sessionId===target.sessionId&&!child.native&&!child.wrapper&&!child.foreground&&!child.handoffId;
    if(owned||child&&!initial&&!preHost&&!predatesLinuxBoot(child.bootId)){
      if(child?.launchId&&child.worker&&child.native&&child.configHome)generation={
        kind:'child',peerId:id,sessionId:child.sessionId,configHome:child.configHome,address:child.address,
        launchId:child.launchId,bootId:child.bootId,worker:child.worker,native:child.native,wrapper:child.wrapper,
      };
      else throw new BridgeError('claude_release_pending','无法确认 Claude 后台的停止代次，已保留窗口与会话。');
    }

    const source=copy?.source,priorCopy=replacement&&initial&&source?.phase==='bound'&&!source.releasedToUser&&source.sessionId===peer.sessionId&&
      initial.sessionId===peer.sessionId&&source.native?.pid===initial.pid&&source.native.startedAt===initial.procStart&&
      sameDirectory(source.configHome,initial.configHome);
    if(!child&&native?.phase==='bound'&&!native.releasedToUser&&(native.handle||native.native)||
      initial&&!owned&&!priorCopy&&(initial.transitioning||submitted||child||native?.native))
      throw new BridgeError('claude_release_pending','无法确认当前窗口属于要回收的 Claude 后台，已保留窗口与会话。');
    const settle=()=>store.transaction(()=>{
      guard();
      if(owned&&initial){
        const current=store.bindings.current(id)!;
        store.bindings.save({...current,active:false});
      }
      if(!initial||owned){
        store.deactivate(id);this.markRetiredOffline(id);
      }
      finish();
    });

    let confirmed=false;
    await adapters.claude.release(target,undefined,{guard,observeStopOnly:this.retirements()[id]?.nextAt===Number.MAX_SAFE_INTEGER,...(generation?{generation,settled:()=>{confirmed=true;}}:{})});
    if(generation&&!confirmed)throw new BridgeError('claude_release_pending','尚未确认 Claude 后台代次已经退出，已保留原窗口租约。');
    settle();
  }
  private async releaseMember(id:string,deadline?:number,scheduled=false):Promise<OwnedReleaseResult>{
    const {store,adapters}=this.environment;
      await this.preparing.get(id)?.catch(()=>{});
      await this.creationChecks.get(id)?.catch(()=>{});
      while(this.restarting.has(id)||this.restartChecks.get(id)?.profile)await delay(20);
      const cooperation=store.cooperationFor(id),peer=store.peer(id);
      if(!this.enabled(id)||this.retirementHeld(id))return{notes:[]};
      const pendingRelease=this.retirements()[id];
      if(scheduled&&!pendingRelease)return{notes:[]};
      if(peer.owner!=='nxbridge'||cooperation||pendingRelease?.takeoverSessionId&&pendingRelease.takeoverSessionId!==peer.sessionId){
        this.cancelRetirements([id]);return{notes:[]};
      }
      const implicit=implicitPartnerOrigins(store,id);
      const detached=detachedFormationLaunch(store,id);
      const submitted=!!detached||implicit.some(({reservation})=>implicitPartnerMayHaveStarted(reservation));

      const recheck=!!pendingRelease&&(pendingRelease.attempts>=3||scheduled&&pendingRelease.nextAt===Number.MAX_SAFE_INTEGER);
      const ep=store.endpoint(id)??store.endpoints(id).filter(value=>value.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0];
      if(recheck){
        this.updateRetirement(id,{nextAt:Number.MAX_SAFE_INTEGER,recheckAt:Date.now()+RETIREMENT_RECHECK_MS});
        if(!pendingRelease.claudeNative&&!await retirementExited(this.environment.home,peer,ep))return{notes:[]};
        if(!this.enabled(id)||this.retirementHeld(id)||!store.membershipMatches(id,cooperation))return{notes:[]};
      }
      const candidate=deletionCustody(store,id);
      let failure:unknown,completed=false,nativeRetirement:NativeRetirementRef|undefined,replacement:string|undefined;
      const guard=()=>{
        const current=store.getPeer(id);
        if(!current||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||!this.enabled(id)||store.cooperationFor(id)||
          store.bindings.current(id)||this.pendingClaudeStop(id)||this.retirementHeld(id)||
          candidate&&(!stageReleasable(store,candidate)||deletionCustody(store,id)?.id!==candidate.id))
          throw new BridgeError('retirement_authority_changed','成员归属已变化，保留后台。');
      };
      try{
        if(this.pendingClaudeLaunch(id)||this.pendingClaudeStop(id)&&await this.reconcileDetachedClaudeStop(peer))
          throw new BridgeError('claude_native_retirement_waiting','Claude 原生启动或停止结果仍待核验，已保留退役记录。');
        if(peer.host==='claude')replacement=replacementReleaseId(store,this.environment.home,id);
        if(candidate&&(!stageReleasable(store,candidate)||deletionCustody(store,id)?.id!==candidate.id||
          !matchesDeletionLaunch(store,this.environment.home,candidate)))
          throw new RuntimeRecoveryHold('session_unverified','准备关闭的后台已经换了进程，其他会话未受影响。');
        if(submitted&&peer.host!=='claude')guard();
        const sourceRuntime=peer.host==='codex'&&(!peer.sessionId||!ep?.address)?
          runtimeFor(this.environment.home,{peerId:id})?.value:undefined;
        if(!peer.sessionId&&(submitted||sourceRuntime?.unregisteredCreation||sourceRuntime?.sessionId)){
          await this.reconcileUnregisteredCreation(peer,'retire');
          completed=true;
          return{notes:[]};
        }
        if(submitted&&
          !(peer.host==='codex'?sourceRuntime||peer.sessionId&&ep:peer.sessionId||nativeOwnership(this.environment.home,id,{includePreviousBoot:true})||claudeChild(this.environment.home,id)))
          throw new BridgeError('session_unverified','可能已经提交了创建请求，正在等新会话连接以确认结果。');
        this.rememberManagedLaunch(id);
        if(peer.host==='claude'){
          await this.releaseClaudeMember(peer,submitted,()=>{
            for(const {sourceId,reservation} of implicit)clearImplicitPartner(store,sourceId,reservation);
            if(detached)finishDetachedFormationLaunch(store,id,detached);
          },attempt=>{nativeRetirement=attempt;},deadline);
          completed=true;
          return{notes:[]};
        }
        guard();if(!recheck&&ep&&(!submitted||peer.sessionId))await adapters.codex.release(peer,ep,guard);guard();
        store.deactivate(id);this.markRetiredOffline(id);
        if(peer.host==='codex'){
          const references=store.peers().filter(value=>(value.owner==='user'||!!store.cooperationFor(value.id))&&!(value.host==='codex'&&value.kind==='subagent')).flatMap(value=>store.endpoints(value.id));
          const address=sourceRuntime?.endpoint??ep?.address;
          const note=address?
            await adapters.codex.releaseRuntime(references,address,[peer],{guard,runtimeId:sourceRuntime?.id??ep?.runtimeId,exitedOnly:recheck}):undefined;
          if(note)throw new BridgeError('runtime_release_pending',note);
          const stage=this.services.managedRecovery.get(peer.id)?.recycle,paused=stage?.phase==='held'?stage.paused:stage;
          const replacement=paused?.phase==='verifying'?paused.fresh:paused?.phase==='retiring'?paused.verification.fresh:undefined;
          if(replacement&&ep&&replacement.runtimeId!==ep.runtimeId){
            const target={id:replacement.runtimeId};
            const guardReplacement=()=>{
              guard();
              const runtime=runtimeFor(this.environment.home,target)?.value;
              if(store.endpoints().some(route=>route.active&&route.address===replacement.endpoint)||
                runtime?.kind!=='owned'||!runtime.dedicated||runtime.peerId!==id||runtime.sessionId!==peer.sessionId||runtime.endpoint!==replacement.endpoint||
                runtime.pid!==replacement.pid||runtime.procStart!==replacement.procStart||runtime.bootId!==replacement.bootId)
                throw new BridgeError('retirement_authority_changed','替代后台归属已变化，保留后台。');
            };
            if(runtimeFor(this.environment.home,target)){
              guardReplacement();
              const held=await adapters.codex.releaseRuntime(references,replacement.endpoint,[peer],{runtimeId:replacement.runtimeId,guard:guardReplacement,exitedOnly:recheck});
              if(held)throw new BridgeError('runtime_release_pending',held);
            }
          }
        }
        if(implicit.length||detached){
          guard();
          store.transaction(()=>{
            for(const {sourceId,reservation} of implicit)clearImplicitPartner(store,sourceId,reservation);
            if(detached)finishDetachedFormationLaunch(store,id,detached);
          });
        }
        completed=true;
      }catch(error){
        if(!(error instanceof BridgeError)||error.code!=='retirement_authority_changed'||store.claudeRetirement(id)&&
          store.getPeer(id)?.owner==='nxbridge'&&store.getPeer(id)?.sessionId===peer.sessionId&&!store.cooperationFor(id))
          failure=error;
      }
      finally{

        const pending=this.retirements();
        const current=store.getPeer(id);
        if(current&&this.enabled(id)&&!this.retirementHeld(id)){
          if(current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||store.cooperationFor(id)){
            if(!pending[id]?.claudeNative)delete pending[id];
          }
          else if(failure){
            const code=failure instanceof BridgeError?failure.code:undefined;
            const recheckIn=failure instanceof WorkerRetirementWait?failure.retryInMs:code==='claude_native_retirement_waiting'?2000:undefined;
            const observing=recheckIn!==undefined;
            const attempts=(pending[id]?.attempts??0)+(observing||recheck?0:1),wait=recheckIn??[0,30000,120000][attempts]??120000;
            const exhausted=recheck||!observing&&attempts>=3||code==='claude_release_unresolved'||code==='creation_evidence_missing';
            const error=describeError(failure),first=pending[id]?.code!==code||pending[id]?.error!==error;
            pending[id]={...pending[id],attempts,nextAt:exhausted?Number.MAX_SAFE_INTEGER:Date.now()+wait,recheckAt:exhausted?Date.now()+RETIREMENT_RECHECK_MS:undefined,error,code};
            if(first||!observing&&!recheck)store.event('release.failed',{peerId:id,retryInMs:exhausted?null:wait,exhausted,error});
          }
          else if(completed||!pending[id]?.claudeNative)delete pending[id];

          if(completed&&(replacement||candidate)&&current.owner==='nxbridge'&&current.sessionId===peer.sessionId&&!store.cooperationFor(id)){
            store.transaction(()=>{
              if(replacement)recordReplacementRelease(store,id,replacement);
              if(candidate)recordDeletionRelease(store,id,candidate.id);
              this.saveRetirements(pending);
            });
          }else this.saveRetirements(pending);
        }
      }
      if(!failure)return{notes:[]};
      const pending=failure instanceof BridgeError&&failure.code==='claude_native_retirement_waiting';
      return{notes:[`${peer.name} 回收未完成：${describeError(failure)}`],...(pending&&nativeRetirement?{nativeRetirement}:{})};
  }
}
